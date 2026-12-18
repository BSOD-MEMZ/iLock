"use strict";
/**
 * Screen capture for the admin monitor. Frames are only produced while the
 * server asks for them (an administrator currently has the monitor open).
 */
const { desktopCapturer, screen } = require("electron");

// Bandwidth guard: every frame is downscaled to at most 640x500 and encoded
// with a very low JPEG quality. Many classroom PCs stream at once, so never
// forward a full-resolution screenshot.
const MAX_WIDTH = 640;
const MAX_HEIGHT = 500;

class ScreenStreamer {
  constructor(opts = {}) {
    this.onFrame = opts.onFrame || (() => {});
    this.running = false;
    this.timer = null;
    this.busy = false;
    this.intervalMs = 1500;
    this.width = 480;
    this.quality = 42;
  }

  configure({ intervalMs, width, quality }) {
    if (Number.isFinite(intervalMs)) this.intervalMs = Math.min(10000, Math.max(400, intervalMs));
    if (Number.isFinite(width)) this.width = Math.min(MAX_WIDTH, Math.max(160, width));
    if (Number.isFinite(quality)) this.quality = Math.min(50, Math.max(20, quality));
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
      const displayWidth = primary.size.width || 1;
      const displayHeight = primary.size.height || 1;
      const aspect = displayHeight / displayWidth;
      let targetWidth = this.width;
      let targetHeight = Math.round(targetWidth * aspect);
      if (targetHeight > MAX_HEIGHT) {
        targetHeight = MAX_HEIGHT;
        targetWidth = Math.round(targetHeight / aspect);
      }
      targetWidth = Math.max(1, Math.min(MAX_WIDTH, targetWidth));
      targetHeight = Math.max(1, Math.min(MAX_HEIGHT, targetHeight));
      const sources = await desktopCapturer.getSources({
        types: ["screen"],
        thumbnailSize: { width: targetWidth, height: targetHeight },
        fetchWindowIcons: false,
      });
      if (!sources.length) return;
      const src = sources.find((s) => String(s.display_id) === String(primary.id)) || sources[0];
      let image = src.thumbnail;
      if (!image || image.isEmpty()) return;
      const captured = image.getSize();
      if (captured.width !== targetWidth || captured.height !== targetHeight) {
        image = image.resize({ width: targetWidth, height: targetHeight, quality: "good" });
      }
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
