// Headless real-browser visual test: phone calibration focus UI must make WHERE
// the dominant visual on the phone for all 5 steps at 375x667 and 390x844.
// Uses a disposable live session (loopback HTTPS/WSS, mock launchers only; never
// launches MAME or a real launcher) and the real static/index.html + aim.js.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SHOT_PREFIX = "/tmp/tc2-phone-calib";

function findChrome() {
  const candidates = [
    process.env.CHROME_BIN,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser"
  ].filter(Boolean);
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c; } catch (e) {}
  }
  return null;
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
async function waitFor(fn, timeoutMs, label) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeoutMs) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) { last = e; }
    await sleep(40);
  }
  throw new Error("timeout waiting for " + label + (last ? ": " + String(last.message || last) : ""));
}
function connectCDP(wsUrl) {
  return new Promise((resolve, reject) => {
    let ws;
    try { ws = new WebSocket(wsUrl); } catch (e) { reject(e); return; }
    let nextId = 1;
    const pending = new Map();
    ws.addEventListener("open", () => {
      resolve({
        send(method, params = {}) {
          return new Promise((res, rej) => {
            const id = nextId++;
            pending.set(id, { res, rej });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
        close() { try { ws.close(); } catch (e) {} }
      });
    });
    ws.addEventListener("message", (ev) => {
      let m;
      try { m = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data)); } catch (e) { return; }
      if (m.id && pending.has(m.id)) {
        const p = pending.get(m.id);
        pending.delete(m.id);
        if (m.error) p.rej(new Error(m.error.message || "CDP error"));
        else p.res(m.result);
      }
    });
    ws.addEventListener("error", () => reject(new Error("CDP websocket error")));
  });
}
async function evalValue(cdp, expression) {
  const res = await cdp.send("Runtime.evaluate", {
    expression, awaitPromise: true, returnByValue: true
  });
  if (res && res.exceptionDetails) {
    const d = res.exceptionDetails;
    throw new Error("page exception: " + ((d.exception && d.exception.description) || d.text || "unknown"));
  }
  return res && res.result ? res.result.value : undefined;
}
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

const STEPS = [
  { key: "center", dir: "CENTER", arrow: "◎", s: 0.5, t: 0.5, rx: 0.5, ry: 0.5 },
  { key: "tl", dir: "TOP LEFT", arrow: "↖", s: 0.0, t: 0.0, rx: 0.0, ry: 0.0 },
  { key: "tr", dir: "TOP RIGHT", arrow: "↗", s: 1.0, t: 0.0, rx: 1.0, ry: 0.0 },
  { key: "br", dir: "BOTTOM RIGHT", arrow: "↘", s: 1.0, t: 1.0, rx: 1.0, ry: 1.0 },
  { key: "bl", dir: "BOTTOM LEFT", arrow: "↙", s: 0.0, t: 1.0, rx: 0.0, ry: 1.0 }
];

test("phone calibration WHERE focus: all 5 steps at 375x667 and 390x844, no clipping, press target, screenshots", { timeout: 120000 }, async (t) => {
  const chrome = findChrome();
  if (!chrome) { t.skip("Chrome not available"); return; }
  const py = path.join(ROOT, ".venv", "bin", "python");
  if (!fs.existsSync(py)) { t.skip(".venv python not available"); return; }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-calib-visual-"));
  const kit = path.join(tmp, "kit");
  fs.mkdirSync(kit);
  for (const [name, marker] of [["mock-linked.sh", "linked"], ["mock-solo.sh", "solo"]]) {
    const p = path.join(kit, name);
    fs.writeFileSync(p,
      "#!/bin/sh\n# Mock launcher for tests only. TC2_PHONE_DIR TC2_PHONE_SIDE autoboot_script\n" +
      "printf '%s\\n' \"$TC2_PHONE_DIR\" >> '" + path.join(tmp, marker + ".txt") + "'\n" +
      "while [ ! -f '" + path.join(tmp, "release") + "' ]; do sleep 0.05; done\n");
    fs.chmodSync(p, 0o755);
  }
  const urlFile = path.join(tmp, "phone-url.txt");
  let fixture = null, chromeProc = null, cdp = null;
  const cleanups = [];
  try {
    const fixtureCode = `
import asyncio, importlib.util, os, signal, sys
spec = importlib.util.spec_from_file_location("pp", "play-phones.py")
pp = importlib.util.module_from_spec(spec); spec.loader.exec_module(pp)
async def main():
    kit, urlfile = sys.argv[1], sys.argv[2]
    out = open(os.devnull, "w"); err = open(os.devnull, "w")
    s = pp.PlayPhonesSession(
        host="127.0.0.1", port=0, kit_dir=kit,
        launcher=os.path.join(kit, "mock-linked.sh"),
        solo_launcher=os.path.join(kit, "mock-solo.sh"),
        gate_seconds=0.25, open_browser=False, out=out, err=err,
        detect=lambda: "127.0.0.1", stale_timeout=0.2)
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try: loop.add_signal_handler(sig, stop.set)
        except Exception: pass
    await s.start()
    s.server.set_live_mode("solo")
    with open(urlfile, "w", encoding="utf-8") as f:
        f.write(s.server.slots[0].url + "\\n")
    os.chmod(urlfile, 0o600)
    await stop.wait()
    await s.shutdown(terminate_launcher=False)
asyncio.run(main())
`;
    const env = { ...process.env, PYTHONUNBUFFERED: "1", TC2_PHONE_SIDE: "blue" };
    fixture = spawn(py, ["-c", fixtureCode, kit, urlFile], { cwd: ROOT, env });
    let fixtureErr = "";
    fixture.stderr.on("data", (d) => { fixtureErr += String(d); });
    cleanups.push(() => { try { fixture.kill("SIGTERM"); } catch (e) {} });
    const pageUrl = await waitFor(() => {
      try {
        const u = fs.readFileSync(urlFile, "utf8").trim();
        return u.startsWith("https://127.0.0.1:") ? u : null;
      } catch (e) { return null; }
    }, 20000, "live phone fixture URL" + (fixtureErr ? " (" + fixtureErr.slice(0, 200) + ")" : ""));

    const debugPort = await freePort();
    const profile = path.join(tmp, "chrome-profile");
    chromeProc = spawn(chrome, [
      "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
      "--disable-background-networking", "--disable-component-update", "--disable-sync",
      "--metrics-recording-only", "--mute-audio",
      "--ignore-certificate-errors", "--allow-insecure-localhost",
      `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profile}`,
      "about:blank"
    ], { stdio: "ignore" });
    cleanups.push(() => { try { chromeProc.kill("SIGKILL"); } catch (e) {} });
    const target = await waitFor(async () => {
      try {
        const r = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
        if (!r.ok) return null;
        const list = await r.json();
        return list.find((x) => x.type === "page" && x.webSocketDebuggerUrl) || null;
      } catch (e) { return null; }
    }, 15000, "Chrome DevTools target");
    cdp = await connectCDP(target.webSocketDebuggerUrl);
    cleanups.push(() => { try { cdp.close(); } catch (e) {} });
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: "if (typeof window.DeviceOrientationEvent === 'undefined') { window.DeviceOrientationEvent = function DeviceOrientationEvent() {}; }"
    });

    const viewports = [[375, 667], [390, 844]];
    for (const [w, h] of viewports) {
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: w, height: h, deviceScaleFactor: 2, mobile: true
      });
      await cdp.send("Page.navigate", { url: pageUrl });
      await waitFor(async () => {
        return await evalValue(cdp, `document.readyState === 'complete' && !!document.getElementById('chipConn') && document.getElementById('chipConn').textContent === 'CONNECTED'`);
      }, 20000, `phone load ${w}x${h}`);

      // Motion gate is still the native semantic button; tap it with a real click.
      await evalValue(cdp, `document.getElementById('gateBadge').click(); true`);
      await waitFor(async () => await evalValue(cdp, `document.getElementById('motionGate').classList.contains('hidden')`), 5000, "motion gate dismissed");

      // Install synthetic orientation helper (test-only loopback).
      await evalValue(cdp, `(() => {
        function norm(r) { const l = Math.hypot(r.x, r.y, r.z); return { x: r.x / l, y: r.y / l, z: r.z / l }; }
        const T = {
          ray(s, t) { return norm({ x: s - 0.5, y: 1, z: 0.35 - t * 0.7 }); },
          ev(s, t, gamma) {
            const r = this.ray(s, t);
            const yaw = Math.atan2(-r.x, r.y);
            const pitch = Math.asin(Math.max(-1, Math.min(1, r.z)));
            return { alpha: yaw * 180 / Math.PI, beta: pitch * 180 / Math.PI, gamma: gamma === undefined ? 30 : gamma };
          },
          dispatch(o) {
            const ev = new Event('deviceorientation');
            Object.defineProperty(ev, 'alpha', { value: o.alpha });
            Object.defineProperty(ev, 'beta', { value: o.beta });
            Object.defineProperty(ev, 'gamma', { value: o.gamma });
            window.dispatchEvent(ev);
          },
          async hold(s, t, ms) {
            const o = this.ev(s, t, 30);
            const end = performance.now() + (ms || 190);
            while (performance.now() < end) { this.dispatch(o); await new Promise(r => setTimeout(r, 20)); }
            this.dispatch(o);
            await new Promise(r => setTimeout(r, 25));
          },
          tap(id) {
            const el = document.getElementById(id);
            el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, isPrimary: true, button: 0 }));
          }
        };
        window.__tc = T;
        return true;
      })()`);

      // Let permission sensor attach, then start calibration.
      await sleep(120);
      await evalValue(cdp, `window.__tc.tap('btn-recalib'); true`);
      await waitFor(async () => await evalValue(cdp, `!document.getElementById('calibPanel').classList.contains('hidden') && document.getElementById('firepad').textContent.trim() === 'CAPTURE'`), 5000, "calibration focus UI");

      // Error feedback: capture before stable motion readings.
      await evalValue(cdp, `window.__tc.tap('firepad'); true`);
      await sleep(80);
      const errState = await evalValue(cdp, `(() => {
        const f = document.getElementById('calibFeedback');
        return { hidden: f.classList.contains('hidden'), cls: f.className, text: f.textContent.trim() };
      })()`);
      assert.equal(errState.hidden, false, "calibration error feedback must be visible");
      assert.match(errState.cls, /error/);
      assert.ok(errState.text.length > 4, "error feedback text is empty");

      const shots = [];
      for (let i = 0; i < STEPS.length; i++) {
        const exp = STEPS[i];
        await evalValue(cdp, `window.__tc.hold(${exp.s}, ${exp.t}, 210)`);
        await waitFor(async () => await evalValue(cdp, `document.getElementById('calibDir').textContent.trim() === ${JSON.stringify(exp.dir)}`), 3000, "step direction " + exp.dir);
        await sleep(60);
        const layout = await evalValue(cdp, `(() => {
          const r = (id) => { const e = document.getElementById(id); const b = e.getBoundingClientRect(); return { x:b.x, y:b.y, w:b.width, h:b.height, right:b.right, bottom:b.bottom }; };
          const cs = (id) => getComputedStyle(document.getElementById(id)).display;
          const frame = document.getElementById('calibFrame');
          const fb = frame.getBoundingClientRect();
          const inner = { x: fb.x + frame.clientLeft, y: fb.y + frame.clientTop, w: frame.clientWidth, h: frame.clientHeight };
          const points = Array.from(document.querySelectorAll('#calibFrame .calibPoint')).map(p => {
            const b = p.getBoundingClientRect();
            return {
              key: p.getAttribute('data-point'),
              active: p.classList.contains('active'),
              done: p.classList.contains('done'),
              cx: b.x + b.width / 2, cy: b.y + b.height / 2,
              w: b.width, h: b.height, opacity: Number(getComputedStyle(p).opacity || 1)
            };
          });
          const f = document.getElementById('calibFeedback');
          return {
            vw: window.innerWidth, vh: window.innerHeight,
            scrollW: document.documentElement.scrollWidth,
            scrollH: document.documentElement.scrollHeight,
            panelHidden: document.getElementById('calibPanel').classList.contains('hidden'),
            appCalib: document.getElementById('app').classList.contains('calibrating'),
            statusDisplay: cs('status'), controlsDisplay: cs('controls'),
            context: document.getElementById('calibContext').textContent.trim(),
            step: document.getElementById('calibStep').textContent.trim(),
            dir: document.getElementById('calibDir').textContent.trim(),
            arrow: document.getElementById('calibArrow').textContent.trim(),
            cue: document.getElementById('calibCue').textContent.trim(),
            prompt: document.getElementById('prompt').textContent.trim(),
            cueRect: r('calibCue'), dirRect: r('calibDir'), arrowRect: r('calibArrow'),
            diagramRect: r('calibDiagram'), panelRect: r('calibPanel'),
            fireRect: r('firepad'), fireText: document.getElementById('firepad').textContent.trim(),
            inner, points,
            feedbackHidden: f.classList.contains('hidden'), feedbackCls: f.className,
            feedbackText: f.textContent.trim()
          };
        })()`);
        assert.equal(layout.panelHidden, false);
        assert.equal(layout.appCalib, true);
        assert.equal(layout.statusDisplay, "none", "connection chips/status must be decluttered during calibration");
        assert.equal(layout.controlsDisplay, "none", "normal controls must be decluttered during calibration");
        assert.equal(layout.context, "RED — PLAYER 1");
        assert.equal(layout.step, `STEP ${i + 1} OF 5`);
        assert.equal(layout.dir, exp.dir);
        assert.equal(layout.arrow, exp.arrow);
        assert.equal(layout.cue, "Point the top of your phone at the glowing ring on the Mac.");
        if (i === 0) {
          assert.match(layout.prompt, /glowing ring/i,
            "initial calibration must tell the user to aim at the glowing ring");
          assert.equal(/tap to show sight|align.*(diamond|rough)/i.test(layout.prompt), false,
            "initial calibration must not ask users to align the approximate diamond: " + layout.prompt);
        }
        assert.equal(layout.fireText, "CAPTURE", "calibration button must say CAPTURE not FIRE");
        assert.ok(layout.fireRect.h >= 84 && layout.fireRect.w >= w * 0.7,
          "Capture button not large/thumb-friendly: " + JSON.stringify(layout.fireRect));
        assert.ok(layout.fireRect.y > h * 0.55, "Capture button should sit at bottom thumb zone");
        assert.ok(layout.fireRect.bottom <= h + 0.6, "Capture button clipped at bottom: " + JSON.stringify(layout.fireRect));
        assert.ok(layout.fireRect.x >= 0 && layout.fireRect.right <= w + 0.6, "Capture button clipped horizontally");
        assert.ok(layout.scrollW <= w + 1, `horizontal overflow ${layout.scrollW} > ${w}`);
        assert.ok(layout.scrollH <= h + 1, `vertical overflow ${layout.scrollH} > ${h}`);
        for (const [name, rect] of Object.entries({
          cue: layout.cueRect, dir: layout.dirRect, arrow: layout.arrowRect,
          diagram: layout.diagramRect, panel: layout.panelRect
        })) {
          assert.ok(rect.x >= -0.6 && rect.right <= w + 0.6, name + " clipped horizontally: " + JSON.stringify(rect));
          assert.ok(rect.y >= -0.6 && rect.bottom <= h + 0.6, name + " clipped vertically: " + JSON.stringify(rect));
        }
        const ratio = layout.inner.w / layout.inner.h;
        assert.ok(Math.abs(ratio - 4 / 3) < 0.05, "calibration diagram must be 4:3, got " + ratio);
        const active = layout.points.filter(p => p.active);
        const done = layout.points.filter(p => p.done);
        assert.equal(active.length, 1, "exactly one bright ring must be shown");
        assert.equal(active[0].key.toLowerCase(), exp.key, "wrong active point at step " + i);
        assert.equal(done.length, i, "completed points count mismatch at step " + i);
        assert.ok(active[0].w >= 22 && active[0].h >= 22 && active[0].w > 16, "active ring not prominent");
        const wantX = layout.inner.x + layout.inner.w * exp.rx;
        const wantY = layout.inner.y + layout.inner.h * exp.ry;
        assert.ok(Math.abs(active[0].cx - wantX) < 2.5 && Math.abs(active[0].cy - wantY) < 2.5,
          `active ring off target at step ${i}: got ${active[0].cx},${active[0].cy} want ${wantX},${wantY}`);

        // Screenshot every step (left under /tmp for QA review).
        const shotPath = `${SHOT_PREFIX}-${w}x${h}-step${i + 1}-${exp.key}.png`;
        const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
        fs.writeFileSync(shotPath, Buffer.from(shot.data, "base64"));
        shots.push(shotPath);
        if (w === 375 && i === 1) {
          fs.copyFileSync(shotPath, `${SHOT_PREFIX}-representative.png`);
        }

        // Re-hold briefly (screenshot capture can take > stale window) so the
        // synthetic sensor is fresh, then press the large fixed Capture pad.
        await evalValue(cdp, `window.__tc.hold(${exp.s}, ${exp.t}, 170)`);
        await evalValue(cdp, `window.__tc.tap('firepad'); true`);
        await sleep(80);
        if (i < STEPS.length - 1) {
          try {
            await waitFor(async () => await evalValue(cdp, `document.getElementById('calibStep').textContent.trim() === 'STEP ${i + 2} OF 5'`), 3000, "step advance " + (i + 2));
          } catch (e) {
            const dbg = await evalValue(cdp, `(() => ({step: document.getElementById('calibStep').textContent, fb: document.getElementById('calibFeedback').textContent, fbHidden: document.getElementById('calibFeedback').classList.contains('hidden'), chipSensor: document.getElementById('chipSensor').textContent}))()`);
            throw new Error("capture did not advance: " + JSON.stringify(dbg));
          }
          const fb = await evalValue(cdp, `(() => { const f = document.getElementById('calibFeedback'); return { hidden: f.classList.contains('hidden'), cls: f.className, text: f.textContent.trim() }; })()`);
          assert.equal(fb.hidden, false, "brief capture feedback should show after capture");
          assert.match(fb.text, /^Captured /);
          assert.match(fb.cls, /ok/);
        } else {
          await waitFor(async () => await evalValue(cdp, `document.getElementById('calibPanel').classList.contains('hidden') && document.getElementById('firepad').textContent.trim() === 'FIRE'`), 4000, "return to game/waiting after calibration");
          await waitFor(async () => await evalValue(cdp, `!document.getElementById('status').classList.contains('hidden') && getComputedStyle(document.getElementById('status')).display !== 'none'`), 3000, "status visible after calibration");
          const after = await evalValue(cdp, `({
            prompt: document.getElementById('prompt').textContent.trim(),
            badge: document.getElementById('modeBadge').textContent.trim(),
            fireText: document.getElementById('firepad').textContent.trim(),
            chipCalib: document.getElementById('chipCalib').textContent.trim()
          })`);
          assert.equal(after.fireText, "FIRE");
          assert.match(after.chipCalib, /CALIBRATED/);
          assert.match(after.prompt, /CALIBRATED/);
          assert.match(after.badge, /SOLO/);
          assert.equal(fs.existsSync(path.join(tmp, "solo.txt")), false, "calibration alone must not launch the solo mock");
          assert.equal(fs.existsSync(path.join(tmp, "linked.txt")), false, "calibration alone must not launch the linked mock");
        }
      }
      assert.ok(shots.length === 5);
    }
    console.log("phone calibration screenshots:\n" + fs.readdirSync("/tmp").filter(f => f.startsWith("tc2-phone-calib") && f.endsWith(".png")).sort().map(f => "/tmp/" + f).join("\n"));
  } catch (e) {
    try { console.log("phone calibration screenshots (best effort): " + fs.readdirSync("/tmp").filter(f => f.startsWith("tc2-phone-calib") && f.endsWith(".png")).sort().join(", ")); } catch (_) {}
    throw e;
  } finally {
    for (const fn of cleanups.reverse()) { try { fn(); } catch (e) {} }
    await sleep(200);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
});
