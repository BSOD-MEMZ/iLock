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
  const WALLPAPERS = [
    {
      id: "aurora",
      name: "极光夜",
      light: false,
      seed: "#3b82f6",
      css: "radial-gradient(1200px 800px at 15% 10%, rgba(64, 132, 255, .55), transparent 60%), radial-gradient(1000px 700px at 85% 20%, rgba(34, 211, 238, .38), transparent 55%), radial-gradient(900px 700px at 50% 110%, rgba(139, 92, 246, .45), transparent 60%), linear-gradient(160deg, #060b18 0%, #0a1630 50%, #081226 100%)",
    },
    {
      id: "dawn",
      name: "晨曦",
      light: false,
      seed: "#ff8a4c",
      css: "radial-gradient(900px 700px at 20% 15%, rgba(251, 146, 60, .5), transparent 60%), radial-gradient(1000px 800px at 85% 85%, rgba(244, 114, 182, .4), transparent 55%), linear-gradient(160deg, #1a0f1f 0%, #2a1525 45%, #0e1226 100%)",
    },
    {
      id: "ocean",
      name: "深海",
      light: false,
      seed: "#1496cf",
      css: "radial-gradient(1000px 700px at 80% 10%, rgba(56, 189, 248, .35), transparent 60%), radial-gradient(900px 700px at 10% 90%, rgba(20, 184, 166, .3), transparent 55%), linear-gradient(170deg, #03111f 0%, #062037 55%, #031525 100%)",
    },
    {
      id: "forest",
      name: "森野",
      light: false,
      seed: "#2fae67",
      css: "radial-gradient(1000px 800px at 15% 20%, rgba(52, 211, 153, .38), transparent 60%), radial-gradient(900px 700px at 90% 80%, rgba(163, 230, 53, .22), transparent 55%), linear-gradient(160deg, #06150f 0%, #0b2318 50%, #06131a 100%)",
    },
    {
      id: "ink",
      name: "水墨",
      light: true,
      seed: "#6c7f99",
      css: "radial-gradient(1200px 800px at 15% 15%, rgba(255, 255, 255, .9), transparent 55%), radial-gradient(1000px 800px at 85% 90%, rgba(148, 163, 184, .35), transparent 60%), linear-gradient(160deg, #eef2f8 0%, #dbe4f0 55%, #c8d5e6 100%)",
    },
    {
      id: "paper",
      name: "暖纸",
      light: true,
      seed: "#c69a3d",
      css: "radial-gradient(1100px 800px at 85% 10%, rgba(253, 230, 138, .55), transparent 55%), radial-gradient(900px 700px at 10% 90%, rgba(251, 191, 36, .25), transparent 55%), linear-gradient(160deg, #f7f1e3 0%, #f1e6d2 60%, #e8dcc6 100%)",
    },
    {
      id: "grid",
      name: "蓝图",
      light: false,
      seed: "#2f66e0",
      css: "repeating-linear-gradient(0deg, rgba(96, 165, 250, .07) 0 1px, transparent 1px 28px), repeating-linear-gradient(90deg, rgba(96, 165, 250, .07) 0 1px, transparent 1px 28px), radial-gradient(900px 700px at 50% 0%, rgba(37, 99, 235, .45), transparent 60%), linear-gradient(170deg, #071022 0%, #0a1a36 100%)",
    },
    {
      id: "sunset",
      name: "晚霞",
      light: false,
      seed: "#e9598f",
      css: "radial-gradient(1000px 800px at 20% 85%, rgba(251, 113, 133, .45), transparent 60%), radial-gradient(1000px 700px at 80% 10%, rgba(129, 140, 248, .4), transparent 55%), linear-gradient(160deg, #120d24 0%, #241333 50%, #1b0f24 100%)",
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
    wallpaper: "preset:aurora",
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
    widgets: {
      clock: true,
      date: true,
      notice: true,
      lockInfo: true,
      nextChange: true,
      messages: true,
      notifications: true,
    },
  };

  function findWallpaper(id) {
    return WALLPAPERS.find((w) => w.id === id) || WALLPAPERS[0];
  }
  function findAccent(id) {
    if (id === MONET_ACCENT.id) return MONET_ACCENT;
    return ACCENTS.find((a) => a.id === id) || ACCENTS[0];
  }

  function normalizePrefs(input) {
    const src = input && typeof input === "object" ? input : {};
    const out = JSON.parse(JSON.stringify(DEFAULT_PREFS));
    if (typeof src.wallpaper === "string" && (src.wallpaper.startsWith("preset:") || src.wallpaper.startsWith("custom:"))) out.wallpaper = src.wallpaper;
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
    if (src.widgets && typeof src.widgets === "object") {
      for (const k of Object.keys(out.widgets)) {
        if (typeof src.widgets[k] === "boolean") out.widgets[k] = src.widgets[k];
      }
    }
    return out;
  }

  return { WALLPAPERS, ACCENTS, MONET_ACCENT, ACCENT_OPTIONS, DEFAULT_PREFS, findWallpaper, findAccent, normalizePrefs };
});
