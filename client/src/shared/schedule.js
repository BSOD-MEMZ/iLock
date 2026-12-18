"use strict";
/**
 * 本地回退用的锁屏计划计算（服务端离线时继续执行计划）。
 * 逻辑与服务端 schedule_engine.py / lock_state.py 对齐：
 *  - 跨午夜窗口的星期指开始当天
 *  - 手动 override 优先于计划
 *  - unlock 无显式到期时间时，持续到下一个计划窗口开始
 */

function parseDays(raw) {
  const out = new Set();
  if (raw == null) return out;
  if (Array.isArray(raw)) {
    for (const d of raw) {
      const n = Number(d);
      if (Number.isInteger(n) && n >= 1 && n <= 7) out.add(n);
    }
    return out;
  }
  if (typeof raw === "number") {
    for (let i = 0; i < 7; i++) if (raw & (1 << i)) out.add(i + 1);
    return out;
  }
  const text = String(raw).replace(/\s+/g, "");
  for (const part of text.split(",")) {
    if (!part) continue;
    if (part.includes("-")) {
      const [a, b] = part.split("-").map(Number);
      if (Number.isInteger(a) && Number.isInteger(b)) {
        const [lo, hi] = a <= b ? [a, b] : [b, a];
        for (let d = lo; d <= hi; d++) if (d >= 1 && d <= 7) out.add(d);
      }
    } else {
      const n = Number(part);
      if (Number.isInteger(n) && n >= 1 && n <= 7) out.add(n);
    }
  }
  return out;
}

function parseHHMM(value) {
  const [h, m] = String(value || "").split(":").map(Number);
  if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 24 || m < 0 || m > 59) return null;
  if (h === 24 && m !== 0) return null;
  return h * 60 + m;
}

/** Returns {isoDay: 1..7, minutes: 0..1439, seconds: 0..59} for a timestamp in a timezone. */
function zonedParts(ms, timeZone) {
  let fmt;
  try {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: timeZone || undefined,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
  } catch (e) {
    fmt = new Intl.DateTimeFormat("en-US", {
      weekday: "short", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    });
  }
  const parts = {};
  for (const p of fmt.formatToParts(new Date(ms))) parts[p.type] = p.value;
  const map = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
  const isoDay = map[parts.weekday] || new Date(ms).getDay() || 7;
  return {
    isoDay,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
    seconds: Number(parts.second),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
  };
}

function normalizeSchedule(s) {
  return {
    id: s.id,
    name: s.name || "",
    days: s.days,
    start: s.startTime || s.start_time,
    end: s.endTime || s.end_time,
    enabled: s.enabled !== false && s.enabled !== 0,
  };
}

function windowActiveOn(sched, dayOffset, today, tz) {
  const startMin = parseHHMM(sched.start);
  const endMin = parseHHMM(sched.end);
  if (startMin == null || endMin == null) return false;
  const days = parseDays(sched.days);
  const curMin = today.minutes;
  const curDay = today.isoDay;
  // window starts today
  const sameDayStart = days.has(curDay);
  const crosses = startMin >= endMin;
  if (!crosses && startMin < endMin) {
    return sameDayStart && curMin >= startMin && curMin < endMin;
  }
  // crosses midnight: window started today (curMin >= startMin) OR yesterday
  if (sameDayStart && curMin >= startMin) return true;
  if (dayOffset) {
    // compute yesterday's iso day
    const yesterday = curDay === 1 ? 7 : curDay - 1;
    // yesterday's window covers now if now < endMin
    return days.has(yesterday) && curMin < endMin;
  }
  return false;
}

function activeSchedules(schedules, nowMs, tz) {
  const parts = zonedParts(nowMs, tz);
  const active = [];
  for (const raw of schedules || []) {
    const s = normalizeSchedule(raw);
    if (!s.enabled) continue;
    if (windowActiveOn(s, true, parts, tz)) active.push(s);
  }
  active.sort((a, b) => (parseHHMM(b.start) - parseHHMM(a.start)) || (a.id > b.id ? -1 : 1));
  return active;
}

function nextBoundary(schedules, nowMs, tz) {
  const active = activeSchedules(schedules, nowMs, tz).length > 0;
  // Scan minute by minute for up to 8 days. Cheap enough for a fallback path.
  const start = Math.floor(nowMs / 60000) * 60000;
  for (let i = 1; i <= 8 * 24 * 60; i++) {
    const t = start + i * 60000;
    const isActive = activeSchedules(schedules, t, tz).length > 0;
    if (isActive !== active) return { at: t, locked: isActive };
  }
  return null;
}

/** Next time the schedules alone would start locking, regardless of current state. */
function nextLockStart(schedules, nowMs, tz) {
  const start = Math.floor(nowMs / 60000) * 60000;
  for (let i = 1; i <= 8 * 24 * 60; i++) {
    const t = start + i * 60000;
    if (activeSchedules(schedules, t, tz).length > 0 && activeSchedules(schedules, t - 60000, tz).length === 0) {
      return { at: t, locked: true };
    }
  }
  return null;
}

/**
 * Compute the effective lock state locally. Mirrors the server override rules.
 * @param {{schedules:any[], override?:string|null, overrideUntil?:string|null, overrideSetAt?:string|null, nowMs?:number, timeZone?:string}} params
 */
function computeLocalState(params) {
  const nowMs = params.nowMs == null ? Date.now() : params.nowMs;
  const tz = params.timeZone;
  const schedules = params.schedules || [];
  const override = params.override || null;
  const until = params.overrideUntil ? Date.parse(params.overrideUntil) : null;

  if (override === "lock" && (until == null || until > nowMs)) {
    return { locked: true, source: "manual", override: "lock", overrideUntil: params.overrideUntil || null, nextChangeAt: until != null ? new Date(until).toISOString() : null, nextLocked: until != null ? null : null };
  }
  if (override === "unlock" && (until == null || until > nowMs)) {
    let nextAt = null;
    let nextLocked = null;
    if (until != null) {
      // Explicit expiry: pre-lock again at that moment if a window is active then.
      if (activeSchedules(schedules, until, tz).length > 0) { nextAt = until; nextLocked = true; }
      else {
        const b = nextLockStart(schedules, Math.max(nowMs, until), tz);
        if (b) { nextAt = b.at; nextLocked = true; }
      }
    } else {
      // No expiry: hold until the next scheduled lock window starts.
      const b = nextLockStart(schedules, nowMs, tz);
      if (b) { nextAt = b.at; nextLocked = true; }
    }
    return { locked: false, source: "manual", override: "unlock", overrideUntil: params.overrideUntil || null, nextChangeAt: nextAt != null ? new Date(nextAt).toISOString() : null, nextLocked };
  }
  const active = activeSchedules(schedules, nowMs, tz);
  if (active.length) {
    const b = nextBoundary(schedules, nowMs, tz);
    return {
      locked: true, source: "schedule",
      scheduleId: active[0].id, scheduleName: active[0].name,
      nextChangeAt: b ? new Date(b.at).toISOString() : null,
      nextLocked: b ? b.locked : null,
    };
  }
  const b = nextBoundary(schedules, nowMs, tz);
  return {
    locked: false, source: "none",
    nextChangeAt: b ? new Date(b.at).toISOString() : null,
    nextLocked: b ? b.locked : null,
  };
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { parseDays, parseHHMM, zonedParts, activeSchedules, nextBoundary, nextLockStart, computeLocalState };
}
if (typeof window !== "undefined") {
  window.ILockSchedule = { parseDays, parseHHMM, zonedParts, activeSchedules, nextBoundary, nextLockStart, computeLocalState };
}

