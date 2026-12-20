"use strict";
/**
 * Shared lock-screen appearance presets. Usable from Node (require) and from
 * sandboxed renderer pages (plain <script>, reads window.ILOCK_PRESETS).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (typeof window !== "undefined") window.ILOCK_PRESETS = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  // Wallpaper presets ship as image files under renderer/wallpapers/ (copied
  // from tools/wallpaper). The `seed` values were extracted from the images
  // with the same Monet quantizer used for custom images, so selecting a
  // preset also refreshes the Material You palette without runtime work.
  const WALLPAPERS = [
    {
      id: "main",
      name: "银杏钟楼",
      image: "wallpapers/main.webp",
      light: false,
      seed: "#2483db",
    },
    {
      id: "card_1506_normal",
      name: "初雪",
      image: "wallpapers/card_1506_normal.webp",
      light: true,
      seed: "#a0e4f1",
    },
    {
      id: "card_164_normal",
      name: "花信",
      image: "wallpapers/card_164_normal.webp",
      light: true,
      seed: "#33be94",
    },
    {
      id: "card_27_trained",
      name: "舞台",
      image: "wallpapers/card_27_trained.webp",
      light: false,
      seed: "#d02cca",
    },
    {
      id: "card_968_normal",
      name: "星愿",
      image: "wallpapers/card_968_normal.webp",
      light: false,
      seed: "#8294ea",
    },
  ];

  const ACCENTS = [
    { id: "sky", name: "晴空蓝", color: "#4f9dff" },
    { id: "cyan", name: "青瓷", color: "#22d3ee" },
    { id: "violet", name: "星云紫", color: "#a78bfa" },
    { id: "emerald", name: "青翠", color: "#34d399" },
    { id: "amber", name: "琥珀", color: "#fbbf24" },
    { id: "rose", name: "蔷薇", color: "#fb7185" },
  ];
  // Monet (wallpaper dynamic color) is an accent source rather than a fixed
  // swatch: the real palette is calculated from the current wallpaper.
  const MONET_ACCENT = { id: "monet", name: "壁纸取色（莫奈）", color: "#6750a4" };
  const ACCENT_OPTIONS = [MONET_ACCENT, ...ACCENTS];

  const DEFAULT_PREFS = {
    wallpaper: "preset:main",
    wallpaperRev: 0,
    wallpaperBlur: 0,
    wallpaperDim: 0.28,
    theme: "auto", // auto | dark | light
    accent: "monet", // fixed: the wallpaper's Monet palette is always used
    glass: 0.42,
    alwaysOnTop: false,
    keepFocus: true,
    showSeconds: false,
    clock24: true,
    customText: "",
    // Which corner the lock-screen status icons dock to: top | bottom.
    statusPosition: "top",
    // Open-Meteo location; 株洲 is the default. Settings writes the geocoded
    // result here so the lock screen never has to call the geocoder itself.
    weatherCity: "株洲",
    weatherLatitude: 27.83333,
    weatherLongitude: 113.15,
    widgets: {
      clock: true,
      date: true,
      notice: true,
      lockInfo: true,
      nextChange: true,
      messages: true,
      notifications: true,
      weather: true,
    },
  };

  function findWallpaper(id) {
    return WALLPAPERS.find((w) => w.id === id) || WALLPAPERS[0];
  }
  function hasWallpaper(id) {
    return WALLPAPERS.some((w) => w.id === id);
  }
  function findAccent(id) {
    if (id === MONET_ACCENT.id) return MONET_ACCENT;
    return ACCENTS.find((a) => a.id === id) || ACCENTS[0];
  }

  function normalizePrefs(input) {
    const src = input && typeof input === "object" ? input : {};
    const out = JSON.parse(JSON.stringify(DEFAULT_PREFS));
    if (typeof src.wallpaper === "string") {
      if (src.wallpaper.startsWith("custom:")) out.wallpaper = src.wallpaper;
      else if (src.wallpaper.startsWith("preset:") && hasWallpaper(src.wallpaper.slice(7))) out.wallpaper = src.wallpaper;
    }
    const num = (v, min, max, dflt) => (typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : dflt);
    out.wallpaperRev = typeof src.wallpaperRev === "number" && Number.isFinite(src.wallpaperRev)
      ? Math.max(0, Math.trunc(src.wallpaperRev)) : 0;
    out.wallpaperBlur = num(src.wallpaperBlur, 0, 24, out.wallpaperBlur);
    out.wallpaperDim = num(src.wallpaperDim, 0, 0.85, out.wallpaperDim);
    out.glass = num(src.glass, 0.08, 0.9, out.glass);
    if (["auto", "dark", "light"].includes(src.theme)) out.theme = src.theme;
    // Students cannot pick a fixed primary colour: the theme always derives
    // its palette from the wallpaper through Monet.
    out.accent = "monet";
    out.alwaysOnTop = Boolean(src.alwaysOnTop);
    out.keepFocus = src.keepFocus !== false;
    out.showSeconds = Boolean(src.showSeconds);
    out.clock24 = src.clock24 !== false;
    out.customText = typeof src.customText === "string" ? src.customText.slice(0, 60) : "";
    if (src.statusPosition === "bottom" || src.statusPosition === "top") out.statusPosition = src.statusPosition;
    out.weatherCity = typeof src.weatherCity === "string" && src.weatherCity.trim()
      ? src.weatherCity.trim().slice(0, 40) : out.weatherCity;
    out.weatherLatitude = num(src.weatherLatitude, -90, 90, out.weatherLatitude);
    out.weatherLongitude = num(src.weatherLongitude, -180, 180, out.weatherLongitude);
    if (src.widgets && typeof src.widgets === "object") {
      for (const k of Object.keys(out.widgets)) {
        if (typeof src.widgets[k] === "boolean") out.widgets[k] = src.widgets[k];
      }
    }
    return out;
  }

  /**
   * Apply an administrator policy on top of the student's saved preferences.
   * A global wallpaper always wins while it is configured; the student's own
   * choice is left untouched in prefs.json so it returns if the administrator
   * clears the global wallpaper again. `lockPersonalization` is enforced by
   * disabling the editing surfaces and by rejecting writes in the UI process;
   * it does not silently rewrite the student's baked-in choices.
   */
  function applyPolicy(input, policy) {
    const out = normalizePrefs(input);
    const gw = policy && policy.globalWallpaper;
    if (gw && typeof gw.fileUrl === "string" && gw.fileUrl) {
      out.wallpaper = "custom:" + gw.fileUrl;
      out.wallpaperRev = 0;
    }
    return out;
  }

  return {
    WALLPAPERS, ACCENTS, MONET_ACCENT, ACCENT_OPTIONS, DEFAULT_PREFS,
    findWallpaper, hasWallpaper, findAccent, normalizePrefs, applyPolicy,
  };
});
