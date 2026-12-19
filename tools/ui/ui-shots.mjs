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
  widgets: { clock: true, date: true, notice: true, lockInfo: true, nextChange: true, messages: true, notifications: true },
};
const lockState = {
  locked: true, source: 'schedule', scheduleName: '晚自习', scheduleActive: true,
  scheduleEnd: iso(now + 46 * 60 * 1000 + 55 * 1000), licenseNotice: '上课时间，请专注课堂',
  schoolName: '高二（3）班', nextChangeAt: iso(now + 46 * 60 * 1000 + 55 * 1000), nextLocked: false,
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

/** Runs inside the browser before any page script. Must stay self-contained. */
function bridgeInit(data) {
  const lock = data.locked ? data.lockState : { locked: false, source: 'none', schoolName: data.lockState.schoolName, licenseNotice: data.lockState.licenseNotice };
  let messageListener = null;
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
      requestUnlock: async (reason) => ({ ok: true, message: reason ? `已通知老师：${reason}` : '已通知老师，请稍候' }),
      onRequestDecision: () => {},
    },
    messages: {
      list: async () => (data.empty ? [] : JSON.parse(JSON.stringify(data.messages))),
      onIncoming: (cb) => { messageListener = cb; }, dismiss: async () => {},
    },
    toasts: { list: async () => (data.empty ? [] : JSON.parse(JSON.stringify(data.toasts))), onUpdated: () => {} },
    config: { onUpdated: () => {} },
    connection: {
      onState: () => {},
      reconnect: async () => ({ ok: true }),
      setServer: async (url, key) => ({ ok: true, serverUrl: String(url || ''), credentialsReset: false, bootstrapUpdated: null }),
    },
    window: { setCursorEvents: () => {}, closeSettings: () => {}, onPowerAction: () => {} },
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
  return { prefs, lockState, messages, toasts, locked: true, empty: false, ...extra };
}

async function renderStatic(browser, { file, name, width, height, dark = true, data, after }) {
  const context = await browser.newContext({ viewport: { width, height }, colorScheme: dark ? 'dark' : 'light', deviceScaleFactor: 1 });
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
      file: 'client/src/renderer/lock.html', name: 'lock-1366', width: 1366, height: 768, data: pageData(),
    });
    await renderStatic(browser, {
      file: 'client/src/renderer/lock.html', name: 'lock-narrow', width: 900, height: 1000, data: pageData(),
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
      file: 'client/src/renderer/lock.html', name: 'lock-forest', width: 1920, height: 1080,
      data: pageData({ prefs: { ...prefs, wallpaper: 'preset:card_164_normal', accent: 'monet' } }),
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
