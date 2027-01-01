"""Persistent server settings with defaults."""

from __future__ import annotations

import json
import uuid
from typing import Any

from .security import hash_password

DEFAULT_UNLOCK_PASSWORD = "123456"
# Release sources for this project's OTA updates. The private signing key lives
# only on the publisher's machine; fresh servers are prefilled with the public
# key and manifest URLs. OTA is silent and always on: there is no admin UI for
# it and it is never announced, so it must not depend on administrator action.
#
# The bare-IP mirror is primary: the Netlify site is kept as the backup source
# but its free bandwidth quota cannot be relied on. The manifest is signed, so
# plain HTTP on the IP still authenticates every artifact (see ota.py).
DEFAULT_OTA_MANIFEST_URL = "http://123.56.69.24/iLock/manifest.json"
LEGACY_OTA_MANIFEST_URL = "https://xxtsoft.top/support/iLock/manifest.json"
DEFAULT_OTA_FALLBACK_MANIFEST_URL = LEGACY_OTA_MANIFEST_URL
DEFAULT_OTA_PUBLIC_KEY = "DYAdfeKFbZ6UtRoHPdMejZM2oyOLxVATELQE7BhUUG0="

DEFAULTS: dict[str, Any] = {
    # Stable identity of this server installation. Student agents use it to
    # recognise their own server (e.g. after its LAN address changes).
    "server_id": "",
    "timezone": "Asia/Shanghai",
    "unlock_password_hash": "",
    "unlock_duration_minutes": 15,
    "offline_timeout_seconds": 25,
    # A disconnect is announced only after the device has stayed offline for
    # this long, and the same delay is required before a reconnect ends the
    # alerting episode. Short flapping therefore produces no notifications.
    "offline_alert_grace_seconds": 30,
    "web_monitor_enabled": True,
    "blocklist": [],
    "blocklist_updated_at": "",
    "public_server_url": "",
    # OTA release sources (bare-IP mirror with the Netlify site as fallback).
    # Silent and always on: enabled by default, no admin UI, never announced
    # to teachers or students.
    "ota_enabled": True,
    "ota_manifest_url": DEFAULT_OTA_MANIFEST_URL,
    "ota_fallback_manifest_url": DEFAULT_OTA_FALLBACK_MANIFEST_URL,
    "ota_channel": "stable",
    "ota_public_key": DEFAULT_OTA_PUBLIC_KEY,
    "ota_interval_minutes": 10,
    # When enabled, OTA downloads the signed packages and applies the server
    # update (the launcher rolls back on failure). Disable for manual updates.
    "ota_auto_apply": True,
    "ota_state": {},
    "lock_personalization": False,
    "global_wallpaper": "",
    "global_wallpaper_rev": "",
    "global_wallpaper_name": "",
    "screen_interval_ms": 1500,
    "screen_width": 480,
    "screen_quality": 42,
    "admin_session_days": 7,
    "max_upload_bytes": 5 * 1024 * 1024,
}

# Settings that are safe to send to clients (never secrets).
CLIENT_SETTING_KEYS = [
    "timezone", "web_monitor_enabled", "blocklist",
    "lock_personalization", "global_wallpaper", "global_wallpaper_rev", "global_wallpaper_name",
]


class Config:
    """JSON encoded key/value settings backed by the ``settings`` table."""

    def __init__(self, db):
        self.db = db
        # Enrollment keys were removed: clients now join without one. Drop any
        # stale key left behind by an older version so it is never reused.
        self.db.execute("DELETE FROM settings WHERE key = 'enrollment_key'")
        # The lock-screen notice setting was removed entirely; drop the stale
        # row so it is never shipped to clients again.
        self.db.execute("DELETE FROM settings WHERE key IN ('lock_notice', 'school_name')")
        # Before 0.2.4 there was no fallback source setting. Use its absence as
        # the marker for the one-time move off the old Netlify default, so an
        # explicit later choice of the old URL is not undone on every restart.
        legacy_install = self.db.query_one(
            "SELECT value FROM settings WHERE key = 'ota_fallback_manifest_url'"
        ) is None
        self._ensure_defaults()
        if legacy_install and str(self.get("ota_manifest_url") or "").strip() == LEGACY_OTA_MANIFEST_URL:
            self.set("ota_manifest_url", DEFAULT_OTA_MANIFEST_URL)
        # OTA is silent and always on with no admin UI to re-enable it, so a
        # stored "disabled" value from an older version must not persist.
        if not self.get("ota_enabled"):
            self.set("ota_enabled", True)
        if not str(self.get("server_id") or "").strip():
            self.set("server_id", uuid.uuid4().hex)

    def _ensure_defaults(self) -> None:
        for key, value in DEFAULTS.items():
            row = self.db.query_one("SELECT value FROM settings WHERE key = ?", (key,))
            if row is None:
                if key == "unlock_password_hash":
                    # First-run default: students may unlock with 123456.
                    value = hash_password(DEFAULT_UNLOCK_PASSWORD)
                self.db.execute(
                    "INSERT INTO settings(key, value) VALUES (?, ?)",
                    (key, json.dumps(value, ensure_ascii=False)),
                )

    def get(self, key: str, default: Any = None) -> Any:
        row = self.db.query_one("SELECT value FROM settings WHERE key = ?", (key,))
        if row is None:
            return DEFAULTS.get(key, default)
        try:
            return json.loads(row["value"])
        except Exception:
            return DEFAULTS.get(key, default)

    def set(self, key: str, value: Any) -> None:
        self.db.execute(
            "INSERT INTO settings(key, value) VALUES (?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (key, json.dumps(value, ensure_ascii=False)),
        )

    def all(self) -> dict[str, Any]:
        out = dict(DEFAULTS)
        for row in self.db.query("SELECT key, value FROM settings"):
            try:
                out[row["key"]] = json.loads(row["value"])
            except Exception:
                pass
        return out
