import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SETTINGS } from "./readingControls.js";
import {
  MAX_READING_RECORDING_SECONDS,
  appendReadingEvent,
  appendReadingSample,
  createReadingCapture,
  finishReadingCapture,
  readingCaptureCSV,
} from "./readingRecording.js";

test("reading capture exports timestamped samples and recognition/scroll events", () => {
  const calibration = { baseline: -0.1, upThreshold: 0.08, downThreshold: 0.07,
    neutralUpOffset: 0.02, neutralDownOffset: 0.02 };
  const capture = createReadingCapture(1, 1000, DEFAULT_SETTINGS, calibration);
  const context = { calibration, settings: DEFAULT_SETTINGS, handsFree: true, scrollTop: 300,
    status: { state: "candidate", direction: "up", heldSeconds: 0.3,
      relativeScore: 0.11, smoothedScore: 0.1, activeBaseline: -0.09,
      reason: "up candidate" } };
  appendReadingSample(capture, 1300, { eyeBlinkLeft: 0.1, eyeBlinkRight: 0.1,
    eyeLookUpLeft: 0.3, eyeLookUpRight: 0.3, eyeLookDownLeft: 0.1, eyeLookDownRight: 0.1,
    upAverage: 0.3, downAverage: 0.1, verticalScore: 0.2 }, context);
  appendReadingEvent(capture, 1400, "gestureRecognized", { eventDirection: "up" }, context);
  appendReadingEvent(capture, 1450, "scrollVerified", { eventDirection: "up",
    scrollRequested: true, scrollChanged: true, scrollBefore: 300, scrollAfter: 100,
    eventReason: "Moved, as requested" }, context);
  appendReadingSample(capture, 1600, null, { ...context, handsFree: false });
  const finished = finishReadingCapture(capture, 2000);
  const csv = readingCaptureCSV(finished);
  assert.equal(finished.sampleCount, 2);
  assert.equal(finished.gestureCount, 1);
  assert.equal(finished.durationSeconds, 1);
  assert.equal(capture.rows[0].elapsedSeconds, 0.3);
  assert.equal(capture.rows[0].upThreshold, 0.08);
  assert.equal(capture.rows[0].activeBaseline, -0.09);
  assert.equal(capture.rows[3].faceDetected, false);
  assert.match(csv, /"Moved, as requested"/);
  assert.equal(csv.split("\n").length, 5);
  assert.equal(MAX_READING_RECORDING_SECONDS, 600);
});
