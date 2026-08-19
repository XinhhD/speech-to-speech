"""
Per-day talk-time budget for the speech-to-speech demo.

Our server isn't in the audio path (the browser dials the compute WebSocket
directly), so it can't cut a live stream. What it *can* do is meter time with a
server-clock, chunked reservation:

  - At grant we reserve the first chunk (CHUNK_SEC) and debit it from the day's
    budget. A parallel grant therefore sees the budget already spent.
  - The client heartbeats; each heartbeat extends the reservation one chunk at a
    time until the daily budget runs out, then we report `expired` so the client
    tears down.
  - On a clean end (sendBeacon) we reconcile to the real elapsed time and refund
    the unused chunk. A crash (no end, no heartbeats) is reaped by a sweep and
    forfeits at most one chunk.

All time is the server's clock. Budgets are per UTC day; a new day is simply a
new row (no explicit reset). Logged-in users are keyed by a hashed HF `sub`;
anonymous users by BOTH a hashed IP and a hashed signed-cookie id, OR-matched
(spent = max of the two) so clearing one identifier doesn't reset the budget.

Storage is SQLite at $USAGE_DB_PATH, else /data (persistent Spaces storage),
else a /tmp fallback. On /tmp the budget is only per-uptime — flagged in logs.
"""

import hashlib
import hmac
import logging
import math
import os
import re
import sqlite3
import tempfile
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

logger = logging.getLogger("s2s.limiter")

# ── Tunables (env-overridable) ───────────────────────────────────────────────
ANON_SEC = int(os.environ.get("LIMIT_ANON_SEC", "300"))  # 5 min/day, not signed in
FREE_SEC = int(os.environ.get("LIMIT_FREE_SEC", "600"))  # 10 min/day, signed in, no PRO
CHUNK_SEC = int(os.environ.get("RESERVE_CHUNK_SEC", "10"))  # reservation granularity
HEARTBEAT_SEC = int(os.environ.get("HEARTBEAT_SEC", "5"))  # advertised client cadence
REAP_AFTER_SEC = int(os.environ.get("SESSION_REAP_SEC", "15"))  # silence before sweep
# A provider handshake may legitimately take longer than the active-session
# heartbeat timeout. Keep pending reservations long enough to cover the
# upstream request timeout before treating them as abandoned.
PENDING_REAP_AFTER_SEC = max(
    REAP_AFTER_SEC,
    int(os.environ.get("PENDING_SESSION_REAP_SEC", "30")),
)
OPENAI_TIER_SEC = {
    "anon": int(os.environ.get("LIMIT_OPENAI_ANON_SEC", str(ANON_SEC))),
    "free": int(os.environ.get("LIMIT_OPENAI_FREE_SEC", str(FREE_SEC))),
    "pro": int(os.environ.get("LIMIT_OPENAI_PRO_SEC", "1800")),
    "org": int(os.environ.get("LIMIT_OPENAI_ORG_SEC", "1800")),
}
OPENAI_UNLIMITED_TIERS = {
    tier.strip().lower() for tier in os.environ.get("OPENAI_UNLIMITED_TIERS", "").split(",") if tier.strip()
}
_UNKNOWN_OPENAI_UNLIMITED_TIERS = OPENAI_UNLIMITED_TIERS - set(OPENAI_TIER_SEC)
if _UNKNOWN_OPENAI_UNLIMITED_TIERS:
    raise RuntimeError(
        "OPENAI_UNLIMITED_TIERS contains unknown tiers: " + ", ".join(sorted(_UNKNOWN_OPENAI_UNLIMITED_TIERS))
    )
_OPENAI_CALL_ID_RE = re.compile(r"rtc_[A-Za-z0-9_-]{8,160}")

# Stable across restarts or the hashed keys (and signed cookies) rotate and the
# budget effectively resets. Set it as a Space secret. Falls back to a per-boot
# random value (keys then only hold within one uptime).
_HASH_SECRET = (os.environ.get("USAGE_HASH_SECRET", "").strip() or os.urandom(32).hex()).encode()

_lock = threading.Lock()
_db_path: "Path | None" = None


def budget_for(tier: str) -> "int | None":
    """Daily second-budget for a tier, or None for unlimited.

    Unlimited tiers: 'pro' (paying PRO members) and 'org' (members of an
    allow-listed organisation, see UNLIMITED_ORGS in auth.py)."""
    if tier in ("pro", "org"):
        return None
    if tier == "free":
        return FREE_SEC
    return ANON_SEC


def budget_for_provider(tier: str, provider: str = "") -> "int | None":
    """Provider-aware daily budget.

    HF PRO or organisation membership can justify unlimited self-hosted compute,
    but it does not pay this deployment's OpenAI bill. Managed OpenAI therefore
    remains finite for every tier unless the operator explicitly allow-lists a
    tier in ``OPENAI_UNLIMITED_TIERS``.
    """
    if provider != "openai":
        return budget_for(tier)
    if tier in OPENAI_UNLIMITED_TIERS:
        return None
    return max(0, OPENAI_TIER_SEC.get(tier, OPENAI_TIER_SEC["anon"]))


def hash_key(raw: str) -> str:
    """HMAC a raw identifier (sub / ip / cookie id) into an opaque storage key."""
    digest = hmac.new(_HASH_SECRET, raw.encode("utf-8"), hashlib.sha256).hexdigest()
    return f"k_{digest}"


def sign_cookie(value: str) -> str:
    """`<id>.<sig>` so a forged anon-cookie id is rejected on read."""
    sig = hmac.new(_HASH_SECRET, value.encode("utf-8"), hashlib.sha256).hexdigest()[:32]
    return f"{value}.{sig}"


def verify_cookie(signed: str) -> "str | None":
    """Return the id if the signature checks out, else None."""
    if not signed or "." not in signed:
        return None
    value, _, sig = signed.rpartition(".")
    want = hmac.new(_HASH_SECRET, value.encode("utf-8"), hashlib.sha256).hexdigest()[:32]
    return value if hmac.compare_digest(sig, want) else None


def _today() -> str:
    return datetime.now(timezone.utc).date().isoformat()


def _resolve_db_path() -> Path:
    explicit = os.environ.get("USAGE_DB_PATH", "").strip()
    if explicit:
        return Path(explicit)
    data = Path("/data")
    if data.is_dir() and os.access(data, os.W_OK):
        return data / "s2s-usage.sqlite3"
    logger.warning("No persistent /data — usage budget falls back to /tmp (per-uptime only).")
    return Path(tempfile.gettempdir()) / "s2s-usage.sqlite3"


def _connect() -> sqlite3.Connection:
    con = sqlite3.connect(_db_path, timeout=5.0)
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA busy_timeout=5000")
    return con


def init() -> None:
    """Create the schema. Call once at startup."""
    global _db_path
    _db_path = _resolve_db_path()
    with _lock, _connect() as con:
        con.execute("BEGIN IMMEDIATE")
        con.execute(
            """CREATE TABLE IF NOT EXISTS usage_daily (
                   user_key   TEXT NOT NULL,
                   day        TEXT NOT NULL,
                   spent_sec  INTEGER NOT NULL DEFAULT 0,
                   updated_at INTEGER NOT NULL,
                   PRIMARY KEY (user_key, day)
               )"""
        )
        con.execute(
            """CREATE TABLE IF NOT EXISTS sessions (
                   session_id   TEXT PRIMARY KEY,
                   keys         TEXT NOT NULL,   -- comma-joined usage_daily keys to debit
                   day          TEXT NOT NULL,
                   tier         TEXT NOT NULL,
                   grant_ts     REAL NOT NULL,
                   last_seen_ts REAL NOT NULL,
                   reserved_sec INTEGER NOT NULL,
                   ended        INTEGER NOT NULL DEFAULT 0,
                   provider     TEXT NOT NULL DEFAULT '',
                   provider_call_id TEXT,
                   pending      INTEGER NOT NULL DEFAULT 0
               )"""
        )
        # Existing Spaces may already have the pre-provider schema. SQLite's
        # additive migration keeps those usage rows intact.
        columns = {row[1] for row in con.execute("PRAGMA table_info(sessions)")}
        if "provider" not in columns:
            con.execute("ALTER TABLE sessions ADD COLUMN provider TEXT NOT NULL DEFAULT ''")
        if "provider_call_id" not in columns:
            con.execute("ALTER TABLE sessions ADD COLUMN provider_call_id TEXT")
        if "pending" not in columns:
            con.execute("ALTER TABLE sessions ADD COLUMN pending INTEGER NOT NULL DEFAULT 0")
        con.execute(
            """CREATE TABLE IF NOT EXISTS realtime_call_attempts (
                   user_key    TEXT NOT NULL,
                   attempted_at REAL NOT NULL
               )"""
        )
        con.execute(
            "CREATE INDEX IF NOT EXISTS idx_realtime_attempts_key_time "
            "ON realtime_call_attempts(user_key, attempted_at)"
        )
        con.execute(
            """CREATE TABLE IF NOT EXISTS provider_hangups (
                   provider         TEXT NOT NULL,
                   provider_call_id TEXT NOT NULL,
                   queued_at        REAL NOT NULL,
                   PRIMARY KEY (provider, provider_call_id)
               )"""
        )
        legacy_ended_calls = con.execute(
            """SELECT provider, provider_call_id FROM sessions
               WHERE ended=1 AND provider_call_id IS NOT NULL"""
        ).fetchall()
        for provider, provider_call_id in legacy_ended_calls:
            _queue_provider_hangup(con, provider, provider_call_id)
    logger.info("Usage limiter ready at %s (anon=%ss free=%ss chunk=%ss)", _db_path, ANON_SEC, FREE_SEC, CHUNK_SEC)


# ── Internal helpers (call under _lock) ───────────────────────────────────────


def _spent(con, key: str, day: str) -> int:
    row = con.execute("SELECT spent_sec FROM usage_daily WHERE user_key=? AND day=?", (key, day)).fetchone()
    return int(row[0]) if row else 0


def _spent_max(con, keys, day: str) -> int:
    """OR-match: the most-spent identifier governs."""
    return max((_spent(con, k, day) for k in keys), default=0)


def _add(con, keys, day: str, delta: int) -> None:
    now = int(time.time())
    for k in keys:
        cur = _spent(con, k, day)
        nxt = max(0, cur + delta)
        con.execute(
            """INSERT INTO usage_daily (user_key, day, spent_sec, updated_at)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(user_key, day) DO UPDATE SET
                   spent_sec = excluded.spent_sec, updated_at = excluded.updated_at""",
            (k, day, nxt, now),
        )


def _valid_provider_call_id(provider: str, provider_call_id: str) -> bool:
    return provider == "openai" and bool(_OPENAI_CALL_ID_RE.fullmatch(provider_call_id or ""))


def _queue_provider_hangup(
    con: sqlite3.Connection,
    provider: str,
    provider_call_id: str | None,
    *,
    queued_at: float | None = None,
) -> bool:
    if not provider_call_id or not _valid_provider_call_id(provider, provider_call_id):
        return False
    con.execute(
        """INSERT OR IGNORE INTO provider_hangups
           (provider, provider_call_id, queued_at) VALUES (?, ?, ?)""",
        (provider, provider_call_id, time.time() if queued_at is None else queued_at),
    )
    return True


# ── Public API ────────────────────────────────────────────────────────────────


def remaining(keys, tier: str, provider: str = "") -> "int | None":
    """Seconds left today for these keys (None = unlimited). No mutation."""
    budget = budget_for_provider(tier, provider)
    if budget is None:
        return None
    with _lock, _connect() as con:
        return max(0, budget - _spent_max(con, keys, _today()))


def begin(session_id: str, keys, tier: str) -> int:
    """Reserve the first chunk for a new session and record it. Returns the
    chunk reserved (0 if the budget is already exhausted — the first heartbeat
    will then expire it). PRO (unlimited) is never tracked; don't call it here."""
    day = _today()
    budget = budget_for(tier)
    now = time.time()
    with _lock, _connect() as con:
        con.execute("BEGIN IMMEDIATE")
        avail = budget - _spent_max(con, keys, day) if budget is not None else CHUNK_SEC
        chunk = max(0, min(CHUNK_SEC, avail))
        try:
            con.execute(
                """INSERT INTO sessions
               (session_id, keys, day, tier, grant_ts, last_seen_ts, reserved_sec, ended)
               VALUES (?, ?, ?, ?, ?, ?, ?, 0)""",
                (session_id, ",".join(keys), day, tier, now, now, chunk),
            )
        except sqlite3.IntegrityError:
            logger.warning("refusing duplicate usage session id %s", session_id)
            return 0
        if chunk:
            _add(con, keys, day, chunk)
        return chunk


def reserve_realtime(
    session_id: str,
    keys,
    tier: str,
    *,
    provider: str,
    calls_per_minute: int,
    max_concurrent: int,
) -> dict:
    """Atomically rate-check, concurrency-check, and reserve a provider call.

    The reservation exists before the paid upstream request starts. Call
    ``activate_realtime`` after a successful provider response or
    ``cancel_realtime`` on every failure path so failed handshakes are fully
    refunded.
    """
    now = time.time()
    day = _today()
    keys = list(dict.fromkeys(keys))
    budget = budget_for_provider(tier, provider)

    with _lock, _connect() as con:
        con.execute("BEGIN IMMEDIATE")

        if calls_per_minute > 0:
            cutoff = now - 60.0
            con.execute("DELETE FROM realtime_call_attempts WHERE attempted_at < ?", (cutoff,))
            for key in keys:
                attempts = con.execute(
                    "SELECT COUNT(*) FROM realtime_call_attempts WHERE user_key=? AND attempted_at>=?",
                    (key, cutoff),
                ).fetchone()[0]
                if attempts >= calls_per_minute:
                    oldest = con.execute(
                        "SELECT MIN(attempted_at) FROM realtime_call_attempts WHERE user_key=? AND attempted_at>=?",
                        (key, cutoff),
                    ).fetchone()[0]
                    retry_after = max(1, int(61 - (now - float(oldest))))
                    return {"status": "rate", "retry_after": retry_after}
            con.executemany(
                "INSERT INTO realtime_call_attempts(user_key, attempted_at) VALUES (?, ?)",
                [(key, now) for key in keys],
            )

        active_rows = con.execute(
            "SELECT keys FROM sessions WHERE provider=? AND ended=0",
            (provider,),
        ).fetchall()
        concurrent = sum(1 for (owned_keys,) in active_rows if set(owned_keys.split(",")) & set(keys))
        if max_concurrent > 0 and concurrent >= max_concurrent:
            return {"status": "concurrent"}

        remaining_sec = None
        chunk = 0
        if budget is not None:
            remaining_sec = max(0, budget - _spent_max(con, keys, day))
            if remaining_sec <= 0:
                return {"status": "limit", "remaining": 0}
            chunk = min(CHUNK_SEC, remaining_sec)

        try:
            con.execute(
                """INSERT INTO sessions
                   (session_id, keys, day, tier, grant_ts, last_seen_ts,
                    reserved_sec, ended, provider, provider_call_id, pending)
                   VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, 1)""",
                (session_id, ",".join(keys), day, tier, now, now, chunk, provider),
            )
        except sqlite3.IntegrityError:
            return {"status": "duplicate"}

        if chunk:
            _add(con, keys, day, chunk)
            remaining_sec -= chunk
        return {
            "status": "ok",
            "reserved": chunk,
            "remaining": remaining_sec,
        }


def activate_realtime(session_id: str, provider_call_id: str) -> bool:
    """Attach the provider call id and start the billable session clock."""
    if not _valid_provider_call_id("openai", provider_call_id):
        return False
    now = time.time()
    with _lock, _connect() as con:
        con.execute("BEGIN IMMEDIATE")
        cur = con.execute(
            """UPDATE sessions
               SET provider_call_id=?, pending=0, grant_ts=?, last_seen_ts=?
               WHERE session_id=? AND ended=0 AND pending=1 AND provider='openai'""",
            (provider_call_id, now, now, session_id),
        )
        return cur.rowcount == 1


def cancel_realtime(session_id: str) -> bool:
    """Cancel a pending provider reservation with a full (not rounded) refund."""
    with _lock, _connect() as con:
        con.execute("BEGIN IMMEDIATE")
        row = con.execute(
            """SELECT keys, day, reserved_sec FROM sessions
               WHERE session_id=? AND ended=0 AND pending=1""",
            (session_id,),
        ).fetchone()
        if not row:
            return False
        keys, day, reserved = row[0].split(","), row[1], int(row[2])
        if reserved:
            _add(con, keys, day, -reserved)
        con.execute(
            "UPDATE sessions SET reserved_sec=0, ended=1, pending=0 WHERE session_id=?",
            (session_id,),
        )
        return True


def queue_provider_hangup(provider: str, provider_call_id: str) -> bool:
    """Persist a validated provider call until its remote hangup is confirmed."""
    with _lock, _connect() as con:
        con.execute("BEGIN IMMEDIATE")
        return _queue_provider_hangup(con, provider, provider_call_id)


def confirm_provider_hangup(provider: str, provider_call_id: str) -> bool:
    """Forget a pending hangup only after the provider returned success/not-found."""
    if not _valid_provider_call_id(provider, provider_call_id):
        return False
    with _lock, _connect() as con:
        con.execute("BEGIN IMMEDIATE")
        cur = con.execute(
            """DELETE FROM provider_hangups
               WHERE provider=? AND provider_call_id=?""",
            (provider, provider_call_id),
        )
        if cur.rowcount:
            con.execute(
                """UPDATE sessions SET provider_call_id=NULL
                   WHERE provider=? AND provider_call_id=? AND ended=1""",
                (provider, provider_call_id),
            )
        return cur.rowcount > 0


def _owned(row_keys: str, request_keys) -> bool:
    return bool(set(row_keys.split(",")) & set(request_keys))


def heartbeat_owned(session_id: str, request_keys) -> dict:
    """Heartbeat a session only when the request identity owns it."""
    now = time.time()
    with _lock, _connect() as con:
        con.execute("BEGIN IMMEDIATE")
        row = con.execute(
            """SELECT keys, day, tier, grant_ts, reserved_sec, ended,
                      provider_call_id, pending, provider
               FROM sessions WHERE session_id=?""",
            (session_id,),
        ).fetchone()
        if not row:
            return {"status": "missing"}
        if not _owned(row[0], request_keys):
            return {"status": "forbidden"}
        if row[5] or row[7]:
            return {"status": "ended", "provider_call_id": row[6]}

        keys = row[0].split(",")
        day, tier, grant_ts, reserved = row[1], row[2], row[3], int(row[4])
        provider_call_id = row[6]
        budget = budget_for_provider(tier, row[8])

        if budget is None:
            con.execute(
                "UPDATE sessions SET last_seen_ts=? WHERE session_id=?",
                (now, session_id),
            )
            return {"status": "alive", "provider_call_id": provider_call_id}

        elapsed = now - grant_ts
        while reserved < elapsed + CHUNK_SEC:
            if _spent_max(con, keys, day) >= budget:
                break
            extension = min(CHUNK_SEC, budget - _spent_max(con, keys, day))
            _add(con, keys, day, extension)
            reserved += extension

        alive = reserved > elapsed
        con.execute(
            "UPDATE sessions SET last_seen_ts=?, reserved_sec=?, ended=? WHERE session_id=?",
            (now, reserved, 0 if alive else 1, session_id),
        )
        if not alive:
            _reconcile(con, keys, day, grant_ts, reserved, end_ts=now)
            _queue_provider_hangup(con, row[8], provider_call_id, queued_at=now)
        return {
            "status": "alive" if alive else "expired",
            "provider_call_id": provider_call_id,
        }


def end_owned(session_id: str, request_keys) -> dict:
    """End a session only when the request identity owns it."""
    now = time.time()
    with _lock, _connect() as con:
        con.execute("BEGIN IMMEDIATE")
        row = con.execute(
            """SELECT keys, day, grant_ts, reserved_sec, ended,
                      provider_call_id, pending, provider
               FROM sessions WHERE session_id=?""",
            (session_id,),
        ).fetchone()
        if not row:
            return {"status": "missing"}
        if not _owned(row[0], request_keys):
            return {"status": "forbidden"}
        if row[4]:
            return {"status": "ended", "provider_call_id": row[5]}

        keys, day, grant_ts, reserved = row[0].split(","), row[1], row[2], int(row[3])
        if row[6]:
            if reserved:
                _add(con, keys, day, -reserved)
        else:
            _reconcile(con, keys, day, grant_ts, reserved, end_ts=now)
        _queue_provider_hangup(con, row[7], row[5], queued_at=now)
        con.execute(
            """UPDATE sessions
               SET ended=1, pending=0, last_seen_ts=? WHERE session_id=?""",
            (now, session_id),
        )
        return {"status": "ended_now", "provider_call_id": row[5]}


def heartbeat(session_id: str) -> bool:
    """Keep a session alive: extend the reservation toward `elapsed + 1 chunk`,
    debiting the budget chunk by chunk. Returns True while alive, False once the
    budget is spent (caller should tear down) or the session is unknown/ended."""
    now = time.time()
    with _lock, _connect() as con:
        row = con.execute(
            "SELECT keys, day, tier, grant_ts, reserved_sec, ended FROM sessions WHERE session_id=?",
            (session_id,),
        ).fetchone()
        if not row or row[5]:
            return False
        keys = row[0].split(",")
        day, tier, grant_ts, reserved = row[1], row[2], row[3], int(row[4])
        budget = budget_for(tier)
        elapsed = now - grant_ts

        # Grow the reservation one chunk at a time until it covers elapsed + a
        # one-chunk lookahead, or the budget runs dry.
        while reserved < elapsed + CHUNK_SEC:
            if budget is not None and _spent_max(con, keys, day) >= budget:
                break
            _add(con, keys, day, CHUNK_SEC)
            reserved += CHUNK_SEC

        alive = reserved > elapsed  # could we cover the time already elapsed?
        con.execute(
            "UPDATE sessions SET last_seen_ts=?, reserved_sec=?, ended=? WHERE session_id=?",
            (now, reserved, 0 if alive else 1, session_id),
        )
        if not alive:
            _reconcile(con, keys, day, grant_ts, reserved, end_ts=now)
        return alive


def end(session_id: str) -> None:
    """Clean teardown: reconcile to actual elapsed time and refund the unused
    reservation. Idempotent."""
    now = time.time()
    with _lock, _connect() as con:
        row = con.execute(
            "SELECT keys, day, grant_ts, reserved_sec, ended FROM sessions WHERE session_id=?",
            (session_id,),
        ).fetchone()
        if not row or row[4]:
            return
        keys, day, grant_ts, reserved = row[0].split(","), row[1], row[2], int(row[3])
        _reconcile(con, keys, day, grant_ts, reserved, end_ts=now)
        con.execute("UPDATE sessions SET ended=1, last_seen_ts=? WHERE session_id=?", (now, session_id))


def sweep() -> list[str]:
    """Reap sessions that went silent (crash / closed without a beacon): bill
    their elapsed time, refund the rest, mark ended. Forfeits ≤ one chunk."""
    now = time.time()
    cutoff = now - REAP_AFTER_SEC
    pending_cutoff = now - PENDING_REAP_AFTER_SEC
    with _lock, _connect() as con:
        stale = con.execute(
            "SELECT session_id, keys, day, grant_ts, last_seen_ts, reserved_sec, "
            "provider_call_id, pending, provider FROM sessions "
            "WHERE ended=0 AND ("
            "  (pending=0 AND last_seen_ts < ?) OR "
            "  (pending=1 AND last_seen_ts < ?)"
            ")",
            (cutoff, pending_cutoff),
        ).fetchall()
        for (
            session_id,
            keys_s,
            day,
            grant_ts,
            _last_seen,
            reserved,
            provider_call_id,
            pending,
            provider,
        ) in stale:
            if pending:
                if reserved:
                    _add(con, keys_s.split(","), day, -int(reserved))
            else:
                # A client that never heartbeats still consumed the call until
                # the server-side sweep terminated it. Bill that elapsed time,
                # capped at the already-reserved chunk, instead of refunding it.
                _reconcile(
                    con,
                    keys_s.split(","),
                    day,
                    grant_ts,
                    int(reserved),
                    end_ts=now,
                )
            _queue_provider_hangup(con, provider, provider_call_id, queued_at=now)
            con.execute("UPDATE sessions SET ended=1 WHERE session_id=?", (session_id,))
        if stale:
            logger.debug("swept %d stale session(s)", len(stale))
        pending_rows = con.execute(
            """SELECT provider, provider_call_id FROM provider_hangups
               ORDER BY queued_at, provider_call_id"""
        ).fetchall()
        return [
            provider_call_id
            for provider, provider_call_id in pending_rows
            if _valid_provider_call_id(provider, provider_call_id)
        ]


def _reconcile(con, keys, day: str, grant_ts: float, reserved: int, end_ts: float) -> None:
    """Refund reserved-but-unused time. Bill elapsed rounded up to a chunk,
    capped at what was reserved."""
    elapsed = max(0.0, end_ts - grant_ts)
    billed = min(reserved, int(math.ceil(elapsed / CHUNK_SEC) * CHUNK_SEC))
    refund = reserved - billed
    if refund > 0:
        _add(con, keys, day, -refund)
