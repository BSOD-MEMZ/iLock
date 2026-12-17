"use strict";
/**
 * 所有锁定界面渲染页面共用的逻辑：时钟、壁纸、组件渲染。
 * 页面通过 window.ILockAppearance 选择实际渲染的内容：
 *   - lock.html   (锁屏)
 *   - preview.html (设置中的实时预览)
 */
(function (root) {
  const fmt = (n, w = 2) => String(n).padStart(w, "0");
  const WEEKDAYS = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];

  function formatTime(d, prefs) {
    const h = prefs.clock24 ? fmt(d.getHours()) : fmt(d.getHours() % 12 || 12);
    let out = `${h}:${fmt(d.getMinutes())}`;
    if (prefs.showSeconds) out += `:${fmt(d.getSeconds())}`;
    if (!prefs.clock24) out += d.getHours() < 12 ? " AM" : " PM";
    return out;
  }
  function formatDate(d) {
    return `${d.getMonth() + 1}月${d.getDate()}日 ${WEEKDAYS[d.getDay()]}`;
  }
  function clockParts(d, prefs) {
    const hours24 = d.getHours();
    return {
      hour: prefs.clock24 ? fmt(hours24) : String(hours24 % 12 || 12),
      minute: fmt(d.getMinutes()),
      second: fmt(d.getSeconds()),
      period: prefs.clock24 ? "" : (hours24 < 12 ? "AM" : "PM"),
      showSeconds: Boolean(prefs.showSeconds),
    };
  }
  function relativeTime(iso) {
    if (!iso) return "";
    const ms = new Date(iso).getTime() - Date.now();
    const abs = Math.abs(ms) / 1000;
    const suffix = ms >= 0 ? "后" : "前";
    if (abs < 60) return `${Math.floor(abs)} 秒${suffix}`;
    if (abs < 3600) return `${Math.floor(abs / 60)} 分钟${suffix}`;
    if (abs < 86400) { const h = Math.floor(abs / 3600), m = Math.floor((abs % 3600) / 60); return m ? `${h} 小时 ${m} 分钟${suffix}` : `${h} 小时${suffix}`; }
    return `${Math.floor(abs / 86400)} 天${suffix}`;
  }
  function timeLeft(iso) {
    if (!iso) return "";
    let sec = Math.floor((new Date(iso).getTime() - Date.now()) / 1000);
    if (sec <= 0) return "即将";
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    if (h) return `${h} 小时 ${m} 分钟`;
    if (m) return `${m} 分 ${fmt(s)} 秒`;
    return `${s} 秒`;
  }
  function fullTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (isNaN(d)) return "";
    const now = new Date();
    const day = d.toDateString() === now.toDateString() ? "今天" : `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
    return `${day} ${fmt(d.getHours())}:${fmt(d.getMinutes())}`;
  }

  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  };

  /** Apply a wallpaper preset or custom image to the given container/root. */
  function themeIsLight(prefs, presets) {
    if (prefs.theme === "dark") return false;
    if (prefs.theme === "light") return true;
    const wp = String(prefs.wallpaper || "");
    if (wp.startsWith("preset:")) return Boolean(presets.findWallpaper(wp.slice(7)).light);
    return false;
  }

  const seedCache = new Map();

  /**
   * Resolve the Material You (Monet) seed for the current prefs:
   *  - accent "monet"  -> the wallpaper's seed (curated for built-in gradients,
   *                       extracted from pixels by the main process for images)
   *  - fixed accent    -> that accent colour becomes the seed.
   * Returns both light and dark TonalSpot schemes from the official
   * material-color-utilities package, together with the active one.
   */
  async function resolveTheme(prefs, presets) {
    const monet = window.ILockMonet;
    if (!monet || typeof monet.schemeFromSeed !== "function") {
      throw new Error("Monet engine is not loaded");
    }
    const useMonet = !prefs.accent || prefs.accent === "monet";
    let seed = "#6750a4";
    let source = "fallback";
    if (!useMonet) {
      const accent = presets.findAccent(prefs.accent);
      seed = (accent && accent.color) || seed;
      source = "accent";
    } else {
      const wp = String(prefs.wallpaper || "");
      if (wp.startsWith("preset:")) {
        const wall = presets.findWallpaper(wp.slice(7));
        seed = wall.seed || seed;
        source = "preset";
      } else if (wp.startsWith("custom:")) {
        const cacheKey = `${wp}#${Number(prefs.wallpaperRev) || 0}`;
        if (seedCache.has(cacheKey)) {
          seed = seedCache.get(cacheKey);
        } else {
          let extracted = null;
          try {
            if (window.ILock && window.ILock.wallpaper && typeof window.ILock.wallpaper.monetSeed === "function") {
              const res = await window.ILock.wallpaper.monetSeed(wp);
              if (res && typeof res.seed === "string" && /^#[0-9a-f]{6}$/i.test(res.seed)) extracted = res.seed;
            }
          } catch (e) { /* fall through to the default seed */ }
          seed = extracted || presets.findWallpaper("aurora").seed || seed;
          seedCache.set(cacheKey, seed);
        }
        source = "image";
      }
    }
    const light = themeIsLight(prefs, presets);
    const lightScheme = monet.schemeFromSeed(seed, false);
    const darkScheme = monet.schemeFromSeed(seed, true);
    return {
      seed,
      source,
      useMonet,
      isLight: light,
      lightScheme,
      darkScheme,
      scheme: light ? lightScheme : darkScheme,
    };
  }

  function clearThemeCache() {
    seedCache.clear();
  }

  function applyWallpaper(rootEl, prefs, presets) {
    const wp = prefs.wallpaper || "preset:aurora";
    const bg = rootEl.querySelector(".wallpaper");
    const dim = rootEl.querySelector(".wallpaper-dim");
    if (!bg) return;
    let image = null, css = "";
    if (wp.startsWith("preset:")) {
      css = presets.findWallpaper(wp.slice(7)).css;
    } else if (wp.startsWith("custom:")) {
      const url = wp.slice(7);
      if (/^(https?:|file:|data:image\/)/i.test(url)) image = url;
    }
    bg.style.background = image ? "transparent" : css;
    bg.innerHTML = "";
    if (image) {
      const img = document.createElement("img");
      img.src = image; img.alt = "";
      bg.append(img);
    }
    bg.style.filter = prefs.wallpaperBlur > 0 ? `blur(${prefs.wallpaperBlur}px) saturate(1.05)` : "none";
    bg.style.transform = prefs.wallpaperBlur > 0 ? "scale(1.06)" : "none";
    if (dim) dim.style.opacity = String(prefs.wallpaperDim);
    const light = themeIsLight(prefs, presets);
    document.body.classList.toggle("light", light);
    const accent = presets.findAccent(prefs.accent).color;
    document.documentElement.style.setProperty("--accent", accent);
    document.documentElement.style.setProperty("--glass", String(prefs.glass || 0.42));
  }

  /** Render the "next lock" card body. Shared by lock screen and preview. */
  function renderNextCard(container, lock, opts = {}) {
    container.innerHTML = "";
    const locked = Boolean(lock && lock.locked);
    const head = el("div", "next-status" + (locked && !opts.preview ? " locked" : ""));
    head.append(el("span", "dot"));
    let headline;
    if (opts.preview) headline = "示例：晚自习";
    else if (locked) {
      if (lock.source === "schedule") headline = lock.scheduleName ? `「${lock.scheduleName}」进行中` : "计划锁定中";
      else if (lock.source === "manual") headline = "老师已锁定屏幕";
      else if (lock.source === "test") headline = "预览模式";
      else headline = "屏幕已锁定";
    } else {
      if (lock && lock.override === "unlock" && lock.overrideUntil) headline = `自由使用中 · ${timeLeft(lock.overrideUntil)}`;
      else headline = "当前可自由使用";
    }
    head.append(el("span", null, headline));
    container.append(head);
    const addLine = (label, value) => {
      const div = el("div", "next-line");
      const l = el("span", "next-label", label);
      div.append(l, el("b", null, value));
      container.append(div);
    };
    if (opts.preview) {
      addLine("时间", "周一至周五 17:00 - 18:20");
      addLine("下次锁定", "今天 17:00");
      return;
    }
    if (!lock) return;
    if (locked) {
      if (lock.scheduleEnd) addLine("本次锁定结束", `${fullTime(lock.scheduleEnd)}（还剩 ${timeLeft(lock.scheduleEnd)}）`);
      if (lock.override === "unlock" && lock.overrideUntil) addLine("自由使用至", `${fullTime(lock.overrideUntil)}（${relativeTime(lock.overrideUntil)}）`);
      if (lock.override === "lock" && lock.overrideUntil) addLine("手动锁定至", fullTime(lock.overrideUntil));
    } else {
      if (lock.override === "unlock" && lock.overrideUntil) addLine("解锁至", `${fullTime(lock.overrideUntil)}（${relativeTime(lock.overrideUntil)}）`);
      if (lock.nextChangeAt && lock.nextLocked) {
        addLine("下次锁定", `${fullTime(lock.nextChangeAt)}（${relativeTime(lock.nextChangeAt)}）`);
      } else if (!(lock.override === "unlock" && lock.overrideUntil)) {
        container.append(el("div", "empty-note", "当前没有启用的锁定计划。"));
      }
    }
  }

  root.ILockAppearance = { formatTime, clockParts, formatDate, relativeTime, timeLeft, fullTime, el, applyWallpaper, renderNextCard, themeIsLight, resolveTheme, clearThemeCache };
})(typeof window !== "undefined" ? window : globalThis);
