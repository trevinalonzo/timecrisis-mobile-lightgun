// timecris-gyro phone aim logic.
//
// This file is an ES module with two layers:
//   1. Pure, DOM-free math + session state machine (imported by Node tests).
//   2. Browser bootstrap (runs only when window/document exist) used by
//      static/index.html.  No external dependencies, no network requests
//      beyond the same-origin /ws WebSocket.
//
// Protocol (client -> server, after pair):
//   {"type":"aim","x":0..1,"y":0..1}
//   {"type":"preview","x":0..1,"y":0..1}   (live mode, display-only sight)
//   {"type":"fire","x":0..1,"y":0..1}
//   {"type":"hide","on":true|false}
//   {"type":"pause"}
// Server -> client: ready{active,game,player}, status{active}.

export const DEG = Math.PI / 180;
export const RAD = 180 / Math.PI;

// Orientation / projection limits.
export const MIN_COS_BETA = 1e-6;       // beta = +/-90 deg singularity
export const BEHIND_EPS = 1e-4;         // r . f must be strictly positive

// Calibration validation limits.
export const CALIB_ORDER = ["center", "TL", "TR", "BR", "BL"];
export const CORNER_ORDER = ["TL", "TR", "BR", "BL"];
export const CORNER_IMAGES = {
  TL: { x: 0, y: 0 },
  TR: { x: 1, y: 0 },
  BR: { x: 1, y: 1 },
  BL: { x: 0, y: 1 }
};
export const CALIB_MIN_SPAN_DEG = 2.5;
export const CALIB_MAX_SPAN_DEG = 115;
export const CALIB_MIN_AREA = 1e-4;

// Automatic cover thresholds (scaled to screen height / vertical angular span).
export const COVER_ENTER_BELOW = 0.05;
export const COVER_EXIT_BELOW = 0.0;

// Session timing defaults.
export const STALE_MS = 400;
export const AIM_INTERVAL_MS = 20;      // 50 Hz, safely <= 60 Hz
export const PREVIEW_INTERVAL_MS = 50;  // ~20 Hz local calibration sight
// Rough initial 4:3 screen angular size for the calibration sight before any
// corner scale is known: tangent-plane half-width 0.5 (~53 deg full width),
// half-height 0.375 (~41 deg full height) = 4:3.
export const PREVIEW_DEFAULT_HALF_WIDTH = 0.5;
export const PREVIEW_DEFAULT_ASPECT = 0.75;
export const PREVIEW_MIN_HALF = 1e-3;
export const STABLE_MAX_AGE_MS = 200;
export const STABLE_WINDOW_MS = 120;
export const STABLE_MIN_SPAN_MS = 60;
export const STABLE_TOL_DEG = 1.5;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

export function degToRad(d) { return d * DEG; }
export function radToDeg(r) { return r * RAD; }

export function clamp(v, lo, hi) {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : (v > hi ? hi : v);
}

export function lerp(a, b, t) { return a + (b - a) * t; }

// Wrap an angle to (-pi, pi].
export function wrapToPi(a) {
  if (!Number.isFinite(a)) return 0;
  let r = a % (2 * Math.PI);
  if (r > Math.PI) r -= 2 * Math.PI;
  if (r <= -Math.PI) r += 2 * Math.PI;
  return r;
}

export function dot(a, b) { return a.x * b.x + a.y * b.y + a.z * b.z; }

export function cross(a, b) {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x
  };
}

export function scaleVec(a, s) { return { x: a.x * s, y: a.y * s, z: a.z * s }; }
export function subVec(a, b) { return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }; }

export function normalizeRay(r) {
  if (!r || typeof r !== "object") return null;
  const x = r.x, y = r.y, z = r.z;
  if (typeof x !== "number" || typeof y !== "number" || typeof z !== "number") return null;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  const len = Math.hypot(x, y, z);
  if (!(len > 1e-12)) return null;
  return { x: x / len, y: y / len, z: z / len };
}

// W3C DeviceOrientation -> unit aim ray.
// R = Rz(alpha) * Rx(beta) * Ry(gamma) applied to device +Y (natural
// portrait top edge pointing at the game):
//   r = (-sin(alpha) cos(beta), cos(alpha) cos(beta), sin(beta))
// gamma (roll) cancels out.  Returns null for non-finite / null inputs and
// near the beta = +/-90 deg singularity.
export function rayFromAngles(alphaDeg, betaDeg, gammaDeg) {
  if (typeof alphaDeg !== "number" || typeof betaDeg !== "number") return null;
  if (!Number.isFinite(alphaDeg) || !Number.isFinite(betaDeg)) return null;
  if (gammaDeg !== undefined) {
    if (typeof gammaDeg !== "number" || !Number.isFinite(gammaDeg)) return null;
  }
  const a = alphaDeg * DEG;
  const b = betaDeg * DEG;
  const cb = Math.cos(b);
  if (Math.abs(cb) < MIN_COS_BETA) return null;
  const sa = Math.sin(a), ca = Math.cos(a), sb = Math.sin(b);
  return { x: -sa * cb, y: ca * cb, z: sb };
}

export function yawOf(r) {
  const n = normalizeRay(r);
  if (!n) return NaN;
  return Math.atan2(-n.x, n.y);
}

export function pitchOf(r) {
  const n = normalizeRay(r);
  if (!n) return NaN;
  return Math.asin(clamp(n.z, -1, 1));
}

export function rayFromYawPitch(yaw, pitch) {
  if (!Number.isFinite(yaw) || !Number.isFinite(pitch)) return null;
  const p = clamp(pitch, -Math.PI / 2 + 1e-9, Math.PI / 2 - 1e-9);
  const cp = Math.cos(p);
  return { x: -Math.sin(yaw) * cp, y: Math.cos(yaw) * cp, z: Math.sin(p) };
}

export function angleBetween(a, b) {
  const na = normalizeRay(a), nb = normalizeRay(b);
  if (!na || !nb) return NaN;
  return Math.acos(clamp(dot(na, nb), -1, 1));
}

// ---------------------------------------------------------------------------
// Tangent-plane projection around the measured center ray f
// ---------------------------------------------------------------------------

export function tangentBasis(f) {
  const fn = normalizeRay(f);
  if (!fn) return null;
  // Prefer world +Z as "vertical"; fall back when f is near a pole.
  const up = Math.abs(fn.z) > 0.999
    ? { x: 1, y: 0, z: 0 }
    : { x: 0, y: 0, z: 1 };
  const e2 = normalizeRay(subVec(up, scaleVec(fn, dot(up, fn))));
  if (!e2) return null;
  const e1 = normalizeRay(cross(e2, fn));
  if (!e1) return null;
  return { f: fn, e1, e2 };
}

// Project a ray onto the gnomonic tangent plane at f.
// Returns {u, v, rf} or null when r . f <= BEHIND_EPS (behind camera).
export function projectRay(ray, f) {
  const r = normalizeRay(ray);
  if (!r) return null;
  const basis = tangentBasis(f);
  if (!basis) return null;
  const rf = dot(r, basis.f);
  if (!(rf > BEHIND_EPS)) return null;
  const u = dot(r, basis.e1) / rf;
  const v = dot(r, basis.e2) / rf;
  if (!Number.isFinite(u) || !Number.isFinite(v)) return null;
  return { u, v, rf };
}

// ---------------------------------------------------------------------------
// Calibration validation
// ---------------------------------------------------------------------------

function fail(reason) { return { ok: false, reason }; }

function makeCalibration(f, cornerRays) {
  const basis = tangentBasis(f);
  const t = {};
  for (const key of CORNER_ORDER) {
    const proj = projectRay(cornerRays[key], basis.f);
    t[key] = { u: proj.u, v: proj.v };
  }
  const pairs = [["TL", "TR"], ["TR", "BR"], ["BR", "BL"], ["BL", "TL"]];
  const triangles = pairs.map(([a, b]) => ({
    a, b,
    ta: t[a], tb: t[b],
    ia: CORNER_IMAGES[a], ib: CORNER_IMAGES[b]
  }));
  const angles = CORNER_ORDER.map((k) => Math.atan2(t[k].v, t[k].u));
  const steps = CORNER_ORDER.map((_, i) => wrapToPi(angles[(i + 1) % 4] - angles[i]));

  const fYaw = yawOf(basis.f);
  const relYaw = {};
  const pitch = {};
  for (const key of CORNER_ORDER) {
    relYaw[key] = wrapToPi(yawOf(cornerRays[key]) - fYaw);
    pitch[key] = pitchOf(cornerRays[key]);
  }
  const verticalSpan = Math.max(
    1e-6,
    0.5 * (Math.abs(pitch.TL - pitch.BL) + Math.abs(pitch.TR - pitch.BR))
  );
  const lowerEdge = {
    yawBL: relYaw.BL,
    yawBR: relYaw.BR,
    pitchBL: pitch.BL,
    pitchBR: pitch.BR,
    verticalSpan
  };
  const yawLeft = 0.5 * (relYaw.BL + relYaw.TL);
  const yawRight = 0.5 * (relYaw.BR + relYaw.TR);
  const pitchTop = 0.5 * (pitch.TL + pitch.TR);
  const pitchBottom = 0.5 * (pitch.BL + pitch.BR);

  return {
    f: basis.f,
    e1: basis.e1,
    e2: basis.e2,
    centerRay: basis.f,
    corners: CORNER_ORDER.reduce((acc, key) => {
      acc[key] = { ray: cornerRays[key], t: t[key] };
      return acc;
    }, {}),
    t,
    angles,
    steps,
    triangles,
    lowerEdge,
    verticalSpan,
    yawLeft,
    yawRight,
    pitchTop,
    pitchBottom
  };
}

// Validate five calibration captures in exact order:
//   [{label:"center", ray}, {label:"TL", ray}, {label:"TR", ray},
//    {label:"BR", ray}, {label:"BL", ray}]
// Returns {ok:true, calibration} or {ok:false, reason}.
export function validateCalibration(samples, options = {}) {
  const minSpan = degToRad(options.minSpanDeg !== undefined ? options.minSpanDeg : CALIB_MIN_SPAN_DEG);
  const maxSpan = degToRad(options.maxSpanDeg !== undefined ? options.maxSpanDeg : CALIB_MAX_SPAN_DEG);
  const minArea = options.minArea !== undefined ? options.minArea : CALIB_MIN_AREA;

  if (!Array.isArray(samples) || samples.length !== CALIB_ORDER.length) {
    return fail("Calibration needs 5 captures in order: center, top-left, top-right, bottom-right, bottom-left.");
  }
  const rays = {};
  for (let i = 0; i < CALIB_ORDER.length; i++) {
    const label = CALIB_ORDER[i];
    const s = samples[i];
    if (!s || s.label !== label) {
      return fail("Calibration taps are out of order — capture center, then top-left, top-right, bottom-right, bottom-left.");
    }
    const n = normalizeRay(s.ray);
    if (!n) return fail("Invalid sensor reading during calibration — hold steady and retry.");
    rays[label] = n;
  }
  const center = rays.center;
  const basis = tangentBasis(center);
  if (!basis) return fail("Invalid center orientation — retry calibration.");

  const t = {};
  for (const key of CORNER_ORDER) {
    const proj = projectRay(rays[key], center);
    if (!proj) {
      return fail("A corner is behind the aim direction — point at the game screen and retry.");
    }
    t[key] = { u: proj.u, v: proj.v };
  }

  // Duplicate / near-coincident corners.
  for (let i = 0; i < CORNER_ORDER.length; i++) {
    for (let j = i + 1; j < CORNER_ORDER.length; j++) {
      const ang = angleBetween(rays[CORNER_ORDER[i]], rays[CORNER_ORDER[j]]);
      if (!Number.isFinite(ang) || ang < minSpan) {
        return fail("Two corners are too close together or duplicated — retry calibration.");
      }
    }
  }

  // Angular spans: edges and diagonals must be sane.
  const spans = {
    top: angleBetween(rays.TL, rays.TR),
    right: angleBetween(rays.TR, rays.BR),
    bottom: angleBetween(rays.BR, rays.BL),
    left: angleBetween(rays.BL, rays.TL),
    diagA: angleBetween(rays.TL, rays.BR),
    diagB: angleBetween(rays.TR, rays.BL)
  };
  for (const name of Object.keys(spans)) {
    const ang = spans[name];
    if (!Number.isFinite(ang) || ang < minSpan) {
      return fail("Calibration area is too small — point at the four corners of the game image and retry.");
    }
    if (ang > maxSpan) {
      return fail("Calibration corners are too far apart — keep the phone aimed at the game image and retry.");
    }
  }

  // Triangle fan areas around the center: non-degenerate, same winding.
  const ts = CORNER_ORDER.map((k) => t[k]);
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = ts[i], b = ts[(i + 1) % 4];
    const area = 0.5 * (a.u * b.v - a.v * b.u);
    if (!Number.isFinite(area) || Math.abs(area) < minArea) {
      return fail("Calibration corners are nearly collinear or too close to the center — retry.");
    }
    const s = Math.sign(area);
    if (sign === 0) sign = s;
    else if (s !== sign) {
      return fail("Calibration corners are folded or crossed — capture center, top-left, top-right, bottom-right, bottom-left in order.");
    }
  }

  // Angular winding around the origin: must wrap exactly once, same direction.
  const angles = ts.map((p) => Math.atan2(p.v, p.u));
  let winding = 0;
  let dir = 0;
  for (let i = 0; i < 4; i++) {
    const step = wrapToPi(angles[(i + 1) % 4] - angles[i]);
    if (!(Math.abs(step) > 1e-9)) {
      return fail("Calibration corners are folded or crossed — retry in order.");
    }
    const s = Math.sign(step);
    if (dir === 0) dir = s;
    else if (s !== dir) {
      return fail("Calibration corners are folded or crossed — retry in order.");
    }
    winding += step;
  }
  if (Math.abs(Math.abs(winding) - 2 * Math.PI) > 1e-3) {
    return fail("Center must sit inside the four corner taps — aim at the middle of the game image first.");
  }

  // Lower edge sanity for pitch-based cover fallback.  Under the W3C
  // convention (r = (-sin a cos b, cos a cos b, sin b), yaw = atan2(-r_x, r_y))
  // aiming at the physical left of the image gives a POSITIVE relative yaw, so
  // the bottom-left corner must have a larger relative yaw than bottom-right.
  if (!(wrapToPi(yawOf(rays.BL) - yawOf(center)) > wrapToPi(yawOf(rays.BR) - yawOf(center)))) {
    return fail("Calibration corners are mirrored — capture left/right corners in the on-screen order.");
  }

  const calibration = makeCalibration(center, rays);
  return { ok: true, calibration };
}

export const buildCalibration = validateCalibration;

// Recenter: keep the stored absolute corner rays, change only the reference
// center f, re-project, and re-validate.  Does not change corners/order.
export function recenterCalibration(calibration, newCenterRay) {
  if (!calibration || !calibration.corners) return fail("No calibration to recenter.");
  const f = normalizeRay(newCenterRay);
  if (!f) return fail("Invalid sensor reading for CENTER — hold steady and retry.");
  const samples = [{ label: "center", ray: f }];
  for (const key of CORNER_ORDER) {
    samples.push({ label: key, ray: calibration.corners[key].ray });
  }
  return validateCalibration(samples);
}

// ---------------------------------------------------------------------------
// Rough live sight preview (Mac calibration rectangles, display only)
// ---------------------------------------------------------------------------

// Build the tangent-plane scale around the captured center ray.  Until a
// corner capture supplies a non-degenerate span, assume a sensible 4:3
// angular size; valid captured corner rays then refine half-width/height.
export function previewPose(captures) {
  if (!Array.isArray(captures) || captures.length < 1) return null;
  const first = captures[0];
  if (!first || !first.ray) return null;
  const center = normalizeRay(first.ray);
  if (!center) return null;
  const basis = tangentBasis(center);
  if (!basis) return null;
  let sumU = 0, nU = 0, sumV = 0, nV = 0;
  for (let i = 1; i < captures.length; i++) {
    const c = captures[i];
    if (!c || !c.ray) continue;
    const proj = projectRay(c.ray, basis.f);
    if (!proj) continue;
    // Ignore zero/near-zero or non-finite spans so partial/odd captures
    // fall back safely instead of collapsing the scale.
    if (Number.isFinite(proj.u) && Math.abs(proj.u) > 1e-4) {
      sumU += Math.abs(proj.u); nU += 1;
    }
    if (Number.isFinite(proj.v) && Math.abs(proj.v) > 1e-4) {
      sumV += Math.abs(proj.v); nV += 1;
    }
  }
  let halfU = nU > 0 ? sumU / nU : PREVIEW_DEFAULT_HALF_WIDTH;
  let halfV = nV > 0 ? sumV / nV : halfU * PREVIEW_DEFAULT_ASPECT;
  if (!Number.isFinite(halfU) || halfU < PREVIEW_MIN_HALF) {
    halfU = PREVIEW_DEFAULT_HALF_WIDTH;
  }
  if (!Number.isFinite(halfV) || halfV < PREVIEW_MIN_HALF) {
    halfV = halfU * PREVIEW_DEFAULT_ASPECT;
  }
  return { center: basis.f, halfU, halfV };
}

// Project a live orientation ray relative to the captured CENTER into rough
// normalized image coords.  Vector tangent projection is wrap-safe across the
// alpha 0/360 and yaw +/-180 seams.  Under the existing tangent basis:
//   physical LEFT  => u > 0 => x < 0.5 (image x left->right)
//   physical UP    => v > 0 => y < 0.5 (image y top->bottom)
// so x = 0.5 - u/(2*halfU), y = 0.5 - v/(2*halfV), clamped to [0,1].
export function previewAim(captures, ray) {
  const pose = previewPose(captures);
  if (!pose) return null;
  const r = normalizeRay(ray);
  if (!r) return null;
  const proj = projectRay(r, pose.center);
  if (!proj) return null;
  const rawX = 0.5 - proj.u / (2 * pose.halfU);
  const rawY = 0.5 - proj.v / (2 * pose.halfV);
  if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) return null;
  const x = clamp(rawX, 0, 1);
  const y = clamp(rawY, 0, 1);
  return { x, y, approximate: true, clamped: x !== rawX || y !== rawY };
}

// ---------------------------------------------------------------------------
// Piecewise affine mapping
// ---------------------------------------------------------------------------

function sectorIndex(calibration, u, v) {
  const phi = Math.atan2(v, u);
  const angles = calibration.angles;
  const steps = calibration.steps;
  for (let i = 0; i < 4; i++) {
    const d = wrapToPi(phi - angles[i]);
    const step = steps[i];
    if (step > 0) {
      if (d >= -1e-10 && d <= step + 1e-10) return i;
    } else if (d <= 1e-10 && d >= step - 1e-10) {
      return i;
    }
  }
  // Fallback: nearest corner angle (only reachable through roundoff).
  let best = 0, bestDist = Infinity;
  for (let i = 0; i < 4; i++) {
    const d = Math.abs(wrapToPi(phi - angles[i]));
    if (d < bestDist) { bestDist = d; best = i; }
  }
  return best;
}

function barycentric(p, b, c, denom) {
  const wB = (p.u * c.v - c.u * p.v) / denom;
  const wC = (b.u * p.v - b.v * p.u) / denom;
  const wA = 1 - wB - wC;
  return { wA, wB, wC };
}

function closestOnSegment(p, a, b) {
  const dx = b.u - a.u, dy = b.v - a.v;
  const len2 = dx * dx + dy * dy;
  let frac = 0;
  if (len2 > 0) frac = clamp(((p.u - a.u) * dx + (p.v - a.v) * dy) / len2, 0, 1);
  const q = { u: a.u + dx * frac, v: a.v + dy * frac };
  const d2 = (p.u - q.u) * (p.u - q.u) + (p.v - q.v) * (p.v - q.v);
  return { q, frac, d2 };
}

function nearestBoundaryImage(calibration, p) {
  let best = null;
  for (let i = 0; i < 4; i++) {
    const tri = calibration.triangles[i];
    const res = closestOnSegment(p, tri.ta, tri.tb);
    if (best === null || res.d2 < best.d2) {
      best = { d2: res.d2, frac: res.frac, ia: tri.ia, ib: tri.ib };
    }
  }
  const x = clamp(lerp(best.ia.x, best.ib.x, best.frac), 0, 1);
  const y = clamp(lerp(best.ia.y, best.ib.y, best.frac), 0, 1);
  return { x, y };
}

// Map a tangent point to image coordinates.  Returns:
//   {x, y, clamped, rawX, rawY}
// x,y are final clamped [0,1]; rawX/rawY are the unclamped affine extension
// of the angular sector (rawY is v_raw in screen coordinates, used by the
// automatic cover logic).
export function mapTangent(calibration, u, v) {
  if (!Number.isFinite(u) || !Number.isFinite(v)) return null;
  // Exact center.
  if (Math.hypot(u, v) <= 1e-12) {
    return { x: 0.5, y: 0.5, clamped: false, rawX: 0.5, rawY: 0.5 };
  }
  // Exact stored corners.
  for (const key of CORNER_ORDER) {
    const tk = calibration.t[key];
    if (Math.hypot(u - tk.u, v - tk.v) <= 1e-9) {
      const img = CORNER_IMAGES[key];
      return { x: img.x, y: img.y, clamped: false, rawX: img.x, rawY: img.y };
    }
  }

  const p = { u, v };
  const idx = sectorIndex(calibration, u, v);
  const tri = calibration.triangles[idx];
  const denom = tri.ta.u * tri.tb.v - tri.tb.u * tri.ta.v;
  if (!Number.isFinite(denom) || Math.abs(denom) < 1e-12) return null;
  const w = barycentric(p, tri.ta, tri.tb, denom);
  const rawX = w.wA * 0.5 + w.wB * tri.ia.x + w.wC * tri.ib.x;
  const rawY = w.wA * 0.5 + w.wB * tri.ia.y + w.wC * tri.ib.y;
  if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) return null;

  const tol = 1e-9;
  const inside = w.wA >= -tol && w.wB >= -tol && w.wC >= -tol;
  if (inside) {
    const x = clamp(rawX, 0, 1);
    const y = clamp(rawY, 0, 1);
    return { x, y, clamped: false, rawX, rawY };
  }
  // Outside the corner fan: clamp to the nearest polygon edge/vertex in
  // tangent space, then map along that edge.
  const edge = nearestBoundaryImage(calibration, p);
  return { x: edge.x, y: edge.y, clamped: true, rawX, rawY };
}

// Convenience: tangent-plane projection + mapping for a ray.
// Returns null if the ray is behind the camera or invalid.
export function mapRay(calibration, ray) {
  if (!calibration) return null;
  const r = normalizeRay(ray);
  if (!r) return null;
  const rf = dot(r, calibration.f);
  if (!(rf > BEHIND_EPS)) return null;
  const u = dot(r, calibration.e1) / rf;
  const v = dot(r, calibration.e2) / rf;
  if (!Number.isFinite(u) || !Number.isFinite(v)) return null;
  return mapTangent(calibration, u, v);
}

// Safe edge clamp for samples whose projection is invalid/behind: derived
// from relative yaw/pitch spans, always finite and in [0,1].
export function fallbackMap(calibration, ray) {
  if (!calibration) return { x: 0.5, y: 1, clamped: true };
  const r = normalizeRay(ray);
  if (!r) return { x: 0.5, y: 1, clamped: true };
  const relYaw = wrapToPi(yawOf(r) - yawOf(calibration.f));
  const pitch = pitchOf(r);
  const yawW = calibration.yawRight - calibration.yawLeft;
  const pitchH = calibration.pitchTop - calibration.pitchBottom;
  const x = yawW !== 0 && Number.isFinite(yawW)
    ? clamp((relYaw - calibration.yawLeft) / yawW, 0, 1)
    : 0.5;
  const y = pitchH !== 0 && Number.isFinite(pitchH)
    ? clamp((calibration.pitchTop - pitch) / pitchH, 0, 1)
    : 1;
  return { x, y, clamped: true };
}

// Evaluate the raw (pre-clamp) automatic-cover state for a ray.
// Returns:
//   enter  - raw aim is >= 5% of screen height / vertical span below the
//            lower edge (below bottom, or pitch below interpolated lower edge)
//   exit   - raw aim is back at the bottom edge
//   rawY   - unclamped normalized image y (may be null if projection invalid)
//   pitchDeficit - interpolated lower-edge pitch minus sample pitch (radians)
export function evaluateAutoCover(calibration, ray) {
  const invalid = {
    valid: false, enter: false, exit: false, rawX: null, rawY: null,
    rawU: null, rawV: null, pitchDeficit: null, inLowerRange: false,
    pitch: null, relYaw: null, pLower: null, verticalSpan: 0
  };
  if (!calibration) return invalid;
  const r = normalizeRay(ray);
  if (!r) return invalid;
  const mapped = mapRay(calibration, r);
  const rawY = mapped ? mapped.rawY : null;
  const rawX = mapped ? mapped.rawX : null;

  const pitch = pitchOf(r);
  const relYaw = wrapToPi(yawOf(r) - yawOf(calibration.f));
  const le = calibration.lowerEdge;
  const dyaw = le.yawBR - le.yawBL;
  const frac = dyaw !== 0 ? (relYaw - le.yawBL) / dyaw : 0.5;
  const fracClamped = clamp(frac, 0, 1);
  const pLower = lerp(le.pitchBL, le.pitchBR, fracClamped);
  const pitchDeficit = pLower - pitch; // positive when below lower edge
  const span = le.verticalSpan;
  // Only use the pitch fallback when the yaw is within (or just outside) the
  // bottom edge's horizontal span; side exits alone must never trigger cover.
  const margin = degToRad(1.0);
  // Physical left yaw is positive, so yawBL > yawBR.
  const inLowerRange = relYaw <= le.yawBL + margin && relYaw >= le.yawBR - margin;

  const rawFinite = rawY !== null && Number.isFinite(rawY);
  // For steep downward tilts the raw gnomonic projection becomes huge or
  // invalid (behind the tangent plane); use the interpolated lower-edge
  // pitch fallback only there, so normal aim hysteresis stays exact.
  const steepOrInvalid = !rawFinite || rawY > 2.0;
  // Raw extrapolation on the far side wedges can report y>1 for side-only
  // rays; require the pitch to actually be below the interpolated lower
  // edge as well so side exits alone never trigger cover.
  const enterRaw = rawFinite && rawY >= 1.0 + COVER_ENTER_BELOW && pitchDeficit > 0;
  const enterPitch = steepOrInvalid && inLowerRange && pitchDeficit >= COVER_ENTER_BELOW * span;
  const exitRaw = rawFinite && rawY <= 1.0 + COVER_EXIT_BELOW;
  const exitPitch = pitchDeficit <= 0;
  const enter = enterRaw || enterPitch;
  const exit = exitRaw || exitPitch;
  return {
    valid: true,
    enter,
    exit,
    rawX,
    rawY,
    rawU: rawX,
    rawV: rawY,
    pitch,
    relYaw,
    pLower,
    pitchDeficit,
    verticalSpan: span,
    inLowerRange,
    enterRaw,
    enterPitch,
    exitRaw,
    exitPitch
  };
}

// ---------------------------------------------------------------------------
// DOM-free session / input state machine
// ---------------------------------------------------------------------------

export const DEFAULT_SESSION_OPTIONS = {
  aimIntervalMs: AIM_INTERVAL_MS,
  staleMs: STALE_MS,
  maxSamples: 180,
  historyMs: 1200,
  stableMaxAgeMs: STABLE_MAX_AGE_MS,
  stableWindowMs: STABLE_WINDOW_MS,
  stableMinSpanMs: STABLE_MIN_SPAN_MS,
  stableTolRad: STABLE_TOL_DEG * DEG,
  reconnectBaseMs: 500,
  reconnectFactor: 1.6,
  reconnectMaxMs: 4000,
  viewport: { width: 390, height: 844 }
};

export function createSession(options = {}) {
  const opt = Object.assign({}, DEFAULT_SESSION_OPTIONS, options);
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const setT = typeof options.setTimeout === "function" ? options.setTimeout : setTimeout;
  const clearT = typeof options.clearTimeout === "function" ? options.clearTimeout : clearTimeout;
  const random = typeof options.random === "function" ? options.random : Math.random;
  const transport = options.transport || null;
  const onUpdate = typeof options.onUpdate === "function" ? options.onUpdate : null;
  const onUnpair = typeof options.onUnpair === "function" ? options.onUnpair : null;

  let token = typeof options.token === "string" && options.token.length > 0 ? options.token : null;

  // Connection / pairing.
  let phase = token ? "connecting" : "unpaired";
  let wsOpen = false;
  let ready = false;
  let paired = false;
  let game = null;
  let player = null;
  let testMode = false;
  let liveMode = false;
  let livePhase = null;
  let sessionMode = null;
  let active = false;
  let attempts = 0;
  let reconnectTimer = null;
  let manualUnpair = false;
  let authDenied = false;
  let busy = false;
  let lastError = "";

  // Sensor / calibration.
  let motionEnabled = false;
  let samples = [];
  let lastSample = null;
  let sensorEver = false;
  let stale = false;
  let calibrating = false;
  let calibrated = false;
  let calibration = null;
  let captures = [];
  let calibStep = 0;
  let lastCalibError = "";
  let lastCenterError = "";
  let lastSensorReject = "";

  // Safety / pause / cover.
  let hidden = false;
  let focused = true;
  let localPaused = false;
  let pausedSent = false;
  let inCover = false;
  let coverOnSent = false;
  let coverState = null;

  // Aim / fire output state.
  let lastAimSentAt = -Infinity;
  let lastAim = null;
  let lastMapped = null;
  let lastPreviewSentAt = -Infinity;
  let lastPreview = null;
  let lastStepSent = null;
  let lastFireAt = -Infinity;
  let requireFresh = true;

  function isFiniteNum(v) { return typeof v === "number" && Number.isFinite(v); }

  function emit() {
    if (onUpdate) {
      try { onUpdate(getState()); } catch (e) { /* UI errors must not break state */ }
    }
  }

  function sendRaw(obj) {
    if (!transport || typeof transport.send !== "function") return false;
    if (!wsOpen) return false;
    try { return transport.send(obj) !== false; } catch (e) { return false; }
  }

  function clearPreviewState() {
    lastPreviewSentAt = -Infinity;
    lastPreview = null;
  }

  function sendStep(value) {
    if (!liveMode || !wsOpen || !paired) return false;
    const step = (value === null || value === undefined) ? null : Number(value);
    if (step !== null && !(Number.isInteger(step) && step >= 0 && step <= 4)) return false;
    if (!sendRaw({ type: "step", step: step })) return false;
    lastStepSent = step;
    return true;
  }

  // -- local pause (hidden / blur / stale sensor) -----------------------------
  function sensorStaleAt(t) {
    return !!(lastSample && (t - lastSample.t) > opt.staleMs);
  }

  function isLocalPause() {
    return !!(hidden || !focused || stale);
  }

  function enterLocalPause() {
    const wasCover = inCover || coverOnSent;
    if (!(wsOpen && paired)) {
      inCover = false;
      coverOnSent = false;
      coverState = null;
      return;
    }
    let released = !wasCover;
    if (!pausedSent) {
      let hideOk = true;
      if (wasCover) hideOk = sendRaw({ type: "hide", on: false });
      const pauseOk = sendRaw({ type: "pause" });
      if (pauseOk) {
        pausedSent = true;
        if (liveMode) lastStepSent = null;
      }
      // The server's pause releases held inputs, so either delivery clears the
      // local cover state; if both failed keep it for tick() to retry.
      released = pauseOk || (wasCover && hideOk);
    } else if (wasCover) {
      released = sendRaw({ type: "hide", on: false });
    } else if (liveMode) {
      // Server already paused (e.g. during calibration); re-send pause on
      // hide/blur/stale so any display-only sight preview clears immediately.
      sendRaw({ type: "pause" });
      lastStepSent = null;
    }
    if (released) {
      inCover = false;
      coverOnSent = false;
      coverState = null;
    }
  }

  function updatePauseState() {
    const shouldPause = isLocalPause();
    if (shouldPause && !localPaused) {
      localPaused = true;
      enterLocalPause();
    } else if (!shouldPause && localPaused) {
      localPaused = false;
      pausedSent = false;
      // Resume on the next fresh tick (which will send aim before any hide).
    }
  }

  // -- cover helpers ----------------------------------------------------------
  // Clears cover state only after the release frame was actually sent (when
  // notify is requested); on failure the state is kept so callers retry.
  function resetCover(notify) {
    const wasCover = inCover || coverOnSent;
    if (notify && wasCover && wsOpen && paired) {
      if (!sendRaw({ type: "hide", on: false })) return false;
    }
    inCover = false;
    coverOnSent = false;
    coverState = null;
    return true;
  }

  // -- transport / reconnect --------------------------------------------------
  function clearReconnectTimer() {
    if (reconnectTimer !== null) {
      try { clearT(reconnectTimer); } catch (e) {}
      reconnectTimer = null;
    }
  }

  function scheduleReconnect() {
    if (!token || manualUnpair || authDenied) return;
    if (reconnectTimer !== null) return;
    const base = Math.min(
      opt.reconnectMaxMs,
      opt.reconnectBaseMs * Math.pow(opt.reconnectFactor, attempts)
    );
    const jitter = 0.75 + 0.5 * clamp(random(), 0, 1);
    const delay = Math.max(0, Math.min(opt.reconnectMaxMs, Math.round(base * jitter)));
    attempts += 1;
    if (!busy) {
      phase = "reconnecting";
      if (!lastError) lastError = "Connection lost — reconnecting…";
    }
    emit();
    reconnectTimer = setT(() => {
      reconnectTimer = null;
      connectNow();
    }, delay);
  }

  function connectNow() {
    clearReconnectTimer();
    if (!token || manualUnpair || authDenied) { emit(); return; }
    if (!transport || typeof transport.connect !== "function") { emit(); return; }
    if (wsOpen) return;
    if (phase !== "busy" && phase !== "reconnecting") phase = "connecting";
    emit();
    try {
      transport.connect();
    } catch (e) {
      socketClosed(1006, "connect failed");
    }
  }

  function socketOpened() {
    if (!token || manualUnpair || authDenied) {
      if (transport && transport.close) { try { transport.close(); } catch (e) {} }
      return;
    }
    clearPreviewState();
    lastStepSent = null;
    wsOpen = true;
    ready = false;
    paired = false;
    // New connection: reset all held/queued inputs and cover locally.
    inCover = false;
    coverOnSent = false;
    coverState = null;
    pausedSent = false;
    phase = "pairing";
    sendRaw({ type: "pair", token });
    emit();
  }

  function socketMessage(data) {
    let m = data;
    if (typeof data === "string") {
      try { m = JSON.parse(data); } catch (e) { return; }
    }
    if (!m || typeof m !== "object") return;
    if (m.type === "ready") {
      if (ready) return;
      ready = true;
      paired = true;
      wsOpen = true;
      attempts = 0;
      busy = false;
      authDenied = false;
      game = typeof m.game === "string" ? m.game : null;
      player = Number.isInteger(m.player) ? m.player : null;
      liveMode = m.live === true;
      livePhase = typeof m.livePhase === "string" ? m.livePhase : null;
      sessionMode = liveMode ? (m.mode === "solo" ? "solo" : "linked") : null;
      testMode = game === "timecrs2" && !liveMode;
      active = !!m.active;
      phase = "paired";
      lastError = "";
      requireFresh = true;
      // Still pinned down by hidden/blur/stale? Start the new server session
      // safely paused rather than resuming old input.
      inCover = false;
      coverOnSent = false;
      coverState = null;
      pausedSent = false;
      if (isLocalPause() && !pausedSent) {
        if (wsOpen && paired) {
          sendRaw({ type: "pause" });
          pausedSent = true;
        }
      }
      // Re-emit the in-page calibration state after every (re)pair so the
      // live server can resume this slot without a queued pre-start input.
      if (liveMode) {
        sendRaw({ type: "calibrated", on: !!calibrated });
        if (calibrating) { lastStepSent = null; sendStep(calibStep); }
      }
      emit();
      return;
    }
    if (m.type === "live") {
      if (!ready) return;
      if (typeof m.phase === "string" && m.phase !== livePhase) {
        livePhase = m.phase;
        emit();
      }
      return;
    }
    if (m.type === "status") {
      if (!ready) return;
      const next = !!m.active;
      if (next !== active) {
        active = next;
        if (!active) resetCover(true);
        // When active becomes true again, the next fresh tick re-evaluates
        // automatic cover and re-arms hide on if still pointed down.
      }
      emit();
      return;
    }
  }

  function socketClosed(code, reason) {
    wsOpen = false;
    ready = false;
    paired = false;
    inCover = false;
    coverOnSent = false;
    coverState = null;
    pausedSent = false;
    lastAimSentAt = -Infinity;
    clearPreviewState();
    lastStepSent = null;
    requireFresh = true;
    const wasManual = manualUnpair;
    if (wasManual) {
      phase = "unpaired";
      emit();
      return;
    }
    if (code === 4001) {
      authDenied = true;
      busy = false;
      lastError = "Pairing rejected (4001). Rescan the QR code from the Mac terminal.";
      phase = "unauthorized";
      emit();
      return;
    }
    if (code === 4002) {
      busy = true;
      lastError = "Slot busy (4002). Another phone is paired to this player slot.";
      phase = "busy";
      emit();
      scheduleReconnect();
      return;
    }
    busy = false;
    livePhase = null;
    sessionMode = null;
    if (code === 1009) lastError = "Message too large (1009); reconnecting…";
    else if (code === 4000) lastError = "Heartbeat timeout (4000); reconnecting…";
    else if (typeof reason === "string" && reason) lastError = "Connection closed (" + code + "); reconnecting…";
    else lastError = "Connection lost; reconnecting…";
    if (token) {
      phase = "reconnecting";
      emit();
      scheduleReconnect();
    } else {
      phase = "unpaired";
      emit();
    }
  }

  // -- unpair -----------------------------------------------------------------
  function unpair() {
    if (wsOpen && paired) {
      if (inCover || coverOnSent) sendRaw({ type: "hide", on: false });
      sendRaw({ type: "pause" });
    }
    manualUnpair = true;
    token = null;
    authDenied = false;
    busy = false;
    clearReconnectTimer();
    if (transport && typeof transport.close === "function") {
      try { transport.close(); } catch (e) {}
    }
    wsOpen = false;
    ready = false;
    paired = false;
    inCover = false;
    coverOnSent = false;
    coverState = null;
    pausedSent = false;
    samples = [];
    lastSample = null;
    sensorEver = false;
    stale = false;
    motionEnabled = false;
    hidden = false;
    focused = true;
    localPaused = false;
    calibrating = false;
    calibrated = false;
    calibration = null;
    captures = [];
    calibStep = 0;
    lastCalibError = "";
    lastCenterError = "";
    lastSensorReject = "";
    lastAim = null;
    lastMapped = null;
    lastAimSentAt = -Infinity;
    clearPreviewState();
    lastStepSent = null;
    requireFresh = true;
    game = null;
    player = null;
    testMode = false;
    liveMode = false;
    livePhase = null;
    sessionMode = null;
    active = false;
    lastError = "";
    phase = "unpaired";
    if (onUnpair) { try { onUnpair(); } catch (e) {} }
    emit();
  }

  // -- sensor samples ---------------------------------------------------------
  function trimSamples(t) {
    const cutoff = t - opt.historyMs;
    while (samples.length > 0 && samples[0].t < cutoff) samples.shift();
    while (samples.length > opt.maxSamples) samples.shift();
  }

  function orientation(ev, ts) {
    if (!motionEnabled) return false;
    if (!ev || typeof ev !== "object") return false;
    const alpha = ev.alpha, beta = ev.beta, gamma = ev.gamma;
    if (!isFiniteNum(alpha) || !isFiniteNum(beta) || !isFiniteNum(gamma)) {
      lastSensorReject = "invalid";
      return false;
    }
    const ray = rayFromAngles(alpha, beta, gamma);
    if (!ray) {
      lastSensorReject = "singular";
      return false;
    }
    const t = isFiniteNum(ts) ? ts : now();
    const sample = {
      t, ray, alpha, beta, gamma,
      yaw: yawOf(ray), pitch: pitchOf(ray)
    };
    lastSample = sample;
    sensorEver = true;
    lastSensorReject = "";
    requireFresh = false;
    samples.push(sample);
    trimSamples(t);
    if (stale) stale = false;
    updatePauseState();
    emit();
    return true;
  }

  function stableSample(t) {
    if (!lastSample) {
      return { ok: false, reason: "No motion data yet — hold the phone steady and wait for the sensor." };
    }
    if (t - lastSample.t > opt.stableMaxAgeMs) {
      return { ok: false, reason: "Sensor data is stale — hold steady and try again." };
    }
    const minT = t - opt.stableWindowMs;
    const recent = samples.filter((s) => s.t >= minT && s.t <= t + 1e-6);
    if (recent.length === 0) {
      return { ok: false, reason: "Hold steady — waiting for a fresh motion sample." };
    }
    const first = recent[0], last = recent[recent.length - 1];
    if (last.t - first.t < opt.stableMinSpanMs) {
      return { ok: false, reason: "Hold steady — capturing when the phone settles." };
    }
    let sx = 0, sy = 0, sz = 0;
    for (const s of recent) {
      sx += s.ray.x; sy += s.ray.y; sz += s.ray.z;
    }
    const mean = normalizeRay({ x: sx, y: sy, z: sz });
    if (!mean) return { ok: false, reason: "Hold steady — phone is moving." };
    for (const s of recent) {
      if (angleBetween(s.ray, mean) > opt.stableTolRad) {
        return { ok: false, reason: "Hold steady — phone is moving." };
      }
    }
    return { ok: true, ray: mean };
  }

  // -- calibration ------------------------------------------------------------
  function recalibrate() {
    calibrated = false;
    calibration = null;
    calibrating = true;
    captures = [];
    calibStep = 0;
    lastCalibError = "";
    lastCenterError = "";
    clearPreviewState();
    inCover = false;
    coverOnSent = false;
    coverState = null;
    if (wsOpen && paired) {
      // Clear any held pedal, then pause the server for the whole calibration.
      // In live mode also reset the server-side calibrated flag immediately.
      if (liveMode) sendRaw({ type: "calibrated", on: false });
      sendRaw({ type: "hide", on: false });
      sendRaw({ type: "pause" });
      pausedSent = true;
      if (liveMode) { lastStepSent = null; sendStep(0); }
    }
    emit();
  }

  function capture() {
    if (!calibrating) return false;
    if (!motionEnabled) {
      lastCalibError = "Enable motion before calibrating.";
      emit();
      return false;
    }
    const t = now();
    if (hidden || !focused) {
      lastCalibError = "Return to the page before calibrating.";
      emit();
      return false;
    }
    const stable = stableSample(t);
    if (!stable.ok) {
      lastCalibError = stable.reason;
      emit();
      return false;
    }
    const label = CALIB_ORDER[calibStep];
    captures.push({ label, ray: stable.ray });
    calibStep = captures.length;
    lastCalibError = "";
    if (calibStep >= CALIB_ORDER.length) {
      const res = validateCalibration(captures);
      if (!res.ok) {
        lastCalibError = res.reason;
        captures = [];
        calibStep = 0;
        calibrated = false;
        calibration = null;
        calibrating = true;
        clearPreviewState();
        if (wsOpen && paired && liveMode) {
          sendRaw({ type: "calibrated", on: false });
          lastStepSent = null;
          sendStep(0);
        }
        emit();
        return false;
      }
      calibration = res.calibration;
      calibrated = true;
      calibrating = false;
      captures = [];
      calibStep = 0;
      pausedSent = false;
      inCover = false;
      coverOnSent = false;
      coverState = null;
      clearPreviewState();
      lastAimSentAt = -Infinity;
      if (wsOpen && paired && liveMode) {
        sendRaw({ type: "calibrated", on: true });
        sendStep(null);
        lastStepSent = null;
      }
      emit();
      return true;
    }
    if (wsOpen && paired && liveMode) sendStep(calibStep);
    emit();
    return true;
  }

  function center() {
    if (!calibrated || !calibration || calibrating) return false;
    const stable = stableSample(now());
    if (!stable.ok) {
      lastCenterError = stable.reason;
      emit();
      return false;
    }
    const res = recenterCalibration(calibration, stable.ray);
    if (!res.ok) {
      lastCenterError = res.reason;
      emit();
      return false;
    }
    calibration = res.calibration;
    lastCenterError = "";
    emit();
    return true;
  }

  // -- output gating ----------------------------------------------------------
  function freshSampleAt(t) {
    return !!(lastSample && !stale && (t - lastSample.t) <= opt.staleMs);
  }

  // Display-only rough sight preview: LIVE mode only, never feeds aim/fire/
  // readiness/gate/bridge state.  Hidden/blur/stale/background/paused or
  // disconnected states stop sending so the server clears within ~400 ms.
  function sendPreviewAt(t, x, y, approximate) {
    if (!liveMode || testMode) return false;
    if (!ready || !paired || !wsOpen) return false;
    if (!motionEnabled || hidden || !focused || localPaused || stale) return false;
    if (!freshSampleAt(t)) return false;
    if (!isFiniteNum(x) || !isFiniteNum(y)) return false;
    if (t - lastPreviewSentAt < PREVIEW_INTERVAL_MS) return false;
    const px = clamp(x, 0, 1);
    const py = clamp(y, 0, 1);
    if (!sendRaw({ type: "preview", x: px, y: py })) return false;
    lastPreviewSentAt = t;
    lastPreview = { x: px, y: py, approximate: !!approximate, t };
    return true;
  }

  function canFireAt(t) {
    return !!(
      ready && paired && wsOpen && active && calibrated && calibration &&
      !calibrating && motionEnabled && !hidden && focused && !localPaused &&
      !inCover && !stale && freshSampleAt(t)
    );
  }

  function canFire() { return canFireAt(now()); }

  function canCoinAt(t) {
    return !!(
      liveMode && livePhase === "playing" && ready && paired && wsOpen &&
      active && calibrated && calibration && !calibrating && motionEnabled &&
      !hidden && focused && !localPaused && !stale && freshSampleAt(t)
    );
  }

  // Tick: called at ~60 Hz by the browser rAF loop (or manually in tests).
  // Handles stale detection, aim cadence, automatic cover, and resume.
  function tick(ts) {
    const t = isFiniteNum(ts) ? ts : now();
    let changed = false;

    if (lastSample && !stale && sensorStaleAt(t)) {
      stale = true;
      changed = true;
      updatePauseState(); // sends hide off + pause when possible
    }

    if (!ready || !paired || !wsOpen) {
      if (changed) emit();
      return;
    }
    // Retry any pause/cover release that did not reach the server while the
    // socket stayed open.
    if (localPaused && wsOpen && paired) {
      if ((inCover || coverOnSent) && sendRaw({ type: "hide", on: false })) {
        inCover = false;
        coverOnSent = false;
        coverState = null;
        changed = true;
      }
      if (!pausedSent && sendRaw({ type: "pause" })) {
        pausedSent = true;
        inCover = false;
        coverOnSent = false;
        coverState = null;
        changed = true;
      }
    }
    if (calibrating) {
      // Sync the requested calibration step (Mac highlight) including after
      // resume/reconnect; never affects readiness, gate or launch.
      if (liveMode && !hidden && focused && !stale && wsOpen && paired &&
          lastStepSent !== calibStep) {
        sendStep(calibStep);
      }
      // After the CENTER capture, show a rough live sight on the Mac
      // calibration rectangles while the remaining corners are captured.
      if (liveMode && captures.length >= 1 && lastSample) {
        const p = previewAim(captures, lastSample.ray);
        if (p && sendPreviewAt(t, p.x, p.y, true)) changed = true;
      }
      if (changed) emit();
      return;
    }
    if (!calibrated || !calibration || !motionEnabled) {
      if (changed) emit();
      return;
    }
    if (hidden || !focused || localPaused) {
      if (changed) emit();
      return;
    }
    if (requireFresh || !freshSampleAt(t)) {
      if (changed) emit();
      return;
    }

    const ray = lastSample.ray;
    const mapped = mapRay(calibration, ray);
    const evalCover = evaluateAutoCover(calibration, ray);
    coverState = evalCover;

    let aimX, aimY, invalid = false;
    if (mapped) {
      aimX = mapped.x;
      aimY = mapped.y;
      lastMapped = mapped;
    } else {
      invalid = true;
      const fb = fallbackMap(calibration, ray);
      aimX = fb.x;
      aimY = (inCover || (active && evalCover.enter)) ? 1 : fb.y;
      lastMapped = { x: aimX, y: aimY, clamped: true, rawX: null, rawY: null, invalid: true };
    }
    aimX = clamp(aimX, 0, 1);
    aimY = clamp(aimY, 0, 1);

    // Fresh clamped aim heartbeat first (also unpauses the server on resume).
    if (t - lastAimSentAt >= opt.aimIntervalMs) {
      if (sendRaw({ type: "aim", x: aimX, y: aimY })) {
        lastAimSentAt = t;
        lastAim = { x: aimX, y: aimY };
        changed = true;
      }
    }

    // Calibrated sight uses the exact normalized aim coords (including
    // recenter and automatic cover); still strictly display-only.
    if (liveMode && sendPreviewAt(t, aimX, aimY, false)) changed = true;

    // Automatic cover / reload, only while active and with a fresh sample.
    // Commit each transition only after the hide frame is accepted by the
    // transport; a failed send leaves the previous safe state in place and is
    // retried on the next tick.
    if (!active) {
      if ((inCover || coverOnSent) && resetCover(true)) changed = true;
    } else if (!inCover) {
      if (evalCover.enter && sendRaw({ type: "hide", on: true })) {
        inCover = true;
        coverOnSent = true;
        changed = true;
      }
    } else if (evalCover.exit && sendRaw({ type: "hide", on: false })) {
      inCover = false;
      coverOnSent = false;
      changed = true;
    }

    if (changed) emit();
  }

  function fire() {
    const t = now();
    if (!ready || !paired || !wsOpen) return false;
    if (liveMode && livePhase !== "playing") return false;
    if (!active || calibrated !== true || !calibration || calibrating) return false;
    if (!motionEnabled || hidden || !focused || localPaused || stale) return false;
    if (!freshSampleAt(t)) return false;
    if (inCover) return false;

    // Guard against a tap arriving between orientation and the next tick:
    // if the freshest raw aim is already past the lower edge, block the shot
    // and engage cover promptly.
    const evalCover = evaluateAutoCover(calibration, lastSample.ray);
    if (evalCover.enter) {
      coverState = evalCover;
      if (sendRaw({ type: "hide", on: true })) {
        inCover = true;
        coverOnSent = true;
      }
      emit();
      return false;
    }
    const mapped = mapRay(calibration, lastSample.ray);
    if (!mapped) return false; // behind camera / invalid -> no wild shot
    const x = clamp(mapped.x, 0, 1);
    const y = clamp(mapped.y, 0, 1);
    if (!sendRaw({ type: "fire", x, y })) return false;
    lastAim = { x, y };
    lastFireAt = t;
    return true;
  }

  function coin() {
    const t = now();
    if (!canCoinAt(t)) return false;
    return sendRaw({ type: "coin" });
  }

  function setMotionEnabled(on) {
    motionEnabled = !!on;
    if (!motionEnabled) {
      samples = [];
      lastSample = null;
      sensorEver = false;
      stale = false;
      clearPreviewState();
      updatePauseState();
    }
    emit();
  }

  function setHidden(on) {
    hidden = !!on;
    updatePauseState();
    emit();
  }

  function setFocused(on) {
    focused = !!on;
    updatePauseState();
    emit();
  }

  function clearCenterError() {
    if (lastCenterError) {
      lastCenterError = "";
      emit();
    }
  }

  function getState() {
    const t = now();
    const fresh = freshSampleAt(t);
    const calibStepLabel = calibrating ? CALIB_ORDER[calibStep] : null;
    return {
      phase,
      hasToken: !!token,
      wsOpen,
      ready,
      paired,
      game,
      player,
      testMode,
      liveMode,
      livePhase,
      sessionMode,
      active,
      motionEnabled,
      sensorSeen: sensorEver,
      sensorLive: !!(lastSample && !stale && fresh),
      sensorStale: !!stale,
      sensorReject: lastSensorReject,
      calibrating,
      calibrated,
      calibStep,
      calibStepLabel,
      requestedStep: calibrating ? CALIB_ORDER[calibStep] : null,
      calibCount: calibrating ? captures.length : 0,
      calibTotal: CALIB_ORDER.length,
      lastCalibError,
      lastCenterError,
      inCover,
      coverIndicator: inCover ? "COVER / RELOADING" : "",
      paused: localPaused,
      hidden,
      focused,
      busy,
      authDenied,
      lastError,
      lastAim: lastAim ? { x: lastAim.x, y: lastAim.y } : null,
      preview: (liveMode && lastPreview && !hidden && focused && !localPaused && !stale && freshSampleAt(t))
        ? { x: lastPreview.x, y: lastPreview.y, approximate: !!lastPreview.approximate }
        : null,
      previewHint: (liveMode && calibrating && calibStep === 0)
        ? "Aim phone at the glowing ring; diamond = rough preview only" : "",
      canFire: canFireAt(t),
      canCoin: canCoinAt(t),
      viewport: { width: opt.viewport.width, height: opt.viewport.height }
    };
  }

  // Kick off the connection if a token was supplied.
  if (token && transport) {
    connectNow();
  } else {
    emit();
  }

  return {
    orientation,
    tick,
    fire,
    coin,
    capture,
    center,
    recalibrate,
    unpair,
    setMotionEnabled,
    setHidden,
    setFocused,
    socketOpened,
    socketMessage,
    socketClosed,
    clearCenterError,
    getState,
    reconnect: connectNow
  };
}

// ---------------------------------------------------------------------------
// Browser bootstrap (no-op in Node)
// ---------------------------------------------------------------------------

const GATE_STEP_TEXT = {
  center: "CENTER of the game image",
  TL: "TOP-LEFT corner",
  TR: "TOP-RIGHT corner",
  BR: "BOTTOM-RIGHT corner",
  BL: "BOTTOM-LEFT corner"
};

// Before the live game launches there is no game window yet: calibration is
// captured against this phone's red/blue 4:3 rectangle on the Mac dashboard.
const LIVE_GATE_STEP_TEXT = {
  center: "CENTER of your red/blue 4:3 calibration rectangle on the Mac",
  TL: "TOP-LEFT corner of your red/blue 4:3 rectangle",
  TR: "TOP-RIGHT corner of your red/blue 4:3 rectangle",
  BR: "BOTTOM-RIGHT corner of your red/blue 4:3 rectangle",
  BL: "BOTTOM-LEFT corner of your red/blue 4:3 rectangle"
};

// Large phone calibration directions (plain words, no corner abbreviations).
const CALIB_DIRECTION = {
  center: "CENTER",
  TL: "TOP LEFT",
  TR: "TOP RIGHT",
  BR: "BOTTOM RIGHT",
  BL: "BOTTOM LEFT"
};
const CALIB_ARROW = {
  center: "◎",
  TL: "↖",
  TR: "↗",
  BR: "↘",
  BL: "↙"
};

function gameLabel(game) {
  if (game === "timecris") return "TIME CRISIS";
  if (game === "timecrs2") return "TIME CRISIS II";
  if (typeof game === "string" && game) return game.toUpperCase();
  return "GAME";
}

export function bootBrowser() {
  if (typeof window === "undefined" || typeof document === "undefined") return null;

  const $ = (id) => document.getElementById(id);
  const el = {
    pairGate: $("pairGate"),
    pairTitle: $("pairTitle"),
    pairDetail: $("pairDetail"),
    motionGate: $("motionGate"),
    gateTitle: $("gateTitle"),
    gateHint: $("gateHint"),
    gateTrouble: $("gateTrouble"),
    gateBadge: $("gateBadge"),
    app: $("app"),
    gameLine: $("gameLine"),
    modeBadge: $("modeBadge"),
    prompt: $("prompt"),
    chipConn: $("chipConn"),
    chipActive: $("chipActive"),
    chipSensor: $("chipSensor"),
    chipCalib: $("chipCalib"),
    coverBanner: $("coverBanner"),
    aimReadout: $("aimreadout"),
    fire: $("firepad"),
    controls: $("controls"),
    center: $("btn-center"),
    recalib: $("btn-recalib"),
    coin: $("btn-coin"),
    unpair: $("btn-unpair"),
    sensorWarn: $("sensorWarn"),
    calibPanel: $("calibPanel"),
    calibContext: $("calibContext"),
    calibStep: $("calibStep"),
    calibArrow: $("calibArrow"),
    calibDir: $("calibDir"),
    calibCue: $("calibCue"),
    calibFeedback: $("calibFeedback"),
    calibPoints: Array.from(document.querySelectorAll("#calibFrame .calibPoint"))
  };

  function setText(node, text) { if (node && node.textContent !== text) node.textContent = text; }
  function show(node, visible) {
    if (!node || !node.classList) return;
    const isHidden = node.classList.contains("hidden");
    if (isHidden !== !visible) node.classList.toggle("hidden", !visible);
  }
  function setClass(node, base, extra) {
    if (!node) return;
    node.className = base + (extra ? " " + extra : "");
  }
  function showGate(title, hint, opts) {
    show(el.motionGate, true);
    setText(el.gateTitle, title);
    setText(el.gateHint, hint || "");
    if (el.gateBadge) {
      const badge = (opts && opts.badge) || "ENABLE MOTION — TAP HERE";
      const isDisabled = !!(opts && opts.disabled);
      if (el.gateBadge.textContent !== badge) el.gateBadge.textContent = badge;
      if ("disabled" in el.gateBadge && el.gateBadge.disabled !== isDisabled) el.gateBadge.disabled = isDisabled;
      if (el.gateBadge.classList.contains("disabled") !== isDisabled) el.gateBadge.classList.toggle("disabled", isDisabled);
      if (opts && opts.pending) {
        if (el.gateBadge.getAttribute("aria-busy") !== "true") el.gateBadge.setAttribute("aria-busy", "true");
      } else if (el.gateBadge.getAttribute("aria-busy")) {
        el.gateBadge.removeAttribute("aria-busy");
      }
    }
    show(el.gateTrouble, !!(opts && opts.trouble));
    show(el.gateHint, !!hint);
  }
  function hideGate() { show(el.motionGate, false); }
  function showPairGate(title, detail) {
    if (el.pairGate && el.pairGate.classList) el.pairGate.classList.remove("hidden");
    setText(el.pairTitle, title);
    setText(el.pairDetail, detail);
    hideGate();
  }
  function hidePairGate() { show(el.pairGate, false); }

  const nowFn = () => (typeof performance !== "undefined" && performance.now ? performance.now() : Date.now());
  const secure = location.protocol === "https:";

  // Token is read from the fragment and stripped from the address bar /
  // history immediately; it is never stored, rendered, or logged.
  function readToken() {
    const rawHash = typeof location.hash === "string" ? location.hash : "";
    let tok = rawHash.length > 1 ? rawHash.slice(1) : "";
    try { tok = decodeURIComponent(tok); } catch (e) { /* keep raw */ }
    tok = tok.trim();
    try {
      if (typeof history !== "undefined" && history.replaceState) {
        history.replaceState(null, "", location.pathname + location.search);
      } else {
        location.hash = "";
      }
    } catch (e) { /* ignore */ }
    return tok || null;
  }

  const token = readToken();

  if (!secure) {
    if (!token) {
      showPairGate("SCAN QR FROM MAC TERMINAL", "Open the https link shown next to the QR code in the terminal.");
    } else {
      showPairGate("HTTPS REQUIRED", "This page must be opened over HTTPS (scan the QR code again). Motion sensors and the secure socket need HTTPS.");
    }
    setClass(el.chipConn || $("chipConn"), "chip", "warn");
    return null;
  }
  if (!token) {
    showPairGate("SCAN QR FROM MAC TERMINAL", "Open the https link shown next to the QR code in the terminal. Reload after the server restarts.");
    setText($("chipConn"), "NOT PAIRED");
    return null;
  }

  hidePairGate();
  show(el.app || $("app"), true);

  // -- transport --------------------------------------------------------------
  let ws = null;
  let session = null;
  const transport = {
    connect() {
      let sock;
      try {
        sock = new WebSocket("wss://" + location.host + "/ws");
      } catch (e) {
        setTimeout(() => { if (session) session.socketClosed(1006, "websocket unavailable"); }, 0);
        return;
      }
      ws = sock;
      sock.onopen = () => { if (sock === ws && session) session.socketOpened(); };
      sock.onmessage = (ev) => { if (sock === ws && session) session.socketMessage(ev.data); };
      sock.onclose = (ev) => {
        if (sock !== ws) return;
        ws = null;
        if (session) session.socketClosed(ev.code || 1006, ev.reason || "");
      };
      sock.onerror = () => { try { sock.close(); } catch (e) {} };
    },
    close() {
      const sock = ws;
      ws = null;
      if (sock) {
        try {
          sock.onopen = sock.onmessage = sock.onclose = sock.onerror = null;
          sock.close();
        } catch (e) {}
      }
    },
    send(obj) {
      if (!ws || ws.readyState !== 1) return false;
      try { ws.send(JSON.stringify(obj)); return true; } catch (e) { return false; }
    }
  };

  // -- motion permission / sensor --------------------------------------------
  let motionRequested = false;
  let motionSeq = 0;
  let sensorAttached = false;
  let sensorWatchTimer = null;
  let sawRawOrientation = false;
  let wakeLock = null;
  let gateError = null;
  let sensorTimeoutWarn = false;
  let centerErrorTimer = null;
  let lastSeenCenterError = "";
  let calibNotice = "";
  let calibNoticeUntil = 0;
  let lastCalibStepSeen = 0;
  let wasCalibrating = false;

  function permissionErrorName(err) {
    if (err && typeof err === "object") {
      if (typeof err.name === "string" && err.name.trim()) return err.name.trim();
      if (err.constructor && typeof err.constructor.name === "string" && err.constructor.name.trim()) {
        return err.constructor.name.trim();
      }
    }
    if (typeof err === "string" && err.trim()) return err.trim();
    return "Error";
  }

  function setGateError(kind, title, hint, badge, opts) {
    gateError = {
      kind,
      title,
      hint,
      badge,
      disabled: !!(opts && opts.disabled),
      pending: !!(opts && opts.pending)
    };
    showGate(gateError.title, gateError.hint, {
      badge: gateError.badge,
      disabled: gateError.disabled,
      pending: gateError.pending,
      trouble: true
    });
  }

  function stopSensor() {
    motionSeq += 1;
    if (sensorAttached) {
      window.removeEventListener("deviceorientation", onDeviceOrientation);
      sensorAttached = false;
    }
    motionRequested = false;
    sawRawOrientation = false;
    sensorTimeoutWarn = false;
    gateError = null;
    if (sensorWatchTimer !== null) {
      try { clearTimeout(sensorWatchTimer); } catch (e) {}
      sensorWatchTimer = null;
    }
    if (wakeLock && typeof wakeLock.release === "function") {
      try { wakeLock.release(); } catch (e) {}
    }
    wakeLock = null;
  }

  function requestWakeLock() {
    try {
      if (navigator.wakeLock && typeof navigator.wakeLock.request === "function") {
        navigator.wakeLock.request("screen").then((wl) => {
          wakeLock = wl;
          if (wl && wl.addEventListener) {
            wl.addEventListener("release", () => { wakeLock = null; });
          }
        }).catch(() => {});
      }
    } catch (e) { /* best effort */ }
  }

  function onDeviceOrientation(ev) {
    if (!ev) return;
    const alpha = ev.alpha, beta = ev.beta, gamma = ev.gamma;
    if (typeof alpha !== "number" || typeof beta !== "number" || typeof gamma !== "number" ||
        !Number.isFinite(alpha) || !Number.isFinite(beta) || !Number.isFinite(gamma)) {
      // Some browsers send a first event with null values before settling.
      return;
    }
    sawRawOrientation = true;
    sensorTimeoutWarn = false;
    if (gateError && gateError.kind === "nodata") gateError = null;
    if (el.sensorWarn) el.sensorWarn.classList.add("hidden");
    if (session) session.orientation({ alpha, beta, gamma }, nowFn());
  }

  function attachSensor() {
    if (!sensorAttached) {
      window.addEventListener("deviceorientation", onDeviceOrientation, { passive: true });
      sensorAttached = true;
    }
    gateError = null;
    sensorTimeoutWarn = false;
    if (session) session.setMotionEnabled(true);
    hideGate();
    if (sensorWatchTimer !== null) {
      try { clearTimeout(sensorWatchTimer); } catch (e) {}
    }
    sensorWatchTimer = setTimeout(() => {
      sensorWatchTimer = null;
      if (sawRawOrientation) return;
      sensorTimeoutWarn = true;
      setGateError(
        "nodata",
        "NO MOTION DATA",
        "Permission was granted but no orientation readings arrived. Keep this page open and tap RETRY MOTION; if there is still no data, rescan the QR from the Mac dashboard (reloading this page alone loses the pairing token) or try Safari/Chrome on a real phone over HTTPS.",
        "RETRY MOTION — TAP HERE"
      );
      render();
    }, 3000);
    requestWakeLock();
  }

  function permissionDenied(res, reqId) {
    if (reqId !== motionSeq) return;
    motionRequested = false;
    const extra = typeof res === "string" && res && res !== "denied" ? " (" + res + ")" : "";
    setGateError(
      "denied",
      "MOTION PERMISSION DENIED" + extra,
      "Allow Motion & Orientation access when prompted, then rescan the QR from the Mac dashboard and tap ENABLE MOTION again. Reloading this page alone loses the pairing token (it is stripped from the address bar).",
      "ENABLE MOTION — TAP HERE"
    );
  }

  function permissionRejected(err, reqId) {
    if (reqId !== motionSeq) return;
    motionRequested = false;
    const name = permissionErrorName(err);
    setGateError(
      "rejected",
      "MOTION PERMISSION REJECTED — " + name,
      "The browser rejected the permission request (" + name + "). Tap ENABLE MOTION again directly, or rescan the QR from the Mac dashboard (reloading this page alone loses the pairing token). If it keeps failing, use Safari or Chrome on a real phone over HTTPS.",
      "RETRY MOTION — TAP HERE"
    );
  }

  function enableMotion() {
    if (motionRequested && !sensorTimeoutWarn) return;
    if (sensorTimeoutWarn || (gateError && gateError.kind === "nodata")) {
      stopSensor();
      if (session) session.setMotionEnabled(false);
    }
    if (typeof window.isSecureContext === "boolean" && window.isSecureContext === false) {
      setGateError(
        "insecure",
        "HTTPS REQUIRED",
        "Motion permission needs a secure HTTPS page. Open the HTTPS QR link from the Mac dashboard (rescan the QR); plain http or an untrusted certificate cannot use motion sensors.",
        "HTTPS REQUIRED — RESCAN QR",
        { disabled: true }
      );
      return;
    }
    const D = typeof window.DeviceOrientationEvent !== "undefined" ? window.DeviceOrientationEvent : null;
    if (!D) {
      setGateError(
        "unsupported",
        "MOTION NOT SUPPORTED",
        "This browser does not expose DeviceOrientationEvent. Use Safari or Chrome on a real phone over HTTPS.",
        "MOTION UNAVAILABLE",
        { disabled: true }
      );
      return;
    }
    const reqId = ++motionSeq;
    motionRequested = true;
    if (typeof D.requestPermission === "function") {
      let perm = null;
      // Call requestPermission synchronously inside the trusted click/tap task,
      // before any DOM work or promise chaining. iOS Safari drops the prompt if
      // this happens after an await or a cancelled pointerdown.
      try {
        perm = D.requestPermission();
      } catch (e) {
        permissionRejected(e, reqId);
        return;
      }
      setGateError(
        "pending",
        "MOTION PERMISSION — ALLOW PROMPT",
        "Allow Motion & Orientation access in the prompt, then keep this page open. If the prompt never appears, rescan the QR from the Mac dashboard (reloading this page alone loses the pairing token) and tap ENABLE MOTION again.",
        "WAITING FOR PERMISSION…",
        { disabled: true, pending: true }
      );
      if (!perm || typeof perm.then !== "function") {
        attachSensor();
        return;
      }
      perm.then((res) => {
        if (reqId !== motionSeq) return;
        if (res === "granted") {
          attachSensor();
        } else {
          permissionDenied(res, reqId);
        }
      }, (err) => {
        permissionRejected(err, reqId);
      });
    } else {
      attachSensor();
    }
  }

  // -- render -----------------------------------------------------------------
  let inputGuardUntil = 0;
  let prevCalibrating = false;

  // Game is actively playable: TC2 live playing (solo or linked) or TC1 after
  // calibration (non-live, non-test). Pre-game keeps the secondary controls.
  function computeGameActive(st) {
    if (!st) return false;
    const livePlaying = !!(st.liveMode && st.livePhase === "playing");
    const tc1Playable = !!(st.ready && st.game && !st.liveMode && !st.testMode &&
      st.calibrated && !st.calibrating);
    return livePlaying || tc1Playable;
  }
  function isInputGuarded() { return nowFn() < inputGuardUntil; }

  function render() {
    if (!session) return;
    const s = session.getState();
    const livePlaying = !!(s.liveMode && s.livePhase === "playing");
    const gameActive = computeGameActive(s);

    // Overlays.
    if (s.phase === "unpaired" || s.authDenied || s.phase === "unauthorized") {
      showPairGate(
        s.authDenied || s.phase === "unauthorized" ? "PAIRING REJECTED — RESCAN QR" : "SCAN QR FROM MAC TERMINAL",
        s.lastError || "Open the https link shown next to the QR code in the terminal. Reload after the server restarts."
      );
    } else if (!s.motionEnabled || sensorTimeoutWarn) {
      hidePairGate();
      if (gateError) {
        showGate(gateError.title, gateError.hint, {
          badge: gateError.badge,
          disabled: gateError.disabled,
          pending: gateError.pending,
          trouble: true
        });
      } else {
        showGate(
          "ENABLE MOTION — TAP HERE",
          "Tap once to allow motion tracking, then hold the phone flat like a remote with the top edge pointing at the game screen.",
          { badge: "ENABLE MOTION — TAP HERE", trouble: true }
        );
      }
    } else {
      hidePairGate();
      hideGate();
    }

    const calibActive = !!s.calibrating;
    // Brief input lockout after the final capture so a double tap cannot
    // fall through onto FIRE or a newly shown control.
    if (prevCalibrating && !calibActive && s.calibrated) inputGuardUntil = nowFn() + 480;
    prevCalibrating = calibActive;
    if (el.app) {
      el.app.classList.toggle("calibrating", calibActive);
      el.app.classList.toggle("playing", gameActive);
    }
    show(el.calibPanel, calibActive);

    // Connection chip.
    let connText = "CONNECTING", connCls = "warn";
    if (s.phase === "paired") { connText = "CONNECTED"; connCls = "ok"; }
    else if (s.phase === "pairing") { connText = "PAIRING…"; connCls = "warn"; }
    else if (s.phase === "reconnecting") { connText = "RECONNECTING…"; connCls = "warn"; }
    else if (s.phase === "busy") { connText = "SLOT BUSY"; connCls = "warn"; }
    else if (s.phase === "unauthorized") { connText = "PAIR ERROR"; connCls = "warn"; }
    else if (s.phase === "unpaired") { connText = "NOT PAIRED"; connCls = "warn"; }
    setText(el.chipConn, connText);
    setClass(el.chipConn, "chip", connCls);

    // Game / player / test mode.
    if (s.ready && s.game) {
      setText(el.gameLine, gameLabel(s.game) + " — P" + (s.player === null ? "?" : s.player));
    } else if (s.phase === "pairing") {
      setText(el.gameLine, "PAIRING…");
    } else if (s.phase === "busy") {
      setText(el.gameLine, "SLOT BUSY — WAITING");
    } else if (s.phase === "reconnecting") {
      setText(el.gameLine, "RECONNECTING…");
    } else if (s.phase === "paired") {
      setText(el.gameLine, "PAIRED");
    } else {
      setText(el.gameLine, "NOT CONNECTED");
    }
    show(el.modeBadge, !!s.testMode || !!s.liveMode);
    if (s.testMode) {
      setText(el.modeBadge, "TEST MODE — CALIBRATION ONLY (NO GAMEPLAY OUTPUT)");
    } else if (s.liveMode) {
      const solo = s.sessionMode === "solo";
      setText(el.modeBadge, s.livePhase === "playing"
        ? (solo ? "LIVE LINK — SOLO PLAYING" : "LIVE LINK — PLAYING")
        : (s.livePhase === "exited"
          ? "LIVE LINK — GAME ENDED"
          : (solo ? "LIVE LINK — SOLO CALIBRATE" : "LIVE LINK — CALIBRATE BOTH PHONES")));
    }

    // Active / focus chip.
    if (s.testMode) {
      setText(el.chipActive, s.active ? "TEST ACTIVE" : "TEST INACTIVE");
      setClass(el.chipActive, "chip", s.active ? "ok" : "warn");
    } else if (s.liveMode) {
      setText(el.chipActive, s.active ? "LINK ACTIVE" : "LINK WAITING");
      setClass(el.chipActive, "chip", s.active ? "ok" : "warn");
    } else {
      setText(el.chipActive, s.active ? "MAME ACTIVE" : "MAME INACTIVE");
      setClass(el.chipActive, "chip", s.active ? "ok" : "warn");
    }

    // Sensor chip.
    if (!s.motionEnabled) { setText(el.chipSensor, "SENSOR OFF"); setClass(el.chipSensor, "chip", "warn"); }
    else if (s.sensorStale) { setText(el.chipSensor, "SENSOR STALE"); setClass(el.chipSensor, "chip", "warn"); }
    else if (s.sensorSeen) { setText(el.chipSensor, "SENSOR LIVE"); setClass(el.chipSensor, "chip", "ok"); }
    else { setText(el.chipSensor, "SENSOR WAITING"); setClass(el.chipSensor, "chip", "warn"); }

    // Calibration chip.
    if (s.calibrating) {
      setText(el.chipCalib, "CALIBRATING " + s.calibCount + "/" + s.calibTotal);
      setClass(el.chipCalib, "chip", "warn");
    } else if (s.calibrated) {
      setText(el.chipCalib, "CALIBRATED");
      setClass(el.chipCalib, "chip", "ok");
    } else {
      setText(el.chipCalib, "NOT CALIBRATED");
      setClass(el.chipCalib, "chip", "warn");
    }

    // Passive automatic cover indicator (never a button).
    show(el.coverBanner, !!s.inCover);

    // Calibration focus panel: WHERE is the dominant visual.
    if (calibActive) {
      const stepKey = s.calibStepLabel || "center";
      const stepName = CALIB_DIRECTION[stepKey] || "CENTER";
      const stepArrow = CALIB_ARROW[stepKey] || "◎";
      let context = "PLAYER " + (s.player === null || s.player === undefined ? "?" : s.player);
      let ctxColor = "";
      if (s.liveMode && s.player === 1) { context = "RED — PLAYER 1"; ctxColor = "red"; }
      else if (s.liveMode && s.player === 2) { context = "BLUE — PLAYER 2"; ctxColor = "blue"; }
      else if (s.game) { context = gameLabel(s.game) + " — PLAYER " + (s.player === null || s.player === undefined ? "?" : s.player); }
      if (el.calibContext) {
        setText(el.calibContext, context);
        if (el.calibContext.className !== ctxColor) el.calibContext.className = ctxColor;
      }
      setText(el.calibStep, "STEP " + (s.calibCount + 1) + " OF " + s.calibTotal);
      setText(el.calibArrow, stepArrow);
      setText(el.calibDir, stepName);
      const cue = (s.liveMode && s.livePhase !== "playing")
        ? "Point the top of your phone at the glowing ring on the Mac."
        : "Point the top of your phone at the marked spot on the game screen.";
      setText(el.calibCue, cue);
      for (const point of (el.calibPoints || [])) {
        const key = point.getAttribute("data-point") || "";
        const idx = CALIB_ORDER.indexOf(key);
        point.classList.toggle("active", idx === s.calibStep);
        point.classList.toggle("done", idx >= 0 && idx < s.calibStep);
      }
      if (!wasCalibrating) {
        lastCalibStepSeen = s.calibStep;
        calibNotice = "";
      } else if (s.calibStep > lastCalibStepSeen) {
        const prevKey = CALIB_ORDER[lastCalibStepSeen];
        calibNotice = "Captured " + (CALIB_DIRECTION[prevKey] || "POINT") +
          " — next: " + stepName;
        calibNoticeUntil = nowFn() + 1100;
        lastCalibStepSeen = s.calibStep;
      } else if (s.calibStep < lastCalibStepSeen) {
        lastCalibStepSeen = s.calibStep;
        calibNotice = "";
      }
      wasCalibrating = true;
      if (el.calibFeedback) {
        if (s.lastCalibError) {
          setText(el.calibFeedback, s.lastCalibError);
          el.calibFeedback.className = "error";
          show(el.calibFeedback, true);
        } else if (calibNotice && nowFn() <= calibNoticeUntil) {
          setText(el.calibFeedback, calibNotice);
          el.calibFeedback.className = "ok";
          show(el.calibFeedback, true);
        } else {
          show(el.calibFeedback, false);
        }
      }
    } else {
      wasCalibrating = false;
      calibNotice = "";
      show(el.calibFeedback, false);
    }

    // Prompt / instructions.
    let prompt = "";
    if (s.phase === "busy") prompt = "SLOT BUSY — another phone is paired. Retrying…";
    else if (s.phase === "reconnecting" || s.phase === "pairing") prompt = "CONNECTING TO SERVER…";
    else if (s.calibrating) {
      const livePre = s.liveMode && s.livePhase !== "playing";
      const stepText = livePre ? LIVE_GATE_STEP_TEXT : GATE_STEP_TEXT;
      const lbl = stepText[s.calibStepLabel] || "the game image";
      if (s.lastCalibError) {
        prompt = s.lastCalibError + ((s.liveMode && s.calibStepLabel === "center")
          ? " Aim phone at the glowing ring on the Mac and tap CAPTURE to retry."
          : " Aim at " + lbl + " and tap CAPTURE to retry.");
      } else if (s.liveMode && s.calibStepLabel === "center") {
        prompt = "Aim phone at the glowing ring on the Mac — diamond is only a rough preview; hold steady, then tap CAPTURE (" + (s.calibCount + 1) + "/" + s.calibTotal + ").";
      } else {
        prompt = "Aim at " + lbl + " — hold steady, then tap CAPTURE (" + (s.calibCount + 1) + "/" + s.calibTotal + ").";
      }
    } else if (s.hidden) prompt = "PAUSED — return to this page";
    else if (!s.focused) prompt = "PAUSED — tap the page to resume";
    else if (s.paused && s.sensorStale) prompt = "PAUSED — sensor stale, keep phone steady";
    else if (s.paused) prompt = "PAUSED — hold phone steady to resume";
    else if (s.ready) {
      if (s.liveMode && s.livePhase === "exited") {
        prompt = "GAME ENDED";
      } else if (s.liveMode && s.livePhase !== "playing") {
        if (!s.calibrated) prompt = "CALIBRATE: tap RECALIBRATE, then capture CENTER + 4 corners of your red/blue rectangle on the Mac.";
        else if (!s.sensorSeen) prompt = "Waiting for motion — hold phone like a remote.";
        else if (s.sensorStale) prompt = "Sensor stale — hold phone steady like a remote.";
        else prompt = s.sessionMode === "solo"
          ? "CALIBRATED — keep aiming at your red rectangle; waiting to start the solo game"
          : "CALIBRATED — keep aiming at your red/blue rectangle; waiting for BOTH phones to start the game";
      } else if (!s.calibrated) prompt = "Tap RECALIBRATE, then capture the center and four corners of the game image.";
      else if (!s.sensorSeen) prompt = "Waiting for motion — hold phone like a remote.";
      else if (s.sensorStale) prompt = "Sensor stale — hold phone steady like a remote.";
      else if (!s.active) prompt = s.testMode ? "TEST INACTIVE — waiting for server output" : (s.liveMode ? "LINK WAITING — aim at the game image" : "MAME INACTIVE — bring the game to the front");
      else if (s.inCover) prompt = "COVER / RELOADING — raise back to the bottom edge to release";
      else prompt = "READY — AIM & FIRE";
    } else prompt = "CONNECTING TO SERVER…";
    setText(el.prompt, prompt);
    if (el.prompt) el.prompt.className = (s.ready && s.calibrated && !s.calibrating) ? "ok" : "empty";

    // Calibration / center transient errors are surfaced in the prompt too.
    if (!s.calibrating && s.lastCenterError && s.ready && s.calibrated) {
      // Show recenter failures briefly via prompt override only when present.
      setText(el.prompt, s.lastCenterError);
    }
    if (s.lastCenterError && s.lastCenterError !== lastSeenCenterError) {
      lastSeenCenterError = s.lastCenterError;
      if (centerErrorTimer !== null) { try { clearTimeout(centerErrorTimer); } catch (e) {} }
      centerErrorTimer = setTimeout(() => {
        centerErrorTimer = null;
        lastSeenCenterError = "";
        if (session) session.clearCenterError();
      }, 3000);
    } else if (!s.lastCenterError) {
      lastSeenCenterError = "";
    }

    // Sensor timeout / stale guidance (visible after permission; the
    // permission troubleshooting overlay is already hidden then).
    if (el.sensorWarn) {
      if (s.motionEnabled && s.sensorStale) {
        el.sensorWarn.classList.remove("hidden");
        setText(el.sensorWarn, "SENSOR STALE — hold the phone flat like a remote. If this persists: keep this page in front, then rescan the QR from the Mac dashboard (reloading this page alone loses the pairing token) and use Safari/Chrome over HTTPS.");
      } else if (s.motionEnabled && !s.sensorSeen && sensorTimeoutWarn) {
        el.sensorWarn.classList.remove("hidden");
        setText(el.sensorWarn, "NO MOTION READINGS — tap RETRY MOTION. If this persists: keep this page open, rescan the QR from the Mac dashboard (reloading this page alone loses the pairing token), and use Safari/Chrome on a real phone over HTTPS.");
      } else if (!sensorTimeoutWarn) {
        el.sensorWarn.classList.add("hidden");
      }
    }

    // Aim readout.
    if (s.liveMode && s.calibrating && s.preview) {
      setText(el.aimReadout, "Approx. aim: x " + s.preview.x.toFixed(3) + "  y " + s.preview.y.toFixed(3));
    } else if (s.lastAim) {
      setText(el.aimReadout, "x " + s.lastAim.x.toFixed(3) + "  y " + s.lastAim.y.toFixed(3) + (s.inCover ? "  (cover)" : ""));
    } else {
      setText(el.aimReadout, "x —  y —");
    }

    // FIRE / CAPTURE pad.
    if (el.fire) {
      const label = s.calibrating ? "CAPTURE" : "FIRE";
      if (el.fire.textContent !== label) el.fire.textContent = label;
      const disabled = s.calibrating
        ? !s.motionEnabled
        : !s.canFire;
      el.fire.classList.toggle("disabled", disabled);
      el.fire.classList.toggle("capture", s.calibrating);
      el.fire.classList.toggle("covered", s.inCover && !s.calibrating);
    }
    // Pre-game/calibration secondary controls sit at the top, away from the
    // bottom CAPTURE/FIRE pad. Active play hides them and keeps only COIN
    // where supported (live TC2); TC1 never shows a fake coin button.
    if (el.center) {
      show(el.center, !gameActive);
      el.center.classList.toggle("disabled", gameActive || !s.calibrated || s.calibrating);
    }
    if (el.recalib) {
      show(el.recalib, !gameActive);
      el.recalib.classList.toggle("active", s.calibrating);
    }
    if (el.unpair) show(el.unpair, !gameActive);
    const showCoin = livePlaying && s.game !== "timecris";
    show(el.coin, showCoin);
    if (el.controls) {
      el.controls.classList.toggle("live-controls", gameActive && showCoin);
      show(el.controls, !gameActive || showCoin);
    }
    if (el.coin) {
      el.coin.classList.toggle("disabled", !s.canCoin);
      el.coin.classList.toggle("active", !!s.canCoin && !s.inCover);
    }
  }

  // -- session -----------------------------------------------------------------
  session = createSession({
    token,
    viewport: { width: 390, height: 844 },
    now: nowFn,
    transport,
    onUpdate: () => { /* rAF loop renders; keep updates cheap */ },
    onUnpair: () => { stopSensor(); }
  });

  // -- controls ----------------------------------------------------------------
  function primaryPointer(ev) {
    if (!ev) return true;
    if (ev.isPrimary === false) return false;
    if (typeof ev.button === "number" && ev.button !== 0) return false;
    return true;
  }

  if (el.fire) {
    el.fire.addEventListener("pointerdown", (ev) => {
      if (!primaryPointer(ev)) return;
      if (ev.preventDefault) ev.preventDefault();
      if (isInputGuarded()) return;
      const st = session.getState();
      if (st.calibrating) {
        if (session.capture()) {
          const after = session.getState();
          if (!after.calibrating && after.calibrated) inputGuardUntil = nowFn() + 480;
          el.fire.classList.add("flash");
          setTimeout(() => el.fire.classList.remove("flash"), 120);
        }
      } else if (session.fire()) {
        el.fire.classList.add("flash");
        setTimeout(() => el.fire.classList.remove("flash"), 110);
      }
    });
    el.fire.addEventListener("contextmenu", (e) => { if (e.preventDefault) e.preventDefault(); });
  }
  if (el.center) {
    el.center.addEventListener("pointerdown", (ev) => {
      if (!primaryPointer(ev)) return;
      if (ev.preventDefault) ev.preventDefault();
      if (isInputGuarded()) return;
      if (computeGameActive(session.getState())) return;
      session.center();
    });
  }
  if (el.recalib) {
    el.recalib.addEventListener("pointerdown", (ev) => {
      if (!primaryPointer(ev)) return;
      if (ev.preventDefault) ev.preventDefault();
      if (isInputGuarded()) return;
      if (computeGameActive(session.getState())) return;
      session.recalibrate();
    });
  }
  if (el.coin) {
    el.coin.addEventListener("pointerdown", (ev) => {
      if (!primaryPointer(ev)) return;
      if (ev.preventDefault) ev.preventDefault();
      if (isInputGuarded()) return;
      if (session.coin()) {
        el.coin.classList.add("active");
      }
    });
    el.coin.addEventListener("contextmenu", (e) => { if (e.preventDefault) e.preventDefault(); });
  }
  if (el.unpair) {
    el.unpair.addEventListener("pointerdown", (ev) => {
      if (!primaryPointer(ev)) return;
      if (ev.preventDefault) ev.preventDefault();
      if (isInputGuarded()) return;
      if (computeGameActive(session.getState())) return;
      session.unpair();
      stopSensor();
    });
  }
  if (el.gateBadge) {
    // Native semantic button click: trusted tap/click, never a cancelled
    // pointerdown, so iOS Safari sees user activation for requestPermission().
    el.gateBadge.addEventListener("click", () => {
      if (el.gateBadge && el.gateBadge.disabled) return;
      enableMotion();
    });
  }

  // -- lifecycle / pause safety ------------------------------------------------
  function onVisibility() {
    const h = !!document.hidden;
    session.setHidden(h);
    if (!h) requestWakeLock();
  }
  if (typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", onVisibility);
    document.addEventListener("touchmove", (e) => { if (e.preventDefault) e.preventDefault(); }, { passive: false });
    document.addEventListener("gesturestart", (e) => { if (e.preventDefault) e.preventDefault(); });
  }
  window.addEventListener("blur", () => session.setFocused(false));
  window.addEventListener("focus", () => session.setFocused(true));
  document.addEventListener("pointerdown", () => {
    const st = session.getState();
    if (!st.focused && !st.hidden) session.setFocused(true);
  });
  window.addEventListener("pagehide", () => session.setHidden(true));
  window.addEventListener("pageshow", () => session.setHidden(!!document.hidden));

  // -- rAF loop ----------------------------------------------------------------
  let rafId = null;
  function frame(ts) {
    session.tick(typeof ts === "number" ? ts : nowFn());
    render();
    rafId = requestAnimationFrame(frame);
  }
  if (typeof requestAnimationFrame === "function") {
    rafId = requestAnimationFrame(frame);
  } else {
    setTimeout(function loop() { session.tick(nowFn()); render(); setTimeout(loop, 16); }, 16);
  }

  render();
  return { session, transport, stopSensor, render };
}

// Auto-boot in a real browser only.  Node imports stay DOM-free.
if (typeof window !== "undefined" && typeof document !== "undefined") {
  const start = () => {
    try { bootBrowser(); } catch (e) { /* fail closed: no output on bootstrap error */ }
  };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start);
  } else {
    start();
  }
}
