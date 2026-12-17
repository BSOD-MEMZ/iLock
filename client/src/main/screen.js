"use strict";
/**
 * Screen capture for the admin monitor. Frames are only produced while the
 * server asks for them (an administrator currently has the monitor open).
 */
const { desktopCapturer, screen } = require("electron");

class ScreenStreamer {
  constructor(opts = {}) {
    this.onFrame = opts.onFrame || (() => {});
    this.running = false;
    this.timer = null;
    this.busy = false;
    this.intervalMs = 1500;
    this.width = 480;
    this.quality = 55;
  }

  configure({ intervalMs, width, quality }) {
    if (Number.isFinite(intervalMs)) this.intervalMs = Math.min(10000, Math.max(400, intervalMs));
    if (Number.isFinite(width)) this.width = Math.min(1280, Math.max(160, width));
    if (Number.isFinite(quality)) this.quality = Math.min(95, Math.max(20, quality));
    if (this.running) { // apply immediately
      this.stop(false);
      this.start({ intervalMs: this.intervalMs, width: this.width, quality: this.quality });
    }
  }

  start({ intervalMs, width, quality } = {}) {
    this.configure({ intervalMs, width, quality });
    if (this.running) return;
    this.running = true;
    this._tick();
    this.timer = setInterval(() => this._tick(), this.intervalMs);
  }

  stop(notify = true) {
    this.running = false;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (notify) this.onStopped && this.onStopped();
  }

  async _tick() {
    if (!this.running || this.busy) return;
    this.busy = true;
    try {
      const primary = screen.getPrimaryDisplay();
      const scale = primary.scaleFactor || 1;
      const height = Math.round(this.width * (primary.size.height / primary.size.width));
      const sources = await desktopCapturer.getSources({
        types: ["screen"],
        thumbnailSize: { width: Math.round(this.width * scale), height: Math.round(height * scale) },
        fetchWindowIcons: false,
      });
      if (!sources.length) return;
      const src = sources.find((s) => String(s.display_id) === String(primary.id)) || sources[0];
      const image = src.thumbnail;
      if (!image || image.isEmpty()) return;
      const size = image.getSize();
      const jpeg = image.toJPEG(Math.round(this.quality));
      if (jpeg && jpeg.length) {
        this.onFrame({ jpeg: jpeg.toString("base64"), w: size.width, h: size.height, ts: new Date().toISOString() });
      }
    } catch (e) {
      // Capture can fail while the session is locked; try again next tick.
    } finally {
      this.busy = false;
    }
  }
}

module.exports = { ScreenStreamer };
