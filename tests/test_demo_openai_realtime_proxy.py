import asyncio
import importlib
import json
import sys
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

DEMO_DIR = Path(__file__).resolve().parents[1] / "demo"
if str(DEMO_DIR) not in sys.path:
    sys.path.insert(0, str(DEMO_DIR))

demo_server = importlib.import_module("server")


class _FakeAsyncClient:
    response = httpx.Response(
        201,
        content=b"v=0\r\nanswer",
        headers={
            "content-type": "application/sdp",
            "location": "/v1/realtime/calls/rtc_test_call_123",
        },
    )
    last_request = None
    hangup_requests = []
    hangup_response = httpx.Response(200, json={"ok": True})

    def __init__(self, *args, **kwargs):
        self.args = args
        self.kwargs = kwargs

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, tb):
        return False

    async def post(self, url, **kwargs):
        if url.endswith("/hangup"):
            type(self).hangup_requests.append((url, kwargs))
            return type(self).hangup_response
        type(self).last_request = (url, kwargs)
        return type(self).response


@pytest.fixture(autouse=True)
def _openai_mode(monkeypatch, tmp_path):
    monkeypatch.setattr(demo_server, "REALTIME_PROVIDER", "openai")
    monkeypatch.setattr(demo_server, "OPENAI_API_KEY", "server-secret")
    monkeypatch.setattr(demo_server, "OPENAI_REALTIME_MODEL", "gpt-realtime-2.1")
    monkeypatch.setattr(demo_server, "OPENAI_REALTIME_VOICE", "marin")
    monkeypatch.setattr(demo_server, "OPENAI_REALTIME_INSTRUCTIONS", "Stay warm and concise.")
    monkeypatch.setattr(demo_server, "OPENAI_TRANSCRIPTION_MODEL", "gpt-4o-mini-transcribe")
    monkeypatch.setattr(demo_server, "OPENAI_CALLS_PER_MINUTE", 6)
    monkeypatch.setattr(demo_server, "OPENAI_MAX_CONCURRENT", 1)
    monkeypatch.setattr(demo_server, "OPENAI_ALLOW_ANONYMOUS", True)
    monkeypatch.setattr(demo_server, "USAGE_HASH_SECRET_CONFIGURED", True)
    monkeypatch.setattr(demo_server, "USAGE_STORAGE_CONFIGURED", True)
    monkeypatch.setattr(demo_server, "LIMITER_ENABLED", True)
    monkeypatch.setattr(demo_server.httpx, "AsyncClient", _FakeAsyncClient)
    monkeypatch.setattr(
        demo_server.auth,
        "resolve_identity",
        lambda _request: ("anon", ["k_ip", "k_cookie"], None),
    )
    monkeypatch.setenv("USAGE_DB_PATH", str(tmp_path / "usage.sqlite3"))
    demo_server.limiter.init()
    _FakeAsyncClient.last_request = None
    _FakeAsyncClient.hangup_requests = []
    _FakeAsyncClient.hangup_response = httpx.Response(200, json={"ok": True})
    _FakeAsyncClient.response = httpx.Response(
        201,
        content=b"v=0\r\nanswer",
        headers={
            "content-type": "application/sdp",
            "location": "/v1/realtime/calls/rtc_test_call_123",
        },
    )


def test_config_exposes_openai_capability_without_exposing_the_key():
    response = TestClient(demo_server.app).get("/api/config")

    assert response.status_code == 200
    payload = response.json()
    assert payload["realtimeProvider"] == "openai"
    assert payload["realtimeReady"] is True
    assert payload["rtc"] is True
    assert payload["allowDirect"] is False
    assert payload["s2sUrl"] == ""
    assert payload["defaultVoice"] == "marin"
    assert {"value": "marin", "label": "Marin"} in payload["voiceOptions"]
    assert "server-secret" not in response.text


def test_me_reports_provider_funded_pro_allowance_as_finite(monkeypatch):
    monkeypatch.setattr(
        demo_server.limiter,
        "OPENAI_TIER_SEC",
        {**demo_server.limiter.OPENAI_TIER_SEC, "pro": 30},
    )
    monkeypatch.setattr(demo_server.limiter, "OPENAI_UNLIMITED_TIERS", set())
    monkeypatch.setattr(
        demo_server.auth,
        "user_view",
        lambda _request: {"loggedIn": True, "tier": "pro", "username": "tester"},
    )
    monkeypatch.setattr(
        demo_server.auth,
        "resolve_identity",
        lambda _request: ("pro", ["k_pro"], None),
    )

    response = TestClient(demo_server.app).get("/api/me")

    assert response.status_code == 200
    assert response.json()["realtimeProvider"] == "openai"
    assert response.json()["limitSec"] == 30
    assert response.json()["remainingSec"] == 30


def test_calls_wraps_sdp_and_server_owned_session_in_multipart():
    response = TestClient(demo_server.app).post(
        "/api/calls",
        content=b"v=0\r\noffer",
        headers={"content-type": "application/sdp"},
    )

    assert response.status_code == 200
    assert response.content == b"v=0\r\nanswer"
    assert response.headers["content-type"].startswith("application/sdp")
    assert "location" not in response.headers
    assert response.headers["x-realtime-session"].startswith("rt_")
    assert response.headers["x-realtime-heartbeat"] == str(demo_server.limiter.HEARTBEAT_SEC)
    assert response.headers["cache-control"] == "no-store"

    url, request = _FakeAsyncClient.last_request
    assert url == "https://api.openai.com/v1/realtime/calls"
    assert request["headers"]["Authorization"] == "Bearer server-secret"
    assert request["headers"]["OpenAI-Safety-Identifier"] == "k_cookie"

    files = request["files"]
    assert files["sdp"][1] == "v=0\r\noffer"
    session = json.loads(files["session"][1])
    assert session == {
        "type": "realtime",
        "model": "gpt-realtime-2.1",
        "instructions": "Stay warm and concise.",
        "audio": {
            "input": {
                "transcription": {
                    "model": "gpt-4o-mini-transcribe",
                }
            },
            "output": {"voice": "marin"},
        },
    }


def test_custom_voice_uses_the_required_object_shape(monkeypatch):
    monkeypatch.setattr(demo_server, "OPENAI_REALTIME_VOICE", "voice_custom_123")

    assert demo_server._openai_session_config()["audio"]["output"]["voice"] == {"id": "voice_custom_123"}


def test_invalid_openai_voice_is_rejected():
    with pytest.raises(ValueError, match="built-in voice"):
        demo_server._openai_voice_payload("not-a-real-voice")


@pytest.mark.parametrize(
    ("headers", "body", "expected_status"),
    [
        ({"content-type": "text/plain"}, b"v=0", 415),
        ({"content-type": "application/sdp"}, b"", 400),
        ({"content-type": "application/sdp"}, b"x" * 262_145, 413),
    ],
)
def test_calls_rejects_invalid_sdp_before_contacting_openai(headers, body, expected_status):
    response = TestClient(demo_server.app).post(
        "/api/calls",
        content=body,
        headers=headers,
    )

    assert response.status_code == expected_status
    assert _FakeAsyncClient.last_request is None


def test_calls_rejects_cross_origin_creation_before_contacting_openai():
    response = TestClient(demo_server.app).post(
        "/api/calls",
        content=b"v=0\r\noffer",
        headers={
            "content-type": "application/sdp",
            "origin": "https://attacker.invalid",
        },
    )

    assert response.status_code == 403
    assert _FakeAsyncClient.last_request is None


def test_calls_requires_server_api_key(monkeypatch):
    monkeypatch.setattr(demo_server, "OPENAI_API_KEY", "")

    response = TestClient(demo_server.app).post(
        "/api/calls",
        content=b"v=0\r\noffer",
        headers={"content-type": "application/sdp"},
    )

    assert response.status_code == 503
    assert "server-secret" not in response.text
    assert _FakeAsyncClient.last_request is None


def test_calls_requires_login_unless_anonymous_access_is_explicit(monkeypatch):
    monkeypatch.setattr(demo_server, "OPENAI_ALLOW_ANONYMOUS", False)
    monkeypatch.setattr(demo_server.auth, "current_user", lambda _request: None)

    response = TestClient(demo_server.app).post(
        "/api/calls",
        content=b"v=0\r\noffer",
        headers={"content-type": "application/sdp"},
    )

    assert response.status_code == 401
    assert _FakeAsyncClient.last_request is None


def test_calls_rate_limits_each_opaque_identity(monkeypatch):
    monkeypatch.setattr(demo_server, "OPENAI_CALLS_PER_MINUTE", 1)
    client = TestClient(demo_server.app)

    first = client.post(
        "/api/calls",
        content=b"v=0\r\nfirst",
        headers={"content-type": "application/sdp"},
    )
    second = client.post(
        "/api/calls",
        content=b"v=0\r\nsecond",
        headers={"content-type": "application/sdp"},
    )

    assert first.status_code == 200
    assert second.status_code == 429
    assert int(second.headers["retry-after"]) >= 1


def test_calls_sanitizes_openai_errors():
    _FakeAsyncClient.response = httpx.Response(
        401,
        json={"error": {"message": "upstream mentions a sensitive credential"}},
    )

    response = TestClient(demo_server.app).post(
        "/api/calls",
        content=b"v=0\r\noffer",
        headers={"content-type": "application/sdp"},
    )

    assert response.status_code == 502
    assert "sensitive credential" not in response.text
    assert "401" in response.text
    assert demo_server.limiter.remaining(["k_ip", "k_cookie"], "anon") == (demo_server.limiter.ANON_SEC)


def test_malformed_success_with_a_valid_call_id_is_hung_up():
    _FakeAsyncClient.response = httpx.Response(
        201,
        content=b"not-sdp",
        headers={
            "content-type": "text/plain",
            "location": "/v1/realtime/calls/rtc_allocated_call_123",
        },
    )

    response = TestClient(demo_server.app).post(
        "/api/calls",
        content=b"v=0\r\noffer",
        headers={"content-type": "application/sdp"},
    )

    assert response.status_code == 502
    assert _FakeAsyncClient.hangup_requests[0][0] == (
        "https://api.openai.com/v1/realtime/calls/rtc_allocated_call_123/hangup"
    )
    assert demo_server.limiter.remaining(["k_ip", "k_cookie"], "anon") == (demo_server.limiter.ANON_SEC)


def test_failed_hangup_of_a_malformed_allocated_call_is_persisted():
    _FakeAsyncClient.response = httpx.Response(
        201,
        content=b"not-sdp",
        headers={
            "content-type": "text/plain",
            "location": "/v1/realtime/calls/rtc_orphaned_call_123",
        },
    )
    _FakeAsyncClient.hangup_response = httpx.Response(503)

    response = TestClient(demo_server.app).post(
        "/api/calls",
        content=b"v=0\r\noffer",
        headers={"content-type": "application/sdp"},
    )

    assert response.status_code == 502
    assert demo_server.limiter.sweep() == ["rtc_orphaned_call_123"]


def test_end_uses_opaque_session_to_hang_up_the_fixed_provider_call():
    client = TestClient(demo_server.app)
    created = client.post(
        "/api/calls",
        content=b"v=0\r\noffer",
        headers={"content-type": "application/sdp"},
    )
    session_id = created.headers["x-realtime-session"]

    ended = client.post("/api/session/end", json={"sessionId": session_id})

    assert ended.status_code == 200
    assert ended.json() == {"ok": True, "providerEnded": True}
    assert _FakeAsyncClient.hangup_requests[0][0] == (
        "https://api.openai.com/v1/realtime/calls/rtc_test_call_123/hangup"
    )
    assert _FakeAsyncClient.hangup_requests[0][1]["headers"]["Authorization"] == "Bearer server-secret"


def test_failed_hangup_is_retried_by_sweeper_until_provider_confirms():
    client = TestClient(demo_server.app)
    created = client.post(
        "/api/calls",
        content=b"v=0\r\noffer",
        headers={"content-type": "application/sdp"},
    )
    session_id = created.headers["x-realtime-session"]
    _FakeAsyncClient.hangup_response = httpx.Response(503)

    ended = client.post("/api/session/end", json={"sessionId": session_id})

    assert ended.json() == {"ok": True, "providerEnded": False}
    assert demo_server.limiter.sweep() == ["rtc_test_call_123"]

    _FakeAsyncClient.hangup_response = httpx.Response(200)
    asyncio.run(demo_server._sweep_once())

    assert demo_server.limiter.sweep() == []
    assert len(_FakeAsyncClient.hangup_requests) == 4


def test_untrusted_location_is_never_used_as_a_hangup_url():
    _FakeAsyncClient.response = httpx.Response(
        201,
        content=b"v=0\r\nanswer",
        headers={
            "content-type": "application/sdp",
            "location": "https://attacker.invalid/v1/realtime/calls/rtc_stolen_123",
        },
    )

    response = TestClient(demo_server.app).post(
        "/api/calls",
        content=b"v=0\r\noffer",
        headers={"content-type": "application/sdp"},
    )

    assert response.status_code == 502
    assert _FakeAsyncClient.hangup_requests == []
