"use strict";
/** Windows toast (WPN) capture by peeking at the current user's notification database. */

const fs = require("fs");
const path = require("path");
const { parseToastXml, appLabelFromHandler, filetimeToMs } = require("../shared/toastParser");

const POLL_MS = 8000;
const MAX_ITEMS = 30;
const KEEP_MS = 30 * 60 * 1000;

class ToastCapture {
  constructor(opts = {}) {
    this.dbPath = opts.dbPath || path.join(process.env.LOCALAPPDATA || "", "Microsoft", "Windows", "Notifications", "wpndatabase.db");
    this.pollMs = opts.pollMs || POLL_MS;
    this.onItems = opts.onItems || (() => {});
    this.items = [];
    this.seen = new Map(); // id -> arrival ms
    this.started = false;
    this.unavailable = false;
    this.timer = null;
    this.failures = 0;
    this.startedAt = Date.now();
    this._DatabaseSync = undefined;
  }

  async init() {
    if (this.started) return;
    this.started = true;
    if (process.platform !== "win32") { this.unavailable = true; return; }
    try {
      const sqlite = require("node:sqlite");
      this._DatabaseSync = sqlite.DatabaseSync;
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
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  _open() {
    if (!this._DatabaseSync) return null;
    if (!fs.existsSync(this.dbPath)) return null;
    try {
      return new this._DatabaseSync(this.dbPath, { readOnly: true, timeout: 300 });
    } catch (e) {
      return null;
    }
  }

  _readToasts() {
    const db = this._open();
    if (!db) return null;
    try {
      // Windows stores FILETIME in the ArrivalTime column; read it as TEXT so
      // no precision is lost in JS numbers.
      const rows = db.prepare(
        `SELECT n.Id AS id, n.Tag AS tag, CAST(n.ArrivalTime AS TEXT) AS arrival, n.Payload AS payload,
                h.PrimaryId AS primaryId
           FROM Notification n
           LEFT JOIN NotificationHandler h ON h.RecordId = n.HandlerId
          WHERE n.Type = 'toast' AND n.Payload IS NOT NULL
          ORDER BY n."Order" DESC LIMIT ${MAX_ITEMS}`
      ).all();
      const out = [];
      for (const r of rows) {
        let xml;
        try { xml = Buffer.from(r.payload).toString("utf8"); } catch (e) { continue; }
        const parsed = parseToastXml(xml);
        if (!parsed) continue;
        const arrival = filetimeToMs(r.arrival) || Date.now();
        out.push({
          id: `${r.tag || r.id}|${r.arrival}`,
          tag: r.tag || String(r.id),
          arrival,
          title: parsed.title,
          body: parsed.body,
          app: appLabelFromHandler(r.primaryId),
          source: "toast",
        });
      }
      return out;
    } catch (e) {
      return null;
    } finally {
      try { db.close(); } catch (e) {}
    }
  }

  poll() {
    const toasts = this._readToasts();
    if (toasts == null) {
      // DB locked or file missing; try again next round.
      this.failures++;
      if (this.failures >= 5) this.unavailable = true;
      return;
    }
    this.failures = 0;
    const now = Date.now();
    const added = [];
    for (const t of toasts) {
      if (this.seen.has(t.id)) continue;
      this.seen.set(t.id, t.arrival);
      // On the first successful poll only pick up toasts that arrived recently;
      // avoids showing a backlog of old notifications after start.
      if (this.items.length === 0 && t.arrival < this.startedAt - 15000 && this._firstPoll !== false) {
        // still keep in seen so it never shows later
        continue;
      }
      t.receivedAt = now;
      this.items.push(t);
      added.push(t);
    }
    this._firstPoll = false;
    // prune
    this.items = this.items.filter((i) => now - i.receivedAt < KEEP_MS).slice(-MAX_ITEMS);
    for (const [id, t] of this.seen) if (now - t > 24 * 3600 * 1000) this.seen.delete(id);
    if (added.length) {
      try { this.onItems(added, this.items.slice()); } catch (e) { console.warn("[toast] callback error", e); }
    }
  }
}

module.exports = { ToastCapture };
