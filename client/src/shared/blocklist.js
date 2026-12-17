"use strict";
/**
 * 网站黑名单匹配工具（与服务端 ilock_server/blocklist.py 保持一致的规则）。
 */

const SCHEME_RE = /^[a-z][a-z0-9+.\-]*:\/\//;
const VALID_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

function normalizePattern(raw) {
  if (typeof raw !== "string") return null;
  let s = raw.trim().toLowerCase();
  if (!s || s.startsWith("#")) return null;
  s = s.replace(SCHEME_RE, "");
  s = s.split("/")[0].split("?")[0].split("#")[0];
  const at = s.lastIndexOf("@");
  if (at >= 0) s = s.slice(at + 1);
  if (s.startsWith("www.")) s = s.slice(4);
  if (s.startsWith("*.")) s = s.slice(2);
  s = s.split(":")[0];
  s = s.replace(/^\*+/, "").replace(/\*+$/, "").replace(/^\.+/, "").replace(/\.+$/, "");
  if (!s || s.length > 253) return null;
  if (!VALID_RE.test(s)) return null;
  return s;
}

function normalizePatterns(list) {
  const out = [];
  const seen = new Set();
  for (const item of list || []) {
    const p = normalizePattern(item);
    if (p && !seen.has(p)) {
      seen.add(p);
      out.push(p);
      if (out.length >= 500) break;
    }
  }
  return out;
}

function normalizeHost(host) {
  if (!host) return "";
  let s = String(host).trim().toLowerCase();
  if (s.includes("://")) s = s.replace(SCHEME_RE, "").split("/")[0];
  s = s.split("/")[0];
  const at = s.lastIndexOf("@");
  if (at >= 0) s = s.slice(at + 1);
  s = s.split(":")[0];
  s = s.replace(/^\.+/, "").replace(/\.+$/, "").replace(/^\[|\]$/g, "");
  if (s.startsWith("www.")) s = s.slice(4);
  return s;
}

function matchHost(host, patterns) {
  const h = normalizeHost(host);
  if (!h) return null;
  for (const p of patterns || []) {
    if (h === p || h.endsWith("." + p)) return p;
  }
  return null;
}

function extractHosts(text) {
  if (!text) return [];
  const found = [];
  const seen = new Set();
  const re = /(?:https?:\/\/)?([a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)+)/gi;
  let m;
  while ((m = re.exec(String(text))) !== null) {
    const h = normalizeHost(m[1]);
    if (!h || !/[a-z]/.test(h)) continue;
    if (VALID_RE.test(h) && !seen.has(h)) {
      seen.add(h);
      found.push(h);
    }
    if (found.length >= 50) break;
  }
  return found;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { normalizePattern, normalizePatterns, normalizeHost, matchHost, extractHosts };
}
if (typeof window !== "undefined") {
  window.ILockBlocklist = { normalizePattern, normalizePatterns, normalizeHost, matchHost, extractHosts };
}

