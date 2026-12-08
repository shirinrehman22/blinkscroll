export const GAZE_RULE = {
  upThreshold: 0.10,
  downThreshold: -0.28,
  holdSeconds: 0.5,
};

const MAX_SAMPLE_GAP = 0.1;

export function createGazeRecognizer() {
  const { upThreshold, downThreshold, holdSeconds } = GAZE_RULE;
  let previousTime = null;
  let pendingDirection = null;
  let holdStart = 0;
  let waitingForNeutral = false;

  return function detectGesture(time, relativeScore) {
    if (previousTime !== null && time - previousTime > MAX_SAMPLE_GAP) {
      pendingDirection = null;
    }
    previousTime = time;

    if (!Number.isFinite(relativeScore)) {
      pendingDirection = null;
      return null;
    }

    if (waitingForNeutral) {
      if (relativeScore >= downThreshold / 2 && relativeScore <= upThreshold / 2) {
        waitingForNeutral = false;
      }
      return null;
    }

    let direction = null;
    if (relativeScore >= upThreshold) direction = "up";
    if (relativeScore <= downThreshold) direction = "down";

    if (direction !== pendingDirection) {
      pendingDirection = direction;
      holdStart = time;
    }
    if (direction === null || time - holdStart < holdSeconds) return null;

    pendingDirection = null;
    waitingForNeutral = true;
    return direction;
  };
}
