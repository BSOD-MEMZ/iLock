"use strict";
/**
 * 浏览器历史 + DNS 缓存 + 前台窗口 监测（仅上报给服务端，不拦截、不提示）。
 */
const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const { extractHosts, matchHost, normalizeHost } = require("../shared/blocklist");

const HISTORY_LIMIT = 60;
const WINDOW_REPEAT_MS = 45000;

/** Build the candidate paths of Chromium-family History databases. */
function chromiumHistoryPaths(env = process.env, localAppDataOverride) {
  const local = localAppDataOverride || env.LOCALAPPDATA || "";
  const candidates = [];
  const products = [
    path.join("Google", "Chrome", "User Data"),
    path.join("Chromium", "User Data"),
    path.join("Microsoft", "Edge", "User Data"),
    path.join("BraveSoftware", "Brave-Browser", "User Data"),
    path.join("360ChromeX", "Chrome", "User Data"),
    path.join("360Chrome", "Chrome", "User Data"),
    path.join("Tencent", "QQBrowser", "User Data"),
  ];
  for (const rel of products) {
    const base = path.join(local, rel);
    candidates.push(path.join(base, "Default", "History"));
    // Profile 1..9 and custom "Profile N", plus Edge variants.
    for (let i = 1; i <= 6; i++) candidates.push(path.join(base, `Profile ${i}`, "History"));
    try {
      for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name !== "Default" && !/^Profile \d+$/.test(entry.name) && entry.name !== "System Profile" && entry.name !== "Guest Profile") {
          candidates.push(path.join(base, entry.name, "History"));
        }
      }
    } catch (e) {}
  }
  // Firefox: <profile>/places.sqlite
  try {
    const ffBase = path.join(env.APPDATA || "", "Mozilla", "Firefox", "Profiles");
    for (const entry of fs.readdirSync(ffBase, { withFileTypes: true })) {
      if (entry.isDirectory()) candidates.push(path.join(ffBase, entry.name, "places.sqlite"));
    }
  } catch (e) {}
  return Array.from(new Set(candidates));
}

class HistoryReader {
  constructor(opts = {}) {
    this.env = opts.env || process.env;
    this.localAppData = opts.localAppData || null;
    this.DatabaseSync = null;
  }

  _ensure() {
    if (this.DatabaseSync) return true;
    try {
      const { DatabaseSync } = require("node:sqlite");
      this.DatabaseSync = DatabaseSync;
      return true;
    } catch (e) {
      return false;
    }
  }

  /**
   * Read recent history rows from every Chromium profile and Firefox.
   * @param {number} sinceMs only rows newer than this
   * @returns {Promise<Array<{url:string,title:string,ts:number,browser:string}>>}
   */
  read(sinceMs) {
    if (process.platform !== "win32" && !this.localAppData) return Promise.resolve([]);
    if (!this._ensure()) return Promise.resolve([]);
    const results = [];
    for (const dbPath of chromiumHistoryPaths(this.env, this.localAppData)) {
      const browser = /Edge/i.test(dbPath) ? "edge" : /Firefox/i.test(dbPath) ? "firefox" : /Chrome/i.test(dbPath) ? "chrome" : "browser";
      if (browser === "firefox") continue; // handled below
      try {
        if (!fs.existsSync(dbPath)) continue;
        const stat = fs.statSync(dbPath);
        if (stat.size < 4096) continue;
        const db = new this.DatabaseSync(dbPath, { readOnly: true });
        try {
          // Chromium stores microseconds since 1601-01-01 in last_visit_time.
          const minFiletime = String((BigInt(sinceMs) + 11644473600000n) * 1000n);
          let rows;
          try {
            rows = db.prepare("SELECT url, title, CAST(last_visit_time AS TEXT) AS t FROM urls WHERE last_visit_time > ? ORDER BY last_visit_time DESC LIMIT 50").all(minFiletime);
          } catch (e) {
            rows = db.prepare("SELECT url, title, CAST(last_visit_time AS TEXT) AS t FROM urls ORDER BY last_visit_time DESC LIMIT 50").all();
          }
          for (const r of rows) {
            let ts = null;
            try { ts = Number(BigInt(r.t) / 1000n) - 11644473600000; } catch (e) { ts = null; }
            if (/^(edge|chrome|chromium|about|devtools|chrome-extension|view-source):/i.test(r.url || "")) continue;
            results.push({ url: String(r.url).slice(0, 600), title: String(r.title || "").slice(0, 200), ts: ts || Date.now(), browser });
          }
        } finally {
          try { db.close(); } catch (e) {}
        }
      } catch (e) {
        // Locked database or unreadable profile; silently skip.
      }
    }
    return new Promise((resolve) => {
      // Firefox places.sqlite (moz_places). Keep it best-effort via same sqlite driver.
      try {
        const ffBase = path.join(this.env.APPDATA || "", "Mozilla", "Firefox", "Profiles");
        for (const entry of fs.readdirSync(ffBase, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const p = path.join(ffBase, entry.name, "places.sqlite");
          if (!fs.existsSync(p)) continue;
          const db = new this.DatabaseSync(p, { readOnly: true });
          try {
            const rows = db.prepare("SELECT url, title, last_visit_date AS t FROM moz_places WHERE last_visit_date IS NOT NULL ORDER BY last_visit_date DESC LIMIT 30").all();
            for (const r of rows) {
              const ts = r.t ? Number(BigInt(r.t) / 1000n) : Date.now();
              if (ts < sinceMs) continue;
              results.push({ url: String(r.url).slice(0, 600), title: String(r.title || "").slice(0, 200), ts, browser: "firefox" });
            }
          } finally { try { db.close(); } catch (e) {} }
        }
      } catch (e) {}
      resolve(results);
    });
  }
}

/** Query the Windows DNS client cache. */
function readDnsCache() {
  return new Promise((resolve) => {
    if (process.platform !== "win32") return resolve([]);
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-DnsClientCache | Select-Object Entry -ExpandProperty Entry"],
      { windowsHide: true, timeout: 8000, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return resolve([]);
        const out = [];
        for (const line of String(stdout).split(/\r?\n/)) {
          const h = normalizeHost(line.trim());
          if (h && h.includes(".") && /[a-z]/.test(h)) out.push(h);
        }
        resolve(Array.from(new Set(out)).slice(0, 400));
      }
    );
  });
}

/** Read the foreground window title + process name via PowerShell (best effort). */
function readForegroundWindow() {
  return new Promise((resolve) => {
    if (process.platform !== "win32") return resolve(null);
    const script = [
      "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8",
      "Add-Type @'",
      "using System; using System.Text; using System.Runtime.InteropServices;",
      "public class W { public delegate bool E(IntPtr h, IntPtr l);",
      " [DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow();",
      " [DllImport(\"user32.dll\", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);",
      " [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);",
      " public static string Get(out uint pid){ var h=GetForegroundWindow(); var sb=new StringBuilder(512); GetWindowText(h,sb,512); GetWindowThreadProcessId(h,out pid); return sb.ToString(); } }",
      "'@",
      "$p=0; $t=[W]::Get([ref]$p); $name=''; try { $name=(Get-Process -Id $p -ErrorAction Stop).ProcessName } catch {};",
      "Write-Output ($t + \"`t\" + $name)",
    ].join("\n");
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script],
      { windowsHide: true, timeout: 8000 }, (err, stdout) => {
        if (err) return resolve(null);
        const line = String(stdout).split(/\r?\n/).find((l) => l.trim());
        if (!line) return resolve(null);
        const idx = line.lastIndexOf("\t");
        const title = idx >= 0 ? line.slice(0, idx) : line;
        const process = idx >= 0 ? line.slice(idx + 1).trim() : "";
        resolve({ title: title.slice(0, 300), process });
      });
  });
}

class WebMonitor {
  constructor(opts = {}) {
    this.reader = opts.reader || new HistoryReader();
    this.onReport = opts.onReport || (() => {});
    this.enabled = opts.enabled !== false;
    this.patterns = opts.patterns || [];
    this.intervalMs = opts.intervalMs || 10000;
    this.timer = null;
    this.historySince = Date.now();
    this.reported = new Map(); // key -> ts
    this.windowLast = new Map();
    this.running = false;
    this.startedAt = Date.now();
    this.sources = ["history"];
    this.lastScanAt = 0;
  }

  configure({ enabled, patterns }) {
    if (typeof enabled === "boolean") this.enabled = enabled;
    if (Array.isArray(patterns)) this.patterns = patterns;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.historySince = Date.now();
    // Give the first scan a small look-back so a just-opened page is caught.
    const firstDelay = 1500;
    this.timer = setTimeout(async () => {
      await this.scan(true);
      this.timer = setInterval(() => this.scan(false).catch(() => {}), this.intervalMs);
    }, firstDelay);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    this.running = false;
    if (this.timer) { clearTimeout(this.timer); clearInterval(this.timer); this.timer = null; }
  }

  _shouldReport(key, host) {
    const now = Date.now();
    const last = this.reported.get(key);
    if (last && now - last < 30 * 60 * 1000) return false;
    // Also suppress different sources reporting the same host within 20 s.
    for (const [k, t] of this.reported) {
      if (k.endsWith("|" + host) && now - t < 20000) return false;
    }
    this.reported.set(key, now);
    return true;
  }

  async scan(first = false) {
    if (!this.running || !this.enabled || !this.patterns.length) { this.historySince = Date.now() - 2000; return; }
    const items = [];
    const since = first ? this.historySince - 30000 : this.historySince - 2000;
    try {
      const rows = await this.reader.read(since);
      for (const r of rows) {
        const hosts = extractHosts(r.url);
        for (const host of hosts) {
          const rule = matchHost(host, this.patterns);
          if (rule && this._shouldReport(`history|${host}`, host)) {
            items.push({ host, url: r.url, title: r.title, source: "history", pattern: rule, ts: new Date(r.ts).toISOString(), browser: r.browser });
          }
        }
        // A window/page title can also contain the site name (e.g. "哔哩哔哩").
        for (const host of extractHosts(r.title)) {
          const rule = matchHost(host, this.patterns);
          if (rule && !hosts.includes(host) && this._shouldReport(`history-title|${host}`, host)) {
            items.push({ host, url: r.url, title: r.title, source: "history", pattern: rule, ts: new Date(r.ts).toISOString(), browser: r.browser });
          }
        }
      }
    } catch (e) {}
    this.historySince = Date.now();

    // DNS cache: catches domains even without browser history (e.g. Incognito).
    try {
      const hosts = await readDnsCache();
      for (const host of hosts) {
        const rule = matchHost(host, this.patterns);
        if (rule && this._shouldReport(`dns|${host}`, host)) {
          items.push({ host, url: `https://${host}`, title: "", source: "dns", pattern: rule, ts: new Date().toISOString() });
        }
      }
    } catch (e) {}

    // Foreground window title & process name.
    try {
      const win = await readForegroundWindow();
      if (win) {
        for (const host of extractHosts(win.title)) {
          const rule = matchHost(host, this.patterns);
          if (rule && this._shouldReport(`window|${host}`, host)) {
            items.push({ host, url: `https://${host}`, title: win.title, source: "window", pattern: rule, ts: new Date().toISOString() });
          }
        }
        // Browser process name hint: "chrome", "msedge", "firefox", "browser"
        const proc = (win.process || "").toLowerCase();
        if (/(chrome|msedge|firefox|browser)/.test(proc)) {
          this.sources = ["history", "dns", "window"];
        }
      }
    } catch (e) {}

    this.lastScanAt = Date.now();
    if (items.length) {
      try { this.onReport(items); } catch (e) {}
    }
  }
}

module.exports = { chromiumHistoryPaths, HistoryReader, readDnsCache, readForegroundWindow, WebMonitor };
