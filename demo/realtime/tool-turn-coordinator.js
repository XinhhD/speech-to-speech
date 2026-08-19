// @ts-check

/**
 * Groups every function call emitted by one Realtime response and creates at
 * most one continuation after all results have been written back.
 */
export class ToolTurnCoordinator {
  /**
   * @param {{
   *   isCurrentClient: (client: any) => boolean;
   *   stagePerformanceCue: (cue: any, createId?: string) => void;
   *   toolTimeoutMs?: number;
   *   defaultResponseOptions?: object | (() => object);
   * }} options
   */
  constructor(options) {
    this._isCurrentClient = options.isCurrentClient;
    this._stagePerformanceCue = options.stagePerformanceCue;
    this._defaultResponseOptions =
      options.defaultResponseOptions || {
        tools: [],
        toolChoice: "none",
      };
    this._toolTimeoutMs = Number.isFinite(options.toolTimeoutMs)
      ? Math.max(1, Number(options.toolTimeoutMs))
      : 12_000;
    /** @type {Map<string, {
     *   client: any;
     *   controller: AbortController;
     *   runs: Array<{
     *     callId: string;
     *     run: (context: { signal: AbortSignal }) => Promise<any> | any;
     *   }>;
     *   invalidated: boolean;
     *   finishing: boolean;
     * }>} */
    this._turns = new Map();
    this._seenCallIds = new Set();
    this._invalidatedResponseIds = new Set();
  }

  /**
   * @param {{
   *   responseId: string;
   *   callId: string;
   *   client: any;
   *   run: (context: { signal: AbortSignal }) => Promise<any> | any;
   * }} call
   */
  add(call) {
    const responseId = String(call.responseId || "");
    const callId = String(call.callId || "");
    if (
      !responseId ||
      !callId ||
      typeof call.run !== "function" ||
      this._seenCallIds.has(callId) ||
      this._invalidatedResponseIds.has(responseId) ||
      !this._isCurrentClient(call.client)
    ) {
      return false;
    }
    let turn = this._turns.get(responseId);
    if (!turn) {
      turn = {
        client: call.client,
        controller: new AbortController(),
        runs: [],
        invalidated: false,
        finishing: false,
      };
      this._turns.set(responseId, turn);
    }
    if (turn.client !== call.client || turn.invalidated) return false;

    this._seenCallIds.add(callId);
    // arguments.done can be emitted for a response that is later cancelled.
    // Store the thunk and start side effects only after response.done confirms
    // the source response completed.
    turn.runs.push({ callId, run: call.run });
    return true;
  }

  /**
   * @param {{ responseId: string; status: string; client: any }} result
   */
  async finish(result) {
    const responseId = String(result.responseId || "");
    if (this._invalidatedResponseIds.has(responseId)) {
      const stale = this._turns.get(responseId);
      stale?.controller.abort();
      this._turns.delete(responseId);
      return false;
    }
    const turn = this._turns.get(responseId);
    if (!turn || turn.client !== result.client || turn.finishing) return false;
    turn.finishing = true;
    if (String(result.status || "").toLowerCase() !== "completed") {
      turn.invalidated = true;
      turn.controller.abort();
      this._turns.delete(responseId);
      return false;
    }

    const settled = await Promise.all(
      turn.runs.map((entry) => this._runWithDeadline(turn, entry)),
    );
    this._turns.delete(responseId);
    if (
      turn.invalidated ||
      turn.controller.signal.aborted ||
      !this._isCurrentClient(turn.client)
    ) {
      return false;
    }

    let cue = null;
    let image = "";
    let responseOptions =
      typeof this._defaultResponseOptions === "function"
        ? this._defaultResponseOptions()
        : this._defaultResponseOptions;
    const committed = [];
    for (const item of settled) {
      if (!item) continue;
      committed.push(item);
      if (item.cue) cue = item.cue;
      if (typeof item.image === "string" && item.image) {
        image = item.image;
      }
      if (item.responseOptions) {
        responseOptions = item.responseOptions;
      }
    }

    if (typeof turn.client.sendToolOutput !== "function") return false;
    // This block is deliberately synchronous. No user interruption can land
    // between individual outputs and the one continuation, so a partially
    // committed old tool turn cannot bleed into the next user turn.
    for (const item of committed) {
      turn.client.sendToolOutput(item.callId, item.output);
    }
    for (const item of committed) {
      try {
        item.afterCommit?.();
      } catch (error) {
        console.warn("[tool] post-commit UI update failed:", error);
      }
    }

    const options = responseOptions ? { ...responseOptions } : {
      tools: [],
      toolChoice: "none",
    };
    if (image) options.image = image;
    const createId = turn.client.requestResponse(options);
    if (cue && createId) this._stagePerformanceCue(cue, String(createId));
    return true;
  }

  /**
   * Execute one tool behind both an interruption signal and a hard deadline.
   * A timeout is converted to a fixed tool output so the model can recover with
   * one tool-free continuation instead of leaving the call permanently stuck.
   *
   * @param {{ controller: AbortController }} turn
   * @param {{
   *   callId: string;
   *   run: (context: { signal: AbortSignal }) => Promise<any> | any;
   * }} entry
   */
  async _runWithDeadline(turn, entry) {
    const controller = new AbortController();
    const interrupted = () => controller.abort();
    turn.controller.signal.addEventListener("abort", interrupted, {
      once: true,
    });

    let timer = 0;
    const run = Promise.resolve()
      .then(() => entry.run({ signal: controller.signal }))
      .then(
        (value) => ({ kind: "result", value }),
        () => ({ kind: "failed" }),
      );
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve({ kind: "timeout" });
      }, this._toolTimeoutMs);
      timer?.unref?.();
    });
    const abort = new Promise((resolve) => {
      if (turn.controller.signal.aborted) {
        resolve({ kind: "interrupted" });
        return;
      }
      turn.controller.signal.addEventListener(
        "abort",
        () => resolve({ kind: "interrupted" }),
        { once: true },
      );
    });

    const outcome = await Promise.race([run, timeout, abort]);
    clearTimeout(timer);
    turn.controller.signal.removeEventListener("abort", interrupted);
    if (outcome.kind === "interrupted") return null;
    if (outcome.kind === "timeout") {
      return {
        callId: entry.callId,
        output: '{"ok":false,"error":"tool_timeout"}',
      };
    }
    if (outcome.kind === "failed" || !outcome.value) {
      return {
        callId: entry.callId,
        output: '{"ok":false,"error":"tool_failed"}',
      };
    }
    return {
      ...outcome.value,
      callId: entry.callId,
      output:
        typeof outcome.value.output === "string"
          ? outcome.value.output
          : '{"ok":false,"error":"invalid_tool_output"}',
    };
  }

  /** Cancel in-flight tool work and make every pending continuation stale. */
  interrupt(responseId = "") {
    const staleResponseId = String(responseId || "");
    if (staleResponseId) {
      this._invalidatedResponseIds.add(staleResponseId);
      while (this._invalidatedResponseIds.size > 64) {
        this._invalidatedResponseIds.delete(
          this._invalidatedResponseIds.values().next().value,
        );
      }
    }
    for (const turn of this._turns.values()) {
      turn.invalidated = true;
      turn.controller.abort();
    }
    this._turns.clear();
  }

  close() {
    this.interrupt();
    this._seenCallIds.clear();
    this._invalidatedResponseIds.clear();
  }
}
