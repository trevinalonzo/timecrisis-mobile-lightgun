import test from "node:test";
import assert from "node:assert/strict";
import * as aim from "../static/aim.js";

const {
  DEG, rayFromAngles, yawOf, pitchOf, wrapToPi, rayFromYawPitch,
  tangentBasis, projectRay, angleBetween, normalizeRay,
  validateCalibration, recenterCalibration, mapRay, mapTangent,
  evaluateAutoCover, CORNER_ORDER, CORNER_IMAGES, degToRad, radToDeg
} = aim;

// ---------------------------------------------------------------------------
// Synthetic 3D scene helper.
// A virtual screen is the plane y = 1: X in [-0.5, 0.5], Z in [-0.35, 0.35].
// Physical (non-mirrored) W3C scene: facing the screen, image-left is world -X,
// so X = s - 0.5 and s = 0.5 + X.  t = (0.35 - Z) / 0.70.
// The phone holds f = (0,1,0) (natural portrait +Y pointing at the screen).
// TL has X=-0.5, Z=+0.35; TR X=+0.5, Z=+0.35; BR X=+0.5, Z=-0.35; BL X=-0.5, Z=-0.35.
// Under this convention physical left yaw is POSITIVE (alpha > 0).
// ---------------------------------------------------------------------------
function idealRay(s, t) {
  const X = s - 0.5;
  const Z = 0.35 - t * 0.70;
  return normalizeRay({ x: X, y: 1, z: Z });
}

function idealCoords(ray) {
  const r = normalizeRay(ray);
  const X = r.x / r.y;
  const Z = r.z / r.y;
  return { s: 0.5 + X, t: (0.35 - Z) / 0.70 };
}

function rotAbout(axis, angle) {
  const n = normalizeRay(axis);
  const c = Math.cos(angle), s = Math.sin(angle), C = 1 - c;
  const { x, y, z } = n;
  return (r) => ({
    x: (c + x * x * C) * r.x + (x * y * C - z * s) * r.y + (x * z * C + y * s) * r.z,
    y: (y * x * C + z * s) * r.x + (c + y * y * C) * r.y + (y * z * C - x * s) * r.z,
    z: (z * x * C - y * s) * r.x + (z * y * C + x * s) * r.y + (c + z * z * C) * r.z
  });
}

function invRotAbout(axis, angle) { return rotAbout(axis, -angle); }

function cornerSamples() {
  return [
    { label: "center", ray: idealRay(0.5, 0.5) },
    { label: "TL", ray: idealRay(0, 0) },
    { label: "TR", ray: idealRay(1, 0) },
    { label: "BR", ray: idealRay(1, 1) },
    { label: "BL", ray: idealRay(0, 1) }
  ];
}

function calibrateIdeal() {
  const res = validateCalibration(cornerSamples());
  assert.equal(res.ok, true, res.reason);
  return res.calibration;
}

function orientationForRay(ray, gammaDeg = 0) {
  const r = normalizeRay(ray);
  return {
    alpha: radToDeg(yawOf(r)),
    beta: radToDeg(pitchOf(r)),
    gamma: gammaDeg
  };
}

// ---------------------------------------------------------------------------
// Ray math
// ---------------------------------------------------------------------------
test("W3C ray formula exactness and +Y convention", () => {
  const cases = [
    [0, 0], [90, 0], [180, 0], [270, 0],
    [0, 45], [45, -30], [359, 10], [181, 25]
  ];
  for (const [a, b] of cases) {
    const r = rayFromAngles(a, b, 0);
    const ar = degToRad(a), br = degToRad(b);
    const expected = {
      x: -Math.sin(ar) * Math.cos(br),
      y: Math.cos(ar) * Math.cos(br),
      z: Math.sin(br)
    };
    assert.ok(r, `ray ${a},${b}`);
    assert.ok(Math.abs(r.x - expected.x) < 1e-12);
    assert.ok(Math.abs(r.y - expected.y) < 1e-12);
    assert.ok(Math.abs(r.z - expected.z) < 1e-12);
    assert.ok(Math.abs(Math.hypot(r.x, r.y, r.z) - 1) < 1e-12);
  }
  const f = rayFromAngles(0, 0, 0);
  assert.ok(Math.abs(f.x) < 1e-15 && Math.abs(f.y - 1) < 1e-15 && Math.abs(f.z) < 1e-15);
});

test("gamma roll cancels out", () => {
  const base = rayFromAngles(37, 21, 0);
  for (const g of [-180, -90, -33.5, 12, 45, 90, 180]) {
    const r = rayFromAngles(37, 21, g);
    assert.ok(r);
    assert.ok(Math.abs(r.x - base.x) < 1e-12);
    assert.ok(Math.abs(r.y - base.y) < 1e-12);
    assert.ok(Math.abs(r.z - base.z) < 1e-12);
  }
});

test("alpha wrap near 0/360 and yaw wrap across +/-180", () => {
  const r0 = rayFromAngles(0, 12, 0);
  const r360 = rayFromAngles(360, 12, 0);
  assert.ok(angleBetween(r0, r360) < 1e-12);
  assert.ok(Math.abs(yawOf(r360)) < 1e-12);
  const r359 = rayFromAngles(359, 0, 0);
  const r1 = rayFromAngles(1, 0, 0);
  assert.ok(Math.abs(wrapToPi(yawOf(r1) - yawOf(r359)) - degToRad(2)) < 1e-12);
  // Yaw reference across the +/-180 seam.
  const yRef = degToRad(179);
  const yCur = degToRad(-179);
  assert.ok(Math.abs(wrapToPi(yCur - yRef) - degToRad(2)) < 1e-12);
  assert.equal(wrapToPi(Math.PI), Math.PI);
  assert.ok(Math.abs(wrapToPi(-Math.PI) - Math.PI) < 1e-15);
  assert.ok(Math.abs(wrapToPi(3 * Math.PI) - Math.PI) < 1e-12);
});

test("null/non-finite angles and beta singularity rejected; pitch clamped", () => {
  assert.equal(rayFromAngles(null, 0, 0), null);
  assert.equal(rayFromAngles(0, null, 0), null);
  assert.equal(rayFromAngles(NaN, 0, 0), null);
  assert.equal(rayFromAngles(0, Infinity, 0), null);
  assert.equal(rayFromAngles(0, 0, null), null);
  assert.equal(rayFromAngles(0, 90, 0), null);
  assert.equal(rayFromAngles(0, -90, 0), null);
  assert.equal(rayFromAngles(0, 89.9999999, 0), null);
  const r = rayFromAngles(0, 89, 0);
  assert.ok(r);
  assert.ok(pitchOf(r) <= Math.PI / 2);
  // Clamp input outside [-1,1] via a slightly non-unit ray.
  assert.ok(Math.abs(pitchOf({ x: 0, y: 0, z: 5 }) - Math.PI / 2) < 1e-12);
  assert.equal(rayFromAngles(0, 0, 0).z, 0);
});

test("rayFromYawPitch round-trips and tangent projection basics", () => {
  const f = rayFromAngles(0, 0, 0);
  for (const [y, p] of [[10, 5], [-25, -12], [170, 10], [-170, -8]]) {
    const r = rayFromYawPitch(degToRad(y), degToRad(p));
    assert.ok(Math.abs(radToDeg(yawOf(r)) - y) < 1e-9);
    assert.ok(Math.abs(radToDeg(pitchOf(r)) - p) < 1e-9);
  }
  const basis = tangentBasis(f);
  assert.ok(basis);
  assert.ok(Math.abs(aim.dot(basis.e1, basis.f)) < 1e-12);
  assert.ok(Math.abs(aim.dot(basis.e2, basis.f)) < 1e-12);
  assert.ok(Math.abs(aim.dot(basis.e1, basis.e2)) < 1e-12);
  const c = projectRay(f, f);
  assert.ok(c && Math.abs(c.u) < 1e-12 && Math.abs(c.v) < 1e-12);
  // Behind camera rejected.
  const behind = { x: 0, y: -1, z: 0 };
  assert.equal(projectRay(behind, f), null);
  assert.equal(projectRay({ x: 0, y: 0, z: 0 }, f), null);
  // Relative yaw/pitch projection: positive alpha -> positive yaw -> positive u.
  const right = rayFromAngles(10, 0, 0);
  const pr = projectRay(right, f);
  assert.ok(pr.u > 0 && Math.abs(pr.v) < 1e-12);
  assert.ok(Math.abs(pr.u - Math.tan(degToRad(10))) < 1e-12);
  const up = rayFromAngles(0, 15, 0);
  const pu = projectRay(up, f);
  assert.ok(Math.abs(pu.u) < 1e-12 && pu.v > 0);
  assert.ok(Math.abs(pu.v - Math.tan(degToRad(15))) < 1e-12);
});

// ---------------------------------------------------------------------------
// Calibration validation
// ---------------------------------------------------------------------------
test("valid synthetic calibration accepted and exposes exact corners/center", () => {
  const cal = calibrateIdeal();
  assert.ok(cal);
  assert.ok(cal.verticalSpan > 0);
  for (const key of CORNER_ORDER) {
    assert.ok(cal.corners[key]);
  }
  const map = (s, t) => mapRay(cal, idealRay(s, t));
  const center = map(0.5, 0.5);
  assert.ok(Math.abs(center.x - 0.5) < 1e-9 && Math.abs(center.y - 0.5) < 1e-9);
  assert.equal(center.clamped, false);
  for (const key of CORNER_ORDER) {
    const img = CORNER_IMAGES[key];
    const m = map(img.x, img.y);
    assert.ok(Math.abs(m.x - img.x) < 1e-9, `${key} x ${m.x}`);
    assert.ok(Math.abs(m.y - img.y) < 1e-9, `${key} y ${m.y}`);
  }
});

test("calibration rejects wrong order, missing, extra and duplicate taps", () => {
  const base = cornerSamples();
  const wrongOrder = [base[0], base[2], base[1], base[3], base[4]];
  let res = validateCalibration(wrongOrder);
  assert.equal(res.ok, false);
  assert.match(res.reason, /order/i);

  res = validateCalibration(base.slice(0, 4));
  assert.equal(res.ok, false);

  res = validateCalibration(base.concat([{ label: "BL", ray: base[4].ray }]));
  assert.equal(res.ok, false);

  // Start with TL instead of center.
  res = validateCalibration([base[1], base[0], base[2], base[3], base[4]]);
  assert.equal(res.ok, false);

  // Duplicate corner geometry with correct labels: TR equals TL.
  res = validateCalibration([base[0], base[1], { label: "TR", ray: base[1].ray }, base[3], base[4]]);
  assert.equal(res.ok, false);
  assert.match(res.reason, /close|duplicat|small/i);

  // Invalid rays.
  res = validateCalibration([{ label: "center", ray: { x: 0, y: 0, z: 0 } }, ...base.slice(1)]);
  assert.equal(res.ok, false);
  res = validateCalibration([base[0], { label: "TL", ray: null }, ...base.slice(2)]);
  assert.equal(res.ok, false);
});

test("calibration rejects tiny spans, huge spans, folded/swapped and collinear corners", () => {
  // Tiny spans (0.5 deg corners).
  const tiny = (s, t) => {
    const yaw = degToRad((s - 0.5) * 1.0);
    const pitch = degToRad((0.5 - t) * 1.0);
    return rayFromYawPitch(yaw, pitch);
  };
  let res = validateCalibration([
    { label: "center", ray: tiny(0.5, 0.5) },
    { label: "TL", ray: tiny(0, 0) },
    { label: "TR", ray: tiny(1, 0) },
    { label: "BR", ray: tiny(1, 1) },
    { label: "BL", ray: tiny(0, 1) }
  ]);
  assert.equal(res.ok, false);
  assert.match(res.reason, /small|close/i);

  // Huge spans (160 deg wide).
  const wide = (s, t) => rayFromYawPitch(degToRad((s - 0.5) * 140), degToRad((0.5 - t) * 30));
  res = validateCalibration([
    { label: "center", ray: wide(0.5, 0.5) },
    { label: "TL", ray: wide(0, 0) },
    { label: "TR", ray: wide(1, 0) },
    { label: "BR", ray: wide(1, 1) },
    { label: "BL", ray: wide(0, 1) }
  ]);
  assert.equal(res.ok, false);
  assert.match(res.reason, /far apart/i);

  // Swapped TL/TR labels.
  const base = cornerSamples();
  res = validateCalibration([base[0], base[2], base[1], base[3], base[4]]);
  assert.equal(res.ok, false);

  // Folded: TR and BR swapped.
  res = validateCalibration([base[0], base[1], base[3], base[2], base[4]]);
  assert.equal(res.ok, false);

  // Collinear (all corners on a horizontal line) -> degenerate areas.
  const line = (s) => rayFromYawPitch(degToRad((s - 0.5) * 40), 0);
  res = validateCalibration([
    { label: "center", ray: rayFromAngles(0, 0, 0) },
    { label: "TL", ray: line(0) },
    { label: "TR", ray: line(1) },
    { label: "BR", ray: line(1) },
    { label: "BL", ray: line(0) }
  ]);
  assert.equal(res.ok, false);

  // All corners in one quadrant (center not inside polygon / no winding).
  const quad = (s, t) => rayFromYawPitch(degToRad(10 + s * 20), degToRad(5 - t * 15));
  res = validateCalibration([
    { label: "center", ray: rayFromAngles(0, 0, 0) },
    { label: "TL", ray: quad(0, 0) },
    { label: "TR", ray: quad(1, 0) },
    { label: "BR", ray: quad(1, 1) },
    { label: "BL", ray: quad(0, 1) }
  ]);
  assert.equal(res.ok, false);

  // Corner behind the camera.
  res = validateCalibration([
    base[0],
    { label: "TL", ray: normalizeRay({ x: 0.5, y: -1, z: 0.3 }) },
    base[2], base[3], base[4]
  ]);
  assert.equal(res.ok, false);
});

// ---------------------------------------------------------------------------
// Piecewise affine mapping, clamping, recenter
// ---------------------------------------------------------------------------
test("piecewise affine exactness, edge/outside clamping", () => {
  const cal = calibrateIdeal();
  // Boundary points map to the matching image edges.
  for (const s of [0, 0.25, 0.5, 0.75, 1]) {
    const top = mapRay(cal, idealRay(s, 0));
    const bot = mapRay(cal, idealRay(s, 1));
    assert.ok(Math.abs(top.y - 0) < 1e-6, `top s=${s} y=${top.y}`);
    assert.ok(Math.abs(bot.y - 1) < 1e-6, `bot s=${s} y=${bot.y}`);
    assert.ok(top.x >= 0 && top.x <= 1 && bot.x >= 0 && bot.x <= 1);
  }
  for (const t of [0, 0.25, 0.5, 0.75, 1]) {
    const left = mapRay(cal, idealRay(0, t));
    const right = mapRay(cal, idealRay(1, t));
    assert.ok(Math.abs(left.x - 0) < 1e-6, `left t=${t} x=${left.x}`);
    assert.ok(Math.abs(right.x - 1) < 1e-6, `right t=${t} x=${right.x}`);
  }
  // Outside fan above, below, left, right -> clamped to [0,1], nearest edges.
  const above = mapRay(cal, idealRay(0.5, -0.4));
  assert.ok(above.clamped);
  assert.equal(above.y, 0);
  assert.ok(above.x >= 0 && above.x <= 1);
  const below = mapRay(cal, idealRay(0.5, 1.4));
  assert.ok(below.clamped);
  assert.equal(below.y, 1);
  assert.ok(below.rawY >= 1.05);
  const left = mapRay(cal, idealRay(-0.5, 0.5));
  assert.ok(left.clamped);
  assert.equal(left.x, 0);
  const right = mapRay(cal, idealRay(1.5, 0.5));
  assert.ok(right.clamped);
  assert.equal(right.x, 1);
  // Far down-left corner area stays clamped.
  const cornerOut = mapRay(cal, idealRay(-1.5, 2.0));
  assert.ok(cornerOut.x >= 0 && cornerOut.x <= 1 && cornerOut.y >= 0 && cornerOut.y <= 1);
  assert.ok(cornerOut.x === 0 || cornerOut.y === 1);
  // Behind camera / invalid ray rejected.
  assert.equal(mapRay(cal, { x: 0, y: -1, z: 0 }), null);
  assert.equal(mapRay(cal, null), null);
});

test("recenter changes reference only: center 0.5, corners exact, scale preserved", () => {
  const cal = calibrateIdeal();
  const drift = idealRay(0.53, 0.47); // small drift from the original center
  const res = recenterCalibration(cal, drift);
  assert.equal(res.ok, true, res.reason);
  const cal2 = res.calibration;

  const center = mapRay(cal2, drift);
  assert.ok(Math.abs(center.x - 0.5) < 1e-9 && Math.abs(center.y - 0.5) < 1e-9);

  // Exact corners still hit their exact image corners.
  for (const key of CORNER_ORDER) {
    const img = CORNER_IMAGES[key];
    const m = mapRay(cal2, cal.corners[key].ray);
    assert.ok(Math.abs(m.x - img.x) < 1e-9, `${key} x=${m.x}`);
    assert.ok(Math.abs(m.y - img.y) < 1e-9, `${key} y=${m.y}`);
  }
  // Scale / interior mapping stays close to the pre-recenter mapping.
  const probe = idealRay(0.35, 0.7);
  const before = mapRay(cal, probe);
  const after = mapRay(cal2, probe);
  assert.ok(Math.abs(before.x - after.x) < 0.03, `drift dx ${after.x - before.x}`);
  assert.ok(Math.abs(before.y - after.y) < 0.03, `drift dy ${after.y - before.y}`);
  // Recentering onto the same center is an exact no-op for mapping.
  const same = recenterCalibration(cal, cal.f);
  assert.equal(same.ok, true);
  const sameProbe = mapRay(same.calibration, probe);
  assert.ok(Math.abs(sameProbe.x - before.x) < 1e-9 && Math.abs(sameProbe.y - before.y) < 1e-9);
  // Recenter far away (corner) rejected, original preserved by caller.
  const bad = recenterCalibration(cal, rayFromAngles(170, 0, 0));
  assert.equal(bad.ok, false);
});

function gridError(cal, toIdeal, tol = 0.02, label = "") {
  let maxErr = 0;
  const N = 9;
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < N; j++) {
      const s = i / (N - 1), t = j / (N - 1);
      const ray = toIdeal.ray(s, t);
      const ideal = toIdeal.ideal(ray);
      const m = mapRay(cal, ray);
      assert.ok(m, `${label} no map at ${s},${t}`);
      assert.equal(m.clamped, false, `${label} clamped at ${s},${t}`);
      const ex = Math.abs(m.x - ideal.s);
      const ey = Math.abs(m.y - ideal.t);
      maxErr = Math.max(maxErr, ex, ey);
    }
  }
  assert.ok(maxErr < tol, `${label} interior max error ${maxErr} >= ${tol}`);
  return maxErr;
}

test("interior grid error < 0.02 vs ideal 3D projection (plain, rolled, yaw-wrapped)", () => {
  // Plain.
  let cal = calibrateIdeal();
  gridError(cal, { ray: idealRay, ideal: idealCoords }, 0.02, "plain");

  // Rolled 38 degrees around the center ray (gamma/roll invariance in 3D).
  const roll = degToRad(38);
  const Rroll = rotAbout({ x: 0, y: 1, z: 0 }, roll);
  const RrollInv = invRotAbout({ x: 0, y: 1, z: 0 }, roll);
  const rolledSamples = cornerSamples().map((s) => ({ label: s.label, ray: Rroll(s.ray) }));
  let res = validateCalibration(rolledSamples);
  assert.equal(res.ok, true, res.reason);
  cal = res.calibration;
  gridError(cal, {
    ray: (s, t) => Rroll(idealRay(s, t)),
    ideal: (ray) => idealCoords(RrollInv(ray))
  }, 0.02, "rolled");

  // Yaw wrap across the +/-180 seam: rotate the whole rig around world Z.
  const yawRot = degToRad(178);
  const Ryaw = rotAbout({ x: 0, y: 0, z: 1 }, yawRot);
  const RyawInv = invRotAbout({ x: 0, y: 0, z: 1 }, yawRot);
  const wrappedSamples = cornerSamples().map((s) => ({ label: s.label, ray: Ryaw(s.ray) }));
  res = validateCalibration(wrappedSamples);
  assert.equal(res.ok, true, res.reason);
  cal = res.calibration;
  gridError(cal, {
    ray: (s, t) => Ryaw(idealRay(s, t)),
    ideal: (ray) => idealCoords(RyawInv(ray))
  }, 0.02, "yaw-wrapped");

  // Rolled + yaw-wrapped at once.
  const Rboth = (r) => Ryaw(Rroll(r));
  const RbothInv = (r) => RrollInv(RyawInv(r));
  const bothSamples = cornerSamples().map((s) => ({ label: s.label, ray: Rboth(s.ray) }));
  res = validateCalibration(bothSamples);
  assert.equal(res.ok, true, res.reason);
  cal = res.calibration;
  gridError(cal, {
    ray: (s, t) => Rboth(idealRay(s, t)),
    ideal: (ray) => idealCoords(RbothInv(ray))
  }, 0.02, "rolled+wrapped");
});

// ---------------------------------------------------------------------------
// Automatic cover raw evaluation
// ---------------------------------------------------------------------------
test("auto-cover raw boundary, hysteresis thresholds and side/top safety", () => {
  const cal = calibrateIdeal();
  // rawY at center bottom is linear: t = 1 + (Z - (-0.35))/0.7 -> use ideal s,t.
  const enter = evaluateAutoCover(cal, idealRay(0.5, 1.05));
  assert.ok(enter.rawY >= 1.05 - 1e-9, `rawY ${enter.rawY}`);
  assert.equal(enter.enter, true);
  assert.equal(enter.exit, false);

  const justInsideEnter = evaluateAutoCover(cal, idealRay(0.5, 1.04));
  assert.equal(justInsideEnter.enter, false, "must not enter before ~5% hysteresis");
  assert.equal(justInsideEnter.exit, false, "inside hysteresis band: no exit/chatter");

  const band = evaluateAutoCover(cal, idealRay(0.5, 1.02));
  assert.equal(band.enter, false);
  assert.equal(band.exit, false);

  const bottom = evaluateAutoCover(cal, idealRay(0.5, 1.0));
  assert.equal(bottom.enter, false);
  assert.equal(bottom.exit, true);

  const above = evaluateAutoCover(cal, idealRay(0.5, 0.9));
  assert.equal(above.enter, false);
  assert.equal(above.exit, true);

  // Side and top exits alone never trigger cover.
  for (const [s, t] of [[-0.6, 0.5], [1.6, 0.5], [0.5, -0.5], [-0.5, -0.2], [1.5, 0.2]]) {
    const ev = evaluateAutoCover(cal, idealRay(s, t));
    assert.equal(ev.enter, false, `side/top (${s},${t}) entered cover`);
  }
  // Far left/right at mid-height are clamped to sides, not cover.
  const farLeft = mapRay(cal, idealRay(-0.8, 0.5));
  assert.equal(farLeft.x, 0);
  const evLeft = evaluateAutoCover(cal, idealRay(-0.8, 0.5));
  assert.equal(evLeft.enter, false);
});

test("auto-cover steep downward pitch fallback past interpolated lower edge", () => {
  const cal = calibrateIdeal();
  // Steep straight down relative to center: raw gnomonic projection is invalid
  // or huge; pitch fallback must still detect cover.
  const steepAngle = degToRad(-89.999);
  const steep = rayFromYawPitch(0, steepAngle);
  assert.equal(mapRay(cal, steep), null, "expected behind/unreliable raw projection");
  const ev = evaluateAutoCover(cal, steep);
  assert.equal(ev.enter, true);
  assert.equal(ev.inLowerRange, true);
  assert.ok(ev.pitchDeficit > 0.05 * ev.verticalSpan);

  // A steep but raw-valid downward tilt (raw v huge) also enters.
  const steepRaw = rayFromYawPitch(0, degToRad(-70));
  const evSteepRaw = evaluateAutoCover(cal, steepRaw);
  assert.ok(evSteepRaw.rawY > 2.0);
  assert.equal(evSteepRaw.enter, true);

  // Just inside the 5% hysteresis band must not enter (raw path governs).
  const le = cal.lowerEdge;
  const span = le.verticalSpan;
  assert.ok(span > 0);
  // Pitch deficit alone (small, near the edge) does not enter before hysteresis.
  const justBelow = evaluateAutoCover(cal, idealRay(0.5, 1.04));
  assert.equal(justBelow.enter, false);
  assert.ok(justBelow.pitchDeficit > 0);

  // Side-only exit slightly below the horizon (far outside the lower edge
  // and well above the lower-edge pitch) must not trigger cover even though
  // naive right-wedge extrapolation would report y > 1.
  const sideNear = rayFromYawPitch(degToRad(80), degToRad(-5));
  const evSide = evaluateAutoCover(cal, sideNear);
  assert.equal(evSide.inLowerRange, false);
  assert.equal(evSide.enter, false, `rawY=${evSide.rawY} deficit=${evSide.pitchDeficit}`);
  // Steep straight down at the side is genuinely below the lower edge and may cover.
  const sideSteep = rayFromYawPitch(degToRad(80), degToRad(-85));
  const evSideSteep = evaluateAutoCover(cal, sideSteep);
  assert.equal(evSideSteep.enter, true);
});

test("physical W3C convention: left corners have positive yaw; mirrored capture rejected", () => {
  // Aiming the top edge at the physical left of the image gives alpha/yaw > 0.
  assert.ok(yawOf(idealRay(0, 0.5)) > 0, "physical left must have positive yaw");
  assert.ok(yawOf(idealRay(1, 0.5)) < 0, "physical right must have negative yaw");
  // A mirrored (old synthetic) corner layout must be rejected as mirrored.
  const mirror = (r) => ({ x: -r.x, y: r.y, z: r.z });
  const mirrored = cornerSamples().map((s) => ({ label: s.label, ray: mirror(s.ray) }));
  const res = validateCalibration(mirrored);
  assert.equal(res.ok, false);
  assert.match(res.reason, /mirrored/i);
  // Physical corners arm, and the lower edge runs from +yaw (BL) to -yaw (BR).
  const cal = calibrateIdeal();
  assert.ok(cal.lowerEdge.yawBL > cal.lowerEdge.yawBR);
  assert.ok(cal.lowerEdge.yawBL > 0 && cal.lowerEdge.yawBR < 0);
  // Steep pitch fallback still triggers at the lower edge's horizontal range.
  const ev = evaluateAutoCover(cal, rayFromYawPitch(0, degToRad(-89.999)));
  assert.equal(ev.inLowerRange, true);
  assert.equal(ev.enter, true);
});

test("orientationForRay helper roundtrip & corner orientation generation", () => {
  const c = cornerSamples();
  for (const s of c) {
    const o = orientationForRay(s.ray, 33);
    const r = rayFromAngles(o.alpha, o.beta, o.gamma);
    assert.ok(angleBetween(r, s.ray) < 1e-9);
  }
});
