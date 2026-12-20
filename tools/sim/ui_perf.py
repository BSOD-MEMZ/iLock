"""Measure the real Electron lock-screen process tree on Windows.

Copies the on-demand UI sources to a temp directory, redirects its userData
there (the packaged app otherwise uses the real %APPDATA%\\iLockClient), runs
it against tools/sim/mock_agent_pipe.js and samples the Electron + PowerShell
helper processes while a locked screen is displayed.

Run with the server virtualenv Python (needs Node on PATH):

    server\\.venv\\Scripts\\python.exe tools\\sim\\ui_perf.py
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import core  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
ELECTRON = ROOT / "client" / "node_modules" / "electron" / "dist" / "electron.exe"
MOCK = Path(__file__).resolve().parent / "mock_agent_pipe.js"


def prepare_app() -> Path:
    app_dir = Path(tempfile.mkdtemp(prefix="ilock-ui-perf-"))
    shutil.copy2(ROOT / "client" / "package.json", app_dir / "package.json")
    shutil.copytree(ROOT / "client" / "src", app_dir / "src")
    ui = app_dir / "src" / "main" / "ui.js"
    text = ui.read_text(encoding="utf-8")
    text = text.replace(
        'app.setPath("userData", path.join(app.getPath("appData"), "iLockClient"));',
        'app.setPath("userData", process.env.ILOCK_UI_USER_DATA || path.join(app.getPath("appData"), "iLockClient"));',
    )
    text = text.replace(
        'const DATA_DIR = path.join(app.getPath("appData"), "iLockClient");',
        "const DATA_DIR = app.getPath(\"userData\");",
    )
    ui.write_text(text, encoding="utf-8")
    return app_dir


def process_tree_summary(root_pid: int) -> list[dict]:
    table = core._process_table()
    children: dict[int, list[tuple[int, str]]] = {}
    names: dict[int, str] = {}
    for pid, ppid, name in table:
        children.setdefault(ppid, []).append((pid, name))
        names[pid] = name
    selected: list[tuple[int, str]] = []
    stack = [root_pid]
    while stack:
        current = stack.pop()
        for pid, name in children.get(current, []):
            selected.append((pid, name))
            stack.append(pid)
    selected = [(root_pid, names.get(root_pid, "?"))] + selected
    if not selected:
        return []
    pid_list = ",".join(str(pid) for pid, _ in selected)
    script = (
        f"$ids=@({pid_list}); "
        "Get-CimInstance Win32_Process | Where-Object { $ids -contains $_.ProcessId } | "
        "ForEach-Object { $p = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue; "
        "[pscustomobject]@{ Id=$_.ProcessId; Name=$_.Name; CommandLine=$_.CommandLine; "
        "WorkingSet64=($p.WorkingSet64); CPU=($p.CPU) } } | ConvertTo-Json -Compress"
    )
    try:
        out = subprocess.run(
            ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script],
            capture_output=True, text=True, timeout=30, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        ).stdout.strip()
        data = json.loads(out) if out else []
        if isinstance(data, dict):
            data = [data]
        return data
    except Exception:
        return []


def role_of(entry: dict, root_pid: int) -> str:
    cmd = str(entry.get("CommandLine") or "")
    if entry.get("Id") == root_pid and "--type=" not in cmd:
        return "main"
    for role in ("renderer", "gpu-process", "utility", "crashpad-handler", "zygote"):
        if f"--type={role}" in cmd:
            return role
    if str(entry.get("Name") or "").lower() == "powershell.exe":
        return "powershell-helper"
    return str(entry.get("Name") or "?")


def per_process_cpu(before: list[dict], after: list[dict], root_pid: int, seconds: float) -> list[dict]:
    before_by_id = {int(p.get("Id")): p for p in before}
    rows = []
    for p in after:
        pid = int(p.get("Id"))
        start = before_by_id.get(pid)
        if not start:
            continue
        try:
            delta = float(p.get("CPU") or 0) - float(start.get("CPU") or 0)
        except Exception:
            delta = 0.0
        rows.append({
            "id": pid,
            "role": role_of(p, root_pid),
            "name": p.get("Name"),
            "cpu_seconds": round(delta, 3),
            "cpu_pct_of_core": round(delta / max(0.1, seconds) * 100, 1),
            "rss_mb": round(float(p.get("WorkingSet64") or 0) / 1048576, 1),
        })
    rows.sort(key=lambda r: r["cpu_seconds"], reverse=True)
    return rows


def main() -> None:
    # Defaults measure the steady lock-screen state (the first ~10 s after
    # Electron launch is a startup burst; pass --warmup 8 --sample 10 to see it).
    warmup = 15.0
    sample_seconds = 12.0
    if "--warmup" in sys.argv:
        warmup = float(sys.argv[sys.argv.index("--warmup") + 1])
    if "--sample" in sys.argv:
        sample_seconds = float(sys.argv[sys.argv.index("--sample") + 1])
    if not ELECTRON.is_file():
        raise SystemExit(f"Electron runtime not found: {ELECTRON}")
    app_dir = prepare_app()
    user_data = Path(tempfile.mkdtemp(prefix="ilock-ui-data-"))
    env = os.environ.copy()
    # The harness environment may force Electron into plain-Node mode.
    env.pop("ELECTRON_RUN_AS_NODE", None)
    env["ILOCK_UI_USER_DATA"] = str(user_data)
    env["APPDATA"] = str(user_data)  # agent-independent helper data, harmless if ignored
    mock_log = user_data / "mock-agent.log"
    mock = subprocess.Popen(
        ["node", str(MOCK)], stdout=open(mock_log, "wb"), stderr=subprocess.STDOUT,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    time.sleep(0.6)
    electron_log = user_data / "electron.log"
    log_file = open(electron_log, "wb")
    proc = subprocess.Popen(
        [str(ELECTRON), str(app_dir), "--no-sandbox"],
        env=env, stdout=log_file, stderr=subprocess.STDOUT,
    )
    result = {}
    try:
        # Wait for the lock window, media poller and renderer to come up.
        time.sleep(warmup)
        result["processes_at_start"] = process_tree_summary(proc.pid)
        sampler = core.WindowsProcessSampler(
            proc.pid, interval=0.5, exe_filter=("electron.exe", "powershell.exe", "iLockClient.exe"),
        )
        sampler.start()
        time.sleep(sample_seconds)
        sampler.stop()
        result["sample"] = sampler.summary()
        result["processes_at_end"] = process_tree_summary(proc.pid)
        result["per_process"] = per_process_cpu(
            result["processes_at_start"], result["processes_at_end"], proc.pid, sample_seconds
        )
    finally:
        if sys.platform == "win32":
            subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
        try:
            proc.wait(timeout=8)
        except Exception:
            pass
        mock.terminate()
        try:
            mock.wait(timeout=5)
        except Exception:
            pass
        log_file.close()
        result["electron_log_tail"] = electron_log.read_text(encoding="utf-8", errors="replace")[-2000:]
    out = ROOT / "tools" / "sim" / "ui-perf.json"
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    print("written", out)


if __name__ == "__main__":
    main()
