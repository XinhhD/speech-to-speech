export const OPENAI_PROVIDER = "openai";
export const CLIPROXYAPI_PROVIDER = "cliproxyapi";
export const CODEX_APP_SERVER_PROVIDER = "codex-app-server";
export const SPEECH_TO_SPEECH_PROVIDER = "speech-to-speech";
export const FRAMELESS_V3_PROTOCOL = "frameless-v3";

export const SELF_HOSTED_VOICES = Object.freeze([
  "Aiden",
  "Ryan",
  "Dylan",
  "Eric",
  "Ono_Anna",
  "Serena",
  "Sohee",
  "Uncle_Fu",
  "Vivian",
]);

export const OPENAI_BUILTIN_VOICES = Object.freeze([
  "marin",
  "cedar",
  "coral",
  "shimmer",
  "alloy",
  "ash",
  "ballad",
  "echo",
  "sage",
  "verse",
]);
export const CODEX_V3_VOICES = Object.freeze([
  "juniper",
  "maple",
  "spruce",
  "ember",
  "vale",
  "breeze",
  "arbor",
  "sol",
  "cove",
]);
export const CODEX_COMPANION_VOICES = Object.freeze([
  "juniper",
  "maple",
  "breeze",
  "vale",
]);
export const CODEX_COMPANION_DEFAULT_VOICE = "juniper";
const OPENAI_CUSTOM_VOICE_ID_RE = /^voice_[A-Za-z0-9_-]{4,160}$/;
const VOICE_PREVIEW_URL_RE = /^\/assets\/voices\/[a-z0-9/_-]+\.wav$/;
const VOICE_PRESENTATIONS = new Set([
  "feminine",
  "masculine",
  "neutral",
  "unspecified",
]);

/** @param {unknown} provider */
export function isManagedRealtimeProvider(provider) {
  return (
    provider === OPENAI_PROVIDER ||
    provider === CLIPROXYAPI_PROVIDER ||
    provider === CODEX_APP_SERVER_PROVIDER
  );
}

/**
 * Convert untrusted bootstrap JSON into the small provider policy the UI uses.
 * No secret or upstream URL is accepted from this object.
 *
 * @param {Record<string, any>} config
 * @param {{ storedVoice?: string; storedTransport?: string }} [stored]
 */
export function buildProviderPolicy(config = {}, stored = {}) {
  const supportedProviders = new Set([
    OPENAI_PROVIDER,
    CLIPROXYAPI_PROVIDER,
    CODEX_APP_SERVER_PROVIDER,
  ]);
  const provider = supportedProviders.has(config.realtimeProvider)
    ? config.realtimeProvider
    : SPEECH_TO_SPEECH_PROVIDER;
  const managed = isManagedRealtimeProvider(provider);
  const codexAppServer = provider === CODEX_APP_SERVER_PROVIDER;
  let voiceOptions;
  if (codexAppServer) {
    voiceOptions = normalizeVoiceOptions(
      config.voiceOptions,
      CODEX_COMPANION_VOICES,
      (value) => CODEX_V3_VOICES.includes(value),
    );
  } else if (managed) {
    voiceOptions = normalizeVoiceOptions(
      config.voiceOptions,
      OPENAI_BUILTIN_VOICES,
      isOpenAIVoiceValue,
    );
  } else {
    voiceOptions = SELF_HOSTED_VOICES.map((value) => ({ value, label: value }));
  }
  const values = new Set(voiceOptions.map((option) => option.value));
  const configuredDefault =
    typeof config.defaultVoice === "string" ? config.defaultVoice.trim() : "";
  const fallbackVoice = codexAppServer
    ? CODEX_COMPANION_DEFAULT_VOICE
    : managed
      ? "marin"
      : "Vivian";
  const defaultVoice = values.has(configuredDefault)
    ? configuredDefault
    : fallbackVoice;
  const storedVoice = typeof stored.storedVoice === "string" ? stored.storedVoice : "";

  return {
    provider,
    managed,
    ready: managed ? config.realtimeReady === true : true,
    status: typeof config.realtimeStatus === "string" ? config.realtimeStatus : "ready",
    protocol: codexAppServer ? FRAMELESS_V3_PROTOCOL : "openai-realtime",
    forceWebRTC: managed,
    transport: managed
      ? "webrtc"
      : stored.storedTransport === "webrtc"
        ? "webrtc"
        : "ws",
    showConnectionField: !managed,
    transportSelectable:
      !managed && !!config.allowDirect && !!config.s2sUrl && !!config.rtc,
    voiceOptions,
    defaultVoice,
    voice: values.has(storedVoice) ? storedVoice : defaultVoice,
  };
}

/**
 * @param {unknown} raw
 * @param {readonly string[]} fallback
 * @param {(value: string) => boolean} [accept]
 */
function normalizeVoiceOptions(raw, fallback, accept = () => true) {
  if (!Array.isArray(raw)) {
    return fallback.map((value) => ({ value, label: capitalize(value) }));
  }
  const seen = new Set();
  const options = [];
  for (const item of raw) {
    const value = typeof item?.value === "string" ? item.value.trim() : "";
    if (!value || seen.has(value) || !accept(value)) continue;
    const label =
      typeof item?.label === "string" && item.label.trim()
        ? item.label.trim()
        : capitalize(value);
    seen.add(value);
    /** @type {{ value: string; label: string; description?: string; previewUrl?: string; presentation?: string }} */
    const option = { value, label };
    const description =
      typeof item?.description === "string" ? item.description.trim() : "";
    const previewUrl =
      typeof item?.previewUrl === "string" ? item.previewUrl.trim() : "";
    const presentation =
      typeof item?.presentation === "string" ? item.presentation.trim() : "";
    if (description) option.description = description;
    if (VOICE_PREVIEW_URL_RE.test(previewUrl) && !previewUrl.includes("..")) {
      option.previewUrl = previewUrl;
    }
    if (VOICE_PRESENTATIONS.has(presentation)) {
      option.presentation = presentation;
    }
    options.push(option);
  }
  return options.length
    ? options
    : fallback.map((value) => ({ value, label: capitalize(value) }));
}

function isOpenAIVoiceValue(value) {
  return (
    OPENAI_BUILTIN_VOICES.includes(value) ||
    OPENAI_CUSTOM_VOICE_ID_RE.test(value)
  );
}

function capitalize(value) {
  return value ? value[0].toUpperCase() + value.slice(1) : value;
}
