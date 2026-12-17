/* ============================================================================
 * iLock · Material 3 Expressive dial time picker
 * ----------------------------------------------------------------------------
 * A 24-hour, two-mode time picker (hour ring -> minute ring) built on the
 * vendored @material/web components and the Compose M3E tokens. It replaces
 * the browser-native <input type="time"> control; no native form controls are
 * used for time entry. The value format is always ``HH:MM`` (00:00–23:59).
 * ========================================================================== */
(() => {
  "use strict";

  const TAG = "m3e-time-picker";
  if (customElements.get(TAG)) return;

  const pad = (n) => String(n).padStart(2, "0");
  const clampInt = (n, min, max) => Math.min(max, Math.max(min, n));

  function parseTime(raw) {
    const m = /^\s*(\d{1,2})\s*:\s*(\d{1,2})\s*$/.exec(String(raw == null ? "" : raw));
    if (!m) return "00:00";
    const h = clampInt(Number(m[1]) || 0, 0, 23);
    const min = clampInt(Number(m[2]) || 0, 0, 59);
    return `${pad(h)}:${pad(min)}`;
  }

  function button(label, className, kind = "md-text-button") {
    const node = document.createElement(kind);
    node.className = className;
    node.textContent = label;
    return node;
  }

  class M3eTimePicker extends HTMLElement {
    static get observedAttributes() { return ["value", "label", "disabled"]; }

    constructor() {
      super();
      this._value = "00:00";
      this._trigger = null;
      this._dialog = null;
    }

    get value() { return this._value; }
    set value(next) {
      const value = parseTime(next);
      this._value = value;
      if (this.getAttribute("value") !== value) this.setAttribute("value", value);
      this._sync();
    }
    get disabled() { return this.hasAttribute("disabled") && this.getAttribute("disabled") !== "false"; }
    set disabled(value) {
      if (value) this.setAttribute("disabled", "");
      else this.removeAttribute("disabled");
    }

    connectedCallback() {
      this._value = parseTime(this.getAttribute("value") || this._value);
      if (this._trigger) return;
      this.classList.add("m3e-time-field");
      const field = document.createElement("md-outlined-text-field");
      field.className = "m3e-time-input";
      field.setAttribute("label", this.getAttribute("label") || "");
      field.setAttribute("readonly", "");
      field.setAttribute("aria-haspopup", "dialog");
      field.setAttribute("title", "打开时间拨盘");
      const glyph = document.createElement("span");
      glyph.className = "mi mi-schedule";
      glyph.style.fontSize = "20px";
      glyph.setAttribute("slot", "trailing-icon");
      glyph.setAttribute("aria-hidden", "true");
      field.append(glyph);
      field.addEventListener("click", () => this._open());
      field.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        this._open();
      });
      this._trigger = field;
      this.append(field);
      this._sync();
    }

    disconnectedCallback() { this._close(); }

    attributeChangedCallback(name, _old, value) {
      if (name === "value") {
        this._value = parseTime(value);
        this._sync();
      } else if (name === "label") {
        if (this._trigger) this._trigger.setAttribute("label", value || "");
      } else if (name === "disabled") {
        this._sync();
      }
    }

    _sync() {
      if (!this._trigger) return;
      this._trigger.value = this._value;
      this._trigger.disabled = this.disabled;
    }

    _close() {
      if (!this._dialog) return;
      const dialog = this._dialog;
      this._dialog = null;
      try { if (dialog.open) dialog.close("cancel"); } catch (e) {}
      try { dialog.remove(); } catch (e) {}
    }

    _open() {
      if (this.disabled) return;
      this._close();
      let [hour, minute] = this._value.split(":").map(Number);
      let mode = "hour";
      let dragging = false;

      const dialog = document.createElement("md-dialog");
      dialog.className = "m3e-time-dialog";
      dialog.setAttribute("aria-label", `${this.getAttribute("label") || "选择时间"}拨盘`);

      const title = document.createElement("span");
      title.slot = "headline";
      title.className = "m3e-tp-title";
      title.textContent = this.getAttribute("label") || "选择时间";
      dialog.append(title);

      const body = document.createElement("div");
      body.slot = "content";
      body.className = "m3e-tp-body";

      const display = document.createElement("div");
      display.className = "m3e-tp-display";
      const hourPart = button(pad(hour), "m3e-tp-part");
      const colon = document.createElement("span");
      colon.className = "m3e-tp-colon";
      colon.textContent = ":";
      const minutePart = button(pad(minute), "m3e-tp-part");
      hourPart.setAttribute("aria-label", "选择小时");
      minutePart.setAttribute("aria-label", "选择分钟");
      display.append(hourPart, colon, minutePart);

      const caption = document.createElement("div");
      caption.className = "m3e-tp-caption";

      const face = document.createElement("div");
      face.className = "m3e-tp-face";
      face.setAttribute("role", "group");
      face.setAttribute("aria-label", "时间拨盘");
      const hand = document.createElement("div");
      hand.className = "m3e-tp-hand";
      hand.setAttribute("aria-hidden", "true");
      const hub = document.createElement("div");
      hub.className = "m3e-tp-hub";
      hub.setAttribute("aria-hidden", "true");
      face.append(hand, hub);

      body.append(display, caption, face);
      dialog.append(body);

      const actions = document.createElement("div");
      actions.slot = "actions";
      actions.className = "m3e-tp-actions";
      const cancel = button("取消", "m3e-tp-action");
      const ok = button("确定", "m3e-tp-action primary", "md-filled-tonal-button");
      actions.append(cancel, ok);
      dialog.append(actions);

      const buttons = [];
      function setHour(next) {
        hour = ((Number(next) % 24) + 24) % 24;
        paint();
      }
      function setMinute(next) {
        minute = ((Number(next) % 60) + 60) % 60;
        paint();
      }
      function setMode(next) {
        mode = next === "minute" ? "minute" : "hour";
        buildDial();
        paint();
      }
      function hourIsInner() { return hour === 0 || hour > 12; }

      function buildDial() {
        for (const b of buttons.splice(0)) b.remove();
        if (mode === "hour") {
          // Outer ring: 1–12. Inner ring: 00, 13–23 (the standard 24-hour dial).
          for (let h = 1; h <= 12; h++) addNumber(h, (h % 12) * 30, false);
          addNumber(0, 0, true);
          for (let h = 13; h <= 23; h++) addNumber(h, (h % 12) * 30, true);
        } else {
          // Minute ring: five-minute markers; the hand snaps to every minute.
          for (let m = 0; m < 60; m += 5) addNumber(m, m * 6, false);
        }
      }

      function addNumber(value, angle, inner) {
        const b = button(mode === "hour" ? (value === 0 ? "00" : String(value)) : pad(value), "m3e-tp-num");
        b.style.setProperty("--tp-angle", `${angle}deg`);
        b.style.setProperty("--tp-radius", inner ? "66px" : "100px");
        b.dataset.value = String(value);
        b.dataset.inner = inner ? "1" : "0";
        b.setAttribute("aria-label", mode === "hour" ? `${value} 时` : `${value} 分`);
        b.addEventListener("pointerdown", (event) => event.stopPropagation());
        b.addEventListener("click", (event) => {
          event.stopPropagation();
          if (mode === "hour") { setHour(value); setMode("minute"); }
          else setMinute(value);
        });
        buttons.push(b);
        face.append(b);
      }

      function paint() {
        hourPart.textContent = pad(hour);
        minutePart.textContent = pad(minute);
        hourPart.classList.toggle("active", mode === "hour");
        minutePart.classList.toggle("active", mode === "minute");
        caption.textContent = mode === "hour" ? "选择小时" : "选择分钟";
        const inner = mode === "hour" && hourIsInner();
        const angle = mode === "hour" ? (hour % 12) * 30 : minute * 6;
        hand.style.height = `${inner ? 66 : 100}px`;
        hand.style.transform = `rotate(${angle}deg)`;
        for (const b of buttons) {
          const value = Number(b.dataset.value);
          const sameRing = b.dataset.inner === (inner ? "1" : "0");
          const selected = mode === "hour" ? value === hour && sameRing : value === minute;
          b.classList.toggle("selected", selected);
          b.setAttribute("aria-pressed", selected ? "true" : "false");
        }
      }

      function pointInfo(event) {
        const rect = face.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const dx = event.clientX - cx;
        const dy = event.clientY - cy;
        let deg = Math.atan2(dx, -dy) * 180 / Math.PI;
        if (deg < 0) deg += 360;
        return { deg, dist: Math.hypot(dx, dy), radius: rect.width / 2 };
      }
      function selectAt(event) {
        const p = pointInfo(event);
        if (p.dist < 16) return;
        if (mode === "hour") {
          const idx = Math.round(p.deg / 30) % 12;
          const inner = p.dist < p.radius * 0.56;
          setHour(inner ? (idx === 0 ? 0 : 12 + idx) : (idx === 0 ? 12 : idx));
        } else {
          setMinute(Math.round(p.deg / 6) % 60);
        }
      }
      face.addEventListener("pointerdown", (event) => {
        if (event.button !== 0) return;
        dragging = true;
        try { face.setPointerCapture(event.pointerId); } catch (e) {}
        selectAt(event);
        event.preventDefault();
      });
      face.addEventListener("pointermove", (event) => { if (dragging) selectAt(event); });
      function endDrag(event) {
        if (!dragging) return;
        dragging = false;
        try { face.releasePointerCapture(event.pointerId); } catch (e) {}
        if (mode === "hour") setMode("minute");
      }
      face.addEventListener("pointerup", endDrag);
      face.addEventListener("pointercancel", endDrag);

      hourPart.addEventListener("click", () => setMode("hour"));
      minutePart.addEventListener("click", () => setMode("minute"));
      cancel.addEventListener("click", () => this._close());
      ok.addEventListener("click", () => {
        const next = `${pad(hour)}:${pad(minute)}`;
        const changed = next !== this._value;
        this._value = next;
        if (this.getAttribute("value") !== next) this.setAttribute("value", next);
        this._sync();
        this._close();
        if (changed) this.dispatchEvent(new CustomEvent("change", { bubbles: true, detail: { value: next } }));
      });
      dialog.addEventListener("closed", () => {
        if (this._dialog === dialog) this._dialog = null;
        if (dialog.isConnected) dialog.remove();
      });

      this._dialog = dialog;
      document.body.append(dialog);
      buildDial();
      paint();
      Promise.resolve(dialog.show()).catch(() => {});
    }
  }

  customElements.define(TAG, M3eTimePicker);
})();
