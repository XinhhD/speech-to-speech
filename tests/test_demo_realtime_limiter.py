import importlib
import sqlite3
import sys
from pathlib import Path

import pytest

DEMO_DIR = Path(__file__).resolve().parents[1] / "demo"
if str(DEMO_DIR) not in sys.path:
    sys.path.insert(0, str(DEMO_DIR))

limiter = importlib.import_module("limiter")


@pytest.fixture(autouse=True)
def _fresh_db(monkeypatch, tmp_path):
    monkeypatch.setenv("USAGE_DB_PATH", str(tmp_path / "usage.sqlite3"))
    limiter.init()


def test_failed_provider_handshake_gets_a_full_pending_refund():
    keys = ["k_ip", "k_cookie"]
    before = limiter.remaining(keys, "anon")

    reservation = limiter.reserve_realtime(
        "rt_pending",
        keys,
        "anon",
        provider="openai",
        calls_per_minute=6,
        max_concurrent=1,
    )
    assert reservation["status"] == "ok"
    assert limiter.remaining(keys, "anon") == before - limiter.CHUNK_SEC

    assert limiter.cancel_realtime("rt_pending") is True
    assert limiter.remaining(keys, "anon") == before


def test_realtime_session_lifecycle_is_bound_to_its_owner():
    keys = ["k_owner"]
    reservation = limiter.reserve_realtime(
        "rt_owned",
        keys,
        "anon",
        provider="openai",
        calls_per_minute=6,
        max_concurrent=1,
    )
    assert reservation["status"] == "ok"
    assert limiter.activate_realtime("rt_owned", "rtc_owned_call") is True

    assert limiter.heartbeat_owned("rt_owned", ["k_other"])["status"] == "forbidden"
    assert limiter.end_owned("rt_owned", ["k_other"])["status"] == "forbidden"
    assert limiter.heartbeat_owned("rt_owned", keys)["status"] == "alive"

    ended = limiter.end_owned("rt_owned", keys)
    assert ended == {
        "status": "ended_now",
        "provider_call_id": "rtc_owned_call",
    }


def test_pending_provider_hangup_retries_until_confirmed():
    keys = ["k_owner"]
    assert (
        limiter.reserve_realtime(
            "rt_retry_hangup",
            keys,
            "anon",
            provider="openai",
            calls_per_minute=6,
            max_concurrent=1,
        )["status"]
        == "ok"
    )
    assert limiter.activate_realtime("rt_retry_hangup", "rtc_retry_hangup_call") is True

    ended = limiter.end_owned("rt_retry_hangup", keys)
    assert ended["status"] == "ended_now"
    assert limiter.sweep() == ["rtc_retry_hangup_call"]
    assert limiter.sweep() == ["rtc_retry_hangup_call"]

    assert limiter.confirm_provider_hangup("openai", "rtc_retry_hangup_call") is True
    assert limiter.sweep() == []


def test_budget_expiry_persists_provider_hangup(monkeypatch):
    keys = ["k_owner"]
    monkeypatch.setattr(
        limiter,
        "OPENAI_TIER_SEC",
        {**limiter.OPENAI_TIER_SEC, "anon": limiter.CHUNK_SEC},
    )
    assert (
        limiter.reserve_realtime(
            "rt_budget_expiry",
            keys,
            "anon",
            provider="openai",
            calls_per_minute=6,
            max_concurrent=1,
        )["status"]
        == "ok"
    )
    assert limiter.activate_realtime("rt_budget_expiry", "rtc_budget_expiry_call") is True

    now = limiter.time.time()
    monkeypatch.setattr(limiter.time, "time", lambda: now + limiter.CHUNK_SEC + 1)
    expired = limiter.heartbeat_owned("rt_budget_expiry", keys)

    assert expired == {
        "status": "expired",
        "provider_call_id": "rtc_budget_expiry_call",
    }
    assert limiter.sweep() == ["rtc_budget_expiry_call"]


def test_untrusted_provider_call_id_is_never_persisted_for_hangup():
    keys = ["k_owner"]
    assert (
        limiter.reserve_realtime(
            "rt_untrusted_call",
            keys,
            "anon",
            provider="openai",
            calls_per_minute=6,
            max_concurrent=1,
        )["status"]
        == "ok"
    )

    assert limiter.activate_realtime("rt_untrusted_call", "https://attacker.invalid/rtc_stolen") is False
    assert limiter.queue_provider_hangup("openai", "https://attacker.invalid/rtc_stolen") is False
    assert limiter.sweep() == []


def test_rate_and_concurrency_checks_happen_before_another_provider_call():
    keys = ["k_owner"]
    first = limiter.reserve_realtime(
        "rt_first",
        keys,
        "anon",
        provider="openai",
        calls_per_minute=2,
        max_concurrent=1,
    )
    assert first["status"] == "ok"

    concurrent = limiter.reserve_realtime(
        "rt_second",
        keys,
        "anon",
        provider="openai",
        calls_per_minute=2,
        max_concurrent=1,
    )
    assert concurrent["status"] == "concurrent"

    rate_limited = limiter.reserve_realtime(
        "rt_third",
        keys,
        "anon",
        provider="openai",
        calls_per_minute=2,
        max_concurrent=0,
    )
    assert rate_limited["status"] == "rate"
    assert rate_limited["retry_after"] >= 1


def test_sweep_returns_provider_calls_that_must_be_hung_up(monkeypatch):
    keys = ["k_owner"]
    before = limiter.remaining(keys, "anon", "openai")
    assert (
        limiter.reserve_realtime(
            "rt_stale",
            keys,
            "anon",
            provider="openai",
            calls_per_minute=6,
            max_concurrent=1,
        )["status"]
        == "ok"
    )
    assert limiter.activate_realtime("rt_stale", "rtc_stale_call") is True
    monkeypatch.setattr(limiter, "REAP_AFTER_SEC", -1)

    assert limiter.sweep() == ["rtc_stale_call"]
    assert limiter.heartbeat_owned("rt_stale", keys)["status"] == "ended"
    assert limiter.remaining(keys, "anon", "openai") == before - limiter.CHUNK_SEC


def test_pending_handshake_uses_a_longer_sweep_timeout(monkeypatch):
    keys = ["k_owner"]
    before = limiter.remaining(keys, "anon")
    assert (
        limiter.reserve_realtime(
            "rt_inflight",
            keys,
            "anon",
            provider="openai",
            calls_per_minute=6,
            max_concurrent=1,
        )["status"]
        == "ok"
    )

    monkeypatch.setattr(limiter, "REAP_AFTER_SEC", -1)
    monkeypatch.setattr(limiter, "PENDING_REAP_AFTER_SEC", 30)
    assert limiter.sweep() == []
    assert limiter.remaining(keys, "anon") == before - limiter.CHUNK_SEC

    monkeypatch.setattr(limiter, "PENDING_REAP_AFTER_SEC", -1)
    assert limiter.sweep() == []
    assert limiter.remaining(keys, "anon") == before


def test_init_migrates_ended_calls_from_the_previous_sqlite_schema(monkeypatch, tmp_path):
    legacy_db = tmp_path / "legacy-usage.sqlite3"
    with sqlite3.connect(legacy_db) as con:
        con.execute(
            """CREATE TABLE sessions (
                   session_id TEXT PRIMARY KEY,
                   keys TEXT NOT NULL,
                   day TEXT NOT NULL,
                   tier TEXT NOT NULL,
                   grant_ts REAL NOT NULL,
                   last_seen_ts REAL NOT NULL,
                   reserved_sec INTEGER NOT NULL,
                   ended INTEGER NOT NULL DEFAULT 0,
                   provider TEXT NOT NULL DEFAULT '',
                   provider_call_id TEXT,
                   pending INTEGER NOT NULL DEFAULT 0
               )"""
        )
        con.execute(
            """INSERT INTO sessions VALUES
               ('rt_legacy', 'k_owner', '2026-07-29', 'anon',
                1, 1, 10, 1, 'openai', 'rtc_legacy_call_123', 0)"""
        )
    monkeypatch.setenv("USAGE_DB_PATH", str(legacy_db))

    limiter.init()

    assert limiter.sweep() == ["rtc_legacy_call_123"]
    assert limiter.confirm_provider_hangup("openai", "rtc_legacy_call_123") is True
    limiter.init()
    assert limiter.sweep() == []


def test_openai_pro_tier_is_finite_unless_explicitly_allowlisted(monkeypatch):
    keys = ["k_pro"]
    monkeypatch.setattr(
        limiter,
        "OPENAI_TIER_SEC",
        {**limiter.OPENAI_TIER_SEC, "pro": 30},
    )
    monkeypatch.setattr(limiter, "OPENAI_UNLIMITED_TIERS", set())

    assert limiter.budget_for("pro") is None
    assert limiter.budget_for_provider("pro", "openai") == 30
    assert (
        limiter.reserve_realtime(
            "rt_pro",
            keys,
            "pro",
            provider="openai",
            calls_per_minute=6,
            max_concurrent=1,
        )["status"]
        == "ok"
    )
    assert limiter.remaining(keys, "pro", "openai") == 20

    monkeypatch.setattr(limiter, "OPENAI_UNLIMITED_TIERS", {"pro"})
    assert limiter.budget_for_provider("pro", "openai") is None
