// @ts-check
/**
 * Minimal WebRTC client for a speech-to-speech realtime endpoint.
 *
 * Sibling of `ws/s2s-ws-client.js` with the SAME public surface (constructor
 * options subset, methods, dispatched events), so `main.js` can pick either
 * class from the transport setting and wire it identically. Direct mode only:
 * there is no load-balancer/queue path over WebRTC yet.
 *
 * Handshake (OpenAI Realtime GA "calls" endpoint, via the same-origin proxy):
 *
 *   1. getUserMedia -> add the mic track + create the `oai-events` data
 *      channel on an RTCPeerConnection, `createOffer`, wait for ICE gathering.
 *   2. POST the offer SDP (Content-Type: application/sdp) to `callsUrl`
 *      (the same-origin `api/calls` proxy, which can target the self-hosted
 *      backend or a managed provider without exposing credentials) -> answer
 *      SDP plus optional application-owned metering headers.
 *   3. `setRemoteDescription(answer)`; once the data channel opens the server
 *      pushes `session.created` and we reply with `session.update`.
 *
 * After that the JSON protocol on the data channel is the one the WebSocket
 * transport speaks, with the audio moved out of it:
 *
 *   - Mic audio rides the RTP media track (Opus), NOT
 *     `input_audio_buffer.append` — the server rejects `append` over WebRTC.
 *   - Assistant audio arrives as a remote media track, NOT as
 *     `response.output_audio.delta` events. There is no client playback
 *     buffer: barge-in flushing happens server-side, so `speech_started`
 *     only needs to flip the UI state here.
 *
 * Because no audio events exist, "the assistant is audibly speaking" is
 * detected from the output analyser's RMS (with a short hang time), and
 * `response.done` / `speech_started` remain the authoritative exits — the
 * same status contract the WS client exposes.
 *
 * @typedef {"idle" | "connecting" | "connected" | "user-speaking" |
 *           "processing" | "ai-speaking" | "closed" | "error"
 * } RtcStatus
 *
 * @typedef {Object} RtcClientOptions
 * @property {string} callsUrl URL to POST the SDP offer to (same-origin proxy
 *   like `api/calls`, or a direct `/v1/realtime/calls` URL when CORS allows).
 * @property {RTCIceServer[]} [iceServers] STUN/TURN servers for the peer
 *   connection (from /api/config). Empty/absent -> browser defaults (host
 *   candidates only — fine locally, may not traverse NATs).
 * @property {boolean} [managed] Whether the target implements native OpenAI
 *   Realtime session.updated semantics (OpenAI or CLIProxyAPI Codex Live).
 * @property {string} [protocol] `frameless-v3` for the Codex app-server Voice
 *   event protocol; absent for OpenAI Realtime GA.
 * @property {string} voice
 * @property {string} instructions
 * @property {MediaStream} [micStream] Live mic stream. Provide this OR `acquireMic`.
 * @property {() => Promise<MediaStream>} [acquireMic] Lazily obtain the mic
 *   stream once connect() actually runs (same contract as the WS client).
 * @property {AudioContext} [audioContext] Pre-created (and resumed) context —
 *   created inside the tap gesture so iOS lets it start.
 * @property {import("../ws/s2s-ws-client.js").ToolDef[]} [tools] Function tools
 *   declared in the initial `session.update`.
 */

import { extractResponseTranscript } from "../ws/codec.js";
import { OrbVisualiser, VIS_FFT_SIZE } from "../ws/orb-visualizer.js";
import {
  buildResponseCreateEvent,
  createResponseCorrelationNamespace,
  RESPONSE_CREATE_METADATA_KEY,
} from "../realtime/response-create.js";

// The server's data channel label (aiortc side ignores any other label).
const DATA_CHANNEL_LABEL = "oai-events";
// Give up on the handshake if the data channel hasn't opened this long after
// the SDP answer was applied (ICE failed silently, e.g. NAT without STUN).
// The server holds its slot behind a 30 s watchdog; stay under it.
const DC_OPEN_TIMEOUT_MS = 20_000;
// Don't wait forever for ICE gathering before POSTing the offer — host
// candidates land near-instantly; STUN answers within a couple of seconds.
const ICE_GATHERING_TIMEOUT_MS = 3_000;
// A provider can accept a data-channel message yet fail to emit either
// response.created or error. Release the local single-response guard instead
// of wedging the whole call; a correlated late response is cancelled.
const RESPONSE_CREATE_ACK_TIMEOUT_MS = 10_000;
// Managed OpenAI acknowledges the initial client customization with
// session.updated. Do not transmit mic audio before that confirmation.
const SESSION_UPDATE_TIMEOUT_MS = 5_000;
// Output-RMS gate for "the assistant is audibly speaking": open above the
// threshold, and hang on briefly so inter-word gaps don't flap the status.
const SPEAKING_OPEN_DB = -50;
const SPEAKING_HANG_MS = 250;
const LEVEL_POLL_MS = 50;

/** Build an Error carrying a `code` so callers can branch on the failure kind.
 *  @param {string} message @param {string} code */
function _codedError(message, code) {
  const err = /** @type {Error & { code?: string }} */ (new Error(message));
  err.code = code;
  return err;
}

/** Build the initial GA session.update event without transport-only fields.
 * @param {{ voice: string; instructions: string }} options
 * @param {import("../ws/s2s-ws-client.js").ToolDef[]} tools
 * @param {boolean} managed Whether this is native managed OpenAI. */
export function buildInitialSessionUpdate(options, tools = [], managed = false) {
  /** @type {Record<string, any>} */
  const session = {
    type: "realtime",
    instructions: options.instructions,
    audio: {
      output: { voice: realtimeVoicePayload(options.voice, managed) },
    },
  };
  if (tools.length) {
    session.tools = tools;
    session.tool_choice = "auto";
  }
  return { type: "session.update", session };
}

/** Custom OpenAI voices use an object; built-ins and self-hosted voices are
 * strings.
 * @param {string} voice @param {boolean} managed */
export function realtimeVoicePayload(voice, managed) {
  return managed && /^voice_[A-Za-z0-9_-]{4,160}$/.test(voice)
    ? { id: voice }
    : voice;
}

/** Parse only application-owned response headers. The provider Location/call
 * id intentionally never reaches this client.
 * @param {Headers} headers */
export function managedSessionInfo(headers) {
  const sessionId = headers.get("x-realtime-session") || "";
  if (!sessionId) return null;
  const heartbeat = Number(headers.get("x-realtime-heartbeat"));
  const remainingHeader = headers.get("x-realtime-remaining");
  const remaining = remainingHeader === null ? Number.NaN : Number(remainingHeader);
  return {
    sessionId,
    tier: headers.get("x-realtime-tier") || "anon",
    limited: headers.get("x-realtime-limited") === "true",
    heartbeatRequired:
      headers.get("x-realtime-heartbeat-required") !== "false",
    heartbeatSec: Number.isFinite(heartbeat) && heartbeat > 0 ? heartbeat : 5,
    remainingSec: Number.isFinite(remaining) ? remaining : undefined,
  };
}

/** Body used by the local Codex app-server bridge. Its Voice v3 session is
 * configured before SDP is accepted, so it cannot use GA session.update.
 * @param {string} sdp @param {{ voice: string; instructions: string }} options */
export function buildFramelessCallRequest(sdp, options) {
  return { sdp, voice: options.voice, instructions: options.instructions };
}

export class S2sRtcRealtimeClient extends EventTarget {
  /** @param {RtcClientOptions} options */
  constructor(options) {
    super();
    /** @type {RtcClientOptions} */
    this.options = options;
    /** @type {import("../ws/s2s-ws-client.js").ToolDef[]} */
    this._tools = options.tools ?? [];
    /** @type {(() => Promise<MediaStream>) | null} */
    this._acquireMic = options.acquireMic ?? null;
    /** @type {boolean} Set by close() so late async steps unwind quietly. */
    this._closed = false;
    /** @type {RTCPeerConnection | null} */
    this._pc = null;
    /** @type {RTCDataChannel | null} */
    this._dc = null;
    /** @type {AudioContext | null} */
    this._ctx = null;
    /** @type {MediaStreamAudioSourceNode | null} */
    this._micSrc = null;
    /** @type {MediaStreamAudioSourceNode | null} */
    this._remoteSrc = null;
    /** @type {HTMLAudioElement | null} Muted sink for the Chrome quirk: a
     * remote WebRTC track stays silent in WebAudio unless the stream is ALSO
     * attached to an <audio> element. Never added to the DOM. */
    this._quirkAudio = null;
    /** @type {AnalyserNode | null} */
    this._micAnalyser = null;
    /** @type {AnalyserNode | null} */
    this._outAnalyser = null;
    /** @type {OrbVisualiser | null} */
    this._visualiser = null;
    /** @type {number} Level/status poll timer (setInterval id). */
    this._levelTimer = 0;
    /** @type {Uint8Array} Scratch buffer for time-domain RMS reads. */
    this._levelBuf = new Uint8Array(VIS_FFT_SIZE);
    /** @type {number} Last time the output RMS was above the speaking gate. */
    this._lastAudibleAt = 0;
    /** @type {RtcStatus} */
    this._status = "idle";
    this._aiSpeaking = false;
    this._outputAudible = false;
    /** @type {string} The response currently holding the backend slot (from
     * response.created), so RMS-detected audio can be attributed to it. */
    this._activeResponseId = "";
    /** @type {Set<string>} response_ids that audibly played, so the UI can
     * tell a barge-in cut (keep it) from a never-heard speculative response
     * (drop it). Attribution is by "RMS opened while this response was
     * active" — sound can't be tied to a response id without audio events. */
    this._audibleResponses = new Set();
    /** @type {Map<string, string>} CURRENT assistant transcript segment per
     * response, accumulated from streamed deltas (reset on segment done). */
    this._asstTranscriptByResp = new Map();
    /** @type {Map<string, string>} Completed segments per response, joined. */
    this._asstFullByResp = new Map();
    /** @type {Map<string, string>} Incremental user transcription per item. */
    this._userTranscriptByItem = new Map();
    this._muted = false;
    /** @type {MediaStreamTrack | null} */
    this._micTrack = null;
    /** Native managed providers acknowledge session.update before mic release. */
    this._framelessV3 = options.protocol === "frameless-v3";
    this._managedProtocol = Boolean(options.managed) && !this._framelessV3;
    this._framelessUserItemId = "";
    this._framelessResponseSequence = 0;
    // ── Response lock ────────────────────────────────────────────────────
    // Same scheme as the WS client: the backend allows ONE response in
    // flight, so response.create is serialized. `_openResponses` counts
    // confirmed-but-unfinished responses; `_createInFlight` covers the window
    // between our create and its response.created echo; extra creates queue.
    this._openResponses = 0;
    this._createInFlight = false;
    this._createNamespace = createResponseCorrelationNamespace();
    this._createSequence = 0;
    this._createEventSequence = 0;
    this._inFlightCreateId = "";
    this._inFlightCreateEventId = "";
    /** @type {Set<string>} Exact create ids interrupted/timed out before ack. */
    this._discardedCreateIds = new Set();
    /** @type {Set<string>} Responses created from those stale operations. */
    this._discardedResponseIds = new Set();
    /** @type {Set<string>} Responses cut by user barge-in. */
    this._interruptedResponseIds = new Set();
    /** @type {Map<string, string>} client event id -> discarded create id. */
    this._discardedCreateEvents = new Map();
    /** @type {number | ReturnType<typeof setTimeout>} */
    this._createAckTimer = 0;
    /** @type {import("../realtime/response-create.js").ResponseCreateOptions | null} */
    this._inFlightCreateOptions = null;
    /** @type {Array<{
     *   options: import("../realtime/response-create.js").ResponseCreateOptions;
     *   createId: string;
     * }>} */
    this._createQueue = [];
    this._sessionConfigured = false;
    /** @type {number | ReturnType<typeof setTimeout>} */
    this._sessionUpdateTimer = 0;
    this._debug = (() => { try { return localStorage.getItem("s2s.debug") === "1"; } catch { return false; } })();
  }

  get status() {
    return this._status;
  }

  /** @param {RtcStatus} status */
  _setStatus(status) {
    if (this._status === status) return;
    this._status = status;
    this.dispatchEvent(new CustomEvent("status", { detail: { status } }));
  }

  /** Full assistant transcript so far for a response: completed segments plus
   *  the in-progress one. @param {string} rid @returns {string} */
  _asstDisplay(rid) {
    const full = this._asstFullByResp.get(rid) || "";
    const seg = this._asstTranscriptByResp.get(rid) || "";
    if (!seg) return full;
    return full ? `${full} ${seg}` : seg;
  }

  _markAudible() {
    if (this._status === "ai-speaking") return;
    if (this._status === "closed" || this._status === "error") return;
    this._setStatus("ai-speaking");
  }

  /** @param {{ level: number; audible: boolean }} detail */
  _onOutputLevel(detail) {
    if (this._closed) return;
    this._outputAudible = Boolean(detail.audible);
    if (this._outputAudible) this._aiSpeaking = true;
    else if (this._openResponses === 0) this._aiSpeaking = false;
    this.dispatchEvent(new CustomEvent("output-level", { detail }));
    if (
      this._outputAudible &&
      this._status !== "user-speaking" &&
      this._status !== "closed" &&
      this._status !== "error"
    ) {
      this._markAudible();
    } else if (
      !this._outputAudible &&
      this._status === "ai-speaking" &&
      this._openResponses === 0
    ) {
      this._setStatus("connected");
    }
  }

  /**
   * Full handshake. Resolves once the data channel is open AND the audio
   * graph is wired (mic track sending, remote track feeding the analysers).
   * @returns {Promise<void>}
   */
  async connect() {
    if (this._pc) throw new Error("Already connected");
    this._setStatus("connecting");

    if (!this.options.micStream && this._acquireMic) {
      this.options.micStream = await this._acquireMic();
    }
    if (this._closed) throw _codedError("connect aborted", "aborted");

    this._setupAudioGraph();

    const pc = new RTCPeerConnection(
      this.options.iceServers?.length ? { iceServers: this.options.iceServers } : {},
    );
    this._pc = pc;

    pc.addEventListener("track", (e) => this._onRemoteTrack(e));
    pc.addEventListener("connectionstatechange", () => this._onConnectionState());

    const micTrack = this.options.micStream?.getAudioTracks()[0];
    if (!micTrack) throw new Error("No microphone track available");
    // Hold audio until the initial voice/persona/tool configuration is applied.
    // Native managed providers confirm with session.updated; the compatibility
    // backend is released after session.created because it emits no ack.
    micTrack.enabled = false;
    this._micTrack = micTrack;
    pc.addTrack(micTrack, /** @type {MediaStream} */ (this.options.micStream));

    // The client opens the events channel (OpenAI convention); the server
    // waits for it and ignores channels with any other label.
    const dc = pc.createDataChannel(DATA_CHANNEL_LABEL, { ordered: true });
    this._dc = dc;
    dc.addEventListener("message", (e) => this._onDcMessage(e.data));
    dc.addEventListener("close", () => this._onDcClose());

    await pc.setLocalDescription(await pc.createOffer());
    // No trickle ICE over the one-shot HTTP handshake: the offer must carry
    // our candidates, so wait for gathering (bounded — host candidates are
    // near-instant, and a STUN timeout shouldn't stall the connect).
    await this._waitIceGathering(pc);
    if (this._closed) throw _codedError("connect aborted", "aborted");

    const answerSdp = await this._postOffer(pc.localDescription?.sdp ?? "");
    if (this._closed) throw _codedError("connect aborted", "aborted");
    await pc.setRemoteDescription({ type: "answer", sdp: answerSdp });

    await this._waitDataChannelOpen(dc);
    this._startLevelLoop();
    // The server pushes session.created once it sees the channel open; the
    // session.update reply is sent from that handler (mirrors the WS client).
  }

  /** @param {RTCPeerConnection} pc */
  _waitIceGathering(pc) {
    if (pc.iceGatheringState === "complete") return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        pc.removeEventListener("icegatheringstatechange", check);
        clearTimeout(timer);
        resolve(undefined);
      };
      const check = () => {
        if (pc.iceGatheringState === "complete") done();
      };
      const timer = setTimeout(() => {
        console.warn("[rtc] ICE gathering timed out; sending offer with partial candidates");
        done();
      }, ICE_GATHERING_TIMEOUT_MS);
      pc.addEventListener("icegatheringstatechange", check);
    });
  }

  /**
   * POST the SDP offer, return the answer SDP. Non-2xx bodies are surfaced as
   * errors ("all slots in use" arrives as a JSON error event with a 503).
   * @param {string} offerSdp @returns {Promise<string>}
   */
  async _postOffer(offerSdp) {
    console.log("[rtc] POST", this.options.callsUrl);
    const framelessBody = this._framelessV3
      ? JSON.stringify(buildFramelessCallRequest(offerSdp, this.options))
      : offerSdp;
    const response = await fetch(this.options.callsUrl, {
      method: "POST",
      headers: {
        "Content-Type": this._framelessV3
          ? "application/json"
          : "application/sdp",
      },
      body: framelessBody,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      if (response.status === 503) {
        // The s2s server rejects with a JSON error event when the pool is full.
        try {
          const j = JSON.parse(text);
          const msg = j?.error?.message;
          if (msg) throw _codedError(msg, "busy");
        } catch (err) {
          if (err instanceof Error && /** @type {any} */ (err).code === "busy") throw err;
        }
        throw _codedError("The speech service is busy — try again shortly.", "busy");
      }
      let providerMessage = "";
      try {
        const payload = JSON.parse(text);
        providerMessage =
          typeof payload?.detail === "string"
            ? payload.detail
            : typeof payload?.error?.message === "string"
              ? payload.error.message
              : "";
      } catch {}
      if (providerMessage) throw new Error(providerMessage);
      throw new Error(`WebRTC handshake failed (${response.status}): ${text.slice(0, 200)}`);
    }
    const info = managedSessionInfo(response.headers);
    if (info) {
      this.dispatchEvent(new CustomEvent("session", { detail: { info } }));
    }
    return response.text();
  }

  /** @param {RTCDataChannel} dc */
  _waitDataChannelOpen(dc) {
    if (dc.readyState === "open") return Promise.resolve();
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        dc.removeEventListener("open", onOpen);
        dc.removeEventListener("close", onClose);
        dc.removeEventListener("error", onClose);
      };
      const onOpen = () => {
        cleanup();
        resolve(undefined);
      };
      const onClose = () => {
        cleanup();
        reject(new Error("WebRTC data channel closed before opening"));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(
          "WebRTC connection timed out. If the server is remote, it may need a STUN/TURN server (RTC_ICE_SERVERS).",
        ));
      }, DC_OPEN_TIMEOUT_MS);
      dc.addEventListener("open", onOpen);
      dc.addEventListener("close", onClose);
      dc.addEventListener("error", onClose);
    });
  }

  // ── Audio graph ───────────────────────────────────────────────────────────
  // Mic:    micStream ─→ micAnalyser (orb bars + level meter; the track itself
  //         goes to the peer connection untouched).
  // Output: remote track ─→ remoteSrc ─→ outAnalyser ─→ destination, plus the
  //         hidden muted <audio> that makes Chrome actually run the track.

  _setupAudioGraph() {
    const ctx = this.options.audioContext ?? new AudioContext({ latencyHint: "interactive" });
    this._ctx = ctx;
    if (ctx.state === "suspended") {
      // Best-effort here — on iOS the resume that counts happened in the tap.
      void ctx.resume().catch((err) => console.warn("[rtc] AudioContext resume failed:", err));
    }

    const micAnalyser = ctx.createAnalyser();
    micAnalyser.fftSize = VIS_FFT_SIZE;
    micAnalyser.smoothingTimeConstant = 0;
    const micSrc = ctx.createMediaStreamSource(/** @type {MediaStream} */ (this.options.micStream));
    micSrc.connect(micAnalyser);
    this._micSrc = micSrc;
    this._micAnalyser = micAnalyser;

    const outAnalyser = ctx.createAnalyser();
    outAnalyser.fftSize = VIS_FFT_SIZE;
    outAnalyser.smoothingTimeConstant = 0.3;
    outAnalyser.connect(ctx.destination);
    this._outAnalyser = outAnalyser;

    this._visualiser = new OrbVisualiser(
      micAnalyser,
      outAnalyser,
      () => this._aiSpeaking,
      (detail) => this._onOutputLevel(detail),
    );
    this._visualiser.start();
  }

  /** @param {RTCTrackEvent} e */
  _onRemoteTrack(e) {
    if (e.track.kind !== "audio" || !this._ctx || !this._outAnalyser) return;
    const stream = e.streams[0] ?? new MediaStream([e.track]);
    // Chrome quirk: without an <audio> sink the remote track produces silence
    // in WebAudio. Muted so playback happens once, through the analyser path.
    const quirk = new Audio();
    quirk.muted = true;
    quirk.srcObject = stream;
    this._quirkAudio = quirk;
    this._remoteSrc?.disconnect();
    this._remoteSrc = this._ctx.createMediaStreamSource(stream);
    this._remoteSrc.connect(this._outAnalyser);
    if (this._debug) console.debug("[rtc] remote audio track attached");
  }

  // ── Output-RMS status + mic level ─────────────────────────────────────────

  _startLevelLoop() {
    if (this._levelTimer) return;
    this._levelTimer = window.setInterval(() => this._pollLevels(), LEVEL_POLL_MS);
  }

  /** RMS (0..1) of an analyser's current time-domain buffer.
   *  @param {AnalyserNode} analyser */
  _rmsOf(analyser) {
    analyser.getByteTimeDomainData(this._levelBuf);
    let sum = 0;
    for (let i = 0; i < this._levelBuf.length; i++) {
      const s = (this._levelBuf[i] - 128) / 128;
      sum += s * s;
    }
    return Math.sqrt(sum / this._levelBuf.length);
  }

  _pollLevels() {
    if (!this._micAnalyser || !this._outAnalyser) return;

    // Mic level for the Settings meter / gate arc (raw, pre-mute).
    this.dispatchEvent(
      new CustomEvent("input-level", { detail: { rms: this._rmsOf(this._micAnalyser) } }),
    );

    // Speaking gate on the output: RMS opens the state; `response.done` and
    // `speech_started` (the protocol's authoritative signals) close it.
    const rms = this._rmsOf(this._outAnalyser);
    const db = rms > 0 ? 20 * Math.log10(rms) : -Infinity;
    const now = performance.now();
    if (db > SPEAKING_OPEN_DB) this._lastAudibleAt = now;
    const audible = now - this._lastAudibleAt < SPEAKING_HANG_MS;
    if (audible && !this._aiSpeaking) {
      this._aiSpeaking = true;
      if (this._activeResponseId) this._audibleResponses.add(this._activeResponseId);
      this._markAudible();
    }
  }

  // ── Data channel protocol ─────────────────────────────────────────────────

  /** @param {unknown} raw */
  _onDcMessage(raw) {
    if (this._closed) return;
    if (typeof raw !== "string") return;
    let event;
    try {
      event = JSON.parse(raw);
    } catch {
      return;
    }

    const type = event?.type;
    if (typeof type !== "string") return;
    const eventResponseId =
      typeof event.response_id === "string"
        ? event.response_id
        : typeof event.response?.id === "string"
          ? event.response.id
          : "";
    if (
      type !== "response.done" &&
      eventResponseId &&
      (
        this._discardedResponseIds.has(eventResponseId) ||
        this._interruptedResponseIds.has(eventResponseId)
      )
    ) {
      return;
    }
    if (this._debug) {
      const extra = type.startsWith("conversation.item.input_audio_transcription")
        ? ` item=${event.item_id} ${event.delta ?? event.transcript ?? ""}`
        : type.startsWith("response.")
          ? ` resp=${event.response_id ?? event.response?.id ?? ""} status=${event.response?.status ?? ""}`
          : "";
      console.debug(`[rtc] ${type}${extra}`);
    }

    switch (type) {
      case "session.started":
        if (this._framelessV3) this._confirmSessionConfigured();
        break;

      case "session.created":
        // Server-side defaults are already what we want; push only the
        // user-tunable bits (voice, instructions, tools) — same as WS.
        this._sendSessionUpdate();
        if (this._managedProtocol) {
          this._armSessionUpdateTimeout();
        } else {
          // The self-hosted backend applies the update without emitting
          // session.updated, so session.created remains its ready point.
          this._confirmSessionConfigured();
        }
        break;

      case "session.updated":
        if (this._managedProtocol) this._confirmSessionConfigured();
        break;

      case "input_transcript.added": {
        if (!this._framelessV3) break;
        const itemId =
          this._framelessUserItemId ||
          (typeof event.item?.id === "string" ? event.item.id : "") ||
          `frameless_user_${Date.now()}`;
        this._framelessUserItemId = itemId;
        const delta = typeof event.item?.text === "string" ? event.item.text : "";
        if (this._status !== "user-speaking") {
          this._createQueue.length = 0;
          this._discardInFlightCreate();
          const interruptedResponseId = this._activeResponseId;
          if (interruptedResponseId) {
            this._interruptedResponseIds.add(interruptedResponseId);
          }
          this._aiSpeaking = false;
          this._lastAudibleAt = 0;
          this.dispatchEvent(new CustomEvent("interruption", {
            detail: { responseId: interruptedResponseId },
          }));
          this._setStatus("user-speaking");
        }
        if (delta) {
          const transcript =
            (this._userTranscriptByItem.get(itemId) || "") + delta;
          this._userTranscriptByItem.set(itemId, transcript);
          this.dispatchEvent(new CustomEvent("transcript", {
            detail: {
              role: "user",
              text: transcript,
              partial: true,
              itemId,
            },
          }));
        }
        break;
      }

      case "output_transcript.added": {
        if (!this._framelessV3) break;
        const delta = typeof event.item?.text === "string" ? event.item.text : "";
        if (!this._activeResponseId) {
          const itemId = typeof event.item?.id === "string" ? event.item.id : "";
          this._activeResponseId =
            itemId || `frameless_response_${++this._framelessResponseSequence}`;
          this._openResponses = 1;
          this.dispatchEvent(new CustomEvent("response-started", {
            detail: { responseId: this._activeResponseId, createId: "" },
          }));
        }
        if (
          this._status === "connected" ||
          this._status === "user-speaking"
        ) {
          this._setStatus("processing");
        }
        if (delta) {
          const responseId = this._activeResponseId;
          this._asstTranscriptByResp.set(
            responseId,
            (this._asstTranscriptByResp.get(responseId) || "") + delta,
          );
          this.dispatchEvent(new CustomEvent("transcript", {
            detail: {
              role: "assistant",
              text: this._asstDisplay(responseId),
              partial: true,
              responseId,
            },
          }));
        }
        break;
      }

      case "turn.done": {
        if (!this._framelessV3) break;
        const role = event.turn?.role;
        const transcript =
          typeof event.turn?.transcript === "string"
            ? event.turn.transcript
            : "";
        if (role === "user") {
          const itemId =
            this._framelessUserItemId ||
            (typeof event.turn?.id === "string" ? event.turn.id : "");
          const finalText =
            transcript || this._userTranscriptByItem.get(itemId) || "";
          this._userTranscriptByItem.delete(itemId);
          this._framelessUserItemId = "";
          if (finalText) {
            this.dispatchEvent(new CustomEvent("transcript", {
              detail: {
                role: "user",
                text: finalText,
                partial: false,
                itemId,
              },
            }));
          }
          if (this._status === "user-speaking") this._setStatus("processing");
          break;
        }
        if (role === "assistant") {
          const responseId = this._activeResponseId;
          const interrupted = this._interruptedResponseIds.delete(responseId);
          const finalText =
            transcript || this._asstDisplay(responseId) || "";
          if (finalText) {
            this.dispatchEvent(new CustomEvent("transcript", {
              detail: {
                role: "assistant",
                text: finalText,
                partial: false,
                responseId,
              },
            }));
          }
          const audible = responseId
            ? this._audibleResponses.has(responseId)
            : false;
          this._audibleResponses.delete(responseId);
          this._asstTranscriptByResp.delete(responseId);
          this._asstFullByResp.delete(responseId);
          this._openResponses = 0;
          this._activeResponseId = "";
          this._aiSpeaking = this._outputAudible;
          this._lastAudibleAt = 0;
          if (
            this._status === "processing" ||
            (this._status === "ai-speaking" && !this._outputAudible)
          ) {
            this._setStatus("connected");
          }
          this.dispatchEvent(new CustomEvent("response-finished", {
            detail: {
              responseId,
              status: interrupted ? "cancelled" : "completed",
              audible,
              transcript: finalText,
            },
          }));
        }
        break;
      }

      case "delegation.created":
        if (this._framelessV3 && this._status !== "ai-speaking") {
          this._setStatus("processing");
        }
        break;

      case "input_audio_buffer.speech_started": {
        // Barge-in: unlike WS there is no client playback buffer to clear —
        // the server flushes its track buffer. Any locally queued continuation
        // belongs to the interrupted turn and must never leak into the next.
        this._createQueue.length = 0;
        this._discardInFlightCreate();
        const interruptedResponseId = this._activeResponseId;
        if (interruptedResponseId) {
          this._interruptedResponseIds.add(interruptedResponseId);
        }
        this._aiSpeaking = false;
        this._lastAudibleAt = 0;
        this.dispatchEvent(new CustomEvent("interruption", {
          detail: { responseId: interruptedResponseId },
        }));
        this._setStatus("user-speaking");
        break;
      }

      case "input_audio_buffer.speech_stopped":
        if (this._status === "user-speaking") this._setStatus("processing");
        break;

      case "response.created": {
        this._openResponses++;
        const createId = String(
          event.response?.metadata?.[RESPONSE_CREATE_METADATA_KEY] || "",
        );
        const responseId = event.response?.id ?? "";
        if (createId && this._discardedCreateIds.delete(createId)) {
          this._deleteDiscardedCreateEvent(createId);
          if (responseId) this._discardedResponseIds.add(responseId);
          this._send({
            type: "response.cancel",
            response_id: responseId,
          });
          break;
        }
        if (createId && createId === this._inFlightCreateId) {
          this._releaseInFlightCreate();
        }
        this._activeResponseId = responseId;
        this.dispatchEvent(new CustomEvent("response-started", {
          detail: { responseId: this._activeResponseId, createId },
        }));
        if (this._status === "connected" || this._status === "user-speaking") {
          this._setStatus("processing");
        }
        break;
      }

      case "response.output_item.added":
        if (this._status === "connected" || this._status === "user-speaking") {
          this._setStatus("processing");
        }
        break;

      case "response.done": {
        this._openResponses = Math.max(0, this._openResponses - 1);
        // Completion AND cancellation both arrive as response.done (status
        // "cancelled") — same contract the WS client documents.
        const responseId = event.response?.id ?? "";
        const interrupted = this._interruptedResponseIds.delete(responseId);
        const status = interrupted
          ? "cancelled"
          : event.response?.status ?? "completed";
        const discarded = this._discardedResponseIds.delete(responseId);
        const finishingActive =
          !discarded &&
          (!this._activeResponseId || this._activeResponseId === responseId);
        if (finishingActive) {
          this._aiSpeaking = this._outputAudible;
          this._lastAudibleAt = 0;
          if (this._activeResponseId === responseId) {
            this._activeResponseId = "";
          }
          if (
            this._openResponses === 0 &&
            (
              this._status === "processing" ||
              (this._status === "ai-speaking" && !this._outputAudible)
            )
          ) {
            this._setStatus("connected");
          }
        }
        const audible = responseId ? this._audibleResponses.has(responseId) : false;
        this._audibleResponses.delete(responseId);
        const transcript =
          extractResponseTranscript(event.response) ||
          this._asstDisplay(responseId) ||
          "";
        this._asstTranscriptByResp.delete(responseId);
        this._asstFullByResp.delete(responseId);
        if (!discarded) {
          this.dispatchEvent(new CustomEvent("response-finished", {
            detail: { responseId, status, audible, transcript },
          }));
        }
        this._flushQueuedCreate();
        break;
      }

      case "response.function_call_arguments.done": {
        const name = typeof event.name === "string" ? event.name : "";
        const args = typeof event.arguments === "string" ? event.arguments : "{}";
        const callId = typeof event.call_id === "string" ? event.call_id : "";
        const responseId =
          typeof event.response_id === "string"
            ? event.response_id
            : this._activeResponseId;
        const itemId = typeof event.item_id === "string" ? event.item_id : "";
        if (name) {
          this.dispatchEvent(new CustomEvent("toolcall", {
            detail: { name, arguments: args, callId, responseId, itemId },
          }));
        } else {
          console.warn(`[rtc] function_call_arguments.done with no name (call_id=${callId}); cannot run tool — turn may stall`);
        }
        break;
      }

      case "conversation.item.input_audio_transcription.delta": {
        const itemId = typeof event.item_id === "string" ? event.item_id : "";
        const delta = typeof event.delta === "string" ? event.delta : "";
        if (delta) {
          const transcript =
            (this._userTranscriptByItem.get(itemId) || "") + delta;
          this._userTranscriptByItem.set(itemId, transcript);
          this.dispatchEvent(
            new CustomEvent("transcript", {
              detail: {
                role: "user",
                text: transcript,
                partial: true,
                itemId,
              },
            }),
          );
        }
        break;
      }

      case "conversation.item.input_audio_transcription.completed": {
        const itemId = typeof event.item_id === "string" ? event.item_id : "";
        const transcript = typeof event.transcript === "string" ? event.transcript : "";
        this._userTranscriptByItem.delete(itemId);
        if (transcript) {
          this.dispatchEvent(
            new CustomEvent("transcript", {
              detail: {
                role: "user",
                text: transcript,
                partial: false,
                itemId,
              },
            }),
          );
        }
        break;
      }

      case "response.audio_transcript.delta":
      case "response.output_audio_transcript.delta": {
        const rid = typeof event.response_id === "string" ? event.response_id : "";
        const delta = typeof event.delta === "string" ? event.delta : "";
        if (delta) {
          this._asstTranscriptByResp.set(rid, (this._asstTranscriptByResp.get(rid) || "") + delta);
          this.dispatchEvent(
            new CustomEvent("transcript", {
              detail: { role: "assistant", text: this._asstDisplay(rid), partial: true, responseId: rid },
            }),
          );
        }
        break;
      }

      case "response.audio_transcript.done":
      case "response.output_audio_transcript.done": {
        const rid = typeof event.response_id === "string" ? event.response_id : "";
        // ONE completed segment; a response can emit several — concatenate
        // until response.done clears the accumulator.
        const segment =
          (typeof event.transcript === "string" && event.transcript) ||
          this._asstTranscriptByResp.get(rid) ||
          "";
        this._asstTranscriptByResp.delete(rid);
        if (segment) {
          const prev = this._asstFullByResp.get(rid) || "";
          this._asstFullByResp.set(rid, prev ? `${prev} ${segment}` : segment);
        }
        const full = this._asstFullByResp.get(rid) || "";
        if (full) {
          this.dispatchEvent(
            new CustomEvent("transcript", {
              detail: { role: "assistant", text: full, partial: false, responseId: rid },
            }),
          );
        }
        break;
      }

      case "error": {
        const err = event.error;
        console.error("[rtc] server error:", err);
        const relatedEventId =
          typeof err?.event_id === "string" ? err.event_id : "";
        const discardedId = relatedEventId
          ? this._discardedCreateEvents.get(relatedEventId)
          : "";
        if (discardedId) {
          this._discardedCreateEvents.delete(relatedEventId);
          this._discardedCreateIds.delete(discardedId);
          break;
        }
        const matchesInFlight =
          this._createInFlight &&
          Boolean(relatedEventId) &&
          relatedEventId === this._inFlightCreateEventId;
        // Our optimistic create collided with a still-running response: clear
        // the guard and re-queue for the next response.done (never retried
        // immediately — that would just collide again). This error type can
        // only be caused by response.create, so legacy servers without
        // error.event_id remain safe here.
        if (err?.type === "conversation_already_has_active_response" ||
            err?.code === "conversation_already_has_active_response") {
          if (
            this._createInFlight &&
            (!relatedEventId || matchesInFlight)
          ) {
            const retry = {
              options: this._inFlightCreateOptions || {},
              createId: this._inFlightCreateId,
            };
            this._releaseInFlightCreate();
            this._createQueue.push(retry);
          }
          break;
        }
        const surfaced = new Error(err?.message ?? "Server error");
        if (matchesInFlight) {
          const createId = this._inFlightCreateId;
          this._createQueue.length = 0;
          this._releaseInFlightCreate();
          this.dispatchEvent(
            new CustomEvent("response-create-failed", {
              detail: { error: surfaced, createId, eventId: relatedEventId },
            }),
          );
        }
        // Every other server error is non-fatal: surface for logging, keep
        // the session alive. Transport failures come through their own paths.
        this.dispatchEvent(
          new CustomEvent("server-error", { detail: { error: surfaced } }),
        );
        break;
      }
    }
  }

  _onDcClose() {
    if (this._closed) return;
    if (this._status === "closed" || this._status === "error") return;
    console.log("[rtc] data channel closed by server");
    this.dispatchEvent(
      new CustomEvent("error", { detail: { error: new Error("Connection closed by the server") } }),
    );
    this._setStatus("error");
  }

  _onConnectionState() {
    const state = this._pc?.connectionState;
    if (this._debug) console.debug(`[rtc] connection state: ${state}`);
    if (this._closed) return;
    if (state === "disconnected") {
      // Transient: browsers fire this on brief packet loss and usually recover
      // to "connected" on their own; the terminal state is "failed", which
      // fires this handler again if recovery doesn't happen.
      console.warn("[rtc] connection disconnected — waiting for recovery or failure");
      return;
    }
    if (state === "failed") {
      if (this._status === "closed" || this._status === "error") return;
      this.dispatchEvent(
        new CustomEvent("error", { detail: { error: new Error(`WebRTC connection ${state}`) } }),
      );
      this._setStatus("error");
    }
  }

  _sendSessionUpdate() {
    // Minimal payload, exactly like the WS client: provider validators reject
    // the whole event on unknown sub-field shapes.
    this._send(
      buildInitialSessionUpdate(
        this.options,
        this._tools,
        this._managedProtocol,
      ),
    );
  }

  _armSessionUpdateTimeout() {
    if (this._sessionUpdateTimer) clearTimeout(this._sessionUpdateTimer);
    this._sessionUpdateTimer = setTimeout(() => {
      this._sessionUpdateTimer = 0;
      if (this._closed || this._sessionConfigured) return;
      const error = new Error("Realtime session configuration was not acknowledged");
      this._setStatus("error");
      this.dispatchEvent(new CustomEvent("error", { detail: { error } }));
    }, SESSION_UPDATE_TIMEOUT_MS);
  }

  _confirmSessionConfigured() {
    if (this._sessionConfigured) return;
    this._sessionConfigured = true;
    if (this._sessionUpdateTimer) {
      clearTimeout(this._sessionUpdateTimer);
      this._sessionUpdateTimer = 0;
    }
    if (this._micTrack) this._micTrack.enabled = !this._muted;
    if (this._status === "connecting") this._setStatus("connected");
  }

  /** Update voice/instructions on a live session without tearing down.
   *  @param {{ voice?: string; instructions?: string }} patch */
  updateSession(patch) {
    if (this._framelessV3) return;
    /** @type {Record<string, any>} */
    const session = { type: "realtime" };
    if (patch.instructions) session.instructions = patch.instructions;
    if (patch.voice) {
      session.audio = {
        output: {
          voice: realtimeVoicePayload(patch.voice, this._managedProtocol),
        },
      };
    }
    if (Object.keys(session).length > 1) {
      this._send({ type: "session.update", session });
    }
  }

  /** Replace the declared tool set on a live session. Always sends `tools` —
   *  an empty array clears them. @param {import("../ws/s2s-ws-client.js").ToolDef[]} tools */
  setTools(tools) {
    this._tools = tools;
    if (this._framelessV3) return;
    this._send({
      type: "session.update",
      session: { type: "realtime", tools, tool_choice: tools.length ? "auto" : "none" },
    });
  }

  /** Return a tool's result to the model. @param {string} callId @param {string} output */
  sendToolOutput(callId, output) {
    if (!callId) return;
    this._send({
      type: "conversation.item.create",
      item: { type: "function_call_output", call_id: callId, output },
    });
  }

  /** Add an image to the conversation as user content (camera tool). The
   *  caller keeps `dataUrl` under the data-channel message budget — SCTP
   *  messages above the negotiated max (64 KiB on aiortc) fail to send.
   *  @param {string} dataUrl */
  sendUserImage(dataUrl) {
    this._send({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [{ type: "input_image", image_url: dataUrl }],
      },
    });
  }

  /** Ask the model to respond now (after tool results). Serialized behind the
   *  single-response slot, same as the WS client.
   *  @param {import("../realtime/response-create.js").ResponseCreateOptions} [opts]
   *  @returns {string} Private create correlation id, or empty if not sent. */
  requestResponse(opts = {}) {
    const createId =
      `s2s_${this._createNamespace}_create_${++this._createSequence}`;
    const request = { options: opts, createId };
    if (this._responseActive()) {
      this._createQueue.push(request);
      if (this._debug) console.debug(`[rtc] response.create queued; pending=${this._createQueue.length}`);
      return createId;
    }
    return this._createResponseNow(request) ? createId : "";
  }

  _responseActive() {
    return this._openResponses > 0 || this._createInFlight;
  }

  _clearCreateAckTimer() {
    if (!this._createAckTimer) return;
    clearTimeout(this._createAckTimer);
    this._createAckTimer = 0;
  }

  /** @param {string} createId @param {string} eventId */
  _rememberDiscardedCreate(createId, eventId) {
    if (!createId) return;
    this._discardedCreateIds.add(createId);
    if (eventId) this._discardedCreateEvents.set(eventId, createId);
    while (this._discardedCreateIds.size > 32) {
      const oldest = this._discardedCreateIds.values().next().value;
      this._discardedCreateIds.delete(oldest);
      this._deleteDiscardedCreateEvent(oldest);
    }
  }

  /** @param {string} createId */
  _deleteDiscardedCreateEvent(createId) {
    for (const [eventId, candidate] of this._discardedCreateEvents) {
      if (candidate === createId) {
        this._discardedCreateEvents.delete(eventId);
        break;
      }
    }
  }

  _releaseInFlightCreate() {
    this._clearCreateAckTimer();
    this._createInFlight = false;
    this._inFlightCreateId = "";
    this._inFlightCreateEventId = "";
    this._inFlightCreateOptions = null;
  }

  _discardInFlightCreate() {
    if (!this._createInFlight) return;
    this._rememberDiscardedCreate(
      this._inFlightCreateId,
      this._inFlightCreateEventId,
    );
    this._releaseInFlightCreate();
  }

  /** @param {string} createId */
  _handleCreateAckTimeout(createId) {
    if (!this._createInFlight || createId !== this._inFlightCreateId) return;
    const eventId = this._inFlightCreateEventId;
    this._rememberDiscardedCreate(createId, eventId);
    this._createQueue.length = 0;
    this._releaseInFlightCreate();
    this.dispatchEvent(
      new CustomEvent("response-create-failed", {
        detail: {
          error: new Error("Realtime response.create was not acknowledged."),
          createId,
          eventId,
          reason: "timeout",
        },
      }),
    );
  }

  /** @param {string} createId */
  _armCreateAckTimer(createId) {
    this._clearCreateAckTimer();
    this._createAckTimer = setTimeout(
      () => this._handleCreateAckTimeout(createId),
      RESPONSE_CREATE_ACK_TIMEOUT_MS,
    );
    // Node's test runner should not wait ten seconds for a browser watchdog.
    this._createAckTimer?.unref?.();
  }

  /**
   * @param {{
   *   options: import("../realtime/response-create.js").ResponseCreateOptions;
   *   createId: string;
   * }} request
   */
  _createResponseNow(request) {
    if (!this._dc || this._dc.readyState !== "open") return false;
    const opts = request.options || {};
    if (opts.image) this.sendUserImage(opts.image);
    const correlation = {
      createId: request.createId,
      eventId:
        `s2s_${this._createNamespace}_response_create_` +
        `${++this._createEventSequence}`,
    };
    this._createInFlight = true;
    this._inFlightCreateId = correlation.createId;
    this._inFlightCreateEventId = correlation.eventId;
    this._inFlightCreateOptions = { ...opts, image: undefined };
    this._send(buildResponseCreateEvent(opts, correlation));
    this._armCreateAckTimer(correlation.createId);
    return true;
  }

  _flushQueuedCreate() {
    if (this._createQueue.length > 0 && !this._responseActive()) {
      const opts = this._createQueue.shift();
      if (this._debug) console.debug(`[rtc] replaying queued response.create; remaining=${this._createQueue.length}`);
      this._createResponseNow(opts);
    }
  }

  /** @param {boolean} muted */
  setMuted(muted) {
    this._muted = muted;
    // The caller (main.js) also toggles the shared micStream tracks; doing it
    // here too keeps the client correct when driven standalone. A disabled
    // track makes the browser transmit silence — the server VAD stays quiet.
    for (const track of this.options.micStream?.getAudioTracks() ?? []) {
      track.enabled = this._sessionConfigured && !muted;
    }
  }

  /** Noise gate is a WebSocket-transport feature (implemented in its capture
   *  worklet); the WebRTC mic path sends the raw track, so this is a no-op.
   *  @param {import("../ws/s2s-ws-client.js").NoiseGate} _gate */
  setNoiseGate(_gate) {}

  /** Queue "join" gate — LB-mode only, which WebRTC doesn't support. Present
   *  so the two clients keep the same surface for the caller. */
  join() {}

  /** @param {Record<string, unknown>} event */
  _send(event) {
    if (!this._dc || this._dc.readyState !== "open") return;
    try {
      this._dc.send(JSON.stringify(event));
    } catch (err) {
      // A message over the SCTP limit (or a racing close) lands here; keep
      // the session alive and let the caller's flow recover.
      console.error("[rtc] data channel send failed:", err);
    }
  }

  async close() {
    this._closed = true;
    this._createQueue.length = 0;
    this._releaseInFlightCreate();
    this._discardedCreateIds.clear();
    this._discardedResponseIds.clear();
    this._interruptedResponseIds.clear();
    this._discardedCreateEvents.clear();
    if (this._sessionUpdateTimer) {
      clearTimeout(this._sessionUpdateTimer);
      this._sessionUpdateTimer = 0;
    }
    if (this._levelTimer) {
      clearInterval(this._levelTimer);
      this._levelTimer = 0;
    }
    this._visualiser?.stop();
    this._visualiser = null;
    try {
      this._dc?.close();
    } catch {
      // ignored
    }
    this._dc = null;
    try {
      this._pc?.close();
    } catch {
      // ignored
    }
    this._pc = null;
    this._micTrack = null;
    if (this._quirkAudio) {
      this._quirkAudio.srcObject = null;
      this._quirkAudio = null;
    }
    try {
      this._remoteSrc?.disconnect();
    } catch {
      // ignored
    }
    try {
      this._micSrc?.disconnect();
    } catch {
      // ignored
    }
    try {
      this._micAnalyser?.disconnect();
    } catch {
      // ignored
    }
    try {
      this._outAnalyser?.disconnect();
    } catch {
      // ignored
    }
    try {
      await this._ctx?.close();
    } catch {
      // ignored
    }
    this._ctx = null;
    this._remoteSrc = null;
    this._micSrc = null;
    this._micAnalyser = null;
    this._outAnalyser = null;
    this._setStatus("closed");
  }
}
