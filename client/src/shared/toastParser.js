"use strict";
/** Parse a Windows toast XML payload into a simple notification object. */

const ENTITY_MAP = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decodeEntities(s) {
  return String(s || "").replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, code) => {
    if (code[0] === "#") {
      const num = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      if (Number.isFinite(num) && num > 0 && num <= 0x10ffff) {
        try { return String.fromCodePoint(num); } catch (e) { return m; }
      }
      return m;
    }
    return Object.prototype.hasOwnProperty.call(ENTITY_MAP, code) ? ENTITY_MAP[code] : m;
  });
}

function stripTags(s) {
  return decodeEntities(String(s || "").replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}

/**
 * @param {string} xml
 * @returns {{title: string, body: string, hasVisual: boolean} | null}
 */
function parseToastXml(xml) {
  if (!xml) return null;
  const text = String(xml);
  const texts = [];
  const re = /<text\b[^>]*>([\s\S]*?)<\/text>/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const t = stripTags(m[1]);
    if (t) texts.push(t);
  }
  if (!texts.length) return null;
  let title = texts[0];
  let body = texts.slice(1).join(" ");
  // Some toasts put the entire content into a single <text> element.
  if (!body && title.length > 40) {
    const idx = title.indexOf("\n");
    if (idx > 0) { body = title.slice(idx + 1).trim(); title = title.slice(0, idx).trim(); }
  }
  if (body === title) body = "";
  return { title: title.slice(0, 160), body: body.slice(0, 400), hasVisual: /<binding\b/i.test(text) };
}

const APP_LABELS = [
  [/wechat|weixin|微信/i, "微信"],
  [/qq/i, "QQ"],
  [/classisland/i, "ClassIsland"],
  [/dingtalk|dingding/i, "钉钉"],
  [/feishu|lark/i, "飞书"],
  [/tencent.*meeting|wemeet/i, "腾讯会议"],
  [/cloudmusic|netease/i, "网易云音乐"],
  [/tim/i, "TIM"],
  [/mail/i, "邮件"],
  [/windows\.security|sechealth|winDefend/i, "Windows 安全中心"],
  [/windowsupdate/i, "Windows 更新"],
  [/videocut/i, "剪映"],
];

/** Guess a human friendly app name from the WPN handler primary id. */
function appLabelFromHandler(primaryId) {
  const raw = String(primaryId || "");
  if (!raw) return "系统通知";
  for (const [re, label] of APP_LABELS) if (re.test(raw)) return label;
  let name = raw.split("!")[0].split("_")[0];
  const dotIdx = name.lastIndexOf(".");
  if (dotIdx >= 0 && dotIdx < name.length - 1) name = name.slice(dotIdx + 1);
  if (name.length > 28) name = name.slice(0, 28) + "…";
  return name || "系统通知";
}

/** Convert Windows FILETIME (100ns since 1601) to epoch ms. */
function filetimeToMs(filetime) {
  try {
    return Number(BigInt(filetime) / 10000n - 11644473600000n);
  } catch (e) {
    return null;
  }
}

module.exports = { decodeEntities, parseToastXml, appLabelFromHandler, filetimeToMs };

