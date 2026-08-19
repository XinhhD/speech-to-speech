import test from "node:test";
import assert from "node:assert/strict";

import {
  CLIPROXYAPI_PROVIDER,
  CODEX_APP_SERVER_PROVIDER,
  CODEX_COMPANION_DEFAULT_VOICE,
  CODEX_COMPANION_VOICES,
  FRAMELESS_V3_PROTOCOL,
  OPENAI_BUILTIN_VOICES,
  buildProviderPolicy,
} from "./provider-policy.js";


test("OpenAI mode is managed, hides connection settings, and always uses WebRTC", () => {
  const policy = buildProviderPolicy(
    {
      realtimeProvider: "openai",
      realtimeReady: false,
      realtimeStatus: "missing_api_key",
      allowDirect: true,
      s2sUrl: "ws://attacker.invalid",
      rtc: false,
    },
    { storedTransport: "ws" },
  );

  assert.equal(policy.managed, true);
  assert.equal(policy.ready, false);
  assert.equal(policy.forceWebRTC, true);
  assert.equal(policy.transport, "webrtc");
  assert.equal(policy.transportSelectable, false);
  assert.equal(policy.showConnectionField, false);
});

test("CLIProxyAPI mode is managed, uses Codex Live, and never exposes direct settings", () => {
  const policy = buildProviderPolicy(
    {
      realtimeProvider: CLIPROXYAPI_PROVIDER,
      realtimeReady: true,
      realtimeStatus: "ready",
      defaultVoice: "marin",
      voiceOptions: OPENAI_BUILTIN_VOICES.map((value) => ({ value, label: value })),
      allowDirect: true,
      s2sUrl: "ws://attacker.invalid",
      rtc: true,
    },
    { storedVoice: "marin", storedTransport: "ws" },
  );

  assert.equal(policy.provider, CLIPROXYAPI_PROVIDER);
  assert.equal(policy.managed, true);
  assert.equal(policy.ready, true);
  assert.equal(policy.forceWebRTC, true);
  assert.equal(policy.transport, "webrtc");
  assert.equal(policy.transportSelectable, false);
  assert.equal(policy.showConnectionField, false);
  assert.equal(policy.voice, "marin");
});

test("Codex app-server mode defaults to the curated feminine companion library", () => {
  const policy = buildProviderPolicy(
    {
      realtimeProvider: CODEX_APP_SERVER_PROVIDER,
      realtimeReady: true,
      defaultVoice: "juniper",
      voiceOptions: [
        {
          value: "juniper",
          label: "Juniper（明亮亲切）",
          description: "女声听感。",
          previewUrl: "/assets/voices/codex-app-server/juniper.wav",
          presentation: "feminine",
        },
        { value: "marin", label: "Wrong protocol" },
      ],
    },
    { storedVoice: "cove", storedTransport: "ws" },
  );

  assert.equal(policy.provider, CODEX_APP_SERVER_PROVIDER);
  assert.equal(policy.managed, true);
  assert.equal(policy.protocol, FRAMELESS_V3_PROTOCOL);
  assert.equal(policy.transport, "webrtc");
  assert.equal(policy.voice, "juniper");
  assert.deepEqual(policy.voiceOptions, [
    {
      value: "juniper",
      label: "Juniper（明亮亲切）",
      description: "女声听感。",
      previewUrl: "/assets/voices/codex-app-server/juniper.wav",
      presentation: "feminine",
    },
  ]);

  const fallback = buildProviderPolicy({
    realtimeProvider: CODEX_APP_SERVER_PROVIDER,
    realtimeReady: true,
    voiceOptions: [{ value: "marin", label: "Wrong protocol" }],
  });
  assert.deepEqual(
    fallback.voiceOptions.map(({ value }) => value),
    [...CODEX_COMPANION_VOICES],
  );
  assert.equal(fallback.voice, CODEX_COMPANION_DEFAULT_VOICE);
});

test("Codex voice preview metadata cannot escape the local voice asset tree", () => {
  const policy = buildProviderPolicy({
    realtimeProvider: CODEX_APP_SERVER_PROVIDER,
    realtimeReady: true,
    defaultVoice: "juniper",
    voiceOptions: [
      {
        value: "juniper",
        label: "Juniper",
        previewUrl: "https://attacker.invalid/voice.wav",
        presentation: "invented",
      },
    ],
  });

  assert.deepEqual(policy.voiceOptions, [{ value: "juniper", label: "Juniper" }]);
});

test("a saved self-hosted voice cannot leak into an OpenAI session", () => {
  const policy = buildProviderPolicy(
    {
      realtimeProvider: "openai",
      realtimeReady: true,
      defaultVoice: "marin",
      voiceOptions: OPENAI_BUILTIN_VOICES.map((value) => ({ value, label: value })),
    },
    { storedVoice: "Vivian" },
  );

  assert.equal(policy.voice, "marin");
  assert.deepEqual(
    policy.voiceOptions.map((option) => option.value),
    [...OPENAI_BUILTIN_VOICES],
  );
});

test("OpenAI accepts a configured custom voice without trusting duplicate options", () => {
  const policy = buildProviderPolicy(
    {
      realtimeProvider: "openai",
      realtimeReady: true,
      defaultVoice: "voice_custom_123",
      voiceOptions: [
        { value: "voice_custom_123", label: "My voice" },
        { value: "voice_custom_123", label: "Duplicate" },
      ],
    },
    { storedVoice: "voice_custom_123" },
  );

  assert.equal(policy.voice, "voice_custom_123");
  assert.deepEqual(policy.voiceOptions, [
    { value: "voice_custom_123", label: "My voice" },
  ]);
});

test("OpenAI drops misspelled or unsupported voice values", () => {
  const policy = buildProviderPolicy({
    realtimeProvider: "openai",
    realtimeReady: true,
    defaultVoice: "marni",
    voiceOptions: [{ value: "marni", label: "Typo" }],
  });

  assert.equal(policy.voice, "marin");
  assert.deepEqual(
    policy.voiceOptions.map((option) => option.value),
    [...OPENAI_BUILTIN_VOICES],
  );
});

test("self-hosted mode preserves the existing URL and transport policy", () => {
  const policy = buildProviderPolicy(
    {
      realtimeProvider: "speech-to-speech",
      allowDirect: true,
      s2sUrl: "ws://localhost:8765/v1/realtime",
      rtc: true,
    },
    { storedVoice: "Vivian", storedTransport: "webrtc" },
  );

  assert.equal(policy.managed, false);
  assert.equal(policy.voice, "Vivian");
  assert.equal(policy.transport, "webrtc");
  assert.equal(policy.transportSelectable, true);
  assert.equal(policy.showConnectionField, true);
});
