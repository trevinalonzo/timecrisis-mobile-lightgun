// Browser smoke: real static/index.html + static/aim.js served by server.py
// over loopback HTTPS/WSS (dry-run, fake output only) in headless Chrome.
//
// The pairing token is parsed from the server URL in memory, passed only to
// the browser fragment, and never printed or included in assertion messages.
// Skipped automatically when no Chrome/openssl/.venv is available.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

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

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function waitFor(fn, timeoutMs, label) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeoutMs) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) { last = e; }
    await sleep(100);
  }
  throw new Error("timeout waiting for " + label + (last ? ": " + String(last.message || last) : ""));
}

function connectCDP(wsUrl) {
  return new Promise((resolve, reject) => {
    let ws;
    try {
      ws = new WebSocket(wsUrl);
    } catch (e) { reject(e); return; }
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
    expression,
    awaitPromise: true,
    returnByValue: true
  });
  if (res && res.exceptionDetails) {
    const d = res.exceptionDetails;
    throw new Error("page exception: " + ((d.exception && d.exception.description) || d.text || "unknown"));
  }
  return res && res.result ? res.result.value : undefined;
}

test("headless browser smoke: pairing, permission, calibration, auto-cover, FIRE, no HIDE control, unpair", { timeout: 90000 }, async (t) => {
  const chrome = findChrome();
  if (!chrome) { t.skip("Chrome not available"); return; }
  const openssl = spawnSync("openssl", ["version"], { encoding: "utf8" });
  if (openssl.status !== 0) { t.skip("openssl not available"); return; }
  const py = path.join(ROOT, ".venv", "bin", "python");
  if (!fs.existsSync(py)) { t.skip(".venv python not available"); return; }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-gyro-smoke-"));
  const cert = path.join(tmp, "cert.pem");
  const key = path.join(tmp, "key.pem");
  let serverProc = null, chromeProc = null, cdp = null;
  let serverOut = "";
  let serverErr = "";
  const cleanups = [];

  try {
    const gen = spawnSync("openssl", [
      "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
      "-nodes", "-keyout", key, "-out", cert, "-days", "1",
      "-subj", "/CN=127.0.0.1",
      "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"
    ], { encoding: "utf8" });
    assert.equal(gen.status, 0, "openssl cert generation failed");

    serverProc = spawn(py, [
      "server.py", "--host", "127.0.0.1", "--port", "0", "--dry-run",
      "--cert", cert, "--key", key
    ], { cwd: ROOT, env: { ...process.env, PYTHONUNBUFFERED: "1" } });
    serverProc.stdout.on("data", (d) => { serverOut += String(d); });
    serverProc.stderr.on("data", (d) => { serverErr += String(d); });
    cleanups.push(() => { try { serverProc.kill("SIGTERM"); } catch (e) {} });

    const match = await waitFor(() => {
      const m = serverOut.match(/Phone URL: (https:\/\/127\.0\.0\.1:(\d+)\/#[A-Za-z0-9_-]+)/);
      return m ? { url: m[1], port: Number(m[2]) } : null;
    }, 15000, "server startup URL");
    const pageUrl = match.url;
    const origin = `https://127.0.0.1:${match.port}`;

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
    // Portrait phone viewport (mobile synthetic-orientation smoke).
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 390, height: 844, deviceScaleFactor: 3, mobile: true
    });
    // Headless desktop Chrome has no DeviceOrientationEvent; shim an
    // Android-like constructor (no requestPermission) before page scripts run.
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: "if (typeof window.DeviceOrientationEvent === 'undefined') { window.DeviceOrientationEvent = function DeviceOrientationEvent() {}; }"
    });
    await cdp.send("Page.navigate", { url: pageUrl });

    // Wait for page load, token pairing, and WSS ready.
    await waitFor(async () => {
      return await evalValue(cdp, `(document.readyState === 'complete' && !!document.getElementById('motionGate') && !!document.getElementById('chipConn'))`);
    }, 15000, "page load");
    const connText = await waitFor(async () => {
      const txt = await evalValue(cdp, `document.getElementById('chipConn').textContent`);
      return txt === "CONNECTED" ? txt : null;
    }, 15000, "WSS pairing/ready");

    const initial = await evalValue(cdp, `(() => {
      const gate = document.getElementById('motionGate');
      const pair = document.getElementById('pairGate');
      return {
        pairHidden: pair.classList.contains('hidden'),
        gateVisible: !gate.classList.contains('hidden'),
        gameLine: document.getElementById('gameLine').textContent,
        viewport: { w: window.innerWidth, h: window.innerHeight },
        scrollW: document.documentElement.scrollWidth,
        fireRect: (() => { const r = document.getElementById('firepad').getBoundingClientRect(); return { w: r.width, h: r.height }; })(),
        modeHidden: document.getElementById('modeBadge').classList.contains('hidden'),
        instructions: document.getElementById('instructions').textContent,
        buttons: Array.from(document.querySelectorAll('button, [role="button"]')).map(e => ({
          tag: e.tagName, id: e.id, text: e.textContent.trim(), label: e.getAttribute('aria-label') || ''
        }))
      };
    })()`);
    assert.equal(initial.pairHidden, true);
    assert.equal(initial.gateVisible, true, "permission gate must cover UI before tap");
    assert.deepEqual(initial.viewport, { w: 390, h: 844 }, "portrait mobile viewport not applied");
    assert.ok(initial.scrollW <= 390, "page overflows the 390px mobile viewport: " + initial.scrollW);
    assert.ok(initial.fireRect.w > 200 && initial.fireRect.h > 120, "FIRE pad too small on mobile viewport");
    assert.match(initial.gameLine, /TIME CRISIS\s+—\s+P1/);
    assert.equal(initial.modeHidden, true, "TC1 must not show TEST MODE badge");
    assert.match(initial.instructions, /COVER/i);
    assert.ok(initial.buttons.length >= 4);
    const labels = initial.buttons.map((b) => b.text);
    assert.ok(labels.includes("FIRE"));
    assert.ok(labels.includes("CENTER"));
    assert.ok(labels.includes("RECALIBRATE"));
    assert.ok(labels.includes("UNPAIR"));
    for (const b of initial.buttons) {
      assert.equal(/hide/i.test(b.text) || /hide/i.test(b.id) || /hide/i.test(b.label), false,
        "found a HIDE touch control: " + JSON.stringify(b));
    }
    assert.equal(await evalValue(cdp, `document.getElementById('coverBanner').classList.contains('hidden')`), true);

    // Tap the semantic permission button (native click) -> sensor listeners attach.
    await evalValue(cdp, `document.getElementById('gateBadge').click(); true`);
    await waitFor(async () => await evalValue(cdp, `document.getElementById('motionGate').classList.contains('hidden')`), 5000, "permission gate dismissal");
    await waitFor(async () => await evalValue(cdp, `document.getElementById('chipSensor').textContent !== 'SENSOR OFF'`), 5000, "sensor chip after permission");

    // Install synthetic orientation helpers in the page.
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
        async hold(s, t, ms, gamma) {
          const o = this.ev(s, t, gamma);
          const end = performance.now() + (ms || 180);
          while (performance.now() < end) {
            this.dispatch(o);
            await new Promise(r => setTimeout(r, 20));
          }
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

    // Calibration: RECALIBRATE, then 5 stable captures center -> TL -> TR -> BR -> BL.
    const calibResult = await evalValue(cdp, `(async () => {
      const T = window.__tc;
      const wait = (ms) => new Promise(r => setTimeout(r, ms));
      const snap = () => ({
        fireText: document.getElementById('firepad').textContent.trim(),
        chipCalib: document.getElementById('chipCalib').textContent,
        prompt: document.getElementById('prompt').textContent
      });
      T.tap('btn-recalib');
      await wait(60);
      const start = snap();
      const progress = [];
      const targets = [['center', 0.5, 0.5], ['TL', 0, 0], ['TR', 1, 0], ['BR', 1, 1], ['BL', 0, 1]];
      for (const [label, s, t] of targets) {
        await T.hold(s, t, 190, 30);
        T.tap('firepad');
        await wait(70);
        progress.push(snap());
      }
      // Interior aim after calibration.
      await T.hold(0.5, 0.5, 170, 30);
      await wait(60);
      const after = snap();
      return { start, progress, after };
    })()`);
    assert.equal(calibResult.start.fireText, "CAPTURE", "FIRE pad must become CAPTURE during calibration");
    assert.match(calibResult.start.chipCalib, /CALIBRATING 0\/5/);
    for (let i = 0; i < 4; i++) {
      assert.match(calibResult.progress[i].chipCalib, new RegExp("CALIBRATING " + (i + 1) + "/5"));
    }
    assert.equal(calibResult.progress[4].chipCalib, "CALIBRATED", "calibration did not finish: " + calibResult.progress[4].prompt);
    assert.equal(calibResult.after.fireText, "FIRE");
    assert.match(calibResult.after.prompt, /READY/);

    // Automatic cover: point below the calibrated lower edge (>5% hysteresis).
    const coverResult = await evalValue(cdp, `(async () => {
      const T = window.__tc;
      const wait = (ms) => new Promise(r => setTimeout(r, ms));
      await T.hold(0.5, 1.08, 220, 30);
      await wait(80);
      const cover = {
        bannerHidden: document.getElementById('coverBanner').classList.contains('hidden'),
        bannerText: document.getElementById('coverBanner').textContent,
        fireClasses: document.getElementById('firepad').className,
        fireText: document.getElementById('firepad').textContent.trim(),
        prompt: document.getElementById('prompt').textContent,
        buttons: Array.from(document.querySelectorAll('button, [role="button"]')).map(e => e.textContent.trim())
      };
      // Attempt to fire while covered.
      T.tap('firepad');
      await wait(180);
      return cover;
    })()`);
    assert.equal(coverResult.bannerHidden, false, "COVER / RELOADING indicator should be visible");
    assert.equal(coverResult.bannerText.trim(), "COVER / RELOADING");
    assert.equal(coverResult.fireText, "FIRE");
    assert.match(coverResult.fireClasses, /\bcovered\b/);
    assert.match(coverResult.fireClasses, /\bdisabled\b/);
    assert.equal(coverResult.buttons.some((b) => /hide/i.test(b)), false);
    // Server-side proof: automatic down-cover released the physical pedal and
    // the covered tap produced no fire event.
    const outAfterCoverTap = serverOut;
    const pedalUpLines = outAfterCoverTap.split("\n").filter((l) => /\] P1 pedal up$/.test(l));
    assert.ok(pedalUpLines.length >= 1, "server did not release pedal on automatic cover");
    assert.equal(/\] P1 fire$/.test(outAfterCoverTap.split("\] P1 pedal up").pop()), false);

    // Raise back to the bottom/interior -> cover exits; FIRE works end-to-end.
    const fired = await evalValue(cdp, `(async () => {
      const T = window.__tc;
      const wait = (ms) => new Promise(r => setTimeout(r, ms));
      await T.hold(0.5, 0.5, 220, 30);
      await wait(90);
      const bannerHidden = document.getElementById('coverBanner').classList.contains('hidden');
      const classes = document.getElementById('firepad').className;
      T.tap('firepad');
      await wait(220);
      return {
        bannerHidden,
        classes,
        chipActive: document.getElementById('chipActive').textContent,
        aim: document.getElementById('aimreadout').textContent,
        prompt: document.getElementById('prompt').textContent,
        chipSensor: document.getElementById('chipSensor').textContent,
        chipCalib: document.getElementById('chipCalib').textContent
      };
    })()`);
    assert.equal(fired.bannerHidden, true, "cover should exit at/above bottom edge");
    assert.equal(/\bdisabled\b/.test(fired.classes), false, "FIRE pad still disabled after cover exit: " + fired.classes);
    assert.match(fired.chipActive, /ACTIVE/);
    assert.match(fired.aim, /x\s+0\.5/, "debug " + JSON.stringify(fired));
    assert.ok(/\] P1 fire$/m.test(serverOut), "server did not receive FIRE after leaving cover");
    // No manual HIDE control; physical pedal goes down in play, up in cover,
    // then down again when leaving cover, and FIRE occurs after pedal down.
    const outLines = serverOut.split("\n");
    assert.ok(outLines.some((l) => /\] P1 pedal down$/.test(l)));
    assert.ok(outLines.some((l) => /\] P1 pedal up$/.test(l)));
    const fireIdx = outLines.findIndex((l) => /\] P1 fire$/.test(l));
    const lastPedalDownIdx = outLines.reduce((acc, l, i) =>
      /\] P1 pedal down$/.test(l) ? i : acc, -1);
    assert.ok(fireIdx > lastPedalDownIdx, "FIRE must follow pedal down in play");
    assert.equal(outLines.some((l) => /\] P1 hide /.test(l)), false,
      "dry-run should log physical pedal events, not hide events");

    // No external resources were loaded by the page.
    const resources = await evalValue(cdp, `performance.getEntriesByType('resource').map(e => e.name)`);
    for (const name of resources) {
      assert.ok(name.startsWith(origin + "/"), "external resource loaded: " + name);
    }
    assert.ok(resources.some((n) => n === origin + "/aim.js"), "aim.js was not loaded as expected");
    assert.equal(/https?:\/\/(?!127\.0\.0\.1)/.test(resources.join(" ")), false);

    // Unpair returns to the pairing screen safely.
    await evalValue(cdp, `(() => { window.__tc.tap('btn-unpair'); return true; })()`);
    await waitFor(async () => await evalValue(cdp, `!document.getElementById('pairGate').classList.contains('hidden')`), 5000, "pairing screen after unpair");
    const afterUnpair = await evalValue(cdp, `({
      chipConn: document.getElementById('chipConn').textContent,
      title: document.getElementById('pairTitle').textContent,
      detail: document.getElementById('pairDetail').textContent,
      chipCalib: document.getElementById('chipCalib').textContent
    })`);
    assert.equal(afterUnpair.chipConn, "NOT PAIRED");
    assert.match(afterUnpair.title, /SCAN QR/);
    assert.equal(afterUnpair.chipCalib, "NOT CALIBRATED");
    // Token never appears in any UI text / DOM text after unpair.
    const bodyText = await evalValue(cdp, `document.body.innerText`);
    assert.equal(/#[A-Za-z0-9_-]{20,}/.test(bodyText), false, "token-like fragment leaked into page text");
  } finally {
    for (const fn of cleanups.reverse()) { try { fn(); } catch (e) {} }
    await sleep(200);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
});
