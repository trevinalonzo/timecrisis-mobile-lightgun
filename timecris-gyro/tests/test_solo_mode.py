"""Live solo/linked mode choice tests: loopback only, mock launchers only.

Never launches MAME/play-linked.sh/play-solo.sh; uses disposable mock scripts
under a temporary kit directory and loopback HTTPS/WSS + keyed local dashboard.
"""

import asyncio
import contextlib
import importlib.util
import io
import json
import os
import shutil
import stat
import tempfile
import time
import unittest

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
    return [int(p) for p in parts]


class SoloModeBase(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.mkdtemp(prefix="tc-solo-test-")
        self.kit = os.path.join(self.tmp, "kit")
        os.mkdir(self.kit)
        self.linked_launches = os.path.join(self.tmp, "linked.txt")
        self.solo_launches = os.path.join(self.tmp, "solo.txt")
        self.env_dirs = os.path.join(self.tmp, "dirs.txt")
        self.release = os.path.join(self.tmp, "release")
        template = """#!/bin/sh
# Mock {name} launcher for tests only. Hooks markers: TC2_PHONE_DIR TC2_PHONE_SIDE autoboot_script
printf '%s\\n' "$TC2_PHONE_DIR" >> '{launches}'
printf '%s\\n' "$TC2_PHONE_DIR" >> '{dirs}'
while [ ! -f '{release}' ]; do sleep 0.02; done
exit 0
"""
        for name, marker in (("play-linked.sh", self.linked_launches),
                             ("play-solo.sh", self.solo_launches),
                             ("mock-linked.sh", self.linked_launches),
                             ("mock-solo.sh", self.solo_launches)):
            path = os.path.join(self.kit, name)
            with open(path, "w", encoding="utf-8") as f:
                f.write(template.format(name=name, launches=marker,
                                        dirs=self.env_dirs, release=self.release))
            os.chmod(path, 0o755)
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
            gate_seconds=0.22,
            open_browser=False,
            out=out,
            err=err,
            detect=lambda: "127.0.0.1",
            stale_timeout=0.16,
            fire_pulse=0.08,
            coin_pulse=0.08,
            publish_interval=0.01,
        )
        opts.update(kw)
        self.out = out
        self.err = err
        self.session = play_phones.PlayPhonesSession(**opts)
        await self.session.start()
        self.http = await support.make_session()
        return self.session

    def dash_url(self, path):
        return "http://127.0.0.1:%d%s" % (self.session.dashboard.port, path)

    async def fetch_raw(self, path):
        async with self.http.get(self.dash_url(path)) as resp:
            return resp.status, await resp.text()

    async def fetch_json(self, path):
        status, body = await self.fetch_raw(path)
        self.assertEqual(status, 200, body)
        return json.loads(body)

    async def post_mode(self, body=None, *, key=None, headers=None,
                        content_type="application/json", origin=None):
        if key is None:
            key = self.session.dashboard.key
        raw = json.dumps(body if body is not None else {"mode": "solo"})
        hdrs = {"X-TC2-Dashboard": "1"}
        if origin is not None:
            hdrs["Origin"] = origin
        if headers is not None:
            hdrs.update(headers)
        if headers is not None and "" in headers:
            hdrs.pop("", None)
        data = raw.encode("utf-8")
        if content_type is not None:
            hdrs["Content-Type"] = content_type
        async with self.http.post(self.dash_url("/api/mode?key=%s" % key),
                                  data=data, headers=hdrs) as resp:
            return resp.status, await resp.text()

    async def pair(self, index):
        srv = self.session.server
        ws = await support.connect_ws(self.http, srv)
        self.ws.append(ws)
        await ws.send_json({"type": "pair", "token": srv.slots[index].token})
        ready = await support.recv_json(ws)
        return ws, ready

    async def pair_rejected(self, index):
        srv = self.session.server
        ws = await support.connect_ws(self.http, srv)
        self.ws.append(ws)
        await ws.send_json({"type": "pair", "token": srv.slots[index].token})
        return await support.expect_close(ws)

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

    def launch_count(self, marker):
        try:
            with open(marker, "r", encoding="utf-8") as f:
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


class ModeChoiceApiTests(SoloModeBase):
    async def test_default_linked_keyed_csrf_get_and_switching(self):
        await self.start_session()
        key = self.session.dashboard.key
        origin = self.session.dashboard.origin

        # Default is Linked with both slots and two QRs.
        snap = await self.fetch_json("/api/status?key=%s" % key)
        self.assertEqual(snap["mode"], "linked")
        self.assertIs(snap["mode_locked"], False)
        self.assertEqual([s["side"] for s in snap["slots"]], ["red", "blue"])
        html_linked = (await self.fetch_raw("/d/%s/" % key))[1]
        self.assertEqual(html_linked.count('class="segno"'), 2)
        self.assertIn("TWO-PHONE CALIBRATION", html_linked)
        self.assertIn('id="mode-solo"', html_linked)
        self.assertIn('id="mode-linked"', html_linked)
        # Preserve default ngrok startup HTML checks.
        self.assertIn('class="segno"', html_linked)

        # Wrong key is always 404 and changes nothing.
        status, _ = await self.fetch_raw("/api/status?key=wrong")
        self.assertEqual(status, 404)
        status, _ = await self.fetch_raw("/d/wrong/")
        self.assertEqual(status, 404)
        status, _ = await self.post_mode(key="wrong")
        self.assertEqual(status, 404)
        self.assertEqual(self.session.server.live_mode, "linked")

        # No CSRF header, wrong Origin, wrong content type, malformed body.
        status, _ = await self.post_mode(headers={"X-TC2-Dashboard": ""})
        self.assertEqual(status, 403)
        status, _ = await self.post_mode(origin="http://evil.invalid")
        self.assertEqual(status, 403)
        status, _ = await self.post_mode(origin="http://127.0.0.1:1")
        self.assertEqual(status, 403)
        status, _ = await self.post_mode(
            headers={"Sec-Fetch-Site": "cross-site"})
        self.assertEqual(status, 403)
        status, _ = await self.post_mode(content_type="text/plain")
        self.assertEqual(status, 415)
        status, _ = await self.post_mode(content_type=None)
        self.assertEqual(status, 415)
        for bad in ({"mode": "solo", "extra": 1}, {"mode": "both"},
                    {"mode": None}, [], {"step": 0}):
            status, _ = await self.post_mode(body=bad)
            self.assertEqual(status, 400, msg=repr(bad))
        self.assertEqual(self.session.server.live_mode, "linked")

        # GET can never change state (even with mode in query/body).
        status, body = await self.fetch_raw("/api/mode?key=%s&mode=solo" % key)
        self.assertEqual(status, 405)
        status, _ = await self.fetch_raw("/api/mode?key=wrong&mode=solo")
        self.assertEqual(status, 404)
        self.assertEqual(self.session.server.live_mode, "linked")
        self.assertEqual([s["side"] for s in (await self.fetch_json(
            "/api/status?key=%s" % key))["slots"]], ["red", "blue"])

        # Authorized switch to Solo: one red slot, one QR, one centered 4:3 box.
        status, body = await self.post_mode(
            {"mode": "solo"}, origin=origin,
            headers={"Sec-Fetch-Site": "same-origin"})
        self.assertEqual(status, 200, body)
        self.assertEqual(json.loads(body)["mode"], "solo")
        snap = await self.fetch_json("/api/status?key=%s" % key)
        self.assertEqual(snap["mode"], "solo")
        self.assertEqual([s["side"] for s in snap["slots"]], ["red"])
        html_solo = (await self.fetch_raw("/d/%s/" % key))[1]
        self.assertEqual(html_solo.count('class="segno"'), 1)
        self.assertIn("SOLO CALIBRATION", html_solo)
        self.assertIn('class="cabs solo"', html_solo)
        self.assertEqual(html_solo.count('class="rect red"'), 1)
        self.assertNotIn('class="rect blue"', html_solo)
        self.assertIn('id="sight-red"', html_solo)
        self.assertEqual(html_solo.count('id="sight-red"'), 1)
        self.assertNotIn('id="sight-blue"', html_solo)
        # Solo instructions never claim both phones are required.
        self.assertNotIn("keep both phones aimed", html_solo)
        self.assertIn("single cabinet", html_solo)
        self.assertIn('id="mode-linked"', html_solo)
        for slot in self.session.server.slots:
            self.assertNotIn(slot.token, html_solo)

        # Switching back before pairing restores Linked (no stale QR/layout).
        status, body = await self.post_mode({"mode": "linked"})
        self.assertEqual(status, 200, body)
        snap = await self.fetch_json("/api/status?key=%s" % key)
        self.assertEqual([s["side"] for s in snap["slots"]], ["red", "blue"])
        html_linked2 = (await self.fetch_raw("/d/%s/" % key))[1]
        self.assertEqual(html_linked2.count('class="segno"'), 2)
        self.assertIn("TWO-PHONE CALIBRATION", html_linked2)
        self.assertEqual(self.launch_count(self.linked_launches), 0)
        self.assertEqual(self.launch_count(self.solo_launches), 0)

    async def test_mode_switch_validates_selected_launcher_and_keeps_mode(self):
        await self.start_session()
        srv = self.session.server
        key = self.session.dashboard.key
        solo_path = self.session.solo_launcher
        os.unlink(solo_path)
        status, body = await self.post_mode({"mode": "solo"})
        self.assertEqual(status, 400, body)
        payload = json.loads(body)
        self.assertIs(payload["ok"], False)
        self.assertEqual(payload["error"], "launcher")
        self.assertIn("not found", payload["message"])
        self.assertEqual(srv.live_mode, "linked")

        with open(solo_path, "w", encoding="utf-8") as f:
            f.write("#!/bin/sh\nexit 0\n")
        os.chmod(solo_path, 0o644)
        status, body = await self.post_mode({"mode": "solo"})
        self.assertEqual(status, 400, body)
        payload = json.loads(body)
        self.assertEqual(payload["error"], "launcher")
        self.assertIn("not executable", payload["message"])
        self.assertEqual(srv.live_mode, "linked")
        snap = await self.fetch_json("/api/status?key=%s" % key)
        self.assertEqual(snap["mode"], "linked")
        self.assertEqual([s["side"] for s in snap["slots"]], ["red", "blue"])

        os.chmod(solo_path, 0o755)
        status, body = await self.post_mode({"mode": "solo"})
        self.assertEqual(status, 200, body)
        self.assertEqual(srv.live_mode, "solo")

    async def test_mode_locks_on_pair_and_solo_rejects_blue_old_token(self):
        await self.start_session()
        srv = self.session.server
        key = self.session.dashboard.key
        status, _ = await self.post_mode({"mode": "solo"})
        self.assertEqual(status, 200)

        # Blue with the old valid linked token is rejected in Solo and does
        # not latch/pair or expose a blue slot.
        self.assertEqual(await self.pair_rejected(1), server.CLOSE_AUTH)
        snap = await self.fetch_json("/api/status?key=%s" % key)
        self.assertEqual([s["side"] for s in snap["slots"]], ["red"])
        self.assertIs(snap["mode_locked"], False)

        ws, ready = await self.pair(0)
        self.assertEqual(ready["player"], 1)
        self.assertEqual(ready["mode"], "solo")
        snap = await self.fetch_json("/api/status?key=%s" % key)
        self.assertIs(snap["mode_locked"], True)

        # Switching mode while paired is rejected (409, state unchanged).
        status, body = await self.post_mode({"mode": "linked"})
        self.assertEqual(status, 409, body)
        self.assertEqual(srv.live_mode, "solo")
        self.assertEqual(srv.slots[0].state.controller is not None, True)

        # Lock is latched after a paired phone disconnects.
        await ws.close()
        await support.wait_until(
            lambda: srv.slots[0].state.controller is None, timeout=1.0)
        status, body = await self.post_mode({"mode": "linked"})
        self.assertEqual(status, 409, body)
        self.assertEqual(srv.live_mode, "solo")
        self.assertEqual(await self.pair_rejected(1), server.CLOSE_AUTH)

        # Idempotent same-mode POST is allowed and still does not unlock.
        status, body = await self.post_mode({"mode": "solo"})
        self.assertEqual(status, 200, body)
        self.assertEqual(json.loads(body)["mode_locked"], True)
        status, _ = await self.post_mode({"mode": "linked"})
        self.assertEqual(status, 409)


class SoloGateAndLaunchTests(SoloModeBase):
    async def test_solo_only_red_gate_preview_step_never_arm_and_launch_once(self):
        await self.start_session(gate_seconds=0.20, stale_timeout=0.14)
        srv = self.session.server
        key = self.session.dashboard.key
        self.assertEqual((await self.post_mode({"mode": "solo"}))[0], 200)

        # Old blue token is rejected even before red pairs.
        self.assertEqual(await self.pair_rejected(1), server.CLOSE_AUTH)
        ws, ready = await self.pair(0)
        self.assertEqual(ready["player"], 1)
        self.assertEqual(ready["livePhase"], "waiting")
        self.assertEqual(ready["mode"], "solo")
        await ws.send_json({"type": "calibrated", "on": True})

        # Preview + step signals alone (no aim) never make the red slot fresh
        # or ready, even over several gate windows.
        for i in range(6):
            await ws.send_json({"type": "preview", "x": 0.2 + i * 0.05, "y": 0.3})
            await ws.send_json({"type": "step", "step": i % 5})
            await asyncio.sleep(0.04)
        snap = await self.fetch_json("/api/status?key=%s" % key)
        self.assertEqual(snap["mode"], "solo")
        self.assertEqual(len(snap["slots"]), 1)
        self.assertFalse(snap["slots"][0]["fresh"])
        self.assertFalse(snap["slots"][0]["ready"])
        self.assertFalse(snap["both_ready"])
        self.assertEqual(snap["slots"][0]["step"], 0)  # last i=5 -> 5 % 5
        self.assertIsNotNone(snap["slots"][0]["preview"])
        self.assertEqual(self.launch_count(self.solo_launches), 0)
        self.assertEqual(self.launch_count(self.linked_launches), 0)
        self.assertFalse(os.path.exists(self.bridge_path("red")))
        self.assertFalse(os.path.exists(self.bridge_path("blue")))

        # Pre-start fire/coin are dropped, never queued or written.
        await ws.send_json({"type": "fire", "x": 0.2, "y": 0.2})
        await ws.send_json({"type": "coin"})
        await asyncio.sleep(0.08)
        self.assertFalse(os.path.exists(self.bridge_path("red")))

        # Only red fresh aim arms the single 0.20 s gate and launches Solo once.
        t0 = time.monotonic()
        self.keep_aim(ws, 0.25, 0.75)
        if not await support.wait_until(
                lambda: os.path.exists(self.solo_launches), timeout=2.5):
            raise AssertionError("solo mock launcher was not started")
        elapsed = time.monotonic() - t0
        self.assertGreaterEqual(elapsed, 0.16)
        await asyncio.sleep(0.18)
        self.assertEqual(self.launch_count(self.solo_launches), 1)
        self.assertEqual(self.launch_count(self.linked_launches), 0)

        # Only red.txt is published at 60 Hz; blue.txt never exists.
        await self.wait_bridge("red", lambda v: v[1] == 2500 and v[2] == 7500)
        await asyncio.sleep(0.06)
        self.assertFalse(os.path.exists(self.bridge_path("blue")))
        red = parse_line(read_line(self.bridge_path("red")))
        self.assertEqual(red[3:], [0, 0, 1, 0])
        first_seq = red[0]
        await asyncio.sleep(0.07)
        self.assertGreater(parse_line(read_line(self.bridge_path("red")))[0], first_seq)

        # Contract: TC2_PHONE_DIR is a private direct child of kit.
        with open(self.env_dirs, "r", encoding="utf-8") as f:
            dirs = [ln.strip() for ln in f if ln.strip()]
        self.assertEqual(len(dirs), 1)
        sdir = dirs[0]
        self.assertEqual(os.path.dirname(sdir), os.path.realpath(self.kit))
        self.assertTrue(os.path.basename(sdir).startswith("phone-session-"))
        self.assertEqual(stat.S_IMODE(os.stat(sdir).st_mode), 0o700)

        # Stop aim -> stale -> neutral red output; no blue file ever appears.
        for task in self.keep:
            task.cancel()
        await asyncio.gather(*self.keep, return_exceptions=True)
        self.keep = []
        await self.wait_bridge("red", lambda v: v[1:] == [5000, 5000, 0, 0, 0, 0],
                               timeout=1.0)
        self.assertFalse(os.path.exists(self.bridge_path("blue")))
        open(self.release, "w").close()
        self.assertTrue(await support.wait_until(
            lambda: self.session.exit_event.is_set(), timeout=3.0))
        await self.session.shutdown(terminate_launcher=False)
        self.assertFalse(os.path.exists(sdir))

    async def test_step_signal_validation_clearing_and_non_launch(self):
        await self.start_session(gate_seconds=0.30, stale_timeout=0.20)
        srv = self.session.server
        key = self.session.dashboard.key
        await self.post_mode({"mode": "solo"})
        ws, _ = await self.pair(0)
        await ws.send_json({"type": "calibrated", "on": True})
        await support.wait_until(
            lambda: srv.live_snapshot()["slots"][0]["calibrated"], timeout=1.0)

        async def snap_step():
            return (await self.fetch_json("/api/status?key=%s" % key))["slots"][0]["step"]

        self.assertIsNone(await snap_step())
        await ws.send_json({"type": "step", "step": 0})
        await support.wait_until(lambda: srv.slots[0].state.step == 0, timeout=1.0)
        self.assertEqual(await snap_step(), 0)
        await ws.send_json({"type": "step", "step": 4})
        await support.wait_until(lambda: srv.slots[0].state.step == 4, timeout=1.0)
        self.assertEqual(await snap_step(), 4)

        # Invalid/extra/non-int steps are ignored and leave the step intact.
        bad = [
            {"type": "step", "step": -1},
            {"type": "step", "step": 5},
            {"type": "step", "step": "1"},
            {"type": "step", "step": True},
            {"type": "step", "step": 1.5},
            {"type": "step"},
            {"type": "step", "step": 2, "extra": 1},
            {"type": "preview", "step": 2},
        ]
        for msg in bad:
            await ws.send_json(msg)
        await asyncio.sleep(0.06)
        self.assertEqual(srv.slots[0].state.step, 4)
        self.assertEqual(await snap_step(), 4)

        # null clears; calibration reset and pause clear; disconnect clears.
        await ws.send_json({"type": "step", "step": None})
        await support.wait_until(lambda: srv.slots[0].state.step is None, timeout=1.0)
        await ws.send_json({"type": "step", "step": 2})
        await support.wait_until(lambda: srv.slots[0].state.step == 2, timeout=1.0)
        await ws.send_json({"type": "calibrated", "on": False})
        await support.wait_until(lambda: srv.slots[0].state.step is None, timeout=1.0)
        await ws.send_json({"type": "step", "step": 1})
        await support.wait_until(lambda: srv.slots[0].state.step == 1, timeout=1.0)
        await ws.send_json({"type": "pause"})
        await support.wait_until(lambda: srv.slots[0].state.step is None, timeout=1.0)

        # Fresh calibrated + aim + preview + step traffic still no launch until
        # the full continuous gate; step/preview never refresh freshness.
        await ws.send_json({"type": "calibrated", "on": True})
        await ws.send_json({"type": "aim", "x": 0.5, "y": 0.5})
        await support.wait_until(
            lambda: srv.live_snapshot()["slots"][0]["fresh"], timeout=1.0)
        await ws.send_json({"type": "step", "step": 3})
        await support.wait_until(lambda: srv.slots[0].state.step == 3, timeout=1.0)
        self.assertFalse(srv.live_snapshot()["launched"],
                         "step must never trigger launch")
        # Step highlight is display-only; no bridge file exists pre-launch.
        self.assertFalse(os.path.exists(self.bridge_path("red")))

        # Disconnect clears step and preview.
        await ws.close()
        await support.wait_until(
            lambda: srv.slots[0].state.controller is None, timeout=1.0)
        self.assertIsNone(srv.slots[0].state.step)
        self.assertIsNone(srv.slots[0].state.preview)

    async def test_linked_default_mock_launch_uses_play_linked_both(self):
        # Default mode Linked and default launcher path <kit>/play-linked.sh.
        await self.start_session(gate_seconds=0.14, stale_timeout=0.2)
        srv = self.session.server
        self.assertEqual(srv.live_mode, "linked")
        ws1, ready1 = await self.pair(0)
        ws2, ready2 = await self.pair(1)
        self.assertEqual((ready1["player"], ready2["player"]), (1, 2))
        self.assertEqual(ready1["mode"], "linked")
        await ws1.send_json({"type": "calibrated", "on": True})
        await ws2.send_json({"type": "calibrated", "on": True})
        self.keep_aim(ws1, 0.25, 0.75)
        self.keep_aim(ws2, 0.75, 0.25)
        if not await support.wait_until(
                lambda: os.path.exists(self.linked_launches), timeout=2.5):
            raise AssertionError("linked mock launcher was not started")
        await asyncio.sleep(0.12)
        self.assertEqual(self.launch_count(self.linked_launches), 1)
        self.assertEqual(self.launch_count(self.solo_launches), 0)
        await self.wait_bridge("red", lambda v: v[1] == 2500 and v[2] == 7500)
        await self.wait_bridge("blue", lambda v: v[1] == 7500 and v[2] == 2500)
        self.assertTrue(os.path.exists(self.bridge_path("blue")))


class StepUnitTests(unittest.TestCase):
    def test_validate_step_message_strict(self):
        self.assertTrue(server.validate_step_message({"type": "step", "step": 0}))
        self.assertTrue(server.validate_step_message({"type": "step", "step": 4}))
        self.assertTrue(server.validate_step_message({"type": "step", "step": None}))
        for bad in (
            {"type": "step", "step": -1},
            {"type": "step", "step": 5},
            {"type": "step", "step": True},
            {"type": "step", "step": 1.0},
            {"type": "step", "step": "1"},
            {"type": "step"},
            {"type": "step", "step": 1, "x": 0},
            {"type": "aim", "x": 0.5, "y": 0.5},
            {"type": "step", "step": float("nan")},
        ):
            self.assertFalse(server.validate_step_message(bad), msg=repr(bad))


if __name__ == "__main__":
    unittest.main()
