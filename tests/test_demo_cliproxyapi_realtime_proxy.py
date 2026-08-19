import importlib
import json
import sys
import uuid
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
        content=b"v=0\r\ncliproxy-answer",
        headers={
            "content-type": "application/sdp",
            "location": "/v1/realtime/calls/rtc_proxy_call_123",
        },
    )
    last_request = None
    last_init = None

    def __init__(self, *args, **kwargs):
        self.args = args
        self.kwargs = kwargs
        type(self).last_init = (args, kwargs)

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, tb):
        return False

    async def post(self, url, **kwargs):
        type(self).last_request = (url, kwargs)
        return type(self).response


@pytest.fixture(autouse=True)
def _cliproxyapi_mode(monkeypatch):
    monkeypatch.setattr(demo_server, "REALTIME_PROVIDER", "cliproxyapi")
    monkeypatch.setattr(demo_server, "CLIPROXYAPI_API_KEY", "local-proxy-secret")
    monkeypatch.setattr(
        demo_server,
        "CLIPROXYAPI_REALTIME_CALLS_URL",
        "http://127.0.0.1:8317/v1/realtime/calls",
    )
    monkeypatch.setattr(demo_server, "CLIPROXYAPI_REALTIME_MODEL", "gpt-live-1-codex")
    monkeypatch.setattr(demo_server, "CLIPROXYAPI_REALTIME_VOICE", "marin")
    monkeypatch.setattr(demo_server, "CLIPROXYAPI_OPENAI_ALPHA", "quicksilver=v2")
    monkeypatch.setattr(demo_server, "CLIPROXYAPI_ENABLE_EXPERIMENTAL_LIVE", True)
    monkeypatch.setattr(demo_server, "LIMITER_ENABLED", False)
    monkeypatch.setattr(demo_server.httpx, "AsyncClient", _FakeAsyncClient)
    _FakeAsyncClient.last_request = None
    _FakeAsyncClient.last_init = None
    _FakeAsyncClient.response = httpx.Response(
        201,
        content=b"v=0\r\ncliproxy-answer",
        headers={
            "content-type": "application/sdp",
            "location": "/v1/realtime/calls/rtc_proxy_call_123",
        },
    )


def test_config_exposes_cliproxyapi_capability_without_secrets_or_url():
    response = TestClient(demo_server.app).get("/api/config")

    assert response.status_code == 200
    payload = response.json()
    assert payload["realtimeProvider"] == "cliproxyapi"
    assert payload["realtimeReady"] is True
    assert payload["realtimeStatus"] == "ready"
    assert payload["realtimeModel"] == "gpt-live-1-codex"
    assert payload["defaultVoice"] == "marin"
    assert payload["rtc"] is True
    assert payload["allowDirect"] is False
    assert payload["s2sUrl"] == ""
    assert "local-proxy-secret" not in response.text
    assert "8317" not in response.text


def test_config_reports_a_missing_cliproxyapi_key(monkeypatch):
    monkeypatch.setattr(demo_server, "CLIPROXYAPI_API_KEY", "")

    payload = TestClient(demo_server.app).get("/api/config").json()

    assert payload["realtimeReady"] is False
    assert payload["realtimeStatus"] == "missing_cliproxyapi_key"
    assert payload["rtc"] is False


def test_calls_forwards_multipart_sdp_with_server_side_bearer_key():
    response = TestClient(demo_server.app).post(
        "/api/calls",
        content=b"v=0\r\nbrowser-offer",
        headers={"content-type": "application/sdp"},
    )

    assert response.status_code == 200
    assert response.content == b"v=0\r\ncliproxy-answer"
    assert response.headers["content-type"].startswith("application/sdp")
    assert response.headers["cache-control"] == "no-store"
    assert "location" not in response.headers
    assert "local-proxy-secret" not in response.text

    url, request = _FakeAsyncClient.last_request
    assert url == "http://127.0.0.1:8317/v1/realtime/calls"
    assert _FakeAsyncClient.last_init[1]["trust_env"] is False
    assert request["headers"]["Authorization"] == "Bearer local-proxy-secret"
    assert request["headers"]["OpenAI-Alpha"] == "quicksilver=v2"
    assert request["headers"]["Originator"] == "speech-to-speech"
    assert request["headers"]["Session-Id"] == request["headers"]["X-Session-Id"]
    assert request["headers"]["Thread-Id"] == request["headers"]["X-Session-Id"]
    assert str(uuid.UUID(request["headers"]["X-Session-Id"])) == request["headers"]["X-Session-Id"]
    assert request["files"]["sdp"][1] == "v=0\r\nbrowser-offer"
    assert json.loads(request["files"]["session"][1]) == {
        "model": "gpt-live-1-codex",
    }


def test_calls_requires_cliproxyapi_key(monkeypatch):
    monkeypatch.setattr(demo_server, "CLIPROXYAPI_API_KEY", "")

    response = TestClient(demo_server.app).post(
        "/api/calls",
        content=b"v=0\r\nbrowser-offer",
        headers={"content-type": "application/sdp"},
    )

    assert response.status_code == 503
    assert _FakeAsyncClient.last_request is None


def test_calls_requires_an_explicit_experimental_live_opt_in(monkeypatch):
    monkeypatch.setattr(demo_server, "CLIPROXYAPI_ENABLE_EXPERIMENTAL_LIVE", False)

    config = TestClient(demo_server.app).get("/api/config").json()
    response = TestClient(demo_server.app).post(
        "/api/calls",
        content=b"v=0\r\nbrowser-offer",
        headers={"content-type": "application/sdp"},
    )

    assert config["realtimeReady"] is False
    assert config["realtimeStatus"] == "experimental_live_disabled"
    assert config["rtc"] is False
    assert response.status_code == 503
    assert "Experimental CLIProxyAPI Codex Live is disabled" in response.json()["detail"]
    assert _FakeAsyncClient.last_request is None


@pytest.mark.parametrize(
    ("status", "content_type", "body"),
    [
        (401, "application/json", b'{"error":"token material"}'),
        (403, "application/json", b"[]"),
        (201, "text/plain", b"not an SDP answer"),
        (201, "application/sdp", b"not an SDP answer"),
    ],
)
def test_calls_sanitizes_cliproxyapi_failures(status, content_type, body):
    _FakeAsyncClient.response = httpx.Response(
        status,
        content=body,
        headers={"content-type": content_type},
    )

    response = TestClient(demo_server.app).post(
        "/api/calls",
        content=b"v=0\r\nbrowser-offer",
        headers={"content-type": "application/sdp"},
    )

    assert response.status_code == 502
    assert "token material" not in response.text
    assert "not an SDP answer" not in response.text


def test_calls_explains_the_known_codex_voice_access_denial():
    _FakeAsyncClient.response = httpx.Response(
        403,
        json={
            "error": {
                "message": "Voice session access denied.",
                "type": "",
                "code": "forbidden",
            }
        },
        headers={"content-type": "application/json"},
    )

    response = TestClient(demo_server.app).post(
        "/api/calls",
        content=b"v=0\r\nbrowser-offer",
        headers={"content-type": "application/sdp"},
    )

    assert response.status_code == 502
    assert "does not have Voice session access" in response.json()["detail"]
    assert "speech-to-speech Responses backend" in response.json()["detail"]


def test_cliproxyapi_url_builder_accepts_loopback_and_an_existing_v1_path():
    assert demo_server._cliproxyapi_calls_url("http://127.0.0.1:8317") == ("http://127.0.0.1:8317/v1/realtime/calls")
    assert demo_server._cliproxyapi_calls_url("https://proxy.example/v1") == ("https://proxy.example/v1/realtime/calls")


def test_cliproxyapi_url_builder_rejects_secret_bearing_or_remote_http_urls():
    with pytest.raises(ValueError, match="credentials"):
        demo_server._cliproxyapi_calls_url("http://user:secret@127.0.0.1:8317")
    with pytest.raises(ValueError, match="requires HTTPS"):
        demo_server._cliproxyapi_calls_url("http://proxy.example:8317")
