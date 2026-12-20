"""Tiny SQLite wrapper used by the server."""

from __future__ import annotations

import sqlite3
import threading
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterable

SCHEMA = """
CREATE TABLE IF NOT EXISTS settings(
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS admins(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    avatar TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions(
    token_hash TEXT PRIMARY KEY,
    admin_id INTEGER NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS devices(
    id TEXT PRIMARY KEY,
    secret_hash TEXT NOT NULL,
    machine_id TEXT,
    name TEXT NOT NULL,
    hostname TEXT,
    username TEXT,
    os_info TEXT,
    ip TEXT,
    local_ips TEXT,
    client_version TEXT,
    online INTEGER NOT NULL DEFAULT 0,
    connected_at TEXT,
    last_seen TEXT,
    first_seen TEXT NOT NULL,
    override_state TEXT,
    override_until TEXT,
    override_set_at TEXT,
    reported_locked INTEGER,
    reported_reason TEXT,
    reported_at TEXT,
    info TEXT,
    expect_offline_until TEXT,
    expect_offline_reason TEXT,
    disabled INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_devices_machine ON devices(machine_id);

CREATE TABLE IF NOT EXISTS schedules(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    days TEXT NOT NULL,
    start_time TEXT NOT NULL,
    end_time TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    device_ids TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    type TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'info',
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    device_id TEXT,
    data TEXT,
    notify INTEGER NOT NULL DEFAULT 0,
    read INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_events_id_ts ON events(id, ts);
CREATE INDEX IF NOT EXISTS idx_events_device ON events(device_id, id);

CREATE TABLE IF NOT EXISTS messages(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    level TEXT NOT NULL DEFAULT 'info',
    device_ids TEXT,
    delivered INTEGER NOT NULL DEFAULT 0
);

-- One row per target device. A row stays unacknowledged until the agent
-- confirms receipt, so messages sent while a client is offline (or while its
-- WebSocket is silently dead) are replayed as soon as it reconnects.
CREATE TABLE IF NOT EXISTS message_deliveries(
    message_id INTEGER NOT NULL,
    device_id TEXT NOT NULL,
    delivered_at TEXT,
    acked_at TEXT,
    PRIMARY KEY (message_id, device_id)
);
CREATE INDEX IF NOT EXISTS idx_message_deliveries_device ON message_deliveries(device_id, message_id);
"""


class Database:
    def __init__(self, path: str | Path):
        self.path = str(path)
        Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self.conn = sqlite3.connect(self.path, check_same_thread=False, timeout=15.0)
        self.conn.row_factory = sqlite3.Row
        with self._lock:
            self.conn.execute("PRAGMA journal_mode=WAL")
            self.conn.execute("PRAGMA synchronous=NORMAL")
            self.conn.execute("PRAGMA foreign_keys=ON")
            self.conn.executescript(SCHEMA)
            # Older databases predate the admin avatar column; add it in place.
            columns = {row["name"] for row in self.conn.execute("PRAGMA table_info(admins)").fetchall()}
            if "avatar" not in columns:
                self.conn.execute("ALTER TABLE admins ADD COLUMN avatar TEXT NOT NULL DEFAULT ''")
            device_columns = {row["name"] for row in self.conn.execute("PRAGMA table_info(devices)").fetchall()}
            if "local_ips" not in device_columns:
                self.conn.execute("ALTER TABLE devices ADD COLUMN local_ips TEXT")
            self.conn.commit()

    def execute(self, sql: str, params: Iterable[Any] = ()) -> sqlite3.Cursor:
        with self._lock:
            cur = self.conn.execute(sql, tuple(params))
            self.conn.commit()
            return cur

    def executemany(self, sql: str, seq: Iterable[Iterable[Any]]) -> None:
        with self._lock:
            self.conn.executemany(sql, [tuple(p) for p in seq])
            self.conn.commit()

    @contextmanager
    def transaction(self):
        """Run a group of SQL statements on the shared connection atomically.

        Callers must execute through the yielded connection; the regular
        ``execute``/``executemany`` helpers commit each statement immediately,
        so mixing them inside this block would break the transaction.
        """
        with self._lock:
            try:
                yield self.conn
                self.conn.commit()
            except Exception:
                self.conn.rollback()
                raise

    def query(self, sql: str, params: Iterable[Any] = ()) -> list[sqlite3.Row]:
        with self._lock:
            return self.conn.execute(sql, tuple(params)).fetchall()

    def query_one(self, sql: str, params: Iterable[Any] = ()) -> sqlite3.Row | None:
        with self._lock:
            return self.conn.execute(sql, tuple(params)).fetchone()

    def close(self) -> None:
        with self._lock:
            try:
                self.conn.close()
            except Exception:
                pass
