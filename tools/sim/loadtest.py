"""End-to-end business-flow and scale test for the iLock server.

Uses a real server subprocess and fake student agents (tools/sim/core.py).

    server\\.venv\\Scripts\\python.exe tools\\sim\\loadtest.py --scenario full
    server\\.venv\\Scripts\\python.exe tools\\sim\\loadtest.py --scenario scale --devices 300
"""

from __future__ import annotations

import argparse
import asyncio
import json
import statistics
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parent))
import core  # noqa: E402

TZ = ZoneInfo("Asia/Shanghai")


# --------------------------------------------------------------------------
# Reporting
# --------------------------------------------------------------------------
class Report:
    def __init__(self):
        self.checks: list[dict] = []
        self.metrics: dict = {}
        self._t0 = time.time()

    def check(self, name: str, ok: bool, detail: str = "") -> bool:
        self.checks.append({"name": name, "ok": bool(ok), "detail": str(detail)[:500]})
        print(f"  [{'PASS' if ok else 'FAIL'}] {name}" + (f" — {detail}" if detail else ""), flush=True)
        return bool(ok)

    def metric(self, name: str, value) -> None:
        self.metrics[name] = value
        print(f"  [metric] {name}: {value}", flush=True)

    def dump(self, path: str | None, extra: dict | None = None) -> None:
        data = {
            "checks": self.checks,
            "metrics": self.metrics,
            "elapsed_s": round(time.time() - self._t0, 1),
            "passed": sum(1 for c in self.checks if c["ok"]),
            "failed": sum(1 for c in self.checks if not c["ok"]),
        }
        if extra:
            data.update(extra)
        if path:
            Path(path).write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
            print(f"report written to {path}")


async def wait_for(pred, timeout: float, what: str, interval: float = 0.05) -> float:
    started = time.perf_counter()
    deadline = started + timeout
    while True:
        value = pred()
        if asyncio.iscoroutine(value):
            value = await value
        if value:
            return (time.perf_counter() - started) * 1000.0
        if time.perf_counter() >= deadline:
            raise TimeoutError(what)
        await asyncio.sleep(interval)


async def wait_all(devices: list[core.SimDevice], locked: bool, timeout: float = 20.0) -> float:
    return await wait_for(
        lambda: all(bool(d.lock_state.get("locked")) == locked for d in devices),
        timeout, f"all {len(devices)} devices locked={locked}",
    )


def now_schedule_window() -> tuple[str, str]:
    now = datetime.now(TZ)
    end = now + timedelta(minutes=40)
    # Keep the window inside the same day; tests never start near 23:20.
    if end.date() != now.date():
        end = now.replace(hour=23, minute=59, second=0, microsecond=0)
    return now.strftime("%H:%M"), end.strftime("%H:%M")


# --------------------------------------------------------------------------
# Functional scenario
# --------------------------------------------------------------------------
async def scenario_full(srv: core.ServerProcess, admin: core.SimAdmin, args, rep: Report) -> list[core.SimDevice]:
    n = args.devices
    print(f"\n=== functional business flow with {n} simulated devices ===", flush=True)

    # ---------------------------------------------------------------- onboard
    devices = [core.SimDevice(i + 1, srv.ws_base, respond_to_ping=args.respond_to_ping) for i in range(n)]
    sem = asyncio.Semaphore(args.connect_concurrency)

    async def open_one(d):
        async with sem:
            return await d.open()

    t0 = time.perf_counter()
    results = await asyncio.gather(*(open_one(d) for d in devices), return_exceptions=True)
    onboard_ms = (time.perf_counter() - t0) * 1000.0
    failed = [r for r in results if isinstance(r, Exception)]
    rep.check("onboard: all devices welcomed", not failed, f"{len(failed)} failed {failed[:1]!r}")
    rep.metric("onboard_ms", round(onboard_ms, 1))
    rep.metric("onboard_ms_per_device", round(onboard_ms / max(1, n), 1))

    ids = [d.device_id for d in devices]
    rep.check("onboard: unique device ids", len(set(ids)) == n, f"{len(set(ids))} unique")
    st = await admin.state()
    online = [d for d in st["devices"] if d["online"]]
    rep.check("onboard: all online in /api/state", len(online) == n, f"{len(online)} online")
    rep.check("onboard: no duplicate rows", len(st["devices"]) == n, f"{len(st['devices'])} rows")
    rep.check("onboard: initial state unlocked", all(not d.lock_state.get("locked") for d in devices))
    rep.check("onboard: welcome carries config", all(
        "schedules" in d.config and d.config.get("timezone") for d in devices))
    rep.check("ips: every device reports all local IPs", all(
        len(d.get("localIps") or []) >= 2 for d in st["devices"]),
        f"sample={st['devices'][0].get('localIps')}")
    d_ips = devices[0]
    new_ips = ["10.99.0.5", "172.16.9.8"]
    ips_mark = await admin.mark()
    await d_ips.report_ips(new_ips)
    await admin.wait_for(
        lambda m: m.get("type") == "device" and m["device"].get("id") == d_ips.device_id
        and m["device"].get("localIps") == new_ips, 5, since=ips_mark)
    rep.check("ips: adapter change updates the device while online", True)

    # ---------------------------------------------- reconnect with valid creds
    d0 = devices[0]
    old_secret = d0.secret
    before = len(await admin.devices())
    w = await d0.reconnect(valid=True)
    rep.check("reconnect: same device id", d0.device_id == ids[0], d0.device_id)
    rep.check("reconnect: valid creds do not rotate secret",
              bool(w.get("secret")) is False and d0.secret == old_secret, str(w.get("secret")))
    rep.check("reconnect: no duplicate device row", len(await admin.devices()) == before)
    await d0.reconnect(valid=True)  # leave it connected cleanly

    # --------------------------------------------- stale credentials re-enroll
    d1 = devices[1]
    old_secret = d1.secret
    w = await d1.reconnect(valid=False)
    rep.check("stale creds: same record reused", d1.device_id == ids[1], d1.device_id)
    rep.check("stale creds: secret rotated", bool(w.get("secret")) and d1.secret != old_secret)
    rep.check("stale creds: no duplicate row", len(await admin.devices()) == before)
    w = await d1.reconnect(valid=True)
    rep.check("stale creds: new secret accepted", not w.get("secret"))

    # ------------------------------------------------------ unlock password cfg
    await admin.set_unlock_password("246810")
    await wait_for(lambda: all(d.config.get("unlockEnabled") for d in devices), 15,
                   "unlockEnabled config broadcast")
    rep.check("password: config pushed to all devices",
              all(d.config.get("unlockEnabled") for d in devices))

    # ---------------------------------------------------------- schedule lock
    start, end = now_schedule_window()
    t0 = time.perf_counter()
    _, sched_body, create_ms = await admin.request("POST", "/api/schedules", json_body={
        "name": "全天测试", "days": "1,2,3,4,5,6,7", "startTime": start, "endTime": end, "enabled": True,
    })
    schedule = sched_body["schedule"]
    rep.metric("schedule_create_ms", round(create_ms, 1))
    lock_ms = await wait_all(devices, True, 25)
    rep.metric("schedule_lock_all_ms", round(lock_ms, 1))
    rep.check("schedule: all devices locked", all(d.lock_state.get("locked") for d in devices))
    rep.check("schedule: source is schedule", all(d.lock_state.get("source") == "schedule" for d in devices))
    rep.check("schedule: config pushed with schedule", all(
        any(s["id"] == schedule["id"] for s in d.config.get("schedules", [])) for d in devices))

    # Device-bound schedules are omitted from the offline cache identity (BUG).
    bound = await admin.create_schedule("仅绑定一台", "1,2,3,4,5,6,7", "00:00", "23:59",
                                        device_ids=[devices[2].device_id])
    await asyncio.sleep(1.5)
    cfg_has_device_ids = all(
        isinstance(s, dict) and "deviceIds" in s for s in (devices[2].config.get("schedules") or [])
    )
    rep.check("schedule: client config keeps deviceIds for offline cache", cfg_has_device_ids,
              f"keys={sorted((devices[2].config.get('schedules') or [{}])[0].keys())}")
    await admin.delete_schedule(bound["schedule"]["id"])
    await asyncio.sleep(1.0)

    # state reports -> reportedLocked
    await asyncio.sleep(2.3)
    devmap = {d["id"]: d for d in await admin.devices()}
    reported = sum(1 for d in devices if devmap[d.device_id].get("reportedLocked") is True)
    rep.check("report: devices report locked state", reported == n, f"{reported}/{n}")

    # --------------------------------------------------------- manual override
    _, cmd_body, unlock_ms = await admin.request("POST", "/api/devices/command", json_body={
        "action": "unlock", "deviceIds": None, "durationMinutes": 1,
    })
    rep.metric("command_unlock_all_ms", round(unlock_ms, 1))
    rep.check("manual unlock: all results ok", all(r["ok"] for r in cmd_body["results"]),
              f"{len(cmd_body['results'])} results")
    await wait_all(devices, False, 20)
    rep.check("manual unlock: all devices unlocked", all(not d.lock_state.get("locked") for d in devices))
    rep.check("manual unlock: override carries expiry", all(d.lock_state.get("overrideUntil") for d in devices))

    _, cmd_body, lock_ms = await admin.request("POST", "/api/devices/command", json_body={
        "action": "lock", "deviceIds": None,
    })
    rep.metric("command_lock_all_ms", round(lock_ms, 1))
    await wait_all(devices, True, 20)
    rep.check("manual lock: all devices locked", all(d.lock_state.get("locked") for d in devices))
    rep.check("manual lock: source manual", all(d.lock_state.get("source") == "manual" for d in devices))

    _, _, clear_ms = await admin.request("POST", "/api/devices/clear-overrides")
    rep.metric("clear_overrides_ms", round(clear_ms, 1))
    await wait_all(devices, True, 20)
    rep.check("clear overrides: schedule lock returns",
              all(d.lock_state.get("source") == "schedule" for d in devices))

    # ---------------------------------------------------------- password unlock
    d_pw = devices[3]
    res = await d_pw.unlock_attempt("246810")
    rep.check("password unlock: accepted", bool(res.get("ok")) and bool(res.get("unlockUntil")), str(res))
    await d_pw.await_lock(False, 10)
    rep.check("password unlock: device unlocks",
              not d_pw.lock_state.get("locked") and d_pw.lock_state.get("override") == "unlock")
    rows = srv.db_query("SELECT COUNT(*) AS c FROM events WHERE type='password_unlock' AND device_id=?", (d_pw.device_id,))
    rep.check("password unlock: audit event", rows[0]["c"] == 1, str(rows[0]["c"]))

    # read-only verify
    d_verify = devices[4]
    res = await d_verify.unlock_verify("246810")
    rep.check("verify: correct password ok", bool(res.get("ok")), str(res))
    res = await d_verify.unlock_verify("000000")
    rep.check("verify: wrong password rejected", not res.get("ok"), str(res))
    rep.check("verify: does not unlock", bool(d_verify.lock_state.get("locked")))
    rows = srv.db_query("SELECT COUNT(*) AS c FROM events WHERE type='password_unlock' AND device_id=?", (d_verify.device_id,))
    rep.check("verify: no audit event", rows[0]["c"] == 0)

    await admin.request("POST", "/api/devices/clear-overrides")
    await wait_all(devices, True, 20)

    # throttle across reconnects (BUG-CHECK: should not reset)
    d_throttle = devices[5]
    errs = []
    for _ in range(5):
        errs.append((await d_throttle.unlock_attempt("000000")).get("error"))
    await d_throttle.reconnect(valid=True)
    errs2 = []
    for _ in range(5):
        errs2.append((await d_throttle.unlock_attempt("000000")).get("error"))
    throttled = any("频繁" in str(e) for e in errs + errs2)
    rep.check("password throttle: survives reconnect", throttled,
              f"10 wrong attempts across one reconnect -> throttled={throttled}")
    # Drain the per-connection throttle for later phases.
    await d_throttle.reconnect(valid=True)

    # ------------------------------------------------------------ unlock request
    await admin.request("POST", "/api/devices/clear-overrides")
    await wait_all(devices, True, 20)
    d_req = devices[6]
    result, rid = await d_req.unlock_request("放个课件")
    rep.check("unlock request: accepted", bool(result.get("ok")), str(result))
    ev = await admin.wait_for(
        lambda m: m.get("type") == "event" and m["event"].get("deviceId") == d_req.device_id
        and m["event"].get("type") == "unlock_request", 10)
    event_id = ev["event"]["id"]
    rep.check("unlock request: admin gets pending event",
              (ev["event"].get("data") or {}).get("status") == "pending")
    pending = await admin.unlock_requests()
    rep.check("unlock request: listed as pending", any(e["id"] == event_id for e in pending))
    result2, _ = await d_req.unlock_request("再来一次")
    rep.check("unlock request: rate limited per device", not result2.get("ok"), str(result2))
    status, body, _ = await admin.decide_request(event_id, "allow")
    rep.check("unlock request: allow returns ok", status == 200 and body.get("request", {}).get("data", {}).get("status") == "allowed", str(body))
    await d_req.await_lock(False, 10)
    rep.check("unlock request: device unlocked after allow", not d_req.lock_state.get("locked"))
    pending = await admin.unlock_requests()
    rep.check("unlock request: removed from pending after allow", all(e["id"] != event_id for e in pending))

    await admin.request("POST", "/api/devices/clear-overrides")
    await wait_all(devices, True, 20)

    d_deny = devices[7]
    result, rid = await d_deny.unlock_request("回个消息")
    ev = await admin.wait_for(
        lambda m: m.get("type") == "event" and m["event"].get("deviceId") == d_deny.device_id
        and m["event"].get("type") == "unlock_request", 10)
    event_id = ev["event"]["id"]
    status, body, _ = await admin.decide_request(event_id, "deny")
    decision = await d_deny.wait_decision(rid, 5)
    rep.check("unlock request: deny sends decision", decision.get("allowed") is False, str(decision))
    rep.check("unlock request: device stays locked after deny", bool(d_deny.lock_state.get("locked")))
    status, body, _ = await admin.decide_request(event_id, "allow", expect=(409,))
    rep.check("unlock request: re-decide returns 409", status == 409, str(body))

    # request expires when device unlocks through another path
    d_exp = devices[8]
    result, rid = await d_exp.unlock_request("对下答案")
    ev = await admin.wait_for(
        lambda m: m.get("type") == "event" and m["event"].get("deviceId") == d_exp.device_id
        and m["event"].get("type") == "unlock_request", 10)
    event_id = ev["event"]["id"]
    await admin.command("unlock", [d_exp.device_id])
    await d_exp.await_lock(False, 10)
    await wait_for(lambda: (srv.db_query("SELECT data FROM events WHERE id=?", (event_id,))[0]["data"] or "").find('"expired"') >= 0,
                   10, "request expiry after manual unlock")
    data = json.loads(srv.db_query("SELECT data FROM events WHERE id=?", (event_id,))[0]["data"])
    rep.check("unlock request: expires after manual unlock", data.get("status") == "expired", str(data))
    pending = await admin.unlock_requests()
    rep.check("unlock request: expired request leaves pending list", all(e["id"] != event_id for e in pending))
    await admin.decide_request(event_id, "allow", expect=(409,))

    # concurrent allow/deny
    await admin.request("POST", "/api/devices/clear-overrides")
    await wait_all(devices, True, 20)
    d_race = devices[9]
    result, rid = await d_race.unlock_request("并发审批")
    ev = await admin.wait_for(
        lambda m: m.get("type") == "event" and m["event"].get("deviceId") == d_race.device_id
        and m["event"].get("type") == "unlock_request", 10)
    event_id = ev["event"]["id"]
    r1, r2 = await asyncio.gather(
        admin.request("POST", f"/api/unlock-requests/{event_id}", json_body={"action": "allow"}, expect=(200, 409)),
        admin.request("POST", f"/api/unlock-requests/{event_id}", json_body={"action": "deny"}, expect=(200, 409)),
    )
    statuses = sorted([r1[0], r2[0]])
    rep.check("unlock request: concurrent decisions have one winner", statuses == [200, 409], str(statuses))
    final = json.loads(srv.db_query("SELECT data FROM events WHERE id=?", (event_id,))[0]["data"])
    rep.check("unlock request: final state matches winner", final.get("status") in ("allowed", "denied"), str(final))

    # ------------------------------------------------------------- messages
    await admin.request("POST", "/api/devices/clear-overrides")
    await wait_all(devices, True, 20)
    offline = devices[20:23] if n > 23 else devices[-2:]
    for d in offline:
        await d.close()
    await wait_for(lambda: srv.db_query("SELECT online FROM devices WHERE id=?", (offline[0].device_id,))[0]["online"] == 0,
                   5, "offline device marked offline")
    online_count = n - len(offline)
    t0 = time.perf_counter()
    _, msg_body, send_ms = await admin.request("POST", "/api/messages", json_body={
        "title": "测试通知", "body": "请打开课件", "level": "important",
    })
    rep.metric("message_broadcast_ms", round(send_ms, 1))
    msg_id = msg_body["id"]
    rep.check("message: delivered count excludes offline", msg_body.get("delivered") == online_count,
              f"delivered={msg_body.get('delivered')} queued={msg_body.get('queued')}")
    rep.check("message: queued count correct", msg_body.get("queued") == len(offline), str(msg_body.get("queued")))
    await wait_for(lambda: all(any(m.get("id") == msg_id for m in d.messages) for d in devices if d not in offline),
                   10, "online devices receive message")
    rep.check("message: online devices received", True)
    await wait_for(
        lambda: srv.db_query(
            "SELECT COUNT(*) AS c FROM message_deliveries WHERE message_id=? AND delivered_at IS NOT NULL", (msg_id,)
        )[0]["c"] == online_count, 10, "delivered_at populated")
    rep.check("message: online deliveries marked", True)
    for d in offline:
        await d.reconnect(valid=True)
    await wait_for(lambda: all(any(m.get("id") == msg_id for m in d.messages) for d in offline),
                   10, "offline devices receive queued message")
    rep.check("message: offline devices get queued message on reconnect", True)
    await wait_for(
        lambda: srv.db_query(
            "SELECT COUNT(*) AS c FROM message_deliveries WHERE message_id=? AND acked_at IS NOT NULL", (msg_id,)
        )[0]["c"] == n, 10, "all message deliveries acked")
    rep.check("message: acks recorded for all devices", True)
    _, mlist, _ = await admin.request("GET", "/api/messages", params={"limit": 100})
    stored = next((m for m in mlist["messages"] if m["id"] == msg_id), None)
    rep.check("message: history shows delivered count", bool(stored) and stored.get("delivered") == n,
              str(stored and stored.get("delivered")))

    # no duplicate replay after ack
    before_msgs = len(devices[0].messages)
    await devices[0].reconnect(valid=True)
    await asyncio.sleep(1.0)
    rep.check("message: acked message not replayed", len(devices[0].messages) == before_msgs,
              f"{before_msgs} -> {len(devices[0].messages)}")

    # targeted message
    target = devices[1]
    before_other = len(devices[2].messages)
    _, t_body, _ = await admin.request("POST", "/api/messages", json_body={
        "title": "单机消息", "body": "only you", "deviceIds": [target.device_id],
    })
    await wait_for(lambda: any(m.get("id") == t_body["id"] for m in target.messages), 5, "target gets message")
    await asyncio.sleep(0.5)
    rep.check("message: targeted only to selected device", len(devices[2].messages) == before_other)

    # ------------------------------------------------------------- screens
    await admin.set_settings(screenIntervalMs=400)
    await asyncio.sleep(0.5)
    d_screen_a, d_screen_b = devices[10], devices[11]
    admin.screen_rx.clear()
    admin.screen_bytes.clear()
    await admin.subscribe([d_screen_a.device_id, d_screen_b.device_id])
    await wait_for(lambda: d_screen_a.screen_active and d_screen_b.screen_active, 5, "screen start")
    await wait_for(lambda: admin.screen_rx[d_screen_a.device_id] >= 2 and admin.screen_rx[d_screen_b.device_id] >= 2,
                   8, "frames relayed")
    rep.check("screen: frames relayed to subscribed admin", True,
              f"a={admin.screen_rx[d_screen_a.device_id]} b={admin.screen_rx[d_screen_b.device_id]}")

    frames_before = admin.screen_rx[d_screen_b.device_id]
    d_screen_a_id = d_screen_a.device_id
    starts_before = len(d_screen_a.screen_starts)
    await d_screen_a.reconnect(valid=True)
    await asyncio.sleep(0.5)
    # mimic the admin UI, which resends subscribe when a subscribed device comes back online
    await admin.subscribe([d_screen_a_id])
    await asyncio.sleep(2.0)
    resumed = len(d_screen_a.screen_starts) > starts_before
    rep.check("screen: stream resumes after device reconnect", resumed,
              f"new screen:start={len(d_screen_a.screen_starts) - starts_before}")

    # keep frames flowing for b; use b for multi-admin unsubscribe semantics
    await admin.subscribe([d_screen_a.device_id, d_screen_b.device_id])
    await asyncio.sleep(0.5)
    second = core.SimAdmin(srv.base, srv.ws_base)
    await second.login()
    await second.connect_ws()
    await second.subscribe([d_screen_b.device_id])
    await asyncio.sleep(0.8)
    second_before = second.screen_rx[d_screen_b.device_id]
    await admin.unsubscribe([d_screen_b.device_id])
    await asyncio.sleep(1.2)
    rep.check("screen: second admin keeps stream when first unsubscribes",
              second.screen_rx[d_screen_b.device_id] > second_before,
              f"second admin frames {second_before} -> {second.screen_rx[d_screen_b.device_id]}")
    stops_before = d_screen_b.screen_stops
    await second.unsubscribe([d_screen_b.device_id])
    await wait_for(lambda: d_screen_b.screen_stops > stops_before, 5, "screen stop after last admin leaves")
    rep.check("screen: stop sent after last subscriber leaves", True)
    await admin.unsubscribe([d_screen_a.device_id, d_screen_b.device_id])
    await second.close()

    # ------------------------------------------------------ disable / delete
    d_dis = devices[12]
    await admin.patch_device(d_dis.device_id, disabled=True)
    await wait_for(lambda: bool(d_dis.blocked), 5, "disabled device blocked")
    rep.check("disable: connected device is blocked", bool(d_dis.blocked))
    before_events = srv.db_query(
        "SELECT COUNT(*) AS c FROM events WHERE device_id=? AND type='device_offline' AND notify=1",
        (d_dis.device_id,))[0]["c"]
    rep.check("disable: no spurious offline alarm", before_events == 0,
              f"{before_events} notify offline events")
    try:
        await d_dis.reconnect(valid=True)
        rejected = False
    except core.EnrollRejected as exc:
        rejected = (exc.msg or {}).get("code") == "disabled"
    rep.check("disable: reconnect rejected as disabled", rejected)
    await admin.patch_device(d_dis.device_id, disabled=False)
    await d_dis.reconnect(valid=True)
    rep.check("enable: device can reconnect", d_dis.connected)

    d_del = devices[13]
    old_id = d_del.device_id
    await admin.delete_device(old_id)

    async def device_row_gone() -> bool:
        return all(d["id"] != old_id for d in await admin.devices())

    await wait_for(lambda: bool(d_del.blocked), 5, "deleted device blocked")
    await wait_for(device_row_gone, 5, "row removed")
    try:
        await d_del.reconnect(valid=True)
    except core.EnrollRejected:
        pass
    rep.check("delete: old record is gone", all(d["id"] != old_id for d in (await admin.devices())))
    rep.check("delete: client auto-enrolls again as a new device (by design)",
              d_del.connected and d_del.device_id != old_id, f"{old_id} -> {d_del.device_id}")

    # device-bound schedule should not lock another device
    await admin.delete_schedule(schedule["id"])
    await wait_all(devices, False, 20)
    rep.check("schedule delete: devices unlock", all(not d.lock_state.get("locked") for d in devices))
    bound_a, bound_b = devices[14], devices[15]
    b2 = await admin.create_schedule("只锁A", "1,2,3,4,5,6,7", start, end, device_ids=[bound_a.device_id])
    await wait_for(lambda: bool(bound_a.lock_state.get("locked")), 10, "bound device locks")
    await asyncio.sleep(1.0)
    rep.check("schedule binding: only bound device locks",
              bool(bound_a.lock_state.get("locked")) and not bound_b.lock_state.get("locked"))
    await admin.delete_schedule(b2["schedule"]["id"])
    await wait_all(devices, False, 20)

    # request while unlocked must be rejected without creating an event
    d_req2 = devices[16]
    result, rid = await d_req2.unlock_request("并没有锁定")
    await asyncio.sleep(0.4)
    rows = srv.db_query(
        "SELECT COUNT(*) AS c FROM events WHERE type='unlock_request' AND device_id=?",
        (d_req2.device_id,))[0]["c"]
    rep.check("unlock request: rejected when device is unlocked",
              (not result.get("ok")) and rows == 0,
              f"ok={result.get('ok')} error={result.get('error')} events={rows}")

    # ------------------------------------------------------ settings atomicity
    before_timezone = (await admin.state())["settings"]["timezone"]
    status, _, _ = await admin.request("PUT", "/api/settings", json_body={
        "timezone": "UTC" if before_timezone != "UTC" else "Asia/Tokyo", "unlockDurationMinutes": 0,
    }, expect=(400,))
    after_timezone = (await admin.state())["settings"]["timezone"]
    rep.check("settings: rejected update is atomic", after_timezone == before_timezone,
              f"timezone {before_timezone!r} -> {after_timezone!r} despite HTTP {status}")
    await admin.set_settings(unlockDurationMinutes=15, timezone=before_timezone)

    # ------------------------------------------------------------------ tamper
    if args.tamper:
        print("  waiting 20s for lock_tamper grace period...", flush=True)
        bound_a_sched = await admin.create_schedule("篡改测试", "1,2,3,4,5,6,7", start, end)
        await wait_for(lambda: bool(devices[17].lock_state.get("locked")), 10, "tamper device locked")
        await asyncio.sleep(2.5)
        await devices[17].send_state(False, "none")
        await asyncio.sleep(18.5)
        rows = srv.db_query(
            "SELECT COUNT(*) AS c FROM events WHERE type='lock_tamper' AND device_id=?",
            (devices[17].device_id,))[0]["c"]
        rep.check("tamper: wrong state report raises event", rows >= 1, str(rows))
        await admin.delete_schedule(bound_a_sched["schedule"]["id"])
        await asyncio.sleep(2.5)

    # keep devices for the caller to clean up
    return devices


# --------------------------------------------------------------------------
# Scale scenario
# --------------------------------------------------------------------------
def hhmm(seconds_from_now: int) -> str:
    return (datetime.now(TZ) + timedelta(seconds=seconds_from_now)).strftime("%H:%M")


async def scenario_scale(srv: core.ServerProcess, admin: core.SimAdmin, args, rep: Report) -> list[core.SimDevice]:
    n = args.devices
    print(f"\n=== scale / performance with {n} simulated devices ===", flush=True)
    devices = [
        core.SimDevice(i + 1, srv.ws_base, respond_to_ping=args.respond_to_ping,
                       frame_bytes=args.frame_bytes)
        for i in range(n)
    ]
    sem = asyncio.Semaphore(args.connect_concurrency)

    async def open_one(d):
        async with sem:
            return await d.open()

    t0 = time.perf_counter()
    await asyncio.gather(*(open_one(d) for d in devices))
    onboard_s = time.perf_counter() - t0
    rep.metric("scale_onboard_s", round(onboard_s, 2))
    rep.metric("scale_onboard_per_s", round(n / onboard_s, 1))

    await wait_for(lambda: all(d.connected for d in devices), 20, "all scale devices connected")
    _, st, state_ms = await admin.request("GET", "/api/state")
    rep.check("scale: all devices present", len(st["devices"]) == n, str(len(st["devices"])))
    rep.metric("api_state_ms", round(state_ms, 1))
    rep.metric("api_state_bytes", len(json.dumps(st)))

    # settle, then idle soak
    await asyncio.sleep(3.0)
    admin.counts.clear()
    idle_mark = srv.resource_mark()
    await asyncio.sleep(args.soak_seconds)
    idle_res = srv.resource_summary(idle_mark)
    rep.metric("idle_server_peak_rss_mb", idle_res.get("peak_rss_mb"))
    rep.metric("idle_server_cpu_avg_pct", idle_res.get("avg_cpu_pct"))
    rep.metric("idle_server_cpu_peak_pct", idle_res.get("peak_cpu_pct"))
    rep.metric("idle_admin_ws_msgs", dict(admin.counts))

    # schedule bulk lock
    start, end = now_schedule_window()
    lock_mark = srv.resource_mark()
    t0 = time.perf_counter()
    _, sched_body, create_ms = await admin.request("POST", "/api/schedules", json_body={
        "name": "压测计划", "days": "1,2,3,4,5,6,7", "startTime": start, "endTime": end, "enabled": True,
    })
    schedule = sched_body["schedule"]
    rep.metric("schedule_create_ms", round(create_ms, 1))
    lock_ms = await wait_all(devices, True, 30)
    rep.metric("schedule_lock_all_ms", round(lock_ms, 1))
    await asyncio.sleep(3.0)
    rep.metric("schedule_lock_phase_resource", srv.resource_summary(lock_mark))
    admin.counts.clear()
    await asyncio.sleep(2.0)
    rep.metric("after_lock_admin_ws_msgs_2s", dict(admin.counts))

    # bulk manual unlock/lock via API
    for action in ("unlock", "lock"):
        phase_mark = srv.resource_mark()
        t0 = time.perf_counter()
        _, cmd_body, cmd_ms = await admin.request("POST", "/api/devices/command", json_body={
            "action": action, "deviceIds": None,
        })
        rep.metric(f"command_{action}_all_ms", round(cmd_ms, 1))
        await wait_all(devices, action == "lock", 30)
        rep.metric(f"command_{action}_devices_done_ms", round((time.perf_counter() - t0) * 1000, 1))
        await asyncio.sleep(2.2)
        rep.metric(f"command_{action}_phase_resource", srv.resource_summary(phase_mark))

    # single-device commands (latency per call)
    latencies = []
    for d in devices[:min(30, n)]:
        t0 = time.perf_counter()
        await admin.command("lock", [d.device_id])
        latencies.append((time.perf_counter() - t0) * 1000)
    rep.metric("single_command_ms_avg", round(statistics.mean(latencies), 1))
    rep.metric("single_command_ms_max", round(max(latencies), 1))
    await admin.request("POST", "/api/devices/clear-overrides")

    # schedule update/delete
    t0 = time.perf_counter()
    _, _, upd_ms = await admin.request("PUT", f"/api/schedules/{schedule['id']}", json_body={
        "name": "压测计划2", "days": "1,2,3,4,5,6,7", "startTime": start, "endTime": end, "enabled": True,
    })
    rep.metric("schedule_update_ms", round(upd_ms, 1))
    t0 = time.perf_counter()
    await admin.delete_schedule(schedule["id"])
    rep.metric("schedule_delete_ms", round(admin.http_calls[-1]["ms"], 1))
    await wait_all(devices, False, 30)

    # broadcast message
    admin.counts.clear()
    t0 = time.perf_counter()
    _, msg_body, send_ms = await admin.request("POST", "/api/messages", json_body={
        "title": "压测广播", "body": "x" * 100, "level": "info",
    })
    rep.metric("message_broadcast_ms", round(send_ms, 1))
    msg_id = msg_body["id"]
    await wait_for(lambda: all(any(m.get("id") == msg_id for m in d.messages) for d in devices), 20,
                   "all devices get message")
    rep.metric("message_all_received_ms", round((time.perf_counter() - t0) * 1000, 1))
    await wait_for(lambda: srv.db_query(
        "SELECT COUNT(*) AS c FROM message_deliveries WHERE message_id=? AND acked_at IS NOT NULL", (msg_id,)
    )[0]["c"] == n, 20, "all message acks")
    rep.metric("message_all_acked_ms", round((time.perf_counter() - t0) * 1000, 1))
    await asyncio.sleep(0.5)
    rep.metric("message_admin_ws_msgs", dict(admin.counts))

    # screen streaming load
    await admin.set_settings(screenIntervalMs=args.screen_interval_ms)
    await asyncio.sleep(0.5)
    admin.counts.clear()
    admin.screen_rx.clear()
    admin.screen_bytes.clear()
    ids = [d.device_id for d in devices]
    screen_mark = srv.resource_mark()
    t0 = time.perf_counter()
    # send in one message, exactly like the "实时画面" (liveAll) button does
    await admin.subscribe(ids)
    await asyncio.sleep(2.0)
    started = sum(1 for d in devices if d.screen_starts)
    rep.check("scale: subscribe-all starts every device", started == n,
              f"{started}/{n} got screen:start after one subscribe")
    if started < n:
        rep.metric("scale_subscribe_started", started)
    await asyncio.sleep(args.screen_soak_seconds)
    frames = sum(admin.screen_rx.values())
    bytes_total = sum(admin.screen_bytes.values())
    rep.metric("screen_frames_relayed", frames)
    rep.metric("screen_bytes_relayed_mb", round(bytes_total / 1048576, 1))
    rep.metric("screen_relay_rate_mbps", round(bytes_total / 1048576 / max(0.1, args.screen_soak_seconds + 2), 2))
    rep.metric("screen_admin_ws_screen_msgs", admin.counts.get("screen", 0))
    rep.metric("screen_phase_resource", srv.resource_summary(screen_mark))
    await admin.unsubscribe(ids)
    await asyncio.sleep(0.5)
    rep.check("scale: unsubscribe-all stops devices", all(not d.screen_active for d in devices),
              f"{sum(1 for d in devices if d.screen_active)} still active")

    # reconnect storm (graceful disconnect -> reconnect)
    print("  reconnect storm...", flush=True)
    admin.counts.clear()
    admin.screen_rx.clear()
    storm_mark = srv.resource_mark()
    t0 = time.perf_counter()
    await asyncio.gather(*(d.close() for d in devices))
    await wait_for(lambda: all(not d.connected for d in devices), 20, "all closed")
    offline_rows = srv.db_query("SELECT COUNT(*) AS c FROM devices WHERE online=0")[0]["c"]
    t_close = time.perf_counter() - t0
    t0 = time.perf_counter()
    await asyncio.gather(*(open_one(d) for d in devices))
    reconnect_s = time.perf_counter() - t0
    rep.metric("storm_close_s", round(t_close, 2))
    rep.metric("storm_reconnect_s", round(reconnect_s, 2))
    rep.metric("storm_reconnect_per_s", round(n / reconnect_s, 1))
    rep.metric("storm_offline_rows", offline_rows)
    st = await admin.state()
    rep.check("storm: all devices back online", sum(1 for d in st["devices"] if d["online"]) == n)
    rep.check("storm: no duplicate devices", len(st["devices"]) == n + 0, str(len(st["devices"])))
    rep.metric("storm_admin_ws_msgs", dict(admin.counts))
    rep.metric("storm_phase_resource", srv.resource_summary(storm_mark))
    # admin must not see spurious offline alarms beyond the expected ones
    await asyncio.sleep(2.0)

    # screen reconnect bug at scale (sample one device)
    sample = devices[0]
    admin.screen_rx.clear()
    await admin.subscribe([sample.device_id])
    await wait_for(lambda: sample.screen_active, 5, "sample screen active")
    starts = len(sample.screen_starts)
    await sample.reconnect(valid=True)
    await admin.subscribe([sample.device_id])
    await asyncio.sleep(1.5)
    rep.check("scale: screen resumes after reconnect",
              len(sample.screen_starts) > starts, f"new starts={len(sample.screen_starts) - starts}")
    await admin.unsubscribe([sample.device_id])

    # final resources
    await asyncio.sleep(1.0)
    rep.metric("final_server_resource", srv.resource_summary())
    rep.metric("final_device_rows", len((await admin.devices())))
    rep.metric("final_event_rows",
               srv.db_query("SELECT COUNT(*) AS c FROM events")[0]["c"])
    return devices


# --------------------------------------------------------------------------
async def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--scenario", choices=["full", "scale", "all"], default="full")
    parser.add_argument("--devices", type=int, default=40)
    parser.add_argument("--scale-devices", type=int, default=200)
    parser.add_argument("--connect-concurrency", type=int, default=50)
    parser.add_argument("--heartbeat", type=float, default=15.0)
    parser.add_argument("--soak-seconds", type=float, default=8.0)
    parser.add_argument("--screen-soak-seconds", type=float, default=6.0)
    parser.add_argument("--screen-interval-ms", type=int, default=1000)
    parser.add_argument("--frame-bytes", type=int, default=20000)
    parser.add_argument("--respond-to-ping", action=argparse.BooleanOptionalAction, default=True)
    parser.add_argument("--tamper", action="store_true")
    parser.add_argument("--json", default=None)
    parser.add_argument("--external-url", default=None,
                        help="test an already running server instead of launching one")
    args = parser.parse_args()

    rep = Report()
    srv = core.ServerProcess()
    if args.external_url:
        srv.base = args.external_url.rstrip("/")
        srv.ws_base = srv.base.replace("http://", "ws://").replace("https://", "wss://")
        srv.data_dir = Path(args.external_url)
        srv.db_path = srv.data_dir / "ilock.db"
    try:
        if not args.external_url:
            await srv.start()
        admin = core.SimAdmin(srv.base, srv.ws_base)
        await admin.login()
        await admin.connect_ws()
        all_devices: list[core.SimDevice] = []
        try:
            if args.scenario in ("full", "all"):
                args.devices = args.devices
                all_devices = await scenario_full(srv, admin, args, rep)
                for d in all_devices:
                    try:
                        await d.close()
                    except Exception:
                        pass
                await asyncio.sleep(0.5)
            if args.scenario in ("scale", "all"):
                args.devices = args.scale_devices if args.scenario == "all" else args.devices
                scale_devices = await scenario_scale(srv, admin, args, rep)
                for d in scale_devices:
                    try:
                        await d.close()
                    except Exception:
                        pass
        finally:
            await admin.close()
        rep.metric("server_resource_final", srv.resource_summary())
    finally:
        await srv.stop()
    passed = sum(1 for c in rep.checks if c["ok"])
    failed = len(rep.checks) - passed
    print(f"\n=== {passed} passed, {failed} failed, {rep.metrics.get('elapsed_s', '')}s ===")
    for c in rep.checks:
        if not c["ok"]:
            print(f"  FAILED: {c['name']} — {c['detail']}")
    rep.dump(args.json, {"scenario": args.scenario, "devices": args.devices})


if __name__ == "__main__":
    asyncio.run(main())
