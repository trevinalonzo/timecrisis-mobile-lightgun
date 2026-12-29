import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const html = fs.readFileSync(path.join(ROOT, "static", "index.html"), "utf8");
const js = fs.readFileSync(path.join(ROOT, "static", "aim.js"), "utf8");

test("index.html is self-contained, portrait touch UI with viewport meta", () => {
  assert.match(html, /<meta\s+name="viewport"[^>]*width=device-width/i);
  assert.match(html, /user-scalable=no/);
  assert.match(html, /viewport-fit=cover/);
  assert.match(html, /<meta\s+charset="utf-8"/i);
  assert.match(html, /touch-action:\s*none/);
  assert.match(html, /safe-area-inset/);
  // Only the same-origin module script is loaded.
  const scripts = [...html.matchAll(/<script\b([^>]*)>/gi)];
  assert.equal(scripts.length, 1);
  assert.match(scripts[0][1], /type="module"/);
  assert.match(scripts[0][1], /src="\/aim\.js"/);
  assert.equal(/<link\b/i.test(html), false, "unexpected link tag");
  assert.equal(/<img\b/i.test(html), false, "unexpected image");
});

test("no external resources or remote dependencies", () => {
  for (const [name, text] of [["index.html", html], ["aim.js", js]]) {
    assert.equal(/https?:\/\//i.test(text), false, name + " contains an absolute URL");
    assert.equal(/\b(fetch|XMLHttpRequest|importScripts|EventSource)\b/.test(text), false,
      name + " contains a remote loading API");
  }
  assert.equal(/<script[^>]+src=["'](?!\/aim\.js)/i.test(html), false);
  assert.equal(/@import\b/i.test(html), false);
  assert.equal(/url\(\s*["']?https?:/i.test(html), false);
  assert.equal(/from\s+["']https?:/i.test(js), false);
  // The only WebSocket is same-origin wss://location.host/ws.
  assert.match(js, /new WebSocket\("wss:\/\/" \+ location\.host \+ "\/ws"\)/);
  assert.equal((js.match(/new WebSocket\(/g) || []).length, 1);
});

test("all required controls present, passive cover indicator, no HIDE control", () => {
  // FIRE / CAPTURE pad + CENTER / RECALIBRATE / UNPAIR buttons.
  assert.match(html, /id="firepad"[^>]*>FIRE</);
  assert.match(html, /id="btn-center"[^>]*>CENTER</);
  assert.match(html, /id="btn-recalib"[^>]*>RECALIBRATE</);
  assert.match(html, /id="btn-unpair"[^>]*>UNPAIR</);
  // Permission gate + troubleshooting.
  assert.match(html, /ENABLE MOTION/);
  assert.match(html, /Troubleshooting/);
  assert.match(html, /HTTPS required/i);
  assert.match(html, /Permission denied/i);
  assert.match(html, /No readings or sensor stale/i);
  assert.match(html, /No sensor on this device/i);
  // Pairing screen and calibration/recenter instructions are visible.
  assert.match(html, /SCAN QR FROM MAC TERMINAL/);
  assert.match(html, /CENTER/);
  assert.match(html, /RECALIBRATE/);
  assert.match(html, /id="instructions"/);
  assert.match(html, /COVER \/ RELOADING/);
  // Passive cover indicator is not a button/control.
  assert.match(html, /<div id="coverBanner"[^>]*>COVER \/ RELOADING<\/div>/);
  // No HIDE control anywhere: no id/button/label/text HIDE in index.html.
  assert.equal(/\bHIDE\b/.test(html), false, "index.html must not contain a HIDE label/control");
  assert.equal(/id=["'][^"']*hide/i.test(html), false, "index.html must not contain a hide control id");
  assert.equal(/<(button|input)[^>]*[^>]*hide/i.test(html), false);
  const controls = [...html.matchAll(/<(?:button|div)[^>]*role="button"[^>]*>([^<]*)</gi)].map((m) => m[1].trim());
  assert.ok(controls.includes("FIRE"));
  for (const c of controls) assert.equal(/hide/i.test(c), false, "control labeled " + c);
  // JS bootstrap must not reference a hide button.
  assert.equal(/btn-hide/.test(js), false);
  assert.equal(/HIDE/.test(js), false, "aim.js must not render a HIDE UI control");
});

test("game/slot and TC2 TEST MODE UI present; no cross-session persistence", () => {
  assert.match(html, /id="gameLine"/);
  assert.match(html, /id="modeBadge"/);
  assert.match(html, /TEST MODE/);
  assert.match(html, /CALIBRATION ONLY/);
  assert.match(html, /id="chipConn"/);
  assert.match(html, /id="chipActive"/);
  assert.match(html, /id="chipSensor"/);
  assert.match(html, /id="chipCalib"/);
  // Labels for both game profiles and 1-based player slot in aim.js.
  assert.match(js, /TIME CRISIS II/);
  assert.match(js, /TIME CRISIS/);
  assert.match(js, /testMode = game === "timecrs2"/);
  assert.match(js, /" — P" \+/);
  // No persistence of calibration / heading / token.
  for (const pat of [/localStorage/, /sessionStorage/, /document\.cookie/, /indexedDB/, /calibration\.json/]) {
    assert.equal(pat.test(js), false, "aim.js must not persist via " + pat);
    assert.equal(pat.test(html), false, "index.html must not persist via " + pat);
  }
  // Token comes only from the fragment and is stripped; not embedded.
  assert.match(js, /location\.hash/);
  assert.match(js, /history\.replaceState/);
  assert.equal(html.includes("token"), false, "index.html must not embed a token");
  assert.equal(/#[A-Za-z0-9_-]{16,}/.test(html), false, "index.html must not contain token-like fragment literals");
  // Node-safe import guard: bootstrap only runs when window/document exist.
  assert.match(js, /typeof window !== "undefined" && typeof document !== "undefined"/);
});

test("motion gate is a semantic button using native click and synchronous requestPermission", () => {
  // Real button, not a div, so iOS Safari gets trusted click user activation.
  assert.match(html, /<button\b[^>]*id="gateBadge"[^>]*type="button"/);
  assert.equal(/<div\b[^>]*id="gateBadge"/.test(html), false);
  // The gate must not cancel pointerdown; requestPermission is invoked from click.
  assert.equal(/motionGate\.addEventListener\(\s*["']pointerdown/.test(js), false);
  assert.equal(/motionGate[^\n]*preventDefault/.test(js), false);
  assert.match(js, /gateBadge\.addEventListener\(\s*["']click"/);
  // Orientation only; no DeviceMotionEvent request.
  assert.equal(/DeviceMotionEvent/.test(js), false);
  assert.match(js, /typeof D\.requestPermission === "function"/);
  assert.match(js, /perm = D\.requestPermission\(\);/);
  // Specific states + error name, and no reload-only retry guidance.
  assert.match(js, /permissionErrorName/);
  assert.match(js, /MOTION PERMISSION REJECTED —/);
  assert.match(js, /NO MOTION DATA/);
  assert.match(js, /HTTPS REQUIRED/);
  assert.match(js, /MOTION PERMISSION DENIED/);
  assert.match(js, /WAITING FOR PERMISSION/);
  assert.match(js, /rescan the QR from the Mac dashboard/i);
  assert.match(js, /pairing token/i);
  assert.equal(/Reload the page and allow/i.test(js), false);
  assert.equal(/Reload and tap ENABLE MOTION/i.test(js), false);
});

test("live mode UI: COIN control present/hidden by default, no fake TEST MODE in live JS", () => {
  assert.match(html, /id="btn-coin"[^>]*>COIN</);
  assert.match(html, /id="btn-coin"[^>]*class="[^"]*hidden|class="[^"]*hidden[^"]*"[^>]*id="btn-coin"/);
  assert.match(js, /liveMode/);
  assert.match(js, /livePhase/);
  assert.match(js, /type: "coin"/);
  assert.match(js, /type: "calibrated"/);
  assert.match(js, /LIVE LINK/);
  assert.match(js, /LIVE_GATE_STEP_TEXT/);
  assert.match(js, /red\/blue 4:3 calibration rectangle on the Mac/);
  assert.match(js, /liveMode && s\.livePhase !== "playing"/);
  assert.equal(/HIDE/.test(js), false);
});
