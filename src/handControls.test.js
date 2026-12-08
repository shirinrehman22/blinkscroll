import test from "node:test";
import assert from "node:assert/strict";
import { createHandDragRecognizer, readHandLandmarks, requestHandScroll, trackingTaskFor } from "./handControls.js";

function hand(pinchDistance, shiftY = 0) {
  const points = Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.5 + shiftY }));
  points[0] = { x: 0.5, y: 0.7 + shiftY };
  points[5] = { x: 0.4, y: 0.5 + shiftY };
  points[9] = { x: 0.5, y: 0.5 + shiftY };
  points[17] = { x: 0.6, y: 0.5 + shiftY };
  points[8] = { x: 0.5, y: 0.4 + shiftY };
  points[4] = { x: 0.5 + pinchDistance * 0.2, y: 0.4 + shiftY };
  return points;
}

test("pinch distance is normalized by hand size and invalid tracking is rejected", () => {
  assert.ok(Math.abs(readHandLandmarks(hand(0.25)).pinchDistance - 0.25) < 0.0001);
  assert.equal(readHandLandmarks(null), null);
  assert.equal(readHandLandmarks([{}]), null);
});

test("pinch engages, stays engaged in hysteresis band, and releases immediately", () => {
  const drag = createHandDragRecognizer();
  assert.equal(drag.update(0, hand(0.6), 1, 600), 0);
  assert.equal(drag.getStatus().pinchActive, false);
  assert.equal(drag.update(0.05, hand(0.25), 1, 600), 0);
  assert.equal(drag.getStatus().pinchActive, true);
  assert.ok(drag.update(0.1, hand(0.38, -0.04), 1, 600) > 0);
  assert.equal(drag.update(0.15, hand(0.5, -0.07), 1, 600), 0);
  assert.equal(drag.getStatus().pinchActive, false);
  assert.equal(drag.update(0.2, hand(0.25, 0.08), 1, 600), 0);
  assert.equal(drag.getStatus().pinchActive, true);
});

test("hand up moves visible text up, hand down moves it down in the reading pane", () => {
  const pane = { scrollTop: 500, scrollHeight: 2000, clientHeight: 600,
    scrollTo({ top }) { this.scrollTop = top; } };
  const drag = createHandDragRecognizer();
  drag.update(0, hand(0.2), 1, pane.clientHeight);
  const up = drag.update(0.05, hand(0.2, -0.05), 1, pane.clientHeight);
  assert.ok(up > 0);
  const upScroll = requestHandScroll(pane, up);
  assert.equal(upScroll.changed, true);
  assert.ok(upScroll.after > upScroll.before);
  const down = drag.update(0.1, hand(0.2, 0.05), 1, pane.clientHeight);
  assert.ok(down < 0);
  const downScroll = requestHandScroll(pane, down);
  assert.ok(downScroll.after < downScroll.before);
});

test("small movements stay in the dead zone and accumulate until deliberate motion", () => {
  const drag = createHandDragRecognizer();
  drag.update(0, hand(0.2), 1, 600);
  assert.equal(drag.update(0.05, hand(0.2, -0.001), 1, 600), 0);
  assert.equal(drag.update(0.1, hand(0.2, -0.002), 1, 600), 0);
  assert.ok(drag.update(0.15, hand(0.2, -0.015), 1, 600) > 0);
});

test("hand sensitivity scales drag distance without changing pinch detection", () => {
  const normal = createHandDragRecognizer();
  const fast = createHandDragRecognizer();
  normal.update(0, hand(0.2), 1, 600);
  fast.update(0, hand(0.2), 2, 600);
  const normalDelta = normal.update(0.05, hand(0.2, -0.04), 1, 600);
  const fastDelta = fast.update(0.05, hand(0.2, -0.04), 2, 600);
  assert.ok(Math.abs(fastDelta - normalDelta * 2) < 0.0001);
  assert.equal(fast.getStatus().pinchActive, true);
});

test("tracking loss, frame gap, and mode reset stop dragging without a jump", () => {
  const drag = createHandDragRecognizer();
  drag.update(0, hand(0.2), 1, 600);
  assert.ok(drag.update(0.05, hand(0.2, -0.04), 1, 600) > 0);
  assert.equal(drag.update(0.1, null, 1, 600), 0);
  assert.equal(drag.getStatus().pinchActive, false);
  assert.equal(drag.update(0.15, hand(0.2, -0.2), 1, 600), 0);
  assert.equal(drag.update(1, hand(0.2, 0.2), 1, 600), 0);
  drag.reset("Mode switched");
  assert.equal(drag.getStatus().pinchActive, false);
  assert.equal(drag.update(1.05, hand(0.2, -0.2), 1, 600), 0);
  assert.equal(drag.update(1.1, hand(0.2, 0.1), 1, 600), 0); // implausible landmark jump
  assert.equal(trackingTaskFor("read", "hand"), "hand");
  assert.equal(trackingTaskFor("lab", "hand"), "eye");
  assert.equal(trackingTaskFor("read", "eye"), "eye");
});

test("continuous scrolling clamps to pane boundaries", () => {
  const pane = { scrollTop: 20, scrollHeight: 1000, clientHeight: 600,
    scrollTo({ top }) { this.scrollTop = top; } };
  assert.equal(requestHandScroll(pane, -80).after, 0);
  assert.equal(requestHandScroll(pane, -80).changed, false);
  assert.equal(requestHandScroll(pane, 1000).after, 400);
  assert.equal(requestHandScroll(pane, 100).changed, false);
});
