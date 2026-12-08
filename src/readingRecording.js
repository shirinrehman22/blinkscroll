import { getActivationThresholds, getDirectionalThresholds } from "./readingControls.js";

export const MAX_READING_RECORDING_SECONDS = 600;

export const READING_CSV_COLUMNS = [
  "kind", "elapsedSeconds", "timestamp", "eventType", "eventDirection", "eventSource",
  "faceDetected", "eyeBlinkLeft", "eyeBlinkRight", "eyeLookUpLeft", "eyeLookUpRight",
  "eyeLookDownLeft", "eyeLookDownRight", "upAverage", "downAverage", "verticalScore",
  "calibratedBaseline", "activeBaseline", "relativeScore", "smoothedScore",
  "upThreshold", "downThreshold", "upDirectionThreshold", "downDirectionThreshold",
  "recognitionState", "candidateDirection", "candidateHeldSeconds", "blocker",
  "handsFree", "sensitivity", "holdSeconds", "cooldownSeconds", "scrollDistance", "scrollTop",
  "scrollRequested", "scrollChanged", "scrollBefore", "scrollAfter", "scrollTarget", "eventReason",
];

export function createReadingCapture(id, now, settings, calibration) {
  return {
    id,
    startTime: now,
    startedAt: new Date().toISOString(),
    settingsAtStart: { ...settings },
    calibrationAtStart: { ...calibration },
    rows: [],
    sampleCount: 0,
  };
}

function commonRow(capture, now, context) {
  const { calibration, settings, status, handsFree, scrollTop } = context;
  const activation = getActivationThresholds(calibration, settings.sensitivity);
  const directional = getDirectionalThresholds(calibration, settings.sensitivity);
  return {
    elapsedSeconds: Math.max(0, (now - capture.startTime) / 1000),
    timestamp: new Date().toISOString(),
    calibratedBaseline: calibration?.baseline,
    activeBaseline: status?.activeBaseline ?? calibration?.baseline,
    relativeScore: status?.relativeScore,
    smoothedScore: status?.smoothedScore,
    upThreshold: activation.up,
    downThreshold: activation.down,
    upDirectionThreshold: directional.up,
    downDirectionThreshold: directional.down,
    recognitionState: handsFree ? status?.state : "inactive",
    candidateDirection: status?.direction,
    candidateHeldSeconds: status?.heldSeconds,
    blocker: handsFree ? status?.reason : "Hands-free mode is off",
    handsFree,
    sensitivity: settings.sensitivity,
    holdSeconds: settings.holdSeconds,
    cooldownSeconds: settings.cooldownSeconds,
    scrollDistance: settings.scrollDistance,
    scrollTop,
  };
}

export function appendReadingSample(capture, now, values, context) {
  if (!capture) return;
  capture.rows.push({
    ...commonRow(capture, now, context),
    kind: "sample",
    faceDetected: Boolean(values && Number.isFinite(values.verticalScore)),
    eyeBlinkLeft: values?.eyeBlinkLeft,
    eyeBlinkRight: values?.eyeBlinkRight,
    eyeLookUpLeft: values?.eyeLookUpLeft,
    eyeLookUpRight: values?.eyeLookUpRight,
    eyeLookDownLeft: values?.eyeLookDownLeft,
    eyeLookDownRight: values?.eyeLookDownRight,
    upAverage: values?.upAverage,
    downAverage: values?.downAverage,
    verticalScore: values?.verticalScore,
  });
  capture.sampleCount += 1;
}

export function appendReadingEvent(capture, now, eventType, details, context) {
  if (!capture) return;
  capture.rows.push({
    ...commonRow(capture, now, context),
    kind: "event",
    eventType,
    ...details,
  });
}

export function finishReadingCapture(capture, now, reason = "stopped") {
  return {
    ...capture,
    endedAt: new Date().toISOString(),
    durationSeconds: Math.max(0, (now - capture.startTime) / 1000),
    stopReason: reason,
    gestureCount: capture.rows.filter((row) => row.eventType === "gestureRecognized").length,
  };
}

function csvCell(value) {
  if (value === null || value === undefined) return "";
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function readingCaptureCSV(capture) {
  return [
    READING_CSV_COLUMNS.join(","),
    ...capture.rows.map((row) => READING_CSV_COLUMNS.map((key) => csvCell(row[key])).join(",")),
  ].join("\n");
}
