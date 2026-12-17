"use strict";
/** WebSocket connection to the iLock server with reconnect/heartbeat. */

const { EventEmitter } = require("events");

class Connection extends EventEmitter {
  constructor({ serverUrl, helloFn, logger = console }) {
    super();
    this.serverUrl = serverUrl;
    this.helloFn = helloFn;
    this.logger = logger;
    this.ws = null;
    this.state = "disconnected"; // disconnected | connecting | connected
    this.retry = 0;
    this.retryTimer = null;
    this.pingTimer = null;
    this.lastMessageAt = 0;
    this.manualClose = false;
    this.stopped = true;
    this.connectedSince = 0;
    this.lastError = null;
  }

  static wsUrl(serverUrl) {
    const u = new URL(serverUrl);
    u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
    u.pathname = "/ws/client";
    u.search = "";
    u.hash = "";
    return u.toString();
  }

  setServerUrl(url) {
    const changed = url !== this.serverUrl;
    this.serverUrl = url;
    if (changed) this.reconnectNow();
  }

  start() {
    this.stopped = false;
    this.manualClose = false;
    this._connect();
  }

  stop() {
    this.stopped = true;
    this.manualClose = true;
    clearTimeout(this.retryTimer);
    clearInterval(this.pingTimer);
    this._teardown();
    this._setState("disconnected");
  }

  reconnectNow() {
    if (this.stopped) return;
    clearTimeout(this.retryTimer);
    this.retry = 0;
    this._teardown();
    this._connect();
  }

  _setState(s) {
    if (this.state === s) return;
    this.state = s;
    this.emit("state", { state: s, connected: s === "connected", error: this.lastError });
  }

  _teardown() {
    clearInterval(this.pingTimer);
    this.pingTimer = null;
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      try {
        ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
        ws.close();
      } catch (e) {}
    }
  }

  _connect() {
    if (this.stopped) return;
    let url;
    try {
      url = Connection.wsUrl(this.serverUrl);
    } catch (e) {
      this.lastError = "服务器地址无效";
      this._setState("disconnected");
      this._scheduleRetry();
      return;
    }
    this._teardown();
    this._setState("connecting");
    let ws;
    try {
      ws = new WebSocket(url);
    } catch (e) {
      this.lastError = e.message;
      this._setState("disconnected");
      this._scheduleRetry();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.retry = 0;
      this.lastError = null;
      this.connectedSince = Date.now();
      this.lastMessageAt = Date.now();
      try {
        ws.send(JSON.stringify(this.helloFn()));
      } catch (e) {
        this.logger.warn("[conn] hello send failed:", e.message);
      }
      this._setState("connected");
      clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        if (this.ws !== ws) return;
        if (Date.now() - this.lastMessageAt > 45000) {
          // Connection is silently dead; drop it so reconnect kicks in.
          try { ws.close(); } catch (e) {}
          return;
        }
        try { ws.send(JSON.stringify({ type: "heartbeat", ts: Date.now() })); } catch (e) {}
      }, 15000);
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this.lastMessageAt = Date.now();
      let msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      this.emit("message", msg);
    };
    ws.onerror = (ev) => {
      if (this.ws !== ws) return;
      this.lastError = "连接错误";
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      clearInterval(this.pingTimer);
      this.pingTimer = null;
      this._setState("disconnected");
      if (!this.stopped) this._scheduleRetry();
    };
  }

  _scheduleRetry() {
    if (this.stopped) return;
    clearTimeout(this.retryTimer);
    const delay = Math.min(15000, 800 * Math.pow(1.6, this.retry++));
    this.retryTimer = setTimeout(() => this._connect(), delay);
  }

  send(obj) {
    if (!this.ws || this.ws.readyState !== 1) return false;
    try {
      this.ws.send(JSON.stringify(obj));
      return true;
    } catch (e) {
      return false;
    }
  }
}

module.exports = { Connection };
