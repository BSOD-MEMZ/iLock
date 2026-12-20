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
  const pinLib = window.ILockPinShapes;
  const reduceMotion = Boolean(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  const MOTION = {
    enter: "cubic-bezier(0.05, 0.7, 0.1, 1)",
    exit: "cubic-bezier(0.3, 0, 0.8, 0.15)",
  };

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
    lockLayout: $(".lock-layout"),
    wallpaper: $("#wallpaper"),
    wallpaperDim: $("#wallpaper-dim"),
    statusNetwork: $("#status-network"),
    netWifi: $("#net-wifi"),
    netEthernet: $("#net-ethernet"),
    netText: $("#net-text"),
    statusWeather: $("#status-weather"),
    weatherIcon: $("#weather-icon"),
    weatherTemp: $("#weather-temp"),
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
    unlockMsg: $("#unlock-msg"),
    pinDots: $("#pin-dots"),
    bouncerContent: $("#bouncer-content"),
    btnRequestUnlock: $("#btn-request-unlock"),
    requestUnlockLabel: $("#request-unlock-label"),
    footHint: $("#foot-hint"),
    btnShowUnlock: $("#btn-show-unlock"),
    btnShowUnlockLabel: $("#btn-show-unlock-label"),
    btnOpenSettings: $("#btn-open-settings"),
    secureKeyboard: $("#secure-keyboard-toggle"),
    secureKeyboardWrap: $("#secure-keyboard-wrap"),
    pinPad: $(".pin-pad"),
    powerOverlay: $("#power-overlay"),
    powerTitle: $("#power-title"),
    idleBar: $("#idle-bar"),
    idleText: $("#idle-text"),
    idleSettings: $("#idle-settings"),
    widgetNextIcon: $("#next-icon"),
    pinKeys: Array.from(document.querySelectorAll(".pin-key[data-digit]")),
    requestReasonDialog: $("#request-reason-dialog"),
    requestReasonBackdrop: $("#request-reason-backdrop"),
    requestReasonChips: $("#request-reason-chips"),
    requestReasonInput: $("#request-reason-input"),
    requestReasonError: $("#request-reason-error"),
    requestReasonCancel: $("#request-reason-cancel"),
    requestReasonSend: $("#request-reason-send"),
    requestReasonChipsAll: Array.from(document.querySelectorAll("#request-reason-chips md-filter-chip")),
  };

  const state = {
    lock: { locked: false, source: "none", nextChangeAt: null, nextLocked: null, override: null, overrideUntil: null, scheduleEnd: null, scheduleName: null, licenseNotice: "", schoolName: "iLock 课堂", scheduleActive: false },
    weather: null,
    rawPrefs: presets.normalizePrefs({}),
    prefs: presets.normalizePrefs({}),
    policy: { personalizationLocked: false, globalWallpaper: null },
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
    pinShapes: [],
    requestPending: false,
    requestTimer: null,
    requestReasonOpen: false,
    requestReasonOrigin: "footer",
    requestReasonCloseTimer: null,
    expandedNotifs: new Set(),
    dismissedToasts: new Set(),
    unlockCloseTimer: null,
    secureKeyboard: false,
    secureDigits: null,
    footStatus: "",
    footStatusTimer: null,
  };

  // The clock and glance cards become direct unlock-drag surfaces only while
  // the primary pane has no scroll range left, so normal scrolling on short
  // displays is never stolen.
  function updatePrimaryFitState() {
    const primary = $(".lock-primary");
    const main = $(".lock-main");
    if (!primary || !main) return;
    const primaryStyle = getComputedStyle(primary);
    const mainStyle = getComputedStyle(main);
    const primaryScrolls = (primaryStyle.overflowY === "auto" || primaryStyle.overflowY === "scroll") &&
      primary.scrollHeight > primary.clientHeight + 1;
    const mainScrolls = (mainStyle.overflowY === "auto" || mainStyle.overflowY === "scroll") &&
      main.scrollHeight > main.clientHeight + 1;
    // Narrow layouts scroll the whole main column instead of the left pane;
    // both must have no range before the clock/glance area can claim touch.
    el.root.classList.toggle("primary-fits", !primaryScrolls && !mainScrolls);
  }
  function observePrimaryFit() {
    const main = $(".lock-main");
    if (!main || typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(updatePrimaryFitState);
    observer.observe(main);
    for (const node of main.querySelectorAll(".lock-primary, .lock-notifications, .clock-wrap, .lock-glance")) {
      observer.observe(node);
    }
    updatePrimaryFitState();
  }

  // ------------------------------------------------------------ weather
  function setWeather(snapshot) {
    state.weather = snapshot || null;
    renderWeatherStatus();
  }
  function renderWeatherStatus() {
    const box = el.statusWeather;
    if (!box) return;
    const current = state.weather && state.weather.current;
    const show = Boolean(state.prefs.widgets.weather && current && Number.isFinite(Number(current.temperature)));
    box.classList.toggle("hidden", !show);
    if (!show) {
      box.removeAttribute("title");
      box.removeAttribute("aria-label");
      return;
    }
    const lib = window.ILockWeather;
    const icon = current.icon || (lib ? lib.condition(current.weatherCode, current.isDay).icon : "weather_not_available");
    const url = lib ? lib.iconUrl(icon) : `weather/${icon}.svg`;
    if (el.weatherIcon && el.weatherIcon.dataset.icon !== icon) {
      el.weatherIcon.dataset.icon = icon;
      el.weatherIcon.src = url;
    }
    const temp = Math.round(Number(current.temperature));
    if (el.weatherTemp) el.weatherTemp.textContent = `${temp}°`;
    const place = (state.weather.location && state.weather.location.name) || state.prefs.weatherCity || "";
    const label = [place, current.label || "", `${temp}°`].filter(Boolean).join(" · ");
    box.title = label;
    box.setAttribute("aria-label", label);
  }

  // ------------------------------------------------------------ appearance
  function applyPrefs(prefs) {
    state.rawPrefs = presets.normalizePrefs(prefs);
    state.prefs = presets.applyPolicy(state.rawPrefs, state.policy);
    const p = state.prefs;
    const wpEl = el.wallpaper;
    const wp = p.wallpaper;
    let background = "";
    let imageUrl = "";
    if (wp.startsWith("preset:")) {
      const def = presets.findWallpaper(wp.slice(7));
      if (def.image) imageUrl = def.image;
      else background = def.css || "";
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
    refreshTheme(p, light);
    // widgets
    el.widgetClock.classList.toggle("hidden", !p.widgets.date && !p.widgets.clock && !p.widgets.lockInfo);
    el.clockDate.classList.toggle("hidden", !p.widgets.date);
    el.clockTime.classList.toggle("hidden", !p.widgets.clock);
    el.lockReason.classList.toggle("hidden", !p.widgets.lockInfo);
    el.widgetNotice.classList.toggle("hidden", !p.widgets.notice || !state.lock.licenseNotice);
    el.widgetNext.classList.toggle("hidden", !p.widgets.nextChange);
    el.root.classList.toggle("status-bottom", p.statusPosition === "bottom");
    renderWeatherStatus();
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
    // Android 15 NotificationBackgroundView uses materialColorSurfaceContainerHigh
    // at full opacity (no blur and no alpha-tinted glass).
    document.body.style.setProperty("--notif-surface", surface);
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
    applyPrefs(state.rawPrefs);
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
  const PIN_SLOT_COUNT = 6;
  const PIN_MAX_LENGTH = 64;
  const SECURE_KEYPAD_SCALE = 0.30;
  const SECURE_KEYPAD_BOTTOM = 24;
  const STANDARD_DIGITS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"];

  const unlockGesture = {
    track: null,
    animating: false,
    animations: [],
    token: 0,
    suppressClickUntil: 0,
  };

  function canUsePassword() {
    return Boolean(state.lock.locked && state.unlock.enabled);
  }
  function refreshFooterUnlockButton() {
    const L = state.lock;
    el.btnShowUnlock.classList.toggle("hidden", !L.locked || state.unlockFormOpen);
    if (!state.requestPending && !el.btnShowUnlock.disabled) {
      el.btnShowUnlockLabel.textContent = state.unlock.enabled ? "输入密码解锁" : "请求解锁";
    }
    el.footHint.textContent = state.footStatus ||
      (L.locked && !state.unlock.enabled ? "屏幕已锁定 · 可向老师申请解锁" : "");
  }
  function setFootStatus(text, timeoutMs = 6000) {
    clearTimeout(state.footStatusTimer);
    state.footStatus = text || "";
    if (!state.footStatus) {
      refreshFooterUnlockButton();
      return;
    }
    el.footHint.textContent = state.footStatus;
    state.footStatusTimer = setTimeout(() => {
      state.footStatus = "";
      refreshFooterUnlockButton();
    }, timeoutMs);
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
    if (!pinLib) return [];
    return pinLib.shuffleOrder();
  }
  function drawEmptyPinDot(slot) {
    if (!slot) return;
    slot.classList.remove("filled");
    slot.classList.add("empty");
    if (pinLib) pinLib.setEmpty(slot);
    else slot.textContent = "";
    slot._pinOverflowTimer = 0;
  }
  function createPinSlot() {
    const slot = document.createElement("span");
    slot.className = "pin-dot";
    drawEmptyPinDot(slot);
    return slot;
  }
  // PinShapeHintingView maps each slot position to its AOSP shape drawable; a
  // deleted slot is reused with the same shape, so the shape index is derived
  // from the slot position rather than a global cursor.
  function pinShapeIndexFor(index) {
    if (!pinLib || !state.pinShapes.length) return index % 6;
    return state.pinShapes[index % state.pinShapes.length];
  }
  function fillPinSlot(slot, index, animate) {
    if (!slot || !pinLib) return;
    slot.classList.remove("empty");
    slot.classList.add("filled");
    clearTimeout(slot._pinOverflowTimer);
    slot._pinOverflowTimer = 0;
    pinLib.setDot(slot, pinShapeIndexFor(index), animate);
  }
  function clearPinSlot(slot, animate) {
    if (!slot || !pinLib) return;
    slot.classList.remove("filled");
    slot.classList.add("empty");
    if (slot.dataset.overflow === "1") {
      // Overflow shapes (>6 digits) have no empty placeholder; animate the
      // AOSP delete drawable and remove the slot once the ring has settled.
      pinLib.setDelete(slot, animate);
      if (!animate) { slot.remove(); return; }
      clearTimeout(slot._pinOverflowTimer);
      slot._pinOverflowTimer = setTimeout(() => {
        if (slot.dataset.overflow === "1") slot.remove();
      }, 360);
      return;
    }
    // PinShapeHintingView.delete(): swap the slot to pin_dot_delete_avd. It
    // ends as the same hollow ring as pin_dot_avd; we deliberately keep that
    // final AVD frame instead of replacing it with a second SVG afterwards.
    pinLib.setDelete(slot, animate);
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
    const count = Math.max(PIN_SLOT_COUNT, n);
    for (let i = 0; i < count; i++) {
      const slot = createPinSlot();
      if (i >= PIN_SLOT_COUNT) slot.dataset.overflow = "1";
      if (i < n) fillPinSlot(slot, i, false);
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
      fillPinSlot(slot, index, true);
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
        // Overflow shapes (password > 6 chars) have no empty placeholder.
        // Play the same delete AVD, then remove the slot after it settles.
        clearPinSlot(slot, true);
        state.pinSlots.splice(index, 1);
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
  function shakeBouncer() {
    if (!el.bouncerContent) return;
    el.bouncerContent.classList.remove("shake");
    void el.bouncerContent.offsetWidth;
    el.bouncerContent.classList.add("shake");
    setTimeout(() => el.bouncerContent.classList.remove("shake"), 430);
  }
  function resetUnlockPin(shake) {
    const filled = Math.min(state.pinValue.length, PIN_SLOT_COUNT);
    // PinShapeHintingView.reset() calls delete() on every filled fixed slot,
    // which runs pin_dot_delete_avd from the current dot back to the ring.
    for (let i = 0; i < filled; i++) {
      const slot = state.pinSlots[i];
      if (slot) clearPinSlot(slot, true);
    }
    // Extra slots for long passwords have no placeholder; drop them.
    for (let i = PIN_SLOT_COUNT; i < state.pinSlots.length; i++) {
      const extra = state.pinSlots[i];
      if (extra) {
        clearTimeout(extra._pinOverflowTimer);
        if (extra._ilockSvg && typeof extra._ilockSvg._ilockStop === "function") extra._ilockSvg._ilockStop();
        extra.remove();
      }
    }
    if (state.pinSlots.length > PIN_SLOT_COUNT) state.pinSlots.length = PIN_SLOT_COUNT;
    el.unlockInput.value = "";
    state.pinValue = "";
    updatePinDotsAria(0);
    if (shake) shakeBouncer();
    focusUnlockInput();
  }
  function resetUnlockFormContent() {
    state.pinShapes = shufflePinShapes();
    el.unlockMsg.textContent = "";
    el.unlockMsg.classList.remove("ok", "error");
    el.unlockMsg.dataset.requestState = "";
    el.unlockInput.value = "";
    state.pinValue = "";
    setUnlockVerifying(false);
    renderPinDotsStatic(0);
    resetRequestUnlockButton();
  }

  // Secure keyboard: only the keypad's transform changes, so the dots,
  // message and request button keep their layout. The 3x4 pad shrinks to
  // 30 % and sits at the horizontal centre near the bottom edge.
  function shuffledDigits() {
    const order = STANDARD_DIGITS.slice();
    for (let attempt = 0; attempt < 8; attempt++) {
      for (let i = order.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        const tmp = order[i];
        order[i] = order[j];
        order[j] = tmp;
      }
      if (order.join("") !== STANDARD_DIGITS.join("")) break;
    }
    return order;
  }
  function applyDigitOrder(secure) {
    const order = secure ? state.secureDigits || [] : STANDARD_DIGITS;
    el.pinKeys.forEach((key, index) => {
      const digit = order[index] || STANDARD_DIGITS[index];
      key.textContent = digit;
      key.dataset.digit = digit;
    });
  }
  function updateSecureKeypadGeometry() {
    if (!el.unlockForm || !el.pinPad || !el.bouncerContent) return;
    const pad = el.pinPad;
    const content = el.bouncerContent;
    // offsetLeft/Top are static layout positions and ignore the bouncer
    // translate/scale transition; subtract scrollTop in case the content scrolls.
    const centerX = content.offsetLeft + pad.offsetLeft + pad.offsetWidth / 2;
    const centerY = content.offsetTop + pad.offsetTop - (content.scrollTop || 0) + pad.offsetHeight / 2;
    const targetX = window.innerWidth / 2;
    const targetY = window.innerHeight - SECURE_KEYPAD_BOTTOM - (pad.offsetHeight * SECURE_KEYPAD_SCALE) / 2;
    el.unlockForm.style.setProperty("--secure-pad-x", `${(targetX - centerX).toFixed(2)}px`);
    el.unlockForm.style.setProperty("--secure-pad-y", `${(targetY - centerY).toFixed(2)}px`);
  }
  function applySecureKeyboard(active, options = {}) {
    const secure = Boolean(active);
    state.secureKeyboard = secure;
    if (el.secureKeyboard) el.secureKeyboard.selected = secure;
    if (!secure) state.secureDigits = null;
    else if (options.reshuffle || !state.secureDigits) state.secureDigits = shuffledDigits();
    if (secure) updateSecureKeypadGeometry();
    if (el.unlockForm) el.unlockForm.classList.toggle("secure-keyboard", secure);
    applyDigitOrder(secure);
  }
  function syncSecureKeyboardOnOpen() {
    if (state.secureKeyboard) applySecureKeyboard(true, { reshuffle: true });
    else {
      if (el.secureKeyboard) el.secureKeyboard.selected = false;
      applyDigitOrder(false);
    }
  }
  function setSecureKeyboard(active) {
    const secure = Boolean(active);
    if (secure === state.secureKeyboard) {
      if (el.secureKeyboard) el.secureKeyboard.selected = secure;
      return;
    }
    applySecureKeyboard(secure, { reshuffle: secure });
    focusUnlockInput();
  }
  function openUnlockForm() {
    if (!canUsePassword()) return;
    if (unlockGesture.track || unlockGesture.animating) return;
    clearTimeout(state.unlockCloseTimer);
    state.unlockFormOpen = true;
    el.btnShowUnlock.classList.add("hidden");
    unlockGesture.token += 1;
    clearUnlockGestureVisuals();
    el.unlockForm.classList.remove("hidden", "dragging");
    el.unlockForm.classList.remove("open");
    void el.unlockForm.offsetWidth;
    el.root.classList.add("bouncer-open");
    resetUnlockFormContent();
    syncSecureKeyboardOnOpen();
    requestAnimationFrame(() => {
      if (state.unlockFormOpen) el.unlockForm.classList.add("open");
    });
    setTimeout(focusUnlockInput, 40);
  }
  function closeUnlockForm() {
    const wasOpen = state.unlockFormOpen;
    if (state.requestReasonOpen) closeReasonDialog();
    abortUnlockGesture();
    state.unlockFormOpen = false;
    clearTimeout(state.unlockCloseTimer);
    if (el.unlockForm) {
      el.unlockForm.classList.remove("open", "dragging");
      if (!wasOpen) el.unlockForm.classList.add("hidden");
    }
    el.root.classList.remove("bouncer-open", "unlock-dragging");
    if (el.unlockInput) el.unlockInput.value = "";
    state.pinValue = "";
    state.requestPending = false;
    clearTimeout(state.requestTimer);
    resetRequestUnlockButton();
    el.btnShowUnlock.disabled = false;
    el.btnShowUnlockLabel.textContent = state.unlock.enabled ? "输入密码解锁" : "请求解锁";
    el.btnShowUnlock.classList.toggle("hidden", !state.lock.locked);
    if (wasOpen) {
      state.unlockCloseTimer = setTimeout(() => {
        if (!state.unlockFormOpen) el.unlockForm.classList.add("hidden");
      }, 340);
    }
  }
  // ------------------------------------------------- unlock swipe (touch)
  // The primary bouncer is uncovered by dragging the lock screen upward. Only
  // transform and opacity change while the finger is down, and the backdrop
  // blur stays off until the motion has settled, so touch frames stay cheap on
  // integrated classroom hardware. The bottom footer is always a drag target;
  // other content is draggable when it is not vertically scrollable.
  function clearUnlockGestureVisuals() {
    for (const animation of unlockGesture.animations) {
      try { animation.cancel(); } catch (e) {}
    }
    unlockGesture.animations = [];
    unlockGesture.animating = false;
    if (el.lockLayout) {
      el.lockLayout.style.transform = "";
      el.lockLayout.style.opacity = "";
    }
    if (el.bouncerContent) {
      el.bouncerContent.style.transform = "";
      el.bouncerContent.style.opacity = "";
    }
    if (el.unlockBackdrop) el.unlockBackdrop.style.opacity = "";
    el.unlockForm.classList.remove("dragging");
    el.root.classList.remove("unlock-dragging");
  }
  function releaseUnlockPointerCapture(track) {
    if (!track || track.pointerId == null) return;
    const target = track.captureTarget;
    if (!target) return;
    try {
      if (target.hasPointerCapture(track.pointerId)) target.releasePointerCapture(track.pointerId);
    } catch (e) {}
  }
  function abortUnlockGesture() {
    unlockGesture.token += 1;
    const track = unlockGesture.track;
    unlockGesture.track = null;
    releaseUnlockPointerCapture(track);
    clearUnlockGestureVisuals();
  }
  function findVerticalScroller(node) {
    let current = node;
    while (current && current !== el.root) {
      if (current.nodeType === 1) {
        const style = getComputedStyle(current);
        if ((style.overflowY === "auto" || style.overflowY === "scroll") &&
            current.scrollHeight > current.clientHeight + 1) return true;
      }
      current = current.parentElement;
    }
    return false;
  }
  function canStartUnlockSwipe(target) {
    if (!state.lock.locked || !canUsePassword() || state.unlockFormOpen) return false;
    if (state.requestReasonOpen || unlockGesture.track || unlockGesture.animating) return false;
    if (el.powerOverlay && !el.powerOverlay.classList.contains("hidden")) return false;
    if (!(target instanceof Element)) return false;
    if (target.closest(".bouncer, .request-reason, .volume-layer, .idle-bar, .notif-card, .status-weather, [data-no-unlock-swipe]")) return false;
    if (target.closest("input, textarea, select, label, md-dialog, md-menu, md-switch, md-slider, md-outlined-text-field, md-chip-set, md-filter-chip")) return false;
    const button = target.closest("button, a");
    if (button) {
      if (button.id !== "btn-show-unlock" || button.disabled) return false;
    }
    if (findVerticalScroller(target)) return false;
    return true;
  }
  function prepareUnlockFormForDrag() {
    clearTimeout(state.unlockCloseTimer);
    if (state.requestReasonOpen) closeReasonDialog();
    el.unlockForm.classList.remove("hidden", "open");
    el.unlockForm.classList.add("dragging");
    resetUnlockFormContent();
    syncSecureKeyboardOnOpen();
  }
  function updateUnlockDragVisual(track, clientY) {
    const p = Math.min(1, Math.max(0, -(clientY - track.startY) / track.openDist));
    track.progress = p;
    if (el.lockLayout) {
      el.lockLayout.style.transform = `translate3d(0, ${(-p * 18).toFixed(2)}px, 0) scale(${(1 - p * 0.012).toFixed(4)})`;
      el.lockLayout.style.opacity = (1 - p * 0.78).toFixed(3);
    }
    if (el.unlockBackdrop) el.unlockBackdrop.style.opacity = Math.min(1, p * 1.12).toFixed(3);
    if (el.bouncerContent) {
      el.bouncerContent.style.transform = `translate3d(0, ${((1 - p) * 200).toFixed(2)}px, 0) scale(${(0.97 + p * 0.03).toFixed(4)})`;
      el.bouncerContent.style.opacity = Math.min(1, p * 1.6).toFixed(3);
    }
  }
  function unlockDragVelocity(track) {
    const samples = track.samples || [];
    if (samples.length < 2) return 0;
    const first = samples[0];
    const last = samples[samples.length - 1];
    const dt = last.t - first.t;
    if (dt < 1) return 0;
    return (last.y - first.y) / dt;
  }
  function finishUnlockDrag(track, cancelled) {
    releaseUnlockPointerCapture(track);
    unlockGesture.suppressClickUntil = performance.now() + 400;
    const velocity = unlockDragVelocity(track);
    const progress = track.progress || 0;
    const shouldOpen = !cancelled &&
      (progress >= 0.34 || (progress > 0.05 && velocity < -0.55));
    const remaining = Math.max(0, 1 - progress);
    const duration = reduceMotion ? 1 : Math.max(90, Math.min(320,
      (shouldOpen ? 120 + remaining * 200 : 180) - Math.min(60, Math.abs(velocity) * 70)));
    const lockFrom = el.lockLayout.style.transform || "translate3d(0, 0, 0) scale(1)";
    const lockOpacityFrom = el.lockLayout.style.opacity || "1";
    const contentFrom = el.bouncerContent.style.transform || "translate3d(0, 200px, 0) scale(0.97)";
    const contentOpacityFrom = el.bouncerContent.style.opacity || "0";
    const backdropFrom = el.unlockBackdrop.style.opacity || "0";
    const easing = shouldOpen ? MOTION.enter : MOTION.exit;
    const lockTo = shouldOpen ? "translate3d(0, -18px, 0) scale(0.988)" : "translate3d(0, 0, 0) scale(1)";
    const lockOpacityTo = shouldOpen ? "0" : "1";
    const contentTo = shouldOpen ? "translate3d(0, 0, 0) scale(1)" : "translate3d(0, 190px, 0) scale(0.97)";
    const contentOpacityTo = shouldOpen ? "1" : "0";
    const backdropTo = shouldOpen ? "1" : "0";

    unlockGesture.animating = true;
    const token = ++unlockGesture.token;
    try {
      unlockGesture.animations = [
        el.lockLayout.animate(
          [{ transform: lockFrom, opacity: lockOpacityFrom }, { transform: lockTo, opacity: lockOpacityTo }],
          { duration, easing, fill: "forwards" },
        ),
        el.bouncerContent.animate(
          [{ transform: contentFrom, opacity: contentOpacityFrom }, { transform: contentTo, opacity: contentOpacityTo }],
          { duration, easing, fill: "forwards" },
        ),
        el.unlockBackdrop.animate(
          [{ opacity: backdropFrom }, { opacity: backdropTo }],
          { duration, easing, fill: "forwards" },
        ),
      ];
    } catch (e) {
      unlockGesture.animations = [];
    }
    let settled = false;
    const finish = () => {
      if (settled || token !== unlockGesture.token) return;
      settled = true;
      if (shouldOpen) {
        state.unlockFormOpen = true;
        el.unlockForm.classList.add("open");
        el.root.classList.add("bouncer-open");
        el.btnShowUnlock.classList.add("hidden");
        clearUnlockGestureVisuals();
        setTimeout(focusUnlockInput, 30);
      } else {
        clearUnlockGestureVisuals();
        closeUnlockForm();
      }
    };
    if (unlockGesture.animations.length) {
      Promise.allSettled(unlockGesture.animations.map((animation) => animation.finished)).then(finish, finish);
    }
    setTimeout(finish, duration + 220);
  }
  function handleUnlockPointerDown(event) {
    if (event.button > 0) return;
    if (!canStartUnlockSwipe(event.target)) return;
    unlockGesture.track = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      mode: "pending",
      moved: false,
      captureTarget: event.target instanceof Element ? event.target : null,
      fromFooter: Boolean(event.target.closest && event.target.closest(".lock-foot")),
      openDist: 200,
      progress: 0,
      samples: [],
      lastX: event.clientX,
      lastY: event.clientY,
      lastT: performance.now(),
    };
  }
  function handleUnlockPointerMove(event) {
    const track = unlockGesture.track;
    if (!track || track.pointerId !== event.pointerId) return;
    const now = performance.now();
    const dx = event.clientX - track.startX;
    const dy = event.clientY - track.startY;
    if (track.mode === "pending") {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      track.moved = true;
      if (Math.abs(dx) > Math.abs(dy) * 1.1 || dy > 8) {
        track.mode = "ignored";
        if (track.fromFooter) unlockGesture.suppressClickUntil = now + 350;
        return;
      }
      if (dy < -8 && Math.abs(dy) >= Math.abs(dx) * 1.05) {
        track.mode = "dragging";
        track.openDist = Math.min(280, Math.max(140, window.innerHeight * 0.24));
        track.samples = [{ y: event.clientY, t: now }];
        track.lastX = event.clientX;
        track.lastY = event.clientY;
        track.lastT = now;
        unlockGesture.suppressClickUntil = now + 400;
        prepareUnlockFormForDrag();
        el.root.classList.add("unlock-dragging");
        // Touch already has implicit capture on its pointerdown target.
        if (track.captureTarget && event.pointerType !== "touch") {
          try { track.captureTarget.setPointerCapture(event.pointerId); } catch (e) {}
        }
        updateUnlockDragVisual(track, event.clientY);
        if (event.cancelable) event.preventDefault();
      }
      return;
    }
    if (track.mode !== "dragging") return;
    if (event.cancelable) event.preventDefault();
    track.samples.push({ y: event.clientY, t: now });
    while (track.samples.length > 2 && now - track.samples[0].t > 130) track.samples.shift();
    track.lastX = event.clientX;
    track.lastY = event.clientY;
    track.lastT = now;
    updateUnlockDragVisual(track, event.clientY);
  }
  function handleUnlockPointerUp(event) {
    const track = unlockGesture.track;
    if (!track || track.pointerId !== event.pointerId) return;
    unlockGesture.track = null;
    if (track.mode !== "dragging") {
      if (track.moved && track.fromFooter) unlockGesture.suppressClickUntil = performance.now() + 350;
      return;
    }
    finishUnlockDrag(track, event.type === "pointercancel");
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
    if (!pw) { focusUnlockInput(); return; }
    setUnlockVerifying(true);
    setUnlockMsg("", "info");
    let res;
    try { res = await api.lock.attemptUnlock(pw); }
    catch (e) { res = { ok: false, error: "请求失败" }; }
    setUnlockVerifying(false);
    if (!state.unlockFormOpen) return;
    if (res && res.ok) {
      closeUnlockForm();
    } else {
      setUnlockMsg((res && res.error) || "密码不正确", "error");
      resetUnlockPin(true);
    }
  }

  // ------------------------------------------------ request unlock (ECA slot)
  async function sendUnlockRequest(reason) {
    if (state.requestPending) return { ok: false, error: "正在发送申请，请稍候" };
    state.requestPending = true;
    try {
      if (!api.lock || typeof api.lock.requestUnlock !== "function") {
        return { ok: false, error: "当前客户端不支持请求解锁" };
      }
      return await api.lock.requestUnlock(reason || "");
    } catch (e) {
      return { ok: false, error: "请求发送失败，请稍后再试" };
    } finally {
      state.requestPending = false;
    }
  }
  function setReasonSending(on) {
    if (!el.requestReasonSend) return;
    el.requestReasonSend.disabled = Boolean(on);
    el.requestReasonSend.textContent = on ? "正在发送…" : "发送申请";
  }
  function setReasonError(text) {
    if (!el.requestReasonError) return;
    el.requestReasonError.textContent = text || "";
    el.requestReasonError.classList.toggle("hidden", !text);
  }
  function syncReasonChips() {
    const value = String((el.requestReasonInput && el.requestReasonInput.value) || "").trim();
    for (const chip of el.requestReasonChipsAll) chip.selected = Boolean(value) && chip.dataset.reason === value;
  }
  function resetReasonDialog() {
    clearTimeout(state.requestReasonCloseTimer);
    if (el.requestReasonInput) el.requestReasonInput.value = "";
    for (const chip of el.requestReasonChipsAll) chip.selected = false;
    setReasonError("");
    setReasonSending(false);
  }
  function openReasonDialog(origin) {
    if (!el.requestReasonDialog) return;
    state.requestReasonOrigin = origin === "bouncer" ? "bouncer" : "footer";
    resetReasonDialog();
    state.requestReasonOpen = true;
    el.requestReasonDialog.classList.remove("hidden", "open");
    void el.requestReasonDialog.offsetWidth;
    requestAnimationFrame(() => {
      if (state.requestReasonOpen) el.requestReasonDialog.classList.add("open");
    });
    setTimeout(() => {
      if (!state.requestReasonOpen || !el.requestReasonInput) return;
      try { el.requestReasonInput.focus({ preventScroll: true }); }
      catch (e) { try { el.requestReasonInput.focus(); } catch (err) {} }
    }, 80);
  }
  function closeReasonDialog() {
    if (!el.requestReasonDialog) return;
    state.requestReasonOpen = false;
    el.requestReasonDialog.classList.remove("open");
    clearTimeout(state.requestReasonCloseTimer);
    state.requestReasonCloseTimer = setTimeout(() => {
      if (!state.requestReasonOpen && el.requestReasonDialog) el.requestReasonDialog.classList.add("hidden");
    }, 240);
    if (state.unlockFormOpen) focusUnlockInput();
  }
  function applyRequestSent(origin, res) {
    if (origin === "bouncer" && state.unlockFormOpen) {
      el.btnRequestUnlock.disabled = true;
      el.btnRequestUnlock.classList.add("sent");
      el.requestUnlockLabel.textContent = "已通知老师";
      setUnlockMsg(res.message || "已通知老师，请稍候", "ok");
      focusUnlockInput();
      return;
    }
    el.btnShowUnlock.disabled = true;
    el.btnShowUnlockLabel.textContent = "已请求解锁";
    clearTimeout(state.requestTimer);
    state.requestTimer = setTimeout(() => {
      el.btnShowUnlock.disabled = false;
      if (state.lock.locked && !state.unlockFormOpen) {
        el.btnShowUnlockLabel.textContent = state.unlock.enabled ? "输入密码解锁" : "请求解锁";
      }
    }, 15000);
  }
  async function submitReasonRequest() {
    if (state.requestPending) return;
    const reason = String((el.requestReasonInput && el.requestReasonInput.value) || "").trim().slice(0, 160);
    setReasonSending(true);
    setReasonError("");
    const res = await sendUnlockRequest(reason);
    setReasonSending(false);
    if (res && res.ok) {
      const origin = state.requestReasonOrigin;
      closeReasonDialog();
      applyRequestSent(origin, res);
    } else {
      setReasonError((res && res.error) || "请求发送失败，请稍后再试");
    }
  }
  function requestUnlockFromBouncer() {
    if (state.requestPending) return;
    openReasonDialog("bouncer");
  }
  function requestUnlockFromFooter() {
    if (state.requestPending) return;
    openReasonDialog("footer");
  }
  function handleRequestDecision(decision) {
    if (!decision || decision.allowed) return;
    const text = "老师暂未允许解锁";
    if (state.unlockFormOpen) {
      el.btnRequestUnlock.disabled = false;
      el.btnRequestUnlock.classList.remove("sent");
      el.requestUnlockLabel.textContent = "请求解锁";
      setUnlockMsg(text, "error");
      return;
    }
    if (!state.lock.locked) return;
    el.btnShowUnlock.disabled = false;
    el.btnShowUnlockLabel.textContent = state.unlock.enabled ? "输入密码解锁" : "请求解锁";
    setFootStatus(text, 6000);
  }

  // ------------------------------------------------------------ notification helpers
  function collapsedNotifHeight() {
    const raw = getComputedStyle(document.documentElement).getPropertyValue("--notif-collapsed-height");
    return parseFloat(raw) || 62;
  }

  function toggleNotification(item, wrap, id) {
    if (!wrap) return;
    const token = (wrap._expandToken || 0) + 1;
    wrap._expandToken = token;
    clearTimeout(wrap._expandTimer);
    if (!state.expandedNotifs.has(id)) {
      state.expandedNotifs.add(id);
      // Lift the line clamp first; the wrapper's max-height keeps the visual
      // height while the full body height is measured.
      item.classList.add("expanded");
      item.setAttribute("aria-expanded", "true");
      const full = wrap.scrollHeight;
      wrap.style.maxHeight = Math.max(full, collapsedNotifHeight()) + "px";
      const finish = () => {
        if (wrap._expandToken !== token || !state.expandedNotifs.has(id)) return;
        wrap.style.maxHeight = "none";
      };
      wrap.addEventListener("transitionend", finish, { once: true });
      wrap._expandTimer = setTimeout(finish, 380);
    } else {
      state.expandedNotifs.delete(id);
      item.setAttribute("aria-expanded", "false");
      // Keep the line-clamp off until the closing transition has finished so
      // the text does not jump to an ellipsis halfway through.
      const height = wrap.getBoundingClientRect().height;
      wrap.style.maxHeight = height + "px";
      void wrap.offsetHeight;
      wrap.style.maxHeight = collapsedNotifHeight() + "px";
      const finish = () => {
        if (wrap._expandToken !== token || state.expandedNotifs.has(id)) return;
        item.classList.remove("expanded");
        wrap.style.maxHeight = "";
      };
      wrap.addEventListener("transitionend", finish, { once: true });
      wrap._expandTimer = setTimeout(finish, 380);
    }
  }

  function bindNotificationInteractions(item, { id, wrap, expandable, dismiss }) {
    let track = null;
    let suppressClickUntil = 0;

    if (expandable) {
      item.addEventListener("click", () => {
        if (performance.now() < suppressClickUntil) return;
        toggleNotification(item, wrap, id);
      });
      item.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        if (performance.now() < suppressClickUntil) return;
        e.preventDefault();
        toggleNotification(item, wrap, id);
      });
    }

    item.addEventListener("pointerdown", (e) => {
      if (e.button > 0 || track || item._notifDismissing) return;
      if (item._notifAnim) {
        try { item._notifAnim.cancel(); } catch (err) {}
        item._notifAnim = null;
        item.style.transform = "";
        item.style.opacity = "";
      }
      track = {
        id: e.pointerId, x: e.clientX, y: e.clientY, t: e.timeStamp,
        dx: 0, dy: 0, dragging: false,
        width: item.getBoundingClientRect().width,
        samples: [{ x: e.clientX, t: e.timeStamp }],
      };
    });
    item.addEventListener("pointermove", (e) => {
      if (!track || e.pointerId !== track.id) return;
      const dx = e.clientX - track.x;
      const dy = e.clientY - track.y;
      if (!track.dragging) {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
        if (Math.abs(dy) > Math.abs(dx) * 1.1) {
          track = null; // hand the vertical gesture to the notification list
          return;
        }
        if (Math.abs(dx) < Math.abs(dy) * 1.1) return;
        track.dragging = true;
        track.width = Math.max(1, track.width);
        if (e.pointerType !== "touch") {
          try { item.setPointerCapture(e.pointerId); } catch (err) {}
        }
        item.classList.add("swiping");
      }
      if (e.cancelable) e.preventDefault();
      track.dx = dx;
      track.dy = dy;
      // Direct manipulation: the card sits exactly under the finger.
      item.style.transform = `translate3d(${dx}px, 0, 0)`;
      const progress = Math.min(1, Math.abs(dx) / track.width);
      item.style.opacity = String(1 - progress * 0.62);
      track.samples.push({ x: e.clientX, t: e.timeStamp });
      while (track.samples.length > 2 && e.timeStamp - track.samples[0].t > 100) track.samples.shift();
    });
    const endTrack = (e, cancelled) => {
      if (!track || e.pointerId !== track.id) return;
      const t = track;
      track = null;
      if (!t.dragging) return;
      try {
        if (item.hasPointerCapture(e.pointerId)) item.releasePointerCapture(e.pointerId);
      } catch (err) {}
      suppressClickUntil = performance.now() + 360;
      item.classList.remove("swiping");

      const samples = t.samples;
      let velocity = 0;
      if (samples.length > 1) {
        const first = samples[0];
        const last = samples[samples.length - 1];
        const dt = last.t - first.t;
        if (dt > 0) velocity = (last.x - first.x) / dt;
      }
      const width = Math.max(1, t.width);
      const projected = t.dx + velocity * 150;
      const threshold = Math.max(72, width * 0.3);
      const dismissNow = !cancelled &&
        (Math.abs(projected) > threshold || (Math.abs(velocity) > 0.6 && Math.abs(t.dx) > 24));
      if (dismissNow) {
        const direction = Math.sign(projected) || 1;
        const destination = direction * (width + 96);
        const speed = Math.max(Math.abs(velocity), 0.75);
        const distance = Math.max(1, Math.abs(destination - t.dx));
        const duration = reduceMotion ? 1 : Math.min(260, Math.max(140, distance / speed));
        item._notifDismissing = true;
        const anim = item.animate([
          { transform: `translate3d(${t.dx}px, 0, 0)`, opacity: item.style.opacity || "1" },
          { transform: `translate3d(${destination}px, 0, 0)`, opacity: "0" },
        ], { duration, easing: MOTION.exit, fill: "forwards" });
        item._notifAnim = anim;
        let done = false;
        const runDismiss = () => {
          if (done) return;
          done = true;
          if (typeof dismiss === "function") dismiss();
        };
        Promise.resolve(anim.finished).then(runDismiss, runDismiss);
        setTimeout(runDismiss, duration + 90);
        return;
      }
      const anim = item.animate([
        { transform: `translate3d(${t.dx}px, 0, 0)`, opacity: item.style.opacity || "1" },
        { transform: "translate3d(0, 0, 0)", opacity: 1 },
      ], { duration: reduceMotion ? 1 : 230, easing: MOTION.enter, fill: "none" });
      item._notifAnim = anim;
      const settle = () => {
        if (item._notifAnim === anim) {
          item._notifAnim = null;
          item.style.transform = "";
          item.style.opacity = "";
        }
      };
      Promise.resolve(anim.finished).then(settle, settle);
    };
    item.addEventListener("pointerup", (e) => endTrack(e, false));
    item.addEventListener("pointercancel", (e) => endTrack(e, true));
    // Touch already has implicit capture on the pressed child.  When we move
    // that capture up to the card, Chromium announces the old target's loss;
    // it bubbles here and must not be mistaken for losing the drag itself.
    item.addEventListener("lostpointercapture", (e) => {
      if (e.target !== item) return;
      if (track && e.pointerId === track.id) endTrack(e, true);
    });
  }

  // ------------------------------------------------------------ notification visibility
  function updateNotificationVisibility() {
    const p = state.prefs;
    const messages = state.messages.filter((m) => !m.dismissed);
    const hasToasts = state.toasts.some((t) => !state.dismissedToasts.has("toast:" + t.id));
    const showMessages = Boolean(p.widgets.messages && messages.length);
    const showToasts = Boolean(p.widgets.notifications && hasToasts);
    el.widgetMessages.classList.toggle("hidden", !showMessages);
    el.widgetNotifications.classList.toggle("hidden", !showToasts);
    // AOSP centres the large clock when there are no notifications and moves it
    // into the left 50% pane as soon as the notification stack is present.
    el.root.classList.toggle("has-notifications", showMessages || showToasts);
  }

  // ------------------------------------------------------------ messages
  function notifCard({ id, source, time, title, body, level, iconText, iconName, dismiss }) {
    const item = document.createElement("md-elevated-card");
    item.className = "notif-card " + (level || "info");
    item.dataset.notifId = id || "";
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
    let wrap = null;
    if (body) {
      wrap = document.createElement("div");
      wrap.className = "notif-body-wrap";
      const b = document.createElement("div");
      b.className = "notif-body";
      b.textContent = body;
      wrap.append(b);
      content.append(wrap);
    }
    const expandable = Boolean(body);
    if (expandable) {
      const expanded = state.expandedNotifs.has(id);
      item.classList.add("expandable");
      item.tabIndex = 0;
      item.setAttribute("role", "button");
      item.setAttribute("aria-expanded", expanded ? "true" : "false");
      if (expanded) {
        item.classList.add("expanded");
        wrap.style.maxHeight = "none";
      }
      const exp = document.createElement("span");
      exp.className = "notif-expand";
      exp.setAttribute("aria-hidden", "true");
      exp.innerHTML = iconHtml("expand_more", 20);
      item.append(ico, content, exp);
    } else {
      item.append(ico, content);
    }
    bindNotificationInteractions(item, { id, wrap, expandable, dismiss });
    return item;
  }
  function renderMessages() {
    const box = el.messagesBody;
    box.innerHTML = "";
    const list = state.messages.filter((m) => !m.dismissed);
    const sorted = list.slice().sort((a, b) => (b.receivedAt || 0) - (a.receivedAt || 0));
    for (const m of sorted) {
      const id = "msg:" + m.id;
      box.append(notifCard({
        id,
        source: "老师消息",
        time: m.ts ? fmtClock(m.ts) : "",
        title: m.title || "消息",
        body: m.body || "",
        level: m.level || "info",
        iconName: "chat_bubble",
        dismiss: async () => {
          m.dismissed = true;
          state.expandedNotifs.delete(id);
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
    const list = state.toasts.slice(0, 20).filter((t) => !state.dismissedToasts.has("toast:" + t.id));
    for (const t of list) {
      const id = "toast:" + t.id;
      box.append(notifCard({
        id,
        source: t.app || "系统通知",
        time: t.ts ? fmtClock(new Date(t.ts).toISOString()) : "",
        title: t.title || "",
        body: t.body || "",
        iconText: (t.app || "通知").slice(0, 1),
        dismiss: () => {
          state.dismissedToasts.add(id);
          state.expandedNotifs.delete(id);
          renderToasts();
        },
      }));
    }
    updateNotificationVisibility();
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
  el.btnShowUnlock.addEventListener("click", (event) => {
    if (performance.now() < unlockGesture.suppressClickUntil) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, true);
  el.btnShowUnlock.addEventListener("click", () => {
    if (state.unlock.enabled) openUnlockForm();
    else requestUnlockFromFooter();
  });
  el.btnRequestUnlock.addEventListener("click", requestUnlockFromBouncer);
  for (const chip of el.requestReasonChipsAll) {
    chip.addEventListener("click", () => {
      setTimeout(() => {
        if (!el.requestReasonInput) return;
        if (chip.selected) {
          for (const other of el.requestReasonChipsAll) if (other !== chip) other.selected = false;
          el.requestReasonInput.value = chip.dataset.reason || "";
        } else if (el.requestReasonInput.value.trim() === (chip.dataset.reason || "")) {
          el.requestReasonInput.value = "";
        }
        setReasonError("");
        try { el.requestReasonInput.focus(); } catch (e) {}
      }, 0);
    });
  }
  if (el.requestReasonInput) {
    el.requestReasonInput.addEventListener("input", () => {
      syncReasonChips();
      setReasonError("");
    });
  }
  if (el.requestReasonCancel) el.requestReasonCancel.addEventListener("click", closeReasonDialog);
  if (el.requestReasonBackdrop) el.requestReasonBackdrop.addEventListener("click", closeReasonDialog);
  if (el.requestReasonSend) el.requestReasonSend.addEventListener("click", submitReasonRequest);
  el.unlockSubmit.addEventListener("click", submitUnlock);
  el.unlockDelete.addEventListener("click", deletePinDigit);
  el.unlockBackdrop.addEventListener("click", closeUnlockForm);
  for (const key of el.pinKeys) {
    key.addEventListener("click", () => addPinDigit(key.dataset.digit));
  }
  if (el.secureKeyboard) {
    el.secureKeyboard.addEventListener("change", () => {
      setSecureKeyboard(Boolean(el.secureKeyboard.selected));
    });
  }
  if (el.secureKeyboardWrap) {
    el.secureKeyboardWrap.addEventListener("click", (event) => {
      if (event.target && event.target.closest && event.target.closest("md-switch")) return;
      setSecureKeyboard(!state.secureKeyboard);
    });
  }
  window.addEventListener("resize", () => {
    if (state.unlockFormOpen && state.secureKeyboard) updateSecureKeypadGeometry();
  });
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

  window.addEventListener("pointerdown", handleUnlockPointerDown);
  window.addEventListener("pointermove", handleUnlockPointerMove, { passive: false });
  window.addEventListener("pointerup", handleUnlockPointerUp, true);
  window.addEventListener("pointercancel", handleUnlockPointerUp, true);
  // touch-action: auto leaves the clock inside a scroll container, and
  // Chromium can start a native pan before our pointer handler sees the
  // upward motion.  Claiming the vertical touchmove prevents that pan while
  // still leaving horizontal media swipes and vertical list scrolling alone.
  window.addEventListener("touchmove", (event) => {
    const track = unlockGesture.track;
    if (!track || track.mode === "ignored" || !event.cancelable) return;
    if (event.touches && event.touches.length > 1) return;
    if (track.mode === "dragging") { event.preventDefault(); return; }
    const touch = event.touches && event.touches[0];
    if (!touch) return;
    const dx = touch.clientX - track.startX;
    const dy = touch.clientY - track.startY;
    if (dy < -8 && Math.abs(dy) >= Math.abs(dx) * 1.05) event.preventDefault();
  }, { passive: false, capture: true });
  document.addEventListener("lostpointercapture", (event) => {
    const track = unlockGesture.track;
    if (!track || track.captureTarget !== event.target) return;
    if (track.pointerId !== event.pointerId || track.mode !== "dragging") return;
    unlockGesture.track = null;
    finishUnlockDrag(track, true);
  });

  let edgeStep = 0;
  let edgeLast = 0;
  let edgeStarted = 0;
  function resetEdgeSequence() { edgeStep = 0; edgeLast = 0; edgeStarted = 0; }
  window.addEventListener("pointerdown", (event) => {
    if (!state.lock.locked || event.button !== 0) return;
    if (state.unlockFormOpen || state.requestReasonOpen) return;
    const target = event.target;
    if (target && target.closest && target.closest("button, a, input, md-dialog, md-menu, md-outlined-text-field, md-switch, md-slider, label, .volume-layer")) return;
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
    if (window.ILockVolumePanel && window.ILockVolumePanel.isOpen()) return;
    const target = e.target;
    if (state.requestReasonOpen) {
      if (e.key === "Escape") { e.preventDefault(); closeReasonDialog(); }
      return;
    }
    if (state.unlockFormOpen) {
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
  if (api.lock && typeof api.lock.onRequestDecision === "function") {
    api.lock.onRequestDecision(handleRequestDecision);
  }
  if (api.weather && typeof api.weather.onUpdated === "function") {
    api.weather.onUpdated(setWeather);
  }
  api.prefs.onUpdated((prefs) => applyPrefs(prefs));
  if (api.policy && typeof api.policy.onUpdated === "function") {
    api.policy.onUpdated((nextPolicy) => {
      state.policy = Object.assign({ personalizationLocked: false, globalWallpaper: null }, nextPolicy || {});
      applyPrefs(state.rawPrefs);
    });
  }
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
  });
  api.toasts.onUpdated((list) => {
    state.toasts = Array.isArray(list) ? list : [];
    renderToasts();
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
      const policyPromise = api.policy && typeof api.policy.get === "function"
        ? api.policy.get()
        : Promise.resolve(null);
      const weatherPromise = api.weather && typeof api.weather.get === "function"
        ? api.weather.get().catch(() => null)
        : Promise.resolve(null);
      const [info, prefs, lock, messages, toasts, unlockStatus, policy, weather] = await Promise.all([
        api.app.info(), api.prefs.get(), api.lock.state(), api.messages.list(), api.toasts.list(), api.lock.unlockStatus(), policyPromise, weatherPromise,
      ]);
      state.weather = weather || null;
      state.policy = Object.assign({ personalizationLocked: false, globalWallpaper: null }, policy || {});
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
      updatePrimaryFitState();
      refreshNetworkStatus();
      // The WinRT network query spawns a PowerShell process. Polling it every
      // 10 s cost a noticeable slice of a low-end classroom PC for an icon
      // that almost never changes; refresh every minute and immediately when
      // the browser's own online/offline state flips.
      setInterval(refreshNetworkStatus, 60000);
      window.addEventListener("online", refreshNetworkStatus);
      window.addEventListener("offline", refreshNetworkStatus);
      // Periodic refresh of relative times on the lock screen.
      state.tickTimer = setInterval(() => {
        updateClock();
        if (state.lock.locked) { renderLockInfo(); renderNextCardTick(); }
        if (!state.lock.locked) lockLayoutIdle();
      }, 1000);
    } catch (e) {
      console.error("init failed", e);
    } finally {
      // Let the first snapshot settle without a layout transition, then
      // animate later single-column <-> split-shade changes.
      setTimeout(() => el.root.classList.add("layout-ready"), 180);
    }
  }
  let lastNextRender = 0;
  function renderNextCardTick() {
    if (Date.now() - lastNextRender < 1000) return;
    lastNextRender = Date.now();
    renderLockInfo();
  }

  observePrimaryFit();
  init();
})();
