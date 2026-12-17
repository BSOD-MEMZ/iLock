"""Lock state evaluation for a device.

Precedence (highest first):
1. A manual override: ``lock`` (locked until released / expired) or ``unlock``.
   - unlock with an explicit ``override_until`` (password unlock, or admin chosen
     duration) holds until that time.
   - unlock without an expiry holds until the next scheduled lock window starts;
     this keeps break-time unlocks from disabling tomorrow's schedule.
2. Regular schedules.
3. Unlocked.
"""

from __future__ import annotations

import json
from dataclasses import asdict, dataclass
from datetime import datetime
from typing import Any
from zoneinfo import ZoneInfo

from . import schedule_engine
from .timeutil import iso_opt, parse_iso


@dataclass
class LockState:
    locked: bool
    source: str  # "schedule" | "manual" | "none"
    schedule_id: int | None = None
    schedule_name: str | None = None
    schedule_end: str | None = None
    override: str | None = None
    override_until: str | None = None
    override_set_at: str | None = None
    next_change_at: str | None = None
    next_locked: bool | None = None
    evaluated_at: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def parse_id_list(raw: Any) -> set[str] | None:
    """Empty/None means 'all devices'. Returns None for 'all'."""
    if raw is None or raw == "":
        return None
    try:
        data = json.loads(raw) if isinstance(raw, str) else raw
        if not data:
            return None
        return {str(i) for i in data}
    except Exception:
        return None


def relevant_schedules(all_schedules: list[dict], device: dict | None) -> list[dict]:
    """Schedules that apply to this device (unbound schedules apply to all)."""
    did = str(device.get("id")) if device and device.get("id") is not None else None
    out = []
    for s in all_schedules:
        ids = parse_id_list(s.get("device_ids"))
        if ids is None or (did is not None and did in ids):
            out.append(s)
    return out


def override_expired(
    device: dict, relevant: list[dict], now: datetime, tz: ZoneInfo
) -> bool:
    """Whether a stored manual override has expired and should be cleared."""
    state = device.get("override_state")
    if not state:
        return False
    until = parse_iso(device.get("override_until"))
    if until is not None and until <= now:
        return True
    if state == "unlock" and until is None:
        set_at = parse_iso(device.get("override_set_at")) or until
        if set_at is not None:
            starts = schedule_engine.window_starts_after(
                relevant, set_at.astimezone(tz), now.astimezone(tz), tz
            )
            if starts:
                return True
    return False


def compute_lock(
    device: dict,
    schedules: list[dict],
    now: datetime,
    tz: ZoneInfo,
) -> LockState:
    """Evaluate the lock state for a device without side effects."""
    local_now = now.astimezone(tz)
    relevant = relevant_schedules(schedules, device)
    raw_override = device.get("override_state")
    raw_until = parse_iso(device.get("override_until"))
    raw_set_at = parse_iso(device.get("override_set_at"))
    has_override = bool(raw_override) and not override_expired(device, relevant, now, tz)
    override = raw_override if has_override else None

    next_start_win = schedule_engine.next_window_start(relevant, local_now, tz)
    next_start = next_start_win.starts_at if next_start_win else None

    if override == "lock":
        until = raw_until if raw_until and raw_until > now else None
        return LockState(
            locked=True,
            source="manual",
            override="lock",
            override_until=iso_opt(until),
            override_set_at=iso_opt(raw_set_at),
            next_change_at=None,
            next_locked=None,
            evaluated_at=iso_opt(now),
        )

    if override == "unlock":
        if raw_until is not None:
            # Explicit expiry. If a schedule window is active at that moment the
            # device re-locks then; otherwise the next change is the next window.
            at_expiry = raw_until
            if schedule_engine.active_windows(relevant, at_expiry.astimezone(tz), tz):
                nxt, nxt_locked = at_expiry, True
            else:
                nxt, nxt_locked = next_start, True if next_start else None
            return LockState(
                locked=False,
                source="manual",
                override="unlock",
                override_until=iso_opt(raw_until),
                override_set_at=iso_opt(raw_set_at),
                next_change_at=iso_opt(nxt),
                next_locked=nxt_locked,
                evaluated_at=iso_opt(now),
            )
        return LockState(
            locked=False,
            source="manual",
            override="unlock",
            override_until=iso_opt(next_start),
            override_set_at=iso_opt(raw_set_at),
            next_change_at=iso_opt(next_start),
            next_locked=True if next_start else None,
            evaluated_at=iso_opt(now),
        )

    active = schedule_engine.active_windows(relevant, local_now, tz)
    if active:
        ends = [w.ends_at for w in active]
        anchor = active[0]
        # The next change is the end of the last overlapping active window.
        end = max(ends)
        starts = schedule_engine.window_starts_after(
            relevant, local_now, local_now + (end - local_now), tz
        )
        if starts:
            # A new window begins while we are still locked; state may stay
            # locked, but the admin UI wants to re-evaluate at that boundary.
            first_start = starts[0].starts_at
            return LockState(
                locked=True,
                source="schedule",
                schedule_id=anchor.schedule_id,
                schedule_name=anchor.name,
                schedule_end=iso_opt(end),
                next_change_at=iso_opt(first_start),
                next_locked=True,
                evaluated_at=iso_opt(now),
            )
        return LockState(
            locked=True,
            source="schedule",
            schedule_id=anchor.schedule_id,
            schedule_name=anchor.name,
            schedule_end=iso_opt(end),
            next_change_at=iso_opt(end),
            next_locked=False,
            evaluated_at=iso_opt(now),
        )

    return LockState(
        locked=False,
        source="none",
        next_change_at=iso_opt(next_start),
        next_locked=True if next_start else None,
        evaluated_at=iso_opt(now),
    )


def payload_for_client(state: LockState) -> dict[str, Any]:
    return {
        "locked": state.locked,
        "source": state.source,
        "scheduleId": state.schedule_id,
        "scheduleName": state.schedule_name,
        "scheduleEnd": state.schedule_end,
        "override": state.override,
        "overrideUntil": state.override_until,
        "nextChangeAt": state.next_change_at,
        "nextLocked": state.next_locked,
    }
