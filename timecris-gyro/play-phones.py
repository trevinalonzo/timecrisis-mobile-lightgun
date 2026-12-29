#!/usr/bin/env python3
"""Opt-in live two-phone Time Crisis II session (phone -> MAME JVS file bridge).

Run on the Mac with:
    .venv/bin/python play-phones.py [--mode linked|solo]

What it does (live only):
  * Starts the authenticated HTTPS/WSS server with two P1/P2 slots (red/blue).
  * Creates a private fresh directory under <kit-dir>/phone-session-XXXXXX
    (kit-dir defaults to the sibling tc2-mac directory of this checkout).
  * Opens a loopback-only calibration dashboard in the browser showing both
    QR codes and clearly marked 4:3 red/blue calibration rectangles with
    center/corner targets and per-slot waiting/paired/calibrated status.
  * Waits until BOTH phones are currently paired, explicitly CALIBRATED, and
    sending fresh aim simultaneously for ~0.5 s (resets on stale/pause/
    disconnect/recalibration).
  * Launches <kit-dir>/play-linked.sh once, asynchronously, with
    TC2_PHONE_DIR=<private dir>. It never launches the game before both phones
    are ready and never queues pre-start input.
  * After launch, writes red.txt / blue.txt atomically at ~60 Hz for the MAME
    Lua bridge (one line: seq x y fire cover pedal coin; explicit physical
    pedal: 1 = DOWN while aiming in play, 0 = UP in automatic cover and all
    safe/neutral states), forwarding each slot independently even across
    reconnects.
  * Never posts OS mouse/keyboard input, never reads or edits ROMs/MAME
    settings, and never exposes pairing tokens in logs or status endpoints.
  * When the launcher exits (or on Ctrl+C), stops the server and removes the
    private session directory.

Normal server/preview modes are unchanged; live mode is only this opt-in
script. See ../docs/PROTOCOL.md for the bridge contract and ../docs/ARCHITECTURE.md
for the session design.
"""

from __future__ import annotations

import argparse
import asyncio
import hmac
import os
import secrets
import shutil
import signal
import stat
import sys
import tempfile
import time

from aiohttp import web

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import server  # noqa: E402

SESSION_PREFIX = "phone-session-"
# Default kit dir: the sibling tc2-mac directory of this checkout
# (<repo>/timecris-gyro/..). Override with --kit-dir or TC2_KIT_DIR.
DEFAULT_KIT_DIR = os.path.join(
    os.path.dirname(os.path.dirname(os.path.realpath(__file__))), "tc2-mac")
DEFAULT_LAUNCHER_NAME = "play-linked.sh"
DEFAULT_SOLO_LAUNCHER_NAME = "play-solo.sh"
ROLES = server.LIVE_ROLES


class LauncherError(ValueError):
    """Selected mode's launcher is missing or not executable."""


# ---------------------------------------------------------------------------
# Session directory / launcher helpers
# ---------------------------------------------------------------------------

def make_session_dir(kit_dir: str) -> str:
    kit = os.path.realpath(os.path.expanduser(kit_dir))
    if not os.path.isdir(kit):
        raise ValueError("kit directory not found: %s" % kit)
    path = tempfile.mkdtemp(prefix=SESSION_PREFIX, dir=kit)
    os.chmod(path, 0o700)
    real = os.path.realpath(path)
    if os.path.dirname(real) != kit or not os.path.basename(real).startswith(SESSION_PREFIX):
        try:
            shutil.rmtree(real, ignore_errors=True)
        except Exception:
            pass
        raise ValueError("refusing session directory outside kit: %s" % real)
    return real


def cleanup_session_dir(path: str, kit_dir: str) -> None:
    """Remove only a directory this script would have created under kit_dir."""
    if not path:
        return
    kit = os.path.realpath(os.path.expanduser(kit_dir))
    real = os.path.realpath(path)
    if os.path.dirname(real) != kit or not os.path.basename(real).startswith(SESSION_PREFIX):
        return
    try:
        st = os.lstat(real)
    except OSError:
        return
    if not stat.S_ISDIR(st.st_mode):
        return
    shutil.rmtree(real, ignore_errors=True)


def write_private_file(path: str, text: str) -> str:
    """Atomically write a 0600 text file."""
    path = os.path.abspath(os.path.expanduser(path))
    directory = os.path.dirname(path)
    if not os.path.isdir(directory):
        raise ValueError("directory not found: %s" % directory)
    fd, tmp = tempfile.mkstemp(prefix=".tc2-", dir=directory)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            fd = -1
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
        os.chmod(path, 0o600)
        return path
    except BaseException:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def build_launch_env(base_env, session_dir: str) -> dict:
    env = dict(base_env)
    env.pop("TC2_PHONE_SIDE", None)
    env["TC2_PHONE_DIR"] = os.path.abspath(session_dir)
    return env


def launcher_bridge_warning(path: str):
    """Return a warning if the launcher lacks the phone bridge hooks."""
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            text = f.read()
    except OSError:
        return None
    missing = [marker for marker in
               ("TC2_PHONE_DIR", "TC2_PHONE_SIDE", "autoboot_script")
               if marker not in text]
    if missing:
        return ("launcher %s lacks phone bridge hooks (%s); live phone "
                "controls need the matching launcher/Lua update" %
                (path, ", ".join(missing)))
    return None


# ---------------------------------------------------------------------------
# Local calibration dashboard (loopback + private key only)
# ---------------------------------------------------------------------------

def qr_svg(url: str) -> str:
    import segno
    qr = segno.make(url, error="m")
    return qr.svg_inline(scale=4, border=2)


def _slot_label(snap: dict, slot: dict) -> str:
    if snap.get("phase") == "exited":
        return "GAME ENDED"
    if not slot.get("paired"):
        return "WAITING FOR PHONE"
    if not slot.get("calibrated"):
        return "PAIRED — CALIBRATE ON PHONE"
    if not slot.get("fresh"):
        return "CALIBRATED — POINT PHONE AT SCREEN"
    if snap.get("phase") in ("playing", "launching"):
        return "PLAYING"
    if snap.get("mode") == "solo":
        if snap.get("both_ready"):
            return "CALIBRATED — READY (SOLO)"
        return "CALIBRATED + AIMING — READY SOON"
    if snap.get("both_ready"):
        return "CALIBRATED — READY (BOTH)"
    return "CALIBRATED + AIMING — WAITING FOR OTHER PHONE"


def build_dashboard_html(urls, key_hint_present=False, mode="linked",
                         mode_locked=False, public_origin=None) -> str:
    """Self-contained private dashboard HTML (template in dashboard.html).

    Linked (default): two SVG QRs + two 4:3 fields.
    Solo: one Red P1 QR + one centered 4:3 field.
    The HTML carries QR payloads only inside the SVG codes; the status API
    never exposes pairing tokens or the dashboard key.
    """
    mode = "solo" if mode == "solo" else "linked"
    tunnel = bool(public_origin)
    net_note = ("Tunnel link · works on any network" if tunnel
                else "Same Wi-Fi · local HTTPS")
    roles = ("red",) if mode == "solo" else ROLES
    targets = (("center", "CENTER", 0), ("tl", "TL", 1), ("tr", "TR", 2),
               ("br", "BR", 3), ("bl", "BL", 4))
    cards = []
    for side, url in zip(roles, urls):
        player = 1 if side == "red" else 2
        color = "RED" if side == "red" else "BLUE"
        qr = qr_svg(url)
        target_spans = "\n".join(
            '          <span class="target %s" data-step="%d"><span class="sr-only">%s</span></span>' %
            (name, step, label) for name, label, step in targets)
        cards.append("""
    <section class="slot {side}" data-side="{side}">
      <div class="station-head">
        <div class="player">
          <span class="player-name">Player {player}</span>
          <span class="player-tag">{color} — P{player}</span>
        </div>
        <span class="pstate" id="status-{side}" data-side="{side}" data-state="pairing">Scan to pair</span>
      </div>
      <div class="station-body">
        <div class="qrcol">
          <div class="qrbox" aria-label="{color} P{player} QR code">{qr}</div>
          <div class="qrcap">{color} P{player} link</div>
          <div class="qrnet">{net_note}</div>
        </div>
        <div class="fieldcol">
          <div class="stepcue">
            <span class="steptext" id="step-{side}" aria-live="polite"></span>
            <span class="stepcount" id="stepCount-{side}"></span>
          </div>
          <div class="rectwrap">
            <div class="rect {side}" aria-label="{color} P{player} 4:3 calibration field">
              <span class="reg tl" aria-hidden="true"></span>
              <span class="reg tr" aria-hidden="true"></span>
              <span class="reg br" aria-hidden="true"></span>
              <span class="reg bl" aria-hidden="true"></span>
{targets}
              <div class="sightHint" id="hint-{side}">Aim phone at the glowing ring; diamond = rough preview only</div>
              <div class="sight hidden" id="sight-{side}" aria-hidden="true">
                <span class="sightRing"></span>
                <span class="sightTag" id="sightTag-{side}">Approx. aim</span>
              </div>
            </div>
          </div>
          <div class="instruction" id="instruction-{side}">Scan the QR with your phone's camera.</div>
        </div>
      </div>
    </section>""".format(side=side, color=color, player=player, qr=qr,
                         targets=target_spans, net_note=net_note))

    locked = bool(mode_locked)
    dis = " disabled" if locked else ""
    linked_class = " active" if mode == "linked" else ""
    solo_class = " active" if mode == "solo" else ""
    linked_pressed = "true" if mode == "linked" else "false"
    solo_pressed = "true" if mode == "solo" else "false"
    lock_hidden = "" if locked else " hidden"
    mode_note = ("Mode locked — a phone has paired or the game is launching."
                 if locked else
                 "Choose before pairing; default Linked. Mode locks once a phone pairs or the game launches.")
    title = ("TIME CRISIS II — SOLO CALIBRATION" if mode == "solo"
             else "TIME CRISIS II — TWO-PHONE CALIBRATION")
    phase_text = ("Waiting for the RED phone — 0 of 1 ready." if mode == "solo"
                  else "Waiting for phones — 0 of 2 ready.")
    if tunnel:
        scan_help = (
            "Scan the RED phone's QR with Player 1's phone. This is a public tunnel link and works on any network; "
            "if ngrok shows a warning page, tap Visit Site once."
            if mode == "solo" else
            "Scan the RED P1 QR with Player 1's phone and the BLUE P2 QR with Player 2's phone. These are public "
            "tunnel links and work on any network; if ngrok shows a warning page, tap Visit Site once on each phone.")
    else:
        scan_help = (
            "Scan the RED phone's QR with Player 1's phone. Keep it on the same Wi-Fi as this Mac; if the phone "
            "warns about the local certificate, continue only for this Mac."
            if mode == "solo" else
            "Scan the RED P1 QR with Player 1's phone and the BLUE P2 QR with Player 2's phone. Keep both phones on "
            "the same Wi-Fi as this Mac; if a phone warns about the local certificate, continue only for this Mac.")
    target_help = (
        "On the phone tap <b>ENABLE MOTION</b>, then <b>RECALIBRATE</b>, and capture the five rings in order: "
        "Center, Top left, Top right, Bottom right, Bottom left. The corner rings sit on the field's true corners."
        if mode == "solo" else
        "On each phone tap <b>ENABLE MOTION</b>, then <b>RECALIBRATE</b>, and capture the five rings in order: "
        "Center, Top left, Top right, Bottom right, Bottom left. The corner rings sit on each field's true corners.")
    if mode == "solo":
        start_help = (
            "Hold the phone flat like a remote with its top edge aimed at the red field. When the phone is paired, "
            "calibrated and aimed steadily for 0.5 s, the solo game starts automatically on the single cabinet. "
            "Nothing fires or inserts coins on its own.")
        play_help = (
            "After launch, drag the cabinet window onto the red field. Aim and tap <b>FIRE</b> to shoot; point down "
            "past the screen to take cover and reload. Tap <b>COIN</b> on the phone to add credits.")
        finish_help = (
            "Close the game window normally so MAME saves settings, or press Ctrl+C in Terminal. The server stops "
            "and the private session folder is removed.")
    else:
        start_help = (
            "Hold each phone flat like a remote with its top edge aimed at its field. When both phones are paired, "
            "calibrated and aimed steadily for 0.5 s, the linked game starts automatically on both cabinets. "
            "Nothing fires or inserts coins on its own.")
        play_help = (
            "After launch, drag each cabinet window onto its field. Aim and tap <b>FIRE</b> to shoot; point down "
            "past the screen to take cover and reload. Tap <b>COIN</b> on the phone to add credits.")
        finish_help = (
            "Close both game windows normally so MAME saves settings, or press Ctrl+C in Terminal. The server stops "
            "and the private session folder is removed.")
    help_html = """    <details class="help">
      <summary>How to play</summary>
      <div class="howto-body">
        <ol>
          <li><b>Pair:</b> %s</li>
          <li><b>Calibrate:</b> %s</li>
          <li><b>Start:</b> %s</li>
          <li><b>Play:</b> %s</li>
          <li><b>Finish:</b> %s</li>
        </ol>
      </div>
    </details>""" % (scan_help, target_help, start_help, play_help, finish_help)
    sides_js = '["red"]' if mode == "solo" else '["red", "blue"]'
    template_path = os.path.join(HERE, "dashboard.html")
    with open(template_path, "r", encoding="utf-8") as fh:
        template = fh.read()
    return (template
            .replace("__TITLE__", title)
            .replace("__MODE__", mode)
            .replace("__MODE_NOTE__", mode_note)
            .replace("__PHASE__", phase_text)
            .replace("__HELP__", help_html)
            .replace("__LINKED_ACTIVE__", linked_class)
            .replace("__SOLO_ACTIVE__", solo_class)
            .replace("__LINKED_PRESSED__", linked_pressed)
            .replace("__SOLO_PRESSED__", solo_pressed)
            .replace("__LOCK_HIDDEN__", lock_hidden)
            .replace("__DIS__", dis)
            .replace("__SIDES__", sides_js)
            .replace("__CARDS__", "".join(cards)))

class DashboardServer:
    """Loopback-only keyed HTTP dashboard; never exposes pairing tokens."""

    def __init__(self, session):
        self.session = session
        self.key = secrets.token_urlsafe(24)
        self.runner = None
        self.site = None
        self.port = None
        self.url = None
        self.origin = None

    def _key_ok(self, supplied) -> bool:
        if not isinstance(supplied, str):
            return False
        try:
            return hmac.compare_digest(supplied.encode("utf-8"), self.key.encode("utf-8"))
        except Exception:
            return False

    def _headers(self):
        return {
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": (
                "default-src 'none'; style-src 'unsafe-inline'; "
                "script-src 'unsafe-inline'; connect-src 'self'; "
                "base-uri 'none'; form-action 'none'"),
        }

    def _not_found(self):
        return web.Response(status=404, text="not found",
                            content_type="text/plain")

    def _csrf_ok(self, request) -> bool:
        """Reject cross-site/unauthorized state changes (POST only)."""
        if request.headers.get("X-TC2-Dashboard") != "1":
            return False
        origin = request.headers.get("Origin")
        if origin is not None and origin != self.origin:
            return False
        site = request.headers.get("Sec-Fetch-Site")
        if site is not None and site not in ("same-origin", "none"):
            return False
        return True

    async def handle_index(self, request):
        if not self._key_ok(request.match_info.get("key", "")):
            return self._not_found()
        srv = self.session.server
        urls = [slot.url for slot in srv.live_slots()]
        body = build_dashboard_html(
            urls, mode=srv.live_mode,
            mode_locked=srv.live_mode_locked_now(),
            public_origin=getattr(srv.config, "public_origin", None))
        return web.Response(body=body, content_type="text/html", charset="utf-8",
                            headers=self._headers())

    async def handle_status(self, request):
        if not self._key_ok(request.query.get("key", "")):
            return self._not_found()
        snap = self.session.server.live_snapshot()
        for slot in snap["slots"]:
            slot["label"] = _slot_label(snap, slot)
        return web.json_response(snap, headers=self._headers())

    async def handle_mode_get(self, request):
        if not self._key_ok(request.query.get("key", "")):
            return self._not_found()
        return web.Response(status=405, text="method not allowed",
                            headers={"Allow": "POST", **self._headers()},
                            content_type="text/plain")

    async def handle_mode_post(self, request):
        if not self._key_ok(request.query.get("key", "")):
            return self._not_found()
        if not self._csrf_ok(request):
            return web.Response(status=403, text="forbidden",
                                content_type="text/plain",
                                headers=self._headers())
        ctype = (request.headers.get("Content-Type") or "").split(";")[0].strip().lower()
        if ctype != "application/json":
            return web.Response(status=415, text="application/json required",
                                content_type="text/plain",
                                headers=self._headers())
        try:
            raw = await request.text()
        except Exception:
            return web.Response(status=400, text="bad request",
                                content_type="text/plain",
                                headers=self._headers())
        if len(raw.encode("utf-8")) > 512:
            return web.Response(status=400, text="bad request",
                                content_type="text/plain",
                                headers=self._headers())
        try:
            data = server.parse_json_message(raw)
        except (ValueError, TypeError):
            return web.Response(status=400, text="bad request",
                                content_type="text/plain",
                                headers=self._headers())
        if (set(data.keys()) != {"mode"}
                or data.get("mode") not in server.LIVE_MODES):
            return web.Response(status=400, text="bad mode",
                                content_type="text/plain",
                                headers=self._headers())
        try:
            snap = self.session.set_live_mode(data["mode"])
        except server.LiveModeLocked as exc:
            return web.json_response(
                {"ok": False, "error": "locked", "message": str(exc)},
                status=409, headers=self._headers())
        except LauncherError as exc:
            return web.json_response(
                {"ok": False, "error": "launcher", "message": str(exc)},
                status=400, headers=self._headers())
        except (server.ConfigError, ValueError) as exc:
            return web.json_response(
                {"ok": False, "error": "invalid", "message": str(exc)},
                status=400, headers=self._headers())
        return web.json_response(
            {"ok": True, "mode": snap["mode"],
             "mode_locked": snap["mode_locked"]},
            headers=self._headers())

    async def handle_redirect(self, request):
        if not self._key_ok(request.match_info.get("key", "")):
            return self._not_found()
        raise web.HTTPFound("/d/%s/" % self.key)

    async def start(self):
        app = web.Application()
        app.router.add_get("/d/{key}/", self.handle_index)
        app.router.add_get("/d/{key}", self.handle_redirect)
        app.router.add_get("/api/status", self.handle_status)
        app.router.add_get("/api/mode", self.handle_mode_get)
        app.router.add_post("/api/mode", self.handle_mode_post)
        self.runner = web.AppRunner(app, access_log=None)
        await self.runner.setup()
        self.site = web.TCPSite(self.runner, "127.0.0.1", 0)
        await self.site.start()
        sockets = self.site._server.sockets if self.site._server is not None else ()
        self.port = int(sockets[0].getsockname()[1]) if sockets else 0
        self.origin = "http://127.0.0.1:%d" % self.port
        self.url = "%s/d/%s/" % (self.origin, self.key)

    async def stop(self):
        if self.runner is not None:
            try:
                await self.runner.cleanup()
            except Exception:
                pass
        self.runner = None
        self.site = None


# ---------------------------------------------------------------------------
# Live session orchestration
# ---------------------------------------------------------------------------

class PlayPhonesSession:
    def __init__(self, *, host=None, port=8443, cert=None, key=None,
                 kit_dir=DEFAULT_KIT_DIR, mode=server.LIVE_DEFAULT_MODE,
                 launcher=None, solo_launcher=None,
                 gate_seconds=server.LIVE_GATE_SECONDS,
                 open_browser=True, out=None, err=None,
                 detect=server.detect_lan_ipv4, stale_timeout=None,
                 fire_pulse=None, coin_pulse=None, publish_interval=None,
                 public_origin=None, dashboard_url_file=None,
                 extra_config=None):
        self.kit_dir = os.path.realpath(os.path.expanduser(kit_dir))
        self.mode = str(mode or server.LIVE_DEFAULT_MODE)
        self.launcher = (os.path.abspath(os.path.expanduser(launcher))
                         if launcher else os.path.join(self.kit_dir, DEFAULT_LAUNCHER_NAME))
        self.solo_launcher = (os.path.abspath(os.path.expanduser(solo_launcher))
                              if solo_launcher else
                              os.path.join(self.kit_dir, DEFAULT_SOLO_LAUNCHER_NAME))
        self.host_arg = host
        self.port = int(port)
        self.cert = cert
        self.key = key
        self.gate_seconds = float(gate_seconds)
        self.open_browser = bool(open_browser)
        self.out = out if out is not None else sys.stdout
        self.err = err if err is not None else sys.stderr
        self.detect = detect
        self.stale_timeout = stale_timeout
        self.fire_pulse = fire_pulse
        self.coin_pulse = coin_pulse
        self.publish_interval = publish_interval
        self.public_origin = public_origin
        self.dashboard_url_file = dashboard_url_file
        self.extra_config = dict(extra_config or {})

        self.session_dir = None
        self.server = None
        self.dashboard = None
        self.launch_proc = None
        self.launch_rc = None
        self.launch_started = False
        self.exit_event = asyncio.Event()
        self._closed = False

    def launcher_for_mode(self, mode: str) -> str:
        return self.solo_launcher if mode == "solo" else self.launcher

    def validate_launcher(self, mode: str) -> str:
        if mode not in server.LIVE_MODES:
            raise ValueError("--mode must be one of: %s" % ", ".join(server.LIVE_MODES))
        launcher = self.launcher_for_mode(mode)
        label = "Solo" if mode == "solo" else "Linked"
        if not os.path.isfile(launcher):
            raise LauncherError("%s launcher not found: %s" % (label, launcher))
        if not os.access(launcher, os.X_OK):
            raise LauncherError("%s launcher is not executable: %s" %
                                (label, launcher))
        return launcher

    def set_live_mode(self, mode: str) -> dict:
        """Validate the selected mode's launcher, then switch before pairing."""
        if mode not in server.LIVE_MODES:
            raise ValueError("mode must be one of: %s" % ", ".join(server.LIVE_MODES))
        if self.server is None:
            raise ValueError("server is not running")
        if mode != self.server.live_mode:
            self.validate_launcher(mode)
        return self.server.set_live_mode(mode)

    def _validate(self):
        if self.mode not in server.LIVE_MODES:
            raise ValueError("--mode must be one of: %s" % ", ".join(server.LIVE_MODES))
        if not os.path.isdir(self.kit_dir):
            raise ValueError("kit directory not found: %s" % self.kit_dir)
        self.validate_launcher(self.mode)
        if not (0 <= self.port <= 65535):
            raise ValueError("--port must be between 0 and 65535")
        if (self.cert is None) != (self.key is None):
            raise ValueError("--cert and --key must be supplied together")
        if self.gate_seconds < 0:
            raise ValueError("--gate-seconds must be >= 0")
        if self.public_origin is not None:
            server.normalize_public_origin(self.public_origin)
        if self.dashboard_url_file is not None:
            df = os.path.abspath(os.path.expanduser(self.dashboard_url_file))
            if not os.path.isdir(os.path.dirname(df)) or os.path.isdir(df):
                raise ValueError("--dashboard-url-file parent must be a directory")
            self.dashboard_url_file = df

    async def start(self):
        self._validate()
        self.session_dir = make_session_dir(self.kit_dir)
        try:
            bind_host, advertised, warnings = server.resolve_host(
                self.host_arg, detect=self.detect)
            for w in warnings:
                print("Warning: %s" % w, file=self.err)
            kw = dict(
                advertised_host=advertised,
                bind_host=bind_host,
                port=self.port,
                dry_run=False,
                cert_path=self.cert,
                key_path=self.key,
                cert_dir=server.DEFAULT_CERT_DIR,
                static_dir=server.DEFAULT_STATIC_DIR,
                game="timecrs2",
                live_mode=self.mode,
                announce=False,
                out=self.out,
                live_dir=self.session_dir,
                live_gate_seconds=self.gate_seconds,
                live_launch=self._on_live_launch,
                public_origin=self.public_origin,
            )
            if self.stale_timeout is not None:
                kw["stale_timeout"] = float(self.stale_timeout)
            if self.fire_pulse is not None:
                kw["live_fire_pulse"] = float(self.fire_pulse)
            if self.coin_pulse is not None:
                kw["live_coin_pulse"] = float(self.coin_pulse)
            if self.publish_interval is not None:
                kw["live_publish_interval"] = float(self.publish_interval)
            kw.update(self.extra_config)
            cfg = server.ServerConfig(**kw)
            self.server = server.GyroServer(cfg)
            await self.server.start()
            self.dashboard = DashboardServer(self)
            await self.dashboard.start()
            if self.dashboard_url_file:
                write_private_file(self.dashboard_url_file,
                                   self.dashboard.url + "\n")
            if self.open_browser:
                await self._open_dashboard()
            elif self.dashboard_url_file:
                print("Calibration dashboard URL written to the private file "
                      "(loopback-only; not printed).", file=self.out, flush=True)
            else:
                print("Dashboard URL (local only): %s" % self.dashboard.url,
                      file=self.out, flush=True)
            self._print_instructions()
            warn = launcher_bridge_warning(self.launcher)
            if warn:
                print("Warning: %s" % warn, file=self.err, flush=True)
            if os.path.isfile(self.solo_launcher):
                warn = launcher_bridge_warning(self.solo_launcher)
                if warn:
                    print("Warning: %s" % warn, file=self.err, flush=True)
            return self
        except BaseException:
            await self.shutdown(terminate_launcher=False)
            raise

    async def _open_dashboard(self):
        if sys.platform == "darwin":
            try:
                proc = await asyncio.create_subprocess_exec(
                    "open", self.dashboard.url,
                    stdin=asyncio.subprocess.DEVNULL,
                    stdout=asyncio.subprocess.DEVNULL,
                    stderr=asyncio.subprocess.DEVNULL)
                rc = await proc.wait()
                if rc != 0:
                    raise RuntimeError("open exited %d" % rc)
                print("Calibration dashboard opened in browser (loopback-only).",
                      file=self.out, flush=True)
                return
            except Exception as exc:
                print("Could not open browser (%s)." % exc, file=self.out, flush=True)
        print("Open this local calibration dashboard URL on the Mac: %s" %
              self.dashboard.url, file=self.out, flush=True)

    def _print_instructions(self):
        out = self.out
        solo = self.mode == "solo"
        tunnel = bool(self.public_origin)
        mode_label = ("Solo — one RED phone, one cabinet" if solo
                      else "Linked — two phones, two cabinets")
        print("Live Time Crisis II session ready (file bridge; no OS mouse input; "
              "selected mode: %s)." % mode_label, file=out, flush=True)
        if tunnel:
            origin, _host, _port = server.normalize_public_origin(self.public_origin)
            print("Public tunnel origin: %s (phones use the public QR links; "
                  "local dashboard stays loopback-only)." % origin, file=out, flush=True)
        print("Steps:", file=out)
        print("  0. Selected mode is %s. On the Mac dashboard you may switch "
              "Linked/Solo before any phone pairs; the mode locks once paired or launching."
              % self.mode.capitalize(), file=out)
        if solo:
            print("  1. Solo: scan only the RED/P1 QR with Player 1's phone.", file=out)
        else:
            print("  1. Linked: on the RED/P1 phone scan the red QR; on the BLUE/P2 phone scan the blue QR.", file=out)
        if tunnel:
            print("     Phones can use any network through the tunnel; if ngrok shows a warning page, tap Visit Site once.",
                  file=out)
        else:
            print("     Phones must be on the same Wi-Fi as this Mac; if a phone warns about the local certificate, continue only for this Mac.",
                  file=out)
        if solo:
            print("  2. On the phone tap ENABLE MOTION, then RECALIBRATE and capture CENTER, TL, TR, BR, BL.",
                  file=out)
            print("  3. Aim the phone at the red 4:3 rectangle on the dashboard and hold steady.",
                  file=out)
            print("  4. When the RED phone is paired, calibrated and fresh for %.1f s, "
                  "the solo game starts automatically." % self.gate_seconds, file=out)
            print("  5. After launch: FIRE/COVER and COIN control only Player 1. "
                  "Drag the cabinet window onto the red rectangle.", file=out)
            print("  6. Shutdown: close the game window normally (saves settings) or press Ctrl+C "
                  "here. The server stops and the private phone-session directory is removed after "
                  "the launcher exits.", file=out, flush=True)
        else:
            print("  2. On each phone tap ENABLE MOTION, then RECALIBRATE and capture CENTER, TL, TR, BR, BL.",
                  file=out)
            print("  3. Aim each phone at its red/blue 4:3 rectangle on the dashboard and hold steady.",
                  file=out)
            print("  4. When both phones are paired, calibrated and fresh for %.1f s, "
                  "the linked game starts automatically." % self.gate_seconds, file=out)
            print("  5. After launch: FIRE/COVER and COIN control only your own player. "
                  "Drag each cabinet window onto its red/blue rectangle.", file=out)
            print("  6. Shutdown: close both game windows normally (saves settings) or press Ctrl+C "
                  "here. The server stops and the private phone-session directory is removed after "
                  "the launcher exits.", file=out, flush=True)

    async def _on_live_launch(self, _srv):
        if self.launch_started:
            return
        self.launch_started = True
        mode = getattr(self.server, "live_mode", "linked")
        launcher = self.launcher_for_mode(mode)
        if self.server is not None:
            ready_text = "Red phone ready (solo)" if mode == "solo" else "Both phones ready"
            print("%s — launching %s once (TC2_PHONE_DIR set to the private "
                  "session directory)." % (ready_text, os.path.basename(launcher)),
                  file=self.out, flush=True)
        if not os.path.isfile(launcher) or not os.access(launcher, os.X_OK):
            print("ERROR: launcher not executable: %s" % launcher,
                  file=self.err, flush=True)
            self.exit_event.set()
            return
        env = build_launch_env(os.environ, self.session_dir)
        try:
            self.launch_proc = await asyncio.create_subprocess_exec(
                launcher, cwd=self.kit_dir, env=env,
                stdin=asyncio.subprocess.DEVNULL)
        except Exception as exc:
            print("ERROR: could not start launcher: %s" % exc, file=self.err, flush=True)
            self.exit_event.set()
            return
        rc = await self.launch_proc.wait()
        self.launch_rc = rc
        print("Launcher exited (code %s); stopping server and cleaning up." % rc,
              file=self.out, flush=True)
        if self.server is not None:
            try:
                await self.server.set_live_phase("exited")
            except Exception:
                pass
        self.exit_event.set()

    async def shutdown(self, terminate_launcher=False):
        if self._closed:
            return
        self._closed = True
        proc = self.launch_proc
        if terminate_launcher and proc is not None and proc.returncode is None:
            try:
                proc.terminate()
            except ProcessLookupError:
                pass
            try:
                await asyncio.wait_for(proc.wait(), timeout=10.0)
            except asyncio.TimeoutError:
                try:
                    proc.kill()
                except ProcessLookupError:
                    pass
                try:
                    await asyncio.wait_for(proc.wait(), timeout=3.0)
                except Exception:
                    pass
            except Exception:
                pass
        if self.server is not None:
            try:
                await self.server.stop()
            except Exception:
                pass
        if self.dashboard is not None:
            try:
                await self.dashboard.stop()
            except Exception:
                pass
        if self.session_dir:
            cleanup_session_dir(self.session_dir, self.kit_dir)
            self.session_dir = None


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def build_arg_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(
        description="Opt-in live two-phone Time Crisis II session (phone -> MAME "
                    "JVS file bridge; never posts OS input).")
    ap.add_argument("--host", default=None,
                    help="bind/advertised host (default: outbound LAN IPv4)")
    ap.add_argument("--port", type=int, default=8443,
                    help="HTTPS/WSS port (0 = ephemeral; default 8443)")
    ap.add_argument("--cert", default=None,
                    help="trusted certificate path (requires --key)")
    ap.add_argument("--key", default=None,
                    help="private key path (requires --cert)")
    ap.add_argument("--kit-dir", default=DEFAULT_KIT_DIR,
                    help="Time Crisis II kit directory (default: sibling "
                         "tc2-mac directory of this checkout)")
    ap.add_argument("--mode", choices=server.LIVE_MODES,
                    default=server.LIVE_DEFAULT_MODE,
                    help="live session mode: linked (two phones, two cabinets; "
                         "default) or solo (one RED phone, one cabinet)")
    ap.add_argument("--launcher", default=None,
                    help="linked launcher to run once both phones are ready "
                         "(default: <kit-dir>/play-linked.sh)")
    ap.add_argument("--solo-launcher", default=None,
                    help="solo launcher to run once the Red phone is ready "
                         "(default: <kit-dir>/play-solo.sh)")
    ap.add_argument("--gate-seconds", type=float,
                    default=server.LIVE_GATE_SECONDS,
                    help="continuous both-ready aim time before launch (default 0.5)")
    ap.add_argument("--no-open", action="store_true",
                    help="do not open the local calibration dashboard in a browser")
    ap.add_argument("--public-url", default=None,
                    help="opt-in tunnel mode: exact HTTPS bare public origin "
                         "(e.g. https://abc.ngrok-free.app) used in phone QR URLs "
                         "and as the only allowed WSS Origin")
    ap.add_argument("--dashboard-url-file", default=None,
                    help="atomically write the private loopback dashboard URL "
                         "to this 0600 file")
    ap.add_argument("--verify-tunnel", default=None,
                    help="verify a public tunnel origin (HTTPS routes, no "
                         "dashboard exposure, WSS Origin + bad-token rejection) "
                         "and exit without starting a session")
    return ap


def options_from_args(args):
    return dict(
        host=args.host,
        port=args.port,
        cert=args.cert,
        key=args.key,
        kit_dir=args.kit_dir,
        mode=args.mode,
        launcher=args.launcher,
        solo_launcher=args.solo_launcher,
        gate_seconds=args.gate_seconds,
        open_browser=not args.no_open,
        public_origin=args.public_url,
        dashboard_url_file=args.dashboard_url_file,
    )


async def verify_tunnel(public_url, *, timeout=12.0, out=None) -> bool:
    """Public tunnel verification using only dummy/bad credentials.

    Never sends a real pairing token or the private dashboard key.
    """
    import aiohttp

    out = out if out is not None else sys.stdout
    try:
        origin, _host, _port = server.normalize_public_origin(public_url)
    except server.ConfigError as exc:
        print("FAIL public-url: %s" % exc, file=out, flush=True)
        return False
    wss_base = "wss://" + origin.split("://", 1)[1] + "/ws"
    skip = {"ngrok-skip-browser-warning": "1"}
    checks = []

    def record(ok, label):
        checks.append(bool(ok))
        print(("OK " if ok else "FAIL ") + label, file=out, flush=True)

    async with aiohttp.ClientSession(
            trust_env=False,
            timeout=aiohttp.ClientTimeout(total=timeout)) as sess:
        try:
            async with sess.get(origin + "/", headers=skip) as resp:
                body = await resp.text()
                record(resp.status == 200 and "Time Crisis Gyro" in body,
                       "public HTTPS / serves phone UI (status %d)" % resp.status)
        except Exception as exc:
            record(False, "public HTTPS / (%s)" % type(exc).__name__)
        try:
            async with sess.get(origin + "/aim.js", headers=skip) as resp:
                body = await resp.text()
                ctype = resp.headers.get("Content-Type", "")
                record(resp.status == 200 and "javascript" in ctype.lower()
                       and "timecris-gyro" in body.lower(),
                       "public HTTPS /aim.js serves JS (status %d)" % resp.status)
        except Exception as exc:
            record(False, "public HTTPS /aim.js (%s)" % type(exc).__name__)
        # Dashboard/status/admin routes are not part of the phone server app.
        for path in ("/d/dummy-not-a-key/", "/api/status?key=dummy",
                     "/status", "/game", "/dashboard"):
            try:
                async with sess.get(origin + path, headers=skip) as resp:
                    record(resp.status == 404,
                           "public %s not exposed (status %d)" %
                           (path.split("?")[0], resp.status))
            except Exception as exc:
                record(False, "public %s (%s)" % (path.split("?")[0],
                                                  type(exc).__name__))
        # Expected exact Origin, but only a deliberately invalid token.
        try:
            ws = await sess.ws_connect(
                wss_base, headers={"Origin": origin},
                timeout=aiohttp.ClientWSTimeout(ws_close=timeout))
            await ws.send_json({"type": "pair",
                                "token": "dummy-invalid-not-a-real-token"})
            code = None
            loop = asyncio.get_running_loop()
            end = loop.time() + timeout
            while loop.time() < end:
                try:
                    msg = await asyncio.wait_for(ws.receive(), timeout=end - loop.time())
                except asyncio.TimeoutError:
                    break
                if msg.type == aiohttp.WSMsgType.CLOSE:
                    continue
                if msg.type in (aiohttp.WSMsgType.CLOSED,
                                aiohttp.WSMsgType.CLOSING,
                                aiohttp.WSMsgType.ERROR):
                    break
            code = ws.close_code
            await ws.close()
            record(code == server.CLOSE_AUTH,
                   "public WSS exact Origin upgrade + bad token rejected "
                   "(close %r)" % (code,))
        except Exception as exc:
            record(False, "public WSS bad-token check (%s: %s)" %
                   (type(exc).__name__, str(exc)[:80]))
        # Wrong Origin must fail before any WebSocket session is created.
        try:
            ws = await sess.ws_connect(
                wss_base, headers={"Origin": "https://evil.invalid"},
                timeout=aiohttp.ClientWSTimeout(ws_close=timeout))
            await ws.close()
            record(False, "public WSS rejects wrong Origin")
        except aiohttp.WSServerHandshakeError as exc:
            record(exc.status == 403,
                   "public WSS rejects wrong Origin (status %d)" % exc.status)
        except Exception as exc:
            record(False, "public WSS wrong-Origin check (%s)" %
                   type(exc).__name__)
    ok = all(checks)
    print(("PASS" if ok else "FAIL") + " tunnel verification: %s" % origin,
          file=out, flush=True)
    return ok


async def run_session(opts) -> int:
    session = PlayPhonesSession(**opts)
    loop = asyncio.get_running_loop()
    stop_event = asyncio.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop_event.set)
        except (NotImplementedError, RuntimeError, ValueError):
            pass
    await session.start()
    try:
        exit_wait = asyncio.create_task(session.exit_event.wait())
        stop_wait = asyncio.create_task(stop_event.wait())
        done, pending = await asyncio.wait(
            {exit_wait, stop_wait}, return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
        if stop_wait in done and not session.exit_event.is_set():
            print("Stopping (terminating launcher if still running)...",
                  file=session.out, flush=True)
            await session.shutdown(terminate_launcher=True)
        else:
            await session.shutdown(terminate_launcher=False)
    finally:
        await session.shutdown(terminate_launcher=False)
    rc = session.launch_rc
    return 0 if rc in (None, 0) else int(rc)


def main(argv=None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)
    try:
        if args.verify_tunnel is not None:
            return 0 if asyncio.run(verify_tunnel(args.verify_tunnel)) else 1
        return asyncio.run(run_session(options_from_args(args)))
    except ValueError as exc:
        print("error: %s" % exc, file=sys.stderr)
        return 2
    except (server.ConfigError, server.TLSError, OSError) as exc:
        print("error: %s" % exc, file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 0


if __name__ == "__main__":
    sys.exit(main())
