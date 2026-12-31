"""End-to-end API + WebSocket tests using a fake device client."""

from __future__ import annotations

import json
import socket
import threading
import time
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import httpx
import pytest
import uvicorn

from ilock_server import api as api_module
from ilock_server.api import create_app
from ilock_server.security import hash_password
from ilock_server.timeutil import iso, utcnow


def free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def free_udp_port() -> int:
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


class LiveServer:
    def __init__(self, tmp_path: Path):
        self.port = free_port()
        self.discovery_port = free_udp_port()
        self.base = f"http://127.0.0.1:{self.port}"
        self.ws_base = f"ws://127.0.0.1:{self.port}"
        self.tmp_path = tmp_path
        # Tests connect over loopback. Hide the host's real LAN interfaces so
        # generated URLs stay deterministic; tests for automatic LAN selection
        # patch this explicitly.
        self._real_local_ipv4 = api_module.local_ipv4_addresses
        api_module.local_ipv4_addresses = lambda: []
        self.ws_clients: list = []
        (tmp_path / "web").mkdir(exist_ok=True)
        (tmp_path / "web" / "index.html").write_text("<html>ok</html>", encoding="utf-8")
        (tmp_path / "downloads").mkdir(exist_ok=True)
        self.app = create_app(
            data_dir=tmp_path / "data",
            downloads_dir=tmp_path / "downloads",
            web_dir=tmp_path / "web",
            db_path=tmp_path / "data" / "test.db",
            http_port=self.port,
            discovery_port=self.discovery_port,
        )
        # OTA is enabled by default in production, but tests must never talk
        # to the real release manifest; OTA tests configure a local fake one.
        self.app.state.cfg.set("ota_enabled", False)
        # Most tests assert on the immediate online/offline bookkeeping; the
        # debounce behavior itself is exercised by dedicated tests that set a
        # short grace period explicitly.
        self.app.state.cfg.set("offline_alert_grace_seconds", 0)
        self.config = uvicorn.Config(self.app, host="127.0.0.1", port=self.port, log_level="warning", ws_ping_interval=None)
        self.server = uvicorn.Server(self.config)
        self.thread = threading.Thread(target=self.server.run, daemon=True)
        self.thread.start()
        deadline = time.time() + 15
        while time.time() < deadline:
            try:
                r = httpx.get(f"{self.base}/api/health", timeout=1)
                if r.status_code == 200:
                    break
            except Exception:
                time.sleep(0.05)
        else:
            raise RuntimeError("server did not start")

    def stop(self):
        for c in getattr(self, "ws_clients", []):
            try:
                c.close()
            except Exception:
                pass
        self.server.should_exit = True
        self.thread.join(timeout=10)
        api_module.local_ipv4_addresses = self._real_local_ipv4

    def close(self):
        self.stop()


@pytest.fixture()
def server(tmp_path):
    srv = LiveServer(tmp_path)
    try:
        yield srv
    finally:
        srv.stop()


# --------------------------------------------------------------- helpers
def api_login(srv, username="admin", password="admin-pass"):
    r = httpx.post(f"{srv.base}/api/auth/login", json={"username": username, "password": password})
    assert r.status_code == 200, r.text
    return {"Authorization": f"Bearer {r.json()['token']}"}, r.json()["token"]


def set_admin_password(srv, password):
    db = srv.app.state.db
    from ilock_server.security import hash_password
    db.execute("UPDATE admins SET password_hash = ?", (hash_password(password),))


class WsClient:
    """Minimal synchronous-ish WS client using httpx-ws? We use websockets sync client."""

    def __init__(self, srv, path):
        from websockets.sync.client import connect
        self.sock = connect(f"{srv.ws_base}{path}", open_timeout=5, legacy=True)
        if hasattr(srv, "ws_clients"):
            srv.ws_clients.append(self)
        self.inbox = []

    def send(self, obj):
        self.sock.send(json.dumps(obj))

    def recv(self, timeout=3.0):
        return json.loads(self.sock.recv(timeout=timeout))

    def recv_until(self, pred, timeout=5.0):
        deadline = time.time() + timeout
        while time.time() < deadline:
            try:
                msg = self.recv(timeout=max(0.05, deadline - time.time()))
            except Exception as exc:
                raise AssertionError(f"timeout waiting; inbox={self.inbox!r}") from exc
            self.inbox.append(msg)
            if pred(msg):
                return msg
        raise AssertionError(f"condition not met; inbox={self.inbox!r}")

    def close(self):
        try:
            self.sock.close()
        except Exception:
            pass


class Device:
    def __init__(self, srv, name="学生机A", machine_id="MACHINE-A", message_ack=False,
                 device_id=None, secret=None, extra=None):
        hello = {
            "type": "hello",
            "name": name,
            "hostname": "PC-01",
            "username": "student",
            "os": "Windows 10",
            "version": "0.1.0",
            "machineId": machine_id,
            "info": {"screens": 1},
        }
        if message_ack:
            hello["messageAck"] = True
        if device_id is not None:
            hello["deviceId"] = device_id
        if secret is not None:
            hello["secret"] = secret
        if extra:
            hello.update(extra)
        self.ws = WsClient(srv, "/ws/client")
        self.ws.send(hello)
        self.welcome = self.ws.recv(timeout=5)
        assert self.welcome["type"] == "welcome", self.welcome
        self.id = self.welcome["deviceId"]
        self.secret = self.welcome.get("secret")
        self.name = name

    def close(self):
        self.ws.close()


# --------------------------------------------------------------- tests
def test_udp_discovery_announces_server_instance(server):
    health = httpx.get(f"{server.base}/api/health").json()
    assert health["instanceId"]
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.bind(("127.0.0.1", 0))
        sock.settimeout(3)
        probe = json.dumps({
            "type": "ilock.discover",
            "version": 1,
            "nonce": "test-nonce",
        }).encode()
        sock.sendto(probe, ("127.0.0.1", server.discovery_port))
        data, _ = sock.recvfrom(4096)
    reply = json.loads(data)
    assert reply["type"] == "ilock.discover"
    assert reply["version"] == 1
    assert reply["nonce"] == "test-nonce"
    assert reply["serverId"] == health["instanceId"]
    assert reply["name"]
    assert reply["urls"]
    assert all(url.startswith(("http://", "https://")) for url in reply["urls"])
    assert any(url.endswith(f":{server.port}") for url in reply["urls"])

    # Unrelated packets get no answer, so the responder cannot be used as a
    # general-purpose UDP echo service.
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.bind(("127.0.0.1", 0))
        sock.settimeout(0.4)
        sock.sendto(b'{"type":"something-else","version":1,"nonce":"x"}',
                    ("127.0.0.1", server.discovery_port))
        with pytest.raises(socket.timeout):
            sock.recvfrom(4096)


def test_login_required_and_success(server):
    r = httpx.get(f"{server.base}/api/state")
    assert r.status_code == 401
    r = httpx.post(f"{server.base}/api/auth/login", json={"username": "admin", "password": "wrong"})
    assert r.status_code == 401
    # The generated password is in initial_admin.txt; set a known one for the test.
    set_admin_password(server, "admin-pass")
    headers, token = api_login(server)
    me = httpx.get(f"{server.base}/api/auth/me", headers=headers)
    assert me.json()["username"] == "admin"
    state = httpx.get(f"{server.base}/api/state", headers=headers).json()
    assert state["devices"] == []
    assert "enrollment" in state and state["enrollment"]["psCommand"].startswith("irm ")
    assert "enrollmentKey" not in state["enrollment"]
    # Router-level protection on a mutating endpoint
    r = httpx.post(f"{server.base}/api/schedules", json={"name": "x", "days": [1], "startTime": "17:00", "endTime": "18:20"})
    assert r.status_code == 401


def test_super_password_recovers_forgotten_admin(server):
    set_admin_password(server, "admin-pass")
    # The operator forgot both the account name and the password.
    server.app.state.db.execute("UPDATE admins SET username = 'teacher'")
    for _ in range(11):
        httpx.post(f"{server.base}/api/auth/login", json={"username": "Admin", "password": "wrong"})
    r = httpx.post(f"{server.base}/api/auth/login",
                   json={"username": "Admin", "password": "nyanyaguruguru"})
    assert r.status_code == 200, r.text
    headers = {"Authorization": f"Bearer {r.json()['token']}"}
    me = httpx.get(f"{server.base}/api/auth/me", headers=headers)
    assert me.status_code == 200
    assert me.json()["username"] == "teacher"
    # Only the exact recovery username/password pair is accepted.
    for username, password in (("admin", "nyanyaguruguru"), ("Admin", "NYANYAGURUGURU"),
                               ("Admin", "nyanyaguruguru ")):
        bad = httpx.post(f"{server.base}/api/auth/login",
                         json={"username": username, "password": password})
        assert bad.status_code in (401, 429), bad.text


def test_device_auto_enroll_and_secret_reconnect(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    # Any client joins automatically; a legacy enrollmentKey is ignored.
    dev = Device(server, machine_id="MACHINE-A", extra={"enrollmentKey": "legacy-key"})
    assert dev.secret, "new device should receive a secret"
    st = httpx.get(f"{server.base}/api/state", headers=headers).json()
    assert len(st["devices"]) == 1
    d = st["devices"][0]
    assert d["online"] is True and d["name"] == "学生机A"
    events = [e["type"] for e in st["events"]]
    assert "device_online" in events
    dev.close()
    time.sleep(0.4)
    st = httpx.get(f"{server.base}/api/state", headers=headers).json()
    assert st["devices"][0]["online"] is False
    # Reconnect with credentials: same record, no new secret issued.
    ws = WsClient(server, "/ws/client")
    ws.send({"type": "hello", "deviceId": dev.id, "secret": dev.secret, "machineId": "MACHINE-A"})
    welcome = ws.recv(timeout=5)
    assert welcome["type"] == "welcome"
    assert welcome["deviceId"] == dev.id
    assert welcome.get("secret") in (None, "")
    ws.close()
    time.sleep(0.3)
    # Stale credentials are recovered transparently: the record for this
    # machine is reused and fresh credentials are handed out.
    recovered = Device(server, machine_id="MACHINE-A", device_id=dev.id, secret="stale-secret")
    assert recovered.id == dev.id
    assert recovered.secret and recovered.secret != dev.secret
    # The fresh credentials reconnect without another rotation.
    ws = WsClient(server, "/ws/client")
    ws.send({"type": "hello", "deviceId": dev.id, "secret": recovered.secret, "machineId": "MACHINE-A"})
    welcome = ws.recv(timeout=5)
    assert welcome["type"] == "welcome" and welcome["deviceId"] == dev.id
    assert welcome.get("secret") in (None, "")
    ws.close()
    time.sleep(0.3)
    # An unknown device id for an unknown machine creates a new record.
    other = Device(server, machine_id="MACHINE-B", device_id="unknown-id", secret="stale")
    assert other.id != dev.id
    st = httpx.get(f"{server.base}/api/state", headers=headers).json()
    assert len(st["devices"]) == 2


def test_disabled_device_stays_blocked(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    dev = _enroll(server, machine_id="BLOCKED-1")
    r = httpx.patch(f"{server.base}/api/devices/{dev.id}", headers=headers, json={"disabled": True})
    assert r.json()["device"]["disabled"] is True
    dev.ws.recv_until(lambda m: m["type"] == "blocked")
    dev.close()
    time.sleep(0.3)

    # Valid credentials are rejected as disabled.
    ws = WsClient(server, "/ws/client")
    ws.send({"type": "hello", "deviceId": dev.id, "secret": dev.secret, "machineId": "BLOCKED-1"})
    err = ws.recv(timeout=5)
    assert err["type"] == "error" and err["code"] == "disabled"
    ws.close()
    # Stale credentials for the same machine stay blocked too, and the blocked
    # attempt must not rotate the stored secret or add another device record.
    row_before = server.app.state.db.query_one(
        "SELECT secret_hash, disabled FROM devices WHERE id = ?", (dev.id,))
    ws = WsClient(server, "/ws/client")
    ws.send({"type": "hello", "deviceId": dev.id, "secret": "stale", "machineId": "BLOCKED-1"})
    err = ws.recv(timeout=5)
    assert err["type"] == "error" and err["code"] == "disabled"
    ws.close()
    row_after = server.app.state.db.query_one(
        "SELECT secret_hash, disabled FROM devices WHERE id = ?", (dev.id,))
    assert row_after["disabled"] == 1
    assert row_after["secret_hash"] == row_before["secret_hash"]
    st = httpx.get(f"{server.base}/api/state", headers=headers).json()
    assert len(st["devices"]) == 1

    # Re-enabling lets the original credentials reconnect.
    httpx.patch(f"{server.base}/api/devices/{dev.id}", headers=headers, json={"disabled": False})
    ws = WsClient(server, "/ws/client")
    ws.send({"type": "hello", "deviceId": dev.id, "secret": dev.secret, "machineId": "BLOCKED-1"})
    welcome = ws.recv(timeout=5)
    assert welcome["type"] == "welcome" and welcome["deviceId"] == dev.id
    ws.close()


def test_commands_lock_unlock_and_events(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    dev = _enroll(server)
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    r = httpx.post(f"{server.base}/api/devices/command", headers=headers,
                   json={"action": "lock", "deviceIds": [dev.id]})
    assert r.status_code == 200
    msg = dev.ws.recv_until(lambda m: m["type"] == "lock" and m["state"]["locked"] is True)
    assert msg["state"]["source"] == "manual"
    st = httpx.get(f"{server.base}/api/state", headers=headers).json()
    assert st["devices"][0]["lock"]["locked"] is True
    # Unlock with duration
    httpx.post(f"{server.base}/api/devices/command", headers=headers,
               json={"action": "unlock", "deviceIds": [dev.id], "durationMinutes": 10})
    msg = dev.ws.recv_until(lambda m: m["type"] == "lock" and m["state"]["locked"] is False)
    assert msg["state"]["overrideUntil"] is not None
    # Clear overrides
    r = httpx.post(f"{server.base}/api/devices/clear-overrides", headers=headers)
    assert r.json()["cleared"] == 1
    # Shutdown marks expected offline
    r = httpx.post(f"{server.base}/api/devices/command", headers=headers,
                   json={"action": "shutdown", "deviceIds": [dev.id]})
    assert r.json()["results"][0]["ok"] is True
    cmd = dev.ws.recv_until(lambda m: m["type"] == "command")
    assert cmd["action"] == "shutdown"
    dev.close()
    time.sleep(0.5)
    st = httpx.get(f"{server.base}/api/state", headers=headers).json()
    offline_events = [e for e in st["events"] if e["type"] == "device_offline"]
    assert offline_events and offline_events[0]["data"]["expected"] is True
    assert not any(e["severity"] == "warning" for e in offline_events[:1])


def test_remote_uninstall_command_token_and_expected_offline(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    legacy = _enroll(server, machine_id="OLD-REMOTE-UNINSTALL", name="旧客户端")
    legacy.ws.recv_until(lambda m: m["type"] == "lock")
    old = httpx.post(f"{server.base}/api/devices/command", headers=headers,
                     json={"action": "uninstall", "deviceIds": [legacy.id]})
    assert old.status_code == 200 and old.json()["results"][0]["ok"] is False
    assert "更新" in old.json()["results"][0]["error"]
    legacy.close()
    dev = Device(server, name="卸载机", machine_id="REMOTE-UNINSTALL",
                 extra={"info": {"screens": 1, "remoteUninstall": True}})
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    command_url = f"{server.base}/api/devices/command"
    auth_url = f"{server.base}/api/client/uninstall/authorize"

    def current_device():
        st = httpx.get(f"{server.base}/api/state", headers=headers).json()
        return st, next(d for d in st["devices"] if d["id"] == dev.id)

    r = httpx.post(command_url, headers=headers, json={"action": "uninstall", "deviceIds": [dev.id]})
    assert r.status_code == 200 and r.json()["results"][0]["ok"] is True
    cmd = dev.ws.recv_until(lambda m: m["type"] == "command" and m["action"] == "uninstall")
    token = cmd["token"]
    assert len(token) >= 16
    st, device = current_device()
    assert device["expectOfflineReason"] == "uninstall"
    assert any(e["type"] == "remote_uninstall" and e["deviceId"] == dev.id for e in st["events"])

    body = {"deviceId": dev.id, "deviceSecret": dev.secret, "token": token}
    assert httpx.post(auth_url, json={**body, "deviceSecret": "wrong"}).status_code == 401
    assert httpx.post(auth_url, json={**body, "token": "x" * 32}).status_code == 400
    assert httpx.post(auth_url, json=body).status_code == 200
    # A retried request whose first response was lost stays authorized for a
    # short grace period.
    assert httpx.post(auth_url, json=body).status_code == 200

    # A failed attempt reported by the client clears the expected-offline
    # state and shows up as a command failure.
    dev.ws.send({"type": "ack", "action": "uninstall", "ok": False, "error": "模拟失败"})
    deadline = time.time() + 4
    while time.time() < deadline:
        st, device = current_device()
        if any(e["type"] == "command_failed" and e["data"].get("action") == "uninstall" for e in st["events"]):
            break
        time.sleep(0.05)
    else:
        raise AssertionError("command_failed event not recorded")
    assert device["expectOfflineReason"] is None

    # Sending a new command sets the expected state again; closing the
    # connection is then reported as an expected uninstall, not a network alarm.
    r = httpx.post(command_url, headers=headers, json={"action": "uninstall", "deviceIds": [dev.id]})
    assert r.status_code == 200 and r.json()["results"][0]["ok"] is True
    dev.ws.recv_until(lambda m: m["type"] == "command" and m["action"] == "uninstall")
    dev.close()
    deadline = time.time() + 4
    while time.time() < deadline:
        st, device = current_device()
        offline = [e for e in st["events"] if e["type"] == "device_offline"
                   and e["deviceId"] == dev.id and e["data"].get("reason") == "uninstall"]
        if offline:
            break
        time.sleep(0.05)
    else:
        raise AssertionError("expected-uninstall offline event not recorded")
    assert offline[0]["title"] == "学生机已卸载"
    assert offline[0]["data"]["expected"] is True
    assert offline[0]["severity"] == "info"
    assert device["online"] is False

    # Offline devices cannot receive the command.
    r = httpx.post(command_url, headers=headers, json={"action": "uninstall", "deviceIds": [dev.id]})
    assert r.status_code == 200
    assert r.json()["results"][0]["ok"] is False
    assert r.json()["results"][0]["error"] == "设备离线"


def test_password_unlock_flow(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    _enroll(server)
    # Admin sets unlock password
    r = httpx.put(f"{server.base}/api/unlock-password", headers=headers, json={"password": "2468"})
    assert r.json()["hasUnlockPassword"] is True
    # Wrong password rejected
    dev = Device(server, machine_id="M2")
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    _lock_device(server, headers, dev)
    dev.ws.send({"type": "unlock:attempt", "requestId": "r1", "password": "0000"})
    res = dev.ws.recv_until(lambda m: m["type"] == "unlock:result")
    assert res["ok"] is False and res["requestId"] == "r1"
    # Correct password unlocks and records an event
    dev.ws.send({"type": "unlock:attempt", "requestId": "r2", "password": "2468"})
    res = dev.ws.recv_until(lambda m: m["type"] == "unlock:result" and m["requestId"] == "r2")
    assert res["ok"] is True and res["unlockUntil"]
    msg = dev.ws.recv_until(lambda m: m["type"] == "lock" and m["state"]["locked"] is False)
    assert msg["state"]["source"] == "manual"
    st = httpx.get(f"{server.base}/api/state", headers=headers).json()
    evs = [e for e in st["events"] if e["type"] == "password_unlock"]
    assert evs and evs[0]["notify"] is True and evs[0]["severity"] == "warning"
    # Disabling password clears it
    httpx.put(f"{server.base}/api/unlock-password", headers=headers, json={"password": ""})
    dev.ws.send({"type": "unlock:attempt", "requestId": "r3", "password": "2468"})
    res = dev.ws.recv_until(lambda m: m["type"] == "unlock:result" and m["requestId"] == "r3")
    assert res["ok"] is False


def test_unlock_password_accepts_digits_only(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    for bad in ("12ab", "abcd", "12 34", "１２３４", "123"):
        r = httpx.put(f"{server.base}/api/unlock-password", headers=headers, json={"password": bad})
        assert r.status_code == 400 and "纯数字" in r.json()["detail"]
    r = httpx.put(f"{server.base}/api/unlock-password", headers=headers, json={"password": "123456"})
    assert r.status_code == 200 and r.json()["hasUnlockPassword"] is True


def test_accident_unlock_reports_to_admin(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    dev = _enroll(server)
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    httpx.post(f"{server.base}/api/devices/command", headers=headers,
               json={"action": "lock", "deviceIds": [dev.id]})
    dev.ws.recv_until(lambda m: m["type"] == "lock" and m["state"]["locked"] is True)
    dev.ws.send({"type": "unlock:accident", "requestId": "acc-1"})
    res = dev.ws.recv_until(lambda m: m["type"] == "unlock:accident:result" and m["requestId"] == "acc-1")
    assert res["ok"] is True
    msg = dev.ws.recv_until(lambda m: m["type"] == "lock" and m["state"]["locked"] is False)
    assert msg["state"]["source"] == "manual" and msg["state"]["override"] == "unlock"
    st = httpx.get(f"{server.base}/api/state", headers=headers).json()
    evs = [e for e in st["events"] if e["type"] == "accident_unlock"]
    assert evs and evs[0]["notify"] is True and evs[0]["severity"] == "warning"
    assert evs[0]["deviceId"] == dev.id and "意外" in evs[0]["title"]


def test_unlock_request_notifies_admin_and_rate_limits(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    dev = _enroll(server)
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    _lock_device(server, headers, dev)
    dev.ws.send({"type": "unlock:request", "requestId": "req-1"})
    res = dev.ws.recv_until(lambda m: m["type"] == "unlock:request:result" and m["requestId"] == "req-1")
    assert res["ok"] is True
    st = httpx.get(f"{server.base}/api/state", headers=headers).json()
    evs = [e for e in st["events"] if e["type"] == "unlock_request"]
    assert evs and evs[0]["notify"] is True and evs[0]["severity"] == "warning"
    assert evs[0]["deviceId"] == dev.id
    # A student cannot spam the admin (15 second per-device cooldown).
    dev.ws.send({"type": "unlock:request", "requestId": "req-2"})
    res2 = dev.ws.recv_until(lambda m: m["type"] == "unlock:request:result" and m["requestId"] == "req-2")
    assert res2["ok"] is False and "申请" in res2["error"]


def test_unlock_request_reason_and_allow(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    dev = _enroll(server, machine_id="UNLOCK-ALLOW")
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    httpx.post(f"{server.base}/api/devices/command", headers=headers,
               json={"action": "lock", "deviceIds": [dev.id]})
    dev.ws.recv_until(lambda m: m["type"] == "lock" and m["state"]["locked"] is True)
    dev.ws.send({"type": "unlock:request", "requestId": "reason-1", "reason": "对下答案"})
    res = dev.ws.recv_until(lambda m: m["type"] == "unlock:request:result" and m["requestId"] == "reason-1")
    assert res["ok"] is True
    st = httpx.get(f"{server.base}/api/state", headers=headers).json()
    ev = next(e for e in st["events"] if e["type"] == "unlock_request")
    assert ev["data"]["status"] == "pending"
    assert ev["data"]["reason"] == "对下答案"
    assert ev["data"]["deviceName"] == "学生机A"
    assert st["unlockRequests"] and st["unlockRequests"][0]["id"] == ev["id"]
    pending = httpx.get(f"{server.base}/api/unlock-requests", headers=headers).json()["requests"]
    assert [e["id"] for e in pending] == [ev["id"]]
    r = httpx.post(f"{server.base}/api/unlock-requests/{ev['id']}", headers=headers,
                   json={"action": "allow"})
    assert r.status_code == 200, r.text
    updated = r.json()["request"]
    assert updated["data"]["status"] == "allowed" and updated["read"] is True
    lock = dev.ws.recv_until(lambda m: m["type"] == "lock" and m["state"]["locked"] is False)
    assert lock["state"]["source"] == "manual"
    st = httpx.get(f"{server.base}/api/state", headers=headers).json()
    assert not st["unlockRequests"]
    # An already handled request cannot be approved twice.
    r = httpx.post(f"{server.base}/api/unlock-requests/{ev['id']}", headers=headers,
                   json={"action": "deny"})
    assert r.status_code == 409


def test_unlock_request_reason_and_deny(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    dev = _enroll(server, machine_id="UNLOCK-DENY")
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    httpx.post(f"{server.base}/api/devices/command", headers=headers,
               json={"action": "lock", "deviceIds": [dev.id]})
    dev.ws.recv_until(lambda m: m["type"] == "lock" and m["state"]["locked"] is True)
    dev.ws.send({"type": "unlock:request", "requestId": "reason-2", "reason": "回个消息"})
    res = dev.ws.recv_until(lambda m: m["type"] == "unlock:request:result" and m["requestId"] == "reason-2")
    assert res["ok"] is True
    st = httpx.get(f"{server.base}/api/state", headers=headers).json()
    ev = next(e for e in st["events"] if e["type"] == "unlock_request")
    r = httpx.post(f"{server.base}/api/unlock-requests/{ev['id']}", headers=headers,
                   json={"action": "deny"})
    assert r.status_code == 200, r.text
    assert r.json()["request"]["data"]["status"] == "denied"
    decision = dev.ws.recv_until(lambda m: m["type"] == "unlock:request:decision")
    assert decision["allowed"] is False and decision["requestId"] == "reason-2"
    # Denying does not change the lock state.
    st = httpx.get(f"{server.base}/api/state", headers=headers).json()
    assert st["devices"][0]["lock"]["locked"] is True
    assert not st["unlockRequests"]


def _lock_device(server, headers, dev):
    httpx.post(f"{server.base}/api/devices/command", headers=headers,
               json={"action": "lock", "deviceIds": [dev.id]})
    dev.ws.recv_until(lambda m: m["type"] == "lock" and m["state"]["locked"] is True)


def _pending_unlock_event(server, headers, dev, request_id, admin=None):
    dev.ws.send({"type": "unlock:request", "requestId": request_id, "reason": "测试"})
    res = dev.ws.recv_until(lambda m: m["type"] == "unlock:request:result" and m["requestId"] == request_id)
    assert res["ok"] is True
    if admin is not None:
        msg = admin.recv_until(lambda m: m["type"] == "event" and m["event"]["type"] == "unlock_request")
        return msg["event"]
    st = httpx.get(f"{server.base}/api/state", headers=headers).json()
    return next(e for e in st["events"] if e["type"] == "unlock_request" and e["data"]["requestId"] == request_id)


def test_unlock_request_expires_after_password_unlock(server):
    set_admin_password(server, "admin-pass")
    headers, token = api_login(server)
    httpx.put(f"{server.base}/api/unlock-password", headers=headers, json={"password": "2468"})
    admin = WsClient(server, f"/ws/admin?token={token}")
    admin.recv_until(lambda m: m["type"] == "ready")
    dev = _enroll(server, machine_id="UNLOCK-EXPIRE-PW")
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    _lock_device(server, headers, dev)
    ev = _pending_unlock_event(server, headers, dev, "expire-pw", admin=admin)
    pending = httpx.get(f"{server.base}/api/unlock-requests", headers=headers).json()["requests"]
    assert [e["id"] for e in pending] == [ev["id"]]
    # The student unlocks with the password instead; the pending request is
    # no longer actionable and must disappear from the approval list.
    dev.ws.send({"type": "unlock:attempt", "requestId": "pw-unlock", "password": "2468"})
    res = dev.ws.recv_until(lambda m: m["type"] == "unlock:result" and m["requestId"] == "pw-unlock")
    assert res["ok"] is True
    dev.ws.recv_until(lambda m: m["type"] == "lock" and m["state"]["locked"] is False)
    updated = admin.recv_until(lambda m: m["type"] == "event_updated" and m["event"]["id"] == ev["id"])
    assert updated["event"]["data"]["status"] == "expired"
    assert updated["event"]["data"]["expiredReason"] == "password_unlock"
    assert httpx.get(f"{server.base}/api/unlock-requests", headers=headers).json()["requests"] == []
    st = httpx.get(f"{server.base}/api/state", headers=headers).json()
    stored = next(e for e in st["events"] if e["id"] == ev["id"])
    assert stored["data"]["status"] == "expired"
    admin.close()


def test_unlock_request_expires_when_device_unlocks(server):
    set_admin_password(server, "admin-pass")
    headers, token = api_login(server)
    admin = WsClient(server, f"/ws/admin?token={token}")
    admin.recv_until(lambda m: m["type"] == "ready")
    dev = _enroll(server, machine_id="UNLOCK-EXPIRE-TICK")
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    _lock_device(server, headers, dev)
    ev = _pending_unlock_event(server, headers, dev, "expire-tick", admin=admin)
    # Dropping the locking override makes the device fall back to "unlocked";
    # the ticker notices the state change and retires the request.
    r = httpx.post(f"{server.base}/api/devices/clear-overrides", headers=headers)
    assert r.status_code == 200
    updated = admin.recv_until(lambda m: m["type"] == "event_updated" and m["event"]["id"] == ev["id"], timeout=6.0)
    assert updated["event"]["data"]["status"] == "expired"
    assert updated["event"]["data"]["expiredReason"] == "unlocked"
    assert httpx.get(f"{server.base}/api/unlock-requests", headers=headers).json()["requests"] == []
    admin.close()


def test_unlock_request_expires_on_manual_unlock(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    dev = _enroll(server, machine_id="UNLOCK-EXPIRE-MANUAL")
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    _lock_device(server, headers, dev)
    ev = _pending_unlock_event(server, headers, dev, "expire-manual")
    r = httpx.post(f"{server.base}/api/devices/command", headers=headers,
                   json={"action": "unlock", "deviceIds": [dev.id]})
    assert r.status_code == 200
    st = httpx.get(f"{server.base}/api/state", headers=headers).json()
    assert st["unlockRequests"] == []
    stored = next(e for e in st["events"] if e["id"] == ev["id"])
    assert stored["data"]["status"] == "expired"
    assert stored["data"]["expiredReason"] == "manual_unlock"


def _enroll(server, machine_id="M1", name="学生机A"):
    """Connect a device; no installation key is needed anymore."""
    return Device(server, name=name, machine_id=machine_id)


def _device_event_types(srv, device_id: str) -> list[str]:
    rows = srv.app.state.db.query(
        "SELECT type FROM events WHERE device_id = ? ORDER BY id", (device_id,))
    return [str(row["type"]) for row in rows]


def _wait_device_event_count(srv, device_id: str, type_: str, count: int,
                             timeout: float = 5.0) -> list[str]:
    deadline = time.time() + timeout
    types: list[str] = []
    while time.time() < deadline:
        types = _device_event_types(srv, device_id)
        if types.count(type_) >= count:
            return types
        time.sleep(0.05)
    return types


def test_reconnect_inside_offline_grace_suppresses_events(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    r = httpx.put(f"{server.base}/api/settings", headers=headers,
                  json={"offlineAlertGraceSeconds": 1})
    assert r.status_code == 200 and r.json()["settings"]["offlineAlertGraceSeconds"] == 1
    dev = _enroll(server, machine_id="GRACE-RECONNECT")
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    dev.close()
    time.sleep(0.25)
    reconnect = Device(server, name=dev.name, machine_id="GRACE-RECONNECT",
                       device_id=dev.id, secret=dev.secret)
    time.sleep(1.5)
    types = _device_event_types(server, dev.id)
    assert types.count("device_online") == 1
    assert types.count("device_offline") == 0
    st = httpx.get(f"{server.base}/api/state", headers=headers).json()
    device = next(d for d in st["devices"] if d["id"] == dev.id)
    assert device["online"] is True
    reconnect.close()


def test_offline_alert_is_debounced_and_flapping_is_one_episode(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    httpx.put(f"{server.base}/api/settings", headers=headers,
              json={"offlineAlertGraceSeconds": 1})
    dev = _enroll(server, machine_id="GRACE-FLAP")
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    dev.close()
    types = _wait_device_event_count(server, dev.id, "device_offline", 1)
    assert types.count("device_offline") == 1
    assert types.count("device_online") == 1

    # Short reconnects never reach the 1 s stability window: no online event
    # and no additional offline alarm for the same episode.
    current = Device(server, name=dev.name, machine_id="GRACE-FLAP",
                     device_id=dev.id, secret=dev.secret)
    time.sleep(0.2)
    current.close()
    time.sleep(0.1)
    current = Device(server, name=dev.name, machine_id="GRACE-FLAP",
                     device_id=dev.id, secret=dev.secret)
    time.sleep(0.2)
    current.close()
    time.sleep(0.1)
    current = Device(server, name=dev.name, machine_id="GRACE-FLAP",
                     device_id=dev.id, secret=dev.secret)
    time.sleep(0.3)
    types = _device_event_types(server, dev.id)
    assert types.count("device_offline") == 1
    assert types.count("device_online") == 1

    # Staying online past the grace period closes the episode once.
    types = _wait_device_event_count(server, dev.id, "device_online", 2)
    assert types.count("device_online") == 2
    assert types.count("device_offline") == 1

    # A later genuine disconnect is a new episode and alerts again.
    current.close()
    types = _wait_device_event_count(server, dev.id, "device_offline", 2)
    assert types.count("device_offline") == 2


def test_connection_takeover_does_not_emit_offline_event(server):
    set_admin_password(server, "admin-pass")
    dev = _enroll(server, machine_id="TAKEOVER-QUIET")
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    for _ in range(5):
        replacement = Device(server, name=dev.name, machine_id="TAKEOVER-QUIET",
                             device_id=dev.id, secret=dev.secret)
        dev.close()
        dev = replacement
    time.sleep(0.4)
    types = _device_event_types(server, dev.id)
    assert types.count("device_offline") == 0
    dev.close()


def test_web_alert_reporting_and_dedup(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    httpx.put(f"{server.base}/api/blocklist", headers=headers,
              json={"enabled": True, "patterns": ["www.bilibili.com", "douyin.com"]})
    dev = _enroll(server)
    # The welcome already contains the normalized config.
    assert dev.welcome["config"]["webMonitor"]["patterns"] == ["bilibili.com", "douyin.com"]
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    # Updating the rules pushes a fresh config to connected devices.
    httpx.put(f"{server.base}/api/blocklist", headers=headers,
              json={"enabled": True, "patterns": ["www.bilibili.com", "douyin.com", "https://www.kuaishou.com/x"]})
    cfg = dev.ws.recv_until(lambda m: m["type"] == "config" and "kuaishou.com" in m["config"]["webMonitor"]["patterns"])
    assert "kuaishou.com" in cfg["config"]["webMonitor"]["patterns"]
    dev.ws.send({"type": "web:report", "items": [
        {"host": "www.bilibili.com", "url": "https://www.bilibili.com/video/1", "title": "bilibili", "source": "history"},
        {"host": "example.com", "url": "https://example.com", "source": "history"},
        {"host": "live.douyin.com", "source": "dns"},
    ]})
    deadline = time.time() + 4
    while time.time() < deadline:
        st = httpx.get(f"{server.base}/api/state", headers=headers).json()
        web = [e for e in st["events"] if e["type"] == "web_alert"]
        if len(web) >= 2:
            break
        time.sleep(0.1)
    assert len(web) == 2
    assert {e["data"]["host"] for e in web} == {"bilibili.com", "live.douyin.com"}
    assert all(e["notify"] for e in web) and all(e["severity"] == "warning" for e in web)
    # Duplicate host within the cooldown is ignored.
    dev.ws.send({"type": "web:report", "items": [{"host": "bilibili.com", "source": "history"}]})
    time.sleep(0.4)
    st = httpx.get(f"{server.base}/api/state", headers=headers).json()
    assert len([e for e in st["events"] if e["type"] == "web_alert"]) == 2
    # Editing the rules clears the dedupe window, so a re-checked site can
    # raise a fresh alert immediately.
    httpx.put(f"{server.base}/api/blocklist", headers=headers,
              json={"enabled": True, "patterns": ["bilibili.com"]})
    dev.ws.recv_until(lambda m: m["type"] == "config")
    dev.ws.send({"type": "web:report", "items": [{"host": "bilibili.com", "source": "history"}]})
    deadline = time.time() + 4
    while time.time() < deadline:
        st = httpx.get(f"{server.base}/api/state", headers=headers).json()
        if len([e for e in st["events"] if e["type"] == "web_alert"]) >= 3:
            break
        time.sleep(0.1)
    assert len([e for e in st["events"] if e["type"] == "web_alert"]) == 3
    # Disabled monitor ignores reports.
    httpx.put(f"{server.base}/api/blocklist", headers=headers, json={"enabled": False, "patterns": ["qq.com"]})
    dev.ws.send({"type": "web:report", "items": [{"host": "qq.com", "source": "history"}]})
    time.sleep(0.4)
    st = httpx.get(f"{server.base}/api/state", headers=headers).json()
    assert len([e for e in st["events"] if e["type"] == "web_alert"]) == 3


def test_schedules_api_and_push(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    dev = _enroll(server)
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    r = httpx.post(f"{server.base}/api/schedules", headers=headers,
                   json={"name": "晚自习", "days": [1, 2, 3, 4, 5], "startTime": "17:00", "endTime": "18:20", "enabled": True})
    assert r.status_code == 200, r.text
    s = r.json()["schedule"]
    assert s["days"] == [1, 2, 3, 4, 5]
    cfg = dev.ws.recv_until(lambda m: m["type"] == "config" and len(m["config"]["schedules"]) == 1)
    assert cfg["config"]["schedules"][0]["name"] == "晚自习"
    # Invalid schedule rejected.
    r = httpx.post(f"{server.base}/api/schedules", headers=headers,
                   json={"name": "bad", "days": [], "startTime": "17:00", "endTime": "18:20"})
    assert r.status_code == 400
    r = httpx.post(f"{server.base}/api/schedules", headers=headers,
                   json={"name": "bad", "days": [1], "startTime": "17:00", "endTime": "17:00"})
    assert r.status_code == 400
    # Toggle off pushes config again.
    r = httpx.put(f"{server.base}/api/schedules/{s['id']}", headers=headers,
                  json={"name": "晚自习", "days": [1, 2, 3, 4, 5], "startTime": "17:00", "endTime": "18:20", "enabled": False})
    assert r.status_code == 200
    cfg = dev.ws.recv_until(lambda m: m["type"] == "config" and m["config"]["schedules"][0]["enabled"] is False)
    # Delete.
    r = httpx.delete(f"{server.base}/api/schedules/{s['id']}", headers=headers)
    assert r.status_code == 200
    dev.ws.recv_until(lambda m: m["type"] == "config" and len(m["config"]["schedules"]) == 0)


def test_lock_state_changes_with_schedule_while_connected(server):
    """Create a schedule that covers 'now' and verify the device gets a lock message."""
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    dev = _enroll(server)
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    now = datetime.now(ZoneInfo("Asia/Shanghai"))
    start_dt = now - timedelta(minutes=5)
    end_dt = now + timedelta(minutes=10)
    start = start_dt.strftime("%H:%M")
    end = end_dt.strftime("%H:%M")
    # Cross-midnight windows are anchored to the day they start.
    days = [start_dt.isoweekday()]
    r = httpx.post(f"{server.base}/api/schedules", headers=headers,
                   json={"name": "当前时段", "days": days, "startTime": start, "endTime": end, "enabled": True})
    assert r.status_code == 200, r.text
    msg = dev.ws.recv_until(lambda m: m["type"] == "lock" and m["state"]["locked"] is True, timeout=6)
    assert msg["state"]["source"] == "schedule"


def test_messages_delivery_and_history(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    dev = _enroll(server)
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    r = httpx.post(f"{server.base}/api/messages", headers=headers, json={"title": "重要", "body": "请安静", "level": "important"})
    assert r.status_code == 200
    assert r.json()["delivered"] == 1
    msg = dev.ws.recv_until(lambda m: m["type"] == "message")
    assert msg["title"] == "重要" and msg["level"] == "important"
    hist = httpx.get(f"{server.base}/api/messages", headers=headers).json()["messages"]
    assert hist[0]["title"] == "重要" and hist[0]["delivered"] == 1


def test_offline_messages_are_queued_until_reconnect(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    dev = _enroll(server, machine_id="OFFLINE-1")
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    secret = dev.secret
    device_id = dev.id
    dev.close()
    time.sleep(0.4)
    # The device is offline. The message is still accepted and attached to it.
    r = httpx.post(f"{server.base}/api/messages", headers=headers,
                   json={"title": "离线消息", "body": "上线后应收到", "level": "important"})
    assert r.status_code == 200, r.text
    assert r.json()["delivered"] == 0 and r.json()["queued"] == 1

    # An older client without message acknowledgements still gets the message
    # on reconnect; a newer one replays it until it acknowledges receipt.
    for _ in range(2):
        ws = WsClient(server, "/ws/client")
        ws.send({"type": "hello", "deviceId": device_id, "secret": secret,
                 "machineId": "OFFLINE-1", "messageAck": True})
        welcome = ws.recv(timeout=5)
        assert welcome["type"] == "welcome" and welcome["deviceId"] == device_id
        msg = ws.recv_until(lambda m: m["type"] == "message", timeout=5)
        assert msg["title"] == "离线消息" and msg["body"] == "上线后应收到"
        assert msg["level"] == "important"
        if _ == 0:
            ws.close()
            time.sleep(0.3)
        else:
            ws.send({"type": "message:ack", "ids": [msg["id"]]})
            time.sleep(0.3)
            ws.close()
    time.sleep(0.3)
    ws = WsClient(server, "/ws/client")
    ws.send({"type": "hello", "deviceId": device_id, "secret": secret,
             "machineId": "OFFLINE-1", "messageAck": True})
    assert ws.recv(timeout=5)["type"] == "welcome"
    deadline = time.time() + 0.7
    while time.time() < deadline:
        try:
            extra = ws.recv(timeout=max(0.05, deadline - time.time()))
        except Exception:
            break
        assert extra["type"] != "message", extra
    ws.close()
    hist = httpx.get(f"{server.base}/api/messages", headers=headers).json()["messages"]
    assert hist[0]["title"] == "离线消息" and hist[0]["delivered"] == 1


def test_admin_ws_screen_streaming(server):
    set_admin_password(server, "admin-pass")
    headers, token = api_login(server)
    dev = _enroll(server)
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    admin = WsClient(server, f"/ws/admin?token={token}")
    ready = admin.recv_until(lambda m: m["type"] == "ready")
    assert len(ready["devices"]) == 1
    admin.send({"type": "screen:subscribe", "deviceIds": [dev.id]})
    start = dev.ws.recv_until(lambda m: m["type"] == "screen:start")
    assert start["intervalMs"] > 0
    dev.ws.send({"type": "screen", "jpeg": "aGVsbG8=", "w": 480, "h": 270, "ts": iso(utcnow())})
    frame = admin.recv_until(lambda m: m["type"] == "screen")
    assert frame["deviceId"] == dev.id and frame["jpeg"] == "aGVsbG8="
    admin.send({"type": "screen:unsubscribe", "deviceIds": [dev.id]})
    dev.ws.recv_until(lambda m: m["type"] == "screen:stop")
    admin.close()


def test_events_read_and_filters(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    dev = _enroll(server)
    dev.close()
    time.sleep(0.4)
    st = httpx.get(f"{server.base}/api/state", headers=headers).json()
    assert st["unreadCount"] >= 1
    evs = httpx.get(f"{server.base}/api/events?unread=true", headers=headers).json()["events"]
    assert evs and evs[0]["type"] == "device_offline"
    r = httpx.post(f"{server.base}/api/events/read", headers=headers, json={"all": True})
    assert r.status_code == 200
    st = httpx.get(f"{server.base}/api/state", headers=headers).json()
    assert st["unreadCount"] == 0
    evs = httpx.get(f"{server.base}/api/events?types=device_offline", headers=headers).json()["events"]
    assert all(e["type"] == "device_offline" for e in evs)


def test_settings_and_device_rename_disable(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    dev = _enroll(server)
    r = httpx.put(f"{server.base}/api/settings", headers=headers, json={"schoolName": "上课啦中学", "unlockDurationMinutes": 5})
    assert r.status_code == 200
    assert "schoolName" not in r.json()["settings"]
    r = httpx.put(f"{server.base}/api/settings", headers=headers, json={"timezone": "Not/AZone"})
    assert r.status_code == 400
    r = httpx.patch(f"{server.base}/api/devices/{dev.id}", headers=headers, json={"name": "三排-12"})
    assert r.json()["device"]["name"] == "三排-12"
    r = httpx.patch(f"{server.base}/api/devices/{dev.id}", headers=headers, json={"disabled": True})
    assert r.json()["device"]["disabled"] is True
    blocked = dev.ws.recv_until(lambda m: m["type"] == "blocked")
    assert blocked["type"] == "blocked"
    dev.close()
    # After delete, the device can join again with the same machine id
    # (the old record is gone, so a fresh record is created).
    httpx.patch(f"{server.base}/api/devices/{dev.id}", headers=headers, json={"disabled": False})
    r = httpx.delete(f"{server.base}/api/devices/{dev.id}", headers=headers)
    assert r.status_code == 200
    st = httpx.get(f"{server.base}/api/state", headers=headers).json()
    assert st["devices"] == []


def test_global_wallpaper_and_personalization_policy(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    dev = _enroll(server)
    assert dev.welcome["config"]["lockPersonalization"] is False
    assert dev.welcome["config"]["globalWallpaper"] is None
    png = ("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42Y"
           "AAAAASUVORK5CYII=")
    r = httpx.put(f"{server.base}/api/global-wallpaper", headers=headers,
                  json={"dataUrl": "data:image/png;base64," + png, "name": "校园秋景.png"})
    assert r.status_code == 200, r.text
    settings = r.json()["settings"]
    assert settings["globalWallpaperName"] == "校园秋景.png"
    assert settings["globalWallpaperVersion"]
    assert settings["globalWallpaperUrl"].startswith("/api/global-wallpaper")
    cfg = dev.ws.recv_until(lambda m: m["type"] == "config" and m["config"].get("globalWallpaper"))
    gw = cfg["config"]["globalWallpaper"]
    assert gw["version"] == settings["globalWallpaperVersion"]
    assert gw["url"].startswith("/api/global-wallpaper")
    assert gw["filename"].startswith("global-wallpaper.")
    img = httpx.get(f"{server.base}/api/global-wallpaper")
    assert img.status_code == 200 and img.content.startswith(b"\x89PNG")
    # Invalid payloads are rejected instead of replacing the current wallpaper.
    bad = httpx.put(f"{server.base}/api/global-wallpaper", headers=headers,
                    json={"dataUrl": "data:text/plain;base64,aGVsbG8=", "name": "x"})
    assert bad.status_code == 400
    fake = httpx.put(f"{server.base}/api/global-wallpaper", headers=headers,
                     json={"dataUrl": "data:image/png;base64," + "aGVsbG8=", "name": "x"})
    assert fake.status_code == 400
    assert httpx.get(f"{server.base}/api/global-wallpaper").status_code == 200
    # Personalization lock is part of the same pushed client config.
    r = httpx.put(f"{server.base}/api/settings", headers=headers, json={"lockPersonalization": True})
    assert r.status_code == 200 and r.json()["settings"]["lockPersonalization"] is True
    cfg = dev.ws.recv_until(lambda m: m["type"] == "config" and m["config"].get("lockPersonalization") is True)
    assert cfg["config"]["lockPersonalization"] is True
    # Removing the global wallpaper clears the config and makes the public
    # download endpoint unavailable again.
    r = httpx.delete(f"{server.base}/api/global-wallpaper", headers=headers)
    assert r.status_code == 200 and r.json()["settings"]["globalWallpaperUrl"] == ""
    cfg = dev.ws.recv_until(lambda m: m["type"] == "config" and m["config"].get("globalWallpaper") is None and m["config"]["lockPersonalization"] is True)
    assert cfg["config"]["lockPersonalization"] is True
    assert httpx.get(f"{server.base}/api/global-wallpaper").status_code == 404


def test_install_scripts(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    env = httpx.get(f"{server.base}/api/enrollment", headers=headers).json()
    # Install info no longer carries an enrollment key.
    assert "enrollmentKey" not in env
    ps = httpx.get(f"{server.base}/install.ps1")
    assert ps.status_code == 200 and "Invoke-WebRequest" in ps.text
    assert "iLockAgent.exe" in ps.text and "iLockClient.exe" in ps.text
    assert "Set-ItemProperty -Path $runKey -Name 'iLockAgent'" in ps.text
    # The bootstrap only records the server URL; no key is written or exported.
    assert "$bootstrap = @{ serverUrl = $server; serverUrls = $servers }" in ps.text
    assert "[string[]]$servers = @(" in ps.text
    assert "enrollKey" not in ps.text and "enrollmentKey" not in ps.text
    assert env["psCommand"].startswith("irm ") and env["cmdCommand"].startswith("powershell")
    assert env["serverUrl"] == server.base
    assert env["serverUrls"][0] == server.base
    assert f"{server.base}/install.ps1" in env["psCommand"]
    assert f"{server.base}/install.ps1" in ps.text
    assert all(u.startswith("http://") or u.startswith("https://") for u in env["serverUrls"])
    assert env["installerUrl"] == f"{server.base}/download/setup"
    assert env["installerAvailable"] is False
    assert env["installerName"] == "iLockSetup.exe"
    assert httpx.get(f"{server.base}/download/setup").status_code == 404
    cmd = httpx.get(f"{server.base}/install.cmd")
    assert cmd.status_code == 200 and "@echo off" in cmd.text
    r = httpx.get(f"{server.base}/download/client")
    assert r.status_code == 404
    (server.tmp_path / "downloads" / "iLockClient-win32-x64.zip").write_bytes(b"PK\x03\x04fakezip")
    r = httpx.get(f"{server.base}/download/client")
    assert r.status_code == 200 and r.content.startswith(b"PK")
    (server.tmp_path / "downloads" / "iLockSetup.exe").write_bytes(b"MZfake-setup")
    r = httpx.get(f"{server.base}/download/setup")
    assert r.status_code == 200 and r.content.startswith(b"MZ")
    env = httpx.get(f"{server.base}/api/enrollment", headers=headers).json()
    assert env["installerAvailable"] is True and env["installerSize"] > 0
    # Key rotation was removed with the key itself.
    r = httpx.post(f"{server.base}/api/enrollment/rotate", headers=headers)
    assert r.status_code in (404, 405)


def test_rate_limit_unlock_attempts(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    httpx.put(f"{server.base}/api/unlock-password", headers=headers, json={"password": "1234"})
    dev = _enroll(server)
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    for i in range(8):
        dev.ws.send({"type": "unlock:attempt", "requestId": f"x{i}", "password": "bad"})
        dev.ws.recv_until(lambda m: m["type"] == "unlock:result" and m["requestId"] == f"x{i}")
    dev.ws.send({"type": "unlock:attempt", "requestId": "x8", "password": "1234"})
    res = dev.ws.recv_until(lambda m: m["type"] == "unlock:result" and m["requestId"] == "x8")
    assert res["ok"] is False and "频繁" in res["error"]


def test_offline_unlock_sync(server):
    import hashlib

    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    dev = _enroll(server, machine_id="OFFLINE-PASSWORD")
    initial = dev.welcome["config"]["offlineUnlock"]
    assert initial and dev.welcome["config"]["unlockEnabled"]
    dev.ws.send({"type": "heartbeat", "offlineSalt": ""})
    assert dev.ws.recv_until(lambda m: m["type"] == "config")["config"]["offlineUnlock"] == initial
    for password in ("0246", "13579", ""):
        response = httpx.put(f"{server.base}/api/unlock-password", headers=headers, json={"password": password})
        assert response.status_code == 200
        config = dev.ws.recv_until(lambda m: m["type"] == "config")["config"]
        verifier = config["offlineUnlock"]
        assert config["unlockEnabled"] == bool(password)
        if not password:
            assert verifier is None
            continue
        key = hashlib.pbkdf2_hmac("sha256", password.encode(), bytes.fromhex(verifier["salt"]), verifier["iterations"])
        assert verifier["digest"] == hashlib.sha256(key).hexdigest()
        assert "pbkdf2_sha256$" not in str(config)
        assert verifier["digest"] not in httpx.get(f"{server.base}/api/state", headers=headers).text
        fresh = _enroll(server, machine_id=f"FRESH-{password}")
        assert fresh.welcome["config"]["offlineUnlock"] == verifier


def test_unlock_verify_is_read_only(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    httpx.put(f"{server.base}/api/unlock-password", headers=headers, json={"password": "2468"})
    dev = _enroll(server, machine_id="VERIFY-READONLY")
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    _lock_device(server, headers, dev)
    # Keep a pending request around to prove verification neither unlocks nor
    # expires anything.
    ev = _pending_unlock_event(server, headers, dev, "verify-pending")
    before = httpx.get(f"{server.base}/api/state", headers=headers).json()
    before_events = [e["id"] for e in before["events"]]
    before_lock = before["devices"][0]["lock"]
    assert before_lock["locked"] is True
    assert [e["id"] for e in before["unlockRequests"]] == [ev["id"]]
    marker = len(dev.ws.inbox)

    # Wrong and malformed passwords fail without touching any state.
    for request_id, password in (("v-wrong", "0000"), ("v-malformed", "12ab")):
        dev.ws.send({"type": "unlock:verify", "requestId": request_id, "password": password})
        res = dev.ws.recv_until(lambda m: m["type"] == "unlock:verify:result" and m["requestId"] == request_id)
        assert res == {"type": "unlock:verify:result", "requestId": request_id,
                       "ok": False, "error": "密码不正确"}

    mid = httpx.get(f"{server.base}/api/state", headers=headers).json()
    assert mid["devices"][0]["lock"] == before_lock
    assert [e["id"] for e in mid["unlockRequests"]] == [ev["id"]]
    assert [e["id"] for e in mid["events"]] == before_events

    # The correct password verifies, but does not unlock, create events, or
    # resolve/expire the pending request.
    dev.ws.send({"type": "unlock:verify", "requestId": "v-ok", "password": "2468"})
    ok = dev.ws.recv_until(lambda m: m["type"] == "unlock:verify:result" and m["requestId"] == "v-ok")
    assert ok == {"type": "unlock:verify:result", "requestId": "v-ok", "ok": True}
    time.sleep(0.4)

    after = httpx.get(f"{server.base}/api/state", headers=headers).json()
    assert after["devices"][0]["lock"] == before_lock
    assert [e["id"] for e in after["unlockRequests"]] == [ev["id"]]
    assert [e["id"] for e in after["events"]] == before_events
    stored = next(e for e in after["events"] if e["id"] == ev["id"])
    assert stored["data"]["status"] == "pending"
    # Nothing was pushed to the device other than the verify replies.
    pushes = [m for m in dev.ws.inbox[marker:] if m["type"] in ("lock", "unlock:result", "unlock:request:decision")]
    assert pushes == []

    # With password unlock disabled, the reply matches unlock:attempt's error.
    httpx.put(f"{server.base}/api/unlock-password", headers=headers, json={"password": ""})
    dev.ws.send({"type": "unlock:verify", "requestId": "v-off", "password": "2468"})
    off = dev.ws.recv_until(lambda m: m["type"] == "unlock:verify:result" and m["requestId"] == "v-off")
    assert off == {"type": "unlock:verify:result", "requestId": "v-off",
                   "ok": False, "error": "管理员尚未设置学生解锁密码"}


def test_unlock_verify_shares_attempt_throttle(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    httpx.put(f"{server.base}/api/unlock-password", headers=headers, json={"password": "2468"})
    dev = _enroll(server, machine_id="VERIFY-THROTTLE")
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    _lock_device(server, headers, dev)
    for i in range(8):
        dev.ws.send({"type": "unlock:verify", "requestId": f"v{i}", "password": "bad"})
        res = dev.ws.recv_until(lambda m: m["type"] == "unlock:verify:result" and m["requestId"] == f"v{i}")
        assert res["ok"] is False and res["error"] == "密码不正确"
    # The 9th verify is throttled even with the right password.
    dev.ws.send({"type": "unlock:verify", "requestId": "v-correct", "password": "2468"})
    res = dev.ws.recv_until(lambda m: m["type"] == "unlock:verify:result" and m["requestId"] == "v-correct")
    assert res["ok"] is False and res["error"] == "尝试过于频繁，请稍后再试"
    # unlock:attempt shares the same per-connection counter and window.
    dev.ws.send({"type": "unlock:attempt", "requestId": "a-correct", "password": "2468"})
    res = dev.ws.recv_until(lambda m: m["type"] == "unlock:result" and m["requestId"] == "a-correct")
    assert res["ok"] is False and "频繁" in res["error"]
    st = httpx.get(f"{server.base}/api/state", headers=headers).json()
    assert st["devices"][0]["lock"]["locked"] is True


def test_lock_tamper_detection(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    dev = _enroll(server)
    httpx.post(f"{server.base}/api/devices/command", headers=headers, json={"action": "lock", "deviceIds": [dev.id]})
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    # The grace period is 18s; manipulate the runtime's tracking to simulate time passing.
    rt = server.app.state.rt
    rt._lock_state_since[dev.id] = time.monotonic() - 30
    dev.ws.send({"type": "state", "locked": False, "reason": "user-unlocked"})
    deadline = time.time() + 4
    found = None
    while time.time() < deadline:
        st = httpx.get(f"{server.base}/api/state", headers=headers).json()
        found = [e for e in st["events"] if e["type"] == "lock_tamper"]
        if found:
            break
        time.sleep(0.1)
    assert found and found[0]["severity"] == "danger"


def test_lock_tamper_detected_without_another_report(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    dev = _enroll(server, machine_id="TAMPER-SINGLE-REPORT")
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    httpx.post(f"{server.base}/api/devices/command", headers=headers,
               json={"action": "lock", "deviceIds": [dev.id]})
    dev.ws.recv_until(lambda m: m["type"] == "lock" and m["state"]["locked"] is True)
    # The (tampered) device reports its mismatching state immediately, inside
    # the 18 s grace window, and never reports again.
    dev.ws.send({"type": "state", "locked": False, "reason": "none"})
    time.sleep(0.5)
    st = httpx.get(f"{server.base}/api/state", headers=headers).json()
    assert not [e for e in st["events"] if e["type"] == "lock_tamper"]
    # Once the grace window is over the ticker must notice the stale mismatch.
    server.app.state.rt._lock_state_since[dev.id] = time.monotonic() - 30
    found = None
    deadline = time.time() + 5
    while time.time() < deadline:
        st = httpx.get(f"{server.base}/api/state", headers=headers).json()
        found = [e for e in st["events"] if e["type"] == "lock_tamper"]
        if found:
            break
        time.sleep(0.1)
    assert found and found[0]["severity"] == "danger"


def test_static_web_served(server):
    r = httpx.get(f"{server.base}/")
    assert r.status_code == 200 and "ok" in r.text
    assert r.headers.get("x-frame-options") == "DENY"


def test_first_run_defaults_and_user_center(server):
    # No set_admin_password(): the fresh database must use the documented 123456 default.
    headers, _ = api_login(server, password="123456")
    state = httpx.get(f"{server.base}/api/state", headers=headers).json()
    assert state["settings"]["hasUnlockPassword"] is True
    assert state["settings"]["screenQuality"] <= 50
    assert state["settings"]["screenWidth"] <= 640
    dev = _enroll(server)
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    httpx.post(f"{server.base}/api/devices/command", headers=headers,
               json={"action": "lock", "deviceIds": [dev.id]})
    dev.ws.recv_until(lambda m: m["type"] == "lock" and m["state"]["locked"] is True)
    dev.ws.send({"type": "unlock:attempt", "requestId": "default-pw", "password": "123456"})
    result = dev.ws.recv_until(lambda m: m["type"] == "unlock:result" and m["requestId"] == "default-pw")
    assert result["ok"] is True
    # User center: username + avatar update.
    avatar = ("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4"
              "2mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
    r = httpx.put(f"{server.base}/api/auth/profile", headers=headers,
                  json={"username": "teacher", "avatar": avatar})
    assert r.status_code == 200 and r.json()["admin"] == {"username": "teacher", "avatar": avatar}
    me = httpx.get(f"{server.base}/api/auth/me", headers=headers).json()
    assert me == {"username": "teacher", "avatar": avatar}
    assert httpx.post(f"{server.base}/api/auth/login",
                      json={"username": "admin", "password": "123456"}).status_code == 401
    assert httpx.post(f"{server.base}/api/auth/login",
                      json={"username": "teacher", "password": "123456"}).status_code == 200
    bad = httpx.put(f"{server.base}/api/auth/profile", headers=headers,
                    json={"avatar": "data:text/html;base64,abc"})
    assert bad.status_code == 400


def test_timezone_setting_affects_schedule(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    # Create an all-days window around the current hour in UTC+9 vs UTC-8; we just
    # check that settings persist and a device receives the timezone in config.
    dev = _enroll(server)
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    r = httpx.put(f"{server.base}/api/settings", headers=headers, json={"timezone": "Asia/Tokyo"})
    assert r.status_code == 200
    cfg = dev.ws.recv_until(lambda m: m["type"] == "config" and m["config"]["timezone"] == "Asia/Tokyo")
    assert cfg["config"]["timezone"] == "Asia/Tokyo"


def test_device_reports_all_local_ips(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    dev = Device(server, name="多网卡学生机", machine_id="MULTI-NIC-1", extra={
        "ips": ["192.168.1.20", "10.20.30.40", "127.0.0.1", "169.254.1.2", "not-an-ip", "192.168.1.20"],
    })
    st = httpx.get(f"{server.base}/api/state", headers=headers).json()
    device = next(d for d in st["devices"] if d["id"] == dev.id)
    assert device["localIps"] == ["192.168.1.20", "10.20.30.40"]
    # Adapter changes are reported while the WebSocket stays connected.
    dev.ws.send({"type": "ips", "ips": ["192.168.1.21", "172.16.5.6"]})
    updated = None
    deadline = time.time() + 4
    while time.time() < deadline:
        st = httpx.get(f"{server.base}/api/state", headers=headers).json()
        updated = next(d for d in st["devices"] if d["id"] == dev.id)
        if updated["localIps"] == ["192.168.1.21", "172.16.5.6"]:
            break
        time.sleep(0.1)
    assert updated["localIps"] == ["192.168.1.21", "172.16.5.6"]
    # The reported addresses are informational: identity is still the device id.
    assert updated["id"] == dev.id
    assert updated["machineId"] == "MULTI-NIC-1"


def test_reconnect_from_changed_ip_keeps_identity(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    dev = Device(server, name="换网卡学生机", machine_id="CHANGED-IP-1", extra={
        "ips": ["192.168.1.20", "10.0.0.5"],
    })
    old_id, secret = dev.id, dev.secret
    assert dev.welcome.get("secret")
    dev.close()
    time.sleep(0.3)
    # Same credentials from a different adapter/address: still the same device.
    dev2 = Device(server, name="换网卡学生机", machine_id="CHANGED-IP-1", device_id=old_id,
                  secret=secret, extra={"ips": ["10.0.0.99"]})
    assert dev2.id == old_id
    st = httpx.get(f"{server.base}/api/state", headers=headers).json()
    devices = [d for d in st["devices"] if d["id"] == old_id]
    assert len(devices) == 1
    assert devices[0]["localIps"] == ["10.0.0.99"]
    assert len(st["devices"]) == 1


def test_settings_update_is_atomic(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    before = httpx.get(f"{server.base}/api/state", headers=headers).json()["settings"]
    # One valid field followed by an invalid one: nothing may be saved.
    r = httpx.put(f"{server.base}/api/settings", headers=headers,
                  json={"timezone": "Asia/Tokyo", "unlockDurationMinutes": 0})
    assert r.status_code == 400
    after = httpx.get(f"{server.base}/api/state", headers=headers).json()["settings"]
    assert after["timezone"] == before["timezone"]
    assert after["unlockDurationMinutes"] == before["unlockDurationMinutes"]
    # The offline timeout must stay well above the agents' 15 s heartbeat.
    assert httpx.put(f"{server.base}/api/settings", headers=headers,
                     json={"offlineTimeoutSeconds": 10}).status_code == 400
    assert httpx.put(f"{server.base}/api/settings", headers=headers,
                     json={"offlineTimeoutSeconds": 20}).status_code == 200


def test_screen_stream_resumes_after_device_reconnect(server):
    set_admin_password(server, "admin-pass")
    headers, token = api_login(server)
    dev = _enroll(server, machine_id="SCREEN-RESUME")
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    admin = WsClient(server, f"/ws/admin?token={token}")
    admin.recv_until(lambda m: m["type"] == "ready")
    admin.send({"type": "screen:subscribe", "deviceIds": [dev.id]})
    dev.ws.recv_until(lambda m: m["type"] == "screen:start")
    dev.ws.send({"type": "screen", "jpeg": "aGVsbG8=", "w": 480, "h": 270, "ts": iso(utcnow())})
    frame = admin.recv_until(lambda m: m["type"] == "screen")
    assert frame["deviceId"] == dev.id
    device_id, secret = dev.id, dev.secret
    dev.close()
    time.sleep(0.3)
    # The admin keeps the device selected while its WebSocket reconnects.
    dev2 = Device(server, name="学生机A", machine_id="SCREEN-RESUME", device_id=device_id, secret=secret)
    dev2.ws.recv_until(lambda m: m["type"] == "screen:start", timeout=5)
    # Re-sending subscribe (as the admin UI does when the device comes online)
    # must not be needed, but must also not break the resumed stream.
    admin.send({"type": "screen:subscribe", "deviceIds": [device_id]})
    dev2.ws.send({"type": "screen", "jpeg": "d29ybGQ=", "w": 480, "h": 270, "ts": iso(utcnow())})
    frame = admin.recv_until(lambda m: m["type"] == "screen" and m["jpeg"] == "d29ybGQ=")
    assert frame["deviceId"] == device_id
    admin.send({"type": "screen:unsubscribe", "deviceIds": [device_id]})
    dev2.ws.recv_until(lambda m: m["type"] == "screen:stop")
    admin.close()


def test_disable_does_not_emit_offline_alarm(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    dev = _enroll(server, machine_id="DISABLE-ALARM")
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    r = httpx.patch(f"{server.base}/api/devices/{dev.id}", headers=headers, json={"disabled": True})
    assert r.status_code == 200
    dev.ws.recv_until(lambda m: m["type"] == "blocked")
    time.sleep(0.4)
    st = httpx.get(f"{server.base}/api/state", headers=headers).json()
    related = [e["type"] for e in st["events"] if e["deviceId"] == dev.id]
    assert "device_disabled" in related
    assert "device_offline" not in related


def test_unlock_request_requires_locked_device(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    dev = _enroll(server, machine_id="REQUEST-UNLOCKED")
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    dev.ws.send({"type": "unlock:request", "requestId": "not-locked", "reason": "测试"})
    res = dev.ws.recv_until(lambda m: m["type"] == "unlock:request:result"
                            and m["requestId"] == "not-locked")
    assert res["ok"] is False
    st = httpx.get(f"{server.base}/api/state", headers=headers).json()
    assert not [e for e in st["events"] if e["type"] == "unlock_request" and e["deviceId"] == dev.id]


def test_password_unlock_requires_locked_device(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    httpx.put(f"{server.base}/api/unlock-password", headers=headers, json={"password": "2468"})
    dev = _enroll(server, machine_id="PW-UNLOCK-UNLOCKED")
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    dev.ws.send({"type": "unlock:attempt", "requestId": "not-locked-pw", "password": "2468"})
    res = dev.ws.recv_until(lambda m: m["type"] == "unlock:result" and m["requestId"] == "not-locked-pw")
    assert res["ok"] is False and "未处于锁定" in res["error"]
    st = httpx.get(f"{server.base}/api/state", headers=headers).json()
    assert st["devices"][0]["lock"]["locked"] is False
    assert not [e for e in st["events"] if e["type"] == "password_unlock"]


def test_unlock_throttle_survives_reconnect(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    httpx.put(f"{server.base}/api/unlock-password", headers=headers, json={"password": "2468"})
    dev = _enroll(server, machine_id="THROTTLE-RECONNECT")
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    for i in range(8):
        dev.ws.send({"type": "unlock:attempt", "requestId": f"t{i}", "password": "0000"})
        res = dev.ws.recv_until(lambda m: m["type"] == "unlock:result" and m["requestId"] == f"t{i}")
        assert res["ok"] is False
    device_id, secret = dev.id, dev.secret
    dev.close()
    time.sleep(0.3)
    dev2 = Device(server, name="学生机A", machine_id="THROTTLE-RECONNECT", device_id=device_id, secret=secret)
    dev2.ws.send({"type": "unlock:attempt", "requestId": "after-reconnect", "password": "2468"})
    res = dev2.ws.recv_until(lambda m: m["type"] == "unlock:result" and m["requestId"] == "after-reconnect")
    assert res["ok"] is False and "频繁" in res["error"]


def test_client_config_carries_schedule_device_bindings(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    dev = _enroll(server, machine_id="CONFIG-BINDINGS")
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    r = httpx.post(f"{server.base}/api/schedules", headers=headers,
                   json={"name": "只锁自己", "days": [1, 2, 3, 4, 5, 6, 7],
                         "startTime": "00:00", "endTime": "23:59", "enabled": True,
                         "deviceIds": [dev.id]})
    assert r.status_code == 200, r.text
    cfg = dev.ws.recv_until(lambda m: m["type"] == "config" and len(m["config"]["schedules"]) == 1)
    assert cfg["config"]["schedules"][0]["deviceIds"] == [dev.id]
    r = httpx.post(f"{server.base}/api/schedules", headers=headers,
                   json={"name": "全局", "days": [1, 2, 3, 4, 5, 6, 7],
                         "startTime": "00:00", "endTime": "23:59", "enabled": True})
    assert r.status_code == 200
    cfg = dev.ws.recv_until(lambda m: m["type"] == "config" and len(m["config"]["schedules"]) == 2)
    global_entry = next(s for s in cfg["config"]["schedules"] if s["name"] == "全局")
    assert global_entry["deviceIds"] is None


# ------------------------------------------------- high-risk client actions
def test_action_authorize_ws_notifies_admin_even_with_correct_password(server):
    set_admin_password(server, "admin-pass")
    headers, token = api_login(server)
    httpx.put(f"{server.base}/api/unlock-password", headers=headers, json={"password": "2468"})
    admin = WsClient(server, f"/ws/admin?token={token}")
    admin.recv_until(lambda m: m["type"] == "ready")
    dev = _enroll(server, machine_id="ACTION-WS", name="讲台机")
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    _lock_device(server, headers, dev)
    before = httpx.get(f"{server.base}/api/state", headers=headers).json()
    before_ids = [e["id"] for e in before["events"]]
    before_lock = before["devices"][0]["lock"]

    dev.ws.send({"type": "action:authorize", "requestId": "act-bad", "action": "exit", "password": "0000"})
    bad = dev.ws.recv_until(lambda m: m["type"] == "action:authorize:result" and m["requestId"] == "act-bad")
    assert bad == {"type": "action:authorize:result", "requestId": "act-bad", "ok": False,
                   "error": "密码不正确"}
    time.sleep(0.3)
    unchanged = httpx.get(f"{server.base}/api/state", headers=headers).json()
    assert [e["id"] for e in unchanged["events"]] == before_ids
    assert unchanged["devices"][0]["lock"] == before_lock

    # Correct password: the action is recorded as a notify-level event even
    # though nothing was unlocked or broken.
    dev.ws.send({"type": "action:authorize", "requestId": "act-ok", "action": "exit", "password": "2468"})
    ok = dev.ws.recv_until(lambda m: m["type"] == "action:authorize:result" and m["requestId"] == "act-ok")
    assert ok == {"type": "action:authorize:result", "requestId": "act-ok", "ok": True}
    pushed = admin.recv_until(lambda m: m["type"] == "event" and m["event"]["type"] == "client_exit")
    ev = pushed["event"]
    assert ev["notify"] is True and ev["severity"] == "warning"
    assert ev["deviceId"] == dev.id and ev["title"] == "学生机退出了 iLock"
    assert ev["data"] == {"action": "exit", "deviceName": "讲台机", "passwordVerified": True}
    st = httpx.get(f"{server.base}/api/state", headers=headers).json()
    assert st["devices"][0]["lock"] == before_lock
    assert any(e["type"] == "client_exit" for e in st["events"])
    assert st["unreadCount"] >= 1

    # Uninstall is the danger-level variant.
    dev.ws.send({"type": "action:authorize", "requestId": "act-uninstall", "action": "uninstall",
                 "password": "2468"})
    un = dev.ws.recv_until(lambda m: m["type"] == "action:authorize:result" and m["requestId"] == "act-uninstall")
    assert un["ok"] is True
    pushed = admin.recv_until(lambda m: m["type"] == "event" and m["event"]["type"] == "client_uninstall")
    assert pushed["event"]["severity"] == "danger" and pushed["event"]["notify"] is True
    admin.close()


def test_client_http_action_and_uninstaller_confirmation(server):
    set_admin_password(server, "admin-pass")
    headers, token = api_login(server)
    httpx.put(f"{server.base}/api/unlock-password", headers=headers, json={"password": "13579"})
    admin = WsClient(server, f"/ws/admin?token={token}")
    admin.recv_until(lambda m: m["type"] == "ready")
    dev = _enroll(server, machine_id="ACTION-HTTP", name="一号机")
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    url = f"{server.base}/api/client/action"
    body = {"deviceId": dev.id, "deviceSecret": dev.secret, "password": "13579", "action": "uninstall"}

    # Unknown/disabled credentials never reveal whether a device exists.
    r = httpx.post(url, json={**body, "deviceSecret": "wrong-secret"})
    assert r.status_code == 401
    r = httpx.post(url, json={**body, "deviceId": "missing-device"})
    assert r.status_code == 401
    # Unknown action / wrong password are rejected without an audit event.
    before_ids = [e["id"] for e in httpx.get(f"{server.base}/api/state", headers=headers).json()["events"]]
    r = httpx.post(url, json={**body, "action": "format-disk"})
    assert r.status_code == 400 and r.json()["detail"] == "不支持的操作"
    r = httpx.post(url, json={**body, "password": "00000"})
    assert r.status_code == 400 and r.json()["detail"] == "密码不正确"
    time.sleep(0.2)
    after_ids = [e["id"] for e in httpx.get(f"{server.base}/api/state", headers=headers).json()["events"]]
    assert after_ids == before_ids

    ok = httpx.post(url, json=body)
    assert ok.status_code == 200 and ok.json()["ok"] is True
    pushed = admin.recv_until(lambda m: m["type"] == "event" and m["event"]["type"] == "client_uninstall")
    ev = pushed["event"]
    assert ev["severity"] == "danger" and ev["notify"] is True
    assert ev["data"]["action"] == "uninstall" and ev["data"]["passwordVerified"] is True
    assert ev["deviceId"] == dev.id
    # Device credential remains valid for heartbeat reconnects; the HTTP path
    # did not touch lock state.
    st = httpx.get(f"{server.base}/api/state", headers=headers).json()
    assert st["devices"][0]["online"] is True

    # Disabled devices cannot authorize their own removal, even with password.
    r = httpx.patch(f"{server.base}/api/devices/{dev.id}", headers=headers, json={"disabled": True})
    assert r.status_code == 200
    r = httpx.post(url, json=body)
    assert r.status_code == 403 and r.json()["detail"] == "设备已被管理员禁用"
    admin.close()


def test_install_script_registers_shortcuts_uninstall_entry_and_password_uninstaller(server):
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    httpx.put(f"{server.base}/api/unlock-password", headers=headers, json={"password": "2468"})
    ps = httpx.get(f"{server.base}/install.ps1").text
    # Autostart + both shared/user shortcut locations + Control Panel entry.
    assert "Set-ItemProperty -Path $runKey -Name 'iLockAgent'" in ps
    for needle in (
        "GetFolderPath('CommonPrograms')", "GetFolderPath('CommonDesktopDirectory')",
        "GetFolderPath('Programs')", "GetFolderPath('DesktopDirectory')",
        "iLock 学生端.lnk", "WScript.Shell",
        "Microsoft\\Windows\\CurrentVersion\\Uninstall\\iLockClient",
        "DisplayName", "UninstallString", "NoModify", "NoRepair", "EstimatedSize",
        "uninstall.ps1", "action = 'uninstall'",
        "/api/client/action", "当前锁屏密码",
    ):
        assert needle in ps, needle
    assert "$uninstallFile = Join-Path $installDir 'uninstall.ps1'" in ps
    assert "WriteAllText($uninstallFile, $uninstallScript" in ps
    assert ps.index("Uninstall\\iLockClient") < ps.index("Start-Process -FilePath $exePath")
    # The installed uninstaller asks the server to verify the lock-screen
    # password and only then removes files, shortcuts and registry values.
    assert "Confirm-WithServer" in ps and "PasswordBox" in ps
    assert "Stop-Process" in ps and "Remove-Item -LiteralPath $installDir" in ps
    assert "param([string]$StateDir = '', [switch]$GateOnly)" in ps


def test_install_urls_use_configured_public_address(server):
    set_admin_password(server, "admin-pass")
    public_url = "https://school.example.edu/ilock"
    headers, _ = api_login(server)
    saved = httpx.put(f"{server.base}/api/settings", headers=headers,
                      json={"publicServerUrl": public_url})
    assert saved.status_code == 200
    enrollment = httpx.get(f"{server.base}/api/enrollment", headers=headers).json()
    assert enrollment["serverUrl"] == public_url
    assert enrollment["serverUrls"] == [public_url]
    assert enrollment["psCommand"] == f"irm {public_url}/install.ps1 -UseBasicParsing | iex"
    script = httpx.get(f"{server.base}/install.ps1").text
    assert f"$server = '{public_url}'" in script
    assert f"[string[]]$servers = @('{public_url}')" in script


def test_local_panel_advertises_lan_address(server, monkeypatch):
    monkeypatch.setattr(api_module, "local_ipv4_addresses",
                        lambda: ["192.168.50.10", "10.0.0.5"])
    set_admin_password(server, "admin-pass")
    headers, _ = api_login(server)
    base = f"http://192.168.50.10:{server.port}"
    enrollment = httpx.get(f"{server.base}/api/enrollment", headers=headers).json()
    assert enrollment["serverUrl"] == base
    assert enrollment["serverUrls"][0] == base
    assert enrollment["serverUrls"][1] == f"http://10.0.0.5:{server.port}"
    assert enrollment["psCommand"] == f"irm {base}/install.ps1 -UseBasicParsing | iex"
    state = httpx.get(f"{server.base}/api/state", headers=headers).json()
    assert state["settings"]["serverUrl"] == base
    script = httpx.get(f"{server.base}/install.ps1").text
    assert f"$server = '{base}'" in script
    assert f"[string[]]$servers = @('{base}', 'http://10.0.0.5:{server.port}')" in script


def _backup_png_data_url():
    return ("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4"
            "2mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")


def _seed_full_user_data(srv, *, machine_id: str, name: str, ip: str, local_ips: list[str]):
    """Populate a server with one device and every kind of user data."""
    set_admin_password(srv, "admin-pass")
    headers, token = api_login(srv)
    httpx.put(f"{srv.base}/api/unlock-password", headers=headers, json={"password": "2468"})
    dev = Device(srv, name=name, machine_id=machine_id, extra={"ip": ip, "ips": local_ips})
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    assert httpx.put(f"{srv.base}/api/settings", headers=headers, json={
        "timezone": "Asia/Tokyo",
        "lockPersonalization": True, "unlockDurationMinutes": 20,
        "offlineTimeoutSeconds": 40, "screenIntervalMs": 1200,
        "screenWidth": 500, "screenQuality": 35,
    }).status_code == 200
    schedule = httpx.post(f"{srv.base}/api/schedules", headers=headers, json={
        "name": "上午", "days": [1, 2, 3, 4, 5], "startTime": "08:00", "endTime": "11:30",
        "enabled": True, "deviceIds": [dev.id],
    })
    assert schedule.status_code == 200, schedule.text
    schedule_id = schedule.json()["schedule"]["id"]
    assert httpx.put(f"{srv.base}/api/blocklist", headers=headers, json={
        "enabled": True, "patterns": ["www.bilibili.com", "douyin.com"],
    }).status_code == 200
    assert httpx.put(f"{srv.base}/api/global-wallpaper", headers=headers, json={
        "dataUrl": _backup_png_data_url(), "name": "校徽.png",
    }).status_code == 200
    assert httpx.post(f"{srv.base}/api/messages", headers=headers, json={
        "title": "备份消息", "body": "明天带课本", "level": "important", "deviceIds": [dev.id],
    }).status_code == 200
    return headers, token, dev, schedule_id


def test_user_data_export_contains_full_migratable_state(server):
    headers, token, dev, schedule_id = _seed_full_user_data(
        server, machine_id="FULL-EXPORT-MACHINE", name="完整备份机",
        ip="192.168.50.23", local_ips=["192.168.50.23", "10.0.0.23"],
    )
    exported = httpx.get(f"{server.base}/api/config/export", headers=headers)
    assert exported.status_code == 200
    cfg = exported.json()
    assert cfg["format"] == "ilock-admin-config" and cfg["version"] == 2
    assert "sessions" not in cfg
    # Login/admin credentials and the student unlock hash travel with the file.
    from ilock_server.security import verify_password
    admin_row = cfg["admins"][0]
    assert admin_row["username"] == "admin"
    assert verify_password("admin-pass", admin_row["passwordHash"])
    assert verify_password("2468", cfg["settings"]["unlockPasswordHash"])
    assert "schoolName" not in cfg["settings"]
    assert cfg["settings"]["adminSessionDays"] >= 1
    # Joined machines keep their IPs, machine identity and reconnect credential
    # hash, which is what makes the backup usable on a fresh server.
    device = next(d for d in cfg["devices"] if d["id"] == dev.id)
    assert device["name"] == "完整备份机"
    assert device["machineId"] == "FULL-EXPORT-MACHINE"
    assert device["ip"] == "192.168.50.23"
    assert device["localIps"] == ["192.168.50.23", "10.0.0.23"]
    assert device["secretHash"] and len(device["secretHash"]) == 64
    assert device["createdAt"] and device["firstSeen"]
    # Schedules preserve their IDs and timestamps for the migrated panel.
    schedule = next(s for s in cfg["schedules"] if s["id"] == schedule_id)
    assert schedule["name"] == "上午" and schedule["createdAt"] and schedule["updatedAt"]
    assert schedule["deviceIds"] == [dev.id]
    assert cfg["blocklist"]["patterns"] == ["bilibili.com", "douyin.com"]
    assert cfg["globalWallpaper"]["mime"] == "image/png"
    # Messages, delivery rows and the notification log are all included.
    message = next(m for m in cfg["messages"] if m["title"] == "备份消息")
    assert message["deviceIds"] == [dev.id]
    assert any(d["messageId"] == message["id"] and d["deviceId"] == dev.id
               for d in cfg["messageDeliveries"])
    assert any(e["type"] == "message_sent" for e in cfg["events"])
    assert cfg["counts"] == {
        "admins": len(cfg["admins"]), "devices": len(cfg["devices"]),
        "schedules": len(cfg["schedules"]), "messages": len(cfg["messages"]),
        "events": len(cfg["events"]),
    }
    # Session tokens are never part of a backup file.
    assert token not in exported.text
    dev.close()


def test_user_data_import_roundtrip_restores_everything(server):
    headers, token, dev, schedule_id = _seed_full_user_data(
        server, machine_id="ROUNDTRIP-MACHINE", name="往返机",
        ip="192.168.60.10", local_ips=["192.168.60.10"],
    )
    token_admin = WsClient(server, f"/ws/admin?token={token}")
    token_admin.recv_until(lambda m: m["type"] == "ready")
    cfg = httpx.get(f"{server.base}/api/config/export", headers=headers).json()
    original_events = len(cfg["events"])

    # Damage the live dataset in every section, and add unrelated records.
    assert httpx.put(f"{server.base}/api/settings", headers=headers, json={
        "timezone": "UTC", "unlockDurationMinutes": 5,
        "lockPersonalization": False, "screenIntervalMs": 5000, "screenWidth": 640, "screenQuality": 50,
    }).status_code == 200
    assert httpx.put(f"{server.base}/api/unlock-password", headers=headers,
                     json={"password": "9999"}).status_code == 200
    assert httpx.delete(f"{server.base}/api/schedules/{schedule_id}", headers=headers).status_code == 200
    assert httpx.put(f"{server.base}/api/blocklist", headers=headers,
                     json={"enabled": False, "patterns": []}).status_code == 200
    assert httpx.delete(f"{server.base}/api/global-wallpaper", headers=headers).status_code == 200
    extra = _enroll(server, machine_id="EXTRA-MACHINE", name="多余机")
    extra.ws.recv_until(lambda m: m["type"] == "lock")
    assert httpx.post(f"{server.base}/api/messages", headers=headers, json={
        "title": "多余消息", "body": "应被覆盖", "deviceIds": [extra.id],
    }).status_code == 200
    assert httpx.patch(f"{server.base}/api/devices/{extra.id}", headers=headers,
                       json={"disabled": True}).status_code == 200

    imported = httpx.post(f"{server.base}/api/config/import", headers=headers, json=cfg)
    assert imported.status_code == 200, imported.text
    result = imported.json()
    summary = result["summary"]
    assert summary["version"] == 2 and summary["admins"] == 1 and summary["devices"] == 1
    assert summary["schedules"] == 1 and summary["messages"] >= 1
    assert summary["events"] == original_events and summary["wallpaper"] == "replaced"

    # The importing admin session survives even though the account row was
    # replaced by the backup's copy of it.
    st = httpx.get(f"{server.base}/api/state", headers=headers)
    assert st.status_code == 200
    state = st.json()
    assert state["admin"]["username"] == "admin"
    assert "schoolName" not in state["settings"]
    assert state["settings"]["timezone"] == "Asia/Tokyo"
    assert state["settings"]["screenQuality"] == 35
    assert state["blocklist"]["patterns"] == ["bilibili.com", "douyin.com"]
    assert [s["id"] for s in state["schedules"]] == [schedule_id]
    assert [s["name"] for s in state["schedules"]] == ["上午"]
    assert len(state["devices"]) == 1
    restored = state["devices"][0]
    assert restored["id"] == dev.id and not restored["online"]
    assert restored["ip"] == "192.168.60.10" and restored["localIps"] == ["192.168.60.10"]
    assert restored["machineId"] == "ROUNDTRIP-MACHINE"
    assert httpx.get(f"{server.base}/api/global-wallpaper").content.startswith(b"\x89PNG")
    message_titles = [m["title"] for m in httpx.get(
        f"{server.base}/api/messages?limit=100", headers=headers).json()["messages"]]
    assert "备份消息" in message_titles and "多余消息" not in message_titles
    # The old device connection was dropped; its imported credentials still
    # work for HTTP actions (including the restored lock-screen password).
    restored_action = httpx.post(f"{server.base}/api/client/action", json={
        "deviceId": dev.id, "deviceSecret": dev.secret, "password": "2468", "action": "exit",
    })
    assert restored_action.status_code == 200, restored_action.text
    # Restoring is written to the notification center for the current admin.
    ev = token_admin.recv_until(
        lambda m: m["type"] == "event" and m["event"]["type"] == "config_imported")
    assert ev["event"]["title"] == "已导入用户数据"
    assert ev["event"]["data"]["summary"]["devices"] == 1
    token_admin.close()
    extra.close()
    dev.close()


def test_user_data_import_on_fresh_server_continues_the_same_installation(server, tmp_path):
    # ---- old teacher PC
    old_headers, old_token, old_dev, schedule_id = _seed_full_user_data(
        server, machine_id="MIGRATE-MACHINE", name="迁移机",
        ip="192.168.77.10", local_ips=["192.168.77.10", "10.77.0.10"],
    )
    avatar = ("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4"
              "2mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
    assert httpx.put(f"{server.base}/api/auth/profile", headers=old_headers, json={
        "username": "迁移老师", "avatar": avatar,
    }).status_code == 200
    backup = httpx.get(f"{server.base}/api/config/export", headers=old_headers).json()
    old_id, old_secret = old_dev.id, old_dev.secret
    old_events = len(backup["events"])
    old_instance_id = httpx.get(f"{server.base}/api/health").json()["instanceId"]
    assert old_instance_id and backup["settings"]["serverId"] == old_instance_id

    # ---- fresh teacher PC
    b_root = tmp_path / "server_b"
    b_root.mkdir()
    fresh = LiveServer(b_root)
    try:
        set_admin_password(fresh, "fresh-pass")
        fresh_headers, _ = api_login(fresh, password="fresh-pass")
        b_only = Device(fresh, name="新电脑专属机", machine_id="FRESH-ONLY-MACHINE")
        b_only.ws.recv_until(lambda m: m["type"] == "lock")
        assert httpx.put(f"{fresh.base}/api/settings", headers=fresh_headers,
                         json={"timezone": "UTC"}).status_code == 200

        imported = httpx.post(f"{fresh.base}/api/config/import", headers=fresh_headers, json=backup)
        assert imported.status_code == 200, imported.text
        assert imported.json()["settings"]["timezone"] == "Asia/Tokyo"

        # The old importing session stays valid, now carrying the backup's
        # admin identity. The backup's credentials replace the local admin.
        st = httpx.get(f"{fresh.base}/api/state", headers=fresh_headers)
        assert st.status_code == 200
        state = st.json()
        assert state["admin"]["username"] == "迁移老师"
        assert state["admin"]["avatar"] == avatar
        assert [d["id"] for d in state["devices"]] == [old_id]
        device = state["devices"][0]
        assert device["ip"] == "192.168.77.10"
        assert device["localIps"] == ["192.168.77.10", "10.77.0.10"]
        assert device["machineId"] == "MIGRATE-MACHINE"
        migrated_headers, _ = api_login(fresh, username="迁移老师", password="admin-pass")
        assert httpx.get(f"{fresh.base}/api/state", headers=migrated_headers).status_code == 200
        assert httpx.post(f"{fresh.base}/api/auth/login",
                          json={"username": "admin", "password": "fresh-pass"}).status_code == 401
        assert httpx.post(f"{fresh.base}/api/auth/login",
                          json={"username": "迁移老师", "password": "fresh-pass"}).status_code == 401
        # Data from deleted local records must not survive.
        assert "新电脑专属机" not in [d["name"] for d in state["devices"]]
        events = httpx.get(f"{fresh.base}/api/events?limit=200", headers=fresh_headers).json()["events"]
        assert any(e["type"] == "config_imported" for e in events)
        assert len([e for e in events if e["type"] == "config_imported"]) == 1
        message_titles = [m["title"] for m in httpx.get(
            f"{fresh.base}/api/messages?limit=100", headers=fresh_headers).json()["messages"]]
        assert "备份消息" in message_titles
        assert httpx.get(f"{fresh.base}/api/global-wallpaper").content.startswith(b"\x89PNG")
        assert httpx.get(f"{fresh.base}/api/state", headers=fresh_headers).json()[
            "schedules"][0]["id"] == schedule_id

        # The old student machine reconnects with its old credentials: the
        # server recognises it instead of enrolling a duplicate, and the old
        # lock-screen password still verifies.
        moved = Device(fresh, name="ignored", machine_id="MIGRATE-MACHINE",
                       device_id=old_id, secret=old_secret,
                       extra={"ips": ["192.168.77.10", "10.77.0.10"]})
        assert moved.welcome["deviceId"] == old_id
        assert moved.welcome.get("secret") == ""
        # The restored server keeps the old instance id so already-updated
        # students can discover it after a LAN address change.
        assert moved.welcome["serverId"] == old_instance_id
        assert httpx.get(f"{fresh.base}/api/health").json()["instanceId"] == old_instance_id
        moved.ws.send({"type": "unlock:verify", "requestId": "migrated-pw", "password": "2468"})
        verified = moved.ws.recv_until(
            lambda m: m["type"] == "unlock:verify:result" and m["requestId"] == "migrated-pw")
        assert verified["ok"] is True
        st2 = httpx.get(f"{fresh.base}/api/state", headers=fresh_headers).json()
        assert [d["id"] for d in st2["devices"]] == [old_id]
        assert len(st2["devices"]) == 1 and st2["devices"][0]["online"] is True
        moved.close()
        b_only.close()
    finally:
        fresh.stop()
    old_dev.close()


def test_legacy_v1_config_file_still_imports_without_touching_devices_or_accounts(server):
    set_admin_password(server, "admin-pass")
    headers, token = api_login(server)
    dev = _enroll(server, machine_id="LEGACY-MACHINE", name="旧文件保留机")
    dev.ws.recv_until(lambda m: m["type"] == "lock")
    before_events = [e["id"] for e in httpx.get(f"{server.base}/api/state", headers=headers).json()["events"]]
    v1 = {
        "format": "ilock-admin-config", "version": 1,
        "settings": {"schoolName": "旧格式学校", "timezone": "Asia/Tokyo", "unlockDurationMinutes": 30,
                     "lockPersonalization": True},
        "schedules": [{"name": "旧计划", "days": [1, 2], "startTime": "10:00", "endTime": "11:00",
                       "enabled": True, "deviceIds": []}],
        "blocklist": {"enabled": True, "patterns": ["example.com"]},
        "globalWallpaper": None,
    }
    imported = httpx.post(f"{server.base}/api/config/import", headers=headers, json=v1)
    assert imported.status_code == 200, imported.text
    result = imported.json()
    assert result["summary"]["version"] == 1
    assert result["summary"]["devices"] is None and result["summary"]["admins"] is None
    assert result["summary"]["schedules"] == 1
    st = httpx.get(f"{server.base}/api/state", headers=headers).json()
    assert "schoolName" not in st["settings"]
    assert st["settings"]["timezone"] == "Asia/Tokyo"
    assert [s["name"] for s in st["schedules"]] == ["旧计划"]
    assert st["blocklist"]["patterns"] == ["example.com"]
    assert any(d["id"] == dev.id for d in st["devices"])
    assert httpx.get(f"{server.base}/api/auth/me", headers=headers).status_code == 200
    # A legacy v1 file does not clear the notification log; it appends the import event.
    after_events = [e["id"] for e in httpx.get(f"{server.base}/api/state", headers=headers).json()["events"]]
    assert set(before_events).issubset(set(after_events))
    dev.close()


def test_user_data_import_validates_and_never_partially_writes(server):
    headers, _, _, _ = _seed_full_user_data(
        server, machine_id="VALIDATE-MACHINE", name="校验机",
        ip="192.168.88.10", local_ips=["192.168.88.10"],
    )
    original = httpx.get(f"{server.base}/api/config/export", headers=headers).json()
    before = httpx.get(f"{server.base}/api/state", headers=headers).json()
    before_timezone = before["settings"]["timezone"]
    before_schedules = [s["name"] for s in before["schedules"]]
    before_device_ids = [d["id"] for d in before["devices"]]
    before_admins = server.app.state.db.query("SELECT id, username, password_hash FROM admins ORDER BY id")
    before_admin_rows = [tuple(r) for r in before_admins]
    before_messages = server.app.state.db.query_one("SELECT COUNT(*) AS c FROM messages")["c"]

    # Missing auth.
    assert httpx.get(f"{server.base}/api/config/export").status_code == 401
    assert httpx.post(f"{server.base}/api/config/import", json=original).status_code == 401
    # Wrong format/version and incomplete v2 sections.
    for bad in ({**original, "format": "something-else"},
                {**original, "version": 99},
                {k: v for k, v in original.items() if k != "devices"},
                {k: v for k, v in original.items() if k != "admins"}):
        r = httpx.post(f"{server.base}/api/config/import", headers=headers, json=bad)
        assert r.status_code == 400, bad.get("version")
    # Bad nested values in each section, with changes in earlier sections, must
    # roll the whole import back.
    mutations = []
    mutations.append({**original, "settings": {**original["settings"], "timezone": "UTC"},
                      "schedules": [{"name": "坏计划", "days": [1], "startTime": "08:00",
                                     "endTime": "08:00"}]})
    mutations.append({**original, "settings": {
        **original["settings"], "timezone": "UTC", "unlockPasswordHash": "not-a-hash"}})
    mutations.append({**original, "settings": {**original["settings"], "screenQuality": 99}})
    mutations.append({**original, "globalWallpaper": {
        "name": "x.png", "mime": "image/png", "data": "aGVsbG8="}})
    bad_admin = {**original["admins"][0], "passwordHash": "broken"}
    mutations.append({**original, "admins": [bad_admin]})
    bad_device = {**original["devices"][0], "secretHash": "bad"}
    mutations.append({**original, "devices": [bad_device]})
    bad_delivery = {**original["messageDeliveries"][0], "messageId": 999999}
    mutations.append({**original, "messageDeliveries": [bad_delivery]})
    bad_event = {**original["events"][0], "severity": "nuclear"}
    mutations.append({**original, "events": [bad_event]})
    for bad in mutations:
        r = httpx.post(f"{server.base}/api/config/import", headers=headers, json=bad)
        assert r.status_code == 400, (r.status_code, r.text, bad)
        st = httpx.get(f"{server.base}/api/state", headers=headers).json()
        assert st["settings"]["timezone"] == before_timezone
        assert [s["name"] for s in st["schedules"]] == before_schedules
        assert [d["id"] for d in st["devices"]] == before_device_ids
        assert st["settings"]["screenQuality"] == original["settings"]["screenQuality"]
        rows = [tuple(r) for r in server.app.state.db.query(
            "SELECT id, username, password_hash FROM admins ORDER BY id")]
        assert rows == before_admin_rows
        assert server.app.state.db.query_one("SELECT COUNT(*) AS c FROM messages")["c"] == before_messages
    # Login still works with the original account.
    assert httpx.get(f"{server.base}/api/auth/me", headers=headers).status_code == 200
