"use strict";
(() => {
  const api = window.ILock;
  const input = document.getElementById("password");
  const closeButton = document.getElementById("close");
  const cancelButton = document.getElementById("cancel");
  const confirmButton = document.getElementById("confirm");
  const errorText = document.getElementById("error");
  const lead = document.getElementById("confirm-lead");
  let busy = false;
  let successTimer = null;

  function setError(text, ok = false) {
    errorText.textContent = text || "";
    errorText.classList.toggle("ok", Boolean(text) && ok);
  }

  function setBusy(value) {
    busy = value;
    input.disabled = value;
    closeButton.disabled = value;
    cancelButton.disabled = value;
    confirmButton.disabled = value;
    confirmButton.textContent = value ? "正在退出…" : "退出程序";
  }

  async function cancel() {
    if (busy) return;
    try { await api.security.cancelExit(); } catch (e) {}
    try { await api.window.closeConfirm(); } catch (e) {}
  }

  async function submit() {
    if (busy) return;
    const password = String(input.value || "").trim();
    if (!password) {
      setError("请输入当前锁屏密码");
      try { input.focus(); } catch (e) {}
      return;
    }
    if (!/^[0-9]{4,64}$/.test(password)) {
      setError("锁屏密码为 4~64 位数字");
      return;
    }
    setError("");
    setBusy(true);
    try {
      const res = await api.security.confirmExit(password);
      if (res && res.ok) {
        input.value = "";
        lead.textContent = "验证成功，正在退出 iLock…";
        setError("");
        // The agent exits a moment after returning this reply. If that ever
        // fails, let the student retry instead of leaving the dialog stuck.
        clearTimeout(successTimer);
        successTimer = setTimeout(() => {
          if (!busy) return;
          lead.textContent = "退出后，这台学生机将不再受老师控制，锁屏计划也会停止。";
          setError("退出未完成，请稍后重试");
          setBusy(false);
        }, 5000);
        return;
      }
      setError((res && res.error) || "验证失败，请稍后再试");
    } catch (e) {
      setError((e && e.message) || "验证失败，请稍后再试");
    }
    input.value = "";
    setBusy(false);
    try { input.focus(); } catch (e2) {}
  }

  input.addEventListener("input", () => {
    const digits = String(input.value || "").replace(/[^0-9]/g, "").slice(0, 64);
    if (digits !== input.value) input.value = digits;
    if (!busy) setError("");
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      submit();
    }
  });
  confirmButton.addEventListener("click", submit);
  cancelButton.addEventListener("click", cancel);
  closeButton.addEventListener("click", cancel);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !busy) {
      event.preventDefault();
      cancel();
    }
  });

  setTimeout(() => { try { input.focus(); } catch (e) {} }, 80);
})();
