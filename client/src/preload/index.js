"use strict";
/** Preload for all iLock renderer pages. Exposes a narrow, validated API. */
const { contextBridge, ipcRenderer } = require("electron");

const PAGE = (() => {
  const arg = process.argv.find((a) => a.startsWith("--ilock-page="));
  return arg ? arg.split("=")[1] : "lock";
})();

function subscribe(channel, handler) {
  const wrapped = (event, payload) => handler(payload);
  ipcRenderer.on(channel, wrapped);
  return () => ipcRenderer.removeListener(channel, wrapped);
}

const api = {
  page: PAGE,
  app: {
    info: () => ipcRenderer.invoke("app:info"),
    onUpdated: (handler) => subscribe("info:updated", handler),
  },
  network: {
    status: () => ipcRenderer.invoke("network:status"),
  },
  lock: {
    state: () => ipcRenderer.invoke("lock:state"),
    ready: () => ipcRenderer.send("lock:ready"),
    accidentUnlock: () => ipcRenderer.invoke("unlock:accident"),
    attemptUnlock: (password) => ipcRenderer.invoke("unlock:attempt", String(password || "")),
    verifyPassword: (password) => ipcRenderer.invoke("unlock:verify", String(password || "")),
    requestUnlock: (reason) => ipcRenderer.invoke("unlock:request", String(reason || "")),
    unlockStatus: () => ipcRenderer.invoke("unlock:status"),
    onState: (handler) => subscribe("lock:state", handler),
    onRequestDecision: (handler) => subscribe("unlock-request:decision", handler),
  },
  prefs: {
    get: () => ipcRenderer.invoke("prefs:get"),
    set: (next) => ipcRenderer.invoke("prefs:set", next),
    reset: () => ipcRenderer.invoke("prefs:reset"),
    onUpdated: (handler) => subscribe("prefs:updated", handler),
    setCustomText: (text) => ipcRenderer.invoke("custom-text:set", text),
  },
  policy: {
    get: () => ipcRenderer.invoke("policy:get"),
    onUpdated: (handler) => subscribe("policy:updated", handler),
  },
  messages: {
    list: () => ipcRenderer.invoke("messages:list"),
    dismiss: (id) => ipcRenderer.invoke("messages:dismiss", id),
    dismissAll: () => ipcRenderer.invoke("messages:dismiss-all"),
    onIncoming: (handler) => subscribe("message:incoming", handler),
  },
  toasts: {
    list: () => ipcRenderer.invoke("toasts:list"),
    dismiss: (id) => ipcRenderer.invoke("toasts:dismiss", String(id || "")),
    clear: () => ipcRenderer.invoke("toasts:clear"),
    onUpdated: (handler) => subscribe("toasts:updated", handler),
  },
  media: {
    list: () => ipcRenderer.invoke("media:list"),
    command: (command) => ipcRenderer.invoke("media:command", command || {}),
    onUpdated: (handler) => subscribe("media:updated", handler),
  },
  audio: {
    get: () => ipcRenderer.invoke("audio:get"),
    setVolume: (percent) => ipcRenderer.invoke("audio:set-volume", Number(percent)),
    setMute: (muted) => ipcRenderer.invoke("audio:set-mute", Boolean(muted)),
    onUpdated: (handler) => subscribe("audio:updated", handler),
  },
  weather: {
    get: () => ipcRenderer.invoke("weather:get"),
    search: (query) => ipcRenderer.invoke("weather:search", String(query || "")),
    onUpdated: (handler) => subscribe("weather:updated", handler),
  },
  system: {
    shutdown: () => ipcRenderer.invoke("system:shutdown"),
    restart: () => ipcRenderer.invoke("system:restart"),
    startApps: () => ipcRenderer.invoke("system:start-apps"),
    launchApp: (appId) => ipcRenderer.invoke("system:launch-app", appId),
  },
  security: {
    confirmExit: (password) => ipcRenderer.invoke("security:confirm-exit", String(password || "")),
    cancelExit: () => ipcRenderer.invoke("security:cancel-exit"),
  },
  window: {
    setIgnoreMouse: (ignore) => ipcRenderer.invoke("window:set-ignore-mouse", Boolean(ignore)),
    setCursorEvents: (enabled) => ipcRenderer.invoke("window:set-cursor-events", Boolean(enabled)),
    setAlwaysOnTop: (value) => ipcRenderer.invoke("window:set-always-on-top", Boolean(value)),
    closeSettings: () => ipcRenderer.invoke("window:close-settings"),
    closeConfirm: () => ipcRenderer.invoke("window:close-confirm"),
    onPowerAction: (handler) => subscribe("ui:power-action", handler),
    onOpenSettingsRequest: (handler) => subscribe("ui:open-settings-request", handler),
  },
  connection: {
    reconnect: () => ipcRenderer.invoke("connection:reconnect"),
    setServer: (urls) => ipcRenderer.invoke("connection:set-server",
      Array.isArray(urls) ? urls.map((url) => String(url || "")) : String(urls || "")),
    onState: (handler) => subscribe("conn:state", handler),
  },
  config: {
    onUpdated: (handler) => subscribe("config:updated", handler),
  },
  settings: {
    open: () => ipcRenderer.invoke("settings:open"),
    request: () => ipcRenderer.invoke("settings:request"),
    save: (body) => ipcRenderer.invoke("settings:save", body || {}),
  },
  messageData: {
    onData: (handler) => subscribe("message:data", handler),
  },
  wallpaper: {
    pickLocal: () => ipcRenderer.invoke("wallpaper:pick-local"),
    importFile: (filePath) => ipcRenderer.invoke("wallpaper:import-file", filePath),
    monetSeed: (wallpaper) => ipcRenderer.invoke("wallpaper:monet-seed", String(wallpaper || "")),
  },
  autostart: {
    set: (enabled) => ipcRenderer.invoke("autostart:set", Boolean(enabled)),
    get: () => ipcRenderer.invoke("autostart:get"),
  },
};

contextBridge.exposeInMainWorld("ILock", api);
