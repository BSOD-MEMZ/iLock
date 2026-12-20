"""Focused bug probes for suspected iLock server issues.

Run with the server virtualenv Python:

    server\\.venv\\Scripts\\python.exe tools\\sim\\probes.py
"""

from __future__ import annotations

import asyncio
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import core  # noqa: E402


async def probe_screen_after_reconnect(srv: core.ServerProcess, admin: core.SimAdmin) -> None:
    print("\n== probe: screen stream after device reconnect ==")
    dev = core.SimDevice(101, srv.ws_base)
    await dev.open()
    admin.counts.clear()
    admin.screen_rx.clear()
    await admin.subscribe([dev.device_id])
    deadline = time.time() + 5
    while time.time() < deadline and not dev.screen_starts:
        await asyncio.sleep(0.05)
    print("initial screen:start received:", len(dev.screen_starts), "active:", dev.screen_active)
    await asyncio.sleep(0.5)
    frames_before = admin.screen_rx[dev.device_id]
    print("admin frames before reconnect:", frames_before)
    await dev.reconnect(valid=True)
    print("reconnected, still active locally:", dev.screen_active, "screen starts:", len(dev.screen_starts))
    # Mimic the admin UI's "device came online while I still consider it subscribed".
    await admin.subscribe([dev.device_id])
    await asyncio.sleep(2.5)
    print("device received new screen:start after reconnect+resubscribe:",
          len(dev.screen_starts) - 1)
    print("admin frames after reconnect:", admin.screen_rx[dev.device_id] - frames_before)
    print("server screen_active flag:", srv.app if False else "(not exposed)")
    await admin.unsubscribe([dev.device_id])
    await dev.close()


async def probe_takeover_spurious_offline(srv: core.ServerProcess, admin: core.SimAdmin) -> None:
    print("\n== probe: duplicate connection takeover offline events ==")
    dev = core.SimDevice(201, srv.ws_base, machine_id="TAKEOVER-MACHINE")
    await dev.open()
    await asyncio.sleep(0.2)
    d2 = core.SimDevice(202, srv.ws_base, machine_id=dev.machine_id)
    await d2.open(device_id=dev.device_id, secret=dev.secret)
    await asyncio.sleep(0.5)
    rows = srv.db_query(
        "SELECT id, type, title, device_id FROM events WHERE device_id = ? AND type IN ('device_offline','device_online') ORDER BY id",
        (dev.device_id,),
    )
    print("events after takeover:", [(r["id"], r["type"], r["title"]) for r in rows])
    # tear down both
    for d in (dev, d2):
        try:
            await d.close()
        except Exception:
            pass


async def probe_offline_timeout(srv: core.ServerProcess, admin: core.SimAdmin) -> None:
    print("\n== probe: offline timeout vs 15s heartbeat ==")
    status, body, _ = await admin.request(
        "PUT", "/api/settings", json_body={"offlineTimeoutSeconds": 10}, expect=(400,),
    )
    print("10s timeout rejected:", status, body)
    await admin.set_settings(offlineTimeoutSeconds=20)
    dev = core.SimDevice(301, srv.ws_base, heartbeat=15.0, respond_to_ping=False,
                         report_delay=1.5, auto_state=True)
    await dev.open()
    await asyncio.sleep(24)
    print("after 24s at min timeout 20s (old-agent heartbeat, no ping reply): timeouts=", dev.timeouts,
          "connected=", dev.connected, "close=", dev.close_info)
    print("device server-side online:", [d["online"] for d in (await admin.devices()) if d["id"] == dev.device_id])
    await dev.close()


async def probe_subscribe_more_than_64(srv: core.ServerProcess, admin: core.SimAdmin) -> None:
    print("\n== probe: subscribe 70 devices in one message ==")
    devs = [core.SimDevice(400 + i, srv.ws_base, heartbeat=60.0) for i in range(70)]
    await asyncio.gather(*(d.open() for d in devs))
    await admin.subscribe([d.device_id for d in devs])
    await asyncio.sleep(1.0)
    started = sum(1 for d in devs if d.screen_starts)
    print("devices that received screen:start:", started, "of", len(devs))
    await admin.unsubscribe([d.device_id for d in devs])
    await asyncio.sleep(0.3)
    await asyncio.gather(*(d.close() for d in devs), return_exceptions=True)


async def probe_disable_offline_alarm(srv: core.ServerProcess, admin: core.SimAdmin) -> None:
    print("\n== probe: disabling a connected device ==")
    dev = core.SimDevice(501, srv.ws_base)
    await dev.open()
    before = srv.db_query("SELECT COALESCE(MAX(id),0) AS m FROM events")[0]["m"]
    await admin.patch_device(dev.device_id, disabled=True)
    await asyncio.sleep(0.8)
    rows = srv.db_query(
        "SELECT id, type, severity, notify, title FROM events WHERE id > ? AND device_id = ? ORDER BY id",
        (before, dev.device_id),
    )
    print("events after disable:", [(r["type"], r["severity"], r["notify"], r["title"]) for r in rows])
    print("device got blocked:", bool(dev.blocked), "ws connected:", dev.connected)
    # Re-enable so the record is left clean.
    await admin.patch_device(dev.device_id, disabled=False)
    await dev.close()


async def probe_unlock_request_while_unlocked(srv: core.ServerProcess, admin: core.SimAdmin) -> None:
    print("\n== probe: unlock request while unlocked ==")
    dev = core.SimDevice(601, srv.ws_base)
    await dev.open()
    res, rid = await dev.unlock_request("我没有被锁定")
    print("request result:", res)
    rows = srv.db_query(
        "SELECT id, data FROM events WHERE type='unlock_request' AND device_id = ? ORDER BY id DESC LIMIT 1",
        (dev.device_id,),
    )
    print("event immediately:", json.loads(rows[0]["data"]) if rows else None)
    await asyncio.sleep(3.5)
    rows = srv.db_query(
        "SELECT id, data FROM events WHERE type='unlock_request' AND device_id = ? ORDER BY id DESC LIMIT 1",
        (dev.device_id,),
    )
    print("event after 3.5s:", json.loads(rows[0]["data"]) if rows else None)
    await dev.close()


async def probe_manual_lock_duration(srv: core.ServerProcess, admin: core.SimAdmin) -> None:
    print("\n== probe: manual lock with durationMinutes ==")
    dev = core.SimDevice(701, srv.ws_base)
    await dev.open()
    await admin.command("lock", [dev.device_id], 1)
    await asyncio.sleep(1.2)
    row = srv.db_query("SELECT override_state, override_until FROM devices WHERE id=?", (dev.device_id,))[0]
    print("DB override:", dict(row), "lock payload:", {k: dev.lock_state.get(k) for k in
                                                     ("locked", "source", "override", "overrideUntil", "nextChangeAt")})
    await admin.command("unlock", [dev.device_id])
    await dev.close()


async def main() -> None:
    srv = core.ServerProcess()
    await srv.start()
    admin = core.SimAdmin(srv.base, srv.ws_base)
    await admin.login()
    await admin.connect_ws()
    try:
        await probe_takeover_spurious_offline(srv, admin)
        await probe_screen_after_reconnect(srv, admin)
        await probe_subscribe_more_than_64(srv, admin)
        await probe_disable_offline_alarm(srv, admin)
        await probe_unlock_request_while_unlocked(srv, admin)
        await probe_manual_lock_duration(srv, admin)
        await probe_offline_timeout(srv, admin)
    finally:
        print("\nserver resources:", srv.resource_summary())
        await admin.close()
        await srv.stop()


if __name__ == "__main__":
    asyncio.run(main())
