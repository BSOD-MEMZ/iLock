"""Build and sign the Netlify release manifest used by the iLock OTA API.

The Ed25519 implementation lives in ``server/ilock_server/ota.py`` so this
tool has no extra dependencies (the server venv works as-is):

    server\\.venv\\Scripts\\python.exe tools\\release\\make_manifest.py keygen

    server\\.venv\\Scripts\\python.exe tools\\release\\make_manifest.py manifest \\
      --server server\\dist\\iLockServer-0.2.0.zip \\
      --client client\\dist\\iLockClient-win32-x64.zip \\
      --base-url https://xxtsoft.top/support/iLock \\
      --private-key %USERPROFILE%\\.ilock\\release-private-key.pem \\
      --publish-dir D:\\Dev\\xxt85web\\support\\iLock

``--publish-dir`` writes the manifest plus ``server-<ver>.zip`` and
``client-<ver>.zip`` directly into the publish directory (for example
``D:\\Dev\\xxt85web\\support\\iLock``) so the directory can be committed and
deployed to Netlify as is. The server's OTA settings then only need
``https://your-site/support/iLock/manifest.json`` and the printed public key.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import secrets
import shutil
import sys
import zipfile
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "server"))

from ilock_server.ota import (  # noqa: E402
    SCHEMA_VERSION,
    OtaError,
    OtaManager,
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


def package_metadata(path: Path, *, expected_kind: str, expected_version: str | None) -> str:
    """Validate a release archive before it is signed and uploaded."""
    try:
        with zipfile.ZipFile(path) as archive:
            names = {name[2:] if name.startswith("./") else name: name for name in archive.namelist()}
            if "release.json" not in names:
                raise SystemExit(f"package is missing release.json: {path}")
            meta = json.loads(archive.read(names["release.json"]).decode("utf-8-sig"))
    except zipfile.BadZipFile:
        raise SystemExit(f"release package must be a ZIP archive, not an installer: {path}")
    if not isinstance(meta, dict):
        raise SystemExit(f"invalid release metadata: {path}")
    version = str(meta.get("version") or "").strip()
    kind = str(meta.get("kind") or "").strip()
    if not version:
        raise SystemExit(f"release.json has no version: {path}")
    if kind != expected_kind:
        raise SystemExit(f"{path} is not a {expected_kind} package (kind={kind!r})")
    if expected_version and version != expected_version:
        raise SystemExit(f"{path} version {version} does not match expected {expected_version}")
    if expected_kind == "server":
        try:
            OtaManager._validated_zip_entries(path, version)
        except OtaError as exc:
            raise SystemExit(f"invalid server package {path}: {exc.message}") from exc
    else:
        for required in ("iLockAgent.exe", "iLockClient.exe"):
            if required not in names:
                raise SystemExit(f"client package is missing {required}: {path}")
    return version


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

    publish_files: dict[str, bytes] = {}
    max_part = max(1, int(args.max_part_bytes))

    def entry(path: Path, version: str, name: str) -> dict:
        data = path.read_bytes()
        full_sha = hashlib.sha256(data).hexdigest()
        if len(data) <= max_part:
            publish_files[name] = data
            return {
                "version": version,
                "url": f"{base_url}/{name}",
                "sha256": full_sha,
                "size": len(data),
            }
        # GitHub rejects files over 100 MiB. Split oversized artifacts into
        # same-origin chunks; the server verifies every chunk and the
        # assembled SHA-256 before caching the final ZIP.
        if not args.publish_dir:
            raise SystemExit(
                f"{name} is {len(data)} bytes; pass --publish-dir so its parts can be written"
            )
        parts = []
        for index, offset in enumerate(range(0, len(data), max_part), start=1):
            chunk = data[offset:offset + max_part]
            part_name = f"{name}.part{index}"
            publish_files[part_name] = chunk
            parts.append({
                "url": f"{base_url}/{part_name}",
                "sha256": hashlib.sha256(chunk).hexdigest(),
                "size": len(chunk),
            })
        return {
            "version": version,
            "sha256": full_sha,
            "size": len(data),
            "parts": parts,
        }

    server_meta_version = package_metadata(
        server_path, expected_kind="server", expected_version=args.server_version or args.version,
    )
    client_meta_version = package_metadata(
        client_path, expected_kind="client", expected_version=args.client_version or args.version,
    )
    server_version = args.server_version or args.version or server_meta_version
    client_version = args.client_version or args.version or client_meta_version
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
        publish.mkdir(parents=True, exist_ok=True)
        for name, data in publish_files.items():
            (publish / name).write_bytes(data)
        manifest_copy = publish / "manifest.json"
        if out.resolve() != manifest_copy.resolve():
            shutil.copyfile(out, manifest_copy)
    print(f"manifest: {out}")
    print(f"public key: {public_key}")
    for name in sorted(publish_files):
        print(f"artifact: {name} ({len(publish_files[name])} bytes)")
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
    manifest.add_argument("--server", required=True, help="versioned server ZIP (iLockServer-<version>.zip)")
    manifest.add_argument("--client", required=True, help="client ZIP (iLockClient-win32-x64.zip)")
    manifest.add_argument("--version", help="default version for both packages")
    manifest.add_argument("--server-version")
    manifest.add_argument("--client-version")
    manifest.add_argument("--channel", default="stable")
    manifest.add_argument("--base-url", required=True, help="public Netlify site root, e.g. https://site.netlify.app")
    manifest.add_argument("--private-key", required=True)
    manifest.add_argument("--out", default="manifest.json")
    manifest.add_argument("--publish-dir", help="write packages (or their parts) + manifest into a static publish directory")
    manifest.add_argument("--max-part-bytes", type=int, default=80 * 1024 * 1024,
                          help="split artifacts larger than this into same-origin parts (default 80 MiB)")
    manifest.add_argument("--published-at")
    manifest.set_defaults(func=cmd_manifest)

    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
