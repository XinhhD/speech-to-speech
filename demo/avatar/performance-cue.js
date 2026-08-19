// @ts-check

/** @typedef {"neutral" | "warm" | "joyful" | "playful" | "caring" | "concerned" | "surprised" | "thoughtful"} PerformanceEmotion */
/** @typedef {"none" | "nod" | "shake" | "tilt" | "lean_in"} PerformanceGesture */
/** @typedef {"user" | "center" | "away_left" | "away_right" | "down" | "up"} PerformanceGaze */
/** @typedef {"natural" | "soft" | "bright" | "reassuring" | "excited" | "serious" | "playful"} PerformanceDelivery */

/**
 * @typedef AvatarPerformanceCue
 * @property {PerformanceEmotion} emotion
 * @property {PerformanceGesture} gesture
 * @property {PerformanceGaze} gaze
 * @property {PerformanceDelivery} delivery
 * @property {number} intensity
 * @property {number} durationMs
 */

const EMOTIONS = new Set([
  "neutral",
  "warm",
  "joyful",
  "playful",
  "caring",
  "concerned",
  "surprised",
  "thoughtful",
]);
const GESTURES = new Set(["none", "nod", "shake", "tilt", "lean_in"]);
const GAZES = new Set([
  "user",
  "center",
  "away_left",
  "away_right",
  "down",
  "up",
]);
const DELIVERIES = new Set([
  "natural",
  "soft",
  "bright",
  "reassuring",
  "excited",
  "serious",
  "playful",
]);

export const AVATAR_PERFORMANCE_TOOL_NAME = "set_avatar_performance";

export const PERFORMANCE_TOOL_INSTRUCTIONS =
  "You can coordinate the virtual companion's face, gaze, gesture, and voice " +
  "delivery with set_avatar_performance. Use it only when a visible emotional " +
  "change would improve the next meaningful spoken reply. Call it silently, " +
  "without speaking first, at most once and as the final tool of that response. " +
  "Do not narrate the call. The client starts the spoken follow-up after the " +
  "tool output arrives, so put the actual answer in that follow-up.";

export const AVATAR_PERFORMANCE_TOOL = Object.freeze({
  type: "function",
  name: AVATAR_PERFORMANCE_TOOL_NAME,
  description:
    "Set the virtual companion's visible emotion, gaze, gesture, and spoken " +
    "delivery for the next reply. Call this at most once, as the final tool " +
    "immediately before an emotionally meaningful spoken reply. Do not mention " +
    "the tool or its arguments to the user.",
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: {
      emotion: {
        type: "string",
        enum: [...EMOTIONS],
        description: "The emotion the face should communicate.",
      },
      gesture: {
        type: "string",
        enum: [...GESTURES],
        description: "One restrained head/body gesture, or none.",
      },
      gaze: {
        type: "string",
        enum: [...GAZES],
        description: "Where the companion should look.",
      },
      delivery: {
        type: "string",
        enum: [...DELIVERIES],
        description: "How the following spoken reply should sound.",
      },
      intensity: {
        type: "number",
        minimum: 0,
        maximum: 1,
        description: "Subtle 0 to expressive 1.",
      },
      duration_ms: {
        type: "integer",
        minimum: 800,
        maximum: 12_000,
        description:
          "Gesture envelope and silent-response fallback window. Once speech " +
          "is audible, the emotional baseline may remain through its tail.",
      },
    },
    required: [
      "emotion",
      "gesture",
      "gaze",
      "delivery",
      "intensity",
      "duration_ms",
    ],
  },
});

const DELIVERY_INSTRUCTIONS = Object.freeze({
  natural: "Use a natural conversational delivery with relaxed pacing.",
  soft: "For this response, speak softly and gently with calm pacing.",
  bright: "For this response, sound bright, warm, and lightly upbeat.",
  reassuring:
    "For this response, sound steady, reassuring, and emotionally present.",
  excited:
    "For this response, sound genuinely excited with lively but clear pacing.",
  serious:
    "For this response, use a calm, grounded, and appropriately serious tone.",
  playful:
    "For this response, sound lightly playful and affectionate without exaggeration.",
});

/**
 * Convert an untrusted provider/tool payload into the renderer's canonical,
 * bounded vocabulary. Free-form strings never become prompts or CSS values.
 *
 * @param {unknown} input
 * @returns {AvatarPerformanceCue}
 */
export function normalizePerformanceCue(input) {
  const value =
    input && typeof input === "object"
      ? /** @type {Record<string, unknown>} */ (input)
      : {};
  return {
    emotion: member(value.emotion, EMOTIONS, "neutral"),
    gesture: member(value.gesture, GESTURES, "none"),
    gaze: member(value.gaze, GAZES, "user"),
    delivery: member(value.delivery, DELIVERIES, "natural"),
    intensity: clampNumber(value.intensity, 0, 1, 0.58),
    durationMs: Math.round(
      clampNumber(value.duration_ms ?? value.durationMs, 800, 12_000, 6_000),
    ),
  };
}

/**
 * Strict runtime validation for untrusted function-call arguments. Realtime
 * function calling is not Structured Outputs, so the JSON Schema declaration
 * is guidance rather than a guarantee.
 *
 * @param {unknown} input
 * @returns {AvatarPerformanceCue | null}
 */
export function parsePerformanceCue(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const value = /** @type {Record<string, unknown>} */ (input);
  const expected = [
    "delivery",
    "duration_ms",
    "emotion",
    "gaze",
    "gesture",
    "intensity",
  ];
  const keys = Object.keys(value).sort();
  if (
    keys.length !== expected.length ||
    keys.some((key, index) => key !== expected[index])
  ) {
    return null;
  }
  if (typeof value.emotion !== "string" || !EMOTIONS.has(value.emotion)) {
    return null;
  }
  if (typeof value.gesture !== "string" || !GESTURES.has(value.gesture)) {
    return null;
  }
  if (typeof value.gaze !== "string" || !GAZES.has(value.gaze)) return null;
  if (typeof value.delivery !== "string" || !DELIVERIES.has(value.delivery)) {
    return null;
  }
  if (
    typeof value.intensity !== "number" ||
    !Number.isFinite(value.intensity) ||
    value.intensity < 0 ||
    value.intensity > 1
  ) {
    return null;
  }
  if (
    typeof value.duration_ms !== "number" ||
    !Number.isInteger(value.duration_ms) ||
    value.duration_ms < 800 ||
    value.duration_ms > 12_000
  ) {
    return null;
  }
  return {
    emotion: /** @type {PerformanceEmotion} */ (value.emotion),
    gesture: /** @type {PerformanceGesture} */ (value.gesture),
    gaze: /** @type {PerformanceGaze} */ (value.gaze),
    delivery: /** @type {PerformanceDelivery} */ (value.delivery),
    intensity: value.intensity,
    durationMs: value.duration_ms,
  };
}

/**
 * Preserve the complete session persona/safety prompt while adding one
 * allow-listed, response-local delivery direction.
 *
 * @param {string} baseInstructions
 * @param {unknown} cueInput
 */
export function buildPerformanceResponseInstructions(
  baseInstructions,
  cueInput,
) {
  const cue = normalizePerformanceCue(cueInput);
  const base =
    typeof baseInstructions === "string" ? baseInstructions.trim() : "";
  const delivery = DELIVERY_INSTRUCTIONS[cue.delivery];
  const direction =
    `${delivery} Keep the wording natural; do not describe these delivery directions.`;
  return base ? `${base}\n\n${direction}` : direction;
}

/**
 * Map the richer semantic cue onto the four authored 2D fallback frames.
 * Renderers with more controls still receive the complete cue separately.
 *
 * @param {unknown} cueInput
 * @param {boolean} [speaking]
 * @returns {"natural" | "speaking" | "happy" | "caring"}
 */
export function performanceCueExpression(cueInput, speaking = false) {
  const cue = normalizePerformanceCue(cueInput);
  if (cue.emotion === "joyful" || cue.emotion === "playful") return "happy";
  if (cue.emotion === "caring" || cue.emotion === "concerned") return "caring";
  if (cue.emotion === "warm") return speaking ? "speaking" : "happy";
  return speaking ? "speaking" : "natural";
}

/**
 * @template {string} T
 * @param {unknown} value
 * @param {Set<T>} allowed
 * @param {T} fallback
 * @returns {T}
 */
function member(value, allowed, fallback) {
  const candidate = String(value || "").trim().toLowerCase();
  return allowed.has(/** @type {T} */ (candidate))
    ? /** @type {T} */ (candidate)
    : fallback;
}

/** @param {unknown} value @param {number} min @param {number} max @param {number} fallback */
function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}
