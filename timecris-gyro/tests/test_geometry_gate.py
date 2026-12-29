import io
import unittest

from tests.support import server
from tests.support import server as s


DISPLAYS = [(0.0, 0.0, 2560.0, 1440.0)]


def mame_window(pid=100, bounds=(200.0, 100.0, 1920.0, 1080.0), **kw):
    d = dict(pid=pid, owner="mame", layer=0, bounds=bounds, alpha=1.0,
             onscreen=True)
    d.update(kw)
    return server.WindowInfo(**d)


class GeometryTests(unittest.TestCase):
    def test_fit_4_3_wide_pillarbox_centered(self):
        vp = server.fit_4_3((100.0, 50.0, 1920.0, 1000.0))
        x, y, w, h = vp
        self.assertAlmostEqual(h, 1000.0)
        self.assertAlmostEqual(w, 1000.0 * 4.0 / 3.0, places=4)
        self.assertAlmostEqual(x, 100.0 + (1920.0 - 1000.0 * 4.0 / 3.0) / 2.0,
                               places=4)
        self.assertAlmostEqual(y, 50.0)

    def test_fit_4_3_tall_letterbox_centered(self):
        vp = server.fit_4_3((0.0, 0.0, 1000.0, 1600.0))
        x, y, w, h = vp
        self.assertAlmostEqual(w, 1000.0)
        self.assertAlmostEqual(h, 750.0)
        self.assertAlmostEqual(x, 0.0)
        self.assertAlmostEqual(y, 425.0)

    def test_fit_4_3_exact(self):
        vp = server.fit_4_3((10.0, 20.0, 640.0, 480.0))
        for got, want in zip(vp, (10.0, 20.0, 640.0, 480.0)):
            self.assertAlmostEqual(got, want)

    def test_fit_4_3_rejects_degenerate(self):
        with self.assertRaises(ValueError):
            server.fit_4_3((0.0, 0.0, 0.0, 480.0))

    def test_map_uv(self):
        vp = (100.0, 200.0, 400.0, 300.0)
        self.assertEqual(server.map_uv(0.0, 0.0, vp), (100.0, 200.0))
        self.assertEqual(server.map_uv(1.0, 1.0, vp), (500.0, 500.0))
        self.assertEqual(server.map_uv(0.25, 0.5, vp), (200.0, 350.0))
        # Out-of-range values clamp defensively.
        self.assertEqual(server.map_uv(-3.0, 4.0, vp), (100.0, 500.0))

    def test_parse_rect(self):
        self.assertEqual(server.parse_rect("10,20,640,480"),
                         (10.0, 20.0, 640.0, 480.0))
        for bad in ("10,20,640", "a,b,c,d", "0,0,0,480", "0,0,640,-1",
                    "nan,0,10,10", "inf,0,10,10"):
            with self.assertRaises(server.ConfigError, msg=bad):
                server.parse_rect(bad)


class LanDetectionTests(unittest.TestCase):
    IFCFG = """lo0: flags=8049<UP,LOOPBACK,RUNNING,MULTICAST> mtu 16384
\tinet 127.0.0.1 netmask 0xff000000
\tinet6 ::1 prefixlen 128
en0: flags=8863<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500
\tinet 192.168.1.50 netmask 0xffffff00 broadcast 192.168.1.255
\tinet6 fe80::1%en0 prefixlen 64
utun3: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST> mtu 1380
\tinet 100.64.10.20 --> 100.64.10.20 netmask 0xffffffff
en5: flags=8863<UP,BROADCAST> mtu 1500
\tinet 169.254.10.20 netmask 0xffff0000 broadcast 169.254.255.255
"""

    def test_parse_ifconfig_skips_loopback_and_link_local(self):
        got = server.parse_ifconfig_ipv4(self.IFCFG)
        self.assertIn(("en0", "192.168.1.50"), got)
        self.assertIn(("utun3", "100.64.10.20"), got)
        self.assertFalse(any(ip.startswith("127.") for _i, ip in got))
        self.assertFalse(any(ip.startswith("169.254.") for _i, ip in got))

    def test_detect_prefers_default_route_interface(self):
        class R:
            def __init__(self, out):
                self.stdout = out
                self.returncode = 0

        def run(cmd, **kw):
            if cmd[0] == "ifconfig":
                return R(self.IFCFG)
            if cmd[0] == "route":
                return R("   route to: default\ninterface: utun3\n")
            raise AssertionError(cmd)

        self.assertEqual(server.detect_lan_ipv4(run=run), "100.64.10.20")

    def test_detect_prefers_en_interface_without_route(self):
        class R:
            def __init__(self, out):
                self.stdout = out
                self.returncode = 0

        def run(cmd, **kw):
            if cmd[0] == "ifconfig":
                return R(self.IFCFG)
            return R("")

        self.assertEqual(server.detect_lan_ipv4(run=run), "192.168.1.50")

    def test_resolve_host_modes(self):
        b, a, w = server.resolve_host(None, detect=lambda: "10.1.2.3")
        self.assertEqual((b, a, w), ("10.1.2.3", "10.1.2.3", []))
        b, a, w = server.resolve_host(None, detect=lambda: None)
        self.assertEqual((b, a), ("127.0.0.1", "127.0.0.1"))
        self.assertTrue(w)
        b, a, w = server.resolve_host("0.0.0.0", detect=lambda: "10.1.2.3")
        self.assertEqual((b, a), ("0.0.0.0", "10.1.2.3"))
        b, a, w = server.resolve_host("0.0.0.0", detect=lambda: None)
        self.assertEqual((b, a), ("0.0.0.0", "127.0.0.1"))
        self.assertTrue(w)
        self.assertEqual(server.resolve_host("127.0.0.1")[:2],
                         ("127.0.0.1", "127.0.0.1"))
        with self.assertRaises(server.ConfigError):
            server.resolve_host("")


class GateTests(unittest.TestCase):
    def test_ok_requires_frontmost_mame_and_visible_window(self):
        win = mame_window()
        snap = server.compute_gate_snapshot(
            100, [win], DISPLAYS,
            content_provider=lambda w: (200.0, 128.0, 1920.0, 1052.0))
        self.assertTrue(snap.ok, snap.reason)
        self.assertEqual(snap.pid, 100)
        self.assertEqual(snap.content_rect, (200.0, 128.0, 1920.0, 1052.0))
        x, y, w, h = snap.viewport
        self.assertAlmostEqual(y, 128.0)      # titlebar excluded
        self.assertAlmostEqual(h, 1052.0)
        self.assertAlmostEqual(w, 1052.0 * 4.0 / 3.0, places=4)
        self.assertAlmostEqual(x, 200.0 + (1920.0 - 1052.0 * 4.0 / 3.0) / 2.0,
                               places=4)
        self.assertNotEqual(snap.viewport, win.bounds)

    def test_letterbox_uses_centered_4_3_inside_content(self):
        win = mame_window(bounds=(0.0, 0.0, 1000.0, 1000.0))
        snap = server.compute_gate_snapshot(
            100, [win], DISPLAYS,
            content_provider=lambda w: (0.0, 30.0, 1000.0, 970.0))
        self.assertTrue(snap.ok, snap.reason)
        self.assertTrue(server.rect_contains((0.0, 30.0, 1000.0, 970.0),
                                             snap.viewport))
        x, y, w, h = snap.viewport
        self.assertAlmostEqual(w, 1000.0)
        self.assertAlmostEqual(h, 750.0)
        self.assertAlmostEqual(y, 30.0 + 110.0)

    def test_fail_closed_when_content_unknown(self):
        win = mame_window()
        snap = server.compute_gate_snapshot(
            100, [win], DISPLAYS, content_provider=lambda w: None)
        self.assertFalse(snap.ok)
        self.assertIsNone(snap.viewport)
        self.assertIn("--rect", snap.reason)
        # Missing provider also fails closed.
        snap2 = server.compute_gate_snapshot(100, [win], DISPLAYS)
        self.assertFalse(snap2.ok)
        self.assertIsNone(snap2.viewport)

    def test_manual_rect_override(self):
        win = mame_window()
        snap = server.compute_gate_snapshot(
            100, [win], DISPLAYS, manual_rect=(320.0, 220.0, 640.0, 480.0))
        self.assertTrue(snap.ok, snap.reason)
        self.assertEqual(snap.viewport, (320.0, 220.0, 640.0, 480.0))

    def test_manual_rect_validation(self):
        win = mame_window()
        offscreen = server.compute_gate_snapshot(
            100, [win], DISPLAYS, manual_rect=(5000.0, 5000.0, 640.0, 480.0))
        self.assertFalse(offscreen.ok)
        nonoverlap = server.compute_gate_snapshot(
            100, [win], DISPLAYS, manual_rect=(0.0, 0.0, 100.0, 100.0))
        self.assertFalse(nonoverlap.ok)
        self.assertIn("overlap", nonoverlap.reason)
        # Partial overlap / partial offscreen / overflowing the window are
        # rejected: the whole viewport must lie inside window and display.
        for bad in ((120.0, 220.0, 640.0, 480.0),
                    (2000.0, 220.0, 640.0, 480.0),
                    (320.0, 220.0, 2400.0, 480.0),
                    (2000.0, 1000.0, 640.0, 480.0),
                    (320.0, 220.0, 0.0, 480.0)):
            snap = server.compute_gate_snapshot(
                100, [win], DISPLAYS, manual_rect=bad)
            self.assertFalse(snap.ok, msg=str(bad))
            self.assertIsNone(snap.viewport, msg=str(bad))

    def test_window_partially_off_display_rejected(self):
        # Previously a 1-pixel display intersection was accepted.
        win = mame_window(bounds=(2000.0, 100.0, 1920.0, 1080.0))
        snap = server.compute_gate_snapshot(
            100, [win], DISPLAYS,
            content_provider=lambda w: (2000.0, 128.0, 1920.0, 1052.0))
        self.assertFalse(snap.ok)
        self.assertIsNone(snap.viewport)
        # A window fully offscreen (old code rejected) and one straddling the
        # top edge are also rejected.
        for bounds in ((3000.0, 2000.0, 800.0, 600.0),
                       (200.0, -20.0, 1920.0, 1080.0)):
            w = mame_window(bounds=bounds)
            snap = server.compute_gate_snapshot(
                100, [w], DISPLAYS,
                content_provider=lambda ww, b=bounds: (b[0], b[1] + 28.0,
                                                       b[2], b[3] - 28.0))
            self.assertFalse(snap.ok, msg=str(bounds))

    def test_content_must_be_fully_contained_and_exclude_titlebar(self):
        win = mame_window()  # frame (200,100,1920,1080)
        bad_contents = [
            (0.0, 128.0, 1920.0, 1052.0),    # shifted left, only intersects
            (400.0, 128.0, 1920.0, 1052.0),  # shifted right, extends outside
            (200.0, 100.0, 1920.0, 1080.0),  # full frame: titlebar not excluded
            (200.0, 100.0, 1920.0, 1076.0),  # not shorter than frame-4
            (200.0, 128.0, 1920.0, 0.0),     # degenerate
        ]
        for content in bad_contents:
            snap = server.compute_gate_snapshot(
                100, [win], DISPLAYS,
                content_provider=lambda w, c=content: c)
            self.assertFalse(snap.ok, msg=str(content))
            self.assertIsNone(snap.viewport, msg=str(content))
        # Valid content inside frame excluding titlebar still passes.
        snap = server.compute_gate_snapshot(
            100, [win], DISPLAYS,
            content_provider=lambda w: (200.0, 128.0, 1920.0, 1052.0))
        self.assertTrue(snap.ok, snap.reason)
        self.assertTrue(server.rect_contains(win.bounds, snap.content_rect))
        self.assertTrue(server.rect_contains(snap.content_rect, snap.viewport))
        self.assertTrue(server.rect_on_any_display(snap.viewport, DISPLAYS))

    def test_other_frontmost_focus_is_inactive(self):
        win = mame_window(pid=100)
        safari = server.WindowInfo(pid=200, owner="Safari", layer=0,
                                   bounds=(10.0, 10.0, 1200.0, 900.0))
        snap = server.compute_gate_snapshot(
            200, [win, safari], DISPLAYS,
            content_provider=lambda w: (10.0, 40.0, 1200.0, 870.0))
        self.assertFalse(snap.ok)
        self.assertIsNone(snap.viewport)

    def test_invalid_windows_do_not_activate(self):
        base = dict(pid=100, owner="mame", layer=0,
                    bounds=(200.0, 100.0, 1920.0, 1080.0),
                    alpha=1.0, onscreen=True)
        bads = [
            dict(base, layer=1),
            dict(base, alpha=0.0),
            dict(base, onscreen=False),
            dict(base, owner="Finder"),
            dict(base, pid=101),
            dict(base, bounds=(200.0, 100.0, 32.0, 32.0)),
            dict(base, bounds=(3000.0, 2000.0, 800.0, 600.0)),
        ]
        for bad in bads:
            w = server.WindowInfo(**bad)
            snap = server.compute_gate_snapshot(
                100, [w], DISPLAYS,
                content_provider=lambda w: (bad["bounds"][0],
                                            bad["bounds"][1] + 20.0,
                                            bad["bounds"][2],
                                            bad["bounds"][3] - 20.0))
            self.assertFalse(snap.ok, msg=str(bad))
            self.assertIsNone(snap.viewport)

    def test_no_desktop_fallback(self):
        desktop = server.WindowInfo(pid=300, owner="Finder", layer=0,
                                    bounds=(0.0, 0.0, 2560.0, 1440.0))
        snap = server.compute_gate_snapshot(
            300, [desktop], DISPLAYS,
            content_provider=lambda w: (0.0, 25.0, 2560.0, 1415.0))
        self.assertFalse(snap.ok)

    def test_content_mismatch_fails_closed(self):
        win = mame_window()
        # Content larger than the visible window is not trusted.
        snap = server.compute_gate_snapshot(
            100, [win], DISPLAYS,
            content_provider=lambda w: (0.0, 0.0, 3000.0, 2000.0))
        self.assertFalse(snap.ok)

    def test_realgate_focus_loss_and_hint(self):
        state = {"front": 100, "windows": [mame_window()]}
        out = io.StringIO()
        gate = server.RealGate(
            manual_rect=None, out=out,
            displays_provider=lambda: DISPLAYS,
            windows_provider=lambda: state["windows"],
            frontmost_provider=lambda: state["front"],
            content_provider=lambda pid, bounds: (200.0, 128.0, 1920.0, 1052.0),
        )
        self.assertTrue(gate.check().ok)
        state["front"] = 200          # focus switches away
        snap = gate.check()
        self.assertFalse(snap.ok)
        self.assertIsNone(snap.viewport)
        state["front"] = 100          # focus returns; no queued state in gate
        self.assertTrue(gate.check().ok)

        # Content unavailable -> fail closed and print a one-time --rect hint.
        state["windows"] = [mame_window()]
        gate2 = server.RealGate(
            manual_rect=None, out=out,
            displays_provider=lambda: DISPLAYS,
            windows_provider=lambda: state["windows"],
            frontmost_provider=lambda: state["front"],
            content_provider=lambda pid, bounds: None,
        )
        self.assertFalse(gate2.check().ok)
        self.assertFalse(gate2.check().ok)
        self.assertEqual(out.getvalue().count("--rect"), 1)

    def test_realgate_manual_rect_still_requires_frontmost_mame(self):
        state = {"front": 100, "windows": [mame_window()]}
        gate = server.RealGate(
            manual_rect=(320.0, 220.0, 640.0, 480.0), out=io.StringIO(),
            displays_provider=lambda: DISPLAYS,
            windows_provider=lambda: state["windows"],
            frontmost_provider=lambda: state["front"],
            content_provider=lambda pid, bounds: None,
        )
        snap = gate.check()
        self.assertTrue(snap.ok)
        self.assertEqual(snap.viewport, (320.0, 220.0, 640.0, 480.0))
        state["front"] = 200
        self.assertFalse(gate.check().ok)

    def test_no_forced_focus_code_remains(self):
        with open(os.path.join(os.path.dirname(os.path.dirname(__file__)),
                               "server.py")) as f:
            src = f.read()
        for needle in ("focus_mame", "focus_task", "NSApplicationActivate",
                       "osascript", "find_mame_window", "main_screen_bounds"):
            self.assertNotIn(needle, src)


import os  # noqa: E402  (used in last test)


if __name__ == "__main__":
    unittest.main()
