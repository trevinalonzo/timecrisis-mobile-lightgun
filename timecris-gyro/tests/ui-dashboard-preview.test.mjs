// Headless real-browser verification of the Mac dashboard rough live aim
// marker. Uses MOCK loopback status (not a live phone session, no tunnel, no
// MAME, no pairing token). Real dashboard HTML is built by play-phones.py and
// served by a tiny mock HTTP server; pauses/updates are controlled in memory.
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
const SHOT_DIR = path.join(ROOT, "docs");
const SHOT_LIVE = path.join(SHOT_DIR, "aim-preview-dashboard.png");
const SHOT_STALE = path.join(SHOT_DIR, "aim-preview-stale.png");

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

function buildDashboardHtml() {
  const py = path.join(ROOT, ".venv", "bin", "python");
  assert.ok(fs.existsSync(py), ".venv python required");
  const code = [
    "import importlib.util, json, sys",
    "spec = importlib.util.spec_from_file_location('pp', 'play-phones.py')",
    "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
    "print(m.build_dashboard_html(['https://example.invalid/#dummyred', 'https://example.invalid/#dummyblue']))"
  ].join("\n");
  const res = spawnSync(py, ["-c", code], { cwd: ROOT, encoding: "utf8" });
  assert.equal(res.status, 0, "dashboard build failed: " + res.stderr);
  assert.match(res.stdout, /TIME CRISIS II/);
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
    label: opts.label || (opts.calibrated ? "CALIBRATED — READY (BOTH)" : "PAIRED — CALIBRATE ON PHONE"),
    preview: opts.preview === undefined ? null : opts.preview
  };
}

test("headless dashboard: both boxes move distinct approximate/calibrated reticles and clear on stale/dropout", { timeout: 90000 }, async (t) => {
  const chrome = findChrome();
  if (!chrome) { t.skip("Chrome not available"); return; }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-dash-preview-"));
  let server = null, chromeProc = null, cdp = null;
  const state = {
    delayHang: false,
    requests: 0,
    concurrent: 0,
    maxConcurrent: 0,
    snap: {
      phase: "waiting", launched: false, both_ready: false, gate_ms: 500, progress_ms: 0,
      slots: [
        slot("red", { preview: null }),
        slot("blue", { preview: null })
      ]
    }
  };
  try {
    const html = buildDashboardHtml();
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
        if (state.delayHang) return; // never answer -> exercises client timeout/watchdog
        state.requests++;
        state.concurrent++;
        state.maxConcurrent = Math.max(state.maxConcurrent, state.concurrent);
        setTimeout(() => {
          state.concurrent--;
          if (res.writableEnded) return;
          res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          res.end(JSON.stringify(state.snap));
        }, 5);
        return;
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
    await waitFor(async () => await evalValue(cdp, `document.readyState === 'complete' && !!document.getElementById('sight-red')`), 10000, "dashboard load");

    // Initial: both boxes render hint before CENTER, markers hidden, QRs and
    // static target geometry intact.
    const initial = await evalValue(cdp, `(() => {
      const r = (sel) => { const e = document.querySelector(sel); const b = e.getBoundingClientRect(); return {x:b.x,y:b.y,w:b.width,h:b.height}; };
      return {
        hints: ['red','blue'].map(s => ({
          text: document.getElementById('hint-' + s).textContent.trim(),
          hidden: document.getElementById('hint-' + s).classList.contains('hidden')
        })),
        sightsHidden: ['red','blue'].map(s => document.getElementById('sight-' + s).classList.contains('hidden')),
        qrs: document.querySelectorAll('.segno').length,
        rectRed: (() => { const e = document.querySelector('.rect.red'); const b = e.getBoundingClientRect(); return {x:b.x,y:b.y,w:b.width,h:b.height, cl:e.clientLeft, ct:e.clientTop, cw:e.clientWidth, ch:e.clientHeight}; })(),
        rectBlue: r('.rect.blue'),
        centerRed: r('.rect.red .target.center'), tlRed: r('.rect.red .target.tl'),
        trRed: r('.rect.red .target.tr'), brRed: r('.rect.red .target.br'), blRed: r('.rect.red .target.bl')
      };
    })()`);
    assert.equal(initial.qrs, 2, "both QR SVGs must remain");
    for (const h of initial.hints) {
      assert.equal(h.text, "Aim phone at the glowing ring; diamond = rough preview only");
      assert.equal(h.hidden, false, "hint must be visible before CENTER");
    }
    assert.deepEqual(initial.sightsHidden, [true, true]);
    const ratio = initial.rectRed.w / initial.rectRed.h;
    assert.ok(Math.abs(ratio - 4 / 3) < 0.03, "4:3 rectangle ratio changed: " + ratio);
    // Targets still sit at true center and true corners of the rect content
    // box (inside the 6 px border, where the original CSS placed them).
    const rc = initial.rectRed;
    const cLeft = rc.x + rc.cl, cTop = rc.y + rc.ct;
    const cRight = cLeft + rc.cw, cBottom = cTop + rc.ch;
    const centerOf = (b) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
    assert.ok(Math.abs(centerOf(initial.centerRed).x - (cLeft + rc.cw / 2)) < 2, "CENTER target moved");
    assert.ok(Math.abs(centerOf(initial.centerRed).y - (cTop + rc.ch / 2)) < 2, "CENTER target moved");
    assert.ok(Math.abs(centerOf(initial.tlRed).x - cLeft) < 2 &&
      Math.abs(centerOf(initial.tlRed).y - cTop) < 2, "TL target moved off corner");
    assert.ok(Math.abs(centerOf(initial.trRed).x - cRight) < 2 &&
      Math.abs(centerOf(initial.trRed).y - cTop) < 2, "TR target moved off corner");
    assert.ok(Math.abs(centerOf(initial.brRed).x - cRight) < 2 &&
      Math.abs(centerOf(initial.brRed).y - cBottom) < 2, "BR target moved off corner");
    assert.ok(Math.abs(centerOf(initial.blRed).x - cLeft) < 2 &&
      Math.abs(centerOf(initial.blRed).y - cBottom) < 2, "BL target moved off corner");

    // Common Mac displays: both QRs and all five targets per box fit without scroll.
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
      assert.ok(fit.scrollW <= w, `linked dashboard overflows horizontally at ${w}x${h}: ${fit.scrollW}`);
      assert.equal(fit.qrs.length, 2, `expected 2 QRs at ${w}x${h}`);
      assert.equal(fit.targets.length, 10, `expected 10 targets at ${w}x${h}`);
      for (const r of fit.qrs.concat(fit.targets)) {
        assert.ok(r.top >= -0.5 && r.left >= -0.5 && r.right <= w + 0.5 && r.bottom <= h + 0.5,
          `QR/target clipped at ${w}x${h}: ${JSON.stringify(r)}`);
      }
    }
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1280, height: 980, deviceScaleFactor: 1, mobile: false
    });
    await sleep(120);

    const markerInfo = (side) => `(() => {
      const rect = document.querySelector('.rect.${side}');
      const rb = rect.getBoundingClientRect();
      const left = rb.left + rect.clientLeft, top = rb.top + rect.clientTop;
      const ring = document.querySelector('#sight-${side} .sightRing').getBoundingClientRect();
      const m = document.getElementById('sight-${side}');
      const hint = document.getElementById('hint-${side}');
      return {
        hidden: m.classList.contains('hidden'),
        hintHidden: hint.classList.contains('hidden'),
        tag: document.getElementById('sightTag-${side}').textContent,
        x: (ring.left + ring.width / 2 - left) / rect.clientWidth,
        y: (ring.top + ring.height / 2 - top) / rect.clientHeight,
        aria: m.getAttribute('aria-label') || ''
      };
    })()`;

    // Phase 1: approximate moving distinct targets in BOTH boxes.
    state.snap.slots = [
      slot("red", { preview: { x: 0.25, y: 0.3, approximate: true, age_ms: 0 } }),
      slot("blue", { preview: { x: 0.75, y: 0.7, approximate: true, age_ms: 0 } })
    ];
    await waitFor(async () => {
      const a = await evalValue(cdp, markerInfo("red"));
      return !a.hidden && Math.abs(a.x - 0.25) < 0.02 && Math.abs(a.y - 0.3) < 0.02;
    }, 4000, "red approximate marker");
    await waitFor(async () => {
      const b = await evalValue(cdp, markerInfo("blue"));
      return !b.hidden && Math.abs(b.x - 0.75) < 0.02 && Math.abs(b.y - 0.7) < 0.02;
    }, 4000, "blue approximate marker");
    let red = await evalValue(cdp, markerInfo("red"));
    let blue = await evalValue(cdp, markerInfo("blue"));
    assert.equal(red.tag, "Approx. aim");
    assert.equal(blue.tag, "Approx. aim");
    assert.equal(red.hintHidden, true);
    assert.equal(blue.hintHidden, true);
    assert.match(red.aria, /RED P1.*approx\. aim/);
    assert.match(blue.aria, /BLUE P2.*approx\. aim/);
    assert.ok(blue.x - red.x > 0.4 && blue.y - red.y > 0.3, "targets must be distinct");

    // Move both targets; markers follow smoothly in their own rectangles.
    state.snap.slots = [
      slot("red", { preview: { x: 0.2, y: 0.4, approximate: true, age_ms: 0 } }),
      slot("blue", { preview: { x: 0.8, y: 0.6, approximate: true, age_ms: 0 } })
    ];
    await waitFor(async () => {
      const a = await evalValue(cdp, markerInfo("red"));
      const b = await evalValue(cdp, markerInfo("blue"));
      return Math.abs(a.x - 0.2) < 0.02 && Math.abs(a.y - 0.4) < 0.02 &&
        Math.abs(b.x - 0.8) < 0.02 && Math.abs(b.y - 0.6) < 0.02;
    }, 4000, "moved markers");
    await sleep(120);
    const shotLive = await cdp.send("Page.captureScreenshot", { format: "png" });
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    fs.writeFileSync(SHOT_LIVE, Buffer.from(shotLive.data, "base64"));

    // Responsive repaint: smaller viewport keeps proportional mapping inside rect.
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1040, height: 820, deviceScaleFactor: 1, mobile: false
    });
    await sleep(150);
    await waitFor(async () => {
      const a = await evalValue(cdp, markerInfo("red"));
      const b = await evalValue(cdp, markerInfo("blue"));
      return Math.abs(a.x - 0.2) < 0.02 && Math.abs(a.y - 0.4) < 0.02 &&
        Math.abs(b.x - 0.8) < 0.02 && Math.abs(b.y - 0.6) < 0.02;
    }, 3000, "responsive markers after resize");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1280, height: 980, deviceScaleFactor: 1, mobile: false
    });

    // Phase 2: calibrated -> actual Aim coords label (no longer Approx. aim).
    state.snap.slots = [
      slot("red", { calibrated: true, preview: { x: 0.35, y: 0.55, approximate: false, age_ms: 0 } }),
      slot("blue", { calibrated: true, preview: { x: 0.65, y: 0.45, approximate: false, age_ms: 0 } })
    ];
    await waitFor(async () => {
      const a = await evalValue(cdp, markerInfo("red"));
      const b = await evalValue(cdp, markerInfo("blue"));
      return !a.hidden && !b.hidden && a.tag === "Aim" && b.tag === "Aim" &&
        Math.abs(a.x - 0.35) < 0.02 && Math.abs(b.x - 0.65) < 0.02;
    }, 4000, "calibrated Aim markers");

    // Phase 3: stale/dropout clearing. Red gets null preview; blue reports an
    // over-age preview (>350 ms) which the dashboard must hide.
    state.snap.slots = [
      slot("red", { calibrated: true, preview: null }),
      slot("blue", { calibrated: true, preview: { x: 0.65, y: 0.45, approximate: false, age_ms: 430 } })
    ];
    await waitFor(async () => {
      const a = await evalValue(cdp, markerInfo("red"));
      const b = await evalValue(cdp, markerInfo("blue"));
      return a.hidden && b.hidden;
    }, 1500, "stale marker clear");
    const shotStale = await cdp.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(SHOT_STALE, Buffer.from(shotStale.data, "base64"));

    // Hung status endpoint: watchdog/abort clears markers within ~500 ms.
    state.snap.slots = [
      slot("red", { preview: { x: 0.3, y: 0.3, approximate: true, age_ms: 0 } }),
      slot("blue", { preview: { x: 0.7, y: 0.7, approximate: true, age_ms: 0 } })
    ];
    await waitFor(async () => {
      const a = await evalValue(cdp, markerInfo("red"));
      const b = await evalValue(cdp, markerInfo("blue"));
      return !a.hidden && !b.hidden;
    }, 3000, "markers before dropout");
    state.delayHang = true;
    const t0 = Date.now();
    await waitFor(async () => {
      const a = await evalValue(cdp, markerInfo("red"));
      const b = await evalValue(cdp, markerInfo("blue"));
      return a.hidden && b.hidden;
    }, 1500, "markers hidden on status dropout");
    const hideMs = Date.now() - t0;
    assert.ok(hideMs <= 700, "stale/dropout hide too slow: " + hideMs + " ms");
    // Non-overlapping polls: only one status request in flight at a time.
    assert.equal(state.maxConcurrent, 1, "status polls overlapped: " + state.maxConcurrent);
    assert.ok(state.requests >= 5, "poll loop did not run: " + state.requests);
    // Recovery after status returns.
    state.delayHang = false;
    await waitFor(async () => {
      const a = await evalValue(cdp, markerInfo("red"));
      return !a.hidden;
    }, 3000, "markers after recovery");
  } finally {
    try { if (cdp) cdp.close(); } catch (e) {}
    try { if (chromeProc) chromeProc.kill("SIGKILL"); } catch (e) {}
    await new Promise((resolve) => { if (server) server.close(resolve); else resolve(); });
    await sleep(150);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
});
