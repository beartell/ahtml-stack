"""
Zero-dependency Python 3 ctypes bindings for libdvcr (RFC-0001 v0.4 C11 Core).
No pip packages required — uses only Python standard library + libdvcr shared library.
"""

from __future__ import annotations

import ctypes
import json
import os
from pathlib import Path
from typing import Any


def _find_libdvcr() -> str:
    env_path = os.environ.get("LIBDVCR_PATH", "").strip()
    if env_path and os.path.exists(env_path):
        return env_path
    here = Path(__file__).resolve().parent
    root = here.parent.parent
    candidates = [
        root / "dist" / "libdvcr-darwin-arm64.dylib",
        root / "runtimes" / "dvcr-c" / "build" / "libdvcr.dylib",
        root / "dist" / "libdvcr.so",
        root / "runtimes" / "dvcr-c" / "build" / "libdvcr.so",
        here / "libdvcr.dylib",
        here / "libdvcr.so",
    ]
    for p in candidates:
        if p.exists():
            return str(p)
    raise FileNotFoundError(
        "libdvcr shared library not found. Build it with `make -C runtimes/dvcr-c` or set LIBDVCR_PATH."
    )


class _LibDvcr:
    def __init__(self) -> None:
        lib = ctypes.CDLL(_find_libdvcr())
        self.lib = lib

        lib.dvcr_free.argtypes = [ctypes.c_void_p]
        lib.dvcr_free.restype = None

        lib.dvcr_canonical_json.argtypes = [ctypes.c_char_p]
        lib.dvcr_canonical_json.restype = ctypes.c_void_p

        lib.dvcr_hash_args.argtypes = [ctypes.c_char_p]
        lib.dvcr_hash_args.restype = ctypes.c_void_p

        lib.dvcr_sign_approval.argtypes = [
            ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p,
            ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_int64,
        ]
        lib.dvcr_sign_approval.restype = ctypes.c_void_p

        lib.dvcr_verify_approval.argtypes = [
            ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p,
            ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_int64, ctypes.c_int64,
        ]
        lib.dvcr_verify_approval.restype = ctypes.c_int

        lib.dvcr_is_valid_tckn.argtypes = [ctypes.c_char_p]
        lib.dvcr_is_valid_tckn.restype = ctypes.c_int

        lib.dvcr_is_valid_luhn.argtypes = [ctypes.c_char_p]
        lib.dvcr_is_valid_luhn.restype = ctypes.c_int

        lib.dvcr_redact_with_policy.argtypes = [ctypes.c_char_p, ctypes.c_char_p]
        lib.dvcr_redact_with_policy.restype = ctypes.c_void_p

        lib.dvcr_validate_tool_args.argtypes = [ctypes.c_char_p, ctypes.c_char_p]
        lib.dvcr_validate_tool_args.restype = ctypes.c_void_p

        lib.dvcr_verify_rs256_jwt.argtypes = [
            ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p,
            ctypes.c_int64, ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(ctypes.c_void_p),
        ]
        lib.dvcr_verify_rs256_jwt.restype = ctypes.c_int

        lib.dvcr_slot_parser_new_ex.argtypes = [
            ctypes.POINTER(ctypes.c_char_p), ctypes.c_size_t,
            ctypes.POINTER(ctypes.c_char_p), ctypes.c_size_t,
        ]
        lib.dvcr_slot_parser_new_ex.restype = ctypes.c_void_p

        lib.dvcr_slot_parser_push.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_size_t]
        lib.dvcr_slot_parser_push.restype = ctypes.c_void_p

        lib.dvcr_slot_parser_finalize.argtypes = [ctypes.c_void_p]
        lib.dvcr_slot_parser_finalize.restype = ctypes.c_void_p

        lib.dvcr_slot_parser_free.argtypes = [ctypes.c_void_p]
        lib.dvcr_slot_parser_free.restype = None

    def take_str(self, ptr: int | None) -> str | None:
        if not ptr:
            return None
        try:
            return ctypes.string_at(ptr).decode("utf-8")
        finally:
            self.lib.dvcr_free(ptr)


_CORE: _LibDvcr | None = None


def _core() -> _LibDvcr:
    global _CORE
    if _CORE is None:
        _CORE = _LibDvcr()
    return _CORE


def canonical_json(obj: Any) -> str:
    raw = obj if isinstance(obj, str) else json.dumps(obj, ensure_ascii=False)
    res = _core().take_str(_core().lib.dvcr_canonical_json(raw.encode("utf-8")))
    return res or "null"


def hash_args(args: Any) -> str:
    raw = args if isinstance(args, str) else json.dumps(args, ensure_ascii=False)
    res = _core().take_str(_core().lib.dvcr_hash_args(raw.encode("utf-8")))
    return res or ""


def sign_approval(
    secret: str, tx_id: str, call_id: str, tool: str, args_json: str, actor: str, expires_at: int
) -> str:
    ptr = _core().lib.dvcr_sign_approval(
        secret.encode("utf-8"),
        tx_id.encode("utf-8"),
        call_id.encode("utf-8"),
        tool.encode("utf-8"),
        args_json.encode("utf-8"),
        actor.encode("utf-8"),
        int(expires_at),
    )
    return _core().take_str(ptr) or ""


def verify_approval(
    secret: str,
    token: str,
    tx_id: str,
    call_id: str,
    tool: str,
    args_json: str,
    actor: str,
    expires_at: int,
    now_ms: int,
) -> bool:
    return (
        _core().lib.dvcr_verify_approval(
            secret.encode("utf-8"),
            token.encode("utf-8"),
            tx_id.encode("utf-8"),
            call_id.encode("utf-8"),
            tool.encode("utf-8"),
            args_json.encode("utf-8"),
            actor.encode("utf-8"),
            int(expires_at),
            int(now_ms),
        )
        != 0
    )


def redact_with_policy(payload: Any, policy: dict[str, Any] | None = None) -> dict[str, Any]:
    raw = json.dumps(payload, ensure_ascii=False)
    pol = json.dumps(policy, ensure_ascii=False).encode("utf-8") if policy is not None else None
    out = _core().take_str(_core().lib.dvcr_redact_with_policy(raw.encode("utf-8"), pol))
    return json.loads(out) if out else {"redacted": payload, "hits": {}, "total": 0}


def validate_tool_args(args: Any, schema: Any) -> list[str] | None:
    raw_a = args if isinstance(args, str) else json.dumps(args, ensure_ascii=False)
    raw_s = schema if isinstance(schema, str) else json.dumps(schema, ensure_ascii=False)
    out = _core().take_str(_core().lib.dvcr_validate_tool_args(raw_a.encode("utf-8"), raw_s.encode("utf-8")))
    return json.loads(out) if out else None


def verify_rs256_jwt(
    jwt: str, jwks_json: str, expected_iss: str, expected_aud: str, now_sec: int
) -> tuple[bool, str, str]:
    actor_p = ctypes.c_void_p()
    err_p = ctypes.c_void_p()
    ok = _core().lib.dvcr_verify_rs256_jwt(
        jwt.encode("utf-8"),
        jwks_json.encode("utf-8"),
        expected_iss.encode("utf-8") if expected_iss else None,
        expected_aud.encode("utf-8") if expected_aud else None,
        int(now_sec),
        ctypes.byref(actor_p),
        ctypes.byref(err_p),
    )
    actor = _core().take_str(actor_p.value) or ""
    err = _core().take_str(err_p.value) or ""
    return (ok != 0), actor, err


class SlotParser:
    def __init__(self, allowed_templates: list[str], allowed_slots: list[str] | None = None) -> None:
        t_arr = (ctypes.c_char_p * len(allowed_templates))(*[s.encode("utf-8") for s in allowed_templates]) if allowed_templates else None
        s_list = allowed_slots or []
        s_arr = (ctypes.c_char_p * len(s_list))(*[s.encode("utf-8") for s in s_list]) if s_list else None
        self._handle = _core().lib.dvcr_slot_parser_new_ex(
            t_arr, len(allowed_templates), s_arr, len(s_list)
        )

    def push(self, chunk: str) -> list[dict[str, Any]]:
        b = chunk.encode("utf-8")
        out = _core().take_str(_core().lib.dvcr_slot_parser_push(self._handle, b, len(b)))
        return json.loads(out) if out else []

    def finalize(self) -> dict[str, Any]:
        out = _core().take_str(_core().lib.dvcr_slot_parser_finalize(self._handle))
        return json.loads(out) if out else {"ok": False, "reason": "finalize failed"}

    def close(self) -> None:
        if self._handle:
            _core().lib.dvcr_slot_parser_free(self._handle)
            self._handle = None

    def __enter__(self) -> SlotParser:
        return self

    def __exit__(self, *_: Any) -> None:
        self.close()
