import test from "node:test";
import assert from "node:assert/strict";

import { ToolTurnCoordinator } from "./tool-turn-coordinator.js";

test("one source response with multiple tools creates one cue-bound continuation", async () => {
  const requests = [];
  const staged = [];
  const outputs = [];
  const client = {
    sendToolOutput(callId, output) {
      outputs.push({ callId, output });
    },
    requestResponse(options) {
      requests.push(options);
      return "s2s_create_1";
    },
  };
  let currentClient = client;
  const coordinator = new ToolTurnCoordinator({
    isCurrentClient: (candidate) => candidate === currentClient,
    stagePerformanceCue: (cue, createId) => staged.push({ cue, createId }),
  });
  const responseOptions = {
    instructions: "Full persona.\n\nSpeak softly.",
    tools: [],
    toolChoice: "none",
  };

  assert.equal(coordinator.add({
    responseId: "resp_source",
    callId: "call_search",
    client,
    run: async () => ({ output: "search result", image: "data:image/jpeg;base64,x" }),
  }), true);
  assert.equal(coordinator.add({
    responseId: "resp_source",
    callId: "call_performance",
    client,
    run: async () => ({
      output: '{"ok":true}',
      cue: { emotion: "warm" },
      responseOptions,
    }),
  }), true);

  assert.equal(await coordinator.finish({
    responseId: "resp_source",
    status: "completed",
    client,
  }), true);
  assert.deepEqual(outputs, [
    { callId: "call_search", output: "search result" },
    { callId: "call_performance", output: '{"ok":true}' },
  ]);
  assert.deepEqual(staged, [{
    cue: { emotion: "warm" },
    createId: "s2s_create_1",
  }]);
  assert.deepEqual(requests, [
    {
      ...responseOptions,
      image: "data:image/jpeg;base64,x",
    },
  ]);

  currentClient = null;
});

test("interruption prevents a late async tool from entering the next turn", async () => {
  let resolveTool;
  const requests = [];
  const outputs = [];
  const client = {
    sendToolOutput(callId, output) {
      outputs.push({ callId, output });
    },
    requestResponse(options) {
      requests.push(options);
      return "s2s_create_1";
    },
  };
  const coordinator = new ToolTurnCoordinator({
    isCurrentClient: (candidate) => candidate === client,
    stagePerformanceCue() {},
  });
  coordinator.add({
    responseId: "resp_old",
    callId: "call_slow",
    client,
    run: () => new Promise((resolve) => {
      resolveTool = resolve;
    }),
  });

  const finishing = coordinator.finish({
    responseId: "resp_old",
    status: "completed",
    client,
  });
  await Promise.resolve();
  coordinator.interrupt();
  resolveTool({ output: "late" });

  assert.equal(await finishing, false);
  assert.deepEqual(outputs, []);
  assert.deepEqual(requests, []);
});

test("a cancelled source response never starts its tool side effects", async () => {
  let runs = 0;
  const client = { sendToolOutput() {}, requestResponse() {} };
  const coordinator = new ToolTurnCoordinator({
    isCurrentClient: (candidate) => candidate === client,
    stagePerformanceCue() {},
  });
  coordinator.add({
    responseId: "resp_cancelled",
    callId: "call_cancelled",
    client,
    run: async () => {
      runs++;
      return { output: "must not run" };
    },
  });

  await Promise.resolve();
  assert.equal(await coordinator.finish({
    responseId: "resp_cancelled",
    status: "cancelled",
    client,
  }), false);
  assert.equal(runs, 0);
});

test("a tool call arriving after barge-in is permanently rejected for that response", async () => {
  let runs = 0;
  const client = {
    sendToolOutput() {},
    requestResponse() {
      return "s2s_create_1";
    },
  };
  const coordinator = new ToolTurnCoordinator({
    isCurrentClient: (candidate) => candidate === client,
    stagePerformanceCue() {},
  });

  coordinator.interrupt("resp_interrupted");
  assert.equal(coordinator.add({
    responseId: "resp_interrupted",
    callId: "call_late",
    client,
    run: async () => {
      runs++;
      return { output: "stale" };
    },
  }), false);
  assert.equal(await coordinator.finish({
    responseId: "resp_interrupted",
    status: "completed",
    client,
  }), false);
  assert.equal(runs, 0);
});

test("duplicate response.done events cannot schedule two continuations", async () => {
  let resolveTool;
  const requests = [];
  const outputs = [];
  const client = {
    sendToolOutput(callId, output) {
      outputs.push({ callId, output });
    },
    requestResponse(options) {
      requests.push(options);
      return "s2s_create_1";
    },
  };
  const coordinator = new ToolTurnCoordinator({
    isCurrentClient: (candidate) => candidate === client,
    stagePerformanceCue() {},
  });
  coordinator.add({
    responseId: "resp_once",
    callId: "call_once",
    client,
    run: () => new Promise((resolve) => {
      resolveTool = resolve;
    }),
  });

  const first = coordinator.finish({
    responseId: "resp_once",
    status: "completed",
    client,
  });
  const duplicate = coordinator.finish({
    responseId: "resp_once",
    status: "completed",
    client,
  });
  await Promise.resolve();
  resolveTool({ output: "done" });

  assert.equal(await first, true);
  assert.equal(await duplicate, false);
  assert.deepEqual(outputs, [{ callId: "call_once", output: "done" }]);
  assert.deepEqual(requests, [{ tools: [], toolChoice: "none" }]);
});

test("a fast tool result is not committed when a slower sibling is interrupted", async () => {
  let resolveSlow;
  const outputs = [];
  const requests = [];
  const client = {
    sendToolOutput(callId, output) {
      outputs.push({ callId, output });
    },
    requestResponse(options) {
      requests.push(options);
      return "s2s_create_1";
    },
  };
  const coordinator = new ToolTurnCoordinator({
    isCurrentClient: (candidate) => candidate === client,
    stagePerformanceCue() {},
  });
  coordinator.add({
    responseId: "resp_atomic",
    callId: "call_fast",
    client,
    run: async () => ({ output: "fast" }),
  });
  coordinator.add({
    responseId: "resp_atomic",
    callId: "call_slow",
    client,
    run: () => new Promise((resolve) => {
      resolveSlow = resolve;
    }),
  });

  const finishing = coordinator.finish({
    responseId: "resp_atomic",
    status: "completed",
    client,
  });
  await Promise.resolve();
  await Promise.resolve();
  coordinator.interrupt();
  resolveSlow({ output: "late" });

  assert.equal(await finishing, false);
  assert.deepEqual(outputs, []);
  assert.deepEqual(requests, []);
});

test("a timed-out tool commits a fixed failure and creates one recovery response", async () => {
  const outputs = [];
  const requests = [];
  const client = {
    sendToolOutput(callId, output) {
      outputs.push({ callId, output });
    },
    requestResponse(options) {
      requests.push(options);
      return "s2s_create_1";
    },
  };
  const coordinator = new ToolTurnCoordinator({
    isCurrentClient: (candidate) => candidate === client,
    stagePerformanceCue() {},
    toolTimeoutMs: 5,
  });
  coordinator.add({
    responseId: "resp_timeout",
    callId: "call_timeout",
    client,
    run: () => new Promise(() => {}),
  });

  assert.equal(await coordinator.finish({
    responseId: "resp_timeout",
    status: "completed",
    client,
  }), true);
  assert.deepEqual(outputs, [{
    callId: "call_timeout",
    output: '{"ok":false,"error":"tool_timeout"}',
  }]);
  assert.deepEqual(requests, [{ tools: [], toolChoice: "none" }]);
});
