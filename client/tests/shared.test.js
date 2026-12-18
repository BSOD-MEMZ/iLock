"use strict";
const test = require("node:test");
const assert = require("node:assert");
const bl = require("../src/shared/blocklist");
const toastParser = require("../src/shared/toastParser");
const schedule = require("../src/shared/schedule");
const presets = require("../src/shared/presets");

test("blocklist normalization matches server rules", () => {
  assert.strictEqual(bl.normalizePattern("www.bilibili.com"), "bilibili.com");
  assert.strictEqual(bl.normalizePattern("https://www.douyin.com/video/1"), "douyin.com");
  assert.strictEqual(bl.normalizePattern("*.qq.com"), "qq.com");
  assert.strictEqual(bl.normalizePattern("# x"), null);
  assert.strictEqual(bl.normalizePattern("localhost"), null);
  assert.deepStrictEqual(bl.normalizePatterns(["bilibili.com", "www.bilibili.com", "douyin.com"]), ["bilibili.com", "douyin.com"]);
  assert.strictEqual(bl.matchHost("live.bilibili.com", ["bilibili.com"]), "bilibili.com");
  assert.strictEqual(bl.matchHost("notbilibili.com", ["bilibili.com"]), null);
  assert.strictEqual(bl.matchHost("bilibili.com.evil.cn", ["bilibili.com"]), null);
  assert.strictEqual(bl.normalizeHost("https://www.Example.com:443/x"), "example.com");
  assert.deepStrictEqual(bl.extractHosts("hello world"), []);
  assert.ok(bl.extractHosts("哔哩哔哩 - bilibili.com").includes("bilibili.com"));
  assert.deepStrictEqual(bl.extractHosts("Version 1.2.3"), []);
});

test("toast xml parsing", () => {
  const xml = '<toast><visual><binding template="ToastGeneric"><text>老师通知</text><text>请交作业 &amp; 复习</text></binding></visual></toast>';
  const r = toastParser.parseToastXml(xml);
  assert.strictEqual(r.title, "老师通知");
  assert.strictEqual(r.body, "请交作业 & 复习");
  assert.strictEqual(toastParser.parseToastXml("<toast></toast>"), null);
  const html = toastParser.parseToastXml("<toast><visual><binding><text>标题</text><text>正文</text></binding></visual></toast>");
  assert.strictEqual(html.title, "标题");
  assert.strictEqual(toastParser.appLabelFromHandler("Microsoft.WindowsStore_8wekyb3d8bbwe!App"), "WindowsStore");
  assert.strictEqual(toastParser.appLabelFromHandler("com.ies.videocut.app"), "剪映");
  assert.strictEqual(toastParser.appLabelFromHandler("Some.Vendor.App_123!App"), "App");
  assert.strictEqual(toastParser.filetimeToMs("134418040692585157") > 0, true);
  // 2023-01-01T00:00:00Z = 133170048000000000
  assert.strictEqual(toastParser.filetimeToMs("133170048000000000"), Date.UTC(2023, 0, 1));
});

test("schedule local fallback", () => {
  assert.deepStrictEqual([...schedule.parseDays("1,2,3,4,5")].sort(), [1, 2, 3, 4, 5]);
  assert.deepStrictEqual([...schedule.parseDays("1-3")].sort(), [1, 2, 3]);
  assert.strictEqual(schedule.parseHHMM("17:00"), 1020);
  assert.strictEqual(schedule.parseHHMM("24:30"), null);
  const s = { id: 1, name: "x", days: [1, 2, 3, 4, 5], startTime: "17:00", endTime: "18:20", enabled: true };
  const tz = "Asia/Shanghai";
  // 2026-03-02 is a Monday. 17:30 CST = 09:30Z
  assert.strictEqual(schedule.computeLocalState({ schedules: [s], nowMs: Date.UTC(2026, 2, 2, 9, 30), timeZone: tz }).locked, true);
  assert.strictEqual(schedule.computeLocalState({ schedules: [s], nowMs: Date.UTC(2026, 2, 2, 10, 20), timeZone: tz }).locked, false); // 18:20 exclusive
  assert.strictEqual(schedule.computeLocalState({ schedules: [s], nowMs: Date.UTC(2026, 2, 1, 9, 30), timeZone: tz }).locked, false); // Sunday
  const overnight = { id: 2, name: "o", days: [5], startTime: "22:00", endTime: "06:00", enabled: true };
  assert.strictEqual(schedule.computeLocalState({ schedules: [overnight], nowMs: Date.UTC(2026, 2, 6, 15, 30), timeZone: tz }).locked, true);  // Fri 23:30
  assert.strictEqual(schedule.computeLocalState({ schedules: [overnight], nowMs: Date.UTC(2026, 2, 6, 21, 30), timeZone: tz }).locked, true);  // Sat 05:30
  assert.strictEqual(schedule.computeLocalState({ schedules: [overnight], nowMs: Date.UTC(2026, 2, 6, 22, 0), timeZone: tz }).locked, false);  // Sat 06:00
});

test("local override semantics", () => {
  const s = { id: 1, name: "x", days: [1, 2, 3, 4, 5], startTime: "17:00", endTime: "18:20", enabled: true };
  const tz = "Asia/Shanghai";
  const nowDuring = Date.UTC(2026, 2, 2, 9, 30); // Mon 17:30
  // unlock with no expiry stays unlocked and reports next lock at next window start
  const r = schedule.computeLocalState({ schedules: [s], override: "unlock", overrideUntil: null, nowMs: nowDuring, timeZone: tz });
  assert.strictEqual(r.locked, false);
  assert.strictEqual(new Date(r.nextChangeAt).toISOString(), "2026-03-03T09:00:00.000Z"); // Tue 17:00 CST
  // unlock until 17:10 -> at 17:05 still unlocked, next change 17:10 (locked)
  const r2 = schedule.computeLocalState({ schedules: [s], override: "unlock", overrideUntil: new Date(Date.UTC(2026, 2, 2, 9, 10)).toISOString(), nowMs: Date.UTC(2026, 2, 2, 9, 5), timeZone: tz });
  assert.strictEqual(r2.locked, false);
  assert.strictEqual(new Date(r2.nextChangeAt).getTime(), Date.UTC(2026, 2, 2, 9, 10));
  // once 17:10 has passed the override is expired and the schedule locks again
  const r2b = schedule.computeLocalState({ schedules: [s], override: "unlock", overrideUntil: new Date(Date.UTC(2026, 2, 2, 9, 10)).toISOString(), nowMs: nowDuring, timeZone: tz });
  assert.strictEqual(r2b.locked, true);
  // manual lock wins even outside schedule
  const r3 = schedule.computeLocalState({ schedules: [s], override: "lock", nowMs: Date.UTC(2026, 2, 2, 1, 0), timeZone: tz });
  assert.strictEqual(r3.locked, true);
  assert.strictEqual(r3.source, "manual");
});

test("presets normalization", () => {
  const p = presets.normalizePrefs({ theme: "sunset", glow: 1, alwaysOnTop: "yes", widgets: { clock: false, nope: true }, wallpaperBlur: 999, customText: "x".repeat(100) });
  assert.strictEqual(p.theme, "auto");
  assert.strictEqual(p.alwaysOnTop, true);
  assert.strictEqual(p.widgets.clock, false);
  assert.strictEqual(p.widgets.date, true);
  assert.strictEqual(p.wallpaperBlur, 24);
  assert.strictEqual(p.customText.length, 60);
  assert.strictEqual(presets.findWallpaper("nope").id, "aurora");
  const d = presets.normalizePrefs(null);
  assert.strictEqual(d.wallpaper, "preset:aurora");
  assert.strictEqual(d.accent, "monet");
  assert.ok(presets.WALLPAPERS.every((w) => /^#[0-9a-f]{6}$/i.test(w.seed)));
  assert.strictEqual(presets.findAccent("monet").id, "monet");
  assert.strictEqual(presets.findAccent("nope").id, "sky");
  assert.strictEqual(presets.normalizePrefs({ wallpaperRev: 7 }).wallpaperRev, 7);
  assert.strictEqual(presets.normalizePrefs({ accent: "nope" }).accent, "monet");
  assert.strictEqual(presets.normalizePrefs({ accent: "rose" }).accent, "monet");
  assert.strictEqual(presets.MONET_ACCENT.id, "monet");
  assert.strictEqual(presets.ACCENT_OPTIONS[0].id, "monet");
});
