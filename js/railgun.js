// js/railgun.js — v1.7.0 bow railguns + heavy rockets (spec v17-design.md §1).
// One RailgunSystem per carrier, automatically controlled and fired by the
// ship — player and AI alike, identical constants, identical scoring,
// identical reloads (symmetry rule, spec §1.5). No player aiming, no
// firing button. Railgun slugs are fast direct fire vs enemy carriers
// only (never jets); heavy rockets are slow lofted area-effect strikes,
// interceptable ordnance in G.missiles (same AD path as ASMs).
// v1.7.2: the guns are careful now — fire control holds a shot whose
// line from the muzzle is blocked by a teammate (an alternate clear
// target is taken instead, else the guns wait), and a slug that is
// already away hits the FIRST ship on its path, friend or foe, as a
// backstop for a teammate crossing the line after firing. Friendly
// railgun kills should stay rare, not routine.
// RailgunSystem imports THREE only — carrier.js importing this module is
// cycle-safe. The system is constructed per carrier in game.js startGame
// and updated from stepSim with (dt, ctx, G).
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { mergeGeometries } from './vendor/addons/utils/BufferGeometryUtils.js?v=19151';
import { MISSILE_B64 } from '../assets/missile.b64.js?v=19151'; // v1.9.15 procedural Kh-29-style missile (base64 module, like the ship assets)

// ---- Frozen constants (D1/D2/D3: Nicholas's calls) ----
export const RAILGUN_RANGE = 3500;      // m
export const RAILGUN_MUZZLE_V = 1800;   // m/s, straight-line (no drop)
export const RAILGUN_DMG = 40;          // per hit (D1: SAM-equivalent)
export const RAILGUN_RELOAD = 90;       // s per gun, alternating — v1.7.2 rebalance (was 8): the opening salvo decided 8v8 battles in ~21 game-s (4 kills, 81 shots/72 hits). The steady-rate model (enemy fleet lands ~9.5 hits on the focus in the first 60 s vs ~36, below the ~12-18-hit kill cost) does NOT cover the synchronised t=0 volley: all 8 guns start ready, and a volley can cluster 5 of 8 hits into the reactor zone and detonate it in ~3 s (measured on reload-only code). The opening is made survivable by the COMBINED v1.7.2 changes — spawn separation (only the nearest ships in range at t=0), hold-fire on blocked lines, and +20% zone health (reactor now needs 5 hits) — and the combined salvo probe measured it: first kill t=52.5, 1 kill in the first 60 s, jets airborne (max 26) while the fleets are nearly intact. Damage, range, aim unchanged.
export const RAILGUN_PROX_FUSE = 15;    // m
// v1.7.7: VENTRAL mount (was bow deck). The turret trains a full 360° —
// no blind stern sector any more — but a ventral gun cannot shoot UP
// through its own hull, so the arc is a HULL-CLEARANCE arc, not a fixed
// bearing limit: _inArc() below ray-marches the slug path + barrel
// sweep against the hull profile (carrier._ventralClear, 2 m safety
// margin). MEASURED arc (v177-arc.mjs, same logic): level-blind sector
// bearings 152°–208.5° off the bow (57° wide, dead astern — the old
// bow turret's was 160°); max clearing elevation by bearing: 0°→+38°,
// 30°→+35°, 45°→+31°, 60°→+25°, 90°→+10°, 120°→+5°, 150°→+1°,
// 165°/180°→−6° (astern: downward shots only). Downward: −75° at every
// bearing. What it can no longer hit: targets far ABOVE the ship
// (overhead / high-elevation targets the bow turret reached at +75°);
// same-altitude targets are engageable at every bearing except the
// 57° dead-astern level wedge. RAILGUN_ARC is now the train limit
// (180° = full circle).
export const RAILGUN_ARC = 180;         // deg off the bow (half-angle) — full train
export const RAILGUN_ELEV_MIN = -75;    // deg (mechanical; clearance narrows the usable band by bearing)
export const RAILGUN_ELEV_MAX = 75;     // deg (mechanical; clearance narrows the usable band by bearing)
// v1.7.7: ventral turret geometry (carrier-local, shared with carrier.js
// _buildWeapons — the muzzle/pivot the clearance test marches from).
export const VENTRAL_MOUNT_Z = -140;    // bow underside station (keel -17.2 m)
export const VENTRAL_TRAIN_Y = -18.6;   // train origin, just below the keel
export const VENTRAL_PIVOT = { x: 0, y: -21.1, z: -142 }; // elev origin (barrel pivot)
export const VENTRAL_MUZZLE = { x: 0, y: -21.1, z: -158 }; // muzzle (per gun at x ±1.6)
// v1.9.0: HELIBATTLESHIP main battery — Nicholas's direction
// (2026-12-09 14:20 SGT), superseding the open re-balance: damage
// SAME as the existing railgun, 40 per slug; reload SLIGHTLY faster,
// 75 s per turret (vs 90 s existing, ~20% faster). All 3 barrels of
// a turret fire together as one salvo per reload cycle, each turret
// on its own cycle, staggered 15 s at the start so there is no
// 12-gun alpha at t=0. Totals: a turret salvo is 3 x 40 = 120 if
// all three slugs hit; a full four-turret broadside is up to 480.
// Only two turrets bear at any bearing (forward pair forward, aft
// pair aft), so the sustained rate is 6 barrels / 75 s = 3.2 dps
// vs the helicarrier's 2 barrels / 90 s = 0.89 dps; all four
// bearing (a crossing shot) is 6.4 dps. Slugs carry the same
// v1.7.7 ventral-railgun visuals (beam, charge, muzzle, recoil).
// The helicarrier's railgun and the heavy rocket numbers are
// UNCHANGED.
export const HB_RAILGUN_DMG = 40;       // per barrel (3-barrel salvo = 120)
export const HB_TURRET_RELOAD = 75;     // s per turret (3-barrel salvo)
export const HB_TURRET_STAGGER = 15;    // s between turrets' first readiness
export const HB_ROCKET_VOLLEY = 4;      // rockets per volley (pods 0, 3, 8, 11)
export const HB_ROCKET_VOLLEY_GAP = 0.6; // s between rockets in a volley
export const HB_ROCKET_PODS = [0, 3, 8, 11]; // volley pods (sorted by z, then x): port bow, starboard bow, port stern, starboard stern
export const ROCKET_RANGE = 4500;       // m
export const ROCKET_SPEED = 200;        // m/s
export const ROCKET_RELOAD = 90;        // s per carrier, one out at a time
export const ROCKET_BLAST_R = 70;       // m
export const ROCKET_DMG_CENTRE = 60;    // D1: 60 centre -> 15 rim
export const ROCKET_DMG_RIM = 15;
export const ROCKET_MAX_T = 60;         // s flight fizzle
export const FC_TICK = 0.5;             // s between fire-control re-evals
export const TURRET_SLEW_YAW = 1.5;     // rad/s
export const TURRET_SLEW_ELEV = 1.0;    // rad/s
export const TURRET_AIM_TOL = 0.05;     // rad — turret must be on target to fire
// v1.9.13 (Workstream B, Nicholas 2026-12-16: helibattleship weapons
// visual enhancement; helicarrier ventral gun + F-18s are FUTURE work
// and keep their exact v1.9.12 visuals). VISUAL constants only —
// damage, reload, range, muzzle velocity, rocket speed/blast and all
// fire-control numbers above are untouched. A battleship turret is a
// ~1,700 t armoured mount: it must MOVE like one. Traverse/elevation
// get inertia (acceleration-limited slew with a braking curve, so it
// spools up, runs at the same max rate as before, and settles damped
// onto the aim point instead of snapping at constant rate and
// stopping dead). The pose clamp (_clampElevToClear) still runs on
// the stepped value every frame, exactly as v1.9.6 — inertia changes
// HOW the turret arrives, never WHERE it may point (gun rule).
export const HB_SLEW_YAW_ACCEL = 0.55;  // rad/s^2 traverse spool-up (max rate still TURRET_SLEW_YAW)
export const HB_SLEW_ELEV_ACCEL = 0.45; // rad/s^2 elevation spool-up (max rate still TURRET_SLEW_ELEV)
export const HB_CHARGE_T = 6.0;         // v1.9.14: 3.5 -> 6.0 s longer, phased charge build (ventral keeps 2 s); no firing delay/reload change — charge is a tell over the reload tail
export const HB_RECOIL_SLIDE = 2.4;     // m of barrel slide at full recoil (ventral keeps 1.2)

// Zone anchors (local deck coords) for the rocket blast falloff — the same
// footprint zoneAt() resolves hits to (carrier.js): magazine bow,
// engines stern, bridge starboard island, reactor centre, pods by pod.local.
const ZONE_ANCHORS = [
  { zone: 'magazine', lx: 0, lz: -120 },
  { zone: 'engines', lx: 0, lz: 130 },
  { zone: 'bridge', lx: 20, lz: 72 },
  { zone: 'reactor', lx: 0, lz: 0 },
];

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();

// ---- v1.7.1: railgun tracer beams ----
// A beam is a pair of additive cylinders (bright core + wide glow) plus
// a glowing head sprite at the slug, drawn muzzle -> slug while the
// slug flies and frozen muzzle -> hit point for a 0.4 s fade after it
// dies. Colour by side: player green, enemy red. One shared unit
// cylinder geometry; per-beam materials (opacity fades independently).
// THREE.Line is 1 px in WebGL and unreadable at play distances, so the
// beam is real geometry: core r=1.6 m, glow r=5 m.
const BEAM_COLOR = { player: 0x00ff44, enemy: 0xff2a1a };
const BEAM_CORE_R = 1.6, BEAM_GLOW_R = 6;
const BEAM_FADE = 0.4; // s after the slug dies
const BEAM_MAX_PER_SYS = 24; // v1.9.14: soft cap — a live slug's beam is never stolen (see _spawnBeam)
const _UP = new THREE.Vector3(0, 1, 0);
const _beamV = new THREE.Vector3();
const _beamDir = new THREE.Vector3();
const _beamMid = new THREE.Vector3();
const _chargeWhite = new THREE.Color(0xffffff); // v1.7.7: rail charge-up lerp target
let _beamGeo = null;
function beamGeometry() {
  if (!_beamGeo) _beamGeo = new THREE.CylinderGeometry(1, 1, 1, 6, 1, true);
  return _beamGeo;
}
// v1.9.13: battleship slug trail geometry — TAPERED (wide at the slug,
// narrow at the muzzle) so the beam reads as a hypersonic slug's
// ionised wake dissipating behind it, not a uniform laser rod. The
// cylinder's +y (top, r=1) is oriented toward the slug in
// _updateBeams; the muzzle end is r=0.32. Ventral beams keep the
// uniform geometry above, unchanged.
let _beamGeoTaper = null;
function beamGeometryTaper() {
  if (!_beamGeoTaper) _beamGeoTaper = new THREE.CylinderGeometry(1, 0.32, 1, 8, 1, true);
  return _beamGeoTaper;
}

function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
function angDiff(a, b) {
  let d = a - b;
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d < -Math.PI) d += 2 * Math.PI;
  return d;
}

// ---- RailgunSlug: fast straight-line projectile, no mesh (tracer only) ----
// v1.7.2: friendly fire + line-of-fire. A straight segment (a slug's
// substep, or the muzzle -> target line) is blocked by the FIRST carrier
// whose hull box it enters — friend or foe. The box is the one the slug
// hit test always used (|lx| <= 34+15, |lz| <= 166+15, |dy| <= 20+15,
// local coords via localFromWorld, so heading and list are honoured).
// Samples every <= 15 m so the test cannot tunnel through the 68 m
// beam; a cheap 2D pre-filter (ship centre within 200 m of the sample —
// the half-diagonal is ~169 m + fuse) keeps the cost trivial, since
// localFromWorld allocates and only runs when the line actually passes
// near a hull. Only live ships (state 'alive') block — the same
// predicate the old target-only hit test used; a sinking/falling wreck
// is already out of the fight and falling away, and her damage path is
// closed. Returns { ship, lx, lz, x, y, z } of the first blocking
// sample, or null.
function _shipHitAt(ship, x, y, z) {
  const l = ship.localFromWorld(x, z);
  const dy = y - ship.y;
  if (Math.abs(l.lx) > 34 + RAILGUN_PROX_FUSE) return null;
  if (Math.abs(l.lz) > 166 + RAILGUN_PROX_FUSE) return null;
  if (Math.abs(dy) > 20 + RAILGUN_PROX_FUSE) return null;
  return { ship, lx: clamp(l.lx, -34, 34), lz: clamp(l.lz, -166, 166) };
}
function _firstShipOnSegment(ax, ay, az, bx, by, bz, ships, exclude) {
  if (!ships || !ships.length) return null;
  const len = Math.hypot(bx - ax, by - ay, bz - az);
  const n = Math.max(1, Math.ceil(len / 15));
  for (let i = 1; i <= n; i++) {
    const f = i / n;
    const x = ax + (bx - ax) * f, y = ay + (by - ay) * f, z = az + (bz - az) * f;
    for (const s of ships) {
      if (s === exclude || !s.alive) continue;
      const dx = s.x - x, dz = s.z - z;
      if (dx * dx + dz * dz > 200 * 200) continue;
      const hit = _shipHitAt(s, x, y, z);
      if (hit) return { ship: hit.ship, lx: hit.lx, lz: hit.lz, x, y, z };
    }
  }
  return null;
}

export class RailgunSlug {
  constructor(from, dir, carrierVel, target, ctx, ships, shooter, dmg = RAILGUN_DMG) { // v1.9.0: dmg per slug (40 both types — HB barrel = ventral)
    this.x = from.x; this.y = from.y; this.z = from.z;
    this.px = from.x; this.py = from.y; this.pz = from.z;
    this.vx = dir.x * RAILGUN_MUZZLE_V + (carrierVel.x || 0);
    this.vy = dir.y * RAILGUN_MUZZLE_V + (carrierVel.y || 0);
    this.vz = dir.z * RAILGUN_MUZZLE_V + (carrierVel.z || 0);
    this.target = target;
    this.ctx = ctx;
    // v1.7.2: the slug hits the FIRST ship on its path, friend or foe,
    // so it needs the live carrier list and the firing ship (excluded —
    // the muzzle sits on her own bow, inside her own box). Falls back
    // to the target alone if no list was supplied (target-only).
    this.ships = (ships && ships.length) ? ships : [target];
    this.shooter = shooter || null;
    this.dmg = dmg; // v1.9.0
    this.hitShip = null; // v1.7.2: the carrier actually struck
    this.alive = true;
    this.t = 0;
    this.hitPoint = null; // v1.7.1: resolved impact point (set on hit)
    this.minDist = Infinity; // closest approach to the target (miss distance)
  }
  update(dt) {
    if (!this.alive) return;
    this.t += dt;
    if (!this.target || !this.target.alive) { this.alive = false; return; }
    this.px = this.x; this.py = this.y; this.pz = this.z;
    this.x += this.vx * dt; this.y += this.vy * dt; this.z += this.vz * dt;
    // Closest approach to the target (miss distance for a slug that
    // never hits — the spec §1.7 hit-rate gate's second number).
    const _d = Math.hypot(this.x - this.target.x, this.y - this.target.y, this.z - this.target.z);
    if (_d < this.minDist) this.minDist = _d;
    // v1.7.2: the slug hits the FIRST ship on its path — the target, a
    // teammate who crossed the line after the shot was away, or an enemy
    // ship in the way — and that ship takes the 40 damage. The shooter
    // is excluded (the muzzle sits on her own bow). The damage zone
    // resolves from the AIM point for the intended target (the entry
    // point is the bow face for a dead-ahead shot — see _fireGun), but
    // for any other ship the slug was never aimed at her, so the zone
    // resolves from where the slug actually entered her hull.
    const hit = _firstShipOnSegment(this.px, this.py, this.pz, this.x, this.y, this.z, this.ships, this.shooter);
    if (hit) {
      const struck = hit.ship;
      const hx = hit.x, hy = hit.y, hz = hit.z;
      // Same damage call bombs use (jets.js): resolves to a zone by
      // deck position. fromAbove=false: a railgun slug is flat-
      // trajectory direct fire, not plunging fire. (fromAbove=true
      // forced 35% of hits onto the deck regardless of aim point and
      // wrecked the flight deck in ~7 shots, silencing the guns AND
      // the air wing — verified by v17-gundiag: deck 1.0→0.12 in
      // 25 game-s.)
      this._hit = true;
      this.hitShip = struck;
      this.hitPoint = { x: hx, y: hy, z: hz };
      const lx = struck === this.target ? (this.aimLx ?? hit.lx) : hit.lx;
      const lz = struck === this.target ? (this.aimLz ?? hit.lz) : hit.lz;
      struck.damage(this.dmg, lx, lz, false, this.ctx); // v1.9.0: per-slug damage (40 HB barrel / 40 ventral)
      // v1.7.1: impact FX at the slug's RESOLVED hit point (the entry
      // point on the hull), not the step-end position. damage() already
      // fires hitFX at the deck point of the aim zone; this is the
      // flash + fireball + debris + smoke AT the impact, scaled to
      // the hit's damage — a burst, not a detonation. Pool-guarded like
      // the other v1.5 emitters. v1.7.2: the point is the ship actually
      // struck, so the beam (which freezes at hitPoint) ends there too.
      if (this.ctx.vfx && this.ctx.vfx.liveParticles() < 1200 && this.ctx.vfx.liveSprites() < 300) {
        const vfx = this.ctx.vfx;
        if (this.hb) {
          // v1.9.13: battleship slug impact — a hypersonic hull strike
          // reads at play distance: white-hot flash core, orange
          // fireball, a fast spark/debris cone, a shock ring racing
          // off the hull, and a dark smoke puff that lingers on the
          // wound. 'fire' sprites glow (additive fireTex) instead of
          // tinting. +~20 particles vs the ventral burst, pool-guarded
          // by the same check; a 3-slug salvo stays noise vs P_MAX.
          vfx.spawnSprite(hx, hy, hz, 0.4, 20, 20, 1.0, 0xffffff, 1, false, 'fire');
          vfx.spawnSprite(hx, hy, hz, 0.8, 30, 30, 0.9, 0xff8c2e, 0.95, false, 'fire');
          vfx.burst(hx, hy, hz, 34, [1, 0.65, 0.25], 15, 8, false, { x: struck.vx || 0, y: struck.vy || 0, z: struck.vz || 0 });
          vfx.burst(hx, hy, hz, 14, [0.25, 0.25, 0.28], 8, 5, false, { x: struck.vx || 0, y: struck.vy || 0, z: struck.vz || 0 });
          if (vfx.shockRing) vfx.shockRing(hx, hy, hz, 24);
          const sm = vfx.spawnSprite(hx, hy + 3, hz, 2.6, 14, 14, 0.35, 0x1a1a1a, 0.5, false, 'smoke');
          sm.vy = 3;
        } else {
          vfx.spawnSprite(hx, hy, hz, 0.5, 18, 18, 3, 0xffffff, 1);
          vfx.spawnSprite(hx, hy, hz, 1.0, 24, 24, 2, 0xff8c2e, 0.95);
          vfx.burst(hx, hy, hz, 26, [1, 0.6, 0.2], 10, 6, false, { x: struck.vx || 0, y: struck.vy || 0, z: struck.vz || 0 });
          vfx.burst(hx, hy, hz, 10, [0.2, 0.2, 0.2], 5, 3, false, { x: struck.vx || 0, y: struck.vy || 0, z: struck.vz || 0 });
          vfx.spawnSprite(hx, hy, hz, 2.2, 12, 12, 1.2, 0x1a1a1a, 0.5);
        }
      }
      this.alive = false;
      return;
    }
    if (this.t > RAILGUN_RANGE / RAILGUN_MUZZLE_V + 0.5) this.alive = false;
  }
}

// v1.9.13 (Workstream B): the battleship's VLS missile gets a real
// body. Until then HeavyRocket had NO mesh at all — a dotted
// particle trail was the whole missile. v1.9.15 (Nicholas approved
// the look 17 Dec 2026): the code-built body is replaced by the
// procedural Kh-29-style GLB (assets/missile.b64.js — original
// geometry/textures, reference-driven proportions; the ripped pack
// model was rejected). 10.00 m, nose +z, origin centre, nozzle exit
// z = -5.00, fin span 3.60 m (inside the 4.0 m VLS pod cap). The
// template loads once at module init and is merged by material
// (38 meshes -> ~9 draw calls, volleys put 4+ in flight); each
// rocket clones the merged meshes and tints its SideBand per side
// (player green / enemy red, the railgun language). If a rocket
// somehow launches before the template lands (first volley is 20 s
// in, parse is sub-second), the v1.9.13 code-built body is the
// fallback so a launch never shows nothing.
// The plume is a physical rocket exhaust: a bright core cone inside
// a translucent orange cone, flickering, apex anchored at the
// nozzle exit (z = -5.0) — rocket motor styling, NOT jet
// afterburner (jets are future work). The smoke trail is vfx.js's
// continuous TrailRibbon (no dotted sprites, no pool particles),
// anchored at the nozzle. SHARED-CODE NOTE: HeavyRocket also serves
// the helicarrier's single stern rocket; body/plume/ribbon stay
// gated to battleship-launched rockets (this.hb) so the
// helicarrier's rocket keeps its exact v1.9.12 read until its turn.
let _missileTemplate = null; // [{geo, mat, sideBand}] merged by material
let _missileLoadTried = false;
function _loadMissileTemplate() {
  if (_missileLoadTried) return;
  _missileLoadTried = true;
  try {
    const bin = atob(MISSILE_B64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const loader = new GLTFLoader();
    loader.setMeshoptDecoder(MeshoptDecoder);
    loader.parseAsync(bytes.buffer, '').then(gltf => {
      const scene = gltf.scene;
      scene.updateMatrixWorld(true);
      const byMat = new Map();
      scene.traverse(o => {
        if (!o.isMesh) return;
        // Normalise attributes so mergeGeometries accepts every part:
        // position/normal/uv only (uv zero-filled where absent).
        let geo = o.geometry.clone();
        for (const name of Object.keys(geo.attributes)) {
          if (name !== 'position' && name !== 'normal' && name !== 'uv') { geo.deleteAttribute(name); continue; }
          // Meshopt decode yields InterleavedBufferAttributes, which
          // mergeGeometries refuses — de-interleave into plain arrays.
          const attr = geo.attributes[name];
          if (attr.isInterleavedBufferAttribute || !(attr.array instanceof Float32Array)) {
            const arr = new Float32Array(attr.count * attr.itemSize);
            for (let i = 0; i < attr.count; i++) {
              for (let k = 0; k < attr.itemSize; k++) arr[i * attr.itemSize + k] = attr[['getX', 'getY', 'getZ', 'getW'][k]](i);
            }
            geo.setAttribute(name, new THREE.BufferAttribute(arr, attr.itemSize));
          }
        }
        if (!geo.attributes.uv) {
          geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(geo.attributes.position.count * 2), 2));
        }
        if (!geo.index) geo = geo.toNonIndexed();
        geo.applyMatrix4(o.matrixWorld);
        const key = o.material.uuid;
        if (!byMat.has(key)) byMat.set(key, { mat: o.material, geos: [], sideBand: false });
        const slot = byMat.get(key);
        slot.geos.push(geo);
        if (o.name === 'SideBand' || o.material.name === 'SideBand') slot.sideBand = true;
      });
      _missileTemplate = [];
      for (const slot of byMat.values()) {
        const merged = slot.geos.length === 1 ? slot.geos[0] : mergeGeometries(slot.geos, false);
        if (!merged) {
          // Merge refused (attribute mismatch): keep the parts as
          // individual meshes — correctness over draw calls, and a
          // launch must never lose body parts silently.
          for (const geo of slot.geos) _missileTemplate.push({ geo, mat: slot.mat, sideBand: slot.sideBand });
          continue;
        }
        _missileTemplate.push({ geo: merged, mat: slot.mat, sideBand: slot.sideBand });
      }
      if (!_missileTemplate.length) _missileTemplate = null;
    }).catch(e => { console.warn('missile template load failed', e); _missileTemplate = null; });
  } catch (e) { console.warn('missile template load failed', e); _missileTemplate = null; }
}
_loadMissileTemplate();
let _rocketAssets = null;
function rocketAssets() {
  if (_rocketAssets) return _rocketAssets;
  const body = new THREE.CylinderGeometry(0.85, 0.85, 6.4, 14);
  const nose = new THREE.ConeGeometry(0.85, 2.6, 14);
  const nozzle = new THREE.CylinderGeometry(0.55, 1.0, 1.1, 12, 1, true);
  const fin = new THREE.BoxGeometry(0.12, 1.9, 2.0);
  const strake = new THREE.BoxGeometry(0.1, 1.1, 3.2);
  const band = new THREE.CylinderGeometry(0.88, 0.88, 0.9, 14);
  const plumeOuter = new THREE.ConeGeometry(1.9, 12, 12, 1, true);
  const plumeInner = new THREE.ConeGeometry(1.05, 7, 10, 1, true);
  const hullMat = new THREE.MeshStandardMaterial({ color: 0xe2e6ea, metalness: 0.45, roughness: 0.38, emissive: 0x1c2024, emissiveIntensity: 0.7 });
  const darkMat = new THREE.MeshStandardMaterial({ color: 0x2c3138, metalness: 0.6, roughness: 0.5 });
  const finMat = new THREE.MeshStandardMaterial({ color: 0x4a5158, metalness: 0.6, roughness: 0.45 });
  _rocketAssets = { body, nose, nozzle, fin, strake, band, plumeOuter, plumeInner, hullMat, darkMat, finMat };
  return _rocketAssets;
}
function buildRocketVisual(side) {
  const A = rocketAssets();
  const g = new THREE.Group();
  g.name = 'hbMissile';
  const mats = [];
  if (_missileTemplate) {
    // v1.9.15: procedural Kh-29-style GLB, merged by material. Shared
    // geometries/materials across rockets; only the SideBand material
    // is cloned + tinted per rocket (disposed with the visual).
    for (const part of _missileTemplate) {
      let mat = part.mat;
      if (part.sideBand) {
        mat = part.mat.clone();
        mat.color.setHex(side === 'enemy' ? 0xc22418 : 0x1d7a3a);
        if (mat.emissive) { mat.emissive.setHex(side === 'enemy' ? 0x550f08 : 0x0a3818); mat.emissiveIntensity = 0.6; }
        mats.push(mat);
      }
      const mesh = new THREE.Mesh(part.geo, mat);
      mesh.name = part.sideBand ? 'hbMissileSideBand' : 'hbMissileBody';
      g.add(mesh);
    }
  } else {
    // Fallback (template still parsing / load failed): the v1.9.13
    // code-built body, unchanged geometry.
    const body = new THREE.Mesh(A.body, A.hullMat);
    body.rotation.x = Math.PI / 2; body.name = 'hbMissileBody';
    g.add(body);
    const nose = new THREE.Mesh(A.nose, A.darkMat);
    nose.rotation.x = Math.PI / 2; nose.position.z = 3.2 + 1.3; nose.name = 'hbMissileNose';
    g.add(nose);
    const bandMat = new THREE.MeshStandardMaterial({
      color: side === 'enemy' ? 0xc22418 : 0x1d7a3a, metalness: 0.4, roughness: 0.5,
      emissive: side === 'enemy' ? 0x550f08 : 0x0a3818, emissiveIntensity: 0.6,
    });
    mats.push(bandMat);
    const band = new THREE.Mesh(A.band, bandMat);
    band.rotation.x = Math.PI / 2; band.position.z = 2.2; band.name = 'hbMissileSideBand';
    g.add(band);
    const band2 = new THREE.Mesh(A.band, A.darkMat);
    band2.rotation.x = Math.PI / 2; band2.position.z = -2.4; band2.scale.set(1, 0.55, 1);
    g.add(band2);
    const nozzle = new THREE.Mesh(A.nozzle, A.darkMat);
    nozzle.rotation.x = Math.PI / 2; nozzle.position.z = -3.2 - 0.5; nozzle.name = 'hbMissileNozzle';
    g.add(nozzle);
    for (let i = 0; i < 4; i++) {
      const a = i * Math.PI / 2 + Math.PI / 4;
      const fin = new THREE.Mesh(A.fin, A.finMat);
      fin.position.set(Math.cos(a) * 1.35, Math.sin(a) * 1.35, -2.6);
      fin.rotation.z = a - Math.PI / 2;
      fin.name = 'hbMissileFin';
      g.add(fin);
      const st = new THREE.Mesh(A.strake, A.finMat);
      st.position.set(Math.cos(a) * 1.05, Math.sin(a) * 1.05, 0.4);
      st.rotation.z = a - Math.PI / 2;
      g.add(st);
    }
  }
  // Exhaust plume: outer translucent cone + bright core, apex at the
  // nozzle exit (z = -5.0, the GLB nozzle plane), widening astern. Additive so it glows
  // against sky and sea; depthWrite off so it never occludes the body.
  const plumeMat = new THREE.MeshBasicMaterial({
    color: 0xff7a26, transparent: true, opacity: 0.42,
    blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, fog: true,
  });
  const plume = new THREE.Mesh(A.plumeOuter, plumeMat);
  plume.rotation.x = Math.PI / 2; plume.position.z = -5.0 - 6; plume.name = 'hbMissilePlume';
  g.add(plume);
  const coreMat = new THREE.MeshBasicMaterial({
    color: 0xffe9b0, transparent: true, opacity: 0.75,
    blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, fog: true,
  });
  const core = new THREE.Mesh(A.plumeInner, coreMat);
  core.rotation.x = Math.PI / 2; core.position.z = -5.0 - 3.5; core.name = 'hbMissilePlumeCore';
  g.add(core);
  // Nozzle glow point — the motor mouth itself, white-hot.
  const glowMat = new THREE.MeshBasicMaterial({
    color: 0xffffff, transparent: true, opacity: 0.9,
    blending: THREE.AdditiveBlending, depthWrite: false, fog: true,
  });
  const glow = new THREE.Mesh(new THREE.SphereGeometry(0.8, 10, 8), glowMat);
  glow.position.z = -5.05;
  g.add(glow);
  return { group: g, plume, core, glow, mats: [...mats, plumeMat, coreMat, glowMat] };
}

// ---- HeavyRocket: lofted area-effect strike, modelled on AntiShipMissile
// (jets.js). Lives in G.missiles, so AD threatsFor/nearestThreat,
// CIWS (4% vs ordnance), SAM (ordnance fallback) and the minimap streak
// all treat it as interceptable ordnance with no extra wiring. ----
export class HeavyRocket {
  constructor(from, target, ctx, sys) {
    this.x = from.x; this.y = from.y; this.z = from.z;
    this.vx = 0; this.vy = 60; this.vz = 0; // vertical launch, like a SAM
    this.target = target;
    this.ctx = ctx;
    this.sys = sys || null; // owning RailgunSystem (blast/intercept accounting)
    // v1.7.0 own-AD fix: the rocket carries its launch side so AD
    // threatsFor() can skip it for its own carrier — a rocket launches
    // from its own deck, inside its own CIWS/SAM envelope, and without
    // this every rocket was shot down at launch by its own defences
    // (18/18 intercepted, 0 blasts, pre-fix). ASMs carry no side and
    // keep the old behaviour.
    this.side = (sys && sys.carrier) ? sys.carrier.side : undefined;
    this.alive = true;
    this.t = 0; this.trailT = 0;
    this.id = HeavyRocket._seq = (HeavyRocket._seq || 0) + 1;
    // v1.9.13: battleship-launched rockets get the body/plume/ribbon
    // visual; the helicarrier's rocket is untouched (see above).
    this.hb = !!(sys && sys.carrier && sys.carrier.shipType === 'helibattleship');
    this.group = null; this._vis = null; this.trail = null;
    if (this.hb && ctx && ctx.scene) {
      this._vis = buildRocketVisual(this.side);
      this.group = this._vis.group;
      this.group.position.set(this.x, this.y, this.z);
      ctx.scene.add(this.group);
      if (ctx.vfx && ctx.vfx.makeTrail) {
        this.trail = ctx.vfx.makeTrail({ color: 0xd8dde2, width: 3.0, life: 4.5, opacity: 0.44 });
      }
    }
    // Fixed ±40 m aim error at launch (area weapon, doesn't need precision).
    this.aimErrX = (Math.random() - 0.5) * 80;
    this.aimErrZ = (Math.random() - 0.5) * 80;
  }
  // Intercepted by CIWS/SAM — air burst, no deck damage (AntiShipMissile
  // splash() is a sea geyser; a rocket dies in the air, so burst instead).
  // v1.9.13: tear down the visual exactly once, whichever death path
  // the rocket takes (intercept, detonation, fizzle, target gone).
  // The trail ribbon is finished, not removed: its smoke column
  // dissipates on the VFX clock where the missile actually flew.
  _removeVisual() {
    if (this.group && this.ctx && this.ctx.scene) this.ctx.scene.remove(this.group);
    if (this._vis) for (const m of this._vis.mats) m.dispose();
    this.group = null; this._vis = null;
    if (this.trail) { this.trail.finish(); this.trail = null; }
  }
  splash() {
    if (!this.alive) return;
    this.alive = false;
    this._removeVisual();
    if (this.sys) this.sys.intercepted = (this.sys.intercepted || 0) + 1;
    if (this.ctx.vfx) {
      this.ctx.vfx.burst(this.x, this.y, this.z, 20, [1, 0.85, 0.6], 7, 4);
      this.ctx.vfx.spawnSprite(this.x, this.y, this.z, 0.6, 14, 14, 1, 0xffffff, 0.7);
    }
  }
  // Area blast: every zone whose anchor is inside the blast radius takes
  // damage with linear falloff (Pandora proximity rule). One shared
  // blastKey so damage()'s impulse dedup applies a single shove per
  // blast, not one per zone hit. quiet=true (the detonation FX below is
  // the flash — per-zone hitFX would flash six times).
  _detonate() {
    const tgt = this.target;
    const ctx = this.ctx;
    // v1.7.5 tier 2: the heavy rocket lands as a HEAVY explosion
    // (heavyBlast — bigger than a railgun slug's tier-1 hit, smaller
    // than a magazine detonation), not the old burst + sprite.
    // szF 3 puts the fireball at ~40 m across the 70 m blast.
    this._removeVisual(); // v1.9.13: body/plume die with the missile; trail smoke lingers
    if (ctx.vfx) ctx.vfx.heavyBlast(this.x, this.y, this.z, 3);
    if (this.hb && ctx.vfx) {
      // v1.9.13: terminal-dive impact dressing on top of the tier-2
      // blast — a wider deck shock ring and a debris cone, so the
      // 4-rocket volley's arrivals read as separate heavy strikes.
      if (ctx.vfx.shockRing) ctx.vfx.shockRing(this.x, this.y + 2, this.z, 55);
      ctx.vfx.burst(this.x, this.y + 2, this.z, 26, [1, 0.7, 0.35], 16, 14);
    }
    if (ctx.audio) ctx.audio.boom(true);
    if (ctx.noteDetonation) ctx.noteDetonation(this.x, this.y, this.z, 'rocket');
    if (!tgt || !tgt.alive) { this.alive = false; return; }
    const l = tgt.localFromWorld(this.x, this.z);
    const bx = clamp(l.lx, -34, 34), bz = clamp(l.lz, -166, 166);
    const blastKey = `rocket:${this.id}`;
    const hits = [];
    // v1.9.0: the blast falloff anchors are the TARGET's own
    // (carrier.zoneAnchors) — the battleship's tower is centreline
    // (bridge 0, 24), not the helicarrier's starboard island (20,
    // 72). The old module-level ZONE_ANCHORS made a rocket landing
    // on the battleship's tower miss her bridge entirely (74.7 m
    // from the heli anchor, outside the 70 m blast).
    const anchors = (tgt.zoneAnchors && tgt.zoneAnchors.length) ? tgt.zoneAnchors : ZONE_ANCHORS;
    for (const a of anchors) {
      const d = Math.hypot(a.lx - bx, a.lz - bz);
      if (d <= ROCKET_BLAST_R) {
        const dmg = ROCKET_DMG_CENTRE - (ROCKET_DMG_CENTRE - ROCKET_DMG_RIM) * (d / ROCKET_BLAST_R);
        hits.push({ zone: a.zone, d: +d.toFixed(1), dmg: +dmg.toFixed(1) });
        tgt.damage(dmg, a.lx, a.lz, true, ctx, { zone: a.zone, quiet: true, blastKey });
      }
    }
    tgt.pods.forEach((p, i) => {
      if (!p.alive) return;
      const d = Math.hypot(p.local.x - bx, p.local.z - bz);
      if (d <= ROCKET_BLAST_R) {
        const dmg = ROCKET_DMG_CENTRE - (ROCKET_DMG_CENTRE - ROCKET_DMG_RIM) * (d / ROCKET_BLAST_R);
        hits.push({ zone: 'pod:' + i, d: +d.toFixed(1), dmg: +dmg.toFixed(1) });
        tgt.damage(dmg, p.local.x, p.local.z, true, ctx, { zone: 'pod:' + i, quiet: true, blastKey });
      }
    });
    // Deck: distance to the footprint is 0 inside it (full centre damage
    // when the blast lands on deck), else the distance to the nearest edge.
    const deckD = (Math.abs(bx) <= 34 && Math.abs(bz) <= 166) ? 0
      : Math.hypot(Math.max(0, Math.abs(bx) - 34), Math.max(0, Math.abs(bz) - 166));
    if (deckD <= ROCKET_BLAST_R) {
      const dmg = ROCKET_DMG_CENTRE - (ROCKET_DMG_CENTRE - ROCKET_DMG_RIM) * (deckD / ROCKET_BLAST_R);
      hits.push({ zone: 'deck', d: +deckD.toFixed(1), dmg: +dmg.toFixed(1) });
      tgt.damage(dmg, bx, bz, true, ctx, { zone: 'deck', quiet: true, blastKey });
    }
    this.lastBlast = { target: tgt.name, bx: +bx.toFixed(1), bz: +bz.toFixed(1), hits };
    // v1.7.5 tier-2 consequence: the blast is AREA damage (every zone
    // in the 70 m radius takes falloff damage — the hits above) with
    // ONE shared neighbour shove (blastKey), vs a railgun slug's
    // tier-1 single-zone hit. The fires come from damage() itself
    // (any zone hit >= 8 ignites), so no extra ignite is needed here.
    // Report the blast back to the owning system (probe accounting:
    // interception rate = intercepted / rocketsFired, blast rate =
    // blasts / rocketsFired). The rocket is filtered out of G.missiles
    // when it dies, so the system is the durable record.
    if (this.sys) { this.sys.lastBlast = this.lastBlast; this.sys.blasts = (this.sys.blasts || 0) + 1; }
    this.alive = false;
  }
  update(dt) {
    if (!this.alive) return;
    this.t += dt;
    const tgt = this.target;
    if (!tgt || tgt.state === 'gone' || tgt.state === 'rested') { this.alive = false; this._removeVisual(); return; }
    // Aim: loft +500 m while far out, then the deck for a terminal dive.
    // Recomputed every frame on the target's CURRENT position (ASM pattern).
    const dx0 = tgt.x - this.x, dz0 = tgt.z - this.z;
    const dist = Math.hypot(dx0, tgt.y - this.y, dz0);
    const px = tgt.x + (tgt.vx || 0) * 0.5 + this.aimErrX;
    const pz = tgt.z + (tgt.vz || 0) * 0.5 + this.aimErrZ;
    const py = dist > 1500 ? tgt.y + 500 : tgt.y;
    const dx = px - this.x, dy = py - this.y, dz = pz - this.z;
    const d = Math.hypot(dx, dy, dz) || 0.001;
    // Turn authority 1.2 rad/s toward the aim point (ASM: 2.5).
    const sp = ROCKET_SPEED;
    const ux = dx / d, uy = dy / d, uz = dz / d;
    const cl = Math.hypot(this.vx, this.vy, this.vz) || 1;
    const cvx = this.vx / cl, cvy = this.vy / cl, cvz = this.vz / cl;
    const ang = Math.acos(clamp(cvx * ux + cvy * uy + cvz * uz, -1, 1));
    const k = ang > 1e-6 ? Math.min(1, (1.2 * dt) / ang) : 1;
    const nx = cvx + (ux - cvx) * k, ny = cvy + (uy - cvy) * k, nz = cvz + (uz - cvz) * k;
    const nl = Math.hypot(nx, ny, nz) || 1;
    this.vx = nx / nl * sp; this.vy = ny / nl * sp; this.vz = nz / nl * sp;
    this.x += this.vx * dt; this.y += this.vy * dt; this.z += this.vz * dt;
    if (this.hb) {
      // v1.9.13: body rides the simulated position/velocity exactly
      // (no visual homing, no speed change — the mesh IS where the
      // physics is, nose along the velocity vector). Plume flickers
      // like a real motor and stretches in the terminal dive, when
      // the missile is falling onto the deck at full burn.
      if (this.group) {
        this.group.position.set(this.x, this.y, this.z);
        this.group.lookAt(this.x + this.vx, this.y + this.vy, this.z + this.vz);
        // v1.9.15: slow stabilising roll about the flight axis (real
        // cruciform missiles roll slowly under fin cant); visual only,
        // the simulated path is untouched.
        this.group.rotateZ(this.t * 0.7);
        const dive = this.vy < -40 ? 1.35 : 1;
        // v1.9.15: motor ignition growth — the plume builds over the
        // first ~0.4 s as the missile clears the cell instead of
        // appearing full-length in one frame, then flickers at full
        // burn (and stretches in the terminal dive, as before).
        const ignite = Math.min(1, 0.25 + this.t / 0.4 * 0.75);
        const flick = (0.9 + Math.random() * 0.22) * dive * ignite;
        this._vis.plume.scale.set(1, flick, 1);
        this._vis.core.scale.set(1, flick * (0.92 + Math.random() * 0.16), 1);
        const gs = 0.85 + Math.random() * 0.4;
        this._vis.glow.scale.set(gs, gs, gs);
      }
      if (this.trail) {
        // Anchor the ribbon at the nozzle exit, not the centre:
        // tail point = position - velocity dir * 5.0 m (GLB nozzle
        // plane), so smoke starts exactly where the plume does.
        const vl = Math.hypot(this.vx, this.vy, this.vz) || 1;
        this.trail.push(this.x - this.vx / vl * 5.0, this.y - this.vy / vl * 5.0, this.z - this.vz / vl * 5.0);
      }
    } else {
      this.trailT -= dt;
      if (this.trailT <= 0) {
        this.trailT = 0.15; // ~10 live trail particles (1.5 s life) — helicarrier rocket, unchanged
        if (this.ctx.vfx && this.ctx.vfx.liveParticles() < 1200) {
          this.ctx.vfx.spawnParticle(this.x, this.y, this.z, 0, 0, 0, 1.5, 1, 0.85, 0.6, 0);
        }
      }
    }
    // Detonate on deck proximity (below the target deck inside the
    // footprint) or within 30 m of the target centre.
    const l = tgt.localFromWorld(this.x, this.z);
    const insideFoot = Math.abs(l.lx) <= 34 && Math.abs(l.lz) <= 166;
    if (d < 30 || (insideFoot && this.y <= tgt.y + 8)) { this._detonate(); return; }
    if (this.t > ROCKET_MAX_T || d > 9000) {
      const seaH = this.ctx.sea ? this.ctx.sea.waveHeight(this.x, this.z, this.ctx.time) : 0;
      if (this.ctx.vfx) this.ctx.vfx.splash(this.x, Math.max(seaH, this.y), this.z, 8);
      this.alive = false;
      this._removeVisual();
    }
  }
}

// ---- RailgunSystem: fire control + turret + projectiles, per carrier ----
export class RailgunSystem {
  constructor(carrier) {
    this.carrier = carrier;
    // v1.9.0: turrets are the carrier's defs — one ventral mount for a
    // helicarrier, four triple turrets for a battleship. Reload, train,
    // elevation, recoil and charge state live on each HB def, so the
    // turrets train, charge and fire independently. The VENTRAL mount
    // keeps its state on THIS system (reloadT/trainYaw/elev/recoil/
    // charge, alternating two-gun reloads exactly as before) — the
    // v1.7.7 arc probes read and write guns.reloadT / guns.trainYaw /
    // guns.elev directly, so those fields must stay the ventral
    // turret's live state, not a copy.
    this.turrets = carrier.turretDefs || [];
    this.rocketQueue = []; // v1.9.0: battleship 4-rocket volley, staggered 0.6 s — [{at, podIdx, target}]
    this._hatchFx = [];    // v1.9.13: open-cell overlay discs after VLS launches (runtime visual)
    // Alternating reloads: gun 0 ready at once, gun 1 four seconds later.
    this.reloadT = [0, RAILGUN_RELOAD / 2];
    this.rocketT = 20; // first rocket 20 s in (not at t=0)
    this.fcT = 0;
    this.target = null;        // railgun target (live enemy carrier)
    this.rocketTarget = null;  // rocket target (live enemy carrier)
    this.slugs = [];
    this.trainYaw = 0;   // turret train, local rad (0 = bow) — ventral mount's state
    this.elev = 0;       // barrel elevation, local rad — ventral mount's state
    this.recoil = 0;     // 0..1 slide-back amount, eases to 0 — ventral mount's state
    this.charge = 0;     // v1.7.7: 0..1 charge-up glow, driven in update() — ventral mount's state
    this.shotsFired = 0;
    this.rocketsFired = 0;
    this.blasts = 0;     // rockets that detonated (probe accounting)
    this.intercepted = 0; // rockets killed by CIWS/SAM before detonating
    this.lastBlast = null; // {target, bx, bz, hits:[{zone, d, dmg}]}
    this.hits = 0;       // slugs that hit (probe accounting)
    this.missDistances = []; // closest approach (m) of each slug that missed
    this.beams = [];     // v1.7.1: live tracer beams (see _spawnBeam)
    this.lastHit = null; // v1.7.1: {t, point, target, side} of latest slug hit (probe accounting)
    this.friendlyHits = 0; // v1.7.2: slugs that struck a same-side ship (probe accounting)
    this.holds = 0;        // v1.7.2: fire-control ticks where the best target was blocked by a teammate
    this.fullHolds = 0;    // v1.7.2: ticks where every in-range foe was blocked, so no shot at all
    this.lastHold = null;  // v1.7.2: {t, target, blocker} of the latest hold (probe accounting)
    // v1.9.2 item 4: railgun shots a helicarrier held because her air
    // wing was still alive — one count per distinct ready-period
    // (rising edge, not per frame), so the number reads as shots
    // suppressed, not frames held. BBs never hold, so theirs stays 0.
    this.railgunHeldShots = 0;
    this._heldReady = false; // rising-edge latch for railgunHeldShots
    this._ships = null;    // v1.7.2: G.allCarriers, cached per update() for slugs
    this._scene = null;  // v1.7.1: set in update() from ctx.scene
  }
  get gunsLive() {
    const c = this.carrier;
    if (!c.alive || c.deckFactor < 0.3) return false;
    // v1.9.0: a battleship with all four turrets destroyed is silent
    // even with her deck intact — her guns ARE her turrets.
    if (c.shipType === 'helibattleship') return (c.turrets || []).some(t => !t.dead);
    return true;
  }
  // v1.9.2 item 4: HELICARRIERS hold their railguns until their air
  // wings are spent — until then they rely on their air wings to attack.
  // "Spent" means wing.remaining === 0: NO aircraft left at all. The
  // wing's remaining starts at 12 and decrements ONLY when a jet is
  // actually LOST (jets.js AirWing.onJetLost); launching does not
  // decrement it, so jets on deck, airborne, or returning still count
  // — a carrier whose jets are all airborne but alive has NOT run out.
  // availableToLaunch() (remaining − airborne) would be the wrong test:
  // it reads 0 while the whole wing is airborne. Rehomed jets count
  // toward the RECEIVING carrier's wing (rehomeTo adds them to her
  // remaining), so the gate reads the firing carrier's OWN wing, never
  // the fleet's. A carrier that loses her wing mid-round starts firing
  // from that point — this is a live per-frame check, not a latch.
  // HELIBATTLESHIPs have no wing (c.wing is null) and are NEVER gated:
  // their turrets fire on the normal cycle. The null-guard below is
  // load-bearing — a wingless ship must fire, not hold forever.
  // The gate covers the railgun ONLY: the heavy rocket is untouched
  // (same file, separate block below), and fire control still picks a
  // target and the turret still trains while held, so the first shot
  // after the wing is spent fires without a re-aim delay. Reloads
  // keep ticking while held, so the guns are ready when the hold lifts.
  _railgunHeld() {
    const c = this.carrier;
    if (c.shipType === 'helibattleship') return false;
    const w = c.wing;
    return !!w && w.remaining > 0;
  }
  // v1.9.0: a turret is dead when its damage zone is destroyed
  // (carrier.turrets[def.idx].dead). The ventral mount has no zone.
  _turretDead(def) {
    if (def.kind !== 'hb') return false;
    const t = this.carrier.turrets && this.carrier.turrets[def.idx];
    return !!(t && t.dead);
  }
  // HUD status line (Air Ops): 'READY' / seconds to next gun / rocket timer.
  status() {
    // v1.9.0: next gun across ALL turrets — the ventral mount's two
    // alternating guns, or the battleship's four turret reloads.
    let nextGun = Math.min(this.reloadT[0], this.reloadT[1]);
    for (const d of this.turrets) {
      if (d.kind === 'hb' && !this._turretDead(d)) nextGun = Math.min(nextGun, d.reloadT[0]);
    }
    return {
      railgun: !this.gunsLive ? 'SILENT' : (nextGun <= 0 ? 'READY' : Math.ceil(nextGun) + 's'),
      rocket: this.rocketT <= 0 ? 'READY' : Math.ceil(this.rocketT) + 's',
    };
  }
  // v1.7.2: never shoot a falling ship — only 'alive' ships are valid
  // targets (layer 1 of the rule; layer 2 is the aliveness re-check at
  // the fire gates in update(), which catches a target that started
  // falling after selection). The same list feeds the rocket picker,
  // so the rule covers heavy rockets too. A falling ship that recovers
  // becomes 'alive' again and re-enters the list — live per tick, not
  // a blacklist.
  _candidates(G) {
    const foes = G.allCarriers.filter(c => c.side !== this.carrier.side && c.state === 'alive');
    return foes;
  }
  _focusTarget(G) {
    // Each side's own focus: the enemy director's focus for enemy guns,
    // the player's manual target for player guns (same shape, same +20).
    if (this.carrier.side === 'enemy') return G.director ? G.director.focus : null;
    const t = G.targetCarrier;
    return (t && t.alive) ? t : null;
  }
  // Bearing off the bow (0 = dead ahead, ±180 = astern) and elevation
  // (deg) to a world point, in the firing carrier's local frame.
  _bearingElevTo(wx, wy, wz) {
    const c = this.carrier;
    const l = c.localFromWorld(wx, wz);
    const bearing = Math.atan2(l.lx, -l.lz);
    const horiz = Math.hypot(wx - c.x, wz - c.z);
    const elev = Math.atan2(wy - c.y, horiz);
    return { bearing, elev };
  }
  // v1.9.6: the same bearing/elevation, but in the SHIP-LOCAL frame
  // (own pitch/roll honoured) and relative to a turret pivot — the
  // frame the sweep table and _hbClear/_ventralClear live in.
  // _bearingElevTo ignores own pitch/roll (world dy), which is a few
  // degrees of error on a pitching ship — enough to clamp the barrel
  // against the wrong interval edge. worldToLocal updates the matrix
  // first, so this is safe mid-step. pivot defaults to the ship
  // centre (0, 0, 0) when a turret is not given.
  _bearingElevLocal(wx, wy, wz, pivot) {
    const c = this.carrier;
    _v.set(wx, wy, wz);
    c.group.worldToLocal(_v);
    const px = (pivot && pivot.x) || 0, py = (pivot && pivot.y) || 0, pz = (pivot && pivot.z) || 0;
    const dx = _v.x - px, dz = _v.z - pz;
    const bearing = Math.atan2(dx, -dz);
    const horiz = Math.hypot(dx, dz);
    const elev = Math.atan2(_v.y - py, horiz);
    return { bearing, elev };
  }
  // v1.9.6: sweep-clear elevation intervals (degrees) for one turret
  // at one train bearing, from the carrier's shared _barrelSweepClear
  // — the same test the fire gate's sweep half uses, so the table and
  // the gate cannot drift. Built on a 0.5° grid, cached by (turret,
  // bearing degree): the geometry is static, so a bin is computed
  // once per sweep through it. T4-forward is non-contiguous
  // ([-35,-34] ∪ [+27,+75]) — intervals are kept as a list, never
  // merged into one range.
  _clearIntervals(def, bearing) {
    if (!this._sweepTable) this._sweepTable = new Map();
    const key = def.idx + ':' + Math.round(bearing * 180 / Math.PI);
    let iv = this._sweepTable.get(key);
    if (iv) return iv;
    iv = [];
    let start = null;
    for (let eDeg = -75; eDeg <= 75; eDeg += 0.5) {
      const ok = this.carrier._barrelSweepClear(def, bearing, eDeg * Math.PI / 180);
      if (ok && start === null) start = eDeg;
      if ((!ok || eDeg >= 75) && start !== null) {
        iv.push([start, ok ? 75 : eDeg - 0.5]);
        start = null;
      }
    }
    this._sweepTable.set(key, iv);
    return iv;
  }
  // v1.9.6: clamp an elevation (degrees) into the sweep-clear
  // interval nearest it at this bearing, with a 0.5° safety margin
  // inside each interval edge (a 1° interval collapses to its
  // midpoint rather than vanishing). Non-contiguous intervals pick
  // the nearest edge — never a binary search over a merged range.
  // The caller clamps the STEPPED value each frame, not wantElev:
  // the turret parks at the edge on its approach side and the slew
  // path never crosses a blocked gap.
  _clampElevToClear(def, bearing, elevDeg) {
    const iv = this._clearIntervals(def, bearing);
    if (!iv.length) return elevDeg; // no clear pose at this bearing — hold (should not happen)
    const M = 0.5; // deg safety margin inside the interval edge
    let best = null, bestD = Infinity;
    for (const [lo, hi] of iv) {
      let a = lo + M, b = hi - M;
      if (a > b) { const mid = (lo + hi) / 2; a = b = mid; }
      if (elevDeg >= a && elevDeg <= b) return elevDeg;
      const d = elevDeg < a ? a - elevDeg : elevDeg - b;
      if (d < bestD) { bestD = d; best = elevDeg < a ? a : b; }
    }
    return best;
  }
  // v1.7.7: ventral arc — full 360° train, but the shot must clear the
  // own hull (ray-march + barrel sweep, carrier._ventralClear). A fixed
  // bearing limit would be a lie for a ventral gun: the limit is
  // elevation-by-bearing, and it is the hull that sets it.
  _inArc(bearing, elev, def) {
    if (Math.abs(bearing) > (RAILGUN_ARC * Math.PI / 180)) return false;
    if (elev < (RAILGUN_ELEV_MIN * Math.PI / 180) || elev > (RAILGUN_ELEV_MAX * Math.PI / 180)) return false;
    // v1.9.0: the clearance test is per turret — the ventral gun
    // ray-marches the hull from below, a battleship turret from its
    // deck pivot against the hull, the superstructure and its sister
    // turrets. def defaults to the first turret (the ventral mount).
    const d = def || this.turrets[0];
    if (d && d.kind === 'hb') {
      if (this.carrier && typeof this.carrier._hbClear === 'function') return this.carrier._hbClear(d, bearing, elev);
      return true;
    }
    if (this.carrier && typeof this.carrier._ventralClear === 'function') {
      return this.carrier._ventralClear(bearing, elev);
    }
    return true; // carrier without a ventral mount (should not happen) — old behaviour
  }
  _fireControl(G) {
    const c = this.carrier;
    const foes = this._candidates(G);
    this.target = null;
    this.rocketTarget = null;
    if (!foes.length) return;
    // v1.7.1: a Passive enemy never attacks — no railgun target and no
    // rocket target at all, so neither weapon fires and the turret stays
    // at the bow (the fire blocks below both require a target). Player
    // fire control is untouched: player guns keep firing in passive
    // mode. Defensive AD (CIWS/SAM) is not an attack and is not gated
    // here — it lives in airdefense.js, not in this system.
    if (c.side === 'enemy' && G.enemyAI === 'passive') return;
    const focus = this._focusTarget(G);
    // Railgun target: score each live foe (spec §1.5). v1.9.6: a
    // target is dropped ENTIRELY — not scored, not tracked, no slew
    // toward it — unless at least one LIVE turret has it in the FULL
    // _inArc (sweep + slug ray, ship-local frame, per-turret pivot).
    // A target the ship could only reach by pointing a barrel through
    // her own hull is not a target at all; re-pick is live per tick,
    // not a blacklist (a target that comes into arc re-enters).
    const scored = [];
    for (const t of foes) {
      const range = Math.hypot(t.x - c.x, t.y - c.y, t.z - c.z);
      if (range > RAILGUN_RANGE) continue;
      const inArc = this.turrets.some(d => {
        if (this._turretDead(d)) return false;
        const be = this._bearingElevLocal(t.x, t.y, t.z, d.pivot);
        return this._inArc(be.bearing, be.elev, d);
      });
      if (!inArc) continue;
      let score = 0;
      if (focus === t) score += 20;
      if (inArc) score += 30;
      score += 10;
      score -= range / 100;
      // Spread fire: -15 if another friendly gun already targets her.
      const taken = G.allCarriers.some(o =>
        o !== c && o.side === c.side && o.guns && o.guns.target === t);
      if (taken) score -= 15;
      scored.push({ t, range, inArc, score });
    }
    scored.sort((a, b) => b.score - a.score);
    // v1.9.6: out-of-arc targets never reach this ranking (dropped
    // above) — fire only happens in arc (see update()).
    // v1.7.2: careful fire — walk the ranking best-first and take the
    // first target whose line from the muzzle is clear of friendly
    // hulls. A teammate in the way holds the shot for that target (an
    // alternate with a clear line is taken instead; if none is clear
    // the guns wait — the reload is not consumed and fire control
    // re-evaluates in 0.5 s). The line is muzzle -> target centre; the
    // slug's own dispersion (±25 m across) can still put a teammate in
    // the way, and that is what the slug-blocking backstop is for.
    if (scored.length) {
      const muzzle = this._muzzleWorld(this.turrets[0], 0, _v); // v1.9.0: first turret's muzzle (ventral gun 0 / HB turret 1 barrel 1)
      const friendlies = G.allCarriers.filter(o => o.side === c.side && o !== c && o.alive);
      let bestBlocked = null;
      for (const cand of scored) {
        const block = _firstShipOnSegment(muzzle.x, muzzle.y, muzzle.z, cand.t.x, cand.t.y, cand.t.z, friendlies, null);
        if (!block) { this.target = cand.t; break; }
        if (!bestBlocked) bestBlocked = { target: cand.t, blocker: block.ship };
      }
      if (bestBlocked) {
        this.holds++;
        this.lastHold = { t: G.time, target: bestBlocked.target.name, blocker: bestBlocked.blocker.name };
        if (!this.target) this.fullHolds++;
      }
    }
    // Rocket target: cluster preference — the two nearest foes within
    // 300 m of each other → the nearer of the pair (the blast is area
    // effect, so the nearer ship takes the centre and the other may
    // catch the rim); else the focus, else the nearest in range.
    const byRange = foes
      .map(t => ({ t, range: Math.hypot(t.x - c.x, t.y - c.y, t.z - c.z) }))
      .filter(o => o.range <= ROCKET_RANGE)
      .sort((a, b) => a.range - b.range);
    if (byRange.length) {
      if (byRange.length >= 2) {
        const [a, b] = byRange;
        const pairD = Math.hypot(a.t.x - b.t.x, a.t.z - b.t.z);
        if (pairD <= 300) { this.rocketTarget = a.t; return; }
      }
      if (focus && byRange.some(o => o.t === focus)) this.rocketTarget = focus;
      else this.rocketTarget = byRange[0].t;
    }
  }
  _muzzleWorld(def, gunIdx, out) {
    const c = this.carrier;
    // v1.9.0: the muzzle is the def's barrel mesh — the ventral
    // mount's gun 0/1, or a battleship turret's barrel 1/2/3. The
    // train/elev groups are applied by getWorldPosition, so the
    // muzzle tracks the turret as it trains.
    if (def && def.muzzles && def.muzzles[gunIdx]) {
      return def.muzzles[gunIdx].getWorldPosition(out || new THREE.Vector3());
    }
    const tur = c.turret;
    if (tur && tur.muzzles && tur.muzzles[gunIdx]) {
      return tur.muzzles[gunIdx].getWorldPosition(out || new THREE.Vector3());
    }
    // Fallback: bow deck point (turret geometry not built — probes).
    return c.deckPoint(gunIdx === 0 ? -1.6 : 1.6, -150);
  }
  // v1.9.14 beam rule (Nicholas, 17 Dec): beams travel only FROM
  // the muzzle and OUTWARD, never through their own ship. The BB
  // muzzle anchor sits 0.81 m INSIDE the barrel tip (measured:
  // anchor z -145.69, tip -146.5), so the old beam/slug origin was
  // inside the barrel and the first 0.8 m of every trail phased
  // through muzzle geometry. Exit origin = anchor + barrel-axis
  // offset past the tip (HB 1.0 m, ventral anchor is at the tip
  // so 0.15 m). Barrel axis from the turret pose, ship-local ->
  // world via the carrier group.
  _barrelDirWorld(def, out) {
    const st = def.kind === 'ventral' ? this : def;
    const yaw = st.trainYaw || 0;
    const elev = (def.kind === 'ventral' ? this.elev : def.elevAng) || 0;
    out.set(Math.sin(yaw) * Math.cos(elev), Math.sin(elev), -Math.cos(yaw) * Math.cos(elev));
    return out.transformDirection(this.carrier.group.matrixWorld).normalize();
  }
  _muzzleExitWorld(def, gunIdx, out) {
    const exit = this._muzzleWorld(def, gunIdx, out || new THREE.Vector3());
    const dir = this._barrelDirWorld(def, _beamV);
    return exit.addScaledVector(dir, def.kind === 'hb' ? 1.0 : 0.15);
  }
  // Exact own-ship ray test for one prepared shot: raycast the
  // firing ship's actual meshes from the muzzle exit along the
  // slug's real direction (lead + dispersion included — the arc
  // gate only sees the target-centre bearing). Any own structure
  // on that line (sister barrel, mast, pod, parked jet) holds the
  // shot; dispersion re-rolls next frame, a real obstruction holds
  // until it moves. Charge/muzzle glow and near-invisible blur
  // discs are not solid and are excluded.
  _ownShipRayBlocked(exit, dir, far) {
    const c = this.carrier;
    if (!this._ownMeshes) {
      this._ownMeshes = [];
      c.group.traverse(o => { if (o.isMesh) this._ownMeshes.push(o); });
    }
    const meshes = this._ownMeshes.filter(o => {
      if (!o.visible || o.name === 'hbChargeOrb' || o.name === 'turretMuzzleGlow') return false;
      let p = o.parent;
      while (p && p !== c.group) { if (!p.visible) return false; p = p.parent; }
      const m = Array.isArray(o.material) ? o.material[0] : o.material;
      if (m && m.transparent && m.opacity < 0.5) return false;
      return true;
    });
    c.group.updateMatrixWorld(true);
    const hits = new THREE.Raycaster(exit, dir, 0, far).intersectObjects(meshes, false);
    return hits.length ? hits[0] : null;
  }
  // Prepare one barrel's shot (aim, exit, direction) and validate
  // it against the beam rule. Returns null when the exact line
  // would phase through the firing ship — caller holds fire and
  // does not consume reload. Salvos prepare all barrels first so
  // a blocked barrel holds the whole salvo, never a partial one.
  _prepareShot(def, gunIdx) {
    const c = this.carrier;
    const tgt = this.target;
    if (!tgt) return null;
    const range = Math.hypot(tgt.x - c.x, tgt.y - c.y, tgt.z - c.z);
    const tof = range / RAILGUN_MUZZLE_V;
    let ax = tgt.x + (tgt.vx || 0) * tof;
    const ay = tgt.y + (tgt.vy || 0) * tof;
    let az = tgt.z + (tgt.vz || 0) * tof;
    _v.set((Math.random() - 0.5) * 50, 0, (Math.random() - 0.5) * 240).applyQuaternion(tgt.group.quaternion);
    ax += _v.x; az += _v.z;
    const aimL = tgt.localFromWorld(ax, az);
    const exit = this._muzzleExitWorld(def, gunIdx, new THREE.Vector3());
    const dir = new THREE.Vector3(ax - exit.x, ay - exit.y, az - exit.z);
    const dl = dir.length() || 1;
    dir.divideScalar(dl);
    const blocked = this._ownShipRayBlocked(exit, dir, Math.min(800, dl + 50));
    if (blocked) { this.beamHolds = (this.beamHolds || 0) + 1; return null; }
    return { exit, dir, aimLx: clamp(aimL.lx, -34, 34), aimLz: clamp(aimL.lz, -166, 166) };
  }
  _fireGun(def, gunIdx, ctx, shot) {
    const c = this.carrier;
    const tgt = this.target;
    if (!tgt) return false;
    // Aim (lead + v1.7.0 dispersion ±25 m across / ±120 m along the
    // target hull, damage zone from the aim point) is prepared and
    // beam-validated in _prepareShot; a blocked line holds fire.
    if (!shot) shot = this._prepareShot(def, gunIdx);
    if (!shot) return false;
    const aimLx = shot.aimLx, aimLz = shot.aimLz;
    const muzzle = shot.exit;
    const dir = shot.dir;
    const slug = new RailgunSlug(
      { x: muzzle.x, y: muzzle.y, z: muzzle.z },
      { x: dir.x, y: dir.y, z: dir.z },
      { x: c.vx || 0, y: c.vy || 0, z: c.vz || 0 },
      tgt, ctx, this._ships, c, def.dmg);
    slug.aimLx = aimLx; slug.aimLz = aimLz; // damage zone (see above)
    slug.hb = def.kind === 'hb'; // v1.9.13: battleship slug visual language (impact/beam)
    this.slugs.push(slug);
    this._spawnBeam(slug, def, gunIdx, ctx);
    // v1.9.0: the reload lands on the firing mount — the ventral
    // mount's alternating gun slot, or the battleship turret's single
    // salvo reload (all three barrels fire together, one reload).
    if (def.kind === 'ventral') this.reloadT[gunIdx] = RAILGUN_RELOAD;
    else def.reloadT[0] = def.reload;
    this.shotsFired++;
    if (def.kind === 'ventral') { this.recoil = 1; this.charge = 0; } // charge-up glow discharges the moment the gun fires
    else {
      // v1.9.13: recoil is an IMPULSE into a damped spring (integrated
      // in update), not a teleport to full slide: the 3-barrel salvo
      // kicks the elevation group back hard and it runs out and
      // settles like mass on a recoil system. All 3 barrels fire in
      // the same frame; only the first barrel's impulse counts, so
      // the kick is per-salvo, not tripled.
      if (gunIdx === 0) def.recoilVel = (def.recoilVel || 0) + 7.5;
      def.charge = 0;
    }
    // Muzzle flash + tracer (v1.7.7: flash sprite bigger/brighter for the
    // ventral mount — the flash is the gun's visible signature from below).
    if (ctx.vfx && ctx.vfx.liveParticles() < 1200) {
      // v1.9.14 beam rule: flash/burst centred OUTBOARD of the exit
      // plane, blown outward — nothing spawns inside the barrel.
      ctx.vfx.burst(muzzle.x + dir.x * 3, muzzle.y + dir.y * 3, muzzle.z + dir.z * 3, 10, [1, 0.8, 0.4], 6, 2, false, { x: this.carrier.vx || 0, y: this.carrier.vy || 0, z: this.carrier.vz || 0 });
      if (def.kind === 'hb') {
        // v1.9.13: battleship muzzle signature per barrel — white-hot
        // core + orange flash (additive 'fire', so it GLOWS at play
        // distance), a brief pale heat-shimmer puff blown forward off
        // the muzzle, and a grey smoke wisp that drifts up/back and
        // lingers over the turret after the salvo. ~+2 sprites/barrel.
        ctx.vfx.spawnSprite(muzzle.x + dir.x * 2, muzzle.y + dir.y * 2, muzzle.z + dir.z * 2, 0.32, 9, 9, 1.1, 0xffffff, 1, false, 'fire'); // v1.9.14 flash thinned per barrel, centred outboard
        ctx.vfx.spawnSprite(muzzle.x + dir.x * 3, muzzle.y + dir.y * 3, muzzle.z + dir.z * 3, 0.45, 15, 15, 1.0, 0xffa040, 0.95, false, 'fire'); // v1.9.14
        const shim = ctx.vfx.spawnSprite(muzzle.x + dir.x * 14, muzzle.y + dir.y * 14, muzzle.z + dir.z * 14,
          0.55, 9, 9, 2.2, 0xe8f2f6, 0.2, false, 'smoke'); // v1.9.14
        shim.vx = dir.x * 26; shim.vy = dir.y * 26 + 3; shim.vz = dir.z * 26;
        const sm = ctx.vfx.spawnSprite(muzzle.x, muzzle.y + 2, muzzle.z,
          2.4, 10, 10, 0.45, 0x9aa2a8, 0.38, false, 'smoke');
        sm.vx = -dir.x * 5; sm.vy = 4.5; sm.vz = -dir.z * 5;
      } else {
        ctx.vfx.spawnSprite(muzzle.x + dir.x * 3, muzzle.y + dir.y * 3, muzzle.z + dir.z * 3, 0.4, 20, 20, 1, 0xffa040, 0.95);
      }
      for (let i = 0; i < 8; i++) {
        const f = 0.05 + Math.random() * 0.1;
        ctx.vfx.spawnParticle(
          muzzle.x + dir.x * 90 * f, muzzle.y + dir.y * 90 * f, muzzle.z + dir.z * 90 * f,
          dir.x * 900, dir.y * 900, dir.z * 900, 0.25, 1, 0.85, 0.5, 0);
      }
    }
    if (ctx.audio && ctx.audio.railgun && (def.kind !== 'hb' || gunIdx === 0)) ctx.audio.railgun(); // v1.9.14: one crack per 3-barrel salvo, not three stacked
    return true;
  }
  // v1.7.1: tracer beam for one slug — additive core + glow cylinders
  // muzzle -> slug, plus a glowing head sprite at the slug itself.
  // Colour by firing side (player green, enemy red). The beam is owned
  // by the system, not the slug: it lives while the slug flies, then
  // freezes at muzzle -> hit point and fades for BEAM_FADE. Every beam
  // is removed by _updateBeams (fade expiry) or _removeBeam — no beam
  // outlives its slug by more than the fade, and materials are disposed
  // on removal (the cylinder geometry is shared, never disposed).
  _spawnBeam(slug, def, gunIdx, ctx) { // v1.9.0: def + gunIdx, so the beam tracks the firing turret's live muzzle
    const scene = ctx.scene || this._scene;
    if (!scene || !ctx.vfx) return;
    // v1.9.14: never steal a LIVE slug's beam — reclaim only a
    // fading (dead-slug) beam; if every beam is live, exceed the
    // soft cap rather than erase a trail mid-flight.
    if (this.beams.length >= BEAM_MAX_PER_SYS) {
      const faded = this.beams.find(b => b.fade !== null);
      if (faded) this._removeBeam(faded);
    }
    const color = BEAM_COLOR[this.carrier.side] ?? 0xffffff;
    const hb = def && def.kind === 'hb'; // v1.9.13: battleship slug read (ventral beam unchanged)
    // Core: NORMAL blending, near-opaque — a solid vivid line that reads
    // against both the bright sky and the dark sea (additive red over a
    // light sky washes to pink-white and nearly vanishes). The glow
    // stays additive for the halo.
    // v1.9.13: the HB core is WHITE-HOT at the centre (side colour
    // lerped 55% to white) inside the side-colour glow — a slug, not
    // a laser. Tapered geometry: wide at the slug, dissipating astern.
    const coreColor = hb ? new THREE.Color(color).lerp(_chargeWhite, 0.55) : color;
    const coreMat = new THREE.MeshBasicMaterial({ color: coreColor, transparent: true, opacity: 0.95, depthWrite: false, fog: true });
    const glowMat = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: hb ? 0.38 : 0.32, blending: THREE.AdditiveBlending, depthWrite: false, fog: true });
    const core = new THREE.Mesh(hb ? beamGeometryTaper() : beamGeometry(), coreMat);
    const glow = new THREE.Mesh(hb ? beamGeometryTaper() : beamGeometry(), glowMat);
    core.frustumCulled = false; glow.frustumCulled = false;
    const headMat = new THREE.SpriteMaterial({ map: ctx.vfx.softTex, color, transparent: true, opacity: 1, blending: THREE.AdditiveBlending, depthWrite: false });
    const head = new THREE.Sprite(headMat);
    head.scale.set(hb ? 11 : 16, hb ? 11 : 16, 1); // v1.9.14: HB head thinned so 3 trails stay distinct at 4.2 m spacing
    scene.add(core); scene.add(glow); scene.add(head);
    // v1.9.13: the slug itself — a short white-hot elongated core at
    // the head of the trail, aligned to the velocity vector, so at
    // close range there is a physical projectile, not just a glow dot.
    let slugCore = null, slugCoreMat = null;
    if (hb) {
      slugCoreMat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.95, depthWrite: false, fog: true });
      slugCore = new THREE.Mesh(beamGeometry(), slugCoreMat);
      slugCore.frustumCulled = false;
      slugCore.scale.set(0.55, 13, 0.55); // v1.9.14 thinned
      slugCore.position.set(slug.x, slug.y, slug.z);
      scene.add(slugCore);
    }
    this.beams.push({
      slug, def, gunIdx, core, glow, head, coreMat, glowMat, headMat, fade: null, hb, slugCore, slugCoreMat,
      // v1.9.14 beam rule: origin anchored in SHIP-LOCAL space at
      // the muzzle exit (not the live turret muzzle — recoil/train
      // after firing must not drag the beam backward through the
      // barrel or across the ship). rawStart/rawEnd are the
      // unclipped segment; start is the rendered, own-ship-clipped
      // start computed in _updateBeams.
      originLocal: this.carrier.group.worldToLocal(new THREE.Vector3(slug.x, slug.y, slug.z)),
      rawStart: new THREE.Vector3(slug.x, slug.y, slug.z),
      start: new THREE.Vector3(slug.x, slug.y, slug.z),
      end: new THREE.Vector3(slug.x, slug.y, slug.z),
    });
  }
  _removeBeam(b) {
    if (this._scene) {
      this._scene.remove(b.core); this._scene.remove(b.glow); this._scene.remove(b.head);
      if (b.slugCore) this._scene.remove(b.slugCore);
    }
    b.coreMat.dispose(); b.glowMat.dispose(); b.headMat.dispose();
    if (b.slugCoreMat) b.slugCoreMat.dispose();
    const i = this.beams.indexOf(b);
    if (i >= 0) this.beams.splice(i, 1);
  }
  // v1.9.14 beam rule: clip the rendered segment against the
  // firing ship's own solids (carrier-local analytic test, margin
  // = glow radius). The exact shot gate already proved the line
  // clear at firing; this covers ship motion during flight/fade
  // sweeping the segment across structure. Rendered start moves
  // to just past the last own-solid sample — the beam can shorten
  // at the ship, never phase through her.
  _clipBeamStart(b) {
    const c = this.carrier;
    b.start.copy(b.rawStart);
    if (!c._ownShipSolidAt) return;
    const a = c.group.worldToLocal(b.rawStart.clone());
    const e = c.group.worldToLocal(b.end.clone());
    const dx = e.x - a.x, dy = e.y - a.y, dz = e.z - a.z;
    const len = Math.hypot(dx, dy, dz);
    if (len < 0.5) return;
    const margin = b.hb ? 2.0 : BEAM_GLOW_R;
    // Barrel capsules at CURRENT turret poses: recoil/train after
    // firing can swing a muzzle into the frozen beam (natural-round
    // sample caught a fading beam through its own muzzle brake).
    // Barrels protrude beyond the analytic turret boxes, so they
    // get their own capsule test in the clip sampling.
    const capsules = [];
    for (const def of c.turretDefs) {
      const st = def.kind === 'ventral' ? this : def;
      const yaw = st.trainYaw || 0;
      const elev = (def.kind === 'ventral' ? this.elev : def.elevAng) || 0;
      const cb = Math.cos(yaw), sb = Math.sin(yaw), ce = Math.cos(elev), se = Math.sin(elev);
      const ddx = sb * ce, ddy = se, ddz = -cb * ce;
      const offs = def.kind === 'hb' ? [-4.2, 0, 4.2] : [-1.6, 1.6];
      const r0 = def.kind === 'hb' ? 3.5 : 0, r1 = def.kind === 'hb' ? 26.7 : 16.15;
      for (const off of offs) {
        capsules.push({
          ax: def.pivot.x + cb * off + ddx * r0, ay: def.pivot.y + ddy * r0, az: def.pivot.z + sb * off + ddz * r0,
          bx: def.pivot.x + cb * off + ddx * r1, by: def.pivot.y + ddy * r1, bz: def.pivot.z + sb * off + ddz * r1,
          rad: margin + (def.kind === 'hb' ? 1.2 : 0.6),
        });
      }
    }
    const inCapsule = (x, y, z) => {
      for (const cp of capsules) {
        const abx = cp.bx - cp.ax, aby = cp.by - cp.ay, abz = cp.bz - cp.az;
        const t = clamp(((x - cp.ax) * abx + (y - cp.ay) * aby + (z - cp.az) * abz) /
          (abx * abx + aby * aby + abz * abz || 1), 0, 1);
        const px = cp.ax + abx * t - x, py = cp.ay + aby * t - y, pz = cp.az + abz * t - z;
        if (px * px + py * py + pz * pz <= cp.rad * cp.rad) return true;
      }
      return false;
    };
    let lastInside = -1;
    // v1.9.14.1 (Nicholas: guns shouldn't fire through another
    // barrel): sample at 2 m spacing through the own-ship region
    // only — the old 240-step spread over a 3,000 m beam sampled
    // every 12.5 m and could step clean over a barrel capsule.
    const scanLen = Math.min(len, 450);
    const steps = Math.ceil(scanLen / 2);
    for (let i = 0; i <= steps; i++) {
      const r = (i / steps) * scanLen;
      const x = a.x + dx * (r / len), y = a.y + dy * (r / len), z = a.z + dz * (r / len);
      if (Math.abs(x) > 110 || Math.abs(z) > 190 || y > 70 || y < -60) break;
      if (c._ownShipSolidAt(x, y, z, margin, null) || inCapsule(x, y, z)) lastInside = r;
    }
    if (lastInside >= 0) {
      const r = Math.min(len, lastInside + 3.5);
      const p = new THREE.Vector3(a.x + dx * (r / len), a.y + dy * (r / len), a.z + dz * (r / len));
      b.start.copy(c.group.localToWorld(p));
    }
  }
  _updateBeams(dt) {
    const c = this.carrier;
    for (const b of [...this.beams]) {
      if (b.slug.alive) {
        // v1.9.14: raw start is the muzzle exit anchored in
        // ship-local space (moves/rotates with the ship, immune to
        // turret recoil/train after firing); end is the slug.
        if (c.alive && b.originLocal) b.rawStart.copy(c.group.localToWorld(b.originLocal.clone()));
        b.end.set(b.slug.x, b.slug.y, b.slug.z);
        b.head.position.copy(b.end);
        if (b.slugCore) {
          // Core sits AHEAD of the beam head: trailing end at the
          // slug, never extending backward toward/into the muzzle.
          _beamDir.set(b.slug.vx, b.slug.vy, b.slug.vz).normalize();
          b.slugCore.position.copy(b.end).addScaledVector(_beamDir, 6.5);
          b.slugCore.quaternion.setFromUnitVectors(_UP, _beamDir);
        }
      } else if (b.fade === null) {
        // Slug died: freeze the beam at muzzle -> hit point (or the
        // last position on a miss) and fade it out. v1.9.13: the HB
        // wake lingers a beat longer (0.55 s) — ionised air does not
        // vanish the frame the slug lands.
        b.fade = b.hb ? 0.55 : BEAM_FADE;
        b.fadeMax = b.fade;
        if (b.slug.hitPoint) b.end.set(b.slug.hitPoint.x, b.slug.hitPoint.y, b.slug.hitPoint.z);
        b.head.visible = false;
        if (b.slugCore) b.slugCore.visible = false;
      } else {
        b.fade -= dt;
        if (b.fade <= 0) { this._removeBeam(b); continue; }
      }
      this._clipBeamStart(b);
      // Orient the cylinders muzzle -> end.
      _beamDir.subVectors(b.end, b.start);
      const len = _beamDir.length();
      if (len < 0.5) { b.core.visible = false; b.glow.visible = false; continue; }
      b.core.visible = true; b.glow.visible = true;
      _beamMid.addVectors(b.start, b.end).multiplyScalar(0.5);
      _beamDir.normalize();
      for (const [mesh, r] of [[b.core, b.hb ? 0.8 : BEAM_CORE_R], [b.glow, b.hb ? 2.0 : BEAM_GLOW_R]]) { // v1.9.14: HB glow 4.4 -> 2.0, core 1.15 -> 0.8
        mesh.position.copy(_beamMid);
        mesh.quaternion.setFromUnitVectors(_UP, _beamDir);
        mesh.scale.set(r, len, r);
      }
      const f = b.fade === null ? 1 : Math.max(0, b.fade / (b.fadeMax || BEAM_FADE));
      b.coreMat.opacity = 0.95 * f;
      b.glowMat.opacity = (b.hb ? 0.38 : 0.32) * f;
      b.headMat.opacity = f;
    }
  }
  _launchRocket(ctx, G) {
    const c = this.carrier;
    const tgt = this.rocketTarget;
    if (!tgt) return;
    // v1.9.0: the battleship fires a 4-rocket volley from her VLS
    // pods (one rocket per pod, staggered 0.6 s) — the same heavy
    // rocket, the same per-rocket damage, the same AD-interceptable
    // path, the same 90 s reload. The helicarrier keeps her single
    // stern launch, unchanged.
    if (c.shipType === 'helibattleship') {
      for (let k = 0; k < HB_ROCKET_VOLLEY; k++) {
        this.rocketQueue.push({ at: G.time + k * HB_ROCKET_VOLLEY_GAP, podIdx: HB_ROCKET_PODS[k], target: tgt });
      }
      this.rocketT = ROCKET_RELOAD;
      return;
    }
    const from = c.deckPoint(0, 150);
    from.y += 2;
    const rocket = new HeavyRocket(from, tgt, ctx, this);
    G.missiles.push(rocket);
    this.rocketT = ROCKET_RELOAD;
    this.rocketsFired++;
    if (ctx.vfx) {
      ctx.vfx.burst(from.x, from.y, from.z, 16, [1, 1, 1], 5, 8);
      ctx.vfx.spawnSprite(from.x, from.y + 4, from.z, 0.8, 18, 18, 1, 0xffffff, 0.8);
    }
    if (ctx.audio && ctx.audio.rocketLaunch) ctx.audio.rocketLaunch();
  }
  // v1.9.0: one rocket of a queued volley, from the top of its VLS
  // pod (cells top, 7.8 m above the pod group origin). The rocket is
  // the same HeavyRocket the helicarrier fires — same damage, same
  // AD path — only the launch point differs.
  _launchVolleyRocket(entry, ctx, G) {
    const c = this.carrier;
    const tgt = entry.target;
    if (!tgt || !tgt.alive) return;
    const pod = c.mslPods && c.mslPods[entry.podIdx];
    let from;
    if (pod) {
      // v1.9.0 fix: mslPods are plain LOCAL points ({x, y, z}, cell
      // tops), not Object3Ds — the old getWorldPosition call threw on
      // them. localPoint maps the carrier-local pod top to world.
      from = c.localPoint(pod.x, pod.y, pod.z);
    } else {
      from = c.deckPoint(0, 150);
      from.y += 2;
    }
    const rocket = new HeavyRocket(from, tgt, ctx, this);
    G.missiles.push(rocket);
    this.rocketsFired++;
    if (ctx.vfx && ctx.vfx.launchPlume) {
      // v1.9.13: full VLS launch signature at the correct cell —
      // vented gas rolling across the deck, flame core, rising
      // column (vfx.launchPlume) — replacing the old white burst.
      ctx.vfx.launchPlume(from.x, from.y, from.z, { x: c.vx || 0, y: c.vy || 0, z: c.vz || 0 });
    } else if (ctx.vfx) {
      ctx.vfx.burst(from.x, from.y, from.z, 16, [1, 1, 1], 5, 8);
      ctx.vfx.spawnSprite(from.x, from.y + 4, from.z, 0.8, 18, 18, 1, 0xffffff, 0.8);
    }
    // v1.9.13: open-cell overlay — a dark cell mouth + scorched rim
    // that stays on the pod top after the missile leaves, cooling
    // and fading over ~2.5 s. Runtime overlay only (the pod geometry
    // is the model worker's); anchored to the carrier's local pod
    // point every frame so it rides the ship, never floats. Flat
    // meshes, not sprites (v1.9.12 orb rule).
    if (pod && ctx.scene) this._spawnHatchFx(pod, ctx.scene);
    if (ctx.audio && ctx.audio.rocketLaunch) ctx.audio.rocketLaunch();
  }
  _spawnHatchFx(pod, scene) {
    if (!this._hatchGeo) {
      this._hatchGeo = new THREE.CircleGeometry(2.3, 20);
      this._hatchRimGeo = new THREE.RingGeometry(2.3, 3.5, 20);
    }
    const discMat = new THREE.MeshBasicMaterial({ color: 0x0a0c0e, transparent: true, opacity: 0.9, depthWrite: false });
    const rimMat = new THREE.MeshBasicMaterial({ color: 0x3a2c20, transparent: true, opacity: 0.75, depthWrite: false });
    const disc = new THREE.Mesh(this._hatchGeo, discMat);
    const rim = new THREE.Mesh(this._hatchRimGeo, rimMat);
    disc.rotation.x = -Math.PI / 2; rim.rotation.x = -Math.PI / 2;
    disc.renderOrder = 2; rim.renderOrder = 2;
    scene.add(disc); scene.add(rim);
    this._hatchFx.push({ pod: { x: pod.x, y: pod.y, z: pod.z }, disc, rim, discMat, rimMat, t: 0 });
  }
  _updateHatchFx(dt) {
    for (let i = this._hatchFx.length - 1; i >= 0; i--) {
      const h = this._hatchFx[i];
      h.t += dt;
      const f = Math.max(0, 1 - h.t / 2.5);
      if (f <= 0) {
        if (this._scene) { this._scene.remove(h.disc); this._scene.remove(h.rim); }
        h.discMat.dispose(); h.rimMat.dispose();
        this._hatchFx.splice(i, 1);
        continue;
      }
      const wp = this.carrier.localPoint(h.pod.x, h.pod.y + 0.15, h.pod.z);
      h.disc.position.set(wp.x, wp.y, wp.z);
      h.rim.position.set(wp.x, wp.y - 0.05, wp.z);
      // Orient flat on the deck: ship heading only (deck pitch/roll
      // are small; the disc is an overlay read, not structure).
      h.disc.rotation.z = this.carrier.heading;
      h.rim.rotation.z = this.carrier.heading;
      h.discMat.opacity = 0.9 * Math.min(1, f * 2);
      h.rimMat.opacity = 0.75 * f;
    }
  }
  // v1.9.0: charge glow per turret. Ventral rails are gunmetal
  // MeshStandardMaterial without emissive — the glow lerps their
  // colour toward white. Battleship rails carry an emissive channel
  // (their maps would hide a colour lerp), so the glow drives
  // emissiveIntensity instead. chargeGlow sprites (ventral only)
  // swell with the charge.
  _applyCharge(def, charge) {
    const rails = def.rails || [];
    for (let ri = 0; ri < rails.length; ri++) {
      const m = rails[ri];
      if (m.userData && m.userData.hbGlow) {
        // v1.9.14 phased per-barrel stagger over the 6 s build:
        // barrel groups light in sequence (outer, centre, outer)
        // and converge at full charge; vivid surge 3.4 -> 4.6 with
        // the near-full shimmer kept. Battleship only.
        const perBarrel = Math.max(1, Math.round(rails.length / 3));
        const barrel = Math.min(2, Math.floor(ri / perBarrel));
        const phase = Math.max(0, Math.min(1, charge * 1.3 - barrel * 0.15));
        const surge = Math.pow(phase, 1.6);
        const shimmer = phase > 0.75 ? Math.sin(Date.now() * 0.045 + barrel * 2.1) * 0.4 * (phase - 0.75) * 4 : 0;
        m.emissiveIntensity = Math.max(0, surge * 4.6 + shimmer);
        continue;
      }
      if (!m.userData.base) m.userData.base = m.color.clone();
      m.color.copy(m.userData.base).lerp(_chargeWhite, charge * 0.7);
    }
    for (const m of (def.chargeGlow || [])) m.opacity = 0.12 + 0.65 * charge;
    // v1.9.13: HB muzzle charge orbs — the ventral mount has had
    // muzzle glow spheres since v1.7.7; the battleship turrets had
    // chargeGlow: [] (nothing at the muzzle). Runtime-built orbs on
    // the elevation group at each muzzle, swelling with charge.
    // Solid additive MESHES parented to the turret (they train/
    // elevate/recoil with it and die with it) — never sprites.
    if (def.kind === 'hb' && def.elevGroup && def.muzzles && def.muzzles.length) {
      if (!def._chargeOrbs) {
        const col = BEAM_COLOR[this.carrier.side] ?? 0xffffff;
        def._chargeOrbs = def.muzzles.map(mz => {
          const mat = new THREE.MeshBasicMaterial({
            color: col, transparent: true, opacity: 0,
            blending: THREE.AdditiveBlending, depthWrite: false, fog: true,
          });
          const orb = new THREE.Mesh(new THREE.SphereGeometry(1.15, 12, 10), mat);
          orb.position.copy(mz.position);
          orb.name = 'hbChargeOrb';
          def.elevGroup.add(orb);
          // v1.9.14 beam rule: base anchor + outward sign in
          // elev-local space (fwd muzzles at -z, aft at +z) so the
          // orb can sit tangent to the muzzle-tip plane.
          return { orb, mat, base: mz.position.clone(), outSign: Math.sign(mz.position.z) || -1 };
        });
      }
      // v1.9.14: per-barrel phase (same stagger as the rails) and
      // orb diameter capped below the 4.2 m barrel spacing
      // (geo r=1.15, scale <= 1.55 -> diameter <= 3.57 m) so the
      // three charge orbs never merge into one blob.
      def._chargeOrbs.forEach((o, i) => {
        const phase = Math.max(0, Math.min(1, charge * 1.3 - i * 0.15));
        const sc = 0.3 + phase * 1.25;
        o.mat.opacity = phase * 0.95;
        o.orb.scale.set(sc, sc, sc);
        // Centre one radius + the 0.81 m anchor-to-tip distance
        // OUTBOARD of the anchor: sphere tangent to the tip plane,
        // never straddling back into the barrel.
        if (o.base) o.orb.position.set(o.base.x, o.base.y, o.base.z + o.outSign * (0.81 + 1.15 * sc));
        o.orb.visible = phase > 0.02;
      });
    }
  }
  update(dt, ctx, G) {
    const c = this.carrier;
    this._scene = ctx.scene || this._scene;
    // v1.7.2: cache the live carrier list for slugs fired this frame
    // (a slug tests the first ship on its whole path, not just its
    // target, so it needs every hull, not only the target).
    this._ships = G.allCarriers;
    // Slugs integrate first: a fired slug keeps flying even if its
    // carrier dies mid-flight (same rule as the rocket).
    for (const s of this.slugs) {
      const wasAlive = s.alive;
      s.update(dt);
      if (wasAlive && !s.alive && s._hit) {
        this.hits++;
        this.lastHit = { t: G.time, point: s.hitPoint ? { ...s.hitPoint } : null, target: s.hitShip ? s.hitShip.name : (s.target ? s.target.name : null), side: c.side };
        // v1.7.2: a slug that struck a same-side ship is a friendly-fire hit.
        if (s.hitShip && s.hitShip.side === c.side) this.friendlyHits++;
      }
      // A slug that dies without hitting: record its closest approach
      // (miss distance) for the spec §1.7 hit-rate gate.
      if (wasAlive && !s.alive && !s._hit && isFinite(s.minDist)) this.missDistances.push(s.minDist);
    }
    this.slugs = this.slugs.filter(s => s.alive);
    // v1.7.1: tracer beams update even when the carrier is dead — a
    // fired slug keeps flying, and so does its beam.
    this._updateBeams(dt);
    // v1.7.2: a dead ship holds no target. A live shooter clears a
    // stale target below (after _fireControl); a dead shooter never
    // reaches that clear (update returns first), so her target pointer
    // froze on the last foe she aimed at — which reads, in the logs,
    // as "targeting a falling ship" even though she can never fire.
    // Clear it here so the pointer is honest for every shooter.
    if (this.target && !this.target.alive) this.target = null;
    if (this.rocketTarget && !this.rocketTarget.alive) this.rocketTarget = null;
    // v1.7.7: a dead ship's rails go dark — the charge-up must not freeze
    // at its last value on a falling carrier (update returns below).
    if (!c.alive) {
      this.charge = 0;
      for (const def of this.turrets) {
        if (def.kind !== 'ventral') def.charge = 0;
        this._applyCharge(def, 0);
      }
    }
    if (!c.alive) return;
    for (let i = 0; i < 2; i++) this.reloadT[i] -= dt;
    this.rocketT -= dt;
    this.recoil = Math.max(0, this.recoil - dt * 2.5);
    // v1.9.0: battleship turret reloads + recoil decay with the ventral mount's.
    for (const def of this.turrets) {
      if (def.kind === 'hb') {
        def.reloadT[0] -= dt;
        // v1.9.13: recoil spring — stiff, slightly under-damped, so
        // the salvo kick runs back fast, overshoots a touch coming
        // forward, and settles (mass on a recoil system). Integrated
        // even for a dead turret so a husk never freezes mid-slide.
        def.recoilVel = (def.recoilVel || 0) + (-90 * def.recoil - 13 * (def.recoilVel || 0)) * dt;
        def.recoil += def.recoilVel * dt;
        if (def.recoil < 0) { def.recoil = 0; if (def.recoilVel < 0) def.recoilVel = 0; }
        if (def.recoil > 1.15) def.recoil = 1.15;
      }
    }
    this._updateHatchFx(dt); // v1.9.13: open-cell overlays cool/fade
    this.fcT -= dt;
    if (this.fcT <= 0) {
      this.fcT = FC_TICK;
      this._fireControl(G);
    }
    // v1.7.2: do not aim at — or shoot — a dying ship. A target picked
    // while alive may have started falling since the last fire-control
    // tick (the turret can take a second or more to train, and the
    // reload is 90 s), and the old fire gate below fired on the stale
    // target anyway. Drop her here so the turret trains back to the
    // bow and _fireControl re-picks a live foe next tick; the fire
    // gates below re-check aliveness at the moment of firing. A
    // falling ship that recovers becomes 'alive' again and is
    // targetable again — this is a live check, not a blacklist.
    if (this.target && !this.target.alive) this.target = null;
    if (this.rocketTarget && !this.rocketTarget.alive) this.rocketTarget = null;
    // v1.9.6: per-frame arc re-check (covers the 0.5 s FC-tick gap):
    // a target no LIVE turret can bear on in the FULL arc is dropped
    // here, before any turret slews toward it. Live per frame, not a
    // blacklist — a target that comes back into arc is re-picked by
    // _fireControl next tick. Rocket target, CIWS and SAM untouched.
    if (this.target) {
      const tgt = this.target;
      const anyArc = this.turrets.some(d => {
        if (this._turretDead(d)) return false;
        const be = this._bearingElevLocal(tgt.x, tgt.y, tgt.z, d.pivot);
        return this._inArc(be.bearing, be.elev, d);
      });
      if (!anyArc) this.target = null;
    }
    // v1.9.0: train + charge + fire PER TURRET. The target bearing /
    // elevation are ship-relative, so every turret aims at the same
    // bearing; each turret slews, charges and fires on its own reload,
    // and holds fire when ITS arc is blocked (a forward turret firing
    // aft crosses the superstructure; an aft turret firing forward
    // does the same). The ventral mount is def[0] with its state on
    // this system (see constructor); HB turrets carry theirs on the def.
    // v1.9.6: aim is per turret in the SHIP-LOCAL frame (own
    // pitch/roll honoured, pivot-relative), and with no target each
    // turret rests at its HOME bearing — forward turrets 0°, aft
    // turrets 180°, elev 0° — all sweep-clear. (All resting at 0°/0°
    // was itself the T4 violation.) The clamp applies regardless of
    // the helicarrier hold state: turrets train while held.
    let aimX = null, aimY = null, aimZ = null;
    if (this.target) {
      const range = Math.hypot(this.target.x - c.x, this.target.y - c.y, this.target.z - c.z);
      const tof = range / RAILGUN_MUZZLE_V;
      aimX = this.target.x + (this.target.vx || 0) * tof;
      aimY = this.target.y + (this.target.vy || 0) * tof;
      aimZ = this.target.z + (this.target.vz || 0) * tof;
    }
    for (const def of this.turrets) {
      if (this._turretDead(def)) {
        // v1.9.13: a dead turret is a frozen husk — pose held, charge
        // dark (orbs hidden even if she died mid-charge), recoil
        // spring still settling the slide home. She never trains,
        // charges or fires (fire gate below skips her too).
        def.charge = 0;
        this._applyCharge(def, 0);
        if (def.elevGroup) def.elevGroup.position.z = def.recoilZ * def.recoil * HB_RECOIL_SLIDE;
        continue;
      }
      const st = def.kind === 'ventral' ? this : def;
      const angKey = def.kind === 'ventral' ? 'elev' : 'elevAng';
      // v1.9.6: per-turret aim (lead point, ship-local, pivot-relative)
      // or the turret's home rest bearing with no target.
      let wantYaw, wantElev;
      if (aimX !== null) {
        const be = this._bearingElevLocal(aimX, aimY, aimZ, def.pivot);
        wantYaw = be.bearing;
        wantElev = be.elev;
      } else {
        wantYaw = def.fwd ? 0 : Math.PI;
        wantElev = 0;
      }
      if (def.kind === 'hb') {
        // v1.9.13: traverse/elevation INERTIA for the 1,700 t mount.
        // Velocity state per axis, acceleration-limited, with a
        // braking curve (v <= sqrt(2*a*|err|)) so she spools up,
        // runs at the SAME max rate as v1.9.12, and settles damped
        // onto the aim point without overshoot or snapping. The
        // stepped pose still goes through the exact v1.9.6 clamp
        // below — inertia never widens the legal envelope.
        const slewAxis = (err, vel, accel, maxRate) => {
          const brake = Math.sqrt(2 * accel * Math.abs(err));
          const wantVel = Math.sign(err) * Math.min(maxRate, brake);
          const dv = clamp(wantVel - vel, -accel * dt, accel * dt);
          return vel + dv;
        };
        def._yawVel = slewAxis(angDiff(wantYaw, st.trainYaw), def._yawVel || 0, HB_SLEW_YAW_ACCEL, TURRET_SLEW_YAW);
        st.trainYaw += def._yawVel * dt;
        // Never step past the aim point in one frame (settle, no hunt).
        if (Math.abs(angDiff(wantYaw, st.trainYaw)) < Math.abs(def._yawVel * dt) &&
            Math.sign(angDiff(wantYaw, st.trainYaw)) !== Math.sign(def._yawVel)) {
          st.trainYaw = wantYaw; def._yawVel = 0;
        }
        def._elevVel = slewAxis(wantElev - st[angKey], def._elevVel || 0, HB_SLEW_ELEV_ACCEL, TURRET_SLEW_ELEV);
        st[angKey] += def._elevVel * dt;
        if (Math.abs(wantElev - st[angKey]) < Math.abs(def._elevVel * dt) &&
            Math.sign(wantElev - st[angKey]) !== Math.sign(def._elevVel)) {
          st[angKey] = wantElev; def._elevVel = 0;
        }
      } else {
        const yawStep = TURRET_SLEW_YAW * dt;
        st.trainYaw += clamp(angDiff(wantYaw, st.trainYaw), -yawStep, yawStep);
        const elevStep = TURRET_SLEW_ELEV * dt;
        st[angKey] += clamp(wantElev - st[angKey], -elevStep, elevStep);
      }
      st[angKey] = clamp(st[angKey], RAILGUN_ELEV_MIN * Math.PI / 180, RAILGUN_ELEV_MAX * Math.PI / 180);
      // v1.9.6: pose clamp, per frame, per turret — the stepped
      // elevation is clamped into the sweep-clear interval nearest it
      // at the CURRENT trainYaw (table from the shared sweep test),
      // so the slew path stays clear, not just the endpoint. A turret
      // starting from an illegal pose (e.g. T4 at rest 0°/0°) snaps to
      // the nearest clear edge on the first frame; a turret already
      // clear parks at the edge on its approach side and never enters
      // a blocked gap.
      const _preClamp = st[angKey];
      st[angKey] = this._clampElevToClear(def, st.trainYaw, st[angKey] * 180 / Math.PI) * Math.PI / 180;
      // v1.9.13: if the clamp moved the pose, the turret is parked on
      // the envelope edge — kill the elevation velocity into it so
      // inertia cannot build up pressure against the gun rule.
      if (def.kind === 'hb' && Math.abs(st[angKey] - _preClamp) > 1e-6) def._elevVel = 0;
      if (def.train) def.train.rotation.y = def.homeYaw - st.trainYaw;
      if (def.elevGroup) def.elevGroup.rotation.x = def.elevSign * st[angKey];
      // Recoil slide (visual, driven from the system state): the
      // ventral mount slides its breech block; a battleship turret
      // slides its whole elevation group back along the barrel axis.
      if (def.slide) def.slide.position.z = st.recoil * 1.2;
      else if (def.kind === 'hb' && def.elevGroup) def.elevGroup.position.z = def.recoilZ * st.recoil * HB_RECOIL_SLIDE;
      // v1.7.7: charge-up glow — over the last 2 s before the next gun
      // fires (target acquired, in arc, turret nearly on), the glowing
      // rails brighten toward white and the muzzle glow swells. Purely
      // visual: the fire itself, its timing and its damage are unchanged.
      // A gun that never fires (no target, out of arc, deck wrecked) never
      // charges, so the glow is an honest tell that a shot is coming.
      let charge = 0;
      const nextReload = def.kind === 'ventral' ? Math.min(this.reloadT[0], this.reloadT[1]) : def.reloadT[0];
      // v1.9.2 item 4: a held railgun never charges — the glow is the
      // honest tell that a shot is coming, and no shot is coming while
      // the wing is alive. (BB turrets are never held, so theirs is
      // unaffected.)
      if (this.gunsLive && this.target && !this._railgunHeld()) {
        const onTarget = Math.abs(angDiff(wantYaw, st.trainYaw)) < TURRET_AIM_TOL * 2
          && Math.abs(wantElev - st[angKey]) < TURRET_AIM_TOL * 2;
        const tgtBE = this._bearingElevLocal(this.target.x, this.target.y, this.target.z, def.pivot);
        const chargeT = def.kind === 'hb' ? HB_CHARGE_T : 2; // v1.9.13: longer, readable HB charge build
        if (nextReload > 0 && nextReload < chargeT && onTarget && this._inArc(tgtBE.bearing, tgtBE.elev, def)) {
          charge = 1 - nextReload / chargeT;
        }
      }
      if (def.kind === 'ventral') this.charge = charge; else def.charge = charge;
      this._applyCharge(def, charge);
      // v1.9.13: near full charge the rails start to spit — a few
      // arc sparks off the muzzles in the last second before the
      // salvo. Pool-guarded, ~6 particles per salvo total.
      // v1.9.14: sparks ramp with the phased charge (from half
      // charge, rate rising to ~19/s at full), pool-guarded.
      if (def.kind === 'hb' && charge > 0.5 && ctx.vfx && ctx.vfx.liveParticles() < 1200 &&
          Math.random() < dt * (4 + 30 * (charge - 0.5)) && def.muzzles && def.muzzles.length) {
        const gi = (Math.random() * def.muzzles.length) | 0;
        // v1.9.14 beam rule: sparks spawn at the muzzle EXIT with
        // an outward velocity bias, never inside the barrel.
        const wp = this._muzzleExitWorld(def, gi, _v);
        const bd = this._barrelDirWorld(def, _v2);
        const col = this.carrier.side === 'enemy' ? [1, 0.35, 0.25] : [0.4, 1, 0.55];
        ctx.vfx.spawnParticle(wp.x, wp.y, wp.z,
          (this.carrier.vx || 0) + bd.x * 10 + (Math.random() - 0.5) * 10, (this.carrier.vy || 0) + bd.y * 10 + (Math.random() - 0.5) * 10, (this.carrier.vz || 0) + bd.z * 10 + (Math.random() - 0.5) * 10,
          0.32, col[0], col[1], col[2], 0); // v1.9.14.1: sparks ride the ship (were left astern as specks)
      }
    }
    // v1.9.0: a volley in flight completes even if the deck is wrecked
    // mid-volley — the pods are not the deck. Drained before the
    // gunsLive return below, which gates new fire only.
    // v1.9.13: pre-launch venting — in the last ~0.35 s before each
    // volley rocket leaves, its cell vents gas (the tell that a
    // launch is coming, at the correct pod). Once per rocket.
    if (this.rocketQueue.length) {
      const nxt = this.rocketQueue[0];
      if (!nxt.vented && G.time >= nxt.at - 0.35 && ctx.vfx && ctx.vfx.liveSprites() < 300) {
        nxt.vented = true;
        const pod = c.mslPods && c.mslPods[nxt.podIdx];
        if (pod) {
          const wp = c.localPoint(pod.x, pod.y, pod.z);
          for (let i = 0; i < 3; i++) {
            const s = ctx.vfx.spawnSprite(wp.x + (Math.random() - 0.5) * 3, wp.y + 1, wp.z + (Math.random() - 0.5) * 3,
              1.4, 7, 6, 0.7, 0xd8dde2, 0.42, false, 'smoke');
            s.vy = 5 + Math.random() * 3;
            s.vx = (Math.random() - 0.5) * 4; s.vz = (Math.random() - 0.5) * 4;
          }
        }
      }
    }
    while (this.rocketQueue.length && G.time >= this.rocketQueue[0].at) {
      const entry = this.rocketQueue.shift();
      if (entry.target && entry.target.alive) this._launchVolleyRocket(entry, ctx, G);
    }
    if (!this.gunsLive) return; // deck wrecked — railguns silent (spec §1.2)
    // Fire when the turret is actually on target, in arc, in range —
    // and the target is still alive (v1.7.2: never shoot a falling ship).
    // v1.9.2 item 4: a helicarrier whose air wing is still alive does
    // NOT fire — the shot is suppressed here, at the single fire
    // decision, and counted (rising edge) in railgunHeldShots. The
    // heavy rocket below is NOT gated. BB turrets are never held.
    if (this.target) {
      const tgt = this.target;
      const range = Math.hypot(tgt.x - c.x, tgt.y - c.y, tgt.z - c.z);
      if (tgt.alive && range <= RAILGUN_RANGE) {
        const held = this._railgunHeld();
        let wouldFire = false; // a ready, aimed, in-arc gun suppressed by the hold
        for (const def of this.turrets) {
          if (this._turretDead(def)) continue;
          const st = def.kind === 'ventral' ? this : def;
          const angKey = def.kind === 'ventral' ? 'elev' : 'elevAng';
          // v1.9.6: on-target against the per-turret lead aim, and the
          // arc check against the same turret's local-frame bearing to
          // the target's CURRENT position (pivot-relative, as in
          // _fireControl and the per-frame re-check).
          let wantYaw = 0, wantElev = 0;
          if (aimX !== null) {
            const be = this._bearingElevLocal(aimX, aimY, aimZ, def.pivot);
            wantYaw = be.bearing;
            wantElev = be.elev;
          }
          const onTarget = Math.abs(angDiff(wantYaw, st.trainYaw)) < TURRET_AIM_TOL
            && Math.abs(wantElev - st[angKey]) < TURRET_AIM_TOL;
          const beNow = this._bearingElevLocal(tgt.x, tgt.y, tgt.z, def.pivot);
          if (!onTarget || !this._inArc(beNow.bearing, beNow.elev, def)) continue;
          if (def.kind === 'ventral') {
            for (let i = 0; i < 2; i++) {
              if (this.reloadT[i] <= 0) {
                if (held) wouldFire = true;
                else this._fireGun(def, i, ctx);
                break;
              }
            }
          } else if (def.reloadT[0] <= 0) {
            // 3-barrel salvo: all three barrels fire together, one
            // reload. v1.9.14 beam rule: prepare+validate every
            // barrel's exact line first — one blocked barrel holds
            // the whole salvo (reload unconsumed), never a partial
            // salvo and never a beam through the own ship.
            if (held) wouldFire = true;
            else {
              const shots = [];
              for (let b = 0; b < def.barrels; b++) shots.push(this._prepareShot(def, b));
              if (shots.every(s => s)) for (let b = 0; b < def.barrels; b++) this._fireGun(def, b, ctx, shots[b]);
            }
          }
        }
        // Rising edge only: a held gun stays ready frame after frame,
        // so per-frame counting would inflate suppressed shots.
        if (wouldFire && !this._heldReady) this.railgunHeldShots++;
        this._heldReady = wouldFire;
      } else {
        this._heldReady = false;
      }
    } else {
      this._heldReady = false;
    }
    // Rocket: same fire control, no arc (VLS fires over the stern), range only —
    // and the same live-target rule (v1.7.2: never shoot a falling ship).
    if (this.rocketT <= 0 && this.rocketTarget && this.rocketTarget.alive) {
      const rt = this.rocketTarget;
      const range = Math.hypot(rt.x - c.x, rt.y - c.y, rt.z - c.z);
      if (range <= ROCKET_RANGE) this._launchRocket(ctx, G);
    }
  }
}
