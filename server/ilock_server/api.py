"""HTTP API, admin/device WebSockets, install script and static files."""

from __future__ import annotations

import asyncio
import base64
import binascii
import hashlib
import ipaddress
import json
import logging
import mimetypes
import os
import re
import socket
import sqlite3
import time
from collections import defaultdict, deque
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlparse
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import Body, Depends, FastAPI, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import __version__, schedule_engine
from .blocklist import normalize_patterns
from .config import Config
from .db import Database
from .lock_state import compute_lock
from .runtime import AdminConn, Runtime
from .security import hash_password, hash_token, new_token, verify_password
from .timeutil import get_zone, iso, iso_opt, parse_iso, utcnow

log = logging.getLogger("ilock.api")

SERVER_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DATA_DIR = SERVER_ROOT / "data"
DEFAULT_WEB_DIR = SERVER_ROOT / "web"
DEFAULT_DOWNLOADS_DIR = SERVER_ROOT / "static" / "downloads"
CLIENT_ZIP_NAME = "iLockClient-win32-x64.zip"


# --------------------------------------------------------------------- models
class LoginBody(BaseModel):
    username: str = Field(min_length=1, max_length=64)
    password: str = Field(min_length=1, max_length=256)


class ChangePasswordBody(BaseModel):
    oldPassword: str = Field(min_length=1, max_length=256)
    newPassword: str = Field(min_length=6, max_length=256)


class ProfileBody(BaseModel):
    username: str | None = Field(default=None, max_length=32)
    avatar: str | None = Field(default=None, max_length=400_000)


class ScheduleBody(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    days: Any = None
    startTime: str
    endTime: str
    enabled: bool = True
    deviceIds: list[str] | None = None


class CommandBody(BaseModel):
    action: str
    deviceIds: list[str] | None = None
    durationMinutes: float | None = None


class MessageBody(BaseModel):
    title: str = Field(min_length=1, max_length=80)
    body: str = Field(default="", max_length=500)
    level: str = "info"
    deviceIds: list[str] | None = None


class DevicePatchBody(BaseModel):
    name: str | None = Field(default=None, max_length=40)
    disabled: bool | None = None


class BlocklistBody(BaseModel):
    enabled: bool = True
    patterns: list[str] = Field(default_factory=list)


class UnlockPasswordBody(BaseModel):
    password: str = Field(default="", max_length=64)


class UnlockRequestDecisionBody(BaseModel):
    action: str


class SettingsBody(BaseModel):
    timezone: str | None = None
    lockNotice: str | None = Field(default=None, max_length=200)
    schoolName: str | None = Field(default=None, max_length=60)
    lockPersonalization: bool | None = None
    unlockDurationMinutes: int | None = None
    offlineTimeoutSeconds: int | None = None
    screenIntervalMs: int | None = None
    screenWidth: int | None = None
    screenQuality: int | None = None
    publicServerUrl: str | None = Field(default=None, max_length=200)


class GlobalWallpaperBody(BaseModel):
    dataUrl: str = Field(max_length=16_000_000)
    name: str | None = Field(default=None, max_length=120)


GLOBAL_WALLPAPER_MAX_BYTES = 8 * 1024 * 1024
GLOBAL_WALLPAPER_DATA_URL = re.compile(
    r"^data:image/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\r\n]+)$"
)
GLOBAL_WALLPAPER_MAGIC = {
    "png": (b"\x89PNG\r\n\x1a\n",),
    "jpg": (b"\xff\xd8\xff",),
    "gif": (b"GIF87a", b"GIF89a"),
    "webp": (b"RIFF",),
}


# -------------------------------------------------------------------- helpers
def local_ipv4_addresses() -> list[str]:
    ips: set[str] = set()
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            s.connect(("10.255.255.255", 1))
            ips.add(s.getsockname()[0])
        finally:
            s.close()
    except Exception:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ips.add(info[4][0])
    except Exception:
        pass
    out = []
    for ip in ips:
        try:
            addr = ipaddress.ip_address(ip)
        except ValueError:
            continue
        if addr.is_loopback or addr.is_link_local or addr.is_unspecified:
            continue
        out.append(ip)
    out.sort()
    return out


def mask_password(value: str) -> str:
    return "•" * 8 if value else ""


def _ps_quote(value: str) -> str:
    return "'" + str(value).replace("'", "''") + "'"


def build_install_script(server_url: str, client_version: str = "0.1.0",
                         server_urls: list[str] | None = None) -> str:
    server_url = server_url.rstrip("/")
    urls: list[str] = []
    for candidate in [server_url, *(server_urls or [])]:
        url = str(candidate or "").strip().rstrip("/")
        if url and url not in urls:
            urls.append(url)
    if not urls:
        urls = [server_url]
    safe_url = server_url.replace("'", "''")
    safe_urls = ", ".join(_ps_quote(url) for url in urls)
    return f"""# iLock 学生端静默安装脚本 (client {client_version})
# 用法: irm {server_url}/install.ps1 -UseBasicParsing | iex
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {{
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.ServicePointManager]::SecurityProtocol
}} catch {{ }}

$server = '{safe_url}'
# Candidate addresses of the same server (Wi-Fi / Ethernet / DNS name). The
# agent tries them in order and keeps this list in bootstrap.json.
[string[]]$servers = @({safe_urls})
# The native agent is the resident autostart entry; iLockClient.exe is the
# on-demand Electron UI that the agent starts for lock/settings/messages.
$exeName = 'iLockAgent.exe'
$uiExeName = 'iLockClient.exe'

$running = Get-Process -Name 'iLockAgent','iLockClient' -ErrorAction SilentlyContinue
if ($running) {{ $running | Stop-Process -Force -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 500 }}

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
$isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if ($isAdmin) {{
    # Per-machine install (shared by every user of this computer).
    $installDir = Join-Path $env:ProgramFiles 'iLockClient'
    $runKey = 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
}} else {{
    # No administrator rights: install for the current user only.
    $installDir = Join-Path $env:LOCALAPPDATA 'Programs\\iLockClient'
    $runKey = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
}}

$zipPath = Join-Path $env:TEMP ('iLockClient-' + [guid]::NewGuid().ToString('N') + '.zip')
$extractDir = Join-Path $env:TEMP ('iLockClient-' + [guid]::NewGuid().ToString('N'))

try {{
    $downloaded = $false
    foreach ($candidate in $servers) {{
        try {{
            Invoke-WebRequest -Uri ($candidate + '/download/client') -OutFile $zipPath -UseBasicParsing
            if ((Test-Path $zipPath) -and (Get-Item $zipPath).Length -ge 1024) {{ $downloaded = $true; break }}
        }} catch {{ }}
    }}
    if (-not $downloaded) {{ throw '下载学生端安装包失败：服务器未提供安装包' }}
    Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force
    if (-not (Test-Path (Join-Path $extractDir $exeName))) {{ throw '安装包内容不完整（缺少 $exeName）' }}
    if (-not (Test-Path (Join-Path $extractDir $uiExeName))) {{ throw '安装包内容不完整（缺少 $uiExeName）' }}

    New-Item -ItemType Directory -Force -Path $installDir | Out-Null
    $existing = Get-ChildItem -LiteralPath $installDir -Force -ErrorAction SilentlyContinue | Where-Object {{ $_.Name -ne 'bootstrap.json' }}
    if ($existing) {{ $existing | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue }}
    Copy-Item -Path (Join-Path $extractDir '*') -Destination $installDir -Recurse -Force

    $bootstrap = @{{ serverUrl = $server; serverUrls = $servers }} | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText((Join-Path $installDir 'bootstrap.json'), $bootstrap, (New-Object System.Text.UTF8Encoding($false)))

    $exePath = Join-Path $installDir $exeName
    $uiExePath = Join-Path $installDir $uiExeName
    $led = Join-Path $env:WINDIR 'System32\\icacls.exe'
    if (Test-Path $led) {{
        & $led $exePath /grant '*S-1-1-0:(RX)' *> $null
        & $led $uiExePath /grant '*S-1-1-0:(RX)' *> $null
    }}

    # Remove the old Electron autostart value (it must not launch the UI at
    # login) from both hives so upgrades from the old client are clean.
    foreach ($rk in @('HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run')) {{
        Remove-ItemProperty -Path $rk -Name 'iLockClient' -ErrorAction SilentlyContinue
    }}
    New-Item -Path $runKey -Force | Out-Null
    Set-ItemProperty -Path $runKey -Name 'iLockAgent' -Value ('"' + $exePath + '"')

    $programs = [Environment]::GetFolderPath('Programs')
    try {{
        $shell = New-Object -ComObject WScript.Shell
        $lnk = $shell.CreateShortcut((Join-Path $programs 'iLock 学生端.lnk'))
        $lnk.TargetPath = $exePath
        $lnk.Arguments = '--settings'
        $lnk.WorkingDirectory = $installDir
        $lnk.IconLocation = $exePath
        $lnk.Description = 'iLock 教室学生端'
        $lnk.Save()
    }} catch {{ }}

    Start-Process -FilePath $exePath -WorkingDirectory $installDir
}} finally {{
    Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $extractDir -Recurse -Force -ErrorAction SilentlyContinue
}}
"""


def build_install_cmd(server_url: str) -> str:
    url = server_url.rstrip("/") + "/install.ps1"
    return (
        'powershell -NoProfile -ExecutionPolicy Bypass -Command '
        f'"irm {url} -UseBasicParsing | iex"'
    )


# --------------------------------------------------------------------- app
def create_app(
    data_dir: str | Path | None = None,
    downloads_dir: str | Path | None = None,
    web_dir: str | Path | None = None,
    db_path: str | Path | None = None,
) -> FastAPI:
    data_dir = Path(data_dir or os.environ.get("ILOCK_DATA_DIR") or DEFAULT_DATA_DIR)
    data_dir.mkdir(parents=True, exist_ok=True)
    downloads_dir = Path(downloads_dir or os.environ.get("ILOCK_DOWNLOADS_DIR") or DEFAULT_DOWNLOADS_DIR)
    web_dir = Path(web_dir or DEFAULT_WEB_DIR)

    db = Database(db_path or (data_dir / "ilock.db"))
    cfg = Config(db)
    rt = Runtime(db, cfg, data_dir, downloads_dir)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        _ensure_admin(app)
        await rt.start()
        try:
            yield
        finally:
            await rt.stop()
            db.close()

    app = FastAPI(title="iLock 教室一体机管理系统", version=__version__, lifespan=lifespan,
                  docs_url="/api/docs", openapi_url="/api/openapi.json")
    app.state.db = db
    app.state.cfg = cfg
    app.state.rt = rt
    app.state.web_dir = web_dir
    app.state.login_failures = defaultdict(deque)

    def _ensure_admin(app_: FastAPI) -> None:
        row = db.query_one("SELECT COUNT(*) AS c FROM admins")
        if row and row["c"] > 0:
            return
        username = os.environ.get("ILOCK_ADMIN_USER", "admin").strip() or "admin"
        env_pw = os.environ.get("ILOCK_ADMIN_PASSWORD", "")
        generated = not env_pw
        password = env_pw or "123456"
        db.execute("INSERT INTO admins(username, password_hash, created_at) VALUES (?, ?, ?)",
                   (username, hash_password(password), iso(utcnow())))
        banner = (
            "\n" + "=" * 64 + "\n"
            f"  已创建初始管理员账号：{username}\n"
            f"  初始密码：{password}\n"
            "  请登录管理面板后在「设置」中立即修改密码。\n" + "=" * 64 + "\n"
        )
        log.warning(banner)
        print(banner, flush=True)
        if generated:
            try:
                (data_dir / "initial_admin.txt").write_text(
                    f"username={username}\npassword={password}\n", encoding="utf-8"
                )
            except Exception:
                pass

    # ------------------------------------------------------------- auth deps
    def session_for_token(token: str | None, db_: Database | None = None) -> dict | None:
        if not token:
            return None
        row = db.query_one(
            "SELECT s.token_hash, s.admin_id, s.expires_at, a.username FROM sessions s "
            "JOIN admins a ON a.id = s.admin_id WHERE s.token_hash = ?",
            (hash_token(token),),
        )
        if row is None:
            return None
        expires = parse_iso(row["expires_at"])
        if expires is None or expires <= utcnow():
            db.execute("DELETE FROM sessions WHERE token_hash = ?", (row["token_hash"],))
            return None
        return {"tokenHash": row["token_hash"], "adminId": row["admin_id"], "username": row["username"]}

    async def require_admin(request: Request) -> dict:
        token = None
        auth = request.headers.get("authorization", "")
        if auth.lower().startswith("bearer "):
            token = auth[7:].strip()
        if not token:
            token = request.query_params.get("token")
        session = session_for_token(token)
        if session is None:
            raise HTTPException(status_code=401, detail="未登录或登录已过期")
        return session

    # ------------------------------------------------------------- settings
    def global_wallpaper_path() -> Path | None:
        name = str(cfg.get("global_wallpaper") or "")
        if not name:
            return None
        candidate = data_dir / name
        return candidate if candidate.is_file() else None

    def settings_public(request: Request) -> dict[str, Any]:
        base = server_base_url(request)
        wp_path = global_wallpaper_path()
        wp_rev = str(cfg.get("global_wallpaper_rev") or "")
        return {
            "timezone": cfg.get("timezone"),
            "lockNotice": cfg.get("lock_notice"),
            "schoolName": cfg.get("school_name"),
            "lockPersonalization": bool(cfg.get("lock_personalization", False)),
            "globalWallpaperName": str(cfg.get("global_wallpaper_name") or ""),
            "globalWallpaperVersion": wp_rev if wp_path else "",
            "globalWallpaperUrl": f"/api/global-wallpaper?v={wp_rev}" if wp_path else "",
            "globalWallpaperSize": wp_path.stat().st_size if wp_path else 0,
            "unlockDurationMinutes": cfg.get("unlock_duration_minutes"),
            "offlineTimeoutSeconds": cfg.get("offline_timeout_seconds"),
            "screenIntervalMs": cfg.get("screen_interval_ms"),
            "screenWidth": cfg.get("screen_width"),
            "screenQuality": cfg.get("screen_quality"),
            "webMonitorEnabled": bool(cfg.get("web_monitor_enabled", True)),
            "hasUnlockPassword": bool(cfg.get("unlock_password_hash")),
            "publicServerUrl": cfg.get("public_server_url") or "",
            "serverUrl": base,
            "lanAddresses": local_ipv4_addresses(),
            "version": __version__,
            "startedAt": iso(rt.started_at),
        }

    def server_base_url(request: Request | None) -> str:
        public = str(cfg.get("public_server_url") or "").strip()
        if public:
            return public.rstrip("/")
        if request is not None:
            return str(request.base_url).rstrip("/")
        return "http://127.0.0.1:8000"

    def server_url_candidates(request: Request) -> list[str]:
        """Addresses a student may use for this server, in preferred order.

        The address the admin used comes first; the server's other LAN IPv4
        addresses are appended so a Wi-Fi or Ethernet address change does not
        disconnect everyone. A configured public URL is used alone (the LAN
        address may not be reachable from outside or may be behind a proxy).
        """
        base = server_base_url(request).rstrip("/")
        urls = [base]
        if str(cfg.get("public_server_url") or "").strip():
            return urls
        parsed = urlparse(base)
        if parsed.scheme != "http" or not parsed.hostname:
            return urls
        try:
            port = f":{parsed.port}" if parsed.port else ""
        except ValueError:
            return urls
        for ip in local_ipv4_addresses():
            url = f"http://{ip}{port}"
            if url not in urls:
                urls.append(url)
        return urls

    def blocklist_public() -> dict[str, Any]:
        return {
            "enabled": bool(cfg.get("web_monitor_enabled", True)),
            "patterns": list(cfg.get("blocklist", []) or []),
            "updatedAt": cfg.get("blocklist_updated_at") or None,
        }

    def enrollment_public(request: Request) -> dict[str, Any]:
        base = server_base_url(request)
        zip_path = downloads_dir / CLIENT_ZIP_NAME
        return {
            "serverUrl": base,
            "serverUrls": server_url_candidates(request),
            "installPs1Url": f"{base}/install.ps1",
            "psCommand": f"irm {base}/install.ps1 -UseBasicParsing | iex",
            "cmdCommand": build_install_cmd(base),
            "lanAddresses": local_ipv4_addresses(),
            "clientZipAvailable": zip_path.is_file(),
            "clientZipName": CLIENT_ZIP_NAME,
            "clientZipSize": zip_path.stat().st_size if zip_path.is_file() else 0,
            "clientZipMtime": iso(datetime.fromtimestamp(zip_path.stat().st_mtime, tz=timezone.utc)) if zip_path.is_file() else None,
        }

    # ------------------------------------------------------------------ CORS
    @app.middleware("http")
    async def headers_middleware(request: Request, call_next):
        path = request.url.path
        response = await call_next(request)
        if path.startswith("/api/"):
            response.headers["Cache-Control"] = "no-store"
            response.headers["X-Content-Type-Options"] = "nosniff"
        if response.headers.get("content-type", "").startswith("text/html"):
            response.headers.setdefault("X-Frame-Options", "DENY")
            response.headers.setdefault("Referrer-Policy", "no-referrer")
            response.headers.setdefault(
                "Content-Security-Policy",
                "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; "
                "style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self' ws: wss:; "
                "font-src 'self' data:; frame-ancestors 'none'; base-uri 'self'",
            )
        return response

    # ------------------------------------------------------------------ misc
    @app.get("/api/health")
    async def health():
        return {
            "ok": True,
            "version": __version__,
            "serverTime": iso(rt.now()),
            "online": len(rt.connections),
            "adminConnections": len(rt.admins),
        }

    # ------------------------------------------------------------------ auth
    @app.post("/api/auth/login")
    async def login(body: LoginBody, request: Request):
        failures: deque = app.state.login_failures
        key = f"{request.client.host if request.client else '?'}|{body.username.lower()}"
        now_mono = time.monotonic()
        q = failures[key]
        while q and now_mono - q[0] > 600:
            q.popleft()
        if len(q) >= 10:
            raise HTTPException(status_code=429, detail="尝试次数过多，请 10 分钟后再试")
        row = db.query_one("SELECT * FROM admins WHERE username = ?", (body.username.strip(),))
        if row is None or not verify_password(body.password, row["password_hash"]):
            q.append(now_mono)
            raise HTTPException(status_code=401, detail="用户名或密码错误")
        q.clear()
        token = new_token(32)
        days = max(1, min(int(cfg.get("admin_session_days", 7) or 7), 30))
        expires = utcnow() + timedelta(days=days)
        db.execute("INSERT INTO sessions(token_hash, admin_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
                   (hash_token(token), row["id"], iso(utcnow()), iso(expires)))
        return {"token": token, "username": row["username"], "avatar": row["avatar"] or "", "expiresAt": iso(expires)}

    @app.post("/api/auth/logout")
    async def logout(session: dict = Depends(require_admin)):
        db.execute("DELETE FROM sessions WHERE token_hash = ?", (session["tokenHash"],))
        return {"ok": True}

    @app.get("/api/auth/me")
    async def me(session: dict = Depends(require_admin)):
        return {"username": session["username"], "avatar": row_avatar(session["adminId"])}

    def row_avatar(admin_id: int) -> str:
        row = db.query_one("SELECT avatar FROM admins WHERE id = ?", (admin_id,))
        return (row["avatar"] if row else "") or ""

    @app.put("/api/auth/profile")
    async def update_profile(body: ProfileBody, session: dict = Depends(require_admin)):
        row = db.query_one("SELECT * FROM admins WHERE id = ?", (session["adminId"],))
        if row is None:
            raise HTTPException(status_code=404, detail="管理员不存在")
        username = row["username"]
        avatar = row["avatar"] or ""
        if body.username is not None:
            username = body.username.strip()
            if not username:
                raise HTTPException(status_code=400, detail="用户名不能为空")
            if len(username) > 32:
                raise HTTPException(status_code=400, detail="用户名不能超过 32 个字符")
        if body.avatar is not None:
            avatar = body.avatar.strip()
            if avatar:
                if len(avatar) > 300_000:
                    raise HTTPException(status_code=400, detail="头像图片过大，请换一张更小的图片")
                if not re.match(r"^data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$", avatar):
                    raise HTTPException(status_code=400, detail="头像格式无效")
        try:
            db.execute("UPDATE admins SET username = ?, avatar = ? WHERE id = ?",
                       (username, avatar, row["id"]))
        except sqlite3.IntegrityError:
            raise HTTPException(status_code=409, detail="该用户名已被使用")
        if username != row["username"] or avatar != (row["avatar"] or ""):
            await rt.add_event("admin_profile", "管理员资料已更新",
                               f"管理员 {row['username']} 更新了用户中心资料。", "info", None,
                               {"actor": username}, notify=False)
        return {"ok": True, "admin": {"username": username, "avatar": avatar}}

    @app.put("/api/auth/password")
    async def change_password(body: ChangePasswordBody, session: dict = Depends(require_admin)):
        row = db.query_one("SELECT * FROM admins WHERE id = ?", (session["adminId"],))
        if row is None or not verify_password(body.oldPassword, row["password_hash"]):
            raise HTTPException(status_code=400, detail="原密码不正确")
        db.execute("UPDATE admins SET password_hash = ? WHERE id = ?", (hash_password(body.newPassword), row["id"]))
        db.execute("DELETE FROM sessions WHERE admin_id = ? AND token_hash != ?",
                   (row["id"], session["tokenHash"]))
        await rt.add_event("admin_password", "管理员密码已修改", f"管理员 {row['username']} 修改了登录密码。",
                           "info", None, {"actor": row["username"]}, notify=False)
        return {"ok": True}

    # --------------------------------------------------------------- state
    @app.get("/api/state")
    async def state(request: Request, session: dict = Depends(require_admin)):
        await rt.expire_stale_unlock_requests()
        schedules = rt.list_schedules()
        devices = [rt.device_public(r, schedules) for r in db.query("SELECT * FROM devices ORDER BY first_seen")]
        events = [rt.event_public(r) for r in db.query("SELECT * FROM events ORDER BY id DESC LIMIT 80")]
        unread = db.query_one("SELECT COUNT(*) AS c FROM events WHERE notify = 1 AND read = 0")
        messages = [dict(r) for r in db.query("SELECT * FROM messages ORDER BY id DESC LIMIT 30")]
        for m in messages:
            try:
                m["deviceIds"] = json.loads(m["device_ids"]) if m["device_ids"] else None
            except Exception:
                m["deviceIds"] = None
            m["delivered"] = int(m.get("delivered") or 0)
        return {
            "serverTime": iso(rt.now()),
            "admin": {"username": session["username"], "avatar": row_avatar(session["adminId"])},
            "devices": devices,
            "schedules": rt.schedules_public(),
            "settings": settings_public(request),
            "blocklist": blocklist_public(),
            "enrollment": enrollment_public(request),
            "events": events,
            "unlockRequests": rt.pending_unlock_requests(),
            "unreadCount": int(unread["c"]) if unread else 0,
            "messages": messages,
        }

    # -------------------------------------------------------------- devices
    @app.get("/api/devices")
    async def list_devices(session: dict = Depends(require_admin)):
        schedules = rt.list_schedules()
        return {"devices": [rt.device_public(r, schedules) for r in db.query("SELECT * FROM devices ORDER BY first_seen")]}

    @app.get("/api/devices/{device_id}")
    async def get_device(device_id: str, session: dict = Depends(require_admin)):
        device = rt.device_public_by_id(device_id)
        if device is None:
            raise HTTPException(status_code=404, detail="设备不存在")
        return {"device": device}

    @app.patch("/api/devices/{device_id}")
    async def patch_device(device_id: str, body: DevicePatchBody, session: dict = Depends(require_admin)):
        row = rt.get_device_row(device_id)
        if row is None:
            raise HTTPException(status_code=404, detail="设备不存在")
        if body.name is not None:
            name = body.name.strip()
            if not name:
                raise HTTPException(status_code=400, detail="设备名称不能为空")
            db.execute("UPDATE devices SET name = ? WHERE id = ?", (name[:40], device_id))
        if body.disabled is not None:
            db.execute("UPDATE devices SET disabled = ? WHERE id = ?", (1 if body.disabled else 0, device_id))
            conn = rt.connections.get(device_id)
            if body.disabled and conn is not None:
                try:
                    await conn.ws.send_json({"type": "blocked", "reason": "设备已被管理员禁用"})
                    await conn.ws.close(code=4003)
                except Exception:
                    pass
            await rt.add_event(
                "device_disabled" if body.disabled else "device_enabled",
                "学生机已被禁用" if body.disabled else "学生机已恢复启用",
                f"{row['name']} 已被管理员{'禁用（客户端将无法连接）' if body.disabled else '重新启用'}。",
                "warning" if body.disabled else "info", device_id,
                {"actor": session["username"], "disabled": bool(body.disabled)},
                notify=False,
            )
        await rt.push_device(device_id)
        return {"device": rt.device_public_by_id(device_id)}

    @app.delete("/api/devices/{device_id}")
    async def delete_device(device_id: str, session: dict = Depends(require_admin)):
        row = rt.get_device_row(device_id)
        if row is None:
            raise HTTPException(status_code=404, detail="设备不存在")
        conn = rt.connections.get(device_id)
        if conn is not None:
            try:
                await conn.ws.send_json({"type": "blocked", "reason": "设备记录已被管理员删除"})
                await conn.ws.close(code=4001)
            except Exception:
                pass
            rt.connections.pop(device_id, None)
        rt.forget_device(device_id)
        db.execute("DELETE FROM devices WHERE id = ?", (device_id,))
        db.execute("DELETE FROM message_deliveries WHERE device_id = ?", (device_id,))
        await rt.add_event("device_deleted", "学生机记录已删除", f"管理员删除了设备 {row['name']} 的记录。",
                           "info", None, {"actor": session["username"], "name": row["name"]}, notify=False)
        await rt.broadcast_admin({"type": "device_removed", "deviceId": device_id})
        return {"ok": True}

    @app.post("/api/devices/command")
    async def command(body: CommandBody, session: dict = Depends(require_admin)):
        if body.action not in ("lock", "unlock", "shutdown", "restart"):
            raise HTTPException(status_code=400, detail="不支持的指令")
        device_ids = None
        if body.deviceIds is not None:
            device_ids = [str(i) for i in body.deviceIds]
            if not device_ids:
                raise HTTPException(status_code=400, detail="未选择设备")
        if body.durationMinutes is not None and not (0 < body.durationMinutes <= 7 * 24 * 60):
            raise HTTPException(status_code=400, detail="解锁时长不合法")
        results = await rt.command(body.action, device_ids, body.durationMinutes, session["username"])
        return {"results": results}

    @app.post("/api/devices/clear-overrides")
    async def clear_overrides(session: dict = Depends(require_admin)):
        count = await rt.clear_overrides()
        if count:
            await rt.add_event("clear_overrides", "已恢复全部设备的锁屏计划",
                               f"管理员清除了 {count} 台设备的手动锁定/解锁状态。", "info", None,
                               {"actor": session["username"], "count": count}, notify=False)
        return {"cleared": count}

    # ------------------------------------------------------------ schedules
    def validate_schedule(body: ScheduleBody) -> tuple[str, str, str]:
        name = body.name.strip()
        if not name:
            raise HTTPException(status_code=400, detail="计划名称不能为空")
        days = schedule_engine.days_to_string(schedule_engine.parse_days(body.days))
        if not days:
            raise HTTPException(status_code=400, detail="请至少选择一天")
        if not schedule_engine.validate_window(body.startTime, body.endTime):
            raise HTTPException(status_code=400, detail="时间格式应为 HH:MM，且开始与结束时间不能相同")
        return name, days, days

    @app.get("/api/schedules")
    async def list_schedules(session: dict = Depends(require_admin)):
        return {"schedules": rt.schedules_public(), "serverTime": iso(rt.now())}

    @app.post("/api/schedules")
    async def create_schedule(body: ScheduleBody, session: dict = Depends(require_admin)):
        name, days, _ = validate_schedule(body)
        device_ids = [str(i) for i in body.deviceIds] if body.deviceIds else []
        now_iso = iso(rt.now())
        cur = db.execute(
            "INSERT INTO schedules(name, days, start_time, end_time, enabled, device_ids, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (name, days, body.startTime, body.endTime, 1 if body.enabled else 0,
             json.dumps(device_ids) if device_ids else None, now_iso, now_iso),
        )
        await rt.push_config()
        for d in db.query("SELECT id FROM devices"):
            await rt.evaluate_device(d["id"], force_payload_push=True)
            await rt.push_device(d["id"])
        await rt.add_event("schedule_created", "已创建锁屏计划", f"计划「{name}」已创建。", "info", None,
                           {"actor": session["username"], "scheduleId": cur.lastrowid}, notify=False)
        return {"schedule": next((s for s in rt.schedules_public() if s["id"] == cur.lastrowid), None)}

    @app.put("/api/schedules/{schedule_id}")
    async def update_schedule(schedule_id: int, body: ScheduleBody, session: dict = Depends(require_admin)):
        row = db.query_one("SELECT * FROM schedules WHERE id = ?", (schedule_id,))
        if row is None:
            raise HTTPException(status_code=404, detail="计划不存在")
        name, days, _ = validate_schedule(body)
        device_ids = [str(i) for i in body.deviceIds] if body.deviceIds else []
        db.execute(
            "UPDATE schedules SET name = ?, days = ?, start_time = ?, end_time = ?, enabled = ?, "
            "device_ids = ?, updated_at = ? WHERE id = ?",
            (name, days, body.startTime, body.endTime, 1 if body.enabled else 0,
             json.dumps(device_ids) if device_ids else None, iso(rt.now()), schedule_id),
        )
        await rt.push_config()
        for d in db.query("SELECT id FROM devices"):
            await rt.evaluate_device(d["id"], force_payload_push=True)
            await rt.push_device(d["id"])
        await rt.add_event("schedule_updated", "已修改锁屏计划", f"计划「{name}」已更新。", "info", None,
                           {"actor": session["username"], "scheduleId": schedule_id}, notify=False)
        return {"schedule": next((s for s in rt.schedules_public() if s["id"] == schedule_id), None)}

    @app.delete("/api/schedules/{schedule_id}")
    async def delete_schedule(schedule_id: int, session: dict = Depends(require_admin)):
        row = db.query_one("SELECT * FROM schedules WHERE id = ?", (schedule_id,))
        if row is None:
            raise HTTPException(status_code=404, detail="计划不存在")
        db.execute("DELETE FROM schedules WHERE id = ?", (schedule_id,))
        await rt.push_config()
        for d in db.query("SELECT id FROM devices"):
            await rt.evaluate_device(d["id"], force_payload_push=True)
            await rt.push_device(d["id"])
        await rt.add_event("schedule_deleted", "已删除锁屏计划", f"计划「{row['name']}」已删除。", "info", None,
                           {"actor": session["username"], "scheduleId": schedule_id}, notify=False)
        return {"ok": True}

    # --------------------------------------------------------------- events
    @app.get("/api/events")
    async def get_events(
        limit: int = Query(default=80, ge=1, le=200),
        before_id: int | None = Query(default=None),
        types: str | None = Query(default=None),
        severity: str | None = Query(default=None),
        unread: bool = Query(default=False),
        session: dict = Depends(require_admin),
    ):
        clauses = []
        params: list[Any] = []
        if before_id:
            clauses.append("id < ?")
            params.append(before_id)
        if types:
            want = [t.strip() for t in types.split(",") if t.strip()]
            if want:
                clauses.append("type IN ({})".format(",".join("?" for _ in want)))
                params.extend(want)
        if severity in ("info", "warning", "danger"):
            clauses.append("severity = ?")
            params.append(severity)
        if unread:
            clauses.append("notify = 1 AND read = 0")
        where = ("WHERE " + " AND ".join(clauses)) if clauses else ""
        rows = db.query(f"SELECT * FROM events {where} ORDER BY id DESC LIMIT ?", (*params, limit))
        unread_count = db.query_one("SELECT COUNT(*) AS c FROM events WHERE notify = 1 AND read = 0")
        return {
            "events": [rt.event_public(r) for r in rows],
            "unreadCount": int(unread_count["c"]) if unread_count else 0,
            "hasMore": len(rows) == limit,
        }

    @app.post("/api/events/read")
    async def read_events(request: Request, session: dict = Depends(require_admin)):
        try:
            payload = await request.json()
        except Exception:
            payload = {}
        if not isinstance(payload, dict):
            payload = {}
        if payload.get("all"):
            db.execute("UPDATE events SET read = 1 WHERE notify = 1 AND read = 0")
            await rt.broadcast_admin({"type": "events_read", "all": True, "unreadCount": 0})
        else:
            ids = payload.get("ids") or []
            ids = [int(i) for i in ids if str(i).isdigit()]
            if ids:
                db.execute(
                    "UPDATE events SET read = 1 WHERE id IN ({})".format(",".join("?" for _ in ids)), ids
                )
            unread = db.query_one("SELECT COUNT(*) AS c FROM events WHERE notify = 1 AND read = 0")
            await rt.broadcast_admin({"type": "events_read", "ids": ids,
                                      "unreadCount": int(unread["c"]) if unread else 0})
        return {"ok": True}

    # -------------------------------------------------------- unlock requests
    @app.get("/api/unlock-requests")
    async def get_unlock_requests(session: dict = Depends(require_admin)):
        await rt.expire_stale_unlock_requests()
        return {"requests": rt.pending_unlock_requests()}

    @app.post("/api/unlock-requests/{event_id}")
    async def decide_unlock_request(event_id: int, body: UnlockRequestDecisionBody,
                                    session: dict = Depends(require_admin)):
        if body.action not in ("allow", "deny"):
            raise HTTPException(status_code=400, detail="不支持的审批操作")
        event, error = await rt.resolve_unlock_request(event_id, body.action, session["username"])
        if error == "not_found":
            raise HTTPException(status_code=404, detail="解锁申请不存在")
        if error == "already_handled":
            raise HTTPException(status_code=409, detail="该申请已处理")
        if error == "device_missing":
            raise HTTPException(status_code=409, detail="设备记录不存在")
        if error == "expired":
            raise HTTPException(status_code=409, detail="该申请已过期")
        if error == "busy":
            raise HTTPException(status_code=409, detail="该申请正在处理中")
        unread = db.query_one("SELECT COUNT(*) AS c FROM events WHERE notify = 1 AND read = 0")
        return {
            "ok": True,
            "request": event,
            "unreadCount": int(unread["c"]) if unread else 0,
        }

    # ------------------------------------------------------------- messages
    @app.post("/api/messages")
    async def send_message(body: MessageBody, session: dict = Depends(require_admin)):
        title = body.title.strip()
        if not title:
            raise HTTPException(status_code=400, detail="消息标题不能为空")
        level = body.level if body.level in ("info", "important", "urgent") else "info"
        device_ids = [str(i) for i in body.deviceIds] if body.deviceIds else None
        msg = await rt.send_message(title, body.body.strip(), level, device_ids, session["username"])
        return msg

    @app.get("/api/messages")
    async def list_messages(limit: int = Query(default=30, ge=1, le=100), session: dict = Depends(require_admin)):
        rows = db.query("SELECT * FROM messages ORDER BY id DESC LIMIT ?", (limit,))
        out = []
        for r in rows:
            d = dict(r)
            try:
                d["deviceIds"] = json.loads(d["device_ids"]) if d["device_ids"] else None
            except Exception:
                d["deviceIds"] = None
            out.append(d)
        return {"messages": out}

    # ------------------------------------------------------------ blocklist
    @app.get("/api/blocklist")
    async def get_blocklist(session: dict = Depends(require_admin)):
        return blocklist_public()

    @app.put("/api/blocklist")
    async def put_blocklist(body: BlocklistBody, session: dict = Depends(require_admin)):
        if len(body.patterns) > 500:
            raise HTTPException(status_code=400, detail="规则数量过多（最多 500 条）")
        before = set(cfg.get("blocklist", []) or [])
        async with rt_lock(app):
            result = await rt.set_blocklist(body.enabled, body.patterns)
        await rt.add_event(
            "blocklist_updated",
            "网站警报规则已更新",
            f"网站访问监测已{'启用' if body.enabled else '停用'}，共 {len(result['patterns'])} 条规则。",
            "info", None,
            {"actor": session["username"], "count": len(result["patterns"]), "enabled": body.enabled,
             "added": sorted(set(result["patterns"]) - before)[:30],
             "removed": sorted(before - set(result["patterns"]))[:30]},
            notify=False,
        )
        return result

    # -------------------------------------------------------------- settings
    @app.put("/api/settings")
    async def put_settings(body: SettingsBody, request: Request, session: dict = Depends(require_admin)):
        # Validate every supplied field before writing anything. The admin UI
        # posts the whole form at once, so a validation error on a later field
        # must not leave earlier fields half-saved (and un-pushed to clients).
        updates: dict[str, Any] = {}
        changed: list[str] = []
        screen_changed = False
        if body.timezone is not None and body.timezone != cfg.get("timezone"):
            try:
                ZoneInfo(body.timezone)
            except ZoneInfoNotFoundError:
                raise HTTPException(status_code=400, detail="时区无效")
            updates["timezone"] = body.timezone
            changed.append("timezone")
        if body.lockNotice is not None and body.lockNotice.strip() != cfg.get("lock_notice"):
            updates["lock_notice"] = body.lockNotice.strip()[:200]
            changed.append("lockNotice")
        if body.schoolName is not None and body.schoolName.strip() != cfg.get("school_name"):
            updates["school_name"] = body.schoolName.strip()[:60]
            changed.append("schoolName")
        if body.lockPersonalization is not None and bool(body.lockPersonalization) != bool(cfg.get("lock_personalization", False)):
            updates["lock_personalization"] = bool(body.lockPersonalization)
            changed.append("lockPersonalization")
        if body.unlockDurationMinutes is not None and body.unlockDurationMinutes != cfg.get("unlock_duration_minutes"):
            if not 1 <= body.unlockDurationMinutes <= 1440:
                raise HTTPException(status_code=400, detail="解锁时长需在 1~1440 分钟之间")
            updates["unlock_duration_minutes"] = body.unlockDurationMinutes
            changed.append("unlockDurationMinutes")
        if body.offlineTimeoutSeconds is not None and body.offlineTimeoutSeconds != cfg.get("offline_timeout_seconds"):
            if not 20 <= body.offlineTimeoutSeconds <= 300:
                raise HTTPException(status_code=400, detail="离线判定时间需在 20~300 秒之间")
            updates["offline_timeout_seconds"] = body.offlineTimeoutSeconds
            changed.append("offlineTimeoutSeconds")
        if body.screenIntervalMs is not None and body.screenIntervalMs != cfg.get("screen_interval_ms"):
            if not 300 <= body.screenIntervalMs <= 10000:
                raise HTTPException(status_code=400, detail="画面刷新间隔需在 300~10000 毫秒之间")
            updates["screen_interval_ms"] = body.screenIntervalMs
            changed.append("screenIntervalMs")
            screen_changed = True
        if body.screenWidth is not None and body.screenWidth != cfg.get("screen_width"):
            if not 160 <= body.screenWidth <= 640:
                raise HTTPException(status_code=400, detail="缩略图宽度需在 160~640 之间")
            updates["screen_width"] = body.screenWidth
            changed.append("screenWidth")
            screen_changed = True
        if body.screenQuality is not None and body.screenQuality != cfg.get("screen_quality"):
            if not 20 <= body.screenQuality <= 50:
                raise HTTPException(status_code=400, detail="画面质量需在 20~50 之间")
            updates["screen_quality"] = body.screenQuality
            changed.append("screenQuality")
            screen_changed = True
        if body.publicServerUrl is not None and body.publicServerUrl.strip() != (cfg.get("public_server_url") or ""):
            url = body.publicServerUrl.strip().rstrip("/")
            if url:
                parsed = urlparse(url)
                if parsed.scheme not in ("http", "https") or not parsed.netloc:
                    raise HTTPException(status_code=400, detail="服务器对外地址应为 http(s)://主机:端口 形式")
            updates["public_server_url"] = url
            changed.append("publicServerUrl")
        for key, value in updates.items():
            cfg.set(key, value)
        if changed:
            await rt.push_config()
            if screen_changed:
                await rt.restart_screen_streams()
            await rt.add_event("settings_updated", "系统设置已更新", "更新项：" + "、".join(changed),
                               "info", None, {"actor": session["username"], "changed": changed}, notify=False)
        return {"settings": settings_public(request), "changed": changed}

    # ------------------------------------------------- global wallpaper
    @app.get("/api/global-wallpaper")
    async def get_global_wallpaper():
        wp_path = global_wallpaper_path()
        if wp_path is None:
            raise HTTPException(status_code=404, detail="服务器尚未设置全局壁纸")
        media_type = mimetypes.guess_type(wp_path.name)[0] or "application/octet-stream"
        return FileResponse(wp_path, media_type=media_type, headers={"Cache-Control": "no-store"})

    @app.put("/api/global-wallpaper")
    async def put_global_wallpaper(body: GlobalWallpaperBody, request: Request, session: dict = Depends(require_admin)):
        match = GLOBAL_WALLPAPER_DATA_URL.match(body.dataUrl.strip())
        if not match:
            raise HTTPException(status_code=400, detail="仅支持 PNG / JPEG / WebP / GIF 图片的 data URL")
        mime_ext = match.group(1).lower()
        ext = "jpg" if mime_ext in ("jpeg", "jpg") else mime_ext
        try:
            raw = base64.b64decode(match.group(2).replace("\r", "").replace("\n", ""), validate=True)
        except (binascii.Error, ValueError):
            raise HTTPException(status_code=400, detail="图片数据无效")
        if not raw:
            raise HTTPException(status_code=400, detail="图片数据为空")
        if len(raw) > GLOBAL_WALLPAPER_MAX_BYTES:
            raise HTTPException(status_code=400, detail="全局壁纸不能超过 8 MB")
        magics = GLOBAL_WALLPAPER_MAGIC.get(ext, ())
        if not any(raw.startswith(prefix) for prefix in magics):
            raise HTTPException(status_code=400, detail="图片内容与声明的格式不一致")
        if ext == "webp" and len(raw) >= 12 and raw[8:12] != b"WEBP":
            raise HTTPException(status_code=400, detail="WebP 文件无效")
        stored = f"global-wallpaper.{ext}"
        dest = data_dir / stored
        temp = data_dir / (stored + ".tmp")
        temp.write_bytes(raw)
        os.replace(temp, dest)
        for existing in data_dir.glob("global-wallpaper.*"):
            if existing != dest and existing.suffix != ".tmp":
                try:
                    existing.unlink()
                except OSError:
                    pass
        rev = hashlib.sha256(raw).hexdigest()[:16]
        display_name = (body.name or "").strip()[:120] or f"全局壁纸.{ext}"
        cfg.set("global_wallpaper", stored)
        cfg.set("global_wallpaper_rev", rev)
        cfg.set("global_wallpaper_name", display_name)
        await rt.push_config()
        await rt.add_event(
            "global_wallpaper_updated", "全局壁纸已更新",
            f"管理员 {session['username']} 设置了全局锁屏壁纸（{len(raw) // 1024} KB）。",
            "info", None,
            {"actor": session["username"], "version": rev, "name": display_name, "size": len(raw)},
            notify=False,
        )
        return {"settings": settings_public(request), "version": rev}

    @app.delete("/api/global-wallpaper")
    async def delete_global_wallpaper(request: Request, session: dict = Depends(require_admin)):
        for existing in data_dir.glob("global-wallpaper.*"):
            try:
                existing.unlink()
            except OSError:
                pass
        cfg.set("global_wallpaper", "")
        cfg.set("global_wallpaper_rev", "")
        cfg.set("global_wallpaper_name", "")
        await rt.push_config()
        await rt.add_event(
            "global_wallpaper_cleared", "全局壁纸已移除",
            f"管理员 {session['username']} 移除了全局锁屏壁纸，学生端恢复各自的壁纸设置。",
            "info", None, {"actor": session["username"]}, notify=False,
        )
        return {"settings": settings_public(request)}

    @app.put("/api/unlock-password")
    async def put_unlock_password(body: UnlockPasswordBody, session: dict = Depends(require_admin)):
        password = body.password
        if password:
            if not re.fullmatch(r"[0-9]{4,64}", password):
                raise HTTPException(status_code=400, detail="解锁密码只能为 4~64 位纯数字")
            cfg.set("unlock_password_hash", hash_password(password))
            body_text = "管理员已设置学生解锁密码（纯数字）。"
        else:
            cfg.set("unlock_password_hash", "")
            body_text = "管理员已关闭学生密码解锁功能。"
        await rt.push_config()
        await rt.add_event("unlock_password_changed", "学生解锁密码已更新", body_text, "info", None,
                           {"actor": session["username"], "enabled": bool(password)}, notify=False)
        return {"ok": True, "hasUnlockPassword": bool(password)}

    # ------------------------------------------------------ install info
    @app.get("/api/enrollment")
    async def get_enrollment(request: Request, session: dict = Depends(require_admin)):
        return enrollment_public(request)

    # ------------------------------------------------------- install scripts
    @app.get("/install.ps1")
    async def install_ps1(request: Request):
        base = server_base_url(request)
        script = build_install_script(base, __version__, server_url_candidates(request))
        return PlainTextResponse(script, media_type="text/plain; charset=utf-8",
                                 headers={"Cache-Control": "no-store"})

    @app.get("/install.cmd")
    async def install_cmd(request: Request):
        cmd = build_install_cmd(server_base_url(request))
        content = "@echo off\r\n" + cmd + "\r\n"
        return PlainTextResponse(content, media_type="text/plain; charset=utf-8",
                                 headers={"Cache-Control": "no-store"})

    @app.get("/download/client")
    async def download_client():
        zip_path = downloads_dir / CLIENT_ZIP_NAME
        if not zip_path.is_file():
            raise HTTPException(status_code=404, detail="服务器尚未提供学生端安装包")
        return FileResponse(zip_path, media_type="application/zip", filename=CLIENT_ZIP_NAME,
                            headers={"Cache-Control": "no-store"})

    # ------------------------------------------------------- client websocket
    @app.websocket("/ws/client")
    async def ws_client(ws: WebSocket):
        await ws.accept()
        conn = None
        try:
            try:
                first = await asyncio.wait_for(ws.receive_json(), timeout=20)
            except Exception:
                await ws.close(code=4002)
                return
            if not isinstance(first, dict) or first.get("type") != "hello":
                await ws.send_json({"type": "error", "code": "bad_request", "message": "expected hello"})
                await ws.close(code=4002)
                return
            result = await rt.register_device(ws, first)
            if isinstance(result, str):
                messages = {
                    "disabled": "该设备已被管理员禁用",
                }
                await ws.send_json({"type": "error", "code": result, "message": messages.get(result, result)})
                await ws.close(code=4003)
                return
            conn = result
            while True:
                msg = await ws.receive_json()
                if not isinstance(msg, dict):
                    continue
                conn.last_seen = time.monotonic()
                try:
                    await rt.handle_device_message(conn, msg)
                except Exception:
                    log.exception("failed handling device message %s", msg.get("type"))
        except WebSocketDisconnect:
            pass
        except Exception:
            log.exception("device websocket error")
        finally:
            if conn is not None:
                try:
                    await rt.device_disconnected(conn)
                except Exception:
                    log.exception("device_disconnected failed")
            try:
                await ws.close()
            except Exception:
                pass

    # -------------------------------------------------------- admin websocket
    @app.websocket("/ws/admin")
    async def ws_admin(ws: WebSocket):
        token = ws.query_params.get("token")
        session = session_for_token(token)
        if session is None:
            await ws.close(code=4001)
            return
        await ws.accept()
        admin = AdminConn(ws=ws, admin_id=session["adminId"], username=session["username"])
        # Settle stale requests before the new connection gets its snapshot.
        await rt.expire_stale_unlock_requests()
        rt.admins.add(admin)
        try:
            schedules = rt.list_schedules()
            devices = [rt.device_public(r, schedules) for r in db.query("SELECT * FROM devices ORDER BY first_seen")]
            max_event = db.query_one("SELECT COALESCE(MAX(id), 0) AS m FROM events")
            await ws.send_json({
                "type": "ready",
                "serverTime": iso(rt.now()),
                "devices": devices,
                "unlockRequests": rt.pending_unlock_requests(),
                "eventMaxId": int(max_event["m"]) if max_event else 0,
            })
            while True:
                msg = await ws.receive_json()
                if not isinstance(msg, dict):
                    continue
                t = msg.get("type")
                if t == "ping":
                    await ws.send_json({"type": "pong", "serverTime": iso(rt.now())})
                elif t == "screen:subscribe":
                    ids = msg.get("deviceIds")
                    if isinstance(ids, list):
                        await rt.subscribe_screens(admin, [str(i) for i in ids][:1024])
                elif t == "screen:unsubscribe":
                    ids = msg.get("deviceIds")
                    if isinstance(ids, list):
                        await rt.unsubscribe_screens(admin, [str(i) for i in ids][:1024])
        except WebSocketDisconnect:
            pass
        except Exception:
            log.exception("admin websocket error")
        finally:
            await rt.drop_admin(admin)
            try:
                await ws.close()
            except Exception:
                pass

    # -------------------------------------------------------------- static UI
    if web_dir.is_dir():
        app.mount("/", StaticFiles(directory=str(web_dir), html=True), name="web")

    return app


class rt_lock:
    """Serialises blocklist updates (which need cfg writes + pushes)."""

    def __init__(self, app: FastAPI):
        self.app = app

    async def __aenter__(self):
        lock = getattr(self.app.state, "blocklist_lock", None)
        if lock is None:
            lock = asyncio.Lock()
            self.app.state.blocklist_lock = lock
        await lock.acquire()
        return self

    async def __aexit__(self, exc_type, exc, tb):
        self.app.state.blocklist_lock.release()
