"use strict";
/** 学生端设置窗口逻辑。 */
(() => {
  const api = window.ILock;
  const presets = window.ILOCK_PRESETS;
  const A = window.ILockAppearance;
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));

  let prefs = presets.normalizePrefs({});
  let policy = { personalizationLocked: false, globalWallpaper: null };
  let info = {};
  let lockState = {};
  let weather = null;
  let weatherBusy = false;
  let weatherResults = [];
  let connected = false;
  let connState = "";
  let connError = null;
  let connFieldDirty = false;
  // The Connection tab is password-gated on every entry: the settings stay
  // hidden until the lock-screen password has been verified with the server.
  let connVerified = false;
  let connGateBusy = false;
  let connGateSeq = 0;
  const WIDGET_LABELS = {
    clock: "大时钟",
    date: "日期与星期",
    notice: "锁屏寄语",
    lockInfo: "锁定原因提示",
    nextChange: "锁定计划卡片",
    messages: "老师消息卡片",
    notifications: "系统通知卡片",
    weather: "天气",
  };
  let widgetToggles = {};
  let currentTheme = null;
  let currentThemeKey = "";
  let themeSeq = 0;

  function effectivePrefs() {
    return presets.applyPolicy(prefs, policy);
  }
  function personalizationLocked() {
    return Boolean(policy && policy.personalizationLocked);
  }
  function hasGlobalWallpaper() {
    return Boolean(policy && policy.globalWallpaper && policy.globalWallpaper.version);
  }
  function globalWallpaper() {
    return hasGlobalWallpaper() && policy.globalWallpaper.fileUrl ? policy.globalWallpaper : null;
  }
  function canEditPersonalization() {
    return !personalizationLocked();
  }
  function canChangeWallpaper() {
    return canEditPersonalization() && !hasGlobalWallpaper();
  }
  function setDisabled(node, disabled) {
    if (!node) return;
    try { node.disabled = Boolean(disabled); } catch (e) {}
    if (disabled) node.setAttribute("disabled", "");
    else node.removeAttribute("disabled");
    node.classList.toggle("is-disabled", Boolean(disabled));
  }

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
  function themeKey(p) {
    return `${p.wallpaper}|${p.wallpaperRev || 0}|${p.accent}|${p.theme}`;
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
  async function resolvePreviewTheme(p) {
    const key = themeKey(p);
    if (currentTheme && currentThemeKey === key) return currentTheme;
    const seq = ++themeSeq;
    let theme;
    try { theme = await A.resolveTheme(p, presets); }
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
    const effective = effectivePrefs();
    A.applyWallpaper(root, effective, presets);
    const theme = await resolvePreviewTheme(effective);
    previewColorVars(theme);
    applyWindowScheme(theme);
    applyPreviewContent(effective);
  }
  function applyPreviewContent(p) {
    const now = new Date();
    const parts = A.clockParts(now, p);
    const clock = $("#pv-clock");
    if (clock) {
      clock.style.display = p.widgets.clock ? "" : "none";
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
      clock.setAttribute("aria-label", A.formatTime(now, p));
    }
    const pvDate = $("#pv-date");
    if (pvDate) {
      pvDate.style.display = p.widgets.date ? "" : "none";
      pvDate.textContent = A.formatDate(now);
    }
    const notice = $("#pv-notice");
    const showNotice = p.widgets.notice && serverLockNotice();
    notice.textContent = stateNotice();
    notice.style.display = showNotice ? "" : "none";

    const nextCard = $("#pv-card-next");
    if (nextCard) nextCard.style.display = p.widgets.nextChange ? "" : "none";
    const msgCard = $("#pv-card-msg");
    if (msgCard) msgCard.style.display = p.widgets.messages ? "" : "none";
    const sysCard = $("#pv-card-sys");
    if (sysCard) sysCard.style.display = p.widgets.notifications ? "" : "none";
    const pvTop = $("#pv-top");
    if (pvTop) pvTop.classList.toggle("status-bottom", p.statusPosition === "bottom");
    renderPreviewWeather(p);
    A.renderNextCard($("#pv-next"), lockState && lockState.locked ? lockState : null, { preview: true });
  }
  function renderPreviewWeather(p) {
    const box = $("#pv-weather");
    if (!box) return;
    const current = weather && weather.current;
    const show = Boolean(p.widgets.weather && current && Number.isFinite(Number(current.temperature)));
    box.classList.toggle("hidden", !show);
    if (!show) {
      box.removeAttribute("title");
      box.removeAttribute("aria-label");
      return;
    }
    const lib = window.ILockWeather;
    const icon = current.icon || (lib ? lib.condition(current.weatherCode, current.isDay).icon : "weather_not_available");
    const img = $("#pv-weather-icon");
    if (img) img.src = lib ? lib.iconUrl(icon) : `weather/${icon}.svg`;
    const temp = Math.round(Number(current.temperature));
    const label = $("#pv-weather-temp");
    if (label) label.textContent = `${temp}°`;
    const place = (weather.location && weather.location.name) || p.weatherCity || "";
    const text = [place, current.label || "", `${temp}°`].filter(Boolean).join(" · ");
    box.title = text;
    box.setAttribute("aria-label", text);
  }
  function renderStatusPosition() {
    const seg = $("#status-pos-seg");
    if (!seg) return;
    $$("#status-pos-seg md-outlined-segmented-button").forEach((b) => {
      b.selected = b.dataset.v === prefs.statusPosition;
      setDisabled(b, !canEditPersonalization());
    });
    setDisabled(seg, !canEditPersonalization());
  }
  let serverCfgInfo = { schoolName: "iLock 课堂", licenseNotice: "" };
  function serverSchool() { return serverCfgInfo.schoolName; }
  function serverLockNotice() { return serverCfgInfo.licenseNotice || "上课时间，请专注课堂"; }
  function stateNotice() { return prefs.customText ? `${serverLockNotice()} · ${prefs.customText}` : serverLockNotice(); }

  // ------------------------------------------------------------ appearance controls
  function renderPolicyBanner() {
    const banner = $("#policy-banner");
    if (banner) {
      const text = personalizationLocked()
        ? "个性化设置已由管理员锁定"
        : hasGlobalWallpaper() ? "壁纸由管理员设置" : "";
      banner.textContent = text;
      banner.classList.toggle("hidden", !text);
    }
    const reset = $("#st-reset");
    if (reset) {
      setDisabled(reset, personalizationLocked());
      if (personalizationLocked()) reset.title = "管理员已锁定个性化设置";
      else reset.removeAttribute("title");
    }
  }
  function renderWallpapers() {
    const grid = $("#wp-grid");
    if (!grid) return;
    grid.innerHTML = "";
    const adminWallpaper = globalWallpaper();
    const wallpaperDisabled = !canChangeWallpaper();
    if (hasGlobalWallpaper()) {
      const meta = policy.globalWallpaper;
      const b = document.createElement("button");
      b.type = "button";
      b.disabled = true;
      b.className = "wp-item selected";
      b.setAttribute("aria-label", meta.name || "全局壁纸");
      if (adminWallpaper) {
        const img = document.createElement("img");
        img.src = adminWallpaper.fileUrl;
        img.alt = "";
        b.append(img);
      }
      grid.append(b);
    }
    for (const wp of presets.WALLPAPERS) {
      const id = "preset:" + wp.id;
      const b = document.createElement("button");
      b.type = "button";
      b.className = "wp-item" + (!hasGlobalWallpaper() && prefs.wallpaper === id ? " selected" : "");
      b.setAttribute("aria-label", wp.name);
      b.disabled = wallpaperDisabled;
      const img = document.createElement("img");
      img.src = wp.image;
      img.alt = "";
      img.loading = "lazy";
      b.append(img);
      b.addEventListener("click", () => chooseWallpaper(id));
      grid.append(b);
    }
    const custom = document.createElement("button");
    const customActive = !hasGlobalWallpaper() && prefs.wallpaper.startsWith("custom:");
    custom.type = "button";
    custom.disabled = wallpaperDisabled;
    custom.className = "wp-item custom" + (customActive ? " selected" : "");
    if (customActive) {
      const img = document.createElement("img");
      img.src = prefs.wallpaper.slice(7);
      img.alt = "";
      custom.append(img);
    }
    const lbl = document.createElement("span"); lbl.textContent = "自定义图片";
    custom.append(lbl);
    custom.addEventListener("click", () => {
      if (!canChangeWallpaper()) return;
      syncCustomVisibility(true);
      $("#wp-url").focus();
    });
    grid.append(custom);
    setDisabled($("#wp-url"), wallpaperDisabled);
    setDisabled($("#wp-pick"), wallpaperDisabled);
    setDisabled($("#wp-apply"), wallpaperDisabled);
    syncCustomVisibility();
    renderPolicyBanner();
  }
  // A wallpaper change re-evaluates Monet for built-in and custom images.
  function chooseWallpaper(value) {
    if (!canChangeWallpaper()) return;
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
    if (!box) return;
    const active = prefs.wallpaper.startsWith("custom:");
    box.classList.toggle("hidden", !canChangeWallpaper() || (!active && !focus));
    if (active) {
      const url = prefs.wallpaper.slice(7);
      if (url.startsWith("http") || url.startsWith("file")) $("#wp-url").value = url;
    }
  }
  function renderThemeAndAccents() {
    // The primary colour is fixed to the wallpaper's Monet palette; only the
    // light/dark theme choice remains configurable.
    $$("#theme-seg md-outlined-segmented-button").forEach((b) => {
      b.selected = b.dataset.v === prefs.theme;
      setDisabled(b, !canEditPersonalization());
    });
    setDisabled($("#theme-seg"), !canEditPersonalization());
  }
  function setSlider(id, outId, value, fmt) {
    const s = $("#" + id); const o = $("#" + outId);
    s.value = Number(value);
    o.textContent = fmt(value);
    setDisabled(s, !canEditPersonalization());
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
      setDisabled(sw, !canEditPersonalization());
      sw.addEventListener("change", () => {
        if (!canEditPersonalization()) return;
        save({ widgets: Object.assign({}, prefs.widgets, { [key]: sw.selected }) }, true);
      });
      line.append(sp, sw); list.append(line);
      widgetToggles[key] = sw;
    }
    $("#t-clock24").selected = prefs.clock24;
    $("#t-seconds").selected = prefs.showSeconds;
    $("#custom-text").value = prefs.customText || "";
    setDisabled($("#t-clock24"), !canEditPersonalization());
    setDisabled($("#t-seconds"), !canEditPersonalization());
    setDisabled($("#custom-text"), !canEditPersonalization());
    const weatherField = $("#weather-query");
    if (weatherField) weatherField.value = prefs.weatherCity || "";
    weatherResults = [];
    setWeatherError("");
    renderWeatherControls();
  }
  function setWeatherError(text) {
    const node = $("#weather-error");
    if (!node) return;
    node.textContent = text || "";
    node.classList.toggle("hidden", !text);
  }
  function renderWeatherResults() {
    const list = $("#weather-results");
    if (!list) return;
    list.innerHTML = "";
    const show = weatherResults.length > 0;
    list.classList.toggle("hidden", !show);
    if (!show) return;
    for (const loc of weatherResults) {
      const selected = loc.name === prefs.weatherCity &&
        Math.abs(Number(loc.latitude) - Number(prefs.weatherLatitude)) < 0.0001 &&
        Math.abs(Number(loc.longitude) - Number(prefs.weatherLongitude)) < 0.0001;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "weather-result";
      button.setAttribute("role", "option");
      button.setAttribute("aria-selected", selected ? "true" : "false");
      const name = document.createElement("span");
      name.className = "weather-result-name";
      name.textContent = loc.name;
      const meta = document.createElement("span");
      meta.className = "weather-result-meta";
      meta.textContent = [loc.admin1, loc.country].filter(Boolean).join(" · ");
      button.append(name, meta);
      if (selected) {
        const check = document.createElement("span");
        check.className = "mi mi-check";
        check.style.fontSize = "18px";
        check.setAttribute("aria-hidden", "true");
        button.append(check);
      }
      button.addEventListener("click", () => chooseWeatherLocation(loc));
      list.append(button);
    }
  }
  function renderWeatherControls() {
    const field = $("#weather-query");
    const search = $("#weather-search");
    const disabled = !canEditPersonalization() || weatherBusy;
    setDisabled(field, disabled);
    setDisabled(search, disabled);
    renderWeatherResults();
  }
  function chooseWeatherLocation(loc) {
    if (!canEditPersonalization()) return;
    const field = $("#weather-query");
    weatherResults = [];
    setWeatherError("");
    if (field) field.value = loc.name;
    save({
      weatherCity: loc.name,
      weatherLatitude: loc.latitude,
      weatherLongitude: loc.longitude,
    }, true);
    renderWeatherControls();
  }
  async function searchWeatherCity() {
    if (weatherBusy || !canEditPersonalization()) return;
    const field = $("#weather-query");
    if (!field) return;
    const query = String(field.value || "").trim();
    if (!query) {
      setWeatherError("请输入城市");
      try { field.focus(); } catch (e) {}
      return;
    }
    if (!api.weather || typeof api.weather.search !== "function") {
      setWeatherError("天气服务尚未就绪");
      return;
    }
    weatherBusy = true;
    weatherResults = [];
    setWeatherError("");
    renderWeatherControls();
    try {
      const res = await api.weather.search(query);
      if (!res || !res.ok || !Array.isArray(res.results) || !res.results.length) {
        setWeatherError((res && res.error) || "未找到匹配的城市");
        return;
      }
      weatherResults = res.results.slice(0, 6);
    } catch (e) {
      setWeatherError("城市查询失败");
    } finally {
      weatherBusy = false;
      renderWeatherControls();
    }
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
  function serverUrlList() {
    if (Array.isArray(info.serverUrls) && info.serverUrls.length) return info.serverUrls.slice();
    return info.serverUrl ? [String(info.serverUrl)] : [];
  }
  function parseServerLines() {
    const field = $("#conn-url");
    if (!field) return [];
    const urls = [];
    for (const line of String(field.value || "").split(/\r?\n/)) {
      const url = line.trim().replace(/\/+$/, "");
      if (url && !urls.includes(url)) urls.push(url);
    }
    return urls;
  }
  function activeServerUrl() {
    if (connected && info.connectedServerUrl) return info.connectedServerUrl;
    return info.serverUrl || serverUrlList()[0] || "";
  }
  function connectionGated() {
    return serverUrlList().length > 0 && !connVerified;
  }
  function renderConnectionGate() {
    const gate = $("#conn-gate");
    const content = $("#conn-content");
    if (!gate || !content) return;
    const gated = connectionGated();
    gate.classList.toggle("hidden", !gated);
    content.classList.toggle("hidden", gated);
  }
  function setConnectionGateError(text) {
    const node = $("#conn-gate-error");
    if (!node) return;
    node.textContent = text || "";
    node.classList.toggle("error", Boolean(text));
  }
  // Leaving the tab, or entering it again, resets verification.
  function resetConnectionGate() {
    connGateSeq++;
    connVerified = false;
    connGateBusy = false;
    const field = $("#conn-password");
    if (field) field.value = "";
    setConnectionGateError("");
    const button = $("#conn-verify");
    if (button) button.disabled = false;
  }
  async function verifyConnectionAccess() {
    if (connGateBusy) return;
    const field = $("#conn-password");
    const password = field ? field.value : "";
    if (!password) {
      setConnectionGateError("请输入锁屏密码");
      return;
    }
    if (!api.lock || typeof api.lock.verifyPassword !== "function") {
      setConnectionGateError("无法验证锁屏密码");
      return;
    }
    const seq = ++connGateSeq;
    connGateBusy = true;
    const button = $("#conn-verify");
    if (button) button.disabled = true;
    setConnectionGateError("");
    try {
      const res = await api.lock.verifyPassword(password);
      if (seq !== connGateSeq) return;
      if (res && res.ok) {
        connVerified = true;
        if (field) field.value = "";
        setConnectionGateError("");
        renderConnectionGate();
        renderConnection();
        return;
      }
      if (field) field.value = "";
      setConnectionGateError((res && res.error) || "验证失败，请稍后再试");
      renderConnectionGate();
    } catch (e) {
      if (seq !== connGateSeq) return;
      if (field) field.value = "";
      setConnectionGateError((e && e.message) || "验证失败，请稍后再试");
      renderConnectionGate();
    } finally {
      if (seq === connGateSeq) {
        connGateBusy = false;
        if (button) button.disabled = false;
      }
    }
  }
  function renderConnectionInfo() {
    const grid = $("#conn-info");
    if (!grid) return;
    grid.innerHTML = "";
    const stateText = connected
      ? "已连接"
      : serverUrlList().length
        ? (connError ? "连接异常" : (connState === "connecting" ? "连接中…" : "未连接"))
        : "未配置服务器";
    const rows = [
      ["当前服务器", activeServerUrl() || "未配置"],
      ["连接状态", stateText],
      ["设备 ID", info.deviceId || "尚未登记"],
    ];
    if (connError && serverUrlList().length) rows.push(["最近错误", connError]);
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
        : serverUrlList().length
          ? (connError ? "连接异常" : "连接中…")
          : "未配置服务器";
    }
    const field = $("#conn-url");
    if (field && !connFieldDirty && document.activeElement !== field) {
      field.value = serverUrlList().join("\n");
    }
    renderConnectionGate();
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
      ["服务器", activeServerUrl() || "未配置"],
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
    if (name === "connection") {
      resetConnectionGate();
      // With no configured server there is no lock-screen password to verify,
      // so connectionGated() stays false and direct setup is available.
      renderConnection();
      setConnectionResult("", "");
      if (connectionGated()) {
        setTimeout(() => {
          if (!connectionGated()) return;
          const field = $("#conn-password");
          if (field && typeof field.focus === "function") {
            try { field.focus({ preventScroll: true }); } catch (e) { try { field.focus(); } catch (err) {} }
          }
        }, 30);
      }
    } else {
      // Leaving the Connection tab always drops the verification.
      resetConnectionGate();
      if (name === "status") { renderStatus(); renderHistory(); }
    }
  }

  // ------------------------------------------------------------ events
  function bindEvents() {
    $$(".st-tab").forEach((t) => t.addEventListener("click", () => showPanel(t.dataset.panel)));
    $("#st-done").addEventListener("click", () => api.window.closeSettings());
    $("#st-reset").addEventListener("click", async () => {
      if (personalizationLocked()) return;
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
    const connPasswordField = $("#conn-password");
    if (connPasswordField) {
      connPasswordField.addEventListener("input", () => {
        if (!connGateBusy) setConnectionGateError("");
      });
      connPasswordField.addEventListener("keydown", (e) => {
        if (e.key === "Enter") { e.preventDefault(); verifyConnectionAccess(); }
      });
    }
    if ($("#conn-verify")) $("#conn-verify").addEventListener("click", verifyConnectionAccess);
    const saveConnection = async () => {
      const urls = parseServerLines();
      if (!urls.length || urls.some((url) => !/^https?:\/\/[^\s]+$/i.test(url))) {
        setConnectionResult("请输入以 http:// 或 https:// 开头、且不含空格的服务器地址", "error");
        return;
      }
      setConnectionResult("正在保存并重连…", "");
      setConnectionBusy(true);
      try {
        const res = await api.connection.setServer(urls);
        if (!res || !res.ok) {
          setConnectionResult((res && res.error) || "保存服务器地址失败", "error");
          return;
        }
        const savedUrls = Array.isArray(res.serverUrls) && res.serverUrls.length ? res.serverUrls : urls;
        info.serverUrls = savedUrls.map((url) => String(url).replace(/\/+$/, ""));
        info.serverUrl = String(res.serverUrl || savedUrls[0]).replace(/\/+$/, "");
        info.connectedServerUrl = "";
        connected = false;
        info.connected = false;
        connState = "connecting";
        connError = null;
        connFieldDirty = false;
        // Direct setup from an unconfigured client must stay on the visible
        // settings after the first server URL has been saved.
        connVerified = true;
        if ($("#conn-url")) $("#conn-url").value = info.serverUrls.join("\n");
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
        const typed = parseServerLines().join("\n");
        if (typed && typed !== serverUrlList().join("\n")) {
          setConnectionResult("服务器地址有改动，请点击「保存并重连」", "error");
          return;
        }
        if (!serverUrlList().length) {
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
      if (!canEditPersonalization()) return;
      const button = e.detail && e.detail.button;
      const value = button && button.dataset && button.dataset.v;
      if (!value) return;
      save({ theme: value }, true);
      renderThemeAndAccents();
    });
    const statusPosSeg = $("#status-pos-seg");
    if (statusPosSeg) {
      statusPosSeg.addEventListener("segmented-button-set-selection", (e) => {
        if (!canEditPersonalization()) return;
        const button = e.detail && e.detail.button;
        const value = button && button.dataset && button.dataset.v;
        if (value !== "top" && value !== "bottom") return;
        save({ statusPosition: value }, true);
        renderStatusPosition();
      });
    }
    const weatherField = $("#weather-query");
    if (weatherField) {
      weatherField.addEventListener("keydown", (e) => {
        if (e.key !== "Enter") return;
        e.preventDefault();
        searchWeatherCity();
      });
      weatherField.addEventListener("input", () => {
        setWeatherError("");
        weatherResults = [];
        renderWeatherResults();
      });
    }
    const weatherSearch = $("#weather-search");
    if (weatherSearch) weatherSearch.addEventListener("click", () => searchWeatherCity());
    $("#s-blur").addEventListener("input", (e) => {
      if (!canEditPersonalization()) return;
      setSlider("s-blur", "o-blur", e.target.value, (v) => v + "px");
      save({ wallpaperBlur: Number(e.target.value) });
    });
    $("#s-dim").addEventListener("input", (e) => {
      if (!canEditPersonalization()) return;
      setSlider("s-dim", "o-dim", e.target.value, (v) => v + "%");
      save({ wallpaperDim: Number(e.target.value) / 100 });
    });

    const wpUrlField = $("#wp-url");
    let wpInputTimer = null;
    const applyWallpaperUrl = (announce = true) => {
      if (!canChangeWallpaper()) return;
      const url = wpUrlField.value.trim();
      if (!url) return;
      if (!/^(https?:|file:|data:image\/)/i.test(url)) {
        if (announce) alert("请输入以 http(s):// 或 file:/// 开头的图片地址，或使用「选择本地图片」。");
        return;
      }
      chooseWallpaper("custom:" + url);
    };
    wpUrlField.addEventListener("change", () => { clearTimeout(wpInputTimer); applyWallpaperUrl(true); });
    // Typing a new image URL applies it automatically after a short pause so
    // the preview (and the lock screen) update without pressing 应用地址.
    wpUrlField.addEventListener("input", () => {
      clearTimeout(wpInputTimer);
      const url = wpUrlField.value.trim();
      if (!url || !/^(https?:|file:|data:image\/)/i.test(url)) return;
      wpInputTimer = setTimeout(() => applyWallpaperUrl(false), 600);
    });
    $("#wp-apply").addEventListener("click", () => { clearTimeout(wpInputTimer); applyWallpaperUrl(true); });
    $("#wp-pick").addEventListener("click", async () => {
      if (!canChangeWallpaper()) return;
      const res = await api.wallpaper.pickLocal();
      if (res && res.ok && res.fileUrl) {
        wpUrlField.value = res.fileUrl;
        chooseWallpaper("custom:" + res.fileUrl);
      } else if (res && res.error) alert(res.error);
    });

    $("#t-clock24").addEventListener("change", (e) => { if (canEditPersonalization()) save({ clock24: e.target.selected }, true); });
    $("#t-seconds").addEventListener("change", (e) => { if (canEditPersonalization()) save({ showSeconds: e.target.selected }, true); });
    $("#custom-text").addEventListener("input", (e) => { if (canEditPersonalization()) save({ customText: e.target.value }, false); });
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
  if (api.toasts && typeof api.toasts.onUpdated === "function") {
    api.toasts.onUpdated(() => {
      if (document.querySelector('.st-panel[data-panel="status"]:not(.hidden)')) renderHistory();
    });
  }
  if (api.policy && typeof api.policy.onUpdated === "function") {
    api.policy.onUpdated((next) => {
      policy = Object.assign({ personalizationLocked: false, globalWallpaper: null }, next || {});
      A.clearThemeCache();
      currentTheme = null;
      currentThemeKey = "";
      renderAll();
    });
  }
  api.connection.onState((cs) => {
    connected = Boolean(cs.connected);
    info.connected = connected;
    if (cs.state) connState = cs.state;
    connError = cs.error || null;
    if (cs.serverUrl) info.serverUrl = cs.serverUrl;
    if (Array.isArray(cs.serverUrls)) info.serverUrls = cs.serverUrls;
    if (typeof cs.connectedServerUrl === "string") info.connectedServerUrl = cs.connectedServerUrl;
    if (connected) {
      const node = $("#conn-result");
      if (node && !node.classList.contains("error")) setConnectionResult("已连接", "ok");
    } else if (serverUrlList().length && connError) {
      setConnectionResult(connError, "error");
    } else if (serverUrlList().length && connState === "connecting") {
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
  if (api.weather && typeof api.weather.onUpdated === "function") {
    api.weather.onUpdated((snapshot) => {
      weather = snapshot || null;
      applyPreview();
    });
  }
  window.addEventListener("resize", () => applyPreview());

  // ------------------------------------------------------------ render & init
  function renderAll() {
    renderPolicyBanner();
    renderWallpapers();
    renderThemeAndAccents();
    renderStatusPosition();
    renderSliders();
    renderWidgetControls();
    renderBehavior();
    renderConnection();
    renderStatus();
    applyPreview();
  }
  async function init() {
    prefs = presets.normalizePrefs(await api.prefs.get());
    if (api.policy && typeof api.policy.get === "function") {
      try {
        policy = Object.assign({ personalizationLocked: false, globalWallpaper: null }, (await api.policy.get()) || {});
      } catch (e) {}
    }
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
    if (api.weather && typeof api.weather.get === "function") {
      try { weather = await api.weather.get(); } catch (e) {}
    }
    bindEvents();
    renderAll();
    renderHistory();
    if (!serverUrlList().length) showPanel("connection");
    setInterval(() => applyPreview(), 1000);
  }
  init();
})();
