import test from "node:test";
import assert from "node:assert/strict";

import { S2sWsRealtimeClient } from "./s2s-ws-client.js";
import { RESPONSE_CREATE_METADATA_KEY } from "../realtime/response-create.js";

function withoutCreateCorrelation(event) {
  assert.match(event.event_id, /^s2s_[a-z0-9]+_response_create_\d+$/);
  const createId = event.response?.metadata?.[RESPONSE_CREATE_METADATA_KEY];
  assert.match(createId, /^s2s_[a-z0-9]+_create_\d+$/);
  const response = { ...event.response };
  delete response.metadata;
  return { type: event.type, response };
}

test("WebSocket response.done waits for actual speaker output to drain", async () => {
  const client = new S2sWsRealtimeClient({
    directUrl: "ws://127.0.0.1:8765/v1/realtime",
    voice: "Vivian",
    instructions: "You are Ali.",
  });
  client._status = "processing";
  client._openResponses = 1;
  client._onOutputLevel({ level: 0.5, audible: true });
  assert.equal(client.status, "ai-speaking");

  await client._onWsMessage(JSON.stringify({
    type: "response.done",
    response: { id: "resp_1", status: "completed" },
  }));
  assert.equal(client.status, "ai-speaking");

  client._onOutputLevel({ level: 0, audible: false });
  assert.equal(client.status, "connected");
});

test("WebSocket tool follow-ups preserve response-local performance options", () => {
  const client = new S2sWsRealtimeClient({
    directUrl: "ws://127.0.0.1:8765/v1/realtime",
    voice: "Vivian",
    instructions: "You are Ali.",
  });
  const sent = [];
  client._ws = {
    readyState: 1,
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
    instructions: "Full persona.\n\nSpeak reassuringly.",
    tools,
    toolChoice: "auto",
  });

  assert.deepEqual(sent.map(withoutCreateCorrelation), [
    {
      type: "response.create",
      response: {
        instructions: "Full persona.\n\nSpeak reassuringly.",
        tools,
        tool_choice: "auto",
      },
    },
  ]);
});

test("WebSocket response-create collisions retain delivery options", async () => {
  const client = new S2sWsRealtimeClient({
    directUrl: "ws://127.0.0.1:8765/v1/realtime",
    voice: "Vivian",
    instructions: "You are Ali.",
  });
  const sent = [];
  client._ws = {
    readyState: 1,
    send: (payload) => sent.push(JSON.parse(payload)),
  };
  const options = {
    instructions: "Full persona.\n\nSpeak seriously.",
    tools: [],
    toolChoice: "none",
  };

  client.requestResponse(options);
  await client._onWsMessage(JSON.stringify({
    type: "error",
    error: { type: "conversation_already_has_active_response" },
  }));
  client._openResponses = 1;
  await client._onWsMessage(JSON.stringify({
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

test("WebSocket lifecycle events retain ids and barge-in drops stale creates", async () => {
  const client = new S2sWsRealtimeClient({
    directUrl: "ws://127.0.0.1:8765/v1/realtime",
    voice: "Vivian",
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

  await client._onWsMessage(JSON.stringify({
    type: "response.created",
    response: { id: "resp_tool_source" },
  }));
  await client._onWsMessage(JSON.stringify({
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
  await client._onWsMessage(JSON.stringify({
    type: "input_audio_buffer.speech_started",
  }));

  assert.equal(interruptions, 1);
  assert.equal(client._createInFlight, false);
  assert.equal(client._inFlightCreateOptions, null);
  assert.deepEqual(client._createQueue, []);
  await client._onWsMessage(JSON.stringify({
    type: "response.function_call_arguments.done",
    response_id: "resp_tool_source",
    call_id: "call_late",
    name: "web_search",
    arguments: '{"query":"late"}',
  }));
  assert.equal(toolcalls.length, 1);
});

test("WebSocket cancels a response created after its continuation was interrupted", async () => {
  const client = new S2sWsRealtimeClient({
    directUrl: "ws://127.0.0.1:8765/v1/realtime",
    voice: "Vivian",
    instructions: "You are Ali.",
  });
  const sent = [];
  const started = [];
  client._ws = {
    readyState: 1,
    send: (payload) => sent.push(JSON.parse(payload)),
  };
  client.addEventListener("response-started", (event) => {
    started.push(event.detail);
  });

  client.requestResponse({ instructions: "Old continuation." });
  const createId =
    sent[0].response.metadata[RESPONSE_CREATE_METADATA_KEY];
  await client._onWsMessage(JSON.stringify({
    type: "input_audio_buffer.speech_started",
  }));
  await client._onWsMessage(JSON.stringify({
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

test("WebSocket releases the response-create guard after a rejected create", async () => {
  const client = new S2sWsRealtimeClient({
    directUrl: "ws://127.0.0.1:8765/v1/realtime",
    voice: "Vivian",
    instructions: "You are Ali.",
  });
  const sent = [];
  const failures = [];
  client._ws = {
    readyState: 1,
    send: (payload) => sent.push(JSON.parse(payload)),
  };
  client.addEventListener("response-create-failed", (event) => {
    failures.push(event.detail);
  });

  client.requestResponse({ instructions: "Rejected continuation." });
  const eventId = sent[0].event_id;
  await client._onWsMessage(JSON.stringify({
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

test("WebSocket never cancels an unrelated VAD response after an interrupted create", async () => {
  const client = new S2sWsRealtimeClient({
    directUrl: "ws://127.0.0.1:8765/v1/realtime",
    voice: "Vivian",
    instructions: "You are Ali.",
  });
  const sent = [];
  const started = [];
  client._ws = {
    readyState: 1,
    send: (payload) => sent.push(JSON.parse(payload)),
  };
  client.addEventListener("response-started", (event) => {
    started.push(event.detail);
  });

  client.requestResponse({ instructions: "Old continuation." });
  await client._onWsMessage(JSON.stringify({
    type: "input_audio_buffer.speech_started",
  }));
  await client._onWsMessage(JSON.stringify({
    type: "response.created",
    response: { id: "resp_vad" },
  }));

  assert.deepEqual(started, [{ responseId: "resp_vad", createId: "" }]);
  assert.equal(
    sent.filter((event) => event.type === "response.cancel").length,
    0,
  );
});

test("WebSocket ignores unrelated server errors while a create awaits acknowledgement", async () => {
  const client = new S2sWsRealtimeClient({
    directUrl: "ws://127.0.0.1:8765/v1/realtime",
    voice: "Vivian",
    instructions: "You are Ali.",
  });
  const failures = [];
  client._ws = { readyState: 1, send() {} };
  client.addEventListener("response-create-failed", (event) => {
    failures.push(event.detail);
  });

  client.requestResponse({ instructions: "Still valid." });
  await client._onWsMessage(JSON.stringify({
    type: "error",
    error: {
      type: "invalid_request_error",
      event_id: "unrelated_event",
      message: "Another event failed.",
    },
  }));

  assert.equal(failures.length, 0);
  assert.equal(client._createInFlight, true);
  client._releaseInFlightCreate();
});

test("WebSocket create watchdog releases the guard and cancels a correlated late response", async () => {
  const client = new S2sWsRealtimeClient({
    directUrl: "ws://127.0.0.1:8765/v1/realtime",
    voice: "Vivian",
    instructions: "You are Ali.",
  });
  const sent = [];
  const failures = [];
  client._ws = {
    readyState: 1,
    send: (payload) => sent.push(JSON.parse(payload)),
  };
  client.addEventListener("response-create-failed", (event) => {
    failures.push(event.detail);
  });

  const createId = client.requestResponse({ instructions: "May be lost." });
  client._handleCreateAckTimeout(createId);
  await client._onWsMessage(JSON.stringify({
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

test("WebSocket stale response.done cannot end a newer active response", async () => {
  const client = new S2sWsRealtimeClient({
    directUrl: "ws://127.0.0.1:8765/v1/realtime",
    voice: "Vivian",
    instructions: "You are Ali.",
  });
  const sent = [];
  const finished = [];
  const toolcalls = [];
  const transcripts = [];
  client._ws = {
    readyState: 1,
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
  await client._onWsMessage(JSON.stringify({
    type: "input_audio_buffer.speech_started",
  }));
  await client._onWsMessage(JSON.stringify({
    type: "response.created",
    response: {
      id: "resp_stale",
      metadata: { [RESPONSE_CREATE_METADATA_KEY]: staleCreateId },
    },
  }));
  await client._onWsMessage(JSON.stringify({
    type: "response.function_call_arguments.done",
    response_id: "resp_stale",
    call_id: "call_stale",
    name: "web_search",
    arguments: '{"query":"stale"}',
  }));
  await client._onWsMessage(JSON.stringify({
    type: "response.output_audio_transcript.delta",
    response_id: "resp_stale",
    delta: "stale text",
  }));
  await client._onWsMessage(JSON.stringify({
    type: "response.created",
    response: { id: "resp_new" },
  }));
  await client._onWsMessage(JSON.stringify({
    type: "response.done",
    response: { id: "resp_stale", status: "cancelled" },
  }));

  assert.equal(client.status, "processing");
  assert.equal(client._activeResponseId, "resp_new");
  assert.deepEqual(finished, []);
  assert.deepEqual(toolcalls, []);
  assert.deepEqual(transcripts, []);
});
