import asyncio
import contextlib
import io
import tempfile
import time
import unittest
from unittest import mock

from tests import support
from tests.support import server, TEST_TOKEN

P1_TOKEN = TEST_TOKEN + "_P1"
P2_TOKEN = TEST_TOKEN + "_P2"
TC2_READY_1 = {"type": "ready", "active": True, "game": "timecrs2",
               "player": 1}
TC2_READY_2 = {"type": "ready", "active": True, "game": "timecrs2",
               "player": 2}
TC1_READY = {"type": "ready", "active": True, "game": "timecris",
             "player": 1}


def lines_with(out, text):
    return [ln for ln in out.getvalue().splitlines() if text in ln]


def event_lines(out):
    return [ln for ln in out.getvalue().splitlines() if ln.startswith("[")]


async def pair_with(session, srv, token, autoping=True):
    if autoping:
        ws = await support.connect_ws(session, srv)
    else:
        ws = await session.ws_connect(
            support.ws_url(srv.port),
            headers={"Origin": support.origin(srv.port)}, autoping=False)
    await ws.send_json({"type": "pair", "token": token})
    ready = await support.recv_json(ws)
    return ws, ready


class GameProfileCliTests(unittest.TestCase):
    def test_game_option_default_and_tc2(self):
        parser = server.build_arg_parser()
        cfg = server.config_from_args(parser.parse_args([]),
                                      detect=lambda: "10.0.0.1")
        self.assertEqual(cfg.game, "timecris")
        cfg = server.config_from_args(
            parser.parse_args(["--game", "timecrs2", "--dry-run"]),
            detect=lambda: "10.0.0.1")
        self.assertEqual(cfg.game, "timecrs2")

    def test_invalid_game_rejected(self):
        parser = server.build_arg_parser()
        args = parser.parse_args(["--game", "timecrs3"])
        with self.assertRaises(server.ConfigError):
            server.config_from_args(args, detect=lambda: "10.0.0.1")
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            self.assertEqual(server.main(["--game", "timecrs3"]), 2)
        self.assertNotIn(TEST_TOKEN, err.getvalue())

    def test_dry_run_events_are_labeled_p1_for_tc1(self):
        # Labeling is via backend; verified quickly in-process below too.
        out = io.StringIO()
        b = server.DryRunBackend(out=out, player=1)
        b.move(1.0, 2.0)
        b.left_down()
        b.middle_down()
        self.assertIn("] P1 aim", out.getvalue())
        self.assertIn("] P1 fire", out.getvalue())
        self.assertIn("] P1 pedal down", out.getvalue())


class TimeCrisis2ProfileTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.mkdtemp(prefix="tc-tc2-")

    async def _start(self, **kw):
        defaults = dict(
            game="timecrs2", dry_run=False, announce=False,
            slot_tokens=[P1_TOKEN, P2_TOKEN],
            stale_timeout=5.0, fire_pulse=0.05, aim_min_interval=0.005,
            gate_poll_interval=0.02, heartbeat_interval=5.0,
            heartbeat_timeout=20.0,
        )
        defaults.update(kw)
        self.srv, self.cfg = await support.start_server(self.tmp, **defaults)
        self.session = await support.make_session()

    async def asyncTearDown(self):
        session = getattr(self, "session", None)
        try:
            if session is not None:
                await session.close()
        finally:
            srv = getattr(self, "srv", None)
            if srv is not None:
                await srv.stop()

    async def test_startup_two_labeled_qr_links_and_test_notice(self):
        out = io.StringIO()
        srv, cfg = await support.start_server(
            self.tmp, game="timecrs2", dry_run=False, announce=True,
            out=out, token=None, slot_tokens=None, stale_timeout=5.0)
        try:
            self.assertEqual(len(srv.tokens), 2)
            t1, t2 = srv.tokens
            self.assertNotEqual(t1, t2)
            text = out.getvalue()
            self.assertIn("Game: timecrs2 (Time Crisis II; 2 players)", text)
            self.assertIn("TC2 test-only", text)
            self.assertIn("no OS mouse input will be posted", text)
            self.assertIn("P1 Phone URL: https://127.0.0.1:%d/#%s" % (
                srv.port, t1), text)
            self.assertIn("P2 Phone URL: https://127.0.0.1:%d/#%s" % (
                srv.port, t2), text)
            self.assertIn("P1 QR", text)
            self.assertIn("P2 QR", text)
            self.assertGreaterEqual(text.count("\u2588"), 40)
            self.assertEqual(text.count(t1), 1)
            self.assertEqual(text.count(t2), 1)
            self.assertFalse([ln for ln in text.splitlines()
                              if ln.startswith("Phone URL:")])
            self.assertNotIn("Dry-run:", text)
        finally:
            await srv.stop()

    async def test_pair_slot_selection_and_busy_per_slot(self):
        with mock.patch.object(server.RealBackend, "__init__",
                               side_effect=AssertionError("real backend in TC2")):
            await self._start()
        try:
            ws1 = await support.connect_ws(self.session, self.srv)
            await ws1.send_json({"type": "pair", "token": P1_TOKEN})
            self.assertEqual(await support.recv_json(ws1), TC2_READY_1)
            ws2 = await support.connect_ws(self.session, self.srv)
            await ws2.send_json({"type": "pair", "token": P2_TOKEN})
            self.assertEqual(await support.recv_json(ws2), TC2_READY_2)

            # Duplicate per slot -> 4002; wrong token -> 4001.
            for token, code in ((P1_TOKEN, 4002), (P2_TOKEN, 4002),
                                ("wrong", 4001), (TEST_TOKEN, 4001)):
                dup = await support.connect_ws(self.session, self.srv)
                await dup.send_json({"type": "pair", "token": token})
                self.assertEqual(await support.expect_close(dup), code)
                await dup.close()

            # Freeing P1 lets P1 pair again; P2 stays connected/usable.
            await ws1.close()
            await asyncio.sleep(0.05)
            ws1b = await support.connect_ws(self.session, self.srv)
            await ws1b.send_json({"type": "pair", "token": P1_TOKEN})
            self.assertEqual(await support.recv_json(ws1b), TC2_READY_1)
            await ws2.send_json({"type": "aim", "x": 0.9, "y": 0.9})
            self.assertTrue(await support.wait_until(
                lambda: lines_with(self.cfg.out, "P2 aim"), timeout=1.0))
            await ws1b.close()
            await ws2.close()
        finally:
            await self.srv.stop()

    async def test_slot_state_isolation_fire_hide_disconnect(self):
        out = io.StringIO()
        await self._start(out=out, announce=False, stale_timeout=0.5)
        try:
            ws1, r1 = await pair_with(self.session, self.srv, P1_TOKEN)
            ws2, r2 = await pair_with(self.session, self.srv, P2_TOKEN)
            self.assertEqual(r1, TC2_READY_1)
            self.assertEqual(r2, TC2_READY_2)

            await ws1.send_json({"type": "aim", "x": 0.1, "y": 0.1})
            await ws2.send_json({"type": "aim", "x": 0.9, "y": 0.9})
            self.assertTrue(await support.wait_until(
                lambda: lines_with(out, "P1 aim x=0.1 y=0.1") and
                lines_with(out, "P2 aim x=0.9 y=0.9"), timeout=1.0))
            # Aiming in play presses each slot's own physical pedal DOWN.
            self.assertTrue(await support.wait_until(
                lambda: lines_with(out, "P1 pedal down") and
                lines_with(out, "P2 pedal down"), timeout=1.0))

            # P1 automatic cover (hide on) RELEASES P1's pedal; P2 can fire.
            await ws1.send_json({"type": "hide", "on": True})
            self.assertTrue(await support.wait_until(
                lambda: lines_with(out, "P1 pedal up"), timeout=1.0))
            await ws2.send_json({"type": "fire", "x": 0.5, "y": 0.5})
            self.assertTrue(await support.wait_until(
                lambda: lines_with(out, "P2 fire") and
                lines_with(out, "P2 release left"), timeout=1.0))
            # P1 fire is blocked while in cover / pedal released.
            await ws1.send_json({"type": "fire", "x": 0.5, "y": 0.5})
            await asyncio.sleep(0.1)
            self.assertEqual(lines_with(out, "P1 fire"), [])

            # P2 cover is independent; P1 exiting cover presses only P1 down.
            count_p2_down = len(lines_with(out, "P2 pedal down"))
            await ws2.send_json({"type": "hide", "on": True})
            self.assertTrue(await support.wait_until(
                lambda: len(lines_with(out, "P2 pedal up")) == 1, timeout=1.0))
            await ws1.send_json({"type": "hide", "on": False})
            self.assertTrue(await support.wait_until(
                lambda: len(lines_with(out, "P1 pedal down")) == 2, timeout=1.0))
            self.assertEqual(len(lines_with(out, "P2 pedal down")),
                             count_p2_down)
            # P2's cover still blocks P2 fire while P1 can fire again.
            await ws2.send_json({"type": "fire", "x": 0.5, "y": 0.5})
            await asyncio.sleep(0.08)
            self.assertEqual(len(lines_with(out, "P2 fire")), 1)
            await ws1.send_json({"type": "fire", "x": 0.4, "y": 0.4})
            self.assertTrue(await support.wait_until(
                lambda: len(lines_with(out, "P1 fire")) == 1, timeout=1.0))

            # P1 disconnect releases only P1's held pedal; P2 stays covered.
            await ws1.close()
            self.assertTrue(await support.wait_until(
                lambda: len(lines_with(out, "P1 pedal up")) == 2, timeout=1.0))
            self.assertEqual(len(lines_with(out, "P2 pedal up")), 1)
            self.assertFalse(ws2.closed)
            await ws2.send_json({"type": "hide", "on": False})
            self.assertTrue(await support.wait_until(
                lambda: len(lines_with(out, "P2 pedal down")) == count_p2_down + 1,
                timeout=1.0))
            await ws2.send_json({"type": "fire", "x": 0.4, "y": 0.4})
            self.assertTrue(await support.wait_until(
                lambda: len(lines_with(out, "P2 fire")) == 2, timeout=1.0))
            await ws2.close()
        finally:
            await self.srv.stop()

    async def test_stale_aim_releases_only_the_stale_slot(self):
        out = io.StringIO()
        await self._start(out=out, stale_timeout=0.15)
        try:
            ws1, _ = await pair_with(self.session, self.srv, P1_TOKEN)
            ws2, _ = await pair_with(self.session, self.srv, P2_TOKEN)
            await ws1.send_json({"type": "aim", "x": 0.3, "y": 0.3})
            await ws2.send_json({"type": "aim", "x": 0.7, "y": 0.7})
            self.assertTrue(await support.wait_until(
                lambda: lines_with(out, "P1 pedal down") and
                lines_with(out, "P2 pedal down"), timeout=1.0))
            # P2 goes into cover (pedal up); P1 stays playing (pedal down).
            await ws2.send_json({"type": "hide", "on": True})
            self.assertTrue(await support.wait_until(
                lambda: lines_with(out, "P2 pedal up"), timeout=1.0))
            count_p1_up = len(lines_with(out, "P1 pedal up"))
            # Keep P2 covered while P1 goes silent past stale timeout.
            for _ in range(8):
                await ws2.send_json({"type": "aim", "x": 0.7, "y": 0.7})
                await asyncio.sleep(0.04)
            # P1 stale releases only P1's pedal; P2 stays covered/blocked.
            self.assertTrue(await support.wait_until(
                lambda: len(lines_with(out, "P1 pedal up")) == count_p1_up + 1,
                timeout=1.0))
            self.assertEqual(len(lines_with(out, "P2 pedal up")), 1)
            await ws2.send_json({"type": "fire", "x": 0.5, "y": 0.5})
            await asyncio.sleep(0.08)
            self.assertEqual(lines_with(out, "P2 fire"), [])
            await ws2.send_json({"type": "hide", "on": False})
            self.assertTrue(await support.wait_until(
                lambda: len(lines_with(out, "P2 pedal down")) == 2, timeout=1.0))
            await ws2.send_json({"type": "fire", "x": 0.5, "y": 0.5})
            self.assertTrue(await support.wait_until(
                lambda: lines_with(out, "P2 fire"), timeout=1.0))
            await ws1.close()
            await ws2.close()
        finally:
            await self.srv.stop()

    async def test_per_socket_heartbeat_timeout_independent(self):
        out = io.StringIO()
        await self._start(
            out=out, dry_run=True, heartbeat_interval=0.03,
            heartbeat_timeout=0.12, stale_timeout=5.0)
        try:
            ws1, r1 = await pair_with(self.session, self.srv, P1_TOKEN,
                                      autoping=False)
            ws2, r2 = await pair_with(self.session, self.srv, P2_TOKEN,
                                      autoping=False)
            self.assertEqual(r1, TC2_READY_1)
            self.assertEqual(r2, TC2_READY_2)
            self.assertTrue(self.srv.slots[0].state is not
                            self.srv.slots[1].state)

            async def keep_p2_alive():
                for _ in range(8):
                    await ws2.send_json({"type": "aim", "x": 0.6, "y": 0.6})
                    await asyncio.sleep(0.04)

            keeper = asyncio.create_task(keep_p2_alive())
            code = await support.expect_close(ws1, timeout=2.0)
            self.assertEqual(code, 4000)
            await keeper
            self.assertFalse(ws2.closed)
            await ws2.send_json({"type": "fire", "x": 0.5, "y": 0.5})
            self.assertTrue(await support.wait_until(
                lambda: lines_with(out, "P2 fire"), timeout=1.0))
            await ws1.close()
            await ws2.close()
        finally:
            await self.srv.stop()

    async def test_tc2_never_instantiates_real_backend(self):
        out = io.StringIO()
        with mock.patch.object(server.RealBackend, "__init__",
                               side_effect=AssertionError("OS backend in TC2")), \
             mock.patch.object(server, "post_move",
                               side_effect=AssertionError("OS move in TC2")):
            await self._start(out=out, dry_run=False, announce=False)
            self.assertTrue(self.srv.test_only)
            self.assertIsNone(self.srv.gate)
            ws, ready = await pair_with(self.session, self.srv, P1_TOKEN)
            self.assertEqual(ready, TC2_READY_1)
            await ws.send_json({"type": "aim", "x": 0.5, "y": 0.5})
            self.assertTrue(await support.wait_until(
                lambda: lines_with(out, "P1 pedal down"), timeout=1.0))
            await ws.send_json({"type": "hide", "on": True})
            await ws.send_json({"type": "fire", "x": 0.5, "y": 0.5})
            self.assertTrue(await support.wait_until(
                lambda: lines_with(out, "P1 pedal up"), timeout=1.0))
            await asyncio.sleep(0.08)
            self.assertEqual(lines_with(out, "P1 fire"), [])
            await ws.send_json({"type": "hide", "on": False})
            await ws.send_json({"type": "fire", "x": 0.5, "y": 0.5})
            self.assertTrue(await support.wait_until(
                lambda: lines_with(out, "P1 fire"), timeout=1.0))
            await ws.close()

        # RealBackend instances are rejected for TC2 even if injected.
        rb = object.__new__(server.RealBackend)
        for kw in ({"backend": rb}, {"slot_backends": [rb, None]}):
            with self.assertRaises(server.ConfigError):
                await support.start_server(
                    tempfile.mkdtemp(dir=self.tmp), game="timecrs2",
                    dry_run=False, announce=False, **kw)

    async def test_tc1_ready_and_events_keep_default_behavior(self):
        out = io.StringIO()
        srv, cfg = await support.start_server(
            self.tmp, game="timecris", dry_run=True, announce=False, out=out,
            stale_timeout=5.0)
        session = await support.make_session()
        try:
            ws = await support.connect_ws(session, srv)
            await ws.send_json({"type": "pair", "token": TEST_TOKEN})
            self.assertEqual(await support.recv_json(ws), TC1_READY)
            await ws.send_json({"type": "aim", "x": 0.5, "y": 0.5})
            self.assertTrue(await support.wait_until(
                lambda: lines_with(out, "] P1 aim"), timeout=1.0))
            await ws.close()
        finally:
            await session.close()
            await srv.stop()


if __name__ == "__main__":
    unittest.main()
