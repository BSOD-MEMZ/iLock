"use strict";
/**
 * Shared weather helpers. WMO weather codes are mapped the same way as
 * WeatherMaster's OpenMeteoWeatherConditionMap, and the icons come from that
 * project (see renderer/weather/NOTICE.txt).
 *
 * Usable from Node (require) and from sandboxed renderer pages (plain script,
 * reads window.ILockWeather).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (typeof window !== "undefined") window.ILockWeather = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  // Open-Meteo geocoding result for 株洲, Hunan. Used until the student picks
  // another place in settings.
  const DEFAULT_LOCATION = Object.freeze({
    name: "株洲",
    latitude: 27.83333,
    longitude: 113.15,
    admin1: "湖南",
    country: "中国",
  });

  function clampNumber(value, min, max, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  }

  function normalizeLocation(input) {
    const src = input && typeof input === "object" ? input : {};
    const name = typeof src.name === "string" && src.name.trim()
      ? src.name.trim().slice(0, 40) : DEFAULT_LOCATION.name;
    return {
      name,
      latitude: clampNumber(src.latitude, -90, 90, DEFAULT_LOCATION.latitude),
      longitude: clampNumber(src.longitude, -180, 180, DEFAULT_LOCATION.longitude),
      admin1: typeof src.admin1 === "string" ? src.admin1.slice(0, 40) : "",
      country: typeof src.country === "string" ? src.country.slice(0, 40) : "",
    };
  }

  // WeatherMaster's WeatherCondition.toIcon mapping by Open-Meteo WMO code.
  function condition(code, isDay) {
    const c = Number(code);
    const day = isDay !== 0 && isDay !== false;
    if (c === 0) return { icon: day ? "weather_clear_day" : "weather_clear_night", label: "晴" };
    if (c === 1) return { icon: day ? "weather_mostly_clear_day" : "weather_mostly_clear_night", label: "大部晴朗" };
    if (c === 2) return { icon: day ? "weather_partly_cloudy_day" : "weather_partly_cloudy_night", label: "局部多云" };
    if (c === 3) return { icon: "weather_overcast", label: "阴" };
    if (c === 45 || c === 48) return { icon: "weather_haze_fog_dust_smoke", label: "雾" };
    if (c === 51 || c === 53 || c === 55) return { icon: "weather_light_rain", label: "毛毛雨" };
    if (c === 56 || c === 57) return { icon: "weather_light_rain", label: "冻毛毛雨" };
    if (c === 61 || c === 63 || c === 65) return { icon: "weather_rain", label: "雨" };
    if (c === 66 || c === 67) return { icon: "weather_rain", label: "冻雨" };
    if (c === 71 || c === 73 || c === 75 || c === 77) {
      return { icon: day ? "weather_light_snow_day" : "weather_light_snow_night", label: "雪" };
    }
    if (c === 80 || c === 81 || c === 82) return { icon: "weather_heavy_rain", label: "阵雨" };
    if (c === 85 || c === 86) return { icon: "weather_heavy_snow", label: "阵雪" };
    if (c === 95) return { icon: "weather_thunderstorm", label: "雷暴" };
    if (c === 96 || c === 99) return { icon: "weather_thunderstorm", label: "雷暴伴冰雹" };
    return { icon: "weather_not_available", label: "天气未知" };
  }

  function iconUrl(icon) {
    return `weather/${String(icon || "weather_not_available").replace(/[^a-z0-9_]/gi, "")}.svg`;
  }

  return { DEFAULT_LOCATION, normalizeLocation, condition, iconUrl };
});
