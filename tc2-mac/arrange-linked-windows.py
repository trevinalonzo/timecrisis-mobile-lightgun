#!/usr/bin/env python3
"""Place the two linked Time Crisis II cabinet windows side by side.

RED is placed on the LEFT, BLUE on the RIGHT, on the main screen's visible
area (macOS points, excluding the menu bar and Dock).  Native title bars are
kept and each window's content is kept at 4:3, shrinking only if needed to
fit both windows fully on screen with a small gap between them.

Safety properties:
  * only the two PIDs explicitly passed by play-linked.sh are touched;
  * each PID is re-checked (executable path + cwd) before any AX call;
  * never activates, raises or focuses either application (no focus stealing);
  * never asks for a permission prompt; if Accessibility is not already
    trusted it prints guidance and exits 0 without touching anything;
  * headless (no screens) or missing windows are skipped gracefully;
  * bounded by --timeout seconds.

This helper is optional.  If it cannot run, MAME's windows simply stay where
SDL centred them and the game/link is unaffected.
"""

import argparse
import os
import subprocess
import sys
import time

try:
    import AppKit
    import ApplicationServices as AS
    import Quartz
except Exception as exc:  # PyObjC missing, etc.
    print("Window layout skipped: PyObjC (AppKit/ApplicationServices/Quartz) is not "
          "available to this Python (%s)." % exc, file=sys.stderr)
    print("  MAME windows stay centred/overlapped; drag them apart manually. "
          "Set TC2_PYTHON to a python3 with PyObjC or use the sibling "
          "timecris-gyro/.venv/bin/python3.", file=sys.stderr)
    sys.exit(0)


def ax_get(el, attr):
    try:
        err, value = AS.AXUIElementCopyAttributeValue(el, attr, None)
    except Exception:
        return None
    return value if err == 0 else None


def _axvalue_get(value, value_type):
    try:
        res = AS.AXValueGetValue(value, value_type, None)
    except Exception:
        return None
    if isinstance(res, tuple):
        if not res or not res[0]:
            return None
        out = res[1] if len(res) > 1 else None
    else:
        out = res if res else None
    return out


def ax_point(el, attr):
    value = ax_get(el, attr)
    if value is None:
        return None
    pt = _axvalue_get(value, AS.kAXValueCGPointType)
    if pt is None:
        return None
    try:
        return float(pt.x), float(pt.y)
    except Exception:
        try:
            return float(pt[0]), float(pt[1])
        except Exception:
            return None


def ax_size(el):
    value = ax_get(el, AS.kAXSizeAttribute)
    if value is None:
        return None
    sz = _axvalue_get(value, AS.kAXValueCGSizeType)
    if sz is None:
        return None
    try:
        return float(sz.width), float(sz.height)
    except Exception:
        try:
            return float(sz[0]), float(sz[1])
        except Exception:
            return None


def set_point(el, x, y):
    try:
        value = AS.AXValueCreate(AS.kAXValueCGPointType, (float(x), float(y)))
        return AS.AXUIElementSetAttributeValue(el, AS.kAXPositionAttribute, value) == 0
    except Exception:
        return False


def set_size(el, w, h):
    try:
        value = AS.AXValueCreate(AS.kAXValueCGSizeType, (float(w), float(h)))
        return AS.AXUIElementSetAttributeValue(el, AS.kAXSizeAttribute, value) == 0
    except Exception:
        return False


def pid_identity(pid, bin_path, cwd):
    """Same identity check as play-linked.sh: executable path + cwd."""
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    try:
        ps = subprocess.run(["ps", "-p", str(pid), "-o", "comm="],
                            capture_output=True, text=True, timeout=2)
        comm = ps.stdout.strip()
        if comm != bin_path:
            return False
        lo = subprocess.run(["lsof", "-a", "-p", str(pid), "-d", "cwd", "-Fn"],
                            capture_output=True, text=True, timeout=3)
        paths = [line[1:] for line in lo.stdout.splitlines() if line.startswith("n")]
        if not paths:
            return False
        return os.path.realpath(paths[0]) == os.path.realpath(cwd)
    except Exception:
        return False


def process_alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def get_ax_windows(pid):
    """Return this PID's top-level AX windows, largest first."""
    try:
        app = AS.AXUIElementCreateApplication(pid)
        # Bound every AX IPC call to ~1 s so a stuck app cannot hang us.
        AS.AXUIElementSetMessagingTimeout(app, 1.0)
        err, wins = AS.AXUIElementCopyAttributeValue(app, AS.kAXWindowsAttribute, None)
    except Exception:
        return []
    if err != 0 or not wins:
        return []
    found = []
    for win in wins:
        try:
            role = ax_get(win, AS.kAXRoleAttribute)
            if role != "AXWindow":
                continue
            sz = ax_size(win)
            if not sz or sz[0] < 50.0 or sz[1] < 50.0:
                continue
            found.append((sz[0] * sz[1], win))
        except Exception:
            continue
    found.sort(key=lambda item: item[0], reverse=True)
    return [win for _, win in found]


def cg_window_bounds(pid, ax_w, ax_h, ax_x, ax_y):
    """Best-effort CGWindow outer frame for this PID (read-only, no permission)."""
    try:
        infos = Quartz.CGWindowListCopyWindowInfo(
            Quartz.kCGWindowListOptionOnScreenOnly, Quartz.kCGNullWindowID
        ) or []
    except Exception:
        return None
    candidates = []
    for info in infos:
        try:
            if int(info.get(Quartz.kCGWindowOwnerPID, -1)) != pid:
                continue
            if int(info.get(Quartz.kCGWindowLayer, 1)) != 0:
                continue
            bounds = info.get(Quartz.kCGWindowBounds) or {}
            w = float(bounds.get("Width", 0))
            h = float(bounds.get("Height", 0))
            x = float(bounds.get("X", 0))
            y = float(bounds.get("Y", 0))
            if w < 50.0 or h < 50.0:
                continue
            score = abs(w - ax_w) + abs(h - ax_h) + 0.1 * (abs(x - ax_x) + abs(y - ax_y))
            candidates.append((score, (x, y, w, h)))
        except Exception:
            continue
    if not candidates:
        return None
    candidates.sort(key=lambda item: item[0])
    return candidates[0][1]


def probe_geometry(win, pid):
    pos = ax_point(win, AS.kAXPositionAttribute)
    size = ax_size(win)
    if pos is None or size is None:
        return None
    x, y = pos
    w, h = size
    cg = cg_window_bounds(pid, w, h, x, y)

    titlebar_h = None
    try:
        tb_el = ax_get(win, "AXTitleBar")
        if tb_el is not None:
            tb_sz = ax_size(tb_el)
            if tb_sz and 12.0 <= tb_sz[1] <= 80.0:
                titlebar_h = tb_sz[1]
    except Exception:
        pass

    # Determine what AXSize means for this window:
    #   includes_tb=True  -> AX size is the full window frame (usually NSWindow)
    #   includes_tb=False -> AX size is content only (CG frame is taller by the
    #                        native title bar height)
    includes_tb = True
    if cg is not None:
        _, _, cw, ch = cg
        diff_h = ch - h
        if abs(cw - w) <= 6.0 and 10.0 <= diff_h <= 80.0:
            includes_tb = False
            titlebar_h = diff_h
        elif abs(cw - w) <= 6.0 and abs(diff_h) <= 6.0:
            includes_tb = True
    if titlebar_h is None:
        titlebar_h = 28.0
    titlebar_h = max(16.0, min(80.0, titlebar_h))

    if includes_tb:
        content_w = w
        content_h = max(1.0, h - titlebar_h)
        full_h = h
    else:
        content_w = w
        content_h = h
        full_h = h + titlebar_h

    return {
        "pid": pid,
        "ax_x": x,
        "ax_y": y,
        "ax_w": w,
        "ax_h": h,
        "cg": cg,
        "titlebar_h": titlebar_h,
        "includes_tb": includes_tb,
        "content_w": content_w,
        "content_h": content_h,
        "full_w": w,
        "full_h": full_h,
    }


def visible_frame():
    """Main screen visibleFrame in AX coordinates (mac points, top-left origin).

    visibleFrame excludes the menu bar and Dock; NSScreen uses bottom-left
    Cocoa coordinates, converted here via the primary screen height.
    """
    try:
        screens = AppKit.NSScreen.screens()
    except Exception:
        return None
    if not screens:
        return None
    primary = screens[0]
    try:
        primary_h = float(primary.frame().size.height)
        vf = primary.visibleFrame()
        vx = float(vf.origin.x)
        vy_cocoa = float(vf.origin.y)
        vw = float(vf.size.width)
        vh = float(vf.size.height)
        vy = primary_h - (vy_cocoa + vh)
    except Exception:
        return None
    if vw < 100.0 or vh < 100.0:
        return None
    return vx, vy, vw, vh


def base_content_width(geo):
    cw = max(100.0, float(geo["content_w"]))
    ch = max(75.0, float(geo["content_h"]))
    return min(cw, ch * 4.0 / 3.0)


def compute_layout(red_geo, blue_geo, vis, gap=8.0, margin=4.0):
    vx_f, vy_f, vw_f, vh_f = vis
    vx, vy = int(round(vx_f)), int(round(vy_f))
    vw, vh = int(round(vw_f)), int(round(vh_f))
    gap = int(gap)
    margin = int(margin)
    if 2 * margin + gap + 64 > vw:
        # Extremely narrow visible area: keep both windows fully onscreen.
        margin = 0
        gap = 0
    if 2 * margin + gap + 64 > vw:
        return None

    max_tb = int(round(max(red_geo["titlebar_h"], blue_geo["titlebar_h"])))
    max_content_w = (vw - 2 * margin - gap) // 2
    max_content_h = vh - 2 * margin - max_tb
    if max_content_w < 16 or max_content_h < 12:
        return None

    # Do not enlarge: cap at the smaller current 4:3 content width, and only
    # shrink when the pair would not fit on the visible screen.
    base_w = int(min(base_content_width(red_geo), base_content_width(blue_geo)))
    w = min(base_w, max_content_w)
    w = (w // 4) * 4  # exact 4:3 with integer heights
    if w < 16:
        return None
    h = (w * 3) // 4
    if h > max_content_h:
        w = ((max_content_h * 4 // 3) // 4) * 4
        h = (w * 3) // 4
        if w < 16 or h < 12:
            return None

    total_w = 2 * w + gap
    if total_w > vw - 2 * margin:
        return None
    lo_x = vx + margin
    hi_x = vx + vw - margin - total_w
    x_red = lo_x + max(0, (hi_x - lo_x) // 2)
    x_red = max(lo_x, min(x_red, hi_x))
    x_blue = x_red + w + gap

    max_full_h = h + max_tb
    lo_y = vy + margin
    hi_y = vy + vh - margin - max_full_h
    if hi_y < lo_y:
        return None
    y_top = lo_y + max(0, (hi_y - lo_y) // 2)
    y_top = max(lo_y, min(y_top, hi_y))

    return {
        "content_w": w,
        "content_h": h,
        "gap": gap,
        "margin": margin,
        "red_xy": (x_red, y_top),
        "blue_xy": (x_blue, y_top),
        "vis": (vx, vy, vw, vh),
    }


def apply_frame(win, geo, x, y, content_w, content_h):
    tb = int(round(geo["titlebar_h"]))
    full_h = int(content_h) + tb
    ax_w = int(content_w)
    # If AXSize is the full frame, include the title bar; if AXSize is content
    # only, pass the content height and let the native title bar add on top.
    ax_h = full_h if geo["includes_tb"] else int(content_h)
    ok_size = set_size(win, ax_w, ax_h)
    ok_pos = set_point(win, x, y)
    return ok_size and ok_pos


def fully_onscreen(geo, vis, margin):
    if geo is None:
        return False
    vx, vy, vw, vh = vis
    x = geo["ax_x"]
    y = geo["ax_y"]
    w = geo["full_w"]
    h = geo["full_h"]
    tol = 2.0
    return (
        x >= vx + margin - tol
        and y >= vy + margin - tol
        and x + w <= vx + vw - margin + tol
        and y + h <= vy + vh - margin + tol
    )


def main():
    ap = argparse.ArgumentParser(description="Place linked cabinets RED left, BLUE right.")
    ap.add_argument("--left-pid", type=int, required=True)
    ap.add_argument("--right-pid", type=int, required=True)
    ap.add_argument("--bin", required=True, help="expected mametc2 executable path for both PIDs")
    ap.add_argument("--cwd-left", required=True, help="expected cwd of the left (RED) PID")
    ap.add_argument("--cwd-right", required=True, help="expected cwd of the right (BLUE) PID")
    ap.add_argument("--timeout", type=float, default=12.0, help="bounded wait in seconds")
    ap.add_argument("--gap", type=float, default=8.0, help="gap between windows in points")
    ap.add_argument("--margin", type=float, default=4.0, help="margin from visible screen edges")
    args = ap.parse_args()

    timeout = max(1.0, min(30.0, args.timeout))
    start = time.monotonic()
    deadline = start + timeout

    # Headless: there is no screen to arrange; skip silently.
    try:
        screens = AppKit.NSScreen.screens()
    except Exception:
        screens = []
    if not screens:
        print("Window layout skipped: no visible display (headless).")
        return 0

    # Check Accessibility trust WITHOUT prompting. Never call
    # AXIsProcessTrustedWithOptions here: no extra permission requests.
    try:
        trusted = bool(AS.AXIsProcessTrusted())
    except Exception:
        trusted = False
    if not trusted:
        print("Window layout skipped: macOS Accessibility permission is not granted to "
              "the app that launched play-linked.sh (Terminal/iTerm or the dashboard app).")
        print("  To enable automatic RED-left / BLUE-right placement: open System Settings "
              "> Privacy & Security > Accessibility, switch ON the app that runs "
              "play-linked.sh, then relaunch it.")
        print("  No permission prompt was requested. The game is still running; drag the "
              "two windows apart manually if automatic layout is not enabled.")
        return 0

    vis = visible_frame()
    if vis is None:
        print("Window layout skipped: no usable visible display area (headless).")
        return 0

    # Verify the PIDs are still this run's own mametc2 processes in their
    # cabinet directories before touching any window.
    if not pid_identity(args.left_pid, args.bin, args.cwd_left):
        print("Window layout skipped: RED pid %d is not this run's mametc2 in %s."
              % (args.left_pid, args.cwd_left))
        return 0
    if not pid_identity(args.right_pid, args.bin, args.cwd_right):
        print("Window layout skipped: BLUE pid %d is not this run's mametc2 in %s."
              % (args.right_pid, args.cwd_right))
        return 0

    red_win = None
    blue_win = None
    while time.monotonic() < deadline:
        if not process_alive(args.left_pid) or not process_alive(args.right_pid):
            break
        red_wins = get_ax_windows(args.left_pid)
        blue_wins = get_ax_windows(args.right_pid)
        if red_wins and blue_wins:
            red_win = red_wins[0]
            blue_win = blue_wins[0]
            break
        time.sleep(0.2)

    if red_win is None or blue_win is None:
        print("Window layout skipped: timed out waiting for both cabinet windows "
              "(game launch/link unaffected; drag windows apart if needed).")
        return 0

    # Re-check identity right before arranging (guards against PID reuse while
    # waiting for the SDL windows to appear).
    if not pid_identity(args.left_pid, args.bin, args.cwd_left) or \
       not pid_identity(args.right_pid, args.bin, args.cwd_right):
        print("Window layout skipped: cabinet PIDs changed/disappeared before placement.")
        return 0

    plan = None
    for attempt in range(3):
        if time.monotonic() >= deadline + 2.0:
            break
        # Refresh AX window references each attempt (they can become stale if a
        # window is recreated).
        red_wins = get_ax_windows(args.left_pid)
        blue_wins = get_ax_windows(args.right_pid)
        if not red_wins or not blue_wins:
            break
        red_win, blue_win = red_wins[0], blue_wins[0]
        red_geo = probe_geometry(red_win, args.left_pid)
        blue_geo = probe_geometry(blue_win, args.right_pid)
        if red_geo is None or blue_geo is None:
            break
        if plan is None:
            plan = compute_layout(red_geo, blue_geo, vis, args.gap, args.margin)
            if plan is None:
                print("Window layout skipped: visible screen is too small for two 4:3 "
                      "windows; drag/close manually if needed.")
                return 0
        ok_red = apply_frame(red_win, red_geo, plan["red_xy"][0], plan["red_xy"][1],
                             plan["content_w"], plan["content_h"])
        ok_blue = apply_frame(blue_win, blue_geo, plan["blue_xy"][0], plan["blue_xy"][1],
                              plan["content_w"], plan["content_h"])
        time.sleep(0.15)
        red_after = probe_geometry(red_win, args.left_pid)
        blue_after = probe_geometry(blue_win, args.right_pid)
        margin = plan["margin"]
        if (ok_red and ok_blue
                and fully_onscreen(red_after, plan["vis"], margin)
                and fully_onscreen(blue_after, plan["vis"], margin)
                and red_after["ax_x"] < blue_after["ax_x"]):
            print("Window layout: RED (pid %d) LEFT at (%d,%d) and BLUE (pid %d) RIGHT at "
                  "(%d,%d); content %dx%d (4:3), gap %d pt, native title bars kept, "
                  "fully on visible screen."
                  % (args.left_pid, int(round(red_after["ax_x"])), int(round(red_after["ax_y"])),
                     args.right_pid, int(round(blue_after["ax_x"])), int(round(blue_after["ax_y"])),
                     plan["content_w"], plan["content_h"], plan["gap"]))
            return 0
        # If AX set failed or app constrained the frame, loop and retry once or
        # twice with fresh geometry; fall through to a clear warning below.

    print("Window layout warning: could not confirm RED-left / BLUE-right placement; "
          "the game is still running, drag the windows apart manually if they overlap.")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(0)
    except Exception as exc:
        print("Window layout skipped: unexpected error (%s); game/link unaffected." % exc)
        sys.exit(0)
