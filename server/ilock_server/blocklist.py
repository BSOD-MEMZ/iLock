"""Website block-list normalization and matching.

The exact same rules are implemented in ``client/src/shared/blocklist.js``.
Patterns are bare host suffixes (``bilibili.com`` matches the host itself and any
subdomain). Entries without a dot are rejected so that a typo cannot silently
match half of the internet.
"""

from __future__ import annotations

import re
from typing import Iterable

_SCHEME_RE = re.compile(r"^[a-z][a-z0-9+.\-]*://")
_VALID_RE = re.compile(r"^[a-z0-9](?:[a-z0-9\-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9\-]*[a-z0-9])?)+$")

MAX_PATTERNS = 500


def normalize_pattern(raw: str) -> str | None:
    if not isinstance(raw, str):
        return None
    s = raw.strip().lower()
    if not s or s.startswith("#"):
        return None
    s = _SCHEME_RE.sub("", s)
    s = s.split("/", 1)[0]
    s = s.split("?", 1)[0]
    s = s.split("#", 1)[0]
    if "@" in s:
        s = s.rsplit("@", 1)[1]
    if s.startswith("www."):
        s = s[4:]
    if s.startswith("*."):
        s = s[2:]
    s = s.split(":", 1)[0]
    s = s.strip().strip("*").strip(".")
    if not s or len(s) > 253:
        return None
    if not _VALID_RE.match(s):
        return None
    return s


def normalize_patterns(raw: Iterable[str]) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for item in raw:
        p = normalize_pattern(item)
        if p and p not in seen:
            seen.add(p)
            out.append(p)
            if len(out) >= MAX_PATTERNS:
                break
    return out


def normalize_host(host: str | None) -> str:
    if not host:
        return ""
    s = str(host).strip().lower()
    if "://" in s:
        s = _SCHEME_RE.sub("", s)
        s = s.split("/", 1)[0]
    s = s.split("/", 1)[0]
    if "@" in s:
        s = s.rsplit("@", 1)[1]
    s = s.split(":", 1)[0]
    s = s.strip().strip(".").strip("[]")
    if s.startswith("www."):
        s = s[4:]
    return s


def host_matches(host: str | None, patterns: Iterable[str]) -> str | None:
    h = normalize_host(host)
    if not h:
        return None
    for p in patterns:
        if h == p or h.endswith("." + p):
            return p
    return None


def extract_hosts(text: str) -> list[str]:
    """Extract host-like tokens from a window title or URL-ish string."""
    if not text:
        return []
    found: list[str] = []
    seen: set[str] = set()
    for m in re.finditer(r"(?:https?://)?([a-z0-9][a-z0-9\-]*(?:\.[a-z0-9][a-z0-9\-]*)+)", text.lower()):
        h = normalize_host(m.group(1))
        # Ignore tokens that look like a version number (e.g. 1.2.3).
        if not h or not any(c.isalpha() for c in h):
            continue
        if h not in seen:
            seen.add(h)
            found.append(h)
    return found
