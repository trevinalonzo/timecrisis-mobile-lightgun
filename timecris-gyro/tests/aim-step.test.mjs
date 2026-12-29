// Live-only requested calibration step signal: syncs the Mac dashboard target
// highlight (including first CENTER and resets), never affects aim/gate/launch.
import test from "node:test";
import assert from "node:assert/strict";
import * as aim from "../static/aim.js";

const { createSession, normalizeRay, rayFromAngles, radToDeg, yawOf, pitchOf } = aim;
const TEST_TOKEN = "TEST_TOKEN_step_sentinel_not_a_secret";

function idealRay(s, t) { return normalizeRay({ x: s - 0.5, y: 1, z: 0.35 - t * 0.7 }); }
function orientationForRay(ray, gammaDeg = 0) {
  const r = normalizeRay(ray);
  return { alpha: radToDeg(yawOf(r)), beta: radToDeg(pitchOf(r)), gamma: gammaDeg };
}
function makeClock(start = 1000) {
  let t = start, nextId = 1, timers = [];
  return {
    now: () => t,
    setTimeout: (fn, delay) => { const id = nextId++; timers.push({ id, at: t + Math.max(0, delay || 0), fn }); return id; },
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
  return {
    transport: {
      connect() { log.push({ kind: "connect" }); },
      send(obj) { log.push({ kind: "send", msg: JSON.parse(JSON.stringify(obj)) }); return true; },
      close() { log.push({ kind: "close" }); }
    },
    sent: () => log.filter((e) => e.kind === "send").map((e) => e.msg)
  };
}
function setup(live = true) {
  const clock = makeClock();
  const fake = makeTransport();
  const session = createSession({
    token: TEST_TOKEN, viewport: { width: 390, height: 844 },
    now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    transport: fake.transport, random: () => 0.5
  });
  session.setMotionEnabled(true);
  session.socketOpened();
  session.socketMessage({
    type: "ready", active: false, game: "timecrs2", player: 1,
    live, livePhase: "waiting", mode: "solo"
  });
  return { session, clock, fake };
}
function drive(session, clock, ray, steps = 9) {
  const ev = orientationForRay(ray, 40);
  for (let i = 0; i < steps; i++) {
    clock.advance(20);
    assert.equal(session.orientation(ev, clock.now()), true);
    session.tick(clock.now());
  }
}
function steps(fake) { return fake.sent().filter((m) => m.type === "step"); }

test("live step signal: first CENTER, each next target, clear on finish, reconnect resends", () => {
  const { session, clock, fake } = setup(true);
  session.recalibrate();
  assert.deepEqual(steps(fake), [{ type: "step", step: 0 }], "recalibrate must request CENTER first");
  const rays = [idealRay(0.5, 0.5), idealRay(0, 0), idealRay(1, 0), idealRay(1, 1), idealRay(0, 1)];
  const labels = ["center", "TL", "TR", "BR", "BL"];
  for (let i = 0; i < 4; i++) {
    drive(session, clock, rays[i]);
    assert.equal(session.getState().requestedStep, labels[i]);
    const before = steps(fake).length;
    assert.equal(session.capture(), true, session.getState().lastCalibError);
    const sent = steps(fake).slice(before);
    assert.deepEqual(sent, [{ type: "step", step: i + 1 }], "capture must advance highlight");
    assert.equal(session.getState().requestedStep, labels[i + 1]);
  }
  // Reconnect mid-calibration re-emits calibrated:false then current step.
  session.socketClosed(1006, "drop");
  session.socketOpened();
  session.socketMessage({
    type: "ready", active: false, game: "timecrs2", player: 1,
    live: true, livePhase: "waiting", mode: "solo"
  });
  const tail = fake.sent().slice(-3);
  assert.deepEqual(tail, [
    { type: "pair", token: TEST_TOKEN },
    { type: "calibrated", on: false },
    { type: "step", step: 4 }
  ]);
  const beforeFinal = steps(fake).length;
  drive(session, clock, rays[4]);
  assert.equal(session.capture(), true, session.getState().lastCalibError);
  assert.equal(session.getState().calibrated, true);
  const finalSteps = steps(fake).slice(beforeFinal);
  assert.deepEqual(finalSteps, [{ type: "step", step: null }], "finish must clear highlight");
  assert.ok(fake.sent().some((m) => m.type === "calibrated" && m.on === true));
  // Step is display-only: no aim/fire emitted just by step calibration traffic.
  assert.equal(fake.sent().filter((m) => m.type === "aim").length, 0);
  assert.equal(fake.sent().filter((m) => m.type === "fire").length, 0);
});

test("live step signal: validation failure resets to CENTER, pause clears then resume resyncs, non-live never sends", () => {
  const { session, clock, fake } = setup(true);
  session.recalibrate();
  // Five identical stable captures fail validation -> reset step 0 + calibrated false.
  const same = idealRay(0.5, 0.5);
  for (let i = 0; i < 5; i++) {
    drive(session, clock, same);
    session.capture();
  }
  const lastSteps = steps(fake).slice(-2);
  assert.deepEqual(lastSteps, [{ type: "step", step: 4 }, { type: "step", step: 0 }]);
  assert.ok(fake.sent().some((m) => m.type === "calibrated" && m.on === false));
  assert.equal(session.getState().calibStep, 0);
  // Advance one step, then hide -> pause clears server highlight; resume resends.
  drive(session, clock, idealRay(0.5, 0.5));
  assert.equal(session.capture(), true, session.getState().lastCalibError);
  assert.equal(session.getState().requestedStep, "TL");
  const beforeHide = steps(fake).length;
  session.setHidden(true);
  clock.advance(1600);
  assert.ok(fake.sent().some((m) => m.type === "pause"));
  clock.advance(20);
  session.tick(clock.now());
  assert.ok(fake.sent().slice(beforeHide).some((m) => m.type === "pause"));
  const beforeResume = steps(fake).length;
  session.setHidden(false);
  drive(session, clock, idealRay(0.5, 0.5));
  assert.deepEqual(steps(fake).slice(beforeResume), [{ type: "step", step: 1 }],
    "resuming calibration must resync the requested target");
  // Non-live session never sends step messages.
  const nl = setup(false);
  nl.session.recalibrate();
  drive(nl.session, nl.clock, idealRay(0.5, 0.5));
  nl.session.capture();
  assert.deepEqual(steps(nl.fake), []);
});
