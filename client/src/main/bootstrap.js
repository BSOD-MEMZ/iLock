"use strict";
/** Assemble the client launch configuration (bootstrap.json) and validate env. */
const fs = require("fs");
const path = require("path");
const http = require("http");

function readBootstrap(exeDir) {
  try {
    const p = path.join(exeDir, "bootstrap.json");
    if (fs.existsSync(p)) {
      let text = fs.readFileSync(p, "utf8");
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
      const data = JSON.parse(text);
      if (data && typeof data.serverUrl === "string") return data;
    }
  } catch (e) {}
  return null;
}

function normalizeServerUrl(url) {
  const s = String(url || "").trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    return u.toString().replace(/\/+$/, "");
  } catch (e) { return ""; }
}

/** Update bootstrap.json (used by the installer and the settings page). */
function writeBootstrap(exeDir, serverUrl, enrollmentKey) {
  const url = normalizeServerUrl(serverUrl);
  if (!url) throw new Error("invalid serverUrl");
  const p = path.join(exeDir, "bootstrap.json");
  fs.writeFileSync(p, JSON.stringify({ serverUrl: url, enrollmentKey: enrollmentKey || "" }, null, 2), "utf8");
  return p;
}

/** Quick reachability probe (used by install.ps1 and settings). */
function probeServer(serverUrl, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(serverUrl); } catch (e) { resolve({ ok: false, error: "invalid URL" }); return; }
    const req = http.get({ hostname: u.hostname, port: u.port || (u.protocol === "https:" ? 443 : 80), path: "/api/health", timeout: timeoutMs }, (res) => {
      let data = "";
      res.on("data", (c) => { data += c; });
      res.on("end", () => {
        try {
          const j = JSON.parse(data);
          resolve({ ok: res.statusCode === 200 && j.ok === true, status: res.statusCode, data: j });
        } catch (e) { resolve({ ok: false, status: res.statusCode }); }
      });
    });
    req.on("error", (e) => resolve({ ok: false, error: e.message }));
    req.on("timeout", () => { req.destroy(); resolve({ ok: false, error: "timeout" }); });
  });
}

module.exports = { readBootstrap, normalizeServerUrl, writeBootstrap, probeServer };

if (require.main === module) {
  const [, , cmd, ...args] = process.argv;
  if (cmd === "probe") {
    probeServer(args[0]).then((r) => { console.log(JSON.stringify(r)); process.exit(r.ok ? 0 : 1); });
  } else if (cmd === "set-bootstrap") {
    try { console.log(writeBootstrap(args[0], args[1], args[2])); } catch (e) { console.error(e.message); process.exit(1); }
  } else {
    console.log("usage: bootstrap.js probe <url> | set-bootstrap <exeDir> <url> [key]");
  }
}
