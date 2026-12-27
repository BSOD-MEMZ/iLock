"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const bl = require("../src/shared/blocklist");
const toastParser = require("../src/shared/toastParser");
const schedule = require("../src/shared/schedule");
const presets = require("../src/shared/presets");
const weatherShared = require("../src/shared/weather");
const weatherMain = require("../src/main/weather");
const { ToastCapture, parseNotificationAppIds } = require("../src/main/toast");
const { SmtcMedia, normalizeSession, friendlyAppName, normalizeAudio } = require("../src/main/smtc");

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

test("SMTC fallbacks keep timeline presence and seek capability independent", () => {
  const base = {
    id: "cloudmusic.exe",
    appId: "cloudmusic.exe",
    title: "Song",
    artist: "Artist",
    playing: true,
    playbackStatus: "playing",
    controls: {
      IsPlayEnabled: false, IsPauseEnabled: true, IsPlayPauseToggleEnabled: true,
      IsNextEnabled: true, IsPreviousEnabled: true, IsPlaybackPositionEnabled: false,
    },
  };
  // Some players expose no duration at all: the media card still shows an
  // empty track, but no active indicator.
  const noTimeline = normalizeSession({
    ...base,
    timeline: { HasProgress: false, StartMs: 0, EndMs: 0, PositionMs: 0, Seekable: false },
  });
  assert.strictEqual(noTimeline.timeline.hasProgress, false);
  assert.strictEqual(noTimeline.timeline.seekable, false);
  assert.strictEqual(noTimeline.timeline.endMs, 0);
  assert.strictEqual(noTimeline.controls.toggle, true);
  assert.strictEqual(noTimeline.appName, "网易云音乐");

  // A player reports elapsed/remaining time but cannot seek: keep the bar,
  // never let the UI drag it.
  const noSeek = normalizeSession({
    ...base,
    timeline: { HasProgress: true, StartMs: 0, EndMs: 200000, PositionMs: 5000, Seekable: false },
  });
  assert.strictEqual(noSeek.timeline.hasProgress, true);
  assert.strictEqual(noSeek.timeline.seekable, false);

  const seekable = normalizeSession({
    ...base,
    controls: { ...base.controls, IsPlaybackPositionEnabled: true },
    timeline: { HasProgress: true, StartMs: 0, EndMs: 200000, PositionMs: 5000, Seekable: true },
  });
  assert.strictEqual(seekable.timeline.hasProgress, true);
  assert.strictEqual(seekable.timeline.seekable, true);

  // Invalid/zero-length timelines can never become draggable.
  const zeroLength = normalizeSession({
    ...base,
    timeline: { HasProgress: true, StartMs: 0, EndMs: 0, PositionMs: 0, Seekable: true },
  });
  assert.strictEqual(zeroLength.timeline.hasProgress, false);
  assert.strictEqual(zeroLength.timeline.seekable, false);

  assert.strictEqual(friendlyAppName("SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify"), "Spotify");
  assert.strictEqual(friendlyAppName("Microsoft.ZuneMusic_8wekyb3d8bbwe!Microsoft.ZuneMusic"), "媒体播放器");
});

test("toast avatars require a circular sender image", () => {
  const avatar = (attrs) => toastParser.parseToastXml(`<binding><text>Hi</text><image ${attrs}/></binding>`).avatar;
  const sender = `placement='appLogoOverride' hint-crop="circle"`;
  assert.equal(avatar(`${sender} src="file:///C:/Cache/me.png"`), "file:///C:/Cache/me.png");
  assert.equal(avatar(`${sender} src="file:///C:/Cache/me"`), "file:///C:/Cache/me");
  // QQ writes the sender avatar as an absolute Windows path with no extension.
  assert.equal(
    avatar(`${sender} src="C:\\Users\\Miku\\Documents\\Tencent Files\\2692386819\\avatar\\s_ed26c24ec9a080c1f848d3ca6da94608"`),
    "file:///C:/Users/Miku/Documents/Tencent%20Files/2692386819/avatar/s_ed26c24ec9a080c1f848d3ca6da94608",
  );
  assert.equal(avatar(`${sender} src="C:/Cache/avatar"`), "file:///C:/Cache/avatar");
  assert.equal(avatar(`src="https://example.org/a?x=1&amp;y=2" ${sender}`), "https://example.org/a?x=1&y=2");
  assert.equal(avatar('placement="hero" src="file:///C:/a.png"'), null);
  assert.equal(avatar('placement="appLogoOverride" src="file:///C:/app.png"'), null);
  assert.equal(avatar(`${sender} src="file://remote/share/a.png"`), null);
  assert.equal(avatar(`${sender} src="\\\\server\\share\\a.png"`), null);
  assert.equal(avatar(`${sender} src=""`), null);
  assert.equal(avatar(`${sender} src="javascript:void(0)"`), null);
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

test("notification app registry parsing", () => {
  const output = [
    "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Notifications\\Settings",
    "    QuietHoursTelemetryLastRun    REG_BINARY    1F59216B00000000",
    "",
    "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Notifications\\Settings\\Microsoft.ScreenSketch_8wekyb3d8bbwe!App",
    "    LastNotificationAddedTime    REG_QWORD    0x1dd167a2fea8107",
    "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Notifications\\Settings\\QQ",
    "    LastNotificationAddedTime    REG_QWORD    0x1dd169b088a1972",
  ].join("\r\n");
  assert.deepStrictEqual(
    [...parseNotificationAppIds(output)].sort(),
    ["microsoft.screensketch_8wekyb3d8bbwe!app", "qq"],
  );
});

test("toast capture reads current notification-center rows", (t) => {
  let sqlite;
  try { sqlite = require("node:sqlite"); } catch (e) { t.skip("node:sqlite is unavailable in this Node runtime"); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ilock-toast-test-"));
  const dbPath = path.join(dir, "wpndatabase.db");
  const toFiletime = (ms) => String((BigInt(Math.trunc(ms)) + 11644473600000n) * 10000n);
  const db = new sqlite.DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE NotificationHandler(RecordId INTEGER PRIMARY KEY, PrimaryId TEXT);
      CREATE TABLE Notification(
        "Order" INTEGER, Id INTEGER, HandlerId INTEGER, Type TEXT, Payload BLOB,
        Tag TEXT, "Group" TEXT, ExpiryTime INTEGER, ArrivalTime INTEGER, BootId INTEGER
      );
    `);
    db.prepare("INSERT INTO NotificationHandler VALUES (1, 'com.example.WeChat_123!App')").run();
    db.prepare("INSERT INTO NotificationHandler VALUES (2, '{C2F7641D-E7DC-45CF-804E-0569B6819320}')").run();
    const now = Date.now();
    const insert = db.prepare(
      'INSERT INTO Notification("Order", Id, HandlerId, Type, Payload, Tag, "Group", ExpiryTime, ArrivalTime, BootId) VALUES (?,?,?,?,?,?,?,?,?,?)',
    );
    insert.run(2, 7, 1, "toast",
      '<toast><visual><binding template="ToastGeneric"><text>老师通知</text><text>请交作业</text></binding></visual></toast>',
      "tag-7", "chat-1", toFiletime(now + 3600_000), toFiletime(now - 1000), 1);
    insert.run(1, 8, 1, "toast",
      '<toast><visual><binding><text>过期</text><text>不应出现</text></binding></visual></toast>',
      "tag-8", "chat-1", toFiletime(now - 3600_000), toFiletime(now - 2000), 1);
    insert.run(3, 9, 1, "toast",
      '<toast><visual><binding><text>无过期时间</text><text>应保留</text></binding></visual></toast>',
      "tag-9", "chat-1", 0, toFiletime(now - 500), 1);
    insert.run(4, 10, 2, "toast",
      '<toast><visual><binding><text>未注册应用</text><text>不应出现</text></binding></visual></toast>',
      "tag-10", "chat-1", toFiletime(now + 3600_000), toFiletime(now - 300), 1);
  } finally {
    db.close();
  }
  let latest = null;
  const capture = new ToastCapture({
    dbPath,
    onItems: (items) => { latest = items; },
    loadNotificationAppIds: () => new Set(["com.example.WeChat_123!App"]),
  });
  try {
    capture.DatabaseSync = sqlite.DatabaseSync;
    capture.poll();
    assert.ok(latest && latest.length === 2, "only unexpired toasts from registered apps should be captured");
    const titles = latest.map((item) => item.title).sort();
    assert.deepStrictEqual(titles, ["无过期时间", "老师通知"]);
    const message = latest.find((item) => item.title === "老师通知");
    assert.strictEqual(message.body, "请交作业");
    assert.strictEqual(message.app, "微信");
    assert.ok(message.ts > 0);

    const cleanupDb = new sqlite.DatabaseSync(dbPath);
    try { cleanupDb.exec("DELETE FROM Notification"); } finally { cleanupDb.close(); }
    capture.poll();
    assert.deepStrictEqual(latest, [], "notifications handled by Windows must disappear");
  } finally {
    capture.stop();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
  }
});

test("swiped toasts leave Windows and stay hidden across UI restarts", async (t) => {
  let sqlite;
  try { sqlite = require("node:sqlite"); } catch (e) { t.skip("node:sqlite is unavailable in this Node runtime"); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ilock-toast-dismiss-"));
  const dbPath = path.join(dir, "wpndatabase.db");
  const hiddenFile = path.join(dir, "toast-hidden.json");
  const toFiletime = (ms) => String((BigInt(Math.trunc(ms)) + 11644473600000n) * 10000n);
  const db = new sqlite.DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE NotificationHandler(RecordId INTEGER PRIMARY KEY, PrimaryId TEXT);
      CREATE TABLE Notification(
        "Order" INTEGER, Id INTEGER, HandlerId INTEGER, Type TEXT, Payload BLOB,
        Tag TEXT, "Group" TEXT, ExpiryTime INTEGER, ArrivalTime INTEGER, BootId INTEGER
      );
    `);
    db.prepare("INSERT INTO NotificationHandler VALUES (1, 'com.example.WeChat_123!App')").run();
    const now = Date.now();
    const insert = db.prepare(
      'INSERT INTO Notification("Order", Id, HandlerId, Type, Payload, Tag, "Group", ExpiryTime, ArrivalTime, BootId) VALUES (?,?,?,?,?,?,?,?,?,?)',
    );
    insert.run(2, 7, 1, "toast",
      '<toast><visual><binding><text>老师通知</text><text>请交作业</text></binding></visual></toast>',
      "tag-7", "chat-1", toFiletime(now + 3600_000), toFiletime(now - 1000), 1);
    insert.run(1, 8, 1, "toast",
      '<toast><visual><binding><text>无标签</text><text>本机隐藏</text></binding></visual></toast>',
      "", "", toFiletime(now + 3600_000), toFiletime(now - 500), 1);
  } finally {
    db.close();
  }
  const removed = [];
  let latest = null;
  const makeCapture = () => new ToastCapture({
    dbPath,
    hiddenFile,
    removeToast: async (identity) => { removed.push(identity); return true; },
    onItems: (items) => { latest = items; },
    loadNotificationAppIds: () => new Set(["com.example.WeChat_123!App"]),
  });
  const capture = makeCapture();
  try {
    capture.DatabaseSync = sqlite.DatabaseSync;
    capture.poll();
    assert.strictEqual(latest.length, 2);
    const tagged = latest.find((item) => item.title === "老师通知");
    const untagged = latest.find((item) => item.title === "无标签");
    await capture.dismiss(tagged.id);
    assert.deepStrictEqual(removed, [{
      tag: "tag-7", group: "chat-1", appId: "com.example.WeChat_123!App",
    }], "Windows receives the toast's tag, group and app id");
    assert.deepStrictEqual(latest.map((item) => item.title), ["无标签"]);
    await capture.dismiss(untagged.id);
    assert.strictEqual(removed.length, 1, "untagged notifications cannot be removed with the history API");
    assert.deepStrictEqual(latest, []);
  } finally {
    capture.stop();
  }

  // A new Electron UI process (next lock screen) must not show the swiped
  // notifications again, even though the fake Windows source still has them.
  latest = null;
  const restarted = makeCapture();
  try {
    restarted.DatabaseSync = sqlite.DatabaseSync;
    restarted.poll();
    assert.deepStrictEqual(latest, [], "hidden ids persist in userData");
    const cleanupDb = new sqlite.DatabaseSync(dbPath);
    try { cleanupDb.exec("DELETE FROM Notification"); } finally { cleanupDb.close(); }
    restarted.poll();
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(hiddenFile, "utf8")).ids, [],
      "suppression is pruned once Windows drops the notification");
  } finally {
    restarted.stop();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
  }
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

test("Material Symbols icon font is embedded for offline rendering", () => {
  const root = path.resolve(__dirname, "..", "..");
  for (const rel of ["server/web/vendor/compose-m3e.css", "client/src/renderer/vendor/compose-m3e.css"]) {
    const css = fs.readFileSync(path.join(root, rel), "utf8");
    const match = css.match(/font-family: "Material Symbols Rounded";[\s\S]*?src: url\("data:font\/woff2;base64,([A-Za-z0-9+/=]+)"\)/);
    assert.ok(match, `${rel} must inline the icon font as a data URL`);
    assert.strictEqual(Buffer.from(match[1], "base64").subarray(0, 4).toString("ascii"), "wOF2");
  }
  for (const rel of ["lock.html", "message.html", "settings.html"]) {
    const html = fs.readFileSync(path.join(root, "client", "src", "renderer", rel), "utf8");
    assert.match(html, /font-src 'self' data:/, `${rel} CSP must allow the data: icon font`);
  }
});

test("presets normalization", () => {
  const p = presets.normalizePrefs({ theme: "sunset", glow: 1, alwaysOnTop: "yes", widgets: { clock: false, nope: true }, wallpaperBlur: 999, customText: "x".repeat(100) });
  assert.strictEqual(p.theme, "auto");
  assert.strictEqual(p.alwaysOnTop, true);
  assert.strictEqual(p.widgets.clock, false);
  assert.strictEqual(p.widgets.date, true);
  assert.strictEqual(p.wallpaperBlur, 24);
  assert.strictEqual(p.customText.length, 60);
  assert.strictEqual(presets.findWallpaper("nope").id, "main");
  const d = presets.normalizePrefs(null);
  assert.strictEqual(d.wallpaper, "preset:main");
  assert.strictEqual(d.accent, "monet");
  assert.ok(presets.WALLPAPERS.every((w) => /^#[0-9a-f]{6}$/i.test(w.seed)));
  assert.ok(presets.WALLPAPERS.every((w) => typeof w.image === "string" && w.image.startsWith("wallpapers/")));
  assert.strictEqual(presets.normalizePrefs({ wallpaper: "preset:aurora" }).wallpaper, "preset:main");
  assert.strictEqual(presets.normalizePrefs({ wallpaper: "preset:card_164_normal" }).wallpaper, "preset:card_164_normal");
  const policy = presets.applyPolicy({ wallpaper: "preset:card_164_normal" }, { globalWallpaper: { fileUrl: "file:///global.webp" } });
  assert.strictEqual(policy.wallpaper, "custom:file:///global.webp");
  assert.strictEqual(presets.applyPolicy({ wallpaper: "preset:card_164_normal" }, null).wallpaper, "preset:card_164_normal");
  assert.strictEqual(presets.findAccent("monet").id, "monet");
  assert.strictEqual(presets.findAccent("nope").id, "sky");
  assert.strictEqual(presets.normalizePrefs({ wallpaperRev: 7 }).wallpaperRev, 7);
  assert.strictEqual(presets.normalizePrefs({ accent: "nope" }).accent, "monet");
  assert.strictEqual(presets.normalizePrefs({ accent: "rose" }).accent, "monet");
  assert.strictEqual(presets.MONET_ACCENT.id, "monet");
  assert.strictEqual(presets.ACCENT_OPTIONS[0].id, "monet");
});

test("status position and weather location preferences normalize safely", () => {
  const d = presets.normalizePrefs(null);
  assert.strictEqual(d.statusPosition, "top");
  assert.strictEqual(d.weatherCity, "株洲");
  assert.ok(Math.abs(d.weatherLatitude - 27.83333) < 0.0001);
  assert.ok(Math.abs(d.weatherLongitude - 113.15) < 0.0001);
  assert.strictEqual(d.widgets.weather, true);
  const p = presets.normalizePrefs({
    statusPosition: "bottom",
    weatherCity: "  长沙  ",
    weatherLatitude: 28.2,
    weatherLongitude: 112.9,
    widgets: { weather: false },
  });
  assert.strictEqual(p.statusPosition, "bottom");
  assert.strictEqual(p.weatherCity, "长沙");
  assert.strictEqual(p.weatherLatitude, 28.2);
  assert.strictEqual(p.weatherLongitude, 112.9);
  assert.strictEqual(p.widgets.weather, false);
  assert.strictEqual(presets.normalizePrefs({ statusPosition: "middle" }).statusPosition, "top");
  assert.strictEqual(presets.normalizePrefs({ statusPosition: "bottom" }).widgets.weather, true);
  const clamped = presets.normalizePrefs({ weatherLatitude: 999, weatherLongitude: -999, weatherCity: "x".repeat(80) });
  assert.strictEqual(clamped.weatherLatitude, 90);
  assert.strictEqual(clamped.weatherLongitude, -180);
  assert.strictEqual(clamped.weatherCity.length, 40);
});

test("weather codes map to WeatherMaster icons and labels", () => {
  assert.deepStrictEqual(weatherShared.condition(0, true), { icon: "weather_clear_day", label: "晴" });
  assert.strictEqual(weatherShared.condition(0, false).icon, "weather_clear_night");
  assert.strictEqual(weatherShared.condition(1, true).icon, "weather_mostly_clear_day");
  assert.strictEqual(weatherShared.condition(2, false).icon, "weather_partly_cloudy_night");
  assert.strictEqual(weatherShared.condition(3, true).icon, "weather_overcast");
  assert.strictEqual(weatherShared.condition(45, true).icon, "weather_haze_fog_dust_smoke");
  assert.strictEqual(weatherShared.condition(51, true).icon, "weather_light_rain");
  assert.strictEqual(weatherShared.condition(56, true).label, "冻毛毛雨");
  assert.strictEqual(weatherShared.condition(61, true).icon, "weather_rain");
  assert.strictEqual(weatherShared.condition(73, false).icon, "weather_light_snow_night");
  assert.strictEqual(weatherShared.condition(82, true).icon, "weather_heavy_rain");
  assert.strictEqual(weatherShared.condition(86, true).icon, "weather_heavy_snow");
  assert.strictEqual(weatherShared.condition(95, true).icon, "weather_thunderstorm");
  assert.strictEqual(weatherShared.condition(99, true).label, "雷暴伴冰雹");
  assert.deepStrictEqual(weatherShared.condition(1234, true), { icon: "weather_not_available", label: "天气未知" });
  assert.strictEqual(weatherShared.iconUrl("weather_clear_day"), "weather/weather_clear_day.svg");
  for (const code of [0, 1, 2, 3, 45, 51, 61, 73, 82, 86, 95, 99, 1234]) {
    const icon = weatherShared.condition(code, true).icon;
    const file = path.join(__dirname, "..", "src", "renderer", weatherShared.iconUrl(icon));
    assert.ok(fs.existsSync(file), `missing weather icon ${icon}`);
  }
});

test("Open-Meteo forecast payload normalizes for the lock screen", () => {
  const location = { name: "株洲", latitude: 27.83333, longitude: 113.15, admin1: "湖南", country: "中国" };
  const url = new URL(weatherMain.forecastUrl(location));
  assert.strictEqual(url.origin + url.pathname, "https://api.open-meteo.com/v1/forecast");
  assert.strictEqual(url.searchParams.get("latitude"), "27.83333");
  assert.strictEqual(url.searchParams.get("longitude"), "113.15");
  assert.match(url.searchParams.get("current"), /weather_code/);
  assert.strictEqual(url.searchParams.get("forecast_days"), "1");
  const current = weatherMain.normalizeForecast({
    current: {
      temperature_2m: 2.14, apparent_temperature: -2.1, relative_humidity_2m: 67,
      wind_speed_10m: 11.1, weather_code: 0, is_day: 0,
    },
    daily: { temperature_2m_max: [6.3], temperature_2m_min: [-2.9] },
  }, location);
  assert.strictEqual(current.location.name, "株洲");
  assert.strictEqual(current.current.temperature, 2.1);
  assert.strictEqual(current.current.isDay, false);
  assert.strictEqual(current.current.icon, "weather_clear_night");
  assert.strictEqual(current.current.label, "晴");
  assert.strictEqual(current.current.high, 6.3);
  assert.strictEqual(current.current.low, -2.9);
  assert.throws(() => weatherMain.normalizeForecast({ current: {} }, location));
});

test("weather service fetches, caches, and searches cities without renderer access", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ilock-weather-test-"));
  const cachePath = path.join(dir, "weather.json");
  const location = { name: "长沙", latitude: 28.2, longitude: 112.9, admin1: "湖南", country: "中国" };
  const requests = [];
  const payload = {
    current: { temperature_2m: 9.4, weather_code: 3, is_day: 1, apparent_temperature: 8.2, relative_humidity_2m: 70, wind_speed_10m: 8.5 },
    daily: { temperature_2m_max: [12], temperature_2m_min: [5] },
  };
  const fakeFetch = async (url) => {
    requests.push(String(url));
    if (String(url).includes("geocoding-api.open-meteo.com")) {
      return {
        ok: true, status: 200,
        json: async () => ({
          results: [
            { name: "长沙", latitude: 28.2282, longitude: 112.9388, admin1: "湖南", country: "中国" },
            { name: "长沙县", latitude: 28.2468, longitude: 113.08, admin1: "湖南", country: "中国" },
            { name: "长沙", latitude: 28.2282, longitude: 112.9388, admin1: "湖南", country: "中国" },
          ],
        }),
      };
    }
    return { ok: true, status: 200, json: async () => payload };
  };
  try {
    const service = new weatherMain.WeatherService({ location, cachePath, fetchImpl: fakeFetch });
    const state = await service.refresh();
    assert.strictEqual(state.status, "ok");
    assert.strictEqual(state.current.temperature, 9.4);
    assert.strictEqual(state.current.icon, "weather_overcast");
    assert.strictEqual(requests.length, 1);
    assert.ok(requests[0].startsWith("https://api.open-meteo.com/v1/forecast?"));
    const cached = new weatherMain.WeatherService({ location, cachePath, fetchImpl: fakeFetch });
    assert.strictEqual(cached.getState().status, "ok");
    assert.strictEqual(cached.getState().current.temperature, 9.4);
    assert.strictEqual(cached.getState().location.name, "长沙");
    assert.strictEqual(cached.getState().current.label, "阴");
    const found = await service.search("长沙");
    assert.strictEqual(found.ok, true);
    assert.strictEqual(found.results.length, 2, "duplicate candidates are removed");
    assert.strictEqual(found.results[0].name, "长沙");
    assert.strictEqual(found.results[1].name, "长沙县");
    assert.ok(requests.some((url) => url.includes("count=8")));
    assert.ok(requests.some((url) => url.includes(encodeURIComponent("长沙市"))));
    const missing = await service.search("");
    assert.strictEqual(missing.ok, false);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
  }
});

test("Windows master volume snapshots normalize and stay in range", () => {
  assert.deepStrictEqual(normalizeAudio({ available: true, volume: 18, muted: false }), { available: true, volume: 18, muted: false });
  assert.deepStrictEqual(normalizeAudio({ available: true, volume: 250, muted: "yes" }), { available: true, volume: 100, muted: true });
  assert.deepStrictEqual(normalizeAudio(null), { available: false, volume: 0, muted: false });
  assert.deepStrictEqual(normalizeAudio({ available: 1, volume: -5 }), { available: true, volume: 0, muted: false });
});

test("SMTC poller exposes the audio snapshot with media state", () => {
  const updates = [];
  const smtc = new SmtcMedia({ onUpdate: (snapshot) => updates.push(snapshot) });
  try {
    smtc._handlePollerLine(JSON.stringify({
      type: "state", sessions: [], currentId: null,
      audio: { available: true, volume: 44, muted: true },
    }));
    assert.deepStrictEqual(smtc.getState().audio, { available: true, volume: 44, muted: true });
    assert.strictEqual(updates.length, 1);
    smtc._handlePollerLine(JSON.stringify({
      type: "state", sessions: [], currentId: null,
      audio: { available: false, volume: 1, muted: false },
    }));
    assert.deepStrictEqual(smtc.getState().audio, { available: false, volume: 1, muted: false });
  } finally {
    smtc.stop();
  }
});
