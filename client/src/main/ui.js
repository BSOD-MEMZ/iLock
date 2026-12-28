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
  dialog, nativeImage, nativeTheme, net: electronNet,
} = require("electron");
const path = require("path");
const fs = require("fs");
const os = require("os");
const nodeNet = require("net");
const crypto = require("crypto");
const { fileURLToPath, pathToFileURL } = require("url");

const presets = require("../shared/presets");
const { getNetworkStatus } = require("./network");
const { MessagePopup } = require("./messagePopup");
const { ToastCapture } = require("./toast");
const { SmtcMedia } = require("./smtc");
const { WeatherService } = require("./weather");
const sharedWeather = require("../shared/weather");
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
const CONFIRM_PAGE = path.join(RENDERER_DIR, "confirm.html");
const DATA_DIR = path.join(app.getPath("appData"), "iLockClient");
const POLICY_FILE = path.join(DATA_DIR, "policy.json");
const TOAST_HIDDEN_FILE = path.join(DATA_DIR, "toast-hidden.json");

const state = {
  info: {},
  conn: { state: "unconfigured", connected: false, serverUrl: "", error: null },
  lock: { locked: false, source: "none" },
  config: { unlockEnabled: false, unlockDurationMinutes: 15, unlockPinLength: 0 },
  // Administrator policy pushed through the agent. `prefs` stays the student's
  // own saved prefs; renderers overlay a global wallpaper on top of them.
  policy: { personalizationLocked: false, globalWallpaper: null },
  prefs: presets.normalizePrefs({}),
  messages: [],
  toasts: [],
  media: { sessions: [], currentId: null, available: true, audio: { available: false, volume: 0, muted: false } },
  weather: { location: { ...sharedWeather.DEFAULT_LOCATION }, status: "loading", current: null, error: null, updatedAt: 0 },
};
let messagesInitialized = false;

let lockWindow = null;
let settingsWindow = null;
let confirmWindow = null;
let messagePopup = null;
let toastCapture = null;
let smtcMedia = null;
let weatherService = null;
let quitting = false;
let lockWindowReady = false;
let uiPingTimer = null;
let lockUnresponsiveTimer = null;
const monetSeedCache = new Map();
const rendererCrashHistory = new Map();

let topmostRevertTimer = null;
let settingsRaiseTimer = null;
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
        if (Array.isArray(state.conn.serverUrls)) state.info.serverUrls = state.conn.serverUrls;
        if (typeof state.conn.connectedServerUrl === "string") {
          state.info.connectedServerUrl = state.conn.connectedServerUrl;
        }
      }
      broadcast("conn:state", state.conn);
      if (state.policy.globalWallpaper && state.conn.serverUrl &&
          !resolveGlobalWallpaperFile(state.policy.globalWallpaper)) {
        downloadGlobalWallpaper(state.policy.globalWallpaper).catch(() => {});
      }
      break;
    case "lock": {
      const next = msg.data && typeof msg.data === "object" ? msg.data : {};
      state.lock = next;
      setPolicyFromServerLock(next);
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
      syncWeatherLocation();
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
      // The resident agent has no notification-database capture by design.
      // Prefer the Electron-side WPN reader; only fall back to the agent's
      // snapshot on platforms where Windows notifications do not exist.
      if (!toastCapture || toastCapture.unavailable) {
        state.toasts = Array.isArray(msg.data) ? msg.data : [];
        broadcast("toasts:updated", state.toasts);
      }
      break;
    case "open":
      if (msg.target === "lock") openLockWindow();
      else if (msg.target === "settings") openSettingsWindow();
      else if (msg.target === "exit-confirm") openExitConfirmWindow();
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
    case "unlock-request:decision":
      if (lockWindowAlive()) {
        try { lockWindow.webContents.send("unlock-request:decision", msg.data || {}); } catch (e) {}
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
    clearInterval(uiPingTimer);
    uiPingTimer = setInterval(() => {
      if (agentConnected) agentSend({ type: "ui-ping", t: Date.now() });
    }, 2000);
    clearNoWindowWatch();
    noWindowTimer = setTimeout(() => {
      if (quitting) return;
      if (!lockWindowAlive() && !settingsWindowAlive() && !confirmWindowAlive() && !messageBusy()) app.quit();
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
    clearInterval(uiPingTimer);
    uiPingTimer = null;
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

// ------------------------------------------------------------ admin policy
const PERSONALIZATION_KEYS = [
  "wallpaper", "wallpaperRev", "wallpaperBlur", "wallpaperDim", "theme", "accent",
  "glass", "showSeconds", "clock24", "customText", "widgets",
];
let globalWallpaperSeq = 0;

function clonePolicy() {
  return JSON.parse(JSON.stringify(state.policy));
}
function broadcastPolicy() {
  broadcast("policy:updated", clonePolicy());
}
function cleanVersion(value) {
  return String(value || "current").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80) || "current";
}
function globalWallpaperCachePath(gw) {
  let ext = path.extname(String((gw && gw.filename) || "")).toLowerCase();
  if (![".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"].includes(ext)) ext = ".img";
  return path.join(wallpaperDir(), `global-${cleanVersion(gw && gw.version)}${ext}`);
}
function normalizeGlobalWallpaper(raw) {
  if (!raw || typeof raw !== "object") return null;
  const version = String(raw.version || "");
  const url = String(raw.url || "");
  if (!version || !url) return null;
  return {
    version,
    url,
    filename: String(raw.filename || "global-wallpaper"),
    name: String(raw.name || ""),
    fileUrl: null,
  };
}
function resolveGlobalWallpaperFile(gw) {
  const dest = globalWallpaperCachePath(gw);
  try {
    const stat = fs.statSync(dest);
    if (stat.isFile() && stat.size > 0) return dest;
  } catch (e) {}
  return null;
}
function loadPolicyCache() {
  try {
    const raw = JSON.parse(fs.readFileSync(POLICY_FILE, "utf8"));
    state.policy.personalizationLocked = Boolean(raw && raw.personalizationLocked);
    const gw = normalizeGlobalWallpaper(raw && raw.globalWallpaper);
    const dest = gw ? resolveGlobalWallpaperFile(gw) : null;
    if (gw && dest) {
      gw.fileUrl = toFileUrl(dest);
      state.policy.globalWallpaper = gw;
    } else {
      state.policy.globalWallpaper = null;
    }
  } catch (e) {
    state.policy = { personalizationLocked: false, globalWallpaper: null };
  }
}
function persistPolicy() {
  try {
    const gw = state.policy.globalWallpaper;
    const saved = {
      personalizationLocked: Boolean(state.policy.personalizationLocked),
      globalWallpaper: gw ? {
        version: gw.version, url: gw.url, filename: gw.filename, name: gw.name || "",
      } : null,
      savedAt: new Date().toISOString(),
    };
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(POLICY_FILE, JSON.stringify(saved, null, 2), "utf8");
  } catch (e) {}
}
async function downloadGlobalWallpaper(gw) {
  const seq = ++globalWallpaperSeq;
  const dest = globalWallpaperCachePath(gw);
  let url = String(gw.url || "");
  if (!/^https?:\/\//i.test(url)) {
    const base = String(state.conn.serverUrl || state.info.serverUrl || "").replace(/\/+$/, "");
    if (!base) return false;
    url = base + (url.startsWith("/") ? url : "/" + url);
  }
  try {
    const res = await electronNet.fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    if (!bytes.length || bytes.length > 20 * 1024 * 1024) throw new Error("invalid size");
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const temp = dest + ".tmp";
    fs.writeFileSync(temp, bytes);
    try { fs.rmSync(dest, { force: true }); } catch (e) {}
    fs.renameSync(temp, dest);
    if (seq !== globalWallpaperSeq) return false;
    const current = state.policy.globalWallpaper;
    if (!current || current.version !== gw.version || current.url !== gw.url) {
      try { fs.rmSync(dest, { force: true }); } catch (e) {}
      return false;
    }
    current.fileUrl = toFileUrl(dest);
    for (const f of fs.readdirSync(path.dirname(dest))) {
      if (f.startsWith("global-") && f !== path.basename(dest)) {
        try { fs.unlinkSync(path.join(path.dirname(dest), f)); } catch (e) {}
      }
    }
    persistPolicy();
    broadcastPolicy();
    return true;
  } catch (e) {
    if (seq === globalWallpaperSeq) console.warn("[policy] global wallpaper download failed:", e.message || e);
    return false;
  }
}
function setPolicyFromServerLock(lock) {
  if (!lock || lock.serverConfigSynced !== true) return;
  const nextLocked = Boolean(lock.lockPersonalization);
  const nextGw = normalizeGlobalWallpaper(lock.globalWallpaper);
  const prevGw = state.policy.globalWallpaper;
  const sameGw = (!nextGw && !prevGw) || (nextGw && prevGw &&
    nextGw.version === prevGw.version && nextGw.url === prevGw.url &&
    nextGw.filename === prevGw.filename && nextGw.name === prevGw.name);
  let changed = nextLocked !== state.policy.personalizationLocked;
  state.policy.personalizationLocked = nextLocked;
  if (!sameGw) {
    changed = true;
    if (!nextGw) {
      state.policy.globalWallpaper = null;
      try {
        for (const f of fs.readdirSync(wallpaperDir())) {
          if (f.startsWith("global-")) fs.unlinkSync(path.join(wallpaperDir(), f));
        }
      } catch (e) {}
    } else {
      const cached = resolveGlobalWallpaperFile(nextGw);
      if (cached) nextGw.fileUrl = toFileUrl(cached);
      else if (prevGw && prevGw.fileUrl) nextGw.fileUrl = prevGw.fileUrl; // keep old frame until the new one lands
      state.policy.globalWallpaper = nextGw;
      if (!cached) downloadGlobalWallpaper(nextGw).catch(() => {});
    }
  } else if (nextGw && !resolveGlobalWallpaperFile(nextGw)) {
    // The target cache file may still be missing when the previous fallback
    // frame was kept during a failed download; retry on later server events.
    downloadGlobalWallpaper(nextGw).catch(() => {});
  }
  if (changed) {
    persistPolicy();
    broadcastPolicy();
  }
}
function enforceAdminPolicy(next, previous) {
  const out = presets.normalizePrefs(next);
  const current = presets.normalizePrefs(previous);
  if (state.policy.personalizationLocked) {
    for (const key of PERSONALIZATION_KEYS) out[key] = JSON.parse(JSON.stringify(current[key]));
  }
  if (state.policy.globalWallpaper) {
    // Keep the student's own wallpaper choice in prefs.json; the overlay is
    // applied by the renderers so removing the global wallpaper restores it.
    out.wallpaper = current.wallpaper;
    out.wallpaperRev = current.wallpaperRev;
  }
  return out;
}

// ------------------------------------------------------------ window helpers
function lockWindowAlive() {
  return Boolean(lockWindow && !lockWindow.isDestroyed());
}
function settingsWindowAlive() {
  return Boolean(settingsWindow && !settingsWindow.isDestroyed());
}
function confirmWindowAlive() {
  return Boolean(confirmWindow && !confirmWindow.isDestroyed());
}
function messageBusy() {
  return Boolean(messagePopup && typeof messagePopup.isBusy === "function" && messagePopup.isBusy());
}
function hasVisibleSettings() {
  return settingsWindowAlive();
}
function raiseConfirmAboveLock() {
  if (!confirmWindowAlive()) return;
  try {
    confirmWindow.setAlwaysOnTop(true, "screen-saver");
    confirmWindow.show();
    confirmWindow.focus();
    confirmWindow.moveTop();
  } catch (e) {}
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
    lockReady: Boolean(lockWindowAlive() && lockWindowReady),
    settings: settingsWindowAlive(),
    message: messageBusy(),
    confirm: confirmWindowAlive(),
  });
}

// A renderer crash used to leave an invisible/blank full-screen lock window
// while the agent kept the taskbar hidden. Reload a few times; if it keeps
// dying, exit so the agent can start a fresh UI process. The agent also has a
// taskbar watchdog for a main process that hangs instead of exiting.
function recoverWindowRenderer(win, key) {
  if (!win || win.isDestroyed() || quitting) return;
  if (key === "lock") {
    lockWindowReady = false;
    clearTimeout(lockUnresponsiveTimer);
    reportWindowsState();
  }
  const now = Date.now();
  const recent = (rendererCrashHistory.get(key) || []).filter((t) => now - t < 60000);
  if (recent.length && now - recent[recent.length - 1] < 500) return;
  recent.push(now);
  rendererCrashHistory.set(key, recent);
  const fatal = key === "lock";
  if (recent.length >= (fatal ? 3 : 5)) {
    rendererCrashHistory.delete(key);
    if (fatal) {
      console.error("[iLock] lock renderer keeps crashing; restarting UI process");
      app.quit();
    } else {
      try { win.destroy(); } catch (e) {}
    }
    return;
  }
  setTimeout(() => {
    if (quitting || win.isDestroyed()) return;
    try { win.webContents.reload(); } catch (e) {}
  }, 400);
}

function attachRendererRecovery(win, key) {
  win.webContents.on("render-process-gone", (event, details) => {
    console.error(`[iLock] ${key} renderer gone:`, details && details.reason, details && details.exitCode);
    recoverWindowRenderer(win, key);
  });
  win.webContents.on("did-fail-load", (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return;
    console.error(`[iLock] ${key} load failed:`, errorCode, errorDescription);
    recoverWindowRenderer(win, key);
  });
}

function attachLockRendererWatch(win) {
  attachRendererRecovery(win, "lock");
  win.webContents.on("unresponsive", () => {
    if (quitting) return;
    clearTimeout(lockUnresponsiveTimer);
    lockUnresponsiveTimer = setTimeout(() => {
      if (quitting || win.isDestroyed()) return;
      console.error("[iLock] lock screen became unresponsive; reloading");
      recoverWindowRenderer(win, "lock");
    }, 3000);
  });
  win.webContents.on("responsive", () => clearTimeout(lockUnresponsiveTimer));
  win.on("closed", () => clearTimeout(lockUnresponsiveTimer));
}
function maybeQuitIfNoWindowsSoon() {
  setTimeout(() => {
    if (quitting) return;
    if (!lockWindowAlive() && !settingsWindowAlive() && !confirmWindowAlive() && !messageBusy()) app.quit();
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

function reassertLockCover() {
  if (!lockWindowAlive() || !state.lock.locked) return;
  try {
    // The window is borderless and sized exactly to the display. The native
    // agent hides the taskbar while locked, so a non-topmost window can cover
    // the whole screen without being forced above ClassIsland-like topmost
    // apps. Native fullscreen is deliberately avoided: on Windows it leaves
    // the taskbar visible unless the window is also topmost.
    lockWindow.setBounds(screen.getPrimaryDisplay().bounds);
    if (state.prefs.keepFocus !== false) { lockWindow.focus(); lockWindow.moveTop(); }
    else lockWindow.showInactive();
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
let lastAudioKey = "";
function audioKeyOf(audio) {
  const a = audio && typeof audio === "object" ? audio : {};
  return `${Boolean(a.available)}|${Number(a.volume) || 0}|${Boolean(a.muted)}`;
}
function weatherLocationFromPrefs(prefs) {
  return sharedWeather.normalizeLocation({
    name: prefs && prefs.weatherCity,
    latitude: prefs && prefs.weatherLatitude,
    longitude: prefs && prefs.weatherLongitude,
  });
}
function syncWeatherLocation() {
  if (!weatherService) return;
  weatherService.setLocation(weatherLocationFromPrefs(state.prefs));
}
function createWeatherService() {
  if (weatherService) return weatherService;
  weatherService = new WeatherService({
    cachePath: path.join(DATA_DIR, "weather-cache.json"),
    location: weatherLocationFromPrefs(state.prefs),
    onUpdate: (snapshot) => {
      state.weather = snapshot;
      broadcast("weather:updated", snapshot);
    },
  });
  state.weather = weatherService.getState();
  return weatherService;
}
function startMediaCapture() {
  if (!smtcMedia) {
    smtcMedia = new SmtcMedia({
      helperPath: path.join(DATA_DIR, "smtc-helper.ps1"),
      artDir: path.join(DATA_DIR, "media-art"),
      onUpdate: (snapshot) => {
        state.media = snapshot;
        const audio = snapshot && snapshot.audio ? snapshot.audio : { available: false, volume: 0, muted: false };
        const key = audioKeyOf(audio);
        if (key !== lastAudioKey) {
          lastAudioKey = key;
          broadcast("audio:updated", audio);
        }
        if (!lockWindowAlive()) return;
        try { lockWindow.webContents.send("media:updated", snapshot); } catch (e) {}
      },
    });
  }
  smtcMedia.start();
}

function stopMediaCapture() {
  if (smtcMedia) smtcMedia.stop();
  state.media = smtcMedia
    ? smtcMedia.getState()
    : { sessions: [], currentId: null, available: false, audio: { available: false, volume: 0, muted: false } };
  lastAudioKey = "";
}

function createLockWindow() {
  if (lockWindowAlive()) return;
  clearNoWindowWatch();
  lockWindowReady = false;
  const bounds = screen.getPrimaryDisplay().bounds;
  startMediaCapture();
  if (toastCapture) toastCapture.refresh();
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
  attachLockRendererWatch(lockWindow);
  lockWindow.loadFile(LOCK_PAGE);

  lockWindow.once("ready-to-show", () => {
    if (!lockWindowAlive() || quitting) return;
    if (!state.lock.locked) { closeLockWindow(); return; }
    startPowerBlocker();
    try {
      if (hasVisibleSettings()) {
        lockWindow.setAlwaysOnTop(false);
        lockWindow.setBounds(bounds);
        lockWindow.showInactive();
        lockWindow.setSkipTaskbar(true);
        raiseSettingsAboveLock();
      } else {
        // The agent starts this process in the background. Going topmost for
        // an instant defeats Windows' foreground lock; the user's setting is
        // restored after the window has appeared.
        lockWindow.setAlwaysOnTop(true, "screen-saver");
        lockWindow.setBounds(bounds);
        if (state.prefs.keepFocus === false) lockWindow.showInactive();
        else lockWindow.show();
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
              reassertLockCover();
            }
            if (state.prefs.keepFocus === false) lockWindow.blur();
          } catch (e) {}
        }, 700);
        registerLockShortcuts();
      }
    } catch (e) {}
    // A password confirmation opened while the lock screen was active must
    // stay above it (its modal window is topmost).
    raiseConfirmAboveLock();
    reportWindowsState();
  });

  lockWindow.on("focus", () => {
    if (state.lock.locked && !hasVisibleSettings() && !confirmWindowAlive()) registerLockShortcuts();
  });
  lockWindow.on("blur", () => {
    if (!state.lock.locked || state.prefs.keepFocus === false || hasVisibleSettings() ||
        confirmWindowAlive()) return;
    clearTimeout(lockBlurTimer);
    lockBlurTimer = setTimeout(() => {
      if (!lockWindowAlive() || !state.lock.locked || hasVisibleSettings() ||
          confirmWindowAlive() || quitting) return;
      if (lockWindow.isFocused()) return;
      try { lockWindow.focus(); lockWindow.moveTop(); } catch (e) {}
    }, 250);
  });
  lockWindow.on("close", (event) => {
    if (!quitting && state.lock.locked) event.preventDefault();
  });
  lockWindow.on("closed", () => {
    lockWindow = null;
    lockWindowReady = false;
    clearTimeout(lockUnresponsiveTimer);
    clearTimeout(topmostRevertTimer);
    clearTimeout(lockBlurTimer);
    stopPowerBlocker();
    unregisterLockShortcuts();
    stopMediaCapture();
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

// ------------------------------------------------------------ exit confirmation
// Tray "退出 iLock" and other high-risk actions are confirmed here, never by
// the resident agent. The password is verified by the server through the
// agent, which also records a notify-level event for the administrator.
function openExitConfirmWindow() {
  clearNoWindowWatch();
  if (confirmWindowAlive()) {
    raiseConfirmAboveLock();
    reportWindowsState();
    return;
  }
  confirmWindow = new BrowserWindow({
    width: 440, height: 372,
    resizable: false, minimizable: false, maximizable: false, frame: false,
    show: false, title: "退出 iLock",
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#141218" : "#FEF7FF",
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      additionalArguments: ["--ilock-page=confirm"],
    },
  });
  confirmWindow.setMenu(null);
  attachRendererRecovery(confirmWindow, "confirm");
  confirmWindow.loadFile(CONFIRM_PAGE);
  try { confirmWindow.setAlwaysOnTop(true, "screen-saver"); } catch (e) {}
  confirmWindow.once("ready-to-show", () => {
    if (!confirmWindowAlive() || quitting) return;
    try {
      confirmWindow.center();
      confirmWindow.show();
      confirmWindow.focus();
      confirmWindow.moveTop();
    } catch (e) {}
    reportWindowsState();
  });
  confirmWindow.webContents.on("will-navigate", (event) => event.preventDefault());
  confirmWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  confirmWindow.on("closed", () => {
    confirmWindow = null;
    if (!quitting && agentConnected) {
      // Closing the dialog without the explicit Cancel RPC (X button / crash)
      // must release the agent's pending exit prompt.
      agentRequestRaw("security.cancel", { action: "exit" }).catch(() => {});
    }
    // Return focus to the lock screen if it is still required, unless a
    // settings window now owns the foreground.
    if (!quitting && state.lock.locked && lockWindowAlive() && !settingsWindowAlive()) {
      try { lockWindow.show(); lockWindow.focus(); lockWindow.moveTop(); registerLockShortcuts(); } catch (e) {}
    }
    reportWindowsState();
    maybeQuitIfNoWindowsSoon();
  });
  reportWindowsState();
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
  attachRendererRecovery(settingsWindow, "settings");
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
  return pathToFileURL(filePath).href;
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
  ipcMain.on("lock:ready", (event) => {
    if (!lockWindowAlive() || event.sender !== lockWindow.webContents) return;
    if (lockWindowReady) return;
    lockWindowReady = true;
    reportWindowsState();
  });
  ipcMain.handle("app:info", () => ({
    version: state.info.version || APP_VERSION,
    serverUrl: state.info.serverUrl || state.conn.serverUrl || "",
    serverUrls: Array.isArray(state.info.serverUrls) ? state.info.serverUrls
      : (Array.isArray(state.conn.serverUrls) ? state.conn.serverUrls : []),
    connectedServerUrl: state.conn.connectedServerUrl || state.info.connectedServerUrl || "",
    connected: Boolean(state.conn.connected || state.info.connected),
    everConnected: state.info.everConnected,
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
  // Read-only lock-screen password check for the settings Connection tab.
  // Unlike unlock:attempt it never unlocks the device or records an event; the
  // agent only forwards {password} to the server's unlock:verify handler.
  ipcMain.handle("unlock:verify", async (event, password) => {
    try {
      const result = await agentResult("unlock.verify", { password: String(password || "") });
      if (result && typeof result === "object") {
        return result.ok ? { ok: true } : { ok: false, error: result.error || "验证失败" };
      }
      return { ok: false, error: "验证失败" };
    } catch (e) {
      return { ok: false, error: (e && e.message) || "验证失败" };
    }
  });
  ipcMain.handle("unlock:request", async (event, reason) => {
    const text = String(reason || "").trim().slice(0, 160);
    try {
      const reply = await agentRequestRaw("unlock.request", text ? { reason: text } : {});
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
    const normalized = enforceAdminPolicy(next || {}, state.prefs);
    const saved = await agentResult("prefs.set", { prefs: normalized });
    state.prefs = enforceAdminPolicy(saved || normalized, normalized);
    syncLockWindowLevel();
    syncWeatherLocation();
    broadcast("prefs:updated", state.prefs);
    return state.prefs;
  });
  ipcMain.handle("prefs:reset", async () => {
    const normalized = enforceAdminPolicy(presets.normalizePrefs({}), state.prefs);
    const saved = await agentResult("prefs.set", { prefs: normalized });
    state.prefs = enforceAdminPolicy(saved || normalized, normalized);
    syncLockWindowLevel();
    syncWeatherLocation();
    broadcast("prefs:updated", state.prefs);
    return state.prefs;
  });
  ipcMain.handle("custom-text:set", async (event, text) => {
    const normalized = enforceAdminPolicy(
      Object.assign({}, state.prefs, { customText: String(text || "").slice(0, 60) }),
      state.prefs,
    );
    const saved = await agentResult("prefs.set", { prefs: normalized });
    state.prefs = enforceAdminPolicy(saved || normalized, normalized);
    broadcast("prefs:updated", state.prefs);
    return state.prefs;
  });
  ipcMain.handle("settings:open", () => { openSettingsWindow(); return true; });
  ipcMain.handle("settings:request", () => { openSettingsWindow(); return true; });
  ipcMain.handle("settings:save", async (event, body) => {
    if (body && typeof body.prefs === "object") {
      const normalized = enforceAdminPolicy(body.prefs, state.prefs);
      try {
        const saved = await agentResult("prefs.set", { prefs: normalized });
        state.prefs = enforceAdminPolicy(saved || normalized, normalized);
        syncLockWindowLevel();
        syncWeatherLocation();
        broadcast("prefs:updated", state.prefs);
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
  ipcMain.handle("toasts:dismiss", async (event, id) => {
    if (!toastCapture) return { ok: false, removed: false };
    return toastCapture.dismiss(String(id || ""));
  });
  ipcMain.handle("toasts:clear", async () => {
    if (toastCapture) toastCapture.clear();
    state.toasts = [];
    try { return await agentResult("toasts.clear", {}); }
    catch (e) { return true; }
  });
  ipcMain.handle("media:list", () => state.media);
  ipcMain.handle("media:command", async (event, command) => {
    if (!smtcMedia) return { ok: false, error: "媒体服务尚未就绪" };
    return smtcMedia.command(command && typeof command === "object" ? command : {});
  });
  ipcMain.handle("audio:get", () => (state.media && state.media.audio) ||
    { available: false, volume: 0, muted: false });
  ipcMain.handle("audio:set-volume", async (event, percent) => {
    if (!smtcMedia) return { ok: false, error: "音量服务尚未就绪" };
    return smtcMedia.command({ action: "audio-volume", value: Number(percent) });
  });
  ipcMain.handle("audio:set-mute", async (event, muted) => {
    if (!smtcMedia) return { ok: false, error: "音量服务尚未就绪" };
    return smtcMedia.command({ action: "audio-mute", muted: Boolean(muted) });
  });
  ipcMain.handle("weather:get", () => (weatherService ? weatherService.getState() : state.weather));
  ipcMain.handle("weather:search", async (event, query) => {
    if (!weatherService) return { ok: false, error: "天气服务尚未就绪" };
    return weatherService.search(query);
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
  // Password-gated tray exit. The agent sends action:authorize to the server
  // (which records the admin alert) and only then starts the exit sequence.
  ipcMain.handle("security:confirm-exit", async (event, password) => {
    try {
      const reply = await agentRequestRaw("security.confirm", {
        action: "exit", password: String(password || ""),
      }, 15000);
      if (reply && (reply.ok === true || (reply.result && reply.result.ok === true))) return { ok: true };
      return {
        ok: false,
        error: (reply && (reply.error || (reply.result && reply.result.error))) || "验证失败，请稍后再试",
      };
    } catch (e) {
      return { ok: false, error: (e && e.message) || "验证失败，请稍后再试" };
    }
  });
  ipcMain.handle("security:cancel-exit", async () => {
    try { return await agentResult("security.cancel", { action: "exit" }); }
    catch (e) { return { ok: false, error: (e && e.message) || "操作失败" }; }
  });
  ipcMain.handle("window:close-confirm", () => {
    if (confirmWindowAlive()) {
      try { confirmWindow.close(); } catch (e) {}
    }
    return true;
  });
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
    const normalized = enforceAdminPolicy(
      Object.assign({}, state.prefs, { alwaysOnTop: Boolean(value) }),
      state.prefs,
    );
    try {
      const saved = await agentResult("prefs.set", { prefs: normalized });
      state.prefs = enforceAdminPolicy(saved || normalized, normalized);
      syncLockWindowLevel();
      broadcast("prefs:updated", state.prefs);
    } catch (e) {}
    return state.prefs;
  });
  ipcMain.handle("policy:get", () => clonePolicy());
  ipcMain.handle("connection:reconnect", async () => {
    try { await agentResult("connection.reconnect", {}); return { ok: true }; }
    catch (e) { return { ok: false, error: e.message || "重连失败" }; }
  });
  ipcMain.handle("connection:set-server", async (event, urls) => {
    try {
      const source = Array.isArray(urls) ? urls : [urls];
      const list = [];
      for (const item of source) {
        for (const line of String(item == null ? "" : item).split(/\r?\n/)) {
          const value = line.trim();
          if (value) list.push(value);
        }
      }
      // Include the legacy primary field so an older agent (which only knows
      // serverUrl) can still save the first address during a mixed-version run.
      const result = await agentResult("connection.set-server", {
        serverUrls: list,
        serverUrl: list[0] || "",
      });
      if (result && Array.isArray(result.serverUrls)) {
        state.info.serverUrls = result.serverUrls;
        state.conn.serverUrls = result.serverUrls;
      }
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
  clearInterval(uiPingTimer);
  uiPingTimer = null;
  clearTimeout(lockUnresponsiveTimer);
  clearTimeout(agentRetryTimer);
  clearTimeout(agentGiveUpTimer);
  clearTimeout(noWindowTimer);
  clearTimeout(topmostRevertTimer);
  clearTimeout(settingsRaiseTimer);
  clearTimeout(lockBlurTimer);
  try { if (toastCapture) toastCapture.stop(); } catch (e) {}
  try { if (smtcMedia) smtcMedia.stop(); } catch (e) {}
  try { if (weatherService) weatherService.stop(); } catch (e) {}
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
    loadPolicyCache();
    registerIpc();
    // Capture Windows notification-center toasts in the UI process. The
    // native agent stays free of this feature; starting the capture here lets
    // the lock screen show the current notification center immediately and
    // follow new toasts while it stays open.
    toastCapture = new ToastCapture({
      hiddenFile: TOAST_HIDDEN_FILE,
      onItems: (items) => {
        state.toasts = Array.isArray(items) ? items : [];
        broadcast("toasts:updated", state.toasts);
      },
    });
    toastCapture.init();
    const weather = createWeatherService();
    syncWeatherLocation();
    weather.start();
    messagePopup = new MessagePopup({
      preload: PRELOAD_PATH,
      onClosed: () => {
        reportWindowsState();
        maybeQuitIfNoWindowsSoon();
      },
    });
    const refitLockWindow = () => {
      if (!lockWindowAlive() || !state.lock.locked) return;
      try { lockWindow.setBounds(screen.getPrimaryDisplay().bounds); } catch (e) {}
    };
    screen.on("display-metrics-changed", refitLockWindow);
    screen.on("display-added", refitLockWindow);
    screen.on("display-removed", refitLockWindow);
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
