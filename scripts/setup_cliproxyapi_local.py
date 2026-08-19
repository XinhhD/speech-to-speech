#!/usr/bin/env python3
"""Install CLIProxyAPI and create a locked-down config plus matching demo env.

This intentionally does not perform Codex OAuth. It prints the exact login
command so the account owner can review and complete that interactive step.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import re
import secrets
import shlex
import stat
import tarfile
import tempfile
import urllib.error
import urllib.request
from pathlib import Path, PurePosixPath

ROOT = Path(__file__).resolve().parents[1]
STATE_DIR = ROOT / ".local" / "cliproxyapi"
CONFIG_PATH = STATE_DIR / "config.yaml"
DEMO_ENV_PATH = STATE_DIR / "demo.env"
AUTH_DIR = Path.home() / ".cli-proxy-api"
PINNED_BINARY = STATE_DIR / "v7.2.104" / "cli-proxy-api"
PINNED_RELEASE_URL = (
    "https://github.com/router-for-me/CLIProxyAPI/releases/download/v7.2.104/CLIProxyAPI_7.2.104_darwin_aarch64.tar.gz"
)
PINNED_ARCHIVE_SHA256 = "3d52c292af57ea7114bacf35fb1b76c9552448940d3e9f10d39c1ec57229c0e0"
PINNED_BINARY_SHA256 = "78ffbe83dd61ff7a9ed2fe1669b1ec46310abc20d238a9729f113dccf93fafc8"
PINNED_ARCHIVE_MAX_BYTES = 128 * 1024 * 1024
CONFIG_KEY_RE = re.compile(r"(?m)^(api-keys:\s*\n[ \t]*-\s*).+$")
DEMO_KEY_RE = re.compile(r"(?m)^CLIPROXYAPI_API_KEY=.*$")


def _require_supported_platform() -> None:
    system = platform.system()
    machine = platform.machine()
    if system != "Darwin" or machine.lower() != "arm64":
        raise RuntimeError(
            "Automatic CLIProxyAPI installation supports only Darwin arm64 "
            f"(detected {system or 'unknown'} {machine or 'unknown'})."
        )


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _ensure_private_directory(path: Path) -> None:
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    metadata = path.lstat()
    if stat.S_ISLNK(metadata.st_mode):
        raise RuntimeError(f"Refusing to use symlinked private directory: {path}")
    if not stat.S_ISDIR(metadata.st_mode):
        raise RuntimeError(f"Private path is not a directory: {path}")
    path.chmod(0o700)


def _fsync_directory(path: Path) -> None:
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _download_archive(destination: Path) -> None:
    request = urllib.request.Request(
        PINNED_RELEASE_URL,
        headers={"User-Agent": "speech-to-speech CLIProxyAPI installer"},
    )
    digest = hashlib.sha256()
    downloaded = 0
    try:
        with urllib.request.urlopen(request, timeout=30) as response, destination.open("wb") as stream:
            while chunk := response.read(1024 * 1024):
                downloaded += len(chunk)
                if downloaded > PINNED_ARCHIVE_MAX_BYTES:
                    raise RuntimeError("CLIProxyAPI release archive exceeds the installer size limit.")
                stream.write(chunk)
                digest.update(chunk)
            stream.flush()
            os.fsync(stream.fileno())
    except (OSError, urllib.error.URLError) as exc:
        raise RuntimeError("CLIProxyAPI release download failed.") from exc
    if digest.hexdigest() != PINNED_ARCHIVE_SHA256:
        raise RuntimeError("CLIProxyAPI release archive SHA256 verification failed.")


def _write_binary_from_archive(archive_path: Path, destination: Path) -> None:
    with tarfile.open(archive_path, mode="r:gz") as archive:
        members = archive.getmembers()
        for member in members:
            member_path = PurePosixPath(member.name)
            if member_path.is_absolute() or ".." in member_path.parts:
                raise RuntimeError("CLIProxyAPI release archive contains an unsafe path.")
            if member.issym() or member.islnk() or not (member.isdir() or member.isreg()):
                raise RuntimeError("CLIProxyAPI release archive contains an unsafe member type.")
        candidates = [
            member for member in members if member.isreg() and PurePosixPath(member.name).name == "cli-proxy-api"
        ]
        if len(candidates) != 1:
            raise RuntimeError("CLIProxyAPI release archive must contain exactly one regular cli-proxy-api binary.")
        source = archive.extractfile(candidates[0])
        if source is None:
            raise RuntimeError("Could not read cli-proxy-api from the release archive.")
        with source, destination.open("wb") as stream:
            while chunk := source.read(1024 * 1024):
                stream.write(chunk)
            stream.flush()
            os.fsync(stream.fileno())
    if _sha256_file(destination) != PINNED_BINARY_SHA256:
        raise RuntimeError("CLIProxyAPI binary SHA256 verification failed.")
    destination.chmod(0o700)


def _ensure_pinned_binary() -> Path:
    _require_supported_platform()
    _ensure_private_directory(PINNED_BINARY.parent)
    try:
        metadata = PINNED_BINARY.lstat()
        valid = stat.S_ISREG(metadata.st_mode) and _sha256_file(PINNED_BINARY) == PINNED_BINARY_SHA256
    except OSError:
        valid = False
    if valid:
        PINNED_BINARY.chmod(0o700)
        return PINNED_BINARY

    archive_path: Path | None = None
    staged_binary: Path | None = None
    try:
        archive_fd, archive_name = tempfile.mkstemp(
            prefix=".cli-proxy-api.archive.",
            suffix=".tmp",
            dir=PINNED_BINARY.parent,
        )
        archive_path = Path(archive_name)
        os.close(archive_fd)
        binary_fd, binary_name = tempfile.mkstemp(
            prefix=".cli-proxy-api.binary.",
            suffix=".tmp",
            dir=PINNED_BINARY.parent,
        )
        staged_binary = Path(binary_name)
        os.close(binary_fd)
        _download_archive(archive_path)
        _write_binary_from_archive(archive_path, staged_binary)
        os.replace(staged_binary, PINNED_BINARY)
        _fsync_directory(PINNED_BINARY.parent)
    finally:
        if archive_path is not None:
            archive_path.unlink(missing_ok=True)
        if staged_binary is not None:
            staged_binary.unlink(missing_ok=True)
    return PINNED_BINARY


def _write_secret(path: Path, content: str) -> None:
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    fd = os.open(path, flags, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
    except Exception:
        path.unlink(missing_ok=True)
        raise


def _stage_secret(path: Path, content: str) -> Path:
    fd, raw_path = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    staged = Path(raw_path)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
    except Exception:
        staged.unlink(missing_ok=True)
        raise
    return staged


def _rotate_key() -> int:
    missing = [path for path in (CONFIG_PATH, DEMO_ENV_PATH) if not path.is_file()]
    if missing:
        joined = ", ".join(str(path) for path in missing)
        raise SystemExit(f"Cannot rotate before local setup; missing: {joined}")

    api_key = secrets.token_urlsafe(32)
    config, config_count = CONFIG_KEY_RE.subn(
        rf"\g<1>{json.dumps(api_key)}",
        CONFIG_PATH.read_text(encoding="utf-8"),
        count=1,
    )
    demo_env, env_count = DEMO_KEY_RE.subn(
        f"CLIPROXYAPI_API_KEY={shlex.quote(api_key)}",
        DEMO_ENV_PATH.read_text(encoding="utf-8"),
        count=1,
    )
    if config_count != 1 or env_count != 1:
        raise SystemExit("Refusing to rotate: local files do not match the generated setup format.")

    staged_config = _stage_secret(CONFIG_PATH, config)
    staged_env = _stage_secret(DEMO_ENV_PATH, demo_env)
    try:
        os.replace(staged_config, CONFIG_PATH)
        os.replace(staged_env, DEMO_ENV_PATH)
        CONFIG_PATH.chmod(0o600)
        DEMO_ENV_PATH.chmod(0o600)
    finally:
        staged_config.unlink(missing_ok=True)
        staged_env.unlink(missing_ok=True)

    print(f"Rotated the local API key in {CONFIG_PATH} and {DEMO_ENV_PATH}.")
    print("Restart CLIProxyAPI, speech-to-speech, and the demo so every process uses the new key.")
    return 0


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Install pinned CLIProxyAPI and create or rotate its locked-down local configuration."
    )
    parser.add_argument(
        "--rotate-key",
        action="store_true",
        help="Replace the local proxy API key without changing Codex OAuth files.",
    )
    return parser


def main() -> int:
    args = _parser().parse_args()
    if args.rotate_key:
        return _rotate_key()

    try:
        _ensure_private_directory(STATE_DIR)
        _ensure_private_directory(AUTH_DIR)
    except RuntimeError as exc:
        raise SystemExit(str(exc)) from exc

    existing = [path for path in (CONFIG_PATH, DEMO_ENV_PATH) if path.exists()]
    if existing:
        joined = ", ".join(str(path) for path in existing)
        raise SystemExit(
            f"Refusing to overwrite existing local credentials: {joined}\n"
            "Move them aside explicitly if you want to rotate the local proxy key."
        )

    try:
        binary = _ensure_pinned_binary()
    except RuntimeError as exc:
        raise SystemExit(str(exc)) from exc

    api_key = secrets.token_urlsafe(32)
    config = f"""\
host: "127.0.0.1"
port: 8317
auth-dir: {json.dumps(str(AUTH_DIR))}

api-keys:
  - {json.dumps(api_key)}

remote-management:
  allow-remote: false
  secret-key: ""
  disable-control-panel: true

codex:
  live-media-relay:
    enabled: false
"""
    demo_env = "\n".join(
        [
            "CLIPROXYAPI_BASE_URL=http://127.0.0.1:8317",
            f"CLIPROXYAPI_API_KEY={shlex.quote(api_key)}",
            "CLIPROXYAPI_REALTIME_MODEL=gpt-live-1-codex",
            "CLIPROXYAPI_REALTIME_VOICE=marin",
            "",
        ]
    )
    created_secrets: list[Path] = []
    try:
        _write_secret(CONFIG_PATH, config)
        created_secrets.append(CONFIG_PATH)
        _write_secret(DEMO_ENV_PATH, demo_env)
        created_secrets.append(DEMO_ENV_PATH)
        _fsync_directory(STATE_DIR)
    except Exception:
        for created_secret in created_secrets:
            created_secret.unlink(missing_ok=True)
        _fsync_directory(STATE_DIR)
        raise

    print(f"Verified CLIProxyAPI v7.2.104 at {binary}")
    print(f"Created {CONFIG_PATH} (0600)")
    print(f"Created {DEMO_ENV_PATH} (0600)")
    print()
    print("Next, complete Codex OAuth:")
    print(f"  {shlex.quote(str(binary))} -config {shlex.quote(str(CONFIG_PATH))} -codex-login")
    print()
    print("After OAuth, start the recommended stable stack:")
    print("  uv run python scripts/run_cliproxyapi_s2s_local.py")
    print()
    print(
        "The runner starts CLIProxyAPI, local STT/TTS, and the demo. "
        "See demo/README.md for the experimental native Codex Live path."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
