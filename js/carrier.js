// carrier.js — SHIELD helicarrier: GLB load/normalise, per-zone damage model,
// lift layer, gravity freefall, multi-piece breakup, sinking.
// Scale: 1 unit = 1 m. Helicarrier normalised to 333 m (Pandora), bow -Z
// (the Hurricane convention: heading 0 = -Z, forward = (sin h, 0, -cos h),
// mesh yaw = -heading).
// v1.4.0: the model is Nicholas's STL (Helicarrier_-_Full_Model, Printables
// "roboticide", CC BY-NC 4.0), decimated 169,723 -> 35,667 tris and
// meshopt-compressed, pre-normalised in the GLB itself (333 m, centred,
// bow -Z) — so normalizeHelicarrier() measures, it does not rescale or
// rotate. The STL replaces the old patch-up approach: its sculpted hull
// IS the hull (no inner core loft), its four fan discs ARE the rotors
// (they spin in place), its island IS the tower (a wedge rising to the
// stern). The deck is SLOPED (bow -4.65 m, stern +0.86 m) — see
// DECK_PROFILE and deckLocalYAt(). The deck carries the Ford flight-deck
// texture (assets/ASSETS.md). A centreline trench (x -12..+5,
// z -115..+6) is closed by an infill strip in buildCarrierDetail().
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
// Models are embedded as base64 JS modules (Pandora-style) because the
// GitHub snapshot-push route only accepts UTF-8 text files — no binary .glb
// files are shipped. See assets/ASSETS.md.
import { floorY, floorSlope } from './sea.js?v=19151'; // v1.7.2 uneven seabed: wrecks rest on the LOCAL floor floorY(x, z), not a flat constant
import { HELICARRIER_B64 } from '../assets/helicarrier.b64.js?v=19151';
import { HELIBATTLESHIP_B64 } from '../assets/helibattleship.b64.js?v=19151';
import { FA18_B64 } from '../assets/fa18.b64.js?v=19151';
import { VENTRAL_MOUNT_Z, VENTRAL_TRAIN_Y, VENTRAL_PIVOT, VENTRAL_MUZZLE, RAILGUN_RELOAD, RAILGUN_DMG, HB_RAILGUN_DMG, HB_TURRET_RELOAD } from './railgun.js?v=19151'; // v1.7.7: ventral turret geometry (cycle-safe: railgun.js imports THREE only)

// v1.7.1: the seabed moved from -90 m to -250 m. Every sink duration
// in the game was tuned against the -90 m floor, and every sink curve
// is quadratic in normalised time — so an unchanged duration over a
// deeper drop would sink the wreck FASTER. That is not what was asked
// for: the sink SPEEDS stay exactly as designed and only the time to
// the floor grows. sinkDurScale() is the whole fix: at the moment a
// carrier or piece enters its deep sink, multiply its duration by
// dropNew/dropOld (both drops from the same live attitude, dropOld
// recomputed against the legacy -90 m floor), which preserves the max
// descent rate (2*drop/duration) exactly. LEGACY_FLOOR_Y is the
// reference the old durations were tuned against — it is not a second
// floor and nothing rests on it.
// v1.7.2: the floor is uneven now, so the "old" drop is recomputed
// against the LOCAL floor at the rest position (floorAtRest), not a
// flat constant: restYOld = restY - (floorAtRest - LEGACY_FLOOR_Y).
// A shallow shelf means a shorter sink at the same rate; a deep
// means a longer one.
const LEGACY_FLOOR_Y = -90;
function sinkDurScale(startY, restY, floorAtRest) {
  const dropNew = Math.max(55, startY - restY + 5);
  const restYOld = restY - (floorAtRest - LEGACY_FLOOR_Y);
  const dropOld = Math.max(55, startY - restYOld + 5);
  return dropNew / dropOld;
}

export const CARRIER_LEN = 333;
export const GRAV = 9.81;
// v1.7.2: +20% zone health (Nicholas: carriers last slightly longer
// and fragment slightly less). Before -> after: pod 100 -> 120,
// reactor 150 -> 180, magazine 120 -> 150, bridge 100 -> 120,
// deck 120 -> 150, engines 150 -> 180; maxHp 1040 -> 1260.
// (Magazine and deck are +25%, not +20% — 150, not 144 — so the
// total is 1260, not 1040*1.2=1248. The R11 gate threshold
// (pod x 0.5 = 60 hp) is unaffected.)
// Railgun hits to kill: reactor 4 -> 5 (4x40=160 < 180; the <45 hp
// 20% early-detonation rule now bites on the 4th hit instead of the
// 3rd), magazine 3 -> 4, engines 4 -> 5, pod 3 -> 3 (120 dmg = 120 hp
// exactly — the pod's margin is in fires/bombs/collisions instead).
// Weapon damage is UNCHANGED (railgun 40/hit, bombs 30, rockets as
// before). All hpFrac gates (R11 0.35, structural fall 0.12, magazine
// 0.5) are relative, so they are unaffected; the one absolute rule
// (reactor < 45 hp) is noted above.
const ZONE_HP = { pod: 120, reactor: 180, magazine: 150, bridge: 120, deck: 150, engines: 180 };
// v1.4.0 (items 2+4): fire HP drain, HP/s at full intensity (a new fire
// starts at intensity 0.5 and ramps 0.05/s to 1.0). Was 2.0 — at 2.0 a
// reactor fire finished off what 2–4 centre-deck bomb hits started in
// ~9/10 strike flights, so a single flight killed a carrier at hpFrac
// ~0.85 and 4v4 rounds ran only 269–582 game s. At 1.2 the fire still
// matters (~55–80 HP over a flight) but the reactor usually survives
// the first flight, so carriers take ~1.5 flights to kill and rounds
// run longer without touching bomb damage (30) or any zone HP.
const FIRE_DRAIN_RATE = 1.2;
// v1.7.5: fire height (flame-column height, metres) by zone — a
// reactor fire stands taller than a pod fire, and the column grows as
// the fire matures (intensity x burn fraction). Own numbers, measured
// in probes; the heights are the visible column, not the damage.
// v1.7.5: fire adjacency — which zones a fire can spread to. From the
// ship's layout (zoneAt): magazine is the bow, engines the stern,
// bridge the stern-starboard island, reactor the centre, deck the
// spine touching everything. Pod adjacency is computed at runtime
// from the pod's own position (bow pods -> magazine, stern pods ->
// engines/bridge), so it never depends on template pod order.
const FIRE_HEIGHT = { reactor: 26, magazine: 22, engines: 16, deck: 14, bridge: 12, pod: 10 };
const FIRE_ADJ = {
  magazine: ['reactor', 'deck'], reactor: ['magazine', 'engines', 'deck'],
  engines: ['reactor', 'bridge', 'deck'], bridge: ['engines', 'deck'],
  deck: ['magazine', 'reactor', 'engines', 'bridge'],
};
// v1.4.0 flight physics — mass-grounded, from
// goals/helicarriers-at-sea-game/hidden_files/v14-physics-spec.md.
// Design mass 120,000 t (Nimitz 97–104 kt + 15–25% for lift pods and
// the in-air hull backbone); weight 1,177 MN. Max lift thrust 1.45 x W
// (hover at 69%) so one pod lost is survivable (0.75 x 1.45 = 1.09 W)
// and two lost cannot hold altitude (0.50 x 1.45 = 0.73 W). The lift
// system is fictional high-thrust ducted fans — momentum theory would
// demand ~325 m/s induced velocity and 380 GW, so thrust is specified,
// not derived. Inertias from Pandora's inertias() formula (m = 120e6,
// L = 333, span = 68): pitch 1.11e12, yaw 1.16e12, roll 2.31e10 kg m^2.
// Lever arms are measured from template.podLocals at construction
// (mean |z| 65.1 m, mean |x| 58.2 m — both >20% off the spec's nominal
// 90/42 m, so the angular accels below are RE-DERIVED from the measured
// levers, not the spec table: pitch 0.0173 rad/s^2, yaw 0.0148 rad/s^2).
// A ~3x gameplay compression vs a strict thrust model is inside the
// spool numbers (a real 120,000 t ship would take minutes to reach
// flank speed); do not "correct" it silently in either direction.
export const PHYSICS = {
  MASS: 120_000_000, // kg
  WEIGHT: 120_000_000 * 9.81, // N
  T_LIFT_MAX_RATIO: 1.45, // max lift thrust / weight
  THROTTLE_HOVER: 1 / 1.45, // 0.69 — throttle fraction that hovers
  INERTIA_PITCH: 120_000_000 * 333 * 333 / 12, // 1.11e12 kg m^2
  INERTIA_YAW: 120_000_000 * (68 * 68 + 333 * 333) / 12, // 1.16e12
  INERTIA_ROLL: 0.5 * 120_000_000 * 68 * 68 / 12, // 2.31e10
  ROTOR_SPOOL_TAU: 6, // s — a 38 m fan does not spool in under a second
  SPOOL_UP: 0.45, // m/s^2 ordered-speed slew up (was 6)
  SPOOL_DOWN: 0.60, // m/s^2 ordered-speed slew down, reverse thrust (was 10)
  TAU_SPEED: 4.0, // s — forward speed chases the ordered speed
  TURN_LOSS: 0.15, // ordered-speed bleed in a turn (was 0.33)
  OMEGA_MAX: 0.09, // rad/s (5.2 deg/s) rudder-authority turn cap
  BANK_MAX: 10 * Math.PI / 180, // rad — deck/crew limit, bank is the RESULT of turn rate
  TAU_YAW: 6.0, // s — headingRate chases the bank-limited command
  TAU_ROLL: 1.5, // s — bank chases the coordinated-turn value
  RUDDER_SLEW: 8, // deg/s (was 40) — hard-over to hard-over in 8.8 s
  PITCH_MAX: 0.21, // rad, +-12 deg — unchanged
  PITCH_RATE_MAX: 0.06, // rad/s (3.4 deg/s) — reached at PITCH_ACCEL
  CLIMB_MAX: 10, // m/s — climb is thrust-authority limited
  // v1.6.7: was 6 — a 333 m ship with 45% thrust margin climbing at
  // 3.6 m/s full-throttle (measured v167-climb: 3.36 m/s at thr 1.0,
  // 2.28 at 0.9, 1.2 at 0.8, 0.65 at 0.75) felt broken — 56 s to gain
  // 200 m. 10 m/s caps the new full-throttle climb (8.1) with room
  // for pitch to add a little on top; pitch-only values do not move
  // (1.25 m/s at hover, ~4 m/s at 16 m/s forward — both under the old
  // cap already), so pitch feel is unchanged.
  // v1.4.2 throttle linearity ABOVE hover: the throttle term alone
  // spans (0-1)*8 = -8..+3.6 m/s, so the climb sum is clamped to -8
  // below (not -6) — clamping at -6 saturated the bottom ~17% of the
  // slider (throttle 0.05-0.15 all gave -6.00 m/s, probed
  // v142-throttle-climb). Equal 10% slider steps now give equal
  // 1.16 m/s climb steps over the whole range; hover (0.69) and
  // full-throttle climb (+3.6) are unchanged, and pitch-only descent
  // is still capped at -6 by the pitch term's own clamp. Max descent
  // via throttle is now -8 m/s.
  // v1.6.2: the note above is the ABOVE-hover half only. BELOW hover
  // the throttle term is no longer a velocity at all — it is the
  // acceleration a = -g*(1 - liftThrust) + drag (see the alive
  // branch), uncapped, so there is no -8 floor on a gravity descent.
  // The -8 clamp survives only as the pitch-down bound in controlled
  // flight.
  CLIMB_MAX_DN: 8, // m/s — descent authority (throttle term's natural floor)
  TAU_VY: 3.0, // s — vertical speed chases the climb command
  // v1.6.7: was 5.0 — with the 6 s rotor spool the climb took ~15-20 s
  // to develop after a full-throttle step (measured v167-climb RESP).
  // Controlled flight only: the gravity-descent and falling branches
  // integrate acceleration directly, so freefall recovery numbers are
  // untouched by this change.
  ALT_HOLD_CAP_UP: 8, ALT_HOLD_CAP_DN: -5, // m/s (was +15/-10, hold-up was 6)
  // v1.6.7: hold-up 6 -> 8 so a target-altitude climb keeps pace with
  // the new throttle climb instead of being the slowest way up.
  LIFT_HOVER: 1 / 1.45, // 0.69 — hover threshold, re-anchored from 0.60
  THROTTLE_CLIMB: 18, // m/s climb per unit lift excess over hover (throttle)
  // v1.6.7: was 8 — full-throttle steady climb was (1.45-1)*8 = 3.6 m/s
  // (measured 3.36). At 18 it is 8.1 m/s: a 120,000 t ship with 45%
  // thrust margin climbing like a heavy helicopter (8-12 m/s), and
  // equal 10% throttle steps still give equal climb steps (2.6 m/s
  // each). Hover is unchanged: at 0.69 the excess is 0, so vy = 0.
  // The spool tau (6 s) and T_LIFT_MAX_RATIO (1.45) are untouched, so
  // the freefall recovery figures (350 m immediate FULL ramp recovers)
  // are unchanged — recovery runs in the gravity-descent branch, not here.
  // v1.4.2 freefall — real physics (Nicholas 2026-11-26; supersedes spec
  // §8's "do not fix it from the mass", which capped the fall at a
  // 40-70 m/s terminal with a tau=2.5 s chase and gave ~27 m/s^2
  // initial acceleration — 2.75g, impossible in freefall).
  FALL_RHO: 1.225, // kg/m^3, sea-level air
  FALL_CD: 1.0, // flat plate
  FALL_A_PLAN: 333 * 68, // m^2, planform flat
  FALL_A_BOW: 68 * 35, // m^2, bow face (hull depth 35 m, estimate)
  FALL_A_SIDE: 333 * 35, // m^2, side face
};
// v1.8.1: the detonation energy gate is SPLIT — one gate per fate, so
// the two are no longer the same number. A detonation's energy is
// _breakEnergy('detonation') (severity x speed x altitude x attitude
// x 1.3 x reactor/magazine multiplier; ordinary battle-damage kills
// measure 2.9-4.4, high-speed collision detonations 7.7-9.1 — a clean
// gap, measured in the v1.8.1 37-kill baseline, v181-outcome-BASE.json).
//   DETONATION_MIDAIR_GATE (5.0): a detonation in the air below this
//   energy kills the ship but does NOT shatter her — she falls whole
//   and the water-impact ladder decides her fate. Only genuinely
//   catastrophic energy (high-speed collisions, E >= 5.0 — the cut
//   ladder's 3-cut step) shatters in the air. Was 1.8, the shared
//   gate, which made every ordinary reactor/magazine kill (E 2.9-3.4)
//   break up at cruise altitude (~550 m).
//   DETONATION_FLOATING_GATE (1.8, UNCHANGED): a detonation on a
//   carrier already sinking at the surface below this energy stays
//   silent — she keeps sinking whole; at or above it she breaks up
//   AT the surface. Raising it with the mid-air gate would have
//   silenced the v1.8.0 float-then-break-up cook-offs (which fire at
//   E ~4.3-4.5, above 1.8 and below 5.0 — floating is a different
//   fate from falling, so it keeps its own gate). The two gates are
//   also split BY STATE in detonate(): the mid-air gate applies
//   only when the ship is in the air (alive/falling); a sinking
//   ship that passes the floating gate goes straight to breakUp.
//   Applying the mid-air gate to a sinking ship swallowed the
//   float cook-offs (startFall is a no-op when not 'alive') —
//   found by the v181 repro (V1/F1/F2) and fixed the same day.
// v1.9.13 (Nicholas, 16 Dec: "change the maximum breakup extent to
// 3 pieces and further reduce fragmentation" + "keep the physics
// rules and regulations enforced"): the mid-air gate rises 5.0 ->
// 5.8. Measured v1.9.12 protocol energies: ordinary magazine kills
// fall whole already, reactor kills measure E ~5.5 (they were the
// last ordinary kill shattering in the air, 3-4 pieces), collision
// detonations E 6.8-8.5, fire cook-offs E 6.0-7.6. At 5.8 a reactor
// detonation kills her and she falls whole — the water ladder
// decides (partial break, two pieces) — while collision/fire
// violence still breaks her in the air. The island/pod shear gates
// read this same constant, so assembly shear rises with it: only a
// blast that can shatter the hull in the air shears assemblies off.
export const DETONATION_MIDAIR_GATE = 5.8;
// v1.9.13 hard cap (supersedes the 11 Dec 4-piece cap): maximum
// breakup extent is 3 BIG pieces — hull sections + detached
// assemblies (island/pod/turret) together, both ship types, every
// kill type, including pieces shed before the breakup (descent/fall
// tear-offs) and a crippled core's second breakup. Enforced by the
// existing budget mechanism at every spawn path: hull-section
// budget + tear-off budget in breakUp(), live budget in
// _pulveriseSegment(), and a reserve guard in _tryTearOff().
// Small debris (deck slabs, peel strips, remnants) is not a big
// piece and stays unbudgeted, as before.
export const MAX_BIG_PIECES = 3;
// v1.9.12: floating gate 1.8 -> 3.2 (Nicholas: reduce fragmentation
// rates, physics-rooted). A cook-off on a floating wreck now needs
// detonation-class energy to break her at the surface; weaker
// cook-offs stay silent and she sinks whole. The v1.8.0 float
// cook-offs measured E ~4.3-4.5, so a hot magazine/reactor fire
// still breaks her — a marginal one no longer does.
// v1.9.13: 3.2 -> 3.8, same direction. The v1.9.12 protocol's
// floating reactor cook-offs measured E ~4.0-4.1 and still break
// her at the surface (into two pieces now — see the cut ladder);
// a weaker cook-off than that stays silent and she sinks whole.
export const DETONATION_FLOATING_GATE = 3.8;
// v1.8.1 (bedding-in): a floor-resting wreck beds into the sediment
// after her face and heading have converged — the lowest corner sinks
// until the highest corner reads flush (excess 0). BED_MAX_M is the
// hard cap on the additional embed beyond the standard 1.5 m snap.
// v1.8.1 set it to 12 m (the worst measured bridging excess then was
// 9.4 m). v1.8.2 (extreme seabed): the steeper terrain needs more —
// the corners protocol on the new seabed measured a 193 m segment
// that bedded the full 12 m and still bridged 7.8 m (it needed
// ~20 m), so the cap is 20 m. A 40-68 m tall section can still never
// vanish (20 m < half its height), and the cap only binds for large
// bridging pieces — a small piece beds only what its own excess
// needs. BED_RATE_M_S is the sink rate — slow and heavy, like the
// 0.05 rad/s settle ease.
export const BED_MAX_M = 20;
export const BED_RATE_M_S = 0.5;
// v1.9.1 (rest attitude): a wrecked ship or piece never settles
// steeply tilted — Nicholas, 2026-12-09. The v1.8.1 rest target was
// the least-squares seabed plane under the piece's footprint, which
// is right on gentle ground but on the v1.8.2 extreme seabed a piece
// can land on a 22-41 deg mountainside and follow the fit there
// forever (faceDot 0.9999, tilt constant over 180 game-s — probed
// v191-rest: a 143 m segment at 40.8 deg, four turrets at 22-41 deg,
// all 'rested'). REST_SLOPE_CAP is the steepest rest plane a wreck
// follows: 10 deg from level — inside the v1.7.4 "flat" standard
// (axis-from-vertical median ~7.6 deg). Steeper ground is levelled
// against (the target normal is rotated back toward world-up to the
// cap) and the wreck slides slowly down-slope until the ground under
// her is within the cap, instead of bridging over it: a level 190 m
// section on a 40 deg slope would otherwise stand ~120 m in the air
// at her uphill end. REST_SLIDE_MAX_M_S is the creep speed — slow
// and heavy, proportional to the excess slope.
export const REST_SLOPE_CAP = 10 * Math.PI / 180;
export const REST_SLIDE_MAX_M_S = 5;
// v1.8.2 (draft / waterline): a whole carrier that reaches the surface
// gently floats at her DRAFT — hull partially submerged — instead of
// perching on her keel (the v1.8.2 draft2 probe: during the whole
// float window the keel sat 0.6 m ABOVE the sea on average and the
// deck 43.8 m above it). CARRIER_DRAFT_M is the keel submersion at
// equilibrium, derived from displacement, not picked: the ship masses
// 120,000 t (PHYSICS.MASS), so she displaces ~117,000 m³ of seawater
// (1.025 t/m³); the model's waterplane is ~333 m × ~55 m mean beam ×
// ~0.8 planform ≈ 14,600 m², and with a below-waterline block
// coefficient of ~0.65 the submerged depth is 117,000 / (14,600 ×
// 0.65) ≈ 12 m — the same figure a real 333 m supercarrier draws
// (~12 m). At that draft the broad hull bottom (local −20) sits
// essentially at the waterline and the keel fin / lift pods (local
// −33.5) are 12 m under, as a real floating ship sits. The float
// origin is therefore seaH + 21.5 m (33.5 − 12).
export const CARRIER_DRAFT_M = 12;
// v1.9.0 (draft / waterline, further fix): the LEVEL lowest offset of
// the hull — the keel fin / lift pods sit 33.64 m below the origin at
// zero roll/pitch, measured by the v190 draft probes for BOTH ship
// types (helibattleship levelLowOff −33.64, helicarrier −33.64 — the
// battleship reuses the carrier hull bottom). The v1.8.2 _draftY used
// the LIVE lowest offset at water contact, so a pitched/rolled arrival
// (pitch 0.058 dips a keel tip ~10 m) settled the ship to a waterline
// computed for that attitude: the lowest point reached ~12 m under
// but the HULL (broad bottom, centreline keel) sat ~6 m high, and the
// settled plateau measured only ~10.5 m by the lowest point. The draft
// equilibrium is a property of the ship, not of her arrival attitude:
// _draftY is now computed from this level offset, so the broad hull
// bottom sits at the waterline and the centreline keel at the design
// draft whatever the arrival attitude. DRAFT_SETTLE_S is the ease
// from the contact altitude to that waterline: 1 s (was 3 s) — the
// v190 draft probes showed the 3 s ease left the mean keel submersion
// at 7.65 m (heli) / 9.27 m (BB) over the 5-9 s float window, because
// the ship spent most of the window still easing down. A ship arrives
// at the water at −10 to −100 m/s, so a 1 s settle (peak ~18-35 m/s
// into the water) is a buoyancy catch, not a pop.
export const CARRIER_LEVEL_LOW_OFF = -33.64;
export const DRAFT_SETTLE_S = 1;
// v1.4.2 freefall model (see PHYSICS.FALL_*): gravity g = 9.81 m/s^2
// exactly — a freefalling body starting from rest cannot accelerate
// faster than g (drag only slows it). Drag is the drag equation,
// F = 1/2*rho*Cd*A*v^2; terminal velocity vt = sqrt(2*m*g/(rho*Cd*A))
// = 291 m/s flat, so from game altitudes (<=600 m) the ship is still
// accelerating at impact: 350 m in 8.5 s at 81 m/s, 600 m in 11.2 s
// at 105 m/s (probed before/after, v142-fall-before/after.json).
// Attitude changes the projected area (flat vs nose-down). Rotors at
// zero throttle are STOPPED, not windmilling: a windmilling rotor would
// autorotate a helicopter down at ~10 m/s, but these are ducted fans
// with the drive cut — the pods are dead weight in the fall, so hull
// drag alone governs (no rotor-drag term). Lift thrust, when the fans
// are spooled back up, offsets weight directly:
// a = -g*(1 - liftThrust) + a_drag.
// v1.4.2: projected area (m^2) of a 333 m hull at pitch/roll (radians).
function fallProjectedArea(pitch, roll) {
  return PHYSICS.FALL_A_PLAN * Math.abs(Math.cos(pitch)) * Math.abs(Math.cos(roll))
    + PHYSICS.FALL_A_BOW * Math.abs(Math.sin(pitch))
    + PHYSICS.FALL_A_SIDE * Math.abs(Math.sin(roll));
}
// v1.4.2: drag acceleration (m/s^2, signed — always opposes the motion)
// for a body moving at vy (m/s) presenting area (m^2) with mass (kg):
// a_drag = -(1/2*rho*Cd*A/m) * vy*|vy|.
function fallDragAccel(vy, area, mass) {
  const k = 0.5 * PHYSICS.FALL_RHO * PHYSICS.FALL_CD * area / mass;
  return -k * vy * Math.abs(vy);
}
// v1.4.0: pitch limits now live in PHYSICS above (PITCH_MAX 0.21 rad,
// PITCH_RATE_MAX 0.06 rad/s, accel from the measured pod levers). The
// old 0.5 rad/s pitch rate (12 deg in 0.42 s) is gone — it was the
// single most weightless-feeling number in the pitch path.
const ALT_FLOOR = 150;
const ALT_CEIL = 5000; // v1.6.7: was 600, then 2100 — Nicholas raised the ceiling to 5000 m (29 Nov ~19:44 SGT). The start-altitude picker still tops out at 2000 m; the ceiling is the maximum flyable altitude, with the hard y-cap 200 m above it.

let _loader = null;
function loader() {
  if (!_loader) { _loader = new GLTFLoader(); _loader.setMeshoptDecoder(MeshoptDecoder); }
  return _loader;
}

// v1.4.0: the STL model needs no hides — there are no bad slabs, no
// flat rotor discs, no interior shells to retire. Its fans (rotorSpin_*)
// are real multi-blade rotors and must stay visible; its hull is a
// closed sculpted shell. The only job here is the v1.2.1 solidity
// backstop: every shell renders double-sided, so an open shell never
// vanishes from its back face and no see-through path opens.
function hideBadSlabs(obj) {
  obj.traverse(o => {
    if (o.isMesh && o.name.startsWith('deck_top')) {
      o.material.polygonOffset = true; o.material.polygonOffsetFactor = -2;
    }
    if (o.isMesh && o.material) o.material.side = THREE.DoubleSide;
  });
}

// v1.4.0 — deck profile of the STL model, measured by the converter
// (/tmp/stl-convert/meta.json): the flight deck is flat at the bow,
// ramps up, and is flat at the stern. Centreline heights (game Y):
// bow -4.65 (STL Z 47) for z <= -38, linear ramp to stern +0.86
// (STL Z 52) over z -38..+6, flat +0.86 above. Jets, markings, fires
// and scorches all sit on deckLocalYAt(lz), not on one flat height.
const DECK_PROFILE = { bowY: -4.65, sternY: 0.86, rampZ0: -38, rampZ1: 6 };
function deckLocalYAt(lz, shipType) {
  // v1.9.0: the HELIBATTLESHIP deck is the same hull re-finished as a
  // battleship teak deck — flat -3.69 forward, flat +1.86 aft, with the
  // step between z 22 and 26 (measured by raycast on the model; the
  // helicarrier's -4.65 ramp to +0.86 over -38..+6 does not apply).
  if (shipType === 'helibattleship') return lz <= 24 ? -3.69 : 1.86;
  const { bowY, sternY, rampZ0, rampZ1 } = DECK_PROFILE;
  if (lz <= rampZ0) return bowY;
  if (lz >= rampZ1) return sternY;
  return bowY + (sternY - bowY) * (lz - rampZ0) / (rampZ1 - rampZ0);
}
// v1.9.0: centreline superstructure block for the turret clearance
// test (measured on the model: island meshes incl. Phalanx, x ±10.9,
// y -4.2..23.6, z -30..77.1). A turret firing across it must hold
// fire — same rule as the ventral gun's hull clearance.
export const HB_SUPERSTRUCTURE_BOX = { x: 10.9, yLo: -4.2, yHi: 23.6, zLo: -30, zHi: 77.1 };
// v1.9.0: HELIBATTLESHIP turret solid boxes (measured world boxes
// minus the barrels: plinth + barbette + housing + glacis + roof).
// A firing barrel must clear every OTHER turret's box, not just the
// superstructure — T2 superfires over T1 with 3.13 m to spare, and
// the box test must reproduce that clear (barrel underside 8.34 vs
// T1 roof top 5.21) while blocking a level aft shot into T2.
const HB_TURRET_SOLID = [
  { x: 9.9, yLo: -4.3, yHi: 5.8, zLo: -129.4, zHi: -110.6 }, // T1
  { x: 9.9, yLo: -4.3, yHi: 11.8, zLo: -83.4, zHi: -64.6 },  // T2
  { x: 9.9, yLo: 1.3, yHi: 11.4, zLo: 118.6, zHi: 137.4 },   // T3
  { x: 9.9, yLo: 1.3, yHi: 17.4, zLo: 86.6, zHi: 105.4 },    // T4
];
// v1.9.0: HELIBATTLESHIP turret stations (measured on the model:
// turret group origins at (0, 0, z); barrel centreline heights are
// the elev-group pivots; the forward pair fires -z, the aft pair +z).
export const HB_TURRET_STATIONS = [
  { name: 'turret_main1', z: -120, barrelY: 3, fwd: true },   // T1 forward
  { name: 'turret_main2', z: -74, barrelY: 9, fwd: true },   // T2 forward, superfiring over T1
  { name: 'turret_main3', z: 128, barrelY: 8.5, fwd: false }, // T3 aft
  { name: 'turret_main4', z: 96, barrelY: 14.5, fwd: false }, // T4 aft, superfiring over T3
];
// v1.9.0: HELIBATTLESHIP mass — 120,000 t hull + 16,000 t added:
// 4 triple turrets 4 x 1,700 t = 6,800 t, 12 VLS pods 12 x 100 t =
// 1,200 t, armour (deck-edge belt, deck armour, turret faces,
// conning tower) 8,000 t. The pre-v1.9.0 ~8,300 t estimate was
// turrets + light belt before Nicholas's extra-armour direction
// (2026-12-09: "more armour and hence more powerful rotors, but
// movements are slower in response and momentum is greater") —
// the armour line is the increment that direction added.
export const HB_MASS_KG = 136_000_000;
// v1.9.0: HELIBATTLESHIP lift capacity — the uprated rotors. The
// fans must lift 136,000 t of ship, so thrust is scaled 136/120 =
// 1.1333x the helicarrier's: hover throttle stays 1/1.45 = 0.69 at
// full health, max lift 1.45x weight, one pod lost 1.09x — the same
// margins as the helicarrier, on a heavier ship.
export const HB_LIFT_KG = 136_000_000;
// v1.9.0: HELIBATTLESHIP draft at equilibrium (same displacement
// derivation as CARRIER_DRAFT_M: 136,000 t -> ~132,700 m^3; same
// waterplane 14,600 m^2 and block coefficient 0.65 -> ~14.0 m).
export const HB_DRAFT_M = 14.0;
// v1.9.0: HELIBATTLESHIP physics profile — slower response, greater
// momentum (Nicholas 2026-12-09). Every value is per-ship, read off
// the carrier in driveCarrierPhysics / the alive branch; the
// helicarrier keeps the PHYSICS constants exactly (see the
// constructor assignments). Spool 10 s (heli 6): the bigger fans
// take longer to spin up, so lift develops more slowly — including
// in a freefall recovery, where the spool is the recovery. Turn
// 0.055 rad/s = 3.15 deg/s (heli 0.09 = 5.2 deg/s) with a 9 s yaw
// lag (heli 6 s) and a 2.5 s bank lag (heli 1.5 s): wider, lazier
// turns. Rudder 5 deg/s (heli 8). Pitch 0.035 rad/s = 2.0 deg/s
// (heli 0.06 = 3.4 deg/s) with pitch/yaw accel derated 0.6x.
// Speed: ordered-speed slew 0.30/0.40 m/s^2 (heli 0.45/0.60) and a
// 7 s speed lag (heli 4 s) — she is slower to get going, slower to
// stop, and carries her way through a turn. Vertical speed chases
// the climb command with tau 5 s (heli 3 s).
export const HB_SPOOL_TAU = 10;
export const HB_OMEGA_MAX = 0.055;
export const HB_TAU_YAW = 9;
export const HB_TAU_ROLL = 2.5;
export const HB_RUDDER_SLEW = 5;
export const HB_PITCH_RATE_MAX = 0.035;
export const HB_PITCH_RESPONSE = 0.6;
export const HB_TAU_SPEED = 7;
export const HB_SPOOL_UP = 0.30;
export const HB_SPOOL_DOWN = 0.40;
export const HB_TAU_VY = 5;
// v1.9.0: per-turret HP — same as a lift pod (120): 3 railgun hits
// (40) to silence one.
export const HB_TURRET_HP = 120;
// Landable deck half-width by local z (the deck narrows to a point at
// bow and stern; the textured strip is |x| <= 38). Hull half-widths
// measured from the STL (meta.json stations), capped at the strip.
const DECK_WIDTH_STATIONS = [
  [-166, 15], [-140, 19], [-120, 23], [-100, 26], [-80, 38], [-60, 38],
  [-40, 38], [-20, 38], [0, 38], [20, 38], [40, 38], [60, 38], [80, 38],
  [100, 38], [120, 38], [140, 38], [166, 34],
];
function deckHalfWidthAt(lz) {
  const st = DECK_WIDTH_STATIONS;
  if (lz <= st[0][0]) return st[0][1];
  if (lz >= st[st.length - 1][0]) return st[st.length - 1][1];
  for (let i = 0; i < st.length - 1; i++) {
    if (lz >= st[i][0] && lz <= st[i + 1][0]) {
      const f = (lz - st[i][0]) / (st[i + 1][0] - st[i][0]);
      return st[i][1] + f * (st[i + 1][1] - st[i][1]);
    }
  }
  return 38;
}

// v1.9.13 Workstream E (Nicholas, 16 Dec: "Fire and smoke and marks
// shouldn't be floating whether fully or partially off the ships.
// They need to originate and be anchored to solid surfaces like the
// real world."): the SOLID top footprint — max |lx| with a real
// surface under it at each station, deck strip AND pod wings AND
// the bow/stern taper. Vertex-sampled on both ship types (same
// hull; probe v1913-dmg-footprint, 16 Dec), rounded down. This is
// NOT deckHalfWidthAt: that table is the landable strip, capped at
// 38, and overstates the bow (23 at z-120 vs 16.5 measured) while
// ignoring the wings (tip |x| 94 at the aft pods). Stern stations
// are tightened past the raw vertex max: the hull side flares
// below the deck edge there, and a flame anchored on that flare
// still reads floating off the deck silhouette from above
// (after-frame crop, 16 Dec). Every damage
// emitter/decal position and extent is clamped/fitted against
// this profile below, so nothing originates or spills off the
// silhouette: a fire front travelling the narrowing hull slides
// inboard with the taper, a decal near an edge shrinks to fit.
const SOLID_WIDTH_STATIONS = [
  [-170, 6], [-160, 11], [-150, 12], [-140, 15], [-130, 17],
  [-120, 16], [-110, 18], [-100, 24], [-90, 28], [-80, 62],
  [-70, 86], [-60, 90], [-50, 88], [-40, 87], [-30, 83],
  [-20, 66], [-10, 54], [0, 48], [10, 37], [20, 39], [30, 39],
  [40, 44], [50, 74], [60, 85], [70, 92], [80, 94], [90, 93],
  [100, 92], [110, 77], [120, 65], [130, 36], [140, 30],
  [150, 24], [160, 18], [170, 6],
];
function solidHalfWidthAt(lz) {
  const st = SOLID_WIDTH_STATIONS;
  if (lz <= st[0][0]) return st[0][1];
  if (lz >= st[st.length - 1][0]) return st[st.length - 1][1];
  for (let i = 0; i < st.length - 1; i++) {
    if (lz >= st[i][0] && lz <= st[i + 1][0]) {
      const f = (lz - st[i][0]) / (st[i + 1][0] - st[i][0]);
      return st[i][1] + f * (st[i + 1][1] - st[i][1]);
    }
  }
  return 38;
}
// Clamp a carrier-local x onto solid surface at station lz, keeping
// `margin` metres of hull outboard of the point.
function clampSolidLx(lx, lz, margin = 0) {
  const w = Math.max(0, solidHalfWidthAt(lz) - margin);
  return Math.max(-w, Math.min(w, lx));
}
// v1.9.13 Workstream E: fit scale for a flat elliptical decal
// (radii rx/rz in plane space, in-plane rotation rot) centred at
// (lx, lz) — the largest scale <= 1 whose rim stays on solid
// surface everywhere (sampled rim, width profile per sample
// station, hull ends at |lz| 165). A decal centred near an edge
// shrinks; it never spills into air.
function dmgFitScale(lx, lz, rx, rz, rot = 0) {
  let s = 1;
  const cr = Math.cos(rot), sr = Math.sin(rot);
  for (let iter = 0; iter < 2; iter++) {
    for (let i = 0; i < 24; i++) {
      const a = (i / 24) * Math.PI * 2;
      const px = rx * Math.cos(a), py = rz * Math.sin(a);
      const dx = px * cr - py * sr, dz = -(px * sr + py * cr);
      const w = solidHalfWidthAt(lz + s * dz) - 1.5;
      if (dx > 0.01) s = Math.min(s, (w - lx) / dx);
      if (dx < -0.01) s = Math.min(s, (-w - lx) / dx);
      if (dz > 0.01) s = Math.min(s, (165 - lz) / dz);
      if (dz < -0.01) s = Math.min(s, (-165 - lz) / dz);
    }
    s = Math.max(0.08, Math.min(1, s));
  }
  return s;
}

// v1.7.2 (true sinking/rest): hull-bottom heightfield for the VISUAL
// rest snap. The physics box (x ±42, keel -34, z ±166) is a
// conservative prism whose corner sits in empty space — the hull bottom
// curves up at the sides and tapers at bow/stern — so snapping the box
// corner to the floor leaves the real hull floating +7..+13 m (measured
// by the sinkrest probe: intact small-list +13.1 m, shelf +7..+9.5 m,
// worst piece +33.2 m on a slope). The heightfield is the real hull
// bottom, measured once from the template group's hull_* meshes by
// upward raycast (the probe's method), on a local grid (x -42..42,
// z -166..166, step 6 m). Only hull_* meshes (the main hull): lift
// pods, rotors, ducts, fans and the side deck (deck_outer) are
// excluded, so their burial when rolled is accepted as crushed
// superstructure (per the sinkrest findings). The rest snap uses the
// visual lowest point (min clearance over the heightfield, per-point
// against the local floor, so slopes are handled), minus 1.5 m burial
// into sediment (Nicholas: slight burial is acceptable; 1.5 m reads as
// clean contact, 0 m risks a hairline gap). The box is kept for
// collision (solidity/stack gate use the box as the envelope) — the
// rest and the collision envelope are different references, and the
// stack gate / snapshot use the visual offset too (see collisions.js).
let _hullBottomField = null; // {x0, z0, dx, dz, nx, nz, data: Float32Array} | null
let _hullBottomFieldFailed = false;
function buildHullBottomField(templateGroup) {
  if (_hullBottomField) return _hullBottomField;
  if (_hullBottomFieldFailed) return null;
  // No template (e.g. a BreakupPiece calling before any Carrier built
  // the field): the field is built at Carrier construction, so by the
  // time any piece rests it exists; until then fall back to the box.
  if (!templateGroup) return null;
  try {
    const meshes = [];
    templateGroup.traverse(o => { if (o.isMesh && o.name.startsWith('hull_')) meshes.push(o); });
    if (!meshes.length) { _hullBottomFieldFailed = true; return null; }
    templateGroup.updateMatrixWorld(true);
    const invM = new THREE.Matrix4().copy(templateGroup.matrixWorld).invert();
    const ray = new THREE.Raycaster();
    ray.far = 300;
    // v1.7.3: x spans ±96, not ±42. The carrier's outboard pylon
    // structures (hull_2/hull_3, out to x=±94.3 and down to y=-31.5)
    // are real hull geometry, and when a piece rolls they swing far
    // below the box/hull bottom — the old ±42 grid never sampled
    // them, so _visualLowOff missed the true lowest point by ~30 m
    // and rolled hull sections buried their pylons 30 m into the
    // seabed (upgap probe: rested hull min gap -31.9/-32.5 m, game
    // gap -1.5). The grid step stays 6 m (33 x 56 = 1848 raycasts,
    // once per page load).
    const x0 = -96, z0 = -166, dx = 6, dz = 6;
    const nx = Math.round((96 - x0) / dx) + 1, nz = Math.round((166 - z0) / dz) + 1;
    const data = new Float32Array(nx * nz);
    data.fill(NaN);
    const oW = new THREE.Vector3(), dW = new THREE.Vector3(), pW = new THREE.Vector3();
    for (let iz = 0; iz < nz; iz++) {
      for (let ix = 0; ix < nx; ix++) {
        const lx = x0 + ix * dx, lz = z0 + iz * dz;
        // Ray in template-local space (up from below the keel); the
        // Raycaster works in world space, so transform by the template
        // matrix (identity for the loaded template, handled generally).
        oW.set(lx, -60, lz).applyMatrix4(templateGroup.matrixWorld);
        dW.set(0, 1, 0).transformDirection(templateGroup.matrixWorld);
        ray.set(oW, dW);
        const hits = ray.intersectObjects(meshes, false);
        if (hits.length) {
          pW.copy(hits[0].point).applyMatrix4(invM);
          data[iz * nx + ix] = pW.y;
        }
      }
    }
    _hullBottomField = { x0, z0, dx, dz, nx, nz, data };
  } catch (e) {
    _hullBottomFieldFailed = true;
    _hullBottomField = null;
  }
  return _hullBottomField;
}

// v1.7.2 (sinking solidity): height of the top face of a local box at a
// world (x, z). A box has 6 faces; the top surface at a point is the face
// whose outward normal has the largest +Y component, evaluated at (x, z)
// on that face's plane. mw is the group's live matrixWorld (rotation +
// translation); centre/half are the box in local space. Faces whose
// normal has n.y < 0.25 do not face up enough to be a top surface and
// are skipped. Returns the world Y of the top surface, or -Infinity if
// no face faces up (near-vertical box — caller falls back to the box
// top). The plane is evaluated without clamping the query into the
// face's footprint: callers only query points inside/near the body's
// footprint (the collision pass checks the XZ overlap first), and the
// extrapolation over a few metres past an edge is the edge height to
// first order.
export function topFaceHeightAt(mw, centre, half, x, z) {
  const e = mw.elements;
  const ax = [e[0], e[1], e[2]], ay = [e[4], e[5], e[6]], az = [e[8], e[9], e[10]];
  const px = e[12], py = e[13], pz = e[14];
  const cx = px + ax[0] * centre.x + ay[0] * centre.y + az[0] * centre.z;
  const cy = py + ax[1] * centre.x + ay[1] * centre.y + az[1] * centre.z;
  const cz = pz + ax[2] * centre.x + ay[2] * centre.y + az[2] * centre.z;
  const axes = [ax, ay, az], halves = [half.x, half.y, half.z];
  let best = -Infinity;
  for (let a = 0; a < 3; a++) {
    for (const s of [1, -1]) {
      const nx = axes[a][0] * s, ny = axes[a][1] * s, nz = axes[a][2] * s;
      if (ny < 0.25) continue;
      const fx = cx + axes[a][0] * s * halves[a];
      const fy = cy + axes[a][1] * s * halves[a];
      const fz = cz + axes[a][2] * s * halves[a];
      const y = fy - (nx * (x - fx) + nz * (z - fz)) / ny;
      if (y > best) best = y;
    }
  }
  return best;
}

// v1.2.0 detail materials (shared across the template's clones).
// Hurricane palette: haze-grey verticals, deck-grey horizontals.
const DM = {
  // v1.4.0: darkened to blend with the Ford deck texture (the old
  // 0x424a52 read as a light grey panel on the near-black deck; the
  // texture's base colour x 0.169 renders near-black under the game
  // lights, so the infill is near-black too).
  deckInfill: new THREE.MeshStandardMaterial({ color: 0x1e2126, roughness: 0.85, metalness: 0.1 }),
  whiteMark: new THREE.MeshStandardMaterial({ color: 0xdfe9f2, roughness: 0.6, metalness: 0.05 }),
  darkMark: new THREE.MeshStandardMaterial({ color: 0x1c2833, roughness: 0.7, metalness: 0.2 }),
  ductDark: new THREE.MeshStandardMaterial({ color: 0x23262a, roughness: 0.7, metalness: 0.4, side: THREE.DoubleSide }),
  lightGrey: new THREE.MeshStandardMaterial({ color: 0x8a9aa8, roughness: 0.6, metalness: 0.3 }),
  // v1.7.9 refinement: the ventral fairing's own material, matched to
  // the hull GLB's material (hull_19: #d0d1ce, roughness 0.55,
  // metalness 0.08, no map — measured by the v179b-tone probe). The
  // shared DM.lightGrey (#8a9aa8, metalness 0.3) is a much darker,
  // bluer grey, which is why the dome read as a dark patch against the
  // hull even after the shape and the junction were smooth — the tone
  // gap, not the geometry, marked where the fairing is. With the
  // hull's own material the dome shades like the hull bottom facets
  // next to it (same base colour, same roughness/metalness, same
  // down-facing light). A dedicated material, not a DM.lightGrey
  // change: the housing, collar, coaming and radar share lightGrey and
  // must keep it. Enemy livery still works — applyEnemyLivery clones
  // the material and sets the colour by mesh NAME (hull_turretFairing
  // -> crimson), so the tint path is untouched.
  fairingHull: new THREE.MeshStandardMaterial({ color: 0xd0d1ce, roughness: 0.55, metalness: 0.08 }),
  hubMetal: new THREE.MeshStandardMaterial({ color: 0x6a6e73, roughness: 0.4, metalness: 0.6 }),
  windowGlow: new THREE.MeshStandardMaterial({ color: 0xffe9a8, emissive: 0xaa7711, emissiveIntensity: 0.9, roughness: 0.4 }),
  redNav: new THREE.MeshStandardMaterial({ color: 0xff4444, emissive: 0xaa1111, emissiveIntensity: 1.2 }),
  greenNav: new THREE.MeshStandardMaterial({ color: 0x44ff66, emissive: 0x11aa33, emissiveIntensity: 1.2 }),
  // v1.3.2: torn section caps — dark scorched steel, so a cut face reads
  // as a broken edge, not a clean light panel.
  capSteel: new THREE.MeshStandardMaterial({ color: 0x33383d, roughness: 0.9, metalness: 0.3, side: THREE.DoubleSide }),
  // v1.6.2: pulverised-remnant steel — a mid grey, flat-shaded, so a
  // tumbling wreck chunk reads as solid steel from every angle. The
  // old capSteel (0x33383d) on a flat tetrahedron read as a black
  // card; this plus real volume is what makes a remnant look like a
  // piece of the carrier instead of a floating black quad.
  remnantSteel: new THREE.MeshStandardMaterial({ color: 0x565d64, roughness: 0.85, metalness: 0.35, flatShading: true, side: THREE.DoubleSide }),
};
function dbox(w, h, d, mat, x, y, z, ry = 0) {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
  m.position.set(x, y, z);
  if (ry) m.rotation.y = ry;
  return m;
}

// v1.4.0 — hull profile of the STL model, for section caps (a torn-off
// piece gets a solid cross-section at each cut). Stations [z, halfWidth,
// centrelineKeelY] measured from the STL by the converter
// (/tmp/stl-convert/meta.json): half-widths are the hull's max per
// z-slice, keel is the CENTRELINE keel (the slice minimum is deeper —
// it catches the pod housings — and would poke a spike below the hull).
// The STL hull is a closed sculpted shell, so there is no inner core
// loft any more: the v1.2.1 slab core this replaced is gone for good.
const HULL_PROFILE_STATIONS = [
  [-160, 15.3, -6.1], [-140, 19.2, -17.2], [-120, 23.4, -18.1],
  [-100, 26.3, -20.4], [-80, 41.9, -22.6], [-60, 42, -29.3],
  [-40, 42, -29.2], [-20, 41.8, -29.0], [0, 42, -28.4],
  [20, 39.4, -27.2], [40, 41, -27.7], [60, 41.8, -28.7],
  [80, 41.9, -29.8], [100, 41.9, -29.8], [120, 41.9, -17.6],
  [140, 42, -5.9], [160, 34.5, -5.9],
];

// v1.3.2 — section caps: a torn-off piece must read as a solid part of
// one ship, not a hollow open shell. Interpolate the hull profile at a
// cut (local z) and cap the cross-section with a solid face.
function hullSectionAt(z) {
  const st = HULL_PROFILE_STATIONS;
  if (z <= st[0][0]) return { w: st[0][1], k: st[0][2] };
  if (z >= st[st.length - 1][0]) return { w: st[st.length - 1][1], k: st[st.length - 1][2] };
  for (let i = 0; i < st.length - 1; i++) {
    if (z >= st[i][0] && z <= st[i + 1][0]) {
      const f = (z - st[i][0]) / (st[i + 1][0] - st[i][0]);
      return { w: st[i][1] + f * (st[i + 1][1] - st[i][1]), k: st[i][2] + f * (st[i + 1][2] - st[i][2]) };
    }
  }
  return { w: 30, k: -20 };
}
// v1.7.9: the ventral fairing's reference surface — the MEASURED rendered
// hull bottom (hull_19, up-raycast on the live carrier, v179-diag2 probe),
// 0.5 m grid over x -7.5..7.5, z -150.5..-133.5. The v1.7.8 pebble used a
// z-only top table (FAIRING_TOP, windowed maximum + 0.5 m embed); its rim
// sat 0.5 m INSIDE the hull, so the surface exited the hull where the
// blend slope was still steep — the junction measured 73-86 deg over most
// of the rim (v179-diag), i.e. the weld line. The v1.7.9 fairing is
// CONFORMAL: its rim lies ON this sampled surface, so the exit is tangent
// by construction (see fairingBottomAt). The 0.5 m embed moves to the top
// cap (fairingCapAt), which is invisible — the solid still overlaps the
// hull by 0.5 m everywhere. The table captures the hull's real facets,
// including the longitudinal rib at x ~-1.4..-0.5 (1.26-3.9 m above the
// surrounding bottom) and the -6.44 shelf at x 5.5..9; the fairing follows
// them, so no NEW line is introduced where the hull itself steps.
const HULL_BOTTOM_TABLE = [[-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063],[-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063],[-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063],[-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063],[-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063],[-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063],[-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063],[-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063],[-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063],[-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063],[-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063],[-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063],[-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063],[-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063],[-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063,-6.063],[-6.436,-6.604,-6.604,-6.604,-6.604,-6.604,-6.604,-6.604,-6.604,-6.604,-6.604,-6.604,-6.604,-6.436,-6.604,-6.604,-6.604,-6.604,-6.604,-6.604,-6.604,-6.604,-6.604,-6.604,-6.604,-6.604,-6.436,-6.436,-6.436,-6.436,-6.436],[-6.436,-7.176,-7.176,-7.176,-7.176,-7.176,-7.176,-7.176,-7.176,-7.176,-7.176,-7.176,-7.176,-6.436,-7.176,-7.176,-7.176,-7.176,-7.176,-7.176,-7.176,-7.176,-7.176,-7.176,-7.176,-7.176,-6.436,-6.436,-6.436,-6.436,-6.436],[-6.436,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-6.436,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-6.436,-6.436,-6.436,-6.436,-6.436],[-6.436,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-6.436,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-6.436,-6.436,-6.436,-6.436,-6.436],[-6.436,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-6.436,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-6.436,-6.436,-6.436,-6.436,-6.436],[-6.436,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-6.436,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-6.436,-6.436,-6.436,-6.436,-6.436],[-6.436,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-6.436,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-6.436,-6.436,-6.436,-6.436,-6.436],[-6.436,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-6.487,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-6.436,-6.436,-6.436,-6.436,-6.436],[-6.436,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-6.541,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-6.436,-6.436,-6.436,-6.436,-6.436],[-6.436,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-6.594,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-7.698,-6.436,-6.436,-6.436,-6.436,-6.436],[-6.436,-7.698,-7.698,-7.698,-8.138,-8.087,-8.036,-7.985,-7.934,-7.883,-7.832,-7.781,-7.73,-6.648,-7.721,-7.721,-7.721,-7.721,-7.721,-7.721,-7.721,-7.721,-7.721,-7.698,-7.698,-7.698,-6.436,-6.436,-6.436,-6.436,-6.436],[-6.436,-7.698,-7.698,-7.698,-8.65,-8.65,-8.65,-8.65,-8.629,-8.578,-8.527,-8.476,-8.425,-6.701,-8.416,-8.416,-8.416,-8.416,-8.416,-8.416,-8.416,-8.416,-8.416,-7.698,-7.698,-7.698,-6.436,-6.436,-6.436,-6.436,-6.436],[-8.592,-8.592,-8.592,-8.592,-9.145,-9.145,-9.145,-9.145,-9.145,-9.145,-9.145,-9.145,-9.119,-6.436,-9.111,-9.111,-9.111,-9.111,-9.111,-9.111,-9.111,-9.111,-9.111,-8.494,-8.275,-8.056,-7.838,-7.619,-7.4,-7.181,-6.436],[-9.23,-9.23,-9.23,-9.23,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-6.436,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-9.23,-9.23,-9.23,-9.23,-9.23,-9.23,-9.23,-9.23],[-9.23,-9.23,-9.23,-9.23,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-6.436,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-9.23,-9.23,-9.23,-9.23,-9.23,-9.23,-9.23,-9.228],[-9.23,-9.23,-9.23,-9.23,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-6.436,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-9.23,-9.23,-9.23,-9.23,-9.23,-9.23,-9.225,-9.216],[-9.23,-9.23,-9.23,-9.23,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-6.436,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-9.23,-9.23,-9.23,-9.23,-9.23,-9.221,-9.212,-9.204],[-9.225,-9.23,-9.23,-9.23,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-6.436,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-9.23,-9.23,-9.23,-9.226,-9.217,-9.209,-9.2,-9.192],[-9.213,-9.221,-9.23,-9.23,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-6.436,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-9.23,-9.23,-9.222,-9.214,-9.205,-9.196,-9.188,-9.179],[-9.2,-9.209,-9.217,-9.226,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-6.436,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-10.333,-9.227,-9.218,-9.21,-9.201,-9.193,-9.184,-9.176,-9.167]];
const HULL_BOTTOM = { x0: -7.5, z0: -150.5, dx: 0.5, dz: 0.5, nx: 31, nz: 35 };
function fairingHullBottomAt(x, z) {
  // Bilinear interpolation of the sampled hull bottom; clamped to the
  // table edges (the fairing footprint + margin stays inside it).
  const t = HULL_BOTTOM;
  let fx = (x - t.x0) / t.dx, fz = (z - t.z0) / t.dz;
  fx = fx < 0 ? 0 : fx > t.nx - 1 ? t.nx - 1 : fx;
  fz = fz < 0 ? 0 : fz > t.nz - 1 ? t.nz - 1 : fz;
  const i0 = Math.min(Math.floor(fx), t.nx - 2), j0 = Math.min(Math.floor(fz), t.nz - 2);
  const ax = fx - i0, az = fz - j0;
  const r0 = HULL_BOTTOM_TABLE[j0], r1 = HULL_BOTTOM_TABLE[j0 + 1];
  const v00 = r0[i0], v10 = r0[i0 + 1], v01 = r1[i0], v11 = r1[i0 + 1];
  return (v00 * (1 - ax) + v10 * ax) * (1 - az) + (v01 * (1 - ax) + v11 * ax) * az;
}
// v1.7.9: the fairing's footprint — an ellipse centred on the pivot
// (0, -142), semi-axes 7 m (x) by 8 m (z): forward tip (0, -150), aft tip
// (0, -134). Inside the bow limits measured by v179-diag (planform
// half-width 13 m at z -150, >=14 m aft of -148; the side strake drops
// at x ~9.1, so the rim at |x| = 7 keeps 2 m of shelf). The dome's pole
// is the centre (0, -142); its lowest point is FAIRING_BOTTOM.
const FAIRING_CENTRE = { x: 0, z: -142 };
const FAIRING_AX = 7, FAIRING_AZ = 8;
const FAIRING_BOTTOM = -18.3; // dome pole y — 0.3 m above the housing top (-18.6)
// v1.7.9: the fairing's lower surface — a TRUE pebble, not a blister with
// a flat bottom. f(x, z) = H(x, z) * B + FAIRING_BOTTOM * (1 - B), where
// H is the sampled hull bottom and B is a radial cosine smoothstep from
// the pole (the centre (0, -142), B = 0, f = FAIRING_BOTTOM) to the rim
// (the ellipse edge, B = 1, f = H). No flat seat anywhere: the dome's
// lowest point is the single pole, and it curves up in every direction —
// the housing (top -18.6) rotates under it with 0.3 m clearance at the
// pole and more everywhere else, so no flat is needed for clearance.
// The rim is CONFORMAL: at B = 1 the blend slope is 0, so the fairing
// surface meets the hull surface tangentially (grad f = grad H at the
// rim) — the weld line is gone by construction, not by widening: the
// v1.7.8 claim that tangency "would need a much wider footprint" was
// wrong; it needed the rim ON the surface instead of 0.5 m inside it.
// The dome is C2 everywhere (the smootherstep has zero first AND second
// derivative at both ends). Its mid-blend is steeper than the cubic's
// (max slope 1.875 vs 1.5 at rho = 0.5) — the price of the flat tail:
// the dome is fuller at mid-height and flatter at the rim, which is
// what a pebble looks like. The flat tail is what the junction needs:
// over the measured band (rho > 0.95) the quintic's slope is ~4x
// smaller than the cubic's — B'(0.95) = 0.068 vs 0.285 — so the junction
// face-normal angles drop from 11-22 deg to ~3-6 deg (v179b-verify).
// The pivot was NOT moved (delta = 0): widening the footprint
// (10.8x11 -> 14x16 m) already takes height/base from 0.97 to ~0.71,
// and moving the gun up would cost ~6 deg of forward max elevation
// (analytic, profile-keel sweep: +38 -> +35/+32/+29 deg at delta 1/2/3 m;
// the pivot fails the sweep outright past delta ~3 m) for a marginal
// further gain (0.71 -> 0.58 at delta 2). The permission stays open
// if Nicholas wants it rounder still.
function _sstep01(t) { t = t < 0 ? 0 : t > 1 ? 1 : t; return t * t * (3 - 2 * t); }
// v1.7.9 refinement (quintic blend): the smootherstep 6t^5-15t^4+10t^3.
// Like the cubic it is 0 at the pole and 1 at the rim with zero slope
// at both ends — but its slope ALSO has zero derivative at both ends,
// so the tail flattens much faster: B'(rho) = 30*rho^2*(1-rho)^2 is
// 0.068 at rho = 0.95 (cubic: 0.285) and 0.018 at rho = 0.975 (cubic:
// 0.146). The junction angle is measured over the last ring band
// (rho > 0.95), so the quintic is what takes it from 11-22 deg to
// ~3-6 deg. Mid-dome it is steeper (max B' 1.875 at rho = 0.5 vs the
// cubic's 1.5) — the dome's flank steepens by ~4 deg at mid-height,
// which reads as a rounder pebble, not a defect.
function _smootherstep01(t) { t = t < 0 ? 0 : t > 1 ? 1 : t; return t * t * t * (t * (t * 6 - 15) + 10); }
function fairingBlendAt(x, z) {
  // Radial blend over the ellipse: rho = 0 at the pole, 1 on the rim.
  const nx = (x - FAIRING_CENTRE.x) / FAIRING_AX;
  const nz = (z - FAIRING_CENTRE.z) / FAIRING_AZ;
  return _smootherstep01(Math.hypot(nx, nz));
}
function fairingBottomAt(x, z) {
  const b = fairingBlendAt(x, z);
  const h = fairingHullBottomAt(x, z);
  return h * b + FAIRING_BOTTOM * (1 - b);
}
// v1.7.9: the top cap — the sampled hull bottom + 0.5 m, i.e. 0.5 m
// INSIDE the hull: the solid's embed (the v1.7.8 top edge's 0.5 m,
// moved off the visible rim onto the invisible cap). The cap is never
// visible from outside; it closes the solid and carries the fairing in
// the triangle inventories.
function fairingCapAt(x, z) {
  return fairingHullBottomAt(x, z) + 0.5;
}
// v1.7.9 (rim fix) + v1.7.9 refinement (rim band): the exact hull-bottom
// y at the fairing's outer THREE rings (rho = 46/48, 47/48, 1), raycast
// once per page load from the template (same pattern as
// buildHullBottomField: 3 x 97 rays, cached module-level). The 0.5 m
// table cannot represent the hull rib's vertical walls, so the rim ring
// — the VISIBLE junction — is the one place the mesh must use the true
// surface, not the table. The refinement extends that to the two rings
// inside it because the junction angle is measured over the last-ring
// band (rho > 0.95): with only the rim exact, the last triangles still
// bridge a table value (ring 47) to the exact rim, and the table's
// error across the rib's walls puts degrees back into the angle. With
// all three outer rings exact, the whole measured band follows the true
// hull. The table-to-exact step moves one ring inward (ring 45 -> 46,
// rho ~0.94), onto the dome's steep flank where it joins the rib
// crease already there — a flank feature, not a rim line. The interior
// rings stay table-based. buildFairingGeometry takes the outer rings'
// y (and the cap's, y + 0.5) from this cache, falling back to the table
// if any ray misses (all 291 or nothing, never half-exact).
// NOTE: fairingBottomAt / _pointInFairing still use the table (the
// analytic surface) — the mesh deviates from it by the table error
// over the outer band, exactly as the rim ring already did. Where the
// table undershoots the true hull (the rib) the test volume is LARGER
// than the mesh (conservative for clearance: it can hold fire, never
// clear a clipping barrel); the 0.55 m barrel margin covers the
// sub-0.55 m differences, and the arc probe is the arbiter (v179b-arc).
let _fairingRimBandY = null;
function buildFairingRimBandY(templateGroup) {
  if (_fairingRimBandY) return _fairingRimBandY;
  try {
    const meshes = [];
    templateGroup.traverse(o => { if (o.isMesh && o.name.startsWith('hull_') && !o.name.startsWith('hull_turret')) meshes.push(o); });
    if (!meshes.length) return null;
    templateGroup.updateMatrixWorld(true);
    const invM = new THREE.Matrix4().copy(templateGroup.matrixWorld).invert();
    const ray = new THREE.Raycaster(); ray.far = 300;
    const oW = new THREE.Vector3(), dW = new THREE.Vector3(), pW = new THREE.Vector3();
    const NR = 48, NS = 96;
    const band = [];
    // Rings NR-2, NR-1, NR (rho 46/48, 47/48, 1). 96 sectors + the
    // duplicate seam column — MUST match NS in buildFairingGeometry
    // (ring j's column i is band[j-(NR-2)][i]).
    for (let j = NR - 2; j <= NR; j++) {
      const rho = j / NR;
      const ring = [];
      for (let i = 0; i <= NS; i++) {
        const th = (i / NS) * 2 * Math.PI;
        const lx = FAIRING_CENTRE.x + FAIRING_AX * rho * Math.cos(th);
        const lz = FAIRING_CENTRE.z + FAIRING_AZ * Math.sin(th);
        oW.set(lx, -60, lz).applyMatrix4(templateGroup.matrixWorld);
        dW.set(0, 1, 0).transformDirection(templateGroup.matrixWorld);
        ray.set(oW, dW);
        const hits = ray.intersectObjects(meshes, false);
        if (!hits.length) { ring.push(null); continue; }
        pW.copy(hits[0].point).applyMatrix4(invM);
        ring.push(pW.y);
      }
      band.push(ring);
    }
    // All 291 or nothing: a single miss falls back to the table (never half-exact).
    if (band.some(ring => ring.some(v => v === null))) return null;
    _fairingRimBandY = band;
    return band;
  } catch (e) { return null; }
}
// v1.7.9: build the fairing as a closed polar solid over the ellipse.
// Lower surface: (x, fairingBottomAt(x, z), z) on rings rho = j/NR
// (pole at rho = 0, rim at rho = 1); top cap: (x, fairingCapAt(x, z), z)
// on the same rings; a 0.5 m rim skirt joins the two outer rings. The
// pole is a single shared vertex (lower + cap) with a triangle fan to
// ring 1 — no degenerate quad. The skirt is buried inside the hull
// (from H to H + 0.5 at the rim) and never visible. Winding: lower
// triangles face down/outward, cap triangles face up (verified by the
// v179 probe's normal check — a flipped winding would light the
// fairing inside-out). 48 rings x 96 sectors: ~0.15 m cells at the rim,
// fine enough that the dome shades smoothly.
function buildFairingGeometry() {
  const NR = 48, NS = 96;
  const pos = [], idx = [];
  // vertex 0 = lower pole, vertex 1 = cap pole
  pos.push(FAIRING_CENTRE.x, FAIRING_BOTTOM, FAIRING_CENTRE.z);
  pos.push(FAIRING_CENTRE.x, fairingCapAt(FAIRING_CENTRE.x, FAIRING_CENTRE.z), FAIRING_CENTRE.z);
  // rings j = 1..NR; each ring has NS+1 columns (column NS duplicates
  // column 0 so the seam closes cleanly).
  const ringStart = [], capStart = [];
  // The outer THREE rings (rho = 46/48, 47/48, 1) are the VISIBLE
  // junction: their y comes from the raycast band cache (exact hull
  // bottom at each vertex), not the table. The table's bilinear smear
  // across the rib's walls cost up to 2.85 m at the aft rim crossing
  // (rimscan: (-1.37,-134.15) table -9.286 vs true -6.436, cap embed
  // -2.35 m — a notch). The ring just inside the band (NR-3,
  // table-based) can still differ from the exact band by that much over
  // 0.15 m — a 0.15 m chamfer at the wall, on the steep flank, not a gap
  // and not at the rim line.
  const band = _fairingRimBandY;
  for (let j = 1; j <= NR; j++) {
    const rho = j / NR;
    const bandIdx = j - (NR - 2); // 0,1,2 for rings NR-2, NR-1, NR; <0 inside
    ringStart[j] = pos.length / 3;
    for (let i = 0; i <= NS; i++) {
      const th = (i / NS) * 2 * Math.PI;
      const x = FAIRING_CENTRE.x + FAIRING_AX * rho * Math.cos(th);
      const z = FAIRING_CENTRE.z + FAIRING_AZ * rho * Math.sin(th);
      pos.push(x, (bandIdx >= 0 && band) ? band[bandIdx][i] : fairingBottomAt(x, z), z);
    }
    capStart[j] = pos.length / 3;
    for (let i = 0; i <= NS; i++) {
      const th = (i / NS) * 2 * Math.PI;
      const x = FAIRING_CENTRE.x + FAIRING_AX * rho * Math.cos(th);
      const z = FAIRING_CENTRE.z + FAIRING_AZ * rho * Math.sin(th);
      pos.push(x, (bandIdx >= 0 && band) ? band[bandIdx][i] + 0.5 : fairingCapAt(x, z), z);
    }
  }
  const W = NS + 1;
  // pole fans (ring 1): lower faces down, cap faces up
  for (let i = 0; i < NS; i++) {
    idx.push(0, ringStart[1] + i, ringStart[1] + i + 1);
    idx.push(1, capStart[1] + i + 1, capStart[1] + i);
  }
  // ring quads: lower (a,c,b),(b,c,d) faces down; cap (a,b,c),(b,d,c) faces up
  for (let j = 1; j < NR; j++) {
    for (let i = 0; i < NS; i++) {
      const a = ringStart[j] + i, b = a + 1, c = ringStart[j + 1] + i, d = c + 1;
      idx.push(a, c, b, b, c, d);
      const a2 = capStart[j] + i, b2 = a2 + 1, c2 = capStart[j + 1] + i, d2 = c2 + 1;
      idx.push(a2, b2, c2, b2, d2, c2);
    }
  }
  // rim skirt: lower outer ring -> cap outer ring (0.5 m, inside the hull)
  for (let i = 0; i < NS; i++) {
    const a = ringStart[NR] + i, b = a + 1, c = capStart[NR] + i, d = c + 1;
    idx.push(a, c, b, b, c, d);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}
// v1.7.8 pebble: a panel seam that hugs the fairing's curved surface —
// a thin ribbon patch over an (x, z) rectangle, lifted 0.06 m along
// the surface normal so it reads as a panel line without floating.
// The wedge's straight boxes cannot follow a curved flank (a vertical
// box at x +-5.46 would stand off the surface for most of its height).
function fairingSeamPatch(x0, x1, z0, z1) {
  const NU = 12, NV = 3;
  const pos = [], idx = [];
  for (let j = 0; j <= NV; j++) {
    const z = z0 + (z1 - z0) * (j / NV);
    for (let i = 0; i <= NU; i++) {
      const x = x0 + (x1 - x0) * (i / NU);
      const h = 0.05;
      const fx = (fairingBottomAt(x + h, z) - fairingBottomAt(x - h, z)) / (2 * h);
      const fz = (fairingBottomAt(x, z + h) - fairingBottomAt(x, z - h)) / (2 * h);
      const inv = 1 / Math.hypot(fx, 1, fz);
      const nx = -fx * inv, ny = inv, nz = -fz * inv;
      const y = fairingBottomAt(x, z);
      pos.push(x + nx * 0.06, y + ny * 0.06, z + nz * 0.06);
    }
  }
  const W = NU + 1;
  for (let j = 0; j < NV; j++) {
    for (let i = 0; i < NU; i++) {
      const a = j * W + i, b = a + 1, c = a + W, d = c + 1;
      idx.push(a, b, c, b, d, c);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  const m = new THREE.Mesh(g, DM.darkMark);
  m.name = 'hull_turretFairingSeam';
  return m;
}
// v1.4.0 fragmentation realism (research §2): seeded RNG + jagged
// fracture paths. A clip plane is flat by definition, so jaggedness
// cannot come from the plane — it comes from geometry added at the cut
// (caps + petals), all derived from ONE seeded path per cut so the crack
// ribbon the player watches grow IS the outline the cap will show.
// Seed = hash(carrier id, cut index, hit lz): same cut always looks the
// same across replays/probes; different cuts differ. Never Math.random()
// for fracture geometry.
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function fracSeed(id, cutIdx, lz) {
  return (((id * 1000003) ^ (cutIdx * 9176) ^ Math.round((lz || 0) * 10)) >>> 0) || 1;
}
// Jagged cross-section outline at a cut (local z): the hull-section
// polyline (top edge -> sides -> keel V) displaced by a seeded random
// walk, amplitude ±2–5 m (larger at the extremities), second octave
// ±0.8–1.5 m (the ≈0.8 fractal dimension of real fracture surfaces),
// weighted ×1.5 within 15 m of the hit / a stress raiser and ×0.7
// elsewhere, plus ONE dominant 6–12 m V-notch at the point nearest the
// hit — the crack entered there. Returns [{x, y}] (closed implicitly).
function jaggedFracturePath(seed, zc, hitLx, shipType) { // v1.9.0: shipType selects the deck profile (flat stepped battleship deck vs sloped helicarrier deck)
  const { w, k } = hullSectionAt(zc);
  const w2 = w + 1, k2 = k - 1;
  const topY = deckLocalYAt(zc, shipType) + 0.3;
  const midY = (topY + k2) / 2;
  const base = [
    [-w2, topY], [w2, topY], [w2, midY], [w2 * 0.55, k2 + 1.5],
    [0, k2], [-w2 * 0.55, k2 + 1.5], [-w2, midY],
  ];
  const rng = mulberry32(seed);
  const cx = 0, cy = (topY + k2) / 2;
  const hitY = topY; // the hit enters at deck level on the outline
  const pts = [];
  for (let s = 0; s < base.length; s++) {
    const [x0, y0] = base[s];
    const [x1, y1] = base[(s + 1) % base.length];
    const segLen = Math.hypot(x1 - x0, y1 - y0);
    const steps = Math.max(1, Math.round(segLen / 11)); // ~8–20 m wavelength
    const nx = -(y1 - y0) / (segLen || 1), ny = (x1 - x0) / (segLen || 1);
    let walk = 0;
    for (let i = 0; i < steps; i++) {
      const f = i / steps;
      const px = x0 + (x1 - x0) * f, py = y0 + (y1 - y0) * f;
      // Random-walk step along the outline normal, ±2–5 m per step.
      walk += (rng() - 0.5) * 2 * (2 + rng() * 3);
      walk = Math.max(-5, Math.min(5, walk));
      // Second octave: ±0.8–1.5 m at 3–6 m wavelength.
      const fine = (rng() - 0.5) * 2 * (0.8 + rng() * 0.7);
      // Stress-path bias: ×1.5 near the hit / raisers, ×0.7 elsewhere.
      const dHit = Math.hypot(px - (hitLx || 0), py - hitY);
      const nearRaiser = Math.abs(Math.abs(px) - 40) < 15; // pod-duct edge band
      const wgt = (dHit < 15 || nearRaiser) ? 1.5 : 0.7;
      pts.push({ x: px + nx * walk * wgt + nx * fine, y: py + ny * walk * wgt + ny * fine });
    }
  }
  // Dominant notch: the outline point nearest the hit is pulled toward
  // the centroid by 6–12 m — the crack entered there.
  let bi = 0, bd = 1e9;
  pts.forEach((p, i) => {
    const d = Math.hypot(p.x - (hitLx || 0), p.y - hitY);
    if (d < bd) { bd = d; bi = i; }
  });
  const notch = 6 + rng() * 6;
  const p = pts[bi];
  const dx = cx - p.x, dy = cy - p.y, dl = Math.hypot(dx, dy) || 1;
  p.x += (dx / dl) * notch; p.y += (dy / dl) * notch;
  // v1.6.0 V6: the random walk (up to ±5 m × 1.5 near the hit, plus the
  // fine octave) could push the outline ~8 m OUTSIDE the hull section
  // it is meant to cap — the cap then overhangs the hull in mid-air.
  // Clamp every point to the hull section expanded by ≤1 m.
  for (const q of pts) {
    q.x = Math.max(-w2, Math.min(w2, q.x));
    q.y = Math.max(k2, Math.min(topY, q.y));
  }
  return pts;
}
// v1.6.0 V2: clip a closed outline polygon to an x-range (Sutherland–
// Hodgman against x >= xMin and x <= xMax). Longitudinal halves get a
// transverse cap/petals only over their own half of the hull — a
// full-width cap on a half-hull is an open hollow face on the other side.
function clipPolyX(pts, xMin, xMax) {
  const clip = (list, keep, edge) => {
    const out = [];
    for (let i = 0; i < list.length; i++) {
      const a = list[i], b = list[(i + 1) % list.length];
      const aIn = keep(a.x), bIn = keep(b.x);
      if (aIn) out.push(a);
      if (aIn !== bIn) {
        const f = (edge - a.x) / ((b.x - a.x) || 1e-9);
        out.push({ x: edge, y: a.y + (b.y - a.y) * f });
      }
    }
    return out;
  };
  let r = pts;
  if (xMin !== undefined && xMin !== null) r = clip(r, x => x >= xMin, xMin);
  if (xMax !== undefined && xMax !== null) r = clip(r, x => x <= xMax, xMax);
  return r;
}
// v1.6.5: triangle-slice helper — cut a genuine fragment out of the
// carrier's own geometry, so every fragment ORIGINATES from the
// original helicarrier and LOOKS as such (Nicholas, 29 Nov: a deck
// fragment must look exactly like a piece of that deck, a pod exactly
// like a piece of that pod, and so on — anything that cannot meet that
// standard is cut from the fragment set). sliceGeometryByBox(srcMesh,
// refGroup, box) returns a new non-indexed BufferGeometry in
// refGroup-local coords containing only the source's triangles inside
// `box`, clipped exactly at the box faces (Sutherland–Hodgman) and
// keeping the source's UVs/normals — so a deck fragment shows the
// real deck texture and markings, a hull fragment the real hull.
// Returns null when nothing falls in the box.
function _clipTriToBox(tri, box) {
  let poly = tri.slice();
  const planes = [
    { axis: 'x', val: box.min.x, keep: 1 }, { axis: 'x', val: box.max.x, keep: -1 },
    { axis: 'y', val: box.min.y, keep: 1 }, { axis: 'y', val: box.max.y, keep: -1 },
    { axis: 'z', val: box.min.z, keep: 1 }, { axis: 'z', val: box.max.z, keep: -1 },
  ];
  for (const pl of planes) {
    if (poly.length === 0) break;
    const inside = (v) => pl.keep === 1 ? v.p[pl.axis] >= pl.val : v.p[pl.axis] <= pl.val;
    const inter = (a, b) => {
      const da = a.p[pl.axis] - pl.val, db = b.p[pl.axis] - pl.val;
      const t = da / (da - db || 1e-9);
      const lerp = (x, y) => x + (y - x) * t;
      const p = new THREE.Vector3(lerp(a.p.x, b.p.x), lerp(a.p.y, b.p.y), lerp(a.p.z, b.p.z));
      const n = (a.n && b.n) ? new THREE.Vector3(lerp(a.n.x, b.n.x), lerp(a.n.y, b.n.y), lerp(a.n.z, b.n.z)).normalize() : null;
      const uv = (a.uv && b.uv) ? [lerp(a.uv[0], b.uv[0]), lerp(a.uv[1], b.uv[1])] : null;
      const c = (a.c && b.c) ? [lerp(a.c[0], b.c[0]), lerp(a.c[1], b.c[1]), lerp(a.c[2], b.c[2])] : null;
      return { p, n, uv, c };
    };
    const out = [];
    for (let i = 0; i < poly.length; i++) {
      const cur = poly[i], prev = poly[(i + poly.length - 1) % poly.length];
      const curIn = inside(cur), prevIn = inside(prev);
      if (curIn) {
        if (!prevIn) out.push(inter(prev, cur));
        out.push(cur);
      } else if (prevIn) {
        out.push(inter(prev, cur));
      }
    }
    poly = out;
  }
  if (poly.length < 3) return [];
  const tris = [];
  for (let i = 1; i < poly.length - 1; i++) tris.push([poly[0], poly[i], poly[i + 1]]);
  return tris;
}
export function sliceGeometryByBox(srcMesh, refGroup, box) {
  const geo = srcMesh.geometry;
  if (!geo || !geo.attributes.position) return null;
  refGroup.updateMatrixWorld(true);
  const invM = new THREE.Matrix4().copy(refGroup.matrixWorld).invert();
  const rel = new THREE.Matrix4().copy(srcMesh.matrixWorld).premultiply(invM);
  const nm = new THREE.Matrix3().getNormalMatrix(rel);
  const pos = geo.attributes.position, nor = geo.attributes.normal, uv = geo.attributes.uv, col = geo.attributes.color;
  const idx = geo.index;
  const outP = [], outN = [], outU = [], outC = [];
  const v = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  const nTri = idx ? idx.count / 3 : pos.count / 3;
  for (let t = 0; t < nTri; t++) {
    let ia, ib, ic;
    if (idx) { ia = idx.getX(t * 3); ib = idx.getX(t * 3 + 1); ic = idx.getX(t * 3 + 2); }
    else { ia = t * 3; ib = t * 3 + 1; ic = t * 3 + 2; }
    const tri = [];
    for (let k = 0; k < 3; k++) {
      const vi = k === 0 ? ia : k === 1 ? ib : ic;
      v[k].fromBufferAttribute(pos, vi).applyMatrix4(rel);
      const n = nor ? new THREE.Vector3().fromBufferAttribute(nor, vi).applyMatrix3(nm).normalize() : null;
      const u = uv ? [uv.getX(vi), uv.getY(vi)] : null;
      const c = col ? [col.getX(vi), col.getY(vi), col.getZ(vi)] : null;
      tri.push({ p: v[k].clone(), n, uv: u, c });
    }
    for (const ct of _clipTriToBox(tri, box)) {
      for (const vert of ct) {
        outP.push(vert.p.x, vert.p.y, vert.p.z);
        if (vert.n) outN.push(vert.n.x, vert.n.y, vert.n.z);
        if (vert.uv) outU.push(vert.uv[0], vert.uv[1]);
        if (vert.c) outC.push(vert.c[0], vert.c[1], vert.c[2]);
      }
    }
  }
  if (!outP.length) return null;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(outP), 3));
  if (outN.length) g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(outN), 3));
  else g.computeVertexNormals();
  if (outU.length) g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(outU), 2));
  if (outC.length) g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(outC), 3));
  g.computeBoundingBox(); g.computeBoundingSphere();
  return g;
}
// Slice every mesh of `group` that passes `filter(mesh, boxLocal)`
// (boxLocal = the mesh's bounding box in group-local coords) by the
// region box; returns [{ geo, mat }] in group-local coords. `mat` is
// the source's material, shared — the caller clones it if it will
// mutate it.
export function sliceGroupRegion(group, box, filter) {
  group.updateMatrixWorld(true);
  const invM = new THREE.Matrix4().copy(group.matrixWorld).invert();
  const parts = [];
  const meshes = [];
  group.traverse(o => { if (o.isMesh) meshes.push(o); });
  for (const m of meshes) {
    const bb = new THREE.Box3().setFromObject(m).applyMatrix4(invM);
    if (filter && !filter(m, bb)) continue;
    const geo = sliceGeometryByBox(m, group, box);
    if (geo) parts.push({ geo, mat: m.material, name: m.name });
  }
  return parts;
}

function addSectionCap(group, zc, islBox, opts = {}) {
  let pts = jaggedFracturePath(opts.seed || 1, zc, opts.hitLx || 0, opts.shipType);
  if (opts.xRange) pts = clipPolyX(pts, opts.xRange[0], opts.xRange[1]);
  if (pts.length < 3) return null;
  const s = new THREE.Shape();
  pts.forEach((p, i) => { if (i === 0) s.moveTo(p.x, p.y); else s.lineTo(p.x, p.y); });
  s.closePath();
  const geo = new THREE.ShapeGeometry(s);
  // Dishing: the face is slightly dished/bulged like torn plate, never
  // a flat mirror — displace z by a low-frequency seeded field, ±1.5–3 m.
  const rng = mulberry32((opts.seed || 1) + 77);
  const ph1 = rng() * Math.PI * 2, ph2 = rng() * Math.PI * 2;
  const pos = geo.attributes.position;
  const hot = !!opts.hot;
  const steel = new THREE.Color(0x33383d), scorch = new THREE.Color(0x1a1c1e);
  const hotCol = new THREE.Color(0x6a3a1a);
  const cols = new Float32Array(pos.count * 3);
  const hotIdx = [];
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i);
    // v1.7.7 fix (triangle test, defect 2): the dish wobble used to
    // bulge ±1.5 m either side of the cut plane, so the cap crossed
    // into the neighbouring section by up to ~3 m. The outward half
    // is now clamped flat (flush with the plane); the inward half
    // keeps its relief, so the torn face still reads dished, just
    // never past the plane. opts.zDir is +1 at a lo cut, -1 at a hi
    // cut (outward in cap-local z); every call site passes it.
    const wob = (Math.sin(x * 0.06 + ph1) + Math.sin(y * 0.09 + ph2)) * 1.5;
    pos.setZ(i, (wob * (opts.zDir || 1)) > 0 ? 0 : wob);
    // Vertex colour: scorched near-black at the rim, streaked ±30%;
    // on a fresh detonation cut the vertices near the hit glow hot
    // orange-brown (fading over ~20 s, see BreakupPiece.update).
    // Structural cuts get bare torn steel + soot only, no hot band.
    const dHit = Math.hypot(x - (opts.hitLx || 0), y - (deckLocalYAt(zc, opts.shipType) + 0.3));
    const c = new THREE.Color();
    if (hot && dHit < 20) { c.copy(hotCol); hotIdx.push(i); }
    else if (rng() < 0.45) c.copy(scorch);
    else c.copy(steel);
    const j = 0.7 + rng() * 0.6;
    c.multiplyScalar(j);
    cols[i * 3] = c.r; cols[i * 3 + 1] = c.g; cols[i * 3 + 2] = c.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(cols, 3));
  geo.computeVertexNormals();
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, metalness: 0.3, side: THREE.DoubleSide });
  const cap = new THREE.Mesh(geo, mat);
  cap.position.set(0, 0, zc);
  cap.name = 'breakCap';
  cap.userData.hotIdx = hotIdx;
  cap.userData.hotFade = hot ? 20 : 0; // seconds of hot band left
  group.add(cap);
  // Island cap: the STL island is a wedge rising toward the stern, not
  // a uniform tower, so a full-height rectangle would poke above the
  // wedge at a forward cut. A trapezoid — full width at the deck,
  // narrow at the wedge's local top — follows the island's shape.
  // v1.6.0 V2: on a longitudinal half the trapezoid is clipped to the
  // half's x-range (and skipped entirely when the island is wholly on
  // the other side), so it never floats over open water.
  if (islBox && zc >= islBox.min.z && zc <= islBox.max.z) {
    const islTop = islandTopYAt(zc, islBox);
    let ix0 = islBox.min.x, ix1 = islBox.max.x;
    if (opts.xRange) {
      ix0 = Math.max(ix0, opts.xRange[0] === null || opts.xRange[0] === undefined ? -Infinity : opts.xRange[0]);
      ix1 = Math.min(ix1, opts.xRange[1] === null || opts.xRange[1] === undefined ? Infinity : opts.xRange[1]);
    }
    if (ix1 - ix0 > 0.5) {
      const icx = (ix0 + ix1) / 2, ihw = (ix1 - ix0) / 2;
      const baseY = deckLocalYAt(zc, opts.shipType); // local deck height at the cut
      const is = new THREE.Shape();
      is.moveTo(icx - ihw, baseY);
      is.lineTo(icx + ihw, baseY);
      is.lineTo(icx + ihw * 0.45, islTop);
      is.lineTo(icx - ihw * 0.45, islTop);
      is.closePath();
      const icap = new THREE.Mesh(new THREE.ShapeGeometry(is), DM.capSteel);
      icap.position.set(0, 0, zc);
      icap.name = 'breakCapIsland';
      group.add(icap);
    }
  }
  return cap;
}
// v1.4.0 torn petals / bent flaps (research §2.3): the cap is only
// visible face-on; from the side a piece still ends in a straight clip
// line. A ring of 8–14 triangular flaps around the cut perimeter, 6–14 m
// long, bent 20–60° on the tension side (detonation: longer, away from
// the blast) and short/folded flat on the compression side.
// v1.7.7 fix (triangle test, defect 2): the flaps used to peel FORWARD
// past the cut plane (+zDir, up to ~16 m) — the triangle test found
// breakPetals crossing the neighbouring section's slab by up to
// 3.28 m. They now peel BACK over the piece's own exterior (-zDir):
// the same curl and length, the same torn-edge look (the radial splay
// is unchanged, so the flaps still stand proud of the torn edge), but
// no vertex ever crosses the cut plane — the tip's outward component
// -len*(0.55*cos(bend) + 0.45*cos(bend+curl)) is always <= 0 for
// bend 20-60 deg, curl 0-40 deg. One BufferGeometry per cut,
// double-sided, no clipping planes (same rule as caps). Built in a
// group at (0,0,zc) so the piece can scale them 0→1 over the 0.25 s
// hinge as the gap opens (they were hidden inside the closed crack).
function addTornPetals(group, zc, zDir, opts = {}) {
  let pts = jaggedFracturePath((opts.seed || 1) + 31, zc, opts.hitLx || 0, opts.shipType);
  // v1.6.0 V2: longitudinal halves get petals only over their own half.
  if (opts.xRange) pts = clipPolyX(pts, opts.xRange[0], opts.xRange[1]);
  // v1.6.0 V4: on a diagonal cut the petal ring is stretched 1/cos θ
  // along x — the same transform as the diagonal cap — so the flaps
  // sit on the cut face instead of ~5 m inside it. (The group is
  // rotated -θ about Y by the caller, exactly like the cap.)
  if (opts.stretchX && opts.stretchX !== 1) for (const p of pts) p.x *= opts.stretchX;
  if (pts.length < 3) { const g0 = new THREE.Group(); g0.position.set(0, 0, zc); g0.scale.setScalar(0.001); g0.name = 'breakPetalsGroup'; group.add(g0); return g0; }
  const cx = 0, cy = (deckLocalYAt(zc, opts.shipType) + 0.3 + (hullSectionAt(zc).k - 1)) / 2;
  const rng = mulberry32((opts.seed || 1) + 57);
  const count = Math.max(8, Math.min(14, Math.round(pts.length / 2) + (opts.detonation ? 2 : 0)));
  const step = Math.max(1, Math.floor(pts.length / count));
  const posArr = [], colArr = [];
  const scorch = new THREE.Color(0x1a1c1e), steel = new THREE.Color(0x3a3f45);
  const hotCol = new THREE.Color(0x6a3a1a);
  const push = (x, y, z, col) => { posArr.push(x, y, z); colArr.push(col.r, col.g, col.b); };
  let made = 0;
  for (let i = 0; i < pts.length && made < count; i += step, made++) {
    const p0 = pts[i], p1 = pts[(i + 1) % pts.length];
    const mx = (p0.x + p1.x) / 2, my = (p0.y + p1.y) / 2;
    // Radial-out direction from the section centroid.
    let ox = mx - cx, oy = my - cy;
    const ol = Math.hypot(ox, oy) || 1; ox /= ol; oy /= ol;
    // Tension side (deck in hogging / keel in sagging, from the hit
    // side): long flaps bent outward; compression side: short, folded
    // flat, with the cap rim carrying a buckle wave instead of teeth
    // (the wave is the cap's jagged outline itself — see §2.3).
    const tension = opts.tensionSide === 'top' ? (my > cy) : (my < cy);
    const bend = (20 + rng() * 40) * Math.PI / 180; // 20–60°
    const len = (6 + rng() * 8) * (tension ? 1.2 : 0.5) * (opts.detonation ? 1.15 : 1);
    const outK = Math.sin(bend), zK = Math.cos(bend);
    const midX = mx + ox * len * 0.55 * outK, midY = my + oy * len * 0.55 * outK, midZ = -zDir * len * 0.55 * zK;
    // Tip curled a further 20–40° — still back over the piece's own
    // exterior (see the v1.7.7 note above the function), never past
    // the cut plane.
    const curl = (20 + rng() * 20) * Math.PI / 180;
    const tipX = midX + ox * len * 0.45 * Math.sin(bend + curl);
    const tipY = midY + oy * len * 0.45 * Math.sin(bend + curl);
    const tipZ = midZ - zDir * len * 0.45 * Math.cos(bend + curl);
    const cBase = (opts.hot && Math.hypot(mx - (opts.hitLx || 0), my - (deckLocalYAt(zc, opts.shipType) + 0.3)) < 20) ? hotCol : scorch;
    const cTip = steel.clone().multiplyScalar(0.7 + rng() * 0.5);
    // Quad as two triangles: (b0, b1, mid), (b1, tip, mid).
    push(p0.x, p0.y, 0, cBase); push(p1.x, p1.y, 0, cBase); push(midX, midY, midZ, cTip);
    push(p1.x, p1.y, 0, cBase); push(tipX, tipY, tipZ, cTip); push(midX, midY, midZ, cTip);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(posArr), 3));
  geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(colArr), 3));
  geo.computeVertexNormals();
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, metalness: 0.3, side: THREE.DoubleSide });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'breakPetals';
  const g = new THREE.Group();
  g.position.set(0, 0, zc);
  g.scale.setScalar(0.001); // revealed by the hinge over 0.25 s
  g.name = 'breakPetalsGroup';
  g.add(mesh);
  group.add(g);
  return g;
}

// v1.5.0 piece-fall physics — RE-DERIVED against the corrected v1.4.2
// fall model (a = -g*(1-liftThrust) - k*vy*|vy|, Cd=1.0, planform
// 333x68, vt=291 m/s), NOT the old v1.4.1 tau=2.5 s chase and NOT the
// v14 §4.3 piece vt formula (36/54 m/s) as written. For a piece,
// k = 1/2*rho*Cd*A/m, so vt = sqrt(2*m*g/(rho*Cd*A)). A uniform-density
// hull section scales A and m together with its length, so k — and vt
// = 291 m/s flat — is the SAME as the whole hull (that is what the
// existing BreakupPiece.update already computes). Pieces differ from
// the hull only where their area/mass ratio differs from a hull
// section's: a light draggy piece (deck strip, pulverised plate) has
// A/m several times a hull section's, so its vt is lower. vt follows the
// piece's own area and mass — area = fallProjectedArea * lenFrac *
// areaFrac * dragK, mass = PHYSICS.MASS * massFrac (lenFrac is clamped
// to a minimum of 20/333 in the fall branch) — NOT 291/sqrt(dragK), which
// ignores areaFrac and massFrac. True flat vt per type (measured
// 2026-11-27, v16-items12 probes — implied vt from the vy series matches
// these code values within ~1% for every type):
//   hull section (dragK 1, areaFrac 1, massFrac = lenFrac) -> vt 291 m/s
//   island (dragK 1, areaFrac 0.34, massFrac 0.008) -> vt 114 m/s (implied 113.4)
//   pod (dragK 1.5, areaFrac 0.44, massFrac 0.012) -> vt 116 m/s (implied 115.2)
//   deck strip (dragK 3, areaFrac 0.18, massFrac 0.002) -> vt 46 m/s (implied 45.6)
//   pulverised remnant (dragK 3, areaFrac 0.7, massFrac 0.04, segLen 44)
//     -> vt ~110 m/s (v1.6.2: the old flat plate, dragK 4 / areaFrac 0.5 /
//     massFrac 0.005, was vt 59 — the new solid chunk falls like the
//     island/pod chunks of the same scale, as it should)
// (An earlier version of this comment listed 206/168/119/75-92 from the
// dragK-only formula — those numbers were wrong, the code below was right.)
// dragK, areaFrac and massFrac on a BreakupPiece encode exactly that:
// area = fallProjectedArea * lenFrac * areaFrac * dragK, mass =
// PHYSICS.MASS * massFrac. Light draggy debris falls slowly and drifts
// — it never falls like a hull section.
function pieceVtEstimate(dragK) { return 291 / Math.sqrt(Math.max(1, dragK || 1)); }

// v1.5.0 D1 diagonal tear — the cap must be a PARALLELOGRAM-section
// outline matching the diagonal cut, NOT a transverse cap rotated into
// place (v15 §10.7). The cut plane has normal (sinθ,0,-cosθ) through
// (0,0,zc); its in-plane across direction is (cosθ,0,sinθ), so the
// jagged cross-section outline is stretched by 1/cosθ along its x
// axis and the mesh is rotated -θ about Y: a point at shape-u sits at
// hull-x u*cosθ and z = zc + u*sinθ = zc + x*tanθ, exactly on the cut.
function addDiagonalCap(group, zc, angle, islBox, opts = {}) {
  const cosA = Math.cos(angle) || 1;
  const pts = jaggedFracturePath(opts.seed || 1, zc, opts.hitLx || 0, opts.shipType);
  const s = new THREE.Shape();
  pts.forEach((p, i) => { const u = p.x / cosA; if (i === 0) s.moveTo(u, p.y); else s.lineTo(u, p.y); });
  s.closePath();
  const geo = new THREE.ShapeGeometry(s);
  const rng = mulberry32((opts.seed || 1) + 77);
  const ph1 = rng() * Math.PI * 2, ph2 = rng() * Math.PI * 2;
  const pos = geo.attributes.position;
  const hot = !!opts.hot;
  const steel = new THREE.Color(0x33383d), scorch = new THREE.Color(0x1a1c1e);
  const hotCol = new THREE.Color(0x6a3a1a);
  const cols = new Float32Array(pos.count * 3);
  const hotIdx = [];
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i);
    // v1.7.7 fix (triangle test, defect 2): same dish clamp as the
    // transverse cap — the outward half of the wobble is flattened
    // flush with the cut plane, so the cap never crosses into the
    // neighbouring section. opts.zDir +1 at a lo cut, -1 at a hi cut.
    const wob = (Math.sin(x * 0.06 + ph1) + Math.sin(y * 0.09 + ph2)) * 1.5;
    pos.setZ(i, (wob * (opts.zDir || 1)) > 0 ? 0 : wob);
    const dHit = Math.hypot(x * cosA - (opts.hitLx || 0), y - (deckLocalYAt(zc, opts.shipType) + 0.3));
    const c = new THREE.Color();
    if (hot && dHit < 20) { c.copy(hotCol); hotIdx.push(i); }
    else if (rng() < 0.45) c.copy(scorch);
    else c.copy(steel);
    c.multiplyScalar(0.7 + rng() * 0.6);
    cols[i * 3] = c.r; cols[i * 3 + 1] = c.g; cols[i * 3 + 2] = c.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(cols, 3));
  geo.computeVertexNormals();
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, metalness: 0.3, side: THREE.DoubleSide });
  const cap = new THREE.Mesh(geo, mat);
  cap.position.set(0, 0, zc);
  cap.rotation.y = -angle;
  cap.name = 'breakCapDiagonal';
  cap.userData.hotIdx = hotIdx;
  cap.userData.hotFade = hot ? 20 : 0;
  group.add(cap);
  // v1.6.0 V5: the diagonal cap had no island trapezoid — a diagonal
  // cut through the island left it hollow. Same trapezoid as the
  // transverse cap, stretched 1/cos θ and rotated -θ like the hull cap,
  // so it sits on the cut plane (shape-u = hull-x / cos θ).
  if (islBox && zc >= islBox.min.z && zc <= islBox.max.z) {
    const islTop = islandTopYAt(zc, islBox);
    const ix0 = islBox.min.x, ix1 = islBox.max.x;
    const icx = (ix0 + ix1) / 2, ihw = (ix1 - ix0) / 2;
    const baseY = deckLocalYAt(zc, opts.shipType);
    const is = new THREE.Shape();
    is.moveTo((icx - ihw) / cosA, baseY);
    is.lineTo((icx + ihw) / cosA, baseY);
    is.lineTo((icx + ihw * 0.45) / cosA, islTop);
    is.lineTo((icx - ihw * 0.45) / cosA, islTop);
    is.closePath();
    const icap = new THREE.Mesh(new THREE.ShapeGeometry(is), DM.capSteel);
    icap.position.set(0, 0, zc);
    icap.rotation.y = -angle;
    icap.name = 'breakCapIsland';
    group.add(icap);
  }
  return cap;
}
// v1.5.0 D1: the diagonal clip plane in the piece's local space.
// keepSide -1 keeps the bow side of the cut (z <= cut, rotated),
// +1 keeps the stern side. Plane: n.p + c >= 0 is kept, with
// n = (sinθ,0,-cosθ) * keepSide... — built so that at x=0 the boundary
// is exactly z = zc, matching the transverse planes it replaces.
function diagonalPlane(zc, angle, keepSide) {
  const s = Math.sin(angle), c = Math.cos(angle);
  // Bow side (z below the diagonal): sinθ*x - cosθ*z - (-zc*cosθ)...:
  // boundary sinθ*x - cosθ*z + zc*cosθ = 0 -> at x=0, z = zc. Kept:
  // sinθ*x - cosθ*z + zc*cosθ >= 0.
  if (keepSide < 0) return new THREE.Plane(new THREE.Vector3(s, 0, -c), zc * c);
  return new THREE.Plane(new THREE.Vector3(-s, 0, c), -zc * c);
}
// v1.5.0 D2 longitudinal deck split — side-profile cap. The cap is the
// hull's SIDE profile (new geometry, not a transverse cap): the outline
// runs along the deck (deckLocalYAt) from bow to stern, down the stern
// end, back along the centreline keel (HULL_PROFILE_STATIONS), and up
// the bow end — displaced by a seeded jagged walk (±2-4 m) so the split
// face reads as torn plate. Built in (u=z, v=y) shape space and rotated
// -90° about Y so u runs along +Z at x = xOff.
function hullSideProfilePath(seed, shipType) { // v1.9.0: shipType selects the deck profile
  const rng = mulberry32(seed);
  const pts = [];
  const top = [];
  for (let z = -166; z <= 166; z += 11) top.push({ z, y: deckLocalYAt(z, shipType) + 0.3 });
  top.push({ z: 166, y: deckLocalYAt(166, shipType) + 0.3 });
  const keel = [];
  for (let i = HULL_PROFILE_STATIONS.length - 1; i >= 0; i--) {
    keel.push({ z: HULL_PROFILE_STATIONS[i][0], y: HULL_PROFILE_STATIONS[i][2] - 1 });
  }
  const raw = [...top, { z: 166, y: -5.9 }, ...keel, { z: -166, y: -6.1 }];
  let walk = 0;
  for (const p of raw) {
    walk += (rng() - 0.5) * 2 * 3;
    walk = Math.max(-4, Math.min(4, walk));
    pts.push({ z: p.z, y: p.y + walk * 0.4 + (rng() - 0.5) * 1.6 });
  }
  return pts;
}
function addSideProfileCap(group, xOff, opts = {}) {
  let pts = hullSideProfilePath(opts.seed || 1, opts.shipType);
  // v1.6.0 V1: the side-profile cap is the split face of ONE half, so
  // it is built only over that half's own [zLo, zHi] (local z). The
  // full-length cap used to overhang both ends of a short half.
  if (opts.zLo !== undefined || opts.zHi !== undefined) {
    const zLo = opts.zLo !== undefined ? opts.zLo : -Infinity;
    const zHi = opts.zHi !== undefined ? opts.zHi : Infinity;
    const clip = (list, keep, edge) => {
      const out = [];
      for (let i = 0; i < list.length; i++) {
        const a = list[i], b = list[(i + 1) % list.length];
        const aIn = keep(a.z), bIn = keep(b.z);
        if (aIn) out.push(a);
        if (aIn !== bIn) {
          const f = (edge - a.z) / ((b.z - a.z) || 1e-9);
          out.push({ z: edge, y: a.y + (b.y - a.y) * f });
        }
      }
      return out;
    };
    pts = clip(pts, z => z >= zLo, zLo);
    pts = clip(pts, z => z <= zHi, zHi);
  }
  if (pts.length < 3) return null;
  const s = new THREE.Shape();
  pts.forEach((p, i) => { if (i === 0) s.moveTo(p.z, p.y); else s.lineTo(p.z, p.y); });
  s.closePath();
  const geo = new THREE.ShapeGeometry(s);
  const rng = mulberry32((opts.seed || 1) + 77);
  const pos = geo.attributes.position;
  const steel = new THREE.Color(0x33383d), scorch = new THREE.Color(0x1a1c1e);
  const cols = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count; i++) {
    const c = rng() < 0.45 ? scorch.clone() : steel.clone();
    c.multiplyScalar(0.7 + rng() * 0.6);
    cols[i * 3] = c.r; cols[i * 3 + 1] = c.g; cols[i * 3 + 2] = c.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(cols, 3));
  geo.computeVertexNormals();
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, metalness: 0.3, side: THREE.DoubleSide });
  const cap = new THREE.Mesh(geo, mat);
  cap.position.set(xOff, 0, 0);
  cap.rotation.y = -Math.PI / 2;
  cap.name = 'breakCapSide';
  group.add(cap);
  return cap;
}

// v1.4.0 — the STL island is a wedge: low at its bow face, rising to a
// narrow ridge at the stern. Its top height at a local z, from the
// island bbox (measured by the converter: the top runs ~15 m at the
// bow face, ~20 m at 55% of the length, 33.9 m at the stern ridge).
// Used for the island cap and for placing mast/lights on the surface
// instead of floating above it (Nicholas's screenshot defect #3).
function islandTopYAt(zc, islBox) {
  const bowZ = islBox.min.z, maxZ = islBox.max.z, topY = islBox.max.y;
  const midZ = bowZ + 0.55 * (maxZ - bowZ);
  const pts = [[bowZ, topY - 19], [midZ, topY - 14], [maxZ, topY]];
  if (zc <= pts[0][0]) return pts[0][1];
  if (zc >= pts[2][0]) return pts[2][1];
  for (let i = 0; i < pts.length - 1; i++) {
    if (zc >= pts[i][0] && zc <= pts[i + 1][0]) {
      const f = (zc - pts[i][0]) / (pts[i + 1][0] - pts[i][0]);
      return pts[i][1] + f * (pts[i + 1][1] - pts[i][1]);
    }
  }
  return topY;
}

// v1.4.1 — raycast the ACTUAL island surface. islandTopYAt() (kept
// below for section caps) interpolates the ridge height along z only
// and assumes the top is flat across x — wrong for a wedge that tapers
// in x and steps in terraces. Measured 2026-11-26: the top is stepped
// (12.3 at the bow face, 16.9 mid, 23.9–26.0 on the upper terrace,
// a thin STL spike to 33.9 at (18.8, 92)); the z-only formula placed
// the mast base 6.5 m, antenna 2 23.4 m and the panel line 2.3 m above
// the real surface, and the nav lights where no surface exists at all.
// Every fitting below is seated on a raycast hit, embedded slightly
// into the surface; a spot with no hit is skipped, never left floating.
const _islRay = new THREE.Raycaster();
const _islDown = new THREE.Vector3(0, -1, 0);
function islandSurfaceYAt(mesh, x, z) {
  _islRay.set(new THREE.Vector3(x, 200, z), _islDown);
  _islRay.far = 400;
  const hits = _islRay.intersectObject(mesh, false);
  return hits.length ? hits[0].point.y : null;
}

// v1.4.0 — detail layered on the STL model (template group, so every
// carrier clone inherits it). The STL already supplies the sculpted hull,
// the four ducted fans and the island wedge, so this adds only what it
// does not: the trench infill, deck markings, island bridge/mast/radar/
// lights, duct caps and rotor blur discs. Deleted with the old model:
// the hull-core loft (the slab in Nicholas's screenshot), the deck
// under-plate and old infill, the transom/bow caps, the island coaming
// and core, the pod sponson plates, the stern exhausts, and the whole
// procedural rotor assembly — the STL fans spin instead (v1.2.0's
// 8-blade rotors are retired, not duplicated).
//   1. Centreline trench: the STL deck has a blind recess (x -12..+5,
//      z -115..+6, floor y -24..-16) where the old GLB had its deck
//      hole. It reads as a dark slot and the catapult track runs
//      through it, so a flush infill strip covers it: a flat box over
//      the bow-flat section and a sloped box over the ramp.
//   2. Deck markings follow the sloped deck (deckLocalYAt per marking);
//      the Ford texture already carries the runway centreline, edge
//      lines and spot boxes, so the procedural set is only the crisp
//      overlays: centreline dashes, arrestor wires, catapult tracks,
//      touchdown ring. (No angled landing strip: the STL deck is a
//      straight deck, and no edge lines: the deck narrows at bow and
//      stern, so fixed ±33 lines would run off the deck.)
//   3. Island detail is measured from island_6 and sits ON the wedge
//      (islandTopYAt) — nothing floats (Nicholas's screenshot #3).
//   4. Duct caps: a full-radius dark disc just below each STL fan
//      closes the see-through path through the blade gaps.
function buildCarrierDetail(group, podLocals, deckLocalY, deckHalfX, deckHalfZ) {
  // deckLocalY/deckHalfX/deckHalfZ are the template's reference values
  // (kept for the caller's shape); heights here come from
  // deckLocalYAt(lz) because the deck is sloped.
  // --- 1. Close the centreline trench ---
  // Flat section (bow deck -4.65): z -115..-38. Top flush with the deck.
  const infillFlat = dbox(18, 0.5, 77, DM.deckInfill, -3.5, DECK_PROFILE.bowY - 0.2, -76.5);
  infillFlat.name = 'deckInfill';
  group.add(infillFlat);
  // Sloped section (the ramp): z -38..+6, rising 5.51 m over 44 m.
  // rotation.x is negative so the +z (stern) end rises.
  const infillSlope = dbox(18, 0.5, 44.6, DM.deckInfill, -3.5, (DECK_PROFILE.bowY + DECK_PROFILE.sternY) / 2 - 0.2, -16);
  infillSlope.rotation.x = -Math.atan2(DECK_PROFILE.sternY - DECK_PROFILE.bowY, DECK_PROFILE.rampZ1 - DECK_PROFILE.rampZ0);
  infillSlope.name = 'deckInfillSlope';
  group.add(infillSlope);
  // --- Deck markings (each at its own local deck height) ---
  const markY = lz => deckLocalYAt(lz) + 0.35;
  for (let i = 0; i < 12; i++) group.add(dbox(0.9, 0.12, 7, DM.whiteMark, 0, markY(-120 + i * 22), -120 + i * 22));
  for (const wz of [55, 65, 75]) group.add(dbox(26, 0.1, 0.5, DM.whiteMark, -13, markY(wz) + 0.03, wz, 0.157));
  for (const sx of [-1, 1]) group.add(dbox(0.8, 0.12, 65, DM.darkMark, sx * 8, markY(-85), -85));
  const ring = new THREE.Mesh(new THREE.RingGeometry(11, 13.5, 32),
    new THREE.MeshBasicMaterial({ color: 0xdfe9f2, transparent: true, opacity: 0.85, side: THREE.DoubleSide }));
  ring.rotation.x = -Math.PI / 2;
  ring.position.set(0, markY(105) + 0.07, 105);
  ring.name = 'deckTouchdownRing';
  group.add(ring);
  // --- Island detail (v1.4.1: raycast-seated on the real wedge
  // surface — see islandSurfaceYAt above. The bridge windows lie on
  // the upper ramp like a raked bridge face; the mast stands on the
  // upper terrace next to the STL's own thin spike (18.8, 92); the nav
  // lights sit on the terrace where surface exists, not on the bbox
  // corners. The island coaming closes the 4.4 m gap between the
  // island skirt (y≈5.25) and the deck (y≈0.86).) ---
  let islandBox = null, islandMesh = null;
  group.traverse(o => {
    if (o.isMesh && o.name === 'island_6') { islandMesh = o; islandBox = new THREE.Box3().setFromObject(o); }
  });
  if (!islandBox) {
    group.traverse(o => {
      if (o.isMesh && o.name.startsWith('island_')) {
        const b = new THREE.Box3().setFromObject(o);
        islandBox = islandBox ? islandBox.union(b) : b;
        if (!islandMesh) islandMesh = o;
      }
    });
  }
  if (islandBox && islandMesh) {
    const cx = (islandBox.min.x + islandBox.max.x) / 2;
    const cz = (islandBox.min.z + islandBox.max.z) / 2;
    const iw = islandBox.max.x - islandBox.min.x;
    const surf = (x, z) => islandSurfaceYAt(islandMesh, x, z);
    // Island coaming/base: a solid flange in island grey from the deck
    // up into the skirt — top sloped 5.7 (bow) to 7.9 (stern) so it
    // overlaps the skirt's bottom edge (5.25 bow, 7.53 stern face)
    // everywhere, bottom sunk below the deck. Without it the island's
    // flanks float 4.4 m over open deck.
    const coamLen = islandBox.max.z - islandBox.min.z;
    const coam = dbox(iw + 0.6, 7.4, coamLen + 0.6, DM.lightGrey, cx, 3.1, cz);
    coam.rotation.x = -Math.atan2(2.2, coamLen); // stern (+z) end higher
    coam.name = 'islandCoaming';
    group.add(coam);
    // Bridge windows: lit band lying on the upper ramp (tilted to the
    // ramp's slope, measured by raycast), near the top of the wedge.
    const winZ = islandBox.min.z + 0.72 * (islandBox.max.z - islandBox.min.z);
    const winSurf = surf(cx, winZ);
    if (winSurf !== null) {
      const sA = surf(cx, winZ - 4), sB = surf(cx, winZ + 4);
      const winSlope = (sA !== null && sB !== null) ? (sB - sA) / 8 : 0;
      const win = dbox(iw * 0.8, 0.3, 6, DM.windowGlow, cx, winSurf + 0.16, winZ);
      win.rotation.x = -Math.atan(winSlope);
      win.name = 'islandBridgeWindows';
      group.add(win);
    }
    // Mast + spinning radar bar, standing on the upper terrace
    // (measured surface ~25.5 at (20.5, 87)) — embedded 0.3 m into it.
    const mastZ = islandBox.min.z + 0.79 * (islandBox.max.z - islandBox.min.z);
    const mastSurf = surf(cx, mastZ);
    if (mastSurf !== null) {
      const mastH = 7;
      const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.7, mastH, 8), DM.darkMark);
      mast.position.set(cx, mastSurf + mastH / 2 - 0.3, mastZ);
      mast.name = 'islandMast';
      group.add(mast);
      const radar = new THREE.Group();
      radar.position.set(cx, mastSurf + mastH - 0.3 + 0.35, mastZ);
      radar.name = 'islandRadar';
      radar.add(dbox(9, 0.7, 1.1, DM.lightGrey, 0, 0, 0));
      radar.add(dbox(1.2, 2.2, 1.2, DM.hubMetal, 0, -1, 0));
      group.add(radar);
    }
    // Nav lights: red port, green starboard, on the upper terrace
    // where the wedge actually has surface (x = cx ± 5.5, measured
    // 23.86 at z 90.9) — the old bbox-corner spots (x 11.2/29.9) have
    // no surface beneath them at all. Spheres sunk 0.3 m into the
    // surface so they sit, not float.
    const navZ = islandBox.min.z + 0.85 * (islandBox.max.z - islandBox.min.z);
    for (const [sx, mat] of [[-1, DM.redNav], [1, DM.greenNav]]) {
      const nx = cx + sx * 5.5;
      const ns = surf(nx, navZ);
      if (ns === null) continue; // no surface here — removed, not floating
      const nav = new THREE.Mesh(new THREE.SphereGeometry(1.1, 10, 8), mat);
      nav.position.set(nx, ns + 0.8, navZ);
      nav.name = sx < 0 ? 'islandNavPort' : 'islandNavStbd';
      group.add(nav);
    }
    // Antenna whips, standing on the terrace (measured surface).
    for (const [ax, az] of [[-5, 84], [5, 90]]) {
      const as = surf(cx + ax, az);
      if (as === null) continue; // no surface here — removed, not floating
      const ant = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.3, 7, 6), DM.darkMark);
      ant.position.set(cx + ax, as + 3.2, az);
      ant.name = 'islandAntenna';
      group.add(ant);
    }
    // Island panel line: a dark break across the upper ramp, tilted
    // with the measured surface.
    const plZ = islandBox.min.z + 0.45 * (islandBox.max.z - islandBox.min.z);
    const plSurf = surf(cx, plZ);
    if (plSurf !== null) {
      const sA = surf(cx, plZ - 4), sB = surf(cx, plZ + 4);
      const plSlope = (sA !== null && sB !== null) ? (sB - sA) / 8 : 0;
      const pl = dbox(iw * 0.9, 0.3, 0.6, DM.darkMark, cx, plSurf + 0.16, plZ);
      pl.rotation.x = -Math.atan(plSlope);
      pl.name = 'islandPanelLine';
      group.add(pl);
    }
  }
  // --- Duct caps + rotor blur discs (one per pod) ---
  // The STL pods are real ducted housings with real fans; no sponson
  // plates, no stern exhausts, no rub strips are needed — the STL
  // already has those shapes. The fan plane sits mid-duct (see
  // normalizeHelicarrier: the STL fan at y -7.37 hangs below the duct's
  // lower lip at -5, so the fan is raised into the duct); a dark disc
  // just below the fan closes the see-through path through the blade
  // gaps, and sits above the duct's bottom lip, so from below the pod
  // reads as a housed duct, not a disc dangling underneath. The blur
  // disc strengthens with rotor speed so a fast fan reads as a blur,
  // not a frozen star.
  podLocals.forEach((p, i) => {
    const r = p.r || 19;
    // Duct cap disc: full-radius, just below the fan plane (fan bottom
    // is p.y - 1.3; the cap sits 0.5 below that), inside the STL duct
    // and above its bottom lip (-5 fwd, -5.6 aft). Double-sided
    // (ductDark is), so it reads dark from above through the blade
    // gaps and closes the duct from below.
    const cap = new THREE.Mesh(new THREE.CircleGeometry(r * 0.98, 28), DM.ductDark);
    cap.rotation.x = -Math.PI / 2;
    cap.position.set(p.x, p.y - 1.8, p.z);
    cap.name = 'podDuctCap_' + i;
    group.add(cap);
    // Blur disc + its group: the group (rotorAsm_i) belongs to the pod
    // (it hides with the pod when the pod is destroyed); the disc is
    // found by name (rotorBlur_i) and its opacity follows spool.
    const asm = new THREE.Group();
    asm.position.set(p.x, p.y, p.z);
    asm.name = 'rotorAsm_' + i;
    const blur = new THREE.Mesh(new THREE.CircleGeometry(r * 0.94, 28),
      new THREE.MeshBasicMaterial({ color: 0x2a2e33, transparent: true, opacity: 0.04, side: THREE.DoubleSide, depthWrite: false }));
    blur.rotation.x = -Math.PI / 2;
    blur.position.y = 1.15;
    blur.name = 'rotorBlur_' + i;
    asm.add(blur);
    group.add(asm);
  });
}

// Normalise a loaded helicarrier GLB scene. v1.4.0: the STL model is
// pre-normalised in the GLB itself (333 m, centred, bow -Z — the
// converter baked the transform), so this MEASURES rather than rescales
// or rotates: deck extents from deck_top, pod centres/radii from the
// rotorSpin_* fan meshes. v1.4.1: the fans are NOT re-centred — their
// node origins already are their centres (quantized geometry centred
// on the node origin), so rotation.y spins them in place as loaded;
// the fan plane is only raised into the duct (DUCT_Y below).
// Returns { group, deckLocalY, deckHalfX, deckHalfZ, podLocals, scale }.
// deckLocalY is the reference deck height (mid-deck, lz 0); the deck
// itself is sloped — use deckLocalYAt(lz) for any point on it.

// v1.9.15.1 (Nicholas, 18 Dec: the grey boxes beside the aft
// turrets still read as detached parts — "You better CHECK and
// make sure they are REMOVED"): the v1.9.15 refinish was not
// enough. Both models' deck_fittings (capstans beside the turrets,
// bollard pairs along the deck edges) and the raised deck_hatches
// boxes are REMOVED outright from the template — no replacements,
// nothing beside a turret but deck. Removal at template level
// means every clone, fragment slice and wreck inherits the
// absence; scene inventory must find zero of either mesh.
function removeDeckBoxFittings(group) {
  const doomed = [];
  group.traverse(o => {
    if (o.isMesh && (o.name === 'deck_fittings' || o.name === 'deck_hatches')) doomed.push(o);
  });
  for (const o of doomed) if (o.parent) o.parent.remove(o);
  return doomed.length;
}

// v1.9.15.1 (Nicholas, 18 Dec: "ALL the turret barrels should look
// the same"): measured, they did not. The forward pair and every
// centre barrel are the canonical gun (barrel bounds 2.35 x 3 x
// 22 m, muzzle 1.8 x 1.8 x 1.625 m, rail 1.589 x 1.399 x 20 m in
// elev-local space), but the AFT OUTER barrels/rails/muzzles in
// the shipped GLB are stretched across the turret (bounds up to
// 10.2 m wide, node x collapsed to ~0.28 m): the barrel body
// smears into a web and the muzzle reads as a detached black disc
// beside the housing — the floating part at the back turrets.
// Canonicalise every one of the 36 barrel/rail/muzzle meshes from
// the correct forward-centre standard: same geometry, same
// material, same scale, mirrored only in facing (aft pair rotX
// -pi/2 / rail rotY pi, x order reversed so _1 stays the same
// physical gun). Damage bend/husk operate on the mesh nodes and
// materials, so they keep working uniformly on all 12 guns.
function canonicalizeBattleshipBarrels(group) {
  const src = {};
  group.traverse(o => {
    const m = o.isMesh && /^turret_main1_(barrel|rail|muzzle)_2$/.exec(o.name || '');
    if (m) src[m[1]] = o;
  });
  if (!src.barrel || !src.rail || !src.muzzle) return 0;
  let fixed = 0;
  for (let ti = 1; ti <= 4; ti++) {
    const fwd = ti <= 2, dir = fwd ? -1 : 1;
    const xs = fwd ? [-4.2, 0, 4.2] : [4.2, 0, -4.2];
    // Per-turret datum from the station table (superfiring T2/T4
    // sit higher), with the forward pair's exact elev-local
    // offsets — barrel/muzzle centre 0.041 m below the pivot,
    // rail centre 0.539 m above it — so all 12 guns sit at
    // identical elev-local heights, not just identical shapes.
    const st = HB_TURRET_STATIONS[ti - 1];
    const datum = {
      barrel: st.barrelY - 0.041,
      rail: st.barrelY + 0.539,
      muzzle: st.barrelY - 0.041,
    };
    for (const part of ['barrel', 'rail', 'muzzle']) {
      const s = src[part];
      const zOff = part === 'barrel' ? 15.5 : part === 'rail' ? 14.5 : 25.688;
      for (let bi = 1; bi <= 3; bi++) {
        const o = group.getObjectByName(`turret_main${ti}_${part}_${bi}`);
        if (!o || datum[part] === undefined) continue;
        o.geometry = s.geometry;
        o.material = s.material;
        o.scale.copy(s.scale);
        o.position.set(xs[bi - 1], datum[part], dir * zOff);
        if (part === 'rail') o.rotation.set(0, fwd ? 0 : Math.PI, 0);
        else o.rotation.set(fwd ? Math.PI / 2 : -Math.PI / 2, 0, 0);
        fixed++;
      }
    }
  }
  return fixed;
}

export function normalizeHelicarrier(sceneObj) {
  const group = new THREE.Group();
  group.add(sceneObj);
  group.updateMatrixWorld(true);
  hideBadSlabs(group);
  removeDeckBoxFittings(group);
  // Deck extents measured from the deck_top strip in group coords.
  let deckBox = null;
  group.traverse(o => {
    if (o.isMesh && o.name.startsWith('deck_top')) {
      const b = new THREE.Box3().setFromObject(o);
      deckBox = deckBox ? deckBox.union(b) : b;
    }
  });
  const deckLocalY = deckLocalYAt(0);
  const deckHalfX = deckBox ? (deckBox.max.x - deckBox.min.x) / 2 : 38;
  const deckHalfZ = deckBox ? (deckBox.max.z - deckBox.min.z) / 2 : 166.5;
  // Pod centres AND radii from the rotorSpin_* fan meshes (group
  // coords), so the caps/blur discs sit exactly inside their ducts.
  const fans = [];
  group.traverse(o => {
    if (o.isMesh && o.name.startsWith('rotorSpin_')) {
      const b = new THREE.Box3().setFromObject(o);
      const c = b.getCenter(new THREE.Vector3());
      const s = b.getSize(new THREE.Vector3());
      fans.push({ mesh: o, x: c.x, y: c.y, z: c.z, r: Math.max(s.x, s.z) / 2 });
    }
  });
  fans.sort((a, b) => (a.z - b.z) || (a.x - b.x));
  const podLocals = [];
  // v1.4.1 DUCT_Y: the fan plane inside the duct. The STL fan's node
  // origin is at y -7.37 — just below the duct walls' lower lip (-5
  // fwd, -5.6 aft; hull_1/9/10 span -5..+0.3) — so the fan belongs
  // mid-duct at -2.5, with the cap just below it (see
  // buildCarrierDetail). The fan disc is 2.6 m thick, so -2.5 puts it
  // fully inside the duct walls.
  const DUCT_Y = -2.5;
  fans.forEach((f, i) => {
    // v1.4.1: do NOT translate the geometry. The v1.4.0 code did
    // geometry.translate(-f.x, -f.y, -f.z) assuming geometry units ==
    // group units — but the fan meshes are meshopt-quantized
    // (normalized Int16 positions, node scale ~18.89 carrying the
    // size), so the translate corrupted the normalized attribute and
    // dropped the rendered fan disc ~12 m below its duct (world y
    // -20.6..-18 instead of -8.7..-6.1 — the dark slab hanging below
    // the pod in Nicholas's screenshot). The node origin already IS
    // the fan centre (geometry is centred on it, ±1 in x/z, ±0.069
    // in y), so rotation.y spins the fan in place with no translate.
    f.mesh.position.set(f.x, DUCT_Y, f.z);
    f.mesh.name = 'rotorSpin_' + i;
    podLocals.push({ x: f.x, y: DUCT_Y, z: f.z, r: f.r });
  });
  while (podLocals.length < 4) podLocals.push({ x: (podLocals.length % 2 ? -40 : 40), y: deckLocalY + 2, z: (podLocals.length < 2 ? -70 : 70), r: 19 });
  buildCarrierDetail(group, podLocals.slice(0, 4), deckLocalY, deckHalfX, deckHalfZ);
  return { group, deckLocalY, deckHalfX, deckHalfZ, podLocals: podLocals.slice(0, 4), scale: 1 };
}

// v1.9.0: normalise the HELIBATTLESHIP GLB. Same hull as the
// helicarrier (same hull_*/rotorSpin_*/deck_top meshes, same 333 m,
// bow -Z), so the fan/pod measurement is shared — but the ship is
// NOT run through buildCarrierDetail: that adds Ford runway markings,
// a trench infill, island coaming/bridge windows/mast/radar/nav lights
// for the helicarrier's starboard wedge island, and the battleship
// already carries its own centreline superstructure (tower, funnels,
// foremast, radar, bridge windows), its own teak deck with no
// markings, and its own turrets. Only the pod duct caps + blur discs
// are added (the pods spin exactly like the helicarrier's). The
// turret train/elev rigging happens per carrier in
// _buildBattleshipTurrets (after the template clone, like
// _buildWeapons), so the template stays a plain model.
export function normalizeHelibattleship(sceneObj) {
  const group = new THREE.Group();
  group.add(sceneObj);
  group.updateMatrixWorld(true);
  hideBadSlabs(group);
  removeDeckBoxFittings(group);
  canonicalizeBattleshipBarrels(group);
  let deckBox = null;
  group.traverse(o => {
    if (o.isMesh && o.name.startsWith('deck_top')) {
      const b = new THREE.Box3().setFromObject(o);
      deckBox = deckBox ? deckBox.union(b) : b;
    }
  });
  const deckLocalY = deckLocalYAt(0, 'helibattleship');
  const deckHalfX = deckBox ? (deckBox.max.x - deckBox.min.x) / 2 : 38;
  const deckHalfZ = deckBox ? (deckBox.max.z - deckBox.min.z) / 2 : 166.5;
  const fans = [];
  group.traverse(o => {
    if (o.isMesh && o.name.startsWith('rotorSpin_')) {
      const b = new THREE.Box3().setFromObject(o);
      const c = b.getCenter(new THREE.Vector3());
      const s = b.getSize(new THREE.Vector3());
      fans.push({ mesh: o, x: c.x, y: c.y, z: c.z, r: Math.max(s.x, s.z) / 2 });
    }
  });
  fans.sort((a, b) => (a.z - b.z) || (a.x - b.x));
  const podLocals = [];
  const DUCT_Y = -2.5; // same duct plane as the helicarrier
  fans.forEach((f, i) => {
    f.mesh.position.set(f.x, DUCT_Y, f.z);
    f.mesh.name = 'rotorSpin_' + i;
    podLocals.push({ x: f.x, y: DUCT_Y, z: f.z, r: f.r });
  });
  while (podLocals.length < 4) podLocals.push({ x: (podLocals.length % 2 ? -40 : 40), y: deckLocalY + 2, z: (podLocals.length < 2 ? -70 : 70), r: 19 });
  // Duct caps + blur discs (same construction as buildCarrierDetail's
  // pod section — the fans need them, the rest of that function is
  // helicarrier-only).
  podLocals.slice(0, 4).forEach((p, i) => {
    const r = p.r || 19;
    const cap = new THREE.Mesh(new THREE.CircleGeometry(r * 0.98, 28), DM.ductDark);
    cap.rotation.x = -Math.PI / 2;
    cap.position.set(p.x, p.y - 1.8, p.z);
    cap.name = 'podDuctCap_' + i;
    group.add(cap);
    const asm = new THREE.Group();
    asm.position.set(p.x, p.y, p.z);
    asm.name = 'rotorAsm_' + i;
    const blur = new THREE.Mesh(new THREE.CircleGeometry(r * 0.94, 28),
      new THREE.MeshBasicMaterial({ color: 0x2a2e33, transparent: true, opacity: 0.04, side: THREE.DoubleSide, depthWrite: false }));
    blur.rotation.x = -Math.PI / 2;
    blur.position.y = 1.15;
    blur.name = 'rotorBlur_' + i;
    asm.add(blur);
    group.add(asm);
  });
  // VLS pod launch points (local coords, cell tops) for the rocket
  // volley — one per pod group, top of the raised hatch lids.
  const mslPods = [];
  group.traverse(o => {
    // v1.9.0 fix: the pod nodes are plain Object3Ds in the loaded GLB,
    // not Groups — the old `o.type === 'Group'` test matched nothing
    // and every battleship sailed with zero VLS pods (probe: mslPods 0,
    // volleys fell back to the stern deck point).
    if (/^pod_msl_\d+$/.test(o.name)) {
      mslPods.push({ x: o.position.x, y: o.position.y + 7.8, z: o.position.z });
    }
  });
  mslPods.sort((a, b) => (a.z - b.z) || (a.x - b.x));
  return { group, deckLocalY, deckHalfX, deckHalfZ, podLocals: podLocals.slice(0, 4), scale: 1, shipType: 'helibattleship', mslPods };
}

export function normalizeJet(sceneObj) {
  const box = new THREE.Box3().setFromObject(sceneObj);
  const size = box.getSize(new THREE.Vector3());
  const ctr = box.getCenter(new THREE.Vector3());
  const scale = 18.79 / size.z;
  const inner = new THREE.Group();
  inner.add(sceneObj);
  sceneObj.position.set(-ctr.x, -ctr.y, -ctr.z);
  inner.scale.setScalar(scale);
  inner.rotation.y = Math.PI; // nose +Z (GLB) -> nose -Z (game)
  const group = new THREE.Group();
  group.add(inner);
  group.traverse(o => {
    if (o.name === 'helmet.002' || o.name === 'helmet002') o.visible = false; // v1.7.0 B6: the real name is helmet002 — the old check never fired
    if (o.name === 'Canopy' && o.material) {
      // v1.7.0 B6: the GLB canopy is MeshPhysicalMaterial with
      // transmission 1 but transparent FALSE, so it renders as a dark
      // opaque hump. Plain transparent physical glass instead.
      o.material = new THREE.MeshPhysicalMaterial({ color: 0xa8c8d8, transparent: true, opacity: 0.25, roughness: 0.05, metalness: 0, transmission: 0, depthWrite: false, side: THREE.FrontSide });
    }
  });
  return { group, scale };
}

// Decode a base64 string to an ArrayBuffer (atob -> binary string -> bytes).
function b64ToArrayBuffer(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

export async function loadModels() {
  const [heli, hb, jet] = await Promise.all([
    loader().parseAsync(b64ToArrayBuffer(HELICARRIER_B64), ''),
    loader().parseAsync(b64ToArrayBuffer(HELIBATTLESHIP_B64), ''),
    loader().parseAsync(b64ToArrayBuffer(FA18_B64), ''),
  ]);
  return { heli: normalizeHelicarrier(heli.scene), hb: normalizeHelibattleship(hb.scene), jet: normalizeJet(jet.scene) };
}

// Tint a cloned carrier group for the enemy side (crimson hull/island/pods).
// v1.4.0: the STL meshes are hull_*, island_6 and deck_outer (pod/side
// decks); the procedural duct caps stay dark and the STL fans
// (rotorSpin_*) and the Ford deck texture (deck_top) stay as-is —
// the old model's duct_ring_/hullCore/sternTransom/bowCap/islandCore/
// islandCoaming/podSponson_ meshes no longer exist.
export function applyEnemyLivery(group, shipType) {
  group.traverse(o => {
    if (!o.isMesh) return;
    o.material = o.material.clone();
    const n = o.name;
    if (n.startsWith('hull_') || n.startsWith('island_') || n === 'deck_outer') {
      o.material.color.setHex(0x7a2e26);
    }
    // v1.9.0: the battleship's turret housings read as part of her
    // hull, so they take the crimson too — barrels, rails and muzzles
    // keep their gunmetal (they are not in this name list).
    if (shipType === 'helibattleship' && /^turret_main\d_(plinth|barbette|housing|glacis|roof|detail)$/.test(n)) {
      o.material.color.setHex(0x7a2e26);
    }
  });
}

const _bpV = new THREE.Vector3(); // BreakupPiece cut-face scratch
const _settleQA = new THREE.Quaternion(), _settleQB = new THREE.Quaternion(); // v1.7.4: rest-settling alignment scratch
const _settleQY = new THREE.Quaternion(); // v1.8.1: heading-steer yaw scratch
const _settleYAxis = new THREE.Vector3(0, 1, 0); // v1.8.1: world-up axis for the heading steer
const _settleVA = new THREE.Vector3(), _settleVB = new THREE.Vector3(), _settleVC = new THREE.Vector3(); // v1.7.4: rest-settling axis scratch
// v1.6.0 B1: piece world-box scratch (see BreakupPiece.pieceBoxCorners).
const _bpBox = { minY: 0, maxY: 0, minX: 0, minZ: 0, cx: 0, cy: 0, cz: 0 };
// v1.4.0 venting pool guards (research §5): cut-face venting stops
// emitting once live sprites exceed 300 of S_MAX (420) or live
// particles exceed 1200 of P_MAX (1600) — the pools are shared
// stealers. The detonation bursts themselves peak ~900–1100 particles
// (pre-existing double magazineSecondary + hitFX), so a 50% particle
// guard would silence venting for the first seconds after every
// detonation; 1200 still leaves 25% headroom for fires elsewhere.
const S_MAX_GUARD = 300, P_MAX_GUARD = 1200;

// v1.7.7: the ventral railgun turret's local AABB (carrier frame).
// It hangs below the bow keel (housing bottom -21.1 vs keel -17.2 at
// z -140), so in a nose-down attitude it IS the lowest point — up to
// ~8 m below the bow keel. The hull-bottom heightfield is built from
// the pristine template (before _buildWeapons), so it never includes
// the turret: the lowest-point helpers take the min of the field and
// the turret's lowest rotated corner. Turret d-range [134, 158]
// (local z -158..-134).
const TURRET_AABB = { x: 3.4, yLo: -21.1, yHi: -17.1, zLo: -158, zHi: -134 };
function turretLowOff(m) {
  let min = Infinity;
  for (const x of [-TURRET_AABB.x, TURRET_AABB.x])
    for (const y of [TURRET_AABB.yLo, TURRET_AABB.yHi])
      for (const z of [TURRET_AABB.zLo, TURRET_AABB.zHi]) {
        const off = m[1] * x + m[5] * y + m[9] * z;
        if (off < min) min = off;
      }
  return min;
}

export class BreakupPiece {
  constructor(scene, group, vy, rollRate, pitchRate, yawRate, vx = 0, vz = 0) {
    this.id = ++_pieceSeq;
    this.group = group; this.scene = scene;
    this.vy = vy; this.vx = vx; this.vz = vz; // v1.2.0: pieces inherit the
    // carrier's velocity plus a separation impulse from the blast, so
    // they fly apart ballistically instead of dropping straight down.
    this.rollRate = rollRate; this.pitchRate = pitchRate; this.yawRate = yawRate;
    this.state = 'falling'; this.sinkT = 0; this.y = group.position.y;
    this.roll = group.rotation.z; this.pitch = group.rotation.x; this.heading = -group.rotation.y;
    this.impactY = 0; this.bubbleT = 0; this.boilT = 0;
    this.clipMats = []; // v1.3.2: materials whose clip planes follow the piece
    // v1.4.0 fragmentation + mass: set by _mkPiece — segLen (m), reason
    // ('detonation' | structural | 'water impact'), capMeshes (hot-band
    // fade), petalGroups (hinge reveal), cutFaces [{lx,ly,lz}] (vent /
    // shed emitters, local coords), bornT (game time of release).
    this.massKg = PHYSICS.MASS; // v1.9.0: parent carrier's mass (battleship pieces are heavier) — set in _separatePiece / _spawnAssemblyPiece
    this.segLen = 60; this.reason = 'structural'; this.capMeshes = [];
    this.petalGroups = []; this.cutFaces = []; this.bornT = 0;
    this.sinkDur = 30; this.impactRoll = 0; this.petalT = 0;
    this._shedAcc = 0; this._ventT = 0; this._fadeT = 0; this._hotFadeDone = false;
    this.ventCount = 0; this.shedCount = 0; // probe counters (research §7 venting check)
    // v1.5.0: per-piece fall identity (see the re-derivation above
    // addDiagonalCap). massFrac/areaFrac/dragK default to a uniform-
    // density hull section (vt 291 m/s flat); assemblies and debris
    // set them explicitly. cookoffs: pending D11 bursts transferred
    // from the breakup plan at release (times are seconds after
    // bornT). imploded: D14 fired once. rockAmp: D3/§3 flutter —
    // a long flat piece rocks with growing amplitude before shedding.
    this.massFrac = null; this.areaFrac = 1; this.dragK = 1;
    this.cookoffs = []; this.imploded = false; this.rockAmp = 0;
    this.rockT = 0; this.smokeTrail = false; this.burning = false;
    this.assembly = null; // 'island' | 'pod' | 'strip' | 'remnant' | null
    // v1.6.0 duplicates fix (B): a HELD piece is a segment that has
    // been spawned as a piece but not yet released — it rides with the
    // carrier (transform driven by updateBreakup) until its releaseAt,
    // when _armPiece gives it motion. While held it has no physics of
    // its own and is not a collision body (see solidBodies).
    this.held = false;
    this.halfBeamOverride = null; this.halfHOverride = null;
    this.fieldShift = null; // v1.7.3: carrier-local -> piece-local offset for the heightfield (deck slices are recentered; null = identity)
    this.centreLocal = null; // {x,y,z} centre offset in group-local space
    this._cookAcc = 0; this._trailT = 0; this._rockShedT = 0;
    scene.add(group);
  }
  // v1.4.2: same real freefall as the whole hull (see PHYSICS.FALL_*):
  // a = -g + a_drag, with the piece's own projected area and mass
  // (uniform linear density: both scale with segLen, so the drag
  // coefficient k equals the whole-hull value and the flat terminal
  // velocity is the same 291 m/s). The old pieceVt (36-54 m/s) with a
  // tau=2.5 s chase gave ~18 m/s^2 initial acceleration — the same
  // faster-than-g error as the hull. Pieces now fall at g and are
  // still accelerating at the sea.
  // v1.9.13 Workstream E: this piece's own centre in world coords.
  // The group origin is the PARENT SHIP's origin, so anything
  // emitted at group.position (cook-offs, bubbles, boil, foam
  // ring, shed debris) floated at empty midships for bow/stern
  // segments. Assembly/deck-slice pieces are centred on their
  // group origin (centreLocal 0, segCentre 0) and are unaffected.
  centreWorld(out) {
    this.group.updateWorldMatrix(true, false);
    return out.set((this.centreLocal && this.centreLocal.x) || 0, 2,
      -(this.segCentre || 0) + ((this.centreLocal && this.centreLocal.z) || 0))
      .applyMatrix4(this.group.matrixWorld);
  }
  // Cut-face world position (cap centroid), for venting/shedding.
  cutFaceWorld(i, out) {
    const f = this.cutFaces[i % this.cutFaces.length];
    this.group.updateWorldMatrix(true, false);
    return out.set(f.lx, f.ly, f.lz).applyMatrix4(this.group.matrixWorld);
  }
  // v1.7.2 (sinking solidity): this piece's MAIN collision box in
  // local space — the same box pieceBodies() in collisions.js builds
  // (sub-box 0; diagonal wedges are end caps of the same section).
  // {cx, cy, cz} is the box centre, {hx, hy, hz} its half-extents.
  boxParams() {
    const hb = this.halfBeamOverride || 42;
    let cy, hy;
    if (this.assembly) { cy = 0; hy = this.halfHOverride || 3; }
    else if (this.segLo !== undefined && this.segLo <= -47 && this.segHi >= -98) { cy = -5; hy = 25; }
    else { cy = -12; hy = 18; }
    const hz = (this.segLen || 60) / 2;
    const cx = (this.centreLocal && this.centreLocal.x) || 0;
    const cz = -(this.segCentre || 0) + ((this.centreLocal && this.centreLocal.z) || 0);
    return { cx, cy, cz, hx: hb, hy, hz };
  }
  // v1.7.2 (sinking solidity): world height of this piece's top
  // surface at world (x, z) — the surface another wreck rests on when
  // she lands on this piece. The piece's box top face (local y =
  // cy+hy — the deck for a hull piece, the island top for an island
  // segment) evaluated at (x, z) for the piece's live attitude.
  topAt(x, z) {
    this.group.updateWorldMatrix(true, false);
    const b = this.boxParams();
    if (!this.assembly) {
      // v1.9.14.1: support surface is the DECK, not the collision
      // box top (+6, or +20 for island segments across the whole
      // footprint — pieces rested 9.7-23.7 m above the visible
      // deck on a phantom surface). Deck local Y ~0 heli / -3.7 BB.
      const deckTop = (this.parentCarrier && this.parentCarrier.shipType === 'helibattleship') ? -3.7 : 0;
      const bottom = b.cy - b.hy;
      return topFaceHeightAt(this.group.matrixWorld,
        { x: b.cx, y: (deckTop + bottom) / 2, z: b.cz },
        { x: b.hx, y: (deckTop - bottom) / 2, z: b.hz }, x, z);
    }
    return topFaceHeightAt(this.group.matrixWorld, { x: b.cx, y: b.cy, z: b.cz }, { x: b.hx, y: b.hy, z: b.hz }, x, z);
  }
  // v1.6.0 B1: the piece's world-space box, from its own geometry —
  // never the carrier origin. Hull pieces span local x ±halfBeam
  // (centred on centreLocal.x), y keel -34 to deck +6 (+34 with an
  // island segment — the measured solid-mesh extents, 27 Nov), z -segHi..-segLo (local z = -d). Assemblies are
  // centred on their own origin with (halfBeamOverride,
  // halfHOverride, segLen/2). Fills `out` with minY/maxY, the lowest
  // corner's (minX, minZ) for the sea sample, and the box centre.
  pieceBoxCorners(out) {
    const g = this.group;
    g.updateWorldMatrix(true, false);
    const m = g.matrixWorld.elements;
    const hb = this.halfBeamOverride || 42;
    const cx = (this.centreLocal && this.centreLocal.x) || 0;
    let yLo, yHi;
    if (this.assembly) {
      const hh = this.halfHOverride || 3;
      yLo = -hh; yHi = hh;
    } else {
      yLo = -34;
      yHi = (this.segLo !== undefined && this.segLo <= -47 && this.segHi >= -98) ? 34 : 6;
    }
    let zLo, zHi;
    if (this.segLo !== undefined && this.segHi !== undefined) { zLo = -this.segHi; zHi = -this.segLo; }
    else { const c = -(this.segCentre || 0), h = (this.segLen || 60) / 2; zLo = c - h; zHi = c + h; }
    const xs = [cx - hb, cx + hb], ys = [yLo, yHi], zs = [zLo, zHi];
    let minY = Infinity, maxY = -Infinity, minX = 0, minZ = 0, cxW = 0, cyW = 0, czW = 0;
    for (const x of xs) for (const y of ys) for (const z of zs) {
      const wx = m[0] * x + m[4] * y + m[8] * z + m[12];
      const wy = m[1] * x + m[5] * y + m[9] * z + m[13];
      const wz = m[2] * x + m[6] * y + m[10] * z + m[14];
      if (wy < minY) { minY = wy; minX = wx; minZ = wz; }
      if (wy > maxY) maxY = wy;
      cxW += wx; cyW += wy; czW += wz;
    }
    out.minY = minY; out.maxY = maxY; out.minX = minX; out.minZ = minZ;
    out.cx = cxW / 8; out.cy = cyW / 8; out.cz = czW / 8;
    return out;
  }
  // v1.6.0 B2: per-fragment buoyancy — equilibrium draft (metres the
  // lowest corner sits below the sea) and flood time (seconds to flood
  // from equilibrium to fully submerged). Hull sections are big sealed
  // boxes (~6 m draft); island/pod/strip are light and ride high;
  // pulverised remnants are negatively buoyant and sink at once.
  // v1.6.3: `buoy` is the buoyancy ratio at full submersion (displaced
  // water mass / piece mass) for the plunge branch — >1 floats back
  // up, <1 keeps sinking. A sealed hull section is mostly air (1.35);
  // a deck slab is a steel plate with trapped air (1.1); a solid
  // steel chunk is 0.7.
  _buoyancy() {
    // v1.9.14.1 (Nicholas: fragments perched on the surface): draft
    // is now a real fraction of the part's own height / the ship's
    // design draft, not a token 0.4-6 m. A hull section floats at
    // the parent ship's draft (12 m heli / 14 m BB — hull partially
    // submerged, as a real floating section sits); assemblies float
    // with ~40% of their measured height submerged. The old values
    // (hull 6, island 0.8, pod 1.2, turret 0.5) left sections
    // riding with the broad hull clear of the water — perched.
    const hh = this.halfHOverride || 3;
    if (this.assembly === 'island') return { draft: Math.max(2, hh * 0.8), floodDur: 150, buoy: 1.25 };
    if (this.assembly === 'pod') return { draft: Math.max(1.5, hh * 0.8), floodDur: 80, buoy: 1.15 };
    if (this.assembly === 'strip') return { draft: 0.4, floodDur: 180, buoy: 1.2 };
    if (this.assembly === 'turret') return { draft: Math.max(1.5, hh * 0.9), floodDur: 30, buoy: 0.9 }; // v1.9.0: a turret is a mostly-solid steel box (housing + 3 barrels) — floods fast, barely buoyant
    if (this.assembly === 'deck') return { draft: 8, floodDur: 60, buoy: 1.1 };
    if (this.assembly === 'remnant') return { draft: 0, floodDur: 6, buoy: 0.7 };
    const shipDraft = (this.parentCarrier && this.parentCarrier.draftM) || CARRIER_DRAFT_M;
    return { draft: shipDraft, floodDur: this.sinkDur || 30, buoy: 1.35 };
  }
  update(dt, ctx) {
    // v1.6.0 duplicates fix (B): a held piece does not integrate — the
    // carrier drives its transform (updateBreakup) and re-aims its clip
    // planes there. Its own fall starts at release (_armPiece).
    if (this.held) return;
    if (this.state === 'falling') {
      const lenFrac = Math.max(20, this.segLen || 60) / 333;
      // v1.5.0: piece drag/mass from the piece's own identity (see the
      // re-derivation above addDiagonalCap): area scales with the
      // piece's planform and dragK, mass with massFrac. A hull section
      // keeps lenFrac for both (vt 291 m/s, as before); an island, a
      // pod, a deck strip or pulverised debris falls at its own vt
      // (114 / 116 / 46 / ~110 m/s — measured 2026-11-27, see the table
      // above addDiagonalCap; remnant vt updated v1.6.2 with the chunk)
      // path by ballistic coefficient (TWA 800 debris zones).
      const area = fallProjectedArea(this.pitch, this.roll) * lenFrac * (this.areaFrac || 1) * (this.dragK || 1);
      const mass = (this.massKg || PHYSICS.MASS) * (this.massFrac !== null && this.massFrac !== undefined ? this.massFrac : lenFrac); // v1.9.0: battleship pieces carry her extra mass
      this.vy += (-9.81 + fallDragAccel(this.vy, area, mass)) * dt;
      this.y += this.vy * dt;
      // Ballistic drift: horizontal velocity decays with air drag,
      // τ = 0.13·L s (audit §1) — a 60 m section keeps its separation
      // speed for ~8 s, a 150 m half-ship for ~20 s.
      const drag = Math.exp(-dt / (0.13 * Math.max(20, this.segLen || 60)));
      this.vx *= drag; this.vz *= drag;
      this.group.position.x += this.vx * dt;
      this.group.position.z += this.vz * dt;
      // v1.4.0 mass (audit F4): tumbling decays in air, τ≈8 s — pieces
      // settle instead of spinning at a constant rate all the way down.
      const rDecay = Math.exp(-dt / 8);
      this.rollRate *= rDecay; this.pitchRate *= rDecay; this.yawRate *= rDecay;
      // v1.5.0 §3 flutter: a long flat piece falling flat hunts for a
      // stable attitude — it rocks nose-up/nose-down with GROWING
      // amplitude, loading the fracture planes cyclically. The rock is
      // a pitch oscillation on top of the tumble (it never drives the
      // rates — it is a visible attitude wobble), and once the
      // amplitude passes ~6° the piece sheds a burst of small debris
      // (the crack growing under cyclic load) every ~2 s.
      if (this.rockAmp > 0) {
        this.rockT += dt;
        this.rockAmp = Math.min(0.12, this.rockAmp + dt * 0.012);
        this.pitch += Math.sin(this.rockT * 1.5) * this.rockAmp * dt * 2;
        this._rockShedT -= dt;
        if (this.rockAmp > 0.1 && this._rockShedT <= 0) {
          this._rockShedT = 2;
          this.centreWorld(_bpV); // v1.9.13 E: shed at the piece, not ship origin
          ctx.vfx.burst(_bpV.x, _bpV.y, _bpV.z, 8, [0.4, 0.4, 0.4], 3, 1, false, { x: this.vx || 0, y: this.vy || 0, z: this.vz || 0 });
        }
      }
      // v1.5.0 D5: a torn-off pod's rotor keeps spinning while attached
      // to the piece, decaying over ~6 s (gyroscopic stiffness while
      // spinning, then tumble once it slows).
      if (this.spinMesh) {
        this.spinRate *= Math.exp(-dt / 6);
        this.spinMesh.rotation.y += this.spinRate * dt;
      }
      this.roll += this.rollRate * dt; this.pitch += this.pitchRate * dt; this.heading += this.yawRate * dt;
      this.group.position.y = this.y;
      this.group.rotation.set(this.pitch, -this.heading, this.roll);
      // v1.6.2: the detached-assembly smoke trail is gone — one black
      // sprite every 0.4 s behind a falling piece read as a floating
      // line of black orbs. No replacement; the piece itself is the visual.
      // v1.5.0 D11: cook-offs transferred from the breakup plan fire
      // here, on the piece, on the compressed real clock (see breakUp)
      // — including after the piece has left the ship. Visual/audio
      // only, as always.
      this._fireCookoffs(dt, ctx);
      // Petals revealed by the hinge over 0.25 s after release.
      if (this.petalT < 1) {
        this.petalT = Math.min(1, this.petalT + dt / 0.25);
        const s = Math.max(0.001, this.petalT);
        for (const pg of this.petalGroups) pg.scale.setScalar(s);
      }
      // Shedding: torn edges throw sparks while fresh — ~6–12/s/piece
      // for the first ~8 s, fading as the edges cool (research §4.4).
      // Budget: 6 pieces × 10/s × ~1 s life ≈ 60 live particles.
      const tSince = (ctx.time || 0) - (this.bornT || 0);
      const tumble = Math.abs(this.rollRate) + Math.abs(this.pitchRate);
      const rate = 9 * (0.5 + tumble) * Math.exp(-tSince / 8);
      this._shedAcc += rate * dt;
      if (this._shedAcc >= 1 && this.cutFaces.length) {
        this._shedAcc -= 1;
        this.shedCount++;
        const w = this.cutFaceWorld(0, _bpV);
        // v1.9.13 Workstream E: shed sparks inherit the piece's
        // velocity — emitted matter moves with its source, it is
        // not left hanging where the piece was a second ago.
        ctx.vfx.spawnParticle(w.x + (Math.random() - 0.5) * 8, w.y + (Math.random() - 0.5) * 6, w.z + (Math.random() - 0.5) * 8,
          this.vx + (Math.random() - 0.5) * 4, this.vy + 1 + Math.random() * 3, this.vz + (Math.random() - 0.5) * 4, 0.6 + Math.random() * 0.7, 1, 0.5, 0.1, -3);
      }
      // Cut-face venting (research §5): detonation cuts vent flame for
      // the first 10 s after release, structural cuts embers only
      // (v1.6.2: the black smoke sprite is gone — it lined every tear
      // with floating black orbs); one emission per face per 0.5 s,
      // pool-guarded (never assume a spawn survives; halve the rate
      // under pool pressure).
      if (this.cutFaces.length && tSince < 12) {
        this._ventT -= dt;
        if (this._ventT <= 0) {
          this._ventT = 0.5;
          const spritesLive = ctx.vfx.liveSprites ? ctx.vfx.liveSprites() : 0;
          const partsLive = ctx.vfx.liveParticles ? ctx.vfx.liveParticles() : 0;
          if (spritesLive < S_MAX_GUARD && partsLive < P_MAX_GUARD) {
            for (let i = 0; i < this.cutFaces.length; i++) {
              this.ventCount++;
              const w = this.cutFaceWorld(i, _bpV);
              if (this.reason === 'detonation' && tSince < 10) {
                // v1.9.13 Workstream E: vent flame rides the piece
                // (velocity inherited, growth capped — grow 3 over
                // 0.4 s ballooned it to ~40 m of detached glow).
                const vf = ctx.vfx.spawnSprite(w.x, w.y, w.z, 0.4, 12, 12, 1.2, 0xff8c2e, 0.9);
                vf.vx = this.vx; vf.vy = this.vy + 3; vf.vz = this.vz;
              }
              // v1.6.2: the black cut-face smoke sprite is gone — one
              // per face per 0.5 s, it lined the tear with floating
              // black orbs. The cut still vents flame (detonation) and
              // embers below.
              for (let e = 0; e < 3; e++) {
                ctx.vfx.spawnParticle(w.x, w.y, w.z, this.vx + (Math.random() - 0.5) * 3, this.vy + 3 + Math.random() * 2, this.vz + (Math.random() - 0.5) * 3, 0.8, 1, 0.5, 0.1, -6);
              }
            }
          }
        }
      }
      // Hot-band fade: once per game second, lerp the hot cap vertices
      // toward torn steel — the fresh detonation glow cools over ~20 s.
      this._fadeT -= dt;
      if (this._fadeT <= 0) {
        this._fadeT = 1;
        for (const cap of this.capMeshes) {
          if (!cap.userData.hotFade || cap.userData.hotFade <= 0) continue;
          cap.userData.hotFade -= 1;
          const colAttr = cap.geometry.attributes.color;
          const steel = { r: 0.2, g: 0.22, b: 0.24 };
          for (const idx of cap.userData.hotIdx || []) {
            const f = 0.12; // ~12% per second toward steel
            colAttr.setXYZ(idx,
              colAttr.getX(idx) + (steel.r - colAttr.getX(idx)) * f,
              colAttr.getY(idx) + (steel.g - colAttr.getY(idx)) * f,
              colAttr.getZ(idx) + (steel.b - colAttr.getZ(idx)) * f);
          }
          colAttr.needsUpdate = true;
        }
      }
      // v1.6.0 B1: water entry is anchored to the piece's own lowest
      // corner, not the carrier origin — the old origin test fired the
      // splash up to 151 m early or 31 m late, and the sink curve below
      // jumped the group origin to the sea in one frame. The splash
      // lands at the lowest corner's position on the water.
      // v1.7.7: the TRUE lowest visual point (heightfield + ventral
      // turret, at the live attitude), against the LOCAL wave height
      // at that point — not the box corner, whose fixed -34 m keel
      // overhangs the real hull by up to ~40 m on a tilted piece and
      // fired the splash up to 12 m early, while the hull was still
      // 12 m above the water (Nicholas's symptom (b)). Falls back to
      // the box when the heightfield is unavailable.
      const lowOffP = this._visualLowOff();
      const lowY = this.y + (lowOffP !== null && lowOffP !== undefined ? lowOffP : (this.pieceBoxCorners(_bpBox).minY - this.y));
      const vc = this._visCache;
      const lowX = (vc && vc.lowX !== undefined) ? vc.lowX : this.x;
      const lowZ = (vc && vc.lowZ !== undefined) ? vc.lowZ : this.z;
      const seaH = ctx.sea.waveHeight(lowX, lowZ, ctx.time);
      if (lowY <= seaH) {
        this.impactY = seaH;
        this.impactRoll = this.roll;
        // v1.4.0: a piece that hits nose-first gains a one-off pitch
        // kick toward its heavy end (research §4.2).
        if (Math.abs(this.pitch) > 0.15) this.pitchRate += Math.sign(this.pitch) * 0.15;
        ctx.vfx.splash(lowX, seaH, lowZ, Math.abs(this.vy));
        ctx.vfx.burst(lowX, seaH + 2, lowZ, 30, [0.9, 0.9, 0.9], 8, 6);
        // v1.6.3: the piece does NOT stop dead at the surface — it
        // PLUNGES. The impact velocity carries into the water (see the
        // 'plunging' branch below): water drag + buoyancy decelerate it
        // over 1-2 s, and it hands over to sinking/floating already
        // submerged. The old direct handover discarded the impact
        // velocity — the sinking curve starts at zero speed and the
        // floating chase at 5 m/s, so pieces hung at the surface easing
        // down for 20-30 s, and later pieces stacked on the stopped
        // ones in mid-air (the frozen floating triangles).
        this.state = 'plunging'; this._plungeT = 0;
      }
    } else if (this.state === 'plunging') {
      // v1.6.3: water entry is a plunge, not a stop. The piece keeps
      // its impact velocity; water drag (ramped by submerged fraction,
      // so a tilted piece pierces deep and a flat piece slaps) and
      // buoyancy (per-part, from _buoyancy) decelerate it over 1-2 s.
      // When it has slowed it hands over to the sinking/floating
      // branch ALREADY SUBMERGED — the slow curves below never run at
      // the surface, so no piece hovers over the water easing down,
      // and no later piece can stack on a stopped one in mid-air.
      this._plungeT = (this._plungeT || 0) + dt;
      const lenFracP = Math.max(20, this.segLen || 60) / 333;
      const massP = (this.massKg || PHYSICS.MASS) * (this.massFrac !== null && this.massFrac !== undefined ? this.massFrac : lenFracP); // v1.9.0: battleship pieces carry her extra mass
      const areaP = fallProjectedArea(this.pitch, this.roll) * lenFracP * (this.areaFrac || 1) * (this.dragK || 1);
      const kW = 0.5 * 1025 * 1.0 * areaP / massP; // water drag (water ~840x air)
      const pbox = this.pieceBoxCorners(_bpBox);
      const seaHp = ctx.sea.waveHeight(pbox.cx, pbox.cz, ctx.time);
      const boxHp = Math.max(1, pbox.maxY - pbox.minY);
      const subFrac = Math.max(0, Math.min(1, (seaHp - pbox.minY) / boxHp));
      const bp = this._buoy || (this._buoy = this._buoyancy());
      const buoyR = bp.buoy !== undefined ? bp.buoy : 1.0;
      // Net vertical accel: gravity minus the buoyancy of the
      // submerged part, minus water drag (grows with submersion).
      this.vy += (-9.81 * (1 - buoyR * subFrac) - kW * subFrac * this.vy * Math.abs(this.vy)) * dt;
      this.y += this.vy * dt;
      // Horizontal drift dies fast in water; tumbling decays too.
      const dragP = Math.exp(-dt * 0.6);
      this.vx *= dragP; this.vz *= dragP;
      this.group.position.x += this.vx * dt;
      this.group.position.z += this.vz * dt;
      const rDecayP = Math.exp(-dt / 8);
      this.rollRate *= rDecayP; this.pitchRate *= rDecayP; this.yawRate *= rDecayP;
      this.roll += this.rollRate * dt * 0.3;
      this.pitch += this.pitchRate * dt * 0.3;
      this.heading += this.yawRate * dt * 0.3;
      this.group.position.y = this.y;
      this.group.rotation.set(this.pitch, -this.heading, this.roll);
      // Floor: a plunging piece that reaches the seabed rests there.
      // v1.7.2: the LOCAL floor at her position, not a flat depth.
      // v1.7.3: rest on the VISUAL lowest point (keel fin / pylon
      // tip), not the box corner — the box snap buried rolled pieces
      // by ~30 m and left deck slices hovering. _visualFloorRestY
      // puts the visual lowest point 1.5 m into the local floor.
      const vRestP = this._visualFloorRestY();
      const fbP = this.pieceBoxCorners(_bpBox);
      const flP = this._floorY();
      if ((vRestP !== null && vRestP !== undefined && this.y <= vRestP) || fbP.minY <= flP) {
        if (vRestP !== null && vRestP !== undefined) { this.y = vRestP; }
        else { this.y += flP - fbP.minY; }
        this.group.position.y = this.y;
        this.state = 'rested'; this.vy = 0; this.vx = 0; this.vz = 0;
        this.rollRate = 0; this.pitchRate = 0; this.yawRate = 0;
      } else if (this.vy > -3 || this._plungeT > 6) {
        // Slowed (or timed out): hand over to the surface branch,
        // already submerged. Buoyant pieces float up to their draft;
        // negatively buoyant ones take the deep curve from here.
        if (bp.floodDur <= 8) {
          this.state = 'sinking'; this.sinkT = 0; this._deepStartY = this.y;
          this._scaleSinkDurForFloor(); // v1.7.1: keep the sink speed, stretch the time
        } else {
          this.state = 'floating'; this.floodF = 0; this._buoy = bp; this.vy = 0; this._floatT = 0; // v1.7.7 §10: no stale fall velocity — bodyVel reads p.vy for pair-closing; v1.8.2: float clock for the roll righting below
          this._floodSide = Math.sign(this.rollRate) || (this.roll >= 0 ? 1 : -1);
        }
      }
      this._fireCookoffs(dt, ctx);
    } else if (this.state === 'floating') {
      // v1.6.0 B2: the piece rides at its equilibrium draft, bobbing
      // with the live sea and listing/trimming as it floods. It only
      // leaves the surface by sinking once fully flooded — never by
      // popping, never flat like a stone unless the physics says so.
      // v1.7.3: the waterline is controlled by the BROAD hull bottom
      // (_visualBroadLowOff), not the box centre. The box chase put
      // the box bottom (the keel fin, 21 m below the broad hull) at
      // `draft` under the surface, so the broad hull — the part the
      // eye reads as the ship — rode 12-21 m ABOVE the water
      // (floatgap probe; Nicholas's screenshot). Chasing the broad
      // bottom puts the hull at the waterline with the keel fin
      // submerged below it, as a real floating section sits. The
      // draft grows with flooding from b.draft to the visual height
      // (top − broad bottom), so the piece is fully submerged just
      // as it hands over to sinking. Falls back to the box chase
      // when the visual reference is unavailable.
      const b = this._buoy || (this._buoy = this._buoyancy());
      this.floodF = Math.min(1, (this.floodF || 0) + dt / b.floodDur);
      const box = this.pieceBoxCorners(_bpBox);
      const seaH = ctx.sea.waveHeight(box.cx, box.cz, ctx.time);
      const broadLow = this._visualBroadLowOff();
      if (broadLow !== null && broadLow !== undefined) {
        const visTopOff = box.maxY - this.y;
        const visH = Math.max(1, visTopOff - broadLow);
        const draft = b.draft + this.floodF * (visH - b.draft);
        const targetY = seaH - draft - broadLow;
        // v1.8.2 (draft): the initial settle to the equilibrium
        // waterline is fast — a buoyant section dropped at the surface
        // finds its waterline in ~1-2 s, it does not ride on its keel
        // fin for ~5 s while a 5 m/s chase catches up from 20+ m above
        // equilibrium (draft2 probe: the broad hull sat 10 m above the
        // water at float entry). The rate is proportional when far (up
        // to 20 m/s) and 5 m/s near equilibrium, so the slow flooding
        // descent is untouched.
        const errY = targetY - this.y;
        const rateY = Math.max(5, Math.min(20, Math.abs(errY) * 0.5));
        const dy = Math.max(-rateY * dt, Math.min(rateY * dt, errY));
        this.y += dy; this.group.position.y = this.y;
      } else {
        const boxH = Math.max(1, box.maxY - box.minY);
        const halfV = boxH / 2;
        const draft = b.draft + this.floodF * (boxH - b.draft);
        const err = (seaH + halfV - draft) - box.cy;
        const rateY = Math.max(5, Math.min(20, Math.abs(err) * 0.5));
        const dy = Math.max(-rateY * dt, Math.min(rateY * dt, err));
        this.y += dy; this.group.position.y = this.y;
      }
      // Horizontal drift decays in water; tumbling decays too.
      const drag = Math.exp(-dt * 0.6);
      this.vx *= drag; this.vz *= drag;
      this.group.position.x += this.vx * dt;
      this.group.position.z += this.vz * dt;
      const rDecay = Math.exp(-dt / 8);
      this.rollRate *= rDecay; this.pitchRate *= rDecay; this.yawRate *= rDecay;
      this.roll += this.rollRate * dt * 0.3;
      this.pitch += this.pitchRate * dt * 0.3;
      this.heading += this.yawRate * dt * 0.3;
      // Flooding list/trim (intact model): the list grows toward the
      // flood side as compartments fill, bow-first trim, wave-slope
      // coupling while near the surface. A floating section also
      // RIGHTS itself toward level as the tumble dies — a 110 m piece
      // that touched corner-first at 60° roll must settle onto the
      // water, not hang tilted for the rest of the round.
      // v1.8.2 (draft): the impact roll DECAYS with float time
      // (τ = 8 s), not just with flooding — the old target kept
      // impactRoll × (1 − floodF×0.5), so a piece born at 60° roll held
      // ~45° for the minutes its flood took (stuck3 probe: a section
      // floated at 58° roll for 85+ s, towering 100 m above the
      // water). The flood-side list (≤ 0.35 rad) is kept — that is the
      // physical list from asymmetric flooding — and the chase still
      // runs at 0.10 rad/s.
      this._floatT = (this._floatT || 0) + dt;
      const od = ctx.sea.getOceanDataAt(box.cx, box.cz, ctx.time);
      const listTarget = this.impactRoll * Math.exp(-this._floatT / 8) + (this._floodSide || 1) * 0.35 * this.floodF
        + od.slopeX * 0.3 * (1 - this.floodF);
      const rollErr = listTarget - this.roll;
      this.roll += Math.max(-0.10 * dt, Math.min(0.10 * dt, rollErr));
      this.pitch += (-0.05 - this.pitch) * Math.min(1, dt * 0.2);
      this.group.rotation.set(this.pitch, -this.heading, this.roll);
      // v1.6.2: floor-aware floating — a long steep piece floods until
      // its top is at the surface, which can drive its lowest corner
      // through the seabed; the sinking branch would then snap it back
      // UP to its rest altitude in one frame (popcheck: +21 m on a
      // diagonal hull section). Clamp the corner to the floor here so
      // the handover to sinking is continuous.
      // v1.7.3: clamp the TRUE lowest point (keel fin / pylon tip),
      // not the box corner — a rolled piece's pylon hangs metres
      // below its box corner and would clip through the seabed in
      // shallow water while the box clamp thought it was clear.
      const lowOffF = this._visualLowOff();
      const flF = this._floorY();
      if (lowOffF !== null && lowOffF !== undefined) {
        if (this.y + lowOffF < flF) { this.y = flF - lowOffF; this.group.position.y = this.y; }
      } else {
        const fb = this.pieceBoxCorners(_bpBox);
        if (fb.minY < flF) { this.y += flF - fb.minY; this.group.position.y = this.y; }
      }
      // Bubbles while flooding (same cadence shape as the sinking
      // branch, driven by flood fraction instead of sink fraction).
      this.bubbleT -= dt;
      // v1.9.14 bubble diet: piece bubbles now match the carrier
      // standard cadence (0.4 -> 0.18 s) with a pool guard — the old
      // 0.12 -> 0.04 s unguarded cadence per piece could pin the
      // shared pool in a many-piece sinking.
      if (this.bubbleT <= 0 && this.floodF < 0.9 && ctx.vfx.liveParticles() < 1200) {
        this.bubbleT = 0.4 - 0.22 * Math.min(1, this.floodF / 0.7);
        this.centreWorld(_bpV); // v1.9.13 E
        ctx.vfx.bubbles(_bpV.x, this.impactY, _bpV.z, 3, 60);
      }
      this._fireCookoffs(dt, ctx);
      if (this.floodF >= 1) {
        // Fully flooded: hand over to the deep sink, anchored to the
        // origin altitude at handover (no jump).
        this.state = 'sinking'; this.sinkT = 0; this._deepStartY = this.y;
        this._scaleSinkDurForFloor(); // v1.7.1: keep the sink speed, stretch the time
      }
    } else if (this.state === 'sinking') {
      this.sinkT += dt / this.sinkDur;
      const f = Math.min(1, this.sinkT);
      // v1.6.0 B1: the deep curve is anchored to the origin altitude
      // at water entry / flood handover, not to the sea — the old
      // impactY-anchored curve teleported the piece to the surface.
      const fu = Math.min(4, this.sinkT);
      const startY = this._deepStartY !== undefined ? this._deepStartY : this.impactY;
      // v1.6.0 Item 2: the deep curve ends on the seabed, not at -55 m +
      // hide. restY is the origin altitude at which this piece's lowest
      // corner touches the LOCAL floor (v1.7.2: floorY at her position,
      // from her own live box, so a rolled piece rests on its bilge,
      // not through the floor or hovering).
      // The curve is clamped from below: once a corner touches the floor
      // the piece has arrived and becomes a resting wreck.
      // v1.7.2 (sinking solidity): or on a support — a wreck below her
      // holds her at its top surface, so she stacks instead of phasing
      // through it. _supportTop is the support's world top height (set
      // every frame by the collision pass); the rest altitude on it is
      // the support top minus this piece's own lowest-corner offset.
      // v1.7.2 (true sinking/rest): the VISUAL lowest hull point, not
      // the box corner (the box corner is in empty space and left
      // pieces floating up to +33 m / burying to -27 m). Falls back to
      // the box when the heightfield is unavailable.
      const _vFloor = this._visualFloorRestY();
      const _vSupport = this._visualSupportRestY();
      const restBox = this.pieceBoxCorners(_bpBox);
      const floorRestY = (_vFloor !== null && _vFloor !== undefined) ? _vFloor : this._floorY() - (restBox.minY - this.y);
      const supportRestY = (_vSupport !== null && _vSupport !== undefined && _vSupport > -1e8) ? _vSupport
        : ((this._supportTop !== undefined && this._supportTop > -1e8)
          ? this._supportTop - (restBox.minY - this.y) : -Infinity);
      const restY = Math.max(floorRestY, supportRestY);
      // Item 2 fix (27 Nov): the old fixed 55 m drop stranded thin
      // pieces — a level remnant rests at -87 m but the curve bottomed
      // at -55 m, so it hovered there until the sinkT>=4 safety snapped
      // it 32 m to the floor. The drop is now deep enough to reach the
      // floor (55 m minimum, so carriers behave exactly as before), and
      // the clamp lands the piece on the seabed with no snap.
      const drop = Math.max(55, startY - restY + 5);
      const curveY = startY - fu * fu * drop;
      const clamped = curveY <= restY;
      this.group.position.y = clamped ? restY : curveY;
      this.y = this.group.position.y; // v1.4.0: keep the field honest (was stale at impactY in v1.3)
      // v1.3.2: sinking pieces keep drifting apart horizontally (with
      // drag) and slowly tumbling instead of freezing in a pile at the
      // impact point. Water-impact fragments are born at the same spot;
      // without this they sink as one overlapping mass and read as the
      // same "duplicates" glitch the clip fix addresses.
      // v1.4.0 mass (research §4.3): water stops horizontal drift fast,
      // τ≈0.6 s in the exponent; tumbling decays τ=8 s once submerged
      // (audit F11) — water does not let a 20,000 t section keep
      // cartwheeling at 0.3× its fall rate for 30 s.
      const drag = Math.exp(-dt * 0.6);
      this.vx *= drag; this.vz *= drag;
      this.group.position.x += this.vx * dt;
      this.group.position.z += this.vz * dt;
      const rDecay = Math.exp(-dt / 8);
      this.rollRate *= rDecay; this.pitchRate *= rDecay; this.yawRate *= rDecay;
      this.roll += this.rollRate * dt * 0.3;
      this.pitch += this.pitchRate * dt * 0.3;
      this.heading += this.yawRate * dt * 0.3;
      // Roll approaches the piece's own impact list at ≤0.03 rad/s
      // (audit F11) — not a fixed 0.4 rad at τ=2 s.
      const rollErr = this.impactRoll - this.roll;
      this.roll += Math.max(-0.03 * dt, Math.min(0.03 * dt, rollErr));
      this.group.rotation.set(this.pitch, -this.heading, this.roll);
      // v1.5.0 §4.2: bubbles/boil INCREASE as the trapped air is forced
      // out, then stop when the hull is full — the bubble interval
      // shortens from 0.12 s to 0.04 s as f goes 0 -> 0.7, and nothing
      // emits past f = 0.9 (was a flat 0.12 s / 0.4 s cadence).
      // v1.5.0 D14 implosion at depth (Derbyshire: voids collapse at
      // 25-100 m): below 25 m a sinking piece shows a late underwater
      // bubble/debris burst as an air pocket collapses — a second
      // explosion underwater, after the visible sinking. Fires once.
      // v1.7.2: only when actually going deep — a piece settling onto
      // a shallow shelf (local floor above -100 m) never implodes.
      if (!this.imploded && this.group.position.y < -25 && this._floorY() < -100) {
        this.imploded = true;
        ctx.vfx.implosionBurst(this.group.position.x, this.group.position.y, this.group.position.z);
        if (ctx.audio) ctx.audio.boom(false);
      }
      this.bubbleT -= dt;
      // v1.9.14 bubble diet (see floating branch): carrier-standard
      // cadence + pool guard; count still scales with piece size.
      if (this.bubbleT <= 0 && f < 0.9 && ctx.vfx.liveParticles() < 1200) {
        this.bubbleT = 0.4 - 0.22 * Math.min(1, f / 0.7);
        const nBub = 3 + Math.min(5, Math.round((this.segLen || 60) / 20));
        this.centreWorld(_bpV); // v1.9.13 E: boil/bubbles over THIS piece
        ctx.vfx.bubbles(_bpV.x, this.impactY, _bpV.z, nBub, 60);
        if (this.group.position.y < -5) {
          ctx.vfx.bubbles(_bpV.x, this.group.position.y, _bpV.z, Math.max(2, nBub >> 1), 20);
        }
      }
      this.boilT -= dt;
      if (this.boilT <= 0 && f > 0.1 && f < 0.9 && ctx.vfx.liveSprites() < 300) { this.boilT = 0.4 - 0.2 * Math.min(1, f / 0.7); this.centreWorld(_bpV); ctx.vfx.sinkSurface(_bpV.x, this.impactY, _bpV.z, this.segLen || 60); } // v1.9.13 E
      // v1.7.4: the expanding foam ring, on its own slow timer — the
      // surface disturbance where she went down, readable from the
      // normal play camera while she descends.
      this._sinkRingT = (this._sinkRingT || 0) - dt;
      if (this._sinkRingT <= 0 && f > 0.1 && f < 0.9) {
        this._sinkRingT = 2;
        this.centreWorld(_bpV); // v1.9.13 E
        ctx.vfx.sinkRing(_bpV.x, this.impactY, _bpV.z);
      }
      // v1.5.0 D11: a burning wreck keeps cooking off on the surface
      // after the sinking starts (post-splashdown cook-offs).
      this._fireCookoffs(dt, ctx);
      // v1.6.0 Item 2: the piece never leaves. When its lowest corner
      // reaches the seabed it becomes a resting wreck — visible and
      // selectable for the rest of the round (the old pop hid it at
      // ~-55 m and the L3144 filter then deleted it from c.pieces).
      // Safety: if the floor test somehow never fires, rest at sinkT >= 4.
      if (clamped || this.sinkT >= 4) {
        this.state = 'rested';
        // Snap exactly onto the floor with the final attitude (a few
        // metres at most — the clamp already holds it there).
        // v1.7.2 (sinking solidity): or onto the support she stacked
        // on — the snap uses the higher of the floor and the support
        // top, so she does not drop through the wreck below her.
        // v1.7.3: land on the rest altitude the clamp already
        // computed (visual lowest point 1.5 m into the floor, or on
        // the support top) — the old box snap moved the piece by the
        // box-vs-visual difference (up to ~30 m) and fought the clamp.
        this.y = restY; this.group.position.y = this.y;
        this.rollRate = 0; this.pitchRate = 0; this.yawRate = 0;
        // v1.4.0 (item 6): the piece leaves floating wreckage where it
        // sank — 4 scorched chunks + an oil slick that persist for the
        // rest of the round (see js/wreckage.js). Guarded: hand-built
        // ctx objects in probes may not carry a wreckage field.
        // v1.5.0 D12: a burning piece leaves a BURNING slick (orange
        // emissive edge, flames for the first minute) instead of oil.
        if (ctx.wreckage) ctx.wreckage.spawn(this.group.position.x, this.group.position.z, {
          name: (this.carrierName || 'piece') + '-piece', heading: this.heading,
          side: (this.parentCarrier && this.parentCarrier.side) || 'player',
          shipType: (this.parentCarrier && this.parentCarrier.shipType) || 'helicarrier', // v1.9.0: battleship pieces leave battleship fragments
          along: Math.max(20, (this.segLen || 60) * 0.4), across: 20,
          chunks: 4, slickR0: 22, vx: this.vx, vz: this.vz, born: ctx.time,
          burning: !!this.burning,
        });
        // At rest on the seabed: no drift, no fall speed (the slick above
        // already inherited the drift velocity).
        this.vx = 0; this.vz = 0; this.vy = 0;
      }
    } else if (this.state === 'rested') {
      // v1.6.0 Item 2: a wreck on the seabed. It never despawns — it stays
      // visible and selectable for the rest of the round. The origin is
      // re-snapped every frame so the lowest point stays exactly on the
      // floor as she settles — no sinking through it, no hovering above
      // it. No bubbles, no drift: at rest.
      // v1.7.4: the attitude settles onto the LARGEST face (see
      // _settleRestAttitude), on the local floor slope — the old target
      // kept the impact roll forever, so a piece that landed on its
      // bilge/edge stayed there for the round. The y re-snap below
      // follows the attitude, so she stays on the floor (or her
      // support) while she settles.
      this._settleRestAttitude(dt);
      // v1.8.1 (bedding-in): after the face and heading converge, the
      // piece beds into the sediment (see _settleBedding). The embed
      // is subtracted from the floor rest Y in the re-snap below, so
      // the snap — not a second writer — owns y; a piece on a support
      // beds into nothing (_bedDepth is 0 there).
      this._settleBedding(dt);
      const rb = this.pieceBoxCorners(_bpBox);
      // v1.7.2 (sinking solidity): re-snap to the higher of the floor
      // and the support top — a piece resting on a wreck stays on the
      // wreck (following it down if the wreck below is still sinking),
      // instead of being dragged through it to the floor every frame.
      // _supportTop is refreshed every frame by the collision pass and
      // is -Infinity with no support below.
      // v1.7.2 (true sinking/rest): the VISUAL lowest hull point (see
      // _visualFloorRestY/_visualSupportRestY); the box re-snap left
      // pieces floating/burying by up to ±33 m. Falls back to the box.
      const _vFloorR = this._visualFloorRestY();
      const _vSupportR = this._visualSupportRestY();
      // v1.8.1 (bedding-in): the floor rest Y minus the bed depth —
      // the piece sits that much deeper in the sediment. The support
      // term is untouched (a piece on a wreck beds into nothing).
      const _bed = this._bedDepth || 0;
      if (_vFloorR !== null && _vFloorR !== undefined) {
        this.y = Math.max(_vFloorR - _bed, (_vSupportR !== null && _vSupportR !== undefined) ? _vSupportR : -Infinity);
        this.group.position.y = this.y;
      } else {
        const surfRested = Math.max(this._floorY(), (this._supportTop !== undefined && this._supportTop > -1e8) ? this._supportTop : -Infinity);
        this.y += surfRested - rb.minY - _bed; this.group.position.y = this.y;
      }
      this._fireCookoffs(dt, ctx);
    }
    // v1.3.2: re-aim the cut planes every frame (see refreshClipPlanes).
    // v1.6.0 Item 2: no piece state is 'gone' any more (wrecks rest on
    // the seabed instead of despawning), so this is unconditional.
    this.refreshClipPlanes();
  }
  // v1.7.2: the local seabed depth at this piece's current position
  // (the same floorY() the visible mesh is displaced with).
  _floorY() { return floorY(this.group.position.x, this.group.position.z); }
  // v1.7.4: this piece's local analytic extents (same inputs as
  // pieceBoxCorners: the real visual height, not the collision
  // proxy's half-heights). The largest face is the one normal to the
  // SMALLEST extent — a hull section's keel/deck (84 x segLen) beats
  // its flank (40 x segLen) and its cut end (84 x 40), unless the
  // section is shorter than it is tall, when the cut end is largest.
  _restExtents() {
    const hb = this.halfBeamOverride || 42;
    let ey;
    if (this.assembly) ey = 2 * (this.halfHOverride || 3);
    else if (this.segLo !== undefined && this.segLo <= -47 && this.segHi >= -98) ey = 68; // midships, island up
    else ey = 40;
    const ez = (this.segLo !== undefined && this.segHi !== undefined) ? (this.segHi - this.segLo) : (this.segLen || 60);
    return { ex: 2 * hb, ey, ez };
  }
  // v1.8.1 (bedding-in): centre of this piece's footprint in
  // group-local space. Hull sections are straight clones — their
  // local frame IS the carrier frame, so the segment sits at local
  // z = -segCentre (up to ~100 m from the carrier origin for an end
  // section), x = centreLocal.x (0, or ±21 for a longitudinal half).
  // The footprint grid MUST be centred here, not on the carrier
  // origin: sampling the plane under a patch shifted by segCentre
  // aligns the face to terrain the piece does not lie on, and the
  // true corner excess stays large (a 193 m end section measured
  // ~36 m pre-bedding with a best-heading score of only 7.0 m —
  // the score was measuring the wrong patch). Same centre as
  // boxParams() / pieceBoxCorners().
  _restCentre() {
    return {
      x: (this.centreLocal && this.centreLocal.x) || 0,
      z: -(this.segCentre || 0) + ((this.centreLocal && this.centreLocal.z) || 0),
    };
  }
  // v1.8.1: least-squares seabed plane under this piece's footprint.
  // Samples floorY on a 3x3 grid over the piece's local extents
  // (transformed to world XZ) and fits h = a*x + b*z + c; returns
  // the plane normal as up (out), or null when the fit is degenerate
  // (piece near-vertical, so the world footprint collapses) — the
  // caller falls back to the centre gradient. The grid is symmetric
  // about the piece centre (_restCentre), so the plane is the terrain
  // the piece actually lies on, not the 25 m-step gradient at one point.
  _footprintUp(out) {
    const e = this._restExtents();
    const cc = this._restCentre();
    this.group.updateWorldMatrix(true, false);
    const m = this.group.matrixWorld.elements;
    const hx = e.ex / 2, hz = e.ez / 2;
    const pts = [];
    for (const lx of [-hx, 0, hx]) for (const lz of [-hz, 0, hz]) {
      const wx = m[0] * (cc.x + lx) + m[8] * (cc.z + lz) + m[12];
      const wz = m[2] * (cc.x + lx) + m[10] * (cc.z + lz) + m[14];
      pts.push([wx, wz, floorY(wx, wz)]);
    }
    let mx = 0, mz = 0, mh = 0;
    for (const p of pts) { mx += p[0]; mz += p[1]; mh += p[2]; }
    mx /= 9; mz /= 9; mh /= 9;
    let sxx = 0, sxz = 0, szz = 0, sxh = 0, szh = 0;
    for (const p of pts) {
      const dx = p[0] - mx, dz = p[1] - mz, dh = p[2] - mh;
      sxx += dx * dx; sxz += dx * dz; szz += dz * dz; sxh += dx * dh; szh += dz * dh;
    }
    const det = sxx * szz - sxz * sxz;
    if (!isFinite(det) || Math.abs(det) < 1e-6) return null;
    const a = (sxh * szz - szh * sxz) / det;
    const b = (szh * sxx - sxh * sxz) / det;
    if (!isFinite(a) || !isFinite(b)) return null;
    return out.set(-a, 1, -b).normalize();
  }
  // v1.8.1 (ridge bridging): the relative yaw that minimises
  // bridging for this piece's footprint. A rigid 140-193 m plank
  // across a ridge crest rests on 1-2 points — one corner buried,
  // the opposite corner 15-27 m up — because the plane fit averages
  // the ridge. But the terrain under the footprint is much closer to
  // a plane when the long axis runs ALONG the ridge line (the
  // contour) than across it. This searches relative yaw deltas over
  // [0, PI) in 15 deg steps: for each, the 3x3 footprint grid is
  // rotated by the delta about the piece centre, floorY is sampled,
  // a plane is fit, and the score is the max |residual| — the direct
  // predictor of the bridging excess after settling (max corner
  // clearance over own height). The footprint is symmetric under
  // delta+PI, so PI covers it. Returns {delta, score} or null when
  // the fit is degenerate at every heading. The tie-break (within
  // 0.5 m) favours the smallest rotation, so a piece already on its
  // best heading returns delta 0 and does not hunt.
  _restHeadingDelta() {
    const e = this._restExtents();
    const cc = this._restCentre();
    const hx = e.ex / 2, hz = e.ez / 2;
    this.group.updateWorldMatrix(true, false);
    const m = this.group.matrixWorld.elements;
    const cx = m[12], cz = m[14];
    // Current 3x3 grid points (world), as offsets from the centre.
    // The grid is centred on the piece (_restCentre), not the carrier
    // origin — see _footprintUp. Rotating the offsets about the group
    // origin models the real yaw motion (the piece orbits the carrier
    // origin as it turns), so the searched patch is the one the piece
    // will actually occupy after turning by d.
    const offs = [];
    for (const lx of [-hx, 0, hx]) for (const lz of [-hz, 0, hz]) {
      offs.push([m[0] * (cc.x + lx) + m[8] * (cc.z + lz), m[2] * (cc.x + lx) + m[10] * (cc.z + lz)]);
    }
    let best = null;
    for (let k = 0; k < 12; k++) {
      const d = (k * Math.PI) / 12;
      const cos = Math.cos(d), sin = Math.sin(d);
      // Rotate offsets by d about world Y (three.js: x' = x cos +
      // z sin, z' = -x sin + z cos) — the same rotation the ease
      // applies to the piece, so the searched footprint is the one
      // the piece will actually have after turning by d.
      const pts = [];
      for (const [ox, oz] of offs) {
        const wx = cx + ox * cos + oz * sin;
        const wz = cz - ox * sin + oz * cos;
        pts.push([wx, wz, floorY(wx, wz)]);
      }
      // Least-squares plane fit (same math as _footprintUp).
      let mx = 0, mz = 0, mh = 0;
      for (const p of pts) { mx += p[0]; mz += p[1]; mh += p[2]; }
      mx /= 9; mz /= 9; mh /= 9;
      let sxx = 0, sxz = 0, szz = 0, sxh = 0, szh = 0;
      for (const p of pts) {
        const dx = p[0] - mx, dz = p[1] - mz, dh = p[2] - mh;
        sxx += dx * dx; sxz += dx * dz; szz += dz * dz; sxh += dx * dh; szh += dz * dh;
      }
      const det = sxx * szz - sxz * sxz;
      if (!isFinite(det) || Math.abs(det) < 1e-6) continue;
      const a = (sxh * szz - szh * sxz) / det;
      const b = (szh * sxx - sxh * sxz) / det;
      if (!isFinite(a) || !isFinite(b)) continue;
      const c = mh - a * mx - b * mz;
      let maxRes = 0;
      for (const p of pts) {
        const r = Math.abs(p[2] - (a * p[0] + b * p[1] + c));
        if (r > maxRes) maxRes = r;
      }
      if (!best || maxRes < best.score - 0.5) best = { delta: d, score: maxRes };
    }
    return best;
  }
  // v1.8.1 (ridge bridging): steer the piece's heading toward the
  // orientation whose footprint fits the seabed best (see
  // _restHeadingDelta). Same slow damped rotation as the face ease
  // (<=0.05 rad/s): a 90 deg swing takes ~31 s, a typical 15-45 deg
  // correction 5-16 s — no teleporting, no snapping, no spinning.
  // Skipped when the piece rests on a wreck (support — the seabed
  // heading is meaningless there), when the piece is small
  // (pods/debris never bridge), and while the face is still far from
  // settled (a near-vertical footprint is degenerate). The target is
  // re-searched every ~2 game-s while there is still meaningful
  // heading error, so the loop is closed: the face ease and the y
  // re-snap move the piece, the next search measures from the new
  // orientation. `dot` is the face axis's alignment from the caller.
  _settleRestHeading(dt, dot) {
    if (Math.abs(dot) < 0.5) return; // face far from settled
    const e = this._restExtents();
    if (Math.max(e.ex, e.ez) < 60) return; // too small to bridge
    if (this._supportTop !== undefined && this._supportTop > -1e8) return; // on a wreck
    // Commit to a turn once chosen: re-search only when there is no
    // active turn (|delta| < 0.05, nearly arrived). Re-targeting
    // every 2 s mid-turn chases a walking optimum — the footprint
    // orbits the carrier origin as the piece yaws (see
    // _restHeadingDelta), so the best heading moves while the piece
    // is still turning — and the piece hunts instead of converging
    // (measured: 6 pieces stuck at |delta| 0.5-1.0 rad after 120
    // game-s, which also locked bedding out). A committed leg ends
    // at a searched orientation; the re-search there returns delta 0
    // (tie-break) when the piece is on its best heading.
    const turning = this._headingDelta !== undefined && this._headingDelta !== null && Math.abs(this._headingDelta) >= 0.05;
    if (!turning) {
      this._headingCheckT = (this._headingCheckT === undefined ? 0 : this._headingCheckT) - dt;
      if (this._headingCheckT <= 0) {
        this._headingCheckT = 2;
        const best = this._restHeadingDelta();
        if (best) {
          let d = best.delta;
          if (d > Math.PI / 2) d -= Math.PI; // shortest way, same footprint
          this._headingDelta = d;
          this._headingScore = best.score;
        }
      }
    }
    const d = this._headingDelta || 0;
    if (Math.abs(d) < 0.02) return; // converged (~1 deg)
    const step = Math.max(-0.05 * dt, Math.min(0.05 * dt, d));
    if (step === 0) return;
    _settleQY.setFromAxisAngle(_settleYAxis, step);
    this.group.quaternion.premultiply(_settleQY);
    this._headingDelta = d - step;
  }
  // v1.8.1 (bedding-in): the bridging excess of this piece right now —
  // the highest box corner's clearance above the floor directly below
  // it, minus the piece's own height (the same measure as the corners
  // probe: a perfectly flat piece on flat ground reads -1.5, the
  // y-snap's embed; a bridging piece reads positive). Null when the
  // corners cannot be computed.
  _cornerExcess() {
    const e = this._restExtents();
    this.group.updateWorldMatrix(true, false);
    const m = this.group.matrixWorld.elements;
    const hb = this.halfBeamOverride || 42;
    const cx = (this.centreLocal && this.centreLocal.x) || 0;
    let yLo, yHi;
    if (this.assembly) { const hh = this.halfHOverride || 3; yLo = -hh; yHi = hh; }
    else { yLo = -34; yHi = (this.segLo !== undefined && this.segLo <= -47 && this.segHi >= -98) ? 34 : 6; }
    let zLo, zHi;
    if (this.segLo !== undefined && this.segHi !== undefined) { zLo = -this.segHi; zHi = -this.segLo; }
    else { const c = -(this.segCentre || 0), h = (this.segLen || 60) / 2; zLo = c - h; zHi = c + h; }
    let maxClear = -Infinity;
    for (const x of [cx - hb, cx + hb]) for (const y of [yLo, yHi]) for (const z of [zLo, zHi]) {
      const wx = m[0] * x + m[4] * y + m[8] * z + m[12];
      const wy = m[1] * x + m[5] * y + m[9] * z + m[13];
      const wz = m[2] * x + m[6] * y + m[10] * z + m[14];
      const clear = wy - floorY(wx, wz);
      if (clear > maxClear) maxClear = clear;
    }
    if (!isFinite(maxClear)) return null;
    return maxClear - e.ey;
  }
  // v1.8.1 (bedding-in): once the face has converged, let a
  // floor-resting piece bed into the sediment — the lowest corner
  // sinks until the highest corner reads flush (excess 0), the way a
  // real 20,000 t wreck beds into soft seabed under its own weight.
  // Slow and damped (<=0.5 m/s): the worst measured excess (9.4 m)
  // takes ~19 s. The target is re-measured every ~2 game-s and
  // corrected for the embed already applied (lowering by b drops the
  // measured excess by exactly b), so the loop converges on the
  // total embed, not half of it. Gated hard: floor only (a piece on
  // a wreck beds into nothing — _bedDepth resets to 0 if a support
  // appears) and face converged (|dot| > 0.9999). The heading is
  // deliberately NOT a gate: the bed target is re-measured and the
  // bed chases it from below at <=0.5 m/s, so a still-turning
  // heading can only over-bed by the few metres the excess can fall
  // while the bed rises, inside the 12 m cap — whereas requiring
  // heading convergence locked bedding out entirely on pieces whose
  // heading hunted (measured: 6 pieces stuck at |delta| 0.5-1.0 rad
  // after 120 game-s, excess 5.8-7.8 m unbedded). The embed itself
  // is applied in the caller's y re-snap (_bedDepth subtracted from
  // the floor rest Y), so the snap — not a second writer — owns y.
  _settleBedding(dt) {
    if (this._supportTop !== undefined && this._supportTop > -1e8) { this._bedDepth = 0; this._bedTarget = 0; return; }
    const dot = this._restFaceDot;
    if (dot === undefined || Math.abs(dot) <= 0.9999) return; // face still easing
    this._bedCheckT = (this._bedCheckT === undefined ? 0 : this._bedCheckT) - dt;
    if (this._bedCheckT <= 0) {
      this._bedCheckT = 2;
      const excess = this._cornerExcess();
      if (excess === null || excess === undefined) return;
      // Measured excess already includes the embed applied so far;
      // add it back so the target is the TOTAL embed needed.
      this._bedTarget = Math.max(0, Math.min(BED_MAX_M, excess + (this._bedDepth || 0)));
    }
    const target = this._bedTarget || 0;
    const cur = this._bedDepth || 0;
    if (Math.abs(target - cur) < 0.01) { this._bedDepth = target; return; }
    const step = Math.max(-BED_RATE_M_S * dt, Math.min(BED_RATE_M_S * dt, target - cur));
    this._bedDepth = cur + step;
  }
  // v1.7.4: settle onto the largest face. A wreck on the seabed must
  // come to rest on its broadest side, never balanced on a narrow
  // edge — the old rested branch kept the impact roll forever, so a
  // piece that landed on its bilge stayed there for the round. The
  // target is the normal of the largest flat face (keel/deck vs
  // flank, cut end excluded), aligned to the seabed plane under
  // the piece's whole footprint: the shortest-arc rotation from
  // the face normal's current world direction to the plane normal,
  // eased at <=0.05 rad/s (a 90 deg reorientation takes ~31 s worst
  // case; a typical 20-40 deg settles in 7-14 s — slow and heavy,
  // as a wreck should be). The NEAR pole is kept: a piece already
  // flat upside-down
  // (deck down) stays there — top and bottom faces are equally
  // large, so flipping her 180 deg would be pure churn. The y
  // re-snap in the caller follows the attitude, so she stays on the
  // floor (or her support) while she settles. roll/pitch/heading
  // are re-synced from the quaternion for readers of the fields.
  _settleRestAttitude(dt) {
    const e = this._restExtents();
    // v1.8.1: largest flat face ⟺ smallest extent among X and Y
    // only — keel/deck (Y, area ex*ez) vs flank (X, area ey*ez).
    // The cut end (Z, area ex*ey) is excluded however large it is:
    // an 84x40x39 section's cut end (3360 m²) beats its keel
    // (3276 m²), but it is not a side she rests on (v1.7.4 §6 open
    // item, now in scope: pieces rest on their largest
    // surface-area side, per the v1.7.4 spec). Y (keel/deck) wins ties.
    const axis = (e.ex < e.ey) ? _settleVA.set(1, 0, 0) : _settleVA.set(0, 1, 0);
    // v1.8.1: the rest plane is the least-squares fit of the seabed
    // under the piece's whole footprint (_footprintUp), not the
    // gradient at its centre (25 m step). The seabed is rugged at
    // the piece scale (fine FBM ±28 m / 220 m), so the centre
    // gradient can point 20°+ away from the terrain the piece
    // actually lies on — a 140 m section then bridges a ridge or
    // trough and its far corner sits 20-130 m above the floor
    // under it (measured v181-seabed-corners.json). The fit
    // averages the terrain the piece lies on.
    let up = this._footprintUp(_settleVB);
    if (!up) {
      const sl = floorSlope(this.group.position.x, this.group.position.z);
      up = _settleVB.set(-sl.gx, 1, -sl.gz).normalize();
    }
    // v1.9.1 (rest attitude): cap the rest-plane slope at
    // REST_SLOPE_CAP and slide down-slope while over it (see the
    // constant). The uncapped fit is kept for the slide direction:
    // the plane normal's horizontal part points uphill, so downhill
    // is its negation. No slide on a support — a piece resting on a
    // wreck stays on the wreck (the support, not the seabed, is her
    // ground; sliding her off it would drop her through the wreck).
    let slideX = 0, slideZ = 0, slideSpeed = 0;
    const slopeAng = Math.acos(Math.min(1, Math.max(-1, up.y)));
    if (slopeAng > REST_SLOPE_CAP) {
      const hl = Math.hypot(up.x, up.z);
      if (hl > 1e-6) { slideX = -up.x / hl; slideZ = -up.z / hl; }
      const s = (slopeAng - REST_SLOPE_CAP) / slopeAng;
      up.lerp(_settleYAxis, s).normalize();
      slideSpeed = Math.min(REST_SLIDE_MAX_M_S, Math.max(0.5, (slopeAng - REST_SLOPE_CAP) * 8));
    }
    this.group.updateWorldMatrix(true, false);
    const q = this.group.quaternion;
    const aW = _settleVC.copy(axis).applyQuaternion(q);
    const dot = aW.dot(up);
    // v1.8.1 (bedding-in): the face convergence the bedding gate
    // reads — stored every frame, since the bedding runs after this.
    this._restFaceDot = dot;
    // Face alignment only (the early return used to skip the heading
    // steer too — v1.8.1: the heading control below runs even when
    // the face is already on a broad face).
    // v1.8.1 (ridge bridging): the convergence threshold is 0.9999,
    // not 0.999. At 0.999 the face stops up to 2.56 deg off the rest
    // plane — on a 140 m section that is up to ~6 m of corner lift,
    // the same order as the bridging residual itself. At 0.9999
    // (0.81 deg) the worst leftover tilt is ~2 m; the ease runs at
    // most ~2.5 s longer at 0.05 rad/s, inside the settle wait.
    if (Math.abs(dot) <= 0.9999) {
      if (dot < 0) up.negate();
      _settleQA.setFromUnitVectors(aW, up);
      _settleQB.copy(_settleQA).multiply(q);
      const angle = q.angleTo(_settleQB);
      if (angle >= 1e-6) q.slerp(_settleQB, Math.min(1, (0.05 * dt) / angle));
    }
    // v1.9.1 (rest attitude): slide down-slope while the uncapped
    // ground is over the cap. The y re-snap in the rested branch
    // (which runs after this) keeps the lowest point on the floor as
    // the piece descends, so she creeps down the mountainside
    // instead of bridging over it. Stops when the ground under her
    // is within the cap. Not on a support (see above).
    if ((slideX !== 0 || slideZ !== 0) && !(this._supportTop !== undefined && this._supportTop > -1e8)) {
      this.group.position.x += slideX * slideSpeed * dt;
      this.group.position.z += slideZ * slideSpeed * dt;
    }
    // v1.8.1 (ridge bridging): steer the heading toward the
    // flattest orientation for the footprint.
    this._settleRestHeading(dt, dot);
    this.roll = this.group.rotation.z;
    this.pitch = this.group.rotation.x;
    this.heading = -this.group.rotation.y;
  }
  // v1.7.3: the carrier-local window of heightfield points that
  // belong to this piece. Hull sections (_separatePiece) are straight
  // clones — their local frame IS the carrier frame and their segment
  // [lo, hi] is in d-units (local z = -d). Deck slices
  // (_spawnAssemblyPiece 'deck') are RECENTERED on the piece origin
  // (clone.position (0, -yC, C)) — their segLo/segHi are piece-local
  // ±half, so the window must come from srcRegion (carrier d-units).
  // The old code used segLo/segHi as carrier coords for deck pieces,
  // so it sampled the midships keel (the deepest part of the hull)
  // instead of the slice's own bottom, and placed deck slices 9-17 m
  // above the seabed (upgap probe: deck min gap +7.3/+15 m, game gap
  // -1.5). Longitudinal halves claim one side only (x<=0 port /
  // x>=0 starboard, out to the pylon at ±96).
  _fieldWindow() {
    let zLo, zHi;
    const sr = this.srcRegion;
    if (sr && sr.lo !== undefined && sr.hi !== undefined) {
      zLo = -sr.hi; zHi = -sr.lo; // d-units -> carrier-local z
    } else if (this.segLo !== undefined && this.segHi !== undefined) {
      zLo = -this.segHi; zHi = -this.segLo;
    } else {
      const c = -(this.segCentre || 0), h = (this.segLen || 60) / 2;
      zLo = c - h; zHi = c + h;
    }
    let xLo = -96, xHi = 96;
    if (sr && sr.type === 'half') {
      if (sr.half === 'port') { xLo = -96; xHi = 0; }
      else if (sr.half === 'stbd') { xLo = 0; xHi = 96; }
    }
    return { xLo, xHi, zLo, zHi };
  }
  // v1.7.3: min over the heightfield points in this piece's window,
  // each converted from carrier-local to piece-local coords
  // (fieldShift — the deck slice's recentering, 0 for hull sections)
  // and rotated by the live matrix. Returns { minOff, minVal }:
  // minOff is the lowest rotated offset below the origin, minVal the
  // lowest (rotated offset − local floor at that world point).
  // broadOnly restricts to the BROAD hull bottom (by >= -20 m): the
  // deep keel fin (hull_16 to -33.9, hull_19 to -25.3) and the pylon
  // tips (-31.5) are excluded, so the result is the waterline
  // reference a floating piece rides on — the fin/pylon hang below
  // it, as a keel should. Null when the heightfield is unavailable.
  _fieldOffsets(broadOnly) {
    const f = buildHullBottomField();
    if (!f) return null;
    this.group.updateWorldMatrix(true, false);
    const m = this.group.matrixWorld.elements;
    const w = this._fieldWindow();
    const sh = this.fieldShift || { x: 0, y: 0, z: 0 };
    const gx = this.group.position.x, gz = this.group.position.z;
    let minOff = Infinity, minVal = Infinity, minX = 0, minZ = 0;
    for (let iz = 0; iz < f.nz; iz++) {
      const lz = f.z0 + iz * f.dz;
      if (lz < w.zLo - 3 || lz > w.zHi + 3) continue;
      for (let ix = 0; ix < f.nx; ix++) {
        const lx = f.x0 + ix * f.dx;
        if (lx < w.xLo - 3 || lx > w.xHi + 3) continue;
        const by = f.data[iz * f.nx + ix];
        if (!isFinite(by)) continue;
        if (broadOnly && by < -20) continue;
        // carrier-local -> piece-local, then rotate
        const px = lx + sh.x, py = by + sh.y, pz = lz + sh.z;
        const off = m[1] * px + m[5] * py + m[9] * pz;
        const wx = m[0] * px + m[4] * py + m[8] * pz + gx;
        const wz = m[2] * px + m[6] * py + m[10] * pz + gz;
        // v1.7.7: track the world (x, z) of the lowest point too — the
        // water-entry test samples the LOCAL wave height there, not at
        // the piece origin (the wave varies across a 333 m piece).
        if (off < minOff) { minOff = off; minX = wx; minZ = wz; }
        const v = off - floorY(wx, wz);
        if (v < minVal) minVal = v;
      }
    }
    if (!isFinite(minOff)) return null;
    return { minOff, minVal, minX, minZ };
  }
  // v1.8.2 (contact): the VISUAL hull-bottom offset at one
  // carrier-local (lx, lz) — the rotated heightfield value there, or
  // null when the point is outside this piece's window or the field
  // has no hull there. The support/rest machinery samples the support
  // top under the piece's lowest point and bottom-face grid (not just
  // its centre), and each sample needs its own visual offset — the box
  // corner sits ~13 m below the real hull and would re-float the
  // piece. Assemblies return null (their box IS the visual extent;
  // the caller uses the box there).
  visualBottomOffAt(lx, lz) {
    if (this.assembly === 'pod' || this.assembly === 'island' || this.assembly === 'strip' || this.assembly === 'turret') return null; // v1.9.0: a turret's box IS its visual extent
    const f = buildHullBottomField();
    if (!f) return null;
    const w = this._fieldWindow();
    if (lx < w.xLo - 3 || lx > w.xHi + 3 || lz < w.zLo - 3 || lz > w.zHi + 3) return null;
    const ix = Math.round((lx - f.x0) / f.dx), iz = Math.round((lz - f.z0) / f.dz);
    if (ix < 0 || ix >= f.nx || iz < 0 || iz >= f.nz) return null;
    const by = f.data[iz * f.nx + ix];
    if (!isFinite(by)) return null;
    const sh = this.fieldShift || { x: 0, y: 0, z: 0 };
    this.group.updateWorldMatrix(true, false);
    const m = this.group.matrixWorld.elements;
    const px = lx + sh.x, py = by + sh.y, pz = lz + sh.z;
    return m[1] * px + m[5] * py + m[9] * pz;
  }
  // v1.8.2 (contact): the WORLD position of the visual bottom point at
  // carrier-local (lx, lz) — the full forward transform of the local
  // bottom point (px, py, pz), not just its Y offset. The Y offset
  // alone does not determine the world (x, z) of a tilted body (the
  // local-Y axis has world-X/Z components), so a caller that needs the
  // point's world (x, z) — the support pass, the pair resolver — must
  // use this, not reconstruct the point from the offset.
  visualBottomPointAt(lx, lz) {
    if (this.assembly === 'pod' || this.assembly === 'island' || this.assembly === 'strip' || this.assembly === 'turret') return null; // v1.9.0
    const f = buildHullBottomField();
    if (!f) return null;
    const w = this._fieldWindow();
    if (lx < w.xLo - 3 || lx > w.xHi + 3 || lz < w.zLo - 3 || lz > w.zHi + 3) return null;
    const ix = Math.round((lx - f.x0) / f.dx), iz = Math.round((lz - f.z0) / f.dz);
    if (ix < 0 || ix >= f.nx || iz < 0 || iz >= f.nz) return null;
    const by = f.data[iz * f.nx + ix];
    if (!isFinite(by)) return null;
    const sh = this.fieldShift || { x: 0, y: 0, z: 0 };
    this.group.updateWorldMatrix(true, false);
    const m = this.group.matrixWorld.elements;
    const px = lx + sh.x, py = by + sh.y, pz = lz + sh.z;
    return {
      x: m[0] * px + m[4] * py + m[8] * pz + m[12],
      y: m[1] * px + m[5] * py + m[9] * pz + m[13],
      z: m[2] * px + m[6] * py + m[10] * pz + m[14],
      off: m[1] * px + m[5] * py + m[9] * pz,
    };
  }
  // v1.7.2 (true sinking/rest): the VISUAL lowest hull point's offset
  // below the piece origin at the live attitude — min over the
  // hull-bottom heightfield RESTRICTED to this piece's segment,
  // of the rotated bottom height. Same 1.5 m burial / 0 m support-gap
  // rule as the whole carrier (see Carrier._visualLowOff). Cached by
  // attitude; null when the heightfield is unavailable (the field is
  // built at Carrier construction, so it exists by the time any piece
  // rests; until then the box fallback applies).
  // v1.7.3: the field now spans ±96 in x (the pylons), the window
  // comes from _fieldWindow (srcRegion for recentered deck slices),
  // and field points are shifted into piece-local coords
  // (fieldShift). The old ±42 field missed the pylons, so rolled
  // hull sections buried them ~30 m into the seabed; the old window
  // put deck slices 9-17 m above it.
  _visualLowOff() {
    // v1.7.2 fix (assembly rest): pod/island/strip assemblies are NOT
    // hull sections — their meshes are a duct ring (19 m radius),
    // the island block, or a thin deck plate, all far smaller than
    // the hull bottom the heightfield returns (~34 m below the
    // origin). Resting them at the hull-derived offset floats them
    // 7-30 m above the seabed (measured: a pod rested at vFloor
    // -219.83 over floor -247.79, its duct ring 9.3 m and its box
    // 7.5 m above the bed). For these three kinds the collision box
    // (halfBeamOverride/halfHOverride, set from the assembly's real
    // extents at spawn) IS the visual extent, so the lowest offset
    // is the box's lowest corner. 'deck' (real hull slices,
    // including pulverised remnants) keeps the heightfield — its
    // box is bigger than its hull bottom, the §13a box problem.
    if (this.assembly === 'pod' || this.assembly === 'island' || this.assembly === 'strip' || this.assembly === 'turret') { // v1.9.0: a turret rests on its own box, like a pod/island/strip
      const rb = this.pieceBoxCorners(_bpBox);
      const lo = rb.minY - this.y;
      this._visCache = this._visCache || {};
      this._visCache.roll = this.roll; this._visCache.pitch = this.pitch; this._visCache.heading = this.heading;
      this._visCache.lowOff = lo;
      // v1.7.7: the box's lowest corner is the lowest point — cache its
      // world (x, z) too, for the water-entry wave sample.
      this._visCache.lowX = rb.minX; this._visCache.lowZ = rb.minZ;
      return lo;
    }
    const c = this._visCache;
    if (c && c.lowOff !== undefined && c.lowAtt
      && Math.abs(this.roll - c.lowAtt.roll) < 0.017 && Math.abs(this.pitch - c.lowAtt.pitch) < 0.017
      && Math.abs(this.heading - c.lowAtt.heading) < 0.017) return c.lowOff;
    const r = this._fieldOffsets(false);
    if (!r) return null;
    this._visCache = this._visCache || {};
    // v1.7.3: per-value attitude (lowAtt) — the three visual helpers
    // share _visCache, and a single shared attitude let one helper's
    // recompute validate another's stale value (up to ~2 m of rest
    // error as the attitude settles).
    this._visCache.lowAtt = { roll: this.roll, pitch: this.pitch, heading: this.heading };
    this._visCache.lowOff = r.minOff;
    this._visCache.lowX = r.minX; this._visCache.lowZ = r.minZ;
    // v1.7.7: the ventral turret (not in the heightfield) — a hull
    // section whose segment covers the turret's d-range [134, 158]
    // takes the min of the field and the turret's lowest rotated
    // corner. Recentered deck slices (fieldShift) never carry the
    // turret; pod/island/strip use the box path above.
    // v1.9.0: the battleship has no ventral turret (her guns are on
    // deck, above the hull) — her pieces use the field alone.
    if ((!this.parentCarrier || this.parentCarrier.shipType !== 'helibattleship')
      && !this.fieldShift && this.segLo !== undefined && this.segHi !== undefined
      && this.segLo <= 158 && this.segHi >= 134) {
      const tOff = turretLowOff(this.group.matrixWorld.elements);
      if (tOff < this._visCache.lowOff) {
        this._visCache.lowOff = tOff;
        // The turret's lowest corner is at local (x, y, z) = (±3.4,
        // -21.1, -158..-134) — its world (x, z) is the bow's; the
        // wave sample at the field min point is within a few metres
        // of it, so keep lowX/lowZ from the field.
      }
    }
    return this._visCache.lowOff;
  }
  // v1.7.3: the BROAD hull bottom's offset below the origin — the
  // waterline reference for the floating branch. The true lowest
  // point (keel fin / pylon tip) is a keel: it hangs metres below
  // the broad hull, and a piece floating on its keel with the broad
  // hull 15-21 m above the water is what Nicholas photographed as
  // hovering wreckage. Chasing the broad bottom instead puts the
  // hull at the waterline with the keel submerged, as a real floating
  // section sits. Pod/island/strip use the box (their visual extent),
  // same as _visualLowOff. Cached by attitude like _visualLowOff.
  _visualBroadLowOff() {
    if (this.assembly === 'pod' || this.assembly === 'island' || this.assembly === 'strip' || this.assembly === 'turret') { // v1.9.0
      return this._visualLowOff();
    }
    const c = this._visCache;
    if (c && c.broadLowOff !== undefined && c.broadAtt
      && Math.abs(this.roll - c.broadAtt.roll) < 0.017 && Math.abs(this.pitch - c.broadAtt.pitch) < 0.017
      && Math.abs(this.heading - c.broadAtt.heading) < 0.017) return c.broadLowOff;
    const r = this._fieldOffsets(true);
    if (!r) return null;
    this._visCache = this._visCache || {};
    this._visCache.broadAtt = { roll: this.roll, pitch: this.pitch, heading: this.heading };
    this._visCache.broadLowOff = r.minOff;
    return r.minOff;
  }
  // v1.7.2 (true sinking/rest): the piece origin altitude at which
  // the VISUAL lowest hull point sits 1.5 m below the LOCAL floor —
  // same min-clearance computation as the carrier, restricted to this
  // piece's segment. Cached by attitude + (x, z); null when the
  // heightfield is unavailable.
  _visualFloorRestY() {
    // v1.7.2 fix (assembly rest): same as _visualLowOff — a pod/
    // island/strip rests on its own box, not on the hull bottom.
    // The floor is sampled at the lowest corner's (x, z) (the box
    // corner pieceBoxCorners reports), so a sloped bed is handled
    // the same way the hull path handles it per heightfield point.
    if (this.assembly === 'pod' || this.assembly === 'island' || this.assembly === 'strip' || this.assembly === 'turret') { // v1.9.0
      const lo = this._visualLowOff();
      if (lo === null || lo === undefined) return null;
      const rb = this.pieceBoxCorners(_bpBox);
      const restY = floorY(rb.minX, rb.minZ) - lo - 1.5;
      this._visCache = this._visCache || {};
      this._visCache.roll = this.roll; this._visCache.pitch = this.pitch; this._visCache.heading = this.heading;
      this._visCache.x = this.group.position.x; this._visCache.z = this.group.position.z;
      this._visCache.floorRestY = restY;
      return restY;
    }
    const c = this._visCache;
    if (c && c.floorRestY !== undefined && c.floorAtt
      && Math.abs(this.roll - c.floorAtt.roll) < 0.017 && Math.abs(this.pitch - c.floorAtt.pitch) < 0.017
      && Math.abs(this.heading - c.floorAtt.heading) < 0.017
      && Math.abs(this.group.position.x - c.floorX) < 5 && Math.abs(this.group.position.z - c.floorZ) < 5) return c.floorRestY;
    // v1.7.3: min clearance over the same window/shift as
    // _visualLowOff (see _fieldOffsets) — the lowest hull point's
    // height above the LOCAL floor at its own world position, so a
    // sloping bed and a rolled piece are both handled.
    const r = this._fieldOffsets(false);
    if (!r) return null;
    const restY = -1.5 - r.minVal;
    this._visCache = this._visCache || {};
    this._visCache.floorAtt = { roll: this.roll, pitch: this.pitch, heading: this.heading };
    this._visCache.floorX = this.group.position.x; this._visCache.floorZ = this.group.position.z;
    this._visCache.floorRestY = restY;
    return restY;
  }
  // v1.7.2 (true sinking/rest): the piece origin altitude at which
  // the VISUAL lowest hull point touches the support top (gap 0 on a
  // hard deck/wreck top), or -Infinity with no support below.
  _visualSupportRestY() {
    if (this._supportTop === undefined || this._supportTop < -1e8) return -Infinity;
    const lo = this._visualLowOff();
    if (lo === null || lo === undefined) {
      const rb = this.pieceBoxCorners(_bpBox);
      return this._supportTop - (rb.minY - this.y);
    }
    return this._supportTop - lo;
  }
  // v1.7.1: scale the deep-sink duration by the drop ratio when the
  // piece enters its deep sink, so the descent RATE (vMaxPiece, set at
  // breakup from the piece size) is unchanged by the deeper seabed and
  // only the time grows. Called once, at the sinking entry; the flooding
  // duration (floodDur) already ran and is untouched.
  _scaleSinkDurForFloor() {
    if (this._sinkDurScaled) return;
    this._sinkDurScaled = true;
    // v1.7.2 (true sinking/rest): the VISUAL rest altitude (falls back
    // to the box when the heightfield is unavailable).
    const _vRest = this._visualFloorRestY();
    const restY = (_vRest !== null && _vRest !== undefined) ? _vRest : this._floorY() - (this.pieceBoxCorners(_bpBox).minY - this.y);
    this.sinkDur *= sinkDurScale(this._deepStartY, restY, this._floorY());
  }
  // v1.5.0 D11: fire any pending cook-offs whose clock has come due.
  // Each burst is visual/audio only. The clock is the compressed real
  // clock (Forrestal 94 s thin-cased / 8-10 min thick-cased, compressed
  // to 0.5-30 s for playability — see breakUp()).
  _fireCookoffs(dt, ctx) {
    if (!this.cookoffs || !this.cookoffs.length) return;
    const tSince = (ctx.time || 0) - (this.bornT || 0);
    for (const ck of this.cookoffs) {
      if (ck.fired || tSince < ck.at) continue;
      ck.fired = true;
      this.centreWorld(_bpV); // v1.9.13 E: burst at THIS piece's centre
      ctx.vfx.cookoffBurst(_bpV.x, _bpV.y, _bpV.z, ck.size || 1, { x: this.vx || 0, y: this.vy || 0, z: this.vz || 0 });
      if (ctx.audio) ctx.audio.boom(false);
    }
  }
  // v1.3.2: the cut planes travel with the piece. Hurricane's splitShip
  // re-aims its clip planes every frame so the cut follows each half as
  // it drifts and turns; the v1.3.0 port baked the planes once in world
  // space, so a tumbling clone was sliced by a fixed slab and showed
  // other sections of the ship — the "glitching duplicates" Nicholas
  // reported. Planes are stored in the piece's local space (cut along
  // local Z) and re-transformed to world space from the piece's matrix
  // every frame, so each piece always shows exactly its own section.
  refreshClipPlanes() {
    if (!this.clipMats || !this.clipMats.length) return;
    this.group.updateMatrix();
    this.group.matrixWorld.copy(this.group.matrix);
    for (const m of this.clipMats) {
      const locals = m.userData.clipLocals;
      if (!locals) continue;
      for (let i = 0; i < locals.length; i++) {
        m.clippingPlanes[i].copy(locals[i]).applyMatrix4(this.group.matrixWorld);
      }
    }
  }
  // v1.6.0 Item 2: the old `get gone()` (state === 'gone') fed the
  // L3144 filter that deleted pieces from c.pieces. No piece ever goes
  // 'gone' now — wrecks rest on the seabed in state 'rested' — so the
  // getter and the filter are both gone with it.
}
let _carrierSeq = 0;
let _pieceSeq = 0; // breakup-piece ids (collisions.js pair keys + probe logs)

// v1.9.6 item 2 (damage primary package, §1a): the irregular decal
// atlas — procedural canvas textures, built fresh here (AF one-atlas
// grammar, own drawing, no AF asset/texture/code copied; the
// CanvasTexture precedent is vfx.js makeFireTexture/makeSmokeTexture).
// The v1.9.4 "black coin" read came from two concentric CircleGeometry
// discs: a clean circle reads as paint, not burn. Each shape is drawn
// in white-on-transparent (alpha = scorch density) and tinted by the
// decal material's colour, so one atlas serves every zone and both
// liveries. Shapes are 256 px, drawn once, lazily (first decal), and
// shared by every ship — zero per-ship cost, zero pool, zero per-frame
// cost. Shape selection is a pure function of (zone key, band) —
// _dmgShapeFor — never Math.random() at rebuild time, so a band change
// never reshuffles a zone's shape.
let _dmgAtlas = null;
function _dmgCanvas(seed) {
  const c = document.createElement('canvas'); c.width = c.height = 256;
  return { c, g: c.getContext('2d'), rnd: mulberry32(seed) };
}
function _dmgRadialMask(g) {
  // Soft alpha falloff at the rim — a hard-edged blotch reads as a
  // sticker (design §1a risk i). The existing two-layer opacity trick
  // is kept on top of this.
  g.globalCompositeOperation = 'destination-in';
  const m = g.createRadialGradient(128, 128, 0, 128, 128, 128);
  m.addColorStop(0, 'rgba(255,255,255,1)');
  m.addColorStop(0.7, 'rgba(255,255,255,0.9)');
  m.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = m; g.fillRect(0, 0, 256, 256);
  g.globalCompositeOperation = 'source-over';
}
function _dmgRimBites(g, rnd, n, depth) {
  // Torn/fractal edge: erase ragged bites around the rim.
  g.globalCompositeOperation = 'destination-out';
  for (let i = 0; i < n; i++) {
    const a = rnd() * Math.PI * 2, rad = 6 + rnd() * depth;
    const x = 128 + Math.cos(a) * 112, y = 128 + Math.sin(a) * 112;
    const lg = g.createRadialGradient(x, y, 0, x, y, rad);
    lg.addColorStop(0, 'rgba(0,0,0,0.6)'); lg.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = lg; g.fillRect(x - rad, y - rad, rad * 2, rad * 2);
  }
  g.globalCompositeOperation = 'source-over';
}
function _dmgDrawBlotch(seed) {
  const { c, g, rnd } = _dmgCanvas(seed);
  // Irregular blob: overlapping soft lobes, denser in the middle.
  for (let i = 0; i < 16; i++) {
    const a = rnd() * Math.PI * 2, r = Math.pow(rnd(), 0.6) * 52;
    const x = 128 + Math.cos(a) * r, y = 128 + Math.sin(a) * r, rad = 14 + rnd() * 30;
    const lg = g.createRadialGradient(x, y, 0, x, y, rad);
    lg.addColorStop(0, `rgba(255,255,255,${0.35 + rnd() * 0.45})`);
    lg.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = lg; g.fillRect(x - rad, y - rad, rad * 2, rad * 2);
  }
  _dmgRimBites(g, rnd, 12, 14);
  _dmgRadialMask(g);
  return new THREE.CanvasTexture(c);
}
function _dmgDrawStarburst(seed) {
  const { c, g, rnd } = _dmgCanvas(seed);
  // Radial blast scar: 11 soft lobes radiating from a dark centre.
  // v1.9.7: the lobes are elongated radial gradients (soft in EVERY
  // direction), NOT triangles — the v1.9.6 triangles had hard side
  // edges, so the starburst read as a solid black star on the deck
  // (Nicholas's photo). A radial gradient drawn in a rotated+scaled
  // frame becomes an ellipse that fades along AND across the lobe.
  const n = 11;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2 + (rnd() - 0.5) * 0.25;
    const len = 88 + rnd() * 30, w = 9 + rnd() * 10;
    const mx = 128 + Math.cos(a) * (len / 2 + 10), my = 128 + Math.sin(a) * (len / 2 + 10);
    g.save();
    g.translate(mx, my); g.rotate(a); g.scale(len / 2, w / 2);
    const lg = g.createRadialGradient(0, 0, 0, 0, 0, 1);
    lg.addColorStop(0, 'rgba(255,255,255,0.9)');
    lg.addColorStop(0.7, 'rgba(255,255,255,0.4)');
    lg.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = lg;
    g.beginPath(); g.arc(0, 0, 1, 0, Math.PI * 2); g.fill();
    g.restore();
  }
  const core = g.createRadialGradient(128, 128, 0, 128, 128, 26);
  core.addColorStop(0, 'rgba(255,255,255,0.98)');
  core.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = core; g.fillRect(102, 102, 52, 52);
  _dmgRadialMask(g);
  return new THREE.CanvasTexture(c);
}
function _dmgDrawStreakFan(seed) {
  const { c, g, rnd } = _dmgCanvas(seed);
  // Streak fan: 7 streaks fanning toward the BOTTOM of the canvas.
  // Canvas top maps to plane +y, which after rotation.x=-PI/2 is
  // carrier -z (bow) — so canvas-bottom streaks trail toward the
  // stern (+z). The axis sign is verified on a rendered frame, not
  // trusted from this comment (design §1b risk i).
  // v1.9.7: each streak is a soft elongated radial lobe, NOT a
  // triangle — the v1.9.6 triangles had hard side edges, so the fan
  // read as solid black slashes. Same rotated+scaled radial-gradient
  // ellipse as the starburst lobes: soft along AND across the streak.
  for (let i = 0; i < 7; i++) {
    const a = Math.PI / 2 + (rnd() - 0.5) * 1.2; // straight down +/- ~34 deg
    const len = 95 + rnd() * 30, w = 7 + rnd() * 10;
    const mx = 128 + (rnd() - 0.5) * 14 + Math.cos(a) * (len / 2), my = 128 + (rnd() - 0.5) * 14 + Math.sin(a) * (len / 2);
    g.save();
    g.translate(mx, my); g.rotate(a); g.scale(len / 2, w / 2);
    const lg = g.createRadialGradient(0, 0, 0, 0, 0, 1);
    lg.addColorStop(0, 'rgba(255,255,255,0.8)');
    lg.addColorStop(0.7, 'rgba(255,255,255,0.35)');
    lg.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = lg;
    g.beginPath(); g.arc(0, 0, 1, 0, Math.PI * 2); g.fill();
    g.restore();
  }
  const core = g.createRadialGradient(128, 128, 0, 128, 128, 22);
  core.addColorStop(0, 'rgba(255,255,255,0.9)');
  core.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = core; g.fillRect(106, 106, 44, 44);
  _dmgRadialMask(g);
  return new THREE.CanvasTexture(c);
}
function _dmgDrawRing(seed) {
  const { c, g, rnd } = _dmgCanvas(seed);
  // Ring-with-hot-centre: a dark annulus (the crater rim read) with a
  // less-dense centre — the reactor scorch shape.
  // v1.9.7: the annulus is a radial-gradient band, NOT a stroked
  // circle — the v1.9.6 stroke (lineWidth 17) had hard inner/outer
  // edges, so the ring read as a solid black circle on the deck
  // (Nicholas's photo). The gradient feather spans ~10 px each side.
  const ring = g.createRadialGradient(128, 128, 0, 128, 128, 128);
  ring.addColorStop(0, 'rgba(255,255,255,0)');
  ring.addColorStop(0.26, 'rgba(255,255,255,0)');
  ring.addColorStop(0.33, 'rgba(255,255,255,0.85)');
  ring.addColorStop(0.42, 'rgba(255,255,255,0.85)');
  ring.addColorStop(0.50, 'rgba(255,255,255,0)');
  ring.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = ring; g.fillRect(0, 0, 256, 256);
  const core = g.createRadialGradient(128, 128, 0, 128, 128, 20);
  core.addColorStop(0, 'rgba(255,255,255,0.55)');
  core.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = core; g.fillRect(108, 108, 40, 40);
  _dmgRimBites(g, rnd, 8, 10);
  _dmgRadialMask(g);
  return new THREE.CanvasTexture(c);
}
function _dmgDrawCrater(seed) {
  const { c, g, rnd } = _dmgCanvas(seed);
  // Crater: dense dark pit + bumpy raised rim + speckles.
  const core = g.createRadialGradient(128, 128, 0, 128, 128, 30);
  core.addColorStop(0, 'rgba(255,255,255,0.98)');
  core.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = core; g.fillRect(98, 98, 60, 60);
  for (let i = 0; i < 12; i++) {
    const a = rnd() * Math.PI * 2, r = 38 + rnd() * 14;
    const x = 128 + Math.cos(a) * r, y = 128 + Math.sin(a) * r, rad = 8 + rnd() * 12;
    const lg = g.createRadialGradient(x, y, 0, x, y, rad);
    lg.addColorStop(0, 'rgba(255,255,255,0.8)');
    lg.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = lg; g.fillRect(x - rad, y - rad, rad * 2, rad * 2);
  }
  _dmgRimBites(g, rnd, 10, 12);
  _dmgRadialMask(g);
  return new THREE.CanvasTexture(c);
}
function _dmgDrawCrack(seed) {
  const { c, g, rnd } = _dmgCanvas(seed);
  // Spiderweb crack for the bridge windows: thin branching lines,
  // biased horizontal (the decal plane is ~3x wider than tall, so the
  // web stretches across the window band). No radial mask — the crack
  // spans the plane.
  g.strokeStyle = 'rgba(255,255,255,0.95)';
  g.lineCap = 'round';
  const cx = 128, cy = 128;
  for (let i = 0; i < 9; i++) {
    const a0 = (rnd() - 0.5) * 0.9 + (i % 2 === 0 ? 0 : Math.PI); // mostly horizontal
    let x = cx, y = cy, a = a0;
    g.lineWidth = 3;
    g.beginPath(); g.moveTo(x, y);
    for (let s = 0; s < 3; s++) {
      const len = 28 + rnd() * 30;
      x += Math.cos(a) * len; y += Math.sin(a) * len;
      g.lineTo(x, y);
      a += (rnd() - 0.5) * 1.1;
      g.lineWidth = Math.max(1, 3 - s);
    }
    g.stroke();
  }
  // A few concentric arc fragments, like a struck pane.
  for (let i = 0; i < 3; i++) {
    g.lineWidth = 2;
    g.beginPath();
    g.arc(cx, cy, 30 + i * 22, rnd() * Math.PI * 2, rnd() * Math.PI + 1.2);
    g.stroke();
  }
  return new THREE.CanvasTexture(c);
}
function _dmgDrawRagged(seed) {
  const { c, g, rnd } = _dmgCanvas(seed);
  // Chipped rotor-blur disc: a full disc with irregular notches cut
  // out of the rim, so a damaged fan's blur reads ragged, not clean.
  const disc = g.createRadialGradient(128, 128, 0, 128, 128, 124);
  disc.addColorStop(0, 'rgba(255,255,255,0.95)');
  disc.addColorStop(0.85, 'rgba(255,255,255,0.9)');
  disc.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = disc; g.fillRect(0, 0, 256, 256);
  g.globalCompositeOperation = 'destination-out';
  for (let i = 0; i < 9; i++) {
    const a = (i / 9) * Math.PI * 2 + (rnd() - 0.5) * 0.4;
    const rad = 10 + rnd() * 14;
    const x = 128 + Math.cos(a) * 116, y = 128 + Math.sin(a) * 116;
    // v1.9.7: soft radial cutouts, not hard triangles — the v1.9.6
    // triangle notches had hard edges on the rotor-blur disc.
    const lg = g.createRadialGradient(x, y, 0, x, y, rad);
    lg.addColorStop(0, 'rgba(0,0,0,0.85)');
    lg.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = lg; g.fillRect(x - rad, y - rad, rad * 2, rad * 2);
  }
  g.globalCompositeOperation = 'source-over';
  return new THREE.CanvasTexture(c);
}
function dmgAtlas() {
  if (_dmgAtlas) return _dmgAtlas;
  _dmgAtlas = {
    blotch: _dmgDrawBlotch(1101), starburst: _dmgDrawStarburst(1102),
    streakFan: _dmgDrawStreakFan(1103), ring: _dmgDrawRing(1104),
    crater: _dmgDrawCrater(1105), crack: _dmgDrawCrack(1106),
    ragged: _dmgDrawRagged(1107),
  };
  return _dmgAtlas;
}
// v1.9.7: the firelight texture. The v1.9.6 fire-glow patch was a
// PLAIN additive plane with NO map — a solid square of flat orange,
// the pale square in Nicholas's photo. This texture is a soft,
// irregular radial glow (hot core fading to nothing, a few offset
// lobes so the falloff is never a clean disc, rim bites so the edge
// is torn, never straight). White-on-transparent; the material's
// colour tints it orange (or pale blue for reactor fires).
let _dmgGlowTex = null;
function _dmgGlowTexture() {
  if (_dmgGlowTex) return _dmgGlowTex;
  const { c, g, rnd } = _dmgCanvas(1108);
  const core = g.createRadialGradient(128, 128, 0, 128, 128, 92);
  core.addColorStop(0, 'rgba(255,255,255,1)');
  core.addColorStop(0.45, 'rgba(255,255,255,0.55)');
  core.addColorStop(0.8, 'rgba(255,255,255,0.12)');
  core.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = core; g.fillRect(0, 0, 256, 256);
  for (let i = 0; i < 6; i++) {
    const a = rnd() * Math.PI * 2, r = 20 + rnd() * 45;
    const x = 128 + Math.cos(a) * r, y = 128 + Math.sin(a) * r, rad = 22 + rnd() * 30;
    const lg = g.createRadialGradient(x, y, 0, x, y, rad);
    lg.addColorStop(0, `rgba(255,255,255,${0.25 + rnd() * 0.3})`);
    lg.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = lg; g.fillRect(x - rad, y - rad, rad * 2, rad * 2);
  }
  _dmgRimBites(g, rnd, 10, 16);
  _dmgGlowTex = new THREE.CanvasTexture(c);
  return _dmgGlowTex;
}
// FNV-1a string hash — the seed for every deterministic damage choice.
function _dmgHash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
// Shape selection: a pure function of (zone key, band). Magazine and
// turret roofs get the starburst at band 2+ (the blast read); the
// reactor gets the ring at band 2+; everything else hashes between
// blotch and streakFan so neighbouring zones do not all match.
function _dmgShapeFor(key, band) {
  if (key.startsWith('turret:')) return band >= 2 ? 'starburst' : 'blotch';
  if (key === 'zone:magazine') return band >= 2 ? 'starburst' : 'blotch';
  if (key === 'zone:reactor') return band >= 2 ? 'ring' : 'blotch';
  return (_dmgHash(key + ':' + band) % 3 === 0) ? 'streakFan' : 'blotch';
}

export class Helicarrier {
  constructor(opts) {
    // opts: { template, side:'player'|'enemy', name, x, z, heading, alt, vfx, shipType }
    // v1.9.0: shipType 'helicarrier' (default) | 'helibattleship'.
    // A battleship masses 136,000 t (hull 120,000 t + 6,800 t
    // turrets + 1,200 t VLS pods + 8,000 t armour) on UPRATED fans:
    // lift capacity 136,000 t, so liftRatio = 1.0 and her hover
    // throttle is 1/1.45 = 0.69 at full health — the same as the
    // helicarrier, on a heavier ship (Nicholas 2026-12-09: more
    // armour, more powerful rotors). The profile fields below are
    // the slower response / greater momentum: spool 10 s, turn
    // 3.15 deg/s with a 9 s yaw lag, pitch 2.0 deg/s, speed lag 7 s.
    // The helicarrier reads the PHYSICS constants, unchanged.
    this.id = ++_carrierSeq;
    this.side = opts.side;
    this.name = opts.name;
    this.template = opts.template;
    this.shipType = opts.shipType || opts.template.shipType || 'helicarrier';
    this.massKg = this.shipType === 'helibattleship' ? HB_MASS_KG : PHYSICS.MASS;
    this.liftKg = this.shipType === 'helibattleship' ? HB_LIFT_KG : PHYSICS.MASS;
    this.liftRatio = this.liftKg / this.massKg;
    const isBB = this.shipType === 'helibattleship';
    this.spoolTau = isBB ? HB_SPOOL_TAU : PHYSICS.ROTOR_SPOOL_TAU;
    this.omegaMax = isBB ? HB_OMEGA_MAX : PHYSICS.OMEGA_MAX;
    this.tauYaw = isBB ? HB_TAU_YAW : PHYSICS.TAU_YAW;
    this.tauRoll = isBB ? HB_TAU_ROLL : PHYSICS.TAU_ROLL;
    this.rudderSlew = isBB ? HB_RUDDER_SLEW : PHYSICS.RUDDER_SLEW;
    this.pitchRateMax = isBB ? HB_PITCH_RATE_MAX : PHYSICS.PITCH_RATE_MAX;
    this.tauSpeed = isBB ? HB_TAU_SPEED : PHYSICS.TAU_SPEED;
    this.spoolUp = isBB ? HB_SPOOL_UP : PHYSICS.SPOOL_UP;
    this.spoolDown = isBB ? HB_SPOOL_DOWN : PHYSICS.SPOOL_DOWN;
    this.tauVy = isBB ? HB_TAU_VY : PHYSICS.TAU_VY;
    this.draftM = this.shipType === 'helibattleship' ? HB_DRAFT_M : CARRIER_DRAFT_M;
    this.mslPods = opts.template.mslPods || null; // v1.9.0: VLS pod tops (local), battleship only
    this.turrets = this.shipType === 'helibattleship'
      ? HB_TURRET_STATIONS.map(() => ({ hp: HB_TURRET_HP, max: HB_TURRET_HP, dead: false }))
      : null; // v1.9.0: per-turret HP — a dead turret is silenced, not sunk
    // v1.7.2 (true sinking/rest): build the hull-bottom heightfield
    // once from the template (cached module-level; no-op after the
    // first carrier). Pieces use the same field via buildHullBottomField().
    // The battleship's hull_* meshes are the same STL hull, so the
    // field is identical for both types — whichever template builds it
    // first serves both.
    buildHullBottomField(opts.template.group);
    if (this.shipType !== 'helibattleship') buildFairingRimBandY(opts.template.group); // v1.7.9: exact rim heights (cached; no-op after the first carrier) — ventral fairing only, the battleship has none
    this.group = opts.template.group.clone(true);
    if (this.shipType === 'helibattleship') {
      // v1.9.0: livery FIRST (it clones every mesh material), then the
      // turret rigging (which clones the rail materials per carrier —
      // the livery clone would otherwise replace them and the
      // RailgunSystem's rail refs would point at detached materials).
      if (opts.side === 'enemy') applyEnemyLivery(this.group, this.shipType);
      this._buildBattleshipTurrets();
    } else {
      this._buildWeapons(); // v1.7.0: bow railgun turret + VLS hatch — after
      // the clone, BEFORE applyEnemyLivery, so the housing (named
      // hull_turret*) gets the enemy crimson tint and the barrels
      // (turretBarrel) keep their dark metal.
      if (opts.side === 'enemy') applyEnemyLivery(this.group, this.shipType);
    }
    this.deckLocalY = opts.template.deckLocalY;
    this.deckHalfX = opts.template.deckHalfX;
    this.deckHalfZ = opts.template.deckHalfZ;
    this.x = opts.x; this.z = opts.z; this.y = opts.alt;
    this.heading = opts.heading;
    this.targetAlt = opts.alt;
    this.vy = 0; this.vx = 0; this.vz = 0;
    this.forwardSpeed = 0; this.rudder = 0; // -1..1
    this.rudderDeg = 0;
    // v1.9.8 player trim layer (set-and-hold, per ship): rudder trim
    // is the commanded rudder angle; pitch/roll trims are attitude
    // offsets in degrees. They persist across handover but only act
    // while this ship is player-selected (playerTrimActive), so AI
    // ships keep their automatic behaviour and taking a ship back
    // re-applies her stored trims through the normal rate limits.
    this.rudderTrimDeg = 0; this.pitchTrimDeg = 0; this.rollTrimDeg = 0;
    this._rollTrimApplied = 0; this.playerTrimActive = false;
    this.telegraphIdx = 5; // ALL STOP
    this.spoolSpeed = 0;
    // v1.9.2 (item 5, defect a) / v1.9.3: orderedSpeed = the speed the
    // ship's CURRENT driver is ordering this frame — driveCarrier's
    // telegraph ordered speed, or the AI controller's desired speed
    // (each driver writes it every frame it runs). It is the ship's
    // real "last command": spoolSpeed is only the TRANSIENT the spool
    // has reached so far. Null = never driven. The v1.6.0 hold
    // (holdSpeed/holdHeading, FLEET/INDV/ANCHOR) is gone with the
    // modes in v1.9.3 — handover is now a pure display of this live
    // state, and the AI resumes from it with no capture.
    this.orderedSpeed = null;
    // v1.4.0 flight-physics states (spec §9): headingRate/pitchRate are
    // lagged rate states, bank is the coordinated-turn result (never an
    // input), spoolSpeed is the ordered-speed state (see game.js).
    this.headingRate = 0; // rad/s
    this.pitchRate = 0; // rad/s
    this.bank = 0; // rad — visual roll from the actual turn rate
    // v1.4.0 throttle (collective-style rotor strength, 0..1; hover at
    // 1/1.45 = 0.69). Player helm sets it on the selected carrier each
    // frame; escorts/AI keep the hover default.
    this.throttle = PHYSICS.THROTTLE_HOVER;
    // v1.6.2 _liftSpool: lift actually produced (fraction of weight).
    // It cuts instantly when throttle drops (fans stop — the v1.4.2
    // freefall model) and spools UP with ROTOR_SPOOL_TAU (6 s), the
    // same asymmetric spool as the falling branch's _fallSpool. Init
    // 1.0 = hover lift: every carrier spawns intact at hover throttle
    // (pods are built below, so lift cannot be read here yet).
    this._liftSpool = 1;
    this.liftThrustNow = 0; // v1.4.2: lift actually produced (fraction of weight) — read by the downwash builder + probes; set every frame in the alive/falling branches
    // v1.4.0 lever arms measured from the GLB's own pod centres
    // (template.podLocals): mean |z| 65.1 m (pitch), mean |x| 58.2 m
    // (roll/yaw). Angular accel from the max 25%-of-W control
    // differential: pitch 0.0173, yaw 0.0148 rad/s^2 (spec nominals
    // 0.024/0.011 assumed 90/42 m levers — re-derived here, §12.3).
    const leverPitch = opts.template.podLocals.reduce((a, p) => a + Math.abs(p.z), 0) / opts.template.podLocals.length;
    const leverRoll = opts.template.podLocals.reduce((a, p) => a + Math.abs(p.x), 0) / opts.template.podLocals.length;
    this.leverPitch = leverPitch; this.leverRoll = leverRoll;
    this.pitchAccel = 0.25 * PHYSICS.WEIGHT * leverPitch / PHYSICS.INERTIA_PITCH * (isBB ? HB_PITCH_RESPONSE : 1);
    this.yawAccel = 0.25 * PHYSICS.WEIGHT * leverRoll / PHYSICS.INERTIA_YAW * (isBB ? HB_PITCH_RESPONSE : 1);
    this.roll = 0; this.pitch = 0; this.list = 0; this._pitchTrim = 0; // v1.7.4: fore/aft damage trim (see alive branch)
    this.yawRate = 0;
    this.slot = { dx: 0, dz: 0, dy: 0 };
    this.avoidUntil = 0; this.avoidOther = null; // post-impact avoidance window (collisions.js NEW-1)
    this.lastFriendlyHit = -1e9; this.lastFriendlyWith = null; // v1.6.8: last same-side collision (game time + other carrier) — HUD marker (fleet row ⚠ + minimap flash)
    this.state = 'alive'; // alive | falling | sinking | capsizing | gone | rested (v1.6.0 Item 2: 'rested' = wreck on the seabed)
    this.fallT = 0; this.sinkT = 0; this.impactY = 0;
    this.fallRollRate = 0; this.fallPitchRate = 0; this.fallYawRate = 0;
    this.breakupT = 0; this.pieces = [];
    // v1.4.0 progressive breakup (research §3): breakUp() is split
    // into beginBreakup() (phases 1–3 on the intact group: crack
    // propagation, hinge, staggered peel) and separatePiece() (phase 4,
    // one segment at a time). breakState: none | cracking | hinging |
    // separating; the ship is lost at the FIRST release, not the last.
    this.breakState = 'none'; this.breakT = 0; this.breakHinge = 0;
    this._breakPlan = null; this._breakCtx = null; this._breakReleased = 0;
    this._breakFirstReleased = false; this._crackRibbons = [];
    // v1.6.0 duplicates fix (C): after a D9 crippled core falls, any
    // later breakUp re-segments ONLY this surviving [lo, hi] range
    // (d units) — never the full hull, whose other regions already
    // exist as pieces. Null unless a D9 has happened.
    this._coreRange = null;
    this._brkSeq = 0; this._hitSeq = 0; this._lastBlastKey = null;
    // v1.4.1 breakup variety: a per-carrier, per-round seed. Every
    // breakup decision — fracture paths (fracSeed), cut spread, stagger,
    // hinge, cook-offs, fall tumble — draws from this RNG, never from
    // Math.random(), so no two carriers break up the same way and no
    // two rounds repeat the same breakup for the same carrier.
    this._brkSeed = (Math.random() * 2 ** 32) >>> 0;
    this._brkRng = mulberry32(this._brkSeed);
    this._breakList = 0; this._breakListTarget = 0; // v1.4.1: pre-breakup list (eases in during cracking/hinging)
    this._sinkDur = 30; // v1.9.7: dormant — the sink is a two-phase model now, not a clock (kept so probes reading it do not break)
    // v1.9.7 (two-phase sink state, set at _waterImpact; see the
    // 'sinking' branch in update()): _sinkFloodV = flooding-phase
    // descent rate (m/s), _sinkVTerm = plunge terminal velocity,
    // _sinkVy = current descent speed, _sinkPhase = 0 flooding /
    // 1 plunge, _sinkBaseY = integrated depth, _sinkSettleT =
    // draft-settle clock, _sinkActiveT = sinking-active clock.
    this._sinkFloodV = 0; this._sinkVTerm = 10; this._sinkVy = 0; this._sinkPhase = 0;
    this._sinkBaseY = null; this._sinkPlungeY = null; this._sinkSettleT = 0; this._sinkActiveT = 0; this._sinkRestY = null;
    this._washAcc = 0; // v1.4.2: downwash spray/mist emission accumulator
    // v1.5.0: damage-detail state (§6). _damageList is the stepped list
    // (radians toward the dead side) added by damage events — pod lost
    // +3°, magazine/engines destroyed +5°, deck destroyed (hatch
    // fails) +8° — so the list grows in steps tied to events, not by
    // smooth easing. _listSteps records each step for probes.
    this._damageList = 0; this._listSteps = [];
    // v1.5.0 D8: flooding state machine while capsizing (null unless
    // capsizing). lastCapsize records the staged list for probes.
    this._capsize = null; this.lastCapsize = null;
    // v1.5.0 D9: crippled-flight shedding — the ship keeps flying while
    // shedding; _crippledLift is the lift still produced (decays to 0).
    this._crippled = false; this._crippledLift = 0;
    // v1.5.0 D13: true-hull-flex prototype hinge groups (structural
    // kill path only) — two clipped clones hinged before separation.
    this._flexGroups = null; this._flexMats = [];
    // v1.5.0 D3: deck buckling/peel — transient overlay meshes on the
    // intact group during cracking/hinging (removed from piece clones).
    this._buckleMeshes = [];
    // v1.5.0 §6: island lights (bridge windows + nav lights) get
    // per-carrier materials so a dead bridge can kill them visibly.
    this._islandLights = [];
    // v1.5.0 §3: freefall tear-off (aero load finishing weakened
    // damage) fires at most once per fall.
    this._fallTearDone = false; this._fallTearT = 0; // v1.8.1: 0.4 s cadence, like the descent tear-off
    // v1.6.6: the same tear-off, for an alive gravity descent
    // (a crippled ship sinking under partial lift) — once per
    // descent, re-armed when controlled flight resumes.
    this._descentTearDone = false; this._descentTearT = 0;
    this.lastDescentTear = null; // v1.6.6 R11: gate snapshot at tear time (probe evidence)
    // v1.5.0 sinking: flood-stage list/trim steps + implosion flag.
    this._sinkFloodStage = 0; this._sinkImploded = false;
    this._sinkTrimTarget = 0;
    this._fallZeroThrottle = false; // v1.4.1: this fall is a zero-throttle fall (pods alive, recoverable)
    this._fallSpool = 0; // v1.4.1: spooled lift thrust (fraction of weight) during a zero-throttle fall
    this.sinkRollTarget = 0; // F10: final list from the damage state
    this.scorches = [];
    this.pitchInput = 0; // v1.2.0 helm pitch command, -1..1 (+ = nose up)
    this.heelKick = 0; // v1.3.0 blast heel (decays in update)
    this.blastVx = 0; this.blastVz = 0; // v1.3.0 blast shove velocity
    this.blastYaw = 0; // v1.3.0 blast yaw kick rate
    this.lastHit = null; // v1.2.0: killing-blow context for varied breakup
    this.radar = null; // island radar bar (spins)
    // Zones
    this.pods = opts.template.podLocals.map((p, i) => ({
      hp: ZONE_HP.pod, alive: true, local: p, meshes: [], disc: null,
      rotorSpin: null, blur: null, spinRate: 0, spinAngle: 0, wobble: 0, smokeT: 0, // v1.4.1 film beat (Winter Soldier/ILM): engines wobble when hit — a struck fan tilts and shudders, decaying over ~1 s
      // v1.4.0: diagonal pairs spin the same way, adjacent pods
      // counter-rotate (quadcopter-style). Pod order is sorted by
      // (z, x), so the old index rule (i===0||i===3) pairs the WRONG
      // diagonals on this model; sign(x*z) pairs them correctly:
      // (port-bow, stbd-stern) share a sign, (stbd-bow, port-stern)
      // share the other.
      spinDir: Math.sign(p.x * p.z) || 1,
    }));
    this._assignPodMeshes();
    // v1.5.0 §6 secondary systems: the island's lights get per-carrier
    // materials (the template shares DM.windowGlow/DM.redNav/DM.greenNav
    // across all carriers — killing one ship's lights must not kill
    // every ship's). A dead bridge sets their emissiveIntensity to 0.
    // v1.9.6: the BB's windows are named 'island_bridge_windows', not
    // 'islandBridgeWindows' — match both, or a BB bridge death would
    // zero the SHARED template material for every battleship (and the
    // band-2 window dim would hit the whole fleet).
    this.group.traverse(o => {
      if (o.isMesh && (o.name === 'islandBridgeWindows' || o.name === 'island_bridge_windows' || o.name === 'islandNavPort' || o.name === 'islandNavStbd')) {
        o.material = o.material.clone();
        this._islandLights.push(o);
      }
    });
    // v1.2.0: per-instance refs to the procedural rotor assemblies
    // (template clones share geometry/materials, but each carrier
    // spins its own rotor groups).
    this.group.traverse(o => {
      if (o.name.startsWith('rotorSpin_')) {
        const i = +o.name.split('_')[1];
        if (this.pods[i]) this.pods[i].rotorSpin = o;
      } else if (o.name.startsWith('rotorBlur_')) {
        const i = +o.name.split('_')[1];
        if (this.pods[i]) this.pods[i].blur = o;
        // Blur opacity is per-carrier (spool state differs), so each
        // carrier gets its own blur material, not the shared template one.
        o.material = o.material.clone();
      } else if (o.name === 'islandRadar') {
        this.radar = o;
      }
    });
    this.zones = {
      reactor: { hp: ZONE_HP.reactor, max: ZONE_HP.reactor },
      magazine: { hp: ZONE_HP.magazine, max: ZONE_HP.magazine },
      bridge: { hp: ZONE_HP.bridge, max: ZONE_HP.bridge },
      deck: { hp: ZONE_HP.deck, max: ZONE_HP.deck },
      engines: { hp: ZONE_HP.engines, max: ZONE_HP.engines },
    };
    this.fires = []; // {zone, lx, lz, intensity, t, height, maxHeight, secondary}
    this.fireT = 0; this.hurtT = 0;
    // v1.7.5: smoke as a tracked state (AF DeploySmoke grammar, own
    // numbers): level 0..1 from damage + fires, height in metres, and
    // a deployable smokescreen (25 s, 60 s cooldown). Emission stays
    // behind the v1.6.4 orb gate — see the fire/hurt/screen sites.
    this.smoke = { level: 0, height: 0, deployed: false, deployT: 0, coolT: 0 };
    this._smokeEmitted = 0; // probe counter: smoke sprites emitted by this ship
    // v1.7.5: sinking presentation state — flooding fraction at sink
    // entry (drives the sink rate), max descent speed, capsize risk
    // (0..1, ramps as hpFrac falls 0.5 -> 0.35, the D8 threshold).
    this.floodFrac = 0; this.sinkRate = 0; this.capsizeRisk = 0;
    this._capsizeWarned = false;
    this.group.position.set(this.x, this.y, this.z);
    this.group.rotation.set(0, -this.heading, 0);
    this.group.userData.carrier = this;
    this.wing = null; // set by game (AirWing)
  }
  // v1.7.7 weapons: VENTRAL railgun turret (moved from the bow deck) +
  // stern VLS hatch, built from the same DM materials as the hull so the
  // turret reads as part of the carrier. SAME SIZE as the v1.7.0–v1.7.6
  // bow turret (housing 6×2.5×8, barrels r 0.55 × 16) — polish only, per
  // Nicholas 2026-12-04: materials/finish, glowing rails, charge-up
  // glow, muzzle flash, recoil, tracer. The mount hangs under the bow
  // underside at z −140 (keel −17.2): a collar pylon ties it to the
  // hull, a traverse ring sits under the housing, the housing hangs
  // below the keel, and the barrels run forward under the bow — the
  // barrel centreline (−21.1) stays below the keel along its whole
  // length. Fragment rule: the turret sits entirely inside the bow
  // segment −166..−83 (barrel tips −158), so breakup slicing never cuts
  // through it — it rides intact on its hull piece. Local frame: +x
  // starboard, +y up, −z bow. Called from the constructor AFTER the
  // template clone and BEFORE applyEnemyLivery, so the housing
  // (hull_turret*) is tinted crimson on the enemy side and the barrels
  // (turretBarrel) are not. The glow rails / muzzle glow are coloured
  // by side here (not via livery) so they stay BRIGHT on both sides.
  _buildWeapons() {
    const train = new THREE.Group();
    train.position.set(0, VENTRAL_TRAIN_Y, VENTRAL_MOUNT_Z); // underbelly, y −18.6
    this.group.add(train);
    // Mount collar — ties the turret to the hull bottom (top 0.1 m
    // inside the keel so it reads as mounted, never floating).
    const collar = dbox(4.5, 1.6, 6, DM.lightGrey, 0, 0.7, 0);
    collar.name = 'hull_turretMount';
    train.add(collar);
    // Traverse ring — the train bearing, a flat disc under the housing.
    const ring = new THREE.Mesh(new THREE.CylinderGeometry(3.4, 3.4, 0.6, 20), DM.hubMetal);
    ring.position.set(0, -0.1, 0);
    ring.name = 'hull_turretRing';
    train.add(ring);
    const housing = dbox(6, 2.5, 8, DM.lightGrey, 0, -1.25, 0);
    housing.name = 'hull_turretHousing';
    train.add(housing);
    // Base plate — a darker trim along the housing's lower edge.
    const base = dbox(6.4, 0.3, 8.4, DM.darkMark, 0, -2.4, 0);
    base.name = 'hull_turretBase';
    train.add(base);
    // Panel seams — thin dark strips on the housing flanks.
    for (const sx of [-3.04, 3.04]) {
      const seam = dbox(0.12, 1.4, 7, DM.darkMark, sx, -1.25, 0);
      seam.name = 'hull_turretSeam';
      train.add(seam);
    }
    const elev = new THREE.Group();
    elev.position.set(VENTRAL_PIVOT.x, VENTRAL_PIVOT.y - VENTRAL_TRAIN_Y, VENTRAL_PIVOT.z - VENTRAL_MOUNT_Z);
    train.add(elev);
    const slide = new THREE.Group();
    elev.add(slide);
    // Glowing rails: the railgun's accelerating rails, one bright strip
    // flanking each barrel (the pair the slug rides between). Unlit
    // MeshBasicMaterial, side colour (player green / enemy red), so they
    // read at any distance and in any light. Animated by the
    // RailgunSystem charge-up (turret.rails) — per-turret materials,
    // never shared DM.
    const railCol = this.side === 'enemy' ? 0xff2a1a : 0x00ff44;
    const rails = [];
    const chargeGlow = [];
    const muzzles = [];
    for (const sx of [-1.6, 1.6]) {
      const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.55, 0.55, 16, 10), DM.hubMetal);
      barrel.rotation.x = -Math.PI / 2; // points −z (bow)
      barrel.position.set(sx, 0, -8);
      barrel.name = 'turretBarrel';
      slide.add(barrel);
      for (const rx of [sx - 0.55, sx + 0.55]) {
        const railMat = new THREE.MeshBasicMaterial({ color: railCol, transparent: true, opacity: 0.95 });
        const rail = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.12, 15), railMat);
        rail.position.set(rx, 0, -8);
        rail.name = 'turretRail';
        slide.add(rail);
        rails.push(railMat);
      }
      const m = new THREE.Object3D();
      m.position.set(sx, 0, -16);
      slide.add(m);
      muzzles.push(m);
      // Muzzle glow — a soft bright halo at each muzzle tip, faint at
      // idle, swelling with the charge-up. Animated by the system
      // (turret.chargeGlow); the firing flash itself is a VFX sprite.
      const glowMat = new THREE.MeshBasicMaterial({ color: railCol, transparent: true, opacity: 0.12, blending: THREE.AdditiveBlending, depthWrite: false });
      const glow = new THREE.Mesh(new THREE.SphereGeometry(0.9, 10, 8), glowMat);
      // v1.9.14 beam rule: glow sphere tangent to the muzzle-tip
      // plane (centre one radius OUTBOARD of the tip), never
      // straddling back into the barrel.
      glow.position.set(sx, 0, -16.9);
      glow.name = 'turretMuzzleGlow';
      slide.add(glow);
      chargeGlow.push(glowMat);
    }
    const hatch = dbox(10, 0.5, 12, DM.darkMark, 0, deckLocalYAt(150) + 0.25, 150);
    hatch.name = 'vlsHatch';
    this.group.add(hatch);
    this.turret = { train, elev, slide, muzzles, rails, chargeGlow };
    // v1.7.9: ventral fairing — grounds the turret to the hull, now a
    // TRUE pebble. The v1.7.7 mount was placed against the profile keel
    // (-17.2 at z -140), but the RENDERED hull bottom at the mount
    // station is -7.7 (hull_19; the bow underside is a long shallow
    // rake, not the profile's sharp dip) — measured by the v178 diag
    // probe, and the exact gap Nicholas photographed: collar top (-17.1)
    // ~9.5 m below the hull, housing top (-18.6) ~11 m below. The
    // fairing is a smooth polar dome (conformal solid), FIXED to the
    // hull (this.group, not the train — it does not rotate), whose rim
    // lies ON the sampled hull bottom (v179-diag2 table) so the junction
    // is tangent — no weld line — and whose pole at -18.3 is the single
    // lowest point, 0.3 m above the housing top (-18.6): no flat bottom
    // anywhere, the gun nestles in the dome's dimple. Same turret, same
    // size, same pivot — the fairing is attachment structure, not a
    // bigger gun. The pebble sits entirely inside the bow segment
    // (-166..-83), so breakup slicing never cuts through it (same rule
    // as the turret); its lowest point (-18.3) is above the turret's
    // (-21.1), so the water-contact and lowest-point math are
    // unchanged. Named hull_turretFairing* so the enemy livery tints
    // it with the hull and it rides the bow piece. The nose runs to
    // z -150; the barrel at max forward elevation (+38 deg) passes well
    // under the nose — the sweep clears the fairing at every bearing
    // (verified by _ventralClear + the v179 arc probe, table unchanged).
    const fairing = new THREE.Mesh(buildFairingGeometry(), DM.fairingHull);
    fairing.name = 'hull_turretFairing';
    this.group.add(fairing);
    // Panel seams on the fairing flanks — the hull's own language
    // (the housing carries the same dark strips). On the pebble they
    // are ribbons that hug the curved surface (fairingSeamPatch):
    // vertical strips running from the flat bottom up the flank to
    // the rim, one longitudinal strip per side on the upper flank.
    // The wedge's straight boxes cannot follow a curved flank.
    for (const sz of [-141.5, -136.5]) {
      this.group.add(fairingSeamPatch(3.0, 5.3, sz - 0.25, sz + 0.25));
      this.group.add(fairingSeamPatch(-5.3, -3.0, sz - 0.25, sz + 0.25));
    }
    this.group.add(fairingSeamPatch(4.4, 4.8, -142.5, -135));
    this.group.add(fairingSeamPatch(-4.8, -4.4, -142.5, -135));
    // v1.9.0: the ventral mount as a turret def — the same shape the
    // battleship's four turrets use, so RailgunSystem trains and fires
    // through turretDefs for both ship types. Alternating single guns
    // (reloadT per barrel), 40 damage, 90 s reload — UNCHANGED.
    this.turretDefs = [{
      kind: 'ventral', name: 'ventral', idx: 0, fwd: true,
      train, elev, elevGroup: elev, slide, muzzles, rails, chargeGlow,
      homeYaw: 0, elevSign: 1, recoilZ: 1,
      pivot: { ...VENTRAL_PIVOT }, muzzleLocal: { ...VENTRAL_MUZZLE },
      solidBox: null, barrels: 2, salvo: false,
      reload: RAILGUN_RELOAD, dmg: RAILGUN_DMG,
      reloadT: [0, RAILGUN_RELOAD / 2], trainYaw: 0, elevAng: 0, recoil: 0, charge: 0, // v1.9.0: elevAng is the angle — `elev` is the elevation group (a duplicate key here used to overwrite it with 0)
    }];
  }
  // v1.9.0: rig the HELIBATTLESHIP's four triple turrets for train +
  // elevation. The model ships the turrets as static groups
  // (turret_mainN at z -120/-74/+128/+96, barrels fixed to -z for the
  // forward pair and +z for the aft pair). Per carrier, after the
  // template clone: the plinth + barbette stay fixed; housing, glacis,
  // roof and the merged detail mesh go on a train group about the
  // turret centreline; the 3 barrels + rails + muzzles go on an
  // elevation group at the barrel centreline height. attach() keeps
  // every mesh's world transform, so the detail mesh (baked in carrier
  // coords, not a child of the turret group) lands correctly too.
  // Rail materials are cloned per carrier (the template shares one
  // gunmetal material across all 12 rails) and given an emissive
  // channel for the RailgunSystem charge-up glow. The defs feed
  // RailgunSystem.turrets — the ventral `this.turret` is not built
  // for this ship type.
  _buildBattleshipTurrets() {
    this.group.updateMatrixWorld(true);
    const railCol = this.side === 'enemy' ? 0xff2a1a : 0x00ff44;
    this.turretDefs = [];
    HB_TURRET_STATIONS.forEach((st, ti) => {
      const tGroup = this.group.getObjectByName(st.name);
      if (!tGroup) return;
      const train = new THREE.Group();
      train.name = 'hbTrain_' + (ti + 1);
      tGroup.add(train);
      const elev = new THREE.Group();
      elev.position.set(0, st.barrelY, 0);
      elev.name = 'hbElev_' + (ti + 1);
      train.add(elev);
      const toTrain = [], toElev = [];
      const kids = [...tGroup.children];
      for (const o of kids) {
        if (o === train || o === elev) continue;
        const n = o.name || '';
        if (/_(housing|glacis|roof)$/.test(n)) toTrain.push(o);
        else if (/_(barrel|rail|muzzle)_\d$/.test(n)) toElev.push(o);
      }
      // Merged per-turret detail (rangefinder hoods, roof hatch,
      // periscopes, base step) is a top-level mesh, not a child of
      // the turret group — it trains with its turret.
      const detail = this.group.getObjectByName(st.name + '_detail');
      if (detail) toTrain.push(detail);
      for (const o of toTrain) train.attach(o);
      for (const o of toElev) elev.attach(o);
      const muzzles = [];
      const rails = [];
      elev.traverse(o => {
        if (!o.isMesh) return;
        if (/_(muzzle)_\d$/.test(o.name || '')) muzzles.push(o);
        if (/_(rail)_\d$/.test(o.name || '')) {
          o.material = o.material.clone();
          o.material.emissive = new THREE.Color(railCol);
          o.material.emissiveIntensity = 0;
          o.material.userData.hbGlow = true; // v1.9.0: RailgunSystem._applyCharge drives emissiveIntensity on these rails (a colour lerp would not show under their maps)
          rails.push(o.material);
        }
      });
      muzzles.sort((a, b) => (a.name < b.name ? -1 : 1));
      // v1.9.14 muzzle anchors: the aft turrets' (T3/T4) muzzle
      // anchor x positions had collapsed to ~0.09 m separation
      // (barrels are at +/-4.2 m), so all three slugs/beams left
      // from effectively one point and their halos merged. Anchor
      // each muzzle in the elevation group at its barrel's x —
      // forward [-4.2, 0, 4.2], aft [4.2, 0, -4.2] (the aft train
      // home yaw is pi, so elev-local x is mirrored in carrier
      // space) — centre y/z unchanged.
      const barrelX = st.fwd ? [-4.2, 0, 4.2] : [4.2, 0, -4.2];
      muzzles.forEach((mz, i) => { if (barrelX[i] !== undefined) mz.position.x = barrelX[i]; });
      this.turretDefs.push({
        kind: 'hb', name: st.name, idx: ti, fwd: st.fwd,
        train, elevGroup: elev, muzzles, rails, chargeGlow: [],
        homeYaw: st.fwd ? 0 : Math.PI, elevSign: st.fwd ? 1 : -1, recoilZ: st.fwd ? 1 : -1,
        pivot: { x: 0, y: st.barrelY, z: st.z },
        muzzleLocal: { x: 0, y: st.barrelY, z: st.z + (st.fwd ? -25.5 : 25.5) },
        solidBox: HB_TURRET_SOLID[ti],
        barrels: 3, salvo: true, reload: HB_TURRET_RELOAD, dmg: HB_RAILGUN_DMG,
        reloadT: [ti * 15], trainYaw: 0, elevAng: 0, recoil: 0, charge: 0,
      });
    });
  }
  // v1.9.14 beam rule (Nicholas, 17 Dec): a railgun beam travels
  // only FROM the muzzle and OUTWARD — it must never phase through
  // its own ship. Analytic own-ship solid test in carrier-local
  // coords, shared by the barrel sweep, the slug-ray clearance and
  // the rendered-beam clip in railgun.js. Hull profile (margin on
  // every side, not just the keel), rotor-pod discs (the sponsons
  // sit outside the hull profile width), island/superstructure,
  // every turret solid box, VLS pods and the ventral fairing.
  // excludeDef skips the firing turret's own box (its barrel
  // legitimately emerges from it); slug/beam tests pass null so a
  // shot back across its own housing is blocked/clipped too.
  _ownShipSolidAt(x, y, z, margin = 0, excludeDef = null) {
    const s = hullSectionAt(z);
    if (Math.abs(z) <= 166.5 + margin && Math.abs(x) <= s.w + margin &&
        y > s.k - margin && y < this.deckYAt(z) + margin) return true;
    for (const p of this.pods) {
      const dx = x - p.local.x, dz = z - p.local.z, r = (p.local.r || 19) + 2.5 + margin;
      if (dx * dx + dz * dz <= r * r && y > -5.2 - margin && y < -0.2 + margin) return true;
    }
    // Deck apron / pod shelf (deck_outer measured x ±94, y -4.24..1.86,
    // z -82..131): wider and higher than the hull profile at the
    // sides — downward side-aft rays clipped it in the mesh sweep.
    if (Math.abs(x) <= 94 + margin && z >= -82 - margin && z <= 131 + margin &&
        y >= -4.3 - margin && y <= 1.9 + margin) return true;
    if (this.shipType === 'helibattleship') {
      const b = HB_SUPERSTRUCTURE_BOX;
      if (Math.abs(x) <= b.x + margin && y >= b.yLo - margin && y <= b.yHi + margin &&
          z >= b.zLo - margin && z <= b.zHi + margin) return true;
      for (const o of this.turretDefs) {
        if (o === excludeDef || !o.solidBox) continue;
        const t = o.solidBox;
        if (Math.abs(x) <= t.x + margin && y >= t.yLo - margin && y <= t.yHi + margin &&
            z >= t.zLo - margin && z <= t.zHi + margin) return true;
      }
      for (const mp of (this.mslPods || [])) {
        if (Math.abs(x - mp.x) <= 2.2 + margin && Math.abs(z - mp.z) <= 3.1 + margin &&
            y >= -4.1 - margin && y <= 4.2 + margin) return true;
      }
    } else {
      // Helicarrier island (measured bounds x 8.9..32.2, y -1.7..35,
      // z 45.9..99.3) — above-deck structure the hull profile misses.
      if (x >= 8.9 - margin && x <= 32.2 + margin && y >= -1.7 - margin && y <= 35 + margin &&
          z >= 45.9 - margin && z <= 99.3 + margin) return true;
      // Bow underside lobes (hull_19 measured x ±36, y -25.3..-4.2,
      // z -155..-2): the shell hangs deeper at the sides than the
      // centreline keel profile — side-aft ventral rays clipped it
      // in the mesh sweep. Centreline (|x|<12) stays open for the
      // ventral mount itself.
      if (Math.abs(x) >= 12 - margin && Math.abs(x) <= 36 + margin &&
          z >= -140 - margin && z <= -90 + margin &&
          y >= -25.5 - margin && y <= -13 + margin) return true;
      if (this._pointInFairing(x, y, z, Math.max(0.55, margin))) return true;
    }
    return false;
  }
  // v1.9.6: the barrel-sweep half of the clearance test, shared by
  // _hbClear/_ventralClear AND by RailgunSystem's pose-clamp table —
  // one function, so the table and the fire gate cannot drift.
  // v1.9.14: the sweep samples the ACTUAL barrel segment — BB pivot
  // to muzzle tip is 26.5 m (the old 22 m sweep from the pivot
  // missed the last 4.5 m and sampled breech space instead), all
  // three barrels at ±4.2 m, against the full own-ship solid test
  // (pods/island/VLS included). The slug ray is NOT part of this
  // test: a pose is legal when the barrel itself is clear, even
  // where the slug ray is blocked (the full test gates fire).
  _barrelSweepClear(def, bearing, elev) {
    const cb = Math.cos(bearing), sb = Math.sin(bearing);
    const ce = Math.cos(elev), se = Math.sin(elev);
    const dx = sb * ce, dy = se, dz = -cb * ce; // firing direction, carrier-local
    if (def && def.kind === 'hb') {
      const px = def.pivot.x, py = def.pivot.y, pz = def.pivot.z;
      for (const off of [-4.2, 0, 4.2]) {
        const ox = px + cb * off, oz = pz + sb * off;
        for (let r = 3.5; r <= 26.7; r += 1.45) {
          if (this._ownShipSolidAt(ox + dx * r, py + dy * r, oz + dz * r, 0.55, def)) return false;
        }
      }
      return true;
    }
    for (const off of [-1.6, 1.6]) {
      const ox = VENTRAL_PIVOT.x + cb * off, oz = VENTRAL_PIVOT.z + sb * off;
      for (let r = 0; r <= 16.15; r += 1.35) {
        if (this._ownShipSolidAt(ox + dx * r, VENTRAL_PIVOT.y + dy * r, oz + dz * r, 0.55, null)) return false;
      }
    }
    return true;
  }
  // v1.9.0: HELIBATTLESHIP turret hull clearance — the deck-turret
  // twin of _ventralClear. Full 360° train, but the shot must clear
  // the own hull (ray-march + barrel sweep, 2 m slug margin / 0.55 m
  // barrel margin, same numbers as the ventral test), the centreline
  // superstructure block, and every OTHER turret's solid box. Forward
  // turrets firing aft and aft turrets firing forward cross the
  // superstructure and hold fire at level elevation; high-elevation
  // shots that clear the island's top (23.6 m) are allowed, exactly
  // as the ventral gun's elevation-by-bearing arc allows high shots
  // over the bow. T2 superfiring over T1 clears by 3.13 m (barrel
  // underside 8.34 vs T1 roof 5.21) and the box test reproduces it.
  _hbClear(def, bearing, elev) {
    const cb = Math.cos(bearing), sb = Math.sin(bearing);
    const ce = Math.cos(elev), se = Math.sin(elev);
    const dx = sb * ce, dy = se, dz = -cb * ce; // firing direction, carrier-local
    if (!this._barrelSweepClear(def, bearing, elev)) return false;
    // v1.9.14 beam rule: slug rays start at the ACTUAL muzzle exit
    // for this pose — pivot + 26.7 m along the firing direction
    // (anchor 25.69 m + 1.0 m exit offset, matching railgun.js),
    // outer barrels ±4.2 m perpendicular. The old ray marched from
    // the HOME muzzle (def.muzzleLocal) whatever the train, so an
    // aft shot was judged from the bow and could be called clear
    // while the real beam started inside a sister turret's barrels.
    for (const off of [-4.2, 0, 4.2]) {
      const ox = def.pivot.x + cb * off + dx * 26.7;
      const oy = def.pivot.y + dy * 26.7;
      const oz = def.pivot.z + sb * off + dz * 26.7;
      for (let r = 0; r <= 500; r += 3) {
        const x = ox + dx * r, y = oy + dy * r, z = oz + dz * r;
        if (Math.abs(x) > 110 || Math.abs(z) > 190 || y > 70 || y < -60) break;
        if (this._ownShipSolidAt(x, y, z, 1.25, null)) return false;
      }
    }
    return true;
  }
  // v1.7.7: ventral railgun hull clearance. A ray from the ventral
  // muzzle in the local firing direction (bearing off the bow, elevation)
  // clears the own hull if neither the slug path nor the barrel sweep
  // enters the hull volume. The hull at station z spans keel(z)..deck(z)
  // within half-width w(z); the CENTRELINE keel is the underside (the
  // real bottom is shallower at the sides, so a clear result is a true
  // clear — the test is conservative by construction). A 2 m safety
  // margin covers slug dispersion (±25 m across at range ≈ 0.7°) and the
  // 4 m march step. The muzzle is below the keel everywhere along the
  // barrel's forward line, so forward shots clear at high elevation;
  // dead astern the deep midship keel (−29.8) sits ABOVE the muzzle
  // height (−21.1), so level astern shots are blocked and only downward
  // shots clear. Called from RailgunSystem._inArc.
  _ventralClear(bearing, elev) {
    const cb = Math.cos(bearing), sb = Math.sin(bearing);
    const ce = Math.cos(elev), se = Math.sin(elev);
    const dx = sb * ce, dy = se, dz = -cb * ce; // firing direction, carrier-local
    // Barrel sweep: the 16 m barrel pivoting at VENTRAL_PIVOT must not
    // clip the hull (the slug ray alone would allow elevations the
    // barrel itself cannot reach — the barrel tip rises toward the bow
    // underside as it elevates). v1.7.8: the sweep must also clear the
    // ventral fairing (its nose is the binding surface at max
    // forward elevation — the barrel passes ~1.4 m under the
    // flat-bottom edge at +38 deg).
    if (!this._barrelSweepClear(null, bearing, elev)) return false;
    // v1.9.14 beam rule: slug rays from the ACTUAL muzzle exits for
    // this pose (pivot + 16.15 m along the firing direction, guns
    // ±1.6 m perpendicular) — the old ray marched from the fixed
    // bow muzzle whatever the train. Same own-ship solid test as
    // the battleship, island and pods included.
    for (const off of [-1.6, 1.6]) {
      const ox = VENTRAL_PIVOT.x + cb * off + dx * 16.15;
      const oy = VENTRAL_PIVOT.y + dy * 16.15;
      const oz = VENTRAL_PIVOT.z + sb * off + dz * 16.15;
      for (let r = 0; r <= 500; r += 3) {
        const x = ox + dx * r, y = oy + dy * r, z = oz + dz * r;
        if (Math.abs(x) > 110 || Math.abs(z) > 190 || y > 70 || y < -60) break;
        if (this._ownShipSolidAt(x, y, z, 1.25, null)) return false;
      }
    }
    return true;
  }
  // v1.7.7: is the carrier-local point inside the hull volume (with a
  // safety margin added to the keel)? The hull at station z spans
  // keel(z)..deck(z) within half-width w(z).
  _pointInHull(x, y, z, margin = 0) {
    const s = hullSectionAt(z);
    if (Math.abs(x) > s.w) return false;
    return y > s.k - margin && y < this.deckYAt(z);
  }
  // v1.7.9: is the carrier-local point inside the ventral fairing
  // (with a safety margin)? The fairing is the conformal pebble built in
  // _buildWeapons: ellipse (semi-axes 7 x 8 m about (0, -142)), y from
  // fairingBottomAt(x, z) to fairingCapAt(x, z) = hull bottom + 0.5 m.
  // This test uses the TABLE, while the mesh's rim ring is exact (raycast):
  // where the table undershoots the true hull (at the rib, by up to
  // 2.85 m) the test volume is slightly LARGER than the mesh, so the
  // clearance check is conservative there; the 0.55 m barrel margin
  // covers the 0.15 m band where they differ.
  // Margin 0.55 m = the barrel radius: the barrel is a rigid cylinder,
  // so its SURFACE must not touch the fairing. The hull test's 2 m margin
  // (slug dispersion + 4 m ray step) does not apply to the barrel — the
  // barrel sweep is a rigid-body check, and the slug ray starts at the
  // muzzle 14.5 m forward of the fairing front and only moves away from it.
  _pointInFairing(x, y, z, margin = 0.55) {
    // Ellipse test, expanded by the margin in both axes.
    const ex = (x - FAIRING_CENTRE.x) / (FAIRING_AX + margin);
    const ez = (z - FAIRING_CENTRE.z) / (FAIRING_AZ + margin);
    if (ex * ex + ez * ez > 1) return false;
    return y > fairingBottomAt(x, z) - margin && y < fairingCapAt(x, z) + margin;
  }
  _assignPodMeshes() {
    const podMeshes = [];
    this.group.traverse(o => {
      // v1.4.0: the pod's mesh set is the STL fan itself (rotorSpin_*,
      // so a destroyed pod hides its fan), the duct cap disc and the
      // blur-disc group (rotorAsm_*, added below). The old model's
      // rotor_disc_/rotor_hub_/duct_ring_/podSponson_ meshes are gone.
      if (o.isMesh && (o.name.startsWith('rotorSpin_') || o.name.startsWith('podDuctCap_'))) {
        const b = new THREE.Box3().setFromObject(o);
        const c = b.getCenter(new THREE.Vector3());
        podMeshes.push({ o, c });
      }
    });
    for (const pm of podMeshes) {
      let best = null, bd = 1e9;
      this.pods.forEach((p, i) => {
        const d = (pm.c.x - p.local.x) ** 2 + (pm.c.z - p.local.z) ** 2;
        if (d < bd) { bd = d; best = i; }
      });
      if (best !== null) this.pods[best].meshes.push(pm.o);
    }
    // v1.4.0: the blur-disc group (rotorAsm_*) belongs to its pod, so
    // a destroyed pod hides its blur disc with its fan and duct cap.
    this.group.traverse(o => {
      if (o.name.startsWith('rotorAsm_')) {
        const i = +o.name.split('_')[1];
        if (this.pods[i]) this.pods[i].meshes.push(o);
      }
    });
  }
  get lift() { return this.pods.filter(p => p.alive).length / 4; }
  // v1.7.0 graded lift: per-pod thrust factor from its own HP (continuous,
  // not binary). Binary lift stays for kill triggers/messages; only the
  // THRUST path reads liftFrac.
  // _podFrac: the pod's HEALTH fraction (linear, hp/100) — display,
  // smoke-vent gate, rotor spin (RPM ∝ health) still read this.
  _podFrac(p) { return p.alive ? Math.max(0, Math.min(1, p.hp / 100)) : 0; }
  // v1.8.1: _podThrust — the pod's THRUST fraction. Rotor thrust
  // T = C_T·ρ·A·(ΩR)², so thrust falls as the SQUARE of the tip
  // speed a damaged pod can sustain; sustainable tip speed scales
  // with pod health, so thrust ∝ f², not f. A pod at half health
  // delivers a quarter of its thrust, not half. liftFrac (and
  // everything that reads it: hover throttle, liftTarget, list/
  // trim, margin, spool, authority) is now the mean THRUST
  // fraction. Full health is unchanged (1² = 1): hover stays 0.69.
  _podThrust(p) { const f = this._podFrac(p); return f * f; }
  get liftFrac() { return this.pods.reduce((a, p) => a + this._podThrust(p), 0) / 4; }
  get hoverThrottle() { return 1 / (PHYSICS.T_LIFT_MAX_RATIO * this.liftRatio * Math.max(this.liftFrac, 1e-6)); } // v1.9.0: the battleship's uprated fans lift 136,000 t of thrust against 136,000 t of ship — hover is 0.69 at full health, the same as the helicarrier
  // v1.8.1 sputter: a near-death pod (raw health f < 0.35) cannot hold
  // a steady flame — its thrust oscillates ±20% at ~1 Hz (combustion
  // instability in a damaged ducted fan), phase fixed per pod so the
  // pattern is deterministic. Returns the ship-level lift multiplier
  // (1 when no pod sputters), weighted by each sputtering pod's share
  // of total thrust. Applied to liftTarget only — hoverThrottle stays
  // the steady value.
  _sputterFactor(time) {
    const total = this.liftFrac;
    if (total <= 1e-6) return 1;
    let f = 1;
    for (let i = 0; i < this.pods.length; i++) {
      const p = this.pods[i];
      const raw = this._podFrac(p);
      if (p.alive && raw > 0 && raw < 0.35) {
        f += 0.2 * Math.sin(2 * Math.PI * 1.0 * time + i * 1.7) * (this._podThrust(p) / (4 * total));
      }
    }
    return f;
  }
  get alive() { return this.state === 'alive'; }
  get totalHp() {
    let s = this.pods.reduce((a, p) => a + Math.max(0, p.hp), 0);
    for (const k in this.zones) s += Math.max(0, this.zones[k].hp);
    return s;
  }
  get maxHp() { return 4 * ZONE_HP.pod + ZONE_HP.reactor + ZONE_HP.magazine + ZONE_HP.bridge + ZONE_HP.deck + ZONE_HP.engines; }
  get hpFrac() { return this.totalHp / this.maxHp; }
  get engineFactor() { const f = this.zones.engines.hp / this.zones.engines.max; return 0.2 + 0.8 * Math.max(0, f); }
  // v1.9.0: deck height at a station for THIS ship type (the
  // battleship's teak deck is flat -3.69 / +1.86, not the helicarrier's
  // sloped Ford deck). Every per-carrier deck lookup goes through
  // here; the module-level cap functions take it via opts.shipType.
  deckYAt(lz) { return deckLocalYAt(lz, this.shipType); }
  // v1.9.0: rocket-blast zone anchors for THIS ship type. The
  // helicarrier's bridge anchor (20, 72) is the starboard island; the
  // battleship's tower is centreline, so her bridge anchor is its
  // centre (0, 24). Magazine/reactor/engines are the same stations.
  get zoneAnchors() {
    if (this.shipType === 'helibattleship') {
      return [
        { zone: 'magazine', lx: 0, lz: -120 },
        { zone: 'engines', lx: 0, lz: 130 },
        { zone: 'bridge', lx: 0, lz: 24 },
        { zone: 'reactor', lx: 0, lz: 0 },
      ];
    }
    return [
      { zone: 'magazine', lx: 0, lz: -120 },
      { zone: 'engines', lx: 0, lz: 130 },
      { zone: 'bridge', lx: 20, lz: 72 },
      { zone: 'reactor', lx: 0, lz: 0 },
    ];
  }
  get steeringFactor() { const f = this.zones.bridge.hp / this.zones.bridge.max; return f <= 0 ? 0.25 : f < 0.5 ? 0.4 : 1; }
  get deckFactor() { const f = this.zones.deck.hp / this.zones.deck.max; return f; }
  // v1.9.2 (BB air wing removal): a HELIBATTLESHIP has no air wing
  // and can never launch — the gate lives here so every caller
  // (Squadron.launch, CAP, autoAirOps, director target scoring)
  // sees the same answer from one test.
  get canLaunch() { return this.shipType !== 'helibattleship' && this.alive && this.deckFactor >= 0.3; }
  // v1.4.0: the deck is SLOPED (DECK_PROFILE) — every point on it is
  // at deckLocalYAt(lz), not at one flat height. deckTopY() is the
  // reference height at mid-deck (lz 0), used for approach altitudes.
  deckTopY() { return this.y + this.deckYAt(0); }
  deckPoint(lx, lz) {
    return this.group.localToWorld(new THREE.Vector3(lx, this.deckYAt(lz), lz));
  }
  // v1.9.0: any carrier-local point in world coords (VLS pod tops).
  localPoint(lx, ly, lz) {
    return this.group.localToWorld(new THREE.Vector3(lx, ly, lz));
  }
  localFromWorld(x, z) {
    const v = this.group.worldToLocal(new THREE.Vector3(x, this.y, z));
    return { lx: v.x, lz: v.z };
  }
  deckContains(lx, lz) { return Math.abs(lx) <= deckHalfWidthAt(lz) && Math.abs(lz) <= this.deckHalfZ; }
  deckHeightAt(x, z) {
    if (!this.alive) return -Infinity;
    const l = this.localFromWorld(x, z);
    return this.deckContains(l.lx, l.lz) ? this.y + this.deckYAt(l.lz) : -Infinity;
  }
  velocityAt(x, z) {
    const fx = Math.sin(this.heading), fz = -Math.cos(this.heading);
    const rx = Math.cos(this.heading), rz = Math.sin(this.heading);
    const dx = x - this.x, dz = z - this.z;
    const rAlong = dx * fx + dz * fz, rAcross = dx * rx + dz * rz;
    return {
      x: this.vx - rz * this.yawRate * rAlong + fz * 0, // yawRate x r, simplified
      z: this.vz + rx * this.yawRate * rAlong,
      _across: rAcross,
    };
  }
  // v1.3.0 blastImpulse (Hurricane v10.1, metric): an inverse-square
  // physical blast. A detonation shoves the hull away from the blast,
  // heels it away, and kicks the yaw if the blast is off-centre. Nearby
  // ships feel it too, falling off with the square of the distance.
  // Hurricane blastRadius 40u -> 40*5.74 = 230 m; falloff P/(1+d2/100)
  // is in Hurricane units, so here fall = power/(1+d2/2500) with the
  // same shape at metre scale. Called from damage() for hard hits and
  // from detonate()/breakUp() — never for light bumps.
  // v1.4.0 mass (audit F8): ONE impulse per detonation event — the old
  // code stacked three applications (damage + detonate + breakUp) into
  // a 20.8 m/s instant shove on a neighbour 100 m away (2.5 GN·s, 46 s
  // of full flank thrust in one frame). Callers pass one event key per
  // kill; only the largest application of that key lands, the rest is
  // the delta.
  // v1.6.0 mass discipline (27 Nov): the F8 coefficients were still
  // ~2000x too violent for a 120,000,000 kg ship — a 30-damage bomb
  // heeled her 5.7 deg and shoved her ~1 m/s, a 70-damage hit 2.2 m/s.
  // A real 500 kg bomb at ~300 m/s carries J ~= 1.5e5 N*s, so
  // dv = J/m ~= 0.001 m/s, and the roll impulse (J x ~30 m lever
  // against I_roll ~= 7e10 kg*m^2) is ~0.004 deg — the ship should
  // barely move. The retune below is ~100x the physical value, not
  // exact physics: a readable shudder (heel <= 0.46 deg, shove
  // <= 0.1 m/s, yaw <= 0.06 deg total) with the flash/fireball/smoke
  // carrying the hit feedback at range. Coefficient 0.06 -> 0.002 and
  // total dv capped at 0.1 m/s per event; heel 0.1 -> 0.008 rad,
  // clamped to +-0.015 rad total so repeated hits cannot stack it
  // into a big roll; yaw 0.05 -> 0.002 rad/s, clamped to +-0.0015.
  blastImpulse(bx, bz, power, key) {
    if (this.state !== 'alive') return;
    const dx = this.x - bx, dz = this.z - bz;
    const d2 = dx * dx + dz * dz, d = Math.sqrt(d2) || 1;
    if (d > 230) return;
    let fall = power / (1 + d2 / 2500);
    if (key) {
      this._blastByKey = this._blastByKey || {};
      const prev = this._blastByKey[key] || 0;
      if (fall <= prev) return; // already applied a larger one for this event
      this._blastByKey[key] = fall;
      fall = fall - prev; // apply only the delta
      this._blastVByKey = this._blastVByKey || {};
      const applied = this._blastVByKey[key] || 0;
      const addV = fall * 0.002;
      if (applied + addV > 0.1) fall = Math.max(0, (0.1 - applied) / 0.002);
      this._blastVByKey[key] = Math.min(0.1, applied + fall * 0.002);
    }
    const nx = dx / d, nz = dz / d;
    this.blastVx += nx * fall * 0.002;
    this.blastVz += nz * fall * 0.002;
    const lat = dx * Math.cos(this.heading) + dz * Math.sin(this.heading);
    this.heelKick -= Math.sign(lat || 1) * 0.008 * Math.min(1, fall / 6);
    this.heelKick = Math.max(-0.015, Math.min(0.015, this.heelKick));
    this.blastYaw += (Math.random() - 0.5) * 0.002 * Math.min(1, fall / 6);
    this.blastYaw = Math.max(-0.0015, Math.min(0.0015, this.blastYaw));
  }
  zoneAt(lx, lz, fromAbove) {
    // v1.9.0: battleship turrets are their own damage zones — a hit
    // on a turret's footprint (housing + barbette, |x| <= 10,
    // |z - turretZ| <= 13) damages that turret (120 HP, silences it),
    // never the magazine/engines/reactor/pod underneath it. Checked
    // first: T1 sits over the magazine, T2 over the reactor approach,
    // and without this a slug aimed at T2 would read as a pod hit.
    if (this.shipType === 'helibattleship') {
      for (let i = 0; i < HB_TURRET_STATIONS.length; i++) {
        const st = HB_TURRET_STATIONS[i];
        if (Math.abs(lx) <= 10 && Math.abs(lz - st.z) <= 13) return 'turret:' + i;
      }
    }
    const along = -lz / (CARRIER_LEN / 2); // +1 = bow, -1 = stern
    if (along > 0.5) return 'magazine';
    if (along < -0.55) return 'engines';
    if (this.shipType === 'helibattleship') {
      if (lx >= -11 && lx <= 11 && lz >= -30 && lz <= 77) return 'bridge'; // v1.9.0: centreline tower footprint (measured)
    } else if (lx >= 9 && lx <= 32 && lz >= 47 && lz <= 98) return 'bridge'; // v1.4.0: STL island footprint (starboard)
    if (lx >= -20 && lx <= 20 && lz >= -40 && lz <= 40) return 'reactor';
    if (fromAbove && Math.random() < 0.35) return 'deck';
    let best = null, bd = 1e9;
    this.pods.forEach((p, i) => {
      if (!p.alive) return;
      const d = (lx - p.local.x) ** 2 + (lz - p.local.z) ** 2;
      if (d < bd) { bd = d; best = i; }
    });
    if (best !== null && bd < 90 * 90) return 'pod:' + best;
    return 'deck';
  }
  // v1.5.0 §6: the list grows in STEPS tied to damage events, not by
  // smooth easing — pod lost +3° (0.052 rad), magazine/engines
  // destroyed (flooding) +5° (0.087), deck destroyed (hatch fails) +8°
  // (0.14), each toward the side that took the damage. Capped at 0.35
  // rad (~20°) so the stepped list never swamps the breakup list.
  // v1.7.4 sign (probed on rendered frames): positive roll dips the
  // PORT side (rotation.z), so a hit on the starboard (+x) side steps
  // the list NEGATIVE — toward the hit side. The old sign listed AWAY
  // from the damage.
  _addListStep(rad, event, sideSign) {
    const s = sideSign >= 0 ? -1 : 1;
    this._damageList = Math.max(-0.35, Math.min(0.35, this._damageList + s * rad));
    this._listSteps.push({ t: null, event, deg: +(s * rad * 180 / Math.PI).toFixed(1), totalDeg: +(this._damageList * 180 / Math.PI).toFixed(1) });
    if (this._listSteps.length > 12) this._listSteps.shift();
  }
  _killIslandLights() {
    for (const m of this._islandLights) {
      if (m.material && m.material.emissiveIntensity !== undefined) m.material.emissiveIntensity = 0;
    }
  }
  damage(amount, lx, lz, fromAbove, ctx, opts) {
    if (this.state !== 'alive') return;
    const zoneKey = (opts && opts.zone) || this.zoneAt(lx, lz, fromAbove);
    // v1.2.0: remember the killing-blow context — where she was hit,
    // how hard, and her speed/altitude/attitude at the time — so the
    // breakup that follows varies with the damage, not a fixed script.
    this.lastHit = {
      zone: zoneKey, amount, lx, lz,
      speed: this.forwardSpeed, alt: this.y,
      pitch: this.pitch, roll: this.roll, heading: this.heading,
      lift: this.liftFrac,
    };
    // v1.9.6: tier store for the phase-2 tiered scorch (§1i-B) —
    // max-wins per zone, written here and in detonate(). The visuals
    // do not read it yet; the follow-up is a one-line shape/radius
    // pick in _dmgDecal. Tiers: 1 light (<40), 2 heavy (40-99),
    // 3 detonation-class (>=100, or any detonate()).
    this._dmgTier = this._dmgTier || {};
    this._dmgTier[zoneKey] = Math.max(this._dmgTier[zoneKey] || 0, amount >= 100 ? 3 : amount >= 40 ? 2 : 1);
    // v1.9.13 Workstream E: the hit flash centres on solid hull at
    // that station (solidHalfWidthAt), not the deck-strip box —
    // a bow hit at lx 38 used to flash in empty air off the taper.
    const wp = this.deckPoint(clampSolidLx(lx, lz, 2), Math.max(-this.deckHalfZ, Math.min(this.deckHalfZ, lz)));
    const szF = CARRIER_LEN / 42;
    const magHit = zoneKey === 'magazine';
    // Collision grind ticks pass { quiet: true } — zone damage only, no
    // hit flash per tick (the collision code sparks instead).
    // { noIgnite: true } keeps light collision bumps from starting fires.
    // v1.3.0 (H): a scorch decal is applied on EVERY hit, quiet or not —
    // Hurricane calls addScorch in both damage paths. Only the flash/FX
    // is skipped for quiet ticks.
    // v1.9.6 hygiene (§1c limited): the persistent hit mark is a mesh
    // starburst now, not the addScorch sprite — a sprite ignores the
    // _separatePiece clip planes and floats on every fragment after a
    // breakup. Radius by hit severity: 10 light / 18 heavy / 28
    // detonation-class. Turret hits mark the turret roof (level, at
    // roof height); hull/pod hits mark the deck at the hit point,
    // clamped onto the deck. (v1.9.12: the travelling-front trail is
    // a mesh decal too — _frontScorch; addScorch is deleted.)
    {
      const blastR = amount >= 100 ? 28 : amount >= 40 ? 18 : 10;
      if (zoneKey.startsWith('turret:')) {
        const st = HB_TURRET_STATIONS[+zoneKey.split(':')[1]];
        if (st) this._dmgBlast(zoneKey, 0, st.z, blastR, { ly: st.barrelY + 2.95, tilt: 0, roofHalf: { x: 9.5, z: 9 }, turretIdx: +zoneKey.split(':')[1] });
        else this._dmgBlast(zoneKey, lx, lz, blastR);
      } else if (zoneKey.startsWith('pod:')) {
        this._dmgBlast(zoneKey, lx, lz, blastR);
      } else {
        const clx = clampSolidLx(lx, lz, 2);
        const clz = Math.max(-this.deckHalfZ + 2, Math.min(this.deckHalfZ - 2, lz));
        this._dmgBlast(zoneKey, clx, clz, blastR);
      }
    }
    if (!opts || !opts.quiet) {
      ctx.vfx.hitFX(wp.x, wp.y + 4, wp.z, amount, szF, magHit, { x: this.vx, y: this.vy, z: this.vz });
    }
    // v1.3.0 (H): hard hits physically shove this carrier and her
    // neighbours (inverse-square blast impulse). v1.4.0 F8: one event
    // key per hit, shared with detonate()/breakUp() below so a kill
    // that detonates applies a single impulse, not three stacked ones.
    if (amount >= 15 && ctx.carriers) {
      const bkey = (opts && opts.blastKey) || `hit:${this.id}:${++this._hitSeq}`;
      this._lastBlastKey = bkey;
      for (const c of ctx.carriers) c.blastImpulse(wp.x, wp.z, amount * 0.6, bkey);
    }
    let detonate = false;
    if (zoneKey.startsWith('turret:')) {
      // v1.9.0: a turret hit damages that turret only (120 HP). A dead
      // turret is silenced (RailgunSystem skips it) but the ship stays
      // afloat — turret HP is outside maxHp/hpFrac, like a weapon kill,
      // not a hull kill. No fire: the fire drain cannot resolve a
      // turret zone (see _timeToBurnOut), so turrets never ignite.
      const ti = +zoneKey.split(':')[1];
      const t = this.turrets ? this.turrets[ti] : null;
      if (t && !t.dead) {
        t.hp = Math.max(0, t.hp - amount);
        if (t.hp <= 0) {
          t.dead = true;
          this._killTurretVisual(ti, ctx);
          ctx.msg(`${this.name}: turret ${ti + 1} destroyed — main battery silenced`);
        }
      }
    } else if (zoneKey.startsWith('pod:')) {
      const pod = this.pods[+zoneKey.split(':')[1]];
      pod.hp -= amount;
      // v1.4.1 film beat: a hit makes the engine wobble (Winter
      // Soldier/ILM — "carrier engines wobbling upon being hit").
      // The wobble is visual only; lift/damage are unchanged.
      pod.wobble = Math.min(1, (pod.wobble || 0) + amount / 30);
      if (pod.hp <= 0 && pod.alive) {
        this._killPodVisual(pod); // v1.6.0 D3: scorched husk, not a vanish
        ctx.vfx.burst(wp.x, wp.y, wp.z, 40, [1, 0.6, 0.2], 10, 6, false, { x: this.vx || 0, y: this.vy || 0, z: this.vz || 0 });
        this.ignite('pod:' + this.pods.indexOf(pod), lx, lz, amount / 20, ctx);
        // v1.5.0 §6: losing a pod steps the list +3° toward the dead side.
        this._addListStep(0.052, 'pod lost', pod.local.x);
        ctx.msg(`${this.name}: lift pod destroyed — lift ${(this.liftFrac * 100) | 0}%`);
      }
    } else {
      const z = this.zones[zoneKey];
      const before = z.hp;
      z.hp = Math.max(0, z.hp - amount);
      if (amount >= 8 && !(opts && opts.noIgnite)) this.ignite(zoneKey, lx, lz, amount / 20, ctx);
      if (zoneKey === 'magazine' && amount >= 15 && (z.hp <= 0 || this.hpFrac <= 0.5)) detonate = true;
      if (zoneKey === 'reactor') {
        if (z.hp <= 0) detonate = true;
        else if (z.hp < 45 && Math.random() < 0.2) detonate = true; // damaged reactor: explosion risk
      }
      if (zoneKey === 'bridge' && z.hp <= 0) { ctx.msg(`${this.name}: bridge destroyed — steering degraded`); this._killIslandLights(); }
      if (zoneKey === 'deck' && z.hp <= 0) { ctx.msg(`${this.name}: flight deck wrecked — cannot launch`); this._addListStep(0.14, 'hatch fails', lx); }
      if (zoneKey === 'engines' && z.hp <= 0) { ctx.msg(`${this.name}: engines destroyed — speed lost`); this._addListStep(0.087, 'engines flood', lx); }
      if (zoneKey === 'magazine' && z.hp <= 0) this._addListStep(0.087, 'magazine floods', lx);
      if (before > 0 && z.hp <= 0) ctx.vfx.burst(wp.x, wp.y, wp.z, 30, [1, 0.5, 0.1], 8, 5, false, { x: this.vx || 0, y: this.vy || 0, z: this.vz || 0 });
    }
    // v1.9.4 item 4b: the hit shows on the ship at once — zone bands
    // are re-checked here (and once a second in update(), for fire
    // drain). Visual only; no damage numbers move.
    this._updateDamageVisuals(ctx);
    if (detonate) { this.detonate(ctx, zoneKey); return; }
    // Structural failure: total zone HP exhausted, or all pods dead.
    if (this.lift <= 0 || this.hpFrac <= 0.12) {
      this.startFall(ctx, this.lift <= 0 ? 'all lift pods lost' : 'structural failure');
    }
  }
  ignite(zoneKey, lx, lz, severity = 1, ctx) {
    if (this.fires.some(f => f.zone === zoneKey)) return;
    // v1.9.13 Workstream E: a fire originates ON solid surface.
    // Hit points arrive raw (a wing hit at lx -84, a spread roll
    // at lx +-20/lz +-100, a collision point off the taper) and
    // the travelling front kept that lx for its whole run — the
    // flame, glow, scorch trail and smoke all floated off the
    // hull once the front reached a narrower station (Nicholas's
    // 16 Dec frame). Clamp the origin here; the front re-clamps
    // every tick as it travels (fire loop).
    lz = Math.max(-158, Math.min(158, lz));
    lx = clampSolidLx(lx, lz, 10);
    if (this.fires.length >= 6) return; // one fire per zone, max 6 concurrent
    // v1.2.0: fire severity rides along for the visuals (flame/smoke
    // size by zone and hit strength). The HP drain stays exactly as
    // before — intensity still starts at 0.5 and grows at the same rate.
    // v1.5.0 §6/D12: a fire TRAVELS — the front advances along the
    // deck at 5-10 m/s from the hit point (direction seeded), leaving
    // scorched deck behind it and throwing new flame points ahead of
    // it as it reaches fuel. The HP drain stays exactly as before;
    // only the visual front moves (frontLz/frontLx); the zone logic
    // still reads the origin lx/lz.
    this.fires.push({ zone: zoneKey, lx, lz, intensity: 0.5, t: 0, sev: Math.max(0.5, Math.min(2, severity)), cookT: 2 + Math.random() * 2,
      frontLx: lx, frontLz: lz, frontDir: Math.random() < 0.5 ? 1 : -1, frontSpeed: 5 + Math.random() * 5, scorchAcc: 0,
      height: (FIRE_HEIGHT[zoneKey.startsWith('pod:') ? 'pod' : zoneKey] || 12) * 0.5, maxHeight: 0, secondary: false });
    // v1.3.1: a new fire flares up visibly at the hit point.
    if (ctx && ctx.vfx) {
      const wp = this.deckPoint(lx, lz);
      ctx.vfx.burst(wp.x, wp.y + 3, wp.z, 12, [1, 0.6, 0.2], 7, 4, false, { x: this.vx || 0, y: this.vy || 0, z: this.vz || 0 });
      const fl = ctx.vfx.spawnSprite(wp.x, wp.y + 4, wp.z, 0.35, 10, 10, 1.2, 0xff8c2e, 0.85);
      fl.vx = this.vx; fl.vy = this.vy + 2; fl.vz = this.vz; // v1.9.13 E: flare rides the ship
    }
  }
  // v1.7.5: zones a fire in `zoneKey` can spread to — the static map
  // for hull zones, position-derived for pods (bow pods neighbour the
  // magazine, stern pods the engines/bridge). Returns zone keys.
  _adjZones(zoneKey) {
    if (zoneKey.startsWith('pod:')) {
      const pod = this.pods[+zoneKey.split(':')[1]];
      if (!pod) return ['deck'];
      if (pod.local.z < 0) return ['magazine', 'deck', 'reactor'];
      return pod.local.x > 0 ? ['engines', 'deck', 'bridge'] : ['engines', 'deck', 'reactor'];
    }
    return FIRE_ADJ[zoneKey] || ['deck'];
  }
  // v1.7.5: estimated seconds until a burning zone's HP reaches zero
  // at the current drain (roster display + probes). Infinity when the
  // zone is not burning or the drain is zero.
  fireEta(zoneKey) {
    const f = this.fires.find(x => x.zone === zoneKey);
    if (!f) return Infinity;
    const hp = zoneKey.startsWith('pod:')
      ? ((this.pods[+zoneKey.split(':')[1]] || { hp: 0 }).hp)
      : (this.zones[zoneKey] ? this.zones[zoneKey].hp : 0);
    const drain = f.intensity * FIRE_DRAIN_RATE;
    return drain > 0 ? hp / drain : Infinity;
  }
  // v1.7.5: deploy the smokescreen (player button / enemy auto-deploy
  // when badly hurt). Visual/state only — it does not block targeting
  // (open item, see the build report). 25 s screen, 60 s cooldown.
  deploySmoke() {
    if (this.state !== 'alive' || this.smoke.coolT > 0 || this.smoke.deployed) return false;
    this.smoke.deployed = true; this.smoke.deployT = 25; this.smoke.coolT = 60;
    return true;
  }
  // v1.8.0 float-then-break-up: a sinking carrier is "still floating"
  // while her origin is above the local sea — deck and island dry,
  // hull awash. Below that she is substantially submerged and a
  // detonation stays a no-op (v1.6.6).
  _isFloating(ctx) {
    const seaH = ctx.sea ? ctx.sea.waveHeight(this.x, this.z, ctx.time) : 0;
    return this.y > seaH;
  }
  detonate(ctx, zoneKey) {
    // v1.9.6: a detonation is tier 3 in the _dmgTier store (max-wins).
    this._dmgTier = this._dmgTier || {};
    this._dmgTier[zoneKey] = 3;
    // v1.7.2: returns true iff the detonation actually changed the
    // ship's fate (started a fall or a breakup). The fire loop relies
    // on this — a no-op detonation must NOT skip the state dispatch
    // (see the reactor-drain branch in update()).
    // v1.4.0: a carrier already coming apart cannot detonate again —
    // breakUp() below is a no-op in that case, but the FX/msg would
    // otherwise fire twice for one kill.
    // v1.5.0: a capsizing carrier cannot detonate either — her death is
    // the flooding roll, and a mid-capsize breakup would break the D8 path.
    // v1.6.6: a carrier already sinking intact cannot detonate either —
    // she is dead and going down whole; a late reactor detonation
    // breaking her apart on the way down only converts a whole
    // sinking into a disintegration. (The D11 post-splashdown
    // cook-offs — visual pops — are untouched.)
    // v1.8.0: EXCEPTION — while she is still floating at the surface
    // (see _isFloating) a reactor/magazine cook-off DOES break her up:
    // she settled intact, floats, and comes apart while floating.
    // Once she is substantially under, the v1.6.6 rule stands.
    if (this.breakState !== 'none' || this.state === 'gone' || this.state === 'rested' || this.state === 'capsizing' || (this.state === 'sinking' && !this._isFloating(ctx))) return false;
    // v1.8.0: a floating detonation is all-or-nothing — check the
    // energy BEFORE the FX, so a low-energy cook-off that cannot break
    // her up stays silent (no fireball, no message, she keeps sinking
    // whole). In the air the FX plays first and the fall is the
    // visible consequence; at the surface there is no fall to show.
    if (this.state === 'sinking' && this._breakEnergy('detonation', { zone: zoneKey }) < DETONATION_FLOATING_GATE) return false;
    // v1.7.5 explosion tiers (AF Fireball1 / Blastzone / AtomicBlast
    // grammar, own VFX): a MAGAZINE detonation is tier 3
    // (magazineSecondary — the huge fireball that ends a ship); any
    // other detonation (reactor, deck) is tier 2 (heavyBlast — big,
    // with a tall smoke column and a fire at the hit zone, but it
    // never breaks a ship by itself). Fate consequences are
    // unchanged — only which tier renders.
    const scale = zoneKey === 'reactor' ? 1.35 : zoneKey === 'magazine' ? 1.2 : 1;
    const sev = Math.max(0.6, Math.min(2, (this.lastHit ? this.lastHit.amount : 30) / 40));
    if (zoneKey === 'magazine') ctx.vfx.magazineSecondary(this.x, this.y, this.z, CARRIER_LEN / 42 * scale * (0.8 + 0.2 * sev), { x: this.vx || 0, y: this.vy || 0, z: this.vz || 0 });
    else ctx.vfx.heavyBlast(this.x, this.y, this.z, CARRIER_LEN / 42 * scale * (0.8 + 0.2 * sev), { x: this.vx || 0, y: this.vy || 0, z: this.vz || 0 });
    ctx.vfx.burst(this.x, this.y, this.z, Math.round(40 * scale), [0.9, 0.9, 0.9], 12, 8, false, { x: this.vx || 0, y: this.vy || 0, z: this.vz || 0 });
    if (ctx.audio) ctx.audio.boom(true);
    if (ctx.noteDetonation) ctx.noteDetonation(this.x, this.y, this.z, 'detonation');
    // v1.4.0 F8: the same event key as the damage() blast above, so
    // the detonation does not stack a second impulse on top of it.
    if (ctx.carriers) {
      const bkey = this._lastBlastKey || `det:${this.id}:${++this._brkSeq}`;
      for (const c of ctx.carriers) if (c !== this) c.blastImpulse(this.x, this.z, 60 * scale, bkey);
    }
    ctx.msg(`${this.name}: ${zoneKey === 'reactor' ? 'REACTOR' : 'MAGAZINE'} DETONATION`);
    // v1.6.6: a low-energy detonation (slow ship, low altitude, small
    // hit — below the battle-speed floor of ~2.8) kills the ship but
    // does not shatter her: she falls whole and the water-impact
    // ladder decides her fate. The blast FX above still plays.
    // v1.8.1: the gate is now DETONATION_MIDAIR_GATE (5.0), split
    // from the floating gate — ordinary battle-damage detonations
    // (E 2.9-4.4 measured) fall whole; only catastrophic energy
    // (high-speed collisions, E 7.7-9.1 measured) shatters in the air.
    // v1.8.1 FIX (found by the v181 repro: V1/F1/F2 float cook-offs
    // stopped breaking up): this branch is for a detonation IN THE
    // AIR only. A SINKING ship has already passed the floating gate
    // (E >= 1.8 — the early return above) and must fall through to
    // breakUp at the surface; routing her through startFall here
    // was a no-op (she is not 'alive') that silently swallowed the
    // v1.8.0 float-then-break-up cook-offs (E ~4.3-4.5 < 5.0).
    if (this.state !== 'sinking' && this._breakEnergy('detonation', { zone: zoneKey }) < DETONATION_MIDAIR_GATE) {
      // v1.7.2: startFall() is a no-op unless the ship is alive — a
      // falling carrier's detonation changes nothing, so report that
      // (the fire loop must not skip the state dispatch for it).
      const wasAlive = this.state === 'alive';
      this.startFall(ctx, `${zoneKey === 'reactor' ? 'reactor' : 'magazine'} detonation — hull intact`);
      return wasAlive;
    }
    // v1.7.7: a high-energy detonation on a carrier already falling
    // with less than ~3 s to the water does NOT start a breakup — the
    // breakup's first release takes up to 2.83 s, so it would be
    // swallowed by the water impact (the ship breaks up UNDER the
    // surface, and the landing state is never rendered). The blast FX
    // above still plays; she falls whole and the water-impact ladder
    // decides her fate. Returns false (fate unchanged — the fire loop
    // marks the fire spent, as in the low-energy case).
    if (this.state === 'falling') {
      const seaHg = ctx.sea ? ctx.sea.waveHeight(this.x, this.z, ctx.time) : 0;
      const ttwD = (this.y - seaHg) / Math.max(1, Math.abs(this.vy));
      if (ttwD < 3) return false;
    }
    this.breakUp(ctx, 'detonation', { zone: zoneKey });
    return this.breakState !== 'none';
  }
  startFall(ctx, reason, opts = {}) {
    if (this.state !== 'alive') return;
    this.state = 'falling';
    this.fallT = 0;
    this._fallTearDone = false; this._fallTearT = 0; // v1.8.1: re-arm per fall — "at most once per fall", not once per round
    // v1.4.2: keep the vertical speed she had — cutting lift does not
    // zero velocity (a ship climbing at +3 m/s keeps rising briefly,
    // then falls; a ship already sinking keeps her sink rate).
    this.liftThrustNow = 0;
    // v1.4.1: a zero-throttle fall is recoverable — the pods are alive
    // and the player can spool them back up (falling branch); a
    // damage/structural fall is not (lift is gone or the ship is torn).
    // _fallSpool is the spooled lift thrust (fraction of weight).
    this._fallZeroThrottle = !!opts.recoverable;
    this._fallSpool = 0;
    // Solidity (v1.4.0): a falling carrier is NOT frozen in place any
    // more — she keeps the horizontal velocity she had when lift failed
    // (forward speed at the kill), decaying slowly, so a falling hull
    // is a moving obstacle and can meet another carrier mid-fall
    // instead of only ever colliding as a stationary object. The old
    // frozen fall is gone; water-impact position follows the drift.
    this.fallVx = this.vx || 0;
    this.fallVz = this.vz || 0;
    this.fallStartAlt = this.y; this.lastImpact = null;
    // v1.5.0: do NOT clear lastBreakup here — the D9 crippled core
    // calls startFall after its breakup, and wiping the record lost
    // the whole breakup (mode, cuts, releases, coreSeg) the moment
    // the remainder started falling. lastImpact resets for the new
    // fall; the breakup record is history and stays.
    const deadX = this.pods.filter(p => !p.alive).reduce((a, p) => a + p.local.x, 0);
    // v1.4.0 mass (audit §1): falling-hull attitude rates are capped —
    // roll ≤0.05, pitch ≤0.03, yaw ≤0.02 rad/s — and decay τ≈10 s in
    // freefall (no torque in freefall). A 120,000 t hull does not
    // cartwheel on the way down.
    // v1.4.1: the rates draw from the carrier's per-round seed and
    // scale with the damage asymmetry, so no two falls tumble alike.
    // v1.4.1 film beat (Winter Soldier/ILM — "they drop nose down"):
    // the fall pitches toward the damaged end — a bow hit drops the
    // bow, a stern hit drops the stern — on top of a small random
    // component. Still capped at the mass-limited ±0.03 rad/s.
    const frng = this._brkRng;
    const lh = this.lastHit;
    const noseBias = lh ? -0.02 * Math.max(-1, Math.min(1, -lh.lz / 100)) : 0; // bow hit (lz<0) -> nose-down
    this.fallRollRate = Math.max(-0.05, Math.min(0.05, (deadX >= 0 ? 1 : -1) * (0.03 + 0.02 * (1 - this.lift)) + (frng() - 0.5) * 0.02));
    this.fallPitchRate = Math.max(-0.03, Math.min(0.03, noseBias + (frng() - 0.5) * 0.02));
    this.fallYawRate = Math.max(-0.02, Math.min(0.02, (frng() - 0.5) * 0.03));
    // v1.4.1: a zero-throttle fall has no damage asymmetry driving it —
    // no dead pods, no blast — so the damage-derived tumble rates are
    // scaled down to a gentle drift; the ship falls flat, as a healthy
    // ship cut of all lift should. Damage falls keep the full rates.
    if (this._fallZeroThrottle) { this.fallRollRate *= 0.25; this.fallPitchRate *= 0.25; this.fallYawRate *= 0.25; }
    ctx.msg(`${this.name} is FALLING — ${reason}`);
    if (this.wing) this.wing.handleCarrierFalling(ctx);
  }

  // v1.6.2: the water-impact ladder, extracted verbatim from the
  // falling branch so a gravity descent in the ALIVE branch
  // (throttle below hover — the ship falls to the sea instead
  // of stopping at the 150 m floor) takes the same impact
  // decision: level + slow + healthy stays intact and sinks;
  // hard or nose-first shatters. Called when y reaches the sea;
  // no-op above it. The formulas, thresholds and outcomes are
  // unchanged.
  _waterImpact(ctx) {
    const seaH = ctx.sea.waveHeight(this.x, this.z, ctx.time);
    // v1.7.7: contact fires when the TRUE lowest point (hull bottom /
    // ventral turret, at the live attitude) reaches the LOCAL wave
    // height — not the carrier origin, which sits ~34 m above the keel
    // and fired the impact ~44 m late, with the hull already 44 m
    // under (Nicholas's symptom (a) — the landing state was decided
    // long after the hull was submerged). The +2 m is the splash's
    // one-frame head start at impact speed, not a state lead. The wave
    // is sampled at the origin (the lowest point's own (x, z) is not
    // returned by _visualLowOff) — a ~1 m residual in heavy seas.
    const lowOff = this._visualLowOff();
    const lowestY = this.y + (lowOff !== null && lowOff !== undefined ? lowOff : this.boxMinOff());
    if (this.breakState === 'none' && lowestY <= seaH + 2) {
      // v1.3.1 water-impact evaluation: the breakup decision is made
      // HERE, not only at the kill — a carrier can fall whole and
      // then fragment (or not) on how she hits the water. Level +
      // slower stays largely intact and sinks; hard or nose-first
      // shatters into many pieces, which inherit the impact
      // velocity and attitude.
      const impactSpeed = Math.abs(this.vy);
      const rollW = Math.atan2(Math.sin(this.roll), Math.cos(this.roll));
      // frag: impact speed relative to a 65 m/s reference, attitude
      // (nose-down and rolled entries hit far harder than level ones),
      // and remaining structural health. Level + slower + healthy
      // stays intact; hard or nose-first shatters.
      const attF = 1 + 2 * Math.abs(this.pitch) + 1.2 * Math.abs(rollW);
      // v1.4.1: the impact also follows the ship's state on arrival —
      // a burning ship is structurally weaker (fires), and residual
      // lift thrust cushions the blow (lift). Both are neutral for a
      // cold zero-throttle fall (no fires, no thrust) and bite only
      // when the condition is present: 4 fires raise frag ~48%, full
      // thrust cuts it 35%.
      const liftThrustAtImpact = this.throttle * this.liftFrac * PHYSICS.T_LIFT_MAX_RATIO * this.liftRatio; // v1.9.0: derated by the battleship's extra mass
      const fireF = 1 + 0.12 * Math.min(4, this.fires.length);
      const liftF = 1 - 0.35 * Math.min(1, liftThrustAtImpact);
      const frag = (impactSpeed / 65) * attF * (1.3 - 0.6 * this.hpFrac) * fireF * liftF;
      // v1.6.6 rebalance: the intact/partial boundary moves 1.0 ->
      // 1.3 and the partial/shatter boundary 1.8 -> 2.2. The measured
      // frag distribution is bimodal with a clean gap (10 kills at
      // <= 1.03, 7 at >= 2.15, nothing between), so the new
      // thresholds sit in the gap: slow falls (residual lift) now
      // sink intact instead of shedding a piece, and the marginal
      // shatter (frag 2.15) becomes a partial break. Fast falls
      // (frag >= 2.36, ~80 m/s) still shatter, as physics demands.
      // v1.9.12 (Nicholas, 16 Dec: "reduce fragmentation rates
      // while keep the rooted in real world physics conditions"):
      // the hull girder is stronger than the v1.6.6 ladder credited
      // — boundaries 1.3 -> 2.05 and 2.2 -> 3.35. A level fall from
      // cruise altitude (frag ~1.6 cold / ~2.8 burning with pods
      // gone) now lands intact or partial (one break) instead of
      // shattering; only a genuinely violent entry (fall from high
      // altitude, nose-down/side slam, frag >= 3.35) still
      // shatters. Same frag physics, stronger structure. Measured
      // before/after on the 48-kill protocol (v1912 report): the
      // first, gentler step (1.7/2.7) barely moved the distribution
      // because cruise-altitude falls measure frag 2.7-3.0.
      // v1.9.13: boundaries 2.05 -> 2.65 and 3.35 -> 3.7 (stronger
      // girder again, same frag physics). Measured protocol frags:
      // intact arrivals 1.1-2.0, ordinary battle-damage falls
      // 2.45-3.52. At 2.65 a colder/slower arrival (frag <= 2.65 —
      // the gentler water entries) stays intact and sinks whole,
      // a burning cruise-altitude fall (frag ~2.8) still breaks in
      // two at the water, and shattering needs a genuinely violent
      // entry (high fall, steep/side slam, frag >= 3.7).
      const outcome = frag < 2.65 ? 'intact' : frag < 3.7 ? 'partial' : 'shatter';
      // v1.5.0 D10 slamming shatter: entry angle decides the damage.
      // Nose-down (|pitch| > 0.25): bow-flare slamming — the bow
      // crumples and the slam load runs aft as a whipping wave.
      // Flat: whole-bottom slam — largest total force, strongest
      // whipping, most likely midship fracture. On her side
      // (|roll| > 0.2): the side shell takes the slam, the deck edge
      // digs in and the ship trips and rolls. Slam pressure peaks
      // ~625 kPa bow-flare; whipping adds 30-40% bending moment.
      const slamBranch = Math.abs(rollW) > 0.2 ? 'side' : Math.abs(this.pitch) > 0.25 ? 'nose-down' : 'flat';
      this.lastImpact = { speed: +impactSpeed.toFixed(1), pitch: +this.pitch.toFixed(2), roll: +rollW.toFixed(2), hpFrac: +this.hpFrac.toFixed(2), fires: this.fires.length, liftThrust: +liftThrustAtImpact.toFixed(2), fireF: +fireF.toFixed(2), liftF: +liftF.toFixed(2), frag: +frag.toFixed(2), outcome, slamBranch };
      ctx.vfx.splash(this.x, seaH, this.z, impactSpeed);
      // White slam ring racing outward + spray sheet up the hull side.
      ctx.vfx.slamSheet(this.x, seaH, this.z, this.heading, CARRIER_LEN, slamBranch === 'side' ? Math.sign(rollW) : 0);
      // v1.9.1: STEAM — a burning ship hitting the water throws a
      // white steam cloud off the hull (visual only; the fires
      // themselves are quenched by the waterline rule in the fire
      // loop once the hull is under).
      if (this.fires.length) ctx.vfx.steamBurst(this.x, seaH, this.z);
      ctx.msg(`${this.name} hit the sea at ${impactSpeed.toFixed(0)} m/s — ${outcome === 'intact' ? 'staying intact' : outcome === 'partial' ? 'breaking apart' : 'shattering'} (${slamBranch} entry)`);
      if (outcome !== 'intact') {
        const fwd = { x: Math.sin(this.heading), z: -Math.cos(this.heading) };
        const ivx = fwd.x * (this.forwardSpeed || 0) * 0.3, ivz = fwd.z * (this.forwardSpeed || 0) * 0.3;
        if (outcome === 'shatter') {
          // v1.9.12: a shatter breaks in two pieces unless the entry
          // is extreme (frag >= 4.2 — high fall / steep slam), which
          // still cuts three sections. The whipping wave fractures
          // the girder once; a second fracture needs far more energy.
          // v1.9.13: the extreme line rises 4.2 -> 4.8, and the
          // secondary fracture (bow crumple / midship whipping cut)
          // is gated on the same line — before, a 1-cut shatter
          // still gained the secondary cut and landed at three
          // sections just past the shatter boundary. Below 4.8 the
          // slam fractures the girder once: two pieces. At/above it
          // (high fall, steep slam) three sections — the cap.
          const shatterCuts = frag >= 4.8 ? 2 : 1;
          const secondary = frag >= 4.8;
          if (slamBranch === 'nose-down') this.breakUp(ctx, 'water impact', { energy: 2.2 + frag * 0.5, violent: frag >= 4.8, impactVx: ivx, impactVz: ivz, cuts: shatterCuts, bowCrumple: secondary });
          else if (slamBranch === 'flat') this.breakUp(ctx, 'water impact', { energy: 2.2 + frag * 0.5, violent: frag >= 4.8, impactVx: ivx, impactVz: ivz, cuts: shatterCuts, midshipCut: secondary });
          else this.breakUp(ctx, 'water impact', { energy: 2.2 + frag * 0.5, violent: frag >= 4.8, impactVx: ivx, impactVz: ivz, cuts: shatterCuts, mode: 'diagonal' });
        }
        else this.breakUp(ctx, 'water impact', { cuts: 1, energy: 1.4, impactVx: ivx, impactVz: ivz });
        return;
      }
      // v1.6.6: a badly damaged hull arriving rolled over does not
      // sink upright — she capsizes (D8 flooding roll) instead. The
      // D8 path was unreachable in normal play (0 of 37 v1.6.5 kills
      // capsized: it needs state 'alive', and a falling ship is never
      // alive). The water arrival is the physical moment for it —
      // the ship is already at the sea, so the staged list runs from
      // the surface. A capsize is still a WHOLE outcome: she sinks
      // intact, on her side.
      if (Math.abs(rollW) > 0.25 && this.hpFrac <= 0.35) {
        this.startCapsize(ctx, { fromWater: true });
        return;
      }
      this.state = 'sinking';
      this.sinkT = 0;
      // v1.9.7 (two-phase sink): the sink is no longer a clock. The
      // 24–38 s random base is gone — the descent is now a flooding
      // phase followed by a drag-limited plunge (see the 'sinking'
      // branch in update()). floodFrac is still computed below: it
      // sets the flooding-phase rate, and the roster reads it.
      this.impactY = seaH;
      // v1.7.7 (item 4): the sink curve starts at the CONTACT altitude
      // (this.y when the true lowest point touched the water — ~46 m
      // above the sea for a level hull), NOT at impactY. _sinkPrevY is
      // the anchor the sinking branch uses; it was recorded here but
      // never read, so the first sinking frame teleported the ship
      // 40+ m down to the waterline (one-frame vy spike ~−835 m/s).
      this._sinkPrevY = this.y;
      // v1.8.2 (draft / waterline): the draft equilibrium — the origin
      // altitude at which the keel sits CARRIER_DRAFT_M under the local
      // sea (broad hull at the waterline). The sinking branch eases
      // from the contact altitude to this waterline over the first
      // DRAFT_SETTLE_S of the sink (a gentle arrival settles to her
      // draft as she floods), so the float window shows a ship IN the
      // water, not perched on her keel. v1.9.0: computed from the
      // LEVEL lowest offset (CARRIER_LEVEL_LOW_OFF), not the live
      // offset at contact — a pitched/rolled arrival's live lowest
      // point is a keel tip up to ~10 m below the level keel, and
      // settling to a waterline computed from it left the hull ~6 m
      // high (v190 draft probes: settled plateau ~10.5 m by the lowest
      // point, broad hull bottom ~6 m above the sea). The draft is a
      // property of the ship, so the level reference puts the broad
      // hull at the waterline whatever the arrival attitude.
      this._draftY = seaH - this.draftM - CARRIER_LEVEL_LOW_OFF; // v1.9.0: per-ship draft (14.0 m battleship, 12 m helicarrier), level keel reference
      // v1.9.7: floodFrac is the share of the ship's compartments
      // already destroyed (zones + pods, by HP). It no longer scales
      // a duration — it sets the flooding-phase descent rate below.
      {
        let hpSum = 0, maxSum = 0;
        for (const k of Object.keys(this.zones)) { hpSum += this.zones[k].hp; maxSum += this.zones[k].max; }
        this.pods.forEach(p => { hpSum += Math.max(0, p.hp); maxSum += ZONE_HP.pod; });
        this.floodFrac = maxSum > 0 ? Math.max(0, Math.min(1, 1 - hpSum / maxSum)) : 0;
      }
      // v1.9.7 (two-phase sink, audit §6; stronger damage effect per
      // Nicholas, 12 Dec): flooding-phase descent rate (m/s) —
      // constant while the deck is above water, set by how holed she
      // is: v_flood = 0.2 + 2.3·floodFrac, so a lightly-holed ship
      // (flood 0.38) settles at 1.07 m/s and a shattered one (0.96)
      // at 2.41 m/s — damage matters ~2.25x between low and high
      // flood. Terminal plunge velocity
      // (drag-limited; Titanic's bow averaged 11–13 m/s): 10 m/s
      // helicarrier, 11 m/s battleship. The depth behaviour falls out
      // naturally now — the plunge covers a longer drop at the same
      // terminal velocity, so duration still grows with depth.
      this._sinkFloodV = 0.2 + 2.3 * this.floodFrac;
      this._sinkVTerm = this.shipType === 'helibattleship' ? 11 : 10;
      this._sinkVy = 0;            // current descent speed (m/s, positive down)
      this._sinkPhase = 0;         // 0 = flooding (deck above water), 1 = plunge
      // The deck edge (DECK_PROFILE: deck surface at origin -4.65 m
      // bow / +0.86 m stern) is fully under when the origin reaches
      // ~1 m below the local sea — that is where the flooding phase
      // ends and the plunge begins. (The audit's rough -10 m estimate
      // would make shallow sinks ~35% longer than v1.9.6 and breaks
      // the shallow criterion; the code's own deck profile is the
      // authority, and -1 m keeps shallow totals within ~5% of now
      // while the deep total lands on the audit's ~70 s at 460 m.)
      this._sinkPlungeY = this.impactY - 1;
      this._sinkBaseY = this.y;    // integrated depth (settle + wave ride on top)
      this._sinkSettleT = 0;       // draft-settle clock (freezes while climbing out)
      this._sinkActiveT = 0;       // sinking-active clock (safety rest, below)
      this.sinkRate = 0;
      // v1.8.1: the event feed is gone — the sinking stays visible in
      // the fleet roster (SINKING line with flood % and sink rate).
      // v1.4.0 mass (audit F10): the final list comes from the
      // damage state (impact roll + damage list), not a constant.
      this.sinkRollTarget = Math.max(-0.6, Math.min(0.6, this.roll + this.list));
      if (this.wing) this.wing.handleCarrierSinking(ctx);
    }
  }

  // Split into a VARIABLE number of tumbling pieces (Hurricane splitShip
  // clipping-plane trick, generalised). The breakup is driven by the
  // killing blow — no fixed piece count, no single canned split:
  //   v1.3.2: each piece is a genuine section — the cut planes live in
  //   the piece's local space and are re-aimed every frame, and each
  //   interior cut face gets a solid section cap. The v1.3.0 port baked
  //   world-space planes once, so tumbling clones showed each other's
  //   decks/islands/pods (the "duplicates" glitch).
  //   energy  = severity x speed x altitude x attitude (x1.3 detonation)
  //   cuts    = 1–2 (v1.9.13 hard cap: 3 big pieces worst case; see below)
  //   cut positions: first through the hit, the rest spread around it
  //     with jitter, min 40 m apart — so piece sizes vary too
  //   tumble: faster near the blast, wilder at speed/altitude
  //   separation: pieces fly away from the hit along the hull
  // (Damage amounts/gates are unchanged.)
  // v1.4.0 progressive breakup (research §3): breakUp() is split into
  // beginBreakup() (phases 1–3 on the intact group) and separatePiece()
  // (phase 4, one segment at a time, staggered). The ship is NOT pieces
  // during phases 1–3 — it is one group, deforming; pieces are born only
  // at phase 4. Timelines (game seconds from the kill):
  //   detonation ≈1.4 s: crack 0.15–0.75 s, hinge 0.5–1.1 s (6–8°),
  //     releases from 0.9 s, 0.15 s apart.
  //   structural ≈2.6 s: crack 0–1.2 s, hinge 0.8–2.0 s (3–5°),
  //     releases from 1.6 s, 0.35 s apart.
  //   water shatter ≈1.0 s: crack 0.3–0.5 s, releases from 0.6 s,
  //     0.1 s apart.
  // Crack propagation is a deliberate ~5–10× time compression of real
  // ductile tearing (20–40 m/s — a 333 m hull would take ~11 s; the
  // game shows ~0.7 s so the propagation is visible, not instantaneous).
  // Phase 2 bends by gap + attitude, not true mesh deformation: the
  // crack ribbon visibly opens and the whole group hinges a few degrees
  // (breakHinge, added to roll in update()) until separation — true
  // geometric bending waits for phase 4. The old single-frame breakUp
  // (all pieces in one frame) is gone.
  // v1.6.6: breakup energy, factored out of breakUp() so detonate()
  // can make the same decision with the same number: severity x
  // speed x altitude x attitude (x1.3 detonation, x kill-kind
  // energyMul). Identical inputs give an identical value — the gate
  // in detonate() and the cut/pulverisation thresholds in breakUp()
  // can never disagree about a kill's energy.
  _breakEnergy(reason, opts = {}) {
    const hit = this.lastHit || {
      zone: 'reactor', amount: 30, lx: 0, lz: 0,
      speed: this.forwardSpeed, alt: this.y, pitch: this.pitch, roll: this.roll,
      heading: this.heading, lift: this.liftFrac,
    };
    const severity = Math.max(0.6, Math.min(2, hit.amount / 40));
    const speedF = 1 + Math.min(1.5, Math.abs(hit.speed) / 16); // faster ship = wilder tumble
    const altF = 1 + Math.min(0.5, hit.alt / 800);
    const attF = 1 + Math.min(0.5, (Math.abs(hit.pitch) + Math.abs(hit.roll)) / 0.4);
    let energy = severity * speedF * altF * attF;
    if (reason === 'detonation') energy *= 1.3;
    if (opts.energy) energy = opts.energy;
    const killKind = reason === 'detonation' ? (opts.zone === 'reactor' ? 'reactor' : 'magazine')
      : reason === 'water impact' ? 'water'
      : reason === 'fire' ? 'fire' : 'structural';
    const energyMul = { reactor: 1.15, magazine: 1.1, structural: 1.0, fire: 0.8, water: 1.0 }[killKind];
    return energy * energyMul;
  }
  breakUp(ctx, reason, opts = {}) {
    if (this.state === 'gone' || this.state === 'rested' || this.breakState !== 'none' || this.state === 'capsizing') return;
    // v1.9.4 item 4a — backstop: the budget is already spent. This
    // carrier has produced MAX_BIG_PIECES big pieces (only reachable
    // after a crippled first breakup that spent its core reserve —
    // the reserve below and the _tryTearOff guard keep it
    // unreachable in practice: pre-breakup tear-offs stop at
    // MAX_BIG_PIECES - 1, reserving one slot for the hull itself).
    // She goes down whole instead of adding another piece; callers
    // already tolerate a no-op breakUp (see the guard above).
    const _isBigPiece0 = (p) => !p.assembly || p.assembly === 'island' || p.assembly === 'pod' || p.assembly === 'turret';
    const alreadyBig0 = this.pieces.filter(_isBigPiece0).length;
    if (alreadyBig0 >= MAX_BIG_PIECES) return;
    const fallVy = this.state === 'falling' ? this.vy : -5; // capture before state flips
    const hit = this.lastHit || {
      zone: 'reactor', amount: 30, lx: 0, lz: 0,
      speed: this.forwardSpeed, alt: this.y, pitch: this.pitch, roll: this.roll,
      heading: this.heading, lift: this.liftFrac,
    };
    let energy = this._breakEnergy(reason, opts);
    // v1.6.6: severity/speedF stay as locals — the Phase 0 FX below
    // and the break plan use them directly (they are inputs to the
    // energy, not the energy itself).
    const severity = Math.max(0.6, Math.min(2, hit.amount / 40));
    const speedF = 1 + Math.min(1.5, Math.abs(hit.speed) / 16);
    // v1.4.1 breakup variety: the kill kind picks a profile — a
    // reactor detonation tears fast and cooks off repeatedly, a
    // magazine detonation is nearly as violent, a structural fall
    // comes apart slowly and unevenly, a fire kill smoulders and
    // peels late, a water shatter is sudden. Every number in the
    // profile is drawn from this carrier's per-round seed, so the
    // same kill on the same carrier in another round plays
    // differently. (Damage amounts/gates are unchanged — only the
    // destruction sequence varies.)
    const rng = this._brkRng;
    const killKind = reason === 'detonation' ? (opts.zone === 'reactor' ? 'reactor' : 'magazine')
      : reason === 'water impact' ? 'water'
      : reason === 'fire' ? 'fire' : 'structural';
    const PROFILE = {
      // stagger [s], crack [s], hinge [deg], releaseStart [s], cookoffs [n], release order
      reactor: { stagger: [0.10, 0.20], crack: [0.4, 0.7], hinge: [6, 10], releaseStart: [0.8, 1.1], cookoffs: [2, 4], order: 'nearest' },
      magazine: { stagger: [0.10, 0.20], crack: [0.4, 0.7], hinge: [6, 9], releaseStart: [0.8, 1.1], cookoffs: [2, 3], order: 'nearest' },
      structural: { stagger: [0.25, 0.55], crack: [0.9, 1.5], hinge: [2, 5], releaseStart: [1.4, 2.0], cookoffs: [0, 1], order: 'random' },
      fire: { stagger: [0.4, 0.8], crack: [1.2, 2.0], hinge: [2, 4], releaseStart: [1.8, 2.6], cookoffs: [1, 3], order: 'random' },
      water: { stagger: [0.08, 0.18], crack: [0.3, 0.5], hinge: [3, 6], releaseStart: [0.5, 0.8], cookoffs: [0, 1], order: 'nearest' },
    }[killKind];
    const lerp = (a, b) => a + rng() * (b - a);
    // (v1.6.6: energyMul is applied inside _breakEnergy, not here.)
    // v1.5.0 destruction modes (research §8/§9, Tier 1 -> Tier 2): the
    // kill kind + seeded RNG pick ONE mode per kill; opts.mode forces
    // one (probes). Damage amounts/gates do not move — only the
    // destruction sequence varies.
    //   transverse   — v1.4.1 slices (default)
    //   diagonal     — D1: one rotated cut, wedge pieces sliding past
    //   asymmetric   — D6: clean end + shredded end (allocation change)
    //   longitudinal — D2: deck unzips, side-by-side half hulls
    //   crippled     — D9: keeps flying, sheds pieces in order, core falls
    //   pulverised   — D7: centre segment bursts into a debris cloud
    //   capsize      — D8: no breakup; progressive flooding roll
    let mode = opts.mode || null;
    if (!mode) {
      const r = rng();
      if (killKind === 'reactor' || killKind === 'magazine') {
        mode = r < 0.25 ? 'diagonal' : r < 0.55 ? 'asymmetric' : 'transverse';
      } else if (killKind === 'water') {
        mode = r < 0.4 ? 'diagonal' : 'transverse';
      } else { // structural / fire
        // v1.6.6 rebalance: crippled (D9 — sheds pieces, core falls
        // and sinks) up 17% -> 25%, so more kills end as a crippled
        // flight then an intact sinking; asymmetric down 18% -> 12%,
        // transverse down 20% -> 18%. Capsize/longitudinal/diagonal
        // unchanged. (This table is only reached from a collision or
        // a mid-fall stress breakup, so its leverage is limited.)
        // v1.9.12: capsize (whole-ship flooding roll) 15% -> 25% on a
        // wreck-level hull, longitudinal 15% -> 8%, crippled 25% ->
        // 20% — structural/fire deaths end whole or in fewer pieces
        // more often; the violent kinds above are untouched.
        // v1.9.13: capsize 25% -> 32% (still wreck-level hulls only
        // — flooding takes a torn hull, not a sound one), crippled
        // 20% -> 18%, longitudinal 8% -> 4% and energy-gated below.
        if (r < 0.32 && this.hpFrac <= 0.35) mode = 'capsize';
        else if (r < 0.50) mode = 'crippled';
        else if (r < 0.54) mode = 'longitudinal';
        else if (r < 0.68) mode = 'diagonal';
        else if (r < 0.80) mode = 'asymmetric';
        else mode = 'transverse';
      }
    }
    // v1.5.0 D8 capsize diversion: a structural/fire kill on a badly
    // flooded hull (hpFrac <= 0.35) may die WITHOUT breaking up — she
    // lists in steps, rolls to 90° and sinks intact (Concordia/Estonia).
    // Forced mode bypasses the hpFrac gate (probes); an ineligible
    // forced capsize falls through to a transverse breakup instead.
    if (mode === 'capsize') {
      // v1.9.14.1 (Nicholas: floating fragments): capsize is a
      // flooding roll AT THE SURFACE. 'alive' is the flying state,
      // so the old gate let a structural kill at 550 m capsize in
      // mid-air and descend at 0.5 m/s for ~65 s — a huge tilted
      // hull hanging in the sky. Above the surface she breaks up /
      // falls instead; capsize only from water contact.
      if (this.state === 'alive' && this.y < 80 && (opts.mode === 'capsize' || this.hpFrac <= 0.35)) {
        this.startCapsize(ctx);
        return;
      }
      mode = 'transverse';
    }
    // v1.9.4 item 4a — HULL-SECTION BUDGET (the hard cap, first half;
    // v1.9.13: cap 4 -> MAX_BIG_PIECES = 3).
    // This breakup may add at most MAX_BIG_PIECES - alreadyBig0 new
    // hull sections.
    // A crippled breakup reserves one slot for its core: the core is
    // a future piece if it breaks again at the water, so the first
    // breakup must not spend the core's slot — without the reserve,
    // the BB kinetic kill in the v194 protocol reached 6 big pieces
    // (first breakup 4 big, core re-breakup +2). Longitudinal needs
    // 3 sections and crippled needs 2 (1 shed + core); below that
    // they fall back to transverse, which can always run on 1 section
    // (the whole surviving range as one piece).
    let segBudget = Math.max(1, MAX_BIG_PIECES - alreadyBig0 - (mode === 'crippled' ? 1 : 0));
    // v1.9.14.1 (Nicholas: maximum 3 pieces, only worst case): a
    // ship that already shed a piece reaches 3 only through a
    // violent event (detonation E>=5.8, collision/piece impact,
    // water shatter frag>=4.8). Ordinary second breakup / partial
    // water arrival adds ONE piece (total 2), no tear-off either.
    const _violent = energy >= DETONATION_MIDAIR_GATE || opts.violent ||
      /^(collision|piece impact)/.test(reason || '');
    const _cumGate = alreadyBig0 >= 1 && !_violent;
    if (_cumGate) segBudget = 1;
    // v1.9.13: longitudinal is a 3-piece outcome (port half +
    // starboard in two) — reserved for violent energy, like every
    // other 3-piece path. A structural/fire death below the mid-air
    // detonation gate unzips no deck; she breaks transversely.
    if (mode === 'longitudinal' && energy < DETONATION_MIDAIR_GATE) mode = 'transverse';
    if (mode === 'longitudinal' && segBudget < 3) mode = 'transverse';
    if (mode === 'crippled' && segBudget < 2) mode = 'transverse';
    // v1.5.0 D1: the diagonal cut angle, 20-40° off transverse, either
    // way. One angle for the whole breakup, so the wedges match.
    const diagAngle = mode === 'diagonal' ? (0.35 + rng() * 0.35) * (rng() < 0.5 ? 1 : -1) : 0;
    const asymmetric = mode === 'asymmetric';
    // v1.9.4 item 4a — HARD FRAGMENTATION CAP (Nicholas, 2026-12-11;
    // v1.9.13, 2026-12-16: cap tightened 4 -> 3):
    // worst case is 3 BIG pieces, full stop — hull sections +
    // detached assemblies (island/pod/turret) together. Most kills
    // are whole (capsize/sinking paths) or 2–3 pieces. This supersedes
    // the v1.7.6 energy-driven ladder (which cut 4–5 sections and
    // pulverised on top, 7–9 pieces for head-on collision detonations
    // at E 7.7–9.1) and the 2026-12-03 no-hard-cap position. The cut
    // ladder below is therefore 1–2 cuts only; violence above that
    // shows as PULVERISATION of the hit segment (a debris cloud +
    // small remnants, not more big pieces) and as the tear-off
    // budget below. Kill-type → breakup mapping (explicit, for
    // Nicholas to correct):
    //   railgun/kinetic hit (structural, hp→0, no detonation) — falls;
    //     whole if she survives the water, else water-impact breakup.
    //   rocket blast — same as kinetic: structural/fire path, 2 max.
    //   magazine detonation — 3 sections (2 cuts); E≥6 pulverises the
    //     hit segment → 2 big sections + debris cloud.
    //   reactor detonation — same as magazine (3 sections; E≥6
    //     pulverises the hit segment).
    //   collision — high-energy detonation E 7.7–9.1 → 3 sections with
    //     the hit segment pulverised (2 big + debris); the old 7–9
    //     piece outcome is gone. Low-energy collision → whole/capsize.
    //   water impact — shatter 3 sections max (2 cuts), partial 2,
    //     intact whole.
    //   fire cook-off (fire kill / mid-fall stress) — slow peel, 2
    //     sections, or crippled shed (segments + core), or capsize
    //     at hpFrac ≤ 0.35.
    //   sinking — NO breakup at all; she sinks whole (sinking branch).
    // BIG piece = a hull section or a detached assembly (island/pod/
    // turret). Pulverised deck-slab remnants and peel strips are small
    // debris, not big pieces (capped separately in _pulveriseSegment).
    let nCuts = 1;
    // v1.9.12: second cut needs energy > 3.2 (was 1.8) — ordinary
    // breakups break in TWO pieces; three sections are reserved for
    // genuinely violent energy (detonation-class and above).
    // v1.9.13: the second-cut line rises to the mid-air detonation
    // gate (5.8). A floating cook-off (E ~4.0-4.5) or any lesser
    // breakup fractures the girder once — two pieces. Three
    // sections need the same violence that shatters a hull in the
    // air: collision/fire detonation class (E >= 5.8), where
    // pulverisation usually destroys the hit segment anyway, so the
    // realised count is typically two big pieces plus debris.
    if (energy >= DETONATION_MIDAIR_GATE) nCuts = 2;
    if (opts.cuts) nCuts = opts.cuts;
    // v1.9.4: sections are capped by the hull budget too — a second
    // (core) breakup after a crippled first breakup may only cut what
    // the budget has left. 0 cuts = the whole surviving range as one
    // piece (the budget's last slot).
    nCuts = Math.max(0, Math.min(2, nCuts, segBudget - 1));
    // v1.7.6: an assembly already shed in this fall/descent counts as
    // one of the breakup's pieces, so the remaining hull breaks into
    // one fewer section (min 1 cut — a breakup still breaks apart).
    // Without this, the routine path was 3 shatter sections + 1 pod
    // already torn off in the descent = 4 pieces for ordinary battle
    // damage (baseline: 8 of 37 kills). The shed assembly is still a
    // real, separate fracture event (R11/D9 gates untouched); the
    // breakup just does not cut a fresh section for it as well. Read
    // here, inside breakUp(), before the update loop can re-arm
    // _descentTearDone once breakState is set.
    if (this._fallTearDone || this._descentTearDone) nCuts = Math.max(1, nCuts - 1);
    const hitAlong = Math.max(-1, Math.min(1, -hit.lz / (CARRIER_LEN / 2))); // +1 = bow
    // First cut: through the hit for a detonation; for a slow kill
    // (structural/fire) half the time the tear starts at the WEAKEST
    // zone instead — the hull fails where it is already broken, not
    // where the last hit landed. (d units: -z * 0.33.)
    let cutOff = hitAlong * 55; // first cut through the hit
    if (killKind === 'structural' || killKind === 'fire') {
      if (rng() < 0.5) {
        const zoneLz = { magazine: 100, engines: -110, reactor: 0, bridge: 72, deck: -20 };
        let weak = 'deck', weakFrac = 2;
        for (const k of Object.keys(this.zones)) {
          const f = this.zones[k].hp / this.zones[k].max;
          if (f < weakFrac) { weakFrac = f; weak = k; }
        }
        cutOff = Math.max(-150, Math.min(150, -zoneLz[weak] * 0.33));
      }
    }
    const cuts = nCuts > 0 ? [cutOff] : []; // v1.9.4: 0 cuts = one whole piece (budget's last slot)
    // Extra cuts: the spread pattern itself varies per kill —
    // clustered near the hit, spread along the hull, or one near each
    // end — alternating sides, jittered, so every cut lands ≥35 m
    // from the others and the piece sizes genuinely vary.
    const spreadPick = rng();
    const spread = spreadPick < 0.4 ? 'cluster' : spreadPick < 0.75 ? 'spread' : 'ends';
    const radii = spread === 'cluster' ? [35, 70, 110] : spread === 'ends' ? [120, 145] : [58, 104, 145];
    let sideSign = rng() < 0.5 ? 1 : -1;
    for (let i = 1; i < nCuts; i++) {
      const radius = radii[Math.floor((i - 1) / 2)] || 145;
      const cand = cutOff + sideSign * (radius + (rng() - 0.5) * (8 + rng() * 8));
      sideSign = -sideSign;
      if (cand < -150 || cand > 150) continue;
      if (cuts.some(c => Math.abs(c - cand) < 35)) continue;
      cuts.push(cand);
    }
    cuts.sort((a, b) => a - b);
    // v1.5.0 D6 asymmetric breakup (Fitzgerald/Titanic): one end stays
    // nearly intact, the other shreds, the middle disintegrates. This
    // is an ALLOCATION change, not a mechanism change: cuts cluster on
    // the hit side, leaving the far end as one long clean piece. If the
    // generic spread left too few cuts on the hit side, add clustered
    // cuts 35/70 m toward the hit end.
    if (asymmetric) {
      const hitSide = cutOff >= 0 ? 1 : -1;
      let kept = cuts.filter(c => c === cutOff || (c - cutOff) * hitSide > 0);
      // v1.6.6: the clustered additions are capped at the
      // energy-justified cut count — an asymmetric breakup must not
      // add cuts the kill's energy does not justify.
      // v1.9.4: and at the hard cap — 2 cuts max, like everything else.
      const asymMax = Math.min(2, nCuts);
      if (kept.length < asymMax) {
        for (const rOff of [35, 70, 105]) {
          const cand = cutOff + hitSide * rOff + (rng() - 0.5) * 8;
          if (cand >= -150 && cand <= 150 && !kept.some(c => Math.abs(c - cand) < 30)) kept.push(cand);
          if (kept.length >= asymMax) break;
        }
      }
      cuts.length = 0;
      cuts.push(...kept.sort((a, b) => a - b));
    }
    // v1.5.0 D10: bow crumple (nose-down entry) puts an extra cut at
    // the bow; a flat entry puts a midship secondary fracture (the
    // whipping wave completing a crack the fall started).
    if (opts.bowCrumple && !cuts.some(c => Math.abs(c - 130) < 30)) cuts.push(130);
    if (opts.midshipCut && !cuts.some(c => Math.abs(c) < 30)) cuts.push(0);
    cuts.sort((a, b) => a - b);
    // v1.9.4 item 4a — the hard cap bites here too: bowCrumple /
    // midshipCut / asymmetric can push the cut list past the budget.
    // Keep the first cut (through the hit) and the cuts nearest it,
    // up to the budget; the rest merge back into their neighbours'
    // sections. A budget of 1 section means no cuts at all.
    const cutCap = Math.max(0, segBudget - 1);
    if (cuts.length > cutCap) {
      const keep = cutCap > 0 ? [cutOff, ...cuts.filter(c => c !== cutOff)
        .sort((a, b) => Math.abs(a - cutOff) - Math.abs(b - cutOff)).slice(0, cutCap - 1)] : [];
      cuts.length = 0;
      cuts.push(...keep.sort((a, b) => a - b));
    }
    // v1.6.0 duplicates fix (C): a breakUp after a D9 crippled core
    // (breakState reset, carrier falling) must only re-segment the
    // SURVIVING core — re-cutting the full hull would respawn pieces
    // for regions already released as pieces in the first breakup.
    // Every cut is clamped inside the core (35 m margins, so no sliver
    // segment results) and re-spaced; a cut on the core boundary is a
    // cut through the core's end, not outside it. A core narrower than
    // 70 m cannot split and stays one piece — safe, nothing is
    // re-segmented. With no prior D9 the range is the full hull.
    let rLo = -CARRIER_LEN / 2, rHi = CARRIER_LEN / 2;
    if (this._coreRange) {
      [rLo, rHi] = this._coreRange;
      cutOff = Math.max(rLo + 5, Math.min(rHi - 5, cutOff));
      if (rHi - rLo < 70) cuts.length = 0;
      else {
        for (let i = 0; i < cuts.length; i++) cuts[i] = Math.max(rLo + 35, Math.min(rHi - 35, cuts[i]));
        cuts.sort((a, b) => a - b);
        for (let i = cuts.length - 1; i > 0; i--) if (cuts[i] - cuts[i - 1] < 35) cuts.splice(i, 1);
      }
    }
    // v1.9.14 DESTROYED SLOT (fragment completeness, Nicholas: no
    // parts vanish). The old pulverisation deleted the WHOLE hit
    // segment (mean 29-71 m, worst a 245 m core) and replaced it
    // with at most 2 deck slabs; assemblies inside it vanished when
    // the big-piece budget denied them a tear-off (island, second/
    // dead pod, BB turrets/VLS/ventral had no path at all), and the
    // slab blanket-hid island/rotors wherever it landed. Now the
    // SAME trigger (detonation E >= 6.0, hit or centre — the double
    // trigger collapses to ONE slot; forced 'pulverised' mode for
    // probes) carves a destroyed slot of length
    // D = clamp(16 + (E-6)*6, 16, 36) m centred on the hit. The
    // neighbouring segments extend to the slot edges, so the plan
    // partitions [rLo, rHi] exactly minus the slot: every metre of
    // hull is rendered exactly once, or is inside the stated slot.
    // segBudget < 2: visual-only (burst, no slot) — the last budget
    // slot is the hull itself and it must not be carved. Diagonal:
    // the slot edges are parallel diagonal planes (the segment clip
    // planes already are), so the destroyed band is a diagonal band
    // of centreline width D. Longitudinal + slot: the unzip becomes
    // a transverse fracture with the slot (a transverse band cannot
    // be subtracted from two full-length halves within the 3-piece
    // cap — justified equivalent, recorded in lastBreakup).
    // Crippled: the slot is carved from the segment intervals like
    // any other mode, so it can fall inside what becomes the core;
    // the largest surviving interval is the core (see below).
    const islBox = this._islandBoxLocal();
    const slotTrigger = mode === 'pulverised' || (reason === 'detonation' && energy >= 6.0);
    let slot = null;         // { lo, hi, width, visualOnly, centre }
    let slotModeConverted = false;
    if (slotTrigger && mode === 'longitudinal') { mode = 'transverse'; slotModeConverted = true; }
    // Assembly stations (d = -localZ) for slot avoidance + the
    // ownership ledger below: every island/pod/turret/VLS/ventral
    // assembly gets exactly one owner (tear-off piece or a hull
    // segment/core); budget denial means carried by the hull,
    // never deleted.
    const assemblies = [];
    if (islBox) assemblies.push({ kind: 'island', idx: 0, x: (islBox.min.x + islBox.max.x) / 2, dLo: -islBox.max.z, dHi: -islBox.min.z });
    // Pod interval = mount/root station (+/-8 m), not the full duct
    // diameter: the duct sits outboard (x +/-54..62) and a slot
    // beside the root does not swallow the fan assembly.
    this.pods.forEach((pd, i) => assemblies.push({ kind: 'pod', idx: i, x: pd.local.x, dLo: -pd.local.z - 8, dHi: -pd.local.z + 8 }));
    if (this.shipType === 'helibattleship') {
      HB_TURRET_STATIONS.forEach((st, i) => assemblies.push({ kind: 'turret', idx: i, x: 0, dLo: -HB_TURRET_SOLID[i].zHi, dHi: -HB_TURRET_SOLID[i].zLo }));
      (this.mslPods || []).forEach((mp, i) => assemblies.push({ kind: 'vls', idx: i, x: mp.x, dLo: -mp.z - 5, dHi: -mp.z + 5 }));
    } else {
      assemblies.push({ kind: 'ventral', idx: 0, x: 0, dLo: 134, dHi: 158 }); // TURRET_AABB z -158..-134
    }
    if (slotTrigger) {
      const hitD = Math.max(rLo, Math.min(rHi, -hit.lz));
      let D = Math.max(16, Math.min(36, 16 + (energy - 6) * 6));
      if (rHi - rLo < D + 24) D = Math.max(0, rHi - rLo - 24); // leave real neighbours
      if (segBudget < 2 || D < 8) {
        slot = { lo: hitD, hi: hitD, width: 0, visualOnly: true, centre: hitD };
      } else {
        // Place [lo, hi] centred on the hit, then shrink/shift it
        // around assembly intervals: the slot must not swallow an
        // assembly (that was the vanishing path). Shrink from the
        // overlapping side first; if that leaves < 8 m, try the
        // nearest clear berth beside the blocking assembly.
        const place = (centre) => {
          let lo = Math.max(rLo, centre - D / 2), hi = Math.min(rHi, centre + D / 2);
          for (let pass = 0; pass < 3; pass++) {
            for (const a of assemblies) {
              if (a.dHi <= lo + 0.5 || a.dLo >= hi - 0.5) continue;
              const aC = (a.dLo + a.dHi) / 2;
              if (aC >= centre) hi = Math.min(hi, a.dLo - 1);
              else lo = Math.max(lo, a.dHi + 1);
            }
          }
          return { lo, hi };
        };
        let placed = place(hitD);
        if (placed.hi - placed.lo < 8) {
          let best = null;
          for (const a of assemblies) {
            for (const c of [a.dLo - 1 - D / 2, a.dHi + 1 + D / 2]) {
              if (c - D / 2 < rLo || c + D / 2 > rHi) continue;
              const cand = place(c);
              // Score: distance from the hit plus width shortfall —
              // a narrower slot near the blast beats a full-width
              // slot at the far end of the ship.
              const score = Math.abs(c - hitD) + 2 * Math.max(0, D - (cand.hi - cand.lo));
              if (cand.hi - cand.lo >= 8 && (!best || score < best.score)) best = { ...cand, c, score };
            }
          }
          if (best) placed = best;
        }
        // No sliver neighbour at a range end (a 5 m bow tip piece
        // is an overly small part): shrink the slot to leave a
        // real >= 14 m end segment, or extend it to the end.
        if (placed.lo - rLo > 0.5 && placed.lo - rLo < 14) {
          if (placed.hi - (rLo + 14) >= 8) placed.lo = rLo + 14; else placed.lo = rLo;
        }
        if (rHi - placed.hi > 0.5 && rHi - placed.hi < 14) {
          if ((rHi - 14) - placed.lo >= 8) placed.hi = rHi - 14; else placed.hi = rHi;
        }
        if (placed.hi - placed.lo >= 8) {
          slot = { lo: placed.lo, hi: placed.hi, width: placed.hi - placed.lo, visualOnly: false, centre: (placed.lo + placed.hi) / 2 };
        } else {
          slot = { lo: hitD, hi: hitD, width: 0, visualOnly: true, centre: hitD };
        }
      }
    }
    // Segment intervals: cuts partition [rLo, rHi]; the slot is
    // subtracted (neighbours extend to its edges). Cuts are dropped
    // (farthest from the hit first) while the interval count would
    // exceed the segment budget, and sliver intervals (< 14 m, a cut
    // landing beside a slot edge) merge back into a neighbour — the
    // slot edges and range ends are never dropped.
    const capSegments = segBudget;
    const buildIntervals = (cutList) => {
      const b = [rLo, ...cutList, rHi].sort((x, y) => x - y);
      let iv = [];
      for (let i = 0; i < b.length - 1; i++) if (b[i + 1] - b[i] > 0.01) iv.push({ lo: b[i], hi: b[i + 1] });
      if (slot && !slot.visualOnly) {
        const out = [];
        for (const sgm of iv) {
          if (sgm.hi <= slot.lo || sgm.lo >= slot.hi) { out.push(sgm); continue; }
          if (sgm.lo < slot.lo) out.push({ lo: sgm.lo, hi: slot.lo });
          if (sgm.hi > slot.hi) out.push({ lo: slot.hi, hi: sgm.hi });
        }
        iv = out;
      }
      return iv;
    };
    let intervals = buildIntervals(cuts);
    while (intervals.length > capSegments && cuts.length) {
      let far = 0;
      for (let i = 1; i < cuts.length; i++) if (Math.abs(cuts[i] - cutOff) > Math.abs(cuts[far] - cutOff)) far = i;
      cuts.splice(far, 1);
      intervals = buildIntervals(cuts);
    }
    for (let guard = 0; guard < 8; guard++) {
      const sliver = intervals.findIndex(sgm => sgm.hi - sgm.lo < 14);
      if (sliver < 0 || intervals.length <= 1 || !cuts.length) break;
      const sgm = intervals[sliver];
      // Drop the cut bounding the sliver (not a slot/range edge).
      const cand = cuts.filter(c => Math.abs(c - sgm.lo) < 0.01 || Math.abs(c - sgm.hi) < 0.01);
      if (!cand.length) break;
      cuts.splice(cuts.indexOf(cand[0]), 1);
      intervals = buildIntervals(cuts);
    }
    const segments = intervals.map(sgm => ({ lo: sgm.lo, hi: sgm.hi, centre: (sgm.lo + sgm.hi) / 2, pulverised: false }));
    // v1.5.0 D2 longitudinal deck split (no slot — see above): the
    // deck unzips along the centreline trench; port full-length,
    // starboard split transversely at the hit.
    let longCutD = null;
    if (mode === 'longitudinal') {
      longCutD = Math.max(rLo + 5, Math.min(rHi - 5, Math.max(-120, Math.min(120, cutOff))));
      segments.length = 0;
      segments.push({ lo: rLo, hi: rHi, centre: (rLo + rHi) / 2, kind: 'longPort', half: 'port' });
      segments.push({ lo: longCutD, hi: rHi, centre: (longCutD + rHi) / 2, kind: 'longStbd', half: 'stbd' });
      segments.push({ lo: rLo, hi: longCutD, centre: (rLo + longCutD) / 2, kind: 'longStbd', half: 'stbd' });
      cuts.length = 0; cuts.push(longCutD);
    }
    this.lastBreakup = { reason, kind: killKind, mode, diagAngleDeg: +(diagAngle * 180 / Math.PI).toFixed(1), pulverised: 0, pieces: segments.length, energy: +energy.toFixed(2), cuts: cuts.map(c => +c.toFixed(0)), hitZone: hit.zone, hitAmount: hit.amount, alt: +hit.alt.toFixed(0), speed: +hit.speed.toFixed(1), spread, order: PROFILE.order, stagger: 0, cookoffsPlanned: 0, cookoffsFired: 0, tearoffs: 0, tearoffsFired: 0,
      slot: slot ? { lo: +slot.lo.toFixed(1), hi: +slot.hi.toFixed(1), width: +slot.width.toFixed(1), visualOnly: !!slot.visualOnly, centre: +slot.centre.toFixed(1), modeConverted: slotModeConverted } : null,
      destroyedFrac: slot && !slot.visualOnly ? +(slot.width / (rHi - rLo)).toFixed(4) : 0,
      range: [rLo, rHi] };
    // Object3D.clone() JSON-deep-clones userData; group.userData.carrier
    // points back at this Helicarrier (which owns the group) — a cycle
    // that throws "Converting circular structure to JSON" and kills the
    // breakup mid-way (carrier vanishes, zero pieces). Strip it first;
    // the original is dead and no longer needs click-pick identity.
    // (This must happen in beginBreakup, not in _separatePiece — the
    // clone is what throws.)
    this.group.userData.carrier = undefined;
    // Phase 0 — flash & shock (unchanged): tiered by kill kind —
    // a magazine detonation is tier 3 (magazineSecondary), every
    // other breakup (reactor detonation, structural, fire, water)
    // is tier 2 (heavyBlast) — plus burst + boom light + shake.
    const _tier3 = reason === 'detonation' && killKind === 'magazine';
    if (_tier3) ctx.vfx.magazineSecondary(this.x, this.y, this.z, CARRIER_LEN / 42 * Math.max(0.9, Math.min(1.6, 0.8 + severity * 0.3)), { x: this.vx || 0, y: this.vy || 0, z: this.vz || 0 });
    else ctx.vfx.heavyBlast(this.x, this.y, this.z, CARRIER_LEN / 42 * Math.max(0.9, Math.min(1.6, 0.8 + severity * 0.3)), { x: this.vx || 0, y: this.vy || 0, z: this.vz || 0 });
    ctx.vfx.burst(this.x, this.y, this.z, Math.round(30 * severity), [0.25, 0.25, 0.25], 11, 7, false, { x: this.vx || 0, y: this.vy || 0, z: this.vz || 0 });
    if (ctx.audio) ctx.audio.boom(true);
    // v1.4.0 F8: the neighbour blast uses the same event key as the
    // damage()/detonate() blast, so a detonation applies ONE impulse.
    if (ctx.carriers) {
      const bkey = this._lastBlastKey || `brk:${this.id}:${++this._brkSeq}`;
      this._lastBlastKey = null;
      for (const c of ctx.carriers) if (c !== this) c.blastImpulse(this.x, this.z, 60 * severity, bkey);
    }
    // Schedule: release order varies by profile — nearest the blast
    // first for a detonation/water shatter (tension side leaves
    // first), shuffled for a slow structural/fire peel so the
    // separation order itself is never the same twice. Timings are
    // drawn from the profile, not fixed per reason.
    // v1.5.0 D9 crippled-flight shedding: the stagger stretches to
    // 1.0-2.2 s between releases and the ship keeps flying while she
    // sheds — the LARGEST segment is the core and never releases (it
    // falls afterwards, clipped to its own range). Release order is by
    // content: pod segments first, then the island, then hull — each
    // loss shifts the CG and drives the next failure (TWA 800).
    let stagger = lerp(PROFILE.stagger[0], PROFILE.stagger[1]);
    const crackDur = lerp(PROFILE.crack[0], PROFILE.crack[1]);
    const releaseStart = lerp(PROFILE.releaseStart[0], PROFILE.releaseStart[1]);
    const hingeStart = Math.max(0.1, releaseStart - 0.4);
    const hingeEnd = releaseStart + 0.2;
    const hingeDeg = lerp(PROFILE.hinge[0], PROFILE.hinge[1]);
    let order = segments.map((s, i) => i);
    if (PROFILE.order === 'nearest') order.sort((a, b) => Math.abs(segments[a].centre - cutOff) - Math.abs(segments[b].centre - cutOff));
    else { // random: shuffle (Fisher-Yates on the seeded RNG)
      for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1));[order[i], order[j]] = [order[j], order[i]]; }
    }
    let coreIdx = -1;
    if (mode === 'crippled') {
      stagger = 1.0 + rng() * 1.2;
      coreIdx = segments.reduce((bi, s, i) => (s.hi - s.lo) > (segments[bi].hi - segments[bi].lo) ? i : bi, 0);
      const podD = this.template.podLocals.map(p => -p.z);
      const contentRank = (s) => {
        if (podD.some(d => d >= s.lo && d <= s.hi)) return 0; // pod first
        if (s.lo <= -47 && s.hi >= -98) return 1; // island second
        return 2; // hull last
      };
      order.sort((a, b) => (contentRank(segments[a]) - contentRank(segments[b])) || (Math.abs(segments[a].centre - cutOff) - Math.abs(segments[b].centre - cutOff)));
      this._crippled = true;
      this._crippledLift = 0.85; // still producing most of her lift — she flies on, sinking slowly
    }
    if (mode === 'longitudinal') order = [1, 2, 0]; // starboard halves part first, port half last
    order.forEach((segIdx, k) => { segments[segIdx].releaseAt = releaseStart + k * stagger; });
    if (coreIdx >= 0) segments[coreIdx].releaseAt = Infinity; // the core never releases — it falls
    // v1.5.0 D11 cook-off chain with REAL clocks, compressed for
    // playability (Forrestal: first 1,000-lb bomb cooked off 94 s
    // after the fire started; thick-cased Mk 83 endures 8-10 min in a
    // fuel fire; sympathetic detonation by shock is milliseconds).
    // A round's destruction runs seconds, not minutes, so the clock is
    // compressed to 0.5-30 s and SAY SO (README + this comment): the
    // chain is one blast at a time along the magazine, each with its
    // own fireball and hole, and a burning wreck keeps popping AFTER
    // it hits the water — cook-offs past the breakup transfer onto
    // the pieces (see _separatePiece) and fire there, including
    // post-splashdown. Visual/audio only, as always.
    const nCook = Math.round(lerp(PROFILE.cookoffs[0], PROFILE.cookoffs[1])) + (killKind === 'reactor' || killKind === 'magazine' ? 2 : 0);
    const cookoffs = [];
    let cookT = 0.5 + rng() * 1.5;
    for (let i = 0; i < nCook; i++) {
      const segIdx = order[Math.floor(rng() * order.length)];
      cookoffs.push({ at: cookT, segIdx, size: 0.7 + rng() * 0.9, fired: false });
      cookT += 2 + rng() * 6;
      if (cookT > 30) break;
    }
    cookoffs.sort((a, b) => a.at - b.at);
    // v1.5.0 D4/D5 detachable assemblies: the island shears off at its
    // base and a damaged pod tears off its mount, each as its own
    // tumbling rigid body (see _spawnAssemblyPiece). Island: when the
    // hit is near the island (lz 47..98) or the bridge is dead. Pod:
    // the most-damaged dead pod on the hit side, if any.
    // v1.7.6: plan tear-offs (island shear / pod rip during the
    // breakup) are blast-driven — only a detonation's blast shears
    // assemblies off the breaking hull. In water/fire/structural
    // breakups the assemblies stay with their sections: the sections
    // ARE the pieces, and a second assembly on top of them was
    // stacking two fractures from one impact (baseline: up to 2 extra
    // pieces on a 3-section shatter). Detonation breakups keep the
    // tear-offs — the blast is a separate energy source from the fall.
    const tearoffs = [];
    const islHit = hit.lz >= 40 && hit.lz <= 105;
    // v1.9.12: island/pod shear needs detonation-class energy
    // (>= the mid-air gate), not merely a detonation reason — a
    // marginal cook-off that breaks the hull in two no longer also
    // shears assemblies off it.
    if (reason === 'detonation' && energy >= DETONATION_MIDAIR_GATE && (islHit || this.zones.bridge.hp <= 0)) {
      if (killKind === 'reactor' || killKind === 'magazine' || rng() < 0.5) {
        tearoffs.push({ at: releaseStart + 0.3 + rng() * 0.5, kind: 'island', fired: false });
      }
    }
    // v1.9.13: pod shear is blast-local — only a dead pod within
    // 110 m of the hit station shears off; a pod killed at the far
    // end of the ship rides its section down (the island gate above
    // is already hit-local / bridge-dead the same way).
    const deadPods = this.pods.map((p, i) => ({ p, i })).filter(o => !o.p.alive && Math.abs(o.p.local.z - hit.lz) <= 110);
    if (reason === 'detonation' && energy >= DETONATION_MIDAIR_GATE && deadPods.length && rng() < 0.6) {
      const dp = deadPods[Math.floor(rng() * deadPods.length)];
      tearoffs.push({ at: releaseStart + 0.1 + rng() * 0.4, kind: 'pod', podIdx: dp.i, fired: false });
    }
    // v1.9.0: a battleship's turrets are own assemblies, never cut by
    // the hull plan — on a VIOLENT breakup they tear off as separate
    // pieces, staggered 0.35 s apart so they leave one at a time
    // instead of popping off together. A turret already destroyed by
    // damage still tears off as a husk — it is a physical part of the
    // ship until she breaks up.
    // v1.9.4 item 4a: turret tear-off is gated on energy >= 5.0 (the
    // detonation mid-air gate — the same "violent breakup" line the
    // codebase already uses). Ungated, every BB breakup spent its
    // fourth big-piece slot on a turret (3 sections + 1 turret = 4
    // on most kills), so the 4-piece outcome was the norm instead of
    // the worst case. Now a water-impact or low-energy breakup keeps
    // its turrets mounted on their hull sections and lands at 2-3
    // big pieces; only a detonation-class breakup (E >= 5) shears a
    // turret off and reaches 4.
    // v1.9.12: turret shear gate 5.0 -> 7.0 — turrets are armoured
    // barbettes; only a truly catastrophic blast (high-energy
    // collision class) shears one off. Fire cook-offs (E ~6.1) and
    // ordinary collision detonations (E ~6.8) keep their turrets.
    // v1.9.13: 7.0 -> 8.0 — the v1.9.12 protocol's BB collision
    // detonation (E ~7.1) sheared two turrets; at 8.0 only a
    // head-on-class blast (E 7.7-9.1 band, upper half) shears one,
    // and the tear-off budget still caps the total at 3.
    if (this.shipType === 'helibattleship' && energy >= 8.0) {
      for (let ti = 0; ti < HB_TURRET_STATIONS.length; ti++) {
        tearoffs.push({ at: releaseStart + 0.2 + ti * 0.35 + rng() * 0.3, kind: 'turret', podIdx: ti, fired: false });
      }
    }
    // v1.9.4 item 4a — TEAR-OFF BUDGET (the hard cap, second half;
    // v1.9.13: cap 4 -> MAX_BIG_PIECES = 3).
    // Hull sections above are at most 3; every tear-off assembly is
    // another big piece, so the plan's total is capped at 3 INCLUDING
    // big pieces this carrier already shed (a descent tear-off, or
    // segments released by an earlier D9 crippled breakup — a second
    // core breakup must not re-spend the budget). Assemblies that
    // lose the budget stay mounted on their hull section — the
    // _spawnAssemblyPiece hide only runs for assemblies that actually
    // tear off, so a kept turret/island/pod still renders on its
    // section and is never duplicated or vanished. Priority is
    // nearest the hit: the assembly the blast actually struck shears
    // off; the rest ride their sections down. Tear-offs skipped at
    // runtime by assemblyReleased (segment already gone with the
    // assembly aboard) only lower the real count further.
    const hullBig = segments.filter(s => s.releaseAt !== Infinity).length; // v1.9.14: every segment is a real piece now (no pulverised deletion)
    // v1.9.4: a crippled breakup reserves one slot for its core (see
    // the hull budget above) — the core is a future piece if it
    // breaks again at the water, so the tear-offs must not spend it.
    const coreReserve = (mode === 'crippled') ? 1 : 0;
    let tearBudget = Math.max(0, MAX_BIG_PIECES - alreadyBig0 - hullBig - coreReserve);
    if (_cumGate) tearBudget = 0; // v1.9.14.1 cumulative-3 gate (above)
    const _tearDist = (tf) => {
      if (tf.kind === 'turret') { const st = HB_TURRET_STATIONS[tf.podIdx]; return st ? Math.abs(st.z - hit.lz) : 999; }
      if (tf.kind === 'island') return Math.abs(-72 - hit.lz);
      if (tf.kind === 'pod') { const pd = this.pods[tf.podIdx]; return pd ? Math.abs(pd.local.z - hit.lz) : 999; }
      return 999;
    };
    const _capTrimmed = Math.max(0, tearoffs.length - tearBudget);
    if (_capTrimmed > 0) {
      tearoffs.sort((a, b) => _tearDist(a) - _tearDist(b));
      tearoffs.length = tearBudget;
    }
    // v1.9.14.1 (Nicholas: maximum 3 pieces, worst case only): the
    // destroyed-slot debris slab COUNTS as a piece. Before, it was
    // 'deck' debris outside the big-piece budget, so 3 big pieces
    // + slab rendered as 4 pieces. If the budget is already spent,
    // the slot is simply the destroyed fraction (burst, no slab);
    // the neighbours still extend to the slot edges, so nothing
    // else vanishes. Wreckage fields no longer spawn chunk
    // geometry at all (wreckage.js), so they cannot add pieces.
    if (slot && !slot.visualOnly &&
        alreadyBig0 + hullBig + coreReserve + tearoffs.length >= MAX_BIG_PIECES) {
      slot.slabSuppressed = true;
    }
    // v1.9.14 assembly ownership ledger: exactly one owner per
    // assembly. A planned tear-off owns it; otherwise the hull
    // segment containing its centre carries it (the core segment
    // included — owner 'core'); an assembly outside the surviving
    // range left with an earlier piece; one already torn off in a
    // descent/fall is owned by that piece. Budget denial above
    // therefore reads as owner 'hull:*' — carried, never deleted.
    // A runtime tear-off skip (assemblyReleased) rewrites its entry
    // to the hull owner in updateBreakup.
    const assemblyLedger = assemblies.map(a => {
      const aC = (a.dLo + a.dHi) / 2;
      const alreadyPiece = this.pieces.some(pc => pc.assembly === a.kind && (a.kind === 'island' || pc.podIdx === a.idx));
      let owner;
      if (alreadyPiece) owner = 'tearoff-piece';
      else if (aC < rLo || aC > rHi) owner = 'prior-hull';
      else if (tearoffs.some(tf => tf.kind === a.kind && (a.kind === 'island' || tf.podIdx === a.idx))) owner = 'tearoff';
      else {
        let si = segments.findIndex(sgm => aC >= sgm.lo && aC <= sgm.hi
          && (sgm.kind !== 'longPort' || a.x <= 0) && (sgm.kind !== 'longStbd' || a.x >= 0));
        if (si < 0) si = segments.findIndex(sgm => aC >= sgm.lo && aC <= sgm.hi);
        owner = si < 0 ? 'slot-gap' : (segments[si].releaseAt === Infinity ? 'core' : 'hull:' + si);
      }
      return { kind: a.kind, idx: a.idx, x: +a.x.toFixed(1), dLo: +a.dLo.toFixed(1), dHi: +a.dHi.toFixed(1), owner };
    });
    if (this.lastBreakup) {
      this.lastBreakup.bigPieces = hullBig + tearoffs.length;
      this.lastBreakup.capTrimmed = _capTrimmed;
      this.lastBreakup.alreadyBig = alreadyBig0;
      this.lastBreakup.coreReserved = coreReserve;
      this.lastBreakup.segBudget = segBudget;
      this.lastBreakup.assemblyLedger = assemblyLedger;
    }
    tearoffs.sort((a, b) => a.at - b.at);
    // v1.5.0 fix: a tear-off scheduled past the last release never
    // fired — the plan is torn down at the final release, so the
    // loop in updateBreakup never reached its time (measured: 1
    // planned, 0 fired). Clamp into the breakup window so every
    // scheduled tear-off happens while the hull is still there.
    const lastRel = Math.max(...segments.filter(s => s.releaseAt !== Infinity).map(s => s.releaseAt));
    for (const tf of tearoffs) tf.at = Math.min(tf.at, lastRel);
    // v1.4.1 pre-breakup list: the hull heels toward her dead side as
    // the cracks run, before anything separates — eased in during
    // updateBreakup and folded into the group rotation.
    // v1.7.4 sign (probed): positive roll dips the PORT side, so dead
    // pods on the starboard (+x) side heel her to starboard (negative).
    // The old sign heeled her AWAY from the dead side.
    const deadX = this.pods.filter(p => !p.alive).reduce((a, p) => a + p.local.x, 0);
    this._breakListTarget = (0.03 + rng() * 0.12) * (deadX >= 0 ? -1 : 1);
    this._breakList = 0;
    this._breakPlan = {
      reason, kind: killKind, mode, diagAngle, coreIdx, longCutD, energy, severity, speedF, cuts, cutOff, hit, islBox,
      segments, slot, slotFired: false, assemblyLedger, fallVy, fwd: { x: Math.sin(this.heading), z: -Math.cos(this.heading) },
      impactVx: opts.impactVx || 0, impactVz: opts.impactVz || 0,
      stagger, crackDur, hingeStart, hingeEnd, cookoffs, tearoffs,
      // v1.5.0 D13 true hull flex — prototype on ONE kill path, the
      // structural kill: the hull mesh is split into 2 rigid segments
      // joined at the hinge BEFORE separation (segments rotate relative
      // to each other — the segmented-mesh option, chosen over a
      // vertex-shader bend, which fights the clip-plane system).
      flexProto: killKind === 'structural' && cuts.length >= 1 && !this._coreRange && !(slot && !slot.visualOnly) && mode !== 'longitudinal' && mode !== 'crippled', // v1.9.14.1: flex halves clone the whole ship clipped at ONE cut — with no cut the plane was NaN and two full ships rendered; with a core range/slot they resurrect shed/slot geometry
      hingeTarget: hingeDeg * Math.PI / 180 * (hit.lx >= 0 ? 1 : -1),
      hingeMax: 0, ventT: 0,
    };
    if (this.lastBreakup) { this.lastBreakup.stagger = +stagger.toFixed(2); this.lastBreakup.cookoffsPlanned = cookoffs.length; this.lastBreakup.tearoffs = tearoffs.length; }
    this._breakCtx = ctx;
    this.breakState = 'cracking';
    this.breakT = 0; this.breakHinge = 0; this.breakFlex = 0; this._breakReleased = 0;
    this._flexShown = false; this._flexStaging = null; // v1.6.0 perf: flex halves rebuild per breakup
    this._breakFirstReleased = false;
    // Crack ribbons (§2.4): one jagged dark ribbon per cut, growing
    // around the hull cross-section from the hit — the same seeded path
    // the cap will show. Removed when the last piece releases.
    // v1.5.0: diagonal cuts get ribbons that follow the diagonal
    // (z = zc + x*tanθ); a longitudinal split gets a centreline deck
    // ribbon (the unzip, running the trench) plus the transverse
    // finish cut.
    const mkRibbon = (pts3, ci) => {
      pts3.push(pts3[0].clone());
      const geo = new THREE.BufferGeometry().setFromPoints(pts3);
      const line = new THREE.Line(geo, new THREE.LineBasicMaterial({ color: 0x0a0a0a }));
      line.geometry.setDrawRange(0, 0);
      line.name = 'crackRibbon';
      line.frustumCulled = false;
      this.group.add(line);
      return { line, nPts: pts3.length, startAt: ci * stagger, dur: crackDur, tipT: 0 };
    };
    if (mode === 'longitudinal') {
      const deckPts = [];
      for (let z = -160; z <= 160; z += 10) deckPts.push(new THREE.Vector3(0, this.deckYAt(z) + 0.6, z));
      const cutPts = jaggedFracturePath(fracSeed(this._brkSeed, 1, hit.lz), -longCutD, hit.lx, this.shipType)
        .map(p => new THREE.Vector3(p.x, p.y, -longCutD));
      this._crackRibbons = [mkRibbon(deckPts, 0), mkRibbon(cutPts, 1)];
    } else {
      this._crackRibbons = cuts.map((cut, ci) => {
        const zc = -cut; // d -> local z
        const path = jaggedFracturePath(fracSeed(this._brkSeed, ci, hit.lz), zc, hit.lx, this.shipType);
        const tanA = diagAngle ? Math.tan(diagAngle) : 0;
        const pts3 = path.map(p => new THREE.Vector3(p.x, p.y, zc + p.x * tanA));
        return mkRibbon(pts3, ci);
      });
      // v1.9.14: crack ribbons on both destroyed-slot edges too —
      // the slot tears open along the same jagged paths its caps
      // will show (parallel diagonal edges in diagonal mode).
      if (slot && !slot.visualOnly) {
        for (const edge of [slot.lo, slot.hi]) {
          if (edge <= rLo + 1 || edge >= rHi - 1) continue;
          const zc = -edge;
          const path = jaggedFracturePath(fracSeed(this._brkSeed, 40 + Math.round(edge), hit.lz), zc, hit.lx, this.shipType);
          const tanA = diagAngle ? Math.tan(diagAngle) : 0;
          const pts3 = path.map(pt => new THREE.Vector3(pt.x, pt.y, zc + pt.x * tanA));
          this._crackRibbons.push(mkRibbon(pts3, this._crackRibbons.length));
        }
      }
    }
    // v1.5.0 D3 deck buckling + peel strips: before any piece
    // separates, the flight deck develops visible transverse
    // ripples/creases over a 30-60 m length near the hit, then long
    // strips peel back and curl, exposing the burning structure below.
    // Ripples are thin dark crease boxes riding the deck (the GLB deck
    // cannot be re-meshed in place); strips are hinged flap meshes
    // that curl up during the hinge phase and become light debris
    // pieces at the first release. Both are removed from piece clones
    // (see _separatePiece).
    if (killKind === 'structural' || killKind === 'fire' || mode === 'crippled' || mode === 'longitudinal') {
      this._buildBuckleMeshes(ctx, hit, mode);
    }
    ctx.msg(`${this.name} is breaking apart (${reason}) — ${segments.length} pieces`);
  }
  // v1.5.0 D3: build the deck-buckling overlays on the intact group —
  // transverse crease ribbons across the deck near the hit, and 1-2
  // peel strips hinged along one long edge. Driven (curl) in
  // updateBreakup; strips become light debris pieces at first release.
  // v1.6.5: the real deck strip — a triangle-slice of the carrier's
  // own deck in the 12×50 m peel region (textured deck surface + the
  // real markings, infill and patches that fall in the region), plus
  // the dark steel body beneath. Returned in the flap's local space
  // (hinge at x=0, strip spans x 0..12, z −25..+25, deck surface at
  // y≈0) as [{ geo, mat }] plus the backing-box spec. Used both by
  // the curling flap on the intact ship (_buildBuckleMeshes) and by
  // the flying strip piece (_spawnAssemblyPiece 'strip'), so the two
  // are the same strip: a peeled deck plate, not an invented plank.
  _deckStripParts(stripZ) {
    const deckY = this.deckYAt(stripZ);
    const yLo = Math.min(this.deckYAt(stripZ - 25), this.deckYAt(stripZ + 25)) - 2;
    const yHi = Math.max(this.deckYAt(stripZ - 25), this.deckYAt(stripZ + 25)) + 2;
    const box = new THREE.Box3(
      new THREE.Vector3(-12, yLo, stripZ - 25),
      new THREE.Vector3(0, yHi, stripZ + 25));
    const isOverlay = (n) => n === 'crackRibbon' || n === 'deckRipple' || n === 'peelStripGroup' || n === 'peelStrip' || n === 'peelStripDeck' || n === 'peelStripBody';
    const filter = (m, bb) => {
      if (isOverlay(m.name)) return false;
      if (m.name.startsWith('deck_top')) return true; // the textured deck surface
      // Thin surface detail (runway markings, trench infill, patches,
      // the deck ring): bbox height < 1.5 m and centre inside the region.
      const h = bb.max.y - bb.min.y;
      if (h > 1.5) return false;
      const cx = (bb.min.x + bb.max.x) / 2, cy = (bb.min.y + bb.max.y) / 2, cz = (bb.min.z + bb.max.z) / 2;
      return cx >= box.min.x && cx <= box.max.x && cy >= box.min.y && cy <= box.max.y && cz >= box.min.z && cz <= box.max.z;
    };
    const parts = sliceGroupRegion(this.group, box, filter);
    // Into flap-local coords: the flap group sits at
    // (-12, deckY+0.3, stripZ), so the region's hinge edge is x=0.
    for (const p of parts) p.geo.translate(12, -(deckY + 0.3), -stripZ);
    // The steel body under the deck plate, tilted to follow the deck's
    // own slope over the strip (the deck rises ~0.8 m over 50 m).
    const slope = (this.deckYAt(stripZ + 25) - this.deckYAt(stripZ - 25)) / 50;
    return { parts, backing: { slope, mat: DM.deckInfill }, box }; // v1.6.7: box returned for the partition audit (the strip's source region)
  }
  _buildBuckleMeshes(ctx, hit, mode) {
    this._buckleMeshes = [];
    const rng = this._brkRng;
    const zc = Math.max(-140, Math.min(140, hit.lz));
    for (const off of [-24, -8, 8, 24]) {
      const z = zc + off;
      if (Math.abs(z) > 155) continue;
      const w = deckHalfWidthAt(z) * 2;
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, 0.4, 2.2), DM.capSteel);
      m.position.set(0, this.deckYAt(z) + 0.4 + (off % 16 === 0 ? 1.0 : -0.8), z);
      m.rotation.z = (rng() - 0.5) * 0.04;
      m.name = 'deckRipple';
      this.group.add(m);
      this._buckleMeshes.push({ mesh: m, kind: 'ripple' });
    }
    const nStrips = mode === 'longitudinal' ? 2 : 1;
    for (let i = 0; i < nStrips; i++) {
      const g = new THREE.Group();
      const stripZ = zc + (i === 0 ? -10 : 30);
      // v1.6.5: the flap IS a piece of the deck — the real sliced deck
      // surface + markings on top of the dark steel body, not a grey
      // box. (The old BoxGeometry(12, 0.5, 50) in capSteel read as a
      // dark plank floating beside the hull.)
      const { parts, backing } = this._deckStripParts(stripZ);
      for (const p of parts) {
        const mesh = new THREE.Mesh(p.geo, p.mat);
        mesh.name = 'peelStripDeck';
        g.add(mesh);
      }
      const body = new THREE.Mesh(new THREE.BoxGeometry(12, 2, 50), backing.mat);
      body.position.set(6, -1, 0);
      body.rotation.x = -Math.atan(backing.slope);
      body.name = 'peelStripBody';
      g.add(body);
      g.position.set(-12, this.deckYAt(stripZ) + 0.3, stripZ);
      g.name = 'peelStripGroup';
      this.group.add(g);
      this._buckleMeshes.push({ group: g, kind: 'strip', maxCurl: 0.7 + rng() * 0.4, stripZ });
    }
  }
  // Island footprint in the carrier's local space (as in breakUp).
  _islandBoxLocal() {
    // v1.6.7 partition fix (F6): the box is computed from each mesh's
    // GEOMETRY bounding box transformed by its matrix RELATIVE to the
    // carrier group. The old code took the WORLD axis-aligned box
    // (Box3.setFromObject) and inverse-mapped it — a world AABB is
    // inflated by the carrier's pitch/roll, and inverse-mapping its
    // corners does not un-inflate it, so a listing/falling ship got a
    // box up to ~4x too big (partition probe run 2: island boxes of
    // 34,684 / 129,387 / ~210,000 m^3 for the same island). Island
    // meshes are axis-aligned in the carrier frame, so the relative
    // transform keeps the box tight at any attitude.
    this.group.updateMatrixWorld(true);
    const invM = new THREE.Matrix4().copy(this.group.matrixWorld).invert();
    let islBox = null;
    this.group.traverse(o => {
      if (o.isMesh && o.name.startsWith('island_')) {
        if (!o.geometry) return;
        if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
        const b = o.geometry.boundingBox.clone();
        b.applyMatrix4(new THREE.Matrix4().copy(invM).multiply(o.matrixWorld));
        islBox = islBox ? islBox.union(b) : b;
      }
    });
    return islBox;
  }
  // v1.9.0: a dead turret reads as a scorched husk — same treatment
  // as a dead lift pod (_killPodVisual): darkened, frozen in place,
  // never vanishing. The barrels stay (a dead turret is still a
  // physical part of the ship, and its assembly piece carries them
  // when she breaks up).
  // v1.9.1: a turret death is also a FIRE BEAT — an orange burst, a
  // dark smoke puff and a scorch on the roof at the moment she dies.
  // Turrets still never IGNITE (that needs a mechanics change —
  // flagged in the v1.9.1 report, not built); this is a one-shot
  // death effect, visual only, no state change. Roof height is
  // barrelY + 2.8 (measured: T1 5.8 / T2 11.8 / T3 11.4 / T4 17.4
  // local Y).
  _killTurretVisual(ti, ctx) {
    const st = HB_TURRET_STATIONS[ti];
    if (!st) return;
    const husk = new THREE.MeshStandardMaterial({ color: 0x14161a, roughness: 0.95, metalness: 0.2 });
    const _torn = this.pieces.some(pc => pc.assembly === 'turret' && pc.podIdx === ti); // v1.9.14.1: never resurrect a torn-off turret on the hull
    this.group.traverse(o => {
      if (o.isMesh && o.name && o.name.startsWith(st.name)) {
        o.material = husk;
        if (!_torn) o.visible = true;
      }
    });
    if (ctx && ctx.vfx) {
      const wp = this.localPoint(0, st.barrelY + 2.8, st.z);
      ctx.vfx.burst(wp.x, wp.y, wp.z, 40, [1, 0.6, 0.2], 10, 6, true, { x: this.vx || 0, y: this.vy || 0, z: this.vz || 0 });
      const tdSpr = ctx.vfx.spawnSprite(wp.x, wp.y + 2, wp.z, 0.4, 14, 14, 1.0, 0xff8c2e, 0.9, true, 'fire');
      tdSpr.vx = this.vx; tdSpr.vy = this.vy + 2; tdSpr.vz = this.vz; // v1.9.13 E
      const sm = ctx.vfx.spawnSprite(wp.x, wp.y + 6, wp.z, 3.0, 12, 12, 0.3, 0x141414, 0.55, false, 'smoke');
      sm.vy = 3 + this.vy * 0.5; sm.vx = this.vx * 0.8; sm.vz = this.vz * 0.8; // v1.9.13 E: smoke inherits ship motion, trails gently
      // v1.9.6 hygiene: the death scorch is a mesh starburst on the
      // roof, not the addScorch sprite (R1 — sprites float on
      // fragments after breakup).
      this._dmgBlast('turret:' + ti, 0, st.z, 14, { ly: st.barrelY + 2.95, tilt: 0, roofHalf: { x: 9.5, z: 9 }, turretIdx: ti });
    }
  }
  // v1.6.0 D3: a pod destroyed by damage/fire leaves a scorched husk —
  // the fan and duct stay visible, darkened, rotor winding down —
  // instead of vanishing outright. (A tear-off still hides the parent
  // pod meshes: the pod physically leaves as its own piece.)
  _killPodVisual(pod) {
    if (!pod || !pod.alive) return;
    pod.alive = false;
    const husk = new THREE.MeshStandardMaterial({ color: 0x14161a, roughness: 0.95, metalness: 0.2 });
    for (const m of pod.meshes) {
      m.traverse(o => { if (o.isMesh) { o.material = husk; o.visible = true; } });
    }
    // The rotor stays visible and winds down on its own (pod.alive =
    // false drives the spin target to 0) — the wind-down is the tell
    // that the pod died instead of leaving.
    if (pod.rotorSpin) pod.rotorSpin.visible = true;
  }
  // v1.9.4 item 4b — VISIBLE DAMAGE ON THE SHIP (AF "damage is
  // painted on": the ship carries its hits visibly, not just a health
  // bar). Every zone shows its damage AT its own location, scaled to
  // how damaged it is — burnt deck sections, scorched/broken
  // structures, damaged guns — while the ship is still whole, BEFORE
  // any fragmentation (the hierarchy rule: fire, smoke and on-ship
  // damage first, fragmentation is the outcome, not the display).
  // Bands from zone HP fraction: 0 healthy (>75%), 1 scorched
  // (>50%), 2 badly damaged (>25%), 3 wrecked (≤25% / dead).
  //   band 1 — a charred deck patch at the zone's anchor.
  //   band 2 — a bigger charred patch + the structure itself darkens
  //     (island/tower or pod meshes take a scorched material; a BB
  //     turret lists on its train and one barrel bends).
  //   band 3 — the biggest charred patch + a second, offset patch
  //     (torn deck); dead pods/turrets already go full husk via
  //     _killPodVisual / _killTurretVisual.
  // Decals are MESHES (flat circles on the deck / turret roof), not
  // sprites: _separatePiece clones the group and clips mesh materials
  // to the piece, so the damage carries onto fragments exactly where
  // it was — a sprite would ignore the clip planes and float on every
  // piece. One-way only (damage never heals), rebuilt only when a
  // zone crosses a band, so the per-frame cost is a few comparisons.
  _dmgBandFor(frac) { return frac > 0.75 ? 0 : frac > 0.5 ? 1 : frac > 0.25 ? 2 : 3; }
  _dmgClearDecal(key) {
    const old = this._dmgDecals && this._dmgDecals[key];
    if (!old) return;
    for (const m of old) { if (m.parent) m.parent.remove(m); m.geometry.dispose(); m.material.dispose(); }
    this._dmgDecals[key] = [];
  }
  // v1.9.6: deck-slope tilt for flat damage planes. The heli deck is
  // sloped (DECK_PROFILE, 0.125) — a flat 36 m disc at band 3 would
  // bury its uphill edge ~4 m under the deck. Tilt the plane to the
  // local slope so it hugs the deck. Clamped: the BB deck is flat
  // with a step at z 22-26, where a finite difference would spike.
  _deckTilt(lz) {
    const d = 5;
    const s = (this.deckYAt(lz + d) - this.deckYAt(lz - d)) / (2 * d);
    return -Math.atan(Math.max(-0.2, Math.min(0.2, s)));
  }
  _dmgDecal(key, lx, ly, lz, radius, band, opts = {}) {
    this._dmgClearDecal(key);
    if (!band || radius <= 0) return;
    // v1.9.13 Workstream E: the decal lives on solid surface —
    // centre clamped inboard, extent fit-shrunk to the footprint
    // at that station (opts.roofHalf fits a turret roof instead).
    // Before, a band-3 magazine decal was an 86 m disc on a 33 m
    // wide bow and a turret starburst spilled off the roof into
    // air on every side (Nicholas's frame, both ship types).
    if (!opts.roofHalf) {
      lz = Math.max(-163, Math.min(163, lz));
      lx = clampSolidLx(lx, lz, radius * 0.45);
    }
    const atlas = dmgAtlas();
    // v1.9.6 §1a: the irregular atlas replaces the black coins. Shape
    // is a pure function of (key, band); rotation and the 1.0-1.4x
    // along-ship stretch are seeded from the same hash, so a rebuild
    // never reshuffles the damage. Two layers kept (wide faint outer
    // + dark heart). Fuel/oil zones get the dark brown-grey variant.
    const shape = opts.shape || _dmgShapeFor(key, band);
    const tex = atlas[shape] || atlas.blotch;
    const h = _dmgHash(key + ':' + band + ':' + shape);
    const rot = opts.rot !== undefined ? opts.rot : (h % 360) * Math.PI / 180;
    const stretchY = opts.stretchY !== undefined ? opts.stretchY : 1 + (h % 40) / 100;
    const color = opts.color !== undefined ? opts.color : ((key === 'zone:engines' || key.startsWith('pod:')) ? 0x14100c : 0x070707);
    const op = [0, 0.45, 0.6, 0.75][band] * (opts.opacityMul || 1);
    const tilt = opts.tilt !== undefined ? opts.tilt : this._deckTilt(lz);
    if (opts.roofHalf) {
      const extX = Math.sqrt((radius * Math.cos(rot)) ** 2 + (radius * stretchY * Math.sin(rot)) ** 2);
      const extZ = Math.sqrt((radius * Math.sin(rot)) ** 2 + (radius * stretchY * Math.cos(rot)) ** 2);
      radius *= Math.max(0.08, Math.min(1, (opts.roofHalf.x - Math.abs(lx)) / extX, opts.roofHalf.z / extZ));
    } else {
      radius *= dmgFitScale(lx, lz, radius, radius * stretchY, rot);
    }
    // v1.9.15: a turret roof mark belongs to the turret, not the
    // hull — parent it to the train group (position in train-local
    // coords, origin at the turret station) so it trains/lists
    // with the housing. Parented to the carrier group it stayed at
    // the home-yaw station at roof height, a floating slab beside
    // the trained turret.
    const tDef = opts.turretIdx !== undefined && this.turretDefs ? this.turretDefs[opts.turretIdx] : null;
    const tParent = tDef && tDef.train ? tDef.train : null;
    const tSt = opts.turretIdx !== undefined ? HB_TURRET_STATIONS[opts.turretIdx] : null;
    const mk = (r, o, dy, tex2) => {
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(r * 2, r * 2),
        new THREE.MeshBasicMaterial({ color, map: tex2 || tex, transparent: true, opacity: o, depthWrite: false }));
      mesh.rotation.set(-Math.PI / 2 + tilt, 0, rot);
      mesh.position.set(lx, ly + dy, tParent && tSt ? lz - tSt.z : lz);
      mesh.scale.set(1, stretchY, 1);
      mesh.name = 'dmgDecal';
      mesh.userData.dmgKey = key; // v1.9.13 E: assembly tear-off clears its own marks
      (tParent || this.group).add(mesh);
      return mesh;
    };
    this._dmgDecals[key] = [mk(radius, op * 0.6, 0), mk(radius * 0.55, op, 0.05)];
  }
  // v1.9.6 hygiene (§1c limited): the persistent hit mark is a MESH
  // starburst now, not the addScorch sprite (a sprite ignores the
  // _separatePiece clip planes and floats on every fragment). One per
  // hard hit, capped at 3 per zone — a rocket barrage must not paint
  // the deck solid black. Stored per zone so the cap is enforced and
  // the meshes are removed with the carrier, never orphaned.
  _dmgBlast(zoneKey, lx, lz, radius, opts = {}) {
    this._dmgBlast = this._dmgBlast || {};
    const list = this._dmgBlast[zoneKey] || (this._dmgBlast[zoneKey] = []);
    // v1.9.13 Workstream E: hit mark on solid surface, extent
    // fit-shrunk (roofHalf for turret roofs) — a starburst centred
    // at a pod tip used to hang half its spikes over the sea.
    if (opts.roofHalf) {
      radius *= Math.max(0.08, Math.min(1, opts.roofHalf.x / radius, opts.roofHalf.z / radius));
    } else {
      lz = Math.max(-163, Math.min(163, lz));
      lx = clampSolidLx(lx, lz, radius * 0.45);
      radius *= dmgFitScale(lx, lz, radius, radius, 0);
    }
    const ly = opts.ly !== undefined ? opts.ly : this.deckYAt(lz) + 0.65;
    const tilt = opts.tilt !== undefined ? opts.tilt : this._deckTilt(lz);
    const h = _dmgHash(zoneKey + ':blast:' + list.length);
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(radius * 2, radius * 2),
      new THREE.MeshBasicMaterial({ color: 0x070707, map: dmgAtlas().starburst, transparent: true, opacity: 0.7, depthWrite: false }));
    mesh.rotation.set(-Math.PI / 2 + tilt, 0, (h % 360) * Math.PI / 180);
    // v1.9.15: turret roof blast marks train with the turret (see
    // _dmgDecal) — never a floating slab at the vacated home yaw.
    const tDef = opts.turretIdx !== undefined && this.turretDefs ? this.turretDefs[opts.turretIdx] : null;
    const tParent = tDef && tDef.train ? tDef.train : null;
    const tSt = opts.turretIdx !== undefined ? HB_TURRET_STATIONS[opts.turretIdx] : null;
    mesh.position.set(lx, ly, tParent && tSt ? lz - tSt.z : lz);
    mesh.name = 'dmgBlast';
    mesh.userData.dmgKey = zoneKey + ':blast'; // v1.9.13 E
    (tParent || this.group).add(mesh);
    list.push(mesh);
    while (list.length > 3) { const old = list.shift(); if (old.parent) old.parent.remove(old); old.geometry.dispose(); old.material.dispose(); }
  }
  // v1.9.12: travelling-front scorch trail as flat deck decals.
  // One irregular blotch (14 m across, so consecutive marks 10 m
  // apart overlap into a continuous charred trail rather than a
  // dotted line), lying on the deck at the local slope, capped at
  // 20 FIFO like the sprite trail it replaces. Because it is a
  // MESH in the ship group, fragment clones clip it to their own
  // segment — the trail can only ever render on solid deck.
  _frontScorch(lx, lz) {
    // v1.9.13 Workstream E: trail marks on solid deck only — the
    // front is clamped in the fire loop, and the mark itself is
    // centre-clamped + fit-shrunk here as the second line, so the
    // dotted trail can never march off the taper over the sea.
    lz = Math.max(-163, Math.min(163, lz));
    lx = clampSolidLx(lx, lz, 3);
    const size = 14 * dmgFitScale(lx, lz, 7, 7, 0);
    const h = _dmgHash('front:' + Math.round(lx) + ':' + Math.round(lz) + ':' + this.scorches.length);
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(size, size),
      new THREE.MeshBasicMaterial({ color: 0x070707, map: dmgAtlas().blotch, transparent: true, opacity: 0.55, depthWrite: false }));
    mesh.rotation.set(-Math.PI / 2 + this._deckTilt(lz), 0, (h % 360) * Math.PI / 180);
    mesh.position.set(lx, this.deckYAt(lz) + 0.6, lz);
    mesh.name = 'frontScorch';
    mesh.userData.dmgKey = 'front'; // v1.9.13 E
    this.group.add(mesh);
    this.scorches.push(mesh);
    while (this.scorches.length > 20) {
      const s = this.scorches.shift();
      if (s.parent) s.parent.remove(s);
      s.geometry.dispose(); s.material.dispose();
    }
  }
  _dmgScorchMeshes(pred) {
    const mat = new THREE.MeshStandardMaterial({ color: 0x2a2a2e, roughness: 1, metalness: 0.1 });
    this.group.traverse(o => { if (o.isMesh && pred(o)) { o.material = mat; o.visible = true; } });
  }
  _updateDamageVisuals(ctx) {
    if (!this.group || this.state === 'gone' || this.state === 'rested') return;
    this._dmgDecals = this._dmgDecals || {};
    this._dmgBand = this._dmgBand || {};
    this._dmgApplied = this._dmgApplied || {};
    this._dmgTier = this._dmgTier || {};
    const isIslandMesh = (o) => o.isMesh && (o.name.startsWith('island_') || o.name === 'islandCoaming' || o.name === 'islandBridgeWindows' ||
      o.name === 'islandMast' || o.name === 'islandRadar' || o.name === 'islandNavPort' || o.name === 'islandNavStbd' ||
      o.name === 'islandAntenna' || o.name === 'islandPanelLine');
    const isBridgeWindow = (o) => o.isMesh && /bridge.?windows/i.test(o.name || '');
    // Hull zones — anchor from the established zoneAnchors (deck at
    // midships, since the deck zone IS the deck).
    const anchor = {};
    for (const a of this.zoneAnchors) anchor[a.zone] = a;
    anchor.deck = { zone: 'deck', lx: 0, lz: 0 };
    for (const zk of Object.keys(this.zones)) {
      const z = this.zones[zk];
      const band = this._dmgBandFor(z.hp / z.max);
      const key = 'zone:' + zk;
      if (this._dmgBand[key] === band) continue;
      this._dmgBand[key] = band;
      const a = anchor[zk] || { lx: 0, lz: 0 };
      // v1.9.6: band-3 radius bump, hull zones 30 -> 36 m (the
      // magazine/reactor x1.2 multiplier still applies on top).
      const radius = [0, 12, 20, 36][band] * (zk === 'magazine' || zk === 'reactor' ? 1.2 : 1);
      if (band === 0) this._dmgClearDecal(key);
      else {
        this._dmgDecal(key, a.lx, this.deckYAt(a.lz) + 0.6, a.lz, radius, band);
        if (band === 3) this._dmgDecal(key + ':tear', a.lx + radius * 0.5, this.deckYAt(a.lz) + 0.6, a.lz + radius * 0.4, radius * 0.6, 2);
      }
      // v1.9.6 §1h: one signature feature per zone per band.
      // Bridge band 2: the island/tower scorches — but NOT the
      // windows, which get their own dim (same emissive path as the
      // dead-bridge kill, so the two cannot fight) plus the crack
      // decal and the mast/antenna lean.
      if (zk === 'bridge' && band >= 2 && !this._dmgApplied[key]) {
        this._dmgApplied[key] = true;
        this._dmgScorchMeshes(o => isIslandMesh(o) && !isBridgeWindow(o));
        this._setBridgeWindowsDim(0.12);
        this._dmgBridgeCrack();
        this._dmgMastLean();
      }
      // Bridge band 3: one window pane gone, one antenna gone.
      if (zk === 'bridge' && band >= 3 && !this._dmgApplied[key + ':b3']) {
        this._dmgApplied[key + ':b3'] = true;
        this._hideBridgeWindow();
        this._hideOneAntenna();
      }
      // Reactor band 2: steady pale-blue glow + pale steam fan.
      if (zk === 'reactor' && band >= 2 && !this._dmgApplied[key + ':glow']) {
        this._dmgApplied[key + ':glow'] = true;
        this._dmgReactorGlow(a);
      }
      // Magazine band 3: crater rim (ring) around the starburst.
      if (zk === 'magazine' && band === 3 && !this._dmgApplied[key + ':rim']) {
        this._dmgApplied[key + ':rim'] = true;
        this._dmgDecal(key + ':rim', a.lx, this.deckYAt(a.lz) + 0.6, a.lz, radius * 1.15, 3, { shape: 'ring' });
      }
      // Streak / smoke fan, one per zone at band >= 2 (§1b).
      if (band >= 2 && !this._dmgApplied[key + ':streak']) {
        this._dmgApplied[key + ':streak'] = true;
        this._dmgStreakFor(zk, a);
      }
      // Oil near the engines at band 3.
      if (zk === 'engines' && band >= 3 && !this._dmgApplied[key + ':oil']) {
        this._dmgApplied[key + ':oil'] = true;
        this._dmgOil(a.lx, a.lz, 12);
      }
    }
    // Lift pods — anchor at the pod, decal on the deck beneath it.
    for (let i = 0; i < this.pods.length; i++) {
      const pod = this.pods[i];
      const band = pod.alive ? this._dmgBandFor(pod.hp / 100) : 3;
      const key = 'pod:' + i;
      if (this._dmgBand[key] === band) continue;
      this._dmgBand[key] = band;
      const radius = [0, 12, 18, 24][band];
      if (band === 0) this._dmgClearDecal(key);
      else this._dmgDecal(key, pod.local.x, this.deckYAt(pod.local.z) + 0.6, pod.local.z, radius, band);
      // Band 2+: the pod housing itself scorches (dead pods go full
      // husk in _killPodVisual; this is the damaged-but-alive state),
      // plus the ragged rotor + slight tilt (§1h pod signature).
      if (band >= 2 && pod.alive && !this._dmgApplied[key]) {
        this._dmgApplied[key] = true;
        const names = new Set();
        for (const m of pod.meshes) m.traverse(o => { if (o.isMesh) names.add(o.name); });
        this._dmgScorchMeshes(o => o.isMesh && names.has(o.name));
        this._dmgPodRotor(i, pod);
      }
      if (band >= 2 && !this._dmgApplied[key + ':streak']) {
        this._dmgApplied[key + ':streak'] = true;
        this._dmgStreakFor('pod:' + i, { lx: pod.local.x, lz: pod.local.z });
      }
      if (band === 3 && !this._dmgApplied[key + ':oil']) {
        this._dmgApplied[key + ':oil'] = true;
        this._dmgOil(pod.local.x, pod.local.z, 10);
      }
    }
    // BB turrets — roof scorch from band 1 (starburst at band 2+,
    // §1h); band 2+: the turret lists on its train and the TWO outer
    // barrels bend opposite ways, and the barrels AND the housing
    // scorch. (RailgunSystem writes only train.rotation.y and
    // elevGroup.rotation.x, so a train roll and a barrel-mesh tilt
    // survive training; dead turrets go full husk in
    // _killTurretVisual.) Roof decals are flat (tilt 0) — the roof
    // is level, not sloped like the deck.
    if (this.shipType === 'helibattleship' && this.turrets) {
      for (let ti = 0; ti < this.turrets.length; ti++) {
        const t = this.turrets[ti];
        const band = t.dead ? 3 : this._dmgBandFor(t.hp / t.max);
        const key = 'turret:' + ti;
        if (this._dmgBand[key] === band) continue;
        this._dmgBand[key] = band;
        const st = HB_TURRET_STATIONS[ti];
        if (!st) continue;
        const radius = [0, 9, 12, 15][band];
        if (band === 0) this._dmgClearDecal(key);
        else this._dmgDecal(key, 0, st.barrelY + 2.95, st.z, radius, band, { tilt: 0, roofHalf: { x: 9.5, z: 9 }, turretIdx: ti });
        if (band >= 2 && !this._dmgApplied[key]) {
          this._dmgApplied[key] = true;
          const def = this.turretDefs && this.turretDefs[ti];
          if (def) {
            if (def.train) def.train.rotation.z = 0.05; // housing lists
            // Bend the two outer guns outward + droop. v1.9.15:
            // the old bend set rotation.z = ±0.35 on the barrel
            // mesh alone — 20° about the barrel's own origin
            // mid-length, so the barrel swung out of its mantlet
            // and detached from its rail and muzzle, which stayed
            // straight (a floating part at the turret). Now the
            // whole gun (barrel + rail + muzzle) rotates together
            // about its mantlet pivot in elev-local space, splay
            // 0.10 rad + droop 0.06 rad: the muzzle moves ~2 m,
            // the breech stays seated in the mantlet. The muzzle
            // mesh origin sits on the gun axis (x = ±4.2 outer,
            // z = ∓25.69 fwd/aft); barrel/rail origins do not
            // (aft pair origins sit near the centreline with the
            // geometry offset), so the axis and direction come
            // from the muzzle.
            const guns = new Map();
            def.elevGroup.traverse(o => {
              const m = o.isMesh && /_(barrel|rail|muzzle)_(\d)$/.exec(o.name || '');
              if (!m) return;
              if (!guns.has(m[2])) guns.set(m[2], []);
              guns.get(m[2]).push(o);
            });
            for (const parts of guns.values()) {
              const muzzle = parts.find(o => /_muzzle_\d$/.test(o.name));
              if (!muzzle || Math.abs(muzzle.position.x) < 1) continue; // outer guns only
              const dirZ = Math.sign(muzzle.position.z); // -1 fwd pair, +1 aft pair
              const pivot = new THREE.Vector3(muzzle.position.x, 0, dirZ * 6.5); // mantlet face, elev-local
              const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(
                dirZ * 0.06, Math.sign(muzzle.position.x) * dirZ * 0.10, 0, 'YXZ'));
              for (const o of parts) {
                o.position.sub(pivot).applyQuaternion(q).add(pivot);
                o.quaternion.premultiply(q);
              }
            }
            // Scorch the barrels AND the housing paint (v1.9.4
            // scorched barrels only).
            const scorchNames = new Set();
            def.train.traverse(o => {
              if (!o.isMesh || !o.name || !o.name.startsWith(st.name)) return;
              if (/_(barrel|rail|muzzle)_\d$/.test(o.name) || /_(housing|glacis|roof|detail)$/.test(o.name)) scorchNames.add(o.name);
            });
            this._dmgScorchMeshes(o => o.isMesh && scorchNames.has(o.name));
          }
        }
      }
    }
  }
  // v1.9.6 §1b: a streak / smoke fan / oil drip — one flat atlas
  // plane trailing from an anchor in a heading-relative direction.
  // rot is the in-plane angle from stern (+z): the fan texture points
  // toward canvas bottom = plane -Y = +z at rot 0 (axis sign verified
  // on a rendered frame, not trusted from the design doc). The fan
  // occupies the aft half of the plane, so the plane is 2x the visible
  // length and centred on the anchor — the streak starts at the anchor
  // and runs `len` in the rot direction. Stored under key so it
  // rebuilds on band change and clips into fragments like any decal.
  _dmgStreak(key, lx, lz, len, width, color, opacity, rot, shape) {
    // v1.9.13 Workstream E: a sternward streak stays on the deck
    // strip for its whole run. Pod streaks anchored at the pod
    // (lx +-54/62) used to trail 80 m of fan through empty air
    // beside the hull; the staining now runs on the deck beside
    // the pod. Sideways oil drips (rot ~90 deg) keep the caller's
    // own edge clamp in _dmgOil.
    if (Math.abs(rot) < 1) {
      len = Math.min(len, (165 - lz) / 2);
      if (len < 4) return;
      const wMin = Math.min(Math.min(solidHalfWidthAt(lz), 40),
        Math.min(solidHalfWidthAt(lz + len), 40),
        Math.min(solidHalfWidthAt(Math.min(165, lz + 2 * len)), 40));
      const bound = Math.max(0, wMin - width / 2 - 1);
      lx = Math.max(-bound, Math.min(bound, lx));
    }
    this._dmgDecals[key] = this._dmgDecals[key] || [];
    const tex = dmgAtlas()[shape || 'streakFan'] || dmgAtlas().streakFan;
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(width, len * 2),
      new THREE.MeshBasicMaterial({ color, map: tex, transparent: true, opacity, depthWrite: false }));
    // The plane's long axis is its local Y, which maps to carrier
    // +Z (stern) after the -90° X rotation — so the streak must be
    // CENTRED one len toward +z from its anchor to trail from the
    // anchor toward the stern. Centring it on the anchor (the
    // original code) put half the smear toward the bow. The in-plane
    // rot skews the trail sideways by the list offset, so the centre
    // moves along the plane's own -Y world direction (sin rot, 0,
    // cos rot) — the same direction the fan texture points. The
    // oil drip reuses this with rot ±90° (trail toward the deck
    // edge), so the same offset applies there.
    const offX = Math.sin(rot) * len, offZ = Math.cos(rot) * len;
    const cx = lx + offX, cz = lz + offZ;
    mesh.rotation.set(-Math.PI / 2 + this._deckTilt(cz), 0, rot);
    mesh.position.set(cx, this.deckYAt(cz) + 0.65, cz);
    mesh.name = 'dmgStreak';
    mesh.userData.dmgKey = key; // v1.9.13 E
    this.group.add(mesh);
    this._dmgDecals[key].push(mesh);
  }
  // One streak per zone at band >= 2 (§1b, capped). Trails toward the
  // stern (+z) from the zone anchor, plus the list offset — the same
  // vent side the fire loop uses (sign of this.list). The bridge fan
  // is offset clear of the island/tower (a flat plane at the island
  // centre would sit inside the superstructure); the BB reactor/deck
  // anchors sit under the centreline tower, so they shift starboard
  // onto open deck. Length is clamped to the remaining deck.
  _dmgStreakFor(zk, a) {
    let lx = a.lx, lz = a.lz;
    let len = 40, width = 6, color = 0x070707, opacity = 0.3;
    if (zk === 'bridge') { lx = a.lx - 18; len = 45; width = 12; opacity = 0.2; }
    else if (zk === 'reactor') { color = 0x9aa4a8; opacity = 0.2; len = 30; } // pale steam staining, not black
    else if (zk === 'engines') { color = 0x14100c; len = 34; }
    if (this.shipType === 'helibattleship' && (zk === 'reactor' || zk === 'deck')) lx = 16;
    // The streak now spans lz .. lz + 2*len (trailing from the
    // anchor toward the stern), so the clamp is on the half-length.
    len = Math.min(len, (this.deckHalfZ - lz - 2) / 2);
    if (len < 12) return;
    const rot = Math.abs(this.list || 0) > 0.08 ? Math.atan2(Math.sign(this.list) * 12, 40) : 0;
    this._dmgStreak('zone:' + zk + ':streak', lx, lz, len, width, color, opacity, rot, 'streakFan');
  }
  // Oil/fuel stain near a dead pod or the engines at band 3 (§1b): a
  // dark brown-grey blotch plus a drip trail toward the nearest deck
  // edge (pods sit outboard of the deck edge, so they get no drip).
  _dmgOil(lx, lz, r) {
    const key = 'oil:' + lx.toFixed(0) + ':' + lz.toFixed(0);
    this._dmgDecal(key, lx, this.deckYAt(lz) + 0.6, lz, r, 2, { shape: 'blotch', color: 0x14100c, opacityMul: 0.5 });
    const edge = deckHalfWidthAt(lz) - Math.abs(lx);
    // The drip spans lx .. lx + 2*dripLen toward the edge, so the
    // clamp is on the half-length — the old full-length clamp let
    // the drip overshoot the deck edge and float in the air.
    const dripLen = Math.max(0, Math.min(9, (edge - 2) / 2));
    if (dripLen >= 3) {
      const dir = lx >= 0 ? 1 : -1;
      this._dmgStreak(key + ':drip', lx, lz, dripLen, 3, 0x14100c, 0.3, dir * Math.PI / 2, 'streakFan');
    }
  }
  // Reactor signature (§1h): a steady pale-blue glow patch at the
  // reactor anchor at band 2+ — the reactor never reads as just
  // another fire. Additive, low opacity; it is a decal mesh, so it
  // clips into fragments like the scorch around it.
  _dmgReactorGlow(a) {
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(32, 32),
      new THREE.MeshBasicMaterial({ color: 0xbfd8ff, map: dmgAtlas().ring, transparent: true, opacity: 0.3, blending: THREE.AdditiveBlending, depthWrite: false }));
    mesh.rotation.set(-Math.PI / 2 + this._deckTilt(a.lz), 0, 0);
    mesh.position.set(a.lx, this.deckYAt(a.lz) + 0.65, a.lz);
    mesh.scale.setScalar(dmgFitScale(a.lx, a.lz, 16, 16, 0)); // v1.9.13 E: glow stays on solid deck
    mesh.name = 'dmgGlow';
    mesh.userData.dmgKey = 'zone:reactor:glow'; // v1.9.13 E
    this.group.add(mesh);
    this._dmgDecals['zone:reactor:glow'] = [mesh];
  }
  // Bridge windows: the meshes whose name matches /bridge.?windows/i
  // — 'islandBridgeWindows' on the heli, 'island_bridge_windows' on
  // the BB (a vertical plate on the tower's front face).
  _bridgeWindowMeshes() {
    const out = [];
    this.group.traverse(o => { if (o.isMesh && /bridge.?windows/i.test(o.name || '')) out.push(o); });
    return out;
  }
  // Bridge signature (§1h): dim the windows' emissive at band 2+ —
  // the SAME code path as the dead-bridge kill (_killIslandLights
  // sets emissiveIntensity 0 on the same _islandLights objects), so
  // band-2 dimming and death-zeroing can never fight. The colour goes
  // to dark smoked glass (the island around the windows is already
  // scorched to 0x2a2a2e; the glass stays distinct from it).
  _setBridgeWindowsDim(v) {
    for (const m of this._islandLights || []) {
      if (!/bridge.?windows/i.test(m.name || '')) continue;
      if (m.material) {
        if (m.material.emissiveIntensity !== undefined) m.material.emissiveIntensity = v;
        if (m.material.color) m.material.color.setHex(0x1e1a16);
      }
    }
  }
  // Bridge signature (§1h): a spiderweb crack decal across the window
  // band. Placed from the windows mesh's own carrier-local bbox, so
  // it fits both the heli's tilted window band and the BB's vertical
  // tower face. Stays on the island face at band 3 when the pane hides.
  _dmgBridgeCrack() {
    const wins = this._bridgeWindowMeshes();
    if (!wins.length) return;
    const win = wins[0];
    if (!win.geometry) return;
    if (!win.geometry.boundingBox) win.geometry.computeBoundingBox();
    this.group.updateMatrixWorld(true);
    const bb = win.geometry.boundingBox.clone().applyMatrix4(win.matrixWorld);
    const inv = new THREE.Matrix4().copy(this.group.matrixWorld).invert();
    const pts = [];
    for (const cx of [bb.min.x, bb.max.x]) for (const cy of [bb.min.y, bb.max.y]) for (const cz of [bb.min.z, bb.max.z])
      pts.push(new THREE.Vector3(cx, cy, cz).applyMatrix4(inv));
    const mn = [1e9, 1e9, 1e9], mx = [-1e9, -1e9, -1e9];
    for (const p of pts) for (let i = 0; i < 3; i++) { mn[i] = Math.min(mn[i], p.getComponent(i)); mx[i] = Math.max(mx[i], p.getComponent(i)); }
    const cx = (mn[0] + mx[0]) / 2, cy = (mn[1] + mx[1]) / 2, cz = (mn[2] + mx[2]) / 2;
    let mesh;
    if (this.shipType === 'helibattleship') {
      // Vertical plate on the tower front face (facing bow, -z).
      mesh = new THREE.Mesh(new THREE.PlaneGeometry((mx[0] - mn[0]) + 0.5, (mx[1] - mn[1]) + 0.6),
        new THREE.MeshBasicMaterial({ color: 0x0a0a0a, map: dmgAtlas().crack, transparent: true, opacity: 0.85, depthWrite: false }));
      mesh.rotation.y = Math.PI;
      mesh.position.set(cx, cy, mn[2] - 0.15);
    } else {
      // Tilted band lying on the island ramp — same tilt as the windows.
      mesh = new THREE.Mesh(new THREE.PlaneGeometry((mx[0] - mn[0]) + 0.5, (mx[2] - mn[2]) + 0.6),
        new THREE.MeshBasicMaterial({ color: 0x0a0a0a, map: dmgAtlas().crack, transparent: true, opacity: 0.85, depthWrite: false }));
      mesh.rotation.x = win.rotation.x;
      const n = new THREE.Vector3(0, Math.cos(win.rotation.x), Math.sin(win.rotation.x));
      mesh.position.set(cx + n.x * 0.3, cy + n.y * 0.3, cz + n.z * 0.3);
    }
    mesh.name = 'dmgCrack';
    mesh.userData.dmgKey = 'zone:bridge:crack'; // v1.9.13 E: leaves with the island
    this.group.add(mesh);
    this._dmgDecals['zone:bridge:crack'] = [mesh];
  }
  // Bridge band 3: one window pane gone (the single window-band mesh).
  _hideBridgeWindow() {
    for (const w of this._bridgeWindowMeshes()) w.visible = false;
  }
  // Lean a mesh about its own base point (rotation + position write,
  // so the base stays planted instead of swinging). Returns the lean
  // matrix and the base point so attached furniture (radar, dishes)
  // can be moved with the same pivot. Rotation is composed onto the
  // mesh's existing rotation, not assumed to be zero.
  _leanMeshAboutBase(mesh, angle, axis = 'z') {
    if (!mesh || !mesh.geometry) return null;
    if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
    const bb = mesh.geometry.boundingBox;
    const B = new THREE.Vector3((bb.min.x + bb.max.x) / 2, bb.min.y, (bb.min.z + bb.max.z) / 2);
    const E0 = new THREE.Matrix4().makeRotationFromEuler(mesh.rotation);
    const EB = B.clone().applyMatrix4(E0);
    const e = new THREE.Euler(0, 0, 0);
    if (axis === 'z') e.z = angle; else e.x = angle;
    const RL = new THREE.Matrix4().makeRotationFromEuler(e);
    const P0 = mesh.position.clone();
    const base = P0.clone().add(EB);
    mesh.position.copy(P0.clone().add(EB).sub(EB.clone().applyMatrix4(RL)));
    mesh.rotation.setFromRotationMatrix(new THREE.Matrix4().multiplyMatrices(RL, E0));
    return { RL, base };
  }
  // Move a mesh's position with a lean pivot (furniture on a leaning
  // mast: the radar bar, the mast dishes). Position only — the fitting
  // itself is not rotated.
  _moveWithLean(mesh, lean) {
    if (!mesh || !lean) return;
    mesh.position.copy(lean.base.clone().add(mesh.position.clone().sub(lean.base).applyMatrix4(lean.RL)));
  }
  // Bent/missing antennae + mast lean (§1d-ii, §1h): rotation writes
  // only, zero new objects. Bridge band 2+: the mast leans 15 deg
  // (<= 20 deg, verified on a frame not to lean through another mesh)
  // with its radar following the lean, and one antenna leans 18 deg.
  // Verified first: nothing else writes these rotations per frame —
  // the radar spin writes only rotation.y (L~7348), the mast and
  // antennae are never written elsewhere, so the lean survives.
  // Heli: islandMast + islandRadar + one islandAntenna. BB (GLB
  // tower): island_foremast (+ mast platform/radar/dish) and
  // island_mainmast (+ its radar).
  _dmgMastLean() {
    const byName = {};
    const antennae = [];
    this.group.traverse(o => {
      if (!o.isMesh && o.name !== 'islandRadar') return;
      if (o.name === 'islandAntenna') antennae.push(o);
      else if (o.name && !byName[o.name]) byName[o.name] = o;
    });
    if (this.shipType === 'helibattleship') {
      const fore = this._leanMeshAboutBase(byName['island_foremast'], 0.26, 'z');
      for (const n of ['island_mast_platform', 'island_mast_radar', 'island_mast_dish']) this._moveWithLean(byName[n], fore);
      const main = this._leanMeshAboutBase(byName['island_mainmast'], 0.26, 'z');
      this._moveWithLean(byName['island_mainmast_radar'], main);
    } else {
      const mast = this._leanMeshAboutBase(byName['islandMast'], 0.26, 'z');
      if (this.radar && mast) {
        // The radar bar rides the leaned mast top: same pivot move,
        // and the same lean on its own rotation (the spin keeps
        // writing rotation.y, which composes with the lean).
        this._moveWithLean(this.radar, mast);
        this.radar.rotation.z = 0.26;
      }
      antennae.sort((a, b) => a.position.z - b.position.z);
      if (antennae[0]) this._leanMeshAboutBase(antennae[0], 0.31, 'z');
    }
  }
  // Bridge band 3: one antenna gone. Heli: the second (taller, aft)
  // whip. BB: the mainmast radar — the small mast-top fitting.
  _hideOneAntenna() {
    if (this.shipType === 'helibattleship') {
      let radar = null;
      this.group.traverse(o => { if (o.isMesh && o.name === 'island_mainmast_radar') radar = o; });
      if (radar) radar.visible = false;
      return;
    }
    const antennae = [];
    this.group.traverse(o => { if (o.isMesh && o.name === 'islandAntenna') antennae.push(o); });
    antennae.sort((a, b) => a.position.z - b.position.z);
    if (antennae[1]) antennae[1].visible = false;
  }
  // Pod signature (§1h): ragged rotor + slight tilt, visual only —
  // lift numbers untouched. The blur disc's material is per-carrier
  // (cloned at construction), so the ragged atlas map is safe to set
  // here; its opacity keeps following spool per frame. The tilt is
  // stored on the pod and applied as the BASELINE in the per-frame
  // rotor update (the wobble shudder rides on top of it, and the
  // wobble reset restores the tilt instead of 0) — the per-frame code
  // writes rotorSpin.rotation.x/z every frame, so a one-time tilt
  // there would be overwritten. The blur-disc group (rotorAsm_i) is
  // never written per frame, so it takes the same tilt directly.
  // Tilt is 4 deg (0.07 rad): a 19 m fan rim moves ~1.3 m, inside the
  // duct (fan mid-duct, cap 1.8 m below, lip 2.5 m below) — verified
  // on a side frame.
  _dmgPodRotor(i, pod) {
    if (pod.blur && pod.blur.material) {
      pod.blur.material.map = dmgAtlas().ragged;
      pod.blur.material.needsUpdate = true;
    }
    const a = _dmgHash('pod:' + i + ':tilt');
    const mag = 0.07;
    pod.dmgTiltX = mag * Math.cos(a);
    pod.dmgTiltZ = mag * Math.sin(a);
    const asm = pod.blur && pod.blur.parent;
    if (asm) { asm.rotation.x = pod.dmgTiltX; asm.rotation.z = pod.dmgTiltZ; }
  }
  // v1.6.0 duplicates fix (B): hide an assembly's meshes inside every
  // piece — held or already released — whose segment contains it (d
  // units, x for the longitudinal side). A tear-off hides the originals
  // on the intact group; without this, a piece that already carries the
  // island/pod (the whole group is cloned at separation) would show it
  // a second time alongside the tear-off piece. The D4 case: a segment
  // that released before the tear-off fired (tear-offs run at
  // releaseStart+0.1..0.8, segments release in a staggered order).
  // Assembly pieces themselves are skipped (their segLo/segHi are
  // local, not d-units, and they ARE the assembly).
  // v1.6.7 partition fix (F3): a torn-off assembly is hidden in EVERY
  // hull section, not just the one containing its d-centre. The old
  // centre test missed assemblies whose box straddles a cut — the
  // island spans d -99..-46 across the -75.5 cut (15,341 m^3 rendered
  // twice) and a pod's inboard root reaches into the neighbouring
  // section (2,640 m^3). Hiding by name in all sections is safe: the
  // clip planes already remove these meshes wherever they do not
  // belong, so the hide only bites where the mesh would render.
  _hideAssemblyInPieces(x, pred) {
    for (const p of this.pieces) {
      if (p.assembly) continue;
      if (p.segKind === 'longPort' && x >= 0) continue;
      if (p.segKind === 'longStbd' && x < 0) continue;
      p.group.traverse(o => { if (pred(o)) o.visible = false; });
    }
  }
  // v1.5.0 D4/D5/D3/D7: spawn a detached assembly as its own tumbling
  // rigid body with a small collision proxy (see collisions.js
  // pieceBody — assembly pieces carry halfBeamOverride/halfHOverride
  // and massFrac/areaFrac/dragK, so the always-solid rule and the
  // re-derived fall model both cover them). The proxy is a simple
  // mesh, not a full-ship clone — an island/pod/strip is a small
  // fraction of 120,000 t, so it tumbles faster and decelerates
  // faster in air than a hull section.
  // v1.9.13 Workstream E: when an assembly tears off, its damage
  // marks go with it. Decals are carrier-group meshes, so without
  // this a torn-off turret's roof starburst (at roof height) or a
  // pod's duct scorch stayed behind in the hull clone, floating
  // over the vacated station on every fragment. Marks are tagged
  // userData.dmgKey at creation; clear them from the intact group
  // and hide the clones already inside pieces / flex halves.
  _dmgClearAssembly(kind, podIdx) {
    const keys = new Set();
    if (kind === 'pod' && podIdx !== undefined) {
      keys.add('pod:' + podIdx); keys.add('pod:' + podIdx + ':blast');
      const pod = this.pods[podIdx];
      if (pod) keys.add('oil:' + pod.local.x.toFixed(0) + ':' + pod.local.z.toFixed(0));
    } else if (kind === 'turret' && podIdx !== undefined) {
      keys.add('turret:' + podIdx); keys.add('turret:' + podIdx + ':blast');
    } else if (kind === 'island') {
      keys.add('zone:bridge:crack');
    }
    if (!keys.size) return;
    for (const k of keys) this._dmgClearDecal(k);
    if (this._dmgBlast) {
      for (const zk of Object.keys(this._dmgBlast)) {
        if (!keys.has(zk + ':blast')) continue;
        for (const m of this._dmgBlast[zk]) {
          if (m.parent) m.parent.remove(m);
          m.geometry.dispose(); m.material.dispose();
        }
        this._dmgBlast[zk] = [];
      }
    }
    const hide = (root) => root && root.traverse(o => {
      if (o.userData && keys.has(o.userData.dmgKey)) o.visible = false;
    });
    for (const pc of this.pieces || []) if (!pc.assembly) hide(pc.group);
    if (this._flexGroups) { hide(this._flexGroups.fore.group); hide(this._flexGroups.aft.group); }
  }
  _spawnAssemblyPiece(ctx, kind, podIdx, worldPos, worldRot, salt, opts) {
    // v1.6.7 partition fix (F6): the island is ONE assembly and each pod
    // is one — they spawn at most once per carrier. Three paths can spawn
    // the island (breakup tearoff, pulverised-segment burst, fall tearoff)
    // and their guards are order-dependent: the fall path has no
    // visibility guard at all, so a carrier whose island tore off in the
    // breakup spawned it again in the fall (and again in a second core
    // breakup) — partition probe run 2, crippled case: three island
    // pieces, boxes overlapping by 34,684 / 34,684 / 129,387 m^3.
    if (kind === 'island' && this.pieces.some(p => p.assembly === 'island')) return undefined;
    if (kind === 'pod' && podIdx !== undefined && this.pieces.some(p => p.assembly === 'pod' && p.podIdx === podIdx)) return undefined;
    if (kind === 'turret' && podIdx !== undefined && this.pieces.some(p => p.assembly === 'turret' && p.podIdx === podIdx)) return undefined; // v1.9.0: one piece per turret
    this._dmgClearAssembly(kind, podIdx); // v1.9.13 E: marks leave with the assembly
    const plan = this._breakPlan;
    // v1.6.0 V7: per-kind seed salt — the old fixed seed made every
    // pulverised remnant (and every peel strip) spawn as an identical
    // coincident cluster. `salt` is the remnant/strip index; the kind
    // base keeps island/pod/strip/remnant streams apart even when the
    // pod index coincides (an island and pod 0 used to share a seed).
    const kindSalt = kind === 'island' ? 900 : kind === 'deck' ? 800 : kind === 'strip' ? 600 : kind === 'remnant' ? 700 : kind === 'turret' ? 950 : 500; // v1.9.0: turret stream
    const rng = mulberry32(fracSeed(this._brkSeed, kindSalt + (podIdx || 0) + (salt || 0) * 37, this.lastHit ? this.lastHit.lz : 0));
    const g = new THREE.Group();
    let segLen = 30, massFrac = 0.01, areaFrac = 0.4, dragK = 1;
    let halfBeam = 12, halfH = 12, spinMesh = null, spinRate = 0;
    let sliceClipMats = null; // v1.6.5: the deck slice's clip materials (assigned to the piece below)
    let fieldShift = null; // v1.7.3: the deck slice's recentering (clone.position) — carrier-local -> piece-local offset, for _fieldOffsets
    let spawnYShift = 0; // v1.9.14.1: deck-slice origin shift so its deck spawns coplanar with the ship deck (no 14 m pop)
    let srcRegion = null; // v1.6.7 partition audit: the carrier-local source region this piece claims (set per kind below)
    // v1.6.0 V11/D4: clone a mesh into the piece group from its
    // carrier-local transform (robust to nesting — the mesh's matrix
    // relative to the carrier group, decomposed). Materials are cloned
    // with clipping planes nulled, so a parent's breakup clip never
    // slices the detached piece.
    const _m4 = new THREE.Matrix4(), _q = new THREE.Quaternion(), _s = new THREE.Vector3(), _p = new THREE.Vector3();
    const cloneIntoPiece = (src, centre) => {
      const clone = src.clone();
      clone.traverse(o => { if (o.isMesh) { o.material = o.material.clone(); o.material.clippingPlanes = null; } });
      this.group.updateMatrixWorld(true);
      const invM = new THREE.Matrix4().copy(this.group.matrixWorld).invert();
      _m4.copy(src.matrixWorld).premultiply(invM).decompose(_p, _q, _s);
      clone.position.set(_p.x - centre.x, _p.y - centre.y, _p.z - centre.z);
      clone.quaternion.copy(_q);
      clone.scale.copy(_s);
      clone.visible = src.visible !== false; // v1.9.14.1: hidden detail (band-3 window/antenna) stays hidden on the piece
      g.add(clone);
      return clone;
    };
    if (kind === 'island') {
      // Clone the ACTUAL island meshes (island_*, mast, radar, bridge
      // windows, nav, antenna, panel line), offset so the island
      // centre sits at the piece origin — the old 23×22×51 box + mast
      // + radar read as a crate, not the ship's island.
      const ib = plan && plan.islBox ? plan.islBox : this._islandBoxLocal();
      const ic = ib ? new THREE.Vector3((ib.min.x + ib.max.x) / 2, (ib.min.y + ib.max.y) / 2, (ib.min.z + ib.max.z) / 2) : new THREE.Vector3(20, 15, -72);
      const isIslandMesh = (o) => o.isMesh && (o.name.startsWith('island_') || o.name === 'islandCoaming' || o.name === 'islandBridgeWindows' ||
        o.name === 'islandMast' || o.name === 'islandRadar' || o.name === 'islandNavPort' || o.name === 'islandNavStbd' ||
        o.name === 'islandAntenna' || o.name === 'islandPanelLine');
      this.group.traverse(o => {
        if (isIslandMesh(o) || o.name === 'islandRadar') { // v1.9.14.1: radar is a Group with unnamed children — was left floating at the mast top
          cloneIntoPiece(o, ic);
          o.visible = false;
        }
      });
      // v1.6.0 duplicates fix (B): the island also lives in any piece
      // whose segment contains it — hide it there too.
      this._hideAssemblyInPieces(ic.x, (o) => isIslandMesh(o) || o.name === 'islandRadar' || (o.parent && o.parent.name === 'islandRadar'));
      segLen = 51; massFrac = 0.008; areaFrac = 0.34; dragK = 1; halfBeam = 12; halfH = 18;
      if (ib) srcRegion = { type: 'box', min: [ib.min.x, ib.min.y, ib.min.z], max: [ib.max.x, ib.max.y, ib.max.z] }; // v1.6.7 partition audit
    } else if (kind === 'pod') {
      const pod = this.pods[podIdx];
      // v1.9.14.1 (Nicholas: detached parts must not look different
      // in visual or size): the invented asmPodDuct proxy ring is
      // GONE. The piece now carries the pod's REAL duct housing —
      // the hull_* duct ring mesh centred on the pod (38x6x38 m)
      // plus its hull_pod_detail_rim_* lip — cloned and hidden on
      // the hull exactly like the fan. Before, the housing stayed
      // on the ship and a plain open cylinder left with the fan:
      // the detached pod looked different AND its housing was
      // duplicated in effect (real ring on hull + proxy ring away).
      if (pod) {
        const pc = new THREE.Vector3(pod.local.x, pod.local.y, pod.local.z);
        for (const m of pod.meshes) {
          const clone = cloneIntoPiece(m, pc);
          if (m.name.startsWith('rotorSpin_')) { spinMesh = clone; spinRate = 8; }
        }
        // Real duct housing + rim: hull meshes centred on the pod
        // with duct-sized footprint (the wide apron/sponson mesh
        // centred ~9 m inboard is hull structure and stays).
        this.group.updateMatrixWorld(true);
        const _invH = new THREE.Matrix4().copy(this.group.matrixWorld).invert();
        const housing = [];
        this.group.traverse(o => {
          if (!o.isMesh || !o.geometry || !o.name) return;
          if (!(o.name.startsWith('hull_') || o.name === 'hull_pod_detail_rim_' + podIdx)) return;
          if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
          const wb = o.geometry.boundingBox.clone()
            .applyMatrix4(new THREE.Matrix4().copy(_invH).multiply(o.matrixWorld));
          const c = wb.getCenter(new THREE.Vector3());
          const s = wb.getSize(new THREE.Vector3());
          if (Math.abs(c.x - pc.x) < 3 && Math.abs(c.z - pc.z) < 3 &&
              s.x > 30 && s.x < 46 && s.z > 30 && s.z < 46 && s.y < 10) housing.push(o);
        });
        for (const m of housing) { cloneIntoPiece(m, pc); m.visible = false; }
        pod._housingNames = housing.map(m => m.name);
        pod.alive = false; pod.meshes.forEach(m => { m.traverse(o => { o.visible = false; }); }); if (pod.rotorSpin) pod.rotorSpin.visible = false;
        // v1.6.7 partition audit: the pod's source box in carrier-local
        // coords (union of its meshes' GEOMETRY bboxes, relative
        // transform — v1.6.7 F6: the old world-AABB version inflated
        // under pitch/roll, like the island box). Traverse: pod.meshes
        // can hold a GROUP (rotorAsm_* blur-disc group) — a group has
        // no geometry of its own, so include its mesh descendants
        // instead of reading .geometry off the group (that threw).
        this.group.updateMatrixWorld(true);
        const _invM = new THREE.Matrix4().copy(this.group.matrixWorld).invert();
        const _pb = new THREE.Box3();
        for (const m of pod.meshes) {
          m.traverse(o => {
            if (!o.isMesh || !o.geometry) return;
            if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
            const _wb = o.geometry.boundingBox.clone();
            _wb.applyMatrix4(new THREE.Matrix4().copy(_invM).multiply(o.matrixWorld));
            _pb.union(_wb);
          });
        }
        if (!_pb.isEmpty()) srcRegion = { type: 'box', min: [_pb.min.x, _pb.min.y, _pb.min.z], max: [_pb.max.x, _pb.max.y, _pb.max.z] };
        // v1.6.0 duplicates fix (B): the pod also lives in any piece
        // whose segment contains it — hide it there too.
        // v1.6.7 F6b: collect DESCENDANT mesh names, not just pod.meshes'
        // own names — pod.meshes holds the rotorAsm_* GROUP, and the blur
        // disc (rotorBlur_i) is its child. The old flat map never named
        // the blur, so it leaked into hull sections (partition probe run
        // 4, pulverised case: rotorBlur_1/2/3 stray in piece-hull-29/74
        // while rotorSpin/podDuctCap hid correctly).
        const podNames = new Set();
        for (const m of pod.meshes) m.traverse(o => { if (o.isMesh && o.name) podNames.add(o.name); });
        if (pod.rotorSpin && pod.rotorSpin.name) podNames.add(pod.rotorSpin.name);
        for (const n of (pod._housingNames || [])) podNames.add(n); // v1.9.14.1: real duct housing leaves with the pod
        this._hideAssemblyInPieces(pod.local.x, (o) => o.isMesh && o.name && podNames.has(o.name));
      }
      segLen = 38; massFrac = 0.012; areaFrac = 0.44; dragK = 1.5; halfBeam = 19; halfH = 8;
    } else if (kind === 'turret') {
      // v1.9.0: a battleship turret leaves as its own assembly piece —
      // the real turret meshes (housing, glacis, roof, barrels, rails,
      // muzzles, detail) cloned from the carrier group and centred on
      // the turret's solid box, so the piece tumbles about its own
      // centre. v1.9.14.1 (Nicholas: detached parts identical in
      // visual and size): the plinth and barbette now leave WITH the
      // turret — excluding them made the detached turret 3.65 m
      // shorter than the turret on the ship and left its foundation
      // standing on the deck as a duplicate remnant. A turret is ~1,700 t
      // (massFrac 0.0125 of 136,000 t). The turret straddles the
      // centreline, so it is hidden in BOTH longitudinal halves — the
      // helper's side check would skip one half at x=0, so it is
      // called once per side.
      const ti = podIdx; // podIdx carries the turret index for this kind
      const st = HB_TURRET_STATIONS[ti];
      const box = HB_TURRET_SOLID[ti];
      const tc = new THREE.Vector3(0, (box.yLo + box.yHi) / 2, st.z);
      const isTurretMesh = (o) => o.isMesh && o.name && o.name.startsWith(st.name);
      this.group.traverse(o => {
        if (isTurretMesh(o)) { cloneIntoPiece(o, tc); o.visible = false; }
        if (o.name === 'hbChargeOrb') o.visible = false; // v1.9.14.1: charge orbs die with the turret, never float at the vacated muzzle
      });
      this._hideAssemblyInPieces(-1, (o) => isTurretMesh(o) || o.name === 'hbChargeOrb');
      this._hideAssemblyInPieces(1, (o) => isTurretMesh(o) || o.name === 'hbChargeOrb');
      segLen = 36; massFrac = 0.0125; areaFrac = 0.3; dragK = 1.2; halfBeam = 10; halfH = (box.yHi - box.yLo) / 2;
      srcRegion = { type: 'box', min: [-10, box.yLo, box.zLo], max: [10, box.yHi, box.zHi] }; // v1.6.7 partition audit
    } else if (kind === 'strip') {
      // v1.6.5: the flying strip is the same real deck slice as the
      // flap — the textured deck + markings on top of the dark steel
      // body. The piece group sits at the flap's world position with
      // the flap's world rotation, so the flap-local parts drop in
      // unchanged. The strip's region is recovered from the spawn
      // point's carrier-local position (the flap group sits at the
      // hinge edge, x=-12, z=stripZ).
      this.group.updateMatrixWorld(true);
      const local = this.group.worldToLocal(new THREE.Vector3(worldPos.x, worldPos.y, worldPos.z));
      const { parts, backing, box } = this._deckStripParts(local.z); // v1.6.7: box is the strip's source region
      srcRegion = { type: 'box', min: [box.min.x, box.min.y, box.min.z], max: [box.max.x, box.max.y, box.max.z] };
      for (const p of parts) {
        const mesh = new THREE.Mesh(p.geo, p.mat);
        mesh.name = 'asmStripDeck';
        g.add(mesh);
      }
      const body = new THREE.Mesh(new THREE.BoxGeometry(12, 2, 50), backing.mat);
      body.position.set(6, -1, 0);
      body.rotation.x = -Math.atan(backing.slope);
      body.name = 'asmStripBody';
      g.add(body);
      segLen = 50; massFrac = 0.002; areaFrac = 0.18; dragK = 3; halfBeam = 6; halfH = 2;
    } else { // 'deck' — v1.6.5: a real 44 m slice of the ship
      // (replaces the four invented boxes of v1.6.3, which read as
      // floating black cards with a white line). A clipped clone of
      // the carrier group — real deck with its runway markings, real
      // hull sides, real pod decks — capped with torn steel at both
      // cuts, exactly like a hull section. The island and the pod fans
      // leave as their own pieces, so they are hidden in the slice
      // (no part renders twice). A full 44 m section is ~13% of the
      // ship's mass, so massFrac is 0.13 (the old 0.03 was tuned for
      // the invented light slab; keeping it would make a 15,600 t
      // section drift down like a leaf) and halfH is the section's
      // real half-height.
      // v1.6.7 partition fix (F1): the slice length comes from the
      // caller — a remnant is a slice of its pulverised segment, so a
      // short segment yields a short remnant (never a fixed 44 m
      // overflowing the segment). srcRegion records the clamped span.
      const deckLen = (opts && opts.deckLen) || 44;
      const half = deckLen / 2;
      this.group.updateMatrixWorld(true);
      const local = this.group.worldToLocal(new THREE.Vector3(worldPos.x, worldPos.y, worldPos.z));
      const C = -local.z; // slice centre in d-units
      const lo = C - half, hi = C + half;
      const zLo = -hi, zHi = -lo; // carrier-local z range of the slice
      srcRegion = { type: 'seg', lo, hi, half: null, diagAngle: 0 }; // v1.6.7 partition audit
      // v1.6.5: group.userData.carrier points back at this Helicarrier —
      // a cycle that makes Object3D.clone() throw ("Converting circular
      // structure to JSON"). beginBreakup strips it before a real
      // breakup's clones, but the deck slice can also be built on a
      // live carrier (probes / future callers) — strip it for the
      // clone and restore it right after, so click-picking keeps working.
      const savedCarrierRef = this.group.userData.carrier;
      this.group.userData.carrier = undefined;
      const clone = this.group.clone(true);
      this.group.userData.carrier = savedCarrierRef;
      const overlays = [];
      // v1.9.12: strip sprites + fireGlow too — a sprite ignores the
      // slice clip planes and would float unclipped off the piece
      // (the black-orb leak). No sprite may ever enter a clone.
      clone.traverse(o => { if (o.isSprite || o.name === 'crackRibbon' || o.name === 'deckRipple' || o.name === 'peelStripGroup' || o.name === 'fireGlow') overlays.push(o); });
      for (const o of overlays) o.parent.remove(o);
      clone.updateMatrixWorld(true);
      const invM = new THREE.Matrix4().copy(this.group.matrixWorld).invert();
      // Drop meshes entirely outside the slice (they are clipped away
      // anyway — this only saves the clone cost).
      const outside = [];
      clone.traverse(o => {
        if (!o.isMesh) return;
        const bb = new THREE.Box3().setFromObject(o).applyMatrix4(invM);
        if (bb.max.z < zLo - 1 || bb.min.z > zHi + 1) outside.push(o);
      });
      for (const o of outside) o.parent.remove(o);
      clone.visible = true;
      clone.rotation.set(0, 0, 0); clone.scale.set(1, 1, 1); // v1.9.14.1: was double-rotated (carrier rotation baked in clone + piece group) — slab flipped/clipped wrong, caps ~120 m away
      // Centre the slice on the piece origin: the slice's z-centre is
      // d=C (so the clone's z offset is exactly C) and its vertical
      // centre is the mean of the two cut sections' centres (same
      // formula addTornPetals uses for the section centroid).
      const cyAt = (zc) => (this.deckYAt(zc) + 0.3 + (hullSectionAt(zc).k - 1)) / 2;
      const yC = (cyAt(-lo) + cyAt(-hi)) / 2;
      clone.position.set(0, -yC, C);
      // v1.7.3: the slice is recentered on the piece origin — record
      // the carrier-local -> piece-local shift so _fieldOffsets can
      // register the heightfield against this piece's own frame
      // (without it the field sampled the midships keel and the slice
      // rested 9-17 m above the seabed).
      fieldShift = { x: 0, y: -yC, z: C };
      spawnYShift = yC - 2; // caller passes deck+2; origin sits yC below deck centre
      const locals = [];
      if (lo > -CARRIER_LEN / 2 + 1) locals.push(new THREE.Plane(new THREE.Vector3(0, 0, -1), half)); // keep g-local z <= +half
      if (hi < CARRIER_LEN / 2 - 1) locals.push(new THREE.Plane(new THREE.Vector3(0, 0, 1), half));  // keep g-local z >= -half
      const clipMats = [];
      clone.traverse(o => {
        if (o.isMesh) {
          o.material = o.material.clone();
          o.material.clippingPlanes = locals.map(() => new THREE.Plane());
          o.material.userData.clipLocals = locals;
          clipMats.push(o.material);
        }
      });
      // Torn caps + petals at the interior cuts (carrier-local zc;
      // the island trapezoid is skipped — the island left separately).
      const capSeed = fracSeed(this._brkSeed, 800 + (salt || 0) * 37, this.lastHit ? this.lastHit.lz : 0);
      const hitLx = plan && plan.hit ? (plan.hit.lx || 0) : 0;
      const tensionSide = plan && plan.hit && plan.hit.pitch >= 0 ? 'top' : 'bottom';
      const hotCut = plan ? plan.reason === 'detonation' : false;
      if (lo > -CARRIER_LEN / 2 + 1) {
        addSectionCap(clone, -lo, null, { shipType: this.shipType, hot: hotCut, seed: capSeed, tensionSide, hitLx, zDir: 1 });
        const pg = addTornPetals(clone, -lo, 1, { shipType: this.shipType, hot: hotCut, seed: capSeed, tensionSide, hitLx, detonation: hotCut });
        if (pg) pg.scale.setScalar(1); // no hinge reveal on an assembly piece
      }
      if (hi < CARRIER_LEN / 2 - 1) {
        addSectionCap(clone, -hi, null, { shipType: this.shipType, hot: hotCut, seed: capSeed + 13, tensionSide, hitLx, zDir: -1 });
        const pg = addTornPetals(clone, -hi, -1, { shipType: this.shipType, hot: hotCut, seed: capSeed + 13, tensionSide, hitLx, detonation: hotCut });
        if (pg) pg.scale.setScalar(1);
      }
      // v1.9.14 ledger hide list: hide ONLY assemblies the ledger
      // says tore off (opts.hideAssemblies) — the old blanket hide
      // (every island_*/rotorSpin_*/rotorBlur_* in every slab) made
      // the island and rotors vanish from a slab that was their
      // only remaining rendering. A pod that leaves takes its WHOLE
      // mesh set (v1.6.7 F2, duct caps included); pods that stay
      // keep everything. Slot placement avoids assembly stations,
      // so a slot slab normally contains no assembly at all.
      const hideNames = new Set();
      for (const ha of ((opts && opts.hideAssemblies) || [])) {
        if (ha.kind === 'island') {
          clone.traverse(o => {
            if (o.isMesh && (o.name.startsWith('island_') || o.name === 'islandCoaming' || o.name === 'islandBridgeWindows' ||
              o.name === 'islandMast' || o.name === 'islandRadar' || o.name === 'islandNavPort' || o.name === 'islandNavStbd' ||
              o.name === 'islandAntenna' || o.name === 'islandPanelLine')) hideNames.add(o.name);
          });
        } else if (ha.kind === 'pod') {
          const pd = this.pods[ha.idx];
          if (pd) for (const m of pd.meshes) m.traverse(o => { if (o.isMesh && o.name) hideNames.add(o.name); });
        } else if (ha.kind === 'turret') {
          const st = HB_TURRET_STATIONS[ha.idx];
          if (st) clone.traverse(o => { if (o.isMesh && o.name && o.name.startsWith(st.name)) hideNames.add(o.name); });
        }
      }
      clone.traverse(o => { if (o.isMesh && o.name && hideNames.has(o.name)) o.visible = false; });
      g.add(clone);
      sliceClipMats = clipMats;
      segLen = deckLen; massFrac = deckLen / CARRIER_LEN; areaFrac = Math.min(0.7, deckLen / 44 * 0.7); dragK = 1.5; halfBeam = 34; halfH = 10; // v1.9.14.1: dragK/halfBeam/halfH were inside the comment
    }
    // v1.9.14.1 (Nicholas: floating detached parts): island/pod/
    // turret physics boxes are now MEASURED from the cloned
    // geometry, and the geometry is recentred on its true bounds
    // centre (world position compensated by the rotated offset, so
    // nothing jumps). The old analytic boxes mismatched the real
    // parts — BB island box 51x24x36 vs real 107x22x28 (rested
    // ~4.1 m above its support), pod box halfH 8 vs real ~3.2
    // (~3.5 m float), turret box bottom 3.66 m below the visual
    // bottom — so assemblies rested hovering above deck/seabed.
    // Deck slices are excluded: their clone contains clipped-away
    // full-ship meshes, so AABB would measure the whole ship.
    let _centreShift = null;
    if (kind === 'island' || kind === 'pod' || kind === 'turret') {
      g.updateMatrixWorld(true);
      const _bb = new THREE.Box3().setFromObject(g);
      if (!_bb.isEmpty()) {
        const _c = _bb.getCenter(new THREE.Vector3());
        const _s = _bb.getSize(new THREE.Vector3());
        for (const child of g.children) child.position.sub(_c);
        segLen = Math.max(4, _s.z); halfBeam = Math.max(2, _s.x / 2); halfH = Math.max(1, _s.y / 2);
        _centreShift = _c;
      }
    }
    g.position.copy(worldPos);
    if (spawnYShift) g.position.y += spawnYShift;
    if (_centreShift) {
      const _q = new THREE.Quaternion().setFromEuler(worldRot || new THREE.Euler(this.pitch, -this.heading, this.roll));
      g.position.add(_centreShift.clone().applyQuaternion(_q));
    }
    if (worldRot) {
      g.rotation.copy(worldRot);
      // v1.6.0 V8: a world quaternion decomposed to XYZ can land on
      // the gimbal-flipped branch (pitch ≈ ±π — a curled peel strip
      // measured 2.82 rad). The initial matrix is identical, but the
      // piece then tumbles about the wrong body axes. The identity
      // (x,y,z) -> (x+π, π−y, z+π) is the same rotation with
      // |pitch| ≤ π/2 (verified numerically against the vendored
      // three.js over carrier pitch/heading/roll × curl).
      if (Math.abs(g.rotation.x) > Math.PI / 2) {
        const wrap = a => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };
        g.rotation.set(wrap(g.rotation.x + Math.PI), wrap(Math.PI - g.rotation.y), wrap(g.rotation.z + Math.PI));
      }
    } else g.rotation.set(this.pitch, -this.heading, this.roll);
    const fwd = plan ? plan.fwd : { x: Math.sin(this.heading), z: -Math.cos(this.heading) };
    const rx = -fwd.z, rz = fwd.x;
    let vx = this.vx || 0, vz = this.vz || 0;
    if (kind === 'pod' && podIdx !== undefined && this.pods[podIdx]) {
      const s = Math.sign(this.pods[podIdx].local.x) || 1;
      vx += rx * s * (6 + rng() * 4); vz += rz * s * (6 + rng() * 4);
    } else if (kind === 'island') {
      vx += rx * (4 + rng() * 4); vz += rz * (4 + rng() * 4);
    } else if (kind === 'strip') {
      vx += rx * (rng() - 0.5) * 4; vz += rz * (rng() - 0.5) * 4;
    } else {
      vx += (rng() - 0.5) * 10; vz += (rng() - 0.5) * 10;
    }
    // v1.7.7 item 6: same live-vy rule as _armPiece — an assembly torn
    // off a falling ship (a breakup tear-off, or the R11 fall tear-off
    // with no plan at all) must inherit the ship's live fall speed,
    // not the captured fallVy / the −5 hover guess, or it hangs in
    // mid-air while the ship plummets.
    // v1.8.1: the v1.7.7 fix covered only a FALLING ship; a tear-off
    // from an ALIVE ship in a gravity descent (R11 descent tear-off,
    // no plan) still got the −5 guess while the ship fell at
    // −25..−80 m/s — the pod hung at ~1 m/s for 60-90 game-s, then
    // rode a sinking segment down (measured
    // v181-seabed-podfall2.json: born vy −2.84, carrier vy −70.8;
    // bounced off a segment, hovered at y≈40-100, vy≈0). With no
    // plan the live speed is this.vy in both states; a planned
    // tear-off keeps the plan's designed fallVy.
    const liveVy = (this.state === 'falling' || !plan) ? this.vy : plan.fallVy;
    const piece = new BreakupPiece(ctx.scene, g, liveVy + 2 + rng() * 3,
      (rng() - 0.5) * (kind === 'island' || kind === 'pod' ? 0.8 : 0.4),
      (rng() - 0.5) * 0.5, (rng() - 0.5) * 0.5, vx, vz);
    piece.segLen = segLen; piece.massFrac = massFrac; piece.areaFrac = areaFrac; piece.dragK = dragK;
    piece.assembly = kind; piece.parentCarrier = this; piece.carrierName = this.name; piece.massKg = this.massKg; // v1.9.0: battleship assemblies carry her extra mass
    if (kind === 'pod' || kind === 'turret') piece.podIdx = podIdx; // v1.6.7 F6: one piece per pod; v1.9.0: one piece per turret (podIdx carries the turret index)
    if (srcRegion) piece.srcRegion = srcRegion; // v1.6.7 partition audit
    piece.reason = plan ? plan.reason : 'structural';
    piece.halfBeamOverride = halfBeam; piece.halfHOverride = halfH;
    piece.centreLocal = { x: 0, y: 0, z: 0 }; piece.segCentre = 0;
    if (fieldShift) piece.fieldShift = fieldShift; // v1.7.3: deck slice recentering (see above)
    piece.segLo = -segLen / 2; piece.segHi = segLen / 2;
    piece.burning = piece.reason === 'fire' || piece.reason === 'detonation';
    piece.spinMesh = spinMesh; piece.spinRate = spinRate;
    piece.bornT = ctx.time || 0;
    if (sliceClipMats) piece.clipMats = sliceClipMats; // v1.6.5 deck slice
    piece.refreshClipPlanes();
    this.pieces.push(piece);
    return piece;
  }
  // v1.5.0 D13: build ONE hinge segment group for the flex prototype
  // (structural kill path only) — a clone of the intact group clipped
  // to one side of the first cut. Built hidden (v1.6.0 perf: one half
  // per frame, see updateBreakup); shown at hingeStart, when the
  // original group hides and the two halves rotate ±hinge/2 about the
  // roll axis so the hull visibly bends before it tears.
  // v1.7.7 item 6: the hinge contribution for ONE segment's rotation.
  // The flex halves show the ship bent ±hinge/2 about the hinge cut
  // (plan.cuts[0], the stern-most cut): the fore half (bow-ward of the
  // cut) at +h/2, the aft half at -h/2. A piece must keep its own
  // half's rotation at release — the old code gave every piece the
  // FULL hinge, so the bend collapsed in one frame (B2 probe: fore
  // snapped +1.9°, aft +4.5°, the 3.2° twist gone in a single frame).
  // Non-flex kills show the whole ship at the full hinge, so their
  // pieces keep it. A segment straddling the cut (the longitudinal
  // port half) follows its longer side.
  _breakHingeFor(seg) {
    const plan = this._breakPlan;
    if (!plan || !plan.flexProto || !plan.cuts || !plan.cuts.length) return this.breakHinge;
    const cut = plan.cuts[0];
    const foreLen = Math.max(0, seg.hi - Math.max(seg.lo, cut));
    const aftLen = Math.max(0, Math.min(seg.hi, cut) - seg.lo);
    return this.breakHinge / 2 * (foreLen >= aftLen ? 1 : -1);
  }
  _buildFlexHalf(ctx, plan, which) {
    const cut = plan.cuts[0];
    const zc = -cut;
    const locals = which === 'fore'
      ? [new THREE.Plane(new THREE.Vector3(0, 0, -1), zc)]
      : [new THREE.Plane(new THREE.Vector3(0, 0, 1), -zc)];
    const clone = this.group.clone(true);
    const ribbons = [];
    // v1.9.12: strip sprites + fireGlow too (black-orb leak — see
    // _frontScorch). A flex half must never carry an unclipped sprite.
    clone.traverse(o => { if (o.isSprite || o.name === 'crackRibbon' || o.name === 'deckRipple' || o.name === 'peelStripGroup' || o.name === 'fireGlow') ribbons.push(o); });
    for (const r of ribbons) r.parent.remove(r);
    clone.visible = false; // hidden until hingeStart (see updateBreakup)
    const mats = [];
    clone.traverse(o => {
      if (o.isMesh) {
        o.material = o.material.clone();
        o.material.clippingPlanes = locals.map(() => new THREE.Plane());
        o.material.userData.clipLocals = locals;
        mats.push(o.material);
      }
    });
    (this.group.parent || ctx.scene).add(clone);
    return { group: clone, mats, locals };
  }
  _aimFlexMats(fg) {
    fg.group.updateMatrix();
    fg.group.matrixWorld.copy(fg.group.matrix);
    for (const m of fg.mats) {
      const locals = m.userData.clipLocals;
      if (!locals) continue;
      for (let i = 0; i < locals.length; i++) m.clippingPlanes[i].copy(locals[i]).applyMatrix4(fg.group.matrixWorld);
    }
  }
  _teardownFlexGroups() {
    // v1.6.0 perf: also drop a half-built staged pair (first release
    // before both halves were built) so no hidden clone leaks.
    if (this._flexStaging) {
      for (const fg of [this._flexStaging.fore, this._flexStaging.aft]) {
        if (fg && fg.group.parent) fg.group.parent.remove(fg.group);
      }
      this._flexStaging = null;
    }
    if (!this._flexGroups) return;
    for (const fg of [this._flexGroups.fore, this._flexGroups.aft]) {
      if (fg.group.parent) fg.group.parent.remove(fg.group);
    }
    this._flexGroups = null;
    this._flexShown = false;
    this.group.visible = true;
  }
  // v1.5.0 D8 progressive flooding capsize (Concordia/Estonia): the
  // ship dies WITHOUT breaking up. Flooding spreads compartment to
  // compartment, free surface destroys stability, and the list grows
  // in steps (10° -> 20° -> 30°+) tied to events, then she rolls to
  // 90° and sinks on her side, intact. Driven by the existing zone
  // HP / flooding state — no new damage number.
  // v1.6.6: one weakened assembly tearing off on the airstream — a
  // dead pod rips off its mount (list jumps toward the dead side),
  // otherwise the island shears at its base. Factored out of the
  // falling branch so the alive gravity descent can use the same
  // mechanism: the single-piece loss needs the tear to happen on a
  // descent that lands intact, and intact landings are almost all
  // alive descents — the falling branch's tear-offs land at 72-84
  // m/s and always break at the water. Returns true if the tear
  // fired (the caller's once-per-descent flag is consumed even when
  // the island is outside the surviving core and nothing spawns).
  // v1.6.6 R11 gate (Nicholas's ruling, 29 Nov): the descent
  // tear-off may only fire on a ship that is ALREADY BADLY DAMAGED
  // — hull at wreck level (hpFrac <= 0.35, the level the capsize
  // diversion uses) AND at least one lift pod already dead or at
  // half health or worse. The shed assembly is then always a
  // weakened one; a ship with healthy lift never sheds anything.
  _badlyDamaged() {
    return this.hpFrac <= 0.35 && this.pods.some(p => !p.alive || p.hp <= ZONE_HP.pod * 0.5);
  }
  _tryTearOff(ctx) {
    const seaH = ctx.sea.waveHeight(this.x, this.z, ctx.time);
    if (this.y <= seaH + 80 || this._brkRng() >= (1 - this.hpFrac) * 0.08) return false;
    // v1.9.13 cap guard: descent/fall tear-offs re-arm per descent
    // and per fall, and a crippled core sheds again on its fall —
    // without a budget check here, repeated sheds plus a later
    // breakup could pass the 3-piece cap (the breakup budgets only
    // limit what the breakup itself adds). A tear-off may only fire
    // while one slot remains in reserve for the hull/core itself:
    // bigNow + this tear-off + the future hull piece <= 3. The R11
    // gate (_badlyDamaged, checked by both callers) is unchanged —
    // this only stops a third shed on a ship that has already lost
    // two big pieces; the weakened assembly stays mounted.
    const _bigNowT = this.pieces.filter(p => !p.assembly || p.assembly === 'island' || p.assembly === 'pod' || p.assembly === 'turret').length;
    if (_bigNowT + 2 > MAX_BIG_PIECES) return false;
    // v1.6.0 duplicates fix (C): after a D9 the surviving core is
    // the only hull left — only tear off an assembly still on it.
    // A pod/island outside the core range already left with its
    // segment in the first breakup, and a pod whose meshes are
    // already hidden was already torn off; tearing either off
    // again would duplicate it.
    const onCore = (d) => !this._coreRange || (d >= this._coreRange[0] && d <= this._coreRange[1]);
    const deadPod = this.pods.findIndex(p => !p.alive && onCore(-p.local.z) && p.meshes.some(m => m.visible));
    this.group.updateMatrixWorld(true);
    if (deadPod >= 0) {
      const pod = this.pods[deadPod];
      const wp = this.group.localToWorld(new THREE.Vector3(pod.local.x, pod.local.y, pod.local.z));
      this._spawnAssemblyPiece(ctx, 'pod', deadPod, wp);
      this._addListStep(0.05, 'pod torn off in the fall', pod.local.x);
    } else if (this.shipType === 'helibattleship') {
      // v1.9.0: the battleship has no island — a badly damaged ship
      // in a gravity descent sheds a turret instead (the same
      // airstream shear as the island on a helicarrier). The first
      // turret still on the surviving core and still visible goes;
      // if none is left, nothing tears off this descent.
      const ti = HB_TURRET_STATIONS.findIndex((st, i) => {
        const housing = this.group.getObjectByName(st.name + '_housing');
        return housing && housing.visible && onCore(-st.z)
          && !this.pieces.some(p => p.assembly === 'turret' && p.podIdx === i);
      });
      if (ti >= 0) {
        const st = HB_TURRET_STATIONS[ti];
        const box = HB_TURRET_SOLID[ti];
        const wp = this.group.localToWorld(new THREE.Vector3(0, (box.yLo + box.yHi) / 2, st.z));
        this._spawnAssemblyPiece(ctx, 'turret', ti, wp);
      }
    } else {
      const ib = this._islandBoxLocal();
      const cx = ib ? (ib.min.x + ib.max.x) / 2 : 20;
      const cy = ib ? (ib.min.y + ib.max.y) / 2 : 15;
      const cz = ib ? (ib.min.z + ib.max.z) / 2 : 72;
      if (onCore(-cz)) {
        const wp = this.group.localToWorld(new THREE.Vector3(cx, cy, cz));
        this._spawnAssemblyPiece(ctx, 'island', undefined, wp);
      }
    }
    return true;
  }
  startCapsize(ctx, opts = {}) {
    // v1.6.6: a water-arrival capsize (from _waterImpact) starts from
    // the sea in state 'falling'; a mid-air capsize stays impossible
    // — the breakUp() capsize diversion still requires 'alive', so a
    // ship cannot capsize at 300 m and descend at 0.5 m/s for 10 min.
    // v1.9.0: a freak wave can also roll a ship that is already IN the
    // water ('sinking', e.g. a live ship holding at the surface) —
    // fromWater covers that too. A mid-air capsize is still impossible.
    if (this.state !== 'alive' && !(opts.fromWater && (this.state === 'falling' || this.state === 'sinking'))) return;
    this.state = 'capsizing';
    this._crippled = false;
    this._climbingOut = false; // v1.9.0: a capsizing ship is not climbing out of the water
    const deadX = this.pods.filter(p => !p.alive).reduce((a, p) => a + p.local.x, 0);
    // v1.7.4 sign (probed): positive roll dips the PORT side, so a
    // dead starboard side (deadX > 0) capsizes her to starboard
    // (negative). The old sign rolled her AWAY from the dead side.
    // No side info (deadX 0, no last hit) keeps the old arbitrary
    // +1 default — a coin flip either way, not damage-derived.
    // v1.9.0: a freak-wave hit passes its side explicitly (roll away
    // from the wave side, Hurricane Fleet v11.34) — it wins over the
    // damage-derived side.
    const side = opts.side !== undefined && opts.side !== null ? opts.side
      : deadX !== 0 ? -Math.sign(deadX) : (this.lastHit ? -Math.sign(this.lastHit.lx || 1) : 1);
    this._capsize = {
      t: 0, stage: 0, stageT: 0, side,
      stages: [
        { listDeg: 10, dur: 5, event: 'compartment floods' },
        { listDeg: 20, dur: 4, event: 'flooding spreads — hatch fails' },
        { listDeg: 32, dur: 3.5, event: 'free surface — stability gone' },
        { listDeg: 90, dur: 6, event: 'rolls onto her side' },
      ],
      listTarget: 10 * Math.PI / 180 * side, trimTarget: -0.05,
      // v1.9.7: the final stage is a drag-limited plunge now (see the
      // 'capsizing' branch) — it has no sinkT/sinkDur clock any more.
      impactY: ctx.sea ? ctx.sea.waveHeight(this.x, this.z, ctx.time) : 0,
    };
    this.lastCapsize = { side, stages: [{ t: 0, listDeg: 10, event: 'compartment floods' }], rollDeg: 0, durationS: 0 };
    // v1.7.7: a capsizing ship rolls over in the water — her deck tilts
    // and the jets SLIDE off (Hurricane parity), they do not ride.
    if (this.wing) this.wing.handleCarrierSinking(ctx);
    if (ctx.onCarrierLost) ctx.onCarrierLost(this);
    ctx.msg(`${this.name} is capsizing — flooding, listing, rolling over`);
  }
  // Drive phases 1–3 on the intact group; called from update() while
  // breakState !== 'none'. Returns true once the breakup is complete
  // (state now 'gone').
  updateBreakup(dt, ctx) {
    const plan = this._breakPlan;
    if (!plan) { this.breakState = 'none'; return false; }
    this.breakT += dt;
    const t = this.breakT;
    // v1.6.0 perf: spread held-piece construction across the cracking
    // / hinging frames instead of building every remaining piece in
    // the first-release frame (that was 3-5 full group clones, 15-45 ms
    // each, in one frame — the breakup hitch). One piece per call,
    // built hidden (see _separatePiece held) so the intact group still
    // shows the whole ship exactly once; the pieces flip visible at
    // the first release, when the group hides. If a release arrives
    // before all pieces are pre-built (fast timescale, sea release),
    // the first-release block builds the rest, exactly as before.
    if (!this._breakFirstReleased) {
      const next = plan.segments.find(s => !s.released && !s._heldPiece);
      if (next) next._heldPiece = this._separatePiece(ctx, next, true);
    }
    // Phase 1 — crack propagation: each ribbon grows from the hit
    // around the cross-section. (v1.6.2: the smoke wisp that rode the
    // moving tip is gone — it dotted the tear with black orbs.)
    for (const r of this._crackRibbons) {
      const prog = Math.max(0, Math.min(1, (t - r.startAt) / r.dur));
      r.line.geometry.setDrawRange(0, Math.max(0, Math.floor(prog * r.nPts)));
    }
    // Phase 2 — hinge: 0 -> target over [hingeStart, hingeEnd].
    if (t >= plan.hingeStart) {
      const hp = Math.max(0, Math.min(1, (t - plan.hingeStart) / (plan.hingeEnd - plan.hingeStart)));
      this.breakHinge = plan.hingeTarget * hp * hp * (3 - 2 * hp);
      plan.hingeMax = Math.max(plan.hingeMax, Math.abs(this.breakHinge));
      // v1.4.1 film beat (Winter Soldier/ILM — hulls "bend and
      // wobble when being torn apart"): a small pitch-axis flex that
      // oscillates as the hinge runs, so the hull shudders along its
      // length instead of hinging on one clean axis. ±0.015 rad max.
      // v1.5.0 D10 flat-slam whipping: on a water kill the flex is
      // bigger (±0.04 rad) — the slam rings the hull girder.
      const flexAmp = plan.kind === 'water' ? 0.04 : 0.015;
      this.breakFlex = flexAmp * Math.sin(t * 3.1) * hp;
      if (this.breakState === 'cracking') this.breakState = 'hinging';
    }
    // v1.5.0 D13 flex prototype: build the hinge groups at hinge start
    // and drive them ±hinge/2 about the roll axis while the hinge runs
    // — the two segments rotate relative to each other, which is true
    // hull flex, not a gap + attitude cheat.
    // v1.6.0 duplicates fix (A): the flex groups are built ONCE, before
    // the first release. _teardownFlexGroups() at the first release used
    // to be undone on the very next frame by this unlatched rebuild, so
    // the two half-ship clones stayed visible for the whole separation
    // alongside the released pieces — every released segment drawn twice.
    // v1.6.0 perf: the two hinge clones used to be built in a single
    // frame at hingeStart. They are now built one per frame in the
    // 0.6 s before the hinge, hidden, and only shown at hingeStart —
    // the same first visible frame as before. _flexGroups is assigned
    // only once both halves exist, so readers never see a half-built
    // pair; _flexShown gates the positioning/aiming work.
    if (plan.flexProto && !this._breakFirstReleased) {
      if (!this._flexGroups && t >= plan.hingeStart - 0.6) {
        if (!this._flexStaging) this._flexStaging = {};
        if (!this._flexStaging.fore) this._flexStaging.fore = this._buildFlexHalf(ctx, plan, 'fore');
        else if (!this._flexStaging.aft) {
          this._flexStaging.aft = this._buildFlexHalf(ctx, plan, 'aft');
          this._flexGroups = { fore: this._flexStaging.fore, aft: this._flexStaging.aft };
          this._flexStaging = null;
        }
      }
      if (this._flexGroups && !this._flexShown && t >= plan.hingeStart) {
        this._flexShown = true;
        this.group.visible = false;
        this._flexGroups.fore.group.visible = true;
        this._flexGroups.aft.group.visible = true;
      }
    }
    if (this._flexGroups && this._flexShown) {
      const h = this.breakHinge;
      const fg = this._flexGroups;
      fg.fore.group.position.set(this.x, this.y, this.z);
      fg.fore.group.rotation.set(this.pitch + (this.breakFlex || 0), -this.heading, this.roll + (this._breakList || 0) + h / 2);
      fg.aft.group.position.set(this.x, this.y, this.z);
      fg.aft.group.rotation.set(this.pitch + (this.breakFlex || 0), -this.heading, this.roll + (this._breakList || 0) - h / 2);
      this._aimFlexMats(fg.fore); this._aimFlexMats(fg.aft);
    }
    // v1.5.0 D3: peel strips curl up as the hinge runs; fire shows at
    // the peel edge as the strip lifts.
    if (this._buckleMeshes.length) {
      const hp = t >= plan.hingeStart
        ? Math.max(0, Math.min(1, (t - plan.hingeStart) / Math.max(0.2, plan.hingeEnd - plan.hingeStart))) : 0;
      for (const b of this._buckleMeshes) {
        if (b.kind === 'strip') b.group.rotation.z = b.maxCurl * hp * hp * (3 - 2 * hp);
      }
      plan._stripFireT = (plan._stripFireT || 0) - dt;
      if (hp > 0.2 && plan._stripFireT <= 0) {
        plan._stripFireT = 0.3;
        for (const b of this._buckleMeshes) {
          if (b.kind !== 'strip') continue;
          const wp = b.group.localToWorld(new THREE.Vector3(6, 0, 0));
          ctx.vfx.spawnParticle(wp.x, wp.y + 1, wp.z, this.vx + (Math.random() - 0.5) * 2, this.vy + 2 + Math.random() * 2, this.vz + (Math.random() - 0.5) * 2, 0.8, 1, 0.6, 0.2, -0.5); // v1.9.13 E
        }
      }
    }
    // v1.4.1 pre-breakup list: while the hull is still one piece, she
    // heels toward her dead side — the breakup is telegraphed before
    // anything lets go. (v1.6.2: the vent smoke from the hit point is
    // gone — it rose as a column of black orbs over the deck.)
    if (this.breakState === 'cracking' || this.breakState === 'hinging') {
      this._breakList += (this._breakListTarget - this._breakList) * Math.min(1, dt * 1.2);
      plan.ventT -= dt;
      if (plan.ventT <= 0) {
        plan.ventT = 0.25;
        // v1.5.0 D2: fire vents from the trench along the whole split
        // length while the deck unzips.
        if (plan.mode === 'longitudinal') {
          const lz = -160 + Math.random() * 320;
          const wp2 = this.deckPoint(0, lz);
          ctx.vfx.spawnParticle(wp2.x, wp2.y + 2, wp2.z, this.vx + (Math.random() - 0.5) * 2, this.vy + 3 + Math.random() * 3, this.vz + (Math.random() - 0.5) * 2, 0.9, 1, 0.6, 0.2, -0.5); // v1.9.13 E
        }
      }
    }
    // v1.5.0 secondary explosions / cook-offs, on the schedule drawn
    // at breakUp time: a burst at the target segment's position as the
    // hull comes apart. Visual + audio only, no damage. Cook-offs
    // whose clock falls after the breakup transfer onto the pieces
    // instead (see _separatePiece) — the chain runs 0.5-30 s, long
    // past the last release.
    for (const ck of plan.cookoffs) {
      if (ck.fired || t < ck.at) continue;
      ck.fired = true;
      const seg = plan.segments[ck.segIdx];
      if (seg) {
        const wp = this.group.localToWorld(new THREE.Vector3(0, this.deckYAt(-seg.centre) + 2, -seg.centre));
        ctx.vfx.cookoffBurst(wp.x, wp.y, wp.z, ck.size, { x: this.vx || 0, y: this.vy || 0, z: this.vz || 0 });
        if (ctx.audio) ctx.audio.boom(false);
        if (this.lastBreakup) this.lastBreakup.cookoffsFired = (this.lastBreakup.cookoffsFired || 0) + 1;
      }
    }
    // v1.5.0 D4/D5: detachable assemblies tear off on schedule — the
    // island shears at its base, a pod rips off its mount. The list
    // jumps toward the dead side at the tear moment.
    // v1.6.0 V11/D4: skip a tear-off whose assembly already left with
    // a released segment — the segment clone carries the island/pod
    // with it, and spawning a second one would duplicate it. A
    // longitudinal half only contains the assembly on its own side.
    // v1.6.0 duplicates fix (C): an assembly counts as already gone if
    // a released segment of THIS breakup covers it — or if NO segment
    // of this breakup covers it at all (it left in an earlier breakup:
    // a post-D9 second breakup only segments the surviving core).
    // Same any-match semantics as the old .some() (a d on a shared cut
    // or in both longitudinal halves checks every covering segment).
    const assemblyReleased = (d, x) => {
      let covered = false;
      for (const s of plan.segments) {
        if (d < s.lo || d > s.hi) continue;
        covered = true;
        if (!s.released) continue;
        if (s.kind === 'longPort') { if (x < 0) return true; continue; }
        if (s.kind === 'longStbd') { if (x >= 0) return true; continue; }
        return true;
      }
      return !covered;
    };
    for (const tf of plan.tearoffs) {
      if (tf.fired || t < tf.at) continue;
      tf.fired = true;
      this.group.updateMatrixWorld(true);
      if (tf.kind === 'island') {
        const ib = plan.islBox;
        const cx = ib ? (ib.min.x + ib.max.x) / 2 : 20;
        const cy = ib ? (ib.min.y + ib.max.y) / 2 : 15;
        const cz = ib ? (ib.min.z + ib.max.z) / 2 : 72;
        if (assemblyReleased(-cz, cx)) { this._ledgerToHull(plan, 'island', 0); continue; }
        const wp = this.group.localToWorld(new THREE.Vector3(cx, cy, cz));
        this._spawnAssemblyPiece(ctx, 'island', undefined, wp);
        // v1.7.4 sign (probed): the island sits starboard (+x), so the
        // list jumps toward her starboard side (negative roll). The
        // old +0.03 jumped her AWAY from the torn-off side.
        this._breakListTarget -= 0.03;
      } else if (tf.kind === 'turret') {
        // v1.9.0: turrets are NEVER carried by a hull section (they
        // are hidden in every piece by _hideAssemblyInPieces), so the
        // assemblyReleased skip does NOT apply — a turret always
        // leaves as its own piece, on schedule. The duplicate guard
        // in _spawnAssemblyPiece keeps it to one piece per turret.
        const st = HB_TURRET_STATIONS[tf.podIdx];
        const box = HB_TURRET_SOLID[tf.podIdx];
        if (st && box) {
          const wp = this.group.localToWorld(new THREE.Vector3(0, (box.yLo + box.yHi) / 2, st.z));
          this._spawnAssemblyPiece(ctx, 'turret', tf.podIdx, wp);
        }
      } else {
        const pod = this.pods[tf.podIdx];
        if (pod) {
          if (assemblyReleased(-pod.local.z, pod.local.x)) { this._ledgerToHull(plan, 'pod', tf.podIdx); continue; }
          const wp = this.group.localToWorld(new THREE.Vector3(pod.local.x, pod.local.y, pod.local.z));
          this._spawnAssemblyPiece(ctx, 'pod', tf.podIdx, wp);
          // v1.7.4 sign (probed): toward the torn-off pod's side —
          // a starboard (+x) pod tears her list to starboard
          // (negative roll). The old sign jumped her AWAY.
          this._breakListTarget -= 0.05 * Math.sign(pod.local.x);
        }
      }
      if (this.lastBreakup) this.lastBreakup.tearoffsFired = (this.lastBreakup.tearoffsFired || 0) + 1;
    }
    // Phase 3 — staggered peel: release segments in schedule order.
    const firstReleaseAt = Math.min(...plan.segments.map(s => s.releaseAt));
    if (this.breakState !== 'separating' && t >= firstReleaseAt) this.breakState = 'separating';
    let released = false;
    // If a falling carrier has already reached the sea, the water does
    // the rest — release everything still attached at once.
    let seaRelease = false;
    if (this.state === 'falling') {
      const seaH = ctx.sea.waveHeight(this.x, this.z, ctx.time);
      // v1.7.7: the TRUE lowest point (was the origin test — the
      // pieces released 33–65 m under, so a breakup started in the
      // air was swallowed by the water before it could land).
      const seaLowOff = this._visualLowOff();
      const seaLowestY = this.y + (seaLowOff !== null && seaLowOff !== undefined ? seaLowOff : this.boxMinOff());
      if (seaLowestY <= seaH + 1) seaRelease = true;
    }
    // v1.5.0 D10 fix: a water-impact breakup used to sea-release on
    // the first frame, so the hinge (and the ±0.04 rad flat-slam
    // whipping flex) never had time to show — hingeMaxDeg measured 0
    // on every impact breakup. Hold the sea release ~1 s on water
    // kills so the hull rings and flexes before it shatters.
    if (plan.kind === 'water' && t < 1.0) seaRelease = false;
    for (const seg of plan.segments) {
      if (seg.released) continue;
      if (!seaRelease && t < seg.releaseAt) continue;
      seg.released = true;
      seg.releaseBreakT = this.breakT; // exact in-game release time (probe hinge/stagger proof)
      // v1.6.0 duplicates fix (B): a segment already spawned held is
      // armed here; otherwise it is built and released at once.
      if (seg._heldPiece) this._releaseHeldPiece(ctx, seg);
      else this._separatePiece(ctx, seg);
      released = true;
    }
    // v1.9.14 destroyed slot fires at the first release: the burst
    // that used to delete a whole segment now blows out only the
    // slot band, and ONE gap debris slab — a real slice of exactly
    // the slot interval (diagonal: inset so it cannot overlap the
    // wedge neighbours) — leaves as small debris. Visual-only slots
    // (budget/placement) burst with no geometry removed. The slab's
    // hide list is the ledger's tear-off assemblies only (see the
    // 'deck' branch of _spawnAssemblyPiece) — no blanket hiding.
    if (plan.slot && !plan.slotFired && released) {
      plan.slotFired = true;
      const sl = plan.slot;
      const wp = this.group.localToWorld(new THREE.Vector3(0, this.deckYAt(-sl.centre) + 2, -sl.centre));
      if (ctx.vfx.liveParticles() < 1200) {
        ctx.vfx.burst(wp.x, wp.y, wp.z, 100, [0.9, 0.9, 0.9], 12, 8, false, { x: this.vx || 0, y: this.vy || 0, z: this.vz || 0 });
        ctx.vfx.burst(wp.x, wp.y, wp.z, 40, [1, 0.55, 0.15], 10, 6, false, { x: this.vx || 0, y: this.vy || 0, z: this.vz || 0 });
      }
      if (ctx.audio) ctx.audio.boom(true);
      if (!sl.visualOnly && !sl.slabSuppressed) { // v1.9.14.1: slab counts toward the 3-piece cap
        const inset = 34 * Math.abs(Math.tan(plan.diagAngle || 0));
        const slabLo = sl.lo + inset, slabHi = sl.hi - inset;
        if (slabHi - slabLo >= 10) {
          const cD = (slabLo + slabHi) / 2;
          const rp = this.group.localToWorld(new THREE.Vector3(0, this.deckYAt(-cD) + 2, -cD));
          const hideAssemblies = (plan.assemblyLedger || []).filter(e => e.owner === 'tearoff' || e.owner === 'tearoff-piece')
            .map(e => ({ kind: e.kind, idx: e.idx }));
          this._spawnAssemblyPiece(ctx, 'deck', undefined, rp, undefined, 0,
            { deckLen: slabHi - slabLo, hideAssemblies, slotSlab: true });
        }
      }
    }
    if (released && !this._breakFirstReleased) {
      this._breakFirstReleased = true;
      // The ship is lost when it STARTS coming apart, not when the
      // last piece lets go.
      if (ctx.onCarrierLost) ctx.onCarrierLost(this);
      ctx.msg(`${this.name} broke up (${plan.reason}) — ${plan.segments.length} pieces falling`);
      // v1.6.7 partition fix (F4): the peel strip NO LONGER becomes a
      // flying piece at the first tear. The strip is sliced from the
      // real deck, and the same 12x50 m deck patch stays rendered on
      // the segment piece covering that region (the deck_top mesh is
      // one large mesh — the patch cannot be hidden per-region), so
      // the flying copy double-rendered the patch (partition probe:
      // 2,400 m^3 vs the hull, 480 m^3 strip-vs-strip, 1,680 m^3 vs
      // the remnant). The curled flap stays as a pre-breakup visual
      // only: it is removed here, and the segment pieces render the
      // deck patch exactly once. _spawnAssemblyPiece 'strip' is now
      // unreachable (kept, dead, for reference).
      if (this._buckleMeshes.length) {
        for (const b of this._buckleMeshes) {
          if (b.kind !== 'strip') continue;
          if (b.group.parent) b.group.parent.remove(b.group);
        }
        this._buckleMeshes = this._buckleMeshes.filter(b => b.kind !== 'strip');
      }
      this._teardownFlexGroups(); // D13: pieces take over from the hinge groups
      // v1.6.0 duplicates fix (B): every still-attached segment becomes
      // a HELD piece now, so the intact group can hide at the first
      // release without any part of the ship vanishing — unreleased
      // segments ride as held pieces until their release time (see
      // _releaseHeldPiece). From this frame on, each part of the ship
      // is rendered exactly once: released pieces + held pieces, and
      // the whole-ship group is gone.
      for (const s of plan.segments) {
        if (s.released || s._heldPiece) continue;
        s._heldPiece = this._separatePiece(ctx, s, true);
      }
      // v1.6.0 perf: pre-built held pieces were hidden while the
      // intact group showed the ship; they take over now, in the same
      // frame the group hides — the ship is still rendered exactly
      // once (released pieces + held pieces).
      for (const s of plan.segments) if (s._heldPiece) s._heldPiece.group.visible = true;
      this.group.visible = false;
      // v1.7.7 item 6: the fragmentation moment carries its own
      // explosion beat — a flash + burst at the hinge cut in the same
      // frame the pieces take over. The Phase-0 fireball (T3 life
      // 0.9 s) expires right at the 0.8–1.1 s first release, so without
      // this the ship silently became pieces. Priority: it must render
      // at the exact moment the player watches, not yield to the pool.
      {
        const cutD = (plan.cuts && plan.cuts.length) ? plan.cuts[0] : 0;
        const wp = this.group.localToWorld(new THREE.Vector3(0, this.deckYAt(-cutD) + 2, -cutD));
        ctx.vfx.burst(wp.x, wp.y, wp.z, 24, [1, 0.55, 0.15], 9, 5, true, { x: this.vx || 0, y: this.vy || 0, z: this.vz || 0 });
        const fragSpr = ctx.vfx.spawnSprite(wp.x, wp.y, wp.z, 0.35, 16, 16, 1.2, 0xffc06a, 0.95, true);
        fragSpr.vx = this.vx; fragSpr.vy = this.vy + 2; fragSpr.vz = this.vz; // v1.9.13 E
        if (ctx.audio) ctx.audio.boom(false);
      }
      // v1.7.7: deck jets transfer to their piece NOW — after every
      // segment has a _heldPiece to transfer to (see
      // AirWing.handleCarrierBreakup). Before this line the jets rode
      // the intact group; from this frame they ride their piece.
      if (this.wing) this.wing.handleCarrierBreakup(ctx);
    }
    // v1.5.0 D9: all non-core segments are gone — clip the intact
    // group to the core range and let the remainder fall (it is still
    // one solid hull section, not a ghost of the whole ship).
    if (plan.coreIdx >= 0 && this._breakReleased >= plan.segments.length - 1 && !plan._coreClipped) {
      plan._coreClipped = true;
      const core = plan.segments[plan.coreIdx];
      // v1.6.0 duplicates fix (B/C): the core's held piece comes off —
      // the core continues as the intact group, clipped to its own
      // range (its held piece showed exactly that range, so the swap is
      // seamless). Removing a never-released held section from c.pieces
      // is not the v1.6.0 Item-2 case (a wreck leaving the array).
      if (core._heldPiece) {
        const hp = core._heldPiece;
        core._heldPiece = null;
        if (hp.group.parent) hp.group.parent.remove(hp.group);
        this.pieces = this.pieces.filter(p => p !== hp);
      }
      const locals = [];
      if (core.lo > -CARRIER_LEN / 2 + 1) locals.push(new THREE.Plane(new THREE.Vector3(0, 0, -1), -core.lo));
      if (core.hi < CARRIER_LEN / 2 - 1) locals.push(new THREE.Plane(new THREE.Vector3(0, 0, 1), core.hi));
      this._coreClipMats = [];
      this.group.traverse(o => {
        if (o.isMesh) {
          o.material = o.material.clone();
          o.material.clippingPlanes = locals.map(() => new THREE.Plane());
          o.material.userData.clipLocals = locals;
          this._coreClipMats.push(o.material);
        }
      });
      // v1.6.0 duplicates fix (B/C): the group was hidden at the first
      // release, so re-show it here — _teardownFlexGroups below only
      // re-shows it when flex groups still exist, and the latch (A)
      // means they do not. Also record the surviving range: any later
      // breakUp of this falling core re-segments ONLY this range
      // (see breakUp), never the full hull.
      this.group.visible = true;
      this._coreRange = [core.lo, core.hi];
      for (const r of this._crackRibbons) this.group.remove(r.line);
      this._crackRibbons = [];
      this.breakHinge = 0;
      this.breakState = 'none';
      const savedPlan = this._breakPlan;
      this._breakPlan = null; this._breakCtx = null;
      if (this.lastBreakup) {
        this.lastBreakup.hingeMaxDeg = +(savedPlan.hingeMax * 180 / Math.PI).toFixed(1);
        this.lastBreakup.durationS = +t.toFixed(2);
        this.lastBreakup.releases = savedPlan.segments.map(s => s.releaseAt === Infinity ? null : +(s.releaseBreakT || 0).toFixed(2));
        this.lastBreakup.coreSeg = [core.lo, core.hi];
        // v1.6.7 partition audit (F5): keep the plan segments after the
        // plan is nulled, so the probe can run tiling/containment/
        // destroyed tests on the finished breakup.
        this.lastBreakup.segments = savedPlan.segments.map(s => ({ lo: s.lo, hi: s.hi, kind: s.kind, pulverised: !!s.pulverised, centre: s.centre }));
      }
      this._teardownFlexGroups();
      // The core falls as a damaged hull; the crippled lift keeps
      // decaying in the falling branch until it reaches zero.
      this._crippled = false;
      this.startFall(ctx, 'crippled — remainder falling');
      return false;
    }
    if (this._breakReleased >= plan.segments.length) {
      for (const r of this._crackRibbons) this.group.remove(r.line);
      this._crackRibbons = [];
      this._teardownFlexGroups();
      this.breakHinge = 0;
      this.breakState = 'none';
      this._breakPlan = null; this._breakCtx = null;
      // Probe record: hinge developed before the first tear, and the
      // total breakup duration (research §7 hinge-before-tear check).
      if (this.lastBreakup) {
        this.lastBreakup.hingeMaxDeg = +(plan.hingeMax * 180 / Math.PI).toFixed(1);
        this.lastBreakup.durationS = +t.toFixed(2);
        this.lastBreakup.releases = plan.segments.map(s => +(s.releaseBreakT || 0).toFixed(2));
        // v1.6.7 partition audit (F5): keep the plan segments after the
        // plan is nulled, so the probe can run tiling/containment/
        // destroyed tests on the finished breakup.
        this.lastBreakup.segments = plan.segments.map(s => ({ lo: s.lo, hi: s.hi, kind: s.kind, pulverised: !!s.pulverised, centre: s.centre }));
      }
      this.state = 'gone';
      this.group.visible = false;
      return true;
    }
    // v1.6.0 duplicates fix (B): held pieces ride with the carrier
    // until their release time — the same transform a fresh release
    // would spawn with (position + hinge/list/flex rotation) — then
    // their clip planes are re-aimed. Runs on every breakup frame; a
    // piece spawned held this same frame already has this transform,
    // so the sync is a no-op for it.
    for (const s of plan.segments) {
      const hp = s._heldPiece;
      if (!hp) continue;
      hp.group.position.set(this.x, this.y, this.z);
      // v1.7.7 item 6: held pieces ride at their own flex half's
      // rotation (±hinge/2, see _breakHingeFor), matching the flex
      // halves they replace at the first release — the old full hinge
      // snapped them the frame they became visible.
      hp.group.rotation.set(this.pitch + (this.breakFlex || 0), -this.heading, this.roll + this._breakHingeFor(s) + (this._breakList || 0));
      // v1.6.0 perf: a pre-built held piece is hidden until the first
      // release — its clip planes are re-aimed on the flip frame by
      // this same loop, so skip the per-material re-aim while hidden.
      if (hp.group.visible) hp.refreshClipPlanes();
    }
    return false;
  }
  // v1.9.14: a runtime-skipped tear-off (its segment released
  // first, assembly aboard) is owned by that hull piece — rewrite
  // the ledger entry so the accounting stays exactly-one-owner.
  _ledgerToHull(plan, kind, idx) {
    const e = (plan.assemblyLedger || []).find(en => en.kind === kind && en.idx === idx);
    if (!e || e.owner !== 'tearoff') return;
    const aC = (e.dLo + e.dHi) / 2;
    const si = plan.segments.findIndex(sgm => aC >= sgm.lo && aC <= sgm.hi);
    e.owner = si < 0 ? 'prior-hull' : (plan.segments[si].releaseAt === Infinity ? 'core' : 'hull:' + si);
  }
  // Phase 4 — one segment becomes a free BreakupPiece (the old mkPiece
  // loop, refactored to a per-segment call). Cut planes live in the
  // piece's LOCAL space and are re-aimed every frame (v1.3.2).
  // v1.6.0 duplicates fix (B): held=true builds the piece but does not
  // release it — it rides with the carrier until _releaseHeldPiece arms
  // it at its releaseAt. Returns the built piece (undefined only for an
  // immediate pulverised release, which bursts instead of becoming one).
  _separatePiece(ctx, seg, held = false) {
    const plan = this._breakPlan;
    const { lo, hi, centre: segCentre } = seg;
    const { hit, islBox, reason } = plan;
    const segIdx = plan.segments.indexOf(seg);
    // v1.9.14: every segment is a real piece — the destroyed slot
    // was subtracted from the plan intervals in breakUp().
    const diagAngle = plan.diagAngle || 0;
    const locals = [];
    if (seg.kind === 'longPort' || seg.kind === 'longStbd') {
      // D2 longitudinal halves: a vertical longitudinal plane at x=0
      // (port keeps x<=0, starboard keeps x>=0) plus the transverse
      // bounds of the half-segment.
      if (seg.half === 'port') locals.push(new THREE.Plane(new THREE.Vector3(-1, 0, 0), 0));
      else locals.push(new THREE.Plane(new THREE.Vector3(1, 0, 0), 0));
      if (lo > -CARRIER_LEN / 2 + 1) locals.push(new THREE.Plane(new THREE.Vector3(0, 0, -1), -lo));
      if (hi < CARRIER_LEN / 2 - 1) locals.push(new THREE.Plane(new THREE.Vector3(0, 0, 1), hi));
    } else if (diagAngle) {
      // D1 diagonal tear: rotated clip planes (see diagonalPlane).
      // v1.9.14: at a CORE end (second breakup of a crippled core)
      // the bound is TRANSVERSE, not diagonal — the first breakup
      // clipped the core transversely, so a diagonal end plane left
      // a wedge gap (1-2% per end) between the piece and the
      // segment that left in stage one. Transverse at the core
      // bound partitions exactly against that cut.
      const loCore = this._coreRange && lo < this._coreRange[0] + 1;
      const hiCore = this._coreRange && hi > this._coreRange[1] - 1;
      seg._loTransverse = !!loCore; seg._hiTransverse = !!hiCore;
      if (lo > -CARRIER_LEN / 2 + 1) locals.push(loCore ? new THREE.Plane(new THREE.Vector3(0, 0, -1), -lo) : diagonalPlane(-lo, diagAngle, -1));
      if (hi < CARRIER_LEN / 2 - 1) locals.push(hiCore ? new THREE.Plane(new THREE.Vector3(0, 0, 1), hi) : diagonalPlane(-hi, diagAngle, 1));
    } else {
      if (lo > -CARRIER_LEN / 2 + 1) locals.push(new THREE.Plane(new THREE.Vector3(0, 0, -1), -lo)); // keep z <= -lo
      if (hi < CARRIER_LEN / 2 - 1) locals.push(new THREE.Plane(new THREE.Vector3(0, 0, 1), hi));    // keep z >= -hi
    }
    // v1.9.14: the v1.7.2 core-bound truncation planes are gone —
    // the core-end bound itself is transverse now (above), which
    // partitions exactly; adding the diagonal as well would
    // re-open the wedge gap. clipLo/clipHi stay in srcRegion as the
    // transverse core bounds for the partition probe.
    const clipLo = (this._coreRange && diagAngle && lo < this._coreRange[0] + 1) ? this._coreRange[0] : null;
    const clipHi = (this._coreRange && diagAngle && hi > this._coreRange[1] - 1) ? this._coreRange[1] : null;
    const clone = this.group.clone(true);
    // Crack ribbons + buckle overlays belong to the intact group, not
    // to a piece clone. v1.9.6: fireGlow too — a piece never inherits
    // a glow patch (only the parent's live fires glow, and the parent
    // keeps its own glow while it survives as the core).
    // v1.9.12: sprites too — ANY sprite in the group ignores the
    // piece clip planes and floats unclipped off the fragment. This
    // was the black-orb leak (travelling-front scorch sprites cloned
    // into every piece); the trail is a mesh decal now, and this
    // strip is defence in depth so no future sprite can recur it.
    const ribbons = [];
    clone.traverse(o => { if (o.isSprite || o.name === 'crackRibbon' || o.name === 'deckRipple' || o.name === 'peelStripGroup' || o.name === 'fireGlow') ribbons.push(o); });
    for (const r of ribbons) r.parent.remove(r);
    clone.visible = true;
    const clipMats = [];
    clone.traverse(o => {
      if (o.isMesh) {
        o.material = o.material.clone();
        o.material.clippingPlanes = locals.map(() => new THREE.Plane());
        o.material.userData.clipLocals = locals;
        clipMats.push(o.material);
      }
    });
    // v1.4.0 fragmentation realism: jagged vertex-coloured caps (hot
    // band on fresh detonation cuts only) + torn petal flaps per cut.
    // v1.5.0: diagonal cuts get parallelogram-section caps (D1) and
    // longitudinal halves get side-profile caps (D2) — the cap must
    // match the cut it covers, never a rotated transverse cap.
    const capMeshes = [];
    const petalGroups = [];
    const cutFaces = [];
    const tensionSide = hit.pitch >= 0 ? 'top' : 'bottom';
    const hotCut = reason === 'detonation';
    if (seg.kind === 'longPort' || seg.kind === 'longStbd') {
      // D2: the side-profile cap IS the split face — the hull's side
      // profile at x=0, jagged, matching the longitudinal cut.
      // v1.6.0 V1: built only over this half's own [zLo, zHi] (local
      // z = -d, so the segment [lo, hi] spans z in [-hi, -lo]).
      // v1.6.0 V3: offset ±0.05 m toward its own side — the port and
      // starboard caps used to share the exact x=0 plane and z-fight.
      const xOff = seg.half === 'port' ? -0.05 : 0.05;
      const scap = addSideProfileCap(clone, xOff, { shipType: this.shipType, seed: fracSeed(this._brkSeed, segIdx * 2, hit.lz), zLo: -hi, zHi: -lo });
      if (scap) capMeshes.push(scap);
      cutFaces.push({ lx: 0, ly: 0, lz: -segCentre });
      // Transverse finish cut gets a normal cap + petals on BOTH
      // halves (v1.5.0 only capped the starboard half, leaving the
      // port half open at the cut). v1.6.0 V2: each cap/petal ring is
      // clipped to its own half's x-range. The full-length port half
      // has NO transverse cut (both ends are hull ends), so it gets
      // no cap at all — capping it would plate the stern.
      {
        const bound = seg.lo > -166 ? seg.lo : seg.hi; // the transverse cut (not the hull end)
        if (Math.abs(bound) < 166.5) {
          const zc = -bound;
          const xRange = seg.half === 'port' ? [null, 0] : [0, null];
          const cap = addSectionCap(clone, zc, islBox, { shipType: this.shipType, seed: fracSeed(this._brkSeed, segIdx * 2 + 1, hit.lz), hot: hotCut, hitLx: hit.lx, xRange, zDir: seg.lo > -166 ? +1 : -1 });
          if (cap) capMeshes.push(cap);
          petalGroups.push(addTornPetals(clone, zc, seg.lo > -166 ? +1 : -1, { shipType: this.shipType, seed: fracSeed(this._brkSeed, segIdx * 2 + 1, hit.lz), hot: hotCut, hitLx: hit.lx, tensionSide, detonation: hotCut, xRange }));
          cutFaces.push({ lx: 0, ly: this.deckYAt(zc), lz: zc });
        }
      }
    } else if (diagAngle) {
      const stretchX = 1 / (Math.cos(diagAngle) || 1);
      if (lo > -CARRIER_LEN / 2 + 1) {
        const cap = seg._loTransverse ? addSectionCap(clone, -lo, islBox, { shipType: this.shipType, seed: fracSeed(this._brkSeed, segIdx * 2, hit.lz), hot: hotCut, hitLx: hit.lx, zDir: 1 }) : addDiagonalCap(clone, -lo, diagAngle, islBox, { shipType: this.shipType, seed: fracSeed(this._brkSeed, segIdx * 2, hit.lz), hot: hotCut, hitLx: hit.lx, zDir: 1 });
        if (cap) capMeshes.push(cap);
        const pg = addTornPetals(clone, -lo, +1, { shipType: this.shipType, seed: fracSeed(this._brkSeed, segIdx * 2, hit.lz), hot: hotCut, hitLx: hit.lx, tensionSide, detonation: hotCut, stretchX: seg._loTransverse ? 1 : stretchX });
        if (!seg._loTransverse) pg.rotation.y = -diagAngle;
        petalGroups.push(pg);
        cutFaces.push({ lx: 0, ly: this.deckYAt(-lo), lz: -lo });
      }
      if (hi < CARRIER_LEN / 2 - 1) {
        const cap = seg._hiTransverse ? addSectionCap(clone, -hi, islBox, { shipType: this.shipType, seed: fracSeed(this._brkSeed, segIdx * 2 + 1, hit.lz), hot: hotCut, hitLx: hit.lx, zDir: -1 }) : addDiagonalCap(clone, -hi, diagAngle, islBox, { shipType: this.shipType, seed: fracSeed(this._brkSeed, segIdx * 2 + 1, hit.lz), hot: hotCut, hitLx: hit.lx, zDir: -1 });
        if (cap) capMeshes.push(cap);
        const pg = addTornPetals(clone, -hi, -1, { shipType: this.shipType, seed: fracSeed(this._brkSeed, segIdx * 2 + 1, hit.lz), hot: hotCut, hitLx: hit.lx, tensionSide, detonation: hotCut, stretchX: seg._hiTransverse ? 1 : stretchX });
        if (!seg._hiTransverse) pg.rotation.y = -diagAngle;
        petalGroups.push(pg);
        cutFaces.push({ lx: 0, ly: this.deckYAt(-hi), lz: -hi });
      }
    } else {
      if (lo > -CARRIER_LEN / 2 + 1) {
        const cap = addSectionCap(clone, -lo, islBox, { shipType: this.shipType, seed: fracSeed(this._brkSeed, segIdx * 2, hit.lz), hot: hotCut, hitLx: hit.lx, zDir: 1 });
        if (cap) capMeshes.push(cap);
        petalGroups.push(addTornPetals(clone, -lo, +1, { shipType: this.shipType, seed: fracSeed(this._brkSeed, segIdx * 2, hit.lz), hot: hotCut, hitLx: hit.lx, tensionSide, detonation: hotCut }));
        cutFaces.push({ lx: 0, ly: this.deckYAt(-lo), lz: -lo });
      }
      if (hi < CARRIER_LEN / 2 - 1) {
        const cap = addSectionCap(clone, -hi, islBox, { shipType: this.shipType, seed: fracSeed(this._brkSeed, segIdx * 2 + 1, hit.lz), hot: hotCut, hitLx: hit.lx, zDir: -1 });
        if (cap) capMeshes.push(cap);
        petalGroups.push(addTornPetals(clone, -hi, -1, { shipType: this.shipType, seed: fracSeed(this._brkSeed, segIdx * 2 + 1, hit.lz), hot: hotCut, hitLx: hit.lx, tensionSide, detonation: hotCut }));
        cutFaces.push({ lx: 0, ly: this.deckYAt(-hi), lz: -hi });
      }
    }
    clone.position.set(this.x, this.y, this.z);
    // v1.7.7 item 6: the piece keeps its own flex half's rotation
    // (±hinge/2, see _breakHingeFor) so the bend survives the
    // transition — the old full-hinge value snapped it on release.
    clone.rotation.set(this.pitch + (this.breakFlex || 0), -this.heading, this.roll + this._breakHingeFor(seg) + (this._breakList || 0));
    // v1.4.0 mass (audit F4 + research §4.2): tumble comes from the
    // off-centre blast/hinge geometry, not coin flips — and is capped
    // by piece size: ω_roll ≤ 21/L rad/s (a 60 m piece ≤ 0.35 rad/s,
    // 20°/s; a 150 m half-ship ≤ 0.14 rad/s), pitch/yaw ≤ half that.
    // Nearest-blast pieces tumble fastest. Rates decay τ=8 s in air
    // (BreakupPiece.update); they never increase after release except
    // for the water-impact pitch kick.
    // v1.6.0 duplicates fix (B): the piece is built with NO motion here.
    // Ejection/tumble/cookoffs/bornT are armed at RELEASE time
    // (_armPiece) — for an immediate release that is this same call; for
    // a held piece it is the release loop, seconds later. The arm draws
    // from the same per-segment seeded RNG, so a held piece arms with
    // exactly the values an immediate release would have had.
    const piece = new BreakupPiece(ctx.scene, clone, 0, 0, 0, 0, 0, 0);
    if (held) { piece.held = true; piece.group.visible = false; } // v1.6.0 perf: pre-built held pieces stay hidden until the first release flips them visible (the intact group shows the ship until then)
    else this._armPiece(ctx, seg, piece);
    piece.clipMats = clipMats;
    piece.segLen = hi - lo; // v1.4.0 (item 6): wreckage field size
    piece.massKg = this.massKg; // v1.9.0: battleship sections carry her extra mass
    piece.segLo = lo; piece.segHi = hi; piece.segCentre = segCentre; piece.segKind = seg.kind; // solidity: real section bounds (collisions.js)
    // v1.6.0 S2: diagonal-cut metadata for the two-box OBB — which
    // ends are diagonal cuts (a hull end is not a cut).
    piece.diagAngle = diagAngle || 0;
    piece.diagLo = !!diagAngle && lo > -CARRIER_LEN / 2 + 1;
    piece.diagHi = !!diagAngle && hi < CARRIER_LEN / 2 - 1;
    // v1.6.7 partition audit: the source region this piece claims in
    // the intact carrier's local frame (d = distance along the hull
    // from midships; local z = -d). 'seg' = full cross-section over
    // [lo, hi]; 'wedge' = the same span cut by one diagonal plane;
    // 'half' = one side (x<=0 port / x>=0 starboard) over [lo, hi].
    piece.srcRegion = { type: (seg.kind === 'longPort' || seg.kind === 'longStbd') ? 'half' : (diagAngle ? 'wedge' : 'seg'), lo, hi, half: seg.half || null, diagAngle: diagAngle || 0, clipLo, clipHi, loTransverse: !!seg._loTransverse, hiTransverse: !!seg._hiTransverse }; // v1.7.2 audit §2: core-range truncation, null when not applied
    piece.carrierName = this.name;
    // v1.5.0: per-piece fall identity. A longitudinal half is half
    // the ship's width over its own length, so its mass/area fraction
    // is 0.5 × (its length / the ship's length) — v1.7.7 item 5 (Gap 6):
    // the old code gave every longitudinal piece 0.5, so the two
    // starboard pieces each claimed half the ship (sum 1.5 with the
    // port half) and each was ~2× too heavy in collision impulses.
    // massFrac and areaFrac scale together, so the mass/area ratio —
    // and hence the terminal velocity — was already right; only the
    // absolute mass (collision deflection, buoyancy accounting) was
    // wrong. The port half is full-length, so it still gets 0.5.
    if (seg.kind === 'longPort' || seg.kind === 'longStbd') {
      const frac = 0.5 * (hi - lo) / CARRIER_LEN;
      piece.massFrac = frac; piece.areaFrac = frac;
      piece.halfBeamOverride = 21;
      piece.centreLocal = { x: seg.half === 'port' ? -21 : 21, y: 0, z: 0 };
    }
    // v1.5.0 §3 flutter: a long flat piece rocks with growing amplitude.
    if ((hi - lo) > 100 && Math.abs(this.pitch) < 0.2) piece.rockAmp = 0.03;
    piece.burning = this.fires.length > 0 || reason === 'fire' || reason === 'detonation';
    // v1.4.0 solidity: a piece is its parent's own hull — it must
    // never collide with the parent while the parent is breaking up
    // (the piece is born inside the parent's OBB; resolving that
    // overlap shoved pieces vertically at the 12 m/s push-apart cap
    // and zeroed their fall speed). Pieces still collide with every
    // OTHER carrier and with each other.
    piece.parentCarrier = this;
    piece.reason = reason;
    piece.capMeshes = capMeshes;
    piece.petalGroups = petalGroups;
    piece.cutFaces = cutFaces;
    piece.refreshClipPlanes(); // aim the planes before the first frame
    this.pieces.push(piece);
    // v1.6.0 duplicates fix (B): the release count advances at RELEASE,
    // not at held-spawn — a held piece is still part of the ship.
    if (!held) this._breakReleased++;
    return piece;
  }
  // v1.6.0 duplicates fix (B): arm a built piece for release — ejection
  // velocities, tumble rates, cook-off transfer, bornT, sink duration.
  // This is the ejection block _separatePiece used to run inline, moved
  // verbatim (same per-segment seeded RNG, same draw order), so the
  // values are identical to an immediate release; only the moment they
  // are applied moves. Also re-derives the piece's integrated state
  // (y/roll/pitch/heading) from its group, which the carrier has been
  // driving while the piece was held.
  _armPiece(ctx, seg, piece) {
    const plan = this._breakPlan;
    const { lo, hi, centre: segCentre } = seg;
    const { severity, cutOff, hit, reason } = plan;
    const segIdx = plan.segments.indexOf(seg);
    // v1.4.0 mass (audit F4 + research §4.2): tumble comes from the
    // off-centre blast/hinge geometry, not coin flips — and is capped
    // by piece size: ω_roll ≤ 21/L rad/s (a 60 m piece ≤ 0.35 rad/s,
    // 20°/s; a 150 m half-ship ≤ 0.14 rad/s), pitch/yaw ≤ half that.
    // Nearest-blast pieces tumble fastest. Rates decay τ=8 s in air
    // (BreakupPiece.update); they never increase after release except
    // for the water-impact pitch kick.
    const rng = mulberry32(fracSeed(this._brkSeed, segIdx, hit.lz) + 991);
    const L = Math.max(20, hi - lo);
    const rollCap = 21 / L, pitchCap = rollCap / 2, yawCap = rollCap / 2;
    const dHit = Math.abs(segCentre - cutOff);
    const nearF = 1 + 0.5 * (1 - Math.min(1, dHit / 150));
    const away = Math.sign(segCentre - cutOff) || (rng() < 0.5 ? 1 : -1);
    const rollBase = (0.15 + 0.35 * severity) * nearF;
    const rollRate = Math.max(-rollCap, Math.min(rollCap, rollBase)) * away;
    const pitchRate = Math.max(-pitchCap, Math.min(pitchCap, (0.1 + 0.2 * severity) * nearF)) * (hit.lx >= 0 ? 1 : -1);
    const yawRate = Math.max(-yawCap, Math.min(yawCap, 0.02 + 0.03 * severity)) * (rng() < 0.5 ? 1 : -1);
    // v1.4.0 ejection velocities by kill type (research §4.1, Gurney:
    // large sections are mass-dominated so section velocity is tens of
    // m/s, not km/s). All add to the inherited velocity; total
    // horizontal speed is capped at 25 m/s.
    const fwd = plan.fwd;
    let along = 0, up = 0, lat = 0;
    if (reason === 'detonation') {
      along = (18 * Math.exp(-dHit / 120) + 4) * (0.85 + rng() * 0.3); // 8–18 m/s
      up = 3 + rng() * 5;
      lat = (2 + rng() * 4) * (rng() < 0.5 ? 1 : -1); // radial out of the blast
    } else if (reason === 'water impact') {
      const shatter = plan.segments.length >= 4;
      along = shatter ? 4 + rng() * 6 : 2 + rng() * 2; // 4–10 / 2–4 m/s
      lat = shatter ? (2 + rng() * 3) * (rng() < 0.5 ? 1 : -1) : 0;
      up = shatter ? 2 + rng() * 2 : 0;
    } else {
      along = 2 + rng() * 4; // structural: 2–6 m/s, gravity owns the rest
    }
    // v1.5.0 D2: the halves separate LATERALLY (side-by-side, not
    // end-to-end) — the capsule push-apart in collisions.js handles
    // lateral separation on the SAT axes.
    if (seg.kind === 'longPort' || seg.kind === 'longStbd') {
      lat = (seg.half === 'port' ? -1 : 1) * (7 + rng() * 4);
      along = (rng() - 0.5) * 4;
      up = 1 + rng() * 2;
    }
    // Radial-outward component for detonation: away from the blast
    // point in the horizontal plane (here approximated by the
    // along-hull away direction + the lateral term above).
    const rx = -fwd.z, rz = fwd.x; // hull-right in XZ
    let vx = (this.vx || 0) + plan.impactVx + fwd.x * away * along + rx * lat;
    let vz = (this.vz || 0) + plan.impactVz + fwd.z * away * along + rz * lat;
    const hSpeed = Math.hypot(vx, vz);
    if (hSpeed > 25) { vx *= 25 / hSpeed; vz *= 25 / hSpeed; }
    // v1.7.7 item 6: arm with the LIVE vertical velocity at release,
    // not the fallVy captured in breakUp() — the carrier keeps
    // accelerating through the 0.8–2.6 s breakup, so the captured value
    // was stale by 9–25 m/s (a piece could spawn moving UP while its
    // ship fell at −12.75 m/s). A carrier that was alive at the kill
    // keeps the captured value (it was not falling then).
    piece.vy = (this.state === 'falling' ? this.vy : plan.fallVy) + up;
    piece.vx = vx; piece.vz = vz;
    piece.rollRate = rollRate; piece.pitchRate = pitchRate; piece.yawRate = yawRate;
    piece.y = piece.group.position.y;
    piece.roll = piece.group.rotation.z; piece.pitch = piece.group.rotation.x; piece.heading = -piece.group.rotation.y;
    piece.burning = this.fires.length > 0 || reason === 'fire' || reason === 'detonation';
    // v1.5.0 D11: cook-offs whose clock falls after this release ride
    // on the piece (times re-based to seconds after bornT).
    piece.cookoffs = plan.cookoffs
      .filter(ck => ck.segIdx === segIdx && !ck.fired)
      .map(ck => { ck.fired = true; return { at: Math.max(0.1, ck.at - (seg.releaseBreakT || 0)), size: ck.size, fired: false }; });
    piece.bornT = ctx.time || 0;
    // v1.4.0 mass (audit F11): sinking duration from size —
    // v_max = 3.5·√(60/segLen) m/s, clamped 2–6 m/s, so a 150 m
    // half-ship sinks slower than a 20 m fragment.
    // v1.4.1: ±20% per piece (seeded), so identical-size pieces do
    // not sink in lockstep.
    const vMaxPiece = Math.max(2, Math.min(6, 3.5 * Math.sqrt(60 / L)));
    piece.sinkDur = 110 / vMaxPiece * (0.85 + rng() * 0.4); // max descent rate = 2·drop/dur (drop >= 55 m, see the sink branch)
    piece.held = false;
  }
  // v1.6.0 duplicates fix (B): release a held piece at its releaseAt.
  // A pulverised held segment bursts instead of becoming a piece — its
  // held group is removed first, so the burst replaces it in the same
  // frame instead of doubling it. Removing a never-released held
  // section from c.pieces is not the v1.6.0 Item-2 case (a wreck
  // leaving the array) — it never existed as an independent piece.
  _releaseHeldPiece(ctx, seg) {
    const piece = seg._heldPiece;
    seg._heldPiece = null;
    if (!piece) return;
    this._armPiece(ctx, seg, piece);
    piece.group.visible = true; // v1.6.0 perf: a piece released before the first-release flip (or pre-built hidden) shows now
    this._breakReleased++;
  }
  // v1.7.2: slope tilt — a wreck resting on a slope tilts to match the
  // local floor gradient instead of sitting level. To first order the
  // tilt that aligns the hull with the floor is pitch = -atan(gz),
  // roll = +atan(gx) (world-frame: the ship's up aligns with the floor
  // normal). Applied at the rest moment, before _floorRestY() snaps the
  // lowest corner onto the floor. Signs verified by probe (rest corner
  // heights vs floorY at the corners).
  _applyFloorSlope() {
    const s = floorSlope(this.x, this.z);
    this.pitch += -Math.atan(s.gz);
    this.roll += Math.atan(s.gx);
  }
  // v1.7.2 (sinking solidity): the lowest box-corner offset of this
  // carrier's live attitude — how far below the origin the lowest
  // corner of the hull box (x ±42, keel -34, island top +34, z ±166)
  // sits. Negative. _floorRestY() and _restYOn() both derive from it.
  boxMinOff() {
    this.group.updateWorldMatrix(true, false);
    const m = this.group.matrixWorld.elements;
    let minOff = Infinity;
    for (const x of [-42, 42]) for (const y of [-34, 34]) for (const z of [-166, 166]) {
      const off = m[1] * x + m[5] * y + m[9] * z;
      if (off < minOff) minOff = off;
    }
    return minOff;
  }
  // v1.9.1 (sunk rule): the highest box-corner offset at the live
  // attitude — the mirror of boxMinOff. The box top (+34 m, island /
  // mast top at level attitude) is the ship's highest point for the
  // point-of-no-return test: when y + boxMaxOff() passes below the
  // local sea surface she is fully submerged. The real mast tip sits
  // ~+25 m, inside the +34 m box, so the test is conservative by
  // ~9 m — she is declared sunk a little after her mast tip goes
  // under, not before. The battleship's tower top is ~+24 m, so her
  // box-top test is conservative by ~10 m in the same direction.
  boxMaxOff() {
    this.group.updateWorldMatrix(true, false);
    const m = this.group.matrixWorld.elements;
    let maxOff = -Infinity;
    for (const x of [-42, 42]) for (const y of [-34, 34]) for (const z of [-166, 166]) {
      const off = m[1] * x + m[5] * y + m[9] * z;
      if (off > maxOff) maxOff = off;
    }
    return maxOff;
  }
  // v1.8.2 (contact): the VISUAL hull-bottom offset at one
  // carrier-local (lx, lz) — the rotated heightfield value there, or
  // null when the field has no hull there. Same single-point lookup
  // as the piece's (carrier-local coords, full field, no shift).
  visualBottomOffAt(lx, lz) {
    const f = buildHullBottomField(this.template.group);
    if (!f) return null;
    const ix = Math.round((lx - f.x0) / f.dx), iz = Math.round((lz - f.z0) / f.dz);
    if (ix < 0 || ix >= f.nx || iz < 0 || iz >= f.nz) return null;
    const by = f.data[iz * f.nx + ix];
    if (!isFinite(by)) return null;
    this.group.updateWorldMatrix(true, false);
    const m = this.group.matrixWorld.elements;
    return m[1] * lx + m[5] * by + m[9] * lz;
  }
  // v1.8.2 (contact): the WORLD position of the visual bottom point at
  // carrier-local (lx, lz) — see BreakupPiece.visualBottomPointAt.
  visualBottomPointAt(lx, lz) {
    const f = buildHullBottomField(this.template.group);
    if (!f) return null;
    const ix = Math.round((lx - f.x0) / f.dx), iz = Math.round((lz - f.z0) / f.dz);
    if (ix < 0 || ix >= f.nx || iz < 0 || iz >= f.nz) return null;
    const by = f.data[iz * f.nx + ix];
    if (!isFinite(by)) return null;
    this.group.updateWorldMatrix(true, false);
    const m = this.group.matrixWorld.elements;
    return {
      x: m[0] * lx + m[4] * by + m[8] * lz + m[12],
      y: m[1] * lx + m[5] * by + m[9] * lz + m[13],
      z: m[2] * lx + m[6] * by + m[10] * lz + m[14],
      off: m[1] * lx + m[5] * by + m[9] * lz,
    };
  }
  // v1.7.2 (true sinking/rest): the VISUAL lowest hull point's offset
  // below the origin at the live attitude — min over the hull-bottom
  // heightfield of the rotated bottom height. Negative. Cached by
  // attitude (recomputed when roll/pitch/heading move >1°); null when
  // the heightfield is unavailable (falls back to the box). The box
  // corner (boxMinOff) is ~13 m below the real hull at small list, so
  // the visual offset is what the rest snap and the stack gate use.
  _visualLowOff() {
    const f = buildHullBottomField(this.template.group);
    if (!f) return null;
    const c = this._visCache;
    let minOff;
    if (c && c.lowOff !== undefined
      && Math.abs(this.roll - c.roll) < 0.017 && Math.abs(this.pitch - c.pitch) < 0.017
      && Math.abs(this.heading - c.heading) < 0.017) {
      minOff = c.lowOff;
    } else {
      this.group.updateWorldMatrix(true, false);
      const m = this.group.matrixWorld.elements;
      minOff = Infinity;
      let minX = 0, minZ = 0;
      for (let iz = 0; iz < f.nz; iz++) {
        for (let ix = 0; ix < f.nx; ix++) {
          const by = f.data[iz * f.nx + ix];
          if (!isFinite(by)) continue;
          const lx = f.x0 + ix * f.dx, lz = f.z0 + iz * f.dz;
          const off = m[1] * lx + m[5] * by + m[9] * lz;
          if (off < minOff) {
            minOff = off;
            // v1.8.2 (contact): track the lowest point's world (x, z)
            // too — the stack gate and the support pass measure the
            // gap at the lowest point, not the centre.
            minX = m[0] * lx + m[4] * by + m[8] * lz + this.x;
            minZ = m[2] * lx + m[6] * by + m[10] * lz + this.z;
          }
        }
      }
      if (!isFinite(minOff)) return null;
      this._visCache = this._visCache || {};
      this._visCache.roll = this.roll; this._visCache.pitch = this.pitch; this._visCache.heading = this.heading;
      this._visCache.lowOff = minOff;
      this._visCache.lowX = minX; this._visCache.lowZ = minZ;
    }
    // v1.7.7: the ventral turret (not in the heightfield) — applied on
    // EVERY call, cached or not, because the core range can change
    // under the same attitude (a crippled core clip). Included unless
    // this is a clipped core that does not contain the turret (core
    // range in d-units; turret d [134, 158]).
    if (!this._coreRange || (this._coreRange[0] <= 158 && this._coreRange[1] >= 134)) {
      this.group.updateWorldMatrix(true, false);
      // v1.9.0: the battleship has no ventral turret — her lowest
      // point is the hull field alone (her deck turrets sit above
      // the deck and never lower the bottom).
      if (this.shipType !== 'helibattleship') {
        const tOff = turretLowOff(this.group.matrixWorld.elements);
        if (tOff < minOff) {
          minOff = tOff;
          // v1.8.2 (contact): the turret is the lowest point — its world
          // (x, z) is the bow's (local z ~ -146, the turret d-range
          // midpoint). The cached lowX/lowZ are updated so the stack
          // gate reads the gap under the turret, not under the keel.
          const m = this.group.matrixWorld.elements;
          this._visCache = this._visCache || {};
          this._visCache.lowX = m[0] * 0 + m[4] * -21.1 + m[8] * -146 + this.x;
          this._visCache.lowZ = m[2] * 0 + m[6] * -21.1 + m[10] * -146 + this.z;
        }
      }
    }
    return minOff;
  }
  // v1.7.2 (true sinking/rest): the origin altitude at which the
  // VISUAL lowest hull point sits 1.5 m below the LOCAL floor (burial
  // into sediment) — min over the heightfield of (rotated bottom
  // height − local floor at that world point), so a sloping floor
  // under the ship is handled (the uphill end does not float).
  // y-independent: restY = -1.5 − min(rotY − floorY). Cached by
  // attitude + (x, z); null when the heightfield is unavailable.
  _visualFloorRestY() {
    const f = buildHullBottomField(this.template.group);
    if (!f) return null;
    const c = this._visCache;
    if (c && c.floorRestY !== undefined
      && Math.abs(this.roll - c.roll) < 0.017 && Math.abs(this.pitch - c.pitch) < 0.017
      && Math.abs(this.heading - c.heading) < 0.017
      && Math.abs(this.x - c.x) < 5 && Math.abs(this.z - c.z) < 5) return c.floorRestY;
    this.group.updateWorldMatrix(true, false);
    const m = this.group.matrixWorld.elements;
    let minVal = Infinity;
    for (let iz = 0; iz < f.nz; iz++) {
      for (let ix = 0; ix < f.nx; ix++) {
        const by = f.data[iz * f.nx + ix];
        if (!isFinite(by)) continue;
        const lx = f.x0 + ix * f.dx, lz = f.z0 + iz * f.dz;
        // World X/Z from the rotation rows + the Carrier's own x/z
        // (authoritative; the group's position is stale by a frame
        // mid-update). wy is the height RELATIVE to the origin
        // (translation excluded): restY is y-independent, so use the
        // origin's own x/z for the floor lookup.
        const wx = m[0] * lx + m[4] * by + m[8] * lz + this.x;
        const wy = m[1] * lx + m[5] * by + m[9] * lz;
        const wz = m[2] * lx + m[6] * by + m[10] * lz + this.z;
        const v = wy - floorY(wx, wz);
        if (v < minVal) minVal = v;
      }
    }
    if (!isFinite(minVal)) return null;
    const restY = -1.5 - minVal;
    this._visCache = this._visCache || {};
    this._visCache.roll = this.roll; this._visCache.pitch = this.pitch; this._visCache.heading = this.heading;
    this._visCache.x = this.x; this._visCache.z = this.z;
    this._visCache.floorRestY = restY;
    // Keep lowOff in sync (same attitude): the min rotated bottom
    // height is the min wy above (without the floor term).
    return restY;
  }
  // v1.6.0 Item 2: the origin altitude at which this carrier's lowest
  // VISUAL hull point sits 1.5 m below the LOCAL floor (v1.7.2: the
  // visual rest, not the box corner — the box corner is in empty space
  // and left the hull floating +7..+13 m). Falls back to the box
  // version when the heightfield is unavailable.
  _floorRestY() {
    const v = this._visualFloorRestY();
    if (v !== null && v !== undefined) return v;
    return floorY(this.x, this.z) - this.boxMinOff();
  }
  // v1.7.2 (sinking solidity): the origin altitude at which this
  // carrier's lowest VISUAL hull point touches a surface at world
  // height surfaceY (a wreck's deck, not the seabed) — gap 0 on a
  // hard deck (no burial into a deck; the 1.5 m burial is for the
  // sediment floor only). Used with _supportTop, the support surface
  // the collision pass found below her. Falls back to the box version.
  _restYOn(surfaceY) {
    const lo = this._visualLowOff();
    if (lo !== null && lo !== undefined) return surfaceY - lo;
    return surfaceY - this.boxMinOff();
  }
  // v1.7.2 (sinking solidity): the origin altitude at which this
  // carrier rests on her current support (see _supportTop, set every
  // frame by the collision pass), or -Infinity when she has no support
  // below her and rests on the seabed instead.
  _supportRestY() {
    return (this._supportTop !== undefined && this._supportTop > -1e8)
      ? this._restYOn(this._supportTop) : -Infinity;
  }
  // v1.7.2 (sinking solidity): world height of this carrier's deck at
  // world (x, z) — the surface another wreck rests on when she lands
  // on this one. The deck is SLOPED (bow -4.65 m, stern +0.86 m, see
  // DECK_PROFILE), so the height is the sloped deck surface, not a
  // flat plane: the local (lx, lz) of the query is recovered from the
  // live matrix (two iterations — the deck slope couples y into the
  // transform), the deck height is deckLocalYAt(lz) clamped into the
  // deck's half-width at that station, and the local deck point is
  // transformed back to world height. Only valid while the deck faces
  // up (deck normal n.y > 0.7 — upright or moderately listed); for a
  // ship on her side or inverted the top surface is the side shell or
  // the keel, and the hull-box top face (topFaceHeightAt) is used
  // instead. Known approximation: the island wedge (a ~5% footprint
  // rising to +34) is NOT in this surface — a body landing exactly on
  // the island rests at deck level. Measured in the v1.7.2 solidity
  // probe and reported as a residual.
  deckTopAt(x, z) {
    this.group.updateWorldMatrix(true, false);
    const m = this.group.matrixWorld.elements;
    const ny = m[5]; // deck normal (local +Y) world Y component
    if (ny <= 0.7) {
      return topFaceHeightAt(this.group.matrixWorld, { x: 0, y: -16.5, z: 0 }, { x: 42, y: 17.5, z: 166 }, x, z);
    }
    // Inverse rotation (transpose — orthonormal) + translation.
    let lx = 0, lz = 0;
    let wy = this.y;
    for (let it = 0; it < 2; it++) {
      const dx = x - m[12], dy = wy - m[13], dz = z - m[14];
      lx = m[0] * dx + m[1] * dy + m[2] * dz;
      lz = m[8] * dx + m[9] * dy + m[10] * dz;
      const lycl = Math.max(-166, Math.min(166, lz));
      const wHalf = deckHalfWidthAt(lycl);
      const lxC = Math.max(-wHalf, Math.min(wHalf, lx));
      const deckY = this.deckYAt(lycl);
      wy = m[13] + m[1] * lxC + m[5] * deckY + m[9] * lycl;
    }
    return wy;
  }
  // v1.9.14: aim the crippled-core clip planes at the live group
  // transform. The rested branch returns early and never reached
  // the end-of-update aiming, so a rested core that kept sliding/
  // settling carried frozen world clip planes — the hull visually
  // sheared against its own clip. Called from rested + end of
  // update (temporal rested verification in the v1914 probe).
  _aimCoreClip() {
    if (!this._coreClipMats || !this._coreClipMats.length || this.state === 'gone') return;
    this.group.updateMatrix();
    this.group.matrixWorld.copy(this.group.matrix);
    for (const m of this._coreClipMats) {
      const locals = m.userData.clipLocals;
      if (!locals) continue;
      for (let i = 0; i < locals.length; i++) m.clippingPlanes[i].copy(locals[i]).applyMatrix4(this.group.matrixWorld);
    }
  }
  update(dt, ctx) {
    // Breakup pieces always update.
    for (const p of this.pieces) p.update(dt, ctx);
    // v1.6.0 Item 2: pieces are NEVER removed from c.pieces any more —
    // the old `filter(p => !p.gone)` deleted a wreck from the array the
    // same frame it went 'gone', so it could never rest on the seabed or
    // stay selectable. Wrecks now go to state 'rested' and stay in the
    // array (and visible) for the rest of the round.
    // v1.4.0 progressive breakup: drive phases 1–3 on the intact
    // group while it is coming apart; updateBreakup() returns true
    // once the last piece has released (state now 'gone').
    if (this.breakState !== 'none') {
      if (this.updateBreakup(dt, ctx)) return;
    }
    if (this.state === 'gone') return;
    if (this.state === 'rested') {
      // v1.7.4: a wreck on the seabed keeps settling onto her broad
      // faces instead of freezing at the sink list — a hull that came
      // down listed 10-30 deg rolls off her bilge onto her keel/deck,
      // on the local slope, at <=0.05 rad/s (same cap as the pieces).
      // A CAPSIZED hull (on her flank, |roll| >= 60 deg) stays put:
      // her low centre of gravity cannot lift itself back over the
      // bilge with no energy input, and the flank IS a broad face
      // (the flank becomes the contact face above ~63 deg for this
      // hull form) — not a narrow edge. The y re-snap keeps her
      // lowest point on the floor (or her support) while she settles.
      // Rotors stay stopped: this returns before the spool loop below.
      if (Math.abs(this.roll) < 1.05) {
        const sl = floorSlope(this.x, this.z);
        // v1.9.1 (rest attitude): cap the floor-slope target at
        // REST_SLOPE_CAP — same rule as the pieces (see
        // _settleRestAttitude): a wrecked ship never settles steeply
        // tilted. The capsize exception above is unchanged (a
        // capsized hull stays on her flank by design).
        const rollTarget = Math.max(-REST_SLOPE_CAP, Math.min(REST_SLOPE_CAP, Math.atan(sl.gx)));
        const pitchTarget = Math.max(-REST_SLOPE_CAP, Math.min(REST_SLOPE_CAP, -Math.atan(sl.gz)));
        const rollErr = rollTarget - this.roll;
        this.roll += Math.max(-0.05 * dt, Math.min(0.05 * dt, rollErr));
        const pitchErr = pitchTarget - this.pitch;
        this.pitch += Math.max(-0.05 * dt, Math.min(0.05 * dt, pitchErr));
        this.group.rotation.set(this.pitch, -this.heading, this.roll);
        const _flRest = this._floorRestY(), _spRest = this._supportRestY();
        // v1.9.1 (rest attitude): slide down-slope while the ground
        // is over the cap, as the pieces do — a level 333 m hull on
        // a 40 deg slope would otherwise bridge ~200 m in the air at
        // her uphill end. Not on a support (the support top, not the
        // seabed, is her ground there).
        const _slopeAng = Math.acos(Math.min(1, Math.max(-1, 1 / Math.sqrt(1 + sl.gx * sl.gx + sl.gz * sl.gz))));
        const _gl = Math.hypot(sl.gx, sl.gz);
        if (_slopeAng > REST_SLOPE_CAP && _gl > 1e-6 && _spRest <= _flRest) {
          const _sp = Math.min(REST_SLIDE_MAX_M_S, Math.max(0.5, (_slopeAng - REST_SLOPE_CAP) * 8));
          this.x += (sl.gx / _gl) * _sp * dt;
          this.z += (sl.gz / _gl) * _sp * dt;
          this.group.position.x = this.x;
          this.group.position.z = this.z;
          this.y = Math.max(this._floorRestY(), this._supportRestY());
        } else {
          this.y = Math.max(_flRest, _spRest);
        }
        this.group.position.y = this.y;
      }
      this._aimCoreClip(); // v1.9.14: rested/sliding core clip follows the hull
      return;
    }
    // v1.4.0 rotor spool (spec §2.4): spin rate follows rotor demand —
    // throttle first (the lift fans hold the ship up), forward speed
    // second, a touch more while climbing — with a 6 s first-order lag,
    // so the fans visibly work in step with the carrier and a 38 m fan
    // no longer reads as full-speed in the first second. A pod
    // destroyed mid-spool winds down with the same lag. Throttle is a
    // TOTAL lift demand shared over the surviving fans, so losing a pod
    // makes the survivors spin harder (throttle/lift) up to the 1.15
    // cap — they compensate, they do not all slow down (the old
    // x lift factor that slowed every fan when one pod died is gone).
    // Counter-rotating diagonal pairs spin opposite ways.
    for (const pod of this.pods) {
      if (!pod.rotorSpin) continue;
      const fPod = this._podFrac(pod);
      const demand = (this.state === 'sinking' || this.state === 'gone' || this.state === 'capsizing') ? 0
        : Math.max(0, Math.min(1.15, this.throttle / Math.max(this.liftFrac, 0.25) + 0.1 * (Math.abs(this.forwardSpeed) / 20) + (this.vy > 1 ? 0.05 : 0)));
      let target = pod.alive ? 30 * demand * Math.max(0.2, fPod) : 0;
      // v1.5.0 §3 windmilling: an attached-but-unpowered pod in
      // freefall windmills in the airstream (~4 rad/s) instead of
      // stopping dead — it reads as "still alive", and it spins while
      // the ship falls. (Zero-throttle pods at hover demand spin at
      // 30*demand; only the unpowered fall windmills.)
      if (pod.alive && this.state === 'falling' && (this.liftThrustNow || 0) < 0.1) target = 4;
      // v1.8.1: spin lag grows with pod damage — a damaged fan's drive
      // is weaker, so it spools slower (tau 6 s healthy, up to ~17 s
      // near death, capped at f = 0.35). The target RPM still scales
      // linearly with health above; only the lag deepens. Dead pods
      // keep the 6 s spin-down (a dead fan coasts down on the old tau).
      const spinTau = pod.alive ? this.spoolTau / Math.max(0.35, fPod) : this.spoolTau;
      pod.spinRate += (target - pod.spinRate) * (1 - Math.exp(-dt / spinTau)); // spool lag
      pod.spinAngle += pod.spinRate * dt * pod.spinDir;
      pod.rotorSpin.rotation.y = pod.spinAngle;
      // v1.4.1 film beat (Winter Soldier/ILM): a struck engine
      // wobbles — the fan disc tilts and shudders on its axis while
      // it still spins, decaying over ~1 s. Tilt only; the spin
      // rate/direction and the duct housing are untouched.
      // v1.9.6: the wobble rides ON TOP of the damage tilt
      // (pod.dmgTiltX/Z, set at band 2+ in _dmgPodRotor) and the
      // reset restores the tilt instead of 0 — the per-frame code
      // writes these rotations every frame, so a one-time tilt here
      // would be overwritten. A healthy pod has no tilt, so this is
      // identical to before for undamaged pods.
      const wobEff = Math.max(pod.wobble, (1 - fPod) * 0.35);
      const tiltX = pod.dmgTiltX || 0, tiltZ = pod.dmgTiltZ || 0;
      if (wobEff > 0.01) {
        pod.wobble *= Math.exp(-dt * 0.8);
        const w = wobEff * 0.04 * Math.sin(ctx.time * 9 + pod.spinAngle * 0.5);
        pod.rotorSpin.rotation.x = w + tiltX;
        pod.rotorSpin.rotation.z = w * 0.7 + tiltZ;
      } else if (pod.rotorSpin.rotation.x !== tiltX || pod.rotorSpin.rotation.z !== tiltZ) {
        pod.rotorSpin.rotation.x = tiltX;
        pod.rotorSpin.rotation.z = tiltZ;
      }
      if (pod.blur) pod.blur.material.opacity = 0.10 + 0.22 * Math.max(0, Math.min(1, pod.spinRate / 30)); // v1.2.1: fan disc reads solid from below
      // v1.7.0 graded lift: a pod below 25% thrust vents a thin grey
      // smoke trail while alive — gated hard on the v1.6.4 orb-line
      // rule (controlled level flight only: alive, not breaking up,
      // lift at/above hover). Dies the moment the ship leaves alive.
      // v1.8.0: smoke vents in LEVEL flight only (vy >= -1, the
      // v1.4.2 "descent arrested" threshold). A ship descending at
      // 5-7 m/s in controlled flight still passed the liftThrust >= 1
      // gate and vented every 0.15-0.5 s, leaving a dotted column
      // hanging in the air behind her (probed V2a: 852 emissions in
      // one controlled descent; V2c pod vent: 177). The same vy
      // condition is added to all four smoke sites below (pod vent,
      // fire smoke, hurt smoke, smokescreen).
      if (pod.alive && fPod < 0.25 && fPod > 0 && this.state === 'alive' && this.breakState === 'none' && (this.liftThrustNow || 0) >= 1 && this.vy >= -1) {
        pod.smokeT -= dt;
        if (pod.smokeT <= 0) {
          pod.smokeT = 0.5;
          const wp = this.group.localToWorld(new THREE.Vector3(pod.local.x, pod.local.y + 2, pod.local.z));
          // v1.9.13 E: vent wisp inherits ship motion (was
          // world-fixed at 0.5 s cadence — a dotted grey trail
          // hanging behind the pod at speed).
          const pv = ctx.vfx.spawnSprite(wp.x, wp.y, wp.z, 1.2, 6, 6, 0.15, 0x9a9a9a, 0.22);
          pv.vx = this.vx * 0.85; pv.vy = this.vy * 0.5 + 1; pv.vz = this.vz * 0.85;
          this._smokeEmitted++; // v1.7.5 probe counter (orb-gate check)
        }
      }
    }
    // Island radar bar sweeps while the carrier lives.
    if (this.radar && this.state === 'alive') this.radar.rotation.y += dt * 1.5;
    // v1.7.5: smoke STATE + capsize risk, tracked every frame for a
    // live ship (emission stays at the gated sites below — this block
    // only tracks the state). Smoke level: 0 while healthy (hp >=
    // 70%), ramping to 1 as the hull falls toward 25%, +0.12 per
    // fire; a deployed screen holds level >= 0.8. Height in metres.
    // Capsize risk: 0 above hp 0.5, ramping to 1 at the D8 threshold
    // (0.35), where the capsize diversion arms — one warning on
    // crossing, reset if she recovers past 0.4.
    if (this.state === 'alive') {
      const sm = this.smoke;
      sm.coolT = Math.max(0, sm.coolT - dt);
      if (sm.deployed) { sm.deployT -= dt; if (sm.deployT <= 0) sm.deployed = false; }
      const dmgLevel = Math.max(0, Math.min(1, (0.7 - this.hpFrac) / 0.45));
      sm.level = Math.max(sm.deployed ? 0.8 : 0, Math.min(1, dmgLevel + 0.12 * this.fires.length));
      sm.height = sm.level <= 0 ? 0 : Math.min(55, 10 + sm.level * 30 + this.fires.length * 3);
      if (this.side === 'enemy' && this.hpFrac < 0.4 && sm.coolT <= 0) this.deploySmoke();
      this.capsizeRisk = this.hpFrac <= 0.35 ? 1 : this.hpFrac >= 0.5 ? 0 : (0.5 - this.hpFrac) / 0.15;
      if (this.capsizeRisk >= 1 && !this._capsizeWarned) {
        this._capsizeWarned = true;
      } else if (this.hpFrac > 0.4) this._capsizeWarned = false;
    }
    // Fires: drain zone HP, spawn flame/smoke, spread.
    // v1.2.0 visuals are tied to the zone and the hit severity — a
    // reactor fire is bigger, hotter and smokier than a pod fire, and
    // a hard hit burns harder. (Drain rate and spread are unchanged.)
    // v1.3.1: the visuals also EVOLVE as the zone burns down — the
    // flame/smoke scale grows with the burn fraction, reactor fires
    // burn white-blue at the core, magazine fires red-orange, and
    // smoke darkens as the fire matures. Hot magazine/reactor fires
    // throw visual-only cook-off bursts as they near burnout.
    this.fireT -= dt;
    for (const f of this.fires) {
      f.t += dt;
      f.intensity = Math.min(1, f.intensity + dt * 0.05);
      // v1.5.0 §6/D12 travelling fire front: the front advances along
      // the deck at 5-10 m/s (frontSpeed, set at ignite), leaving a
      // scorch mark every ~10 m behind it. It runs the deck length
      // and stops at the bow/stern — it never leaves the deck.
      // v1.9.12 (Nicholas, 16 Dec: "Why are the black floating things
      // still there??!! REMOVE THEM."): the mark is a FLAT DECAL MESH
      // now, not the old addScorch billboard sprite. The sprite was
      // the last black-orb emitter: it ignored the fragment clip
      // planes, so _separatePiece/_buildFlexHalf/deck-slice clones
      // each inherited the ship's full 20-dot trail — evenly spaced
      // black orbs arcing through empty sky and sea around wreck
      // fragments (his 16 Dec screenshot). A mesh decal lies on the
      // deck, clips to the fragment segment it belongs to, and can
      // never billboard into a floating orb. See _frontScorch.
      // v1.9.12: the front freezes once she is sinking/capsizing —
      // a drowned fire does not keep travelling the deck painting
      // scorch underwater.
      if (f.frontLz !== undefined && this.state !== 'sinking' && this.state !== 'capsizing') {
        const prevLz = f.frontLz;
        f.frontLz += f.frontDir * f.frontSpeed * dt;
        // v1.9.13 E: front range stops short of the hull tips so
        // the flame column itself never licks past bow/stern.
        if (f.frontLz > 152 || f.frontLz < -152) f.frontDir *= -1;
        f.frontLz = Math.max(-152, Math.min(152, f.frontLz));
        // v1.9.13 Workstream E: the front follows the hull planform
        // — as the deck narrows toward bow/stern (or the front
        // leaves a pod wing), frontLx slides inboard onto solid
        // surface. Before, frontLx was frozen at the ignite point:
        // a wing fire at lx -76 travelled to the bow and burned,
        // glowed, smoked and laid its scorch trail 50 m off the
        // port side over the sea (Nicholas's 16 Dec frame).
        const frontMargin = Math.max(8, (f.height || 12) * 0.55);
        f.frontLx = clampSolidLx(f.frontLx, f.frontLz, frontMargin);
        // The front turns back where the hull narrows below the
        // flame's own footprint — it never burns half off the taper.
        if (solidHalfWidthAt(f.frontLz) < frontMargin + 6) f.frontDir = f.frontLz < 0 ? 1 : -1;
        f.scorchAcc = (f.scorchAcc || 0) + Math.abs(f.frontLz - prevLz);
        if (f.scorchAcc >= 10) {
          f.scorchAcc = 0;
          this._frontScorch(f.frontLx, f.frontLz);
        }
      }
      const zoneScale = f.zone === 'reactor' ? 1.5 : f.zone === 'magazine' ? 1.35 : f.zone === 'deck' ? 1.1 : f.zone.startsWith('pod:') ? 0.85 : 1;
      const sevScale = 0.7 + 0.3 * (f.sev || 1);
      const zoneHpFrac = f.zone.startsWith('pod:')
        ? ((this.pods[+f.zone.split(':')[1]] || { hp: 0 }).hp / 100)
        : (this.zones[f.zone] ? this.zones[f.zone].hp / this.zones[f.zone].max : 0);
      const burnFrac = 1 - Math.max(0, Math.min(1, zoneHpFrac));
      const visScale = zoneScale * sevScale * (0.8 + 0.6 * burnFrac);
      // v1.7.5: fire HEIGHT — the flame column grows as the fire
      // matures (intensity x burn fraction), from half its base
      // height at ignition toward the full height. Tracked per fire
      // (f.height / f.maxHeight) for probes and the roster; the
      // column sprite below renders it.
      const baseH = FIRE_HEIGHT[f.zone.startsWith('pod:') ? 'pod' : f.zone] || 12;
      f.height = baseH * (0.6 + 0.4 * f.intensity) * (0.8 + 0.4 * burnFrac);
      f.maxHeight = Math.max(f.maxHeight || 0, f.height);
      const drain = f.intensity * FIRE_DRAIN_RATE * dt;
      if (f.zone.startsWith('pod:')) {
        const pod = this.pods[+f.zone.split(':')[1]];
        if (pod && pod.alive) { pod.hp -= drain; if (pod.hp <= 0) { this._killPodVisual(pod); if (this.lift <= 0) this.startFall(ctx, 'last lift pod burned out'); } }
      } else {
        const z = this.zones[f.zone];
        if (z) {
          z.hp = Math.max(0, z.hp - drain);
          if (z.hp <= 0 && f.zone === 'reactor') {
            // v1.7.2 freeze fix: detonate() is a no-op for a capsizing
            // or sinking carrier by design (v1.5.0/v1.6.6), and
            // startFall() is a no-op for a non-alive carrier — the old
            // unconditional return froze the ship forever, re-entering
            // the no-op detonation every frame and skipping the state
            // dispatch below. Only skip the dispatch when the
            // detonation actually fired; a spent fire (reactor at 0,
            // no detonation possible) is dropped below so it cannot
            // re-trigger.
            if (this.detonate(ctx, 'reactor')) return;
            f.spent = true;
          }
        }
      }
      if (this.fireT <= 0) {
        // v1.9.13 E: even a frozen front (sinking/capsizing) sits
        // on solid hull — clamp before anything emits from it.
        if (f.frontLx !== undefined) f.frontLx = clampSolidLx(f.frontLx, f.frontLz, Math.max(8, (f.height || 12) * 0.55));
        // v1.5.0: flames burn at the travelling front, not the origin.
        const wp = this.deckPoint(f.frontLx !== undefined ? f.frontLx : f.lx, f.frontLz !== undefined ? f.frontLz : f.lz);
        // v1.5.0 §6: smoke trails BEHIND the ship's motion (forward
        // speed + wind) and vents from the LOW side when she lists —
        // dark oily for fuel/ordnance, white steam for the reactor
        // (smokeCol below, unchanged).
        // v1.9.13 E: the low-side vent offset stops at the hull
        // edge — smoke originates on the ship, not 20 m off her side.
        const vent = Math.abs(this.list) > 0.08
          ? this.deckPoint(clampSolidLx((f.frontLx !== undefined ? f.frontLx : f.lx) + Math.sign(this.list) * 20, f.frontLz !== undefined ? f.frontLz : f.lz, 4), f.frontLz !== undefined ? f.frontLz : f.lz)
          : wp;
        // v1.9.1: per-zone fire ORIGIN height — a bridge fire at deck
        // level is buried inside the island/tower (v1.7.5 audit:
        // bridge fires "partly occluded by the island"). The origin
        // lifts to the structure that is actually burning: the heli
        // island bridge windows sit ~+20 m above the deck (mast
        // surface 25.5 at (20.5, 87)), the BB tower bridge ~+14 m
        // (tower spans −4.2..23.6). Turret roofs are tabled for the
        // day turret fires exist — T1 5.8 / T2 11.8 / T3 11.4 / T4
        // 17.4 local Y — because turret ignition needs a mechanics
        // change (flagged in the v1.9.1 report, not built).
        const originLift = f.zone === 'bridge' ? (this.shipType === 'helibattleship' ? 14 : 20) : 0;
        wp.y += originLift;
        if (vent !== wp) vent.y += originLift; // vent IS wp when she flies level — lift once, not twice
        // v1.9.1: WATERLINE QUENCH — a fire whose origin is below the
        // sea surface throws no flames, embers or smoke (the hull is
        // in the water; the fire is drowned). HP drain and spread
        // above are untouched — mechanics, not visuals.
        const quenched = !!ctx.sea && wp.y < ctx.sea.waveHeight(wp.x, wp.z, ctx.time);
        // v1.9.12: per-fire quench transition — the first tick the
        // waterline takes this fire, it sighs steam at its own
        // origin (once per fire; hysteresis via the latch, so wave
        // wash cannot retrigger it). Sequential drowning, bow to
        // stern / low side first, instead of a binary toggle.
        if (quenched && !f._quenchSteam && (this.state === 'sinking' || this.state === 'capsizing')) {
          f._quenchSteam = true;
          ctx.vfx.steamPuff(wp.x, ctx.sea.waveHeight(wp.x, wp.z, ctx.time), wp.z);
        }
        if (!quenched) {
        const nFl = 3 + Math.floor(f.intensity * 6);
        const fc = f.zone === 'magazine' ? [1, 0.4, 0.15] : [1, 0.65, 0.2];
        for (let i = 0; i < nFl; i++) {
          const col = f.zone === 'reactor' && i % 3 === 0 ? [0.75, 0.85, 1] : fc; // reactor core burns white-blue
          // v1.7.7: flame particles are distributed up the FULL tracked
          // column (was 60%) and are ~50% denser, so a tall fire reads
          // tall AND dense at play distance — WHERE and HOW BADLY, not
          // just "something is burning". Priority: the fire itself must
          // never be the thing the pool drops.
          // v1.7.7 (verify fix): particles 0.8 -> 1.1 x visScale — at
          // 0.8 they were sub-pixel at play distance and the flame
          // read as a faint speckle, not a fire.
          // v1.9.13 E: flame matter inherits the ship's velocity —
          // at 13 m/s the old world-fixed particles lagged up to
          // 26 m astern of the fire that threw them.
          // v1.9.14.1 (Nicholas: floating specks): flame particles
          // are born low in the column (base-weighted) and die
          // inside it — life capped 0.65 s, real gravity — instead
          // of spawning up to 0.9x height and rising tens of metres
          // above the deck as detached golden dots.
          ctx.vfx.spawnParticle(wp.x + (Math.random() - 0.5) * 6, wp.y + 2 + Math.random() ** 2 * f.height * 0.55, wp.z + (Math.random() - 0.5) * 6,
            this.vx + (Math.random() - 0.5) * 2, this.vy + (2 + Math.random() * 2.5) * Math.min(visScale, 1.2), this.vz + (Math.random() - 0.5) * 2, Math.min(0.65, 0.45 * visScale), col[0], col[1], col[2], -2, true);
        }
        // v1.7.7: a hot core particle near the column centre — the
        // bright heart that makes the column read as FIRE, not a
        // diffuse orange ball.
        if (f.intensity > 0.5) {
          ctx.vfx.spawnParticle(wp.x + (Math.random() - 0.5) * 2, wp.y + 2 + Math.random() * f.height * 0.5, wp.z + (Math.random() - 0.5) * 2,
            this.vx + (Math.random() - 0.5) * 1, this.vy + (3 + Math.random() * 2) * Math.min(visScale, 1.2), this.vz + (Math.random() - 0.5) * 1, Math.min(0.45, 0.35 * visScale), 1, 0.9, 0.6, -2, true);
        }
        // v1.7.7: the flame column itself — TWO sprites per tick, not
        // one: a wide outer flame column and a narrower, brighter CORE
        // column (half the width, three-quarters the height, near-white
        // hot). The old single soft sprite was the "diffuse orange glow
        // ball" the audit flagged. Both priority, 0.35 s life.
        // v1.7.7 (verify fix): the first column (0.35 x height wide,
        // opacity 0.55) read as a ~10 px sliver at play distance and
        // vanished against the island and the reactor's steam plume.
        // Widened to 0.5 x height (still a 2:1 column, not a blob) and
        // opacity 0.55 -> 0.7, core 0.18 -> 0.28 x height, so the
        // column reads at play distance.
        // v1.9.1: 'fire' (additive fireTex — the column GLOWS now),
        // outer 0.5 -> 0.6 x height, opacity 0.7 -> 0.8, core
        // 0.28 -> 0.32 x height, opacity 0.85 -> 0.9, plus a wide
        // short BASE GLOW at the fire's foot, anchoring the column
        // to the deck it burns on (before-frames: the column floated
        // above the deck, unanchored).
        // v1.9.4 item 4b — fire FIRST, louder: the columns are wider
        // and hotter still (outer 0.6 -> 0.72 x height, opacity 0.8
        // -> 0.85; core 0.32 -> 0.38, opacity 0.9 -> 0.95; base glow
        // 0.9 -> 1.1 x height) and they SWAY — each tick's sprites
        // are offset sideways by a slow sine of game time, so the
        // column leans and curls instead of reading as the straight
        // beam the v1.9.1 frames still showed. No extra sprites:
        // the pool already saturates in a busy round, so the upgrade
        // is size/brightness/motion, not count.
        const sway = Math.sin((ctx.time || 0) * 1.3 + f.lz * 0.05) * f.height * 0.05;
        // v1.9.13 E: the column rides the ship (velocity inherited)
        // so its base stays seated on the fire origin at speed.
        const colSpr = ctx.vfx.spawnSprite(wp.x + sway, wp.y + f.height * 0.45, wp.z, 0.35, Math.max(10, f.height * 0.72), f.height, 0.5, f.zone === 'magazine' ? 0xff6a1e : 0xff8c2e, 0.85, true, 'fire');
        colSpr.vx = this.vx; colSpr.vy = this.vy + 2; colSpr.vz = this.vz;
        const coreSpr = ctx.vfx.spawnSprite(wp.x + sway * 0.6, wp.y + f.height * 0.4, wp.z, 0.35, Math.max(6, f.height * 0.38), f.height * 0.75, 0.5, 0xffd27a, 0.95, true, 'fire');
        coreSpr.vx = this.vx; coreSpr.vy = this.vy + 2.5; coreSpr.vz = this.vz;
        const baseSpr = ctx.vfx.spawnSprite(wp.x, wp.y + 1.5, wp.z, 0.3, Math.max(12, f.height * 1.1), Math.max(4, f.height * 0.3), 0.5, 0xff6a1e, 0.75, true, 'fire');
        baseSpr.vx = this.vx; baseSpr.vy = this.vy; baseSpr.vz = this.vz;
        // Hot fires throw embers; reactor/magazine fires throw more.
        // v1.9.4: a mature fire (burnFrac > 0.5) throws half again as
        // many — a heavily damaged ship reads as heavily damaged.
        if (f.intensity > 0.7) {
          for (let i = 0; i < Math.round((burnFrac > 0.5 ? 3 : 2) * visScale); i++) {
            ctx.vfx.spawnParticle(wp.x + (Math.random() - 0.5) * 4, wp.y + 2, wp.z + (Math.random() - 0.5) * 4,
              this.vx + (Math.random() - 0.5) * 4, this.vy + 4 + Math.random() * 3, this.vz + (Math.random() - 0.5) * 4, 0.8, 1, 0.5, 0.1, -6);
          }
        }
        // v1.6.4: dark smoke ONLY in controlled level flight — alive, not
        // breaking up, and producing at least hover thrust. The v1.6.3
        // gate (state==='alive') still let a burning ship vent a black
        // smoke sprite every 0.15 s per fire while she DESCENDED alive
        // (low throttle, or 2 pods dead so max lift is 0.73W) and while
        // she was BREAKING UP in the air — the sprites rise at +3 m/s
        // while the ship falls, hanging as a dotted black line through
        // the whole sky (reproduced v164: 27-29 dark sprites steady for
        // a 16 s descent, y-range 13-369 m; 42 during a fire breakup).
        // A level-flying burning ship still smokes (damage feedback);
        // a descending or breaking-up one vents nothing. Flames,
        // embers and HP drain are untouched.
        // v1.9.1: FIRE FIRST, SMOKE AFTER (AF grammar). The old smoke
        // spawned at deck level + 8 m — INSIDE the flame column — so
        // the dark puff buried the fire it was meant to follow (the
        // heavy before-frames: the ship reads as a black smudge with
        // the fire hidden inside it). Smoke now starts ABOVE the
        // column top (vent + 0.9 × height), smaller at birth, rising
        // faster and living longer, so it grows into a column clear
        // of the flame — and it fires every OTHER tick, halving the
        // smoke sprite count (each puff lives 4.5 s, so ~15 live per
        // fire instead of ~23, inside the pool with room to spare).
        f.smokeTick = (f.smokeTick || 0) + 1;
        // v1.9.12: smoke also on a SINKING/CAPSIZING ship while the
        // fire origin is above the water (the !quenched block above)
        // and descent is flooding-slow (vy > -3; flooding max is
        // 2.5 m/s). Before, a burning wreck showed flames with NO
        // smoke column through the whole sinking — the distance read
        // halved exactly during the spectacle. Falling/breaking-up
        // ships still vent nothing (the orb gate stands), and the
        // plunge (vy -> -10) closes the gate again; puffs already
        // emitted rise from where the fire drowned, a continuous
        // column at 0.3 s cadence, not dots.
        const smokeGate = (this.state === 'alive' && this.breakState === 'none' && (this.liftThrustNow || 0) >= 1 && this.vy >= -1)
          || ((this.state === 'sinking' || this.state === 'capsizing') && this.vy > -3);
        if (smokeGate && f.smokeTick % 2 === 0) {
          const smokeCol = f.zone === 'reactor' ? 0xd8ecf2 : burnFrac > 0.5 ? 0x0a0a0a : (f.zone === 'magazine' ? 0x241812 : 0x141414);
          // v1.9.4 item 4b: a mature fire's smoke is bigger and
          // darker (×1.15 size, opacity 0.5 -> 0.62) — the column
          // over a heavily damaged ship reads as heavy damage, not
          // a wisp. Same one-puff-per-two-ticks cadence, no extra
          // sprites: the pool stays where v1.9.1 left it.
          const smSize = (6 + f.intensity * 3 + burnFrac * 4) * visScale * (burnFrac > 0.5 ? 1.15 : 1);
          // v1.9.13 E: smoke is emitted WITH the ship's motion and
          // only drifts back relative to her as drag takes it —
          // vx 0.8x ship velocity, so the column base stays over
          // the fire and puffs overlap into one plume. Before:
          // vx -0.3x (separation 1.3x ship speed) plus grow 0.65/s
          // compounding over 4.5 s (size x18, ~270 m) made the
          // detached dark blob floating off the hull in Nicholas's
          // frame. Growth 0.18 caps the terminal puff at ~2.3x.
          const sm = ctx.vfx.spawnSprite(vent.x, vent.y + f.height * 0.9, vent.z, 4.5, smSize, smSize, 0.18,
            smokeCol, burnFrac > 0.5 ? 0.62 : 0.5);
          sm.vy = 4 + this.vy * 0.5;
          sm.vx = this.vx * 0.8; sm.vz = this.vz * 0.8;
          this._smokeEmitted++; // v1.7.5 probe counter (orb-gate check)
        }
        } // !quenched
        // v1.9.6 §1e: fire glow on the deck — one emissive patch per
        // active fire (keyed by zone; ignite() allows one fire per
        // zone), created on the first tick the fire is seen and
        // removed when the fire is spent (see the spent filter below)
        // or at breakup (fireGlow meshes are excluded from
        // _separatePiece clones, so pieces never inherit a glow).
        // The patch tracks the travelling front, sits just above the
        // decal layer (deckY+0.7 vs +0.6), and flickers ~5-8 Hz
        // pseudo-random at +/-25% amplitude — the per-tick opacity
        // write is the only per-frame cost, and there is no pool
        // spend. A quenched fire (under the waterline) goes dark.
        // Reactor fires glow pale blue, matching their white-blue
        // core flames; everything else glows orange.
        {
          this._fireGlow = this._fireGlow || {};
          const fz = f.zone;
          let glow = this._fireGlow[fz];
          const gx = f.frontLx !== undefined ? f.frontLx : f.lx;
          const gz = f.frontLz !== undefined ? f.frontLz : f.lz;
          if (!glow) {
            const r0 = Math.max(8, f.height * 0.55);
            glow = new THREE.Mesh(new THREE.PlaneGeometry(r0 * 2, r0 * 2),
              new THREE.MeshBasicMaterial({ color: fz === 'reactor' ? 0xbfd8ff : 0xff6a1e, map: _dmgGlowTexture(), transparent: true, opacity: 0.35, blending: THREE.AdditiveBlending, depthWrite: false }));
            glow.rotation.x = -Math.PI / 2;
            glow.name = 'fireGlow';
            glow.userData.r0 = r0;
            this.group.add(glow);
            this._fireGlow[fz] = glow;
          }
          const flick = 0.5 * Math.sin((ctx.time || 0) * 37 + f.lz) + 0.5 * Math.sin((ctx.time || 0) * 23 + f.lx * 0.7);
          // v1.9.12: quench fades the glow over ~0.5 s (lerp per
          // 0.15 s tick) instead of snapping it off the frame the
          // waterline crosses the fire origin — a drowning fire
          // dims, it does not switch off.
          const glowTarget = quenched ? 0 : 0.35 * (1 + 0.25 * flick);
          glow.material.opacity += (glowTarget - glow.material.opacity) * 0.35;
          // v1.9.13 E: glow patch fit-shrunk to solid deck at the front.
          const glowR = Math.max(8, f.height * 0.55);
          glow.scale.setScalar(glowR * dmgFitScale(gx, gz, glowR, glowR, 0) / glow.userData.r0);
          glow.position.set(gx, this.deckYAt(gz) + 0.7, gz);
          glow.rotation.x = -Math.PI / 2 + this._deckTilt(gz);
        }
      }
      // Cook-off: a hot magazine/reactor fire throws secondary bursts
      // as it matures — visual only, no extra damage. Priority: a
      // cook-off is a fire beat, and it must not be the thing the
      // pool drops.
      if ((f.zone === 'magazine' || f.zone === 'reactor') && f.intensity > 0.85) {
        const z = this.zones[f.zone];
        if (z && z.hp < 45) {
          f.cookT -= dt;
          if (f.cookT <= 0) {
            f.cookT = 3 + Math.random() * 3;
            const wp2 = this.deckPoint(f.lx, f.lz);
            ctx.vfx.burst(wp2.x, wp2.y + 4, wp2.z, 18, [1, 0.55, 0.15], 9, 5, true, { x: this.vx || 0, y: this.vy || 0, z: this.vz || 0 });
            // v1.9.1: 'fire' (additive fireTex), capped growth (was 3/s).
            const ckSpr = ctx.vfx.spawnSprite(wp2.x, wp2.y + 4, wp2.z, 0.4, 12 * (CARRIER_LEN / 42), 12 * (CARRIER_LEN / 42), 1.0, 0xff8c2e, 0.9, true, 'fire');
            ckSpr.vx = this.vx; ckSpr.vy = this.vy + 2; ckSpr.vz = this.vz; // v1.9.13 E
            if (ctx.audio) ctx.audio.boom(false);
          }
        }
      }
      // v1.7.5: spread goes to an ADJACENT zone — fire crawls along
      // the ship instead of teleporting across it. Same ~5 s / 8%
      // cadence as before, new targeting (see _adjZones). Secondary
      // fires (AF FireSecondary): a HOT volatile-zone fire
      // (intensity > 0.85, magazine/reactor/engines) can jump to an
      // adjacent zone even at full HP — the fire makes its own fuel
      // — at half the spread rate (4% effective). Both show in the
      // roster (fire lines, ² for secondary) — v1.8.1, no feed.
      if (f.t > 5 && Math.random() < dt * 0.016) {
        const adj = this._adjZones(f.zone);
        const k = adj[Math.floor(Math.random() * adj.length)];
        const zk = this.zones[k];
        if (zk && zk.hp < zk.max) {
          this.ignite(k, (Math.random() - 0.5) * 40, (Math.random() - 0.5) * 200, 1, ctx);
        } else if (zk && f.intensity > 0.85 && (f.zone === 'magazine' || f.zone === 'reactor' || f.zone === 'engines') && Math.random() < 0.5) {
          const before = this.fires.length;
          this.ignite(k, (Math.random() - 0.5) * 40, (Math.random() - 0.5) * 200, 1.2, ctx);
          if (this.fires.length > before) {
            this.fires[this.fires.length - 1].secondary = true;
          }
        }
      }
    }
    // v1.7.2: drop spent fires (see the reactor-drain branch above) —
    // a fire whose zone is at 0 and whose detonation was refused must
    // not keep calling detonate() every frame.
    // v1.9.6 §1e: a spent fire takes its glow patch with it — a stale
    // glow on a dead fire is the most visible bug in the package.
    if (this.fires.some(f => f.spent)) {
      if (this._fireGlow) for (const f of this.fires) {
        if (!f.spent) continue;
        const gl = this._fireGlow[f.zone];
        if (gl) { if (gl.parent) gl.parent.remove(gl); gl.geometry.dispose(); gl.material.dispose(); delete this._fireGlow[f.zone]; }
      }
      this.fires = this.fires.filter(f => !f.spent);
    }
    if (this.fireT <= 0) this.fireT = 0.15;
    // v1.9.4 item 4b: visible damage re-check, once a second — fire
    // drain moves zone HP continuously between hits, and the bands
    // are what paint the damage on the ship. Cheap (a few
    // comparisons); decals rebuild only on a band change.
    this._dmgVisT = (this._dmgVisT || 0) - dt;
    if (this._dmgVisT <= 0) { this._dmgVisT = 1; this._updateDamageVisuals(ctx); }
    // Hurt smoke (no fire): hp < 70% dark smoke, < 40% thicker + embers
    // (v1.3.0 H grading — was smoke-only at both thresholds).
    // v1.6.4: same controlled-flight gate as fire smoke (see above) —
    // a hurt ship descending alive or breaking up vents no dark smoke,
    // or it dots the sky exactly like the fire smoke did (v164 repro).
    this.hurtT -= dt;
    if (this.hurtT <= 0 && this.hpFrac < 0.7 && this.state === 'alive' && this.breakState === 'none' && (this.liftThrustNow || 0) >= 1 && this.vy >= -1) {
      this.hurtT = this.hpFrac < 0.4 ? 0.3 : 0.45;
      // v1.9.13 E: random hurt-smoke origin clamped onto the deck
      // at that station (lx +-20 at lz -100 is off the taper).
      const hurtLz = (Math.random() - 0.5) * 200;
      const hurtBound = Math.max(0, Math.min(solidHalfWidthAt(hurtLz), 40) - 10);
      const wp = this.deckPoint(Math.max(-hurtBound, Math.min(hurtBound, (Math.random() - 0.5) * 40)), hurtLz);
      // v1.7.5: the hurt-smoke puff is sized from the tracked smoke
      // height, so a badly hurt ship's column reads taller.
      const smSize = Math.max(10, Math.min(26, 8 + this.smoke.height * 0.35));
      const sm = ctx.vfx.spawnSprite(wp.x, wp.y + 6, wp.z, 3.0, smSize, smSize, 0.25, 0x1a1a1a, 0.5);
      sm.vy = 2.5 + this.vy * 0.5; sm.vx = this.vx * 0.8; sm.vz = this.vz * 0.8; // v1.9.13 E: emitted with the ship, drifts back gently
      this._smokeEmitted++; // v1.7.5 probe counter (orb-gate check)
      if (this.hpFrac < 0.4) {
        // Thicker smoke + embers below 40%.
        const sm2 = ctx.vfx.spawnSprite(wp.x, wp.y + 10, wp.z, 3.5, 16, 16, 0.25, 0x141414, 0.65);
        sm2.vy = 3 + this.vy * 0.5; sm2.vx = this.vx * 0.8; sm2.vz = this.vz * 0.8;
        for (let i = 0; i < 2; i++) {
          ctx.vfx.spawnParticle(wp.x + (Math.random() - 0.5) * 6, wp.y + 3, wp.z + (Math.random() - 0.5) * 6,
            this.vx + (Math.random() - 0.5) * 3, this.vy + 3 + Math.random() * 3, this.vz + (Math.random() - 0.5) * 3, 1.0, 1, 0.5, 0.1, -6);
        }
      }
      // v1.3.1: a dying ship (below 25%) flickers with small flames at
      // scorched deck points even where no fire object is burning.
      if (this.hpFrac < 0.25 && Math.random() < 0.35) {
        // v1.9.13 E: flicker flames on solid deck (lx +-25 at
        // lz +-110 was off the taper), riding the ship.
        const flickLz = (Math.random() - 0.5) * 220;
        const flickBound = Math.max(0, Math.min(solidHalfWidthAt(flickLz), 40) - 8);
        const fp = this.deckPoint(Math.max(-flickBound, Math.min(flickBound, (Math.random() - 0.5) * 50)), flickLz);
        for (let i = 0; i < 3; i++) {
          ctx.vfx.spawnParticle(fp.x + (Math.random() - 0.5) * 4, fp.y + 2, fp.z + (Math.random() - 0.5) * 4,
            this.vx + (Math.random() - 0.5) * 2, this.vy + 2 + Math.random() * 2, this.vz + (Math.random() - 0.5) * 2, 0.7, 1, 0.6, 0.2, -0.5);
        }
      }
    }
    // v1.7.7: deployed smokescreen emission — the SAME orb gate as
    // every other smoke source (controlled level flight only: alive,
    // not breaking up, lift at/above hover). A descending or
    // breaking-up ship lays nothing. A REAL COLUMN now (audit gap #4:
    // the old screen was one 26×34 sprite every 0.5 s at a RANDOM deck
    // point — scattered faint puffs by construction): three sprites
    // stacked vertically at ONE fixed midship point, sized to the
    // tracked smoke height, more opaque, slower (0.8 s cadence, 4 s
    // life) — one coherent pale column that drifts behind the motion
    // as a single leaning pillar. Priority: the screen is a deliberate
    // player action and must read. Visual only; it still does not
    // block targeting (v1.7.5 residual, unchanged).
    if (this.smoke.deployed && this.state === 'alive' && this.breakState === 'none' && (this.liftThrustNow || 0) >= 1 && this.vy >= -1) {
      this._screenT = (this._screenT || 0) - dt;
      if (this._screenT <= 0) {
        this._screenT = 0.8;
        const swp = this.deckPoint(0, 0); // fixed midship point — the column stacks, it does not scatter
        const h = Math.max(20, this.smoke.height);
        const stack = [
          { dy: 6, s: 30 },
          { dy: h * 0.4, s: 38 },
          { dy: h * 0.75, s: 46 },
        ];
        for (const st of stack) {
          const sc = ctx.vfx.spawnSprite(swp.x, swp.y + st.dy, swp.z, 4.0, st.s, st.s * 1.3, 0.18, 0xbfc8cc, 0.75, true);
          sc.vy = 2 + this.vy * 0.5; sc.vx = this.vx * 0.72; sc.vz = this.vz * 0.72; // v1.9.13 E: screen column anchored at emission, trails as one pillar
        }
        this._smokeEmitted++;
      }
    }

    if (this.state === 'alive') {
      // v1.4.1 zero throttle = zero lift: no thrust, no altitude hold,
      // no scripted −6 m/s descent, no 150 m floor — the ship falls
      // under gravity (the existing startFall / freefall / water-impact
      // path, spec §8). Any throttle above zero stays in controlled
      // flight with the floor; only true zero drops her. The fall is
      // recoverable: the pods are alive, so restoring throttle spools
      // the fans back up (see the falling branch) — but only if there
      // was altitude to spool up in.
      // v1.6.2: the switch above is now for TRUE zero only — the
      // physics is continuous across it. Intermediate throttles
      // (0.005–0.69) no longer hit a -8 m/s capped sink; they take
      // the gravity-descent branch in the alive update below
      // (a = -g*(1 - liftThrust) + drag), which at 0.005 gives
      // -9.74 m/s^2 against the fall's -9.81 — the same curve, so
      // there is no cliff at the switch any more.
      // v1.5.0 D9: a crippled ship's breakup owns her fate — the
      // zero-throttle fall must not fire while she is shedding pieces.
      if (this.throttle < 0.005 && this.breakState === 'none' && !this._crippled) { this.startFall(ctx, 'throttle at zero — no lift', { recoverable: true }); return; }
      // v1.3.0 blast shove: the impulse velocity decays and drags the
      // hull with it; the heel kick decays back to level and the yaw
      // kick nudges the heading. All three decay, so a blast rocks the
      // ship instead of permanently displacing her.
      // v1.4.0 mass (audit F9): the shove decays with τ=4 s (the same
      // as TAU_SPEED), so it reads as a heavy slide, not a twitch; and
      // it is mirrored into vx/vz so any reader of the velocity state
      // (collisions effVel, HUD, probes) sees the same motion as the
      // position. driveCarrierPhysics overwrites vx/vz next frame, so
      // the mirror is per-frame, never double-integrated.
      if (Math.abs(this.blastVx) > 0.01 || Math.abs(this.blastVz) > 0.01) {
        this.x += this.blastVx * dt; this.z += this.blastVz * dt;
        this.vx += this.blastVx; this.vz += this.blastVz;
        const bd = Math.exp(-dt / 4);
        this.blastVx *= bd; this.blastVz *= bd;
      }
      if (Math.abs(this.blastYaw) > 0.0001) {
        this.heading += this.blastYaw * dt;
        this.blastYaw *= Math.exp(-dt * 1.5);
      }
      this.heelKick *= Math.exp(-dt * 1.2);
      // Lift layer (Pandora lift/list rules, adapted): list toward dead pods.
      // v1.7.0 graded lift: continuous asymmetric list proportional to
      // the lift difference across the ship; +x is starboard. A 100/0
      // split lists ~0.12 rad (~7 deg); a pod at 50% ~1.7 deg.
      // _damageList steps still add on top; eases at dt*2 as before.
      // v1.7.4 sign (probed on rendered frames): positive roll dips
      // the PORT side (rotation.z), so a dead starboard pod must give
      // a NEGATIVE list — the old (portLift - stbdLift) listed AWAY
      // from the dead pod.
      // v1.8.1: the sums read _podThrust (f²), not _podFrac — what
      // lists the ship is the THRUST asymmetry, and thrust falls
      // faster than health as a pod dies, so a half-dead pod lists
      // her harder than the linear sums did. Direction unchanged
      // (v1.7.4): the list still goes TOWARD the damaged rotor.
      const portLift = this.pods.reduce((a, p) => a + (p.local.x < 0 ? this._podThrust(p) : 0), 0);
      const stbdLift = this.pods.reduce((a, p) => a + (p.local.x >= 0 ? this._podThrust(p) : 0), 0);
      const listTarget = Math.max(-0.45, Math.min(0.45, 0.06 * (stbdLift - portLift) + this._damageList));
      this.list += (listTarget - this.list) * Math.min(1, dt * 2);
      // v1.7.4 fore/aft trim: the same thrust-loss physics along the
      // ship — a dead bow pod drops the bow, a dead stern pod drops
      // the stern. Positive pitch is bow up (rotation.x, probed), so
      // the trim is 0.06 * (bowLift - sternLift), the same coefficient
      // as the roll term. It is the fly-by-wire's neutral: with no
      // pitch input the spring below returns to the trim, not to level.
      const bowLift = this.pods.reduce((a, p) => a + (p.local.z < 0 ? this._podThrust(p) : 0), 0);
      const sternLift = this.pods.reduce((a, p) => a + (p.local.z >= 0 ? this._podThrust(p) : 0), 0);
      const pitchTrimTarget = Math.max(-0.45, Math.min(0.45, 0.06 * (bowLift - sternLift)));
      this._pitchTrim += (pitchTrimTarget - this._pitchTrim) * Math.min(1, dt * 2);
      // v1.4.0 roll: bank (coordinated-turn result, lagged at TAU_ROLL
      // in game.js) + damage list + blast heel. Bank is never eased
      // here — it arrives already lagged. v1.9.8: player roll trim is
      // an offset added to that automatic bank (steering unchanged);
      // it eases in/out at the same roll lag so handover and centre
      // never snap, and the damage list still applies on top of it.
      const rollTrimTarget = this.playerTrimActive ? this.rollTrimDeg * Math.PI / 180 : 0;
      this._rollTrimApplied += (rollTrimTarget - this._rollTrimApplied) * (1 - Math.exp(-dt / this.tauRoll));
      this.roll = this.bank + this.list + this.heelKick + this._rollTrimApplied;
      // v1.4.0 pitch (spec §7.2): pitchRate chases pitchInput x
      // PITCH_RATE_MAX at the mass-limited PITCH_ACCEL (0.0173 rad/s^2
      // from the measured 65.1 m lever — full 12 deg in ~5.2 s from
      // neutral). The old 0.5 rad/s rate limit (12 deg in 0.42 s) is
      // gone; pitchRate is zeroed at the stops, never wound up.
      // Control authority scales with lift (§7.4): a 2-pod ship
      // pitches at 75% authority.
      // Return to level: when the pitch command is released the
      // fly-by-wire springs back to level (v1.2.0 release behaviour —
      // pitch eases to 0, vy to 0, altitude hold resumes at the release
      // altitude). A pure rate-command model has no restoring term: on
      // release pitchRate decays to 0 and the attitude freezes wherever
      // it was (probed: stuck at ±12 deg forever). So with no input the
      // rate target is proportional to the attitude error instead,
      // capped at the same max rate — the return is as mass-limited as
      // the deflection (~5-6 s from 12 deg), not a snap.
      // v1.7.4: the spring's neutral is the damage trim (_pitchTrim),
      // not 0 — a ship with a dead bow pod rests bow-down, and the
      // pilot trims against it with pitch input like any trim.
      const auth = 0.5 + 0.5 * this.liftFrac;
      let pitchRateTarget;
      if (!this.playerTrimActive && Math.abs(this.pitchInput) > 0.05) {
        // AI pitch command: rate command, as before.
        pitchRateTarget = Math.max(-1, Math.min(1, this.pitchInput)) * this.pitchRateMax * auth;
      } else {
        // v1.9.8: the selected ship servos to damage trim + player
        // pitch trim and HOLDS that attitude (pitchInput still mirrors
        // the trim for the climb model below). AI ships servo to the
        // damage trim alone when their pitch command is neutral.
        const pitchTarget = this._pitchTrim + (this.playerTrimActive ? this.pitchTrimDeg * Math.PI / 180 : 0);
        pitchRateTarget = Math.max(-this.pitchRateMax * auth, Math.min(this.pitchRateMax * auth, -(this.pitch - pitchTarget) * 1.0));
      }
      this.pitchRate += Math.max(-this.pitchAccel * dt, Math.min(this.pitchAccel * dt, pitchRateTarget - this.pitchRate));
      this.pitch += this.pitchRate * dt;
      if (this.pitch > PHYSICS.PITCH_MAX) { this.pitch = PHYSICS.PITCH_MAX; this.pitchRate = 0; }
      if (this.pitch < -PHYSICS.PITCH_MAX) { this.pitch = -PHYSICS.PITCH_MAX; this.pitchRate = 0; }
      // v1.6.2 throttle-continuous descent (Nicholas 02:09 SGT) — ONE
      // vertical equation for throttle, no binary switch. Lift is the
      // lift actually produced (fraction of weight) — _liftSpool below:
      // it cuts instantly when throttle drops (fans stop, as in the
      // v1.4.2 freefall model) and spools UP with ROTOR_SPOOL_TAU
      // (6 s), the same asymmetric spool as the falling branch's
      // _fallSpool. So a throttle cut drops lift at once (a descent
      // starts at the full shortfall acceleration), and FULL throttle
      // from a descent takes the 6 s spool to arrive.
      //   liftThrust >= 1: controlled flight, as before — vy chases
      //     the climb command (pitch + altitude hold + the throttle
      //     excess over hover, linear in throttle) with TAU_VY.
      //   liftThrust < 1: gravity descent — net vertical acceleration
      //     from the lift shortfall, with drag, the SAME equation as
      //     the falling branch: a = -g*(1 - liftThrust) + a_drag. At
      //     full lift, 0.69 a = 0 (hover); just below, a slow sink;
      //     half throttle -2.7 m/s^2; zero throttle full freefall
      //     (a = -g + drag, 80.8 m/s from 350 m, as verified). A hurt
      //     ship hovers at 1/(1.45 x liftFrac) instead (v1.7.0 graded
      //     lift). No velocity cap, no
      //     hold, no pitch vertical on this side: the old model chased
      //     a capped velocity (throttleClimb = excess*8, clamped at
      //     -8 m/s) and jumped to the freefall branch at throttle <
      //     0.005 — a cliff between a -7.9 m/s sink and an unbounded
      //     fall. That cliff and the cap are gone: the curve is one
      //     smooth function of throttle through hover (both sides give
      //     vy = 0 and a = 0 at exactly 0.69).
      //   Carve-outs (scripted sequences, not throttle flight):
      //     _crippled (D9 shedding) and mid-breakup keep the old
      //     velocity model — their descents are scripted, and their
      //     verified behaviour (crippled ~2.5 m/s sink, breakup
      //     sequencing) is untouched.
      //   Consequence to know (same equation, damage side): a ship
      //     whose SURVIVING lift cannot make weight — a 2-pod ship
      //     (max 0.73W) at any throttle — now accelerates down at
      //     -g*(1 - liftThrust) instead of sinking steadily at
      //     ~2.2 m/s. She could never hover; now she falls like the
      //     physics says. (3-pod ships still hold: 1.09W max.)
      const liftTarget = this.throttle * this.liftFrac * PHYSICS.T_LIFT_MAX_RATIO * this.liftRatio * this._sputterFactor(ctx.time); // v1.9.0: liftRatio derates the battleship's thrust against her extra mass
      if (liftTarget < this._liftSpool) this._liftSpool = liftTarget;
      else this._liftSpool += (liftTarget - this._liftSpool) * (1 - Math.exp(-dt * this.liftFrac / this.spoolTau));
      const liftThrust = this._liftSpool;
      this.liftThrustNow = liftThrust; // v1.4.2: lift actually produced (downwash + probes)
      const marginFrac = Math.max(0, Math.min(1, (this.liftFrac * PHYSICS.T_LIFT_MAX_RATIO * this.liftRatio - 1) / (PHYSICS.T_LIFT_MAX_RATIO * this.liftRatio - 1))); // v1.9.0: derated max lift
      if (liftThrust < 1 && !this._crippled && this.breakState === 'none') {
        // Gravity descent (see the note above). Hold is suspended and
        // targetAlt tracks the ship, so hold resumes at the descent
        // altitude when throttle returns to hover.
        this.targetAlt = this.y;
        const area = fallProjectedArea(this.pitch, this.roll);
        const a = -9.81 * (1 - liftThrust) + fallDragAccel(this.vy, area, this.massKg); // v1.9.0: the battleship's extra mass raises her terminal velocity 291 -> ~310 m/s
        this.vy += a * dt;
        this.y += this.vy * dt;
        this.y = Math.min(5200, this.y); // v1.6.7: was 650, then 2200 — hard cap is ALT_CEIL (5000) + 200 m headroom
        // v1.6.6: a badly damaged ship sinking under partial lift can
        // shed one weakened assembly on the airstream — the
        // single-piece loss. (The falling branch's tear-off cannot
        // produce it: it fires only on lift=0 fast falls, which
        // always break at the water, while intact landings are
        // almost all alive descents.) Gated by _badlyDamaged():
        // hull at wreck level AND a dead or half-health lift pod —
        // Nicholas's ruling, 29 Nov: only if already badly damaged.
        // Once per descent, on the same 0.4 s cadence and probability
        // as the fall tear-off; a ship with healthy lift never sheds
        // anything. lastDescentTear snapshots the gate at tear time
        // (probe evidence that the gate held).
        this._descentTearT -= dt;
        if (!this._descentTearDone && this._descentTearT <= 0 && this.vy < -25 && this._badlyDamaged()) {
          this._descentTearT = 0.4;
          if (this._tryTearOff(ctx)) {
            this._descentTearDone = true;
            this.lastDescentTear = { hpFrac: +this.hpFrac.toFixed(3), deadPods: this.pods.filter(p => !p.alive).length, worstPodHp: Math.min(...this.pods.map(p => p.hp)) };
          }
        }
        // No altitude floor on a gravity descent — she falls to the
        // sea, and the impact ladder decides the outcome exactly as
        // for a fall (see _waterImpact). The floor stop below is for
        // controlled flight only.
        // v1.8.0: contact on the TRUE lowest point, not the origin —
        // _waterImpact guards on it internally (v1.7.7 item 4), so
        // call it unconditionally as the falling branch does. The old
        // origin test fired ~0.43 s / ~33 m late (probed D1: the hull
        // was 32.5 m under when the impact finally ran, so the splash
        // appeared at the surface while the ship was already
        // half-submerged).
        this._waterImpact(ctx);
      } else {
        // v1.6.6: back in controlled flight — re-arm the descent
        // tear-off for a later descent.
        this._descentTearDone = false;
        // Controlled flight — the v1.4.0 climb model, unchanged except
        // that liftThrust is now the SPOOLED value (see above), so a
        // throttle step develops over the 6 s spool; the steady-state
        // climb stays linear in throttle, hover at 0.69 unchanged.
        // (v1.4.0 spec §2.1/§7.4: throttle is a fraction of the fans'
        // CURRENT capability (v1.7.0 graded lift: lift = throttle x
        // liftFrac x 1.45) — a hurt ship needs more throttle to hover
        // (0.79 at liftFrac 0.875, 0.92 at 0.75) and cannot hover at
        // all below liftFrac 0.69; pitch climb authority scales with
        // the REMAINING lift margin: full lift -> full 6 m/s; 3 pods
        // (margin 8.75%) -> ~1.2 m/s; <=2 pods -> no margin, pitch
        // cannot climb. Pitch DOWN is not margin-limited.)
        let climb = 0;
        const dy = this.targetAlt - this.y;
        if (dy > 2) climb = Math.min(PHYSICS.ALT_HOLD_CAP_UP, dy * 0.2);
        else if (dy < -2) climb = Math.max(PHYSICS.ALT_HOLD_CAP_DN, dy * 0.2);
        const liftExcess = liftThrust - 1;
        const throttleClimb = liftExcess * PHYSICS.THROTTLE_CLIMB;
        if (Math.abs(this.pitchInput) > 0.05 || Math.abs(throttleClimb) > 0.05) {
          // v1.4.0 mass (audit F13): spec §7.3 verbatim —
          // climb_cmd = clamp((|V|·0.8 + 6)·sin(pitch), ±6). The old
          // pitchBase gave 6.0 m/s at hover (spec: 1.25) and 6.0 at
          // FULL 16 m/s, 12° (spec: 3.9) — a 120,000 t ship must not
          // climb at 6 m/s from a hover on pitch alone. Pitch UP is
          // margin-limited (full lift -> full 6 m/s; 3 pods -> ~1.2);
          // pitch DOWN is not (descending only needs less lift).
          const pitchClimb = Math.max(-PHYSICS.CLIMB_MAX, Math.min(PHYSICS.CLIMB_MAX,
            (Math.abs(this.forwardSpeed) * 0.8 + 6) * Math.sin(this.pitch)));
          const pitchClimbM = pitchClimb >= 0 ? pitchClimb * marginFrac : pitchClimb;
          // v1.4.2: the descent clamp is CLIMB_MAX_DN (8), not
          // CLIMB_MAX (10 since v1.6.7). Below hover the throttle term is
          // acceleration, not a velocity (see the v1.6.2 note above),
          // so this clamp now bounds pitch-down descents only.
          climb = Math.max(-PHYSICS.CLIMB_MAX_DN, Math.min(PHYSICS.CLIMB_MAX, pitchClimbM + throttleClimb));
          this.targetAlt = this.y; // hold resumes here when pitch/throttle releases
        }
        // Pitch alone can never drive her into the sea or above the ceiling.
        // v1.5.0 D9 crippled flight: she sinks steadily (~2.5 m/s+) while
        // shedding — the controls go mushy (pitch authority x0.3) and
        // altitude hold cannot save her.
        if (this._crippled) {
          climb = Math.min(climb, -2.5);
          this.throttle = Math.max(0, this.throttle - dt * 0.03);
          this.pitchInput *= 0.3;
        }
        if (this.y <= ALT_FLOOR && climb < 0) climb = 0;
        if (this.y >= ALT_CEIL && climb > 0) climb = 0;
        // v1.4.0: one lag shape everywhere — first-order, tau named per
        // lag (spec §12.4). vy chases the climb command with TAU_VY 5 s.
        this.vy += (climb - this.vy) * (1 - Math.exp(-dt / this.tauVy));
        this.y += this.vy * dt;
        // Hard altitude stops: pitch can ease the carrier down to the
        // floor, but never through it (and never above the ceiling) —
        // residual downward velocity is killed at the stop, so there is
        // no overshoot below it.
        // v1.4.1: the floor snap is a stop for a DESCENDING ship, not a
        // teleport for a ship that recovered from a zero-throttle fall
        // below the floor — a recovery can bottom out at ~60 m, and the
        // old unconditional snap (plus the 120 m backstop) teleported
        // her +93 m to 150 m in one frame (probed 2026-11-26). A ship
        // climbing out from below the floor just climbs; the climb gate
        // above already stops descents at the floor, and the falling
        // branch's impact is the only way down to the sea. The snap
        // therefore fires only on a descent command (climb <= 0) — a
        // recovery climbing out (climb > 0) never trips it.
        this.y = Math.min(5200, this.y); // v1.6.7: was 650, then 2200 — see above
        // v1.8.0: the snap is a stop for a ship CROSSING the floor in
        // controlled flight, not a teleport for a ship that recovered
        // from a gravity descent below the floor. A genuine crossing
        // dips < 1 m per 0.05 s substep (max controlled descent
        // 8 m/s), so a 5 m tolerance is generous. Deeper than that,
        // the climb gate above already stops the descent (vy chases
        // climb = 0) and the ship hovers, climbs out, or reaches the
        // sea — where the water check below fires the impact ladder.
        // The old unconditional snap teleported a recovering ship
        // +15 m in one substep (probed V2c) and +114 m in Nicholas's
        // video (36 -> 150 m) — the bounce he reported.
        if (this.y <= ALT_FLOOR && this.y >= ALT_FLOOR - 5 && this.vy < 0 && climb <= 0) { this.y = ALT_FLOOR; this.vy = 0; }
        if (this.y >= ALT_CEIL) { this.y = ALT_CEIL; if (this.vy > 0) this.vy = 0; }
        // v1.8.0: a ship that recovers below the floor can still reach
        // the sea in controlled flight (vy arrests over TAU_VY 5 s, so
        // a fast recovery falls on while decelerating). This branch
        // previously had no water check, so such a ship fell through
        // the sea — the floor snap was masking it. _waterImpact
        // guards on the true lowest point internally (v1.7.7 item 4),
        // so it is a no-op unless the hull has actually arrived.
        this._waterImpact(ctx);
      }
      // v1.4.2 rotor downwash — spray + mist at the sea under each live
      // pod (the sea shader draws the flattened disc / spray ring /
      // churn; this is the airborne spray thrown up where the jet hits
      // the water and turns outward). Strength follows the same physics
      // as the shader sources (game.js): per-pod lift share faded with
      // height as (76/h)^2. Only below ~220 m and only while the fans
      // are actually producing lift; at cruise altitude nothing is
      // emitted. Throttled to one puff per pod every 0.25 s and guarded
      // by the live-pool counts, so 8 low carriers cost at most ~32
      // sprites + ~100 particles per second of pool churn — the pools
      // (420 sprites / 1600 particles) keep headroom for damage FX.
      // Spray velocities are visual, not the 325 m/s jet itself: the
      // particles are the water thrown up by the blast (radial outward
      // from each pod + up), capped so they read as spray, not tracers.
      // v1.9.14 dotted-spray fix: the old emitter fired ALL pods in
      // one batch every 0.25 s with no velocity inheritance, so a
      // moving ship left a dotted line of spray puffs astern. Now:
      // split cadence (one pod per 0.0625 s tick, round-robin),
      // emission interpolated along the pod's sea path since its
      // last tick, and spray/mist inherit 0.4x ship velocity.
      // Budget: same per-pod rate as before (mist sprite every
      // other tick per pod at shorter life, 2 spray particles per
      // tick vs 3 before) — pool churn does not grow.
      this._washAcc = (this._washAcc || 0) + dt;
      if (liftThrust > 0.5 && this.y < 220 && this._washAcc > 0.0625) {
        this._washAcc = Math.min(this._washAcc - 0.0625, 0.0625);
        const seaH = ctx.sea.waveHeight(this.x, this.z, ctx.time);
        const h = Math.max(1, this.y - seaH);
        const fall = Math.min(1, (76 / h) * (76 / h));
        const alivePods = this.pods.map((pd, i) => ({ pd, i })).filter(o => o.pd.alive);
        if (alivePods.length && ctx.vfx.liveSprites() < 300 && ctx.vfx.liveParticles() < 1200) {
          this._washIdx = ((this._washIdx || 0) + 1) % alivePods.length;
          const { pd: p, i: podIdx } = alivePods[this._washIdx];
          const sPod = (liftThrust / alivePods.length) * fall;
          if (sPod >= 0.02) {
            _bpV.set(p.local.x, p.local.y, p.local.z);
            this.group.localToWorld(_bpV);
            if (!this._washPrev) this._washPrev = {};
            const prev = this._washPrev[podIdx];
            // Interpolate along the sea path: emit partway between
            // the pod's last emission point and its current one.
            const ex = prev ? prev.x + (_bpV.x - prev.x) * 0.5 : _bpV.x;
            const ez = prev ? prev.z + (_bpV.z - prev.z) * 0.5 : _bpV.z;
            this._washPrev[podIdx] = { x: _bpV.x, z: _bpV.z };
            const R = Math.min(60, 19 * (1 + h / 76));
            this._washTick = (this._washTick || 0) + 1;
            if (this._washTick % 2 === 0) {
              const mist = ctx.vfx.spawnSprite(ex, seaH + 3, ez, 0.8, R * 2, R * 1.2, 0.5, 0xd8ecf2, Math.min(0.4, 0.12 + sPod));
              mist.vx = (this.vx || 0) * 0.4; mist.vz = (this.vz || 0) * 0.4; mist.vy = 0.5;
            }
            const sp = 6 + 14 * sPod;
            for (let k = 0; k < 2; k++) {
              const a = Math.random() * Math.PI * 2;
              ctx.vfx.spawnParticle(ex + (Math.random() - 0.5) * 10, seaH + 1, ez + (Math.random() - 0.5) * 10,
                Math.cos(a) * sp * (0.6 + Math.random() * 0.8) + (this.vx || 0) * 0.4,
                4 + Math.random() * 8,
                Math.sin(a) * sp * (0.6 + Math.random() * 0.8) + (this.vz || 0) * 0.4,
                0.7 + Math.random() * 0.5, 0.85, 0.95, 1, -9.81);
            }
          }
        }
      }
      this.group.position.set(this.x, this.y, this.z);
      this.group.rotation.set(this.pitch + (this.breakFlex || 0), -this.heading, this.roll + (this.breakHinge || 0) + (this._breakList || 0));
    } else if (this.state === 'falling') {
      // v1.4.2 GENUINE FREEFALL (real physics — see PHYSICS.FALL_*):
      // a = -g*(1 - liftThrust) + a_drag, integrated directly. The old
      // code chased a 40-70 m/s terminal with tau=2.5 s, which gave
      // ~27 m/s^2 initial acceleration (2.75g — impossible: a
      // freefalling body cannot accelerate faster than g) and capped
      // the fall at ~66 m/s. Now the initial acceleration is exactly
      // g, drag is the 1/2*rho*Cd*A*v^2 equation, and the terminal
      // velocity (291 m/s flat) is never reached from game altitudes
      // — she is still accelerating at impact (350 m: 8.5 s, 81 m/s;
      // 600 m: 11.2 s, 105 m/s). Attitude changes the projected area,
      // so a tumbling fall drags differently from a flat one. The
      // water-impact ladder below is unchanged in formula — it is now
      // driven by the corrected impact speed.
      this.fallT += dt;
      // Lift thrust actually being produced (0 in a dead fall; spools
      // back up with ROTOR_SPOOL_TAU when the player restores throttle
      // in a zero-throttle fall, and offsets weight directly).
      // Damage falls never take this path: _fallZeroThrottle is false.
      let liftThrust = 0;
      if (this._fallZeroThrottle) {
        const liftTarget = this.throttle * this.liftFrac * PHYSICS.T_LIFT_MAX_RATIO * this.liftRatio * this._sputterFactor(ctx.time); // v1.9.0: liftRatio derates the battleship's thrust against her extra mass
        this._fallSpool += (liftTarget - this._fallSpool) * (1 - Math.exp(-dt * this.liftFrac / this.spoolTau));
        liftThrust = this._fallSpool;
      }
      // v1.5.0 D9: a crippled remainder keeps producing lift while she
      // sheds, decaying to zero over ~14 s — she flies on, sinking
      // slowly, then the fall takes over.
      if (this._crippledLift > 0) {
        liftThrust = Math.max(liftThrust, this._crippledLift);
        this._crippledLift = Math.max(0, this._crippledLift - dt * 0.06);
      }
      this.liftThrustNow = liftThrust;
      const area = fallProjectedArea(this.pitch, this.roll);
      const a = -9.81 * (1 - liftThrust) + fallDragAccel(this.vy, area, this.massKg); // v1.9.0: the battleship's extra mass raises her terminal velocity 291 -> ~310 m/s
      this.vy += a * dt;
      this.y += this.vy * dt;
      // Horizontal drift from the velocity at lift failure (see
      // startFall): decays slowly, like the pieces' ballistic drag.
      // v1.4.0 mass (audit F3): τ≈20 s — from 16 m/s over a ~15 s
      // fall the hull drifts ~130–150 m downrange, not 0 m. The old
      // fall branch never touched x/z at all (that was the bug); the
      // solidity merge already carries fallVx/fallVz, this sets the
      // mass-scaled decay and keeps vx/vz honest for effVel/HUD.
      const fDrag = Math.exp(-dt / 20);
      this.fallVx = (this.fallVx || 0) * fDrag;
      this.fallVz = (this.fallVz || 0) * fDrag;
      this.x += this.fallVx * dt;
      this.z += this.fallVz * dt;
      this.vx = this.fallVx; this.vz = this.fallVz;
      // Freefall attitude: no torque, so rates decay τ≈10 s (audit §1).
      const attDecay = Math.exp(-dt / 10);
      this.fallRollRate *= attDecay; this.fallPitchRate *= attDecay; this.fallYawRate *= attDecay;
      this.roll += this.fallRollRate * dt;
      this.pitch += this.fallPitchRate * dt;
      this.heading += this.fallYawRate * dt;
      this.group.position.set(this.x, this.y, this.z);
      this.group.rotation.set(this.pitch + (this.breakFlex || 0), -this.heading, this.roll + (this.breakHinge || 0) + (this._breakList || 0));
      // v1.4.2 recovery: the fans are producing at least hover thrust
      // (liftThrust >= 1) and the descent is arrested (vy >= -1 m/s)
      // — back to controlled flight at the recovery altitude,
      // targetAlt reset there. Note the physics consequence: hover
      // thrust alone (liftThrust = 1) gives zero net acceleration, so
      // it HOLDS a fall rate but cannot arrest one — arrest needs
      // MORE than hover thrust (full throttle, 1.45xW, gives +0.45g).
      // A late restore still hits the sea — the impact block below
      // decides that, not this check.
      if (this._fallZeroThrottle && this.breakState === 'none' && liftThrust >= 1 && this.vy >= -1) {
        this.state = 'alive';
        this._fallZeroThrottle = false;
        this.targetAlt = this.y;
        // Descent arrested (residual < 1 m/s) — zero it, so the floor
        // snap in the alive branch does not read her as still
        // descending and teleport her up to 150 m.
        this.vy = 0;
        ctx.msg(`${this.name} recovered — rotors spooled back up`);
        return;
      }
      // Breakup re-check during the fall: structural stress from the
      // damage already taken and the tumble — NOT from fall speed
      // alone. A lightly damaged ship (one pod lost, hp ~90%) mostly
      // rides the fall out intact; a wreck at 12% HP mostly comes
      // apart on the way down. No breakup in the last ~3 s to the
      // water — the breakup's first release takes up to 2.83 s, so a
      // breakup started closer than that is swallowed by the water
      // impact (the ship breaks up UNDER the surface). The old "80 m"
      // guard was distance, not time: at 100 m/s it allowed a breakup
      // 0.8 s from the water. (v1.3.1: the old 0.35-per-check
      // rate broke up almost every fall in the air, so intact falls
      // never happened.)
      // v1.4.0: skipped while a breakup is already running — the
      // breakup state machine owns the fall until the last release.
      this.breakupT -= dt;
      if (this.breakState === 'none' && this.breakupT <= 0) {
        this.breakupT = 0.4;
        const speed = Math.abs(this.vy);
        const stress = (1 - this.hpFrac) * 0.7 + (Math.abs(this.fallRollRate) + Math.abs(this.fallPitchRate)) * 0.5 + (this.lift <= 0 ? 0.1 : 0);
        const seaH0 = ctx.sea.waveHeight(this.x, this.z, ctx.time);
        // v1.4.1: the fall breakup reason follows the damage — a
        // burning ship tears as a fire kill (slow, smoky, cook-offs),
        // a cold wreck as a structural kill. Seeded per carrier.
        // v1.7.7: time-to-water, not distance — (y - seaH) / |vy| is
        // an upper bound (she is still accelerating), so 3 s of it
        // guarantees the first release happens in the air.
        const ttw = (this.y - seaH0) / Math.max(1, speed);
        // v1.9.12: mid-fall structural failure now requires a
        // wreck-level hull (hpFrac <= 0.35 — the same badly-damaged
        // condition as Nicholas's R11 tear-off gate) and the stress
        // rate drops 0.05 -> 0.02 per check. A ship killed by pod
        // loss with her hull girder largely intact rides the fall
        // down whole and the water-impact ladder decides; only a
        // hull already torn to wreck level comes apart in the air.
        // v1.9.13: the airstream load that finishes a wreck-level
        // hull scales with v^2 — the gate rises 25 -> 30 m/s (44%
        // more dynamic pressure) and the rate drops 0.02 -> 0.012.
        // More wrecked ships ride the fall down whole and let the
        // water ladder decide; only a fast fall tears her apart.
        if (speed > 30 && ttw > 3 && this.hpFrac <= 0.35 && this._brkRng() < stress * 0.012) { this.breakUp(ctx, this.fires.length ? 'fire' : 'stressed in the fall'); return; }
      }
      // v1.5.0 §3 freefall breakup: aerodynamic load grows with v²
      // and finishes already-weakened damage — a cracked deck, a
      // damaged pod mount, the island base. Once per fall, past 25 m/s
      // and above 80 m, a weakened assembly can tear off on the
      // airstream: a dead pod rips off its mount (list jumps toward
      // the dead side), otherwise the island shears at its base.
      // v1.8.1: the fall tear-off now has the SAME two guards as the
      // descent tear-off (v1.6.6) — _badlyDamaged() (hull at wreck
      // level AND a dead or half-health lift pod: Nicholas's ruling,
      // 29 Nov) and the 0.4 s cadence the descent comment always
      // described for it. Before this the falling branch evaluated
      // _tryTearOff EVERY FRAME with no damage gate at all, so the
      // per-frame (1-hpFrac)x0.08 draw fired on ~every fall — the
      // v1.8.1 after-run showed fallTear on 17/37 kills including
      // 8/8 reactor kills at hpFrac 0.86 with all four pods at full
      // health, each losing her island mid-fall. A healthy hull never
      // sheds in the fall now; a wreck still may, on the cadence.
      this._fallTearT -= dt;
      if (!this._fallTearDone && this.breakState === 'none' && Math.abs(this.vy) > 25 && this._fallTearT <= 0 && this._badlyDamaged()) {
        this._fallTearT = 0.4;
        // v1.6.6: the tear-off body lives in _tryTearOff (shared with
        // the alive gravity descent, which is where intact landings
        // — and therefore single-piece losses — actually happen).
        if (this._tryTearOff(ctx)) this._fallTearDone = true;
      }
      // v1.6.3: the falling vent is GONE. It spawned a near-black smoke
      // sprite (0x141414, vy +2) every 0.5 s from a hurt ship's deck
      // while she fell intact — the sprites hung in the air behind the
      // plunging ship as a dotted line of black orbs (Nicholas's
      // example 4: three vertical dotted trails behind the falling
      // wreck). A falling ship leaves no smoke trail; the detonation
      // fireball and explosion visuals already cover the destruction.
      this._waterImpact(ctx);
    } else if (this.state === 'capsizing') {
      // v1.5.0 D8 progressive flooding capsize (Concordia/Estonia):
      // no breakup — the flooding state machine drives the list in
      // steps tied to events, the deck edge dips, she rolls to 90°
      // and sinks on her side, intact. Pods wind down as they flood.
      const cap = this._capsize;
      cap.t += dt;
      cap.stageT += dt;
      if (cap.stage < cap.stages.length - 1 && cap.stageT >= cap.stages[cap.stage].dur) {
        cap.stage++;
        cap.stageT = 0;
        const ns = cap.stages[cap.stage];
        cap.listTarget = ns.listDeg * Math.PI / 180 * cap.side;
        if (this.lastCapsize) this.lastCapsize.stages.push({ t: +cap.t.toFixed(1), listDeg: ns.listDeg, event: ns.event });
        // v1.9.7: the final stage is a drag-limited plunge (same
        // shape as the intact sink) — there is no duration to scale
        // any more. The plunge is anchored at the y when the last
        // stage STARTS (the pre-last stages ease her down at 0.5 m/s
        // from the contact altitude, so anchoring at impactY would
        // teleport her ~37 m down in one frame at the stage boundary
        // — the same snap the sinking branch had in v1.7.7).
        if (cap.stage === cap.stages.length - 1 && !cap._sinkScaled) {
          cap._sinkScaled = true;
          cap._sinkStartY = this.y;
          cap._baseY = this.y;
          cap._plungeVy = 0.5; // she was easing down at 0.5 m/s in staging
        }
      }
      const listErr = cap.listTarget - this.list;
      this.list += Math.max(-0.06 * dt, Math.min(0.06 * dt, listErr));
      // Player roll trim bleeds out through the capsize (no snap at
      // the alive -> capsizing boundary); the staged list owns her.
      this._rollTrimApplied += (0 - this._rollTrimApplied) * (1 - Math.exp(-dt / this.tauRoll));
      this.roll = this.bank + this.list + this.heelKick + this._rollTrimApplied;
      this.pitch += (cap.trimTarget - this.pitch) * Math.min(1, dt * 0.2);
      // Settle slowly while listing; once the roll to 90° is running
      // (last stage) she sinks sideways, intact.
      const seaHc = ctx.sea.waveHeight(this.x, this.z, ctx.time);
      if (cap.stage >= cap.stages.length - 1) {
        // v1.9.7: the final stage is a drag-limited plunge, same
        // shape as the intact sink — the deck is already under (she
        // rolled 90°), so there is no flooding phase here: she goes
        // straight to the plunge from the staging altitude, at the
        // same terminal velocity (10 m/s heli, 11 m/s BB) and tau.
        const vTermCap = this.shipType === 'helibattleship' ? 11 : 10;
        if (cap._plungeVy === undefined || cap._plungeVy === null) cap._plungeVy = 0.5;
        if (cap._baseY === undefined || cap._baseY === null) cap._baseY = this.y;
        cap._plungeVy += (vTermCap - cap._plungeVy) * (1 - Math.exp(-dt / 3));
        cap._baseY -= cap._plungeVy * dt;
        // v1.6.0 Item 2: the sink ends on the seabed — clamped at the
        // floor (see _floorRestY) and the wreck rests there, visible,
        // instead of going 'gone' at -55 m.
        const capRestY = Math.max(this._floorRestY(), this._supportRestY());
        // v1.7.7 (item 4): the plunge is anchored at the last-stage-
        // entry altitude (cap._sinkStartY), NOT at impactY — see the
        // stage-advance block above. The bubbles still rise from the
        // sea level (cap.impactY), which is where they belong.
        const capStartY = (cap._sinkStartY !== undefined && cap._sinkStartY !== null) ? cap._sinkStartY : cap.impactY;
        const waveKc = Math.max(0, Math.min(1, 1 + (cap._baseY - seaHc) / 50));
        this.y = Math.max(cap._baseY + seaHc * 0.8 * waveKc, capRestY);
        // Progress fraction for the bubble cadence (was cap.sinkT).
        const f = Math.max(0, Math.min(1, (capStartY - this.y) / Math.max(1, capStartY - capRestY)));
        this.bubbleT = (this.bubbleT || 0) - dt;
        // v1.9.12: bubble diet (see vfx.bubbles) + capsize gets the
        // boil/foam surface signature it never had.
        if (this.bubbleT <= 0 && f < 0.9 && ctx.vfx.liveParticles() < 1200) { this.bubbleT = 0.4 - 0.22 * Math.min(1, f / 0.7); ctx.vfx.bubbles(this.x, cap.impactY, this.z, 3 + Math.floor(f * 4), 160); }
        this.boilT = (this.boilT || 0) - dt;
        if (this.boilT <= 0 && f < 0.9) { this.boilT = 0.45; ctx.vfx.sinkSurface(this.x, cap.impactY, this.z, 333); }
        if (cap._baseY <= capRestY || cap.t > 600) {
          this.state = 'rested';
          // v1.7.2: slope tilt first, so the rest snap uses the tilted attitude.
          this._applyFloorSlope();
          // Rotation first, so the rest snap uses this frame's attitude.
          this.group.rotation.set(this.pitch, -this.heading, this.roll);
          // v1.7.2 (sinking solidity): rest on the support when one is
          // below her (a wreck she capsized onto), not through it to
          // the floor — _supportRestY() is -Infinity with no support,
          // so the floor snap is unchanged in the open-water case.
          this.y = Math.max(this._floorRestY(), this._supportRestY()); this.group.position.y = this.y;
          if (this.lastCapsize) { this.lastCapsize.rollDeg = +(this.roll * 180 / Math.PI).toFixed(1); this.lastCapsize.durationS = +cap.t.toFixed(1); }
          if (ctx.wreckage) ctx.wreckage.spawn(this.x, this.z, {
            name: this.name, heading: this.heading, side: this.side,
            along: 120, across: 35, chunks: 10, slickR0: 55,
            shipType: this.shipType, // v1.9.0: battleship fields carry her own fragments
            vx: 0, vz: 0, born: ctx.time, burning: this.fires.length > 0,
          });
        }
      } else {
        this.y = Math.max(seaHc + 2, this.y - dt * 0.5);
      }
      this.group.position.set(this.x, this.y, this.z);
      this.group.rotation.set(this.pitch, -this.heading, this.roll);
    } else if (this.state === 'sinking') {
      // v1.8.2 (S6 lift-out): a ship that touched the water under power
      // is not committed to the seabed while she can still lift her own
      // weight. The sinking branch previously never read throttle or
      // lift at all, so a ship at 71% on FULL throttle (max lift 1.03x
      // weight) sank at ~-1.5 m/s to the seabed while the player held
      // FULL (probed: liftFrac 0.711, throttle 1.0, targetAlt 129, she
      // sank -13.8 -> -73.5 m after the repair). Now, while she is
      // still shallow (y > -60 m — the S6 screenshots show -28 and
      // -43 m) and not mid-breakup, and her STEADY commanded lift
      // exceeds her weight (throttle x liftFrac x 1.45 >= 1), she
      // climbs back out on the flight climb model instead of following
      // the sink curve. The gate uses the steady lift, not the spooled
      // one: the 6 s spool would otherwise close the window before it
      // opens (the spool needs ~15 s to cross 1.0 from 0.84, while the
      // sink clock advances in the meantime), and the sputter is left
      // out of the gate so it cannot flicker the decision at ~1 Hz.
      // The 6 s rotor spool still runs here (same instant-down /
      // exponential-up shape as in flight) and sets the climb RATE, so
      // a throttle step develops gradually: she first arrests her
      // sinking (vy -> 0), then climbs as the rotors spool up. The
      // sink clock freezes while she climbs (she is not flooding
      // further); only once her keel clears the surface does she
      // return to 'alive', so the alive branch's _waterImpact never
      // re-fires her into sinking. A ship whose steady lift is below
      // her weight keeps the existing sink — settle to draft, then
      // sink as she floods — she is holed, and floating at draft
      // indefinitely would contradict the flooding model. (A ship at
      // exactly hover, lift == 1, arrests her sink and holds at the
      // surface: climb rate 0, neither sinking nor climbing.)
      // v1.8.2 (S6 lift-out, rev 2): two corrections, both found by
      // the v1.8.2 repro (V2a/V2b) after the first version went in.
      // (1) LATCH. The first version re-evaluated the y > -60 gate
      // every substep, so a ship that entered sinking fast (V2a:
      // vy -97 m/s after a reactor-death fall; V2b: -72 m/s) dropped
      // below -60 m while still arresting, the gate closed, and the
      // sink curve snapped y back to the contact altitude (~+35 m)
      // in ONE substep — and vy = (y - prevY)/dt then spiked to
      // ~+1950 m/s, rocketing her to the 5000 m ceiling (V2b ended
      // 'alive' at y 5000; V2a fell back and shattered at 232 m/s).
      // The climb-out is now latched in _climbingOut: the y > -60
      // gate is an ENTRY condition only, and once latched she stays
      // in the climb-out until she recovers or her lift genuinely
      // fails. (2) REACTOR GATE. A ship whose reactor is dead has
      // no power for the rotors — the falling branch gives a damage
      // fall zero lift (_fallZeroThrottle false), so a reactor-death
      // fall must not climb out either. V2a's reactor burned to 0
      // before the water; the first version let her climb out on pod
      // lift alone. The gate now also requires zones.reactor.hp > 0.
      // On lift failure mid-climb the sink curve is re-anchored to
      // her current position (_sinkPrevY = y, sinkT = 0) so resuming
      // the sink never snaps y back to the contact altitude.
      const seaH0 = ctx.sea.waveHeight(this.x, this.z, ctx.time);
      const liftSteady = this.throttle * this.liftFrac * PHYSICS.T_LIFT_MAX_RATIO * this.liftRatio; // v1.9.0: S6 lift-out gate derated for the battleship's extra mass
      const liftTarget0 = liftSteady * this._sputterFactor(ctx.time);
      if (liftTarget0 < this._liftSpool) this._liftSpool = liftTarget0;
      else this._liftSpool += (liftTarget0 - this._liftSpool) * (1 - Math.exp(-dt * Math.max(this.liftFrac, 0.05) / this.spoolTau));
      const reactorAlive = !this.zones || !this.zones.reactor || this.zones.reactor.hp > 0;
      const liftOk = liftSteady >= 1.0 && reactorAlive;
      // v1.9.1 (sunk rule): the point of no return is FULL
      // SUBMERSION — the ship's highest point (box top, +34 m at
      // level attitude — see boxMaxOff) passing below the local sea
      // surface. Once she is fully under she is SUNK: she keeps
      // sinking to the seabed and can never climb back out through
      // the surface. The S6 surface recovery is preserved: a ship
      // that lands gently and MAINTAINS FLOATING — top still above
      // the surface, under power, lift >= 1.0x, live reactor — still
      // climbs out. The old y > -60 entry gate is replaced by the
      // submersion test (a ship with her top above the surface has
      // y > -34, inside the old -60 window; a ship at y -43 whose
      // top is 9 m under can no longer climb out, which is the
      // defect Nicholas reported). The latch is revoked the substep
      // she goes fully under, and the sink curve is re-anchored
      // there, so a fast-entry ship that latches at the surface and
      // plunges under before the climb arrests her still sinks.
      // The test reads the instantaneous local wave height, so a
      // ship whose top sits within a wave height (~1-2 m) of the
      // surface is at the surface, not sunk — the ambiguity is
      // ~1-2 m at the threshold.
      const topY0 = this.y + this.boxMaxOff();
      const submerged = topY0 < seaH0;
      // v1.9.0 (draft): the lift-out waits for the draft settle — a
      // live ship that latches the climb-out on her first sinking
      // substep would otherwise arrest at the contact altitude
      // (keel-touch) and hold there at ~0 m draft, perched, for as
      // long as she holds hover (climb rate 0 at lift == 1). She
      // settles to her draft first (DRAFT_SETTLE_S, <= 1 s), then
      // climbs out from the waterline — or holds AT draft. Skipped
      // when there is no draft settle to wait for (no _draftY, or
      // already at/below it). The 1 s wait cannot close the S6 window:
      // the sink curve descends < 1 m in that second, so y stays
      // far above the -60 m entry gate.
      // v1.9.7: the draft-settle clock is its own timer now (the sink
      // clock it used to derive from is gone). It advances only while
      // she is actually sinking — frozen while climbing out, reset on
      // re-anchor — so a re-anchored sink re-eases to her draft over
      // a fresh second instead of snapping there in one frame.
      const settleElapsed = this._sinkSettleT || 0;
      const settleDone = (this._draftY === undefined || this._draftY === null
        || this.y <= this._draftY || settleElapsed >= DRAFT_SETTLE_S);
      if (this.breakState === 'none' && !submerged && liftOk && settleDone) this._climbingOut = true;
      else if (this._climbingOut && (!liftOk || submerged || this.breakState !== 'none')) {
        // Lift failed mid-climb (throttle cut, pods lost, reactor
        // died) or she went fully under: re-anchor the sink curve
        // to where she is now, so the sink resumes from her current
        // depth instead of snapping y back to the water-contact
        // altitude.
        this._climbingOut = false;
        // v1.9.7: re-anchor the two-phase sink to where she is now,
        // so the sink resumes from her current depth instead of
        // snapping y back to the water-contact altitude. The phase
        // follows her depth (already below the deck edge -> plunge,
        // at her current descent speed), and the settle clock restarts
        // so the draft ease re-runs from here if she is still above
        // her draft waterline.
        this._sinkPrevY = this.y;
        this._sinkBaseY = this.y;
        this._sinkSettleT = 0;
        this._sinkActiveT = 0;
        this._sinkPhase = (this._sinkPlungeY !== undefined && this._sinkPlungeY !== null && this.y <= this._sinkPlungeY) ? 1 : 0;
        this._sinkVy = Math.max(0, -(this.vy || 0));
        this.sinkT = 0;
      }
      const climbingOut = !!this._climbingOut;
      if (climbingOut) {
        const climbOut = Math.max(0, ((this._liftSpool || 0) - 1) * PHYSICS.THROTTLE_CLIMB);
        this.vy += (climbOut - this.vy) * (1 - Math.exp(-dt / this.tauVy));
        this.y += this.vy * dt;
        const lowOff0 = this._visualLowOff();
        const lowestY0 = this.y + (lowOff0 !== null && lowOff0 !== undefined ? lowOff0 : this.boxMinOff());
        // v1.8.2 (S6 lift-out, flap fix): transition to 'alive' only
        // once the keel is 8 m clear of the local sea — _waterImpact
        // fires whenever the lowest point is within 2 m of the surface
        // (its +2 m splash margin), so transitioning at keel-clear
        // (lowestY > seaH) made the alive branch re-fire _waterImpact
        // on the very next substep and flap sinking<->alive every
        // substep (probed: ~140 transitions in 5.5 s, y creeping 36 ->
        // 38 m). The 8 m margin clears the +2 m impact margin plus the
        // largest plausible wave crest above the sampled sea height.
        if (lowestY0 > seaH0 + 8) {
          this.state = 'alive';
          this._climbingOut = false;
          // Safety net: vy at the transition is the climb rate
          // (<= ~2 m/s in practice); if anything ever left it large,
          // clamp it so she cannot rocket out of the water.
          if (this.vy > 25) this.vy = 25;
          if (this.vy < -25) this.vy = -25;
          this.sinkT = 0; this._sinkFloodStage = 0;
          this._sinkPhase = 0; this._sinkVy = 0; this._sinkBaseY = null; this._sinkSettleT = 0; this._sinkActiveT = 0;
          this._sinkCookInit = false; this._floatCookInit = false; this._floatCookDone = false; this._sinkElapsed = 0;
        }
      }
      // v1.9.7 (two-phase sink): the descent is INTEGRATED, not a
      // clock. Phase 0 (flooding): constant-rate descent at
      // _sinkFloodV from the draft settle until the deck edge goes
      // under (_sinkPlungeY). Phase 1 (plunge): drag-limited
      // acceleration toward _sinkVTerm with tau ~3 s — a flooded hull
      // reaches terminal velocity in seconds. The draft settle
      // (v1.8.2) still eases her from the contact altitude to _draftY
      // over the first DRAFT_SETTLE_S so a gentle arrival sits IN the
      // water, not perched on her keel — it rides on top of the
      // integrated depth, exactly as it rode on the old curve. The
      // swell coupling fades with depth now (a swell does not reach
      // 100 m down); the old code faded it with the clock instead.
      // The settle clock advances only while she is actually sinking
      // (frozen while climbing out).
      if (!climbingOut) this._sinkSettleT = (this._sinkSettleT || 0) + dt;
      if (!climbingOut) this._sinkActiveT = (this._sinkActiveT || 0) + dt;
      // Lazy init for any entry that did not come through _waterImpact
      // (there is none in the game today — this is a guard, not a path).
      if (this._sinkBaseY === undefined || this._sinkBaseY === null) {
        this._sinkBaseY = this.y;
        this._sinkFloodV = 0.2 + 2.3 * (this.floodFrac || 0);
        this._sinkVTerm = this.shipType === 'helibattleship' ? 11 : 10;
        this._sinkVy = 0; this._sinkPhase = 0;
        this._sinkPlungeY = (this.impactY || 0) - 1;
      }
      const waveH = ctx.sea.waveHeight(this.x, this.z, ctx.time);
      const prevY = this.y;
      // v1.6.0 Item 2: the sink ends on the seabed — clamp at the
      // floor (see _floorRestY). She settles onto it as she rolls,
      // instead of sinking through to -55 m and vanishing.
      // v1.7.2 (sinking solidity): or on a support — a wreck below her
      // holds her at its deck, so she stacks instead of phasing
      // through it. _supportRestY() is -Infinity with no support.
      const sinkRestY = Math.max(this._floorRestY(), this._supportRestY());
      this._sinkRestY = sinkRestY; // v1.9.7: the roster ETA reads this
      // v1.7.7 (item 4): the descent is anchored at the CONTACT
      // altitude (_sinkPrevY — the carrier's y when the true lowest
      // point touched the water), not at impactY (the sea surface).
      // The old impactY anchoring teleported the ship ~46 m down in
      // one frame at sinking entry (vy spike ~−835 m/s) — the
      // "override" Nicholas reported. _sinkPrevY is set in
      // _waterImpact; impactY is the fallback for any other entry.
      const startY = (this._sinkPrevY !== undefined && this._sinkPrevY !== null) ? this._sinkPrevY : this.impactY;
      if (!climbingOut) {
        if (this._sinkPhase === 0) {
          this._sinkVy = this._sinkFloodV;
        } else {
          // Drag-limited approach to terminal velocity:
          // v += (v_term - v) * (1 - exp(-dt/3)).
          this._sinkVy += (this._sinkVTerm - this._sinkVy) * (1 - Math.exp(-dt / 3));
        }
        this._sinkBaseY -= this._sinkVy * dt;
      }
      // v1.8.2 (draft / waterline): settle to the draft waterline
      // over the first DRAFT_SETTLE_S as she floods — v1.9.0: 1 s,
      // not 3 s (the v190 draft probes showed the 3 s ease left the
      // mean keel submersion at 7.65 m heli / 9.27 m BB over the float
      // window) — smoothstep, a buoyancy catch, no pop. Skipped when
      // _draftY was not recorded (a non-water-impact entry into this
      // branch) or is not below the contact altitude.
      let settleShift = 0;
      if (this._draftY !== undefined && this._draftY !== null && this._draftY < startY) {
        const s01 = Math.min(1, settleElapsed / DRAFT_SETTLE_S);
        const settleF = s01 * s01 * (3 - 2 * s01);
        settleShift = (startY - this._draftY) * settleF;
      }
      // Swell coupling, faded with depth below the local surface.
      const waveK = Math.max(0, Math.min(1, 1 + (this._sinkBaseY - waveH) / 50));
      if (!climbingOut) {
        this.y = Math.max(this._sinkBaseY - settleShift + waveH * 0.8 * waveK, sinkRestY);
        this.vy = dt > 0 ? (this.y - prevY) / dt : 0;
      }
      // v1.9.7: sinkT is now a PROGRESS fraction (drop completed),
      // not a clock — the roster ETA, the bubble/boil cadence below
      // and probes read it that way. sinkRate is the live descent
      // speed (the roster's "m/s" line).
      const dropTotal = Math.max(1, startY - sinkRestY);
      this.sinkT = Math.max(0, Math.min(1, (startY - this.y) / dropTotal));
      this.sinkRate = Math.max(0, -(this.vy || 0));
      const f = Math.min(1, this.sinkT);
      // The deck edge is under: the flooding phase ends and the plunge
      // begins (judged on the visual y, so the settle and the swell
      // count — the deck goes under when the SHIP is that deep).
      if (!climbingOut && this._sinkPhase === 0 && this.y <= this._sinkPlungeY) {
        this._sinkPhase = 1;
        // v1.9.12: plunge entry is a visible beat — the deck goes
        // under: a foam ring races out and, if she is still burning
        // above the waterline, a steam burst as the sea takes the
        // fires. One-shot, pool-guarded inside vfx.
        ctx.vfx.sinkRing(this.x, this.impactY, this.z);
        if (this.fires.length) ctx.vfx.steamBurst(this.x, this.impactY, this.z);
      }
      // v1.5.0 §4.2: flooding is a CASCADE, not a fill — the list
      // grows in steps as compartments flood (each step adds ~3.5°
      // toward the damage side), and the trim is set by where the
      // water is: bow-first is common (fine bow sections have less
      // reserve buoyancy), so she trims bow-down as she goes. The list
      // itself develops at ≤0.035 rad/s (≈2°/s) toward the
      // damage-derived sinkRollTarget (see below).
      // v1.9.7: the steps are tied to the FLOODING phase (depth
      // descended from the draft waterline to the deck edge), not to
      // the old sink clock — the list develops while she is visibly
      // settling at the surface, as it should.
      const floodSide = Math.sign(this.sinkRollTarget || this._damageList || 1);
      const floodTopY = (this._draftY !== undefined && this._draftY !== null) ? this._draftY : startY;
      const floodSpan = Math.max(1, floodTopY - this._sinkPlungeY);
      const floodProg = Math.max(0, Math.min(1, (floodTopY - this.y) / floodSpan));
      // v1.9.12: the flooding list develops CONTINUOUSLY with
      // floodProg (compartment flooding is progressive, not three
      // ratchet clicks at 25/50/75%), to the same total the three
      // +0.06 steps reached, scaled by how holed she is (floodFrac)
      // — a shattered hull lists harder as she floods than a lightly
      // damaged one. Bow trim likewise scales (below). The roll-rate
      // cap downstream is unchanged.
      if (this._sinkRollBase === undefined || this._sinkRollBase === null) this._sinkRollBase = this.sinkRollTarget;
      this.sinkRollTarget = this._sinkRollBase + floodSide * 0.18 * (0.7 + 0.6 * (this.floodFrac || 0)) * floodProg;
      this._sinkFloodStage = floodProg >= 0.75 ? 3 : floodProg >= 0.5 ? 2 : floodProg >= 0.25 ? 1 : 0; // probe compat
      this._sinkTrimTarget = -(0.03 + 0.07 * (this.floodFrac || 0)); // bow-first, harder when holed
      this.pitch += (this._sinkTrimTarget - this.pitch) * Math.min(1, dt * 0.2);
      const rollErr = this.sinkRollTarget - this.roll;
      this.roll += Math.max(-0.035 * dt, Math.min(0.035 * dt, rollErr));
      this.group.position.y = this.y;
      this.group.rotation.x = this.pitch;
      this.group.rotation.y = -this.heading;
      this.group.rotation.z = this.roll;
      // v1.5.0 D11 post-splashdown cook-offs: a burning wreck keeps
      // popping after it hits the water (1-3 bursts over the first
      // ~18 s of sinking). Visual/audio only.
      if (!this._sinkCookInit) {
        this._sinkCookInit = true;
        this._sinkElapsed = 0;
        this._sinkCookoffs = [];
        if (this.fires.some(fl => fl.zone === 'magazine' || fl.zone === 'reactor')) {
          const n = 1 + Math.floor(Math.random() * 3);
          for (let i = 0; i < n; i++) this._sinkCookoffs.push({ at: 2 + Math.random() * 16, fired: false });
          this._sinkCookoffs.sort((a, b) => a.at - b.at);
        }
      }
      // v1.8.0 float-then-break-up: a wreck that settles on the water
      // with a HOT volatile fire (reactor/magazine, intensity > 0.85 —
      // burning since the kill, mature by splashdown) cooks off while
      // she is still floating. The hull is holed and flooding, the
      // water impact has already shocked her, and the fire has had
      // minutes to reach the volatile stores. ONE attempt, 5-12 s
      // after contact (seeded), so she visibly floats first — the
      // attempt goes through detonate(), so the energy gate decides
      // (>= 1.8 breaks up at the surface, below it she keeps sinking
      // whole, silently). If she is already under at fuse time, or
      // the fire is out, there is no attempt. The fire-drain path
      // (reactor HP -> 0 in the fire loop) is a second trigger for
      // free — detonate() applies the same floating gate there.
      if (!this._floatCookInit) {
        this._floatCookInit = true;
        this._floatCookAt = null;
        this._floatCookDone = false;
        if (this.fires.some(fl => (fl.zone === 'magazine' || fl.zone === 'reactor') && (fl.intensity || 0) > 0.85)) {
          this._floatCookAt = ctx.time + 5 + this._brkRng() * 7;
        }
      }
      this._sinkElapsed = (this._sinkElapsed || 0) + dt;
      for (const ck of this._sinkCookoffs || []) {
        if (ck.fired || this._sinkElapsed < ck.at) continue;
        ck.fired = true;
        ctx.vfx.cookoffBurst(this.x, this.y + 4, this.z, 1, { x: this.vx || 0, y: this.vy || 0, z: this.vz || 0 });
        if (ctx.audio) ctx.audio.boom(false);
      }
      // v1.8.0: the floating cook-off fires here. Magazine first (the
      // classic floating-wreck breakup), else the reactor. detonate()
      // re-checks the floating gate, so a late fuse is a silent no-op.
      if (this._floatCookAt != null && !this._floatCookDone && ctx.time >= this._floatCookAt) {
        this._floatCookDone = true;
        const z = this.fires.some(f => f.zone === 'magazine') ? 'magazine'
          : this.fires.some(f => f.zone === 'reactor') ? 'reactor' : null;
        if (z) this.detonate(ctx, z);
      }
      // v1.5.0 D14 implosion at depth (Derbyshire: voids collapse at
      // 25-100 m): below 25 m a late underwater bubble/debris burst as
      // an air pocket collapses. Fires once.
      // v1.7.2: only when actually going deep — a ship settling onto a
      // shallow shelf (local floor above -100 m) never implodes.
      if (!this._sinkImploded && this.y < -25 && floorY(this.x, this.z) < -100) {
        this._sinkImploded = true;
        ctx.vfx.implosionBurst(this.x, this.y, this.z);
        if (ctx.audio) ctx.audio.boom(false);
      }
      this.bubbleT = (this.bubbleT || 0) - dt;
      // v1.5.0 §4.2: bubbles/boil INCREASE as trapped air is forced
      // out, then stop when the hull is full (silent past f = 0.9).
      // v1.9.12 pool diet: interval 0.12->0.04 s was ~275-325
      // spawns/s (~1,100-1,300 live per ship); now 0.4->0.18 s with
      // half the count and a pool guard — same read, ~1/6 the pool.
      if (this.bubbleT <= 0 && f < 0.9 && ctx.vfx.liveParticles() < 1200) {
        this.bubbleT = 0.4 - 0.22 * Math.min(1, f / 0.7);
        ctx.vfx.bubbles(this.x, this.impactY, this.z, 3 + Math.floor(f * 4), 160);
        // v1.7.4: a bubble trail rises from the hull itself for the
        // underwater view (guarded — the surface bubbles above are not).
        if (this.y < -5 && ctx.vfx.liveParticles() < 1200) {
          ctx.vfx.bubbles(this.x, this.y, this.z, 4, 60);
        }
      }
      this.boilT = (this.boilT || 0) - dt;
      // v1.9.12: the boil starts at the surface (draft settle /
      // flooding), not only past f = 0.15 of the whole drop — on a
      // deep sink f = 0.15 is ~70 m down, so the surface above a
      // flooding hull was glassy for the first half-minute.
      if (this.boilT <= 0 && (this.y > this.impactY - 40 || f > 0.15) && f < 0.9) { this.boilT = 0.4 - 0.2 * Math.min(1, f / 0.7); ctx.vfx.sinkSurface(this.x, this.impactY, this.z, 333); }
      // v1.9.12: foam collar at the waterline while she settles to
      // her draft and floods at the surface (phase 0, near impactY).
      this._collarT = (this._collarT || 0) - dt;
      if (this._collarT <= 0 && this._sinkPhase === 0 && this.y > this.impactY - 25) {
        this._collarT = 0.35;
        ctx.vfx.foamCollar(this.x, this.impactY, this.z, this.heading, CARRIER_LEN);
      }
      // v1.7.4: the expanding foam ring, on its own slow timer (see the
      // piece branch — same signature for a whole sinking hull).
      this._sinkRingT = (this._sinkRingT || 0) - dt;
      if (this._sinkRingT <= 0 && f > 0.15 && f < 0.9) {
        this._sinkRingT = 2;
        ctx.vfx.sinkRing(this.x, this.impactY, this.z);
      }
      // v1.6.0 Item 2: she rests on the seabed when the descent
      // reaches the floor — visible and selectable for the rest of
      // the round. The rest test reads the wave-free descent
      // (_sinkBaseY minus the settle shift), so a swell crest cannot
      // hold her off the seabed. The old f>=1 pop hid her at -55 m.
      // The safety is a 600 s sinking-active cap (a real sink is
      // < 100 s); it can only fire if the floor test somehow never
      // does. The rotation was already set above, so the rest snap
      // uses this frame's attitude.
      if (!climbingOut && (this._sinkBaseY - settleShift <= sinkRestY || (this._sinkActiveT || 0) > 600)) {
        this.state = 'rested';
        // v1.7.2: slope tilt first, so the rest snap uses the tilted attitude.
        this._applyFloorSlope();
        this.group.rotation.x = this.pitch;
        this.group.rotation.y = -this.heading;
        this.group.rotation.z = this.roll;
        // v1.7.2 (sinking solidity): rest on the support when one is
        // below her, not through it to the floor.
        this.y = Math.max(this._floorRestY(), this._supportRestY()); this.group.position.y = this.y;
        ctx.vfx.burst(this.x, this.impactY, this.z, 30, [0.8, 0.9, 1], 4, 4);
        // v1.4.0 (item 6): instead of vanishing after ~30 s (the old
        // six life-30 dark sprites below), she leaves persistent
        // floating wreckage — debris chunks + an oil slick that drift
        // with the current for the rest of the round (js/wreckage.js).
        // The short smoke puffs stay as the final gasp only.
        if (ctx.wreckage) ctx.wreckage.spawn(this.x, this.z, {
          name: this.name, heading: this.heading, side: this.side,
          along: 120, across: 35, chunks: 10, slickR0: 55,
          shipType: this.shipType, // v1.9.0: battleship fields carry her own fragments
          vx: this.vx || 0, vz: this.vz || 0, born: ctx.time,
          burning: this.fires.length > 0, // v1.5.0 D12: burning slick
        });
        // v1.9.12: final gasp tightened — was 4 dark sprites scattered
        // ±50 m at opacity 0.7, readable as detached dark blobs on the
        // sea. Now clustered over the wreck site, paler, and rising.
        for (let i = 0; i < 4; i++) {
          const s = ctx.vfx.spawnSprite(this.x + (Math.random() - 0.5) * 60, this.impactY + 1, this.z + (Math.random() - 0.5) * 60, 4, 14, 10, 0.1, 0x4a3a2a, 0.45);
          s.vx = (Math.random() - 0.5) * 2; s.vz = (Math.random() - 0.5) * 2; s.vy = 1.5;
        }
        if (ctx.onCarrierLost) ctx.onCarrierLost(this);
      }
    }
    // v1.5.0 D9: re-aim the core clip planes every frame (same rule as
    // BreakupPiece.refreshClipPlanes — the planes live in local space
    // and the group moves/turns under them).
    this._aimCoreClip();
  }
}
