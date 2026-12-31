"use strict";
/**
 * LineageOS 22 (AOSP LatinIME) style on-screen keyboard for the iLock
 * renderer windows. It is intentionally English-only for now.
 *
 * The lock screen runs with explorer.exe stopped, so the Windows touch
 * keyboard is unavailable there. This keyboard lives inside the same
 * Electron page as the text fields and appears when a pointer focuses an
 * editable field. Typing is done with real input events, so Material Web
 * text fields, the request-unlock reason box and the settings fields all
 * keep their normal value/validation behaviour.
 */
(() => {
  if (window.ILockOsk) return;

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
    a: "@", s: "#", d: "$", f: "%", g: "&", h: "-", j: "+", k: "(", l: ")",
    z: "*", x: '"', c: "'", v: ":", b: ";", n: "!", m: "?",
  };
  const SYMBOL_ROWS = [
    ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"],
    ["-", "/", ":", ";", "(", ")", "$", "&", "@", '"'],
    ["~", "!", "?", "'", "*", "#", "%"],
  ];
  const ICONS = {
    shift: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4.5 5.4 11h3.7v5.7h5.8V11h3.7L12 4.5ZM6.5 18.5h11V21h-11v-2.5Z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>',
    backspace: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M22 3H7c-.69 0-1.23.35-1.59.88L0 12l5.41 8.11C5.77 20.65 6.31 21 7 21h15c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2Zm-3.41 12.59L17 17.17 14 14.17l-3 3-1.41-1.41L12.17 12.76 9.17 9.76l1.41-1.41L13.59 11.35 16.59 8.35l1.41 1.41-3 3 3 3Z" fill="currentColor"/></svg>',
    check: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41L9 16.17Z" fill="currentColor"/></svg>',
    enter: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 7v4H7.83l3.58 3.59L10 16l-6-6 6-6 1.41 1.41L7.83 9H21V7h-2Z" fill="currentColor"/></svg>',
    hide: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7.41 8.59 12 13.17l4.59-4.58L18 10l-6 6-6-6 1.41-1.41Z" fill="currentColor"/></svg>',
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
    shiftKey: null,
    layerKey: null,
    keyButtons: [],
    pointerTarget: null,
    hideTimer: null,
  };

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
    if (!input || !input.closest) return null;
    return input.closest("md-outlined-text-field, md-filled-text-field");
  }

  function nativeInputOf(field) {
    if (!field) return null;
    if (!field.shadowRoot) return null;
    return field.shadowRoot.querySelector("textarea, input");
  }

  function hasRect(node) {
    if (!node || !node.isConnected) return false;
    const r = node.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function keyboardHeight() {
    return state.root ? Math.round(state.root.getBoundingClientRect().height) : 0;
  }

  function syncHeight() {
    if (!state.open) return;
    const height = keyboardHeight();
    document.documentElement.style.setProperty("--osk-height", `${height}px`);
  }

  function isOpen() {
    return state.open;
  }

  function isFieldUsable(input) {
    if (!input || !input.isConnected) return false;
    if (input.disabled || input.readOnly) return false;
    if (state.field && !hasRect(state.field)) return false;
    if (!state.field && !hasRect(input)) return false;
    return true;
  }

  function allowsAutoShift(input) {
    if (!input) return false;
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
    state.shiftKey.classList.toggle("on", state.shift);
    state.shiftKey.classList.toggle("caps", state.caps);
    state.shiftKey.setAttribute("aria-pressed", state.caps ? "true" : "false");
    state.shiftKey.setAttribute("aria-label", state.caps ? "大写锁定" : "大写");
  }

  function syncShiftFromContext() {
    if (state.layer !== "letters") return;
    state.shift = state.caps || contextNeedsShift(state.input);
    updateShiftVisual();
  }

  function refreshLayerKey() {
    if (!state.layerKey) return;
    const symbols = state.layer === "symbols";
    state.layerKey.textContent = symbols ? "ABC" : "?123";
    state.layerKey.setAttribute("aria-label", symbols ? "字母" : "符号和数字");
  }

  function dispatchInput(input, inputType, data) {
    try {
      input.dispatchEvent(new InputEvent("input", {
        bubbles: true,
        composed: true,
        inputType: inputType || "insertText",
        data: data == null ? null : String(data),
      }));
    } catch (e) {
      input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    }
  }

  function ensureInput() {
    if (!isOpen() || !isFieldUsable(state.input)) {
      hide();
      return null;
    }
    return state.input;
  }

  function insertText(text) {
    const input = ensureInput();
    if (!input || !text) return;
    if (input.isContentEditable) {
      try {
        if (deepActiveElement() !== input) input.focus({ preventScroll: true });
        document.execCommand("insertText", false, text);
      } catch (e) {}
      syncShiftFromContext();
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
    syncShiftFromContext();
  }

  function deleteBackward() {
    const input = ensureInput();
    if (!input) return;
    if (input.isContentEditable) {
      try {
        if (deepActiveElement() !== input) input.focus({ preventScroll: true });
        document.execCommand("delete");
      } catch (e) {}
      syncShiftFromContext();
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
        // Keep surrogate pairs (emoji, etc.) together when deleting.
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
      key: "Enter",
      code: "Enter",
      keyCode: 13,
      which: 13,
      bubbles: true,
      cancelable: true,
      composed: true,
    });
    const allowed = input.dispatchEvent(event);
    if (allowed) {
      input.dispatchEvent(new KeyboardEvent("keyup", {
        key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, composed: true,
      }));
      try { input.blur(); } catch (e) {}
    }
  }

  function rebuild() {
    if (!state.rows) return;
    state.rows.innerHTML = "";
    state.keyButtons = [];
    state.shiftKey = null;
    state.layerKey = null;

    const makeKey = (opts) => {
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
      if (opts.char !== undefined && opts.char !== null) key.dataset.char = opts.char;
      if (opts.hint) key.dataset.popup = opts.letter ? (opts.label || opts.char || "") : (opts.char || opts.label || "");
      if (opts.alt) key.dataset.alt = opts.alt;

      key.addEventListener("pointerdown", (event) => onKeyPointerDown(event, key, opts));
      key.addEventListener("pointerup", (event) => onKeyPointerUp(event, key, opts));
      key.addEventListener("pointercancel", () => onKeyPointerCancel(key));
      key.addEventListener("lostpointercapture", () => onKeyPointerCancel(key));
      state.keyButtons.push(key);
      return key;
    };

    const row = (children, cls) => {
      const node = document.createElement("div");
      node.className = `osk-row${cls ? ` ${cls}` : ""}`;
      for (const child of children) node.append(child);
      state.rows.append(node);
      return node;
    };

    if (state.layer === "letters") {
      row(LETTER_ROWS[0].map((ch) => makeKey({
        char: ch, letter: true, label: ch.toUpperCase(), hint: ROW_HINTS[ch],
        alt: ROW_ALTS[ch],
      })));
      row(LETTER_ROWS[1].map((ch) => makeKey({
        char: ch, letter: true, label: ch.toUpperCase(), hint: ROW_HINTS[ch],
        alt: ROW_ALTS[ch],
      })), "osk-row-middle");
      row([
        makeKey({ action: "shift", cls: "osk-fn osk-shift", html: ICONS.shift, weight: 1.5, ariaLabel: "大写" }),
        ...LETTER_ROWS[2].map((ch) => makeKey({
          char: ch, letter: true, label: ch.toUpperCase(), hint: ROW_HINTS[ch],
          alt: ROW_ALTS[ch],
        })),
        makeKey({ action: "backspace", cls: "osk-fn", html: ICONS.backspace, weight: 1.5, ariaLabel: "删除" }),
      ]);
      row([
        makeKey({ action: "layer", cls: "osk-fn osk-layer", label: "?123", weight: 1.5 }),
        makeKey({ cls: "osk-fn", char: ",", label: ",", weight: 1 }),
        makeKey({ action: "space", cls: "osk-fn osk-space", label: " ", weight: 5, ariaLabel: "空格" }),
        makeKey({ cls: "osk-fn", char: ".", label: ".", weight: 1 }),
        makeKey({ action: "enter", cls: "osk-enter", html: state.input && state.input.tagName === "TEXTAREA" ? ICONS.enter : ICONS.check, weight: 1.5, ariaLabel: "换行" }),
      ]);
    } else {
      row(SYMBOL_ROWS[0].map((ch) => makeKey({ char: ch, label: ch })));
      row(SYMBOL_ROWS[1].map((ch) => makeKey({ char: ch, label: ch })));
      row([
        ...SYMBOL_ROWS[2].map((ch) => makeKey({ char: ch, label: ch })),
        makeKey({ action: "backspace", cls: "osk-fn", html: ICONS.backspace, weight: 1.5, ariaLabel: "删除" }),
      ]);
      row([
        makeKey({ action: "layer", cls: "osk-fn osk-layer", label: "ABC", weight: 1.5 }),
        makeKey({ cls: "osk-fn", char: ",", label: ",", weight: 1 }),
        makeKey({ action: "space", cls: "osk-fn osk-space", label: " ", weight: 5, ariaLabel: "空格" }),
        makeKey({ cls: "osk-fn", char: ".", label: ".", weight: 1 }),
        makeKey({ action: "enter", cls: "osk-enter", html: state.input && state.input.tagName === "TEXTAREA" ? ICONS.enter : ICONS.check, weight: 1.5, ariaLabel: "换行" }),
      ]);
    }

    state.shiftKey = state.rows.querySelector(".osk-shift");
    state.layerKey = state.rows.querySelector(".osk-layer");
    updateShiftVisual();
    refreshLayerKey();
  }

  function clearKeyState(key) {
    if (!key) return;
    key.classList.remove("pressed", "longpress");
    if (key._longPressTimer) { clearTimeout(key._longPressTimer); key._longPressTimer = null; }
    if (key._repeatTimer) { clearTimeout(key._repeatTimer); key._repeatTimer = null; }
    if (key.dataset.alt) key.dataset.popup = key.dataset.char || key.textContent || "";
    if (key._restorePopup) {
      key.dataset.popup = key._restorePopup;
      key._restorePopup = "";
    }
  }

  function keyCharacter(opts) {
    const base = opts.char || opts.label || "";
    if (opts.letter) return (state.shift || state.caps) ? base.toUpperCase() : base;
    return base;
  }

  function onKeyPointerDown(event, key, opts) {
    if (event.button !== 0 && event.pointerType === "mouse") return;
    event.preventDefault();
    if (!ensureInput()) return;
    try { key.setPointerCapture(event.pointerId); } catch (e) {}
    key.classList.add("pressed");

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
      return;
    }
    if (opts.action === "layer") {
      state.layer = state.layer === "letters" ? "symbols" : "letters";
      state.shift = state.caps || (state.layer === "letters" && contextNeedsShift(state.input));
      rebuild();
      return;
    }
    if (opts.action === "backspace") {
      deleteBackward();
      const repeat = () => {
        deleteBackward();
        key._repeatTimer = setTimeout(repeat, 55);
      };
      key._repeatTimer = setTimeout(repeat, 420);
      return;
    }
    if (opts.action === "enter") {
      submitEnter();
      return;
    }
    if (opts.action === "space") {
      insertText(" ");
      return;
    }

    // Letter/symbol keys with a long-press alternate wait for pointerup so
    // holding the key can select the alternate (shown on the key hints).
    if (opts.alt) {
      key._restorePopup = key.dataset.popup;
      key._longPressTimer = setTimeout(() => {
        key._longPressTimer = null;
        key.classList.add("longpress");
        key.dataset.popup = opts.alt;
        key.dataset.longPressed = "1";
      }, 380);
      return;
    }
    insertText(keyCharacter(opts));
  }

  function onKeyPointerUp(event, key, opts) {
    event.preventDefault();
    const wasLongPress = key.dataset.longPressed === "1";
    leadKeyRelease(key);
    if (opts.action === "char" || opts.action === undefined) {
      if (opts.alt) {
        if (wasLongPress) insertText(opts.alt);
        else insertText(keyCharacter(opts));
      }
      syncShiftFromContext();
    }
    key.classList.remove("pressed", "longpress");
    delete key.dataset.longPressed;
    if (opts.alt) key.dataset.popup = opts.char || opts.label || "";
  }

  function leadKeyRelease(key) {
    if (key._longPressTimer) { clearTimeout(key._longPressTimer); key._longPressTimer = null; }
    if (key._repeatTimer) { clearTimeout(key._repeatTimer); key._repeatTimer = null; }
  }

  function onKeyPointerCancel(key) {
    leadKeyRelease(key);
    key.classList.remove("pressed", "longpress");
    delete key.dataset.longPressed;
    if (key.dataset.alt) key.dataset.popup = key.dataset.char || "";
  }

  function build() {
    const root = document.createElement("div");
    root.className = "osk";
    root.id = "ilock-osk";
    root.setAttribute("data-osk", "");
    root.setAttribute("role", "group");
    root.setAttribute("aria-label", "屏幕键盘");
    root.setAttribute("aria-hidden", "true");
    const rows = document.createElement("div");
    rows.className = "osk-rows";
    root.append(rows);
    const bar = document.createElement("div");
    bar.className = "osk-bar";
    const hideKey = document.createElement("button");
    hideKey.type = "button";
    hideKey.className = "osk-hide";
    hideKey.setAttribute("aria-label", "收起键盘");
    hideKey.innerHTML = ICONS.hide;
    hideKey.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      hide();
    });
    bar.append(hideKey);
    root.append(bar);
    root.addEventListener("pointerdown", (event) => event.preventDefault());
    root.addEventListener("contextmenu", (event) => event.preventDefault());
    document.body.append(root);
    state.root = root;
    state.rows = rows;
    rebuild();
    if (typeof ResizeObserver === "function") {
      const observer = new ResizeObserver(() => {
        if (state.open) syncHeight();
      });
      observer.observe(root);
    }
  }

  function show(input) {
    if (!isEditable(input) || !input.isConnected) return;
    clearTimeout(state.hideTimer);
    state.hideTimer = null;
    state.pointerTarget = null;
    const field = fieldOf(input);
    if (field && !hasRect(field)) return;
    if (state.open && state.input === input) {
      syncHeight();
      return;
    }
    state.input = input;
    state.field = field;
    state.layer = "letters";
    state.caps = false;
    state.shift = contextNeedsShift(input);
    rebuild();
    state.root.classList.add("open");
    state.root.setAttribute("aria-hidden", "false");
    state.open = true;
    document.body.classList.add("osk-open");
    requestAnimationFrame(() => {
      syncHeight();
      requestAnimationFrame(() => {
        if (!state.open) return;
        if (state.field && state.field.closest && !state.field.closest(".request-reason")) {
          try { state.field.scrollIntoView({ block: "center", behavior: "smooth" }); } catch (e) {}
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
    state.layer = "letters";
    document.body.classList.remove("osk-open");
    document.documentElement.style.removeProperty("--osk-height");
  }

  function refresh() {
    if (!state.open) {
      buildIfNeeded();
      return;
    }
    rebuild();
  }

  function buildIfNeeded() {
    if (!state.root && document.body) build();
  }

  document.addEventListener("pointerdown", (event) => {
    buildIfNeeded();
    const path = event.composedPath ? event.composedPath() : [];
    if (state.root && path.includes(state.root)) return;
    const input = firstEditableInPath(path);
    if (input) {
      state.pointerTarget = { input, field: fieldOf(input), at: performance.now() };
      if (deepActiveElement() === input) show(input);
      return;
    }
    // A Material field's host/label can be tapped while its inner input is
    // already focused. Treat that as a tap on the field too.
    const field = path.find((node) => node && node.matches &&
      node.matches("md-outlined-text-field, md-filled-text-field"));
    if (field) {
      state.pointerTarget = { input: null, field, at: performance.now() };
      const inner = nativeInputOf(field);
      if (inner && deepActiveElement() === inner) show(inner);
      return;
    }
    state.pointerTarget = null;
    if (state.open) scheduleHide();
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
    const matches = Boolean(recent) && (target.input === input || (target.field && target.field === field));
    if (matches) {
      show(input);
    } else if (state.open && state.input !== input) {
      hide();
    }
  }, true);

  document.addEventListener("focusout", () => {
    if (state.open) scheduleHide();
  }, true);

  document.addEventListener("input", (event) => {
    if (!state.open) return;
    const path = event.composedPath ? event.composedPath() : [event.target];
    const input = firstEditableInPath(path);
    if (input && input === state.input) syncShiftFromContext();
  }, true);

  window.addEventListener("resize", () => {
    if (state.open) syncHeight();
  });
  window.addEventListener("blur", () => {
    if (state.open) hide();
  });

  buildIfNeeded();
  window.ILockOsk = { show, hide, isOpen, refresh };
})();
