"""Tests for lock-state evaluation."""

from __future__ import annotations

from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from ilock_server import lock_state as ls
from ilock_server.timeutil import iso, parse_iso

TZ = ZoneInfo("Asia/Shanghai")


def dt(y, m, d, hh, mm):
    return datetime(y, m, d, hh, mm, tzinfo=TZ)


def sched(id=1, name="s", days="1,2,3,4,5", start="17:00", end="18:20", enabled=1, device_ids=None):
    return {"id": id, "name": name, "days": days, "start_time": start, "end_time": end,
            "enabled": enabled, "device_ids": device_ids}


def dev(**kw):
    base = {"id": "d1", "name": "A", "override_state": None, "override_until": None, "override_set_at": None}
    base.update(kw)
    return base


def test_idle_unlocked():
    st = ls.compute_lock(dev(), [sched()], dt(2026, 3, 2, 10, 0), TZ)
    assert st.locked is False
    assert st.source == "none"
    assert st.next_change_at == iso(dt(2026, 3, 2, 17, 0))
    assert st.next_locked is True


def test_schedule_locks():
    st = ls.compute_lock(dev(), [sched()], dt(2026, 3, 2, 17, 30), TZ)
    assert st.locked and st.source == "schedule"
    assert st.schedule_id == 1
    assert st.schedule_end == iso(dt(2026, 3, 2, 18, 20))
    assert st.next_change_at == iso(dt(2026, 3, 2, 18, 20))
    assert st.next_locked is False


def test_manual_lock_overrides_everything():
    d = dev(override_state="lock", override_set_at=iso(dt(2026, 3, 2, 9, 0)))
    st = ls.compute_lock(d, [sched()], dt(2026, 3, 2, 10, 0), TZ)
    assert st.locked and st.source == "manual"
    assert st.override == "lock"
    assert st.override_until is None


def test_manual_lock_with_expiry():
    d = dev(override_state="lock", override_set_at=iso(dt(2026, 3, 2, 9, 0)),
            override_until=iso(dt(2026, 3, 2, 12, 0)))
    assert ls.compute_lock(d, [], dt(2026, 3, 2, 11, 0), TZ).locked
    st = ls.compute_lock(d, [], dt(2026, 3, 2, 12, 0), TZ)
    assert not st.locked


def test_manual_unlock_with_explicit_expiry_under_schedule():
    # Break-time unlock: schedule 17:00-18:20, unlock until 17:10 -> locked at 17:10
    d = dev(override_state="unlock", override_set_at=iso(dt(2026, 3, 2, 17, 0)),
            override_until=iso(dt(2026, 3, 2, 17, 10)))
    st = ls.compute_lock(d, [sched()], dt(2026, 3, 2, 17, 5), TZ)
    assert not st.locked and st.source == "manual"
    assert st.next_change_at == iso(dt(2026, 3, 2, 17, 10))
    assert st.next_locked is True
    st = ls.compute_lock(d, [sched()], dt(2026, 3, 2, 17, 10), TZ)
    assert st.locked


def test_manual_unlock_with_explicit_expiry_outside_schedule():
    d = dev(override_state="unlock", override_set_at=iso(dt(2026, 3, 2, 10, 0)),
            override_until=iso(dt(2026, 3, 2, 11, 0)))
    st = ls.compute_lock(d, [sched()], dt(2026, 3, 2, 10, 30), TZ)
    assert not st.locked
    assert st.next_change_at == iso(dt(2026, 3, 2, 17, 0))
    assert st.next_locked is True


def test_manual_unlock_without_expiry_until_next_window_start():
    # Admin unlocks during schedule with no duration -> stays unlocked until the
    # next scheduled window begins (next day 17:00) instead of re-locking 1 s later.
    d = dev(override_state="unlock", override_set_at=iso(dt(2026, 3, 2, 17, 5)))
    st = ls.compute_lock(d, [sched()], dt(2026, 3, 2, 17, 6), TZ)
    assert not st.locked and st.source == "manual"
    assert st.override_until == iso(dt(2026, 3, 3, 17, 0))
    assert st.next_change_at == iso(dt(2026, 3, 3, 17, 0))
    assert st.next_locked is True
    # At the next window start the override has expired.
    st = ls.compute_lock(d, [sched()], dt(2026, 3, 3, 17, 0), TZ)
    assert st.locked and st.source == "schedule"


def test_override_expired_boolean():
    d = dev(override_state="unlock", override_set_at=iso(dt(2026, 3, 2, 17, 5)))
    assert not ls.override_expired(d, [sched()], dt(2026, 3, 2, 17, 6), TZ)
    assert ls.override_expired(d, [sched()], dt(2026, 3, 3, 17, 0), TZ)
    d2 = dev(override_state="lock", override_until=iso(dt(2026, 3, 2, 12, 0)))
    assert ls.override_expired(d2, [], dt(2026, 3, 2, 12, 0), TZ)
    d3 = dev(override_state="lock", override_until=None)
    assert not ls.override_expired(d3, [], dt(2026, 12, 1, 12, 0), TZ)


def test_expired_explicit_unlock_cleared():
    d = dev(override_state="unlock", override_set_at=iso(dt(2026, 3, 2, 10, 0)),
            override_until=iso(dt(2026, 3, 2, 10, 30)))
    assert ls.override_expired(d, [], dt(2026, 3, 2, 11, 0), TZ)
    st = ls.compute_lock(d, [], dt(2026, 3, 2, 11, 0), TZ)
    assert st.locked is False and st.override is None


def test_device_bound_schedule():
    s_all = sched(1, "all")
    s_bound = sched(2, "bound", device_ids='["d2"]')
    assert [s["id"] for s in ls.relevant_schedules([s_all, s_bound], {"id": "d1"})] == [1]
    assert [s["id"] for s in ls.relevant_schedules([s_all, s_bound], {"id": "d2"})] == [1, 2]
    # Admin manual unlock must not skip the schedule bound to another device.
    d = dev(id="d1", override_state="unlock", override_set_at=iso(dt(2026, 3, 2, 10, 0)))
    st = ls.compute_lock(d, [s_all, s_bound], dt(2026, 3, 2, 10, 30), TZ)
    assert st.next_change_at == iso(dt(2026, 3, 2, 17, 0))


def test_parse_id_list():
    assert ls.parse_id_list(None) is None
    assert ls.parse_id_list("") is None
    assert ls.parse_id_list("[]") is None
    assert ls.parse_id_list('["a", "b"]') == {"a", "b"}
    assert ls.parse_id_list(["a"]) == {"a"}


def test_overlapping_windows_use_latest_end():
    s1 = sched(1, "a", days="1,2,3,4,5", start="17:00", end="18:00")
    s2 = sched(2, "b", days="1,2,3,4,5", start="17:30", end="19:00")
    st = ls.compute_lock(dev(), [s1, s2], dt(2026, 3, 2, 17, 40), TZ)
    assert st.locked
    assert st.schedule_end == iso(dt(2026, 3, 2, 19, 0))


def test_back_to_back_keeps_next_change_locked():
    s1 = sched(1, "a", days="1", start="17:00", end="18:00")
    s2 = sched(2, "b", days="1", start="18:00", end="19:00")
    st = ls.compute_lock(dev(), [s1, s2], dt(2026, 3, 2, 17, 30), TZ)
    assert st.locked
    assert st.next_change_at == iso(dt(2026, 3, 2, 18, 0))
    assert st.next_locked is True


def test_schedule_end_extends_over_midnight_and_override_cleanup():
    s = sched(days="5", start="22:00", end="06:00")
    st = ls.compute_lock(dev(), [s], dt(2026, 3, 7, 1, 0), TZ)
    assert st.locked and st.schedule_end == iso(dt(2026, 3, 7, 6, 0))
    d = dev(override_state="unlock", override_set_at=iso(dt(2026, 3, 6, 21, 0)))
    st = ls.compute_lock(d, [s], dt(2026, 3, 6, 23, 0), TZ)
    assert st.locked  # override ends when the Friday 22:00 window starts
