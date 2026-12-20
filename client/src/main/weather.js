"use strict";
/**
 * Open-Meteo weather for the lock-screen status bar.
 *
 * Network access stays in the main process: the lock page has connect-src
 * 'none', and Open-Meteo needs no API key or renderer-side credentials. The
 * last successful snapshot is cached so a temporarily offline lock screen can
 * still show its weather instead of an empty gap.
 */
const fs = require("fs");
const path = require("path");
const shared = require("../shared/weather");

const FORECAST_URL = "https://api.open-meteo.com/v1/forecast";
const GEOCODE_URL = "https://geocoding-api.open-meteo.com/v1/search";
const REFRESH_MS = 15 * 60 * 1000;

function roundMaybe(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 10) / 10 : null;
}

function forecastUrl(location) {
  const params = new URLSearchParams({
    latitude: String(location.latitude),
    longitude: String(location.longitude),
    current: "temperature_2m,apparent_temperature,is_day,relative_humidity_2m,wind_speed_10m,weather_code",
    daily: "temperature_2m_max,temperature_2m_min",
    timezone: "auto",
    forecast_days: "1",
  });
  return `${FORECAST_URL}?${params.toString()}`;
}

function normalizeForecast(payload, location) {
  const current = payload && payload.current;
  if (!current || !Number.isFinite(Number(current.temperature_2m))) {
    throw new Error("天气数据不完整");
  }
  const weatherCode = Number(current.weather_code);
  const isDay = Number(current.is_day) !== 0;
  const info = shared.condition(weatherCode, isDay);
  const daily = payload.daily || {};
  const high = Array.isArray(daily.temperature_2m_max) ? roundMaybe(daily.temperature_2m_max[0]) : null;
  const low = Array.isArray(daily.temperature_2m_min) ? roundMaybe(daily.temperature_2m_min[0]) : null;
  return {
    location: shared.normalizeLocation(location),
    current: {
      temperature: roundMaybe(current.temperature_2m),
      apparentTemperature: roundMaybe(current.apparent_temperature),
      humidity: roundMaybe(current.relative_humidity_2m),
      windSpeed: roundMaybe(current.wind_speed_10m),
      weatherCode,
      isDay,
      high,
      low,
      icon: info.icon,
      label: info.label,
    },
  };
}

class WeatherService {
  constructor(opts = {}) {
    this.fetchImpl = typeof opts.fetchImpl === "function" ? opts.fetchImpl : globalThis.fetch.bind(globalThis);
    this.cachePath = opts.cachePath || "";
    this.onUpdate = typeof opts.onUpdate === "function" ? opts.onUpdate : () => {};
    this.refreshMs = Number(opts.refreshMs) > 0 ? Number(opts.refreshMs) : REFRESH_MS;
    const initial = shared.normalizeLocation(opts.location || shared.DEFAULT_LOCATION);
    this.location = initial;
    this.state = this._snapshot("idle", null, null, 0);
    this.timer = null;
    this.inflight = null;
    this.started = false;
    this._loadCache();
  }

  _snapshot(status, current, error, updatedAt) {
    return {
      location: { ...this.location },
      status,
      current: current || null,
      error: error || null,
      updatedAt: Number(updatedAt) || 0,
    };
  }

  _setState(next) {
    this.state = next;
    try { this.onUpdate(this.getState()); } catch (e) {}
  }

  getState() {
    return {
      ...this.state,
      location: { ...this.state.location },
      current: this.state.current ? { ...this.state.current } : null,
    };
  }

  _sameLocation(a, b) {
    return Boolean(a && b) &&
      String(a.name) === String(b.name) &&
      Math.abs(Number(a.latitude) - Number(b.latitude)) < 0.0001 &&
      Math.abs(Number(a.longitude) - Number(b.longitude)) < 0.0001;
  }

  _loadCache() {
    if (!this.cachePath) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.cachePath, "utf8"));
      const cachedLocation = shared.normalizeLocation(raw && raw.location);
      if (!raw || !raw.current || !this._sameLocation(cachedLocation, this.location)) return;
      const cur = raw.current;
      if (!Number.isFinite(Number(cur.temperature))) return;
      const code = Number(cur.weatherCode);
      const info = shared.condition(code, Boolean(cur.isDay));
      const current = {
        temperature: roundMaybe(cur.temperature),
        apparentTemperature: roundMaybe(cur.apparentTemperature),
        humidity: roundMaybe(cur.humidity),
        windSpeed: roundMaybe(cur.windSpeed),
        weatherCode: code,
        isDay: Boolean(cur.isDay),
        high: roundMaybe(cur.high),
        low: roundMaybe(cur.low),
        icon: info.icon,
        label: info.label,
      };
      this.state = this._snapshot("ok", current, null, raw.updatedAt || 0);
    } catch (e) {}
  }

  _saveCache(state) {
    if (!this.cachePath) return;
    try {
      fs.mkdirSync(path.dirname(this.cachePath), { recursive: true });
      fs.writeFileSync(this.cachePath, JSON.stringify({
        location: state.location,
        current: state.current,
        updatedAt: state.updatedAt,
      }), "utf8");
    } catch (e) {}
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.refresh().catch(() => {});
    clearInterval(this.timer);
    this.timer = setInterval(() => {
      this.refresh().catch(() => {});
    }, this.refreshMs);
    if (this.timer && typeof this.timer.unref === "function") this.timer.unref();
  }

  stop() {
    this.started = false;
    clearInterval(this.timer);
    this.timer = null;
  }

  setLocation(input) {
    const next = shared.normalizeLocation(input);
    if (this._sameLocation(next, this.location)) {
      // Same place: hidden prefs edits should still refresh the display name.
      if (next.name !== this.location.name) {
        this.location = next;
        this._setState({ ...this.state, location: { ...next } });
      }
      return;
    }
    this.location = next;
    this._setState(this._snapshot("loading", null, null, 0));
    if (!this.started) return;
    if (this.inflight) {
      // A request for the previous city is still running. Its own guards drop
      // that response; start the new city's request as soon as it settles.
      this.inflight.then(() => {
        if (this.started && this._sameLocation(next, this.location)) {
          this.refresh().catch(() => {});
        }
      }, () => {});
    } else {
      this.refresh().catch(() => {});
    }
  }

  async refresh() {
    if (this.inflight) return this.inflight;
    const location = { ...this.location };
    const work = (async () => {
      if (!this.state.current) {
        this._setState(this._snapshot("loading", null, null, this.state.updatedAt));
      }
      try {
        const res = await this.fetchImpl(forecastUrl(location), { signal: AbortSignal.timeout(12000) });
        if (!res || !res.ok) throw new Error(`天气请求失败（${res ? res.status : "无响应"}）`);
        const data = await res.json();
        if (!this._sameLocation(location, this.location)) return this.getState();
        const normalized = normalizeForecast(data, location);
        const next = this._snapshot("ok", normalized.current, null, Date.now());
        this._saveCache(next);
        this._setState(next);
      } catch (e) {
        if (!this._sameLocation(location, this.location)) return this.getState();
        // Keep stale data visible when we had some; report the error for
        // callers that care (settings/diagnostics).
        this._setState(this._snapshot("error", this.state.current, (e && e.message) || "天气请求失败", this.state.updatedAt));
      }
      return this.getState();
    })();
    this.inflight = work;
    try {
      return await work;
    } finally {
      if (this.inflight === work) this.inflight = null;
    }
  }

  async _geocodeQuery(name, count) {
    const params = new URLSearchParams({
      name,
      count: String(count),
      language: "zh",
      format: "json",
    });
    const res = await this.fetchImpl(`${GEOCODE_URL}?${params.toString()}`, { signal: AbortSignal.timeout(12000) });
    if (!res || !res.ok) throw new Error(`城市查询失败（${res ? res.status : "无响应"}）`);
    const data = await res.json();
    return Array.isArray(data && data.results) ? data.results : [];
  }

  /**
   * Search Open-Meteo's geocoder and return a candidate list. The student
   * picks one of these results in Settings; nothing is chosen implicitly.
   *
   * Chinese sources often store prefecture-level cities as "长沙市" while a
   * student types "长沙"; Open-Meteo would then return only villages with the
   * same two characters. Query the 市 suffix as well and order by population
   * so the actual city is easy to find.
   */
  async search(query) {
    const text = String(query || "").trim().slice(0, 60);
    if (!text) return { ok: false, error: "请输入城市" };
    const needsCitySuffix = /[\u3400-\u9fff]/.test(text) && !/[市县区州盟旗]$/.test(text);
    const queries = needsCitySuffix ? [text, `${text}市`] : [text];
    try {
      const settled = await Promise.allSettled(queries.map((name) => this._geocodeQuery(name, 8)));
      const failures = settled.filter((item) => item.status === "rejected");
      if (failures.length === settled.length) throw failures[0].reason;
      const seen = new Set();
      const merged = [];
      for (const item of settled) {
        if (item.status !== "fulfilled") continue;
        for (const hit of item.value) {
          if (!hit) continue;
          const location = shared.normalizeLocation({
            name: hit.name,
            latitude: hit.latitude,
            longitude: hit.longitude,
            admin1: hit.admin1 || "",
            country: hit.country || "",
          });
          const key = `${location.name}\u0000${location.admin1}\u0000${location.country}\u0000${location.latitude}\u0000${location.longitude}`;
          if (seen.has(key)) continue;
          seen.add(key);
          merged.push({ location, population: Number(hit.population) || 0 });
        }
      }
      merged.sort((a, b) => b.population - a.population);
      const results = merged.slice(0, 6).map((item) => item.location);
      if (!results.length) return { ok: false, error: "未找到匹配的城市" };
      return { ok: true, results };
    } catch (e) {
      return { ok: false, error: (e && e.message) || "城市查询失败" };
    }
  }
}

module.exports = {
  WeatherService, normalizeForecast, forecastUrl, REFRESH_MS,
  DEFAULT_LOCATION: shared.DEFAULT_LOCATION,
};
