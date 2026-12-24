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

const { execFileSync } = require("child_process");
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
    this.hiddenIds = new Set();
    this.started = false;
    this.unavailable = false;
    this.failures = 0;
    this.lastSignature = "";
    this.DatabaseSync = null;
    this.timer = null;
    this.appIds = null;
    this.loadAppIds = typeof opts.loadNotificationAppIds === "function"
      ? opts.loadNotificationAppIds
      : loadNotificationAppIds;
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
    this.items = [];
    this.lastSignature = "";
    try {
      this.onItems([]);
    } catch (e) {}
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
          tag: String(row.tag || row.id || ""),
          title: parsed.title,
          body: parsed.body,
          avatar: parsed.avatar,
          app: appLabelFromHandler(row.primaryId),
          ts,
          receivedAt: now,
          source: "toast",
          primaryId: String(row.primaryId || ""),
        });
      }
      if (!candidates.length) return [];
      const allowed = this._allowedAppIds();
      if (!allowed) return [];
      const out = candidates
        .filter((item) => item.primaryId && allowed.has(item.primaryId.toLowerCase()))
        .map(({ primaryId, ...item }) => item);
      out.sort((a, b) => b.ts - a.ts);
      return out.slice(0, MAX_ITEMS);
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
    const visible = toasts.filter((t) => !this.hiddenIds.has(t.id));
    // Keep suppression bounded: ids that are no longer in the notification
    // center can be forgotten.
    if (this.hiddenIds.size) {
      const live = new Set(toasts.map((t) => t.id));
      for (const id of this.hiddenIds) if (!live.has(id)) this.hiddenIds.delete(id);
    }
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
}

module.exports = {
  ToastCapture,
  decodePayload,
  parseNotificationAppIds,
  loadNotificationAppIds,
  DEFAULT_POLL_MS,
  MAX_AGE_MS,
};
