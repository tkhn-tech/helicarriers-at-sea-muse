// jets.js — air wings: steerJetTo flight model (Hurricane Fleet L5679-5832,
// converted to metric: 1 unit = 1 m), squadron state machine (L6513-7106),
// ASM + bomb attack, and the wingman-bomb fix.
//
// THE WINGMAN-BOMB BUG (REUSE_MAP §3f) and the fix, in full:
//   Hurricane had three compounding defects:
//   1. Frozen aim: the wingman's diveAimPt was computed ONCE at dive start
//      and never updated, while the target (up to 14 u/s) moved 70-140 m
//      during the dive. 2. Release-altitude mismatch: the wingman released
//      at sea+40 through the leader's dj<=45 gate — same 80 u/s 30 deg dive
//      from 10 higher travels ~60, not 45, so bombs landed ~15 long even
//      with perfect aim. 3. A 2 s hold that flew the wingman onto the target
//      (22 out) and overshot, forcing a long flat re-attack on stale aim.
//   The fix in this file:
//   * ONE release geometry for both jets, re-derived from AirBomb
//     ballistics: dive 190 m/s at 30 deg, release 60 m above the target
//     deck and 100 m out horizontally. Check: vy = -95 m/s; fall 60 m
//     takes t = (-95 + sqrt(95^2 + 4*4.905*60)) / 9.81 = 0.61 s;
//     horizontal travel = 190*cos(30 deg)*0.61 = 100.4 m. Release
//     distance == travel, so the bomb lands on the aim point.
//   * The dive aim is recomputed EVERY FRAME for both jets (leader and
//     wingman alike), with a 0.5 s target-velocity lead. Nothing is frozen.
//   * The stagger is time-only: the wingman enters the dive 1.5 s after
//     the leader, from the same geometry, at the same release gate
//     (horizDist <= 105, alt <= deckAlt+70, |roll| < 0.35). No altitude
//     offset, no separate gate.
//   * bombBallisticsProbe() below replays the exact release numbers
//     (20 drops per jet, moving target) — run it from ?probe=bombs or
//     the debug panel before trusting the dive.
import * as THREE from 'three';

// v1.6.0 perf: nav lights / blob shadows moved into the VFX external
// sprite batch (see _ensureNavLights) — NAV_TEX (pixel-identical to
// the VFX softTex) is gone with the per-jet sprites.
const _navV = new THREE.Vector3(); // nav-light local->world scratch

export const JET_CRUISE_SPEED = 140;
export const JET_ATTACK_SPEED = 170;
export const JET_CATAPULT_SPEED = 75;
export const JET_DIVE_SPEED = 190;
export const JET_TRAP_SPEED = 72; // v1.7.0 B5: was 65 (D4, probe-gated)
export const JET_STALL_SPEED = 65;   // ~126 kt
export const JET_RECOVER_SPEED = 78;
export const JET_MIN_ALT = 15;       // above the sea
export const JET_MAX_ALT = 5500;  // v1.6.7: was 1200 — the carrier ceiling
// is 5000 m, so jets must be able to climb to a 5000 m deck (CAP patrol
// is deck+250) and trap back onto it. The old 1200 m clamp pinned jets
// 3800 m below a 5000 m deck: CAP orbited below its carrier and trap
// never completed (jets stayed in rtb forever — v167-ceil-jets probe).
// Jets only climb when their aim is high, so low-deck behaviour is
// unchanged; SAM/CIWS ranges are horizontal-only, so air-defence
// exposure does not change either.
export const BOMB_RELEASE_ALT = 60;  // m above target deck at release
export const BOMB_RELEASE_DIST = 100; // m horizontal from target at release
export const BOMB_DMG = 30;
export const MISSILE_SPEED = 260;
export const MISSILE_DMG = 25;
export const AIR_WING_TOTAL = 12;

// v1.4.0 (item 5) CAP — combat air patrol. A standing defensive fighter
// patrol over the fleet: CAP flights orbit a station above the home
// carrier and, when an inbound enemy strike flight closes, fly a pure-
// pursuit intercept and make close-range gun passes against it. The
// engagement model is deliberately NOT the dogfighting kit (proposal 1,
// not chosen): no intercept/engage FSM, no skill table, no lead
// pursuit (the CAP jet steers at the attacker's CURRENT position
// through the existing steerJetTo), no missiles, no flares. One hit
// roll per pass opportunity (fixed probability, fixed refractory
// interval while in range, fixed ammo per sortie), damage through the
// existing jet zone model, and the enemy side answers with the
// existing SAM-evasion break (defensiveT) plus a harassment abort —
// a hit in the dive forces an immediate pullout, two hits abort the
// sortie. CAP is disruption + attrition, not a kill machine: one
// 20-dmg gun hit cannot kill a jet on its own (wing 24 / engine 30
// after zone mults, vs 80/90 HP), it takes AD damage stacked on top.
export const CAP_PATROL_ALT = 250;       // m above the home deck
export const CAP_PATROL_RADIUS = 450;    // m aim-point orbit radius around the station — the flown orbit runs tighter (~350 m) because the jet cuts the corner chasing a moving aim point at cruise speed; 450 aims the flown orbit at ~350 m (measured in the v14-cap patrol probe: aim 350 flew 274, aim 450 flies ~350)
export const CAP_PATROL_STATION = 500;   // m from the home carrier toward the threat
export const CAP_TRIGGER_RANGE = 1600;   // m from a live own-side carrier — inbound flight counts
export const CAP_BREAKOFF_RANGE = 2200;  // m chase limit from the nearest own-side carrier
export const CAP_GUN_RANGE = 250;        // m — a pass is a firing opportunity inside this
export const CAP_BOUNCE_RANGE = 400;     // m — an attacker inside this jinks (defensive break)
export const CAP_GUN_HIT_P = 0.35;       // fixed probability per gun pass, both sides alike
export const CAP_GUN_DMG = 20;           // per hit, through damageZone (zone mults apply)
export const CAP_GUN_REFRACTORY_S = 2.5; // s between passes while holding firing position
export const CAP_GUN_AMMO = 4;           // gun passes per jet per CAP sortie
export const CAP_PATROL_ENDURANCE_S = 240; // s on station before RTB for relief

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * t;

// steerJetTo — Hurricane Arrive steering, metric numbers. Mutates jet.
// jet fields: x,y,z,vx,vy,vz,heading,pitch,roll,speed,stalled,turnSide.
export function steerJetTo(jet, aim, slowingR, maxSpeed, dt, opts = {}) {
  const dx = aim.x - jet.x, dy = aim.y - jet.y, dz = aim.z - jet.z;
  const d = Math.hypot(dx, dy, dz) || 0.001;
  const ux = dx / d, uy = dy / d, uz = dz / d;
  jet.speed = Math.hypot(jet.vx, jet.vy, jet.vz);
  // v1.3.0 zone effects (B): damaged engines cut speed/turn, a lost
  // wing cuts lift — applied here so every steering path feels them.
  const speedMul = jet.speedMul !== undefined ? jet.speedMul : 1;
  const turnMul = jet.turnMul !== undefined ? jet.turnMul : 1;
  if (!jet.stalled && jet.speed < JET_STALL_SPEED) { jet.stalled = true; jet.stallSide = Math.random() < 0.5 ? 1 : -1; }
  if (jet.stalled && jet.speed > JET_RECOVER_SPEED) jet.stalled = false;
  let tx = ux, ty = uy, tz = uz;
  // v1.5.0 M1: induced-drag deceleration (m/s^2), computed in the
  // non-stalled branch below and applied after the accel steps.
  let _indDecel = 0;
  // v1.3.0 SAM evasion (Hurricane v11.45 F5): while the defensive timer
  // runs the jet breaks 90 deg to its evasion side — the aim vector is
  // rotated, so the jet actually turns into the SAM (v1.5.0 M5, Hurricane
  // L6225: break INTO the threat), not just banks.
  if (jet.defensiveT > 0 && !jet.stalled) {
    const s = jet.defSide || 1;
    const rx = Math.cos(jet.heading), rz = Math.sin(jet.heading);
    tx = rx * s; ty = 0; tz = rz * s;
  }
  let sp = maxSpeed * Math.min(1, d / slowingR) * speedMul;
  if (jet.stalled) {
    // Dive ~34 deg, gain speed by falling, mushy controls.
    const fx = Math.sin(jet.heading), fz = -Math.cos(jet.heading);
    tx = fx; ty = -0.55; tz = fz;
    // v1.7.0 B2 (follow-up): the dive aim MUST be unit — the lateral
    // step below assumes a unit (tx,ty,tz), and the unnormalised
    // (fx,-0.55,fz) (|t| = 1.14) corrupted the perpendicular-velocity
    // removal, injecting ~30 m/s in two steps so a stalled jet
    // "recovered" in 0.1 s without falling (probe: minY 296.2 from 300).
    // Normalised, the stall is a real dive recovery: speed builds
    // through the vertical channel toward wantVy ≈ -72 m/s.
    const _tl = Math.hypot(tx, ty, tz) || 1; tx /= _tl; ty /= _tl; tz /= _tl;
    sp = 150; // v1.7.0 B2: dive toward dive speed — wantVy = ty*sp ≈ -72,
    // so the jet gains speed by falling and recovers past 78 m/s instead
    // of the vertical accel fighting the fall at wantVy 0.
  } else {
    // Aim-behind override: turn instead of decelerating through zero.
    const vLen = Math.max(1, jet.speed);
    const dot = (jet.vx * ux + jet.vy * uy + jet.vz * uz) / vLen;
    if (dot < 0 && !opts.noTurnAround) {
      const side = jet.turnSide || 1;
      const rx = Math.cos(jet.heading), rz = Math.sin(jet.heading);
      tx = rx * side; ty = 0; tz = rz * side;
    }
    // v1.5.0 M1 — energy honesty (Pandora §0: F/A-18 k = 1/(pi*e*AR)
    // ~= 0.10, AR 3.99, e ~0.8). The old bank bleed was a small
    // target-speed trim; the induced-drag bleed is a real deceleration:
    // n = 1/cos(roll) (4 g in pullout), CL = n*W/(q*S) capped at the
    // Hornet CLmax 1.6, D_ind = q*S*k*CL^2, decel = D/m. At 140 m/s a
    // 60-deg bank (n=2) bleeds ~1.4 m/s^2 and a 75-deg bank ~5 m/s^2;
    // level flight (n=1) bleeds ~0.4 m/s^2, inside the thrust margin,
    // so cruise speed is unaffected. Sustained-turn check at 140 m/s:
    // CLmax caps n at ~4.5 g, omega ~17.6 deg/s (Pandora §0: 19.2 deg/s
    // at 400 kt SL). Applied as a velocity decay after the accel steps
    // so it is dt-correct and cannot fight the 80 m/s floor (below).
    // The dive accelerates under gravity: diveGain accumulates
    // g*(-ty) while diving (capped +25 m/s) and raises the commanded
    // dive speed, so a 30-deg dive ends ~207 m/s, not pinned at 190.
    const _V = Math.max(1, jet.speed);
    const _q = 0.5 * 1.225 * _V * _V;
    const _n = opts.pullout ? 4 : Math.min(3.9, 1 / Math.max(0.25, Math.cos(jet.roll)));
    const _CL = Math.min(1.6, _n * 198574 / (_q * 46.5));
    _indDecel = _q * 46.5 * 0.10 * _CL * _CL / 20242;
    if (opts.dive && !jet.stalled) {
      jet._diveGain = Math.min(25, (jet._diveGain || 0) + 9.81 * Math.max(0, -ty) * dt);
    } else jet._diveGain = 0;
    if (opts.dive && !jet.stalled) sp = Math.max(sp, JET_DIVE_SPEED + (jet._diveGain || 0));
    sp = Math.max(80, sp); // commanded floor (not stalled)
  }
  // v1.7.0 B1: two-loop coordinated-turn steering (Pandora
  // AircraftAIController): the outer loop turns the heading error into a
  // commanded turn rate, the inner loop banks for it. omegaSm is now the
  // SMOOTHED COMMANDED rate (not the measured rate) — the rollT line
  // below banks for it unchanged. opts.bankCap caps the bank; patrol
  // leaves the 75 deg default (spec's 30 deg cap cannot hold a ~350 m
  // orbit at 140 m/s — see the CAP bank-cap deviation note).
  const _bankCap = (opts.bankCap !== undefined ? opts.bankCap : 75) * Math.PI / 180;
  const _desH = Math.atan2(tx, -tz);
  let _headErr = _desH - jet.heading;
  _headErr = ((_headErr + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
  const _V1 = Math.max(1, jet.speed);
  const _omegaMax = 9.81 * Math.tan(_bankCap) / _V1;
  const _omegaDes = clamp(_headErr / 1.5, -_omegaMax, _omegaMax);
  jet.omegaSm = (jet.omegaSm || 0) + (clamp(_omegaDes, -1.5, 1.5) - (jet.omegaSm || 0)) * Math.min(1, dt * 6);
  // Longitudinal accel toward desired speed along aim — v1.5.0 M1:
  // 50 -> 18 m/s^2 (Hurricane's measured real-Hornet value, 10-15 in
  // its units; 18 m/s^2 here). Near-instant before; now a jet takes
  // ~3.3 s to add 60 m/s, so climbs and turn exits cost real time.
  const curAlong = jet.vx * tx + jet.vy * ty + jet.vz * tz;
  const accel = jet.stalled ? 0 : 18 * Math.pow(Math.exp(-jet.y / 8500), 0.7); // v1.7.0 B3: thrust lapse with altitude (rho/rho0 = exp(-y/8500)); x0.91 at 1200 m, x0.97 at 350 m
  let dAlong = clamp(sp - curAlong, -accel * dt, accel * dt);
  jet.vx += tx * dAlong; jet.vy += ty * dAlong; jet.vz += tz * dAlong;
  // Lateral (turn) accel — cap order: longitudinal first, then lateral.
  const latCap = (jet.stalled ? 15 : Math.max(10, _V1 * Math.abs(jet.omegaSm))) * turnMul; // v1.7.0 B1: lateral cap follows the commanded turn rate
  const pvx = jet.vx - tx * (jet.vx * tx + jet.vy * ty + jet.vz * tz);
  const pvy = jet.vy - ty * (jet.vx * tx + jet.vy * ty + jet.vz * tz);
  const pvz = jet.vz - tz * (jet.vx * tx + jet.vy * ty + jet.vz * tz);
  const pl = Math.hypot(pvx, pvy, pvz);
  if (pl > latCap * dt * 60 * 0.016) { /* scale below */ }
  const latMax = latCap * dt;
  if (pl > 0.001) {
    const k = Math.min(1, latMax / pl);
    jet.vx -= pvx * (1 - k); jet.vy -= pvy * (1 - k); jet.vz -= pvz * (1 - k);
  }
  // Vertical accel: pullout 4 g, dive pushover, else normal.
  const vAcc = jet.stalled ? 15 : opts.pullout ? 39 : opts.dive ? 60 : 35;
  const wantVy = ty * sp;
  jet.vy += clamp(wantVy - jet.vy, -vAcc * dt, vAcc * dt);
  // v1.5.0 M1: induced-drag velocity decay (from the roll/pullout load
  // factor above). Scales the velocity vector down by decel*dt — a
  // true energy loss, not a target trim. The 80 m/s floor below still
  // applies, so a jet can bleed to the floor but never through it.
  if (!jet.stalled) {
    const s0 = Math.hypot(jet.vx, jet.vy, jet.vz);
    if (s0 > 1) {
      const k = Math.max(0, 1 - _indDecel * dt / s0);
      jet.vx *= k; jet.vy *= k; jet.vz *= k;
    }
  } else {
    // v1.7.0 B2: stalled separation drag — a stalled wing bleeds ~2 m/s^2
    // (Pandora §0 separation drag), so the dive mushes instead of
    // accelerating cleanly.
    const s0 = Math.hypot(jet.vx, jet.vy, jet.vz);
    if (s0 > 1) {
      const k = Math.max(0, 1 - 2 * dt / s0);
      jet.vx *= k; jet.vy *= k; jet.vz *= k;
    }
  }
  // Actual-speed floor in flight states (v11.46/50 fix: 259 stall-sea
  // deaths -> 1). Never applied while stalled (stall recovers by falling).
  if (!jet.stalled && opts.flight) {
    const s = Math.hypot(jet.vx, jet.vy, jet.vz);
    if (s < 80 && s > 0.01) { const k = 80 / s; jet.vx *= k; jet.vy *= k; jet.vz *= k; }
  }
  jet.speed = Math.hypot(jet.vx, jet.vy, jet.vz);
  // Integrate
  jet.x += jet.vx * dt; jet.y += jet.vy * dt; jet.z += jet.vz * dt;
  // Altitude floor / ceiling (sea only; deck altitude handled by caller)
  const seaH = opts.seaH !== undefined ? opts.seaH : 0;
  if (!jet.stalled && jet.y < seaH + JET_MIN_ALT) { jet.y = seaH + JET_MIN_ALT; if (jet.vy < 0) jet.vy = 0; }
  if (jet.y > JET_MAX_ALT) { jet.y = JET_MAX_ALT; if (jet.vy > 0) jet.vy = 0; }
  // Attitude
  const vHeading = Math.atan2(jet.vx, -jet.vz);
  let dh = vHeading - jet.heading;
  dh = ((dh + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
  jet.heading += clamp(dh, -3 * dt, 3 * dt);
  // v1.5.0 M6: engine-out yaw moment (Pandora §5.6: thrust station at
  // y = +/-0.55 m gives T*y/I ~= 3.4 deg/s^2 = 0.059 rad/s^2).
  // jet.engineYaw is -1 (port engine dead) / +1 (starboard) / 0, set in
  // _syncZoneEffects. The drift rate grows at 0.059 rad/s^2 to a
  // +/-0.15 rad/s cap and rotates the velocity vector, so the jet
  // genuinely crabs toward the dead engine. Both engines dead is a
  // spin-out, so the drift only ever applies to a single-engine loss.
  if (!jet.stalled && jet.engineYaw) {
    jet.yawDrift = clamp((jet.yawDrift || 0) + jet.engineYaw * 0.059 * dt, -0.15, 0.15);
    const yd = jet.yawDrift * dt, c = Math.cos(yd), s = Math.sin(yd);
    const nvx = jet.vx * c - jet.vz * s, nvz = jet.vx * s + jet.vz * c;
    jet.vx = nvx; jet.vz = nvz;
    jet.heading += yd;
  } else if (jet.yawDrift) jet.yawDrift = 0;
  // v1.7.0 B1: the measured-omegaSm update is gone — omegaSm is now the
  // SMOOTHED COMMANDED rate (set above from the heading error). `dh` is
  // kept: the heading integration above uses it.
  let pitchT;
  if (jet.stalled) pitchT = -0.6;
  else pitchT = clamp(Math.asin(clamp(jet.vy / Math.max(jet.speed, 1), -1, 1)) + (opts.trap ? 0.14 : opts.attack ? 0 : 0.05), -1.05, 1.05);
  jet.pitch += clamp(pitchT - jet.pitch, -3 * dt, 3 * dt);
  let rollT;
  if (opts.pullout) rollT = 0;
  else if (opts.defensive) rollT = opts.defSide * 1.05;
  else if (jet.stalled) { jet._wobble = (jet._wobble || 0) + dt * 2.5; rollT = jet.stallSide * (0.5 + 0.25 * Math.sin(jet._wobble)); } // v1.7.0 B2: spin wobble in the stall
  else rollT = clamp(-Math.atan2(jet.speed * jet.omegaSm, 9.81), -1.31, 1.31);
  // v1.3.0: a damaged wing rolls the jet toward the dead side even in
  // level flight (roll bias), and SAM evasion is driven from the jet's
  // own defensive timer when the squadron did not pass opts.defensive.
  if (jet.rollBias) rollT += jet.rollBias;
  if (jet.defensiveT > 0 && !opts.pullout) rollT = (jet.defSide || 1) * 1.05;
  jet.roll += clamp(rollT - jet.roll, -3.8 * dt, 3.8 * dt);
}

// ---------------- Ordnance ----------------
export class AirBomb {
  constructor(x, y, z, vx, vy, vz, target, ctx, by) {
    this.x = x; this.y = y; this.z = z; this.vx = vx; this.vy = vy; this.vz = vz;
    this.target = target; this.ctx = ctx; this.alive = true; this.t = 0;
    this.by = by || null; // e.g. 'player/leader' — carried into bombStats.log for per-jet attribution
    // v1.9.2 (G3, Hurricane L6579-6585): a visible bomb body. The bomb
    // was invisible — only the splash/damage marked it. Procedural dark
    // bomb (sphere scaled long, nose along velocity), same shape as
    // Hurricane's; removed on resolve. Pure visual, ballistics untouched.
    this.group = null;
    if (ctx && ctx.scene) {
      const body = new THREE.Mesh(new THREE.SphereGeometry(0.7, 8, 6),
        new THREE.MeshStandardMaterial({ color: 0x2a2f33, metalness: 0.5, roughness: 0.5 }));
      body.scale.set(1, 1, 1.6);
      this.group = new THREE.Group();
      this.group.add(body);
      this.group.position.set(x, y, z);
      ctx.scene.add(this.group);
    }
  }
  remove() {
    if (this.group && this.ctx && this.ctx.scene) { this.ctx.scene.remove(this.group); this.group = null; }
    this.alive = false;
  }
  update(dt) {
    if (!this.alive) return;
    this.t += dt;
    this.vy -= 9.81 * dt; // AirBomb ballistics: g = 9.81 (Hurricane used 15 in game units)
    this.x += this.vx * dt; this.y += this.vy * dt; this.z += this.vz * dt;
    if (this.group) {
      this.group.position.set(this.x, this.y, this.z);
      this.group.lookAt(this.x + this.vx, this.y + this.vy, this.z + this.vz);
    }
    const tgt = this.target;
    if (!tgt || tgt.state === 'gone' || tgt.state === 'rested') { this.remove(); return; } // v1.6.0 Item 2: a floor wreck is dead too
    const deckY = tgt.deckTopY();
    const l0 = tgt.localFromWorld(this.x, this.z);
    // Only resolve a deck hit while the bomb is over/near the deck
    // footprint; a bomb passing beside the carrier keeps falling to the sea.
    if (this.y <= deckY + 5 && Math.abs(l0.lz) < 166 * 1.1 && Math.abs(l0.lx) < 34 * 1.5) {
      const l = l0;
      if (Math.abs(l.lz) < 166 * 0.95 && Math.abs(l.lx) < 34 * 1.2) {
        tgt.damage(BOMB_DMG, l.lx, l.lz, true, this.ctx);
        this.ctx.bombLog && this.ctx.bombLog(true, l.lz, l.lx, this.by); // along=lz (bow/stern), across=lx
      } else {
        const seaH = this.ctx.sea.waveHeight(this.x, this.z, this.ctx.time);
        this.ctx.vfx.splash(this.x, Math.max(seaH, deckY), this.z, 12);
        this.ctx.bombLog && this.ctx.bombLog(false, l.lz, l.lx, this.by);
      }
      this.remove(); return;
    }
    const seaH = this.ctx.sea.waveHeight(this.x, this.z, this.ctx.time);
    if (this.y <= seaH) {
      this.ctx.vfx.splash(this.x, seaH, this.z, 10);
      this.ctx.bombLog && this.ctx.bombLog(false, 999, 999, this.by);
      this.remove();
    }
    if (this.t > 30) this.remove();
  }
}

export class AntiShipMissile {
  constructor(x, y, z, vx, vy, vz, target, ctx) {
    this.x = x; this.y = y; this.z = z; this.vx = vx; this.vy = vy; this.vz = vz;
    this.target = target; this.ctx = ctx; this.alive = true; this.t = 0;
    const ax = (Math.random() - 0.5) * 0.7 * 333, az = (Math.random() - 0.5) * 0.7 * 70;
    this.aimAlong = ax; this.aimAcross = az;
    this.trailT = 0;
    // v1.9.2 (G3, Hurricane L6448-6454): a visible missile body —
    // white cylinder, nose along velocity — the ASM was only a trail
    // of particles. Removed on resolve. Pure visual.
    this.group = null;
    if (ctx && ctx.scene) {
      const body = new THREE.Mesh(new THREE.CylinderGeometry(0.35, 0.35, 4, 6),
        new THREE.MeshStandardMaterial({ color: 0xcccccc, metalness: 0.7, roughness: 0.35 }));
      body.rotation.x = Math.PI / 2;
      this.group = new THREE.Group();
      this.group.add(body);
      this.group.position.set(x, y, z);
      ctx.scene.add(this.group);
    }
  }
  remove() {
    if (this.group && this.ctx && this.ctx.scene) { this.ctx.scene.remove(this.group); this.group = null; }
    this.alive = false;
  }
  // v1.3.0: intercepted by CIWS/SAM — geyser splash, no damage dealt.
  splash() {
    if (!this.alive) return;
    this.remove();
    const seaH = this.ctx.sea.waveHeight(this.x, this.z, this.ctx.time);
    this.ctx.vfx.splash(this.x, Math.max(seaH, this.y), this.z, 12);
  }
  update(dt) {
    if (!this.alive) return;
    this.t += dt;
    const tgt = this.target;
    if (!tgt || tgt.state === 'gone' || tgt.state === 'rested') { this.remove(); return; } // v1.6.0 Item 2: a floor wreck is dead too
    // Lead 0.5 s, aim point recomputed every frame on the target's
    // CURRENT heading (the ASM aim logic was sound in Hurricane — keep it).
    const fx = Math.sin(tgt.heading), fz = -Math.cos(tgt.heading);
    const rx = Math.cos(tgt.heading), rz = Math.sin(tgt.heading);
    const px = tgt.x + tgt.vx * 0.5 + fx * this.aimAlong + rx * this.aimAcross;
    const pz = tgt.z + tgt.vz * 0.5 + fz * this.aimAlong + rz * this.aimAcross;
    const py = tgt.y;
    const dh = Math.hypot(px - this.x, pz - this.z);
    // v1.9.2 (G2, Hurricane L6478-6494): SEA-SKIM profile. The missile
    // used to steer straight at the target deck and cross the sky at
    // ~550 m. Now it dives to a sea skim (seaH + 8 m) for the transit
    // and climbs to the deck only in the last 1000 m — Hurricane's
    // skim + terminal pop-up, stretched because OUR target flies at
    // 350-550 m (a 60 m pop-up to a 550 m deck is geometrically
    // impossible; Hurricane's target sits at sea level). The climb
    // gradient over the last 1000 m is ~30 deg, inside the 2.5 rad/s
    // turn authority. Speed 260, turn rate, damage 25 and the d < 18
    // detonation (to the TRUE aim point) are unchanged; AD ranges are
    // horizontal-only, so a low missile changes no AD exposure.
    const seaH0 = this.ctx.sea.waveHeight(this.x, this.z, this.ctx.time);
    const skimY = seaH0 + 8;
    const wantY = dh > 1000 ? skimY : skimY + (py - skimY) * (1 - dh / 1000);
    const dx = px - this.x, dy = wantY - this.y, dz = pz - this.z;
    const d = Math.hypot(dx, dy, dz) || 0.001;
    const dTrue = Math.hypot(px - this.x, py - this.y, pz - this.z) || 0.001;
    // Turn authority 2.5 rad/s toward the aim point.
    const sp = MISSILE_SPEED;
    const ux = dx / d, uy = dy / d, uz = dz / d;
    const cvx = this.vx / sp, cvy = this.vy / sp, cvz = this.vz / sp;
    const ang = Math.acos(clamp(cvx * ux + cvy * uy + cvz * uz, -1, 1));
    const maxTurn = 2.5 * dt;
    const k = ang > 1e-6 ? Math.min(1, maxTurn / ang) : 1;
    const nx = cvx + (ux - cvx) * k, ny = cvy + (uy - cvy) * k, nz = cvz + (uz - cvz) * k;
    const nl = Math.hypot(nx, ny, nz) || 1;
    this.vx = nx / nl * sp; this.vy = ny / nl * sp; this.vz = nz / nl * sp;
    this.x += this.vx * dt; this.y += this.vy * dt; this.z += this.vz * dt;
    if (this.group) {
      this.group.position.set(this.x, this.y, this.z);
      this.group.lookAt(this.x + this.vx, this.y + this.vy, this.z + this.vz);
    }
    this.trailT -= dt;
    if (this.trailT <= 0) {
      this.trailT = 0.05;
      this.ctx.vfx.spawnParticle(this.x, this.y, this.z, 0, 0, 0, 0.5, 1, 0.8, 0.5, 0);
    }
    if (dTrue < 18) {
      const l = tgt.localFromWorld(this.x, this.z);
      tgt.damage(MISSILE_DMG, l.lx, l.lz, true, this.ctx);
      this.remove(); return;
    }
    if (this.t > 30 || dTrue > 9000) {
      const seaH = this.ctx.sea.waveHeight(this.x, this.z, this.ctx.time);
      this.ctx.vfx.splash(this.x, seaH, this.z, 8);
      this.remove();
    }
  }
}

// ---------------- Jets ----------------
let _jetSeq = 0;
export class FighterJet {
  constructor(wing, template) {
    this.id = ++_jetSeq;
    this.wing = wing;
    this.group = template.group.clone(true);
    // v1.9.2 (G8): per-jet handle on the GLB stores pack (see syncStores).
    this._weaponPack = this.group.getObjectByName('Weapon_pack') || null;
    this.x = 0; this.y = 0; this.z = 0; this.vx = 0; this.vy = 0; this.vz = 0;
    this.heading = 0; this.pitch = 0; this.roll = 0; this.speed = 0;
    this.stalled = false; this.stallSide = 1; this.omegaSm = 0; this.turnSide = 1;
    this.state = 'deck';
    this.ordnance = 2; this.hp = 100;
    // v1.3.0 (B) per-zone jet damage (Pandora DamageZones /
    // DamageableEntity pattern): wing hits x1.2, engine hits x1.5.
    // v1.4.0: one SAM is 40 (was 55), so one SAM cannot prime a zone
    // for a single CIWS follow-up kill: wing 80 (40*1.2=48, +14.4
    // CIWS = 62), engine 90 (40*1.5=60, +18 CIWS = 78), fuel 50 (a
    // 40-dmg SAM fuel hit no longer destroys it outright). A kill
    // needs two SAMs on one zone, or a SAM plus several CIWS hits on
    // the same zone. Dying rule: lose a wing, lose both engines, or
    // lose all HP -> spin-out fall.
    this.zones = {
      wingL: { hp: 80, max: 80 }, wingR: { hp: 80, max: 80 },
      engineL: { hp: 90, max: 90 }, engineR: { hp: 90, max: 90 },
      fuselage: { hp: 100, max: 100 }, fuel: { hp: 50, max: 50 },
    };
    this.zoneMult = { wingL: 1.2, wingR: 1.2, engineL: 1.5, engineR: 1.5, fuselage: 1, fuel: 1 };
    this.fire = null; // {zone, intensity, t, spreadT}
    this.spinOut = false; this.spinRate = 0; this.spinT = 0;
    this.defensiveT = 0; this.defSide = 1; this.flareT = 0;
    // v1.4.0 (item 5) CAP: gun-pass ammo / refractory timer per jet,
    // and the bounce cooldown — a jet that just jinked off a closing
    // CAP fighter does not jink again for 8 s.
    this.capAmmo = 0; this.capGunT = 0; this.capBounceT = 0;
    // v1.5.0 jets (Tier A): stall-buffet / vapour cadence timers,
    // engine-out yaw drift (M6, rad/s — grows at 3.4 deg/s^2 per dead
    // engine, capped), sinking-wreck timers (R4), slide-off state (R5),
    // nav-light / blob-shadow handles (R6/R8 — own sprites, NOT the
    // shared VFX pool: 0 pool sprites/particles each).
    this.buffT = 0; this.vapT = 0; this.yawDrift = 0;
    this.sinkT = 0; this.bubT = 0; this.slideT = 0; this.slideCarrier = null;
    this.carrierCrashT = 0; this.carrierCrashLocal = null; this.carrierCrashCarrier = null;
    this._navLights = null; this._shadow = null; this._abortedCrippled = false;
    this.rollBias = 0; this.speedMul = 1; this.turnMul = 1;
    this.deckLocal = null; // {lx,lz} — deck coupling (J): jets parked /
    // taxiing / rearming ride the carrier's deck when she climbs/descends
    this.formOffset = { x: 0, z: 0 };
    this.aimPoint = { x: 0, y: 0, z: 0 };
    this.diveT = 0; this.fired = false; this.catT = 0; this.parkSpot = 0;
    this.rolloutV = 0; this.rolloutZ = 0; this.patLeg = 0;
    this.group.visible = false;
  }
  placeOnDeck(carrier, lx, lz) {
    const p = carrier.deckPoint(lx, lz);
    this.deckLocal = { lx, lz, carrier };
    this.x = p.x; this.y = p.y + 2.4; this.z = p.z;
    this.heading = carrier.heading; this.pitch = carrier.pitch; this.roll = carrier.roll;
    this.vx = carrier.vx; this.vy = 0; this.vz = carrier.vz;
    this.group.visible = true;
    this.syncModel();
  }
  // v1.3.0 (J) deck coupling: a jet sitting on the deck rides it. Called
  // from update() for deck/taxi/rearm jets — the carrier's climb/descent
  // and motion carry the jet, so it never clips through a moving deck.
  // v1.7.7: a deck jet rides the carrier while she is alive OR FALLING
  // (freefall — the jet is a solid object on a falling solid object, so
  // it follows the deck's list, tilt, descent and freefall; in the
  // ship's frame the effective gravity is near zero, so it stays put
  // instead of sliding). Once she breaks up, deck jets transfer to
  // their piece (handleCarrierBreakup); once she is sinking/gone, the
  // slide-off path (handleCarrierSinking) has already taken them.
  rideDeck() {
    const d = this.deckLocal;
    if (!d || !d.carrier) return;
    const c = d.carrier;
    if (c.state !== 'alive' && c.state !== 'falling') return;
    const p = c.deckPoint(d.lx, d.lz);
    this.x = p.x; this.y = p.y + 2.4; this.z = p.z;
    this.heading = c.heading; this.pitch = c.pitch; this.roll = c.roll;
    this.vx = c.vx; this.vy = c.vy || 0; this.vz = c.vz;
  }
  // v1.7.7: transfer a deck jet to the breakup piece carrying its deck
  // position. The jet becomes a solid object on a falling solid piece:
  // its position/orientation follow the piece's group every frame
  // (pieceRide branch in update), and when the piece leaves 'falling'
  // (hits the water) the jet goes down with it. `wreck` marks a jet
  // that was already counted lost (a trap flight that crashed into the
  // deck) — it sinks with the piece instead of crashing again.
  transferToPiece(piece, ctx) {
    if (!piece || !piece.group) return false;
    piece.group.updateMatrixWorld(true);
    const local = piece.group.worldToLocal(new THREE.Vector3(this.x, this.y, this.z));
    this.pieceRide = { piece, lx: local.x, ly: local.y, lz: local.z, wreck: this.state === 'carrierCrash' };
    this.deckLocal = null;
    this.carrierCrashCarrier = null; this.carrierCrashLocal = null;
    this.state = 'pieceRide';
    return true;
  }
  // v1.3.0 (B): apply damage to one jet zone. Returns 'lost' (zone just
  // destroyed), 'spinout' (dying rule met), 'fire' (fuel ignited) or null.
  damageZone(amount, zoneKey, source, ctx) {
    if (['crashed', 'sinking', 'spinout', 'slideoff', 'carrierCrash', 'pieceRide'].includes(this.state)) return null; // v1.7.7: a jet riding a piece takes no further damage — it goes down with the piece
    const z = this.zones[zoneKey] || this.zones.fuselage;
    const key = this.zones[zoneKey] ? zoneKey : 'fuselage';
    const mult = this.zoneMult[key] || 1;
    const before = z.hp;
    z.hp = Math.max(0, z.hp - amount * mult);
    this._syncZoneEffects();
    let out = null;
    if (before > 0 && z.hp <= 0) {
      out = 'lost';
      if (ctx && ctx.msg && this.wing) ctx.msg(`✈ ${this.wing.side === 'player' ? 'Your' : 'Enemy'} jet: ${key} destroyed (${source || 'hit'})`);
      if (key === 'fuel') { this.ignite(key, ctx); out = 'fire'; }
    }
    if (key === 'fuel' && z.hp <= 0 && !this.fire) this.ignite(key, ctx);
    // Dying rule: a wing, both engines, or all HP.
    const wingLost = this.zones.wingL.hp <= 0 || this.zones.wingR.hp <= 0;
    const bothEngines = this.zones.engineL.hp <= 0 && this.zones.engineR.hp <= 0;
    const total = Object.values(this.zones).reduce((a, zz) => a + zz.hp, 0);
    if (wingLost || bothEngines || total <= 0) {
      this.startSpinOut(ctx, `${key} destroyed by ${source || 'damage'}`);
      return 'spinout';
    }
    return out;
  }
  _syncZoneEffects() {
    // Roll bias toward the dead wing, lift/speed/turn penalties.
    const wingL = this.zones.wingL.hp <= 0, wingR = this.zones.wingR.hp <= 0;
    this.rollBias = (wingL ? 0.35 : 0) + (wingR ? -0.35 : 0);
    const engLost = (this.zones.engineL.hp <= 0 ? 1 : 0) + (this.zones.engineR.hp <= 0 ? 1 : 0);
    // v1.5.0 M6: single-engine-out yaw direction — dead port engine
    // yaws the nose to port (-1), dead starboard to starboard (+1).
    // Both dead is a spin-out (no yaw needed — the jet is already dead).
    this.engineYaw = (this.zones.engineL.hp <= 0 && this.zones.engineR.hp > 0) ? -1
      : (this.zones.engineR.hp <= 0 && this.zones.engineL.hp > 0) ? 1 : 0;
    const wingDmg = (1 - this.zones.wingL.hp / 80) + (1 - this.zones.wingR.hp / 80);
    this.speedMul = Math.max(0.55, 1 - 0.22 * engLost - 0.08 * wingDmg);
    this.turnMul = Math.max(0.6, 1 - 0.18 * engLost);
    const total = Object.values(this.zones).reduce((a, z) => a + z.hp, 0);
    const max = Object.values(this.zones).reduce((a, z) => a + z.max, 0);
    this.hp = total / max * 100;
  }
  ignite(zoneKey, ctx) {
    if (this.fire) return;
    this.fire = { zone: zoneKey, intensity: 0.3, t: 0, spreadT: 0 };
    if (ctx && ctx.msg && this.wing) ctx.msg(`✈ ${this.wing.side === 'player' ? 'Your' : 'Enemy'} jet on FIRE — ${zoneKey}`);
  }
  // v1.3.0 (B): spin-out fall instead of vanishing. Yaw-rate spin,
  // nose-down bias, lift scale ~0.15 — the jet tumbles down and only
  // becomes a crash when it reaches the sea (update()).
  startSpinOut(ctx, reason) {
    if (['crashed', 'sinking', 'spinout', 'slideoff', 'carrierCrash', 'pieceRide'].includes(this.state)) return; // v1.7.7: pieceRide jets neither spin out, slide off, nor crash into a carrier
    this.state = 'spinout';
    this.spinOut = true;
    this.spinT = 0;
    this.spinRate = (Math.random() < 0.5 ? -1 : 1) * (1.5 + Math.random());
    this.spinReason = reason;
    if (ctx && ctx.vfx) ctx.vfx.burst(this.x, this.y, this.z, 20, [1, 0.6, 0.2], 6, 3);
    if (ctx && ctx.msg && this.wing) ctx.msg(`✈ ${this.wing.side === 'player' ? 'Your' : 'Enemy'} jet spinning out — ${reason}`);
  }
  // v1.3.0 (A): SAM-evasion flare dump (Hurricane v11.45 F5). Bright
  // decoy particles behind the jet; the SAM checks flareT in flight.
  dumpFlares(ctx) {
    this.flareT = 2.0;
    if (!ctx || !ctx.vfx) return;
    for (let i = 0; i < 12; i++) {
      ctx.vfx.spawnParticle(this.x + (Math.random() - 0.5) * 10, this.y - 2, this.z + (Math.random() - 0.5) * 10,
        (Math.random() - 0.5) * 8, -6 - Math.random() * 6, (Math.random() - 0.5) * 8, 1.2, 1, 0.8, 0.2, 0);
    }
  }
  syncModel() {
    this.group.position.set(this.x, this.y, this.z);
    this.group.rotation.set(this.pitch, -this.heading, this.roll);
    this.syncStores();
  }
  // v1.9.2 (G8): the GLB's Weapon_pack is a full stores load (missiles
  // + bombs on racks). It was always visible — a CAP jet (ordnance 0)
  // and a jet that had dropped everything still showed a full load.
  // Stores show iff the jet actually carries ordnance. Pure visual.
  syncStores() {
    if (this._weaponPack) this._weaponPack.visible = this.ordnance > 0;
  }
  // v1.5.0 jets (Tier A, R3/R6/R8): zone-local offsets (metres, nose -Z,
  // +x starboard) so damage smoke/fire emit from the hit zone, not the
  // jet centre. Wingtips at +/-6.8 m (13.62 m span); engines at +/-1.6 m
  // fuselage side; fuel centre-aft.
  static ZONE_OFFSET = {
    wingL: { x: -6.8, y: 0, z: 0.5 }, wingR: { x: 6.8, y: 0, z: 0.5 },
    engineL: { x: -1.6, y: -0.3, z: 2.0 }, engineR: { x: 1.6, y: -0.3, z: 2.0 },
    fuselage: { x: 0, y: 0.3, z: 0 }, fuel: { x: 0, y: 0, z: 6.5 },
  };
  _zoneWorld(zoneKey) {
    const o = FighterJet.ZONE_OFFSET[zoneKey] || FighterJet.ZONE_OFFSET.fuselage;
    const fx = Math.sin(this.heading), fz = -Math.cos(this.heading);
    const rx = Math.cos(this.heading), rz = Math.sin(this.heading);
    return { x: this.x + rx * o.x + fx * o.z, y: this.y + o.y, z: this.z + rz * o.x + fz * o.z };
  }
  _wingtipWorld(side) { // side -1 port / +1 starboard
    const rx = Math.cos(this.heading), rz = Math.sin(this.heading);
    return { x: this.x + rx * side * 6.8, y: this.y, z: this.z + rz * side * 6.8 };
  }
  // v1.5.0 R6: nav / formation lights — red port, green starboard,
  // white tail strobe on a 1 s cycle. Own sprites parented to the jet
  // group (shared materials), NOT the VFX pool: cost 0 pool sprites,
  // 0 pool particles, 3 draw calls per jet. Chosen over pool sprites
  // because liveS already hits 415/420 in kills.
  // v1.6.0 perf: the lights are now slots in the VFX external sprite
  // batch (ONE Points draw call for all jets' lights + shadows, same
  // soft texture — NAV_TEX was pixel-identical to the VFX softTex).
  // Positions/sizes/colours are unchanged; the per-frame write runs
  // after syncModel so localToWorld uses the fresh group transform.
  _ensureNavLights(ctx) {
    if (this._navLights || !ctx || !ctx.vfx || !ctx.vfx.allocExt) return;
    const v = ctx.vfx;
    const mk = (color, x, y, z, s) => {
      const slot = v.allocExt();
      return { slot, lx: x, ly: y, lz: z, s, color };
    };
    this._navLights = {
      port: mk(0xff2a22, -6.8, 0, 0.5, 2.5),
      stbd: mk(0x2aff66, 6.8, 0, 0.5, 2.5),
      strobe: mk(0xffffff, 0, 0.5, 8.5, 3.5),
    };
  }
  _writeNavLights(ctx) {
    if (!this._navLights || !ctx.vfx) return;
    const blink = (ctx.time % 1) < 0.15;
    for (const [key, vis] of [['port', true], ['stbd', true], ['strobe', blink]]) {
      const L = this._navLights[key];
      if (!L || L.slot < 0) continue;
      _navV.set(L.lx, L.ly, L.lz);
      this.group.localToWorld(_navV);
      ctx.vfx.setExt(L.slot, _navV.x, _navV.y, _navV.z, L.s, L.s, L.color, 0.9, vis);
    }
  }
  // v1.5.0 R8: blob shadow — one dark transparent sprite per jet,
  // projected onto the sea/deck height below, scale growing and opacity
  // fading with altitude, gone above ~150 m. Own sprite in the scene
  // (not the VFX pool): cost 0 pool sprites/particles, 1 draw call.
  // v1.6.0 perf: now a slot in the VFX external sprite batch (see
  // _ensureNavLights). this._shadow is the slot index (null = not
  // allocated yet, -1 = batch exhausted).
  _ensureShadow(ctx) {
    if (this._shadow !== null || !ctx || !ctx.vfx || !ctx.vfx.allocExt) return;
    this._shadow = ctx.vfx.allocExt();
  }
  _updateShadow(ctx) {
    if (this._shadow === null || this._shadow < 0 || !ctx.vfx) return;
    const airborne = this.group.visible && !['deck', 'taxi', 'rearm', 'catapult', 'crashed', 'sinking', 'spinout'].includes(this.state);
    if (!airborne) { ctx.vfx.setExt(this._shadow, 0, -999, 0, 14, 7, 0x000000, 0, false); return; }
    const seaH = ctx.sea.waveHeight(this.x, this.z, ctx.time);
    let ground = seaH;
    for (const c of ctx.carriers || []) {
      if (!c.alive) continue;
      const dh = c.deckHeightAt ? c.deckHeightAt(this.x, this.z) : -Infinity;
      if (dh > ground) ground = dh;
    }
    const alt = this.y - ground;
    if (alt > 150 || alt < 0) { ctx.vfx.setExt(this._shadow, 0, -999, 0, 14, 7, 0x000000, 0, false); return; }
    const k = 1 - alt / 150;
    ctx.vfx.setExt(this._shadow, this.x, ground + 0.5, this.z, 14 + alt * 0.15, 7 + alt * 0.08, 0x000000, 0.32 * k, true);
  }
  // v1.6.0 perf: hide the batched shadow slot. The old code set
  // sprite.visible = false on the THREE.Sprite; the slot is a number
  // now, so that assignment would throw in strict mode. The slot
  // stays allocated — the jet is pooled and reuses it on its next life.
  _hideShadow(ctx) {
    if (this._shadow !== null && this._shadow >= 0 && ctx && ctx.vfx) ctx.vfx.setExt(this._shadow, 0, -999, 0, 14, 7, 0x000000, 0, false);
  }
  // v1.5.0 R4: wreck-on-deck detonation (Hurricane L6036) — a wreck
  // falling onto a LIVE carrier deck detonates on it instead of
  // falling through. Returns true when it detonated. alreadyCounted:
  // the loss was already recorded (crashed jets) vs not yet (spin-out
  // jets, counted at sea impact — here instead). The wreck is gone
  // after the blast: state 'sinking' + _despawned, group hidden, so
  // the squadron's lost/stand-down logic (which waits for 'sinking')
  // still resolves and the jet is refilled from the pool at the next
  // launch. Cost: 50 particles + 1 sprite, both pool-guarded.
  _wreckOnDeck(ctx, alreadyCounted) {
    if (!ctx.carriers || !ctx.vfx) return false;
    for (const c of ctx.carriers) {
      if (!c.alive) continue;
      if (this.y > c.deckTopY() + 3) continue;
      const l = c.localFromWorld(this.x, this.z);
      if (Math.abs(l.lx) > 34 || Math.abs(l.lz) > 166) continue;
      if (ctx.vfx.liveParticles() < 1200) ctx.vfx.burst(this.x, this.y + 2, this.z, 30, [1, 0.6, 0.2], 8, 5);
      if (ctx.vfx.liveParticles() < 1200) ctx.vfx.burst(this.x, this.y + 2, this.z, 20, [0.3, 0.3, 0.3], 5, 5);
      if (ctx.vfx.liveSprites() < 300) { const fb = ctx.vfx.spawnSprite(this.x, this.y + 2, this.z, 0.9, 14, 14, 2.5, 0xff8822, 0.95); fb.vy = 4; }
      this._hideShadow(ctx);
      this.group.visible = false;
      this.state = 'sinking'; this.sinkT = 0; this._despawned = true;
      this.crashReason = 'wreck hit the deck';
      if (!alreadyCounted && this.wing) this.wing.onJetLost(this);
      if (ctx.msg && this.wing) ctx.msg(`✈ ${this.wing.side === 'player' ? 'Your' : 'Enemy'} jet wreck detonated on ${c.name}'s deck (${this.wing.remaining} jets left in wing)`);
      return true;
    }
    return false;
  }
  // v1.5.0 R5: slide off a sinking deck (Hurricane startSlideOff
  // L6110). The loss is counted ONCE here, at release from the deck —
  // the slide, the fall and the sinking that follow are the visible
  // loss, not further losses.
  startSlideOff(carrier, ctx) {
    if (['crashed', 'sinking', 'spinout', 'slideoff', 'carrierCrash', 'pieceRide'].includes(this.state)) return; // v1.7.7: pieceRide jets neither spin out, slide off, nor crash into a carrier
    this.state = 'slideoff'; this.slideT = 0; this.slideCarrier = carrier;
    this.vx = 0; this.vy = 0; this.vz = 0;
    if (this.wing) this.wing.onJetLost(this);
    if (ctx.msg && this.wing) ctx.msg(`✈ ${this.wing.side === 'player' ? 'Your' : 'Enemy'} jet sliding off ${carrier.name}'s deck (${this.wing.remaining} jets left in wing)`);
  }
  // v1.5.0 R5: crash into a sinking deck on final (Hurricane
  // crashIntoCarrier L6134). The wreck anchors to the deck at the
  // impact point and rides the wreck down. Loss counted once here.
  // Cost: 50 particles + 1 sprite, both pool-guarded.
  crashIntoCarrier(carrier, ctx) {
    if (['crashed', 'sinking', 'spinout', 'slideoff', 'carrierCrash', 'pieceRide'].includes(this.state)) return; // v1.7.7: pieceRide jets neither spin out, slide off, nor crash into a carrier
    this.state = 'carrierCrash'; this.carrierCrashT = 0;
    this.carrierCrashCarrier = carrier;
    const l = carrier.localFromWorld(this.x, this.z);
    this.carrierCrashLocal = { lx: l.lx, lz: l.lz };
    const p = carrier.deckPoint(l.lx, l.lz);
    this.x = p.x; this.y = p.y + 2.4; this.z = p.z;
    if (ctx.vfx.liveParticles() < 1200) ctx.vfx.burst(this.x, this.y + 2, this.z, 30, [1, 0.6, 0.2], 8, 5);
    if (ctx.vfx.liveParticles() < 1200) ctx.vfx.burst(this.x, this.y + 2, this.z, 20, [0.3, 0.3, 0.3], 5, 5);
    if (ctx.vfx.liveSprites() < 300) { const fb = ctx.vfx.spawnSprite(this.x, this.y + 2, this.z, 0.9, 14, 14, 2.5, 0xff8822, 0.95); fb.vy = 4; }
    this._hideShadow(ctx);
    if (this.wing) this.wing.onJetLost(this);
    if (ctx.msg && this.wing) ctx.msg(`✈ ${this.wing.side === 'player' ? 'Your' : 'Enemy'} jet crashed into ${carrier.name}'s sinking deck (${this.wing.remaining} jets left in wing)`);
  }
  crash(reason, ctx) {
    if (['crashed', 'sinking', 'slideoff', 'carrierCrash'].includes(this.state)) return;
    this.state = 'crashed';
    this.crashT = 0;
    this.crashReason = reason;
    ctx.vfx.burst(this.x, this.y, this.z, 30, [1, 0.6, 0.2], 8, 4);
    if (this.wing) this.wing.onJetLost(this);
    // (c) A lost jet is announced, never silent: the HUD message names
    // the loss and the wing's remaining strength, so the player always
    // knows a jet went down and what it cost.
    if (ctx.msg && this.wing) ctx.msg(`✈ ${this.wing.side === 'player' ? 'Your' : 'Enemy'} jet lost — ${reason} (${this.wing.remaining} jets left in wing)`);
  }
  update(dt, ctx) {
    if (this.defensiveT > 0) this.defensiveT -= dt;
    if (this.flareT > 0) this.flareT -= dt;
    if (this.capGunT > 0) this.capGunT -= dt;
    if (this.capBounceT > 0) this.capBounceT -= dt;
    // v1.3.0 (B) fire state machine: intensity ramps, spreads to an
    // adjacent zone after ~8 s, can be blown out by high airspeed
    // (>175 m/s airflow) or — for an engine fire — by cutting throttle
    // (slow flight, speed < 100 m/s, throttle back).
    if (this.fire && this.state !== 'crashed' && this.state !== 'sinking') {
      const f = this.fire;
      f.t += dt; f.spreadT += dt;
      f.intensity = Math.min(1, f.intensity + dt * 0.08);
      const spd = Math.hypot(this.vx, this.vy, this.vz);
      if (spd > 175) f.intensity -= dt * 0.15; // blown out by airflow
      if (f.zone.startsWith('engine') && spd < 100) f.intensity -= dt * 0.10; // throttle cut
      if (f.intensity <= 0) { this.fire = null; }
      else {
        const z = this.zones[f.zone];
        if (z) {
          z.hp = Math.max(0, z.hp - f.intensity * 2.0 * dt);
          this._syncZoneEffects();
          const wingLost = this.zones.wingL.hp <= 0 || this.zones.wingR.hp <= 0;
          const bothEngines = this.zones.engineL.hp <= 0 && this.zones.engineR.hp <= 0;
          if (wingLost || bothEngines) this.startSpinOut(ctx, 'fire burned through ' + f.zone);
        }
        // v1.5.0 R3: fire/smoke emit from the burning ZONE (not the jet
        // centre) and stream AFT with the airflow: initial velocity =
        // -jet velocity (aft) plus a small up component. Guarded at
        // liveParticles < 1200 (pool is near saturation in kills).
        // Particle count unchanged from the pre-v1.5.0 centre emission.
        if (ctx.vfx.liveParticles() < 1200) {
          const zp = this._zoneWorld(f.zone);
          const avx = -this.vx * 0.7, avz = -this.vz * 0.7;
          if (Math.random() < dt * 12) ctx.vfx.spawnParticle(zp.x, zp.y, zp.z, avx, 1, avz, 0.8, 1, 0.5, 0.1, -0.5);
          if (Math.random() < dt * 8) ctx.vfx.spawnParticle(zp.x, zp.y, zp.z, avx, 1.5, avz, 1.2, 0.15, 0.15, 0.15, 0.5);
        }
        if (f.spreadT > 8) {
          f.spreadT = 0;
          const adj = { fuel: 'fuselage', fuselage: 'engineL', engineL: 'wingL', engineR: 'wingR', wingL: 'fuselage', wingR: 'fuselage' };
          const next = adj[f.zone];
          if (next && this.zones[next].hp > 0) {
            this.fire = { zone: next, intensity: 0.3, t: 0, spreadT: 0 };
            if (ctx.msg && this.wing) ctx.msg(`✈ ${this.wing.side === 'player' ? 'Your' : 'Enemy'} jet fire spread to ${next}`);
          }
        }
      }
    }
    // v1.3.0 (B) spin-out fall: yaw-rate spin, nose-down bias, lift
    // scale ~0.15 (gravity wins, the jet falls). Ends as a crash at the sea.
    if (this.state === 'spinout') {
      this.spinT += dt;
      this.heading += this.spinRate * dt;
      this.roll += this.spinRate * 0.8 * dt;
      this.pitch += (-0.55 - this.pitch) * Math.min(1, dt * 2);
      this.vy -= 9.81 * (1 - 0.15) * dt;
      this.vx *= (1 - dt * 0.1); this.vz *= (1 - dt * 0.1);
      this.x += this.vx * dt; this.y += this.vy * dt; this.z += this.vz * dt;
      if (Math.random() < dt * 10) ctx.vfx.spawnParticle(this.x, this.y, this.z, 0, 0, 0, 0.7, 1, 0.5, 0.1, 0);
      const seaH = ctx.sea.waveHeight(this.x, this.z, ctx.time);
      // v1.5.0 R4: wreck-on-deck detonation (Hurricane L6036) — a
      // spinning-out jet falling onto a LIVE carrier deck detonates on
      // it instead of falling through. Deck footprint |lx| <= 34,
      // |lz| <= 166 in carrier-local coords.
      if (this._wreckOnDeck(ctx)) { this.syncModel(); return; }
      if (this.y <= seaH) {
        // v1.5.0 R4: the wreck does NOT vanish at sea impact — it stays
        // visible and sinks (updateSinking below: ~2-3 m/s, gentle
        // tumble, bubble stream, debris + oil slick at -15 m).
        this.state = 'sinking'; this.sinkT = 0; this.bubT = 0;
        this.crashReason = this.spinReason || 'spun out';
        this.y = seaH; this.vy = -2; this.vx *= 0.3; this.vz *= 0.3;
        ctx.vfx.burst(this.x, this.y, this.z, 30, [1, 0.6, 0.2], 8, 4);
        ctx.vfx.splash(this.x, seaH, this.z, Math.abs(this.vy));
        if (this.wing) this.wing.onJetLost(this);
        if (ctx.msg && this.wing) ctx.msg(`✈ ${this.wing.side === 'player' ? 'Your' : 'Enemy'} jet lost — ${this.crashReason} (${this.wing.remaining} jets left in wing)`);
      }
      this._ensureShadow(ctx); this._updateShadow(ctx);
      this.syncModel();
      return;
    }
    if (this.state === 'crashed') {
      this.crashT += dt;
      this.vy -= 9.81 * dt * 0.5;
      this.x += this.vx * dt; this.y += this.vy * dt; this.z += this.vz * dt;
      this.roll += dt * 2;
      this._hideShadow(ctx); // v1.5.0 R8: no shadow for a dead tumbling wreck
      if (Math.random() < dt * 8) ctx.vfx.spawnParticle(this.x, this.y, this.z, 0, 0, 0, 0.7, 1, 0.5, 0.1, 0);
      const seaH = ctx.sea.waveHeight(this.x, this.z, ctx.time);
      // v1.5.0 R4: wreck-on-deck detonation (loss already counted by crash()).
      if (this._wreckOnDeck(ctx, true)) { this.syncModel(); return; }
      if (this.y <= seaH) {
        // v1.5.0 R4: keep the model visible and sink (see updateSinking
        // below) instead of hiding at the waterline.
        this.state = 'sinking'; this.sinkT = 0; this.bubT = 0;
        this.y = seaH; this.vy = -2; this.vx *= 0.3; this.vz *= 0.3;
        ctx.vfx.splash(this.x, seaH, this.z, Math.abs(this.vy));
      }
      this.syncModel();
      return;
    }
    // v1.5.0 R4: sinking wreck (Hurricane updateSinking L6068 + Pandora
    // CrashVFXManager presentation). The model stays visible, sinks
    // ~2-3 m/s with a gentle tumble, streams bubbles, and despawns at
    // -15 m leaving a debris field + oil slick (wreckage.js, consistent
    // with carrier wreckage). Q6 lifetime: the debris/oil field
    // persists for the REST OF THE ROUND, like carrier wreckage — not
    // Pandora's 90 s — because the sea already carries carrier fields
    // that way and a 90 s jet field would vanish mid-round.
    // Cost: ~25 particles/s bubbles (guarded < 1200); the debris field
    // uses the preallocated wreckage pools (4 chunks + 1 slick), 0 VFX
    // pool sprites/particles (falls back to 4 VFX debris sprites + 1
    // slick sprite, guarded < 300, only if wreckage is unavailable).
    if (this.state === 'sinking') {
      if (this._despawned) { this.syncModel(); return; }
      this._hideShadow(ctx);
      this.sinkT += dt;
      this.vy = Math.max(this.vy - 8 * dt, -3);
      this.y += this.vy * dt;
      this.x += this.vx * dt; this.z += this.vz * dt;
      this.heading += dt * 0.5; this.roll += dt * 0.4;
      this.bubT -= dt;
      if (this.bubT <= 0 && ctx.vfx.liveParticles() < 1200) {
        this.bubT = 0.12;
        ctx.vfx.bubbles(this.x, this.y + 1, this.z, 3, 2);
      }
      const seaH = ctx.sea.waveHeight(this.x, this.z, ctx.time);
      if (this.y <= seaH - 15 || this.sinkT > 12) {
        this._despawned = true;
        this.group.visible = false;
        if (ctx.wreckage) {
          // v1.6.5: a crashed jet leaves an oil slick only — the
          // wreckage chunks are carrier fragments, and a jet crash
          // must not drop carrier deck plates (Hurricane did the
          // same: one slick for a crashed jet).
          // v1.6.7: pass born — without it the field defaulted to
          // born=0, so its age read as the whole game time: the slick
          // rendered at full spread with its burning ring already
          // gone, and the wreckage summary's ages were meaningless.
          ctx.wreckage.spawn(this.x, this.z, { chunks: 0, slickR0: 12, along: 8, across: 6, heading: this.heading, name: 'jet-wreck', born: ctx.time });
        } else if (ctx.vfx.liveSprites() < 300) {
          for (let i = 0; i < 4; i++) {
            const d = ctx.vfx.spawnSprite(this.x + (Math.random() - 0.5) * 6, seaH + 0.3, this.z + (Math.random() - 0.5) * 6, 90, 3, 2, 0.1, 0x1a1a1a, 0.7);
            d.vx = (Math.random() - 0.5) * 0.3; d.vz = (Math.random() - 0.5) * 0.3;
          }
          ctx.vfx.spawnSprite(this.x, seaH + 0.2, this.z, 90, 10, 10, 0.05, 0x0a0a12, 0.5);
        }
      }
      this.syncModel();
      return;
    }
    if (this.state === 'sinking' || this.state === 'deck' || this.state === 'rearm') {
      // v1.3.0 (J): parked / rearming jets ride the deck.
      if (this.state !== 'sinking') this.rideDeck();
      this.syncModel(); return;
    }
    // v1.7.7: a deck jet riding a breakup piece — a solid object on a
    // falling solid piece. Position/orientation follow the piece's live
    // group (not the carrier, which no longer exists as a whole); the
    // piece's own velocity carries the jet, so it falls WITH the deck
    // instead of hovering where the deck used to be. When the piece
    // leaves 'falling' (hits the water), the jet goes down with it: a
    // live jet crashes (counted, then sinks as wreckage); a jet that
    // was already a wreck sinks with the piece.
    if (this.state === 'pieceRide') {
      const pr = this.pieceRide;
      if (!pr || !pr.piece || !pr.piece.group) {
        this.state = 'crashed'; this.crashT = 0; this.crashReason = 'deck piece gone';
        this.vy = Math.min(this.vy || 0, -2);
        this.syncModel(); return;
      }
      const piece = pr.piece;
      piece.group.updateMatrixWorld(true);
      const p = piece.group.localToWorld(new THREE.Vector3(pr.lx, pr.ly, pr.lz));
      this.x = p.x; this.y = p.y; this.z = p.z;
      this.heading = piece.heading; this.pitch = piece.pitch; this.roll = piece.roll;
      this.vx = piece.vx || 0; this.vy = piece.vy || 0; this.vz = piece.vz || 0;
      if (piece.state !== 'falling') {
        this.pieceRide = null;
        if (pr.wreck) {
          this.state = 'sinking'; this.sinkT = 0; this.bubT = 0;
        } else {
          this.crash('went down with the deck piece', ctx);
        }
      }
      this.syncModel(); return;
    }
    // v1.5.0 R5: slide down the tilting deck (Hurricane updateSlideOff
    // L6125) — gravity projected onto the live deck plane via the
    // carrier's live quaternion, so the slide follows the deck's real
    // tilt as she lists and goes down. The jet stays on the deck
    // surface while sliding; past the edge she falls (crashed branch
    // -> sinking wreck, R4); if the deck is already under, straight
    // into the sinking. g = 9.81 (metric; Hurricane used 25 in its
    // ~5.74 m units). Always-solid: the jet never leaves the deck
    // plane until it is past the edge or the deck is under.
    if (this.state === 'slideoff') {
      this.slideT += dt;
      const carrier = this.slideCarrier;
      if (!carrier || carrier.state === 'gone' || carrier.state === 'rested' || !carrier.group) {
        this.state = 'crashed'; this.crashT = 0; this.crashReason = 'slid off — no deck left';
        this.syncModel(); return;
      }
      const up = new THREE.Vector3(0, 1, 0).applyQuaternion(carrier.group.quaternion);
      const deckC = carrier.deckPoint(0, 0);
      const gx = up.y * up.x, gy = -1 + up.y * up.y, gz = up.y * up.z;
      this.vx += gx * 9.81 * dt; this.vy += gy * 9.81 * dt; this.vz += gz * 9.81 * dt;
      this.x += this.vx * dt; this.y += this.vy * dt; this.z += this.vz * dt;
      const dx = this.x - deckC.x, dy = this.y - deckC.y, dz = this.z - deckC.z;
      const dn = dx * up.x + dy * up.y + dz * up.z;
      this.x -= up.x * dn; this.y -= up.y * dn; this.z -= up.z * dn;
      const vn = this.vx * up.x + this.vy * up.y + this.vz * up.z;
      this.vx -= up.x * vn; this.vy -= up.y * vn; this.vz -= up.z * vn;
      this.heading = carrier.heading; this.pitch = carrier.pitch || 0; this.roll = carrier.roll || 0;
      const seaH = ctx.sea.waveHeight(this.x, this.z, ctx.time);
      if (this.y <= seaH) {
        this.state = 'sinking'; this.sinkT = 0; this.bubT = 0;
        this.y = seaH; this.vy = -2; this.vx *= 0.3; this.vz *= 0.3;
        ctx.vfx.splash(this.x, seaH, this.z, 2);
        this.syncModel(); return;
      }
      const l = carrier.localFromWorld(this.x, this.z);
      if (Math.abs(l.lx) > 34 || Math.abs(l.lz) > 166) {
        this.state = 'crashed'; this.crashT = 0; this.crashReason = 'slid off the deck';
        this.vy = Math.min(this.vy, -2);
      }
      this.syncModel(); return;
    }
    // v1.5.0 R5: the wreck rides the carrier down (Hurricane
    // updateCarrierCrash L6160), anchored to the deck at the impact
    // point — burning while above the sea, bubbling once under. Gone
    // with the carrier (despawned as a sinking wreck) once 2 m under
    // or after 60 s.
    if (this.state === 'carrierCrash') {
      const carrier = this.carrierCrashCarrier;
      if (!carrier || !this.carrierCrashLocal || carrier.state === 'gone' || carrier.state === 'rested') {
        // v1.6.0 D6: the jet does not vanish with the parent — it falls
        // from where it was riding (same pattern as slideoff losing
        // its deck) and sinks as jet wreckage through the crashed
        // branch. Position/velocity are its last riding values.
        this.state = 'crashed'; this.crashT = 0; this.crashReason = 'carrier gone';
        this.vy = Math.min(this.vy || 0, -2);
        this.carrierCrashCarrier = null;
        this.syncModel(); return;
      }
      const p = carrier.deckPoint(this.carrierCrashLocal.lx, this.carrierCrashLocal.lz);
      this.x = p.x; this.y = p.y + 2.4; this.z = p.z;
      this.heading = carrier.heading; this.pitch = carrier.pitch || 0; this.roll = carrier.roll || 0;
      this.carrierCrashT += dt;
      const seaH = ctx.sea.waveHeight(this.x, this.z, ctx.time);
      if (this.y >= seaH) {
        if (Math.random() < dt * 8 && ctx.vfx.liveParticles() < 1200) ctx.vfx.spawnParticle(this.x, this.y + 1, this.z, 0, 2, 0, 1.2, 0.15, 0.15, 0.15, 0);
        if (Math.random() < dt * 6 && ctx.vfx.liveParticles() < 1200) ctx.vfx.spawnParticle(this.x, this.y + 1, this.z, 0, 0, 0, 0.4, 1, 0.5, 0.1, 0);
      } else if (Math.random() < dt * 10 && ctx.vfx.liveParticles() < 1200) {
        ctx.vfx.bubbles(this.x, this.y + 1, this.z, 2, 2);
      }
      if (this.y < seaH - 2 || this.carrierCrashT > 60) {
        // v1.6.0 D6: once under, the jet sinks VISIBLY (state
        // 'sinking', not despawned) so it leaves jet wreckage through
        // the sinking branch instead of vanishing 2 m under.
        this.state = 'sinking'; this.sinkT = 0; this.vy = Math.min(this.vy || 0, -2);
        this.carrierCrashCarrier = null;
      }
      this.syncModel(); return;
    }
    // v1.3.0 (J): taxiing jets ride the deck too.
    if (this.state === 'taxi') this.rideDeck();
    // v1.5.0 Tier A — stall buffet (M2), wingtip vapour (R2), damage
    // wobble + zone smoke/fire (R3), nav strobe + blob shadow (R6/R8).
    // Airborne here = flying states; jet.state stays 'climb' through
    // ingress/attack/egress/rtb/trap (the squadron owns those states),
    // so 'climb' is the in-flight marker. Spin-out/crash/deck branches
    // above already returned.
    const airborne = this.state === 'climb';
    // v1.9.2 (G1, Hurricane L6369-6379): a stalled jet that reaches the
    // sea is lost. steerJetTo applies no altitude floor while stalled
    // (a stalled wing has no lift to hold it up), and no flight path
    // checked the sea before — a jet stalling low fell through the
    // surface and could recover underwater (baseline probe: y 30 m,
    // 60 m/s stalled to y -51 m, still stalled). Recovery is only
    // "speed > 78 AND above the sea".
    if (airborne && this.stalled) {
      const seaH = ctx.sea.waveHeight(this.x, this.z, ctx.time);
      if (this.y <= seaH) {
        this.crash('stalled into the sea', ctx);
        this.syncModel();
        return;
      }
    }
    if (airborne && !this.stalled) {
      const spd = Math.hypot(this.vx, this.vy, this.vz);
      // M2: 65-78 m/s buffet band — roll shake + white wingtip puffs
      // every 0.2 s (Hurricane L6260-6276). Pure telegraphing.
      if (spd >= JET_STALL_SPEED && spd < JET_RECOVER_SPEED) {
        this.roll += Math.sin(ctx.time * 13 + this.id) * 0.25 * dt;
        this.buffT -= dt;
        if (this.buffT <= 0 && ctx.vfx.liveParticles() < 1200) {
          this.buffT = 0.2;
          for (const s of [-1, 1]) {
            const w = this._wingtipWorld(s);
            ctx.vfx.spawnParticle(w.x, w.y, w.z, -this.vx * 0.3, 0, -this.vz * 0.3, 0.4, 0.95, 0.95, 0.95, 0);
          }
        }
      }
      // R2: faint white wingtip vapour in high-G turns (|roll| > ~0.8)
      // and in the dive (vy < -50). Short life, additive, low alpha —
      // the physical effect at 15-1200 m (no contrails, R10).
      // Cost: 2 particles / 0.2 s per jet, only while turning/diving.
      if (Math.abs(this.roll) > 0.8 || this.vy < -50) {
        this.vapT -= dt;
        if (this.vapT <= 0 && ctx.vfx.liveParticles() < 1200) {
          this.vapT = 0.2;
          for (const s of [-1, 1]) {
            const w = this._wingtipWorld(s);
            ctx.vfx.spawnParticle(w.x, w.y, w.z, -this.vx * 0.5, 0.5, -this.vz * 0.5, 0.5, 0.9, 0.93, 0.95, 0);
          }
        }
      }
      // Damaged-jet wobble (Hurricane L6254-6263): instability roll.
      if (this.hp < 50) this.roll += Math.sin(ctx.time * 7 + this.id * 2) * 0.15 * dt;
    }
    // v1.5.0 R3: damage smoke/fire from the WORST-HIT ZONE, streaming
    // aft (dark smoke wing/fuselage, orange fire engine/fuel). Same
    // emission rates as the pre-v1.5.0 centre emission — repositioned,
    // not added. Guarded at liveParticles < 1200.
    if (this.hp < 50 && Math.random() < dt * 10 && ctx.vfx.liveParticles() < 1200) {
      let worst = 'fuselage', worstFrac = 1;
      for (const k in this.zones) { const f = this.zones[k].hp / this.zones[k].max; if (f < worstFrac) { worstFrac = f; worst = k; } }
      const zp = this._zoneWorld(worst);
      ctx.vfx.spawnParticle(zp.x, zp.y, zp.z, -this.vx * 0.7, 1, -this.vz * 0.7, 1.2, 0.15, 0.15, 0.15, 0.5);
    }
    if (this.hp < 25 && Math.random() < dt * 10 && ctx.vfx.liveParticles() < 1200) {
      const zp = this._zoneWorld(this.fire ? this.fire.zone : 'fuselage');
      ctx.vfx.spawnParticle(zp.x, zp.y, zp.z, -this.vx * 0.7, 1, -this.vz * 0.7, 0.6, 1, 0.5, 0.1, -0.5);
    }
    this.syncModel();
    // R6: white tail strobe blinks on a 1 s cycle (visible 0.15 s);
    // red/green stay steady. R8: blob shadow follows the ground below.
    // v1.6.0 perf: written AFTER syncModel so the batched lights use
    // the fresh group transform (see _writeNavLights).
    this._ensureNavLights(ctx);
    this._writeNavLights(ctx);
    this._ensureShadow(ctx);
    this._updateShadow(ctx);
  }
}

// v1.9.2 (G5, Hurricane L6049-6085): BOW catapults. The old tracks ran
// the whole deck (z0 110 stern → z1 -110 bow, 220 m, a ≈ 12.8 m/s²,
// ~5.9 s stroke — a deck run, not a catapult shot). The bow tracks are
// 90 m (z0 -20 → z1 -110), a = 75²/(2·90) ≈ 31 m/s², ~2.4 s to
// 75 m/s — Hurricane's ~2 s punch, and a real ~90 m / ~2.5 s stroke.
// Launch speed 75 and the 12 s catapult reservation are unchanged.
const CATAPULTS = [{ x: -6, z0: -20, z1: -110 }, { x: 6, z0: -20, z1: -110 }];
// v1.9.2 (G4): deck PARK SPOTS, per squadron [leader, wingman], deck-local
// (bow -lz). Port side, clear of the island (lx 9..32, lz 47..98), the
// catapult tracks (x ±6), the wire (-8, 120) and the outboard lift pods
// (|x| ~58, r 19). Jet half-span 6.8 m, half-length ~9.4 m.
const PARK_SPOTS = {
  1: [{ x: -24, z: -30 }, { x: -24, z: -110 }],
  2: [{ x: -24, z: 30 }, { x: -24, z: 110 }],
};
const WIRE = { x: -8, z: 120 };
// CATAPULT_CLEAR_S — catapult/climb-out reservation, game seconds. A
// launch reserves the wing's catapults until the flight is clear of the
// deck and climb-out (stroke ~6 s + climb to deck+60 m ~4 s, plus margin).
// A second launch inside this window is QUEUED, never fired on top of
// the first flight: two squadrons on the same tracks with identical
// timing sat on the identical climb point and died to the 10 m mid-air
// rule, deterministically, on a double-click.
const CATAPULT_CLEAR_S = 12;

export class AirSquadron {
  constructor(wing, id) {
    this.wing = wing; this.id = id;
    this.state = 'deckReady';
    this.jets = [new FighterJet(wing, wing.jetTemplate), new FighterJet(wing, wing.jetTemplate)];
    this.jets[0].formOffset = { x: 0, z: 0 };
    this.jets[1].formOffset = { x: 60, z: -40 }; // echelon right and behind (metric)
    this.target = null; this.loadout = 'bomb';
    this.t = 0; this.attackPhase = 'popup'; this.diveT = 0;
    this.patLeg = 0; this.rearmT = 0; this.waypoint = null;
    this.queuedLoadout = null; this.queuedTarget = null; // launchQueued state
    // v1.4.0 (item 5) CAP: patrol orbit clock, harassment count from
    // CAP gunfire this sortie, and the jet currently being intercepted.
    this.patT = 0; this.capHits = 0; this.interceptTarget = null;
    // v1.9.2 (G6): intercept-breakoff grace — game time when this
    // squadron last left 'intercept'. The global mid-air check exempts
    // a squadron for 5 s after breakoff (see checkJetCollisionsGlobal).
    this._interceptEndT = -1e9; this._now = 0;
  }
  get leader() { return this.jets[0]; }
  get wingman() { return this.jets[1]; }
  get homeCarrier() { return this.wing.carrier; }
  get aliveJets() { return this.jets.filter(j => !['crashed', 'sinking', 'spinout', 'slideoff', 'carrierCrash'].includes(j.state)); }

  // v1.9.2 (G4): park one jet on its squadron spot, visible on deck.
  _parkJet(j, i, carrier) {
    const spots = PARK_SPOTS[this.id] || PARK_SPOTS[1];
    const sp = spots[i % spots.length];
    j.placeOnDeck(carrier, sp.x, sp.z);
    j.group.visible = true;
  }

  launch(loadout, target, ctx) {
    if (this.state !== 'deckReady' && this.state !== 'launchQueued') return false;
    const carrier = this.homeCarrier;
    if (!carrier || !carrier.alive || !carrier.canLaunch) return false;
    // v1.4.0 (item 5) CAP: a patrol flight has no target carrier — it
    // defends a station over the fleet, so a null target is legal for
    // loadout 'cap' only. Strike loadouts still need a live target.
    if (loadout !== 'cap' && (!target || target.state === 'gone' || target.state === 'rested')) return false;
    const avail = this.wing.availableToLaunch();
    if (avail <= 0) return false;
    const n = Math.min(2, avail);
    this.loadout = loadout; this.target = target;
    this.queuedLoadout = null; this.queuedTarget = null;
    this.state = 'catapult'; this.t = 0; this.diveT = 0; this.attackPhase = 'popup';
    this.patT = 0; this.capHits = 0; this.interceptTarget = null; this._m6Abort = false;
    if (loadout === 'cap' && ctx.cap) ctx.cap.launches++;
    // Reserve the catapult / climb-out for CATAPULT_CLEAR_S: no other
    // squadron of this wing launches until this flight is clear
    // (enforced in AirWing.launch).
    this.wing.catapultClearAt = ctx.time + CATAPULT_CLEAR_S;
    for (let i = 0; i < this.jets.length; i++) {
      let j = this.jets[i];
      if (i >= n) {
        // A jet NOT flying this sortie stays as it is. A dead jet is
        // never silently reset to 'deck' here — that was a resurrection.
        // v1.9.2 (G4): it stays PARKED on the deck, visible — it was
        // hidden until its next launch.
        if (j.state !== 'crashed' && j.state !== 'sinking') {
          j.state = 'deck';
          if (!j.deckLocal) this._parkJet(j, i, carrier);
          j.group.visible = true;
        }
        continue;
      }
      if (j.state === 'crashed' || j.state === 'sinking') {
        // Honest accounting (c): a crashed jet is dead. Its slot is
        // refilled from the wing pool (remaining was already decremented
        // at the crash) with a FRESH jet object; the wreck is gone,
        // not revived.
        ctx.scene.remove(j.group);
        j = new FighterJet(this.wing, this.wing.jetTemplate);
        this.jets[i] = j;
      }
      j.formOffset = i === 0 ? { x: 0, z: 0 } : { x: 60, z: -40 };
      j.state = 'catapult'; j.catT = i === 0 ? 0 : -1; // wingman fires 1 s later
      j.steamT = 0; // v1.9.4 (item 2): catapult-steam burst clock (HF 0.12 s cadence)
      j.ordnance = loadout === 'cap' ? 0 : 2; // CAP jets carry no bombs — gun passes only
      j.capAmmo = loadout === 'cap' ? CAP_GUN_AMMO : 0; j.capGunT = 0; j.capBounceT = 0;
      j.hp = 100; j.fired = false; j.stalled = false;
      j.yawDrift = 0; j._diveGain = 0; j._despawned = false;
      j.slideCarrier = null; j.carrierCrashCarrier = null; j.carrierCrashLocal = null;
      // v1.3.0 (B): a fresh sortie starts with fresh zones — a jet that
      // trapped with damage is repaired on rearm; a refilled slot is a
      // new jet object with fresh zones already.
      for (const k in j.zones) j.zones[k].hp = j.zones[k].max;
      j.fire = null; j.spinOut = false; j.spinT = 0;
      j.defensiveT = 0; j.flareT = 0; j.rollBias = 0; j.speedMul = 1; j.turnMul = 1;
      j._syncZoneEffects();
      j.parkSpot = i;
      j.placeOnDeck(carrier, CATAPULTS[i].x, CATAPULTS[i].z0);
      j.group.visible = true;
      ctx.scene.add(j.group);
    }
    if (ctx.audio) ctx.audio.whoosh();
    return true;
  }
  // (d) Hold a launch until the catapult is clear. The squadron waits in
  // 'launchQueued'; AirWing.update fires it once catapultClearAt passes.
  queueLaunch(loadout, target) {
    this.loadout = loadout; this.target = target;
    this.queuedLoadout = loadout; this.queuedTarget = target;
    this.state = 'launchQueued'; this.t = 0;
  }
  recall() {
    if (this.state === 'intercept') this._interceptEndT = this._now; // v1.9.2 (G6): recall mid-intercept still needs the breakoff grace
    if (this.state === 'launchQueued') {
      this.state = 'deckReady'; this.queuedLoadout = null; this.queuedTarget = null;
      return;
    }
    // v1.9.4 (items 1+3): a squadron whose jets are still ON the deck
    // ('catapult' mid-stroke, 'taxi' just trapped) must NOT be recalled
    // to 'rtb' — the jets keep their deck-bound state while the squadron
    // flies the return pattern in its head, so the wingman is never
    // steered again (_formFly skips deck-bound jets; FighterJet.update
    // does nothing for them) and freezes in mid-air at its last deck
    // position (probed: a wingman frozen 28 game-s at deck altitude
    // after its carrier died, recovering only by the trap-catch
    // teleport). A deck-bound squadron is already home: the launch
    // completes and the flight comes home through the normal flying
    // paths, or the trap/rearm cycle finishes and it stands down to
    // deckReady — either way the jets stay based on a live carrier.
    // (autoAirOps' (3a)/(3b) recalls are the callers.)
    if (['deckReady', 'rearm', 'catapult', 'taxi'].includes(this.state)) return;
    this.state = 'rtb'; this.t = 0; this.patLeg = 0;
  }
  // v1.4.0 (item 5) CAP harassment — the enemy side of a CAP gun hit.
  // A hit breaks the jet off its run (the existing SAM-evasion
  // defensive break, 2.5 s at steep bank — the dive aim is recomputed
  // every frame, so a break ruins the release gate for that pass), and
  // a hit taken in the dive forces an immediate pullout, so no bomb is
  // released on that pass. Two harassment hits abort the sortie
  // outright: the flight egresses with whatever ordnance it still
  // carries, and the undelivered ordnance is counted, not silently
  // dropped. This is the whole enemy reaction — no dogfighting FSM,
  // no return fire, no pursuit of the CAP jets.
  onCapHit(jet, ctx) {
    this.capHits++;
    jet.defensiveT = 2.5;
    jet.defSide = Math.random() < 0.5 ? 1 : -1;
    if (this.state === 'attack' && this.attackPhase === 'dive') { this.attackPhase = 'pullout'; this.t = 0; }
    if (this.capHits >= 2 && (this.state === 'ingress' || this.state === 'attack')) {
      const denied = this.aliveJets.reduce((a, j) => a + j.ordnance, 0);
      this.state = 'egress'; this.t = 0;
      if (ctx.cap) { ctx.cap.aborts++; ctx.cap.ordnanceDenied += denied; }
      if (ctx.msg) ctx.msg(`✈ ${this.wing.side === 'player' ? 'Your' : 'Enemy'} flight aborted its strike under CAP fire (${denied} ordnance un-delivered)`);
    }
  }
  // v1.4.0 (item 5) CAP helpers.
  _sqOfJet(jet) {
    const w = jet.wing;
    return w ? w.squadrons.find(s => s.jets.includes(jet)) || null : null;
  }
  _capAmmoLeft() {
    return this.aliveJets.reduce((a, j) => a + (j.capAmmo || 0), 0);
  }
  // Nearest inbound enemy flight: a jet of a squadron in 'ingress' or
  // 'attack' (a flight still climbing out of its own deck is not yet
  // a raid on us) inside CAP_TRIGGER_RANGE of any live carrier of our
  // side. Pure range + state — no threat scoring, no skill table.
  _nearestInboundFoe(ctx) {
    const own = this.wing.side;
    const carriers = ctx.carriers || [];
    let best = null, bd = 1e18;
    for (const c of carriers) {
      if (c.side === own || !c.wing) continue;
      for (const sq of c.wing.squadrons) {
        if (!['ingress', 'attack'].includes(sq.state) || sq.loadout === 'cap') continue;
        for (const j of sq.jets) {
          if (['crashed', 'sinking', 'spinout', 'pieceRide'].includes(j.state)) continue; // v1.7.7
          let dOwn = 1e18;
          for (const o of carriers) {
            if (o.side !== own || !o.alive) continue;
            dOwn = Math.min(dOwn, Math.hypot(j.x - o.x, j.z - o.z));
          }
          if (dOwn < CAP_TRIGGER_RANGE && dOwn < bd) { bd = dOwn; best = { jet: j, sq, dOwn }; }
        }
      }
    }
    return best;
  }
  // v1.4.0 (item 5) CAP gun passes. Each live CAP jet independently:
  // an enemy jet closing inside CAP_BOUNCE_RANGE jinks (defensive
  // break, at most once per 8 s per jet); inside CAP_GUN_RANGE the jet
  // gets one probability roll per refractory window while it holds
  // firing position, spending one ammo. A hit goes through the
  // existing zone model and calls the target squadron's onCapHit.
  // Tracer particles mark every pass, hit or miss, so a pass is
  // visible in the sim even when the roll fails.
  _capGunPasses(ctx) {
    const foes = [];
    for (const c of ctx.carriers || []) {
      if (c.side === this.wing.side || !c.wing) continue;
      for (const sq of c.wing.squadrons) {
        if (!['ingress', 'attack'].includes(sq.state) || sq.loadout === 'cap') continue;
        for (const j of sq.jets) if (!['crashed', 'sinking', 'spinout', 'pieceRide'].includes(j.state)) foes.push({ j, sq }); // v1.7.7
      }
    }
    if (!foes.length) return;
    for (const cj of this.aliveJets) {
      let nearest = null, nd = 1e18;
      for (const f of foes) {
        const d = Math.hypot(f.j.x - cj.x, f.j.y - cj.y, f.j.z - cj.z);
        if (d < nd) { nd = d; nearest = f; }
      }
      if (!nearest) continue;
      if (nd < CAP_BOUNCE_RANGE && (nearest.j.capBounceT || 0) <= 0) {
        nearest.j.capBounceT = 8;
        nearest.j.defensiveT = 1.5;
        // v1.5.0 M5: the bounce breaks INTO the closing CAP jet —
        // bearing of the CAP jet from the attacker, same rule as the SAM
        // break (Hurricane L6225), not a coin flip.
        const cbx = cj.x - nearest.j.x, cbz = cj.z - nearest.j.z;
        let cb = Math.atan2(cbx, -cbz) - nearest.j.heading;
        cb = ((cb + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
        nearest.j.defSide = cb >= 0 ? 1 : -1; // CAP jet on the right -> break right, INTO it
      }
      if (cj.capGunT > 0 || (cj.capAmmo || 0) <= 0 || nd > CAP_GUN_RANGE) continue;
      cj.capGunT = CAP_GUN_REFRACTORY_S;
      cj.capAmmo--;
      if (ctx.cap) ctx.cap.gunPasses++;
      const dx = nearest.j.x - cj.x, dy = nearest.j.y - cj.y, dz = nearest.j.z - cj.z;
      const d = Math.hypot(dx, dy, dz) || 1;
      for (let i = 1; i <= 3; i++) {
        const k = i / 4;
        ctx.vfx.spawnParticle(cj.x + dx * k, cj.y + dy * k, cj.z + dz * k, dx / d * 200, dy / d * 200, dz / d * 200, 0.15, 1, 0.9, 0.3, 0);
      }
      if (Math.random() < CAP_GUN_HIT_P) {
        const zones = ['wingL', 'wingR', 'engineL', 'engineR', 'fuselage', 'fuel'];
        const res = nearest.j.damageZone(CAP_GUN_DMG, zones[Math.floor(Math.random() * zones.length)], 'cap-gun', ctx);
        if (ctx.cap) ctx.cap.gunHits++;
        nearest.sq.onCapHit(nearest.j, ctx);
        if (res === 'spinout' && ctx.cap) ctx.cap.capKills++;
        ctx.vfx.burst(nearest.j.x, nearest.j.y, nearest.j.z, 8, [1, 0.7, 0.2], 3, 2);
      }
    }
  }
  // Dive aim, recomputed EVERY FRAME for both jets (the wingman fix):
  // 0.5 s target lead, release point 100 m out / 60 m above the deck on a
  // 30 deg line through the target. Same numbers for leader and wingman.
  diveAimPoint(jet, ctx) {
    const tgt = this.target;
    const tx = tgt.x + tgt.vx * 0.5, tz = tgt.z + tgt.vz * 0.5;
    const dx = tx - jet.x, dz = tz - jet.z;
    const d = Math.hypot(dx, dz) || 0.001;
    const ux = dx / d, uz = dz / d;
    const deckY = tgt.deckTopY();
    return {
      x: tx - ux * BOMB_RELEASE_DIST,
      y: deckY + BOMB_RELEASE_ALT,
      z: tz - uz * BOMB_RELEASE_DIST,
      deckY, horizDist: d,
    };
  }
  update(dt, ctx) {
    this._now = ctx.time; // v1.9.2 (G6): game time for recall()'s breakoff grace
    // v1.3.0 (B): a spinning-out jet is as dead as a crashed one for
    // sortie purposes — the wingman takes the lead, and a squadron with
    // no live jets aborts. Spin-out jets are never steered.
    const _down = j => ['crashed', 'sinking', 'spinout', 'slideoff', 'carrierCrash', 'pieceRide'].includes(j.state); // v1.7.7
    if (_down(this.leader) &&
        ! _down(this.wingman)) {
      this.jets.reverse();
    }
    // No ghost sorties (b): a squadron with no live jets aborts to a
    // failed-sortie state instead of flying attack -> egress -> rtb ->
    // trap -> rearm as if it had flown. 'lost' waits for the wrecks to
    // reach the sea, then the squadron stands down to deckReady with its
    // losses already recorded (remaining was decremented at each crash).
    if (this.state !== 'deckReady' && this.state !== 'launchQueued' && this.state !== 'lost' && this.aliveJets.length === 0) {
      this.state = 'lost'; this.t = 0; this.target = null;
      if (ctx.msg) ctx.msg(`✈ ${this.wing.side === 'player' ? 'Your' : 'Enemy'} flight lost — all jets down (${this.wing.carrier.name})`);
    }
    // v1.5.0 M6: abort-when-crippled — a jet that loses ONE engine, or
    // a fire it cannot put out (burning > 8 s, or intensity >= 0.7),
    // leaves the attack and RTBs with ordnance un-delivered instead of
    // flying the dive on a dead engine. (A lost wing or both engines is
    // already a spin-out, so it never reaches this check.) Counted in
    // cap.ordnanceDenied like the CAP aborts. Once per sortie.
    if (!this._m6Abort && this.loadout !== 'cap' && (this.state === 'ingress' || this.state === 'attack')) {
      const crippled = this.aliveJets.some(j =>
        (j.zones.engineL.hp <= 0) !== (j.zones.engineR.hp <= 0) ||
        (j.fire && (j.fire.t > 8 || j.fire.intensity >= 0.7)));
      if (crippled) {
        this._m6Abort = true;
        const denied = this.aliveJets.reduce((a, j) => a + j.ordnance, 0);
        this.state = 'egress'; this.t = 0;
        if (ctx.cap) ctx.cap.ordnanceDenied += denied;
        if (ctx.msg) ctx.msg(`✈ ${this.wing.side === 'player' ? 'Your' : 'Enemy'} flight aborted its strike — crippled jet RTBing (${denied} ordnance un-delivered)`);
      }
    }
    const carrier = this.homeCarrier;
    const L = this.leader, W = this.wingman;
    // v1.9.4 (items 1+3): deck-jet reconciliation (see _reconcileDeckJets).
    // A jet in a deck-bound state is only ever legal on a live deck, and
    // the carrier-death handlers only resolve deck jets for squadrons in
    // deck states — a squadron in a flying state can still own a
    // deck-bound jet (a single-jet sortie leaves one parked; a rehomed
    // squadron leaves one parked on its old carrier), and if that
    // carrier then dies no handler touches the jet: it freezes in
    // mid-air at its last deck position (the floating-line bug).
    this._reconcileDeckJets(ctx, carrier);
    const seaH = ctx.sea.waveHeight(L.x, L.z, ctx.time);
    const deckY = carrier && carrier.alive ? carrier.deckTopY() : seaH;
    const tgt = this.target;
    const tgtAlive = tgt && tgt.state !== 'gone' && tgt.state !== 'rested' && tgt.state !== 'sinking';
    switch (this.state) {
      case 'launchQueued': {
        this.t += dt;
        // Safety valve: a queue that never fires (carrier/target died
        // and AirWing.update missed it) stands down instead of waiting
        // forever.
        if (this.t > 120) { this.state = 'deckReady'; this.queuedLoadout = null; this.queuedTarget = null; }
        break;
      }
      case 'lost': {
        this.t += dt;
        // Stand down once every wreck is in the sea (group hidden), or
        // on timeout — the jets stay dead; fresh ones are drawn from the
        // wing pool at the next launch.
        if (this.jets.every(j => j.state === 'sinking') || this.t > 15) {
          this.state = 'deckReady'; this.t = 0;
        }
        break;
      }
      case 'catapult': {
        this.t += dt;
        let allClimbing = true;
        this.jets.forEach((j, i) => {
          if (j.state !== 'catapult') return;
          if (j.catT < 0) { j.catT += dt; if (j.catT < 0) { allClimbing = false; return; } j.catT = 0; }
          j.catT += dt;
          const trackLen = Math.abs(CATAPULTS[i].z1 - CATAPULTS[i].z0);
          const a = JET_CATAPULT_SPEED * JET_CATAPULT_SPEED / (2 * trackLen);
          const along = Math.min(trackLen, 0.5 * a * j.catT * j.catT);
          const spd = Math.min(JET_CATAPULT_SPEED, a * j.catT);
          const p = carrier.deckPoint(CATAPULTS[i].x, CATAPULTS[i].z0 - along);
          j.x = p.x; j.y = p.y + 2.4; j.z = p.z;
          j.heading = carrier.heading;
          // v1.9.4 (item 2, HF updateCatapult): sit FLAT on the deck
          // through the whole stroke — pitch/roll from the carrier
          // every frame, not launch-time values. (placeOnDeck sets them
          // once at the hold; as the carrier banks/pitches during the
          // 2.4 s stroke the jet's attitude went stale.)
          j.pitch = carrier.pitch || 0; j.roll = carrier.roll || 0;
          const fx = Math.sin(j.heading), fz = -Math.cos(j.heading);
          j.vx = fx * spd; j.vz = fz * spd; j.vy = 0;
          j.speed = spd;
          // v1.9.4 (item 2, HF updateCatapult): deterministic steam — a
          // burst every 0.12 s, 4 white sprites astern of the jet ON
          // THE TRACK (deck-local z+2 behind it), 3–5 m, life 0.5. The
          // old code rolled one small point-particle at the jet's own
          // position on a random dt*8 chance — sparse, clustered, and
          // invisible in the baseline frames (no steam in any of the 5).
          j.steamT -= dt;
          if (j.steamT <= 0) {
            j.steamT = 0.12;
            const bp = carrier.deckPoint(CATAPULTS[i].x, CATAPULTS[i].z0 - along + 2);
            for (let k = 0; k < 4; k++) {
              ctx.vfx.spawnSprite(bp.x + (Math.random() - 0.5) * 3, bp.y + 0.5 + Math.random(), bp.z + (Math.random() - 0.5) * 3, 0.5, 3 + Math.random() * 2, 3 + Math.random() * 2, 0.5, 0xffffff, 0.5);
            }
          }
          if (along >= trackLen || j.catT >= 6) {
            // v1.9.4 (item 2): inherit the carrier's velocity at the
            // bow — the deck is moving at up to ~22 m/s plus
            // climb/descent, so a bow velocity of forward·75 alone
            // drops ~17 m/s at the bow (baseline probe: jet 74.3 m/s
            // vs carrier 17.3 m/s, same direction — the jet checks
            // relative to the deck it just left). v = carrierVel +
            // forward·75; the +12 rotation is relative to the deck, so
            // vy = carrierVy + 12. (HF omits this — its carriers crawl
            // at sea level; the inheritance is the airborne-moving-deck
            // adaptation.) Launch speed 75, 90 m track, ~2.4 s stroke
            // all UNCHANGED.
            j.state = 'climb';
            j.vx = (carrier.vx || 0) + fx * JET_CATAPULT_SPEED;
            j.vz = (carrier.vz || 0) + fz * JET_CATAPULT_SPEED;
            j.vy = (carrier.vy || 0) + 12;
            j.pitch = 0.35;
          } else allClimbing = false;
        });
        // v1.9.4 (item 2, HF squadron 'catapult' case L6768): a jet
        // already off the bow climbs away NOW, toward the same
        // climb-out aim the 'climb' case uses — it must not fly ~1 s
        // unguided (baseline probe: leader ballistic t 79.9..80.8
        // while the squadron was still 'catapult') while the wingman
        // finishes the stroke.
        for (const j of this.jets) {
          if (j.state !== 'climb') continue;
          const laneX = (this.id === 1 ? -120 : 120) + (this.wing.strikeLaneOffset || 0);
          const aim = carrier.deckPoint(laneX, -160);
          aim.y = deckY + 120 + (this.id - 1) * 60 + (this.wing.strikeAltOffset || 0);
          steerJetTo(j, aim, 120, JET_CRUISE_SPEED, dt, { flight: true, seaH });
        }
        if (allClimbing) { this.state = 'climb'; this.t = 0; }
        break;
      }
      case 'climb': {
        this.t += dt;
        // Climb-out lane (a): each squadron climbs out on its own
        // lateral lane and altitude, so two flights can never sit on the
        // identical climb point even if their timing ever coincides.
        const laneX = (this.id === 1 ? -120 : 120) + (this.wing.strikeLaneOffset || 0);
        const aim = carrier.deckPoint(laneX, -160);
        aim.y = deckY + 120 + (this.id - 1) * 60 + (this.wing.strikeAltOffset || 0);
        L.turnSide = 1;
        steerJetTo(L, aim, 120, JET_CRUISE_SPEED, dt, { flight: true, seaH });
        this._formFly(W, L, dt, ctx, JET_CRUISE_SPEED, seaH);
        // v1.4.0 (item 5) CAP: a patrol flight climbs out to its station
        // instead of ingressing to a target.
        if (L.y > deckY + 60 || this.t > 20) {
          if (this.loadout === 'cap') { this.state = 'patrol'; this.t = 0; this.patT = 0; }
          else { this.state = 'ingress'; this.t = 0; }
        }
        break;
      }
      // v1.4.0 (item 5) CAP patrol: orbit a station 500 m out from the
      // home carrier toward the nearest live enemy carrier, 250 m above
      // the deck, at 350 m radius. The station follows the carrier, so
      // the patrol moves with the fleet. An inbound enemy flight inside
      // trigger range breaks the orbit into an intercept.
      case 'patrol': {
        this.t += dt; this.patT += dt;
        if (!carrier || !carrier.alive) { this.state = 'rtb'; this.t = 0; this.patLeg = 0; break; }
        let sx = carrier.x + Math.sin(carrier.heading) * CAP_PATROL_STATION;
        let sz = carrier.z - Math.cos(carrier.heading) * CAP_PATROL_STATION;
        let bd = 1e18;
        for (const o of ctx.carriers || []) {
          if (o.side === this.wing.side || !o.alive) continue;
          const d = Math.hypot(o.x - carrier.x, o.z - carrier.z);
          if (d < bd) {
            bd = d;
            sx = carrier.x + (o.x - carrier.x) / (d || 1) * CAP_PATROL_STATION;
            sz = carrier.z + (o.z - carrier.z) / (d || 1) * CAP_PATROL_STATION;
          }
        }
        const ang = this.patT * (JET_CRUISE_SPEED / CAP_PATROL_RADIUS);
        const aim = { x: sx + Math.cos(ang) * CAP_PATROL_RADIUS, y: deckY + CAP_PATROL_ALT, z: sz + Math.sin(ang) * CAP_PATROL_RADIUS };
        steerJetTo(L, aim, 150, JET_CRUISE_SPEED, dt, { flight: true, seaH });
        this._formFly(W, L, dt, ctx, JET_CRUISE_SPEED, seaH);
        if (this._capAmmoLeft() > 0) {
          const foe = this._nearestInboundFoe(ctx);
          if (foe) {
            this.state = 'intercept'; this.t = 0; this.interceptTarget = foe.jet;
            if (ctx.cap) ctx.cap.intercepts++;
            if (ctx.msg) ctx.msg(`🛡 CAP intercepting inbound flight — ${Math.round(foe.dOwn)} m out`);
          }
        }
        // Endurance: after a quiet 240 s on station the flight RTBs
        // for relief; the wing relaunches a fresh patrol while CAP is on.
        if (this.t > CAP_PATROL_ENDURANCE_S) { this.state = 'rtb'; this.t = 0; this.patLeg = 0; }
        break;
      }
      // v1.4.0 (item 5) CAP intercept: pure pursuit of the target's
      // CURRENT position (no lead — that is the dogfighting kit's
      // pursuit model, not this one) at attack speed, with gun passes
      // while in range. Breaks off when the target is gone, egressing,
      // beyond the chase limit, out of ammo, or after 120 s — and
      // returns to patrol, not to the deck.
      case 'intercept': {
        this.t += dt;
        const foe = this.interceptTarget;
        const foeSq = foe ? this._sqOfJet(foe) : null;
        let breakOff = !foe || ['crashed', 'sinking', 'spinout'].includes(foe.state)
          || !foeSq || !['ingress', 'attack'].includes(foeSq.state)
          || this._capAmmoLeft() <= 0 || this.t > 120;
        if (!breakOff) {
          let dOwn = 1e18;
          for (const o of ctx.carriers || []) if (o.side === this.wing.side && o.alive) dOwn = Math.min(dOwn, Math.hypot(foe.x - o.x, foe.z - o.z));
          if (dOwn > CAP_BREAKOFF_RANGE) breakOff = true;
        }
        if (breakOff || !carrier || !carrier.alive) {
          // v1.9.2 (G6): BREAKOFF GRACE. The interceptor has been
          // steered onto its target's exact position by pure pursuit,
          // so at breakoff the pair is metres apart — and the commonest
          // breakoff is the target going to 'egress' after its attack.
          // Without a grace period the very next global mid-air check
          // kills both jets (measured: all 4 mid-airs in a 250 s round
          // were CAP-interceptor vs egressing strike jet at t=47).
          // The 5 s grace lets the pair separate (patrol/rtb vs egress).
          this._interceptEndT = ctx.time;
          if (!carrier || !carrier.alive) { this.state = 'rtb'; this.t = 0; this.patLeg = 0; }
          else { this.state = 'patrol'; this.t = 0; }
          this.interceptTarget = null;
          break;
        }
        steerJetTo(L, { x: foe.x, y: foe.y, z: foe.z }, 60, JET_ATTACK_SPEED, dt, { flight: true, seaH });
        this._formFly(W, L, dt, ctx, JET_ATTACK_SPEED, seaH);
        this._capGunPasses(ctx);
        break;
      }
      case 'ingress': {
        this.t += dt;
        if (!tgtAlive) { this.state = 'rtb'; this.t = 0; this.patLeg = 0; break; }
        const dx = tgt.x - L.x, dz = tgt.z - L.z;
        const d = Math.hypot(dx, dz);
        const ux = dx / d, uz = dz / d;
        const altOff = this.wing.strikeAltOffset || 0; // v1.4.0 director route separation
        if (this.loadout === 'asm') {
          const ax = tgt.x - ux * 800, az = tgt.z - uz * 800;
          steerJetTo(L, { x: ax, y: tgt.deckTopY() + 150 + altOff, z: az }, 150, JET_CRUISE_SPEED, dt, { flight: true, seaH });
          this._formFly(W, L, dt, ctx, JET_CRUISE_SPEED, seaH);
          if (d < 1000) { this.state = 'attack'; this.t = 0; }
        } else {
          const ax = tgt.x - ux * 500, az = tgt.z - uz * 500;
          steerJetTo(L, { x: ax, y: tgt.deckTopY() + 60 + altOff, z: az }, 120, JET_CRUISE_SPEED, dt, { flight: true, seaH });
          this._formFly(W, L, dt, ctx, JET_CRUISE_SPEED, seaH);
          if (d < 600) { this.state = 'attack'; this.t = 0; this.attackPhase = 'popup'; this.diveT = 0; }
        }
        if (this.t > 120) { this.state = 'rtb'; this.t = 0; this.patLeg = 0; }
        break;
      }
      case 'attack': {
        this.t += dt;
        if (!tgtAlive) { this.state = 'egress'; this.t = 0; break; }
        if (this.loadout === 'asm') {
          const dx = tgt.x - L.x, dz = tgt.z - L.z;
          const d = Math.hypot(dx, dz);
          const ux = dx / d, uz = dz / d;
          const hold = { x: tgt.x - ux * 800, y: tgt.deckTopY() + 150 + (this.wing.strikeAltOffset || 0), z: tgt.z - uz * 800 };
          steerJetTo(L, hold, 150, JET_ATTACK_SPEED, dt, { flight: true, seaH, attack: true });
          this._formFly(W, L, dt, ctx, JET_ATTACK_SPEED, seaH);
          if (d < 1000 && !L.fired) {
            for (const j of this.aliveJets) {
              if (j.ordnance <= 0) continue;
              ctx.missiles.push(new AntiShipMissile(j.x, j.y, j.z, j.vx, j.vy, j.vz, tgt, ctx));
              j.ordnance = 0; j.fired = true;
            }
          }
          if ((this.aliveJets.length > 0 && this.aliveJets.every(j => j.ordnance <= 0)) || this.t > 15) { this.state = 'egress'; this.t = 0; }
          break;
        }
        // Bomb attack: popup -> dive -> pullout. Both jets use the same
        // per-frame dive aim and the same release gate.
        if (this.attackPhase === 'popup') {
          const dx = tgt.x - L.x, dz = tgt.z - L.z;
          const d = Math.hypot(dx, dz) || 0.001;
          const ux = dx / d, uz = dz / d;
          const aim = { x: L.x + ux * 150, y: tgt.deckTopY() + 180 + (this.wing.strikeAltOffset || 0), z: L.z + uz * 150 };
          steerJetTo(L, aim, 100, JET_CRUISE_SPEED, dt, { flight: true, seaH, attack: true });
          this._formFly(W, L, dt, ctx, JET_CRUISE_SPEED, seaH);
          if (L.y > tgt.deckTopY() + 150 || this.t > 6) { this.attackPhase = 'dive'; this.diveT = 0; }
        } else if (this.attackPhase === 'dive') {
          this.diveT += dt;
          // Leader dives at once; wingman 1.5 s later (time stagger only).
          const diveJets = this.aliveJets.filter(j => j === L || this.diveT >= 1.5);
          for (const j of this.aliveJets) {
            if (diveJets.includes(j)) {
              const aim = this.diveAimPoint(j, ctx);
              steerJetTo(j, aim, 60, JET_DIVE_SPEED, dt, { flight: true, seaH, attack: true, dive: true });
              // Release gate — identical for both jets. Predicted-impact
              // gate (v1 fix): release only when the bomb, if dropped
              // now, would land on the target deck. The old gate checked
              // position only (hd, height, roll) and never whether the
              // velocity pointed at the target, so jets still turning
              // onto the dive — or flying away after overshooting the
              // release point — dropped into the sea. A pure
              // velocity-alignment gate proved too strict in live testing
              // (the jet banks and turns while passing the small release
              // window, so align + pitch + roll rarely coincide even on
              // a good dive, and the wingman almost never qualified).
              // The impact prediction subsumes all of it: integrate the
              // exact AirBomb ballistics (vy -= 9.81 dt, no drag) to the
              // target deck level, lead the target by the fall time, and
              // require the impact inside the deck footprint, with
              // margin for the +/-3 m spawn offset and target motion
              // (|lx| < 34 vs the 40.8 hit bound, |lz| < 150 vs 157.7).
              // Roll is irrelevant — the bomb inherits velocity only.
              // Checked against the TARGET: past the release point the
              // recomputed aim point sits behind the jet, so an
              // aim-point check would also block the legitimate second
              // bomb on the same pass.
              const deckY2 = tgt.deckTopY();
              const dy = j.y - deckY2;
              let impactOnDeck = false;
              if (dy > 5 && j.vy < -5) {
                const tFall = (j.vy + Math.sqrt(j.vy * j.vy + 19.62 * dy)) / 9.81;
                if (tFall > 0) {
                  const ix = j.x + j.vx * tFall, iz = j.z + j.vz * tFall;
                  const tx = tgt.x + tgt.vx * tFall, tz = tgt.z + tgt.vz * tFall;
                  const dx = ix - tx, dz = iz - tz;
                  const h = tgt.heading;
                  const lx = dx * Math.cos(h) + dz * Math.sin(h);
                  const lz = -dx * Math.sin(h) + dz * Math.cos(h);
                  impactOnDeck = Math.abs(lx) < 34 && Math.abs(lz) < 150;
                }
              }
              const hd = Math.hypot(tgt.x - j.x, tgt.z - j.z);
              if (!j.fired && j.ordnance > 0 && impactOnDeck && hd <= 300) {
                j.fired = true; j.ordnance -= 1;
                const err = this.wing.skill ? this.wing.skill.aimErr : 3;
                const ex = (Math.random() - 0.5) * 2 * err, ez = (Math.random() - 0.5) * 2 * err;
                ctx.bombs.push(new AirBomb(j.x + ex, j.y, j.z + ez, j.vx, j.vy, j.vz, tgt, ctx, this.wing.side + '/' + (j === L ? 'leader' : 'wingman')));
                if (j.ordnance > 0) { /* second bomb next pass */ j.fired = false; }
              }
            } else {
              // Wingman holds on the echelon slot until its dive starts.
              this._formFly(j, L, dt, ctx, JET_CRUISE_SPEED, seaH);
            }
          }
          if (this.diveT > 3.5 || (this.aliveJets.length > 0 && this.aliveJets.every(j => j.ordnance <= 0))) { this.attackPhase = 'pullout'; this.t = 0; }
          if (this.diveT > 20) { this.attackPhase = 'pullout'; this.t = 0; }
        } else { // pullout
          const dx = tgt.x - L.x, dz = tgt.z - L.z;
          const d = Math.hypot(dx, dz) || 0.001;
          const ux = dx / d, uz = dz / d;
          const aim = { x: tgt.x + ux * 600, y: tgt.deckTopY() + 200, z: tgt.z + uz * 600 };
          steerJetTo(L, aim, 100, JET_ATTACK_SPEED, dt, { flight: true, seaH, pullout: true, attack: true });
          this._formFly(W, L, dt, ctx, JET_ATTACK_SPEED, seaH);
          // v1.9.2 (G7, Hurricane L6949-6960): pull-out flares on BOTH
          // jets, gold-white at ~0.15 s cadence. Was leader-only orange
          // particles at a random rate. A squadron timer, NOT the jet's
          // flareT — setting that would decoy SAMs (0.4) and change AD
          // outcomes; these flares are visual only.
          this._pullFlareT = (this._pullFlareT || 0) - dt;
          if (this._pullFlareT <= 0) {
            this._pullFlareT = 0.15;
            for (const j of this.aliveJets) {
              for (let i = 0; i < 3; i++) ctx.vfx.spawnParticle(j.x, j.y, j.z, (Math.random() - 0.5) * 4, -2 - Math.random() * 2, (Math.random() - 0.5) * 4, 0.6, 1, 0.85, 0.4, 0);
            }
          }
          if (this.t > 3) { this.state = 'egress'; this.t = 0; }
        }
        break;
      }
      case 'egress': {
        this.t += dt;
        const altOff = this.wing.strikeAltOffset || 0; // v1.4.0 director route separation
        if (tgtAlive) {
          const dx = L.x - tgt.x, dz = L.z - tgt.z;
          const d = Math.hypot(dx, dz) || 0.001;
          steerJetTo(L, { x: tgt.x + dx / d * 800, y: tgt.deckTopY() + 200 + altOff, z: tgt.z + dz / d * 800 }, 150, JET_CRUISE_SPEED, dt, { flight: true, seaH });
        } else {
          steerJetTo(L, { x: L.x + 500, y: deckY + 150 + altOff, z: L.z }, 150, JET_CRUISE_SPEED, dt, { flight: true, seaH });
        }
        this._formFly(W, L, dt, ctx, JET_CRUISE_SPEED, seaH);
        if (this.t > 8 || !tgtAlive) { this.state = 'rtb'; this.t = 0; this.patLeg = 0; }
        break;
      }
      case 'rtb': {
        this.t += dt;
        if (!carrier || !carrier.alive) {
          // Re-home to another live carrier of the same side, else divert.
          const other = this.wing.findOtherCarrier();
          if (other) { this.wing.rehomeTo(other, ctx, this); break; }
          this.state = 'divert'; this.t = 0; break;
        }
        // Per-squadron pattern offset: squadrons of one wing must not
        // fly the identical rtb legs to the same carrier, or their jets
        // converge on the same points and die to the mid-air rule (seen
        // in 2v2 runs: two wingmen collided in rtb, and two leaders +
        // two wingmen collided on the shared trap final). The offset is
        // per squadron index within the wing, so it stays unique even
        // after rehoming moves squadrons between wings.
        const rtbIdx = this.wing.squadrons.indexOf(this);
        const latOff = (rtbIdx % 2 === 0 ? -1 : 1) * Math.ceil(rtbIdx / 2) * 220;
        const altOff = rtbIdx * 45;
        // v1.5.0 M4: real carrier landing pattern (Hurricane L6856-6881),
        // not four rectangular legs — downwind (port, opposite course,
        // bow-side entry) -> base turn -> final on the angled deck.
        // Legs are carrier-local (lx across, lz along, bow -lz — the
        // same mapping as Hurricane's patPt): leg 0 downwind entry
        // abeam the bow, leg 1 downwind abeam the stern, leg 2 base,
        // leg 3 final. Altitudes are above the deck (Hurricane's are
        // above the sea — helicarrier decks fly at ~350 m, so sea
        // altitudes would put the pattern under the ship). Per-squadron
        // latOff is halved here: the full +/-220 m would flip odd
        // squadrons to the starboard side of the pattern.
        const legs = [
          { lx: -190, lz: -60, alt: 45 }, { lx: -190, lz: 300, alt: 45 },
          { lx: 30, lz: 360, alt: 40 }, { lx: -8, lz: 210, alt: 30 },
        ];
        const leg = legs[Math.min(this.patLeg, 3)];
        const pt = carrier.deckPoint(leg.lx + latOff * 0.5, leg.lz);
        pt.y = carrier.deckTopY() + leg.alt + altOff;
        steerJetTo(L, pt, 90, JET_CRUISE_SPEED, dt, { flight: true, seaH });
        this._formFly(W, L, dt, ctx, JET_CRUISE_SPEED, seaH);
        const dP = Math.hypot(pt.x - L.x, pt.y - L.y, pt.z - L.z);
        if (dP < (this.patLeg === 2 ? 90 : 70)) this.patLeg++;
        if (this.patLeg >= 3) {
          const dC = Math.hypot(carrier.x - L.x, carrier.z - L.z);
          if (dC < 700 && !this._trapBusy()) { this.state = 'trap'; this.t = 0; }
        }
        if (this.t > 180 && !this._trapBusy()) { this.state = 'trap'; this.t = 0; }
        break;
      }
      case 'trap': {
        this.t += dt;
        // v1.5.0 R5: no landing clearance on a sinking carrier — a
        // flight on final crashes INTO the deck (Hurricane
        // crashIntoCarrier) when the deck is still there, and diverts
        // only when the carrier is fully gone. (handleCarrierFalling
        // normally catches this first, from the carrier's own update;
        // this is the belt-and-braces path for a carrier that dies
        // without it.)
        if (!carrier || !carrier.alive) {
          if (carrier && carrier.state !== 'gone' && carrier.state !== 'rested') {
            this.aliveJets.forEach(j => j.crashIntoCarrier(carrier, ctx));
            this.state = 'lost'; this.t = 0; this.target = null;
          } else { this.state = 'divert'; this.t = 0; }
          break;
        }
        // 5.7 deg glide slope, 300 m behind the carrier.
        const back = carrier.deckPoint(0, 300);
        back.y = carrier.deckTopY() + 30;
        const wire = carrier.deckPoint(WIRE.x, WIRE.z);
        wire.y = carrier.deckTopY() + 1;
        const dW = Math.hypot(wire.x - L.x, wire.z - L.z);
        const k = 1 - Math.min(1, dW / 300);
        const aim = {
          x: back.x + (wire.x - back.x) * k,
          y: back.y + (wire.y - back.y) * k,
          z: back.z + (wire.z - back.z) * k,
        };
        steerJetTo(L, aim, 30, JET_TRAP_SPEED, dt, { flight: true, seaH, trap: true });
        this._formFly(W, L, dt, ctx, JET_TRAP_SPEED, seaH);
        if (dW < 12 && Math.abs(L.y - wire.y) < 15) {
          // Caught the wire — but only LIVE jets trap. A crashed jet is
          // dead: it never taxis, never rearms, and is never resurrected
          // by this handler (c).
          this.state = 'taxi'; this.t = 0;
          this.aliveJets.forEach((j, i) => {
            j.state = 'taxi'; j.rolloutV = 28; j.rolloutZ = WIRE.z + i * 25;
            const p = carrier.deckPoint(WIRE.x, j.rolloutZ);
            j.x = p.x; j.y = p.y + 2.4; j.z = p.z; j.heading = carrier.heading; j.vx = 0; j.vy = 0; j.vz = 0;
            j.deckLocal = { lx: WIRE.x, lz: j.rolloutZ, carrier }; // v1.3.0 (J): taxi rides the deck
          });
        } else {
          const l = carrier.localFromWorld(L.x, L.z);
          // Bolter: overshoot PAST the wire toward the bow. Final comes
          // from astern (lz 300 -> 120, wire at 120, bow at -lz), so a
          // missed wire is lz BELOW the wire, not above it. (The old
          // `lz > WIRE.z + 60` was true for the whole approach, so every
          // trap attempt boltered on entry.)
          if (l.lz < WIRE.z - 60) { this.state = 'rtb'; this.t = 0; this.patLeg = 1; } // bolter
        }
        // v1.9.4 (item 1, second desync — found by the v194-scan re-audit):
        // the 90 s trap timeout MUST NOT fire in the same update as a
        // wire catch. The catch above sets state='taxi' (jets 'taxi'),
        // but this line ran unguarded afterwards, so a flight whose
        // final lasted > 90 s caught the wire and was instantly reset
        // to 'rtb' with its jets still 'taxi' — the squadron then flew
        // the return pattern in its head while both jets rode the deck
        // (steerJetTo drives the taxi leader nowhere, _formFly skips
        // deck-bound jets), and rtb t>180 -> trap -> t>90 -> rtb looped
        // forever: the squadron never rearmed or launched again.
        // Probed pre-fix in a natural round: ENEMY-2 sq2, sq 'rtb' +
        // jets 19/20 'taxi' on a live deck, flagged 44 times over
        // t=626..702 with the jets riding the deck at carrier speed.
        if (this.state === 'trap' && this.t > 90) { this.state = 'rtb'; this.t = 0; this.patLeg = 1; }
        break;
      }
      case 'taxi': {
        this.t += dt;
        if (this.t > 2) { this.state = 'rearm'; this.rearmT = 20; }
        break;
      }
      case 'rearm': {
        this.rearmT -= dt;
        this.jets.forEach(j => { if (j.state === 'taxi') j.state = 'rearm'; });
        if (this.rearmT <= 0) {
          this.state = 'deckReady';
          // Only jets that actually trapped come back. A crashed jet
          // stays dead here too — its slot is refilled from the wing
          // pool at the next launch, never silently revived (c).
          this.jets.forEach(j => { if (j.state === 'taxi' || j.state === 'rearm') { j.ordnance = 2; j.hp = 100; j.state = 'deck'; j.group.visible = true; for (const k in j.zones) j.zones[k].hp = j.zones[k].max; j.fire = null; j.spinOut = false; j.rollBias = 0; j.speedMul = 1; j.turnMul = 1; } }); // v1.9.2 (G4): rearmed jets stay PARKED and VISIBLE on the deck at their rollout spot — they were hidden until the next launch.
        }
        break;
      }
      case 'divert': {
        this.t += dt;
        const cx = carrier ? carrier.x : L.x, cz = carrier ? carrier.z : L.z;
        const ang = this.t * 0.05;
        // Per-squadron divert circle: two squadrons diverting together
        // would otherwise circle the identical point (same angle, same
        // radius) and converge on the mid-air rule — same family as the
        // rtb/trap fix. Opposite side of the circle + wider radius per
        // squadron index keeps every diverting flight hundreds of metres
        // from the others.
        const dvIdx = this.wing.squadrons.indexOf(this);
        const dvAng = ang + dvIdx * Math.PI;
        const dvR = 400 + dvIdx * 150;
        steerJetTo(L, { x: cx + Math.cos(dvAng) * dvR, y: (carrier ? carrier.deckTopY() : seaH) + 150, z: cz + Math.sin(dvAng) * dvR }, 100, JET_CRUISE_SPEED, dt, { flight: true, seaH });
        this._formFly(W, L, dt, ctx, JET_CRUISE_SPEED, seaH);
        if (this.t > 30) {
          const other = this.wing.findOtherCarrier();
          if (other) this.wing.rehomeTo(other, ctx, this);
          else this.jets.forEach(j => { if (j.state !== 'crashed') j.crash('ditched — no deck left', ctx); });
        }
        break;
      }
    }
    for (const j of this.jets) j.update(dt, ctx);
  }
  // One squadron on the trap final at a time per wing: the glide slope
  // is a single line to a single wire, and two squadrons on it together
  // converge on the same point. A squadron holds in rtb until the final
  // is free (the trapping squadron always leaves 'trap' within 90 s —
  // catch, bolter, timeout, or 'lost' — so the hold cannot deadlock).
  _trapBusy() {
    return this.wing.squadrons.some(s => s !== this && s.state === 'trap');
  }
  // v1.9.4 (items 1+3): deck-jet reconciliation. A jet in a deck-bound
  // state (deck/taxi/rearm/catapult) is only ever legal on a live deck:
  // rideDeck carries it while its carrier is 'alive'/'falling', and the
  // carrier-death handlers (handleCarrierFalling/Breakup/Sinking)
  // resolve deck jets for squadrons in deck states. But a squadron in a
  // flying state can still own a deck-bound jet — a single-jet sortie
  // leaves one parked (legal while its carrier lives), and a rehomed
  // squadron leaves one parked on its old carrier — and if that carrier
  // then dies, no handler touches the jet: it freezes in mid-air at its
  // last deck position (the floating-line bug: a wingman probed frozen
  // 28 game-s at deck altitude over the sea). Reconcile every frame:
  // a deck-bound jet whose deck is gone resolves the same way the
  // carrier handlers resolve deck jets — slide off a sinking/capsizing
  // deck, ditch once the deck is gone — and a deck-bound jet found in
  // the AIR (far from any deck footprint) with a flying squadron joins
  // the flight as 'climb' instead of being killed for a stale state.
  // Jets on a live deck are left alone. The slide-off/crash calls are
  // idempotent (both guard on jet state), so a jet the carrier handlers
  // already resolved is skipped here.
  _reconcileDeckJets(ctx, carrier) {
    const DECK_JET = ['deck', 'taxi', 'rearm', 'catapult'];
    const FLY_SQ = ['climb', 'ingress', 'attack', 'egress', 'rtb', 'trap', 'patrol', 'intercept', 'divert'];
    // v1.9.4 (item 1, belt-and-braces for the trap-timeout desync):
    // if EVERY live jet of this squadron is 'taxi'/'rearm' on a live
    // deck while the squadron itself is in a flying state, the
    // squadron has desynced from its jets (the trap-timeout overwrite
    // above, or any equivalent path) — rejoin it to the jets' state
    // so the taxi -> rearm -> deckReady cycle completes and the
    // squadron can launch again. Deliberately NOT applied when any
    // jet is 'deck' (a single-jet sortie legitimately leaves one jet
    // parked while its leader flies) or 'catapult', and not when any
    // jet is actually flying — then the squadron state is correct.
    if (FLY_SQ.includes(this.state)) {
      const live = this.jets.filter(j => !['crashed', 'sinking', 'spinout'].includes(j.state));
      if (live.length && live.every(j => j.state === 'taxi' || j.state === 'rearm')) {
        const dc = live[0].deckLocal ? live[0].deckLocal.carrier : null;
        if (dc && (dc.state === 'alive' || dc.state === 'falling') && live.every(j => j.deckLocal && j.deckLocal.carrier === dc)) {
          this.state = live.some(j => j.state === 'taxi') ? 'taxi' : 'rearm';
          this.t = 0;
          if (this.state === 'rearm') this.rearmT = 20;
        }
      }
    }
    for (const j of this.jets) {
      if (!DECK_JET.includes(j.state)) continue;
      const dc = j.deckLocal ? j.deckLocal.carrier : null;
      // v1.9.5 (item 1): a 'catapult' jet is only ever moved by its
      // squadron's 'catapult' case — FighterJet.update has no
      // 'catapult' branch. If the squadron left 'catapult' (carrier
      // death resets it to 'deckReady'; a zero-throttle recovery leaves
      // it there), the jet freezes mid-stroke wherever it stopped, even
      // on a live deck: D3 probed it — two jets frozen at (-550, 523)
      // while their carrier fell 524 -> 451 m. Re-park it in place:
      // state 'deck' with deckLocal recomputed from its CURRENT
      // position, so rideDeck carries it with the carrier (down through
      // a fall, off at water impact via the normal deck-jet paths) and
      // the squadron can launch it again. No teleport: deckLocal is the
      // jet's actual current deck position, not the launch hold (the
      // stroke never updates deckLocal, so a bare state flip would snap
      // the jet back to the hold).
      if (j.state === 'catapult' && this.state !== 'catapult' && dc && (dc.state === 'alive' || dc.state === 'falling')) {
        const l = dc.localFromWorld(j.x, j.z);
        j.deckLocal = { lx: l.lx, lz: l.lz, carrier: dc };
        j.state = 'deck';
        j.catT = 0;
      }
      // A live deck ('alive' or 'falling' — rideDeck's own gate) carries
      // the jet; a parked jet on ANY live carrier is legal basing.
      if (dc && (dc.state === 'alive' || dc.state === 'falling')) continue;
      // No live deck. Is the jet actually ON that (dying/gone) deck, or
      // in the air with a stale deck-bound state? Within the deck
      // footprint and near deck height it is a deck jet; anything else
      // is airborne and joins the flight.
      let onDeck = false;
      if (dc && dc.group) {
        const l = dc.localFromWorld(j.x, j.z);
        const deckY = dc.y + (dc.deckYAt ? dc.deckYAt(l.lz) : 0);
        onDeck = Math.abs(l.lx) <= 34 && Math.abs(l.lz) <= 166 && Math.abs(j.y - deckY) < 40;
      }
      if (onDeck) {
        if (dc.state === 'sinking' || dc.state === 'capsizing') j.startSlideOff(dc, ctx);
        else j.crash('lost with ' + dc.name, ctx);
      } else if (FLY_SQ.includes(this.state)) {
        // Airborne with a stale deck-bound state (e.g. the leader of a
        // desynced squadron flying the return pattern): join the flight
        // at its current position and velocity — no teleport, steering
        // resumes from here.
        j.state = 'climb';
      }
      // Otherwise (deck-bound, no deck, not on a deck footprint,
      // squadron not flying): leave it — the next carrier-handler pass
      // or launch resolves it.
    }
  }
  _formFly(wingman, leader, dt, ctx, speed, seaH) {
    if (!wingman || wingman.state === 'crashed' || wingman.state === 'sinking' || wingman.state === 'spinout') return;
    if (wingman.state === 'deck' || wingman.state === 'catapult' || wingman.state === 'taxi' || wingman.state === 'rearm') return;
    const fx = Math.sin(leader.heading), fz = -Math.cos(leader.heading);
    const rx = Math.cos(leader.heading), rz = Math.sin(leader.heading);
    const o = wingman.formOffset;
    // v1.5.0 M3 (Hurricane setFormationAim L7019-7050): echelon
    // step-down — wingman 3 m below the leader, out of the wake — and
    // trail-in-turn: when the leader rolls hard (|roll| > 0.5) the
    // wingman falls to trail (0 right, -30 behind) instead of cutting
    // the corner across the leader's nose. Formation states only.
    const trail = Math.abs(leader.roll || 0) > 0.5;
    const ox = trail ? 0 : o.x, oz = trail ? -30 : o.z;
    const aim = {
      x: leader.x + rx * ox + fx * oz,
      y: leader.y - 3,
      z: leader.z + rz * ox + fz * oz,
    };
    // v1.7.0 B4: slot-velocity lead — the slot moves with the leader, so
    // aim half a second ahead of the leader's velocity instead of at the
    // slot's current position (cuts the corner-cutting / slot chase).
    aim.x += (leader.vx || 0) * 0.5; aim.y += (leader.vy || 0) * 0.5; aim.z += (leader.vz || 0) * 0.5;
    // Formation separation: the slot swings around the leader whenever
    // the leader turns, and a wingman chasing it can cut the corner
    // straight through the leader's position — inside the 10 m mid-air
    // radius (seen: 12 m in climb, and a leader/wingman trap-phase
    // collision that killed a whole squadron). Inside 60 m of the
    // leader the wingman aims AWAY from the leader instead of at the
    // slot, so the pair can never close to the kill radius. The 60 m
    // trigger leaves margin for one long (0.8 s) step at trap speed.
    const dx = wingman.x - leader.x, dy = wingman.y - leader.y, dz = wingman.z - leader.z;
    const d = Math.hypot(dx, dy, dz);
    if (d < 60) {
      const ux = d > 0.01 ? dx / d : rx, uy = d > 0.01 ? dy / d : 0, uz = d > 0.01 ? dz / d : rz;
      const push = 60 - d + 20;
      aim.x = wingman.x + ux * push;
      aim.y = wingman.y + uy * push;
      aim.z = wingman.z + uz * push;
    }
    wingman.turnSide = leader.turnSide;
    // v1.5.0 M3: wingman formation speed cap (Hurricane L5737/L7045):
    // leader speed + a closure margin that shrinks to zero as the
    // wingman reaches its slot, so it can close a launch gap but never
    // outruns the leader into a mid-air. Formation states only
    // (climb/ingress/egress/rtb/patrol/intercept); cleared in dive/trap
    // where the wingman flies its own aim / the glide slope. The 60 m
    // push-away above stays as the last-resort guard.
    let flySpeed = speed;
    const _form = ['climb', 'ingress', 'egress', 'rtb', 'patrol', 'intercept'].includes(this.state);
    if (_form) {
      const dSlot = Math.hypot(aim.x - wingman.x, aim.y - wingman.y, aim.z - wingman.z);
      wingman.formCap = leader.speed + Math.min(10, Math.max(0, (dSlot - 15) * 0.25));
      flySpeed = Math.min(speed, wingman.formCap);
    } else {
      wingman.formCap = undefined;
    }
    steerJetTo(wingman, aim, 60, flySpeed, dt, { flight: true, seaH });
    wingman.state = leader.state;
  }
}

export class AirWing {
  constructor(carrier, jetTemplate, side, skill) {
    this.carrier = carrier;
    this.jetTemplate = jetTemplate;
    this.side = side;
    this.skill = skill || null; // enemy skill tiers only; player wings: null (aimErr 3 m)
    this.remaining = AIR_WING_TOTAL;
    this.squadrons = [new AirSquadron(this, 1), new AirSquadron(this, 2)];
    // v1.4.0 (item 3) director-assigned strike separation: the enemy
    // director gives each carrier its own climb-out lane / ingress
    // altitude step so flights from different carriers never share a
    // transit line. Player wings stay 0. Set by directorEvaluate.
    this.strikeLaneOffset = 0;
    this.strikeAltOffset = 0;
    this._directorLaneSet = false;
    this.catapultClearAt = 0; // game time until which the catapults are reserved (see launch)
    this.lostLog = []; // {reason, remaining} per jet lost — honest loss accounting
    // v1.4.0 (item 5) CAP: while capOn, the wing keeps one squadron on
    // standing patrol (auto-launch + relief rotation, see update()).
    // Player-only in practice — the enemy director never orders CAP.
    this.capOn = false;
    carrier.wing = this;
  }
  // v1.9.2 (G4, Hurricane L1673-1693 + L6354): PARKED JETS. A wing's
  // jets sit visibly on the deck between sorties — Hurricane's decks
  // always show parked jets (7 baked into the carrier model + the
  // squadron jets at DECK_PARK). Our decks were EMPTY until a launch.
  // Parked jets ride the deck via rideDeck (state 'deck'), slide off
  // if she sinks and ride her down if she falls — the existing deck-jet
  // paths, now with a deckLocal set from the start.
  parkJets(scene) {
    for (const s of this.squadrons) {
      s.jets.forEach((j, i) => {
        if (j.state !== 'deck') return;
        s._parkJet(j, i, this.carrier);
        if (scene) scene.add(j.group);
      });
    }
  }
  // v1.9.5 (item 1): attract-scene teardown — the inverse of parkJets.
  // startGame's attract branch removed only the carrier groups from the
  // scene; the parked jet groups are separate scene children, so the
  // attract wings' jets (4 per wing, 8 per side) stayed frozen in the
  // scene at deck altitude (~550 m) with no carrier — the floating line,
  // including in all-BB rounds whose fleets have no wings at all (HUD
  // ✈ 0 while 16 jets hung in the air). Remove every jet group this wing
  // owns and hide it, so a disposed wing can never leave a visible jet
  // behind. The wing object itself is dropped with its carrier.
  disposeJets(scene) {
    for (const s of this.squadrons) {
      for (const j of s.jets) {
        if (j.group) {
          if (scene) scene.remove(j.group);
          j.group.visible = false;
        }
      }
    }
  }
  airborneCount() {
    let n = 0;
    for (const s of this.squadrons) for (const j of s.jets) if (['climb', 'ingress', 'attack', 'egress', 'rtb', 'trap', 'divert', 'spinout'].includes(j.state)) n++;
    return n;
  }
  availableToLaunch() { return Math.max(0, this.remaining - this.airborneCount()); }
  launch(loadout, target, ctx) {
    // (d) Catapult guard: while a squadron of this wing is still on its
    // catapult stroke / in the first seconds of climb, a second launch
    // is QUEUED, not fired — the player can no longer kill their own
    // wing by double-clicking Launch. Returns true (launched now),
    // 'queued' (will launch when the catapult clears), or false.
    const now = ctx && typeof ctx.time === 'number' ? ctx.time : 0;
    if (this.squadrons.some(s => s.state === 'launchQueued')) return 'queued';
    const busy = now < this.catapultClearAt;
    for (const s of this.squadrons) {
      if (s.state !== 'deckReady') continue;
      if (busy) { s.queueLaunch(loadout, target); return 'queued'; }
      return s.launch(loadout, target, ctx);
    }
    return false;
  }
  recallAll() { for (const s of this.squadrons) s.recall(); }
  // v1.4.0 (item 5) CAP: launch a patrol flight — same catapult guard
  // as a strike launch (queued while the catapults are busy), but with
  // a null target: a CAP flight defends a station, not a carrier.
  launchCAP(ctx) {
    const now = ctx && typeof ctx.time === 'number' ? ctx.time : 0;
    if (this.squadrons.some(s => s.state === 'launchQueued')) return 'queued';
    const busy = now < this.catapultClearAt;
    for (const s of this.squadrons) {
      if (s.state !== 'deckReady') continue;
      if (busy) { s.queueLaunch('cap', null); return 'queued'; }
      return s.launch('cap', null, ctx);
    }
    return false;
  }
  recallCAP() { for (const s of this.squadrons) if (s.loadout === 'cap') s.recall(); }
  onJetLost(jet) {
    this.remaining = Math.max(0, this.remaining - 1);
    this.lostLog.push({ reason: jet.crashReason || 'lost', remaining: this.remaining });
  }
  findOtherCarrier() {
    if (!this._fleet) return null;
    return this._fleet.find(c => c.side === this.side && c.alive && c !== this.carrier) || null;
  }
  // v1.9.4 (item 3): rehome the squadron that ASKED (the one returning
  // with no home), not the first non-deckReady squadron in the array —
  // the old pick could yank a strike squadron mid-attack while the
  // diverting squadron it was meant for kept circling with no home.
  // Callers pass `this`; the fallback keeps the old behaviour for any
  // caller that does not.
  rehomeTo(other, ctx, sq) {
    sq = sq || this.squadrons.find(s => s.state !== 'deckReady');
    if (!sq) return;
    // Move the squadron's live jets to the other carrier's wing.
    const otherWing = other.wing;
    if (!otherWing) return;
    const aliveN = sq.aliveJets.length;
    otherWing.remaining += aliveN; // may exceed 12 — allowed (Hurricane rule)
    sq.wing = otherWing;
    sq.jets.forEach(j => { j.wing = otherWing; }); // loss accounting follows the jet
    otherWing.squadrons.push(sq);
    this.squadrons = this.squadrons.filter(s => s !== sq);
    sq.state = 'rtb'; sq.t = 0; sq.patLeg = 0;
  }
  // v1.7.7: the carrier is FALLING (freefall, intact). Deck jets RIDE
  // her down — they are solid objects on a falling solid object, so
  // they keep their deck position and follow the deck's list, tilt and
  // descent via rideDeck (which now runs while the carrier is
  // 'falling'). They do NOT slide off: in freefall the effective
  // gravity in the ship's frame is near zero, so there is nothing to
  // slide them. Parked jets that were never placed get put on the
  // falling deck first (spread along the deck like a parked row —
  // j.id, not the per-squadron index, so the four jets take four
  // distinct spots) and ride from there. A flight on final still
  // crashes INTO the deck and rides the wreck down (Hurricane
  // crashIntoCarrier — the carrierCrash branch follows the falling
  // deck via deckPoint). Squadron state still resets to deckReady so
  // a recovered carrier can launch again.
  handleCarrierFalling(ctx) {
    for (const s of this.squadrons) {
      if (['deckReady', 'rearm', 'taxi', 'catapult', 'launchQueued'].includes(s.state)) {
        s.jets.forEach(j => {
          if (['crashed', 'sinking', 'spinout', 'slideoff', 'carrierCrash', 'pieceRide'].includes(j.state)) return;
          if (!j.deckLocal) {
            const slot = j.id % 4;
            j.placeOnDeck(this.carrier, (slot - 1.5) * 14, -120 + slot * 80);
          }
        });
        s.state = 'deckReady';
        s.queuedLoadout = null; s.queuedTarget = null;
      } else if (s.state === 'trap') {
        // A flight on final to a falling deck does NOT trap — it
        // crashes INTO the deck and rides the wreck down (Hurricane
        // crashIntoCarrier).
        s.jets.forEach(j => { if (!['crashed', 'sinking', 'spinout', 'slideoff', 'carrierCrash', 'pieceRide'].includes(j.state)) j.crashIntoCarrier(this.carrier, ctx); });
        s.state = 'lost'; s.t = 0; s.target = null;
      } else if (s.state === 'rtb') {
        s.state = 'divert'; s.t = 0;
      }
    }
  }
  // v1.7.7: the carrier is BREAKING UP (first release). Every deck jet
  // goes with the deck piece it was on — it transfers to that piece
  // (transferToPiece) and rides it down, crashing/sinking with it.
  // The lookup is by d-units (d = -lz): the plan segments partition
  // the hull in d, so the jet's segment is the one with lo <= -lz <=
  // hi. Three exceptions: (a) the CRIPPLED CORE segment (plan.coreIdx)
  // stays as the intact carrier group — jets on it keep riding the
  // group via rideDeck, they do not transfer to a held piece that is
  // about to be removed; (b) a PULVERISED segment has no piece — the
  // deck under the jet is gone, so it crashes in place; (c) a jet over
  // a destroyed gap (no segment covers its d) also crashes. A flight
  // on final crashes into the deck and then transfers to the piece
  // under its impact point, the same as a deck jet. Called from
  // updateBreakup AFTER the held pieces are built and shown, so every
  // segment has a _heldPiece to transfer to.
  handleCarrierBreakup(ctx) {
    const carrier = this.carrier;
    const plan = carrier._breakPlan;
    if (!plan) { this.handleCarrierFalling(ctx); return; }
    const segFor = (lz) => {
      const d = -lz;
      return plan.segments.find(sg => !sg.pulverised && d >= sg.lo && d <= sg.hi) || null;
    };
    // v1.7.7 (item 2 fix): the piece carrying a segment is its HELD
    // piece while it is still attached — but the segment that triggered
    // the first release has ALREADY let go by the time this runs (its
    // _heldPiece is null and its piece is a free piece in
    // carrier.pieces). A jet over that segment must transfer to the
    // released piece, not crash: the deck under it is not destroyed,
    // it just already let go. Only a jet with genuinely no piece
    // (no segment covers it) crashes. Assembly pieces (island/pod)
    // carry an assembly tag; hull sections do not, so the lookup
    // matches hull sections only.
    const pieceFor = (seg) => {
      if (!seg) return null;
      if (seg._heldPiece) return seg._heldPiece;
      return carrier.pieces.find(p => !p.assembly && p.segLo === seg.lo && p.segHi === seg.hi) || null;
    };
    const transferJet = (j) => {
      if (['crashed', 'sinking', 'spinout', 'slideoff', 'carrierCrash', 'pieceRide'].includes(j.state)) return;
      if (!j.deckLocal) {
        const slot = j.id % 4;
        j.placeOnDeck(carrier, (slot - 1.5) * 14, -120 + slot * 80);
      }
      // The segment under the jet's CURRENT position (not its parked
      // deckLocal — a catapulting jet has moved along the deck since
      // it was parked, and its piece is the one under it now).
      const cur = carrier.localFromWorld(j.x, j.z);
      const seg = segFor(cur.lz);
      if (!seg) {
        j.crash('deck destroyed under ' + carrier.name, ctx);
        return;
      }
      if (plan.segments.indexOf(seg) === plan.coreIdx) return; // core: keeps riding the group
      const piece = pieceFor(seg);
      if (!piece) {
        j.crash('deck destroyed under ' + carrier.name, ctx);
        return;
      }
      j.transferToPiece(piece, ctx);
    };
    for (const s of this.squadrons) {
      if (['deckReady', 'rearm', 'taxi', 'catapult', 'launchQueued'].includes(s.state)) {
        s.jets.forEach(j => transferJet(j));
        s.state = 'deckReady';
        s.queuedLoadout = null; s.queuedTarget = null;
      } else if (s.state === 'trap') {
        s.jets.forEach(j => {
          if (['crashed', 'sinking', 'spinout', 'slideoff', 'carrierCrash', 'pieceRide'].includes(j.state)) return;
          j.crashIntoCarrier(carrier, ctx);
          // The wreck anchors to the deck at the impact point — now
          // transfer that anchor to the piece under the impact point
          // (held or already released — see pieceFor above).
          const seg = segFor(j.carrierCrashLocal ? j.carrierCrashLocal.lz : 0);
          if (seg && plan.segments.indexOf(seg) !== plan.coreIdx) {
            const piece = pieceFor(seg);
            if (piece) j.transferToPiece(piece, ctx);
          }
        });
        s.state = 'lost'; s.t = 0; s.target = null;
      } else if (s.state === 'rtb') {
        s.state = 'divert'; s.t = 0;
      }
    }
  }
  // v1.7.7: the carrier is SINKING or CAPSIZING (water). The old
  // v1.5.0 R5 behaviour, unchanged — Hurricane parity: deck jets SLIDE
  // off the tilting deck (startSlideOff) instead of crash()ing in
  // place, when they have a deck position; never-placed parked jets
  // are put on the deck first, then crash as before (the jet goes down
  // with the ship and the slick lands at the wreck, not the origin).
  // A flight on final crashes INTO the sinking deck and rides the
  // wreck down.
  handleCarrierSinking(ctx) {
    for (const s of this.squadrons) {
      if (['deckReady', 'rearm', 'taxi', 'catapult', 'launchQueued'].includes(s.state)) {
        s.jets.forEach(j => {
          if (['crashed', 'sinking', 'spinout', 'slideoff', 'carrierCrash', 'pieceRide'].includes(j.state)) return;
          if (j.deckLocal) j.startSlideOff(this.carrier, ctx);
          else {
            const slot = j.id % 4;
            const p = this.carrier.deckPoint((slot - 1.5) * 14, -120 + slot * 80);
            j.x = p.x; j.y = p.y + 2.4; j.z = p.z;
            j.crash('lost with ' + this.carrier.name, ctx); j.vy = -5; j.vx = 0; j.vz = 0;
          }
        });
        s.state = 'deckReady';
        s.queuedLoadout = null; s.queuedTarget = null;
      } else if (s.state === 'trap') {
        s.jets.forEach(j => { if (!['crashed', 'sinking', 'spinout', 'slideoff', 'carrierCrash', 'pieceRide'].includes(j.state)) j.crashIntoCarrier(this.carrier, ctx); });
        s.state = 'lost'; s.t = 0; s.target = null;
      } else if (s.state === 'rtb') {
        s.state = 'divert'; s.t = 0;
      }
    }
  }
  update(dt, ctx) {
    for (const s of this.squadrons.slice()) s.update(dt, ctx);
    // Fire queued launches once the catapult is clear. If the launch no
    // longer works (carrier/target dead, wing exhausted) the queue is
    // cancelled, never left hanging.
    for (const s of this.squadrons) {
      if (s.state !== 'launchQueued') continue;
      if (ctx.time < this.catapultClearAt) continue;
      const ok = s.launch(s.queuedLoadout, s.queuedTarget, ctx);
      if (!ok) {
        s.state = 'deckReady'; s.queuedLoadout = null; s.queuedTarget = null;
        if (ctx.msg) ctx.msg(`${this.carrier.name}: queued launch cancelled — cannot launch`);
      }
    }
    // v1.4.0 (item 5) CAP: standing patrol. While capOn, keep exactly
    // one squadron of this wing on CAP — launch when a squadron is
    // deckReady and no CAP flight is out (catapult/climb/patrol/
    // intercept, or taxiing/rearming back from one, all count as the
    // patrol being up, so the relief rotation relaunches the same
    // squadron instead of stealing the second one). A CAP flight that
    // traps and rearms is relaunched by this rule; turning CAP off
    // stops it (recallCAP brings the flight home first).
    if (this.capOn) {
      const capUp = this.squadrons.some(s => s.loadout === 'cap' &&
        ['catapult', 'climb', 'patrol', 'intercept', 'taxi', 'rearm', 'launchQueued'].includes(s.state));
      if (!capUp && this.carrier && this.carrier.alive && this.carrier.canLaunch) {
        this.launchCAP(ctx);
      }
    }
    // Mid-air collisions now run GLOBALLY (checkJetCollisionsGlobal,
    // called once per step from game.js) — the old per-wing loop never
    // checked cross-wing pairs.
  }
}

// ---------------- Global mid-air collisions (v1.9.2, G6) ----------------
// Hurricane L7297-7327 checks EVERY flying jet pair, across wings,
// within 10 m. Helicarriers' old loop was per wing and missed
// patrol/intercept states and every cross-wing pair (probe-confirmed:
// opposite-wing jets held 5 m apart for 3.2 s never collided, while a
// same-wing control pair collided in 0.8 s). Same-squadron pairs stay
// EXEMPT: a leader + wingman fly as one formation (slot 25-150 m),
// and the leader turns into the wingman's slot at rtb waypoints and
// in the attack pullout — the leader is steered to fixed waypoints
// with no awareness of the wingman, so at the sim's dt the pair can
// tunnel through the reactive 60 m separation in a single frame
// (measured: 29.7 m → 7.2 m in one 0.2 s step, both dead). A formation
// collision is a modelling artifact, not a game event the player can
// control or prevent.
// One more exemption: pairs where EITHER jet's squadron is in
// 'intercept' are skipped. A CAP jet in pure pursuit is steered onto
// its target's position by design; without this, every successful
// intercept would end in a mutual ram — turning the accepted CAP
// trade-off (CAP jets die to AD on station) into CAP jets dying by
// ramming their own targets, and strike jets dying to rams. That is a
// balance change, not a parity fix, so intercept geometry stays a
// modelling artifact. Intercepting jets are still checked against
// non-intercepting jets only via this skip — i.e. not at all while
// intercepting; a CAP jet on patrol (not intercepting) is checked
// normally.
// BREAKOFF GRACE (same hole, one step later): the commonest breakoff
// is the target going to 'egress' after its attack — at which point
// the interceptor is STILL metres from it, and the next global check
// would kill both (measured: all 4 mid-airs in a 250 s round were
// CAP-interceptor vs egressing strike jet). So a squadron stays exempt
// for 5 game-s after leaving 'intercept' (_interceptEndT, set on
// breakoff and on recall mid-intercept); the pair separates in that
// time (patrol/rtb vs egress, diverging at up to ~280 m/s).
// The outcome stays Helicarriers' spin-out fall (v1.3.0 B), not
// Hurricane's instant crash, and the 10 m threshold and midpoint
// fireball burst are unchanged. A jet counts as flying when its own
// state is 'climb' — jet.state stays 'climb' through every flight
// phase (the squadron owns ingress/attack/egress/rtb/trap states).
// 'catapult' jets are not flying: two jets on the parallel catapults
// sit 12 m apart and would false-positive.
export function checkJetCollisionsGlobal(carriers, ctx) {
  const flying = [];
  for (const c of carriers) {
    const wing = c.wing; if (!wing) continue;
    for (const s of wing.squadrons) for (const j of s.jets) {
      if (j.state !== 'climb') continue;
      flying.push({ j, s });
    }
  }
  for (let i = 0; i < flying.length; i++) for (let k = i + 1; k < flying.length; k++) {
    const a = flying[i], b = flying[k];
    if (a.s === b.s) continue;
    // v1.9.2 (G6): intercept exemption + 5 s breakoff grace (see above).
    const grace = (s) => (ctx.time - (s._interceptEndT || -1e9)) < 5;
    if (a.s.state === 'intercept' || b.s.state === 'intercept' || grace(a.s) || grace(b.s)) continue;
    const aj = a.j, bj = b.j;
    const d2 = (aj.x - bj.x) ** 2 + (aj.y - bj.y) ** 2 + (aj.z - bj.z) ** 2;
    if (d2 < 100) {
      const mx = (aj.x + bj.x) / 2, my = (aj.y + bj.y) / 2, mz = (aj.z + bj.z) / 2;
      ctx.vfx.burst(mx, my, mz, 30, [1, 0.6, 0.2], 8, 4);
      aj.startSpinOut(ctx, 'mid-air collision'); bj.startSpinOut(ctx, 'mid-air collision');
    }
  }
}

// ---------------- CCIP bomb-impact predictor (v1.3.0, I) ----------------
// Pure projection math using the SAME ballistics AirBomb integrates
// (vy -= 9.81 dt, no drag): given a jet in its attack dive and a target,
// return the predicted impact point {x, y, z, valid, tFall} on the
// target deck level, leading the target by the fall time. No balance
// change — this only draws where the bomb would land if dropped now.
// Returns valid:false when the jet is climbing or too low to drop.
export function predictBombImpact(jet, target) {
  if (!jet || !target || target.state === 'gone' || target.state === 'rested') return { valid: false, x: 0, y: 0, z: 0, tFall: 0 };
  const deckY = target.deckTopY();
  const dy = jet.y - deckY;
  if (dy <= 5 || jet.vy >= -5) return { valid: false, x: jet.x, y: deckY, z: jet.z, tFall: 0 };
  const tFall = (jet.vy + Math.sqrt(jet.vy * jet.vy + 19.62 * dy)) / 9.81;
  if (!(tFall > 0)) return { valid: false, x: jet.x, y: deckY, z: jet.z, tFall: 0 };
  return {
    valid: true,
    x: jet.x + jet.vx * tFall,
    y: deckY,
    z: jet.z + jet.vz * tFall,
    tFall,
  };
}

// ---------------- Bomb ballistics probe ----------------
// Replays the exact live release geometry (dive 190 m/s at 30 deg,
// release 60 m above the target deck, 100 m out) with the real AirBomb
// integration step, 20 drops per jet, target moving at targetSpeed m/s.
// The wingman's release is recomputed 1.5 s later (same geometry, fresh
// aim) — that is the whole point of the fix: identical numbers, fresh aim.
export function bombBallisticsProbe(targetSpeed = 20, aimErr = 3) {
  const run = (stagger) => {
    const hits = [];
    for (let n = 0; n < 20; n++) {
      // Target starts at origin, moving +X at targetSpeed.
      const tRel = stagger; // wingman releases 1.5 s after the leader's geometry
      const tx = targetSpeed * tRel, tz = 0;
      const deckY = 350;
      // Jet on the 30 deg dive line through the release point, heading at the target.
      const rx = tx - BOMB_RELEASE_DIST, rz = 0;
      const ry = deckY + BOMB_RELEASE_ALT;
      const dirx = 1, diry = -Math.tan(Math.PI / 6), dirz = 0;
      const dl = Math.hypot(dirx, diry, dirz);
      const vx = JET_DIVE_SPEED * dirx / dl, vy = JET_DIVE_SPEED * diry / dl, vz = 0;
      const ex = (Math.random() - 0.5) * 2 * aimErr, ez = (Math.random() - 0.5) * 2 * aimErr;
      let bx = rx + ex, by = ry, bz = rz + ez, bvx = vx, bvy = vy, bvz = vz;
      let hit = false, along = 0, across = 0;
      for (let t = 0; t < 5; t += 0.005) {
        bvy -= 9.81 * 0.005;
        bx += bvx * 0.005; by += bvy * 0.005; bz += bvz * 0.005;
        const ttx = targetSpeed * (tRel + t);
        if (by <= deckY + 5) {
          along = bx - ttx; across = bz;
          hit = Math.abs(along) < 166 * 0.95 && Math.abs(across) < 34 * 1.2;
          break;
        }
        if (by <= 0) { along = bx - ttx; across = bz; break; }
      }
      hits.push({ hit, along, across });
    }
    const h = hits.filter(x => x.hit).length;
    const meanAlong = hits.reduce((a, x) => a + x.along, 0) / hits.length;
    const meanAcross = hits.reduce((a, x) => a + x.across, 0) / hits.length;
    return { drops: 20, hits: h, rate: h / 20, meanAlong, meanAcross };
  };
  return { leader: run(0), wingman: run(1.5), geometry: { releaseAlt: BOMB_RELEASE_ALT, releaseDist: BOMB_RELEASE_DIST, diveSpeed: JET_DIVE_SPEED, targetSpeed, aimErr } };
}
