"""Server settings migration tests."""

from __future__ import annotations

import json

from ilock_server.config import DEFAULTS, Config
from ilock_server.db import Database


def test_enrollment_key_is_not_a_default_setting():
    assert "enrollment_key" not in DEFAULTS


def test_legacy_enrollment_key_setting_is_removed(tmp_path):
    db = Database(tmp_path / "ilock.db")
    try:
        db.execute(
            "INSERT INTO settings(key, value) VALUES ('enrollment_key', ?)",
            (json.dumps("legacy-key"),),
        )
        cfg = Config(db)
        assert cfg.get("enrollment_key") is None
        row = db.query_one("SELECT value FROM settings WHERE key = 'enrollment_key'")
        assert row is None
    finally:
        db.close()
