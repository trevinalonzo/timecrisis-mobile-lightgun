// Real-browser regression: iOS-like motion permission gate must be a semantic
// button whose native click/tap calls DeviceOrientationEvent.requestPermission()
// synchronously with trusted user activation. Uses headless Chrome + CDP
// trusted touch events, a mocked permission API that rejects without activation,
// and real static/index.html + static/aim.js served over loopback HTTPS/WSS.
// Pairing tokens are kept only in memory and never printed.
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

const MOCK_SOURCE = `(() => {
  const mode = new URLSearchParams(location.search).get("mode") || "granted";
  window.__permCalls = [];
  window.__permMode = mode;
  window.__lastPointerDown = null;
  window.addEventListener("pointerdown", (e) => {
    window.__lastPointerDown = { target: e.target && e.target.id, defaultPrevented: e.defaultPrevented };
  });
  class MockDeviceOrientationEvent extends Event {
    constructor(type, init) { super(type, init); }
  }
  MockDeviceOrientationEvent.requestPermission = function () {
    const active = !!(navigator.userActivation && navigator.userActivation.isActive);
    window.__permCalls.push({ active });
    if (window.__permMode === "denied") return Promise.resolve("denied");
    if (window.__permMode === "reject") {
      const err = new Error("permission blocked");
      err.name = "SecurityError";
      return Promise.reject(err);
    }
    if (window.__permMode === "throw") {
      const err = new Error("sync permission failure");
      err.name = "NotAllowedError";
      throw err;
    }
    if (window.__permMode === "pending") {
      return new Promise((resolve) => { window.__resolvePerm = resolve; });
    }
    return Promise.resolve("granted");
  };
  window.DeviceOrientationEvent = MockDeviceOrientationEvent;
  if (mode === "insecure") {
    try { Object.defineProperty(window, "isSecureContext", { get: () => false }); } catch (e) {}
  }
})();`;

async function tapButton(cdp, selector) {
  const pt = await evalValue(cdp, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: pt.x, y: pt.y, id: 1, radiusX: 2, radiusY: 2, force: 1 }]
  });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

test("iOS-like motion gate: trusted touch activation, pending/denied/insecure/rejected/no-data guidance", { timeout: 90000 }, async (t) => {
  const chrome = findChrome();
  if (!chrome) { t.skip("Chrome not available"); return; }
  const openssl = spawnSync("openssl", ["version"], { encoding: "utf8" });
  if (openssl.status !== 0) { t.skip("openssl not available"); return; }
  const py = path.join(ROOT, ".venv", "bin", "python");
  if (!fs.existsSync(py)) { t.skip(".venv python not available"); return; }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-gyro-motion-"));
  const cert = path.join(tmp, "cert.pem");
  const key = path.join(tmp, "key.pem");
  let serverProc = null, chromeProc = null, cdp = null;
  let serverOut = "";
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
    cleanups.push(() => { try { serverProc.kill("SIGTERM"); } catch (e) {} });

    const match = await waitFor(() => {
      const m = serverOut.match(/Phone URL: (https:\/\/127\.0\.0\.1:(\d+)\/#[A-Za-z0-9_-]+)/);
      return m ? { url: m[1] } : null;
    }, 15000, "server startup URL");
    const pageUrl = match.url;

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
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 390, height: 844, deviceScaleFactor: 3, mobile: true
    });
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: MOCK_SOURCE });

    async function loadMode(mode) {
      await cdp.send("Page.navigate", { url: "about:blank" });
      await sleep(500);
      const u = new URL(pageUrl);
      u.search = "?mode=" + encodeURIComponent(mode);
      await cdp.send("Page.navigate", { url: u.toString() });
      await waitFor(async () => await evalValue(cdp,
        `(document.readyState === 'complete' && !!document.getElementById('gateBadge') && !!document.getElementById('chipConn'))`),
        15000, "page load " + mode);
      await cdp.send("Page.bringToFront");
      await waitFor(async () => (await evalValue(cdp, `document.getElementById('chipConn').textContent`)) === "CONNECTED",
        15000, "WSS pairing " + mode);
      await waitFor(async () => await evalValue(cdp,
        `!document.getElementById('motionGate').classList.contains('hidden')`),
        5000, "visible motion gate " + mode);
    }

    const gateState = () => evalValue(cdp, `(() => {
      const b = document.getElementById('gateBadge');
      const r = b.getBoundingClientRect();
      return {
        tag: b.tagName, type: b.type || '', text: b.textContent.trim(), disabled: !!b.disabled,
        ariaBusy: b.getAttribute('aria-busy') || '',
        gateHidden: document.getElementById('motionGate').classList.contains('hidden'),
        title: document.getElementById('gateTitle').textContent.trim(),
        hint: document.getElementById('gateHint').textContent.trim(),
        badge: b.textContent.trim(),
        rect: { w: r.width, h: r.height },
        calls: window.__permCalls.slice(),
        lastPointer: window.__lastPointerDown,
        sensorWarn: document.getElementById('sensorWarn').textContent.trim(),
        sensorWarnHidden: document.getElementById('sensorWarn').classList.contains('hidden'),
        chipSensor: document.getElementById('chipSensor').textContent.trim()
      };
    })()`);

    // --- A: pending -> granted -> no-data -> trusted retry -> readings ---
    await loadMode("pending");
    const initial = await gateState();
    assert.equal(initial.tag, "BUTTON", "gate badge must be a real semantic button");
    assert.equal(initial.type, "button");
    assert.equal(initial.gateHidden, false);
    assert.equal(initial.disabled, false);
    assert.ok(initial.rect.w >= 120 && initial.rect.h >= 44, "gate button too small: " + JSON.stringify(initial.rect));
    assert.equal(initial.calls.length, 0, "permission must not be requested before tap");

    await tapButton(cdp, "#gateBadge");
    await waitFor(async () => (await gateState()).calls.length === 1, 5000, "requestPermission call");
    const pending = await gateState();
    assert.equal(pending.calls[0].active, true, "requestPermission must run during trusted user activation");
    assert.equal(pending.lastPointer && pending.lastPointer.defaultPrevented, false,
      "pointerdown on gate must not be defaultPrevented");
    assert.equal(pending.lastPointer && pending.lastPointer.target, "gateBadge");
    assert.match(pending.title, /MOTION PERMISSION/);
    assert.match(pending.badge, /WAITING FOR PERMISSION/);
    assert.equal(pending.disabled, true, "pending gate button disabled while prompt is open");
    assert.equal(pending.ariaBusy, "true");
    assert.match(pending.hint, /rescan the QR/i);
    assert.equal(/reload/i.test(pending.hint), true);
    assert.match(pending.hint, /pairing token/i);

    await evalValue(cdp, `window.__resolvePerm('granted'); true`);
    await waitFor(async () => (await gateState()).gateHidden, 5000, "gate hidden after grant");
    await waitFor(async () => { const s = await gateState(); return s.chipSensor !== "SENSOR OFF"; }, 5000, "sensor enabled after grant");

    await waitFor(async () => {
      const s = await gateState();
      return !s.gateHidden && s.title === "NO MOTION DATA";
    }, 6000, "no-data gate retry guidance");
    const noData = await gateState();
    assert.equal(noData.disabled, false, "no-data retry must be tappable");
    assert.match(noData.badge, /RETRY MOTION/);
    assert.match(noData.hint, /rescan the QR from the Mac dashboard/i);
    assert.match(noData.hint, /reloading this page alone loses the pairing token/i);
    assert.equal(/Reload the page/i.test(noData.hint), false, "do not tell users to reload (token stripped)");
    assert.equal(noData.sensorWarnHidden, false);
    assert.match(noData.sensorWarn, /rescan the QR from the Mac dashboard/i);
    assert.equal(/reload and tap/i.test(noData.sensorWarn), false);

    await evalValue(cdp, `window.__permMode = "granted"; true`);
    await tapButton(cdp, "#gateBadge");
    await waitFor(async () => (await gateState()).calls.length === 2, 5000, "retry requestPermission call");
    const retry = await gateState();
    assert.equal(retry.calls[1].active, true, "retry must also be a trusted tap");
    await waitFor(async () => (await gateState()).gateHidden, 5000, "gate hidden after retry");
    await evalValue(cdp, `(() => {
      const ev = new Event('deviceorientation');
      Object.defineProperty(ev, 'alpha', { value: 10 });
      Object.defineProperty(ev, 'beta', { value: 20 });
      Object.defineProperty(ev, 'gamma', { value: 30 });
      window.dispatchEvent(ev);
      return true;
    })()`);
    await sleep(3300);
    const afterData = await gateState();
    assert.equal(afterData.gateHidden, true, "orientation readings must clear the no-data state");

    // --- B: denied guidance + retry ---
    await loadMode("denied");
    await tapButton(cdp, "#gateBadge");
    await waitFor(async () => (await gateState()).calls.length === 1, 5000, "denied call");
    await waitFor(async () => /MOTION PERMISSION DENIED/.test((await gateState()).title), 5000, "denied title");
    const denied = await gateState();
    assert.equal(denied.calls[0].active, true);
    assert.equal(denied.disabled, false);
    assert.match(denied.hint, /rescan the QR from the Mac dashboard/i);
    assert.match(denied.hint, /pairing token/i);
    assert.equal(/Reload the page/i.test(denied.hint), false);

    await evalValue(cdp, `window.__permMode = "granted"; true`);
    await tapButton(cdp, "#gateBadge");
    await waitFor(async () => (await gateState()).calls.length === 2, 5000, "denied retry call");
    await waitFor(async () => (await gateState()).gateHidden, 5000, "gate hidden after denied retry");
    assert.equal((await gateState()).calls[1].active, true);

    // --- C: rejected promise name + synchronous throw name, then retry ---
    await loadMode("reject");
    await tapButton(cdp, "#gateBadge");
    await waitFor(async () => /MOTION PERMISSION REJECTED/.test((await gateState()).title), 5000, "rejected title");
    const rejected = await gateState();
    assert.equal(rejected.calls[0].active, true);
    assert.match(rejected.title, /SecurityError/);
    assert.match(rejected.hint, /SecurityError/);
    assert.match(rejected.hint, /rescan the QR from the Mac dashboard/i);
    assert.equal(rejected.disabled, false);

    await evalValue(cdp, `window.__permMode = "throw"; true`);
    await tapButton(cdp, "#gateBadge");
    await waitFor(async () => (await gateState()).calls.length === 2, 5000, "sync throw call");
    await waitFor(async () => /NotAllowedError/.test((await gateState()).title), 5000, "sync throw title");
    assert.equal((await gateState()).calls[1].active, true);

    await evalValue(cdp, `window.__permMode = "granted"; true`);
    await tapButton(cdp, "#gateBadge");
    await waitFor(async () => (await gateState()).gateHidden, 5000, "gate hidden after rejected retry");

    // --- D: insecure context guidance ---
    await loadMode("insecure");
    const insecureBefore = await evalValue(cdp, `window.isSecureContext`);
    assert.equal(insecureBefore, false, "mock insecure context active");
    await tapButton(cdp, "#gateBadge");
    await waitFor(async () => (await gateState()).title === "HTTPS REQUIRED", 5000, "insecure title");
    const insecure = await gateState();
    assert.equal(insecure.calls.length, 0, "insecure context must not call requestPermission");
    assert.equal(insecure.disabled, true);
    assert.match(insecure.badge, /HTTPS REQUIRED/);
    assert.match(insecure.hint, /rescan the QR/i);
  } finally {
    // Ensure no server/browser process leaks even on assertion failure.
    for (const fn of cleanups.reverse()) { try { fn(); } catch (e) {} }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
});
