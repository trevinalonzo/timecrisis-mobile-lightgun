// Headless real-browser verification of the Mac calibration portal design:
// instrument-style layout, reserved geometry (no jumps/DOM churn), real ready
// counts, waiting/partner/stale/offline feedback, locked mode, 5 ring targets
// at true center/corners, preview tag edge clamping, solo alignment, window
// fit at requested Mac viewports, narrow fallback, reduced motion and copy.
// Uses mock loopback status only: no live session, tunnel, launcher or token.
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
const RED_URL = "https://demo-tunnel-0123456789abcdef.ngrok-free.app/#dummy-red-AAAAAAAA1111BBBB2222";
const BLUE_URL = "https://demo-tunnel-0123456789abcdef.ngrok-free.app/#dummy-blue-CCCC3333DDDD4444";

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
function buildDashboard(mode, opts = {}) {
  const py = path.join(ROOT, ".venv", "bin", "python");
  assert.ok(fs.existsSync(py), ".venv python required");
  const code = [
    "import importlib.util",
    "spec = importlib.util.spec_from_file_location('pp', 'play-phones.py')",
    "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
    `urls = ${JSON.stringify(mode === "solo" ? [RED_URL] : [RED_URL, BLUE_URL])}`,
    `pub = ${opts.publicOrigin ? JSON.stringify(opts.publicOrigin) : "None"}`,
    `print(m.build_dashboard_html(urls, mode=${JSON.stringify(mode)}, mode_locked=${opts.locked ? "True" : "False"}, public_origin=pub))`
  ].join("\n");
  const res = spawnSync(py, ["-c", code], { cwd: ROOT, encoding: "utf8" });
  assert.equal(res.status, 0, "dashboard build failed: " + res.stderr);
  return res.stdout;
}
function slot(side, opts = {}) {
  return {
    player: side === "red" ? 1 : 2,
    side,
    paired: !!opts.paired,
    calibrated: !!opts.calibrated,
    fresh: !!opts.fresh,
    ready: !!opts.ready,
    active: !!opts.active,
    label: opts.label || "",
    preview: opts.preview === undefined ? null : opts.preview,
    step: opts.step === undefined ? null : opts.step
  };
}

const STATES = {
  linked_waiting: {
    phase: "waiting", launched: false, mode: "linked", mode_locked: false,
    both_ready: false, gate_ms: 500, progress_ms: 0,
    slots: [slot("red"), slot("blue")]
  },
  linked_preview: {
    phase: "waiting", launched: false, mode: "linked", mode_locked: false,
    both_ready: false, gate_ms: 500, progress_ms: 0,
    slots: [
      slot("red", {
        paired: true, fresh: true, step: 1,
        preview: { x: 0.25, y: 0.3, approximate: true, age_ms: 0 }
      }),
      slot("blue")
    ]
  },
  linked_one_ready: {
    phase: "waiting", launched: false, mode: "linked", mode_locked: true,
    both_ready: false, gate_ms: 500, progress_ms: 0,
    slots: [
      slot("red", {
        paired: true, calibrated: true, fresh: true, ready: true,
        preview: { x: 0.35, y: 0.55, approximate: false, age_ms: 0 }
      }),
      slot("blue", {
        paired: true, fresh: true, step: 4,
        preview: { x: 0.75, y: 0.45, approximate: true, age_ms: 0 }
      })
    ]
  },
  linked_both_ready: {
    phase: "waiting", launched: false, mode: "linked", mode_locked: true,
    both_ready: true, gate_ms: 500, progress_ms: 340,
    slots: [
      slot("red", { paired: true, calibrated: true, fresh: true, ready: true }),
      slot("blue", { paired: true, calibrated: true, fresh: true, ready: true })
    ]
  },
  solo_ready: {
    phase: "waiting", launched: false, mode: "solo", mode_locked: true,
    both_ready: true, gate_ms: 500, progress_ms: 200,
    slots: [slot("red", {
      paired: true, calibrated: true, fresh: true, ready: true,
      preview: { x: 0.42, y: 0.58, approximate: false, age_ms: 0 }
    })]
  },
  solo_calibrating: {
    phase: "waiting", launched: false, mode: "solo", mode_locked: true,
    both_ready: false, gate_ms: 500, progress_ms: 0,
    slots: [slot("red", {
      paired: true, fresh: true, step: 0,
      preview: { x: 0.5, y: 0.5, approximate: true, age_ms: 0 }
    })]
  },
  solo_playing: {
    phase: "playing", launched: true, mode: "solo", mode_locked: true,
    both_ready: false, gate_ms: 500, progress_ms: 0,
    slots: [slot("red", { paired: true, calibrated: true, fresh: true, ready: true, active: true })]
  },
  solo_stale: {
    phase: "waiting", launched: false, mode: "solo", mode_locked: true,
    both_ready: false, gate_ms: 500, progress_ms: 0,
    slots: [slot("red", { paired: true, calibrated: true, fresh: false })]
  }
};

test("dashboard template copy: local vs tunnel guidance and no external deps", () => {
  const local = buildDashboard("linked");
  const tunnel = buildDashboard("linked", { publicOrigin: "https://demo-tunnel-0123456789abcdef.ngrok-free.app" });
  assert.match(local, /<title>TIME CRISIS II — TWO-PHONE CALIBRATION<\/title>/);
  assert.match(local, /Same Wi-Fi · local HTTPS/);
  assert.match(local, /same Wi-Fi as this Mac/);
  assert.match(local, /warns about the local certificate/);
  assert.doesNotMatch(local, /works on any network/);
  assert.doesNotMatch(local, /accept the local certificate/);
  assert.doesNotMatch(local, /Scan with the phone's camera/);
  assert.match(local, /RED P1 link/);
  assert.match(tunnel, /Tunnel link · works on any network/);
  assert.match(tunnel, /works on any network/);
  assert.match(tunnel, /ngrok shows a warning page/);
  assert.doesNotMatch(tunnel, /same Wi-Fi/i);
  assert.doesNotMatch(tunnel, /local certificate/);
  // Solo copy is single-cabinet only and never mentions both phones.
  const solo = buildDashboard("solo");
  assert.match(solo, /<title>TIME CRISIS II — SOLO CALIBRATION<\/title>/);
  assert.match(solo, /single cabinet/);
  assert.doesNotMatch(solo, /both phone/i);
  // No external dependencies, no letters inside field targets (sr-only only).
  for (const html of [local, tunnel, solo]) {
    assert.doesNotMatch(html, /<script[^>]+src=/i);
    assert.doesNotMatch(html, /<link[^>]+href=/i);
    assert.doesNotMatch(html, /@import/i);
    assert.doesNotMatch(html, /url\(\s*["']?https?:/i);
    assert.match(html, /:focus-visible/);
    assert.match(html, /prefers-reduced-motion/);
    assert.match(html, /class="mark"/);
    assert.match(html, /Time Crisis II/);
    assert.match(html, /Calibration/);
    assert.match(html, /class="modebtn[^"]*" id="mode-solo"/);
    assert.match(html, /class="modebtn[^"]*" id="mode-linked"/);
    assert.match(html, /<span class="sr-only">CENTER<\/span>/);
    assert.doesNotMatch(html, /innerHTML/);
  }
});

test("headless dashboard design: states, viewports, edge preview, disconnect, solo alignment, reduced motion", { timeout: 90000 }, async (t) => {
  const chrome = findChrome();
  if (!chrome) { t.skip("Chrome not available"); return; }
  const linkedHtml = buildDashboard("linked");
  const soloHtml = buildDashboard("solo", { locked: true });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-dash-design-"));
  let server = null, chromeProc = null, cdp = null;
  const state = { snap: STATES.linked_waiting, drop: false, hang: false, requests: 0, failRequests: 0 };
  try {
    const port = await freePort();
    const key = "testkey";
    server = http.createServer((req, res) => {
      const u = new URL(req.url, "http://127.0.0.1");
      if (u.pathname === "/d/" + key + "/" || u.pathname === "/d/" + key + "/solo/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(state.snap && state.snap.mode === "solo" ? soloHtml : linkedHtml);
        return;
      }
      if (u.pathname === "/api/status") {
        if (u.searchParams.get("key") !== key) { res.writeHead(404); res.end("not found"); return; }
        if (state.hang) return;
        if (state.drop) { state.failRequests++; res.writeHead(503); res.end("down"); return; }
        state.requests++;
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify(state.snap));
        return;
      }
      res.writeHead(404); res.end("not found");
    });
    await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
    const debugPort = await freePort();
    const profile = path.join(tmp, "chrome-profile");
    chromeProc = spawn(chrome, [
      "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
      "--disable-background-networking", "--disable-component-update", "--disable-sync",
      "--metrics-recording-only", "--mute-audio",
      `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profile}`, "about:blank"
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
    const setViewport = async (w, h) => {
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false });
      await sleep(140);
    };
    const q = (expr) => evalValue(cdp, expr);
    const waitForText = (id, text) => waitFor(async () => await q(
      `document.getElementById(${JSON.stringify(id)}).textContent.trim() === ${JSON.stringify(text)}`), 5000, id + " = " + text);

    // ---------- Linked portal ----------
    await setViewport(1440, 900);
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/d/${key}/` });
    await waitFor(async () => await q(`document.readyState === 'complete' && !!document.getElementById('sight-red') && document.getElementById('status-red').textContent.trim() === 'Scan to pair'`), 10000, "linked load");
    assert.match(await q(`document.title`), /TWO-PHONE CALIBRATION/);

    // Basic structure, real QRs, true-corner rings, no letters in fields.
    const basic = await q(`(() => {
      const box = (el) => { const b = el.getBoundingClientRect(); return { x:b.x, y:b.y, w:b.width, h:b.height, left:b.left, right:b.right, top:b.top, bottom:b.bottom }; };
      const rects = [...document.querySelectorAll('.rect')];
      const targets = [...document.querySelectorAll('.target')];
      const qrBoxes = [...document.querySelectorAll('.qrbox')];
      return {
        qrs: document.querySelectorAll('svg.segno').length,
        qrColors: qrBoxes.map((e) => getComputedStyle(e).backgroundColor),
        qrWidths: [...document.querySelectorAll('.qrbox svg')].map((e) => box(e).w),
        targetCount: targets.length,
        targetVisibleText: targets.map((e) => [...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim()),
        targetHiddenLabels: targets.map((e) => { const s = e.querySelector('.sr-only'); return s ? getComputedStyle(s).position + '|' + getComputedStyle(s).width : ''; }),
        labels: targets.map((e) => e.textContent.trim()),
        regMarks: document.querySelectorAll('.reg').length,
        fieldImages: rects.map((e) => getComputedStyle(e).backgroundImage),
        fieldBorders: rects.map((e) => getComputedStyle(e).borderTopWidth),
        brand: document.querySelector('.brand-text').innerText.replace(/\\s+/g, ' ').trim(),
        markBox: box(document.querySelector('.mark')),
        phase: document.getElementById('phase').textContent.trim(),
        modeActive: [document.getElementById('mode-solo').classList.contains('active'), document.getElementById('mode-linked').classList.contains('active')],
        lockHidden: document.getElementById('modeLock').hidden,
        selected: [...document.querySelectorAll('.target')].filter((e) => e.classList.contains('requested')).length,
        done: [...document.querySelectorAll('.target')].filter((e) => e.classList.contains('done')).length
      };
    })()`);
    assert.equal(basic.qrs, 2, "linked must show two real segno QRs");
    assert.deepEqual(basic.qrColors, ["rgb(255, 255, 255)", "rgb(255, 255, 255)"]);
    assert.ok(basic.qrWidths.every((w) => w >= 120), "QRs must be large: " + basic.qrWidths);
    assert.equal(basic.targetCount, 10);
    assert.ok(basic.targetVisibleText.every((s) => s === ""), "no letters may sit inside field targets");
    assert.ok(basic.targetHiddenLabels.every((s) => s === "absolute|1px"), "target labels must be screen-reader-only");
    assert.deepEqual(basic.labels, ["CENTER", "TL", "TR", "BR", "BL", "CENTER", "TL", "TR", "BR", "BL"]);
    assert.equal(basic.regMarks, 8, "two registration marks per field corner");
    assert.ok(basic.fieldImages.every((s) => s.includes("linear-gradient")), "instrument grid missing");
    assert.ok(basic.fieldBorders.every((s) => s === "1px"), "hairline field border expected");
    assert.equal(basic.brand, "Time Crisis II / Calibration");
    assert.ok(basic.markBox.w >= 20, "gold crosshair mark missing");
    assert.equal(basic.phase, "Waiting for phones — 0 of 2 ready.");
    assert.deepEqual(basic.modeActive, [false, true]);
    assert.equal(basic.lockHidden, true);
    assert.equal(basic.selected, 0);
    assert.equal(basic.done, 0);

    // Requested Mac viewports: everything fits, header width matches cards.
    for (const [w, h] of [[1280, 720], [1440, 900], [1800, 1100]]) {
      await setViewport(w, h);
      const fit = await q(`(() => {
        const box = (el) => { const b = el.getBoundingClientRect(); return { top:b.top, bottom:b.bottom, left:b.left, right:b.right, w:b.width, h:b.height }; };
        const top = box(document.querySelector('.top'));
        const cabs = box(document.querySelector('.cabs'));
        const rects = [...document.querySelectorAll('.rect')].map(box);
        const items = [...document.querySelectorAll('.segno, .target, .instruction, .qrbox, .help summary')].map(box);
        return {
          vw: innerWidth, vh: innerHeight,
          scrollW: document.documentElement.scrollWidth,
          scrollH: document.documentElement.scrollHeight,
          top, cabs, rects, items
        };
      })()`);
      assert.ok(fit.scrollW <= w, `linked overflows horizontally at ${w}x${h}: ${fit.scrollW}`);
      assert.ok(fit.scrollH <= h, `linked needs scroll at ${w}x${h}: ${fit.scrollH}`);
      assert.ok(Math.abs(fit.top.left - fit.cabs.left) < 2 && Math.abs(fit.top.right - fit.cabs.right) < 2,
        `linked header width must match stations at ${w}x${h}`);
      for (const r of fit.rects) {
        assert.ok(Math.abs(r.w / r.h - 4 / 3) < 0.03, `field 4:3 ratio at ${w}x${h}: ${r.w / r.h}`);
      }
      for (const b of fit.items) {
        assert.ok(b.top >= -0.5 && b.left >= -0.5 && b.right <= w + 0.5 && b.bottom <= h + 0.5,
          `portal item clipped at ${w}x${h}: ${JSON.stringify(b)}`);
      }
    }
    await setViewport(1440, 900);

    // Stable geometry + no DOM rebuild when preview/step/status move at 20 Hz.
    await q(`(() => {
      window.__portalNodes = {
        rect: document.querySelector('.rect.red'),
        qr: document.querySelector('.qrbox'),
        targets: [...document.querySelectorAll('.target')],
        cards: [...document.querySelectorAll('.slot')]
      };
      const box = (el) => { const b = el.getBoundingClientRect(); return [b.x, b.y, b.width, b.height]; };
      window.__portalLayout = {
        rect: box(window.__portalNodes.rect),
        red: box(window.__portalNodes.cards[0]),
        blue: box(window.__portalNodes.cards[1]),
        qr: box(window.__portalNodes.qr)
      };
      return true;
    })()`);
    state.snap = STATES.linked_preview;
    await waitForText("status-red", "Calibrating");
    await waitForText("step-red", "Aim at: Top left");
    // Drive the preview to several positions rapidly, like the ~20 Hz poll.
    for (const x of [0.26, 0.27, 0.28, 0.29, 0.30]) {
      state.snap = {
        ...STATES.linked_preview,
        progress_ms: Math.round(x * 100),
        slots: [
          { ...STATES.linked_preview.slots[0], preview: { x, y: 0.3, approximate: true, age_ms: 0 } },
          { ...STATES.linked_preview.slots[1] }
        ]
      };
      await sleep(60);
    }
    state.snap = STATES.linked_preview;
    await sleep(220);
    const stable = await q(`(() => {
      const box = (el) => { const b = el.getBoundingClientRect(); return [b.x, b.y, b.width, b.height]; };
      const same = (a, b) => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) < 0.6);
      const nodes = window.__portalNodes;
      return {
        sameRect: same(box(nodes.rect), window.__portalLayout.rect),
        sameRed: same(box(nodes.cards[0]), window.__portalLayout.red),
        sameBlue: same(box(nodes.cards[1]), window.__portalLayout.blue),
        sameQr: same(box(nodes.qr), window.__portalLayout.qr),
        nodesAlive: nodes.targets.every((e, i) => e.isConnected && e === document.querySelectorAll('.target')[i]),
        rectSame: nodes.rect === document.querySelector('.rect.red'),
        cardCount: document.querySelectorAll('.slot').length
      };
    })()`);
    assert.ok(stable.sameRect && stable.sameRed && stable.sameBlue && stable.sameQr,
      "layout jumped during 20 Hz updates: " + JSON.stringify(stable));
    assert.ok(stable.nodesAlive && stable.rectSame && stable.cardCount === 2,
      "DOM was rebuilt during 20 Hz updates: " + JSON.stringify(stable));

    // Step cue, progress count, gold target, preview + one waiting partner.
    const preview = await q(`(() => {
      const box = (el) => { const b = el.getBoundingClientRect(); return { x:b.x, y:b.y, w:b.width, h:b.height, left:b.left, right:b.right, top:b.top, bottom:b.bottom }; };
      const requested = document.querySelector('.slot.red .target.requested');
      return {
        redStatus: document.getElementById('status-red').textContent.trim(),
        redStep: document.getElementById('step-red').textContent.trim(),
        redCount: document.getElementById('stepCount-red').textContent.trim(),
        redInst: document.getElementById('instruction-red').textContent.trim(),
        phase: document.getElementById('phase').textContent.trim(),
        requestedClass: requested ? requested.className : "",
        requestedShadow: requested ? getComputedStyle(requested).boxShadow : "",
        done: [...document.querySelectorAll('.slot.red .target.done')].map((e) => e.className),
        blueStatus: document.getElementById('status-blue').textContent.trim(),
        blueInst: document.getElementById('instruction-blue').textContent.trim(),
        blueStep: document.getElementById('step-blue').textContent.trim(),
        blueHintHidden: document.getElementById('hint-blue').classList.contains('hidden'),
        redHintHidden: document.getElementById('hint-red').classList.contains('hidden'),
        redSightHidden: document.getElementById('sight-red').classList.contains('hidden'),
        blueSightHidden: document.getElementById('sight-blue').classList.contains('hidden'),
        redTag: document.getElementById('sightTag-red').textContent.trim(),
        requestedBox: requested ? box(requested) : null,
        rectBox: box(document.querySelector('.rect.red')),
        stepBox: box(document.getElementById('step-red'))
      };
    })()`);
    assert.equal(preview.redStatus, "Calibrating");
    assert.equal(preview.phase, "Calibrating Player 1 — 0 of 2 ready.");
    assert.equal(preview.redStep, "Aim at: Top left");
    assert.equal(preview.redCount, "2 / 5");
    assert.match(preview.redInst, /gold ring.*CAPTURE/);
    assert.match(preview.requestedClass, /\btl\b/);
    assert.notEqual(preview.requestedShadow, "none");
    assert.equal(preview.done.length, 1);
    assert.match(preview.done[0], /\bcenter\b/);
    assert.equal(preview.blueStatus, "Scan to pair");
    assert.match(preview.blueInst, /Scan the QR/);
    assert.equal(preview.blueHintHidden, true, "unpaired field shows only the scan instruction, no aim hint");
    assert.equal(preview.redHintHidden, true);
    assert.equal(preview.redSightHidden, false);
    assert.equal(preview.blueSightHidden, true);
    assert.equal(preview.redTag, "Approx. aim");
    assert.ok(preview.requestedBox.bottom <= preview.stepBox.top + 1 ||
      preview.requestedBox.right <= preview.stepBox.left + 1 ||
      preview.requestedBox.left >= preview.stepBox.right - 1,
      "step cue must not overlap the corner target: " + JSON.stringify({req: preview.requestedBox, step: preview.stepBox}));

    // Preview at an edge keeps its tag inside the card and never covers the
    // center ring. Then at exact center the tag sits clear of the center ring.
    state.snap = {
      ...STATES.linked_preview,
      slots: [
        { ...STATES.linked_preview.slots[0], preview: { x: 0.99, y: 0.95, approximate: true, age_ms: 0 } },
        { ...STATES.linked_preview.slots[1] }
      ]
    };
    await sleep(260);
    const edgeTag = await q(`(() => {
      const box = (el) => { const b = el.getBoundingClientRect(); return { x:b.x, y:b.y, w:b.width, h:b.height, left:b.left, right:b.right, top:b.top, bottom:b.bottom }; };
      const tag = box(document.getElementById('sightTag-red'));
      const slot = box(document.querySelector('.slot.red'));
      const rect = box(document.querySelector('.rect.red'));
      const cls = document.getElementById('sight-red').className;
      return { tag, slot, rect, cls };
    })()`);
    assert.match(edgeTag.cls, /tag-right/);
    assert.match(edgeTag.cls, /tag-above/);
    assert.ok(edgeTag.tag.left >= edgeTag.slot.left && edgeTag.tag.right <= edgeTag.slot.right,
      "edge preview tag escaped its card: " + JSON.stringify(edgeTag.tag));
    assert.ok(edgeTag.tag.top >= edgeTag.rect.top && edgeTag.tag.bottom <= edgeTag.rect.bottom,
      "edge preview tag escaped the field: " + JSON.stringify(edgeTag.tag));
    state.snap = {
      ...STATES.linked_preview,
      slots: [
        { ...STATES.linked_preview.slots[0], preview: { x: 0.5, y: 0.5, approximate: true, age_ms: 0 } },
        { ...STATES.linked_preview.slots[1] }
      ]
    };
    await sleep(260);
    const centre = await q(`(() => {
      const box = (el) => { const b = el.getBoundingClientRect(); return { x:b.x, y:b.y, w:b.width, h:b.height, left:b.left, right:b.right, top:b.top, bottom:b.bottom }; };
      const tag = box(document.getElementById('sightTag-red'));
      const target = box(document.querySelector('.slot.red .target.center'));
      const overlap = !(tag.right <= target.left || tag.left >= target.right || tag.bottom <= target.top || tag.top >= target.bottom);
      return { overlap, tag, target };
    })()`);
    assert.equal(centre.overlap, false, "preview tag must not cover the center ring: " + JSON.stringify(centre));

    // Linked: one ready + one waiting for calibration, waiting for partner.
    state.snap = STATES.linked_one_ready;
    await waitForText("phase", "1 of 2 ready — waiting for Player 2 to calibrate.");
    await waitForText("status-red", "Ready");
    await waitForText("status-blue", "Calibrating");
    const waiting = await q(`(() => ({
      redInst: document.getElementById('instruction-red').textContent.trim(),
      blueInst: document.getElementById('instruction-blue').textContent.trim(),
      blueStep: document.getElementById('step-blue').textContent.trim(),
      blueCount: document.getElementById('stepCount-blue').textContent.trim(),
      requested: [...document.querySelectorAll('.slot.blue .target.requested')].map((e) => e.className),
      doneCount: document.querySelectorAll('.slot.blue .target.done').length,
      lockHidden: document.getElementById('modeLock').hidden,
      modeDisabled: [document.getElementById('mode-solo').disabled, document.getElementById('mode-linked').disabled],
      modeActive: [document.getElementById('mode-solo').classList.contains('active'), document.getElementById('mode-linked').classList.contains('active')]
    }))()`);
    assert.match(waiting.redInst, /Ready — waiting for Player 2 to calibrate/);
    assert.match(waiting.blueInst, /gold ring.*CAPTURE/);
    assert.equal(waiting.blueStep, "Aim at: Bottom left");
    assert.equal(waiting.blueCount, "5 / 5");
    assert.equal(waiting.requested.length, 1);
    assert.match(waiting.requested[0], /\bbl\b/);
    assert.equal(waiting.doneCount, 4);
    assert.equal(waiting.lockHidden, false);
    assert.deepEqual(waiting.modeDisabled, [true, true]);
    assert.deepEqual(waiting.modeActive, [false, true]);

    // Both ready: numeric ready count + real progress bar.
    state.snap = STATES.linked_both_ready;
    await waitForText("phase", "2 of 2 ready — launching…");
    await sleep(180);
    const progress = await q(`(() => {
      const pct = document.getElementById('progressBar').getBoundingClientRect().width /
        document.getElementById('progressWrap').getBoundingClientRect().width;
      return { pct, aria: document.getElementById('progressWrap').getAttribute('aria-valuenow') };
    })()`);
    assert.ok(progress.pct > 0.6 && progress.pct < 0.76, "gate progress bar did not reflect 340/500 ms: " + progress.pct);
    assert.ok(Math.abs(Number(progress.aria) - 68) <= 1);

    // Disconnected feedback: immediate Reconnecting, gentle backoff, then
    // persistent offline hides stale QR/lock and disables mode switching,
    // and everything resumes automatically on recovery.
    state.failRequests = 0;
    state.drop = true;
    const dropStart = Date.now();
    await waitFor(async () => await q(`document.getElementById('phase').textContent.includes('Reconnecting')`), 1200, "offline phase");
    assert.ok(Date.now() - dropStart <= 700, "Reconnecting status not immediate");
    await sleep(120);
    const offline = await q(`(() => ({
      redStatus: document.getElementById('status-red').textContent.trim(),
      blueStatus: document.getElementById('status-blue').textContent.trim(),
      redInst: document.getElementById('instruction-red').textContent.trim(),
      sightsHidden: ['red','blue'].every((s) => document.getElementById('sight-' + s).classList.contains('hidden')),
      offlineClass: document.body.classList.contains('offline'),
      persistentClass: document.body.classList.contains('offline-persistent'),
      lockHidden: document.getElementById('modeLock').hidden,
      progressW: document.getElementById('progressBar').getBoundingClientRect().width
    }))()`);
    assert.equal(offline.redStatus, "Reconnecting");
    assert.equal(offline.blueStatus, "Reconnecting");
    assert.match(offline.redInst, /keep this page open/);
    assert.equal(offline.sightsHidden, true);
    assert.equal(offline.offlineClass, true);
    assert.equal(offline.persistentClass, false, "persistent stage must wait for a sustained outage");
    assert.equal(offline.lockHidden, false, "lock badge stays until the outage is persistent");
    assert.equal(offline.progressW, 0);

    await waitFor(async () => await q(`document.body.classList.contains('offline-persistent')`), 3500, "persistent offline stage");
    const persistent = await q(`(() => {
      const box = (el) => { const r = el.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; };
      const qr = box(document.querySelector('.slot.red .qrbox'));
      return {
        phase: document.getElementById('phase').textContent.trim(),
        redStatus: document.getElementById('status-red').textContent.trim(),
        redInst: document.getElementById('instruction-red').textContent.trim(),
        lockHidden: document.getElementById('modeLock').hidden,
        modeDisabled: [document.getElementById('mode-solo').disabled, document.getElementById('mode-linked').disabled],
        qrVis: getComputedStyle(document.querySelector('.slot.red .qrbox')).visibility,
        qrSame: qr.every((v, i) => Math.abs(v - window.__portalLayout.qr[i]) < 0.6)
      };
    })()`);
    assert.match(persistent.phase, /open the latest dashboard and rescan the QR codes/);
    assert.equal(persistent.redStatus, "Reconnecting");
    assert.match(persistent.redInst, /open the latest dashboard from Terminal and rescan the QR code/);
    assert.equal(persistent.lockHidden, true, "lock badge must hide while offline");
    assert.deepEqual(persistent.modeDisabled, [true, true], "mode switch must disable while offline");
    assert.equal(persistent.qrVis, "hidden", "obsolete QR must hide during persistent offline");
    assert.equal(persistent.qrSame, true, "hidden QR must reserve its geometry");
    assert.ok(state.failRequests >= 2 && state.failRequests <= 10,
      "offline polling backoff too fast/slow: " + state.failRequests);

    state.drop = false;
    state.snap = STATES.linked_both_ready;
    await waitForText("status-red", "Ready");
    await waitFor(async () => await q(`!document.body.classList.contains('offline') && !document.body.classList.contains('offline-persistent')`), 4000, "offline recovery");
    await waitForText("phase", "2 of 2 ready — launching…");
    const recovered = await q(`(() => ({
      qrVis: getComputedStyle(document.querySelector('.slot.red .qrbox')).visibility,
      lockHidden: document.getElementById('modeLock').hidden,
      modeDisabled: [document.getElementById('mode-solo').disabled, document.getElementById('mode-linked').disabled]
    }))()`);
    assert.equal(recovered.qrVis, "visible", "QRs return on recovery");
    assert.equal(recovered.lockHidden, false, "lock badge returns on recovery");
    assert.deepEqual(recovered.modeDisabled, [true, true]);
    state.snap = STATES.linked_waiting;
    await waitForText("status-red", "Scan to pair");
    await waitForText("phase", "Waiting for phones — 0 of 2 ready.");
    await waitFor(async () => await q(`!document.getElementById('mode-solo').disabled && !document.getElementById('mode-linked').disabled`), 2000, "mode controls resume");

    // Playing/launching never mask per-slot disconnect, stale or recalibration.
    state.snap = {
      phase: "playing", launched: true, mode: "linked", mode_locked: true,
      both_ready: false, gate_ms: 500, progress_ms: 0,
      slots: [
        slot("red", { paired: true, calibrated: false, fresh: false, step: 2 }),
        slot("blue", { paired: false })
      ]
    };
    await waitForText("phase", "PLAYING — waiting for Player 1 to recalibrate, Player 2 to reconnect.");
    const playingRecovery = await q(`(() => ({
      redStatus: document.getElementById('status-red').textContent.trim(),
      redInst: document.getElementById('instruction-red').textContent.trim(),
      blueStatus: document.getElementById('status-blue').textContent.trim(),
      blueInst: document.getElementById('instruction-blue').textContent.trim(),
      lockHidden: document.getElementById('modeLock').hidden
    }))()`);
    assert.equal(playingRecovery.redStatus, "Recalibrating");
    assert.match(playingRecovery.redInst, /gold ring.*CAPTURE/);
    assert.equal(playingRecovery.blueStatus, "Disconnected");
    assert.match(playingRecovery.blueInst, /reconnect.*rescan this QR/i);
    assert.equal(playingRecovery.lockHidden, false);

    state.snap = {
      phase: "launching", launched: true, mode: "linked", mode_locked: true,
      both_ready: false, gate_ms: 500, progress_ms: 120,
      slots: [
        slot("red", { paired: true, calibrated: true, fresh: false }),
        slot("blue", { paired: true, calibrated: false, fresh: false })
      ]
    };
    await waitForText("phase", "LAUNCHING — waiting for Player 1 to aim again, Player 2 to recalibrate.");
    const launchingRecovery = await q(`(() => ({
      redStatus: document.getElementById('status-red').textContent.trim(),
      redInst: document.getElementById('instruction-red').textContent.trim(),
      blueStatus: document.getElementById('status-blue').textContent.trim(),
      blueInst: document.getElementById('instruction-blue').textContent.trim()
    }))()`);
    assert.equal(launchingRecovery.redStatus, "Aim again");
    assert.match(launchingRecovery.redInst, /resume/);
    assert.equal(launchingRecovery.blueStatus, "Recalibrating");
    assert.match(launchingRecovery.blueInst, /RECALIBRATE/);

    // ---------- Solo portal ----------
    state.snap = STATES.solo_ready;
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/d/${key}/` });
    await waitFor(async () => await q(`document.readyState === 'complete' && !!document.getElementById('sight-red') && document.getElementById('status-red').textContent.trim() === 'Ready'`), 10000, "solo load");
    assert.match(await q(`document.title`), /SOLO CALIBRATION/);
    const solo = await q(`(() => {
      const box = (el) => { const b = el.getBoundingClientRect(); return { x:b.x, y:b.y, w:b.width, h:b.height, left:b.left, right:b.right, top:b.top, bottom:b.bottom }; };
      return {
        qrs: document.querySelectorAll('svg.segno').length,
        targets: document.querySelectorAll('.target').length,
        redSlots: document.querySelectorAll('.slot.red').length,
        blueSlots: document.querySelectorAll('.slot.blue').length,
        phase: document.getElementById('phase').textContent.trim(),
        station: box(document.querySelector('.slot.red')),
        top: box(document.querySelector('.top')),
        phasebar: box(document.querySelector('.phasebar')),
        help: box(document.querySelector('.footer')),
        lockHidden: document.getElementById('modeLock').hidden,
        modeDisabled: [document.getElementById('mode-solo').disabled, document.getElementById('mode-linked').disabled],
        modeActive: [document.getElementById('mode-solo').classList.contains('active'), document.getElementById('mode-linked').classList.contains('active')],
        targetText: [...document.querySelectorAll('.target')].map((e) => [...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim()),
        targetHidden: [...document.querySelectorAll('.target')].every((e) => { const s = e.querySelector('.sr-only'); return s && getComputedStyle(s).position === 'absolute'; })
      };
    })()`);
    assert.equal(solo.qrs, 1);
    assert.equal(solo.targets, 5);
    assert.equal(solo.redSlots, 1);
    assert.equal(solo.blueSlots, 0);
    assert.equal(solo.phase, "1 of 1 ready — launching…");
    assert.equal(solo.lockHidden, false);
    assert.deepEqual(solo.modeDisabled, [true, true]);
    assert.deepEqual(solo.modeActive, [true, false]);
    assert.ok(solo.targetText.every((s) => s === ""), "solo targets must not show letters");
    assert.equal(solo.targetHidden, true, "solo target labels must stay screen-reader-only");
    for (const key of ["top", "phasebar", "help"]) {
      assert.ok(Math.abs(solo[key].w - solo.station.w) < 2 && Math.abs(solo[key].x - solo.station.x) < 2,
        `solo ${key} width/left must match the centered station: ${JSON.stringify(solo[key])} vs ${JSON.stringify(solo.station)}`);
    }
    for (const [w, h] of [[1280, 720], [1440, 900], [1800, 1100]]) {
      await setViewport(w, h);
      const fit = await q(`(() => {
        const box = (el) => { const b = el.getBoundingClientRect(); return { top:b.top, bottom:b.bottom, left:b.left, right:b.right, w:b.width, h:b.height, x:b.x }; };
        const station = box(document.querySelector('.slot.red'));
        return {
          vw: innerWidth, vh: innerHeight,
          scrollW: document.documentElement.scrollWidth,
          scrollH: document.documentElement.scrollHeight,
          station,
          header: box(document.querySelector('.top')),
          qr: box(document.querySelector('.qrbox svg')),
          rect: box(document.querySelector('.rect.red')),
          items: [...document.querySelectorAll('.segno, .target, .instruction, .help summary')].map(box),
          centerX: station.x + station.w / 2
        };
      })()`);
      assert.ok(fit.scrollW <= w, `solo overflows horizontally at ${w}x${h}: ${fit.scrollW}`);
      assert.ok(fit.scrollH <= h, `solo needs scroll at ${w}x${h}: ${fit.scrollH}`);
      assert.ok(Math.abs(fit.centerX - w / 2) < 3, `solo station not centered at ${w}x${h}`);
      assert.ok(Math.abs(fit.header.w - fit.station.w) < 2, `solo header width mismatch at ${w}x${h}`);
      assert.ok(Math.abs(fit.rect.w / fit.rect.h - 4 / 3) < 0.03, `solo field ratio at ${w}x${h}`);
      assert.ok(fit.qr.w >= 120, `solo QR too small at ${w}x${h}: ${fit.qr.w}`);
      for (const b of fit.items) {
        assert.ok(b.top >= -0.5 && b.left >= -0.5 && b.right <= w + 0.5 && b.bottom <= h + 0.5,
          `solo item clipped at ${w}x${h}: ${JSON.stringify(b)}`);
      }
    }
    await setViewport(1440, 900);

    // Locked playing: no removed gameplay controls in the instruction.
    state.snap = STATES.solo_playing;
    await waitForText("phase", "PLAYING — Player 1 is live.");
    const playing = await q(`(() => ({
      status: document.getElementById('status-red').textContent.trim(),
      inst: document.getElementById('instruction-red').textContent.trim(),
      lockHidden: document.getElementById('modeLock').hidden,
      modeDisabled: [document.getElementById('mode-solo').disabled, document.getElementById('mode-linked').disabled],
      done: document.querySelectorAll('.target.done').length,
      requested: document.querySelectorAll('.target.requested').length,
      progressW: document.getElementById('progressBar').getBoundingClientRect().width
    }))()`);
    assert.equal(playing.status, "Playing");
    assert.match(playing.inst, /Drag the game window onto this field/);
    assert.doesNotMatch(playing.inst, /CENTER|RECALIBRATE|CAPTURE/);
    assert.equal(playing.lockHidden, false);
    assert.deepEqual(playing.modeDisabled, [true, true]);
    assert.equal(playing.done, 5);
    assert.equal(playing.requested, 0);
    assert.ok(playing.progressW > 0);

    // Solo playing never masks a stale/recalibrating phone.
    state.snap = {
      ...STATES.solo_playing, both_ready: false,
      slots: [slot("red", { paired: true, calibrated: true, fresh: false })]
    };
    await waitForText("status-red", "Aim again");
    await waitForText("phase", "PLAYING — waiting for Player 1 to aim again.");
    const playingStale = await q(`document.getElementById('instruction-red').textContent.trim()`);
    assert.match(playingStale, /resume/);

    // Solo stale feedback.
    state.snap = STATES.solo_stale;
    await waitForText("phase", "Aim the RED phone — 0 of 1 ready.");
    await waitForText("status-red", "Aim again");
    const stale = await q(`(() => ({
      status: document.getElementById('status-red').textContent.trim(),
      inst: document.getElementById('instruction-red').textContent.trim(),
      phase: document.getElementById('phase').textContent.trim(),
      hintHidden: document.getElementById('hint-red').classList.contains('hidden'),
      sightHidden: document.getElementById('sight-red').classList.contains('hidden')
    }))()`);
    assert.equal(stale.status, "Aim again");
    assert.match(stale.inst, /Aim the phone steadily at this field to resume/);
    assert.equal(stale.phase, "Aim the RED phone — 0 of 1 ready.");
    assert.equal(stale.hintHidden, true);
    assert.equal(stale.sightHidden, true);

    // Reduced motion: the pulsing requested target and preview transition stop.
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }]
    });
    state.snap = STATES.solo_calibrating;
    await waitForText("step-red", "Aim at: Center");
    const reduced = await q(`(() => {
      const req = document.querySelector('.target.requested');
      const sight = document.getElementById('sight-red');
      return {
        reqAnim: req ? getComputedStyle(req).animationName : "",
        reqShadow: req ? getComputedStyle(req).boxShadow : "",
        sightTransition: getComputedStyle(sight).transitionDuration,
        count: document.getElementById('stepCount-red').textContent.trim(),
        phase: document.getElementById('phase').textContent.trim()
      };
    })()`);
    assert.equal(reduced.reqAnim, "none");
    assert.notEqual(reduced.reqShadow, "none", "active gold ring must remain visible without motion");
    assert.ok(reduced.sightTransition.split(",").every((s) => parseFloat(s) <= 0.001),
      "reduced motion must disable preview transitions: " + reduced.sightTransition);
    assert.equal(reduced.count, "1 / 5");
    assert.equal(reduced.phase, "Calibrating the RED phone — 0 of 1 ready.");
    await cdp.send("Emulation.setEmulatedMedia", { features: [] });

    // Narrow fallback: single column, no horizontal overflow, all targets visible.
    state.snap = STATES.solo_ready;
    for (const [w, h] of [[390, 844], [375, 667]]) {
      await setViewport(w, h);
      await sleep(160);
      const narrow = await q(`(() => {
        const box = (el) => { const b = el.getBoundingClientRect(); return { top:b.top, bottom:b.bottom, left:b.left, right:b.right, w:b.width }; };
        return {
          vw: innerWidth,
          scrollW: document.documentElement.scrollWidth,
          qr: box(document.querySelector('.qrbox svg')),
          rect: box(document.querySelector('.rect.red')),
          targets: [...document.querySelectorAll('.target')].map(box),
          station: box(document.querySelector('.slot.red')),
          modeW: box(document.querySelector('#mode-solo')).w
        };
      })()`);
      assert.ok(narrow.scrollW <= w, `narrow dashboard overflows at ${w}x${h}: ${narrow.scrollW}`);
      assert.ok(narrow.qr.w >= 100, `narrow QR too small at ${w}x${h}: ${narrow.qr.w}`);
      assert.ok(Math.abs(narrow.rect.w / (narrow.rect.bottom - narrow.rect.top) - 4 / 3) < 0.04,
        `narrow field ratio at ${w}x${h}`);
      for (const b of narrow.targets) {
        assert.ok(b.left >= -0.5 && b.right <= w + 0.5 && b.w >= 18,
          `narrow target clipped/too small at ${w}x${h}: ${JSON.stringify(b)}`);
      }
      assert.ok(narrow.modeW >= 80, "segmented mode controls must stay tappable");
    }
    assert.ok(state.requests >= 10, "poll loop did not run: " + state.requests);
  } finally {
    try { if (cdp) cdp.close(); } catch (e) {}
    try { if (chromeProc) chromeProc.kill("SIGKILL"); } catch (e) {}
    await new Promise((resolve) => { if (server) server.close(resolve); else resolve(); });
    await sleep(150);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
});
