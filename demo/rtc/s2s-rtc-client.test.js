import test from "node:test";
import assert from "node:assert/strict";

import {
  S2sRtcRealtimeClient,
  buildFramelessCallRequest,
  buildInitialSessionUpdate,
  managedSessionInfo,
  realtimeVoicePayload,
} from "./s2s-rtc-client.js";
import { RESPONSE_CREATE_METADATA_KEY } from "../realtime/response-create.js";

function withoutCreateCorrelation(event) {
  assert.match(event.event_id, /^s2s_[a-z0-9]+_response_create_\d+$/);
  const createId = event.response?.metadata?.[RESPONSE_CREATE_METADATA_KEY];
  assert.match(createId, /^s2s_[a-z0-9]+_create_\d+$/);
  const response = { ...event.response };
  delete response.metadata;
  return { type: event.type, response };
}

test("initial session update sends the selected voice, persona, and tools once", () => {
  const event = buildInitialSessionUpdate(
    { voice: "marin", instructions: "You are Ali." },
    [
      {
        type: "function",
        name: "web_search",
        parameters: { type: "object", properties: {} },
      },
    ],
  );

  assert.deepEqual(event, {
    type: "session.update",
    session: {
      type: "realtime",
      instructions: "You are Ali.",
      audio: { output: { voice: "marin" } },
      tools: [
        {
          type: "function",
          name: "web_search",
          parameters: { type: "object", properties: {} },
        },
      ],
      tool_choice: "auto",
    },
  });
});

test("managed session headers expose only the opaque application session", () => {
  const headers = new Headers({
    Location: "/v1/realtime/calls/rtc_provider_secret",
    "X-Realtime-Session": "rt_opaque_123",
    "X-Realtime-Tier": "free",
    "X-Realtime-Limited": "true",
    "X-Realtime-Heartbeat": "7",
    "X-Realtime-Remaining": "280",
  });

  assert.deepEqual(managedSessionInfo(headers), {
    sessionId: "rt_opaque_123",
    tier: "free",
    limited: true,
    heartbeatRequired: true,
    heartbeatSec: 7,
    remainingSec: 280,
  });
});

test("local Voice sessions can explicitly disable heartbeats", () => {
  const headers = new Headers({
    "X-Realtime-Session": "cvr_opaque_123",
    "X-Realtime-Tier": "local",
    "X-Realtime-Heartbeat-Required": "false",
  });

  assert.deepEqual(managedSessionInfo(headers), {
    sessionId: "cvr_opaque_123",
    tier: "local",
    limited: false,
    heartbeatRequired: false,
    heartbeatSec: 5,
    remainingSec: undefined,
  });
});

test("Frameless handshake carries SDP, voice, and persona as JSON", async () => {
  assert.deepEqual(
    buildFramelessCallRequest("v=0\r\noffer", {
      voice: "cove",
      instructions: "你是阿梨。",
    }),
    { sdp: "v=0\r\noffer", voice: "cove", instructions: "你是阿梨。" },
  );

  const originalFetch = globalThis.fetch;
  let request;
  globalThis.fetch = async (_url, options) => {
    request = options;
    return new Response("v=0\r\nanswer", {
      headers: {
        "content-type": "application/sdp",
        "x-realtime-session": "cvr_opaque_123",
        "x-realtime-heartbeat-required": "false",
      },
    });
  };
  const client = new S2sRtcRealtimeClient({
    callsUrl: "api/calls",
    voice: "cove",
    instructions: "你是阿梨。",
    managed: true,
    protocol: "frameless-v3",
  });

  try {
    assert.equal(await client._postOffer("v=0\r\noffer"), "v=0\r\nanswer");
    assert.equal(request.headers["Content-Type"], "application/json");
    assert.deepEqual(JSON.parse(request.body), {
      sdp: "v=0\r\noffer",
      voice: "cove",
      instructions: "你是阿梨。",
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("custom OpenAI voices use an id object only in managed mode", () => {
  assert.deepEqual(realtimeVoicePayload("voice_custom_123", true), {
    id: "voice_custom_123",
  });
  assert.equal(
    realtimeVoicePayload("voice_custom_123", false),
    "voice_custom_123",
  );

  const event = buildInitialSessionUpdate(
    { voice: "voice_custom_123", instructions: "You are Ali." },
    [],
    true,
  );
  assert.deepEqual(event.session.audio.output.voice, {
    id: "voice_custom_123",
  });
});

test("managed sessions keep the mic disabled until session.updated", () => {
  const client = new S2sRtcRealtimeClient({
    callsUrl: "api/calls",
    voice: "marin",
    instructions: "You are Ali.",
    managed: true,
  });
  const sent = [];
  client._dc = {
    readyState: "open",
    send: (payload) => sent.push(JSON.parse(payload)),
  };
  client._status = "connecting";
  client._micTrack = { enabled: false };

  client._onDcMessage(JSON.stringify({ type: "session.created" }));
  assert.equal(client._micTrack.enabled, false);
  assert.equal(client.status, "connecting");
  assert.equal(sent[0].type, "session.update");

  client._onDcMessage(JSON.stringify({ type: "session.updated" }));
  assert.equal(client._micTrack.enabled, true);
  assert.equal(client.status, "connected");
});

test("self-hosted sessions remain compatible without session.updated", () => {
  const client = new S2sRtcRealtimeClient({
    callsUrl: "api/calls",
    voice: "Vivian",
    instructions: "You are Ali.",
  });
  client._dc = { readyState: "open", send: () => {} };
  client._status = "connecting";
  client._micTrack = { enabled: false };

  client._onDcMessage(JSON.stringify({ type: "session.created" }));
  assert.equal(client._micTrack.enabled, true);
  assert.equal(client.status, "connected");
});

test("Frameless v3 starts without GA session.update and maps turn transcripts", () => {
  const client = new S2sRtcRealtimeClient({
    callsUrl: "api/calls",
    voice: "cove",
    instructions: "你是阿梨。",
    managed: true,
    protocol: "frameless-v3",
  });
  const sent = [];
  const transcripts = [];
  const started = [];
  const finished = [];
  client._dc = {
    readyState: "open",
    send: (payload) => sent.push(JSON.parse(payload)),
  };
  client._status = "connecting";
  client._micTrack = { enabled: false };
  client.addEventListener("transcript", (event) => transcripts.push(event.detail));
  client.addEventListener("response-started", (event) => started.push(event.detail));
  client.addEventListener("response-finished", (event) => finished.push(event.detail));

  client._onDcMessage(JSON.stringify({ type: "session.started" }));
  client._onDcMessage(JSON.stringify({
    type: "input_transcript.added",
    item: { id: "input_1", text: "你" },
  }));
  client._onDcMessage(JSON.stringify({
    type: "input_transcript.added",
    item: { id: "input_1", text: "好" },
  }));
  client._onDcMessage(JSON.stringify({
    type: "turn.done",
    turn: { id: "turn_user", role: "user", transcript: "你好" },
  }));
  client._onDcMessage(JSON.stringify({
    type: "output_transcript.added",
    item: { id: "output_1", text: "嗨" },
  }));
  client._onDcMessage(JSON.stringify({
    type: "output_transcript.added",
    item: { id: "output_1", text: "呀" },
  }));
  client._onDcMessage(JSON.stringify({
    type: "turn.done",
    turn: { role: "assistant", transcript: "嗨呀" },
  }));
  client.setTools([{ type: "function", name: "unsupported" }]);
  client.updateSession({ instructions: "unsupported" });

  assert.equal(client._micTrack.enabled, true);
  assert.equal(client.status, "connected");
  assert.deepEqual(sent, []);
  assert.deepEqual(
    transcripts.map(({ role, text, partial }) => ({ role, text, partial })),
    [
      { role: "user", text: "你", partial: true },
      { role: "user", text: "你好", partial: true },
      { role: "user", text: "你好", partial: false },
      { role: "assistant", text: "嗨", partial: true },
      { role: "assistant", text: "嗨呀", partial: true },
      { role: "assistant", text: "嗨呀", partial: false },
    ],
  );
  assert.deepEqual(started, [{ responseId: "output_1", createId: "" }]);
  assert.deepEqual(finished, [{
    responseId: "output_1",
    status: "completed",
    audible: false,
    transcript: "嗨呀",
  }]);
});

test("self-hosted responses without metering headers remain compatible", () => {
  assert.equal(managedSessionInfo(new Headers()), null);
});

test("WebRTC handshake surfaces the server's safe provider error", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(
    JSON.stringify({
      detail: "This Codex account does not have Voice session access.",
    }),
    {
      status: 502,
      headers: { "content-type": "application/json" },
    },
  );
  const client = new S2sRtcRealtimeClient({
    callsUrl: "api/calls",
    voice: "marin",
    instructions: "You are Ali.",
  });

  try {
    await assert.rejects(
      client._postOffer("v=0\r\nbrowser-offer"),
      /does not have Voice session access/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("managed input transcription deltas are exposed as cumulative text", () => {
  const client = new S2sRtcRealtimeClient({
    callsUrl: "api/calls",
    voice: "marin",
    instructions: "You are Ali.",
  });
  const transcripts = [];
  client.addEventListener("transcript", (event) => {
    transcripts.push(event.detail);
  });

  client._onDcMessage(JSON.stringify({
    type: "conversation.item.input_audio_transcription.delta",
    item_id: "item_1",
    delta: "你",
  }));
  client._onDcMessage(JSON.stringify({
    type: "conversation.item.input_audio_transcription.delta",
    item_id: "item_1",
    delta: "好",
  }));
  client._onDcMessage(JSON.stringify({
    type: "conversation.item.input_audio_transcription.completed",
    item_id: "item_1",
    transcript: "你好",
  }));

  assert.deepEqual(
    transcripts.map(({ text, partial }) => ({ text, partial })),
    [
      { text: "你", partial: true },
      { text: "你好", partial: true },
      { text: "你好", partial: false },
    ],
  );
  assert.equal(client._userTranscriptByItem.size, 0);
});

test("response.done keeps speaking state until actual output becomes silent", () => {
  const client = new S2sRtcRealtimeClient({
    callsUrl: "api/calls",
    voice: "marin",
    instructions: "You are Ali.",
  });
  client._status = "processing";
  client._openResponses = 1;
  client._onOutputLevel({ level: 0.5, audible: true });
  assert.equal(client.status, "ai-speaking");

  client._onDcMessage(JSON.stringify({
    type: "response.done",
    response: { id: "resp_1", status: "completed" },
  }));
  assert.equal(client.status, "ai-speaking");

  client._onOutputLevel({ level: 0, audible: false });
  assert.equal(client.status, "connected");
});

test("a tool follow-up can preserve persona, delivery, and non-performance tools", () => {
  const client = new S2sRtcRealtimeClient({
    callsUrl: "api/calls",
    voice: "marin",
    instructions: "You are Ali.",
  });
  const sent = [];
  client._dc = {
    readyState: "open",
    send: (payload) => sent.push(JSON.parse(payload)),
  };

  const tools = [
    {
      type: "function",
      name: "web_search",
      parameters: { type: "object", properties: {} },
    },
  ];
  client.requestResponse({
    instructions: "Full persona.\n\nSpeak softly.",
    tools,
    toolChoice: "auto",
  });

  assert.deepEqual(sent.map(withoutCreateCorrelation), [
    {
      type: "response.create",
      response: {
        instructions: "Full persona.\n\nSpeak softly.",
        tools,
        tool_choice: "auto",
      },
    },
  ]);
});

test("a response-create collision retries with the same delivery options", () => {
  const client = new S2sRtcRealtimeClient({
    callsUrl: "api/calls",
    voice: "marin",
    instructions: "You are Ali.",
  });
  const sent = [];
  client._dc = {
    readyState: "open",
    send: (payload) => sent.push(JSON.parse(payload)),
  };
  const options = {
    instructions: "Full persona.\n\nSpeak brightly.",
    tools: [],
    toolChoice: "none",
  };

  client.requestResponse(options);
  client._onDcMessage(JSON.stringify({
    type: "error",
    error: { type: "conversation_already_has_active_response" },
  }));
  client._openResponses = 1;
  client._onDcMessage(JSON.stringify({
    type: "response.done",
    response: { id: "resp_old", status: "completed" },
  }));

  assert.deepEqual(sent.map(withoutCreateCorrelation), [
    {
      type: "response.create",
      response: {
        instructions: options.instructions,
        tools: [],
        tool_choice: "none",
      },
    },
    {
      type: "response.create",
      response: {
        instructions: options.instructions,
        tools: [],
        tool_choice: "none",
      },
    },
  ]);
});

test("RTC lifecycle events retain response ids and barge-in drops stale creates", () => {
  const client = new S2sRtcRealtimeClient({
    callsUrl: "api/calls",
    voice: "marin",
    instructions: "You are Ali.",
  });
  const started = [];
  const toolcalls = [];
  let interruptions = 0;
  client.addEventListener("response-started", (event) => {
    started.push(event.detail);
  });
  client.addEventListener("toolcall", (event) => {
    toolcalls.push(event.detail);
  });
  client.addEventListener("interruption", () => {
    interruptions++;
  });

  client._onDcMessage(JSON.stringify({
    type: "response.created",
    response: { id: "resp_tool_source" },
  }));
  client._onDcMessage(JSON.stringify({
    type: "response.function_call_arguments.done",
    response_id: "resp_tool_source",
    item_id: "item_tool",
    call_id: "call_tool",
    name: "set_avatar_performance",
    arguments: "{}",
  }));

  assert.deepEqual(started, [{
    responseId: "resp_tool_source",
    createId: "",
  }]);
  assert.deepEqual(toolcalls, [{
    name: "set_avatar_performance",
    arguments: "{}",
    callId: "call_tool",
    responseId: "resp_tool_source",
    itemId: "item_tool",
  }]);

  client._createInFlight = true;
  client._inFlightCreateOptions = { instructions: "stale" };
  client._createQueue.push({ instructions: "also stale" });
  client._onDcMessage(JSON.stringify({
    type: "input_audio_buffer.speech_started",
  }));

  assert.equal(interruptions, 1);
  assert.equal(client._createInFlight, false);
  assert.equal(client._inFlightCreateOptions, null);
  assert.deepEqual(client._createQueue, []);
  client._onDcMessage(JSON.stringify({
    type: "response.function_call_arguments.done",
    response_id: "resp_tool_source",
    call_id: "call_late",
    name: "web_search",
    arguments: '{"query":"late"}',
  }));
  assert.equal(toolcalls.length, 1);
});

test("RTC cancels a response created after its continuation was interrupted", () => {
  const client = new S2sRtcRealtimeClient({
    callsUrl: "api/calls",
    voice: "marin",
    instructions: "You are Ali.",
  });
  const sent = [];
  const started = [];
  client._dc = {
    readyState: "open",
    send: (payload) => sent.push(JSON.parse(payload)),
  };
  client.addEventListener("response-started", (event) => {
    started.push(event.detail);
  });

  client.requestResponse({ instructions: "Old continuation." });
  const createId =
    sent[0].response.metadata[RESPONSE_CREATE_METADATA_KEY];
  client._onDcMessage(JSON.stringify({
    type: "input_audio_buffer.speech_started",
  }));
  client._onDcMessage(JSON.stringify({
    type: "response.created",
    response: {
      id: "resp_late",
      metadata: { [RESPONSE_CREATE_METADATA_KEY]: createId },
    },
  }));

  assert.equal(started.length, 0);
  assert.equal(sent[0].type, "response.create");
  assert.deepEqual(sent[1], {
    type: "response.cancel",
    response_id: "resp_late",
  });
});

test("RTC releases the response-create guard after a rejected create", () => {
  const client = new S2sRtcRealtimeClient({
    callsUrl: "api/calls",
    voice: "marin",
    instructions: "You are Ali.",
  });
  const sent = [];
  const failures = [];
  client._dc = {
    readyState: "open",
    send: (payload) => sent.push(JSON.parse(payload)),
  };
  client.addEventListener("response-create-failed", (event) => {
    failures.push(event.detail);
  });

  client.requestResponse({ instructions: "Rejected continuation." });
  const eventId = sent[0].event_id;
  client._onDcMessage(JSON.stringify({
    type: "error",
    error: {
      type: "invalid_request_error",
      code: "invalid_tools",
      message: "Invalid response tools.",
      event_id: eventId,
    },
  }));
  client.requestResponse({ instructions: "Recovery continuation." });

  assert.equal(failures.length, 1);
  assert.equal(client._createInFlight, true);
  assert.equal(sent.filter((event) => event.type === "response.create").length, 2);
});

test("RTC never cancels an unrelated VAD response after an interrupted create", () => {
  const client = new S2sRtcRealtimeClient({
    callsUrl: "api/calls",
    voice: "marin",
    instructions: "You are Ali.",
  });
  const sent = [];
  const started = [];
  client._dc = {
    readyState: "open",
    send: (payload) => sent.push(JSON.parse(payload)),
  };
  client.addEventListener("response-started", (event) => {
    started.push(event.detail);
  });

  client.requestResponse({ instructions: "Old continuation." });
  client._onDcMessage(JSON.stringify({
    type: "input_audio_buffer.speech_started",
  }));
  client._onDcMessage(JSON.stringify({
    type: "response.created",
    response: { id: "resp_vad" },
  }));

  assert.deepEqual(started, [{ responseId: "resp_vad", createId: "" }]);
  assert.equal(
    sent.filter((event) => event.type === "response.cancel").length,
    0,
  );
});

test("RTC ignores unrelated server errors while a create awaits acknowledgement", async () => {
  const client = new S2sRtcRealtimeClient({
    callsUrl: "api/calls",
    voice: "marin",
    instructions: "You are Ali.",
  });
  const failures = [];
  client._dc = { readyState: "open", send() {} };
  client.addEventListener("response-create-failed", (event) => {
    failures.push(event.detail);
  });

  client.requestResponse({ instructions: "Still valid." });
  client._onDcMessage(JSON.stringify({
    type: "error",
    error: {
      type: "invalid_request_error",
      event_id: "unrelated_event",
      message: "Another event failed.",
    },
  }));

  assert.equal(failures.length, 0);
  assert.equal(client._createInFlight, true);
  await client.close();
});

test("RTC create watchdog releases the guard and cancels a correlated late response", () => {
  const client = new S2sRtcRealtimeClient({
    callsUrl: "api/calls",
    voice: "marin",
    instructions: "You are Ali.",
  });
  const sent = [];
  const failures = [];
  client._dc = {
    readyState: "open",
    send: (payload) => sent.push(JSON.parse(payload)),
  };
  client.addEventListener("response-create-failed", (event) => {
    failures.push(event.detail);
  });

  const createId = client.requestResponse({ instructions: "May be lost." });
  client._handleCreateAckTimeout(createId);
  client._onDcMessage(JSON.stringify({
    type: "response.created",
    response: {
      id: "resp_too_late",
      metadata: { [RESPONSE_CREATE_METADATA_KEY]: createId },
    },
  }));

  assert.equal(client._createInFlight, false);
  assert.equal(failures[0].reason, "timeout");
  assert.deepEqual(sent.at(-1), {
    type: "response.cancel",
    response_id: "resp_too_late",
  });
});

test("RTC stale response.done cannot end a newer active response", () => {
  const client = new S2sRtcRealtimeClient({
    callsUrl: "api/calls",
    voice: "marin",
    instructions: "You are Ali.",
  });
  const sent = [];
  const finished = [];
  const toolcalls = [];
  const transcripts = [];
  client._dc = {
    readyState: "open",
    send: (payload) => sent.push(JSON.parse(payload)),
  };
  client._status = "connected";
  client.addEventListener("response-finished", (event) => {
    finished.push(event.detail);
  });
  client.addEventListener("toolcall", (event) => {
    toolcalls.push(event.detail);
  });
  client.addEventListener("transcript", (event) => {
    transcripts.push(event.detail);
  });

  const staleCreateId = client.requestResponse({ instructions: "Old." });
  client._onDcMessage(JSON.stringify({
    type: "input_audio_buffer.speech_started",
  }));
  client._onDcMessage(JSON.stringify({
    type: "response.created",
    response: {
      id: "resp_stale",
      metadata: { [RESPONSE_CREATE_METADATA_KEY]: staleCreateId },
    },
  }));
  client._onDcMessage(JSON.stringify({
    type: "response.function_call_arguments.done",
    response_id: "resp_stale",
    call_id: "call_stale",
    name: "web_search",
    arguments: '{"query":"stale"}',
  }));
  client._onDcMessage(JSON.stringify({
    type: "response.output_audio_transcript.delta",
    response_id: "resp_stale",
    delta: "stale text",
  }));
  client._onDcMessage(JSON.stringify({
    type: "response.created",
    response: { id: "resp_new" },
  }));
  client._onDcMessage(JSON.stringify({
    type: "response.done",
    response: { id: "resp_stale", status: "cancelled" },
  }));

  assert.equal(client.status, "processing");
  assert.equal(client._activeResponseId, "resp_new");
  assert.deepEqual(finished, []);
  assert.deepEqual(toolcalls, []);
  assert.deepEqual(transcripts, []);
});
