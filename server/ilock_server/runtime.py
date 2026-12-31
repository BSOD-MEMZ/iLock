"""Core runtime: device connections, admin connections, lock evaluation,
notifications and command dispatch.

Everything that mutates connection state runs on the asyncio event loop.
SQLite calls are short and synchronous.
"""

from __future__ import annotations

import asyncio
import ipaddress
import json
import logging
import time
from collections import defaultdict
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

from . import schedule_engine
from .blocklist import host_matches, normalize_host, normalize_patterns
from .config import Config
from .db import Database
from .lock_state import (
    compute_lock,
    override_expired,
    parse_id_list,
    payload_for_client,
    relevant_schedules,
)
from .security import hash_token, new_device_secret, new_token, offline_unlock_verifier, safe_compare, verify_password
from .timeutil import get_zone, iso, iso_opt, parse_iso, utcnow

log = logging.getLogger("ilock.runtime")

EVENT_SEVERITIES = {"info", "warning", "danger"}

# OTA is silent by design: update-related events are recorded for the server
# log but never pushed to, or listed in, the admin panel — teachers must not
# learn that updates exist. Covers events imported from older backups too.
HIDDEN_EVENT_TYPES = frozenset({
    "ota_available",
    "ota_config",
    "client_update_failed",
    "server_update_apply",
})

# Human readable labels used inside alert bodies.
SOURCE_LABELS = {"history": "浏览器历史记录", "dns": "DNS 缓存", "window": "窗口标题"}

# High-risk actions a student can trigger from the resident client. Each one is
# gated by the current lock-screen password and always leaves a notify-level
# event for the administrator, even when the password is correct. The event is
# recorded at authorization time because the client may be gone immediately
# afterwards (tray exit / uninstall).
DEVICE_ACTIONS = {
    "exit": {
        "event": "client_exit",
        "title": "学生机退出了 iLock",
        "severity": "warning",
        "body": "{name} 使用当前锁屏密码退出了 iLock 学生端；设备将离线，锁屏计划暂时失效。",
    },
    "uninstall": {
        "event": "client_uninstall",
        "title": "学生机正在卸载 iLock",
        "severity": "danger",
        "body": "{name} 使用当前锁屏密码确认卸载 iLock 学生端；卸载后将不再受控，请确认是否本人操作。",
    },
}


@dataclass
class DeviceConn:
    device_id: str
    ws: Any
    ip: str | None = None
    version: str | None = None
    last_seen: float = field(default_factory=time.monotonic)
    connected_at: float = field(default_factory=time.monotonic)
    screen_active: bool = False
    last_state_report: dict | None = None
    lock_since: float = field(default_factory=time.monotonic)
    # New agents acknowledge teacher messages so the server can replay a
    # message whose socket send succeeded but never reached the client.
    message_ack: bool = False
    # The agent advertises silent-update support in hello.
    client_update: bool = False


@dataclass(eq=False)
class AdminConn:
    ws: Any
    admin_id: int
    username: str
    subscribed: set[str] = field(default_factory=set)


@dataclass
class PendingUnlock:
    request_id: str
    conn: DeviceConn
    future: asyncio.Future


def _row_dict(row) -> dict:
    return dict(row) if row is not None else {}


def _clean_ip_list(raw) -> list[str] | None:
    """Validate a client-reported local-IP list (None when the field is absent).

    A student machine can have several active adapters (Wi-Fi + Ethernet, plus
    virtual adapters). The server keeps these only as informational data; the
    device identity is still its device id / secret / machine id.
    """
    if not isinstance(raw, list):
        return None
    out: list[str] = []
    for item in raw[:32]:
        if not isinstance(item, str):
            continue
        try:
            addr = ipaddress.ip_address(item.strip())
        except ValueError:
            continue
        if addr.is_loopback or addr.is_link_local or addr.is_unspecified or addr.is_multicast:
            continue
        text = str(addr)
        if text not in out:
            out.append(text)
    return out


def _json_ip_list(raw) -> list[str]:
    try:
        data = json.loads(raw) if raw else []
    except Exception:
        return []
    if not isinstance(data, list):
        return []
    return [str(item) for item in data if isinstance(item, str)]


class Runtime:
    def __init__(self, db: Database, cfg: Config, data_dir: Path, downloads_dir: Path | None = None):
        self.db = db
        self.cfg = cfg
        self.data_dir = Path(data_dir)
        self.downloads_dir = Path(downloads_dir) if downloads_dir else (self.data_dir.parent / "static" / "downloads")
        self.connections: dict[str, DeviceConn] = {}
        self.admins: set[AdminConn] = set()
        self.pending_unlocks: dict[str, PendingUnlock] = {}
        self._last_lock_payload: dict[str, str] = {}
        self._last_ping = 0.0
        self._ticker_task: asyncio.Task | None = None
        self._web_alert_seen: dict[tuple[str, str, str], float] = {}
        self._tamper_seen: dict[str, float] = {}
        self._lock_state_since: dict[str, float] = {}
        self._unlock_request_seen: dict[str, float] = {}
        self._unlock_resolving: set[int] = set()
        # Offline-alert debounce: (a) wait for a grace period after a socket
        # closes before announcing it, (b) while an offline announcement is
        # unresolved, ignore further flaps until the device has stayed online
        # for the same grace period. The device's online flag is still updated
        # immediately; only the admin-visible event is debounced.
        self._offline_pending: dict[str, asyncio.Task] = {}
        self._offline_episode: dict[str, dict[str, Any]] = {}
        self._online_recovery: dict[str, asyncio.Task] = {}
        # Failed unlock-password timestamps, keyed by device id. Keeping this
        # on the device (not the WebSocket connection) means reconnecting no
        # longer resets the brute-force throttle.
        self._unlock_rate: dict[str, list[float]] = {}
        self._accident_seen: dict[str, float] = {}
        # Short-lived, per-device authorizations for a privileged local
        # uninstall service. Keyed by token hash; no token is ever stored in
        # plain text or sent to the browser.
        self._uninstall_tokens: dict[str, dict[str, Any]] = {}
        # Short-lived client-update authorizations for the privileged local
        # update helper. Tokens are bound to a device and a release version.
        self._client_update_tokens: dict[str, dict[str, Any]] = {}
        self._screen_subs: dict[str, set[AdminConn]] = defaultdict(set)
        self._stopping = False
        self.started_at = utcnow()

    # ------------------------------------------------------------------ utils
    @property
    def tz(self):
        return get_zone(str(self.cfg.get("timezone", "Asia/Shanghai")))

    def now(self) -> datetime:
        return utcnow()

    def client_config(self) -> dict[str, Any]:
        schedules = self.list_schedules()
        global_wallpaper = None
        stored = str(self.cfg.get("global_wallpaper") or "")
        if stored and (self.data_dir / stored).is_file():
            rev = str(self.cfg.get("global_wallpaper_rev") or "")
            global_wallpaper = {
                "url": f"/api/global-wallpaper?v={rev}",
                "version": rev,
                "filename": stored,
                "name": str(self.cfg.get("global_wallpaper_name") or stored),
            }
        client_schedules = []
        for s in schedules:
            # deviceIds lets an offline agent filter its cached schedules to
            # the ones that actually apply to it. Without this field every
            # device would enforce every device-bound schedule while offline.
            bound = parse_id_list(s.get("device_ids"))
            client_schedules.append({
                "id": s["id"],
                "name": s["name"],
                "days": sorted(schedule_engine.parse_days(s["days"])),
                "startTime": s["start_time"],
                "endTime": s["end_time"],
                "enabled": bool(s["enabled"]),
                "deviceIds": sorted(bound) if bound is not None else None,
            })
        return {
            "schedules": client_schedules,
            "timezone": self.cfg.get("timezone", "Asia/Shanghai"),
            "webMonitor": {
                "enabled": bool(self.cfg.get("web_monitor_enabled", True)),
                "patterns": list(self.cfg.get("blocklist", []) or []),
            },
            "lockPersonalization": bool(self.cfg.get("lock_personalization", False)),
            "globalWallpaper": global_wallpaper,
            "unlockEnabled": bool(self.cfg.get("unlock_password_hash", "")),
            "offlineUnlock": offline_unlock_verifier(self.cfg.get("unlock_password_hash", "")),
            "unlockDurationMinutes": int(self.cfg.get("unlock_duration_minutes", 15) or 15),
            "serverTime": iso(self.now()),
        }

    async def restart_screen_streams(self) -> None:
        """Re-apply screen stream settings to streams that are already running."""
        for device_id, conn in list(self.connections.items()):
            if conn.screen_active:
                await self._send(conn, {"type": "screen:stop"})
                conn.screen_active = False
                await self._send_screen_control(device_id, True)

    # -------------------------------------------------------------- schedules
    @staticmethod
    def _schedule_row_to_public(row, next_start: str | None = None, active: bool = False) -> dict[str, Any]:
        days = schedule_engine.parse_days(row["days"])
        device_ids = None
        try:
            if row["device_ids"]:
                parsed = json.loads(row["device_ids"])
                if parsed:
                    device_ids = [str(i) for i in parsed]
        except Exception:
            device_ids = None
        return {
            "id": row["id"],
            "name": row["name"],
            "days": sorted(days),
            "startTime": row["start_time"],
            "endTime": row["end_time"],
            "enabled": bool(row["enabled"]),
            "deviceIds": device_ids,
            "nextStart": next_start,
            "active": active,
            "createdAt": row["created_at"],
            "updatedAt": row["updated_at"],
        }

    def list_schedules(self) -> list[dict[str, Any]]:
        """Schedules in engine format (plus no UI extras). Used by evaluation."""
        rows = self.db.query("SELECT * FROM schedules ORDER BY id")
        return [dict(r) for r in rows]

    def schedules_public(self) -> list[dict[str, Any]]:
        now = self.now()
        tz = self.tz
        local_now = now.astimezone(tz)
        rows = self.db.query("SELECT * FROM schedules ORDER BY id")
        out = []
        for row in rows:
            d = dict(row)
            enabled = bool(d["enabled"])
            next_start = None
            active = False
            if enabled:
                wins = schedule_engine.active_windows([d], local_now, tz)
                active = bool(wins)
                if not active:
                    w = schedule_engine.next_window_start([d], local_now, tz)
                    next_start = iso_opt(w.starts_at) if w else None
                else:
                    next_start = iso_opt(max(w.ends_at for w in wins))
            out.append(self._schedule_row_to_public(row, next_start, active))
        return out

    def remove_stale_override(self, device: dict) -> dict:
        """Clear an expired manual override and return the (possibly updated) device."""
        schedules = self.list_schedules()
        tz = self.tz
        now = self.now()
        if not device.get("override_state"):
            return device
        relevant = relevant_schedules(schedules, device)
        if not override_expired(device, relevant, now, tz):
            return device
        self.db.execute(
            "UPDATE devices SET override_state = NULL, override_until = NULL, override_set_at = NULL WHERE id = ?",
            (device["id"],),
        )
        updated = dict(device)
        updated.update(override_state=None, override_until=None, override_set_at=None)
        return updated

    # ---------------------------------------------------------------- devices
    def device_public(self, row, schedules: list[dict] | None = None) -> dict[str, Any]:
        device = self.remove_stale_override(dict(row)) if row["override_state"] else dict(row)
        if schedules is None:
            schedules = self.list_schedules()
        state = compute_lock(device, schedules, self.now(), self.tz)
        info = {}
        try:
            info = json.loads(device.get("info") or "{}")
        except Exception:
            info = {}
        conn = self.connections.get(device["id"])
        payload = {
            "id": device["id"],
            "name": device["name"],
            "hostname": device.get("hostname"),
            "username": device.get("username"),
            "osInfo": device.get("os_info"),
            "ip": device.get("ip"),
            "localIps": _json_ip_list(device.get("local_ips")),
            "clientVersion": device.get("client_version"),
            "machineId": device.get("machine_id"),
            "online": bool(conn is not None),
            "connectedAt": device.get("connected_at") if conn is not None else None,
            "lastSeen": device.get("last_seen"),
            "firstSeen": device.get("first_seen"),
            "disabled": bool(device.get("disabled")),
            "reportedLocked": None if device.get("reported_locked") is None else bool(device["reported_locked"]),
            "reportedReason": device.get("reported_reason"),
            "reportedAt": device.get("reported_at"),
            "expectOfflineUntil": device.get("expect_offline_until"),
            "expectOfflineReason": device.get("expect_offline_reason"),
            "info": info,
            "lock": payload_for_client(state),
        }
        return payload

    def get_device_row(self, device_id: str):
        return self.db.query_one("SELECT * FROM devices WHERE id = ?", (device_id,))

    def device_public_by_id(self, device_id: str) -> dict | None:
        row = self.get_device_row(device_id)
        if row is None:
            return None
        return self.device_public(row)

    async def push_device(self, device_id: str) -> None:
        payload = self.device_public_by_id(device_id)
        if payload is None:
            return
        await self.broadcast_admin({"type": "device", "device": payload})

    async def broadcast_admin(self, msg: dict) -> None:
        dead = []
        for admin in list(self.admins):
            try:
                await admin.ws.send_json(msg)
            except Exception:
                dead.append(admin)
        for admin in dead:
            await self.drop_admin(admin)

    async def drop_admin(self, admin: AdminConn | None) -> None:
        if admin is None:
            return
        if admin in self.admins:
            self.admins.discard(admin)
        for device_id in list(admin.subscribed):
            subs = self._screen_subs.get(device_id)
            if subs and admin in subs:
                subs.discard(admin)
                if not subs:
                    self._screen_subs.pop(device_id, None)
                    await self._send_screen_control(device_id, False)
        admin.subscribed.clear()

    def forget_device(self, device_id: str) -> None:
        """Drop per-device in-memory state after a device record is deleted."""
        self._cancel_offline_pending(device_id)
        self._cancel_online_recovery(device_id)
        self._offline_episode.pop(device_id, None)
        self._screen_subs.pop(device_id, None)
        for admin in list(self.admins):
            admin.subscribed.discard(device_id)
        self._last_lock_payload.pop(device_id, None)
        self._lock_state_since.pop(device_id, None)
        self._tamper_seen.pop(device_id, None)
        self._unlock_request_seen.pop(device_id, None)
        self._accident_seen.pop(device_id, None)
        self._unlock_rate.pop(device_id, None)
        stale = [key for key in self._web_alert_seen if key and key[0] == device_id]
        for key in stale:
            self._web_alert_seen.pop(key, None)

    # -------------------------------------------------- offline debounce
    @staticmethod
    def _cancel_task(tasks: dict[str, asyncio.Task], device_id: str) -> bool:
        task = tasks.pop(device_id, None)
        if task is not None and not task.done():
            task.cancel()
        return task is not None

    def _cancel_offline_pending(self, device_id: str) -> bool:
        return self._cancel_task(self._offline_pending, device_id)

    def _cancel_online_recovery(self, device_id: str) -> bool:
        return self._cancel_task(self._online_recovery, device_id)

    def _cancel_offline_tasks(self) -> None:
        for tasks in (self._offline_pending, self._online_recovery):
            for task in list(tasks.values()):
                if not task.done():
                    task.cancel()
            tasks.clear()
        self._offline_episode.clear()

    def _offline_grace_seconds(self) -> float:
        raw = self.cfg.get("offline_alert_grace_seconds", 30)
        try:
            value = float(raw)
        except (TypeError, ValueError):
            value = 30.0
        return max(0.0, min(value, 3600.0))

    def _schedule_offline_alert(self, device_id: str) -> None:
        if device_id in self._offline_episode or device_id in self._offline_pending:
            return
        self._offline_pending[device_id] = asyncio.create_task(
            self._offline_alert_after(device_id), name=f"offline-alert-{device_id}"
        )

    async def _offline_alert_after(self, device_id: str) -> None:
        try:
            await asyncio.sleep(self._offline_grace_seconds())
        except asyncio.CancelledError:
            return
        self._offline_pending.pop(device_id, None)
        # The device may have reconnected while this task was sleeping. That
        # reconnect normally cancels the task; this is a second guard for the
        # race where the reconnect lands at the same loop tick.
        if self.connections.get(device_id) is not None:
            return
        row = self.get_device_row(device_id)
        if row is None or row["disabled"]:
            return
        self._offline_episode[device_id] = {"eventId": None, "alertedAt": iso(self.now())}
        event = await self.add_event(
            "device_offline",
            "学生机已离线",
            f"{row['name']} 与服务器断开连接，请检查网络或设备状态。",
            "warning",
            device_id,
            {"expected": False, "lastSeen": row["last_seen"]},
            notify=True,
        )
        self._offline_episode[device_id]["eventId"] = event["id"]

    def _schedule_online_recovery(self, device_id: str) -> None:
        if device_id not in self._offline_episode:
            return
        self._cancel_online_recovery(device_id)
        self._online_recovery[device_id] = asyncio.create_task(
            self._online_recovery_after(device_id), name=f"online-recovery-{device_id}"
        )

    async def _online_recovery_after(self, device_id: str) -> None:
        try:
            await asyncio.sleep(self._offline_grace_seconds())
        except asyncio.CancelledError:
            return
        self._online_recovery.pop(device_id, None)
        if self.connections.get(device_id) is None:
            return
        self._offline_episode.pop(device_id, None)
        row = self.get_device_row(device_id)
        if row is None:
            return
        await self._emit_device_online(device_id, row, False)

    async def _emit_device_online(self, device_id: str, row, first_time: bool) -> None:
        await self.add_event(
            "device_online",
            "学生机已上线" if not first_time else "新学生机已加入",
            f"{row['name']}（{row['ip'] or '未知 IP'}）已连接到服务器。",
            "info",
            device_id,
            {"name": row["name"], "ip": row["ip"], "version": row["client_version"]},
        )

    # ----------------------------------------------------------------- events
    async def add_event(
        self,
        type_: str,
        title: str,
        body: str = "",
        severity: str = "info",
        device_id: str | None = None,
        data: dict | None = None,
        notify: bool = False,
    ) -> dict[str, Any]:
        if severity not in EVENT_SEVERITIES:
            severity = "info"
        ts = iso(self.now())
        cur = self.db.execute(
            "INSERT INTO events(ts, type, severity, title, body, device_id, data, notify, read) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)",
            (ts, type_, severity, title, body, device_id, json.dumps(data, ensure_ascii=False) if data else None, 1 if notify else 0),
        )
        event = {
            "id": cur.lastrowid,
            "ts": ts,
            "type": type_,
            "severity": severity,
            "title": title,
            "body": body,
            "deviceId": device_id,
            "data": data or None,
            "notify": bool(notify),
            "read": False,
        }
        if type_ not in HIDDEN_EVENT_TYPES:
            await self.broadcast_admin({"type": "event", "event": event})
        return event

    @staticmethod
    def event_public(row) -> dict[str, Any]:
        data = None
        try:
            data = json.loads(row["data"]) if row["data"] else None
        except Exception:
            data = None
        return {
            "id": row["id"],
            "ts": row["ts"],
            "type": row["type"],
            "severity": row["severity"],
            "title": row["title"],
            "body": row["body"],
            "deviceId": row["device_id"],
            "data": data,
            "notify": bool(row["notify"]),
            "read": bool(row["read"]),
        }

    def pending_unlock_requests(self, limit: int = 50) -> list[dict[str, Any]]:
        """Unlock requests awaiting an administrator decision, oldest first."""
        rows = self.db.query(
            "SELECT * FROM events WHERE type = 'unlock_request' ORDER BY id DESC LIMIT 200"
        )
        out: list[dict[str, Any]] = []
        for row in rows:
            event = self.event_public(row)
            if ((event.get("data") or {}).get("status")) == "pending":
                out.append(event)
                if len(out) >= limit:
                    break
        out.reverse()
        return out

    def _unlock_request_stale_reason(self, device_id: str | None,
                                     schedules: list[dict] | None = None,
                                     now: datetime | None = None) -> str | None:
        """Why a pending request can no longer be fulfilled, or None if current.

        A request belongs to one locked episode. As soon as the device has
        unlocked again (schedule boundary, password, remote unlock, accident,
        ...), approving it would have no meaning, so it is expired.
        """
        if not device_id:
            return "device_missing"
        row = self.get_device_row(device_id)
        if row is None:
            return "device_missing"
        if schedules is None:
            schedules = self.list_schedules()
        if now is None:
            now = self.now()
        device = self.remove_stale_override(dict(row)) if row["override_state"] else dict(row)
        if not compute_lock(device, schedules, now, self.tz).locked:
            return "unlocked"
        return None

    async def _expire_unlock_event(self, event_id: int, reason: str,
                                   force: bool = False) -> dict[str, Any] | None:
        """Mark one pending request expired, unless it is being decided now."""
        if not force and event_id in self._unlock_resolving:
            return None
        row = self.db.query_one("SELECT * FROM events WHERE id = ?", (event_id,))
        if row is None or row["type"] != "unlock_request":
            return None
        event = self.event_public(row)
        data = dict(event.get("data") or {})
        if data.get("status") != "pending":
            return event
        data["status"] = "expired"
        data["expiredAt"] = iso(self.now())
        data["expiredReason"] = reason
        return await self.update_event(event_id, data)

    async def expire_unlock_requests_for_device(self, device_id: str | None,
                                                reason: str = "unlocked") -> int:
        """Expire every pending request for a device that just unlocked."""
        if not device_id:
            return 0
        rows = self.db.query(
            "SELECT * FROM events WHERE type = 'unlock_request' AND device_id = ? ORDER BY id DESC LIMIT 200",
            (device_id,),
        )
        expired = 0
        for row in rows:
            event = self.event_public(row)
            if ((event.get("data") or {}).get("status")) != "pending":
                continue
            updated = await self._expire_unlock_event(event["id"], reason)
            if updated and (updated.get("data") or {}).get("status") == "expired":
                expired += 1
        return expired

    async def expire_stale_unlock_requests(self) -> int:
        """Expire pending requests whose device is no longer locked."""
        pending = self.pending_unlock_requests(limit=200)
        if not pending:
            return 0
        schedules = self.list_schedules()
        now = self.now()
        expired = 0
        for event in pending:
            reason = self._unlock_request_stale_reason(event.get("deviceId"), schedules, now)
            if reason is None:
                continue
            updated = await self._expire_unlock_event(event["id"], reason)
            if updated and (updated.get("data") or {}).get("status") == "expired":
                expired += 1
        return expired

    async def update_event(self, event_id: int, data: dict[str, Any] | None = None,
                           read: bool | None = None) -> dict[str, Any] | None:
        row = self.db.query_one("SELECT * FROM events WHERE id = ?", (event_id,))
        if row is None:
            return None
        current = self.event_public(row)
        next_data = data if data is not None else current.get("data")
        next_read = int(row["read"]) if read is None else (1 if read else 0)
        self.db.execute(
            "UPDATE events SET data = ?, read = ? WHERE id = ?",
            (json.dumps(next_data, ensure_ascii=False) if next_data else None, next_read, event_id),
        )
        updated = self.db.query_one("SELECT * FROM events WHERE id = ?", (event_id,))
        event = self.event_public(updated)
        unread = self.db.query_one("SELECT COUNT(*) AS c FROM events WHERE notify = 1 AND read = 0")
        await self.broadcast_admin({
            "type": "event_updated",
            "event": event,
            "unreadCount": int(unread["c"]) if unread else 0,
        })
        return event

    async def resolve_unlock_request(self, event_id: int, action: str,
                                     actor: str = "admin") -> tuple[dict[str, Any] | None, str | None]:
        """Allow or deny a pending unlock request.

        Returns ``(event, error)`` where ``error`` is one of ``not_found``,
        ``already_handled``, ``device_missing`` or ``busy``.
        """
        row = self.db.query_one("SELECT * FROM events WHERE id = ?", (event_id,))
        if row is None or row["type"] != "unlock_request":
            return None, "not_found"
        event = self.event_public(row)
        data = dict(event.get("data") or {})
        if data.get("status") != "pending":
            return event, "already_handled"
        if event_id in self._unlock_resolving:
            return event, "busy"
        self._unlock_resolving.add(event_id)
        try:
            device_id = row["device_id"]
            stale = self._unlock_request_stale_reason(device_id)
            if stale == "unlocked":
                expired = await self._expire_unlock_event(event_id, stale, force=True)
                return expired or event, "expired"
            if action == "allow" and stale == "device_missing":
                return event, "device_missing"
            if action == "allow":
                await self.command("unlock", [device_id], None, actor)
            else:
                conn = self.connections.get(device_id) if device_id else None
                if conn is not None:
                    await self._send(conn, {
                        "type": "unlock:request:decision",
                        "requestId": data.get("requestId"),
                        "allowed": False,
                        "actor": actor,
                    })
            data["status"] = "allowed" if action == "allow" else "denied"
            data["resolvedAt"] = iso(self.now())
            data["resolvedBy"] = actor
            updated = await self.update_event(event_id, data, True)
            return updated, None
        finally:
            self._unlock_resolving.discard(event_id)

    # ----------------------------------------------------------- device hello
    async def register_device(self, ws, hello: dict) -> DeviceConn | str:
        """Register or reconnect a device.

        Returns a DeviceConn on success, or an error code string: ``disabled``.

        No installation key is required. A first hello creates a device record
        and returns credentials in ``welcome``. Devices with valid credentials
        reconnect to their record without rotating the secret. A hello with
        stale or missing credentials is enrolled again automatically (reusing
        the record for the same ``machineId``) and receives fresh credentials,
        so reinstalling the client or resetting the server never locks a
        student out. Disabled devices stay blocked.
        """
        now = self.now()
        now_iso = iso(now)
        device_id = str(hello.get("deviceId") or "").strip()
        secret = str(hello.get("secret") or "").strip()
        machine_id = str(hello.get("machineId") or "").strip() or None
        hostname = str(hello.get("hostname") or "").strip()[:120] or None
        username = str(hello.get("username") or "").strip()[:120] or None
        os_info = str(hello.get("os") or "").strip()[:200] or None
        version = str(hello.get("version") or "").strip()[:40] or None
        info = hello.get("info") if isinstance(hello.get("info"), dict) else {}
        ip = hello.get("ip") or (ws.client.host if getattr(ws, "client", None) else None)
        local_ips = _clean_ip_list(hello.get("ips")) if "ips" in hello else None
        reported_name = str(hello.get("name") or "").strip()[:80] or None

        creds_ok = False
        row = None
        if device_id and secret:
            row = self.get_device_row(device_id)
            if row is not None and row["secret_hash"] and safe_compare(hash_token(secret), row["secret_hash"]):
                creds_ok = True

        if creds_ok:
            if row["disabled"]:
                return "disabled"
            self.db.execute(
                "UPDATE devices SET hostname = ?, username = ?, os_info = ?, client_version = ?, ip = ? WHERE id = ?",
                (hostname, username, os_info, version, ip, device_id),
            )
            row = self.get_device_row(device_id)
            # creds_ok with enrolled credentials: send no new secret.
            secret = ""
        else:
            # Auto-enroll: reuse an existing record for the same machine
            # (re-install / server reset) or create a new one.
            if machine_id:
                row = self.db.query_one(
                    "SELECT * FROM devices WHERE machine_id = ? ORDER BY first_seen LIMIT 1", (machine_id,)
                )
            if row is None and device_id:
                # Do not let a disabled record be bypassed by a device that
                # presents the same id with stale credentials and a fresh
                # machine id.
                existing = self.get_device_row(device_id)
                if existing is not None and existing["disabled"]:
                    return "disabled"
            is_new = row is None
            if is_new:
                device_id = "d" + new_token(9).replace("-", "").replace("_", "")[:12]
                secret = new_device_secret()
                name = reported_name or hostname or f"学生机-{device_id[-4:].upper()}"
                self.db.execute(
                    "INSERT INTO devices(id, secret_hash, machine_id, name, hostname, username, os_info, ip, "
                    "client_version, online, connected_at, last_seen, first_seen, created_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?)",
                    (device_id, hash_token(secret), machine_id, name, hostname, username, os_info, ip,
                     version, now_iso, now_iso, now_iso),
                )
            else:
                # Never rotate credentials for a disabled device: keep it
                # blocked without touching its stored secret.
                if row["disabled"]:
                    return "disabled"
                device_id = row["id"]
                secret = new_device_secret()
                self.db.execute(
                    "UPDATE devices SET secret_hash = ?, machine_id = ?, hostname = ?, username = ?, os_info = ?, "
                    "client_version = ?, ip = ? WHERE id = ?",
                    (hash_token(secret), machine_id, hostname, username, os_info, version, ip, device_id),
                )
            row = self.get_device_row(device_id)
            if row["disabled"]:
                return "disabled"

        # A reconnect within the offline-alert grace period cancels the pending
        # alarm. Once an alarm has been raised, flapping is part of the same
        # offline episode until the device stays online past the grace period.
        pending_cancelled = self._cancel_offline_pending(device_id)
        offline_episode = device_id in self._offline_episode
        if pending_cancelled:
            log.debug("device %s reconnected within offline grace; offline event suppressed", device_id)

        # Replace an existing connection for this device id. Install the new
        # connection *before* closing the old one: the old socket's close
        # handler would otherwise see itself as current and raise a spurious
        # offline event for every reconnect/takeover.
        old = self.connections.get(device_id)
        conn = DeviceConn(device_id=device_id, ws=ws, ip=ip, version=version,
                          message_ack=bool(hello.get("messageAck")),
                          client_update=bool(hello.get("clientUpdate")))
        self.connections[device_id] = conn
        now_iso = iso(now)
        update_sql = (
            "UPDATE devices SET online = 1, connected_at = ?, last_seen = ?, ip = ?, info = ?, "
            "expect_offline_until = NULL, expect_offline_reason = NULL"
        )
        update_params: list[Any] = [now_iso, now_iso, ip, json.dumps(info, ensure_ascii=False)]
        if local_ips is not None:
            update_sql += ", local_ips = ?"
            update_params.append(json.dumps(local_ips, ensure_ascii=False))
        update_sql += " WHERE id = ?"
        update_params.append(device_id)
        self.db.execute(update_sql, update_params)
        row = self.get_device_row(device_id)
        self._lock_state_since[device_id] = time.monotonic()
        # welcome
        state = compute_lock(dict(row), self.list_schedules(), now, self.tz)
        await ws.send_json(
            {
                "type": "welcome",
                "deviceId": device_id,
                "secret": secret,
                "serverTime": now_iso,
                "serverId": str(self.cfg.get("server_id") or ""),
                "state": payload_for_client(state),
                "config": self.client_config(),
            }
        )
        # Screen subscriptions survive a device's WebSocket reconnect: the admin
        # UI keeps the device selected / "live all" switched on. Re-issue the
        # capture request to the new connection instead of waiting for another
        # subscribe message (which the admin UI may not send, and which would be
        # ignored because the admin is already in device_id's subscriber set).
        if self._screen_subs.get(device_id):
            await self._send_screen_control(device_id, True)
        # Replay teacher messages that were queued while this device was offline
        # (or whose earlier send was never acknowledged).
        await self.flush_pending_messages(conn)
        if old is not None:
            # Close the replaced socket off the registration path: a dead old
            # link must not delay this device's welcome.
            asyncio.create_task(self._close_replaced_connection(old),
                                name=f"close-replaced-{device_id}")
        if offline_episode:
            # The online event is delayed until the device stays connected for
            # the grace period, so reconnect flapping creates no event stream.
            self._schedule_online_recovery(device_id)
        elif not pending_cancelled:
            first_time = row["first_seen"] == now_iso
            await self._emit_device_online(device_id, row, first_time)
        await self.push_device(device_id)
        return conn

    async def _close_replaced_connection(self, old: DeviceConn) -> None:
        try:
            await old.ws.close(code=4000)
        except Exception:
            pass

    async def device_disconnected(self, conn: DeviceConn) -> None:
        if self.connections.get(conn.device_id) is conn:
            del self.connections[conn.device_id]
        else:
            # Replaced by a newer connection; nothing else to do.
            return
        # Admin screen subscriptions are intentionally kept across a transient
        # disconnect; register_device() re-issues screen:start when this device
        # comes back. They are removed on unsubscribe, admin disconnect or
        # device deletion.
        now = self.now()
        now_iso = iso(now)
        row = self.get_device_row(conn.device_id)
        if row is None:
            return
        # A reconnect that was waiting to be considered stable is over. Any
        # already-raised offline alert stays part of the same episode.
        self._cancel_online_recovery(conn.device_id)
        self.db.execute("UPDATE devices SET online = 0, last_seen = ?, connected_at = NULL WHERE id = ?",
                        (now_iso, conn.device_id))
        row = self.get_device_row(conn.device_id)
        expected_until = parse_iso(row["expect_offline_until"])
        expected = expected_until is not None and expected_until > now
        reason = row["expect_offline_reason"]
        self.db.execute(
            "UPDATE devices SET expect_offline_until = NULL, expect_offline_reason = NULL WHERE id = ?",
            (conn.device_id,),
        )
        if expected:
            label = {"shutdown": "关机", "restart": "重启", "uninstall": "卸载"}.get(str(reason), "离线")
            await self.add_event(
                "device_offline",
                f"学生机已{label}",
                f"{row['name']} 按管理员的指令{label}。",
                "info",
                conn.device_id,
                {"expected": True, "reason": reason},
                notify=False,
            )
        elif not row["disabled"] and conn.device_id not in self._offline_episode:
            # A device disconnected because an administrator just disabled it
            # is not a network fault; the device_disabled event already records
            # the action. Raising an offline alarm per disabled device would
            # flood the notification center during bulk operations.
            #
            # Otherwise wait for the grace period: a transient network drop must
            # not notify. If this device already has an unresolved offline
            # alert, further reconnects/disconnects are the same episode.
            self._schedule_offline_alert(conn.device_id)
        await self.push_device(conn.device_id)

    # ---------------------------------------------------------- device msgs
    async def handle_device_message(self, conn: DeviceConn, msg: dict) -> None:
        # Ignore trailing messages from a connection that has already been
        # replaced (reconnect) or dropped by a full user-data restore. This
        # prevents pre-restore reports from leaking into the imported database.
        if self.connections.get(conn.device_id) is not conn:
            return
        t = msg.get("type")
        if t == "heartbeat":
            # Repair a missed configuration push without sending the verifier on every ping.
            if "offlineSalt" in msg:
                verifier = offline_unlock_verifier(self.cfg.get("unlock_password_hash", ""))
                if msg["offlineSalt"] != (verifier or {}).get("salt", ""):
                    await self._send(conn, {"type": "config", "config": self.client_config()})
            return
        if t == "state":
            await self._handle_state_report(conn, msg)
            return
        if t == "ips":
            await self._handle_ips_report(conn, msg)
            return
        if t == "screen":
            await self._handle_screen_frame(conn, msg)
            return
        if t == "unlock:attempt":
            await self._handle_unlock_attempt(conn, msg)
            return
        if t == "unlock:verify":
            await self._handle_unlock_verify(conn, msg)
            return
        if t == "action:authorize":
            await self._handle_action_authorize(conn, msg)
            return
        if t == "unlock:accident":
            await self._handle_accident_unlock(conn, msg)
            return
        if t == "unlock:request":
            await self._handle_unlock_request(conn, msg)
            return
        if t == "message:ack":
            await self._handle_message_ack(conn, msg)
            return
        if t == "web:report":
            await self._handle_web_report(conn, msg)
            return
        if t == "ack":
            await self._handle_ack(conn, msg)
            return
        if t == "update:status":
            await self._handle_update_status(conn, msg)
            return
        if t == "log":
            log.info("device %s: %s", conn.device_id, str(msg.get("message"))[:500])
            return

    async def _handle_state_report(self, conn: DeviceConn, msg: dict) -> None:
        now = self.now()
        locked = msg.get("locked")
        locked_bool = None if locked is None else bool(locked)
        reason = str(msg.get("reason") or "")[:80] or None
        self.db.execute(
            "UPDATE devices SET reported_locked = ?, reported_reason = ?, reported_at = ? WHERE id = ?",
            (None if locked_bool is None else (1 if locked_bool else 0), reason, iso(now), conn.device_id),
        )
        await self.push_device(conn.device_id)
        if locked_bool is None:
            return
        await self._check_lock_tamper(conn.device_id, time.monotonic())

    async def _check_lock_tamper(self, device_id: str, now_mono: float) -> None:
        """Raise lock_tamper when a connected device's reported state disagrees.

        The 18 s grace window absorbs transient states around a lock boundary.
        The ticker calls this for devices whose stored report still disagrees,
        so a tampered agent that reports once inside the grace window and then
        stays silent is still detected (the agent only reports on changes).
        """
        row = self.get_device_row(device_id)
        if row is None or row["reported_locked"] is None or self.connections.get(device_id) is None:
            return
        device = self.remove_stale_override(dict(row)) if row["override_state"] else dict(row)
        expected = compute_lock(device, self.list_schedules(), self.now(), self.tz).locked
        reported = bool(row["reported_locked"])
        if expected == reported:
            return
        since = self._lock_state_since.get(device_id, 0.0)
        if now_mono - since <= 18.0:
            return
        last = self._tamper_seen.get(device_id, 0.0)
        if now_mono - last <= 120:
            return
        self._tamper_seen[device_id] = now_mono
        if expected and not reported:
            title = "学生机未处于锁定状态"
            body = f"{row['name']} 应在锁定中，但客户端报告锁屏未生效，请检查。"
        else:
            title = "学生机锁定状态异常"
            body = f"{row['name']} 应已解锁，但客户端仍报告处于锁定状态。"
        await self.add_event(
            "lock_tamper", title, body, "danger", device_id,
            {"expected": expected, "reported": reported, "reason": row["reported_reason"]}, notify=True,
        )

    async def _handle_ips_report(self, conn: DeviceConn, msg: dict) -> None:
        """A device's set of local adapter addresses changed while connected."""
        ips = _clean_ip_list(msg.get("ips"))
        if ips is None:
            return
        row = self.get_device_row(conn.device_id)
        if row is None or _json_ip_list(row["local_ips"]) == ips:
            return
        self.db.execute(
            "UPDATE devices SET local_ips = ? WHERE id = ?",
            (json.dumps(ips, ensure_ascii=False), conn.device_id),
        )
        await self.push_device(conn.device_id)

    async def _handle_screen_frame(self, conn: DeviceConn, msg: dict) -> None:
        subs = self._screen_subs.get(conn.device_id)
        if not subs:
            return
        data = msg.get("jpeg")
        if not isinstance(data, str) or len(data) > 3_000_000:
            return
        out = {
            "type": "screen",
            "deviceId": conn.device_id,
            "jpeg": data,
            "w": msg.get("w"),
            "h": msg.get("h"),
            "ts": msg.get("ts") or iso(self.now()),
        }
        dead = []
        for admin in list(subs):
            try:
                await admin.ws.send_json(out)
            except Exception:
                dead.append(admin)
        for admin in dead:
            await self.drop_admin(admin)

    async def _handle_unlock_request(self, conn: DeviceConn, msg: dict) -> None:
        """A locked student pressed the LineageOS emergency-slot button.

        The request is surfaced to administrators as a high-priority event;
        unlocking still goes through the normal device command path so the
        lock-state machine and audit trail remain authoritative.
        """
        request_id = msg.get("requestId")
        row = self.get_device_row(conn.device_id)
        if row is None:
            await self._send(conn, {"type": "unlock:request:result", "requestId": request_id,
                                    "ok": False, "error": "设备未登记"})
            return
        device = self.remove_stale_override(dict(row)) if row["override_state"] else dict(row)
        if not compute_lock(device, self.list_schedules(), self.now(), self.tz).locked:
            # A stale/old client can send this after an unlock; surfacing a
            # pending request would pop an approval snackbar that expires a
            # second later. Reject it before it reaches the admin UI.
            await self._send(conn, {"type": "unlock:request:result", "requestId": request_id,
                                    "ok": False, "error": "设备当前未处于锁定状态"})
            return
        now_mono = time.monotonic()
        last = self._unlock_request_seen.get(conn.device_id, -1e9)
        if now_mono - last < 15:
            await self._send(conn, {"type": "unlock:request:result", "requestId": request_id,
                                    "ok": False, "error": "已向老师发送过申请，请稍候"})
            return
        self._unlock_request_seen[conn.device_id] = now_mono
        reason = "".join(
            " " if ord(ch) < 32 or ord(ch) == 127 else ch for ch in str(msg.get("reason") or "")
        ).strip()[:160]
        body = f"{row['name']} 在锁屏界面请求解锁。"
        if reason:
            body = f"{row['name']} 在锁屏界面请求解锁：{reason}"
        await self.add_event(
            "unlock_request",
            "学生请求解锁",
            body,
            "warning",
            conn.device_id,
            {
                "requestId": request_id,
                "reason": reason or None,
                "deviceName": row["name"],
                "status": "pending",
            },
            notify=True,
        )
        await self._send(conn, {"type": "unlock:request:result", "requestId": request_id,
                                "ok": True, "message": "已通知老师，请稍候"})

    async def _handle_accident_unlock(self, conn: DeviceConn, msg: dict) -> None:
        request_id = msg.get("requestId")
        row = self.get_device_row(conn.device_id)
        if row is None:
            await self._send(conn, {"type": "unlock:accident:result", "requestId": request_id,
                                    "ok": False, "error": "设备未登记"})
            return
        now = self.now()
        now_mono = time.monotonic()
        if now_mono - self._accident_seen.get(conn.device_id, -1e9) < 30:
            await self._send(conn, {"type": "unlock:accident:result", "requestId": request_id, "ok": True})
            return
        self._accident_seen[conn.device_id] = now_mono
        self.db.execute(
            "UPDATE devices SET override_state = 'unlock', override_until = NULL, override_set_at = ? WHERE id = ?",
            (iso(now), conn.device_id),
        )
        await self._send(conn, {"type": "unlock:accident:result", "requestId": request_id, "ok": True})
        await self.add_event(
            "accident_unlock",
            "学生机意外退出锁定",
            f"{row['name']} 报告意外退出了锁定状态，已解除锁定；下一次锁屏计划开始时会恢复锁定。",
            "warning",
            conn.device_id,
            {"requestId": request_id},
            notify=True,
        )
        await self.evaluate_device(conn.device_id, force_payload_push=True)
        await self.push_device(conn.device_id)
        await self.expire_unlock_requests_for_device(conn.device_id, "unlock")

    def device_credentials_ok(self, device_id: str, secret: str) -> bool:
        """Whether (device id, device secret) is a live credential pair.

        Used by the uninstaller's HTTP confirmation path, which runs on the
        student machine without a WebSocket. Disabled devices are rejected by
        the caller so a disabled installation cannot authorize its own removal.
        """
        if not device_id or not secret:
            return False
        row = self.get_device_row(device_id)
        return bool(row is not None and row["secret_hash"] and
                    safe_compare(hash_token(secret), row["secret_hash"]))

    async def authorize_device_action(self, device_id: str, password: str,
                                      action: str) -> tuple[dict | None, str | None]:
        """Verify the lock-screen password for a high-risk client action.

        The success path always writes a notify-level audit event. This is
        intentionally different from ``unlock:verify`` (read-only settings
        gate): exiting the tray agent or uninstalling the client removes the
        lock-screen control, so the administrator must be told even though the
        student supplied the correct password.
        """
        spec = DEVICE_ACTIONS.get(action)
        if spec is None:
            return None, "不支持的操作"
        error = self._unlock_password_error(device_id, password)
        if error:
            return None, error
        row = self.get_device_row(device_id)
        if row is None:
            return None, "设备未登记"
        if row["disabled"]:
            return None, "设备已被管理员禁用"
        event = await self.add_event(
            spec["event"],
            spec["title"],
            spec["body"].format(name=row["name"]),
            spec["severity"],
            device_id,
            {"action": action, "deviceName": row["name"], "passwordVerified": True},
            notify=True,
        )
        return event, None

    def _unlock_password_error(self, device_id: str, password: str) -> str | None:
        """Validate a student unlock password, applying attempt throttling.

        Shared by ``unlock:attempt`` (which unlocks on success), the read-only
        ``unlock:verify`` and high-risk action authorization. At most 8 failed
        attempts are accepted per 60 seconds per device; an empty or
        non-numeric password counts as a failed attempt. The counter is keyed by
        device id rather than the WebSocket connection so reconnecting cannot
        reset the throttle. No state is changed here.
        """
        now_mono = time.monotonic()
        key = device_id
        attempts = [t for t in self._unlock_rate.get(key, []) if now_mono - t < 60]
        if attempts:
            self._unlock_rate[key] = attempts
        else:
            self._unlock_rate.pop(key, None)
        if len(attempts) >= 8:
            return "尝试过于频繁，请稍后再试"
        stored = str(self.cfg.get("unlock_password_hash", "") or "")
        if not stored:
            return "管理员尚未设置学生解锁密码"
        if not password or not (password.isascii() and password.isdigit()) or not verify_password(password, stored):
            self._unlock_rate.setdefault(key, []).append(now_mono)
            return "密码不正确"
        return None

    async def _handle_unlock_verify(self, conn: DeviceConn, msg: dict) -> None:
        """Check the student unlock password without unlocking anything.

        Used by the student settings UI to confirm the current password. It is
        strictly read-only: the lock override, unlock requests, device record
        and event log are all left untouched.
        """
        request_id = msg.get("requestId")
        error = self._unlock_password_error(conn.device_id, str(msg.get("password") or ""))
        if error:
            await self._send(conn, {"type": "unlock:verify:result", "requestId": request_id,
                                    "ok": False, "error": error})
            return
        await self._send(conn, {"type": "unlock:verify:result", "requestId": request_id, "ok": True})

    async def _handle_action_authorize(self, conn: DeviceConn, msg: dict) -> None:
        """Tray exit / uninstall confirmation from the resident agent.

        The password check and notify-level event are identical to the HTTP
        path used by the uninstaller; only the transport differs.
        """
        request_id = msg.get("requestId")
        action = str(msg.get("action") or "")
        _, error = await self.authorize_device_action(
            conn.device_id, str(msg.get("password") or ""), action
        )
        if error:
            await self._send(conn, {"type": "action:authorize:result", "requestId": request_id,
                                    "ok": False, "error": error})
            return
        await self._send(conn, {"type": "action:authorize:result", "requestId": request_id, "ok": True})

    async def _handle_unlock_attempt(self, conn: DeviceConn, msg: dict) -> None:
        request_id = msg.get("requestId")
        password = str(msg.get("password") or "")
        error = self._unlock_password_error(conn.device_id, password)
        if error:
            await self._send(conn, {"type": "unlock:result", "requestId": request_id, "ok": False,
                                    "error": error})
            return
        row = self.get_device_row(conn.device_id)
        if row is None:
            await self._send(conn, {"type": "unlock:result", "requestId": request_id, "ok": False,
                                    "error": "设备未登记"})
            return
        device = self.remove_stale_override(dict(row)) if row["override_state"] else dict(row)
        if not compute_lock(device, self.list_schedules(), self.now(), self.tz).locked:
            # The bouncer may still be open for a moment after the lock ends.
            # Do not create a 15-minute override / audit event for a device
            # that is already unlocked.
            await self._send(conn, {"type": "unlock:result", "requestId": request_id, "ok": False,
                                    "error": "设备当前未处于锁定状态"})
            return
        now = self.now()
        minutes = int(self.cfg.get("unlock_duration_minutes", 15) or 15)
        until = now + timedelta(minutes=max(1, min(minutes, 24 * 60)))
        self.db.execute(
            "UPDATE devices SET override_state = 'unlock', override_until = ?, override_set_at = ? WHERE id = ?",
            (iso(until), iso(now), conn.device_id),
        )
        row = self.get_device_row(conn.device_id)
        await self._send(conn, {"type": "unlock:result", "requestId": request_id, "ok": True,
                                "unlockUntil": iso(until)})
        await self.add_event(
            "password_unlock",
            "学生机已使用密码解锁",
            f"{row['name']} 通过学生解锁密码解除了锁定，{minutes} 分钟后恢复（若届时处于计划时段）。",
            "warning",
            conn.device_id,
            {"unlockUntil": iso(until), "minutes": minutes},
            notify=True,
        )
        await self.evaluate_device(conn.device_id, force_payload_push=True)
        await self.push_device(conn.device_id)
        await self.expire_unlock_requests_for_device(conn.device_id, "password_unlock")

    async def _handle_web_report(self, conn: DeviceConn, msg: dict) -> None:
        if not self.cfg.get("web_monitor_enabled", True):
            return
        patterns = list(self.cfg.get("blocklist", []) or [])
        if not patterns:
            return
        items = msg.get("items")
        if not isinstance(items, list):
            return
        row = self.get_device_row(conn.device_id)
        if row is None:
            return
        now = self.now()
        for item in items[:50]:
            if not isinstance(item, dict):
                continue
            raw_host = str(item.get("host") or "")[:253]
            host = normalize_host(raw_host)
            matched = host_matches(raw_host, patterns)
            if not matched:
                continue
            source = str(item.get("source") or "history")[:20]
            key = (conn.device_id, host, source)
            if time.monotonic() - self._web_alert_seen.get(key, -1e9) < 600:
                continue
            self._web_alert_seen[key] = time.monotonic()
            src_label = SOURCE_LABELS.get(source, source)
            await self.add_event(
                "web_alert",
                "学生机访问了受限网站",
                f"{row['name']} 访问了 {host}（命中规则 {matched}，来源：{src_label}）。",
                "warning",
                conn.device_id,
                {
                    "host": host,
                    "url": str(item.get("url") or "")[:500],
                    "title": str(item.get("title") or "")[:200],
                    "source": source,
                    "pattern": matched,
                    "ts": item.get("ts"),
                },
                notify=True,
            )

    async def _handle_update_status(self, conn: DeviceConn, msg: dict) -> None:
        state = str(msg.get("state") or "")[:24]
        version = str(msg.get("version") or "")[:24]
        error = str(msg.get("error") or "")[:240]
        if state not in ("failed", "rolled-back"):
            return
        row = self.get_device_row(conn.device_id)
        name = row["name"] if row else conn.device_id
        # Silent OTA: log the failure server-side only; the admin panel never
        # shows that updates exist.
        log.warning("device %s (%s) update to %s %s: %s",
                    conn.device_id, name, state, version or "?", error or "-")

    async def _handle_ack(self, conn: DeviceConn, msg: dict) -> None:
        action = str(msg.get("action") or msg.get("ref") or "")
        ok = bool(msg.get("ok", True))
        error = msg.get("error")
        row = self.get_device_row(conn.device_id)
        name = row["name"] if row else conn.device_id
        if not ok:
            if action == "uninstall":
                self.db.execute(
                    "UPDATE devices SET expect_offline_until = NULL, expect_offline_reason = NULL WHERE id = ?",
                    (conn.device_id,),
                )
                await self.push_device(conn.device_id)
            await self.add_event(
                "command_failed",
                "学生机指令执行失败",
                f"{name} 执行「{action}」失败：{error or '未知错误'}",
                "warning",
                conn.device_id,
                {"action": action, "error": error},
                notify=True,
            )
        else:
            await self.add_event(
                "command_result",
                "学生机已执行指令",
                f"{name} 已执行「{action}」。",
                "info",
                conn.device_id,
                {"action": action, "detail": msg.get("detail")},
                notify=False,
            )

    # ------------------------------------------------------------- web config
    async def push_config(self) -> None:
        cfg = self.client_config()
        for conn in list(self.connections.values()):
            await self._send(conn, {"type": "config", "config": cfg})

    # ---------------------------------------------------------------- screens
    async def _send_screen_control(self, device_id: str, start: bool) -> None:
        conn = self.connections.get(device_id)
        if conn is None:
            return
        if start and not conn.screen_active:
            conn.screen_active = True
            await self._send(conn, {
                "type": "screen:start",
                "intervalMs": int(self.cfg.get("screen_interval_ms", 1500)),
                "width": int(self.cfg.get("screen_width", 480)),
                "quality": int(self.cfg.get("screen_quality", 55)),
            })
        elif not start and conn.screen_active:
            conn.screen_active = False
            await self._send(conn, {"type": "screen:stop"})

    async def subscribe_screens(self, admin: AdminConn, ids: list[str]) -> None:
        for device_id in ids:
            device_id = str(device_id)
            if device_id in admin.subscribed:
                continue
            admin.subscribed.add(device_id)
            subs = self._screen_subs[device_id]
            subs.add(admin)
            if len(subs) == 1:
                await self._send_screen_control(device_id, True)

    async def unsubscribe_screens(self, admin: AdminConn, ids: list[str]) -> None:
        for device_id in ids:
            device_id = str(device_id)
            admin.subscribed.discard(device_id)
            subs = self._screen_subs.get(device_id)
            if subs and admin in subs:
                subs.discard(admin)
                if not subs:
                    self._screen_subs.pop(device_id, None)
                    await self._send_screen_control(device_id, False)

    # -------------------------------------------------------------- messaging
    async def _send(self, conn: DeviceConn, payload: dict) -> bool:
        try:
            await conn.ws.send_json(payload)
            return True
        except Exception:
            return False

    async def evaluate_device(self, device_id: str, force_payload_push: bool = False) -> dict | None:
        row = self.get_device_row(device_id)
        if row is None:
            return None
        device = self.remove_stale_override(dict(row))
        state = compute_lock(device, self.list_schedules(), self.now(), self.tz)
        payload = payload_for_client(state)
        key = json.dumps(payload, sort_keys=True)
        changed = self._last_lock_payload.get(device_id) != key
        if changed:
            self._last_lock_payload[device_id] = key
            self._lock_state_since[device_id] = time.monotonic()
        conn = self.connections.get(device_id)
        if conn is not None and (changed or force_payload_push):
            await self._send(conn, {"type": "lock", "state": payload})
        return {"payload": payload, "changed": changed}

    def _prune_uninstall_tokens(self, now_mono: float) -> None:
        for key, record in list(self._uninstall_tokens.items()):
            if record["expires_at"] <= now_mono:
                self._uninstall_tokens.pop(key, None)

    def _prune_client_update_tokens(self, now_mono: float) -> None:
        for key, record in list(self._client_update_tokens.items()):
            if record["expires_at"] <= now_mono:
                self._client_update_tokens.pop(key, None)

    def issue_client_update_token(self, device_id: str, version: str, sha256: str,
                                  size: int, ttl_seconds: int = 7 * 24 * 3600) -> str:
        """Issue a device/version-bound token for the local privileged updater."""
        now_mono = time.monotonic()
        self._prune_client_update_tokens(now_mono)
        # One active offer per device keeps the token store bounded.
        for key, record in list(self._client_update_tokens.items()):
            if record["device_id"] == device_id:
                self._client_update_tokens.pop(key, None)
        token = new_token(32)
        self._client_update_tokens[hash_token(token)] = {
            "device_id": device_id,
            "version": version,
            "sha256": sha256.lower(),
            "size": int(size),
            "expires_at": now_mono + ttl_seconds,
        }
        return token

    async def authorize_client_update(self, device_id: str, token: str,
                                      version: str) -> tuple[dict[str, Any] | None, str | None]:
        now_mono = time.monotonic()
        self._prune_client_update_tokens(now_mono)
        record = self._client_update_tokens.get(hash_token(token))
        if record is None or record["device_id"] != device_id:
            return None, "更新授权无效或已过期"
        if record["version"] != version:
            return None, "更新版本不匹配"
        return {
            "version": record["version"],
            "sha256": record["sha256"],
            "size": record["size"],
        }, None

    def _supports_remote_uninstall(self, row) -> bool:
        try:
            info = json.loads(row["info"]) if row["info"] else {}
        except Exception:
            return False
        return isinstance(info, dict) and bool(info.get("remoteUninstall"))

    async def request_remote_uninstall(self, row, actor: str) -> dict:
        """Ask an online student client to uninstall itself completely.

        The agent forwards the token to a privileged local service, which
        verifies it here before touching Program Files. The device is expected
        to go offline within the token lifetime; an uninstall handled entirely
        at user level simply goes offline the same way. A failed attempt is
        reported by the existing ``ack`` error path, which clears the expected
        offline state again.
        """
        device_id = row["id"]
        conn = self.connections.get(device_id)
        if conn is None:
            return {"id": device_id, "ok": False, "error": "设备离线"}
        if not self._supports_remote_uninstall(row):
            return {"id": device_id, "ok": False, "error": "客户端不支持远程卸载，请先更新学生端"}
        now_mono = time.monotonic()
        self._prune_uninstall_tokens(now_mono)
        for key, record in list(self._uninstall_tokens.items()):
            if record["device_id"] == device_id:
                self._uninstall_tokens.pop(key, None)
        token = new_token(32)
        ttl_seconds = 600
        token_hash = hash_token(token)
        self._uninstall_tokens[token_hash] = {
            "device_id": device_id,
            "actor": actor,
            "expires_at": now_mono + ttl_seconds,
            "used_at": None,
        }
        sent = await self._send(conn, {
            "type": "command",
            "action": "uninstall",
            "actor": actor,
            "token": token,
            "expiresAt": iso(self.now() + timedelta(seconds=ttl_seconds)),
        })
        if not sent:
            self._uninstall_tokens.pop(token_hash, None)
            return {"id": device_id, "ok": False, "error": "发送失败"}
        now = self.now()
        self.db.execute(
            "UPDATE devices SET expect_offline_until = ?, expect_offline_reason = ? WHERE id = ?",
            (iso(now + timedelta(seconds=ttl_seconds)), "uninstall", device_id),
        )
        await self.add_event(
            "remote_uninstall",
            "已发送远程卸载指令",
            f"管理员要求 {row['name']} 卸载 iLock 学生端（操作人：{actor}）。",
            "info",
            device_id,
            {"actor": actor, "action": "uninstall"},
            notify=False,
        )
        await self.push_device(device_id)
        return {"id": device_id, "ok": True}

    async def authorize_remote_uninstall(self, device_id: str, token: str) -> tuple[bool, str | None]:
        """Validate a remote-uninstall token presented by the local service.

        Repeating a successful validation within a short grace period is
        allowed so a retried request whose first response was lost cannot
        abort an already-authorized uninstall.
        """
        now_mono = time.monotonic()
        self._prune_uninstall_tokens(now_mono)
        record = self._uninstall_tokens.get(hash_token(token))
        if record is None or record["device_id"] != device_id:
            return False, "卸载指令无效或已过期"
        used_at = record.get("used_at")
        if used_at is not None and now_mono - used_at > 60:
            return False, "卸载指令已使用"
        if used_at is None:
            record["used_at"] = now_mono
        return True, None

    async def command(self, action: str, device_ids: list[str] | None, duration_minutes: float | None = None,
                      actor: str = "admin") -> list[dict]:
        """Apply a lock/unlock/shutdown/restart/uninstall action to devices."""
        if action not in ("lock", "unlock", "shutdown", "restart", "uninstall"):
            raise ValueError("unsupported action")
        if device_ids is None:
            rows = self.db.query("SELECT * FROM devices WHERE disabled = 0")
        else:
            rows = [r for r in (self.get_device_row(str(i)) for i in device_ids) if r is not None]
        results = []
        for row in rows:
            device_id = row["id"]
            if action == "uninstall":
                results.append(await self.request_remote_uninstall(row, actor))
                continue
            if action in ("lock", "unlock"):
                now = self.now()
                until = None
                if action == "unlock" and duration_minutes:
                    until = now + timedelta(minutes=float(duration_minutes))
                self.db.execute(
                    "UPDATE devices SET override_state = ?, override_until = ?, override_set_at = ? WHERE id = ?",
                    (action, iso_opt(until), iso(now), device_id),
                )
                await self.evaluate_device(device_id, force_payload_push=True)
                await self.push_device(device_id)
                verb = "锁定" if action == "lock" else "解锁"
                await self.add_event(
                    f"manual_{action}",
                    f"管理员{verb}了学生机",
                    f"{row['name']} 已被{verb}（操作人：{actor}）。",
                    "info",
                    device_id,
                    {"actor": actor, "durationMinutes": duration_minutes},
                    notify=False,
                )
                if action == "unlock":
                    await self.expire_unlock_requests_for_device(device_id, "manual_unlock")
                results.append({"id": device_id, "ok": True})
            else:
                conn = self.connections.get(device_id)
                if conn is None:
                    results.append({"id": device_id, "ok": False, "error": "设备离线"})
                    continue
                sent = await self._send(conn, {"type": "command", "action": action, "actor": actor})
                verb = "关机" if action == "shutdown" else "重启"
                if sent:
                    now = self.now()
                    grace = 180 if action == "shutdown" else 150
                    self.db.execute(
                        "UPDATE devices SET expect_offline_until = ?, expect_offline_reason = ? WHERE id = ?",
                        (iso(now + timedelta(seconds=grace)), action, device_id),
                    )
                    await self.add_event(
                        f"remote_{action}",
                        f"已向学生机发送{verb}指令",
                        f"管理员要求 {row['name']} {verb}（操作人：{actor}）。",
                        "info",
                        device_id,
                        {"actor": actor, "action": action},
                        notify=False,
                    )
                    await self.push_device(device_id)
                results.append({"id": device_id, "ok": sent, "error": None if sent else "发送失败"})
        return results

    async def _refresh_message_delivered(self, message_id: int) -> int:
        row = self.db.query_one(
            "SELECT COUNT(*) AS c FROM message_deliveries "
            "WHERE message_id = ? AND delivered_at IS NOT NULL",
            (message_id,),
        )
        delivered = int(row["c"]) if row else 0
        self.db.execute("UPDATE messages SET delivered = ? WHERE id = ?", (delivered, message_id))
        return delivered

    async def flush_pending_messages(self, conn: DeviceConn) -> None:
        """Deliver teacher messages this device has not confirmed yet."""
        if conn.message_ack:
            rows = self.db.query(
                "SELECT m.id, m.ts, m.title, m.body, m.level FROM message_deliveries d "
                "JOIN messages m ON m.id = d.message_id "
                "WHERE d.device_id = ? AND d.acked_at IS NULL ORDER BY m.id LIMIT 200",
                (conn.device_id,),
            )
        else:
            rows = self.db.query(
                "SELECT m.id, m.ts, m.title, m.body, m.level FROM message_deliveries d "
                "JOIN messages m ON m.id = d.message_id "
                "WHERE d.device_id = ? AND d.delivered_at IS NULL ORDER BY m.id LIMIT 200",
                (conn.device_id,),
            )
        for row in rows:
            payload = {
                "type": "message",
                "id": row["id"],
                "ts": row["ts"],
                "title": row["title"],
                "body": row["body"],
                "level": row["level"],
            }
            if not await self._send(conn, payload):
                break
            self.db.execute(
                "UPDATE message_deliveries SET delivered_at = ? WHERE message_id = ? AND device_id = ?",
                (iso(self.now()), row["id"], conn.device_id),
            )
            await self._refresh_message_delivered(row["id"])

    async def _handle_message_ack(self, conn: DeviceConn, msg: dict) -> None:
        raw = msg.get("ids")
        if not isinstance(raw, list):
            raw = [msg.get("id")]
        ids = sorted({int(i) for i in raw if str(i).isdigit()})[:200]
        if not ids:
            return
        now_iso = iso(self.now())
        for message_id in ids:
            self.db.execute(
                "UPDATE message_deliveries SET acked_at = ? "
                "WHERE message_id = ? AND device_id = ? AND acked_at IS NULL",
                (now_iso, message_id, conn.device_id),
            )

    async def send_message(self, title: str, body: str, level: str, device_ids: list[str] | None,
                           actor: str = "admin") -> dict:
        now = self.now()
        ts = iso(now)
        if device_ids is None:
            targets = [
                row["id"] for row in self.db.query(
                    "SELECT id FROM devices WHERE disabled = 0 ORDER BY first_seen"
                )
            ]
            stored_ids = None
        else:
            wanted = list(dict.fromkeys(str(i) for i in device_ids))
            targets = []
            for device_id in wanted:
                row = self.get_device_row(device_id)
                if row is not None and not row["disabled"]:
                    targets.append(device_id)
            stored_ids = wanted
        cur = self.db.execute(
            "INSERT INTO messages(ts, title, body, level, device_ids, delivered) VALUES (?, ?, ?, ?, ?, 0)",
            (ts, title, body, level, json.dumps(stored_ids) if stored_ids else None),
        )
        msg_id = cur.lastrowid
        if targets:
            self.db.executemany(
                "INSERT OR IGNORE INTO message_deliveries(message_id, device_id) VALUES (?, ?)",
                [(msg_id, device_id) for device_id in targets],
            )
        payload = {"type": "message", "id": msg_id, "ts": ts, "title": title, "body": body, "level": level}
        for device_id in targets:
            conn = self.connections.get(device_id)
            if conn is None:
                continue
            if await self._send(conn, payload):
                self.db.execute(
                    "UPDATE message_deliveries SET delivered_at = ? WHERE message_id = ? AND device_id = ?",
                    (ts, msg_id, device_id),
                )
        delivered = await self._refresh_message_delivered(msg_id)
        queued = max(0, len(targets) - delivered)
        body_text = f"「{title}」已发送给 {delivered} 台在线学生机"
        if queued:
            body_text += f"，另有 {queued} 台将在上线后收到"
        body_text += f"（操作人：{actor}）。"
        await self.add_event(
            "message_sent",
            "已向学生发送消息",
            body_text,
            "info",
            stored_ids[0] if stored_ids and len(stored_ids) == 1 else None,
            {"messageId": msg_id, "delivered": delivered, "queued": queued,
             "deviceIds": device_ids, "level": level},
            notify=False,
        )
        return {"id": msg_id, "ts": ts, "delivered": delivered, "queued": queued,
                "title": title, "body": body, "level": level}

    # ------------------------------------------------------------- unlock pw
    async def clear_overrides(self) -> int:
        rows = self.db.query("SELECT id FROM devices WHERE override_state IS NOT NULL")
        for row in rows:
            self.db.execute(
                "UPDATE devices SET override_state = NULL, override_until = NULL, override_set_at = NULL WHERE id = ?",
                (row["id"],),
            )
        for row in rows:
            await self.evaluate_device(row["id"], force_payload_push=True)
            await self.push_device(row["id"])
        return len(rows)

    # ---------------------------------------------------------------- blocklist
    async def set_blocklist(self, enabled: bool, patterns: list[str]) -> dict:
        normalized = normalize_patterns(patterns)
        self.cfg.set("web_monitor_enabled", bool(enabled))
        self.cfg.set("blocklist", normalized)
        self.cfg.set("blocklist_updated_at", iso(self.now()))
        # New/re-enabled rules must be able to alert right away even if this
        # host was reported under an earlier version of the rule set.
        self._web_alert_seen.clear()
        await self.push_config()
        return {
            "enabled": bool(enabled),
            "patterns": normalized,
            "updatedAt": self.cfg.get("blocklist_updated_at"),
        }

    # --------------------------------------------------------------- ticker
    async def ticker(self) -> None:
        try:
            while not self._stopping:
                await asyncio.sleep(1.5)
                try:
                    await self._tick()
                except Exception:
                    log.exception("ticker iteration failed")
        except asyncio.CancelledError:
            raise

    async def _tick(self) -> None:
        now = self.now()
        tz = self.tz
        # Never use a timeout shorter than the agents' 15 s heartbeat interval
        # (older agents do not answer the application-level ping). The settings
        # API enforces 20 s; this clamp also protects databases created by an
        # older version that allowed 10 s.
        timeout = max(20, int(self.cfg.get("offline_timeout_seconds", 25) or 25))
        mono = time.monotonic()
        # 1. ping devices + drop silently dead connections
        if mono - self._last_ping > 5:
            self._last_ping = mono
            for conn in list(self.connections.values()):
                await self._send(conn, {"type": "ping", "ts": iso(now)})
                if mono - conn.last_seen > timeout:
                    log.info("device %s silent for %.1fs (limit %ss); closing connection",
                             conn.device_id, mono - conn.last_seen, timeout)
                    await self._send(conn, {"type": "timeout"})
                    try:
                        await conn.ws.close(code=1001)
                    except Exception:
                        pass
        # 2. evaluate every device; push lock messages + admin updates on change
        schedules = self.list_schedules()
        rows = self.db.query("SELECT * FROM devices")
        changed_devices: list[str] = []
        for row in rows:
            device = self.remove_stale_override(dict(row)) if row["override_state"] else dict(row)
            state = compute_lock(device, schedules, now, tz)
            payload = payload_for_client(state)
            key = json.dumps(payload, sort_keys=True)
            if self._last_lock_payload.get(device["id"]) != key:
                self._last_lock_payload[device["id"]] = key
                self._lock_state_since[device["id"]] = mono
                changed_devices.append(device["id"])
                conn = self.connections.get(device["id"])
                if conn is not None:
                    await self._send(conn, {"type": "lock", "state": payload})
            # Expired override cleanup might have changed DB contents; mark.
            if row["override_state"] and not device.get("override_state"):
                changed_devices.append(device["id"])
            # A mismatching report inside the 18 s grace window must still be
            # caught later; the agent only sends state when it changes, so do
            # not rely on another report arriving after the grace period.
            if (row["reported_locked"] is not None and
                    bool(row["reported_locked"]) != state.locked and
                    self.connections.get(device["id"]) is not None):
                await self._check_lock_tamper(device["id"], mono)
        for device_id in set(changed_devices):
            await self.push_device(device_id)
        # Schedule boundaries (and any other lock-state change) make pending
        # unlock requests stale; hide them from administrators once the device
        # is no longer locked.
        await self.expire_stale_unlock_requests()

    # --------------------------------------------------------------- lifecycle
    async def start(self) -> None:
        self._stopping = False
        if self._ticker_task is None or self._ticker_task.done():
            self._ticker_task = asyncio.create_task(self.ticker(), name="ilock-ticker")

    async def disconnect_for_restore(self, keep_admin_id: int | None) -> None:
        """Drop live connections and caches before/after a full data restore.

        Imported rows replace every device and all accounts except the
        importing administrator. Existing WebSockets must not keep writing old
        in-memory state into the restored database, so device connections are
        forgotten first (their close handlers then become no-ops) and every
        other admin connection is closed. The importing admin's connection is
        kept so the browser can continue without a login round-trip.
        """
        self._cancel_offline_tasks()
        devices = list(self.connections.values())
        self.connections.clear()
        for conn in devices:
            try:
                await conn.ws.close(code=1012)
            except Exception:
                pass
        for admin in list(self.admins):
            if keep_admin_id is not None and admin.admin_id == keep_admin_id:
                continue
            self.admins.discard(admin)
            for device_id in list(admin.subscribed):
                subs = self._screen_subs.get(device_id)
                if subs and admin in subs:
                    subs.discard(admin)
            admin.subscribed.clear()
            try:
                await admin.ws.close(code=4001)
            except Exception:
                pass
        for admin in self.admins:
            admin.subscribed.clear()
        self._screen_subs.clear()
        self._last_lock_payload.clear()
        self._lock_state_since.clear()
        self._tamper_seen.clear()
        self._unlock_request_seen.clear()
        self._unlock_resolving.clear()
        self._unlock_rate.clear()
        self._accident_seen.clear()
        self._web_alert_seen.clear()
        self.pending_unlocks.clear()
        self._last_ping = 0.0

    async def stop(self) -> None:
        self._stopping = True
        self._cancel_offline_tasks()
        if self._ticker_task is not None:
            self._ticker_task.cancel()
            try:
                await self._ticker_task
            except (asyncio.CancelledError, Exception):
                pass
            self._ticker_task = None
        for conn in list(self.connections.values()):
            try:
                await conn.ws.close(code=1001)
            except Exception:
                pass
        self.connections.clear()
        self.admins.clear()
