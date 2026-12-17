"use strict";
/** Windows helper commands: shutdown, restart, autostart, kiosk helpers. */
const { execFile, spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");

function run(file, args, timeout = 15000) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err && err.code ? err.code : 0, stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
  });
}

function shutdownComputer(mode = "shutdown") {
  if (process.platform !== "win32") return Promise.resolve({ ok: false, error: "仅支持 Windows" });
  const args = mode === "restart" ? ["/r", "/t", "1", "/f"] : ["/s", "/t", "1", "/f"];
  return run("shutdown.exe", args).then((r) => (r.ok ? r : { ok: false, error: r.stderr || "shutdown 失败" }));
}

/** Enumerate start-menu apps (AppID -> display name), used by the app launcher widget. */
function listStartApps() {
  return new Promise((resolve) => {
    if (process.platform !== "win32") return resolve([]);
    const script = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-StartApps | Select-Object Name,AppID | ConvertTo-Json -Compress";
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script],
      { windowsHide: true, timeout: 15000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        if (err) return resolve([]);
        try {
          let data = JSON.parse(String(stdout || "[]"));
          if (!Array.isArray(data)) data = [data];
          const list = data.map((a) => ({ name: String(a.Name || ""), appId: String(a.AppID || "") }))
            .filter((a) => a.name && a.appId && !/^unins|卸载/i.test(a.name));
          resolve(list.slice(0, 300));
        } catch (e) { resolve([]); }
      });
  });
}

function launchApp(appId) {
  if (!appId || typeof appId !== "string") return Promise.resolve({ ok: false });
  // "explorer.exe shell:AppsFolder\<AppID>" launches UWP & Win32 start apps alike.
  return new Promise((resolve) => {
    try {
      const child = spawn("explorer.exe", [`shell:AppsFolder\\${appId}`], { detached: true, stdio: "ignore", windowsHide: true });
      child.on("error", () => resolve({ ok: false }));
      child.unref();
      resolve({ ok: true });
    } catch (e) { resolve({ ok: false }); }
  });
}

function setAutostart(enabled, exePath, args = "--autostart") {
  if (process.platform !== "win32") return;
  const runKey = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
  const name = "iLockClient";
  try {
    if (enabled) {
      const { execFileSync } = require("child_process");
      execFileSync("reg.exe", ["add", runKey, "/v", name, "/t", "REG_SZ", "/d", `"${exePath}" ${args}`, "/f"], { windowsHide: true });
    } else {
      const { execFileSync } = require("child_process");
      execFileSync("reg.exe", ["delete", runKey, "/v", name, "/f"], { windowsHide: true });
    }
  } catch (e) {}
}

function getUsername() {
  try { return os.userInfo().username; } catch (e) { return process.env.USERNAME || ""; }
}

module.exports = { run, shutdownComputer, listStartApps, launchApp, setAutostart, getUsername };
