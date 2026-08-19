"""
Tiny server for the speech-to-speech demo.

The demo used to ship as a `sdk: static` Space, but the web-search tool needs a
search key the browser must NOT see. A static Space has no runtime process, so it
can't hold a secret the front-end uses. This server fixes that: it serves the
unchanged front-end AND exposes a same-origin `/api/search` proxy that holds the
Serper key server-side (see docs/adr/0001).

Everything lives in one container; the speech-to-speech backend stays a separate,
load-balanced service the browser talks to over WebSocket as before. The load
balancer's address is a secret too (like the Serper key): the browser never sees
it. `/api/session` proxies the session handshake server-side so only the
per-session compute URL the LB hands back (which the browser must dial) is exposed.

On the deployed Space the server also meters conversation time by HF login tier
(anonymous / signed-in / PRO) — see `limiter.py` and `auth.py`. The original
load-balancer path enables that only when both `LOAD_BALANCER_URL` and `SPACE_ID`
are set. Managed OpenAI mode always enables the limiter because each successful
handshake can spend provider credit.

`SPEECH_TO_SPEECH_URL` overrides everything: when set, the LB logic above is
disabled entirely (no session proxy, no queue, no metering, no sign-in) and the
browser connects directly to that URL, shown read-only in Settings.

Endpoints:
  GET  /api/config           -> browser-safe connection/provider capabilities
  GET  /api/me               -> login + tier + remaining budget when metered
  POST /api/search           -> { results, answer }  Google via Serper.dev
  POST /api/calls            -> bounded WebRTC handshake to the configured provider
  POST /api/session          -> proxies <LB>/session: a grant, or a queue ticket
  GET  /api/queue/{id}       -> proxies <LB>/queue/{id}: position, or a grant on claim
  DELETE /api/queue/{id}     -> leave the queue (explicit "Leave queue" button)
  POST /api/queue/end        -> leave the queue (sendBeacon on teardown)
  POST /api/session/heartbeat-> extend the reservation; { expired }
  POST /api/session/end      -> reconcile + refund (sendBeacon on teardown)
  /*                         -> static files (index.html, main.js, ...)

When every compute slot is busy the load balancer hands back a queue ticket
instead of a grant; the browser polls /api/queue/{id} until it reaches the front
and a slot frees. Waiting reserves nothing — the daily budget is only reserved at
the moment a slot is actually claimed (a grant), never while queued.
"""

import asyncio
import ipaddress
import json
import logging
import os
import re
import secrets
import uuid
from urllib.parse import urlsplit, urlunsplit

import auth
import httpx
import limiter
from codex_voice_proxy import CodexVoiceBusy, CodexVoiceError, CodexVoiceManager, resolve_codex_binary
from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from voice_library import (
    CODEX_COMPANION_DEFAULT_VOICE,
    CODEX_V3_SUPPORTED_VOICES,
    codex_companion_voice_options,
)

logger = logging.getLogger("s2s.search")


def _env_flag(name: str, default: bool = False) -> bool:
    raw = os.environ.get(name)
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def _is_loopback_host(hostname: str) -> bool:
    if hostname.lower() == "localhost":
        return True
    try:
        return ipaddress.ip_address(hostname).is_loopback
    except ValueError:
        return False


def _cliproxyapi_calls_url(base_url: str, *, allow_insecure_http: bool = False) -> str:
    """Return the fixed CLIProxyAPI Codex Live endpoint.

    The value is deployment-owned and never accepted from a browser. Plain HTTP
    is restricted to loopback unless the operator explicitly opts in, because
    every request carries the local proxy API key.
    """
    raw = base_url.strip().rstrip("/")
    parts = urlsplit(raw)
    if parts.scheme not in {"http", "https"} or not parts.hostname:
        raise ValueError("CLIPROXYAPI_BASE_URL must be an http(s) URL with a host.")
    if parts.username or parts.password or parts.query or parts.fragment:
        raise ValueError("CLIPROXYAPI_BASE_URL cannot contain credentials, a query, or a fragment.")
    if parts.scheme == "http" and not _is_loopback_host(parts.hostname) and not allow_insecure_http:
        raise ValueError(
            "Remote CLIProxyAPI requires HTTPS; set CLIPROXYAPI_ALLOW_INSECURE_HTTP=1 "
            "only for a trusted private network."
        )

    path = parts.path.rstrip("/")
    if path.endswith("/v1/realtime/calls"):
        calls_path = path
    elif path.endswith("/v1"):
        calls_path = f"{path}/realtime/calls"
    else:
        calls_path = f"{path}/v1/realtime/calls"
    return urlunsplit((parts.scheme, parts.netloc, calls_path, "", ""))


SERPER_KEY = os.environ.get("SERPER_API_KEY", "").strip()
REALTIME_PROVIDER = os.environ.get("REALTIME_PROVIDER", "speech-to-speech").strip().lower()
if REALTIME_PROVIDER not in {"speech-to-speech", "openai", "cliproxyapi", "codex-app-server"}:
    raise RuntimeError("REALTIME_PROVIDER must be 'speech-to-speech', 'openai', 'cliproxyapi', or 'codex-app-server'.")

OPENAI_API_KEY = os.environ.get("OPENAI_API_KEY", "").strip()
OPENAI_REALTIME_MODEL = os.environ.get("OPENAI_REALTIME_MODEL", "gpt-realtime-2.1").strip() or "gpt-realtime-2.1"
OPENAI_REALTIME_VOICE = os.environ.get("OPENAI_REALTIME_VOICE", "marin").strip() or "marin"
OPENAI_REALTIME_INSTRUCTIONS = os.environ.get(
    "OPENAI_REALTIME_INSTRUCTIONS",
    (
        "You are a warm virtual companion. Speak naturally and concisely, "
        "follow the user's language, and never claim to be a human."
    ),
).strip()
OPENAI_TRANSCRIPTION_MODEL = os.environ.get("OPENAI_TRANSCRIPTION_MODEL", "gpt-4o-mini-transcribe").strip()
OPENAI_ALLOW_ANONYMOUS = _env_flag("OPENAI_ALLOW_ANONYMOUS", False)
OPENAI_CALLS_PER_MINUTE = int(os.environ.get("OPENAI_CALLS_PER_MINUTE", "6"))
OPENAI_MAX_CONCURRENT = int(os.environ.get("OPENAI_MAX_CONCURRENT", "1"))
CLIPROXYAPI_BASE_URL = os.environ.get("CLIPROXYAPI_BASE_URL", "http://127.0.0.1:8317").strip()
CLIPROXYAPI_API_KEY = os.environ.get("CLIPROXYAPI_API_KEY", "").strip()
CLIPROXYAPI_REALTIME_MODEL = (
    os.environ.get("CLIPROXYAPI_REALTIME_MODEL", "gpt-live-1-codex").strip() or "gpt-live-1-codex"
)
CLIPROXYAPI_REALTIME_VOICE = os.environ.get("CLIPROXYAPI_REALTIME_VOICE", "marin").strip() or "marin"
CLIPROXYAPI_OPENAI_ALPHA = os.environ.get("CLIPROXYAPI_OPENAI_ALPHA", "quicksilver=v2").strip() or "quicksilver=v2"
CLIPROXYAPI_ENABLE_EXPERIMENTAL_LIVE = _env_flag("CLIPROXYAPI_ENABLE_EXPERIMENTAL_LIVE", False)
if REALTIME_PROVIDER == "cliproxyapi":
    try:
        CLIPROXYAPI_REALTIME_CALLS_URL = _cliproxyapi_calls_url(
            CLIPROXYAPI_BASE_URL,
            allow_insecure_http=_env_flag(
                "CLIPROXYAPI_ALLOW_INSECURE_HTTP",
                False,
            ),
        )
    except ValueError as exc:
        raise RuntimeError(str(exc)) from exc
else:
    CLIPROXYAPI_REALTIME_CALLS_URL = ""
CODEX_APP_SERVER_BIN = resolve_codex_binary(os.environ.get("CODEX_APP_SERVER_BIN", ""))
CODEX_APP_SERVER_CWD = os.environ.get("CODEX_APP_SERVER_CWD", "/tmp").strip() or "/tmp"
CODEX_APP_SERVER_VOICE = (
    os.environ.get("CODEX_APP_SERVER_VOICE", CODEX_COMPANION_DEFAULT_VOICE).strip() or CODEX_COMPANION_DEFAULT_VOICE
)
CODEX_APP_SERVER_INSTRUCTIONS = os.environ.get(
    "CODEX_APP_SERVER_INSTRUCTIONS",
    (
        "You are a warm virtual companion. Speak naturally and concisely, "
        "follow the user's language, and never claim to be a human."
    ),
).strip()
CODEX_APP_SERVER_MAX_CONCURRENT = int(os.environ.get("CODEX_APP_SERVER_MAX_CONCURRENT", "1"))
CODEX_APP_SERVER_ALLOW_REMOTE = _env_flag("CODEX_APP_SERVER_ALLOW_REMOTE", False)
CODEX_APP_SERVER_MODEL = "gpt-live-1-boulder-alpha"
if CODEX_APP_SERVER_VOICE not in CODEX_V3_SUPPORTED_VOICES:
    raise RuntimeError("CODEX_APP_SERVER_VOICE must be one of the Codex Voice v3 voices.")
CODEX_APP_SERVER_VOICE_OPTIONS = codex_companion_voice_options(CODEX_APP_SERVER_VOICE)
CODEX_VOICE_MANAGER = CodexVoiceManager(
    CODEX_APP_SERVER_BIN,
    cwd=CODEX_APP_SERVER_CWD,
    max_concurrent=CODEX_APP_SERVER_MAX_CONCURRENT,
)
USAGE_HASH_SECRET_CONFIGURED = bool(os.environ.get("USAGE_HASH_SECRET", "").strip())
USAGE_STORAGE_CONFIGURED = bool(os.environ.get("USAGE_DB_PATH", "").strip()) or (
    os.path.isdir("/data") and os.access("/data", os.W_OK)
)
OPENAI_REALTIME_CALLS_URL = "https://api.openai.com/v1/realtime/calls"
OPENAI_BUILTIN_VOICES = (
    "marin",
    "cedar",
    "coral",
    "shimmer",
    "alloy",
    "ash",
    "ballad",
    "echo",
    "sage",
    "verse",
)
OPENAI_CUSTOM_VOICE_ID_RE = re.compile(r"voice_[A-Za-z0-9_-]{4,160}")


def _openai_voice_payload(voice: str) -> str | dict[str, str]:
    """Return the Realtime API shape for a built-in or custom voice."""
    if voice in OPENAI_BUILTIN_VOICES:
        return voice
    if OPENAI_CUSTOM_VOICE_ID_RE.fullmatch(voice):
        return {"id": voice}
    raise ValueError("OPENAI_REALTIME_VOICE must be a built-in voice or a voice_... custom ID.")


try:
    _openai_voice_payload(OPENAI_REALTIME_VOICE)
    _openai_voice_payload(CLIPROXYAPI_REALTIME_VOICE)
except ValueError as exc:
    raise RuntimeError(str(exc)) from exc

OPENAI_VOICE_OPTIONS = [{"value": voice, "label": voice.capitalize()} for voice in OPENAI_BUILTIN_VOICES]
if OPENAI_REALTIME_VOICE not in OPENAI_BUILTIN_VOICES:
    OPENAI_VOICE_OPTIONS.insert(0, {"value": OPENAI_REALTIME_VOICE, "label": "Custom voice"})
CLIPROXYAPI_VOICE_OPTIONS = [{"value": voice, "label": voice.capitalize()} for voice in OPENAI_BUILTIN_VOICES]
if CLIPROXYAPI_REALTIME_VOICE not in OPENAI_BUILTIN_VOICES:
    CLIPROXYAPI_VOICE_OPTIONS.insert(
        0,
        {"value": CLIPROXYAPI_REALTIME_VOICE, "label": "Custom voice"},
    )
MAX_SDP_BYTES = 256 * 1024
MAX_CODEX_CALL_REQUEST_BYTES = MAX_SDP_BYTES + 32 * 1024
MAX_CODEX_INSTRUCTIONS_CHARS = 16 * 1024
OPENAI_CALL_ID_RE = re.compile(r"rtc_[A-Za-z0-9_-]{8,160}")
REALTIME_ALLOWED_ORIGINS = {
    origin.strip().rstrip("/") for origin in os.environ.get("REALTIME_ALLOWED_ORIGINS", "").split(",") if origin.strip()
}

# Speech-to-speech load balancer URL. When set, the browser POSTs /api/session
# (which proxies <lb>/session here, server-side) and connects to the URL the LB
# returns (the original flow). The LB address itself is never sent to the browser.
# When empty, the user may instead set a direct s2s server URL in Settings and the
# browser connects to it straight (no load balancer).
LOAD_BALANCER_URL = os.environ.get("LOAD_BALANCER_URL", "").strip()
# Direct s2s server URL pinned by the deploy. Takes priority over the load
# balancer: when set, ALL LB logic is disabled (no /api/session proxy, no queue,
# no limiter, no sign-in) and the browser connects to this URL directly. Unlike
# the LB address it is NOT a secret — /api/config sends it to the client, which
# shows it read-only in Settings.
SPEECH_TO_SPEECH_URL = os.environ.get("SPEECH_TO_SPEECH_URL", "").strip()
if REALTIME_PROVIDER in {"openai", "cliproxyapi", "codex-app-server"} and (SPEECH_TO_SPEECH_URL or LOAD_BALANCER_URL):
    raise RuntimeError("Managed Realtime mode cannot be combined with SPEECH_TO_SPEECH_URL or LOAD_BALANCER_URL.")
if SPEECH_TO_SPEECH_URL:
    LOAD_BALANCER_URL = ""
# HF injects SPACE_ID ("owner/space") into every Space runtime; it's absent
# locally and on a plain `docker run`. The legacy LB path is metered only on a
# deployed Space. Managed OpenAI is always metered because it spends provider
# credit; local anonymous access still has to be explicitly enabled.
SPACE_ID = os.environ.get("SPACE_ID", "").strip()
LIMITER_ENABLED = (bool(LOAD_BALANCER_URL) and bool(SPACE_ID)) or REALTIME_PROVIDER == "openai"


def _parse_ice_servers(raw: str) -> list:
    """ICE servers for the browser's RTCPeerConnection, from RTC_ICE_SERVERS.

    Accepts a JSON list of RTCIceServer dicts (same format as the s2s
    server's SPEECH_TO_SPEECH_ICE_SERVERS, e.g.
    ``[{"urls": "turn:t.example.com", "username": "u", "credential": "c"}]``),
    a single such dict, or a plain comma-separated list of STUN/TURN URLs.
    Empty when unset — host candidates only, which is fine for local use."""
    raw = raw.strip()
    if not raw:
        return []
    try:
        data = json.loads(raw)
        if isinstance(data, list):
            return data
        if isinstance(data, dict):
            return [data]
    except ValueError:
        pass
    return [{"urls": u.strip()} for u in raw.split(",") if u.strip()]


RTC_ICE_SERVERS = _parse_ice_servers(os.environ.get("RTC_ICE_SERVERS", ""))


def _webrtc_calls_url(s2s_url: str) -> str:
    """Derive the WebRTC handshake URL from the pinned realtime URL.

    ``ws://host:port/v1/realtime`` -> ``http://host:port/v1/realtime/calls``
    (ws->http, wss->https; a bare host gets the default /v1/realtime path,
    mirroring the client's buildDirectWsUrl normalisation)."""
    s = s2s_url.strip()
    if not s.startswith(("ws://", "wss://", "http://", "https://")):
        s = "http://" + s
    parts = urlsplit(s)
    scheme = {"ws": "http", "wss": "https"}.get(parts.scheme, parts.scheme)
    path = parts.path if parts.path not in ("", "/") else "/v1/realtime"
    return urlunsplit((scheme, parts.netloc, path.rstrip("/") + "/calls", parts.query, ""))


SERPER_URL = "https://google.serper.dev/search"
# Cap results so the tool output stays small enough to feed back to the model.
MAX_RESULTS = 5
HERE = os.path.dirname(os.path.abspath(__file__))

app = FastAPI(title="s2s-demo")

# Wire HF OAuth before the app serves (no-op unless the OAuth env is present).
# Sign-in only matters when we're metering (prod Space), so gate it on that.
AUTH_ENABLED = LIMITER_ENABLED and auth.attach(app)


@app.on_event("startup")
async def _startup():
    """Stand up the usage DB and periodic sweeper whenever metering is active."""
    if not LIMITER_ENABLED:
        return
    limiter.init()
    asyncio.create_task(_sweeper())


@app.on_event("shutdown")
async def _shutdown():
    await CODEX_VOICE_MANAGER.close_all()


async def _sweeper():
    while True:
        await asyncio.sleep(limiter.REAP_AFTER_SEC)
        try:
            await _sweep_once()
        except Exception as exc:  # pragma: no cover - defensive
            logger.warning("usage sweep failed: %r", exc)


async def _sweep_once() -> None:
    provider_calls = await asyncio.to_thread(limiter.sweep)
    if provider_calls:
        await asyncio.gather(*(_hangup_openai_call(call_id) for call_id in provider_calls))


class SearchRequest(BaseModel):
    query: str
    # Optional user-supplied key (fallback when the deploy has no server key).
    # Used for this request only; never stored.
    key: str | None = None


@app.get("/api/config")
def config():
    """Client bootstrap: whether web search is available, whether the deploy runs
    behind a load balancer (so the browser uses the /api/session proxy + limiter),
    whether HF sign-in is available, and whether the user may instead set a direct
    s2s server URL. The LB address itself is intentionally NOT included."""
    openai_mode = REALTIME_PROVIDER == "openai"
    cliproxyapi_mode = REALTIME_PROVIDER == "cliproxyapi"
    codex_app_server_mode = REALTIME_PROVIDER == "codex-app-server"
    managed_mode = openai_mode or cliproxyapi_mode or codex_app_server_mode
    durable_guard_ready = USAGE_HASH_SECRET_CONFIGURED and USAGE_STORAGE_CONFIGURED
    openai_access_ready = OPENAI_ALLOW_ANONYMOUS or (AUTH_ENABLED and durable_guard_ready)
    openai_ready = openai_mode and bool(OPENAI_API_KEY) and openai_access_ready
    cliproxyapi_ready = cliproxyapi_mode and bool(CLIPROXYAPI_API_KEY) and CLIPROXYAPI_ENABLE_EXPERIMENTAL_LIVE
    codex_app_server_ready = codex_app_server_mode and CODEX_VOICE_MANAGER.available
    if codex_app_server_mode:
        realtime_status = "ready" if codex_app_server_ready else "missing_codex_app_server"
    elif cliproxyapi_mode:
        if not CLIPROXYAPI_API_KEY:
            realtime_status = "missing_cliproxyapi_key"
        elif not CLIPROXYAPI_ENABLE_EXPERIMENTAL_LIVE:
            realtime_status = "experimental_live_disabled"
        else:
            realtime_status = "ready"
    elif not openai_mode:
        realtime_status = "ready"
    elif not OPENAI_API_KEY:
        realtime_status = "missing_api_key"
    elif not openai_access_ready:
        realtime_status = "auth_unavailable" if not AUTH_ENABLED else "usage_guard_unavailable"
    else:
        realtime_status = "ready"

    if openai_mode:
        realtime_ready = openai_ready
        realtime_model = OPENAI_REALTIME_MODEL
        default_voice = OPENAI_REALTIME_VOICE
        voice_options = OPENAI_VOICE_OPTIONS
    elif cliproxyapi_mode:
        realtime_ready = cliproxyapi_ready
        realtime_model = CLIPROXYAPI_REALTIME_MODEL
        default_voice = CLIPROXYAPI_REALTIME_VOICE
        voice_options = CLIPROXYAPI_VOICE_OPTIONS
    elif codex_app_server_mode:
        realtime_ready = codex_app_server_ready
        realtime_model = CODEX_APP_SERVER_MODEL
        default_voice = CODEX_APP_SERVER_VOICE
        voice_options = CODEX_APP_SERVER_VOICE_OPTIONS
    else:
        realtime_ready = True
        realtime_model = ""
        default_voice = ""
        voice_options = []

    return {
        "search": bool(SERPER_KEY),
        "lb": bool(LOAD_BALANCER_URL) if not managed_mode else False,
        "allowDirect": (not LOAD_BALANCER_URL) if not managed_mode else False,
        # Deploy-pinned direct s2s URL (empty when unset). Not a secret: the
        # browser dials it itself, and Settings shows it locked.
        "s2sUrl": SPEECH_TO_SPEECH_URL if not managed_mode else "",
        # WebRTC transport availability: the /api/calls proxy only forwards to
        # the env-pinned URL (never a client-supplied one), so the toggle is
        # offered exactly when that URL exists.
        "rtc": realtime_ready if managed_mode else bool(SPEECH_TO_SPEECH_URL),
        "iceServers": RTC_ICE_SERVERS,
        "auth": AUTH_ENABLED,
        "realtimeProvider": REALTIME_PROVIDER,
        "realtimeReady": realtime_ready,
        "realtimeStatus": realtime_status,
        "realtimeModel": realtime_model,
        "defaultVoice": default_voice,
        "voiceOptions": voice_options,
        "realtimeProtocol": "frameless-v3" if codex_app_server_mode else "openai-realtime",
    }


@app.get("/api/me")
async def me(request: Request):
    """Login state, tier, and remaining daily budget. Only meaningful when metered;
    sets the anonymous tracking cookie when first seen."""
    if not LIMITER_ENABLED:
        return {"enabled": False}
    view = auth.user_view(request)
    tier, keys, set_cookie = auth.resolve_identity(request)
    usage_provider = "openai" if REALTIME_PROVIDER == "openai" else ""
    budget = limiter.budget_for_provider(tier, usage_provider)
    rem = None if budget is None else await asyncio.to_thread(limiter.remaining, keys, tier, usage_provider)
    out = {
        "enabled": True,
        "auth": AUTH_ENABLED,
        "realtimeProvider": REALTIME_PROVIDER,
        **view,
        "remainingSec": rem,
        "limitSec": budget,
        "loginUrl": auth.OAUTH_LOGIN_PATH if AUTH_ENABLED else None,
        "logoutUrl": auth.OAUTH_LOGOUT_PATH if AUTH_ENABLED else None,
    }
    resp = JSONResponse(out)
    if set_cookie:
        auth.set_anon_cookie(resp, set_cookie)
    return resp


@app.post("/api/search")
async def search(req: SearchRequest):
    """Proxy a Google search via Serper.dev. The key stays on the server unless
    the user brought their own (then theirs is used for this request only)."""
    query = (req.query or "").strip()
    if not query:
        raise HTTPException(status_code=400, detail="Empty query.")

    key = (req.key or "").strip() or SERPER_KEY
    if not key:
        # No server key and the user didn't supply one — search is unavailable.
        raise HTTPException(status_code=503, detail="Search is not configured.")

    headers = {"X-API-KEY": key, "Content-Type": "application/json"}
    payload = {"q": query, "num": MAX_RESULTS}
    try:
        async with httpx.AsyncClient(timeout=12.0) as http:
            resp = await http.post(SERPER_URL, headers=headers, json=payload)
    except httpx.RequestError as exc:
        logger.warning("Serper unreachable: %r", exc)
        raise HTTPException(status_code=502, detail="Search provider unreachable.")

    if resp.status_code != 200:
        # Serper's error body carries the real reason (e.g. "Not enough
        # credits") and contains no key, so it's safe to log and relay.
        body = resp.text[:300]
        logger.warning("Serper error %s: %s", resp.status_code, body)
        msg = None
        try:
            msg = resp.json().get("message")
        except Exception:
            pass
        detail = f"Search provider error ({resp.status_code})"
        if msg:
            detail += f": {msg}"
        raise HTTPException(status_code=502, detail=detail)

    data = resp.json()
    results = []
    for item in (data.get("organic") or [])[:MAX_RESULTS]:
        results.append(
            {
                "title": item.get("title", ""),
                "snippet": item.get("snippet", ""),
                "url": item.get("link", ""),
            }
        )

    # A direct answer when Google has one — saves the model a hop.
    box = data.get("answerBox") or {}
    answer = box.get("answer") or box.get("snippet") or None
    if not answer:
        kg = data.get("knowledgeGraph") or {}
        answer = kg.get("description") or None

    return JSONResponse({"query": query, "answer": answer, "results": results})


@app.post("/api/calls")
async def calls(request: Request):
    """Proxy a bounded WebRTC SDP handshake to the configured provider.

    In managed modes the provider credential, model configuration, URL, and
    provider call id remain server-side. Native OpenAI additionally returns an
    opaque application session id used for owned heartbeats/end.

    In self-hosted mode this retains the original pinned-URL proxy. No branch
    ever honours a client-supplied upstream URL, so this cannot become an SSRF
    relay."""
    if not _origin_allowed(request):
        raise HTTPException(status_code=403, detail="Origin is not allowed.")
    if REALTIME_PROVIDER == "codex-app-server":
        return await _codex_app_server_calls(request)

    _require_sdp_request(request)
    offer = await _read_bounded_body(request, MAX_SDP_BYTES)
    if not offer:
        raise HTTPException(status_code=400, detail="Empty SDP offer.")

    if REALTIME_PROVIDER == "openai":
        return await _openai_calls(request, offer)
    if REALTIME_PROVIDER == "cliproxyapi":
        return await _cliproxyapi_calls(offer)

    if not SPEECH_TO_SPEECH_URL:
        raise HTTPException(status_code=404, detail="Not found.")
    url = _webrtc_calls_url(SPEECH_TO_SPEECH_URL)
    try:
        # Generous timeout: the s2s server waits for its own ICE gathering
        # (up to ~5 s) before returning the answer.
        async with httpx.AsyncClient(timeout=15.0) as http:
            resp = await http.post(url, headers={"Content-Type": "application/sdp"}, content=offer)
    except httpx.RequestError as exc:
        logger.warning("s2s calls endpoint unreachable: %r", exc)
        raise HTTPException(status_code=502, detail="Speech service unreachable.")

    # Relay the answer (or the error body) as-is; keep the Location header the
    # s2s server sets on success (the call id, per the OpenAI GA contract).
    headers = {}
    if "location" in resp.headers:
        headers["Location"] = resp.headers["location"]
    return Response(
        content=resp.content,
        status_code=resp.status_code,
        media_type=resp.headers.get("content-type", "application/sdp"),
        headers=headers,
    )


def _require_sdp_request(request: Request) -> None:
    media_type = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
    if media_type != "application/sdp":
        raise HTTPException(status_code=415, detail="Expected application/sdp.")


async def _read_bounded_body(
    request: Request,
    limit: int,
    *,
    too_large_detail: str = "SDP offer is too large.",
) -> bytes:
    declared = request.headers.get("content-length", "")
    if declared.isdigit() and int(declared) > limit:
        raise HTTPException(status_code=413, detail=too_large_detail)
    chunks = []
    size = 0
    async for chunk in request.stream():
        size += len(chunk)
        if size > limit:
            raise HTTPException(status_code=413, detail=too_large_detail)
        chunks.append(chunk)
    return b"".join(chunks)


async def _codex_app_server_calls(request: Request) -> Response:
    """Create a local Codex Voice v3 call without exposing account material."""
    if not CODEX_VOICE_MANAGER.available:
        raise HTTPException(status_code=503, detail="Local Codex app-server is not available.")
    client_host = request.client.host if request.client is not None else ""
    if not CODEX_APP_SERVER_ALLOW_REMOTE and not _is_loopback_host(client_host):
        raise HTTPException(status_code=403, detail="Local Codex Voice only accepts loopback clients.")
    media_type = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
    if media_type != "application/json":
        raise HTTPException(status_code=415, detail="Expected application/json.")
    body = await _read_bounded_body(
        request,
        MAX_CODEX_CALL_REQUEST_BYTES,
        too_large_detail="Codex Voice handshake is too large.",
    )
    try:
        payload = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise HTTPException(status_code=400, detail="Invalid Codex Voice handshake JSON.")
    if not isinstance(payload, dict):
        raise HTTPException(status_code=400, detail="Invalid Codex Voice handshake JSON.")

    offer = payload.get("sdp")
    if not isinstance(offer, str) or not offer.strip():
        raise HTTPException(status_code=400, detail="Missing SDP offer.")
    if len(offer.encode("utf-8")) > MAX_SDP_BYTES:
        raise HTTPException(status_code=413, detail="SDP offer is too large.")
    voice = payload.get("voice", CODEX_APP_SERVER_VOICE)
    if not isinstance(voice, str) or voice not in CODEX_V3_SUPPORTED_VOICES:
        raise HTTPException(status_code=400, detail="Unsupported Codex Voice.")
    instructions = payload.get("instructions", CODEX_APP_SERVER_INSTRUCTIONS)
    if not isinstance(instructions, str):
        raise HTTPException(status_code=400, detail="Instructions must be text.")
    instructions = instructions.strip() or CODEX_APP_SERVER_INSTRUCTIONS
    if len(instructions) > MAX_CODEX_INSTRUCTIONS_CHARS:
        raise HTTPException(status_code=413, detail="Instructions are too large.")

    try:
        session_id, answer = await CODEX_VOICE_MANAGER.create_session(
            offer,
            prompt=instructions,
            voice=voice,
        )
    except CodexVoiceBusy:
        raise HTTPException(status_code=409, detail="A local Codex Voice call is already active.")
    except CodexVoiceError as exc:
        logger.warning("local Codex Voice handshake failed: %s", type(exc).__name__)
        raise HTTPException(status_code=502, detail="Local Codex Voice handshake failed.")

    return Response(
        content=answer,
        status_code=200,
        media_type="application/sdp",
        headers={
            "Cache-Control": "no-store",
            "X-Realtime-Session": session_id,
            "X-Realtime-Tier": "local",
            "X-Realtime-Limited": "false",
            "X-Realtime-Heartbeat-Required": "false",
        },
    )


def _origin_allowed(request: Request) -> bool:
    origin = request.headers.get("origin", "").rstrip("/")
    if not origin:
        return True
    if origin in REALTIME_ALLOWED_ORIGINS:
        return True
    return origin == f"{request.url.scheme}://{request.url.netloc}".rstrip("/")


def _extract_openai_call_id(location: str) -> str | None:
    if not location:
        return None
    parts = urlsplit(location)
    if parts.scheme or parts.netloc or parts.query or parts.fragment:
        return None
    prefix = "/v1/realtime/calls/"
    if not parts.path.startswith(prefix):
        return None
    call_id = parts.path[len(prefix) :]
    return call_id if OPENAI_CALL_ID_RE.fullmatch(call_id) else None


def _openai_session_config() -> dict:
    audio = {"output": {"voice": _openai_voice_payload(OPENAI_REALTIME_VOICE)}}
    if OPENAI_TRANSCRIPTION_MODEL:
        audio["input"] = {
            "transcription": {
                "model": OPENAI_TRANSCRIPTION_MODEL,
            }
        }
    return {
        "type": "realtime",
        "model": OPENAI_REALTIME_MODEL,
        "instructions": OPENAI_REALTIME_INSTRUCTIONS,
        "audio": audio,
    }


async def _cliproxyapi_calls(offer: bytes) -> Response:
    """Create a Codex Live call through the server-side CLIProxyAPI credential."""
    if not CLIPROXYAPI_API_KEY:
        raise HTTPException(status_code=503, detail="CLIProxyAPI Realtime is not configured.")
    if not CLIPROXYAPI_ENABLE_EXPERIMENTAL_LIVE:
        raise HTTPException(
            status_code=503,
            detail=("Experimental CLIProxyAPI Codex Live is disabled. Use the speech-to-speech Responses stack."),
        )
    try:
        offer_text = offer.decode("utf-8")
    except UnicodeDecodeError:
        raise HTTPException(status_code=400, detail="SDP offer must be UTF-8 text.")

    # CLIProxyAPI's Codex Live handler accepts the official multipart shape,
    # rewrites it for the ChatGPT Codex backend, and defaults to this model.
    # Keep the bootstrap minimal; the browser applies persona, voice, and tools
    # through session.update after the data channel opens.
    files = {
        "sdp": (None, offer_text, "application/sdp"),
        "session": (
            None,
            json.dumps({"model": CLIPROXYAPI_REALTIME_MODEL}),
            "application/json",
        ),
    }
    realtime_session_id = str(uuid.uuid4())
    headers = {
        "Authorization": f"Bearer {CLIPROXYAPI_API_KEY}",
        "OpenAI-Alpha": CLIPROXYAPI_OPENAI_ALPHA,
        "X-Session-Id": realtime_session_id,
        "Session-Id": realtime_session_id,
        "Thread-Id": realtime_session_id,
        "Originator": "speech-to-speech",
    }
    try:
        timeout = httpx.Timeout(20.0, connect=5.0)
        async with httpx.AsyncClient(
            timeout=timeout,
            follow_redirects=False,
            trust_env=False,
        ) as http:
            upstream = await http.post(
                CLIPROXYAPI_REALTIME_CALLS_URL,
                headers=headers,
                files=files,
            )
    except httpx.RequestError as exc:
        logger.warning("CLIProxyAPI Realtime unreachable: %s", type(exc).__name__)
        raise HTTPException(status_code=502, detail="CLIProxyAPI Realtime is unreachable.")

    content_type = upstream.headers.get("content-type", "").split(";", 1)[0].lower()
    valid_sdp = upstream.content.lstrip().startswith(b"v=0")
    if not 200 <= upstream.status_code < 300 or content_type != "application/sdp" or not valid_sdp:
        voice_access_denied = False
        if upstream.status_code == 403 and content_type == "application/json":
            try:
                provider_payload = upstream.json()
                provider_error = provider_payload.get("error", {}) if isinstance(provider_payload, dict) else {}
                voice_access_denied = (
                    isinstance(provider_error, dict)
                    and provider_error.get("code") == "forbidden"
                    and provider_error.get("message") == "Voice session access denied."
                )
            except (TypeError, ValueError):
                pass
        logger.warning(
            "CLIProxyAPI Realtime handshake rejected: status=%s content_type=%s voice_access_denied=%s",
            upstream.status_code,
            content_type or "missing",
            voice_access_denied,
        )
        provider_status = upstream.status_code if upstream.status_code else 502
        if voice_access_denied:
            raise HTTPException(
                status_code=502,
                detail=(
                    "This Codex account does not have Voice session access. "
                    "Use CLIProxyAPI as the speech-to-speech Responses backend instead."
                ),
            )
        raise HTTPException(
            status_code=502,
            detail=f"CLIProxyAPI rejected the Realtime handshake ({provider_status}).",
        )

    # Do not expose CLIProxyAPI's call id or any upstream headers. The browser
    # needs only the SDP answer; its DataChannel carries Realtime events.
    return Response(
        content=upstream.content,
        status_code=200,
        media_type="application/sdp",
        headers={"Cache-Control": "no-store"},
    )


async def _openai_calls(request: Request, offer: bytes) -> Response:
    if not OPENAI_API_KEY:
        raise HTTPException(status_code=503, detail="OpenAI Realtime is not configured.")
    if not OPENAI_ALLOW_ANONYMOUS:
        if not (USAGE_HASH_SECRET_CONFIGURED and USAGE_STORAGE_CONFIGURED):
            raise HTTPException(
                status_code=503,
                detail="Durable Realtime usage protection is not configured.",
            )
        if not auth.current_user(request):
            raise HTTPException(status_code=401, detail="Sign in to start a Realtime call.")

    try:
        offer_text = offer.decode("utf-8")
    except UnicodeDecodeError:
        raise HTTPException(status_code=400, detail="SDP offer must be UTF-8 text.")

    tier, keys, set_cookie = auth.resolve_identity(request)
    app_session_id = f"rt_{secrets.token_urlsafe(24)}"
    reservation = await asyncio.to_thread(
        limiter.reserve_realtime,
        app_session_id,
        keys,
        tier,
        provider="openai",
        calls_per_minute=max(0, OPENAI_CALLS_PER_MINUTE),
        max_concurrent=max(0, OPENAI_MAX_CONCURRENT),
    )
    status = reservation.get("status")
    if status == "rate":
        raise HTTPException(
            status_code=429,
            detail="Too many Realtime call attempts.",
            headers={"Retry-After": str(reservation.get("retry_after", 60))},
        )
    if status == "concurrent":
        raise HTTPException(status_code=409, detail="A Realtime call is already active.")
    if status == "limit":
        raise HTTPException(status_code=402, detail="Daily Realtime allowance exhausted.")
    if status != "ok":
        raise HTTPException(status_code=503, detail="Could not reserve a Realtime call.")

    files = {
        "sdp": (None, offer_text, "application/sdp"),
        "session": (
            None,
            json.dumps(_openai_session_config(), ensure_ascii=False),
            "application/json",
        ),
    }
    try:
        timeout = httpx.Timeout(20.0, connect=5.0)
        async with httpx.AsyncClient(timeout=timeout, follow_redirects=False) as http:
            upstream = await http.post(
                OPENAI_REALTIME_CALLS_URL,
                headers={
                    "Authorization": f"Bearer {OPENAI_API_KEY}",
                    "OpenAI-Safety-Identifier": keys[-1],
                },
                files=files,
            )
    except httpx.RequestError as exc:
        await asyncio.to_thread(limiter.cancel_realtime, app_session_id)
        logger.warning("OpenAI Realtime unreachable: %s", type(exc).__name__)
        raise HTTPException(status_code=502, detail="Realtime provider unreachable.")

    content_type = upstream.headers.get("content-type", "").split(";", 1)[0].lower()
    call_id = _extract_openai_call_id(upstream.headers.get("location", ""))
    if upstream.status_code != 201 or content_type != "application/sdp" or not call_id:
        # A provider can allocate the call before returning a malformed or
        # otherwise unusable response. If it supplied a strictly validated
        # relative call id, close that call before releasing our reservation.
        if call_id:
            await asyncio.to_thread(limiter.queue_provider_hangup, "openai", call_id)
            await _hangup_openai_call(call_id)
        await asyncio.to_thread(limiter.cancel_realtime, app_session_id)
        logger.warning(
            "OpenAI Realtime handshake rejected: status=%s content_type=%s",
            upstream.status_code,
            content_type or "missing",
        )
        provider_status = upstream.status_code if upstream.status_code else 502
        raise HTTPException(
            status_code=502,
            detail=f"Realtime provider rejected the handshake ({provider_status}).",
        )

    activated = await asyncio.to_thread(limiter.activate_realtime, app_session_id, call_id)
    if not activated:
        await asyncio.to_thread(limiter.queue_provider_hangup, "openai", call_id)
        await _hangup_openai_call(call_id)
        await asyncio.to_thread(limiter.cancel_realtime, app_session_id)
        raise HTTPException(status_code=503, detail="Realtime reservation expired.")

    limited = limiter.budget_for_provider(tier, "openai") is not None
    headers = {
        "Cache-Control": "no-store",
        "X-Realtime-Session": app_session_id,
        "X-Realtime-Tier": tier,
        "X-Realtime-Limited": "true" if limited else "false",
        "X-Realtime-Heartbeat": str(limiter.HEARTBEAT_SEC),
    }
    remaining = reservation.get("remaining")
    if remaining is not None:
        headers["X-Realtime-Remaining"] = str(remaining)
    response = Response(
        content=upstream.content,
        status_code=200,
        media_type="application/sdp",
        headers=headers,
    )
    if set_cookie:
        auth.set_anon_cookie(response, set_cookie)
    return response


async def _hangup_openai_call(call_id: str) -> bool:
    if not OPENAI_CALL_ID_RE.fullmatch(call_id or ""):
        return False
    url = f"{OPENAI_REALTIME_CALLS_URL}/{call_id}/hangup"
    for attempt in range(3):
        try:
            timeout = httpx.Timeout(8.0, connect=4.0)
            async with httpx.AsyncClient(timeout=timeout, follow_redirects=False) as http:
                response = await http.post(
                    url,
                    headers={"Authorization": f"Bearer {OPENAI_API_KEY}"},
                )
            if response.status_code in {200, 404}:
                await asyncio.to_thread(limiter.confirm_provider_hangup, "openai", call_id)
                return True
            logger.warning(
                "OpenAI Realtime hangup failed: status=%s attempt=%s",
                response.status_code,
                attempt + 1,
            )
        except httpx.RequestError as exc:
            logger.warning(
                "OpenAI Realtime hangup unreachable: %s attempt=%s",
                type(exc).__name__,
                attempt + 1,
            )
        if attempt < 2:
            await asyncio.sleep(0.25 * (attempt + 1))
    return False


@app.post("/api/session")
async def session(request: Request):
    """Proxy the session handshake to the load balancer, keeping its URL secret,
    and meter conversation time by tier.

    The browser POSTs here (same-origin); we resolve the caller's tier, refuse if
    today's budget is already spent (402), otherwise POST <LOAD_BALANCER_URL>/session
    and relay the JSON back. The LB body carries a per-session `connect_url`
    (compute host + short-lived token) the browser must dial directly — that one
    URL is unavoidably exposed, but the stable load-balancer address is not. On a
    successful grant we reserve the first time chunk against the day's budget."""
    if not LOAD_BALANCER_URL:
        # No LB configured — this deploy is direct-mode only; the browser should
        # never call this. 404 so it's indistinguishable from a missing route.
        raise HTTPException(status_code=404, detail="Not found.")

    tier, keys, set_cookie = auth.resolve_identity(request)
    # Metering runs only on the deployed Space; off-Space the LB still proxies but
    # nothing is tracked. Within metering, unlimited tiers (pro, org) aren't either.
    tracked = LIMITER_ENABLED and limiter.budget_for(tier) is not None

    # Refuse before troubling the LB if the day's budget is already gone. Done
    # here (at enqueue) so we never put a user who can't talk into the queue.
    if tracked:
        rem = await asyncio.to_thread(limiter.remaining, keys, tier)
        if rem is not None and rem <= 0:
            resp = JSONResponse(
                {"tier": tier, "reason": "limit", "remainingSec": 0}, status_code=402
            )
            if set_cookie:
                auth.set_anon_cookie(resp, set_cookie)
            return resp

    url = f"{LOAD_BALANCER_URL.rstrip('/')}/session"
    try:
        async with httpx.AsyncClient(timeout=15.0) as http:
            lb = await http.post(url, headers={"Content-Type": "application/json"}, content="{}")
    except httpx.RequestError as exc:
        logger.warning("Load balancer unreachable: %r", exc)
        raise HTTPException(status_code=502, detail="Speech service unreachable.")

    # The queue is full: the LB replies 503 {state:"at_capacity"}. Relay it as-is
    # so the client shows a soft "try again shortly", not a hard error.
    if lb.status_code == 503:
        body = _safe_json(lb)
        if body.get("state") == "at_capacity":
            resp = JSONResponse({"state": "at_capacity"}, status_code=503)
            if set_cookie:
                auth.set_anon_cookie(resp, set_cookie)
            return resp

    if lb.status_code != 200:
        # The LB's error body may name the reason (e.g. capacity); it carries no
        # secret, so relay a trimmed copy.
        logger.warning("Session handshake failed %s: %s", lb.status_code, lb.text[:300])
        raise HTTPException(status_code=502, detail=f"Session handshake failed ({lb.status_code}).")

    data = lb.json()

    # Busy pool: the LB queued us. Relay the ticket untouched — crucially with NO
    # reservation, so waiting in line never costs the day's budget.
    if data.get("state") == "queued":
        data["tier"] = tier
        resp = JSONResponse(data)
        if set_cookie:
            auth.set_anon_cookie(resp, set_cookie)
        return resp

    # A slot was free: reserve the first chunk now and return the grant.
    return await _finalize_grant(data, keys, tier, tracked, set_cookie)


@app.get("/api/queue/{queue_id}")
async def queue_status(queue_id: str, request: Request):
    """Poll a waiting ticket: relay the position, or — when the head of the line
    claims a freed slot — reserve the budget now and return the grant. Re-checks the
    daily budget at claim, since a multi-minute wait could have spent it elsewhere."""
    if not LOAD_BALANCER_URL:
        raise HTTPException(status_code=404, detail="Not found.")

    tier, keys, set_cookie = auth.resolve_identity(request)
    tracked = LIMITER_ENABLED and limiter.budget_for(tier) is not None

    url = f"{LOAD_BALANCER_URL.rstrip('/')}/queue/{queue_id}"
    try:
        async with httpx.AsyncClient(timeout=15.0) as http:
            lb = await http.get(url)
    except httpx.RequestError as exc:
        logger.warning("Load balancer unreachable: %r", exc)
        raise HTTPException(status_code=502, detail="Speech service unreachable.")

    if lb.status_code == 404:
        # Ticket unknown/expired (reaped after we stopped polling). Tell the client
        # to start over rather than spin.
        resp = JSONResponse({"state": "expired"}, status_code=404)
        if set_cookie:
            auth.set_anon_cookie(resp, set_cookie)
        return resp

    if lb.status_code != 200:
        logger.warning("Queue poll failed %s: %s", lb.status_code, lb.text[:300])
        raise HTTPException(status_code=502, detail=f"Queue poll failed ({lb.status_code}).")

    data = lb.json()

    if data.get("state") == "queued":
        data["tier"] = tier
        resp = JSONResponse(data)
        if set_cookie:
            auth.set_anon_cookie(resp, set_cookie)
        return resp

    # Claimed a slot. Re-check the budget: it may have been spent in another tab
    # during the wait. If so, refuse — the just-claimed slot is now a pending
    # session on the LB and its pending-timeout reaper reclaims it shortly.
    if tracked:
        rem = await asyncio.to_thread(limiter.remaining, keys, tier)
        if rem is not None and rem <= 0:
            resp = JSONResponse(
                {"tier": tier, "reason": "limit", "remainingSec": 0}, status_code=402
            )
            if set_cookie:
                auth.set_anon_cookie(resp, set_cookie)
            return resp

    return await _finalize_grant(data, keys, tier, tracked, set_cookie)


@app.delete("/api/queue/{queue_id}")
async def queue_leave(queue_id: str):
    """Leave the queue from the explicit 'Leave queue' button (a real fetch)."""
    if not LOAD_BALANCER_URL:
        raise HTTPException(status_code=404, detail="Not found.")
    await _lb_leave(queue_id)
    return {"ok": True}


@app.post("/api/queue/end")
async def queue_end(request: Request):
    """Leave the queue on teardown/tab-close (navigator.sendBeacon, which can only
    POST). Body: { queueId }. Best-effort; the LB reaps the ticket on TTL anyway."""
    if not LOAD_BALANCER_URL:
        raise HTTPException(status_code=404, detail="Not found.")
    qid = await _queue_id(request)
    if qid:
        await _lb_leave(qid)
    return {"ok": True}


async def _finalize_grant(data, keys, tier, tracked, set_cookie):
    """Shared grant tail (fast path or queue claim): reserve the first chunk, attach
    the metering fields the client needs, and set the anon cookie."""
    remaining = None
    if tracked and data.get("session_id"):
        await asyncio.to_thread(limiter.begin, data["session_id"], keys, tier)
        remaining = await asyncio.to_thread(limiter.remaining, keys, tier)

    data.update({
        "tier": tier,
        "limited": tracked,
        "remainingSec": remaining,
        "heartbeatSec": limiter.HEARTBEAT_SEC,
    })
    resp = JSONResponse(data)
    if set_cookie:
        auth.set_anon_cookie(resp, set_cookie)
    return resp


async def _lb_leave(queue_id: str) -> None:
    """Best-effort: tell the LB to drop a waiting ticket."""
    url = f"{LOAD_BALANCER_URL.rstrip('/')}/queue/{queue_id}"
    try:
        async with httpx.AsyncClient(timeout=5.0) as http:
            await http.delete(url)
    except httpx.RequestError as exc:
        logger.warning("Queue leave failed: %r", exc)


def _safe_json(response) -> dict:
    try:
        body = response.json()
    except Exception:
        return {}
    return body if isinstance(body, dict) else {}


async def _queue_id(request: Request) -> str:
    """Pull `queueId` from a JSON body, tolerating sendBeacon's blob posts."""
    try:
        data = await request.json()
    except Exception:
        return ""
    return (data or {}).get("queueId", "") if isinstance(data, dict) else ""


async def _session_id(request: Request) -> str:
    """Pull `sessionId` from a JSON body, tolerating sendBeacon's blob posts."""
    try:
        data = await request.json()
    except Exception:
        return ""
    return (data or {}).get("sessionId", "") if isinstance(data, dict) else ""


@app.post("/api/session/heartbeat")
async def session_heartbeat(request: Request):
    """Extend the live reservation one chunk at a time. `expired` once the day's
    budget is spent — the client then tears down."""
    if not LIMITER_ENABLED:
        raise HTTPException(status_code=404, detail="Not found.")
    sid = await _session_id(request)
    if not sid:
        return {"expired": True}
    _, keys, set_cookie = auth.resolve_identity(request)
    result = await asyncio.to_thread(limiter.heartbeat_owned, sid, keys)
    if result["status"] == "forbidden":
        raise HTTPException(status_code=404, detail="Unknown session.")
    expired = result["status"] != "alive"
    if expired and result.get("provider_call_id"):
        await _hangup_openai_call(result["provider_call_id"])
    response = JSONResponse({"expired": expired})
    if set_cookie:
        auth.set_anon_cookie(response, set_cookie)
    return response


@app.post("/api/session/end")
async def session_end(request: Request):
    """Clean teardown: reconcile to real elapsed time and refund the unused
    chunk. Sent via navigator.sendBeacon, so it must succeed without a response."""
    if REALTIME_PROVIDER == "codex-app-server":
        sid = await _session_id(request)
        if not sid:
            return {"ok": True, "providerEnded": False}
        ended = await CODEX_VOICE_MANAGER.stop_session(sid)
        return {"ok": True, "providerEnded": ended}
    if not LIMITER_ENABLED:
        raise HTTPException(status_code=404, detail="Not found.")
    sid = await _session_id(request)
    if not sid:
        return {"ok": True}
    _, keys, set_cookie = auth.resolve_identity(request)
    result = await asyncio.to_thread(limiter.end_owned, sid, keys)
    if result["status"] == "forbidden":
        raise HTTPException(status_code=404, detail="Unknown session.")
    hung_up = True
    if result.get("provider_call_id"):
        hung_up = await _hangup_openai_call(result["provider_call_id"])
    response = JSONResponse({"ok": True, "providerEnded": hung_up})
    if set_cookie:
        auth.set_anon_cookie(response, set_cookie)
    return response


# Static front-end. Registered last so the /api routes win. `html=True` serves
# index.html at "/". The repo is public anyway, so serving the dir is fine.
app.mount("/", StaticFiles(directory=HERE, html=True), name="static")
