import { scrollReadingPaneBy } from "./readingControls.js";

export const HAND_RULE = {
  engageDistance: 0.32,
  releaseDistance: 0.46,
  smoothing: 0.45,
  deadZone: 0.003,
  maxFrameGapSeconds: 0.35,
  maxFrameMovement: 0.18,
  pixelsPerPane: 1.6,
};

export function trackingTaskFor(view, interactionMode) {
  return view === "lab" ? "eye" : interactionMode;
}

const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const valid = (point) => point && Number.isFinite(point.x) && Number.isFinite(point.y);

export function readHandLandmarks(landmarks) {
  if (!landmarks || ![0, 4, 5, 8, 9, 17].every((index) => valid(landmarks[index]))) return null;
  const wrist = landmarks[0];
  const palmSize = Math.max(distance(wrist, landmarks[9]), distance(landmarks[5], landmarks[17]));
  if (palmSize < 0.025) return null;
  const palmY = (wrist.y + landmarks[5].y + landmarks[9].y + landmarks[17].y) / 4;
  return {
    pinchDistance: distance(landmarks[4], landmarks[8]) / palmSize,
    positionY: palmY,
  };
}

export function createHandDragRecognizer(rule = HAND_RULE) {
  let pinching = false;
  let smoothedY = null;
  let anchorY = null;
  let previousTime = null;
  let status = { handDetected: false, pinchActive: false, pinchDistance: null,
    positionY: null, movementDelta: 0, scrollDelta: 0, reason: "Waiting for a hand" };

  function reset(reason = "Waiting for a hand") {
    pinching = false;
    smoothedY = null;
    anchorY = null;
    previousTime = null;
    status = { handDetected: false, pinchActive: false, pinchDistance: null,
      positionY: null, movementDelta: 0, scrollDelta: 0, reason };
  }

  return {
    reset,
    getStatus() { return { ...status }; },
    update(time, landmarks, sensitivity, paneHeight) {
      const hand = readHandLandmarks(landmarks);
      if (!hand) {
        reset("Hand tracking lost; pinch released");
        return 0;
      }
      const gap = previousTime === null ? null : time - previousTime;
      previousTime = time;
      if (gap !== null && (gap <= 0 || gap > rule.maxFrameGapSeconds)) {
        pinching = false;
        smoothedY = null;
        anchorY = null;
      }
      const { pinchDistance, positionY } = hand;
      if (pinching && pinchDistance >= rule.releaseDistance) {
        pinching = false;
        anchorY = null;
      }
      if (!pinching && pinchDistance <= rule.engageDistance) {
        pinching = true;
        smoothedY = positionY;
        anchorY = positionY;
        status = { handDetected: true, pinchActive: true, pinchDistance,
          positionY, movementDelta: 0, scrollDelta: 0, reason: "Pinch engaged; move hand to drag" };
        return 0;
      }
      if (!pinching) {
        smoothedY = positionY;
        status = { handDetected: true, pinchActive: false, pinchDistance,
          positionY, movementDelta: 0, scrollDelta: 0, reason: "Open hand; pinch to scroll" };
        return 0;
      }
      // An implausibly large landmark jump is a tracking reset, not a drag.
      if (Math.abs(positionY - smoothedY) > rule.maxFrameMovement) {
        smoothedY = positionY;
        anchorY = positionY;
        status = { handDetected: true, pinchActive: true, pinchDistance,
          positionY, movementDelta: 0, scrollDelta: 0, reason: "Hand position jumped; drag re-anchored" };
        return 0;
      }
      smoothedY += rule.smoothing * (positionY - smoothedY);
      const movementDelta = smoothedY - anchorY;
      if (Math.abs(movementDelta) < rule.deadZone) {
        status = { handDetected: true, pinchActive: true, pinchDistance,
          positionY: smoothedY, movementDelta, scrollDelta: 0, reason: "Pinching; movement in dead zone" };
        return 0;
      }
      anchorY = smoothedY;
      const scale = Number.isFinite(sensitivity) && sensitivity > 0 ? sensitivity : 1;
      const height = Number.isFinite(paneHeight) && paneHeight > 0 ? paneHeight : 600;
      const scrollDelta = -movementDelta * height * rule.pixelsPerPane * scale;
      status = { handDetected: true, pinchActive: true, pinchDistance,
        positionY: smoothedY, movementDelta, scrollDelta,
        reason: scrollDelta > 0 ? "Hand up; text moving up" : "Hand down; text moving down" };
      return scrollDelta;
    },
  };
}

export function requestHandScroll(pane, deltaPixels) {
  const result = scrollReadingPaneBy(pane, deltaPixels, "instant");
  return { changed: result.requested, before: result.before ?? pane?.scrollTop ?? null,
    after: result.target ?? pane?.scrollTop ?? null,
    delta: result.requested ? result.target - result.before : 0 };
}
