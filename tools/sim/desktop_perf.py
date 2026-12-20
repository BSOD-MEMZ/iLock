"""Measure the helper-process cost of the on-demand Electron UI on Windows.

These are the helpers the lock screen uses:
  * network status PowerShell (spawned on lock-screen open and every 60 s),
  * SMTC poller PowerShell (stays alive while the lock screen is open),
  * SMTC command PowerShell (lazy: only while a media control is used),
  * notification-app registry query (reg.exe, every 5 s while toasts exist).
"""

from __future__ import annotations

import json
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import core  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
SMTC_PS1 = ROOT / "client" / "src" / "main" / "smtc.ps1"

NETWORK_SCRIPT = "; ".join([
    "$ErrorActionPreference='SilentlyContinue'",
    "[Windows.Networking.Connectivity.NetworkInformation, Windows.Networking.Connectivity, ContentType=WindowsRuntime] | Out-Null",
    "$p=[Windows.Networking.Connectivity.NetworkInformation]::GetInternetConnectionProfile()",
    "if($null -eq $p){ @{connected=$false}|ConvertTo-Json -Compress; exit }",
    "$level=0; try { $level=[int]$p.GetNetworkConnectivityLevel() } catch {}",
    "$sig=0; try { $v=$p.GetSignalBars(); if($null -ne $v){ $sig=[int]$v } } catch {}",
    "$ifType=0; try { $ifType=[int]$p.NetworkAdapter.IanaInterfaceType } catch {}",
    "@{connected=$true; internet=($level -eq 3); wlan=[bool]$p.IsWlanConnectionProfile; signal=$sig; ifType=$ifType} | ConvertTo-Json -Compress",
])


def measure_proc(args, *, seconds: float = 0.0, stdin_data: bytes | None = None, timeout: float = 30.0,
                 warmup: float = 0.0, interval: float = 0.2) -> dict:
    started = time.perf_counter()
    proc = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if warmup > 0:
        time.sleep(warmup)
    sampler = core.WindowsProcessSampler(proc.pid, interval=interval, exe_filter=("powershell.exe",))
    sampler.start()
    try:
        if seconds > 0:
            time.sleep(seconds)
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
        else:
            try:
                proc.communicate(input=stdin_data, timeout=timeout)
            except subprocess.TimeoutExpired:
                proc.kill()
    finally:
        duration = time.perf_counter() - started
        sampler.stop()
    summary = sampler.summary()
    summary["wall_s"] = round(duration, 2)
    if warmup > 0:
        summary["warmup_s"] = warmup
    return summary


def main() -> None:
    results = {}
    print("network status query (spawned when the lock screen opens and every 60 s):")
    for i in range(3):
        r = measure_proc(["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                          "-Command", NETWORK_SCRIPT], interval=0.02)
        results[f"network_query_{i}"] = r
        print(" ", json.dumps(r, ensure_ascii=False))

    print("SMTC poller, process lifetime including startup (alive for the whole lock period):")
    poll_args = ["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                 "-File", str(SMTC_PS1), "-Mode", "poll", "-ParentPid", str(__import__("os").getpid())]
    r = measure_proc(poll_args, seconds=12.0)
    results["smtc_poll_startup"] = r
    print(" ", json.dumps(r, ensure_ascii=False))

    print("SMTC poller, steady state after 3 s warmup:")
    r = measure_proc(poll_args, seconds=8.0, warmup=3.0)
    results["smtc_poll_steady"] = r
    print(" ", json.dumps(r, ensure_ascii=False))

    print("SMTC command helper (lazy; only while a media control is used):")
    r = measure_proc(["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                      "-File", str(SMTC_PS1), "-Mode", "command"],
                     seconds=8.0, warmup=3.0)
    results["smtc_command_steady"] = r
    print(" ", json.dumps(r, ensure_ascii=False))

    print("reg.exe query for notification app ids:")
    for i in range(2):
        r = measure_proc(["reg.exe", "query",
                          r"HKCU\Software\Microsoft\Windows\CurrentVersion\Notifications\Settings", "/s"],
                         timeout=20, interval=0.02)
        results[f"reg_query_{i}"] = r
        print(" ", json.dumps(r, ensure_ascii=False))

    out = ROOT / "tools" / "sim" / "desktop-perf.json"
    out.write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
    print("written", out)


if __name__ == "__main__":
    main()
