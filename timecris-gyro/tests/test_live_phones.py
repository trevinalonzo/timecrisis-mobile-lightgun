"""Live two-phone bridge tests: server live mode + play-phones.py orchestration.

Uses ONLY a mock launcher shell script (never MAME / play-linked.sh), loopback
HTTPS/WSS, and in-memory pairing tokens that are never printed in reports.
"""

import asyncio
import contextlib
import importlib.util
import io
import os
import shutil
import stat
import tempfile
import time
import unittest
from unittest import mock

import aiohttp

from tests import support
from tests.support import server

REPO_ROOT = support.REPO_ROOT
SPEC = importlib.util.spec_from_file_location(
    "play_phones", os.path.join(REPO_ROOT, "play-phones.py"))
play_phones = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(play_phones)


def read_line(path):
    with open(path, "r", encoding="ascii") as f:
        text = f.read()
    lines = [ln for ln in text.splitlines() if ln]
    if not lines:
        raise AssertionError("empty bridge file %s" % os.path.basename(path))
    return lines[-1]


def parse_line(text):
    parts = text.split(" ")
    if len(parts) != 7:
        raise AssertionError("bridge line must have 7 ints, got %d" % len(parts))
    vals = [int(p) for p in parts]
    return vals


class LivePhoneTestBase(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.mkdtemp(prefix="tc-live-test-")
        self.kit = os.path.join(self.tmp, "kit")
        os.mkdir(self.kit)
        self.marker = os.path.join(self.tmp, "marker")
        os.mkdir(self.marker)
        self.launches = os.path.join(self.marker, "launches.txt")
        self.env_dirs = os.path.join(self.marker, "dirs.txt")
        self.release = os.path.join(self.marker, "release")
        self.launcher = os.path.join(self.kit, "mock-play-linked.sh")
        script = """#!/bin/sh
# Mock launcher for tests only. Hooks markers: TC2_PHONE_DIR TC2_PHONE_SIDE autoboot_script
printf '%s\\n' "$TC2_PHONE_DIR" >> '{launches}'
printf '%s\\n' "$TC2_PHONE_DIR" >> '{dirs}'
while [ ! -f '{release}' ]; do sleep 0.02; done
exit 0
""".format(launches=self.launches, dirs=self.env_dirs, release=self.release)
        with open(self.launcher, "w", encoding="utf-8") as f:
            f.write(script)
        os.chmod(self.launcher, 0o755)
        self.session = None
        self.http = None
        self.ws = []
        self.keep = []

    async def asyncTearDown(self):
        for task in self.keep:
            task.cancel()
        if self.keep:
            await asyncio.gather(*self.keep, return_exceptions=True)
        for ws in self.ws:
            try:
                await ws.close()
            except Exception:
                pass
        if self.http is not None:
            await self.http.close()
        if self.session is not None:
            with contextlib.suppress(Exception):
                await self.session.shutdown(terminate_launcher=True)
        shutil.rmtree(self.tmp, ignore_errors=True)

    async def start_session(self, **kw):
        out = io.StringIO()
        err = io.StringIO()
        opts = dict(
            host="127.0.0.1",
            port=0,
            kit_dir=self.kit,
            launcher=self.launcher,
            gate_seconds=0.25,
            open_browser=False,
            out=out,
            err=err,
            detect=lambda: "127.0.0.1",
            stale_timeout=0.18,
            fire_pulse=0.10,
            coin_pulse=0.10,
            publish_interval=0.01,
        )
        opts.update(kw)
        self.out = out
        self.err = err
        self.session = play_phones.PlayPhonesSession(**opts)
        await self.session.start()
        self.http = await support.make_session()
        return self.session

    async def pair(self, index):
        srv = self.session.server
        ws = await support.connect_ws(self.http, srv)
        self.ws.append(ws)
        await ws.send_json({"type": "pair", "token": srv.slots[index].token})
        ready = await support.recv_json(ws)
        return ws, ready

    async def calibrate(self, ws, on=True):
        await ws.send_json({"type": "calibrated", "on": bool(on)})

    def keep_aim(self, ws, x, y, interval=0.02):
        async def loop():
            while True:
                try:
                    await ws.send_json({"type": "aim", "x": x, "y": y})
                except Exception:
                    return
                await asyncio.sleep(interval)
        task = asyncio.create_task(loop())
        self.keep.append(task)
        return task

    async def wait_for_launch(self, timeout=3.0):
        if not await support.wait_until(
                lambda: os.path.exists(self.launches), timeout=timeout):
            raise AssertionError("mock launcher was not started")

    def launch_count(self):
        try:
            with open(self.launches, "r", encoding="utf-8") as f:
                return len([ln for ln in f.read().splitlines() if ln.strip()])
        except OSError:
            return 0

    def bridge_path(self, side):
        return os.path.join(self.session.session_dir, side + ".txt")

    async def wait_bridge(self, side, predicate, timeout=2.0):
        path = self.bridge_path(side)
        last = {"line": None}

        def check():
            try:
                line = read_line(path)
            except Exception:
                return False
            vals = parse_line(line)
            last["line"] = vals
            return predicate(vals)
        ok = await support.wait_until(check, timeout=timeout, interval=0.01)
        if not ok:
            raise AssertionError("%s bridge did not match condition (last=%r)" %
                                 (side, last["line"]))
        return last["line"]


class LiveGatingTests(LivePhoneTestBase):
    async def test_gate_needs_both_calibrated_fresh_then_launches_once(self):
        await self.start_session(gate_seconds=0.25, stale_timeout=0.15)
        srv = self.session.server
        self.assertFalse(srv.test_only)
        self.assertIsNone(srv.gate)
        self.assertTrue(all(isinstance(s.backend, server.NoopBackend)
                            for s in srv.slots))

        ws1, ready1 = await self.pair(0)
        self.assertEqual(ready1["type"], "ready")
        self.assertEqual(ready1["game"], "timecrs2")
        self.assertEqual(ready1["player"], 1)
        self.assertIs(ready1["live"], True)
        self.assertEqual(ready1["livePhase"], "waiting")
        self.assertIs(ready1["active"], False)

        # P1 calibrated+fresh for longer than the gate: P2 missing -> no launch.
        await self.calibrate(ws1, True)
        self.keep_aim(ws1, 0.25, 0.75)
        await asyncio.sleep(0.4)
        self.assertEqual(self.launch_count(), 0)

        # Pre-start fire/coin are dropped, never queued.
        await ws1.send_json({"type": "fire", "x": 0.2, "y": 0.2})
        await ws1.send_json({"type": "coin"})

        # P2 paired but not calibrated: still no launch even with fresh aim.
        ws2, ready2 = await self.pair(1)
        self.assertEqual(ready2["player"], 2)
        self.keep_aim(ws2, 0.75, 0.25)
        await asyncio.sleep(0.4)
        self.assertEqual(self.launch_count(), 0)

        # P2 calibrated -> both ready; gate starts now.
        await self.calibrate(ws2, True)
        t0 = time.monotonic()
        await self.wait_for_launch(timeout=2.5)
        elapsed = time.monotonic() - t0
        self.assertGreaterEqual(elapsed, 0.20, "launched before both-ready gate")
        await asyncio.sleep(0.15)
        self.assertEqual(self.launch_count(), 1, "launcher must run exactly once")

        # Contract: tempfile.mkdtemp direct child of kit with prefix, 0700.
        with open(self.env_dirs, "r", encoding="utf-8") as f:
            dirs = [ln.strip() for ln in f if ln.strip()]
        self.assertEqual(len(dirs), 1)
        sdir = dirs[0]
        self.assertTrue(os.path.isabs(sdir))
        self.assertEqual(os.path.dirname(sdir), os.path.realpath(self.kit))
        self.assertTrue(os.path.basename(sdir).startswith("phone-session-"))
        self.assertEqual(stat.S_IMODE(os.stat(sdir).st_mode), 0o700)
        self.assertTrue(os.path.isdir(sdir))

        # Files appear only after launch; pre-start fire/coin were not queued.
        await self.wait_bridge("red", lambda v: v[0] >= 1)
        await self.wait_bridge("blue", lambda v: v[0] >= 1)
        red = await self.wait_bridge("red", lambda v: v[1] == 2500 and v[2] == 7500)
        blue = await self.wait_bridge("blue", lambda v: v[1] == 7500 and v[2] == 2500)
        # fresh active play: fire=0 cover=0 pedal=1 (DOWN) coin=0
        self.assertEqual(red[3:], [0, 0, 1, 0])
        self.assertEqual(blue[3:], [0, 0, 1, 0])

        # seq increases each heartbeat; atomic lines always valid.
        first = parse_line(read_line(self.bridge_path("red")))
        await asyncio.sleep(0.08)
        later = parse_line(read_line(self.bridge_path("red")))
        self.assertGreater(later[0], first[0])

        # Launcher exit auto-cleans dir + stops server.
        open(self.release, "w").close()
        self.assertTrue(await support.wait_until(
            lambda: self.session.exit_event.is_set(), timeout=3.0))
        await self.session.shutdown(terminate_launcher=False)
        self.assertFalse(os.path.exists(sdir))

    async def test_stale_resets_gate_and_requires_full_window_again(self):
        await self.start_session(gate_seconds=0.30, stale_timeout=0.12)
        ws1, _ = await self.pair(0)
        ws2, _ = await self.pair(1)
        await self.calibrate(ws1, True)
        await self.calibrate(ws2, True)
        self.keep_aim(ws1, 0.4, 0.4)
        # P2 aims continuously; then we cancel it before the gate completes.
        k2 = self.keep_aim(ws2, 0.6, 0.6)
        await asyncio.sleep(0.17)
        self.assertEqual(self.launch_count(), 0)
        k2.cancel()
        await asyncio.gather(k2, return_exceptions=True)
        # Let P2 go stale; P1 remains fresh.
        await asyncio.sleep(0.20)
        self.assertFalse(self.session.server.live_slot_ready(
            self.session.server.slots[1]))
        self.assertEqual(self.launch_count(), 0)
        # Resume P2: full 0.30 s window must restart (not launch immediately).
        self.keep_aim(ws2, 0.6, 0.6)
        t0 = time.monotonic()
        await asyncio.sleep(0.14)
        self.assertEqual(self.launch_count(), 0,
                         "launch did not wait for a fresh continuous window")
        await self.wait_for_launch(timeout=2.0)
        self.assertGreaterEqual(time.monotonic() - t0, 0.25)

    async def test_recalibration_resets_gate_before_launch(self):
        await self.start_session(gate_seconds=0.25, stale_timeout=0.18)
        ws1, _ = await self.pair(0)
        ws2, _ = await self.pair(1)
        await self.calibrate(ws1, True)
        await self.calibrate(ws2, True)
        self.keep_aim(ws1, 0.3, 0.3)
        k2 = self.keep_aim(ws2, 0.7, 0.7)
        await asyncio.sleep(0.15)
        # P2 recalibrates: explicit calibrated=false + pause reset the gate.
        k2.cancel()
        await asyncio.gather(k2, return_exceptions=True)
        await self.calibrate(ws2, False)
        await ws2.send_json({"type": "pause"})
        await asyncio.sleep(0.35)
        self.assertEqual(self.launch_count(), 0)
        # Re-calibrate P2 and aim again -> launch only after fresh window.
        await self.calibrate(ws2, True)
        self.keep_aim(ws2, 0.7, 0.7)
        await self.wait_for_launch(timeout=2.0)
        self.assertEqual(self.launch_count(), 1)

    async def test_pause_resets_gate_before_launch(self):
        await self.start_session(gate_seconds=0.25, stale_timeout=0.4)
        ws1, _ = await self.pair(0)
        ws2, _ = await self.pair(1)
        await self.calibrate(ws1, True)
        await self.calibrate(ws2, True)
        self.keep_aim(ws1, 0.3, 0.3)
        k2 = self.keep_aim(ws2, 0.7, 0.7)
        await asyncio.sleep(0.13)
        k2.cancel()
        await asyncio.gather(k2, return_exceptions=True)
        await ws2.send_json({"type": "pause"})
        await asyncio.sleep(0.35)
        self.assertEqual(self.launch_count(), 0,
                         "pause must prevent/reset the both-ready gate")
        self.keep_aim(ws2, 0.7, 0.7)
        await self.wait_for_launch(timeout=2.0)
        self.assertEqual(self.launch_count(), 1)


class LivePlayTests(LivePhoneTestBase):
    async def test_slot_isolation_controls_reconnect_and_cleanup(self):
        await self.start_session(
            gate_seconds=0.12, stale_timeout=0.3, fire_pulse=0.12,
            coin_pulse=0.12, publish_interval=0.01)
        ws1, _ = await self.pair(0)
        ws2, _ = await self.pair(1)
        await self.calibrate(ws1, True)
        await self.calibrate(ws2, True)
        k1 = self.keep_aim(ws1, 0.25, 0.75)
        self.keep_aim(ws2, 0.8, 0.2)
        await self.wait_for_launch(timeout=2.0)
        await self.wait_bridge("red", lambda v: v[1] == 2500 and v[2] == 7500)
        await self.wait_bridge("blue", lambda v: v[1] == 8000 and v[2] == 2000)

        # Fire/coin pulses reach only their own slot file and decay to 0.
        k1.cancel()
        await asyncio.gather(k1, return_exceptions=True)
        await ws1.send_json({"type": "fire", "x": 0.3, "y": 0.6})
        await self.wait_bridge("red", lambda v: v[3] == 1 and v[1] == 3000 and v[2] == 6000)
        await self.wait_bridge("red", lambda v: v[3] == 0, timeout=1.0)
        blue = parse_line(read_line(self.bridge_path("blue")))
        self.assertEqual(blue[3], 0)
        self.assertEqual(parse_line(read_line(self.bridge_path("red")))[5], 1,
                         "pedal stays DOWN while firing in play")
        await ws1.send_json({"type": "aim", "x": 0.25, "y": 0.75})
        await ws1.send_json({"type": "coin"})
        await self.wait_bridge("red", lambda v: v[6] == 1)
        await self.wait_bridge("red", lambda v: v[6] == 0, timeout=1.0)
        await self.wait_bridge("blue", lambda v: v[6] == 0)

        # P1 cover (look down) releases P1 pedal and suppresses P1 fire;
        # P2 stays independent with its pedal still DOWN.
        await ws1.send_json({"type": "aim", "x": 0.25, "y": 0.75})
        await ws1.send_json({"type": "hide", "on": True})
        await self.wait_bridge("red", lambda v: v[4] == 1 and v[5] == 0)
        await self.wait_bridge("blue", lambda v: v[4] == 0 and v[5] == 1)
        await ws1.send_json({"type": "fire", "x": 0.2, "y": 0.2})
        await asyncio.sleep(0.06)
        red = parse_line(read_line(self.bridge_path("red")))
        self.assertEqual(red[3], 0, "cover must suppress fire")
        self.assertEqual(red[5], 0, "cover must release the physical pedal")
        await ws2.send_json({"type": "fire", "x": 0.7, "y": 0.7})
        await self.wait_bridge("blue", lambda v: v[3] == 1 and v[5] == 1)
        await ws1.send_json({"type": "hide", "on": False})
        await self.wait_bridge("red", lambda v: v[4] == 0 and v[5] == 1)

        # P1 disconnect -> neutral red (pedal released); P2 keeps forwarding.
        await ws1.close()
        await self.wait_bridge("red", lambda v: v[1:] == [5000, 5000, 0, 0, 0, 0])
        await self.wait_bridge("blue", lambda v: v[1] == 8000 and v[2] == 2000 and v[5] == 1)
        await ws2.send_json({"type": "coin"})
        await self.wait_bridge("blue", lambda v: v[6] == 1)

        # P1 reconnects with same token: server requires calibrated re-emit,
        # then resumes independently; no second launch.
        ws1b, ready = await self.pair(0)
        self.assertEqual(ready["livePhase"], "playing")
        await self.calibrate(ws1b, True)
        self.keep_aim(ws1b, 0.4, 0.4)
        await self.wait_bridge("red", lambda v: v[1] == 4000 and v[2] == 4000 and v[5] == 1)
        await self.wait_bridge("blue", lambda v: v[1] == 8000 and v[2] == 2000)
        self.assertEqual(self.launch_count(), 1)

        sdir = self.session.session_dir
        open(self.release, "w").close()
        self.assertTrue(await support.wait_until(
            lambda: self.session.exit_event.is_set(), timeout=3.0))
        await self.session.shutdown(terminate_launcher=False)
        self.assertFalse(os.path.exists(sdir))

    async def test_live_shutdown_publishes_neutral_pedal_up_files(self):
        await self.start_session(
            gate_seconds=0.12, stale_timeout=0.3, publish_interval=0.01)
        ws1, _ = await self.pair(0)
        ws2, _ = await self.pair(1)
        await self.calibrate(ws1, True)
        await self.calibrate(ws2, True)
        self.keep_aim(ws1, 0.25, 0.75)
        self.keep_aim(ws2, 0.75, 0.25)
        await self.wait_for_launch(timeout=2.0)
        red = await self.wait_bridge("red", lambda v: v[5] == 1)
        blue = await self.wait_bridge("blue", lambda v: v[5] == 1)
        # Stop the server while the game/launcher is still alive: it must
        # publish strictly newer neutral lines with the pedal UP.
        await self.session.server.stop()
        red_after = parse_line(read_line(self.bridge_path("red")))
        blue_after = parse_line(read_line(self.bridge_path("blue")))
        self.assertEqual(red_after[1:], [5000, 5000, 0, 0, 0, 0])
        self.assertEqual(blue_after[1:], [5000, 5000, 0, 0, 0, 0])
        self.assertGreater(red_after[0], red[0])
        self.assertGreater(blue_after[0], blue[0])

    async def test_dashboard_private_qr_rectangles_and_status(self):
        await self.start_session(gate_seconds=0.2, stale_timeout=0.18)
        dash = self.session.dashboard
        html_text = await self.fetch_text("/d/%s/" % dash.key)
        self.assertEqual(html_text.count('class="segno"'), 2)
        self.assertIn("RED — P1", html_text)
        self.assertIn("BLUE — P2", html_text)
        self.assertIn("aspect-ratio:4 / 3", html_text)
        for target in ("CENTER", "TL", "TR", "BR", "BL"):
            self.assertIn(">%s<" % target, html_text)
        # Corner targets must sit on the rectangle's true corners, otherwise
        # following the labeled targets calibrates an inset (compressed) area.
        for corner, pos in (("tl", "left:0; top:0;"),
                            ("tr", "left:100%; top:0;"),
                            ("br", "left:100%; top:100%;"),
                            ("bl", "left:0; top:100%;")):
            self.assertIn(".target.%s { %s }" % (corner, pos), html_text)
        self.assertNotIn("left:8%", html_text)
        self.assertNotIn("left:92%", html_text)
        self.assertIn("true corners", html_text)
        for slot in self.session.server.slots:
            self.assertNotIn(slot.token, html_text,
                             "pairing token must not appear as text")

        # Wrong/missing dashboard key is 404; API requires key.
        status, _ = await self.fetch_raw("/d/wrong-key/")
        self.assertEqual(status, 404)
        status, _ = await self.fetch_raw("/api/status")
        self.assertEqual(status, 404)
        status, _ = await self.fetch_raw("/api/status?key=wrong")
        self.assertEqual(status, 404)
        status, body = await self.fetch_raw("/api/status?key=%s" % dash.key)
        self.assertEqual(status, 200)
        for slot in self.session.server.slots:
            self.assertNotIn(slot.token, body)
        snap = await self.fetch_json("/api/status?key=%s" % dash.key)
        self.assertEqual([s["side"] for s in snap["slots"]], ["red", "blue"])
        self.assertEqual([s["label"] for s in snap["slots"]],
                         ["WAITING FOR PHONE", "WAITING FOR PHONE"])

        ws1, _ = await self.pair(0)
        snap = await self.fetch_json("/api/status?key=%s" % dash.key)
        self.assertEqual(snap["slots"][0]["label"], "PAIRED — CALIBRATE ON PHONE")
        self.assertEqual(snap["slots"][1]["label"], "WAITING FOR PHONE")
        await self.calibrate(ws1, True)
        self.keep_aim(ws1, 0.5, 0.5)
        await support.wait_until(
            lambda: self.session.server.live_snapshot()["slots"][0]["fresh"],
            timeout=1.0)
        snap = await self.fetch_json("/api/status?key=%s" % dash.key)
        self.assertIn("CALIBRATED", snap["slots"][0]["label"])
        self.assertIn("WAITING", snap["slots"][1]["label"])
        self.assertFalse(snap["launched"])

    async def test_live_never_constructs_real_backend_and_no_prelaunch_files(self):
        with mock.patch.object(server.RealBackend, "__init__",
                               side_effect=AssertionError("OS backend in live")), \
             mock.patch.object(server, "post_move",
                               side_effect=AssertionError("OS move in live")):
            await self.start_session()
            for slot in self.session.server.slots:
                self.assertIsInstance(slot.backend, server.NoopBackend)
            ws1, _ = await self.pair(0)
            await self.calibrate(ws1, True)
            await ws1.send_json({"type": "aim", "x": 0.5, "y": 0.5})
            await ws1.send_json({"type": "fire", "x": 0.5, "y": 0.5})
            await ws1.send_json({"type": "coin"})
            await asyncio.sleep(0.1)
            self.assertFalse(os.path.exists(self.bridge_path("red")))
            self.assertFalse(os.path.exists(self.bridge_path("blue")))

    async def fetch_raw(self, path):
        url = "http://127.0.0.1:%d%s" % (self.session.dashboard.port, path)
        async with self.http.get(url) as resp:
            return resp.status, await resp.text()

    async def fetch_text(self, path):
        status, body = await self.fetch_raw(path)
        self.assertEqual(status, 200)
        return body

    async def fetch_json(self, path):
        status, body = await self.fetch_raw(path)
        self.assertEqual(status, 200)
        import json
        return json.loads(body)


class LivePreviewTests(LivePhoneTestBase):
    async def fetch_raw(self, path):
        url = "http://127.0.0.1:%d%s" % (self.session.dashboard.port, path)
        async with self.http.get(url) as resp:
            return resp.status, await resp.text()

    async def fetch_json(self, path):
        status, body = await self.fetch_raw(path)
        self.assertEqual(status, 200)
        import json
        return json.loads(body)

    async def snapshot(self):
        return await self.fetch_json(
            "/api/status?key=%s" % self.session.dashboard.key)

    async def test_preview_cross_slot_isolation_validation_and_clearing(self):
        await self.start_session(gate_seconds=0.25, stale_timeout=0.18)
        ws1, _ = await self.pair(0)
        ws2, _ = await self.pair(1)
        key = self.session.dashboard.key

        # Preview is accepted on live paired sockets but never makes a slot
        # fresh/ready, never launches, writes no bridge files, and leaks no gyro.
        await ws1.send_json({"type": "preview", "x": 0.2, "y": 0.3})
        await ws2.send_json({"type": "preview", "x": 0.8, "y": 0.7})
        await asyncio.sleep(0.05)
        snap = await self.snapshot()
        self.assertEqual(snap["slots"][0]["preview"]["x"], 0.2)
        self.assertEqual(snap["slots"][0]["preview"]["y"], 0.3)
        self.assertIs(snap["slots"][0]["preview"]["approximate"], True)
        self.assertEqual(snap["slots"][1]["preview"]["x"], 0.8)
        self.assertEqual(snap["slots"][1]["preview"]["y"], 0.7)
        self.assertIs(snap["slots"][1]["preview"]["approximate"], True)
        self.assertFalse(snap["slots"][0]["fresh"])
        self.assertFalse(snap["slots"][0]["ready"])
        self.assertFalse(snap["slots"][1]["fresh"])
        self.assertEqual(self.launch_count(), 0)
        self.assertFalse(os.path.exists(self.bridge_path("red")))
        self.assertFalse(os.path.exists(self.bridge_path("blue")))
        status, body = await self.fetch_raw("/api/status?key=wrong")
        self.assertEqual(status, 404)
        status, body = await self.fetch_raw("/api/status?key=%s" % key)
        self.assertEqual(status, 200)
        for slot in self.session.server.slots:
            self.assertNotIn(slot.token, body)
        # No raw orientation/gyro fields are exposed (only x/y/approximate/age).
        for side in ("red", "blue"):
            p = snap["slots"][0 if side == "red" else 1]["preview"]
            self.assertEqual(set(p.keys()), {"x", "y", "approximate", "age_ms"})

        # Strict validation: malformed/out-of-range/non-finite/extra-key
        # previews are rejected without altering the stored preview.
        bad = [
            {"type": "preview", "x": -0.01, "y": 0.5},
            {"type": "preview", "x": 1.01, "y": 0.5},
            {"type": "preview", "x": 0.5, "y": 1.01},
            {"type": "preview", "x": "0.5", "y": 0.5},
            {"type": "preview", "x": None, "y": 0.5},
            {"type": "preview", "x": True, "y": 0.5},
            {"type": "preview", "x": 0.5},
            {"type": "preview", "x": 0.5, "y": 0.5, "extra": 1},
            {"type": "preview", "x": 0.5, "y": 0.5, "approximate": True},
            {"type": "aim", "x": 0.9, "y": 0.9},
        ]
        for msg in bad:
            await ws1.send_json(msg)
        await ws1.send_str('{"type":"preview","x":NaN,"y":0.5}')
        await ws1.send_str('{"type":"preview","x":0.5,"y":Infinity}')
        await asyncio.sleep(0.05)
        snap = await self.snapshot()
        self.assertEqual(snap["slots"][0]["preview"]["x"], 0.2)
        self.assertEqual(snap["slots"][0]["preview"]["y"], 0.3)
        self.assertEqual(snap["slots"][1]["preview"]["x"], 0.8)
        self.assertFalse(snap["slots"][0]["fresh"])

        # Approximate-preview flag clears once calibrated (server state only).
        await self.calibrate(ws1, True)
        await ws1.send_json({"type": "preview", "x": 0.4, "y": 0.6})
        await asyncio.sleep(0.03)
        snap = await self.snapshot()
        self.assertIs(snap["slots"][0]["preview"]["approximate"], False)
        self.assertEqual(snap["slots"][0]["preview"]["x"], 0.4)
        self.assertIs(snap["slots"][1]["preview"]["approximate"], True)
        self.assertEqual(snap["slots"][1]["preview"]["x"], 0.8)
        self.assertFalse(snap["slots"][0]["fresh"],
                         "preview must not refresh aim freshness")

        # Pause clears only that slot's preview immediately.
        await ws1.send_json({"type": "pause"})
        await asyncio.sleep(0.03)
        snap = await self.snapshot()
        self.assertIsNone(snap["slots"][0]["preview"])
        self.assertEqual(snap["slots"][1]["preview"]["x"], 0.8)

        # While paused after calibration, further previews stay hidden.
        await ws1.send_json({"type": "preview", "x": 0.6, "y": 0.4})
        await asyncio.sleep(0.03)
        self.assertIsNone((await self.snapshot())["slots"][0]["preview"])
        # Fresh aim unpauses the slot; previews then show again.
        await ws1.send_json({"type": "aim", "x": 0.5, "y": 0.5})
        await ws1.send_json({"type": "preview", "x": 0.6, "y": 0.4})
        await asyncio.sleep(0.03)
        self.assertIsNotNone((await self.snapshot())["slots"][0]["preview"])
        # Recalibration reset clears immediately without touching the other slot.
        await self.calibrate(ws1, False)
        snap = await self.snapshot()
        self.assertIsNone(snap["slots"][0]["preview"])
        self.assertEqual(snap["slots"][1]["preview"]["x"], 0.8)

        # Disconnect clears the disconnected slot's preview; other slot stays.
        await ws1.send_json({"type": "preview", "x": 0.7, "y": 0.2})
        await asyncio.sleep(0.03)
        self.assertIsNotNone((await self.snapshot())["slots"][0]["preview"])
        await ws1.close()
        snap = await self.snapshot()
        self.assertIsNone(snap["slots"][0]["preview"])
        self.assertEqual(snap["slots"][1]["preview"]["x"], 0.8)
        await ws2.send_json({"type": "preview", "x": 0.9, "y": 0.1})
        await asyncio.sleep(0.03)
        snap = await self.snapshot()
        self.assertEqual(snap["slots"][1]["preview"]["x"], 0.9)
        self.assertIsNone(snap["slots"][0]["preview"])

        # Dropout/stale: no fresh preview for > ~400 ms -> marker cleared.
        await asyncio.sleep(0.45)
        snap = await self.snapshot()
        self.assertIsNone(snap["slots"][1]["preview"],
                         "stale preview must be cleared within ~400 ms")

    async def test_preview_never_affects_launch_freshness_or_bridge(self):
        await self.start_session(
            gate_seconds=0.12, stale_timeout=0.15, publish_interval=0.01)
        srv = self.session.server
        ws1, _ = await self.pair(0)
        ws2, _ = await self.pair(1)
        # Preview-only traffic (no calibrated/aim) never launches the game.
        for _ in range(8):
            await ws1.send_json({"type": "preview", "x": 0.1, "y": 0.1})
            await ws2.send_json({"type": "preview", "x": 0.9, "y": 0.9})
            await asyncio.sleep(0.03)
        self.assertEqual(self.launch_count(), 0)
        self.assertFalse(os.path.exists(self.bridge_path("red")))
        self.assertFalse(os.path.exists(self.bridge_path("blue")))

        # Launch normally, then verify preview cannot extend freshness, change
        # bridge aim coords, fire, cover or coin.
        await self.calibrate(ws1, True)
        await self.calibrate(ws2, True)
        self.keep_aim(ws1, 0.25, 0.75, interval=0.02)
        self.keep_aim(ws2, 0.8, 0.2, interval=0.02)
        await self.wait_for_launch(timeout=2.0)
        await self.wait_bridge("red", lambda v: v[1] == 2500 and v[2] == 7500)
        await self.wait_bridge("blue", lambda v: v[1] == 8000 and v[2] == 2000)
        self.assertEqual(self.launch_count(), 1)
        # Stop P1 aim and send only previews; slot must go stale and bridge
        # neutral within stale_timeout while P2 remains live and unaffected.
        for task in self.keep:
            task.cancel()
        await asyncio.gather(*self.keep, return_exceptions=True)
        self.keep = []
        # Restart P2 aim only.
        self.keep_aim(ws2, 0.8, 0.2, interval=0.02)
        for _ in range(8):
            await ws1.send_json({"type": "preview", "x": 0.95, "y": 0.05})
            await asyncio.sleep(0.025)
        self.assertFalse(srv.live_slot_ready(srv.slots[0]))
        await self.wait_bridge("red", lambda v: v[1:] == [5000, 5000, 0, 0, 0, 0])
        await self.wait_bridge("blue", lambda v: v[1] == 8000 and v[2] == 2000)
        self.assertEqual(self.launch_count(), 1)

        # While P1 is fresh, preview must not overwrite bridge aim coords or
        # create fire/cover/coin.
        self.keep_aim(ws1, 0.25, 0.75, interval=0.02)
        await self.wait_bridge("red", lambda v: v[1] == 2500 and v[2] == 7500)
        self.keep[0].cancel()
        await asyncio.gather(self.keep[0], return_exceptions=True)
        self.keep = [self.keep[1]]
        await ws1.send_json({"type": "aim", "x": 0.25, "y": 0.75})
        await ws1.send_json({"type": "preview", "x": 0.95, "y": 0.05})
        await ws1.send_json({"type": "preview", "x": 0.05, "y": 0.95})
        await asyncio.sleep(0.04)
        red = parse_line(read_line(self.bridge_path("red")))
        self.assertEqual(red[1], 2500, "preview leaked into bridge aim x")
        self.assertEqual(red[2], 7500, "preview leaked into bridge aim y")
        self.assertEqual(red[3:], [0, 0, 1, 0],
                         "preview must not fire/cover/coin; pedal stays DOWN in play")
        snap = await self.snapshot()
        self.assertEqual(snap["slots"][0]["preview"]["x"], 0.05)
        self.assertEqual(red[3:], [0, 0, 1, 0])

    async def test_dashboard_html_contains_reticle_hint_preserves_targets(self):
        await self.start_session(gate_seconds=0.2)
        html_text = await self.fetch_raw("/d/%s/" % self.session.dashboard.key)
        status, html_text = html_text
        self.assertEqual(status, 200)
        # Two boxes each have the pre-center hint and a hidden hollow reticle.
        self.assertEqual(html_text.count("Aim phone at the glowing ring; diamond = rough preview only"), 2)
        self.assertEqual(html_text.count('id="sight-red"'), 1)
        self.assertEqual(html_text.count('id="sight-blue"'), 1)
        self.assertEqual(html_text.count('id="sightTag-red"'), 1)
        self.assertEqual(html_text.count('id="sightTag-blue"'), 1)
        self.assertIn("Approx. aim", html_text)
        self.assertIn("sightRing", html_text)
        # ~20 Hz non-overlapping status poll and stale/hidden handling present.
        self.assertIn("POLL_MS = 50", html_text)
        self.assertIn("inFlight", html_text)
        self.assertIn("visibilitychange", html_text)
        self.assertIn("AbortController", html_text)
        # QR codes, labels and true-corner target positions are preserved.
        self.assertEqual(html_text.count('class="segno"'), 2)
        for target in ("CENTER", "TL", "TR", "BR", "BL"):
            self.assertIn(">%s<" % target, html_text)
        for corner, pos in (("tl", "left:0; top:0;"),
                            ("tr", "left:100%; top:0;"),
                            ("br", "left:100%; top:100%;"),
                            ("bl", "left:0; top:100%;")):
            self.assertIn(".target.%s { %s }" % (corner, pos), html_text)
        self.assertIn("aspect-ratio:4 / 3", html_text)
        for slot in self.session.server.slots:
            self.assertNotIn(slot.token, html_text)


class NonLivePreviewTests(unittest.IsolatedAsyncioTestCase):
    async def test_preview_message_rejected_in_non_live_modes(self):
        tmp = tempfile.mkdtemp(prefix="tc-nonlive-preview-")
        srv = http = ws = None
        try:
            backend = support.FakeBackend()
            srv, cfg = await support.start_server(
                tmp, dry_run=True, game="timecris", backend=backend)
            http = await support.make_session()
            ws = await support.connect_ws(http, srv)
            ready = await support.pair(ws, srv.token)
            self.assertEqual(ready["type"], "ready")
            st = srv.slots[0].state
            self.assertIsNone(st.preview)
            await ws.send_json({"type": "preview", "x": 0.25, "y": 0.75})
            await ws.send_json({"type": "preview", "x": 0.1, "y": 0.2})
            await asyncio.sleep(0.05)
            self.assertIsNone(st.preview,
                              "non-live server must not store preview state")
            self.assertNotIn("preview", str(cfg.out.getvalue()))
            # Normal aim still works and nothing was posted by preview.
            await ws.send_json({"type": "aim", "x": 0.5, "y": 0.5})
            await asyncio.sleep(0.05)
            self.assertIn("move", backend.names())
            self.assertNotIn("preview", backend.names())
        finally:
            if ws is not None:
                try:
                    await ws.close()
                except Exception:
                    pass
            if http is not None:
                await http.close()
            if srv is not None:
                await srv.stop()
            shutil.rmtree(tmp, ignore_errors=True)


class PublicTunnelModeTests(LivePhoneTestBase):
    async def test_public_origin_urls_and_exact_origin_allowlist(self):
        await self.start_session(public_origin="https://Demo.Ngrok-Free.App/")
        srv = self.session.server
        self.assertEqual(srv.allowed_origins, {"https://demo.ngrok-free.app"})
        self.assertEqual(len(srv.urls), 2)
        for url in srv.urls:
            self.assertTrue(url.startswith("https://demo.ngrok-free.app/#"))
        self.assertNotIn(":443", srv.urls[0])
        self.assertNotEqual(srv.slots[0].token, srv.slots[1].token)

        # Exact public Origin upgrades; deliberately bad token is rejected.
        ws = await self.http.ws_connect(
            support.ws_url(srv.port),
            headers={"Origin": "https://demo.ngrok-free.app"})
        await ws.send_json({"type": "pair", "token": "bad-not-real"})
        self.assertEqual(await support.expect_close(ws), server.CLOSE_AUTH)

        # Loopback/local Origin must NOT be trusted in public tunnel mode.
        with self.assertRaises(aiohttp.WSServerHandshakeError) as ctx:
            await self.http.ws_connect(
                support.ws_url(srv.port),
                headers={"Origin": support.origin(srv.port)})
        self.assertEqual(ctx.exception.status, 403)

        # Local keyed dashboard remains loopback-only and renders public QRs.
        dash = self.session.dashboard
        self.assertEqual(dash.site._server.sockets[0].getsockname()[0],
                         "127.0.0.1")
        async with self.http.get(
                "http://127.0.0.1:%d/d/%s/" % (dash.port, dash.key)) as resp:
            self.assertEqual(resp.status, 200)
            html = await resp.text()
        self.assertEqual(html.count('class="segno"'), 2)
        for slot in srv.slots:
            self.assertNotIn(slot.token, html)
        self.assertNotIn("demo.ngrok-free.app/#" + srv.slots[0].token, html)

    async def test_dashboard_url_file_is_private_and_not_printed(self):
        path = os.path.join(self.tmp, "dash.url")
        await self.start_session(dashboard_url_file=path)
        self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
        with open(path, "r", encoding="utf-8") as f:
            content = f.read().strip()
        self.assertEqual(content, self.session.dashboard.url)
        printed = self.out.getvalue() + self.err.getvalue()
        self.assertNotIn(self.session.dashboard.key, printed)
        self.assertNotIn("dashboard.url", printed)
        for slot in self.session.server.slots:
            self.assertNotIn(slot.token, printed)


class LiveUnitTests(unittest.TestCase):
    def test_public_origin_validation(self):
        self.assertEqual(
            server.normalize_public_origin("HTTPS://Example.COM/"),
            ("https://example.com", "example.com", 443))
        self.assertEqual(
            server.normalize_public_origin("https://host.example:8443"),
            ("https://host.example:8443", "host.example", 8443))
        self.assertEqual(
            server.normalize_public_origin("https://host.example:443"),
            ("https://host.example", "host.example", 443))
        for bad in ("http://host.example", "https://host.example/path",
                    "https://host.example/?x=1", "https://host.example/#x",
                    "https://*.example.com", "https://u@host.example",
                    "https://host.example:0", "", "https://host example"):
            with self.assertRaises(server.ConfigError, msg=bad):
                server.normalize_public_origin(bad)
        self.assertEqual(server.build_url("host.example", 443, "T"),
                         "https://host.example/#T")
        self.assertEqual(server.build_url("host.example", 8443, "T"),
                         "https://host.example:8443/#T")

    def test_session_dir_contract_and_safe_cleanup(self):
        tmp = tempfile.mkdtemp(prefix="tc-live-unit-")
        try:
            kit = os.path.join(tmp, "kit")
            os.mkdir(kit)
            p = play_phones.make_session_dir(kit)
            self.assertEqual(os.path.dirname(p), os.path.realpath(kit))
            self.assertTrue(os.path.basename(p).startswith("phone-session-"))
            self.assertEqual(stat.S_IMODE(os.stat(p).st_mode), 0o700)
            # cleanup refuses foreign paths
            foreign = os.path.join(tmp, "other")
            os.mkdir(foreign)
            play_phones.cleanup_session_dir(foreign, kit)
            self.assertTrue(os.path.isdir(foreign))
            play_phones.cleanup_session_dir(p, kit)
            self.assertFalse(os.path.exists(p))
            env = play_phones.build_launch_env(
                {"TC2_PHONE_SIDE": "blue", "KEEP": "1"}, p)
            self.assertEqual(env["TC2_PHONE_DIR"], p)
            self.assertNotIn("TC2_PHONE_SIDE", env)
            self.assertEqual(env["KEEP"], "1")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_validate_preview_strict(self):
        self.assertEqual(server.validate_preview({"type": "preview", "x": 0, "y": 1}),
                         (0.0, 1.0))
        self.assertEqual(server.validate_preview({"type": "preview", "x": 0.25, "y": 0.75}),
                         (0.25, 0.75))
        for bad in (
            {"type": "preview", "x": -0.001, "y": 0.5},
            {"type": "preview", "x": 1.001, "y": 0.5},
            {"type": "preview", "x": 0.5, "y": -0.1},
            {"type": "preview", "x": 0.5, "y": 1.1},
            {"type": "preview", "x": float("nan"), "y": 0.5},
            {"type": "preview", "x": 0.5, "y": float("inf")},
            {"type": "preview", "x": "0.5", "y": 0.5},
            {"type": "preview", "x": True, "y": 0.5},
            {"type": "preview", "x": 0.5},
            {"type": "preview", "x": 0.5, "y": 0.5, "z": 0},
            {"type": "preview", "x": 0.5, "y": 0.5, "approximate": False},
            {"type": "aim", "x": 0.5, "y": 0.5},
            {"type": "preview", "on": True},
        ):
            self.assertIsNone(server.validate_preview(bad), msg=repr(bad))

    def test_live_instructions_match_mode_and_transport(self):
        for mode, public in (("solo", None), ("linked", None),
                             ("solo", "https://demo.ngrok-free.app"),
                             ("linked", "https://demo.ngrok-free.app")):
            out = io.StringIO()
            session = play_phones.PlayPhonesSession(
                mode=mode, public_origin=public, out=out)
            session._print_instructions()
            text = out.getvalue()
            self.assertNotIn("accept the local cert", text)
            after_launch = [ln for ln in text.splitlines()
                            if "After launch:" in ln]
            self.assertEqual(len(after_launch), 1)
            self.assertNotIn("CENTER", after_launch[0])
            self.assertNotIn("RECALIBRATE", after_launch[0])
            if mode == "solo":
                self.assertIn("scan only the RED/P1 QR", text)
                self.assertIn("close the game window normally", text)
                self.assertNotIn("close both game windows", text)
                self.assertNotIn("BLUE/P2 phone", text)
            else:
                self.assertIn("BLUE/P2 phone scan the blue QR", text)
                self.assertIn("close both game windows normally", text)
            if public:
                self.assertIn("any network through the tunnel", text)
                self.assertIn("Visit Site once", text)
                self.assertNotIn("same Wi-Fi", text)
                self.assertNotIn("local certificate", text)
            else:
                self.assertIn("same Wi-Fi as this Mac", text)
                self.assertIn("local certificate", text)
                self.assertNotIn("any network", text)

    def test_play_ngrok_forwards_custom_kit_dir(self):
        path = os.path.join(REPO_ROOT, "play-ngrok.sh")
        with open(path, "r", encoding="utf-8") as f:
            script = f.read()
        self.assertIn('--kit-dir "$KIT"', script)

    def test_launcher_bridge_warning_detects_missing_hooks(self):
        tmp = tempfile.mkdtemp(prefix="tc-live-warn-")
        try:
            p = os.path.join(tmp, "l.sh")
            with open(p, "w") as f:
                f.write("#!/bin/sh\necho hi\n")
            self.assertIsNotNone(play_phones.launcher_bridge_warning(p))
            with open(p, "w") as f:
                f.write("# TC2_PHONE_DIR TC2_PHONE_SIDE -autoboot_script\n")
            self.assertIsNone(play_phones.launcher_bridge_warning(p))
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
