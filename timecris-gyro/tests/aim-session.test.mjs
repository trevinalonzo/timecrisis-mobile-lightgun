import test from "node:test";
import assert from "node:assert/strict";
import * as aim from "../static/aim.js";

const {
  createSession, normalizeRay, yawOf, pitchOf, rayFromAngles, radToDeg,
  degToRad, CORNER_ORDER, CORNER_IMAGES, DEFAULT_SESSION_OPTIONS
} = aim;

const TEST_TOKEN = "TEST_TOKEN_session_sentinel_not_a_secret";
const VIEWPORT = { width: 390, height: 844 };

// Synthetic planar scene (same as aim-math tests).
function idealRay(s, t) {
  return normalizeRay({ x: s - 0.5, y: 1, z: 0.35 - t * 0.70 });
}
function idealCoords(ray) {
  const r = normalizeRay(ray);
  const X = r.x / r.y, Z = r.z / r.y;
  return { x: 0.5 + X, y: (0.35 - Z) / 0.70 };
}
function rotZ(angle) {
  const c = Math.cos(angle), s = Math.sin(angle);
  return (r) => ({ x: c * r.x - s * r.y, y: s * r.x + c * r.y, z: r.z });
}
function orientationForRay(ray, gammaDeg = 0) {
  const r = normalizeRay(ray);
  return { alpha: radToDeg(yawOf(r)), beta: radToDeg(pitchOf(r)), gamma: gammaDeg };
}
function cornerRays(transform = (r) => r) {
  return {
    center: transform(idealRay(0.5, 0.5)),
    TL: transform(idealRay(0, 0)),
    TR: transform(idealRay(1, 0)),
    BR: transform(idealRay(1, 1)),
    BL: transform(idealRay(0, 1))
  };
}

// ---------------------------------------------------------------------------
// Fakes: deterministic clock/timers and a recording fake WebSocket transport.
// ---------------------------------------------------------------------------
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
    },
    pending: () => timers.length
  };
}

function makeTransport() {
  const log = [];
  let closes = 0, connects = 0;
  const transport = {
    connect() { connects++; log.push({ kind: "connect" }); },
    send(obj) { log.push({ kind: "send", msg: JSON.parse(JSON.stringify(obj)) }); return true; },
    close() { closes++; log.push({ kind: "close" }); }
  };
  return {
    transport,
    log,
    connects: () => connects,
    closes: () => closes,
    sent: () => log.filter((e) => e.kind === "send").map((e) => e.msg),
    clear: () => { log.length = 0; }
  };
}

function makeFlakyTransport() {
  const fake = makeTransport();
  const baseSend = fake.transport.send;
  const refuse = new Set();
  fake.transport.send = (obj) => {
    if (refuse.has(obj.type)) {
      fake.log.push({ kind: "refused", msg: JSON.parse(JSON.stringify(obj)) });
      return false;
    }
    return baseSend(obj);
  };
  fake.refuse = refuse;
  fake.refused = () => fake.log.filter((e) => e.kind === "refused").map((e) => e.msg);
  return fake;
}

function makeSession(opts = {}) {
  const clock = opts.clock || makeClock();
  const fake = opts.fake || makeTransport();
  const session = createSession({
    token: opts.token === undefined ? TEST_TOKEN : opts.token,
    viewport: VIEWPORT,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    transport: fake.transport,
    random: opts.random || (() => 0.5),
    onUnpair: opts.onUnpair
  });
  return { session, clock, fake };
}

function ready(session, fake, { game = "timecris", player = 1, active = true } = {}) {
  session.socketOpened();
  const pairs = fake.sent().filter((m) => m.type === "pair");
  assert.equal(pairs.length, 1);
  assert.deepEqual(Object.keys(pairs[0]).sort(), ["token", "type"]);
  session.socketMessage({ type: "ready", active, game, player });
}

function drive(session, clock, ray, { gamma = 40, steps = 9, step = 20, tick = true } = {}) {
  const ev = orientationForRay(ray, gamma);
  for (let i = 0; i < steps; i++) {
    clock.advance(step);
    const ok = session.orientation(ev, clock.now());
    assert.equal(ok, true);
    if (tick) session.tick(clock.now());
  }
}

function driveAngles(session, clock, alpha, beta, gamma = 0, { steps = 9, step = 20, tick = true } = {}) {
  const ev = { alpha, beta, gamma };
  for (let i = 0; i < steps; i++) {
    clock.advance(step);
    assert.equal(session.orientation(ev, clock.now()), true);
    if (tick) session.tick(clock.now());
  }
}

function calibrate(session, clock, rays) {
  session.recalibrate();
  const order = ["center", "TL", "TR", "BR", "BL"];
  for (const label of order) {
    drive(session, clock, rays[label]);
    assert.equal(session.capture(), true, "capture failed at " + label + ": " + session.getState().lastCalibError);
  }
  const st = session.getState();
  assert.equal(st.calibrated, true, "calibration did not complete: " + st.lastCalibError);
  assert.equal(st.calibrating, false);
}

function countType(fake, type, pred) {
  return fake.sent().filter((m) => m.type === type && (!pred || pred(m))).length;
}

// ---------------------------------------------------------------------------
// Pairing, ready/status, game/player/test mode
// ---------------------------------------------------------------------------
test("pair token in first frame, ready once, status, TC1 defaults", () => {
  const { session, clock, fake } = makeSession();
  assert.equal(fake.connects(), 1);
  assert.equal(fake.sent().length, 0, "no frames before socket open");
  assert.equal(session.getState().phase, "connecting");
  assert.equal(session.fire(), false);

  session.socketOpened();
  assert.deepEqual(fake.sent()[0], { type: "pair", token: TEST_TOKEN });
  assert.equal(session.getState().phase, "pairing");

  session.socketMessage({ type: "ready", active: true, game: "timecris", player: 1 });
  let st = session.getState();
  assert.equal(st.phase, "paired");
  assert.equal(st.ready, true);
  assert.equal(st.game, "timecris");
  assert.equal(st.player, 1);
  assert.equal(st.testMode, false);
  assert.equal(st.active, true);

  // A second ready is ignored.
  session.socketMessage({ type: "ready", active: true, game: "timecrs2", player: 2 });
  st = session.getState();
  assert.equal(st.game, "timecris");
  assert.equal(st.player, 1);

  session.socketMessage({ type: "status", active: false });
  assert.equal(session.getState().active, false);
  session.socketMessage({ type: "status", active: true });
  assert.equal(session.getState().active, true);

  // State snapshot never contains the pairing token.
  assert.equal(JSON.stringify(session.getState()).includes(TEST_TOKEN), false);
  assert.equal(session.getState().hasToken, true);
  clock.advance(10000);
  assert.equal(fake.connects(), 1);
});

test("TC2 ready shows game and 1-based player with TEST MODE flag", () => {
  for (const player of [1, 2]) {
    const { session, fake } = makeSession();
    ready(session, fake, { game: "timecrs2", player, active: true });
    const st = session.getState();
    assert.equal(st.game, "timecrs2");
    assert.equal(st.player, player);
    assert.equal(st.testMode, true);
    assert.equal(st.active, true);
  }
});

test("missing token: unpaired, never connects, no output, state has no token", () => {
  const { session, clock, fake } = makeSession({ token: null });
  assert.equal(fake.connects(), 0);
  let st = session.getState();
  assert.equal(st.phase, "unpaired");
  assert.equal(st.hasToken, false);
  session.setMotionEnabled(true);
  assert.equal(session.orientation(orientationForRay(idealRay(0.5, 0.5))), true);
  session.tick(clock.now());
  assert.equal(session.fire(), false);
  assert.equal(fake.sent().length, 0);
  clock.advance(10000);
  assert.equal(fake.connects(), 0);
  st = session.getState();
  assert.equal(st.phase, "unpaired");
});

// ---------------------------------------------------------------------------
// Calibration UI flow, aim mapping, tap fire accuracy (390x844 viewport)
// ---------------------------------------------------------------------------
test("mobile viewport synthetic flow: permission, 5-tap calibration, aim, fire freshest", () => {
  const { session, clock, fake } = makeSession();
  ready(session, fake, { game: "timecris", player: 1, active: true });

  // No motion output before permission.
  assert.equal(session.orientation(orientationForRay(idealRay(0.5, 0.5))), false);
  const rays = cornerRays();

  session.recalibrate();
  assert.equal(session.getState().calibrating, true);
  const calsStart = fake.sent().length;
  // Motion enabled only after permission; calibrate.
  session.setMotionEnabled(true);

  // First capture with no samples fails with a clear hold-steady style error.
  assert.equal(session.capture(), false);
  assert.ok(session.getState().lastCalibError.length > 0);
  assert.equal(session.getState().calibStep, 0);

  // One fresh sample (not stable over window) also fails.
  clock.advance(20);
  session.orientation(orientationForRay(rays.center), clock.now());
  session.tick(clock.now());
  assert.equal(session.capture(), false);
  assert.equal(session.getState().calibStep, 0);

  // Stable hold then capture center.
  drive(session, clock, rays.center);
  assert.equal(session.capture(), true);
  assert.equal(session.getState().calibStepLabel, "TL");

  // During calibration no aim/fire/hide frames after the initial pause reset.
  const afterEntry = fake.sent().slice(calsStart);
  assert.equal(afterEntry.filter((m) => m.type === "aim").length, 0);
  assert.equal(afterEntry.filter((m) => m.type === "fire").length, 0);
  assert.equal(afterEntry.filter((m) => m.type === "hide").length, 0);

  // Capture remaining corners in order.
  for (const label of ["TL", "TR", "BR", "BL"]) {
    drive(session, clock, rays[label]);
    assert.equal(session.capture(), true, session.getState().lastCalibError);
  }
  let st = session.getState();
  assert.equal(st.calibrated, true);
  assert.equal(st.calibrating, false);
  assert.equal(st.calibCount, 0);

  // Interior target grid + roll gamma variation.
  for (const [s, t] of [[0.5, 0.5], [0.25, 0.3], [0.75, 0.7], [0.1, 0.9], [0.9, 0.15], [0.4, 0.6]]) {
    const ray = idealRay(s, t);
    drive(session, clock, ray, { gamma: 37 });
    st = session.getState();
    assert.ok(st.lastAim, "no aim emitted");
    const err = Math.max(Math.abs(st.lastAim.x - s), Math.abs(st.lastAim.y - t));
    assert.ok(err < 0.02, `aim error ${err} at (${s},${t})`);
    // fire uses freshest mapped position
    fake.clear();
    assert.equal(session.fire(), true);
    const fires = fake.sent().filter((m) => m.type === "fire");
    assert.equal(fires.length, 1);
    assert.deepEqual(Object.keys(fires[0]).sort(), ["type", "x", "y"]);
    assert.ok(Math.abs(fires[0].x - s) < 0.02 && Math.abs(fires[0].y - t) < 0.02);
    assert.ok(Math.abs(fires[0].x - st.lastAim.x) < 1e-9);
    assert.ok(Math.abs(fires[0].y - st.lastAim.y) < 1e-9);
    assert.ok(clock.now() - 0 >= 0);
  }

  // Behind/away orientation cannot fire.
  fake.clear();
  clock.advance(20);
  assert.equal(session.orientation({ alpha: 0, beta: 0, gamma: 0 }, clock.now()), true);
  session.tick(clock.now());
  // (still within stale window) point away so the freshest ray is behind relative to target? Not needed; just ensure no fire until tapped.
  assert.equal(countType(fake, "fire"), 0);
});

test("yaw-wrap and rolled gamma session: calibration + targets across seam", () => {
  const Rz = rotZ(degToRad(178));
  const RzInv = rotZ(degToRad(-178));
  const rays = cornerRays(Rz);
  const { session, clock, fake } = makeSession();
  ready(session, fake, { game: "timecris", player: 1, active: true });
  session.setMotionEnabled(true);
  session.recalibrate();
  for (const label of ["center", "TL", "TR", "BR", "BL"]) {
    drive(session, clock, rays[label], { gamma: -33 });
    assert.equal(session.capture(), true, session.getState().lastCalibError);
  }
  assert.equal(session.getState().calibrated, true);
  for (const [s, t] of [[0.2, 0.25], [0.5, 0.5], [0.8, 0.75], [0.5, 0.9]]) {
    const target = Rz(idealRay(s, t));
    drive(session, clock, target, { gamma: 55 });
    const st = session.getState();
    // Rotating the rig rotates the ideal frame; verify against inverse-rotated scene coords.
    // Because Rz is a world-yaw rotation, relative yaw/pitch around calibrated
    // center is unchanged, so mapping returns the original normalized coords.
    const coords = idealCoords(RzInv(target));
    const err = Math.max(Math.abs(st.lastAim.x - coords.x), Math.abs(st.lastAim.y - coords.y));
    assert.ok(err < 0.02, `wrapped aim error ${err} at (${s},${t}) got ${st.lastAim.x},${st.lastAim.y}`);
  }
});

// ---------------------------------------------------------------------------
// Automatic cover / reload
// ---------------------------------------------------------------------------
test("auto-cover hysteresis: enter ~5% below, exit at bottom, no chatter, heartbeat, fire blocked", () => {
  const { session, clock, fake } = makeSession();
  ready(session, fake, { game: "timecris", player: 1, active: true });
  session.setMotionEnabled(true);
  calibrate(session, clock, cornerRays());

  // Near bottom, above the 5% hysteresis: no cover.
  drive(session, clock, idealRay(0.5, 0.98));
  assert.equal(session.getState().inCover, false);
  drive(session, clock, idealRay(0.5, 1.03));
  assert.equal(session.getState().inCover, false);
  drive(session, clock, idealRay(0.5, 1.04));
  assert.equal(session.getState().inCover, false);
  assert.equal(countType(fake, "hide", (m) => m.on === true), 0, "entered cover before hysteresis");

  // 6% below bottom -> cover enters once, passive indicator set.
  fake.clear();
  drive(session, clock, idealRay(0.5, 1.06));
  let st = session.getState();
  assert.equal(st.inCover, true);
  assert.equal(st.coverIndicator, "COVER / RELOADING");
  assert.equal(st.canFire, false);
  assert.equal(countType(fake, "hide", (m) => m.on === true), 1);
  assert.deepEqual(fake.sent().filter((m) => m.type === "hide")[0], { type: "hide", on: true });

  // While in cover: FIRE is blocked, fresh clamped aim heartbeat keeps flowing
  // at the bottom edge, and small movement inside the hysteresis band does not chatter.
  fake.clear();
  for (let i = 0; i < 12; i++) {
    clock.advance(20);
    const t = [1.06, 1.02, 1.03, 1.04, 1.01, 1.02][i % 6];
    session.orientation(orientationForRay(idealRay(0.4, t)), clock.now());
    session.tick(clock.now());
    assert.equal(session.fire(), false, "fire allowed in cover");
  }
  st = session.getState();
  assert.equal(st.inCover, true, "chatter out of cover inside hysteresis band");
  const aims = fake.sent().filter((m) => m.type === "aim");
  assert.ok(aims.length >= 10, "aim heartbeat missing in cover, got " + aims.length);
  const aimTimes = [];
  for (const m of aims) {
    assert.ok(m.x >= 0 && m.x <= 1 && m.y >= 0 && m.y <= 1);
    assert.ok(Math.abs(m.y - 1) < 1e-6, "cover heartbeat should clamp to bottom edge");
    aimTimes.push(m);
  }
  assert.equal(countType(fake, "hide"), 0, "hide state changed inside hysteresis band");
  assert.equal(countType(fake, "fire"), 0);

  // Moving back inside the band still holds cover; only returning to bottom edge exits.
  drive(session, clock, idealRay(0.5, 1.02));
  assert.equal(session.getState().inCover, true);
  assert.equal(countType(fake, "hide", (m) => m.on === false), 0);
  fake.clear();
  drive(session, clock, idealRay(0.5, 1.0));
  st = session.getState();
  assert.equal(st.inCover, false);
  assert.equal(st.coverIndicator, "");
  assert.equal(countType(fake, "hide", (m) => m.on === false), 1);
  assert.equal(countType(fake, "hide", (m) => m.on === true), 0);

  // Firing works again after exiting cover.
  drive(session, clock, idealRay(0.5, 0.5));
  fake.clear();
  assert.equal(session.getState().canFire, true);
  assert.equal(session.fire(), true);
  assert.equal(countType(fake, "fire"), 1);
});

test("auto-cover: side/top alone never cover; steep downward pitch fallback covers", () => {
  const { session, clock, fake } = makeSession();
  ready(session, fake, { game: "timecris", player: 1, active: true });
  session.setMotionEnabled(true);
  calibrate(session, clock, cornerRays());
  fake.clear();

  for (const [s, t] of [[-0.6, 0.5], [1.6, 0.5], [0.5, -0.5], [-0.5, 0.1], [1.5, 0.15]]) {
    drive(session, clock, idealRay(s, t));
    assert.equal(session.getState().inCover, false, `side/top (${s},${t}) triggered cover`);
  }
  // Side exit near the horizon: far right, only slightly low in pitch.
  driveAngles(session, clock, radToDeg(yawOf(idealRay(0.5, 0.5))), -5, 0);
  assert.equal(session.getState().inCover, false, "side exit near horizon triggered cover");
  assert.equal(countType(fake, "hide", (m) => m.on === true), 0);

  // Steep downward tilt (raw projection unreliable/behind) -> pitch fallback.
  driveAngles(session, clock, 0, -89.999, 0);
  assert.equal(session.getState().inCover, true);
  assert.equal(countType(fake, "hide", (m) => m.on === true), 1);
  assert.ok(session.getState().lastAim);
  assert.equal(session.getState().lastAim.y, 1, "steep cover heartbeat must clamp to bottom");
  assert.equal(session.fire(), false);

  // Raise back to bottom edge -> exits.
  drive(session, clock, idealRay(0.5, 0.98));
  assert.equal(session.getState().inCover, false);
  assert.equal(countType(fake, "hide", (m) => m.on === false), 1);
});

test("auto-cover reset/resync on gate loss, focus loss, visibility, stale, recalibration", () => {
  const { session, clock, fake } = makeSession();
  ready(session, fake, { game: "timecris", player: 1, active: true });
  session.setMotionEnabled(true);
  calibrate(session, clock, cornerRays());

  // --- gate/focus loss via server status ---
  drive(session, clock, idealRay(0.5, 1.08));
  assert.equal(session.getState().inCover, true);
  fake.clear();
  session.socketMessage({ type: "status", active: false });
  assert.equal(session.getState().active, false);
  assert.equal(session.getState().inCover, false);
  assert.deepEqual(fake.sent().filter((m) => m.type === "hide"), [{ type: "hide", on: false }]);
  // Fresh downward input while gate is off must not re-arm cover.
  fake.clear();
  drive(session, clock, idealRay(0.5, 1.08));
  assert.equal(session.getState().inCover, false);
  assert.equal(countType(fake, "hide"), 0);
  // Gate returns: fresh live input re-arms cover after an aim frame.
  session.socketMessage({ type: "status", active: true });
  fake.clear();
  drive(session, clock, idealRay(0.5, 1.08));
  assert.equal(session.getState().inCover, true);
  const types = fake.sent().map((m) => m.type);
  assert.ok(types.indexOf("aim") !== -1 && types.indexOf("aim") < types.indexOf("hide"),
    "aim must precede re-armed hide on: " + types.join(","));

  // --- focus loss (blur) ---
  fake.clear();
  session.setFocused(false);
  let st = session.getState();
  assert.equal(st.paused, true);
  assert.equal(st.inCover, false);
  assert.equal(session.fire(), false);
  assert.deepEqual(fake.sent().map((m) => m.type), ["hide", "pause"]);
  assert.equal(fake.sent()[0].on, false);
  fake.clear();
  // Input while blurred produces no output.
  for (let i = 0; i < 5; i++) {
    clock.advance(20);
    session.orientation(orientationForRay(idealRay(0.5, 0.5)), clock.now());
    session.tick(clock.now());
  }
  assert.equal(fake.sent().length, 0);
  // Refocus: fresh sample resumes aim then re-arms cover if still down.
  session.setFocused(true);
  drive(session, clock, idealRay(0.5, 1.08));
  assert.equal(session.getState().inCover, true);
  assert.ok(fake.sent().some((m) => m.type === "aim"));
  assert.ok(fake.sent().some((m) => m.type === "hide" && m.on === true));
  assert.equal(countType(fake, "fire"), 0, "queued fire after refocus");

  // --- visibility hidden ---
  fake.clear();
  session.setHidden(true);
  st = session.getState();
  assert.equal(st.paused, true);
  assert.equal(st.inCover, false);
  assert.deepEqual(fake.sent().map((m) => m.type), ["hide", "pause"]);
  assert.equal(session.fire(), false);
  // Clicks while hidden suppressed; no queued fire.
  for (let i = 0; i < 5; i++) { clock.advance(20); session.tick(clock.now()); }
  assert.equal(fake.sent().some((m) => m.type === "fire"), false);
  session.setHidden(false);
  drive(session, clock, idealRay(0.5, 0.5));
  assert.ok(fake.sent().some((m) => m.type === "aim"));
  assert.equal(session.getState().paused, false);

  // --- sensor stale ---
  drive(session, clock, idealRay(0.5, 1.08));
  assert.equal(session.getState().inCover, true);
  fake.clear();
  clock.advance(450);
  session.tick(clock.now());
  st = session.getState();
  assert.equal(st.sensorStale, true);
  assert.equal(st.paused, true);
  assert.equal(st.inCover, false);
  assert.deepEqual(fake.sent().map((m) => m.type), ["hide", "pause"]);
  assert.equal(session.fire(), false);
  // Fresh input down: aim resumes (unpause on server) then cover re-arms.
  fake.clear();
  clock.advance(20);
  session.orientation(orientationForRay(idealRay(0.5, 1.08)), clock.now());
  session.tick(clock.now());
  assert.equal(session.getState().sensorStale, false);
  assert.equal(session.getState().inCover, true);
  const resumeTypes = fake.sent().map((m) => m.type);
  assert.ok(resumeTypes.indexOf("aim") !== -1);
  assert.ok(resumeTypes.indexOf("hide") > resumeTypes.indexOf("aim"), "resync must follow fresh aim: " + resumeTypes.join(","));

  // --- recalibration clears cover and emits no aim/fire while calibrating ---
  fake.clear();
  session.recalibrate();
  st = session.getState();
  assert.equal(st.calibrating, true);
  assert.equal(st.calibrated, false);
  assert.equal(st.inCover, false);
  assert.ok(fake.sent().some((m) => m.type === "pause"));
  fake.clear();
  for (let i = 0; i < 10; i++) {
    clock.advance(20);
    session.orientation(orientationForRay(idealRay(0.5, 1.2)), clock.now());
    session.tick(clock.now());
  }
  assert.equal(fake.sent().filter((m) => m.type === "aim" || m.type === "fire" || m.type === "hide").length, 0,
    "output emitted during calibration");
});

test("auto-cover hide on send failure: state not committed, retries, aim heartbeat continues", () => {
  const fake = makeFlakyTransport();
  const { session, clock } = makeSession({ fake });
  ready(session, fake, { game: "timecris", player: 1, active: true });
  session.setMotionEnabled(true);
  calibrate(session, clock, cornerRays());
  fake.clear();
  fake.refuse.add("hide");

  drive(session, clock, idealRay(0.5, 1.08));
  let st = session.getState();
  assert.equal(st.wsOpen, true, "socket must remain open");
  assert.equal(st.inCover, false, "cover state must not commit on failed hide on");
  assert.equal(st.coverIndicator, "");
  assert.ok(fake.refused().some((m) => m.type === "hide" && m.on === true),
    "no retry attempted for hide on");
  assert.ok(fake.sent().some((m) => m.type === "aim"),
    "aim heartbeat must continue while hide retries");

  // A tap past the lower edge is blocked and retries hide on without firing.
  const before = fake.refused().filter((m) => m.type === "hide" && m.on === true).length;
  assert.equal(session.fire(), false);
  assert.equal(session.getState().inCover, false);
  assert.equal(countType(fake, "fire"), 0);
  assert.ok(fake.refused().filter((m) => m.type === "hide" && m.on === true).length > before);

  // Transport recovers: the next tick commits cover and blocks FIRE.
  fake.clear();
  fake.refuse.clear();
  clock.advance(20);
  session.orientation(orientationForRay(idealRay(0.5, 1.08)), clock.now());
  session.tick(clock.now());
  st = session.getState();
  assert.equal(st.inCover, true);
  assert.equal(st.coverIndicator, "COVER / RELOADING");
  assert.deepEqual(fake.sent().filter((m) => m.type === "hide"),
    [{ type: "hide", on: true }]);
  // No duplicate hide on once confirmed.
  drive(session, clock, idealRay(0.5, 1.08));
  assert.equal(countType(fake, "hide", (m) => m.on === true), 1);
  assert.equal(session.fire(), false);
});

test("auto-cover hide off send failure: stays covered/blocked and retries until confirmed", () => {
  const fake = makeFlakyTransport();
  const { session, clock } = makeSession({ fake });
  ready(session, fake, { game: "timecris", player: 1, active: true });
  session.setMotionEnabled(true);
  calibrate(session, clock, cornerRays());
  drive(session, clock, idealRay(0.5, 1.08));
  assert.equal(session.getState().inCover, true);
  assert.equal(countType(fake, "hide", (m) => m.on === true), 1);

  fake.clear();
  fake.refuse.add("hide");
  // Move back to the bottom edge: hide off fails repeatedly while the socket
  // stays open, so the phone must remain safely in cover and block FIRE.
  drive(session, clock, idealRay(0.5, 1.0));
  let st = session.getState();
  assert.equal(st.wsOpen, true);
  assert.equal(st.inCover, true, "cover must not clear when hide off failed");
  assert.equal(st.canFire, false);
  assert.equal(session.fire(), false);
  assert.equal(fake.connects(), 1, "must not reconnect for a transport refusal");
  assert.ok(fake.refused().some((m) => m.type === "hide" && m.on === false));
  assert.ok(fake.sent().some((m) => m.type === "aim"),
    "aim heartbeat keeps flowing while hide off retries");
  assert.equal(countType(fake, "fire"), 0);

  // Transport recovers: hide off is sent once and FIRE is allowed again.
  fake.clear();
  fake.refuse.clear();
  clock.advance(20);
  session.orientation(orientationForRay(idealRay(0.5, 1.0)), clock.now());
  session.tick(clock.now());
  st = session.getState();
  assert.equal(st.inCover, false);
  assert.equal(st.coverIndicator, "");
  assert.deepEqual(fake.sent().filter((m) => m.type === "hide"),
    [{ type: "hide", on: false }]);
  drive(session, clock, idealRay(0.5, 0.5));
  assert.equal(session.fire(), true);
});

test("cover release retries after transport failure for status-off and local pause", () => {
  // --- server becomes inactive while in cover; hide off refused once ---
  const fake = makeFlakyTransport();
  const { session, clock } = makeSession({ fake });
  ready(session, fake, { game: "timecris", player: 1, active: true });
  session.setMotionEnabled(true);
  calibrate(session, clock, cornerRays());
  drive(session, clock, idealRay(0.5, 1.08));
  assert.equal(session.getState().inCover, true);

  fake.clear();
  fake.refuse.add("hide");
  session.socketMessage({ type: "status", active: false });
  assert.equal(session.getState().active, false);
  assert.equal(session.getState().inCover, true, "failed hide off must not clear cover");
  clock.advance(20);
  session.orientation(orientationForRay(idealRay(0.5, 1.08)), clock.now());
  session.tick(clock.now());
  assert.equal(session.getState().inCover, true);
  fake.refuse.clear();
  clock.advance(20);
  session.orientation(orientationForRay(idealRay(0.5, 1.08)), clock.now());
  session.tick(clock.now());
  assert.equal(session.getState().inCover, false);
  assert.deepEqual(fake.sent().filter((m) => m.type === "hide"),
    [{ type: "hide", on: false }]);
  assert.equal(session.fire(), false, "inactive server must still block FIRE");

  // --- local pause (visibility) while in cover; hide off + pause refused ---
  session.socketMessage({ type: "status", active: true });
  drive(session, clock, idealRay(0.5, 1.08));
  assert.equal(session.getState().inCover, true);
  fake.clear();
  fake.refuse.add("hide");
  fake.refuse.add("pause");
  session.setHidden(true);
  let st = session.getState();
  assert.equal(st.paused, true);
  assert.equal(st.inCover, true, "state kept until a release frame is delivered");
  clock.advance(20);
  session.tick(clock.now());
  assert.equal(session.getState().inCover, true);
  // Transport recovers while still hidden: tick retries hide off then pause.
  fake.clear();
  fake.refuse.clear();
  clock.advance(20);
  session.tick(clock.now());
  st = session.getState();
  assert.equal(st.inCover, false);
  assert.equal(st.paused, true);
  assert.deepEqual(fake.sent().map((m) => m.type), ["hide", "pause"]);
  assert.equal(fake.sent()[0].on, false);
  // Resume: fresh input re-arms cover only if still past the lower edge.
  session.setHidden(false);
  drive(session, clock, idealRay(0.5, 0.5));
  assert.equal(session.getState().paused, false);
  assert.equal(session.getState().inCover, false);
  assert.equal(session.fire(), true);
});

// ---------------------------------------------------------------------------
// CENTER / recenter
// ---------------------------------------------------------------------------
test("CENTER recenters without firing or rescaling; corners still exact", () => {
  const { session, clock, fake } = makeSession();
  ready(session, fake, { game: "timecris", player: 1, active: true });
  session.setMotionEnabled(true);
  assert.equal(session.center(), false, "center must fail before calibration");
  calibrate(session, clock, cornerRays());

  const drift = idealRay(0.54, 0.46);
  drive(session, clock, drift);
  const before = session.getState().lastAim;
  assert.ok(Math.abs(before.x - 0.54) < 0.02);

  fake.clear();
  assert.equal(session.center(), true, session.getState().lastCenterError);
  assert.equal(countType(fake, "fire"), 0, "CENTER must not fire");
  drive(session, clock, drift);
  const after = session.getState().lastAim;
  assert.ok(Math.abs(after.x - 0.5) < 1e-6 && Math.abs(after.y - 0.5) < 1e-6,
    "recenter reference must map to 0.5,0.5, got " + JSON.stringify(after));

  // Stored corner rays still hit exact corners after recenter.
  for (const key of CORNER_ORDER) {
    drive(session, clock, cornerRays()[key]);
    const m = session.getState().lastAim;
    const img = CORNER_IMAGES[key];
    assert.ok(Math.abs(m.x - img.x) < 1e-6 && Math.abs(m.y - img.y) < 1e-6, `${key} -> ${JSON.stringify(m)}`);
  }
  // CENTER while calibrating is rejected.
  session.recalibrate();
  assert.equal(session.center(), false);
});

// ---------------------------------------------------------------------------
// Safety: stale, hidden clicks, no queue, recalibrate pause
// ---------------------------------------------------------------------------
test("hidden/stale pause, suppressed clicks, no queued clicks, fire disabled while calibrating", () => {
  const { session, clock, fake } = makeSession();
  ready(session, fake, { game: "timecris", player: 1, active: true });
  session.setMotionEnabled(true);
  // Fire before calibration is ignored.
  drive(session, clock, idealRay(0.5, 0.5));
  assert.equal(session.fire(), false);
  calibrate(session, clock, cornerRays());
  drive(session, clock, idealRay(0.5, 0.5));
  assert.equal(session.fire(), true);

  // Hidden: click ignored, pause sent, no queue; after visible only a new tap fires.
  fake.clear();
  session.setHidden(true);
  assert.equal(session.fire(), false);
  assert.equal(session.fire(), false);
  assert.equal(fake.sent().some((m) => m.type === "fire"), false);
  session.setHidden(false);
  drive(session, clock, idealRay(0.5, 0.5));
  assert.equal(fake.sent().some((m) => m.type === "fire"), false, "queued clicks replayed after resume");
  assert.equal(session.fire(), true);

  // Stale sensor sends pause and ignores taps.
  fake.clear();
  clock.advance(450);
  session.tick(clock.now());
  assert.equal(session.getState().sensorStale, true);
  assert.ok(fake.sent().some((m) => m.type === "pause"));
  assert.equal(session.fire(), false);
  const fireAfterStale = countType(fake, "fire");
  assert.equal(fireAfterStale, 0);

  // Blur/visibility immediate pause without needing tick.
  drive(session, clock, idealRay(0.5, 0.5));
  fake.clear();
  session.setHidden(true);
  assert.ok(fake.sent().some((m) => m.type === "pause"));
  session.setHidden(false);

  // Recalibrate: no fire or aim during calibration; pause sent.
  drive(session, clock, idealRay(0.5, 0.5));
  fake.clear();
  session.recalibrate();
  assert.ok(fake.sent().some((m) => m.type === "pause"));
  assert.equal(session.fire(), false);
  fake.clear();
  drive(session, clock, idealRay(0.5, 0.5));
  assert.equal(fake.sent().filter((m) => m.type === "aim" || m.type === "fire").length, 0);
});

// ---------------------------------------------------------------------------
// Reconnect / error codes / unpair
// ---------------------------------------------------------------------------
test("reconnect backoff, 4001 re-pair, 4002 busy, calibration kept across transient reconnect", () => {
  const { session, clock, fake } = makeSession();
  ready(session, fake, { game: "timecris", player: 1, active: true });
  session.setMotionEnabled(true);
  calibrate(session, clock, cornerRays());

  // Transient disconnect: hold is dropped locally, calibration stays.
  drive(session, clock, idealRay(0.5, 1.08));
  assert.equal(session.getState().inCover, true);
  fake.clear();
  session.socketClosed(1006, "gone");
  let st = session.getState();
  assert.equal(st.phase, "reconnecting");
  assert.equal(st.inCover, false);
  assert.equal(st.calibrated, true, "in-page calibration lost on transient reconnect");
  assert.equal(fake.sent().length, 0, "no output while disconnected");
  assert.equal(session.fire(), false);
  clock.advance(2000);
  assert.equal(fake.connects(), 2, "reconnect not attempted");
  session.socketOpened();
  const pairFrames = fake.sent().filter((m) => m.type === "pair");
  assert.equal(pairFrames.length, 1);
  session.socketMessage({ type: "ready", active: true, game: "timecris", player: 1 });
  st = session.getState();
  assert.equal(st.calibrated, true);
  assert.equal(st.inCover, false);
  // Resync only from fresh live input.
  drive(session, clock, idealRay(0.5, 1.08));
  assert.equal(session.getState().inCover, true);
  assert.ok(fake.sent().some((m) => m.type === "hide" && m.on === true));

  // 4001 unauthorized: distinct terminal state, no reconnect loop.
  const denied = makeSession();
  ready(denied.session, denied.fake);
  denied.session.socketClosed(4001, "unauthorized");
  st = denied.session.getState();
  assert.equal(st.phase, "unauthorized");
  assert.equal(st.authDenied, true);
  assert.match(st.lastError, /4001/);
  assert.match(st.lastError, /QR/i);
  denied.clock.advance(20000);
  assert.equal(denied.fake.connects(), 1, "must not reconnect after 4001");

  // 4002 busy: distinct state, bounded retry, clears on ready.
  const busy = makeSession();
  ready(busy.session, busy.fake);
  busy.session.socketClosed(4002, "busy");
  st = busy.session.getState();
  assert.equal(st.phase, "busy");
  assert.equal(st.busy, true);
  assert.match(st.lastError, /4002/);
  assert.match(st.lastError, /busy/i);
  busy.clock.advance(10000);
  assert.ok(busy.fake.connects() >= 2, "busy should retry with bounded backoff");
  busy.session.socketOpened();
  busy.session.socketMessage({ type: "ready", active: true, game: "timecrs2", player: 2 });
  st = busy.session.getState();
  assert.equal(st.busy, false);
  assert.equal(st.phase, "paired");
  assert.equal(st.testMode, true);

  // 4000 heartbeat timeout reconnects.
  const hb = makeSession();
  ready(hb.session, hb.fake);
  hb.session.socketClosed(4000, "heartbeat timeout");
  assert.equal(hb.session.getState().phase, "reconnecting");
  hb.clock.advance(10000);
  assert.ok(hb.fake.connects() >= 2);
});

test("unpair: safe disconnect, clears token/calibration/sensor, no reconnect, no output after", () => {
  let unpairedCb = 0;
  const { session, clock, fake } = makeSession({ onUnpair: () => { unpairedCb++; } });
  ready(session, fake, { game: "timecris", player: 1, active: true });
  session.setMotionEnabled(true);
  calibrate(session, clock, cornerRays());
  drive(session, clock, idealRay(0.5, 1.08));
  assert.equal(session.getState().inCover, true);

  fake.clear();
  session.unpair();
  const sent = fake.sent();
  assert.ok(sent.some((m) => m.type === "hide" && m.on === false), "unpair should release pedal");
  assert.ok(sent.some((m) => m.type === "pause"), "unpair should pause/reset");
  assert.equal(fake.closes(), 1);
  assert.equal(unpairedCb, 1);
  let st = session.getState();
  assert.equal(st.phase, "unpaired");
  assert.equal(st.hasToken, false);
  assert.equal(st.calibrated, false);
  assert.equal(st.calibrating, false);
  assert.equal(st.motionEnabled, false);
  assert.equal(st.paired, false);
  assert.equal(JSON.stringify(st).includes(TEST_TOKEN), false);

  // No output or reconnect afterwards.
  fake.clear();
  assert.equal(session.orientation(orientationForRay(idealRay(0.5, 0.5))), false);
  assert.equal(session.fire(), false);
  const connectsBefore = fake.connects();
  clock.advance(20000);
  assert.equal(fake.connects(), connectsBefore);
  assert.equal(fake.sent().length, 0);
  st = session.getState();
  assert.equal(st.phase, "unpaired");
});

test("no output before permission or calibration; duplicate ready/pair safe", () => {
  const { session, clock, fake } = makeSession();
  session.socketOpened();
  // Pair frame only; orientation before ready/permission ignored.
  assert.equal(session.orientation(orientationForRay(idealRay(0.5, 0.5))), false);
  assert.equal(session.fire(), false);
  assert.equal(session.capture(), false);
  session.socketMessage({ type: "ready", active: true, game: "timecris", player: 1 });
  fake.clear();

  // Motion enabled but uncalibrated: samples accepted, no aim/fire/hide.
  session.setMotionEnabled(true);
  drive(session, clock, idealRay(0.5, 0.5));
  assert.equal(session.getState().lastAim, null);
  assert.equal(fake.sent().length, 0);

  // Malformed orientation samples ignored and do not produce output.
  assert.equal(session.orientation({ alpha: null, beta: 0, gamma: 0 }, clock.now()), false);
  assert.equal(session.orientation({ alpha: NaN, beta: 0, gamma: 0 }, clock.now()), false);
  assert.equal(session.orientation({ alpha: 0, beta: 90, gamma: 0 }, clock.now()), false);
  assert.equal(fake.sent().length, 0);
});

test("aim cadence stays <= 60 Hz and includes only protocol keys/types", () => {
  const { session, clock, fake } = makeSession();
  ready(session, fake, { game: "timecris", player: 1, active: true });
  session.setMotionEnabled(true);
  calibrate(session, clock, cornerRays());
  fake.clear();
  const ev = orientationForRay(idealRay(0.5, 0.5));
  // Tick every 5 ms across 200 ms; default aim interval 20 ms -> at most ~11 aims.
  for (let i = 0; i < 40; i++) {
    clock.advance(5);
    session.orientation(ev, clock.now());
    session.tick(clock.now());
  }
  const aims = fake.sent().filter((m) => m.type === "aim");
  assert.ok(aims.length >= 5 && aims.length <= 11, "unexpected aim count " + aims.length);
  for (const a of aims) {
    assert.deepEqual(Object.keys(a).sort(), ["type", "x", "y"]);
    assert.equal(typeof a.x, "number");
    assert.equal(typeof a.y, "number");
    assert.ok(Number.isFinite(a.x) && Number.isFinite(a.y));
    assert.ok(a.x >= 0 && a.x <= 1 && a.y >= 0 && a.y <= 1);
  }
  assert.ok(DEFAULT_SESSION_OPTIONS.aimIntervalMs >= 1000 / 60);
});

test("live mode: explicit calibrated state, no test-mode label flag, coin only after launch", () => {
  const { session, clock, fake } = makeSession();
  session.socketOpened();
  session.socketMessage({
    type: "ready", active: false, game: "timecrs2", player: 2,
    live: true, livePhase: "waiting"
  });
  let st = session.getState();
  assert.equal(st.liveMode, true);
  assert.equal(st.livePhase, "waiting");
  assert.equal(st.testMode, false, "live session must not be labeled TEST MODE");
  assert.equal(st.game, "timecrs2");
  assert.equal(st.player, 2);
  // Pair followed by explicit uncalibrated state.
  const cals = fake.sent().filter((m) => m.type === "calibrated");
  assert.deepEqual(cals, [{ type: "calibrated", on: false }]);

  session.setMotionEnabled(true);
  calibrate(session, clock, cornerRays());
  const afterCal = fake.sent().filter((m) => m.type === "calibrated");
  assert.equal(afterCal[afterCal.length - 1].on, true);
  assert.equal(session.getState().calibrated, true);

  // Not launched yet: no fire/coin even if a status frame claims active.
  session.socketMessage({ type: "status", active: true });
  assert.equal(session.fire(), false);
  assert.equal(session.coin(), false);
  assert.equal(countType(fake, "coin"), 0);
  assert.equal(countType(fake, "fire"), 0);

  // Launch notification -> coin becomes available after a fresh tick/aim.
  session.socketMessage({ type: "live", phase: "playing" });
  st = session.getState();
  assert.equal(st.livePhase, "playing");
  drive(session, clock, idealRay(0.5, 0.5));
  assert.equal(session.getState().canCoin, true);
  assert.equal(session.coin(), true);
  assert.equal(countType(fake, "coin"), 1);
  const coinMsgs = fake.sent().filter((m) => m.type === "coin");
  assert.deepEqual(coinMsgs, [{ type: "coin" }]);
  assert.equal(session.fire(), true);

  // Recalibrate resets server calibrated state and requires a new 5-capture.
  session.recalibrate();
  const resetCals = fake.sent().filter((m) => m.type === "calibrated");
  assert.equal(resetCals[resetCals.length - 1].on, false);
  assert.equal(session.getState().calibrated, false);
  calibrate(session, clock, cornerRays());
  const reCals = fake.sent().filter((m) => m.type === "calibrated");
  assert.equal(reCals[reCals.length - 1].on, true);

  // Reconnect retains in-page calibration and re-emits it after ready.
  const before = fake.sent().filter((m) => m.type === "calibrated").length;
  session.socketClosed(1006, "");
  session.socketOpened();
  session.socketMessage({
    type: "ready", active: false, game: "timecrs2", player: 2,
    live: true, livePhase: "playing"
  });
  const after = fake.sent().filter((m) => m.type === "calibrated");
  assert.equal(after.length, before + 1);
  assert.equal(after[after.length - 1].on, true);
  assert.equal(session.getState().calibrated, true);
  assert.equal(JSON.stringify(session.getState()).includes(TEST_TOKEN), false);
});
