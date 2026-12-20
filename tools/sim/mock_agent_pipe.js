"use strict";
/**
 * Minimal stand-in for iLockAgent.exe over the UI named pipe, used only to
 * measure the on-demand Electron UI's memory/CPU in tools/sim/ui_perf.py.
 * It replies with a locked snapshot and opens the lock window, then stays
 * connected until the Electron process exits.
 */
const net = require("net");

const PIPE = "\\\\.\\pipe\\iLockAgentUI";
const now = Date.now();
const iso = (ms) => new Date(ms).toISOString();

function snapshots() {
  return [
    { type: "info", data: {
      version: "0.1.0", serverUrl: "http://127.0.0.1:9", connected: true,
      deviceId: "dPERFPERFPERF", hostname: "PERF-PC", username: "student",
      isDev: false, locked: true,
    } },
    { type: "conn", data: {
      state: "connected", connected: true, serverUrl: "http://127.0.0.1:9", error: null,
    } },
    { type: "lock", data: {
      locked: true, source: "schedule", scheduleName: "性能测试",
      scheduleEnd: iso(now + 3600 * 1000), scheduleId: 1, override: null, overrideUntil: null,
      nextChangeAt: iso(now + 3600 * 1000), nextLocked: false,
      licenseNotice: "上课时间，请专注课堂", schoolName: "iLock 课堂",
      lockPersonalization: false, globalWallpaper: null, serverConfigSynced: true,
      scheduleActive: true,
    } },
    { type: "config", data: { unlockEnabled: true, unlockDurationMinutes: 15, unlockPinLength: 6 } },
    { type: "prefs", data: {} },
    { type: "messages", data: [] },
    { type: "toasts", data: [] },
  ];
}

const server = net.createServer((socket) => {
  let buffer = "";
  socket.setEncoding("utf8");
  const send = (obj) => {
    try { socket.write(JSON.stringify(obj) + "\n"); } catch (e) {}
  };
  socket.on("data", (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch (e) { continue; }
      if (msg.type === "ui-hello") {
        for (const item of snapshots()) send(item);
        send({ type: "open", target: "lock" });
      } else if (msg.type === "rpc") {
        send({ type: "rpc-result", id: msg.id, ok: true, result: {} });
      }
    }
  });
  socket.on("error", () => {});
  socket.on("close", () => {});
});

server.listen(PIPE, () => {
  console.log("mock-agent-pipe listening");
});
