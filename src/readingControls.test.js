import test from "node:test";
import assert from "node:assert/strict";
import {
  CALIBRATION_DURATION,
  CALIBRATION_STAGES,
  DEFAULT_SETTINGS,
  advanceCalibration,
  cancelCalibrationRun,
  createCalibrationRun,
  createScrollRecognizer,
  createTripleBlinkRecognizer,
  evaluateCalibration,
  getActivationThresholds,
  getDirectionalThresholds,
  requestReadingScroll,
  verifyReadingScroll,
} from "./readingControls.js";

test("calibration advances through rest periods without collecting transition or early cue frames", () => {
  const run = createCalibrationRun(1000);
  const sample = { verticalScore: 0.2, upAverage: 0.3, downAverage: 0.1, eyeBlinkLeft: 0.1, eyeBlinkRight: 0.1 };
  assert.equal(advanceCalibration(run, 1200, sample).stage.id, "neutralBefore");
  assert.equal(run.samples.neutralBefore.length, 0);
  assert.equal(advanceCalibration(run, 1500, sample).stage.id, "neutralBefore");
  assert.equal(run.samples.neutralBefore.length, 1);
  assert.equal(advanceCalibration(run, 4000, sample).stage.id, "restAfterNeutral");
  assert.equal(run.samples.restAfterNeutral, undefined);
  assert.equal(advanceCalibration(run, 5600, sample).stage.id, "restAfterNeutral");
  assert.equal(run.samples.neutralBefore.length, 1);
  assert.equal(advanceCalibration(run, 6000, sample).stage.id, "up");
  assert.equal(run.samples.up.length, 0);
  assert.equal(advanceCalibration(run, 6500, sample).stage.id, "up");
  assert.equal(run.samples.up.length, 1);
  assert.equal(advanceCalibration(run, 9000, sample).stage.id, "restAfterUp");
  assert.equal(advanceCalibration(run, 11000, sample).stage.id, "down");
  assert.equal(advanceCalibration(run, 14000, sample).stage.id, "restAfterDown");
  assert.equal(advanceCalibration(run, 16000, sample).stage.id, "neutralAfter");
  assert.equal(advanceCalibration(run, 1000 + CALIBRATION_DURATION * 1000, sample).done, true);
  assert.deepEqual(CALIBRATION_STAGES.map((stage) => stage.duration), [3, 2, 3, 2, 3, 2, 3]);
});

test("canceling calibration freezes sample collection and phase progression", () => {
  const run = createCalibrationRun(0);
  cancelCalibrationRun(run);
  const result = advanceCalibration(run, 9000, { verticalScore: 0.4, upAverage: 0.5, downAverage: 0.1, eyeBlinkLeft: 0, eyeBlinkRight: 0 });
  assert.equal(result.canceled, true);
  assert.equal(run.stageIndex, 0);
  assert.equal(run.samples.neutralBefore.length, 0);
});

test("calibration separates robust up/down samples and rejects overlap", () => {
  const stable = {
    neutralBefore: Array.from({ length: 30 }, (_, i) => 0.01 + (i % 3) * 0.002),
    up: Array.from({ length: 30 }, (_, i) => 0.24 + (i % 3) * 0.005),
    down: Array.from({ length: 30 }, (_, i) => -0.3 + (i % 3) * 0.005),
    neutralAfter: Array.from({ length: 30 }, (_, i) => 0.015 + (i % 3) * 0.002),
  };
  const result = evaluateCalibration(stable);
  assert.equal(result.error, undefined);
  assert.ok(result.upThreshold > 0 && result.upThreshold < result.upDelta);
  assert.ok(result.downThreshold > 0 && result.downThreshold < result.downDelta);
  const neutralHigh = 0.015 + 0.004;
  assert.ok(result.upThreshold < (neutralHigh + 0.24) / 2 - result.baseline);
  assert.ok(result.counts.neutralBefore >= 8);
  assert.ok(evaluateCalibration({ ...stable, up: stable.neutralBefore }).error);
  assert.ok(evaluateCalibration({ ...stable, down: [] }).error);
  const subtle = evaluateCalibration({
    neutralBefore: Array(20).fill(0),
    up: Array(20).fill(0.045),
    down: Array(20).fill(-0.05),
    neutralAfter: Array(20).fill(0.002),
  });
  assert.equal(subtle.error, undefined);
  assert.ok(subtle.upThreshold < subtle.upDelta);
  assert.ok(subtle.downThreshold < subtle.downDelta);
});

test("scroll gesture needs a hold, cooldown, and a real neutral return", () => {
  const recognizer = createScrollRecognizer();
  const calibration = { baseline: 0, upThreshold: 0.1, downThreshold: 0.2 };
  const settings = { ...DEFAULT_SETTINGS, holdSeconds: 0.3, cooldownSeconds: 0.5 };
  let events = [];
  for (let t = 0; t < 0.7; t += 0.05) {
    const event = recognizer.update(t, 0.25, calibration, settings);
    if (t === 0) assert.equal(recognizer.getStatus().state, "candidate");
    if (event) events.push(event);
  }
  assert.deepEqual(events, ["up"]);
  assert.equal(recognizer.getStatus().state, "cooldown");
  for (let t = 0.7; t < 1.7; t += 0.05) {
    assert.equal(recognizer.update(t, 0.25, calibration, settings), null);
  }
  assert.equal(recognizer.getStatus().state, "waiting for neutral");
  for (let t = 1.7; t < 2.15; t += 0.05) recognizer.update(t, 0, calibration, settings);
  assert.equal(recognizer.getStatus().state, "idle");
  events = [];
  for (let t = 2.15; t < 2.8; t += 0.05) {
    const event = recognizer.update(t, -0.35, calibration, settings);
    if (event) events.push(event);
  }
  assert.deepEqual(events, ["down"]);
  recognizer.reset();
  assert.equal(recognizer.update(3, 0.3, calibration, settings), null);
  assert.equal(recognizer.update(3.05, null, calibration, settings), null);
  assert.equal(recognizer.update(3.4, 0.3, calibration, settings), null);
});

test("camera sample loss resets an in-progress candidate, not the neutral-return gate", () => {
  const recognizer = createScrollRecognizer();
  const calibration = { baseline: 0, upThreshold: 0.1, downThreshold: 0.2 };
  const settings = { ...DEFAULT_SETTINGS, holdSeconds: 0.4, cooldownSeconds: 0.5 };
  recognizer.update(0, 0.2, calibration, settings);
  assert.equal(recognizer.getStatus().state, "candidate");
  recognizer.update(0.1, null, calibration, settings);
  assert.equal(recognizer.getStatus().state, "idle");
  assert.match(recognizer.getStatus().reason, /Tracking lost/);
  recognizer.update(0.2, 0.2, calibration, settings);
  assert.equal(recognizer.getStatus().heldSeconds, 0);
});

test("a small but valid calibrated threshold remains reachable on slower frames", () => {
  const recognizer = createScrollRecognizer();
  const calibration = { baseline: 0, upThreshold: 0.02, downThreshold: 0.03 };
  const settings = { ...DEFAULT_SETTINGS, holdSeconds: 0.45 };
  assert.equal(recognizer.update(0, 0.035, calibration, settings), null);
  assert.equal(recognizer.update(0.5, 0.035, calibration, settings), null);
  assert.equal(recognizer.update(1.0, 0.035, calibration, settings), "up");
  assert.equal(recognizer.getStatus().state, "triggered");
});

test("a brief one-frame spike cannot trigger a gesture", () => {
  const recognizer = createScrollRecognizer();
  const calibration = { baseline: 0, upThreshold: 0.03, downThreshold: 0.03 };
  const settings = { ...DEFAULT_SETTINGS, holdSeconds: 0.25 };
  const scores = [0, 0, 0, 0.25, 0, 0, 0, 0];
  const events = scores.map((score, index) => recognizer.update(index * 0.1, score, calibration, settings));
  assert.ok(events.every((event) => event === null));
  assert.equal(recognizer.getStatus().state, "idle");
});

test("higher sensitivity lowers both thresholds and lets a subtle sustained gesture trigger", () => {
  const calibration = { baseline: 0.01, upThreshold: 0.08, downThreshold: 0.1 };
  assert.deepEqual(getActivationThresholds(calibration, 1), { up: 0.08, down: 0.1 });
  assert.ok(getActivationThresholds(calibration, 1.6).up < 0.06);
  assert.ok(getActivationThresholds(calibration, 1.6).down < 0.07);
  const low = createScrollRecognizer();
  const high = createScrollRecognizer();
  const scores = Array(10).fill(0.07); // only +0.06 relative to neutral
  const lowEvents = scores.map((score, index) => low.update(index * 0.1, score, calibration,
    { ...DEFAULT_SETTINGS, sensitivity: 1, holdSeconds: 0.3 }));
  const highEvents = scores.map((score, index) => high.update(index * 0.1, score, calibration,
    { ...DEFAULT_SETTINGS, sensitivity: 1.6, holdSeconds: 0.3 }));
  assert.ok(lowEvents.every((event) => event === null));
  assert.deepEqual(highEvents.filter(Boolean), ["up"]);
});

test("sensitivity cannot move activation inside the measured neutral range", () => {
  const calibration = evaluateCalibration({
    neutralBefore: Array.from({ length: 20 }, (_, i) => i % 2 ? 0.04 : -0.04),
    up: Array(20).fill(0.16),
    down: Array(20).fill(-0.18),
    neutralAfter: Array.from({ length: 20 }, (_, i) => i % 2 ? 0.04 : -0.04),
  });
  assert.equal(calibration.error, undefined);
  const thresholds = getActivationThresholds(calibration, 2);
  assert.ok(thresholds.up > calibration.neutralUpOffset);
  assert.ok(thresholds.down > calibration.neutralDownOffset);
  const recognizer = createScrollRecognizer();
  const settings = { ...DEFAULT_SETTINGS, sensitivity: 2, holdSeconds: 0.25 };
  assert.ok(Array.from({ length: 10 }, (_, i) => recognizer.update(i * 0.1, 0.04, calibration, settings)).every((event) => event === null));
});

test("a comfortable gaze below the calibration peak can still start a sustained gesture", () => {
  const neutral = Array.from({ length: 24 }, (_, i) => i % 5 === 0 ? 0.015 : 0);
  const calibration = evaluateCalibration({
    neutralBefore: neutral,
    up: [...Array(20).fill(0.08), ...Array(4).fill(0.6)],
    down: [...Array(20).fill(-0.09), ...Array(4).fill(-0.6)],
    neutralAfter: neutral,
  });
  assert.equal(calibration.error, undefined);
  assert.ok(calibration.upThreshold < 0.08);
  assert.ok(calibration.downThreshold < 0.09);
  const recognizer = createScrollRecognizer();
  const settings = { ...DEFAULT_SETTINGS, holdSeconds: 0.3 };
  const events = Array.from({ length: 10 }, (_, i) => recognizer.update(i * 0.1, 0.06, calibration, settings));
  assert.deepEqual(events.filter(Boolean), ["up"]);
});

test("sensitivity adjusts direction evidence while remaining beyond neutral", () => {
  const neutral = Array(20).fill({ verticalScore: 0, upAverage: 0.1, downAverage: 0.1 });
  const up = Array(20).fill({ verticalScore: 0.2, upAverage: 0.3, downAverage: 0.1 });
  const down = Array(20).fill({ verticalScore: -0.2, upAverage: 0.1, downAverage: 0.3 });
  const calibration = evaluateCalibration({ neutralBefore: neutral, up, down, neutralAfter: neutral });
  const ordinary = getDirectionalThresholds(calibration, 1);
  const sensitive = getDirectionalThresholds(calibration, 3);
  assert.ok(sensitive.up < ordinary.up && sensitive.up > calibration.directional.upNeutralHigh);
  assert.ok(sensitive.down < ordinary.down && sensitive.down > calibration.directional.downNeutralHigh);
});

test("weak direction evidence during reading cannot trigger despite vertical crossing", () => {
  const neutral = Array(20).fill({ verticalScore: 0, upAverage: 0.1, downAverage: 0.1 });
  const up = Array(20).fill({ verticalScore: 0.2, upAverage: 0.3, downAverage: 0.1 });
  const down = Array(20).fill({ verticalScore: -0.2, upAverage: 0.1, downAverage: 0.3 });
  const calibration = evaluateCalibration({ neutralBefore: neutral, up, down, neutralAfter: neutral });
  assert.ok(calibration.directional.upThreshold > 0.15);
  assert.ok(calibration.directional.downThreshold > 0.15);
  const settings = { ...DEFAULT_SETTINGS, holdSeconds: 0.2 };
  const weak = createScrollRecognizer();
  const weakEvents = Array.from({ length: 15 }, (_, i) => weak.update(i * 0.05, 0.2, calibration, settings,
    { upAverage: 0.15, downAverage: 0.1 }));
  assert.ok(weakEvents.every((event) => event === null));
  const deliberate = createScrollRecognizer();
  const deliberateEvents = Array.from({ length: 15 }, (_, i) => deliberate.update(i * 0.05, 0.2, calibration, settings,
    { upAverage: 0.25, downAverage: 0.1 }));
  assert.deepEqual(deliberateEvents.filter(Boolean), ["up"]);
});

test("vertical-score crossing needs the matching direction signal", () => {
  const neutral = Array(20).fill({ verticalScore: 0, upAverage: 0.1, downAverage: 0.1 });
  const up = Array(20).fill({ verticalScore: 0.2, upAverage: 0.3, downAverage: 0.1 });
  const down = Array(20).fill({ verticalScore: -0.2, upAverage: 0.1, downAverage: 0.3 });
  const calibration = evaluateCalibration({ neutralBefore: neutral, up, down, neutralAfter: neutral });
  assert.equal(calibration.error, undefined);
  const recognizer = createScrollRecognizer();
  const settings = { ...DEFAULT_SETTINGS, holdSeconds: 0.25 };
  const misleading = Array.from({ length: 10 }, (_, i) => recognizer.update(i * 0.1, 0.2, calibration, settings,
    { upAverage: 0.1, downAverage: 0.01 }));
  assert.ok(misleading.every((event) => event === null));
  assert.match(recognizer.getStatus().reason, /matching eye-direction score/);
  const genuine = Array.from({ length: 10 }, (_, i) => recognizer.update(1 + i * 0.1, 0.2, calibration, settings,
    { upAverage: 0.3, downAverage: 0.1 }));
  assert.deepEqual(genuine.filter(Boolean), ["up"]);
  const downRecognizer = createScrollRecognizer();
  const falseDown = Array.from({ length: 10 }, (_, i) => downRecognizer.update(i * 0.1, -0.2, calibration, settings,
    { upAverage: 0.01, downAverage: 0.1 }));
  assert.ok(falseDown.every((event) => event === null));
  const genuineDown = Array.from({ length: 10 }, (_, i) => downRecognizer.update(1 + i * 0.1, -0.2, calibration, settings,
    { upAverage: 0.1, downAverage: 0.3 }));
  assert.deepEqual(genuineDown.filter(Boolean), ["down"]);
  assert.ok(evaluateCalibration({ neutralBefore: neutral, up: Array(20).fill({ verticalScore: 0.2, upAverage: 0.1, downAverage: 0.01 }), down, neutralAfter: neutral }).error);
});

test("brief threshold dips do not erase a deliberate hold, but spikes still cannot trigger", () => {
  const calibration = { baseline: 0, upThreshold: 0.1, downThreshold: 0.1 };
  const settings = { ...DEFAULT_SETTINGS, holdSeconds: 0.4 };
  const recognizer = createScrollRecognizer();
  const noisyHold = [0.12, 0.12, 0.09, 0.12, 0.09, 0.12, 0.09, 0.12, 0.12];
  const events = noisyHold.map((score, index) => recognizer.update(index * 0.1, score, calibration, settings));
  assert.deepEqual(events.filter(Boolean), ["up"]);
  const spike = createScrollRecognizer();
  const spikeEvents = [0, 0.2, 0, 0, 0, 0].map((score, index) => spike.update(index * 0.1, score, calibration, settings));
  assert.ok(spikeEvents.every((event) => event === null));
});

test("cooldown plus a neutral return permits a second gesture without repeating a held gaze", () => {
  const recognizer = createScrollRecognizer();
  const calibration = { baseline: 0, upThreshold: 0.05, downThreshold: 0.05 };
  const settings = { ...DEFAULT_SETTINGS, holdSeconds: 0.25, cooldownSeconds: 0.4 };
  const events = [];
  for (let i = 0; i <= 14; i += 1) events.push(recognizer.update(i * 0.1, 0.12, calibration, settings));
  assert.deepEqual(events.filter(Boolean), ["up"]);
  assert.equal(recognizer.getStatus().state, "waiting for neutral");
  for (let i = 15; i <= 20; i += 1) recognizer.update(i * 0.1, 0.02, calibration, settings);
  assert.equal(recognizer.getStatus().state, "idle");
  const repeated = [];
  for (let i = 21; i <= 30; i += 1) repeated.push(recognizer.update(i * 0.1, 0.12, calibration, settings));
  assert.deepEqual(repeated.filter(Boolean), ["up"]);
});

test("up gesture re-arms after release even when neutral drifts past the down threshold", () => {
  const recognizer = createScrollRecognizer();
  const calibration = { baseline: 0, upThreshold: 0.1, downThreshold: 0.02,
    neutralUpOffset: 0.05, neutralDownOffset: 0.015 };
  const settings = { ...DEFAULT_SETTINGS, holdSeconds: 0.25, cooldownSeconds: 0.4 };
  const first = Array.from({ length: 8 }, (_, i) => recognizer.update(i * 0.1, 0.2, calibration, settings));
  assert.deepEqual(first.filter(Boolean), ["up"]);
  for (let i = 8; i <= 16; i += 1) recognizer.update(i * 0.1, -0.03, calibration, settings);
  assert.equal(recognizer.getStatus().state, "idle");
  const second = Array.from({ length: 8 }, (_, i) => recognizer.update(1.7 + i * 0.1, 0.2, calibration, settings));
  assert.deepEqual(second.filter(Boolean), ["up"]);
});

test("down gesture re-arms after release even when neutral drifts past the up threshold", () => {
  const recognizer = createScrollRecognizer();
  const calibration = { baseline: 0, upThreshold: 0.02, downThreshold: 0.1,
    neutralUpOffset: 0.015, neutralDownOffset: 0.05 };
  const settings = { ...DEFAULT_SETTINGS, holdSeconds: 0.25, cooldownSeconds: 0.4 };
  const first = Array.from({ length: 8 }, (_, i) => recognizer.update(i * 0.1, -0.2, calibration, settings));
  assert.deepEqual(first.filter(Boolean), ["down"]);
  for (let i = 8; i <= 16; i += 1) recognizer.update(i * 0.1, 0.03, calibration, settings);
  assert.equal(recognizer.getStatus().state, "idle");
  const second = Array.from({ length: 8 }, (_, i) => recognizer.update(1.7 + i * 0.1, -0.2, calibration, settings));
  assert.deepEqual(second.filter(Boolean), ["down"]);
});

test("upward gaze decreases scrollTop and moves visible text down; downward gaze reverses it", () => {
  const pane = {
    scrollTop: 400,
    scrollHeight: 1600,
    clientHeight: 500,
    scrollTo({ top }) { this.scrollTop = top; },
  };
  const upGaze = requestReadingScroll(pane, "up", 320);
  assert.equal(upGaze.target, 80);
  assert.equal(upGaze.textMovement, "down");
  assert.equal(verifyReadingScroll(pane, upGaze).changed, true);
  assert.ok(verifyReadingScroll(pane, upGaze).after - upGaze.before < 0);
  const downGaze = requestReadingScroll(pane, "down", 320);
  assert.equal(downGaze.target, 400);
  assert.equal(downGaze.textMovement, "up");
  assert.equal(verifyReadingScroll(pane, downGaze).changed, true);
  assert.ok(verifyReadingScroll(pane, downGaze).after - downGaze.before > 0);
  pane.scrollTop = 0;
  assert.equal(requestReadingScroll(pane, "up", 320).reason, "Already at top");
  assert.equal(requestReadingScroll({ ...pane, scrollHeight: 500 }, "up", 320).reason, "Reading pane has no overflow");
  assert.equal(requestReadingScroll(null, "up", 320).reason, "Reading pane is unavailable");
});

test("triple blink counts three closed-and-reopened eyes, not held closure", () => {
  const recognizer = createTripleBlinkRecognizer();
  assert.equal(recognizer.update(0, 0.8, 0.8), false);
  assert.equal(recognizer.update(0.1, 0.8, 0.8), false);
  assert.equal(recognizer.update(0.2, 0.1, 0.1), false);
  assert.equal(recognizer.update(0.35, 0.1, 0.1), false);
  assert.equal(recognizer.update(0.5, 0.8, 0.8), false);
  assert.equal(recognizer.update(0.65, 0.1, 0.1), false);
  assert.equal(recognizer.update(0.8, 0.1, 0.1), false);
  assert.equal(recognizer.update(0.95, 0.8, 0.8), false);
  assert.equal(recognizer.update(1.1, 0.1, 0.1), true);
  assert.equal(recognizer.update(1.2, 0.1, 0.1), false);
});
