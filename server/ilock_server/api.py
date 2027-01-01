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
from .discovery import DISCOVERY_PORT, DiscoveryResponder
from .lock_state import compute_lock
from .ota import OtaError, OtaManager, validate_manifest_url, validate_public_key
from .runtime import AdminConn, HIDDEN_EVENT_TYPES, Runtime
from .security import hash_password, hash_token, new_token, verify_password, verify_super_admin
from .timeutil import get_zone, iso, iso_opt, parse_iso, utcnow

log = logging.getLogger("ilock.api")

SERVER_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DATA_DIR = SERVER_ROOT / "data"
DEFAULT_WEB_DIR = SERVER_ROOT / "web"
DEFAULT_DOWNLOADS_DIR = SERVER_ROOT / "static" / "downloads"
CLIENT_ZIP_NAME = "iLockClient-win32-x64.zip"
CLIENT_SETUP_NAME = "iLockSetup.exe"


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
    lockPersonalization: bool | None = None
    unlockDurationMinutes: int | None = None
    offlineTimeoutSeconds: int | None = None
    offlineAlertGraceSeconds: int | None = None
    screenIntervalMs: int | None = None
    screenWidth: int | None = None
    screenQuality: int | None = None
    publicServerUrl: str | None = Field(default=None, max_length=200)


class GlobalWallpaperBody(BaseModel):
    dataUrl: str = Field(max_length=16_000_000)
    name: str | None = Field(default=None, max_length=120)


class ClientActionBody(BaseModel):
    deviceId: str = Field(min_length=1, max_length=80)
    deviceSecret: str = Field(min_length=1, max_length=512)
    password: str = Field(default="", max_length=64)
    action: str = Field(min_length=1, max_length=32)


class ClientUninstallBody(BaseModel):
    deviceId: str = Field(min_length=1, max_length=80)
    deviceSecret: str = Field(min_length=1, max_length=512)
    token: str = Field(min_length=16, max_length=256)


class ClientUpdateAuthorizeBody(BaseModel):
    deviceId: str = Field(min_length=1, max_length=80)
    deviceSecret: str = Field(min_length=1, max_length=512)
    token: str = Field(min_length=16, max_length=256)
    version: str = Field(min_length=1, max_length=24)


class OtaConfigBody(BaseModel):
    enabled: bool | None = None
    manifestUrl: str | None = Field(default=None, max_length=500)
    fallbackManifestUrl: str | None = Field(default=None, max_length=500)
    channel: str | None = Field(default=None, max_length=40)
    intervalMinutes: int | None = None
    autoApply: bool | None = None
    publicKey: str | None = Field(default=None, max_length=4000)


class OtaDownloadBody(BaseModel):
    target: str = Field(min_length=1, max_length=16)


ADMIN_CONFIG_FORMAT = "ilock-admin-config"
ADMIN_CONFIG_VERSION = 2
ADMIN_CONFIG_SUPPORTED_VERSIONS = (1, 2)
PASSWORD_HASH_RE = re.compile(r"^pbkdf2_sha256\$[0-9]+\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$")
DEVICE_SECRET_HASH_RE = re.compile(r"^[0-9a-f]{64}$")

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
def _lan_ipv4(value: str) -> str | None:
    try:
        addr = ipaddress.ip_address(value)
    except ValueError:
        return None
    if (addr.version != 4 or addr.is_loopback or addr.is_link_local
            or addr.is_unspecified or addr.is_multicast):
        return None
    return str(addr)


def local_ipv4_addresses() -> list[str]:
    route_ip: str | None = None
    others: set[str] = set()
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            # The default-route interface is the one most likely to share a
            # network with the classroom PCs, so it is advertised first.
            s.connect(("10.255.255.255", 1))
            route_ip = _lan_ipv4(s.getsockname()[0])
        finally:
            s.close()
    except Exception:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = _lan_ipv4(info[4][0])
            if ip and ip != route_ip:
                others.add(ip)
    except Exception:
        pass
    out = [route_ip] if route_ip else []
    out.extend(sorted(others))
    return out


def primary_lan_ipv4() -> str | None:
    ips = local_ipv4_addresses()
    return ips[0] if ips else None


def _is_loopback_host(host: str) -> bool:
    host = (host or "").strip().strip("[]").lower()
    if not host:
        return False
    if host == "localhost" or host.endswith(".localhost"):
        return True
    try:
        return ipaddress.ip_address(host.split("%", 1)[0]).is_loopback
    except ValueError:
        return False


def mask_password(value: str) -> str:
    return "•" * 8 if value else ""


def _ps_quote(value: str) -> str:
    return "'" + str(value).replace("'", "''") + "'"


UNINSTALL_SCRIPT_FILE = Path(__file__).with_name("uninstall.ps1")


def build_uninstall_script() -> str:
    # The file itself keeps a UTF-8 BOM so Windows PowerShell 5.1 reads the
    # Chinese UI strings correctly when Inno's uninstaller runs it directly.
    # The legacy installer embeds the text in a here-string and writes its own
    # BOM, so strip the file's BOM here.
    return UNINSTALL_SCRIPT_FILE.read_text(encoding="utf-8-sig")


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
    safe_version = _ps_quote(str(client_version))
    script = f"""# iLock 学生端静默安装脚本 (client {client_version})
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
# iLockLauncher.exe is the resident autostart entry; the versioned payload
# holds the real agent and the on-demand Electron UI.
$exeName = 'iLockLauncher.exe'
$agentName = 'iLockAgent.exe'
$uiExeName = 'iLockClient.exe'
$clientVersion = {safe_version}
# Written next to the app below. It asks for the current lock-screen password
# before removing anything and reports the uninstall to the server.
$uninstallScript = @'
__ILOCK_UNINSTALL_SCRIPT__
'@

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
$oldService = Join-Path $installDir 'iLockService.exe'
if ($isAdmin -and (Test-Path -LiteralPath $oldService)) {{
    & $oldService --uninstall *> $null
    Start-Sleep -Milliseconds 500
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
    if (-not (Test-Path (Join-Path $extractDir $agentName))) {{ throw '安装包内容不完整（缺少 $agentName）' }}
    if (-not (Test-Path (Join-Path $extractDir $uiExeName))) {{ throw '安装包内容不完整（缺少 $uiExeName）' }}
    $releaseMeta = Get-Content -LiteralPath (Join-Path $extractDir 'release.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ([string]$releaseMeta.version -ne $clientVersion) {{ throw '安装包版本与服务器不一致' }}

    New-Item -ItemType Directory -Force -Path $installDir | Out-Null
    $previousVersion = ''
    $existingActive = Join-Path $installDir 'active.json'
    if (Test-Path -LiteralPath $existingActive) {{
        try {{
            $oldActive = Get-Content -LiteralPath $existingActive -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($oldActive.version -and ([string]$oldActive.version) -ne $clientVersion) {{ $previousVersion = [string]$oldActive.version }}
        }} catch {{ }}
    }}
    $keep = @('bootstrap.json', 'versions', 'active.json', 'updater.log', 'iLockLauncher.exe', 'iLockUpdater.exe', 'iLockUpdater.ps1', 'iLockService.exe')
    $existing = Get-ChildItem -LiteralPath $installDir -Force -ErrorAction SilentlyContinue | Where-Object {{ $keep -notcontains $_.Name }}
    if ($existing) {{ $existing | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue }}
    $versionsDir = Join-Path $installDir 'versions'
    $versionDir = Join-Path $versionsDir $clientVersion
    New-Item -ItemType Directory -Force -Path $versionsDir | Out-Null
    if (Test-Path -LiteralPath $versionDir) {{ Remove-Item -LiteralPath $versionDir -Recurse -Force }}
    Copy-Item -Path (Join-Path $extractDir '*') -Destination $versionDir -Recurse -Force
    foreach ($stable in @('iLockLauncher.exe', 'iLockUpdater.exe', 'iLockUpdater.ps1', 'iLockService.exe')) {{
        Copy-Item -LiteralPath (Join-Path $extractDir $stable) -Destination (Join-Path $installDir $stable) -Force
    }}
    $active = @{{ version = $clientVersion; previous = $previousVersion; verified = $true }} | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText($existingActive, $active, (New-Object System.Text.UTF8Encoding($false)))

    $bootstrap = @{{ serverUrl = $server; serverUrls = $servers }} | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText((Join-Path $installDir 'bootstrap.json'), $bootstrap, (New-Object System.Text.UTF8Encoding($false)))

    $exePath = Join-Path $installDir $exeName
    $agentPath = Join-Path $versionDir $agentName
    $uiExePath = Join-Path $versionDir $uiExeName
    $servicePath = Join-Path $installDir 'iLockService.exe'
    $uninstallFile = Join-Path $installDir 'uninstall.ps1'
    [System.IO.File]::WriteAllText($uninstallFile, $uninstallScript, (New-Object System.Text.UTF8Encoding($true)))
    $led = Join-Path $env:WINDIR 'System32\\icacls.exe'
    if (Test-Path $led) {{
        & $led $exePath /grant '*S-1-1-0:(RX)' *> $null
        & $led $agentPath /grant '*S-1-1-0:(RX)' *> $null
        & $led $uiExePath /grant '*S-1-1-0:(RX)' *> $null
    }}
    if ($isAdmin -and (Test-Path -LiteralPath $servicePath)) {{
        & $servicePath --install *> $null
    }}

    # Remove old iLock autostart values from both hives so upgrades (including
    # per-user -> machine installs) cannot leave a stale launch entry behind.
    foreach ($rk in @('HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run')) {{
        Remove-ItemProperty -Path $rk -Name 'iLockClient' -ErrorAction SilentlyContinue
        Remove-ItemProperty -Path $rk -Name 'iLockAgent' -ErrorAction SilentlyContinue
    }}
    New-Item -Path $runKey -Force | Out-Null
    Set-ItemProperty -Path $runKey -Name 'iLockAgent' -Value ('"' + $exePath + '"')

    # Start-menu and desktop shortcuts. A machine install writes the shared
    # (Public / All Users) copies so every account on the computer sees them.
    if ($isAdmin) {{
        $shortcutDirs = @([Environment]::GetFolderPath('CommonPrograms'), [Environment]::GetFolderPath('CommonDesktopDirectory'))
    }} else {{
        $shortcutDirs = @([Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('DesktopDirectory'))
    }}
    $oldShortcutDirs = @(
        [Environment]::GetFolderPath('Programs'),
        [Environment]::GetFolderPath('DesktopDirectory'),
        [Environment]::GetFolderPath('CommonPrograms'),
        [Environment]::GetFolderPath('CommonDesktopDirectory')
    ) | Where-Object {{ $_ }} | Select-Object -Unique
    foreach ($dir in $oldShortcutDirs) {{
        $oldLink = Join-Path $dir 'iLock 学生端.lnk'
        if (Test-Path -LiteralPath $oldLink) {{ Remove-Item -LiteralPath $oldLink -Force -ErrorAction SilentlyContinue }}
    }}
    try {{
        $shell = New-Object -ComObject WScript.Shell
        foreach ($dir in $shortcutDirs) {{
            if (-not $dir) {{ continue }}
            $lnk = $shell.CreateShortcut((Join-Path $dir 'iLock 学生端.lnk'))
            $lnk.TargetPath = $exePath
            $lnk.Arguments = '--settings'
            $lnk.WorkingDirectory = $installDir
            $lnk.IconLocation = $uiExePath + ',0'
            $lnk.Description = 'iLock 教室学生端'
            $lnk.Save()
        }}
    }} catch {{ }}

    # Programs and Features / Control Panel uninstall entry. Removing the stale
    # registration from the other hive also cleans old per-user installs.
    if ($isAdmin) {{
        $uninstallKey = 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\iLockClient'
        $staleUninstallKey = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\iLockClient'
    }} else {{
        $uninstallKey = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\iLockClient'
        $staleUninstallKey = 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\iLockClient'
    }}
    try {{
        if (Test-Path $staleUninstallKey) {{ Remove-Item -Path $staleUninstallKey -Recurse -Force -ErrorAction SilentlyContinue }}
    }} catch {{ }}
    New-Item -Path $uninstallKey -Force | Out-Null
    $installedBytes = (Get-ChildItem -LiteralPath $installDir -Recurse -Force -File -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum
    $estimatedKb = 0
    if ($installedBytes) {{ $estimatedKb = [int][Math]::Ceiling($installedBytes / 1KB) }}
    Set-ItemProperty -Path $uninstallKey -Name 'DisplayName' -Value 'iLock 学生端'
    Set-ItemProperty -Path $uninstallKey -Name 'DisplayVersion' -Value $clientVersion
    Set-ItemProperty -Path $uninstallKey -Name 'Publisher' -Value 'iLock'
    Set-ItemProperty -Path $uninstallKey -Name 'InstallLocation' -Value $installDir
    Set-ItemProperty -Path $uninstallKey -Name 'DisplayIcon' -Value ($uiExePath + ',0')
    $winPs = Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'
    if (-not (Test-Path -LiteralPath $winPs)) {{ $winPs = 'powershell.exe' }}
    Set-ItemProperty -Path $uninstallKey -Name 'UninstallString' -Value ('"' + $winPs + '" -NoProfile -ExecutionPolicy Bypass -File "' + $uninstallFile + '"')
    Set-ItemProperty -Path $uninstallKey -Name 'InstallDate' -Value (Get-Date -Format 'yyyyMMdd')
    New-ItemProperty -Path $uninstallKey -Name 'NoModify' -Value 1 -PropertyType DWord -Force | Out-Null
    New-ItemProperty -Path $uninstallKey -Name 'NoRepair' -Value 1 -PropertyType DWord -Force | Out-Null
    New-ItemProperty -Path $uninstallKey -Name 'EstimatedSize' -Value $estimatedKb -PropertyType DWord -Force | Out-Null

    Start-Process -FilePath $exePath -WorkingDirectory $installDir
}} finally {{
    Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $extractDir -Recurse -Force -ErrorAction SilentlyContinue
}}
"""
    return script.replace("__ILOCK_UNINSTALL_SCRIPT__", build_uninstall_script().rstrip("\n"))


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
    http_port: int | None = None,
    discovery_port: int | None = None,
    install_dir: str | Path | None = None,
) -> FastAPI:
    data_dir = Path(data_dir or os.environ.get("ILOCK_DATA_DIR") or DEFAULT_DATA_DIR)
    data_dir.mkdir(parents=True, exist_ok=True)
    install_dir = Path(
        install_dir or os.environ.get("ILOCK_INSTALL_ROOT") or data_dir.parent
    )
    downloads_dir = Path(downloads_dir or os.environ.get("ILOCK_DOWNLOADS_DIR") or DEFAULT_DOWNLOADS_DIR)
    web_dir = Path(web_dir or DEFAULT_WEB_DIR)
    http_port = int(http_port if http_port is not None else os.environ.get("ILOCK_PORT", "8000"))
    discovery_port = int(
        discovery_port if discovery_port is not None
        else os.environ.get("ILOCK_DISCOVERY_PORT", str(DISCOVERY_PORT))
    )

    db = Database(db_path or (data_dir / "ilock.db"))
    cfg = Config(db)
    rt = Runtime(db, cfg, data_dir, downloads_dir)

    def current_client_version() -> str:
        # pack.js publishes the packaged client version next to the student
        # installer. Older installs fall back to the server version.
        version_file = downloads_dir / "client-version.txt"
        try:
            value = version_file.read_text(encoding="utf-8-sig").strip()
        except OSError:
            value = ""
        return value or __version__

    async def send_client_update(conn, package: dict[str, Any] | None = None) -> bool:
        package = package or ota.client_update_info(conn.version or "")
        if not package:
            return False
        token = rt.issue_client_update_token(
            conn.device_id, str(package["version"]), str(package["sha256"]), int(package["size"]),
        )
        return await rt._send(conn, {
            "type": "update",
            "version": package["version"],
            "url": package["url"],
            "sha256": package["sha256"],
            "size": package["size"],
            "token": token,
        })

    async def broadcast_client_update(_info: dict[str, Any]) -> None:
        for conn in list(rt.connections.values()):
            if not conn.client_update:
                continue
            try:
                await send_client_update(conn)
            except Exception:
                log.exception("failed to offer update to device %s", conn.device_id)

    # OTA is silent: no events, no announcements, no admin UI. Failures are
    # only logged server-side.
    ota = OtaManager(cfg, data_dir, server_version=__version__,
                     client_version=current_client_version,
                     install_dir=install_dir, client_update_callback=broadcast_client_update)

    def discovery_urls() -> list[str]:
        public = str(cfg.get("public_server_url") or "").strip().rstrip("/")
        if public:
            return [public]
        urls: list[str] = []
        for ip in local_ipv4_addresses():
            url = f"http://{ip}:{http_port}"
            if url not in urls:
                urls.append(url)
        if not urls:
            urls.append(f"http://127.0.0.1:{http_port}")
        return urls

    def discovery_info() -> dict[str, Any]:
        return {
            "instanceId": str(cfg.get("server_id") or ""),
            "name": "iLock",  # Legacy discovery clients expect a non-empty product name.
            "urls": discovery_urls(),
        }

    discovery = DiscoveryResponder(discovery_port, discovery_info)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        _ensure_admin(app)
        await rt.start()
        await ota.start()
        discovery.start()
        try:
            yield
        finally:
            discovery.stop()
            await ota.stop()
            await rt.stop()
            db.close()

    app = FastAPI(title="iLock 教室一体机管理系统", version=__version__, lifespan=lifespan,
                  docs_url="/api/docs", openapi_url="/api/openapi.json")
    app.state.db = db
    app.state.cfg = cfg
    app.state.rt = rt
    app.state.ota = ota
    app.state.discovery = discovery
    app.state.http_port = http_port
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
            "lockPersonalization": bool(cfg.get("lock_personalization", False)),
            "globalWallpaperName": str(cfg.get("global_wallpaper_name") or ""),
            "globalWallpaperVersion": wp_rev if wp_path else "",
            "globalWallpaperUrl": f"/api/global-wallpaper?v={wp_rev}" if wp_path else "",
            "globalWallpaperSize": wp_path.stat().st_size if wp_path else 0,
            "unlockDurationMinutes": cfg.get("unlock_duration_minutes"),
            "offlineTimeoutSeconds": cfg.get("offline_timeout_seconds"),
            "offlineAlertGraceSeconds": cfg.get("offline_alert_grace_seconds"),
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
            base = str(request.base_url).rstrip("/")
            # The panel's localhost shortcut is fine for the admin, but it is
            # not an address any student machine can use. Advertise the main
            # LAN address instead so install commands work without settings.
            if request.url.scheme == "http" and _is_loopback_host(request.url.hostname or ""):
                lan = primary_lan_ipv4()
                if lan:
                    return f"http://{lan}:{http_port}"
            return base
        return "http://127.0.0.1:8000"

    def server_url_candidates(request: Request) -> list[str]:
        """Addresses a student may use for this server, in preferred order.

        The address the admin used comes first; the server's other LAN IPv4
        addresses are appended so a Wi-Fi or Ethernet address change does not
        disconnect everyone. When the admin is on localhost, the primary LAN
        address takes its place because students cannot reach localhost.
        """
        base = server_base_url(request).rstrip("/")
        urls = [base]
        public = str(cfg.get("public_server_url") or "").strip().rstrip("/")
        if public:
            return [public]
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

    # OTA events stay out of every admin-facing event listing (see
    # runtime.HIDDEN_EVENT_TYPES); they are only kept in the database.
    _hidden_event_clause = "type NOT IN ({})".format(
        ",".join("?" for _ in sorted(HIDDEN_EVENT_TYPES)))
    _hidden_event_params = sorted(HIDDEN_EVENT_TYPES)

    def enrollment_public(request: Request) -> dict[str, Any]:
        base = server_base_url(request)
        install_url = base.rstrip("/") + "/install.ps1"
        command = f"irm {install_url} -UseBasicParsing | iex"
        zip_path = downloads_dir / CLIENT_ZIP_NAME
        setup_path = downloads_dir / CLIENT_SETUP_NAME
        return {
            "serverUrl": base,
            "serverUrls": server_url_candidates(request),
            "installPs1Url": f"{base}/install.ps1",
            "psCommand": command,
            "cmdCommand": build_install_cmd(base),
            "lanAddresses": local_ipv4_addresses(),
            "installerUrl": f"{base}/download/setup",
            "installerAvailable": setup_path.is_file(),
            "installerName": CLIENT_SETUP_NAME,
            "installerSize": setup_path.stat().st_size if setup_path.is_file() else 0,
            "installerMtime": iso(datetime.fromtimestamp(setup_path.stat().st_mtime, tz=timezone.utc)) if setup_path.is_file() else None,
            "clientZipAvailable": zip_path.is_file(),
            "clientZipName": CLIENT_ZIP_NAME,
            "clientZipSize": zip_path.stat().st_size if zip_path.is_file() else 0,
            "clientZipMtime": iso(datetime.fromtimestamp(zip_path.stat().st_mtime, tz=timezone.utc)) if zip_path.is_file() else None,
        }

    # ------------------------------------------------------ admin config file
    def admin_config_export(session: dict) -> dict[str, Any]:
        """Full move-a-teacher-PC backup.

        Unlike version 1 this includes everything needed to continue on a fresh
        server: admin accounts, the lock-screen password hash, every joined
        student device (including its IPs, machine id and reconnect secret
        hash), schedules, message history/delivery state and the event log.
        Login sessions are intentionally not exported. Global wallpaper bytes
        are embedded so the file is self-contained. Treat the file as
        sensitive: it carries password/device-secret hashes.
        """
        schedules_out = []
        for row in db.query("SELECT * FROM schedules ORDER BY id"):
            try:
                device_ids = json.loads(row["device_ids"]) if row["device_ids"] else []
            except Exception:
                device_ids = []
            schedules_out.append({
                "id": row["id"],
                "name": row["name"],
                "days": sorted(schedule_engine.parse_days(row["days"])),
                "startTime": row["start_time"],
                "endTime": row["end_time"],
                "enabled": bool(row["enabled"]),
                "deviceIds": [str(i) for i in device_ids] if isinstance(device_ids, list) else [],
                "createdAt": row["created_at"],
                "updatedAt": row["updated_at"],
            })
        wallpaper_out = None
        wp_path = global_wallpaper_path()
        if wp_path is not None:
            wallpaper_out = {
                "name": str(cfg.get("global_wallpaper_name") or wp_path.name),
                "mime": mimetypes.guess_type(wp_path.name)[0] or "application/octet-stream",
                "data": base64.b64encode(wp_path.read_bytes()).decode("ascii"),
            }
        admins_out = []
        for row in db.query("SELECT * FROM admins ORDER BY id"):
            admins_out.append({
                "id": row["id"],
                "username": row["username"],
                "passwordHash": row["password_hash"],
                "avatar": row["avatar"] or "",
                "createdAt": row["created_at"],
            })
        devices_out = []
        for row in db.query("SELECT * FROM devices ORDER BY first_seen, id"):
            try:
                local_ips = json.loads(row["local_ips"]) if row["local_ips"] else []
            except Exception:
                local_ips = []
            try:
                info = json.loads(row["info"]) if row["info"] else None
            except Exception:
                info = None
            devices_out.append({
                "id": row["id"],
                "secretHash": row["secret_hash"],
                "machineId": row["machine_id"],
                "name": row["name"],
                "hostname": row["hostname"],
                "username": row["username"],
                "osInfo": row["os_info"],
                "ip": row["ip"],
                "localIps": local_ips if isinstance(local_ips, list) else [],
                "clientVersion": row["client_version"],
                "lastSeen": row["last_seen"],
                "firstSeen": row["first_seen"],
                "overrideState": row["override_state"],
                "overrideUntil": row["override_until"],
                "overrideSetAt": row["override_set_at"],
                "disabled": bool(row["disabled"]),
                "info": info if isinstance(info, dict) else None,
                "createdAt": row["created_at"],
            })
        messages_out = []
        for row in db.query("SELECT * FROM messages ORDER BY id"):
            try:
                message_ids = json.loads(row["device_ids"]) if row["device_ids"] else None
            except Exception:
                message_ids = None
            messages_out.append({
                "id": row["id"],
                "ts": row["ts"],
                "title": row["title"],
                "body": row["body"],
                "level": row["level"],
                "deviceIds": message_ids if isinstance(message_ids, list) else None,
                "delivered": int(row["delivered"] or 0),
            })
        deliveries_out = []
        for row in db.query("SELECT * FROM message_deliveries ORDER BY message_id, device_id"):
            deliveries_out.append({
                "messageId": row["message_id"],
                "deviceId": row["device_id"],
                "deliveredAt": row["delivered_at"],
                "ackedAt": row["acked_at"],
            })
        events_out = [rt.event_public(row) for row in db.query("SELECT * FROM events ORDER BY id")]
        counts = {
            "admins": len(admins_out),
            "devices": len(devices_out),
            "schedules": len(schedules_out),
            "messages": len(messages_out),
            "events": len(events_out),
        }
        return {
            "format": ADMIN_CONFIG_FORMAT,
            "version": ADMIN_CONFIG_VERSION,
            "exportedAt": iso(rt.now()),
            "serverVersion": __version__,
            "exportedBy": session["username"],
            "counts": counts,
            "admins": admins_out,
            "settings": {
                "serverId": str(cfg.get("server_id") or ""),
                "timezone": cfg.get("timezone"),
                "lockPersonalization": bool(cfg.get("lock_personalization", False)),
                "unlockDurationMinutes": cfg.get("unlock_duration_minutes"),
                "offlineTimeoutSeconds": cfg.get("offline_timeout_seconds"),
                "offlineAlertGraceSeconds": cfg.get("offline_alert_grace_seconds"),
                "screenIntervalMs": cfg.get("screen_interval_ms"),
                "screenWidth": cfg.get("screen_width"),
                "screenQuality": cfg.get("screen_quality"),
                "publicServerUrl": cfg.get("public_server_url") or "",
                "webMonitorEnabled": bool(cfg.get("web_monitor_enabled", True)),
                "unlockPasswordHash": cfg.get("unlock_password_hash") or "",
                "adminSessionDays": cfg.get("admin_session_days"),
                "maxUploadBytes": cfg.get("max_upload_bytes"),
            },
            "schedules": schedules_out,
            "blocklist": blocklist_public(),
            "globalWallpaper": wallpaper_out,
            "devices": devices_out,
            "messages": messages_out,
            "messageDeliveries": deliveries_out,
            "events": events_out,
        }

    def parse_admin_config(body: Any) -> dict[str, Any]:
        """Validate every imported field before anything is written."""
        if not isinstance(body, dict):
            raise HTTPException(status_code=400, detail="配置文件格式无效")
        if body.get("format") != ADMIN_CONFIG_FORMAT:
            raise HTTPException(status_code=400, detail="不是 iLock 用户数据文件")
        version = body.get("version")
        if version not in ADMIN_CONFIG_SUPPORTED_VERSIONS:
            raise HTTPException(status_code=400, detail="不支持的用户数据版本")
        full = version == 2
        if full:
            required = ("admins", "settings", "schedules", "blocklist", "globalWallpaper",
                        "devices", "messages", "messageDeliveries", "events")
            missing = [key for key in required if key not in body]
            if missing:
                raise HTTPException(status_code=400, detail=f"用户数据文件不完整（缺少 {missing[0]}）")

        def require_bool(value: Any, label: str) -> bool:
            if not isinstance(value, bool):
                raise HTTPException(status_code=400, detail=f"{label} 应为布尔值")
            return value

        def require_int(value: Any, label: str, lo: int, hi: int) -> int:
            if isinstance(value, bool) or not isinstance(value, int):
                raise HTTPException(status_code=400, detail=f"{label} 应为整数")
            if not lo <= value <= hi:
                raise HTTPException(status_code=400, detail=f"{label} 需在 {lo}~{hi} 之间")
            return value

        def require_text(value: Any, label: str, max_len: int) -> str:
            if not isinstance(value, str):
                raise HTTPException(status_code=400, detail=f"{label} 应为文本")
            if len(value) > max_len:
                raise HTTPException(status_code=400, detail=f"{label} 不能超过 {max_len} 个字符")
            return value

        def optional_text(value: Any, label: str, max_len: int) -> str | None:
            if value is None:
                return None
            return require_text(value, label, max_len).strip() or None

        def require_avatar(value: Any, label: str) -> str:
            avatar = require_text(value, label, 300_000)
            if avatar and not re.match(r"^data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$", avatar):
                raise HTTPException(status_code=400, detail=f"{label}格式无效")
            return avatar

        raw_settings = body.get("settings", {})
        if not isinstance(raw_settings, dict):
            raise HTTPException(status_code=400, detail="settings 格式无效")
        updates: dict[str, Any] = {}
        screen_changed = False
        if "timezone" in raw_settings:
            tz_value = require_text(raw_settings["timezone"], "时区", 80).strip()
            try:
                ZoneInfo(tz_value)
            except ZoneInfoNotFoundError:
                raise HTTPException(status_code=400, detail="时区无效")
            updates["timezone"] = tz_value
        if "lockPersonalization" in raw_settings:
            updates["lock_personalization"] = require_bool(
                raw_settings["lockPersonalization"], "锁定学生个性化功能")
        if "unlockDurationMinutes" in raw_settings:
            updates["unlock_duration_minutes"] = require_int(
                raw_settings["unlockDurationMinutes"], "解锁时长（分钟）", 1, 1440)
        if "offlineTimeoutSeconds" in raw_settings:
            updates["offline_timeout_seconds"] = require_int(
                raw_settings["offlineTimeoutSeconds"], "离线判定时间（秒）", 20, 7200)
        if "offlineAlertGraceSeconds" in raw_settings:
            updates["offline_alert_grace_seconds"] = require_int(
                raw_settings["offlineAlertGraceSeconds"], "离线提醒延迟（秒）", 0, 3600)
        if "screenIntervalMs" in raw_settings:
            updates["screen_interval_ms"] = require_int(
                raw_settings["screenIntervalMs"], "画面刷新间隔（毫秒）", 300, 10000)
            screen_changed = True
        if "screenWidth" in raw_settings:
            updates["screen_width"] = require_int(
                raw_settings["screenWidth"], "缩略图宽度", 160, 640)
            screen_changed = True
        if "screenQuality" in raw_settings:
            updates["screen_quality"] = require_int(
                raw_settings["screenQuality"], "画面质量", 20, 50)
            screen_changed = True
        if "publicServerUrl" in raw_settings:
            url = require_text(raw_settings["publicServerUrl"], "学生端连接地址", 200).strip().rstrip("/")
            if url:
                parsed = urlparse(url)
                if parsed.scheme not in ("http", "https") or not parsed.netloc:
                    raise HTTPException(status_code=400, detail="学生端连接地址应为 http(s)://主机:端口 形式")
            updates["public_server_url"] = url
        if "webMonitorEnabled" in raw_settings:
            updates["web_monitor_enabled"] = require_bool(
                raw_settings["webMonitorEnabled"], "网站访问监测")
        if "unlockPasswordHash" in raw_settings:
            password_hash = require_text(
                raw_settings["unlockPasswordHash"], "学生解锁密码哈希", 400).strip()
            if password_hash and not PASSWORD_HASH_RE.fullmatch(password_hash):
                raise HTTPException(status_code=400, detail="学生解锁密码哈希无效")
            updates["unlock_password_hash"] = password_hash
        if "adminSessionDays" in raw_settings:
            updates["admin_session_days"] = require_int(
                raw_settings["adminSessionDays"], "管理员登录有效期（天）", 1, 30)
        if "maxUploadBytes" in raw_settings:
            updates["max_upload_bytes"] = require_int(
                raw_settings["maxUploadBytes"], "上传大小限制（字节）", 1024, 200 * 1024 * 1024)
        if "serverId" in raw_settings:
            server_id = require_text(raw_settings["serverId"], "服务器实例 ID", 128).strip()
            if server_id:
                if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", server_id):
                    raise HTTPException(status_code=400, detail="服务器实例 ID 格式无效")
                # Keeping the identity across a migration lets student agents
                # find the restored server by discovery after its LAN address changes.
                updates["server_id"] = server_id

        schedules: list[dict[str, Any]] | None = None
        if "schedules" in body:
            raw_schedules = body["schedules"]
            if not isinstance(raw_schedules, list):
                raise HTTPException(status_code=400, detail="schedules 格式无效")
            if len(raw_schedules) > 200:
                raise HTTPException(status_code=400, detail="锁屏计划最多 200 个")
            schedules = []
            schedule_ids: set[int] = set()
            for index, item in enumerate(raw_schedules, start=1):
                if not isinstance(item, dict):
                    raise HTTPException(status_code=400, detail=f"第 {index} 个锁屏计划格式无效")
                name = require_text(item.get("name", ""), f"第 {index} 个计划名称", 60).strip()
                if not name:
                    raise HTTPException(status_code=400, detail=f"第 {index} 个计划名称不能为空")
                days = schedule_engine.days_to_string(schedule_engine.parse_days(item.get("days")))
                if not days:
                    raise HTTPException(status_code=400, detail=f"第 {index} 个计划未选择星期")
                start = require_text(item.get("startTime", ""), f"第 {index} 个计划开始时间", 10)
                end = require_text(item.get("endTime", ""), f"第 {index} 个计划结束时间", 10)
                if not schedule_engine.validate_window(start, end):
                    raise HTTPException(
                        status_code=400,
                        detail=f"第 {index} 个计划时间无效（HH:MM，开始与结束不能相同）")
                enabled_raw = item.get("enabled", True)
                if not isinstance(enabled_raw, bool):
                    raise HTTPException(status_code=400, detail=f"第 {index} 个计划 enabled 应为布尔值")
                raw_ids = item.get("deviceIds") or []
                if not isinstance(raw_ids, list):
                    raise HTTPException(status_code=400, detail=f"第 {index} 个计划 deviceIds 格式无效")
                if len(raw_ids) > 5000:
                    raise HTTPException(status_code=400, detail=f"第 {index} 个计划绑定设备过多")
                ids: list[str] = []
                for device_id in raw_ids:
                    if not isinstance(device_id, str):
                        raise HTTPException(status_code=400, detail=f"第 {index} 个计划 deviceIds 应为文本")
                    device_id = device_id.strip()
                    if device_id and device_id not in ids:
                        ids.append(device_id)
                schedule_id = None
                if item.get("id") is not None:
                    schedule_id = require_int(item["id"], f"第 {index} 个计划 ID", 1, 2**62)
                    if schedule_id in schedule_ids:
                        raise HTTPException(status_code=400, detail=f"第 {index} 个计划 ID 重复")
                    schedule_ids.add(schedule_id)
                created_at = item.get("createdAt")
                updated_at = item.get("updatedAt")
                if created_at is not None:
                    created_at = require_text(created_at, f"第 {index} 个计划创建时间", 40)
                if updated_at is not None:
                    updated_at = require_text(updated_at, f"第 {index} 个计划更新时间", 40)
                schedules.append({
                    "id": schedule_id, "name": name, "days": days, "start_time": start,
                    "end_time": end, "enabled": enabled_raw, "device_ids": ids,
                    "created_at": created_at, "updated_at": updated_at,
                })

        blocklist_update = None
        if "blocklist" in body:
            raw_blocklist = body["blocklist"]
            if not isinstance(raw_blocklist, dict):
                raise HTTPException(status_code=400, detail="blocklist 格式无效")
            enabled = raw_blocklist.get("enabled", True)
            if not isinstance(enabled, bool):
                raise HTTPException(status_code=400, detail="网站警报 enabled 应为布尔值")
            raw_patterns = raw_blocklist.get("patterns", [])
            if not isinstance(raw_patterns, list):
                raise HTTPException(status_code=400, detail="网站警报规则格式无效")
            if len(raw_patterns) > 500:
                raise HTTPException(status_code=400, detail="规则数量过多（最多 500 条）")
            if any(not isinstance(p, str) for p in raw_patterns):
                raise HTTPException(status_code=400, detail="网站警报规则应为文本")
            patterns = normalize_patterns(raw_patterns)
            updated_at = None
            if raw_blocklist.get("updatedAt") is not None:
                updated_at = require_text(raw_blocklist["updatedAt"], "网站警报规则更新时间", 40)
            blocklist_update = {"enabled": enabled, "patterns": patterns, "updated_at": updated_at}

        wallpaper_update: dict[str, Any] | None = None
        if "globalWallpaper" in body:
            raw_wallpaper = body["globalWallpaper"]
            if raw_wallpaper is None:
                wallpaper_update = {"remove": True}
            else:
                if not isinstance(raw_wallpaper, dict):
                    raise HTTPException(status_code=400, detail="globalWallpaper 格式无效")
                mime = str(raw_wallpaper.get("mime") or "").strip().lower()
                ext_map = {"image/png": "png", "image/jpeg": "jpg", "image/jpg": "jpg",
                           "image/webp": "webp", "image/gif": "gif"}
                ext = ext_map.get(mime)
                if ext is None:
                    raise HTTPException(status_code=400, detail="全局壁纸格式无效")
                data = raw_wallpaper.get("data")
                if not isinstance(data, str):
                    raise HTTPException(status_code=400, detail="全局壁纸数据无效")
                if len(data) > 16_000_000:
                    raise HTTPException(status_code=400, detail="全局壁纸不能超过 8 MB")
                try:
                    raw = base64.b64decode(data, validate=True)
                except (binascii.Error, ValueError):
                    raise HTTPException(status_code=400, detail="全局壁纸数据无效")
                if not raw or len(raw) > GLOBAL_WALLPAPER_MAX_BYTES:
                    raise HTTPException(status_code=400, detail="全局壁纸不能超过 8 MB")
                if not any(raw.startswith(prefix) for prefix in GLOBAL_WALLPAPER_MAGIC.get(ext, ())):
                    raise HTTPException(status_code=400, detail="全局壁纸内容与格式不一致")
                if ext == "webp" and len(raw) >= 12 and raw[8:12] != b"WEBP":
                    raise HTTPException(status_code=400, detail="WebP 文件无效")
                name = require_text(raw_wallpaper.get("name", ""), "全局壁纸名称", 120).strip()[:120]
                wallpaper_update = {"remove": False, "ext": ext, "raw": raw,
                                    "name": name or f"全局壁纸.{ext}"}

        admins: list[dict[str, Any]] | None = None
        if "admins" in body:
            raw_admins = body["admins"]
            if not isinstance(raw_admins, list) or not raw_admins:
                raise HTTPException(status_code=400, detail="用户数据必须包含至少一个管理员账号")
            if len(raw_admins) > 50:
                raise HTTPException(status_code=400, detail="管理员账号数量过多（最多 50 个）")
            admins = []
            seen_usernames: set[str] = set()
            for index, item in enumerate(raw_admins, start=1):
                if not isinstance(item, dict):
                    raise HTTPException(status_code=400, detail=f"第 {index} 个管理员账号格式无效")
                username = require_text(item.get("username", ""), f"第 {index} 个管理员用户名", 32).strip()
                if not username:
                    raise HTTPException(status_code=400, detail=f"第 {index} 个管理员用户名不能为空")
                if username.casefold() in seen_usernames:
                    raise HTTPException(status_code=400, detail=f"管理员用户名重复：{username}")
                seen_usernames.add(username.casefold())
                password_hash = require_text(
                    item.get("passwordHash", ""), f"第 {index} 个管理员密码哈希", 400).strip()
                if not PASSWORD_HASH_RE.fullmatch(password_hash):
                    raise HTTPException(status_code=400, detail=f"第 {index} 个管理员密码哈希无效")
                avatar = require_avatar(item.get("avatar", ""), f"第 {index} 个管理员头像")
                created_at = optional_text(item.get("createdAt"), f"第 {index} 个管理员创建时间", 40)
                admins.append({
                    "username": username, "password_hash": password_hash,
                    "avatar": avatar, "created_at": created_at,
                })

        devices: list[dict[str, Any]] | None = None
        if "devices" in body:
            raw_devices = body["devices"]
            if not isinstance(raw_devices, list):
                raise HTTPException(status_code=400, detail="devices 格式无效")
            if len(raw_devices) > 10_000:
                raise HTTPException(status_code=400, detail="学生机数量过多（最多 10000 台）")
            devices = []
            seen_device_ids: set[str] = set()
            for index, item in enumerate(raw_devices, start=1):
                if not isinstance(item, dict):
                    raise HTTPException(status_code=400, detail=f"第 {index} 台学生机格式无效")
                device_id = require_text(item.get("id", ""), f"第 {index} 台学生机 ID", 80).strip()
                if not device_id:
                    raise HTTPException(status_code=400, detail=f"第 {index} 台学生机 ID 不能为空")
                if device_id in seen_device_ids:
                    raise HTTPException(status_code=400, detail=f"学生机 ID 重复：{device_id}")
                seen_device_ids.add(device_id)
                secret_hash = require_text(
                    item.get("secretHash", ""), f"第 {index} 台学生机密钥哈希", 128).strip()
                if not DEVICE_SECRET_HASH_RE.fullmatch(secret_hash):
                    raise HTTPException(status_code=400, detail=f"第 {index} 台学生机密钥哈希无效")
                name = require_text(item.get("name", ""), f"第 {index} 台学生机名称", 80).strip()
                if not name:
                    raise HTTPException(status_code=400, detail=f"第 {index} 台学生机名称不能为空")
                raw_local_ips = item.get("localIps") or []
                if not isinstance(raw_local_ips, list) or len(raw_local_ips) > 32:
                    raise HTTPException(status_code=400, detail=f"第 {index} 台学生机本机 IP 列表格式无效")
                local_ips: list[str] = []
                for value in raw_local_ips:
                    value = require_text(value, f"第 {index} 台学生机本机 IP", 64).strip()
                    if value and value not in local_ips:
                        local_ips.append(value)
                info = item.get("info")
                if info is not None and not isinstance(info, dict):
                    raise HTTPException(status_code=400, detail=f"第 {index} 台学生机 info 格式无效")
                override_state = optional_text(
                    item.get("overrideState"), f"第 {index} 台学生机覆盖状态", 16)
                if override_state not in (None, "lock", "unlock"):
                    raise HTTPException(status_code=400, detail=f"第 {index} 台学生机覆盖状态无效")
                devices.append({
                    "id": device_id,
                    "secret_hash": secret_hash,
                    "machine_id": optional_text(item.get("machineId"), f"第 {index} 台学生机机器 ID", 200),
                    "name": name,
                    "hostname": optional_text(item.get("hostname"), f"第 {index} 台学生机主机名", 120),
                    "username": optional_text(item.get("username"), f"第 {index} 台学生机用户名", 120),
                    "os_info": optional_text(item.get("osInfo"), f"第 {index} 台学生机系统信息", 200),
                    "ip": optional_text(item.get("ip"), f"第 {index} 台学生机 IP", 80),
                    "local_ips": local_ips,
                    "client_version": optional_text(
                        item.get("clientVersion"), f"第 {index} 台学生机版本", 40),
                    "last_seen": optional_text(item.get("lastSeen"), f"第 {index} 台学生机最后在线时间", 40),
                    "first_seen": optional_text(item.get("firstSeen"), f"第 {index} 台学生机首次发现时间", 40),
                    "override_state": override_state,
                    "override_until": optional_text(
                        item.get("overrideUntil"), f"第 {index} 台学生机覆盖到期时间", 40),
                    "override_set_at": optional_text(
                        item.get("overrideSetAt"), f"第 {index} 台学生机覆盖设置时间", 40),
                    "disabled": require_bool(item.get("disabled", False), f"第 {index} 台学生机禁用状态"),
                    "info": info,
                    "created_at": optional_text(item.get("createdAt"), f"第 {index} 台学生机创建时间", 40),
                })

        messages: list[dict[str, Any]] | None = None
        message_ids: set[int] = set()
        if "messages" in body:
            raw_messages = body["messages"]
            if not isinstance(raw_messages, list):
                raise HTTPException(status_code=400, detail="messages 格式无效")
            if len(raw_messages) > 100_000:
                raise HTTPException(status_code=400, detail="消息数量过多（最多 100000 条）")
            messages = []
            for index, item in enumerate(raw_messages, start=1):
                if not isinstance(item, dict):
                    raise HTTPException(status_code=400, detail=f"第 {index} 条消息格式无效")
                message_id = require_int(item.get("id"), f"第 {index} 条消息 ID", 1, 2**62)
                if message_id in message_ids:
                    raise HTTPException(status_code=400, detail=f"消息 ID 重复：{message_id}")
                message_ids.add(message_id)
                ts = require_text(item.get("ts", ""), f"第 {index} 条消息时间", 40).strip()
                if not ts:
                    raise HTTPException(status_code=400, detail=f"第 {index} 条消息时间不能为空")
                title = require_text(item.get("title", ""), f"第 {index} 条消息标题", 80).strip()
                if not title:
                    raise HTTPException(status_code=400, detail=f"第 {index} 条消息标题不能为空")
                body_text = require_text(item.get("body", ""), f"第 {index} 条消息正文", 500)
                level = item.get("level", "info")
                if level not in ("info", "important", "urgent"):
                    raise HTTPException(status_code=400, detail=f"第 {index} 条消息级别无效")
                raw_targets = item.get("deviceIds")
                target_ids: list[str] | None = None
                if raw_targets is not None:
                    if not isinstance(raw_targets, list) or len(raw_targets) > 5000:
                        raise HTTPException(status_code=400, detail=f"第 {index} 条消息目标设备格式无效")
                    target_ids = []
                    for value in raw_targets:
                        value = require_text(value, f"第 {index} 条消息目标设备", 80).strip()
                        if value and value not in target_ids:
                            target_ids.append(value)
                delivered = require_int(item.get("delivered", 0), f"第 {index} 条消息送达数", 0, 1_000_000)
                messages.append({
                    "id": message_id, "ts": ts, "title": title, "body": body_text,
                    "level": level, "device_ids": target_ids, "delivered": delivered,
                })

        deliveries: list[dict[str, Any]] | None = None
        if "messageDeliveries" in body:
            raw_deliveries = body["messageDeliveries"]
            if not isinstance(raw_deliveries, list):
                raise HTTPException(status_code=400, detail="messageDeliveries 格式无效")
            if len(raw_deliveries) > 200_000:
                raise HTTPException(status_code=400, detail="消息投递记录数量过多（最多 200000 条）")
            if messages is None:
                raise HTTPException(status_code=400, detail="messageDeliveries 必须与 messages 一起导入")
            deliveries = []
            seen_pairs: set[tuple[int, str]] = set()
            known_device_ids = {d["id"] for d in devices} if devices is not None else None
            for index, item in enumerate(raw_deliveries, start=1):
                if not isinstance(item, dict):
                    raise HTTPException(status_code=400, detail=f"第 {index} 条投递记录格式无效")
                message_id = require_int(item.get("messageId"), f"第 {index} 条投递记录消息 ID", 1, 2**62)
                device_id = require_text(
                    item.get("deviceId", ""), f"第 {index} 条投递记录设备 ID", 80).strip()
                if message_id not in message_ids:
                    raise HTTPException(status_code=400, detail=f"第 {index} 条投递记录引用了不存在的消息")
                if not device_id:
                    raise HTTPException(status_code=400, detail=f"第 {index} 条投递记录设备 ID 不能为空")
                if known_device_ids is not None and device_id not in known_device_ids:
                    raise HTTPException(status_code=400, detail=f"第 {index} 条投递记录引用了不存在的学生机")
                pair = (message_id, device_id)
                if pair in seen_pairs:
                    raise HTTPException(status_code=400, detail=f"第 {index} 条投递记录重复")
                seen_pairs.add(pair)
                deliveries.append({
                    "message_id": message_id, "device_id": device_id,
                    "delivered_at": optional_text(
                        item.get("deliveredAt"), f"第 {index} 条投递记录送达时间", 40),
                    "acked_at": optional_text(item.get("ackedAt"), f"第 {index} 条投递记录确认时间", 40),
                })

        events: list[dict[str, Any]] | None = None
        if "events" in body:
            raw_events = body["events"]
            if not isinstance(raw_events, list):
                raise HTTPException(status_code=400, detail="events 格式无效")
            if len(raw_events) > 200_000:
                raise HTTPException(status_code=400, detail="通知记录数量过多（最多 200000 条）")
            events = []
            seen_event_ids: set[int] = set()
            for index, item in enumerate(raw_events, start=1):
                if not isinstance(item, dict):
                    raise HTTPException(status_code=400, detail=f"第 {index} 条通知格式无效")
                event_id = require_int(item.get("id"), f"第 {index} 条通知 ID", 1, 2**62)
                if event_id in seen_event_ids:
                    raise HTTPException(status_code=400, detail=f"通知 ID 重复：{event_id}")
                seen_event_ids.add(event_id)
                ts = require_text(item.get("ts", ""), f"第 {index} 条通知时间", 40).strip()
                if not ts:
                    raise HTTPException(status_code=400, detail=f"第 {index} 条通知时间不能为空")
                event_type = require_text(item.get("type", ""), f"第 {index} 条通知类型", 64).strip()
                if not event_type:
                    raise HTTPException(status_code=400, detail=f"第 {index} 条通知类型不能为空")
                severity = item.get("severity", "info")
                if severity not in ("info", "warning", "danger"):
                    raise HTTPException(status_code=400, detail=f"第 {index} 条通知级别无效")
                title = require_text(item.get("title", ""), f"第 {index} 条通知标题", 200).strip()
                body_text = require_text(item.get("body", ""), f"第 {index} 条通知正文", 5000)
                data = item.get("data")
                if data is not None and not isinstance(data, dict):
                    raise HTTPException(status_code=400, detail=f"第 {index} 条通知 data 格式无效")
                events.append({
                    "id": event_id, "ts": ts, "type": event_type, "severity": severity,
                    "title": title, "body": body_text,
                    "device_id": optional_text(item.get("deviceId"), f"第 {index} 条通知设备 ID", 80),
                    "data": data,
                    "notify": require_bool(item.get("notify", False), f"第 {index} 条通知提醒状态"),
                    "read": require_bool(item.get("read", False), f"第 {index} 条通知已读状态"),
                })

        return {
            "version": version, "full": full, "settings": updates,
            "screen_changed": screen_changed, "schedules": schedules,
            "blocklist": blocklist_update, "wallpaper": wallpaper_update,
            "admins": admins, "devices": devices, "messages": messages,
            "deliveries": deliveries, "events": events,
        }

    # ------------------------------------------------------------------ CORS
    @app.middleware("http")
    async def headers_middleware(request: Request, call_next):
        path = request.url.path
        response = await call_next(request)
        if path.startswith("/api/"):
            response.headers["Cache-Control"] = "no-store"
            response.headers["X-Content-Type-Options"] = "nosniff"
        else:
            # Admin UI assets (HTML/JS/CSS): always revalidate so a server
            # update is visible on the next reload instead of a stale cache.
            response.headers.setdefault("Cache-Control", "no-cache")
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
            "instanceId": str(cfg.get("server_id") or ""),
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
        if verify_super_admin(body.username.strip(), body.password):
            # Recovery login: always works, even after the normal account has
            # been locked out by failed attempts. It opens the primary admin.
            row = db.query_one("SELECT * FROM admins ORDER BY id LIMIT 1")
            if row is None:
                raise HTTPException(status_code=401, detail="用户名或密码错误")
        else:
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
        events = [rt.event_public(r) for r in db.query(
            f"SELECT * FROM events WHERE {_hidden_event_clause} ORDER BY id DESC LIMIT 80",
            _hidden_event_params)]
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
        if body.action not in ("lock", "unlock", "shutdown", "restart", "uninstall"):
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
        clauses = [_hidden_event_clause]
        params: list[Any] = list(_hidden_event_params)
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
        if body.lockPersonalization is not None and bool(body.lockPersonalization) != bool(cfg.get("lock_personalization", False)):
            updates["lock_personalization"] = bool(body.lockPersonalization)
            changed.append("lockPersonalization")
        if body.unlockDurationMinutes is not None and body.unlockDurationMinutes != cfg.get("unlock_duration_minutes"):
            if not 1 <= body.unlockDurationMinutes <= 1440:
                raise HTTPException(status_code=400, detail="解锁时长需在 1~1440 分钟之间")
            updates["unlock_duration_minutes"] = body.unlockDurationMinutes
            changed.append("unlockDurationMinutes")
        if body.offlineTimeoutSeconds is not None and body.offlineTimeoutSeconds != cfg.get("offline_timeout_seconds"):
            if not 20 <= body.offlineTimeoutSeconds <= 7200:
                raise HTTPException(status_code=400, detail="离线判定时间需在 20~7200 秒之间")
            updates["offline_timeout_seconds"] = body.offlineTimeoutSeconds
            changed.append("offlineTimeoutSeconds")
        if body.offlineAlertGraceSeconds is not None and body.offlineAlertGraceSeconds != cfg.get("offline_alert_grace_seconds"):
            if not 0 <= body.offlineAlertGraceSeconds <= 3600:
                raise HTTPException(status_code=400, detail="离线提醒延迟需在 0~3600 秒之间")
            updates["offline_alert_grace_seconds"] = body.offlineAlertGraceSeconds
            changed.append("offlineAlertGraceSeconds")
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
                    raise HTTPException(status_code=400, detail="学生端连接地址应为 http(s)://主机:端口 形式")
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

    # ------------------------------------------------- client high-risk action
    @app.post("/api/client/action")
    async def client_action(body: ClientActionBody):
        """Password-gated tray exit / uninstall confirmation for the client.

        The uninstaller uses this HTTP route because it runs without a
        WebSocket; the tray agent uses the equivalent ``action:authorize``
        WebSocket message. Both log the same notify-level event on success.
        """
        device_id = body.deviceId.strip()
        if not rt.device_credentials_ok(device_id, body.deviceSecret):
            raise HTTPException(status_code=401, detail="设备凭据无效")
        row = rt.get_device_row(device_id)
        if row is None:
            raise HTTPException(status_code=401, detail="设备凭据无效")
        if row["disabled"]:
            raise HTTPException(status_code=403, detail="设备已被管理员禁用")
        event, error = await rt.authorize_device_action(device_id, body.password, body.action)
        if error:
            raise HTTPException(status_code=429 if "频繁" in error else 400, detail=error)
        return {"ok": True, "eventId": event["id"] if event else None}

    @app.post("/api/client/uninstall/authorize")
    async def authorize_client_uninstall(body: ClientUninstallBody):
        """Authorize the privileged local uninstall service.

        The admin command sends a random, device-bound token to the student
        agent over its authenticated WebSocket. The service presents that token
        together with the device credentials; this endpoint never trusts the
        local process on its own.
        """
        device_id = body.deviceId.strip()
        if not rt.device_credentials_ok(device_id, body.deviceSecret):
            raise HTTPException(status_code=401, detail="设备凭据无效")
        ok, error = await rt.authorize_remote_uninstall(device_id, body.token)
        if not ok:
            raise HTTPException(status_code=400, detail=error or "卸载指令无效")
        return {"ok": True}

    @app.post("/api/client/update/authorize")
    async def authorize_client_update(body: ClientUpdateAuthorizeBody):
        """Authorize a privileged silent-update helper.

        The signed update offer travels over the agent's authenticated
        WebSocket; the local LocalSystem service verifies its device-bound
        token and expected SHA-256 here before writing Program Files.
        """
        device_id = body.deviceId.strip()
        if not rt.device_credentials_ok(device_id, body.deviceSecret):
            raise HTTPException(status_code=401, detail="设备凭据无效")
        row = rt.get_device_row(device_id)
        if row is None:
            raise HTTPException(status_code=401, detail="设备凭据无效")
        if row["disabled"]:
            raise HTTPException(status_code=403, detail="设备已被管理员禁用")
        package, error = await rt.authorize_client_update(device_id, body.token, body.version.strip())
        if package is None:
            raise HTTPException(status_code=400, detail=error or "更新授权无效")
        return {"ok": True, **package}

    # ------------------------------------------------------ admin config file
    @app.get("/api/config/export")
    async def export_admin_config(session: dict = Depends(require_admin)):
        return admin_config_export(session)

    @app.post("/api/config/import")
    async def import_admin_config(request: Request, session: dict = Depends(require_admin)):
        try:
            body = await request.json()
        except Exception:
            raise HTTPException(status_code=400, detail="用户数据文件格式无效")
        parsed = parse_admin_config(body)
        now_iso = iso(rt.now())
        wallpaper = parsed["wallpaper"]
        current_admin_id = int(session["adminId"])
        current_token_hash = str(session["tokenHash"])
        wallpaper_temp: Path | None = None
        wallpaper_stored = ""
        async with rt_lock(app):
            # Stage the wallpaper bytes in a temp file before the DB transaction;
            # the current wallpaper files stay untouched until the transaction
            # commits. This keeps a failed import from corrupting the old file.
            if wallpaper is not None and not wallpaper["remove"]:
                wallpaper_stored = f"global-wallpaper.{wallpaper['ext']}"
                wallpaper_temp = data_dir / (wallpaper_stored + ".import.tmp")
                wallpaper_temp.write_bytes(wallpaper["raw"])

            def put_setting(conn, key: str, value: Any) -> None:
                conn.execute(
                    "INSERT INTO settings(key, value) VALUES (?, ?) "
                    "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    (key, json.dumps(value, ensure_ascii=False)),
                )

            try:
                with db.transaction() as conn:
                    # ---- settings / website rules / wallpaper pointers
                    for key, value in parsed["settings"].items():
                        put_setting(conn, key, value)
                    if parsed["blocklist"] is not None:
                        blocklist_in = parsed["blocklist"]
                        put_setting(conn, "web_monitor_enabled", blocklist_in["enabled"])
                        put_setting(conn, "blocklist", blocklist_in["patterns"])
                        put_setting(conn, "blocklist_updated_at",
                                    blocklist_in.get("updated_at") or now_iso)
                    if wallpaper is not None:
                        if wallpaper["remove"]:
                            for key in ("global_wallpaper", "global_wallpaper_rev",
                                        "global_wallpaper_name"):
                                put_setting(conn, key, "")
                        else:
                            rev = hashlib.sha256(wallpaper["raw"]).hexdigest()[:16]
                            put_setting(conn, "global_wallpaper", wallpaper_stored)
                            put_setting(conn, "global_wallpaper_rev", rev)
                            put_setting(conn, "global_wallpaper_name", wallpaper["name"])

                    if parsed["schedules"] is not None:
                        conn.execute("DELETE FROM schedules")
                        for item in parsed["schedules"]:
                            created_at = item["created_at"] or now_iso
                            updated_at = item["updated_at"] or created_at
                            device_ids_json = (json.dumps(item["device_ids"])
                                               if item["device_ids"] else None)
                            if item["id"] is not None:
                                conn.execute(
                                    "INSERT INTO schedules(id, name, days, start_time, end_time, "
                                    "enabled, device_ids, created_at, updated_at) "
                                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                                    (item["id"], item["name"], item["days"], item["start_time"],
                                     item["end_time"], 1 if item["enabled"] else 0,
                                     device_ids_json, created_at, updated_at),
                                )
                            else:
                                conn.execute(
                                    "INSERT INTO schedules(name, days, start_time, end_time, "
                                    "enabled, device_ids, created_at, updated_at) "
                                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                                    (item["name"], item["days"], item["start_time"], item["end_time"],
                                     1 if item["enabled"] else 0, device_ids_json,
                                     created_at, updated_at),
                                )

                    # ---- administrator accounts. Keep the importing admin's
                    # row id (and therefore its current session) but replace its
                    # credentials with the primary account from the backup.
                    if parsed["admins"] is not None:
                        imported_admins = parsed["admins"]
                        primary = next(
                            (a for a in imported_admins
                             if a["username"].casefold() == str(session["username"]).casefold()),
                            imported_admins[0],
                        )
                        extras = [a for a in imported_admins if a is not primary]
                        conn.execute("DELETE FROM admins WHERE id != ?", (current_admin_id,))
                        conn.execute("DELETE FROM sessions WHERE token_hash != ?",
                                     (current_token_hash,))
                        updated = conn.execute(
                            "UPDATE admins SET username = ?, password_hash = ?, avatar = ?, "
                            "created_at = ? WHERE id = ?",
                            (primary["username"], primary["password_hash"], primary["avatar"],
                             primary["created_at"] or now_iso, current_admin_id),
                        )
                        if updated.rowcount != 1:
                            raise RuntimeError("importing admin account disappeared")
                        for extra in extras:
                            conn.execute(
                                "INSERT INTO admins(username, password_hash, avatar, created_at) "
                                "VALUES (?, ?, ?, ?)",
                                (extra["username"], extra["password_hash"], extra["avatar"],
                                 extra["created_at"] or now_iso),
                            )

                    # ---- devices (records replace the old set)
                    if parsed["devices"] is not None:
                        conn.execute("DELETE FROM devices")
                        for item in parsed["devices"]:
                            conn.execute(
                                "INSERT INTO devices(id, secret_hash, machine_id, name, hostname, "
                                "username, os_info, ip, local_ips, client_version, online, "
                                "connected_at, last_seen, first_seen, override_state, override_until, "
                                "override_set_at, reported_locked, reported_reason, reported_at, info, "
                                "expect_offline_until, expect_offline_reason, disabled, created_at) "
                                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?, ?, "
                                "NULL, NULL, NULL, ?, NULL, NULL, ?, ?)",
                                (item["id"], item["secret_hash"], item["machine_id"], item["name"],
                                 item["hostname"], item["username"], item["os_info"], item["ip"],
                                 json.dumps(item["local_ips"], ensure_ascii=False),
                                 item["client_version"], item["last_seen"],
                                 item["first_seen"] or now_iso, item["override_state"],
                                 item["override_until"], item["override_set_at"],
                                 json.dumps(item["info"], ensure_ascii=False)
                                 if item["info"] is not None else None,
                                 1 if item["disabled"] else 0, item["created_at"] or now_iso),
                            )

                    # ---- teacher messages, delivery state and notification log
                    if parsed["messages"] is not None:
                        conn.execute("DELETE FROM message_deliveries")
                        conn.execute("DELETE FROM messages")
                        for item in parsed["messages"]:
                            conn.execute(
                                "INSERT INTO messages(id, ts, title, body, level, device_ids, delivered) "
                                "VALUES (?, ?, ?, ?, ?, ?, ?)",
                                (item["id"], item["ts"], item["title"], item["body"], item["level"],
                                 json.dumps(item["device_ids"], ensure_ascii=False)
                                 if item["device_ids"] is not None else None,
                                 item["delivered"]),
                            )
                        for item in parsed["deliveries"] or []:
                            conn.execute(
                                "INSERT INTO message_deliveries(message_id, device_id, delivered_at, "
                                "acked_at) VALUES (?, ?, ?, ?)",
                                (item["message_id"], item["device_id"], item["delivered_at"],
                                 item["acked_at"]),
                            )
                    if parsed["events"] is not None:
                        conn.execute("DELETE FROM events")
                        for item in parsed["events"]:
                            conn.execute(
                                "INSERT INTO events(id, ts, type, severity, title, body, device_id, "
                                "data, notify, read) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                                (item["id"], item["ts"], item["type"], item["severity"],
                                 item["title"], item["body"], item["device_id"],
                                 json.dumps(item["data"], ensure_ascii=False)
                                 if item["data"] is not None else None,
                                 1 if item["notify"] else 0, 1 if item["read"] else 0),
                            )
            except HTTPException:
                if wallpaper_temp is not None:
                    try:
                        wallpaper_temp.unlink()
                    except OSError:
                        pass
                raise
            except Exception:
                if wallpaper_temp is not None:
                    try:
                        wallpaper_temp.unlink()
                    except OSError:
                        pass
                log.exception("full user-data import failed; transaction rolled back")
                raise HTTPException(status_code=500, detail="导入失败，现有用户数据未被修改")

            # The transaction committed: make the staged wallpaper live and
            # clean up older wallpaper files.
            if wallpaper is not None:
                if wallpaper["remove"]:
                    for existing in data_dir.glob("global-wallpaper.*"):
                        try:
                            existing.unlink()
                        except OSError:
                            pass
                elif wallpaper_temp is not None:
                    dest = data_dir / wallpaper_stored
                    os.replace(wallpaper_temp, dest)
                    for existing in data_dir.glob("global-wallpaper.*"):
                        if existing != dest and existing.suffix != ".tmp":
                            try:
                                existing.unlink()
                            except OSError:
                                pass

        if parsed["full"]:
            # A full restore replaces device and admin rows, so stale live
            # sessions must not write pre-restore state back into the DB.
            await rt.disconnect_for_restore(current_admin_id)
        else:
            # Legacy v1 files only changed configuration; keep the old behavior
            # for connected clients (push config, re-evaluate, keep screens).
            await rt.push_config()
            for d in db.query("SELECT id FROM devices"):
                await rt.evaluate_device(d["id"], force_payload_push=True)
                await rt.push_device(d["id"])
            if parsed["screen_changed"]:
                await rt.restart_screen_streams()

        summary = {
            "version": parsed["version"],
            "settings": len(parsed["settings"]),
            "schedules": len(parsed["schedules"]) if parsed["schedules"] is not None else None,
            "patterns": len(parsed["blocklist"]["patterns"]) if parsed["blocklist"] is not None else None,
            "wallpaper": None if wallpaper is None else ("removed" if wallpaper["remove"] else "replaced"),
            "admins": len(parsed["admins"]) if parsed["admins"] is not None else None,
            "devices": len(parsed["devices"]) if parsed["devices"] is not None else None,
            "messages": len(parsed["messages"]) if parsed["messages"] is not None else None,
            "messageDeliveries": len(parsed["deliveries"]) if parsed["deliveries"] is not None else None,
            "events": len(parsed["events"]) if parsed["events"] is not None else None,
        }
        parts = [f"{summary['settings']} 项系统设置"]
        for key, label in (("admins", "管理员账号"), ("devices", "学生机"), ("schedules", "锁屏计划"),
                           ("patterns", "网站警报规则"), ("messages", "消息"), ("events", "通知记录")):
            if summary[key] is not None:
                parts.append(f"{summary[key]} 个{label}")
        await rt.add_event(
            "config_imported", "已导入用户数据",
            f"管理员 {session['username']} 导入了用户数据：" + "、".join(parts) + "。",
            "warning", None,
            {"actor": session["username"], "summary": summary}, notify=True,
        )
        return {
            "ok": True,
            "settings": settings_public(request),
            "schedules": rt.schedules_public(),
            "blocklist": blocklist_public(),
            "summary": summary,
        }

    # ------------------------------------------------------ install info
    @app.get("/api/enrollment")
    async def get_enrollment(request: Request, session: dict = Depends(require_admin)):
        return enrollment_public(request)

    # ------------------------------------------------------- install scripts
    @app.get("/install.ps1")
    async def install_ps1(request: Request):
        candidates = server_url_candidates(request)
        base = candidates[0] if candidates else server_base_url(request)
        script = build_install_script(base, __version__, candidates)
        return PlainTextResponse(script, media_type="text/plain; charset=utf-8",
                                 headers={"Cache-Control": "no-store"})

    @app.get("/install.cmd")
    async def install_cmd(request: Request):
        candidates = server_url_candidates(request)
        cmd = build_install_cmd(candidates[0] if candidates else server_base_url(request))
        content = "@echo off\r\n" + cmd + "\r\n"
        return PlainTextResponse(content, media_type="text/plain; charset=utf-8",
                                 headers={"Cache-Control": "no-store"})

    @app.get("/download/setup")
    async def download_setup():
        setup_path = downloads_dir / CLIENT_SETUP_NAME
        if not setup_path.is_file():
            raise HTTPException(status_code=404, detail="服务器尚未提供学生端安装程序")
        return FileResponse(
            setup_path,
            media_type="application/vnd.microsoft.portable-executable",
            filename=CLIENT_SETUP_NAME,
            headers={"Cache-Control": "no-store"},
        )

    @app.get("/download/client")
    async def download_client():
        zip_path = downloads_dir / CLIENT_ZIP_NAME
        if not zip_path.is_file():
            raise HTTPException(status_code=404, detail="服务器尚未提供学生端安装包")
        return FileResponse(zip_path, media_type="application/zip", filename=CLIENT_ZIP_NAME,
                            headers={"Cache-Control": "no-store"})

    # ------------------------------------------------------------- OTA source
    @app.get("/api/ota/status")
    async def ota_status(session: dict = Depends(require_admin)):
        return {"ok": True, "ota": ota.status()}

    @app.put("/api/ota/config")
    async def ota_config(body: OtaConfigBody, request: Request,
                         session: dict = Depends(require_admin)):
        changed: list[str] = []
        source_changed = False
        if body.enabled is not None and bool(body.enabled) != bool(cfg.get("ota_enabled")):
            cfg.set("ota_enabled", bool(body.enabled))
            changed.append("enabled")
        if body.manifestUrl is not None:
            url = body.manifestUrl.strip()
            if url:
                try:
                    validate_manifest_url(url)
                except OtaError as exc:
                    raise HTTPException(status_code=400, detail=exc.message)
            if url != str(cfg.get("ota_manifest_url") or ""):
                cfg.set("ota_manifest_url", url)
                changed.append("manifestUrl")
                source_changed = True
        if body.fallbackManifestUrl is not None:
            url = body.fallbackManifestUrl.strip()
            if url:
                try:
                    validate_manifest_url(url)
                except OtaError as exc:
                    raise HTTPException(status_code=400, detail=exc.message)
            if url != str(cfg.get("ota_fallback_manifest_url") or ""):
                cfg.set("ota_fallback_manifest_url", url)
                changed.append("fallbackManifestUrl")
                source_changed = True
        if body.channel is not None:
            channel = body.channel.strip() or "stable"
            if not re.match(r"^[A-Za-z0-9._-]{1,32}$", channel):
                raise HTTPException(status_code=400, detail="更新通道格式无效")
            if channel != str(cfg.get("ota_channel") or ""):
                cfg.set("ota_channel", channel)
                changed.append("channel")
                source_changed = True
        if body.intervalMinutes is not None:
            if not 1 <= body.intervalMinutes <= 1440:
                raise HTTPException(status_code=400, detail="检查间隔需在 1~1440 分钟之间")
            if body.intervalMinutes != int(cfg.get("ota_interval_minutes") or 10):
                cfg.set("ota_interval_minutes", body.intervalMinutes)
                changed.append("intervalMinutes")
        if body.autoApply is not None and bool(body.autoApply) != bool(cfg.get("ota_auto_apply", True)):
            cfg.set("ota_auto_apply", bool(body.autoApply))
            changed.append("autoApply")
        if body.publicKey is not None:
            key = body.publicKey.strip()
            if key:
                try:
                    validate_public_key(key)
                except OtaError as exc:
                    raise HTTPException(status_code=400, detail=exc.message)
            if key != str(cfg.get("ota_public_key") or ""):
                cfg.set("ota_public_key", key)
                changed.append("publicKey")
                source_changed = True
        if source_changed:
            cfg.set("ota_state", {})
        if changed:
            ota.wake()
        return {"ok": True, "ota": ota.status(), "settings": settings_public(request),
                "changed": changed}

    @app.post("/api/ota/check")
    async def ota_check(session: dict = Depends(require_admin)):
        try:
            result = await ota.check()
        except OtaError as exc:
            raise HTTPException(status_code=exc.status_code, detail=exc.message)
        return {"ok": True, "ota": result}

    @app.post("/api/ota/download")
    async def ota_download(body: OtaDownloadBody, session: dict = Depends(require_admin)):
        try:
            result = await ota.download(body.target)
        except OtaError as exc:
            raise HTTPException(status_code=exc.status_code, detail=exc.message)
        return {"ok": True, "ota": result}

    @app.post("/api/ota/stage")
    async def ota_stage(session: dict = Depends(require_admin)):
        try:
            result = await ota.stage_server()
        except OtaError as exc:
            raise HTTPException(status_code=exc.status_code, detail=exc.message)
        return {"ok": True, "ota": result}

    @app.post("/api/ota/apply")
    async def ota_apply(session: dict = Depends(require_admin)):
        try:
            result = await ota.apply_server(session["username"])
        except OtaError as exc:
            raise HTTPException(status_code=exc.status_code, detail=exc.message)
        return {"ok": True, "ota": result}

    @app.get("/api/updates/client/{version}.zip")
    async def client_update_package(version: str):
        path = ota.current_client_package(version)
        if path is None:
            raise HTTPException(status_code=404, detail="更新包不存在")
        return FileResponse(path, media_type="application/zip", filename=path.name,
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
            if conn.client_update:
                try:
                    await send_client_update(conn)
                except Exception:
                    log.exception("failed to offer initial update to device %s", conn.device_id)
            while True:
                msg = await ws.receive_json()
                if not isinstance(msg, dict):
                    continue
                conn.last_seen = time.monotonic()
                try:
                    await rt.handle_device_message(conn, msg)
                except Exception:
                    log.exception("failed handling device message %s", msg.get("type"))
        except WebSocketDisconnect as exc:
            # Keep the close code in the server log: it distinguishes a normal
            # network loss (1001/1006) from the server's own timeout close.
            if conn is not None:
                log.info("device %s websocket closed code=%s", conn.device_id,
                         getattr(exc, "code", None))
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
