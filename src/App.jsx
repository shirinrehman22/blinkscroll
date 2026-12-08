
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  FaceLandmarker,
  FilesetResolver,
  HandLandmarker,
} from "@mediapipe/tasks-vision";
import ReadingPassage from "./ReadingPassage.jsx";
import { createHandDragRecognizer, requestHandScroll, trackingTaskFor } from "./handControls.js";
import {
  MAX_READING_RECORDING_SECONDS,
  appendReadingEvent,
  appendReadingSample,
  createReadingCapture,
  finishReadingCapture,
  readingCaptureCSV,
} from "./readingRecording.js";
import { createGazeRecognizer, GAZE_RULE } from "./gazeRecognizer.js";
import {
  CALIBRATION_STAGES,
  CALIBRATION_DURATION,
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
import "./Mvp.css";

const WASM_URL =
  "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.2.2/wasm";

const MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task";
const HAND_MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task";

const SIGNALS = [
  "eyeBlinkLeft",
  "eyeBlinkRight",
  "eyeLookUpLeft",
  "eyeLookUpRight",
  "eyeLookDownLeft",
  "eyeLookDownRight",
];

const METRICS = [
  ...SIGNALS,
  "upAverage",
  "downAverage",
  "verticalScore",
];

const PREP_SECONDS = 3;
const SETTLING_SECONDS = 0.75;

const INITIAL_NEUTRAL = {
  id: "neutralBefore",
  label: "Neutral (Before)",
  instruction: "LOOK STRAIGHT AHEAD",
  duration: 3,
  color: "#7897BD",
};

const FINAL_NEUTRAL = {
  ...INITIAL_NEUTRAL,
  id: "neutralAfter",
  label: "Neutral (After)",
  instruction: "RETURN TO CENTER",
};

function createProtocol(id, label, taskPhase, returnToNeutral) {
  const definitions = [INITIAL_NEUTRAL, taskPhase];
  if (returnToNeutral) definitions.push(FINAL_NEUTRAL);

  let start = 0;
  const phases = definitions.map((phase) => {
    const end = start + phase.duration;
    const timing = { settling: SETTLING_SECONDS, ...phase, start, end };
    start = end;
    return timing;
  });

  return { id, label, phases, taskPhase, duration: start };
}

const PROTOCOLS = {
  up: createProtocol("up", "Upward gaze", {
    id: "up",
    label: "Looking Up",
    instruction: "LOOK UP NOW",
    duration: 3,
    color: "#3F9F75",
  }, true),
  down: createProtocol("down", "Downward gaze", {
    id: "down",
    label: "Looking Down",
    instruction: "LOOK DOWN NOW",
    duration: 3,
    color: "#D97706",
  }, true),
  reading: createProtocol("reading", "Normal reading", {
    id: "reading",
    label: "Reading",
    instruction: "START READING",
    duration: 60,
    color: "#3F9F75",
    settling: 0,
  }, false),
};

const average = (values) =>
  values.length
    ? values.reduce((a, b) => a + b, 0) / values.length
    : null;

function percentile(sorted, p) {
  if (!sorted.length) return null;

  const index = (sorted.length - 1) * p;
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  const fraction = index - lower;

  return (
    sorted[lower] +
    (sorted[upper] - sorted[lower]) * fraction
  );
}

function calculateStats(values) {
  const clean = values
    .filter((v) => Number.isFinite(v))
    .sort((a, b) => a - b);

  if (!clean.length) return null;

  const mean = average(clean);

  const variance =
    clean.reduce((sum, x) => sum + (x - mean) ** 2, 0) /
    clean.length;

  return {
    count: clean.length,
    min: clean[0],
    max: clean[clean.length - 1],
    mean,
    median: percentile(clean, 0.5),
    p05: percentile(clean, 0.05),
    p95: percentile(clean, 0.95),
    std: Math.sqrt(variance),
  };
}

function getPhase(phases, elapsed) {
  return phases.find((phase) => elapsed >= phase.start && elapsed < phase.end);
}

function getSampleWindow(elapsed, cueElapsed, settling) {
  if (cueElapsed === undefined || elapsed < cueElapsed) return "beforeCue";
  if (elapsed < cueElapsed + settling) return "settling";
  return "settled";
}

function analyzeSession(phases, frames) {
  const result = {};

  for (const phase of phases) {
    const phaseFrames = frames.filter(
      (frame) => frame.phase === phase.id
    );

    const validFrames = phaseFrames.filter(
      (frame) => frame.faceDetected
    );

    const settledFrames = validFrames.filter(
      (frame) => frame.sampleWindow === "settled"
    );
    const fullStats = {};
    const settledStats = {};

    for (const metric of METRICS) {
      fullStats[metric] = calculateStats(
        validFrames.map((frame) => frame[metric])
      );
      settledStats[metric] = calculateStats(
        settledFrames.map((frame) => frame[metric])
      );
    }

    result[phase.id] = {
      totalFrames: phaseFrames.length,
      validFrames: validFrames.length,
      settledValidFrames: settledFrames.length,
      detectionRate: phaseFrames.length
        ? (100 * validFrames.length) / phaseFrames.length
        : 0,
      fullStats,
      settledStats,
    };
  }

  return result;
}

function fmt(value, digits = 3) {
  return Number.isFinite(value)
    ? value.toFixed(digits)
    : "—";
}

function downloadCSV(session) {
  const columns = [
    "elapsedSeconds",
    "timestamp",
    "phase",
    "faceDetected",
    ...METRICS,
    "cueElapsedSeconds",
    "sampleWindow",
    "testType",
    "settlingSeconds",
    "gestureBaseline",
    "relativeVerticalScore",
    "gestureEvent",
  ];
  const settlingByPhase = Object.fromEntries(
    session.protocol.phases.map(({ id, settling }) => [id, settling])
  );

  const rows = [
    columns.join(","),
    ...session.frames.map((frame) => {
      const row = {
        ...frame,
        cueElapsedSeconds: session.cueTimes[frame.phase],
        testType: session.protocol.id,
        settlingSeconds: settlingByPhase[frame.phase],
        gestureBaseline: session.gestureBaseline,
      };
      return columns.map((key) => row[key] ?? "").join(",");
    }),
  ];

  const blob = new Blob([rows.join("\n")], {
    type: "text/csv;charset=utf-8",
  });

  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");

  link.href = url;
  link.download = `blinkscroll-${session.protocol.id}-repetition-${session.id}.csv`;
  link.click();

  URL.revokeObjectURL(url);
}

// Graph of frame-by-frame measurements.
function SignalGraph({ session, metrics, title }) {
  const { frames, cueTimes, protocol } = session;
  const { phases, duration } = protocol;
  const timeTicks = phases.map((phase) => phase.start);
  if (protocol.id === "reading") {
    for (let time = 15; time < duration - 5; time += 15) timeTicks.push(time);
  }
  timeTicks.push(duration);
  const width = 760;
  const height = 260;
  const left = 48;
  const right = 20;
  const top = 15;
  const bottom = 38;

  const plotWidth = width - left - right;
  const plotHeight = height - top - bottom;

  const x = (time) =>
    left + (time / duration) * plotWidth;

  const y = (value) =>
    top + (1 - value) * plotHeight;

  function makePaths(metric) {
    const paths = [];
    let current = [];

    for (const frame of frames) {
      const value = frame[metric];

      if (!Number.isFinite(value)) {
        if (current.length) {
          paths.push(current.join(" "));
          current = [];
        }
        continue;
      }

      current.push(
        `${current.length ? "L" : "M"}${x(
          frame.elapsedSeconds
        ).toFixed(2)},${y(value).toFixed(2)}`
      );
    }

    if (current.length) {
      paths.push(current.join(" "));
    }

    return paths;
  }

  return (
    <div className="chart">
      <h3>{title}</h3>

      <div className="legend">
        {metrics.map((metric) => (
          <span key={metric.key}>
            <i style={{ background: metric.color }} />
            {metric.label}
          </span>
        ))}
        <span><i style={{ background: "#f2daa5" }} /> Before cue or settling</span>
        <span><i className="cue-marker" /> Cue rendered</span>
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        width="100%"
        role="img"
        aria-label={title}
      >
        {phases.map((phase) => {
          const cueTime = cueTimes[phase.id];
          const settledStart = cueTime === undefined
            ? phase.end
            : Math.min(phase.end, cueTime + phase.settling);

          return (
            <g key={phase.id}>
              <rect
                x={x(phase.start)}
                y={top}
                width={x(phase.end) - x(phase.start)}
                height={plotHeight}
                fill={phase.color}
                opacity="0.08"
              />
              <rect
                x={x(phase.start)}
                y={top}
                width={x(settledStart) - x(phase.start)}
                height={plotHeight}
                fill="#f2daa5"
              />
            </g>
          );
        })}

        {[0, 0.25, 0.5, 0.75, 1].map((value) => (
          <g key={value}>
            <line
              x1={left}
              x2={width - right}
              y1={y(value)}
              y2={y(value)}
              stroke="#8a8a8a"
              strokeOpacity="0.25"
            />
            <text
              x={left - 8}
              y={y(value) + 4}
              fill="currentColor"
              textAnchor="end"
              fontSize="12"
            >
              {value.toFixed(2)}
            </text>
          </g>
        ))}

        {timeTicks.map((time) => (
          <g key={time}>
            <line
              x1={x(time)}
              x2={x(time)}
              y1={top}
              y2={top + plotHeight}
              stroke="#888"
              strokeDasharray="4 4"
              opacity="0.6"
            />
            <text
              x={x(time)}
              y={height - 15}
              fill="currentColor"
              textAnchor="middle"
              fontSize="12"
            >
              {time}s
            </text>
          </g>
        ))}

        {Object.entries(cueTimes).map(([phaseId, time]) => (
          <line
            key={phaseId}
            x1={x(time)}
            x2={x(time)}
            y1={top}
            y2={top + plotHeight}
            stroke="#6d4d1d"
            strokeWidth="2"
          />
        ))}

        {metrics.map((metric) =>
          makePaths(metric.key).map((path, index) => (
            <path
              key={`${metric.key}-${index}`}
              d={path}
              fill="none"
              stroke={metric.color}
              strokeWidth="2.3"
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          ))
        )}
      </svg>

      <div className="phase-legend">
        {phases.map((phase) => (
          <span key={phase.id}>{phase.start}–{phase.end}s {phase.label}</span>
        ))}
      </div>
    </div>
  );
}

function StatTable({ phases, analysis, statsKey, metric, title }) {
  return (
    <div className="table-wrapper">
      <h3>{title}</h3>

      <table>
        <thead>
          <tr>
            <th>Phase</th>
            <th>Mean</th>
            <th>Median</th>
            <th>P05</th>
            <th>P95</th>
            <th>Max</th>
            <th>Std. Dev.</th>
          </tr>
        </thead>

        <tbody>
          {phases.map((phase) => {
            const stats =
              analysis[phase.id][statsKey][metric];

            return (
              <tr key={phase.id}>
                <td>{phase.label}</td>
                <td>{fmt(stats?.mean)}</td>
                <td>{fmt(stats?.median)}</td>
                <td>{fmt(stats?.p05)}</td>
                <td>{fmt(stats?.p95)}</td>
                <td>{fmt(stats?.max)}</td>
                <td>{fmt(stats?.std)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function GestureLog({ baseline, events, protocol }) {
  return (
    <section>
      <h3>Gesture Event Log</h3>
      <p className="note">
        The candidate uses scores relative to the neutral baseline.
        Hold at +{fmt(GAZE_RULE.upThreshold, 2)} or higher for up, or {fmt(GAZE_RULE.downThreshold, 2)}
        {" "}or lower for down, for at least {GAZE_RULE.holdSeconds * 1000} ms.
        Events are logged only.
      </p>
      {baseline === undefined && <p>Waiting for neutral calibration.</p>}
      {baseline === null && <p>Calibration unavailable. Repeat the trial with your face in view.</p>}
      {Number.isFinite(baseline) && (
        <p>Neutral baseline {fmt(baseline)}. {events.length} {events.length === 1 ? "event" : "events"} detected.</p>
      )}
      {events.length > 0 && (
        <div className="table-wrapper">
          <table>
            <thead>
              <tr>
                <th>Time into trial (s)</th>
                <th>Phase</th>
                <th>Gesture</th>
                <th>Score relative to neutral</th>
              </tr>
            </thead>
            <tbody>
              {events.map((event) => (
                <tr key={event.elapsedSeconds}>
                  <td>{fmt(event.elapsedSeconds, 2)}</td>
                  <td>{protocol.phases.find((phase) => phase.id === event.phase).label}</td>
                  <td>{event.gestureEvent === "up" ? "Up" : "Down"}</td>
                  <td>{fmt(event.relativeVerticalScore)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function SessionResults({ session }) {
  const { analysis, cueTimes, protocol } = session;
  const { phases, taskPhase } = protocol;
  const [useFullPhase, setUseFullPhase] = useState(false);
  const statsKey = useFullPhase ? "fullStats" : "settledStats";
  const beforeStats = analysis.neutralBefore[statsKey];
  const taskStats = analysis[taskPhase.id][statsKey];
  const afterStats = analysis.neutralAfter?.[statsKey];
  const directionalBaseline = beforeStats.verticalScore?.median;
  const directionalTask = taskStats.verticalScore?.median;
  const directionalChange = directionalTask - directionalBaseline;
  const rawMetric = protocol.id === "down" ? "downAverage" : "upAverage";

  const baseline = (beforeStats[rawMetric]?.mean + afterStats?.[rawMetric]?.mean) / 2;
  const during = taskStats[rawMetric]?.mean;
  const difference = during - baseline;
  const neutralP95 = Math.max(
    beforeStats[rawMetric]?.p95,
    afterStats?.[rawMetric]?.p95
  );

  return (
    <section className="session">
      <div className="session-header">
        <div>
          <h2>{protocol.label} · Repetition {session.id}</h2>
          <p>
            Started: {session.startedAt}
            <br />
            Duration: {fmt(protocol.duration, 2)}s
            <br />
            Recorded frames: {session.frames.length}
          </p>
        </div>

        <button onClick={() => downloadCSV(session)}>
          Download CSV
        </button>
      </div>

      <GestureLog baseline={session.gestureBaseline} events={session.events} protocol={protocol} />

      <h3>Phase Tracking Quality</h3>

      <div className="table-wrapper">
        <table>
          <thead>
            <tr>
              <th>Phase</th>
              <th>Cue rendered (s)</th>
              <th>Frames</th>
              <th>Face detected</th>
              <th>Detection rate</th>
              <th>Settled frames with face</th>
            </tr>
          </thead>
          <tbody>
            {phases.map((phase) => {
              const data = analysis[phase.id];

              return (
                <tr key={phase.id}>
                  <td>{phase.label}</td>
                  <td>{fmt(cueTimes[phase.id])}</td>
                  <td>{data.totalFrames}</td>
                  <td>{data.validFrames}</td>
                  <td>
                    {fmt(data.detectionRate, 1)}%
                  </td>
                  <td>{data.settledValidFrames}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <label>
        <input
          type="checkbox"
          checked={useFullPhase}
          onChange={(event) => setUseFullPhase(event.target.checked)}
        />{" "}
        Use all phase samples with a detected face
      </label>
      <p className="note">
        Guided phases use samples starting {SETTLING_SECONDS * 1000} ms after the cue by default.
        {protocol.id === "reading" && " Reading samples count as soon as the reading cue renders."}{" "}
        Graphs and CSVs include every measured sample.
      </p>

      <div className="comparison">
        <h3>Directional Score vs. Initial Neutral</h3>
        <div className="comparison-grid">
          <div>
            <small>Initial neutral median</small>
            <strong>{fmt(directionalBaseline)}</strong>
          </div>
          <div>
            <small>{taskPhase.label} median</small>
            <strong>{fmt(directionalTask)}</strong>
          </div>
          <div>
            <small>Change from initial neutral</small>
            <strong>{directionalChange > 0 ? "+" : ""}{fmt(directionalChange)}</strong>
          </div>
        </div>
        {protocol.id === "reading" && (
          <p>
            Reading P05 to P95 relative to neutral {fmt(taskStats.verticalScore?.p05 - directionalBaseline)}
            {" to "}{fmt(taskStats.verticalScore?.p95 - directionalBaseline)}.
          </p>
        )}
      </div>

      {afterStats && (
        <div className="comparison">
          <h3>Mean {protocol.label.toLowerCase()} score vs. both neutral phases</h3>

          <div className="comparison-grid">
            <div>
              <small>Neutral baseline</small>
              <strong>{fmt(baseline)}</strong>
            </div>
            <div>
              <small>{taskPhase.label}</small>
              <strong>{fmt(during)}</strong>
            </div>
            <div>
              <small>Difference</small>
              <strong>{difference > 0 ? "+" : ""}{fmt(difference)}</strong>
            </div>
          </div>

          <p>
            The neutral baseline is the average of the
            mean {protocol.label.toLowerCase()} scores from both neutral phases.
          </p>

          {Number.isFinite(neutralP95) && Number.isFinite(during) && (
            <p>
              Highest neutral-phase P95 <strong>{fmt(neutralP95)}</strong>.{" "}
              {during > neutralP95
                ? "The gaze-phase mean is above this neutral reference."
                : "The gaze-phase mean does not exceed this neutral reference."}
            </p>
          )}
        </div>
      )}

      <SignalGraph
        session={session}
        title="Vertical Gaze Signals Over Time"
        metrics={[
          {
            key: "upAverage",
            label: "Upward score",
            color: "#16a34a",
          },
          {
            key: "downAverage",
            label: "Downward score",
            color: "#d97706",
          },
        ]}
      />

      <SignalGraph
        session={session}
        title="Blink Signals Over Time"
        metrics={[
          {
            key: "eyeBlinkLeft",
            label: "Left blink",
            color: "#2563eb",
          },
          {
            key: "eyeBlinkRight",
            label: "Right blink",
            color: "#9333ea",
          },
        ]}
      />

      {[
        ["upAverage", "Average Upward Eye Score"],
        ["downAverage", "Average Downward Eye Score"],
        ["verticalScore", "Directional Score"],
        ["eyeBlinkLeft", "Left Eye Blink"],
        ["eyeBlinkRight", "Right Eye Blink"],
      ].map(([metric, label]) => (
        <StatTable
          key={metric}
          phases={phases}
          analysis={analysis}
          statsKey={statsKey}
          metric={metric}
          title={`${label} — Statistics`}
        />
      ))}

      <p className="note">
        Directional score = average upward score minus
        average downward score. These are MediaPipe
        estimates, not physical gaze coordinates.
      </p>
    </section>
  );
}

function CalibrationOverlay({ stage, stageIndex, remaining, progress, onCancel, cancelRef }) {
  return (
    <div className={`calibration-overlay tone-${stage.tone}`} role="dialog" aria-modal="true" aria-labelledby="calibration-title">
      <div className="calibration-center">
        <span className="calibration-kicker">EYE CALIBRATION · {stageIndex + 1} OF {CALIBRATION_STAGES.length}</span>
        <span className="calibration-symbol" aria-hidden="true">{stage.symbol}</span>
        <h2 id="calibration-title">{stage.label}</h2>
        <div className="calibration-countdown" aria-label={`${Math.ceil(remaining)} seconds remaining`}>{Math.ceil(remaining)}</div>
        <p>{stage.collect ? "Hold your gaze. Keep your head still." : "Rest your eyes in the center."}</p>
        <div className="calibration-progress" role="progressbar" aria-label="Calibration progress" aria-valuenow={Math.round(progress * 100)} aria-valuemin={0} aria-valuemax={100}>
          <span style={{ width: `${progress * 100}%` }} />
        </div>
        <div className="calibration-steps" aria-hidden="true">
          {CALIBRATION_STAGES.map((item, index) => (
            <span key={item.id} className={index === stageIndex ? "current" : index < stageIndex ? "complete" : ""} />
          ))}
        </div>
        <small>Advances automatically · {CALIBRATION_DURATION} seconds total</small>
        <button ref={cancelRef} onClick={onCancel}>Cancel calibration</button>
      </div>
    </div>
  );
}

export default function App() {
  const videoRef = useRef(null);
  const previewVideoRef = useRef(null);
  const streamRef = useRef(null);
  const landmarkerRef = useRef(null);
  const handLandmarkerRef = useRef(null);
  const activeTaskRef = useRef(null);
  const modelSwitchIdRef = useRef(0);
  const interactionModeRef = useRef("eye");
  const handRecognizerRef = useRef(createHandDragRecognizer());
  const handMovementSinceUiRef = useRef(0);
  const animationRef = useRef(null);
  const readingPaneRef = useRef(null);
  const mainReadingRef = useRef(null);
  const calibrationRef = useRef(null);
  const scrollRecognizerRef = useRef(createScrollRecognizer());
  const blinkRecognizerRef = useRef(createTripleBlinkRecognizer());
  const handsFreeRef = useRef(false);
  const modeRef = useRef("read");
  const settingsRef = useRef(null);
  const calibrationResultRef = useRef(null);
  const startingRef = useRef(false);
  const cameraRequestRef = useRef(0);
  const calibrationCancelRef = useRef(null);
  const scrollCheckRef = useRef(null);
  const scrollListenerRef = useRef(null);
  const readingPositionRef = useRef(null);
  const readingCaptureRef = useRef(null);
  const nextReadingCaptureIdRef = useRef(1);
  const lastRecordingUIRef = useRef(0);
  const lastRecordingGapRef = useRef(0);

  const trialRef = useRef(null);
  const nextIdRef = useRef(1);

  const lastVideoTimeRef = useRef(-1);
  const lastUIUpdateRef = useRef(0);
  const lastCalibrationUIRef = useRef(0);
  const lastProcessedAtRef = useRef(0);
  const mountedRef = useRef(true);

  const [cameraStatus, setCameraStatus] = useState(
    "Camera not started"
  );
  const [cameraRunning, setCameraRunning] = useState(false);
  const [loading, setLoading] = useState(false);
  const [faceDetected, setFaceDetected] = useState(false);
  const [liveSignals, setLiveSignals] = useState({});

  const [phase, setPhase] = useState("idle");
  const [testType, setTestType] = useState("up");
  const [remaining, setRemaining] = useState(0);
  const [liveDetection, setLiveDetection] = useState(null);
  const [sessions, setSessions] = useState([]);
  const [mode, setMode] = useState("read");
  const [interactionMode, setInteractionMode] = useState("eye");
  const [handStatus, setHandStatus] = useState(handRecognizerRef.current.getStatus());
  const [showQuickStart, setShowQuickStart] = useState(() => {
    try { return localStorage.getItem("blinkscroll-quick-start-dismissed") !== "true"; }
    catch { return true; }
  });
  const [showPreview, setShowPreview] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [readingProgress, setReadingProgress] = useState(0);
  const [readingSource, setReadingSource] = useState({ status: "loading", text: "" });
  const [chapterReload, setChapterReload] = useState(0);
  const [pinchNotice, setPinchNotice] = useState("Pinch to begin scrolling");
  const pinchWasActiveRef = useRef(false);
  const [handsFree, setHandsFree] = useState(false);
  const [calibrationResult, setCalibrationResult] = useState(null);
  const [calibrationStage, setCalibrationStage] = useState(null);
  const [calibrationRemaining, setCalibrationRemaining] = useState(0);
  const [calibrationProgress, setCalibrationProgress] = useState(0);
  const [calibrationWarning, setCalibrationWarning] = useState("");
  const [calibrationFailure, setCalibrationFailure] = useState(null);
  const [lastGesture, setLastGesture] = useState("No scroll gesture yet");
  const [lastRecognized, setLastRecognized] = useState(null);
  const [scrollAttempt, setScrollAttempt] = useState(null);
  const [recordingActive, setRecordingActive] = useState(false);
  const [recordingProgress, setRecordingProgress] = useState({ seconds: 0, samples: 0 });
  const [readingCaptures, setReadingCaptures] = useState([]);
  const [recognitionStatus, setRecognitionStatus] = useState({
    state: "idle", direction: null, heldSeconds: 0, reason: "Waiting for calibration and hands-free mode",
    relativeScore: null, smoothedScore: null, sampleGapSeconds: null,
  });
  const [settings, setSettings] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem("blinkscroll-settings") ?? "{}");
      return {
        ...DEFAULT_SETTINGS,
        scrollDistance: Number.isFinite(saved.scrollDistance) && saved.scrollDistance >= 150 && saved.scrollDistance <= 600 ? saved.scrollDistance : DEFAULT_SETTINGS.scrollDistance,
        sensitivity: Number.isFinite(saved.sensitivity) && saved.sensitivity >= 0.5 && saved.sensitivity <= 4 ? saved.sensitivity : DEFAULT_SETTINGS.sensitivity,
        holdSeconds: Number.isFinite(saved.holdSeconds) && saved.holdSeconds >= 0.2 && saved.holdSeconds <= 1.2 ? saved.holdSeconds : DEFAULT_SETTINGS.holdSeconds,
        cooldownSeconds: Number.isFinite(saved.cooldownSeconds) && saved.cooldownSeconds >= 0.3 && saved.cooldownSeconds <= 2 ? saved.cooldownSeconds : DEFAULT_SETTINGS.cooldownSeconds,
        handSensitivity: Number.isFinite(saved.handSensitivity) && saved.handSensitivity >= 0.3 && saved.handSensitivity <= 3 ? saved.handSensitivity : DEFAULT_SETTINGS.handSensitivity,
        showDiagnostics: typeof saved.showDiagnostics === "boolean" ? saved.showDiagnostics : false,
        tripleBlink: typeof saved.tripleBlink === "boolean" ? saved.tripleBlink : true,
      };
    } catch {
      return DEFAULT_SETTINGS;
    }
  });
  const protocol = PROTOCOLS[testType];
  const calibrationOpen = calibrationStage !== null;

  useEffect(() => {
    if (!calibrationOpen) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    calibrationCancelRef.current?.focus();
    return () => { document.body.style.overflow = previousOverflow; };
  }, [calibrationOpen]);

  useEffect(() => {
    settingsRef.current = settings;
    try {
      localStorage.setItem("blinkscroll-settings", JSON.stringify(settings));
    } catch {
      // The app remains usable when browser storage is blocked.
    }
  }, [settings]);

  useEffect(() => {
    const preview = previewVideoRef.current;
    if (!preview) return;
    preview.srcObject = streamRef.current;
    if (streamRef.current) preview.play().catch(() => {});
    return () => { preview.srcObject = null; };
  }, [showPreview, mode, cameraRunning]);

  useEffect(() => {
    const controller = new AbortController();
    const loadChapter = async () => {
      setReadingSource({ status: "loading", text: "" });
      setReadingProgress(0);
      try {
        const response = await fetch(`${import.meta.env.BASE_URL}reading/alice-in-wonderland.txt`,
          { signal: controller.signal });
        if (!response.ok || response.headers.get("content-type")?.includes("text/html")) {
          throw new Error("Chapter file unavailable");
        }
        const text = await response.text();
        if (!text.trim()) throw new Error("Chapter file is empty");
        if (!controller.signal.aborted) setReadingSource({ status: "ready", text });
      } catch {
        if (!controller.signal.aborted) setReadingSource({ status: "error", text: "" });
      }
    };
    loadChapter();
    return () => controller.abort();
  }, [chapterReload]);

  function dismissQuickStart() {
    setShowQuickStart(false);
    try { localStorage.setItem("blinkscroll-quick-start-dismissed", "true"); }
    catch { /* The guide can still be hidden for this visit. */ }
  }

  function updateReadingProgress(pane) {
    if (!pane) return;
    const maxTop = Math.max(0, pane.scrollHeight - pane.clientHeight);
    const percent = maxTop > 0 ? Math.round((pane.scrollTop / maxTop) * 100) : 100;
    setReadingProgress((previous) => previous === percent ? previous : percent);
  }

  function stopScrollMotion() {
    const pane = mainReadingRef.current;
    if (pane) pane.scrollTo({ top: pane.scrollTop, behavior: "instant" });
  }

  async function createTrackingLandmarker(task) {
    const vision = await FilesetResolver.forVisionTasks(WASM_URL);
    const options = {
      baseOptions: { modelAssetPath: task === "hand" ? HAND_MODEL_URL : MODEL_URL, delegate: "CPU" },
      runningMode: "VIDEO",
      ...(task === "hand" ? { numHands: 1 } : { numFaces: 1, outputFaceBlendshapes: true }),
    };
    return task === "hand"
      ? HandLandmarker.createFromOptions(vision, options)
      : FaceLandmarker.createFromOptions(vision, options);
  }

  async function activateTrackingTask(task) {
    if (!streamRef.current || activeTaskRef.current === task) return;
    const switchId = ++modelSwitchIdRef.current;
    activeTaskRef.current = null;
    setLoading(true);
    setCameraStatus(`Loading ${task === "hand" ? "hand" : "eye"} tracking…`);
    try {
      const landmarker = await createTrackingLandmarker(task);
      if (!mountedRef.current || switchId !== modelSwitchIdRef.current || !streamRef.current) {
        landmarker.close();
        return;
      }
      landmarkerRef.current?.close();
      handLandmarkerRef.current?.close();
      landmarkerRef.current = task === "eye" ? landmarker : null;
      handLandmarkerRef.current = task === "hand" ? landmarker : null;
      activeTaskRef.current = task;
      lastVideoTimeRef.current = -1;
      lastProcessedAtRef.current = performance.now();
      setCameraStatus("Tracking active");
    } catch (error) {
      if (switchId === modelSwitchIdRef.current && streamRef.current) {
        stopCamera();
        setCameraStatus(`${task === "hand" ? "Hand" : "Eye"} tracking could not load: ${error.message}`);
      }
    } finally {
      if (switchId === modelSwitchIdRef.current && mountedRef.current) setLoading(false);
    }
  }

  function selectInteractionMode(nextMode) {
    if (!["eye", "hand"].includes(nextMode) || nextMode === interactionModeRef.current || loading) return;
    stopReadingRecording("interaction mode changed");
    handsFreeRef.current = false;
    setHandsFree(false);
    stopScrollMotion();
    scrollRecognizerRef.current.reset();
    blinkRecognizerRef.current.reset();
    handRecognizerRef.current.reset("Mode switched; waiting for a hand");
    pinchWasActiveRef.current = false;
    setPinchNotice("Pinch to begin scrolling");
    setLastGesture("No scroll gesture yet");
    setLastRecognized(null);
    handMovementSinceUiRef.current = 0;
    setRecognitionStatus(scrollRecognizerRef.current.getStatus());
    setHandStatus(handRecognizerRef.current.getStatus());
    setFaceDetected(false);
    interactionModeRef.current = nextMode;
    setInteractionMode(nextMode);
    if (streamRef.current && modeRef.current === "read") activateTrackingTask(nextMode);
  }

  function readingCaptureContext(status = scrollRecognizerRef.current.getStatus()) {
    return {
      calibration: calibrationResultRef.current,
      settings: settingsRef.current ?? settings,
      status,
      handsFree: handsFreeRef.current,
      scrollTop: mainReadingRef.current?.scrollTop ?? null,
    };
  }

  function recordReadingEvent(type, details = {}) {
    appendReadingEvent(readingCaptureRef.current, performance.now(), type, details, readingCaptureContext());
  }

  function startReadingRecording() {
    if (readingCaptureRef.current || !streamRef.current || !calibrationResultRef.current ||
        calibrationRef.current || modeRef.current !== "read" || interactionModeRef.current !== "eye") return;
    readingCaptureRef.current = createReadingCapture(nextReadingCaptureIdRef.current++,
      performance.now(), settingsRef.current ?? settings, calibrationResultRef.current);
    lastRecordingUIRef.current = 0;
    setRecordingProgress({ seconds: 0, samples: 0 });
    setRecordingActive(true);
    recordReadingEvent("recordingStarted");
  }

  function stopReadingRecording(reason = "stopped") {
    const capture = readingCaptureRef.current;
    if (!capture) return;
    recordReadingEvent("recordingStopped", { eventReason: reason });
    readingCaptureRef.current = null;
    const finished = finishReadingCapture(capture, performance.now(), reason);
    setReadingCaptures((previous) => [finished, ...previous]);
    setRecordingActive(false);
    setRecordingProgress({ seconds: finished.durationSeconds, samples: finished.sampleCount });
  }

  function downloadReadingRecording(capture) {
    const blob = new Blob([readingCaptureCSV(capture)], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `blinkscroll-reading-${capture.startedAt.replaceAll(":", "-")}-${capture.id}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  function performScroll(direction, source) {
    if (scrollCheckRef.current !== null) clearTimeout(scrollCheckRef.current);
    if (scrollListenerRef.current) {
      scrollListenerRef.current.pane.removeEventListener("scroll", scrollListenerRef.current.handler);
      scrollListenerRef.current.pane.removeEventListener("scrollend", scrollListenerRef.current.endHandler);
      scrollListenerRef.current = null;
    }
    const pane = mainReadingRef.current;
    const attempt = requestReadingScroll(pane, direction, settingsRef.current?.scrollDistance ?? settings.scrollDistance);
    const captureAtScroll = readingCaptureRef.current;
    recordReadingEvent("scrollRequested", { eventDirection: direction, eventSource: source,
      scrollRequested: attempt.requested, scrollBefore: attempt.before, scrollTarget: attempt.target,
      eventReason: attempt.reason });
    const timestamp = new Date().toLocaleTimeString();
    setScrollAttempt({ ...attempt, source, timestamp, direction, changed: attempt.requested ? null : false });
    if (!attempt.requested) return;
    let observedMovement = false;
    const finishCheck = () => {
      const verified = verifyReadingScroll(pane?.isConnected ? pane : null, attempt);
      if (readingCaptureRef.current === captureAtScroll) {
        recordReadingEvent("scrollVerified", { eventDirection: direction, eventSource: source,
          scrollRequested: verified.requested, scrollChanged: verified.changed,
          scrollBefore: verified.before, scrollAfter: verified.after, scrollTarget: verified.target,
          eventReason: verified.reason });
      }
      if (scrollCheckRef.current !== null) clearTimeout(scrollCheckRef.current);
      scrollCheckRef.current = null;
      pane.removeEventListener("scroll", onScroll);
      pane.removeEventListener("scrollend", finishCheck);
      scrollListenerRef.current = null;
      setScrollAttempt({ ...verified, source, timestamp, direction });
      if (source === "eye gesture") {
        setLastGesture(verified.changed
          ? direction === "up" ? "Looked up → text moved down" : "Looked down → text moved up"
          : `Recognized ${direction}, but the reading pane did not move`);
      }
    };
    const onScroll = () => {
      if (observedMovement) return;
      const observed = verifyReadingScroll(pane, attempt);
      if (observed.changed) {
        observedMovement = true;
        setScrollAttempt({ ...observed, reason: "Reading pane moving…", source, timestamp, direction });
      }
    };
    pane.addEventListener("scroll", onScroll, { passive: true });
    pane.addEventListener("scrollend", finishCheck, { passive: true });
    scrollListenerRef.current = { pane, handler: onScroll, endHandler: finishCheck };
    scrollCheckRef.current = setTimeout(finishCheck, 2000);
  }

  function toggleHandsFree() {
    if (!streamRef.current || !calibrationResultRef.current || modeRef.current !== "read" || interactionModeRef.current !== "eye") return;
    handsFreeRef.current = !handsFreeRef.current;
    recordReadingEvent(handsFreeRef.current ? "handsFreeEnabled" : "handsFreeDisabled", { eventSource: "manual" });
    if (!handsFreeRef.current) stopScrollMotion();
    scrollRecognizerRef.current.reset();
    setRecognitionStatus(scrollRecognizerRef.current.getStatus());
    setHandsFree(handsFreeRef.current);
  }

  function cancelCalibration() {
    cancelCalibrationRun(calibrationRef.current);
    calibrationRef.current = null;
    setCalibrationStage(null);
    setCalibrationRemaining(0);
    setCalibrationProgress(0);
    setCalibrationWarning("Calibration canceled. Start again when ready.");
  }

  function changeMode(nextMode) {
    if (nextMode === modeRef.current) return;
    stopReadingRecording("view changed");
    if (modeRef.current === "read" && mainReadingRef.current) {
      readingPositionRef.current = mainReadingRef.current.scrollTop;
    }
    cancelTrial();
    cancelCalibrationRun(calibrationRef.current);
    calibrationRef.current = null;
    setCalibrationStage(null);
    setCalibrationProgress(0);
    handsFreeRef.current = false;
    stopScrollMotion();
    setHandsFree(false);
    scrollRecognizerRef.current.reset();
    setRecognitionStatus(scrollRecognizerRef.current.getStatus());
    blinkRecognizerRef.current.reset();
    handRecognizerRef.current.reset("View switched; pinch released");
    pinchWasActiveRef.current = false;
    setPinchNotice("Pinch to begin scrolling");
    handMovementSinceUiRef.current = 0;
    setHandStatus(handRecognizerRef.current.getStatus());
    setFaceDetected(false);
    modeRef.current = nextMode;
    setMode(nextMode);
    if (streamRef.current) activateTrackingTask(trackingTaskFor(nextMode, interactionModeRef.current));
  }

  function startCalibration() {
    if (!streamRef.current || !faceDetected || modeRef.current !== "read" || interactionModeRef.current !== "eye") return;
    stopReadingRecording("calibration started");
    handsFreeRef.current = false;
    stopScrollMotion();
    setHandsFree(false);
    calibrationResultRef.current = null;
    setCalibrationResult(null);
    setCalibrationWarning("");
    setCalibrationFailure(null);
    scrollRecognizerRef.current.reset();
    setRecognitionStatus(scrollRecognizerRef.current.getStatus());
    blinkRecognizerRef.current.reset();
    calibrationRef.current = createCalibrationRun(performance.now());
    lastCalibrationUIRef.current = 0;
    setCalibrationStage(CALIBRATION_STAGES[0]);
    setCalibrationRemaining(CALIBRATION_STAGES[0].duration);
    setCalibrationProgress(0);
  }

  function updateCalibration(now, values) {
    const current = calibrationRef.current;
    if (!current) return;
    const progress = advanceCalibration(current, now, values);
    if (progress.done) {
      const result = evaluateCalibration(progress.samples);
      calibrationRef.current = null;
      setCalibrationStage(null);
      setCalibrationRemaining(0);
      setCalibrationProgress(1);
      if (result.error) {
        setCalibrationWarning(result.error);
        setCalibrationFailure(result);
      } else {
        calibrationResultRef.current = result;
        setCalibrationResult(result);
      }
      return;
    }
    if (progress.changed) setCalibrationStage(progress.stage);
    if (progress.changed || now - lastCalibrationUIRef.current >= 100) {
      lastCalibrationUIRef.current = now;
      setCalibrationRemaining(progress.remaining);
      setCalibrationProgress(progress.progress);
    }
  }

  function cancelTrial() {
    trialRef.current = null;
    setPhase("idle");
    setRemaining(0);
    setLiveDetection(null);
  }

  function finishTrial() {
    const trial = trialRef.current;

    if (!trial) return;

    trialRef.current = null;

    const { frames, protocol } = trial;

    const session = {
      id: trial.id,
      startedAt: trial.startedAt,
      protocol,
      frames,
      cueTimes: trial.cueTimes,
      gestureBaseline: trial.gestureBaseline ?? null,
      events: trial.events,
      analysis: analyzeSession(protocol.phases, frames),
    };

    setSessions((previous) => [session, ...previous]);
    setPhase("idle");
    setRemaining(0);
    setLiveDetection(null);
  }

  function updateTrial(now, detected, values) {
    const trial = trialRef.current;

    if (!trial) return;

    const elapsed =
      (now - trial.recordingStart) / 1000;

    // Countdown hasn't completed.
    if (elapsed < 0) {
      setRemaining(Math.ceil(-elapsed));
      setPhase("countdown");
      return;
    }

    if (elapsed >= trial.protocol.duration) {
      finishTrial();
      return;
    }

    const currentPhase = getPhase(trial.protocol.phases, elapsed);

    if (!currentPhase) return;

    const phaseChanged = trial.requestedPhase !== currentPhase.id;
    if (phaseChanged) {
      trial.requestedPhase = currentPhase.id;
      setPhase(currentPhase.id);
    }

    // Store every processed video frame, including
    // frames where the face could not be detected.
    const frame = {
      elapsedSeconds: elapsed,
      timestamp: new Date().toISOString(),
      phase: currentPhase.id,
      sampleWindow: getSampleWindow(elapsed, trial.cueTimes[currentPhase.id], currentPhase.settling),
      faceDetected: detected,
      ...values,
    };

    if (currentPhase.id !== INITIAL_NEUTRAL.id) {
      if (trial.gestureBaseline === undefined) {
        const neutralScores = trial.frames
          .filter((sample) => sample.phase === INITIAL_NEUTRAL.id &&
            sample.faceDetected && sample.sampleWindow === "settled")
          .map((sample) => sample.verticalScore);
        trial.gestureBaseline = calculateStats(neutralScores)?.median ?? null;
        setLiveDetection({ baseline: trial.gestureBaseline, events: [] });
      }

      frame.relativeVerticalScore = detected && Number.isFinite(values.verticalScore) &&
        Number.isFinite(trial.gestureBaseline)
        ? values.verticalScore - trial.gestureBaseline
        : null;
      frame.gestureEvent = trial.detectGesture(elapsed, frame.relativeVerticalScore);
      if (frame.gestureEvent) {
        trial.events.push(frame);
        setLiveDetection({ baseline: trial.gestureBaseline, events: [...trial.events] });
      }
    }
    trial.frames.push(frame);

    if (phaseChanged || now - lastUIUpdateRef.current >= 100) {
      setRemaining(
        Math.max(0, currentPhase.end - elapsed)
      );
    }
  }

  function detectFrame() {
    const video = videoRef.current;
    const task = trackingTaskFor(modeRef.current, interactionModeRef.current);
    const landmarker = task === "hand" ? handLandmarkerRef.current : landmarkerRef.current;
    if (!video || !streamRef.current) return;
    if (!landmarker || activeTaskRef.current !== task) {
      animationRef.current = requestAnimationFrame(detectFrame);
      return;
    }

    if (
      video.readyState >= 2 &&
      video.currentTime !== lastVideoTimeRef.current
    ) {
      lastVideoTimeRef.current = video.currentTime;

      const now = performance.now();
      let result;
      try {
        result = landmarker.detectForVideo(video, now);
      } catch (error) {
        stopCamera();
        setCameraStatus(`Tracking error: ${error.message}`);
        return;
      }
      lastProcessedAtRef.current = now;

      if (task === "hand") {
        const pane = mainReadingRef.current;
        const delta = handRecognizerRef.current.update(now / 1000, result.landmarks?.[0] ?? null,
          settingsRef.current?.handSensitivity, pane?.clientHeight);
        const pinchActive = handRecognizerRef.current.getStatus().pinchActive;
        if (pinchActive !== pinchWasActiveRef.current) {
          pinchWasActiveRef.current = pinchActive;
          setPinchNotice(pinchActive ? "Pinch engaged · move your hand" : "Pinch released · scrolling paused");
        }
        const movement = delta !== 0 ? requestHandScroll(pane, delta) : null;
        if (movement?.changed) handMovementSinceUiRef.current += movement.delta;
        if (!handRecognizerRef.current.getStatus().pinchActive) handMovementSinceUiRef.current = 0;
        if (now - lastUIUpdateRef.current >= 100) {
          lastUIUpdateRef.current = now;
          setHandStatus({ ...handRecognizerRef.current.getStatus(),
            currentScrollMovement: handMovementSinceUiRef.current,
            scrollTop: pane?.scrollTop ?? null });
          handMovementSinceUiRef.current = 0;
        }
        animationRef.current = requestAnimationFrame(detectFrame);
        return;
      }

      const detected = result.faceLandmarks.length > 0;

      const categories =
        result.faceBlendshapes?.[0]?.categories ?? [];

      const values = {};

      for (const name of SIGNALS) {
        const match = detected
          ? categories.find(
              (item) => item.categoryName === name
            )
          : null;

        values[name] = match?.score ?? null;
      }

      if (detected && SIGNALS.every(
        (name) => Number.isFinite(values[name])
      )) {
        values.upAverage =
          (values.eyeLookUpLeft +
            values.eyeLookUpRight) / 2;

        values.downAverage =
          (values.eyeLookDownLeft +
            values.eyeLookDownRight) / 2;

        values.verticalScore =
          values.upAverage - values.downAverage;
      } else {
        values.upAverage = null;
        values.downAverage = null;
        values.verticalScore = null;
      }

      updateTrial(now, detected, values);

      if (modeRef.current === "read") {
        updateCalibration(now, values);
        if (!calibrationRef.current && calibrationResultRef.current) {
          const blinked = settingsRef.current?.tripleBlink &&
            blinkRecognizerRef.current.update(
              now / 1000,
              values.eyeBlinkLeft,
              values.eyeBlinkRight
            );
          if (blinked) {
            handsFreeRef.current = !handsFreeRef.current;
            recordReadingEvent(handsFreeRef.current ? "handsFreeEnabled" : "handsFreeDisabled", { eventSource: "triple blink" });
            if (!handsFreeRef.current) stopScrollMotion();
            setHandsFree(handsFreeRef.current);
            scrollRecognizerRef.current.reset();
            setRecognitionStatus(scrollRecognizerRef.current.getStatus());
          } else if (handsFreeRef.current) {
            const gazeScore = values.eyeBlinkLeft < 0.35 && values.eyeBlinkRight < 0.35
              ? values.verticalScore : null;
            const direction = scrollRecognizerRef.current.update(
              now / 1000,
              gazeScore,
              calibrationResultRef.current,
              settingsRef.current,
              values
            );
            if (direction) {
              recordReadingEvent("gestureRecognized", { eventDirection: direction, eventSource: "eye gesture" });
              setRecognitionStatus(scrollRecognizerRef.current.getStatus());
              setLastRecognized({ direction, timestamp: new Date().toLocaleTimeString() });
              performScroll(direction, "eye gesture");
            }
          }
        }
        appendReadingSample(readingCaptureRef.current, now, values, readingCaptureContext());
      }

      if (now - lastUIUpdateRef.current >= 100) {
        lastUIUpdateRef.current = now;
        setFaceDetected(detected);
        setLiveSignals(values);
        if (modeRef.current === "read" && handsFreeRef.current) {
          setRecognitionStatus(scrollRecognizerRef.current.getStatus());
        }
      }
    } else if (calibrationRef.current || (streamRef.current && lastProcessedAtRef.current > 0)) {
      const now = performance.now();
      if (task === "hand") {
        if (now - lastProcessedAtRef.current > 350 && now - lastUIUpdateRef.current >= 100) {
          handRecognizerRef.current.update(now / 1000, null, settingsRef.current?.handSensitivity,
            mainReadingRef.current?.clientHeight);
          setHandStatus(handRecognizerRef.current.getStatus());
          handMovementSinceUiRef.current = 0;
          lastUIUpdateRef.current = now;
        }
        animationRef.current = requestAnimationFrame(detectFrame);
        return;
      }
      if (calibrationRef.current) updateCalibration(now, null);
      if (now - lastProcessedAtRef.current > 1000 && now - lastUIUpdateRef.current >= 100) {
        lastUIUpdateRef.current = now;
        setFaceDetected(false);
        setLiveSignals({});
        if (modeRef.current === "read" && handsFreeRef.current) {
          scrollRecognizerRef.current.update(now / 1000, null, calibrationResultRef.current, settingsRef.current);
          setRecognitionStatus(scrollRecognizerRef.current.getStatus());
        }
      }
      if (readingCaptureRef.current && now - lastProcessedAtRef.current > 1000 &&
          now - lastRecordingGapRef.current >= 1000) {
        lastRecordingGapRef.current = now;
        appendReadingSample(readingCaptureRef.current, now, null, readingCaptureContext());
      }
    }

    if (readingCaptureRef.current) {
      const now = performance.now();
      const seconds = (now - readingCaptureRef.current.startTime) / 1000;
      if (seconds >= MAX_READING_RECORDING_SECONDS) stopReadingRecording("10-minute limit reached");
      else if (now - lastRecordingUIRef.current >= 1000) {
        lastRecordingUIRef.current = now;
        setRecordingProgress({ seconds, samples: readingCaptureRef.current.sampleCount });
      }
    }

    animationRef.current =
      requestAnimationFrame(detectFrame);
  }

  function stopCamera() {
    cameraRequestRef.current += 1;
    modelSwitchIdRef.current += 1;
    stopReadingRecording("camera stopped");
    cancelTrial();
    cancelCalibrationRun(calibrationRef.current);
    calibrationRef.current = null;
    calibrationResultRef.current = null;
    setCalibrationResult(null);
    setCalibrationStage(null);
    setCalibrationRemaining(0);
    setCalibrationProgress(0);
    setCalibrationWarning("");
    setCalibrationFailure(null);
    handsFreeRef.current = false;
    stopScrollMotion();
    setHandsFree(false);
    scrollRecognizerRef.current.reset();
    setRecognitionStatus(scrollRecognizerRef.current.getStatus());
    blinkRecognizerRef.current.reset();
    handRecognizerRef.current.reset("Camera stopped; pinch released");
    pinchWasActiveRef.current = false;
    setPinchNotice("Pinch to begin scrolling");
    setLastGesture("No scroll gesture yet");
    setLastRecognized(null);
    handMovementSinceUiRef.current = 0;
    setHandStatus(handRecognizerRef.current.getStatus());

    if (animationRef.current !== null) {
      cancelAnimationFrame(animationRef.current);
      animationRef.current = null;
    }

    streamRef.current
      ?.getTracks()
      .forEach((track) => track.stop());

    streamRef.current = null;
    landmarkerRef.current?.close();
    handLandmarkerRef.current?.close();
    landmarkerRef.current = null;
    handLandmarkerRef.current = null;
    activeTaskRef.current = null;

    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }

    lastVideoTimeRef.current = -1;
    lastProcessedAtRef.current = 0;
    setCameraRunning(false);
    setLoading(false);
    setFaceDetected(false);
    setLiveSignals({});
    setCameraStatus("Camera stopped");
  }

  async function startCamera() {
    if (startingRef.current || loading || streamRef.current) return;

    startingRef.current = true;
    const requestId = ++cameraRequestRef.current;
    setLoading(true);
    setCameraStatus("Loading MediaPipe...");

    let newStream = null;
    let newLandmarker = null;

    try {
      const task = trackingTaskFor(modeRef.current, interactionModeRef.current);
      newLandmarker = await createTrackingLandmarker(task);

      if (!mountedRef.current || requestId !== cameraRequestRef.current) {
        newLandmarker.close();
        return;
      }
      if (task === "eye") landmarkerRef.current = newLandmarker;
      else handLandmarkerRef.current = newLandmarker;
      activeTaskRef.current = task;

      if (requestId !== cameraRequestRef.current) return;
      setCameraStatus("Requesting webcam access...");

      newStream =
        await navigator.mediaDevices.getUserMedia({
          video: true,
          audio: false,
        });

      if (!mountedRef.current || requestId !== cameraRequestRef.current) {
        newStream.getTracks().forEach((t) => t.stop());
        return;
      }

      streamRef.current = newStream;
      videoRef.current.srcObject = newStream;

      await videoRef.current.play();

      if (!mountedRef.current || requestId !== cameraRequestRef.current) {
        newStream.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
        return;
      }

      lastVideoTimeRef.current = -1;
      lastUIUpdateRef.current = 0;
      lastProcessedAtRef.current = performance.now();

      setCameraRunning(true);
      setCameraStatus("Tracking active");

      detectFrame();
    } catch (error) {
      if (newStream) {
        newStream.getTracks().forEach((t) => t.stop());
      }
      if (requestId === cameraRequestRef.current) {
        streamRef.current = null;
        if (videoRef.current) videoRef.current.srcObject = null;
        newLandmarker?.close();
        landmarkerRef.current = null;
        handLandmarkerRef.current = null;
        activeTaskRef.current = null;
        setCameraRunning(false);
        setCameraStatus(`Error: ${error.message}`);
      }
      console.error(error);
    } finally {
      startingRef.current = false;
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }

  function startTrial() {
    if (
      !streamRef.current ||
      !faceDetected ||
      trialRef.current
    ) {
      return;
    }

    const now = performance.now();

    trialRef.current = {
      id: nextIdRef.current++,
      protocol,
      startedAt: new Date().toLocaleTimeString(),
      recordingStart: now + PREP_SECONDS * 1000,
      requestedPhase: "countdown",
      cueTimes: {},
      frames: [],
      detectGesture: createGazeRecognizer(),
      events: [],
    };

    setPhase("countdown");
    setRemaining(PREP_SECONDS);
  }

  useLayoutEffect(() => {
    const trial = trialRef.current;
    if (!trial) return;

    // Timestamp the committed cue using the same clock as the samples.
    const elapsed = (performance.now() - trial.recordingStart) / 1000;
    if (getPhase(trial.protocol.phases, elapsed)?.id === phase &&
        trial.cueTimes[phase] === undefined) {
      trial.cueTimes[phase] = elapsed;
    }

    if (trial.protocol.id === "reading" && phase === "countdown") {
      readingPaneRef.current?.scrollIntoView({ block: "nearest" });
    }
    if (phase === "reading") {
      readingPaneRef.current?.focus({ preventScroll: true });
    }
  }, [phase]);

  useLayoutEffect(() => {
    if (mode !== "read" || !mainReadingRef.current) return;
    const pane = mainReadingRef.current;
    const maxTop = Math.max(0, pane.scrollHeight - pane.clientHeight);
    // Leave room for a negative scrollTop change on the first upward gaze.
    const initialTop = Math.min(160, maxTop / 2);
    pane.scrollTo({
      top: Math.min(maxTop, readingPositionRef.current ?? initialTop),
      behavior: "instant",
    });
    updateReadingProgress(pane);
  }, [mode]);

  useLayoutEffect(() => {
    if (readingSource.status !== "ready") return;
    readingPositionRef.current = 0;
    const pane = mainReadingRef.current;
    if (pane) {
      pane.scrollTo({ top: 0, behavior: "instant" });
      updateReadingProgress(pane);
    }
  }, [readingSource.text, readingSource.status]);

  useEffect(() => {
    mountedRef.current = true;

    return () => {
      mountedRef.current = false;
      readingCaptureRef.current = null;
      cameraRequestRef.current += 1;
      modelSwitchIdRef.current += 1;
      trialRef.current = null;

      if (animationRef.current !== null) {
        cancelAnimationFrame(animationRef.current);
      }

      streamRef.current
        ?.getTracks()
        .forEach((track) => track.stop());

      landmarkerRef.current?.close();
      handLandmarkerRef.current?.close();
      if (scrollCheckRef.current !== null) clearTimeout(scrollCheckRef.current);
      if (scrollListenerRef.current) {
        scrollListenerRef.current.pane.removeEventListener("scroll", scrollListenerRef.current.handler);
        scrollListenerRef.current.pane.removeEventListener("scrollend", scrollListenerRef.current.endHandler);
      }
    };
  }, []);

  const activePhase = protocol.phases.find(
    (item) => item.id === phase
  );
  const diagnosticReason = !cameraRunning ? "Camera is off" :
    !faceDetected ? "Tracking lost: no face or new frames" :
    calibrationOpen ? "Calibration in progress" :
    !calibrationResult ? "Calibrate to set personalized thresholds" :
    !handsFree ? "Hands-free mode is off" : recognitionStatus.reason;
  const { up: effectiveUpThreshold, down: effectiveDownThreshold } =
    getActivationThresholds(calibrationResult, settings.sensitivity);
  const { up: effectiveUpDirection, down: effectiveDownDirection } =
    getDirectionalThresholds(calibrationResult, settings.sensitivity);
  const currentDifference = Number.isFinite(liveSignals.verticalScore) && calibrationResult
    ? liveSignals.verticalScore - (recognitionStatus.activeBaseline ?? calibrationResult.baseline) : null;
  const smoothedDifference = recognitionStatus.smoothedScore;
  const describeThresholdCrossing = (difference) => !Number.isFinite(difference) || !calibrationResult
    ? "No valid signal yet"
    : difference >= effectiveUpThreshold ? "Up crossed · text down"
      : difference <= -effectiveDownThreshold ? "Down crossed · text up"
        : "Below both thresholds";
  const candidateProgress = recognitionStatus.state === "candidate"
    ? Math.min(100, (recognitionStatus.heldSeconds / settings.holdSeconds) * 100) : 0;
  const quickStartStatus = !cameraRunning
    ? loading ? "Starting camera…" : "Choose a mode, then start the camera and allow access."
    : interactionMode === "eye"
      ? !faceDetected ? "Position your face in the camera view."
        : calibrationOpen ? "Follow the full-screen calibration cues."
          : !calibrationResult ? "Ready to calibrate your eyes."
            : !handsFree ? "Calibration ready. Enable hands-free scrolling."
              : "Eye scrolling is on. Pause it or stop the camera to finish."
      : !handStatus.handDetected ? "Show one hand to the camera."
        : handStatus.pinchActive ? "Dragging. Release the pinch to stop."
          : "Pinch thumb and index finger to start dragging.";
  const trackingSeen = cameraRunning && (interactionMode === "hand" ? handStatus.handDetected : faceDetected);
  const readerFeedback = !cameraRunning ? "Camera off · manual scrolling available"
    : !trackingSeen ? `Tracking lost · ${interactionMode === "hand" ? "show your hand" : "face the camera"}`
      : interactionMode === "hand"
        ? handStatus.currentScrollMovement ? `Text moving ${handStatus.currentScrollMovement > 0 ? "up" : "down"}` : pinchNotice
        : calibrationOpen ? "Calibration in progress"
          : !calibrationResult ? "Face detected · calibrate to begin"
            : !handsFree ? "Face detected · hands-free paused"
              : lastGesture === "No scroll gesture yet" ? "Hands-free on · look up or down" : lastGesture;

  return (
    <div className="app">
      <style>{`
        * { box-sizing: border-box; }

        body {
          margin: 0;
          font-family: Arial, sans-serif;
          background: #f5f7fa;
          color: #17212b;
        }

        button {
          padding: 11px 16px;
          border-radius: 8px;
          border: 1px solid #9aa5b1;
          background: white;
          color: #17212b;
          cursor: pointer;
        }

        button:disabled {
          opacity: .45;
          cursor: not-allowed;
        }

        button.primary {
          color: white;
          background: #2456a6;
          border-color: #2456a6;
        }

        .app {
          max-width: 1050px;
          margin: 0 auto;
          padding: 28px 18px 80px;
        }

        .panel, .session {
          background: white;
          padding: 24px;
          margin: 20px 0;
          border: 1px solid #dde3ea;
          border-radius: 14px;
        }

        .camera {
          width: 100%;
          max-width: 520px;
          border-radius: 12px;
          background: #222;
          transform: scaleX(-1);
        }

        .actions {
          display: flex;
          gap: 10px;
          flex-wrap: wrap;
          margin: 18px 0;
        }

        .signal-grid {
          display: grid;
          grid-template-columns: repeat(2, 1fr);
          gap: 12px;
        }

        .signal {
          background: #f3f6f9;
          border-radius: 8px;
          padding: 12px;
          display: flex;
          justify-content: space-between;
          gap: 8px;
          font-size: 14px;
        }

        .trial-status {
          padding: 25px;
          border-radius: 12px;
          text-align: center;
          background: #eef2f7;
          margin: 20px 0;
        }

        .trial-status h2 {
          font-size: 32px;
          margin: 8px 0;
        }

        .trial-status .timer {
          font-size: 48px;
          font-weight: bold;
        }

        .phase-track {
          display: grid;
          grid-auto-columns: 1fr;
          grid-auto-flow: column;
          gap: 4px;
          margin: 18px 0;
        }

        .phase-track div {
          text-align: center;
          padding: 12px 6px;
          border-radius: 8px;
          font-size: 13px;
          background: #e9edf2;
        }

        .phase-track .current {
          background: #d5eadf;
          outline: 2px solid #3f9f75;
          font-weight: bold;
        }

        .reading-pane {
          height: min(16rem, 50vh);
          overflow-y: auto;
          overscroll-behavior: contain;
          border: 1px solid #9aa5b1;
          border-radius: 12px;
          padding: 18px 22px;
          text-align: left;
        }

        .reading-pane article {
          max-width: 68ch;
          margin: 0 auto;
          line-height: 1.6;
        }

        .reading-pane p + p {
          margin-top: 1em;
        }

        .reading-fixation {
          display: grid;
          place-items: center;
          height: 100%;
        }

        .table-wrapper {
          overflow-x: auto;
          margin: 20px 0;
        }

        table {
          border-collapse: collapse;
          width: 100%;
          min-width: 560px;
          font-size: 14px;
        }

        th, td {
          padding: 10px;
          text-align: left;
          border-bottom: 1px solid #e2e6eb;
          font-variant-numeric: tabular-nums;
        }

        th { background: #f1f4f7; }

        .session-header {
          display: flex;
          justify-content: space-between;
          align-items: start;
          flex-wrap: wrap;
          gap: 12px;
        }

        .comparison {
          background: #f2f6fa;
          padding: 18px;
          border-radius: 12px;
          margin: 22px 0;
        }

        .comparison-grid {
          display: grid;
          grid-template-columns: repeat(3, 1fr);
          gap: 12px;
        }

        .comparison-grid div {
          display: flex;
          flex-direction: column;
          gap: 6px;
        }

        .comparison-grid strong {
          font-size: 24px;
          font-variant-numeric: tabular-nums;
        }

        .chart {
          margin: 28px 0;
          padding: 16px;
          border: 1px solid #dde3ea;
          border-radius: 12px;
        }

        .legend, .phase-legend {
          display: flex;
          gap: 18px;
          flex-wrap: wrap;
          font-size: 13px;
          margin: 12px 0;
        }

        .legend span {
          display: inline-flex;
          align-items: center;
          gap: 7px;
        }

        .legend i {
          width: 12px;
          height: 12px;
          display: inline-block;
          border-radius: 3px;
        }

        .legend .cue-marker {
          width: 2px;
          background: #6d4d1d;
        }

        .phase-legend {
          justify-content: space-between;
          color: #536273;
        }

        .note, small {
          color: #536273;
        }

        @media (max-width: 600px) {
          .signal-grid { grid-template-columns: 1fr; }
          .panel, .session { padding: 14px; }
          .comparison-grid strong { font-size: 17px; }
          .app { padding: 12px; }
        }
      `}</style>

      <div inert={calibrationOpen}>
      <header className="mvp-header">
        <div>
          <span className="eyebrow">PRIVACY-FIRST READING</span>
          <h1>BlinkScroll</h1>
          <p>Move through a story with your eyes or hand.</p>
        </div>
        <nav className="view-tabs" aria-label="Application view">
          <button className={mode === "read" ? "selected" : ""} onClick={() => changeMode("read")} disabled={loading}>Reading</button>
          <button className={mode === "lab" ? "selected" : ""} onClick={() => changeMode("lab")} disabled={loading}>Feasibility Lab</button>
        </nav>
      </header>

      <div className={`camera-dock ${mode === "lab" ? "visible" : "concealed"}`}>
        <video ref={videoRef} className="camera" autoPlay muted playsInline aria-label="Live webcam preview" aria-hidden={mode !== "lab"} />
      </div>

      {mode === "read" && (
        <main className="reader-layout">
          <aside className="reader-sidebar">
            <section className="control-card">
              <div className="controls-heading">
                <div><span className="eyebrow">GET STARTED</span><h2>Reading controls</h2></div>
                <button className="text-button" onClick={() => setShowQuickStart((open) => !open)} aria-expanded={showQuickStart} aria-controls="quick-start-help">Help</button>
              </div>
              <div className="interaction-tabs" role="group" aria-label="Interaction mode">
                <button className={interactionMode === "eye" ? "selected" : ""} aria-pressed={interactionMode === "eye"} onClick={() => selectInteractionMode("eye")} disabled={loading}>Eye Scrolling</button>
                <button className={interactionMode === "hand" ? "selected" : ""} aria-pressed={interactionMode === "hand"} onClick={() => selectInteractionMode("hand")} disabled={loading}>Pinch &amp; Drag</button>
              </div>
              <p className="tracking-line"><span className={cameraRunning && (interactionMode === "hand" ? handStatus.handDetected : faceDetected) ? "status-dot ready" : "status-dot"} />{cameraStatus}{cameraRunning ? interactionMode === "hand" ? handStatus.handDetected ? " · Hand detected" : " · Show one hand" : faceDetected ? " · Face detected" : " · No face detected" : ""}</p>
              <div className="control-actions">
                <button className="primary" onClick={startCamera} disabled={loading || cameraRunning}>{loading ? "Starting…" : "Start Camera"}</button>
                <button onClick={stopCamera} disabled={!cameraRunning && !loading}>Stop Camera</button>
              </div>
              <div className="secondary-actions">
                <button onClick={() => setShowSettings((open) => !open)} aria-expanded={showSettings} aria-controls="reading-settings">{showSettings ? "Hide settings" : "Settings"}</button>
                <button onClick={() => setShowPreview((open) => !open)} aria-expanded={showPreview}>{showPreview ? "Hide preview" : "Show preview"}</button>
              </div>
              {showPreview && <div className="reader-preview" id="reader-preview">
                <video ref={previewVideoRef} autoPlay muted playsInline aria-label="Optional webcam preview" />
                {!cameraRunning && <span>Preview appears when the camera starts</span>}
              </div>}
              {interactionMode === "hand" && <p className="microcopy">Raise one hand, pinch thumb and index finger, then move the pinched hand up or down. Release to stop. Eye calibration is not needed.</p>}
              {interactionMode === "eye" && <>
              <div className="control-divider" />
              <button onClick={startCalibration} disabled={!cameraRunning || !faceDetected || calibrationStage !== null}>
                {calibrationResult ? "Recalibrate eyes" : "Calibrate eyes"}
              </button>
              {calibrationWarning && <p className="warning" role="alert">{calibrationWarning}</p>}
              {calibrationFailure && (
                <p className="microcopy">Clear samples: center {calibrationFailure.counts?.neutralBefore ?? 0}/{calibrationFailure.counts?.neutralAfter ?? 0}, up {calibrationFailure.counts?.up ?? 0}, down {calibrationFailure.counts?.down ?? 0}. Up separation {fmt(calibrationFailure.upSeparation, 4)}; down separation {fmt(calibrationFailure.downSeparation, 4)}.</p>
              )}
              {calibrationResult && <p className="success">Calibration ready. Personalized thresholds are active for this camera session.</p>}
              <div className="control-divider" />
              <button className={handsFree ? "toggle-on" : ""} onClick={toggleHandsFree} disabled={!cameraRunning || !calibrationResult || calibrationStage !== null}>
                {handsFree ? "Pause hands-free scrolling" : "Enable hands-free scrolling"}
              </button>
              <p className="microcopy">{!calibrationResult ? "Calibrate to enable hands-free scrolling." : settings.tripleBlink ? "Or triple-blink to toggle. The manual button always works." : "Use the button to toggle hands-free scrolling."}</p>
              </>}
              <div className="quick-start-inline" id="quick-start-help" aria-label="Quick start help" hidden={!showQuickStart}>
                <p><strong>Eye:</strong> Allow camera, calibrate, enable hands-free. Look up/down to scroll; pause to stop.</p>
                <p><strong>Pinch &amp; Drag:</strong> Allow camera, pinch and move your hand. Release to stop; no calibration needed.</p>
                <p className="quick-start-status" role="status">{quickStartStatus}</p>
                <button onClick={dismissQuickStart}>Got it</button>
              </div>
            </section>
            <section className="control-card settings-card" id="reading-settings" hidden={!showSettings}>
              <span className="eyebrow">MAKE IT YOURS</span>
              <h2>Settings</h2>
              {interactionMode === "eye" && <>
              <label>Scroll distance <strong>{settings.scrollDistance} px</strong>
                <input type="range" min="150" max="600" step="10" value={settings.scrollDistance} onChange={(event) => setSettings((previous) => ({ ...previous, scrollDistance: Number(event.target.value) }))} />
              </label>
              <label>Gesture sensitivity <strong>{settings.sensitivity.toFixed(2)}×</strong>
                <input type="range" min="0.5" max="4" step="0.1" value={settings.sensitivity} onChange={(event) => setSettings((previous) => ({ ...previous, sensitivity: Number(event.target.value) }))} />
              </label>
              <label>Minimum gaze hold <strong>{Math.round(settings.holdSeconds * 1000)} ms</strong>
                <input type="range" min="0.2" max="1.2" step="0.05" value={settings.holdSeconds} onChange={(event) => setSettings((previous) => ({ ...previous, holdSeconds: Number(event.target.value) }))} />
              </label>
              <label>Gesture cooldown <strong>{settings.cooldownSeconds.toFixed(1)} s</strong>
                <input type="range" min="0.3" max="2" step="0.1" value={settings.cooldownSeconds} onChange={(event) => setSettings((previous) => ({ ...previous, cooldownSeconds: Number(event.target.value) }))} />
              </label>
              <label className="check-setting"><input type="checkbox" checked={settings.tripleBlink} onChange={(event) => setSettings((previous) => ({ ...previous, tripleBlink: event.target.checked }))} /> Triple-blink toggle</label>
              </>}
              {interactionMode === "hand" && <label>Hand scroll sensitivity <strong>{settings.handSensitivity.toFixed(1)}×</strong>
                <input type="range" min="0.3" max="3" step="0.1" value={settings.handSensitivity} onChange={(event) => setSettings((previous) => ({ ...previous, handSensitivity: Number(event.target.value) }))} />
              </label>}
              <label className="check-setting"><input type="checkbox" checked={settings.showDiagnostics} onChange={(event) => setSettings((previous) => ({ ...previous, showDiagnostics: event.target.checked }))} /> Show diagnostics</label>
              <p className="microcopy">{interactionMode === "hand" ? "Higher sensitivity moves the text farther for the same hand movement. Only preferences are saved locally." : "Thresholds are personalized but experimental. If comfortable gazes stay below both thresholds, try sensitivity 2–3×. Higher values reduce the gesture margin while staying outside measured neutral variation. If reading causes accidental scrolling, lower sensitivity or increase the hold time. Only these preferences are saved locally."}</p>
            </section>
          </aside>

          <section className="reader-card">
            <div className="reader-heading">
              <div>
                <span className="eyebrow">THE READING ROOM</span>
                <h2>Alice's Adventures in Wonderland — Chapter I: Down the Rabbit-Hole</h2>
                <p>by Lewis Carroll</p>
              </div>
              <span className={`mode-pill ${(interactionMode === "hand" ? handStatus.pinchActive : handsFree) ? "active" : ""}`} role="status">
                {interactionMode === "hand" ? handStatus.pinchActive ? "● Pinch dragging" : "○ Pinch ready" : handsFree ? "● Hands-free on" : "○ Hands-free off"}
              </span>
            </div>
            <div className={`reader-feedback ${trackingSeen ? "tracking" : ""}`} role="status" aria-live="polite">
              <span className="status-dot" />{readerFeedback}
            </div>
            <div ref={mainReadingRef} className="main-reading-pane" tabIndex={0} aria-label="Scrollable reading content" onScroll={(event) => updateReadingProgress(event.currentTarget)}>
              <ReadingPassage source={readingSource} onRetry={() => setChapterReload((count) => count + 1)} />
            </div>
            <div className="reading-progress" role="progressbar" aria-label="Reading progress" aria-valuenow={readingSource.status === "ready" ? readingProgress : 0} aria-valuemin={0} aria-valuemax={100}>
              <span style={{ width: `${readingSource.status === "ready" ? readingProgress : 0}%` }} />
            </div>
            <p className="reading-hint">{interactionMode === "hand" ? "Hand up → text up. Hand down → text down. Release your pinch to stop." : `${lastGesture} · From the beginning, look down to advance and up to move back.`} Manual scrolling stays available.</p>
          </section>

          <aside className="reader-extras" aria-label="Optional reading tools">

            {interactionMode === "eye" && <details className="control-card recording-card">
              <summary>Reading session <small>Optional measurements</small></summary>
              <p className="microcopy">Record gaze signals and recognition decisions while you read. No video or images are saved.</p>
              <button className={recordingActive ? "toggle-on" : ""}
                onClick={recordingActive ? () => stopReadingRecording() : startReadingRecording}
                disabled={!recordingActive && (!cameraRunning || !calibrationResult || calibrationOpen)}>
                {recordingActive ? "Stop recording" : "Start recording"}
              </button>
              {recordingActive && <p className="recording-indicator" role="status">● Recording · {Math.floor(recordingProgress.seconds)} s · {recordingProgress.samples} samples</p>}
              <p className="microcopy">Start after calibration, then read and try your normal eye gestures. Recording stops automatically after 10 minutes, if you stop the camera, or if you leave Reading.</p>
              {readingCaptures.length > 0 && <div className="recording-history">
                <strong>Completed recordings</strong>
                {readingCaptures.map((capture) => <div className="recording-item" key={capture.id}>
                  <span>{new Date(capture.startedAt).toLocaleString()} · {Math.round(capture.durationSeconds)} s · {capture.sampleCount} samples · {capture.gestureCount} recognized</span>
                  <div className="recording-actions">
                    <button onClick={() => downloadReadingRecording(capture)}>Download CSV</button>
                    <button onClick={() => setReadingCaptures((previous) => previous.filter((item) => item.id !== capture.id))}>Delete</button>
                  </div>
                </div>)}
              </div>}
              <p className="microcopy">Recordings remain in this tab’s memory until you download, delete, or refresh. Tell me how many up/down attempts you made when you share the CSV.</p>
            </details>}



            {settings.showDiagnostics && interactionMode === "eye" && (
              <section className="control-card diagnostics-card">
                <span className="eyebrow">LIVE DIAGNOSTICS</span>
                <h2>Why isn’t it scrolling?</h2>
                <dl className="diagnostic-grid">
                  <div><dt>Average up</dt><dd>{fmt(liveSignals.upAverage, 4)}</dd></div>
                  <div><dt>Average down</dt><dd>{fmt(liveSignals.downAverage, 4)}</dd></div>
                  <div><dt>Vertical score (up − down)</dt><dd>{fmt(liveSignals.verticalScore, 4)}</dd></div>
                  <div><dt>Neutral baseline</dt><dd>{fmt(calibrationResult?.baseline, 4)}</dd></div>
                  <div><dt>Active baseline after release</dt><dd>{fmt(recognitionStatus.activeBaseline ?? calibrationResult?.baseline, 4)}</dd></div>
                  <div><dt>Difference from neutral</dt><dd>{fmt(currentDifference, 4)}</dd></div>
                  <div><dt>Smoothed relative score</dt><dd>{fmt(recognitionStatus.smoothedScore, 4)}</dd></div>
                  <div><dt>Up threshold (relative)</dt><dd>{Number.isFinite(effectiveUpThreshold) ? `+${fmt(effectiveUpThreshold, 4)}` : "—"}</dd></div>
                  <div><dt>Down threshold (relative)</dt><dd>{Number.isFinite(effectiveDownThreshold) ? `−${fmt(effectiveDownThreshold, 4)}` : "—"}</dd></div>
                  <div><dt>Up-direction evidence</dt><dd>{calibrationResult?.directional ? `${fmt(liveSignals.upAverage, 4)} / ${fmt(effectiveUpDirection, 4)} needed` : "—"}</dd></div>
                  <div><dt>Down-direction evidence</dt><dd>{calibrationResult?.directional ? `${fmt(liveSignals.downAverage, 4)} / ${fmt(effectiveDownDirection, 4)} needed` : "—"}</dd></div>
                  <div><dt>Raw vertical crossing</dt><dd>{describeThresholdCrossing(currentDifference)}</dd></div>
                  <div><dt>Smoothed vertical crossing</dt><dd>{describeThresholdCrossing(smoothedDifference)}</dd></div>
                  <div><dt>Recognition state</dt><dd>{handsFree ? recognitionStatus.state : "idle"}</dd></div>
                  <div><dt>Gesture to release</dt><dd>{handsFree ? recognitionStatus.releaseDirection ?? "—" : "—"}</dd></div>
                  <div><dt>Candidate direction</dt><dd>{handsFree ? recognitionStatus.direction ?? "—" : "—"}</dd></div>
                  <div><dt>Candidate held</dt><dd>{fmt(handsFree ? recognitionStatus.heldSeconds : 0, 2)} / {settings.holdSeconds.toFixed(2)} s</dd></div>
                  <div><dt>Last sample gap</dt><dd>{Number.isFinite(recognitionStatus.sampleGapSeconds) ? `${fmt(recognitionStatus.sampleGapSeconds, 3)} s` : "—"}</dd></div>
                  <div><dt>Hands-free</dt><dd>{handsFree ? "Enabled" : "Disabled"}</dd></div>
                  <div><dt>Face tracking</dt><dd>{cameraRunning && faceDetected ? "Active" : "Inactive"}</dd></div>
                </dl>
                {recognitionStatus.state === "candidate" && handsFree && (
                  <div className="gesture-feedback" role="status">
                    <strong>{recognitionStatus.direction === "up" ? "Upward gaze detected · text will move down" : "Downward gaze detected · text will move up"}</strong>
                    <span>Keep holding: {fmt(recognitionStatus.heldSeconds, 2)} / {settings.holdSeconds.toFixed(2)} s</span>
                    <div className="gesture-progress" role="progressbar" aria-label="Gesture hold progress" aria-valuenow={Math.round(candidateProgress)} aria-valuemin={0} aria-valuemax={100}>
                      <span style={{ width: `${candidateProgress}%` }} />
                    </div>
                  </div>
                )}
                <p className="diagnostic-reason"><strong>Current blocker:</strong> {diagnosticReason}</p>
                <p><strong>Last recognized:</strong> {lastRecognized ? `${lastRecognized.direction} gaze → text ${lastRecognized.direction === "up" ? "down" : "up"} at ${lastRecognized.timestamp}` : "None yet"}</p>
                <div className="control-divider" />
                <p className="microcopy">Check the reading pane without the webcam. These buttons use the same scrolling function as eye gestures.</p>
                <div className="diagnostic-actions">
                  <button onClick={() => performScroll("up", "test button")}>Test Text Down (up gaze)</button>
                  <button onClick={() => performScroll("down", "test button")}>Test Text Up (down gaze)</button>
                </div>
                <p><strong>Last scroll attempt:</strong> {scrollAttempt ? `${scrollAttempt.source}, ${scrollAttempt.direction} gaze → text ${scrollAttempt.direction === "up" ? "down" : "up"} at ${scrollAttempt.timestamp} — ${scrollAttempt.reason}` : "None yet"}</p>
                {scrollAttempt && <p>Pane scrollTop: {fmt(scrollAttempt.before, 1)} → {fmt(scrollAttempt.after, 1)} px · Change {Number.isFinite(scrollAttempt.after) && Number.isFinite(scrollAttempt.before) ? fmt(scrollAttempt.after - scrollAttempt.before, 1) : "—"} px · Target {fmt(scrollAttempt.target, 1)} px · Maximum {fmt(scrollAttempt.maxTop, 1)} px · Moved: {scrollAttempt.changed === null ? "Checking…" : scrollAttempt.changed ? "Yes" : "No"}</p>}
              </section>
            )}
            {settings.showDiagnostics && interactionMode === "hand" && <section className="control-card diagnostics-card">
              <span className="eyebrow">LIVE DIAGNOSTICS</span>
              <h2>Hand tracking</h2>
              <dl className="diagnostic-grid">
                <div><dt>Hand detected</dt><dd>{handStatus.handDetected ? "Yes" : "No"}</dd></div>
                <div><dt>Pinch active</dt><dd>{handStatus.pinchActive ? "Yes" : "No"}</dd></div>
                <div><dt>Normalized pinch distance</dt><dd>{fmt(handStatus.pinchDistance, 3)}</dd></div>
                <div><dt>Vertical hand position</dt><dd>{fmt(handStatus.positionY, 3)}</dd></div>
                <div><dt>Vertical movement delta</dt><dd>{fmt(handStatus.movementDelta, 4)}</dd></div>
                <div><dt>Current scroll movement</dt><dd>{fmt(handStatus.currentScrollMovement ?? 0, 1)} px / update</dd></div>
                <div><dt>Reading scrollTop</dt><dd>{fmt(handStatus.scrollTop, 1)} px</dd></div>
                <div><dt>Tracking status</dt><dd>{cameraRunning ? handStatus.reason : "Camera off"}</dd></div>
              </dl>
              <p className="microcopy">Pinch to engage; open your fingers to release. A missing hand immediately ends dragging.</p>
            </section>}
          </aside>
        </main>
      )}

      {mode === "lab" && <>
      <p>Automated eye tracking, gaze measurements, and repeatability testing.</p>
      <section className="panel">
        <h2>1. Camera & Tracking</h2>

        <p>{cameraStatus}</p>

        <div className="actions">
          <button
            className="primary"
            onClick={startCamera}
            disabled={loading || cameraRunning}
          >
            {loading ? "Loading..." : "Start Tracking"}
          </button>

          <button
            onClick={stopCamera}
            disabled={!cameraRunning && !loading}
          >
            Stop Tracking
          </button>
        </div>

        <p>
          Face detected:{" "}
          <strong>{faceDetected ? "YES" : "NO"}</strong>
        </p>

        <h3>Live Measurements</h3>

        <div className="signal-grid">
          {SIGNALS.map((name) => (
            <div className="signal" key={name}>
              <span>{name}</span>
              <strong>
                {faceDetected
                  ? fmt(liveSignals[name])
                  : "—"}
              </strong>
            </div>
          ))}
        </div>
      </section>

      <section className="panel">
        <h2>2. Feasibility Tests</h2>

        <label>
          Test type{" "}
          <select
            value={testType}
            onChange={(event) => setTestType(event.target.value)}
            disabled={phase !== "idle"}
          >
            {Object.values(PROTOCOLS).map(({ id, label }) => (
              <option key={id} value={id}>{label}</option>
            ))}
          </select>
        </label>

        <p>
          {testType === "reading"
            ? "Look at the dot to establish your neutral baseline. After the reading cue, read naturally for one minute. Use your trackpad or keyboard to scroll the passage as needed."
            : `Look straight ahead, ${testType === "up" ? "look up" : "look down"} naturally at the cue, then return to center. Keep your head still and move only your eyes. The first ${SETTLING_SECONDS * 1000} ms after each cue are marked as settling.`}
        </p>

        <div className="phase-track">
          {protocol.phases.map((item) => (
            <div
              key={item.id}
              className={
                phase === item.id ? "current" : ""
              }
            >
              {item.label}
              <br />
              {item.duration}s
            </div>
          ))}
        </div>

        <div className="actions">
          <button
            className="primary"
            onClick={startTrial}
            disabled={
              !cameraRunning ||
              !faceDetected ||
              phase !== "idle"
            }
          >
            Start Repetition
          </button>

          <button
            onClick={cancelTrial}
            disabled={phase === "idle"}
          >
            Cancel Repetition
          </button>
        </div>

        {phase !== "idle" && (
          <div
            className="trial-status"
            role="status"
            aria-live="polite"
          >
            <h2>
              {phase === "countdown"
                ? "GET READY"
                : activePhase?.instruction}
            </h2>

            <div className="timer">
              {Math.ceil(remaining)}
            </div>

            <p>
              {phase === "countdown"
                ? "Recording begins automatically"
                : `${activePhase?.label} — seconds remaining`}
            </p>
          </div>
        )}

        {testType === "reading" && phase !== "idle" && (
          <section
            ref={readingPaneRef}
            className="reading-pane"
            aria-label="Reading passage"
            tabIndex={phase === "reading" ? 0 : undefined}
          >
            {phase === "reading"
              ? <ReadingPassage source={readingSource} onRetry={() => setChapterReload((count) => count + 1)} showTitle />
              : <span className="reading-fixation" aria-hidden="true">●</span>}
          </section>
        )}
        {phase !== "idle" && (
          <GestureLog
            baseline={liveDetection?.baseline}
            events={liveDetection?.events ?? []}
            protocol={protocol}
          />
        )}
      </section>

      <section className="panel">
        <h2>3. Session History</h2>

        <p>
          Completed repetitions: {sessions.length}
        </p>

        {sessions.length > 0 && (
          <button
            disabled={phase !== "idle"}
            onClick={() => setSessions([])}
          >
            Clear Session History
          </button>
        )}

        {sessions.length === 0 && (
          <p>No completed repetitions yet.</p>
        )}

        {sessions.map((session) => (
          <SessionResults
            key={session.id}
            session={session}
          />
        ))}
      </section>

      <p className="note">
        All webcam processing and trial analysis happen
        locally in your browser. Measurement sessions
        are kept in memory and are not uploaded.
        Download CSV files before refreshing the page
        if you want to preserve your results.
      </p>
      </>}
      {mode === "read" && <p className="privacy-note">Webcam frames and eye/hand measurements stay in this browser. MediaPipe models and runtime are downloaded when needed; camera frames are not uploaded.</p>}
      </div>
      {calibrationStage && (
        <CalibrationOverlay
          stage={calibrationStage}
          stageIndex={CALIBRATION_STAGES.findIndex((item) => item.id === calibrationStage.id)}
          remaining={calibrationRemaining}
          progress={calibrationProgress}
          onCancel={cancelCalibration}
          cancelRef={calibrationCancelRef}
        />
      )}
    </div>
  );
}
