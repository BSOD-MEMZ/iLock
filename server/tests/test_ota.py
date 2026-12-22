"""OTA manifest signature, Netlify check/download and LAN download tests."""

from __future__ import annotations

import base64
import copy
import hashlib
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx
import pytest

from ilock_server.ota import (
    OtaError,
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


def build_manifest(base_url: str, version: str = "0.2.0",
                   server_data: bytes = b"server-package",
                   client_data: bytes = b"client-package") -> dict:
    return {
        "schema": 1,
        "channel": "stable",
        "publishedAt": "2026-12-22T00:00:00Z",
        "server": artifact_entry(f"{base_url}/releases/server-{version}.zip", server_data, version),
        "client": artifact_entry(f"{base_url}/releases/client-{version}.zip", client_data, version),
    }


class FakeNetlify:
    def __init__(self, manifest: dict, artifacts: dict[str, bytes]):
        self.manifest = manifest
        self.artifacts = artifacts
        self.etag = '"ota-test-etag"'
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
                body = outer.artifacts.get(self.path)
                if body is None:
                    self.send_response(404)
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header("Content-Type", "application/zip")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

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
    assert parsed["server"]["version"] == "0.2.0"
    assert parsed["client"]["version"] == "0.2.0"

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
    wrong_origin["client"]["url"] = "https://evil.example/client-0.2.0.zip"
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

    server_bytes = b"PK\x03\x04server-package-0.2.0"
    client_bytes = b"PK\x03\x04client-package-0.2.0"
    artifacts = {
        "/releases/server-0.2.0.zip": server_bytes,
        "/releases/client-0.2.0.zip": client_bytes,
    }
    fake = FakeNetlify({}, artifacts)
    try:
        seed = new_seed()
        manifest = sign_manifest(
            build_manifest(fake.base_url, "0.2.0", server_bytes, client_bytes), seed,
        )
        fake.manifest = manifest

        status = httpx.get(f"{server.base}/api/ota/status", headers=headers)
        assert status.status_code == 200
        assert status.json()["ota"]["publicKeyConfigured"] is False

        config = {
            "enabled": False,
            "manifestUrl": f"{fake.base_url}/manifest.json",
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
        assert client_update["downloadUrl"] == "/api/updates/client/0.2.0.zip"
        # Student machines fetch the verified package from this server, not Netlify.
        package = httpx.get(f"{server.base}{client_update['downloadUrl']}")
        assert package.status_code == 200 and package.content == client_bytes

        r = httpx.post(f"{server.base}/api/ota/download", headers=headers, json={"target": "server"})
        assert r.status_code == 200, r.text
        assert r.json()["ota"]["updates"]["server"]["downloaded"] is True
        assert (server.tmp_path / "data" / "updates" / "server-0.2.0.zip").read_bytes() == server_bytes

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

