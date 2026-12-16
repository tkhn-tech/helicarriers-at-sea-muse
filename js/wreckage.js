// wreckage.js — v1.4.0 (item 6): floating wreckage / persistent debris.
//
// Hurricane's version (index.html v11.5/v11.27, and the jet wreck in
// v11.28) left dark debris sprites on the surface where a ship went
// down — but only for 30 s (spawnSprite life 30), plus one oil slick
// for a crashed jet. Helicarriers inherited the short end of that:
// an intact carrier's sinking branch left six dark sprites with life
// 30, and breakup pieces simply vanished when their 30 s sink
// finished. This module replaces the vanishing with wreckage that
// persists for the rest of the round.
//
// What a wreck leaves:
//   - debris chunks: REAL fragments of the carrier — triangle-slices
//     of her own deck (with its runway markings), hull, island and
//     pod deck, cut from the carrier template (see setTemplate). No
//     invented boxes, no rust (rust is not a carrier colour), no
//     scorched-black generic chunks — a fragment at the waterline
//     must read as a piece of the helicarrier, from any angle.
//     Half-submerged, bobbing on the Gerstner waves, slowly tumbling;
//   - an oil slick: a flat radial-gradient sheen on the water that
//     grows (spreads) and thins over minutes, never vanishing;
//   - drift: the whole field rides a steady surface current
//     (~0.3 m/s, a touch faster in rougher stages — Hurricane's
//     debris rode state.curX/curZ at half rate; here the current is
//     a fixed vector plus the local wave push) and spreads as the
//     chunks' initial outward velocities decay slowly.
// Breakup pieces each leave their own field where they sank, so a
// shattered carrier leaves several separate wreck sites along her
// track instead of one pile.
//
// Scale: Hurricane ran 1 unit ≈ 5.74 m, so its 3.5 x szF debris
// sprite (szF = len/42 ≈ 7.9 for a 333 m carrier) was ~28 units ≈
// 160 m across — a whole debris FIELD, not one chunk. Here the field
// is built from real chunks instead: 6–20 m fragments scattered over
// an ellipse ~240 m long (intact) or ~50 m across (per piece), with
// the oil slick at Hurricane's field scale (radius 45–55 m intact,
// growing to ~2x).
//
// Performance / caps: chunk and slick meshes are PREALLOCATED pools
// (96 chunks, 12 slicks — shared geometries/materials, so a wreck
// costs no new GPU resources) and fields are capped at 12 (one per
// slick). When a new field would overflow the pools, the OLDEST
// field is reclaimed whole — wreckage never accumulates unboundedly
// across many kills in a long round, and a fresh kill always has
// room. Total extra draw calls ≤ 108, and only while wrecks exist.
//
// Interaction: visual + drift only. Wreckage is NOT in
// collisions.js (which already treats breakup pieces as debris, not
// obstacles, and only hulls while alive/falling/sinking as solid) —
// a live carrier or jet sails straight through a wreck field
// untouched, exactly as it sailed through the old debris sprites.
import * as THREE from 'three';
import { sliceGroupRegion } from './carrier.js?v=1912';

export const WRECK_MAX_CHUNKS = 144;
export const WRECK_MAX_SLICKS = 32; // v1.6.8: raised from 24 — 8v8 kill-all peaks ~25 slicks (fleet8c), 24 reclaimed live wreckage mid-battle
export const WRECK_MAX_FIELDS = 32; // v1.6.8: raised from 24 — 8v8 kill-all peaks 27 fields (fleet8c); one per slick in the pool —
// a full 8-carrier breakup round spawns far more fields than this,
// so the oldest are still reclaimed — but as a 3 s FADE (v1.6.0 D2),
// never an instant pop — and a normal round keeps every wreck.
// Intact carrier: 10 chunks over a hull-length ellipse. Per breakup
// piece: 4 chunks in a tight cluster at the piece's sink point.
export const WRECK_CHUNKS_INTACT = 10;
export const WRECK_CHUNKS_PER_PIECE = 4;

function makeOilTexture() {
  const c = document.createElement('canvas'); c.width = c.height = 256;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(128, 128, 8, 128, 128, 128);
  grad.addColorStop(0, 'rgba(8,8,14,0.92)');
  grad.addColorStop(0.45, 'rgba(16,12,10,0.78)');
  grad.addColorStop(0.75, 'rgba(24,18,22,0.45)');
  grad.addColorStop(1, 'rgba(20,16,20,0)');
  g.fillStyle = grad; g.fillRect(0, 0, 256, 256);
  // Iridescent streaks: a few thin pale-blue/violet arcs near the rim,
  // and dark blotches so the sheen reads as oil, not a flat disc.
  g.globalAlpha = 0.35;
  for (let i = 0; i < 9; i++) {
    const a0 = Math.random() * Math.PI * 2;
    g.strokeStyle = i % 2 ? '#5a6a8a' : '#7a5a7a';
    g.lineWidth = 2 + Math.random() * 4;
    g.beginPath();
    g.arc(128, 128, 70 + Math.random() * 45, a0, a0 + 0.6 + Math.random() * 0.9);
    g.stroke();
  }
  g.globalAlpha = 0.5;
  for (let i = 0; i < 14; i++) {
    g.fillStyle = '#050508';
    g.beginPath();
    g.arc(40 + Math.random() * 176, 40 + Math.random() * 176, 4 + Math.random() * 14, 0, Math.PI * 2);
    g.fill();
  }
  g.globalAlpha = 1;
  const t = new THREE.CanvasTexture(c);
  return t;
}

// v1.9.12: burning-slick edge as a soft irregular annulus texture
// (was RingGeometry — a hard-edged perfect orange circle, exactly
// the shape class Nicholas banned 11 Dec: "I don't want to see
// solid squares and circles"). Feathered radial falloff with
// angular noise lobes and rim bites, drawn once, seeded.
function makeBurnRingTexture() {
  const c = document.createElement('canvas'); c.width = c.height = 256;
  const g = c.getContext('2d');
  let s = 1912 >>> 0;
  const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  // Annulus band: transparent centre, hot rim ~0.86R, feathered out.
  const grad = g.createRadialGradient(128, 128, 0, 128, 128, 128);
  grad.addColorStop(0, 'rgba(255,106,30,0)');
  grad.addColorStop(0.68, 'rgba(255,106,30,0)');
  grad.addColorStop(0.82, 'rgba(255,120,40,0.55)');
  grad.addColorStop(0.9, 'rgba(255,160,60,0.8)');
  grad.addColorStop(1, 'rgba(200,60,10,0)');
  g.fillStyle = grad; g.fillRect(0, 0, 256, 256);
  // Angular lobes: brighter flame tongues at random bearings.
  g.globalCompositeOperation = 'lighter';
  for (let i = 0; i < 26; i++) {
    const a = rnd() * Math.PI * 2, r = 104 + rnd() * 14;
    const x = 128 + Math.cos(a) * r, y = 128 + Math.sin(a) * r, rad = 8 + rnd() * 18;
    const lg = g.createRadialGradient(x, y, 0, x, y, rad);
    lg.addColorStop(0, 'rgba(255,190,90,0.5)');
    lg.addColorStop(1, 'rgba(255,120,40,0)');
    g.fillStyle = lg; g.fillRect(x - rad, y - rad, rad * 2, rad * 2);
  }
  // Rim bites: gaps where the fire has burned out.
  g.globalCompositeOperation = 'destination-out';
  for (let i = 0; i < 12; i++) {
    const a = rnd() * Math.PI * 2, r = 108 + rnd() * 12;
    const x = 128 + Math.cos(a) * r, y = 128 + Math.sin(a) * r, rad = 6 + rnd() * 14;
    const lg = g.createRadialGradient(x, y, 0, x, y, rad);
    lg.addColorStop(0, 'rgba(0,0,0,0.7)');
    lg.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = lg; g.fillRect(x - rad, y - rad, rad * 2, rad * 2);
  }
  g.globalCompositeOperation = 'source-over';
  return new THREE.CanvasTexture(c);
}

export class WreckageField {
  constructor(scene, sea) {
    this.scene = scene;
    this.sea = sea;
    this.group = new THREE.Group();
    this.group.name = 'wreckage';
    scene.add(this.group);
    this.oilTex = makeOilTexture();
    // v1.6.5: the chunk pool holds PLACEHOLDER geometry/material —
    // the real fragments are baked from the carrier template by
    // setTemplate() (called from game.js once the models load) and
    // assigned per chunk at spawn, by side. A pool mesh is never
    // visible with the placeholder: spawn() assigns the real fragment
    // before showing it, and spawns no chunks at all when the library
    // is empty (a slick alone — never an invented fragment).
    this._dummyGeo = new THREE.BoxGeometry(1, 1, 1);
    this._dummyMat = new THREE.MeshStandardMaterial({ color: 0x5a646e, roughness: 0.8, metalness: 0.4 });
    this.chunkMats = []; // every library material (game.js registers these as plain/fog materials)
    this._lib = null; // [{geo, mats, matsEnemy, natLen, natWid, natThk}]
    this.chunkPool = [];
    for (let i = 0; i < WRECK_MAX_CHUNKS; i++) {
      const m = new THREE.Mesh(this._dummyGeo, this._dummyMat);
      m.visible = false;
      m.userData.wreck = null;
      this.group.add(m);
      this.chunkPool.push(m);
    }
    this.slickGeo = new THREE.CircleGeometry(1, 40);
    this.slickPool = [];
    for (let i = 0; i < WRECK_MAX_SLICKS; i++) {
      const mat = new THREE.MeshBasicMaterial({ map: this.oilTex, transparent: true, opacity: 0.55, depthWrite: false });
      const m = new THREE.Mesh(this.slickGeo, mat);
      m.rotation.x = -Math.PI / 2;
      m.renderOrder = 1;
      m.visible = false;
      m.userData.wreck = null;
      this.group.add(m);
      this.slickPool.push(m);
    }
    // v1.5.0 D12: burning slicks get an orange emissive-edge ring —
    // one preallocated ring per slick slot, so a burning field costs
    // no new GPU resources either.
    // v1.9.12: soft irregular annulus texture on a plane (was a
    // hard-edged RingGeometry circle — banned shape class).
    this.ringGeo = new THREE.PlaneGeometry(2, 2);
    this.ringTex = makeBurnRingTexture();
    this.ringPool = [];
    for (let i = 0; i < WRECK_MAX_SLICKS; i++) {
      const mat = new THREE.MeshBasicMaterial({ map: this.ringTex, transparent: true, opacity: 0.8, depthWrite: false, side: THREE.DoubleSide });
      const m = new THREE.Mesh(this.ringGeo, mat);
      m.rotation.x = -Math.PI / 2;
      m.renderOrder = 2;
      m.visible = false;
      m.userData.wreck = null;
      this.group.add(m);
      this.ringPool.push(m);
    }
    this.fields = []; // {name, born, chunks:[rec], slick, x, z, heading, r0}
    this.spawned = 0; // lifetime count (probes / dbgInfo)
  }
  // Merge non-indexed sliced parts into one geometry with groups, so
  // a multi-material fragment (deck surface + its runway markings)
  // renders as a single pool mesh with a material array.
  // (Parts are the slicer's non-indexed output, so this is a plain
  // attribute concatenation.)
  _mergeParts(parts) {
    const merged = new THREE.BufferGeometry();
    const attrs = ['position', 'normal', 'uv', 'color'];
    for (const a of attrs) {
      const arrays = parts.map(p => p.geo.attributes[a]).filter(Boolean);
      if (!arrays.length || arrays.length !== parts.length) continue;
      const total = arrays.reduce((s, x) => s + x.array.length, 0);
      const out = new Float32Array(total);
      let o = 0;
      for (const arr of arrays) { out.set(arr.array, o); o += arr.array.length; }
      merged.setAttribute(a, new THREE.BufferAttribute(out, arrays[0].itemSize));
    }
    let start = 0;
    parts.forEach((p, i) => {
      const count = p.geo.attributes.position.count;
      merged.addGroup(start, count, i);
      start += count;
    });
    merged.computeBoundingBox();
    // v1.6.5: centre the fragment on its own origin. The sliced parts
    // keep template-local coords (e.g. a deck piece cut at z −90..−60
    // has its vertices 60–90 m from the origin) — without this, a pool
    // mesh placed at the field position renders the fragment up to
    // ~90 m away from where the field thinks it is, and mostly under
    // the water. Centring makes the mesh origin the fragment centre,
    // so the field position, freeboard and wave sampling all act on
    // the fragment itself. Sizes are unchanged by the translate.
    const c = merged.boundingBox.getCenter(new THREE.Vector3());
    merged.translate(-c.x, -c.y, -c.z);
    merged.computeBoundingBox(); merged.computeBoundingSphere();
    return { geo: merged, mats: parts.map(p => p.mat) };
  }
  // v1.6.5: bake the fragment library from the carrier template —
  // every chunk is a triangle-slice of the real ship (see
  // sliceGroupRegion in carrier.js). Called once, from game.js after
  // the models load. Two sides: enemy fragments use the crimson
  // livery on hull/island/deck_outer (mirroring applyEnemyLivery);
  // the deck texture and markings are untinted on both sides.
  // v1.9.0: a second library for the battleship — setTemplate is
  // called once per ship type (key 'heli' | 'hb'). Chunks are real
  // slices of the ship that sank, so a battleship's field carries
  // her own deck, hull, tower, turret and VLS-pod fragments.
  setTemplate(template, key = 'heli') {
    if (key === 'hb') { if (this._libHB) return; }
    else if (this._lib) return; // baked once
    if (!template || !template.group) return;
    const group = template.group;
    const lib = [];
    const isOverlay = (n) => n === 'crackRibbon' || n === 'deckRipple' || n === 'peelStripGroup' || n === 'peelStrip';
    const thinFilter = (box) => (m, bb) => {
      if (isOverlay(m.name)) return false;
      if (m.name.startsWith('deck_top')) return true; // the textured deck surface
      const h = bb.max.y - bb.min.y;
      if (h > 1.5) return false; // thin surface detail only (markings, infill, patches)
      const cx = (bb.min.x + bb.max.x) / 2, cy = (bb.min.y + bb.max.y) / 2, cz = (bb.min.z + bb.max.z) / 2;
      return cx >= box.min.x && cx <= box.max.x && cy >= box.min.y && cy <= box.max.y && cz >= box.min.z && cz <= box.max.z;
    };
    const scorchedMat = new THREE.MeshStandardMaterial({ color: 0x2e2c2a, roughness: 0.95, metalness: 0.2 }); // soot-darkened hull
    // Boxes are in template-local coords (x beam, z length, y up;
    // deck y ≈ −4.65..+0.86, keel ≈ −13, island top ≈ +22).
    // v1.9.0: the battleship's boxes are her own measured extents —
    // flat deck −3.69 fwd / +1.86 aft, superstructure x ±11, y −5..24,
    // z −30..77, T1 turret z −130..−110, VLS pod row z −12..14.
    const SPECS = key === 'hb' ? [
      { name: 'deckA', src: 'deck_top', markings: true, box: [[-16, -7, -90], [16, 3, -60]] },
      { name: 'deckB', src: 'deck_top', markings: true, box: [[-12, -2, 30], [12, 5, 55]] },
      { name: 'deckC', src: 'deck_top', markings: true, box: [[-8, -7, -10], [8, 3, 8]] },
      { name: 'hullPort', src: 'hull_', scorched: true, box: [[-36, -13, -50], [-22, -2, -20]] },
      { name: 'hullStbd', src: 'hull_', box: [[22, -13, 50], [36, -2, 80]] },
      { name: 'island', src: 'island', box: [[-11, -5, -30], [11, 24, 77]] },
      { name: 'turret', src: 'turret_main', box: [[-10, -5, -130], [10, 12, -110]] },
      { name: 'vlsPod', src: 'pod_msl', box: [[-13, -4, -12], [13, 10, 14]] },
      { name: 'podDeck', src: 'deck_outer', box: [[-46, -7, 50], [-26, 3, 78]] },
      { name: 'duct', src: 'hull_', box: [[28, -9, -88], [52, 1, -58]] },
    ] : [
      { name: 'deckA', src: 'deck_top', markings: true, box: [[-16, -7, -90], [16, 3, -60]] },
      { name: 'deckB', src: 'deck_top', markings: true, box: [[-12, -7, 30], [12, 3, 55]] },
      { name: 'deckC', src: 'deck_top', markings: true, box: [[-8, -7, -10], [8, 3, 8]] },
      { name: 'hullPort', src: 'hull_', scorched: true, box: [[-36, -13, -50], [-22, -2, -20]] },
      { name: 'hullStbd', src: 'hull_', box: [[22, -13, 50], [36, -2, 80]] },
      { name: 'island', src: 'island', box: [[10, 5, 55], [28, 22, 85]] },
      { name: 'podDeck', src: 'deck_outer', box: [[-46, -7, 50], [-26, 3, 78]] },
      { name: 'duct', src: 'hull_', box: [[28, -9, -88], [52, 1, -58]] },
    ];
    for (const spec of SPECS) {
      const box = new THREE.Box3(
        new THREE.Vector3(spec.box[0][0], spec.box[0][1], spec.box[0][2]),
        new THREE.Vector3(spec.box[1][0], spec.box[1][1], spec.box[1][2]));
      const filter = spec.markings ? thinFilter(box) : (m) => m.name.startsWith(spec.src);
      const parts = sliceGroupRegion(group, box, filter);
      if (!parts.length) continue;
      const { geo, mats } = this._mergeParts(parts);
      const matsEnemy = parts.map(p => {
        const n = p.name || '';
        if (n.startsWith('hull_') || n.startsWith('island_') || n === 'deck_outer') {
          const cm = p.mat.clone(); cm.color.setHex(0x7a2e26); return cm;
        }
        return p.mat;
      });
      const bb = geo.boundingBox;
      const dims = [bb.max.x - bb.min.x, bb.max.y - bb.min.y, bb.max.z - bb.min.z].sort((a, b) => b - a);
      const entry = { name: spec.name, geo, mats, matsEnemy, natLen: dims[0], natWid: dims[1], natThk: dims[2] };
      lib.push(entry);
      if (spec.scorched) {
        // A burnt plate: the same fragment, soot-darkened — the
        // carrier's own hull, scorched, not a generic black box.
        lib.push({ ...entry, name: spec.name + 'Scorch', mats: mats.map(() => scorchedMat), matsEnemy: mats.map(() => scorchedMat) });
      }
    }
    if (!lib.length) { console.warn('wreckage: fragment library baked empty — chunks disabled'); return; }
    if (key === 'hb') this._libHB = lib; else this._lib = lib; // v1.9.0
    this.chunkMats = [...new Set([...(this._lib || []), ...(this._libHB || [])].flatMap(f => [...f.mats, ...f.matsEnemy]))]; // v1.9.0: both libraries
  }
  // Current the fields drift on: steady, ~0.3 m/s in Calm, a touch
  // faster as the stage wind rises (STAGES wind 5/10/15/20). The
  // local wave push is added per chunk in update() for variation.
  current() {
    const wind = this.sea && this.sea.stageIdx !== undefined
      ? [5, 10, 15, 20][this.sea.stageIdx] || 5 : 5;
    return { x: 0.20 + wind * 0.012, z: 0.10 + wind * 0.004 };
  }
  _allocChunk() {
    for (const m of this.chunkPool) if (!m.visible) return m;
    return null;
  }
  _allocSlick() {
    for (const m of this.slickPool) if (!m.visible) return m;
    return null;
  }
  _reclaimOldest() {
    // v1.6.0 D2: reclamation is a FADE, not a pop — the oldest
    // non-fading field starts a ~3 s fade (chunks shrink, slick/ring
    // opacity → 0, see update()); its pool slots free only when the
    // fade completes (_purgeFaded). Returns false when every field is
    // already fading — the caller then spawns with fewer chunks.
    const f = this.fields.find(f => f.fading === undefined);
    if (!f) return false;
    f.fading = 0;
    return true;
  }
  _purgeFaded() {
    let n = 0;
    for (let i = this.fields.length - 1; i >= 0; i--) {
      const f = this.fields[i];
      if (f.fading === undefined || f.fading < 3) continue;
      for (const rec of f.chunks) { rec.mesh.visible = false; rec.mesh.userData.wreck = null; }
      if (f.slick) { f.slick.visible = false; f.slick.userData.wreck = null; }
      if (f.ring) { f.ring.visible = false; f.ring.userData.wreck = null; }
      this.fields.splice(i, 1);
      n++;
    }
    return n;
  }
  // Spawn one wreck field. opts: {name, heading, along (field half-length
  // along the hull, m), across (half-width, m), chunks, slickR0 (oil
  // radius at birth, m), vx, vz (inherited surface velocity, m/s)}.
  // Returns the field record, or null if the pools are exhausted even
  // after reclaiming (cannot happen while fields exist — reclaim frees
  // whole fields — but a single huge request is clamped, never fatal).
  spawn(x, z, opts = {}) {
    // v1.6.5: chunks: 0 is a real value (a crashed jet leaves a slick
    // only) — do not let the || default turn it into 10.
    const n = Math.min(opts.chunks !== undefined ? opts.chunks : WRECK_CHUNKS_INTACT, WRECK_MAX_CHUNKS);
    // Make room: purge finished fades, then fade the oldest field if
    // still short. A fade frees its slots in ~3 s — the spawn does not
    // wait for it, it just gets fewer chunks if the pools are full
    // (the allocation loop below breaks on a null mesh).
    this._purgeFaded();
    let free = this.chunkPool.filter(m => !m.visible).length;
    let guard = 0;
    while (free < n && this.fields.length && guard++ < WRECK_MAX_FIELDS + 2) {
      if (this._purgeFaded() > 0) { free = this.chunkPool.filter(m => !m.visible).length; continue; }
      if (!this._reclaimOldest()) break;
      break; // one fade at a time per spawn
    }
    while (this.fields.length >= WRECK_MAX_FIELDS) {
      if (this._purgeFaded() > 0) continue;
      if (!this._reclaimOldest()) break;
      break;
    }
    const heading = opts.heading || 0;
    const along = opts.along || 120, across = opts.across || 35;
    const side = opts.side === 'enemy' ? 'enemy' : 'player';
    // v1.9.0: a battleship's field comes from her own library (turret
    // and VLS-pod fragments); a helicarrier's from hers. Falls back
    // to the helicarrier library if the battleship one never baked.
    const lib = opts.shipType === 'helibattleship' ? (this._libHB || this._lib || []) : (this._lib || []);
    if (!lib.length && !this._libWarned) {
      this._libWarned = true;
      console.warn('wreckage: no fragment library — spawning slick only, no chunks');
    }
    const fx = Math.sin(heading), fz = -Math.cos(heading);
    const rx = Math.cos(heading), rz = Math.sin(heading);
    const field = {
      name: opts.name || 'wreck', born: opts.born !== undefined ? opts.born : 0,
      chunks: [], slick: null, ring: null, x, z, heading, r0: opts.slickR0 || 45,
      burning: !!opts.burning, // v1.5.0 D12: burning slick — orange
      // emissive edge + flames on the water for the first minute, then
      // the fuel burns out and the slick stays as oil.
    };
    for (let i = 0; i < n; i++) {
      const mesh = this._allocChunk();
      if (!mesh) break;
      // v1.6.5: the chunk IS a fragment of the carrier — picked from
      // the baked library by side, scaled UNIFORMLY so the deck
      // texture and runway markings are never stretched. Without a
      // library there are no chunks at all (slick only).
      if (!lib.length) break;
      const f = lib[(i + this.spawned) % lib.length];
      // Scatter along the hull axis (elongated ellipse), denser near
      // the centre; a couple of big hull plates, the rest medium plates.
      // v1.6.7 minimum fragment size (Nicholas 29 Nov: NO overly small
      // parts — the fragment set is simplified rather than keeping a
      // small alien piece): every chunk is 20-34 m long. The old
      // 5-18 m small frags are gone — at 5 m they read as anonymous
      // dark specks, not carrier parts. WRECK_MIN_LEN is the floor;
      // the library entries' natural lengths (18-32 m) all scale into
      // it (k clamps at 0.35..1.8, so the smallest possible chunk is
      // still >= 20 m: wantLen >= 20 and k >= wantLen/natLen).
      const a = (Math.random() * 2 - 1), b = (Math.random() * 2 - 1);
      const da = a * along * (0.35 + 0.65 * Math.abs(a));
      const db = b * across * (0.4 + 0.6 * Math.abs(b));
      const cx = x + fx * da + rx * db;
      const cz = z + fz * da + rz * db;
      const big = i < 2;
      const wantLen = big ? 22 + Math.random() * 12 : 20 + Math.random() * 14;
      const k = Math.max(0.35, Math.min(1.8, wantLen / f.natLen));
      const len = f.natLen * k, wid = f.natWid * k, thk = f.natThk * k;
      mesh.geometry = f.geo;
      mesh.material = side === 'enemy' ? f.matsEnemy : f.mats;
      mesh.scale.setScalar(k);
      mesh.position.set(cx, 0, cz);
      mesh.rotation.set((Math.random() - 0.5) * 0.25, Math.random() * Math.PI * 2, (Math.random() - 0.5) * 0.25);
      mesh.visible = true;
      mesh.userData.wreck = field;
      // Outward spread velocity (decays slowly) + inherited velocity
      // from the sinking hull/piece, so the field visibly spreads in
      // the first minutes instead of sitting as one pile.
      const oa = Math.atan2(cx - x, cz - z);
      const spread = 0.3 + Math.random() * 1.2;
      field.chunks.push({
        mesh, x: cx, z: cz,
        vx: (opts.vx || 0) * 0.3 + Math.sin(oa) * spread,
        vz: (opts.vz || 0) * 0.3 + Math.cos(oa) * spread,
        yaw: mesh.rotation.y, yawRate: Math.max(-0.2 / len, Math.min(0.2 / len, (Math.random() - 0.5) * 0.05)),
        bobPhase: Math.random() * Math.PI * 2, bobAmp: 0.25 + Math.random() * 0.35,
        thk, len, wid, k,
      });
    }
    const slick = this._allocSlick();
    if (slick) {
      slick.position.set(x, 0.3, z);
      slick.scale.set(field.r0, field.r0, 1);
      slick.material.opacity = 0.55;
      slick.visible = true;
      slick.userData.wreck = field;
      field.slick = slick;
    }
    // v1.5.0 D12: a burning slick gets its orange edge ring, sized to
    // the slick, riding just above it.
    if (field.burning) {
      const ring = this.ringPool.find(m => !m.visible);
      if (ring) {
        ring.position.set(x, 0.35, z);
        ring.scale.set(field.r0, field.r0, 1);
        ring.visible = true;
        ring.userData.wreck = field;
        field.ring = ring;
      }
    }
    this.fields.push(field);
    this.spawned++;
    return field;
  }
  update(dt, time, vfx) {
    if (!this.fields.length || dt <= 0) return;
    // Throttle: stepSim substeps (up to 16/frame at timescale 8) must
    // not each pay the wave-field cost — update at most every 0.1 s
    // of game time, with the elapsed game time as the effective dt.
    if (this._lastT !== undefined && time - this._lastT < 0.1) return;
    const effDt = this._lastT === undefined ? dt : Math.min(1, time - this._lastT);
    this._lastT = time;
    dt = effDt;
    const cur = this.current();
    for (const f of this.fields) {
      const age = Math.max(0, time - f.born);
      // Oil spreads and thins: radius grows ~0.10 m/s to ~2.2x birth
      // radius over ~10 min, opacity eases 0.55 -> 0.42 and holds —
      // it never fades out (persistence is the point).
      if (f.slick && f.slick.visible) {
        const r = Math.min(f.r0 * 2.2, f.r0 + age * 0.10);
        f.slick.scale.set(r, r, 1);
        f.slick.material.opacity = Math.max(0.42, 0.55 - age * 0.0002);
        const sh = this.sea.waveHeight(f.slick.position.x, f.slick.position.z, time);
        f.slick.position.y = sh + 0.35;
        // The slick drifts with the current too (slower than chunks —
        // oil rides the surface film, not the chop).
        f.slick.position.x += cur.x * 0.6 * dt;
        f.slick.position.z += cur.z * 0.6 * dt;
        f.x = f.slick.position.x; f.z = f.slick.position.z;
      }
      // v1.5.0 D12: the burning ring rides the slick's edge and fades
      // as the fuel burns out (gone after ~60 s); while it burns, the
      // slick throws orange flame particles — pool-guarded, ~6/s.
      if (f.ring && f.ring.visible) {
        const r = f.slick ? f.slick.scale.x : f.r0;
        f.ring.position.set(f.x, (f.slick ? f.slick.position.y : 0.3) + 0.05, f.z);
        f.ring.scale.set(r, r, 1);
        f.ring.material.opacity = Math.max(0, 0.8 - age / 75);
        if (age > 60) { f.ring.visible = false; f.ring.userData.wreck = null; f.ring = null; f.burning = false; }
        else if (vfx) {
          f._flameAcc = (f._flameAcc || 0) + dt;
          if (f._flameAcc >= 0.5) {
            f._flameAcc = 0;
            vfx.slickFlame(f.x, f.slick ? f.slick.position.y : 0.3, f.z, 6);
          }
        }
      }
      let sx = 0, sz = 0;
      for (const rec of f.chunks) {
        // Spread velocity decays with a ~60 s time constant; the
        // steady current + a whisper of the local wave push keep the
        // field moving after the spread dies away.
        const drag = Math.exp(-dt / 60);
        rec.vx *= drag; rec.vz *= drag;
        const push = this.sea.wavePush(rec.x, rec.z, time);
        rec.x += (rec.vx + cur.x + push.x * 0.3) * dt;
        rec.z += (rec.vz + cur.z + push.z * 0.3) * dt;
        // v1.4.0 mass (audit F12): NO fixed-frequency bob term — the
        // old sin(time·0.5) forced every chunk, 6 m or 26 m, onto one
        // 12.6 s period. Instead the wave is sampled at 2–3 points
        // along the chunk's length and averaged: a 26 m plate does
        // not rise and fall with a 12 m wavelength wave, a 6 m
        // fragment does. Tilt comes from the local wave slope, scaled
        // down with size; freeboard from thickness — the centre sits
        // 0.3×thk below the mean surface, so the top rides
        // 0.2×thk above it (a 3 m plate shows ~0.6 m, an 11 m hull
        // block ~2.2 m). The old 0.6 factor buried chunky real
        // fragments: an 11 m block's top sat 1.1 m under the surface
        // and read as nothing at all. The fragments are centred on
        // their origin (see _mergeParts), so this acts on the
        // fragment itself. Yaw rate capped at 0.2/L.
        const len = rec.len || 10;
        const fx = Math.sin(rec.yaw), fz = Math.cos(rec.yaw);
        const wh0 = this.sea.waveHeight(rec.x, rec.z, time);
        const whA = this.sea.waveHeight(rec.x + fx * len * 0.25, rec.z + fz * len * 0.25, time);
        const whB = this.sea.waveHeight(rec.x - fx * len * 0.25, rec.z - fz * len * 0.25, time);
        const wh = (wh0 + whA + whB) / 3;
        const od = this.sea.getOceanDataAt(rec.x, rec.z, time);
        const tiltScale = Math.min(1, 10 / len); // small fragments follow the slope, big plates average it out
        rec.yaw += Math.max(-0.2 / len, Math.min(0.2 / len, rec.yawRate)) * dt;
        rec.mesh.position.set(rec.x, wh - rec.thk * 0.3, rec.z);
        rec.mesh.rotation.y = rec.yaw;
        rec.mesh.rotation.x = od.slopeZ * tiltScale;
        rec.mesh.rotation.z = -od.slopeX * tiltScale;
        sx += rec.x; sz += rec.z;
      }
      if (f.chunks.length) { f.cx = sx / f.chunks.length; f.cz = sz / f.chunks.length; }
      else if (f.slick) { f.cx = f.slick.position.x; f.cz = f.slick.position.z; }
      // v1.6.0 D2: a fading field shrinks its chunks and fades its
      // slick/ring to nothing over 3 s, then _purgeFaded frees the
      // slots. Nothing pops: the wreck visibly disperses instead.
      if (f.fading !== undefined) {
        f.fading += dt;
        const ff = Math.min(1, f.fading / 3);
        for (const rec of f.chunks) {
          // v1.6.5: fragments are scaled uniformly (rec.k), so the fade
          // shrinks them uniformly too — never stretch a deck fragment.
          rec.mesh.scale.setScalar(rec.k * (1 - ff));
        }
        if (f.slick) f.slick.material.opacity = 0.55 * (1 - ff);
        if (f.ring) f.ring.material.opacity = 0.8 * (1 - ff);
      }
    }
    this._purgeFaded();
  }
  get chunkCount() { return this.chunkPool.filter(m => m.visible).length; }
  get slickCount() { return this.slickPool.filter(m => m.visible).length; }
  clear() {
    for (const f of this.fields) {
      for (const rec of f.chunks) { rec.mesh.visible = false; rec.mesh.userData.wreck = null; }
      if (f.slick) { f.slick.visible = false; f.slick.userData.wreck = null; }
      if (f.ring) { f.ring.visible = false; f.ring.userData.wreck = null; }
    }
    this.fields.length = 0;
  }
  // Probe/debug summary: per-field centroid (drift-measurable),
  // chunk/slick counts, slick radii, ages.
  summary(time) {
    return {
      fields: this.fields.length, chunks: this.chunkCount, slicks: this.slickCount,
      spawned: this.spawned,
      caps: { chunks: WRECK_MAX_CHUNKS, slicks: WRECK_MAX_SLICKS, fields: WRECK_MAX_FIELDS },
      list: this.fields.map(f => ({
        name: f.name, age: time !== undefined ? +(time - f.born).toFixed(1) : null,
        chunks: f.chunks.length, slick: !!f.slick, burning: !!f.burning,
        fading: f.fading !== undefined,
        slickR: f.slick ? +f.slick.scale.x.toFixed(1) : 0,
        cx: f.cx !== undefined ? +f.cx.toFixed(1) : +f.x.toFixed(1),
        cz: f.cz !== undefined ? +f.cz.toFixed(1) : +f.z.toFixed(1),
        x: +f.x.toFixed(1), z: +f.z.toFixed(1),
      })),
    };
  }
}
