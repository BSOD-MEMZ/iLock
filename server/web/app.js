/* ============================================================
 * iLock · 教室一体机管理系统 管理面板
 * 纯原生 JS（无构建步骤）。所有用户数据通过 textContent 写入，避免 XSS。
 * ============================================================ */
(() => {
  "use strict";

  // ------------------------------------------------------------ constants
  const DAY_LABELS = ["一", "二", "三", "四", "五", "六", "日"];
  const EVENT_META = {
    device_online: { icon: "power", label: "上线" },
    device_offline: { icon: "power-off", label: "离线" },
    web_alert: { icon: "globe", label: "网站警报" },
    password_unlock: { icon: "unlock", label: "密码解锁" },
    accident_unlock: { icon: "unlock", label: "意外退出" },
    unlock_request: { icon: "unlock", label: "解锁申请" },
    lock_tamper: { icon: "shield", label: "锁屏异常" },
    command_failed: { icon: "alert", label: "指令失败" },
    command_result: { icon: "check", label: "指令结果" },
    manual_lock: { icon: "lock", label: "手动锁定" },
    manual_unlock: { icon: "unlock", label: "手动解锁" },
    remote_shutdown: { icon: "power-off", label: "远程关机" },
    remote_restart: { icon: "refresh", label: "远程重启" },
    remote_uninstall: { icon: "trash", label: "远程卸载" },
    message_sent: { icon: "send", label: "发送消息" },
    schedule_created: { icon: "calendar", label: "锁屏计划" },
    schedule_updated: { icon: "calendar", label: "锁屏计划" },
    schedule_deleted: { icon: "calendar", label: "锁屏计划" },
    blocklist_updated: { icon: "globe", label: "网站警报" },
    settings_updated: { icon: "settings", label: "系统设置" },
    device_disabled: { icon: "alert", label: "设备禁用" },
    device_enabled: { icon: "check", label: "设备启用" },
    device_deleted: { icon: "trash", label: "设备删除" },
    admin_password: { icon: "settings", label: "管理员密码" },
    admin_profile: { icon: "settings", label: "用户中心" },
    unlock_password_changed: { icon: "unlock", label: "解锁密码" },
    clear_overrides: { icon: "refresh", label: "恢复计划" },
    client_exit: { icon: "power-off", label: "退出程序" },
    client_uninstall: { icon: "trash", label: "卸载程序" },
    config_imported: { icon: "settings", label: "用户数据" },
    ota_available: { icon: "update", label: "版本更新" },
    ota_config: { icon: "update", label: "版本更新" },
  };
  const RISK_EVENT_TYPES = new Set(["client_exit", "client_uninstall"]);
  const SEVERITY_LABELS = { info: "提示", warning: "提醒", danger: "高危" };
  const LEVEL_LABELS = { info: "普通", important: "重要", urgent: "紧急" };
  const THEME_KEY = "ilock.theme";
  const NOTIFY_KEY = "ilock.desktopNotify";
  const UNLOCK_POLL_MS = 4000;
  const BASE_TITLE = document.title;

  // ------------------------------------------------------------ appearance
  function storedTheme() {
    try {
      const value = localStorage.getItem(THEME_KEY);
      if (value === "light" || value === "dark" || value === "auto") return value;
    } catch (e) {}
    return "auto";
  }
  function prefersDark() {
    try { return window.matchMedia("(prefers-color-scheme: dark)").matches; }
    catch (e) { return true; }
  }
  function resolvedTheme(theme = storedTheme()) {
    if (theme === "light" || theme === "dark") return theme;
    return prefersDark() ? "dark" : "light";
  }
  function updateThemeButton() {
    const btn = $("#btn-theme");
    if (!btn) return;
    const dark = resolvedTheme() === "dark";
    const sun = $("#theme-icon-light");
    const moon = $("#theme-icon-dark");
    if (sun) sun.classList.toggle("hidden", dark);
    if (moon) moon.classList.toggle("hidden", !dark);
    btn.title = dark ? "切换到浅色模式" : "切换到深色模式";
    btn.setAttribute("aria-label", btn.title);
  }
  function applyTheme(theme) {
    const value = theme === "light" || theme === "dark" ? theme : "auto";
    try { localStorage.setItem(THEME_KEY, value); } catch (e) {}
    if (value === "auto") delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = value;
    updateThemeButton();
  }

  // ------------------------------------------------------------ state
  const state = {
    token: localStorage.getItem("ilock.token") || "",
    admin: null,
    devices: new Map(),
    deviceOrder: [],
    schedules: [],
    events: [],
    unreadCount: 0,
    messages: [],
    settings: null,
    ota: null,
    blocklist: { enabled: true, patterns: [] },
    enrollment: null,
    online: false,
    view: "monitor",
    loading: true,
    sidebarCollapsed: false,
    liveAll: false,
    selectedId: null,
    checked: new Set(),
    screenSubs: new Set(),
    screens: new Map(), // deviceId -> {jpeg, ts, w, h}
    eventFilter: "all",
    eventLimit: 80,
    ws: null,
    wsRetry: 0,
    wsTimer: null,
    screenTimer: null,
    stats: { online: 0, locked: 0, alerts: 0 },
    unlockRequests: [],
    unlockResolving: new Set(),
    // Unlock-request snapshots (polling, focus refresh, /api/state) can race
    // with live event pushes. A revision bump invalidates snapshots that were
    // taken before the latest live update; fetchSeq keeps only the newest GET.
    unlockRevision: 0,
    unlockFetchSeq: 0,
    unlockPollTimer: null,
    desktopNotifications: new Map(),
    desktopNotifySeen: new Set(),
  };

  // ------------------------------------------------------------ helpers
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  // Material Web adapters keep the existing rendering code compact while every
  // interactive control is a real @material/web component.
  function stripClassToken(cls, token) {
    return String(cls || "").split(/\s+/).filter((x) => x && x !== token).join(" ");
  }
  function applyAttrs(node, attrs, { skipClass = false } = {}) {
    if (!attrs) return;
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === "class") {
        if (!skipClass) node.className = v;
      } else if (k === "dataset") {
        Object.assign(node.dataset, v);
      } else if (k.startsWith("on") && typeof v === "function") {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (v === true) {
        node.setAttribute(k, "");
        if (k !== "style" && k in node) { try { node[k] = true; } catch (e) {} }
      } else {
        try { node.setAttribute(k, String(v)); } catch (e) {}
        if (k !== "style" && k in node) {
          try { node[k] = v; } catch (e) {}
        }
      }
    }
  }
  const isIconElement = (node) => Boolean(node && node.nodeType === 1 && (String(node.tagName).toLowerCase() === "svg" || node.classList.contains("mi")));
  function createActionButton(origTag, attrs, children) {
    const rawClass = String(attrs.class || "");
    const classSet = new Set(rawClass.split(/\s+/).filter(Boolean));
    const hasIcon = children.some(isIconElement);
    const hasText = children.some((c) => {
      if (c === null || c === undefined || c === false) return false;
      if (typeof c === "string" || typeof c === "number") return String(c).trim().length > 0;
      if (c.nodeType === 1) return !isIconElement(c);
      return false;
    });
    const knownIconButton = classSet.has("modal-close") || classSet.has("sb-close") || classSet.has("bl-tag-x");
    const iconOnly = knownIconButton || (classSet.has("btn") && hasIcon && !hasText);
    let tag;
    if (iconOnly) tag = "md-icon-button";
    else if (classSet.has("btn")) {
      if (classSet.has("primary") || classSet.has("danger")) tag = "md-filled-button";
      else if (classSet.has("ghost")) tag = "md-outlined-button";
      else tag = "md-filled-tonal-button";
    } else tag = "md-text-button";
    const node = document.createElement(tag);
    applyAttrs(node, attrs);
    if (tag === "md-text-button" && !classSet.has("btn")) node.classList.add("m3-inline-button");
    if (iconOnly) node.classList.add("m3-icon-only");
    for (const c of children) {
      if (c === null || c === undefined || c === false) continue;
      if (!iconOnly && isIconElement(c)) c.setAttribute("slot", "icon");
      node.append(c);
    }
    return node;
  }
  function createChoiceInput(kind, attrs) {
    const node = document.createElement(kind);
    const mapped = Object.assign({}, attrs);
    delete mapped.type;
    applyAttrs(node, mapped);
    if (attrs.checked !== undefined) node.checked = Boolean(attrs.checked);
    return node;
  }
  function createInputNode(attrs) {
    const type = attrs.type || "text";
    if (type === "checkbox") return createChoiceInput("md-checkbox", attrs);
    if (type === "radio") return createChoiceInput("md-radio", attrs);
    if (type === "time") {
      const picker = document.createElement("m3e-time-picker");
      const pickerAttrs = Object.assign({}, attrs);
      delete pickerAttrs.type;
      applyAttrs(picker, pickerAttrs);
      return picker;
    }
    const node = document.createElement("md-outlined-text-field");
    const mapped = Object.assign({}, attrs);
    mapped.class = stripClassToken(mapped.class, "input");
    if (["date", "datetime-local", "month", "week", "file", "color", "range"].includes(type)) mapped.type = "text";
    else mapped.type = type;
    const maxLength = mapped.maxlength ?? mapped.maxLength;
    delete mapped.maxlength;
    delete mapped.maxLength;
    applyAttrs(node, mapped);
    if (maxLength !== undefined && maxLength !== null) enforceMaxLength(node, Number(maxLength));
    return node;
  }
  function enforceMaxLength(node, limit) {
    if (!Number.isFinite(limit) || limit < 0) return;
    node.addEventListener("input", () => {
      if (String(node.value || "").length > limit) node.value = String(node.value).slice(0, limit);
    });
  }
  function createTextareaNode(attrs) {
    const node = document.createElement("md-outlined-text-field");
    const mapped = Object.assign({}, attrs);
    mapped.class = stripClassToken(mapped.class, "input");
    mapped.type = "textarea";
    if (mapped.rows === undefined) mapped.rows = /\bbl-textarea\b/.test(String(attrs.class || "")) ? 10 : 4;
    const maxLength = mapped.maxlength ?? mapped.maxLength;
    delete mapped.maxlength;
    delete mapped.maxLength;
    applyAttrs(node, mapped);
    if (maxLength !== undefined && maxLength !== null) enforceMaxLength(node, Number(maxLength));
    return node;
  }
  function createSelectNode(attrs) {
    const node = document.createElement("md-outlined-select");
    const mapped = Object.assign({}, attrs);
    mapped.class = stripClassToken(mapped.class, "input");
    applyAttrs(node, mapped);
    return node;
  }
  function createOptionNode(attrs, children) {
    const node = document.createElement("md-select-option");
    const text = children
      .map((c) => (c === null || c === undefined ? "" : (typeof c === "string" || typeof c === "number" ? String(c) : (c.textContent || ""))))
      .join("");
    const mapped = Object.assign({}, attrs);
    applyAttrs(node, mapped);
    const headline = document.createElement("span");
    headline.slot = "headline";
    headline.textContent = mapped.headline || text;
    node.append(headline);
    if (attrs.selected !== undefined) node.selected = Boolean(attrs.selected);
    return node;
  }
  function m3Chip(label, selected, attrs = {}) {
    const node = document.createElement("md-filter-chip");
    node.setAttribute("label", label);
    node.label = label;
    node.selected = Boolean(selected);
    applyAttrs(node, attrs);
    return node;
  }
  function selectedChip(container) {
    if (!container) return null;
    return Array.from(container.querySelectorAll("md-filter-chip")).find((c) => c.selected) || null;
  }

  const el = (tag, attrs, ...children) => {
    const flat = children.flat();
    if (tag === "button") return createActionButton("button", attrs || {}, flat);
    if (tag === "a" && /\bbtn\b/.test(String((attrs && attrs.class) || ""))) {
      return createActionButton("a", attrs || {}, flat);
    }
    if (tag === "input") return createInputNode(attrs || {});
    if (tag === "textarea") return createTextareaNode(attrs || {});
    if (tag === "select") return createSelectNode(attrs || {});
    if (tag === "option") return createOptionNode(attrs || {}, flat);
    const node = document.createElement(tag);
    applyAttrs(node, attrs);
    for (const c of flat) {
      if (c === null || c === undefined || c === false) continue;
      node.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return node;
  };
  const escapeAttr = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  // Every UI glyph is a Material Symbols Rounded glyph (see compose-m3e.css).
  // The short names below are the admin panel's legacy call sites.
  const ICON_GLYPHS = {
    power: "power_settings_new",
    "power-off": "power_off",
    globe: "public",
    unlock: "lock_open",
    lock: "lock",
    shield: "shield",
    alert: "warning",
    check: "check",
    refresh: "refresh",
    send: "send",
    calendar: "calendar_month",
    settings: "settings",
    trash: "delete",
    key: "key",
    monitor: "desktop_windows",
    search: "search",
    x: "close",
    copy: "content_copy",
    info: "info",
    terminal: "terminal",
    wifi: "wifi",
    add: "add",
    wallpaper: "wallpaper",
    update: "system_update_alt",
  };
  const icon = (name, size = 18) => {
    const node = document.createElement("span");
    node.className = `mi mi-${ICON_GLYPHS[name] || ICON_GLYPHS.info}`;
    node.style.fontSize = `${size}px`;
    node.setAttribute("aria-hidden", "true");
    return node;
  };
  // Material Symbols Rounded glyph "desktop_windows" (24px grid). The idle
  // screen preview draws it as inline SVG: if the icon webfont has not been
  // applied, its PUA codepoint falls back to a Chinese system font glyph.
  const MONITOR_PATH = "M400-200v-80H160q-33 0-56.5-23.5T80-360v-400q0-33 23.5-56.5T160-840h640q33 0 56.5 23.5T880-760v400q0 33-23.5 56.5T800-280H560v80h40q17 0 28.5 11.5T640-160q0 17-11.5 28.5T600-120H360q-17 0-28.5-11.5T320-160q0-17 11.5-28.5T360-200h40ZM160-360h640v-400H160v400Zm0 0v-400 400Z";
  function monitorGlyph(size = 28) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 -960 960 960");
    svg.setAttribute("width", size);
    svg.setAttribute("height", size);
    svg.setAttribute("fill", "currentColor");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    svg.style.flex = "none";
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", MONITOR_PATH);
    svg.append(path);
    return svg;
  }
  function m3SearchField(attrs) {
    const field = document.createElement("md-outlined-text-field");
    applyAttrs(field, attrs || {});
    const searchIcon = icon("search", 20);
    searchIcon.setAttribute("slot", "leading-icon");
    field.append(searchIcon);
    return field;
  }

  function fmtTime(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (isNaN(d)) return "—";
    return d.toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }
  function fmtDateTime(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (isNaN(d)) return "—";
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    const date = `${d.getMonth() + 1}月${d.getDate()}日`;
    const time = d.toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" });
    return sameDay ? `今天 ${time}` : `${date} ${time}`;
  }
  function fmtFull(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (isNaN(d)) return "—";
    return d.toLocaleString("zh-CN", { hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }
  function fmtRelative(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (isNaN(d)) return "—";
    const diff = (Date.now() - d.getTime()) / 1000;
    if (diff < 0) return "刚刚";
    if (diff < 60) return "刚刚";
    if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
    if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
    return fmtDateTime(iso);
  }
  function fmtCountdown(iso) {
    if (!iso) return "";
    const d = new Date(iso).getTime();
    if (isNaN(d)) return "";
    let s = Math.floor((d - Date.now()) / 1000);
    if (s <= 0) return "即将";
    if (s < 60) return `${s} 秒后`;
    if (s < 3600) return `${Math.floor(s / 60)} 分钟后`;
    if (s < 86400) return `${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分钟后`;
    return `${Math.floor(s / 86400)} 天后`;
  }
  function fmtDuration(sec) {
    sec = Math.max(0, Math.floor(sec));
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    if (h) return `${h} 小时 ${m} 分钟`;
    if (m) return `${m} 分钟 ${s} 秒`;
    return `${s} 秒`;
  }
  function dayList(days) {
    const set = new Set(days.map(Number));
    return DAY_LABELS.map((l, i) => ({ label: l, on: set.has(i + 1) }));
  }
  function timeRange(start, end) {
    return `${start} - ${end}`;
  }

  // ------------------------------------------------------------ api client
  async function api(path, opts = {}) {
    const headers = Object.assign({}, opts.headers || {});
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    if (opts.body !== undefined && !(opts.body instanceof FormData) && typeof opts.body !== "string") {
      headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(opts.body);
    }
    const res = await fetch(path, Object.assign({}, opts, { headers }));
    if (res.status === 401) {
      if (!path.startsWith("/api/auth/login")) {
        logoutLocal();
        showLogin("登录已过期，请重新登录");
      }
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || "未登录");
    }
    let data = null;
    const ct = res.headers.get("content-type") || "";
    if (ct.includes("application/json")) data = await res.json();
    if (!res.ok) {
      const detail = data && (typeof data.detail === "string" ? data.detail : JSON.stringify(data.detail));
      throw new Error(detail || `请求失败（${res.status}）`);
    }
    return data;
  }

  // ------------------------------------------------------------ toasts
  function toast(title, body = "", kind = "info", timeout = 4200) {
    const root = $("#toast-root");
    const ico = kind === "success" ? "check" : kind === "warning" ? "alert" : kind === "danger" ? "alert" : "info";
    const node = el("div", { class: `toast ${kind}` },
      el("span", { class: "t-ico" }, icon(ico, 18)),
      el("div", {}, el("div", { class: "t-title" }, title), body ? el("div", { class: "t-body" }, body) : null)
    );
    root.append(node);
    const remove = () => {
      if (!node.isConnected) return;
      node.classList.add("leaving");
      setTimeout(() => node.remove(), 220);
    };
    const timer = setTimeout(remove, timeout);
    node.addEventListener("click", () => { clearTimeout(timer); remove(); });
    while (root.children.length > 5) root.firstElementChild.remove();
  }

  // ------------------------------------------------- unlock request priority
  function isPendingUnlockRequest(ev) {
    return Boolean(ev && ev.type === "unlock_request" && ev.data && ev.data.status === "pending");
  }
  function deviceNameFor(ev) {
    const data = (ev && ev.data) || {};
    const device = ev && ev.deviceId ? state.devices.get(ev.deviceId) : null;
    return data.deviceName || (device && device.name) || (ev && ev.deviceId) || "学生机";
  }
  function notificationsSupported() {
    return window.isSecureContext && typeof window.Notification !== "undefined";
  }
  function desktopNotifyPreferred() {
    try { return localStorage.getItem(NOTIFY_KEY) !== "0"; } catch (e) { return true; }
  }
  function updateDesktopNotifyButton() {
    const btn = $("#btn-desktop-notify");
    if (!btn) return;
    const supported = notificationsSupported();
    const permission = supported ? window.Notification.permission : "denied";
    const enabled = supported && permission === "granted" && desktopNotifyPreferred();
    let title = "开启桌面通知";
    if (!supported) title = "桌面通知需要 HTTPS 或 localhost";
    else if (permission === "denied") title = "桌面通知已被浏览器禁用";
    else if (enabled) title = "关闭桌面通知";
    btn.title = title;
    btn.setAttribute("aria-label", title);
    btn.setAttribute("aria-pressed", String(enabled));
    btn.classList.toggle("off", !enabled);
  }
  async function toggleDesktopNotify() {
    if (!notificationsSupported()) {
      toast("无法使用桌面通知", "请通过 HTTPS 或 localhost 打开管理面板。", "warning", 4200);
      return;
    }
    if (window.Notification.permission === "denied") {
      toast("桌面通知已被浏览器禁用", "请在浏览器的站点设置中允许通知。", "warning", 4200);
      return;
    }
    if (window.Notification.permission === "default") {
      let permission = "denied";
      try { permission = await window.Notification.requestPermission(); } catch (e) {}
      if (permission === "granted") {
        try { localStorage.setItem(NOTIFY_KEY, "1"); } catch (e) {}
        updateDesktopNotifyButton();
        toast("桌面通知已开启", "", "success", 1800);
      } else {
        updateDesktopNotifyButton();
        toast("未开启桌面通知", "", "info", 1800);
      }
      return;
    }
    const next = !desktopNotifyPreferred();
    try { localStorage.setItem(NOTIFY_KEY, next ? "1" : "0"); } catch (e) {}
    updateDesktopNotifyButton();
    toast(next ? "桌面通知已开启" : "桌面通知已关闭", "", "success", 1800);
  }
  function closeDesktopNotification(id) {
    const n = state.desktopNotifications.get(id);
    if (!n) return;
    state.desktopNotifications.delete(id);
    try { n.close(); } catch (e) {}
  }
  function maybeShowDesktopNotification(ev) {
    if (!isPendingUnlockRequest(ev) || state.desktopNotifySeen.has(ev.id)) return;
    state.desktopNotifySeen.add(ev.id);
    if (!notificationsSupported() || window.Notification.permission !== "granted" || !desktopNotifyPreferred()) return;
    if (!document.hidden && document.hasFocus()) return;
    const name = deviceNameFor(ev);
    const reason = String((ev.data && ev.data.reason) || "").trim();
    let notification;
    try {
      notification = new window.Notification("学生请求解锁", {
        body: reason ? `${name}：${reason}` : `${name}：未填写理由`,
        icon: "/icon.png",
        tag: `ilock-unlock-${ev.id}`,
        requireInteraction: true,
      });
    } catch (e) {
      return;
    }
    state.desktopNotifications.set(ev.id, notification);
    notification.onclick = () => {
      try { window.focus(); } catch (e) {}
      try { notification.close(); } catch (e) {}
      openUnlockRequestDetails(ev);
    };
    notification.onclose = () => { state.desktopNotifications.delete(ev.id); };
  }
  // High-risk client actions (tray exit / uninstall) already had their lock
  // password confirmed, so the server sends a notify event. Raise a desktop
  // notification as well when the admin is not looking at the panel.
  function maybeShowRiskDesktopNotification(ev) {
    if (!ev || !ev.notify || !ev.id || !RISK_EVENT_TYPES.has(ev.type)) return;
    const key = `ev-${ev.id}`;
    if (state.desktopNotifySeen.has(key)) return;
    state.desktopNotifySeen.add(key);
    if (!notificationsSupported() || window.Notification.permission !== "granted" || !desktopNotifyPreferred()) return;
    if (!document.hidden && document.hasFocus()) return;
    let notification;
    try {
      notification = new window.Notification(ev.title || "iLock 提醒", {
        body: ev.body || `${deviceNameFor(ev)} 执行了高危操作。`,
        icon: "/icon.png",
        tag: key,
        requireInteraction: true,
      });
    } catch (e) {
      return;
    }
    state.desktopNotifications.set(key, notification);
    notification.onclick = () => {
      try { window.focus(); } catch (e) {}
      try { notification.close(); } catch (e) {}
      switchView("events");
    };
    notification.onclose = () => { state.desktopNotifications.delete(key); };
  }
  function updateTabTitle() {
    const count = state.unlockRequests.length;
    document.title = count ? `(${count}) 学生请求解锁 · iLock` : BASE_TITLE;
  }
  function showUnlockSnackbarTopLayer(root) {
    if (!root || typeof root.showPopover !== "function") return;
    try {
      if (root.matches(":popover-open")) root.hidePopover();
      root.showPopover();
    } catch (e) {}
  }
  function hideUnlockSnackbarTopLayer(root) {
    if (!root || typeof root.hidePopover !== "function") return;
    try {
      if (root.matches(":popover-open")) root.hidePopover();
    } catch (e) {}
  }
  let activeDialog = null;
  function syncUnlockSnackbarHost() {
    const root = $("#unlock-request-root");
    if (!root) return;
    const modal = activeDialog && activeDialog.isConnected ? activeDialog : null;
    if (modal) {
      // A modal <dialog> makes everything outside it inert. Slip the snackbar
      // into the dialog's content slot so its actions stay clickable while a
      // settings/message modal is open.
      hideUnlockSnackbarTopLayer(root);
      if (root.hasAttribute("popover")) root.removeAttribute("popover");
      if (root.parentElement !== modal) {
        root.setAttribute("slot", "content");
        modal.append(root);
      }
      return;
    }
    if (!root.hasAttribute("popover")) root.setAttribute("popover", "manual");
    if (root.parentElement !== document.body) {
      root.removeAttribute("slot");
      document.body.append(root);
    }
    if (!root.classList.contains("hidden")) showUnlockSnackbarTopLayer(root);
    else hideUnlockSnackbarTopLayer(root);
  }
  function renderUnlockSnackbar() {
    const root = $("#unlock-request-root");
    if (!root) return;
    root.innerHTML = "";
    const show = Boolean(state.token && state.admin && state.unlockRequests.length);
    root.classList.toggle("hidden", !show);
    if (show) showUnlockSnackbarTopLayer(root);
    else hideUnlockSnackbarTopLayer(root);
    syncUnlockSnackbarHost();
    document.body.classList.toggle("has-unlock-request", show);
    updateTabTitle();
    if (show) ensureUnlockPoll();
    else stopUnlockPoll();
    if (!show) return;
    const pending = state.unlockRequests;
    const ev = pending[0];
    const name = deviceNameFor(ev);
    const reason = String((ev.data && ev.data.reason) || "").trim();
    const more = pending.length > 1 ? ` · 还有 ${pending.length - 1} 个请求` : "";
    const busy = state.unlockResolving.has(ev.id);
    const action = (label, kind, fn) => el("button", {
      class: `snack-action${kind ? " " + kind : ""}`, type: "button", disabled: busy, onclick: fn,
    }, label);
    root.append(el("div", { class: "unlock-snack", role: "alert" },
      el("div", { class: "unlock-snack-main" },
        el("div", { class: "unlock-snack-title" }, "学生请求解锁"),
        el("div", { class: "unlock-snack-body" }, `${name} · ${reason || "未填写理由"}${more}`)
      ),
      el("div", { class: "unlock-snack-actions" },
        action("拒绝", "danger", () => resolveUnlockRequest(ev, "deny")),
        action("允许", "", () => resolveUnlockRequest(ev, "allow")),
        action("查看详情", "", () => openUnlockRequestDetails(ev))
      )
    ));
  }
  // A pending request belongs to one locked episode. The server expires it once
  // the device unlocks, so a request whose device is known to be unlocked (or,
  // for a full device snapshot, gone) must never stay visible.
  function pendingUnlockSnapshot(list, { knownDevices = false } = {}) {
    const seen = new Set();
    const out = [];
    for (const ev of Array.isArray(list) ? list : []) {
      if (!isPendingUnlockRequest(ev) || seen.has(ev.id)) continue;
      const device = ev.deviceId ? state.devices.get(ev.deviceId) : null;
      if (knownDevices && !device) continue;
      if (device && device.lock && device.lock.locked === false) continue;
      seen.add(ev.id);
      out.push(ev);
    }
    return out.sort((a, b) => a.id - b.id);
  }
  function commitUnlockRequests(list, { notify = false, knownDevices = false } = {}) {
    const before = new Set(state.unlockRequests.map((e) => e.id));
    const next = pendingUnlockSnapshot(list, { knownDevices });
    const nextIds = new Set(next.map((e) => e.id));
    state.unlockRequests = next;
    // Any live or snapshot change makes older in-flight snapshots stale.
    state.unlockRevision++;
    for (const id of before) {
      if (!nextIds.has(id)) closeDesktopNotification(id);
    }
    if (notify) {
      for (const ev of next) {
        if (!before.has(ev.id)) maybeShowDesktopNotification(ev);
      }
    }
    renderUnlockSnackbar();
    return next;
  }
  function setUnlockRequests(list, opts = {}) {
    return commitUnlockRequests(list, opts);
  }
  function reconcileUnlockRequestsForDevice(device) {
    if (!device || !device.lock || device.lock.locked !== false) return;
    if (!state.unlockRequests.some((ev) => ev.deviceId === device.id)) return;
    commitUnlockRequests(state.unlockRequests.filter((ev) => ev.deviceId !== device.id));
  }
  function ensureUnlockPoll() {
    if (state.unlockPollTimer) return;
    if (!state.token || !state.admin || !state.unlockRequests.length) return;
    state.unlockPollTimer = setTimeout(() => {
      state.unlockPollTimer = null;
      if (!state.token || !state.admin || !state.unlockRequests.length) return;
      // Fallback for a missed event_updated (silently dead socket, reconnect
      // backoff, frozen tab): ask the server for the current pending list.
      refreshUnlockRequests().finally(() => { ensureUnlockPoll(); });
    }, UNLOCK_POLL_MS);
  }
  function stopUnlockPoll() {
    if (!state.unlockPollTimer) return;
    clearTimeout(state.unlockPollTimer);
    state.unlockPollTimer = null;
  }
  function applyEventUpdate(ev, unreadCount) {
    if (!ev || !ev.id) return;
    const index = state.events.findIndex((e) => e.id === ev.id);
    if (index >= 0) state.events[index] = ev;
    else state.events.unshift(ev);
    if (unreadCount !== undefined && unreadCount !== null) state.unreadCount = Number(unreadCount) || 0;
    if (ev.type === "unlock_request") {
      const pending = state.unlockRequests.filter((e) => e.id !== ev.id);
      if (isPendingUnlockRequest(ev)) pending.push(ev);
      commitUnlockRequests(pending);
    } else {
      renderUnlockSnackbar();
    }
    updateBadges();
    if (state.view === "events") renderEventList();
  }
  async function refreshUnlockRequests() {
    if (!state.token || !state.admin) return;
    const seq = ++state.unlockFetchSeq;
    const revision = state.unlockRevision;
    try {
      const res = await api("/api/unlock-requests");
      // Ignore a snapshot overtaken by a live event push or a newer fetch:
      // applying it could resurrect a request that has already expired.
      if (!state.token || !state.admin) return;
      if (seq !== state.unlockFetchSeq || revision !== state.unlockRevision) return;
      setUnlockRequests(res.requests || [], { notify: true });
    } catch (e) {}
  }
  async function resolveUnlockRequest(ev, action) {
    if (!ev || !ev.id || state.unlockResolving.has(ev.id)) return false;
    state.unlockResolving.add(ev.id);
    renderUnlockSnackbar();
    try {
      const res = await api(`/api/unlock-requests/${ev.id}`, { method: "POST", body: { action } });
      if (res && res.request) applyEventUpdate(res.request, res.unreadCount);
      else await refreshUnlockRequests();
      const name = deviceNameFor(ev);
      if (action === "allow") toast("已允许解锁", `${name} 已解锁。`, "success", 2200);
      else toast("已拒绝解锁", name, "info", 1800);
      return true;
    } catch (e) {
      toast("审批失败", e.message || "请稍后重试", "danger");
      await refreshUnlockRequests();
      return false;
    } finally {
      state.unlockResolving.delete(ev.id);
      renderUnlockSnackbar();
      if (state.view === "events") renderEventList();
    }
  }
  function openUnlockRequestDetails(source) {
    const ev = state.events.find((e) => e.id === (source && source.id))
      || state.unlockRequests.find((e) => e.id === (source && source.id))
      || source || {};
    const data = (ev && ev.data) || {};
    const reason = String(data.reason || "").trim();
    const status = data.status || "pending";
    const statusLabel = status === "allowed" ? "已允许" : status === "denied" ? "已拒绝" : status === "expired" ? "已过期" : "";
    const rows = [
      ["学生机", deviceNameFor(ev)],
      ["时间", fmtFull(ev.ts)],
      ["理由", reason || "未填写理由"],
    ];
    if (statusLabel) rows.push(["结果", statusLabel]);
    const footer = [el("button", { class: "btn ghost", type: "button", onclick: () => closeModal() }, "关闭")];
    if (status === "pending") {
      footer.push(
        el("button", {
          class: "btn ghost danger", type: "button",
          onclick: () => { closeModal(); resolveUnlockRequest(ev, "deny"); },
        }, "拒绝"),
        el("button", {
          class: "btn primary", type: "button",
          onclick: () => { closeModal(); resolveUnlockRequest(ev, "allow"); },
        }, "允许解锁")
      );
    }
    openModal({
      title: "解锁申请",
      width: "narrow",
      body: el("div", { class: "unlock-details" },
        rows.flatMap(([k, v]) => [el("span", { class: "k" }, k), el("span", { class: "v" }, v)])
      ),
      footer,
    });
  }

  // ------------------------------------------------------------ modal
  let modalCloseFn = null;
  function openModal({ title, body, footer, width = "", onClose, dismissable = true }) {
    if (modalCloseFn) closeModal();
    const dialog = document.createElement("md-dialog");
    dialog.className = `modal ${width}`.trim();
    const head = document.createElement("div");
    head.className = "dialog-headline";
    head.setAttribute("slot", "headline");
    const titleEl = document.createElement("span");
    titleEl.className = "dialog-title";
    titleEl.textContent = title;
    head.append(titleEl);
    if (dismissable) {
      head.append(el("button", {
        class: "modal-close", type: "button", "aria-label": "关闭",
        onclick: () => closeModal(),
      }, icon("x", 20)));
    }
    dialog.append(head);
    if (body) {
      if (body.classList) body.classList.add("modal-body");
      if (body.setAttribute) body.setAttribute("slot", "content");
      dialog.append(body);
    }
    if (footer) {
      const foot = document.createElement("div");
      foot.className = "modal-foot";
      foot.setAttribute("slot", "actions");
      for (const node of (Array.isArray(footer) ? footer : [footer])) {
        if (node) foot.append(node);
      }
      dialog.append(foot);
    }
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      if (activeDialog === dialog) activeDialog = null;
      syncUnlockSnackbarHost();
      dialog.remove();
      if (onClose) onClose();
    };
    dialog.addEventListener("closed", finish);
    dialog.addEventListener("cancel", (e) => { if (!dismissable) e.preventDefault(); });
    document.querySelector("#modal-root").append(dialog);
    activeDialog = dialog;
    syncUnlockSnackbarHost();
    modalCloseFn = () => {
      if (!dialog.isConnected) return;
      if (dialog.open) { dialog.quick = true; dialog.close("dismiss").catch(finish); } else finish();
    };
    dialog.show().catch(() => {});
    return dialog;
  }
  function closeModal() {
    if (modalCloseFn) { const f = modalCloseFn; modalCloseFn = null; f(); }
  }
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeProfileMenu(); });

  function confirmDialog({ title, message, confirmText = "确定", danger = false, onConfirm }) {
    const okBtn = el("button", { class: `btn ${danger ? "danger" : "primary"}`, type: "button" }, confirmText);
    const cancelBtn = el("button", { class: "btn ghost", type: "button", onclick: () => closeModal() }, "取消");
    okBtn.addEventListener("click", async () => {
      okBtn.disabled = true;
      try { await onConfirm(); closeModal(); }
      catch (e) { toast("操作失败", e.message, "danger"); okBtn.disabled = false; }
    });
    openModal({ title, body: el("p", {}, message), footer: [cancelBtn, okBtn], width: "narrow" });
  }

  async function copyText(text, okMsg = "已复制到剪贴板") {
    try {
      if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(text);
      else {
        const ta = document.createElement("textarea");
        ta.style.cssText = "position:fixed;left:-9999px;top:0";
        ta.value = text; document.body.append(ta); ta.select(); document.execCommand("copy"); ta.remove();
      }
      toast("已复制", okMsg, "success", 1800);
    } catch (e) { toast("复制失败", "请手动选择文本复制", "danger"); }
  }

  // ------------------------------------------------------------ login
  function showLogin(message = "") {
    $("#app").classList.add("hidden");
    $("#login-screen").classList.remove("hidden");
    const errEl = $("#login-error");
    if (message) { errEl.textContent = message; errEl.classList.remove("hidden"); }
    else errEl.classList.add("hidden");
    setTimeout(() => { const u = $("#login-username"); if (u && !u.value) u.focus(); }, 30);
  }
  function logoutLocal() {
    if (state.ws) { try { state.ws.onclose = null; state.ws.close(); } catch (e) {} state.ws = null; }
    stopScreenStreaming();
    state.token = "";
    state.admin = null;
    state.unlockRequests = [];
    state.unlockResolving.clear();
    stopUnlockPoll();
    for (const id of Array.from(state.desktopNotifications.keys())) closeDesktopNotification(id);
    state.desktopNotifySeen.clear();
    renderUnlockSnackbar();
    localStorage.removeItem("ilock.token");
  }
  async function doLogout() {
    try { await api("/api/auth/logout", { method: "POST" }); } catch (e) {}
    logoutLocal();
    showLogin();
  }
  async function submitLogin(e) {
    e.preventDefault();
    const btn = $("#login-submit");
    const username = $("#login-username").value.trim();
    const password = $("#login-password").value;
    const errEl = $("#login-error");
    if (!username || !password) {
      errEl.textContent = "请输入账号和密码"; errEl.classList.remove("hidden"); return;
    }
    btn.disabled = true; btn.textContent = "登录中…";
    try {
      const data = await api("/api/auth/login", { method: "POST", body: { username, password } });
      state.token = data.token;
      localStorage.setItem("ilock.token", data.token);
      state.admin = { username: data.username };
      await enterApp();
    } catch (err) {
      errEl.textContent = err.message || "登录失败"; errEl.classList.remove("hidden");
    } finally {
      btn.disabled = false; btn.textContent = "登录管理面板";
    }
  }

  // ------------------------------------------------------------ app entry
  async function bootstrap() {
    if (!state.token) { showLogin(); return; }
    try {
      const me = await api("/api/auth/me");
      state.admin = me;
      await enterApp();
    } catch (e) {
      showLogin("");
    }
  }
  async function enterApp() {
    $("#login-screen").classList.add("hidden");
    $("#app").classList.remove("hidden");
    renderAdminIdentity();
    // Render the shell immediately with a skeleton monitor while /api/state
    // is in flight, instead of leaving the login card on screen.
    state.loading = true;
    renderAll();
    try {
      const unlockRevAtLoad = state.unlockRevision;
      const data = await api("/api/state");
      applyState(data, { unlockRevision: unlockRevAtLoad });
      state.loading = false;
    } catch (e) {
      state.loading = false;
      if (/未登录|登录已过期/.test(e.message || "")) { logoutLocal(); showLogin(e.message); return; }
      toast("加载失败", e.message || "无法获取面板状态，请稍后重试", "danger");
    }
    renderAdminIdentity();
    renderAll();
    connectWs();
    setConn("pending");
    try {
      const restoreView = localStorage.getItem("ilock.view");
      if (restoreView && ["monitor", "schedules", "blocklist", "messages", "events"].includes(restoreView)) switchView(restoreView);
    } catch (e) {}
    maybeOpenWelcomeOnFirstRun();
  }
  function fillAvatar(node, name, avatar) {
    if (!node) return;
    node.innerHTML = "";
    if (avatar) {
      const img = document.createElement("img");
      img.src = avatar; img.alt = "";
      node.append(img);
    } else {
      node.textContent = String(name || "A").slice(0, 1).toUpperCase();
    }
  }
  function renderAdminIdentity() {
    const name = state.admin ? state.admin.username : "admin";
    const nameEl = $("#admin-name");
    if (nameEl) nameEl.textContent = name;
    fillAvatar($("#admin-avatar"), name, (state.admin && state.admin.avatar) || "");
  }
  function applyState(data, { unlockRevision = null } = {}) {
    state.admin = data.admin || state.admin;
    renderAdminIdentity();
    state.deviceOrder = (data.devices || []).map((d) => d.id);
    state.devices = new Map((data.devices || []).map((d) => [d.id, d]));
    state.schedules = data.schedules || [];
    state.settings = data.settings || state.settings;
    state.ota = data.ota || state.ota;
    state.blocklist = data.blocklist || state.blocklist;
    state.enrollment = data.enrollment || state.enrollment;
    state.events = data.events || [];
    state.unreadCount = data.unreadCount || 0;
    state.messages = data.messages || [];
    if (unlockRevision === null || unlockRevision === state.unlockRevision) {
      // Fresh snapshot: devices and pending requests come from the same read.
      commitUnlockRequests(data.unlockRequests || [], { knownDevices: true });
    } else {
      // A live event push landed while /api/state was in flight; keep it and
      // only drop requests the fresh device list shows as unlocked. (The
      // device list itself may predate the live push, so missing devices are
      // not treated as removed here.)
      commitUnlockRequests(state.unlockRequests);
    }
    computeStats();
  }
  function computeStats() {
    let online = 0, locked = 0, alerts = 0;
    for (const d of state.devices.values()) {
      if (d.online) online++;
      if (d.lock && d.lock.locked && d.online) locked++;
    }
    alerts = state.devices.size - online;
    state.stats = { online, locked, alerts };
  }

  // ------------------------------------------------------------ websocket
  function connectWs() {
    if (!state.token) return;
    if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) return;
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const url = `${proto}//${location.host}/ws/admin?token=${encodeURIComponent(state.token)}`;
    const ws = new WebSocket(url);
    state.ws = ws;
    ws.onopen = () => {
      if (state.ws !== ws) return;
      state.wsRetry = 0;
      setConn("online");
    };
    ws.onclose = () => {
      if (state.ws !== ws) return;
      state.ws = null;
      setConn("offline");
      stopScreenStreaming();
      if (!state.token) return;
      const delay = Math.min(10000, 800 * Math.pow(1.6, state.wsRetry++));
      clearTimeout(state.wsTimer);
      state.wsTimer = setTimeout(() => {
        setConn("pending");
        connectWs();
      }, delay);
    };
    ws.onerror = () => { try { ws.close(); } catch (e) {} };
    ws.onmessage = (ev) => {
      // A replaced/closed socket must not deliver stale snapshots into the
      // current session (e.g. a late ready or event_updated after reconnect).
      if (state.ws !== ws) return;
      let msg; try { msg = JSON.parse(ev.data); } catch (e) { return; }
      handleWsMessage(msg);
    };
  }
  function setConn(kind) {
    state.online = kind === "online";
  }
  function handleWsMessage(msg) {
    switch (msg.type) {
      case "ready": {
        const list = msg.devices || [];
        state.deviceOrder = list.map((d) => d.id);
        state.devices = new Map(list.map((d) => [d.id, d]));
        computeStats();
        renderMonitor();
        renderSidebar();
        resubscribeScreens();
        syncLiveCheckbox();
        // Catch up on requests that arrived while this tab was disconnected.
        // ready carries a full snapshot, so reconcile it with the fresh device
        // list and invalidate any older in-flight /api/unlock-requests response.
        if (Array.isArray(msg.unlockRequests)) {
          commitUnlockRequests(msg.unlockRequests, { notify: true, knownDevices: true });
        } else {
          commitUnlockRequests(state.unlockRequests, { knownDevices: true });
        }
        break;
      }
      case "device": {
        const d = msg.device;
        if (!d) break;
        if (!state.devices.has(d.id)) state.deviceOrder.push(d.id);
        const prev = state.devices.get(d.id);
        state.devices.set(d.id, d);
        computeStats();
        updateDeviceCard(d);
        updateBulkbar();
        if (state.selectedId === d.id) renderSidebar();
        if (d.online && (state.screenSubs.has(d.id) || state.liveAll) && state.ws && state.ws.readyState === WebSocket.OPEN) {
          // Device came back online (or "实时画面" is on): subscribe so the stream resumes.
          if (!state.screenSubs.has(d.id)) state.screenSubs.add(d.id);
          sendScreenMessage("screen:subscribe", [d.id]);
          syncLiveCheckbox();
        }
        if (!d.online) {
          state.screens.delete(d.id);
          const img = document.querySelector(`[data-thumb-id="${cssEscape(d.id)}"]`);
          if (img) img.remove();
        }
        if (prev && prev.lock && d.lock && prev.lock.locked !== d.lock.locked) {
          // lock state transitioned; card redraw handles it
        }
        // A device update can arrive before the matching event_updated (or
        // instead of it when that message was missed): drop pending requests
        // for a device the server now reports as unlocked.
        reconcileUnlockRequestsForDevice(d);
        break;
      }
      case "device_removed": {
        state.devices.delete(msg.deviceId);
        state.deviceOrder = state.deviceOrder.filter((id) => id !== msg.deviceId);
        state.checked.delete(msg.deviceId);
        if (state.selectedId === msg.deviceId) state.selectedId = null;
        if (state.unlockRequests.some((ev) => ev.deviceId === msg.deviceId)) {
          commitUnlockRequests(state.unlockRequests.filter((ev) => ev.deviceId !== msg.deviceId));
        }
        computeStats();
        renderMonitor();
        renderSidebar();
        break;
      }
      case "screen": {
        const id = msg.deviceId;
        state.screens.set(id, { jpeg: msg.jpeg, ts: Date.now(), w: msg.w, h: msg.h });
        paintScreen(id);
        if (state.selectedId === id) paintSidebarPreview();
        break;
      }
      case "event": {
        const ev = msg.event;
        if (!ev) break;
        state.events.unshift(ev);
        if (ev.notify && !ev.read) state.unreadCount++;
        if (state.events.length > 300) state.events.length = 300;
        updateBadges();
        appendEvent(ev);
        if (isPendingUnlockRequest(ev)) {
          setUnlockRequests([...state.unlockRequests, ev], { notify: true });
        } else if (ev.notify && ev.id) {
          const sev = ev.severity === "danger" ? "danger" : ev.severity === "warning" ? "warning" : "info";
          toast(ev.title, ev.body || "", sev, 5200);
        }
        maybeShowRiskDesktopNotification(ev);
        break;
      }
      case "event_updated": {
        applyEventUpdate(msg.event, msg.unreadCount);
        break;
      }
      case "events_read": {
        if (msg.all) {
          state.events.forEach((e) => { e.read = true; });
        } else if (Array.isArray(msg.ids)) {
          const set = new Set(msg.ids);
          state.events.forEach((e) => { if (set.has(e.id)) e.read = true; });
        }
        state.unreadCount = msg.unreadCount ?? state.unreadCount;
        updateBadges();
        if (state.view === "events") renderEvents();
        break;
      }
      default: break;
    }
  }
  function cssEscape(s) { return (window.CSS && CSS.escape) ? CSS.escape(s) : String(s).replace(/[^a-zA-Z0-9_-]/g, "_"); }
  // Older servers accept at most 64 device ids per screen message, and
  // "实时画面" can cover every online device. Batch instead of letting the
  // tail of a large class be silently dropped.
  function sendScreenMessage(type, ids) {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;
    const chunk = type === "screen:subscribe" ? 64 : 256;
    for (let i = 0; i < ids.length; i += chunk) {
      state.ws.send(JSON.stringify({ type, deviceIds: ids.slice(i, i + chunk) }));
    }
  }
  function resubscribeScreens() {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;
    const ids = Array.from(state.screenSubs).filter((id) => state.devices.has(id));
    if (ids.length) sendScreenMessage("screen:subscribe", ids);
  }

  // ------------------------------------------------------------ navigation
  function switchView(view) {
    if (view === "settings") { openSettingsModal(); return; }
    state.view = view;
    try { localStorage.setItem("ilock.view", view); } catch (e) {}
    $$("#tabs .tab").forEach((b) => b.classList.toggle("active", b.dataset.view === view));
    ["monitor", "schedules", "blocklist", "messages", "events"].forEach((v) => {
      $("#view-" + v).classList.toggle("hidden", v !== view);
    });
    if (view !== "monitor" && state.screenSubs.size) stopScreenStreaming();
    syncSidebarVisibility();
    if (view === "monitor") { renderMonitor(); renderSidebar(); resubscribeScreens(); }
    if (view === "schedules") { loadSchedules(); renderSchedules(); }
    if (view === "blocklist") { renderBlocklist(); }
    if (view === "messages") { loadMessages(); renderMessages(); }
    if (view === "events") { renderEvents(); loadEvents(); }
  }

  // ------------------------------------------------------------ monitor view
  let monitorBuilt = false;
  function renderMonitor() {
    const view = $("#view-monitor");
    if (!monitorBuilt) {
      view.innerHTML = "";
      view.append(
        el("div", { class: "page-head" },
          el("div", {}, el("h2", {}, "设备监控")),
          el("div", { class: "spacer" }),
          el("div", { class: "toolbar" },
            el("button", { class: "btn ghost sm", onclick: () => sendMessageModal(), title: "向全部学生机发送消息" }, icon("send", 14), "全体消息"),
            el("button", { class: "btn ghost sm", onclick: () => { state.checked = new Set(state.deviceOrder); updateMonitor(); }, title: "全选所有学生机" }, "全选"),
            el("button", { class: "btn ghost sm", onclick: () => refreshState() }, icon("refresh", 14), "刷新")
          )
        ),
        el("div", { class: "stats", id: "stat-row" }),
        el("div", { class: "monitor-bar" },
          el("div", { class: "search-box" }, m3SearchField({ id: "dev-search", type: "search", placeholder: "搜索名称 / IP / 主机名…" })),
          el("md-chip-set", { class: "m3-chip-set", id: "dev-filter" },
            m3Chip("全部", true, { "data-filter": "all" }),
            m3Chip("在线", false, { "data-filter": "online" }),
            m3Chip("离线", false, { "data-filter": "offline" }),
            m3Chip("锁定中", false, { "data-filter": "locked" })
          ),
          el("label", { class: "checkline" }, el("input", { type: "checkbox", id: "chk-live-all" }), "实时画面")
        ),
        el("div", { class: "bulkbar hidden", id: "bulkbar" }),
        el("div", { class: "grid", id: "device-grid" }),
        el("div", { id: "monitor-empty" })
      );
      monitorBuilt = true;
      $("#dev-search").addEventListener("input", () => renderDeviceGrid());
      $$("#dev-filter md-filter-chip").forEach((b) => b.addEventListener("click", () => {
        $$("#dev-filter md-filter-chip").forEach((x) => { x.selected = x === b; });
        renderDeviceGrid();
      }));
      $("#chk-live-all").addEventListener("change", (e) => {
        if (e.target.checked) subscribeAllScreens(); else stopScreenStreaming();
        renderDeviceGrid();
        syncLiveCheckbox();
      });
    }
    renderStatRow();
    renderDeviceGrid();
    updateBulkbar();
    syncLiveCheckbox();
  }
  function renderStatRow() {
    const row = $("#stat-row");
    if (!row) return;
    const total = state.devices.size;
    row.innerHTML = "";
    row.append(
      statTile("设备总数", total),
      statTile("在线设备", state.stats.online, "ok"),
      statTile("锁定中", state.stats.locked, "warn"),
      statTile("未读提醒", state.unreadCount, "danger")
    );
  }
  function statTile(label, value, cls = "") {
    return el("md-filled-card", { class: `stat ${cls}` },
      el("div", { class: "label m3e-type-title-small" }, label),
      el("div", { class: "value m3e-type-display-small-emphasized" }, String(value))
    );
  }
  function filteredDevices() {
    const q = ($("#dev-search")?.value || "").trim().toLowerCase();
    const filter = (selectedChip($("#dev-filter"))?.dataset.filter) || "all";
    const out = [];
    for (const id of state.deviceOrder) {
      const d = state.devices.get(id);
      if (!d) continue;
      if (filter === "online" && !d.online) continue;
      if (filter === "offline" && d.online) continue;
      if (filter === "locked" && !(d.lock && d.lock.locked)) continue;
      if (q) {
        const localIps = Array.isArray(d.localIps) ? d.localIps.join(" ") : "";
        const hay = `${d.name} ${d.ip || ""} ${localIps} ${d.hostname || ""} ${d.username || ""}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      out.push(d);
    }
    return out;
  }
  function syncLiveCheckbox() {
    const chk = $("#chk-live-all");
    if (!chk) return;
    chk.checked = state.screenSubs.size > 0;
  }
  function containedLoader(extraClass = "") {
    const node = el("span", { class: `contained-loader ${extraClass}`.trim(), role: "status", "aria-label": "加载中" },
      el("md-circular-progress", { indeterminate: true })
    );
    return node;
  }
  function skeletonCard() {
    return el("md-outlined-card", { class: "device-card skeleton-card", "aria-hidden": "true" },
      el("div", { class: "thumb" }, el("div", { class: "skeleton thumb-skeleton" })),
      el("div", { class: "card-body" },
        el("div", { class: "skeleton skeleton-line w60" }),
        el("div", { class: "skeleton skeleton-line w40" }),
        el("div", { class: "skeleton skeleton-line w80" })
      )
    );
  }
  function renderDeviceGrid() {
    const grid = $("#device-grid");
    const empty = $("#monitor-empty");
    if (!grid) return;
    grid.innerHTML = "";
    empty.innerHTML = "";
    grid.classList.toggle("selecting", state.checked.size > 0);
    if (state.loading) {
      for (let i = 0; i < 6; i++) grid.append(skeletonCard());
      return;
    }
    const list = filteredDevices();
    if (!state.deviceOrder.length) {
      empty.append(el("md-outlined-card", { class: "empty" },
        el("div", { class: "ico" }, icon("monitor", 28)),
        el("h3", { class: "m3e-type-headline-small-emphasized" }, "还没有学生机接入"),
        el("p", {}, "点击「安装学生端」接入第一台设备")
      ));
      return;
    }
    if (!list.length) {
      empty.append(el("md-outlined-card", { class: "empty" },
        el("h3", { class: "m3e-type-headline-small-emphasized" }, "没有匹配的设备")
      ));
      return;
    }
    for (const d of list) grid.append(deviceCard(d));
  }
  function deviceCard(d) {
    const card = el("md-outlined-card", { class: `device-card ${state.selectedId === d.id ? "selected" : ""} ${state.checked.has(d.id) ? "checked" : ""}`, dataset: { id: d.id } });
    const check = el("input", { type: "checkbox", class: "card-check", "aria-label": `选择 ${d.name}` });
    check.checked = state.checked.has(d.id);
    check.addEventListener("click", (e) => e.stopPropagation());
    check.addEventListener("change", () => {
      if (check.checked) state.checked.add(d.id); else state.checked.delete(d.id);
      card.classList.toggle("checked", check.checked);
      gridSelecting();
      updateBulkbar();
    });
    card.append(el("div", { class: "check-wrap" }, check));

    const thumb = el("div", { class: "thumb", dataset: { thumbWrap: d.id } });
    card.append(thumb);
    const body = el("div", { class: "card-body" },
      el("div", { class: "card-top" },
        el("span", { class: `online-dot ${d.online ? "on" : "off"}` }),
        el("span", { class: "device-name", title: d.name }, d.name),
        el("span", { class: `state-pill ${pillClass(d)}` }, pillText(d))
      ),
      el("div", { class: "card-sub" },
        el("span", { class: "ip" }, d.ip || "未知 IP"),
        el("span", {}, d.online ? "在线" : `最后在线 ${d.lastSeen ? fmtRelative(d.lastSeen) : "—"}`)
      )
    );
    card.append(body);
    const actions = el("div", { class: "card-actions" });
    const isLocked = d.lock && d.lock.locked;
    actions.append(
      el("button", { class: "btn xs ghost", title: isLocked ? "解锁屏幕" : "锁定屏幕", onclick: (e) => { e.stopPropagation(); if (isLocked) unlockWithMenu(d.id); else sendCommand("lock", [d.id]); } }, icon(isLocked ? "unlock" : "lock", 13)),
      el("button", { class: "btn xs ghost", title: "发送消息", onclick: (e) => { e.stopPropagation(); sendMessageModal([d.id]); } }, icon("send", 13)),
      el("span", { class: "spacer" }),
      el("button", { class: "btn xs ghost", title: "重启", onclick: (e) => { e.stopPropagation(); powerCommand("restart", [d.id]); } }, icon("refresh", 13)),
      el("button", { class: "btn xs ghost", title: "关机", onclick: (e) => { e.stopPropagation(); powerCommand("shutdown", [d.id]); } }, icon("power", 13))
    );
    card.append(actions);
    card.addEventListener("click", () => selectDevice(d.id));
    card.addEventListener("dblclick", () => openDeviceModal(d.id));

    // thumbnail content
    paintThumbContent(thumb, d);
    return card;
  }
  function pillClass(d) {
    if (!d.online) return "off";
    if (d.lock && d.lock.locked) return d.lock.source === "manual" ? "manual" : "locked";
    return "";
  }
  function pillText(d) {
    if (!d.online) return "离线";
    if (d.lock && d.lock.locked) return d.lock.source === "manual" ? "手动锁定" : "计划锁定";
    return "空闲";
  }
  function paintThumbContent(thumb, d) {
    // remove existing children except keep structure minimal
    thumb.innerHTML = "";
    const scr = state.screens.get(d.id);
    if (scr && d.online) {
      thumb.dataset.mode = "image";
      const img = el("img", { alt: `${d.name} 的实时画面`, dataset: { thumbId: d.id } });
      img.src = `data:image/jpeg;base64,${scr.jpeg}`;
      thumb.append(img);
    } else if (d.online && state.screenSubs.has(d.id)) {
      thumb.dataset.mode = "waiting";
      thumb.append(el("div", { class: "skeleton thumb-skeleton" }), el("span", { class: "thumb-caption" }, "等待画面…"));
    } else {
      thumb.dataset.mode = d.online ? "idle" : "offline";
      thumb.append(el("div", { class: "placeholder" },
        monitorGlyph(32),
        el("span", {}, d.online ? "实时画面未开启" : "设备离线")
      ));
    }
    if (d.lock && d.lock.locked) {
      thumb.append(el("span", { class: `chip ${d.lock.source === "manual" ? "manual" : "locked"}`, style: "position:absolute;left:8px;bottom:8px" },
        icon("lock", 11), d.lock.source === "manual" ? "手动锁定" : "计划锁定"));
    }
  }
  function updateDeviceCard(d) {
    const card = document.querySelector(`.device-card[data-id="${cssEscape(d.id)}"]`);
    if (!card) { renderDeviceGrid(); return; }
    const pill = card.querySelector(".state-pill");
    if (pill) { pill.className = `state-pill ${pillClass(d)}`; pill.textContent = pillText(d); }
    const dot = card.querySelector(".online-dot");
    if (dot) dot.className = `online-dot ${d.online ? "on" : "off"}`;
    const subs = card.querySelectorAll(".card-sub span");
    if (subs[0]) subs[0].textContent = d.ip || "未知 IP";
    if (subs[1]) subs[1].textContent = d.online ? "在线" : `最后在线 ${d.lastSeen ? fmtRelative(d.lastSeen) : "—"}`;
    card.classList.toggle("selected", state.selectedId === d.id);
    const thumb = card.querySelector(".thumb");
    if (thumb) {
      const expectedMode = (d.online && state.screens.has(d.id))
        ? "image"
        : !d.online ? "offline" : state.screenSubs.has(d.id) ? "waiting" : "idle";
      if (thumb.dataset.mode !== expectedMode) {
        paintThumbContent(thumb, d);
      } else if (expectedMode !== "image") {
        const caption = thumb.querySelector(".placeholder span, .thumb-caption");
        if (caption) caption.textContent = expectedMode === "waiting" ? "等待画面…" : d.online ? "实时画面未开启" : "设备离线";
      }
      // chips need refresh when lock changed
      const chip = thumb.querySelector(".chip");
      if (d.lock && d.lock.locked) {
        if (!chip) {
          thumb.append(el("span", { class: `chip ${d.lock.source === "manual" ? "manual" : "locked"}`, style: "position:absolute;left:8px;bottom:8px" },
            icon("lock", 11), d.lock.source === "manual" ? "手动锁定" : "计划锁定"));
        } else {
          chip.className = `chip ${d.lock.source === "manual" ? "manual" : "locked"}`;
          chip.lastChild.textContent = d.lock.source === "manual" ? "手动锁定" : "计划锁定";
        }
      } else if (chip) chip.remove();
    }
    if (state.selectedId === d.id) renderSidebar();
    renderStatRow();
  }
  function paintScreen(id) {
    const scr = state.screens.get(id);
    if (!scr) return;
    const img = document.querySelector(`[data-thumb-id="${cssEscape(id)}"]`);
    if (img) { img.src = `data:image/jpeg;base64,${scr.jpeg}`; return; }
    const card = document.querySelector(`.device-card[data-id="${cssEscape(id)}"]`);
    if (card) {
      const thumb = card.querySelector(".thumb");
      if (thumb) { thumb.innerHTML = ""; paintThumbContent(thumb, state.devices.get(id)); }
    }
  }
  function gridSelecting() {
    const grid = $("#device-grid");
    if (grid) grid.classList.toggle("selecting", state.checked.size > 0);
  }
  function updateBulkbar() {
    const bar = $("#bulkbar");
    if (!bar) return;
    const n = state.checked.size;
    if (!n) { bar.classList.add("hidden"); bar.innerHTML = ""; return; }
    bar.classList.remove("hidden");
    bar.innerHTML = "";
    bar.append(
      el("span", { class: "count" }, `已选择 ${n} 台学生机`),
      el("button", { class: "btn xs warn", onclick: () => commandChecked("lock") }, icon("lock", 13), "锁定"),
      el("button", { class: "btn xs ok", onclick: () => commandChecked("unlock") }, icon("unlock", 13), "解锁"),
      el("span", { class: "spacer" }),
      el("button", { class: "btn xs ghost", onclick: () => sendMessageModal(Array.from(state.checked)) }, icon("send", 13), "发消息"),
      el("button", { class: "btn xs ghost", onclick: () => commandChecked("restart") }, icon("refresh", 13), "重启"),
      el("button", { class: "btn xs danger", onclick: () => commandChecked("shutdown") }, icon("power", 13), "关机"),
      el("button", { class: "btn xs danger", onclick: () => uninstallCommand(Array.from(state.checked)) }, icon("trash", 13), "卸载"),
      el("button", { class: "btn xs ghost", onclick: () => { state.checked.clear(); updateMonitor(); } }, "取消选择")
    );
    gridSelecting();
  }
  function updateMonitor() {
    renderDeviceGrid();
    updateBulkbar();
    renderStatRow();
  }
  function selectDevice(id) {
    const wasSelected = state.selectedId === id;
    state.sidebarCollapsed = false;
    syncSidebarVisibility();
    if (wasSelected) { renderSidebar(); return; }
    const prev = state.selectedId;
    state.selectedId = id;
    $$(".device-card").forEach((c) => c.classList.toggle("selected", c.dataset.id === id));
    // Keep only the selected device streaming unless "实时画面" (all) is on.
    if (!state.liveAll) {
      const wsOpen = state.ws && state.ws.readyState === WebSocket.OPEN;
      if (prev && prev !== id && state.screenSubs.has(prev)) {
        state.screenSubs.delete(prev);
        state.screens.delete(prev);
        if (wsOpen) sendScreenMessage("screen:unsubscribe", [prev]);
      }
      const d = state.devices.get(id);
      if (d && d.online && !state.screenSubs.has(id)) {
        state.screenSubs.add(id);
        if (wsOpen) sendScreenMessage("screen:subscribe", [id]);
      }
    }
    syncLiveCheckbox();
    renderDeviceGrid();
    renderSidebar();
  }
  function subscribeAllScreens() {
    const ids = state.deviceOrder.filter((id) => state.devices.get(id)?.online);
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      sendScreenMessage("screen:subscribe", ids);
      state.screenSubs = new Set(ids);
      state.liveAll = ids.length > 0;
      if (ids.length) {
        toast("实时画面已开启", `正在请求 ${ids.length} 台在线学生机的画面（仅在此管理页面打开时采集）。`, "success", 2600);
      } else {
        toast("没有在线学生机", "有学生机上线后可再次开启实时画面。", "info", 2600);
      }
      syncLiveCheckbox();
      renderDeviceGrid();
    } else {
      state.liveAll = false;
      state.screenSubs.clear();
      syncLiveCheckbox();
      toast("连接未就绪", "正在重新连接服务器，连接后会自动恢复画面。", "warning", 2600);
    }
  }
  function stopScreenStreaming() {
    const ids = state.screenSubs.size ? Array.from(state.screenSubs) : [];
    state.screenSubs.clear();
    state.liveAll = false;
    if (state.ws && state.ws.readyState === WebSocket.OPEN && ids.length) {
      sendScreenMessage("screen:unsubscribe", ids);
    }
    syncLiveCheckbox();
    state.screens.clear();
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      if (state.ws && state.ws.readyState === WebSocket.OPEN && state.screenSubs.size) {
        sendScreenMessage("screen:unsubscribe", Array.from(state.screenSubs));
      }
    } else if (state.ws && state.ws.readyState === WebSocket.OPEN && state.screenSubs.size) {
      sendScreenMessage("screen:subscribe", Array.from(state.screenSubs));
    }
  });

  // ------------------------------------------------------------ commands
  async function drain() {
    const out = state.checked.size ? Array.from(state.checked) : null;
    return out;
  }
  async function commandChecked(action) {
    const ids = await drain();
    if (!ids) return;
    if (action === "shutdown" || action === "restart") { powerCommand(action, ids); return; }
    await sendCommand(action, ids);
  }
  async function sendCommand(action, deviceIds, durationMinutes) {
    try {
      const res = await api("/api/devices/command", { method: "POST", body: { action, deviceIds, durationMinutes } });
      const failed = (res.results || []).filter((r) => !r.ok);
      const verb = { lock: "锁定", unlock: "解锁", shutdown: "关机", restart: "重启", uninstall: "卸载" }[action] || action;
      if (failed.length) toast(`部分${verb}指令未发出`, failed.map((f) => f.error || "设备离线").join("；"), "warning");
      else toast(`已发送${verb}指令`, `共 ${(res.results || []).length} 台学生机。`, "success", 2400);
      if (action === "shutdown" || action === "restart" || action === "uninstall") state.checked.clear();
    } catch (e) { toast("指令发送失败", e.message, "danger"); }
  }
  function powerCommand(action, ids) {
    const verb = action === "shutdown" ? "关机" : "重启";
    const names = ids.map((id) => state.devices.get(id)?.name || id);
    const preview = names.slice(0, 3).join("、") + (names.length > 3 ? ` 等 ${names.length} 台` : "");
    confirmDialog({
      title: `远程${verb}`,
      message: `确定要让 ${preview} ${verb}吗？未保存的工作将会丢失。`,
      confirmText: `确定${verb}`,
      danger: true,
      onConfirm: () => sendCommand(action, ids),
    });
  }
  function uninstallCommand(ids) {
    const names = ids.map((id) => state.devices.get(id)?.name || id);
    const preview = names.slice(0, 3).join("、") + (names.length > 3 ? ` 等 ${names.length} 台` : "");
    const offline = ids.filter((id) => !state.devices.get(id)?.online).length;
    confirmDialog({
      title: "远程卸载学生端",
      message: `确定要卸载 ${preview} 上的 iLock 学生端吗？客户端、开机启动、快捷方式和本机数据都会被删除，设备需要重新安装后才能恢复管理。${offline ? "离线设备不会执行。" : ""}`,
      confirmText: "卸载学生端",
      danger: true,
      onConfirm: () => sendCommand("uninstall", ids),
    });
  }
  function syncSidebarVisibility() {
    const sb = $("#sidebar");
    if (!sb) return;
    sb.classList.toggle("hidden", state.view !== "monitor" || state.sidebarCollapsed);
  }
  function collapseSidebar() {
    const prev = state.selectedId;
    state.sidebarCollapsed = true;
    state.selectedId = null;
    if (prev && state.screenSubs.has(prev) && !state.liveAll) {
      state.screenSubs.delete(prev);
      state.screens.delete(prev);
      if (state.ws && state.ws.readyState === WebSocket.OPEN) {
        sendScreenMessage("screen:unsubscribe", [prev]);
      }
    }
    syncLiveCheckbox();
    $$(".device-card").forEach((c) => c.classList.remove("selected"));
    renderDeviceGrid();
    renderSidebar();
  }
  function renderSidebar() {
    const sb = $("#sidebar");
    if (!sb) return;
    syncSidebarVisibility();
    if (state.sidebarCollapsed || state.view !== "monitor") return;
    sb.innerHTML = "";
    const topbar = el("div", { class: "sb-topbar" },
      el("button", { class: "sb-close", type: "button", title: "收起右侧栏", "aria-label": "收起右侧栏", onclick: collapseSidebar }, icon("x", 16))
    );
    const body = el("div", { class: "sb-body" });
    sb.append(topbar, body);
    const d = state.selectedId ? state.devices.get(state.selectedId) : null;
    if (!d) {
      body.append(el("div", { class: "sb-empty" }, icon("monitor", 38),
        el("p", {}, "选择一台学生机")));
      return;
    }
    const lock = d.lock || {};
    const head = el("div", { class: "sb-head" },
      el("span", { class: `online-dot ${d.online ? "on" : "off"}`, style: "margin-left:4px" }),
      el("h3", { title: d.name }, d.name)
    );
    body.append(head);
    body.append(el("div", { class: "badge-row" },
      el("span", { class: `chip ${d.online ? "unlocked" : "offline"}` }, d.online ? "在线" : "离线"),
      el("span", { class: `chip ${lock.locked ? (lock.source === "manual" ? "manual" : "locked") : "unlocked"}` },
        lock.locked ? (lock.source === "manual" ? "手动锁定" : "计划锁定") : "未锁定"),
      d.disabled ? el("span", { class: "chip offline" }, "已禁用") : null,
      d.expectOfflineUntil && d.expectOfflineReason === "uninstall"
        ? el("span", { class: "chip offline" }, "卸载中")
        : (d.expectOfflineUntil && !d.online ? el("span", { class: "chip offline" }, `等待${d.expectOfflineReason === "restart" ? "重启" : "关机"}`) : null)
    ));
    const preview = el("div", { class: "sb-preview", id: "sb-preview" });
    body.append(preview);
    paintSidebarPreview();
    body.append(el("div", { class: "sb-actions" },
      el("button", { class: "btn sm warn", onclick: () => sendCommand("lock", [d.id]) }, icon("lock", 14), "锁定屏幕"),
      el("button", { class: "btn sm ok", onclick: () => unlockWithMenu(d.id) }, icon("unlock", 14), "解锁屏幕"),
      el("button", { class: "btn sm ghost", onclick: () => sendMessageModal([d.id]) }, icon("send", 14), "发送消息"),
      el("button", { class: "btn sm ghost", onclick: () => openDeviceModal(d.id) }, icon("monitor", 14), "设备详情")
    ));
    const lockSection = el("div", { class: "section-card" },
      el("div", { class: `lock-now ${lock.locked ? "locked" : ""}` },
        el("span", { class: "dot" }),
        lock.locked
          ? (lock.source === "manual" ? "手动锁定中" : `计划锁定中${lock.scheduleName ? " · " + lock.scheduleName : ""}`)
          : "当前未锁定"
      ),
      lock.locked && lock.scheduleEnd ? el("div", { class: "m3e-type-body-small muted" }, `计划结束：${fmtFull(lock.scheduleEnd)}（${fmtCountdown(lock.scheduleEnd)}）`) : null,
      lock.override === "unlock" ? el("div", { class: "m3e-type-body-small muted" }, `手动解锁至：${lock.overrideUntil ? fmtFull(lock.overrideUntil) : "下次锁定计划开始"}${lock.overrideUntil ? `（${fmtCountdown(lock.overrideUntil)}）` : ""}`) : null,
      lock.override === "lock" && lock.overrideUntil ? el("div", { class: "m3e-type-body-small muted" }, `手动锁定至：${fmtFull(lock.overrideUntil)}（${fmtCountdown(lock.overrideUntil)}）`) : null,
      !lock.locked && lock.nextChangeAt && lock.nextLocked ? el("div", { class: "m3e-type-body-small muted" }, `下次锁定：${fmtFull(lock.nextChangeAt)}（${fmtCountdown(lock.nextChangeAt)}）`) : null,
      !lock.locked && !lock.nextChangeAt ? el("div", { class: "m3e-type-body-small muted" }, "没有启用的锁定计划") : null
    );
    body.append(lockSection);
    const localIps = Array.isArray(d.localIps) ? d.localIps : [];
    const rows = [
      ["设备 ID", d.id, true],
      ["IP 地址", d.ip || "—", true],
      ...(localIps.length ? [["本机 IP", localIps.join("、"), true]] : []),
      ["主机名", d.hostname || "—"],
      ["登录用户", d.username || "—"],
      ["操作系统", d.osInfo || "—"],
      ["客户端版本", d.clientVersion || "—"],
      ["首次接入", fmtFull(d.firstSeen)],
      ["最后在线", d.lastSeen ? fmtFull(d.lastSeen) : "—"],
      ["本次上线", d.connectedAt ? fmtFull(d.connectedAt) : "—"],
      ["锁屏上报", d.reportedLocked === null || d.reportedLocked === undefined ? "—" : (d.reportedLocked ? "已锁定" : "未锁定") + (d.reportedAt ? ` · ${fmtTime(d.reportedAt)}` : "")],
    ];
    if (d.info && Object.keys(d.info).length) {
      if (d.info.screens) rows.push(["显示器", `${d.info.screens} 台`]);
      if (d.info.username) rows.push(["Windows 用户", d.info.username]);
      if (d.info.model) rows.push(["设备型号", d.info.model]);
    }
    const table = el("table", { class: "info-table" });
    for (const [k, v, mono] of rows) {
      table.append(el("tr", {}, el("td", {}, k), el("td", { class: mono ? "mono" : "" }, String(v))));
    }
    body.append(el("div", { class: "info-section" }, el("h4", {}, "设备属性"), el("div", { class: "section-card" }, table)));
    body.append(el("div", { class: "info-section" }, el("h4", {}, "其他操作"),
      el("div", { class: "sb-foot" },
        el("button", { class: "btn sm ghost", onclick: () => renameDevice(d.id) }, "重命名设备"),
        el("button", { class: "btn sm ghost", onclick: () => powerCommand("shutdown", [d.id]) }, icon("power-off", 14), "远程关机"),
        el("button", { class: "btn sm ghost", onclick: () => powerCommand("restart", [d.id]) }, icon("refresh", 14), "远程重启"),
        el("button", { class: "btn sm danger", onclick: () => uninstallCommand([d.id]) }, icon("trash", 14), "卸载学生端"),
        el("button", { class: "btn sm danger", onclick: () => toggleDisabled(d.id) }, d.disabled ? "恢复启用设备" : "禁用设备"),
        el("button", { class: "btn sm ghost", onclick: () => deleteDevice(d.id) }, icon("trash", 14), "删除设备记录")
      )
    ));
  }
  function paintSidebarPreview() {
    const box = $("#sb-preview");
    if (!box) return;
    const d = state.selectedId ? state.devices.get(state.selectedId) : null;
    if (!d) return;
    const scr = state.screens.get(d.id);
    box.innerHTML = "";
    if (scr && d.online) {
      const img = el("img", { alt: "实时画面" });
      img.src = `data:image/jpeg;base64,${scr.jpeg}`;
      box.append(img);
    } else if (d.online && state.screenSubs.has(d.id)) {
      box.append(el("div", { class: "empty-prev preview-loading" }, containedLoader(),
        el("span", {}, "正在获取实时画面…")));
    } else {
      box.append(el("div", { class: "empty-prev" }, monitorGlyph(30),
        el("span", {}, d.online ? "实时画面未开启" : "设备离线")));
    }
  }

  // ------------------------------------------------------------ device modals
  function openDeviceModal(id) {
    const d = state.devices.get(id);
    if (!d) return;
    const lock = d.lock || {};
    const body = el("div", {},
      el("div", { class: "kv-grid" },
        kv("设备名称", d.name), kv("状态", d.online ? "在线" : "离线"),
        kv("IP 地址", d.ip || "—"),
        kv("本机 IP", (Array.isArray(d.localIps) && d.localIps.join("、")) || "—"), kv("主机名", d.hostname || "—"),
        kv("当前锁定", lock.locked ? (lock.source === "manual" ? "手动锁定" : `计划锁定（${lock.scheduleName || "计划"}）`) : "未锁定"),
        kv("下次状态变化", lock.nextChangeAt ? `${fmtFull(lock.nextChangeAt)}${lock.nextLocked ? " 锁定" : " 解锁"}` : "—"),
        kv("客户端版本", d.clientVersion || "—"), kv("设备 ID", d.id)
      ),
      el("div", { style: "display:flex;gap:8px;margin-top:16px;flex-wrap:wrap" },
        el("button", { class: "btn sm warn", onclick: () => sendCommand("lock", [id]) }, icon("lock", 14), "锁定"),
        el("button", { class: "btn sm ok", onclick: () => unlockWithMenu(id) }, icon("unlock", 14), "解锁"),
        el("button", { class: "btn sm ghost", onclick: () => sendMessageModal([id]) }, icon("send", 14), "发消息"),
        el("button", { class: "btn sm ghost", onclick: () => powerCommand("restart", [id]) }, icon("refresh", 14), "重启"),
        el("button", { class: "btn sm danger", onclick: () => powerCommand("shutdown", [id]) }, icon("power", 14), "关机"),
        el("button", { class: "btn sm danger", onclick: () => uninstallCommand([id]) }, icon("trash", 14), "卸载学生端")
      )
    );
    openModal({ title: d.name, body, width: "wide" });
  }
  function kv(k, v) {
    return el("div", { class: "kv" }, el("div", { class: "k" }, k), el("div", { class: "v" }, String(v ?? "—")));
  }
  function unlockWithMenu(id) {
    const d = state.devices.get(id);
    const dur = el("input", { class: "input", type: "number", min: "1", max: "1440", placeholder: "留空 = 直到下次计划锁定", style: "max-width:220px" });
    const usePw = el("button", { class: "btn primary", type: "button" }, "解锁");
    usePw.addEventListener("click", async () => {
      const v = dur.value.trim() ? Number(dur.value) : undefined;
      if (v !== undefined && (!Number.isFinite(v) || v <= 0 || v > 10080)) { toast("时长不合法", "请输入 1~10080 之间的分钟数", "warning"); return; }
      usePw.disabled = true;
      try { await sendCommand("unlock", [id], v); closeModal(); } catch (e) { toast("解锁失败", e.message, "danger"); usePw.disabled = false; }
    });
    const body = el("div", {},
      el("p", {}, d ? `为「${d.name}」解除当前锁定。该操作立即生效，并会覆盖锁屏计划。` : ""),
      el("label", { class: "field" }, el("span", {}, "临时解锁时长（分钟）"), dur)
    );
    openModal({ title: "手动解锁学生机", body, footer: [el("button", { class: "btn ghost", onclick: () => closeModal() }, "取消"), usePw], width: "narrow" });
  }
  function toggleDisabled(id) {
    const d = state.devices.get(id);
    if (!d) return;
    const disable = !d.disabled;
    confirmDialog({
      title: disable ? "禁用设备" : "恢复启用设备",
      message: disable
        ? `禁用后「${d.name}」将被强制断开，重新启动客户端也无法连接服务器，直到你恢复启用。`
        : `恢复「${d.name}」的连接权限。如果客户端正在运行，可能需要重启学生端。`,
      confirmText: disable ? "禁用" : "恢复启用",
      danger: disable,
      onConfirm: async () => {
        await api(`/api/devices/${encodeURIComponent(id)}`, { method: "PATCH", body: { disabled: disable } });
        toast(disable ? "设备已禁用" : "设备已恢复", d.name, "success", 2200);
      },
    });
  }
  function deleteDevice(id) {
    const d = state.devices.get(id);
    if (!d) return;
    confirmDialog({
      title: "删除设备记录",
      message: `将删除「${d.name}」的登记记录并断开连接。客户端如果仍安装着，重新连接后可能会以新设备身份再次出现。`,
      confirmText: "删除",
      danger: true,
      onConfirm: async () => {
        await api(`/api/devices/${encodeURIComponent(id)}`, { method: "DELETE" });
        if (state.selectedId === id) state.selectedId = null;
        toast("已删除设备记录", d.name, "success", 2200);
      },
    });
  }
  function renameDevice(id) {
    const d = state.devices.get(id);
    if (!d) return;
    const input = el("input", { class: "input", type: "text", maxlength: "40", value: d.name });
    const ok = el("button", { class: "btn primary", type: "button" }, "保存");
    ok.addEventListener("click", async () => {
      const name = input.value.trim();
      if (!name) { toast("名称不能为空", "", "warning"); return; }
      ok.disabled = true;
      try {
        await api(`/api/devices/${encodeURIComponent(id)}`, { method: "PATCH", body: { name } });
        toast("名称已更新", name, "success", 2000);
        closeModal();
      } catch (e) { toast("保存失败", e.message, "danger"); ok.disabled = false; }
    });
    openModal({
      title: "重命名设备",
      body: el("label", { class: "field" }, el("span", {}, "设备名称"), input),
      footer: [el("button", { class: "btn ghost", onclick: () => closeModal() }, "取消"), ok],
      width: "narrow",
    });
    setTimeout(() => { input.focus(); input.select(); }, 30);
  }

  // ------------------------------------------------------------ messages
  function sendMessageModal(preselected) {
    const titleInput = el("input", { class: "input", type: "text", maxlength: "80", placeholder: "例如：请同学们保持安静" });
    const bodyInput = el("textarea", { class: "input", style: "min-height:96px;resize:vertical", maxlength: "500", placeholder: "消息内容（可选）" });
    let level = "info";
    const levelWrap = el("md-chip-set", { class: "level-picker m3-chip-set" });
    for (const [val, label] of Object.entries(LEVEL_LABELS)) {
      const b = m3Chip(label, val === level, {
        "data-level": val,
        onclick: () => {
          level = val;
          $$("md-filter-chip", levelWrap).forEach((x) => { x.selected = x.dataset.level === val; });
        },
      });
      levelWrap.append(b);
    }
    const targetWrap = el("div", {});
    let targets = preselected && preselected.length ? new Set(preselected) : null;
    function renderTargets() {
      targetWrap.innerHTML = "";
      const all = targets === null;
      const box = el("div", { class: "device-picker" });
      box.append(el("label", {}, (() => { const c = el("input", { type: "checkbox" }); c.checked = all; c.addEventListener("change", () => { targets = c.checked ? null : new Set(); renderTargets(); }); return c; })(), `全部学生机（当前 ${state.deviceOrder.length} 台）`));
      for (const id of state.deviceOrder) {
        const d = state.devices.get(id);
        if (!d) continue;
        const c = el("input", { type: "checkbox" });
        c.checked = targets === null || targets.has(id);
        c.disabled = all;
        c.addEventListener("change", () => {
          if (!targets) targets = new Set();
          if (c.checked) targets.add(id); else targets.delete(id);
          renderTargets();
        });
        box.append(el("label", {}, c, `${d.name}`, el("span", { class: "m3e-type-label-small dim", style: "margin-left:auto" }, d.online ? "在线" : "离线")));
      }
      targetWrap.append(box);
    }
    renderTargets();
    const send = el("button", { class: "btn primary", type: "button" }, icon("send", 14), "发送消息");
    send.addEventListener("click", async () => {
      const title = titleInput.value.trim();
      if (!title) { toast("请填写消息标题", "", "warning"); return; }
      if (targets instanceof Set && targets.size === 0) { toast("请至少选择一台学生机", "", "warning"); return; }
      send.disabled = true;
      try {
        const res = await api("/api/messages", { method: "POST", body: { title, body: bodyInput.value.trim(), level, deviceIds: targets === null ? null : Array.from(targets) } });
        toast("消息已发送", res.queued ? `已送达 ${res.delivered} 台，${res.queued} 台将在上线后收到。` : `已送达 ${res.delivered} 台在线学生机。`, "success");
        closeModal();
        loadMessages();
      } catch (e) { toast("发送失败", e.message, "danger"); send.disabled = false; }
    });
    const modal = openModal({
      title: "发送消息给学生机",
      width: "wide",
      body: el("div", {},
        el("label", { class: "field" }, el("span", {}, "消息标题"), titleInput),
        el("div", { class: "field" }, el("span", {}, "消息内容（可选）"), bodyInput),
        el("div", { class: "field" }, el("span", {}, "重要程度"), levelWrap),
        el("div", { class: "field" }, el("span", {}, "接收设备"), targetWrap)
      ),
      footer: [el("button", { class: "btn ghost", onclick: () => closeModal() }, "取消"), send],
    });
    setTimeout(() => titleInput.focus(), 30);
  }
  async function loadMessages() {
    try { const res = await api("/api/messages?limit=50"); state.messages = res.messages || []; if (state.view === "messages") renderMessages(); } catch (e) {}
  }
  let messagesBuilt = false;
  function renderMessages() {
    const view = $("#view-messages");
    if (!view) return;
    if (!messagesBuilt) {
      view.innerHTML = "";
      view.append(
        el("div", { class: "page-head" },
          el("div", {}, el("h2", {}, "消息")),
          el("div", { class: "spacer" }),
          el("button", { class: "btn primary", onclick: () => sendMessageModal() }, icon("send", 14), "新建消息")
        ),
        el("div", { class: "msg-compose-wrap" },
          el("md-outlined-card", { class: "panel panel-pad", id: "msg-quick" }),
          el("md-outlined-card", { class: "panel panel-pad", id: "msg-history" })
        )
      );
      messagesBuilt = true;
      const quick = $("#msg-quick");
      quick.append(
        el("h3", { class: "m3e-type-title-medium-emphasized" }, "快速发送"),
        el("div", { style: "display:flex;flex-wrap:wrap;gap:8px", id: "quick-chips" })
      );
      const chips = [
        ["请保持课堂安静", "上课期间请不要交头接耳，保持课堂安静。", "info"],
        ["课间休息结束", "课间休息即将结束，请同学们回到座位，准备上课。", "important"],
        ["紧急通知", "请立即停止当前操作，等待老师安排。", "urgent"],
      ];
      for (const [t, b, lv] of chips) {
        $("#quick-chips").append(el("button", { class: `btn sm ${lv === "urgent" ? "danger" : "ghost"}`, onclick: async () => {
          try {
            const res = await api("/api/messages", { method: "POST", body: { title: t, body: b, level: lv, deviceIds: null } });
            toast("消息已发送", res.queued ? `已送达 ${res.delivered} 台，${res.queued} 台将在上线后收到。` : `已送达 ${res.delivered} 台在线学生机。`, "success");
            loadMessages();
          } catch (e) { toast("发送失败", e.message, "danger"); }
        } }, t));
      }
    }
    const history = $("#msg-history");
    if (!history) return;
    history.innerHTML = "";
    history.append(el("h3", { class: "m3e-type-title-medium-emphasized", style: "margin:0 0 10px" }, "发送历史"));
    const list = el("div", { class: "msg-list" });
    if (!state.messages.length) list.append(el("p", { class: "muted", style: "margin:0" }, "还没有发送过消息。"));
    for (const m of state.messages) {
      list.append(el("div", { class: "msg-item" },
        el("div", { class: "top" },
          el("span", { class: "title" }, m.title),
          el("span", { class: `pill ${m.level === "urgent" ? "danger" : m.level === "important" ? "warn" : ""}` }, LEVEL_LABELS[m.level] || m.level)
        ),
        m.body ? el("div", { class: "body" }, m.body) : null,
        el("div", { class: "meta" }, `${fmtFull(m.ts)} · 送达 ${m.delivered} 台${m.deviceIds ? ` · 指定 ${m.deviceIds.length} 台` : " · 全体学生机"}`)
      ));
    }
    history.append(list);
  }

  // ------------------------------------------------------------ schedules
  async function loadSchedules() {
    try { const res = await api("/api/schedules"); state.schedules = res.schedules || []; renderSchedules(); } catch (e) {}
  }
  let schedulesBuilt = false;
  function renderSchedules() {
    const view = $("#view-schedules");
    if (!view) return;
    if (!schedulesBuilt) {
      view.innerHTML = "";
      view.append(
        el("div", { class: "page-head" },
          el("div", {}, el("h2", {}, "锁定计划")),
          el("div", { class: "spacer" }),
          el("button", { class: "btn primary", onclick: () => scheduleModal() }, icon("add", 18), "新建计划")
        ),
        el("div", { id: "schedules-content" })
      );
      schedulesBuilt = true;
    }
    const content = $("#schedules-content");
    content.innerHTML = "";
    if (!state.schedules.length) {
      content.append(el("md-outlined-card", { class: "empty" },
        el("div", { class: "ico" }, icon("calendar", 28)),
        el("h3", { class: "m3e-type-headline-small-emphasized" }, "还没有锁定计划")
      ));
      return;
    }
    const wrap = el("md-outlined-card", { class: "panel" });
    const table = el("table", { class: "table" });
    table.append(el("thead", {}, el("tr", {},
      el("th", {}, "计划名称"), el("th", {}, "星期"), el("th", {}, "时间段"), el("th", {}, "状态"),
      el("th", {}, "下次变化"), el("th", {}, "适用设备"), el("th", {}, "")
    )));
    const tbody = el("tbody");
    for (const s of state.schedules) {
      const days = dayList(s.days || []);
      const dayTags = el("div", { class: "day-tags" }, ...days.map((d) => el("span", { class: `day-tag ${d.on ? "on" : ""}` }, d.label)));
      let statusPill;
      if (!s.enabled) statusPill = el("span", { class: "pill off" }, "已停用");
      else if (s.active) statusPill = el("span", { class: "pill danger" }, "生效中");
      else statusPill = el("span", { class: "pill on" }, "已启用");
      const nextText = !s.enabled ? "—" : s.active ? `结束于 ${fmtDateTime(s.nextStart)}` : (s.nextStart ? fmtDateTime(s.nextStart) : "—");
      const scope = (s.deviceIds && s.deviceIds.length)
        ? `${s.deviceIds.length} 台指定设备`
        : "全部设备";
      const row = el("tr", {},
        el("td", {}, el("div", { class: "schedule-name" }, s.name)),
        el("td", {}, dayTags),
        el("td", {}, el("span", { class: "schedule-time" }, timeRange(s.startTime, s.endTime))),
        el("td", {}, statusPill),
        el("td", { class: "muted" }, nextText),
        el("td", { class: "muted" }, scope),
        el("td", { class: "actions-cell" }, el("div", { class: "actions" },
          el("button", { class: "btn xs ghost", onclick: () => toggleSchedule(s) }, s.enabled ? "停用" : "启用"),
          el("button", { class: "btn xs ghost", onclick: () => scheduleModal(s) }, "编辑"),
          el("button", { class: "btn xs danger", onclick: () => deleteSchedule(s) }, "删除")
        ))
      );
      tbody.append(row);
    }
    table.append(tbody);
    wrap.append(table);
    content.append(wrap);
    content.append(el("p", { class: "hint" }, "提示：如果计划的时间段跨越午夜（例如 22:00 - 06:00），星期指的是开始时间所在的那一天。"));
  }
  function scheduleModal(existing) {
    const isEdit = Boolean(existing);
    const s = existing || { name: "", days: [1, 2, 3, 4, 5], startTime: "17:00", endTime: "18:20", enabled: true, deviceIds: null };
    const nameInput = el("input", { class: "input", type: "text", maxlength: "60", value: s.name, placeholder: "例如：晚自习 / 放学后锁定" });
    const daysState = new Set((s.days || []).map(Number));
    const dayWrap = el("md-chip-set", { class: "day-picker m3-chip-set" });
    const dayBtns = [];
    DAY_LABELS.forEach((label, i) => {
      const b = m3Chip(label, daysState.has(i + 1));
      b.addEventListener("click", () => {
        if (b.selected) daysState.add(i + 1); else daysState.delete(i + 1);
      });
      dayBtns.push(b); dayWrap.append(b);
    });
    const quick = el("div", { style: "display:flex;gap:6px;margin-top:8px;flex-wrap:wrap" });
    for (const [label, list] of [["工作日", [1, 2, 3, 4, 5]], ["每天", [1, 2, 3, 4, 5, 6, 7]], ["周末", [6, 7]]]) {
      quick.append(el("button", { type: "button", class: "btn xs ghost", onclick: () => {
        daysState.clear(); list.forEach((d) => daysState.add(d));
        dayBtns.forEach((b, i) => { b.selected = daysState.has(i + 1); });
      } }, label));
    }
    const startInput = document.createElement("m3e-time-picker");
    startInput.setAttribute("label", "开始时间");
    startInput.value = s.startTime;
    const endInput = document.createElement("m3e-time-picker");
    endInput.setAttribute("label", "结束时间");
    endInput.value = s.endTime;
    const enabledToggle = el("input", { type: "checkbox" }); enabledToggle.checked = s.enabled !== false;
    const enabledWrap = el("label", { class: "checkline" }, enabledToggle, "启用该计划");
    // device scope
    let scopeAll = !(s.deviceIds && s.deviceIds.length);
    let scopeSet = new Set(s.deviceIds || []);
    const scopeWrap = el("div", {});
    function renderScope() {
      scopeWrap.innerHTML = "";
      const radioAll = el("input", { type: "radio", name: "scope", class: "mr" });
      const radioSome = el("input", { type: "radio", name: "scope" });
      radioAll.checked = scopeAll; radioSome.checked = !scopeAll;
      radioAll.addEventListener("change", () => { scopeAll = true; renderScope(); });
      radioSome.addEventListener("change", () => { scopeAll = false; renderScope(); });
      scopeWrap.append(el("label", { class: "checkline", style: "margin-right:14px" }, radioAll, "全部学生机"));
      scopeWrap.append(el("label", { class: "checkline" }, radioSome, "仅指定设备"));
      if (!scopeAll) {
        const box = el("div", { class: "device-picker", style: "margin-top:8px" });
        if (!state.deviceOrder.length) box.append(el("div", { class: "m3e-type-body-small dim", style: "padding:6px" }, "当前没有登记的学生机"));
        for (const id of state.deviceOrder) {
          const d = state.devices.get(id);
          if (!d) continue;
          const c = el("input", { type: "checkbox" });
          c.checked = scopeSet.has(id);
          c.addEventListener("change", () => { if (c.checked) scopeSet.add(id); else scopeSet.delete(id); });
          box.append(el("label", {}, c, d.name, el("span", { class: "m3e-type-label-small dim", style: "margin-left:auto" }, d.online ? "在线" : "离线")));
        }
        scopeWrap.append(box);
      }
    }
    renderScope();
    const save = el("button", { class: "btn primary", type: "button" }, isEdit ? "保存修改" : "创建计划");
    save.addEventListener("click", async () => {
      const name = nameInput.value.trim();
      if (!name) { toast("请填写计划名称", "", "warning"); return; }
      if (!daysState.size) { toast("请至少选择一天", "", "warning"); return; }
      if (!startInput.value || !endInput.value) { toast("请填写开始和结束时间", "", "warning"); return; }
      if (startInput.value === endInput.value) { toast("开始和结束时间不能相同", "", "warning"); return; }
      if (!scopeAll && scopeSet.size === 0) { toast("请选择至少一台设备", "", "warning"); return; }
      const payload = {
        name, days: Array.from(daysState).sort(), startTime: startInput.value, endTime: endInput.value,
        enabled: enabledToggle.checked, deviceIds: scopeAll ? null : Array.from(scopeSet),
      };
      save.disabled = true;
      try {
        if (isEdit) await api(`/api/schedules/${s.id}`, { method: "PUT", body: payload });
        else await api("/api/schedules", { method: "POST", body: payload });
        toast(isEdit ? "计划已更新" : "计划已创建", name, "success", 2200);
        closeModal();
        loadSchedules();
      } catch (e) { toast("保存失败", e.message, "danger"); save.disabled = false; }
    });
    openModal({
      title: isEdit ? "编辑锁定计划" : "新建锁定计划",
      width: "wide",
      body: el("div", { class: "form-grid" },
        el("label", { class: "field full" }, el("span", {}, "计划名称"), nameInput),
        el("div", { class: "field full" }, el("span", {}, "锁定时间"), el("div", { class: "time-row" }, startInput, el("span", {}, "至"), endInput)),
        el("div", { class: "field full" }, el("span", {}, "重复星期"), dayWrap, quick),
        el("div", { class: "field full" }, el("span", {}, "适用设备"), scopeWrap),
        el("div", { class: "field full" }, enabledWrap)
      ),
      footer: [el("button", { class: "btn ghost", onclick: () => closeModal() }, "取消"), save],
    });
    setTimeout(() => nameInput.focus(), 30);
  }
  async function toggleSchedule(s) {
    try {
      await api(`/api/schedules/${s.id}`, { method: "PUT", body: { name: s.name, days: s.days, startTime: s.startTime, endTime: s.endTime, enabled: !s.enabled, deviceIds: s.deviceIds } });
      toast(s.enabled ? "计划已停用" : "计划已启用", s.name, "success", 2000);
      loadSchedules();
    } catch (e) { toast("操作失败", e.message, "danger"); }
  }
  function deleteSchedule(s) {
    confirmDialog({
      title: "删除锁定计划",
      message: `确定删除「${s.name}」吗？正在被该计划锁定的学生机将立即解除锁定（除非另有计划）。`,
      confirmText: "删除",
      danger: true,
      onConfirm: async () => {
        await api(`/api/schedules/${s.id}`, { method: "DELETE" });
        toast("计划已删除", s.name, "success", 2000);
        loadSchedules();
      },
    });
  }

  // ------------------------------------------------------------ blocklist view
  let blocklistBuilt = false;
  function renderBlocklist() {
    const view = $("#view-blocklist");
    if (!view) return;
    if (!blocklistBuilt) {
      view.innerHTML = "";
      view.append(
        el("div", { class: "page-head" },
          el("div", {}, el("h2", {}, "网站警报")),
          el("div", { class: "spacer" })
        ),
        el("div", { class: "bl-layout" },
          el("div", {},
            el("md-outlined-card", { class: "panel panel-pad" },
              el("div", { style: "display:flex;align-items:center;gap:10px;margin-bottom:12px" },
                el("md-switch", { id: "bl-enabled", "aria-label": "启用网站访问监测" }),
                el("span", { style: "font-weight:600" }, "启用网站访问监测"),
                el("span", { class: "spacer", style: "flex:1" }),
                el("span", { class: "tag-inline", id: "bl-count" })
              ),
              el("textarea", { class: "bl-textarea", id: "bl-textarea", spellcheck: "false", placeholder: "每行一个域名，例如：\nbilibili.com\nwww.douyin.com" }),
              el("div", { style: "display:flex;gap:8px;margin-top:12px;flex-wrap:wrap;align-items:center" },
                el("button", { class: "btn primary", id: "bl-save", onclick: saveBlocklist }, "保存规则")
              ),
              el("div", { class: "bl-saved", id: "bl-saved" })
            )
          ),
          el("md-outlined-card", { class: "panel panel-pad", id: "bl-preview-panel" })
        )
      );
      blocklistBuilt = true;
    }
    const ta = $("#bl-textarea");
    if (ta && document.activeElement !== ta) ta.value = (state.blocklist.patterns || []).join("\n");
    const chk = $("#bl-enabled");
    if (chk) chk.selected = state.blocklist.enabled !== false;
    updateBlocklistCount();
    renderBlocklistSaved();
    renderBlocklistPreview();
  }
  function parseBlocklistText() {
    const raw = ($("#bl-textarea")?.value || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const out = []; const invalid = []; const seen = new Set();
    for (const item of raw) {
      if (item.startsWith("#")) continue;
      let s = item.toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, "").split(/[/?#]/)[0].split("@").pop().split(":")[0].replace(/^\*\./, "").replace(/^www\./, "").replace(/\.+$/, "");
      if (!s.includes(".") || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(s) || s.length > 253) { invalid.push(item); continue; }
      if (!seen.has(s)) { seen.add(s); out.push(s); }
    }
    return { patterns: out, invalid, rawCount: raw.filter((x) => !x.startsWith("#")).length };
  }
  function updateBlocklistCount() {
    const c = $("#bl-count");
    if (!c) return;
    const p = parseBlocklistText();
    c.textContent = `${p.patterns.length} 条规则` + (p.invalid.length ? `，${p.invalid.length} 条无效` : "");
  }
  let blTimer = null;
  document.addEventListener("input", (e) => {
    if (e.target && e.target.id === "bl-textarea") {
      clearTimeout(blTimer);
      blTimer = setTimeout(() => { updateBlocklistCount(); renderBlocklistPreview(); }, 350);
    }
  });
  function renderBlocklistSaved() {
    const box = $("#bl-saved");
    if (!box) return;
    box.innerHTML = "";
    const pats = state.blocklist.patterns || [];
    for (const p of pats) {
      box.append(el("span", { class: "bl-tag" }, p, el("button", { class: "bl-tag-x", title: "删除该规则", onclick: () => removeBlocklistPattern(p) }, icon("x", 15))));
    }
  }
  function removeBlocklistPattern(p) {
    state.blocklist.patterns = (state.blocklist.patterns || []).filter((x) => x !== p);
    const ta = $("#bl-textarea");
    if (ta) ta.value = state.blocklist.patterns.join("\n");
    updateBlocklistCount(); renderBlocklistSaved(); renderBlocklistPreview();
    toast("已从草稿移除", "点击「保存规则」后生效。", "info", 2200);
  }
  function renderBlocklistPreview() {
    const panel = $("#bl-preview-panel");
    if (!panel) return;
    const p = parseBlocklistText();
    const raw = ($("#bl-textarea")?.value || "").split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith("#"));
    panel.innerHTML = "";
    panel.append(el("h3", { class: "m3e-type-title-medium-emphasized", style: "margin:0 0 10px" }, "解析预览"));
    if (!raw.length) { panel.append(el("p", { class: "hint", style: "margin:0" }, "暂无规则")); return; }
    const box = el("div", { class: "bl-preview" });
    for (const orig of raw) {
      const normalized = p.patterns.find((n) => orig.toLowerCase().includes(n)) || "";
      box.append(el("div", { class: "bl-prev-item" }, el("span", { class: "host" }, orig), el("span", { class: "rule" }, normalized ? `→ ${normalized}` : "无效，已忽略")));
    }
    panel.append(box);
    if (p.invalid.length) panel.append(el("p", { class: "hint" }, `有 ${p.invalid.length} 条无法识别，将被忽略：${p.invalid.slice(0, 3).join("、")}${p.invalid.length > 3 ? "…" : ""}`));
  }
  async function saveBlocklist() {
    const p = parseBlocklistText();
    if (p.rawCount > 500) { toast("规则过多", "最多支持 500 条规则", "warning"); return; }
    if (!p.patterns.length) {
      confirmDialog({
        title: "保存空白规则",
        message: "规则列表为空，保存后将不会有任何网站触发警报。确定继续吗？",
        confirmText: "继续保存",
        onConfirm: async () => {
          const res = await api("/api/blocklist", { method: "PUT", body: { enabled: $("#bl-enabled").selected, patterns: [] } });
          state.blocklist = { enabled: res.enabled, patterns: res.patterns, updatedAt: res.updatedAt };
          renderBlocklist();
          toast("已保存", "规则列表已清空。", "success", 2200);
        },
      });
      return;
    }
    const btn = $("#bl-save"); btn.disabled = true;
    try {
      const res = await api("/api/blocklist", { method: "PUT", body: { enabled: $("#bl-enabled").selected, patterns: p.patterns } });
      state.blocklist = { enabled: res.enabled, patterns: res.patterns, updatedAt: res.updatedAt };
      const ta = $("#bl-textarea"); if (ta) ta.value = res.patterns.join("\n");
      renderBlocklist();
      toast("规则已保存", `共 ${res.patterns.length} 条规则`, "success", 2400);
    } catch (e) { toast("保存失败", e.message, "danger"); }
    finally { btn.disabled = false; }
  }

  // ------------------------------------------------------------ events view
  let eventsBuilt = false;
  const EVENT_FILTERS = [
    ["all", "全部"],
    ["alerts", "仅提醒"],
    ["web_alert", "网站警报"],
    ["unlock", "解锁相关"],
    ["device", "设备上下线"],
  ];
  function eventInFilter(ev, filter) {
    if (filter === "all") return true;
    if (filter === "alerts") return Boolean(ev.notify);
    if (filter === "web_alert") return ev.type === "web_alert";
    if (filter === "unlock") return ["password_unlock", "accident_unlock", "unlock_request", "manual_unlock", "manual_lock", "lock_tamper"].includes(ev.type);
    if (filter === "device") return ["device_online", "device_offline"].includes(ev.type);
    return true;
  }
  function renderEvents() {
    const view = $("#view-events");
    if (!view) return;
    if (!eventsBuilt) {
      view.innerHTML = "";
      view.append(
        el("div", { class: "page-head" },
          el("div", {}, el("h2", {}, "通知中心")),
          el("div", { class: "spacer" }),
          el("button", { class: "btn ghost sm", onclick: () => markAllRead() }, "全部标为已读")
        ),
        el("md-chip-set", { class: "m3-chip-set event-filter", id: "event-filter" }),
        el("div", { class: "event-list", id: "event-list" }),
        el("div", { style: "text-align:center;margin-top:16px" },
          el("button", { class: "btn ghost sm hidden", id: "events-more", onclick: () => loadEvents(true) }, "加载更多")
        )
      );
      const fw = $("#event-filter");
      for (const [key, label] of EVENT_FILTERS) {
        fw.append(m3Chip(label, key === state.eventFilter, {
          "data-ef": key,
          onclick: () => {
            state.eventFilter = key;
            $$("#event-filter md-filter-chip").forEach((chip) => { chip.selected = chip.dataset.ef === key; });
            renderEventList();
          },
        }));
      }
      eventsBuilt = true;
    }
    renderEventList();
  }
  let eventsLoading = false;
  async function loadEvents(append = false) {
    if (eventsLoading) return;
    eventsLoading = true;
    try {
      const limit = append ? 80 : state.eventLimit;
      const params = new URLSearchParams({ limit: String(limit) });
      if (append && state.events.length) params.set("before_id", String(state.events[state.events.length - 1].id));
      const res = await api(`/api/events?${params}`);
      const got = res.events || [];
      if (append) {
        const have = new Set(state.events.map((e) => e.id));
        state.events.push(...got.filter((e) => !have.has(e.id)));
        $("#events-more")?.classList.toggle("hidden", got.length < limit);
      } else {
        state.events = got;
        state.unreadCount = res.unreadCount ?? state.unreadCount;
        $("#events-more")?.classList.toggle("hidden", !res.hasMore);
      }
      updateBadges();
      renderEventList();
    } catch (e) { if (!append) toast("加载通知失败", e.message, "danger"); }
    finally { eventsLoading = false; }
  }
  function renderEventList() {
    const list = $("#event-list");
    if (!list) return;
    list.innerHTML = "";
    const filtered = state.events.filter((ev) => eventInFilter(ev, state.eventFilter));
    if (!filtered.length) {
      list.append(el("md-outlined-card", { class: "empty" },
        el("div", { class: "ico" }, icon("shield", 28)),
        el("h3", { class: "m3e-type-headline-small-emphasized" }, "暂时没有通知")
      ));
      return;
    }
    let lastDay = "";
    for (const ev of filtered) {
      const day = dayLabel(ev.ts);
      if (day !== lastDay) { list.append(el("div", { class: "event-day" }, day)); lastDay = day; }
      list.append(eventItem(ev));
    }
  }
  function dayLabel(iso) {
    const d = new Date(iso);
    if (isNaN(d)) return "未知时间";
    const now = new Date();
    const ymd = (x) => `${x.getFullYear()}-${x.getMonth()}-${x.getDate()}`;
    if (ymd(d) === ymd(now)) return "今天";
    const y = new Date(now.getTime() - 86400000);
    if (ymd(d) === ymd(y)) return "昨天";
    return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
  }
  function eventItem(ev) {
    const meta = EVENT_META[ev.type] || { icon: "info", label: ev.type };
    const d = ev.deviceId ? state.devices.get(ev.deviceId) : null;
    const body = el("div", { class: "event-body" }, ev.body || "");
    const actions = el("div", { class: "event-meta" });
    const unlockData = ev.type === "unlock_request" ? (ev.data || {}) : null;
    const unlockStatus = unlockData ? unlockData.status : "";
    if (ev.deviceId) {
      const devBtn = el("button", { onclick: () => { switchView("monitor"); selectDevice(ev.deviceId); } }, d ? `查看设备：${d.name}` : `查看设备：${ev.deviceId}`);
      actions.append(devBtn);
    }
    if (ev.data && typeof ev.data.url === "string" && /^https?:\/\//i.test(ev.data.url)) {
      const a = el("a", { href: ev.data.url, target: "_blank", rel: "noopener noreferrer" }, "打开记录中的网址");
      actions.append(a);
    }
    if (unlockStatus === "pending") {
      actions.append(
        el("button", { onclick: () => resolveUnlockRequest(ev, "deny") }, "拒绝"),
        el("button", { onclick: () => resolveUnlockRequest(ev, "allow") }, "允许解锁")
      );
    }
    actions.append(el("span", {}, fmtFull(ev.ts)));
    if (ev.notify && !ev.read) {
      actions.append(el("button", { onclick: () => markRead([ev.id]) }, "标为已读"));
    }
    return el("div", { class: `event-item ${ev.notify && !ev.read ? "unread" : ""}`, dataset: { eventId: ev.id } },
      el("div", { class: `event-icon ${ev.severity}` }, icon(meta.icon, 17)),
      el("div", { class: "event-main" },
        el("div", { class: "event-title" }, ev.title,
          el("span", { class: `pill ${ev.severity === "danger" ? "danger" : ev.severity === "warning" ? "warn" : "accent"}` }, meta.label),
          unlockStatus === "allowed" ? el("span", { class: "pill accent" }, "已允许")
            : unlockStatus === "denied" ? el("span", { class: "pill danger" }, "已拒绝")
              : unlockStatus === "expired" ? el("span", { class: "pill off" }, "已过期") : null,
          ev.notify && !ev.read ? el("span", { class: "pill accent" }, "未读") : null
        ),
        body, actions
      )
    );
  }
  function appendEvent(ev) {
    if (state.view !== "events") return;
    const list = $("#event-list");
    if (!list) return;
    if (!eventInFilter(ev, state.eventFilter)) return;
    const empty = list.querySelector(".empty");
    if (empty) list.innerHTML = "";
    const first = list.querySelector("[data-event-id]");
    if (!first) {
      list.append(el("div", { class: "event-day" }, dayLabel(ev.ts)), eventItem(ev));
      return;
    }
    // Events arrive newest-first. Insert before the first item (or after its
    // day header when the day differs).
    const firstId = first.dataset.eventId;
    const firstEvent = state.events.find((e) => String(e.id) === firstId);
    if (firstEvent && dayLabel(firstEvent.ts) !== dayLabel(ev.ts)) {
      list.insertBefore(el("div", { class: "event-day" }, dayLabel(ev.ts)), first);
    }
    list.insertBefore(eventItem(ev), first);
  }
  async function markRead(ids) {
    try {
      await api("/api/events/read", { method: "POST", body: { ids } });
      const set = new Set(ids);
      state.events.forEach((e) => { if (set.has(e.id)) e.read = true; });
      state.unreadCount = Math.max(0, state.unreadCount - ids.length);
      updateBadges();
      renderEventList();
    } catch (e) { toast("操作失败", e.message, "danger"); }
  }
  async function markAllRead() {
    try {
      await api("/api/events/read", { method: "POST", body: { all: true } });
      state.events.forEach((e) => { e.read = true; });
      state.unreadCount = 0;
      updateBadges();
      renderEventList();
      toast("已全部标为已读", "", "success", 1800);
    } catch (e) { toast("操作失败", e.message, "danger"); }
  }
  function updateBadges() {
    const bell = $("#bell-badge");
    const tab = $("#tab-badge");
    const n = state.unreadCount || 0;
    for (const b of [bell, tab]) {
      if (!b) continue;
      b.textContent = n > 99 ? "99+" : String(n);
      b.classList.toggle("hidden", n <= 0);
    }
    renderStatRow();
  }

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("读取图片失败"));
      reader.onload = () => resolve(String(reader.result || ""));
      reader.readAsDataURL(file);
    });
  }
  // Electron's nativeImage cannot decode WebP, which is what the bundled
  // wallpapers use. Converting WebP to PNG in the browser lets the student UI
  // extract the Monet seed in the main process like any other upload.
  async function webpDataUrlToPng(dataUrl) {
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error("无法解析图片"));
      img.src = dataUrl;
    });
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth || img.width;
    canvas.height = img.naturalHeight || img.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("无法处理图片");
    ctx.drawImage(img, 0, 0);
    const png = canvas.toDataURL("image/png");
    // Stay under the server's 8 MB binary limit; otherwise keep the WebP.
    const approxBytes = Math.ceil((png.length - png.indexOf(",") - 1) * 3 / 4);
    return approxBytes <= 8 * 1024 * 1024 ? png : dataUrl;
  }

  // --------------------------------------------------- user data backup
  const USER_DATA_MAX_FILE = 128 * 1024 * 1024;
  function userDataFileName() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    return `ilock-user-data-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.json`;
  }
  function userDataCountSentence(data) {
    const count = (value) => (Array.isArray(value) ? value.length : 0);
    return `文件包含 ${count(data.admins)} 个管理员账号、${count(data.devices)} 台学生机、` +
      `${count(data.schedules)} 个锁屏计划、${count(data.messages)} 条消息、${count(data.events)} 条通知。`;
  }
  function resetUiAfterUserImport() {
    stopScreenStreaming();
    for (const id of Array.from(state.desktopNotifications.keys())) closeDesktopNotification(id);
    state.desktopNotifySeen.clear();
    state.screens.clear();
    state.screenSubs.clear();
    state.liveAll = false;
    state.checked.clear();
    state.selectedId = null;
    state.unlockRequests = [];
    state.unlockResolving.clear();
    state.unlockRevision++;
    state.devices = new Map();
    state.deviceOrder = [];
    state.schedules = [];
    state.events = [];
    state.messages = [];
  }
  async function refreshAfterUserImport() {
    resetUiAfterUserImport();
    const data = await api("/api/state");
    applyState(data);
    renderAll();
    syncLiveCheckbox();
  }
  async function exportAdminConfigFile() {
    const data = await api("/api/config/export");
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = userDataFileName();
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    toast("用户数据已导出", "已保存到浏览器下载目录。文件包含管理员凭据和学生机密钥，请妥善保管。", "success", 4200);
  }
  function importAdminConfigFile(file, { onImported } = {}) {
    if (!file) return;
    if (file.size > USER_DATA_MAX_FILE) {
      toast("文件过大", "用户数据文件不能超过 128 MB。", "warning");
      return;
    }
    file.text().then((text) => {
      let parsed;
      try { parsed = JSON.parse(text); } catch (e) {
        toast("用户数据文件格式无效", "请选择从 iLock 导出的 JSON 文件。", "warning");
        return;
      }
      if (!parsed || parsed.format !== "ilock-admin-config" ||
          (parsed.version !== 1 && parsed.version !== 2)) {
        toast("无法识别的用户数据文件", "请选择从 iLock「系统设置 → 用户数据」导出的文件。", "warning");
        return;
      }
      const full = parsed.version >= 2;
      confirmDialog({
        title: full ? "导入用户数据" : "导入管理员配置",
        message: full
          ? `将用该文件覆盖当前全部数据：管理员账号、学生机及 IP、锁屏计划、消息、通知、系统设置和全局壁纸。` +
            `${userDataCountSentence(parsed)}导入后请使用文件中的管理员账号和密码登录。` +
            "文件包含敏感凭据，请妥善保管。确定继续吗？"
          : "导入会覆盖当前系统设置、锁屏计划和网站警报规则，并替换全局壁纸。学生解锁密码和管理员账号不受影响。确定继续吗？",
        confirmText: "导入并覆盖",
        danger: true,
        onConfirm: async () => {
          const res = await api("/api/config/import", { method: "POST", body: parsed });
          let refreshError = null;
          try { await refreshAfterUserImport(); }
          catch (e) { refreshError = e; }
          const summary = (res && res.summary) || {};
          const parts = [];
          if (full) {
            if (summary.admins != null) parts.push(`${summary.admins} 个管理员账号`);
            if (summary.devices != null) parts.push(`${summary.devices} 台学生机`);
            if (summary.schedules != null) parts.push(`${summary.schedules} 个锁屏计划`);
            if (summary.messages != null) parts.push(`${summary.messages} 条消息`);
            if (summary.events != null) parts.push(`${summary.events} 条通知`);
          } else {
            parts.push(`${summary.settings ?? 0} 项系统设置`);
            if (summary.schedules !== null && summary.schedules !== undefined) parts.push(`${summary.schedules} 个锁屏计划`);
            if (summary.patterns !== null && summary.patterns !== undefined) parts.push(`${summary.patterns} 条网站警报规则`);
          }
          if (!parts.length) parts.push(`${summary.settings ?? 0} 项系统设置`);
          toast(full ? "用户数据已导入" : "管理员配置已导入", parts.join("、"), "success", 3600);
          if (onImported) onImported(res);
          if (refreshError) {
            toast("面板刷新失败", "数据已导入，请手动刷新页面。", "warning", 4200);
          }
        },
      });
    }).catch(() => {
      toast("读取用户数据文件失败", "请确认文件没有被其他程序占用。", "warning");
    });
  }

  // ------------------------------------------------------------ settings modal
  async function openSettingsModal() {
    try {
      if (!state.settings) { const data = await api("/api/state"); applyState(data); }
    } catch (e) { toast("加载设置失败", e.message, "danger"); return; }
    const s = state.settings || {};
    const schoolName = el("input", { class: "input", type: "text", value: s.schoolName || "", maxlength: "60" });
    const tzSel = el("select", { class: "input" });
    for (const z of ["Asia/Shanghai", "Asia/Hong_Kong", "Asia/Taipei", "Asia/Tokyo", "Asia/Singapore", "UTC"]) {
      const o = el("option", { value: z }, z); if ((s.timezone || "Asia/Shanghai") === z) o.selected = true; tzSel.append(o);
    }
    const currentTheme = storedTheme();
    const themeSel = el("select", { class: "input" });
    for (const [z, label] of [["auto", "跟随系统"], ["light", "浅色"], ["dark", "深色"]]) {
      const o = el("option", { value: z }, label); if (currentTheme === z) o.selected = true; themeSel.append(o);
    }
    themeSel.addEventListener("change", () => applyTheme(themeSel.value));
    const lockNotice = el("input", { class: "input", type: "text", value: s.lockNotice || "", maxlength: "200" });
    const unlockDur = el("input", { class: "input", type: "number", min: "1", max: "1440", value: s.unlockDurationMinutes || 15 });
    const timeout = el("input", { class: "input", type: "number", min: "20", max: "300", value: s.offlineTimeoutSeconds || 25 });
    const screenInterval = el("input", { class: "input", type: "number", min: "300", max: "10000", step: "100", value: s.screenIntervalMs || 1500 });
    const screenWidth = el("input", { class: "input", type: "number", min: "160", max: "640", step: "10", value: s.screenWidth || 480 });
    const screenQuality = el("input", { class: "input", type: "number", min: "20", max: "50", step: "1", value: s.screenQuality || 42 });
    const publicUrl = el("input", { class: "input", type: "text", value: s.publicServerUrl || "", placeholder: "可留空" });

    // The modal is grouped into tabs so the growing settings list does not
    // become one long undifferentiated column. Tabs are plain buttons so they
    // can carry the admin panel's compact secondary-container selection style.
    const lockPersonalization = document.createElement("md-switch");
    lockPersonalization.selected = Boolean(s.lockPersonalization);
    lockPersonalization.setAttribute("aria-label", "锁定学生个性化功能");
    lockPersonalization.id = "setting-lock-personalization";

    const wallpaperPreview = el("img", { class: "settings-wallpaper-img" });
    const wallpaperEmpty = el("div", { class: "settings-wallpaper-empty" }, "未设置");
    const wallpaperStatus = el("div", { class: "hint" }, "");
    const fileInput = document.createElement("input");
    fileInput.type = "file";
    fileInput.accept = "image/png,image/jpeg,image/webp,image/gif";
    fileInput.hidden = true;
    const uploadBtn = el("button", { class: "btn sm tonal", type: "button" }, icon("wallpaper", 14), "上传全局壁纸");
    const removeBtn = el("button", { class: "btn sm ghost", type: "button" }, icon("trash", 14), "移除全局壁纸");
    const applyWallpaperState = (fresh) => {
      const gw = fresh || state.settings || {};
      const has = Boolean(gw.globalWallpaperUrl);
      wallpaperPreview.classList.toggle("hidden", !has);
      wallpaperEmpty.classList.toggle("hidden", has);
      removeBtn.disabled = !has;
      if (has) wallpaperPreview.src = gw.globalWallpaperUrl;
      else wallpaperPreview.removeAttribute("src");
    };
    applyWallpaperState(s);
    uploadBtn.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", async () => {
      const file = fileInput.files && fileInput.files[0];
      fileInput.value = "";
      if (!file) return;
      if (!/^image\/.*/.test(file.type || "") || !/(png|jpeg|jpg|webp|gif)/.test(file.type || "")) {
        toast("不支持的图片格式", "请选择 PNG / JPEG / WebP / GIF 图片", "warning");
        return;
      }
      if (file.size > 8 * 1024 * 1024) { toast("图片过大", "全局壁纸不能超过 8 MB", "warning"); return; }
      uploadBtn.disabled = true;
      wallpaperStatus.textContent = "正在上传…";
      try {
        let dataUrl = await readFileAsDataUrl(file);
        if (file.type === "image/webp" || /\.webp$/i.test(file.name || "")) {
          try { dataUrl = await webpDataUrlToPng(dataUrl); } catch (e) { /* keep the original WebP */ }
        }
        const res = await api("/api/global-wallpaper", {
          method: "PUT",
          body: { dataUrl, name: file.name || "全局壁纸" },
        });
        state.settings = res.settings;
        applyWallpaperState(state.settings);
        wallpaperStatus.textContent = "";
        toast("全局壁纸已更新", "", "success", 2400);
      } catch (e) {
        wallpaperStatus.textContent = "";
        toast("上传失败", e.message, "danger");
      } finally {
        uploadBtn.disabled = false;
      }
    });
    removeBtn.addEventListener("click", async () => {
      removeBtn.disabled = true;
      wallpaperStatus.textContent = "正在移除…";
      try {
        const res = await api("/api/global-wallpaper", { method: "DELETE" });
        state.settings = res.settings;
        applyWallpaperState(state.settings);
        wallpaperStatus.textContent = "";
        toast("全局壁纸已移除", "", "success", 2200);
      } catch (e) {
        wallpaperStatus.textContent = "";
        toast("移除失败", e.message, "danger");
      }
    });

    const save = el("button", { class: "btn primary", type: "button" }, "保存设置");
    save.addEventListener("click", async () => {
      save.disabled = true;
      try {
        const res = await api("/api/settings", {
          method: "PUT",
          body: {
            schoolName: schoolName.value, timezone: tzSel.value, lockNotice: lockNotice.value,
            lockPersonalization: Boolean(lockPersonalization.selected),
            unlockDurationMinutes: Number(unlockDur.value), offlineTimeoutSeconds: Number(timeout.value),
            screenIntervalMs: Number(screenInterval.value), screenWidth: Number(screenWidth.value),
            screenQuality: Number(screenQuality.value), publicServerUrl: publicUrl.value,
          },
        });
        state.settings = res.settings;
        $("#brand-school").textContent = state.settings.schoolName || "教室一体机管理系统";
        toast("设置已保存", res.changed && res.changed.length ? `已更新：${res.changed.length} 项` : "没有需要更新的项目", "success", 2200);
        closeModal();
      } catch (e) { toast("保存失败", e.message, "danger"); save.disabled = false; }
    });

    const configInput = document.createElement("input");
    configInput.type = "file";
    configInput.accept = ".json,application/json";
    configInput.hidden = true;
    configInput.addEventListener("change", () => {
      const file = configInput.files && configInput.files[0];
      configInput.value = "";
      if (file) importAdminConfigFile(file);
    });
    const exportConfigBtn = el("button", { class: "btn tonal sm", type: "button" },
      icon("copy", 14), "导出用户数据");
    exportConfigBtn.addEventListener("click", async () => {
      exportConfigBtn.disabled = true;
      try { await exportAdminConfigFile(); }
      catch (e) { toast("导出失败", e.message || "请稍后重试", "danger"); }
      finally { exportConfigBtn.disabled = false; }
    });
    const importConfigBtn = el("button", { class: "btn tonal sm", type: "button", onclick: () => configInput.click() },
      icon("settings", 14), "导入用户数据");

    const otaCurrent = state.ota || {};
    const otaCfg = (state.settings && state.settings.ota) || {};
    const otaEnabled = document.createElement("md-switch");
    otaEnabled.selected = Boolean(otaCfg.enabled);
    otaEnabled.setAttribute("aria-label", "自动检查更新");
    const otaAutoApply = document.createElement("md-switch");
    otaAutoApply.selected = otaCfg.autoApply !== false;
    otaAutoApply.setAttribute("aria-label", "自动应用更新");
    const otaUrl = el("input", {
      class: "input", type: "url", value: otaCfg.manifestUrl || "", maxlength: "500",
      placeholder: "https://<站点>.netlify.app/manifest.json", spellcheck: "false",
    });
    const otaChannel = el("select", { class: "input" });
    for (const channel of ["stable", "beta"]) {
      const option = el("option", { value: channel }, channel);
      if ((otaCfg.channel || "stable") === channel) option.selected = true;
      otaChannel.append(option);
    }
    const otaInterval = el("input", {
      class: "input", type: "number", min: "1", max: "1440",
      value: otaCfg.intervalMinutes || 10,
    });
    const otaKey = el("input", {
      class: "input", type: "password", value: "", maxlength: "4000", autocomplete: "off",
      spellcheck: "false",
      placeholder: otaCfg.publicKeyConfigured ? "已配置，留空不修改" : "Ed25519 公钥（Base64 或十六进制）",
    });
    const otaSummary = el("div", { class: "kv-grid" });
    const otaActions = el("div", { style: "display:flex;gap:8px;flex-wrap:wrap;align-items:center" });
    const otaSave = el("button", { class: "btn sm primary", type: "button" }, "保存更新设置");
    const otaCheck = el("button", { class: "btn sm tonal", type: "button" }, icon("update", 14), "检查更新");
    const otaApply = el("button", { class: "btn sm tonal", type: "button" }, icon("update", 14), "应用服务端更新");
    const otaDownloadButtons = {};
    const otaLabels = { server: "服务端", client: "学生端" };
    const otaResultLabels = { ok: "已完成", not_modified: "清单未变化", error: "失败" };

    const renderOta = () => {
      const o = state.ota || otaCurrent;
      const updates = o.updates || {};
      const current = o.current || {};
      const last = o.last || {};
      const describe = (target) => {
        const item = updates[target] || {};
        let text = current[target === "server" ? "serverVersion" : "clientVersion"] || "—";
        if (item.available && item.version) text += " → " + item.version;
        if (item.downloaded) text += "（已下载）";
        return text;
      };
      const resultText = last.message || otaResultLabels[last.result] || "尚未检查";
      const rows = [
        kv("服务端版本", describe("server")),
        kv("学生端版本", describe("client")),
        kv("最近检查", last.checkedAt ? fmtDateTime(last.checkedAt) + " · " + resultText : resultText),
      ];
      if (o.checking) rows.push(kv("检查", "正在检查更新…"));
      if (o.downloading) rows.push(kv("下载", "正在下载" + (otaLabels[o.downloading] || "") + "更新包…"));
      const switchState = (o.launcher && o.launcher.state) || {};
      const switchResult = (o.launcher && o.launcher.result) || null;
      if (switchState.state && switchState.state !== "running") {
        rows.push(kv("启动器", switchState.state === "error" ? "异常" : "准备中"));
      }
      if (switchResult && switchResult.status) {
        const label = switchResult.status === "succeeded" ? "已切换"
          : switchResult.status === "rolled-back" ? "已回滚" : "失败";
        rows.push(kv("服务端切换", label + " · " + (switchResult.version || "")));
      }
      otaSummary.replaceChildren(...rows);
      for (const target of ["server", "client"]) {
        const item = updates[target] || {};
        const button = otaDownloadButtons[target];
        if (!button) continue;
        const label = o.downloading === target ? "正在下载…" : "下载" + otaLabels[target] + "包";
        button.replaceChildren(icon("update", 14), document.createTextNode(label));
        const canDownload = target === "client" ? Boolean(item.version) : Boolean(item.available);
        button.disabled = Boolean(o.checking || o.downloading) || !canDownload || Boolean(item.downloaded);
      }
      otaApply.disabled = Boolean(o.checking || o.downloading) || !(updates.server || {}).applyAvailable;
      otaCheck.disabled = Boolean(o.checking || o.downloading);
      otaEnabled.disabled = Boolean(o.checking || o.downloading);
      otaAutoApply.disabled = Boolean(o.checking || o.downloading);
    };

    const refreshOta = async () => {
      try {
        const res = await api("/api/ota/status");
        state.ota = res.ota || state.ota;
        renderOta();
      } catch (e) {}
    };
    const downloadOta = async (target) => {
      const item = ((state.ota || {}).updates || {})[target] || {};
      if ((target === "server" && !item.available) || !item.version || item.downloaded) return;
      state.ota = { ...(state.ota || {}), downloading: target };
      renderOta();
      try {
        const res = await api("/api/ota/download", { method: "POST", body: { target } });
        state.ota = res.ota || state.ota;
        renderOta();
        toast(otaLabels[target] + "更新包已下载", "", "success", 2400);
      } catch (e) {
        toast("下载失败", e.message, "danger");
        await refreshOta();
      }
    };

    otaSave.addEventListener("click", async () => {
      const body = {
        enabled: Boolean(otaEnabled.selected),
        manifestUrl: otaUrl.value.trim(),
        channel: otaChannel.value,
        intervalMinutes: Number(otaInterval.value),
        autoApply: Boolean(otaAutoApply.selected),
      };
      if (!Number.isFinite(body.intervalMinutes) || body.intervalMinutes < 1 || body.intervalMinutes > 1440) {
        toast("检查间隔无效", "请输入 1~1440 分钟", "warning");
        return;
      }
      const key = otaKey.value.trim();
      if (key) body.publicKey = key;
      otaSave.disabled = true;
      try {
        const res = await api("/api/ota/config", { method: "PUT", body });
        state.ota = res.ota || state.ota;
        state.settings = res.settings || state.settings;
        otaKey.value = "";
        renderOta();
        toast("更新设置已保存", "", "success", 2200);
      } catch (e) {
        toast("保存失败", e.message, "danger");
      } finally {
        otaSave.disabled = false;
      }
    });
    otaCheck.addEventListener("click", async () => {
      state.ota = { ...(state.ota || {}), checking: true };
      renderOta();
      try {
        const res = await api("/api/ota/check", { method: "POST" });
        state.ota = res.ota || state.ota;
        renderOta();
        const message = (state.ota.last && state.ota.last.message) || "已完成";
        toast("已检查更新", message, "success", 2600);
      } catch (e) {
        toast("检查更新失败", e.message, "danger");
        await refreshOta();
      }
    });
    for (const target of ["server", "client"]) {
      const button = el("button", { class: "btn sm tonal", type: "button" });
      button.addEventListener("click", () => downloadOta(target));
      otaActions.append(button);
      otaDownloadButtons[target] = button;
    }
    otaApply.addEventListener("click", async () => {
      otaApply.disabled = true;
      try {
        const res = await api("/api/ota/apply", { method: "POST" });
        state.ota = res.ota || state.ota;
        renderOta();
        toast("服务端正在切换", "", "success", 2600);
      } catch (e) {
        toast("无法切换服务端", e.message, "danger");
        await refreshOta();
      }
    });
    otaActions.append(otaApply);
    renderOta();

    const tabDefs = [
      { id: "general", label: "基础", icon: "settings" },
      { id: "lock", label: "锁屏与个性化", icon: "lock" },
      { id: "screen", label: "实时画面", icon: "monitor" },
      { id: "ota", label: "更新", icon: "update" },
      { id: "config", label: "用户数据", icon: "copy" },
    ];
    const panels = {
      general: el("div", { class: "settings-panel" },
        el("label", { class: "field" }, el("span", {}, "学校 / 系统名称"), schoolName),
        el("label", { class: "field" }, el("span", {}, "管理面板主题"), themeSel),
        el("div", { class: "form-grid" },
          el("label", { class: "field" }, el("span", {}, "时区"), tzSel),
          el("label", { class: "field" }, el("span", {}, "解锁时长（分钟）"), unlockDur),
          el("label", { class: "field" }, el("span", {}, "离线判定时间（秒）"), timeout),
          el("label", { class: "field full" }, el("span", {}, "服务器对外地址"), publicUrl)
        )
      ),
      lock: el("div", { class: "settings-panel" },
        el("label", { class: "field" }, el("span", {}, "锁屏寄语"), lockNotice),
        el("div", { class: "settings-subcard" },
          el("h4", {}, "全局锁屏壁纸"),
          el("div", { class: "settings-wallpaper" },
            el("div", { class: "settings-wallpaper-frame" }, wallpaperPreview, wallpaperEmpty),
            el("div", { class: "settings-wallpaper-meta" }, wallpaperStatus,
              el("div", { class: "settings-wallpaper-actions" }, uploadBtn, removeBtn, fileInput))
          )
        ),
        el("div", { class: "settings-toggle" },
          el("div", { class: "settings-toggle-text" },
            el("b", {}, "锁定学生个性化功能")
          ),
          lockPersonalization
        )
      ),
      screen: el("div", { class: "settings-panel" },
        el("div", { class: "form-grid" },
          el("label", { class: "field" }, el("span", {}, "刷新间隔（毫秒）"), screenInterval),
          el("label", { class: "field" }, el("span", {}, "缩略图宽度（160~640）"), screenWidth),
          el("label", { class: "field" }, el("span", {}, "JPEG 质量（20~50）"), screenQuality)
        )
      ),
      ota: el("div", { class: "settings-panel" },
        el("div", { class: "settings-toggle" },
          el("div", { class: "settings-toggle-text" }, el("b", {}, "自动检查更新")),
          otaEnabled
        ),
        el("div", { class: "settings-toggle" },
          el("div", { class: "settings-toggle-text" }, el("b", {}, "自动应用更新")),
          otaAutoApply
        ),
        el("div", { class: "form-grid" },
          el("label", { class: "field full" }, el("span", {}, "更新清单地址"), otaUrl),
          el("label", { class: "field" }, el("span", {}, "更新通道"), otaChannel),
          el("label", { class: "field" }, el("span", {}, "检查间隔（分钟）"), otaInterval),
          el("label", { class: "field full" }, el("span", {}, "发布公钥"), otaKey)
        ),
        el("div", { style: "display:flex;gap:8px;flex-wrap:wrap;align-items:center" }, otaSave, otaCheck),
        otaActions,
        otaSummary
      ),
      config: el("div", { class: "settings-panel" },
        el("div", { style: "display:flex;gap:8px;flex-wrap:wrap" }, exportConfigBtn, importConfigBtn, configInput)
      ),
    };
    const tabBar = el("div", { class: "settings-tabs", role: "tablist" });
    const tabButtons = new Map();
    const switchSettingsTab = (id) => {
      for (const [key, button] of tabButtons) {
        const active = key === id;
        button.classList.toggle("active", active);
        button.setAttribute("aria-selected", active ? "true" : "false");
      }
      for (const [key, panel] of Object.entries(panels)) panel.classList.toggle("hidden", key !== id);
    };
    for (const def of tabDefs) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "settings-tab";
      button.setAttribute("role", "tab");
      button.append(icon(def.icon, 17), document.createTextNode(def.label));
      button.addEventListener("click", () => switchSettingsTab(def.id));
      tabButtons.set(def.id, button);
      tabBar.append(button);
    }
    const body = el("div", { class: "settings-modal" },
      tabBar,
      el("div", { class: "settings-tab-body" }, Object.values(panels)),
      el("div", { class: "divider" }),
      el("div", { style: "display:flex;gap:8px;flex-wrap:wrap" },
        el("button", { class: "btn sm ghost", onclick: openUnlockPasswordModal }, icon("unlock", 14), "设置学生解锁密码"),
        el("button", { class: "btn sm ghost", onclick: () => { closeModal(); switchView("monitor"); openEnrollmentModal(); } }, icon("terminal", 14), "安装学生端"),
        el("button", { class: "btn sm danger", onclick: openClearOverridesDialog }, "恢复全部锁屏计划")
      )
    );
    switchSettingsTab("general");
    openModal({ title: "系统设置", width: "wide", body, footer: [el("button", { class: "btn ghost", onclick: () => closeModal() }, "关闭"), save] });
    refreshOta();
  }
  function openUnlockPasswordModal() {
    const s = state.settings || {};
    const input = el("input", { class: "input", type: "password", autocomplete: "new-password", inputmode: "numeric", pattern: "[0-9]*", maxlength: "64", placeholder: "4~64 位纯数字，留空则关闭密码解锁" });
    input.addEventListener("input", () => {
      const digits = String(input.value || "").replace(/[^0-9]/g, "").slice(0, 64);
      if (digits !== input.value) input.value = digits;
    });
    const save = el("button", { class: "btn primary", type: "button" }, "保存");
    save.addEventListener("click", async () => {
      const pw = String(input.value || "");
      if (pw && !/^[0-9]{4,64}$/.test(pw)) { toast("密码格式不符", "解锁密码只能为 4~64 位纯数字", "warning"); return; }
      save.disabled = true;
      try {
        await api("/api/unlock-password", { method: "PUT", body: { password: pw } });
        state.settings.hasUnlockPassword = Boolean(pw);
        toast(pw ? "解锁密码已设置" : "已关闭密码解锁", "", "success", 2200);
        closeModal();
      } catch (e) { toast("保存失败", e.message, "danger"); save.disabled = false; }
    });
    openModal({
      title: s.hasUnlockPassword ? "修改 / 关闭学生解锁密码" : "设置学生解锁密码",
      width: "narrow",
      body: el("div", {},
        el("label", { class: "field" }, el("span", {}, "解锁密码"), input)
      ),
      footer: [el("button", { class: "btn ghost", onclick: () => closeModal() }, "取消"), save],
    });
    setTimeout(() => input.focus(), 30);
  }
  function openClearOverridesDialog() {
    confirmDialog({
      title: "恢复全部锁屏计划",
      message: "将清除所有学生机的手动锁定/解锁状态，并立即按当前锁屏计划重新计算锁定。确定继续吗？",
      confirmText: "恢复计划",
      onConfirm: async () => {
        const res = await api("/api/devices/clear-overrides", { method: "POST" });
        toast("已恢复锁屏计划", `共处理 ${res.cleared} 台学生机。`, "success", 2400);
      },
    });
  }
  function openEnrollmentModal() {
    const e = state.enrollment || {};
    const cmd = e.psCommand || "";
    const sizeLabel = e.installerSize ? `（${(e.installerSize / 1048576).toFixed(1)} MB）` : "";
    const primary = e.installerAvailable
      ? el("a", { class: "btn primary", href: "/download/setup?download=1", download: e.installerName || "iLockSetup.exe" }, "下载学生端安装程序" + sizeLabel)
      : el("button", { class: "btn primary", type: "button", disabled: true }, "服务器尚未提供安装程序");
    const cmdBlock = el("div", { class: "copy-wrap" });
    cmdBlock.append(el("div", { class: "code-box" }, cmd));
    cmdBlock.append(el("button", { class: "btn sm primary", type: "button", title: "复制 PowerShell 安装命令", onclick: () => copyText(cmd) }, icon("copy", 14), "复制"));
    const legacy = el("details", { class: "install-legacy" },
      el("summary", {}, "脚本安装"),
      el("p", {}, "在管理员 PowerShell 中执行："),
      el("div", { class: "code-label" }, el("span", {}, "PowerShell")),
      cmdBlock,
      el("div", { class: "code-label" }, el("span", {}, "CMD"),
        el("button", { class: "btn xs ghost", type: "button", onclick: () => copyText(e.cmdCommand || "") }, icon("copy", 12), "复制")),
      el("div", { class: "code-box" }, e.cmdCommand || ""),
      el("div", { class: "divider" }),
      el("div", { style: "display:flex;gap:8px;flex-wrap:wrap;align-items:center" },
        el("a", { class: "btn sm ghost", href: "/download/client?download=1", download: e.clientZipName || "iLockClient-win32-x64.zip" }, "下载学生端压缩包" + (e.clientZipSize ? `（${(e.clientZipSize / 1048576).toFixed(1)} MB）` : "")),
        el("button", { class: "btn sm ghost", type: "button", onclick: () => copyText(e.installPs1Url || "") }, "复制 install.ps1 地址"))
    );
    const modal = el("div", {},
      el("div", { style: "display:flex;gap:12px;flex-wrap:wrap;align-items:center;margin:4px 0 16px" },
        el("span", {}, "在学生电脑上运行："), primary),
      legacy
    );
    openModal({ title: "安装学生端", width: "wide", body: modal, onClose: () => {} });
  }

  // ------------------------------------------------------------ profile menu
  function closeProfileMenu() {
    const menu = $("#profile-menu");
    if (menu && menu.open) menu.open = false;
    const trigger = $("#btn-profile");
    if (trigger) trigger.setAttribute("aria-expanded", "false");
  }
  function openPasswordModal() {
    const oldPw = el("input", { class: "input", type: "password", autocomplete: "current-password" });
    const newPw = el("input", { class: "input", type: "password", autocomplete: "new-password", minlength: "6" });
    const newPw2 = el("input", { class: "input", type: "password", autocomplete: "new-password", minlength: "6" });
    const save = el("button", { class: "btn primary", type: "button" }, "修改密码");
    save.addEventListener("click", async () => {
      if (!oldPw.value || !newPw.value) { toast("请填写完整", "", "warning"); return; }
      if (newPw.value.length < 6) { toast("新密码太短", "至少 6 位", "warning"); return; }
      if (newPw.value !== newPw2.value) { toast("两次输入不一致", "", "warning"); return; }
      save.disabled = true;
      try {
        await api("/api/auth/password", { method: "PUT", body: { oldPassword: oldPw.value, newPassword: newPw.value } });
        toast("密码已修改", "其他设备上的登录已失效。", "success", 2600);
        closeModal();
      } catch (e) { toast("修改失败", e.message, "danger"); save.disabled = false; }
    });
    openModal({
      title: "修改登录密码", width: "narrow",
      body: el("div", {},
        el("label", { class: "field" }, el("span", {}, "当前密码"), oldPw),
        el("label", { class: "field" }, el("span", {}, "新密码（至少 6 位）"), newPw),
        el("label", { class: "field" }, el("span", {}, "再次输入新密码"), newPw2)
      ),
      footer: [el("button", { class: "btn ghost", onclick: () => closeModal() }, "取消"), save],
    });
    setTimeout(() => oldPw.focus(), 30);
  }

  function resizeAvatarFile(file) {
    return new Promise((resolve, reject) => {
      if (!file) { reject(new Error("未选择图片")); return; }
      if (!/^image\//.test(file.type || "")) { reject(new Error("请选择 PNG / JPEG / WebP 图片")); return; }
      if (file.size > 8 * 1024 * 1024) { reject(new Error("图片不能超过 8 MB")); return; }
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("读取图片失败"));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error("无法解析图片"));
        img.onload = () => {
          try {
            const size = 192;
            const scale = Math.max(size / img.width, size / img.height);
            const w = Math.max(1, Math.round(img.width * scale));
            const h = Math.max(1, Math.round(img.height * scale));
            const canvas = document.createElement("canvas");
            canvas.width = size; canvas.height = size;
            const ctx = canvas.getContext("2d");
            ctx.drawImage(img, Math.round((size - w) / 2), Math.round((size - h) / 2), w, h);
            let url = canvas.toDataURL("image/webp", 0.82);
            if (!url.startsWith("data:image/webp")) url = canvas.toDataURL("image/jpeg", 0.82);
            resolve(url);
          } catch (e) { reject(new Error("处理图片失败")); }
        };
        img.src = String(reader.result || "");
      };
      reader.readAsDataURL(file);
    });
  }
  function openUserCenterModal() {
    const current = state.admin || {};
    let pendingAvatar = current.avatar || "";
    const preview = el("span", { class: "avatar avatar-preview", id: "uc-avatar-preview" });
    fillAvatar(preview, current.username, pendingAvatar);
    const updatePreview = (name) => fillAvatar(preview, name, pendingAvatar);
    const fileInput = document.createElement("input");
    fileInput.type = "file";
    fileInput.accept = "image/png,image/jpeg,image/webp";
    fileInput.hidden = true;
    const usernameInput = el("input", { class: "input", type: "text", maxlength: "32", value: current.username || "", placeholder: "请输入用户名" });
    usernameInput.addEventListener("input", () => updatePreview(usernameInput.value));
    const pick = el("button", { class: "btn sm tonal", type: "button", onclick: () => fileInput.click() }, "更换头像");
    fileInput.addEventListener("change", async () => {
      const file = fileInput.files && fileInput.files[0];
      fileInput.value = "";
      if (!file) return;
      try {
        pendingAvatar = await resizeAvatarFile(file);
        updatePreview(usernameInput.value);
      } catch (e) { toast("头像处理失败", e.message, "danger"); }
    });
    const remove = el("button", { class: "btn sm ghost", type: "button", onclick: () => { pendingAvatar = ""; updatePreview(usernameInput.value); } }, "移除头像");
    const save = el("button", { class: "btn primary", type: "button" }, "保存");
    save.addEventListener("click", async () => {
      const username = String(usernameInput.value || "").trim();
      if (!username) { toast("用户名不能为空", "", "warning"); return; }
      save.disabled = true;
      try {
        const res = await api("/api/auth/profile", { method: "PUT", body: { username, avatar: pendingAvatar } });
        state.admin = Object.assign({}, state.admin, res.admin || { username, avatar: pendingAvatar });
        renderAdminIdentity();
        closeModal();
        toast("用户中心已更新", "", "success", 2200);
      } catch (e) { toast("保存失败", e.message, "danger"); save.disabled = false; }
    });
    openModal({
      title: "用户中心", width: "narrow",
      body: el("div", {},
        el("div", { class: "uc-profile-row" },
          preview,
          el("div", { class: "uc-profile-actions" },
            el("div", { class: "uc-profile-buttons" }, pick, remove, fileInput)
          )
        ),
        el("label", { class: "field" }, el("span", {}, "用户名"), usernameInput)
      ),
      footer: [el("button", { class: "btn ghost", onclick: () => closeModal() }, "取消"), save],
    });
    setTimeout(() => usernameInput.focus(), 30);
  }

  // ------------------------------------------------------------ refresh state
  async function refreshState() {
    try {
      const unlockRevAtLoad = state.unlockRevision;
      const data = await api("/api/state");
      applyState(data, { unlockRevision: unlockRevAtLoad });
      renderAll();
      toast("已刷新", "设备状态已重新同步", "success", 1600);
    } catch (e) { toast("刷新失败", e.message, "danger"); }
  }

  // ------------------------------------------------------------ global render
  function renderAll() {
    if (state.settings) $("#brand-school").textContent = state.settings.schoolName || "教室一体机管理系统";
    updateBadges();
    updateDesktopNotifyButton();
    renderUnlockSnackbar();
    if (state.view === "monitor") { renderMonitor(); renderSidebar(); }
    if (state.view === "schedules") renderSchedules();
    if (state.view === "blocklist") renderBlocklist();
    if (state.view === "messages") renderMessages();
    if (state.view === "events") renderEvents();
  }

  // ------------------------------------------------------------ welcome guide
  // The first-run guide ports PixelMusic's Compose SetupScreen visual language:
  // the welcome page (title, beta pill, welcome_art vector, animated sine waves),
  // horizontally paged content and the morphing/rotating extended FAB bottom bar.
  // Guide pages adapt that layout to iLock-specific first steps for teachers.
  const WELCOME_DONE_KEY = "ilock.welcomeDone";
  const welcome = {
    open: false, page: 0, pages: [], root: null, track: null,
    stepEl: null, fab: null, fabIcon: null, returnFocus: null,
  };

  function welcomeSeen() {
    try { return localStorage.getItem(WELCOME_DONE_KEY) === "1"; } catch (e) { return true; }
  }
  function markWelcomeSeen() {
    try { localStorage.setItem(WELCOME_DONE_KEY, "1"); } catch (e) {}
  }
  function welcomeNode(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value === null || value === undefined || value === false) continue;
      if (key === "class") node.className = value;
      else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2).toLowerCase(), value);
      else if (value === true) node.setAttribute(key, "");
      else node.setAttribute(key, String(value));
    }
    for (const child of children.flat(Infinity)) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }
  function welcomeIcon(glyph, size = 24) {
    return welcomeNode("span", {
      class: "mi mi-" + glyph, style: "font-size:" + size + "px", "aria-hidden": "true",
    });
  }
  // Matches SineWaveLine(strokeWidth, amplitude=4dp, waves=7.6, animate=true):
  // one full phase cycle every 2 s. The SVG is wider than the viewport by one
  // wavelength so translating it by exactly one period loops seamlessly.
  function welcomeSineWave(colorVar, strokeWidth, alpha) {
    const W = 600, H = 32, amplitude = 4, waves = 7.6, period = W / waves;
    const x0 = -period, x1 = W + period, samples = 320;
    const points = [];
    for (let i = 0; i <= samples; i += 1) {
      const x = x0 + ((x1 - x0) * i) / samples;
      const y = H / 2 + amplitude * Math.sin((x / W) * Math.PI * 2 * waves);
      points.push(x.toFixed(2) + " " + y.toFixed(2));
    }
    const reduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const anim = reduced ? "" :
      '<animateTransform attributeName="transform" type="translate" from="0 0" to="' +
      (-period).toFixed(3) + ' 0" dur="2s" repeatCount="indefinite"/>';
    return '<svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none" aria-hidden="true" focusable="false">' +
      "<g>" + anim +
      '<path d="M ' + points.join(" L ") + '" fill="none" stroke="var(' + colorVar + ')" stroke-opacity="' + alpha +
      '" stroke-width="' + strokeWidth + '" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>' +
      "</g></svg>";
  }
  function welcomeArtNode() {
    const art = welcomeNode("div", { class: "welcome-artbox", "aria-hidden": "true" });
    art.innerHTML = window.ILOCK_WELCOME_ART || "";
    const surfaceWave = welcomeNode("div", { class: "welcome-wave welcome-wave--surface" });
    surfaceWave.innerHTML = welcomeSineWave("--md-sys-color-surface", 16, 0.95);
    const floor = welcomeNode("div", { class: "welcome-art-floor" });
    const primaryWave = welcomeNode("div", { class: "welcome-wave welcome-wave--primary" });
    primaryWave.innerHTML = welcomeSineWave("--md-sys-color-primary", 4, 0.95);
    art.append(surfaceWave, floor, primaryWave);
    return art;
  }
  function welcomeCollage(glyphs) {
    const configs = [
      { size: 160, align: "center", tone: "secondary", rot: -15 },
      { size: 82, align: "top-start", tone: "on-80", rot: 15 },
      { size: 82, align: "bottom-end", tone: "primary", rot: 5 },
      { size: 102, align: "top-end", tone: "on-50", rot: -20 },
      { size: 72, align: "bottom-start", tone: "tertiary", rot: 10 },
    ];
    const box = welcomeNode("div", { class: "welcome-collage", "aria-hidden": "true" });
    configs.forEach((config, index) => {
      box.append(welcomeNode("div", {
        class: "welcome-collage-tile tone-" + config.tone,
        "data-align": config.align,
        style: "--size:" + config.size + "px;--rot:" + config.rot + "deg",
      }, welcomeIcon(glyphs[index] || "check", Math.round(config.size * 0.38))));
    });
    return box;
  }
  function welcomeSteps(steps, { icons = false } = {}) {
    const box = welcomeNode("div", { class: "welcome-steps" + (icons ? " welcome-steps--icons" : "") });
    steps.forEach((step, index) => {
      const marker = step.icon
        ? welcomeNode("div", { class: "welcome-step-icon" }, welcomeIcon(step.icon, 24))
        : welcomeNode("div", { class: "welcome-step-num" }, String(index + 1));
      box.append(welcomeNode("div", { class: "welcome-step-card" }, marker,
        welcomeNode("div", { class: "welcome-step-copy" },
          welcomeNode("b", {}, step.title),
          step.detail ? welcomeNode("span", {}, step.detail) : null)));
    });
    return box;
  }
  function welcomeCta(label, glyph, onclick) {
    const leading = glyph ? welcomeIcon(glyph, 18) : null;
    if (leading) leading.setAttribute("slot", "icon");
    const button = welcomeNode("md-filled-button", { class: "welcome-cta", type: "button" },
      leading, label);
    button.addEventListener("click", onclick);
    return button;
  }
  async function welcomeDownloadInstaller() {
    let enrollment = state.enrollment;
    if (!enrollment || !enrollment.installerAvailable) {
      try {
        enrollment = await api("/api/enrollment");
        state.enrollment = enrollment;
      } catch (e) {
        toast("获取安装信息失败", e.message || "请稍后重试", "danger");
        return;
      }
    }
    if (!enrollment || !enrollment.installerAvailable) {
      toast("服务器尚未提供安装程序", "", "warning");
      return;
    }
    const link = document.createElement("a");
    link.href = "/download/setup?download=1";
    link.download = enrollment.installerName || "iLockSetup.exe";
    document.body.append(link);
    link.click();
    link.remove();
  }
  function welcomeIntroPage() {
    const head = welcomeNode("div", { class: "welcome-intro-head" },
      welcomeNode("div", { class: "welcome-title" },
        welcomeNode("span", { class: "welcome-title-prefix" }, "欢迎使用"),
        welcomeNode("strong", { class: "welcome-title-name" }, "iLock")),
      welcomeNode("div", { class: "welcome-beta" },
        welcomeNode("span", { class: "welcome-beta-symbol" }, "β"),
        welcomeNode("span", { class: "welcome-beta-label" }, "教学版")));
    return welcomeNode("div", { class: "welcome-page welcome-page--welcome" }, head, welcomeArtNode(),
      welcomeNode("p", { class: "welcome-intro" }, "跟着做完这几步，就能开始管理学生机了。"));
  }
  // Mirrors PixelMusic's "Do you have a backup?" setup page for teachers who
  // are moving from another computer. Importing jumps straight to the finish
  // page, since the backup already contains their accounts, devices and plans.
  function welcomeImportPage() {
    const fileInput = document.createElement("input");
    fileInput.type = "file";
    fileInput.accept = ".json,application/json";
    fileInput.hidden = true;
    fileInput.addEventListener("change", () => {
      const file = fileInput.files && fileInput.files[0];
      fileInput.value = "";
      if (file) {
        importAdminConfigFile(file, {
          onImported: () => { if (welcome.open) setWelcomePage(welcome.pages.length - 1); },
        });
      }
    });
    const cta = welcomeCta("选择文件并导入", "content_copy", () => fileInput.click());
    const skip = welcomeNode("button", {
      class: "welcome-skip", type: "button",
      onclick: () => setWelcomePage(welcome.page + 1),
    }, "没有旧数据，从零开始");
    return welcomeNode("div", { class: "welcome-page welcome-page--guide welcome-page--restore" },
      welcomeNode("div", { class: "welcome-guide welcome-guide--restore" },
        welcomeNode("div", { class: "welcome-guide-head" },
          welcomeNode("h2", { class: "welcome-guide-title" }, "导入用户数据"),
          welcomeNode("p", { class: "welcome-guide-desc" },
            "换电脑了？导入旧电脑导出的文件，", welcomeNode("br"),
            "账号、学生机及 IP、计划、消息、通知和设置都会恢复。")),
        welcomeNode("div", { class: "welcome-guide-body welcome-restore-body" },
          welcomeCollage(["content_copy", "desktop_windows", "calendar_month", "chat_bubble", "notifications"])),
        welcomeNode("div", { class: "welcome-guide-foot welcome-restore-foot" },
          cta, skip, fileInput)));
  }
  function welcomeGuidePage({ title, desc, steps, icons = false, cta = null }) {
    return welcomeNode("div", { class: "welcome-page welcome-page--guide" },
      welcomeNode("div", { class: "welcome-guide" },
        welcomeNode("div", { class: "welcome-guide-head" },
          welcomeNode("h2", { class: "welcome-guide-title" }, title),
          welcomeNode("p", { class: "welcome-guide-desc" }, desc)),
        welcomeNode("div", { class: "welcome-guide-body" }, welcomeSteps(steps, { icons })),
        cta ? welcomeNode("div", { class: "welcome-guide-foot" }, cta) : null));
  }
  function welcomeFinishPage() {
    return welcomeNode("div", { class: "welcome-page welcome-page--finish" },
      welcomeNode("h2", { class: "welcome-finish-title" }, "全部准备好了！"),
      welcomeCollage(["check", "verified_user", "settings", "notifications", "calendar_month"]),
      welcomeNode("p", { class: "welcome-finish-body" }, "你现在可以开始管理学生机了。"));
  }
  function welcomePages() {
    return [
      welcomeIntroPage(),
      welcomeImportPage(),
      welcomeGuidePage({
        title: "安装学生端",
        desc: "在每台学生电脑上运行一次，装好后会自动连接这台服务器。",
        steps: [
          { title: "点下方「下载安装程序」", detail: "把下载好的 iLockSetup.exe 拷到学生电脑。" },
          { title: "在学生电脑上运行", detail: "出现权限提示时点「是」。" },
          { title: "等它出现在「监控」里", detail: "首次运行会自动发现服务器并加入。" },
        ],
        cta: welcomeCta("下载安装程序", "arrow_forward", welcomeDownloadInstaller),
      }),
      welcomeGuidePage({
        title: "设置解锁密码",
        desc: "学生锁屏后，输入这个密码可以提前解锁。默认是 123456，请换成只有你知道的密码。",
        steps: [
          { title: "点下方「设置解锁密码」", detail: "会弹出一个输入框。" },
          { title: "输入 4~64 位纯数字", detail: "不要用 123456 或学生知道的数字。" },
          { title: "点「保存」", detail: "学生退出程序或卸载程序时，也必须输入这个密码，并且会在「通知」里提醒你。" },
        ],
        cta: welcomeCta("设置解锁密码", "lock", () => openUnlockPasswordModal()),
      }),
      welcomeGuidePage({
        title: "新建锁屏计划",
        desc: "到了计划时间，学生机会自动锁屏，不用你一台台去点。",
        steps: [
          { title: "点下方「新建锁屏计划」", detail: "会打开新建计划的窗口。" },
          { title: "填名称，选星期", detail: "例如名称填「晚自习」，星期选周一到周五。" },
          { title: "填开始和结束时间", detail: "例如 17:00 到 18:20。" },
          { title: "点「创建计划」", detail: "计划会马上生效。" },
        ],
        cta: welcomeCta("新建锁屏计划", "calendar_month", () => scheduleModal()),
      }),
      welcomeGuidePage({
        title: "平时怎么用",
        desc: "记住三个地方就够了。",
        icons: true,
        steps: [
          { icon: "desktop_windows", title: "监控", detail: "点一台学生机，右边会出现实时画面。" },
          { icon: "chat_bubble", title: "消息", detail: "勾选学生机，再点「新建消息」，就能发通知。" },
          { icon: "notifications", title: "通知", detail: "学生申请解锁、退出程序、卸载程序，都会在这里提醒你。" },
        ],
        cta: welcomeCta("去设备监控", "desktop_windows", () => { closeWelcome(true); switchView("monitor"); }),
      }),
      welcomeFinishPage(),
    ];
  }
  function updateWelcomeChrome() {
    const total = welcome.pages.length;
    const last = welcome.page === total - 1;
    const label = welcome.page === 0 ? "开始吧！" : "第 " + welcome.page + " 步，共 " + (total - 1) + " 步";
    if (welcome.stepEl) {
      if (welcome.stepEl.textContent !== label) {
        welcome.stepEl.textContent = label;
        if (typeof welcome.stepEl.animate === "function") {
          welcome.stepEl.animate(
            [{ opacity: 0, transform: "translateY(8px)" }, { opacity: 1, transform: "none" }],
            { duration: 260, easing: "cubic-bezier(.2, 0, 0, 1)" },
          );
        }
      }
      welcome.stepEl.classList.toggle("is-start", welcome.page === 0);
    }
    if (welcome.fab) {
      // Compose SetupBottomBar cycles the FAB corner radii by page % 3 and
      // rotates the whole FAB by page * 360deg while counter-rotating the icon.
      const shapes = ["50px 50px 50px 50px", "26px 26px 26px 26px", "18px 50px 18px 50px"];
      welcome.fab.style.borderRadius = shapes[welcome.page % 3];
      welcome.fab.style.transform = "rotate(" + welcome.page * 360 + "deg)";
      welcome.fab.setAttribute("aria-label", last ? "完成" : "下一步");
      welcome.fab.title = last ? "完成" : "下一步";
    }
    if (welcome.fabIcon) {
      welcome.fabIcon.className = "mi mi-" + (last ? "check" : "arrow_forward");
      welcome.fabIcon.style.transform = "rotate(" + (-welcome.page * 360) + "deg)";
    }
  }
  function setWelcomePage(index, { animate = true } = {}) {
    if (!welcome.open) return;
    const next = Math.max(0, Math.min(welcome.pages.length - 1, index));
    if (animate && next === welcome.page) return;
    welcome.page = next;
    if (welcome.track) {
      if (!animate) welcome.track.classList.add("no-anim");
      welcome.track.style.transform = "translate3d(-" + next * 100 + "%,0,0)";
      if (!animate) requestAnimationFrame(() => { if (welcome.track) welcome.track.classList.remove("no-anim"); });
    }
    updateWelcomeChrome();
  }
  function advanceWelcome() {
    if (!welcome.open) return;
    if (welcome.page >= welcome.pages.length - 1) { closeWelcome(true); return; }
    setWelcomePage(welcome.page + 1);
  }
  function closeWelcome(markSeen = true) {
    if (!welcome.open) return;
    welcome.open = false;
    if (welcome.root) {
      welcome.root.classList.add("hidden");
      welcome.root.innerHTML = "";
      welcome.root.onkeydown = null;
    }
    const app = $("#app");
    if (app) app.removeAttribute("inert");
    document.body.classList.remove("welcome-open");
    if (markSeen) markWelcomeSeen();
    const back = welcome.returnFocus;
    if (back && back.isConnected) { try { back.focus({ preventScroll: true }); } catch (e) {} }
  }
  function openWelcome() {
    const root = $("#welcome-root");
    if (!root) return;
    if (activeDialog) closeModal();
    welcome.returnFocus = document.activeElement;
    welcome.pages = welcomePages();
    welcome.page = 0;
    welcome.root = root;
    welcome.track = welcomeNode("div", { class: "welcome-track" }, ...welcome.pages);
    welcome.stepEl = welcomeNode("div", { class: "welcome-step is-start" }, "开始吧！");
    welcome.fabIcon = welcomeIcon("arrow_forward", 24);
    welcome.fab = welcomeNode("button", {
      class: "welcome-fab", type: "button", "aria-label": "下一步", title: "下一步",
      onclick: advanceWelcome,
    }, welcome.fabIcon);
    const closeButton = welcomeNode("button", {
      class: "welcome-close", type: "button", "aria-label": "关闭使用向导", title: "关闭使用向导",
      onclick: () => closeWelcome(true),
    }, welcomeIcon("close", 22));
    root.innerHTML = "";
    root.append(closeButton,
      welcomeNode("div", { class: "welcome-viewport" }, welcome.track),
      welcomeNode("footer", { class: "welcome-bottom" },
        welcomeNode("div", { class: "welcome-bottom-row" }, welcome.stepEl, welcome.fab)));
    root.onkeydown = (event) => {
      if (event.key === "Escape") { event.preventDefault(); closeWelcome(true); }
      else if (event.key === "ArrowRight") { event.preventDefault(); advanceWelcome(); }
      else if (event.key === "ArrowLeft") { event.preventDefault(); setWelcomePage(welcome.page - 1); }
    };
    root.classList.remove("hidden");
    const app = $("#app");
    if (app) app.setAttribute("inert", "");
    document.body.classList.add("welcome-open");
    welcome.open = true;
    welcome.track.classList.add("no-anim");
    updateWelcomeChrome();
    requestAnimationFrame(() => {
      if (welcome.track) welcome.track.classList.remove("no-anim");
      try { root.focus({ preventScroll: true }); } catch (e) {}
    });
  }
  function maybeOpenWelcomeOnFirstRun() {
    if (!state.token || !state.admin || !state.settings) return;
    if (welcomeSeen() || welcome.open) return;
    setTimeout(() => {
      if (!state.token || !state.admin || !state.settings || welcomeSeen() || welcome.open) return;
      if (activeDialog) return;
      openWelcome();
    }, 350);
  }

  // ------------------------------------------------------------ boot & listeners
  function bindGlobal() {
    $("#login-form").addEventListener("submit", submitLogin);
    $("#login-form").addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      if (e.target && e.target.closest && e.target.closest("md-filled-button, md-outlined-button, button")) return;
      e.preventDefault();
      submitLogin(e);
    });
    $$("#tabs .tab").forEach((b) => b.addEventListener("click", () => switchView(b.dataset.view)));
    $("#btn-bell").addEventListener("click", () => { closeProfileMenu(); switchView("events"); });
    $("#btn-desktop-notify").addEventListener("click", toggleDesktopNotify);
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) return;
      updateDesktopNotifyButton();
      refreshUnlockRequests();
    });
    window.addEventListener("focus", () => {
      updateDesktopNotifyButton();
      if (!document.hidden) refreshUnlockRequests();
    });
    $("#btn-deploy").addEventListener("click", async () => {
      try { const res = await api("/api/enrollment"); state.enrollment = res; } catch (e) { toast("获取安装信息失败", e.message, "danger"); return; }
      openEnrollmentModal();
    });
    $("#btn-settings").addEventListener("click", () => openSettingsModal());
    $("#btn-theme").addEventListener("click", () => applyTheme(resolvedTheme() === "dark" ? "light" : "dark"));
    $("#btn-profile").addEventListener("click", (e) => {
      e.stopPropagation();
      const menu = $("#profile-menu");
      menu.open = !menu.open;
      $("#btn-profile").setAttribute("aria-expanded", String(menu.open));
    });
    $("#profile-menu").addEventListener("closed", () => $("#btn-profile").setAttribute("aria-expanded", "false"));
    $("#menu-user-center").addEventListener("click", () => { closeProfileMenu(); openUserCenterModal(); });
    $("#menu-welcome").addEventListener("click", () => { closeProfileMenu(); openWelcome(); });
    $("#menu-change-password").addEventListener("click", () => { closeProfileMenu(); openPasswordModal(); });
    $("#menu-logout").addEventListener("click", () => { closeProfileMenu(); doLogout(); });
    window.addEventListener("beforeunload", () => {
      if (state.ws && state.ws.readyState === WebSocket.OPEN) {
        try { sendScreenMessage("screen:unsubscribe", Array.from(state.screenSubs)); } catch (err) {}
      }
    });
    // periodic: refresh lock display text in sidebar/bulkbar/stat row
    setInterval(() => {
      if (!state.token) return;
      if (state.view === "monitor") {
        renderStatRow();
        if (state.selectedId) renderSidebarIfIdle();
      }
    }, 15000);
  }
  // Light periodic sidebar text refresh only when the user isn't interacting with inputs
  let sidebarRefreshAt = 0;
  function renderSidebarIfIdle() {
    const active = document.activeElement;
    if (active && ["INPUT", "TEXTAREA", "SELECT", "MD-OUTLINED-TEXT-FIELD", "MD-OUTLINED-SELECT", "MD-SWITCH", "MD-SLIDER"].includes(active.tagName)) return;
    if (Date.now() - sidebarRefreshAt < 14000) return;
    sidebarRefreshAt = Date.now();
    renderSidebar();
  }

  applyTheme(storedTheme());
  try {
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
      if (storedTheme() === "auto") updateThemeButton();
    });
  } catch (e) {}
  bindGlobal();
  bootstrap();
})();
