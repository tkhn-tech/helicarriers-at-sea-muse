// vfx.js — damage / explosion / fire VFX pools, adapted from Hurricane Fleet
// L2317-2444, L3231-3243, L3355-3372, L2355-2370.
//
// POOL BUDGETS (raised for v1 — Hurricane's 600 particles / 160 sprites are
// shared round-robin stealers and exhaust with several helicarriers burning
// at once; the stock-take flagged this):
//   P_MAX = 1600 particles, S_MAX = 420 sprites.
// Both pools still round-robin and can steal the oldest live entry when
// full — callers must never assume a spawn survives.
//
// v1.5.0 worst-case budget (live counts = emission rate x life; all new
// emitters are pool-guarded — see the guards in carrier.js and below):
//   detonation magazineSecondary + hitFX (pre-existing peak) ~900-1100 P / ~30 S
//   D7 pulverisation burst (1 segment, capped)                ~100 P / 8 S
//   D10 slam sheet (1 impact)                                  ~60 P / 3 S
//   D11 cook-offs (8 max, staggered, ~25 P + 2 S each, life ~1 s) ~50 P / 6 S live
//   cut-face venting (6 pieces x 2 faces, 0.5 s cadence)        ~60 P / 12 S
//   shedding sparks (~10/s/piece)                               ~60 P
//   travelling deck fire (4 fires, 0.15 s cadence)             ~100 P / 8 S
//   burning slick (1 field, 6/s)                                ~12 P
//   downwash spray (pre-existing, guarded)                     ~100 P / 32 S
//   TOTAL worst live (build-time estimate)                 ~1450 P / ~100 S
// MEASURED v1.5.0 probes (2026-11-26): the particle estimate
// holds — liveP sits at the 1600 cap during multi-breakup action
// — but the sprite estimate was ~4x too low. liveS reached 415/420
// (longitudinal + crippled pages) and 399-412 on slam/crippled
// snapshots. The big sprite consumers are the long-lived smoke
// sprites (2.5-4 s life): cut-face venting on every piece, piece
// smoke trails, fire/hurt smoke, sinking smoke, downwash. The new
// v1.5.0 emitters are all guarded at liveSprites() < 300 /
// liveParticles() < 1200, but several pre-existing emitters
// (detonation/hit smoke, fire smoke, sinking smoke, splash rings)
// spawn unguarded, so the pool still saturates when several kills
// overlap. That is graceful, not a crash: spawnSprite() is a ring
// cursor that recycles the oldest sprite, and no probe run showed
// an error or a failed request. During saturation, the newest
// effects (slam sheet, cook-off) can be throttled or steal an old
// smoke sprite — accepted for v1.5.0; raising S_MAX or guarding the
// pre-existing smoke emitters is a follow-up, not a blocker.
// The slam sheet (D10) and pulverisation burst (D7) are budgeted FIRST
// as the largest new consumers; every new emitter checks liveParticles()
// < 1200 / liveSprites() < 300 before emitting and halves or skips under
// pressure, so the pools can never be blown out by one kill.
import * as THREE from 'three';

export const P_MAX = 2400; // v1.6.8: raised from 1600 — the 8v8 demand probe pinned even a 6000 cap (unbounded: pre-existing detonation/fire/sinking smoke emitters spawn unguarded, vfx.js:28-35, and fill any pool during a 16-kill burst). 2400 is the 6v6-proven value (session-3 measured a 2277 peak there); saturation during a full 8v8 kill-all burst stays graceful by design (round-robin steal), sprites peak 123/420.
export const S_MAX = 420;
// v1.7.7: PRIORITY RESERVE. The audit's gap #5 is that the pool
// saturates 2400/2400 at the biggest explosion — the exact moment the
// player watches, the fireball's own particles get stolen by ambient
// emitters. Raising the cap alone does not fix it (the v1.6.8 demand
// probe pinned even a 6000 cap, because unguarded emitters fill any
// pool). So the pool is now PRIORITISED: 400 particle slots and 40
// sprite slots are RESERVED for priority effects (T2/T3, fire columns,
// smokescreen, hit flashes). A non-priority spawn is DROPPED (not
// written) once the live count reaches cap − reserve; a priority spawn
// always writes and may use the whole pool. The reserve is a floor for
// combat feedback, not a ceiling — two simultaneous T3s can still use
// all 2400. Ambient emitters (downwash, bubbles, venting, shedding,
// hurt/fire smoke, embers) are non-priority and yield first.
export const P_RESERVE = 400;
export const S_RESERVE = 40;
// v1.7.7: a dropped sprite spawn returns this stub, not null — callers
// that set .vy/.vx/.vz on the return value (fire smoke, hurt smoke)
// keep working when their puff is dropped under pool pressure.
const _dropStub = { vx: 0, vy: 0, vz: 0 };

function makeSoftTexture() {
  const c = document.createElement('canvas'); c.width = c.height = 64;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.4, 'rgba(255,255,255,0.5)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grad; g.fillRect(0, 0, 64, 64);
  const t = new THREE.CanvasTexture(c);
  return t;
}

// v1.9.1: ONE-ATLAS GRAMMAR, BUILT FRESH (Atlantic Fleet §3/§7 —
// explosions, smoke, splashes and flares from one shared atlas, but
// OUR atlas, drawn procedurally here; no AF asset, texture or code
// is copied). The old single soft radial gradient made fire, smoke,
// splash and foam all read as the same pale blob — the root of the
// audit's "small pale puffs" and "muddy smoke" reads. Two textures:
//   fireTex — a turbulent fireball: hot white-yellow core, mottled
//     orange lobes, ragged darker edge. Fire sprites sample this.
//   smokeTex — a billowy puff: a cluster of overlapping soft grey
//     lobes with a noisy edge, so smoke reads as turbulent smoke,
//     not a smooth grey ball. Smoke/foam/splash sprites sample this.
// Both are drawn once at load on a 128 px canvas (seeded PRNG, so
// every client renders the same atlas).
function _atlasRand(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
function makeFireTexture() {
  const c = document.createElement('canvas'); c.width = c.height = 128;
  const g = c.getContext('2d');
  const rnd = _atlasRand(1917);
  g.clearRect(0, 0, 128, 128);
  // Deep-orange undercoat, full disc.
  let grad = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  grad.addColorStop(0, 'rgba(255,120,20,0.95)');
  grad.addColorStop(0.55, 'rgba(255,80,10,0.7)');
  grad.addColorStop(1, 'rgba(120,20,0,0)');
  g.fillStyle = grad; g.fillRect(0, 0, 128, 128);
  // Mottled orange lobes — the turbulence that reads as flame.
  for (let i = 0; i < 22; i++) {
    const a = rnd() * Math.PI * 2, r = rnd() * 30;
    const x = 64 + Math.cos(a) * r, y = 64 + Math.sin(a) * r, rad = 10 + rnd() * 26;
    const lg = g.createRadialGradient(x, y, 0, x, y, rad);
    const hot = rnd() > 0.5;
    lg.addColorStop(0, hot ? 'rgba(255,220,120,0.85)' : 'rgba(255,140,40,0.7)');
    lg.addColorStop(1, 'rgba(255,90,10,0)');
    g.fillStyle = lg; g.fillRect(x - rad, y - rad, rad * 2, rad * 2);
  }
  // Hot white-yellow core.
  grad = g.createRadialGradient(64, 64, 0, 64, 64, 34);
  grad.addColorStop(0, 'rgba(255,250,220,1)');
  grad.addColorStop(0.5, 'rgba(255,200,90,0.85)');
  grad.addColorStop(1, 'rgba(255,140,30,0)');
  g.fillStyle = grad; g.fillRect(0, 0, 128, 128);
  // Ragged dark bites on the rim, so the edge is not a clean circle.
  g.globalCompositeOperation = 'destination-out';
  for (let i = 0; i < 14; i++) {
    const a = rnd() * Math.PI * 2, rad = 8 + rnd() * 16;
    const x = 64 + Math.cos(a) * 56, y = 64 + Math.sin(a) * 56;
    const lg = g.createRadialGradient(x, y, 0, x, y, rad);
    lg.addColorStop(0, 'rgba(0,0,0,0.55)');
    lg.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = lg; g.fillRect(x - rad, y - rad, rad * 2, rad * 2);
  }
  g.globalCompositeOperation = 'source-over';
  return new THREE.CanvasTexture(c);
}
function makeSmokeTexture() {
  const c = document.createElement('canvas'); c.width = c.height = 128;
  const g = c.getContext('2d');
  const rnd = _atlasRand(1901);
  g.clearRect(0, 0, 128, 128);
  // Billow: a cluster of overlapping soft lobes, denser in the
  // middle, ragged at the edge — one puff reads as turbulence.
  for (let i = 0; i < 20; i++) {
    const a = rnd() * Math.PI * 2, r = Math.pow(rnd(), 0.6) * 38;
    const x = 64 + Math.cos(a) * r, y = 64 + Math.sin(a) * r, rad = 12 + rnd() * 22;
    const lg = g.createRadialGradient(x, y, 0, x, y, rad);
    lg.addColorStop(0, 'rgba(255,255,255,0.32)');
    lg.addColorStop(0.7, 'rgba(255,255,255,0.14)');
    lg.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = lg; g.fillRect(x - rad, y - rad, rad * 2, rad * 2);
  }
  // Soft radial mask so the puff fades to nothing at the rim.
  g.globalCompositeOperation = 'destination-in';
  const m = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  m.addColorStop(0, 'rgba(255,255,255,1)');
  m.addColorStop(0.75, 'rgba(255,255,255,0.85)');
  m.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = m; g.fillRect(0, 0, 128, 128);
  g.globalCompositeOperation = 'source-over';
  return new THREE.CanvasTexture(c);
}


// v1.9.13 (Workstream B): CONTINUOUS TRAIL RIBBON — the missile smoke
// trail. Standing rule (v1.9.12 orbs): no dotted billboard-sprite
// trails, nothing parented to a ship group. This is a camera-facing
// triangle-strip ribbon in WORLD space, anchored to the missile's
// actual flown path: history points are dropped every few metres,
// each vertex pair is offset perpendicular to (path dir x view dir),
// width grows and alpha fades with point age, so the trail reads as
// one continuous physical smoke column that widens and dissipates
// behind the missile — never a row of dots. Zero pool particles:
// one small dynamic geometry per live missile (<= 90 history points),
// disposed when the trail finishes fading after the missile dies.
const TRAIL_MAX_PTS = 90;
export class TrailRibbon {
  constructor(scene, { color = 0xd8dde2, width = 2.2, life = 4.5, opacity = 0.5 } = {}) {
    this.scene = scene;
    this.width = width; this.life = life; this.opacity = opacity;
    this.pts = []; // {x,y,z,t} oldest first
    this.t = 0; this.finished = false; this.dead = false;
    const geo = new THREE.BufferGeometry();
    this._pos = new Float32Array(TRAIL_MAX_PTS * 2 * 3);
    this._alpha = new Float32Array(TRAIL_MAX_PTS * 2);
    const idx = [];
    for (let i = 0; i < TRAIL_MAX_PTS - 1; i++) {
      const a = i * 2;
      idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
    geo.setIndex(idx);
    geo.setAttribute('position', new THREE.BufferAttribute(this._pos, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('aAlpha', new THREE.BufferAttribute(this._alpha, 1).setUsage(THREE.DynamicDrawUsage));
    geo.setDrawRange(0, 0);
    const mat = new THREE.ShaderMaterial({
      uniforms: { uColor: { value: new THREE.Color(color) } },
      vertexShader: `
        attribute float aAlpha; varying float vA;
        void main(){ vA = aAlpha; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: `
        uniform vec3 uColor; varying float vA;
        void main(){ gl_FragColor = vec4(uColor, vA);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
      transparent: true, depthWrite: false, side: THREE.DoubleSide,
    });
    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 3;
    scene.add(this.mesh);
    this._last = null;
  }
  // Drop a history point at the missile's tail (called per frame;
  // internally spaced so the strip stays smooth at any speed).
  push(x, y, z) {
    if (this.finished) return;
    const l = this._last;
    if (l) {
      const dx = x - l.x, dy = y - l.y, dz = z - l.z;
      if (dx * dx + dy * dy + dz * dz < 36) return; // < 6 m since last point
    }
    const pt = { x, y, z, t: this.t };
    this.pts.push(pt);
    this._last = pt;
    if (this.pts.length > TRAIL_MAX_PTS) this.pts.shift();
  }
  finish() { this.finished = true; }
  update(dt, camera) {
    this.t += dt;
    while (this.pts.length && this.t - this.pts[0].t > this.life) this.pts.shift();
    const n = this.pts.length;
    if (n < 2) {
      this.mesh.geometry.setDrawRange(0, 0);
      if (this.finished) this._dispose();
      return;
    }
    const cam = camera ? camera.position : { x: 0, y: 0, z: 0 };
    for (let i = 0; i < n; i++) {
      const p = this.pts[i];
      const q = this.pts[Math.min(n - 1, i + 1)];
      const r = this.pts[Math.max(0, i - 1)];
      // Path direction at this point, view direction to the camera;
      // ribbon offset is perpendicular to both (camera-facing strip).
      let dx = q.x - r.x, dy = q.y - r.y, dz = q.z - r.z;
      const dl = Math.hypot(dx, dy, dz) || 1; dx /= dl; dy /= dl; dz /= dl;
      let vx = cam.x - p.x, vy = cam.y - p.y, vz = cam.z - p.z;
      const vl = Math.hypot(vx, vy, vz) || 1; vx /= vl; vy /= vl; vz /= vl;
      let ox = dy * vz - dz * vy, oy = dz * vx - dx * vz, oz = dx * vy - dy * vx;
      const ol = Math.hypot(ox, oy, oz) || 1; ox /= ol; oy /= ol; oz /= ol;
      const ageF = Math.min(1, (this.t - p.t) / this.life);
      // Young smoke is a tight bright core at the nozzle; old smoke
      // has expanded and thinned. Width and alpha are pure functions
      // of age, so the column is continuous at every point.
      const w = this.width * (0.35 + ageF * 1.9);
      const a = this.opacity * Math.pow(1 - ageF, 1.4);
      const j = i * 6;
      this._pos[j] = p.x - ox * w; this._pos[j + 1] = p.y - oy * w; this._pos[j + 2] = p.z - oz * w;
      this._pos[j + 3] = p.x + ox * w; this._pos[j + 4] = p.y + oy * w; this._pos[j + 5] = p.z + oz * w;
      this._alpha[i * 2] = a; this._alpha[i * 2 + 1] = a;
    }
    this.mesh.geometry.setDrawRange(0, (n - 1) * 6);
    this.mesh.geometry.attributes.position.needsUpdate = true;
    this.mesh.geometry.attributes.aAlpha.needsUpdate = true;
  }
  _dispose() {
    if (this.dead) return;
    this.dead = true;
    this.scene.remove(this.mesh);
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
  }
}

export class VFX {
  constructor(scene) {
    this.scene = scene;
    this.softTex = makeSoftTexture();
    this.parts = [];
    const pGeo = new THREE.BufferGeometry();
    this.pPos = new Float32Array(P_MAX * 3);
    this.pCol = new Float32Array(P_MAX * 3);
    for (let i = 0; i < P_MAX; i++) {
      this.parts.push({ life: 0, max: 1, x: 0, y: -999, z: 0, vx: 0, vy: 0, vz: 0, r: 1, g: 1, b: 1, grav: 0 });
      this.pPos[i * 3 + 1] = -999;
    }
    pGeo.setAttribute('position', new THREE.BufferAttribute(this.pPos, 3));
    pGeo.setAttribute('color', new THREE.BufferAttribute(this.pCol, 3));
    const pMat = new THREE.PointsMaterial({ size: 2.2, map: this.softTex, vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, sizeAttenuation: true });
    this.points = new THREE.Points(pGeo, pMat);
    this.points.frustumCulled = false;
    scene.add(this.points);
    this.pCursor = 0;

    this.spritePool = [];
    for (let i = 0; i < S_MAX; i++) {
      // v1.6.0 perf: the pool entries keep their old shape (sp stub
      // with position/scale/material/visible, life/max, vx/vy/vz,
      // grow/fade) so every spawnSprite caller is untouched — but
      // there is no THREE.Sprite per entry any more. All live sprites
      // render as ONE THREE.Points draw call (see _spritePoints
      // below); the stub only carries the per-sprite state the update
      // loop and the batch writer read.
      const sp = {
        position: new THREE.Vector3(), scale: new THREE.Vector3(1, 1, 1),
        material: { color: new THREE.Color(0xffffff), opacity: 0 }, visible: false,
      };
      this.spritePool.push({ sp, life: 0, max: 1, vx: 0, vy: 0, vz: 0, grow: 0, fade: 1 });
    }
    this.spCursor = 0;
    // v1.6.0 perf: live-index lists — update() iterates live entries
    // only instead of scanning all 1600 particles / 420 sprites every
    // frame. _pPos/_sPos map slot -> position in the live list (-1 =
    // dead) so spawn/remove are O(1). The list lengths ARE the live
    // counts, so liveParticles()/liveSprites() are O(1) too (guards
    // used to pay a full scan per call, dozens of times per frame).
    this._pLive = []; this._pPos = new Int32Array(P_MAX).fill(-1);
    this._sLive = []; this._sPos = new Int32Array(S_MAX).fill(-1);
    this._sSorted = new Int32Array(S_MAX);
    this._sDepth = new Float32Array(S_MAX);
    this._renderer = null; this._camera = null;
    // v1.9.1: TWO sprite batches, one pool. The pool stays a single
    // ring (one live list, one cursor, one reserve rule) but each
    // entry carries a `kind` — 'fire' or 'smoke' — and the batch
    // writer splits live entries into two Points draws:
    //   fire batch: fireTex, ADDITIVE blending — fire GLOWS instead
    //     of washing out against a bright sky/sea. No fog: a fireball
    //     is a light source; fog-mixing an additive sprite toward
    //     the fog colour would add a grey haze.
    //   smoke batch: smokeTex, NORMAL blending, fog on — smoke is
    //     lit like the sea and fades into the haze with distance.
    // Same shader for both (one GLSL string, fog chunks included
    // only for the smoke batch). Two draws instead of one is
    // negligible next to the ~600-call scene; the pool caps and the
    // priority reserve are unchanged (P_MAX 2400, S_MAX 420).
    this.fireTex = makeFireTexture();
    this.smokeTex = makeSmokeTexture();
    this._fireBatch = this._makeSpriteBatch(this.fireTex, THREE.AdditiveBlending, false);
    this._smokeBatch = this._makeSpriteBatch(this.smokeTex, THREE.NormalBlending, true);
    // Back-compat aliases: the old single-batch names now point at
    // the smoke batch (the batch external callers used to see).
    this._sPosAttr = this._smokeBatch.posA; this._sColAttr = this._smokeBatch.colA;
    this._sSizeAttr = this._smokeBatch.sizeA; this._sOpAttr = this._smokeBatch.opA;
    this._spriteMat = this._smokeBatch.mat;
    this.spritePoints = this._smokeBatch.points;
    this._fSorted = new Int32Array(S_MAX);
    this._fDepth = new Float32Array(S_MAX);
    // v1.6.0 perf: external sprite batch — nav lights + blob shadows
    // (jets.js) are own sprites, not pool entries, but the same
    // soft-textured quads: 4 per jet, ~100-190 draw calls in combat.
    // They render as ONE more Points draw call through the same shader
    // and material (NAV_TEX is pixel-identical to softTex, same 64 px
    // radial gradient). Slots are allocated once per jet and rewritten
    // every frame by the owner (allocExt/setExt); invisible slots cost
    // nothing (drawRange covers visible slots only). Entries share the
    // pool entry shape so the same sort/write helpers serve both.
    this.EXT_MAX = 600; // v1.7.0: 144 jets x 4 (port/stbd/strobe/shadow) = 576 + 24 margin
    this.extPool = [];
    for (let i = 0; i < this.EXT_MAX; i++) {
      const sp = {
        position: new THREE.Vector3(), scale: new THREE.Vector3(1, 1, 1),
        material: { color: new THREE.Color(0xffffff), opacity: 0 }, visible: false,
      };
      this.extPool.push({ sp });
    }
    this._extNext = 0;
    this._eSorted = new Int32Array(this.EXT_MAX);
    this._eDepth = new Float32Array(this.EXT_MAX);
    this._extColor = new THREE.Color();
    const eGeo = new THREE.BufferGeometry();
    this._ePosAttr = new Float32Array(this.EXT_MAX * 3);
    this._eColAttr = new Float32Array(this.EXT_MAX * 3);
    this._eSizeAttr = new Float32Array(this.EXT_MAX * 2);
    this._eOpAttr = new Float32Array(this.EXT_MAX);
    eGeo.setAttribute('position', new THREE.BufferAttribute(this._ePosAttr, 3).setUsage(THREE.DynamicDrawUsage));
    eGeo.setAttribute('aColor', new THREE.BufferAttribute(this._eColAttr, 3).setUsage(THREE.DynamicDrawUsage));
    eGeo.setAttribute('aSize', new THREE.BufferAttribute(this._eSizeAttr, 2).setUsage(THREE.DynamicDrawUsage));
    eGeo.setAttribute('aOpacity', new THREE.BufferAttribute(this._eOpAttr, 1).setUsage(THREE.DynamicDrawUsage));
    // External sprites (nav lights / blob shadows) keep the plain
    // soft texture and normal blending — they are lights and shadows,
    // not fire or smoke.
    this._extMat = this._makeSpriteMaterial(this.softTex, THREE.NormalBlending, true);
    this.extPoints = new THREE.Points(eGeo, this._extMat);
    this.extPoints.frustumCulled = false;
    scene.add(this.extPoints);
    this.boomLight = new THREE.PointLight(0xff8c2e, 0, 900);
    scene.add(this.boomLight);
    this.shake = 0;
    this.trails = []; // v1.9.13: live TrailRibbons (missile smoke), updated in update()
  }
  // v1.9.13: create a continuous smoke-trail ribbon (see TrailRibbon).
  // The caller pushes tail points while its missile flies and calls
  // finish() when the missile dies; the ribbon then fades on its own
  // clock inside VFX.update and disposes itself. No pool cost.
  makeTrail(opts) {
    const tr = new TrailRibbon(this.scene, opts);
    this.trails.push(tr);
    return tr;
  }
  // v1.9.1: one batched-sprite material. `map` is the atlas texture
  // for the batch (fire / smoke / soft), `blending` the composite
  // mode, `fog` whether the fog chunks are compiled in. The shader
  // draws a textured ellipse per sprite — a circular sprite is the
  // old soft sprite exactly; a non-square one (e.g. splash 45x12)
  // is the same ellipse the old quad showed, sampled from the batch
  // texture. Live sprites are depth-sorted far-to-near per frame
  // before the attributes are written, so normal blending composites
  // in the same order as before.
  _makeSpriteMaterial(map, blending, fog) {
    // v1.6.1 HOTFIX: fogDensity MUST be declared when fog:true, or
    // the game shows the "Failed to start" overlay mid-round when
    // the scene fog flips linear -> FogExp2 (three.module.js:27531).
    // The value is overwritten from the scene fog on every program
    // switch; 0.0012 matches the underwater murk density (v1.9.13,
    // sea.js MURK_DENSITY) so particles fog like hulls.
    const uniforms = {
      map: { value: map },
      uScale: { value: 1 },
    };
    if (fog) {
      uniforms.fogColor = { value: new THREE.Color(0x9fc3d8) };
      uniforms.fogNear = { value: 800 }; uniforms.fogFar = { value: 6000 };
      uniforms.fogDensity = { value: 0.0012 };
    }
    return new THREE.ShaderMaterial({
      uniforms,
      vertexShader: `
        attribute vec3 aColor; attribute vec2 aSize; attribute float aOpacity;
        varying vec3 vColor; varying vec2 vEllipse; varying float vOpacity;
        uniform float uScale;
        ${fog ? '#include <fog_pars_vertex>' : ''}
        void main(){
          vColor = aColor; vOpacity = aOpacity;
          float m = max(aSize.x, aSize.y);
          vEllipse = aSize / max(m, 1e-6);
          vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
          gl_PointSize = m * (uScale / max(0.1, -mvPosition.z));
          gl_Position = projectionMatrix * mvPosition;
          ${fog ? '#include <fog_vertex>' : ''}
        }`,
      fragmentShader: `
        uniform sampler2D map;
        varying vec3 vColor; varying vec2 vEllipse; varying float vOpacity;
        ${fog ? '#include <fog_pars_fragment>' : ''}
        void main(){
          vec2 p = gl_PointCoord * 2.0 - 1.0;
          vec2 e = p / vEllipse;
          if (dot(e, e) > 1.0) discard;
          vec4 tex = texture2D(map, e * 0.5 + 0.5);
          gl_FragColor = vec4(vColor, tex.a * vOpacity);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
          ${fog ? '#include <fog_fragment>' : ''}
        }`,
      transparent: true, depthWrite: false, fog, blending,
    });
  }
  // v1.9.1: one batched-sprite Points draw (geometry + attributes +
  // material + Points). The pool writes into these per kind.
  _makeSpriteBatch(map, blending, fog) {
    const geo = new THREE.BufferGeometry();
    const posA = new Float32Array(S_MAX * 3);
    const colA = new Float32Array(S_MAX * 3);
    const sizeA = new Float32Array(S_MAX * 2);
    const opA = new Float32Array(S_MAX);
    geo.setAttribute('position', new THREE.BufferAttribute(posA, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('aColor', new THREE.BufferAttribute(colA, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('aSize', new THREE.BufferAttribute(sizeA, 2).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('aOpacity', new THREE.BufferAttribute(opA, 1).setUsage(THREE.DynamicDrawUsage));
    const mat = this._makeSpriteMaterial(map, blending, fog);
    const points = new THREE.Points(geo, mat);
    points.frustumCulled = false;
    this.scene.add(points);
    return { geo, posA, colA, sizeA, opA, mat, points };
  }
  // v1.6.0 perf: external sprite slots (nav lights / blob shadows).
  // Returns a slot index, or -1 when exhausted (caller then skips
  // that sprite — same graceful degradation as the pool stealers).
  allocExt() { if (this._extNext >= this.EXT_MAX) return -1; return this._extNext++; }
  setExt(i, x, y, z, sx, sy, colorHex, opacity, visible) {
    if (i < 0 || i >= this.EXT_MAX) return;
    const s = this.extPool[i].sp;
    s.position.set(x, y, z);
    s.scale.set(sx, sy, 1);
    this._extColor.setHex(colorHex);
    s.material.color.copy(this._extColor);
    s.material.opacity = opacity;
    s.visible = visible;
  }
  // v1.6.0 perf: view binding for the batched sprite cloud — the
  // point-size scale needs the drawing-buffer height and the camera
  // fov (gl_PointSize is in physical pixels). Called once from
  // initScene; update() recomputes uScale from these each frame.
  bindView(renderer, camera) { this._renderer = renderer; this._camera = camera; }
  // v1.6.0: live-pool counts, for emission guards (cut-face venting
  // halves/stops under pool pressure — research §5). O(1) from the
  // live lists maintained by spawn/update (was a full pool scan per
  // call); values are at most one frame stale, which is immaterial
  // for threshold guards.
  liveParticles() { return this._pLive.length; }
  liveSprites() { return this._sLive.length; }
  spawnParticle(x, y, z, vx, vy, vz, life, r, g, b, grav = 0, pri = false) {
    // v1.7.7: non-priority spawns are dropped once the live count
    // reaches the reserve boundary — ambient emitters yield to combat
    // feedback. Priority spawns always write.
    if (!pri && this._pLive.length >= P_MAX - P_RESERVE) return;
    const idx = this.pCursor;
    const p = this.parts[idx];
    this.pCursor = (idx + 1) % P_MAX;
    const wasLive = p.life > 0;
    p.life = life; p.max = life; p.x = x; p.y = y; p.z = z;
    p.vx = vx; p.vy = vy; p.vz = vz; p.r = r; p.g = g; p.b = b; p.grav = grav;
    if (!wasLive) { this._pPos[idx] = this._pLive.length; this._pLive.push(idx); }
  }
  // v1.9.14.1 (Nicholas: floating specks at the turrets): burst()
  // takes the source's velocity — a burst on a ship moving at
  // 20 m/s used to be left 12-26 m astern as a detached speck
  // cloud. Ship/piece-borne callers pass vel; world-fixed bursts
  // (splash, implosion) omit it.
  burst(x, y, z, n, col, spd, up, pri = false, vel = null) {
    const bx = vel ? vel.x : 0, by = vel ? vel.y : 0, bz = vel ? vel.z : 0;
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2, e = (Math.random() - 0.3) * Math.PI;
      const s = spd * (0.4 + Math.random() * 0.8);
      this.spawnParticle(x, y, z, bx + Math.cos(a) * Math.cos(e) * s, by + Math.sin(e) * s + up, bz + Math.sin(a) * Math.cos(e) * s,
        0.6 + Math.random() * 0.7, col[0], col[1], col[2], -3, pri);
    }
  }
  // v1.9.1: `kind` routes the sprite to a batch — 'fire' (additive
  // fireTex: flame columns, fireballs, flashes, embers' glow) or
  // 'smoke' (normal smokeTex: smoke, splash, foam, rings). Default
  // 'smoke' keeps every existing smoke/splash/foam caller correct
  // without touching it; fire callers pass 'fire' explicitly.
  spawnSprite(x, y, z, life, sx, sy, grow, color, opacity, pri = false, kind = 'smoke') {
    // v1.7.7: same reserve rule as particles; a dropped spawn returns
    // the stub (see _dropStub) so callers setting .vy keep working.
    if (!pri && this._sLive.length >= S_MAX - S_RESERVE) return _dropStub;
    const idx = this.spCursor;
    const s = this.spritePool[idx];
    this.spCursor = (idx + 1) % S_MAX;
    const wasLive = s.life > 0;
    s.sp.visible = true;
    s.sp.position.set(x, y, z);
    s.sp.scale.set(sx, sy, 1);
    s.sp.material.color.setHex(color);
    s.sp.material.opacity = opacity;
    s.life = life; s.max = life; s.vx = 0; s.vy = 0; s.vz = 0; s.grow = grow; s.fade = opacity;
    s.kind = kind;
    if (!wasLive) { this._sPos[idx] = this._sLive.length; this._sLive.push(idx); }
    return s;
  }
  update(dt) {
    // Particles: live entries only (swap-remove on death).
    for (let i = this._pLive.length - 1; i >= 0; i--) {
      const idx = this._pLive[i];
      const p = this.parts[idx];
      if (p.life <= 0) { this.pPos[idx * 3 + 1] = -999; this._pLive[i] = this._pLive[this._pLive.length - 1]; this._pLive.pop(); if (i < this._pLive.length) this._pPos[this._pLive[i]] = i; this._pPos[idx] = -1; continue; }
      p.life -= dt;
      if (p.life <= 0) { this.pPos[idx * 3 + 1] = -999; const last = this._pLive.pop(); if (i < this._pLive.length) { this._pLive[i] = last; this._pPos[last] = i; } this._pPos[idx] = -1; continue; }
      p.vy += p.grav * dt;
      p.x += p.vx * dt; p.y += p.vy * dt; p.z += p.vz * dt;
      const f = Math.max(0, p.life / p.max);
      this.pPos[idx * 3] = p.x; this.pPos[idx * 3 + 1] = p.y; this.pPos[idx * 3 + 2] = p.z;
      this.pCol[idx * 3] = p.r * f; this.pCol[idx * 3 + 1] = p.g * f; this.pCol[idx * 3 + 2] = p.b * f;
    }
    this.points.geometry.attributes.position.needsUpdate = true;
    this.points.geometry.attributes.color.needsUpdate = true;
    // Sprites: live entries only; dead slots leave the live list and
    // are never written to the batch. The stub state (position/scale/
    // opacity) is kept in sync exactly as the old per-sprite loop did.
    for (let i = this._sLive.length - 1; i >= 0; i--) {
      const idx = this._sLive[i];
      const s = this.spritePool[idx];
      if (s.life <= 0) { s.sp.visible = false; const last = this._sLive.pop(); if (i < this._sLive.length) { this._sLive[i] = last; this._sPos[last] = i; } this._sPos[idx] = -1; continue; }
      s.life -= dt;
      if (s.life <= 0) { s.sp.visible = false; const last = this._sLive.pop(); if (i < this._sLive.length) { this._sLive[i] = last; this._sPos[last] = i; } this._sPos[idx] = -1; continue; }
      s.sp.position.x += s.vx * dt; s.sp.position.y += s.vy * dt; s.sp.position.z += s.vz * dt;
      const f = Math.max(0, s.life / s.max);
      s.sp.material.opacity = s.fade * f;
      const k = 1 + s.grow * dt;
      s.sp.scale.x *= k; s.sp.scale.y *= k;
    }
    this._writeSpriteBatch();
    // v1.9.13: trail ribbons age/fade on the VFX clock so a dead
    // missile's smoke column dissipates physically instead of
    // vanishing with the missile object.
    for (let i = this.trails.length - 1; i >= 0; i--) {
      const tr = this.trails[i];
      tr.update(dt, this._camera);
      if (tr.dead) this.trails.splice(i, 1);
    }
    this.boomLight.intensity = Math.max(0, this.boomLight.intensity - dt * 18);
    this.shake *= Math.pow(0.02, dt);
  }
  // Depth-sort `idx[0..n)` (slot indices into `entries`) far to near
  // — the old per-sprite transparent sort order. Insertion sort: the
  // list is nearly sorted frame to frame, so it runs near-linear.
  _sortByDepth(entries, idx, depth, n) {
    const cam = this._camera;
    if (!cam) return;
    const cx = cam.position.x, cy = cam.position.y, cz = cam.position.z;
    for (let i = 0; i < n; i++) {
      const p = entries[idx[i]].sp.position;
      const dx = p.x - cx, dy = p.y - cy, dz = p.z - cz;
      depth[idx[i]] = dx * dx + dy * dy + dz * dz;
    }
    for (let i = 1; i < n; i++) {
      const v = idx[i]; let j = i - 1;
      while (j >= 0 && depth[idx[j]] < depth[v]) { idx[j + 1] = idx[j]; j--; }
      idx[j + 1] = v;
    }
  }
  // Write `entries[idx[0..n)]` into a batched Points geometry's
  // attributes, in sort order. drawRange covers live entries only, so
  // dead slots cost nothing on the GPU.
  _writeBatch(geo, posA, colA, sizeA, opA, entries, idx, n) {
    for (let i = 0; i < n; i++) {
      const s = entries[idx[i]];
      const p = s.sp.position, sc = s.sp.scale, c = s.sp.material.color;
      posA[i * 3] = p.x; posA[i * 3 + 1] = p.y; posA[i * 3 + 2] = p.z;
      colA[i * 3] = c.r; colA[i * 3 + 1] = c.g; colA[i * 3 + 2] = c.b;
      sizeA[i * 2] = sc.x; sizeA[i * 2 + 1] = sc.y;
      opA[i] = s.sp.material.opacity;
    }
    geo.setDrawRange(0, n);
    geo.attributes.position.needsUpdate = true;
    geo.attributes.aColor.needsUpdate = true;
    geo.attributes.aSize.needsUpdate = true;
    geo.attributes.aOpacity.needsUpdate = true;
  }
  // Write the live pool sprites (split by kind into the fire and
  // smoke batches) and the visible external sprites into their
  // batched Points attributes.
  _writeSpriteBatch() {
    let nf = 0, ns = 0;
    for (let i = 0; i < this._sLive.length; i++) {
      const idx = this._sLive[i];
      if (this.spritePool[idx].kind === 'fire') this._fSorted[nf++] = idx;
      else this._sSorted[ns++] = idx;
    }
    this._sortByDepth(this.spritePool, this._fSorted, this._fDepth, nf);
    this._writeBatch(this._fireBatch.geo, this._fireBatch.posA, this._fireBatch.colA, this._fireBatch.sizeA, this._fireBatch.opA, this.spritePool, this._fSorted, nf);
    this._sortByDepth(this.spritePool, this._sSorted, this._sDepth, ns);
    this._writeBatch(this._smokeBatch.geo, this._smokeBatch.posA, this._smokeBatch.colA, this._smokeBatch.sizeA, this._smokeBatch.opA, this.spritePool, this._sSorted, ns);
    let en = 0;
    for (let i = 0; i < this._extNext; i++) if (this.extPool[i].sp.visible) this._eSorted[en++] = i;
    this._sortByDepth(this.extPool, this._eSorted, this._eDepth, en);
    this._writeBatch(this.extPoints.geometry, this._ePosAttr, this._eColAttr, this._eSizeAttr, this._eOpAttr, this.extPool, this._eSorted, en);
    if (this._renderer && this._camera) {
      const h = this._renderer.getDrawingBufferSize(new THREE.Vector2()).y;
      const uScale = (h * 0.5) / Math.tan(THREE.MathUtils.degToRad(this._camera.fov * 0.5));
      this._fireBatch.mat.uniforms.uScale.value = uScale;
      this._smokeBatch.mat.uniforms.uScale.value = uScale;
      this._extMat.uniforms.uScale.value = uScale;
    }
  }
  // Hurricane magazineSecondary (L3231) rescaled: szF = len/42 ≈ 7.9 for 333 m.
  // v1.9.1: STRUCTURED fireball, second pass (audit gap #6 — T3
  // read as a whole-frame orange fog). v1.7.7 gave it a core /
  // fireball / rim structure, but every layer still grew
  // EXPONENTIALLY (grow 2–8/s compounding per frame): the 142 m
  // fireball ballooned past 800 m and the rim past a kilometre, so
  // the structure dissolved into one orange radial wash — the
  // t3-aftermath frames prove it. Growth is now capped by
  // construction: terminal size = initial × e^(grow×life) stays
  // ~110–290 m for every layer. The layers are 'fire' (additive
  // fireTex — they GLOW now instead of tinting the sky) and the
  // aftermath is a LINGERING SMOKE PILLAR (AF's magazine-explosion
  // signature): six large smoke sprites stacked above the blast,
  // rising for 8–12 s, so the kill leaves a towering column, not
  // just a flash. All priority (the reserve exists for this).
  magazineSecondary(x, y, z, szF, vel = null) {
    this.boomLight.position.set(x, y, z);
    this.boomLight.intensity = 8;
    this.spawnSprite(x, y, z, 0.5, 14, 14, 0, 0xffffff, 1, true, 'fire');
    const core = this.spawnSprite(x, y, z, 0.35, 10 * szF, 10 * szF, 1.0, 0xfff2c0, 1, true, 'fire'); core.vy = 3;
    const fb = this.spawnSprite(x, y, z, 0.9, 18 * szF, 18 * szF, 0.8, 0xff5a10, 0.9, true, 'fire'); fb.vy = 4;
    const rim = this.spawnSprite(x, y, z, 0.7, 24 * szF, 24 * szF, 0.6, 0xff3d00, 0.5, true, 'fire'); rim.vy = 2;
    this.spawnSprite(x, y, z, 0.6, 8 * szF, 8 * szF, 1.0, 0xffd27a, 0.8, true, 'fire');
    this.burst(x, y, z, Math.min(100, Math.round(80 * szF)), [1, 0.8, 0.4], 9, 6, true, vel);
    this.burst(x, y, z, Math.min(80, Math.round(50 * szF)), [1, 0.5, 0.1], 10, 7, true, vel);
    this.burst(x, y, z, Math.min(80, Math.round(30 * szF)), [0.2, 0.2, 0.2], 5, 3, true, vel);
    this.shockRing(x, y, z, 40);
    this.smokePillar(x, y, z);
    // v1.6.0 mass discipline (27 Nov): a magazine detonation on a
    // 120,000 t ship is a tremor, not a jolt (was +14).
    this.shake = Math.min(18, this.shake + 5);
  }
  // v1.9.1: blast shockwave — a fast white disc racing outward from
  // the blast point. Same language as the slam-sheet ring: it reads
  // as a pressure wave, not a smoke ball. Terminal ~180 m.
  shockRing(x, y, z, size = 40) {
    this.spawnSprite(x, y + 1, z, 0.6, size, size, 3, 0xffffff, 0.55, true, 'smoke');
  }
  // v1.9.1: the magazine-explosion aftermath — a towering smoke
  // pillar that outlives the flash by an order of magnitude (AF's
  // grammar: a magazine kill is a staged event, and the column is
  // how the player reads it minutes later). Six large billows
  // stacked from the blast point upward, rising 4–6 m/s, 8–12 s
  // life, slow growth so they stay a column instead of ballooning
  // into one cloud. Priority: the pillar IS the kill's signature.
  smokePillar(x, y, z) {
    for (let i = 0; i < 6; i++) {
      const s = this.spawnSprite(x + (Math.random() - 0.5) * 12, y + 15 + i * 26, z + (Math.random() - 0.5) * 12,
        8 + i * 0.8, 42 + i * 6, 42 + i * 6, 0.15, i < 2 ? 0x2a2a2a : 0x1a1a1a, 0.5, true, 'smoke');
      s.vy = 4 + Math.random() * 2;
      s.vx = (Math.random() - 0.5) * 1.5; s.vz = (Math.random() - 0.5) * 1.5;
    }
  }
  // v1.9.1: steam burst — a burning ship hitting the water throws a
  // white steam cloud (called from _waterImpact when she arrives
  // with fires). Visual only; the fires themselves are quenched by
  // the waterline rule in the fire loop.
  steamBurst(x, y, z) {
    for (let i = 0; i < 5; i++) {
      const s = this.spawnSprite(x + (Math.random() - 0.5) * 50, y + 3 + Math.random() * 6, z + (Math.random() - 0.5) * 50,
        4.0, 30 + Math.random() * 20, 30 + Math.random() * 20, 0.4, 0xe8f2f6, 0.45, false, 'smoke');
      s.vy = 3 + Math.random() * 2;
    }
    this.burst(x, y + 2, z, 30, [0.9, 0.95, 1], 6, 5);
  }
  // v1.7.7: hit flashes are priority — a hit the player watches must
  // always render, even under pool pressure (the reserve exists for
  // combat feedback, and a hit is the smallest unit of it).
  hitFX(x, y, z, dmg, szF, magHit, vel) { // v1.9.13 E: vel = struck ship velocity
    const fbSize = Math.max((6 + dmg * 0.35) * szF, magHit ? 10 * szF : 0);
    // v1.9.1: hit flashes are 'fire' (additive fireTex) and their
    // growth is capped — the old grow 3/6 ballooned a 158 m flash
    // past 700 m. Terminal now ~260 m / ~90 m: a flash, not a fog.
    const _hf1 = this.spawnSprite(x, y, z, 0.5, fbSize, fbSize, 1.0, 0xff8c2e, 0.9, true, 'fire');
    const _hf2 = this.spawnSprite(x, y, z, 0.6, 4 * szF, 4 * szF, 1.5, 0xffe0a0, 0.7, true, 'fire');
    if (vel) { _hf1.vx = vel.x; _hf1.vy = vel.y; _hf1.vz = vel.z; _hf2.vx = vel.x; _hf2.vy = vel.y; _hf2.vz = vel.z; } // v1.9.14.1: flashes ride the struck ship
    this.burst(x, y, z, Math.round(22 * szF), [1, 0.7, 0.25], 8, 4, true, vel);
    this.burst(x, y, z, Math.round(12 * szF), [0.25, 0.25, 0.25], 5, 3, true, vel);
    // v1.7.5: dark-smoke growth 1.5 -> 0.15. At 1.5/s compounding the
    // 79 m puff grew to ~2,500 m across over its 2.5 s life — a giant
    // black ball wrapping the ship (measured 2,503.8 m on a mature
    // magazine fire, and 2,570 m in the diagnostic run), contradicting
    // the tracked smoke height item 5 now displays (<= 55 m). At 0.15
    // it grows 79 -> ~115 m: a real puff, not a ball. Pre-existing
    // defect, not a v1.7.5 regression — the v1.7.5 smoke state is what
    // exposed it, by making the honest number visible in the roster.
    const _hsm = this.spawnSprite(x, y, z, 2.5, 10 * szF, 10 * szF, 0.15, 0x141414, 0.55, false, 'smoke');
    if (vel) { _hsm.vx = vel.x * 0.8; _hsm.vy = 1.5 + vel.y * 0.5; _hsm.vz = vel.z * 0.8; } // v1.9.13 E: puff rides the struck ship, trails gently (was world-fixed)
    this.boomLight.position.set(x, y, z);
    this.boomLight.intensity = 6 + Math.min(8, dmg * 0.4);
    // v1.6.0 mass discipline (27 Nov): a bomb hit on a 120,000 t ship
    // is a tremor, not a jolt (was +10).
    this.shake = Math.min(18, this.shake + 3);
  }
  // v1.7.5 TIER 2 — heavy blast (heavy-rocket impact, reactor
  // detonation, non-magazine breakup flash). Distinct from tier 1
  // (hitFX: small flash + two bursts, local damage only) and tier 3
  // (magazineSecondary: the huge fireball + three bursts that ends a
  // ship): a white-orange core flash, a mid fireball with a TALL dark
  // smoke column that keeps rising, and a longer light — bigger than
  // a hit, smaller than a magazine. Its consequences live with the
  // callers: a rocket blast is area damage across zones with one
  // shared neighbour shove; a reactor detonation breaks the ship.
  // v1.7.7: priority (the reserve protects it), not pool-guarded.
  // v1.7.7: TIER 2 — more fire, less dark/muddy smoke (audit gap #6).
  // The old T2 spawned its tall dark column at FULL size in the same
  // frame as the fireball, so it read smoke-first (muddy). Now the
  // fire leads: a bigger, brighter, longer fireball with a hot core,
  // and the dark column starts SMALL and grows into itself over its
  // life (fire first, smoke after). All priority; the old pool guard
  // that skipped the whole blast under pressure is gone — the reserve
  // is what protects it now.
  heavyBlast(x, y, z, szF, vel = null) {
    // v1.9.1: 'fire' layers (additive fireTex) with capped growth —
    // the old fb (grow 2.5, life 1.0) ballooned past 1,500 m. The
    // tall smoke column's growth is capped too (was 1.2 over 3 s,
    // terminal ~1,460 m of dark cloud): it now tops out ~180 m, a
    // column, not a sky. Plus a shock ring.
    this.spawnSprite(x, y, z, 0.4, 10 * szF, 10 * szF, 0.8, 0xffffff, 1, true, 'fire');
    const fb = this.spawnSprite(x, y, z, 1.0, 16 * szF, 16 * szF, 0.8, 0xff6a1e, 0.95, true, 'fire'); fb.vy = 5;
    this.spawnSprite(x, y, z, 0.5, 8 * szF, 8 * szF, 1.0, 0xffe0a0, 0.95, true, 'fire');
    // The tall column: dark smoke that rises clear of the fireball
    // (vy 6, 3 s life) — the tier-2 signature at a glance. Starts
    // small and grows (was full-size at birth, which read muddy).
    const col = this.spawnSprite(x, y, z, 3.0, 5 * szF, 8 * szF, 0.5, 0x1a1a1a, 0.45, true, 'smoke'); col.vy = 6;
    this.burst(x, y, z, Math.min(80, Math.round(55 * szF)), [1, 0.8, 0.4], 9, 6, true, vel);
    this.burst(x, y, z, Math.min(50, Math.round(35 * szF)), [1, 0.5, 0.1], 10, 7, true, vel);
    this.burst(x, y, z, Math.min(40, Math.round(25 * szF)), [0.2, 0.2, 0.2], 5, 3, true, vel);
    this.shockRing(x, y, z, 30);
    this.boomLight.position.set(x, y, z);
    this.boomLight.intensity = 7;
    this.shake = Math.min(18, this.shake + 4);
  }
  // v1.9.13 (Workstream B): VLS launch plume at a battleship missile
  // pod — venting gas + flame + a rising smoke column, anchored at
  // the cell the missile actually leaves. A real VLS launch is mostly
  // WHITE/GREY vented gas billowing sideways out of the cell and
  // rolling across the deck, with a brief orange flame core as the
  // motor clears the tube — not a fireball. Pool-guarded like the
  // other v1.5+ emitters; ~8 sprites + 18 particles per launch,
  // 4 launches per 90 s volley, so the busy-round pool cost is noise.
  launchPlume(x, y, z, vel = null) {
    if (this.liveParticles() >= 1200 || this.liveSprites() >= 300) return;
    // Flame core in the cell mouth as the motor lights.
    this.spawnSprite(x, y + 2, z, 0.45, 13, 16, 1.2, 0xffa040, 0.95, false, 'fire');
    this.spawnSprite(x, y + 3, z, 0.3, 7, 9, 1.0, 0xfff2c0, 1, false, 'fire');
    // Vented gas: billows sideways and rolls outward across the deck.
    for (let i = 0; i < 5; i++) {
      const a = (i / 5) * Math.PI * 2 + Math.random() * 0.6;
      const s = this.spawnSprite(x + Math.cos(a) * 3, y + 1.5, z + Math.sin(a) * 3,
        2.6 + Math.random(), 11, 8, 0.55, 0xcfd6da, 0.5, false, 'smoke');
      s.vx = Math.cos(a) * (7 + Math.random() * 5);
      s.vz = Math.sin(a) * (7 + Math.random() * 5);
      s.vy = 2.5 + Math.random() * 2;
    }
    // Rising column the missile climbs out of, lingering after it goes.
    const col = this.spawnSprite(x, y + 6, z, 3.4, 12, 18, 0.4, 0xb9c0c6, 0.45, false, 'smoke');
    col.vy = 7;
    const col2 = this.spawnSprite(x, y + 12, z, 2.8, 9, 14, 0.45, 0xd8dde2, 0.4, false, 'smoke');
    col2.vy = 9;
    // Hot debris/sparks kicked out of the cell.
    this.burst(x, y + 2, z, 18, [1, 0.75, 0.4], 9, 10, false, vel);
    this.boomLight.position.set(x, y + 4, z);
    this.boomLight.intensity = Math.max(this.boomLight.intensity, 5);
  }
  splash(x, y, z, speed) {
    // Velocity-scaled impact splash: plume height and count grow with |vy|.
    const k = Math.min(3, Math.max(0.4, speed / 25));
    const n = Math.round(40 * k);
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const s = (4 + Math.random() * 10) * k;
      this.spawnParticle(x, y, z, Math.cos(a) * s, (6 + Math.random() * 14) * k, Math.sin(a) * s,
        0.8 + Math.random() * 0.8, 0.85, 0.95, 1, -9.81);
    }
    this.spawnSprite(x, y + 4 * k, z, 1.6, 30 * k, 30 * k, 2.5, 0xffffff, 0.8);
    this.spawnSprite(x, y + 2, z, 3.0, 45 * k, 12 * k, 1.2, 0xbfe3f0, 0.5);
    this.shake = Math.min(18, this.shake + 4 * k);
  }
  // v1.5.0 D10 slamming shatter: the impact is a hammer blow, then a
  // vibration. A white slam ring races outward from the contact point
  // and a spray SHEET is thrown up along the hull side (not just a
  // splash — a sheet). Budgeted first with the D7 burst: ~60 particles
  // + 3 sprites, pool-guarded (skipped entirely under pool pressure).
  // (x, z) = impact point, heading = hull heading, len = hull length
  // in the water, side = +1/-1 (which side the sheet climbs) or 0 for both.
  slamSheet(x, y, z, heading, len, side = 0) {
    if (this.liveParticles() > 1200 || this.liveSprites() > 300) return;
    const fx = Math.sin(heading), fz = -Math.cos(heading);
    const rx = Math.cos(heading), rz = Math.sin(heading);
    // Slam ring: a wide flat white sprite racing outward (grow 6/s).
    const ring = this.spawnSprite(x, y + 1, z, 2.2, 30, 30, 6, 0xffffff, 0.7);
    ring.vx = 0; ring.vz = 0;
    const ring2 = this.spawnSprite(x, y + 0.5, z, 3.0, 60, 60, 2, 0xbfe3f0, 0.4);
    ring2.vx = 0; ring2.vz = 0;
    // Spray sheet: particles thrown up along BOTH hull sides (or one
    // side when the entry is a side entry), densest near the impact
    // point, falling off along the hull — a wall of water climbing the
    // steel, not a radial plume.
    const sides = side === 0 ? [1, -1] : [side];
    for (let i = 0; i < 60; i++) {
      const s = sides[i % sides.length];
      const along = (Math.random() * 2 - 1) * len * 0.5;
      const px = x + fx * along + rx * s * 34;
      const pz = z + fz * along + rz * s * 34;
      const w = 1 - Math.abs(along) / (len * 0.5); // densest at impact
      this.spawnParticle(px, y + Math.random() * 2, pz,
        rx * s * (4 + Math.random() * 6), (10 + Math.random() * 16) * (0.4 + 0.6 * w),
        rz * s * (4 + Math.random() * 6),
        0.9 + Math.random() * 0.7, 0.85, 0.95, 1, -9.81);
    }
    this.spawnSprite(x, y + 6, z, 1.8, 50, 18, 2, 0xd8ecf2, 0.55);
    this.shake = Math.min(18, this.shake + 6);
  }
  // v1.5.0 D11 cook-off: one round cooking off — a small sharp burst
  // with its own fireball sprite, visual/audio only, no damage.
  // Pool-guarded like everything else in v1.5.0.
  cookoffBurst(x, y, z, size = 1, vel = null) {
    if (this.liveParticles() > 1200) return;
    this.burst(x, y, z, Math.round(18 * size), [1, 0.55, 0.15], 9, 5, false, vel);
    // v1.9.1: 'fire' (additive fireTex), capped growth (was 3/s).
    this.spawnSprite(x, y, z, 0.4, 12 * size, 12 * size, 1.0, 0xff8c2e, 0.9, false, 'fire');
    this.boomLight.position.set(x, y, z);
    this.boomLight.intensity = 4 + 4 * size;
  }
  // v1.5.0 D12/D14: a few orange flame particles at the water surface
  // (burning slick) or a bubble/debris burst at depth (implosion).
  // Both are small, pool-guarded, and short-lived.
  slickFlame(x, y, z, n = 6) {
    if (this.liveParticles() > 1200) return;
    for (let i = 0; i < n; i++) {
      this.spawnParticle(x + (Math.random() - 0.5) * 20, y + 1 + Math.random() * 2, z + (Math.random() - 0.5) * 20,
        (Math.random() - 0.5) * 2, 2 + Math.random() * 3, (Math.random() - 0.5) * 2,
        0.7 + Math.random() * 0.6, 1, 0.55, 0.15, 1.5);
    }
  }
  implosionBurst(x, y, z) {
    if (this.liveParticles() > 1200) return;
    this.bubbles(x, y, z, 60, 30);
    this.burst(x, y, z, 20, [0.5, 0.55, 0.6], 4, 2);
    this.spawnSprite(x, y + 2, z, 2.0, 40, 40, 1.5, 0xd8ecf2, 0.5);
  }
  bubbles(x, y, z, n, spread) {
    // v1.9.12 pool diet: life 4.0 -> 2.2 s and gentler rise — the
    // old stream held ~1,100-1,700 live particles per sinking ship
    // (of 2400) and rose 26-34 m ABOVE the sea as pale dots. Now a
    // surface boil that stays at the surface.
    for (let i = 0; i < n; i++) {
      this.spawnParticle(x + (Math.random() - 0.5) * spread, y + Math.random() * 2, z + (Math.random() - 0.5) * spread,
        (Math.random() - 0.5) * 1.5, 1.2 + Math.random() * 1.3, (Math.random() - 0.5) * 1.5,
        2.2, 0.8, 0.9, 1, 0.8);
    }
  }
  // v1.9.12: one fire drowning — a small steam sigh at the fire's
  // own origin (3 sprites, pool-guarded), not the ship-centre burst.
  steamPuff(x, y, z) {
    if (this.liveSprites() >= 300) return;
    for (let i = 0; i < 3; i++) {
      const s = this.spawnSprite(x + (Math.random() - 0.5) * 10, y + 2 + Math.random() * 3, z + (Math.random() - 0.5) * 10,
        3.0, 16 + Math.random() * 10, 14 + Math.random() * 8, 0.35, 0xe8f2f6, 0.4, false, 'smoke');
      s.vy = 2.5 + Math.random() * 1.5;
    }
  }
  boil(x, y, z, size) {
    // v1.9.1: the boil is a FOAM PATCH on the water, not a dome. The
    // old call (square sprite, grow 0.8/s, opacity 0.5, every
    // 0.2–0.4 s) stacked 8–15 overlapping sprites into a ~200 m
    // opaque white wall above the sinking ship (before-frame
    // sinking-heli-fire-side). Now: a flat ellipse (half height),
    // slow growth (terminal ~1.6×) and lower opacity, so the patch
    // reads as boiling water around the hull, not a fog bank.
    const s = this.spawnSprite(x, y + 1, z, 3.0, size, size * 0.45, 0.15, 0xd8ecf2, 0.4);
    s.vx = (Math.random() - 0.5) * 2; s.vz = (Math.random() - 0.5) * 2;
  }
  // v1.7.4: the sinking signature at the surface above a descending
  // wreck. The old boil alone read as thin: one 40 m patch, fading
  // while it grew ~11x over its 3 s life. The boil is now scaled to
  // the wreck's length (a 100 m section boils an 80 m patch), and a
  // slow expanding foam ring marks where she went down. Sprites, not
  // particles — one boil + one ring per call, both pool-guarded — so
  // a full 8v8 sinking stays far inside the sprite pool (S_MAX 420,
  // guards at 300). size = the wreck's length in metres.
  sinkSurface(x, y, z, size) {
    if (this.liveSprites() >= 300) return;
    this.boil(x, y, z, Math.max(40, Math.min(160, size * 0.8)));
  }
  sinkRing(x, y, z) {
    if (this.liveSprites() >= 300) return;
    // Starts 30 m, grows ~25%/s for 4 s to ~80 m, pale, fading.
    this.spawnSprite(x, y + 1, z, 4.0, 30, 30, 0.25, 0xd8ecf2, 0.45);
  }
  // v1.9.12: foam collar — the waterline lap around a hull settling
  // to her draft / flooding at the surface. Six flat pale foam
  // patches along both hull sides (bow/mid/stern), short-lived and
  // pool-guarded, so the ship reads as displacing water while she
  // floats and floods instead of sitting on a glassy sea. heading
  // in radians (game convention: fwd = (sin h, -cos h)).
  foamCollar(x, y, z, heading, len = 333) {
    if (this.liveSprites() >= 300) return;
    const fx = Math.sin(heading), fz = -Math.cos(heading);
    const rx = Math.cos(heading), rz = Math.sin(heading);
    for (const along of [-0.38, 0, 0.38]) {
      for (const side of [-1, 1]) {
        const px = x + fx * along * len + rx * side * 36;
        const pz = z + fz * along * len + rz * side * 36;
        const s = this.spawnSprite(px, y + 0.8, pz, 2.2, 70, 22, 0.12, 0xe4f0f4, 0.32);
        s.vx = rx * side * 1.2; s.vz = rz * side * 1.2; // lap outward
      }
    }
  }
  // v1.9.12: addScorch() REMOVED. It created a black billboard
  // sprite parented to the ship group; fragment clones inherited it
  // unclipped (sprites ignore clip planes), drawing dotted black
  // orb lines through empty sky/sea around wreck pieces — Nicholas,
  // 16 Dec 2026: "Why are the black floating things still there??!!
  // REMOVE THEM." Scorch marks are flat mesh decals on the deck now
  // (carrier.js _frontScorch / _dmgDecal / _dmgBlast). Do not
  // reintroduce a group-parented sprite.
}
