"use strict";
(() => {
  const wrap = document.getElementById("msg-wrap");
  const titleEl = document.getElementById("msg-title");
  const bodyEl = document.getElementById("msg-body");
  const levelEl = document.getElementById("msg-level");
  function show(msg) {
    if (!msg) return;
    const level = msg.level || "info";
    wrap.classList.remove("important", "urgent");
    if (level === "important" || level === "urgent") wrap.classList.add(level);
    levelEl.textContent = level === "urgent" ? "紧急" : level === "important" ? "重要" : "";
    titleEl.textContent = msg.title || "";
    bodyEl.textContent = msg.body || "";
    bodyEl.style.display = msg.body ? "-webkit-box" : "none";
  }
  // The popup window receives each message directly from the main process.
  window.ILock.messageData.onData((msg) => show(msg));
})();
