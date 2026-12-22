"""Build and sign the Netlify release manifest used by the iLock OTA API.

The Ed25519 implementation lives in ``server/ilock_server/ota.py`` so this
tool has no extra dependencies (the server venv works as-is):

    server\\.venv\\Scripts\\python.exe tools\\release\\make_manifest.py keygen

    server\\.venv\\Scripts\\python.exe tools\\release\\make_manifest.py manifest \\
      --server client\\dist\\iLockServerSetup.exe --server-version 0.2.0 \\
      --client client\\dist\\iLockClient-win32-x64.zip --client-version 0.2.0 \\
      --base-url https://your-site.netlify.app \\
      --private-key release-private-key.pem --out release\\manifest.json \\
      --publish-dir release

``--publish-dir`` writes the manifest plus ``releases/server-<ver>.zip`` and
``releases/client-<ver>.zip`` so the directory can be deployed to Netlify as
is. The server's OTA settings then only need ``https://your-site/manifest.json``
and the printed public key.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import secrets
import shutil
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "server"))

from ilock_server.ota import (  # noqa: E402
    SCHEMA_VERSION,
    canonical_manifest_payload,
    ed25519_public_key,
    ed25519_sign,
    validate_manifest,
    validate_manifest_url,
)

# PKCS#8 wrapper for a raw 32-byte Ed25519 seed, compatible with OpenSSL and
# the cryptography package all the same.
_ED25519_PKCS8_PREFIX = bytes.fromhex("302e020100300506032b657004220420")


def public_key_base64(seed: bytes) -> str:
    return base64.b64encode(ed25519_public_key(seed)).decode("ascii")


def load_private_key(path: Path) -> bytes:
    text = path.read_text(encoding="ascii").strip()
    if "BEGIN PRIVATE KEY" in text:
        body = "".join(line for line in text.splitlines() if not line.startswith("-----"))
        der = base64.b64decode(body)
        if len(der) < 32:
            raise SystemExit("private key is not an Ed25519 PKCS#8 key")
        seed = der[-32:]
    else:
        try:
            seed = base64.b64decode(text + "=" * (-len(text) % 4), validate=True)
        except Exception:
            try:
                seed = bytes.fromhex(text)
            except ValueError as exc:
                raise SystemExit("private key must be base64, hex or PKCS#8 PEM") from exc
    if len(seed) != 32:
        raise SystemExit("private key must be a 32-byte Ed25519 seed")
    return seed


def cmd_keygen(args: argparse.Namespace) -> int:
    out = Path(args.private_key)
    if out.exists() and not args.force:
        raise SystemExit(f"refusing to overwrite existing key: {out}")
    seed = secrets.token_bytes(32)
    der = _ED25519_PKCS8_PREFIX + seed
    body = base64.b64encode(der).decode("ascii")
    pem = "-----BEGIN PRIVATE KEY-----\n" + "\n".join(
        body[i:i + 64] for i in range(0, len(body), 64)
    ) + "\n-----END PRIVATE KEY-----\n"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(pem, encoding="ascii")
    public = public_key_base64(seed)
    if args.public_key_out:
        Path(args.public_key_out).write_text(public + "\n", encoding="utf-8")
    print(f"private key: {out}")
    print(f"public key:  {public}")
    print("Keep the private key out of the repository and Netlify; set the public key in the iLock admin settings.")
    return 0


def cmd_manifest(args: argparse.Namespace) -> int:
    server_path = Path(args.server)
    client_path = Path(args.client)
    for path in (server_path, client_path):
        if not path.is_file():
            raise SystemExit(f"missing package: {path}")
    seed = load_private_key(Path(args.private_key))
    public_key = public_key_base64(seed)
    base_url = args.base_url.rstrip("/")
    manifest_url = base_url + "/manifest.json"
    validate_manifest_url(manifest_url)

    def entry(path: Path, version: str, name: str) -> dict:
        data = path.read_bytes()
        return {
            "version": version,
            "url": f"{base_url}/releases/{name}",
            "sha256": hashlib.sha256(data).hexdigest(),
            "size": len(data),
        }

    server_version = args.server_version or args.version
    client_version = args.client_version or args.version
    if not server_version or not client_version:
        raise SystemExit("provide --version, or both --server-version and --client-version")
    manifest = {
        "schema": SCHEMA_VERSION,
        "channel": args.channel,
        "publishedAt": args.published_at or datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "server": entry(server_path, server_version, f"server-{server_version}.zip"),
        "client": entry(client_path, client_version, f"client-{client_version}.zip"),
    }
    manifest["signature"] = base64.b64encode(
        ed25519_sign(seed, canonical_manifest_payload(manifest)),
    ).decode("ascii")
    raw = json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8")
    # Fail here instead of discovering a bad manifest after uploading it.
    validate_manifest(raw, channel=args.channel, public_key=public_key, manifest_url=manifest_url)

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(raw + b"\n")
    if args.publish_dir:
        publish = Path(args.publish_dir)
        (publish / "releases").mkdir(parents=True, exist_ok=True)
        shutil.copyfile(server_path, publish / "releases" / f"server-{server_version}.zip")
        shutil.copyfile(client_path, publish / "releases" / f"client-{client_version}.zip")
        shutil.copyfile(out, publish / "manifest.json")
    print(f"manifest: {out}")
    print(f"public key: {public_key}")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)

    keygen = sub.add_parser("keygen", help="generate an Ed25519 release key pair")
    keygen.add_argument("--private-key", default="release-private-key.pem")
    keygen.add_argument("--public-key-out")
    keygen.add_argument("--force", action="store_true")
    keygen.set_defaults(func=cmd_keygen)

    manifest = sub.add_parser("manifest", help="create + sign manifest.json and optional Netlify publish folder")
    manifest.add_argument("--server", required=True, help="server ZIP (or iLockServerSetup.exe)")
    manifest.add_argument("--client", required=True, help="client ZIP (iLockClient-win32-x64.zip)")
    manifest.add_argument("--version", help="default version for both packages")
    manifest.add_argument("--server-version")
    manifest.add_argument("--client-version")
    manifest.add_argument("--channel", default="stable")
    manifest.add_argument("--base-url", required=True, help="public Netlify site root, e.g. https://site.netlify.app")
    manifest.add_argument("--private-key", required=True)
    manifest.add_argument("--out", default="manifest.json")
    manifest.add_argument("--publish-dir", help="copy packages + manifest into a Netlify publish directory")
    manifest.add_argument("--published-at")
    manifest.set_defaults(func=cmd_manifest)

    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
