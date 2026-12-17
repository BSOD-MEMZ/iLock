"""Unit tests for the schedule engine."""

from __future__ import annotations

from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

import pytest

from ilock_server import schedule_engine as se

TZ = ZoneInfo("Asia/Shanghai")


def dt(y, m, d, hh, mm, ss=0):
    return datetime(y, m, d, hh, mm, ss, tzinfo=TZ)


def sched(id=1, name="s", days="1,2,3,4,5", start="17:00", end="18:20", enabled=1):
    return {"id": id, "name": name, "days": days, "start_time": start, "end_time": end, "enabled": enabled}


def test_parse_days_variants():
    assert se.parse_days("1,2,3,4,5") == {1, 2, 3, 4, 5}
    assert se.parse_days("1-5") == {1, 2, 3, 4, 5}
    assert se.parse_days([1, 7, 9]) == {1, 7}
    assert se.parse_days("") == set()
    assert se.parse_days(None) == set()
    # Python int inputs are treated as a weekday bitmask (bit 0 = Monday).
    assert se.parse_days(0b0011111) == {1, 2, 3, 4, 5}
    assert se.parse_days("31") == set()  # strings are day lists, not masks
    # A single day as a digit is a day.
    assert se.parse_days("3") == {3}
    assert se.days_to_string({5, 1, 3}) == "1,3,5"


def test_active_window_basic():
    s = sched()
    assert se.active_windows([s], dt(2026, 3, 2, 17, 0), TZ)  # Monday 17:00
    assert se.active_windows([s], dt(2026, 3, 2, 18, 19, 59), TZ)
    assert not se.active_windows([s], dt(2026, 3, 2, 18, 20), TZ)  # end is exclusive
    assert not se.active_windows([s], dt(2026, 3, 2, 16, 59, 59), TZ)
    assert not se.active_windows([s], dt(2026, 3, 1, 17, 30), TZ)  # Sunday


def test_disabled_and_multiple():
    s1 = sched(1, "a", days="1,2,3,4,5", start="17:00", end="18:20")
    s2 = sched(2, "b", days="1,2,3,4,5", start="17:00", end="18:20")
    s3 = sched(3, "off", days="6", start="09:00", end="10:00", enabled=0)
    wins = se.active_windows([s1, s2, s3], dt(2026, 3, 2, 17, 30), TZ)
    assert len(wins) == 2
    assert not se.active_windows([s3], dt(2026, 3, 7, 9, 30), TZ)


def test_overnight_window():
    s = sched(days="5", start="22:00", end="06:00")
    # Friday 23:30 -> active
    assert se.active_windows([s], dt(2026, 3, 6, 23, 30), TZ)
    # Saturday 05:30 -> active (started Friday)
    assert se.active_windows([s], dt(2026, 3, 7, 5, 30), TZ)
    # Saturday 06:00 -> inactive
    assert not se.active_windows([s], dt(2026, 3, 7, 6, 0), TZ)
    # Saturday 23:00 -> inactive (window belongs to Friday only)
    assert not se.active_windows([s], dt(2026, 3, 7, 23, 0), TZ)


def test_midnight_end():
    s = sched(days="6,7", start="10:00", end="24:00")
    assert se.active_windows([s], dt(2026, 3, 7, 23, 59, 59), TZ)
    assert not se.active_windows([s], dt(2026, 3, 8, 0, 0), TZ)  # end is exclusive
    assert not se.active_windows([s], dt(2026, 3, 8, 0, 1), TZ)
    assert se.active_windows([s], dt(2026, 3, 8, 10, 0), TZ)  # Sunday's own window


def test_start_at_midnight():
    s = sched(days="1", start="00:00", end="07:30")
    assert se.active_windows([s], dt(2026, 3, 2, 0, 0), TZ)
    assert se.active_windows([s], dt(2026, 3, 2, 7, 29), TZ)
    assert not se.active_windows([s], dt(2026, 3, 2, 7, 30), TZ)


def test_all_day_window():
    s = sched(days="6", start="00:00", end="00:00")
    assert se.active_windows([s], dt(2026, 3, 7, 12, 0), TZ)
    assert se.active_windows([s], dt(2026, 3, 7, 0, 0), TZ)
    # Equal start/end means a full 24h window that ends exclusively at next midnight.
    assert not se.active_windows([s], dt(2026, 3, 8, 0, 0), TZ)
    assert not se.active_windows([s], dt(2026, 3, 7, 0, 0) - timedelta(seconds=1), TZ)


def test_validate_time():
    assert se.validate_time("17:00")
    assert se.validate_time("00:00")
    assert se.validate_time("24:00")
    assert not se.validate_time("24:30")
    assert not se.validate_time("25:00")
    assert not se.validate_time("abc")
    assert not se.validate_time("17:60")
    assert se.validate_window("17:00", "18:20")
    assert not se.validate_window("17:00", "17:00")


def test_next_change_from_idle():
    s = sched(days="1,2,3,4,5", start="17:00", end="18:20")
    nxt, locked = se.next_change([s], dt(2026, 3, 2, 10, 0), TZ)
    assert nxt == dt(2026, 3, 2, 17, 0)
    assert locked is True


def test_next_change_during_window():
    s = sched(days="1,2,3,4,5", start="17:00", end="18:20")
    nxt, locked = se.next_change([s], dt(2026, 3, 2, 17, 30), TZ)
    assert nxt == dt(2026, 3, 2, 18, 20)
    assert locked is False


def test_next_change_back_to_back_windows():
    s1 = sched(1, "a", days="1", start="17:00", end="18:00")
    s2 = sched(2, "b", days="1", start="18:00", end="19:00")
    nxt, locked = se.next_change([s1, s2], dt(2026, 3, 2, 17, 30), TZ)
    assert nxt == dt(2026, 3, 2, 18, 0)
    assert locked is True


def test_next_change_after_friday_overnight():
    s = sched(days="5", start="22:00", end="06:00")
    nxt, locked = se.next_change([s], dt(2026, 3, 7, 5, 0), TZ)
    assert nxt == dt(2026, 3, 7, 6, 0)
    assert locked is False


def test_next_window_start_skips_current():
    s = sched(days="1,2,3,4,5", start="17:00", end="18:20")
    w = se.next_window_start([s], dt(2026, 3, 2, 17, 30), TZ)
    assert w.starts_at == dt(2026, 3, 3, 17, 0)
    # Friday after window -> next is Monday
    w = se.next_window_start([s], dt(2026, 3, 6, 18, 30), TZ)
    assert w.starts_at == dt(2026, 3, 9, 17, 0)


def test_window_starts_after():
    s = sched(days="1,2,3,4,5", start="17:00", end="18:20")
    wins = se.window_starts_after([s], dt(2026, 3, 2, 17, 30), dt(2026, 3, 3, 18, 0), TZ)
    assert [w.starts_at for w in wins] == [dt(2026, 3, 3, 17, 0)]


def test_no_schedules():
    nxt, locked = se.next_change([], dt(2026, 3, 2, 10, 0), TZ)
    assert nxt is None and locked is False
    assert se.next_window_start([], dt(2026, 3, 2, 10, 0), TZ) is None


def test_dst_zone_handled():
    # Sanity check that a DST observing zone does not blow up.
    ny = ZoneInfo("America/New_York")
    s = sched(days="7", start="01:30", end="03:30")
    wins = se.active_windows([s], datetime(2026, 3, 8, 1, 45, tzinfo=ny), ny)
    assert wins
