// we2-wire.js — zero-dependency 3D wireframe engine for The Wandering Earth II FUI.
// Canvas 2D, depth-tested geometry and model-specific light, render-on-demand.
// Models are plain data { name, label, verts, edges, parts } built with geo.builder()
// and live in ./we2-wire-models.js. Export to OBJ / JSON / Three.js positions for
// other 3D tools. Spec: ../references/wireframes.md
//
//   import { Wire, geo, toOBJ } from './we2-wire.js';
//   import { models } from './we2-wire-models.js';
//   const w = new Wire(canvas, { model: models.engine(), build: true, spin: false });
import { renderRing } from './we2-ring-render.js';
import { projectLunarTrace } from './we2-study-celestial.js';
import { upperJointFraction, upperJointProfiles } from './we2-study-elevator-upper-cycle.js';

/* ------------------------------------------------------------------ */
/* Math                                                                */
/* ------------------------------------------------------------------ */
const I = () => [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]; // 3x3 rotation-scale + translation (column-major 3x3 then t)
function mul(a, b) {
  // a ∘ b  (apply b first, then a)
  const r = new Array(12);
  for (let c = 0; c < 3; c++)
    for (let row = 0; row < 3; row++)
      r[c * 3 + row] = a[row] * b[c * 3] + a[3 + row] * b[c * 3 + 1] + a[6 + row] * b[c * 3 + 2];
  for (let row = 0; row < 3; row++)
    r[9 + row] = a[row] * b[9] + a[3 + row] * b[10] + a[6 + row] * b[11] + a[9 + row];
  return r;
}
function apply(m, [x, y, z]) {
  return [m[0] * x + m[3] * y + m[6] * z + m[9], m[1] * x + m[4] * y + m[7] * z + m[10], m[2] * x + m[5] * y + m[8] * z + m[11]];
}
function rotX(a) { const c = Math.cos(a), s = Math.sin(a); return [1, 0, 0, 0, c, s, 0, -s, c, 0, 0, 0]; }
function rotY(a) { const c = Math.cos(a), s = Math.sin(a); return [c, 0, -s, 0, 1, 0, s, 0, c, 0, 0, 0]; }
function rotZ(a) { const c = Math.cos(a), s = Math.sin(a); return [c, s, 0, -s, c, 0, 0, 0, 1, 0, 0, 0]; }
function trans([x, y, z]) { return [1, 0, 0, 0, 1, 0, 0, 0, 1, x, y, z]; }
function scl(s) { const [x, y, z] = Array.isArray(s) ? s : [s, s, s]; return [x, 0, 0, 0, y, 0, 0, 0, z, 0, 0, 0]; }
const DEG = Math.PI / 180;

/* ------------------------------------------------------------------ */
/* Geometry builder                                                    */
/* ------------------------------------------------------------------ */
/**
 * geo.builder(name, label) → b
 *   b.part(id, { zh, en })               start a named, selectable part (all edges until the next part())
 *   b.push({ t:[x,y,z], r:[deg,deg,deg], s }) / b.pop()   transform stack (r applied X, then Y, then Z)
 *   b.line(p, q) · b.poly(points, closed)
 *   b.circle({ r, seg, at, axis })        axis: 'y' (default, ring in XZ), 'x', 'z'
 *   b.cylinder({ r, r2, h, seg, rings, ribs, at, axis, caps })   ribs = vertical lines (default seg)
 *   b.cone({ r, h, seg, at, axis })
 *   b.lathe({ profile:[[r,y],...], seg, ribs, at, axis })        surface of revolution
 *   b.torus({ R, r, segU, segV, at, axis })
 *   b.sphere({ r, lat, lon, at })
 *   b.box({ w, h, d, at }) · b.panel({ w, h, nx, ny, at, plane:'xy'|'xz'|'yz' })
 *   b.truss({ from, to, w, bays })        square lattice truss with diagonals
 *   b.done() → model
 * Units are arbitrary; the camera fits the bounds. +Y is up.
 */
export const geo = {
  builder(name, label = {}) {
    const verts = [];
    const edges = [];
    const parts = [];
    const occluders = [];
    let index = new Map();
    let stack = [I()];
    let part = -1;
    const M = () => stack[stack.length - 1];
    const v = (p) => {
      const q = apply(M(), p);
      const key = q.map((n) => Math.round(n * 1e4)).join(',');
      let k = index.get(key);
      if (k === undefined) { k = verts.length; verts.push(q); index.set(key, k); }
      return k;
    };
    const e = (a, b) => {
      if (part < 0) b_.part('main', { zh: '主体', en: 'Body' });
      const i = v(a), j = v(b);
      if (i !== j) edges.push([i, j, part]);
    };
    const orient = (axis) => (axis === 'x' ? rotZ(-90 * DEG) : axis === 'z' ? rotX(90 * DEG) : I());
    const local = (at = [0, 0, 0], axis = 'y', fn) => { b_.push({ m: mul(trans(at), orient(axis)) }); fn(); b_.pop(); };
    const ring = (r, y, seg) => Array.from({ length: seg }, (_, i) => [r * Math.cos((i / seg) * 2 * Math.PI), y, r * Math.sin((i / seg) * 2 * Math.PI)]);
    function skin(levels) {
      for (let j = 1; j < levels.length; j++) {
        const low = levels[j-1], high = levels[j];
        low.forEach((p,i) => {
          const next = (i+1) % low.length;
          b_.face([p,low[next],high[next],high[i]]);
        });
      }
    }
    const b_ = {
      part(id, lbl = {}) {
        part = parts.findIndex((p) => p.id === id);
        if (part < 0) { parts.push({ id, zh: lbl.zh ?? id, en: lbl.en ?? id }); part = parts.length - 1; }
        return b_;
      },
      push({ t, r, s, m } = {}) {
        let x = I();
        if (m) x = m;
        else {
          if (s !== undefined) x = mul(scl(s), x);
          if (r) x = mul(rotZ((r[2] || 0) * DEG), mul(rotY((r[1] || 0) * DEG), mul(rotX((r[0] || 0) * DEG), x)));
          if (t) x = mul(trans(t), x);
        }
        stack.push(mul(M(), x));
        return b_;
      },
      pop() { if (stack.length > 1) stack.pop(); return b_; },
      line(p, q) { e(p, q); return b_; },
      // Keep the vertices of independently driven pieces separate at a shared bearing.
      group(build) {
        const previous = index, start = verts.length;
        index = new Map();
        try { build(b_); } finally { index = previous; }
        return Array.from({length:verts.length-start}, (_,i) => i+start);
      },
      face(points) {
        if (part < 0) b_.part('main', {zh:'主体', en:'Body'});
        const ids = points.map(v);
        for (let i=2; i<ids.length; i++) {
          const a=ids[0], b=ids[i-1], c=ids[i];
          if (a!==b && b!==c && c!==a) occluders.push([a,b,c,part]);
        }
        return b_;
      },
      poly(pts, closed = false) {
        for (let i = 0; i < pts.length - 1; i++) e(pts[i], pts[i + 1]);
        if (closed && pts.length > 2) e(pts[pts.length - 1], pts[0]);
        return b_;
      },
      circle({ r = 1, seg = 48, at, axis = 'y' } = {}) { local(at, axis, () => b_.poly(ring(r, 0, seg), true)); return b_; },
      cylinder({ r = 1, r2, h = 1, seg = 32, rings = 2, ribs, at, axis = 'y', caps = false } = {}) {
        const R2 = r2 ?? r;
        const nr = Math.max(2, rings);
        const rb = ribs ?? seg;
        local(at, axis, () => {
          const levels = Array.from({ length: nr }, (_, k) => { const t = k / (nr - 1); return ring(r + (R2 - r) * t, h * t, seg); });
          levels.forEach((L) => b_.poly(L, true));
          skin(levels);
          if (caps) { b_.face(levels[0]); b_.face(levels[nr-1]); }
          if (rb > 0) for (let i = 0; i < seg; i += Math.max(1, Math.round(seg / rb))) b_.line(levels[0][i], levels[nr - 1][i]);
          if (caps) [levels[0], levels[nr - 1]].forEach((L, k) => { const c = [0, k ? h : 0, 0]; for (let i = 0; i < seg; i += Math.max(1, Math.round(seg / 8))) b_.line(c, L[i]); });
        });
        return b_;
      },
      cone({ r = 1, h = 1, seg = 32, at, axis = 'y', rings = 2 } = {}) { return b_.cylinder({ r, r2: 0.0001, h, seg, at, axis, rings, ribs: Math.min(seg, 16) }); },
      lathe({ profile, seg = 32, ribs, at, axis = 'y' } = {}) {
        const rb = ribs ?? Math.min(seg, 16);
        local(at, axis, () => {
          const levels = profile.map(([r, y]) => ring(r, y, seg));
          skin(levels);
          levels.forEach((L, k) => { if (profile[k][0] > 1e-6) b_.poly(L, true); });
          for (let i = 0; i < seg; i += Math.max(1, Math.round(seg / rb)))
            for (let k = 0; k < levels.length - 1; k++) b_.line(levels[k][i], levels[k + 1][i]);
        });
        return b_;
      },
      torus({ R = 2, r = 0.3, segU = 48, segV = 8, at, axis = 'y', ribs } = {}) {
        const rb = ribs ?? segU / 2;
        local(at, axis, () => {
          const levels = [];
          for (let j = 0; j < segV; j++) {
            const a = (j / segV) * 2 * Math.PI;
            levels.push(ring(R + r * Math.cos(a), r * Math.sin(a), segU));
            b_.poly(levels[j], true);
          }
          skin([...levels,levels[0]]);
          for (let i = 0; i < segU; i += Math.max(1, Math.round(segU / rb))) {
            const u = (i / segU) * 2 * Math.PI;
            const pts = Array.from({ length: segV }, (_, j) => { const a = (j / segV) * 2 * Math.PI; const rr = R + r * Math.cos(a); return [rr * Math.cos(u), r * Math.sin(a), rr * Math.sin(u)]; });
            b_.poly(pts, true);
          }
        });
        return b_;
      },
      sphere({ r = 1, lat = 12, lon = 24, at } = {}) {
        local(at, 'y', () => {
          skin(Array.from({length:lat+1}, (_,i) => ring(r*Math.sin(i*Math.PI/lat),r*Math.cos(i*Math.PI/lat),lon)));
          for (let i = 1; i < lat; i++) { const p = (i / lat) * Math.PI; b_.poly(ring(r * Math.sin(p), r * Math.cos(p), lon), true); }
          for (let j = 0; j < lon; j++) {
            const u = (j / lon) * 2 * Math.PI;
            b_.poly(Array.from({ length: lat + 1 }, (_, i) => { const p = (i / lat) * Math.PI; return [r * Math.sin(p) * Math.cos(u), r * Math.cos(p), r * Math.sin(p) * Math.sin(u)]; }));
          }
        });
        return b_;
      },
      box({ w = 1, h = 1, d = 1, at = [0, 0, 0] } = {}) {
        const [x, y, z] = at, a = w / 2, c = d / 2;
        const p = [[x - a, y, z - c], [x + a, y, z - c], [x + a, y, z + c], [x - a, y, z + c]];
        const q = p.map(([px, , pz]) => [px, y + h, pz]);
        b_.poly(p, true).poly(q, true);
        skin([p,q]); b_.face(p); b_.face(q);
        p.forEach((pt, i) => b_.line(pt, q[i]));
        return b_;
      },
      panel({ w = 1, h = 1, nx = 4, ny = 2, at = [0, 0, 0], plane = 'xy' } = {}) {
        const P = (u, vv) => { const [x, y, z] = at; return plane === 'xz' ? [x + u, y, z + vv] : plane === 'yz' ? [x, y + vv, z + u] : [x + u, y + vv, z]; };
        b_.face([P(-w/2,-h/2),P(w/2,-h/2),P(w/2,h/2),P(-w/2,h/2)]);
        for (let i = 0; i <= nx; i++) { const u = -w / 2 + (w * i) / nx; b_.line(P(u, -h / 2), P(u, h / 2)); }
        for (let j = 0; j <= ny; j++) { const vv = -h / 2 + (h * j) / ny; b_.line(P(-w / 2, vv), P(w / 2, vv)); }
        return b_;
      },
      truss({ from, to, w = 0.2, bays = 8 } = {}) {
        const d = [to[0] - from[0], to[1] - from[1], to[2] - from[2]];
        const L = Math.hypot(...d) || 1;
        const n = d.map((x) => x / L);
        const up = Math.abs(n[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
        const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
        const norm = (a) => { const l = Math.hypot(...a) || 1; return a.map((x) => x / l); };
        const u = norm(cross(n, up)), vv = norm(cross(n, u));
        const corner = (k, t) => {
          const su = k === 0 || k === 3 ? -1 : 1, sv = k < 2 ? -1 : 1;
          return [0, 1, 2].map((i) => from[i] + d[i] * t + (u[i] * su + vv[i] * sv) * (w / 2));
        };
        for (let k = 0; k < 4; k++) b_.line(corner(k, 0), corner(k, 1));
        for (let s = 0; s <= bays; s++) {
          const t = s / bays;
          b_.poly([0, 1, 2, 3].map((k) => corner(k, t)), true);
          if (s < bays) for (let k = 0; k < 4; k++) b_.line(corner(k, t), corner((k + 1) % 4, (s + 1) / bays));
        }
        return b_;
      },
      done() {
        const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
        verts.forEach((p) => p.forEach((x, i) => { lo[i] = Math.min(lo[i], x); hi[i] = Math.max(hi[i], x); }));
        const center = lo.map((x, i) => (x + hi[i]) / 2);
        const radius = Math.max(1e-6, ...verts.map((p) => Math.hypot(p[0] - center[0], p[1] - center[1], p[2] - center[2])));
        const pc = parts.map(() => [0, 0, 0, 0]);
        edges.forEach(([a, b, k]) => { [a, b].forEach((i) => { pc[k][0] += verts[i][0]; pc[k][1] += verts[i][1]; pc[k][2] += verts[i][2]; pc[k][3]++; }); });
        parts.forEach((p, k) => { const n = pc[k][3] || 1; p.centroid = [pc[k][0] / n, pc[k][1] / n, pc[k][2] / n]; p.edges = edges.filter((x) => x[2] === k).length; });
        return { name, label: { zh: label.zh ?? name, en: label.en ?? name }, verts, edges, parts, occluders, bounds: { lo, hi, center, radius } };
      },
    };
    return b_;
  },
};

/* ------------------------------------------------------------------ */
/* Export                                                              */
/* ------------------------------------------------------------------ */
/** Wavefront OBJ with line elements, one `o` group per part. Blender imports it as edges. */
export function toOBJ(model, { scale = 1 } = {}) {
  const out = [`# ${model.label.en} / ${model.label.zh}`, `# we2-wire · ${model.verts.length} verts · ${model.edges.length} edges`];
  model.verts.forEach(([x, y, z]) => out.push(`v ${(x * scale).toFixed(4)} ${(y * scale).toFixed(4)} ${(z * scale).toFixed(4)}`));
  model.parts.forEach((p, k) => {
    out.push(`o ${p.id}`);
    model.edges.forEach(([a, b, pk]) => { if (pk === k) out.push(`l ${a + 1} ${b + 1}`); });
  });
  return out.join('\n') + '\n';
}
/** Plain JSON (verts, edges, parts) — use hydrate(JSON.parse(text)) before passing to Wire. */
export const toJSON = (model) => JSON.stringify({ name: model.name, label: model.label, verts: model.verts, edges: model.edges, parts: model.parts.map(({ id, zh, en }) => ({ id, zh, en })), occluders:model.occluders, ring:model.ring, study:model.study });
/** Float32Array of segment endpoints for THREE.LineSegments: new THREE.BufferAttribute(positions(m), 3). */
export function positions(model) {
  const a = new Float32Array(model.edges.length * 6);
  model.edges.forEach(([i, j], k) => { a.set(model.verts[i], k * 6); a.set(model.verts[j], k * 6 + 3); });
  return a;
}
/** Re-derive bounds/centroids for a model loaded from JSON. */
export function hydrate(data) {
  const b = geo.builder(data.name, data.label);
  data.parts.forEach((p) => b.part(p.id, p));
  const m = b.done();
  m.verts = data.verts; m.edges = data.edges;
  if (data.occluders) m.occluders = data.occluders;
  if (data.ring) m.ring = data.ring;
  if (data.study) m.study = data.study;
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  m.verts.forEach((p) => p.forEach((x, i) => { lo[i] = Math.min(lo[i], x); hi[i] = Math.max(hi[i], x); }));
  const center = lo.map((x, i) => (x + hi[i]) / 2);
  m.bounds = { lo, hi, center, radius: Math.max(...m.verts.map((p) => Math.hypot(p[0] - center[0], p[1] - center[1], p[2] - center[2]))) };
  m.parts.forEach((p, k) => { const es = m.edges.filter((e) => e[2] === k); const s = [0, 0, 0]; es.forEach(([a, c]) => [a, c].forEach((i) => m.verts[i].forEach((x, j) => (s[j] += x)))); const n = es.length * 2 || 1; p.centroid = s.map((x) => x / n); p.edges = es.length; });
  return m;
}

/* ------------------------------------------------------------------ */
/* Renderer                                                            */
/* ------------------------------------------------------------------ */
const isFrozen = () => document.documentElement.dataset.frozen === 'true';
const unit = t => Math.min(1, Math.max(0, Number.isFinite(t) ? t : 0));
const AXES = ['X', 'Y', 'Z'];

function approach(t, start = 0, finish = 1) {
  const u = unit((t - start) / (finish - start));
  return u * u * (3 - 2 * u);
}

function hinge(pivot, rotation) {
  return mul(trans(pivot), mul(rotation, trans(pivot.map(v => -v))));
}

const axisVectors = {x:[1,0,0],y:[0,1,0],z:[0,0,1]};
// Dwell at both travel limits. Position and wheel rotation use this same curve.
export function shuttlePosition(phase, dwell) {
  const cycle=((phase+.25)%1+1)%1;
  const leg=cycle<.5 ? cycle : 1-cycle;
  const t=Math.max(0,Math.min(1,(leg-dwell)/(.5-2*dwell)));
  return -1+2*t*t*t*(10+t*(-15+6*t));
}
function jointTravel(joint, seconds) {
  if (upperJointProfiles.has(joint.profile)) return joint.amount*upperJointFraction(joint.profile,seconds);
  const phase = seconds / joint.period + (joint.phase || 0);
  if(joint.profile==='boardingBridge' || joint.profile==='boardingDoor') {
    const cycle=((phase+.25)%1+1)%1;
    const distance=Math.min(cycle,1-cycle)/joint.dwell;
    // At the lower berth only: seat the bridge, open the doors, close them,
    // then withdraw the bridge fully within the cabin's stationary interval.
    const fraction=joint.profile==='boardingBridge' ? 1-approach(distance,.68,.96)
      : 1-approach(distance,.20,.58);
    return joint.amount*fraction;
  }
  if (joint.profile==='cargoDoor' || joint.profile==='cargoLatch') {
    const t=phase-Math.floor(phase);
    const ease=(a,b)=>{
      const u=Math.max(0,Math.min(1,(t-a)/(b-a)));
      return u*u*(3-2*u);
    };
    // Both rods reach their stops before either leaf can leave the seal.
    const travel=joint.profile==='cargoLatch' ? ease(0,.13)-ease(.87,1)
      : ease(.16,.49)-ease(.56,.84);
    return joint.amount*travel;
  }
  if(joint.dwell) {
    const start=shuttlePosition(joint.phase || 0,joint.dwell);
    return joint.amount*(shuttlePosition(phase,joint.dwell)-start);
  }
  return (joint.offset || 0) + joint.amount *
    (joint.kind === 'spin' ? phase : Math.sin(2*Math.PI*phase));
}
function activeAtStation(joint,fixture) {
  return !joint.station || joint.station===(fixture || 'vehicle');
}
function mechanismMatrix(joint, seconds) {
  const amount = jointTravel(joint,seconds);
  const axis = axisVectors[joint.axis] || joint.axis;
  if (joint.kind === 'slide') return trans(axis.map(v=>v*amount));
  const length = Math.hypot(...axis);
  const [x,y,z] = axis.map(v=>v/length);
  const c=Math.cos(amount*DEG), s=Math.sin(amount*DEG), d=1-c;
  return hinge(joint.pivot || [0,0,0], [
    c+x*x*d, y*x*d+z*s, z*x*d-y*s,
    x*y*d-z*s, c+y*y*d, z*y*d+x*s,
    x*z*d+y*s, y*z*d-x*s, c+z*z*d, 0,0,0,
  ]);
}

// Compile each distinct parent/child joint chain once. Faces, engraved lines,
// picks and the callout centroid all use the same transforms.
function mechanismRig(model) {
  const joints = model.study?.joints;
  if (!joints?.length) return null;
  const fromVertices = joints.map(j=>new Set(j.vertices || []));
  const bindings = model.parts.map(()=>new Map());
  const chains = new Map();
  function bind(i,k) {
    const part = bindings[k];
    if (part.has(i)) return part.get(i);
    const ids=[];
    joints.forEach((j,n)=>{
      if (j.parts?.includes(model.parts[k].id) || fromVertices[n].has(i)) ids.push(n);
    });
    const key=ids.join('/');
    if (ids.length && !chains.has(key)) chains.set(key,{ids,pose:null});
    const chain=chains.get(key) || null;
    part.set(i,chain);
    return chain;
  }
  const centers=model.parts.map(()=>new Map());
  for (const [a,b,k] of model.edges) for (const i of [a,b]) {
    const chain=bind(i,k);
    if (!chain) continue;
    if (!centers[k].has(chain)) centers[k].set(chain,{sum:[0,0,0],count:0});
    const bucket=centers[k].get(chain);
    bucket.count++;
    model.verts[i].forEach((v,j)=>bucket.sum[j]+=v);
  }
  for (const [a,b,c,k] of model.occluders||[]) for (const i of [a,b,c]) bind(i,k);
  for (const center of centers) for (const bucket of center.values())
    bucket.center=bucket.sum.map(v=>v/bucket.count);
  return {
    bindings, centers,
    update(seconds, parked, fixture) {
      const matrix=joints.map(j=>parked || !activeAtStation(j,fixture) ? I() : mechanismMatrix(j,seconds));
      for (const chain of chains.values())
        chain.pose=chain.ids.map(id=>matrix[id]).reduce((parent,child)=>mul(parent,child));
    }
  };
}

// Precompute centroids and weights of moving vertex sets for the HTML callouts.
function carriageRig(model) {
  const car=model.ring?.carriage;
  if (!car) return null;
  const groups=[car,...car.wheels], membership=new Map();
  groups.forEach((group,k)=>group.vertices.forEach(i=>membership.set(i,k)));
  const weights=model.parts.map(()=>groups.map(()=>({sum:[0,0,0],count:0})));
  for (const [a,b,k] of model.edges) for (const i of [a,b]) {
    const member=membership.get(i);
    if (member===undefined) continue;
    const w=weights[k][member];
    w.count++;
    model.verts[i].forEach((v,j)=>w.sum[j]+=v);
  }
  for (const part of weights) for (const w of part) if (w.count) w.sum=w.sum.map(v=>v/w.count);
  return {car,membership,weights,poses:[]};
}

function moveCarriage(rig,seconds) {
  // Eight seconds per round trip. Smooth tangent speed reaches zero at both
  // stops. A short dwell makes each reversal legible at inspection scale.
  const phase=(seconds%8)/4;
  const t=phase<1 ? phase : 2-phase;
  const angle=rig.car.travelRad*approach(t,.055,.945);
  const vehicle=hinge(rig.car.origin,rotZ(-angle));
  rig.poses=[vehicle,...rig.car.wheels.map(wheel=>
    mul(vehicle, hinge(wheel.center,rotZ(-angle*rig.car.trackRadius/wheel.radius))))];
}

// Offsets are expressed in original model coordinates. Nested hinges are composed
// in their deployed frame: the tip follows the root as both joints change angle.
const installationOffsets = {
  engine: { buttress:[0,2.8,0], tower:[0,4.4,0], chamber:[0,5.6,0], nozzle:[0,7,0], vanes:[0,8,0], beam:[0,9.7,0] },
  navigator: {
    bowHub:[6, 0, 0], habRing:[4, 0, 0], secRing:[-1.8, 0, 0],
    forwardModuleRing:[-3.5, 0, 0], aftModuleRing:[-5.5, 0, 0],
    arrays:[0, 4.7, 0], sternDrive:[-6, 0, 0], antenna:[0, 4.2, 0],
  },
};

function deployment(model, t, directions) {
  const transforms = new Array(model.parts.length).fill(null);
  let active = null;
  function mount(id, transform) {
    const index = model.parts.findIndex(part => part.id === id);
    if (index >= 0) transforms[index] = transform;
  }
  if (t >= 1) return { transforms, active };
  if (model.name === 'navigatorRing' && model.ring?.pinMotion) {
    // Seat the removable outer skin against its frame, then seat the pin in
    // the fixed ear bores. The bracket itself stays bolted to the structure.
    const lift = 1 - approach(t, 0, .50);
    if (lift) mount('shell', trans([0, lift*model.bounds.radius*.27, 0]));
    active = t < .43 ? 'shell' : 'joint';
  } else if (model.name === 'solarWing') {
    for (const [side, prefix] of [[-1, 'port'], [1, 'starboard']]) {
      const root = hinge([side * 2, 0, 0], rotZ(side * 72 * DEG * (1 - approach(t, 0, .64))));
      const tip = hinge([side * 8, 0, 0], rotZ(-side * 135 * DEG * (1 - approach(t, .24, 1))));
      const outer = mul(root, tip);
      mount(prefix + 'Inner', root);
      mount(prefix + 'Bridge', root);
      mount(prefix + 'Outer', outer);
      mount(prefix + 'Pad', outer);
    }
    active = t < .49 ? 'starboardInner' : 'starboardOuter';
  } else if (model.name === 'dish') {
    const pitch = hinge([0, 5, 0], rotX(-40 * DEG * (1 - approach(t))));
    for (const id of ['balance', 'backframe', 'reflector', 'feed']) mount(id, pitch);
    active = 'reflector';
  } else if (model.name === 'manipulator') {
    const elbow = hinge([-2, 11, 0], rotZ(60 * DEG * (1 - approach(t))));
    for (const id of ['forearm', 'wrist', 'grapple','mandrel']) mount(id, elbow);
    active = 'forearm';
  } else {
    const offsets = installationOffsets[model.name];
    const moving = model.parts.map((p, k) => ({id:p.id, k})).filter(({id}) => !offsets || offsets[id]);
    let lead = -1;
    moving.forEach(({id, k}, i) => {
      const start = moving.length > 1 ? .63 * i / (moving.length - 1) : 0;
      const span = moving.length > 1 ? .37 : 1;
      const fraction = 1 - approach(t, start, start + span);
      const offset = offsets ? offsets[id] : directions[k].map(v => v * model.bounds.radius * .37);
      if (fraction > 0) transforms[k] = trans(offset.map(v => v * fraction));
      const u = (t - start) / span;
      const speed = u >= 0 && u <= 1 ? u * (1 - u) : -1;
      if (speed > lead) { lead = speed; active = id; }
    });
  }
  return { transforms, active };
}

// Sample an actual outer vertex through the same articulated poses used to draw
// the mechanism. A swing on two serial hinges does not describe a circular arc.
function motionGuide(model, directions) {
  const part = ({solarWing:'starboardOuter', dish:'feed', manipulator:'grapple'})[model.name];
  if (!part) return null;
  const k = model.parts.findIndex(p => p.id === part);
  if (k < 0) return null;
  let vertex, maximum = -Infinity;
  for (const [a,b,j] of model.edges) if (j === k) {
    for (const i of [a,b]) {
      const p = model.verts[i];
      const reach = model.name === 'dish' ? Math.hypot(p[0],p[1]-5,p[2]) : p[0];
      if (reach > maximum) { maximum = reach; vertex = p; }
    }
  }
  if (!vertex) return null;
  const samples = Array.from({length:41}, (_, i) => {
    const pose = deployment(model, i / 40, directions).transforms[k];
    return pose ? apply(pose, vertex) : vertex;
  });
  return {k, vertex, samples};
}

function drawMotionGuide(ctx, guide, pose, shift, fraction, camera, colors) {
  if (!guide || fraction >= 1) return;
  const project = p => camera(shift ? apply(shift,p) : p);
  const current = camera(pose ? apply(pose, guide.vertex) : guide.vertex);
  const index = (guide.samples.length - 1) * fraction;
  const earlier = guide.samples.slice(Math.max(0, Math.floor(index)-6), Math.ceil(index)).map(project);
  const later = guide.samples.slice(Math.floor(index)+1).map(project);
  function plot(points,color,alpha) {
    if (points.length < 2) return;
    ctx.strokeStyle = color; ctx.globalAlpha = alpha;
    ctx.beginPath();
    points.forEach(([x,y], i) => i ? ctx.lineTo(x,y) : ctx.moveTo(x,y));
    ctx.stroke();
  }
  ctx.lineWidth = 1.45;
  plot([...earlier,current], colors.section, 1);
  ctx.setLineDash([3.5,4]);
  plot([current,...later], colors.crossing, .78);
  ctx.setLineDash([]);
  const [tx,ty] = project(guide.vertex);
  ctx.globalAlpha = 1; ctx.strokeStyle = colors.crossing; ctx.lineWidth = 1.3;
  ctx.beginPath();
  ctx.moveTo(tx,ty-4); ctx.lineTo(tx+4,ty); ctx.lineTo(tx,ty+4); ctx.lineTo(tx-4,ty);
  ctx.closePath(); ctx.stroke();
  ctx.fillStyle = colors.section;
  ctx.fillRect(current[0]-2.2,current[1]-2.2,4.4,4.4);
}

function sectionGeometry(model, shifts) {
  const {lo, hi} = model.bounds;
  const span = hi.map((v,i) => v - lo[i]);
  // Keep architectural sections transverse to the structure, including the
  // broad faces of the antenna and solar wing. Pitch and yaw never change the axis.
  const axis = ({engine:1, lunarEngine:2, quantum550w:0, elevator:1, dish:0, solarWing:0, navigator:0})[model.name]
    ?? span.indexOf(Math.max(...span));
  const min = [...lo], max = [...hi];
  if (shifts.some(Boolean)) {
    min.fill(Infinity); max.fill(-Infinity);
    for (const [a,b,k] of model.edges) {
      for (const i of [a,b]) for (let j=0;j<3;j++) {
        const value = model.verts[i][j] + (shifts[k]?.[9+j] || 0);
        if (value < min[j]) min[j] = value;
        if (value > max[j]) max[j] = value;
      }
    }
  }
  return {ax:axis, min, max};
}

function strokeSegments(ctx, segments, color, width, alpha = 1) {
  if (!segments.length) return;
  ctx.globalAlpha = alpha;
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.beginPath();
  for (let i = 0; i < segments.length; i += 2) {
    const [x,y] = segments[i], [u,v] = segments[i+1];
    ctx.moveTo(x, y); ctx.lineTo(u, v);
  }
  ctx.stroke();
}

function sectionPlate(ctx, section, cut, project, radius, color) {
  const {ax, min, max} = section;
  const u = (ax + 1) % 3, v = (ax + 2) % 3;
  const margin = radius * .09;
  const point = (x,y,d = cut) => {
    const p = [0,0,0];
    p[ax] = d;
    p[u] = min[u] - margin + (max[u] - min[u] + margin*2) * x;
    p[v] = min[v] - margin + (max[v] - min[v] + margin*2) * y;
    return project(p);
  };
  const corners = [point(0,0), point(1,0), point(1,1), point(0,1)];
  ctx.beginPath();
  corners.forEach(([x,y], i) => i ? ctx.lineTo(x,y) : ctx.moveTo(x,y));
  ctx.closePath(); ctx.fillStyle = color; ctx.globalAlpha = .105; ctx.fill();
  ctx.strokeStyle = color; ctx.lineWidth = 1.15; ctx.globalAlpha = .77; ctx.stroke();
  const grid = [], ticks = [];
  for (let i=1; i<16; i++) {
    const t = i / 16, major = i % 4 === 0;
    if (major) grid.push(point(t,0), point(t,1), point(0,t), point(1,t));
    const n = major ? .044 : .021;
    ticks.push(point(t,0), point(t,n), point(0,t), point(n,t));
  }
  strokeSegments(ctx, grid, color, .7, .25);
  strokeSegments(ctx, ticks, color, 1.1, .75);
  // The side flange measures the same sampling depth as the bright segments
  // immediately behind the cut. In an edge-on view it still shows the plane.
  const back = Math.max(min[ax], cut - (max[ax] - min[ax]) * .021);
  const flange = [point(0,0), point(1,0), point(1,0,back), point(0,0,back)];
  ctx.beginPath();
  flange.forEach(([x,y], i) => i ? ctx.lineTo(x,y) : ctx.moveTo(x,y));
  ctx.closePath(); ctx.globalAlpha = .34; ctx.fill();
  const brackets = [];
  for (const u of [0,1]) for (const v of [0,1]) {
    brackets.push(point(u,v), point(u ? .96 : .04,v), point(u,v), point(u,v ? .94 : .06));
  }
  strokeSegments(ctx, brackets, color, 1.8);
}

function interpolate(a,b,t) {
  return a.map((value, i) => value + (b[i] - value) * t);
}

/**
 * new Wire(canvas, options)
 *   model        a model from geo.builder().done() / models.*()
 *   yaw, pitch   initial view in degrees (default -30, 18)
 *   fov          perspective strength, degrees (default 32; 0 = orthographic)
 *   zoom         1 = fit bounds
 *   build        true → one-time construction draw-on (bottom-up by default), ≤ buildMs
 *   buildMs      default 1800 (snaps under reduced motion; pointer down skips)
 *   buildOrder   'y' (bottom-up, default) | 'part' (part by part) | 'radial' (centre out)
 *   spin         opt-in slow turntable (deg/s via spinSpeed, default 8); stops on freeze, drag, hidden tab, reduced motion
 *   interactive  drag to orbit, wheel to zoom, default true
 *   depth        depth fade: far lines dimmer (default true)
 *   select       part id highlighted in the wireframe accent
 *   explode      0..1 parts pushed out along their centroid direction
 *   onSelect(id) called when a part is clicked (nearest edge within 6px)
 * Methods: setModel(m, {build}), select(id), setExplode(t), setView({yaw,pitch,zoom}), setSpin(on),
 *          setOperating(on) plays the station mechanism with a stationary camera, setRingLayer(id),
 *          setInspection('off'|'scan'|'deploy', fraction), playInspection(mode,{from,to,duration}),
 *          pauseInspection(); inspection exposes mode, progress, playing, axis, hits and part.
 *          project(partId) → {x,y,visible} in CSS px (for HTML callouts), render(), destroy()
 * Colours come from CSS custom properties on the canvas, including --we2-wire-accent for selection and build.
 */
export class Wire {
  constructor(canvas, opts = {}) {
    this.c = canvas;
    this.ctx = canvas.getContext('2d');
    this.o = { yaw: -30, pitch: 18, fov: 32, zoom: 1, build: false, buildMs: 1800, buildOrder: 'y', spin: false, spinSpeed: 8, interactive: true, depth: true, select: null, explode: 0, lineWidth: 1, ...opts };
    this.yaw = this.o.yaw * DEG; this.pitch = this.o.pitch * DEG; this.zoom = this.o.zoom;
    this.explode = this.o.explode; this.selected = this.o.select;
    this.progress = 1; this._raf = 0; this._last = 0;
    this.inspection = {mode:'off', progress:0, playing:false, axis:'Y', hits:0, part:null};
    this._drivePhases = new Map();
    this._shifts = [];
    this._motion = matchMedia('(prefers-reduced-motion: reduce)');
    this._motionChange = () => {
      if (this._motion.matches) {
        this.operating = false;
        this.skipBuild();
        if (this.inspection.playing) this.setInspection(this.inspection.mode, this._inspectTarget);
      }
      this._loop();
    };
    this._motion.addEventListener('change', this._motionChange);
    this._colors();
    this._ro = new ResizeObserver(() => { this._size(); this.render(); });
    this._ro.observe(canvas);
    this._size();
    if (this.o.interactive) this._bind();
    this._vis = () => this._loop();
    document.addEventListener('visibilitychange', this._vis);
    this._fr = () => this._loop();
    document.documentElement.addEventListener('we2:freeze', this._fr);
    if (opts.model) this.setModel(opts.model, { build: this.o.build });
    this.setSpin(this.o.spin);
  }
  _colors() {
    const cs = getComputedStyle(this.c);
    const g = (n, f) => cs.getPropertyValue(n).trim() || f;
    this.col = {
      ink:g('--we2-ink', '#edf2f5'), signal:g('--we2-wire-accent', g('--we2-signal', '#afc7d7')),
      dim:g('--we2-dim', '#a1afbb'), eye:g('--we2-eye', '#e3281b'), ueg:g('--we2-ueg', '#91aec0'),
      section:g('--we2-wire-section', '#68e3df'), crossing:g('--we2-wire-crossing', '#ffac72'),
    };
  }
  _size() {
    const r = this.c.getBoundingClientRect();
    const dpr = Math.min(2, devicePixelRatio || 1);
    this.w = Math.max(1, r.width); this.h = Math.max(1, r.height);
    this.c.width = Math.round(this.w * dpr); this.c.height = Math.round(this.h * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  setModel(model, { build = false } = {}) {
    if (this._hasDrive && this.m) this._drivePhases.set(this.m.name,this._operatingTime);
    this.m = model;
    this.trackingJoint = null;
    this.cutaway = null;
    this.trackSpanX = null;
    this.fixture = null;
    this.ringLayer = 'all';
    this._operatingTime = this._drivePhases.get(model.name) || 0;
    const legacyWheel=model.ring?.rotor?.part || (model.name==='navigator' ? 'habRing' : null);
    const authoredWheel=model.study?.joints?.some(j=>j.parts?.includes(legacyWheel));
    this._rotorPart = legacyWheel && !authoredWheel ? model.parts.findIndex(p=>p.id===legacyWheel) : -1;
    this._carriage = carriageRig(model);
    this._mechanism = mechanismRig(model);
    this._tracePart=model.study?.lunarTrace ? model.parts.findIndex(p=>p.id===model.study.lunarTrace.part) : -1;
    this._hasDrive = this._rotorPart>=0 || Boolean(this._carriage || this._mechanism);
    this.operating = Boolean(this._hasDrive && !this._motion.matches && (this.o.operating ?? this.o.interactive));
    this._pinVertices = new Map();
    this._pinPartShift = null;
    for (const group of model.ring?.pinMotion || []) {
      for (const i of group.vertices) this._pinVertices.set(i,group.delta);
    }
    if (this._pinVertices.size) {
      const k=model.parts.findIndex(p=>p.id==='joint');
      const shift=[0,0,0];
      for (const [a,b,part] of model.edges) if (part===k) {
        for (const i of [a,b]) {
          const d=this._pinVertices.get(i);
          if (d) d.forEach((v,j)=>shift[j]+=v);
        }
      }
      this._pinPartShift=shift.map(v=>v/(2*model.parts[k].edges));
    }
    const { center } = model.bounds;
    // build order key per edge
    const key = this.o.buildOrder === 'part'
      ? (e, i) => e[2] + i * 1e-9
      : this.o.buildOrder === 'radial'
        ? (e) => Math.hypot(...[0, 1, 2].map((i) => (model.verts[e[0]][i] + model.verts[e[1]][i]) / 2 - center[i]))
        : (e) => Math.min(model.verts[e[0]][1], model.verts[e[1]][1]);
    this.order = model.edges.map((e, i) => [key(e, i), i]).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
    this.dir = model.parts.map((p) => { const d = p.centroid.map((x, i) => x - center[i]); const l = Math.hypot(...d) || 1; return d.map((x) => x / l); });
    this._guide = motionGuide(model,this.dir);
    Object.assign(this.inspection, {mode:'off', progress:0, playing:false, hits:0, part:null});
    this._updateShifts();
    this.inspection.axis = AXES[sectionGeometry(model, []).ax];
    this.progress = build && !this._motion.matches && !isFrozen() ? 0 : 1;
    this.render();
    this._loop();
    return this;
  }
  select(id) { this.selected = id; this.render(); }
  /** Restrict the sector inspection to one physical assembly, or restore the stack. */
  setRingLayer(id = 'all') {
    if (!['all','shell','frame','joint'].includes(id)) throw new RangeError('Unknown ring layer: ' + id);
    this.setVisiblePart(id);
  }
  setVisiblePart(id = 'all') {
    if (id !== 'all' && !this.m?.parts.some(part=>part.id===id)) throw new RangeError('Unknown subsystem: ' + id);
    this.ringLayer = id;
    this._scopeBacking = null;
    this.render();
  }
  _updateShifts() {
    const distance = this.explode * this.m.bounds.radius * .35;
    this._shifts = this.dir.map(d => distance ? trans(d.map(v => v * distance)) : null);
    this._section = null;
  }
  setExplode(t) {
    this.explode = unit(t);
    if (this.m) this._updateShifts();
    this.render();
    this._loop();
  }
  setInspection(mode, progress = 0) {
    if (!['off','scan','deploy'].includes(mode)) throw new RangeError('Unknown inspection mode: ' + mode);
    Object.assign(this.inspection, {mode, progress:unit(progress), playing:false, hits:0, part:null});
    if (mode !== 'off') this.progress = 1;
    this.render();
    this._loop();
  }
  playInspection(mode, {from = 0, to = 1, duration = mode === 'deploy' ? 3400 : 3000} = {}) {
    const end = unit(to);
    this.setInspection(mode, this._motion.matches ? end : from);
    if (!this.m || mode === 'off' || this.inspection.progress === end) return;
    this._inspectTarget = end;
    this._inspectRate = (end - this.inspection.progress) / Math.max(1, duration);
    this.inspection.playing = true;
    this.render();
    this._loop();
  }
  pauseInspection() {
    if (!this.inspection.playing) return;
    this.inspection.playing = false;
    this.render();
    this._loop();
  }
  setView({ yaw, pitch, zoom, target } = {}) {
    if (yaw !== undefined) this.yaw=yaw*DEG;
    if (pitch !== undefined) this.pitch=pitch*DEG;
    if (zoom !== undefined) this.zoom=zoom;
    if (target !== undefined) {
      this.viewTarget=target;
      this._zoomLimit=target ? Math.max(4,this.zoom*2.25) : 4;
    }
    this.render();
  }
  setSpin(on) { this.spinning = !!on; this._loop(); }
  replayBuild() {
    if (!this.m) return;
    Object.assign(this.inspection,{mode:'off',progress:0,playing:false,part:null,hits:0});
    this.progress=this._motion.matches || isFrozen() ? 1 : 0;
    this.render();
    this._loop();
  }
  /** Pause/resume the mechanism at the displayed phase. Orbit is independent. */
  setOperating(on) {
    this.operating = Boolean(on && this._hasDrive);
    this._loop();
  }
  get operatingTime() { return this._operatingTime; }
  /** Hold a documented operating pose without changing the viewer or the cut plane. */
  holdOperatingAt(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) throw new RangeError('Expected a nonnegative time in seconds');
    if (!this._hasDrive || this.driveParked) return false;
    this.operating = false;
    this._operatingTime = seconds;
    this.render();
    this._loop();
    return true;
  }
  skipBuild() {
    if (this.progress === 1) return;
    this.progress = 1;
    this.render();
    this._loop();
  }
  get driveParked() {
    return this.explode>0 || (this.inspection.mode==='deploy' && this.inspection.progress<1);
  }
  jointPosition(joint) {
    return this.driveParked || !activeAtStation(joint,this.fixture) ? 0 : jointTravel(joint,this._operatingTime);
  }
  jointVelocity(joint) {
    const t=this._operatingTime;
    return this.driveParked || !activeAtStation(joint,this.fixture) ? 0 : (jointTravel(joint,t+.001)-jointTravel(joint,t-.001))/.002;
  }
  get driveReady() {
    return this.operating && this.explode===0 && this.progress>=1 && (this.inspection.mode!=='deploy' || this.inspection.progress>=1);
  }
  _animating() {
    if (!this.m || isFrozen() || document.hidden) return false;
    if (this.driveReady) return true;
    if (this._motion.matches) return false;
    return this.progress < 1 || this.inspection.playing || (this.spinning && !this._drag);
  }
  _loop() {
    if (!this._animating()) {
      cancelAnimationFrame(this._raf);
      this._raf = 0;
      return;
    }
    if (this._raf) return;
    this._last = performance.now();
    const step = (t) => {
      this._raf = 0;
      if (!this._animating()) return;
      const dt = Math.max(0, t - this._last);
      this._last = t;
      if (this.driveReady) this._operatingTime += Math.min(100,dt)/1000*(this.operatingRate ?? 1);
      if (!this._motion.matches && this.progress < 1) {
        this.progress = Math.min(1, this.progress + dt / Math.max(1, this.o.buildMs));
      }
      if (!this._motion.matches && this.inspection.playing) {
        const next = this.inspection.progress + this._inspectRate * dt;
        const arrived = this._inspectRate > 0 ? next >= this._inspectTarget : next <= this._inspectTarget;
        this.inspection.progress = arrived ? this._inspectTarget : next;
        this.inspection.playing = !arrived;
      }
      if (!this._motion.matches && this.spinning && !this._drag) this.yaw += this.o.spinSpeed * DEG * Math.min(64, dt) / 1000;
      if (this._animating()) this._raf = requestAnimationFrame(step);
      this.render();
    };
    this._raf = requestAnimationFrame(step);
  }
  _projector() {
    const m = this.m; const { radius } = m.bounds;
    const center=this.viewTarget || m.bounds.center;
    const lift=this.trackingJoint && this.progress>=1 ? this.jointPosition(this.trackingJoint) : 0;
    let focusX=center[0];
    const span=this.trackSpanX;
    if(span && this.progress>=1 && !this.driveParked) {
      // Hold on each surveyed joint while its wheels cross. Between the
      // two ends the lens moves continuously with the loaded chassis.
      const x=span.origin+this.jointPosition(span.joint);
      const t=unit((x-span.start)/(span.end-span.start));
      focusX+=span.travel*t*t*(3-2*t);
    }
    const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw), cp = Math.cos(this.pitch), sp = Math.sin(this.pitch);
    const f = this.o.fov > 0 ? 1 / Math.tan((this.o.fov * DEG) / 2) : 0;
    const dist = f ? radius * f * 1.05 + radius : 0;
    const scale = (Math.min(this.w, this.h) / 2) * 0.84 * this.zoom;
    const P = (p) => {
      const x = p[0] - focusX, y = p[1] - center[1] - lift, z = p[2] - center[2];
      const x1 = x * cy - z * sy, z1 = x * sy + z * cy;
      const y2 = y * cp - z1 * sp, z2 = y * sp + z1 * cp;
      const k2 = f ? dist / (dist - z2) : 1;
      return [this.w / 2 + (x1 / radius) * scale * k2, this.h / 2 - (y2 / radius) * scale * k2, z2 / radius];
    };
    return P;
  }
  render() {
    if (!this.m) return;
    const ctx = this.ctx, m = this.m;
    const mode = this.inspection.mode, camera = this._projector();
    const n = Math.floor(this.order.length * this.progress);
    const poses = mode === 'deploy' ? deployment(m, this.inspection.progress, this.dir) : null;
    this.inspection.part = poses?.active ?? null;
    this._pose = poses ? poses.transforms.map((joint, k) =>
      joint && this._shifts[k] ? mul(this._shifts[k], joint) : joint || this._shifts[k]) : this._shifts;
    if (this._rotorPart>=0 && this._operatingTime) {
      const k=this._rotorPart, rotor=rotX(this._operatingTime*12*DEG);
      this._pose=this._pose.slice();
      this._pose[k]=this._pose[k] ? mul(this._pose[k],rotor) : rotor;
    }
    if (this._carriage) moveCarriage(this._carriage,this._operatingTime);
    this._mechanism?.update(this._operatingTime,this.driveParked,this.fixture);
    this._pinTravel = mode === 'deploy' && this._pinVertices.size ? 1 - approach(this.inspection.progress,.35,1) : 0;
    const selected = m.parts.findIndex(p => p.id === this.selected);
    const active = m.parts.findIndex(p => p.id === this.inspection.part);
    const depth = [[], [], [], []], highlighted = [], moving = [], front = [], ghost = [], band = [];
    const crossings = new Map(), vertices = new Map(), bandWorld = [];
    const pick = this._pick = [];
    const section = mode === 'scan' ? (this._section ??= sectionGeometry(m, this._shifts)) : null;
    const ax = section?.ax;
    const span = section ? section.max[ax] - section.min[ax] : 0;
    const cut = section ? section.min[ax] + this.inspection.progress * span : 0;
    const epsilon = Math.max(m.bounds.radius * 1e-7, 1e-10);
    const vertex = (i, k) => {
      const key = i * m.parts.length + k;
      let cached = vertices.get(key);
      if (!cached) {
        let source = m.verts[i];
        const mechanismPose=this._mechanism?.bindings[k].get(i)?.pose;
        if (mechanismPose) source=apply(mechanismPose,source);
        if (k===this._tracePart) source=projectLunarTrace(source,m.study.lunarTrace);
        const pin = this._pinTravel && this._pinVertices.get(i);
        if (pin) source = source.map((v,j) => v + pin[j]*this._pinTravel);
        const moving = this._carriage?.membership.get(i);
        if (moving!==undefined) source=apply(this._carriage.poses[moving],source);
        const world = this._pose[k] ? apply(this._pose[k], source) : source;
        cached = { world, screen: camera(world) };
        vertices.set(key, cached);
      }
      return cached;
    };
    if ((m.study || m.name === 'navigatorRing') && m.occluders?.length) {
      renderRing(this,camera,vertex,section,n);
      if (poses && this._guide) {
        const k=this._guide.k;
        drawMotionGuide(ctx,this._guide,this._pose[k],this._shifts[k],this.inspection.progress,camera,this.col);
      }
      this.c.dispatchEvent(new CustomEvent('we2wire:render'));
      return;
    }
    // Adjoining panels can name the same point. Count unique physical contacts.
    function mark(world, screen) {
      const key = world.map(c => Math.round(c / epsilon)).join(',');
      crossings.set(key, {world,screen});
    }
    for (let s = 0; s < n; s++) {
      const [a, b, k] = m.edges[this.order[s]];
      const A = vertex(a,k), B = vertex(b,k);
      let p = A.screen, q = B.screen;
      if (section) {
        let da = A.world[ax] - cut, db = B.world[ax] - cut;
        if (Math.abs(da) <= epsilon) da = 0;
        if (Math.abs(db) <= epsilon) db = 0;
        if (!da) mark(A.world, p);
        if (!db) mark(B.world, q);
        if (da > 0 && db > 0) { ghost.push(p,q); continue; }
        if (da * db < 0) {
          const world = interpolate(A.world, B.world, -da / (db - da));
          const contact = camera(world);
          mark(world, contact);
          if (da > 0) { ghost.push(p, contact); p = contact; }
          else { ghost.push(contact, q); q = contact; }
        } else if (da > 0 || db > 0) {
          ghost.push(p,q);
          continue;
        }
        // Keep a thin bright trace on the scanned side of each physical strut.
        const thickness = span * .021;
        if (Math.max(da, db) >= -thickness) {
          const edgePoint = (x) => interpolate(A.world, B.world, x / (db - da));
          const u = da < -thickness ? edgePoint(-thickness-da) : da > 0 ? edgePoint(-da) : A.world;
          const v = db < -thickness ? edgePoint(-thickness-da) : db > 0 ? edgePoint(-da) : B.world;
          bandWorld.push(u,v);
          band.push(camera(u),camera(v));
        }
      }
      pick.push(p,q,k);
      if (k === selected) highlighted.push(p,q);
      else if (k === active) moving.push(p,q);
      else {
        const z = (p[2] + q[2]) / 2;
        const idx = this.o.depth ? Math.max(0, Math.min(3, Math.floor((z + 1) * 2))) : 3;
        depth[idx].push(p,q);
      }
      if (this.progress < 1 && s >= n - Math.ceil(this.order.length * .02)) front.push(p,q);
    }

    ctx.clearRect(0, 0, Math.ceil(this.w), Math.ceil(this.h));
    ctx.lineCap = 'butt';
    const width = this.o.lineWidth;
    if (section) {
      strokeSegments(ctx, ghost, this.col.section, width, .24);
      sectionPlate(ctx, section, cut, camera, m.bounds.radius, this.col.section);
    }
    const alphas = [.22, .4, .68, 1];
    depth.forEach((B, i) => strokeSegments(ctx, B, section && i < 2 ? this.col.section : this.col.ink, width, alphas[i]));
    strokeSegments(ctx, moving, this.col.section, width + .35);
    strokeSegments(ctx, band, this.col.section, width + .85);
    strokeSegments(ctx, highlighted, this.col.signal, width + .5);
    strokeSegments(ctx, front, this.col.signal, width + .25);
    if (section) {
      ctx.globalAlpha = 1;
      ctx.fillStyle = this.col.crossing;
      const size = crossings.size > 110 ? 2 : 3;
      for (const {screen:[x,y]} of crossings.values()) ctx.fillRect(x - size/2, y - size/2, size, size);
    }
    if (poses && this._guide) {
      const k = this._guide.k;
      drawMotionGuide(ctx,this._guide,this._pose[k],this._shifts[k],this.inspection.progress,camera,this.col);
    }
    this._scope = section ? {section, crossings, bandWorld} : null;
    this.inspection.hits = crossings.size;
    ctx.globalAlpha = 1;
    this.c.dispatchEvent(new CustomEvent('we2wire:render'));
  }
  /** Orthographic view along the section normal. Fixed scale while scrubbing and
   * orbiting so a thin rib cannot fill the monitor when its neighbour disappears. */
  drawSection(canvas) {
    if (!this._scope || !canvas) return;
    const width = canvas.clientWidth, height = canvas.clientHeight;
    if (!width || !height) return;
    const scale = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round(width * scale), h = Math.round(height * scale);
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const {section, crossings, bandWorld} = this._scope;
    const {ax,min,max} = section;
    const u = ax === 0 ? 2 : 0, v = ax === 1 ? 2 : 1;
    const arc = this.m.name==='navigatorRing' && this.m.ring?.arc;
    // Unfold the 60-degree path into the same local (axial, radial) end view.
    // Sections at the ends and midpoint then share the datum of the rail.
    const heightAt = arc ? p=>Math.hypot(p[0]-arc.origin[0],p[1]-arc.origin[1]) : p=>p[v];
    if (arc && !section.radial) {
      let low=Infinity,high=-Infinity;
      for (const [a,b,k] of this.m.edges) for (const i of [a,b]) {
        const p=this._shifts[k] ? apply(this._shifts[k],this.m.verts[i]) : this.m.verts[i];
        const r=heightAt(p); low=Math.min(low,r); high=Math.max(high,r);
      }
      section.radial=[low,high];
    }
    const [bottom,top] = arc ? section.radial : [min[v],max[v]];
    const ratio = .88 * Math.min(width / Math.max(.001,max[u]-min[u]), height / Math.max(.001,top-bottom));
    const x = p => width / 2 + (p[u] - (max[u]+min[u])/2) * ratio;
    const y = p => height / 2 - (heightAt(p) - (top+bottom)/2) * ratio;
    ctx.setTransform(scale,0,0,scale,0,0);
    let backdrop = this._scopeBacking;
    if (!backdrop || backdrop.section !== section || backdrop.w !== w || backdrop.h !== h || backdrop.scale !== scale) {
      const paper = document.createElement('canvas');
      paper.width = w; paper.height = h;
      const base = paper.getContext('2d');
      base.setTransform(scale,0,0,scale,0,0);
      base.strokeStyle = this.col.section; base.globalAlpha = .19; base.lineWidth = .7;
      base.beginPath();
      for (const [a,b,k] of this.m.edges) {
        if (this.ringLayer !== 'all' && this.m.parts[k].id !== this.ringLayer) continue;
        const pose = this._shifts[k];
        const A = pose ? apply(pose,this.m.verts[a]) : this.m.verts[a];
        const B = pose ? apply(pose,this.m.verts[b]) : this.m.verts[b];
        base.moveTo(x(A),y(A)); base.lineTo(x(B),y(B));
      }
      base.stroke();
      backdrop = this._scopeBacking = {section, w, h, scale, paper};
    }
    ctx.clearRect(0,0,width,height);
    ctx.drawImage(backdrop.paper,0,0,width,height);
    ctx.strokeStyle = this.col.section; ctx.lineWidth = 1.1;
    ctx.beginPath();
    for (let i=0; i<bandWorld.length; i+=2) {
      const a = bandWorld[i], b = bandWorld[i+1];
      ctx.moveTo(x(a),y(a)); ctx.lineTo(x(b),y(b));
    }
    ctx.stroke();
    ctx.fillStyle = this.col.crossing;
    for (const {world} of crossings.values()) ctx.fillRect(x(world)-1,y(world)-1,2,2);
  }
  /** Screen position (CSS px within the canvas) of the posed part's centroid. */
  project(id) {
    if (!this.m) return null;
    const k = this.m.parts.findIndex((p) => p.id === id);
    if (k < 0) return null;
    let centroid = this.m.parts[k].centroid;
    if (this._mechanism) for (const [chain,bucket] of this._mechanism.centers[k]) {
      const point=apply(chain.pose,bucket.center);
      const weight=bucket.count/(2*this.m.parts[k].edges);
      centroid=centroid.map((v,j)=>v+(point[j]-bucket.center[j])*weight);
    }
    if (id==='joint' && this._pinTravel && this._pinPartShift)
      centroid = centroid.map((v,j) => v + this._pinPartShift[j]*this._pinTravel);
    if (this._carriage) this._carriage.weights[k].forEach(({sum,count},i)=>{
      if (!count) return;
      const current=apply(this._carriage.poses[i],sum);
      const weight=count/(2*this.m.parts[k].edges);
      centroid=centroid.map((v,j)=>v+(current[j]-sum[j])*weight);
    });
    const p = this._pose[k] ? apply(this._pose[k], centroid) : centroid;
    return this.projectPoint(p);
  }
  /** Screen coordinates of a surveyed point in the assembled model. */
  projectPoint(point, checkDepth=false) {
    const [x, y, z] = this._projector()(point);
    const visible=x>=0 && y>=0 && x<this.w && y<this.h;
    let exposed=visible;
    const buf=this._ringTarget;
    if(checkDepth && visible && buf) {
      const f=this.o.fov>0 ? 1+1.05/Math.tan(this.o.fov*DEG/2) : 0;
      const depth=f ? z*f/(f-z) : z;
      const idx=Math.floor(y*buf.ratio)*buf.w+Math.floor(x*buf.ratio);
      exposed=depth+.006>=buf.z[idx];
    }
    return {x,y,z,visible,exposed};
  }
  _hit(x, y) {
    const edges = this._pick || [];
    let best = null, distance = 36;
    for (let i=0; i<edges.length; i+=3) {
      const p = edges[i], q = edges[i+1];
      const dx = q[0] - p[0], dy = q[1] - p[1];
      const t = unit(((x - p[0]) * dx + (y - p[1]) * dy) / (dx*dx + dy*dy || 1));
      const d = (p[0] + t * dx - x) ** 2 + (p[1] + t * dy - y) ** 2;
      if (d < distance) { distance = d; best = edges[i+2]; }
    }
    return best === null ? null : this.m.parts[best].id;
  }
  _bind() {
    const c = this.c;
    c.style.touchAction = 'none';
    let pointerId = null, sx = 0, sy = 0, startX = 0, startY = 0, moved = false;
    this._down = (e) => {
      if (!this.m || e.button !== 0 || pointerId !== null) return;
      pointerId = e.pointerId;
      this._drag = true;
      moved = false;
      sx = startX = e.clientX;
      sy = startY = e.clientY;
      c.setPointerCapture(pointerId);
      this.skipBuild();
      this._loop();
    };
    this._move = (e) => {
      if (e.pointerId !== pointerId) return;
      const dx = e.clientX - sx, dy = e.clientY - sy;
      if (Math.abs(e.clientX - startX) + Math.abs(e.clientY - startY) > 2) moved = true;
      sx = e.clientX; sy = e.clientY;
      this.yaw += dx * 0.008; this.pitch = Math.max(-1.45, Math.min(1.45, this.pitch + dy * 0.008));
      this.render();
    };
    this._up = (e) => {
      if (e.pointerId !== pointerId) return;
      pointerId = null;
      this._drag = false;
      if (!moved && e.type === 'pointerup' && this.o.onSelect) {
        const r = c.getBoundingClientRect();
        const id = this._hit((e.clientX - r.left) * (this.w / r.width), (e.clientY - r.top) * (this.h / r.height));
        this.o.onSelect(id);
      }
      this._loop();
    };
    this._wheel = (e) => { e.preventDefault(); this.zoom = Math.max(0.4, Math.min(this._zoomLimit || 4, this.zoom * (e.deltaY > 0 ? 0.92 : 1.08))); this.render(); };
    c.addEventListener('pointerdown', this._down);
    c.addEventListener('pointermove', this._move);
    c.addEventListener('pointerup', this._up);
    c.addEventListener('pointercancel', this._up);
    c.addEventListener('lostpointercapture', this._up);
    c.addEventListener('wheel', this._wheel, { passive: false });
  }
  destroy() {
    cancelAnimationFrame(this._raf); this._ro.disconnect();
    this._motion.removeEventListener('change', this._motionChange);
    document.removeEventListener('visibilitychange', this._vis);
    document.documentElement.removeEventListener('we2:freeze', this._fr);
    const c = this.c;
    if (!this._down) return;
    c.removeEventListener('pointerdown', this._down);
    c.removeEventListener('pointermove', this._move);
    c.removeEventListener('pointerup', this._up);
    c.removeEventListener('pointercancel', this._up);
    c.removeEventListener('lostpointercapture', this._up);
    c.removeEventListener('wheel', this._wheel);
  }
}
