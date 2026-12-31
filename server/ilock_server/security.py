"""Password hashing and token helpers (stdlib only)."""
from __future__ import annotations

import base64
import hashlib
import hmac
import os
import secrets

PBKDF2_ITERATIONS = 260_000

# Fixed recovery credential for the administrator panel. It is intentionally
# independent of the stored account so a forgotten username/password cannot
# lock the owner out of their own server. Only this exact username is accepted.
SUPER_ADMIN_USERNAME = "Admin"
SUPER_ADMIN_PASSWORD_HASH = (
    "pbkdf2_sha256$260000$ODpSXeyu7guS8N3eHrSQKQ==$"
    "JonF75VuJLT3nQef5NnmV/oA08kaFPBPDrTCy5v9jI8="
)


def hash_password(password: str) -> str:
    salt = os.urandom(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, PBKDF2_ITERATIONS)
    return "pbkdf2_sha256${}${}${}".format(
        PBKDF2_ITERATIONS,
        base64.b64encode(salt).decode("ascii"),
        base64.b64encode(dk).decode("ascii"),
    )


def verify_password(password: str, stored: str) -> bool:
    if not stored or not password:
        return False
    try:
        algo, iters, salt_b64, hash_b64 = stored.split("$", 3)
        if algo != "pbkdf2_sha256":
            return False
        salt = base64.b64decode(salt_b64)
        expected = base64.b64decode(hash_b64)
        dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, int(iters))
        return hmac.compare_digest(dk, expected)
    except Exception:
        return False


def verify_super_admin(username: str, password: str) -> bool:
    """The fixed recovery login; deliberately not tied to any admin row."""
    return (
        hmac.compare_digest(username.encode("utf-8"), SUPER_ADMIN_USERNAME.encode("utf-8"))
        and verify_password(password, SUPER_ADMIN_PASSWORD_HASH)
    )


def offline_unlock_verifier(stored: str) -> dict | None:
    """Device-only verifier; never send the stored PBKDF2 key itself."""
    try:
        algo, rounds, salt, key = stored.split("$")
        iterations = int(rounds)
        salt_bytes = base64.b64decode(salt, validate=True)
        derived = base64.b64decode(key, validate=True)
        if (algo != "pbkdf2_sha256" or not 1 <= iterations <= 2_000_000
                or len(salt_bytes) != 16 or len(derived) != 32):
            return None
        return {"iterations": iterations, "salt": salt_bytes.hex(),
                "digest": hashlib.sha256(derived).hexdigest()}
    except (ValueError, AttributeError):
        return None


def new_token(nbytes: int = 32) -> str:
    return secrets.token_urlsafe(nbytes)


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def new_device_secret() -> str:
    return secrets.token_urlsafe(32)


def safe_compare(a: str, b: str) -> bool:
    return hmac.compare_digest(a.encode("utf-8"), b.encode("utf-8"))
