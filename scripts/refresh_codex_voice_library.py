#!/usr/bin/env python3
"""Regenerate the local Codex companion voice preview library on macOS.

The script uses the signed-in Codex app-server Voice path already used by the
demo. It speaks one fixed Chinese prompt into a WebRTC session, records the
selected voice's reply, trims silence, and writes small mono WAV previews plus
a reproducibility manifest. No account credential or SDP is written to disk.
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import platform
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import numpy as np
import soundfile as sf
from aiortc import RTCPeerConnection, RTCSessionDescription
from aiortc.contrib.media import MediaPlayer, MediaRecorder
from scipy.signal import resample_poly

REPO_ROOT = Path(__file__).resolve().parents[1]
DEMO_DIR = REPO_ROOT / "demo"
if str(DEMO_DIR) not in sys.path:
    sys.path.insert(0, str(DEMO_DIR))

from codex_voice_proxy import CodexVoiceManager, resolve_codex_binary  # noqa: E402
from voice_library import (  # noqa: E402
    CODEX_COMPANION_VOICES,
    CODEX_V3_SUPPORTED_VOICES,
)

DEFAULT_OUTPUT_DIR = DEMO_DIR / "assets" / "voices" / "codex-app-server"
DEFAULT_SAMPLE_TEXT = "你好呀，很高兴见到你。"
DEFAULT_USER_PROMPT = f"请只说下面这句话，不要添加其他内容：{DEFAULT_SAMPLE_TEXT}"
SESSION_INSTRUCTIONS = "你正在录制中文音色试听。严格复述用户指定的句子，不要解释，不要添加内容。语气自然、温柔、亲近。"


class PreviewError(RuntimeError):
    """A preview could not be recorded safely."""


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--voice",
        action="append",
        dest="voices",
        help="Voice to refresh; repeat for multiple voices (defaults to the curated library).",
    )
    parser.add_argument("--output-dir", type=Path, default=DEFAULT_OUTPUT_DIR)
    parser.add_argument("--codex-bin", default="")
    parser.add_argument("--say-voice", default="Tingting")
    parser.add_argument("--timeout", type=float, default=35.0)
    return parser.parse_args()


def _validate_platform() -> None:
    if platform.system() != "Darwin":
        raise PreviewError("Codex app-server preview capture currently requires macOS.")
    if shutil.which("say") is None:
        raise PreviewError("macOS 'say' is required to synthesize the fixed input prompt.")


def _make_input_prompt(path: Path, say_voice: str) -> None:
    completed = subprocess.run(
        ["say", "-v", say_voice, "-r", "190", "-o", str(path), DEFAULT_USER_PROMPT],
        check=False,
        capture_output=True,
        text=True,
        timeout=30,
    )
    if completed.returncode != 0:
        raise PreviewError("macOS 'say' could not create the fixed input prompt.")


def _trim_and_downsample(source: Path, destination: Path) -> dict[str, int | float | str]:
    audio, sample_rate = sf.read(source, dtype="float32", always_2d=True)
    mono = np.mean(audio, axis=1)
    if mono.size == 0:
        raise PreviewError("Codex returned an empty audio track.")

    frame = max(1, int(sample_rate * 0.02))
    usable = mono[: mono.size - (mono.size % frame)]
    if usable.size == 0:
        raise PreviewError("Codex returned too little preview audio.")
    rms = np.sqrt(np.mean(usable.reshape(-1, frame) ** 2, axis=1) + 1e-12)
    peak_rms = float(np.max(rms))
    threshold = max(10 ** (-48 / 20), peak_rms * 0.035)
    voiced = np.flatnonzero(rms >= threshold)
    if voiced.size == 0:
        raise PreviewError("Codex preview contained no detectable speech.")

    padding = int(sample_rate * 0.16)
    start = max(0, int(voiced[0] * frame) - padding)
    stop = min(mono.size, int((voiced[-1] + 1) * frame) + padding)
    mono = mono[start:stop]
    if sample_rate != 24_000:
        divisor = int(np.gcd(sample_rate, 24_000))
        mono = resample_poly(mono, 24_000 // divisor, sample_rate // divisor).astype(np.float32)
        sample_rate = 24_000

    peak = float(np.max(np.abs(mono)))
    if peak > 0:
        mono = mono * min(1.0, 0.92 / peak)
    destination.parent.mkdir(parents=True, exist_ok=True)
    sf.write(destination, mono, sample_rate, subtype="PCM_16")
    digest = hashlib.sha256(destination.read_bytes()).hexdigest()
    return {
        "file": destination.name,
        "sha256": digest,
        "sampleRate": sample_rate,
        "channels": 1,
        "durationSeconds": round(len(mono) / sample_rate, 3),
    }


async def _record_voice(
    manager: CodexVoiceManager,
    prompt_path: Path,
    raw_output: Path,
    *,
    voice: str,
    timeout: float,
) -> list[str]:
    peer = RTCPeerConnection()
    player = MediaPlayer(str(prompt_path))
    recorder = MediaRecorder(str(raw_output))
    channel = peer.createDataChannel("oai-events")
    event_types: list[str] = []
    output_started = False
    output_done = asyncio.Event()
    recorder_started = asyncio.Event()
    session_id = ""

    @channel.on("message")
    def on_message(raw_message: str | bytes) -> None:
        nonlocal output_started
        try:
            event = json.loads(raw_message)
        except (TypeError, ValueError):
            return
        event_type = event.get("type")
        if not isinstance(event_type, str):
            return
        event_types.append(event_type)
        if event_type == "output_transcript.added":
            output_started = True
        elif event_type == "turn.done" and output_started:
            output_done.set()

    @peer.on("track")
    def on_track(track) -> None:
        if track.kind != "audio" or recorder_started.is_set():
            return
        recorder.addTrack(track)

        async def start_recorder() -> None:
            await recorder.start()
            recorder_started.set()

        asyncio.create_task(start_recorder())

    try:
        if player.audio is None:
            raise PreviewError("The fixed prompt contains no audio track.")
        peer.addTrack(player.audio)
        offer = await peer.createOffer()
        await peer.setLocalDescription(offer)
        if peer.localDescription is None:
            raise PreviewError("Could not create a local WebRTC offer.")
        session_id, answer = await manager.create_session(
            peer.localDescription.sdp,
            prompt=SESSION_INSTRUCTIONS,
            voice=voice,
        )
        await peer.setRemoteDescription(RTCSessionDescription(sdp=answer, type="answer"))
        try:
            await asyncio.wait_for(output_done.wait(), timeout=timeout)
        except asyncio.TimeoutError as exc:
            raise PreviewError(f"Timed out waiting for the {voice} preview response.") from exc
        await asyncio.sleep(1.2)
    finally:
        if recorder_started.is_set():
            await recorder.stop()
        if session_id:
            await manager.stop_session(session_id)
        await peer.close()
    return event_types


async def _run(args: argparse.Namespace) -> None:
    _validate_platform()
    voices = args.voices or [profile.value for profile in CODEX_COMPANION_VOICES]
    invalid = [voice for voice in voices if voice not in CODEX_V3_SUPPORTED_VOICES]
    if invalid:
        raise PreviewError(f"Unsupported Codex Voice value: {', '.join(invalid)}")
    binary = resolve_codex_binary(args.codex_bin)
    if binary is None:
        raise PreviewError("Could not find an executable Codex app-server binary.")

    args.output_dir.mkdir(parents=True, exist_ok=True)
    version = subprocess.run(
        [binary, "--version"],
        check=False,
        capture_output=True,
        text=True,
        timeout=10,
    ).stdout.strip()
    manager = CodexVoiceManager(binary, cwd="/tmp", max_concurrent=1)
    generated: list[dict[str, int | float | str]] = []
    started_at = time.strftime("%Y-%m-%dT%H:%M:%S%z")
    with tempfile.TemporaryDirectory(prefix="s2s-codex-voice-") as temp_name:
        temp_dir = Path(temp_name)
        prompt_path = temp_dir / "prompt.aiff"
        _make_input_prompt(prompt_path, args.say_voice)
        try:
            for voice in voices:
                raw_path = temp_dir / f"{voice}-raw.wav"
                event_types = await _record_voice(
                    manager,
                    prompt_path,
                    raw_path,
                    voice=voice,
                    timeout=args.timeout,
                )
                metadata = _trim_and_downsample(raw_path, args.output_dir / f"{voice}.wav")
                metadata["voice"] = voice
                metadata["sawOutputTranscript"] = "output_transcript.added" in event_types
                metadata["generatedAt"] = started_at
                metadata["codexVersion"] = version
                generated.append(metadata)
                print(f"refreshed {voice}: {metadata['durationSeconds']}s {metadata['sha256']}")
        finally:
            await manager.close_all()

    manifest_path = args.output_dir / "manifest.json"
    entries_by_voice: dict[str, dict] = {}
    if args.voices and manifest_path.is_file():
        try:
            previous = json.loads(manifest_path.read_text(encoding="utf-8"))
            entries_by_voice = {
                entry["voice"]: entry
                for entry in previous.get("files", [])
                if isinstance(entry, dict) and isinstance(entry.get("voice"), str)
            }
        except (OSError, ValueError):
            entries_by_voice = {}
    entries_by_voice.update({str(entry["voice"]): entry for entry in generated})
    ordered_entries = [entries_by_voice[voice] for voice in CODEX_V3_SUPPORTED_VOICES if voice in entries_by_voice]
    manifest = {
        "schemaVersion": 1,
        "generatedAt": started_at,
        "generator": "scripts/refresh_codex_voice_library.py",
        "codexVersion": version,
        "sampleText": DEFAULT_SAMPLE_TEXT,
        "files": ordered_entries,
    }
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"manifest: {manifest_path}")


def main() -> None:
    args = parse_args()
    try:
        asyncio.run(_run(args))
    except (PreviewError, OSError, subprocess.SubprocessError) as exc:
        raise SystemExit(f"voice preview refresh failed: {exc}") from exc


if __name__ == "__main__":
    main()
