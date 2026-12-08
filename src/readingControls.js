export const DEFAULT_SETTINGS = {
  scrollDistance: 320,
  sensitivity: 1,
  holdSeconds: 0.45,
  cooldownSeconds: 0.8,
  handSensitivity: 1,
  showDiagnostics: false,
  tripleBlink: true,
};

export const BLINK_RULE = {
  closeScore: 0.58,
  openScore: 0.3,
  minClosedSeconds: 0.06,
  maxClosedSeconds: 0.6,
  minBetweenBlinks: 0.16,
  maxBetweenBlinks: 1.1,
  maxSampleGap: 0.25,
};

export const CALIBRATION_SETTLING_SECONDS = 0.4;
export const CALIBRATION_STAGES = [
  { id: "neutralBefore", label: "Look center", symbol: "●", tone: "neutral", duration: 3, collect: true },
  { id: "restAfterNeutral", label: "Relax", symbol: "◎", tone: "rest", duration: 2, collect: false },
  { id: "up", label: "Look up", symbol: "↑", tone: "up", duration: 3, collect: true },
  { id: "restAfterUp", label: "Relax", symbol: "◎", tone: "rest", duration: 2, collect: false },
  { id: "down", label: "Look down", symbol: "↓", tone: "down", duration: 3, collect: true },
  { id: "restAfterDown", label: "Relax", symbol: "◎", tone: "rest", duration: 2, collect: false },
  { id: "neutralAfter", label: "Look center", symbol: "●", tone: "neutral", duration: 3, collect: true },
];
export const CALIBRATION_DURATION = CALIBRATION_STAGES.reduce((sum, stage) => sum + stage.duration, 0);

export function createCalibrationRun(startTime) {
  return {
    canceled: false,
    startTime,
    stageStart: startTime,
    stageIndex: 0,
    samples: Object.fromEntries(CALIBRATION_STAGES.filter((stage) => stage.collect).map(({ id }) => [id, []])),
  };
}

export function cancelCalibrationRun(run) {
  if (run) run.canceled = true;
}

export function advanceCalibration(run, now, values) {
  if (run.canceled) return { canceled: true, done: false, samples: run.samples };
  let stage = CALIBRATION_STAGES[run.stageIndex];
  let changed = false;
  while (stage && now - run.stageStart >= stage.duration * 1000) {
    run.stageStart += stage.duration * 1000;
    run.stageIndex += 1;
    stage = CALIBRATION_STAGES[run.stageIndex];
    changed = true;
  }
  if (!stage) return { done: true, changed, progress: 1, samples: run.samples };

  const stageElapsed = (now - run.stageStart) / 1000;
  const isClearSample = values && Number.isFinite(values.verticalScore) &&
    Number.isFinite(values.upAverage) && Number.isFinite(values.downAverage) &&
    Number.isFinite(values.eyeBlinkLeft) && Number.isFinite(values.eyeBlinkRight) &&
    values.eyeBlinkLeft < 0.35 && values.eyeBlinkRight < 0.35;
  if (stage.collect && stageElapsed >= CALIBRATION_SETTLING_SECONDS && isClearSample) {
    run.samples[stage.id].push({
      verticalScore: values.verticalScore,
      upAverage: values.upAverage,
      downAverage: values.downAverage,
    });
  }
  return {
    done: false,
    changed,
    stage,
    remaining: Math.max(0, stage.duration - stageElapsed),
    progress: Math.min(1, Math.max(0, (now - run.startTime) / (CALIBRATION_DURATION * 1000))),
  };
}

const sorted = (values) => values.filter(Number.isFinite).sort((a, b) => a - b);
const median = (values) => {
  const items = sorted(values);
  if (!items.length) return null;
  const middle = Math.floor(items.length / 2);
  return items.length % 2 ? items[middle] : (items[middle - 1] + items[middle]) / 2;
};

// The CPU model can skip frames; three sustained samples are still required.
const MAX_GESTURE_SAMPLE_GAP = 0.65;

function quantile(values, fraction) {
  const items = sorted(values);
  if (!items.length) return null;
  return items[Math.floor((items.length - 1) * fraction)];
}

function smoothPhase(values) {
  return values.map((_, index) => median(values.slice(Math.max(0, index - 2), index + 1)));
}

export function evaluateCalibration(samples) {
  const phases = ["neutralBefore", "up", "down", "neutralAfter"].map((id) => samples[id] ?? []);
  const counts = Object.fromEntries(["neutralBefore", "up", "down", "neutralAfter"].map((id, index) => [id, phases[index].length]));
  if (phases.some((values) => values.length < 8)) {
    return { error: "Not enough clear face samples in every gaze position. Keep your face in view and retry.", counts };
  }

  const [beforeSamples, upSamples, downSamples, afterSamples] = phases;
  const signal = (values, key) => values.map((sample) => typeof sample === "number" ? sample : sample[key]);
  const before = smoothPhase(signal(beforeSamples, "verticalScore"));
  const up = smoothPhase(signal(upSamples, "verticalScore"));
  const down = smoothPhase(signal(downSamples, "verticalScore"));
  const after = smoothPhase(signal(afterSamples, "verticalScore"));
  const neutral = [...before, ...after];
  const baseline = median(neutral);
  const upDelta = median(up) - baseline;
  const downDelta = baseline - median(down);
  const neutralLow = quantile(neutral, 0.1);
  const neutralHigh = quantile(neutral, 0.9);
  const neutralSpread = neutralHigh - neutralLow;
  const minimumSeparation = Math.max(0.015, neutralSpread * 0.3);
  const upSeparation = median(up) - neutralHigh;
  const downSeparation = neutralLow - median(down);

  // Judge each gesture against the neutral distribution, not a fixed
  // model-score magnitude that may be impossible for a particular user.
  if (upSeparation < minimumSeparation || downSeparation < minimumSeparation) {
    const weak = [upSeparation < minimumSeparation ? "upward" : null,
      downSeparation < minimumSeparation ? "downward" : null].filter(Boolean).join(" and ");
    return {
      error: `The ${weak} signal overlaps neutral gaze. Keep your head still and retry, or inspect the live scores.`,
      counts, upDelta, downDelta, neutralSpread, upSeparation, downSeparation,
    };
  }

  // Calibrate against the quieter end of a sustained gesture, rather than its
  // median or peak. Match the same three-frame smoothing used by recognition.
  // Remain beyond neutral P90/P10; hold and multi-frame checks reject spikes.
  const activationFraction = 0.15;
  const upReachableGap = Math.max(upSeparation * 0.1, quantile(up, 0.25) - neutralHigh);
  const downReachableGap = Math.max(downSeparation * 0.1, neutralLow - quantile(down, 0.75));
  const upThreshold = neutralHigh + upReachableGap * activationFraction - baseline;
  const downThreshold = baseline - (neutralLow - downReachableGap * activationFraction);
  const neutralUpOffset = neutralHigh - baseline;
  const neutralDownOffset = baseline - neutralLow;
  let directional = null;
  if (phases.every((phase) => phase.every((sample) => typeof sample === "object" &&
    Number.isFinite(sample.upAverage) && Number.isFinite(sample.downAverage)))) {
    const neutralUp = [...smoothPhase(signal(beforeSamples, "upAverage")), ...smoothPhase(signal(afterSamples, "upAverage"))];
    const neutralDown = [...smoothPhase(signal(beforeSamples, "downAverage")), ...smoothPhase(signal(afterSamples, "downAverage"))];
    const upNeutralHigh = quantile(neutralUp, 0.9);
    const downNeutralHigh = quantile(neutralDown, 0.9);
    const upGesture = smoothPhase(signal(upSamples, "upAverage"));
    const downGesture = smoothPhase(signal(downSamples, "downAverage"));
    const upGap = median(upGesture) - upNeutralHigh;
    const downGap = median(downGesture) - downNeutralHigh;
    if (upGap <= 0 || downGap <= 0) {
      const weak = [upGap <= 0 ? "upward" : null, downGap <= 0 ? "downward" : null].filter(Boolean).join(" and ");
      return { error: `The ${weak} eye-direction score did not rise above neutral. Keep your head steady and retry calibration.`, counts, upDelta, downDelta };
    }
    // The vertical threshold stays permissive for comfortable gestures.
    // Matching eye-direction evidence must be stronger: ordinary reading can
    // cross the vertical threshold briefly without a deliberate directional cue.
    const directionFraction = 0.35;
    directional = {
      upNeutralHigh, downNeutralHigh,
      upThreshold: upNeutralHigh + Math.max(upGap * 0.1, quantile(upGesture, 0.25) - upNeutralHigh) * directionFraction,
      downThreshold: downNeutralHigh + Math.max(downGap * 0.1, quantile(downGesture, 0.25) - downNeutralHigh) * directionFraction,
    };
  }
  return { baseline, upThreshold, downThreshold, upDelta, downDelta,
    neutralSpread, neutralUpOffset, neutralDownOffset, upSeparation, downSeparation, directional, counts };
}

export function getActivationThresholds(calibration, sensitivity) {
  if (!calibration) return { up: null, down: null };
  const safeSensitivity = Number.isFinite(sensitivity) && sensitivity > 0 ? sensitivity : 1;
  const upNeutral = Math.max(0, calibration.neutralUpOffset ?? 0);
  const downNeutral = Math.max(0, calibration.neutralDownOffset ?? 0);
  return {
    up: upNeutral + Math.max(0, calibration.upThreshold - upNeutral) / safeSensitivity,
    down: downNeutral + Math.max(0, calibration.downThreshold - downNeutral) / safeSensitivity,
  };
}

export function getDirectionalThresholds(calibration, sensitivity) {
  if (!calibration?.directional) return { up: null, down: null };
  const safeSensitivity = Number.isFinite(sensitivity) && sensitivity > 0 ? sensitivity : 1;
  const { directional } = calibration;
  return {
    up: directional.upNeutralHigh + Math.max(0, directional.upThreshold - directional.upNeutralHigh) / safeSensitivity,
    down: directional.downNeutralHigh + Math.max(0, directional.downThreshold - directional.downNeutralHigh) / safeSensitivity,
  };
}

export function createScrollRecognizer() {
  let previousTime = null;
  let samples = [];
  let upSamples = [];
  let downSamples = [];
  let state = "idle";
  let direction = null;
  let holdStart = null;
  let cooldownUntil = 0;
  let neutralStart = null;
  let releaseDirection = null;
  let baselineOffset = 0;
  let calibratedBaseline = null;
  let candidateFrames = 0;
  let strongFrames = 0;
  let status = { state: "idle", direction: null, heldSeconds: 0,
    reason: "Waiting for calibration and hands-free mode", relativeScore: null,
    smoothedScore: null, sampleGapSeconds: null };

  function report(reason, time, relativeScore, smoothedScore, sampleGapSeconds) {
    status = {
      state,
      direction,
      heldSeconds: state === "candidate" ? Math.max(0, time - holdStart) : 0,
      reason,
      relativeScore,
      smoothedScore,
      sampleGapSeconds,
      releaseDirection,
      activeBaseline: calibratedBaseline === null ? null : calibratedBaseline + baselineOffset,
    };
  }

  return {
    getStatus() { return { ...status }; },
    reset() {
      previousTime = null;
      samples = [];
      upSamples = [];
      downSamples = [];
      state = "idle";
      direction = null;
      holdStart = null;
      neutralStart = null;
      releaseDirection = null;
      baselineOffset = 0;
      calibratedBaseline = null;
      candidateFrames = 0;
      strongFrames = 0;
      status = { state: "idle", direction: null, heldSeconds: 0,
        reason: "Waiting for a valid gaze sample", relativeScore: null,
        smoothedScore: null, sampleGapSeconds: null };
    },
    update(time, score, calibration, settings, signals = null) {
      calibratedBaseline = calibration?.baseline ?? null;
      const gap = previousTime === null ? null : time - previousTime;
      const candidateInterrupted = state === "candidate" && gap !== null && (gap <= 0 || gap > MAX_GESTURE_SAMPLE_GAP);
      if (gap !== null && (gap <= 0 || gap > MAX_GESTURE_SAMPLE_GAP)) {
        samples = [];
        upSamples = [];
        downSamples = [];
        holdStart = null;
        neutralStart = null;
        candidateFrames = 0;
        strongFrames = 0;
        // A gap cannot act as a neutral return; cooldown/neutral gates stay armed.
        if (state === "candidate") state = "idle";
      }
      previousTime = time;
      if (!Number.isFinite(score) || !calibration) {
        samples = [];
        upSamples = [];
        downSamples = [];
        holdStart = null;
        neutralStart = null;
        candidateFrames = 0;
        strongFrames = 0;
        if (state === "candidate") state = "idle";
        report("Tracking lost or blink detected; gesture hold reset", time, null, null, gap);
        return null;
      }

      const relative = score - calibration.baseline - baselineOffset;
      samples.push(relative);
      if (samples.length > 3) samples.shift();
      if (signals && Number.isFinite(signals.upAverage) && Number.isFinite(signals.downAverage)) {
        upSamples.push(signals.upAverage);
        downSamples.push(signals.downAverage);
        if (upSamples.length > 3) upSamples.shift();
        if (downSamples.length > 3) downSamples.shift();
      } else {
        upSamples = [];
        downSamples = [];
      }
      const smoothed = median(samples);
      // Calibration already validated separation; a fixed floor could make
      // a valid calibrated gesture impossible to reach.
      const { up, down } = getActivationThresholds(calibration, settings.sensitivity);
      const directionalThresholds = getDirectionalThresholds(calibration, settings.sensitivity);
      const crossed = smoothed >= up ? "up" : smoothed <= -down ? "down" : null;
      const confirmed = (which) => !calibration.directional ||
        (which === "up" ? median(upSamples) : median(downSamples)) >=
          directionalThresholds[which];
      const next = crossed && confirmed(crossed) ? crossed : null;
      // A candidate may briefly dip below activation as the model jitters.
      // It still needs several actual threshold crossings before it can fire.
      const continuing = state === "candidate" && direction && confirmed(direction) &&
        (direction === "up" ? smoothed >= up * 0.8 : smoothed <= -down * 0.8);
      const active = next ?? (continuing ? direction : null);

      if (state === "triggered") state = "cooldown";
      if (state === "cooldown") {
        if (time < cooldownUntil) {
          report(`Cooldown: ${Math.max(0, cooldownUntil - time).toFixed(2)} s remaining`, time, relative, smoothed, gap);
          return null;
        }
        state = "waiting for neutral";
      }
      if (state === "waiting for neutral") {
        // Re-arm on release of the gesture that fired. Requiring both sides
        // of a narrow neutral band can trap the recognizer when baseline
        // drifts slightly or the opposite signal changes while reading.
        const neutralOffset = releaseDirection === "up"
          ? Math.max(0, calibration.neutralUpOffset ?? 0)
          : Math.max(0, calibration.neutralDownOffset ?? 0);
        const activation = releaseDirection === "up" ? up : down;
        const releaseMagnitude = Math.max(activation * 0.8, (activation + neutralOffset) / 2);
        const released = releaseDirection === "up"
          ? smoothed < releaseMagnitude : smoothed > -releaseMagnitude;
        if (!released) neutralStart = null;
        else if (neutralStart === null) neutralStart = time;
        else if (time - neutralStart >= 0.25) {
          state = "idle";
          // Recentre only after a sustained release. Otherwise a small change
          // in resting gaze can remain beyond the opposite gesture threshold.
          baselineOffset += smoothed;
          samples = [];
          upSamples = [];
          downSamples = [];
          releaseDirection = null;
        }
        const target = releaseDirection === "up" ? `< +${releaseMagnitude.toFixed(4)}` : `> −${releaseMagnitude.toFixed(4)}`;
        report(state === "idle" ? "Gesture released; ready" : `Release ${releaseDirection} gaze: smoothed ${smoothed.toFixed(4)} must be ${target} for 0.25 s`, time, relative, smoothed, gap);
        return null;
      }

      if (active === null) {
        state = "idle";
        direction = null;
        holdStart = null;
        candidateFrames = 0;
        strongFrames = 0;
        report(gap !== null && gap > MAX_GESTURE_SAMPLE_GAP ? `Frame gap ${gap.toFixed(2)} s reset candidate` : crossed ? `${crossed} vertical threshold crossed, but matching eye-direction score is too low` : "Smoothed score below both thresholds", time, relative, smoothed, gap);
        return null;
      }
      if (state !== "candidate" || direction !== active) {
        state = "candidate";
        direction = active;
        holdStart = time;
        candidateFrames = 1;
        strongFrames = next === active ? 1 : 0;
        report(candidateInterrupted ? `Frame gap ${gap.toFixed(2)} s reset ${active} hold` : `${active} threshold crossed; hold gaze`, time, relative, smoothed, gap);
        return null;
      }
      candidateFrames += 1;
      if (next === active) strongFrames += 1;
      if (time - holdStart < settings.holdSeconds || candidateFrames < 3 || strongFrames < 3) {
        report(`${active} candidate: hold ${settings.holdSeconds.toFixed(2)} s (${strongFrames} confirming frames)`, time, relative, smoothed, gap);
        return null;
      }
      state = "triggered";
      releaseDirection = active;
      cooldownUntil = time + settings.cooldownSeconds;
      neutralStart = null;
      direction = null;
      holdStart = null;
      candidateFrames = 0;
      strongFrames = 0;
      report(`${active} gesture triggered`, time, relative, smoothed, gap);
      return active;
    },
  };
}

export function scrollReadingPaneBy(pane, change, behavior = "instant") {
  if (!pane) return { requested: false, reason: "Reading pane is unavailable" };
  const before = pane.scrollTop;
  const maxTop = Math.max(0, pane.scrollHeight - pane.clientHeight);
  if (maxTop < 1) return { requested: false, reason: "Reading pane has no overflow", before, maxTop };
  if (!Number.isFinite(change)) return { requested: false, reason: "Invalid scroll movement", before, maxTop };
  const target = Math.max(0, Math.min(maxTop, before + change));
  if (Math.abs(target - before) < 0.01) return { requested: false, reason: "Reading pane at boundary", before, maxTop, target };
  pane.scrollTo({ top: target, behavior });
  return { requested: true, before, maxTop, target };
}

export function requestReadingScroll(pane, direction, distance) {
  // Eye direction describes the gaze, not the movement of the document.
  // Negative scrollTop shifts visible text down; positive shifts it up.
  const change = direction === "up" ? -distance : distance;
  const result = scrollReadingPaneBy(pane, change, "smooth");
  if (!result.requested) return { ...result,
    reason: result.reason === "Reading pane at boundary" ? direction === "up" ? "Already at top" : "Already at bottom" : result.reason };
  return { ...result, reason: "Smooth scroll requested",
    direction, textMovement: direction === "up" ? "down" : "up" };
}

export function verifyReadingScroll(pane, attempt) {
  if (!attempt.requested) return { ...attempt, changed: false, after: pane?.scrollTop ?? null };
  const after = pane?.scrollTop ?? null;
  const changed = Number.isFinite(after) &&
    (attempt.direction === "up" ? attempt.before - after >= 1 : after - attempt.before >= 1);
  return { ...attempt, after, changed,
    reason: changed ? "Reading pane moved" : "Scroll request did not move the reading pane" };
}

export function createTripleBlinkRecognizer(rule = BLINK_RULE) {
  let closedAt = null;
  let lastBlinkAt = null;
  let count = 0;
  let lastTime = null;

  return {
    reset() {
      closedAt = null;
      lastBlinkAt = null;
      count = 0;
      lastTime = null;
    },
    update(time, left, right) {
      if (!Number.isFinite(left) || !Number.isFinite(right)) {
        closedAt = null;
        count = 0;
        return false;
      }
      if (lastTime !== null && time - lastTime > rule.maxSampleGap) {
        closedAt = null;
        count = 0;
      }
      lastTime = time;
      if (lastBlinkAt !== null && time - lastBlinkAt > rule.maxBetweenBlinks) count = 0;
      if (closedAt === null) {
        if (left >= rule.closeScore && right >= rule.closeScore) closedAt = time;
        return false;
      }
      if (left > rule.openScore || right > rule.openScore) return false;
      const duration = time - closedAt;
      closedAt = null;
      if (duration < rule.minClosedSeconds || duration > rule.maxClosedSeconds ||
          (lastBlinkAt !== null && time - lastBlinkAt < rule.minBetweenBlinks)) return false;
      count = lastBlinkAt !== null && time - lastBlinkAt <= rule.maxBetweenBlinks ? count + 1 : 1;
      lastBlinkAt = time;
      if (count < 3) return false;
      count = 0;
      lastBlinkAt = null;
      return true;
    },
  };
}
