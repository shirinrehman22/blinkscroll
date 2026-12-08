export const INDEX_RULE = {
  smoothing: 0.5,
  maxFrameGapSeconds: 0.35,
  maxFrameMovement: 0.8,
  pixelsPerPane: 0.8,
};

const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const valid = (point) => point && Number.isFinite(point.x) && Number.isFinite(point.y);

export function readIndexFingerPose(landmarks) {
  const needed = [0, 5, 6, 7, 8, 9, 10, 12, 13, 14, 16, 17, 18, 20];
  if (!landmarks || !needed.every((index) => valid(landmarks[index]))) return null;
  const palmSize = Math.max(distance(landmarks[0], landmarks[9]), distance(landmarks[5], landmarks[17]));
  if (palmSize < 0.025) return null;

  // Ratios to each finger's proximal bone work across different hand sizes.
  // Allow some index bending so small, comfortable motions remain trackable.
  const indexLength = distance(landmarks[5], landmarks[8]) /
    Math.max(distance(landmarks[5], landmarks[6]), 0.001);
  const indexExtended = indexLength >= 1.55 &&
    distance(landmarks[5], landmarks[7]) > distance(landmarks[5], landmarks[6]) * 1.15;
  const othersCurled = [[9, 10, 12], [13, 14, 16], [17, 18, 20]].every(([base, joint, tip]) =>
    distance(landmarks[base], landmarks[tip]) /
      Math.max(distance(landmarks[base], landmarks[joint]), 0.001) < 1.8);

  return {
    indexExtended,
    othersCurled,
    relativePosition: (landmarks[8].y - landmarks[5].y) / palmSize,
  };
}

export function createIndexFingerRecognizer(rule = INDEX_RULE) {
  let active = false;
  let smoothed = null;
  let anchor = null;
  let previousTime = null;
  let status = { handDetected: false, indexExtended: false, othersCurled: false,
    trackingActive: false, relativePosition: null, movementDelta: 0, scrollDelta: 0,
    reason: "Waiting for a hand" };

  function reset(reason = "Waiting for a hand") {
    active = false;
    smoothed = null;
    anchor = null;
    previousTime = null;
    status = { handDetected: false, indexExtended: false, othersCurled: false,
      trackingActive: false, relativePosition: null, movementDelta: 0, scrollDelta: 0, reason };
  }

  return {
    reset,
    getStatus() { return { ...status }; },
    update(time, landmarks, sensitivity, deadZone, paneHeight) {
      const pose = readIndexFingerPose(landmarks);
      if (!pose) {
        reset("Hand tracking lost; finger scrolling stopped");
        return 0;
      }
      const gap = previousTime === null ? null : time - previousTime;
      previousTime = time;
      if (gap !== null && (gap <= 0 || gap > rule.maxFrameGapSeconds)) {
        active = false;
        smoothed = null;
        anchor = null;
      }
      const { indexExtended, othersCurled, relativePosition } = pose;
      if (!indexExtended || !othersCurled) {
        active = false;
        smoothed = null;
        anchor = null;
        status = { handDetected: true, indexExtended, othersCurled, trackingActive: false,
          relativePosition, movementDelta: 0, scrollDelta: 0,
          reason: !indexExtended ? "Raise your index finger" : "Curl the other fingers" };
        return 0;
      }
      if (!active) {
        active = true;
        smoothed = relativePosition;
        anchor = relativePosition;
        status = { handDetected: true, indexExtended, othersCurled, trackingActive: true,
          relativePosition, movementDelta: 0, scrollDelta: 0,
          reason: "Index finger ready; bend or straighten it" };
        return 0;
      }
      if (Math.abs(relativePosition - smoothed) > rule.maxFrameMovement) {
        smoothed = relativePosition;
        anchor = relativePosition;
        status = { handDetected: true, indexExtended, othersCurled, trackingActive: true,
          relativePosition, movementDelta: 0, scrollDelta: 0,
          reason: "Finger position jumped; tracking re-anchored" };
        return 0;
      }
      smoothed += rule.smoothing * (relativePosition - smoothed);
      const movementDelta = smoothed - anchor;
      const zone = Number.isFinite(deadZone) && deadZone >= 0 ? deadZone : 0.025;
      if (Math.abs(movementDelta) < zone) {
        status = { handDetected: true, indexExtended, othersCurled, trackingActive: true,
          relativePosition: smoothed, movementDelta, scrollDelta: 0,
          reason: "Finger steady or movement inside dead zone" };
        return 0;
      }
      anchor = smoothed;
      const scale = Number.isFinite(sensitivity) && sensitivity > 0 ? sensitivity : 1;
      const height = Number.isFinite(paneHeight) && paneHeight > 0 ? paneHeight : 600;
      const scrollDelta = -movementDelta * height * rule.pixelsPerPane * scale;
      status = { handDetected: true, indexExtended, othersCurled, trackingActive: true,
        relativePosition: smoothed, movementDelta, scrollDelta,
        reason: scrollDelta > 0 ? "Finger up; text moving up" : "Finger down; text moving down" };
      return scrollDelta;
    },
  };
}

export function updateSelectedHandMethod(method, recognizers, time, landmarks, settings, paneHeight) {
  if (method === "pinch") {
    return recognizers.pinch.update(time, landmarks, settings.handSensitivity, paneHeight);
  }
  if (method === "index") {
    return recognizers.index.update(time, landmarks, settings.indexSensitivity,
      settings.indexDeadZone, paneHeight);
  }
  return 0;
}
