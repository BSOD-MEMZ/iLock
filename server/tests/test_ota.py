"""OTA manifest signature, primary/fallback source and LAN download tests."""

from __future__ import annotations

import base64
import copy
import hashlib
import io
import json
import os
import threading
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx
import pytest

from ilock_server.ota import (
    OtaError,
    _download_artifact,
    _download_parts_artifact,
    canonical_manifest_payload,
    ed25519_public_key,
    ed25519_sign,
    ed25519_verify,
    validate_manifest,
    validate_manifest_url,
)


@pytest.fixture()
def server(tmp_path):
    # Reuse the real uvicorn/WebSocket server fixture from the API suite.
    from tests.test_api import LiveServer

    srv = LiveServer(tmp_path)
    try:
        yield srv
    finally:
        srv.stop()


def new_seed() -> bytes:
    return os.urandom(32)


def public_key_base64(seed: bytes) -> str:
    return base64.b64encode(ed25519_public_key(seed)).decode("ascii")


def sign_manifest(manifest: dict, seed: bytes) -> dict:
    signature = ed25519_sign(seed, canonical_manifest_payload(manifest))
    manifest["signature"] = base64.b64encode(signature).decode("ascii")
    return manifest


def artifact_entry(url: str, data: bytes, version: str) -> dict:
    return {
        "version": version,
        "url": url,
        "sha256": hashlib.sha256(data).hexdigest(),
        "size": len(data),
    }


def build_manifest(base_url: str, version: str = "9.9.9",
                   server_data: bytes = b"server-package",
                   client_data: bytes = b"client-package") -> dict:
    return {
        "schema": 1,
        "channel": "stable",
        "publishedAt": "2026-12-22T00:00:00Z",
        "server": artifact_entry(f"{base_url}/releases/server-{version}.zip", server_data, version),
        "client": artifact_entry(f"{base_url}/releases/client-{version}.zip", client_data, version),
    }


def server_zip(version: str) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("release.json", json.dumps({"version": version, "kind": "server"}))
        archive.writestr("ilock_server/__init__.py", f'__version__ = "{version}"\n')
        archive.writestr("ilock_server/__main__.py", "print('ok')\n")
        archive.writestr("ilock_server/api.py", "def create_app():\n    return None\n")
        archive.writestr("web/index.html", "<html>ok</html>")
    return buffer.getvalue()


def client_zip(version: str) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("release.json", json.dumps({"version": version, "kind": "client"}))
        archive.writestr("iLockAgent.exe", "agent")
        archive.writestr("iLockClient.exe", "client")
    return buffer.getvalue()


class FakeNetlify:
    def __init__(
        self,
        manifest: dict,
        artifacts: dict[str, bytes],
        *,
        range_support: bool = False,
        fail_paths: set[str] | None = None,
        truncate_once: set[str] | None = None,
        truncate_after: int = 0,
    ):
        self.manifest = manifest
        self.artifacts = artifacts
        self.etag = '"ota-test-etag"'
        self.range_support = range_support
        self.fail_paths = set(fail_paths or ())
        self.truncate_once = set(truncate_once or ())
        self.truncate_after = truncate_after
        self.requests: list[str] = []
        self.range_requests: list[tuple[str, int, int]] = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):  # noqa: N802
                if self.path == "/manifest.json":
                    if self.headers.get("If-None-Match") == outer.etag:
                        self.send_response(304)
                        self.end_headers()
                        return
                    body = json.dumps(outer.manifest).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("ETag", outer.etag)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                outer.requests.append(self.path)
                body = outer.artifacts.get(self.path)
                if body is None:
                    self.send_response(404)
                    self.end_headers()
                    return
                truncate = self.path in outer.truncate_once
                if truncate:
                    outer.truncate_once.remove(self.path)
                if self.path in outer.fail_paths and not truncate:
                    self.send_response(503)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                range_header = self.headers.get("Range")
                if outer.range_support and range_header:
                    unit, _, spec = range_header.partition("=")
                    start_text, sep, end_text = spec.partition("-")
                    try:
                        start = int(start_text) if start_text else 0
                        end = int(end_text) if end_text else len(body) - 1
                    except ValueError:
                        start, end = -1, -1
                    if unit.strip().lower() != "bytes" or not sep or start < 0 or start >= len(body) or end < start:
                        self.send_response(416)
                        self.send_header("Content-Range", f"bytes */{len(body)}")
                        self.end_headers()
                        return
                    end = min(end, len(body) - 1)
                    chunk = body[start:end + 1]
                    outer.range_requests.append((self.path, start, end))
                    self.send_response(206)
                    self.send_header("Content-Type", "application/zip")
                    self.send_header("Accept-Ranges", "bytes")
                    self.send_header("Content-Range", f"bytes {start}-{end}/{len(body)}")
                    self.send_header("Content-Length", str(len(chunk)))
                    self.end_headers()
                    self.wfile.write(chunk[:outer.truncate_after] if truncate else chunk)
                    if truncate:
                        self.close_connection = True
                    return
                self.send_response(200)
                self.send_header("Content-Type", "application/zip")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body[:outer.truncate_after] if truncate else body)
                if truncate:
                    self.close_connection = True

            def log_message(self, *_args):
                return

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.base_url = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)


def test_ed25519_matches_rfc8032_test_vector():
    seed = bytes.fromhex("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")
    expected_public = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"
    expected_signature = (
        "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155"
        "5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b"
    )
    public = ed25519_public_key(seed)
    assert public.hex() == expected_public
    signature = ed25519_sign(seed, b"")
    assert signature.hex() == expected_signature
    assert ed25519_verify(public, b"", signature)
    assert not ed25519_verify(public, b"changed", signature)
    tampered = bytearray(signature)
    tampered[0] ^= 1
    assert not ed25519_verify(public, b"", bytes(tampered))
    assert not ed25519_verify(public, b"", signature + b"\x00")


def test_manifest_signature_and_validation():
    seed = new_seed()
    public_key = public_key_base64(seed)
    manifest = build_manifest("https://ilock-test.netlify.app")
    sign_manifest(manifest, seed)
    raw = json.dumps(manifest).encode("utf-8")

    parsed = validate_manifest(
        raw, channel="stable", public_key=public_key,
        manifest_url="https://ilock-test.netlify.app/manifest.json",
    )
    assert parsed["server"]["version"] == "9.9.9"
    assert parsed["client"]["version"] == "9.9.9"

    # Canonical JSON keeps the signature valid regardless of field order.
    reordered = {key: manifest[key] for key in reversed(list(manifest))}
    validate_manifest(
        json.dumps(reordered).encode("utf-8"), channel="stable", public_key=public_key,
        manifest_url="https://ilock-test.netlify.app/manifest.json",
    )

    # A changed field invalidates the signature.
    tampered = copy.deepcopy(manifest)
    tampered["server"]["version"] = "0.2.1"
    with pytest.raises(OtaError) as caught:
        validate_manifest(
            json.dumps(tampered).encode("utf-8"), channel="stable", public_key=public_key,
            manifest_url="https://ilock-test.netlify.app/manifest.json",
        )
    assert caught.value.code == "invalid_signature"

    # Missing signature is rejected rather than treated as unsigned.
    unsigned = {key: value for key, value in manifest.items() if key != "signature"}
    with pytest.raises(OtaError) as caught:
        validate_manifest(
            json.dumps(unsigned).encode("utf-8"), channel="stable", public_key=public_key,
            manifest_url="https://ilock-test.netlify.app/manifest.json",
        )
    assert caught.value.code == "missing_signature"

    # Another key must not verify this manifest.
    with pytest.raises(OtaError) as caught:
        validate_manifest(
            raw, channel="stable", public_key=public_key_base64(new_seed()),
            manifest_url="https://ilock-test.netlify.app/manifest.json",
        )
    assert caught.value.code == "invalid_signature"

    # Manifest and every artifact must stay on the same HTTPS origin.
    wrong_origin = copy.deepcopy(manifest)
    wrong_origin.pop("signature")
    wrong_origin["client"]["url"] = "https://evil.example/client-9.9.9.zip"
    sign_manifest(wrong_origin, seed)
    with pytest.raises(OtaError) as caught:
        validate_manifest(
            json.dumps(wrong_origin).encode("utf-8"), channel="stable", public_key=public_key,
            manifest_url="https://ilock-test.netlify.app/manifest.json",
        )
    assert caught.value.code == "untrusted_artifact_origin"

    with pytest.raises(OtaError) as caught:
        validate_manifest_url("http://ilock-test.netlify.app/manifest.json")
    assert caught.value.code == "insecure_manifest_url"
    assert validate_manifest_url("http://127.0.0.1:1234/manifest.json")[0].startswith("http://127.0.0.1")
    # The release mirror is reached by bare IP without a certificate; the
    # manifest signature authenticates it, so HTTP is accepted for IP literals.
    assert validate_manifest_url("http://123.56.69.24/iLock/manifest.json")[1] == (
        "http", "123.56.69.24", 80)
    assert validate_manifest_url("http://[::1]:8080/manifest.json")[0].startswith("http://[::1]")
    assert validate_manifest_url("https://ilock-test.netlify.app/manifest.json")[1] == (
        "https", "ilock-test.netlify.app", 443)


def test_ota_check_download_and_lan_package(server):
    from ilock_server.security import hash_password

    def login(srv):
        r = httpx.post(f"{srv.base}/api/auth/login",
                       json={"username": "admin", "password": "admin-pass"})
        assert r.status_code == 200, r.text
        return {"Authorization": f"Bearer {r.json()['token']}"}

    server.app.state.db.execute(
        "UPDATE admins SET password_hash = ?",
        (hash_password("admin-pass"),),
    )
    headers = login(server)

    server_bytes = b"PK\x03\x04server-package-9.9.9"
    client_bytes = b"PK\x03\x04client-package-9.9.9"
    artifacts = {
        "/releases/server-9.9.9.zip": server_bytes,
        "/releases/client-9.9.9.zip": client_bytes,
    }
    fake = FakeNetlify({}, artifacts)
    try:
        seed = new_seed()
        manifest = sign_manifest(
            build_manifest(fake.base_url, "9.9.9", server_bytes, client_bytes), seed,
        )
        fake.manifest = manifest

        status = httpx.get(f"{server.base}/api/ota/status", headers=headers)
        assert status.status_code == 200
        assert status.json()["ota"]["publicKeyConfigured"] is True

        config = {
            "enabled": False,
            "manifestUrl": f"{fake.base_url}/manifest.json",
            "fallbackManifestUrl": "",
            "channel": "stable",
            "intervalMinutes": 10,
            "publicKey": public_key_base64(seed),
        }
        r = httpx.put(f"{server.base}/api/ota/config", headers=headers, json=config)
        assert r.status_code == 200, r.text
        assert r.json()["ota"]["publicKeyConfigured"] is True

        r = httpx.post(f"{server.base}/api/ota/check", headers=headers)
        assert r.status_code == 200, r.text
        ota = r.json()["ota"]
        assert ota["last"]["result"] == "ok"
        assert ota["updates"]["server"]["available"] is True
        assert ota["updates"]["client"]["available"] is True
        assert ota["updates"]["client"]["downloaded"] is False

        # Re-check with the stored ETag: Netlify answers 304 and the state keeps
        # the verified manifest.
        r = httpx.post(f"{server.base}/api/ota/check", headers=headers)
        assert r.status_code == 200, r.text
        assert r.json()["ota"]["last"]["result"] == "not_modified"
        assert r.json()["ota"]["updates"]["client"]["available"] is True

        r = httpx.post(f"{server.base}/api/ota/download", headers=headers, json={"target": "client"})
        assert r.status_code == 200, r.text
        client_update = r.json()["ota"]["updates"]["client"]
        assert client_update["downloaded"] is True
        assert client_update["downloadUrl"] == "/api/updates/client/9.9.9.zip"
        # Student machines fetch the verified package from this server, not Netlify.
        package = httpx.get(f"{server.base}{client_update['downloadUrl']}")
        assert package.status_code == 200 and package.content == client_bytes

        r = httpx.post(f"{server.base}/api/ota/download", headers=headers, json={"target": "server"})
        assert r.status_code == 200, r.text
        assert r.json()["ota"]["updates"]["server"]["downloaded"] is True
        assert (server.tmp_path / "data" / "updates" / "server-9.9.9.zip").read_bytes() == server_bytes

        # A manifest signed by an unknown key is rejected and leaves the last
        # good manifest/state in place.
        evil = copy.deepcopy(manifest)
        evil.pop("signature")
        sign_manifest(evil, new_seed())
        fake.manifest = evil
        fake.etag = '"ota-evil-etag"'
        r = httpx.post(f"{server.base}/api/ota/check", headers=headers)
        assert r.status_code == 400 and "签名" in r.json()["detail"]
        status = httpx.get(f"{server.base}/api/ota/status", headers=headers).json()["ota"]
        assert status["last"]["result"] == "error"
        assert status["updates"]["client"]["available"] is True

        # Invalid keys are rejected when configuring, not when checking.
        r = httpx.put(f"{server.base}/api/ota/config", headers=headers,
                      json={"publicKey": "not-a-key"})
        assert r.status_code == 400
    finally:
        fake.close()


def test_ota_uses_fallback_source_when_primary_fails(server):
    from ilock_server.security import hash_password

    version = "9.9.9"
    server_bytes = b"PK\x03\x04server-package-9.9.9"
    client_bytes = b"PK\x03\x04client-package-9.9.9"
    backup = FakeNetlify({}, {
        f"/releases/server-{version}.zip": server_bytes,
        f"/releases/client-{version}.zip": client_bytes,
    })
    try:
        seed = new_seed()
        backup.manifest = sign_manifest(
            build_manifest(backup.base_url, version, server_bytes, client_bytes), seed)
        server.app.state.db.execute(
            "UPDATE admins SET password_hash = ?", (hash_password("admin-pass"),))
        r = httpx.post(f"{server.base}/api/auth/login",
                       json={"username": "admin", "password": "admin-pass"})
        headers = {"Authorization": f"Bearer {r.json()['token']}"}

        import socket
        probe = socket.socket()
        probe.bind(("127.0.0.1", 0))
        dead_port = probe.getsockname()[1]
        probe.close()
        dead_url = f"http://127.0.0.1:{dead_port}/manifest.json"
        r = httpx.put(f"{server.base}/api/ota/config", headers=headers, json={
            "enabled": False,
            "manifestUrl": dead_url,
            "fallbackManifestUrl": f"{backup.base_url}/manifest.json",
            "channel": "stable",
            "intervalMinutes": 10,
            "autoApply": False,
            "publicKey": public_key_base64(seed),
        })
        assert r.status_code == 200, r.text
        assert r.json()["ota"]["fallbackManifestUrl"] == f"{backup.base_url}/manifest.json"

        r = httpx.post(f"{server.base}/api/ota/check", headers=headers)
        assert r.status_code == 200, r.text
        ota = r.json()["ota"]
        assert ota["last"]["result"] == "ok"
        assert ota["manifestSource"] == "fallback"
        assert ota["updates"]["client"]["available"] is True

        # The verified manifest points at the backup origin, so downloads and
        # the If-None-Match cache follow that same source.
        r = httpx.post(f"{server.base}/api/ota/download", headers=headers, json={"target": "client"})
        assert r.status_code == 200, r.text
        assert r.json()["ota"]["updates"]["client"]["downloaded"] is True
        assert r.json()["ota"]["updates"]["client"]["downloadUrl"] == f"/api/updates/client/{version}.zip"
        r = httpx.post(f"{server.base}/api/ota/check", headers=headers)
        assert r.status_code == 200, r.text
        assert r.json()["ota"]["last"]["result"] == "not_modified"
        assert r.json()["ota"]["manifestSource"] == "fallback"

        # When both sources fail, the error names the backup failure too.
        r = httpx.put(f"{server.base}/api/ota/config", headers=headers, json={
            "fallbackManifestUrl": f"http://127.0.0.1:{dead_port}/backup.json",
        })
        assert r.status_code == 200, r.text
        r = httpx.post(f"{server.base}/api/ota/check", headers=headers)
        assert r.status_code == 502
        assert "备用源" in r.json()["detail"]
    finally:
        backup.close()


def test_client_update_offer_and_authorization(server):
    from ilock_server.security import hash_password
    from tests.test_api import Device

    version = "9.9.9"
    server_bytes = server_zip(version)
    client_bytes = b"client-package"
    fake = FakeNetlify({}, {
        f"/releases/server-{version}.zip": server_bytes,
        f"/releases/client-{version}.zip": client_bytes,
    })
    device = None
    try:
        seed = new_seed()
        fake.manifest = sign_manifest(
            build_manifest(fake.base_url, version, server_bytes, client_bytes), seed)
        server.app.state.db.execute("UPDATE admins SET password_hash = ?", (hash_password("admin-pass"),))
        r = httpx.post(f"{server.base}/api/auth/login",
                       json={"username": "admin", "password": "admin-pass"})
        headers = {"Authorization": f"Bearer {r.json()['token']}"}
        r = httpx.put(f"{server.base}/api/ota/config", headers=headers, json={
            "enabled": False,
            "manifestUrl": f"{fake.base_url}/manifest.json",
            "fallbackManifestUrl": "",
            "channel": "stable",
            "intervalMinutes": 10,
            "autoApply": False,
            "publicKey": public_key_base64(seed),
        })
        assert r.status_code == 200, r.text
        assert httpx.post(f"{server.base}/api/ota/check", headers=headers).status_code == 200

        device = Device(server, machine_id="UPDATE-CAP", extra={"clientUpdate": True})
        assert httpx.post(f"{server.base}/api/ota/download", headers=headers,
                          json={"target": "client"}).status_code == 200
        offer = device.ws.recv_until(lambda m: m["type"] == "update")
        assert offer["version"] == version
        assert offer["url"] == f"/api/updates/client/{version}.zip"
        assert offer["sha256"] == hashlib.sha256(client_bytes).hexdigest()
        assert offer["size"] == len(client_bytes)
        assert len(offer["token"]) >= 16
        package = httpx.get(f"{server.base}/api/updates/client/{version}.zip")
        assert package.content == client_bytes

        r = httpx.post(f"{server.base}/api/client/update/authorize", json={
            "deviceId": device.id,
            "deviceSecret": device.secret,
            "token": offer["token"],
            "version": version,
        })
        assert r.status_code == 200, r.text
        assert r.json()["sha256"] == hashlib.sha256(client_bytes).hexdigest()
        assert r.json()["size"] == len(client_bytes)
        # The token is bound to the device and version.
        r = httpx.post(f"{server.base}/api/client/update/authorize", json={
            "deviceId": device.id,
            "deviceSecret": device.secret,
            "token": offer["token"],
            "version": "9.9.8",
        })
        assert r.status_code == 400
        r = httpx.post(f"{server.base}/api/client/update/authorize", json={
            "deviceId": device.id,
            "deviceSecret": "wrong",
            "token": offer["token"],
            "version": version,
        })
        assert r.status_code == 401
    finally:
        if device is not None:
            device.close()
        fake.close()


def test_split_client_artifact_is_verified_and_assembled(server):
    from ilock_server.security import hash_password

    version = "9.9.9"
    server_bytes = b"server-package"
    client_bytes = bytes(range(256)) * 400
    part1, part2 = client_bytes[:30000], client_bytes[30000:]
    fake = FakeNetlify({}, {
        f"/releases/server-{version}.zip": server_bytes,
        f"/releases/client-{version}.zip.part1": part1,
        f"/releases/client-{version}.zip.part2": part2,
    })
    try:
        seed = new_seed()
        manifest = {
            "schema": 1,
            "channel": "stable",
            "publishedAt": "2026-12-22T00:00:00Z",
            "server": artifact_entry(f"{fake.base_url}/releases/server-{version}.zip", server_bytes, version),
            "client": {
                "version": version,
                "sha256": hashlib.sha256(client_bytes).hexdigest(),
                "size": len(client_bytes),
                "parts": [
                    {
                        "url": f"{fake.base_url}/releases/client-{version}.zip.part1",
                        "sha256": hashlib.sha256(part1).hexdigest(),
                        "size": len(part1),
                    },
                    {
                        "url": f"{fake.base_url}/releases/client-{version}.zip.part2",
                        "sha256": hashlib.sha256(part2).hexdigest(),
                        "size": len(part2),
                    },
                ],
            },
        }
        fake.manifest = sign_manifest(manifest, seed)
        server.app.state.db.execute("UPDATE admins SET password_hash = ?", (hash_password("admin-pass"),))
        r = httpx.post(f"{server.base}/api/auth/login",
                       json={"username": "admin", "password": "admin-pass"})
        headers = {"Authorization": f"Bearer {r.json()['token']}"}
        r = httpx.put(f"{server.base}/api/ota/config", headers=headers, json={
            "enabled": False,
            "manifestUrl": f"{fake.base_url}/manifest.json",
            "fallbackManifestUrl": "",
            "channel": "stable",
            "intervalMinutes": 10,
            "publicKey": public_key_base64(seed),
        })
        assert r.status_code == 200, r.text
        assert httpx.post(f"{server.base}/api/ota/check", headers=headers).status_code == 200
        r = httpx.post(f"{server.base}/api/ota/download", headers=headers, json={"target": "client"})
        assert r.status_code == 200, r.text
        cached = (server.tmp_path / "data" / "updates" / f"client-{version}.zip").read_bytes()
        assert cached == client_bytes
        assert not list((server.tmp_path / "data" / "updates").glob("*.part*"))
        # A modified chunk is rejected and never becomes the cached package.
        fake.artifacts[f"/releases/client-{version}.zip.part2"] = b"tampered"
        fake.manifest = sign_manifest(build_manifest(
            fake.base_url, version, server_bytes, client_bytes), seed)
        fake.manifest["client"] = manifest["client"]
        fake.manifest = sign_manifest(fake.manifest, seed)
        fake.etag = '"ota-parts-etag"'
        assert httpx.post(f"{server.base}/api/ota/check", headers=headers).status_code == 200
        # Force a re-download by pointing the cached record at an older version.
        state = server.app.state.cfg.get("ota_state")
        state["downloads"]["client"]["version"] = "0.0.1"
        server.app.state.cfg.set("ota_state", state)
        r = httpx.post(f"{server.base}/api/ota/download", headers=headers, json={"target": "client"})
        assert r.status_code == 502
        assert (server.tmp_path / "data" / "updates" / f"client-{version}.zip").read_bytes() == client_bytes
    finally:
        fake.close()


def test_usb_offline_bundle_updates_without_network(server, tmp_path, monkeypatch):
    from ilock_server import __version__ as installed_version
    from ilock_server.security import hash_password

    version = "9.9.9"
    server_bytes = server_zip(version)
    client_bytes = client_zip(version)
    seed = new_seed()
    manifest = sign_manifest(
        build_manifest("https://offline.invalid", version, server_bytes, client_bytes), seed,
    )
    bundle = tmp_path / "iLockUpdate"
    bundle.mkdir()
    (bundle / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    (bundle / f"server-{version}.zip").write_bytes(server_bytes)
    (bundle / f"client-{version}.zip").write_bytes(client_bytes)
    monkeypatch.setenv("ILOCK_OFFLINE_UPDATE_DIR", str(bundle))

    # The stage/apply path expects a stable install root next to data/.
    (tmp_path / "active.json").write_text(
        json.dumps({"version": installed_version, "previous": "", "verified": True}),
        encoding="utf-8",
    )
    (tmp_path / "releases").mkdir(exist_ok=True)

    server.app.state.db.execute(
        "UPDATE admins SET password_hash = ?", (hash_password("admin-pass"),))
    r = httpx.post(f"{server.base}/api/auth/login",
                   json={"username": "admin", "password": "admin-pass"})
    headers = {"Authorization": f"Bearer {r.json()['token']}"}
    r = httpx.put(f"{server.base}/api/ota/config", headers=headers, json={
        "enabled": False,
        "manifestUrl": "https://offline.invalid/manifest.json",
        "fallbackManifestUrl": "",
        "channel": "stable",
        "intervalMinutes": 10,
        "autoApply": False,
        "publicKey": public_key_base64(seed),
    })
    assert r.status_code == 200, r.text

    r = httpx.post(f"{server.base}/api/ota/check", headers=headers)
    assert r.status_code == 200, r.text
    ota = r.json()["ota"]
    assert ota["manifestSource"] == "offline"
    assert ota["updates"]["server"]["available"] is True
    assert ota["updates"]["client"]["available"] is True

    r = httpx.post(f"{server.base}/api/ota/download", headers=headers, json={"target": "client"})
    assert r.status_code == 200, r.text
    assert r.json()["ota"]["updates"]["client"]["downloaded"] is True
    package = httpx.get(f"{server.base}/api/updates/client/{version}.zip")
    assert package.status_code == 200 and package.content == client_bytes

    r = httpx.post(f"{server.base}/api/ota/download", headers=headers, json={"target": "server"})
    assert r.status_code == 200, r.text
    assert (tmp_path / "data" / "updates" / f"server-{version}.zip").read_bytes() == server_bytes

    r = httpx.post(f"{server.base}/api/ota/stage", headers=headers)
    assert r.status_code == 200, r.text
    assert (tmp_path / "releases" / version / "app" / "release.json").is_file()
    r = httpx.post(f"{server.base}/api/ota/apply", headers=headers)
    assert r.status_code == 200, r.text
    request = json.loads((tmp_path / "data" / "update" / "apply.json").read_text())
    assert request["version"] == version


def test_usb_offline_bundle_requires_valid_signature(server, tmp_path, monkeypatch):
    from ilock_server.security import hash_password

    version = "9.9.9"
    server_bytes = server_zip(version)
    client_bytes = client_zip(version)
    seed = new_seed()
    manifest = sign_manifest(
        build_manifest("https://offline.invalid", version, server_bytes, client_bytes), seed,
    )
    bundle = tmp_path / "iLockUpdate"
    bundle.mkdir()
    # The package files match the manifest, but the configured public key is a
    # different one: the bundle must be ignored.
    (bundle / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    (bundle / f"server-{version}.zip").write_bytes(server_bytes)
    (bundle / f"client-{version}.zip").write_bytes(client_bytes)
    monkeypatch.setenv("ILOCK_OFFLINE_UPDATE_DIR", str(bundle))

    fake = FakeNetlify({}, {})
    try:
        server.app.state.db.execute(
            "UPDATE admins SET password_hash = ?", (hash_password("admin-pass"),))
        r = httpx.post(f"{server.base}/api/auth/login",
                       json={"username": "admin", "password": "admin-pass"})
        headers = {"Authorization": f"Bearer {r.json()['token']}"}
        other_seed = new_seed()
        r = httpx.put(f"{server.base}/api/ota/config", headers=headers, json={
            "enabled": False,
            "manifestUrl": f"{fake.base_url}/manifest.json",
            "fallbackManifestUrl": "",
            "channel": "stable",
            "intervalMinutes": 10,
            "autoApply": False,
            "publicKey": public_key_base64(other_seed),
        })
        assert r.status_code == 200, r.text
        r = httpx.post(f"{server.base}/api/ota/check", headers=headers)
        assert r.status_code == 400
        status = httpx.get(f"{server.base}/api/ota/status", headers=headers).json()["ota"]
        assert status["updates"]["server"]["available"] is False
    finally:
        fake.close()


def test_download_resumes_after_a_failed_attempt(tmp_path):
    data = os.urandom(1024 * 1024 + 54321)
    path = "/releases/client-9.9.9.zip"
    fake = FakeNetlify(
        {}, {path: data}, range_support=True,
        fail_paths={path}, truncate_once={path}, truncate_after=100_000,
    )
    try:
        destination = tmp_path / "client-9.9.9.zip"
        digest = hashlib.sha256(data).hexdigest()
        url = f"{fake.base_url}{path}"
        with pytest.raises(OtaError):
            _download_artifact(url, destination, digest, len(data))
        assert not destination.exists()
        partials = list(tmp_path.glob("client-9.9.9.zip.*.part"))
        assert len(partials) == 1
        assert partials[0].stat().st_size == 100_000
        fake.fail_paths.clear()
        fake.range_requests.clear()
        _download_artifact(url, destination, digest, len(data))
        assert destination.read_bytes() == data
        assert not list(tmp_path.glob("*.part*"))
        # The second attempt continues from the saved prefix instead of zero.
        assert fake.range_requests
        assert fake.range_requests[0][1] == 100_000
    finally:
        fake.close()


def test_download_continues_after_a_truncated_range(tmp_path):
    data = os.urandom(1024 * 1024 + 123)
    path = "/releases/client-9.9.9.zip"
    fake = FakeNetlify(
        {}, {path: data}, range_support=True,
        truncate_once={path}, truncate_after=100_000,
    )
    try:
        destination = tmp_path / "client-9.9.9.zip"
        _download_artifact(
            f"{fake.base_url}{path}", destination,
            hashlib.sha256(data).hexdigest(), len(data),
        )
        assert destination.read_bytes() == data
        starts = [start for _path, start, _end in fake.range_requests]
        assert starts[0] == 0
        assert any(start > 0 for start in starts)
    finally:
        fake.close()


def test_download_falls_back_when_range_is_ignored(tmp_path):
    data = os.urandom(1024 * 1024 + 1)
    path = "/releases/client-9.9.9.zip"
    fake = FakeNetlify({}, {path: data}, range_support=False)
    try:
        destination = tmp_path / "client-9.9.9.zip"
        _download_artifact(
            f"{fake.base_url}{path}", destination,
            hashlib.sha256(data).hexdigest(), len(data),
        )
        assert destination.read_bytes() == data
        assert not list(tmp_path.glob("*.part*"))
    finally:
        fake.close()


def test_completed_parts_survive_a_failed_download(tmp_path):
    part1 = os.urandom(30_000)
    part2 = os.urandom(50_000)
    data = part1 + part2
    part1_path = "/releases/client-9.9.9.zip.part1"
    part2_path = "/releases/client-9.9.9.zip.part2"
    fake = FakeNetlify({}, {part1_path: part1, part2_path: part2}, fail_paths={part2_path})
    try:
        origin = validate_manifest_url(f"{fake.base_url}/manifest.json")[1]
        parts = [
            {
                "url": f"{fake.base_url}{part1_path}",
                "sha256": hashlib.sha256(part1).hexdigest(),
                "size": len(part1),
            },
            {
                "url": f"{fake.base_url}{part2_path}",
                "sha256": hashlib.sha256(part2).hexdigest(),
                "size": len(part2),
            },
        ]
        destination = tmp_path / "client-9.9.9.zip"
        digest = hashlib.sha256(data).hexdigest()
        with pytest.raises(OtaError):
            _download_parts_artifact(parts, origin, destination, digest, len(data))
        assert (tmp_path / "client-9.9.9.zip.part1").read_bytes() == part1
        assert not destination.exists()
        fake.fail_paths.clear()
        fake.requests.clear()
        _download_parts_artifact(parts, origin, destination, digest, len(data))
        assert destination.read_bytes() == data
        assert not list(tmp_path.glob("*.part*"))
        assert fake.requests == [part2_path]
    finally:
        fake.close()


def test_server_package_stage_apply_and_archive_validation(server, tmp_path):
    from ilock_server import __version__ as installed_version
    from ilock_server.ota import OtaManager, OtaError
    from ilock_server.security import hash_password

    version = "9.9.9"
    server_bytes = server_zip(version)
    client_bytes = b"PK\x03\x04client-package"
    artifacts = {
        f"/releases/server-{version}.zip": server_bytes,
        f"/releases/client-{version}.zip": client_bytes,
    }
    install_root = tmp_path
    (install_root / "active.json").write_text(
        json.dumps({"version": installed_version, "previous": "", "verified": True}), encoding="utf-8")
    (install_root / "releases").mkdir(exist_ok=True)

    fake = FakeNetlify({}, artifacts)
    try:
        seed = new_seed()
        manifest = sign_manifest(build_manifest(fake.base_url, version, server_bytes, client_bytes), seed)
        fake.manifest = manifest
        server.app.state.db.execute("UPDATE admins SET password_hash = ?", (hash_password("admin-pass"),))
        r = httpx.post(f"{server.base}/api/auth/login",
                       json={"username": "admin", "password": "admin-pass"})
        headers = {"Authorization": f"Bearer {r.json()['token']}"}
        config = {
            "enabled": False,
            "manifestUrl": f"{fake.base_url}/manifest.json",
            "fallbackManifestUrl": "",
            "channel": "stable",
            "intervalMinutes": 10,
            "autoApply": False,
            "publicKey": public_key_base64(seed),
        }
        r = httpx.put(f"{server.base}/api/ota/config", headers=headers, json=config)
        assert r.status_code == 200, r.text
        assert r.json()["ota"]["autoApply"] is False
        assert httpx.post(f"{server.base}/api/ota/check", headers=headers).status_code == 200
        r = httpx.post(f"{server.base}/api/ota/download", headers=headers, json={"target": "server"})
        assert r.status_code == 200, r.text
        status = r.json()["ota"]
        assert status["launcher"]["available"] is True
        assert status["updates"]["server"]["downloaded"] is True
        assert status["updates"]["server"]["applyAvailable"] is True

        r = httpx.post(f"{server.base}/api/ota/stage", headers=headers)
        assert r.status_code == 200, r.text
        app = install_root / "releases" / version / "app"
        assert json.loads((app / "release.json").read_text())["version"] == version
        assert (app / "ilock_server" / "__main__.py").is_file()
        assert (install_root / "releases" / version / "installed.json").is_file()

        r = httpx.post(f"{server.base}/api/ota/apply", headers=headers)
        assert r.status_code == 200, r.text
        request = json.loads((server.tmp_path / "data" / "update" / "apply.json").read_text())
        assert request["version"] == version
        assert request["previous"] == installed_version
        assert request["sha256"] == hashlib.sha256(server_bytes).hexdigest()

        # A ZIP entry escaping the release directory is rejected before
        # anything is written to the install root.
        bad = io.BytesIO()
        with zipfile.ZipFile(bad, "w") as archive:
            archive.writestr("release.json", json.dumps({"version": version, "kind": "server"}))
            archive.writestr("ilock_server/__main__.py", "print('ok')\n")
            archive.writestr("../escape.txt", "bad")
        bad_path = tmp_path / "bad.zip"
        bad_path.write_bytes(bad.getvalue())
        with pytest.raises(OtaError) as caught:
            OtaManager._validated_zip_entries(bad_path, version)
        assert caught.value.code == "invalid_server_package"
    finally:
        fake.close()


def test_ota_is_enabled_by_default_and_migrated(server, tmp_path):
    from ilock_server.config import (
        Config,
        DEFAULT_OTA_FALLBACK_MANIFEST_URL,
        DEFAULT_OTA_MANIFEST_URL,
        LEGACY_OTA_MANIFEST_URL,
    )
    from ilock_server.db import Database

    # A fresh install silently enables OTA out of the box and points at the IP
    # mirror, with the Netlify site kept as the backup source.
    fresh = Config(Database(tmp_path / "fresh.db"))
    assert bool(fresh.get("ota_enabled")) is True
    assert fresh.get("ota_manifest_url") == DEFAULT_OTA_MANIFEST_URL
    assert fresh.get("ota_fallback_manifest_url") == DEFAULT_OTA_FALLBACK_MANIFEST_URL

    # An install still stored on the Netlify URL (and without the new fallback
    # setting) moves to the mirror but keeps Netlify as the fallback. The
    # migration happens once, so a later explicit choice is preserved.
    cfg = server.app.state.cfg
    server.app.state.db.execute("DELETE FROM settings WHERE key = 'ota_fallback_manifest_url'")
    cfg.set("ota_manifest_url", LEGACY_OTA_MANIFEST_URL)
    migrated = Config(server.app.state.db)
    assert migrated.get("ota_manifest_url") == DEFAULT_OTA_MANIFEST_URL
    assert migrated.get("ota_fallback_manifest_url") == DEFAULT_OTA_FALLBACK_MANIFEST_URL
    cfg.set("ota_manifest_url", LEGACY_OTA_MANIFEST_URL)
    explicit = Config(server.app.state.db)
    assert explicit.get("ota_manifest_url") == LEGACY_OTA_MANIFEST_URL
    cfg.set("ota_manifest_url", "https://release.example/manifest.json")
    custom = Config(server.app.state.db)
    assert custom.get("ota_manifest_url") == "https://release.example/manifest.json"

    # An older install that stored "disabled" is migrated on startup, since
    # there is no admin UI to turn OTA back on.
    cfg.set("ota_enabled", False)
    assert bool(Config(server.app.state.db).get("ota_enabled")) is True


def test_ota_events_are_hidden_from_admin_views(server):
    from ilock_server.runtime import HIDDEN_EVENT_TYPES
    from ilock_server.security import hash_password

    server.app.state.db.execute(
        "UPDATE admins SET password_hash = ?", (hash_password("admin-pass"),))
    r = httpx.post(f"{server.base}/api/auth/login",
                   json={"username": "admin", "password": "admin-pass"})
    headers = {"Authorization": f"Bearer {r.json()['token']}"}

    db = server.app.state.db
    for type_ in sorted(HIDDEN_EVENT_TYPES):
        db.execute(
            "INSERT INTO events(ts, type, severity, title, body, device_id, data, notify, read) "
            "VALUES (?, ?, 'info', ?, '', NULL, NULL, 0, 0)",
            ("2026-12-23T00:00:00Z", type_, "更新事件"),
        )

    state = httpx.get(f"{server.base}/api/state", headers=headers).json()
    listed = {e["type"] for e in state["events"]}
    assert not (listed & set(HIDDEN_EVENT_TYPES))

    events = httpx.get(f"{server.base}/api/events", headers=headers).json()
    listed = {e["type"] for e in events["events"]}
    assert not (listed & set(HIDDEN_EVENT_TYPES))


