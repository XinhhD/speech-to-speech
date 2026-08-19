// @ts-check

/**
 * @typedef ResponseCreateOptions
 * @property {string} [image]
 * @property {string} [instructions]
 * @property {unknown[]} [tools]
 * @property {"none" | "auto" | "required"} [toolChoice]
 */

/**
 * @typedef ResponseCreateCorrelation
 * @property {string} eventId Client event id echoed by `error.event_id`.
 * @property {string} createId Private generation id echoed by
 *   `response.created.response.metadata`.
 */

/**
 * Application-owned metadata key. `ResponseCreateOptions` intentionally has no
 * metadata field, so untrusted/user options cannot replace this correlation id.
 */
export const RESPONSE_CREATE_METADATA_KEY = "s2s_client_create_id";

/** Create a per-transport namespace so late events from an old call can never
 * collide with a counter that restarted in a new client instance. */
export function createResponseCorrelationNamespace() {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return uuid.replaceAll("-", "");
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
}

/**
 * Build the GA Realtime `response.create` envelope while keeping transport-only
 * options such as a pending image out of the wire payload. Correlation is a
 * separate internal argument so callers cannot smuggle over the reserved
 * metadata key through response options.
 *
 * @param {ResponseCreateOptions} [options]
 * @param {ResponseCreateCorrelation | null} [correlation]
 */
export function buildResponseCreateEvent(options = {}, correlation = null) {
  const response = {};
  if (typeof options.instructions === "string" && options.instructions.trim()) {
    response.instructions = options.instructions;
  }
  if (Array.isArray(options.tools)) response.tools = [...options.tools];
  if (
    options.toolChoice === "none" ||
    options.toolChoice === "auto" ||
    options.toolChoice === "required"
  ) {
    response.tool_choice = options.toolChoice;
  }
  if (
    correlation &&
    typeof correlation.createId === "string" &&
    correlation.createId
  ) {
    response.metadata = {
      [RESPONSE_CREATE_METADATA_KEY]: correlation.createId,
    };
  }

  const event = Object.keys(response).length
    ? { type: "response.create", response }
    : { type: "response.create" };
  if (
    correlation &&
    typeof correlation.eventId === "string" &&
    correlation.eventId
  ) {
    event.event_id = correlation.eventId;
  }
  return event;
}
