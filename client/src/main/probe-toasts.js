"use strict";
/**
 * Fire a couple of real Windows toasts to verify toast capture end to end.
 * Run with:  npx electron src/main/probe-toasts.js
 */
const { app, Notification } = require("electron");
const { ToastCapture } = require("./toast");

app.setAppUserModelId("iLock.Client");
app.whenReady().then(async () => {
  const cap = new ToastCapture({ pollMs: 1000 });
  cap.onItems = (added, all) => {
    for (const t of added) console.log("CAPTURED_TOAST", JSON.stringify({ app: t.app, title: t.title, body: t.body }));
    if (all.length >= 2) { cap.stop(); app.quit(); }
  };
  await cap.init();
  setTimeout(() => {
    new Notification({ title: "iLock 探针通知 1", body: "用于验证系统通知捕获（普通消息）", silent: true }).show();
    new Notification({ title: "iLock 探针通知 2", body: "第二条：包含较长内容，用于确认正文解析。", silent: true }).show();
  }, 800);
  setTimeout(() => { console.log("TIMEOUT_NO_CAPTURE"); app.quit(); }, 20000);
});
