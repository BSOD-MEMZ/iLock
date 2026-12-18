"use strict";
/** Renderer logic for the lock / idle screen. */
(() => {
  const api = window.ILock;
  const $ = (s) => document.querySelector(s);
  const iconHtml = (name, size = 24) => `<span class="mi mi-${name}" style="font-size:${size}px" aria-hidden="true"></span>`;
  const presets = window.ILOCK_PRESETS;
  const scheduleLib = window.ILockSchedule;
  const A = window.ILockAppearance;
  const monet = window.ILockMonet;

  // Exact LineageOS 22.2 core/res/res/drawable/ic_wifi_signal_<level>.xml paths.
  // The status bar uses the AOSP filled-sector Wi-Fi fan with a level-specific
  // inner sector; the Ethernet icon is stat_sys_ethernet_fully (validated).
  const WIFI_ICON_PATHS = {
    1: '<path d="M12,2.01c-4.75,0-9.03,2.08-12,5.39L12,22L24,7.4C21.03,4.09,16.75,2.01,12,2.01z M12,18.86L2.7,7.54 C5.27,5.28,8.58,4.01,12,4.01s6.73,1.27,9.3,3.53L12,18.86z"/><path d="M16.42,16.63L12,22l-4.42-5.37c0.15-0.74,0.48-1.43,0.95-1.99C9.35,13.64,10.6,13,12,13s2.65,0.64,3.47,1.64 C15.94,15.2,16.27,15.89,16.42,16.63z"/>',
    2: '<path d="M12,2C7.25,2,2.97,4.08,0,7.39L12,22L24,7.39C21.03,4.08,16.75,2,12,2z M12,18.85L2.7,7.53C5.27,5.27,8.58,4,12,4 s6.73,1.27,9.3,3.53L12,18.85z"/><path d="M18.61,13.95L12,22l-6.61-8.05c0.33-0.61,0.74-1.17,1.22-1.66c1.36-1.42,3.27-2.3,5.39-2.3s4.03,0.88,5.39,2.3 C17.87,12.78,18.28,13.34,18.61,13.95z"/>',
    3: '<path d="M12,2C7.25,2,2.97,4.08,0,7.39L12,22L24,7.39C21.03,4.08,16.75,2,12,2z M12,18.85L2.7,7.53C5.27,5.27,8.58,4,12,4 s6.73,1.27,9.3,3.53L12,18.85z"/><path d="M20.7,11.41L12,22L3.3,11.41c0.38-0.52,0.8-0.99,1.26-1.43C6.49,8.13,9.1,6.99,12,6.99s5.51,1.13,7.44,2.99 C19.9,10.41,20.33,10.89,20.7,11.41z"/>',
    4: '<path d="M24,7.39L12,22L0,7.39C2.97,4.08,7.25,2,12,2S21.03,4.08,24,7.39z"/>',
  };

  const el = {
    root: $("#lock-root"),
    wallpaper: $("#wallpaper"),
    wallpaperDim: $("#wallpaper-dim"),
    statusNetwork: $("#status-network"),
    netWifi: $("#net-wifi"),
    netEthernet: $("#net-ethernet"),
    netText: $("#net-text"),
    clockTime: $("#clock-time"),
    clockDate: $("#clock-date"),
    lockNotice: $("#lock-notice"),
    widgetNotice: $("#widget-notice"),
    widgetClock: $("#widget-clock"),
    clockTimeWrap: $("#clock-time"),
    lockReason: $("#widget-lock-info"),
    cards: $("#cards"),
    widgetNext: $("#widget-next"),
    nextBody: $("#next-body"),
    widgetMessages: $("#widget-messages"),
    messagesBody: $("#messages-body"),
    widgetNotifications: $("#widget-notifications"),
    toastsBody: $("#toasts-body"),
    unlockForm: $("#unlock-form"),
    unlockBackdrop: $("#unlock-backdrop"),
    unlockInput: $("#unlock-input"),
    unlockSubmit: $("#unlock-submit"),
    unlockSubmitIcon: $("#unlock-submit-icon"),
    unlockSubmitLoader: $("#unlock-submit-loader"),
    unlockDelete: $("#unlock-delete"),
    unlockCancel: $("#unlock-cancel"),
    unlockMsg: $("#unlock-msg"),
    pinDots: $("#pin-dots"),
    bouncerContent: $("#bouncer-content"),
    btnRequestUnlock: $("#btn-request-unlock"),
    requestUnlockLabel: $("#request-unlock-label"),
    footHint: $("#foot-hint"),
    btnShowUnlock: $("#btn-show-unlock"),
    btnShowUnlockLabel: $("#btn-show-unlock-label"),
    btnOpenSettings: $("#btn-open-settings"),
    toastStack: $("#toast-stack"),
    powerOverlay: $("#power-overlay"),
    powerTitle: $("#power-title"),
    idleBar: $("#idle-bar"),
    idleText: $("#idle-text"),
    idleSettings: $("#idle-settings"),
    widgetNextIcon: $("#next-icon"),
    pinKeys: Array.from(document.querySelectorAll(".pin-key[data-digit]")),
  };

  const state = {
    lock: { locked: false, source: "none", nextChangeAt: null, nextLocked: null, override: null, overrideUntil: null, scheduleEnd: null, scheduleName: null, licenseNotice: "", schoolName: "iLock 课堂", scheduleActive: false },
    prefs: presets.normalizePrefs({}),
    connected: false,
    connState: "unconfigured",
    serverUrl: "",
    connError: null,
    messages: [],
    toasts: [],
    unlock: { enabled: false, durationMinutes: 15 },
    activeTab: "unlock",
    tickTimer: null,
    idleMouseInside: false,
    theme: null,
    themeKey: "",
    themeSeq: 0,
    pinValue: "",
    pinFilled: 0,
    pinShapes: [],
    pinShapeCursor: 0,
    requestPending: false,
    requestTimer: null,
  };

  // ------------------------------------------------------------ appearance
  function applyPrefs(prefs) {
    state.prefs = presets.normalizePrefs(prefs);
    const p = state.prefs;
    const wpEl = el.wallpaper;
    const wp = p.wallpaper;
    let background = "";
    let imageUrl = "";
    if (wp.startsWith("preset:")) {
      const def = presets.findWallpaper(wp.slice(7));
      background = def.css;
    } else if (wp.startsWith("custom:")) {
      const url = wp.slice(7);
      if (/^(https?:|file:|data:image\/)/i.test(url)) imageUrl = url;
    }
    wpEl.style.background = imageUrl ? "transparent" : background;
    wpEl.innerHTML = imageUrl ? `<img src="${imageUrl.replace(/"/g, "&quot;")}" alt="">` : "";
    wpEl.style.filter = p.wallpaperBlur > 0 ? `blur(${p.wallpaperBlur}px) saturate(1.05)` : "none";
    wpEl.style.transform = p.wallpaperBlur > 0 ? "scale(1.06)" : "none";
    el.wallpaperDim.style.opacity = String(p.wallpaperDim);
    const accent = presets.findAccent(p.accent).color;
    document.documentElement.style.setProperty("--accent", accent);
    // theme: auto decides from wallpaper lightness; dark/light force it
    let light;
    if (p.theme === "dark") light = false;
    else if (p.theme === "light") light = true;
    else if (wp.startsWith("preset:")) light = Boolean(presets.findWallpaper(wp.slice(7)).light);
    else light = false;
    document.body.classList.toggle("light", light);
    // Numeric value consumed by the Lineage surface alpha (see lock.css).
    document.documentElement.style.setProperty("--glass", p.glass.toFixed(2));
    document.documentElement.style.setProperty("--notif-blur", `${Math.round(8 + p.glass * 56)}px`);
    refreshTheme(p, light);
    // widgets
    el.widgetClock.classList.toggle("hidden", !p.widgets.date && !p.widgets.clock && !p.widgets.lockInfo);
    el.clockDate.classList.toggle("hidden", !p.widgets.date);
    el.clockTime.classList.toggle("hidden", !p.widgets.clock);
    el.lockReason.classList.toggle("hidden", !p.widgets.lockInfo);
    el.widgetNotice.classList.toggle("hidden", !p.widgets.notice || !state.lock.licenseNotice);
    el.widgetNext.classList.toggle("hidden", !p.widgets.nextChange);
    updateNotificationVisibility();
    el.root.classList.toggle("idle", !state.lock.locked);
    updateClock();
    renderLockInfo();
  }

  // ------------------------------------------------------------ Monet theme
  function applyThemeToDocument(theme, p, light) {
    if (!theme || !monet) return;
    const scheme = theme.scheme;
    const colors = scheme.colors;
    for (const [name, value] of Object.entries(monet.schemeCssVariables(scheme))) {
      document.body.style.setProperty(name, value);
    }
    document.documentElement.style.setProperty("--accent", colors.primary);
    const surface = colors.surfaceContainerHigh;
    document.body.style.setProperty("--notif-rgb", monet.rgbTriplet(surface));
    const alpha = light
      ? Math.max(0.54, Math.min(0.96, 0.62 + Number(p.glass) * 0.36))
      : Math.max(0.45, Math.min(0.97, 0.55 + Number(p.glass) * 0.45));
    document.body.style.setProperty("--notif-surface", monet.rgba(surface, alpha));
  }
  function lockThemeKey(p, light) {
    return `${p.wallpaper}|${p.wallpaperRev || 0}|${p.accent}|${light ? "light" : "dark"}`;
  }
  async function refreshTheme(p, light) {
    if (!A || !window.ILockMonet) return;
    const key = lockThemeKey(p, light);
    if (state.theme && state.themeKey === key) {
      applyThemeToDocument(state.theme, p, light);
      return;
    }
    const seq = ++state.themeSeq;
    try {
      const theme = await A.resolveTheme(p, presets);
      if (seq !== state.themeSeq) return;
      state.theme = theme;
      state.themeKey = key;
      applyThemeToDocument(theme, p, light);
    } catch (e) { /* keep the static baseline tokens */ }
  }

  // ------------------------------------------------------------ clock
  function fmtDate(d) {
    const week = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];
    return `${d.getMonth() + 1}月${d.getDate()}日 ${week[d.getDay()]}`;
  }
  function updateClock() {
    const now = new Date();
    const p = state.prefs;
    const hour24 = now.getHours();
    const hour = p.clock24 ? String(hour24).padStart(2, "0") : String(hour24 % 12 || 12);
    const minute = String(now.getMinutes()).padStart(2, "0");
    const second = String(now.getSeconds()).padStart(2, "0");

    el.clockTime.textContent = "";
    const hourLine = document.createElement("div");
    hourLine.className = "clock-line clock-line-hour";
    const hourEl = document.createElement("span");
    hourEl.className = "clock-hour";
    hourEl.textContent = hour;
    hourLine.append(hourEl);
    if (!p.clock24) {
      const period = document.createElement("span");
      period.className = "clock-period";
      period.textContent = hour24 < 12 ? "AM" : "PM";
      hourLine.append(period);
    }
    const minuteLine = document.createElement("div");
    minuteLine.className = "clock-line clock-line-minute";
    const minuteEl = document.createElement("span");
    minuteEl.className = "clock-minute";
    minuteEl.textContent = minute;
    minuteLine.append(minuteEl);
    if (p.showSeconds) {
      const secEl = document.createElement("span");
      secEl.className = "clock-seconds";
      secEl.textContent = `:${second}`;
      minuteLine.append(secEl);
    }
    el.clockTime.append(hourLine, minuteLine);
    el.clockTime.setAttribute("aria-label", `当前时间 ${hour}:${minute}${p.showSeconds ? ":" + second : ""}${!p.clock24 ? (hour24 < 12 ? " AM" : " PM") : ""}`);
    el.clockDate.textContent = fmtDate(now);
  }

  // ------------------------------------------------------------ lock info
  function applyLockState(lock) {
    state.lock = Object.assign({}, state.lock, lock || {});
    // A new lock session starts with a clean unlock form (never carry over a
    // "解锁成功" message into the next lock).
    if (!state.lock.locked) {
      el.unlockMsg.textContent = "";
      el.unlockMsg.classList.remove("ok");
    }
    document.body.classList.toggle("locked-mode", Boolean(state.lock.locked));
    if (state.lock.licenseNotice) { el.lockNotice.textContent = state.lock.licenseNotice; el.widgetNotice.classList.remove("hidden"); }
    else el.widgetNotice.classList.add("hidden");
    renderLockInfo();
    updateUnlockUI();
    if (state.lock.locked) {
      el.root.classList.remove("idle");
      el.idleBar.classList.add("hidden");
      api.window.setCursorEvents(true);
    } else {
      lockLayoutIdle();
    }
    applyPrefs(state.prefs);
  }

  function fmtFull(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (isNaN(d)) return "";
    return `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }
  function fmtRelativeFuture(iso) {
    if (!iso) return "";
    const ms = new Date(iso).getTime() - Date.now();
    if (ms <= 0) return "即将";
    const total = Math.floor(ms / 1000);
    if (total < 60) return `${total} 秒后`;
    const m = Math.floor(total / 60);
    if (m < 60) return `${m} 分钟后`;
    const h = Math.floor(m / 60), rm = m % 60;
    if (h < 24) return rm ? `${h} 小时 ${rm} 分钟后` : `${h} 小时后`;
    const d = Math.floor(h / 24);
    return `${d} 天 ${h % 24} 小时后`;
  }
  function fmtRemaining(iso) {
    if (!iso) return "";
    let sec = Math.floor((new Date(iso).getTime() - Date.now()) / 1000);
    if (sec <= 0) return "即将";
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    if (h) return `${h} 小时 ${m} 分钟`;
    if (m) return `${m} 分 ${String(s).padStart(2, "0")} 秒`;
    return `${s} 秒`;
  }

  function renderLockInfo() {
    const L = state.lock;
    // lock info line under the hero
    let reason = "";
    if (L.locked) {
      if (L.source === "schedule") reason = `计划锁定${L.scheduleName ? " · " + L.scheduleName : ""}${L.scheduleEnd ? " · 剩余 " + fmtRemaining(L.scheduleEnd) : ""}`;
      else if (L.source === "manual") reason = "老师已锁定屏幕";
      else if (L.source === "test") reason = "测试锁定模式";
      else reason = "屏幕已锁定";
    }
    el.lockReason.textContent = reason;

    // next card
    const parts = [];
    el.widgetNextIcon.innerHTML = iconHtml(L.locked ? "lock" : "schedule", 16);
    const body = el.nextBody;
    body.innerHTML = "";
    if (L.locked) {
      const head = document.createElement("div");
      head.className = "next-status locked";
      head.innerHTML = '<span class="dot"></span>';
      const txt = document.createElement("span");
      if (L.source === "schedule") {
        txt.textContent = L.scheduleName ? `「${L.scheduleName}」进行中` : "计划锁定中";
      } else if (L.source === "manual") txt.textContent = "老师已锁定屏幕";
      else txt.textContent = "屏幕已锁定";
      head.append(txt);
      body.append(head);
      if (L.scheduleEnd) body.append(line("本次计划结束", `${fmtFull(L.scheduleEnd)}（${fmtRemaining(L.scheduleEnd)}）`));
      if (L.override === "unlock" && L.overrideUntil) body.append(line("自由使用至", `${fmtFull(L.overrideUntil)}（${fmtRelativeFuture(L.overrideUntil)}）`));
      if (L.override === "lock" && L.overrideUntil) body.append(line("手动锁定至", fmtFull(L.overrideUntil)));
    } else {
      const head = document.createElement("div");
      head.className = "next-status";
      head.innerHTML = '<span class="dot"></span>';
      const txt = document.createElement("span");
      txt.textContent = "当前可自由使用";
      head.append(txt);
      body.append(head);
      if (L.override === "unlock" && L.overrideUntil) {
        body.append(line("解锁至", `${fmtFull(L.overrideUntil)}（${fmtRelativeFuture(L.overrideUntil)}）`));
      }
      if (L.nextChangeAt && L.nextLocked) {
        body.append(line("下次锁定", `${fmtFull(L.nextChangeAt)}（${fmtRelativeFuture(L.nextChangeAt)}）`));
        const total = new Date(L.nextChangeAt).getTime() - Date.now();
        if (total > 0) {
          const bar = document.createElement("div");
          bar.className = "next-progress";
          const i = document.createElement("i");
          bar.append(i);
          body.append(bar);
          // progress across the next 60 minutes is a rough visual hint
          const pct = Math.max(2, Math.min(100, 100 - Math.min(3600000, total) / 36000));
          setTimeout(() => { i.style.width = pct + "%"; }, 30);
        }
      } else {
        const note = document.createElement("div");
        note.className = "empty-note";
        note.textContent = "当前没有启用的锁定计划。";
        body.append(note);
      }
    }
  }
  function line(label, value) {
    const div = document.createElement("div");
    div.className = "next-line";
    const l = document.createElement("span"); l.textContent = label; l.className = "next-label";
    const v = document.createElement("b"); v.textContent = value;
    div.append(l, v);
    return div;
  }

  // ------------------------------------------------------------ unlock UI
  // Android 15 / LineageOS 22 bouncer. The PIN indicators are ported from
  // PinShapeHintingView / PinShapeNonHintingView: six 30dp slots start as
  // outlined dots; each digit morphs one of the six AOSP PIN shapes into a
  // filled dot with the same 67ms hold + 283ms path morph timing. The keypad
  // uses NumPadAnimator's circle(radius 1/2) -> squircle(radius 1/4) morph and
  // Material You pressed colours. A hidden native input keeps arbitrary
  // admin passwords (including letters) working from the physical keyboard.
  const SVG_NS = "http://www.w3.org/2000/svg";
  const PIN_SLOT_COUNT = 6;
  const PIN_MAX_LENGTH = 64;
  const PIN_CIRCLE_D =
    "M-0.44 -8.69 C3.98,-8.69 7.56,-5.11 7.56,-0.69 C7.56,3.73 3.98,7.31 -0.44,7.31 " +
    "C-4.86,7.31 -8.44,3.73 -8.44,-0.69 C-8.44,-5.11 -4.86,-8.69 -0.44,-8.69c";
  // Paths 1, 2, 3, 5, 6 of AOSP res/drawable/pin_dot_shape_*_avd.xml (group _R_G_L_1_G).
  const PIN_SHAPES = [
    { tx: 15.441, ty: 15.691, d: "M-0.44 -12.06 C13.5,-14.63 13.5,-14.63 10.9,-0.69 C13.5,13.25 13.5,13.25 -0.44,10.53 C-14.38,13.25 -14.38,13.25 -11.86,-0.69 C-14.38,-14.63 -14.38,-14.63 -0.44,-12.06c" },
    { tx: 15.397, ty: 15.691, d: "M-0.56 -14.03 C3.65,-13.99 14.58,7.64 11.51,10.42 C8.45,13.2 5.92,9.56 -0.46,9.61 C-6.85,9.65 -9.27,12.76 -12.33,10.46 C-15.39,8.15 -4.77,-14.07 -0.56,-14.03c" },
    { tx: 15.441, ty: 15.691, d: "M-10.2 -11.16 C-1.58,-18.94 4.25,-12.72 8.06,-8.64 C11.88,-4.57 17.93,1.89 9.39,9.74 C0.85,17.6 -5.06,11.3 -8.87,7.22 C-12.69,3.14 -18.81,-3.39 -10.2,-11.16c" },
    { tx: 15.397, ty: 15.691, d: "M-0.48 -12.86 C2.96,-12.87 14.59,5.93 11.98,9.12 C9.42,12.26 5.76,11.36 -0.48,11.41 C-6.72,11.45 -10.24,11.91 -12.78,9.16 C-15.4,6.32 -3.91,-12.85 -0.48,-12.86c" },
    { tx: 15.397, ty: 15.691, d: "M-0.46 -13.65 C3.05,-13.65 12.63,-6.57 12.9,-3.63 C12.98,-2.7 12.65,12.85 -0.46,12.85 C-13.57,12.85 -13.77,-2.84 -13.76,-3.63 C-13.72,-6.87 -3.96,-13.65 -0.46,-13.65c" },
  ];
  const PIN_MORPH_EASE = "cubic-bezier(0.3, 0, 0.8, 1)";
  const PIN_POP_EASE = "cubic-bezier(0.2, 0.8, 0.2, 1)";
  const PIN_SHRINK_EASE = "cubic-bezier(0.4, 0, 1, 1)";

  function canUsePassword() {
    return Boolean(state.lock.locked && state.unlock.enabled);
  }
  function refreshFooterUnlockButton() {
    const L = state.lock;
    el.btnShowUnlock.classList.toggle("hidden", !L.locked || state.unlockFormOpen);
    if (!state.requestPending && !el.btnShowUnlock.disabled) {
      el.btnShowUnlockLabel.textContent = state.unlock.enabled ? "输入密码解锁" : "请求解锁";
    }
    el.footHint.textContent = L.locked && !state.unlock.enabled ? "屏幕已锁定 · 可向老师申请解锁" : "";
  }
  function updateUnlockUI() {
    const L = state.lock;
    refreshFooterUnlockButton();
    if (!L.locked) closeUnlockForm();
  }
  state.unlockFormOpen = false;
  state.pinSlots = [];
  state.pinShapes = typeof shufflePinShapes === "function" ? shufflePinShapes() : [];
  state.pinValue = "";

  function shufflePinShapes() {
    const arr = PIN_SHAPES.slice();
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }
  function nextPinShape() {
    if (!state.pinShapes.length) state.pinShapes = shufflePinShapes();
    const shape = state.pinShapes[state.pinShapeCursor % state.pinShapes.length];
    state.pinShapeCursor += 1;
    return shape;
  }
  function createSvgNode(tag) {
    return document.createElementNS(SVG_NS, tag);
  }
  // The AOSP AVD export ends paths with a bare "c"; Android's parser accepts
  // that, SVG's does not, so trim it consistently from source and target.
  function cleanPinPath(d) {
    return String(d).trim().replace(/c$/, "");
  }
  function drawEmptyPinDot(slot) {
    slot.classList.remove("filled");
    slot.classList.add("empty");
    slot.textContent = "";
    const svg = createSvgNode("svg");
    svg.setAttribute("viewBox", "0 0 30 30");
    svg.setAttribute("aria-hidden", "true");
    const circle = createSvgNode("circle");
    circle.setAttribute("cx", "15");
    circle.setAttribute("cy", "15");
    circle.setAttribute("r", "4");
    circle.setAttribute("fill", "none");
    circle.setAttribute("stroke", "currentColor");
    circle.setAttribute("stroke-width", "2");
    svg.append(circle);
    slot.append(svg);
  }
  function createPinSlot() {
    const slot = document.createElement("span");
    slot.className = "pin-dot";
    slot._pinGen = 0;
    drawEmptyPinDot(slot);
    return slot;
  }
  function fillPinSlot(slot, animate) {
    if (!slot) return;
    slot._pinGen = (slot._pinGen || 0) + 1;
    slot.classList.remove("empty");
    slot.classList.add("filled");
    slot.textContent = "";
    const shape = nextPinShape();
    const shapeD = cleanPinPath(shape.d);
    const circleD = cleanPinPath(PIN_CIRCLE_D);
    const svg = createSvgNode("svg");
    svg.setAttribute("viewBox", "0 0 30 30");
    svg.setAttribute("aria-hidden", "true");
    const group = createSvgNode("g");
    group.setAttribute("transform", `translate(${shape.tx} ${shape.ty})`);
    const path = createSvgNode("path");
    path.setAttribute("fill", "currentColor");
    path.setAttribute("d", shapeD);
    group.append(path);
    svg.append(group);
    slot.append(svg);
    if (!animate) {
      path.setAttribute("d", circleD);
      return;
    }
    const from = `path("${shapeD}")`;
    const to = `path("${circleD}")`;
    try {
      path.style.d = from;
      path.animate([
        { d: from, offset: 0, easing: "linear" },
        { d: from, offset: 0.19, easing: PIN_MORPH_EASE },
        { d: to, offset: 1 },
      ], { duration: 350, fill: "forwards" });
      svg.animate([
        { transform: "scale(0.2)", opacity: 0, offset: 0, easing: PIN_POP_EASE },
        { transform: "scale(1)", opacity: 1, offset: 0.19, easing: "linear" },
        { transform: "scale(1)", opacity: 1, offset: 1 },
      ], { duration: 350 });
    } catch (e) {
      path.setAttribute("d", circleD);
    }
  }
  function clearPinSlot(slot, animate) {
    if (!slot) return;
    const gen = (slot._pinGen || 0) + 1;
    slot._pinGen = gen;
    const svg = slot.querySelector("svg");
    const finish = () => {
      if (slot._pinGen !== gen) return;
      if (slot.dataset.overflow === "1") {
        slot.remove();
        return;
      }
      drawEmptyPinDot(slot);
    };
    if (!animate || !svg || typeof svg.animate !== "function") {
      finish();
      return;
    }
    const anim = svg.animate([
      { transform: "scale(1)", opacity: 1, offset: 0, easing: PIN_SHRINK_EASE },
      { transform: "scale(0.43)", opacity: 1, offset: 0.43, easing: "cubic-bezier(0.167, 0.167, 0.833, 0.833)" },
      { transform: "scale(0.43)", opacity: 0, offset: 1 },
    ], { duration: 350, fill: "forwards" });
    anim.onfinish = finish;
    anim.oncancel = finish;
  }
  function updatePinDotsAria(n) {
    if (!el.pinDots) return;
    el.pinDots.setAttribute("aria-label", `已输入 ${n} 位密码`);
    el.pinDots.classList.toggle("overflowing", n > PIN_SLOT_COUNT);
  }
  function scrollPinDotsToEnd() {
    if (!el.pinDots) return;
    requestAnimationFrame(() => { el.pinDots.scrollLeft = el.pinDots.scrollWidth; });
  }
  function renderPinDotsStatic(n) {
    if (!el.pinDots) return;
    el.pinDots.innerHTML = "";
    state.pinSlots = [];
    state.pinShapeCursor = 0;
    const count = Math.max(PIN_SLOT_COUNT, n);
    for (let i = 0; i < count; i++) {
      const slot = createPinSlot();
      if (i >= PIN_SLOT_COUNT) slot.dataset.overflow = "1";
      if (i < n) fillPinSlot(slot, false);
      state.pinSlots.push(slot);
      el.pinDots.append(slot);
    }
    updatePinDotsAria(n);
    scrollPinDotsToEnd();
  }
  function syncPinDots(prevValue, nextValue) {
    const oldLen = prevValue.length;
    const newLen = nextValue.length;
    if (newLen === oldLen) { renderPinDotsStatic(newLen); return; }
    if (newLen === oldLen + 1) {
      const index = oldLen;
      let slot = state.pinSlots[index];
      if (!slot) {
        slot = createPinSlot();
        if (index >= PIN_SLOT_COUNT) slot.dataset.overflow = "1";
        state.pinSlots.push(slot);
        el.pinDots.append(slot);
      }
      fillPinSlot(slot, true);
      updatePinDotsAria(newLen);
      scrollPinDotsToEnd();
      return;
    }
    if (newLen + 1 === oldLen) {
      const index = oldLen - 1;
      const slot = state.pinSlots[index];
      if (slot && index < PIN_SLOT_COUNT) {
        clearPinSlot(slot, true);
      } else if (slot) {
        // Overflow shapes (password > 6 chars) need no empty placeholder.
        state.pinSlots.splice(index, 1);
        slot.remove();
      }
      updatePinDotsAria(newLen);
      scrollPinDotsToEnd();
      return;
    }
    renderPinDotsStatic(newLen);
  }
  function handleUnlockValueChange() {
    let value = String(el.unlockInput.value || "").replace(/[^0-9]/g, "");
    if (value.length > PIN_MAX_LENGTH) value = value.slice(0, PIN_MAX_LENGTH);
    if (value !== el.unlockInput.value) el.unlockInput.value = value;
    const prev = state.pinValue || "";
    state.pinValue = value;
    syncPinDots(prev, value);
    if (value) {
      el.unlockMsg.classList.remove("error");
      if (el.unlockMsg.dataset.requestState !== "sent") el.unlockMsg.textContent = "";
    }
  }
  function focusUnlockInput() {
    try { el.unlockInput.focus({ preventScroll: true }); } catch (e) { try { el.unlockInput.focus(); } catch (err) {} }
  }
  function setUnlockMsg(text, kind) {
    el.unlockMsg.textContent = text || "";
    el.unlockMsg.classList.toggle("ok", kind === "ok");
    el.unlockMsg.classList.toggle("error", kind === "error");
    el.unlockMsg.dataset.requestState = kind === "ok" && text ? "sent" : "";
  }
  function showUnlockMsg(text, ok) { setUnlockMsg(text, ok ? "ok" : "error"); }
  function shakeBouncer() {
    if (!el.bouncerContent) return;
    el.bouncerContent.classList.remove("shake");
    void el.bouncerContent.offsetWidth;
    el.bouncerContent.classList.add("shake");
    setTimeout(() => el.bouncerContent.classList.remove("shake"), 430);
  }
  function resetUnlockPin(shake) {
    el.unlockInput.value = "";
    state.pinValue = "";
    renderPinDotsStatic(0);
    if (shake) shakeBouncer();
    focusUnlockInput();
  }
  function openUnlockForm() {
    if (!canUsePassword()) return;
    state.unlockFormOpen = true;
    el.btnShowUnlock.classList.add("hidden");
    el.unlockForm.classList.remove("hidden");
    el.unlockMsg.textContent = "";
    el.unlockMsg.classList.remove("ok", "error");
    el.unlockMsg.dataset.requestState = "";
    el.unlockInput.value = "";
    state.pinValue = "";
    state.pinShapes = shufflePinShapes();
    state.pinShapeCursor = 0;
    renderPinDotsStatic(0);
    resetRequestUnlockButton();
    setTimeout(focusUnlockInput, 40);
  }
  function closeUnlockForm() {
    state.unlockFormOpen = false;
    if (el.unlockForm) el.unlockForm.classList.add("hidden");
    if (el.unlockInput) el.unlockInput.value = "";
    state.pinValue = "";
    state.requestPending = false;
    clearTimeout(state.requestTimer);
    resetRequestUnlockButton();
    el.btnShowUnlock.disabled = false;
    el.btnShowUnlockLabel.textContent = state.unlock.enabled ? "输入密码解锁" : "请求解锁";
    el.btnShowUnlock.classList.toggle("hidden", !state.lock.locked);
  }
  function resetRequestUnlockButton() {
    if (!el.btnRequestUnlock) return;
    el.btnRequestUnlock.disabled = false;
    el.btnRequestUnlock.classList.remove("sent");
    el.requestUnlockLabel.textContent = "请求解锁";
  }
  function addPinDigit(digit) {
    const current = String(el.unlockInput.value || "");
    if (current.length >= PIN_MAX_LENGTH) return;
    el.unlockInput.value = current + digit;
    handleUnlockValueChange();
    focusUnlockInput();
  }
  function deletePinDigit() {
    const current = String(el.unlockInput.value || "");
    if (!current) return;
    el.unlockInput.value = current.slice(0, -1);
    handleUnlockValueChange();
    focusUnlockInput();
  }
  function setUnlockVerifying(on) {
    el.unlockSubmit.disabled = Boolean(on);
    if (el.unlockSubmitIcon) el.unlockSubmitIcon.classList.toggle("hidden", Boolean(on));
    if (el.unlockSubmitLoader) el.unlockSubmitLoader.classList.toggle("hidden", !on);
  }
  async function submitUnlock() {
    if (!state.unlockFormOpen) return;
    const pw = String(el.unlockInput.value || "");
    if (!pw) { showUnlockMsg("请输入密码", false); shakeBouncer(); focusUnlockInput(); return; }
    setUnlockVerifying(true);
    setUnlockMsg("正在验证…", "info");
    let res;
    try { res = await api.lock.attemptUnlock(pw); }
    catch (e) { res = { ok: false, error: "请求失败" }; }
    setUnlockVerifying(false);
    if (res && res.ok) {
      setUnlockMsg("解锁成功", "ok");
      closeUnlockForm();
      showMiniToast({ app: "iLock", title: "已解锁", body: "老师允许你在指定时间内自由使用这台电脑。" }, "msg");
    } else {
      setUnlockMsg((res && res.error) || "密码不正确", "error");
      resetUnlockPin(true);
    }
  }

  // ------------------------------------------------ request unlock (ECA slot)
  async function sendUnlockRequest() {
    if (state.requestPending) return { ok: false, error: "正在发送申请，请稍候" };
    state.requestPending = true;
    try {
      if (!api.lock || typeof api.lock.requestUnlock !== "function") {
        return { ok: false, error: "当前客户端不支持请求解锁" };
      }
      return await api.lock.requestUnlock();
    } catch (e) {
      return { ok: false, error: "请求发送失败，请稍后再试" };
    } finally {
      state.requestPending = false;
    }
  }
  async function requestUnlockFromBouncer() {
    if (state.requestPending) return;
    el.btnRequestUnlock.disabled = true;
    el.requestUnlockLabel.textContent = "正在请求…";
    setUnlockMsg("", "info");
    const res = await sendUnlockRequest();
    if (res && res.ok) {
      el.btnRequestUnlock.disabled = true;
      el.btnRequestUnlock.classList.add("sent");
      el.requestUnlockLabel.textContent = "已通知老师";
      setUnlockMsg(res.message || "已通知老师，请稍候", "ok");
    } else {
      el.btnRequestUnlock.disabled = false;
      el.requestUnlockLabel.textContent = "请求解锁";
      setUnlockMsg((res && res.error) || "请求发送失败，请稍后再试", "error");
    }
    focusUnlockInput();
  }
  async function requestUnlockFromFooter() {
    if (state.requestPending) return;
    el.btnShowUnlock.disabled = true;
    el.btnShowUnlockLabel.textContent = "正在请求…";
    const res = await sendUnlockRequest();
    if (res && res.ok) {
      el.btnShowUnlockLabel.textContent = "已请求解锁";
      showMiniToast({ app: "iLock", title: "已向老师发送解锁申请", body: res.message || "请稍候，老师可以直接为你解锁。" }, "msg");
      clearTimeout(state.requestTimer);
      state.requestTimer = setTimeout(() => {
        el.btnShowUnlock.disabled = false;
        if (state.lock.locked && !state.unlockFormOpen) {
          el.btnShowUnlockLabel.textContent = state.unlock.enabled ? "输入密码解锁" : "请求解锁";
        }
      }, 15000);
    } else {
      el.btnShowUnlock.disabled = false;
      el.btnShowUnlockLabel.textContent = state.unlock.enabled ? "输入密码解锁" : "请求解锁";
      showMiniToast({ app: "iLock", title: "解锁申请未发送", body: (res && res.error) || "请稍后再试" }, "urgent");
    }
  }

  // ------------------------------------------------------------ notification helpers
  function makeExpandable(item) {
    item.classList.add("expandable");
    item.title = "点击展开 / 收起";
    item.addEventListener("click", () => item.classList.toggle("expanded"));
  }

  // ------------------------------------------------------------ notification visibility
  function updateNotificationVisibility() {
    const p = state.prefs;
    const messages = state.messages.filter((m) => !m.dismissed);
    const hasToasts = state.toasts.length > 0;
    const showMessages = Boolean(p.widgets.messages && messages.length);
    const showToasts = Boolean(p.widgets.notifications && hasToasts);
    el.widgetMessages.classList.toggle("hidden", !showMessages);
    el.widgetNotifications.classList.toggle("hidden", !showToasts);
    // AOSP centres the large clock when there are no notifications and moves it
    // into the left 50% pane as soon as the notification stack is present.
    el.root.classList.toggle("has-notifications", showMessages || showToasts);
  }

  // ------------------------------------------------------------ messages
  function notifCard({ source, time, title, body, level, iconText, iconName, dismiss }) {
    const item = document.createElement("md-elevated-card");
    item.className = "notif-card " + (level || "info");
    const ico = document.createElement("div");
    ico.className = "notif-icon";
    ico.setAttribute("aria-hidden", "true");
    if (iconName) ico.innerHTML = iconHtml(iconName, 18); else ico.textContent = iconText || "";
    const content = document.createElement("div");
    content.className = "notif-content";
    const meta = document.createElement("div");
    meta.className = "notif-meta";
    const src = document.createElement("span");
    src.className = "notif-source";
    src.textContent = source;
    meta.append(src);
    if (level === "important" || level === "urgent") {
      const lv = document.createElement("span");
      lv.className = "notif-lv";
      lv.textContent = level === "urgent" ? "紧急" : "重要";
      meta.append(lv);
    }
    const tm = document.createElement("span");
    tm.className = "notif-time";
    tm.textContent = time || "";
    meta.append(tm);
    const titleEl = document.createElement("div");
    titleEl.className = "notif-title";
    titleEl.textContent = title || "";
    content.append(meta, titleEl);
    if (body) {
      const b = document.createElement("div");
      b.className = "notif-body";
      b.textContent = body;
      content.append(b);
    }
    if (dismiss) {
      const btn = document.createElement("button");
      btn.className = "notif-dismiss";
      btn.title = "知道了";
      btn.setAttribute("aria-label", "知道了");
      btn.innerHTML = iconHtml("close", 18);
      btn.addEventListener("click", (e) => { e.stopPropagation(); dismiss(); });
      item.append(ico, content, btn);
    } else {
      item.append(ico, content);
    }
    makeExpandable(item);
    return item;
  }
  function renderMessages() {
    const box = el.messagesBody;
    box.innerHTML = "";
    const list = state.messages.filter((m) => !m.dismissed);
    const sorted = list.slice().sort((a, b) => (b.receivedAt || 0) - (a.receivedAt || 0));
    for (const m of sorted) {
      box.append(notifCard({
        source: "老师消息",
        time: m.ts ? fmtClock(m.ts) : "",
        title: m.title || "消息",
        body: m.body || "",
        level: m.level || "info",
        iconName: "chat_bubble",
        dismiss: async () => {
          m.dismissed = true;
          try { await api.messages.dismiss(m.id); } catch (err) {}
          renderMessages();
        },
      }));
    }
    updateNotificationVisibility();
  }
  function fmtClock(iso) {
    const d = new Date(iso);
    if (isNaN(d)) return "";
    return d.toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" });
  }

  // ------------------------------------------------------------ toasts
  function renderToasts() {
    const box = el.toastsBody;
    box.innerHTML = "";
    const list = state.toasts.slice(0, 20);
    for (const t of list) {
      box.append(notifCard({
        source: t.app || "系统通知",
        time: t.ts ? fmtClock(new Date(t.ts).toISOString()) : "",
        title: t.title || "",
        body: t.body || "",
        iconText: (t.app || "通知").slice(0, 1),
      }));
    }
    updateNotificationVisibility();
  }

  // ------------------------------------------------------------ transient lock toasts
  function showMiniToast({ app, title, body, time }, kind) {
    if (!state.lock.locked) return;
    const node = document.createElement("div");
    node.className = "mini-toast " + (kind || "");
    const meta = document.createElement("div"); meta.className = "mt-app";
    const a = document.createElement("span"); a.textContent = app || "iLock";
    const tm = document.createElement("span"); tm.textContent = time || "";
    meta.append(a, tm);
    const t = document.createElement("div"); t.className = "mt-title"; t.textContent = title || "";
    const b = document.createElement("div"); b.className = "mt-body"; b.textContent = body || "";
    node.append(meta, t, b);
    el.toastStack.append(node);
    const remove = () => { node.classList.add("leaving"); setTimeout(() => node.remove(), 260); };
    node.addEventListener("click", remove);
    setTimeout(remove, 6500);
    while (el.toastStack.children.length > 3) el.toastStack.firstElementChild.remove();
  }

  // ------------------------------------------------------------ idle mode
  // When unlocked the main process hides this window entirely (the student
  // sees their normal desktop). Settings are reached from the tray icon or
  // the Start-menu shortcut, so there is nothing to draw in idle mode.
  function lockLayoutIdle() {
    el.idleBar.classList.add("hidden");
    el.root.classList.add("idle");
  }

  // ------------------------------------------------------------ input / events
  renderPinDotsStatic(0);
  el.btnShowUnlock.addEventListener("click", () => {
    if (state.unlock.enabled) openUnlockForm();
    else requestUnlockFromFooter();
  });
  el.btnRequestUnlock.addEventListener("click", requestUnlockFromBouncer);
  el.unlockSubmit.addEventListener("click", submitUnlock);
  el.unlockDelete.addEventListener("click", deletePinDigit);
  el.unlockCancel.addEventListener("click", closeUnlockForm);
  el.unlockBackdrop.addEventListener("click", closeUnlockForm);
  for (const key of el.pinKeys) {
    key.addEventListener("click", () => addPinDigit(key.dataset.digit));
  }
  if (el.bouncerContent) {
    el.bouncerContent.addEventListener("click", (e) => {
      if (e.target && e.target.closest && e.target.closest("button")) return;
      focusUnlockInput();
    });
  }
  el.unlockInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); submitUnlock(); }
    if (e.key === "Escape") { e.preventDefault(); closeUnlockForm(); }
  });
  el.unlockInput.addEventListener("input", handleUnlockValueChange);
  el.btnOpenSettings.addEventListener("click", () => api.settings.request());
  el.idleSettings.addEventListener("click", () => api.settings.request());

  let edgeStep = 0;
  let edgeLast = 0;
  let edgeStarted = 0;
  function resetEdgeSequence() { edgeStep = 0; edgeLast = 0; edgeStarted = 0; }
  window.addEventListener("pointerdown", (event) => {
    if (!state.lock.locked || event.button !== 0) return;
    if (!el.unlockForm.classList.contains("hidden")) return;
    const target = event.target;
    if (target && target.closest && target.closest("button, a, input, md-dialog, md-menu, md-outlined-text-field, md-switch, md-slider, label")) return;
    const zone = Math.min(72, Math.min(window.innerWidth, window.innerHeight) * 0.12);
    let corner = "";
    if (event.clientX <= zone && event.clientY <= zone) corner = "tl";
    else if (event.clientX <= zone && event.clientY >= window.innerHeight - zone) corner = "bl";
    if (!corner) return;
    const now = performance.now();
    const want = edgeStep < 2 ? "tl" : "bl";
    if (corner !== want) { resetEdgeSequence(); return; }
    if (!edgeStarted || now - edgeLast > 1700 || now - edgeStarted > 5000) resetEdgeSequence();
    if (!edgeStarted) edgeStarted = now;
    edgeLast = now;
    edgeStep += 1;
    if (edgeStep >= 4) {
      resetEdgeSequence();
      if (api.lock && typeof api.lock.accidentUnlock === "function") {
        try { api.lock.accidentUnlock().catch(() => {}); } catch (e) {}
      }
    }
  }, true);

  window.addEventListener("keydown", (e) => {
    if (!state.lock.locked) return;
    if (e.defaultPrevented) return;
    const target = e.target;
    if (!el.unlockForm.classList.contains("hidden")) {
      if (target === el.unlockInput) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const onButton = target && target.closest && target.closest("button");
      if (onButton && (e.key === "Enter" || e.key === " ")) return;
      if (/^[0-9]$/.test(e.key)) { e.preventDefault(); addPinDigit(e.key); }
      else if (e.key === "Backspace") { e.preventDefault(); deletePinDigit(); }
      else if (e.key === "Enter") { e.preventDefault(); submitUnlock(); }
      else if (e.key === "Escape") { e.preventDefault(); closeUnlockForm(); }
      return;
    }
    if (e.key === "Enter" && state.unlock.enabled) {
      // Enter opens the PIN/password bouncer when password unlock is available.
      // (Avoid hijacking when typing elsewhere.)
      e.preventDefault();
      openUnlockForm();
    }
  });

  // ------------------------------------------------------------ IPC bindings
  api.lock.onState((lock) => applyLockState(lock));
  api.prefs.onUpdated((prefs) => applyPrefs(prefs));
  api.connection.onState((cs) => {
    state.connected = Boolean(cs.connected);
    state.connState = cs.state || "disconnected";
    state.serverUrl = cs.serverUrl || state.serverUrl;
    state.connError = cs.error || null;
    el.btnOpenSettings.title = "打开设置";
    if (!state.lock.locked) lockLayoutIdle();
  });
  api.config.onUpdated((cfg) => {
    state.unlock.enabled = Boolean(cfg.unlockEnabled);
    state.unlock.durationMinutes = cfg.unlockDurationMinutes || 15;
    updateUnlockUI();
  });
  api.messages.onIncoming((msg) => {
    state.messages.push({ id: msg.id, ts: msg.ts, title: msg.title, body: msg.body || "", level: msg.level || "info", receivedAt: Date.now(), read: false });
    state.messages = state.messages.slice(-50);
    renderMessages();
    const time = fmtClock(msg.ts || new Date().toISOString());
    showMiniToast({ app: "老师消息", title: msg.title, body: msg.body || "", time }, msg.level === "urgent" ? "urgent" : "msg");
  });
  api.toasts.onUpdated((list) => {
    const prev = state.toasts;
    state.toasts = Array.isArray(list) ? list : [];
    renderToasts();
    if (prev.length && state.toasts.length) {
      const known = new Set(prev.map((t) => t.id));
      const fresh = state.toasts.filter((t) => !known.has(t.id));
      for (const t of fresh.slice(0, 2)) {
        showMiniToast({ app: t.app || "系统通知", title: t.title, body: t.body || "", time: fmtClock(new Date(t.ts).toISOString()) });
      }
    }
  });
  api.window.onPowerAction(({ action }) => {
    el.powerTitle.textContent = action === "restart" ? "正在重启…" : "正在关机…";
    el.powerOverlay.classList.remove("hidden");
  });

  // click-through handling for idle mode: the window ignores mouse events
  // except when the pointer is over the idle bar. Electron's forward option
  // still delivers mousemove to the page, so we toggle based on hit-testing.
  let lastIgnore = null;
  function setIgnore(ignore) {
    if (lastIgnore === ignore) return;
    lastIgnore = ignore;
    api.window.setCursorEvents(!ignore);
  }
  window.addEventListener("mousemove", (e) => {
    if (state.lock.locked) return;
    const bar = el.idleBar;
    if (bar.classList.contains("hidden")) return;
    const r = bar.getBoundingClientRect();
    const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
    setIgnore(!inside);
  });
  window.addEventListener("mouseleave", () => { if (!state.lock.locked) setIgnore(true); });

  // ------------------------------------------------------------ network status
  function renderNetworkStatus(net) {
    const box = el.statusNetwork;
    if (!box) return;
    const kind = net && net.kind;
    const show = Boolean(net && net.internet && (kind === "wifi" || kind === "ethernet"));
    box.classList.toggle("hidden", !show);
    if (!show) { box.removeAttribute("title"); return; }
    if (kind === "wifi") {
      const level = Math.max(1, Math.min(4, Number(net.signal) || 1));
      if (el.netWifi) {
        el.netWifi.innerHTML = WIFI_ICON_PATHS[level] || WIFI_ICON_PATHS[4];
        el.netWifi.classList.remove("hidden");
      }
      if (el.netEthernet) el.netEthernet.classList.add("hidden");
      const label = `Wi-Fi 信号 ${level}/4`;
      box.title = label;
      if (el.netText) el.netText.textContent = label;
    } else {
      if (el.netWifi) el.netWifi.classList.add("hidden");
      if (el.netEthernet) el.netEthernet.classList.remove("hidden");
      box.title = "以太网已连接";
      if (el.netText) el.netText.textContent = "以太网已连接";
    }
  }
  async function refreshNetworkStatus() {
    try {
      if (!api.network || typeof api.network.status !== "function") return;
      renderNetworkStatus(await api.network.status());
    } catch (e) {}
  }

  // ------------------------------------------------------------ init
  async function init() {
    try {
      const [info, prefs, lock, messages, toasts, unlockStatus] = await Promise.all([
        api.app.info(), api.prefs.get(), api.lock.state(), api.messages.list(), api.toasts.list(), api.lock.unlockStatus(),
      ]);
      state.connected = Boolean(info && info.connected);
      state.serverUrl = (info && info.serverUrl) || "";
      state.unlock.enabled = Boolean(unlockStatus && unlockStatus.enabled);
      state.unlock.durationMinutes = (unlockStatus && unlockStatus.durationMinutes) || 15;
      state.messages = messages || [];
      state.toasts = toasts || [];
      applyPrefs(prefs);
      renderMessages();
      renderToasts();
      applyLockState(lock);
      refreshNetworkStatus();
      setInterval(refreshNetworkStatus, 10000);
      // Periodic refresh of relative times on the lock screen.
      state.tickTimer = setInterval(() => {
        updateClock();
        if (state.lock.locked) { renderLockInfo(); renderNextCardTick(); }
        if (!state.lock.locked) lockLayoutIdle();
      }, 1000);
    } catch (e) {
      console.error("init failed", e);
    }
  }
  let lastNextRender = 0;
  function renderNextCardTick() {
    if (Date.now() - lastNextRender < 1000) return;
    lastNextRender = Date.now();
    renderLockInfo();
  }

  init();
})();
