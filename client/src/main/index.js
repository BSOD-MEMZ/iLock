"use strict";
/**
 * iLock 学生端主进程。
 *
 * Windows 下：
 *   iLockClient.exe --autostart   开机自启（默认行为）
 *   iLockClient.exe --settings    打开学生端设置窗口（锁定时也可用）
 *   iLockClient.exe --test-lock   以测试模式强制进入锁定界面（仅开发使用）
 */
const {
  app, BrowserWindow, ipcMain, screen, globalShortcut, powerSaveBlocker, Notification, dialog, Tray, Menu, nativeImage, shell, net,
} = require("electron");
const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
const { fileURLToPath } = require("url");
const { extractSeedFromBitmap } = require("./vendor/monet-node.cjs");

// Keep the user-data directory stable even when launched from a dev checkout.
app.setPath("userData", path.join(app.getPath("appData"), "iLockClient"));

const { JsonStore } = require("./store");
const { Connection } = require("./connection");
const { ScreenStreamer } = require("./screen");
const { ToastCapture } = require("./toast");
const { WebMonitor, HistoryReader } = require("./webmonitor");
const { MessagePopup } = require("./messagePopup");
const { getNetworkStatus } = require("./network");
const system = require("./system");
const { computeLocalState, nextLockStart } = require("../shared/schedule");
const presets = require("../shared/presets");
const { sanitizeUrl } = require("../shared/util");
const pkg = require("../../package.json");

const IS_DEV = !app.isPackaged;
const APP_VERSION = pkg.version || "0.1.0";
const LOCK_PAGE = path.join(__dirname, "..", "renderer", "lock.html");
const SETTINGS_PAGE = path.join(__dirname, "..", "renderer", "settings.html");

let mainWindow = null;
let settingsWindow = null;
let tray = null;
let store = null;
let prefsStore = null;
let dataDir = null;
let serverUrl = "";
let connection = null;
let screenStreamer = null;
let toastCapture = null;
let webMonitor = null;
let messagePopup = null;
let powerBlockerId = null;
const monetSeedCache = new Map();

let deviceId = "";
let deviceSecret = "";
let enrollmentKey = "";
let serverConfig = { schedules: [], timezone: "Asia/Shanghai", lockNotice: "", schoolName: "iLock 课堂", webMonitor: { enabled: true, patterns: [] } };
let lockState = { locked: false, source: "none" };
let serverState = null; // last lock state received from the server
let lockReasons = { remote: false, local: false };
let forceTestLock = false;
let lastUnlockedUntil = 0;
let messagesHistory = [];
let notificationsHistory = [];
let localSettingsUnlockedAt = 0;
let unlockedPasswordMode = false; // admin disabled student password unlock
let localUnlock = null;
let accidentSyncing = null;

app.commandLine.appendSwitch("disable-features", "HardwareMediaKeyHandling");
app.setAppUserModelId("iLock.Client");

// ------------------------------------------------------------ single instance
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", (event, argv) => {
    // A second launch (Start menu / desktop shortcut) behaves as "open settings".
    openSettingsWindow({ allowWithoutPassword: true });
  });
}

// ------------------------------------------------------------ helpers
function log(...args) {
  try {
    const line = `[${new Date().toISOString()}] ${args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")}`;
    if (dataDir) fs.appendFileSync(path.join(dataDir, "client.log"), line + "\n");
  } catch (e) {}
  console.log(...args);
}

function reportFatal(context, err) {
  const message = err && (err.stack || err.message) ? (err.stack || err.message) : String(err);
  log("FATAL", context, message);
  try {
    if (dataDir) fs.appendFileSync(path.join(dataDir, "fatal.log"), `[${new Date().toISOString()}] ${context}: ${message}\n`);
  } catch (e) {}
}
process.on("uncaughtException", (err) => { reportFatal("uncaughtException", err); });
process.on("unhandledRejection", (err) => { reportFatal("unhandledRejection", err); });

function parseJsonFile(file) {
  try {
    let text = fs.readFileSync(file, "utf8");
    // Windows PowerShell 5.1's `Set-Content -Encoding UTF8` writes a BOM.
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return JSON.parse(text);
  } catch (e) {
    return null;
  }
}

function getBootstrap() {
  // bootstrap.json next to the executable (written by install.ps1)
  const exeDir = app.isPackaged ? path.dirname(app.getPath("exe")) : process.cwd();
  const candidates = [path.join(exeDir, "bootstrap.json"), path.join(path.dirname(process.execPath), "bootstrap.json")];
  // Packaged asar layout: <install>\resources\app.asar -> install dir is two levels up.
  try {
    if (app.getAppPath().endsWith(".asar")) {
      candidates.push(path.join(path.dirname(path.dirname(app.getAppPath())), "bootstrap.json"));
    }
  } catch (e) {}
  for (const c of candidates) {
    const data = parseJsonFile(c);
    if (data && typeof data.serverUrl === "string" && data.serverUrl) return data;
  }
  return null;
}

function todayLocal() {
  const d = new Date();
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function machineFingerprint() {
  return crypto.createHash("sha256").update(`${os.hostname()}|${system.getUsername()}`).digest("hex").slice(0, 32);
}

function getPrefs() { return prefsStore.get(); }

// ------------------------------------------------------------ state persistence
function initStores() {
  dataDir = path.join(app.getPath("userData"));
  fs.mkdirSync(dataDir, { recursive: true });
  store = new JsonStore(path.join(dataDir, "state.json"), {
    serverUrl: "", deviceId: "", deviceSecret: "", enrollmentKey: "",
    prefs: presets.DEFAULT_PREFS, devicePrefs: { alwaysOnTop: null, keepFocus: null, customText: null },
    messages: [], notifications: [], unlockedUntil: 0, lastScheduleCache: null, localUnlock: null,
  });
  prefsStore = new JsonStore(path.join(dataDir, "prefs.json"), {});
  // merge existing state.prefs into prefs.json on first run
  const st = store.get();
  const storedPrefs = st.prefs && typeof st.prefs === "object" ? st.prefs : {};
  const merged = presets.normalizePrefs(Object.assign({}, storedPrefs, prefsStore.get() || {}));
  prefsStore.replace(merged);
  store.set({ prefs: undefined });
  if (!st.unlockedUntil) st.unlockedUntil = 0;
  const savedLocalUnlock = st.localUnlock;
  if (savedLocalUnlock && typeof savedLocalUnlock === "object") {
    const until = savedLocalUnlock.overrideUntil ? Date.parse(savedLocalUnlock.overrideUntil) : NaN;
    if (savedLocalUnlock.overrideUntil && !Number.isFinite(until)) store.set({ localUnlock: null });
    else localUnlock = savedLocalUnlock;
  }
}

function savePrefs(next) {
  const merged = presets.normalizePrefs(next);
  prefsStore.replace(merged);
  return merged;
}

// ------------------------------------------------------------ server state ----
function nowMs() { return Date.now(); }

function computeLockState() {
  const s = serverConfig;
  if (localUnlock && (!localUnlock.overrideUntil || Date.parse(localUnlock.overrideUntil) > Date.now())) {
    return computeLocalState({
      schedules: s.schedules || [],
      override: "unlock",
      overrideUntil: localUnlock.overrideUntil || null,
      nowMs: Date.now(),
      timeZone: s.timezone || "Asia/Shanghai",
    });
  }
  const override = serverState && serverState.override ? serverState.override : null;
  const overrideUntil = serverState && serverState.overrideUntil ? serverState.overrideUntil : null;
  // Prefer server-confirmed state while connected; fall back to local schedule math.
  if (connection && connection.state === "connected" && serverState) {
    const until = overrideUntil ? Date.parse(overrideUntil) : null;
    const expired = until != null && until <= Date.now();
    if (!expired) {
      return {
        locked: Boolean(serverState.locked),
        source: serverState.source || "none",
        scheduleId: serverState.scheduleId || null,
        scheduleName: serverState.scheduleName || null,
        scheduleEnd: serverState.scheduleEnd || null,
        override,
        overrideUntil,
        nextChangeAt: serverState.nextChangeAt || null,
        nextLocked: serverState.nextLocked ?? null,
      };
    }
  }
  const local = computeLocalState({
    schedules: s.schedules || [],
    override, overrideUntil,
    nowMs: Date.now(),
    timeZone: s.timezone || "Asia/Shanghai",
  });
  if (local.override !== "lock" && !(connection && connection.state === "connected")) {
    const localUnlockUntil = store.get().unlockedUntil;
    if (localUnlockUntil && localUnlockUntil > Date.now()) {
      return { locked: false, source: "manual", override: "unlock", overrideUntil: new Date(localUnlockUntil).toISOString(), nextChangeAt: local.nextChangeAt, nextLocked: local.nextLocked };
    }
  }
  return local;
}

function clearLocalUnlock() {
  localUnlock = null;
  if (accidentSyncing) {
    clearTimeout(accidentSyncing.timeout);
    accidentSyncing = null;
  }
  try { if (store) store.set({ localUnlock: null }); } catch (e) {}
}

function flushAccidentUnlock() {
  if (!localUnlock || localUnlock.synced) return;
  if (!connection || connection.state !== "connected" || accidentSyncing) return;
  const requestId = crypto.randomUUID();
  const timeout = setTimeout(() => {
    if (!accidentSyncing || accidentSyncing.requestId !== requestId) return;
    accidentSyncing = null;
    if (localUnlock && !localUnlock.synced) flushAccidentUnlock();
  }, 8000);
  accidentSyncing = { requestId, timeout };
  if (!connection.send({ type: "unlock:accident", requestId })) {
    clearTimeout(timeout);
    accidentSyncing = null;
  }
}

function performAccidentUnlock() {
  const now = Date.now();
  const next = nextLockStart(serverConfig.schedules || [], now, serverConfig.timezone || "Asia/Shanghai");
  localUnlock = {
    overrideUntil: next ? new Date(next.at).toISOString() : null,
    setAt: new Date(now).toISOString(),
    synced: false,
  };
  try { if (store) store.set({ localUnlock }); } catch (e) {}
  flushAccidentUnlock();
  updateLockState();
  return { ok: true };
}

function applyServerLockState(raw) {
  serverState = normalizeServerState(raw);
  if (localUnlock && localUnlock.synced && serverState.locked) clearLocalUnlock();
  updateLockState();
}

let lockEvalTimer = null;
function scheduleLockEvaluation() {
  clearTimeout(lockEvalTimer);
  lockEvalTimer = null;
  const next = lockState && lockState.nextChangeAt ? Date.parse(lockState.nextChangeAt) : NaN;
  if (!Number.isFinite(next)) return;
  const delay = Math.max(250, Math.min(next - Date.now() + 40, 60000));
  lockEvalTimer = setTimeout(updateLockState, delay);
}

function updateLockState() {
  const prev = lockState;
  lockState = computeLockState();
  if (forceTestLock) lockState = Object.assign({}, lockState, { locked: true, source: "test" });
  if (lockState.locked) {
    lockReasons.remote = lockState.source === "schedule" || lockState.source === "manual" || lockState.source === "test";
  } else {
    lockReasons.remote = false;
  }
  applyLockUI(prev);
  reportStateIfChanged();
  scheduleLockEvaluation();
}

let topmostRevertTimer = null;
let settingsRaiseTimer = null;

// Re-enter full screen so Windows re-applies coverage of the taskbar. Simply
// clearing "always on top" can leave the taskbar visible over a full-screen
// window; toggling full screen re-claims the display without raising topmost.
let coverTimer = null;
function reassertFullscreenCover() {
  if (!mainWindow || mainWindow.isDestroyed() || !lockState.locked) return;
  try {
    mainWindow.setFullScreen(false);
    clearTimeout(coverTimer);
    coverTimer = setTimeout(() => {
      if (!mainWindow || mainWindow.isDestroyed() || !lockState.locked) return;
      if (settingsWindow && !settingsWindow.isDestroyed() && settingsWindow.isVisible()) return;
      try {
        mainWindow.setFullScreen(true);
        if (getPrefs().keepFocus !== false) { mainWindow.focus(); mainWindow.moveTop(); }
        else mainWindow.showInactive();
      } catch (e) {}
    }, 180);
  } catch (e) {}
}

function showLockWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const locked = lockState.locked;
  const b = screen.getPrimaryDisplay().bounds;
  try {
    if (locked) {
      const wasVisible = mainWindow.isVisible();
      const prefTop = Boolean(getPrefs().alwaysOnTop);
      if (!wasVisible) {
        // Windows' foreground lock can refuse to raise a window shown from the
        // background. Going topmost for an instant always wins; after that we
        // restore the user's preference, so with "置顶" off the lock screen is
        // full-screen but ordinary topmost apps (e.g. ClassIsland) may float over it.
        try { mainWindow.setAlwaysOnTop(true, "screen-saver"); } catch (e) {}
        mainWindow.show();
        mainWindow.setFullScreen(true);
        if (getPrefs().keepFocus !== false) { mainWindow.focus(); mainWindow.moveTop(); }
        clearTimeout(topmostRevertTimer);
        topmostRevertTimer = setTimeout(() => {
          if (!mainWindow || mainWindow.isDestroyed() || !lockState.locked) return;
          // The settings window is intentionally above the lock screen; do not
          // re-raise or re-fullscreen the lock window while it is open.
          if (settingsWindow && !settingsWindow.isDestroyed() && settingsWindow.isVisible()) return;
          try {
            // Lower the topmost flag *and* re-claim the display so the window stays
            // in front of the previous foreground window and covers the taskbar.
            mainWindow.setAlwaysOnTop(Boolean(getPrefs().alwaysOnTop), "screen-saver");
            if (getPrefs().alwaysOnTop) { mainWindow.focus(); mainWindow.moveTop(); }
            else reassertFullscreenCover();
            if (getPrefs().keepFocus === false) mainWindow.blur();
          } catch (e) {}
        }, 700);
      } else {
        mainWindow.setFullScreen(true);
        mainWindow.setAlwaysOnTop(prefTop, "screen-saver");
        if (getPrefs().keepFocus !== false) { mainWindow.show(); mainWindow.focus(); mainWindow.moveTop(); }
        else mainWindow.showInactive();
      }
      mainWindow.setSkipTaskbar(true);
    } else {
      clearTimeout(topmostRevertTimer);
      clearTimeout(coverTimer);
      mainWindow.setAlwaysOnTop(false);
      mainWindow.hide();
    }
  } catch (e) { log("showLockWindow failed", e.message); }
}

function applyLockUI(prev) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (prev.locked !== lockState.locked) {
    log("lock state ->", lockState.locked, lockState.source);
    if (rebuildTrayMenu) rebuildTrayMenu();
    if (lockState.locked) {
      mainWindow.webContents.send("lock:state", publicLockState());
      showLockWindow();
      startPowerBlocker();
      if (settingsWindow && !settingsWindow.isDestroyed() && settingsWindow.isVisible()) unregisterLockShortcuts();
      else registerLockShortcuts();
      if (settingsWindow && !settingsWindow.isDestroyed() && settingsWindow.isVisible()) {
        try { settingsWindow.setAlwaysOnTop(true, "screen-saver"); settingsWindow.moveTop(); } catch (e) {}
      }
    } else {
      stopPowerBlocker();
      unregisterLockShortcuts();
      mainWindow.webContents.send("lock:state", publicLockState());
      showLockWindow();
      if (settingsWindow && !settingsWindow.isDestroyed()) {
        try { settingsWindow.setAlwaysOnTop(false); } catch (e) {}
      }
    }
  } else if (lockState.locked) {
    // Keep countdown/next-change info fresh.
    mainWindow.webContents.send("lock:state", publicLockState());
  }
}

function publicLockState() {
  return {
    locked: lockState.locked,
    source: lockState.source,
    scheduleName: lockState.scheduleName || null,
    scheduleEnd: lockState.scheduleEnd || null,
    scheduleId: lockState.scheduleId || null,
    override: lockState.override || null,
    overrideUntil: lockState.overrideUntil || null,
    nextChangeAt: lockState.nextChangeAt || null,
    nextLocked: lockState.nextLocked ?? null,
    licenseNotice: serverConfig.lockNotice || "",
    schoolName: serverConfig.schoolName || "iLock 课堂",
    scheduleActive: Boolean(lockState.locked && lockState.source === "schedule"),
  };
}

let lastReportedLocked = null;
let lastReportedReason = null;
let pendingReport = null;
let reportTimer = null;
function reportStateIfChanged() {
  const reason = lockState.source === "test" ? "test" : lockState.source;
  if (lastReportedLocked === lockState.locked && lastReportedReason === reason) return;
  if (reportTimer) return;
  reportTimer = setTimeout(() => {
    reportTimer = null;
    const send = () => {
      if (!connection || connection.state !== "connected") return false;
      const ok = connection.send({ type: "state", locked: lockState.locked, reason });
      if (ok) { lastReportedLocked = lockState.locked; lastReportedReason = reason; }
      return ok;
    };
    if (!send()) {
      // retry in 5s when connection returns
      setTimeout(() => { if (connection && connection.state === "connected") send(); }, 5000);
    }
  }, 1500);
}

// ------------------------------------------------------------ power blocker / shortcuts
function startPowerBlocker() {
  try {
    if (powerBlockerId == null) powerBlockerId = powerSaveBlocker.start("prevent-display-sleep");
  } catch (e) {}
}
function stopPowerBlocker() {
  try {
    if (powerBlockerId != null) { powerSaveBlocker.stop(powerBlockerId); powerBlockerId = null; }
  } catch (e) {}
}

function registerLockShortcuts() {
  // Best-effort: swallow common escape shortcuts while locked. This is not a
  // security boundary (a student with Task Manager can still kill the process),
  // but it stops accidental exits.
  const keys = ["Alt+F4", "Alt+Tab", "Super+D", "Super+Tab", "Ctrl+W", "F11", "Escape"];
  for (const k of keys) {
    try { if (!globalShortcut.isRegistered(k)) globalShortcut.register(k, () => {}); } catch (e) {}
  }
}
function unregisterLockShortcuts() {
  try { globalShortcut.unregisterAll(); } catch (e) {}
}

// ------------------------------------------------------------ tray
let rebuildTrayMenu = null;
function createTray() {
  if (tray) return;
  try {
    const iconFile = path.join(__dirname, "..", "renderer", "icon.ico");
    let image = nativeImage.createFromPath(iconFile);
    if (image.isEmpty()) image = nativeImage.createEmpty();
    tray = new Tray(image);
    tray.setToolTip("iLock 学生端");
    rebuildTrayMenu = () => {
      if (!tray) return;
      const menu = Menu.buildFromTemplate([
        { label: "打开设置", click: () => openSettingsWindow({ allowWithoutPassword: true }) },
        { label: "锁屏时置顶", type: "checkbox", enabled: !lockState.locked, checked: Boolean(getPrefs().alwaysOnTop), click: (item) => { if (lockState.locked) return; savePrefs(Object.assign({}, getPrefs(), { alwaysOnTop: item.checked })); if (mainWindow) { try { mainWindow.setAlwaysOnTop(item.checked, "screen-saver"); } catch (e) {} } broadcastPrefs(); } },
        { type: "separator" },
        // While the screen is locked there is no exit from the tray menu.
        { label: "退出 iLock", enabled: !lockState.locked, click: () => { if (lockState.locked) return; app.isQuitting = true; app.quit(); } },
      ]);
      tray.setContextMenu(menu);
    };
    rebuildTrayMenu();
    tray.on("double-click", () => openSettingsWindow({ allowWithoutPassword: true }));
    tray.on("click", () => openSettingsWindow({ allowWithoutPassword: true }));
  } catch (e) { log("tray error", e.message); }
}

// ------------------------------------------------------------ windows
function createMainWindow() {
  const display = screen.getPrimaryDisplay();
  const bounds = display.bounds;
  mainWindow = new BrowserWindow({
    x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height,
    frame: false, backgroundColor: "#060b18",
    show: false, skipTaskbar: true, fullscreen: false,
    autoHideMenuBar: true, resizable: true, minimizable: false, maximizable: false,
    title: "iLock",
    webPreferences: {
      preload: path.join(__dirname, "..", "preload", "index.js"),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
      additionalArguments: ["--ilock-page=lock"],
    },
  });
  mainWindow.setMenu(null);
  mainWindow.loadFile(LOCK_PAGE);
  function attach() {
    mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    if (lockState.locked) showLockWindow();
  }
  mainWindow.once("ready-to-show", attach);
  mainWindow.on("close", (e) => {
    if (!app.isQuitting) { e.preventDefault(); return; }
  });
  // Global shortcuts are only best-effort; ensure they are re-registered every
  // time the lock window regains focus (some other app may have taken them).
  mainWindow.on("focus", () => {
    if (lockState.locked) registerLockShortcuts();
  });
  mainWindow.on("closed", () => { mainWindow = null; });
  mainWindow.on("blur", () => {
    // On the lock screen, reclaim focus after the student alt-tabs away.
    if (lockState.locked && getPrefs().keepFocus !== false && mainWindow && !mainWindow.isDestroyed()) {
      setTimeout(() => {
        if (settingsWindow && !settingsWindow.isDestroyed() && settingsWindow.isVisible()) return;
        if (lockState.locked && mainWindow && !mainWindow.isDestroyed() && !mainWindow.isFocused()) {
          mainWindow.focus();
          mainWindow.moveTop();
        }
      }, 250);
    }
  });
  mainWindow.webContents.on("before-input-event", (event, input) => {
    if (lockState.locked && ["F11", "Escape"].includes(input.key)) event.preventDefault();
  });
  // A renderer navigating away from the lock page must never happen; keep the
  // window pinned to its local page.
  mainWindow.webContents.on("will-navigate", (event) => {
    if (lockState.locked) event.preventDefault();
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  // Reloading the lock window with Ctrl+R / F5 is not allowed while locked.
  mainWindow.webContents.on("before-input-event", (event, input) => {
    if (!lockState.locked) return;
    const key = String(input.key || "").toLowerCase();
    if ((input.control && key === "r") || key === "f5") event.preventDefault();
  });
}

function updateMainWindowIdlePlacement() {
  if (lockState.locked) showLockWindow();
}

function raiseSettingsAboveLock() {
  if (!lockState.locked || !settingsWindow || settingsWindow.isDestroyed()) return;
  const apply = () => {
    if (!lockState.locked || !settingsWindow || settingsWindow.isDestroyed()) return;
    try {
      // Drop the fullscreen lock window out of the topmost band for the
      // duration of this window, otherwise Windows can keep it above the
      // settings dialog (especially with "锁定界面置顶显示" enabled).
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setAlwaysOnTop(false);
    } catch (e) {}
    try {
      settingsWindow.setAlwaysOnTop(true, "screen-saver");
      settingsWindow.moveTop();
      settingsWindow.focus();
    } catch (e) {}
  };
  apply();
  clearTimeout(settingsRaiseTimer);
  settingsRaiseTimer = setTimeout(() => {
    apply();
    settingsRaiseTimer = setTimeout(apply, 600);
  }, 180);
}

function openSettingsWindow(opts = {}) {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    if (lockState.locked) { settingsWindow.show(); raiseSettingsAboveLock(); }
    else settingsWindow.focus();
    return;
  }
  settingsWindow = new BrowserWindow({
    width: 940, height: 700, minWidth: 760, minHeight: 560,
    title: "iLock 学生端设置", backgroundColor: "#0b1020", show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "..", "preload", "index.js"),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
      additionalArguments: ["--ilock-page=settings"],
    },
  });
  settingsWindow.setMenu(null);
  settingsWindow.loadFile(SETTINGS_PAGE);
  settingsWindow.on("focus", () => { if (lockState.locked) unregisterLockShortcuts(); });
  settingsWindow.once("ready-to-show", () => {
    if (lockState.locked) {
      try {
        settingsWindow.setAlwaysOnTop(true, "screen-saver");
        settingsWindow.setSkipTaskbar(false);
      } catch (e) {}
      unregisterLockShortcuts();
    }
    settingsWindow.show();
    if (lockState.locked) raiseSettingsAboveLock();
  });
  settingsWindow.on("closed", () => {
    settingsWindow = null;
    clearTimeout(settingsRaiseTimer);
    if (lockState.locked && mainWindow && !mainWindow.isDestroyed()) {
      try { mainWindow.setAlwaysOnTop(Boolean(getPrefs().alwaysOnTop), "screen-saver"); } catch (e) {}
      try { mainWindow.show(); mainWindow.focus(); mainWindow.moveTop(); } catch (e) {}
      registerLockShortcuts();
    }
  });
}

// ------------------------------------------------------------ server connection
function buildHello() {
  const st = store.get();
  const data = dataDir ? path.join(dataDir, "device.json") : "";
  let machineId = "";
  try {
    if (data && fs.existsSync(data)) machineId = JSON.parse(fs.readFileSync(data, "utf8")).machineId || "";
  } catch (e) {}
  if (!machineId) {
    machineId = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString("hex");
    try { fs.writeFileSync(data, JSON.stringify({ machineId }), "utf8"); } catch (e) {}
  }
  const hello = {
    type: "hello",
    deviceId: st.deviceId || "",
    secret: st.deviceSecret || "",
    machineId,
    name: st.deviceName || os.hostname(),
    hostname: os.hostname(),
    username: system.getUsername(),
    os: `Windows ${os.release()} (${os.arch()})`,
    version: APP_VERSION,
    info: {
      screens: screen.getAllDisplays().length,
      platform: process.platform,
      userName: system.getUsername(),
      scaleFactor: screen.getPrimaryDisplay().scaleFactor,
      freeMemMb: Math.round(os.freemem() / 1048576),
      totalMemMb: Math.round(os.totalmem() / 1048576),
    },
  };
  if (!st.deviceId && enrollmentKey) hello.enrollmentKey = enrollmentKey;
  return hello;
}

function setupConnection() {
  connection = new Connection({
    serverUrl,
    helloFn: buildHello,
    logger: { warn: log, info: log },
  });
  connection.on("state", ({ state, error }) => {
    const connected = state === "connected";
    if (!connected) {
      lastReportedLocked = null;
      lastReportedReason = null;
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("conn:state", { state, connected, serverUrl, error: error || null });
    }
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      settingsWindow.webContents.send("conn:state", { state, connected, serverUrl, error: error || null });
    }
    if (!connected) {
      serverState = null;
      if (accidentSyncing) {
        clearTimeout(accidentSyncing.timeout);
        accidentSyncing = null;
      }
    }
    updateLockState();
    if (connected) flushAccidentUnlock();
  });
  connection.on("message", handleServerMessage);
  connection.start();
}

function handleServerMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  switch (msg.type) {
    case "welcome": {
      const st = store.get();
      let changed = false;
      if (msg.deviceId && msg.deviceId !== st.deviceId) { st.deviceId = msg.deviceId; changed = true; }
      if (msg.secret && msg.secret !== st.deviceSecret) { st.deviceSecret = msg.secret; changed = true; }
      // Credentials are confirmed: the install key is no longer needed.
      if (st.enrollmentKey) { enrollmentKey = ""; changed = true; }
      if (changed) store.set({ deviceId: st.deviceId, deviceSecret: st.deviceSecret, enrollmentKey: "" });
      if (msg.config) applyServerConfig(msg.config);
      if (msg.state) applyServerLockState(msg.state);
      else updateLockState();
      flushAccidentUnlock();
      break;
    }
    case "config": {
      if (msg.config) applyServerConfig(msg.config);
      break;
    }
    case "lock": {
      if (msg.state) applyServerLockState(msg.state);
      break;
    }
    case "message": {
      // While locked, the message is shown on the lock screen (and via the
      // in-lock toast); a separate always-on-top popup would fight the lock
      // window when it is not topmost, so only show it in the unlocked state.
      messagesHistory.push({ id: msg.id, ts: msg.ts, title: msg.title, body: msg.body || "", level: msg.level || "info", receivedAt: Date.now(), read: false });
      messagesHistory = messagesHistory.slice(-50);
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("message:incoming", msg);
      if (settingsWindow && !settingsWindow.isDestroyed()) settingsWindow.webContents.send("message:incoming", msg);
      if (!lockState.locked) messagePopup.show({ id: msg.id, title: msg.title, body: msg.body || "", level: msg.level || "info" });
      break;
    }
    case "command": {
      handleRemoteCommand(msg);
      break;
    }
    case "screen:start": {
      screenStreamer.configure({ intervalMs: msg.intervalMs, width: msg.width, quality: msg.quality });
      screenStreamer.start({ intervalMs: msg.intervalMs, width: msg.width, quality: msg.quality });
      break;
    }
    case "screen:stop": {
      screenStreamer.stop();
      break;
    }
    case "unlock:result": {
      const pending = pendingUnlock;
      if (pending && pending.requestId === msg.requestId) {
        clearTimeout(pending.timeout);
        pendingUnlock = null;
        pending.resolve({ ok: Boolean(msg.ok), error: msg.error || null, unlockUntil: msg.unlockUntil || null });
      }
      break;
    }
    case "unlock:accident:result": {
      const pending = accidentSyncing;
      const matched = Boolean(pending && pending.requestId === msg.requestId);
      if (matched) {
        clearTimeout(pending.timeout);
        accidentSyncing = null;
      }
      if (msg.ok && matched && localUnlock) {
        localUnlock = Object.assign({}, localUnlock, { synced: true });
        try { if (store) store.set({ localUnlock }); } catch (e) {}
      } else if (!msg.ok && matched) {
        setTimeout(() => { if (localUnlock && !localUnlock.synced) flushAccidentUnlock(); }, 2000);
      }
      break;
    }
    case "unlock:request:result": {
      const pending = pendingUnlockRequest;
      if (pending && pending.requestId === msg.requestId) {
        clearTimeout(pending.timeout);
        pendingUnlockRequest = null;
        pending.resolve({ ok: Boolean(msg.ok), error: msg.error || null, message: msg.message || null });
      }
      break;
    }
    case "error": {
      log("server error:", msg.code, msg.message);
      if (msg.code === "auth_invalid" && enrollmentKey) {
        // The server no longer knows this device (database reset / reinstall).
        // Drop the stale credentials and re-enroll with the install key.
        store.set({ deviceId: "", deviceSecret: "" });
        setTimeout(() => { if (connection) connection.reconnectNow(); }, 2000);
        break;
      }
      if (msg.code === "enroll_denied" && enrollmentKey) {
        // The install key was rotated or the machine was re-enrolled elsewhere.
        // Stop retrying; an administrator must re-run the installer on this PC.
        connection.stop();
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send("conn:state", { state: "disconnected", connected: false, serverUrl, error: "安装密钥已失效，请联系管理员重新安装学生端" });
        }
        break;
      }
      if (msg.code === "enroll_denied" || msg.code === "auth_invalid") {
        // Stop hammering the server; the admin needs to re-enroll this device.
        connection.stop();
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("conn:state", { state: "disconnected", connected: false, serverUrl, error: msg.message });
      }
      break;
    }
    case "blocked": {
      log("blocked:", msg.reason);
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("conn:state", { state: "disconnected", connected: false, serverUrl, error: msg.reason || "设备已被禁用" });
      connection.stop();
      break;
    }
    case "ping": {
      break;
    }
    case "timeout": {
      try { connection.reconnectNow(); } catch (e) {}
      break;
    }
    default:
      break;
  }
}

function normalizeServerState(s) {
  return {
    locked: Boolean(s.locked),
    source: s.source || "none",
    scheduleId: s.scheduleId ?? null,
    scheduleName: s.scheduleName ?? null,
    scheduleEnd: s.scheduleEnd ?? null,
    override: s.override ?? null,
    overrideUntil: s.overrideUntil ?? null,
    nextChangeAt: s.nextChangeAt ?? null,
    nextLocked: s.nextLocked ?? null,
  };
}

function applyServerConfig(cfg) {
  const next = {
    schedules: Array.isArray(cfg.schedules) ? cfg.schedules : [],
    timezone: cfg.timezone || "Asia/Shanghai",
    lockNotice: cfg.lockNotice || "",
    schoolName: cfg.schoolName || "iLock 课堂",
    webMonitor: {
      enabled: cfg.webMonitor ? cfg.webMonitor.enabled !== false : true,
      patterns: cfg.webMonitor && Array.isArray(cfg.webMonitor.patterns) ? cfg.webMonitor.patterns : [],
    },
    unlockEnabled: Boolean(cfg.unlockEnabled),
    unlockDurationMinutes: Number(cfg.unlockDurationMinutes) || 15,
  };
  serverConfig = next;
  unlockedPasswordMode = next.unlockEnabled;
  store.set({ lastScheduleCache: { schedules: next.schedules, timezone: next.timezone, savedAt: Date.now() } });
  if (webMonitor) webMonitor.configure({ enabled: next.webMonitor.enabled, patterns: next.webMonitor.patterns });
  if (webMonitor && next.webMonitor.enabled && next.webMonitor.patterns.length && !webMonitor.running) webMonitor.start();
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("config:updated", { unlockEnabled: next.unlockEnabled, unlockDurationMinutes: next.unlockDurationMinutes });
  if (settingsWindow && !settingsWindow.isDestroyed()) settingsWindow.webContents.send("config:updated", { unlockEnabled: next.unlockEnabled, unlockDurationMinutes: next.unlockDurationMinutes });
  updateLockState();
}

// ------------------------------------------------------------ unlock flow
let pendingUnlock = null;
let pendingUnlockRequest = null;

function requestUnlock(password) {
  return new Promise((resolve) => {
    if (!connection || connection.state !== "connected") {
      resolve({ ok: false, error: "无法连接服务器，请稍后再试" });
      return;
    }
    if (pendingUnlock) { resolve({ ok: false, error: "正在验证中，请稍候" }); return; }
    const requestId = crypto.randomUUID();
    const timeout = setTimeout(() => {
      if (pendingUnlock && pendingUnlock.requestId === requestId) {
        pendingUnlock = null;
        resolve({ ok: false, error: "服务器响应超时" });
      }
    }, 8000);
    pendingUnlock = { requestId, resolve, timeout };
    const sent = connection.send({ type: "unlock:attempt", requestId, password: String(password || "") });
    if (!sent) { clearTimeout(timeout); pendingUnlock = null; resolve({ ok: false, error: "发送失败" }); }
  });
}

function requestUnlockFromAdmin() {
  return new Promise((resolve) => {
    if (!connection || connection.state !== "connected") {
      resolve({ ok: false, error: "无法连接服务器，请联系老师" });
      return;
    }
    if (pendingUnlockRequest) { resolve({ ok: true, message: "已向老师发送申请，请稍候" }); return; }
    const requestId = crypto.randomUUID();
    const timeout = setTimeout(() => {
      if (pendingUnlockRequest && pendingUnlockRequest.requestId === requestId) {
        pendingUnlockRequest = null;
        resolve({ ok: false, error: "服务器响应超时，请重试" });
      }
    }, 8000);
    pendingUnlockRequest = { requestId, resolve, timeout };
    const sent = connection.send({ type: "unlock:request", requestId });
    if (!sent) { clearTimeout(timeout); pendingUnlockRequest = null; resolve({ ok: false, error: "发送失败，请稍后再试" }); }
  });
}

async function handleRemoteCommand(msg) {
  const action = msg.action;
  if (action === "unlock") { updateLockState(); return; }
  if (action === "lock") { updateLockState(); return; }
  if (action === "shutdown" || action === "restart") {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("ui:power-action", { action });
    store.set({ lastScheduleCache: store.get().lastScheduleCache });
    const res = await system.shutdownComputer(action);
    if (!res.ok) {
      log("power command failed:", res.error);
      connection.send({ type: "ack", action, ok: false, error: res.error || "shutdown 失败" });
    }
  }
}

// ------------------------------------------------------------ Monet (wallpaper)
/**
 * Extract the Material You seed from a custom wallpaper using the official
 * Material Color Utilities quantizer. Built-in gradient presets ship their own
 * seed in src/shared/presets.js and never reach this function.
 */
async function extractMonetSeed(wallpaper) {
  const value = String(wallpaper || "");
  if (!value.startsWith("custom:")) return { seed: null, error: "not a custom wallpaper" };
  const url = value.slice(7);
  try {
    let image = null;
    let cacheKey = "";
    if (/^file:/i.test(url)) {
      const filePath = fileURLToPath(url);
      const stat = fs.statSync(filePath);
      if (stat.size > 20 * 1024 * 1024) return { seed: null, error: "壁纸文件过大" };
      cacheKey = `file:${filePath}:${stat.mtimeMs}:${stat.size}`;
      if (monetSeedCache.has(cacheKey)) return monetSeedCache.get(cacheKey);
      image = nativeImage.createFromPath(filePath);
    } else if (/^data:image\//i.test(url)) {
      const digest = crypto.createHash("sha1").update(url).digest("hex");
      cacheKey = `data:${digest}`;
      if (monetSeedCache.has(cacheKey)) return monetSeedCache.get(cacheKey);
      image = nativeImage.createFromDataURL(url);
    } else if (/^https?:\/\//i.test(url)) {
      const res = await net.fetch(url, { signal: AbortSignal.timeout(9000) });
      if (!res.ok) return { seed: null, error: `壁纸下载失败（${res.status}）` };
      const bytes = Buffer.from(await res.arrayBuffer());
      if (bytes.length > 20 * 1024 * 1024) return { seed: null, error: "壁纸文件过大" };
      const digest = crypto.createHash("sha1").update(bytes).digest("hex");
      cacheKey = `url:${url}:${digest}`;
      if (monetSeedCache.has(cacheKey)) return monetSeedCache.get(cacheKey);
      image = nativeImage.createFromBuffer(bytes);
    } else {
      return { seed: null, error: "仅支持本地图片、网络图片或 data:image 壁纸" };
    }
    if (!image || image.isEmpty()) return { seed: null, error: "无法读取壁纸图片" };
    const original = image.getSize();
    const maxSide = 128;
    if (Math.max(original.width, original.height) > maxSide) {
      const scale = Math.min(maxSide / original.width, maxSide / original.height);
      image = image.resize({
        width: Math.max(1, Math.round(original.width * scale)),
        height: Math.max(1, Math.round(original.height * scale)),
        quality: "good",
      });
    }
    const size = image.getSize();
    const bitmap = image.toBitmap();
    const seed = extractSeedFromBitmap(bitmap, size.width, size.height, process.platform === "darwin" ? "rgba" : "bgra");
    const result = { seed: seed || null, width: size.width, height: size.height };
    monetSeedCache.set(cacheKey, result);
    if (monetSeedCache.size > 32) monetSeedCache.delete(monetSeedCache.keys().next().value);
    return result;
  } catch (e) {
    return { seed: null, error: e.message || String(e) };
  }
}

// ------------------------------------------------------------ IPC endpoints
function registerIpc() {
  ipcMain.handle("app:info", () => ({
    version: APP_VERSION,
    serverUrl,
    connected: Boolean(connection && connection.state === "connected"),
    deviceId: store.get().deviceId || "",
    hostname: os.hostname(),
    username: system.getUsername(),
    isDev: IS_DEV,
    locked: lockState.locked,
    prefs: getPrefs(),
  }));
  ipcMain.handle("lock:state", () => publicLockState());
  ipcMain.handle("unlock:accident", () => performAccidentUnlock());
  ipcMain.handle("unlock:request", async () => requestUnlockFromAdmin());
  ipcMain.handle("unlock:attempt", async (event, password) => {
    const res = await requestUnlock(password);
    if (res.ok) {
      // The server will push a new lock state; also apply locally immediately.
      serverState = Object.assign({}, serverState || {}, {
        locked: false, source: "manual", override: "unlock", overrideUntil: res.unlockUntil || null,
      });
      lastUnlockedUntil = res.unlockUntil ? Date.parse(res.unlockUntil) : 0;
      updateLockState();
    }
    return res;
  });
  ipcMain.handle("prefs:get", () => getPrefs());
  ipcMain.handle("prefs:set", (event, next) => {
    const merged = savePrefs(next);
    // apply alwaysOnTop immediately while locked
    if (lockState.locked && mainWindow && !mainWindow.isDestroyed()) {
      try { mainWindow.setAlwaysOnTop(Boolean(merged.alwaysOnTop), "screen-saver"); } catch (e) {}
    }
    broadcastPrefs();
    return merged;
  });
  ipcMain.handle("prefs:reset", () => { const merged = savePrefs(presets.DEFAULT_PREFS); broadcastPrefs(); return merged; });
  ipcMain.handle("messages:list", () => messagesHistory);
  ipcMain.handle("messages:dismiss", (event, id) => {
    messagesHistory = messagesHistory.map((m) => (m.id === id ? Object.assign({}, m, { dismissed: true }) : m));
    return true;
  });
  ipcMain.handle("messages:dismiss-all", () => { messagesHistory = []; return true; });
  ipcMain.handle("toasts:list", () => notificationsHistory);
  ipcMain.handle("toasts:clear", () => { notificationsHistory = []; toastCapture.items = []; return true; });
  ipcMain.handle("custom-text:set", (event, text) => {
    const prefs = getPrefs();
    return savePrefs(Object.assign({}, prefs, { customText: String(text || "").slice(0, 60) }));
  });
  ipcMain.handle("settings:open", () => { openSettingsWindow({ allowWithoutPassword: true }); return true; });
  ipcMain.handle("settings:request", () => { openSettingsWindow({ allowWithoutPassword: true }); return true; });
  ipcMain.handle("system:shutdown", () => system.shutdownComputer("shutdown"));
  ipcMain.handle("system:restart", () => system.shutdownComputer("restart"));
  ipcMain.handle("system:start-apps", () => system.listStartApps());
  ipcMain.handle("system:launch-app", (event, appId) => system.launchApp(String(appId || "")));
  ipcMain.handle("window:set-ignore-mouse", (event, ignore) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (ignore) mainWindow.setIgnoreMouseEvents(true, { forward: true });
      else mainWindow.setIgnoreMouseEvents(false);
    }
    return true;
  });
  ipcMain.handle("window:set-always-on-top", (event, value) => {
    const merged = savePrefs(Object.assign({}, getPrefs(), { alwaysOnTop: Boolean(value) }));
    try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setAlwaysOnTop(Boolean(merged.alwaysOnTop), "screen-saver"); } catch (e) {}
    broadcastPrefs();
    return merged;
  });
  ipcMain.handle("window:enter-idle", () => {
    // Called by the renderer when the lock page should shrink to the idle widget.
    return true;
  });
  ipcMain.handle("window:set-cursor-events", (event, enabled) => {
    // While unlocked, the fullscreen idle surface is click-through; only the
    // compact widget should receive the mouse, so the renderer asks us to toggle.
    if (mainWindow && !mainWindow.isDestroyed()) {
      try {
        if (enabled) mainWindow.setIgnoreMouseEvents(false);
        else mainWindow.setIgnoreMouseEvents(true, { forward: true });
      } catch (e) {}
    }
    return true;
  });
  ipcMain.handle("connection:reconnect", () => { if (connection) connection.reconnectNow(); return true; });
  ipcMain.handle("connection:set-server", (event, url) => {
    const clean = sanitizeUrl(url);
    if (!clean) return { ok: false, error: "请输入有效的 http(s) 服务器地址" };
    serverUrl = clean.replace(/\/+$/, "");
    store.set({ serverUrl, deviceId: "", deviceSecret: "" });
    if (connection) connection.setServerUrl(serverUrl);
    else setupConnection();
    return { ok: true, serverUrl };
  });
  ipcMain.handle("settings:save", (event, body) => {
    // Settings page saves a mix of preferences and connection changes.
    if (body && typeof body.prefs === "object") {
      const merged = savePrefs(Object.assign({}, getPrefs(), body.prefs));
      broadcastPrefs(merged);
    }
    if (body && typeof body.serverUrl === "string" && body.serverUrl.trim()) {
      const clean = sanitizeUrl(body.serverUrl);
      if (clean) {
        const next = clean.replace(/\/+$/, "");
        if (next !== serverUrl) {
          serverUrl = next;
          store.set({ serverUrl, deviceId: "", deviceSecret: "" });
          if (connection) connection.setServerUrl(serverUrl);
          else setupConnection();
        }
      }
    }
    return { ok: true, prefs: getPrefs(), serverUrl };
  });
  ipcMain.handle("window:close-settings", () => { if (settingsWindow && !settingsWindow.isDestroyed()) settingsWindow.close(); return true; });
  ipcMain.handle("unlock:status", () => ({ enabled: unlockedPasswordMode, durationMinutes: serverConfig.unlockDurationMinutes || 15, connected: Boolean(connection && connection.state === "connected") }));
  ipcMain.handle("network:status", () => getNetworkStatus());
  ipcMain.handle("wallpaper:pick-local", async () => {
    const fsx = require("fs");
    const pathx = require("path");
    const { dialog: dlg } = require("electron");
    const res = await dlg.showOpenDialog(settingsWindow || mainWindow, {
      title: "选择壁纸图片",
      properties: ["openFile"],
      filters: [{ name: "图片", extensions: ["jpg", "jpeg", "png", "webp", "gif", "bmp"] }],
    });
    if (res.canceled || !res.filePaths || !res.filePaths.length) return { ok: false, canceled: true };
    const src = res.filePaths[0];
    try {
      const ext = pathx.extname(src).toLowerCase();
      if (![".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp"].includes(ext)) return { ok: false, error: "不支持的图片格式" };
      const stat = fsx.statSync(src);
      if (stat.size > 20 * 1024 * 1024) return { ok: false, error: "图片过大（最大 20 MB）" };
      const dir = pathx.join(dataDir, "wallpapers");
      fsx.mkdirSync(dir, { recursive: true });
      const name = "wallpaper" + ext;
      const dest = pathx.join(dir, name);
      // Remove older imports with other extensions so folder stays small.
      for (const f of fsx.readdirSync(dir)) { if (f.startsWith("wallpaper.") && f !== name) { try { fsx.unlinkSync(pathx.join(dir, f)); } catch (e) {} } }
      fsx.copyFileSync(src, dest);
      return { ok: true, fileUrl: "file:///" + dest.replace(/\\/g, "/").replace(/ /g, "%20") };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
  ipcMain.handle("autostart:set", (event, enabled) => {
    try { system.setAutostart(Boolean(enabled), app.getPath("exe")); store.set({ autostart: Boolean(enabled) }); } catch (e) {}
    return { ok: true, enabled: Boolean(enabled) };
  });
  ipcMain.handle("autostart:get", () => {
    return { enabled: store.get().autostart !== false };
  });
  ipcMain.handle("wallpaper:import-file", async (event, filePath) => {
    // The renderer drops a file from the OS; copy it into the wallpapers dir.
    try {
      const fsx = require("fs");
      const pathx = require("path");
      if (!filePath || typeof filePath !== "string") return { ok: false, error: "无效文件" };
      const ext = pathx.extname(filePath).toLowerCase();
      if (![".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp"].includes(ext)) return { ok: false, error: "不支持的图片格式" };
      if (!fsx.existsSync(filePath)) return { ok: false, error: "文件不存在" };
      if (fsx.statSync(filePath).size > 20 * 1024 * 1024) return { ok: false, error: "图片过大（最大 20 MB）" };
      const dir = pathx.join(dataDir, "wallpapers");
      fsx.mkdirSync(dir, { recursive: true });
      const name = "wallpaper" + ext;
      const dest = pathx.join(dir, name);
      fsx.copyFileSync(filePath, dest);
      return { ok: true, fileUrl: "file:///" + dest.replace(/\\/g, "/").replace(/ /g, "%20") };
    } catch (e) { return { ok: false, error: e.message }; }
  });
  ipcMain.handle("wallpaper:monet-seed", async (event, wallpaper) => extractMonetSeed(wallpaper));
}

function broadcastPrefs(prefs) {
  const p = prefs || getPrefs();
  for (const w of [mainWindow, settingsWindow]) {
    if (w && !w.isDestroyed()) w.webContents.send("prefs:updated", p);
  }
}

// ------------------------------------------------------------ startup
async function bootstrapApp() {
  initStores();
  const boot = getBootstrap();
  const st = store.get();
  const envUrl = process.env.ILOCK_SERVER_URL || "";
  serverUrl = (envUrl || boot?.serverUrl || st.serverUrl || "").replace(/\/+$/, "");
  if (boot?.enrollmentKey) enrollmentKey = boot.enrollmentKey;
  else if (process.env.ILOCK_ENROLLMENT_KEY) enrollmentKey = process.env.ILOCK_ENROLLMENT_KEY;
  else if (st.enrollmentKey) enrollmentKey = st.enrollmentKey;
  if (boot?.serverUrl && !st.serverUrl) store.set({ serverUrl });
  if (enrollmentKey) store.set({ enrollmentKey });
  if (boot?.deviceName && !st.deviceName) store.set({ deviceName: boot.deviceName });

  if (app.isPackaged) {
    forceTestLock = process.argv.includes("--test-lock") && false; // never allow test lock in packaged builds
  } else {
    forceTestLock = process.argv.includes("--test-lock");
  }

  screenStreamer = new ScreenStreamer({
    onFrame: (frame) => { if (connection) connection.send(Object.assign({ type: "screen" }, frame)); },
  });

  messagePopup = new MessagePopup({
    preload: path.join(__dirname, "..", "preload", "index.js"),
    getAlwaysOnTop: () => Boolean(getPrefs().alwaysOnTop),
  });

  // Web monitoring (silent report-only).
  webMonitor = new WebMonitor({
    reader: new HistoryReader(),
    onReport: (items) => {
      if (connection && connection.state === "connected" && items.length) {
        connection.send({ type: "web:report", items });
      }
    },
    intervalMs: 10000,
  });

  // Toast capture (Windows notification database).
  if (process.platform === "win32") {
    toastCapture = new ToastCapture({
      onItems: (added, all) => {
        notificationsHistory = all.slice(-40).reverse().map((t) => ({
          id: t.id, title: t.title, body: t.body, app: t.app, ts: t.arrival, receivedAt: t.receivedAt,
        }));
        for (const w of [mainWindow, settingsWindow]) {
          if (w && !w.isDestroyed()) w.webContents.send("toasts:updated", notificationsHistory);
        }
      },
    });
    toastCapture.init().catch(() => {});
  }

  createMainWindow();
  registerIpc();
  if (process.platform === "win32") createTray();

  // Renderer pages may request the window's mouse handling state at start-up.
  mainWindow.webContents.on("did-finish-load", () => {
    mainWindow.webContents.send("lock:state", publicLockState());
    mainWindow.webContents.send("prefs:updated", getPrefs());
    mainWindow.webContents.send("conn:state", {
      state: connection ? connection.state : "unconfigured",
      connected: Boolean(connection && connection.state === "connected"),
      serverUrl,
      error: null,
    });
  });

  // Restore last schedule cache for offline lock evaluation before first contact.
  const cached = st.lastScheduleCache;
  if (cached && Array.isArray(cached.schedules)) {
    serverConfig.schedules = cached.schedules;
    serverConfig.timezone = cached.timezone || serverConfig.timezone;
  }
  const prefs = getPrefs();
  // first run / no server configured: open the settings page
  if (!serverUrl) {
    mainWindow.webContents.once("did-finish-load", () => {
      mainWindow.webContents.send("conn:state", { state: "unconfigured", connected: false, serverUrl: "", error: "尚未配置服务器地址" });
      if (!lockState.locked) openSettingsWindow({ allowWithoutPassword: true });
    });
  } else {
    setupConnection();
  }

  updateLockState();
  setInterval(() => updateLockState(), 5000);

  if (process.argv.includes("--settings")) {
    mainWindow.webContents.once("did-finish-load", () => openSettingsWindow({ allowWithoutPassword: true }));
  }

  // Windows startup registration (only the installed build; respect the
  // student's choice if they turned autostart off in settings).
  if (process.platform === "win32" && app.isPackaged) {
    try { if (store.get().autostart !== false) system.setAutostart(true, app.getPath("exe")); } catch (e) {}
  }
}

app.whenReady().then(async () => {
  try {
    await bootstrapApp();
  } catch (e) {
    log("bootstrap error", e.stack || e.message);
    try { dialog.showErrorBox("iLock 启动失败", e.stack || e.message); } catch (err) {}
  }
});

app.on("window-all-closed", () => { /* keep running in background */ });
app.on("before-quit", () => {
  app.isQuitting = true;
  try { connection && connection.stop(); } catch (e) {}
  try { screenStreamer && screenStreamer.stop(); } catch (e) {}
  try { toastCapture && toastCapture.stop(); } catch (e) {}
  try { webMonitor && webMonitor.stop(); } catch (e) {}
  try { messagePopup && messagePopup.destroy(); } catch (e) {}
  try { globalShortcut.unregisterAll(); } catch (e) {}
});
