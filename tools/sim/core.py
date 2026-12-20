"""Reusable simulation core for iLock server load / business-flow tests.

A ``Scenario`` runs a real ``ilock_server`` subprocess (unless an external URL
is given), an admin session (HTTP + /ws/admin) and N fake student agents that
speak the same WebSocket protocol as ``iLockAgent.exe``.

Run through ``tools/sim/loadtest.py`` with the server's virtualenv Python:

    server\\.venv\\Scripts\\python.exe tools\\sim\\loadtest.py --scenario full
"""

from __future__ import annotations

import asyncio
import base64
import ctypes
import json
import os
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

import httpx
from websockets.asyncio.client import connect as ws_connect
from websockets.exceptions import ConnectionClosed

ROOT = Path(__file__).resolve().parents[2]
SERVER_DIR = ROOT / "server"
SERVER_VENV_PY = SERVER_DIR / ".venv" / "Scripts" / "python.exe"


def free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


# --------------------------------------------------------------------------
# Windows process sampling (CPU seconds + working set), no extra dependency.
# --------------------------------------------------------------------------
class _FILETIME(ctypes.Structure):
    _fields_ = [("low", ctypes.c_uint32), ("high", ctypes.c_uint32)]


class _PROCESS_MEMORY_COUNTERS_EX(ctypes.Structure):
    _fields_ = [
        ("cb", ctypes.c_uint32),
        ("PageFaultCount", ctypes.c_uint32),
        ("PeakWorkingSetSize", ctypes.c_size_t),
        ("WorkingSetSize", ctypes.c_size_t),
        ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
        ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
        ("PagefileUsage", ctypes.c_size_t),
        ("PeakPagefileUsage", ctypes.c_size_t),
        ("PrivateUsage", ctypes.c_size_t),
    ]


def _filetime_seconds(ft: _FILETIME) -> float:
    return (ft.high << 32 | ft.low) / 1e7


class _PROCESSENTRY32W(ctypes.Structure):
    _fields_ = [
        ("dwSize", ctypes.c_uint32),
        ("cntUsage", ctypes.c_uint32),
        ("th32ProcessID", ctypes.c_uint32),
        ("th32DefaultHeapID", ctypes.c_void_p),
        ("th32ModuleID", ctypes.c_uint32),
        ("cntThreads", ctypes.c_uint32),
        ("th32ParentProcessID", ctypes.c_uint32),
        ("pcPriClassBase", ctypes.c_long),
        ("dwFlags", ctypes.c_uint32),
        ("szExeFile", ctypes.c_wchar * 260),
    ]


def _process_table() -> list[tuple[int, int, str]]:
    """[(pid, ppid, exeName)] via Toolhelp32 (used to find venv launcher child)."""
    if sys.platform != "win32":
        return []
    try:
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CreateToolhelp32Snapshot.restype = ctypes.c_void_p
        kernel32.CreateToolhelp32Snapshot.argtypes = [ctypes.c_uint32, ctypes.c_uint32]
        snapshot = kernel32.CreateToolhelp32Snapshot(2, 0)
        if not snapshot or snapshot == ctypes.c_void_p(-1).value:
            return []
        entry = _PROCESSENTRY32W()
        entry.dwSize = ctypes.sizeof(entry)
        out: list[tuple[int, int, str]] = []
        try:
            kernel32.Process32FirstW.argtypes = [ctypes.c_void_p, ctypes.POINTER(_PROCESSENTRY32W)]
            kernel32.Process32NextW.argtypes = [ctypes.c_void_p, ctypes.POINTER(_PROCESSENTRY32W)]
            if kernel32.Process32FirstW(snapshot, ctypes.byref(entry)):
                while True:
                    out.append((int(entry.th32ProcessID), int(entry.th32ParentProcessID), str(entry.szExeFile)))
                    if not kernel32.Process32NextW(snapshot, ctypes.byref(entry)):
                        break
        finally:
            kernel32.CloseHandle(ctypes.c_void_p(snapshot))
        return out
    except Exception:
        return []


class WindowsProcessSampler:
    """Samples a Windows process tree's CPU time and working set on a thread.

    New Python venv launchers on Windows spawn the real interpreter as a child
    with the same command line, so the sampler walks python descendants from
    the launched PID (and sums them) instead of only watching the stub.
    """

    def __init__(self, pid: int, interval: float = 0.5, exe_filter: tuple[str, ...] = ("python.exe",)):
        self.pid = pid
        self.interval = interval
        self.exe_filter = tuple(e.lower() for e in exe_filter)
        self.samples: list[dict[str, float]] = []
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._kernel32 = None
        self._psapi = None
        self._handles: list[tuple[int, Any]] = []
        self._pids: list[int] = []
        if sys.platform == "win32":
            try:
                self._kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
                self._psapi = ctypes.WinDLL("psapi", use_last_error=True)
                self._kernel32.OpenProcess.restype = ctypes.c_void_p
                self._kernel32.OpenProcess.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32]
                self._kernel32.GetProcessTimes.argtypes = [
                    ctypes.c_void_p, ctypes.POINTER(_FILETIME), ctypes.POINTER(_FILETIME),
                    ctypes.POINTER(_FILETIME), ctypes.POINTER(_FILETIME),
                ]
                self._psapi.GetProcessMemoryInfo.argtypes = [
                    ctypes.c_void_p, ctypes.POINTER(_PROCESS_MEMORY_COUNTERS_EX), ctypes.c_uint32,
                ]
                self._refresh_handles()
            except Exception:
                self._handles = []

    def _refresh_handles(self) -> None:
        table = _process_table()
        children: dict[int, list[tuple[int, str]]] = {}
        names: dict[int, str] = {}
        for pid, ppid, name in table:
            children.setdefault(ppid, []).append((pid, name))
            names[pid] = name
        # Walk descendants; include root and every python.exe in the tree.
        selected: list[int] = [self.pid]
        stack = [self.pid]
        while stack:
            current = stack.pop()
            for child_pid, name in children.get(current, []):
                if name.lower() in self.exe_filter or child_pid == self.pid:
                    if child_pid not in selected:
                        selected.append(child_pid)
                stack.append(child_pid)
        self._pids = selected
        for pid in selected:
            handle = self._kernel32.OpenProcess(0x0400 | 0x0010, 0, pid)
            if handle:
                self._handles.append((pid, handle))

    @property
    def enabled(self) -> bool:
        return bool(self._handles)

    def _sample(self) -> dict[str, float] | None:
        if not self._handles:
            return None
        total_cpu = 0.0
        total_rss = 0.0
        total_private = 0.0
        alive = False
        for pid, handle in self._handles:
            created, exited, kernel, user = _FILETIME(), _FILETIME(), _FILETIME(), _FILETIME()
            if not self._kernel32.GetProcessTimes(
                handle, ctypes.byref(created), ctypes.byref(exited), ctypes.byref(kernel), ctypes.byref(user)
            ):
                continue
            counters = _PROCESS_MEMORY_COUNTERS_EX()
            counters.cb = ctypes.sizeof(counters)
            if not self._psapi.GetProcessMemoryInfo(handle, ctypes.byref(counters), counters.cb):
                continue
            alive = True
            total_cpu += _filetime_seconds(kernel) + _filetime_seconds(user)
            total_rss += float(counters.WorkingSetSize)
            total_private += float(counters.PrivateUsage)
        if not alive:
            return None
        return {"t": time.time(), "cpu": total_cpu, "rss": total_rss, "private": total_private}

    def start(self) -> None:
        if not self._handles or self._thread is not None:
            return
        self._thread = threading.Thread(target=self._run, name="ilock-proc-sampler", daemon=True)
        self._thread.start()

    def _run(self) -> None:
        while not self._stop.is_set():
            sample = self._sample()
            if sample:
                self.samples.append(sample)
            self._stop.wait(self.interval)

    def stop(self) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=3)
            self._thread = None
        try:
            if self._kernel32:
                for _pid, handle in self._handles:
                    self._kernel32.CloseHandle(ctypes.c_void_p(handle))
        except Exception:
            pass
        self._handles = []

    def mark(self) -> int:
        """Index to pass to summary() for a phase-local measurement."""
        return len(self.samples)

    def summary(self, start: int | None = None) -> dict[str, Any]:
        samples = self.samples[start:] if start is not None else self.samples
        if not samples:
            return {"available": False}
        cpu0, cpu1 = samples[0]["cpu"], samples[-1]["cpu"]
        t0, t1 = samples[0]["t"], samples[-1]["t"]
        wall = max(1e-6, t1 - t0)
        peak_cpu = 0.0
        for a, b in zip(samples, samples[1:]):
            dt = b["t"] - a["t"]
            if dt > 0:
                peak_cpu = max(peak_cpu, (b["cpu"] - a["cpu"]) / dt * 100.0)
        return {
            "available": True,
            "duration_s": round(wall, 2),
            "avg_cpu_pct": round((cpu1 - cpu0) / wall * 100.0, 2),
            "peak_cpu_pct": round(peak_cpu, 2),
            "peak_rss_mb": round(max(s["rss"] for s in samples) / 1048576, 2),
            "final_rss_mb": round(samples[-1]["rss"] / 1048576, 2),
            "peak_private_mb": round(max(s["private"] for s in samples) / 1048576, 2),
            "samples": len(samples),
        }


# --------------------------------------------------------------------------
# Server process
# --------------------------------------------------------------------------
class ServerProcess:
    def __init__(self, root: Path | None = None, python: str | None = None):
        self.root = Path(root) if root else SERVER_DIR
        self.python = python or (str(SERVER_VENV_PY) if SERVER_VENV_PY.is_file() else sys.executable)
        self.port = free_port()
        self.base = f"http://127.0.0.1:{self.port}"
        self.ws_base = f"ws://127.0.0.1:{self.port}"
        self.data_dir = Path(tempfile.mkdtemp(prefix="ilock-sim-"))
        self.log_path = self.data_dir / "server.out"
        self.proc: subprocess.Popen | None = None
        self.sampler: WindowsProcessSampler | None = None
        self._log_file = None
        self._http: httpx.AsyncClient | None = None

    @property
    def db_path(self) -> Path:
        return self.data_dir / "ilock.db"

    def db_query(self, sql: str, params: tuple = ()) -> list[sqlite3.Row]:
        conn = sqlite3.connect(f"file:{self.db_path}?mode=ro", uri=True, timeout=5)
        conn.row_factory = sqlite3.Row
        try:
            return conn.execute(sql, params).fetchall()
        finally:
            conn.close()

    async def start(self, admin_user: str = "admin", admin_password: str = "admin-pass") -> None:
        env = os.environ.copy()
        env["ILOCK_ADMIN_USER"] = admin_user
        env["ILOCK_ADMIN_PASSWORD"] = admin_password
        env["PYTHONUNBUFFERED"] = "1"
        self._log_file = open(self.log_path, "wb")
        self.proc = subprocess.Popen(
            [
                self.python, "-m", "ilock_server",
                "--host", "127.0.0.1", "--port", str(self.port),
                "--data-dir", str(self.data_dir),
            ],
            cwd=str(self.root),
            env=env,
            stdout=self._log_file,
            stderr=subprocess.STDOUT,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        self._http = httpx.AsyncClient(base_url=self.base, timeout=5)
        deadline = time.time() + 25
        while time.time() < deadline:
            if self.proc.poll() is not None:
                raise RuntimeError(f"server exited early; see {self.log_path}")
            try:
                r = await self._http.get("/api/health")
                if r.status_code == 200:
                    break
            except Exception:
                pass
            await asyncio.sleep(0.1)
        else:
            raise RuntimeError(f"server did not become ready; see {self.log_path}")
        # A venv python.exe may be a launcher that spawns the real interpreter
        # as a child; give it a moment to appear so the sampler tracks both.
        for _ in range(20):
            self.sampler = WindowsProcessSampler(self.proc.pid, interval=0.5)
            if len(self.sampler._handles) >= 2:
                break
            self.sampler.stop()
            await asyncio.sleep(0.1)
        self.sampler.start()

    def resource_summary(self, start: int | None = None) -> dict[str, Any]:
        return self.sampler.summary(start) if self.sampler else {"available": False}

    def resource_mark(self) -> int:
        return self.sampler.mark() if self.sampler else 0

    async def stop(self) -> None:
        if self.sampler:
            self.sampler.stop()
        if self._http:
            await self._http.aclose()
            self._http = None
        if self.proc and self.proc.poll() is None:
            # /T kills the launcher's child too; a plain Popen.terminate() on
            # the venv redirector can leave the real server behind on Windows.
            if sys.platform == "win32":
                try:
                    await asyncio.to_thread(
                        subprocess.run,
                        ["taskkill", "/PID", str(self.proc.pid), "/T", "/F"],
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10,
                    )
                except Exception:
                    pass
            try:
                self.proc.terminate()
            except Exception:
                pass
            try:
                self.proc.wait(timeout=8)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                try:
                    self.proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    pass
        if self._log_file:
            try:
                self._log_file.close()
            except Exception:
                pass
            self._log_file = None


# --------------------------------------------------------------------------
# Admin (HTTP + /ws/admin)
# --------------------------------------------------------------------------
class SimAdmin:
    def __init__(self, base: str, ws_base: str, username: str = "admin", password: str = "admin-pass"):
        self.base = base
        self.ws_base = ws_base
        self.username = username
        self.password = password
        self.http = httpx.AsyncClient(base_url=base, timeout=httpx.Timeout(120.0))
        self.token = ""
        self.ws = None
        self.history: list[dict] = []
        self.counts: Counter = Counter()
        self.bytes_rx = 0
        self.screen_rx: Counter = Counter()
        self.screen_bytes: Counter = Counter()
        self.devices_seen: dict[str, dict] = {}
        self.events_seen: list[dict] = []
        self.reader_task: asyncio.Task | None = None
        self._cond = asyncio.Condition()
        self.closed = False
        self.http_calls: list[dict] = []

    async def login(self) -> None:
        r = await self.http.post("/api/auth/login", json={"username": self.username, "password": self.password})
        r.raise_for_status()
        self.token = r.json()["token"]

    async def connect_ws(self) -> None:
        if not self.token:
            await self.login()
        self.ws = await ws_connect(
            f"{self.ws_base}/ws/admin?token={self.token}", max_size=None, open_timeout=15
        )
        self.reader_task = asyncio.create_task(self._read_loop())
        await self.wait_for(lambda m: m.get("type") == "ready", timeout=20)

    async def close(self) -> None:
        self.closed = True
        if self.ws:
            try:
                await self.ws.close()
            except Exception:
                pass
            self.ws = None
        if self.reader_task:
            self.reader_task.cancel()
            try:
                await self.reader_task
            except (asyncio.CancelledError, Exception):
                pass
            self.reader_task = None
        await self.http.aclose()

    async def _read_loop(self) -> None:
        try:
            async for raw in self.ws:
                self.bytes_rx += len(raw)
                try:
                    msg = json.loads(raw)
                except Exception:
                    continue
                if not isinstance(msg, dict):
                    continue
                t = msg.get("type", "?")
                self.counts[t] += 1
                if t == "screen":
                    dev = str(msg.get("deviceId"))
                    self.screen_rx[dev] += 1
                    jpeg = msg.get("jpeg")
                    self.screen_bytes[dev] += len(jpeg) if isinstance(jpeg, str) else 0
                    if not hasattr(self, "screen_last"):
                        self.screen_last = {}
                    self.screen_last[dev] = (time.time(), msg.get("w"), msg.get("h"))
                    continue
                if t == "device":
                    d = msg.get("device")
                    if isinstance(d, dict) and d.get("id"):
                        self.devices_seen[d["id"]] = d
                elif t == "event":
                    ev = msg.get("event")
                    if isinstance(ev, dict):
                        self.events_seen.append(ev)
                async with self._cond:
                    self.history.append(msg)
                    self._cond.notify_all()
        except ConnectionClosed:
            pass
        except asyncio.CancelledError:
            raise
        except Exception:
            pass

    async def mark(self) -> int:
        async with self._cond:
            return len(self.history)

    async def wait_for(self, pred: Callable[[dict], bool], timeout: float = 10.0, since: int = 0) -> dict:
        deadline = asyncio.get_running_loop().time() + timeout
        i = since
        while True:
            while i < len(self.history):
                if pred(self.history[i]):
                    return self.history[i]
                i += 1
            remaining = deadline - asyncio.get_running_loop().time()
            if remaining <= 0:
                raise TimeoutError(f"admin wait timed out; counts={dict(self.counts)}")
            async with self._cond:
                try:
                    await asyncio.wait_for(self._cond.wait(), min(remaining, 0.25))
                except asyncio.TimeoutError:
                    pass

    async def wait_until(self, pred: Callable[[], bool], timeout: float = 10.0, what: str = "condition") -> None:
        deadline = asyncio.get_running_loop().time() + timeout
        while True:
            if pred():
                return
            if asyncio.get_running_loop().time() >= deadline:
                raise TimeoutError(f"admin wait_until timed out: {what}")
            await asyncio.sleep(0.05)

    async def request(self, method: str, path: str, *, json_body: Any = None, params: dict | None = None,
                      expect: int | tuple[int, ...] = 200) -> tuple[int, Any, float]:
        started = time.perf_counter()
        r = await self.http.request(
            method, path, json=json_body, params=params,
            headers={"Authorization": f"Bearer {self.token}"},
        )
        elapsed = (time.perf_counter() - started) * 1000.0
        try:
            body = r.json()
        except Exception:
            body = r.text
        self.http_calls.append({"method": method, "path": path, "status": r.status_code, "ms": round(elapsed, 1)})
        expected = (expect,) if isinstance(expect, int) else expect
        if r.status_code not in expected:
            raise AssertionError(f"{method} {path} -> {r.status_code} {body!r}")
        return r.status_code, body, elapsed

    async def api(self, method: str, path: str, **kwargs) -> Any:
        _, body, _ = await self.request(method, path, **kwargs)
        return body

    async def state(self) -> dict:
        return await self.api("GET", "/api/state")

    async def devices(self) -> list[dict]:
        return (await self.api("GET", "/api/devices"))["devices"]

    async def events(self, **params) -> dict:
        return await self.api("GET", "/api/events", params=params or None)

    async def command(self, action: str, device_ids: list[str] | None, duration: float | None = None) -> dict:
        payload: dict[str, Any] = {"action": action, "deviceIds": device_ids}
        if duration is not None:
            payload["durationMinutes"] = duration
        return await self.api("POST", "/api/devices/command", json_body=payload)

    async def create_schedule(self, name: str, days: str, start: str, end: str,
                              device_ids: list[str] | None = None, enabled: bool = True) -> dict:
        return await self.api("POST", "/api/schedules", json_body={
            "name": name, "days": days, "startTime": start, "endTime": end,
            "enabled": enabled, "deviceIds": device_ids,
        })

    async def delete_schedule(self, schedule_id: int) -> dict:
        return await self.api("DELETE", f"/api/schedules/{schedule_id}")

    async def send_message(self, title: str, body: str, device_ids: list[str] | None = None,
                           level: str = "info") -> dict:
        return await self.api("POST", "/api/messages", json_body={
            "title": title, "body": body, "level": level, "deviceIds": device_ids,
        })

    async def patch_device(self, device_id: str, **body) -> dict:
        return await self.api("PATCH", f"/api/devices/{device_id}", json_body=body)

    async def delete_device(self, device_id: str) -> dict:
        return await self.api("DELETE", f"/api/devices/{device_id}")

    async def set_settings(self, **body) -> dict:
        return await self.api("PUT", "/api/settings", json_body=body)

    async def set_unlock_password(self, password: str) -> dict:
        return await self.api("PUT", "/api/unlock-password", json_body={"password": password})

    async def unlock_requests(self) -> list[dict]:
        return (await self.api("GET", "/api/unlock-requests"))["requests"]

    async def decide_request(self, event_id: int, action: str, expect: int | tuple[int, ...] = 200):
        return await self.request("POST", f"/api/unlock-requests/{event_id}", json_body={"action": action}, expect=expect)

    async def subscribe(self, ids: list[str]) -> None:
        await self._ws_send({"type": "screen:subscribe", "deviceIds": ids})

    async def unsubscribe(self, ids: list[str]) -> None:
        await self._ws_send({"type": "screen:unsubscribe", "deviceIds": ids})

    async def _ws_send(self, payload: dict) -> None:
        if self.ws is None:
            raise RuntimeError("admin ws not connected")
        await self.ws.send(json.dumps(payload, ensure_ascii=False))


# --------------------------------------------------------------------------
# Fake student agent
# --------------------------------------------------------------------------
class EnrollRejected(Exception):
    def __init__(self, msg: dict):
        super().__init__(str(msg))
        self.msg = msg


class SimDevice:
    """Behavioural clone of iLockAgent's server protocol surface."""

    def __init__(
        self,
        index: int,
        ws_base: str,
        *,
        name: str | None = None,
        machine_id: str | None = None,
        hostname: str | None = None,
        username: str = "student",
        os_info: str = "Windows 10 Pro 22H2",
        version: str = "0.1.0",
        message_ack: bool = True,
        ack_delay: float = 0.01,
        auto_state: bool = True,
        report_delay: float = 1.5,
        heartbeat: float = 15.0,
        respond_to_ping: bool = True,
        simulate_power: bool = True,
        frame_bytes: int = 4096,
        frame_prefix: bytes = b"",
        local_ips: list[str] | None = None,
    ):
        self.index = index
        self.ws_base = ws_base
        self.name = name or f"模拟学生机-{index:03d}"
        self.machine_id = machine_id or f"SIM-MACHINE-{index:04d}-{uuid.uuid4().hex[:8]}"
        self.hostname = hostname or f"PC-{index:03d}"
        self.username = username
        self.os_info = os_info
        self.version = version
        self.message_ack = message_ack
        self.ack_delay = ack_delay
        self.auto_state = auto_state
        self.report_delay = report_delay
        self.heartbeat = heartbeat
        self.respond_to_ping = respond_to_ping
        self.simulate_power = simulate_power
        self.frame_bytes = frame_bytes
        self._frame_prefix = frame_prefix or f"frame-{index:04d}-".encode()
        self.local_ips = list(local_ips) if local_ips is not None else [
            f"10.0.{index // 250}.{index % 250 + 1}",
            f"192.168.10.{index % 250 + 1}",
        ]

        self.device_id = ""
        self.secret = ""
        self.ws = None
        self.connected = False
        self.welcome: dict = {}
        self.config: dict = {}
        self.lock_state: dict = {}
        self.lock_history: list[tuple[float, dict]] = []
        self.configs_received = 0
        self.lock_messages = 0
        self.messages: list[dict] = []
        self.message_ids: list[int] = []
        self.acks_sent: list[int] = []
        self.commands: list[dict] = []
        self.pings = 0
        self.timeouts = 0
        self.blocked: list[dict] = []
        self.errors: list[dict] = []
        self.screen_starts: list[dict] = []
        self.screen_stops = 0
        self.screen_active = False
        self.screen_frames_sent = 0
        self.reported_state: tuple[bool | None, str] | None = None
        self.state_reports_sent = 0
        self.connect_count = 0
        self.close_info: dict = {}
        self.powered_off = False
        self.last_error: dict | None = None

        self._reader_task: asyncio.Task | None = None
        self._heartbeat_task: asyncio.Task | None = None
        self._report_task: asyncio.Task | None = None
        self._report_timer_active = False
        self._screen_task: asyncio.Task | None = None
        self._send_lock = asyncio.Lock()
        self._cond = asyncio.Condition()
        self._closed = asyncio.Event()
        self._closed.set()
        self._pending: dict[str, asyncio.Future] = {}
        self._decisions: dict[str, dict] = {}
        self._frame_b64: str | None = None

    # ------------------------------------------------------------ connection
    def _hello(self, *, device_id: str, secret: str) -> dict:
        hello = {
            "type": "hello",
            "deviceId": device_id,
            "secret": secret,
            "machineId": self.machine_id,
            "name": self.name,
            "hostname": self.hostname,
            "username": self.username,
            "os": self.os_info,
            "version": self.version,
            "ips": list(self.local_ips),
            "info": {"screens": 1, "ramMB": 4096, "cpu": "fake"},
        }
        if self.message_ack:
            hello["messageAck"] = True
        return hello

    async def open(self, *, device_id: str | None = None, secret: str | None = None,
                   machine_id: str | None = None, name: str | None = None) -> dict:
        if device_id is not None:
            self.device_id = device_id
        if secret is not None:
            self.secret = secret
        if machine_id is not None:
            self.machine_id = machine_id
        if name is not None:
            self.name = name
        self.ws = await ws_connect(
            f"{self.ws_base}/ws/client", max_size=None, open_timeout=20, ping_interval=None
        )
        self._closed = asyncio.Event()
        self._send_lock = asyncio.Lock()
        await self.ws.send(json.dumps(self._hello(device_id=self.device_id, secret=self.secret), ensure_ascii=False))
        try:
            raw = await asyncio.wait_for(self.ws.recv(), timeout=20)
        except Exception as exc:
            try:
                await self.ws.close()
            except Exception:
                pass
            self.ws = None
            raise EnrollRejected({"type": "no-welcome", "error": str(exc)}) from exc
        msg = json.loads(raw)
        if msg.get("type") != "welcome":
            self.last_error = msg
            self.errors.append(msg)
            try:
                await self.ws.close()
            except Exception:
                pass
            self.ws = None
            raise EnrollRejected(msg)
        self.welcome = msg
        self.device_id = str(msg.get("deviceId") or self.device_id)
        if msg.get("secret"):
            self.secret = str(msg["secret"])
        self.config = msg.get("config") or {}
        self.lock_state = msg.get("state") or {}
        self.lock_history.append((time.time(), self.lock_state))
        self.connected = True
        self.connect_count += 1
        self.powered_off = False
        self._reader_task = asyncio.create_task(self._read_loop(), name=f"reader-{self.index}")
        self._heartbeat_task = asyncio.create_task(self._heartbeat_loop(), name=f"heartbeat-{self.index}")
        if self.auto_state:
            self._schedule_report(initial=True)
        return msg

    async def close(self, code: int = 1000) -> None:
        """Close the socket and stop helper tasks (simulates going offline)."""
        for task in (self._screen_task, self._heartbeat_task, self._report_task):
            if task is not None and not task.done():
                task.cancel()
        self._screen_task = None
        self._heartbeat_task = None
        self._report_task = None
        self._report_timer_active = False
        self.screen_active = False
        ws = self.ws
        if ws is not None:
            try:
                await ws.close(code=code)
            except Exception:
                pass
        self.connected = False
        if self._reader_task is not None:
            try:
                await asyncio.wait_for(self._reader_task, timeout=5)
            except (asyncio.CancelledError, asyncio.TimeoutError, Exception):
                self._reader_task.cancel()
            self._reader_task = None
        self.ws = None
        self._closed.set()
        for fut in self._pending.values():
            if not fut.done():
                fut.cancel()
        self._pending.clear()

    async def reconnect(self, *, valid: bool = True, use_saved_credentials: bool = True,
                        new_machine_id: bool = False) -> dict:
        """Reconnect like the agent: close current socket, hello again."""
        await self.close()
        device_id = self.device_id
        secret = self.secret
        if not valid:
            secret = "stale-" + uuid.uuid4().hex[:16]
        if not use_saved_credentials:
            device_id = ""
            secret = ""
        machine_id = self.machine_id
        if new_machine_id:
            machine_id = f"SIM-MACHINE-{self.index:04d}-{uuid.uuid4().hex[:8]}"
        return await self.open(device_id=device_id, secret=secret, machine_id=machine_id)

    async def _read_loop(self) -> None:
        ws = self.ws
        try:
            async for raw in ws:
                try:
                    msg = json.loads(raw)
                except Exception:
                    continue
                if isinstance(msg, dict):
                    await self._handle(msg)
        except ConnectionClosed as exc:
            self.close_info = {"code": getattr(exc.rcvd, "code", None), "reason": getattr(exc.rcvd, "reason", None)}
        except asyncio.CancelledError:
            raise
        except Exception:
            pass
        finally:
            self.connected = False
            self._closed.set()
            async with self._cond:
                self._cond.notify_all()

    async def _heartbeat_loop(self) -> None:
        try:
            while self.connected:
                await asyncio.sleep(max(0.05, self.heartbeat))
                if not self.connected:
                    break
                await self.send({"type": "heartbeat", "ts": int(time.time() * 1000)})
        except asyncio.CancelledError:
            raise
        except Exception:
            pass

    def _schedule_report(self, *, initial: bool = False) -> None:
        if not self.auto_state or not self.connected:
            return
        reason = str(self.lock_state.get("source") or "none")
        state = (bool(self.lock_state.get("locked")), reason)
        if self._report_timer_active:
            return
        if not initial and self.reported_state == state:
            return
        self._report_timer_active = True
        self._report_task = asyncio.create_task(self._report_after_delay(), name=f"report-{self.index}")

    async def _report_after_delay(self) -> None:
        try:
            await asyncio.sleep(self.report_delay)
            self._report_timer_active = False
            if not self.connected:
                return
            reason = str(self.lock_state.get("source") or "none")
            locked = bool(self.lock_state.get("locked"))
            if self.reported_state == (locked, reason):
                return
            if await self.send({"type": "state", "locked": locked, "reason": reason}):
                self.reported_state = (locked, reason)
                self.state_reports_sent += 1
        except asyncio.CancelledError:
            self._report_timer_active = False
            raise
        except Exception:
            self._report_timer_active = False

    async def _handle(self, msg: dict) -> None:
        t = msg.get("type")
        if t == "lock":
            state = msg.get("state") or {}
            self.lock_state = state
            self.lock_messages += 1
            self.lock_history.append((time.time(), state))
            self._schedule_report()
        elif t == "config":
            self.config = msg.get("config") or self.config
            self.configs_received += 1
        elif t == "message":
            self.messages.append(msg)
            mid = msg.get("id")
            if isinstance(mid, int):
                self.message_ids.append(mid)
            if self.message_ack and isinstance(mid, int):
                asyncio.create_task(self._ack_message(mid))
        elif t == "command":
            self.commands.append(msg)
            action = msg.get("action")
            if action in ("lock", "unlock"):
                self._schedule_report()
            elif action in ("shutdown", "restart") and self.simulate_power:
                asyncio.create_task(self._power_off())
        elif t == "screen:start":
            self.screen_starts.append(msg)
            self.screen_active = True
            self._start_frames(msg)
        elif t == "screen:stop":
            self.screen_stops += 1
            self.screen_active = False
            self._stop_frames()
        elif t == "ping":
            self.pings += 1
            if self.respond_to_ping and self.connected:
                asyncio.create_task(self._pong())
        elif t == "timeout":
            self.timeouts += 1
        elif t == "blocked":
            self.blocked.append(msg)
        elif t == "error":
            self.errors.append(msg)
        elif t in ("unlock:result", "unlock:verify:result", "unlock:request:result", "unlock:accident:result"):
            rid = str(msg.get("requestId") or "")
            fut = self._pending.get(rid)
            if fut is not None and not fut.done():
                fut.set_result(msg)
        elif t == "unlock:request:decision":
            rid = str(msg.get("requestId") or "")
            self._decisions[rid] = msg
            fut = self._pending.get(rid)
            if fut is not None and not fut.done():
                fut.set_result(msg)
        async with self._cond:
            self._cond.notify_all()

    async def _pong(self) -> None:
        # The fixed agent answers the server's application-level ping with a
        # heartbeat so last_seen refreshes before the offline timeout.
        try:
            await self.send({"type": "heartbeat", "ts": int(time.time() * 1000)})
        except Exception:
            pass

    async def _ack_message(self, mid: int) -> None:
        try:
            if self.ack_delay:
                await asyncio.sleep(self.ack_delay)
            if await self.send({"type": "message:ack", "ids": [mid]}):
                self.acks_sent.append(mid)
        except Exception:
            pass

    async def _power_off(self) -> None:
        try:
            await asyncio.sleep(0.4)
            self.powered_off = True
            await self.close()
        except Exception:
            pass

    def _start_frames(self, msg: dict) -> None:
        self._stop_frames()
        self._screen_task = asyncio.create_task(self._frame_loop(msg), name=f"screen-{self.index}")

    def _stop_frames(self) -> None:
        if self._screen_task is not None and not self._screen_task.done():
            self._screen_task.cancel()
        self._screen_task = None

    def _frame(self) -> str:
        if self._frame_b64 is None:
            raw = (self._frame_prefix + bytes([self.index % 251])).ljust(
                max(32, self.frame_bytes), b"f"
            )
            self._frame_b64 = base64.b64encode(raw).decode("ascii")
        return self._frame_b64

    async def _frame_loop(self, start_msg: dict) -> None:
        interval = max(0.05, float(start_msg.get("intervalMs", 1500)) / 1000.0)
        try:
            while self.connected and self.screen_active:
                await self.send({
                    "type": "screen",
                    "jpeg": self._frame(),
                    "w": 480,
                    "h": 270,
                    "ts": now_iso(),
                })
                self.screen_frames_sent += 1
                await asyncio.sleep(interval)
        except asyncio.CancelledError:
            raise
        except Exception:
            pass

    async def send(self, payload: dict) -> bool:
        if not self.connected or self.ws is None:
            return False
        text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        try:
            async with self._send_lock:
                await self.ws.send(text)
            return True
        except Exception:
            return False

    async def _wait_result(self, payload: dict, timeout: float = 10.0) -> dict:
        rid = str(payload.get("requestId") or uuid.uuid4().hex)
        payload["requestId"] = rid
        fut: asyncio.Future = asyncio.get_running_loop().create_future()
        self._pending[rid] = fut
        if not await self.send(payload):
            self._pending.pop(rid, None)
            return {"ok": False, "error": "send failed"}
        try:
            return await asyncio.wait_for(fut, timeout)
        except asyncio.TimeoutError:
            return {"ok": False, "error": "timeout"}
        finally:
            self._pending.pop(rid, None)

    async def unlock_attempt(self, password: str, timeout: float = 10.0) -> dict:
        return await self._wait_result({"type": "unlock:attempt", "password": password}, timeout)

    async def unlock_verify(self, password: str, timeout: float = 10.0) -> dict:
        return await self._wait_result({"type": "unlock:verify", "password": password}, timeout)

    async def unlock_request(self, reason: str = "", timeout: float = 10.0) -> tuple[dict, str]:
        rid = uuid.uuid4().hex
        res = await self._wait_result({"type": "unlock:request", "reason": reason, "requestId": rid}, timeout)
        return res, rid

    async def wait_decision(self, request_id: str, timeout: float = 10.0) -> dict:
        if request_id in self._decisions:
            return self._decisions[request_id]
        fut: asyncio.Future = asyncio.get_running_loop().create_future()
        self._pending[request_id] = fut
        try:
            return await asyncio.wait_for(fut, timeout)
        except asyncio.TimeoutError:
            return {"type": "unlock:request:decision", "timeout": True, "requestId": request_id}
        finally:
            self._pending.pop(request_id, None)

    async def send_state(self, locked: bool, reason: str = "schedule") -> None:
        await self.send({"type": "state", "locked": locked, "reason": reason})
        self.reported_state = (locked, reason)
        self.state_reports_sent += 1

    async def report_ips(self, ips: list[str]) -> None:
        self.local_ips = list(ips)
        await self.send({"type": "ips", "ips": list(ips)})

    async def await_lock(self, locked: bool, timeout: float = 10.0, after: float = 0.0) -> dict:
        deadline = asyncio.get_running_loop().time() + timeout
        while True:
            if bool(self.lock_state.get("locked")) == locked:
                if not after:
                    return self.lock_state
            if self.lock_history and self.lock_history[-1][0] > after and bool(self.lock_history[-1][1].get("locked")) == locked:
                return self.lock_history[-1][1]
            remaining = deadline - asyncio.get_running_loop().time()
            if remaining <= 0:
                raise TimeoutError(f"device {self.index} never became locked={locked}")
            await asyncio.sleep(0.02)

    async def await_closed(self, timeout: float = 10.0) -> None:
        await asyncio.wait_for(self._closed.wait(), timeout)

    async def ack_all(self, ids: list[int] | None = None) -> None:
        ids = ids if ids is not None else list(self.message_ids)
        if ids:
            await self.send({"type": "message:ack", "ids": ids})
