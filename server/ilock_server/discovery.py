"""LAN discovery responder for iLock student agents.

A student agent broadcasts a small JSON datagram to UDP 47800. This module
answers with the server's stable instance id, display name and every HTTP URL
a student can use. Discovery only tells a client where this server lives; the
agent still looks up ``/api/health`` and compares ``instanceId`` before using
the address. No enrolment secret travels in either direction.
"""

from __future__ import annotations

import json
import logging
import socket
import threading
from typing import Any, Callable

DISCOVERY_PORT = 47800
DISCOVERY_TYPE = "ilock.discover"
DISCOVERY_VERSION = 1
MAX_PACKET = 4096
MAX_NONCE = 128
MAX_URLS = 16

log = logging.getLogger("ilock.discovery")


def build_reply(packet: bytes, info_provider: Callable[[], dict[str, Any]]) -> bytes | None:
    """Return a discovery reply for a valid probe, or None for anything else."""
    if not packet or len(packet) > MAX_PACKET:
        return None
    try:
        request = json.loads(packet.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None
    if not isinstance(request, dict):
        return None
    if request.get("type") != DISCOVERY_TYPE or request.get("version") != DISCOVERY_VERSION:
        return None
    nonce = request.get("nonce")
    if not isinstance(nonce, str) or not nonce or len(nonce) > MAX_NONCE:
        return None
    try:
        info = info_provider()
    except Exception:
        log.exception("discovery info unavailable")
        return None
    server_id = str(info.get("instanceId") or "").strip()
    if not server_id:
        return None
    urls: list[str] = []
    for raw in info.get("urls") or []:
        if not isinstance(raw, str):
            continue
        url = raw.strip().rstrip("/")
        if not url.lower().startswith(("http://", "https://")):
            continue
        if len(url) > 2048 or any(ch.isspace() for ch in url):
            continue
        if url not in urls:
            urls.append(url)
        if len(urls) >= MAX_URLS:
            break
    if not urls:
        return None
    reply = {
        "type": DISCOVERY_TYPE,
        "version": DISCOVERY_VERSION,
        "nonce": nonce,
        "serverId": server_id,
        "name": str(info.get("name") or "")[:80],
        "urls": urls,
    }
    return json.dumps(reply, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


class DiscoveryResponder:
    """UDP responder run on a daemon thread for the lifetime of one app."""

    def __init__(
        self,
        port: int,
        info_provider: Callable[[], dict[str, Any]],
        bind_host: str = "0.0.0.0",
    ) -> None:
        self._requested_port = int(port)
        self._info_provider = info_provider
        self._bind_host = bind_host
        self._socket: socket.socket | None = None
        self._thread: threading.Thread | None = None
        self._stop = threading.Event()
        self.port = 0

    def start(self) -> bool:
        if self._socket is not None:
            return True
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            sock.bind((self._bind_host, self._requested_port))
        except OSError:
            # A second server (or an unrelated program) on the same computer
            # keeps working; only automatic address discovery is unavailable.
            log.warning(
                "UDP discovery port %s:%s is unavailable; automatic discovery disabled",
                self._bind_host,
                self._requested_port,
                exc_info=True,
            )
            sock.close()
            return False
        sock.settimeout(0.5)
        self._socket = sock
        self.port = sock.getsockname()[1]
        self._stop.clear()
        self._thread = threading.Thread(target=self._run, name="ilock-discovery", daemon=True)
        self._thread.start()
        log.info("UDP discovery listening on %s:%s", self._bind_host, self.port)
        return True

    def _run(self) -> None:
        sock = self._socket
        if sock is None:
            return
        while not self._stop.is_set():
            try:
                packet, address = sock.recvfrom(MAX_PACKET + 1)
            except socket.timeout:
                continue
            except OSError:
                break
            reply = build_reply(packet, self._info_provider)
            if reply is None:
                continue
            try:
                sock.sendto(reply, address)
            except OSError:
                continue

    def stop(self) -> None:
        self._stop.set()
        sock = self._socket
        self._socket = None
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass
        thread = self._thread
        self._thread = None
        if thread is not None and thread.is_alive():
            thread.join(timeout=2)
