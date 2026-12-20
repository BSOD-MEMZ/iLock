"""Additional focused probes (settings partial writes, unlock throttle bypass, bound schedule cache)."""

from __future__ import annotations

import asyncio
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import core  # noqa: E402


async def probe_settings_partial(srv: core.ServerProcess, admin: core.SimAdmin) -> None:
    print("\n== probe: PUT /api/settings partial write on validation error ==")
    status, body, _ms = await admin.request(
        "PUT", "/api/settings",
        json_body={"lockNotice": "PARTIAL-WRITE-TEST", "unlockDurationMinutes": 0},
        expect=(400,),
    )
    print("status", status, "body", body)
    st = await admin.state()
    print("stored lockNotice:", st["settings"]["lockNotice"], "unlockDurationMinutes:", st["settings"]["unlockDurationMinutes"])
    dev = core.SimDevice(301, srv.ws_base)
    await dev.open()
    await asyncio.sleep(1.0)
    print("device config lockNotice after new welcome:", dev.config.get("lockNotice"))


async def probe_unlock_rate_bypass(srv: core.ServerProcess, admin: core.SimAdmin) -> None:
    print("\n== probe: unlock attempt throttle reset by reconnect ==")
    await admin.set_unlock_password("246810")
    dev = core.SimDevice(401, srv.ws_base)
    await dev.open()
    results = []
    for _ in range(9):
        res = await dev.unlock_attempt("000000")
        results.append(res.get("error"))
    print("first connection 9 wrong attempts:", results)
    await dev.reconnect(valid=True)
    results2 = []
    for _ in range(9):
        res = await dev.unlock_attempt("000000")
        results2.append(res.get("error"))
    print("after reconnect 9 wrong attempts:", results2)
    await dev.close()


async def probe_bound_schedule_cache(srv: core.ServerProcess, admin: core.SimAdmin) -> None:
    print("\n== probe: bound schedule in client config ==")
    a = core.SimDevice(501, srv.ws_base)
    b = core.SimDevice(502, srv.ws_base)
    await a.open()
    await b.open()
    await admin.create_schedule("仅A可见", "1,2,3,4,5,6,7", "00:00", "23:59", device_ids=[a.device_id])
    await asyncio.sleep(2.0)
    print("A locked:", a.lock_state.get("locked"), "| B locked:", b.lock_state.get("locked"))
    print("B config schedules:", json.dumps(b.config.get("schedules"), ensure_ascii=False))
    print("A config schedule entries include deviceIds?:",
          [("deviceIds" in s) for s in (a.config.get("schedules") or [])])
    # clear override left from earlier probes? none for these devices
    for s in (await admin.api("GET", "/api/schedules"))["schedules"]:
        await admin.delete_schedule(s["id"])
    await a.close()
    await b.close()


async def probe_unlock_attempt_when_unlocked(srv: core.ServerProcess, admin: core.SimAdmin) -> None:
    print("\n== probe: password unlock when device is not locked ==")
    dev = core.SimDevice(601, srv.ws_base)
    await dev.open()
    res = await dev.unlock_attempt("246810")
    print("attempt result while unlocked:", {k: res.get(k) for k in ("ok", "error", "unlockUntil")})
    rows = srv.db_query("SELECT COUNT(*) AS c FROM events WHERE type='password_unlock' AND device_id=?", (dev.device_id,))
    print("password_unlock events:", rows[0]["c"])
    await dev.close()


async def probe_message_queue_limit(srv: core.ServerProcess, admin: core.SimAdmin) -> None:
    print("\n== probe: >200 queued messages on reconnect ==")
    dev = core.SimDevice(701, srv.ws_base, message_ack=True, heartbeat=60.0)
    await dev.open()
    await dev.close()
    # send 205 messages in modest parallel batches
    for base in range(0, 205, 20):
        batch = [admin.send_message(f"排队消息{i}", f"body {i}", [dev.device_id]) for i in range(base, min(base + 20, 205))]
        await asyncio.gather(*batch)
    await dev.reconnect(valid=True)
    await asyncio.sleep(1.0)
    delivered = len(dev.messages)
    print("queued 205, delivered on first reconnect:", delivered)
    ids = sorted(dev.message_ids)
    print("first/last delivered ids:", ids[:2], ids[-2:] if ids else [])
    # reconnect a second time (all 205 now acked except undelivered)
    await dev.reconnect(valid=True)
    await asyncio.sleep(1.0)
    print("after second reconnect: total delivered:", len(dev.messages), "unique:", len(set(dev.message_ids)))
    await dev.close()


async def main() -> None:
    srv = core.ServerProcess()
    await srv.start()
    admin = core.SimAdmin(srv.base, srv.ws_base)
    await admin.login()
    await admin.connect_ws()
    try:
        await admin.set_unlock_password("246810")
        await probe_settings_partial(srv, admin)
        await probe_unlock_attempt_when_unlocked(srv, admin)
        await probe_unlock_rate_bypass(srv, admin)
        await probe_bound_schedule_cache(srv, admin)
        if "--messages" in sys.argv:
            await probe_message_queue_limit(srv, admin)
    finally:
        print("\nserver resources:", srv.resource_summary())
        await admin.close()
        await srv.stop()


if __name__ == "__main__":
    asyncio.run(main())
