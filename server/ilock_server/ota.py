"""Netlify-hosted release manifest checks and verified package cache.

The management server treats Netlify as a signed control plane. It fetches a
small JSON manifest, verifies its Ed25519 signature with an administrator
configured public key, and (on request) downloads the referenced server/client
ZIPs into ``data/updates`` after checking size and SHA-256. Student machines
never contact Netlify directly; the server serves a verified client package
from its own LAN address (see ``GET /api/updates/client/{version}.zip``).

Only the manifest check/download half is implemented here. Applying a server
package needs a stable launcher and version directories and is intentionally
not done by this module.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import ipaddress
import json
import logging
import os
import re
import ssl
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path
from typing import Any, Awaitable, Callable
from urllib.parse import urljoin, urlsplit

from .config import Config
from .security import safe_compare
from .timeutil import iso, utcnow

log = logging.getLogger("ilock.ota")

SCHEMA_VERSION = 1
SIGNATURE_CONTEXT = b"ilock-release-v1\n"
MAX_MANIFEST_BYTES = 64 * 1024
MAX_ARTIFACT_BYTES = 512 * 1024 * 1024
DEFAULT_CHANNEL = "stable"
DEFAULT_INTERVAL_MINUTES = 10
VERSION_RE = re.compile(r"^\d+(?:\.\d+){0,3}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
TARGETS = ("server", "client")

EventCallback = Callable[[str, str, str, str, dict[str, Any]], Awaitable[None]]


# ------------------------------------------------------------------ Ed25519
# Minimal pure-Python Ed25519 (RFC 8032). Release verification is infrequent
# (one manifest per check) and this avoids adding a compiled dependency to the
# classroom server and its portable installer runtime.
_ED_P = 2**255 - 19
_ED_L = 2**252 + 27742317777372353535851937790883648493
_ED_D = (-121665 * pow(121666, _ED_P - 2, _ED_P)) % _ED_P
_ED_I = pow(2, (_ED_P - 1) // 4, _ED_P)


def _ed_x_from_y(y: int) -> int:
    y2 = y * y % _ED_P
    u = (y2 - 1) % _ED_P
    v = (_ED_D * y2 + 1) % _ED_P
    v_inv = pow(v, _ED_P - 2, _ED_P)
    x = pow(u * v_inv % _ED_P, (_ED_P + 3) // 8, _ED_P)
    if (x * x - u * v_inv) % _ED_P != 0:
        x = x * _ED_I % _ED_P
    if (x * x - u * v_inv) % _ED_P != 0:
        raise ValueError("point is not on curve25519")
    return x


def _ed_point_add(p1: tuple[int, int], p2: tuple[int, int]) -> tuple[int, int]:
    x1, y1 = p1
    x2, y2 = p2
    denom = _ED_D * x1 * x2 * y1 * y2 % _ED_P
    x3 = (x1 * y2 + x2 * y1) * pow((1 + denom) % _ED_P, _ED_P - 2, _ED_P) % _ED_P
    y3 = (y1 * y2 + x1 * x2) * pow((1 - denom) % _ED_P, _ED_P - 2, _ED_P) % _ED_P
    return x3, y3


def _ed_scalar_mul(scalar: int, point: tuple[int, int]) -> tuple[int, int]:
    result = (0, 1)
    addend = point
    while scalar > 0:
        if scalar & 1:
            result = _ed_point_add(result, addend)
        addend = _ed_point_add(addend, addend)
        scalar >>= 1
    return result


def _ed_decode_point(raw: bytes) -> tuple[int, int]:
    if len(raw) != 32:
        raise ValueError("point encoding must be 32 bytes")
    y = int.from_bytes(raw, "little") & ((1 << 255) - 1)
    if y >= _ED_P:
        raise ValueError("non-canonical point encoding")
    sign = raw[31] >> 7
    x = _ed_x_from_y(y)
    if x == 0 and sign:
        raise ValueError("invalid zero point sign")
    if (x & 1) != sign:
        x = _ED_P - x
    return x, y


def _ed_encode_point(point: tuple[int, int]) -> bytes:
    x, y = point
    raw = bytearray(y.to_bytes(32, "little"))
    raw[31] |= (x & 1) << 7
    return bytes(raw)


_ED_BY = 4 * pow(5, _ED_P - 2, _ED_P) % _ED_P
_ED_BX = _ed_x_from_y(_ED_BY)
if _ED_BX & 1:
    _ED_BX = _ED_P - _ED_BX
_ED_B = (_ED_BX, _ED_BY)


def ed25519_public_key(seed: bytes) -> bytes:
    """Derive the 32-byte public key from a 32-byte Ed25519 seed."""
    if len(seed) != 32:
        raise ValueError("Ed25519 seed must be 32 bytes")
    digest = hashlib.sha512(seed).digest()
    scalar = int.from_bytes(digest[:32], "little")
    scalar &= (1 << 254) - 8
    scalar |= 1 << 254
    return _ed_encode_point(_ed_scalar_mul(scalar, _ED_B))


def ed25519_sign(seed: bytes, message: bytes) -> bytes:
    """Sign a message with a 32-byte Ed25519 seed (used by the release tool)."""
    if len(seed) != 32:
        raise ValueError("Ed25519 seed must be 32 bytes")
    digest = hashlib.sha512(seed).digest()
    scalar = int.from_bytes(digest[:32], "little")
    scalar &= (1 << 254) - 8
    scalar |= 1 << 254
    prefix = digest[32:]
    public = _ed_encode_point(_ed_scalar_mul(scalar, _ED_B))
    nonce = int.from_bytes(hashlib.sha512(prefix + message).digest(), "little") % _ED_L
    r_bytes = _ed_encode_point(_ed_scalar_mul(nonce, _ED_B))
    challenge = int.from_bytes(hashlib.sha512(r_bytes + public + message).digest(), "little") % _ED_L
    s = (nonce + challenge * scalar) % _ED_L
    return r_bytes + s.to_bytes(32, "little")


def ed25519_verify(public_key: bytes, message: bytes, signature: bytes) -> bool:
    """Verify a 64-byte Ed25519 signature against a 32-byte public key."""
    try:
        if len(public_key) != 32 or len(signature) != 64:
            return False
        public_point = _ed_decode_point(public_key)
        r_bytes = signature[:32]
        r_point = _ed_decode_point(r_bytes)
        s = int.from_bytes(signature[32:], "little")
        if s >= _ED_L:
            return False
        challenge = int.from_bytes(
            hashlib.sha512(r_bytes + public_key + message).digest(), "little",
        ) % _ED_L
        left = _ed_scalar_mul(s, _ED_B)
        right = _ed_point_add(r_point, _ed_scalar_mul(challenge, public_point))
        return left == right
    except (ValueError, ZeroDivisionError):
        return False


class OtaError(Exception):
    """A user-facing OTA failure with a stable machine-readable code."""

    def __init__(self, code: str, message: str, status_code: int = 400) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code

    def as_dict(self) -> dict[str, str]:
        return {"code": self.code, "message": self.message}


def version_tuple(value: str) -> tuple[int, ...]:
    if not isinstance(value, str) or not VERSION_RE.match(value.strip()):
        raise OtaError("invalid_version", f"版本号无效：{value!r}")
    parts = [int(part) for part in value.strip().split(".")]
    return tuple(parts + [0] * (4 - len(parts)))


def is_newer(candidate: str, current: str) -> bool:
    try:
        return version_tuple(candidate) > version_tuple(current)
    except OtaError:
        return False


def canonical_manifest_payload(manifest: dict[str, Any]) -> bytes:
    """Bytes covered by the release signature (signature field removed)."""
    body = {key: value for key, value in manifest.items() if key != "signature"}
    encoded = json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return SIGNATURE_CONTEXT + encoded.encode("utf-8")


def _origin(url: str) -> tuple[str, str, int]:
    parts = urlsplit(url)
    scheme = parts.scheme.lower()
    host = (parts.hostname or "").lower()
    if not scheme or not host:
        raise OtaError("invalid_url", "更新地址无效")
    port = parts.port
    if port is None:
        port = 443 if scheme == "https" else 80
    return scheme, host, port


def _is_loopback_host(host: str) -> bool:
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def validate_manifest_url(url: str) -> tuple[str, tuple[str, str, int]]:
    """Validate the configured manifest URL and return its pinned origin.

    HTTPS is required. Plain HTTP is only accepted for a loopback address so
    local development and tests can run a mock Netlify site.
    """
    value = str(url or "").strip()
    if not value:
        raise OtaError("missing_manifest_url", "尚未设置更新清单地址")
    parts = urlsplit(value)
    if parts.username or parts.password:
        raise OtaError("invalid_manifest_url", "更新清单地址不能包含用户名或密码")
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise OtaError("invalid_manifest_url", "更新清单地址应以 https:// 开头")
    if parts.fragment:
        raise OtaError("invalid_manifest_url", "更新清单地址不能包含片段")
    if parts.scheme != "https" and not _is_loopback_host(parts.hostname.lower()):
        raise OtaError("insecure_manifest_url", "更新清单地址必须使用 HTTPS")
    return value, _origin(value)


def _validate_artifact_url(url: str, manifest_origin: tuple[str, str, int]) -> str:
    value = str(url or "").strip()
    if not value:
        raise OtaError("invalid_manifest", "更新清单缺少文件地址")
    parts = urlsplit(value)
    if parts.username or parts.password or parts.fragment:
        raise OtaError("invalid_manifest", "更新文件地址无效")
    try:
        origin = _origin(value)
    except OtaError:
        raise OtaError("invalid_manifest", "更新文件地址无效")
    if origin != manifest_origin:
        raise OtaError("untrusted_artifact_origin", "更新文件必须与更新清单来自同一站点")
    return value


def validate_public_key(value: str) -> None:
    """Raise OtaError unless ``value`` is a valid Ed25519 public key."""
    _load_public_key(value)


def _load_public_key(value: str) -> bytes:
    text = str(value or "").strip()
    if not text:
        raise OtaError("missing_public_key", "尚未配置更新发布公钥")
    candidates: list[bytes] = []
    try:
        candidates.append(base64.b64decode(text + "=" * (-len(text) % 4), validate=True))
    except Exception:
        pass
    try:
        candidates.append(bytes.fromhex(text))
    except ValueError:
        pass
    for raw in candidates:
        if len(raw) != 32:
            continue
        try:
            _ed_decode_point(raw)
        except ValueError:
            continue
        return raw
    raise OtaError("invalid_public_key", "更新发布公钥应为 Ed25519 公钥（Base64 或十六进制）")


def verify_manifest_signature(manifest: dict[str, Any], public_key: str) -> None:
    signature_text = manifest.get("signature")
    if not isinstance(signature_text, str) or not signature_text.strip():
        raise OtaError("missing_signature", "更新清单缺少签名")
    try:
        signature = base64.b64decode(signature_text.strip(), validate=True)
    except Exception as exc:
        raise OtaError("invalid_signature", "更新清单签名格式无效") from exc
    if len(signature) != 64:
        raise OtaError("invalid_signature", "更新清单签名格式无效")
    raw_key = _load_public_key(public_key)
    if not ed25519_verify(raw_key, canonical_manifest_payload(manifest), signature):
        raise OtaError("invalid_signature", "更新清单签名校验失败")


def _validate_timestamp(value: Any) -> str:
    if not isinstance(value, str) or not value.strip():
        raise OtaError("invalid_manifest", "更新清单缺少发布时间")
    text = value.strip()
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError as exc:
        raise OtaError("invalid_manifest", "更新清单发布时间格式无效") from exc
    if parsed.tzinfo is None:
        raise OtaError("invalid_manifest", "更新清单发布时间必须包含时区")
    return text


def validate_manifest(
    raw: bytes,
    *,
    channel: str,
    public_key: str,
    manifest_url: str,
) -> dict[str, Any]:
    """Parse and fully validate a signed release manifest."""
    if not isinstance(raw, (bytes, bytearray)):
        raise OtaError("invalid_manifest", "更新清单格式无效")
    if len(raw) > MAX_MANIFEST_BYTES:
        raise OtaError("manifest_too_large", "更新清单过大")
    try:
        manifest = json.loads(bytes(raw).decode("utf-8-sig"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise OtaError("invalid_manifest", "更新清单不是有效的 JSON") from exc
    if not isinstance(manifest, dict):
        raise OtaError("invalid_manifest", "更新清单格式无效")
    if manifest.get("schema") != SCHEMA_VERSION:
        raise OtaError("unsupported_schema", "不支持的更新清单版本")
    expected_channel = str(channel or DEFAULT_CHANNEL).strip() or DEFAULT_CHANNEL
    if manifest.get("channel") != expected_channel:
        raise OtaError("channel_mismatch", f"更新清单通道不是 {expected_channel}")
    _validate_timestamp(manifest.get("publishedAt"))
    manifest_origin = _origin(manifest_url)
    for target in TARGETS:
        entry = manifest.get(target)
        if not isinstance(entry, dict):
            raise OtaError("invalid_manifest", f"更新清单缺少 {target} 发布信息")
        version = entry.get("version")
        if not isinstance(version, str) or not version.strip():
            raise OtaError("invalid_manifest", f"{target} 版本号无效")
        try:
            version_tuple(version)
        except OtaError as exc:
            raise OtaError("invalid_manifest", f"{target} 版本号无效") from exc
        digest = entry.get("sha256")
        if not isinstance(digest, str) or not SHA256_RE.match(digest.lower()):
            raise OtaError("invalid_manifest", f"{target} SHA-256 无效")
        size = entry.get("size")
        if isinstance(size, bool) or not isinstance(size, int) or not 0 < size <= MAX_ARTIFACT_BYTES:
            raise OtaError("invalid_manifest", f"{target} 文件大小无效")
        _validate_artifact_url(str(entry.get("url") or ""), manifest_origin)
    verify_manifest_signature(manifest, public_key)
    return manifest


class _SameOriginRedirectHandler(urllib.request.HTTPRedirectHandler):
    def __init__(self, origin: tuple[str, str, int]) -> None:
        super().__init__()
        self.origin = origin

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: ANN001
        target = urljoin(req.full_url, newurl)
        try:
            origin = _origin(target)
        except OtaError:
            raise OtaError("untrusted_redirect", "更新地址发生了不受信任的跳转")
        if origin != self.origin:
            raise OtaError("untrusted_redirect", "更新地址发生了跨站跳转")
        return super().redirect_request(req, fp, code, msg, headers, target)


def _open_url(url: str, timeout: float, headers: dict[str, str] | None = None):
    parts = urlsplit(url)
    origin = _origin(url)
    handlers: list[Any] = [_SameOriginRedirectHandler(origin)]
    if parts.scheme == "https":
        handlers.append(urllib.request.HTTPSHandler(context=ssl.create_default_context()))
    else:
        handlers.append(urllib.request.HTTPHandler())
    opener = urllib.request.build_opener(*handlers)
    request_headers = {"User-Agent": "iLockServer/0.1.0"}
    if headers:
        request_headers.update(headers)
    request = urllib.request.Request(url, headers=request_headers, method="GET")
    return opener.open(request, timeout=timeout)


def fetch_manifest(url: str, etag: str = "", timeout: float = 15.0) -> dict[str, Any] | None:
    """Fetch a manifest. Returns None for HTTP 304 Not Modified.

    Runs synchronously; callers move it to a worker thread.
    """
    headers = {"Accept": "application/json"}
    if etag:
        headers["If-None-Match"] = etag
    try:
        with _open_url(url, timeout, headers) as response:
            length = response.headers.get("Content-Length")
            if length and length.isdigit() and int(length) > MAX_MANIFEST_BYTES:
                raise OtaError("manifest_too_large", "更新清单过大")
            body = response.read(MAX_MANIFEST_BYTES + 1)
            if len(body) > MAX_MANIFEST_BYTES:
                raise OtaError("manifest_too_large", "更新清单过大")
            return {"body": body, "etag": response.headers.get("ETag") or ""}
    except urllib.error.HTTPError as exc:
        if exc.code == 304:
            return None
        raise OtaError("manifest_http_error", f"拉取更新清单失败（HTTP {exc.code}）", 502) from exc
    except OtaError:
        raise
    except Exception as exc:
        raise OtaError("manifest_unreachable", "无法连接更新清单地址", 502) from exc


def _download_artifact(url: str, destination: Path, sha256: str, size: int, timeout: float = 60.0) -> None:
    """Stream one artifact into a temporary file, verify it and replace atomically."""
    destination.parent.mkdir(parents=True, exist_ok=True)
    part = destination.with_name(destination.name + ".part")
    digest = hashlib.sha256()
    received = 0
    try:
        with _open_url(url, timeout) as response:
            declared = response.headers.get("Content-Length")
            if declared and declared.isdigit() and int(declared) != size:
                raise OtaError("artifact_size_mismatch", "更新文件大小与清单不一致", 502)
            with open(part, "wb") as output:
                while True:
                    chunk = response.read(1024 * 1024)
                    if not chunk:
                        break
                    received += len(chunk)
                    if received > size:
                        raise OtaError("artifact_size_mismatch", "更新文件大小与清单不一致", 502)
                    digest.update(chunk)
                    output.write(chunk)
        if received != size:
            raise OtaError("artifact_size_mismatch", "更新文件大小与清单不一致", 502)
        if not safe_compare(digest.hexdigest(), sha256.lower()):
            raise OtaError("artifact_checksum_mismatch", "更新文件 SHA-256 校验失败", 502)
        os.replace(part, destination)
    except OtaError:
        try:
            part.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    except urllib.error.HTTPError as exc:
        try:
            part.unlink(missing_ok=True)
        except OSError:
            pass
        raise OtaError("artifact_http_error", f"下载更新文件失败（HTTP {exc.code}）", 502) from exc
    except Exception as exc:
        try:
            part.unlink(missing_ok=True)
        except OSError:
            pass
        raise OtaError("artifact_download_failed", "下载更新文件失败", 502) from exc


class OtaManager:
    def __init__(
        self,
        cfg: Config,
        data_dir: Path,
        *,
        server_version: str,
        client_version: Callable[[], str] | str,
        event_callback: EventCallback | None = None,
    ) -> None:
        self.cfg = cfg
        self.updates_dir = Path(data_dir) / "updates"
        self.server_version = server_version
        self._client_version = client_version if callable(client_version) else (lambda: str(client_version))
        self._event_callback = event_callback
        self._check_lock = asyncio.Lock()
        self._download_lock = asyncio.Lock()
        self._wake = asyncio.Event()
        self._task: asyncio.Task | None = None
        self._stopping = False
        self._checking = False
        self._downloading: str | None = None

    # ------------------------------------------------------------------ state
    def _load_state(self) -> dict[str, Any]:
        raw = self.cfg.get("ota_state")
        if not isinstance(raw, dict):
            raw = {}
        state = dict(raw)
        state.setdefault("manifestUrl", "")
        state.setdefault("channel", "")
        state.setdefault("etag", "")
        state.setdefault("checkedAt", "")
        state.setdefault("result", "")
        state.setdefault("message", "")
        state.setdefault("manifest", None)
        state.setdefault("downloads", {})
        state.setdefault("announced", {})
        for key in ("downloads", "announced"):
            if not isinstance(state.get(key), dict):
                state[key] = {}
        return state

    def _save_state(self, state: dict[str, Any]) -> None:
        self.cfg.set("ota_state", state)

    def _client_current(self) -> str:
        try:
            value = str(self._client_version() or "").strip()
        except Exception:
            value = ""
        return value or self.server_version

    def _update_state(self, target: str, state: dict[str, Any]) -> dict[str, Any]:
        manifest = state.get("manifest")
        current = self.server_version if target == "server" else self._client_current()
        out: dict[str, Any] = {
            "available": False,
            "version": "",
            "size": 0,
            "sha256": "",
            "downloaded": False,
            "downloadUrl": "",
        }
        if not isinstance(manifest, dict):
            return out
        entry = manifest.get(target)
        if not isinstance(entry, dict):
            return out
        version = str(entry.get("version") or "")
        sha256 = str(entry.get("sha256") or "").lower()
        size = int(entry.get("size") or 0)
        out.update({
            "available": bool(version and is_newer(version, current)),
            "version": version,
            "size": size,
            "sha256": sha256,
        })
        record = state.get("downloads", {}).get(target)
        if isinstance(record, dict):
            filename = str(record.get("filename") or "")
            path = self.updates_dir / filename
            valid = (
                record.get("version") == version
                and str(record.get("sha256") or "").lower() == sha256
                and bool(filename)
                and path.is_file()
                and path.stat().st_size == size
            )
            if valid:
                out["downloaded"] = True
                if target == "client":
                    out["downloadUrl"] = f"/api/updates/client/{version}.zip"
        return out

    def current_client_package(self, version: str) -> Path | None:
        state = self._load_state()
        record = state.get("downloads", {}).get("client")
        if not isinstance(record, dict):
            return None
        if str(record.get("version") or "") != str(version):
            return None
        filename = str(record.get("filename") or "")
        if not filename:
            return None
        path = self.updates_dir / filename
        manifest = state.get("manifest")
        if not isinstance(manifest, dict):
            return None
        entry = manifest.get("client")
        if not isinstance(entry, dict) or entry.get("version") != version:
            return None
        sha256 = str(entry.get("sha256") or "").lower()
        size = int(entry.get("size") or 0)
        if path.is_file() and path.stat().st_size == size and str(record.get("sha256") or "").lower() == sha256:
            return path
        return None

    def status(self) -> dict[str, Any]:
        state = self._load_state()
        manifest = state.get("manifest")
        manifest_public: dict[str, Any] | None = None
        if isinstance(manifest, dict):
            manifest_public = {
                "schema": manifest.get("schema"),
                "channel": manifest.get("channel"),
                "publishedAt": manifest.get("publishedAt"),
                "server": {k: v for k, v in (manifest.get("server") or {}).items() if k != "url"},
                "client": {k: v for k, v in (manifest.get("client") or {}).items() if k != "url"},
                "signatureVerified": True,
            }
        return {
            "enabled": bool(self.cfg.get("ota_enabled")),
            "manifestUrl": str(self.cfg.get("ota_manifest_url") or ""),
            "channel": str(self.cfg.get("ota_channel") or DEFAULT_CHANNEL),
            "intervalMinutes": int(self.cfg.get("ota_interval_minutes") or DEFAULT_INTERVAL_MINUTES),
            "publicKeyConfigured": bool(str(self.cfg.get("ota_public_key") or "").strip()),
            "checking": self._checking,
            "downloading": self._downloading,
            "current": {
                "serverVersion": self.server_version,
                "clientVersion": self._client_current(),
            },
            "last": {
                "checkedAt": state.get("checkedAt") or None,
                "result": state.get("result") or None,
                "message": state.get("message") or "",
            },
            "manifest": manifest_public,
            "updates": {
                "server": self._update_state("server", state),
                "client": self._update_state("client", state),
            },
        }

    # --------------------------------------------------------------- checking
    def _error_state(self, state: dict[str, Any], exc: OtaError) -> None:
        state["checkedAt"] = iso(utcnow())
        state["result"] = "error"
        state["message"] = exc.message
        self._save_state(state)

    async def check(self) -> dict[str, Any]:
        if self._check_lock.locked():
            raise OtaError("busy", "正在检查更新，请稍后重试", 409)
        async with self._check_lock:
            self._checking = True
            state = self._load_state()
            try:
                url, _origin_value = validate_manifest_url(str(self.cfg.get("ota_manifest_url") or ""))
                public_key = str(self.cfg.get("ota_public_key") or "").strip()
                channel = str(self.cfg.get("ota_channel") or DEFAULT_CHANNEL).strip() or DEFAULT_CHANNEL
                same_source = (
                    state.get("manifestUrl") == url
                    and state.get("channel") == channel
                    and isinstance(state.get("manifest"), dict)
                )
                etag = str(state.get("etag") or "") if same_source else ""
                fetched = await asyncio.to_thread(fetch_manifest, url, etag)
                if fetched is None:
                    state["checkedAt"] = iso(utcnow())
                    state["result"] = "not_modified"
                    state["message"] = "更新清单未变化"
                    state["manifestUrl"] = url
                    state["channel"] = channel
                    self._save_state(state)
                    return self.status()

                manifest = validate_manifest(
                    fetched["body"], channel=channel, public_key=public_key, manifest_url=url,
                )
                # A signed release may add versions, but must never silently
                # roll a known release back to an older download.
                previous = state.get("manifest") if same_source else None
                if isinstance(previous, dict):
                    for target in TARGETS:
                        old = previous.get(target) if isinstance(previous.get(target), dict) else {}
                        new = manifest.get(target, {})
                        try:
                            if version_tuple(str(new.get("version") or "")) < version_tuple(str(old.get("version") or "")):
                                raise OtaError("version_regressed", "更新清单版本低于已检查到的版本")
                        except OtaError:
                            raise
                state.update({
                    "manifestUrl": url,
                    "channel": channel,
                    "etag": str(fetched.get("etag") or ""),
                    "checkedAt": iso(utcnow()),
                    "result": "ok",
                    "message": "",
                    "manifest": manifest,
                })
                self._save_state(state)
                await self._announce_available(state, manifest)
                return self.status()
            except OtaError as exc:
                self._error_state(state, exc)
                raise
            finally:
                self._checking = False

    async def _announce_available(self, state: dict[str, Any], manifest: dict[str, Any]) -> None:
        if self._event_callback is None:
            return
        announced = state.get("announced", {})
        changed = False
        for target, current in (("server", self.server_version), ("client", self._client_current())):
            entry = manifest.get(target) if isinstance(manifest.get(target), dict) else {}
            version = str(entry.get("version") or "")
            if version and is_newer(version, current) and announced.get(target) != version:
                announced[target] = version
                changed = True
                label = "服务端" if target == "server" else "学生端"
                try:
                    await self._event_callback(
                        "ota_available",
                        f"发现新的{label}版本",
                        f"Netlify 更新清单提供了 {label} {version}（当前 {current}）。",
                        "info",
                        {"target": target, "version": version, "current": current},
                    )
                except Exception:
                    log.exception("failed to record OTA availability event")
        if changed:
            state["announced"] = announced
            self._save_state(state)

    # -------------------------------------------------------------- downloads
    async def download(self, target: str) -> dict[str, Any]:
        if target not in TARGETS:
            raise OtaError("invalid_target", "更新目标无效")
        if self._download_lock.locked():
            raise OtaError("busy", "正在下载更新文件，请稍后重试", 409)
        async with self._download_lock:
            self._downloading = target
            try:
                state = self._load_state()
                manifest = state.get("manifest")
                if not isinstance(manifest, dict):
                    raise OtaError("no_manifest", "请先检查更新")
                entry = manifest.get(target)
                if not isinstance(entry, dict):
                    raise OtaError("no_update", "更新清单中没有该文件")
                version = str(entry.get("version") or "")
                sha256 = str(entry.get("sha256") or "").lower()
                size = int(entry.get("size") or 0)
                if not version or not sha256 or not size:
                    raise OtaError("no_update", "更新清单中没有该文件")
                current = self.server_version if target == "server" else self._client_current()
                if not is_newer(version, current):
                    raise OtaError("no_update", "没有可下载的新版本", 409)
                filename = f"{target}-{re.sub(r'[^0-9A-Za-z._-]', '_', version)}.zip"
                destination = self.updates_dir / filename
                record = state.get("downloads", {}).get(target)
                cached = (
                    isinstance(record, dict)
                    and record.get("version") == version
                    and str(record.get("sha256") or "").lower() == sha256
                    and destination.is_file()
                    and destination.stat().st_size == size
                )
                if not cached:
                    url = _validate_artifact_url(
                        str(entry.get("url") or ""),
                        _origin(str(state.get("manifestUrl") or "")),
                    )
                    await asyncio.to_thread(_download_artifact, url, destination, sha256, size)
                    state.setdefault("downloads", {})[target] = {
                        "version": version,
                        "filename": filename,
                        "sha256": sha256,
                        "size": size,
                        "downloadedAt": iso(utcnow()),
                    }
                    self._save_state(state)
                return self.status()
            finally:
                self._downloading = None

    # --------------------------------------------------------------- lifecycle
    async def start(self) -> None:
        if self._task is not None and not self._task.done():
            return
        self._stopping = False
        self._task = asyncio.create_task(self._loop(), name="ilock-ota")

    async def stop(self) -> None:
        self._stopping = True
        self._wake.set()
        task = self._task
        self._task = None
        if task is not None:
            task.cancel()
            try:
                await task
            except (asyncio.CancelledError, Exception):
                pass

    def wake(self) -> None:
        """Re-read configuration and check soon (used by the config API)."""
        self._wake.set()

    async def _loop(self) -> None:
        while not self._stopping:
            interval = max(1, int(self.cfg.get("ota_interval_minutes") or DEFAULT_INTERVAL_MINUTES))
            try:
                await asyncio.wait_for(self._wake.wait(), timeout=interval * 60)
                self._wake.clear()
            except asyncio.TimeoutError:
                pass
            if self._stopping:
                break
            if not bool(self.cfg.get("ota_enabled")):
                continue
            if not str(self.cfg.get("ota_manifest_url") or "").strip():
                continue
            try:
                await self.check()
            except OtaError as exc:
                log.warning("OTA check failed: %s", exc.message)
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception("OTA check failed unexpectedly")
