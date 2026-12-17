"use strict";
/** Shared state shape helpers used by the main process and preload. */

const crypto = require("crypto");

function fingerprint(info) {
  const raw = [info.machineId, info.username, info.hostname].filter(Boolean).join("|");
  return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 32);
}

function sanitizeUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol === "http:" || u.protocol === "https:") return u.toString();
  } catch (e) {}
  return "";
}

function contentTypeFor(url) {
  const ext = String(url || "").split("?")[0].split(".").pop().toLowerCase();
  return {
    jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif",
    mp4: "video/mp4", webm: "video/webm", svg: "image/svg+xml",
  }[ext] || "application/octet-stream";
}

module.exports = { fingerprint, sanitizeUrl, contentTypeFor };
