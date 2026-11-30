// js/railgun.js — v1.7.0 bow railguns + heavy rockets (spec v17-design.md §1).
// One RailgunSystem per carrier, automatically controlled and fired by the
// ship — player and AI alike, identical constants, identical scoring,
// identical reloads (symmetry rule, spec §1.5). No player aiming, no
// firing button. Railgun slugs are fast direct fire vs enemy carriers
// only (never jets); heavy rockets are slow lofted area-effect strikes,
// interceptable ordnance in G.missiles (same AD path as ASMs).
// RailgunSystem imports THREE only — carrier.js importing this module is
// cycle-safe. The system is constructed per carrier in game.js startGame
// and updated from stepSim with (dt, ctx, G).
import * as THREE from 'three';

// ---- Frozen constants (D1/D2/D3: Nicholas's calls) ----
export const RAILGUN_RANGE = 3500;      // m
export const RAILGUN_MUZZLE_V = 1800;   // m/s, straight-line (no drop)
export const RAILGUN_DMG = 40;          // per hit (D1: SAM-equivalent)
export const RAILGUN_RELOAD = 8;        // s per gun, alternating
export const RAILGUN_PROX_FUSE = 15;    // m
export const RAILGUN_ARC = 100;         // deg off the bow (half-angle)
export const RAILGUN_ELEV_MIN = -75;    // deg
export const RAILGUN_ELEV_MAX = 75;     // deg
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

function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
function angDiff(a, b) {
  let d = a - b;
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d < -Math.PI) d += 2 * Math.PI;
  return d;
}

// ---- RailgunSlug: fast straight-line projectile, no mesh (tracer only) ----
export class RailgunSlug {
  constructor(from, dir, carrierVel, target, ctx) {
    this.x = from.x; this.y = from.y; this.z = from.z;
    this.px = from.x; this.py = from.y; this.pz = from.z;
    this.vx = dir.x * RAILGUN_MUZZLE_V + (carrierVel.x || 0);
    this.vy = dir.y * RAILGUN_MUZZLE_V + (carrierVel.y || 0);
    this.vz = dir.z * RAILGUN_MUZZLE_V + (carrierVel.z || 0);
    this.target = target;
    this.ctx = ctx;
    this.alive = true;
    this.t = 0;
    this.minDist = Infinity; // closest approach to the target (miss distance)
  }
  // Hit test vs the target's local box (+ prox fuse margins), sampled
  // along the step so a 90 m substep cannot tunnel through the 68 m beam.
  _hitAt(x, y, z) {
    const tgt = this.target;
    if (!tgt || !tgt.alive) return false;
    const l = tgt.localFromWorld(x, z);
    const dy = y - tgt.y;
    if (Math.abs(l.lx) > 34 + RAILGUN_PROX_FUSE) return false;
    if (Math.abs(l.lz) > 166 + RAILGUN_PROX_FUSE) return false;
    if (Math.abs(dy) > 20 + RAILGUN_PROX_FUSE) return false;
    return { lx: clamp(l.lx, -34, 34), lz: clamp(l.lz, -166, 166) };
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
    const stepLen = Math.hypot(this.x - this.px, this.y - this.py, this.z - this.pz);
    const n = Math.max(1, Math.ceil(stepLen / 15));
    for (let i = 1; i <= n; i++) {
      const f = i / n;
      const hit = this._hitAt(
        this.px + (this.x - this.px) * f,
        this.py + (this.y - this.py) * f,
        this.pz + (this.z - this.pz) * f);
      if (hit) {
        // Same damage call bombs use (jets.js): resolves to a zone by
        // deck position. fromAbove=false: a railgun slug is flat-
        // trajectory direct fire, not plunging fire. (fromAbove=true
        // forced 35% of hits onto the deck regardless of aim point and
        // wrecked the flight deck in ~7 shots, silencing the guns AND
        // the air wing — verified by v17-gundiag: deck 1.0→0.12 in
        // 25 game-s.) The zone resolves from the AIM point
        // (slug.aimLx/aimLz), not the entry point — _hitAt returns the
        // bow face for a dead-ahead shot.
        this._hit = true;
        this.target.damage(RAILGUN_DMG, this.aimLx ?? hit.lx, this.aimLz ?? hit.lz, false, this.ctx);
        if (this.ctx.vfx) this.ctx.vfx.burst(this.x, this.y, this.z, 12, [1, 0.8, 0.4], 6, 3);
        this.alive = false;
        return;
      }
    }
    if (this.t > RAILGUN_RANGE / RAILGUN_MUZZLE_V + 0.5) this.alive = false;
  }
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
    // Fixed ±40 m aim error at launch (area weapon, doesn't need precision).
    this.aimErrX = (Math.random() - 0.5) * 80;
    this.aimErrZ = (Math.random() - 0.5) * 80;
  }
  // Intercepted by CIWS/SAM — air burst, no deck damage (AntiShipMissile
  // splash() is a sea geyser; a rocket dies in the air, so burst instead).
  splash() {
    if (!this.alive) return;
    this.alive = false;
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
    if (ctx.vfx) {
      ctx.vfx.burst(this.x, this.y, this.z, 40, [1, 0.6, 0.2], 10, 6);
      ctx.vfx.spawnSprite(this.x, this.y, this.z, 0.8, 26, 26, 2, 0xff8c2e, 0.9);
    }
    if (ctx.audio) ctx.audio.boom(true);
    if (ctx.noteDetonation) ctx.noteDetonation(this.x, this.y, this.z, 'rocket');
    if (!tgt || !tgt.alive) { this.alive = false; return; }
    const l = tgt.localFromWorld(this.x, this.z);
    const bx = clamp(l.lx, -34, 34), bz = clamp(l.lz, -166, 166);
    const blastKey = `rocket:${this.id}`;
    const hits = [];
    for (const a of ZONE_ANCHORS) {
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
    if (!tgt || tgt.state === 'gone' || tgt.state === 'rested') { this.alive = false; return; }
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
    this.trailT -= dt;
    if (this.trailT <= 0) {
      this.trailT = 0.15; // ~10 live trail particles (1.5 s life)
      if (this.ctx.vfx && this.ctx.vfx.liveParticles() < 1200) {
        this.ctx.vfx.spawnParticle(this.x, this.y, this.z, 0, 0, 0, 1.5, 1, 0.85, 0.6, 0);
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
    }
  }
}

// ---- RailgunSystem: fire control + turret + projectiles, per carrier ----
export class RailgunSystem {
  constructor(carrier) {
    this.carrier = carrier;
    // Alternating reloads: gun 0 ready at once, gun 1 four seconds later.
    this.reloadT = [0, RAILGUN_RELOAD / 2];
    this.rocketT = 20; // first rocket 20 s in (not at t=0)
    this.fcT = 0;
    this.target = null;        // railgun target (live enemy carrier)
    this.rocketTarget = null;  // rocket target (live enemy carrier)
    this.slugs = [];
    this.trainYaw = 0;   // turret train, local rad (0 = bow)
    this.elev = 0;       // barrel elevation, local rad
    this.recoil = 0;     // 0..1 slide-back amount, eases to 0
    this.shotsFired = 0;
    this.rocketsFired = 0;
    this.blasts = 0;     // rockets that detonated (probe accounting)
    this.intercepted = 0; // rockets killed by CIWS/SAM before detonating
    this.lastBlast = null; // {target, bx, bz, hits:[{zone, d, dmg}]}
    this.hits = 0;       // slugs that hit (probe accounting)
    this.missDistances = []; // closest approach (m) of each slug that missed
  }
  get gunsLive() {
    const c = this.carrier;
    return c.alive && c.deckFactor >= 0.3;
  }
  // HUD status line (Air Ops): 'READY' / seconds to next gun / rocket timer.
  status() {
    const nextGun = Math.min(this.reloadT[0], this.reloadT[1]);
    return {
      railgun: !this.gunsLive ? 'SILENT' : (nextGun <= 0 ? 'READY' : Math.ceil(nextGun) + 's'),
      rocket: this.rocketT <= 0 ? 'READY' : Math.ceil(this.rocketT) + 's',
    };
  }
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
  _inArc(bearing, elev) {
    return Math.abs(bearing) <= (RAILGUN_ARC * Math.PI / 180)
      && elev >= (RAILGUN_ELEV_MIN * Math.PI / 180)
      && elev <= (RAILGUN_ELEV_MAX * Math.PI / 180);
  }
  _fireControl(G) {
    const c = this.carrier;
    const foes = this._candidates(G);
    this.target = null;
    this.rocketTarget = null;
    if (!foes.length) return;
    const focus = this._focusTarget(G);
    // Railgun target: score each live foe (spec §1.5).
    let best = null, bestScore = -Infinity;
    for (const t of foes) {
      const range = Math.hypot(t.x - c.x, t.y - c.y, t.z - c.z);
      if (range > RAILGUN_RANGE) continue;
      const { bearing, elev } = this._bearingElevTo(t.x, t.y, t.z);
      const inArc = this._inArc(bearing, elev);
      let score = 0;
      if (focus === t) score += 20;
      if (inArc) score += 30;
      score += 10;
      score -= range / 100;
      // Spread fire: -15 if another friendly gun already targets her.
      const taken = G.allCarriers.some(o =>
        o !== c && o.side === c.side && o.guns && o.guns.target === t);
      if (taken) score -= 15;
      if (score > bestScore) { bestScore = score; best = { t, range, inArc }; }
    }
    // A target out of arc still scores (the ship may turn to bring the
    // guns to bear) — but fire only happens in arc (see update()).
    if (best) this.target = best.t;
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
  _muzzleWorld(gunIdx, out) {
    const c = this.carrier;
    const tur = c.turret;
    if (tur && tur.muzzles && tur.muzzles[gunIdx]) {
      return tur.muzzles[gunIdx].getWorldPosition(out || new THREE.Vector3());
    }
    // Fallback: bow deck point (turret geometry not built — probes).
    return c.deckPoint(gunIdx === 0 ? -1.6 : 1.6, -150);
  }
  _fireGun(gunIdx, ctx) {
    const c = this.carrier;
    const tgt = this.target;
    if (!tgt) return;
    const range = Math.hypot(tgt.x - c.x, tgt.y - c.y, tgt.z - c.z);
    const tof = range / RAILGUN_MUZZLE_V;
    // Lead-predicted aim (SAM 0.3 s lead, generalised to time-of-flight).
    let ax = tgt.x + (tgt.vx || 0) * tof;
    const ay = tgt.y + (tgt.vy || 0) * tof;
    let az = tgt.z + (tgt.vz || 0) * tof;
    // v1.7.0: aim dispersion — a mount that always hit the exact centre
    // would put every 40-damage slug into the reactor (150 HP) and kill
    // a carrier in 4 hits (~16 s, verified by v17-gundiag: both carriers
    // 'gone' at 3 hits each). A real mount has dispersion; spread the
    // aim ±25 m across the beam and ±120 m along the hull (in the
    // target's local frame, via its group quaternion) so hits land
    // across zones — reactor ~1/3, bridge/magazine/engines/deck the
    // rest — while staying on the hull (beam ±34 m, length ±166 m).
    // The lead prediction is unchanged; the dispersion only spreads
    // WHERE on the hull the slug lands, not whether it hits.
    _v.set((Math.random() - 0.5) * 50, 0, (Math.random() - 0.5) * 240).applyQuaternion(tgt.group.quaternion);
    ax += _v.x; az += _v.z;
    // The damage zone resolves from the AIM point (the dispersed point
    // on the hull), not the entry point: _hitAt returns the first sample
    // inside the box, which for a dead-ahead shot is the bow face
    // (lz≈−166 → magazine), so resolving from it put every slug into
    // the magazine (120 HP) and killed a carrier in 3 hits — the
    // dispersion above changed nothing. The slug flies straight to the
    // aim point, so the aim point is where it lands.
    const aimL = tgt.localFromWorld(ax, az);
    const aimLx = clamp(aimL.lx, -34, 34), aimLz = clamp(aimL.lz, -166, 166);
    const muzzle = this._muzzleWorld(gunIdx, _v);
    const dx = ax - muzzle.x, dy = ay - muzzle.y, dz = az - muzzle.z;
    const dl = Math.hypot(dx, dy, dz) || 1;
    const dir = _v2.set(dx / dl, dy / dl, dz / dl);
    const slug = new RailgunSlug(
      { x: muzzle.x, y: muzzle.y, z: muzzle.z },
      { x: dir.x, y: dir.y, z: dir.z },
      { x: c.vx || 0, y: c.vy || 0, z: c.vz || 0 },
      tgt, ctx);
    slug.aimLx = aimLx; slug.aimLz = aimLz; // damage zone (see above)
    this.slugs.push(slug);
    this.reloadT[gunIdx] = RAILGUN_RELOAD;
    this.shotsFired++;
    this.recoil = 1;
    // Muzzle flash + tracer (≤8 particles, 0.25 s life, 3× CIWS speed).
    if (ctx.vfx && ctx.vfx.liveParticles() < 1200) {
      ctx.vfx.burst(muzzle.x, muzzle.y, muzzle.z, 10, [1, 0.8, 0.4], 6, 2);
      ctx.vfx.spawnSprite(muzzle.x, muzzle.y, muzzle.z, 0.25, 12, 12, 1, 0xffa040, 0.9);
      for (let i = 0; i < 8; i++) {
        const f = 0.05 + Math.random() * 0.1;
        ctx.vfx.spawnParticle(
          muzzle.x + dir.x * 90 * f, muzzle.y + dir.y * 90 * f, muzzle.z + dir.z * 90 * f,
          dir.x * 900, dir.y * 900, dir.z * 900, 0.25, 1, 0.85, 0.5, 0);
      }
    }
    if (ctx.audio && ctx.audio.railgun) ctx.audio.railgun();
  }
  _launchRocket(ctx, G) {
    const c = this.carrier;
    const tgt = this.rocketTarget;
    if (!tgt) return;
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
  update(dt, ctx, G) {
    const c = this.carrier;
    // Slugs integrate first: a fired slug keeps flying even if its
    // carrier dies mid-flight (same rule as the rocket).
    for (const s of this.slugs) {
      const wasAlive = s.alive;
      s.update(dt);
      if (wasAlive && !s.alive && s._hit) this.hits++;
      // A slug that dies without hitting: record its closest approach
      // (miss distance) for the spec §1.7 hit-rate gate.
      if (wasAlive && !s.alive && !s._hit && isFinite(s.minDist)) this.missDistances.push(s.minDist);
    }
    this.slugs = this.slugs.filter(s => s.alive);
    if (!c.alive) return;
    for (let i = 0; i < 2; i++) this.reloadT[i] -= dt;
    this.rocketT -= dt;
    this.recoil = Math.max(0, this.recoil - dt * 2.5);
    // Turret recoil slide (visual, driven from the system state).
    if (c.turret && c.turret.slide) c.turret.slide.position.z = this.recoil * 1.2;
    this.fcT -= dt;
    if (this.fcT <= 0) {
      this.fcT = FC_TICK;
      this._fireControl(G);
    }
    // Train the turret toward the railgun target (or the bow when idle).
    let wantYaw = 0, wantElev = 0;
    if (this.target) {
      const range = Math.hypot(this.target.x - c.x, this.target.y - c.y, this.target.z - c.z);
      const tof = range / RAILGUN_MUZZLE_V;
      const ax = this.target.x + (this.target.vx || 0) * tof;
      const ay = this.target.y + (this.target.vy || 0) * tof;
      const az = this.target.z + (this.target.vz || 0) * tof;
      const { bearing, elev } = this._bearingElevTo(ax, ay, az);
      wantYaw = bearing;
      wantElev = elev;
    }
    const yawStep = TURRET_SLEW_YAW * dt;
    this.trainYaw += clamp(angDiff(wantYaw, this.trainYaw), -yawStep, yawStep);
    const elevStep = TURRET_SLEW_ELEV * dt;
    this.elev += clamp(wantElev - this.elev, -elevStep, elevStep);
    this.elev = clamp(this.elev, RAILGUN_ELEV_MIN * Math.PI / 180, RAILGUN_ELEV_MAX * Math.PI / 180);
    if (c.turret) {
      if (c.turret.train) c.turret.train.rotation.y = -this.trainYaw;
      if (c.turret.elev) c.turret.elev.rotation.x = this.elev;
    }
    if (!this.gunsLive) return; // deck wrecked — railguns silent (spec §1.2)
    // Fire when the turret is actually on target, in arc, in range.
    if (this.target) {
      const tgt = this.target;
      const range = Math.hypot(tgt.x - c.x, tgt.y - c.y, tgt.z - c.z);
      const { bearing, elev } = this._bearingElevTo(tgt.x, tgt.y, tgt.z);
      const onTarget = Math.abs(angDiff(wantYaw, this.trainYaw)) < TURRET_AIM_TOL
        && Math.abs(wantElev - this.elev) < TURRET_AIM_TOL;
      if (range <= RAILGUN_RANGE && this._inArc(bearing, elev) && onTarget) {
        for (let i = 0; i < 2; i++) {
          if (this.reloadT[i] <= 0) { this._fireGun(i, ctx); break; }
        }
      }
    }
    // Rocket: same fire control, no arc (VLS fires over the stern), range only.
    if (this.rocketT <= 0 && this.rocketTarget) {
      const rt = this.rocketTarget;
      const range = Math.hypot(rt.x - c.x, rt.y - c.y, rt.z - c.z);
      if (range <= ROCKET_RANGE) this._launchRocket(ctx, G);
    }
  }
}
