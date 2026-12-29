"""Measure the real C++ iLockAgent on this machine (idle vs screen streaming).

Starts a throw-away server, runs client/agent/bin/iLockAgent.exe with a temp
APPDATA + bootstrap.json and no UI executable, then subscribes to its screen
from a simulated admin. This checks the resident agent's actual memory/CPU.
"""

from __future__ import annotations

import asyncio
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
AGENT = ROOT / "client" / "agent" / "bin" / "iLockAgent.exe"


async def main() -> None:
    server = core.ServerProcess()
    await server.start()
    admin = core.SimAdmin(server.base, server.ws_base)
    await admin.login()
    await admin.connect_ws()
    temp = Path(tempfile.mkdtemp(prefix="ilock-real-agent-"))
    exe = temp / "iLockAgent.exe"
    shutil.copy2(AGENT, exe)
    (temp / "bootstrap.json").write_text(json.dumps({
        "serverUrl": server.base, "deviceName": "RealAgentPerf",
    }), encoding="utf-8")
    env = os.environ.copy()
    env["APPDATA"] = str(temp)
    env["ILOCK_UI_EXE"] = str(temp / "missing-ui.exe")
    env["ILOCK_SHELL_GUARD"] = "0"
    agent = subprocess.Popen([str(exe)], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    results = {"exe": str(exe)}
    try:
        dev = None
        for _ in range(100):
            for d in await admin.devices():
                if d.get("name") == "RealAgentPerf":
                    dev = d
                    break
            if dev:
                break
            await asyncio.sleep(0.1)
        if not dev:
            raise RuntimeError("real agent did not register")
        results["device_id"] = dev["id"]
        results["welcome_online"] = dev["online"]

        # Idle (heartbeats / server pings only).
        await asyncio.sleep(4)
        sampler = core.WindowsProcessSampler(agent.pid, interval=0.5, exe_filter=("iLockAgent.exe",))
        sampler.start()
        await asyncio.sleep(10)
        sampler.stop()
        results["idle"] = sampler.summary()

        # Screen streaming at default settings (1.5 s interval, 480 width).
        admin.counts.clear()
        admin.screen_rx.clear()
        admin.screen_bytes.clear()
        await admin.subscribe([dev["id"]])
        await asyncio.sleep(1.0)
        sampler = core.WindowsProcessSampler(agent.pid, interval=0.5, exe_filter=("iLockAgent.exe",))
        sampler.start()
        await asyncio.sleep(10)
        sampler.stop()
        results["streaming"] = sampler.summary()
        results["frames_received"] = admin.screen_rx[dev["id"]]
        results["frame_bytes_total"] = admin.screen_bytes[dev["id"]]
        results["frame_count"] = admin.counts.get("screen", 0)
        await admin.unsubscribe([dev["id"]])
        await asyncio.sleep(1)
        results["server"] = server.resource_summary()
    finally:
        if sys.platform == "win32":
            subprocess.run(["taskkill", "/PID", str(agent.pid), "/T", "/F"],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
        try:
            agent.wait(timeout=5)
        except Exception:
            pass
        await admin.close()
        await server.stop()
    out = ROOT / "tools" / "sim" / "real-agent-perf.json"
    out.write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(results, ensure_ascii=False, indent=2))
    print("written", out)


if __name__ == "__main__":
    asyncio.run(main())
