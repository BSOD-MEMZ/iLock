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
import http.client
import ipaddress
import json
import logging
import os
import re
import shutil
import ssl
import stat
import time
import uuid
import urllib.error
import urllib.request
import zipfile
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
MAX_ARCHIVE_ENTRIES = 5000
MAX_EXTRACTED_BYTES = 1024 * 1024 * 1024
MAX_ARTIFACT_PARTS = 32
# A release can be much larger than one HTTP response on a slow link. Fetch
# large artifacts in bounded byte ranges so an interrupted connection only
# loses the unread tail of one small request. Product updates are expected to
# keep making progress across OTA intervals.
DOWNLOAD_CHUNK_BYTES = 512 * 1024
DOWNLOAD_READ_BYTES = 64 * 1024
DOWNLOAD_MAX_RETRIES = 4
DOWNLOAD_RETRY_DELAY = 0.25
DEFAULT_CHANNEL = "stable"
DEFAULT_INTERVAL_MINUTES = 10
VERSION_RE = re.compile(r"^\d+(?:\.\d+){0,3}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
TARGETS = ("server", "client")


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
        parts = entry.get("parts")
        if parts is not None:
            # Large releases can be split into same-origin chunks so a static
            # host with a per-file size limit (GitHub rejects files >100 MiB)
            # can still serve the assembled artifact. The signed manifest
            # pins every chunk and the final SHA-256.
            if not isinstance(parts, list) or not 1 <= len(parts) <= MAX_ARTIFACT_PARTS:
                raise OtaError("invalid_manifest", f"{target} 分卷信息无效")
            part_total = 0
            for part in parts:
                if not isinstance(part, dict):
                    raise OtaError("invalid_manifest", f"{target} 分卷信息无效")
                part_size = part.get("size")
                if isinstance(part_size, bool) or not isinstance(part_size, int) or part_size <= 0:
                    raise OtaError("invalid_manifest", f"{target} 分卷大小无效")
                part_digest = part.get("sha256")
                if not isinstance(part_digest, str) or not SHA256_RE.match(part_digest.lower()):
                    raise OtaError("invalid_manifest", f"{target} 分卷 SHA-256 无效")
                _validate_artifact_url(str(part.get("url") or ""), manifest_origin)
                part_total += part_size
            if part_total != size:
                raise OtaError("invalid_manifest", f"{target} 分卷大小之和不匹配")
            if entry.get("url"):
                _validate_artifact_url(str(entry.get("url") or ""), manifest_origin)
        else:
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


class _RangeUnsupported(Exception):
    """The artifact host did not honour a Range request."""


def _is_retryable_download_error(exc: BaseException) -> bool:
    if isinstance(exc, urllib.error.HTTPError):
        return exc.code in (408, 429) or 500 <= exc.code < 600
    return isinstance(
        exc,
        (
            urllib.error.URLError,
            http.client.HTTPException,
            TimeoutError,
            ConnectionError,
            ssl.SSLError,
        ),
    )


def _unlink_file(path: Path) -> None:
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass


def _file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        while True:
            block = source.read(1024 * 1024)
            if not block:
                break
            digest.update(block)
    return digest.hexdigest()


def _file_matches(path: Path, size: int, sha256: str) -> bool:
    try:
        return (
            path.is_file()
            and path.stat().st_size == size
            and safe_compare(_file_sha256(path), sha256.lower())
        )
    except OSError:
        return False


def _download_full_artifact(url: str, partial: Path, size: int, timeout: float) -> None:
    """Download the whole response once. Used for small artifacts and as a fallback."""
    with _open_url(url, timeout) as response:
        status = getattr(response, "status", 200)
        if status != 200:
            raise OtaError("artifact_http_error", f"下载更新文件失败（HTTP {status}）", 502)
        declared = response.headers.get("Content-Length")
        if declared and declared.isdigit() and int(declared) != size:
            raise OtaError("artifact_size_mismatch", "更新文件大小与清单不一致", 502)
        received = 0
        with open(partial, "wb") as output:
            while True:
                block = response.read(DOWNLOAD_READ_BYTES)
                if not block:
                    break
                received += len(block)
                if received > size:
                    raise OtaError("artifact_size_mismatch", "更新文件大小与清单不一致", 502)
                output.write(block)
    if received != size:
        raise OtaError("artifact_size_mismatch", "更新文件大小与清单不一致", 502)


def _download_range_artifact(
    url: str,
    partial: Path,
    size: int,
    timeout: float,
    chunk_size: int,
    max_retries: int,
    retry_delay: float,
) -> None:
    """Fetch a large artifact in byte ranges, keeping already received bytes."""
    retries = 0
    while True:
        try:
            offset = partial.stat().st_size if partial.exists() else 0
        except OSError:
            offset = 0
        if offset >= size:
            return
        end = min(offset + chunk_size, size) - 1
        before = offset
        error: BaseException | None = None
        try:
            with _open_url(
                url, timeout,
                {"Range": f"bytes={offset}-{end}", "Accept-Encoding": "identity"},
            ) as response:
                status = getattr(response, "status", None)
                if status == 200:
                    raise _RangeUnsupported()
                if status != 206:
                    raise OtaError("artifact_http_error", f"下载更新文件失败（HTTP {status}）", 502)
                content_range = str(response.headers.get("Content-Range") or "").strip()
                match = re.fullmatch(r"bytes\s+(\d+)-(\d+)/(\d+)", content_range, re.IGNORECASE)
                if not match:
                    raise OtaError("artifact_http_error", "服务器返回了无效的分段响应", 502)
                range_start, range_end, total = (int(match.group(i)) for i in (1, 2, 3))
                if range_start != offset or range_end > end or total != size or range_end < range_start:
                    raise OtaError("artifact_http_error", "服务器返回了无效的分段响应", 502)
                expected = range_end - offset + 1
                declared = response.headers.get("Content-Length")
                if declared and declared.isdigit() and int(declared) != expected:
                    raise OtaError("artifact_size_mismatch", "更新文件大小与清单不一致", 502)
                with open(partial, "ab") as output:
                    remaining = expected
                    while remaining > 0:
                        block = response.read(min(DOWNLOAD_READ_BYTES, remaining))
                        if not block:
                            break
                        output.write(block)
                        remaining -= len(block)
        except _RangeUnsupported:
            raise
        except urllib.error.HTTPError as exc:
            if not _is_retryable_download_error(exc):
                raise OtaError(
                    "artifact_http_error", f"下载更新文件失败（HTTP {exc.code}）", 502,
                ) from exc
            error = exc
        except OtaError:
            raise
        except Exception as exc:
            if not _is_retryable_download_error(exc):
                raise
            error = exc
        try:
            after = partial.stat().st_size if partial.exists() else 0
        except OSError:
            after = 0
        if after > before:
            retries = 0
            continue
        retries += 1
        if retries > max_retries:
            raise OtaError("artifact_download_failed", "下载更新文件失败", 502) from error
        if retry_delay:
            time.sleep(retry_delay)


def _download_artifact(url: str, destination: Path, sha256: str, size: int, timeout: float = 60.0) -> None:
    """Download one artifact atomically, resuming large transfers with Range."""
    expected = sha256.lower()
    destination.parent.mkdir(parents=True, exist_ok=True)
    if _file_matches(destination, size, expected):
        return
    _unlink_file(destination)
    partial = destination.with_name(f"{destination.name}.{expected[:16]}.part")
    try:
        if partial.exists() and partial.stat().st_size > size:
            _unlink_file(partial)
    except OSError:
        pass

    def download_full() -> None:
        try:
            _download_full_artifact(url, partial, size, timeout)
        except urllib.error.HTTPError as exc:
            raise OtaError("artifact_http_error", f"下载更新文件失败（HTTP {exc.code}）", 502) from exc
        except OtaError:
            raise
        except Exception as exc:
            raise OtaError("artifact_download_failed", "下载更新文件失败", 502) from exc

    if size <= DOWNLOAD_CHUNK_BYTES:
        try:
            download_full()
        except Exception:
            _unlink_file(partial)
            raise
    else:
        try:
            _download_range_artifact(
                url, partial, size, timeout, DOWNLOAD_CHUNK_BYTES,
                DOWNLOAD_MAX_RETRIES, DOWNLOAD_RETRY_DELAY,
            )
        except _RangeUnsupported:
            _unlink_file(partial)
            try:
                download_full()
            except Exception:
                _unlink_file(partial)
                raise
        except OtaError as exc:
            if exc.code != "artifact_download_failed":
                _unlink_file(partial)
            raise
        except Exception:
            _unlink_file(partial)
            raise
    try:
        if not partial.is_file() or partial.stat().st_size != size:
            raise OtaError("artifact_size_mismatch", "更新文件大小与清单不一致", 502)
        if not safe_compare(_file_sha256(partial), expected):
            raise OtaError("artifact_checksum_mismatch", "更新文件 SHA-256 校验失败", 502)
        os.replace(partial, destination)
    except OtaError:
        _unlink_file(partial)
        raise
    except OSError as exc:
        raise OtaError("artifact_download_failed", "下载更新文件失败", 502) from exc


def _download_parts_artifact(
    parts: list[dict[str, Any]],
    manifest_origin: tuple[str, str, int],
    destination: Path,
    sha256: str,
    size: int,
    timeout: float = 60.0,
) -> None:
    """Download same-origin chunks, verify each, and assemble the final ZIP.

    Verified part files stay on disk until the final archive is installed, so a
    retry after a network failure continues instead of starting from part one.
    """
    destination.parent.mkdir(parents=True, exist_ok=True)
    assembled = destination.with_name(destination.name + ".assemble")
    part_paths: list[Path] = []
    completed = False
    try:
        digest = hashlib.sha256()
        received = 0
        with open(assembled, "wb") as output:
            for index, part in enumerate(parts):
                part_url = _validate_artifact_url(str(part.get("url") or ""), manifest_origin)
                part_sha = str(part.get("sha256") or "").lower()
                part_size = int(part.get("size") or 0)
                part_path = destination.with_name(f"{destination.name}.part{index + 1}")
                part_paths.append(part_path)
                _download_artifact(part_url, part_path, part_sha, part_size, timeout=timeout)
                with open(part_path, "rb") as source:
                    while True:
                        chunk = source.read(1024 * 1024)
                        if not chunk:
                            break
                        received += len(chunk)
                        if received > size:
                            raise OtaError("artifact_size_mismatch", "更新分卷大小与清单不一致", 502)
                        digest.update(chunk)
                        output.write(chunk)
        if received != size:
            raise OtaError("artifact_size_mismatch", "更新分卷大小与清单不一致", 502)
        if not safe_compare(digest.hexdigest(), sha256.lower()):
            raise OtaError("artifact_checksum_mismatch", "更新文件 SHA-256 校验失败", 502)
        os.replace(assembled, destination)
        completed = True
    except OtaError:
        raise
    except Exception as exc:
        raise OtaError("artifact_download_failed", "下载更新文件失败", 502) from exc
    finally:
        _unlink_file(assembled)
        if completed:
            for path in part_paths:
                _unlink_file(path)


class OtaManager:
    def __init__(
        self,
        cfg: Config,
        data_dir: Path,
        *,
        server_version: str,
        client_version: Callable[[], str] | str,
        install_dir: str | Path | None = None,
        client_update_callback: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
    ) -> None:
        self.cfg = cfg
        self.updates_dir = Path(data_dir) / "updates"
        self.data_dir = Path(data_dir)
        self.install_dir = Path(install_dir) if install_dir else self.data_dir.parent
        self.server_version = server_version
        self._client_version = client_version if callable(client_version) else (lambda: str(client_version))
        self._client_update_callback = client_update_callback
        self._check_lock = asyncio.Lock()
        self._download_lock = asyncio.Lock()
        self._stage_lock = asyncio.Lock()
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
        if not isinstance(state.get("downloads"), dict):
            state["downloads"] = {}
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
            "ready": False,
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
                # A package already cached for the current server release can
                # still be distributed to older student machines.
                out["ready"] = True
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

    def client_update_info(self, device_version: str) -> dict[str, Any] | None:
        """Signed client package ready to serve to an older student machine."""
        state = self._load_state()
        manifest = state.get("manifest")
        if not isinstance(manifest, dict):
            return None
        entry = manifest.get("client")
        if not isinstance(entry, dict):
            return None
        version = str(entry.get("version") or "")
        if not version or not is_newer(version, str(device_version or "")):
            return None
        package = self.current_client_package(version)
        if package is None:
            return None
        return {
            "version": version,
            "sha256": str(entry.get("sha256") or "").lower(),
            "size": int(entry.get("size") or 0),
            "url": f"/api/updates/client/{version}.zip",
        }

    # ------------------------------------------------------- launcher state
    def _launcher_state(self) -> dict[str, Any]:
        root = self.install_dir
        active_path = root / "active.json"
        result_path = self.data_dir / "update" / "result.json"
        launcher_path = self.data_dir / "update" / "launcher-state.json"
        active = self._read_json(active_path)
        result = self._read_json(result_path)
        launcher = self._read_json(launcher_path)
        available = bool(
            str(os.environ.get("ILOCK_LAUNCHER") or "").strip()
            or (root / "active.json").is_file()
            or (root / "releases").is_dir()
        )
        return {
            "available": available,
            "activeVersion": str(active.get("version") or "") if isinstance(active, dict) else "",
            "previousVersion": str(active.get("previous") or "") if isinstance(active, dict) else "",
            "verified": bool(active.get("verified", True)) if isinstance(active, dict) else False,
            "result": result if isinstance(result, dict) else None,
            "state": launcher if isinstance(launcher, dict) else None,
        }

    @staticmethod
    def _read_json(path: Path) -> Any:
        try:
            return json.loads(path.read_text(encoding="utf-8-sig"))
        except Exception:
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
        launcher = self._launcher_state()
        server_update = self._update_state("server", state)
        server_update["applyAvailable"] = bool(
            server_update.get("available") and server_update.get("downloaded")
            and launcher["available"] and not bool(launcher.get("verified") is False)
        )
        return {
            "enabled": bool(self.cfg.get("ota_enabled")),
            "manifestUrl": str(self.cfg.get("ota_manifest_url") or ""),
            "channel": str(self.cfg.get("ota_channel") or DEFAULT_CHANNEL),
            "intervalMinutes": int(self.cfg.get("ota_interval_minutes") or DEFAULT_INTERVAL_MINUTES),
            "autoApply": bool(self.cfg.get("ota_auto_apply", True)),
            "publicKeyConfigured": bool(str(self.cfg.get("ota_public_key") or "").strip()),
            "checking": self._checking,
            "downloading": self._downloading,
            "current": {
                "serverVersion": self.server_version,
                "clientVersion": self._client_current(),
            },
            "launcher": launcher,
            "last": {
                "checkedAt": state.get("checkedAt") or None,
                "result": state.get("result") or None,
                "message": state.get("message") or "",
            },
            "manifest": manifest_public,
            "updates": {
                "server": server_update,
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
                return self.status()
            except OtaError as exc:
                self._error_state(state, exc)
                raise
            finally:
                self._checking = False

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
                # The server must always be strictly newer. A client package
                # that already matches the server's bundled installer is still
                # useful: older student machines need it for distribution.
                if target == "server" and not is_newer(version, current):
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
                    manifest_origin = _origin(str(state.get("manifestUrl") or ""))
                    parts = entry.get("parts")
                    if isinstance(parts, list) and parts:
                        await asyncio.to_thread(
                            _download_parts_artifact, parts, manifest_origin,
                            destination, sha256, size,
                        )
                    else:
                        url = _validate_artifact_url(str(entry.get("url") or ""), manifest_origin)
                        await asyncio.to_thread(_download_artifact, url, destination, sha256, size)
                    state.setdefault("downloads", {})[target] = {
                        "version": version,
                        "filename": filename,
                        "sha256": sha256,
                        "size": size,
                        "downloadedAt": iso(utcnow()),
                    }
                    self._save_state(state)
                if target == "client" and self._client_update_callback is not None:
                    try:
                        await self._client_update_callback({
                            "version": version,
                            "sha256": sha256,
                            "size": size,
                            "url": f"/api/updates/client/{version}.zip",
                        })
                    except Exception:
                        log.exception("failed to notify students about the new client package")
                return self.status()
            finally:
                self._downloading = None

    # -------------------------------------------------- server package apply
    @staticmethod
    def _validated_zip_entries(archive: Path, expected_version: str) -> list[zipfile.ZipInfo]:
        """Return ZIP entries after rejecting traversal, links and bombs."""
        try:
            zf = zipfile.ZipFile(archive)
        except (OSError, zipfile.BadZipFile) as exc:
            raise OtaError("invalid_server_package", "服务端更新包不是有效的 ZIP 文件") from exc
        with zf:
            infos = zf.infolist()
            if not infos or len(infos) > MAX_ARCHIVE_ENTRIES:
                raise OtaError("invalid_server_package", "服务端更新包条目数量无效")
            seen: set[str] = set()
            total = 0
            release_meta: dict[str, Any] | None = None
            for info in infos:
                name = info.filename.replace("\\", "/")
                if not name or name.startswith("/") or name.startswith("//"):
                    raise OtaError("invalid_server_package", "服务端更新包包含非法路径")
                parts = [part for part in name.split("/") if part not in ("", ".")]
                if not parts or any(part == ".." for part in parts):
                    raise OtaError("invalid_server_package", "服务端更新包包含非法路径")
                if any(":" in part for part in parts):
                    raise OtaError("invalid_server_package", "服务端更新包包含非法路径")
                normalized = "/".join(parts)
                if normalized in seen:
                    raise OtaError("invalid_server_package", "服务端更新包包含重复条目")
                seen.add(normalized)
                if info.flag_bits & 0x1:
                    raise OtaError("invalid_server_package", "服务端更新包不能包含加密条目")
                mode = info.external_attr >> 16
                if stat.S_ISLNK(mode):
                    raise OtaError("invalid_server_package", "服务端更新包不能包含符号链接")
                total += max(0, info.file_size)
                if total > MAX_EXTRACTED_BYTES:
                    raise OtaError("invalid_server_package", "服务端更新包解压后过大")
                if normalized == "release.json":
                    try:
                        release_meta = json.loads(zf.read(info).decode("utf-8-sig"))
                    except Exception as exc:
                        raise OtaError("invalid_server_package", "服务端更新包缺少有效的发布信息") from exc
            if release_meta is None or not isinstance(release_meta, dict):
                raise OtaError("invalid_server_package", "服务端更新包缺少 release.json")
            if str(release_meta.get("version") or "") != expected_version:
                raise OtaError("invalid_server_package", "服务端更新包版本与清单不一致")
            if str(release_meta.get("kind") or "server") != "server":
                raise OtaError("invalid_server_package", "更新包不是服务端包")
            if "ilock_server/__main__.py" not in seen:
                raise OtaError("invalid_server_package", "服务端更新包缺少服务入口")
            return infos

    @staticmethod
    def _extract_zip(archive: Path, destination: Path, infos: list[zipfile.ZipInfo]) -> None:
        destination.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(archive) as zf:
            for info in infos:
                parts = [part for part in info.filename.replace("\\", "/").split("/") if part not in ("", ".")]
                if not parts:
                    continue
                target = destination.joinpath(*parts)
                if info.is_dir():
                    target.mkdir(parents=True, exist_ok=True)
                    continue
                target.parent.mkdir(parents=True, exist_ok=True)
                with zf.open(info) as source, open(target, "wb") as output:
                    shutil.copyfileobj(source, output, length=1024 * 1024)

    async def stage_server(self) -> dict[str, Any]:
        """Extract the verified server ZIP into ``releases/<version>/app``."""
        async with self._stage_lock:
            state = self._load_state()
            manifest = state.get("manifest")
            if not isinstance(manifest, dict) or not isinstance(manifest.get("server"), dict):
                raise OtaError("no_manifest", "请先检查更新")
            if not is_newer(str(manifest["server"].get("version") or ""), self.server_version):
                raise OtaError("no_update", "没有可应用的服务端新版本", 409)
            launcher = self._launcher_state()
            if not launcher["available"]:
                raise OtaError(
                    "launcher_unavailable",
                    "当前服务端不是由版本启动器运行，无法自动切换",
                    409,
                )
            update = self._update_state("server", state)
            if not update.get("downloaded"):
                raise OtaError("not_downloaded", "请先下载服务端更新包", 409)
            version = str(update["version"])
            sha256 = str(update["sha256"]).lower()
            record = state.get("downloads", {}).get("server")
            if not isinstance(record, dict):
                raise OtaError("not_downloaded", "请先下载服务端更新包", 409)
            archive = self.updates_dir / str(record.get("filename") or "")
            if not archive.is_file():
                raise OtaError("not_downloaded", "服务端更新包缓存不存在", 409)
            if launcher.get("activeVersion") == version:
                raise OtaError("no_update", "该服务端版本已经激活", 409)

            releases = self.install_dir / "releases"
            version_dir = releases / version
            installed_marker = version_dir / "installed.json"
            existing = self._read_json(installed_marker)
            if isinstance(existing, dict) and str(existing.get("sha256") or "").lower() == sha256:
                if (version_dir / "app" / "release.json").is_file():
                    state["staged"] = {
                        "version": version, "sha256": sha256, "stagedAt": iso(utcnow()),
                    }
                    self._save_state(state)
                    return self.status()

            infos = await asyncio.to_thread(self._validated_zip_entries, archive, version)
            releases.mkdir(parents=True, exist_ok=True)
            staging = releases / f".stage-{version}-{uuid.uuid4().hex[:10]}"
            try:
                await asyncio.to_thread(self._extract_zip, archive, staging, infos)
                if version_dir.exists():
                    shutil.rmtree(version_dir, ignore_errors=False)
                version_dir.mkdir(parents=True, exist_ok=True)
                os.replace(staging, version_dir / "app")
            except OtaError:
                shutil.rmtree(staging, ignore_errors=True)
                raise
            except Exception as exc:
                shutil.rmtree(staging, ignore_errors=True)
                raise OtaError("stage_failed", f"解压服务端更新包失败：{exc}", 500) from exc
            try:
                installed_marker.write_text(
                    json.dumps({"version": version, "sha256": sha256, "stagedAt": iso(utcnow())},
                               ensure_ascii=False, indent=2),
                    encoding="utf-8",
                )
            except OSError:
                pass
            state["staged"] = {"version": version, "sha256": sha256, "stagedAt": iso(utcnow())}
            self._save_state(state)
            log.info("staged server release %s (%s)", version, sha256[:12])
            return self.status()

    async def apply_server(self, actor: str = "admin") -> dict[str, Any]:
        """Ask the stable launcher to switch to the staged server release."""
        launcher = self._launcher_state()
        if not launcher["available"]:
            raise OtaError(
                "launcher_unavailable",
                "当前服务端不是由版本启动器运行，无法自动切换",
                409,
            )
        state = self._load_state()
        manifest = state.get("manifest")
        if not isinstance(manifest, dict) or not isinstance(manifest.get("server"), dict):
            raise OtaError("no_manifest", "请先检查更新")
        entry = manifest["server"]
        version = str(entry.get("version") or "")
        sha256 = str(entry.get("sha256") or "").lower()
        if not is_newer(version, self.server_version):
            raise OtaError("no_update", "没有可应用的服务端新版本", 409)
        update = self._update_state("server", state)
        if not update.get("downloaded"):
            raise OtaError("not_downloaded", "请先下载服务端更新包", 409)
        staged = state.get("staged")
        if not (
            isinstance(staged, dict)
            and staged.get("version") == version
            and str(staged.get("sha256") or "").lower() == sha256
        ) or not (self.install_dir / "releases" / version / "app" / "release.json").is_file():
            await self.stage_server()
            state = self._load_state()
        update_dir = self.data_dir / "update"
        update_dir.mkdir(parents=True, exist_ok=True)
        request = {
            "version": version,
            "previous": self.server_version,
            "sha256": sha256,
            "requestedAt": iso(utcnow()),
            "requestedBy": actor,
        }
        request_path = update_dir / "apply.json"
        temp_path = update_dir / f".apply-{uuid.uuid4().hex[:8]}.tmp"
        temp_path.write_text(json.dumps(request, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(temp_path, request_path)
        try:
            (update_dir / "result.json").unlink(missing_ok=True)
        except OSError:
            pass
        state["lastApply"] = {
            "status": "requested",
            "version": version,
            "previous": self.server_version,
            "requestedAt": request["requestedAt"],
        }
        self._save_state(state)
        log.info("requested server switch to %s", version)
        return self.status()

    async def _ensure_client_package(self) -> None:
        state = self._load_state()
        manifest = state.get("manifest")
        if not isinstance(manifest, dict) or not isinstance(manifest.get("client"), dict):
            return
        version = str(manifest["client"].get("version") or "")
        sha256 = str(manifest["client"].get("sha256") or "").lower()
        record = state.get("downloads", {}).get("client")
        filename = f"client-{re.sub(r'[^0-9A-Za-z._-]', '_', version)}.zip"
        destination = self.updates_dir / filename
        cached = (
            isinstance(record, dict)
            and record.get("version") == version
            and str(record.get("sha256") or "").lower() == sha256
            and destination.is_file()
            and destination.stat().st_size == int(manifest["client"].get("size") or 0)
        )
        if not cached:
            await self.download("client")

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

    async def _auto_cycle(self) -> None:
        """Check, then download/apply when automatic updates are enabled."""
        await self.check()
        if not bool(self.cfg.get("ota_auto_apply", True)):
            return
        state = self._load_state()
        manifest = state.get("manifest")
        if not isinstance(manifest, dict):
            return
        if isinstance(manifest.get("client"), dict):
            try:
                await self._ensure_client_package()
            except OtaError as exc:
                log.warning("automatic client package download failed: %s", exc.message)
        server_entry = manifest.get("server")
        if not isinstance(server_entry, dict):
            return
        version = str(server_entry.get("version") or "")
        if not is_newer(version, self.server_version):
            return
        # A release that just failed health and was rolled back must not be
        # retried automatically every interval. A newer release or a manual
        # admin apply clears the block.
        previous_result = self._launcher_state().get("result")
        if (
            isinstance(previous_result, dict)
            and previous_result.get("version") == version
            and previous_result.get("status") in ("failed", "rolled-back")
        ):
            log.warning("automatic apply skipped: release %s previously failed", version)
            return
        await self.download("server")
        await self.stage_server()
        await self.apply_server("auto")

    async def _loop(self) -> None:
        self._wake.set()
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
                await self._auto_cycle()
            except OtaError as exc:
                log.warning("OTA update failed: %s", exc.message)
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception("OTA update failed unexpectedly")
