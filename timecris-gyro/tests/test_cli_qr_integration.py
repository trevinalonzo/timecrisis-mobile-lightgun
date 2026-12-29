import asyncio
import contextlib
import io
import logging
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

import aiohttp

from tests import support
from tests.support import server, TEST_TOKEN


def event_lines(out):
    return [ln for ln in out.getvalue().splitlines() if ln.startswith("[")]


def count_events(out, word):
    return sum(1 for ln in event_lines(out) if word in ln)


class CliTests(unittest.TestCase):
    def test_parser_defaults(self):
        args = server.build_arg_parser().parse_args([])
        cfg = server.config_from_args(args, detect=lambda: "10.0.0.5")
        self.assertEqual(cfg.port, 8443)
        self.assertEqual(cfg.bind_host, "10.0.0.5")
        self.assertEqual(cfg.advertised_host, "10.0.0.5")
        self.assertFalse(cfg.dry_run)
        self.assertIsNone(cfg.rect)
        self.assertIsNone(cfg.cert_path)
        self.assertIsNone(cfg.key_path)
        self.assertEqual(cfg.static_dir, server.DEFAULT_STATIC_DIR)
        self.assertEqual(cfg.cert_dir, os.path.join(server.HERE, "certs", "phone"))

    def test_parser_flags(self):
        args = server.build_arg_parser().parse_args([
            "--host", "127.0.0.1", "--port", "0", "--dry-run",
            "--rect", "100,200,640,480",
        ])
        cfg = server.config_from_args(args, detect=lambda: "10.0.0.5")
        self.assertEqual(cfg.port, 0)
        self.assertEqual(cfg.bind_host, "127.0.0.1")
        self.assertEqual(cfg.advertised_host, "127.0.0.1")
        self.assertTrue(cfg.dry_run)
        self.assertEqual(cfg.rect, (100.0, 200.0, 640.0, 480.0))

    def test_invalid_args_rejected(self):
        parser = server.build_arg_parser()
        bad_sets = [
            ["--cert", "certs/cert.pem"],
            ["--key", "certs/key.pem"],
            ["--port", "-1"],
            ["--port", "65536"],
            ["--rect", "1,2,3"],
            ["--rect", "0,0,0,10"],
            ["--host", ""],
            ["--host", "   "],
        ]
        for argv in bad_sets:
            args = parser.parse_args(argv)
            with self.assertRaises(server.ConfigError, msg=str(argv)):
                server.config_from_args(args, detect=lambda: "10.0.0.1")

    def test_main_returns_nonzero_for_bad_args_without_starting(self):
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            self.assertEqual(server.main(["--cert", "certs/cert.pem"]), 2)
            self.assertEqual(server.main(["--rect", "bad"]), 2)
            self.assertEqual(server.main(["--port", "99999"]), 2)
        self.assertNotIn(TEST_TOKEN, err.getvalue())

    def test_tokens_random_and_unique(self):
        t1 = server.generate_token()
        t2 = server.generate_token()
        self.assertNotEqual(t1, t2)
        self.assertGreaterEqual(len(t1), 43)
        self.assertGreaterEqual(len(t2), 43)

    def test_qr_payload_and_render(self):
        import segno
        url = server.build_url("192.168.1.50", 8443, TEST_TOKEN)
        self.assertTrue(url.startswith("https://192.168.1.50:8443/#"))
        self.assertTrue(url.endswith("#" + TEST_TOKEN))
        rendered = server.render_qr(url)
        self.assertGreater(len(rendered), 100)
        self.assertIn("\u2588", rendered)
        # Payload matches exactly: same segno call -> identical terminal render.
        q = segno.make(url, error="m")
        buf = io.StringIO()
        q.terminal(out=buf, compact=True)
        self.assertEqual(rendered, buf.getvalue())
        self.assertNotIn(TEST_TOKEN, rendered)


class IntegrationTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.mkdtemp(prefix="tc-int-")

    async def asyncTearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    async def test_startup_output_and_token_never_leaks(self):
        out = io.StringIO()
        srv, cfg = await support.start_server(
            self.tmp, dry_run=True, announce=True, out=out,
            token=None)
        session = await support.make_session()
        try:
            token = srv.token
            self.assertGreaterEqual(len(token), 43)
            startup = out.getvalue()
            self.assertIn("timecris-gyro server listening", startup)
            self.assertIn("Listening: https://127.0.0.1:%d" % srv.port, startup)
            self.assertIn("TLS: cert=", startup)
            self.assertIn("Dry-run", startup)
            expected_url = "https://127.0.0.1:%d/#%s" % (srv.port, token)
            self.assertIn("Phone URL: " + expected_url, startup)
            self.assertNotIn("Local URL:", startup)  # already loopback
            self.assertIn("\u2588", startup)  # QR block rendered
            self.assertEqual(startup.count(token), 1)  # only the URL line
            startup_len = len(startup)

            # Capture all logging during protocol exercise; token must not appear.
            records = []
            handler = logging.Handler()
            handler.emit = lambda rec: records.append(rec.getMessage())
            root = logging.getLogger()
            root.addHandler(handler)
            try:
                base = "https://127.0.0.1:%d" % srv.port
                for path in ("/", "/aim.js", "/nope"):
                    async with session.get(base + path) as r:
                        body = await r.text()
                        headers = str(r.headers)
                        self.assertNotIn(token, body)
                        self.assertNotIn(token, headers)
                # Wrong pair, then valid pair with traffic.
                ws_bad = await support.connect_ws(session, srv)
                await ws_bad.send_json({"type": "pair", "token": "nope"})
                self.assertEqual(await support.expect_close(ws_bad), 4001)
                await ws_bad.close()
                ws = await support.connect_ws(session, srv)
                await ws.send_json({"type": "pair", "token": token})
                ready = await support.recv_json(ws)
                self.assertEqual(ready["type"], "ready")
                await ws.send_json({"type": "aim", "x": 0.5, "y": 0.5})
                await ws.send_json({"type": "fire", "x": 0.5, "y": 0.5})
                await asyncio.sleep(0.15)
                await ws.send_json({"type": "pause"})
                await asyncio.sleep(0.05)
                await ws.close()
                await asyncio.sleep(0.05)
                self.assertEqual(out.getvalue()[startup_len:].count(token), 0)
                for msg in records:
                    self.assertNotIn(token, msg)
            finally:
                root.removeHandler(handler)
        finally:
            await session.close()
            await srv.stop()

    async def test_two_servers_have_distinct_tokens(self):
        s1, _c1 = await support.start_server(
            tempfile.mkdtemp(dir=self.tmp), dry_run=True, announce=False,
            token=None)
        s2, _c2 = await support.start_server(
            tempfile.mkdtemp(dir=self.tmp), dry_run=True, announce=False,
            token=None)
        try:
            self.assertNotEqual(s1.token, s2.token)
            self.assertNotEqual(s1.url, s2.url)
        finally:
            await s1.stop()
            await s2.stop()

    async def test_dry_run_end_to_end_no_os_input(self):
        out = io.StringIO()
        with mock.patch.object(server, "post_move",
                               side_effect=AssertionError("OS move in dry-run")), \
             mock.patch.object(server.RealBackend, "__init__",
                               side_effect=AssertionError("real backend in dry-run")):
            srv, cfg = await support.start_server(
                self.tmp, dry_run=True, announce=False, out=out,
                stale_timeout=0.15, fire_pulse=0.05, aim_min_interval=0.005)
            session = await support.make_session()
            try:
                ws = await support.connect_ws(session, srv)
                ready = await support.pair(ws)
                self.assertEqual(ready, {"type": "ready", "active": True, "game": "timecris", "player": 1})
                await ws.send_json({"type": "aim", "x": 0.5, "y": 0.5})
                self.assertTrue(await support.wait_until(
                    lambda: count_events(out, "aim") >= 1 and
                    count_events(out, "pedal down") == 1))
                # Aiming in play -> pedal down; trigger allowed alongside it.
                await ws.send_json({"type": "fire", "x": 0.25, "y": 0.75})
                self.assertTrue(await support.wait_until(
                    lambda: count_events(out, "fire") >= 1 and
                    count_events(out, "release left") >= 1))
                # Automatic cover (hide on / look down) releases the pedal.
                await ws.send_json({"type": "hide", "on": True})
                self.assertTrue(await support.wait_until(
                    lambda: count_events(out, "pedal up") == 1))
                # Shots blocked during cover / pedal up.
                await ws.send_json({"type": "fire", "x": 0.5, "y": 0.5})
                await asyncio.sleep(0.08)
                self.assertEqual(count_events(out, "fire"), 1)
                await ws.send_json({"type": "hide", "on": False})
                self.assertTrue(await support.wait_until(
                    lambda: count_events(out, "pedal down") == 2))
                # Pause releases a held pedal and ignores queued clicks.
                await ws.send_json({"type": "pause"})
                self.assertTrue(await support.wait_until(
                    lambda: count_events(out, "pedal up") == 2))
                await ws.send_json({"type": "fire", "x": 0.5, "y": 0.5})
                await asyncio.sleep(0.08)
                self.assertEqual(count_events(out, "fire"), 1)
                # Fresh aim unpauses + presses pedal; then stale releases it.
                await ws.send_json({"type": "aim", "x": 0.5, "y": 0.5})
                self.assertTrue(await support.wait_until(
                    lambda: count_events(out, "pedal down") == 3))
                self.assertTrue(await support.wait_until(
                    lambda: count_events(out, "pedal up") == 3, timeout=1.5))
                # Dry-run events never contain the token.
                self.assertNotIn(srv.token, out.getvalue())
                for expected in ("aim", "fire", "release left", "pedal down",
                                 "pedal up"):
                    self.assertIn(expected, out.getvalue())
                await ws.close()
            finally:
                await session.close()
                await srv.stop()

    async def test_cli_subprocess_loopback_override_shutdown(self):
        cert_dir = os.path.join(self.tmp, "cli-certs")
        kp = server.ensure_keypair(cert_dir, "127.0.0.1")
        static_dir = os.path.join(self.tmp, "cli-static")
        os.makedirs(static_dir, exist_ok=True)
        with open(os.path.join(static_dir, "index.html"), "w") as f:
            f.write("<html>cli-fixture</html>")
        with open(os.path.join(static_dir, "aim.js"), "w") as f:
            f.write("export const x = 1;\n")
        cmd = [
            sys.executable, os.path.join(server.HERE, "server.py"),
            "--host", "127.0.0.1", "--port", "0", "--dry-run",
            "--cert", kp.cert_path, "--key", kp.key_path,
            "--static-dir", static_dir,
        ]
        proc = await asyncio.create_subprocess_exec(
            *cmd, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE)
        try:
            lines = []
            async def read_until_phone():
                while True:
                    line = await proc.stdout.readline()
                    if not line:
                        return False
                    lines.append(line.decode("utf-8", "replace"))
                    if lines[-1].startswith("Phone URL:"):
                        return True
            ok = await asyncio.wait_for(read_until_phone(), timeout=8.0)
            self.assertTrue(ok, "server did not print Phone URL")
            joined = "".join(lines)
            self.assertIn("Listening: https://127.0.0.1:", joined)
            self.assertIn("TLS: cert=%s (override)" % kp.cert_path, joined)
            self.assertIn("Dry-run", joined)
            m = [ln for ln in lines if ln.startswith("Phone URL:")]
            self.assertEqual(len(m), 1)
            self.assertTrue(m[0].startswith("Phone URL: https://127.0.0.1:"))
            self.assertIn("/#", m[0])
            # Clean SIGTERM shutdown.
            proc.terminate()
            rc = await asyncio.wait_for(proc.wait(), timeout=6.0)
            stderr = (await proc.stderr.read()).decode("utf-8", "replace")
            self.assertEqual(rc, 0, "stderr: " + stderr[:300])
        finally:
            if proc.returncode is None:
                proc.kill()
                await proc.wait()


if __name__ == "__main__":
    unittest.main()
