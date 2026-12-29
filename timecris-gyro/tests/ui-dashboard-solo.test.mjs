// Headless real-browser verification of the Mac dashboard Solo mode UI:
// one centered 4:3 calibration rectangle, one QR, live preview reticle,
// separately-highlighted requested calibration step, locked mode controls,
// and keyed/CSRF POST mode switching (no state changes via GET).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import http from "node:http";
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
  const res = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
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
function buildSoloHtml() {
  const py = path.join(ROOT, ".venv", "bin", "python");
  const code = [
    "import importlib.util",
    "spec = importlib.util.spec_from_file_location('pp', 'play-phones.py')",
    "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
    "print(m.build_dashboard_html(['https://example.invalid/#dummyred'], mode='solo', mode_locked=False))"
  ].join("\n");
  const res = spawnSync(py, ["-c", code], { cwd: ROOT, encoding: "utf8" });
  assert.equal(res.status, 0, "dashboard build failed: " + res.stderr);
  assert.match(res.stdout, /SOLO CALIBRATION/);
  return res.stdout;
}
function slot(side, opts) {
  return {
    player: side === "red" ? 1 : 2,
    side,
    paired: true,
    calibrated: !!opts.calibrated,
    fresh: false,
    ready: false,
    active: false,
    label: opts.label || "PAIRED — CALIBRATE ON PHONE",
    preview: opts.preview === undefined ? null : opts.preview,
    step: opts.step === undefined ? null : opts.step
  };
}

test("headless dashboard solo: one centered 4:3 box, live reticle, step highlight, mode lock, POST only", { timeout: 90000 }, async (t) => {
  const chrome = findChrome();
  if (!chrome) { t.skip("Chrome not available"); return; }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-dash-solo-"));
  let server = null, chromeProc = null, cdp = null;
  const posts = [];
  const gets = [];
  let modeResponse = { status: 409, body: { ok: false, error: "locked", message: "Mode locked" } };
  const state = {
    snap: {
      phase: "waiting", launched: false, mode: "solo", mode_locked: false,
      both_ready: false, gate_ms: 500, progress_ms: 0,
      slots: [slot("red", { preview: { x: 0.25, y: 0.3, approximate: true, age_ms: 0 }, step: 1 })]
    }
  };
  try {
    const html = buildSoloHtml();
    const port = await freePort();
    const key = "testkey";
    server = http.createServer((req, res) => {
      const u = new URL(req.url, "http://127.0.0.1");
      if (u.pathname === "/d/" + key + "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(html);
        return;
      }
      if (u.pathname === "/api/status") {
        if (u.searchParams.get("key") !== key) { res.writeHead(404); res.end("not found"); return; }
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify(state.snap));
        return;
      }
      if (u.pathname === "/api/mode") {
        if (u.searchParams.get("key") !== key) { res.writeHead(404); res.end("not found"); return; }
        if (req.method === "GET") {
          gets.push(req.url);
          res.writeHead(405, { "Content-Type": "text/plain" });
          res.end("method not allowed");
          return;
        }
        if (req.method === "POST") {
          let body = "";
          req.on("data", (c) => { body += c; });
          req.on("end", () => {
            posts.push({ url: req.url, headers: req.headers, body });
            res.writeHead(modeResponse.status, { "Content-Type": "application/json" });
            res.end(JSON.stringify(modeResponse.body));
          });
          return;
        }
      }
      res.writeHead(404); res.end("not found");
    });
    await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
    const dashUrl = `http://127.0.0.1:${port}/d/${key}/`;

    const debugPort = await freePort();
    const profile = path.join(tmp, "chrome-profile");
    chromeProc = spawn(chrome, [
      "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
      "--disable-background-networking", "--disable-component-update", "--disable-sync",
      "--metrics-recording-only", "--mute-audio",
      `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profile}`,
      "about:blank"
    ], { stdio: "ignore" });
    const target = await waitFor(async () => {
      try {
        const r = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
        if (!r.ok) return null;
        const list = await r.json();
        return list.find((x) => x.type === "page" && x.webSocketDebuggerUrl) || null;
      } catch (e) { return null; }
    }, 15000, "Chrome DevTools target");
    cdp = await connectCDP(target.webSocketDebuggerUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1280, height: 980, deviceScaleFactor: 1, mobile: false
    });
    await cdp.send("Page.navigate", { url: dashUrl });
    await waitFor(async () => await evalValue(cdp, `document.readyState === 'complete' && !!document.getElementById('sight-red') && document.getElementById('status-red').textContent.trim() === 'Calibrating' && document.getElementById('step-red').textContent.trim() === 'Aim at: Top left'`), 10000, "solo dashboard load");

    const initial = await evalValue(cdp, `(() => {
      const r = (sel) => { const e = document.querySelector(sel); const b = e.getBoundingClientRect(); return { x:b.x, y:b.y, w:b.width, h:b.height, right:b.right, bottom:b.bottom }; };
      const rect = document.querySelector('.rect.red');
      const rb = rect.getBoundingClientRect();
      const station = document.querySelector('.slot.red');
      const stb = station.getBoundingClientRect();
      const targetReq = document.querySelector('.target.requested');
      const sight = document.getElementById('sight-red');
      const sb = sight.getBoundingClientRect();
      return {
        qrs: document.querySelectorAll('.segno').length,
        redSlots: document.querySelectorAll('.slot.red').length,
        blueSlots: document.querySelectorAll('.slot.blue').length,
        redRects: document.querySelectorAll('.rect.red').length,
        blueRects: document.querySelectorAll('.rect.blue').length,
        vw: window.innerWidth, vh: window.innerHeight,
        scrollW: document.documentElement.scrollWidth,
        rect: { x: rb.x, y: rb.y, w: rb.width, h: rb.height },
        station: { x: stb.x, y: stb.y, w: stb.width, h: stb.height },
        centerX: stb.x + stb.width / 2,
        sightHidden: sight.classList.contains('hidden'),
        sightTag: document.getElementById('sightTag-red').textContent,
        hintHidden: document.getElementById('hint-red').classList.contains('hidden'),
        requested: Array.from(document.querySelectorAll('.target.requested')).map(e => e.className),
        done: Array.from(document.querySelectorAll('.target.done')).map(e => e.className),
        allTargets: document.querySelectorAll('.target').length,
        stepText: document.getElementById('step-red').textContent.trim(),
        stepCount: document.getElementById('stepCount-red').textContent.trim(),
        targetReqShadow: targetReq ? getComputedStyle(targetReq).boxShadow : '',
        sightDisplay: getComputedStyle(sight).display,
        phase: document.getElementById('phase').textContent.trim(),
        modeSoloActive: document.getElementById('mode-solo').classList.contains('active'),
        modeLinkedActive: document.getElementById('mode-linked').classList.contains('active'),
        modeDisabled: [document.getElementById('mode-solo').disabled, document.getElementById('mode-linked').disabled],
        help: document.querySelector('.help').textContent,
        bodyText: document.body.innerText
      };
    })()`);
    assert.equal(initial.qrs, 1, "solo dashboard must show one QR");
    assert.equal(initial.redSlots, 1);
    assert.equal(initial.blueSlots, 0);
    assert.equal(initial.redRects, 1);
    assert.equal(initial.blueRects, 0);
    const ratio = initial.rect.w / initial.rect.h;
    assert.ok(Math.abs(ratio - 4 / 3) < 0.03, "solo rectangle must be 4:3: " + ratio);
    assert.ok(Math.abs(initial.centerX - initial.vw / 2) < 3, "solo station must be centered: " + initial.centerX + " vs " + initial.vw / 2);
    assert.ok(initial.scrollW <= initial.vw, "dashboard overflows horizontally");
    assert.equal(initial.sightHidden, false, "live reticle must render in solo mode");
    assert.equal(initial.sightTag, "Approx. aim");
    assert.equal(initial.hintHidden, true, "hint hides when preview reticle is visible");
    assert.equal(initial.allTargets, 5);
    assert.equal(initial.requested.length, 1, "one requested target highlighted");
    assert.match(initial.requested[0], /\btl\b/);
    assert.equal(initial.done.length, 1, "completed center target subdued");
    assert.match(initial.done[0], /\bcenter\b/);
    assert.equal(initial.stepText, "Aim at: Top left");
    assert.equal(initial.stepCount, "2 / 5");
    assert.notEqual(initial.targetReqShadow, "none", "requested target highlight must be visible");
    assert.equal(initial.sightDisplay !== "none", true, "moving reticle distinct element");
    assert.match(initial.phase, /RED phone/);
    assert.equal(/BOTH/.test(initial.phase), false, "solo phase must not ask for both phones");
    assert.equal(initial.modeSoloActive, true);
    assert.equal(initial.modeLinkedActive, false);
    assert.deepEqual(initial.modeDisabled, [false, false]);
    assert.ok(initial.help.includes("single cabinet"));
    assert.equal(/both phone/i.test(initial.help), false, "solo help must not mention both phones");
    const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync("/tmp/tc2-dashboard-solo.png", Buffer.from(shot.data, "base64"));

    // Common Mac displays: QR and all five targets fit without scroll.
    for (const [w, h] of [[1440, 900], [1280, 800]]) {
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: w, height: h, deviceScaleFactor: 1, mobile: false
      });
      await sleep(120);
      const fit = await evalValue(cdp, `(() => {
        const box = (el) => { const b = el.getBoundingClientRect(); return { top:b.top, bottom:b.bottom, left:b.left, right:b.right }; };
        return {
          vw: innerWidth, vh: innerHeight,
          scrollW: document.documentElement.scrollWidth,
          qrs: Array.from(document.querySelectorAll('.segno')).map(box),
          targets: Array.from(document.querySelectorAll('.target')).map(box)
        };
      })()`);
      assert.ok(fit.scrollW <= w, `solo dashboard overflows horizontally at ${w}x${h}: ${fit.scrollW}`);
      assert.equal(fit.qrs.length, 1, `expected 1 QR at ${w}x${h}`);
      assert.equal(fit.targets.length, 5, `expected 5 targets at ${w}x${h}`);
      for (const r of fit.qrs.concat(fit.targets)) {
        assert.ok(r.top >= -0.5 && r.left >= -0.5 && r.right <= w + 0.5 && r.bottom <= h + 0.5,
          `QR/target clipped at ${w}x${h}: ${JSON.stringify(r)}`);
      }
    }
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1280, height: 980, deviceScaleFactor: 1, mobile: false
    });
    await sleep(120);

    // Clicking Linked sends a keyed CSRF-protected POST (never GET) and shows
    // the server error if locked; it must not mutate the page on GET.
    await evalValue(cdp, `document.getElementById('mode-linked').click(); true`);
    await waitFor(async () => posts.length === 1, 5000, "mode POST from dashboard");
    const post = posts[0];
    assert.equal(post.url, `/api/mode?key=${key}`);
    assert.equal(post.headers["x-tc2-dashboard"], "1");
    assert.match(post.headers["content-type"], /application\/json/);
    assert.deepEqual(JSON.parse(post.body), { mode: "linked" });
    assert.equal(gets.length, 0, "dashboard mode control must never use GET for state changes");
    await waitFor(async () => await evalValue(cdp, `/locked/i.test(document.getElementById('modeStatus').textContent)`), 4000, "locked error message in UI");

    // Launcher validation failures are explained and keep the selected mode.
    modeResponse = { status: 400, body: { ok: false, error: "launcher", message: "Solo launcher is not executable: /tmp/play-solo.sh" } };
    await waitFor(async () => await evalValue(cdp, `!document.getElementById('mode-linked').disabled`), 3000, "mode controls re-enabled after error");
    await evalValue(cdp, `document.getElementById('mode-linked').click(); true`);
    await waitFor(async () => posts.length === 2, 5000, "second mode POST");
    await waitFor(async () => await evalValue(cdp, `/not executable/i.test(document.getElementById('modeStatus').textContent)`), 4000, "launcher failure message in UI");
    assert.equal(await evalValue(cdp, `document.getElementById('mode-solo').classList.contains('active')`), true,
      "failed mode switch must keep the current mode");

    // Locked/playing status disables both mode controls and clears preview.
    state.snap = {
      phase: "playing", launched: true, mode: "solo", mode_locked: true,
      both_ready: false, gate_ms: 500, progress_ms: 0,
      slots: [slot("red", { calibrated: true, label: "PLAYING", preview: null, step: 2 })]
    };
    await waitFor(async () => await evalValue(cdp, `document.getElementById('phase').textContent.includes('PLAYING')`), 4000, "playing phase");
    const locked = await evalValue(cdp, `(() => ({
      soloDisabled: document.getElementById('mode-solo').disabled,
      linkedDisabled: document.getElementById('mode-linked').disabled,
      note: document.getElementById('modeNote').textContent,
      requested: Array.from(document.querySelectorAll('.target.requested')).map(e => e.className),
      doneCount: document.querySelectorAll('.target.done').length,
      stepText: document.getElementById('step-red').textContent.trim(),
      stepCount: document.getElementById('stepCount-red').textContent.trim(),
      sightHidden: document.getElementById('sight-red').classList.contains('hidden'),
      hintHidden: document.getElementById('hint-red').classList.contains('hidden')
    }))()`);
    assert.equal(locked.soloDisabled, true);
    assert.equal(locked.linkedDisabled, true);
    assert.match(locked.note, /Mode locked/);
    assert.equal(locked.requested.length, 1);
    assert.match(locked.requested[0], /\btr\b/);
    assert.equal(locked.doneCount, 2);
    assert.equal(locked.stepText, "Aim at: Top right");
    assert.equal(locked.stepCount, "3 / 5");
    assert.equal(locked.sightHidden, true);
    assert.equal(locked.hintHidden, true);
  } finally {
    try { if (cdp) cdp.close(); } catch (e) {}
    try { if (chromeProc) chromeProc.kill("SIGKILL"); } catch (e) {}
    await new Promise((resolve) => { if (server) server.close(resolve); else resolve(); });
    await sleep(150);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
});
