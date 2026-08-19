#!/usr/bin/env python3
"""Run the stable local CLIProxyAPI + speech-to-speech + demo stack.

The CLIProxyAPI key is read from the 0600 file created by
``setup_cliproxyapi_local.py`` and is passed to the LLM client through the
process environment. It is never printed or placed in a command-line argument.
"""

from __future__ import annotations

import argparse
import hashlib
import ipaddress
import json
import os
import platform
import shlex
import shutil
import signal
import socket
import stat
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
STATE_DIR = ROOT / ".local" / "cliproxyapi"
CONFIG_PATH = STATE_DIR / "config.yaml"
DEMO_ENV_PATH = STATE_DIR / "demo.env"
PINNED_BINARY = STATE_DIR / "v7.2.104" / "cli-proxy-api"
PINNED_BINARY_SHA256 = "78ffbe83dd61ff7a9ed2fe1669b1ec46310abc20d238a9729f113dccf93fafc8"
DEFAULT_PROXY_URL = "http://127.0.0.1:8317"
PROXYLESS_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _read_env_file(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    for line_number, raw_line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line.removeprefix("export ").strip()
        if "=" not in line:
            raise RuntimeError(f"{path}:{line_number}: expected KEY=VALUE")
        key, raw_value = line.split("=", 1)
        key = key.strip()
        parsed = shlex.split(raw_value, posix=True)
        if len(parsed) != 1:
            raise RuntimeError(f"{path}:{line_number}: expected one shell value")
        values[key] = parsed[0]
    return values


def _is_loopback_url(url: str) -> bool:
    parts = urlsplit(url)
    if parts.scheme != "http" or not parts.hostname:
        return False
    if parts.hostname.lower() == "localhost":
        return True
    try:
        return ipaddress.ip_address(parts.hostname).is_loopback
    except ValueError:
        return False


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _require_private_path(path: Path, *, directory: bool = False) -> None:
    details = path.lstat()
    expected_kind = stat.S_ISDIR(details.st_mode) if directory else stat.S_ISREG(details.st_mode)
    if not expected_kind:
        raise SystemExit(f"Refusing unsafe local state path: {path}")
    if hasattr(os, "getuid") and details.st_uid != os.getuid():
        raise SystemExit(f"Refusing local state owned by another user: {path}")
    if details.st_mode & 0o077:
        raise SystemExit(f"Refusing group/world-accessible local credentials: {path}")


def _validate_local_installation() -> None:
    if platform.system() != "Darwin" or platform.machine() != "arm64":
        raise SystemExit(
            "This one-command runner currently supports Apple Silicon only. "
            "Use the manual platform-specific commands in demo/README.md."
        )
    _require_private_path(STATE_DIR, directory=True)
    _require_private_path(CONFIG_PATH)
    _require_private_path(DEMO_ENV_PATH)
    binary_details = PINNED_BINARY.lstat()
    if not stat.S_ISREG(binary_details.st_mode) or binary_details.st_mode & stat.S_IXUSR == 0:
        raise SystemExit(f"Pinned CLIProxyAPI binary is not a regular executable: {PINNED_BINARY}")
    if _sha256(PINNED_BINARY) != PINNED_BINARY_SHA256:
        raise SystemExit("Pinned CLIProxyAPI binary checksum mismatch. Remove the version directory and rerun setup.")


def _fetch_models(base_url: str, api_key: str) -> set[str] | None:
    request = urllib.request.Request(
        f"{base_url.rstrip('/')}/v1/models",
        headers={"Authorization": f"Bearer {api_key}"},
    )
    try:
        with PROXYLESS_OPENER.open(request, timeout=2.0) as response:
            payload = json.load(response)
    except (OSError, ValueError, urllib.error.URLError):
        return None
    return {
        item["id"] for item in payload.get("data", []) if isinstance(item, dict) and isinstance(item.get("id"), str)
    }


def _port_open(host: str, port: int) -> bool:
    try:
        with socket.create_connection((host, port), timeout=0.25):
            return True
    except OSError:
        return False


def _require_free_port(host: str, port: int, service: str) -> None:
    if _port_open(host, port):
        raise RuntimeError(f"{service} port {host}:{port} is already in use.")


def _wait_for_models(
    base_url: str,
    api_key: str,
    process: subprocess.Popen[bytes] | None,
    timeout: float = 20.0,
) -> set[str]:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if process is not None and process.poll() is not None:
            raise RuntimeError(f"CLIProxyAPI exited with status {process.returncode}.")
        models = _fetch_models(base_url, api_key)
        if models:
            return models
        time.sleep(0.25)
    raise RuntimeError("CLIProxyAPI did not become ready on its loopback port.")


def _wait_for_port(
    host: str,
    port: int,
    process: subprocess.Popen[bytes],
    timeout: float,
) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError(f"speech-to-speech exited with status {process.returncode}.")
        try:
            with socket.create_connection((host, port), timeout=0.5):
                return
        except OSError:
            time.sleep(0.5)
    raise RuntimeError(
        "speech-to-speech did not become ready in time. The first Qwen3-TTS model download can take several minutes."
    )


def _wait_for_demo(
    port: int,
    s2s_url: str,
    process: subprocess.Popen[bytes],
    timeout: float = 20.0,
) -> None:
    url = f"http://127.0.0.1:{port}/api/config"
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError(f"demo exited with status {process.returncode}.")
        try:
            with PROXYLESS_OPENER.open(url, timeout=1.0) as response:
                payload = json.load(response)
            if (
                payload.get("realtimeProvider") == "speech-to-speech"
                and payload.get("s2sUrl") == s2s_url
                and payload.get("realtimeReady") is True
            ):
                return
        except (OSError, ValueError, urllib.error.URLError):
            pass
        time.sleep(0.25)
    raise RuntimeError("The demo did not report the expected speech-to-speech configuration.")


def _stop(process: subprocess.Popen[bytes] | None) -> None:
    if process is None or process.poll() is not None:
        return
    process.terminate()
    try:
        process.wait(timeout=8)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait(timeout=3)


def _raise_keyboard_interrupt(_signum: int, _frame: object) -> None:
    raise KeyboardInterrupt


def _add_loopback_no_proxy(environment: dict[str, str]) -> None:
    required = ("127.0.0.1", "localhost", "::1")
    for name in ("NO_PROXY", "no_proxy"):
        entries = [part.strip() for part in environment.get(name, "").split(",") if part.strip()]
        seen = {entry.lower() for entry in entries}
        entries.extend(host for host in required if host.lower() not in seen)
        environment[name] = ",".join(entries)


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description=(
            "Run CLIProxyAPI as the text LLM behind the local speech-to-speech STT/TTS pipeline and browser demo."
        )
    )
    parser.add_argument(
        "--model",
        default=os.environ.get("CLIPROXY_S2S_MODEL", "gpt-5.4-mini"),
        help="A text model returned by CLIProxyAPI /v1/models.",
    )
    parser.add_argument("--s2s-port", type=int, default=8765)
    parser.add_argument("--demo-port", type=int, default=7860)
    parser.add_argument(
        "--startup-timeout",
        type=float,
        default=1800,
        help="Seconds to allow for first-run local speech model downloads.",
    )
    return parser


def main() -> int:
    args = _parser().parse_args()
    for required in (CONFIG_PATH, DEMO_ENV_PATH, PINNED_BINARY):
        if not required.exists():
            raise SystemExit(f"Missing {required}. Run `uv run python scripts/setup_cliproxyapi_local.py` first.")
    if shutil.which("uv") is None:
        raise SystemExit("The `uv` executable is required.")
    _validate_local_installation()

    local_env = _read_env_file(DEMO_ENV_PATH)
    api_key = local_env.get("CLIPROXYAPI_API_KEY", "").strip()
    base_url = local_env.get("CLIPROXYAPI_BASE_URL", DEFAULT_PROXY_URL).strip().rstrip("/")
    if not api_key:
        raise SystemExit(f"{DEMO_ENV_PATH} does not contain CLIPROXYAPI_API_KEY.")
    if not _is_loopback_url(base_url):
        raise SystemExit("This local runner accepts only a loopback HTTP CLIProxyAPI URL.")

    owned_proxy: subprocess.Popen[bytes] | None = None
    speech_process: subprocess.Popen[bytes] | None = None
    demo_process: subprocess.Popen[bytes] | None = None
    try:
        models = _fetch_models(base_url, api_key)
        if models is None:
            print("Starting pinned CLIProxyAPI on loopback…", flush=True)
            owned_proxy = subprocess.Popen(
                [str(PINNED_BINARY), "-config", str(CONFIG_PATH)],
                cwd=ROOT,
            )
        if not models:
            models = _wait_for_models(base_url, api_key, owned_proxy)
        if args.model not in models:
            available = ", ".join(sorted(models)) or "(none)"
            raise RuntimeError(
                f"Model {args.model!r} is unavailable. Models reported by CLIProxyAPI: {available}. "
                "If the list is empty, complete `-codex-login` first."
            )

        speech_env = os.environ.copy()
        _add_loopback_no_proxy(speech_env)
        for name in tuple(speech_env):
            if name.startswith("CLIPROXYAPI_"):
                speech_env.pop(name)
        speech_env.pop("REALTIME_PROVIDER", None)
        speech_env.pop("SPEECH_TO_SPEECH_URL", None)
        speech_env.pop("LOAD_BALANCER_URL", None)
        # OpenAI's compatible client reads this environment variable when the
        # explicit CLI argument is omitted. Keeping it out of argv avoids
        # leaking the local proxy key through process listings.
        speech_env["OPENAI_API_KEY"] = api_key

        speech_command = [
            "uv",
            "run",
            "speech-to-speech",
            "--mode",
            "realtime",
            "--ws_host",
            "127.0.0.1",
            "--ws_port",
            str(args.s2s_port),
            "--language",
            "auto",
            "--llm_backend",
            "responses-api",
            "--model_name",
            args.model,
            "--responses_api_base_url",
            f"{base_url}/v1",
            "--responses_api_stream",
            "--no_responses_api_disable_thinking",
            "--stream_batch_sentences",
            "1",
            "--tts",
            "qwen3",
            "--qwen3_tts_speaker",
            "Serena",
            "--qwen3_tts_language",
            "auto",
            "--enable_live_transcription",
        ]
        speech_command.extend(
            [
                "--device",
                "mps",
                "--stt",
                "mlx-audio-whisper",
                "--mlx_audio_whisper_model_name",
                "mlx-community/whisper-tiny",
                "--qwen3_tts_device",
                "mps",
                "--qwen3_tts_mlx_quantization",
                "6bit",
            ]
        )

        print(
            "Starting speech-to-speech with local STT/TTS and CLIProxyAPI Responses…",
            flush=True,
        )
        print(
            "First run downloads local speech models (about 2.8 GB on Apple Silicon).",
            flush=True,
        )
        _require_free_port("127.0.0.1", args.s2s_port, "speech-to-speech")
        speech_process = subprocess.Popen(speech_command, cwd=ROOT, env=speech_env)
        _wait_for_port("127.0.0.1", args.s2s_port, speech_process, args.startup_timeout)

        demo_env = os.environ.copy()
        _add_loopback_no_proxy(demo_env)
        demo_env.pop("OPENAI_API_KEY", None)
        for name in tuple(demo_env):
            if name.startswith("CLIPROXYAPI_"):
                demo_env.pop(name)
        demo_env["REALTIME_PROVIDER"] = "speech-to-speech"
        s2s_url = f"ws://127.0.0.1:{args.s2s_port}/v1/realtime"
        demo_env["SPEECH_TO_SPEECH_URL"] = s2s_url
        demo_env.pop("LOAD_BALANCER_URL", None)
        demo_command = [
            "uv",
            "run",
            "uvicorn",
            "--app-dir",
            "demo",
            "server:app",
            "--host",
            "127.0.0.1",
            "--port",
            str(args.demo_port),
        ]
        _require_free_port("127.0.0.1", args.demo_port, "demo")
        demo_process = subprocess.Popen(demo_command, cwd=ROOT, env=demo_env)
        _wait_for_demo(args.demo_port, s2s_url, demo_process)
        print(f"Ready: http://127.0.0.1:{args.demo_port}/", flush=True)
        print("Press Ctrl-C to stop the stack.", flush=True)

        while True:
            for name, process in (
                ("CLIProxyAPI", owned_proxy),
                ("speech-to-speech", speech_process),
                ("demo", demo_process),
            ):
                if process is not None and process.poll() is not None:
                    raise RuntimeError(f"{name} exited with status {process.returncode}.")
            time.sleep(0.5)
    except KeyboardInterrupt:
        print("\nStopping local stack…", flush=True)
        return 0
    except RuntimeError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1
    finally:
        # Only terminate processes this runner created. An already-running
        # CLIProxyAPI instance belongs to the operator and is left untouched.
        _stop(demo_process)
        _stop(speech_process)
        _stop(owned_proxy)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, _raise_keyboard_interrupt)
    raise SystemExit(main())
