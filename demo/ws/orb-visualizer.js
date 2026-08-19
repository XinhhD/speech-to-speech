// @ts-check
/**
 * Orb spectrum visualiser. Each animation frame it reads two AnalyserNodes (the
 * mic input and the TTS output) and maps the low-frequency speech energy onto
 * the orb's CSS custom properties:
 *   - `--bar0`..`--bar4`   the 5-band level meter
 *   - `--ai-audio-level`   the global "Reachy talks" glow / scale pulse
 *
 * The bottom of the FFT is where speech energy lives, so the band edges stay
 * low — that keeps the bars dancing on voice rather than on noise. While the AI
 * is speaking we source the bars from the OUTPUT analyser so the orb pulses with
 * Reachy's voice instead of sitting dead while the user is silent.
 */

// Exported so the client can size its AnalyserNodes to match our buffer.
export const VIS_FFT_SIZE = 256;
const VIS_BAND_COUNT = 5;
const VIS_BAND_EDGES = [2, 5, 9, 16, 28, 52];
const VIS_ATTACK = 0.6; // weight for new sample on upswing (snappy)
const VIS_RELEASE = 0.18; // weight for new sample on decay (gentle fade)
const OUTPUT_NOTIFY_MS = 50;
const OUTPUT_AUDIBLE_FLOOR = 0.025;
const OUTPUT_HANG_MS = 240;

export class OrbVisualiser {
  /**
   * @param {AnalyserNode} micAnalyser
   * @param {AnalyserNode} outAnalyser
   * @param {() => boolean} isAiSpeaking Source the bars from the AI output when
   *   true, otherwise from the mic.
   * @param {(detail: { level: number; audible: boolean }) => void} [onOutputLevel]
   *   Throttled, transport-neutral assistant playout envelope.
   */
  constructor(micAnalyser, outAnalyser, isAiSpeaking, onOutputLevel) {
    this._mic = micAnalyser;
    this._out = outAnalyser;
    this._isAiSpeaking = isAiSpeaking;
    this._onOutputLevel =
      typeof onOutputLevel === "function" ? onOutputLevel : null;
    this._buf = new Uint8Array(micAnalyser.frequencyBinCount);
    this._bands = new Float32Array(VIS_BAND_COUNT);
    this._aiLevel = 0;
    this._outputAudible = false;
    this._lastRawAudibleAt = -Infinity;
    this._lastOutputNotifyAt = -Infinity;
    this._lastNotifiedLevel = 0;
    /** @type {number | null} */
    this._frame = null;
  }

  /** Begin the rAF loop (idempotent). */
  start() {
    if (this._frame !== null) return;
    const root = document.documentElement;
    const tick = (now) => {
      this._frame = requestAnimationFrame(tick);
      this._update(root, now);
    };
    this._frame = requestAnimationFrame(tick);
  }

  /** Stop the loop and clear the CSS vars so the orb returns to rest. */
  stop() {
    if (this._frame !== null) {
      cancelAnimationFrame(this._frame);
      this._frame = null;
    }
    const root = document.documentElement;
    for (let i = 0; i < VIS_BAND_COUNT; i++) root.style.removeProperty(`--bar${i}`);
    root.style.removeProperty("--ai-audio-level");
    this._emitOutput(0, false, timestampNow());
  }

  /** @param {HTMLElement} root @param {number} [now] */
  _update(root, now = timestampNow()) {
    // Mic bars: split FFT into 5 log-ish bands, smooth, write CSS vars.
    const source = this._isAiSpeaking() ? this._out : this._mic;
    source.getByteFrequencyData(this._buf);

    for (let b = 0; b < VIS_BAND_COUNT; b++) {
      const lo = VIS_BAND_EDGES[b];
      const hi = VIS_BAND_EDGES[b + 1];
      let sum = 0;
      let n = 0;
      for (let i = lo; i < hi && i < this._buf.length; i++) {
        sum += this._buf[i];
        n += 1;
      }
      const target = n > 0 ? sum / (n * 255) : 0;
      const prev = this._bands[b];
      const k = target > prev ? VIS_ATTACK : VIS_RELEASE;
      const next = prev + (target - prev) * k;
      this._bands[b] = next;
      root.style.setProperty(`--bar${b}`, next.toFixed(3));
    }

    // Global AI audio level: peak of the output analyser, used by the CSS to
    // make the orb's glow / scale react to Reachy's voice.
    this._out.getByteFrequencyData(this._buf);
    let peak = 0;
    const limit = Math.min(this._buf.length, VIS_BAND_EDGES[VIS_BAND_COUNT]);
    for (let i = 0; i < limit; i++) {
      if (this._buf[i] > peak) peak = this._buf[i];
    }
    const aiTarget = peak / 255;
    const k = aiTarget > this._aiLevel ? VIS_ATTACK : VIS_RELEASE;
    this._aiLevel = this._aiLevel + (aiTarget - this._aiLevel) * k;
    root.style.setProperty("--ai-audio-level", this._aiLevel.toFixed(3));

    if (aiTarget >= OUTPUT_AUDIBLE_FLOOR) this._lastRawAudibleAt = now;
    const audible = now - this._lastRawAudibleAt <= OUTPUT_HANG_MS;
    const stateChanged = audible !== this._outputAudible;
    this._outputAudible = audible;
    const enoughTime = now - this._lastOutputNotifyAt >= OUTPUT_NOTIFY_MS;
    const materialChange = Math.abs(this._aiLevel - this._lastNotifiedLevel) >= 0.025;
    if (stateChanged || (enoughTime && materialChange)) {
      this._emitOutput(this._aiLevel, audible, now);
    }
  }

  /** @param {number} level @param {boolean} audible @param {number} now */
  _emitOutput(level, audible, now) {
    const normalized = Math.min(1, Math.max(0, Number(level) || 0));
    this._lastOutputNotifyAt = now;
    this._lastNotifiedLevel = normalized;
    this._outputAudible = Boolean(audible);
    this._onOutputLevel?.({
      level: Math.round(normalized * 1000) / 1000,
      audible: Boolean(audible),
    });
  }
}

function timestampNow() {
  return typeof globalThis.performance?.now === "function"
    ? globalThis.performance.now()
    : Date.now();
}
