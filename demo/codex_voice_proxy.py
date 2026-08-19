"""Local WebRTC bridge to Codex app-server's experimental Voice protocol."""

from __future__ import annotations

import asyncio
import json
import os
import secrets
import shutil
from pathlib import Path
from typing import Callable


class CodexVoiceError(RuntimeError):
    """The local app-server could not create or maintain a Voice session."""


class CodexVoiceBusy(CodexVoiceError):
    """The configured local concurrent-session limit has been reached."""


def resolve_codex_binary(explicit: str = "") -> str | None:
    """Resolve an executable Codex binary without invoking a shell."""
    candidates = [
        explicit.strip(),
        "/Applications/ChatGPT.app/Contents/Resources/codex",
        shutil.which("codex") or "",
    ]
    for candidate in candidates:
        if candidate and Path(candidate).is_file() and os.access(candidate, os.X_OK):
            return str(Path(candidate).resolve())
    return None


def _codex_environment() -> dict[str, str]:
    """Pass only the environment Codex needs, not unrelated app secrets."""
    allowed = (
        "PATH",
        "HOME",
        "USER",
        "LOGNAME",
        "TMPDIR",
        "LANG",
        "LC_ALL",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "CODEX_HOME",
    )
    env = {name: os.environ[name] for name in allowed if name in os.environ}
    env["RUST_LOG"] = "warn"
    return env


class _CodexAppServerSession:
    def __init__(
        self,
        binary: str,
        cwd: str,
        *,
        request_timeout: float = 25.0,
    ) -> None:
        self._binary = binary
        self._cwd = cwd
        self._request_timeout = request_timeout
        self._process: asyncio.subprocess.Process | None = None
        self._reader_task: asyncio.Task | None = None
        self._write_lock = asyncio.Lock()
        self._close_lock = asyncio.Lock()
        self._pending: dict[int, asyncio.Future] = {}
        self._next_id = 0
        self._thread_id = ""
        self._closed = asyncio.Event()
        self._remote_closed = asyncio.Event()
        self._sdp_answer: asyncio.Future | None = None

    async def start(self, offer_sdp: str, *, prompt: str, voice: str) -> str:
        if self._process is not None:
            raise CodexVoiceError("Codex Voice session was already started.")
        try:
            self._process = await asyncio.create_subprocess_exec(
                self._binary,
                "app-server",
                "--enable",
                "realtime_conversation",
                "--stdio",
                cwd=self._cwd,
                env=_codex_environment(),
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
            )
        except (OSError, ValueError) as exc:
            raise CodexVoiceError("Could not start the local Codex app-server.") from exc

        self._sdp_answer = asyncio.get_running_loop().create_future()
        self._reader_task = asyncio.create_task(self._read_messages())
        try:
            await self._request(
                "initialize",
                {
                    "clientInfo": {
                        "name": "speech_to_speech_local_voice",
                        "title": "Speech to Speech local voice",
                        "version": "0.0.0",
                    },
                    "capabilities": {"experimentalApi": True},
                },
            )
            await self._notify("initialized", {})
            started = await self._request(
                "thread/start",
                {
                    "cwd": self._cwd,
                    "ephemeral": True,
                    "approvalPolicy": "never",
                    "sandbox": "read-only",
                },
            )
            thread_id = started.get("thread", {}).get("id") if isinstance(started, dict) else None
            if not isinstance(thread_id, str) or not thread_id:
                raise CodexVoiceError("Codex app-server returned no thread id.")
            self._thread_id = thread_id
            await self._request(
                "thread/realtime/start",
                {
                    "threadId": thread_id,
                    "outputModality": "audio",
                    "version": "v3",
                    "voice": voice,
                    "includeStartupContext": False,
                    "clientManagedHandoffs": True,
                    "prompt": prompt,
                    "transport": {"type": "webrtc", "sdp": offer_sdp},
                },
            )
            answer = await asyncio.wait_for(self._sdp_answer, timeout=self._request_timeout)
            if not isinstance(answer, str) or not answer.lstrip().startswith("v=0"):
                raise CodexVoiceError("Codex app-server returned an invalid SDP answer.")
            return answer
        except asyncio.TimeoutError as exc:
            raise CodexVoiceError("Codex Voice handshake timed out.") from exc
        except (BrokenPipeError, ConnectionError) as exc:
            raise CodexVoiceError("Codex app-server closed during the Voice handshake.") from exc

    async def wait_remote_closed(self) -> None:
        await self._remote_closed.wait()

    async def close(self) -> None:
        async with self._close_lock:
            if self._closed.is_set():
                return
            process = self._process
            if process is not None and process.returncode is None and self._thread_id:
                try:
                    await asyncio.wait_for(
                        self._request(
                            "thread/realtime/stop",
                            {"threadId": self._thread_id},
                        ),
                        timeout=2.0,
                    )
                except (CodexVoiceError, asyncio.TimeoutError, BrokenPipeError, ConnectionError):
                    pass
            if process is not None and process.returncode is None:
                try:
                    process.terminate()
                except ProcessLookupError:
                    pass
                try:
                    await asyncio.wait_for(process.wait(), timeout=2.0)
                except asyncio.TimeoutError:
                    try:
                        process.kill()
                    except ProcessLookupError:
                        pass
                    await process.wait()
            reader = self._reader_task
            current = asyncio.current_task()
            if reader is not None and reader is not current and not reader.done():
                reader.cancel()
                await asyncio.gather(reader, return_exceptions=True)
            self._fail_pending(CodexVoiceError("Codex Voice session closed."))
            if self._sdp_answer is not None:
                if not self._sdp_answer.done():
                    self._sdp_answer.cancel()
                elif not self._sdp_answer.cancelled():
                    self._sdp_answer.exception()
            self._closed.set()
            self._remote_closed.set()

    async def _request(self, method: str, params: dict) -> dict:
        loop = asyncio.get_running_loop()
        self._next_id += 1
        request_id = self._next_id
        future = loop.create_future()
        self._pending[request_id] = future
        try:
            await self._write({"id": request_id, "method": method, "params": params})
            result = await asyncio.wait_for(future, timeout=self._request_timeout)
            return result if isinstance(result, dict) else {}
        except asyncio.TimeoutError as exc:
            raise CodexVoiceError(f"Codex app-server did not answer {method}.") from exc
        finally:
            self._pending.pop(request_id, None)

    async def _notify(self, method: str, params: dict) -> None:
        await self._write({"method": method, "params": params})

    async def _write(self, message: dict) -> None:
        process = self._process
        if process is None or process.stdin is None or process.returncode is not None:
            raise ConnectionError("Codex app-server is not running.")
        payload = json.dumps(message, ensure_ascii=False, separators=(",", ":")).encode() + b"\n"
        async with self._write_lock:
            process.stdin.write(payload)
            await process.stdin.drain()

    async def _read_messages(self) -> None:
        process = self._process
        if process is None or process.stdout is None:
            return
        try:
            while line := await process.stdout.readline():
                try:
                    message = json.loads(line)
                except (TypeError, ValueError):
                    continue
                if not isinstance(message, dict):
                    continue
                request_id = message.get("id")
                if "method" not in message and request_id in self._pending:
                    future = self._pending[request_id]
                    if not future.done():
                        if "error" in message:
                            future.set_exception(CodexVoiceError("Codex app-server rejected a Voice request."))
                        else:
                            future.set_result(message.get("result", {}))
                    continue
                method = message.get("method")
                params = message.get("params")
                if method == "thread/realtime/sdp" and isinstance(params, dict):
                    sdp = params.get("sdp")
                    if isinstance(sdp, str) and self._sdp_answer is not None and not self._sdp_answer.done():
                        self._sdp_answer.set_result(sdp)
                elif method == "thread/realtime/error":
                    error = CodexVoiceError("Codex Voice session failed.")
                    if self._sdp_answer is not None and not self._sdp_answer.done():
                        self._sdp_answer.set_exception(error)
                    self._remote_closed.set()
                elif method == "thread/realtime/closed":
                    self._remote_closed.set()
        finally:
            error = CodexVoiceError("Codex app-server stopped unexpectedly.")
            self._fail_pending(error)
            if self._sdp_answer is not None and not self._sdp_answer.done():
                self._sdp_answer.set_exception(error)
            self._remote_closed.set()

    def _fail_pending(self, error: Exception) -> None:
        for future in tuple(self._pending.values()):
            if not future.done():
                future.set_exception(error)


class CodexVoiceManager:
    """Own one isolated app-server process per local WebRTC call."""

    def __init__(
        self,
        binary: str | None,
        *,
        cwd: str,
        max_concurrent: int = 1,
        session_ttl: float = 3600.0,
        session_factory: Callable[..., _CodexAppServerSession] = _CodexAppServerSession,
    ) -> None:
        self.binary = binary
        self.cwd = cwd
        self.max_concurrent = max(1, max_concurrent)
        self.session_ttl = session_ttl
        self._session_factory = session_factory
        self._sessions: dict[str, _CodexAppServerSession] = {}
        self._lock = asyncio.Lock()

    @property
    def available(self) -> bool:
        return bool(self.binary and Path(self.cwd).is_dir())

    async def create_session(self, offer_sdp: str, *, prompt: str, voice: str) -> tuple[str, str]:
        if not self.available or self.binary is None:
            raise CodexVoiceError("Local Codex app-server is unavailable.")
        session_id = f"cvr_{secrets.token_urlsafe(24)}"
        session = self._session_factory(self.binary, self.cwd)
        async with self._lock:
            if len(self._sessions) >= self.max_concurrent:
                raise CodexVoiceBusy("A local Codex Voice call is already active.")
            self._sessions[session_id] = session
        try:
            answer = await session.start(offer_sdp, prompt=prompt, voice=voice)
        except Exception:
            async with self._lock:
                self._sessions.pop(session_id, None)
            await session.close()
            raise
        asyncio.create_task(self._reap_session(session_id, session))
        return session_id, answer

    async def stop_session(self, session_id: str) -> bool:
        async with self._lock:
            session = self._sessions.pop(session_id, None)
        if session is None:
            return False
        await session.close()
        return True

    async def close_all(self) -> None:
        async with self._lock:
            sessions = list(self._sessions.values())
            self._sessions.clear()
        if sessions:
            await asyncio.gather(*(session.close() for session in sessions), return_exceptions=True)

    async def _reap_session(self, session_id: str, session: _CodexAppServerSession) -> None:
        try:
            await asyncio.wait_for(session.wait_remote_closed(), timeout=self.session_ttl)
        except asyncio.TimeoutError:
            pass
        async with self._lock:
            current = self._sessions.get(session_id)
            if current is session:
                self._sessions.pop(session_id, None)
        await session.close()
