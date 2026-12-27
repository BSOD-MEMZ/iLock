"use strict";
/**
 * Windows notification-center (WPN) capture.
 *
 * The resident C++ agent deliberately does not carry this capability: the
 * on-demand Electron UI reads the current user's notification database
 * directly when it starts for the lock screen (or settings) and renders the
 * toasts that Windows still keeps in the notification center. The database is
 * only ever opened read-only; if Windows is holding the live file, a private
 * snapshot (db + WAL + SHM) is read instead.
 */

const { execFile, execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { parseToastXml, appLabelFromHandler, filetimeToMs } = require("../shared/toastParser");

const DEFAULT_POLL_MS = 5000;
const MAX_ROWS = 80;
const MAX_ITEMS = 30;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const NOTIFICATION_SETTINGS_KEY =
  "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Notifications\\Settings";
const REMOVE_TIMEOUT_MS = 8000;

function psLiteral(value) {
  const bytes = Buffer.from(String(value), "utf8").toString("base64");
  return `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${bytes}'))`;
}

/**
 * Remove one toast from Windows' notification center. Windows identifies
 * notifications by tag + group + app ID; an empty group is valid for apps that
 * only use tags, but an untagged toast cannot be addressed this way.
 */
function removeWindowsToast(identity) {
  return new Promise((resolve) => {
    if (process.platform !== "win32" || !identity || !identity.tag || !identity.appId) {
      resolve(false);
      return;
    }
    const script = [
      "$ErrorActionPreference='Stop'",
      "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
      `$tag=${psLiteral(identity.tag)}; $group=${psLiteral(identity.group || "")}; $appId=${psLiteral(identity.appId)}`,
      "[Windows.UI.Notifications.ToastNotificationManager]::History.Remove($tag, $group, $appId)",
      "'ILOCK_TOAST_REMOVED'",
    ].join("; ");
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
      { windowsHide: true, timeout: REMOVE_TIMEOUT_MS, maxBuffer: 64 * 1024 },
      (err, stdout) => resolve(!err && /ILOCK_TOAST_REMOVED/.test(String(stdout || ""))),
    );
  });
}

function parseNotificationAppIds(output) {
  const ids = new Set();
  const prefix = NOTIFICATION_SETTINGS_KEY + "\\";
  for (const raw of String(output || "").split(/\r?\n/)) {
    if (!raw.startsWith(prefix)) continue;
    const id = raw.slice(prefix.length).trim();
    if (id) ids.add(id.toLowerCase());
  }
  return ids;
}

/**
 * Windows keeps a notification settings key for apps that the Action Center
 * can show. A WNS handler can still write a toast row (for example a raw GUID
 * AUMID) without one; those rows are never displayed by Windows and must not
 * be treated as notification-center items.
 */
function loadNotificationAppIds() {
  if (process.platform !== "win32") return null;
  try {
    const output = execFileSync("reg.exe", ["query", NOTIFICATION_SETTINGS_KEY, "/s"], {
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    });
    return parseNotificationAppIds(output);
  } catch (e) {
    return null;
  }
}

function decodePayload(payload) {
  if (payload == null) return "";
  let buf;
  try {
    buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  } catch (e) {
    return "";
  }
  let xml = buf.toString("utf8").replace(/^\uFEFF/, "");
  // A few Windows builds have written UTF-16LE XML into this column.
  const nulCount = (xml.match(/\u0000/g) || []).length;
  if (nulCount > 0 && nulCount > xml.length / 10) {
    xml = buf.toString("utf16le").replace(/^\uFEFF/, "");
  }
  return xml;
}

class ToastCapture {
  constructor(opts = {}) {
    this.dbPath = opts.dbPath || path.join(
      process.env.LOCALAPPDATA || "",
      "Microsoft",
      "Windows",
      "Notifications",
      "wpndatabase.db",
    );
    this.pollMs = opts.pollMs || DEFAULT_POLL_MS;
    this.onItems = opts.onItems || (() => {});
    this.items = [];
    // Swiped notifications stay hidden even when Windows will not let us
    // delete them from the notification center, including across UI restarts.
    this.hiddenIds = new Set();
    this.hiddenPath = opts.hiddenFile || "";
    this.removeToast = typeof opts.removeToast === "function" ? opts.removeToast : removeWindowsToast;
    this.identity = new Map();
    this._loadHidden();
    this.started = false;
    this.unavailable = false;
    this.failures = 0;
    this.lastSignature = null;
    this.DatabaseSync = null;
    this.timer = null;
    this.appIds = null;
    this.loadAppIds = typeof opts.loadNotificationAppIds === "function"
      ? opts.loadNotificationAppIds
      : loadNotificationAppIds;
  }

  _loadHidden() {
    if (!this.hiddenPath) return;
    try {
      const data = JSON.parse(fs.readFileSync(this.hiddenPath, "utf8"));
      const ids = Array.isArray(data) ? data : data && Array.isArray(data.ids) ? data.ids : [];
      for (const id of ids) if (typeof id === "string" && id) this.hiddenIds.add(id);
    } catch (e) { /* Missing or unreadable state simply means nothing is hidden. */ }
  }

  _saveHidden() {
    if (!this.hiddenPath) return;
    try {
      fs.mkdirSync(path.dirname(this.hiddenPath), { recursive: true });
      const target = this.hiddenPath + ".tmp";
      fs.writeFileSync(target, JSON.stringify({ ids: Array.from(this.hiddenIds) }), "utf8");
      fs.renameSync(target, this.hiddenPath);
    } catch (e) { /* Suppression is still kept in memory for this UI run. */ }
  }

  _pruneHidden(live) {
    if (!this.hiddenIds.size) return;
    const liveIds = new Set(live.map((item) => item.id));
    let changed = false;
    for (const id of this.hiddenIds) {
      if (!liveIds.has(id)) {
        this.hiddenIds.delete(id);
        changed = true;
      }
    }
    if (changed) this._saveHidden();
  }

  _publish(visible) {
    const signature = visible.map((t) => `${t.id}:${t.ts}:${t.avatar || ""}`).join("|");
    this.items = visible;
    if (signature === this.lastSignature) return;
    this.lastSignature = signature;
    try {
      this.onItems(visible);
    } catch (e) {
      console.warn("[toast] callback error:", e.message);
    }
  }

  _allowedAppIds() {
    let ids = null;
    try {
      ids = this.loadAppIds();
    } catch (e) {
      ids = null;
    }
    if (ids) this.appIds = new Set(Array.from(ids, (id) => String(id).toLowerCase()));
    return this.appIds;
  }

  init() {
    if (this.started) return;
    this.started = true;
    if (process.platform !== "win32") {
      this.unavailable = true;
      return;
    }
    try {
      const sqlite = require("node:sqlite");
      this.DatabaseSync = sqlite.DatabaseSync;
    } catch (e) {
      this.unavailable = true;
      console.warn("[toast] node:sqlite unavailable:", e.message);
      return;
    }
    this.poll();
    this.timer = setInterval(() => this.poll(), this.pollMs);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    this.started = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Force an immediate read (used when the lock screen is being opened). */
  refresh() {
    if (!this.started || this.unavailable) return;
    this.poll();
  }

  /** Hide everything currently known; new notifications still appear. */
  clear() {
    for (const item of this.items) this.hiddenIds.add(item.id);
    this._saveHidden();
    this.items = [];
    this.lastSignature = "";
    try {
      this.onItems([]);
    } catch (e) {}
  }

  /**
   * Hide one notification locally and remove it from the Windows notification
   * center when possible. The local hide happens first, so a slow or denied
   * Windows call never leaves a card the user already swiped away on screen.
   */
  async dismiss(id) {
    const key = String(id || "");
    const item = this.items.find((entry) => entry.id === key);
    if (!item) return { ok: false, removed: false };
    this.hiddenIds.add(key);
    this._saveHidden();
    this._publish(this.items.filter((entry) => entry.id !== key));
    const identity = this.identity.get(key);
    if (!identity || !identity.tag || !identity.appId) return { ok: true, removed: false };
    const removed = await this.removeToast(identity).catch(() => false);
    return { ok: true, removed: Boolean(removed) };
  }

  _openDirect() {
    if (!this.DatabaseSync || !fs.existsSync(this.dbPath)) return null;
    try {
      return new this.DatabaseSync(this.dbPath, { readOnly: true });
    } catch (e) {
      return null;
    }
  }

  _openSnapshot() {
    // The WpnService keeps the live database open. SQLite WAL readers normally
    // work anyway, but some builds deny sharing; copying the trio gives us a
    // consistent private read without touching the live store.
    let dir = null;
    try {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "ilock-wpn-"));
      for (const suffix of ["", "-wal", "-shm"]) {
        const src = this.dbPath + suffix;
        if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dir, "wpndatabase.db" + suffix));
      }
      const copy = path.join(dir, "wpndatabase.db");
      return { db: new this.DatabaseSync(copy, { readOnly: true }), dir };
    } catch (e) {
      if (dir) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (err) {}
      }
      return null;
    }
  }

  _query(db) {
    const stmt = db.prepare(
      `SELECT n.Id AS id, n.Tag AS tag, n.Payload AS payload,
              CAST(n.ArrivalTime AS TEXT) AS arrival,
              CAST(n.ExpiryTime AS TEXT) AS expiry,
              CAST(n.BootId AS TEXT) AS boot,
              n."Group" AS "group",
              h.PrimaryId AS primaryId
         FROM Notification n
         LEFT JOIN NotificationHandler h ON h.RecordId = n.HandlerId
        WHERE n.Type = 'toast' AND n.Payload IS NOT NULL
        ORDER BY n."Order" DESC LIMIT ${MAX_ROWS}`,
    );
    return stmt.all();
  }

  _readToasts() {
    let db = this._openDirect();
    let tempDir = null;
    if (!db) {
      const snap = this._openSnapshot();
      if (!snap) return null;
      db = snap.db;
      tempDir = snap.dir;
    }
    try {
      const rows = this._query(db);
      const now = Date.now();
      const candidates = [];
      const seen = new Set();
      this.identity = new Map();
      for (const row of rows) {
        const xml = decodePayload(row.payload);
        const parsed = parseToastXml(xml);
        if (!parsed) continue;
        const rawArrival = String(row.arrival == null ? "" : row.arrival);
        const rawExpiry = String(row.expiry == null ? "" : row.expiry);
        const arrival = rawArrival && rawArrival !== "0" ? filetimeToMs(rawArrival) : null;
        const expiry = rawExpiry && rawExpiry !== "0" ? filetimeToMs(rawExpiry) : null;
        if (expiry && expiry > 0 && expiry <= now) continue;
        if (arrival && arrival > 0 && arrival < now - MAX_AGE_MS) continue;
        const ts = arrival && arrival > 0 ? arrival : now;
        const id = `${row.tag || row.id}|${row.arrival}`;
        if (seen.has(id)) continue;
        seen.add(id);
        candidates.push({
          id,
          winTag: String(row.tag || ""),
          winGroup: String(row.group || ""),
          winAppId: String(row.primaryId || ""),
          title: parsed.title,
          body: parsed.body,
          avatar: parsed.avatar,
          app: appLabelFromHandler(row.primaryId),
          ts,
          receivedAt: now,
          source: "toast",
        });
      }
      if (!candidates.length) return [];
      const allowed = this._allowedAppIds();
      if (!allowed) return [];
      const out = candidates
        .filter((item) => item.winAppId && allowed.has(item.winAppId.toLowerCase()))
        .sort((a, b) => b.ts - a.ts)
        .slice(0, MAX_ITEMS);
      this.identity = new Map(out.map((item) => [item.id, {
        tag: item.winTag,
        group: item.winGroup,
        appId: item.winAppId,
      }]));
      return out.map(({ winTag, winGroup, winAppId, ...item }) => item);
    } catch (e) {
      return null;
    } finally {
      try { db.close(); } catch (e) {}
      if (tempDir) {
        try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (e) {}
      }
    }
  }

  poll() {
    const toasts = this._readToasts();
    if (toasts == null) {
      this.failures++;
      return;
    }
    this.failures = 0;
    // Keep suppression bounded: ids that are no longer in the notification
    // center can be forgotten.
    this._pruneHidden(toasts);
    this._publish(toasts.filter((t) => !this.hiddenIds.has(t.id)));
  }
}

module.exports = {
  ToastCapture,
  decodePayload,
  parseNotificationAppIds,
  loadNotificationAppIds,
  removeWindowsToast,
  DEFAULT_POLL_MS,
  MAX_AGE_MS,
};
