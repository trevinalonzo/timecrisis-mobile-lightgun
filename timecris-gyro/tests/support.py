"""Shared helpers for timecris-gyro Python tests (loopback + fake input only)."""

import asyncio
import atexit
import io
import json
import os
import shutil
import sys
import tempfile
import threading
import time

import aiohttp

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

import server  # noqa: E402

TEST_TOKEN = "TEST_PAIR_TOKEN_sentinel_not_a_secret"

_SHARED_TMP = tempfile.mkdtemp(prefix="tc-gyro-tests-")
_SHARED_CERT_DIR = os.path.join(_SHARED_TMP, "certs")
atexit.register(shutil.rmtree, _SHARED_TMP, True)


class FakeBackend:
    """Records all backend calls; never touches OS input."""

    def __init__(self):
        self.lock = threading.Lock()
        self.events = []  # (name, args, monotonic)
        self.held = {"left": False, "middle": False}

    def _rec(self, name, *args):
        with self.lock:
            self.events.append((name, args, time.monotonic()))

    def names(self):
        with self.lock:
            return [e[0] for e in self.events]

    def snapshot(self):
        with self.lock:
            return list(self.events)

    def move(self, x, y):
        self._rec("move", float(x), float(y))

    def left_down(self):
        with self.lock:
            self.events.append(("left_down", (), time.monotonic()))
            self.held["left"] = True

    def left_up(self):
        with self.lock:
            self.events.append(("left_up", (), time.monotonic()))
            self.held["left"] = False

    def middle_down(self):
        with self.lock:
            self.events.append(("middle_down", (), time.monotonic()))
            self.held["middle"] = True

    def middle_up(self):
        with self.lock:
            self.events.append(("middle_up", (), time.monotonic()))
            self.held["middle"] = False

    def close(self):
        with self.lock:
            self.held["left"] = False
            self.held["middle"] = False


class FakeGate:
    """Mutable fake gate snapshot."""

    def __init__(self, ok=True, viewport=(0.0, 0.0, 640.0, 480.0), pid=1234,
                 window_rect=(0.0, 0.0, 800.0, 600.0)):
        self._lock = threading.Lock()
        self.pid = pid
        self.window_rect = window_rect
        self.set(ok=ok, viewport=viewport)

    def set(self, ok=None, viewport=None, reason=""):
        with self._lock:
            if ok is not None:
                self._ok = bool(ok)
            if viewport is not None:
                self._viewport = viewport
            self._reason = reason or ("" if self._ok else "gate off")
            self._snap = server.GateSnapshot(
                ok=self._ok,
                pid=self.pid if self._ok else None,
                window_rect=self.window_rect if self._ok else None,
                content_rect=self._viewport if self._ok else None,
                viewport=self._viewport if self._ok else None,
                reason=self._reason,
            )

    def check(self):
        with self._lock:
            return self._snap


def make_config(tmp, **overrides):
    static_dir = os.path.join(tmp, "static")
    os.makedirs(static_dir, exist_ok=True)
    with open(os.path.join(static_dir, "index.html"), "w") as f:
        f.write("<!doctype html><title>fixture</title>phone-ui-fixture\n")
    with open(os.path.join(static_dir, "aim.js"), "w") as f:
        f.write("export const fixture = 1;\n")
    defaults = dict(
        advertised_host="127.0.0.1",
        bind_host="127.0.0.1",
        port=0,
        dry_run=True,
        cert_dir=_SHARED_CERT_DIR,
        static_dir=static_dir,
        token=TEST_TOKEN,
        out=io.StringIO(),
        announce=True,
        gate_in_thread=False,
        pair_timeout=1.0,
        stale_timeout=0.35,
        gate_poll_interval=0.02,
        heartbeat_interval=5.0,
        heartbeat_timeout=20.0,
        fire_pulse=0.05,
        aim_min_interval=0.005,
    )
    defaults.update(overrides)
    return server.ServerConfig(**defaults)


async def start_server(tmp, **overrides):
    cfg = make_config(tmp, **overrides)
    srv = server.GyroServer(cfg)
    await srv.start()
    return srv, cfg


def ws_url(port):
    return "wss://127.0.0.1:%d/ws" % int(port)


def origin(port):
    return "https://127.0.0.1:%d" % int(port)


async def make_session():
    connector = aiohttp.TCPConnector(ssl=False)
    return aiohttp.ClientSession(connector=connector)


async def connect_ws(session, srv, send_origin=True):
    headers = {}
    if send_origin:
        headers["Origin"] = origin(srv.port)
    return await session.ws_connect(ws_url(srv.port), headers=headers)


async def recv_json(ws, timeout=1.5):
    msg = await asyncio.wait_for(ws.receive(), timeout=timeout)
    if msg.type != aiohttp.WSMsgType.TEXT:
        raise AssertionError("expected TEXT, got %r data=%r" % (msg.type, msg.data))
    return json.loads(msg.data)


async def pair(ws, token=TEST_TOKEN):
    await ws.send_json({"type": "pair", "token": token})
    return await recv_json(ws)


async def expect_close(ws, timeout=2.0):
    async with asyncio.timeout(timeout):
        while True:
            msg = await ws.receive()
            if msg.type in (aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.ERROR):
                return ws.close_code
            if msg.type == aiohttp.WSMsgType.CLOSE:
                continue


async def collect_for(ws, seconds):
    out = []
    end = time.monotonic() + seconds
    while True:
        remaining = end - time.monotonic()
        if remaining <= 0:
            break
        try:
            msg = await asyncio.wait_for(ws.receive(), timeout=remaining)
        except asyncio.TimeoutError:
            break
        if msg.type == aiohttp.WSMsgType.TEXT:
            out.append(json.loads(msg.data))
        elif msg.type in (aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.CLOSED,
                          aiohttp.WSMsgType.ERROR):
            break
    return out


async def wait_until(predicate, timeout=2.0, interval=0.01):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if predicate():
            return True
        await asyncio.sleep(interval)
    return bool(predicate())
