import asyncio
import io
import os
import tempfile
import unittest

import aiohttp

from tests import support
from tests.support import server, TEST_TOKEN


class ProtocolAuthTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.mkdtemp(prefix="tc-auth-")
        self.srv, self.cfg = await support.start_server(self.tmp)
        self.session = await support.make_session()

    async def asyncTearDown(self):
        try:
            await self.session.close()
        finally:
            await self.srv.stop()

    async def _ws(self, **kw):
        return await support.connect_ws(self.session, self.srv, **kw)

    def _event_lines(self):
        return [ln for ln in self.cfg.out.getvalue().splitlines()
                if ln.startswith("[")]

    async def test_static_routes_and_token_absence(self):
        base = "https://127.0.0.1:%d" % self.srv.port
        async with self.session.get(base + "/") as r:
            body = await r.text()
            self.assertEqual(r.status, 200)
            self.assertTrue(r.headers["Content-Type"].startswith("text/html"))
            self.assertIn("no-store", r.headers.get("Cache-Control", ""))
            self.assertIn("phone-ui-fixture", body)
            self.assertNotIn(self.srv.token, body)
            self.assertNotIn(self.srv.token, str(r.headers))
        async with self.session.get(base + "/aim.js") as r:
            body = await r.text()
            self.assertEqual(r.status, 200)
            self.assertTrue(
                r.headers["Content-Type"].startswith("text/javascript"))
            self.assertIn("no-store", r.headers.get("Cache-Control", ""))
            self.assertIn("fixture", body)
            self.assertNotIn(self.srv.token, body)
        for path in ("/index.html", "/static/index.html", "/nope", "/ws/extra",
                     "/../server.py"):
            async with self.session.get(base + path) as r:
                self.assertEqual(r.status, 404, path)
                body = await r.text()
                self.assertNotIn(self.srv.token, body)

    async def test_missing_static_files_404_without_import_failure(self):
        # Removing files after startup must not crash routes.
        for name in ("index.html", "aim.js"):
            p = os.path.join(self.cfg.static_dir, name)
            if os.path.exists(p):
                os.unlink(p)
        base = "https://127.0.0.1:%d" % self.srv.port
        async with self.session.get(base + "/") as r:
            self.assertEqual(r.status, 404)
        async with self.session.get(base + "/aim.js") as r:
            self.assertEqual(r.status, 404)

    async def test_origin_required_and_exact(self):
        url = support.ws_url(self.srv.port)
        with self.assertRaises(aiohttp.WSServerHandshakeError) as cm:
            await self.session.ws_connect(url)
        self.assertEqual(cm.exception.status, 403)
        for bad in ("https://evil.example:%d" % self.srv.port,
                    "https://127.0.0.1:%d" % (self.srv.port + 1),
                    "http://127.0.0.1:%d" % self.srv.port,
                    "null"):
            with self.assertRaises(aiohttp.WSServerHandshakeError) as cm:
                await self.session.ws_connect(url, headers={"Origin": bad})
            self.assertEqual(cm.exception.status, 403, bad)
        # Allowed loopback origins (server bound to loopback).
        for allowed in ("https://127.0.0.1:%d" % self.srv.port,
                        "https://localhost:%d" % self.srv.port):
            ws = await self.session.ws_connect(
                url, headers={"Origin": allowed})
            await ws.close()

    async def test_printed_local_url_pairs_over_loopback(self):
        # Bind loopback but advertise a (documentation-only) LAN address so the
        # server prints a Local URL. The full printed URL must pair over WSS.
        srv, cfg = await support.start_server(
            self.tmp, advertised_host="192.0.2.10", bind_host="127.0.0.1",
            announce=True)
        try:
            startup = cfg.out.getvalue()
            lines = [ln for ln in startup.splitlines()
                     if ln.startswith("Local URL: ")]
            self.assertEqual(len(lines), 1, "expected one Local URL line")
            local_url = lines[0].split("Local URL: ", 1)[1].strip()
            prefix = "https://127.0.0.1:%d/#" % srv.port
            self.assertTrue(local_url.startswith(prefix))
            token = local_url[len(prefix):]
            self.assertTrue(token)
            # Browser Origin for the printed URL (https scheme + host + port).
            origin = local_url.split("/#", 1)[0]
            url = "wss://127.0.0.1:%d/ws" % srv.port
            ws = await self.session.ws_connect(url, headers={"Origin": origin})
            await ws.send_json({"type": "pair", "token": token})
            ready = await support.recv_json(ws)
            self.assertEqual(ready["type"], "ready")
            self.assertEqual(ready["player"], 1)
            await ws.close()
        finally:
            await srv.stop()

    async def test_bad_pairing_closes_4001(self):
        cases = [
            {"type": "pair", "token": "wrong"},
            {"type": "aim", "x": 0.5, "y": 0.5},
            {"type": "pair", "token": 123},
            {"type": "pair", "token": TEST_TOKEN, "extra": 1},
            {"type": "pause"},
        ]
        for msg in cases:
            ws = await self._ws()
            await ws.send_json(msg)
            code = await support.expect_close(ws)
            self.assertEqual(code, 4001, msg)
            await ws.close()
        # Malformed JSON / non-object frame.
        for raw in ("{not json", "[1,2,3]", "NaN", '"pair"'):
            ws = await self._ws()
            await ws.send_str(raw)
            code = await support.expect_close(ws)
            self.assertEqual(code, 4001, raw)
            await ws.close()

    async def test_pair_timeout_closes_4001(self):
        srv, cfg = await support.start_server(
            self.tmp, pair_timeout=0.15)
        try:
            ws = await support.connect_ws(self.session, srv)
            code = await support.expect_close(ws, timeout=1.5)
            self.assertEqual(code, 4001)
            await ws.close()
        finally:
            await srv.stop()

    async def test_valid_pair_ready_once_then_messages(self):
        ws = await self._ws()
        ready = await support.pair(ws)
        self.assertEqual(ready, {"type": "ready", "active": True, "game": "timecris", "player": 1})
        await ws.send_json({"type": "aim", "x": 0.5, "y": 0.5})
        extra = await support.collect_for(ws, 0.15)
        self.assertFalse([m for m in extra if m.get("type") == "ready"],
                         extra)
        await ws.close()

    async def test_busy_second_controller_4002_and_single_controller(self):
        ws1 = await self._ws()
        self.assertEqual((await support.pair(ws1))["type"], "ready")
        # Wrong token while busy is still 4001.
        ws_bad = await self._ws()
        await ws_bad.send_json({"type": "pair", "token": "wrong"})
        self.assertEqual(await support.expect_close(ws_bad), 4001)
        await ws_bad.close()
        # Correct token while busy -> 4002.
        ws2 = await self._ws()
        await ws2.send_json({"type": "pair", "token": TEST_TOKEN})
        self.assertEqual(await support.expect_close(ws2), 4002)
        await ws2.close()
        # First controller remains healthy and drives output.
        await ws1.send_json({"type": "aim", "x": 0.5, "y": 0.5})
        self.assertTrue(await support.wait_until(
            lambda: "aim" in self.cfg.out.getvalue(), timeout=1.0))
        await ws1.close()
        await asyncio.sleep(0.05)
        # Slot freed; a new controller can pair.
        ws3 = await self._ws()
        ready = await support.pair(ws3)
        self.assertEqual(ready["type"], "ready")
        self.assertTrue(ready["active"])
        await ws3.close()

    async def test_invalid_messages_ignored_without_crash(self):
        ws = await self._ws()
        await support.pair(ws)
        bads = [
            '{"type":"aim","x":NaN,"y":0.5}',
            '{"type":"aim","x":Infinity,"y":0.5}',
            '{"type":"aim","x":"0.5","y":0.5}',
            '{"type":"aim","x":true,"y":0.5}',
            '{"type":"aim","x":0.5,"y":-0.1}',
            '{"type":"aim","x":1.1,"y":0.5}',
            '{"type":"aim","x":0.5}',
            '{"type":"aim","x":0.5,"y":0.5,"z":1}',
            '{"type":"aim","x":[0.5],"y":0.5}',
            '{"type":"aim","x":{"a":1},"y":0.5}',
            '{"type":"fire","x":0.5,"y":null}',
            '{"type":"fire","x":0.5,"y":0.5,"extra":2}',
            '{"type":"hide","on":1}',
            '{"type":"hide","on":"true"}',
            '{"type":"hide"}',
            '{"type":"pause","extra":1}',
            '{"type":"unknown"}',
            '{malformed',
            '[]',
            'null',
        ]
        for raw in bads:
            await ws.send_str(raw)
        # Server still alive and no output generated by invalid frames.
        await asyncio.sleep(0.15)
        self.assertFalse(ws.closed)
        events_before = self._event_lines()
        self.assertEqual(events_before, [])
        # Valid message still works after junk.
        await ws.send_json({"type": "aim", "x": 0.5, "y": 0.5})
        self.assertTrue(await support.wait_until(
            lambda: any("aim" in ln for ln in self._event_lines()),
            timeout=1.0))
        self.assertTrue(any("pedal down" in ln
                            for ln in self._event_lines()))
        self.assertFalse(ws.closed)
        await ws.close()

    async def test_oversized_frame_closes_and_releases(self):
        srv, cfg = await support.start_server(
            self.tmp, dry_run=True, max_msg_size=512)
        try:
            ws = await support.connect_ws(self.session, srv)
            await support.pair(ws)
            await ws.send_json({"type": "aim", "x": 0.5, "y": 0.5})
            self.assertTrue(await support.wait_until(
                lambda: "pedal down" in cfg.out.getvalue(), timeout=1.0))
            await ws.send_str('{"type":"aim","x":0.5,"y":0.5,"pad":"%s"}' %
                              ("x" * 2000))
            code = await support.expect_close(ws, timeout=2.0)
            self.assertEqual(code, 1009)
            await ws.close()
            self.assertTrue(await support.wait_until(
                lambda: "pedal up" in cfg.out.getvalue(), timeout=1.0),
                "release missing after oversized close")
        finally:
            await srv.stop()


class OriginTests(unittest.TestCase):
    def test_default_https_port_is_omitted_like_browser_origin(self):
        origins = server.compute_allowed_origins("192.168.1.50", 443, "0.0.0.0")
        self.assertEqual(origins, {
            "https://192.168.1.50", "https://127.0.0.1",
            "https://localhost", "https://[::1]"})

    def test_hosts_are_normalized_and_lan_ip_bind_has_no_loopback_origin(self):
        origins = server.compute_allowed_origins("Workstation.Local", 8443, "10.0.0.5")
        self.assertEqual(origins, {"https://workstation.local:8443"})

    def test_loopback_origin_only_when_local_url_is_reachable(self):
        self.assertTrue(server.local_url_enabled("10.0.0.5", "0.0.0.0"))
        self.assertTrue(server.local_url_enabled("10.0.0.5", "127.0.0.1"))
        self.assertTrue(server.local_url_enabled("10.0.0.5", "::"))
        self.assertTrue(server.local_url_enabled("10.0.0.5", "localhost"))
        self.assertFalse(server.local_url_enabled("10.0.0.5", "10.0.0.5"))
        self.assertFalse(server.local_url_enabled("127.0.0.1", "127.0.0.1"))
        # A specific LAN-IP bind cannot reach loopback, so no Local URL is
        # printed and no loopback origin is allowed.
        lan = server.compute_allowed_origins("10.0.0.5", 8443, "10.0.0.5")
        self.assertEqual(lan, {"https://10.0.0.5:8443"})
        wildcard = server.compute_allowed_origins("10.0.0.5", 8443, "0.0.0.0")
        self.assertIn("https://127.0.0.1:8443", wildcard)
        loop = server.compute_allowed_origins("10.0.0.5", 8443, "127.0.0.1")
        self.assertIn("https://127.0.0.1:8443", loop)
        # IPv6 loopback is bracketed consistently.
        v6 = server.compute_allowed_origins("10.0.0.5", 443, "0.0.0.0")
        self.assertIn("https://[::1]", v6)


if __name__ == "__main__":
    unittest.main()
