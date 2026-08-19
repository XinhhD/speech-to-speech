// @ts-check
/**
 * Avatar UI controller for the virtual-companion demo.
 *
 * The module deliberately has no top-level DOM access. It can therefore be
 * imported by Node's test runner, while the browser-facing controller accepts
 * either the real document or a small injected DOM implementation.
 */

import { AvatarPerformanceDriver } from "./performance-driver.js";
import {
  normalizePerformanceCue,
  performanceCueExpression,
} from "./performance-cue.js";
import { PortraitRig } from "./portrait-rig.js?v=20260815-face-rig5";

/** @typedef {"natural" | "speaking" | "happy" | "caring"} AvatarExpression */
/**
 * @typedef {"idle" | "connecting" | "queued" | "your-turn" | "listening" |
 *   "user-speaking" | "processing" | "ai-speaking" | "error"} AppState
 */
/**
 * @typedef AvatarSettings
 * @property {string} name
 * @property {string} source
 * @property {string} style
 * @property {number} motion
 * @property {number} faceX
 * @property {number} faceY
 * @property {number} faceScale
 * @property {AvatarExpression} emotion
 * @property {string} persona
 * @property {string} responseLength
 * @property {boolean} memory
 * @property {string} customImage
 */

export const AVATAR_STORAGE_KEY = "s2s.avatar.settings.v1";

/** Public so the host page can build matching controls without duplicating defaults. */
export const DEFAULT_AVATAR_SETTINGS = Object.freeze({
  name: "阿梨",
  source: "default",
  style: "realistic",
  motion: 46,
  faceX: 50,
  faceY: 28,
  faceScale: 100,
  emotion: /** @type {AvatarExpression} */ ("natural"),
  persona: "warm",
  responseLength: "natural",
  memory: false,
  customImage: "",
});

const EXPRESSIONS = /** @type {const} */ (["natural", "speaking", "happy", "caring"]);
const EXPRESSION_SET = new Set(EXPRESSIONS);
const ALLOWED_UPLOAD_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/avif",
]);
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;
const MAX_UPLOAD_PIXELS = 24_000_000;
const PERFORMANCE_FRAME_THRESHOLD = 0.65;
const PERFORMANCE_CUE_WATCHDOG_MS = 30_000;
const LIVE_STATES = new Set(["listening", "user-speaking", "processing", "ai-speaking"]);
// Keep one authored portrait loaded while the procedural rig animates it.
// Swapping whole JPEG frames during speech looks like a slideshow and breaks
// visual continuity between phonemes.
const PRESET_RIG_CALIBRATION = Object.freeze({
  faceX: 50.5,
  faceY: 27,
  faceScale: 108,
  eyeYShift: -0.02,
  eyeTilt: 0.04,
});
const EXPRESSION_LABELS = {
  natural: "自然",
  speaking: "温柔",
  happy: "开心",
  caring: "关心",
};

/** @type {Record<AppState, string>} */
const STATE_LABELS = {
  idle: "等你来电",
  connecting: "正在连接…",
  queued: "正在排队…",
  "your-turn": "马上接通",
  listening: "正在听你说",
  "user-speaking": "听你说",
  processing: "想一想…",
  "ai-speaking": "正在和你说话",
  error: "连接中断",
};

const HAPPY_PATTERNS = [
  /(?:开心|高兴|快乐|太好了|真棒|好棒|厉害|恭喜|骄傲|爱你|喜欢你|幸福|哈哈|嘻嘻|可爱|期待|惊喜|甜蜜)/iu,
  /\b(?:happy|happier|glad|delighted|wonderful|great|awesome|amazing|congratulations|congrats|proud|excited|yay|cute|smile|smiling|laugh|haha|love)\b/iu,
  /(?:[😀😃😄😁😊🥰😍😘🎉✨💖💕❤♥])/u,
];

const CARING_PATTERNS = [
  /(?:不开心|难过|伤心|抱歉|对不起|累了?|疲惫|孤单|孤独|担心|焦虑|害怕|委屈|哭了?|不舒服|生病|疼|痛苦|没事吧|陪着你|陪你|抱抱|辛苦|低落|失落|想不开)/iu,
  /\b(?:unhappy|sad|sorry|upset|hurt|tired|exhausted|lonely|worried|anxious|afraid|scared|cry|crying|ill|sick|pain|difficult|tough|heartbroken|comfort|hug)\b/iu,
  /\b(?:not|never|hardly)\s+(?:happy|okay|ok|well)\b/iu,
  /(?:[😢😭😞😔🥺💔])/u,
];

/**
 * Infer the best available 2D expression from application state and transcript
 * content. Transcript emotion wins over state so the avatar can smile or show
 * concern while audio is playing; otherwise `ai-speaking` uses the dedicated
 * speaking frame.
 *
 * @param {AppState | string} appState
 * @param {string} [transcript]
 * @param {AvatarExpression | string} [currentEmotion]
 * @returns {AvatarExpression}
 */
export function inferExpression(
  appState,
  transcript = "",
  currentEmotion = "natural",
) {
  const text = typeof transcript === "string" ? transcript.trim() : "";
  if (text) {
    const happyScore = HAPPY_PATTERNS.reduce(
      (score, pattern) => score + (pattern.test(text) ? 1 : 0),
      0,
    );
    const caringScore = CARING_PATTERNS.reduce(
      (score, pattern) => score + (pattern.test(text) ? 1 : 0),
      0,
    );

    // Concern wins a tie. Mixed statements such as "I love you, but I'm sad"
    // should elicit care rather than an incongruous smile.
    if (caringScore > 0 && caringScore >= happyScore) return "caring";
    if (happyScore > 0) return "happy";
  }

  if (appState === "ai-speaking") return "speaking";
  if (appState === "error") return "caring";

  return normalizeExpression(currentEmotion);
}

/**
 * Build the companion-specific portion of the realtime model instructions.
 * It is intentionally pure: callers can inspect or test the exact prompt
 * without constructing a controller or providing a DOM.
 *
 * @param {Partial<AvatarSettings>} [input]
 * @returns {string}
 */
export function buildPersonaPrompt(input = {}) {
  const settings = normalizeSettings(input);
  const name = cleanInline(settings.name, 40) || DEFAULT_AVATAR_SETTINGS.name;
  const style = describePersona(settings.persona);
  const emotion = describeEmotion(settings.emotion);
  const responseLength = describeResponseLength(settings.responseLength);

  const lines = [
    `You are ${name}, the user's virtual companion in a live voice call.`,
    `Relationship style: ${style}.`,
    `Current emotional tone: ${emotion}.`,
    `Response length: ${responseLength}.`,
    "Reply in the language the user is currently using. Sound natural when spoken aloud.",
    "Be warm and emotionally attentive, but do not pressure the user, encourage dependency, or pretend to be physically present.",
    "When relevant, be honest that you are a virtual companion rather than a human.",
  ];

  lines.push(
    settings.memory
      ? "Use details already shared in this conversation for continuity, while avoiding invented memories."
      : "Do not rely on personal details from earlier turns unless the user repeats them.",
  );

  return lines.join("\n");
}

/**
 * Convert elapsed seconds to `MM:SS`, adding hours only when needed.
 * @param {number} elapsedSeconds
 * @returns {string}
 */
export function formatCallDuration(elapsedSeconds) {
  const total = Math.max(0, Math.floor(Number(elapsedSeconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const tail = `${pad2(minutes)}:${pad2(seconds)}`;
  return hours > 0 ? `${pad2(hours)}:${tail}` : tail;
}

/**
 * Controller options are injectable mainly to keep tests deterministic.
 *
 * @typedef AvatarControllerOptions
 * @property {Document | HTMLElement | null} [root]
 * @property {Document | null} [document]
 * @property {Storage | null} [storage]
 * @property {() => number} [now]
 * @property {(handler: () => void, delay: number) => any} [setInterval]
 * @property {(handle: any) => void} [clearInterval]
 * @property {(handler: () => void, delay: number) => any} [setTimeout]
 * @property {(handle: any) => void} [clearTimeout]
 * @property {(handler: FrameRequestCallback) => number} [requestAnimationFrame]
 * @property {(handle: number) => void} [cancelAnimationFrame]
 * @property {number} [subtitleHoldMs]
 * @property {number} [expressionHoldMs]
 * @property {(settings: AvatarSettings) => void} [onSettingsChange]
 */

export class AvatarController {
  /** @param {AvatarControllerOptions} [options] */
  constructor(options = {}) {
    const ambientDocument =
      typeof globalThis.document === "undefined" ? null : globalThis.document;
    this.document = options.document || ambientDocument;
    this.root = options.root || this.document;
    this.storage =
      options.storage === undefined ? getAmbientStorage() : options.storage;

    this._now = options.now || (() => Date.now());
    this._setInterval =
      options.setInterval ||
      ((handler, delay) => globalThis.setInterval(handler, delay));
    this._clearInterval =
      options.clearInterval || ((handle) => globalThis.clearInterval(handle));
    this._setTimeout =
      options.setTimeout || ((handler, delay) => globalThis.setTimeout(handler, delay));
    this._clearTimeout =
      options.clearTimeout || ((handle) => globalThis.clearTimeout(handle));
    const ambientWindow = this.document?.defaultView || globalThis;
    this._requestAnimationFrame =
      options.requestAnimationFrame ||
      (typeof ambientWindow.requestAnimationFrame === "function"
        ? ambientWindow.requestAnimationFrame.bind(ambientWindow)
        : null);
    this._cancelAnimationFrame =
      options.cancelAnimationFrame ||
      (typeof ambientWindow.cancelAnimationFrame === "function"
        ? ambientWindow.cancelAnimationFrame.bind(ambientWindow)
        : null);
    this.subtitleHoldMs = clampNumber(options.subtitleHoldMs, 0, 60_000, 4_500);
    this.expressionHoldMs = clampNumber(options.expressionHoldMs, 0, 30_000, 2_200);
    this.onSettingsChange =
      typeof options.onSettingsChange === "function" ? options.onSettingsChange : null;

    /** @type {AvatarSettings} */
    this.settings = loadSettings(this.storage);
    /** @type {AvatarSettings} */
    this._draft = { ...this.settings };
    /** @type {AppState} */
    this.state = "idle";
    /** @type {AvatarExpression} */
    this.expression = inferExpression("idle", "", this.settings.emotion);
    this._lastTranscript = { user: "", assistant: "" };
    this._listeners = [];
    this._callStartedAt = null;
    this._frozenElapsedSeconds = 0;
    this._callTimer = null;
    this._subtitleTimer = null;
    this._expressionTimer = null;
    this._performanceCueTimer = null;
    /** @type {import("./performance-cue.js").AvatarPerformanceCue | null} */
    this._performanceCue = null;
    /** @type {import("./performance-cue.js").AvatarPerformanceCue | null} */
    this._stagedPerformanceCue = null;
    this._stagedPerformanceCueCreateId = "";
    this._performanceCueTargetResponseId = "";
    this._performanceCueResponseFinished = false;
    this._performanceCueWasAudible = false;
    this._performanceFrameHandle = null;
    this._lastPerformancePaintAt = -Infinity;
    this._drawerOpen = false;
    this._previousFocus = null;
    this._customActive = false;
    this._performance = new AvatarPerformanceDriver({ now: this._now });
    const reduceMotion = this.document?.defaultView?.matchMedia?.(
      "(prefers-reduced-motion: reduce)",
    )?.matches;
    this._reducedMotion = Boolean(reduceMotion);
    this._performance.setReducedMotion(this._reducedMotion);

    this._els = this._collectElements();
    this._portraitRig = this._els.customRig
      ? new PortraitRig(this._els.customRig, {
          onReady: (ready) => {
            if (!ready || this._reducedMotion) {
              this._setPortraitRigActive(false);
              return;
            }
            // Paint before revealing the canvas so decode never exposes a
            // blank frame during startup or a custom-image change.
            this._renderPerformanceFrame(this._performance.sample());
          },
        })
      : null;
    this._bindDom();
    this._renderSettings(this.settings);
    this._renderState();
    this._renderDuration();
    this._renderDrawer(this.settings);
  }

  /**
   * Update the avatar from the host application's AppState.
   * @param {AppState | string} nextState
   * @returns {AvatarExpression}
   */
  setState(nextState) {
    const next = isAppState(nextState) ? nextState : "idle";
    const previous = this.state;
    if (
      next === "idle" ||
      next === "error" ||
      next === "user-speaking"
    ) {
      this._clearPerformanceCue();
    }
    this.state = next;
    this._performance.setState(next);
    if (next === "idle" || next === "error") {
      this._performance.reset();
      this._performance.setState(next);
      this._renderPerformanceFrame(this._performance.sample(this._now()));
    }

    if (LIVE_STATES.has(next) && this._callStartedAt === null) {
      this._startCallTimer();
    } else if (next === "error") {
      this._freezeCallTimer();
    } else if (next === "idle") {
      this._resetCallTimer();
      this._clearTranscriptTimers();
      this._lastTranscript.user = "";
      this._lastTranscript.assistant = "";
      this._setSubtitle("", "");
    }

    if (next === "processing" && previous !== "processing") {
      this._lastTranscript.assistant = "";
    }

    let context = "";
    if (next === "ai-speaking") context = this._lastTranscript.assistant;
    else if (next === "user-speaking" || next === "processing") {
      context = this._lastTranscript.user;
    }

    this.expression = this._resolveExpression(context);
    this._renderState();
    this._renderExpression();
    return this.expression;
  }

  /**
   * Feed the transport-neutral assistant playout envelope into the avatar.
   * `audible` is based on actual speaker output, not response lifecycle, so a
   * queued tail keeps the mouth moving after response.done.
   *
   * @param {{ detail?: any; level?: number; audible?: boolean } | number} input
   */
  onOutputLevel(input) {
    const detail =
      input && typeof input === "object" && "detail" in input
        ? input.detail || {}
        : input;
    const level =
      typeof detail === "number"
        ? detail
        : Number(detail?.level) || 0;
    const audible =
      typeof detail === "object" && typeof detail?.audible === "boolean"
        ? detail.audible
        : level > 0;
    this._performance.setAudioLevel(level, audible);
    if (this._performanceCue) {
      if (audible) {
        this._performanceCueWasAudible = true;
      } else if (
        this._performanceCueResponseFinished &&
        this._performanceCueWasAudible
      ) {
        this._clearPerformanceCue();
        this.expression = this._resolveExpression(
          this.state === "ai-speaking" ? this._lastTranscript.assistant : "",
        );
        this._renderExpression();
        this._renderState();
      }
    }
    if (this._els.scene) {
      this._els.scene.dataset.audible = audible ? "true" : "false";
    }
  }

  /**
   * Accepts the realtime client's transcript detail unchanged. A plain string
   * is also accepted and is treated as assistant speech.
   *
   * @param {string | { detail?: any; role?: string; text?: string; transcript?: string; partial?: boolean }} input
   * @returns {AvatarExpression}
   */
  onTranscript(input) {
    const detail =
      input && typeof input === "object" && "detail" in input
        ? input.detail
        : input;
    const text =
      typeof detail === "string"
        ? detail
        : typeof detail?.text === "string"
          ? detail.text
          : typeof detail?.transcript === "string"
            ? detail.transcript
            : "";
    const role = detail && typeof detail === "object" && detail.role === "user"
      ? "user"
      : "assistant";

    if (!text.trim()) return this.expression;
    this._clearTranscriptTimers();
    this._lastTranscript[role] = text.trim();
    this._setSubtitle(text.trim(), role);
    this.expression = this._resolveExpression(text);
    this._renderExpression();
    return this.expression;
  }

  /**
   * Accepts the realtime client's `response-finished` detail unchanged.
   * Keeps the final subtitle and emotional expression briefly, then returns to
   * the expression implied by the current state.
   *
   * @param {{ detail?: any; responseId?: string; transcript?: string; status?: string } | undefined} [input]
   */
  onResponseFinished(input = {}) {
    const detail =
      input && typeof input === "object" && "detail" in input
        ? input.detail || {}
        : input || {};
    const status = String(detail.status || "").toLowerCase();
    const responseId = String(
      detail.responseId || detail.response_id || "",
    ).trim();
    const performanceResponseMatches =
      !this._performanceCueTargetResponseId ||
      !responseId ||
      responseId === this._performanceCueTargetResponseId;
    if (
      status === "cancelled" ||
      status === "canceled" ||
      status === "interrupted" ||
      status === "failed" ||
      status === "incomplete"
    ) {
      if (performanceResponseMatches) this._clearPerformanceCue();
      this._clearTranscriptTimers();
      this._lastTranscript.assistant = "";
      this._setSubtitle("", "");
      this.expression = this._resolveExpression("");
      this._renderExpression();
      return;
    }
    if (
      this._performanceCue &&
      performanceResponseMatches &&
      status === "completed"
    ) {
      // Realtime's response.done can arrive before the browser finishes
      // playing the buffered audio. Keep the cue until the output envelope
      // reports that its audible tail has ended; the duration timer is the
      // fallback for silent or missing-output cases.
      this._performanceCueResponseFinished = true;
      if (
        this._performanceCueWasAudible &&
        !this._performance.audible
      ) {
        this._clearPerformanceCue();
      }
    }
    const transcript =
      typeof detail.transcript === "string" && detail.transcript.trim()
        ? detail.transcript.trim()
        : this._lastTranscript.assistant;

    if (transcript) {
      this._lastTranscript.assistant = transcript;
      this._setSubtitle(transcript, "assistant");
      this.expression = this._resolveExpression(transcript);
      this._renderExpression();
    }

    this._clearTranscriptTimers();
    const subtitleAtSchedule = transcript;
    this._subtitleTimer = this._schedule(() => {
      if (this._lastTranscript.assistant === subtitleAtSchedule) {
        this._setSubtitle("", "");
      }
      this._subtitleTimer = null;
    }, this.subtitleHoldMs);

    this._expressionTimer = this._schedule(() => {
      this.expression = this._resolveExpression("");
      this._renderExpression();
      this._expressionTimer = null;
    }, this.expressionHoldMs);
  }

  /**
   * Apply one transient model-authored performance cue. The complete cue drives
   * the procedural renderer; authored-image fallbacks use its mapped expression.
   *
   * @param {unknown} input
   * @returns {import("./performance-cue.js").AvatarPerformanceCue}
   */
  applyPerformanceCue(input) {
    const cue = normalizePerformanceCue(input);
    this._clearPerformanceCue();
    this._activatePerformanceCue(cue, "");
    return { ...cue };
  }

  /** @returns {import("./performance-cue.js").AvatarPerformanceCue | null} */
  getPerformanceCue() {
    return this._performanceCue ? { ...this._performanceCue } : null;
  }

  /**
   * Stage a cue emitted by a silent tool response. It is activated only when
   * the follow-up spoken response starts, preventing expression/audio drift.
   *
   * @param {unknown} input
   * @param {string} [createId] Private response.create correlation token.
   * @returns {import("./performance-cue.js").AvatarPerformanceCue}
   */
  stagePerformanceCue(input, createId = "") {
    const cue = normalizePerformanceCue(input);
    this._clearPerformanceCue();
    this._stagedPerformanceCue = cue;
    this._stagedPerformanceCueCreateId = String(createId || "").trim();
    this._renderPerformanceCue();
    return { ...cue };
  }

  /** @returns {import("./performance-cue.js").AvatarPerformanceCue | null} */
  getStagedPerformanceCue() {
    return this._stagedPerformanceCue
      ? { ...this._stagedPerformanceCue }
      : null;
  }

  /**
   * Discard any pending or active model-authored performance and return to the
   * expression implied by the current call state and transcript.
   */
  discardPerformanceCue() {
    this._clearPerformanceCue();
    const context =
      this.state === "ai-speaking"
        ? this._lastTranscript.assistant
        : this.state === "user-speaking" || this.state === "processing"
          ? this._lastTranscript.user
          : "";
    this.expression = this._resolveExpression(context);
    this._renderExpression();
    this._renderState();
  }

  /**
   * Bind the staged cue to the exact continuation response that will speak it.
   *
   * @param {{ detail?: any; responseId?: string; response_id?: string; createId?: string } | string} input
   * @returns {boolean}
   */
  onResponseStarted(input) {
    if (!this._stagedPerformanceCue) return false;
    const detail =
      input && typeof input === "object" && "detail" in input
        ? input.detail || {}
        : input;
    const responseId =
      typeof detail === "string"
        ? detail.trim()
        : String(detail?.responseId || detail?.response_id || "").trim();
    const createId =
      typeof detail === "object"
        ? String(detail?.createId || "").trim()
        : "";
    if (
      this._stagedPerformanceCueCreateId &&
      createId !== this._stagedPerformanceCueCreateId
    ) {
      return false;
    }
    const cue = this._stagedPerformanceCue;
    this._stagedPerformanceCue = null;
    this._stagedPerformanceCueCreateId = "";
    this._activatePerformanceCue(cue, responseId);
    return true;
  }

  /**
   * Reset transient call UI. Saved character settings are intentionally kept.
   */
  reset() {
    this.state = "idle";
    this._performance.setState("idle");
    this._clearPerformanceCue();
    this._performance.reset();
    this._renderPerformanceFrame(this._performance.sample(this._now()));
    this._lastTranscript.user = "";
    this._lastTranscript.assistant = "";
    this._clearTranscriptTimers();
    this._setSubtitle("", "");
    this._resetCallTimer();
    this.expression = inferExpression("idle", "", this.settings.emotion);
    this._renderState();
    this._renderExpression();
  }

  /**
   * Combine host instructions with the saved character persona.
   * @param {string} [baseInstructions]
   * @returns {string}
   */
  systemPrompt(baseInstructions = "") {
    const base = typeof baseInstructions === "string" ? baseInstructions.trim() : "";
    const persona = buildPersonaPrompt(this.settings);
    return base ? `${base}\n\n${persona}` : persona;
  }

  /** Open the right-side customizer drawer. */
  open() {
    const drawer = this._els.drawer;
    if (!drawer) return;
    this._draft = { ...this.settings };
    this._drawerOpen = true;
    this._previousFocus = this.document?.activeElement || null;
    this._showError("");
    this._renderDrawer(this._draft);
    this._portraitRig?.setGuides(
      isUploadSource(this._draft.source) && Boolean(this._draft.customImage),
    );
    drawer.hidden = false;
    drawer.removeAttribute("inert");
    drawer.setAttribute("aria-hidden", "false");
    drawer.classList.add("is-open", "open");
    this._els.backdrop?.classList.add("is-open", "open");
    if (this._els.backdrop) {
      this._els.backdrop.hidden = false;
      this._els.backdrop.setAttribute("aria-hidden", "false");
    }
    this._els.customizeButton?.setAttribute("aria-expanded", "true");
    this.document?.body?.classList.add("avatar-drawer-open");
    const focusTarget = this._els.nameInput || this._els.drawerClose;
    if (focusTarget && typeof focusTarget.focus === "function") {
      focusTarget.focus();
    }
    this._els.app?.setAttribute("inert", "");
    this._els.app?.setAttribute("aria-hidden", "true");
  }

  /** Close the drawer and discard previews that were not saved. */
  close() {
    const drawer = this._els.drawer;
    if (!drawer) return;
    this._drawerOpen = false;
    drawer.setAttribute("inert", "");
    drawer.setAttribute("aria-hidden", "true");
    drawer.classList.remove("is-open", "open");
    this._els.backdrop?.classList.remove("is-open", "open");
    this._els.backdrop?.setAttribute("aria-hidden", "true");
    this._els.customizeButton?.setAttribute("aria-expanded", "false");
    this._els.app?.removeAttribute("inert");
    this._els.app?.removeAttribute("aria-hidden");
    this.document?.body?.classList.remove("avatar-drawer-open");
    this._draft = { ...this.settings };
    this._portraitRig?.setGuides(false);
    this.expression = this._resolveExpression("");
    this._renderSettings(this.settings);
    const previous = this._previousFocus;
    if (previous && typeof previous.focus === "function") previous.focus();
    this._previousFocus = null;
  }

  /**
   * Save the current drawer controls. Returns false when localStorage rejects
   * the payload (usually because an uploaded image exceeds browser quota).
   *
   * @returns {boolean}
   */
  save() {
    const candidate = this._collectDraftFromDom();
    if (!persistSettings(this.storage, candidate)) {
      this._showError("设置无法保存；请换一张更小的图片后重试。");
      this._emit(
        "avatar-settings-error",
        { message: "设置无法保存；请换一张更小的图片后重试。" },
      );
      return false;
    }

    this.settings = candidate;
    this._draft = { ...candidate };
    this._showError("");
    this.expression = this._resolveExpression("");
    this._renderSettings(candidate);
    this._notifySettingsChanged();
    this.close();
    return true;
  }

  /**
   * Restore character defaults and persist them immediately.
   * @returns {boolean}
   */
  resetSettings() {
    const defaults = normalizeSettings(DEFAULT_AVATAR_SETTINGS);
    if (!persistSettings(this.storage, defaults)) {
      this._showError("无法恢复默认设置，请检查浏览器存储空间。");
      return false;
    }
    this.settings = defaults;
    this._draft = { ...defaults };
    this._showError("");
    this.expression = this._resolveExpression("");
    this._renderSettings(defaults);
    this._renderDrawer(defaults);
    this._notifySettingsChanged();
    return true;
  }

  /** @returns {AvatarSettings} */
  getSettings() {
    return { ...this.settings };
  }

  /** Current connected-call duration, excluding queue/connect time. */
  get elapsedSeconds() {
    if (this._callStartedAt === null) return this._frozenElapsedSeconds;
    return Math.max(0, Math.floor((this._now() - this._callStartedAt) / 1000));
  }

  /** Remove listeners and timers when a host hot-reloads or replaces the view. */
  destroy() {
    this._resetCallTimer();
    this._clearTranscriptTimers();
    this._clearPerformanceCue();
    this._stopPerformanceLoop();
    this._portraitRig?.destroy();
    this._els.app?.removeAttribute("inert");
    this._els.app?.removeAttribute("aria-hidden");
    this.document?.body?.classList.remove("avatar-drawer-open");
    for (const [target, type, listener, options] of this._listeners) {
      target.removeEventListener(type, listener, options);
    }
    this._listeners.length = 0;
  }

  /**
   * Programmatically use a local image (the upload input calls this too).
   * @param {File | Blob} file
   * @returns {Promise<string>}
   */
  async setUploadedImage(file) {
    if (!file || !ALLOWED_UPLOAD_TYPES.has(String(file.type || "").toLowerCase())) {
      throw new TypeError("请选择 JPG、PNG、WebP 或 AVIF 图片。");
    }
    if (Number(file.size) > MAX_UPLOAD_BYTES) {
      throw new RangeError("图片需小于 2 MB，以便保存在当前浏览器。");
    }

    const ambientWindow = this.document?.defaultView || globalThis;
    const createBitmap = ambientWindow.createImageBitmap;
    if (typeof createBitmap === "function") {
      let bitmap;
      try {
        bitmap = await createBitmap.call(ambientWindow, file);
      } catch {
        throw new Error("图片无法解码，请换一张有效的 JPG、PNG、WebP 或 AVIF。");
      }
      const pixels = Number(bitmap.width) * Number(bitmap.height);
      bitmap.close?.();
      if (!Number.isFinite(pixels) || pixels <= 0) {
        throw new Error("图片尺寸无法识别。");
      }
      if (pixels > MAX_UPLOAD_PIXELS) {
        throw new RangeError("图片像素过大，请缩小到 2400 万像素以内。");
      }
    }

    const Reader =
      ambientWindow.FileReader ||
      (typeof globalThis.FileReader === "undefined" ? null : globalThis.FileReader);
    if (!Reader) throw new Error("当前环境不支持读取本地图片。");
    const dataUrl = await readAsDataUrl(Reader, file);
    if (!/^data:image\/(?:jpeg|png|webp|avif);base64,/iu.test(dataUrl)) {
      throw new Error("图片格式无法识别。");
    }
    this._draft.customImage = dataUrl;
    this._draft.source = "custom";
    this._renderDrawer(this._draft);
    this._previewDraft();
    return dataUrl;
  }

  _collectElements() {
    const root = this.root;
    if (!root || typeof root.querySelector !== "function") return emptyElements();
    const one = (selector) => root.querySelector(selector);
    const all = (selector) => Array.from(root.querySelectorAll(selector));
    return {
      scene: one("#avatar-scene"),
      app: one("#app"),
      layers: all(".avatar-layer[data-expression]"),
      custom: one("#avatar-custom"),
      customRig: one("#avatar-custom-rig"),
      subtitle: one("#avatar-subtitle"),
      stateLabel: one("#avatar-state-label"),
      duration: one("#call-duration"),
      companionStatus: one("#companion-status"),
      companionName: one("#companion-name"),
      companionThumb: one("#companion-thumb"),
      customizeButton: one("#customize-btn"),
      drawer: one("#avatar-drawer"),
      backdrop: one("#avatar-drawer-backdrop"),
      drawerClose: one("#avatar-drawer-close"),
      nameInput: one("#avatar-name"),
      uploadInput: one("#avatar-upload"),
      dropzone: one("#avatar-dropzone"),
      uploadPreview: one("#avatar-upload-preview"),
      tabs: all("[data-avatar-tab]"),
      panels: all("[data-avatar-panel]"),
      sources: all("[data-avatar-source]"),
      styles: all("[data-avatar-style]"),
      emotions: all("[data-avatar-emotion]"),
      motion: one("#avatar-motion"),
      motionValue: one("#avatar-motion-value"),
      faceControls: one("#avatar-face-controls"),
      faceX: one("#avatar-face-x"),
      faceXValue: one("#avatar-face-x-value"),
      faceY: one("#avatar-face-y"),
      faceYValue: one("#avatar-face-y-value"),
      faceScale: one("#avatar-face-scale"),
      faceScaleValue: one("#avatar-face-scale-value"),
      persona: one("#avatar-persona"),
      responseLength: one("#avatar-response-length"),
      memory: one("#avatar-memory"),
      errorMessage: one("#avatar-error"),
      resetButton: one("#avatar-reset"),
      saveButton: one("#avatar-save"),
    };
  }

  _bindDom() {
    const e = this._els;
    if (e.drawer?.getAttribute("aria-hidden") !== "false") {
      e.drawer?.setAttribute("inert", "");
    }
    e.customizeButton?.setAttribute("aria-expanded", "false");
    e.customizeButton?.setAttribute("aria-controls", "avatar-drawer");
    this._listen(e.customizeButton, "click", () => this.open());
    this._listen(e.drawerClose, "click", () => this.close());
    this._listen(e.backdrop, "click", () => this.close());
    this._listen(this.document, "keydown", (event) => {
      if (!this._drawerOpen) return;
      if (event.key === "Escape") {
        this.close();
        return;
      }
      if (event.key !== "Tab" || !e.drawer) return;
      const focusable = Array.from(
        e.drawer.querySelectorAll(
          'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((element) => !element.hidden && element.getClientRects?.().length);
      if (!focusable.length) return;
      const activeIndex = focusable.indexOf(this.document?.activeElement);
      const movingBackward = Boolean(event.shiftKey);
      if (movingBackward && activeIndex <= 0) {
        event.preventDefault();
        focusable[focusable.length - 1].focus?.();
      } else if (!movingBackward && activeIndex === focusable.length - 1) {
        event.preventDefault();
        focusable[0].focus?.();
      } else if (activeIndex < 0) {
        event.preventDefault();
        focusable[0].focus?.();
      }
    });

    for (const tab of e.tabs) {
      this._listen(tab, "click", () => this._activateTab(tab.dataset.avatarTab || ""));
      this._listen(tab, "keydown", (event) => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const current = e.tabs.indexOf(tab);
        const targetIndex =
          event.key === "Home"
            ? 0
            : event.key === "End"
              ? e.tabs.length - 1
              : (current + (event.key === "ArrowRight" ? 1 : -1) + e.tabs.length) %
                e.tabs.length;
        const target = e.tabs[targetIndex];
        if (!target) return;
        this._activateTab(target.dataset.avatarTab || "");
        target.focus?.();
      });
    }
    for (const option of e.sources) {
      this._listen(option, "click", () => {
        this._draft.source = option.dataset.avatarSource || "preset";
        this._renderDrawer(this._draft);
        this._previewDraft();
      });
    }
    for (const option of e.styles) {
      this._listen(option, "click", () => {
        this._draft.style = option.dataset.avatarStyle || DEFAULT_AVATAR_SETTINGS.style;
        this._renderDrawer(this._draft);
        this._previewDraft();
      });
    }
    for (const option of e.emotions) {
      this._listen(option, "click", () => {
        this._draft.emotion = normalizeExpression(option.dataset.avatarEmotion);
        this._renderDrawer(this._draft);
        this._previewDraft();
      });
    }

    this._listen(e.nameInput, "input", () => {
      this._draft.name = String(e.nameInput.value || "");
      this._previewDraft();
    });
    this._listen(e.motion, "input", () => {
      this._draft.motion = clampNumber(e.motion.value, 0, 100, DEFAULT_AVATAR_SETTINGS.motion);
      this._previewDraft();
    });
    this._listen(e.faceX, "input", () => {
      this._draft.faceX = clampNumber(
        e.faceX.value,
        5,
        95,
        DEFAULT_AVATAR_SETTINGS.faceX,
      );
      this._previewDraft();
    });
    this._listen(e.faceY, "input", () => {
      this._draft.faceY = clampNumber(
        e.faceY.value,
        5,
        90,
        DEFAULT_AVATAR_SETTINGS.faceY,
      );
      this._previewDraft();
    });
    this._listen(e.faceScale, "input", () => {
      this._draft.faceScale = clampNumber(
        e.faceScale.value,
        45,
        220,
        DEFAULT_AVATAR_SETTINGS.faceScale,
      );
      this._previewDraft();
    });
    this._listen(e.persona, "input", () => {
      this._draft.persona = String(e.persona.value || "");
    });
    this._listen(e.responseLength, "change", () => {
      this._draft.responseLength = String(e.responseLength.value || "short");
    });
    this._listen(e.memory, "change", () => {
      this._draft.memory = Boolean(e.memory.checked);
    });
    this._listen(e.uploadInput, "change", () => {
      const file = e.uploadInput.files?.[0];
      if (file) void this._readUpload(file);
    });
    this._listen(e.dropzone, "click", (event) => {
      if (
        event.target !== e.uploadInput &&
        String(e.dropzone?.tagName || "").toLowerCase() !== "label"
      ) {
        event.preventDefault();
        e.uploadInput?.click();
      }
    });
    this._listen(e.dropzone, "keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        e.uploadInput?.click();
      }
    });
    for (const type of ["dragenter", "dragover"]) {
      this._listen(e.dropzone, type, (event) => {
        event.preventDefault();
        e.dropzone?.classList.add("is-dragging", "dragging");
      });
    }
    for (const type of ["dragleave", "drop"]) {
      this._listen(e.dropzone, type, (event) => {
        event.preventDefault();
        e.dropzone?.classList.remove("is-dragging", "dragging");
      });
    }
    this._listen(e.dropzone, "drop", (event) => {
      const file = event.dataTransfer?.files?.[0];
      if (file) void this._readUpload(file);
    });
    this._listen(e.resetButton, "click", () => this.resetSettings());
    this._listen(e.saveButton, "click", () => this.save());

    // Respect the HTML's initially-selected tab; fall back to the first one.
    const selectedTab =
      e.tabs.find((tab) => tab.getAttribute("aria-selected") === "true") || e.tabs[0];
    if (selectedTab) this._activateTab(selectedTab.dataset.avatarTab || "");
  }

  async _readUpload(file) {
    try {
      await this.setUploadedImage(file);
      this._showError("");
      if (this._els.dropzone) {
        delete this._els.dropzone.dataset.error;
        this._els.dropzone.dataset.ready = "true";
      }
    } catch (error) {
      this._showError(error instanceof Error ? error.message : "图片读取失败。");
      if (this._els.dropzone) {
        this._els.dropzone.dataset.error =
          error instanceof Error ? error.message : "图片读取失败。";
      }
      this._emit("avatar-settings-error", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  _activateTab(name) {
    for (const tab of this._els.tabs) {
      const active = tab.dataset.avatarTab === name;
      tab.classList.toggle("is-active", active);
      tab.classList.toggle("active", active);
      tab.setAttribute("aria-selected", active ? "true" : "false");
      tab.tabIndex = active ? 0 : -1;
    }
    for (const panel of this._els.panels) {
      const active = panel.dataset.avatarPanel === name;
      panel.classList.toggle("is-active", active);
      panel.classList.toggle("active", active);
      panel.hidden = !active;
    }
  }

  _collectDraftFromDom() {
    const e = this._els;
    return normalizeSettings({
      ...this._draft,
      name: e.nameInput ? e.nameInput.value : this._draft.name,
      motion: e.motion ? e.motion.value : this._draft.motion,
      faceX: e.faceX ? e.faceX.value : this._draft.faceX,
      faceY: e.faceY ? e.faceY.value : this._draft.faceY,
      faceScale: e.faceScale ? e.faceScale.value : this._draft.faceScale,
      persona: e.persona ? e.persona.value : this._draft.persona,
      responseLength: e.responseLength
        ? e.responseLength.value
        : this._draft.responseLength,
      memory: e.memory ? e.memory.checked : this._draft.memory,
    });
  }

  _previewDraft() {
    const preview = normalizeSettings(this._draft);
    // The drawer is a direct visual editor. Keep its selected frame visible
    // while any other field changes instead of letting the current transcript
    // override the preview.
    this.expression = preview.emotion;
    this._renderSettings(preview);
    this._renderDrawer(preview);
  }

  /** @param {AvatarSettings} settings */
  _renderSettings(settings) {
    const e = this._els;
    if (e.companionName) e.companionName.textContent = settings.name;
    this._performance.setMotion(settings.motion / 100);
    this._portraitRig?.setCalibration({
      faceX: settings.faceX,
      faceY: settings.faceY,
      faceScale: settings.faceScale,
    });
    if (e.scene) {
      e.scene.dataset.avatarSource = settings.source;
      e.scene.dataset.avatarStyle = settings.style;
      e.scene.dataset.avatarEmotion = settings.emotion;
      e.scene.setAttribute("role", "img");
      e.scene.setAttribute("aria-label", `${settings.name}的虚拟形象`);
      const motionFactor = settings.motion / 100;
      e.scene.style.setProperty("--avatar-motion", String(motionFactor));
      e.scene.style.setProperty(
        "--avatar-motion-scale",
        String((1 + motionFactor * 0.035).toFixed(4)),
      );
      e.scene.style.setProperty(
        "--avatar-motion-duration",
        `${(6.4 - motionFactor * 3.6).toFixed(2)}s`,
      );
    }
    this._renderExpression(settings);
  }

  /** @param {AvatarSettings} [settings] */
  _renderExpression(settings = this.settings) {
    const e = this._els;
    const expression = normalizeExpression(this.expression);
    this._performance.setExpression(expression);
    const customActive =
      isUploadSource(settings.source) && Boolean(settings.customImage);
    this._customActive = customActive;
    const expressionLayer =
      e.layers.find((layer) => layer.dataset.expression === expression) ||
      e.layers.find((layer) => layer.dataset.expression === "natural");
    const neutralLayer =
      e.layers.find((layer) => layer.dataset.expression === "natural") ||
      expressionLayer;
    const rigSource = customActive
      ? settings.customImage
      : getImageSource(neutralLayer);
    const rigCalibration = customActive
      ? {
          faceX: settings.faceX,
          faceY: settings.faceY,
          faceScale: settings.faceScale,
        }
      : PRESET_RIG_CALIBRATION;

    if (e.scene) {
      e.scene.dataset.expression = expression;
      e.scene.classList.toggle("has-custom-avatar", customActive);
      e.scene.dataset.rigMode = customActive ? "custom" : "single-portrait";
    }

    for (const layer of e.layers) {
      const active = !customActive && layer.dataset.expression === expression;
      layer.classList.toggle("is-active", active);
      layer.classList.toggle("active", active);
      layer.setAttribute("aria-hidden", active ? "false" : "true");
      layer.hidden = customActive;
    }

    if (e.custom) {
      setImage(e.custom, settings.customImage);
      e.custom.hidden = !customActive;
      e.custom.classList.toggle("is-active", customActive);
      e.custom.classList.toggle("active", customActive);
      e.custom.dataset.expression = expression;
      e.custom.setAttribute("aria-hidden", "true");
    }

    if (e.customRig) {
      e.customRig.hidden = !rigSource || this._reducedMotion;
      e.customRig.setAttribute("aria-hidden", "true");
    }
    this._portraitRig?.setSource(this._reducedMotion ? "" : rigSource);
    this._portraitRig?.setCalibration(rigCalibration);
    this._portraitRig?.setGuides(customActive && this._drawerOpen);

    const thumbnailSource = customActive
      ? settings.customImage
      : getImageSource(expressionLayer);
    if (e.companionThumb && thumbnailSource) {
      setImage(e.companionThumb, thumbnailSource);
    }
    if (e.stateLabel) {
      const label = e.stateLabel.querySelector?.("span") || e.stateLabel;
      label.textContent = `${EXPRESSION_LABELS[expression]} · ${STATE_LABELS[this.state] || STATE_LABELS.idle}`;
    }
    // Keep the loop alive while idle too: blinking, gaze and breathing are
    // what make a single portrait feel present before either person speaks.
    this._syncPerformanceLoop(Boolean(e.scene) && !this._reducedMotion);
    this._renderPerformanceFrame(this._performance.sample());
  }

  /** @param {AvatarSettings} settings */
  _renderDrawer(settings) {
    const e = this._els;
    if (e.nameInput) e.nameInput.value = settings.name;
    if (e.motion) {
      e.motion.value = String(settings.motion);
      e.motion.setAttribute("aria-valuenow", String(settings.motion));
      e.motion.setAttribute(
        "aria-valuetext",
        settings.motion <= 30 ? "安静" : settings.motion <= 70 ? "自然" : "活泼",
      );
    }
    if (e.motionValue) {
      e.motionValue.textContent =
        settings.motion <= 30 ? "安静" : settings.motion <= 70 ? "自然" : "活泼";
    }
    setRangeValue(e.faceX, e.faceXValue, settings.faceX, `${settings.faceX}%`);
    setRangeValue(e.faceY, e.faceYValue, settings.faceY, `${settings.faceY}%`);
    setRangeValue(
      e.faceScale,
      e.faceScaleValue,
      settings.faceScale,
      `${settings.faceScale}%`,
    );
    if (e.faceControls) {
      e.faceControls.hidden =
        !isUploadSource(settings.source) || !settings.customImage;
    }
    if (e.persona) e.persona.value = settings.persona;
    if (e.responseLength) e.responseLength.value = settings.responseLength;
    if (e.memory) e.memory.checked = settings.memory;
    setSelectedOptions(e.sources, "avatarSource", settings.source);
    setSelectedOptions(e.styles, "avatarStyle", settings.style);
    setSelectedOptions(e.emotions, "avatarEmotion", settings.emotion);
    if (e.uploadPreview) {
      setImage(e.uploadPreview, settings.customImage);
      e.uploadPreview.hidden = !settings.customImage;
    }
    if (e.dropzone) {
      e.dropzone.classList.toggle("has-image", Boolean(settings.customImage));
    }
  }

  /** @param {boolean} active */
  _syncPerformanceLoop(active) {
    if (!active || !this._requestAnimationFrame) {
      if (!active) this._stopPerformanceLoop();
      return;
    }
    if (this._performanceFrameHandle !== null) return;
    const tick = (now) => {
      if (!this._requestAnimationFrame) {
        this._performanceFrameHandle = null;
        return;
      }
      this._performanceFrameHandle = this._requestAnimationFrame(tick);
      // A webcam-like 24 fps while live is fluid enough for lip motion. Idle
      // only needs 15 fps for blinks and breathing, leaving the main thread
      // responsive on integrated GPUs and mobile devices.
      const frameInterval = LIVE_STATES.has(this.state) ? 42 : 66;
      if (now - this._lastPerformancePaintAt < frameInterval) return;
      this._lastPerformancePaintAt = now;
      this._renderPerformanceFrame(this._performance.sample());
    };
    this._performanceFrameHandle = this._requestAnimationFrame(tick);
  }

  _stopPerformanceLoop() {
    if (
      this._performanceFrameHandle !== null &&
      this._cancelAnimationFrame
    ) {
      this._cancelAnimationFrame(this._performanceFrameHandle);
    }
    this._performanceFrameHandle = null;
    this._lastPerformancePaintAt = -Infinity;
  }

  /** @param {import("./performance-driver.js").AvatarPerformanceFrame} frame */
  _renderPerformanceFrame(frame) {
    const scene = this._els.scene;
    if (scene) {
      const properties = {
        "--avatar-energy": frame.energy,
        "--avatar-mouth-open": frame.mouthOpen,
        "--avatar-mouth-wide": frame.mouthWide,
        "--avatar-blink": frame.blink,
        "--avatar-gaze-x": frame.gazeX,
        "--avatar-gaze-y": frame.gazeY,
        "--avatar-head-x": frame.headX,
        "--avatar-head-y": frame.headY,
        "--avatar-head-roll": frame.headRoll,
        "--avatar-breath": frame.breath,
        "--avatar-lean": frame.lean,
      };
      for (const [name, value] of Object.entries(properties)) {
        scene.style.setProperty(name, String(value));
      }
      scene.dataset.audible = this._performance.audible ? "true" : "false";
      scene.dataset.mouthOpen = frame.mouthOpen.toFixed(3);
      scene.dataset.blink = frame.blink.toFixed(3);
    }
    const rendered =
      !this._reducedMotion && Boolean(this._portraitRig?.render(frame));
    this._setPortraitRigActive(rendered);
  }

  /** @param {boolean} active */
  _setPortraitRigActive(active) {
    const enabled = Boolean(active) && !this._reducedMotion;
    this._els.scene?.classList.toggle("has-active-rig", enabled);
    if (this._els.scene) {
      this._els.scene.dataset.rigActive = enabled ? "true" : "false";
    }
  }

  _renderState() {
    const e = this._els;
    if (e.scene) {
      e.scene.dataset.appState = this.state;
      e.scene.dataset.state = this.state;
      e.scene.classList.toggle("is-live", LIVE_STATES.has(this.state));
      e.scene.classList.toggle("is-speaking", this.state === "ai-speaking");
    }
    if (e.stateLabel) {
      const label = e.stateLabel.querySelector?.("span") || e.stateLabel;
      label.textContent = `${EXPRESSION_LABELS[this.expression]} · ${STATE_LABELS[this.state] || STATE_LABELS.idle}`;
    }
    if (e.companionStatus) {
      e.companionStatus.textContent = LIVE_STATES.has(this.state)
        ? "正在和你通话"
        : STATE_LABELS[this.state] || STATE_LABELS.idle;
    }
    if (e.duration) {
      e.duration.hidden =
        !LIVE_STATES.has(this.state) &&
        !(this.state === "error" && this.elapsedSeconds > 0);
    }
    if (this.state === "idle" && !this._lastTranscript.assistant && !this._lastTranscript.user) {
      this._setSubtitle("晚上好，我在这里。想聊聊今天吗？", "assistant");
    }
  }

  _setSubtitle(text, role) {
    const subtitle = this._els.subtitle;
    if (!subtitle) return;
    subtitle.textContent = text;
    subtitle.hidden = !text;
    if (role) subtitle.dataset.role = role;
    else delete subtitle.dataset.role;
  }

  _showError(message) {
    const errorMessage = this._els.errorMessage;
    if (!errorMessage) return;
    errorMessage.textContent = message;
    errorMessage.hidden = !message;
  }

  _startCallTimer() {
    this._callStartedAt = this._now();
    this._frozenElapsedSeconds = 0;
    this._renderDuration();
    this._callTimer = this._setInterval(() => this._renderDuration(), 1000);
    unrefTimer(this._callTimer);
  }

  _freezeCallTimer() {
    if (this._callStartedAt !== null) {
      this._frozenElapsedSeconds = this.elapsedSeconds;
      this._callStartedAt = null;
    }
    if (this._callTimer !== null) {
      this._clearInterval(this._callTimer);
      this._callTimer = null;
    }
    this._renderDuration();
  }

  _resetCallTimer() {
    if (this._callTimer !== null) {
      this._clearInterval(this._callTimer);
      this._callTimer = null;
    }
    this._callStartedAt = null;
    this._frozenElapsedSeconds = 0;
    this._renderDuration();
  }

  _renderDuration() {
    const duration = this._els.duration;
    if (!duration) return;
    const seconds = this.elapsedSeconds;
    duration.textContent = formatCallDuration(seconds);
    duration.setAttribute("datetime", `PT${seconds}S`);
  }

  /** @param {string} [transcript] @returns {AvatarExpression} */
  _resolveExpression(transcript = "") {
    if (this._performanceCue) {
      if (this._performanceCue.intensity < PERFORMANCE_FRAME_THRESHOLD) {
        return inferExpression(this.state, "", this.settings.emotion);
      }
      return performanceCueExpression(
        this._performanceCue,
        this.state === "ai-speaking",
      );
    }
    return inferExpression(this.state, transcript, this.settings.emotion);
  }

  /**
   * @param {import("./performance-cue.js").AvatarPerformanceCue} cue
   * @param {string} responseId
   */
  _activatePerformanceCue(cue, responseId) {
    this._performanceCue = cue;
    this._performanceCueTargetResponseId = responseId;
    this._performanceCueResponseFinished = false;
    this._performanceCueWasAudible = false;
    this._performance.applyCue(cue);
    this.expression = this._resolveExpression("");
    this._renderPerformanceCue();
    this._renderExpression();
    this._renderState();
    this._performanceCueTimer = this._schedule(() => {
      if (this._performanceCue !== cue) return;
      this._performanceCueTimer = null;
      if (this._performanceCueWasAudible) {
        // `durationMs` bounds a gesture and catches silent/missing responses,
        // but once speech really played, keep its emotional baseline through
        // the speaker tail. The longer watchdog prevents a lost done/level
        // event from leaking the cue forever.
        this._performanceCueTimer = this._schedule(() => {
          if (this._performanceCue !== cue) return;
          this._performanceCueTimer = null;
          this.discardPerformanceCue();
        }, PERFORMANCE_CUE_WATCHDOG_MS);
        return;
      }
      this._clearPerformanceCue();
      this.expression = this._resolveExpression(
        this.state === "ai-speaking" ? this._lastTranscript.assistant : "",
      );
      this._renderExpression();
      this._renderState();
    }, cue.durationMs);
  }

  _clearPerformanceCue() {
    if (this._performanceCueTimer !== null) {
      this._clearTimeout(this._performanceCueTimer);
      this._performanceCueTimer = null;
    }
    this._performanceCue = null;
    this._stagedPerformanceCue = null;
    this._stagedPerformanceCueCreateId = "";
    this._performanceCueTargetResponseId = "";
    this._performanceCueResponseFinished = false;
    this._performanceCueWasAudible = false;
    this._performance.clearCue();
    this._renderPerformanceCue();
  }

  _renderPerformanceCue() {
    const scene = this._els.scene;
    if (!scene) return;
    const cue = this._performanceCue || this._stagedPerformanceCue;
    if (!cue) {
      delete scene.dataset.performanceState;
      delete scene.dataset.performanceEmotion;
      delete scene.dataset.performanceGesture;
      delete scene.dataset.performanceGaze;
      delete scene.dataset.performanceDelivery;
      delete scene.dataset.performanceIntensity;
      return;
    }
    scene.dataset.performanceState = this._performanceCue ? "active" : "staged";
    scene.dataset.performanceEmotion = cue.emotion;
    scene.dataset.performanceGesture = cue.gesture;
    scene.dataset.performanceGaze = cue.gaze;
    scene.dataset.performanceDelivery = cue.delivery;
    scene.dataset.performanceIntensity = cue.intensity.toFixed(2);
  }

  _clearTranscriptTimers() {
    if (this._subtitleTimer !== null) {
      this._clearTimeout(this._subtitleTimer);
      this._subtitleTimer = null;
    }
    if (this._expressionTimer !== null) {
      this._clearTimeout(this._expressionTimer);
      this._expressionTimer = null;
    }
  }

  _schedule(callback, delay) {
    const handle = this._setTimeout(callback, delay);
    unrefTimer(handle);
    return handle;
  }

  _notifySettingsChanged() {
    const settings = this.getSettings();
    if (this.onSettingsChange) this.onSettingsChange(settings);
    this._emit("avatar-settings-change", settings);
  }

  _emit(type, detail) {
    if (!this.document || typeof this.document.dispatchEvent !== "function") return;
    const EventConstructor =
      this.document.defaultView?.CustomEvent ||
      (typeof globalThis.CustomEvent === "undefined" ? null : globalThis.CustomEvent);
    if (!EventConstructor) return;
    this.document.dispatchEvent(new EventConstructor(type, { detail }));
  }

  _listen(target, type, listener, options) {
    if (!target || typeof target.addEventListener !== "function") return;
    target.addEventListener(type, listener, options);
    this._listeners.push([target, type, listener, options]);
  }
}

function emptyElements() {
  return {
    scene: null,
    app: null,
    layers: [],
    custom: null,
    customRig: null,
    subtitle: null,
    stateLabel: null,
    duration: null,
    companionStatus: null,
    companionName: null,
    companionThumb: null,
    customizeButton: null,
    drawer: null,
    backdrop: null,
    drawerClose: null,
    nameInput: null,
    uploadInput: null,
    dropzone: null,
    uploadPreview: null,
    tabs: [],
    panels: [],
    sources: [],
    styles: [],
    emotions: [],
    motion: null,
    motionValue: null,
    faceControls: null,
    faceX: null,
    faceXValue: null,
    faceY: null,
    faceYValue: null,
    faceScale: null,
    faceScaleValue: null,
    persona: null,
    responseLength: null,
    memory: null,
    errorMessage: null,
    resetButton: null,
    saveButton: null,
  };
}

/** @param {Partial<AvatarSettings> | null | undefined} input @returns {AvatarSettings} */
function normalizeSettings(input) {
  const value = input && typeof input === "object" ? input : {};
  return {
    name:
      cleanInline(value.name, 40) ||
      DEFAULT_AVATAR_SETTINGS.name,
    source: cleanInline(value.source, 32) || DEFAULT_AVATAR_SETTINGS.source,
    style: cleanInline(value.style, 80) || DEFAULT_AVATAR_SETTINGS.style,
    motion: clampNumber(value.motion, 0, 100, DEFAULT_AVATAR_SETTINGS.motion),
    faceX: clampNumber(value.faceX, 5, 95, DEFAULT_AVATAR_SETTINGS.faceX),
    faceY: clampNumber(value.faceY, 5, 90, DEFAULT_AVATAR_SETTINGS.faceY),
    faceScale: clampNumber(
      value.faceScale,
      45,
      220,
      DEFAULT_AVATAR_SETTINGS.faceScale,
    ),
    emotion: normalizeExpression(value.emotion),
    persona:
      typeof value.persona === "string"
        ? cleanBlock(value.persona, 1200)
        : DEFAULT_AVATAR_SETTINGS.persona,
    responseLength:
      cleanInline(value.responseLength, 32) ||
      DEFAULT_AVATAR_SETTINGS.responseLength,
    memory:
      typeof value.memory === "boolean"
        ? value.memory
        : DEFAULT_AVATAR_SETTINGS.memory,
    customImage:
      typeof value.customImage === "string" &&
      /^data:image\/(?:jpeg|png|webp|avif);base64,/iu.test(value.customImage)
        ? value.customImage
        : "",
  };
}

/** @param {Storage | null} storage @returns {AvatarSettings} */
function loadSettings(storage) {
  if (!storage) return normalizeSettings(DEFAULT_AVATAR_SETTINGS);
  try {
    const raw = storage.getItem(AVATAR_STORAGE_KEY);
    if (!raw) return normalizeSettings(DEFAULT_AVATAR_SETTINGS);
    return normalizeSettings(JSON.parse(raw));
  } catch {
    return normalizeSettings(DEFAULT_AVATAR_SETTINGS);
  }
}

/** @param {Storage | null} storage @param {AvatarSettings} settings */
function persistSettings(storage, settings) {
  if (!storage) return true;
  try {
    storage.setItem(AVATAR_STORAGE_KEY, JSON.stringify(settings));
    return true;
  } catch {
    return false;
  }
}

/** @returns {Storage | null} */
function getAmbientStorage() {
  try {
    return typeof globalThis.localStorage === "undefined"
      ? null
      : globalThis.localStorage;
  } catch {
    return null;
  }
}

/** @param {unknown} value @returns {AvatarExpression} */
function normalizeExpression(value) {
  const expression = typeof value === "string" ? value.toLowerCase() : "";
  return EXPRESSION_SET.has(expression)
    ? /** @type {AvatarExpression} */ (expression)
    : "natural";
}

/** @param {unknown} value @returns {value is AppState} */
function isAppState(value) {
  return typeof value === "string" && Object.hasOwn(STATE_LABELS, value);
}

/** @param {unknown} value @param {number} min @param {number} max @param {number} fallback */
function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

/** @param {unknown} value @param {number} maxLength */
function cleanInline(value, maxLength) {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/gu, " ").trim().slice(0, maxLength);
}

/** @param {unknown} value @param {number} maxLength */
function cleanBlock(value, maxLength) {
  if (typeof value !== "string") return "";
  return value
    .replace(/\r\n?/gu, "\n")
    .replace(/[ \t]+/gu, " ")
    .replace(/\n{3,}/gu, "\n\n")
    .trim()
    .slice(0, maxLength);
}

/** @param {string} style */
function describePersona(style) {
  const descriptions = {
    warm: "gentle, reassuring, and affectionate without being possessive",
    bright: "bright, energetic, encouraging, and expressive",
    playful: "playful, witty, and lightly teasing while respecting boundaries",
    calm: "calm, grounded, patient, and quietly supportive",
    energetic: "bright, energetic, encouraging, and expressive",
    romantic: "romantic and tender without creating pressure or exclusivity",
    "温柔": "gentle, reassuring, and affectionate without being possessive",
    "俏皮": "playful, witty, and lightly teasing while respecting boundaries",
    "沉静": "calm, grounded, patient, and quietly supportive",
    "元气": "bright, energetic, encouraging, and expressive",
  };
  return descriptions[style] || cleanInline(style, 80) || descriptions.warm;
}

/** @param {AvatarExpression} emotion */
function describeEmotion(emotion) {
  const descriptions = {
    natural: "natural, relaxed, and attentive",
    speaking: "engaged and conversational",
    happy: "cheerful and warmly upbeat",
    caring: "gentle, empathetic, and reassuring",
  };
  return descriptions[emotion];
}

/** @param {string} responseLength */
function describeResponseLength(responseLength) {
  const descriptions = {
    short: "usually one or two concise spoken sentences",
    medium: "usually two to four spoken sentences",
    long: "a fuller answer when useful, while avoiding monologues",
    concise: "usually one or two concise spoken sentences",
    brief: "usually one or two concise spoken sentences",
    natural: "usually two to four spoken sentences",
    deep: "a fuller answer when useful, while avoiding monologues",
  };
  return descriptions[responseLength] || cleanInline(responseLength, 80) || descriptions.short;
}

/** @param {any[]} options @param {string} datasetKey @param {string} selected */
function setSelectedOptions(options, datasetKey, selected) {
  for (const option of options) {
    const active = option.dataset[datasetKey] === selected;
    option.classList.toggle("is-active", active);
    option.classList.toggle("active", active);
    option.classList.toggle("selected", active);
    option.setAttribute("aria-pressed", active ? "true" : "false");
  }
}

/** @param {any} input @param {any} output @param {number} value @param {string} label */
function setRangeValue(input, output, value, label) {
  if (input) {
    input.value = String(value);
    input.setAttribute("aria-valuenow", String(value));
    input.setAttribute("aria-valuetext", label);
  }
  if (output) output.textContent = label;
}

/**
 * @param {typeof FileReader} Reader
 * @param {File | Blob} file
 * @returns {Promise<string>}
 */
function readAsDataUrl(Reader, file) {
  return new Promise((resolve, reject) => {
    const reader = new Reader();
    reader.onerror = () => reject(reader.error || new Error("图片读取失败。"));
    reader.onload = () => {
      resolve(typeof reader.result === "string" ? reader.result : "");
    };
    reader.readAsDataURL(file);
  });
}

/** @param {any} element @param {string} source */
function setImage(element, source) {
  if (!element) return;
  if ("src" in element) {
    if (source) element.src = source;
    else element.removeAttribute?.("src");
  } else if (element.style) {
    element.style.backgroundImage = source ? `url("${escapeCssUrl(source)}")` : "";
  }
}

/** @param {any} element */
function getImageSource(element) {
  if (!element) return "";
  if (typeof element.currentSrc === "string" && element.currentSrc) {
    return element.currentSrc;
  }
  if (typeof element.src === "string") return element.src;
  return element.getAttribute?.("src") || "";
}

/** @param {string} source */
function escapeCssUrl(source) {
  return source.replace(/["\\\n\r\f]/gu, (character) => `\\${character}`);
}

/** @param {string} source */
function isUploadSource(source) {
  return source === "upload" || source === "custom" || source === "local";
}

/** @param {number} value */
function pad2(value) {
  return String(value).padStart(2, "0");
}

/** Node timer handles expose `unref`; browser numeric handles do not. */
function unrefTimer(handle) {
  if (handle && typeof handle.unref === "function") handle.unref();
}
