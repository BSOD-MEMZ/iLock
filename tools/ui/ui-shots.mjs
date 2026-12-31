/**
 * Visual check harness for the iLock UIs.
 *
 * Usage (from tools/ui):
 *   node ui-shots.mjs [--only=lock,settings,admin,message]
 *
 * The lock screen and student settings pages are static renderer documents that
 * normally receive window.ILock from Electron's preload. This harness injects a
 * deterministic mock of that bridge so the exact pages can be rendered in Edge
 * (via playwright-core) without starting the Electron client.
 */
import { chromium } from 'playwright-core';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const shots = resolve(here, 'shots');
mkdirSync(shots, { recursive: true });

const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const BASE = process.env.ILOCK_URL || 'http://127.0.0.1:8000';
const onlyArg = process.argv.find((a) => a.startsWith('--only='));
const only = onlyArg ? onlyArg.split('=')[1].split(',') : null;
const want = (name) => !only || only.includes(name);

const now = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const prefs = {
  wallpaper: 'preset:main', wallpaperRev: 0, wallpaperBlur: 0, wallpaperDim: 0.28, theme: 'auto', accent: 'monet',
  glass: 0.42, alwaysOnTop: false, keepFocus: true, showSeconds: false, clock24: true, customText: '',
  statusPosition: 'top', weatherCity: '株洲', weatherLatitude: 27.83333, weatherLongitude: 113.15,
  widgets: { clock: true, date: true, lockInfo: true, messages: true, notifications: true, weather: true },
};
const weatherFixture = {
  location: { name: '株洲', latitude: 27.83333, longitude: 113.15, admin1: '湖南', country: '中国' },
  status: 'ok',
  current: {
    temperature: 2.1, apparentTemperature: -2.1, humidity: 67, windSpeed: 11.1,
    weatherCode: 0, isDay: false, high: 6.3, low: -2.9, icon: 'weather_clear_night', label: '晴',
  },
  error: null,
  updatedAt: now,
};
const lockState = {
  locked: true, source: 'schedule', scheduleName: '晚自习', scheduleActive: true,
  scheduleEnd: iso(now + 46 * 60 * 1000 + 55 * 1000),
  nextChangeAt: iso(now + 46 * 60 * 1000 + 55 * 1000), nextLocked: false,
};
const messages = [
  { id: 'm1', ts: iso(now - 19 * 60 * 1000), title: '课间休息结束', body: '课间休息即将结束，请同学们回到座位，准备上课。', level: 'important' },
  { id: 'm2', ts: iso(now - 12 * 60 * 1000), title: '请保持课堂安静', body: '上课期间请不要交头接耳，保持课堂安静。', level: 'info' },
];
const toasts = [
  { id: 't1', app: '班级通知', title: '数学作业已发布', body: '今日作业：练习册 P42 第 1-6 题，明天课前提交。', ts: now - 17 * 60 * 1000 },
  { id: 't2', app: '日历', title: '17:00 班会', body: '地点：本班教室，请提前整理桌面。', ts: now - 5 * 60 * 1000 },
  { id: 't3', app: '系统', title: '网络连接已恢复', body: '当前网络可以正常使用。', ts: now - 25 * 60 * 1000 },
];

/** Inline SVG album covers keep the visual harness offline and deterministic. */
function svgDataUrl(svg) {
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg.replace(/\s+/g, ' ').trim());
}
const coverNight = svgDataUrl(`
<svg xmlns="http://www.w3.org/2000/svg" width="560" height="560" viewBox="0 0 560 560">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#071c2c"/><stop offset=".55" stop-color="#0f3f57"/><stop offset="1" stop-color="#1f6370"/>
    </linearGradient>
    <radialGradient id="moon" cx=".5" cy=".5" r=".5">
      <stop offset="0" stop-color="#f6f2df"/><stop offset=".75" stop-color="#d8d7b9"/><stop offset="1" stop-color="#aeb79d"/>
    </radialGradient>
  </defs>
  <rect width="560" height="560" fill="url(#bg)"/>
  <circle cx="398" cy="166" r="88" fill="url(#moon)"/>
  <circle cx="372" cy="140" r="15" fill="#c8c8ab" opacity=".6"/>
  <circle cx="430" cy="194" r="22" fill="#c1c3a5" opacity=".45"/>
  <path d="M0 412 C110 340 190 356 292 402 C392 446 470 394 560 356 V560 H0Z" fill="#061420" opacity=".92"/>
  <path d="M0 468 C140 414 248 452 360 474 C448 492 512 468 560 448 V560 H0Z" fill="#030b13"/>
  <g fill="#f6f2df" opacity=".75">
    <circle cx="92" cy="110" r="2.2"/><circle cx="172" cy="64" r="1.6"/><circle cx="262" cy="122" r="1.8"/>
    <circle cx="62" cy="244" r="1.8"/><circle cx="196" cy="206" r="1.4"/><circle cx="320" cy="70" r="1.5"/>
  </g>
</svg>`);
const coverEmber = svgDataUrl(`
<svg xmlns="http://www.w3.org/2000/svg" width="560" height="560" viewBox="0 0 560 560">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#2b0f22"/><stop offset=".5" stop-color="#7d2430"/><stop offset="1" stop-color="#e07838"/>
    </linearGradient>
  </defs>
  <rect width="560" height="560" fill="url(#bg)"/>
  <circle cx="284" cy="276" r="176" fill="none" stroke="#ffd3a1" stroke-width="3" opacity=".38"/>
  <circle cx="284" cy="276" r="132" fill="none" stroke="#ffd3a1" stroke-width="2" opacity=".28"/>
  <circle cx="284" cy="276" r="92" fill="#2b0f22" opacity=".36"/>
  <path d="M188 330 C232 198 340 168 396 250 C428 300 404 372 344 390 C274 410 214 382 188 330Z" fill="#ffd6a8" opacity=".13"/>
</svg>`);
const mediaFixture = {
  available: true,
  currentId: 'cloudmusic.exe',
  sessions: [
    {
      id: 'cloudmusic.exe', appId: 'cloudmusic.exe', appName: '网易云音乐',
      title: '分かっちゃいないね (feat. 花隈千冬)', artist: 'monet', album: '', trackNumber: 0,
      playbackStatus: 'playing', playing: true,
      controls: { play: false, pause: true, toggle: true, next: true, previous: true, stop: false, seek: true },
      timeline: { hasProgress: true, seekable: true, startMs: 0, endMs: 259000, positionMs: now % 259000, capturedAtMs: now },
      artUrl: coverNight, artSeed: '#1f6370',
    },
    {
      id: 'qqmusic.exe', appId: 'qqmusic.exe', appName: 'QQ音乐',
      title: '夜曲', artist: '周杰伦', album: '十一月的萧邦', trackNumber: 1,
      playbackStatus: 'paused', playing: false,
      controls: { play: true, pause: false, toggle: true, next: true, previous: true, stop: false, seek: false },
      timeline: { hasProgress: true, seekable: false, startMs: 0, endMs: 226000, positionMs: 154000, capturedAtMs: now },
      artUrl: coverEmber, artSeed: '#7d2430',
    },
    {
      id: 'Spotify.exe', appId: 'Spotify.exe', appName: 'Spotify',
      title: 'No timeline from this player', artist: 'Unknown Artist', album: '', trackNumber: 0,
      playbackStatus: 'paused', playing: false,
      controls: { play: true, pause: false, toggle: true, next: false, previous: false, stop: false, seek: false },
      timeline: { hasProgress: false, seekable: false, startMs: 0, endMs: 0, positionMs: 0, capturedAtMs: now },
      artUrl: null, artSeed: null,
    },
  ],
};

/** Runs inside the browser before any page script. Must stay self-contained. */
function bridgeInit(data) {
  const lock = data.locked ? data.lockState : { locked: false, source: 'none' };
  let messageListener = null;
  let audioListener = null;
  let mediaListener = null;
  let weatherListener = null;
  const mediaState = data.mediaState || { sessions: [], currentId: null, available: true };
  const audioState = data.audioState || { available: true, volume: 18, muted: false };
  const weatherState = data.weatherState || null;
  const api = {
    app: {
      info: async () => ({ connected: true, serverUrl: 'http://192.168.1.10:8000', deviceId: 'demo', deviceName: 'STUDENT-PC', connState: 'connected', connError: null }),
      onUpdated: () => {},
    },
    prefs: {
      get: async () => JSON.parse(JSON.stringify(data.prefs)),
      set: async (p) => { data.prefs = JSON.parse(JSON.stringify(p)); return JSON.parse(JSON.stringify(p)); },
      reset: async () => JSON.parse(JSON.stringify(data.prefs)),
      onUpdated: () => {},
    },
    policy: {
      get: async () => JSON.parse(JSON.stringify(data.policy || { personalizationLocked: false, globalWallpaper: null })),
      onUpdated: () => {},
    },
    lock: {
      state: async () => JSON.parse(JSON.stringify(lock)),
      unlockStatus: async () => ({ enabled: true, durationMinutes: 15 }),
      onState: () => {},
      attemptUnlock: async (pw) => (pw === '2468' ? { ok: true } : { ok: false, error: '密码不正确，请重试' }),
      verifyPassword: async (pw) => (pw === '2468' ? { ok: true } : { ok: false, error: '密码不正确' }),
      requestUnlock: async (reason) => ({ ok: true, message: reason ? `已通知老师：${reason}` : '已通知老师，请稍候' }),
      onRequestDecision: () => {},
    },
    messages: {
      list: async () => (data.empty ? [] : JSON.parse(JSON.stringify(data.messages))),
      onIncoming: (cb) => { messageListener = cb; }, dismiss: async () => {},
    },
    toasts: {
      list: async () => (data.empty ? [] : JSON.parse(JSON.stringify(data.toasts))),
      dismiss: async () => ({ ok: true, removed: true }),
      onUpdated: () => {},
    },
    media: {
      list: async () => JSON.parse(JSON.stringify(mediaState)),
      command: async (command) => {
        data.lastMediaCommand = command;
        return { ok: true, id: command && command.id, action: command && command.action };
      },
      onUpdated: (cb) => { mediaListener = cb; },
    },
    audio: {
      get: async () => ({ ...audioState }),
      setVolume: async (value) => {
        audioState.volume = Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
        if (audioState.volume > 0) audioState.muted = false;
        if (audioListener) audioListener({ ...audioState });
        return { ok: true };
      },
      setMute: async (muted) => {
        audioState.muted = Boolean(muted);
        if (audioListener) audioListener({ ...audioState });
        return { ok: true };
      },
      onUpdated: (cb) => { audioListener = cb; },
    },
    weather: {
      get: async () => JSON.parse(JSON.stringify(weatherState)),
      search: async (query) => {
        const name = String(query || '株洲');
        return {
          ok: true,
          results: [
            { name, latitude: 28.2282, longitude: 112.9388, admin1: '湖南', country: '中国' },
            { name: name + '县', latitude: 28.2468, longitude: 113.08, admin1: '湖南', country: '中国' },
          ],
        };
      },
      onUpdated: (cb) => { weatherListener = cb; },
    },
    config: { onUpdated: () => {} },
    connection: {
      onState: () => {},
      reconnect: async () => ({ ok: true }),
      setServer: async (url) => ({ ok: true, serverUrl: String(url || ''), credentialsReset: false, bootstrapUpdated: null }),
    },
    security: {
      confirmExit: async (pw) => (pw === '2468' ? { ok: true } : { ok: false, error: '密码不正确' }),
      cancelExit: async () => ({ ok: true }),
    },
    window: { setCursorEvents: () => {}, closeSettings: () => {}, closeConfirm: () => {}, onPowerAction: () => {} },
    settings: { request: () => {} },
    network: { status: async () => ({ kind: data.networkKind || 'wifi', internet: true, signal: data.networkSignal || 3 }) },
    wallpaper: { pickLocal: async () => '', monetSeed: async () => ({ seed: data.monetSeed || '#2f66e0' }) },
    system: { startApps: async () => [], launchApp: async () => ({}), shutdown: async () => {}, restart: async () => {} },
    autostart: { set: async () => {} },
    messageData: { onData: (cb) => { messageListener = cb; } },
    _emitMessage: (m) => { if (messageListener) messageListener(m); },
  };
  window.ILock = api;
}

function pageData(extra = {}) {
  return {
    prefs, lockState, messages, toasts, locked: true, empty: false,
    weatherState: weatherFixture, audioState: { available: true, volume: 18, muted: false }, ...extra,
  };
}

async function renderStatic(browser, { file, name, width, height, dark = true, data, after, hasTouch = false }) {
  const context = await browser.newContext({ viewport: { width, height }, colorScheme: dark ? 'dark' : 'light', deviceScaleFactor: 1, hasTouch });
  const page = await context.newPage();
  page.on('pageerror', (err) => console.error(`[${name}] pageerror:`, err.message));
  page.on('console', (msg) => { if (msg.type() === 'error') console.error(`[${name}] console:`, msg.text()); });
  if (data) await page.addInitScript(bridgeInit, data);
  await page.goto(pathToFileURL(resolve(root, file)).href);
  await page.waitForTimeout(700);
  if (after) await after(page);
  await page.screenshot({ path: resolve(shots, `${name}.png`) });
  await context.close();
  console.log('wrote', name);
}

async function admin(browser) {
  if (!want('admin')) return;
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark', deviceScaleFactor: 1 });
  // Keep the ordinary admin screenshots unobstructed; the welcome flow is
  // opened explicitly through the profile menu further below.
  await context.addInitScript(() => {
    try { localStorage.setItem("ilock.welcomeDone", "1"); } catch (e) {}
  });
  const page = await context.newPage();
  page.on('pageerror', (err) => console.error('[admin] pageerror:', err.message));
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForTimeout(400);
  await page.screenshot({ path: resolve(shots, 'admin-login.png') });
  console.log('wrote admin-login');

  let creds;
  if (process.env.ILOCK_ADMIN_USER && process.env.ILOCK_ADMIN_PASSWORD) {
    creds = { username: process.env.ILOCK_ADMIN_USER, password: process.env.ILOCK_ADMIN_PASSWORD };
  } else {
    creds = Object.fromEntries(readFileSync(resolve(root, 'server', 'data', 'initial_admin.txt'), 'utf8')
      .trim().split(/\r?\n/).map((line) => line.split('=')));
  }
  await page.locator('#login-username input').fill(creds.username);
  await page.locator('#login-password input').fill(creds.password);
  await page.locator('#login-submit').click();
  await page.waitForSelector('#app:not(.hidden)', { timeout: 15000 });
  await page.waitForTimeout(700);
  await page.screenshot({ path: resolve(shots, 'admin-dashboard.png') });
  console.log('wrote admin-dashboard');
  await page.locator('#btn-theme').click();
  await page.waitForTimeout(300);
  await page.screenshot({ path: resolve(shots, 'admin-dashboard-light.png') });
  console.log('wrote admin-dashboard-light');
  await page.locator('#btn-theme').click();
  await page.waitForTimeout(200);

  const firstCard = page.locator('.device-card').first();
  if (await firstCard.count()) {
    await firstCard.click();
    await page.waitForTimeout(500);
    await page.screenshot({ path: resolve(shots, 'admin-device.png') });
    console.log('wrote admin-device');
  }

  for (const [view, name] of [['schedules', 'admin-schedules'], ['blocklist', 'admin-blocklist'], ['messages', 'admin-messages'], ['events', 'admin-events']]) {
    await page.locator(`#tabs .tab[data-view="${view}"]`).click();
    await page.waitForTimeout(500);
    await page.screenshot({ path: resolve(shots, `${name}.png`) });
    console.log('wrote', name);
    if (view === 'schedules') {
      await page.getByRole('button', { name: '新建计划' }).click();
      await page.waitForTimeout(400);
      await page.screenshot({ path: resolve(shots, 'admin-schedule-modal.png') });
      console.log('wrote admin-schedule-modal');
      await page.locator('m3e-time-picker').first().locator('md-outlined-text-field').click();
      await page.waitForTimeout(500);
      await page.screenshot({ path: resolve(shots, 'admin-time-picker.png') });
      console.log('wrote admin-time-picker');
      await page.keyboard.press('Escape');
      await page.waitForTimeout(250);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(250);
    }
  }
  await page.locator('#btn-settings').click();
  await page.waitForTimeout(500);
  await page.screenshot({ path: resolve(shots, 'admin-settings-modal.png') });
  console.log('wrote admin-settings-modal');
  await page.locator('.settings-tab', { hasText: '用户数据' }).click();
  await page.waitForTimeout(300);
  await page.screenshot({ path: resolve(shots, 'admin-settings-config.png') });
  console.log('wrote admin-settings-config');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(350);

  await page.locator('#btn-profile').click();
  await page.waitForTimeout(250);
  await page.locator('#menu-about').click();
  await page.waitForTimeout(450);
  await page.screenshot({ path: resolve(shots, 'admin-about.png') });
  console.log('wrote admin-about');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  await page.locator('#btn-theme').click();
  await page.waitForTimeout(250);
  await page.locator('#btn-profile').click();
  await page.waitForTimeout(250);
  await page.locator('#menu-about').click();
  await page.waitForTimeout(450);
  await page.screenshot({ path: resolve(shots, 'admin-about-light.png') });
  console.log('wrote admin-about-light');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  await page.locator('#btn-theme').click();
  await page.waitForTimeout(250);

  await page.locator('#btn-profile').click();
  await page.waitForTimeout(250);
  await page.locator('#menu-welcome').click();
  await page.waitForTimeout(850);
  await page.screenshot({ path: resolve(shots, 'admin-welcome.png') });
  console.log('wrote admin-welcome');
  for (const [index, name] of [[1, 'admin-welcome-import'], [2, 'admin-welcome-install'],
    [3, 'admin-welcome-password'], [4, 'admin-welcome-schedule'], [5, 'admin-welcome-daily'],
    [6, 'admin-welcome-finish']]) {
    await page.locator('#welcome-root .welcome-fab').click();
    await page.waitForTimeout(1000);
    await page.screenshot({ path: resolve(shots, `${name}.png`) });
    console.log('wrote', name);
  }
  await context.close();
}

const browser = await chromium.launch({ executablePath: EDGE, headless: true });
try {
  await admin(browser);
  if (want('lock')) {
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-screen', width: 1920, height: 1080, data: pageData(),
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-screen-empty', width: 1920, height: 1080,
      data: pageData({ empty: true }),
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-bouncer', width: 1920, height: 1080, data: pageData(),
      after: async (page) => {
        await page.locator('#btn-show-unlock').click();
        await page.waitForTimeout(360);
        await page.locator('.pin-key[data-digit="2"]').click();
        await page.locator('.pin-key[data-digit="4"]').click();
        await page.locator('#unlock-submit').click();
        await page.waitForTimeout(350);
      },
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-pin-entry', width: 1920, height: 1080, data: pageData(),
      after: async (page) => {
        await page.locator('#btn-show-unlock').click();
        await page.waitForTimeout(360);
        for (const digit of ['1', '2', '3']) {
          await page.locator(`.pin-key[data-digit="${digit}"]`).click();
          await page.waitForTimeout(380);
        }
        await page.waitForTimeout(300);
      },
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-pin-morph', width: 1920, height: 1080, data: pageData(),
      after: async (page) => {
        await page.locator('#btn-show-unlock').click();
        await page.waitForTimeout(360);
        await page.locator('.pin-key[data-digit="8"]').click();
        await page.waitForTimeout(150);
      },
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-secure-keyboard', width: 1920, height: 1080, data: pageData(),
      after: async (page) => {
        await page.locator('#btn-show-unlock').click();
        await page.waitForTimeout(360);
        await page.locator('#secure-keyboard-toggle').click();
        await page.waitForTimeout(420);
      },
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-request', width: 1920, height: 1080, data: pageData(),
      after: async (page) => {
        await page.locator('#btn-show-unlock').click();
        await page.waitForTimeout(360);
        await page.locator('#btn-request-unlock').click();
        await page.waitForTimeout(350);
        await page.locator('#request-reason-chips md-filter-chip[data-reason="对下答案"]').click();
        await page.waitForTimeout(250);
      },
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-request-keyboard', width: 1920, height: 1080, data: pageData(),
      after: async (page) => {
        await page.locator('#btn-show-unlock').click();
        await page.waitForTimeout(360);
        await page.locator('#btn-request-unlock').click();
        await page.waitForTimeout(350);
        await page.locator('#request-reason-input').click();
        await page.waitForTimeout(520);
        for (const ch of 'nihao') await page.locator(`#ilock-osk .osk-key[data-char="${ch}"]`).click();
        await page.waitForSelector('#ilock-osk .osk-candidate', { timeout: 8000 });
        await page.waitForTimeout(120);
      },
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-request-keyboard-light', width: 1920, height: 1080, dark: false,
      data: pageData({ prefs: { ...prefs, wallpaper: 'preset:card_1506_normal', theme: 'light', wallpaperDim: 0.1 } }),
      after: async (page) => {
        await page.locator('#btn-show-unlock').click();
        await page.waitForTimeout(360);
        await page.locator('#btn-request-unlock').click();
        await page.waitForTimeout(350);
        await page.locator('#request-reason-input').click();
        await page.waitForTimeout(520);
        for (const ch of 'nihao') await page.locator(`#ilock-osk .osk-key[data-char="${ch}"]`).click();
        await page.waitForSelector('#ilock-osk .osk-candidate', { timeout: 8000 });
        await page.waitForTimeout(120);
      },
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-touch-request-keyboard', width: 1920, height: 1080, data: pageData(), hasTouch: true,
      after: async (page) => {
        await page.locator('#btn-show-unlock').tap();
        await page.waitForTimeout(400);
        await page.locator('#btn-request-unlock').tap();
        await page.waitForTimeout(420);
        // Real taps hold the finger down for ~100 ms. Dispatch with a delay so
        // layout shifts caused by opening the keyboard happen mid-gesture,
        // exactly like on a touchscreen.
        const touchHold = async (selector, holdMs = 140) => {
          const box = await page.locator(selector).boundingBox();
          if (!box) throw new Error('no box for ' + selector);
          const cdp = await page.context().newCDPSession(page);
          const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
          await page.waitForTimeout(holdMs);
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          await cdp.detach();
        };
        await touchHold('#request-reason-input');
        await page.waitForTimeout(600);
        const state = await page.evaluate(() => {
          const dialog = document.getElementById('request-reason-dialog');
          const osk = document.getElementById('ilock-osk');
          const field = document.getElementById('request-reason-input');
          const inner = field && field.shadowRoot && field.shadowRoot.querySelector('textarea, input');
          return {
            dialogOpen: dialog.classList.contains('open') && !dialog.classList.contains('hidden'),
            oskOpen: Boolean(osk && osk.classList.contains('open')),
            focused: Boolean(inner && inner === field.shadowRoot.activeElement),
          };
        });
        if (!state.dialogOpen || !state.oskOpen || !state.focused) {
          throw new Error('touch tap on reason input closed the dialog or keyboard: ' + JSON.stringify(state));
        }
        // A second tap in the text field must not dismiss it either.
        await touchHold('#request-reason-input');
        await page.waitForTimeout(300);
        const again = await page.evaluate(() => ({
          dialogOpen: document.getElementById('request-reason-dialog').classList.contains('open'),
          oskOpen: document.getElementById('ilock-osk').classList.contains('open'),
        }));
        if (!again.dialogOpen || !again.oskOpen) {
          throw new Error('second touch tap closed the dialog or keyboard: ' + JSON.stringify(again));
        }
        // Tapping a reason chip while the keyboard is open must fill the field
        // and keep everything open.
        await touchHold('#request-reason-chips md-filter-chip >> nth=0');
        await page.waitForTimeout(300);
        const chipState = await page.evaluate(() => {
          const field = document.getElementById('request-reason-input');
          const inner = field && field.shadowRoot && field.shadowRoot.querySelector('textarea, input');
          return {
            dialogOpen: document.getElementById('request-reason-dialog').classList.contains('open'),
            oskOpen: document.getElementById('ilock-osk').classList.contains('open'),
            focused: Boolean(inner && field.shadowRoot.activeElement === inner),
            value: inner ? inner.value : null,
          };
        });
        if (!chipState.dialogOpen || !chipState.oskOpen || !chipState.focused || chipState.value !== '对下答案') {
          throw new Error('touch tap on reason chip broke dialog/keyboard: ' + JSON.stringify(chipState));
        }
      },
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-osk-langs', width: 1920, height: 1080, data: pageData(),
      after: async (page) => {
        await page.locator('#btn-show-unlock').click();
        await page.waitForTimeout(360);
        await page.locator('#btn-request-unlock').click();
        await page.waitForTimeout(350);
        await page.locator('#request-reason-input').click();
        await page.waitForTimeout(520);

        const labels = () => page.evaluate(() => {
          const osk = document.getElementById('ilock-osk');
          const space = osk.querySelector('.osk-space .osk-label');
          const comma = osk.querySelector('.osk-key[data-char=","] .osk-label');
          const period = osk.querySelector('.osk-key[data-char="."] .osk-label');
          return {
            space: space ? space.textContent : null,
            comma: comma ? comma.textContent : null,
            period: period ? period.textContent : null,
          };
        });
        const keyValue = () => page.evaluate(() => {
          const field = document.getElementById('request-reason-input');
          const inner = field && field.shadowRoot && field.shadowRoot.querySelector('textarea, input');
          return inner ? inner.value : '';
        });

        const zh = await labels();
        if (zh.space !== '简体中文' || zh.comma !== '，' || zh.period !== '。') {
          throw new Error('Chinese keyboard labels are wrong: ' + JSON.stringify(zh));
        }
        for (const ch of 'xian') await page.locator(`#ilock-osk .osk-key[data-char="${ch}"]`).click();
        await page.waitForSelector('#ilock-osk .osk-candidate', { timeout: 8000 });
        await page.waitForTimeout(160);
        const strip = await page.evaluate(() => {
          const main = document.querySelector('#ilock-osk .osk-strip-main');
          const items = [...main.querySelectorAll('.osk-candidate')];
          return {
            count: items.length,
            overflow: main.scrollWidth - main.clientWidth,
            words: items.map((node) => node.dataset.word),
          };
        });
        if (strip.count < 6) throw new Error('candidate strip only shows ' + strip.count + ' candidates');
        if (strip.overflow > 1) throw new Error('candidate strip overflows by ' + strip.overflow + 'px');
        await page.locator('#ilock-osk .osk-candidate').first().click();
        await page.waitForTimeout(120);

        await page.locator('#ilock-osk .osk-lang-key').click();
        await page.waitForTimeout(150);
        const en = await labels();
        if (en.space !== 'English' || en.comma !== ',' || en.period !== '.') {
          throw new Error('English keyboard labels are wrong: ' + JSON.stringify(en));
        }

        await page.locator('#ilock-osk .osk-lang-key').click();
        await page.waitForTimeout(150);
        const ja = await labels();
        if (ja.space !== '日本語' || ja.comma !== '、' || ja.period !== '。') {
          throw new Error('Japanese keyboard labels are wrong: ' + JSON.stringify(ja));
        }
        for (const ch of 'kohi') await page.locator(`#ilock-osk .osk-key[data-char="${ch}"]`).click();
        // The hyphen key lives on the symbols layer and is the chōonpu in kana mode.
        await page.locator('#ilock-osk .osk-key[data-key="layer"]').filter({ hasText: '?123' }).click();
        await page.locator('#ilock-osk .osk-key[data-char="-"]').click();
        await page.locator('#ilock-osk .osk-key[data-key="layer"]').filter({ hasText: 'ABC' }).click();
        await page.waitForSelector('#ilock-osk .osk-candidate', { timeout: 4000 });
        const kanaWords = await page.locator('#ilock-osk .osk-candidate').allTextContents();
        if (kanaWords[0] !== 'こひー' || kanaWords[1] !== 'コヒー') {
          throw new Error('kana candidates are wrong: ' + JSON.stringify(kanaWords));
        }
        await page.locator('#ilock-osk .osk-candidate').nth(1).click();
        await page.waitForTimeout(120);
        // x/l small kana: xa -> ぁ, ltsu -> ッ (katakana candidate)
        for (const ch of 'xa') await page.locator(`#ilock-osk .osk-key[data-char="${ch}"]`).click();
        await page.locator('#ilock-osk .osk-candidate').first().click();
        for (const ch of 'ltsu') await page.locator(`#ilock-osk .osk-key[data-char="${ch}"]`).click();
        await page.locator('#ilock-osk .osk-candidate').nth(1).click();
        await page.waitForTimeout(120);
        const value = await keyValue();
        if (value !== '先コヒーぁッ') throw new Error('kana input produced: ' + JSON.stringify(value));
      },
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-1366', width: 1366, height: 768, data: pageData(),
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-narrow', width: 900, height: 1000, data: pageData(),
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-media', width: 1920, height: 1080,
      data: pageData({ mediaState: mediaFixture }),
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-media-only', width: 1920, height: 1080,
      data: pageData({ empty: true, mediaState: mediaFixture }),
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-media-closed', width: 1920, height: 1080,
      data: pageData({ empty: true, mediaState: mediaFixture }),
      after: async (page) => {
        for (let i = 0; i < 3; i++) {
          await page.locator('.media-close').first().click();
          await page.waitForTimeout(160);
        }
        await page.waitForTimeout(700);
      },
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-media-second', width: 1920, height: 1080,
      data: pageData({ mediaState: mediaFixture }),
      after: async (page) => {
        await page.locator('.media-page').nth(1).click();
        await page.waitForTimeout(1000);
      },
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-media-1366', width: 1366, height: 768,
      data: pageData({ mediaState: mediaFixture }),
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-media-notimeline', width: 1920, height: 1080,
      data: pageData({ mediaState: mediaFixture }),
      after: async (page) => {
        await page.locator('.media-page').nth(2).click();
        await page.waitForTimeout(1000);
      },
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-media-narrow', width: 900, height: 1000,
      data: pageData({ mediaState: mediaFixture }),
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-media-light', width: 1920, height: 1080, dark: false,
      data: pageData({
        mediaState: mediaFixture,
        prefs: { ...prefs, wallpaper: 'preset:card_1506_normal', theme: 'light', wallpaperDim: 0.1 },
      }),
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-volume-media', width: 1920, height: 1080,
      data: pageData({ mediaState: mediaFixture }),
      after: async (page) => {
        await page.locator('.media-output').first().click();
        await page.waitForTimeout(700);
        const state = await page.evaluate(() => {
          const layer = document.getElementById('volume-layer');
          const card = document.getElementById('volume-card');
          const source = document.querySelector('.media-output');
          const scheme = window.ILockMonet.schemeFromSeed('#1f6370', true);
          return {
            open: window.ILockVolumePanel.isOpen(),
            title: document.getElementById('volume-title').textContent,
            opacity: Number(getComputedStyle(document.getElementById('volume-content')).opacity),
            transform: getComputedStyle(card).transform,
            animating: layer.classList.contains('animating'),
            morphing: layer.classList.contains('morphing'),
            ghost: Boolean(document.querySelector('.volume-source-ghost')),
            sourceHidden: source.classList.contains('volume-source-hidden'),
            expanded: source.getAttribute('aria-expanded'),
            dialogBg: layer.style.getPropertyValue('--vol-dialog-bg').trim().toLowerCase(),
            smtcBg: scheme.colors.surface.toLowerCase(),
          };
        });
        if (!state.open || state.title !== '分かっちゃいないね (feat. 花隈千冬)' ||
            Math.abs(state.opacity - 1) > 0.01 || state.transform !== 'none' || state.animating ||
            state.morphing || state.ghost || !state.sourceHidden || state.expanded !== 'true') {
          throw new Error('volume card did not open from the media output chip: ' + JSON.stringify(state));
        }
        if (state.dialogBg !== state.smtcBg) {
          throw new Error('volume card palette did not follow the SMTC artwork: ' + JSON.stringify(state));
        }
      },
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-volume-opening', width: 1920, height: 1080,
      data: pageData({ mediaState: mediaFixture }),
      after: async (page) => {
        await page.locator('.media-output').first().click();
        await page.waitForTimeout(180);
        const state = await page.evaluate(() => {
          const layer = document.getElementById('volume-layer');
          const card = document.getElementById('volume-card');
          const source = document.querySelector('.media-output');
          const ghost = document.querySelector('.volume-source-ghost');
          return {
            animating: layer.classList.contains('animating'),
            morphing: layer.classList.contains('morphing'),
            ghost: Boolean(ghost && ghost.querySelector('.media-output')),
            ghostOpacity: ghost ? Number(getComputedStyle(ghost).opacity) : 1,
            transform: getComputedStyle(card).transform,
            opacity: Number(getComputedStyle(document.getElementById('volume-content')).opacity),
            sourceHidden: source.classList.contains('volume-source-hidden'),
          };
        });
        if (!state.animating || !state.morphing || !state.ghost || !state.sourceHidden ||
            state.transform === 'none' || Math.abs(state.opacity - 1) > 0.01 ||
            !(state.ghostOpacity > 0 && state.ghostOpacity < 1)) {
          throw new Error('volume card is not morphing as one whole card: ' + JSON.stringify(state));
        }
      },
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-volume-opening-early', width: 1920, height: 1080,
      data: pageData({ mediaState: mediaFixture }),
      after: async (page) => {
        await page.locator('.media-output').first().click();
        await page.waitForTimeout(80);
      },
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-volume-dragged', width: 1920, height: 1080,
      data: pageData({ mediaState: mediaFixture }),
      after: async (page) => {
        await page.locator('.media-output').first().click();
        await page.waitForTimeout(700);
        const slider = page.locator('#volume-slider');
        const box = await slider.boundingBox();
        if (!box) throw new Error('volume slider has no bounding box');
        await page.mouse.move(box.x + box.width * 0.3, box.y + box.height / 2);
        await page.mouse.down();
        await page.mouse.move(box.x + box.width * 0.6, box.y + box.height / 2, { steps: 8 });
        await page.waitForTimeout(150);
        const during = await page.evaluate(() => ({
          valueOpacity: Number(getComputedStyle(document.getElementById('volume-value')).opacity),
          glyphOpacity: Number(getComputedStyle(document.getElementById('volume-device-glyph')).opacity),
          valueText: document.getElementById('volume-value').textContent,
          glyph: Boolean(document.querySelector('#volume-device-glyph svg')),
        }));
        if (!(during.valueOpacity > 0.5) || during.glyphOpacity > 0.5 ||
            !/^\d+%$/.test(during.valueText) || !during.glyph) {
          throw new Error('volume percentage / glyph feedback is hidden while dragging: ' + JSON.stringify(during));
        }
        await page.mouse.up();
        await page.waitForTimeout(250);
        const value = Number(await slider.getAttribute('aria-valuenow'));
        if (value < 55 || value > 65) throw new Error('volume drag did not follow the pointer: ' + value);
        const iconTitle = await page.locator('#btn-volume').getAttribute('title');
        if (!/^音量 \d+%$/.test(iconTitle || '')) throw new Error('status volume icon did not follow the slider: ' + iconTitle);
        const after = await page.evaluate(() => ({
          valueOpacity: Number(getComputedStyle(document.getElementById('volume-value')).opacity),
          glyphOpacity: Number(getComputedStyle(document.getElementById('volume-device-glyph')).opacity),
          glyph: Boolean(document.querySelector('#volume-device-glyph svg')),
        }));
        if (after.valueOpacity > 0.01 || after.glyphOpacity < 0.99 || !after.glyph) {
          throw new Error('volume glyph did not return after dragging: ' + JSON.stringify(after));
        }
      },
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-volume-closing-mid', width: 1920, height: 1080,
      data: pageData({ mediaState: mediaFixture }),
      after: async (page) => {
        await page.locator('.media-output').first().click();
        await page.waitForTimeout(700);
        await page.keyboard.press('Escape');
        await page.waitForTimeout(250);
        const mid = await page.evaluate(() => {
          const layer = document.getElementById('volume-layer');
          const card = document.getElementById('volume-card');
          const ghost = document.querySelector('.volume-source-ghost');
          return {
            closing: layer.classList.contains('closing'),
            animating: layer.classList.contains('animating'),
            transform: getComputedStyle(card).transform,
            ghost: Boolean(ghost),
            ghostOpacity: ghost ? Number(getComputedStyle(ghost).opacity) : -1,
          };
        });
        if (!mid.closing || !mid.animating || !mid.ghost || mid.transform === 'none' ||
            !(mid.ghostOpacity > 0 && mid.ghostOpacity < 1)) {
          throw new Error('close animation is not cross-dissolving at mid-flight: ' + JSON.stringify(mid));
        }
        await page.waitForTimeout(350);
      },
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-volume-closing-late', width: 1920, height: 1080,
      data: pageData({ mediaState: mediaFixture }),
      after: async (page) => {
        await page.locator('.media-output').first().click();
        await page.waitForTimeout(700);
        await page.keyboard.press('Escape');
        await page.waitForTimeout(450);
      },
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-volume-closed', width: 1920, height: 1080,
      data: pageData({ mediaState: mediaFixture }),
      after: async (page) => {
        await page.locator('.media-output').first().click();
        await page.waitForTimeout(700);
        await page.keyboard.press('Escape');
        await page.waitForTimeout(700);
        let state = await page.evaluate(() => {
          const source = document.querySelector('.media-output');
          return {
            open: window.ILockVolumePanel.isOpen(),
            hidden: document.getElementById('volume-layer').classList.contains('hidden'),
            expanded: source.getAttribute('aria-expanded'),
            focused: document.activeElement === source,
            sourceVisible: !source.classList.contains('volume-source-hidden'),
            ghost: Boolean(document.querySelector('.volume-source-ghost')),
          };
        });
        if (state.open || !state.hidden || state.expanded !== 'false' || !state.focused ||
            !state.sourceVisible || state.ghost) {
          throw new Error('volume card did not close back to the media chip: ' + JSON.stringify(state));
        }
        await page.locator('#btn-volume').click();
        await page.waitForTimeout(700);
        await page.locator('#volume-done').click();
        await page.waitForTimeout(700);
        state = await page.evaluate(() => ({
          open: window.ILockVolumePanel.isOpen(),
          hidden: document.getElementById('volume-layer').classList.contains('hidden'),
          expanded: document.getElementById('btn-volume').getAttribute('aria-expanded'),
          sourceVisible: !document.getElementById('btn-volume').classList.contains('volume-source-hidden'),
        }));
        if (state.open || !state.hidden || state.expanded !== 'false' || !state.sourceVisible) {
          throw new Error('volume card did not close from its Done pill: ' + JSON.stringify(state));
        }
      },
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-volume-media-light', width: 1920, height: 1080, dark: false,
      data: pageData({
        mediaState: mediaFixture,
        prefs: { ...prefs, wallpaper: 'preset:card_1506_normal', theme: 'light', wallpaperDim: 0.1 },
      }),
      after: async (page) => {
        await page.locator('.media-output').first().click();
        await page.waitForTimeout(700);
      },
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-volume-icon', width: 1920, height: 1080,
      data: pageData(),
      after: async (page) => {
        await page.locator('#btn-volume').click();
        await page.waitForTimeout(700);
        const state = await page.evaluate(() => ({
          open: window.ILockVolumePanel.isOpen(),
          title: document.getElementById('volume-title').textContent,
          expanded: document.getElementById('btn-volume').getAttribute('aria-expanded'),
          now: document.getElementById('volume-slider').getAttribute('aria-valuenow'),
        }));
        if (!state.open || state.title !== '媒体' || state.expanded !== 'true' || state.now !== '18') {
          throw new Error('volume card did not open from the status icon: ' + JSON.stringify(state));
        }
      },
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-status-bottom', width: 1920, height: 1080,
      data: pageData({ prefs: { ...prefs, statusPosition: 'bottom' } }),
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-status-bottom-1366', width: 1366, height: 768,
      data: pageData({ prefs: { ...prefs, statusPosition: 'bottom' } }),
    });
  }
  if (want('lock-light')) {
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-screen-light', width: 1920, height: 1080, dark: false,
      data: pageData({ prefs: { ...prefs, wallpaper: 'preset:card_1506_normal', theme: 'light', wallpaperDim: 0.1 } }),
    });
  }
  if (want('settings')) {
    await renderStatic(browser, {
      file: 'client/src/renderer/settings.html', name: 'settings', width: 1000, height: 760, data: pageData(),
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/settings.html', name: 'settings-light', width: 1000, height: 760, dark: false,
      data: pageData({ prefs: { ...prefs, wallpaper: 'preset:card_1506_normal', theme: 'light', wallpaperDim: 0.1 } }),
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/settings.html', name: 'settings-widgets', width: 1000, height: 760, data: pageData(),
      after: async (page) => { await page.locator('.st-tab[data-panel="widgets"]').click(); await page.waitForTimeout(300); },
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/settings.html', name: 'settings-keyboard', width: 1000, height: 760, data: pageData(),
      after: async (page) => {
        await page.locator('.st-tab[data-panel="widgets"]').click();
        await page.waitForTimeout(250);
        await page.locator('#weather-query input').fill('');
        await page.locator('#weather-query').click();
        await page.waitForTimeout(520);
        for (const ch of 'zhongguo') await page.locator(`#ilock-osk .osk-key[data-char="${ch}"]`).click();
        await page.waitForSelector('#ilock-osk .osk-candidate', { timeout: 8000 });
        await page.waitForTimeout(120);
      },
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/settings.html', name: 'settings-touch-keyboard', width: 1000, height: 760, data: pageData(), hasTouch: true,
      after: async (page) => {
        const tapHold = async (locator, holdMs = 140) => {
          const box = await locator.boundingBox();
          if (!box) throw new Error('no box for touch target');
          const cdp = await page.context().newCDPSession(page);
          const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
          await page.waitForTimeout(holdMs);
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          await cdp.detach();
        };
        await page.locator('.st-tab[data-panel="widgets"]').tap();
        await page.waitForTimeout(300);
        const field = page.locator('#weather-query');
        await tapHold(field);
        await page.waitForTimeout(600);
        const readState = () => page.evaluate(() => {
          const field = document.getElementById('weather-query');
          const inner = field && field.shadowRoot && field.shadowRoot.querySelector('input, textarea');
          const osk = document.getElementById('ilock-osk');
          return {
            oskOpen: Boolean(osk && osk.classList.contains('open')),
            focused: Boolean(inner && field.shadowRoot.activeElement === inner),
            activePanel: document.querySelector('.st-tab.active')?.dataset.panel || null,
          };
        });
        const first = await readState();
        if (!first.oskOpen || !first.focused || first.activePanel !== 'widgets') {
          throw new Error('touch tap on settings field did not keep keyboard: ' + JSON.stringify(first));
        }
        await tapHold(field);
        await page.waitForTimeout(300);
        const second = await readState();
        if (!second.oskOpen || !second.focused || second.activePanel !== 'widgets') {
          throw new Error('second touch tap closed settings keyboard: ' + JSON.stringify(second));
        }
        // Switching to another field while the keyboard is open must keep the
        // keyboard up and move focus without a layout shift mid-gesture.
        await page.evaluate(() => document.getElementById('custom-text').scrollIntoView({ block: 'center' }));
        await page.waitForTimeout(150);
        await tapHold(page.locator('#custom-text'));
        await page.waitForTimeout(300);
        const switched = await page.evaluate(() => {
          const field = document.getElementById('custom-text');
          const inner = field && field.shadowRoot && field.shadowRoot.querySelector('input, textarea');
          const osk = document.getElementById('ilock-osk');
          return {
            oskOpen: Boolean(osk && osk.classList.contains('open')),
            focused: Boolean(inner && field.shadowRoot.activeElement === inner),
            activePanel: document.querySelector('.st-tab.active')?.dataset.panel || null,
          };
        });
        if (!switched.oskOpen || !switched.focused || switched.activePanel !== 'widgets') {
          throw new Error('touch switch to another field closed settings keyboard: ' + JSON.stringify(switched));
        }
      },
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/settings.html', name: 'settings-weather-applied', width: 1000, height: 760, data: pageData(),
      after: async (page) => {
        await page.locator('.st-tab[data-panel="widgets"]').click();
        await page.waitForTimeout(200);
        await page.locator('#weather-query input').fill('长沙');
        await page.locator('#weather-search').click();
        await page.waitForTimeout(350);
        const options = await page.locator('#weather-results .weather-result').allTextContents();
        if (options.length !== 2 || !options[0].includes('长沙') || !options[1].includes('长沙县')) {
          throw new Error('city search did not return the candidate list: ' + JSON.stringify(options));
        }
        await page.locator('#weather-results .weather-result').nth(1).click();
        await page.waitForTimeout(350);
        const saved = await page.evaluate(() => window.ILock.prefs.get());
        if (saved.weatherCity !== '长沙县') throw new Error('chosen city was not saved: ' + saved.weatherCity);
        const city = await page.locator('#weather-query').evaluate((el) => el.value);
        if (city !== '长沙县') throw new Error('weather field did not keep the chosen city: ' + city);
        const listHidden = await page.locator('#weather-results').evaluate((el) => el.classList.contains('hidden'));
        if (!listHidden) throw new Error('city candidate list should close after choosing one');
      },
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/settings.html', name: 'settings-weather-search', width: 1000, height: 760, data: pageData(),
      after: async (page) => {
        await page.locator('.st-tab[data-panel="widgets"]').click();
        await page.waitForTimeout(200);
        await page.locator('#weather-query input').fill('长沙');
        await page.locator('#weather-search').click();
        await page.waitForTimeout(350);
        const count = await page.locator('#weather-results .weather-result').count();
        if (count !== 2) throw new Error('city candidate list did not render: ' + count);
      },
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/settings.html', name: 'settings-status-bottom', width: 1000, height: 760, data: pageData(),
      after: async (page) => {
        await page.locator('#status-pos-seg md-outlined-segmented-button[data-v="bottom"]').click();
        await page.waitForTimeout(300);
        const saved = await page.evaluate(() => window.ILock.prefs.get());
        if (saved.statusPosition !== 'bottom') throw new Error('status position was not saved: ' + saved.statusPosition);
        const preview = await page.evaluate(() => document.getElementById('pv-top').classList.contains('status-bottom'));
        if (!preview) throw new Error('status position did not move the settings preview');
      },
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/settings.html', name: 'settings-connection-gate', width: 1000, height: 760, data: pageData(),
      after: async (page) => {
        await page.locator('.st-tab[data-panel="connection"]').click();
        await page.waitForTimeout(350);
      },
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/settings.html', name: 'settings-connection', width: 1000, height: 760, data: pageData(),
      after: async (page) => {
        await page.locator('.st-tab[data-panel="connection"]').click();
        await page.waitForTimeout(250);
        await page.locator('#conn-password input').fill('2468');
        await page.locator('#conn-verify').click();
        await page.waitForTimeout(350);
      },
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-forest', width: 1920, height: 1080,
      data: pageData({ prefs: { ...prefs, wallpaper: 'preset:card_164_normal', accent: 'monet' } }),
    });
  }
  if (want('confirm')) {
    await renderStatic(browser, {
      file: 'client/src/renderer/confirm.html', name: 'confirm-exit', width: 440, height: 372, data: pageData(),
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/confirm.html', name: 'confirm-exit-error', width: 440, height: 372, data: pageData(),
      after: async (page) => {
        await page.locator('#password input').fill('0000');
        await page.locator('#confirm').click();
        await page.waitForTimeout(350);
      },
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/confirm.html', name: 'confirm-exit-success', width: 440, height: 372, data: pageData(),
      after: async (page) => {
        await page.locator('#password input').fill('2468');
        await page.locator('#confirm').click();
        await page.waitForTimeout(350);
      },
    });
  }
  if (want('message')) {
    await renderStatic(browser, {
      file: 'client/src/renderer/message.html', name: 'message', width: 460, height: 180,
      data: pageData(),
      after: async (page) => {
        await page.evaluate(() => window.ILock._emitMessage({ title: '课间休息结束', body: '课间休息即将结束，请同学们回到座位，准备上课。', level: 'important' }));
        await page.waitForTimeout(300);
      },
    });
  }
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  await browser.close();
}
