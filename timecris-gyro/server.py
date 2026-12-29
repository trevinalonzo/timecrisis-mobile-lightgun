#!/usr/bin/env python3
"""timecris-gyro server: authenticated HTTPS/WSS aim + fire + automatic cover.

Physical pedal semantics (user correction): while the controller is actively
aiming in play the foot pedal is held DOWN/pressed and the trigger is allowed;
pointing the phone down past the calibrated lower edge still selects automatic
cover in the UI/protocol, but releases the physical pedal (UP) and blocks fire.
The pedal is released in every idle/inactive/safe state.


The phone UI is served from ``static/`` (``/`` -> index.html, ``/aim.js`` ->
aim.js).  A per-start random token is printed only in the terminal QR/URL; the
phone sends it in the first WebSocket frame (``pair``).  Only one authenticated
controller may drive the mouse at a time.

Output is gated on MAME being the frontmost application with a visible game
window and a usable inner 4:3 viewport (or an explicit ``--rect``).  The server
never activates/focuses MAME.  ``--dry-run`` prints timestamped events without
posting any OS input.

Protocol (client -> server, after pair):
  {"type":"aim","x":0..1,"y":0..1}
  {"type":"fire","x":0..1,"y":0..1}
  {"type":"hide","on":true|false}   (auto-controlled by phone orientation)
  {"type":"pause"}
Server -> client:
  {"type":"ready","active":bool}    (once, after pair)
  {"type":"status","active":bool}   (on change)
"""

from __future__ import annotations

import argparse
import asyncio
import hmac
import io
import ipaddress
import json
import math
import os
import secrets
import signal
import ssl
import stat
import subprocess
import sys
import tempfile
import threading
import time
from dataclasses import dataclass
from typing import Any, Callable, Optional
from urllib.parse import urlsplit

from aiohttp import WSMsgType, web

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_STATIC_DIR = os.path.join(HERE, "static")
DEFAULT_CERT_DIR = os.path.join(HERE, "certs", "phone")

# Timing defaults (overridable through ServerConfig for tests).
FIRE_PULSE_SEC = 0.055          # >= one 60 Hz MAME frame; up is always emitted
STALE_SEC = 0.4
GATE_POLL_SEC = 0.2
HEARTBEAT_INTERVAL_SEC = 10.0
HEARTBEAT_TIMEOUT_SEC = 25.0
PAIR_TIMEOUT_SEC = 5.0
MAX_MSG_SIZE = 4096
AIM_MIN_INTERVAL_SEC = 1.0 / 60.0
CERT_DAYS = 30
CERT_MIN_VALID_SEC = 7 * 24 * 3600

# Opt-in live two-phone bridge (used by play-phones.py; normal modes ignore).
LIVE_ROLES = ("red", "blue")
LIVE_MODES = ("linked", "solo")
LIVE_DEFAULT_MODE = "linked"
LIVE_GATE_SECONDS = 0.5
LIVE_PUBLISH_INTERVAL = 1.0 / 60.0
LIVE_FIRE_PULSE = 0.08
LIVE_COIN_PULSE = 0.08
LIVE_PREVIEW_STALE_SEC = 0.4

CLOSE_AUTH = 4001
CLOSE_BUSY = 4002
CLOSE_HEARTBEAT = 4000

GAME_CHOICES = ("timecris", "timecrs2")
GAME_LABELS = {"timecris": "Time Crisis", "timecrs2": "Time Crisis II"}
GAME_PLAYERS = {"timecris": 1, "timecrs2": 2}

LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1", "[::1]"}


class ConfigError(Exception):
    """Invalid configuration/CLI arguments."""


class TLSError(ConfigError):
    """TLS keypair or certificate failure (fail closed)."""


class LiveModeLocked(ConfigError):
    """Live session mode cannot change after pairing or launch."""


# ---------------------------------------------------------------------------
# Small pure helpers
# ---------------------------------------------------------------------------

def clamp01(v: float) -> float:
    return 0.0 if v < 0.0 else (1.0 if v > 1.0 else v)


def is_finite_number(v: Any) -> bool:
    return (isinstance(v, (int, float)) and not isinstance(v, bool)
            and math.isfinite(float(v)))


def is_loopback_host(host: str) -> bool:
    return normalize_host(host) in LOOPBACK_HOSTS


def normalize_host(host: str) -> str:
    h = str(host).strip().lower()
    if h.startswith("[") and h.endswith("]"):
        h = h[1:-1]
    return h


def format_host(host: str) -> str:
    h = normalize_host(host)
    if ":" in h and not h.startswith("["):
        return "[%s]" % h
    return h


def build_url(host: str, port: int, token: Optional[str] = None) -> str:
    base = origin_for_host(host, port) + "/"
    return base + ("#%s" % token if token else "")


def origin_for_host(host: str, port: int) -> str:
    """Serialized browser Origin for an HTTPS host/port (default port omitted)."""
    p = int(port)
    if p == 443:
        return "https://%s" % format_host(host)
    return "https://%s:%d" % (format_host(host), p)


def normalize_public_origin(url: str) -> tuple:
    """Validate an HTTPS bare public origin; return (origin, host, port).

    Tunnel mode only advertises and accepts one exact public origin. Wildcards,
    credentials, paths, queries, fragments and non-HTTPS schemes are rejected.
    """
    if not isinstance(url, str):
        raise ConfigError("public URL must be a string")
    s = url.strip()
    if not s:
        raise ConfigError("public URL must not be empty")
    if any(ord(ch) < 33 or ord(ch) == 127 for ch in s):
        raise ConfigError("public URL must not contain whitespace/control characters")
    try:
        parts = urlsplit(s)
    except ValueError as exc:
        raise ConfigError("invalid public URL: %s" % exc)
    if parts.scheme.lower() != "https":
        raise ConfigError("public URL must use https://")
    if parts.username is not None or parts.password is not None:
        raise ConfigError("public URL must not include credentials")
    if parts.path not in ("", "/") or parts.query or parts.fragment:
        raise ConfigError("public URL must be a bare origin (https://host[:port])")
    host = (parts.hostname or "").lower()
    if not host:
        raise ConfigError("public URL is missing a host")
    allowed = "abcdefghijklmnopqrstuvwxyz0123456789.-"
    if (any(c not in allowed for c in host) or host.startswith(".")
            or host.endswith(".") or ".." in host or "*" in host):
        raise ConfigError("public URL host is invalid")
    try:
        port = parts.port
    except ValueError:
        raise ConfigError("public URL port is invalid")
    if port is None:
        port = 443
    if not (1 <= port <= 65535):
        raise ConfigError("public URL port is out of range")
    return (origin_for_host(host, port), host, port)


def loopback_reachable(bind_host: str) -> bool:
    """True when the listener also accepts loopback connections."""
    b = normalize_host(bind_host)
    return is_loopback_host(b) or b in ("0.0.0.0", "::")


def local_url_enabled(advertised_host: str, bind_host: str) -> bool:
    """Print a Local URL only when loopback can reach the listener."""
    return (not is_loopback_host(advertised_host)) and loopback_reachable(bind_host)


def generate_token() -> str:
    return secrets.token_urlsafe(32)


def render_qr(url: str) -> str:
    import segno  # local dependency; only needed on the server
    qr = segno.make(url, error="m")
    buf = io.StringIO()
    qr.terminal(out=buf, compact=True)
    return buf.getvalue()


def parse_rect(text: str) -> tuple:
    parts = [p.strip() for p in str(text).split(",")]
    if len(parts) != 4:
        raise ConfigError("--rect must be x,y,w,h")
    try:
        vals = tuple(float(p) for p in parts)
    except ValueError:
        raise ConfigError("--rect values must be numbers")
    if not all(math.isfinite(v) for v in vals):
        raise ConfigError("--rect values must be finite")
    x, y, w, h = vals
    if w <= 0 or h <= 0:
        raise ConfigError("--rect width/height must be positive")
    return (x, y, w, h)


def rect_area(r: tuple) -> float:
    return max(0.0, r[2]) * max(0.0, r[3])


def rects_intersect(a: tuple, b: tuple) -> bool:
    ax, ay, aw, ah = a
    bx, by, bw, bh = b
    ix = min(ax + aw, bx + bw) - max(ax, bx)
    iy = min(ay + ah, by + bh) - max(ay, by)
    return ix > 0 and iy > 0


def rect_contains(outer: tuple, inner: tuple, tol: float = 0.0) -> bool:
    """True when ``inner`` lies fully inside ``outer`` (within ``tol``)."""
    ox, oy, ow, oh = outer
    ix, iy, iw, ih = inner
    return (iw >= 0 and ih >= 0
            and ix >= ox - tol and iy >= oy - tol
            and ix + iw <= ox + ow + tol
            and iy + ih <= oy + oh + tol)


def fit_4_3(content_rect: tuple) -> tuple:
    """Largest centered 4:3 rect inside content_rect (top-left coords)."""
    x, y, w, h = content_rect
    if w <= 0 or h <= 0:
        raise ValueError("content rect must be positive")
    if w * 3.0 >= h * 4.0:          # wider than 4:3 -> pillarbox
        vh = h
        vw = h * 4.0 / 3.0
    else:                            # taller than 4:3 -> letterbox
        vw = w
        vh = w * 3.0 / 4.0
    return (x + (w - vw) / 2.0, y + (h - vh) / 2.0, vw, vh)


def map_uv(x: float, y: float, viewport: tuple) -> tuple:
    x0, y0, w, h = viewport
    return (x0 + clamp01(x) * w, y0 + clamp01(y) * h)


def rect_on_any_display(rect: tuple, displays) -> bool:
    """True only when ``rect`` is fully contained in one active display."""
    return any(rect_contains(d, rect, 1.0) for d in displays)


# ---------------------------------------------------------------------------
# LAN IPv4 detection (interface/route enumeration only, no packet sends)
# ---------------------------------------------------------------------------

def parse_ifconfig_ipv4(text: str):
    """Return [(ifname, ipv4)] from ``ifconfig -a`` output."""
    out = []
    iface = None
    for line in text.splitlines():
        if line and not line[0].isspace() and ":" in line:
            iface = line.split(":", 1)[0].strip()
            continue
        stripped = line.strip()
        if stripped.startswith("inet "):
            parts = stripped.split()
            if len(parts) < 2:
                continue
            ip = parts[1]
            try:
                addr = ipaddress.IPv4Address(ip)
            except ValueError:
                continue
            if addr.is_loopback or addr.is_link_local:
                continue
            out.append((iface or "", ip))
    return out


def _default_route_interface() -> Optional[str]:
    try:
        res = subprocess.run(
            ["route", "-n", "get", "default"],
            capture_output=True, text=True, timeout=2)
    except (OSError, subprocess.SubprocessError):
        return None
    for line in res.stdout.splitlines():
        if line.strip().startswith("interface:"):
            return line.split(":", 1)[1].strip()
    return None


def detect_lan_ipv4(run: Callable = subprocess.run) -> Optional[str]:
    """Find the primary non-loopback IPv4 using local commands only."""
    try:
        res = run(["ifconfig", "-a"], capture_output=True, text=True, timeout=2)
        text = res.stdout or ""
    except (OSError, subprocess.SubprocessError):
        return None
    candidates = parse_ifconfig_ipv4(text)
    if not candidates:
        return None
    default_if = None
    try:
        r2 = run(["route", "-n", "get", "default"],
                 capture_output=True, text=True, timeout=2)
        for line in (r2.stdout or "").splitlines():
            if line.strip().startswith("interface:"):
                default_if = line.split(":", 1)[1].strip()
                break
    except (OSError, subprocess.SubprocessError):
        default_if = None
    if default_if:
        for iface, ip in candidates:
            if iface == default_if:
                return ip
    for iface, ip in candidates:
        if iface.startswith("en"):
            return ip
    for iface, ip in candidates:
        if not iface.startswith(("utun", "lo")):
            return ip
    return candidates[0][1]


def resolve_host(host_arg: Optional[str], detect: Callable = detect_lan_ipv4):
    """Return (bind_host, advertised_host, warnings)."""
    warnings = []
    if host_arg is None:
        ip = detect()
        if ip:
            return (ip, ip, warnings)
        warnings.append(
            "no non-loopback IPv4 found; falling back to 127.0.0.1 (phone will "
            "not be able to connect)")
        return ("127.0.0.1", "127.0.0.1", warnings)
    host = str(host_arg).strip()
    if not host:
        raise ConfigError("--host must not be empty")
    if host in ("0.0.0.0", "::"):
        ip = detect()
        if not ip:
            warnings.append(
                "binding all interfaces but no LAN IPv4 detected; advertising "
                "127.0.0.1")
            ip = "127.0.0.1"
        return ("0.0.0.0", ip, warnings)
    return (host, host, warnings)


# ---------------------------------------------------------------------------
# TLS keypair lifecycle
# ---------------------------------------------------------------------------

def _cert_decode(path: str) -> dict:
    # _test_decode_cert is what ssl uses internally; available on CPython 3.11.
    return ssl._ssl._test_decode_cert(path)


def _san_entries(decoded: dict):
    return list(decoded.get("subjectAltName") or ())


def san_contains(decoded: dict, host: str) -> bool:
    host = str(host)
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        ip = None
    for kind, val in _san_entries(decoded):
        if ip is not None and kind == "IP Address":
            try:
                if ipaddress.ip_address(val) == ip:
                    return True
            except ValueError:
                continue
        if ip is None and kind == "DNS" and str(val).lower() == host.lower():
            return True
    return False


def _cert_times(decoded: dict):
    nb = decoded.get("notBefore")
    na = decoded.get("notAfter")
    if not nb or not na:
        raise ValueError("certificate is missing validity dates")
    return (ssl.cert_time_to_seconds(nb), ssl.cert_time_to_seconds(na))


def cert_key_match(cert_path: str, key_path: str) -> bool:
    try:
        a = subprocess.run(
            ["openssl", "x509", "-in", cert_path, "-noout", "-pubkey"],
            capture_output=True, timeout=5)
        b = subprocess.run(
            ["openssl", "pkey", "-in", key_path, "-pubout"],
            capture_output=True, timeout=5)
    except (OSError, subprocess.SubprocessError):
        return False
    if a.returncode != 0 or b.returncode != 0:
        return False
    return bool(a.stdout.strip()) and a.stdout.strip() == b.stdout.strip()


def key_mode_ok(key_path: str) -> bool:
    try:
        st = os.stat(key_path)
    except OSError:
        return False
    return stat.S_ISREG(st.st_mode) and (stat.S_IMODE(st.st_mode) & 0o077) == 0


def keypair_status(cert_path: str, key_path: str, host: str,
                   now: Optional[float] = None) -> tuple:
    """Return (ok, decoded_or_None, reason)."""
    if not (os.path.isfile(cert_path) and os.path.isfile(key_path)):
        return (False, None, "missing")
    if not key_mode_ok(key_path):
        return (False, None, "key permissions too open")
    try:
        decoded = _cert_decode(cert_path)
    except Exception:
        return (False, None, "certificate unreadable")
    try:
        not_before, not_after = _cert_times(decoded)
    except Exception:
        return (False, decoded, "certificate dates invalid")
    now = time.time() if now is None else float(now)
    if not_before > now + 60:
        return (False, decoded, "certificate not yet valid")
    if not_after < now + CERT_MIN_VALID_SEC:
        return (False, decoded, "certificate expiring/expired")
    if not cert_key_match(cert_path, key_path):
        return (False, decoded, "certificate/key mismatch")
    for required in ("127.0.0.1", "localhost", host):
        if not san_contains(decoded, required):
            return (False, decoded, "SAN missing %s" % required)
    return (True, decoded, "ok")


def _san_summary(decoded: Optional[dict]) -> list:
    if not decoded:
        return []
    return ["%s:%s" % (kind, val) for kind, val in _san_entries(decoded)]


def generate_keypair(cert_path: str, key_path: str, host: str,
                     days: int = CERT_DAYS) -> None:
    cert_dir = os.path.dirname(os.path.abspath(cert_path))
    os.makedirs(cert_dir, mode=0o700, exist_ok=True)
    os.chmod(cert_dir, 0o700)
    sans = ["DNS:localhost", "IP:127.0.0.1"]
    try:
        ipaddress.ip_address(str(host))
        if str(host) != "127.0.0.1":
            sans.append("IP:%s" % host)
    except ValueError:
        if str(host).lower() != "localhost":
            sans.append("DNS:%s" % host)
    san_arg = ",".join(sans)
    tmp_dir = tempfile.mkdtemp(prefix=".tls-", dir=cert_dir)
    tmp_cert = os.path.join(tmp_dir, "cert.pem")
    tmp_key = os.path.join(tmp_dir, "key.pem")
    try:
        os.chmod(tmp_dir, 0o700)
        cmd = [
            "openssl", "req", "-x509", "-newkey", "ec",
            "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
            "-keyout", tmp_key, "-out", tmp_cert,
            "-days", str(int(days)),
            "-subj", "/CN=timecris-gyro",
            "-addext", "subjectAltName=%s" % san_arg,
        ]
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
        if res.returncode != 0:
            raise TLSError(
                "openssl failed to generate phone certificate: %s" %
                (res.stderr or "").strip().splitlines()[-1:] or "unknown")
        os.chmod(tmp_key, 0o600)
        os.chmod(tmp_cert, 0o644)
        os.replace(tmp_cert, cert_path)
        os.replace(tmp_key, key_path)
    except (OSError, subprocess.SubprocessError) as exc:
        raise TLSError("failed to generate TLS keypair: %s" % exc)
    finally:
        for p in (tmp_cert, tmp_key):
            try:
                if os.path.exists(p):
                    os.unlink(p)
            except OSError:
                pass
        try:
            os.rmdir(tmp_dir)
        except OSError:
            pass


@dataclass
class KeypairResult:
    cert_path: str
    key_path: str
    status: str                 # reused | generated | override
    san: list


def ensure_keypair(cert_dir: str, host: str, cert: Optional[str] = None,
                   key: Optional[str] = None, now: Optional[float] = None,
                   days: int = CERT_DAYS) -> KeypairResult:
    if (cert is None) != (key is None):
        raise TLSError("--cert and --key must be supplied together")
    if cert is not None:
        for label, path in (("--cert", cert), ("--key", key)):
            if not os.path.isfile(path) or not os.access(path, os.R_OK):
                raise TLSError("%s file is missing or unreadable" % label)
        decoded = None
        try:
            decoded = _cert_decode(cert)
        except Exception:
            decoded = None
        return KeypairResult(cert, key, "override", _san_summary(decoded))

    os.makedirs(cert_dir, mode=0o700, exist_ok=True)
    try:
        if stat.S_IMODE(os.stat(cert_dir).st_mode) != 0o700:
            os.chmod(cert_dir, 0o700)
    except OSError as exc:
        raise TLSError("cannot secure certificate directory: %s" % exc)
    cert_path = os.path.join(cert_dir, "cert.pem")
    key_path = os.path.join(cert_dir, "key.pem")
    ok, decoded, _reason = keypair_status(cert_path, key_path, host, now=now)
    if ok:
        return KeypairResult(cert_path, key_path, "reused", _san_summary(decoded))
    generate_keypair(cert_path, key_path, host, days=days)
    # openssl issues the fresh cert against the real clock; validate it now.
    ok2, decoded2, reason2 = keypair_status(cert_path, key_path, host, now=None)
    if not ok2:
        raise TLSError("generated certificate failed validation: %s" % reason2)
    return KeypairResult(cert_path, key_path, "generated", _san_summary(decoded2))


def build_ssl_context(cert_path: str, key_path: str) -> ssl.SSLContext:
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    try:
        ctx.load_cert_chain(cert_path, key_path)
    except (OSError, ssl.SSLError) as exc:
        raise TLSError("cannot load TLS certificate/key: %s" % exc)
    return ctx


# ---------------------------------------------------------------------------
# Viewport / gating
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class WindowInfo:
    pid: int
    owner: str
    layer: int
    bounds: tuple
    alpha: float = 1.0
    onscreen: bool = True


@dataclass(frozen=True)
class GateSnapshot:
    ok: bool
    pid: Optional[int] = None
    window_rect: Optional[tuple] = None
    content_rect: Optional[tuple] = None
    viewport: Optional[tuple] = None
    reason: str = ""


def select_mame_window(windows, pid: int, displays) -> Optional[WindowInfo]:
    """Largest visible layer-0 MAME window owned by ``pid`` fully on a display."""
    best = None
    best_area = 0.0
    for w in windows:
        if int(w.pid) != int(pid):
            continue
        if int(w.layer) != 0:
            continue
        if "mame" not in str(w.owner).lower():
            continue
        if not w.onscreen:
            continue
        if float(w.alpha) <= 0.0:
            continue
        x, y, ww, hh = w.bounds
        if ww < 64 or hh < 64:
            continue
        if not rect_on_any_display(w.bounds, displays):
            continue
        area = rect_area(w.bounds)
        if area > best_area:
            best_area = area
            best = w
    return best


def compute_gate_snapshot(frontmost_pid: Optional[int], windows, displays,
                          manual_rect: Optional[tuple] = None,
                          content_provider: Optional[Callable] = None) -> GateSnapshot:
    """Pure gate evaluation; fail closed when anything is unknown."""
    displays = list(displays or ())
    if not displays:
        return GateSnapshot(False, reason="no active display")
    if not frontmost_pid:
        return GateSnapshot(False, reason="no frontmost application")
    win = select_mame_window(windows, frontmost_pid, displays)
    if win is None:
        return GateSnapshot(False, pid=frontmost_pid,
                            reason="MAME is not frontmost or has no visible window")
    frame = win.bounds
    if manual_rect is not None:
        if manual_rect[2] <= 0 or manual_rect[3] <= 0:
            return GateSnapshot(False, pid=win.pid, window_rect=frame,
                                reason="--rect has non-positive size")
        if not rect_on_any_display(manual_rect, displays):
            return GateSnapshot(False, pid=win.pid, window_rect=frame,
                                reason="--rect is not fully on a display")
        if not rect_contains(frame, manual_rect, 2.0):
            return GateSnapshot(False, pid=win.pid, window_rect=frame,
                                reason="--rect does not fully overlap MAME window")
        return GateSnapshot(True, pid=win.pid, window_rect=frame,
                            content_rect=None, viewport=manual_rect)
    content = None
    if content_provider is not None:
        try:
            content = content_provider(win)
        except Exception:
            content = None
    if content is None:
        return GateSnapshot(False, pid=win.pid, window_rect=frame,
                            reason="content rect unavailable; use --rect")
    cx, cy, cw, ch = content
    if cw <= 0 or ch <= 0:
        return GateSnapshot(False, pid=win.pid, window_rect=frame,
                            reason="invalid content rect")
    # Content rect must be fully inside the visible window (titlebar excluded:
    # shorter than the frame), not merely intersecting it.
    fx, fy, fw, fh = frame
    if not rect_contains(frame, content, 2.0) or ch >= fh - 4.0:
        return GateSnapshot(False, pid=win.pid, window_rect=frame,
                            reason="content rect mismatch")
    try:
        viewport = fit_4_3(content)
    except ValueError:
        return GateSnapshot(False, pid=win.pid, window_rect=frame,
                            reason="invalid viewport")
    # Mapped aim/fire coordinates must stay inside the gated content and a
    # display, never on titlebar/bezel/offscreen pixels or another window.
    if (not rect_contains(content, viewport, 1.0)
            or not rect_on_any_display(viewport, displays)):
        return GateSnapshot(False, pid=win.pid, window_rect=frame,
                            reason="viewport is not fully inside content and a display")
    return GateSnapshot(True, pid=win.pid, window_rect=frame,
                        content_rect=content, viewport=viewport)


def get_display_rects() -> list:
    try:
        import Quartz
        res = Quartz.CGGetActiveDisplayList(32, None, None)
        err, ids, count = res
        rects = []
        if int(err) == 0:
            for did in list(ids or [])[:int(count)]:
                b = Quartz.CGDisplayBounds(did)
                rects.append((float(b.origin.x), float(b.origin.y),
                              float(b.size.width), float(b.size.height)))
        if rects:
            return rects
    except Exception:
        pass
    try:
        import Quartz
        b = Quartz.CGDisplayBounds(Quartz.CGMainDisplayID())
        return [(float(b.origin.x), float(b.origin.y),
                 float(b.size.width), float(b.size.height))]
    except Exception:
        return []


def _ax_point(value) -> Optional[tuple]:
    try:
        import ApplicationServices as AS
        res = AS.AXValueGetValue(value, AS.kAXValueCGPointType, None)
        if isinstance(res, tuple) and res[0]:
            p = res[1]
            return (float(p.x), float(p.y))
    except Exception:
        pass
    return None


def _ax_size(value) -> Optional[tuple]:
    try:
        import ApplicationServices as AS
        res = AS.AXValueGetValue(value, AS.kAXValueCGSizeType, None)
        if isinstance(res, tuple) and res[0]:
            s = res[1]
            return (float(s.width), float(s.height))
    except Exception:
        pass
    return None


def _ax_rect_of(element) -> Optional[tuple]:
    try:
        import ApplicationServices as AS
        e1, pv = AS.AXUIElementCopyAttributeValue(
            element, AS.kAXPositionAttribute, None)
        e2, sv = AS.AXUIElementCopyAttributeValue(
            element, AS.kAXSizeAttribute, None)
        if e1 != 0 or e2 != 0 or pv is None or sv is None:
            return None
        pos = _ax_point(pv)
        size = _ax_size(sv)
        if not pos or not size:
            return None
        return (pos[0], pos[1], size[0], size[1])
    except Exception:
        return None


def get_ax_content_rect(pid: int, frame: tuple) -> Optional[tuple]:
    """Best-effort content rect (titlebar excluded) via Accessibility. Fail closed."""
    try:
        import ApplicationServices as AS
        if not bool(AS.AXIsProcessTrusted()):
            return None
        app = AS.AXUIElementCreateApplication(int(pid))
        err, wins = AS.AXUIElementCopyAttributeValue(
            app, AS.kAXWindowsAttribute, None)
        if err != 0 or not wins:
            return None
        fx, fy, fw, fh = frame
        for win in wins:
            wrect = _ax_rect_of(win)
            if wrect is None:
                continue
            if (abs(wrect[0] - fx) > 10 or abs(wrect[1] - fy) > 10
                    or abs(wrect[2] - fw) > 10 or abs(wrect[3] - fh) > 10):
                continue
            err2, children = AS.AXUIElementCopyAttributeValue(
                win, AS.kAXChildrenAttribute, None)
            if err2 != 0 or not children:
                return None
            best = None
            for child in children:
                err3, role = AS.AXUIElementCopyAttributeValue(
                    child, AS.kAXRoleAttribute, None)
                if err3 != 0 or role not in (
                        "AXGroup", "AXScrollArea", "AXSplitGroup"):
                    continue
                crect = _ax_rect_of(child)
                if crect is None:
                    continue
                cx, cy, cw, ch = crect
                if cw <= 0 or ch <= 0:
                    continue
                # Must be inside the window frame and shorter than it (titlebar
                # excluded). Do not accept the full frame.
                if (cx < fx - 2 or cy < fy - 2
                        or cx + cw > fx + fw + 2 or cy + ch > fy + fh + 2):
                    continue
                if ch >= fh - 4:
                    continue
                if best is None or rect_area(crect) > rect_area(best):
                    best = crect
            return best
    except Exception:
        return None
    return None


def _cg_windows(pid_hint: Optional[int] = None) -> list:
    try:
        import Quartz
        infos = Quartz.CGWindowListCopyWindowInfo(
            Quartz.kCGWindowListOptionOnScreenOnly
            | Quartz.kCGWindowListExcludeDesktopElements,
            Quartz.kCGNullWindowID)
    except Exception:
        return []
    result = []
    for info in infos or ():
        bounds = info.get("kCGWindowBounds")
        if not bounds:
            continue
        try:
            rect = (float(bounds["X"]), float(bounds["Y"]),
                    float(bounds["Width"]), float(bounds["Height"]))
            wi = WindowInfo(
                pid=int(info.get("kCGWindowOwnerPID", 0)),
                owner=str(info.get("kCGWindowOwnerName") or ""),
                layer=int(info.get("kCGWindowLayer", 0)),
                bounds=rect,
                alpha=float(info.get("kCGWindowAlpha", 1.0)),
                onscreen=bool(info.get("kCGWindowIsOnscreen", True)),
            )
        except (KeyError, TypeError, ValueError):
            continue
        result.append(wi)
    return result


class RealGate:
    """Gate using macOS frontmost/window APIs. Never activates/focuses MAME."""

    def __init__(self, manual_rect: Optional[tuple] = None, out=None,
                 displays_provider: Callable = get_display_rects,
                 windows_provider: Callable = _cg_windows,
                 frontmost_provider: Optional[Callable] = None,
                 content_provider: Callable = get_ax_content_rect):
        self.manual_rect = manual_rect
        self.out = out or sys.stdout
        self.displays_provider = displays_provider
        self.windows_provider = windows_provider
        self.frontmost_provider = frontmost_provider or _frontmost_pid
        self.content_provider = content_provider
        self._lock = threading.Lock()
        self._content_cache = None
        self._hint_printed = False

    def _content(self, win: WindowInfo) -> Optional[tuple]:
        key = (win.pid, win.bounds)
        with self._lock:
            cached = self._content_cache
            if cached and cached[0] == key:
                return cached[1]
        rect = self.content_provider(win.pid, win.bounds)
        if rect is not None:
            with self._lock:
                self._content_cache = (key, rect)
        return rect

    def check(self) -> GateSnapshot:
        try:
            front = self.frontmost_provider()
            windows = self.windows_provider()
            displays = self.displays_provider()
        except Exception as exc:
            return GateSnapshot(False, reason="gate probe failed: %r" % (exc,))
        snap = compute_gate_snapshot(
            front, windows, displays, manual_rect=self.manual_rect,
            content_provider=(None if self.manual_rect is not None
                               else self._content))
        if not snap.ok and self.manual_rect is None and \
                "content rect unavailable" in snap.reason:
            with self._lock:
                if not self._hint_printed:
                    self._hint_printed = True
                    try:
                        print(
                            "Hint: could not determine MAME content rect; "
                            "use --rect x,y,w,h to set the inner game viewport",
                            file=self.out, flush=True)
                    except Exception:
                        pass
        return snap


def _frontmost_pid() -> Optional[int]:
    try:
        import AppKit
        app = AppKit.NSWorkspace.sharedWorkspace().frontmostApplication()
        return int(app.processIdentifier()) if app is not None else None
    except Exception:
        return None


# ---------------------------------------------------------------------------
# Output backends
# ---------------------------------------------------------------------------

def post_move(x: float, y: float) -> None:
    """Warp cursor AND post a mouseMoved event (MAME reads NSEvent mouseMoved)."""
    import Quartz
    point = Quartz.CGPointMake(float(x), float(y))
    Quartz.CGWarpMouseCursorPosition(point)
    event = Quartz.CGEventCreateMouseEvent(
        None, Quartz.kCGEventMouseMoved, point, Quartz.kCGMouseButtonLeft)
    Quartz.CGEventPost(Quartz.kCGHIDEventTap, event)


class NoopBackend:
    """No-op backend for live file-bridge slots; never touches OS input."""

    def move(self, x: float, y: float) -> None:
        pass

    def left_down(self) -> None:
        pass

    def left_up(self) -> None:
        pass

    def middle_down(self) -> None:
        pass

    def middle_up(self) -> None:
        pass

    def close(self) -> None:
        pass


class DryRunBackend:
    """Prints timestamped events; performs no OS input."""

    def __init__(self, out=None, clock: Callable = time.monotonic, player: int = 1):
        self.out = out or sys.stdout
        self.clock = clock
        self.player = int(player)
        self._lock = threading.Lock()

    def _emit(self, text: str) -> None:
        with self._lock:
            try:
                self.out.write("[%.3f] P%d %s\n" % (
                    self.clock(), self.player, text))
                self.out.flush()
            except Exception:
                pass

    def move(self, x: float, y: float) -> None:
        self._emit("aim x=%.1f y=%.1f" % (x, y))

    def left_down(self) -> None:
        self._emit("fire")

    def left_up(self) -> None:
        self._emit("release left")

    def middle_down(self) -> None:
        self._emit("pedal down")

    def middle_up(self) -> None:
        self._emit("pedal up")

    def close(self) -> None:
        pass


class RealBackend:
    """Quartz cursor warp + pynput button events. Only called from worker thread."""

    def __init__(self):
        self._lock = threading.Lock()
        self._ctl = None
        self._left = False
        self._middle = False

    def _controller(self):
        if self._ctl is None:
            from pynput.mouse import Controller
            self._ctl = Controller()
        return self._ctl

    def move(self, x: float, y: float) -> None:
        post_move(int(round(x)), int(round(y)))

    def left_down(self) -> None:
        with self._lock:
            from pynput.mouse import Button
            self._controller().press(Button.left)
            self._left = True

    def left_up(self) -> None:
        with self._lock:
            from pynput.mouse import Button
            if self._left:
                self._controller().release(Button.left)
            self._left = False

    def middle_down(self) -> None:
        with self._lock:
            from pynput.mouse import Button
            self._controller().press(Button.middle)
            self._middle = True

    def middle_up(self) -> None:
        with self._lock:
            from pynput.mouse import Button
            if self._middle:
                self._controller().release(Button.middle)
            self._middle = False

    def close(self) -> None:
        try:
            self.left_up()
        finally:
            self.middle_up()


# ---------------------------------------------------------------------------
# Output worker (dedicated thread; coalesces latest aim; guarantees releases)
# ---------------------------------------------------------------------------

class OutputWorker:
    def __init__(self, backend, config, gate_snapshot: Callable,
                 on_gate_lost: Callable):
        self.backend = backend
        self.aim_min_interval = max(0.0, float(config.aim_min_interval))
        self.fire_pulse = max(0.0, float(config.fire_pulse))
        self.gate_snapshot = gate_snapshot
        self.on_gate_lost = on_gate_lost
        self._cond = threading.Condition()
        self._pending_aim = None       # (x, y)
        self._pending_fire = None      # (x, y, epoch, gen)
        self._epoch = 0
        self._fire_gen = 0
        self._desired_pedal = False
        self._release_requested = False
        self._fire_active = False
        self._left_down = False
        self._middle_down = False
        self._last_move = -1e9
        self._stop = False
        self._thread = None

    # -- submission (called from asyncio loop) --
    def start(self) -> None:
        self._thread = threading.Thread(target=self._run, name="gyro-output",
                                        daemon=True)
        self._thread.start()

    def submit_aim(self, x: float, y: float) -> None:
        with self._cond:
            if self._stop:
                return
            self._pending_aim = (float(x), float(y))
            self._cond.notify()

    def submit_fire(self, x: float, y: float) -> bool:
        with self._cond:
            if (self._stop or not self._desired_pedal
                    or self._fire_active or self._pending_fire is not None):
                return False
            self._pending_fire = (float(x), float(y), self._epoch, self._fire_gen)
            self._pending_aim = (float(x), float(y))
            self._fire_active = True
            self._cond.notify()
            return True

    def submit_pedal(self, pressed: bool) -> None:
        """Set the physical foot pedal level (True = DOWN/pressed).

        The pedal is only ever pressed by ControlState while actively aiming
        in play and not in automatic cover. Releasing cancels any active or
        pending trigger pulse first so left-up is always observed before the
        pedal goes up.
        """
        pressed = bool(pressed)
        with self._cond:
            if self._stop:
                return
            if pressed == self._desired_pedal:
                return
            self._desired_pedal = pressed
            if not pressed:
                self._fire_gen += 1
                if self._pending_fire is not None:
                    self._pending_fire = None
                    if not self._left_down:
                        self._fire_active = False
            self._cond.notify()

    def release_all(self) -> None:
        """Cancel pending input, release left+middle (idempotent)."""
        with self._cond:
            self._epoch += 1
            self._fire_gen += 1
            self._pending_aim = None
            self._pending_fire = None
            self._fire_active = False
            self._desired_pedal = False
            self._release_requested = True
            self._cond.notify_all()

    def stop(self) -> None:
        with self._cond:
            self._stop = True
            self._epoch += 1
            self._fire_gen += 1
            self._pending_aim = None
            self._pending_fire = None
            self._fire_active = False
            self._desired_pedal = False
            self._release_requested = True
            self._cond.notify_all()
        if self._thread is not None:
            self._thread.join(timeout=2.0)
        with self._cond:
            self._release_backend_locked()
        try:
            self.backend.close()
        except Exception:
            pass

    # -- worker internals --
    def _release_backend_locked(self) -> None:
        if self._left_down:
            try:
                self.backend.left_up()
            except Exception:
                pass
            self._left_down = False
        self._fire_active = False
        if self._middle_down:
            try:
                self.backend.middle_up()
            except Exception:
                pass
            self._middle_down = False

    def _fail_gate_locked(self) -> None:
        self._epoch += 1
        self._fire_gen += 1
        self._pending_aim = None
        self._pending_fire = None
        self._fire_active = False
        self._desired_pedal = False
        self._release_requested = False
        self._release_backend_locked()

    def _gate_ok(self):
        """Return snapshot if gate OK and viewport usable, else None."""
        try:
            snap = self.gate_snapshot()
        except Exception:
            return None
        if snap is None or not getattr(snap, "ok", False):
            return None
        if getattr(snap, "viewport", None) is None:
            return None
        return snap

    def _has_work_locked(self, now: float) -> bool:
        if self._release_requested:
            return True
        if self._desired_pedal != self._middle_down:
            return True
        if self._pending_fire is not None:
            return True
        if self._pending_aim is not None and \
                now - self._last_move >= self.aim_min_interval:
            return True
        return False

    def _wait_timeout_locked(self, now: float) -> float:
        if self._pending_aim is not None:
            return max(0.0, self.aim_min_interval - (now - self._last_move))
        return 0.05

    def _run(self) -> None:
        try:
            self._run_loop()
        except Exception as exc:
            print("output worker error: %r" % (exc,), file=sys.stderr, flush=True)
            with self._cond:
                self._release_backend_locked()
                self._stop = True

    def _run_loop(self) -> None:
        while True:
            with self._cond:
                while not self._stop and not self._has_work_locked(time.monotonic()):
                    self._cond.wait(timeout=self._wait_timeout_locked(
                        time.monotonic()))
                if self._stop:
                    self._release_backend_locked()
                    break
                if self._release_requested:
                    self._release_requested = False
                    self._release_backend_locked()
                    continue
                action = None
                if self._desired_pedal != self._middle_down:
                    if not self._desired_pedal:
                        # Releasing pedal: trigger must go up before the pedal.
                        if self._left_down:
                            try:
                                self.backend.left_up()
                            except Exception:
                                pass
                            self._left_down = False
                            self._fire_active = False
                        if self._middle_down:
                            try:
                                self.backend.middle_up()
                            except Exception:
                                pass
                        self._middle_down = False
                        continue
                    # Pressing pedal: any active left pulse must go up first.
                    if self._left_down:
                        try:
                            self.backend.left_up()
                        except Exception:
                            pass
                        self._left_down = False
                        self._fire_active = False
                    action = ("pedal", None)
                if action is None and self._pending_fire is not None:
                    cmd = self._pending_fire
                    self._pending_fire = None
                    self._pending_aim = None
                    action = ("fire", cmd)
                if action is None and self._pending_aim is not None and \
                        time.monotonic() - self._last_move >= self.aim_min_interval:
                    ax, ay = self._pending_aim
                    self._pending_aim = None
                    action = ("move", (ax, ay, self._epoch))
                if action is None:
                    continue
            kind, payload = action
            if kind == "pedal":
                if self._gate_ok() is None:
                    self._fail_gate_from_worker()
                    continue
                with self._cond:
                    if self._stop or self._release_requested or not self._desired_pedal:
                        continue
                    try:
                        self.backend.middle_down()
                        self._middle_down = True
                    except Exception:
                        self._middle_down = False
                continue
            if kind == "fire":
                self._do_fire(payload)
                continue
            if kind == "move":
                ax, ay, epoch = payload
                snap = self._gate_ok()
                if snap is None:
                    self._fail_gate_from_worker()
                    continue
                px, py = map_uv(ax, ay, snap.viewport)
                with self._cond:
                    if (self._stop or self._release_requested
                            or epoch != self._epoch):
                        continue
                    try:
                        self.backend.move(px, py)
                        self._last_move = time.monotonic()
                    except Exception:
                        pass

    def _fail_gate_from_worker(self) -> None:
        with self._cond:
            self._fail_gate_locked()
        self._notify_gate_lost()

    def _notify_gate_lost(self) -> None:
        try:
            self.on_gate_lost()
        except Exception:
            pass

    def _do_fire(self, cmd) -> None:
        x, y, epoch, fgen = cmd
        snap = self._gate_ok()
        if snap is None:
            with self._cond:
                self._fail_gate_locked()
            self._notify_gate_lost()
            return
        px, py = map_uv(x, y, snap.viewport)
        down_attempted = False
        try:
            with self._cond:
                invalid = (self._stop or self._release_requested
                           or self._epoch != epoch or self._fire_gen != fgen
                           or not self._desired_pedal)
                if invalid:
                    self._fire_active = False
                    return
                # Position update precedes button down; hold lock across both
                # so hide-on/pause cannot slip in between.
                self.backend.move(px, py)
                self._last_move = time.monotonic()
                down_attempted = True
                self.backend.left_down()
                self._left_down = True
            end = time.monotonic() + self.fire_pulse
            with self._cond:
                while True:
                    remaining = end - time.monotonic()
                    if remaining <= 0:
                        break
                    if (self._stop or self._release_requested
                            or not self._desired_pedal or self._epoch != epoch):
                        break
                    self._cond.wait(timeout=remaining)
        except Exception:
            pass
        finally:
            if down_attempted:
                try:
                    self.backend.left_up()
                except Exception:
                    pass
            with self._cond:
                self._left_down = False
                self._fire_active = False
                self._cond.notify_all()


# ---------------------------------------------------------------------------
# WebSocket message validation
# ---------------------------------------------------------------------------

def _reject_constant(_s):
    raise ValueError("non-finite JSON constant")


def parse_json_message(text: str) -> dict:
    data = json.loads(text, parse_constant=_reject_constant)
    if not isinstance(data, dict):
        raise ValueError("WS message must be a JSON object")
    return data


def validate_aim(data: dict) -> Optional[tuple]:
    if set(data.keys()) != {"type", "x", "y"} or data.get("type") != "aim":
        return None
    x, y = data.get("x"), data.get("y")
    if not (is_finite_number(x) and is_finite_number(y)):
        return None
    x, y = float(x), float(y)
    if not (0.0 <= x <= 1.0 and 0.0 <= y <= 1.0):
        return None
    return (x, y)


def validate_fire(data: dict) -> Optional[tuple]:
    if set(data.keys()) != {"type", "x", "y"} or data.get("type") != "fire":
        return None
    x, y = data.get("x"), data.get("y")
    if not (is_finite_number(x) and is_finite_number(y)):
        return None
    x, y = float(x), float(y)
    if not (0.0 <= x <= 1.0 and 0.0 <= y <= 1.0):
        return None
    return (x, y)


def validate_hide(data: dict) -> Optional[bool]:
    if set(data.keys()) != {"type", "on"} or data.get("type") != "hide":
        return None
    on = data.get("on")
    if type(on) is not bool:
        return None
    return on


def validate_pause(data: dict) -> bool:
    return set(data.keys()) == {"type"} and data.get("type") == "pause"


def validate_preview(data: dict) -> Optional[tuple]:
    """Strictly validate a live-only rough sight preview (display only)."""
    if set(data.keys()) != {"type", "x", "y"} or data.get("type") != "preview":
        return None
    x, y = data.get("x"), data.get("y")
    if not (is_finite_number(x) and is_finite_number(y)):
        return None
    x, y = float(x), float(y)
    if not (0.0 <= x <= 1.0 and 0.0 <= y <= 1.0):
        return None
    return (x, y)


def validate_step(data: dict) -> Optional[int]:
    """Strictly validate a live-only calibration step highlight (display only).

    Step is 0..4 in CALIB_ORDER (center, top-left, top-right, bottom-right,
    bottom-left), or None to clear the Mac dashboard highlight.
    """
    if set(data.keys()) != {"type", "step"} or data.get("type") != "step":
        return None
    step = data.get("step")
    if step is None:
        return None
    if type(step) is not int or not (0 <= step <= 4):
        return None
    return step


def validate_step_message(data: dict) -> bool:
    if set(data.keys()) != {"type", "step"} or data.get("type") != "step":
        return False
    step = data.get("step")
    return step is None or (type(step) is int and 0 <= step <= 4)


def validate_calibrated(data: dict) -> Optional[bool]:
    if set(data.keys()) != {"type", "on"} or data.get("type") != "calibrated":
        return None
    on = data.get("on")
    if type(on) is not bool:
        return None
    return on


def validate_coin(data: dict) -> bool:
    return set(data.keys()) == {"type"} and data.get("type") == "coin"


def compute_allowed_origins(advertised_host: str, port: int, bind_host: str) -> set:
    """Exact Origin allow-list, normalized like browsers serialize it."""
    origins = {origin_for_host(advertised_host, port)}
    # Include loopback origins whenever a loopback Local URL is printable /
    # reachable (loopback bind, wildcard bind, or loopback advertised host).
    if loopback_reachable(bind_host) or is_loopback_host(advertised_host):
        for h in ("127.0.0.1", "localhost", "::1"):
            origins.add(origin_for_host(h, port))
    return origins


# ---------------------------------------------------------------------------
# Server configuration
# ---------------------------------------------------------------------------

@dataclass
class ServerConfig:
    advertised_host: str = "127.0.0.1"
    bind_host: str = "127.0.0.1"
    port: int = 8443
    dry_run: bool = False
    rect: Optional[tuple] = None
    cert_path: Optional[str] = None
    key_path: Optional[str] = None
    cert_dir: str = DEFAULT_CERT_DIR
    static_dir: str = DEFAULT_STATIC_DIR
    pair_timeout: float = PAIR_TIMEOUT_SEC
    stale_timeout: float = STALE_SEC
    gate_poll_interval: float = GATE_POLL_SEC
    heartbeat_interval: float = HEARTBEAT_INTERVAL_SEC
    heartbeat_timeout: float = HEARTBEAT_TIMEOUT_SEC
    fire_pulse: float = FIRE_PULSE_SEC
    aim_min_interval: float = AIM_MIN_INTERVAL_SEC
    max_msg_size: int = MAX_MSG_SIZE
    gate_in_thread: bool = True
    announce: bool = True
    game: str = "timecris"
    backend: Any = None
    gate: Any = None
    token: Optional[str] = None
    slot_tokens: Optional[list] = None
    slot_backends: Optional[list] = None
    out: Any = None
    # Opt-in live phone bridge (play-phones.py). None preserves all normal modes.
    live_dir: Optional[str] = None
    live_mode: str = LIVE_DEFAULT_MODE
    live_gate_seconds: float = LIVE_GATE_SECONDS
    live_publish_interval: float = LIVE_PUBLISH_INTERVAL
    live_fire_pulse: float = LIVE_FIRE_PULSE
    live_coin_pulse: float = LIVE_COIN_PULSE
    live_launch: Optional[Callable[[Any], Any]] = None
    # Opt-in tunnel origin (e.g. an ngrok https URL). When set, phone QR URLs
    # use this exact public origin and WSS Origin checks accept only it.
    public_origin: Optional[str] = None


# ---------------------------------------------------------------------------
# WebSocket connection + control state
# ---------------------------------------------------------------------------

class WSConn:
    def __init__(self, ws):
        self.ws = ws
        self._send_lock = asyncio.Lock()
        self._closed = False

    async def send_json(self, obj) -> bool:
        if self._closed:
            return False
        try:
            text = json.dumps(obj, separators=(",", ":"))
            async with self._send_lock:
                if self._closed:
                    return False
                await self.ws.send_str(text)
            return True
        except Exception:
            return False

    async def close(self, code: int = 1000, message: bytes = b"") -> None:
        self._closed = True
        try:
            await self.ws.close(code=code, message=message)
        except Exception:
            pass


class ControlState:
    def __init__(self, config: ServerConfig, worker: OutputWorker, gate,
                 loop: asyncio.AbstractEventLoop, out, player: int = 1,
                 test_mode: Optional[bool] = None):
        self.config = config
        self.worker = worker
        self.gate = gate
        self.loop = loop
        self.out = out
        self.player = int(player)
        self.game = getattr(config, "game", "timecris")
        self.live = bool(getattr(config, "live_dir", None))
        if test_mode is None:
            test_mode = (False if self.live
                         else bool(config.dry_run or self.game == "timecrs2"))
        self.test_mode = bool(test_mode) and not self.live
        self.controller: Optional[WSConn] = None
        self.paused = False
        self.stale = False
        self.have_aim = False
        self.last_fresh: Optional[float] = None
        self.hiding = False
        self.calibrated = False
        self.live_launched = False
        self.live_x = 0.5
        self.live_y = 0.5
        # Rough calibration/aim preview for the keyed loopback dashboard only.
        # Deliberately separate from aim freshness, gate/readiness and bridge
        # output; never logged and never forwarded to MAME.
        self.preview = None
        # Requested calibration step for the Mac dashboard highlight only.
        self.step = None
        self.fire_until = 0.0
        self.coin_until = 0.0
        self.gate_ok = True if self.live else self.test_mode
        self.gate_reason = ""
        self.ready_sent = False
        self.reported_active: Optional[bool] = None
        self._dry_viewport = config.rect if config.rect is not None else (0.0, 0.0, 1.0, 1.0)

    # -- active/status --
    def live_fresh(self, now: Optional[float] = None) -> bool:
        if self.controller is None or not self.calibrated:
            return False
        if self.paused or self.stale or not self.have_aim:
            return False
        if self.last_fresh is None:
            return False
        now = time.monotonic() if now is None else now
        return (now - self.last_fresh) <= float(self.config.stale_timeout)

    def compute_active(self) -> bool:
        if self.controller is None:
            return False
        if self.live:
            return bool(self.live_launched and self.live_fresh())
        if self.test_mode:
            return True
        return bool(self.gate_ok and not self.paused and not self.stale)

    async def refresh_status(self) -> None:
        if not self.ready_sent or self.controller is None:
            return
        active = self.compute_active()
        if active != self.reported_active:
            self.reported_active = active
            await self.controller.send_json({"type": "status", "active": active})

    # -- gate --
    def gate_snapshot_now(self) -> GateSnapshot:
        if self.test_mode or self.live:
            return GateSnapshot(True, viewport=self._dry_viewport)
        try:
            return self.gate.check()
        except Exception as exc:
            return GateSnapshot(False, reason="gate error: %r" % (exc,))

    async def _gate_check_async(self) -> GateSnapshot:
        if self.test_mode or self.live:
            return GateSnapshot(True, viewport=self._dry_viewport)
        try:
            if self.config.gate_in_thread:
                return await asyncio.to_thread(self.gate.check)
            return self.gate.check()
        except Exception as exc:
            return GateSnapshot(False, reason="gate error: %r" % (exc,))

    def _apply_gate_snapshot_sync(self, snap) -> bool:
        ok = bool(snap is not None and getattr(snap, "ok", False)
                  and getattr(snap, "viewport", None) is not None)
        self.gate_reason = getattr(snap, "reason", "") if snap is not None else ""
        if ok:
            self.gate_ok = True
            if getattr(snap, "viewport", None) is not None:
                self._dry_viewport = snap.viewport
        else:
            self.gate_ok = False
        return ok

    async def prepare_initial(self) -> None:
        if not self.test_mode and not self.live:
            snap = await self._gate_check_async()
            self._apply_gate_snapshot_sync(snap)

    async def apply_gate_snapshot(self, snap) -> None:
        was_ok = self.gate_ok
        ok = self._apply_gate_snapshot_sync(snap)
        if not ok and (was_ok or self.hiding):
            self.hiding = False
            self.worker.release_all()
        await self.refresh_status()

    def schedule_gate_lost(self) -> None:
        try:
            self.loop.call_soon_threadsafe(
                lambda: asyncio.ensure_future(self.handle_worker_gate_lost()))
        except RuntimeError:
            pass

    async def handle_worker_gate_lost(self) -> None:
        self.gate_ok = False
        self.hiding = False
        self.worker.release_all()
        await self.refresh_status()

    # -- session lifecycle --
    def attach(self, conn: WSConn) -> None:
        self.controller = conn
        self.paused = False
        self.stale = False
        self.have_aim = False
        self.last_fresh = None
        self.hiding = False
        self.calibrated = False
        self.preview = None
        self.step = None
        self.fire_until = 0.0
        self.coin_until = 0.0
        self.gate_ok = True if self.live else self.test_mode
        self.gate_reason = ""
        self.ready_sent = False
        self.reported_active = None
        self.worker.release_all()

    def mark_ready(self, active: bool) -> None:
        self.ready_sent = True
        self.reported_active = bool(active)

    def detach(self, conn: Optional[WSConn] = None) -> None:
        if conn is not None and self.controller is not conn:
            return
        self.controller = None
        self.paused = False
        self.stale = False
        self.have_aim = False
        self.last_fresh = None
        self.hiding = False
        self.calibrated = False
        self.preview = None
        self.step = None
        self.fire_until = 0.0
        self.coin_until = 0.0
        self.ready_sent = False
        self.reported_active = None
        self.worker.release_all()

    def force_release(self) -> None:
        self.controller = None
        self.paused = False
        self.stale = False
        self.have_aim = False
        self.last_fresh = None
        self.hiding = False
        self.calibrated = False
        self.preview = None
        self.step = None
        self.fire_until = 0.0
        self.coin_until = 0.0
        self.ready_sent = False
        self.reported_active = None
        self.worker.release_all()

    # -- client messages --
    async def handle_message(self, data: dict, conn: WSConn) -> bool:
        if conn is not self.controller:
            return False
        t = data.get("type")
        if t == "aim":
            xy = validate_aim(data)
            if xy is None:
                return False
            await self.on_aim(xy[0], xy[1])
            return True
        if t == "fire":
            xy = validate_fire(data)
            if xy is None:
                return False
            await self.on_fire(xy[0], xy[1])
            return True
        if t == "hide":
            on = validate_hide(data)
            if on is None:
                return False
            await self.on_hide(on)
            return True
        if t == "pause":
            if not validate_pause(data):
                return False
            await self.on_pause()
            return True
        if t == "calibrated":
            on = validate_calibrated(data)
            if on is None or not self.live:
                return False
            await self.on_calibrated(on)
            return True
        if t == "coin":
            if not validate_coin(data) or not self.live:
                return False
            await self.on_coin()
            return True
        if t == "preview":
            xy = validate_preview(data)
            if xy is None or not self.live:
                return False
            await self.on_preview(xy[0], xy[1])
            return True
        if t == "step":
            if not self.live or not validate_step_message(data):
                return False
            await self.on_step(data.get("step"))
            return True
        return False

    def _sync_pedal(self) -> None:
        """Drive the physical foot pedal for non-live output.

        Active aiming in play -> pedal DOWN/pressed. Automatic cover, idle,
        paused, stale, gate-lost, detached or calibrating -> pedal UP/released.
        Live mode uses the app-level bridge file with an explicit pedal field.
        """
        if self.live:
            return
        want = bool(self.have_aim and not self.hiding
                    and self.compute_active())
        self.worker.submit_pedal(want)

    async def on_aim(self, x: float, y: float) -> None:
        if self.live and not self.calibrated:
            return
        now = time.monotonic()
        self.paused = False
        self.stale = False
        self.have_aim = True
        self.last_fresh = now
        self._sync_pedal()
        if self.live:
            self.live_x = clamp01(x)
            self.live_y = clamp01(y)
        elif self.test_mode or self.gate_ok:
            self.worker.submit_aim(x, y)
        await self.refresh_status()

    async def on_fire(self, x: float, y: float) -> None:
        if self.paused or self.stale:
            return
        if not self.compute_active():
            return
        now = time.monotonic()
        self.have_aim = True
        self.last_fresh = now
        if self.hiding:
            return
        self._sync_pedal()
        if self.live:
            self.live_x = clamp01(x)
            self.live_y = clamp01(y)
            self.fire_until = now + float(self.config.live_fire_pulse)
            return
        self.worker.submit_fire(x, y)

    async def on_hide(self, on: bool) -> None:
        if self.paused or self.stale:
            return
        if self.live and not self.calibrated:
            return
        if on:
            if not self.compute_active() or self.hiding:
                return
            self.hiding = True
            self._sync_pedal()
        else:
            self.hiding = False
            self._sync_pedal()

    async def on_preview(self, x: float, y: float) -> None:
        """Store a display-only rough sight preview for the local dashboard.

        Never touches last_fresh/have_aim/paused/stale, live_x/live_y, the
        gate, or the MAME bridge, and is accepted only in live mode.
        """
        if not self.live or self.controller is None:
            return
        # Once calibrated, an explicit pause (hidden/blur) hides the marker;
        # further previews are ignored until fresh aim unpauses the slot.
        if self.paused and self.calibrated:
            return
        self.preview = {"x": float(x), "y": float(y), "at": time.monotonic()}

    async def on_step(self, step) -> None:
        """Store a display-only requested calibration step for the dashboard.

        Never touches freshness, readiness, gate, launch, preview or bridge.
        """
        if not self.live or self.controller is None:
            return
        self.step = None if step is None else int(step)

    async def on_calibrated(self, on: bool) -> None:
        if not self.live:
            return
        self.step = None
        if on:
            self.calibrated = True
        else:
            self.calibrated = False
            self.hiding = False
            self.preview = None
            self.fire_until = 0.0
            self.coin_until = 0.0
        await self.refresh_status()

    async def on_coin(self) -> None:
        if not self.live or self.paused or self.stale:
            return
        if not self.compute_active():
            return
        now = time.monotonic()
        self.coin_until = now + float(self.config.live_coin_pulse)

    async def on_pause(self) -> None:
        self.paused = True
        self.stale = False
        self.have_aim = False
        self.last_fresh = None
        self.hiding = False
        self.preview = None
        self.step = None
        self.fire_until = 0.0
        self.coin_until = 0.0
        self.worker.release_all()
        await self.refresh_status()

    async def check_stale(self, now: Optional[float] = None) -> None:
        now = time.monotonic() if now is None else now
        if self.preview is not None and (now - self.preview["at"]) > LIVE_PREVIEW_STALE_SEC:
            self.preview = None
        if self.controller is None or self.paused or self.stale:
            return
        if not self.have_aim or self.last_fresh is None:
            return
        if now - self.last_fresh > self.config.stale_timeout:
            self.stale = True
            self.hiding = False
            self.preview = None
            self.fire_until = 0.0
            self.coin_until = 0.0
            self.worker.release_all()
            await self.refresh_status()


# ---------------------------------------------------------------------------
# GyroServer
# ---------------------------------------------------------------------------

@dataclass
class GameSlot:
    player: int
    token: str
    backend: Any = None
    worker: Optional[OutputWorker] = None
    state: Optional[ControlState] = None
    url: Optional[str] = None


class GyroServer:
    def __init__(self, config: ServerConfig):
        if not (0 <= int(config.port) <= 65535):
            raise ConfigError("--port must be between 0 and 65535")
        game = str(getattr(config, "game", "timecris") or "timecris")
        if game not in GAME_CHOICES:
            raise ConfigError("--game must be one of: %s" % ", ".join(GAME_CHOICES))
        self.config = config
        self.game = game
        self.player_count = GAME_PLAYERS[game]
        self.live = bool(getattr(config, "live_dir", None))
        self.test_only = (game == "timecrs2") and not self.live
        self.out = config.out if config.out is not None else sys.stdout
        self.slots = self._make_slots(config)
        self.token = self.slots[0].token
        self.tokens = [s.token for s in self.slots]
        self.backend = None
        self.gate = None
        self.worker: Optional[OutputWorker] = None
        self.state: Optional[ControlState] = None
        self.port: Optional[int] = None
        self.url: Optional[str] = None
        self.urls: list = []
        self.allowed_origins: set = set()
        self.cert_path = None
        self.cert_key_path = None
        self.cert_status = ""
        self.cert_san = []
        self._loop = None
        self._app = None
        self._runner = None
        self._site = None
        self._started = False
        self.live_mode = (str(getattr(config, "live_mode", LIVE_DEFAULT_MODE) or LIVE_DEFAULT_MODE)
                          if self.live else LIVE_DEFAULT_MODE)
        self._live_mode_locked = False
        self._live_phase = "waiting"
        self._live_launched = False
        self._live_seq = {1: 0, 2: 0}
        self._live_both_since: Optional[float] = None
        self._live_tasks: list = []
        self._live_launch_task = None

    def _make_slots(self, cfg: ServerConfig) -> list:
        if self.player_count == 2:
            provided = getattr(cfg, "slot_tokens", None)
            if provided is not None:
                if (not isinstance(provided, (list, tuple))
                        or len(provided) != 2
                        or not all(isinstance(t, str) and t for t in provided)
                        or provided[0] == provided[1]):
                    raise ConfigError(
                        "timecrs2 requires two distinct slot tokens")
                tokens = list(provided)
            else:
                tokens = []
                first = getattr(cfg, "token", None)
                if first:
                    tokens.append(first)
                while len(tokens) < 2:
                    t = generate_token()
                    if t not in tokens:
                        tokens.append(t)
            return [GameSlot(player=i + 1, token=tokens[i]) for i in range(2)]
        tok = cfg.token if cfg.token is not None else generate_token()
        return [GameSlot(player=1, token=tok)]

    def _make_backends(self, cfg: ServerConfig, slots: list) -> list:
        dry = bool(cfg.dry_run)
        if self.live:
            supplied = []
            if getattr(cfg, "backend", None) is not None:
                supplied.append(cfg.backend)
            if getattr(cfg, "slot_backends", None) is not None:
                if not isinstance(cfg.slot_backends, (list, tuple)):
                    raise ConfigError("slot_backends must be a list")
                supplied.extend(cfg.slot_backends)
            for b in supplied:
                if isinstance(b, RealBackend):
                    raise ConfigError("RealBackend is not allowed in live bridge mode")
            return [NoopBackend() for _ in slots]
        if self.test_only:
            provided = getattr(cfg, "slot_backends", None)
            if provided is not None:
                if (not isinstance(provided, (list, tuple))
                        or len(provided) != len(slots)):
                    raise ConfigError(
                        "slot_backends must have %d entries" % len(slots))
                backends = list(provided)
                for b in backends:
                    if isinstance(b, RealBackend):
                        raise ConfigError(
                            "RealBackend is not allowed in timecrs2 test mode")
                return backends
            if cfg.backend is not None:
                if isinstance(cfg.backend, RealBackend):
                    raise ConfigError(
                        "RealBackend is not allowed in timecrs2 test mode")
                return [cfg.backend for _ in slots]
            # Time Crisis II has no shared-mouse OS backend yet: always
            # calibration/test output, never OS input, even without --dry-run.
            return [DryRunBackend(out=self.out, player=s.player) for s in slots]
        if cfg.backend is not None:
            return [cfg.backend]
        if dry:
            return [DryRunBackend(out=self.out, player=1)]
        return [RealBackend()]

    def _slot_for_token(self, token: str) -> Optional[GameSlot]:
        tb = token.encode("utf-8", "replace")
        matches = []
        for slot in self.slots:
            try:
                matched = hmac.compare_digest(tb, slot.token.encode("utf-8"))
            except Exception:
                matched = False
            if matched:
                matches.append(slot)
        if len(matches) == 1:
            return matches[0]
        return None

    # -- startup/teardown --
    async def start(self):
        cfg = self.config
        if (cfg.cert_path is None) != (cfg.key_path is None):
            raise TLSError("--cert and --key must be supplied together")
        if cfg.rect is not None:
            rx, ry, rw, rh = cfg.rect
            if not all(math.isfinite(float(v)) for v in (rx, ry, rw, rh)) \
                    or float(rw) <= 0 or float(rh) <= 0:
                raise ConfigError("--rect width/height must be positive")
        if self.live:
            live_dir = str(cfg.live_dir)
            if not os.path.isabs(live_dir) or not os.path.isdir(live_dir):
                raise ConfigError("live_dir must be an existing absolute directory")
            if self.live_mode not in LIVE_MODES:
                raise ConfigError("live_mode must be one of: %s" % ", ".join(LIVE_MODES))
            if float(cfg.live_gate_seconds) < 0 or float(cfg.live_publish_interval) <= 0:
                raise ConfigError("invalid live bridge timing")
        public = (normalize_public_origin(cfg.public_origin)
                  if cfg.public_origin is not None else None)
        keypair = ensure_keypair(cfg.cert_dir, cfg.advertised_host,
                                 cert=cfg.cert_path, key=cfg.key_path)
        ctx = build_ssl_context(keypair.cert_path, keypair.key_path)
        self.cert_path = keypair.cert_path
        self.cert_key_path = keypair.key_path
        self.cert_status = keypair.status
        self.cert_san = keypair.san
        self.out = cfg.out if cfg.out is not None else sys.stdout

        dry = bool(cfg.dry_run)
        self._loop = asyncio.get_running_loop()
        backends = self._make_backends(cfg, self.slots)
        gate = None
        if not self.test_only and not self.live:
            if cfg.gate is not None:
                gate = cfg.gate
            elif not dry:
                if cfg.rect is not None:
                    displays = get_display_rects()
                    if displays and not rect_on_any_display(cfg.rect, displays):
                        raise ConfigError("--rect is not on any active display")
                gate = RealGate(manual_rect=cfg.rect, out=self.out)
        self.gate = gate
        for slot, backend in zip(self.slots, backends):
            slot.backend = backend
            worker = OutputWorker(
                backend, cfg,
                (lambda sl=slot: self._gate_snapshot_now(sl)),
                (lambda sl=slot: self._schedule_gate_lost(sl)))
            state = ControlState(cfg, worker, gate, self._loop, self.out,
                                 player=slot.player,
                                 test_mode=(False if self.live
                                            else (self.test_only or dry)))
            slot.worker = worker
            slot.state = state
            worker.start()
        self.backend = self.slots[0].backend
        self.worker = self.slots[0].worker
        self.state = self.slots[0].state
        runner = None
        try:
            app = web.Application()
            app.router.add_get("/", self.handle_index)
            app.router.add_get("/aim.js", self.handle_aim_js)
            app.router.add_get("/ws", self.handle_ws)
            runner = web.AppRunner(app, access_log=None)
            await runner.setup()
            site = web.TCPSite(runner, cfg.bind_host, int(cfg.port),
                               ssl_context=ctx)
            await site.start()
            self._app = app
            self._runner = runner
            self._site = site
            sockets = site._server.sockets if site._server is not None else ()
            self.port = int(sockets[0].getsockname()[1]) if sockets else int(cfg.port)
            if public is not None:
                pub_origin, pub_host, pub_port = public
                self.allowed_origins = {pub_origin}
                self.urls = [build_url(pub_host, pub_port, s.token)
                             for s in self.slots]
            else:
                self.allowed_origins = compute_allowed_origins(
                    cfg.advertised_host, self.port, cfg.bind_host)
                self.urls = [build_url(cfg.advertised_host, self.port, s.token)
                             for s in self.slots]
            for slot, url in zip(self.slots, self.urls):
                slot.url = url
            self.url = self.urls[0]
            self._started = True
            if self.live:
                self._start_live()
            if cfg.announce:
                self.print_startup()
        except Exception:
            self._started = False
            if runner is not None:
                try:
                    await runner.cleanup()
                except Exception:
                    pass
            for slot in self.slots:
                if slot.worker is not None:
                    slot.worker.stop()
                if slot.state is not None:
                    slot.state.force_release()
            raise
        return self

    def _gate_snapshot_now(self, slot=None):
        state = slot.state if slot is not None else self.state
        if state is None:
            return GateSnapshot(False, reason="not ready")
        return state.gate_snapshot_now()

    def _schedule_gate_lost(self, slot=None):
        state = slot.state if slot is not None else self.state
        if state is not None:
            state.schedule_gate_lost()

    async def stop(self) -> None:
        if not self._started and self._runner is None:
            return
        self._started = False
        for task in self._live_tasks:
            task.cancel()
        if self._live_tasks:
            await asyncio.gather(*self._live_tasks, return_exceptions=True)
        self._live_tasks = []
        if self.live and self._live_launched:
            for slot in self.live_slots():
                self._publish_live_neutral(slot)
        if self._live_launch_task is not None:
            if not self._live_launch_task.done():
                self._live_launch_task.cancel()
            await asyncio.gather(self._live_launch_task, return_exceptions=True)
            self._live_launch_task = None
        conns = []
        for slot in self.slots:
            if slot.state is not None and slot.state.controller is not None:
                conns.append(slot.state.controller)
        try:
            for conn in conns:
                await conn.close(code=1001, message=b"server shutdown")
            if self._runner is not None:
                try:
                    await self._runner.cleanup()
                except Exception:
                    pass
        finally:
            self._runner = None
            self._site = None
            self._app = None
            for slot in self.slots:
                if slot.state is not None:
                    slot.state.force_release()
                if slot.worker is not None:
                    slot.worker.stop()

    # -- opt-in live two-phone bridge --
    def _start_live(self) -> None:
        cfg = self.config
        for role in LIVE_ROLES:
            for name in (role + ".txt", "." + role + ".txt.tmp"):
                try:
                    os.unlink(os.path.join(cfg.live_dir, name))
                except OSError:
                    pass
        self._live_phase = "waiting"
        self._live_launched = False
        self._live_mode_locked = False
        self._live_both_since = None
        self._live_seq = {1: 0, 2: 0}
        self._live_tasks = [
            asyncio.ensure_future(self._live_publisher_loop()),
            asyncio.ensure_future(self._live_gate_loop()),
        ]

    def live_slots(self) -> list:
        if self.live and self.live_mode == "solo":
            return [s for s in self.slots if s.player == 1]
        return list(self.slots)

    def live_slot_enabled(self, slot) -> bool:
        if not self.live:
            return True
        if self.live_mode == "solo":
            return slot.player == 1
        return True

    def live_mode_locked_now(self) -> bool:
        if self._live_mode_locked or self._live_launched:
            return True
        if self._live_phase in ("launching", "playing", "exited"):
            return True
        return any(s.state is not None and s.state.controller is not None
                   for s in self.slots)

    def set_live_mode(self, mode: str) -> dict:
        """Switch linked/solo before pairing; locks once paired or launching."""
        if not self.live:
            raise ConfigError("session mode is only available in live bridge mode")
        if mode not in LIVE_MODES:
            raise ConfigError("mode must be one of: %s" % ", ".join(LIVE_MODES))
        if mode == self.live_mode:
            return self.live_snapshot()
        if self.live_mode_locked_now():
            raise LiveModeLocked("mode is locked once a phone pairs or the game launches")
        self.live_mode = mode
        self._live_both_since = None
        return self.live_snapshot()

    def live_slot_ready(self, slot, now: Optional[float] = None) -> bool:
        st = slot.state
        return bool(st is not None and st.live_fresh(now))

    def live_snapshot(self) -> dict:
        now = time.monotonic()
        gate_ms = max(1, int(round(float(self.config.live_gate_seconds) * 1000)))
        progress = 0
        if self._live_both_since is not None and not self._live_launched:
            progress = int(round((now - self._live_both_since) * 1000))
            progress = max(0, min(gate_ms, progress))
        slots = []
        for slot in self.live_slots():
            st = slot.state
            paired = bool(st is not None and st.controller is not None)
            calibrated = bool(st is not None and st.calibrated)
            fresh = bool(st is not None and st.live_fresh(now))
            preview = None
            if (st is not None and st.controller is not None
                    and st.preview is not None
                    and not (st.paused and st.calibrated) and not st.stale):
                age = now - float(st.preview["at"])
                if 0.0 <= age <= LIVE_PREVIEW_STALE_SEC:
                    preview = {
                        "x": float(st.preview["x"]),
                        "y": float(st.preview["y"]),
                        "approximate": not calibrated,
                        "age_ms": int(round(age * 1000.0)),
                    }
            slots.append({
                "player": slot.player,
                "side": LIVE_ROLES[slot.player - 1],
                "paired": paired,
                "calibrated": calibrated,
                "fresh": fresh,
                "ready": bool(paired and calibrated and fresh),
                "active": bool(st is not None and st.compute_active()),
                "preview": preview,
                "step": (int(st.step) if st is not None and st.step is not None
                         and st.controller is not None else None),
            })
        both_ready = bool(slots) and all(s["ready"] for s in slots)
        return {
            "phase": self._live_phase,
            "launched": self._live_launched,
            "mode": self.live_mode,
            "mode_locked": self.live_mode_locked_now(),
            "both_ready": both_ready,
            "gate_ms": gate_ms,
            "progress_ms": progress,
            "slots": slots,
        }

    async def set_live_phase(self, phase: str) -> None:
        self._live_phase = str(phase)
        await self._broadcast_live()

    async def _broadcast_live(self) -> None:
        for slot in self.slots:
            st = slot.state
            if st is None:
                continue
            if st.controller is not None:
                await st.controller.send_json(
                    {"type": "live", "phase": self._live_phase})
            await st.refresh_status()

    async def _live_gate_loop(self) -> None:
        cfg = self.config
        gate_sec = max(0.0, float(cfg.live_gate_seconds))
        step = max(0.005, min(0.02, gate_sec / 10.0 if gate_sec > 0 else 0.02,
                             float(cfg.stale_timeout) / 4.0))
        while True:
            await asyncio.sleep(step)
            if self._live_launched:
                continue
            now = time.monotonic()
            ready = all(self.live_slot_ready(s, now) for s in self.live_slots())
            if not ready:
                self._live_both_since = None
                continue
            if self._live_both_since is None:
                self._live_both_since = now
            if now - self._live_both_since >= gate_sec:
                self._trigger_live_launch()

    def _trigger_live_launch(self) -> None:
        if self._live_launched:
            return
        self._live_launched = True
        self._live_mode_locked = True
        self._live_phase = "playing"
        for slot in self.live_slots():
            st = slot.state
            if st is not None:
                st.live_launched = True
                st.hiding = False
                st.fire_until = 0.0
                st.coin_until = 0.0
        self._live_launch_task = asyncio.ensure_future(self._do_live_launch())

    async def _do_live_launch(self) -> None:
        await self._broadcast_live()
        cb = self.config.live_launch
        if cb is None:
            return
        try:
            res = cb(self)
            if hasattr(res, "__await__"):
                await res
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            print("live launch callback failed: %r" % (exc,),
                  file=sys.stderr, flush=True)

    async def _live_publisher_loop(self) -> None:
        cfg = self.config
        interval = max(0.001, float(cfg.live_publish_interval))
        while True:
            await asyncio.sleep(interval)
            if not self._live_launched:
                continue
            now = time.monotonic()
            for slot in self.live_slots():
                self._publish_live_slot(slot, now)

    def _publish_live_neutral(self, slot) -> None:
        """Publish a strictly newer all-zero neutral line (pedal released)."""
        seq = self._live_seq.get(slot.player, 0) + 1
        self._live_seq[slot.player] = seq
        line = "%d 5000 5000 0 0 0 0\n" % seq
        role = LIVE_ROLES[slot.player - 1]
        path = os.path.join(self.config.live_dir, role + ".txt")
        tmp = os.path.join(self.config.live_dir, "." + role + ".txt.tmp")
        try:
            with open(tmp, "w", encoding="ascii", newline="\n") as f:
                f.write(line)
                f.flush()
            os.replace(tmp, path)
        except OSError:
            pass

    def _publish_live_slot(self, slot, now: float) -> None:
        st = slot.state
        seq = self._live_seq.get(slot.player, 0) + 1
        self._live_seq[slot.player] = seq
        if st is not None and st.live_fresh(now):
            x = int(round(clamp01(st.live_x) * 10000.0))
            y = int(round(clamp01(st.live_y) * 10000.0))
            cover = 1 if st.hiding else 0
            # Explicit physical pedal level: DOWN while actively playing,
            # UP in automatic cover. Never derived from cover by the bridge.
            pedal = 0 if st.hiding else 1
            fire = 1 if (not st.hiding and now < st.fire_until) else 0
            coin = 1 if now < st.coin_until else 0
        else:
            x = y = 5000
            fire = cover = pedal = coin = 0
        line = "%d %d %d %d %d %d %d\n" % (
            seq, x, y, fire, cover, pedal, coin)
        role = LIVE_ROLES[slot.player - 1]
        path = os.path.join(self.config.live_dir, role + ".txt")
        tmp = os.path.join(self.config.live_dir, "." + role + ".txt.tmp")
        try:
            with open(tmp, "w", encoding="ascii", newline="\n") as f:
                f.write(line)
                f.flush()
            os.replace(tmp, path)
        except OSError:
            pass

    # -- startup info --
    def print_startup(self) -> None:
        out = self.out
        cfg = self.config
        label = GAME_LABELS.get(self.game, self.game)
        print("timecris-gyro server listening", file=out, flush=True)
        print("Listening: https://%s:%d (bound %s:%d)" % (
            format_host(cfg.advertised_host), self.port, cfg.bind_host, self.port),
            file=out)
        print("TLS: cert=%s (%s) SAN=%s" % (
            self.cert_path, self.cert_status, ", ".join(self.cert_san) or "none"),
            file=out)
        print("Game: %s (%s; %d player%s)" % (
            self.game, label, self.player_count,
            "" if self.player_count == 1 else "s"), file=out)
        if self.live:
            print("Live phone bridge: two phones -> %s (file output only; "
                  "no OS mouse input)" % cfg.live_dir, file=out)
        elif self.test_only:
            print("TC2 test-only: calibration/test mode; no OS mouse input will "
                  "be posted (Time Crisis II has no shared-mouse backend)",
                  file=out)
        if cfg.dry_run:
            print("Dry-run: no OS mouse input will be posted", file=out)
        elif not self.test_only and not self.live:
            print_preflight_hint(out)
        # Only print a Local URL when the listener actually accepts loopback
        # connections (a specific LAN-IP bind does not), so every printed URL
        # can pair.
        local_loop = local_url_enabled(cfg.advertised_host, cfg.bind_host)
        if self.player_count == 1:
            slot = self.slots[0]
            print("Phone URL: %s" % slot.url, file=out)
            if local_loop:
                print("Local URL: %s" % build_url(
                    "127.0.0.1", self.port, slot.token), file=out)
            print("QR (scan with phone camera):", file=out)
            try:
                out.write(render_qr(slot.url))
            except Exception as exc:
                print("QR generation failed: %s" % exc, file=out)
        else:
            for slot in self.slots:
                print("P%d Phone URL: %s" % (slot.player, slot.url), file=out)
                if local_loop:
                    print("P%d Local URL: %s" % (
                        slot.player,
                        build_url("127.0.0.1", self.port, slot.token)),
                        file=out)
                print("P%d QR (scan with phone camera):" % slot.player, file=out)
                try:
                    out.write(render_qr(slot.url))
                except Exception as exc:
                    print("QR generation failed for P%d: %s" % (
                        slot.player, exc), file=out)
        out.flush()

    # -- HTTP routes --
    def _read_static(self, filename: str) -> Optional[bytes]:
        path = os.path.join(self.config.static_dir, filename)
        try:
            with open(path, "rb") as f:
                return f.read()
        except OSError:
            return None

    async def handle_index(self, request):
        body = self._read_static("index.html")
        if body is None:
            return web.Response(status=404, text="index.html missing",
                                content_type="text/plain")
        return web.Response(body=body, content_type="text/html",
                            charset="utf-8",
                            headers={"Cache-Control": "no-store"})

    async def handle_aim_js(self, request):
        body = self._read_static("aim.js")
        if body is None:
            return web.Response(status=404, text="aim.js missing",
                                content_type="text/plain")
        return web.Response(body=body, content_type="text/javascript",
                            headers={"Cache-Control": "no-store"})

    # -- WebSocket --
    async def _read_pair(self, ws, timeout: float):
        deadline = time.monotonic() + float(timeout)
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return (None, "timeout")
            try:
                msg = await asyncio.wait_for(ws.receive(), timeout=remaining)
            except asyncio.TimeoutError:
                return (None, "timeout")
            if msg.type == WSMsgType.PING:
                try:
                    await ws.pong(msg.data)
                except Exception:
                    return (None, "closed")
                continue
            if msg.type == WSMsgType.PONG:
                continue
            if msg.type != WSMsgType.TEXT:
                return (None, "nontext")
            if len(msg.data.encode("utf-8")) > int(self.config.max_msg_size):
                return (None, "too_big")
            try:
                data = parse_json_message(msg.data)
            except (ValueError, TypeError):
                return (None, "malformed")
            if (set(data.keys()) != {"type", "token"}
                    or data.get("type") != "pair"
                    or not isinstance(data.get("token"), str)):
                return (None, "malformed")
            return (data, None)

    async def _safe_close(self, ws, code: int, message: bytes) -> None:
        try:
            await ws.close(code=code, message=message)
        except Exception:
            pass

    async def _stale_task(self, state: ControlState, cfg: ServerConfig) -> None:
        step = max(0.01, min(0.05, float(cfg.stale_timeout) / 4.0))
        while True:
            await asyncio.sleep(step)
            await state.check_stale()

    async def _gate_task(self, state: ControlState, cfg: ServerConfig) -> None:
        interval = max(0.005, float(cfg.gate_poll_interval))
        while True:
            await asyncio.sleep(interval)
            snap = await state._gate_check_async()
            await state.apply_gate_snapshot(snap)

    async def _heartbeat_task(self, ws, conn: WSConn, activity: list,
                              cfg: ServerConfig) -> None:
        interval = max(0.005, float(cfg.heartbeat_interval))
        timeout = max(0.01, float(cfg.heartbeat_timeout))
        next_ping = time.monotonic() + interval
        step = max(0.005, min(0.25, interval / 2.0, timeout / 4.0))
        while not ws.closed:
            now = time.monotonic()
            if now - activity[0] > timeout:
                await conn.close(code=CLOSE_HEARTBEAT,
                                 message=b"heartbeat timeout")
                return
            if now >= next_ping:
                try:
                    await ws.ping()
                except Exception:
                    return
                next_ping = now + interval
            await asyncio.sleep(step)

    async def handle_ws(self, request):
        cfg = self.config
        origin = request.headers.get("Origin")
        if origin not in self.allowed_origins:
            return web.Response(status=403, text="forbidden origin",
                                content_type="text/plain")
        hard_cap = max(1024 * 1024, int(cfg.max_msg_size) * 2)
        ws = web.WebSocketResponse(heartbeat=None, autoping=False,
                                   max_msg_size=hard_cap)
        await ws.prepare(request)
        pair, err = await self._read_pair(ws, cfg.pair_timeout)
        if err is not None:
            if err == "too_big":
                await self._safe_close(ws, 1009, b"message too big")
            else:
                await self._safe_close(ws, CLOSE_AUTH, b"unauthorized")
            return ws
        token = pair.get("token", "")
        slot = self._slot_for_token(token)
        if slot is None:
            await self._safe_close(ws, CLOSE_AUTH, b"unauthorized")
            return ws
        if self.live and not self.live_slot_enabled(slot):
            await self._safe_close(ws, CLOSE_AUTH, b"unauthorized")
            return ws
        state = slot.state
        if state.controller is not None:
            await self._safe_close(ws, CLOSE_BUSY, b"busy")
            return ws
        if self.live:
            self._live_mode_locked = True
        conn = WSConn(ws)
        state.attach(conn)
        tasks = []
        try:
            await state.prepare_initial()
            active = state.compute_active()
            ready_msg = {
                "type": "ready", "active": active,
                "game": self.game, "player": slot.player,
            }
            if self.live:
                ready_msg["live"] = True
                ready_msg["livePhase"] = self._live_phase
                ready_msg["mode"] = self.live_mode
            await conn.send_json(ready_msg)
            state.mark_ready(active)
            activity = [time.monotonic()]
            tasks.append(asyncio.create_task(self._stale_task(state, cfg)))
            if not state.test_mode and not state.live:
                tasks.append(asyncio.create_task(self._gate_task(state, cfg)))
            tasks.append(asyncio.create_task(
                self._heartbeat_task(ws, conn, activity, cfg)))
            while True:
                msg = await ws.receive()
                mtype = msg.type
                if mtype == WSMsgType.TEXT:
                    if len(msg.data.encode("utf-8")) > int(cfg.max_msg_size):
                        await conn.close(code=1009, message=b"message too big")
                        break
                    try:
                        data = parse_json_message(msg.data)
                    except (ValueError, TypeError):
                        continue
                    valid = await state.handle_message(data, conn)
                    if valid:
                        activity[0] = time.monotonic()
                elif mtype == WSMsgType.BINARY:
                    if len(msg.data) > int(cfg.max_msg_size):
                        await conn.close(code=1009, message=b"message too big")
                        break
                    continue
                elif mtype == WSMsgType.PING:
                    try:
                        await ws.pong(msg.data)
                    except Exception:
                        break
                    activity[0] = time.monotonic()
                elif mtype == WSMsgType.PONG:
                    activity[0] = time.monotonic()
                elif mtype in (WSMsgType.CLOSE, WSMsgType.CLOSING,
                               WSMsgType.CLOSED, WSMsgType.ERROR):
                    break
        except asyncio.CancelledError:
            raise
        except Exception:
            pass
        finally:
            for t in tasks:
                t.cancel()
            if tasks:
                await asyncio.gather(*tasks, return_exceptions=True)
            state.detach(conn)
            await conn.close(code=1001, message=b"disconnected")
        return ws


def print_preflight_hint(out) -> None:
    ax = post = listen = None
    try:
        import ApplicationServices as AS
        ax = bool(AS.AXIsProcessTrusted())
    except Exception:
        ax = None
    try:
        import Quartz
        fn = getattr(Quartz, "CGPreflightPostEventAccess", None)
        if fn is not None:
            post = bool(fn())
        fn2 = getattr(Quartz, "CGPreflightListenEventAccess", None)
        if fn2 is not None:
            listen = bool(fn2())
    except Exception:
        post = listen = None
    if ax is False or post is False or listen is False:
        print("Hint: enable Accessibility and Input Monitoring for the terminal "
              "running this server (System Settings -> Privacy & Security); "
              "no settings were changed.", file=out, flush=True)


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def build_arg_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(
        description="Phone-gyro lightgun server for MAME Time Crisis")
    ap.add_argument("--host", default=None,
                    help="bind/advertised host (default: autodetect LAN IPv4)")
    ap.add_argument("--port", type=int, default=8443,
                    help="HTTPS/WSS port (0 = ephemeral; default 8443)")
    ap.add_argument("--game", default="timecris",
                    help="game profile: timecris (default, 1 player) or "
                         "timecrs2 (Time Crisis II, 2 players; "
                         "calibration/test only)")
    ap.add_argument("--dry-run", action="store_true",
                    help="print events; never post OS mouse input")
    ap.add_argument("--rect", default=None,
                    help="inner game viewport x,y,w,h in global display coords")
    ap.add_argument("--cert", default=None,
                    help="trusted certificate path (requires --key; never regenerated)")
    ap.add_argument("--key", default=None,
                    help="private key path (requires --cert; never regenerated)")
    ap.add_argument("--static-dir", default=None,
                    help=argparse.SUPPRESS)
    return ap


def config_from_args(args, detect: Callable = detect_lan_ipv4) -> ServerConfig:
    port = int(args.port)
    if not (0 <= port <= 65535):
        raise ConfigError("--port must be between 0 and 65535")
    if (args.cert is None) != (args.key is None):
        raise ConfigError("--cert and --key must be supplied together")
    game = str(getattr(args, "game", "timecris") or "timecris")
    if game not in GAME_CHOICES:
        raise ConfigError("--game must be one of: %s" % ", ".join(GAME_CHOICES))
    rect = parse_rect(args.rect) if args.rect else None
    bind_host, advertised, warnings = resolve_host(args.host, detect=detect)
    for w in warnings:
        print("Warning: %s" % w, file=sys.stderr)
    return ServerConfig(
        advertised_host=advertised,
        bind_host=bind_host,
        port=port,
        dry_run=bool(args.dry_run),
        rect=rect,
        cert_path=args.cert,
        key_path=args.key,
        cert_dir=DEFAULT_CERT_DIR,
        static_dir=(getattr(args, "static_dir", None) or DEFAULT_STATIC_DIR),
        game=game,
        out=sys.stdout,
    )


async def serve(config: ServerConfig) -> None:
    server = GyroServer(config)
    await server.start()
    stop_event = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop_event.set)
        except (NotImplementedError, RuntimeError, ValueError):
            pass
    try:
        await stop_event.wait()
    finally:
        await server.stop()


def main(argv=None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)
    try:
        cfg = config_from_args(args)
    except ConfigError as exc:
        print("error: %s" % exc, file=sys.stderr)
        return 2
    try:
        asyncio.run(serve(cfg))
    except KeyboardInterrupt:
        return 0
    except (ConfigError, TLSError) as exc:
        print("error: %s" % exc, file=sys.stderr)
        return 1
    except OSError as exc:
        print("error: %s" % exc, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
