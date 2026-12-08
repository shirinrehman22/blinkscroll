import test from "node:test";
import assert from "node:assert/strict";
import { createHandDragRecognizer, requestHandScroll, trackingTaskFor } from "./handControls.js";
import { createIndexFingerRecognizer, readIndexFingerPose, updateSelectedHandMethod } from "./indexFingerControls.js";

function indexHand(tipY = 0.28, shiftY = 0) {
  const points = Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.55 + shiftY }));
  points[0] = { x: 0.5, y: 0.8 + shiftY };
  points[5] = { x: 0.42, y: 0.55 + shiftY };
  points[6] = { x: 0.4, y: 0.45 + shiftY };
  points[7] = { x: 0.4, y: 0.36 + shiftY };
  points[8] = { x: 0.4, y: tipY + shiftY };
  points[9] = { x: 0.5, y: 0.55 + shiftY };
  points[10] = { x: 0.5, y: 0.45 + shiftY };
  points[12] = { x: 0.5, y: 0.53 + shiftY };
  points[13] = { x: 0.56, y: 0.57 + shiftY };
  points[14] = { x: 0.56, y: 0.48 + shiftY };
  points[16] = { x: 0.56, y: 0.55 + shiftY };
  points[17] = { x: 0.62, y: 0.6 + shiftY };
  points[18] = { x: 0.62, y: 0.52 + shiftY };
  points[20] = { x: 0.62, y: 0.58 + shiftY };
  return points;
}

test("recognizes index-only pose, but not a raised middle finger or lowered index", () => {
  const hand = indexHand();
  assert.deepEqual([readIndexFingerPose(hand).indexExtended, readIndexFingerPose(hand).othersCurled], [true, true]);
  hand[12] = { x: 0.5, y: 0.23 };
  assert.equal(readIndexFingerPose(hand).othersCurled, false);
  assert.equal(readIndexFingerPose(indexHand(0.49)).indexExtended, false);
  assert.equal(readIndexFingerPose(null), null);
});

test("index movement drags visible text in both directions through the shared pane", () => {
  const pane = { scrollTop: 500, scrollHeight: 2000, clientHeight: 600,
    scrollTo({ top }) { this.scrollTop = top; } };
  const finger = createIndexFingerRecognizer();
  assert.equal(finger.update(0, indexHand(), 1, 0.025, 600), 0);
  const upward = finger.update(0.05, indexHand(0.25), 1, 0.025, 600);
  assert.ok(upward > 0);
  assert.ok(requestHandScroll(pane, upward).delta > 0);
  const downward = finger.update(0.1, indexHand(0.32), 1, 0.025, 600);
  assert.ok(downward < 0);
  assert.ok(requestHandScroll(pane, downward).delta < 0);
});

test("stationary finger and whole-hand translation do not scroll", () => {
  const finger = createIndexFingerRecognizer();
  finger.update(0, indexHand(), 1, 0.025, 600);
  assert.equal(finger.update(0.05, indexHand(), 1, 0.025, 600), 0);
  assert.equal(finger.update(0.1, indexHand(0.28, 0.07), 1, 0.025, 600), 0);
  assert.equal(finger.update(0.15, indexHand(0.28, -0.04), 1, 0.025, 600), 0);
});

test("dead zone and sensitivity affect only intentional finger movement", () => {
  const smallZone = createIndexFingerRecognizer();
  const largeZone = createIndexFingerRecognizer();
  smallZone.update(0, indexHand(), 1, 0.005, 600);
  largeZone.update(0, indexHand(), 1, 0.1, 600);
  assert.ok(smallZone.update(0.05, indexHand(0.27), 1, 0.005, 600) > 0);
  assert.equal(largeZone.update(0.05, indexHand(0.27), 1, 0.1, 600), 0);
  const normal = createIndexFingerRecognizer();
  const fast = createIndexFingerRecognizer();
  normal.update(0, indexHand(), 1, 0.025, 600);
  fast.update(0, indexHand(), 2, 0.025, 600);
  assert.ok(Math.abs(fast.update(0.05, indexHand(0.25), 2, 0.025, 600) -
    normal.update(0.05, indexHand(0.25), 1, 0.025, 600) * 2) < 0.0001);
});

test("lowering finger, tracking loss, and re-engagement stop without jumps", () => {
  const finger = createIndexFingerRecognizer();
  finger.update(0, indexHand(), 1, 0.025, 600);
  assert.ok(finger.update(0.05, indexHand(0.25), 1, 0.025, 600) > 0);
  assert.equal(finger.update(0.1, indexHand(0.49), 1, 0.025, 600), 0);
  assert.equal(finger.getStatus().trackingActive, false);
  assert.equal(finger.update(0.15, indexHand(0.28), 1, 0.025, 600), 0);
  assert.equal(finger.update(0.2, null, 1, 0.025, 600), 0);
  assert.equal(finger.getStatus().handDetected, false);
  assert.equal(finger.update(0.25, indexHand(), 1, 0.025, 600), 0);
  finger.reset("Method switched");
  assert.equal(finger.update(0.3, indexHand(0.25), 1, 0.025, 600), 0);
});

test("switching hand methods resets both gestures; pinch remains functional", () => {
  const pinch = createHandDragRecognizer();
  const finger = createIndexFingerRecognizer();
  finger.update(0, indexHand(), 1, 0.025, 600);
  assert.ok(finger.update(0.05, indexHand(0.25), 1, 0.025, 600) > 0);
  pinch.reset("Method switched");
  finger.reset("Method switched");
  assert.equal(finger.getStatus().trackingActive, false);
  assert.equal(finger.update(0.1, indexHand(0.25), 1, 0.025, 600), 0);
  const pinched = indexHand();
  pinched[4] = { ...pinched[8] };
  assert.equal(pinch.update(0.1, pinched, 1, 600), 0);
  assert.equal(pinch.getStatus().pinchActive, true);
  assert.equal(pinch.update(0.15, indexHand(0.28, -0.04).map((point, index) => index === 4 ? { x: 0.4, y: 0.24 } : point), 1, 600) > 0, true);
});

test("only the selected hand method processes frames, and Eye Mode uses another tracker", () => {
  let pinchCalls = 0;
  let indexCalls = 0;
  const recognizers = {
    pinch: { update() { pinchCalls += 1; return 12; } },
    index: { update() { indexCalls += 1; return -8; } },
  };
  const settings = { handSensitivity: 1, indexSensitivity: 1, indexDeadZone: 0.025 };
  assert.equal(updateSelectedHandMethod("pinch", recognizers, 0, [], settings, 600), 12);
  assert.deepEqual([pinchCalls, indexCalls], [1, 0]);
  assert.equal(updateSelectedHandMethod("index", recognizers, 0.05, [], settings, 600), -8);
  assert.deepEqual([pinchCalls, indexCalls], [1, 1]);
  assert.equal(updateSelectedHandMethod("eye", recognizers, 0.1, [], settings, 600), 0);
  assert.deepEqual([pinchCalls, indexCalls], [1, 1]);
  assert.equal(trackingTaskFor("read", "eye"), "eye");
  assert.equal(trackingTaskFor("lab", "hand"), "eye");
});
