import importlib
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

DEMO_DIR = Path(__file__).resolve().parents[1] / "demo"
if str(DEMO_DIR) not in sys.path:
    sys.path.insert(0, str(DEMO_DIR))

demo_server = importlib.import_module("server")


class _FakeCodexVoiceManager:
    def __init__(self):
        self.available = True
        self.calls = []
        self.stopped = []
        self.error = None

    async def create_session(self, offer, *, prompt, voice):
        self.calls.append({"offer": offer, "prompt": prompt, "voice": voice})
        if self.error is not None:
            raise self.error
        return "cvr_opaque_test", "v=0\r\ncodex-answer"

    async def stop_session(self, session_id):
        self.stopped.append(session_id)
        return session_id == "cvr_opaque_test"

    async def close_all(self):
        return None


@pytest.fixture(autouse=True)
def _codex_app_server_mode(monkeypatch):
    manager = _FakeCodexVoiceManager()
    monkeypatch.setattr(demo_server, "REALTIME_PROVIDER", "codex-app-server")
    monkeypatch.setattr(demo_server, "CODEX_VOICE_MANAGER", manager)
    monkeypatch.setattr(demo_server, "CODEX_APP_SERVER_ALLOW_REMOTE", True)
    monkeypatch.setattr(demo_server, "CODEX_APP_SERVER_VOICE", "juniper")
    monkeypatch.setattr(demo_server, "CODEX_APP_SERVER_INSTRUCTIONS", "Stay warm and concise.")
    monkeypatch.setattr(demo_server, "LIMITER_ENABLED", False)
    return manager


def test_config_exposes_local_codex_voice_without_a_binary_path_or_credentials():
    response = TestClient(demo_server.app).get("/api/config")

    assert response.status_code == 200
    payload = response.json()
    assert payload["realtimeProvider"] == "codex-app-server"
    assert payload["realtimeReady"] is True
    assert payload["realtimeStatus"] == "ready"
    assert payload["realtimeProtocol"] == "frameless-v3"
    assert payload["realtimeModel"] == "gpt-live-1-boulder-alpha"
    assert payload["defaultVoice"] == "juniper"
    assert [option["value"] for option in payload["voiceOptions"]] == [
        "juniper",
        "maple",
        "breeze",
        "vale",
    ]
    assert payload["voiceOptions"][0]["presentation"] == "feminine"
    assert payload["voiceOptions"][0]["previewUrl"].endswith("/juniper.wav")
    assert payload["rtc"] is True
    assert payload["allowDirect"] is False
    assert payload["s2sUrl"] == ""
    assert "/Applications/" not in response.text
    assert "CODEX_HOME" not in response.text


def test_calls_creates_a_frameless_voice_session(_codex_app_server_mode):
    response = TestClient(demo_server.app).post(
        "/api/calls",
        json={
            "sdp": "v=0\r\nbrowser-offer",
            "voice": "cove",
            "instructions": "你是阿梨。",
        },
    )

    assert response.status_code == 200
    assert response.text == "v=0\r\ncodex-answer"
    assert response.headers["content-type"].startswith("application/sdp")
    assert response.headers["x-realtime-session"] == "cvr_opaque_test"
    assert response.headers["x-realtime-heartbeat-required"] == "false"
    assert response.headers["cache-control"] == "no-store"
    assert _codex_app_server_mode.calls == [
        {
            "offer": "v=0\r\nbrowser-offer",
            "prompt": "你是阿梨。",
            "voice": "cove",
        }
    ]


@pytest.mark.parametrize(
    ("headers", "body", "expected_status"),
    [
        ({"content-type": "application/sdp"}, b"v=0", 415),
        ({"content-type": "application/json"}, b"not-json", 400),
        ({"content-type": "application/json"}, b'{"voice":"cove"}', 400),
        (
            {"content-type": "application/json"},
            b'{"sdp":"v=0","voice":"marin"}',
            400,
        ),
    ],
)
def test_calls_rejects_invalid_frameless_requests_before_starting_a_process(
    _codex_app_server_mode,
    headers,
    body,
    expected_status,
):
    response = TestClient(demo_server.app).post(
        "/api/calls",
        content=body,
        headers=headers,
    )

    assert response.status_code == expected_status
    assert _codex_app_server_mode.calls == []


def test_calls_rejects_oversized_instructions(_codex_app_server_mode):
    response = TestClient(demo_server.app).post(
        "/api/calls",
        json={
            "sdp": "v=0",
            "voice": "cove",
            "instructions": "x" * (demo_server.MAX_CODEX_INSTRUCTIONS_CHARS + 1),
        },
    )

    assert response.status_code == 413
    assert _codex_app_server_mode.calls == []


def test_calls_sanitizes_app_server_failures(_codex_app_server_mode):
    _codex_app_server_mode.error = demo_server.CodexVoiceError("sensitive local detail")

    response = TestClient(demo_server.app).post(
        "/api/calls",
        json={"sdp": "v=0", "voice": "cove", "instructions": "Hello"},
    )

    assert response.status_code == 502
    assert "sensitive local detail" not in response.text


def test_config_and_calls_report_a_missing_app_server(monkeypatch, _codex_app_server_mode):
    _codex_app_server_mode.available = False

    client = TestClient(demo_server.app)
    config = client.get("/api/config").json()
    response = client.post(
        "/api/calls",
        json={"sdp": "v=0", "voice": "cove", "instructions": "Hello"},
    )

    assert config["realtimeReady"] is False
    assert config["realtimeStatus"] == "missing_codex_app_server"
    assert config["rtc"] is False
    assert response.status_code == 503


def test_end_stops_the_opaque_local_session(_codex_app_server_mode):
    response = TestClient(demo_server.app).post(
        "/api/session/end",
        json={"sessionId": "cvr_opaque_test"},
    )

    assert response.status_code == 200
    assert response.json() == {"ok": True, "providerEnded": True}
    assert _codex_app_server_mode.stopped == ["cvr_opaque_test"]
