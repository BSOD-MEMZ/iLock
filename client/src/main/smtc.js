"use strict";
/**
 * Windows System Media Transport Controls (SMTC) bridge for the lock screen.
 *
 * A small Windows PowerShell helper (smtc.ps1) reads every SMTC session and
 * streams JSON snapshots over stdout.  A second helper process executes
 * play / pause / skip / seek commands with low latency.  The PowerShell helper
 * is copied out of the asar archive into the userData directory before launch
 * because Windows cannot execute scripts from inside an archive.
 *
 * Artwork is deduplicated by content hash and written as JPEG files.  SMTC
 * exposes only the thumbnail stream the player itself publishes (for example
 * Cloud Music publishes 108 px), so the bridge keeps the image's original
 * resolution up to the lock-screen limit rather than shrinking everything to
 * a fixed thumbnail.  The renderer only ever receives a file URL, never the
 * image data itself.
 */
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");
const { extractSeedFromBitmap } = require("./vendor/monet-node.cjs");

const HELPER_SOURCE = path.join(__dirname, "smtc.ps1");
const ART_MAX_SIDE = 1400;
const ART_JPEG_QUALITY = 95;
const APP_NAME_RULES = [
  [/cloudmusic|netease/i, "网易云音乐"],
  [/qqmusic/i, "QQ音乐"],
  [/kugou/i, "酷狗音乐"],
  [/kuwo/i, "酷我音乐"],
  [/spotify/i, "Spotify"],
  [/zunemusic|windowsmediaplayer|mediaplayer/i, "媒体播放器"],
  [/potplayer/i, "PotPlayer"],
  [/musicbee/i, "MusicBee"],
  [/foobar/i, "foobar2000"],
  [/\bvlc\b/i, "VLC"],
  [/msedge|microsoftedge/i, "Microsoft Edge"],
  [/chrome/i, "Google Chrome"],
  [/firefox/i, "Firefox"],
  [/bilibili/i, "哔哩哔哩"],
  [/qq\.exe/i, "QQ"],
  [/wechat|weixin/i, "微信"],
];

function friendlyAppName(appId) {
  const raw = String(appId || "").trim();
  if (!raw) return "正在播放";
  for (const [pattern, label] of APP_NAME_RULES) {
    if (pattern.test(raw)) return label;
  }
  // Packaged apps: "Publisher.App_hash!App" -> "App" (the app identity part).
  const bang = raw.lastIndexOf("!");
  let name = bang >= 0 ? raw.slice(bang + 1) : raw;
  if (!bang && /[\\/]/.test(name)) name = path.basename(name);
  name = name.replace(/\.exe$/i, "").replace(/\.app$/i, "");
  name = name.replace(/[_-][a-z0-9]{8,}$/i, "");
  return name || "正在播放";
}

function clampNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeAudio(raw) {
  const a = raw && typeof raw === "object" ? raw : {};
  const volume = Number(a.volume);
  return {
    available: Boolean(a.available),
    volume: Number.isFinite(volume) ? Math.min(100, Math.max(0, Math.round(volume))) : 0,
    muted: Boolean(a.muted),
  };
}

function normalizeSession(raw) {
  const s = raw && typeof raw === "object" ? raw : {};
  const controls = s.controls && typeof s.controls === "object" ? s.controls : {};
  const timeline = s.timeline && typeof s.timeline === "object" ? s.timeline : {};
  const startMs = clampNumber(timeline.StartMs);
  const endMs = clampNumber(timeline.EndMs);
  const positionMs = clampNumber(timeline.PositionMs, startMs);
  const hasProgress = Boolean(timeline.HasProgress) && endMs > startMs;
  const seekable = Boolean(timeline.Seekable) && hasProgress;
  return {
    id: String(s.id || s.appId || ""),
    appId: String(s.appId || s.id || ""),
    appName: friendlyAppName(s.appId || s.id),
    title: String(s.title || ""),
    artist: String(s.artist || ""),
    album: String(s.album || ""),
    trackNumber: Math.trunc(clampNumber(s.trackNumber)),
    artHash: s.artHash ? String(s.artHash) : null,
    playbackStatus: String(s.playbackStatus || "closed"),
    playing: Boolean(s.playing),
    controls: {
      play: Boolean(controls.IsPlayEnabled),
      pause: Boolean(controls.IsPauseEnabled),
      toggle: Boolean(controls.IsPlayPauseToggleEnabled),
      next: Boolean(controls.IsNextEnabled),
      previous: Boolean(controls.IsPreviousEnabled),
      stop: Boolean(controls.IsStopEnabled),
      seek: Boolean(controls.IsPlaybackPositionEnabled),
    },
    timeline: {
      hasProgress,
      seekable,
      startMs,
      endMs,
      positionMs: hasProgress ? Math.min(endMs, Math.max(startMs, positionMs)) : 0,
      capturedAtMs: clampNumber(timeline.CapturedAtMs, Date.now()),
    },
  };
}

class SmtcMedia {
  constructor(opts = {}) {
    this.onUpdate = typeof opts.onUpdate === "function" ? opts.onUpdate : () => {};
    this.artDir = opts.artDir || "";
    this.helperPath = opts.helperPath || "";
    this.started = false;
    this.stopping = false;
    this.unavailable = process.platform !== "win32";
    this.available = !this.unavailable;
    this.poller = null;
    this.commandProc = null;
    this.restartTimer = null;
    this.pendingReplies = [];
    this.pollerBuffer = "";
    this.commandBuffer = "";
    this.rawState = { sessions: [], currentId: null };
    this.rawAudio = { available: false, volume: 0, muted: false };
    this.state = { sessions: [], currentId: null, available: this.available, audio: { ...this.rawAudio } };
    this.artCache = new Map();       // session id -> { hash, url, seed }
    this.artByHash = new Map();      // hash -> { url, seed }
    this.lastErrorLog = 0;
    this.nativeImage = opts.nativeImage || null;
    this.stderrCount = 0;
    this.scriptTarget = null;
    this.commandSeq = 0;
  }

  _log(...args) {
    const now = Date.now();
    if (now - this.lastErrorLog < 5000) return;
    this.lastErrorLog = now;
    try { console.warn("[smtc]", ...args); } catch (e) {}
  }

  _ensureNativeImage() {
    if (this.nativeImage) return this.nativeImage;
    try { this.nativeImage = require("electron").nativeImage; } catch (e) {}
    return this.nativeImage;
  }

  _prepareHelper() {
    if (this.scriptTarget) return this.scriptTarget;
    const source = fs.readFileSync(HELPER_SOURCE, "utf8");
    const dir = path.dirname(this.helperPath);
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, "smtc-helper.ps1");
    fs.writeFileSync(target, source, "utf8");
    this.scriptTarget = target;
    return target;
  }

  _ensureArtDir() {
    if (!this.artDir) return null;
    try { fs.mkdirSync(this.artDir, { recursive: true }); } catch (e) { return null; }
    return this.artDir;
  }

  _spawnHelper(mode, extraArgs = []) {
    const helper = this._prepareHelper();
    return spawn("powershell.exe", [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", helper, "-Mode", mode, ...extraArgs,
    ], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
  }

  start() {
    if (this.started || this.unavailable) return;
    this.started = true;
    this.stopping = false;
    this._ensureArtDir();
    this._startPoller();
    // The command helper is a second PowerShell process (~70 MB). Most lock
    // screens never touch media controls, so start it lazily on the first
    // command() call instead of holding it for the entire locked period.
  }

  stop() {
    if (!this.started) return;
    this.stopping = true;
    this.started = false;
    clearTimeout(this.restartTimer);
    this.restartTimer = null;
    for (const pending of this.pendingReplies.splice(0)) {
      clearTimeout(pending.timer);
      try { pending.resolve({ ok: false, error: "媒体服务已停止" }); } catch (e) {}
    }
    if (this.poller) {
      try { this.poller.kill(); } catch (e) {}
      this.poller = null;
    }
    if (this.commandProc) {
      try { this.commandProc.stdin.end(); } catch (e) {}
      try { this.commandProc.kill(); } catch (e) {}
      this.commandProc = null;
    }
    this.pollerBuffer = "";
    this.commandBuffer = "";
    this.rawState = { sessions: [], currentId: null };
    this.rawAudio = { available: false, volume: 0, muted: false };
    this.artCache.clear();
    this.artByHash.clear();
    this._cleanupArtDir();
    this.emitState();
  }

  _cleanupArtDir() {
    if (!this.artDir) return;
    try {
      for (const name of fs.readdirSync(this.artDir)) {
        if (/^[0-9a-f]{40}\.jpg$/i.test(name)) {
          try { fs.unlinkSync(path.join(this.artDir, name)); } catch (e) {}
        }
      }
    } catch (e) {}
  }

  _startPoller() {
    if (!this.started || this.stopping) return;
    const child = this._spawnHelper("poll", ["-ParentPid", String(process.pid)]);
    this.poller = child;
    this.pollerBuffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      this.pollerBuffer += chunk;
      let idx;
      while ((idx = this.pollerBuffer.indexOf("\n")) >= 0) {
        const line = this.pollerBuffer.slice(0, idx).replace(/\r$/, "");
        this.pollerBuffer = this.pollerBuffer.slice(idx + 1);
        if (line.trim()) this._handlePollerLine(line);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      if (this.stderrCount < 6) {
        this.stderrCount++;
        this._log("helper stderr:", String(chunk || "").trim().slice(0, 600));
      }
    });
    child.on("error", (err) => {
      this.available = false;
      this._log("helper start failed:", err.message || err);
      this._emitUnavailable();
    });
    child.on("exit", (code) => {
      if (this.poller !== child) return;
      this.poller = null;
      if (!this.started || this.stopping) return;
      clearTimeout(this.restartTimer);
      this.restartTimer = setTimeout(() => {
        if (!this.started || this.stopping) return;
        this._startPoller();
      }, 700);
      if (code !== 0 && this.stderrCount < 6) this._log("helper exited with", code);
    });
  }

  _emitUnavailable() {
    this.rawAudio = { available: false, volume: 0, muted: false };
    this.state = { sessions: [], currentId: null, available: false, audio: { ...this.rawAudio } };
    try { this.onUpdate(this.state); } catch (e) {}
  }

  _startCommandProcess() {
    if (!this.started || this.stopping || this.unavailable) return;
    if (this.commandProc) return;
    const child = this._spawnHelper("command");
    this.commandProc = child;
    this.commandBuffer = "";
    child.stdin.setDefaultEncoding("utf8");
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      this.commandBuffer += chunk;
      let idx;
      while ((idx = this.commandBuffer.indexOf("\n")) >= 0) {
        const line = this.commandBuffer.slice(0, idx).replace(/\r$/, "");
        this.commandBuffer = this.commandBuffer.slice(idx + 1);
        if (!line.trim()) continue;
        let reply = { ok: false, error: "无效的媒体响应" };
        try { reply = JSON.parse(line); } catch (e) {}
        const token = reply && reply.token != null ? String(reply.token) : "";
        let index = token ? this.pendingReplies.findIndex((pending) => pending.token === token) : 0;
        if (index < 0) index = 0;
        const pending = this.pendingReplies.splice(index, 1)[0];
        if (pending) {
          clearTimeout(pending.timer);
          pending.resolve(reply);
        }
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", () => {});
    child.on("error", (err) => {
      this._log("command helper start failed:", err.message || err);
    });
    child.on("exit", () => {
      if (this.commandProc !== child) return;
      this.commandProc = null;
      for (const pending of this.pendingReplies.splice(0)) {
        clearTimeout(pending.timer);
        try { pending.resolve({ ok: false, error: "媒体控制服务已断开" }); } catch (e) {}
      }
    });
  }

  _handlePollerLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch (e) { return; }
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "error") {
      this._log("helper error:", String(msg.message || "").slice(0, 300));
      return;
    }
    if (msg.type === "art") {
      this._handleArt(msg);
      return;
    }
    if (msg.type === "state") {
      this.available = true;
      this.rawAudio = normalizeAudio(msg.audio);
      const sessions = Array.isArray(msg.sessions) ? msg.sessions : [];
      const normalized = sessions.map(normalizeSession);
      this.rawState = {
        sessions: normalized,
        currentId: msg.currentId ? String(msg.currentId) : null,
      };
      this.emitState();
    }
  }

  _writeArtFile(hash, data) {
    const image = this._ensureNativeImage();
    const dir = this._ensureArtDir();
    if (!image || !dir) return null;
    try {
      let img = image.createFromBuffer(data);
      if (!img || img.isEmpty()) return null;
      const size = img.getSize();
      const maxSide = Math.max(size.width, size.height);
      if (maxSide > ART_MAX_SIDE) {
        const scale = ART_MAX_SIDE / maxSide;
        img = img.resize({
          width: Math.max(1, Math.round(size.width * scale)),
          height: Math.max(1, Math.round(size.height * scale)),
          quality: "best",
        });
      }
      // A small copy is enough to score the artwork palette.
      let seed = null;
      try {
        const fit = img.getSize();
        const thumbScale = 64 / Math.max(1, Math.max(fit.width, fit.height));
        const thumb = img.resize({
          width: Math.max(1, Math.round(fit.width * thumbScale)),
          height: Math.max(1, Math.round(fit.height * thumbScale)),
        });
        const tsize = thumb.getSize();
        seed = extractSeedFromBitmap(thumb.toBitmap(), tsize.width, tsize.height, process.platform === "darwin" ? "rgba" : "bgra");
      } catch (e) {}
      const target = path.join(dir, `${hash}.jpg`);
      fs.writeFileSync(target, img.toJPEG(ART_JPEG_QUALITY));
      return { url: pathToFileURL(target).href, seed: seed || null };
    } catch (e) {
      this._log("artwork decode failed:", e.message || e);
      return null;
    }
  }

  _handleArt(msg) {
    const id = String(msg.id || "");
    if (!id) return;
    const hash = msg.hash ? String(msg.hash) : null;
    if (!hash || !msg.data) {
      this.artCache.delete(id);
      this.emitState();
      return;
    }
    if (!/^[0-9a-f]{40}$/i.test(hash)) return;
    let cached = this.artByHash.get(hash);
    if (!cached) {
      let bytes;
      try { bytes = Buffer.from(String(msg.data), "base64"); } catch (e) { return; }
      if (!bytes.length || bytes.length > 16 * 1024 * 1024) return;
      const art = this._writeArtFile(hash, bytes);
      if (!art) return;
      cached = { hash, ...art };
      this.artByHash.set(hash, cached);
      if (this.artByHash.size > 48) {
        const firstKey = this.artByHash.keys().next().value;
        if (firstKey && firstKey !== hash) this.artByHash.delete(firstKey);
      }
    }
    this.artCache.set(id, cached);
    this.emitState();
  }

  emitState() {
    const sessions = this.rawState.sessions.map((s) => {
      const art = this.artCache.get(s.id);
      return {
        ...s,
        artUrl: art ? art.url : null,
        artSeed: art ? art.seed : null,
      };
    });
    this.state = {
      sessions,
      currentId: this.rawState.currentId,
      available: this.available,
      audio: { ...this.rawAudio },
    };
    try { this.onUpdate(this.state); } catch (e) {}
  }

  getState() {
    return this.state;
  }

  async command(command) {
    if (this.unavailable || !this.started) return { ok: false, error: "当前系统不支持媒体控制" };
    const action = String((command && command.action) || "");
    const id = String((command && command.id) || "");
    const audioAction = action === "audio-volume" || action === "audio-mute";
    if (!audioAction && (!id || !["toggle", "play", "pause", "next", "previous", "seek"].includes(action))) {
      return { ok: false, error: "无效的媒体控制操作" };
    }
    const token = String(++this.commandSeq);
    const payload = { id, action, token };
    if (action === "seek") {
      const positionMs = Number(command.positionMs);
      if (!Number.isFinite(positionMs) || positionMs < 0) return { ok: false, error: "无效的播放位置" };
      payload.positionMs = positionMs;
    }
    if (action === "audio-volume") {
      const volume = Number(command.value);
      if (!Number.isFinite(volume)) return { ok: false, error: "无效的音量" };
      payload.value = Math.min(100, Math.max(0, Math.round(volume)));
    }
    if (action === "audio-mute") {
      payload.muted = Boolean(command.muted);
    }
    this._startCommandProcess();
    if (!this.commandProc) return { ok: false, error: "媒体控制服务尚未就绪" };
    return new Promise((resolve) => {
      const pending = {
        token,
        resolve: (reply) => {
          const out = reply && typeof reply === "object" ? reply : { ok: false, error: "媒体控制失败" };
          if (out.ok && action === "audio-volume") {
            const volume = payload.value;
            this.rawAudio = {
              available: true,
              volume,
              muted: volume > 0 ? false : this.rawAudio.muted,
            };
            this.emitState();
          } else if (out.ok && action === "audio-mute") {
            this.rawAudio = { ...this.rawAudio, available: true, muted: payload.muted };
            this.emitState();
          }
          resolve(out);
        },
        timer: null,
      };
      pending.timer = setTimeout(() => {
        const idx = this.pendingReplies.indexOf(pending);
        if (idx >= 0) this.pendingReplies.splice(idx, 1);
        resolve({ ok: false, error: "媒体控制响应超时" });
      }, 5000);
      this.pendingReplies.push(pending);
      try {
        this.commandProc.stdin.write(JSON.stringify(payload) + "\n");
      } catch (e) {
        const idx = this.pendingReplies.indexOf(pending);
        if (idx >= 0) this.pendingReplies.splice(idx, 1);
        clearTimeout(pending.timer);
        resolve({ ok: false, error: "无法发送媒体控制命令" });
      }
    });
  }
}

module.exports = { SmtcMedia, friendlyAppName, normalizeSession, normalizeAudio };
