// collisions.js — helicarrier-vs-helicarrier AND breakup-piece collisions.
//
// Standing rule (Nicholas): helicarriers — whole or fragmented — are
// ALWAYS solid, and must never phase through each other at any juncture.
// Collision solidity holds across every state, not just intact carriers
// in normal flight: intact carriers, carriers in freefall, carriers
// mid-breakup, and every fragment/piece after breakup — falling,
// tumbling, sinking, drifting apart. No piece may pass through another
// carrier or through another piece.
//
// Adapted from Hurricane Fleet ship-ship collisions (index.html L3523
// hullCircles, L3853-4029 collision block): hull circles along the length,
// KE-scaled damage split by inverse mass, positional push-apart, grind
// damage while hulls stay in contact. Re-derived in metres (1 unit = 1 m):
// Hurricane speeds were game units (max ~14 u/s); here carriers run
// 20-30 m/s (STAGES speed), so closing speeds — and the KE scale — differ.
//
// Carrier-vs-carrier detection is a 3-D hull-footprint overlap, not a
// 2-D distance: the full 333 m OBB (2-D SAT) plus a vertical overlap
// check (|dy| < 70 m) — the SAME OBB the solidity snapshot measures,
// so resolver and measurer agree by construction. (The old
// tapered-circle test understated hull length by 5.3 m an end; see
// checkCarrierCollisions.) It covers player-player,
// player-enemy and enemy-enemy pairs, including formation neighbours
// and head-on meetings. The AI separation override (game.js, v1.9.3) is
// prevention, NOT this system: collisions are still detected and resolved
// when carriers do meet.
//
// v1.6.8 friendly fire: same-side pairs are named in the message and
// the log (FRIENDLY FIRE, with the side) and stamped on both carriers
// (lastFriendlyHit / lastFriendlyWith) for the HUD markers. The
// grind gate also accepts a sustained press (continuous overlap ≥
// 1.0 game-s) as an alternative to the 0.5 m depth gate — the
// per-substep push-apart kept a gentle press permanently below the
// depth gate, so steady-heading contact at ≤ ~9 m/s never damaged.
// The sustained condition is grind-only: putting it on the impact
// gate bled a fast pair's approach speed before its deep hit and
// killed the catastrophic breakUp. Damage amounts, closing gate and
// cooldowns unchanged.
//
// Piece detection is different, on purpose: a piece's geometry AABB is
// always full-ship (the v1.3.2 fragmentation fix — clipping is
// rasterisation-only), so a piece's collision shape must come from its
// actual section bounds (its along-hull segment [segLo, segHi]), never
// its geometry AABB — otherwise pieces would collide as full ships.
// Each piece is an oriented box (OBB) in the XZ plane: length = its
// segment's horizontal projection (it shrinks as the piece pitches up),
// beam = the hull beam, centre = the segment centre carried by the
// tumbling group. Narrowphase is 2-D SAT on the two boxes' axes plus a
// vertical interval check, resolved along the axis of least penetration
// (horizontal shove, or a vertical lift when a piece lands on a deck).
// At breakup the pieces' OBBs exactly abut (segments partition the
// hull), so no birth overlap — the blast separation impulse does the
// separating, collisions only stop them re-entering each other.
//
// Damage scale (closing speed v in m/s, equal masses, reduced mass 5):
//   dmgBase = 3 + 0.6 * v^2   (KE form: 0.5 * redMass * v^2 * 0.24)
//   v=4  -> ~13  (gentle bump: one zone scuffed + scorch, no fire)
//   v=8  -> ~41  (firm ram: a zone badly hurt, fire if >= 25)
//   v=16 -> ~157 (a whole zone gone — HALF vs HALF head-on)
//   v=40 -> ~963 (FLANK vs FLANK head-on: catastrophic, see below)
// At closing >= 20 m/s the hit breaks the carrier up outright (a
// 333 m hull at 20+ m/s into solid steel is not survivable); below that,
// magazine/reactor hits can still detonate through the existing
// damage() gates, and a hard hit can start the freefall via the
// structural-failure check there. Both sides take the same base damage
// (equal mass); each side's damage lands in the zone at the contact
// point, so list/trim, lift loss, speed/steering degradation and fires
// all follow from the existing per-zone model in carrier.js. A piece
// has no HP of its own (its parent is already gone), so a piece-vs-
// carrier hit damages only the carrier; a piece-vs-piece hit damages
// nothing — the pieces deflect, grind and separate instead.
//
// Broadphase: a uniform 256 m grid over body AABBs. Worst case is
// 8 carriers + 8 x 6 pieces = 56 bodies; the grid keeps candidate
// pairs near-linear instead of an O(n^2) all-pairs scan every substep.
// Narrowphase runs relaxation to convergence per substep: resolving
// one pair can push a body into a third (sibling pieces tumble as a
// cluster), so the pass re-tests every candidate pair from its pushed
// positions until a full pass finds zero overlaps (cap 6).
import * as THREE from 'three';
import { CARRIER_LEN, PHYSICS } from './carrier.js?v=19151';

export const CARRIER_BEAM = 70;   // hull beam, m (matches the sea-wake beam in game.js)
export const CARRIER_MASS = PHYSICS.MASS; // v1.4.0 mass (audit F16):
// 120,000,000 kg — the old CARRIER_MASS = 10 was a Hurricane
// placeholder. It only set the 50/50 split between equal masses, so it
// was numerically harmless until unequal-mass contacts arrived; now
// piece masses (∝ segLen) share the same scale and impulses use the
// reduced mass m1·m2/(m1+m2).
export const VERT_HALF = 35;      // hull vertical half-extent, m — hulls touch while |dy| < 70
const CIRCLES = [[-0.4, 0.40], [-0.2, 0.55], [0, 0.55], [0.2, 0.55], [0.4, 0.40]]; // Hurricane L3523 taper
const IMPACT_COOLDOWN = 1.5;      // s per pair between impact hits (Hurricane)
const GRIND_INTERVAL = 1.0;       // s per pair between grind ticks
const GENTLE_CLOSING = 1.5;       // m/s — below this, contact is a nudge: separate, no damage (Hurricane v10.3)
const GRAZE_DEPTH = 0.5;          // m — shallower overlap is a brush-past: no damage (Hurricane v10.5)
const CATASTROPHIC_CLOSING = 29;  // m/s — at/above this, a hit breaks the carrier up (v1.9.12: 20 -> 26, Nicholas's reduce-fragmentation direction; v1.9.13: 26 -> 29 with the stronger girder — impact damage at 29 m/s is ~508, over a third of the hull; below that she is wrecked and falls/sinks whole, above it — head-on class, measured closing ~31.8 — the structure fails outright)
const AVOID_WINDOW = 30;      // s of game time a carrier steers clear after a collision (NEW-1 fix)
const PIECE_HALF_BEAM = 42;   // bare-hull half-beam (STL stations peak
  // at 42 m mid-body) — the FALLBACK for pieces without segment bounds,
  // and the whole-carrier body below. It is NOT the rendered section
  // width: a hull section incl. rotor-pod fairings is up to 94.3 m
  // half-width (measured on the live template, frag5-measure
  // 2026-12-04). pieceBodies() uses the measured profile
  // (HULL_PROFILE) instead; using 42 there let adjacent sections
  // interpenetrate by up to ~55 m in rendered geometry while the
  // collision snapshot reported clear (v1.7.7 item 5, fragment-audit
  // Gap 1). Bow/stern pieces are narrower in reality; the banded
  // profile is the safe side per station, not a single max.
const PIECE_HALF_H_LEVEL = 20; // vertical half-extent of a level piece (keel -29..deck +5 about the centre, island aside)
const GRID_CELL = 256;        // broadphase cell, m — a carrier spans ~2 cells, a piece ~1

// v1.7.2 (sinking solidity): scratch box for the snapshot's stack check
// (pieceBoxCorners fills it; see soliditySnapshot).
const _snapBox = { minY: 0, maxY: 0, minX: 0, minZ: 0, cx: 0, cy: 0, cz: 0 };

const wrapAngle = a => ((a + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;

// Five circles along the hull, tapered at bow/stern (Hurricane L3523).
function hullCircles(c) {
  const fx = Math.sin(c.heading), fz = -Math.cos(c.heading);
  return CIRCLES.map(([al, rf]) => ({
    x: c.x + fx * CARRIER_LEN * al,
    z: c.z + fz * CARRIER_LEN * al,
    r: Math.max(CARRIER_BEAM * rf, 2),
  }));
}

// Effective velocity for collision purposes. A flying carrier moves with
// its vx/vz (set by the steering layer) and climbs/descends with vy. A
// falling carrier drifts horizontally with the velocity it had when lift
// failed (carrier.js fall branch integrates fallVx/fallVz) and falls
// with vy; a sinking wreck does not move at all.
function effVel(c) {
  if (c.state === 'alive') return { x: c.vx, z: c.vz, y: c.vy };
  if (c.state === 'falling') return { x: c.fallVx || 0, z: c.fallVz || 0, y: c.vy };
  return { x: 0, z: 0, y: 0 };
}

function isSolid(c) {
  // v1.7.2 (sinking solidity): 'rested' wrecks are solid too — a wreck
  // on the seabed is still a 120,000,000 kg steel body, and a sinking
  // ship must rest ON it, never pass through it. 'sinking' stays solid
  // at any sinkT (the old sinkT < 1 cutoff is dropped — a ship deep in
  // her sink is still a solid body; the sinkT >= 1 window was nearly
  // unreachable anyway, since the sink curve reaches the floor at f=1).
  // 'gone' carriers have no hull (their pieces are separate bodies).
  return c.state === 'alive' || c.state === 'falling' || c.state === 'capsizing' || c.state === 'sinking' || c.state === 'rested';
}

function logCollision(G, entry) {
  G.collLog.push(entry);
  if (G.collLog.length > 100) G.collLog.shift();
}

// Post-impact avoidance (NEW-1 fix): each live carrier steers clear of
// the other for AVOID_WINDOW game-s after a collision. Set on every
// impact and grind tick, so the window only expires once the pair is
// actually clear. Read by aiDrive in game.js (v1.9.3: the AI controller
// for every non-selected ship, both sides) — the player's selected ship
// is never steered by it. Without this, the struck ship's station-seeking
// slides it back along the other ship and re-contacts 2–3+ times at
// ~3–4 m/s, grinding the same zone down.
function markAvoidance(a, b, t) {
  if (a.alive) { a.avoidUntil = t + AVOID_WINDOW; a.avoidOther = b; }
  if (b.alive) { b.avoidUntil = t + AVOID_WINDOW; b.avoidOther = a; }
}

// ---------------------------------------------------------------------------
// Solid bodies: every carrier (alive/falling/sinking) and every breakup
// piece (falling/tumbling/sinking) is one body. A body is an oriented box
// in XZ (centre, forward/right unit vectors, half-length, half-beam) plus
// a vertical interval (y, half-height) plus a velocity and a mass.
// Carriers keep their circle set too, for the unchanged carrier-carrier
// path below.
// ---------------------------------------------------------------------------
function carrierBody(c) {
  const fx = Math.sin(c.heading), fz = -Math.cos(c.heading);
  return {
    kind: 'carrier', ref: c, id: 'c' + c.id, name: c.name,
    x: c.x, z: c.z, y: c.y, fx, fz, rx: Math.cos(c.heading), rz: Math.sin(c.heading),
    // v1.4.0 solidity fix: the carrier OBB uses the true hull envelope
    // (PIECE_HALF_BEAM = 42) — CARRIER_BEAM/2 = 35 understates the STL
    // hull stations, which peak at 42 m half-beam mid-body, by 7 m a
    // side, the same reason pieces use 42. The snapshot measures this
    // body, so the envelope is what the ALWAYS-solid rule is judged on.
    halfLen: CARRIER_LEN / 2, halfBeam: PIECE_HALF_BEAM, halfH: VERT_HALF,
    // v1.7.2 (sinking solidity): a rested wreck is IMMOVABLE (invMass
    // 0) — a sinking ship landing on it must take the whole push, never
    // shove the wreck through the seabed. Live/sinking/falling carriers
    // keep the real inverse mass.
    vel: effVel(c), invMass: c.state === 'rested' ? 0 : 1 / CARRIER_MASS, alive: c.alive, state: c.state,
    mass: CARRIER_MASS, // real mass, for rested-rested separation weights
    circles: hullCircles(c),
  };
}

// A piece's segment centre in world space: the piece group is a clone of
// the carrier group at the breakup pose, so local (0, 0, -segCentre) is
// the segment centre and local -Z is the segment's forward direction.
// updateWorldMatrix refreshes the matrix from position/rotation, so this
// is exact even when the renderer is no-op'd (probes) and matrixWorld is
// otherwise stale.
const _v1 = new THREE.Vector3(), _v2 = new THREE.Vector3();
// One OBB for one box of a piece, from the box's local centre and
// half-extents. The vertical half-extent is the geometrically correct
// rotated-box formula (v1.6.0 S3): halfH = |sin pitch|·hz +
// |cos pitch|·(|sin roll|·hx + |cos roll|·hy). The old code overwrote
// this with a fixed halfHOverride for assemblies — a pitched island
// under-covered by ~8 m — and centred hull boxes at local y=0 while
// the true box centre is y=-12 (keel -30..deck +6, half 18) or y=-5
// for an island segment (-30..+20, half 25).
function _pieceBoxBody(p, boxCx, boxCy, boxCz, hx, hy, hz, sub) {
  const g = p.group;
  g.updateWorldMatrix(true, false);
  _v1.set(boxCx, boxCy, boxCz).applyMatrix4(g.matrixWorld);
  const cx = _v1.x, cy = _v1.y, cz = _v1.z;
  _v2.set(boxCx, boxCy, boxCz - 10).applyMatrix4(g.matrixWorld);
  let fx = _v2.x - cx, fz = _v2.z - cz;
  const fl = Math.hypot(fx, fz);
  if (fl < 0.01) { // near-vertical piece: no horizontal forward — use heading
    fx = Math.sin(p.heading); fz = -Math.cos(p.heading);
  } else { fx /= fl; fz /= fl; }
  // Horizontal footprint of the tumbling box: the 2-D SAT works on the
  // box's projection onto the XZ plane, and the old formula
  // (halfLen = hz·|cos pitch|, halfBeam = hx) under-covered it whenever
  // the piece was ROLLED: a box rolled by ρ presents an across extent
  // of |cos ρ|·hx + |sin ρ|·hy, and the along extent mixes pitch and
  // roll the same way. At release the longitudinal halves are already
  // ~0.6 rad apart, so the footprint under-covered by up to ~10 m and
  // the resolver read "separated by 0.16 m" while rendered vertices
  // crossed by 5–7 m (v1.7.7 item 5, Gap 3). The exact footprint is
  // the projection of the box's 8 corners — cheap, and it uses only
  // the group's matrixWorld (no pitch/roll properties to go stale).
  // For a level piece it reduces to the old values exactly.
  const rx = -fz, rz = fx;
  let halfLen = 0, halfBeam = 0, halfH = 0;
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) {
    _v2.set(boxCx + sx * hx, boxCy + sy * hy, boxCz + sz * hz).applyMatrix4(g.matrixWorld);
    const dx = _v2.x - cx, dy = _v2.y - cy, dz = _v2.z - cz;
    halfLen = Math.max(halfLen, Math.abs(dx * fx + dz * fz));
    halfBeam = Math.max(halfBeam, Math.abs(dx * rx + dz * rz));
    halfH = Math.max(halfH, Math.abs(dy));
  }
  halfLen = Math.max(6, halfLen);
  // Sinking pieces sink at a fixed rate from sinkT (carrier.js derives y
  // from sinkT, it does not integrate a vy) — recover it analytically.
  // v1.4.0: sinkDur is size-scaled (audit F11), so the analytic vy uses
  // it when present instead of the old fixed 30 s.
  const vy = p.state === 'sinking'
    ? -2 * Math.min(1, p.sinkT || 0) * 55 / (p.sinkDur || 30)
    : p.vy;
  // v1.5.0: piece mass from massFrac when set (assemblies and halves),
  // else ∝ segLen as before. Sub-boxes of one piece share its mass.
  // v1.7.2 (sinking solidity): a rested piece is IMMOVABLE (invMass 0).
  const mass = p.massFrac !== null && p.massFrac !== undefined
    ? Math.max(1.5, CARRIER_MASS * p.massFrac)
    : Math.max(1.5, Math.min(CARRIER_MASS, CARRIER_MASS * (p.segLen || 60) / CARRIER_LEN));
  return {
    kind: 'piece', ref: p, id: 'p' + p.id + (sub ? '.' + sub : ''), name: (p.carrierName || 'carrier') + ' piece',
    x: cx, z: cz, y: cy, fx, fz, rx: -fz, rz: fx,
    halfLen, halfBeam, halfH,
    vel: { x: p.vx || 0, z: p.vz || 0, y: vy || 0 },
    invMass: p.state === 'rested' ? 0 : 1 / mass, alive: false, state: p.state,
    segLen: p.segLen || 60, mass,
  };
}
// Every OBB of a piece. Hull pieces and assemblies are one box; a
// diagonal-cut hull piece is a main full-width box (length reduced by
// the diagonal leg at each diagonal end) plus one half-width box per
// diagonal end, on the long side only (v1.6.0 S2 — the old single box
// over-covered a diagonal wedge by ~32%, blocking passages the wedge
// should fit through). Cut plane z = zc + x·tanθ in piece-local
// coordinates: for a lo cut the long side is +x when tanθ > 0, for a
// hi cut it is −x. Local z = −d, so the segment [lo, hi] spans
// z ∈ [−hi, −lo].
// v1.7.7 item 5 (fragment-audit Gap 1): the boxes follow the MEASURED
// rendered width profile, banded along the piece's span, instead of a
// fixed 42 m half-beam. Measured on the live template (frag5-measure,
// 2026-12-04): rendered half-width incl. rotor-pod fairings is 94.3 m
// at the pod stations, 48 m amidships, ~25 m at bow/stern. The old
// fixed 42 m left the pod fairings (|x| in (42, 94.3]) uncovered by
// up to 52.5 m a side, and the diagonal leg (computed from 42) short
// by up to 52·tanθ ≈ 36 m at the outer edges — so two adjacent
// sections tilted 10–40° at release crossed by up to ~55 m in rendered
// geometry (vertices at the neighbour's segment centre) while the
// collision snapshot reported minGap +1.3…+6.6, zero violations.
// Banding keeps the birth abutment exact: adjacent sections evaluate
// the SAME profile at the SAME stations, so their boxes touch but do
// not overlap at a shared cut; the diagonal leg is computed from the
// profile width AT the cut, which is identical on both sides of a
// shared cut by construction. The only remaining under-cover is the
// short-corner triangle of a diagonal wedge (≤ leg/2 at the extreme
// corner) — a measured residual, not a hidden one. Deck slices get
// the same banded boxes (their old hb=34 left a 189 m slab shaped
// like a 68 m one — Gap 2); other assemblies keep their single box
// from their overrides (their rendered extents already match).
const HULL_PROFILE = [ // [dLo, dHi, halfWidth] in carrier d-units (d = -z)
  [-166.5, -106, 25],  // stern taper (measured ~5–20 m at |z| = 150)
  [-106, -54, 95],     // aft pod fairings (measured 94.3)
  [-54, 25, 48],       // amidships hull (measured 48 at d = 0)
  [25, 100, 95],       // forward pod fairings (measured 83 at d = 35, 94.3 at d = 70–100)
  [100, 106, 48],      // taper past the forward fairing
  [106, 166.5, 25],    // bow taper
];
// v1.7.7 item 5: the profile is measured from the rendered hull, but
// the measurement is station-sampled — the rendered hull overshoots it
// by ~0.6 m at the amidships band (a vertex at x=48.6 where the profile
// says 48). A 2 m margin on the half-width covers that overshoot: the
// two sides of a shared cut use the same widened width, so their boxes
// still abut exactly at birth (the cut is in d for transverse/diagonal
// bands; for longitudinal halves the x=0 edge is fixed and only the
// outer edge moves).
const PROFILE_MARGIN = 2;
function hullHalfWidth(d) {
  for (const [lo, hi, w] of HULL_PROFILE) if (d >= lo && d <= hi) return w + PROFILE_MARGIN;
  return 25 + PROFILE_MARGIN;
}
// Bands of [dLo, dHi] ∩ [lo, hi], each with its profile half-width.
function profileBands(lo, hi) {
  const out = [];
  for (const [blo, bhi, w] of HULL_PROFILE) {
    const a = Math.max(lo, blo), b = Math.min(hi, bhi);
    if (b - a > 0.5) out.push([a, b, w + PROFILE_MARGIN]);
  }
  return out;
}
// v1.7.7 item 5: exported for probes — the box-coverage check tests
// rendered vertices against exactly these boxes (frag5-boxcheck).
export function pieceBodies(p) {
  // Assemblies other than deck slices: one box from their overrides
  // (pod duct r=19, island ~24×36 m, strip 12×2×50 — rendered extents
  // already match; the audit found no gap there).
  if (p.assembly && p.assembly !== 'deck') {
    const hb = p.halfBeamOverride || PIECE_HALF_BEAM;
    const hy = p.halfHOverride || 3;
    const hz = (p.segLen || 60) / 2;
    return [_pieceBoxBody(p, 0, 0, 0, hb, hy, hz, 0)];
  }
  // Hull sections and deck slices: banded boxes from the profile.
  // Span in d-units and the local-z mapping:
  //   hull section: local z = -d, span [p.segLo, p.segHi]
  //   deck slice:   local z' = C - d with C = (srcRegion.lo +
  //     srcRegion.hi)/2 (the slice is recentred on its centre; its
  //     segLo/segHi are piece-local, so the d-span comes from srcRegion)
  let lo, hi, deckC = null;
  if (p.assembly === 'deck' && p.srcRegion && p.srcRegion.type === 'seg') {
    lo = p.srcRegion.lo; hi = p.srcRegion.hi;
    deckC = (lo + hi) / 2;
  } else if (p.segLo !== undefined && p.segHi !== undefined) {
    lo = p.segLo; hi = p.segHi;
  } else {
    // No segment bounds (should not happen for hull pieces): the old
    // single box, so nothing silently loses its shape.
    const hb = p.halfBeamOverride || PIECE_HALF_BEAM;
    const hy = p.halfHOverride || 18;
    const hz = (p.segLen || 60) / 2;
    const cx = (p.centreLocal && p.centreLocal.x) || 0;
    const cz = -(p.segCentre || 0) + ((p.centreLocal && p.centreLocal.z) || 0);
    return [_pieceBoxBody(p, cx, p.assembly ? 0 : -12, cz, hb, hy, hz, 0)];
  }
  const diag = p.diagAngle || 0;
  const tanA = Math.abs(Math.tan(diag));
  // Diagonal leg from the profile width AT the cut — identical on both
  // sides of a shared cut, so the end boxes tile it exactly at birth.
  const legLo = p.diagLo ? hullHalfWidth(lo) * tanA : 0;
  const legHi = p.diagHi ? hullHalfWidth(hi) * tanA : 0;
  const half = (p.segKind === 'longPort' || p.segKind === 'longStbd')
    ? (p.segKind === 'longPort' ? -1 : 1) : 0; // longitudinal: one side only
  const out = [];
  let sub = 0;
  const addBand = (d0, d1, w) => {
    // Vertical: island bands (overlapping the island d-range) reach
    // the island top (+20); other hull bands keel -30..deck +6; a deck
    // slice is recentred on its own centre with halfHOverride.
    let cy, hy;
    // Deck slice: the slice is a clipped clone of the carrier group —
    // real deck + real hull sides — recentred on the section centroid
    // (fieldShift.y = −yC), so its rendered height is the section's
    // real 36 m (keel −30 to deck +6, carrier-local), NOT the 20 m
    // halfHOverride = 10 (v1.6.5's "light slab" value). With hy = 10
    // two stacked strips' boxes cleared while their hull sides crossed
    // by ~21 m, and the crossing froze at rest (rested pieces are
    // immovable) — Gap 2. The box now matches the rendered height:
    // centre −12 + fieldShift.y, half-height 18.
    if (p.assembly === 'deck') { cy = -12 + (p.fieldShift ? p.fieldShift.y : 0); hy = 18; }
    else if (d0 <= -47 && d1 >= -98) { cy = -5; hy = 25; }
    else { cy = -12; hy = 18; }
    const cz = deckC !== null ? deckC - (d0 + d1) / 2 : -(d0 + d1) / 2;
    const hz = (d1 - d0) / 2;
    if (half === 0) out.push(_pieceBoxBody(p, 0, cy, cz, w, hy, hz, sub++));
    else out.push(_pieceBoxBody(p, half * w / 2, cy, cz, w / 2, hy, hz, sub++));
  };
  // Main box, banded, over the full-width d-range.
  const mLo = lo + legLo, mHi = hi - legHi;
  if (mHi - mLo > 4) for (const [b0, b1, w] of profileBands(mLo, mHi)) addBand(b0, b1, w);
  const s = Math.sign(Math.tan(diag)) || 1;
  // Diagonal ends: a STAIRCASE, not one long-side rectangle (v1.7.7
  // item 5, Gap 1 — the strip). The old single rectangle covered the
  // wedge's long side but left the short-corner triangle (up to
  // leg = w·tanθ ≈ 76 m at θ = 38°) covered by NO box — worse, it
  // covered the NEIGHBOUR's strip, so the resolver was blind to the
  // strip crossing (OBB 48 m after the banded-box fix, vertex counts
  // in the hundreds at terminal, all near the cuts). No axis-aligned
  // box can cover the strip without overlapping the neighbour's
  // rectangle at birth (the strip's bounding box IS that rectangle),
  // so the end is covered by steps that follow the cut plane: at step
  // k (midpoint d_m) the wedge spans x ∈ [xLo(d_m), xHi(d_m)] with
  // xLo = clamp((lo − d_m)/tanT, −w, w) and xHi = clamp((hi −
  // d_m)/tanT, −w, w), tanT SIGNED. The two pieces at a shared cut use the SAME
  // step boundaries and the SAME midpoint evaluation, so their step
  // boxes abut exactly along the plane at birth (no false overlap).
  // Within a step the true plane moves by ±(h/2)·sinθ perpendicular
  // — ≤ ~5 m for h = 15 m — so the blind band shrinks from leg (≈76 m)
  // to ~5 m, and the resolver sees the crossing once it passes the band.
  const endSteps = (cut, leg) => {
    if (!leg) return;
    const w = hullHalfWidth(cut);
    const n = Math.max(2, Math.ceil((2 * leg) / 15));
    const d0 = cut - leg, d1 = cut + leg;
    // The wedge is d in [lo - x*tanT, hi - x*tanT] (see diagonalPlane:
    // lo plane d = lo - x*tanT, hi plane d = hi - x*tanT, tanT signed),
    // so at a step's midpoint d_m its x-range is [(lo - d_m)/tanT,
    // (hi - d_m)/tanT], clamped to +-w. Using the SIGNED tanT (not
    // |tanT|) keeps the two pieces at a shared cut on the same plane.
    const tanT = Math.tan(diag);
    for (let k = 0; k < n; k++) {
      const a = d0 + (d1 - d0) * k / n, b = d0 + (d1 - d0) * (k + 1) / n;
      const dm = (a + b) / 2;
      const xA = (lo - dm) / (tanT || 1e-9), xB = (hi - dm) / (tanT || 1e-9);
      const xLo = Math.max(-w, Math.min(w, Math.min(xA, xB)));
      const xHi = Math.max(-w, Math.min(w, Math.max(xA, xB)));
      const hx = (xHi - xLo) / 2;
      if (hx < 0.5) continue;
      const cx = (xLo + xHi) / 2;
      const cz = deckC !== null ? deckC - (a + b) / 2 : -(a + b) / 2;
      const hz = (b - a) / 2;
      const { cy, hy } = (a <= -47 && b >= -98) ? { cy: -5, hy: 25 } : { cy: -12, hy: 18 };
      out.push(_pieceBoxBody(p, cx, cy, cz, hx, hy, hz, sub++));
    }
  };
  if (p.diagLo) endSteps(lo, legLo);
  if (p.diagHi) endSteps(hi, legHi);
  // v1.7.7 fix (triangle test, defect 1): ROTOR GUARD boxes. The
  // rotor-disc volume (fan + blur + duct cap, radius r about the pod
  // station) is real rendered geometry that sticks out past the hull
  // profile at the pod stations — and past a diagonal cut plane by up
  // to ~15 m where the cut passes near a pod. The banded hull boxes
  // end at the profile (and the end staircase under-covers the cut by
  // a ~5 m blind band), so the resolver never saw the disc: two
  // sections that drifted together after a collision breakup came to
  // rest with one section's pod-3 rotor assembly embedded in the
  // other's hull (2,714 exact triangle crossings, 4.26 m deep). Each
  // pod whose disc intersects this section's span gets one
  // axis-aligned guard box over the full disc cylinder (centre
  // (pod.x, pod.y, pod.z), half-extents r+2, 4, r+2) — the disc is a
  // horizontal circle, so the square box covers it exactly. The box
  // sits INSIDE the hull bands in y (fan plane -2.5 ± 4, bands
  // -30..+6) and only extends the shape past the segment ends in d,
  // i.e. at a cut. A guard box that straddles a shared cut overlaps
  // the neighbour's boxes at birth by up to ~17 m — the newborn
  // deconfliction (resolvePiecePair, first 0.5 game-s, uncapped)
  // removes it before the first render, inside the ~24 m envelope
  // debris is already born overlapping by; the pieces open with a
  // blast-sized gap at that cut instead of a silently embedded disc.
  // Deck slices hide their fans (they leave as their own pieces), so
  // they need no guard; assemblies already box their own duct.
  if (p.assembly !== 'deck') {
    const pods = (p.parentCarrier && p.parentCarrier.template && p.parentCarrier.template.podLocals) || null;
    if (pods) {
      for (const pd of pods) {
        const r = pd.r || 19;
        // Disc d-range vs this section's d-span (d = -z).
        const dPod = -pd.z;
        if (dPod + r < lo || dPod - r > hi) continue;
        // Longitudinal halves keep only their own side's pods.
        if (half === -1 && pd.x >= 0) continue;
        if (half === 1 && pd.x < 0) continue;
        out.push(_pieceBoxBody(p, pd.x, pd.y, pd.z, r + 2, 4, r + 2, sub++));
      }
    }
  }
  if (out.length) return out;
  // Degenerate (legs consumed the whole segment): one box at the
  // profile max over the span, so the piece keeps a shape.
  let wMax = 25;
  for (const [, , w] of profileBands(lo, hi)) wMax = Math.max(wMax, w);
  const cz = deckC !== null ? deckC - (lo + hi) / 2 : -(lo + hi) / 2;
  return [_pieceBoxBody(p, half ? half * wMax / 2 : 0, -12, cz, half ? wMax / 2 : wMax, 18, (hi - lo) / 2, 0)];
}

// Every solid body in the round: carriers (alive/falling/sinking/
// rested) plus the live pieces of every carrier, including carriers
// already 'gone' whose pieces are still falling/sinking. A diagonal
// piece contributes several boxes (pieceBodies); floating pieces ARE
// solid (v1.7.7 §10 — Nicholas 2026-12-05: "All pieces should be
// solid", reversing the v1.6.0 B2 decision that floating pieces were
// debris to sail through, not obstacles). A floating piece still
// settles: its y is a draft chase (canMoveY already excludes it, so
// vertical contacts fall back to a horizontal shove — the correct
// axis for two pieces at the same waterline), its x/z integrate vx/vz
// with drag so resolver pushes persist, and its floodF keeps growing
// toward the sinking handover. Rested pieces ARE solid (v1.7.2, sinking
// solidity) — a wreck on the seabed is still steel, and a sinking
// piece must rest on it, never pass through it.
export function solidBodies(G) {
  const out = [];
  for (const c of G.allCarriers) {
    if (isSolid(c)) out.push(carrierBody(c));
    for (const p of c.pieces) {
      // v1.6.0 duplicates fix (B): a HELD piece is still part of its
      // parent carrier — the parent body already covers it. Counting it
      // as a second body would double-push anything it touches.
      if (p.held) continue;
      // v1.6.3: a plunging piece is a solid body too — it is still
      // falling, just in water, with a real integrated vy.
      if (p.state === 'falling' || p.state === 'sinking' || p.state === 'plunging' || p.state === 'rested' || p.state === 'floating') out.push(...pieceBodies(p));
    }
  }
  return out;
}

// v1.8.2 (contact): footprint-checked top surface of a body at world
// (x, y, z) — -Infinity when the point is outside the body's XZ
// footprint, so a rest/support computation never reads an extrapolated
// plane past the body's edge. topAt/deckTopAt evaluate the top-face
// plane WITHOUT clamping (see topFaceHeightAt), so the bare call
// returns a phantom height for a point the body does not cover — the
// v1.8.2 stack3 probe measured stacked pieces resting 11-124 m above
// the true surface below on exactly such stamps (the centre sampled,
// the plane extrapolated, the piece rested on air).
// The footprint check is the TRUE world-to-local inverse
// (lx = e0*dx + e1*dy + e2*dz, lz = e8*dx + e9*dy + e10*dz — the
// rotation transpose, verified against three.js worldToLocal): a
// hand-rolled (e0, e8) XZ-only transform is wrong for any rotated
// body (it drops the y terms and mixes rows with columns), and the
// sample's y is therefore a required argument.
function supportTopAt(ref, x, y, z) {
  let hx, hz, cx = 0, cz = 0;
  if (typeof ref.topAt === 'function') {
    const b = ref.boxParams(); cx = b.cx; cz = b.cz; hx = b.hx; hz = b.hz;
  } else { hx = 42; hz = 166; }
  const e = ref.group.matrixWorld.elements;
  const dx = x - e[12], dy = y - e[13], dz = z - e[14];
  const lx = e[0] * dx + e[1] * dy + e[2] * dz;
  const lz = e[8] * dx + e[9] * dy + e[10] * dz;
  if (Math.abs(lx - cx) > hx + 1 || Math.abs(lz - cz) > hz + 1) return -Infinity;
  const top = (typeof ref.topAt === 'function') ? ref.topAt(x, z) : ref.deckTopAt(x, z);
  return Number.isFinite(top) ? top : -Infinity;
}

// v1.8.2 (contact): the bottom sample points of a body — the visual
// lowest point plus a 3x3 grid over the bottom face — each with its
// world (x, y, z) and its offset below the origin. The support pass
// evaluates the support top under EACH point (not just the centre):
// the rest altitude is the max over points of (support top − offset),
// so the body descends until its lowest point actually touches and
// no point buries. Hull pieces/carriers sample the visual hull
// bottom (visualBottomPointAt — the exact world point, not a
// reconstruction from the Y offset, which is wrong for a tilted body);
// assemblies sample their box (which IS their visual extent). Points
// with no visual bottom there (hull taper, outside the field) are
// skipped.
function bottomSamples(ref) {
  const pts = [];
  const g = ref.group;
  g.updateWorldMatrix(true, false);
  const m = g.matrixWorld.elements;
  const xform = (lx, ly, lz) => ({
    x: m[0] * lx + m[4] * ly + m[8] * lz + m[12],
    y: m[1] * lx + m[5] * ly + m[9] * lz + m[13],
    z: m[2] * lx + m[6] * ly + m[10] * lz + m[14],
  });
  const oy = (typeof ref.y === 'number') ? ref.y : g.position.y;
  const isPiece = typeof ref.topAt === 'function';
  // Visual lowest point (exact): the field min + its world (x, z),
  // cached by _visualLowOff. Carriers track it too since v1.8.2.
  let lo = null;
  try { lo = (typeof ref._visualLowOff === 'function') ? ref._visualLowOff() : null; } catch (e) {}
  if (lo === null || lo === undefined) {
    try { lo = ref.boxMinOff(); } catch (e) { lo = null; }
  }
  const c = ref._visCache;
  if (lo !== null && lo !== undefined && c && c.lowX !== undefined && c.lowZ !== undefined) {
    pts.push({ x: c.lowX, y: oy + lo, z: c.lowZ, off: lo });
  }
  if (isPiece && ref.assembly && ref.assembly !== 'deck') {
    // Assembly: the box bottom face (local y = cy − hy).
    const b = ref.boxParams();
    const yLo = b.cy - b.hy;
    for (const lx of [b.cx - b.hx, b.cx, b.cx + b.hx]) {
      for (const lz of [b.cz - b.hz, b.cz, b.cz + b.hz]) {
        const w = xform(lx, yLo, lz);
        pts.push({ x: w.x, y: w.y, z: w.z, off: w.y - oy });
      }
    }
  } else if (typeof ref.visualBottomPointAt === 'function') {
    // Hull piece / carrier: the visual bottom over a 3x3 grid in
    // carrier-local coords (the piece's window centre ± half-beam,
    // the segment ends; the carrier's ±42 / ±166).
    let cxL = 0, czL = 0, hxL = 42, hzL = 166;
    if (isPiece) {
      if (typeof ref._fieldWindow === 'function') {
        const w = ref._fieldWindow();
        cxL = (w.xLo + w.xHi) / 2; czL = (w.zLo + w.zHi) / 2;
        hxL = Math.min(42, (w.xHi - w.xLo) / 2); hzL = (w.zHi - w.zLo) / 2;
      } else if (ref.segLo !== undefined && ref.segHi !== undefined) {
        czL = -(ref.segLo + ref.segHi) / 2; hzL = (ref.segHi - ref.segLo) / 2;
      }
      if (ref.centreLocal && typeof ref.centreLocal.x === 'number') cxL = ref.centreLocal.x;
    }
    for (const lx of [cxL - hxL, cxL, cxL + hxL]) {
      for (const lz of [czL - hzL, czL, czL + hzL]) {
        const p = ref.visualBottomPointAt(lx, lz);
        if (!p) continue;
        pts.push({ x: p.x, y: p.y, z: p.z, off: p.off });
      }
    }
  } else if (typeof ref.visualBottomOffAt === 'function') {
    // Fallback (no visualBottomPointAt): the Y offset plus the
    // (x, z) of the point at local y = 0 — approximate for a tilted
    // body (the local-Y axis has world-X/Z components), used only
    // when the exact point is unavailable.
    let cxL = 0, czL = 0, hxL = 42, hzL = 166;
    if (isPiece) {
      if (typeof ref._fieldWindow === 'function') {
        const w = ref._fieldWindow();
        cxL = (w.xLo + w.xHi) / 2; czL = (w.zLo + w.zHi) / 2;
        hxL = Math.min(42, (w.xHi - w.xLo) / 2); hzL = (w.zHi - w.zLo) / 2;
      } else if (ref.segLo !== undefined && ref.segHi !== undefined) {
        czL = -(ref.segLo + ref.segHi) / 2; hzL = (ref.segHi - ref.segLo) / 2;
      }
      if (ref.centreLocal && typeof ref.centreLocal.x === 'number') cxL = ref.centreLocal.x;
    }
    for (const lx of [cxL - hxL, cxL, cxL + hxL]) {
      for (const lz of [czL - hzL, czL, czL + hzL]) {
        const off = ref.visualBottomOffAt(lx, lz);
        if (off === null || off === undefined) continue;
        const w = xform(lx, 0, lz);
        pts.push({ x: w.x, y: oy + off, z: w.z, off });
      }
    }
  }
  return pts;
}

// v1.8.2 (contact): visual offsets of a body for the pair resolver.
// visLowOff — the visual lowest point's offset below the origin
// (heightfield; the box corner sits ~13 m below the real hull).
// visTopOff — the visual top offset above the origin (the box maxY
// for a piece, which includes the island; the island top for a
// carrier). centreBottomOff — the visual bottom offset at the body's
// centre (carrier-local), for the side-swipe Y-overlap test.
function visLowOff(ref) {
  try {
    const lo = (typeof ref._visualLowOff === 'function') ? ref._visualLowOff() : null;
    if (lo !== null && lo !== undefined) return lo;
  } catch (e) {}
  try { return ref.boxMinOff(); } catch (e) { return null; }
}
function visTopOff(ref) {
  try {
    if (typeof ref.topAt === 'function') {
      const b = ref.pieceBoxCorners({});
      return b.maxY - ref.y;
    }
    return 34; // carrier island top
  } catch (e) { return null; }
}
function centreBottomOff(ref) {
  try {
    if (typeof ref.visualBottomOffAt === 'function') {
      let lx = 0, lz = 0;
      if (typeof ref.topAt === 'function' && typeof ref._fieldWindow === 'function') {
        const w = ref._fieldWindow();
        lx = (w.xLo + w.xHi) / 2; lz = (w.zLo + w.zHi) / 2;
        if (ref.centreLocal && typeof ref.centreLocal.x === 'number') lx = ref.centreLocal.x;
      }
      const off = ref.visualBottomOffAt(lx, lz);
      if (off !== null && off !== undefined) return off;
    }
  } catch (e) {}
  return visLowOff(ref);
}
// (checkCarrierCollisions runs after the carrier updates), so a body
// that slides off a wreck loses its support the next frame and resumes
// sinking to the floor, and a stack sinking together follows its
// support down. A body with no support below keeps _supportTop =
// -Infinity and rests on the seabed as before. Supports are 'rested'
// or 'sinking' bodies only — a live carrier flying above is not a
// floor, and a falling carrier is moving too fast to rest on. Damage
// is untouched: this pass only reads positions and writes _supportTop.
function computeSupports(G, bodies) {
  // Reset first: a body that lost its support must not keep a stale one.
  for (const c of G.allCarriers) {
    if (c.state === 'sinking' || c.state === 'rested') { c._supportTop = -Infinity; c._supportName = null; c._supportRef = null; }
    for (const p of c.pieces) {
      if (p.state === 'sinking' || p.state === 'rested') { p._supportTop = -Infinity; p._supportName = null; p._supportRef = null; }
    }
  }
  const supported = bodies.filter(b => b.state === 'sinking' || b.state === 'rested');
  if (!supported.length) return;
  for (const S of supported) {
    const cands = [];
    for (const B of bodies) {
      if (B === S || B.ref === S.ref) continue;
      if (B.state !== 'rested' && B.state !== 'sinking') continue;
      // v1.9.14.1 (Nicholas: floating detached parts): a piece CAN
      // rest on its own parent carrier/core deck. The old blanket
      // exclusion (born inside the hull) never expired, so a torn-off
      // turret/island hovered over, then sank THROUGH its own core's
      // deck to the seabed instead of stacking on it. Support is
      // only stamped for sinking/rested bodies below-centre-checked
      // against the deck top, so a newborn falling piece is not
      // latched inside the hull. Pair-resolver exclusion stays.
      // Cheap pre-filter: footprints cannot overlap past ~400 m, and
      // the support must be below the supported body's centre.
      if (Math.abs(B.x - S.x) > 400 || Math.abs(B.z - S.z) > 400) continue;
      if (B.y >= S.y) continue;
      const sat = satOverlap(S, B);
      if (sat.separated) continue;
      // v1.8.2 (contact): the support top is footprint-checked at the
      // supported body's CENTRE (supportTopAt) — the old bare topAt
      // extrapolated the plane past the support's edge, stamping a
      // phantom top for a centre the support does not cover. The
      // centre top only ranks the candidates; the rest altitude comes
      // from the multi-point refinement below.
      const topC = supportTopAt(B.ref, S.x, S.y, S.z);
      if (!Number.isFinite(topC) || topC >= S.y) continue;
      cands.push({ B, topC });
    }
    if (!cands.length) continue;
    cands.sort((a, b) => b.topC - a.topC);
    // v1.8.2 (contact): the rest altitude is the max over the
    // supported body's bottom sample points (lowest point + 3x3
    // bottom grid) of (support top under the point − the point's
    // offset below the origin), over the top-2 candidate supports.
    // The old code stamped the centre's top and paired it with the
    // lowest point's offset (restY = topCentre − lo): when the
    // support was tilted, or under the centre but not under the
    // lowest point, the piece rested with its lowest point metres
    // above the true surface below (stack3: 11-124 m), or buried
    // where the support rose under another point. The stamp below is
    // back-computed so the existing converters (_visualSupportRestY,
    // _supportRestY: restY = _supportTop − lo) return exactly this
    // rest altitude.
    const pts = bottomSamples(S.ref);
    let restY = -Infinity, restRef = null, restName = null;
    for (const { B } of cands.slice(0, 2)) {
      for (const p of pts) {
        const top = supportTopAt(B.ref, p.x, p.y, p.z);
        if (!Number.isFinite(top)) continue;
        const ry = top - p.off;
        if (ry > restY) { restY = ry; restRef = B.ref; restName = B.name; }
      }
    }
    let lo = null;
    try { lo = (typeof S.ref._visualLowOff === 'function') ? S.ref._visualLowOff() : null; } catch (e) {}
    if (lo === null || lo === undefined) {
      try { lo = S.ref.boxMinOff(); } catch (e) { lo = null; }
    }
    if (restY <= -1e8) {
      // No bottom sample over any support. The old code fell back to
      // the centre pairing here (restY = topCentre − lo) — but that
      // is exactly the phantom stamp: the centre (the body's origin)
      // can be over a support while NO point of the body's bottom
      // is, because the bottom samples are offset from the origin by
      // the tilt × the bottom height. Stamping the centre top then
      // holds the piece up on air (after5: gapGame 23-59 m, the
      // stamped support underlies no sample at all). The correct
      // answer when no bottom point touches a support is NO support
      // — the piece rests on the floor. The centre fallback survives
      // only when there are no bottom samples at all (no visual
      // bottom available), where it is the only information there is.
      if (!pts.length) {
        if (lo === null || lo === undefined) continue;
        restY = cands[0].topC - lo; restRef = cands[0].B.ref; restName = cands[0].B.name;
      } else {
        continue;
      }
    }
    if (lo === null || lo === undefined) continue;
    const stampTop = restY + lo;
    if (stampTop > S.ref._supportTop) {
      S.ref._supportTop = stampTop; S.ref._supportName = restName; S.ref._supportRef = restRef;
    }
  }
}

// 2-D SAT on two OBBs in XZ. Returns { separated: true, gap } when
// separated on some axis (gap > 0 is the smallest axis gap), else
// { separated: false, nx, nz, depth } — the minimum translation axis
// pushing B out of A, depth > 0.
function satOverlap(A, B) {
  const dx = B.x - A.x, dz = B.z - A.z;
  const axes = [[A.fx, A.fz], [A.rx, A.rz], [B.fx, B.fz], [B.rx, B.rz]];
  let best = null;
  for (const [ux, uz] of axes) {
    const rA = A.halfLen * Math.abs(A.fx * ux + A.fz * uz) + A.halfBeam * Math.abs(A.rx * ux + A.rz * uz);
    const rB = B.halfLen * Math.abs(B.fx * ux + B.fz * uz) + B.halfBeam * Math.abs(B.rx * ux + B.rz * uz);
    const dist = Math.abs(dx * ux + dz * uz);
    const gap = dist - (rA + rB);
    if (gap >= 0) return { separated: true, gap };
    const depth = -gap;
    if (!best || depth < best.depth) {
      const s = (dx * ux + dz * uz) >= 0 ? 1 : -1;
      best = { nx: ux * s, nz: uz * s, depth };
    }
  }
  return { separated: false, ...best };
}

// Move a body in the world. Carriers move by their x/z (and fallVx/fallVz
// for a falling carrier, so the drift persists); pieces move by their
// group position (BreakupPiece.update integrates incrementally in x/z,
// so a positional nudge persists — but it overwrites group.position.y
// every frame from its own y/sinkT, so pieces can NEVER be moved in y
// by position: vertical moves go through vy instead, see pushBodyY).
function pushBodyXZ(b, nx, nz, d) {
  if (b.kind === 'carrier') {
    b.ref.x += nx * d; b.ref.z += nz * d;
    b.ref.group.position.x = b.ref.x; b.ref.group.position.z = b.ref.z;
  } else {
    b.ref.group.position.x += nx * d; b.ref.group.position.z += nz * d;
  }
  b.x += nx * d; b.z += nz * d;
}
// Vertical moves only work where the owner integrates y: a FALLING piece
// (vy is integrated with drag toward terminal velocity) and a PLUNGING
// piece (vy is integrated with water drag + buoyancy, v1.6.3). A sinking
// piece's y is derived from sinkT and a carrier's y from its flight /
// fall model, so neither can be pushed in y — for those, vertical
// contact falls back to a horizontal shove (canMoveY false).
function canMoveY(b) {
  return b.kind === 'piece' && (b.state === 'falling' || b.state === 'plunging');
}
function pushBodyY(b, d) {
  if (b.kind === 'piece') {
    b.ref.group.position.y += d;
    b.ref.y += d; // BreakupPiece.y is the integrated altitude in the fall branch
    b.y += d;
  }
}

// Velocity response for a body along a unit normal (nx, nz) or vertical.
// v1.4.0 mass (audit F5/F6): a LIVE carrier never takes a velocity
// impulse here — the old code cut forwardSpeed directly (bypassing the
// 0.45/0.60 m/s² spool) and wrote heading directly (up to 8.6° in one
// substep), re-applied every substep of a sustained contact. Live
// carriers take their speed/heading response ONCE per impact, inside
// the impact gates, via spoolSpeed and the τ=6 s yaw lag (see the
// impact branches below). A falling carrier takes the impulse on its
// drift velocity; a sinking carrier takes no velocity change at all.
// Pieces take the impulse on vx/vz (and vy for a vertical hit, falling
// pieces only).
function deflectBody(b, nx, nz, ny, j, closing) {
  if (b.kind === 'carrier') {
    if (b.state === 'falling') {
      b.ref.fallVx = (b.ref.fallVx || 0) + nx * j * b.invMass;
      b.ref.fallVz = (b.ref.fallVz || 0) + nz * j * b.invMass;
    }
    return;
  }
  const p = b.ref;
  p.vx = (p.vx || 0) + nx * j * b.invMass;
  p.vz = (p.vz || 0) + nz * j * b.invMass;
  // v1.6.3: a plunging piece integrates vy like a falling one, so it
  // takes a vertical impulse too (a sinking piece's y is curve-derived
  // and cannot).
  if (ny && (b.state === 'falling' || b.state === 'plunging')) p.vy = (p.vy || 0) + ny * j * b.invMass;
}

// Live velocity of a body, read from its owner (not the body's built
// vel snapshot, which goes stale the moment a deflection lands — the
// second relaxation iteration needs the deflected values).
function bodyVel(b) {
  if (b.kind === 'carrier') return effVel(b.ref);
  const p = b.ref;
  return {
    x: p.vx || 0, z: p.vz || 0,
    y: p.state === 'sinking' ? -2 * Math.min(1, p.sinkT || 0) * 55 / (p.sinkDur || 30) : (p.vy || 0),
  };
}

// v1.4.0 mass (audit F5/F6): the once-per-impact velocity response for
// a live carrier. NEVER writes heading directly — the kick becomes a
// yaw-rate impulse through the τ=6 s lag, ΔheadingRate ≤ 0.01 rad/s per
// impact, so the total heading change per impact is ≤ ~1.5°. The speed
// change lands on spoolSpeed (the ordered-speed state), magnitude from
// momentum conservation: for equal masses a dead-centre head-on leaves
// both ships at their mean velocity — ΔV ≈ closing/2 per ship, scaled
// by overlap geometry (× depth/beam for a graze). The ship then
// recovers (or doesn't) through the spool, like any other ordered-speed
// change.
function carrierImpactResponse(c, o, closing, depth) {
  if (!c.alive) return;
  const geomF = Math.min(1, depth / CARRIER_BEAM);
  const dv = closing * 0.5 * geomF;
  if (c.spoolSpeed >= 0) c.spoolSpeed = Math.max(0, c.spoolSpeed - dv);
  else c.spoolSpeed = Math.min(0, c.spoolSpeed + dv);
  const brg = Math.atan2(o.x - c.x, -(o.z - c.z));
  const dh = wrapAngle(brg - c.heading);
  if (Math.abs(dh) < Math.PI / 2) {
    const kick = Math.min(0.01, closing * 0.0003);
    c.headingRate += (dh >= 0 ? -kick : kick);
  }
}

// Resolve one piece-involved pair (piece-carrier or piece-piece).
// v1.6.2: per-substep cap on positional correction, piece-piece pairs
// ONLY. Detonation debris is born overlapping — fragments of one solid
// start interpenetrated by up to ~24 m — and the solver's one-frame
// full correction teleported a fragment that already had a history
// 10–24 m in a single frame (popcheck, diagonal/pulverised breakups).
// A capped push spreads the separation over ~2–4 substeps (~0.1 s):
// the fragment slides apart instead of teleporting, and the overlap
// is gone before any player can read it as interpenetration.
// This is NOT the v1.4.0 F15 cap that was rejected: F15 capped the
// correction RATE at 2 m/s, so a 20 m overlap needed ~5 s of grinding
// to clear. This caps DISPLACEMENT per substep (3 m per body per
// substep call) — the overlap still clears in ~0.1 s, and sustained
// contacts (carrier grinding) are untouched: the cap applies only
// when NEITHER body is a carrier, and the velocity deflection below
// is never capped. The allowance is per checkCarrierCollisions call
// (one substep); a fresh call gets a fresh allowance.
const PUSH_CAP_PIECE = 3; // metres per body per substep call
// v1.9.13 solidity follow-up: rested wrecks still move kinematically
// (down-slope rest slide <= 5 m/s, settle-attitude rotation, heading
// steer — carrier.js _settleRestAttitude), but a rested-rested pair had
// invSum = 0 and took NO positional correction, so a sliding/settling
// wreck crept into its neighbour and the interpenetration froze at
// rest (mesh-level probe v1913-solidity-mesh: thousands of intersecting
// triangles between rested pieces, growing between snapshots). Rested
// is immovable against IMPACTS (a sinking ship takes the whole push);
// it is not a licence to interpenetrate. A rested-rested overlap now
// separates horizontally, split by real inverse mass, capped per
// substep call so the correction is a creep (0.35 m/call at dt<=0.05
// is up to 7 m/s — faster than the 5 m/s rest slide that feeds it, so
// overlap cannot grow; a pre-existing deep overlap clears over
// seconds, never a teleport). Stacks are exempt (see pair detection).
const PUSH_CAP_RESTED = 0.35; // metres per body per substep call, rested-rested (shallow)
const PUSH_CAP_RESTED_DEEP = 1.5; // deep rested overlap clears faster (depth-scaled, below)
function cappedPush(allow, body, want, cap = PUSH_CAP_PIECE) {
  if (!allow) return want;
  const used = allow.get(body.ref) || 0;
  const room = Math.max(0, cap - used);
  const d = Math.min(Math.abs(want), room) * Math.sign(want);
  if (d !== 0) allow.set(body.ref, used + Math.abs(d));
  return d;
}

// hit: { nx, nz, depth } horizontal MTV, or { vertical: true, depth, dir }
// closing: horizontal closing speed + the vertical closing speed
// (audit F19: the old 0.5× vertical discount had no basis; with F3
// fixed, a falling carrier's real velocity enters closingH properly).
// dt: the sim substep, retained for the signature (see the positional
// note below — correction is uncapped for carrier-involved pairs; for
// piece-piece pairs it is capped per substep by PUSH_CAP_PIECE, so dt
// is not used here).
function resolvePiecePair(G, ctx, A, B, hit, closing, dt = 0.05, pushAllow = null) {
  const key = A.id < B.id ? `${A.id}:${B.id}` : `${B.id}:${A.id}`;
  const carrier = A.kind === 'carrier' ? A : B.kind === 'carrier' ? B : null;
  const piece = A.kind === 'piece' ? A : B;
  const invSum = A.invMass + B.invMass;
  // v1.6.2: the per-substep displacement cap applies only when neither
  // body is a carrier — carrier grinding keeps the uncapped correction.
  const allow = (A.kind === 'piece' && B.kind === 'piece') ? pushAllow : null;
  // v1.6.7 birth deconfliction (Nicholas 29 Nov: fragments interact as
  // SOLIDS with each other — the v1.6.2 PUSH_CAP_PIECE allowance, 12/5284
  // samples, worst -24.27 m, max 4 frames / 0.10 s inside the detonation
  // fireball, is NOT carried forward). A piece is "newborn" for its first
  // 0.5 game-s after release (bornT is set in _armPiece/_spawnAssemblyPiece).
  // It has no visible history yet — the release frame is its first rendered
  // frame — so the full overlap is removed by moving ONLY the newborn:
  // the older body never jumps, so there is no teleport pop at all, and
  // the overlap is gone before any render or snapshot can see it. When
  // both are newborn the full correction is split by inverse mass (both
  // uncapped). After 0.5 s the normal capped push resumes, so a mid-flight
  // contact never teleports a piece with history. Carrier-involved pairs
  // already bypass the cap (allow === null) and are untouched.
  const isNewborn = (b) => b.kind === 'piece' && b.ref && typeof b.ref.bornT === 'number' && (G.time - b.ref.bornT) <= 0.5;
  const bornA = isNewborn(A), bornB = isNewborn(B);
  const soloA = bornA && !bornB, soloB = bornB && !bornA;
  const bothRested = A.state === 'rested' && B.state === 'rested';
  // Per-body cap allowance: a newborn's own push is uncapped (its first
  // rendered frame is the corrected position); the other body keeps the cap.
  // Rested-rested pairs always take the capped creep (allowance map is
  // shared across relaxation iterations, so the cap is per substep call).
  const allowA = bornA ? null : (bothRested ? pushAllow : allow);
  const allowB = bornB ? null : (bothRested ? pushAllow : allow);
  const pushCap = bothRested
    ? Math.max(PUSH_CAP_RESTED, Math.min(PUSH_CAP_RESTED_DEEP, hit.depth * 0.1))
    : PUSH_CAP_PIECE;
  // Share override: exactly one newborn takes the whole correction, so the
  // older body does not move at all; otherwise the usual inverse-mass split.
  // v1.7.2 (render-crash fix, 1 Dec): a rested wreck is IMMOVABLE
  // (invMass 0, see solidBodies) — when BOTH bodies in a pair are rested,
  // invSum is 0 and the split below divided 0/0 = NaN, which the
  // positional push then wrote into the pieces' group.position.x/z
  // (trap: two 'rested' middle sections went [NaN, finite y, NaN] on
  // entry to BreakupPiece.update at t=24.17, and the NaN matrix then
  // poisoned a clip plane and threw firstElem.toArray in the renderer).
  // Same guard as the carrier-carrier split below (invSumAB > 0 ? … : 0):
  // two immovable bodies take no correction — neither can move, and a
  // rested wreck must never be shoved through the seabed. The newborn
  // override above is untouched (a newborn is never rested).
  // Rested-rested (invSum = 0): split by REAL inverse mass instead of
  // zero — see PUSH_CAP_RESTED. The NaN guard stays: weights are finite
  // by construction (mass > 0 on every body).
  const restInvA = bothRested ? 1 / (A.mass || CARRIER_MASS) : 0;
  const restInvB = bothRested ? 1 / (B.mass || CARRIER_MASS) : 0;
  const wA = soloA ? 1 : soloB ? 0 : (invSum > 0 ? A.invMass / invSum
    : (bothRested ? restInvA / (restInvA + restInvB) : 0));
  const wB = soloB ? 1 : soloA ? 0 : (invSum > 0 ? B.invMass / invSum
    : (bothRested ? restInvB / (restInvA + restInvB) : 0));

  // --- positional separation, always applied, even for a gentle nudge,
  // so bodies never stay interpenetrated. Split by inverse mass; a body
  // that cannot move on the chosen axis yields its share to the other.
  // v1.4.0 solidity fix: positional correction is EXEMPT from any
  // separation-speed cap. Audit F15 as implemented at 09:18 capped it
  // at 2 m/s per side — a 20 m overlap then needed ~5 s of grinding to
  // clear, i.e. seconds of visible interpenetration against the
  // ALWAYS-solid rule. The cap was a category error: positional
  // correction is a constraint projection, not a velocity — it writes
  // positions only and touches no velocity state (forwardSpeed,
  // spoolSpeed, fallVx/vz, piece vx/vy/vz, headingRate), so it cannot
  // produce a glide, a shove or a freeze. The weightless behaviours the
  // mass audit fixed (F1 ghost glide, F2 ANCHOR freeze, F8/F9 blast
  // shove, F5/F6/F7 per-substep deflection) are all velocity effects,
  // and they stay fixed: velocity responses remain once-per-impact,
  // spool/lag-gated and reduced-mass (see the impact branches below).
  // Correction therefore removes the full overlap in the substep it is
  // detected, before any sample — or any player — can see it. That
  // still holds for carrier-involved pairs; piece-piece pairs are the
  // one exception (PUSH_CAP_PIECE above): debris is born overlapping,
  // and a one-frame full correction teleports a fragment with history.
  if (hit.vertical) {
    const dir = hit.dir; // +1: B is above A — push B up / A down
    const aCan = canMoveY(A), bCan = canMoveY(B);
    if (aCan || bCan) {
      // v1.6.7: shares use wA/wB (newborn takes the whole correction).
      const shareA = aCan ? (bCan ? wA : 1) : 0;
      const shareB = bCan ? (aCan ? wB : 1) : 0;
      if (shareA) pushBodyY(A, cappedPush(allowA, A, -dir * hit.depth * shareA, pushCap));
      if (shareB) pushBodyY(B, cappedPush(allowB, B, dir * hit.depth * shareB, pushCap));
    } else {
      // Neither can move vertically (sinking pieces, carriers): fall
      // back to a horizontal shove along the line of centres.
      const dx = B.x - A.x, dz = B.z - A.z, d = Math.hypot(dx, dz) || 1;
      const nx = dx / d, nz = dz / d;
      pushBodyXZ(A, -nx, -nz, cappedPush(allowA, A, hit.depth * wA, pushCap));
      pushBodyXZ(B, nx, nz, cappedPush(allowB, B, hit.depth * wB, pushCap));
    }
  } else {
    pushBodyXZ(A, -hit.nx, -hit.nz, cappedPush(allowA, A, hit.depth * wA, pushCap));
    pushBodyXZ(B, hit.nx, hit.nz, cappedPush(allowB, B, hit.depth * wB, pushCap));
  }

  // --- velocity deflection, only for an approaching pair (a separating
  // pair must not gain energy). Velocities are read live: a deflection
  // in the first relaxation iteration must not be applied twice.
  const va = bodyVel(A), vb = bodyVel(B);
  const rvx = vb.x - va.x, rvz = vb.z - va.z, rvy = vb.y - va.y;
  let vn;
  if (hit.vertical) vn = rvy * hit.dir;
  else vn = rvx * hit.nx + rvz * hit.nz;
  // v1.7.2 (render-crash fix, 1 Dec): same invSum = 0 guard as the
  // positional split above — two immovable (rested) bodies exchange no
  // momentum; without it j is ±Infinity and deflectBody's j * invMass
  // (Infinity * 0) writes NaN into the velocity state.
  if (vn < 0 && invSum > 0) {
    const e = carrier ? 0.1 : 0.25; // restitution: steel on steel, mostly dead
    const j = -(1 + e) * vn / invSum;
    if (hit.vertical) {
      deflectBody(A, 0, 0, -hit.dir, j, closing);
      deflectBody(B, 0, 0, hit.dir, j, closing);
    } else {
      deflectBody(A, -hit.nx, -hit.nz, 0, j, closing);
      deflectBody(B, hit.nx, hit.nz, 0, j, closing);
    }
    // v1.4.0 mass (audit F5/F6/F7): NO direct heading write here any
    // more — the live carrier's once-per-impact response (spoolSpeed
    // cut + lagged yaw-rate kick) lives in the gated impact branch
    // below, so a sub-threshold graze changes no velocity state at all.
  }

  // --- damage / logging. A piece has no HP: piece-carrier damage lands
  // only on the carrier, in the zone at the contact point; piece-piece
  // contact is logged but damages nothing.
  const hx = (A.x + B.x) / 2, hz = (A.z + B.z) / 2, hy = (A.y + B.y) / 2;
  const depth = hit.depth;
  const names = { a: A.name, b: B.name, aId: A.id, bId: B.id };
  const cool = G.collCool[key] || -1e9;
  if (closing >= GENTLE_CLOSING && depth >= GRAZE_DEPTH && G.time - cool >= IMPACT_COOLDOWN) {
    G.collCool[key] = G.time;
    G.grindCool[key] = G.time;
    const dmgBase = Math.round(3 + 0.6 * closing * closing);
    const catastrophic = carrier && closing >= CATASTROPHIC_CLOSING;
    let zoneC = null, dmgC = 0;
    if (carrier && carrier.alive) {
      const l = carrier.ref.localFromWorld(hx, hz);
      zoneC = carrier.ref.zoneAt(l.lx, l.lz, false);
      carrier.ref.damage(dmgBase, l.lx, l.lz, false, ctx, { noIgnite: dmgBase < 25 });
      dmgC = dmgBase;
      // v1.4.0 mass (audit F5/F6): the live carrier's velocity
      // response, once per impact — spoolSpeed cut + lagged yaw-rate
      // kick, never a direct heading write.
      const other = carrier === A ? B : A;
      carrierImpactResponse(carrier.ref, other, closing, depth);
    }
    let kind = 'piece-impact';
    if (catastrophic) {
      kind = 'piece-catastrophic';
      if (carrier.alive) carrier.ref.breakUp(ctx, `piece impact at ${closing.toFixed(0)} m/s closing`);
    }
    if (carrier) {
      ctx.msg(`PIECE IMPACT — ${piece.name} hit ${carrier.name}: closing ${closing.toFixed(1)} m/s, ${dmgBase} damage${catastrophic ? ' — CATASTROPHIC' : ''}`);
    } else {
      ctx.vfx.burst(hx, hy, hz, 6, [1, 0.75, 0.2], 2, 2);
    }
    logCollision(G, {
      t: +G.time.toFixed(1), kind, ...names,
      closing: +closing.toFixed(2), depth: +depth.toFixed(1),
      dmgA: carrier === A ? dmgC : 0, dmgB: carrier === B ? dmgC : 0,
      zoneA: carrier === A ? zoneC : null, zoneB: carrier === B ? zoneC : null,
      x: +hx.toFixed(0), y: +hy.toFixed(0), z: +hz.toFixed(0),
      shake: +ctx.vfx.shake.toFixed(1),
      pieceSeg: piece ? piece.segLen : null,
    });
    return;
  }
  const gCool = G.grindCool[key] || -1e9;
  const slide = hit.vertical ? Math.max(Math.abs(rvx), Math.abs(rvz), closing * 0.5)
    : Math.max(Math.abs(rvx * -hit.nz + rvz * hit.nx), closing * 0.5);
  if (depth >= GRAZE_DEPTH && (slide > 1.5 || closing > GENTLE_CLOSING) && G.time - gCool >= GRIND_INTERVAL) {
    G.grindCool[key] = G.time;
    const gDmg = Math.round(Math.min(12, 3 + 1.2 * slide));
    let zoneC = null, dmgC = 0;
    if (carrier && carrier.alive) {
      const l = carrier.ref.localFromWorld(hx, hz);
      zoneC = carrier.ref.zoneAt(l.lx, l.lz, false);
      carrier.ref.damage(gDmg, l.lx, l.lz, false, ctx, { quiet: true, noIgnite: true });
      dmgC = gDmg;
    }
    ctx.vfx.burst(hx, hy, hz, 6, [1, 0.75, 0.2], 2, 2);
    logCollision(G, {
      t: +G.time.toFixed(1), kind: 'piece-grind', ...names,
      closing: +closing.toFixed(2), depth: +depth.toFixed(1),
      dmgA: carrier === A ? dmgC : 0, dmgB: carrier === B ? dmgC : 0,
      zoneA: carrier === A ? zoneC : null, zoneB: carrier === B ? zoneC : null,
      x: +hx.toFixed(0), y: +hy.toFixed(0), z: +hz.toFixed(0),
      shake: +ctx.vfx.shake.toFixed(1),
      pieceSeg: piece ? piece.segLen : null,
    });
  }
}

// Check every carrier pair for hull overlap and resolve it. Called once
// per frame from loop(), after steering + carrier updates, before
// checkOutcome(). G carries the per-pair cooldowns and the collision log
// (exposed to probes on window.__game).
export function checkCarrierCollisions(G, ctx, dt) {
  const carriers = G.allCarriers;
  // v1.7.2 (sinking solidity): the support pass runs first, on the
  // full body list — sinking/rested carriers and pieces need their
  // _supportTop stamped before the pair loops below read the stacks.
  const bodies = solidBodies(G);
  computeSupports(G, bodies);
  for (let i = 0; i < carriers.length; i++) {
    for (let j = i + 1; j < carriers.length; j++) {
      const a = carriers[i], b = carriers[j];
      if (!isSolid(a) || !isSolid(b)) continue;
      const key = a.id < b.id ? `${a.id}:${b.id}` : `${b.id}:${a.id}`;
      // Vertical overlap: hulls only touch while their altitude bands intersect.
      const dy = b.y - a.y;
      if (Math.abs(dy) >= 2 * VERT_HALF) { if (G.collContact) delete G.collContact[key]; continue; }
      // v1.4.0 solidity fix: carrier-carrier detection is the SAME OBB
      // SAT the snapshot (soliditySnapshot) measures with. The old
      // deepest-circle test understated the hull — the bow/stern circles
      // end 5.3 m short of the bow tip at each end — so two ramming
      // carriers could sit with their visual bow tips interpenetrated by
      // up to ~10.6 m while the circles just touched, and the snapshot
      // (correctly) flagged it: solid-c and solid-regress each showed
      // exactly one such sample (worst −12.96 m / −10.76 m) after the
      // F15 cap fix had cleared every piece violation. Resolving on the
      // OBB makes resolver and measurer agree by construction; the hit
      // normal/depth come from the SAT minimum-translation axis, same
      // convention as the piece path (normal points A → B).
      const bodyA = carrierBody(a), bodyB = carrierBody(b);
      const sat = satOverlap(bodyA, bodyB);
      if (sat.separated) { if (G.collContact) delete G.collContact[key]; continue; }
      // v1.7.2 (sinking solidity): the STACK GATE. The old code skipped
      // every pair where neither carrier was alive ("two wrecks do not
      // collide") — so a sinking ship descended straight through a
      // rested wreck, and two ships sinking onto the same spot passed
      // through each other. A pair is now skipped ONLY when it is a
      // genuine stack: the upper carrier's lowest box corner sits at or
      // above the lower carrier's deck at that point (gap >= -0.5 m —
      // the support mechanism in carrier.js holds her there, and the
      // -0.5 m absorbs one frame of descent lag). A stack is a rest,
      // not a collision: no push-apart (which would slide her sideways
      // off the wreck), no damage, no log. A real interpenetration
      // (gap < -0.5 m — a falling ship crashing into a wreck, or two
      // sinking ships whose boxes truly overlap) still pushes apart
      // and damages exactly as before. Live-live pairs never reach
      // this gate: two carriers in flight are a collision, not a
      // stack, and keep the existing behaviour.
      if (!a.alive || !b.alive) {
        const U = a.y >= b.y ? a : b, L = U === a ? b : a;
        // v1.7.2 (true sinking/rest): the VISUAL lowest hull point,
        // not the box corner — the box corner sits ~13 m below the
        // real hull at small list, so a correctly stacked ship (visual
        // hull on the deck) reads as a -13 m interpenetration by the
        // box and would be shoved off the wreck. Falls back to the box.
        const _uLow = (typeof U._visualLowOff === 'function') ? U._visualLowOff() : null;
        const uBottom = U.y + ((_uLow !== null && _uLow !== undefined) ? _uLow : U.boxMinOff());
        // v1.8.2 (contact): the stack gap is the minimum over the
        // upper ship's bottom samples (lowest point + 3x3 bottom
        // grid, bottomSamples) of (sample world y − support top under
        // that sample), footprint-checked (supportTopAt) — the same
        // visual-gap rule as the piece-pair resolver below. The old
        // centre sample (deckTopAt at U.x/U.z) both stacked ships
        // that were still falling and shoved off ships that were
        // truly stacked, and the bare deckTopAt extrapolated the deck
        // plane past the lower ship's edge. A gap >= -0.5 m at the
        // contact point is a stack (skip, no push/damage); a larger
        // negative gap, or no sample over the lower ship at all, is a
        // collision, resolved below as before.
        let stackGap = Infinity;
        for (const p of bottomSamples(U)) {
          const top = supportTopAt(L, p.x, p.y, p.z);
          if (!Number.isFinite(top)) continue;
          const g = p.y - top;
          if (g < stackGap) stackGap = g;
        }
        if (stackGap >= -0.5) { if (G.collContact) delete G.collContact[key]; continue; }
      }
      // v1.6.8 friendly fire: sustained-contact accumulator. The
      // push-apart below clears the full overlap every substep (dt ≤
      // 0.05 s), so the depth a check ever sees is bounded by closing
      // × 0.05 s — at a gentle 4 m/s press that is 0.2 m, permanently
      // below the 0.5 m GRAZE_DEPTH gate, and the ships slide along in
      // contact forever with no damage and no log (measured: the
      // ?collide=drift pair sat at exactly 208.5 m for 130 game-s).
      // Track continuous overlap time per pair instead: a press held
      // for ≥ 1.0 game-s is a GRIND, not a brush-past. The entry is
      // cleared on any separation (above), so a flickering contact
      // restarts the clock. The sustained condition applies to the
      // GRIND gate only — NOT the impact gate: an impact is a discrete
      // hit, gated on depth, and letting a sustained press fire an
      // impact first bled the approach speed (carrierImpactResponse
      // + markAvoidance) before a fast pair could reach its deep hit,
      // so a FLANK-vs-FLANK head-on stopped producing its
      // catastrophic breakUp (measured: closings 6.1-6.5 m/s, one
      // ship survived at 0.788, vs 31.79 m/s + both broke up
      // pre-change). Grind ticks deal the same damage either way and
      // do not pre-empt the depth gate. Closing gate, cooldowns and
      // damage formulas are unchanged.
      if (!G.collContact) G.collContact = {};
      if (G.collContact[key] === undefined) G.collContact[key] = G.time;
      const contactT = G.time - G.collContact[key];
      const sustained = contactT >= 1.0;
      const friendly = a.side === b.side;
      const hit = { x: (a.x + b.x) / 2, z: (a.z + b.z) / 2, nx: sat.nx, nz: sat.nz, depth: sat.depth };
      const y = (a.y + b.y) / 2;
      // Relative velocity at the contact point, split into normal
      // (crushing) and tangential (scraping) parts (Hurricane L~3900).
      const va = effVel(a), vb = effVel(b);
      const rvx = vb.x - va.x, rvz = vb.z - va.z;
      const vn = rvx * hit.nx + rvz * hit.nz; // < 0 = moving into each other
      const closingH = Math.max(0, -vn);
      const tx = -hit.nz, tz = hit.nx;
      const vt = rvx * tx + rvz * tz;
      // A falling carrier brings its vertical speed into the impact: only
      // freefall energy counts here (level carriers' climb/descent rates
      // of +-15 m/s are ordinary flight, not impact energy).
      // v1.4.0 mass (audit F19): full vertical closing — the old 0.5×
      // discount had no basis, and with F3 fixed a falling carrier's
      // real horizontal velocity enters closingH properly.
      const dvy = (a.state === 'falling' || b.state === 'falling' || a.state === 'plunging' || b.state === 'plunging') ? Math.abs(vb.y - va.y) : 0;
      const closing = closingH + dvy;

      // Positional push-apart (Hurricane v11.34), split by inverse mass.
      // Always applied, even for a gentle nudge, so hulls never stay
      // interpenetrated. Sinking wrecks get their mesh synced too —
      // their update branch only writes y.
      // v1.4.0 solidity fix: NO rate cap on positional correction (see
      // the note in resolvePiecePair above — the 09:18 F15 cap at
      // 2 m/s per side left deep overlaps clearing over seconds, i.e.
      // visible interpenetration; a constraint projection is not a
      // velocity, and all velocity responses stay capped/gated).
      // v1.7.2 (sinking solidity): the split uses the bodies' inverse
      // masses, not a hardcoded 50/50 — a rested wreck has invMass 0
      // and never moves, so the other ship takes the whole push and the
      // wreck is never shoved through the seabed. Two live carriers
      // have equal invMass, so the split is exactly 50/50 as before.
      const invSumAB = bodyA.invMass + bodyB.invMass;
      // v1.9.13 solidity follow-up: two rested whole wrecks (invSumAB
      // = 0) separate by real inverse mass, capped creep per substep
      // (PUSH_CAP_RESTED) — rest slide/settle must not creep one wreck
      // into another and freeze there. The stack gate above already
      // exempted a genuine stack; this is real interpenetration only.
      const restSplit = invSumAB === 0;
      const wgtA = restSplit ? (1 / bodyA.mass) / (1 / bodyA.mass + 1 / bodyB.mass) : 0;
      const sepDepth = restSplit ? Math.min(hit.depth, Math.max(PUSH_CAP_RESTED, Math.min(PUSH_CAP_RESTED_DEEP, hit.depth * 0.1))) : hit.depth;
      const pushA = invSumAB > 0 ? hit.depth * (bodyA.invMass / invSumAB) : sepDepth * wgtA;
      const pushB = invSumAB > 0 ? hit.depth * (bodyB.invMass / invSumAB) : sepDepth * (1 - wgtA);
      a.x -= hit.nx * pushA; a.z -= hit.nz * pushA;
      b.x += hit.nx * pushB; b.z += hit.nz * pushB;
      a.group.position.x = a.x; a.group.position.z = a.z;
      b.group.position.x = b.x; b.group.position.z = b.z;

      // v1.4.0 mass (audit F5/F6/F7): the old per-substep velocity
      // deflection is GONE — it cut forwardSpeed directly (bypassing
      // the spool) and snapped heading up to 8.6° in a single substep,
      // re-applied every substep, even in sub-threshold grazes that
      // never logged. All velocity/heading effects now live inside the
      // impact gates below (carrierImpactResponse, once per impact).
      // A separating pair gains no energy; a graze gets push-apart only.

      const la = a.localFromWorld(hit.x, hit.z), lb = b.localFromWorld(hit.x, hit.z);
      const zoneA = a.zoneAt(la.lx, la.lz, false), zoneB = b.zoneAt(lb.lx, lb.lz, false);

      // One damaging impact per pair per cooldown window (Hurricane).
      // v1.6.8: the impact gate stays depth-only (see the accumulator
      // note above — the sustained condition lives on the grind gate).
      const cool = G.collCool[key] || -1e9;
      if (closing >= GENTLE_CLOSING && hit.depth >= GRAZE_DEPTH && G.time - cool >= IMPACT_COOLDOWN) {
        G.collCool[key] = G.time;
        G.grindCool[key] = G.time; // grind ticks start after the impact, not with it
        const dmgBase = Math.round(3 + 0.6 * closing * closing);
        const catastrophic = closing >= CATASTROPHIC_CLOSING;
        // damage() fires hitFX + scorch + fire + the magazine/reactor
        // detonation gates per side; light hits (< 25) do not ignite.
        const dmgA = a.alive ? dmgBase : 0;
        const dmgB = b.alive ? dmgBase : 0;
        if (a.alive) a.damage(dmgBase, la.lx, la.lz, false, ctx, { noIgnite: dmgBase < 25 });
        if (b.alive) b.damage(dmgBase, lb.lx, lb.lz, false, ctx, { noIgnite: dmgBase < 25 });
        // v1.4.0 mass (audit F5/F6): once per impact, through the
        // spool and the yaw lag — never a direct heading write, never
        // a per-substep speed cut.
        if (vn < 0) {
          carrierImpactResponse(a, b, closing, hit.depth);
          carrierImpactResponse(b, a, closing, hit.depth);
        }
        let kind = 'impact';
        if (catastrophic) {
          kind = 'catastrophic';
          // A hard enough hit breaks the carrier up outright (breakUp
          // fires the magazine-secondary FX itself). A magazine/reactor
          // detonation inside damage() above already did this — breakUp
          // is a no-op for a carrier that is already gone.
          for (const c of [a, b]) {
            if (c.alive) c.breakUp(ctx, `collision at ${closing.toFixed(0)} m/s closing`);
          }
        }
        // v1.6.8 friendly fire: name it in the message and the log,
        // and stamp both carriers so the HUD can mark it (fleet row
        // + minimap flash, game.js). msg() is a no-op since v1.4.2
        // (toasts removed at Nicholas's direction), so the HUD
        // markers are the surface he actually sees.
        if (friendly) {
          a.lastFriendlyHit = G.time; b.lastFriendlyHit = G.time;
          a.lastFriendlyWith = b.name; b.lastFriendlyWith = a.name;
        }
        ctx.msg(friendly
          ? `FRIENDLY FIRE — ${a.name} and ${b.name} collided: closing ${closing.toFixed(1)} m/s, ${dmgBase} damage each${catastrophic ? ' — CATASTROPHIC' : ''}`
          : `COLLISION — ${a.name} and ${b.name}: closing ${closing.toFixed(1)} m/s, ${dmgBase} damage each${catastrophic ? ' — CATASTROPHIC' : ''}`);
        logCollision(G, {
          t: +G.time.toFixed(1), kind, a: a.name, b: b.name, aId: a.id, bId: b.id,
          closing: +closing.toFixed(2), depth: +hit.depth.toFixed(1),
          dmgA, dmgB, zoneA, zoneB, x: +hit.x.toFixed(0), y: +y.toFixed(0), z: +hit.z.toFixed(0),
          shake: +ctx.vfx.shake.toFixed(1),
          friendly, side: a.side,
        });
        markAvoidance(a, b, G.time);
        continue;
      }

      // Grind damage (Hurricane v10.10): while the hulls stay overlapped
      // and sliding/pressing, both take repeated small ticks — a slow
      // grind still hurts, but the 1 s cooldown keeps it from insta-killing.
      // v1.6.8: the depth half of the gate also accepts a sustained
      // press (same accumulator as above) — a press held ≥ 1.0 game-s
      // grinds even at shallow depth.
      const gCool = G.grindCool[key] || -1e9;
      const slide = Math.max(Math.abs(vt), closing * 0.5);
      if ((hit.depth >= GRAZE_DEPTH || sustained) && (Math.abs(vt) > 1.5 || closing > GENTLE_CLOSING) && G.time - gCool >= GRIND_INTERVAL) {
        G.grindCool[key] = G.time;
        const gDmg = Math.round(Math.min(12, 3 + 1.2 * slide));
        if (a.alive) a.damage(gDmg, la.lx, la.lz, false, ctx, { quiet: true, noIgnite: true });
        if (b.alive) b.damage(gDmg, lb.lx, lb.lz, false, ctx, { quiet: true, noIgnite: true });
        // Small spark burst at the contact point — the grind's only FX
        // (the quiet damage path skips hitFX/scorch on purpose).
        ctx.vfx.burst(hit.x, y, hit.z, 6, [1, 0.75, 0.2], 2, 2);
        const sCool = G.scrapeCool[key] || -1e9;
        if (G.time - sCool >= 5) {
          G.scrapeCool[key] = G.time;
          ctx.msg(friendly
            ? `HULLS SCRAPING (FRIENDLY FIRE) — ${a.name} and ${b.name} grinding together!`
            : `HULLS SCRAPING — ${a.name} and ${b.name} grinding together!`);
        }
        if (friendly) {
          a.lastFriendlyHit = G.time; b.lastFriendlyHit = G.time;
          a.lastFriendlyWith = b.name; b.lastFriendlyWith = a.name;
        }
        logCollision(G, {
          t: +G.time.toFixed(1), kind: 'grind', a: a.name, b: b.name, aId: a.id, bId: b.id,
          closing: +closing.toFixed(2), depth: +hit.depth.toFixed(1),
          dmgA: a.alive ? gDmg : 0, dmgB: b.alive ? gDmg : 0, zoneA, zoneB,
          x: +hit.x.toFixed(0), y: +y.toFixed(0), z: +hit.z.toFixed(0),
          shake: +ctx.vfx.shake.toFixed(1),
          friendly, side: a.side, sustained: hit.depth < GRAZE_DEPTH,
        });
        markAvoidance(a, b, G.time); // contact persists — keep the window open
      }
    }
  }

  // --- Piece-involved pairs (piece-carrier, piece-piece), broadphase grid ---
  // (bodies is the list built at the top of this function, after the
  // support pass — it already includes rested carriers and pieces.)
  if (bodies.some(b => b.kind === 'piece')) {
    const grid = new Map();
    const cellKey = (cx, cz) => cx + ':' + cz;
    bodies.forEach((b, i) => {
      // AABB half-extent of the OBB in world x/z.
      const ex = b.halfLen * Math.abs(b.fx) + b.halfBeam * Math.abs(b.rx);
      const ez = b.halfLen * Math.abs(b.fz) + b.halfBeam * Math.abs(b.rz);
      const x0 = Math.floor((b.x - ex) / GRID_CELL), x1 = Math.floor((b.x + ex) / GRID_CELL);
      const z0 = Math.floor((b.z - ez) / GRID_CELL), z1 = Math.floor((b.z + ez) / GRID_CELL);
      for (let cx = x0; cx <= x1; cx++) for (let cz = z0; cz <= z1; cz++) {
        const k = cellKey(cx, cz);
        if (!grid.has(k)) grid.set(k, []);
        grid.get(k).push(i);
      }
    });
    const seen = new Set();
    const candPairs = [];
    for (const idxs of grid.values()) {
      for (let a = 0; a < idxs.length; a++) {
        for (let b = 0; b < idxs.length; b++) {
          const i = idxs[a], j = idxs[b];
          if (i >= j) continue;
          const pk = i + ':' + j;
          if (seen.has(pk)) continue;
          seen.add(pk);
          const A = bodies[i], B = bodies[j];
          if (A.kind !== 'piece' && B.kind !== 'piece') continue; // carrier-carrier done above
          // v1.4.0 solidity: a piece never collides with its OWN parent
          // carrier — it is born inside the parent's hull and ejects
          // from it; resolving that overlap shoved pieces vertically
          // at the push-apart cap and zeroed their fall speed.
          // Pieces still collide with every other carrier and each other.
          if ((A.kind === 'carrier' && B.kind === 'piece' && B.ref.parentCarrier === A.ref) ||
              (B.kind === 'carrier' && A.kind === 'piece' && A.ref.parentCarrier === B.ref)) continue;
          // v1.6.0 S2: sub-boxes of the SAME piece never collide with
          // each other (they overlap by construction at the seams).
          if (A.ref === B.ref) continue;
          candPairs.push([A, B]);
        }
      }
    }
    // Relaxation to convergence: resolving one pair can push a body
    // into a third (sibling pieces tumble as a cluster, one sliding
    // past another at ~20 m/s), so a fixed number of passes leaves
    // residual overlap behind — the pair resolved first can be
    // re-overlapped by a pair resolved later in the same pass. Keep
    // re-testing every candidate pair from its pushed positions until
    // a full pass finds zero overlaps (cap 12 — v1.6.0 S4: 6 passes
    // left up to 1.94 m of transient sibling interpenetration;
    // candidate counts are small, and a touching pair reports
    // separated, so this terminates).
    // Damage/log cooldowns (same G.time in every iteration) stop any
    // double impact or grind.
    // v1.6.2: per-substep displacement allowance for the piece-piece
    // positional cap (PUSH_CAP_PIECE) — one map per call, so each
    // substep gets a fresh allowance and a large overlap clears over
    // ~2–4 substeps instead of teleporting in one.
    const pushAllow = new Map();
    let itersUsed = 0;
    for (let iter = 0; iter < 12; iter++) {
      itersUsed = iter + 1;
      let any = false;
      for (const [A, B] of candPairs) {
        // Vertical interval check first (cheap reject): the boxes are
        // fat (rotor guards + the full vertical span), so this only
        // rejects pairs that cannot possibly touch.
        const dy = B.y - A.y;
        const vHalf = A.halfH + B.halfH;
        if (Math.abs(dy) >= vHalf) continue;
        const sat = satOverlap(A, B);
        if (sat.separated) continue;
        const vDepth = vHalf - Math.abs(dy);
        // v1.8.2 (stuck ship): a vertical hit is decided on the VISUAL
        // hulls, not the boxes. The box bottom sits ~13 m below the
        // real hull (keel fin / rotor guards) and the box spans the
        // full vertical extent, so two hulls still 24-40 m apart in
        // visual space already overlap in box space and the resolver
        // arrested the fall at that distance (stuck3 probe: vy -26.7
        // -> -0.3 m/s in one substep while the visual gap was still
        // 24.3 m). The visual gap is the minimum over the upper body's
        // bottom samples (lowest point + 3x3 bottom grid, bottomSamples)
        // of (bottom world y − support top under that point), footprint-
        // checked (supportTopAt) so a point overhanging the lower body
        // is skipped, not read off an extrapolated plane. A positive
        // gap means the pair is visually clear and the falling body
        // keeps falling — no push, no damage, no velocity change.
        // A gap within the 1 m rest burial with the upper body's
        // origin above the lower top is a landing / stacking contact
        // (vertical push, depth = the true visual overlap, capped at
        // the box depth so a deep box overlap never shoves a body by
        // the box amount). A gap at/below the surface with the upper
        // origin BELOW the lower top is a level side swipe (the bodies
        // are at the same height, interleaved) — the horizontal axis
        // is the right response, as before.
        const hi = (dy >= 0) ? B : A, lo = (dy >= 0) ? A : B;
        const bPts = bottomSamples(hi.ref);
        let visGap = Infinity, visTop = null;
        for (const p of bPts) {
          const top = supportTopAt(lo.ref, p.x, p.y, p.z);
          if (!Number.isFinite(top)) continue;
          const g = (hi.y + p.off) - top;
          if (g < visGap) { visGap = g; visTop = top; }
        }
        let hit;
        if ((A.state === 'rested' || A.state === 'floating') && (B.state === 'rested' || B.state === 'floating')) {
          // v1.9.13 solidity follow-up: two rested/floating wrecks are
          // not landing on each other — the visGap>1 skip below (written
          // for a body falling/sinking above another) must not bypass
          // a side interpenetration between rested neighbours on a
          // slope, and the resolver now separates rested-rested pairs
          // (PUSH_CAP_RESTED). A genuine stack is exempt: one body
          // supported by the other, or visually resting on it
          // (gap >= -0.5 m with the upper origin above the top), is a
          // rest, not a collision — never shove it sideways off.
          if (A.ref._supportRef === B.ref || B.ref._supportRef === A.ref) continue;
          if (visTop !== null && visGap >= -0.5 && hi.y > visTop) continue;
          hit = { nx: sat.nx, nz: sat.nz, depth: sat.depth };
        } else if (bPts.length === 0) {
          // No visual bottom available for this body: fall back to
          // the pre-1.8.2 box decision (the old behaviour) rather
          // than skipping a contact we cannot measure.
          if (vDepth < sat.depth && (canMoveY(A) || canMoveY(B))) {
            hit = { vertical: true, depth: vDepth, dir: dy >= 0 ? 1 : -1 };
          } else {
            hit = { nx: sat.nx, nz: sat.nz, depth: sat.depth };
          }
        } else if (visGap > 1) {
          // Visually clear above the lower body: no contact this
          // substep — the falling body keeps falling until true
          // contact (or lands on the floor / water below).
          continue;
        } else if (visTop !== null && hi.y > visTop && (canMoveY(A) || canMoveY(B))) {
          // Landing / stacking contact on the visual surfaces.
          hit = { vertical: true, depth: Math.max(0, Math.min(vDepth, 1 - visGap)), dir: dy >= 0 ? 1 : -1 };
        } else {
          hit = { nx: sat.nx, nz: sat.nz, depth: sat.depth };
        }
        // Closing speed: horizontal normal component + the vertical
        // closing speed when a falling body is involved (audit F19:
        // full vertical closing, no 0.5× discount). Velocities
        // are read live (bodyVel) because iteration 1's deflection
        // already changed them — the built body.vel snapshot is stale.
        const va = bodyVel(A), vb = bodyVel(B);
        const rvx = vb.x - va.x, rvz = vb.z - va.z, rvy = vb.y - va.y;
        let closingH;
        if (hit.vertical) closingH = Math.max(0, -rvy * hit.dir);
        else closingH = Math.max(0, -(rvx * hit.nx + rvz * hit.nz));
        const fallingInvolved = (A.kind === 'piece' && (A.state === 'falling' || A.state === 'plunging'))
          || (B.kind === 'piece' && (B.state === 'falling' || B.state === 'plunging'))
          || (A.kind === 'carrier' && A.state === 'falling')
          || (B.kind === 'carrier' && B.state === 'falling');
        const dvy = fallingInvolved ? Math.abs(rvy) : 0;
        const closing = closingH + dvy;
        any = true;
        resolvePiecePair(G, ctx, A, B, hit, closing, dt, pushAllow);
      }
      if (!any) break;
    }
    // Probe/debug: how many relaxation passes the last piece-bearing
    // call needed (1 = clean on the first pass).
    G.solidityLastIters = itersUsed;
    G.solidityMaxIter = Math.max(G.solidityMaxIter || 0, itersUsed);
  }
}

// ---------------------------------------------------------------------------
// Probe support: a snapshot of every solid body and the worst signed
// separation between any two of them. Signed separation s for a pair:
//   s > 0  bodies are clear by s metres (vertical or horizontal gap)
//   s < 0  bodies interpenetrate by |s| metres along the least axis
// Zero interpenetration at every sampled point means minGap >= ~0
// (a -0.5 m tolerance absorbs one substep of numerical jitter).
// Exposed to probes as window.__game.soliditySnapshot() (game.js).
// ---------------------------------------------------------------------------
export function soliditySnapshot(G) {
  const bodies = solidBodies(G);
  let minGap = Infinity, worst = null, checked = 0, violations = 0;
  for (let i = 0; i < bodies.length; i++) {
    for (let j = i + 1; j < bodies.length; j++) {
      const A = bodies[i], B = bodies[j];
      // Same parent-piece exclusion as the resolution loop above.
      if ((A.kind === 'carrier' && B.kind === 'piece' && B.ref.parentCarrier === A.ref) ||
          (B.kind === 'carrier' && A.kind === 'piece' && A.ref.parentCarrier === B.ref)) continue;
      // v1.6.0 S2: sub-boxes of the same piece overlap by construction.
      if (A.ref === B.ref) continue;
      const dy = B.y - A.y;
      const vHalf = A.halfH + B.halfH;
      const vGap = Math.abs(dy) - vHalf;
      let gap;
      if (vGap >= 0) {
        gap = vGap;
      } else {
        const sat = satOverlap(A, B);
        gap = sat.separated ? sat.gap : -Math.min(sat.depth, vHalf - Math.abs(dy));
      }
      // v1.7.2 (sinking solidity): the STACK check. The box gap above
      // treats two stacked wrecks as interpenetrated — the boxes
      // overlap (a 70 m vertical band for two carriers) even when the
      // hulls are correctly resting on each other. When the box gap is
      // negative, measure the SURFACE gap instead: the upper body's
      // VISUAL lowest hull point (see _visualLowOff; the box bottom is
      // in empty space ~13 m below the hull at small list) against the
      // lower body's top surface (deck for a carrier, box top for a
      // piece) at the upper body's centre. A surface gap >= -0.5 m is
      // a stack (a rest, not a violation) and replaces the box gap; a
      // more negative surface gap is a real interpenetration and the
      // box gap stands. Known approximation: the lower carrier's top
      // is the deck, not the island wedge (see deckTopAt) — a stack
      // over the island reads up to ~28 m too generous. The forced-case
      // probe measures the visual gap alongside this number.
      if (gap < -0.5) {
        const U = A.y >= B.y ? A : B, L = U === A ? B : A;
        // v1.7.2 (true sinking/rest): the VISUAL lowest point, not the
        // box bottom — a correctly stacked wreck reads as interpenetrated
        // by the box (the corner is in empty space ~13 m below the hull
        // at small list). Falls back to the box when the heightfield is
        // unavailable. Known approximation (unchanged): the lower
        // carrier's top is the deck, not the island wedge.
        const _uLow = (U.ref && typeof U.ref._visualLowOff === 'function') ? U.ref._visualLowOff() : null;
        const uBottom = (_uLow !== null && _uLow !== undefined) ? U.y + _uLow
          : (U.kind === 'carrier'
            ? U.y + U.ref.boxMinOff()
            : U.ref.pieceBoxCorners(_snapBox).minY);
        const lTop = L.kind === 'carrier'
          ? L.ref.deckTopAt(U.x, U.z)
          : L.ref.topAt(U.x, U.z);
        if (Number.isFinite(uBottom) && Number.isFinite(lTop)) {
          const surfaceGap = uBottom - lTop;
          if (surfaceGap >= -0.5) gap = surfaceGap;
        }
      }
      checked++;
      if (gap < minGap) { minGap = gap; worst = { a: A.name, b: B.name, aId: A.id, bId: B.id, gap: +gap.toFixed(2) }; }
      if (gap < -0.5) violations++;
    }
  }
  return {
    t: +G.time.toFixed(1),
    bodies: bodies.map(b => ({
      kind: b.kind, id: b.id, name: b.name, state: b.state,
      x: +b.x.toFixed(1), y: +b.y.toFixed(1), z: +b.z.toFixed(1),
      segLen: b.segLen || null, halfLen: +b.halfLen.toFixed(1), halfH: +b.halfH.toFixed(1), halfBeam: +b.halfBeam.toFixed(1),
      vx: +(b.vel.x || 0).toFixed(1), vy: +(b.vel.y || 0).toFixed(1), vz: +(b.vel.z || 0).toFixed(1),
    })),
    pairsChecked: checked,
    minGap: minGap === Infinity ? null : +minGap.toFixed(2),
    violations,
    worst,
  };
}
