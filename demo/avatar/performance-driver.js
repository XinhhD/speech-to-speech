// @ts-check

import { normalizePerformanceCue } from "./performance-cue.js";

/**
 * Turns realtime call state plus an assistant-audio envelope into a small set
 * of normalized performance controls. The renderer is deliberately separate:
 * presets can keep swapping authored frames while an uploaded portrait uses
 * the same controls to animate a canvas rig.
 *
 * All values are deterministic for a given clock and seed, which keeps the
 * motion testable and makes preview mode useful for visual regression checks.
 */

/** @typedef {"natural" | "speaking" | "happy" | "caring"} AvatarExpression */

/**
 * @typedef AvatarPerformanceFrame
 * @property {number} energy Smoothed assistant energy, 0..1.
 * @property {number} mouthOpen Vertical mouth opening, 0..1.
 * @property {number} mouthWide Horizontal articulation/smile, 0..1.
 * @property {number} blink Eyelid closure, 0..1.
 * @property {number} gazeX Horizontal gaze, -1..1.
 * @property {number} gazeY Vertical gaze, -1..1.
 * @property {number} headX Horizontal head drift, -1..1.
 * @property {number} headY Vertical head drift/nod, -1..1.
 * @property {number} headRoll Head roll, -1..1.
 * @property {number} breath Slow breathing phase, 0..1.
 * @property {number} smile Emotional smile amount, 0..1.
 * @property {number} care Gentle/concerned expression amount, 0..1.
 * @property {number} lean Forward emphasis, 0..1.
 * @property {boolean} cueActive Whether a model-authored cue is currently active.
 */

const EXPRESSIONS = new Set(["natural", "speaking", "happy", "caring"]);

/**
 * Convert an analyser peak into a perceptual speech envelope. The small floor
 * rejects decoder/speaker noise; the power curve keeps quiet syllables visible.
 *
 * @param {unknown} value
 */
export function normalizeAssistantLevel(value) {
  const level = clamp(Number(value) || 0, 0, 1);
  const aboveFloor = clamp((level - 0.012) / 0.7, 0, 1);
  return Math.pow(aboveFloor, 0.72);
}

/**
 * Symmetric close/open curve for one blink.
 * @param {number} progress 0..1
 */
export function blinkCurve(progress) {
  const phase = clamp(progress, 0, 1);
  if (phase === 0 || phase === 1) return 0;
  return Math.pow(Math.sin(Math.PI * phase), 0.72);
}

export class AvatarPerformanceDriver {
  /**
   * @param {{
   *   now?: () => number;
   *   seed?: number;
   *   random?: () => number;
   * }} [options]
   */
  constructor(options = {}) {
    this._now = options.now || (() => performance.now());
    this._seed = (Number(options.seed) || 0x51f15e) >>> 0;
    this._externalRandom =
      typeof options.random === "function" ? options.random : null;

    this.state = "idle";
    /** @type {AvatarExpression} */
    this.expression = "natural";
    this.motion = 0.46;
    this.reducedMotion = false;
    this.audible = false;
    this._audioTarget = 0;
    this._energy = 0;
    this._lastAt = null;
    this._nextBlinkAt = null;
    this._blinkStartedAt = null;
    this._blinkDuration = 170;
    /** @type {import("./performance-cue.js").AvatarPerformanceCue | null} */
    this._cue = null;
    this._cueStartedAt = 0;
  }

  /** @param {string} state */
  setState(state) {
    this.state = typeof state === "string" ? state : "idle";
  }

  /** @param {unknown} expression */
  setExpression(expression) {
    this.expression = EXPRESSIONS.has(String(expression))
      ? /** @type {AvatarExpression} */ (expression)
      : "natural";
  }

  /** @param {unknown} motion A normalized 0..1 amount. */
  setMotion(motion) {
    this.motion = clamp(Number(motion) || 0, 0, 1);
  }

  /** @param {boolean} reduced */
  setReducedMotion(reduced) {
    this.reducedMotion = Boolean(reduced);
  }

  /**
   * @param {unknown} level Normalized analyser level, 0..1.
   * @param {boolean} [audible] Actual speaker playout state. It is deliberately
   *   independent from response lifecycle so queued tail audio keeps animating.
   */
  setAudioLevel(level, audible = Number(level) > 0) {
    this._audioTarget = normalizeAssistantLevel(level);
    this.audible = Boolean(audible);
  }

  /**
   * Apply one bounded, provider-neutral performance cue.
   * @param {unknown} cue
   */
  applyCue(cue) {
    this._cue = normalizePerformanceCue(cue);
    this._cueStartedAt = this._now();
    return this._cue;
  }

  clearCue() {
    this._cue = null;
    this._cueStartedAt = 0;
  }

  /** Reset transient speech and blink state without changing character tuning. */
  reset() {
    this._audioTarget = 0;
    this._energy = 0;
    this.audible = false;
    this._lastAt = null;
    this._nextBlinkAt = null;
    this._blinkStartedAt = null;
    this.clearCue();
  }

  /**
   * @param {number} [at]
   * @returns {AvatarPerformanceFrame}
   */
  sample(at = this._now()) {
    const now = Number.isFinite(at) ? at : this._now();
    const elapsed =
      this._lastAt === null ? 16 : clamp(now - this._lastAt, 0, 5_000);
    this._lastAt = now;

    const speechTarget = this.audible ? this._audioTarget : 0;
    const tau = speechTarget > this._energy ? 58 : 185;
    const blend = 1 - Math.exp(-elapsed / tau);
    this._energy += (speechTarget - this._energy) * blend;
    if (this._energy < 0.001) this._energy = 0;

    const time = now / 1000;
    const cue = this._activeCue(now);
    const emotion = cue?.emotion;
    const baselineSmile = expressionSmile(this.expression);
    const baselineCare = expressionCare(this.expression);
    const smile = cue
      ? lerp(baselineSmile, cueSmile(emotion), cue.intensity)
      : baselineSmile;
    const care = cue
      ? lerp(baselineCare, cueCare(emotion), cue.intensity)
      : baselineCare;
    const syllable =
      0.72 +
      0.18 * Math.sin(time * 18.7 + 0.8) +
      0.1 * Math.sin(time * 31.1 + 2.4);
    const mouthOpen = clamp(this._energy * syllable * 1.22, 0, 1);
    const mouthWide = clamp(
      0.3 + smile * 0.48 + this._energy * (0.12 + 0.08 * Math.sin(time * 8.2)),
      0,
      1,
    );

    const motion = this.reducedMotion ? 0 : this.motion;
    const listening =
      this.state === "listening" || this.state === "user-speaking";
    const thinking = this.state === "processing";
    const speaking = this.state === "ai-speaking";
    const gazeScale = motion * (speaking ? 0.34 : listening ? 0.2 : 0.55);
    let gazeX = gazeScale * (
      0.68 * Math.sin(time * 0.43 + 0.7) +
      0.24 * Math.sin(time * 0.19 + 2.1)
    );
    let gazeY = clamp(
      gazeScale * 0.42 * Math.sin(time * 0.31 + 1.8) -
        (thinking ? 0.2 * motion : 0),
      -1,
      1,
    );
    if (cue && !this.reducedMotion) {
      const directed = cueGaze(cue.gaze);
      gazeX =
        gazeX * (1 - cue.intensity) + directed.x * cue.intensity;
      gazeY =
        gazeY * (1 - cue.intensity) + directed.y * cue.intensity;
    }

    const engaged = listening || speaking;
    let headX = motion * (
      0.5 * Math.sin(time * (engaged ? 0.72 : 0.34) + 0.2) +
      0.16 * Math.sin(time * 0.21 + 2.8)
    );
    const conversationalNod = speaking
      ? this._energy * 0.38 * Math.sin(time * 4.6)
      : listening
        ? 0.1 * Math.sin(time * 1.35)
        : 0;
    let headY = motion * (
      0.32 * Math.sin(time * 0.48 + 1.3) + conversationalNod
    );
    let headRoll = motion * (
      0.42 * Math.sin(time * 0.27 + 2.2) +
        (care ? -0.24 : smile > 0.8 ? 0.1 : 0)
    );
    let lean = 0;
    if (cue && !this.reducedMotion) {
      const gesture = cueGesture(
        cue.gesture,
        now - this._cueStartedAt,
        cue.durationMs,
        cue.intensity,
      );
      headX += gesture.x;
      headY += gesture.y;
      headRoll += gesture.roll;
      lean = gesture.lean;
    }
    const breath = this.reducedMotion
      ? 0.5
      : 0.5 + 0.5 * Math.sin(time * 1.18 + 0.5);

    return {
      energy: round(this._energy),
      mouthOpen: round(mouthOpen),
      mouthWide: round(mouthWide),
      blink: round(this.reducedMotion ? 0 : this._sampleBlink(now)),
      gazeX: round(clamp(gazeX, -1, 1)),
      gazeY: round(clamp(gazeY, -1, 1)),
      headX: round(clamp(headX, -1, 1)),
      headY: round(clamp(headY, -1, 1)),
      headRoll: round(clamp(headRoll, -1, 1)),
      breath: round(clamp(breath, 0, 1)),
      smile: round(smile),
      care: round(care),
      lean: round(clamp(lean, 0, 1)),
      cueActive: Boolean(cue),
    };
  }

  /** @param {number} now */
  _activeCue(now) {
    return this._cue;
  }

  /** @param {number} now */
  _sampleBlink(now) {
    if (this._nextBlinkAt === null) {
      this._nextBlinkAt = now + 850 + this._random() * 1_150;
    }

    // Advance missed blinks after a background-tab pause. At most a handful of
    // iterations are needed because the interval is measured in seconds.
    for (let guard = 0; guard < 8; guard++) {
      if (this._blinkStartedAt !== null) {
        const progress = (now - this._blinkStartedAt) / this._blinkDuration;
        if (progress <= 1) return blinkCurve(progress);
        this._blinkStartedAt = null;
      }
      if (now < this._nextBlinkAt) return 0;
      this._blinkStartedAt = this._nextBlinkAt;
      this._blinkDuration = 145 + this._random() * 70;
      this._nextBlinkAt =
        this._blinkStartedAt +
        this._blinkDuration +
        2_450 +
        this._random() * 3_400;
    }

    // Very large clock jumps should not produce an unbounded catch-up loop.
    this._blinkStartedAt = null;
    this._nextBlinkAt = now + 1_800;
    return 0;
  }

  _random() {
    if (this._externalRandom) {
      return clamp(Number(this._externalRandom()) || 0, 0, 0.999999);
    }
    this._seed = (Math.imul(1_664_525, this._seed) + 1_013_904_223) >>> 0;
    return this._seed / 0x1_0000_0000;
  }
}

/** @param {AvatarExpression} expression */
function expressionSmile(expression) {
  if (expression === "happy") return 0.94;
  if (expression === "speaking") return 0.24;
  if (expression === "caring") return 0.08;
  return 0.14;
}

/** @param {AvatarExpression} expression */
function expressionCare(expression) {
  return expression === "caring" ? 1 : 0;
}

/** @param {import("./performance-cue.js").PerformanceEmotion | undefined} emotion */
function cueSmile(emotion) {
  const values = {
    neutral: 0.14,
    warm: 0.58,
    joyful: 0.97,
    playful: 0.88,
    caring: 0.12,
    concerned: 0.02,
    surprised: 0.2,
    thoughtful: 0.1,
  };
  return values[emotion || "neutral"];
}

/** @param {import("./performance-cue.js").PerformanceEmotion | undefined} emotion */
function cueCare(emotion) {
  const values = {
    neutral: 0,
    warm: 0.22,
    joyful: 0,
    playful: 0,
    caring: 0.86,
    concerned: 1,
    surprised: 0.08,
    thoughtful: 0.35,
  };
  return values[emotion || "neutral"];
}

/** @param {import("./performance-cue.js").PerformanceGaze} gaze */
function cueGaze(gaze) {
  const values = {
    user: { x: 0, y: 0 },
    center: { x: 0, y: 0 },
    away_left: { x: -0.68, y: 0.04 },
    away_right: { x: 0.68, y: 0.04 },
    down: { x: -0.05, y: 0.58 },
    up: { x: 0.04, y: -0.58 },
  };
  return values[gaze];
}

/**
 * @param {import("./performance-cue.js").PerformanceGesture} gesture
 * @param {number} elapsed
 * @param {number} duration
 * @param {number} intensity
 */
function cueGesture(gesture, elapsed, duration, intensity) {
  const windowMs = Math.max(800, Math.min(duration, 1_800));
  const progress = clamp(elapsed / windowMs, 0, 1);
  const envelope = Math.sin(Math.PI * progress);
  const pulse = Math.sin(Math.PI * 2 * progress);
  const amount = clamp(intensity, 0, 1);
  if (gesture === "nod") {
    return { x: 0, y: pulse * envelope * amount * 0.68, roll: 0, lean: 0 };
  }
  if (gesture === "shake") {
    return { x: pulse * envelope * amount * 0.7, y: 0, roll: 0, lean: 0 };
  }
  if (gesture === "tilt") {
    return { x: 0, y: 0, roll: -envelope * amount * 0.62, lean: 0 };
  }
  if (gesture === "lean_in") {
    return {
      x: 0,
      y: -envelope * amount * 0.16,
      roll: 0,
      lean: envelope * amount,
    };
  }
  return { x: 0, y: 0, roll: 0, lean: 0 };
}

/** @param {number} value @param {number} min @param {number} max */
function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/** @param {number} from @param {number} to @param {number} amount */
function lerp(from, to, amount) {
  return from + (to - from) * clamp(amount, 0, 1);
}

/** Avoid noisy CSS attributes while retaining more precision than a frame needs. */
function round(value) {
  return Math.round(value * 10_000) / 10_000;
}
