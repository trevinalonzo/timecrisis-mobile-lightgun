// Rough live aim sight preview: pure projection math + live-only session
// emission. Display-only; never changes TC1/test-mode behavior or readiness.
import test from "node:test";
import assert from "node:assert/strict";
import * as aim from "../static/aim.js";

const {
  createSession, normalizeRay, rayFromAngles, radToDeg, yawOf, pitchOf,
  previewAim, previewPose, mapRay, PREVIEW_INTERVAL_MS,
  PREVIEW_DEFAULT_HALF_WIDTH, PREVIEW_DEFAULT_ASPECT
} = aim;

const TEST_TOKEN = "TEST_TOKEN_preview_sentinel_not_a_secret";

function idealRay(s, t) {
  return normalizeRay({ x: s - 0.5, y: 1, z: 0.35 - t * 0.70 });
}
function orientationForRay(ray, gammaDeg = 0) {
  const r = normalizeRay(ray);
  return { alpha: radToDeg(yawOf(r)), beta: radToDeg(pitchOf(r)), gamma: gammaDeg };
}
function cornerRays() {
  return {
    center: idealRay(0.5, 0.5),
    TL: idealRay(0, 0),
    TR: idealRay(1, 0),
    BR: idealRay(1, 1),
    BL: idealRay(0, 1)
  };
}
function makeClock(start = 1000) {
  let t = start;
  let nextId = 1;
  let timers = [];
  return {
    now: () => t,
    setTimeout: (fn, delay) => {
      const id = nextId++;
      timers.push({ id, at: t + Math.max(0, delay || 0), fn });
      return id;
    },
    clearTimeout: (id) => { timers = timers.filter((x) => x.id !== id); },
    advance(ms) {
      t += ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at || a.id - b.id);
        const due = timers.find((x) => x.at <= t);
        if (!due) break;
        timers = timers.filter((x) => x.id !== due.id);
        due.fn();
      }
    }
  };
}
function makeTransport() {
  const log = [];
  const transport = {
    connect() { log.push({ kind: "connect" }); },
    send(obj) { log.push({ kind: "send", msg: JSON.parse(JSON.stringify(obj)) }); return true; },
    close() { log.push({ kind: "close" }); }
  };
  return {
    transport,
    sent: () => log.filter((e) => e.kind === "send").map((e) => e.msg),
    clear: () => { log.length = 0; }
  };
}
function makeSession() {
  const clock = makeClock();
  const fake = makeTransport();
  const session = createSession({
    token: TEST_TOKEN,
    viewport: { width: 390, height: 844 },
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    transport: fake.transport,
    random: () => 0.5
  });
  return { session, clock, fake };
}
function ready(session, fake, opts = {}) {
  session.socketOpened();
  session.socketMessage({
    type: "ready", active: !!opts.active, game: opts.game || "timecrs2",
    player: 1, live: opts.live !== false, livePhase: opts.livePhase || "waiting"
  });
}
function drive(session, clock, ray, { steps = 9, step = 20, tick = true } = {}) {
  const ev = orientationForRay(ray, 40);
  for (let i = 0; i < steps; i++) {
    clock.advance(step);
    assert.equal(session.orientation(ev, clock.now()), true);
    if (tick) session.tick(clock.now());
  }
}
function calibrate(session, clock, rays = cornerRays()) {
  session.recalibrate();
  for (const label of ["center", "TL", "TR", "BR", "BL"]) {
    drive(session, clock, rays[label]);
    assert.equal(session.capture(), true, session.getState().lastCalibError);
  }
  assert.equal(session.getState().calibrated, true);
}

function assertPreviewMessage(m) {
  assert.deepEqual(Object.keys(m).sort(), ["type", "x", "y"]);
  assert.equal(m.type, "preview");
  assert.equal(typeof m.x, "number");
  assert.equal(typeof m.y, "number");
  assert.ok(Number.isFinite(m.x) && Number.isFinite(m.y));
  assert.ok(m.x >= 0 && m.x <= 1 && m.y >= 0 && m.y <= 1,
    "preview out of bounds: " + JSON.stringify(m));
}

test("preview math: physical right/down signs, 4:3 default, bounds, wrap-safe", () => {
  const center = [{ label: "center", ray: idealRay(0.5, 0.5) }];
  const mid = previewAim(center, idealRay(0.5, 0.5));
  assert.deepEqual({ x: mid.x, y: mid.y, approximate: mid.approximate },
    { x: 0.5, y: 0.5, approximate: true });
  // Physical LEFT of the screen is image x < 0.5; physical RIGHT is x > 0.5.
  const left = previewAim(center, idealRay(0.2, 0.5));
  const right = previewAim(center, idealRay(0.8, 0.5));
  assert.ok(left.x < 0.5 && right.x > 0.5, JSON.stringify({ left, right }));
  assert.ok(Math.abs(left.x - (1 - right.x)) < 1e-12, "signs must be symmetric");
  // Physical UP is image y < 0.5 (top); physical DOWN is y > 0.5.
  const up = previewAim(center, idealRay(0.5, 0.2));
  const down = previewAim(center, idealRay(0.5, 0.8));
  assert.ok(up.y < 0.5 && down.y > 0.5, JSON.stringify({ up, down }));
  // Assumed 4:3 angular size before corners (half-height = 0.75 * half-width).
  const pose = previewPose(center);
  assert.equal(pose.halfU, PREVIEW_DEFAULT_HALF_WIDTH);
  assert.ok(Math.abs(pose.halfV / pose.halfU - PREVIEW_DEFAULT_ASPECT) < 1e-12);
  // Clamped into [0,1] for off-rect/out-of-view orientations, never NaN.
  const far = previewAim(center, idealRay(2.5, -2.0));
  assert.equal(far.x, 1);
  assert.equal(far.y, 0);
  assert.equal(far.clamped, true);
  // Behind the center (projection invalid) -> no sight rather than garbage.
  assert.equal(previewAim(center, idealRay(0.5, 0.5) && rayFromAngles(0, 89, 0) &&
    normalizeRay({ x: 0, y: -1, z: 0 })), null);
  // Yaw seam: center at 179 deg, live ray at -179 deg is +2 deg (left), not
  // a 358-degree jump to the far edge.
  const seamCenter = [{ label: "center", ray: rayFromAngles(179, 0, 0) }];
  const seam = previewAim(seamCenter, rayFromAngles(-179, 0, 0));
  assert.ok(seam && seam.x < 0.5 && seam.x > 0.35 && seam.x < 0.55,
    "wrap-safe preview failed: " + JSON.stringify(seam));
  assert.ok(Math.abs(seam.y - 0.5) < 1e-9);
  // Alpha 0/360 seam behaves the same.
  const seam0 = previewAim([{ label: "center", ray: rayFromAngles(0, 0, 0) }],
    rayFromAngles(359, 0, 0));
  assert.ok(seam0.x > 0.5 && seam0.x < 0.53, JSON.stringify(seam0));
});

test("preview math: refines scale from valid corners, robust to zero spans", () => {
  const center = { label: "center", ray: idealRay(0.5, 0.5) };
  // Partial capture: after TL only, half spans come from TL (0.5, 0.35).
  const afterTL = [center, { label: "TL", ray: idealRay(0, 0) }];
  const pose1 = previewPose(afterTL);
  assert.ok(Math.abs(pose1.halfU - 0.5) < 1e-9);
  assert.ok(Math.abs(pose1.halfV - 0.35) < 1e-9);
  // All corners refine to the exact synthetic screen mapping.
  const all = [center,
    { label: "TL", ray: idealRay(0, 0) }, { label: "TR", ray: idealRay(1, 0) },
    { label: "BR", ray: idealRay(1, 1) }, { label: "BL", ray: idealRay(0, 1) }];
  const probe = previewAim(all, idealRay(0.25, 0.75));
  assert.ok(Math.abs(probe.x - 0.25) < 1e-9, JSON.stringify(probe));
  assert.ok(Math.abs(probe.y - 0.75) < 1e-9, JSON.stringify(probe));
  assert.equal(probe.approximate, true);
  // Zero / coincident captured corner spans must not divide by zero: fall
  // back safely and remain finite/bounded.
  const zero = [center,
    { label: "TL", ray: idealRay(0.5, 0.5) },
    { label: "TR", ray: idealRay(0.5, 0.5) }];
  const zp = previewPose(zero);
  assert.ok(Number.isFinite(zp.halfU) && zp.halfU > 0);
  assert.ok(Number.isFinite(zp.halfV) && zp.halfV > 0);
  const zAim = previewAim(zero, idealRay(0.8, 0.2));
  assert.ok(zAim && Number.isFinite(zAim.x) && Number.isFinite(zAim.y));
  assert.ok(zAim.x >= 0 && zAim.x <= 1 && zAim.y >= 0 && zAim.y <= 1);
  // Invalid input rays / empty captures yield null, not NaN.
  assert.equal(previewAim([], idealRay(0.5, 0.5)), null);
  assert.equal(previewAim([center], null), null);
  assert.equal(previewAim([center], { x: NaN, y: 0, z: 0 }), null);
});

test("live session: hint before CENTER, approximate sight after CENTER at <=20 Hz", () => {
  const { session, clock, fake } = makeSession();
  ready(session, fake);
  session.setMotionEnabled(true);
  session.recalibrate();
  drive(session, clock, cornerRays().center);
  let st = session.getState();
  assert.equal(st.previewHint, "Aim phone at the glowing ring; diamond = rough preview only");
  // No sight before the CENTER tap.
  assert.equal(fake.sent().filter((m) => m.type === "preview").length, 0);
  assert.equal(session.capture(), true);
  st = session.getState();
  assert.equal(st.calibStepLabel, "TL");
  assert.equal(st.previewHint, "");
  fake.clear();
  // Drive ~500 ms of live orientation while capturing remaining corners
  // only after; previews are sent during calibration at <=20 Hz.
  const start = clock.now();
  let samples = 0;
  const ev = orientationForRay(idealRay(0.25, 0.5), 10);
  while (clock.now() - start < 500) {
    clock.advance(20);
    assert.equal(session.orientation(ev, clock.now()), true);
    session.tick(clock.now());
    samples++;
  }
  const previews = fake.sent().filter((m) => m.type === "preview");
  assert.ok(previews.length >= 4, "expected live previews, got " + previews.length);
  for (const p of previews) assertPreviewMessage(p);
  // ~20 Hz bound: at most ceil(500/50)+1 frames, not every 20 ms tick.
  assert.ok(previews.length <= Math.ceil(500 / PREVIEW_INTERVAL_MS) + 1,
    "preview rate too high: " + previews.length + " in 500 ms");
  assert.ok(PREVIEW_INTERVAL_MS >= 48 && PREVIEW_INTERVAL_MS <= 60);
  // Approximate-preview state is exposed on the phone for the calibration sight.
  const last = previews[previews.length - 1];
  assert.ok(last.x < 0.5 && last.x > 0.1, "left of center expected: " + JSON.stringify(last));
  st = session.getState();
  assert.ok(st.preview && st.preview.approximate === true);
  assert.equal(fake.sent().filter((m) => m.type === "aim").length, 0,
    "calibration preview must never emit aim frames");
});

test("live session: after calibration preview uses actual normalized coords incl recenter", () => {
  const { session, clock, fake } = makeSession();
  ready(session, fake, { livePhase: "waiting" });
  session.setMotionEnabled(true);
  session.recalibrate();
  calibrate(session, clock);
  // Game launched / slot ready: preview still tracks normalized aim coords.
  session.socketMessage({ type: "live", phase: "playing" });
  session.socketMessage({ type: "status", active: true });
  fake.clear();
  const probe = idealRay(0.25, 0.75);
  drive(session, clock, probe);
  const st = session.getState();
  assert.equal(st.calibrated, true);
  assert.equal(st.active, true);
  assert.equal(st.livePhase, "playing");
  const previews = fake.sent().filter((m) => m.type === "preview");
  assert.ok(previews.length > 0, "no calibrated preview");
  const last = previews[previews.length - 1];
  assertPreviewMessage(last);
  const aims = fake.sent().filter((m) => m.type === "aim");
  assert.ok(aims.length > 0);
  const lastAim = aims[aims.length - 1];
  assert.ok(Math.abs(last.x - lastAim.x) < 1e-9 &&
    Math.abs(last.y - lastAim.y) < 1e-9,
    "preview must equal normalized aim while ready: " +
    JSON.stringify({ last, lastAim }));
  const mapped = mapRay(aim.validateCalibration([
    { label: "center", ray: cornerRays().center },
    { label: "TL", ray: cornerRays().TL }, { label: "TR", ray: cornerRays().TR },
    { label: "BR", ray: cornerRays().BR }, { label: "BL", ray: cornerRays().BL }
  ]).calibration, probe);
  assert.ok(Math.abs(last.x - mapped.x) < 1e-9, JSON.stringify({ last, mapped }));
  assert.ok(Math.abs(last.y - mapped.y) < 1e-9, JSON.stringify({ last, mapped }));
  assert.equal(st.preview && st.preview.approximate, false);
  // Recenter changes the actual aim coords; preview follows within one tick.
  const offset = idealRay(0.5, 0.5);
  drive(session, clock, offset);
  const before = fake.sent().filter((m) => m.type === "preview").pop();
  assert.ok(Math.abs(before.x - 0.5) < 0.05, JSON.stringify(before));
  // Hold steady at the same ray and tap CENTER; calibration recenters.
  clock.advance(20);
  session.orientation(orientationForRay(offset, 0), clock.now());
  // Need a stable window before center() accepts.
  drive(session, clock, offset, { steps: 7, step: 20 });
  assert.equal(session.center(), true, session.getState().lastCenterError);
  fake.clear();
  const shifted = idealRay(0.8, 0.5);
  drive(session, clock, shifted);
  const after = fake.sent().filter((m) => m.type === "preview").pop();
  assert.ok(after && after.x > 0.5, "preview did not follow recenter: " + JSON.stringify(after));
  // Center of the new frame is now the shifted ray -> recenter to it.
  drive(session, clock, shifted, { steps: 7, step: 20 });
  assert.equal(session.center(), true, session.getState().lastCenterError);
  fake.clear();
  drive(session, clock, shifted, { steps: 6, step: 20 });
  const centered = fake.sent().filter((m) => m.type === "preview").pop();
  assert.ok(centered && Math.abs(centered.x - 0.5) < 0.02 &&
    Math.abs(centered.y - 0.5) < 0.02, "recenter not reflected: " + JSON.stringify(centered));
});

test("live session: preview stops on hide/stale/recalibrate/unpair and non-live/TC1 unchanged", () => {
  const { session, clock, fake } = makeSession();
  ready(session, fake);
  session.setMotionEnabled(true);
  session.recalibrate();
  drive(session, clock, cornerRays().center);
  assert.equal(session.capture(), true);
  fake.clear();
  drive(session, clock, idealRay(0.2, 0.5), { steps: 4, step: 20 });
  assert.ok(fake.sent().some((m) => m.type === "preview"));
  // Hidden/background sends pause and stops previews.
  fake.clear();
  session.setHidden(true);
  assert.ok(fake.sent().some((m) => m.type === "pause"));
  fake.clear();
  const ev = orientationForRay(idealRay(0.3, 0.5), 0);
  for (let i = 0; i < 4; i++) {
    clock.advance(20);
    session.orientation(ev, clock.now());
    session.tick(clock.now());
  }
  assert.equal(fake.sent().filter((m) => m.type === "preview").length, 0);
  // Stale sensor stops previews and triggers pause.
  session.setHidden(false);
  fake.clear();
  clock.advance(900);
  session.tick(clock.now());
  assert.ok(fake.sent().some((m) => m.type === "pause"));
  fake.clear();
  session.tick(clock.now());
  assert.equal(fake.sent().filter((m) => m.type === "preview").length, 0);
  // Recalibrate clears local preview and returns to no-sight before CENTER.
  drive(session, clock, idealRay(0.4, 0.5));
  fake.clear();
  session.recalibrate();
  assert.ok(fake.sent().some((m) => m.type === "calibrated" && m.on === false));
  assert.ok(fake.sent().some((m) => m.type === "pause"));
  assert.equal(session.getState().preview, null);
  assert.equal(session.getState().previewHint, "Aim phone at the glowing ring; diamond = rough preview only");
  fake.clear();
  drive(session, clock, idealRay(0.4, 0.5));
  assert.equal(fake.sent().filter((m) => m.type === "preview").length, 0);

  // Non-live TC1 session never emits preview messages (normal modes unchanged).
  {
    const c = makeClock();
    const f = makeTransport();
    const s = createSession({
      token: TEST_TOKEN, viewport: { width: 390, height: 844 },
      now: c.now, setTimeout: c.setTimeout, clearTimeout: c.clearTimeout,
      transport: f.transport, random: () => 0.5
    });
    s.socketOpened();
    s.socketMessage({ type: "ready", active: true, game: "timecris", player: 1 });
    s.setMotionEnabled(true);
    s.recalibrate();
    drive(s, c, cornerRays().center);
    assert.equal(s.capture(), true);
    for (const label of ["TL", "TR", "BR", "BL"]) {
      drive(s, c, cornerRays()[label]);
      assert.equal(s.capture(), true);
    }
    drive(s, c, idealRay(0.3, 0.3));
    assert.equal(f.sent().filter((m) => m.type === "preview").length, 0);
    assert.ok(f.sent().some((m) => m.type === "aim"));
  }
  // TC2 test-only mode (live:false) also never emits preview.
  {
    const c = makeClock();
    const f = makeTransport();
    const s = createSession({
      token: TEST_TOKEN, viewport: { width: 390, height: 844 },
      now: c.now, setTimeout: c.setTimeout, clearTimeout: c.clearTimeout,
      transport: f.transport, random: () => 0.5
    });
    s.socketOpened();
    s.socketMessage({ type: "ready", active: true, game: "timecrs2", player: 1 });
    s.setMotionEnabled(true);
    s.recalibrate();
    drive(s, c, cornerRays().center);
    assert.equal(s.capture(), true);
    drive(s, c, idealRay(0.4, 0.4));
    assert.equal(f.sent().filter((m) => m.type === "preview").length, 0);
  }
});
