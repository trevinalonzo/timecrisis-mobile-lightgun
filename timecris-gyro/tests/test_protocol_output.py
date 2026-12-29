import asyncio
import tempfile
import time
import unittest

from tests import support
from tests.support import server

VIEW = (100.0, 200.0, 400.0, 300.0)


async def recv_type(ws, typ, timeout=1.5):
    end = time.monotonic() + timeout
    while True:
        remaining = end - time.monotonic()
        if remaining <= 0:
            raise AssertionError("timeout waiting for %s" % typ)
        msg = await support.recv_json(ws, timeout=remaining)
        if msg.get("type") == typ:
            return msg


def idx_of(events, name):
    return [i for i, e in enumerate(events) if e[0] == name]


def args_of(events, name):
    return [e[1] for e in events if e[0] == name]


class OutputProtocolTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.mkdtemp(prefix="tc-out-")

    async def _start(self, **kw):
        self.backend = kw.pop("backend", None) or support.FakeBackend()
        self.gate = kw.pop("gate", None) or support.FakeGate(
            ok=True, viewport=VIEW)
        defaults = dict(
            dry_run=False,
            backend=self.backend,
            gate=self.gate,
            announce=False,
            stale_timeout=5.0,
            gate_poll_interval=0.02,
            aim_min_interval=0.005,
            fire_pulse=0.05,
        )
        defaults.update(kw)
        self.srv, self.cfg = await support.start_server(self.tmp, **defaults)
        self.session = await support.make_session()
        self.ws = await support.connect_ws(self.session, self.srv)
        self.ready = await support.pair(self.ws)
        self.assertEqual(self.ready["type"], "ready")

    async def asyncTearDown(self):
        try:
            try:
                await self.ws.close()
            except Exception:
                pass
            await self.session.close()
        finally:
            await self.srv.stop()

    async def test_ready_inactive_when_gate_initially_off_then_active(self):
        await self._start(gate=support.FakeGate(ok=False, viewport=VIEW))
        self.assertEqual(self.ready, {"type": "ready", "active": False, "game": "timecris", "player": 1})
        extra = await support.collect_for(self.ws, 0.08)
        self.assertEqual([m for m in extra if m.get("type") == "status"], [])
        self.gate.set(ok=True)
        msg = await recv_type(self.ws, "status")
        self.assertEqual(msg, {"type": "status", "active": True})
        await self.ws.send_json({"type": "aim", "x": 0.5, "y": 0.5})
        self.assertTrue(await support.wait_until(
            lambda: ("move", (300.0, 350.0)) in
            [(e[0], e[1]) for e in self.backend.snapshot()], timeout=1.0))

    async def test_aim_moves_and_fire_moves_then_pulses_with_up(self):
        await self._start()
        self.assertTrue(self.ready["active"])
        await self.ws.send_json({"type": "aim", "x": 0.5, "y": 0.5})
        self.assertTrue(await support.wait_until(
            lambda: ("move", (300.0, 350.0)) in
            [(e[0], e[1]) for e in self.backend.snapshot()], timeout=1.0))
        await self.ws.send_json({"type": "fire", "x": 0.25, "y": 0.75})
        self.assertTrue(await support.wait_until(
            lambda: self.backend.held["left"] is False and
            len(idx_of(self.backend.snapshot(), "left_down")) == 1 and
            len(idx_of(self.backend.snapshot(), "left_up")) == 1, timeout=1.5))
        ev = self.backend.snapshot()
        downs = idx_of(ev, "left_down")
        ups = idx_of(ev, "left_up")
        self.assertEqual(len(downs), 1)
        self.assertEqual(len(ups), 1)
        di, ui = downs[0], ups[0]
        self.assertLess(ui, len(ev))
        # Immediately preceding event before left_down must be aim at fire coords.
        self.assertEqual(ev[di - 1][0], "move")
        self.assertEqual(ev[di - 1][1], (200.0, 425.0))
        # Pulse covers at least a 60 Hz frame and up is emitted.
        self.assertGreaterEqual(ev[ui][2] - ev[di][2], 0.045)
        self.assertFalse(self.backend.held["left"])
        # Active aiming in play holds the physical pedal DOWN (middle pressed)
        # and the trigger is allowed with the pedal held.
        self.assertTrue(self.backend.held["middle"])
        self.assertEqual(len(idx_of(ev, "middle_down")), 1)
        self.assertEqual(len(idx_of(ev, "middle_up")), 0)
        self.assertLess(idx_of(ev, "middle_down")[0], di)

    async def test_fire_during_active_pulse_dropped_not_queued(self):
        await self._start(fire_pulse=0.12)
        await self.ws.send_json({"type": "aim", "x": 0.5, "y": 0.5})
        await support.wait_until(
            lambda: len(args_of(self.backend.snapshot(), "move")) >= 1)
        await self.ws.send_json({"type": "fire", "x": 0.1, "y": 0.1})
        self.assertTrue(await support.wait_until(
            lambda: len(idx_of(self.backend.snapshot(), "left_down")) == 1))
        await self.ws.send_json({"type": "fire", "x": 0.9, "y": 0.9})
        await asyncio.sleep(0.25)
        ev = self.backend.snapshot()
        self.assertEqual(len(idx_of(ev, "left_down")), 1)
        self.assertEqual(len(idx_of(ev, "left_up")), 1)
        self.assertNotIn((460.0, 470.0), args_of(ev, "move"))
        # Later fire is accepted again.
        await self.ws.send_json({"type": "fire", "x": 0.5, "y": 0.5})
        self.assertTrue(await support.wait_until(
            lambda: len(idx_of(self.backend.snapshot(), "left_down")) == 2))

    async def test_no_pedal_when_idle_or_inactive_then_play_and_cover(self):
        await self._start(gate=support.FakeGate(ok=False, viewport=VIEW))
        # Paired but idle / active=false: no physical pedal or trigger output.
        await asyncio.sleep(0.1)
        self.assertEqual(idx_of(self.backend.snapshot(), "middle_down"), [])
        self.assertEqual(idx_of(self.backend.snapshot(), "left_down"), [])
        # Even an aim while gate is off is ignored (no pedal).
        await self.ws.send_json({"type": "aim", "x": 0.5, "y": 0.5})
        await asyncio.sleep(0.08)
        self.assertEqual(idx_of(self.backend.snapshot(), "middle_down"), [])
        # Active but still no aim -> no pedal yet.
        self.gate.set(ok=True)
        await recv_type(self.ws, "status")
        await asyncio.sleep(0.08)
        self.assertEqual(idx_of(self.backend.snapshot(), "middle_down"), [])
        # Look-down cover before any fresh play: hide on is accepted, aim
        # while covered still does not press the pedal.
        await self.ws.send_json({"type": "hide", "on": True})
        await self.ws.send_json({"type": "aim", "x": 0.5, "y": 1.0})
        await asyncio.sleep(0.08)
        self.assertEqual(idx_of(self.backend.snapshot(), "middle_down"), [])
        # Leaving cover with fresh aim presses the pedal DOWN for play.
        await self.ws.send_json({"type": "hide", "on": False})
        self.assertTrue(await support.wait_until(
            lambda: len(idx_of(self.backend.snapshot(), "middle_down")) == 1))
        self.assertTrue(self.backend.held["middle"])
        # A fire pulse uses the trigger while the pedal remains held.
        await self.ws.send_json({"type": "fire", "x": 0.5, "y": 0.5})
        self.assertTrue(await support.wait_until(
            lambda: len(idx_of(self.backend.snapshot(), "left_down")) == 1 and
            len(idx_of(self.backend.snapshot(), "left_up")) == 1))
        self.assertTrue(self.backend.held["middle"])
        self.assertEqual(len(idx_of(self.backend.snapshot(), "middle_up")), 0)
        # Re-entering cover releases the pedal again and blocks trigger.
        await self.ws.send_json({"type": "hide", "on": True})
        self.assertTrue(await support.wait_until(
            lambda: len(idx_of(self.backend.snapshot(), "middle_up")) == 1))
        self.assertFalse(self.backend.held["middle"])
        await self.ws.send_json({"type": "fire", "x": 0.5, "y": 0.5})
        await asyncio.sleep(0.1)
        self.assertEqual(len(idx_of(self.backend.snapshot(), "left_down")), 1)

    async def test_hide_idempotent_suppresses_fire_and_releases(self):
        await self._start()
        # Aiming in play presses the physical pedal DOWN; trigger is allowed.
        await self.ws.send_json({"type": "aim", "x": 0.5, "y": 0.5})
        self.assertTrue(await support.wait_until(
            lambda: len(idx_of(self.backend.snapshot(), "middle_down")) == 1))
        self.assertTrue(self.backend.held["middle"])
        # Automatic cover (hide on, look down) RELEASES the physical pedal.
        await self.ws.send_json({"type": "hide", "on": True})
        self.assertTrue(await support.wait_until(
            lambda: len(idx_of(self.backend.snapshot(), "middle_up")) == 1))
        self.assertFalse(self.backend.held["middle"])
        await self.ws.send_json({"type": "hide", "on": True})
        await asyncio.sleep(0.05)
        self.assertEqual(len(idx_of(self.backend.snapshot(), "middle_up")), 1)
        self.assertEqual(len(idx_of(self.backend.snapshot(), "middle_down")), 1)
        # Aim heartbeats while in cover must NOT re-press the pedal, and fire
        # is blocked while the pedal is released.
        await self.ws.send_json({"type": "aim", "x": 0.5, "y": 1.0})
        await self.ws.send_json({"type": "fire", "x": 0.5, "y": 0.5})
        await asyncio.sleep(0.12)
        self.assertEqual(len(idx_of(self.backend.snapshot(), "left_down")), 0)
        self.assertEqual(len(idx_of(self.backend.snapshot(), "middle_down")), 1)
        self.assertFalse(self.backend.held["middle"])
        # Hide off back to play presses the pedal DOWN again; idempotent.
        await self.ws.send_json({"type": "hide", "on": False})
        self.assertTrue(await support.wait_until(
            lambda: len(idx_of(self.backend.snapshot(), "middle_down")) == 2))
        await self.ws.send_json({"type": "hide", "on": False})
        await asyncio.sleep(0.05)
        self.assertEqual(len(idx_of(self.backend.snapshot(), "middle_down")), 2)
        self.assertTrue(self.backend.held["middle"])
        # Fire works again with the pedal down.
        await self.ws.send_json({"type": "fire", "x": 0.5, "y": 0.5})
        self.assertTrue(await support.wait_until(
            lambda: len(idx_of(self.backend.snapshot(), "left_down")) == 1))

    async def test_hide_on_mid_pulse_releases_left_before_middle(self):
        await self._start(fire_pulse=0.25)
        await self.ws.send_json({"type": "aim", "x": 0.5, "y": 0.5})
        self.assertTrue(await support.wait_until(
            lambda: len(idx_of(self.backend.snapshot(), "middle_down")) == 1))
        await self.ws.send_json({"type": "fire", "x": 0.5, "y": 0.5})
        self.assertTrue(await support.wait_until(
            lambda: len(idx_of(self.backend.snapshot(), "left_down")) == 1))
        # Looking down into cover mid-pulse releases trigger FIRST, then pedal.
        await self.ws.send_json({"type": "hide", "on": True})
        self.assertTrue(await support.wait_until(
            lambda: len(idx_of(self.backend.snapshot(), "middle_up")) == 1,
            timeout=1.0))
        ev = self.backend.snapshot()
        ld = idx_of(ev, "left_down")[0]
        lu = idx_of(ev, "left_up")[0]
        mu = idx_of(ev, "middle_up")[0]
        self.assertLess(ld, lu)
        self.assertLess(lu, mu)
        self.assertFalse(self.backend.held["left"])
        self.assertFalse(self.backend.held["middle"])

    async def test_pause_releases_clears_pending_and_aim_resumes(self):
        await self._start()
        await self.ws.send_json({"type": "aim", "x": 0.5, "y": 0.5})
        self.assertTrue(await support.wait_until(
            lambda: len(idx_of(self.backend.snapshot(), "middle_down")) == 1))
        await self.ws.send_json({"type": "pause"})
        msg = await recv_type(self.ws, "status")
        self.assertEqual(msg["active"], False)
        self.assertTrue(await support.wait_until(
            lambda: len(idx_of(self.backend.snapshot(), "middle_up")) == 1))
        self.assertFalse(self.backend.held["middle"])
        # Fire/hide ignored while paused; no queued replay or pedal press.
        await self.ws.send_json({"type": "fire", "x": 0.5, "y": 0.5})
        await self.ws.send_json({"type": "hide", "on": True})
        await asyncio.sleep(0.12)
        self.assertEqual(len(idx_of(self.backend.snapshot(), "left_down")), 0)
        self.assertEqual(len(idx_of(self.backend.snapshot(), "middle_down")), 1)
        self.assertFalse(self.backend.held["middle"])
        # Fresh aim unpauses, restores active and presses the pedal DOWN.
        await self.ws.send_json({"type": "aim", "x": 0.5, "y": 0.5})
        msg = await recv_type(self.ws, "status")
        self.assertEqual(msg["active"], True)
        self.assertTrue(await support.wait_until(
            lambda: len(idx_of(self.backend.snapshot(), "middle_down")) == 2))
        await self.ws.send_json({"type": "fire", "x": 0.5, "y": 0.5})
        self.assertTrue(await support.wait_until(
            lambda: len(idx_of(self.backend.snapshot(), "left_down")) == 1))

    async def test_stale_releases_status_and_fresh_aim_resumes(self):
        await self._start(stale_timeout=0.12)
        await self.ws.send_json({"type": "aim", "x": 0.5, "y": 0.5})
        self.assertTrue(await support.wait_until(
            lambda: len(idx_of(self.backend.snapshot(), "middle_down")) == 1))
        # Stop aiming -> stale releases the held pedal and deactivates.
        msg = await recv_type(self.ws, "status", timeout=1.5)
        self.assertEqual(msg["active"], False)
        self.assertTrue(await support.wait_until(
            lambda: len(idx_of(self.backend.snapshot(), "middle_up")) == 1))
        self.assertFalse(self.backend.held["middle"])
        # Fire/hide ignored while stale.
        await self.ws.send_json({"type": "fire", "x": 0.5, "y": 0.5})
        await self.ws.send_json({"type": "hide", "on": True})
        await asyncio.sleep(0.1)
        self.assertEqual(len(idx_of(self.backend.snapshot(), "left_down")), 0)
        self.assertFalse(self.backend.held["middle"])
        # Fresh aim resumes and presses the pedal DOWN again.
        await self.ws.send_json({"type": "aim", "x": 0.4, "y": 0.4})
        msg = await recv_type(self.ws, "status")
        self.assertEqual(msg["active"], True)
        self.assertTrue(await support.wait_until(
            lambda: len(idx_of(self.backend.snapshot(), "middle_down")) == 2))
        await self.ws.send_json({"type": "fire", "x": 0.4, "y": 0.4})
        self.assertTrue(await support.wait_until(
            lambda: len(idx_of(self.backend.snapshot(), "left_down")) == 1))

    async def test_gate_loss_releases_and_restores_without_replay(self):
        await self._start(gate_poll_interval=0.02, stale_timeout=5.0)
        await self.ws.send_json({"type": "aim", "x": 0.5, "y": 0.5})
        self.assertTrue(await support.wait_until(
            lambda: len(idx_of(self.backend.snapshot(), "middle_down")) == 1))
        self.gate.set(ok=False, reason="focus lost")
        msg = await recv_type(self.ws, "status")
        self.assertEqual(msg["active"], False)
        self.assertTrue(await support.wait_until(
            lambda: len(idx_of(self.backend.snapshot(), "middle_up")) == 1))
        self.assertFalse(self.backend.held["middle"])
        n_events = len(self.backend.snapshot())
        # Inputs ignored while gate is down.
        await self.ws.send_json({"type": "aim", "x": 0.1, "y": 0.1})
        await self.ws.send_json({"type": "fire", "x": 0.1, "y": 0.1})
        await self.ws.send_json({"type": "hide", "on": False})
        await asyncio.sleep(0.1)
        self.assertEqual(len(self.backend.snapshot()), n_events)
        self.assertFalse(self.backend.held["middle"])
        # Gate returns -> active again, but nothing queued is replayed (no
        # pedal press until fresh aim).
        self.gate.set(ok=True)
        msg = await recv_type(self.ws, "status")
        self.assertEqual(msg["active"], True)
        await asyncio.sleep(0.12)
        self.assertEqual(len(self.backend.snapshot()), n_events)
        self.assertFalse(self.backend.held["middle"])
        # Fresh aim/fire works again; aim presses pedal then fire works.
        await self.ws.send_json({"type": "aim", "x": 0.5, "y": 0.5})
        self.assertTrue(await support.wait_until(
            lambda: len(self.backend.snapshot()) > n_events))
        self.assertTrue(await support.wait_until(
            lambda: len(idx_of(self.backend.snapshot(), "middle_down")) == 2))
        await self.ws.send_json({"type": "fire", "x": 0.5, "y": 0.5})
        self.assertTrue(await support.wait_until(
            lambda: len(idx_of(self.backend.snapshot(), "left_down")) == 1))

    async def test_worker_immediate_gate_check_blocks_dispatch(self):
        await self._start(gate_poll_interval=5.0)  # poll won't run before action
        await self.ws.send_json({"type": "aim", "x": 0.5, "y": 0.5})
        await support.wait_until(
            lambda: len(args_of(self.backend.snapshot(), "move")) >= 1)
        # Gate drops after the last poll; fire is sent immediately.
        self.gate.set(ok=False, reason="focus lost")
        await self.ws.send_json({"type": "fire", "x": 0.5, "y": 0.5})
        self.assertTrue(await support.wait_until(
            lambda: self.backend.held["left"] is False and
            len(idx_of(self.backend.snapshot(), "left_down")) == 0, timeout=0.5))
        msg = await recv_type(self.ws, "status", timeout=1.0)
        self.assertEqual(msg["active"], False)
        self.assertEqual(len(idx_of(self.backend.snapshot(), "left_down")), 0)

    async def test_pause_and_stale_release_active_left_pulse(self):
        await self._start(fire_pulse=0.45, stale_timeout=0.14)
        await self.ws.send_json({"type": "aim", "x": 0.5, "y": 0.5})
        await support.wait_until(
            lambda: len(args_of(self.backend.snapshot(), "move")) >= 1)
        await self.ws.send_json({"type": "fire", "x": 0.5, "y": 0.5})
        self.assertTrue(await support.wait_until(
            lambda: len(idx_of(self.backend.snapshot(), "left_down")) == 1))
        # Stale aim while the pulse is held -> left up + inactive.
        msg = await recv_type(self.ws, "status", timeout=1.5)
        self.assertEqual(msg["active"], False)
        self.assertTrue(await support.wait_until(
            lambda: len(idx_of(self.backend.snapshot(), "left_up")) == 1,
            timeout=1.0))
        self.assertFalse(self.backend.held["left"])
        # Fresh aim resumes; pause during a new pulse releases it.
        await self.ws.send_json({"type": "aim", "x": 0.5, "y": 0.5})
        self.assertEqual((await recv_type(self.ws, "status"))["active"], True)
        await self.ws.send_json({"type": "fire", "x": 0.5, "y": 0.5})
        self.assertTrue(await support.wait_until(
            lambda: len(idx_of(self.backend.snapshot(), "left_down")) == 2))
        await self.ws.send_json({"type": "pause"})
        self.assertEqual((await recv_type(self.ws, "status"))["active"], False)
        self.assertTrue(await support.wait_until(
            lambda: len(idx_of(self.backend.snapshot(), "left_up")) == 2,
            timeout=1.0))
        self.assertFalse(self.backend.held["left"])

    async def test_disconnect_releases_and_new_controller_no_replay(self):
        await self._start()
        await self.ws.send_json({"type": "aim", "x": 0.5, "y": 0.5})
        self.assertTrue(await support.wait_until(
            lambda: len(idx_of(self.backend.snapshot(), "middle_down")) == 1))
        self.assertTrue(self.backend.held["middle"])
        await self.ws.close()
        self.assertTrue(await support.wait_until(
            lambda: len(idx_of(self.backend.snapshot(), "middle_up")) == 1))
        self.assertFalse(self.backend.held["middle"])
        n_events = len(self.backend.snapshot())
        ws2 = await support.connect_ws(self.session, self.srv)
        try:
            ready = await support.pair(ws2)
            self.assertEqual(ready["type"], "ready")
            self.assertTrue(ready["active"])
            await asyncio.sleep(0.1)
            # No delayed pedal/fire replay after reconnect.
            self.assertEqual(len(self.backend.snapshot()), n_events)
            self.assertFalse(self.backend.held["middle"])
            await ws2.send_json({"type": "aim", "x": 0.5, "y": 0.5})
            self.assertTrue(await support.wait_until(
                lambda: len(self.backend.snapshot()) > n_events))
            self.assertTrue(await support.wait_until(
                lambda: len(idx_of(self.backend.snapshot(), "middle_down")) == 2))
        finally:
            await ws2.close()

    async def test_shutdown_releases_pedal_and_active_pulse(self):
        await self._start(fire_pulse=0.4)
        await self.ws.send_json({"type": "aim", "x": 0.5, "y": 0.5})
        self.assertTrue(await support.wait_until(
            lambda: len(idx_of(self.backend.snapshot(), "middle_down")) == 1))
        await self.ws.send_json({"type": "fire", "x": 0.5, "y": 0.5})
        self.assertTrue(await support.wait_until(
            lambda: len(idx_of(self.backend.snapshot(), "left_down")) == 1))
        # Shut down while the trigger pulse and pedal are both still held.
        await self.srv.stop()
        self.assertFalse(self.backend.held["left"])
        self.assertFalse(self.backend.held["middle"])
        ev = self.backend.snapshot()
        self.assertEqual(len(idx_of(ev, "left_down")), 1)
        self.assertEqual(len(idx_of(ev, "left_up")), 1)
        self.assertEqual(len(idx_of(ev, "middle_down")), 1)
        self.assertEqual(len(idx_of(ev, "middle_up")), 1)
        # Trigger must be released before the pedal on shutdown.
        self.assertLess(idx_of(ev, "left_up")[0], idx_of(ev, "middle_up")[0])
        # Stop again is idempotent.
        await self.srv.stop()

    async def test_aim_burst_coalesces_latest_no_queue(self):
        await self._start(aim_min_interval=0.05)
        n0 = len(args_of(self.backend.snapshot(), "move"))
        last_x = None
        for i in range(1, 81):
            last_x = i / 100.0
            await self.ws.send_json({"type": "aim", "x": last_x, "y": 0.5})
        # Last aim maps to 100 + 0.8*400 = 420, 200 + 0.5*300 = 350.
        self.assertTrue(await support.wait_until(
            lambda: args_of(self.backend.snapshot(), "move") and
            args_of(self.backend.snapshot(), "move")[-1] == (420.0, 350.0),
            timeout=1.5))
        await asyncio.sleep(0.12)
        moves = args_of(self.backend.snapshot(), "move")[n0:]
        self.assertEqual(moves[-1], (420.0, 350.0))
        self.assertLess(len(moves), 20, "aim backlog was queued")
        # Coordinate order is monotonic (no old queued frames after latest).
        xs = [m[0] for m in moves]
        self.assertEqual(xs, sorted(xs))

    async def test_status_only_on_change(self):
        await self._start(gate_poll_interval=0.02, stale_timeout=5.0)
        self.assertEqual(self.ready, {"type": "ready", "active": True, "game": "timecris", "player": 1})
        self.gate.set(ok=False, reason="focus lost")
        msg = await recv_type(self.ws, "status")
        self.assertEqual(msg, {"type": "status", "active": False})
        extra = await support.collect_for(self.ws, 0.12)
        self.assertEqual([m for m in extra if m.get("type") == "status"], [])
        self.gate.set(ok=True)
        msg = await recv_type(self.ws, "status")
        self.assertEqual(msg, {"type": "status", "active": True})
        extra = await support.collect_for(self.ws, 0.12)
        self.assertEqual([m for m in extra if m.get("type") == "status"], [])

    async def test_heartbeat_timeout_closes_and_releases(self):
        # Dry-run server with short heartbeat; client does not answer pings.
        self.backend = server.DryRunBackend(out=None)
        self.tmp2 = tempfile.mkdtemp(prefix="tc-hb-")
        import io
        out = io.StringIO()
        self.srv, self.cfg = await support.start_server(
            self.tmp2, dry_run=True, announce=False, out=out,
            heartbeat_interval=0.03, heartbeat_timeout=0.12,
            stale_timeout=5.0)
        self.session = await support.make_session()
        url = support.ws_url(self.srv.port)
        ws = await self.session.ws_connect(
            url, headers={"Origin": support.origin(self.srv.port)},
            autoping=False)
        self.ws = ws
        ready = await support.pair(ws)
        self.assertTrue(ready["active"])
        await ws.send_json({"type": "aim", "x": 0.5, "y": 0.5})
        self.assertTrue(await support.wait_until(
            lambda: "pedal down" in out.getvalue(), timeout=1.0))
        # Client ignores pings (autoping=False and not replying) -> close.
        code = await support.expect_close(ws, timeout=2.0)
        self.assertEqual(code, 4000)
        self.assertTrue(await support.wait_until(
            lambda: "pedal up" in out.getvalue(), timeout=1.0))
        await ws.close()


if __name__ == "__main__":
    unittest.main()
