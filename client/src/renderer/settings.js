"use strict";
/** 学生端设置窗口逻辑。 */
(() => {
  const api = window.ILock;
  const presets = window.ILOCK_PRESETS;
  const A = window.ILockAppearance;
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));

  let prefs = presets.normalizePrefs({});
  let info = {};
  let lockState = {};
  let connected = false;
  let connState = "";
  let connError = null;
  let connFieldDirty = false;
  const WIDGET_LABELS = {
    clock: "大时钟",
    date: "日期与星期",
    notice: "锁屏寄语",
    lockInfo: "锁定原因提示",
    nextChange: "锁定计划卡片",
    messages: "老师消息卡片",
    notifications: "系统通知卡片",
  };
  let widgetToggles = {};
  let currentTheme = null;
  let currentThemeKey = "";
  let themeSeq = 0;

  // ------------------------------------------------------------ save
  let saveTimer = null;
  function save(partial, immediate = false) {
    prefs = presets.normalizePrefs(Object.assign({}, prefs, partial));
    const previewPromise = applyPreview();
    clearTimeout(saveTimer);
    const doSave = async () => {
      try { const saved = await api.prefs.set(prefs); prefs = presets.normalizePrefs(saved); }
      catch (e) { console.error("save prefs failed", e); }
    };
    if (immediate) doSave(); else saveTimer = setTimeout(doSave, 180);
    return previewPromise;
  }

  // ------------------------------------------------------------ preview
  function fitPreview() {
    const box = document.querySelector(".st-preview");
    const inner = document.querySelector(".preview-canvas");
    if (!box || !inner) return;
    const scale = Math.min(2, Math.max(0.6, box.clientWidth / 480));
    inner.style.transform = `scale(${scale})`;
    inner.style.width = "480px";
    box.style.height = Math.round(270 * scale) + "px";
  }
  function themeKey() {
    return `${prefs.wallpaper}|${prefs.wallpaperRev || 0}|${prefs.accent}|${prefs.theme}`;
  }
  function previewColorVars(theme) {
    const canvas = $(".preview-canvas");
    if (!canvas || !theme) return;
    const c = theme.scheme.colors;
    const m = window.ILockMonet;
    canvas.style.setProperty("--pv-text", c.onSurface);
    canvas.style.setProperty("--pv-text-2", c.onSurfaceVariant);
    canvas.style.setProperty("--pv-text-3", m.rgba(c.onSurfaceVariant, 0.78));
    // The lock screen's Material cards are opaque (no glass), so the preview
    // must not advertise translucency either.
    canvas.style.setProperty("--pv-surface", c.surfaceContainerHigh);
    canvas.style.setProperty("--pv-surface-2", c.surfaceContainerHighest);
    canvas.style.setProperty("--pv-accent", c.primary);
    canvas.dataset.monetSource = theme.source;
    canvas.dataset.seed = theme.seed;
  }
  async function resolvePreviewTheme() {
    const key = themeKey();
    if (currentTheme && currentThemeKey === key) return currentTheme;
    const seq = ++themeSeq;
    let theme;
    try { theme = await A.resolveTheme(prefs, presets); }
    catch (e) { return currentTheme; }
    if (seq !== themeSeq) return currentTheme;
    currentTheme = theme;
    currentThemeKey = key;
    return theme;
  }
  function applyWindowScheme(theme) {
    if (!theme || !window.ILockMonet) return;
    const darkOS = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
    const scheme = darkOS ? theme.darkScheme : theme.lightScheme;
    for (const [name, value] of Object.entries(window.ILockMonet.schemeCssVariables(scheme))) {
      document.documentElement.style.setProperty(name, value);
    }
  }
  async function applyPreview() {
    fitPreview();
    const root = document.body;
    A.applyWallpaper(root, prefs, presets);
    const theme = await resolvePreviewTheme();
    previewColorVars(theme);
    applyWindowScheme(theme);
    applyPreviewContent();
  }
  function applyPreviewContent() {
    const now = new Date();
    const parts = A.clockParts(now, prefs);
    const clock = $("#pv-clock");
    if (clock) {
      clock.style.display = prefs.widgets.clock ? "" : "none";
      clock.innerHTML = "";
      const hourLine = document.createElement("span");
      hourLine.className = "pv-clock-line";
      hourLine.textContent = parts.hour;
      if (parts.period) {
        const period = document.createElement("span");
        period.className = "pv-clock-suffix";
        period.textContent = parts.period;
        hourLine.append(period);
      }
      const minuteLine = document.createElement("span");
      minuteLine.className = "pv-clock-line";
      minuteLine.textContent = parts.minute;
      if (parts.showSeconds) {
        const seconds = document.createElement("span");
        seconds.className = "pv-clock-suffix pv-clock-seconds";
        seconds.textContent = ":" + parts.second;
        minuteLine.append(seconds);
      }
      clock.append(hourLine, minuteLine);
      clock.setAttribute("aria-label", A.formatTime(now, prefs));
    }
    const pvDate = $("#pv-date");
    if (pvDate) {
      pvDate.style.display = prefs.widgets.date ? "" : "none";
      pvDate.textContent = A.formatDate(now);
    }
    const notice = $("#pv-notice");
    const showNotice = prefs.widgets.notice && serverLockNotice();
    notice.textContent = stateNotice();
    notice.style.display = showNotice ? "" : "none";

    const nextCard = $("#pv-card-next");
    if (nextCard) nextCard.style.display = prefs.widgets.nextChange ? "" : "none";
    const msgCard = $("#pv-card-msg");
    if (msgCard) msgCard.style.display = prefs.widgets.messages ? "" : "none";
    const sysCard = $("#pv-card-sys");
    if (sysCard) sysCard.style.display = prefs.widgets.notifications ? "" : "none";
    A.renderNextCard($("#pv-next"), lockState && lockState.locked ? lockState : null, { preview: true });
  }
  let serverCfgInfo = { schoolName: "iLock 课堂", licenseNotice: "" };
  function serverSchool() { return serverCfgInfo.schoolName; }
  function serverLockNotice() { return serverCfgInfo.licenseNotice || "上课时间，请专注课堂"; }
  function stateNotice() { return prefs.customText ? `${serverLockNotice()} · ${prefs.customText}` : serverLockNotice(); }

  // ------------------------------------------------------------ appearance controls
  function renderWallpapers() {
    const grid = $("#wp-grid");
    grid.innerHTML = "";
    for (const wp of presets.WALLPAPERS) {
      const id = "preset:" + wp.id;
      const b = document.createElement("button");
      b.className = "wp-item" + (prefs.wallpaper === id ? " selected" : "");
      b.title = wp.name;
      const sw = document.createElement("div"); sw.className = "swatch"; sw.style.background = wp.css;
      const name = document.createElement("span"); name.className = "name"; name.textContent = wp.name;
      b.append(sw, name);
      b.addEventListener("click", () => chooseWallpaper(id));
      grid.append(b);
    }
    const custom = document.createElement("button");
    const customActive = prefs.wallpaper.startsWith("custom:");
    custom.className = "wp-item custom" + (customActive ? " selected" : "");
    if (customActive) {
      const img = document.createElement("img");
      img.src = prefs.wallpaper.slice(7);
      custom.append(img);
    }
    const lbl = document.createElement("span"); lbl.textContent = "自定义图片";
    custom.append(lbl);
    custom.addEventListener("click", () => { syncCustomVisibility(true); $("#wp-url").focus(); });
    grid.append(custom);
    syncCustomVisibility();
  }
  // A wallpaper change re-evaluates Monet for built-in and custom images.
  function chooseWallpaper(value) {
    A.clearThemeCache();
    currentTheme = null;
    currentThemeKey = "";
    const promise = save({ wallpaper: value, accent: "monet", wallpaperRev: (prefs.wallpaperRev || 0) + 1 }, true);
    renderWallpapers();
    renderThemeAndAccents();
    syncCustomVisibility();
    if (promise && typeof promise.then === "function") promise.then(() => renderThemeAndAccents());
  }
  function syncCustomVisibility(focus = false) {
    const box = $("#custom-wp");
    const active = prefs.wallpaper.startsWith("custom:");
    box.classList.toggle("hidden", !active && !focus);
    if (active) {
      const url = prefs.wallpaper.slice(7);
      if (url.startsWith("http") || url.startsWith("file")) $("#wp-url").value = url;
    }
  }
  function renderThemeAndAccents() {
    // The primary colour is fixed to the wallpaper's Monet palette; only the
    // light/dark theme choice remains configurable.
    $$("#theme-seg md-outlined-segmented-button").forEach((b) => { b.selected = b.dataset.v === prefs.theme; });
  }
  function setSlider(id, outId, value, fmt) {
    const s = $("#" + id); const o = $("#" + outId);
    s.value = Number(value);
    o.textContent = fmt(value);
  }
  function renderSliders() {
    setSlider("s-blur", "o-blur", prefs.wallpaperBlur, (v) => v + "px");
    setSlider("s-dim", "o-dim", Math.round(prefs.wallpaperDim * 100), (v) => v + "%");
  }

  // ------------------------------------------------------------ widgets
  function renderWidgetControls() {
    const list = $("#widget-toggles");
    list.innerHTML = "";
    widgetToggles = {};
    for (const [key, label] of Object.entries(WIDGET_LABELS)) {
      const line = document.createElement("div"); line.className = "toggle-line";
      const sp = document.createElement("span"); sp.textContent = label;
      const sw = document.createElement("md-switch");
      sw.selected = Boolean(prefs.widgets[key]);
      sw.setAttribute("aria-label", label);
      sw.addEventListener("change", () => {
        save({ widgets: Object.assign({}, prefs.widgets, { [key]: sw.selected }) }, true);
      });
      line.append(sp, sw); list.append(line);
      widgetToggles[key] = sw;
    }
    $("#t-clock24").selected = prefs.clock24;
    $("#t-seconds").selected = prefs.showSeconds;
    $("#custom-text").value = prefs.customText || "";
  }
  function renderBehavior() {
    $("#t-always-on-top").selected = Boolean(prefs.alwaysOnTop);
    $("#t-keep-focus").selected = prefs.keepFocus !== false;
    // Unlock instructions reflect what the server told us.
    const note = $("#unlock-note");
    if (note) {
      if (lockState && lockState.locked) note.textContent = "屏幕当前处于锁定状态。请回到锁屏界面，通过「输入密码解锁」解除锁定。";
      else if (unlocked_pw_enabled) note.textContent = `管理员已开启学生密码解锁，锁定后可在锁屏界面输入密码提前解锁，解锁时长约 ${unlocked_pw_minutes} 分钟。`;
      else note.textContent = "管理员未开启学生密码解锁；锁定后需要老师手动解锁。";
    }
  }
  let unlocked_pw_enabled = false, unlocked_pw_minutes = 15;

  // ------------------------------------------------------------ connection / status
  function renderConnectionInfo() {
    const grid = $("#conn-info");
    if (!grid) return;
    grid.innerHTML = "";
    const stateText = connected
      ? "已连接"
      : info.serverUrl
        ? (connError ? "连接异常" : (connState === "connecting" ? "连接中…" : "未连接"))
        : "未配置服务器";
    const rows = [
      ["服务器地址", info.serverUrl || "未配置"],
      ["连接状态", stateText],
      ["设备 ID", info.deviceId || "尚未登记"],
    ];
    if (connError && info.serverUrl) rows.push(["最近错误", connError]);
    for (const [k, v] of rows) {
      const d = document.createElement("div"); d.className = "kv";
      const a = document.createElement("div"); a.className = "k"; a.textContent = k;
      const b = document.createElement("div"); b.className = "v"; b.textContent = String(v);
      d.append(a, b); grid.append(d);
    }
  }
  function renderConnection() {
    const pill = $("#st-conn-pill");
    if (pill) pill.classList.toggle("on", connected);
    const text = $("#st-conn-text");
    if (text) {
      text.textContent = connected
        ? "已连接"
        : info.serverUrl
          ? (connError ? "连接异常" : "连接中…")
          : "未配置服务器";
    }
    const field = $("#conn-url");
    if (field && !connFieldDirty && document.activeElement !== field) {
      field.value = info.serverUrl || "";
    }
    renderConnectionInfo();
  }
  function setConnectionResult(text, kind) {
    const node = $("#conn-result");
    if (!node) return;
    node.textContent = text || "";
    node.classList.toggle("ok", kind === "ok");
    node.classList.toggle("error", kind === "error");
  }
  function setConnectionBusy(busy) {
    for (const id of ["#conn-save", "#conn-reconnect"]) {
      const node = $(id);
      if (node) node.disabled = Boolean(busy);
    }
  }
  function renderStatus() {
    const grid = $("#status-grid");
    grid.innerHTML = "";
    const rows = [
      ["客户端版本", info.version || "—"],
      ["服务器", info.serverUrl || "未配置"],
      ["连接状态", connected ? "已连接" : "未连接"],
      ["设备 ID", info.deviceId || "尚未登记"],
      ["当前锁定状态", lockState.locked ? (lockState.source === "schedule" ? "计划锁定中" : lockState.source === "manual" ? "老师手动锁定" : "已锁定") : "未锁定"],
      ["主机名", info.hostname || "—"],
      ["运行环境", info.isDev ? "开发模式" : "安装版"],
    ];
    for (const [k, v] of rows) {
      const d = document.createElement("div"); d.className = "kv";
      const a = document.createElement("div"); a.className = "k"; a.textContent = k;
      const b = document.createElement("div"); b.className = "v"; b.textContent = String(v);
      d.append(a, b); grid.append(d);
    }
  }
  async function renderHistory() {
    try {
      const [messages, toasts] = await Promise.all([api.messages.list(), api.toasts.list()]);
      const mb = $("#st-messages"); mb.innerHTML = "";
      if (!messages || !messages.length) { const d = document.createElement("div"); d.className = "st-hint"; d.textContent = "暂无老师消息"; mb.append(d); }
      else for (const m of messages.slice(-10).reverse()) {
        const d = document.createElement("div"); d.className = "st-msg";
        const t = document.createElement("div"); t.className = "t"; t.textContent = m.title || "消息";
        const b = document.createElement("div"); b.className = "b"; b.textContent = m.body || "";
        const meta = document.createElement("div"); meta.className = "m"; meta.textContent = (m.ts ? new Date(m.ts).toLocaleString("zh-CN", { hour12: false }) : "") + " · " + ({ urgent: "紧急", important: "重要" }[m.level] || "普通");
        d.append(t); if (m.body) d.append(b); d.append(meta); mb.append(d);
      }
      const tb = $("#st-toasts"); tb.innerHTML = "";
      if (!toasts || !toasts.length) { const d = document.createElement("div"); d.className = "st-hint"; d.textContent = "暂无系统通知"; tb.append(d); }
      else for (const t of toasts.slice(0, 10)) {
        const d = document.createElement("div"); d.className = "st-msg";
        const tt = document.createElement("div"); tt.className = "t"; tt.textContent = t.title || "";
        const b = document.createElement("div"); b.className = "b"; b.textContent = t.body || "";
        const meta = document.createElement("div"); meta.className = "m"; meta.textContent = (t.app || "系统通知") + " · " + (t.ts ? new Date(t.ts).toLocaleString("zh-CN", { hour12: false }) : "");
        d.append(tt); if (t.body) d.append(b); d.append(meta); tb.append(d);
      }
    } catch (e) {}
  }

  // ------------------------------------------------------------ nav
  function showPanel(name) {
    $$(".st-tab").forEach((t) => t.classList.toggle("active", t.dataset.panel === name));
    $$(".st-panel").forEach((p) => p.classList.toggle("hidden", p.dataset.panel !== name));
    if (name === "status") { renderStatus(); renderHistory(); }
    if (name === "connection") { renderConnection(); setConnectionResult("", ""); }
  }

  // ------------------------------------------------------------ events
  function bindEvents() {
    $$(".st-tab").forEach((t) => t.addEventListener("click", () => showPanel(t.dataset.panel)));
    $("#st-done").addEventListener("click", () => api.window.closeSettings());
    $("#st-reset").addEventListener("click", async () => {
      if (!confirm("确定恢复所有外观设置为默认值吗？")) return;
      prefs = presets.normalizePrefs(await api.prefs.reset());
      renderAll();
      save({}, true);
    });

    const connUrlField = $("#conn-url");
    if (connUrlField) {
      connUrlField.addEventListener("input", () => {
        connFieldDirty = true;
        setConnectionResult("", "");
      });
    }
    const connKeyField = $("#conn-enroll-key");
    if (connKeyField) {
      connKeyField.addEventListener("input", () => setConnectionResult("", ""));
    }
    const saveConnection = async () => {
      const rawUrl = $("#conn-url") ? $("#conn-url").value.trim() : "";
      const key = $("#conn-enroll-key") ? $("#conn-enroll-key").value.trim() : "";
      if (!/^https?:\/\/[^\s]+$/i.test(rawUrl)) {
        setConnectionResult("请输入以 http:// 或 https:// 开头、且不含空格的服务器地址", "error");
        return;
      }
      const normalizedUrl = rawUrl.replace(/\/+$/, "");
      setConnectionResult("正在保存并重连…", "");
      setConnectionBusy(true);
      try {
        const res = await api.connection.setServer(normalizedUrl, key);
        if (!res || !res.ok) {
          setConnectionResult((res && res.error) || "保存服务器地址失败", "error");
          return;
        }
        info.serverUrl = String(res.serverUrl || normalizedUrl).replace(/\/+$/, "");
        connected = false;
        info.connected = false;
        connState = "connecting";
        connError = null;
        connFieldDirty = false;
        if ($("#conn-url")) $("#conn-url").value = info.serverUrl;
        if ($("#conn-enroll-key")) $("#conn-enroll-key").value = "";
        if (res.bootstrapUpdated === false) {
          setConnectionResult("服务器地址已保存，正在重连；但安装目录中的 bootstrap.json 未能写入，重启后可能仍使用安装脚本下发的地址。", "error");
        } else {
          setConnectionResult("已保存，正在连接服务器…", "ok");
        }
        renderConnection();
        renderStatus();
      } catch (e) {
        setConnectionResult((e && e.message) || "保存服务器地址失败", "error");
      } finally {
        setConnectionBusy(false);
      }
    };
    if ($("#conn-save")) $("#conn-save").addEventListener("click", saveConnection);
    if ($("#conn-reconnect")) {
      $("#conn-reconnect").addEventListener("click", async () => {
        const typed = ($("#conn-url") ? $("#conn-url").value.trim() : "").replace(/\/+$/, "");
        if (typed && typed !== (info.serverUrl || "").replace(/\/+$/, "")) {
          setConnectionResult("服务器地址有改动，请点击「保存并重连」", "error");
          return;
        }
        if (!info.serverUrl) {
          setConnectionResult("请先填写并保存服务器地址", "error");
          return;
        }
        setConnectionResult("正在重连…", "");
        setConnectionBusy(true);
        try {
          const res = await api.connection.reconnect();
          if (res && res.ok) setConnectionResult("正在尝试重新连接…", "ok");
          else setConnectionResult((res && res.error) || "重连失败，请检查服务器地址", "error");
        } catch (e) {
          setConnectionResult("重连失败，请检查服务器地址", "error");
        } finally {
          setConnectionBusy(false);
        }
      });
    }

    $("#theme-seg").addEventListener("segmented-button-set-selection", (e) => {
      const button = e.detail && e.detail.button;
      const value = button && button.dataset && button.dataset.v;
      if (!value) return;
      save({ theme: value }, true);
      renderThemeAndAccents();
    });
    $("#s-blur").addEventListener("input", (e) => { setSlider("s-blur", "o-blur", e.target.value, (v) => v + "px"); save({ wallpaperBlur: Number(e.target.value) }); });
    $("#s-dim").addEventListener("input", (e) => { setSlider("s-dim", "o-dim", e.target.value, (v) => v + "%"); save({ wallpaperDim: Number(e.target.value) / 100 }); });

    $("#wp-url").addEventListener("change", (e) => {
      let url = e.target.value.trim();
      if (!url) return;
      if (!/^(https?:|file:|data:image\/)/i.test(url)) {
        alert("请输入以 http(s):// 或 file:/// 开头的图片地址，或使用「选择本地图片」。");
        return;
      }
      chooseWallpaper("custom:" + url);
    });
    $("#wp-apply").addEventListener("click", () => $("#wp-url").dispatchEvent(new Event("change")));
    $("#wp-pick").addEventListener("click", async () => {
      const res = await api.wallpaper.pickLocal();
      if (res && res.ok && res.fileUrl) {
        $("#wp-url").value = res.fileUrl;
        chooseWallpaper("custom:" + res.fileUrl);
      } else if (res && res.error) alert(res.error);
    });

    $("#t-clock24").addEventListener("change", (e) => save({ clock24: e.target.selected }, true));
    $("#t-seconds").addEventListener("change", (e) => save({ showSeconds: e.target.selected }, true));
    $("#custom-text").addEventListener("input", (e) => save({ customText: e.target.value }, false));
    $("#t-always-on-top").addEventListener("change", (e) => save({ alwaysOnTop: e.target.selected }, true));
    $("#t-keep-focus").addEventListener("change", (e) => save({ keepFocus: e.target.selected }, true));

    $("#btn-quick-shutdown").addEventListener("click", async () => {
      if (lockState && lockState.locked) return;
      if (!confirm("确定要关闭计算机吗？")) return;
      await api.system.shutdown();
    });
    $("#btn-quick-restart").addEventListener("click", async () => {
      if (lockState && lockState.locked) return;
      if (!confirm("确定要重启计算机吗？")) return;
      await api.system.restart();
    });
  }

  // ------------------------------------------------------------ subscriptions
  if (api.app && typeof api.app.onUpdated === "function") {
    api.app.onUpdated((fresh) => {
      info = Object.assign({}, info, fresh);
      if (typeof fresh.connected === "boolean") connected = fresh.connected;
      info.connected = connected;
      renderConnection();
      renderStatus();
    });
  }
  api.prefs.onUpdated((p) => { prefs = presets.normalizePrefs(p); renderAll(); });
  api.connection.onState((cs) => {
    connected = Boolean(cs.connected);
    info.connected = connected;
    if (cs.state) connState = cs.state;
    connError = cs.error || null;
    if (cs.serverUrl) info.serverUrl = cs.serverUrl;
    if (connected) {
      const node = $("#conn-result");
      if (node && !node.classList.contains("error")) setConnectionResult("已连接", "ok");
    } else if (info.serverUrl && connError) {
      setConnectionResult(connError, "error");
    } else if (info.serverUrl && connState === "connecting") {
      const node = $("#conn-result");
      if (node && !node.classList.contains("error")) setConnectionResult("正在连接服务器…", "");
    }
    renderConnection();
    if (document.querySelector('.st-panel[data-panel="status"]:not(.hidden)')) renderStatus();
  });
  api.lock.onState((ls) => {
    lockState = ls || {};
    serverCfgInfo = { schoolName: lockState.schoolName || "iLock 课堂", licenseNotice: lockState.licenseNotice || "" };
    renderBehavior();
    applyPreview();
    if (document.querySelector('.st-panel[data-panel="status"]:not(.hidden)')) renderStatus();
  });
  window.addEventListener("resize", () => applyPreview());

  // ------------------------------------------------------------ render & init
  function renderAll() {
    renderWallpapers();
    renderThemeAndAccents();
    renderSliders();
    renderWidgetControls();
    renderBehavior();
    renderConnection();
    renderStatus();
    applyPreview();
  }
  async function init() {
    prefs = presets.normalizePrefs(await api.prefs.get());
    info = await api.app.info();
    connected = Boolean(info.connected);
    connState = info.connState || "";
    connError = info.connError || null;
    lockState = await api.lock.state();
    serverCfgInfo = { schoolName: lockState.schoolName || "iLock 课堂", licenseNotice: lockState.licenseNotice || "" };
    try {
      const u = await api.lock.unlockStatus();
      unlocked_pw_enabled = Boolean(u && u.enabled);
      unlocked_pw_minutes = (u && u.durationMinutes) || 15;
    } catch (e) {}
    bindEvents();
    renderAll();
    renderHistory();
    if (!info.serverUrl) showPanel("connection");
    setInterval(() => applyPreview(), 1000);
  }
  init();
})();
