"use strict";
/**
 * LineageOS 22.2 / AOSP LatinIME keyboard for the iLock renderer windows.
 *
 * The visual geometry, key hints and the Material You drawables are taken
 * from the LineageOS 22.2 LatinIME sources (see vendor/lineage-latinime.NOTICE).
 * Chinese input is provided by the MIT-licensed pinyin-ime engine and its
 * google_pinyin dictionary (see vendor/pinyin-ime.LICENSE); only the candidate
 * strip and composition glue live here. This build intentionally has no
 * English dictionary, emoji panel or voice input service.
 */
(() => {
  if (window.ILockOsk) return;

  const PREFERRED_LANG_KEY = "ilock.oskLang";
  const LANG_CYCLE = ["zh", "en", "ja"];
  const LANG_LABELS = { zh: "简体中文", en: "English", ja: "日本語" };
  const NEXT_LANG_SHORT = { zh: "英文", en: "日文", ja: "中文" };
  const MAX_PINYIN = 64;

  // Romaji -> hiragana table.  Includes Hepburn/Kunrei variants, x/l small
  // kana and "-" as the long vowel mark (chōonpu).  Katakana is derived from
  // the hiragana block so both scripts always stay in sync.
  const ROMAJI = {
    a: "あ", i: "い", u: "う", e: "え", o: "お",
    ka: "か", ki: "き", ku: "く", ke: "け", ko: "こ",
    kya: "きゃ", kyu: "きゅ", kyo: "きょ",
    sa: "さ", si: "し", shi: "し", su: "す", se: "せ", so: "そ",
    sha: "しゃ", shu: "しゅ", sho: "しょ", sya: "しゃ", syu: "しゅ", syo: "しょ", she: "しぇ",
    ta: "た", ti: "ち", chi: "ち", tu: "つ", tsu: "つ", te: "て", to: "と",
    cha: "ちゃ", chu: "ちゅ", cho: "ちょ", tya: "ちゃ", tyu: "ちゅ", tyo: "ちょ", che: "ちぇ",
    tcha: "っちゃ", tchi: "っち", tchu: "っちゅ", tche: "っちぇ", tcho: "っちょ",
    na: "な", ni: "に", nu: "ぬ", ne: "ね", no: "の",
    nya: "にゃ", nyu: "にゅ", nyo: "にょ",
    ha: "は", hi: "ひ", hu: "ふ", fu: "ふ", he: "へ", ho: "ほ",
    hya: "ひゃ", hyu: "ひゅ", hyo: "ひょ",
    fa: "ふぁ", fi: "ふぃ", fe: "ふぇ", fo: "ふぉ",
    ma: "ま", mi: "み", mu: "む", me: "め", mo: "も",
    mya: "みゃ", myu: "みゅ", myo: "みょ",
    ya: "や", yu: "ゆ", yo: "よ", yi: "い", ye: "え",
    ra: "ら", ri: "り", ru: "る", re: "れ", ro: "ろ",
    rya: "りゃ", ryu: "りゅ", ryo: "りょ",
    wa: "わ", wi: "ゐ", we: "ゑ", wo: "を",
    ga: "が", gi: "ぎ", gu: "ぐ", ge: "げ", go: "ご",
    gya: "ぎゃ", gyu: "ぎゅ", gyo: "ぎょ",
    za: "ざ", zi: "じ", ji: "じ", zu: "ず", ze: "ぜ", zo: "ぞ",
    ja: "じゃ", ju: "じゅ", jo: "じょ", jya: "じゃ", jyu: "じゅ", jyo: "じょ", je: "じぇ",
    da: "だ", di: "ぢ", du: "づ", de: "で", do: "ど",
    dya: "ぢゃ", dyu: "ぢゅ", dyo: "ぢょ",
    ba: "ば", bi: "び", bu: "ぶ", be: "べ", bo: "ぼ",
    bya: "びゃ", byu: "びゅ", byo: "びょ",
    pa: "ぱ", pi: "ぴ", pu: "ぷ", pe: "ぺ", po: "ぽ",
    pya: "ぴゃ", pyu: "ぴゅ", pyo: "ぴょ",
    va: "ゔぁ", vi: "ゔぃ", vu: "ゔ", ve: "ゔぇ", vo: "ゔぉ",
    xa: "ぁ", la: "ぁ", xi: "ぃ", li: "ぃ", xu: "ぅ", lu: "ぅ", xe: "ぇ", le: "ぇ", xo: "ぉ", lo: "ぉ",
    xya: "ゃ", lya: "ゃ", xyu: "ゅ", lyu: "ゅ", xyo: "ょ", lyo: "ょ",
    xtu: "っ", ltu: "っ", xtsu: "っ", ltsu: "っ",
    xwa: "ゎ", lwa: "ゎ", xka: "ゕ", lka: "ゕ", xke: "ゖ", lke: "ゖ",
    xwi: "ゐ", xwe: "ゑ", xwo: "を",
    "-": "ー", "ー": "ー",
  };

  // Rows and hints are transcribed from java/res/xml/rowkeys_qwerty*.
  const LETTER_ROWS = [
    ["q", "w", "e", "r", "t", "y", "u", "i", "o", "p"],
    ["a", "s", "d", "f", "g", "h", "j", "k", "l"],
    ["z", "x", "c", "v", "b", "n", "m"],
  ];
  const ROW_HINTS = {
    q: "1", w: "2", e: "3", r: "4", t: "5", y: "6", u: "7", i: "8", o: "9", p: "0",
    a: "@", s: "#", d: "$", f: "%", g: "&", h: "-", j: "+", k: "(", l: ")",
    z: "*", x: '"', c: "'", v: ":", b: ";", n: "!", m: "?",
  };
  const ROW_ALTS = {
    q: "1", w: "2", e: "3", r: "4", t: "5", y: "6", u: "7", i: "8", o: "9", p: "0",
    a: "@", s: "#", d: "$", f: "%", g: "&", h: "-", j: "+", k: "(", l: ")",
    z: "*", x: '"', c: "'", v: ":", b: ";", n: "!", m: "?",
  };
  // java/res/xml/rows_symbols.xml + rows_symbols_shift.xml (US dollar locale).
  const SYMBOL_ROWS = [
    ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"],
    ["@", "#", "$", "%", "&", "-", "+", "(", ")"],
    ["*", '"', "'", ":", ";", "!", "?"],
  ];
  const MORE_SYMBOL_ROWS = [
    ["~", "`", "|", "•", "√", "π", "÷", "×", "¶", "∆"],
    ["£", "¢", "€", "¥", "^", "°", "=", "{", "}"],
    ["\\", "©", "®", "™", "℅", "[", "]"],
  ];
  const SYMBOL_BOTTOM = [",", "_", " ", "/", "."];

  // Vector paths from LineageOS java/res/drawable/sym_keyboard_*_you.xml.
  const ICONS = {
    shift: '<svg class="osk-shift-normal" viewBox="0 0 960 960" aria-hidden="true"><path fill="currentColor" d="M320,840L320,520L120,520L480,80L840,520L640,520L640,840L320,840ZM400,760L560,760L560,440L671,440L480,206L289,440L400,440L400,760Z"/></svg>',
    shiftLocked: '<svg class="osk-shift-locked" viewBox="0 0 960 960" aria-hidden="true"><path fill="currentColor" d="M320,720L320,520L120,520L480,80L840,520L640,520L640,720L320,720ZM400,640L560,640L560,440L671,440L480,206L289,440L400,440L400,640ZM160,880L160,800L800,800L800,880L160,880Z"/></svg>',
    backspace: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M22,3L7,3c-0.69,0 -1.23,0.35 -1.59,0.88L0,12l5.41,8.11c0.36,0.53 0.9,0.89 1.59,0.89h15c1.1,0 2,-0.9 2,-2L24,5c0,-1.1 -0.9,-2 -2,-2zM22,19L7.07,19L2.4,12l4.66,-7L22,5v14zM10.41,17L14,13.41 17.59,17 19,15.59 15.41,12 19,8.41 17.59,7 14,10.59 10.41,7 9,8.41 12.59,12 9,15.59z"/></svg>',
    return: '<svg viewBox="0 0 960 960" aria-hidden="true"><path fill="currentColor" d="M360,720L120,480L360,240L416,296L272,440L760,440L760,280L840,280L840,520L272,520L416,664L360,720Z"/></svg>',
    done: '<svg viewBox="0 0 960 960" aria-hidden="true"><path fill="currentColor" d="M382,720L154,492L211,435L382,606L749,239L806,296L382,720Z"/></svg>',
    globe: '<svg viewBox="0 0 960 960" aria-hidden="true"><path fill="currentColor" d="M480,880Q398,880 325,848.5Q252,817 197.5,762.5Q143,708 111.5,635Q80,562 80,480Q80,397 111.5,324.5Q143,252 197.5,197.5Q252,143 325,111.5Q398,80 480,80Q563,80 635.5,111.5Q708,143 762.5,197.5Q817,252 848.5,324.5Q880,397 880,480Q880,562 848.5,635Q817,708 762.5,762.5Q708,817 635.5,848.5Q563,880 480,880ZM480,798Q506,762 525,723Q544,684 556,640L404,640Q416,684 435,723Q454,762 480,798ZM376,782Q358,749 344.5,713.5Q331,678 322,640L204,640Q233,690 276.5,727Q320,764 376,782ZM584,782Q640,764 683.5,727Q727,690 756,640L638,640Q629,678 615.5,713.5Q602,749 584,782ZM170,560L306,560Q303,540 301.5,520.5Q300,501 300,480Q300,459 301.5,439.5Q303,420 306,400L170,400Q165,420 162.5,439.5Q160,459 160,480Q160,501 162.5,520.5Q165,540 170,560ZM386,560L574,560Q577,540 578.5,520.5Q580,501 580,480Q580,459 578.5,439.5Q577,420 574,400L386,400Q383,420 381.5,439.5Q380,459 380,480Q380,501 381.5,520.5Q383,540 386,560ZM654,560L790,560Q795,540 797.5,520.5Q800,501 800,480Q800,459 797.5,439.5Q795,420 790,400L654,400Q657,420 658.5,439.5Q660,459 660,480Q660,501 658.5,520.5Q657,540 654,560ZM638,320L756,320Q727,270 683.5,233Q640,196 584,178Q602,211 615.5,246.5Q629,282 638,320ZM404,320L556,320Q544,276 525,237Q506,198 480,162Q454,198 435,237Q416,276 404,320ZM204,320L322,320Q331,282 344.5,246.5Q358,211 376,178Q320,196 276.5,233Q233,270 204,320Z"/></svg>',
  };

  const state = {
    input: null,
    field: null,
    layer: "letters",
    shift: false,
    caps: false,
    lastShiftTap: 0,
    open: false,
    root: null,
    rows: null,
    stripMain: null,
    shiftKey: null,
    keyButtons: [],
    pointerTarget: null,
    touchGesture: null,
    hideTimer: null,
    internalEdit: false,
    // language
    preferredLang: "zh",
    lang: "en",
    langForced: false,
    // pinyin / kana composition
    pinyin: "",
    candidates: [],
    pageStart: 0,
    pageShown: 0,
    engine: null,
    enginePromise: null,
    dictLoading: false,
    dictFailed: false,
  };

  function readPreferredLang() {
    try {
      const stored = localStorage.getItem(PREFERRED_LANG_KEY);
      return LANG_CYCLE.includes(stored) ? stored : "zh";
    } catch (e) {
      return "zh";
    }
  }
  function savePreferredLang(lang) {
    try { localStorage.setItem(PREFERRED_LANG_KEY, lang); } catch (e) {}
  }
  state.preferredLang = readPreferredLang();

  function deepActiveElement() {
    let active = document.activeElement;
    while (active && active.shadowRoot && active.shadowRoot.activeElement) {
      active = active.shadowRoot.activeElement;
    }
    return active;
  }

  function isEditable(node) {
    if (!node || node.nodeType !== 1) return false;
    if (node.tagName === "TEXTAREA") return !node.disabled && !node.readOnly;
    if (node.tagName === "INPUT") {
      const type = String(node.type || "text").toLowerCase();
      if (!["text", "search", "url", "tel", "email", "password"].includes(type)) return false;
      return !node.disabled && !node.readOnly;
    }
    return Boolean(node.isContentEditable);
  }

  function firstEditableInPath(path) {
    for (const node of path || []) {
      if (isEditable(node)) return node;
    }
    return null;
  }

  function fieldOf(input) {
    if (!input) return null;
    try {
      const found = input.closest && input.closest("md-outlined-text-field, md-filled-text-field");
      if (found) return found;
    } catch (e) {}
    const root = input.getRootNode && input.getRootNode();
    if (root && root.host && root.host.matches &&
        root.host.matches("md-outlined-text-field, md-filled-text-field")) {
      return root.host;
    }
    return null;
  }

  function nativeInputOf(field) {
    if (!field || !field.shadowRoot) return null;
    return field.shadowRoot.querySelector("textarea, input");
  }

  function hasRect(node) {
    if (!node || !node.isConnected) return false;
    const r = node.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  // The lock screen can be opened over a dark wallpaper while the settings
  // window follows the OS colour scheme; read the actual CSS surface tone.
  function schemeIsLight() {
    const nodes = [document.body, document.documentElement];
    for (const node of nodes) {
      if (!node) continue;
      const value = getComputedStyle(node).getPropertyValue("--md-sys-color-surface").trim();
      const rgb = parseCssColor(value);
      if (rgb) return (rgb.r * 0.2126 + rgb.g * 0.7152 + rgb.b * 0.0722) > 128;
    }
    return !(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
  }
  function parseCssColor(value) {
    if (!value) return null;
    const hex = /^#([0-9a-f]{3,8})$/i.exec(value);
    if (hex) {
      let h = hex[1];
      if (h.length === 3 || h.length === 4) h = h.split("").map((c) => c + c).join("");
      if (h.length < 6) return null;
      return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16) };
    }
    const rgb = /^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i.exec(value);
    if (rgb) return { r: Number(rgb[1]), g: Number(rgb[2]), b: Number(rgb[3]) };
    return null;
  }
  function syncThemeClass() {
    if (!state.root) return;
    const light = schemeIsLight();
    state.root.classList.toggle("osk-light", light);
    state.root.classList.toggle("osk-dark", !light);
  }

  // AOSP keyboard height and key sizes are defined in dp, with special
  // resources for landscape / sw600dp / sw768dp.  The Windows renderer does
  // not have an Android density, so derive a device-appropriate dp scale from
  // the viewport: landscape keyboards are clamped to the 46 % maximum height
  // (config_max_keyboard_height), which is what removes the ultra-wide key
  // look on a 16:9 screen.  Portrait phones keep the smaller default height.
  function updateKeyboardMetrics() {
    if (!state.root) return;
    const vw = Math.max(1, window.innerWidth);
    const vh = Math.max(1, window.innerHeight);
    const landscape = vw > vh;
    const tablet = Math.min(vw, vh) >= 760;
    // values/config.xml, values-land, values-sw600dp and values-sw600dp-land.
    const heightDp = tablet
      ? (landscape ? 283.5 : 302.4)
      : (landscape ? 176 : 205.6);
    const stripDp = tablet ? 44 : (landscape ? 36 : 40);
    const stripMarginDp = tablet ? (landscape ? 180 : 54) : (landscape ? 54 : 36);
    let total = Math.round(vh * (landscape || tablet ? 0.46 : 0.34));
    total = Math.max(180, Math.min(total, Math.round(vh * 0.55)));
    const dpScale = total / heightDp;
    const rows = state.layer === "more" ? 5 : 4;
    const strip = Math.min(Math.round(stripDp * dpScale), Math.round(total * 0.25));
    const interior = total - strip;
    const gapRatio = rows === 5 ? 0.032 : 0.045;
    const gap = Math.max(3, Math.round(interior * gapRatio));
    const sidePad = tablet ? Math.round(vw * (landscape ? 0.04 : 0.02)) : 0;
    const baseWidth = Math.max(1, vw - sidePad * 2);
    // config_key_horizontal_gap_holo: values 1.739 %, values-land 1.020 %,
    // sw600dp 1.565 %, sw600dp-land 0.900 % (fraction of base width).
    const hGapRatio = tablet
      ? (landscape ? 0.009 : 0.01565)
      : (landscape ? 0.01020 : 0.01739);
    const hGap = Math.max(3, Math.round(baseWidth * hGapRatio));
    // config_keyboard_top/bottom_padding_holo, inherited by the You theme.
    const topRatio = tablet
      ? (landscape ? 0.030 : 0.02335)
      : (landscape ? 0.02727 : 0.02335);
    const bottomRatio = tablet
      ? (landscape ? 0.030 : 0.04)
      : (landscape ? 0.0 : 0.04669);
    const topPad = Math.round(interior * topRatio);
    const bottomPad = Math.round(interior * bottomRatio);
    const keyHeight = Math.max(26, Math.floor((interior - topPad - bottomPad - gap * (rows - 1)) / rows));
    const letterRatio = tablet ? 0.45 : 0.55;
    const labelRatio = tablet ? 0.32 : (landscape ? 0.40 : 0.34);
    const hintRatio = tablet ? 0.23 : (landscape ? 0.30 : 0.25);
    const radius = Math.max(6, Math.round(8 * dpScale));
    const iconSize = Math.max(14, Math.round(24 * dpScale));
    const suggestion = Math.max(12, Math.round(18 * dpScale));
    const suggestionMinWidth = Math.max(30, Math.round(44 * dpScale));
    const suggestionPad = Math.max(4, Math.round(6 * dpScale));
    const actionRadius = Math.round(120 * dpScale);
    const stripMargin = Math.max(sidePad, Math.min(Math.round(stripMarginDp * dpScale), Math.round(vw * 0.12)));
    const hintPadX = Math.max(1, Math.round(3 * dpScale));
    const hintPadY = Math.max(1, Math.round(1.5 * dpScale));
    const font = Math.max(14, Math.round(keyHeight * letterRatio));
    const hintFont = Math.max(10, Math.round(keyHeight * hintRatio));
    const style = state.root.style;
    style.setProperty("--osk-key-height", `${keyHeight}px`);
    style.setProperty("--osk-gap", `${gap}px`);
    style.setProperty("--osk-h-gap", `${hGap}px`);
    style.setProperty("--osk-top-pad", `${topPad}px`);
    style.setProperty("--osk-bottom-pad", `${bottomPad}px`);
    style.setProperty("--osk-radius", `${radius}px`);
    style.setProperty("--osk-action-radius", `${actionRadius}px`);
    style.setProperty("--osk-strip-height", `${strip}px`);
    style.setProperty("--osk-strip-pad", `${stripMargin}px`);
    style.setProperty("--osk-side-pad", `${sidePad}px`);
    style.setProperty("--osk-font-size", `${font}px`);
    style.setProperty("--osk-hint-font-size", `${hintFont}px`);
    style.setProperty("--osk-hint-pad-x", `${hintPadX}px`);
    style.setProperty("--osk-hint-pad-y", `${hintPadY}px`);
    style.setProperty("--osk-label-factor", String(labelRatio / letterRatio));
    style.setProperty("--osk-suggestion-size", `${suggestion}px`);
    style.setProperty("--osk-suggestion-min-width", `${suggestionMinWidth}px`);
    style.setProperty("--osk-suggestion-pad", `${suggestionPad}px`);
    style.setProperty("--osk-icon-size", `${iconSize}px`);
  }

  function fieldForcesEnglish(field, input) {
    const host = field || input;
    const id = String((host && host.id) || (input && input.id) || "").toLowerCase();
    if (id === "conn-url" || id === "wp-url" || id === "conn-password") return true;
    const type = String((input && input.getAttribute && input.getAttribute("type")) ||
      (host && host.getAttribute && host.getAttribute("type")) || "text").toLowerCase();
    if (["password", "email", "url", "tel", "number"].includes(type)) return true;
    const mode = String((input && input.getAttribute && input.getAttribute("inputmode")) ||
      (host && host.getAttribute && host.getAttribute("inputmode")) || "").toLowerCase();
    return ["numeric", "decimal", "tel", "email", "url"].includes(mode);
  }

  function keyboardHeight() {
    return state.root ? Math.round(state.root.getBoundingClientRect().height) : 0;
  }
  function syncHeight() {
    if (!state.open) return;
    document.documentElement.style.setProperty("--osk-height", `${keyboardHeight()}px`);
  }
  function isOpen() { return state.open; }

  function isFieldUsable(input) {
    if (!input || !input.isConnected) return false;
    if (input.disabled || input.readOnly) return false;
    const field = fieldOf(input);
    if (field && !hasRect(field)) return false;
    if (!field && !hasRect(input)) return false;
    return true;
  }

  function allowsAutoShift(input) {
    if (state.lang !== "en" || !input) return false;
    if (input.tagName === "TEXTAREA") return true;
    const type = String(input.type || "text").toLowerCase();
    if (type === "password" || type === "email" || type === "url" || type === "tel") return false;
    const mode = String(input.getAttribute("inputmode") || "").toLowerCase();
    return mode !== "numeric" && mode !== "decimal" && mode !== "tel";
  }

  function caretOf(input) {
    if (!input) return 0;
    if (typeof input.selectionStart === "number") return input.selectionStart;
    return String(input.value || "").length;
  }

  function contextNeedsShift(input) {
    if (!allowsAutoShift(input)) return false;
    const value = String(input.value || "");
    let i = Math.min(caretOf(input), value.length) - 1;
    while (i >= 0 && /\s/.test(value[i])) i -= 1;
    if (i < 0) return true;
    return ".!?".includes(value[i]);
  }

  function updateShiftVisual() {
    if (!state.shiftKey) return;
    state.shiftKey.classList.toggle("on", state.shift || state.caps);
    state.shiftKey.classList.toggle("caps", state.caps);
    state.shiftKey.setAttribute("aria-pressed", state.caps ? "true" : "false");
    state.shiftKey.setAttribute("aria-label", state.caps ? "大写锁定" : "大写");
  }
  function syncShiftFromContext() {
    if (!state.open) return;
    if (state.lang !== "en") {
      state.shift = state.caps;
    } else {
      state.shift = state.caps || contextNeedsShift(state.input);
    }
    updateShiftVisual();
  }

  function ensureInput() {
    if (!isOpen() || !isFieldUsable(state.input)) {
      hide();
      return null;
    }
    return state.input;
  }

  function dispatchInput(input, inputType, data) {
    try {
      input.dispatchEvent(new InputEvent("input", {
        bubbles: true, composed: true,
        inputType: inputType || "insertText",
        data: data == null ? null : String(data),
      }));
    } catch (e) {
      input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    }
  }

  function withInternalEdit(fn) {
    state.internalEdit = true;
    try { return fn(); } finally { state.internalEdit = false; }
  }

  function insertText(text) {
    const input = ensureInput();
    if (!input || !text) return;
    withInternalEdit(() => {
      if (input.isContentEditable) {
        try {
          if (deepActiveElement() !== input) input.focus({ preventScroll: true });
          document.execCommand("insertText", false, text);
        } catch (e) {}
        return;
      }
      const value = String(input.value || "");
      const start = typeof input.selectionStart === "number" ? input.selectionStart : value.length;
      const end = typeof input.selectionEnd === "number" ? input.selectionEnd : value.length;
      try {
        if (typeof input.setRangeText === "function" && typeof input.selectionStart === "number") {
          input.setRangeText(text, start, end, "end");
        } else {
          input.value = value.slice(0, start) + text + value.slice(end);
        }
      } catch (e) {
        input.value = value + text;
      }
      dispatchInput(input, "insertText", text);
    });
    syncShiftFromContext();
  }

  function deleteBackward() {
    const input = ensureInput();
    if (!input) return;
    withInternalEdit(() => {
      if (input.isContentEditable) {
        try {
          if (deepActiveElement() !== input) input.focus({ preventScroll: true });
          document.execCommand("delete");
        } catch (e) {}
        return;
      }
      const value = String(input.value || "");
      if (typeof input.selectionStart !== "number") {
        if (value) input.value = value.slice(0, -1);
      } else {
        const start = input.selectionStart;
        const end = input.selectionEnd;
        if (end > start) {
          try { input.setRangeText("", start, end, "end"); } catch (e) { input.value = value.slice(0, start) + value.slice(end); }
        } else if (start > 0) {
          let from = start - 1;
          const code = value.charCodeAt(from);
          if (from > 0 && code >= 0xDC00 && code <= 0xDFFF) {
            const high = value.charCodeAt(from - 1);
            if (high >= 0xD800 && high <= 0xDBFF) from -= 1;
          }
          try { input.setRangeText("", from, start, "end"); } catch (e) { input.value = value.slice(0, from) + value.slice(start); }
        } else {
          return;
        }
      }
      dispatchInput(input, "deleteContentBackward", null);
    });
    syncShiftFromContext();
  }

  function submitEnter() {
    const input = ensureInput();
    if (!input) return;
    if (input.tagName === "TEXTAREA" || input.isContentEditable) {
      insertText("\n");
      return;
    }
    const event = new KeyboardEvent("keydown", {
      key: "Enter", code: "Enter", keyCode: 13, which: 13,
      bubbles: true, cancelable: true, composed: true,
    });
    const allowed = input.dispatchEvent(event);
    if (allowed) {
      input.dispatchEvent(new KeyboardEvent("keyup", {
        key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, composed: true,
      }));
      try { input.blur(); } catch (e) {}
    }
  }

  // ------------------------------------------------------------ pinyin engine
  function loadDictionaryScript() {
    return new Promise((resolve, reject) => {
      if (window.ILockPinyinDict) { resolve(window.ILockPinyinDict); return; }
      const script = document.createElement("script");
      script.src = "vendor/pinyin-ime-dict.js";
      script.async = true;
      script.onload = () => {
        if (window.ILockPinyinDict) resolve(window.ILockPinyinDict);
        else reject(new Error("pinyin dictionary did not initialise"));
      };
      script.onerror = () => reject(new Error("pinyin dictionary failed to load"));
      document.head.append(script);
    });
  }

  function ensurePinyinEngine() {
    if (state.engine) return Promise.resolve(state.engine);
    if (state.enginePromise) return state.enginePromise;
    state.dictLoading = true;
    state.dictFailed = false;
    renderStrip();
    state.enginePromise = (async () => {
      if (typeof window.ILockPinyinEngine !== "function") {
        throw new Error("pinyin engine is missing");
      }
      const dict = await loadDictionaryScript();
      state.engine = window.ILockPinyinEngine(dict);
      state.dictLoading = false;
      state.dictFailed = false;
      return state.engine;
    })().catch((err) => {
      state.enginePromise = null;
      state.dictLoading = false;
      state.dictFailed = true;
      renderStrip();
      throw err;
    });
    return state.enginePromise;
  }

  function toKatakana(text) {
    let out = "";
    for (const ch of text) {
      const code = ch.charCodeAt(0);
      out += (code >= 0x3041 && code <= 0x3096) ? String.fromCharCode(code + 0x60) : ch;
    }
    return out;
  }

  // Greedy left-to-right conversion; the tail that cannot be converted yet
  // (a trailing consonant, "x", "l", "sh"...) is returned as `rest` so the
  // next key press can complete it.
  function convertRomaji(text) {
    let out = "";
    let i = 0;
    while (i < text.length) {
      const rest = text.slice(i);
      const c0 = rest[0];
      if (c0 === "n") {
        if (rest.length === 1) { out += "ん"; i += 1; continue; }
        const next = rest[1];
        if (next === "'") { out += "ん"; i += 2; continue; }
        if (!"aiueoy".includes(next)) { out += "ん"; i += 1; continue; }
      } else if (rest.length >= 2 && rest[1] === c0 && "bcdfghjkmpqrstvz".includes(c0)) {
        out += "っ";
        i += 1;
        continue;
      }
      let matched = "";
      for (let len = Math.min(4, rest.length); len >= 1; len--) {
        if (Object.prototype.hasOwnProperty.call(ROMAJI, rest.slice(0, len))) {
          matched = rest.slice(0, len);
          break;
        }
      }
      if (!matched) break;
      out += ROMAJI[matched];
      i += matched.length;
    }
    return { kana: out, rest: text.slice(i) };
  }

  function updateCandidates() {
    if (!state.pinyin || (state.lang !== "zh" && state.lang !== "ja")) {
      state.candidates = [];
      state.pageStart = 0;
      renderStrip();
      return;
    }
    if (state.lang === "ja") {
      const conv = convertRomaji(state.pinyin);
      if (conv.kana) {
        state.candidates = [
          { word: conv.kana + conv.rest },
          { word: toKatakana(conv.kana) + conv.rest },
        ];
      } else {
        state.candidates = [];
      }
      if (state.pageStart >= state.candidates.length) state.pageStart = 0;
      renderStrip();
      return;
    }
    if (!state.engine) {
      state.candidates = [];
      state.pageStart = 0;
      ensurePinyinEngine().then(() => {
        if (state.open && state.lang === "zh" && state.pinyin) updateCandidates();
      }).catch(() => {});
      renderStrip();
      return;
    }
    const result = state.engine.getCandidates(state.pinyin);
    state.candidates = (result && Array.isArray(result.candidates)) ? result.candidates : [];
    if (state.pageStart >= state.candidates.length) state.pageStart = 0;
    renderStrip();
  }

  function clearComposition() {
    state.pinyin = "";
    state.candidates = [];
    state.pageStart = 0;
    renderStrip();
  }

  function commitRawComposition() {
    if (!state.pinyin) return;
    const raw = state.pinyin;
    state.pinyin = "";
    state.candidates = [];
    state.pageStart = 0;
    insertText(raw);
    renderStrip();
  }

  function selectCandidate(item) {
    if (!item || !item.word || !state.pinyin) return;
    if (state.lang === "ja") {
      insertText(item.word);
      state.pinyin = "";
      state.candidates = [];
      state.pageStart = 0;
      renderStrip();
      return;
    }
    const consumed = state.engine
      ? state.engine.computeMatchedLength(item.word, state.pinyin, item.matchedLength || 0)
      : (item.matchedLength || 0);
    insertText(item.word);
    let remaining = state.pinyin.slice(Math.max(0, consumed));
    if (remaining.startsWith("'")) remaining = remaining.slice(1);
    state.pinyin = remaining;
    state.pageStart = 0;
    updateCandidates();
  }

  function selectFirstCandidate() {
    if (state.candidates.length) {
      selectCandidate(state.candidates[0]);
      return true;
    }
    if (state.pinyin) {
      commitRawComposition();
      return true;
    }
    return false;
  }

  function flushCompositionForPunctuation() {
    if (!state.pinyin) return;
    if (state.lang === "ja") {
      if (state.candidates.length) insertText(state.candidates[0].word);
      else {
        const conv = convertRomaji(state.pinyin);
        insertText(conv.kana + conv.rest);
      }
    } else if (state.candidates.length) {
      insertText(state.candidates[0].word);
    } else {
      insertText(state.pinyin);
    }
    state.pinyin = "";
    state.candidates = [];
    state.pageStart = 0;
    renderStrip();
  }

  function chinesePunctuation(ch) {
    return ({ ",": "，", ".": "。", "?": "？", "!": "！", ":": "：", ";": "；" })[ch] || ch;
  }
  function japanesePunctuation(ch) {
    return ({ ",": "、", ".": "。", "?": "？", "!": "！", ":": "：", ";": "；" })[ch] || ch;
  }
  // Key caps mirror what the key will insert so Chinese/Japanese mode never
  // shows a half-width "," or "." while typing full-width punctuation.
  function displaySymbol(ch) {
    if (state.lang === "zh") return chinesePunctuation(ch);
    if (state.lang === "ja") return japanesePunctuation(ch);
    return ch;
  }

  function handleLetter(ch) {
    if (state.lang === "ja") {
      if (state.pinyin.length >= MAX_PINYIN) return;
      state.pinyin += String(ch).toLowerCase();
      state.pageStart = 0;
      updateCandidates();
      return;
    }
    if (state.lang === "zh" && !(state.shift || state.caps)) {
      if (state.pinyin.length >= MAX_PINYIN) return;
      state.pinyin += String(ch).toLowerCase();
      state.pageStart = 0;
      updateCandidates();
      return;
    }
    if (state.lang === "zh") {
      // Shift in pinyin mode is a one-word English escape, matching the
      // common Android pinyin keyboard behaviour.
      flushCompositionForPunctuation();
      insertText(String(ch).toUpperCase());
      state.shift = state.caps;
      updateShiftVisual();
      return;
    }
    insertText((state.shift || state.caps) ? String(ch).toUpperCase() : ch);
  }

  function handleSymbolChar(ch) {
    if (state.lang === "ja") {
      // "-" is the chōonpu (long vowel mark) in kana input; keep it inside
      // the romaji buffer so "kohi-" converts to "こひー" as a whole.
      if (ch === "-") {
        if (state.pinyin) {
          if (state.pinyin.length < MAX_PINYIN) {
            state.pinyin += "-";
            state.pageStart = 0;
            updateCandidates();
          }
        } else {
          insertText("ー");
        }
        return;
      }
      flushCompositionForPunctuation();
      insertText(japanesePunctuation(ch));
      return;
    }
    if (state.lang === "zh") {
      flushCompositionForPunctuation();
      insertText(chinesePunctuation(ch));
      return;
    }
    insertText(ch);
  }

  function toggleLanguage() {
    if (state.langForced) return;
    const index = LANG_CYCLE.indexOf(state.lang);
    const next = LANG_CYCLE[(index + 1) % LANG_CYCLE.length];
    if (state.pinyin) {
      if (state.lang === "ja") {
        if (state.candidates.length) selectCandidate(state.candidates[0]);
        else commitRawComposition();
      } else {
        commitRawComposition();
      }
    }
    state.preferredLang = next;
    savePreferredLang(next);
    state.lang = next;
    state.caps = false;
    state.shift = false;
    syncShiftFromContext();
    state.lastShiftTap = 0;
    rebuild();
    renderStrip();
    refreshLangKey();
  }

  function refreshLangKey() {
    const key = state.rows && state.rows.querySelector(".osk-lang-key");
    if (!key) return;
    const label = `切换到${NEXT_LANG_SHORT[state.lang] || "英文"}`;
    key.setAttribute("aria-label", label);
    key.title = label;
  }

  let measureCtx = null;
  function measureText(text, fontSize) {
    if (!measureCtx) {
      try { measureCtx = document.createElement("canvas").getContext("2d"); } catch (e) { measureCtx = null; }
    }
    if (!measureCtx) return String(text).length * fontSize;
    measureCtx.font = `400 ${fontSize}px "Roboto", "Noto Sans SC", "Noto Sans CJK SC", system-ui, sans-serif`;
    return measureCtx.measureText(String(text)).width;
  }

  function rebuildStrip() {
    if (!state.stripMain) return;
    const strip = state.stripMain;
    strip.innerHTML = "";
    if (state.lang !== "zh" && state.lang !== "ja") return;
    const isZh = state.lang === "zh";
    if (isZh && state.dictLoading && !state.pinyin) {
      strip.append(el("span", { class: "osk-strip-status" }, "加载中…"));
      return;
    }
    if (isZh && state.dictFailed && !state.pinyin) {
      strip.append(el("span", { class: "osk-strip-status" }, "中文输入不可用"));
      return;
    }
    if (state.pinyin) {
      const preedit = el("span", { class: "osk-preedit", lang: "en" }, state.pinyin);
      strip.append(preedit);
      let used = preedit.getBoundingClientRect().width + 2;
      const total = state.candidates.length;
      if (state.pageStart >= total) state.pageStart = 0;
      const start = state.pageStart;
      if (start > 0) {
        const prev = el("button", {
          class: "osk-candidate-page", type: "button", "aria-label": "上一页候选词",
          onpointerdown: (e) => {
            e.preventDefault(); e.stopPropagation();
            state.pageStart = Math.max(0, state.pageStart - Math.max(1, state.pageShown || 1));
            rebuildStrip();
          },
        }, "‹");
        strip.append(prev);
        used += prev.getBoundingClientRect().width;
      }
      const cs = getComputedStyle(state.root);
      const fontSize = parseFloat(cs.getPropertyValue("--osk-suggestion-size")) || 18;
      const minWidth = parseFloat(cs.getPropertyValue("--osk-suggestion-min-width")) || 44;
      const pad = parseFloat(cs.getPropertyValue("--osk-suggestion-pad")) || 6;
      const pageWidth = fontSize * 1.8;
      const avail = Math.max(0, strip.clientWidth - used);
      const widths = [];
      let shown = 0;
      let sum = 0;
      for (let i = start; i < total; i++) {
        const w = Math.max(minWidth, measureText(state.candidates[i].word, fontSize) + pad * 2 + 3);
        if (shown > 0 && sum + w > avail) break;
        widths.push(w);
        sum += w;
        shown += 1;
      }
      if (start + shown < total) {
        while (shown > 1 && sum + pageWidth > avail) {
          shown -= 1;
          sum -= widths.pop();
        }
      }
      for (let i = 0; i < shown; i++) {
        const item = state.candidates[start + i];
        const button = el("button", {
          class: "osk-candidate", type: "button", "data-word": item.word,
          onpointerdown: (e) => { e.preventDefault(); e.stopPropagation(); selectCandidate(item); },
        }, item.word);
        button.style.flex = `1 1 ${widths[i].toFixed(1)}px`;
        button.style.minWidth = "0";
        strip.append(button);
      }
      state.pageShown = shown;
      if (start + shown < total) {
        strip.append(el("button", {
          class: "osk-candidate-page", type: "button", "aria-label": "下一页候选词",
          onpointerdown: (e) => {
            e.preventDefault(); e.stopPropagation();
            state.pageStart = start + Math.max(1, shown);
            rebuildStrip();
          },
        }, "…"));
      }
      if (isZh && !total && state.dictLoading) {
        strip.append(el("span", { class: "osk-strip-status" }, "加载中…"));
      } else if (isZh && !total && state.dictFailed) {
        strip.append(el("span", { class: "osk-strip-status" }, "中文输入不可用"));
      }
      return;
    }
    // SuggestionStripView reserves three slots with two dividers even when
    // the input method has nothing to suggest (phone screenshot).
    for (let i = 0; i < 3; i++) {
      strip.append(el("span", { class: "osk-empty-slot", "aria-hidden": "true" }));
    }
  }
  function renderStrip() { rebuildStrip(); }
  // ------------------------------------------------------------ key building
  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [key, value] of Object.entries(attrs)) {
        if (value === null || value === undefined || value === false) continue;
        if (key === "class") node.className = value;
        else if (key === "dataset") Object.assign(node.dataset, value);
        else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2).toLowerCase(), value);
        else if (key === "hidden") node.hidden = Boolean(value);
        else node.setAttribute(key, String(value));
      }
    }
    for (const child of children) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  function keyCharacter(opts) {
    const base = opts.char || opts.label || "";
    if (opts.letter) return (state.shift || state.caps) ? base.toUpperCase() : base;
    return base;
  }

  function clearKeyState(key) {
    if (!key) return;
    key.classList.remove("pressed", "longpress");
    if (key._longPressTimer) { clearTimeout(key._longPressTimer); key._longPressTimer = null; }
    if (key._repeatTimer) { clearTimeout(key._repeatTimer); key._repeatTimer = null; }
  }

  function onKeyPointerDown(event, key, opts) {
    if (event.button !== 0 && event.pointerType === "mouse") return;
    event.preventDefault();
    if (!ensureInput()) return;
    try { key.setPointerCapture(event.pointerId); } catch (e) {}
    key.classList.add("pressed");
    if (opts.letter || opts.char !== undefined) {
      key.dataset.popup = keyCharacter(opts);
    } else {
      delete key.dataset.popup;
    }
    delete key.dataset.longPressed;

    if (opts.action === "language") {
      toggleLanguage();
      key.classList.remove("pressed");
      return;
    }
    if (opts.action === "shift") {
      const now = performance.now();
      if (now - state.lastShiftTap < 320) {
        state.caps = !state.caps;
        state.shift = state.caps;
      } else {
        state.caps = false;
        state.shift = !state.shift;
      }
      state.lastShiftTap = now;
      updateShiftVisual();
      key.classList.remove("pressed");
      return;
    }
    if (opts.action === "layer") {
      state.layer = opts.target || "letters";
      state.shift = state.lang !== "en" ? state.caps : (state.caps || contextNeedsShift(state.input));
      rebuild();
      return;
    }
    if (opts.action === "backspace") {
      backspaceAction();
      const repeat = () => {
        backspaceAction();
        key._repeatTimer = setTimeout(repeat, 55);
      };
      key._repeatTimer = setTimeout(repeat, 420);
      return;
    }
    if (opts.action === "enter") {
      if (state.lang === "ja" && state.pinyin) {
        if (state.candidates.length) selectCandidate(state.candidates[0]);
        else commitRawComposition();
      } else if (state.lang === "zh" && state.pinyin) commitRawComposition();
      else if (state.lang === "zh" && state.candidates.length) selectFirstCandidate();
      else submitEnter();
      return;
    }
    if (opts.action === "space") {
      if ((state.lang === "zh" || state.lang === "ja") && state.pinyin) {
        selectFirstCandidate();
      } else {
        insertText(" ");
      }
      return;
    }

    // Letter and symbol keys with a long-press alternate wait for pointerup,
    // so holding the key can choose the alternate.
    if (opts.alt) {
      key._longPressTimer = setTimeout(() => {
        key._longPressTimer = null;
        key.classList.add("longpress");
        key.dataset.popup = opts.alt;
        key.dataset.longPressed = "1";
      }, 380);
      return;
    }
    if (opts.letter) handleLetter(opts.char);
    else if (opts.char !== undefined) handleSymbolChar(opts.char);
  }

  function onKeyPointerUp(event, key, opts) {
    event.preventDefault();
    const wasLongPress = key.dataset.longPressed === "1";
    clearKeyState(key);
    if (opts.alt) {
      if (wasLongPress) handleSymbolChar(opts.alt);
      else if (opts.letter) handleLetter(opts.char);
      else handleSymbolChar(opts.char);
    }
    key.classList.remove("pressed", "longpress");
    delete key.dataset.longPressed;
  }

  function onKeyPointerCancel(key) {
    clearKeyState(key);
    key.classList.remove("pressed", "longpress");
    delete key.dataset.longPressed;
  }

  function backspaceAction() {
    if ((state.lang === "zh" || state.lang === "ja") && state.pinyin) {
      state.pinyin = state.pinyin.slice(0, -1);
      state.pageStart = 0;
      updateCandidates();
      return;
    }
    deleteBackward();
  }

  function makeKey(opts) {
    const key = document.createElement("button");
    key.type = "button";
    key.className = `osk-key${opts.cls ? ` ${opts.cls}` : ""}`;
    key.setAttribute("aria-label", opts.ariaLabel || opts.label || opts.char || "");
    key.style.flexGrow = String(opts.weight || 1);
    key.style.flexBasis = "0";
    if (opts.hint) {
      const hint = document.createElement("span");
      hint.className = "osk-hint";
      hint.setAttribute("aria-hidden", "true");
      hint.textContent = opts.hint;
      key.append(hint);
    }
    if (opts.html) {
      key.innerHTML = opts.html;
    } else {
      const label = document.createElement("span");
      label.className = "osk-label";
      label.textContent = opts.label || opts.char || "";
      key.append(label);
    }
    key.dataset.key = opts.action || "char";
    if (opts.char !== null && opts.char !== undefined) key.dataset.char = opts.char;
    if (opts.alt) key.dataset.alt = opts.alt;
    key.addEventListener("pointerdown", (event) => onKeyPointerDown(event, key, opts));
    key.addEventListener("pointerup", (event) => onKeyPointerUp(event, key, opts));
    key.addEventListener("pointercancel", () => onKeyPointerCancel(key));
    key.addEventListener("lostpointercapture", () => onKeyPointerCancel(key));
    state.keyButtons.push(key);
    return key;
  }

  function enterIcon() {
    // LineageOS uses done_key for single-line fields and enter_key for
    // multi-line fields. Our text fields behave the same way.
    return state.input && (state.input.tagName === "TEXTAREA" || state.input.isContentEditable)
      ? ICONS.return : ICONS.done;
  }

  function makeLangKey() {
    const label = `切换到${NEXT_LANG_SHORT[state.lang] || "英文"}`;
    return makeKey({
      action: "language", cls: "osk-lang-key", html: ICONS.globe,
      weight: 1, ariaLabel: label,
    });
  }

  function makeSpaceKey(weight) {
    const lang = LANG_LABELS[state.lang] || "";
    return makeKey({
      action: "space", cls: "osk-space", label: lang, weight,
      ariaLabel: lang ? `空格，${lang}` : "空格",
    });
  }

  // Chinese/Japanese modes type full-width punctuation, so show that form on
  // the key cap instead of the half-width ASCII character.
  function symbolKey(ch) {
    const shown = displaySymbol(ch);
    return makeKey({ char: ch, label: shown, ariaLabel: shown });
  }

  function rebuild() {
    if (!state.rows) return;
    updateKeyboardMetrics();
    state.rows.innerHTML = "";
    state.keyButtons = [];
    state.shiftKey = null;

    const row = (children, cls) => {
      const node = document.createElement("div");
      node.className = `osk-row${cls ? ` ${cls}` : ""}`;
      for (const child of children) node.append(child);
      state.rows.append(node);
      return node;
    };
    const letterKeys = (chars) => chars.map((ch) => makeKey({
      char: ch, letter: true, label: ch.toUpperCase(),
      hint: ROW_HINTS[ch], alt: ROW_ALTS[ch],
    }));

    if (state.layer === "letters") {
      row(letterKeys(LETTER_ROWS[0]));
      row(letterKeys(LETTER_ROWS[1]), "osk-row-middle");
      row([
        makeKey({ action: "shift", cls: "osk-shift osk-fn", html: ICONS.shift + ICONS.shiftLocked, weight: 1.5, ariaLabel: "大写" }),
        ...letterKeys(LETTER_ROWS[2]),
        makeKey({ action: "backspace", cls: "osk-fn", html: ICONS.backspace, weight: 1.5, ariaLabel: "删除" }),
      ]);
      const bottom = [
        makeKey({ action: "layer", target: "symbols", cls: "osk-fn", label: "?123", weight: 1.5 }),
        symbolKey(","),
      ];
      // key_space_5kw.xml: with language switching the globe key takes 10 %
      // and the spacebar becomes 40 %; without it the spacebar is 50 %.
      if (!state.langForced) bottom.push(makeLangKey());
      bottom.push(
        makeSpaceKey(state.langForced ? 5 : 4),
        symbolKey("."),
        makeKey({ action: "enter", cls: "osk-enter", html: enterIcon(), weight: 1.5, ariaLabel: "换行" })
      );
      row(bottom);
    } else if (state.layer === "symbols") {
      row(SYMBOL_ROWS[0].map((ch) => symbolKey(ch)));
      row(SYMBOL_ROWS[1].map((ch) => symbolKey(ch)), "osk-row-middle");
      row([
        makeKey({ action: "layer", target: "more", cls: "osk-fn", label: "= <", weight: 1.5, ariaLabel: "更多符号" }),
        ...SYMBOL_ROWS[2].map((ch) => symbolKey(ch)),
        makeKey({ action: "backspace", cls: "osk-fn", html: ICONS.backspace, weight: 1.5, ariaLabel: "删除" }),
      ]);
      row([
        makeKey({ action: "layer", target: "letters", cls: "osk-fn", label: "ABC", weight: 1.5 }),
        symbolKey(SYMBOL_BOTTOM[0]),
        symbolKey(SYMBOL_BOTTOM[1]),
        makeSpaceKey(3),
        symbolKey(SYMBOL_BOTTOM[3]),
        symbolKey(SYMBOL_BOTTOM[4]),
        makeKey({ action: "enter", cls: "osk-enter", html: enterIcon(), weight: 1.5, ariaLabel: "换行" }),
      ]);
    } else {
      // More symbols (rows_symbols_shift.xml): number row + three shifted rows.
      row(SYMBOL_ROWS[0].map((ch) => symbolKey(ch)));
      row(MORE_SYMBOL_ROWS[0].map((ch) => symbolKey(ch)));
      row(MORE_SYMBOL_ROWS[1].map((ch) => symbolKey(ch)), "osk-row-middle");
      row([
        makeKey({ action: "layer", target: "symbols", cls: "osk-fn", label: "?123", weight: 1.5, ariaLabel: "符号" }),
        ...MORE_SYMBOL_ROWS[2].map((ch) => symbolKey(ch)),
        makeKey({ action: "backspace", cls: "osk-fn", html: ICONS.backspace, weight: 1.5, ariaLabel: "删除" }),
      ]);
      row([
        makeKey({ action: "layer", target: "letters", cls: "osk-fn", label: "ABC", weight: 1.5 }),
        symbolKey(","),
        symbolKey("<"),
        makeSpaceKey(3),
        symbolKey(">"),
        symbolKey("."),
        makeKey({ action: "enter", cls: "osk-enter", html: enterIcon(), weight: 1.5, ariaLabel: "换行" }),
      ]);
    }

    state.shiftKey = state.rows.querySelector(".osk-shift");
    updateShiftVisual();
  }

  function build() {
    const root = document.createElement("div");
    root.className = "osk";
    root.id = "ilock-osk";
    root.setAttribute("data-osk", "");
    root.setAttribute("role", "group");
    root.setAttribute("aria-label", "屏幕键盘");
    root.setAttribute("aria-hidden", "true");

    const strip = document.createElement("div");
    strip.className = "osk-strip";
    const stripMain = document.createElement("div");
    stripMain.className = "osk-strip-main";
    strip.append(stripMain);
    root.append(strip);

    const rows = document.createElement("div");
    rows.className = "osk-rows";
    root.append(rows);
    root.addEventListener("pointerdown", (event) => event.preventDefault());
    root.addEventListener("contextmenu", (event) => event.preventDefault());
    document.body.append(root);

    state.root = root;
    state.stripMain = stripMain;
    state.rows = rows;
    syncThemeClass();
    updateKeyboardMetrics();
    rebuild();
    renderStrip();
    if (typeof ResizeObserver === "function") {
      const observer = new ResizeObserver(() => { if (state.open) syncHeight(); });
      observer.observe(root);
    }
  }

  function buildIfNeeded() {
    if (!state.root && document.body) build();
  }

  function show(input) {
    if (!isEditable(input) || !input.isConnected) return;
    clearTimeout(state.hideTimer);
    state.hideTimer = null;
    const field = fieldOf(input);
    if (field && !hasRect(field)) return;
    if (state.open && state.input === input) {
      syncHeight();
      return;
    }
    state.input = input;
    state.field = field;
    state.langForced = fieldForcesEnglish(field, input);
    state.lang = state.langForced ? "en" : state.preferredLang;
    state.layer = "letters";
    state.caps = false;
    state.shift = state.lang !== "en" ? false : contextNeedsShift(input);
    state.pinyin = "";
    state.candidates = [];
    state.pageStart = 0;
    state.pageShown = 0;
    state.pointerTarget = null;
    syncThemeClass();
    updateKeyboardMetrics();
    rebuild();
    renderStrip();
    state.root.classList.add("open");
    state.root.setAttribute("aria-hidden", "false");
    state.open = true;
    document.body.classList.add("osk-open");
    requestAnimationFrame(() => {
      syncHeight();
      requestAnimationFrame(() => {
        if (!state.open) return;
        if (field && field.closest && !field.closest(".request-reason")) {
          try { field.scrollIntoView({ block: "center", behavior: "smooth" }); } catch (e) {}
        }
      });
    });
  }

  function scheduleHide() {
    clearTimeout(state.hideTimer);
    state.hideTimer = setTimeout(() => {
      state.hideTimer = null;
      if (state.open) hide();
    }, 120);
  }

  function hide() {
    clearTimeout(state.hideTimer);
    state.hideTimer = null;
    if (!state.root) return;
    state.root.classList.remove("open");
    state.root.setAttribute("aria-hidden", "true");
    state.open = false;
    state.input = null;
    state.field = null;
    state.pointerTarget = null;
    state.touchGesture = null;
    state.layer = "letters";
    state.pinyin = "";
    state.candidates = [];
    state.pageStart = 0;
    state.pageShown = 0;
    state.caps = false;
    state.shift = false;
    document.body.classList.remove("osk-open");
    document.documentElement.style.removeProperty("--osk-height");
  }

  function refresh() {
    if (!state.open) {
      buildIfNeeded();
      return;
    }
    syncThemeClass();
    updateKeyboardMetrics();
    rebuild();
    renderStrip();
  }

  // ------------------------------------------------------------ DOM events
  // On a touchscreen the keyboard opening resizes the page.  If that happens
  // while the finger is still down, the synthesized mousedown/click lands on
  // whatever moved under the finger (for example a dialog backdrop) and can
  // blur the field or dismiss the dialog.  Touch gestures therefore queue the
  // keyboard until the tap has fully finished; mouse/pen stay immediate.
  function queueTouchShow(input) {
    if (state.touchGesture) {
      state.touchGesture.pendingShow = input;
      state.touchGesture.deferHide = false;
      return;
    }
    show(input);
  }
  function requestHide() {
    if (state.touchGesture) {
      state.touchGesture.deferHide = true;
      return;
    }
    scheduleHide();
  }
  function finishTouchGesture(cancelled) {
    const gesture = state.touchGesture;
    if (!gesture) return;
    const settle = () => {
      if (state.touchGesture !== gesture) return;
      state.touchGesture = null;
      const pending = gesture.pendingShow;
      if (!cancelled && pending) { show(pending); return; }
      if (gesture.deferHide) scheduleHide();
    };
    if (cancelled) settle();
    else setTimeout(settle, 0);
  }

  document.addEventListener("pointerdown", (event) => {
    buildIfNeeded();
    const path = event.composedPath ? event.composedPath() : [];
    if (state.root && path.includes(state.root)) return;
    if (event.pointerType === "touch" && !state.touchGesture) {
      state.touchGesture = { pointerId: event.pointerId, pendingShow: null, deferHide: false };
    }
    const input = firstEditableInPath(path);
    if (input) {
      state.pointerTarget = { input, field: fieldOf(input), at: performance.now() };
      if (deepActiveElement() === input) queueTouchShow(input);
      return;
    }
    const field = path.find((node) => node && node.matches &&
      node.matches("md-outlined-text-field, md-filled-text-field"));
    if (field) {
      state.pointerTarget = { input: null, field, at: performance.now() };
      const inner = nativeInputOf(field);
      if (inner && deepActiveElement() === inner) queueTouchShow(inner);
      return;
    }
    state.pointerTarget = null;
    if (state.open) requestHide();
  }, true);

  window.addEventListener("pointerup", (event) => {
    const gesture = state.touchGesture;
    if (!gesture || event.pointerId !== gesture.pointerId) return;
    finishTouchGesture(false);
  }, true);
  window.addEventListener("pointercancel", (event) => {
    const gesture = state.touchGesture;
    if (!gesture || event.pointerId !== gesture.pointerId) return;
    finishTouchGesture(true);
  }, true);

  document.addEventListener("focusin", (event) => {
    buildIfNeeded();
    const path = event.composedPath ? event.composedPath() : [event.target];
    const input = firstEditableInPath(path);
    if (!input) return;
    clearTimeout(state.hideTimer);
    state.hideTimer = null;
    const target = state.pointerTarget;
    const recent = target && performance.now() - target.at < 1000;
    const field = fieldOf(input);
    const matches = Boolean(recent) &&
      (target.input === input || (target.field && target.field === field));
    if (matches) {
      queueTouchShow(input);
    } else if (state.open && state.input === input) {
      if (state.touchGesture) state.touchGesture.deferHide = false;
    } else if (state.open && state.input !== input) {
      if (state.touchGesture) state.touchGesture.pendingShow = input;
      else hide();
    }
  }, true);

  document.addEventListener("focusout", () => {
    if (state.open) requestHide();
  }, true);

  document.addEventListener("input", (event) => {
    if (!state.open) return;
    const path = event.composedPath ? event.composedPath() : [event.target];
    const input = firstEditableInPath(path);
    if (input && input === state.input) {
      if (!state.internalEdit && state.pinyin) clearComposition();
      syncShiftFromContext();
    }
  }, true);

  window.addEventListener("resize", () => {
    if (!state.root) return;
    updateKeyboardMetrics();
    if (state.open) syncHeight();
  });
  window.addEventListener("blur", () => {
    if (state.open) hide();
  });

  buildIfNeeded();
  window.ILockOsk = { show, hide, isOpen, refresh, toggleLanguage };
})();
