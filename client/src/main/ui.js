"use strict";
/**
 * iLock on-demand UI process.
 *
 * The resident part of the student client is the C++ tray agent
 * (client/agent). This Electron process is started by that agent only when a
 * window is actually needed — the lock screen, settings, or a teacher-message
 * popup — and is destroyed as soon as the lock ends. It never talks to the
 * server; it receives state snapshots from the agent over the
 * \\.\pipe\iLockAgentUI named pipe and sends prefs / unlock requests back.
 */

const {
  app, BrowserWindow, ipcMain, screen, globalShortcut, powerSaveBlocker,
  dialog, nativeImage, net: electronNet,
} = require("electron");
const path = require("path");
const fs = require("fs");
const os = require("os");
const nodeNet = require("net");
const crypto = require("crypto");
const { fileURLToPath } = require("url");

const presets = require("../shared/presets");
const { getNetworkStatus } = require("./network");
const { MessagePopup } = require("./messagePopup");
const system = require("./system");
const { extractSeedFromBitmap } = require("./vendor/monet-node.cjs");
const pkg = require("../../package.json");

app.setPath("userData", path.join(app.getPath("appData"), "iLockClient"));
app.commandLine.appendSwitch("disable-features", "HardwareMediaKeyHandling");
app.setAppUserModelId("iLock.Client");

const APP_VERSION = pkg.version || "0.1.0";
const IS_DEV = !app.isPackaged;
const PIPE_NAME = "\\\\.\\pipe\\iLockAgentUI";
const RENDERER_DIR = path.join(__dirname, "..", "renderer");
const PRELOAD_PATH = path.join(__dirname, "..", "preload", "index.js");
const LOCK_PAGE = path.join(RENDERER_DIR, "lock.html");
const SETTINGS_PAGE = path.join(RENDERER_DIR, "settings.html");
const DATA_DIR = path.join(app.getPath("appData"), "iLockClient");

const state = {
  info: {},
  conn: { state: "unconfigured", connected: false, serverUrl: "", error: null },
  lock: { locked: false, source: "none" },
  config: { unlockEnabled: false, unlockDurationMinutes: 15, unlockPinLength: 0 },
  prefs: presets.normalizePrefs({}),
  messages: [],
  toasts: [],
};
let messagesInitialized = false;

let lockWindow = null;
let settingsWindow = null;
let messagePopup = null;
let quitting = false;
const monetSeedCache = new Map();

let topmostRevertTimer = null;
let settingsRaiseTimer = null;
let coverTimer = null;
let lockBlurTimer = null;
let powerBlockerId = null;
let noWindowTimer = null;

// ------------------------------------------------------------ single instance
const gotInstanceLock = app.requestSingleInstanceLock();
if (!gotInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (app.isReady()) openSettingsWindow();
    else app.whenReady().then(openSettingsWindow).catch(() => {});
  });
}

// ------------------------------------------------------------ agent bridge
let agentSocket = null;
let agentConnected = false;
let agentConnecting = false;
let agentEverConnected = false;
let agentRetryTimer = null;
let agentGiveUpTimer = null;
let agentBuffer = "";
let nextRpcId = 1;
const agentPending = new Map();

function agentSend(payload) {
  if (!agentConnected || !agentSocket || agentSocket.destroyed) return false;
  try {
    agentSocket.write(JSON.stringify(payload) + "\n");
    return true;
  } catch (e) {
    return false;
  }
}

function agentRejectPending(message) {
  for (const [, pending] of agentPending) {
    clearTimeout(pending.timer);
    pending.reject(new Error(message));
  }
  agentPending.clear();
}

function agentRequestRaw(method, params = {}, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    if (!agentConnected) {
      reject(new Error("iLock 后台服务尚未就绪"));
      return;
    }
    const id = nextRpcId++;
    const timer = setTimeout(() => {
      agentPending.delete(id);
      reject(new Error("后台服务响应超时"));
    }, timeoutMs);
    agentPending.set(id, { resolve, reject, timer });
    if (!agentSend({ type: "rpc", id, method, params })) {
      clearTimeout(timer);
      agentPending.delete(id);
      reject(new Error("无法连接 iLock 后台服务"));
    }
  });
}

async function agentResult(method, params = {}, timeoutMs) {
  const reply = await agentRequestRaw(method, params, timeoutMs);
  if (reply && reply.ok) return reply.result;
  throw new Error((reply && (reply.error || (reply.result && reply.result.error))) || "操作失败");
}

function handleAgentLine(line) {
  if (!line) return;
  let msg;
  try { msg = JSON.parse(line); } catch (e) { return; }
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "rpc-result") {
    const pending = agentPending.get(Number(msg.id));
    if (!pending) return;
    agentPending.delete(Number(msg.id));
    clearTimeout(pending.timer);
    pending.resolve(msg);
    return;
  }

  switch (msg.type) {
    case "info":
      state.info = msg.data && typeof msg.data === "object" ? msg.data : {};
      broadcast("info:updated", state.info);
      break;
    case "conn":
      state.conn = msg.data && typeof msg.data === "object" ? msg.data : state.conn;
      if (state.info && typeof state.info === "object") {
        state.info.connected = Boolean(state.conn.connected);
        if (state.conn.serverUrl) state.info.serverUrl = state.conn.serverUrl;
      }
      broadcast("conn:state", state.conn);
      break;
    case "lock": {
      const next = msg.data && typeof msg.data === "object" ? msg.data : {};
      state.lock = next;
      broadcast("lock:state", next);
      if (!next.locked) closeLockWindow();
      break;
    }
    case "config":
      state.config = msg.data && typeof msg.data === "object" ? msg.data : state.config;
      broadcast("config:updated", state.config);
      break;
    case "prefs":
      state.prefs = presets.normalizePrefs(msg.data || {});
      syncLockWindowLevel();
      broadcast("prefs:updated", state.prefs);
      break;
    case "messages": {
      const next = Array.isArray(msg.data) ? msg.data : [];
      const previous = Array.isArray(state.messages) ? state.messages : [];
      const known = new Set(previous.map((m) => String(m.id)));
      state.messages = next;
      if (messagesInitialized) {
        for (const m of next) {
          if (!known.has(String(m.id)) && lockWindowAlive()) {
            try { lockWindow.webContents.send("message:incoming", m); } catch (e) {}
          }
        }
      }
      messagesInitialized = true;
      break;
    }
    case "toasts":
      state.toasts = Array.isArray(msg.data) ? msg.data : [];
      broadcast("toasts:updated", state.toasts);
      break;
    case "open":
      if (msg.target === "lock") openLockWindow();
      else if (msg.target === "settings") openSettingsWindow();
      else if (msg.target === "message") {
        if (!state.lock.locked && messagePopup) {
          clearNoWindowWatch();
          messagePopup.show(msg.message);
          reportWindowsState();
        }
      }
      break;
    case "close":
      if (msg.target === "lock") closeLockWindow();
      break;
    case "power":
      if (lockWindowAlive()) {
        try { lockWindow.webContents.send("ui:power-action", { action: msg.action }); } catch (e) {}
      }
      break;
    case "quit":
      app.quit();
      break;
    default:
      break;
  }
}

function connectAgent() {
  if (quitting || agentConnected || agentConnecting) return;
  agentConnecting = true;
  let socket;
  try {
    socket = nodeNet.connect(PIPE_NAME);
  } catch (e) {
    agentConnecting = false;
    scheduleAgentRetry();
    return;
  }
  agentSocket = socket;
  socket.setEncoding("utf8");
  socket.setNoDelay(true);

  socket.on("connect", () => {
    if (socket !== agentSocket) return;
    agentConnecting = false;
    agentConnected = true;
    agentEverConnected = true;
    agentBuffer = "";
    clearTimeout(agentGiveUpTimer);
    agentSend({ type: "ui-hello", version: APP_VERSION });
    clearNoWindowWatch();
    noWindowTimer = setTimeout(() => {
      if (quitting) return;
      if (!lockWindowAlive() && !settingsWindowAlive() && !messageBusy()) app.quit();
    }, 5000);
    if (process.argv.includes("--settings")) {
      setTimeout(() => { if (!quitting) openSettingsWindow(); }, 150);
    }
  });

  socket.on("data", (chunk) => {
    if (socket !== agentSocket) return;
    agentBuffer += chunk;
    let newline;
    while ((newline = agentBuffer.indexOf("\n")) >= 0) {
      const line = agentBuffer.slice(0, newline).replace(/\r$/, "");
      agentBuffer = agentBuffer.slice(newline + 1);
      handleAgentLine(line);
    }
  });

  socket.on("error", () => { /* close handler decides what to do */ });

  socket.on("close", () => {
    if (socket !== agentSocket) return;
    agentSocket = null;
    agentConnecting = false;
    agentConnected = false;
    agentBuffer = "";
    agentRejectPending("iLock 后台服务已断开");
    if (quitting) return;
    if (agentEverConnected) {
      // The lock screen lives inside this process. If the resident agent is
      // gone, quit rather than leaving an orphaned Electron in the background.
      app.quit();
      return;
    }
    scheduleAgentRetry();
  });
}

function scheduleAgentRetry() {
  if (quitting) return;
  clearTimeout(agentRetryTimer);
  agentRetryTimer = setTimeout(connectAgent, 400);
}

function startAgentBridge() {
  agentGiveUpTimer = setTimeout(() => {
    if (quitting || agentEverConnected) return;
    quitting = true;
    try {
      dialog.showErrorBox("iLock", "无法连接到 iLock 后台服务。请重新启动 iLock。");
    } catch (e) {}
    app.quit();
  }, 12000);
  connectAgent();
}

// ------------------------------------------------------------ window helpers
function lockWindowAlive() {
  return Boolean(lockWindow && !lockWindow.isDestroyed());
}
function settingsWindowAlive() {
  return Boolean(settingsWindow && !settingsWindow.isDestroyed());
}
function messageBusy() {
  return Boolean(messagePopup && typeof messagePopup.isBusy === "function" && messagePopup.isBusy());
}
function hasVisibleSettings() {
  return settingsWindowAlive();
}
function clearNoWindowWatch() {
  clearTimeout(noWindowTimer);
  noWindowTimer = null;
}
function reportWindowsState() {
  if (!agentConnected) return;
  agentSend({
    type: "windows",
    lock: lockWindowAlive(),
    settings: settingsWindowAlive(),
    message: messageBusy(),
  });
}
function maybeQuitIfNoWindowsSoon() {
  setTimeout(() => {
    if (quitting) return;
    if (!lockWindowAlive() && !settingsWindowAlive() && !messageBusy()) app.quit();
  }, 80);
}
function broadcast(channel, payload) {
  for (const win of [lockWindow, settingsWindow]) {
    if (win && !win.isDestroyed()) {
      try { win.webContents.send(channel, payload); } catch (e) {}
    }
  }
}
function startPowerBlocker() {
  try {
    if (powerBlockerId == null) powerBlockerId = powerSaveBlocker.start("prevent-display-sleep");
  } catch (e) {}
}
function stopPowerBlocker() {
  try {
    if (powerBlockerId != null) {
      powerSaveBlocker.stop(powerBlockerId);
      powerBlockerId = null;
    }
  } catch (e) {}
}
function registerLockShortcuts() {
  const keys = ["Alt+F4", "Alt+Tab", "Super+D", "Super+Tab", "Ctrl+W", "F11"];
  for (const key of keys) {
    try { if (!globalShortcut.isRegistered(key)) globalShortcut.register(key, () => {}); } catch (e) {}
  }
}
function unregisterLockShortcuts() {
  try { globalShortcut.unregisterAll(); } catch (e) {}
}

function reassertFullscreenCover() {
  if (!lockWindowAlive() || !state.lock.locked) return;
  try {
    lockWindow.setFullScreen(false);
    clearTimeout(coverTimer);
    coverTimer = setTimeout(() => {
      if (!lockWindowAlive() || !state.lock.locked) return;
      if (hasVisibleSettings()) return;
      try {
        lockWindow.setFullScreen(true);
        if (state.prefs.keepFocus !== false) { lockWindow.focus(); lockWindow.moveTop(); }
        else lockWindow.showInactive();
      } catch (e) {}
    }, 180);
  } catch (e) {}
}

function syncLockWindowLevel() {
  if (!lockWindowAlive()) return;
  try {
    if (hasVisibleSettings()) lockWindow.setAlwaysOnTop(false);
    else lockWindow.setAlwaysOnTop(Boolean(state.prefs.alwaysOnTop), "screen-saver");
  } catch (e) {}
}

// ------------------------------------------------------------ lock window
function createLockWindow() {
  if (lockWindowAlive()) return;
  clearNoWindowWatch();
  const bounds = screen.getPrimaryDisplay().bounds;
  lockWindow = new BrowserWindow({
    x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height,
    frame: false, backgroundColor: "#060b18", show: false, skipTaskbar: true,
    fullscreen: false, autoHideMenuBar: true, resizable: false, minimizable: false,
    maximizable: false, title: "iLock",
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      additionalArguments: ["--ilock-page=lock"],
    },
  });
  lockWindow.setMenu(null);
  try { lockWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch (e) {}
  lockWindow.loadFile(LOCK_PAGE);

  lockWindow.once("ready-to-show", () => {
    if (!lockWindowAlive() || quitting) return;
    if (!state.lock.locked) { closeLockWindow(); return; }
    startPowerBlocker();
    try {
      if (hasVisibleSettings()) {
        lockWindow.setAlwaysOnTop(false);
        lockWindow.showInactive();
        lockWindow.setFullScreen(true);
        lockWindow.setSkipTaskbar(true);
        raiseSettingsAboveLock();
      } else {
        // The agent starts this process in the background. Going topmost for
        // an instant defeats Windows' foreground lock; the user's setting is
        // restored after the window has appeared.
        lockWindow.setAlwaysOnTop(true, "screen-saver");
        if (state.prefs.keepFocus === false) lockWindow.showInactive();
        else lockWindow.show();
        lockWindow.setFullScreen(true);
        if (state.prefs.keepFocus !== false) {
          lockWindow.focus();
          lockWindow.moveTop();
        }
        lockWindow.setSkipTaskbar(true);
        clearTimeout(topmostRevertTimer);
        topmostRevertTimer = setTimeout(() => {
          if (!lockWindowAlive() || !state.lock.locked) return;
          if (hasVisibleSettings()) return;
          try {
            lockWindow.setAlwaysOnTop(Boolean(state.prefs.alwaysOnTop), "screen-saver");
            if (state.prefs.alwaysOnTop) {
              if (state.prefs.keepFocus !== false) { lockWindow.focus(); lockWindow.moveTop(); }
            } else {
              reassertFullscreenCover();
            }
            if (state.prefs.keepFocus === false) lockWindow.blur();
          } catch (e) {}
        }, 700);
        registerLockShortcuts();
      }
    } catch (e) {}
    reportWindowsState();
  });

  lockWindow.on("focus", () => {
    if (state.lock.locked && !hasVisibleSettings()) registerLockShortcuts();
  });
  lockWindow.on("blur", () => {
    if (!state.lock.locked || state.prefs.keepFocus === false || hasVisibleSettings()) return;
    clearTimeout(lockBlurTimer);
    lockBlurTimer = setTimeout(() => {
      if (!lockWindowAlive() || !state.lock.locked || hasVisibleSettings() || quitting) return;
      if (lockWindow.isFocused()) return;
      try { lockWindow.focus(); lockWindow.moveTop(); } catch (e) {}
    }, 250);
  });
  lockWindow.on("close", (event) => {
    if (!quitting && state.lock.locked) event.preventDefault();
  });
  lockWindow.on("closed", () => {
    lockWindow = null;
    clearTimeout(topmostRevertTimer);
    clearTimeout(coverTimer);
    clearTimeout(lockBlurTimer);
    stopPowerBlocker();
    unregisterLockShortcuts();
    if (settingsWindowAlive()) {
      try { settingsWindow.setAlwaysOnTop(false); settingsWindow.setSkipTaskbar(false); } catch (e) {}
    }
    reportWindowsState();
    maybeQuitIfNoWindowsSoon();
  });
  lockWindow.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") return;
    const key = String(input.key || "").toLowerCase();
    const ctrl = input.control || input.meta;
    if (key === "f11" || key === "f5" || key === "f12" ||
        (ctrl && (key === "r" || (input.shift && key === "i")))) {
      event.preventDefault();
    }
  });
  lockWindow.webContents.on("will-navigate", (event) => event.preventDefault());
  lockWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  reportWindowsState();
}

function openLockWindow() {
  const existed = lockWindowAlive();
  if (!existed) createLockWindow();
  if (messagePopup && messageBusy()) messagePopup.closeAll();
  if (!lockWindowAlive()) return;
  if (existed && !hasVisibleSettings()) {
    try { lockWindow.show(); } catch (e) {}
  }
  reportWindowsState();
}

function closeLockWindow() {
  clearTimeout(topmostRevertTimer);
  clearTimeout(coverTimer);
  clearTimeout(lockBlurTimer);
  if (lockWindowAlive()) {
    const win = lockWindow;
    lockWindow = null;
    stopPowerBlocker();
    unregisterLockShortcuts();
    try { win.destroy(); } catch (e) {}
  }
  if (settingsWindowAlive()) {
    try { settingsWindow.setAlwaysOnTop(false); settingsWindow.setSkipTaskbar(false); } catch (e) {}
  }
  reportWindowsState();
  maybeQuitIfNoWindowsSoon();
}

function raiseSettingsAboveLock() {
  if (!state.lock.locked || !settingsWindowAlive()) return;
  const apply = () => {
    if (!state.lock.locked || !settingsWindowAlive()) return;
    if (lockWindowAlive()) { try { lockWindow.setAlwaysOnTop(false); } catch (e) {} }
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

// ------------------------------------------------------------ settings window
function openSettingsWindow() {
  clearNoWindowWatch();
  if (settingsWindowAlive()) {
    try {
      settingsWindow.show();
      if (state.lock.locked) raiseSettingsAboveLock();
      else { settingsWindow.focus(); }
    } catch (e) {}
    return;
  }
  settingsWindow = new BrowserWindow({
    width: 940, height: 700, minWidth: 760, minHeight: 560,
    title: "iLock 学生端设置", backgroundColor: "#0b1020", show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      additionalArguments: ["--ilock-page=settings"],
    },
  });
  settingsWindow.setMenu(null);
  settingsWindow.loadFile(SETTINGS_PAGE);
  settingsWindow.on("focus", () => { if (state.lock.locked) unregisterLockShortcuts(); });
  settingsWindow.once("ready-to-show", () => {
    if (!settingsWindowAlive()) return;
    if (state.lock.locked) {
      try {
        settingsWindow.setAlwaysOnTop(true, "screen-saver");
        settingsWindow.setSkipTaskbar(false);
      } catch (e) {}
      unregisterLockShortcuts();
    }
    try { settingsWindow.show(); } catch (e) {}
    if (state.lock.locked) raiseSettingsAboveLock();
    reportWindowsState();
  });
  settingsWindow.on("closed", () => {
    settingsWindow = null;
    clearTimeout(settingsRaiseTimer);
    if (state.lock.locked && lockWindowAlive() && !quitting) {
      syncLockWindowLevel();
      try {
        lockWindow.show();
        lockWindow.focus();
        lockWindow.moveTop();
      } catch (e) {}
      registerLockShortcuts();
    }
    reportWindowsState();
    maybeQuitIfNoWindowsSoon();
  });
  reportWindowsState();
}

// ------------------------------------------------------------ monet / wallpaper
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
      const res = await electronNet.fetch(url, { signal: AbortSignal.timeout(9000) });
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

function wallpaperDir() {
  const dir = path.join(DATA_DIR, "wallpapers");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function toFileUrl(filePath) {
  return "file:///" + filePath.replace(/\\/g, "/").replace(/ /g, "%20");
}

function copyWallpaper(src) {
  const ext = path.extname(src).toLowerCase();
  if (![".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp"].includes(ext)) {
    return { ok: false, error: "不支持的图片格式" };
  }
  if (!fs.existsSync(src)) return { ok: false, error: "文件不存在" };
  if (fs.statSync(src).size > 20 * 1024 * 1024) return { ok: false, error: "图片过大（最大 20 MB）" };
  const dir = wallpaperDir();
  const name = "wallpaper" + ext;
  const dest = path.join(dir, name);
  for (const f of fs.readdirSync(dir)) {
    if (f.startsWith("wallpaper.") && f !== name) {
      try { fs.unlinkSync(path.join(dir, f)); } catch (e) {}
    }
  }
  fs.copyFileSync(src, dest);
  return { ok: true, fileUrl: toFileUrl(dest) };
}

// ------------------------------------------------------------ IPC endpoints
function registerIpc() {
  ipcMain.handle("app:info", () => ({
    version: state.info.version || APP_VERSION,
    serverUrl: state.conn.serverUrl || state.info.serverUrl || "",
    connected: Boolean(state.conn.connected || state.info.connected),
    deviceId: state.info.deviceId || "",
    hostname: state.info.hostname || os.hostname(),
    username: state.info.username || system.getUsername(),
    isDev: IS_DEV,
    locked: Boolean(state.lock.locked),
    prefs: state.prefs,
    connState: state.conn.state || "",
    connError: state.conn.error || null,
  }));
  ipcMain.handle("network:status", () => getNetworkStatus());
  ipcMain.handle("lock:state", () => state.lock);
  ipcMain.handle("unlock:status", () => ({
    enabled: Boolean(state.config.unlockEnabled),
    durationMinutes: state.config.unlockDurationMinutes || 15,
    connected: Boolean(state.conn.connected),
    pinLength: state.config.unlockPinLength || 0,
  }));
  ipcMain.handle("unlock:attempt", async (event, password) => {
    try {
      const reply = await agentRequestRaw("unlock.attempt", { password: String(password || "") });
      if (reply && reply.result && typeof reply.result === "object") {
        if (reply.result.ok || reply.ok) return reply.result;
      }
      return { ok: false, error: (reply && (reply.error || (reply.result && reply.result.error))) || "解锁失败" };
    } catch (e) {
      return { ok: false, error: e.message || "解锁失败" };
    }
  });
  ipcMain.handle("unlock:request", async () => {
    try {
      const reply = await agentRequestRaw("unlock.request", {});
      if (reply && reply.result && typeof reply.result === "object") return reply.result;
      return { ok: false, error: (reply && reply.error) || "请求失败" };
    } catch (e) {
      return { ok: false, error: e.message || "请求失败" };
    }
  });
  ipcMain.handle("unlock:accident", async () => {
    try { return await agentResult("unlock.accident", {}); }
    catch (e) { return { ok: false, error: e.message || "操作失败" }; }
  });
  ipcMain.handle("prefs:get", () => state.prefs);
  ipcMain.handle("prefs:set", async (event, next) => {
    const normalized = presets.normalizePrefs(next || {});
    const saved = await agentResult("prefs.set", { prefs: normalized });
    state.prefs = presets.normalizePrefs(saved || normalized);
    syncLockWindowLevel();
    return state.prefs;
  });
  ipcMain.handle("prefs:reset", async () => {
    const normalized = presets.normalizePrefs({});
    const saved = await agentResult("prefs.set", { prefs: normalized });
    state.prefs = presets.normalizePrefs(saved || normalized);
    syncLockWindowLevel();
    return state.prefs;
  });
  ipcMain.handle("custom-text:set", async (event, text) => {
    const normalized = presets.normalizePrefs(Object.assign({}, state.prefs, { customText: String(text || "").slice(0, 60) }));
    const saved = await agentResult("prefs.set", { prefs: normalized });
    state.prefs = presets.normalizePrefs(saved || normalized);
    return state.prefs;
  });
  ipcMain.handle("settings:open", () => { openSettingsWindow(); return true; });
  ipcMain.handle("settings:request", () => { openSettingsWindow(); return true; });
  ipcMain.handle("settings:save", async (event, body) => {
    if (body && typeof body.prefs === "object") {
      const normalized = presets.normalizePrefs(body.prefs);
      try {
        const saved = await agentResult("prefs.set", { prefs: normalized });
        state.prefs = presets.normalizePrefs(saved || normalized);
        syncLockWindowLevel();
      } catch (e) {}
    }
    return { ok: true, prefs: state.prefs, serverUrl: state.conn.serverUrl || "" };
  });
  ipcMain.handle("messages:list", () => state.messages);
  ipcMain.handle("messages:dismiss", async (event, id) => {
    state.messages = state.messages.map((m) => (String(m.id) === String(id) ? Object.assign({}, m, { dismissed: true }) : m));
    try { return await agentResult("messages.dismiss", { id }); }
    catch (e) { return true; }
  });
  ipcMain.handle("messages:dismiss-all", async () => {
    try { return await agentResult("messages.dismiss-all", {}); }
    catch (e) { state.messages = []; return true; }
  });
  ipcMain.handle("toasts:list", () => state.toasts);
  ipcMain.handle("toasts:clear", async () => {
    try { return await agentResult("toasts.clear", {}); }
    catch (e) { state.toasts = []; return true; }
  });
  ipcMain.handle("system:shutdown", async () => {
    try { return await agentResult("system.shutdown", {}, 30000); }
    catch (e) { return { ok: false, error: e.message || "关机失败" }; }
  });
  ipcMain.handle("system:restart", async () => {
    try { return await agentResult("system.restart", {}, 30000); }
    catch (e) { return { ok: false, error: e.message || "重启失败" }; }
  });
  ipcMain.handle("system:start-apps", () => system.listStartApps());
  ipcMain.handle("system:launch-app", (event, appId) => system.launchApp(String(appId || "")));
  ipcMain.handle("window:close-settings", () => {
    if (settingsWindowAlive()) {
      try { settingsWindow.close(); } catch (e) {}
    }
    return true;
  });
  ipcMain.handle("window:set-ignore-mouse", (event, ignore) => {
    if (lockWindowAlive()) {
      try {
        if (ignore) lockWindow.setIgnoreMouseEvents(true, { forward: true });
        else lockWindow.setIgnoreMouseEvents(false);
      } catch (e) {}
    }
    return true;
  });
  ipcMain.handle("window:set-cursor-events", (event, enabled) => {
    if (lockWindowAlive()) {
      try { lockWindow.setIgnoreMouseEvents(!enabled); } catch (e) {}
    }
    return true;
  });
  ipcMain.handle("window:set-always-on-top", async (event, value) => {
    const normalized = presets.normalizePrefs(Object.assign({}, state.prefs, { alwaysOnTop: Boolean(value) }));
    try {
      const saved = await agentResult("prefs.set", { prefs: normalized });
      state.prefs = presets.normalizePrefs(saved || normalized);
      syncLockWindowLevel();
    } catch (e) {}
    return state.prefs;
  });
  ipcMain.handle("connection:reconnect", async () => {
    try { await agentResult("connection.reconnect", {}); return { ok: true }; }
    catch (e) { return { ok: false, error: e.message || "重连失败" }; }
  });
  ipcMain.handle("connection:set-server", async (event, url, enrollmentKey) => {
    try {
      const result = await agentResult("connection.set-server", {
        serverUrl: String(url || ""),
        enrollmentKey: String(enrollmentKey || ""),
      });
      if (result && result.serverUrl) {
        state.info.serverUrl = result.serverUrl;
        state.conn.serverUrl = result.serverUrl;
      }
      return result && typeof result === "object" ? result : { ok: true };
    } catch (e) {
      return { ok: false, error: e.message || "保存服务器地址失败" };
    }
  });
  ipcMain.handle("wallpaper:pick-local", async () => {
    const res = await dialog.showOpenDialog(settingsWindowAlive() ? settingsWindow : lockWindowAlive() ? lockWindow : undefined, {
      title: "选择壁纸图片",
      properties: ["openFile"],
      filters: [{ name: "图片", extensions: ["jpg", "jpeg", "png", "webp", "gif", "bmp"] }],
    });
    if (res.canceled || !res.filePaths || !res.filePaths.length) return { ok: false, canceled: true };
    try {
      return copyWallpaper(res.filePaths[0]);
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
  ipcMain.handle("wallpaper:import-file", (event, filePath) => {
    try {
      if (!filePath || typeof filePath !== "string") return { ok: false, error: "无效文件" };
      return copyWallpaper(filePath);
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
  ipcMain.handle("wallpaper:monet-seed", async (event, wallpaper) => extractMonetSeed(wallpaper));
  ipcMain.handle("autostart:set", () => ({
    ok: false,
    error: "开机启动由 iLock 后台服务管理，学生端不需要设置",
  }));
  ipcMain.handle("autostart:get", () => ({ enabled: true }));
}

// ------------------------------------------------------------ startup / teardown
app.on("before-quit", () => {
  quitting = true;
  clearTimeout(agentRetryTimer);
  clearTimeout(agentGiveUpTimer);
  clearTimeout(noWindowTimer);
  clearTimeout(topmostRevertTimer);
  clearTimeout(settingsRaiseTimer);
  clearTimeout(coverTimer);
  clearTimeout(lockBlurTimer);
  try { if (messagePopup) messagePopup.destroy(); } catch (e) {}
  unregisterLockShortcuts();
  stopPowerBlocker();
  try {
    if (agentSocket) {
      agentSocket.end();
      agentSocket.destroy();
    }
  } catch (e) {}
});

app.on("window-all-closed", () => {
  if (quitting) return;
  if (messageBusy()) return;
  reportWindowsState();
  app.quit();
});

app.whenReady().then(() => {
  if (gotInstanceLock) {
    registerIpc();
    messagePopup = new MessagePopup({
      preload: PRELOAD_PATH,
      getAlwaysOnTop: () => Boolean(state.prefs.alwaysOnTop),
      onClosed: () => {
        reportWindowsState();
        maybeQuitIfNoWindowsSoon();
      },
    });
    startAgentBridge();
  }
}).catch((e) => {
  try { dialog.showErrorBox("iLock", `启动失败：${e.message || e}`); } catch (err) {}
  app.quit();
});

app.on("will-quit", () => {
  unregisterLockShortcuts();
  stopPowerBlocker();
});
