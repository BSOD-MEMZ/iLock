"""Lock schedule evaluation.

A schedule is active when one of its windows covers the current local time.
Windows may cross midnight (start > end), e.g. 22:00-06:00 on Friday. The day
in the ``days`` list refers to the day on which the window *starts*.

All functions are pure and receive aware datetimes, which keeps them easy to
unit-test.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime, time, timedelta
from typing import Iterable, Iterator
from zoneinfo import ZoneInfo

DAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]


def parse_days(raw: str | int | Iterable[int] | None) -> set[int]:
    """Parse days: accepts "1,2,3,4,5", "1-5", a list, or a weekday bitmask."""
    if raw is None:
        return set()
    if isinstance(raw, int):
        # Weekday bitmask: bit 0 = Monday (ISO day 1) ... bit 6 = Sunday (day 7).
        return {i + 1 for i in range(7) if raw & (1 << i)}
    if isinstance(raw, str):
        text = raw.strip().replace(" ", "")
        if not text:
            return set()
        out: set[int] = set()
        for part in text.split(","):
            if not part:
                continue
            if "-" in part:
                a, _, b = part.partition("-")
                if a.isdigit() and b.isdigit():
                    lo, hi = sorted((int(a), int(b)))
                    out.update(d for d in range(lo, hi + 1) if 1 <= d <= 7)
            elif part.isdigit():
                d = int(part)
                if 1 <= d <= 7:
                    out.add(d)
        return out
    out = set()
    for d in raw:
        try:
            d = int(d)
        except Exception:
            continue
        if 1 <= d <= 7:
            out.add(d)
    return out


def days_to_string(days: Iterable[int] | None) -> str:
    nums = sorted({int(d) for d in (days or []) if 1 <= int(d) <= 7})
    return ",".join(str(d) for d in nums)


def _hhmm(value: str) -> tuple[int, int]:
    h, _, m = str(value).strip().partition(":")
    try:
        hh, mm = int(h), int(m or 0)
    except ValueError:
        raise ValueError(f"invalid time: {value!r}")
    if not (0 <= hh <= 24 and 0 <= mm <= 59):
        raise ValueError(f"invalid time: {value!r}")
    if hh == 24 and mm != 0:
        raise ValueError(f"invalid time: {value!r}")
    return hh, mm


def validate_time(value: str) -> bool:
    try:
        _hhmm(value)
        return True
    except Exception:
        return False


def validate_window(start: str, end: str) -> bool:
    try:
        return _hhmm(start) != _hhmm(end) and validate_time(start) and validate_time(end)
    except Exception:
        return False


def _at(day_date: date, hh: int, mm: int, tz: ZoneInfo) -> datetime:
    if hh == 24:
        return datetime(day_date.year, day_date.month, day_date.day, tzinfo=tz) + timedelta(days=1)
    return datetime(day_date.year, day_date.month, day_date.day, hh, mm, tzinfo=tz)


@dataclass(frozen=True)
class Window:
    schedule_id: int
    name: str
    starts_at: datetime
    ends_at: datetime


def _occurrences_on(schedule: dict, day: date, tz: ZoneInfo) -> list[Window]:
    days = parse_days(schedule.get("days"))
    if day.isoweekday() not in days:
        return []
    try:
        sh, sm = _hhmm(schedule["start_time"])
        eh, em = _hhmm(schedule["end_time"])
    except (KeyError, ValueError):
        return []
    if (sh, sm) >= (eh, em):
        # Crosses midnight (includes the legacy 24h "same time" case).
        start = _at(day, sh, sm, tz)
        end = _at(day + timedelta(days=1), eh, em, tz)
    else:
        start = _at(day, sh, sm, tz)
        end = _at(day, eh, em, tz)
    return [Window(int(schedule["id"]), schedule.get("name", ""), start, end)]


def iter_windows(
    schedules: Iterable[dict],
    range_start: datetime,
    range_end: datetime,
    tz: ZoneInfo,
) -> Iterator[Window]:
    """Yield every window whose start lies in [start of range_start's day - 1, range_end]."""
    day = range_start.astimezone(tz).date() - timedelta(days=1)
    last = range_end.astimezone(tz).date()
    sched_list = [s for s in schedules if s.get("enabled", 1)]
    while day <= last:
        for s in sched_list:
            for w in _occurrences_on(s, day, tz):
                yield w
        day += timedelta(days=1)


def active_windows(
    schedules: Iterable[dict], local_now: datetime, tz: ZoneInfo
) -> list[Window]:
    out = []
    for s in schedules:
        if not s.get("enabled", 1):
            continue
        for offset in (0, -1):
            day = local_now.date() + timedelta(days=offset)
            for w in _occurrences_on(s, day, tz):
                if w.starts_at <= local_now < w.ends_at:
                    out.append(w)
    # The most recently started window is the most specific description.
    out.sort(key=lambda w: w.starts_at, reverse=True)
    return out


def window_starts_after(
    schedules: Iterable[dict], after_local: datetime, until_local: datetime, tz: ZoneInfo
) -> list[Window]:
    """All scheduled lock-window starts in (after_local, until_local]."""
    result = []
    for w in iter_windows(schedules, after_local, until_local, tz):
        if after_local < w.starts_at <= until_local:
            result.append(w)
    result.sort(key=lambda w: w.starts_at)
    return result


def next_window_start(
    schedules: Iterable[dict], local_now: datetime, tz: ZoneInfo, horizon_days: int = 8
) -> Window | None:
    sched = [s for s in schedules if s.get("enabled", 1)]
    if not sched:
        return None
    end = local_now + timedelta(days=horizon_days)
    for w in sorted(iter_windows(sched, local_now, end, tz), key=lambda w: w.starts_at):
        if w.starts_at > local_now:
            return w
    return None


def next_change(
    schedules: Iterable[dict], local_now: datetime, tz: ZoneInfo, horizon_days: int = 8
) -> tuple[datetime | None, bool]:
    """Return (next boundary after now, whether the lock is active right then).

    Considers both edges (start and end) of every enabled schedule. The
    "active right then" flag is evaluated just after the boundary.
    """
    sched = [s for s in schedules if s.get("enabled", 1)]
    boundaries: list[datetime] = []
    end = local_now + timedelta(days=horizon_days)
    for w in iter_windows(sched, local_now, end, tz):
        for b in (w.starts_at, w.ends_at):
            if b > local_now:
                boundaries.append(b)
    if not boundaries:
        return None, False
    nxt = min(boundaries)
    # Evaluate state at the boundary (the first instant of a window counts).
    after = active_windows(sched, nxt, tz) or active_windows(sched, nxt + timedelta(seconds=1), tz)
    locked = bool(after) if active_windows(sched, nxt, tz) else False
    return nxt, locked
