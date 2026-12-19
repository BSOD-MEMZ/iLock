"use strict";
/** A tiny popup used to show teacher messages. */

const path = require("path");

class MessagePopup {
  constructor({ preload, iconPath, onClosed } = {}) {
    this.preload = preload;
    this.iconPath = iconPath;
    this.onClosed = onClosed;
    this.win = null;
    this.queue = [];
    this.current = null;
    this.durationMs = 12000;
  }

  show(message) {
    if (!message) return;
    this.queue.push(message);
    if (!this.win) this._openNext();
  }

  /** True while a popup is on screen or its follow-up queue is not empty. */
  isBusy() {
    return Boolean(this.win || this.queue.length);
  }

  _openNext() {
    const msg = this.queue.shift();
    if (!msg) return;
    const { BrowserWindow } = require("electron");
    const width = 460, height = 180;
    let bottom = 60;
    try {
      const { screen } = require("electron");
      const area = screen.getPrimaryDisplay().workArea;
      const dw = width, dh = height;
      // Position computed outside via setPosition below to keep it centered horizontally.
      this._pos = { x: Math.round(area.x + (area.width - dw) / 2), y: Math.round(area.y + area.height - dh - 48) };
    } catch (e) { this._pos = { x: 400, y: 600 }; }
    const win = new BrowserWindow({
      width, height, x: this._pos.x, y: this._pos.y,
      frame: false, transparent: true, resizable: false, minimizable: false, maximizable: false,
      skipTaskbar: true, alwaysOnTop: true, focusable: false, show: false,
      hasShadow: false, backgroundColor: "#00000000",
      webPreferences: {
        preload: this.preload,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        additionalArguments: ["--ilock-page=message"],
      },
    });
    // Teacher messages must never disappear behind a student's other windows,
    // regardless of the lock-screen "置顶" preference. Use the screen-saver
    // level so the popup is visible over full-screen and topmost apps too.
    try { win.setAlwaysOnTop(true, "screen-saver"); } catch (e) {}
    try { win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch (e) {}
    win.loadFile(path.join(__dirname, "..", "renderer", "message.html"));
    this.win = win;
    this.current = msg;
    win.once("ready-to-show", () => {
      try { win.setAlwaysOnTop(true, "screen-saver"); win.moveTop(); } catch (e) {}
      win.showInactive();
      win.webContents.send("message:data", msg);
    });
    win.on("closed", () => {
      if (this.win === win) {
        this.win = null;
        this.current = null;
        if (this.queue.length) setTimeout(() => this._openNext(), 350);
        if (typeof this.onClosed === "function") {
          try { this.onClosed(); } catch (e) {}
        }
      }
    });
    const ttl = msg.level === "urgent" ? 20000 : msg.level === "important" ? 16000 : 10000;
    setTimeout(() => {
      if (this.win === win) { try { win.close(); } catch (e) {} }
    }, ttl);
  }

  closeAll() {
    this.queue = [];
    if (this.win) { try { this.win.close(); } catch (e) {} }
  }

  destroy() {
    this.queue = [];
    if (this.win) { try { this.win.destroy(); } catch (e) {} this.win = null; }
  }
}

module.exports = { MessagePopup };
