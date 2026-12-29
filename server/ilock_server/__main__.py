"""Run the iLock server: ``python -m ilock_server``."""

from __future__ import annotations

import argparse
import logging
import os
import socket
import threading
import time
import webbrowser


def main() -> None:
    parser = argparse.ArgumentParser(description="iLock 教室一体机管理系统 - 服务端")
    parser.add_argument("--host", default=os.environ.get("ILOCK_HOST", "0.0.0.0"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("ILOCK_PORT", "8000")))
    parser.add_argument("--data-dir", default=os.environ.get("ILOCK_DATA_DIR") or None)
    parser.add_argument("--downloads-dir", default=os.environ.get("ILOCK_DOWNLOADS_DIR") or None)
    parser.add_argument("--open-browser", action="store_true", help="启动后自动打开管理面板")
    parser.add_argument("--reload", action="store_true", help="开发模式：代码变化自动重载")
    args = parser.parse_args()
    # The reload worker re-creates the app through uvicorn's factory; passing
    # the real HTTP port through the environment keeps advertised discovery
    # URLs correct in both modes.
    os.environ["ILOCK_PORT"] = str(args.port)

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    if args.data_dir:
        os.environ["ILOCK_DATA_DIR"] = args.data_dir
    if args.downloads_dir:
        os.environ["ILOCK_DOWNLOADS_DIR"] = args.downloads_dir

    import uvicorn

    if args.reload:
        uvicorn.run("ilock_server.api:create_app", factory=True, host=args.host, port=args.port,
                    reload=True, log_level="info")
        return

    from .api import create_app, local_ipv4_addresses

    app = create_app(http_port=args.port)
    print("\n" + "=" * 64)
    print("  iLock 教室一体机管理系统 已启动")
    print(f"  管理面板（本机）： http://127.0.0.1:{args.port}/")
    for ip in local_ipv4_addresses():
        print(f"  管理面板（局域网）： http://{ip}:{args.port}/")
    print("=" * 64 + "\n", flush=True)
    if args.open_browser:
        url = f"http://127.0.0.1:{args.port}/"

        def _open_when_ready() -> None:
            for _ in range(75):
                try:
                    with socket.create_connection(("127.0.0.1", args.port), timeout=0.3):
                        break
                except OSError:
                    time.sleep(0.2)
            try:
                webbrowser.open(url)
            except Exception:
                pass

        threading.Thread(target=_open_when_ready, name="open-admin-browser", daemon=True).start()
    try:
        socket.getaddrinfo("127.0.0.1", args.port)
    except Exception:
        pass
    # The application-level heartbeat/ticker owns offline detection, which the
    # admin can raise up to 7200 s. Uvicorn's protocol-level ping used to close
    # connections after ~55 s (25 s interval + 30 s pong timeout), which made
    # every larger offline timeout ineffective and produced constant offline
    # alarms. Disable that independent timeout and let the ticker/agent
    # heartbeats decide; otherwise the effective offline timeout is capped.
    uvicorn.run(app, host=args.host, port=args.port, log_level="info", ws_ping_interval=None,
                ws_ping_timeout=None)


if __name__ == "__main__":
    main()
