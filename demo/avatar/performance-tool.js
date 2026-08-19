// @ts-check

import {
  buildPerformanceResponseInstructions,
  parsePerformanceCue,
} from "./performance-cue.js";

/**
 * Execute the low-privilege avatar tool without owning response scheduling.
 * The caller can aggregate several tool calls from one response and issue one
 * follow-up with the returned `responseOptions`.
 *
 * @param {{
 *   argsJson: string;
 *   callId: string;
 *   baseInstructions: string;
 *   seenCallIds: Set<string>;
 * }} options
 */
export function executeAvatarPerformanceTool(options) {
  const callId = typeof options.callId === "string" ? options.callId : "";
  if (!callId || options.seenCallIds.has(callId)) {
    return { ok: false, duplicate: Boolean(callId), responseOptions: null };
  }
  options.seenCallIds.add(callId);

  let raw = null;
  try {
    raw = JSON.parse(options.argsJson || "");
  } catch {
    // Strict parser below returns the same fixed error as malformed shapes.
  }
  const cue = parsePerformanceCue(raw);
  if (!cue) {
    return {
      ok: false,
      invalid: true,
      output: '{"ok":false,"error":"invalid_avatar_performance_cue"}',
      responseOptions: {
        instructions: String(options.baseInstructions || ""),
        tools: [],
        toolChoice: "none",
      },
    };
  }

  return {
    ok: true,
    output: '{"ok":true}',
    cue,
    responseOptions: {
      instructions: buildPerformanceResponseInstructions(
        options.baseInstructions,
        cue,
      ),
      tools: [],
      toolChoice: "none",
    },
  };
}
