// Navigator habitat ring. Both the station and its inspection view use the
// same 60-degree sector, including the spoke shoe at the middle bulkhead.
import { hydrate } from './we2-wire.js';

const RING_RADIUS = 9.4;
const DEGREE = Math.PI / 180;
const section = [
  [10.48, -.65], [10.48, .65], [10.12, 1.05], [8.79, 1.05],
  [8.36, .64], [8.36, -.64], [8.79, -1.05], [10.12, -1.05],
];
const plateBoundaries = [-30, -22, -13, 4, 14, 23, 30];
const parts = [
  {id:'shell', zh:'外壳', en:'Shell plating'},
  {id:'frame', zh:'承力骨架', en:'Load frame'},
  {id:'joint', zh:'轮辐连接件', en:'Spoke coupling'},
];
function ringPoint(angle, r, z) {
  const a = angle * DEGREE;
  return [r * Math.sin(a), r * Math.cos(a) - RING_RADIUS, z];
}
function roundSection(index) {
  const a = (index * 45 - 22.5) * DEGREE;
  return [RING_RADIUS + 1.05 * Math.cos(a), 1.05 * Math.sin(a)];
}
function corner(angle, index) {
  const blend = Math.min(1, Math.max(0, (Math.abs(angle) - 25) / 5));
  const [r, z] = section[index], [rr, zz] = roundSection(index);
  return ringPoint(angle, r + (rr - r) * blend, z + (zz - z) * blend);
}
function key(p) { return p.map(v => Math.round(v * 1e5)).join(','); }
function diff(a, b) { return a.map((v, i) => v - b[i]); }
function cross(a,b) { return [a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]]; }
function normalize(v) { const len = Math.hypot(...v); return v.map(x => x / len); }

// Triangles supply depth only. Only designed creases, plate boundaries and
// fastener outlines enter the edge list, never a mesh tessellation diagonal.
function mesh() {
  const verts = [], edges = [], occluders = [], byPoint = new Map(), drawn = new Set();
  let part = 0, island = '';
  function index(p) {
    const k = island + key(p);
    if (!byPoint.has(k)) { byPoint.set(k, verts.length); verts.push(p); }
    return byPoint.get(k);
  }
  function edge(p, q) {
    const a = index(p), b = index(q);
    if (a === b) return;
    const k = [part, Math.min(a,b), Math.max(a,b)].join('/');
    if (!drawn.has(k)) { drawn.add(k); edges.push([a,b,part]); }
  }
  function loop(points) { points.forEach((p,i) => edge(p, points[(i+1)%points.length])); }
  function tri(a,b,c) { occluders.push([index(a),index(b),index(c),part]); }
  function quad(a,b,c,d) { tri(a,b,c); tri(a,c,d); }
  function cap(points) { for(let i=1;i<points.length-1;i++) tri(points[0],points[i],points[i+1]); }
  function loft(low, high, strides=1) {
    loop(low); loop(high); cap(low); cap(high);
    low.forEach((p,i) => {
      const j = (i+1)%low.length;
      quad(p, low[j], high[j], high[i]);
      if (i%strides === 0) edge(p,high[i]);
    });
  }
  function beam(a,b,width,depth) {
    const d = normalize(diff(b,a));
    const n = normalize(cross(d, Math.abs(d[2])>.90 ? [0,1,0] : [0,0,1]));
    const t = cross(d,n);
    const end = p => [[-1,-1],[1,-1],[1,1],[-1,1]].map(([i,j]) =>
      p.map((v,k) => v + width*n[k]*i/2 + depth*t[k]*j/2));
    loft(end(a), end(b));
  }
  function movingGroup(name, draw) {
    const first=verts.length, previous=island;
    island=name+':'; draw(); island=previous;
    return Array.from({length:verts.length-first},(_,i)=>first+i);
  }
  return {verts, edges, occluders, edge, loop, tri, quad, loft, beam, movingGroup, layer(i) { part=i; }};
}
function angles(first, last, spacing=3) {
  const count = Math.ceil(Math.abs(last-first)/spacing);
  return Array.from({length:count+1}, (_,i) => first+(last-first)*i/count);
}
function skin(m) {
  // Each formed panel is a continuous ruled surface. In the access opening
  // the near cheek AND its bevel are removed, exposing the diagonal web.
  for(let bay=0; bay<plateBoundaries.length-1; bay++) {
    const first=plateBoundaries[bay], last=plateBoundaries[bay+1];
    const access = first>=-13 && last<=14;
    const stations=angles(first,last);
    for(let side=0;side<8;side++) {
      if(access && (side===1 || side===2)) continue;
      const next=(side+1)%8;
      for(let i=1;i<stations.length;i++) {
        const a=stations[i-1], b=stations[i];
        const p=corner(a,side), q=corner(a,next), r=corner(b,next), s=corner(b,side);
        m.quad(p,q,r,s); m.edge(p,s); m.edge(q,r);
      }
      // The top rail and underside remain unbroken through the service bay.
      if (!(first===4 && (side===0 || side===3))) m.edge(corner(first,side),corner(first,next));
      if (!(last===4 && (side===0 || side===3))) m.edge(corner(last,side),corner(last,next));
    }
  }
  // Folded returns add physical thickness around the cut edge. The lower
  // return follows the inner sill; the upper one is part of the roof plate.
  const accessStations=angles(-13,14);
  for(const [idx,dr,dz] of [[1,-.09,-.09],[3,.08,-.13]]) {
    const [r,z]=section[idx];
    for(let i=1;i<accessStations.length;i++) {
      const a=accessStations[i-1], b=accessStations[i];
      const p=ringPoint(a,r+dr,z+dz), q=ringPoint(b,r+dr,z+dz);
      m.quad(corner(a,idx),corner(b,idx),q,p); m.edge(p,q);
    }
  }
  for(const a of [-13,14]) {
    const inward=[1,2,3].map(idx => {
      const [r,z]=section[idx]; return ringPoint(a,r-.03,z-.14);
    });
    for(let i=0;i<2;i++) {
      m.quad(corner(a,1+i),corner(a,2+i),inward[i+1],inward[i]); m.edge(inward[i],inward[i+1]);
    }
  }
  // One flush access cover, with a clipped corner and one inset lift handle.
  {
    const a=-21,b=-14.3;
    const outline=[[a,9.82],[a+.8,9.98],[b-.65,9.98],[b,9.85],
      [b,9.13],[b-.65,9.01],[a+.65,9.01],[a,9.13]];
    m.loop(outline.map(([u,r]) => ringPoint(u,r,1.065)));
    m.edge(ringPoint(a+1.35,9.27,1.075),ringPoint(a+2.65,9.27,1.075));
  }
  // The panel across the opening serves a different role: three shingled
  // blades shade a recessed thermal plate. Their cast edges show in profile.
  for(const a of [16.1,18.4,20.7]) {
    const side=r=>[[a,r,1.052],[a+1.3,r,1.052],[a+1.3,r,1.145],[a+.96,r,1.145]]
      .map(([theta,radius,z])=>ringPoint(theta,radius,z));
    m.loft(side(9.18),side(9.76));
  }
}
function frame(m) {
  const stations=[-29.55,-21,-13,-4.5,4.5,14,22,29.55];
  const outer=10.16, inner=8.73, fz=.72;
  function withinSkin(a,r,z) {
    const t=Math.min(1,Math.max(0,(Math.abs(a)-24)/6));
    const scale=1-.15*t;
    return ringPoint(a,RING_RADIUS+(r-RING_RADIUS)*scale,z*scale);
  }
  // Four circumferential longerons follow the curved plating. Keeping these
  // continuous prevents disconnected triangles in the exploded inspection.
  for(const r of [inner,outer]) for(const z of [-fz,fz]) {
    const poly=(a) => [[-.09,-.08],[.09,-.08],[.09,.08],[-.09,.08]]
      .map(([dr,dz]) => withinSkin(a,r+dr,z+dz));
    const band=angles(stations[0],stations.at(-1),4);
    for(let i=1;i<band.length;i++) {
      const a=poly(band[i-1]), b=poly(band[i]);
      a.forEach((p,j)=>{ const k=(j+1)%4; m.edge(p,b[j]); m.quad(p,a[k],b[k],b[j]); });
    }
    m.loop(poly(band[0])); m.loop(poly(band.at(-1)));
  }
  const rim = [[10.16,-.60],[10.16,.60],[10.0,.78],[8.91,.78],[8.73,.60],[8.73,-.60],[8.91,-.78],[10,-.78]];
  for(const a of stations) {
    // Punched transverse bulkheads: a wall between two contours leaves an
    // actual clear central passage on end view, visible from either side.
    const make=(angle,inset) => rim.map(([r,z]) => withinSkin(angle,
      r+(RING_RADIUS-r)*inset,z*(1-inset)));
    const a0=make(a-.32,0), a1=make(a+.32,0), b0=make(a-.32,.24), b1=make(a+.32,.24);
    for(const loop of [a0,a1,b0,b1]) m.loop(loop);
    for(let i=0;i<rim.length;i++) {
      const j=(i+1)%rim.length;
      m.quad(a0[i],a0[j],b0[j],b0[i]); m.quad(a1[i],a1[j],b1[j],b1[i]);
      m.quad(a0[i],a0[j],a1[j],a1[i]); m.quad(b0[i],b0[j],b1[j],b1[i]);
    }
  }
  for(let i=0;i<stations.length-1;i++) {
    const a=stations[i], b=stations[i+1];
    for(const z of [-.65,.65]) {
      const up=(i%2===0)===(z>0);
      m.beam(withinSkin(a,up?inner+.06:outer-.06,z),withinSkin(b,up?outer-.06:inner+.06,z),.17,.13);
    }
  }
}
function coupling(m) {
  const pinY=-1.83, bore=.20;
  function boredPlate(outline,z0,z1) {
    // Use a concentric inner contour so the hole remains open after removing
    // the pin. Extra rail rays land on the original polygon's straight edges.
    const polar=([x,y])=>(Math.atan2(y-pinY,x)+2*Math.PI)%(2*Math.PI);
    const rays=[...outline.map(polar),...Array.from({length:12},(_,i)=>i*Math.PI/6)]
      .sort((a,b)=>a-b).filter((v,i,all)=>i===0 || v-all[i-1]>1e-6);
    const det=(ax,ay,bx,by)=>ax*by-ay*bx;
    function hit(angle) {
      const dx=Math.cos(angle), dy=Math.sin(angle);
      for(let i=0;i<outline.length;i++) {
        const [x,y]=outline[i], [nx,ny]=outline[(i+1)%outline.length], ex=nx-x, ey=ny-y;
        const d=det(dx,dy,ex,ey);
        if(Math.abs(d)<1e-8) continue;
        const t=det(x,y-pinY,ex,ey)/d, u=det(x,y-pinY,dx,dy)/d;
        if(t>0 && u>=-1e-7 && u<=1.0000001) return [t*dx,pinY+t*dy];
      }
      throw new Error('Pin bore outside lug');
    }
    const outer=rays.map(hit), inner=rays.map(a=>[bore*Math.cos(a),pinY+bore*Math.sin(a)]);
    const z=(p,h)=>[p[0],p[1],h];
    for(const h of [z0,z1]) { m.loop(outline.map(p=>z(p,h))); m.loop(inner.map(p=>z(p,h))); }
    for(let i=0;i<rays.length;i++) {
      const j=(i+1)%rays.length, a=outer[i], b=outer[j], c=inner[j], d=inner[i];
      for(const h of [z0,z1]) m.quad(z(a,h),z(b,h),z(c,h),z(d,h));
      m.quad(z(a,z0),z(b,z0),z(b,z1),z(a,z1)); m.quad(z(d,z0),z(c,z0),z(c,z1),z(d,z1));
    }
    for(const p of outline) m.edge(z(p,z0),z(p,z1));
  }
  function flange(y0,y1,w,d,cut) {
    const points=[[-w+cut,-d],[w-cut,-d],[w,-d+cut],[w,d-cut],[w-cut,d],[-w+cut,d],[-w,d-cut],[-w,-d+cut]];
    m.loft(points.map(([x,z])=>[x,y0,z]),points.map(([x,z])=>[x,y1,z]));
  }
  function disk(axis, center, from, to, rad, sides, stride) {
    const loop=(offset)=>Array.from({length:sides},(_,i)=>{
      const a=i*2*Math.PI/sides+Math.PI/sides, u=rad*Math.cos(a), v=rad*Math.sin(a);
      return axis==='z'?[center[0]+u,center[1]+v,offset]:[center[0]+u,offset,center[1]+v];
    });
    m.loft(loop(from),loop(to),stride);
  }
  flange(-1.24,-.98,.88,.67,.17);
  for(const [a,b] of [[-.56,-.34],[.34,.56]]) {
    boredPlate([[-.67,-1.24],[.67,-1.24],[.48,-1.67],[.35,-2.01],
      [.17,-2.17],[-.17,-2.17],[-.35,-2.01],[-.48,-1.67]],a,b);
  }
  boredPlate([[-.39,-2.65],[.39,-2.65],[.38,-1.82],[.29,-1.62],
    [.15,-1.52],[-.15,-1.52],[-.29,-1.62],[-.38,-1.82]],-.27,.27);
  flange(-2.9,-2.65,.54,.52,.12);
  for(const sign of [-1,1]) {
    const washer=Array.from({length:12},(_,i)=>[.31*Math.cos(i*Math.PI/6),pinY+.31*Math.sin(i*Math.PI/6)]);
    boredPlate(washer,.56*sign,.65*sign);
  }
  for(const x of [-.68,.68]) for(const z of [-.42,.42]) {
    disk('y',[x,z],-1.24,-1.335,.105,6,2);
  }
  const pin=m.movingGroup('pin',()=>{
    disk('z',[0,pinY],-.70,.65,.178,12,3);
    disk('z',[0,pinY],.65,.80,.25,6,1);
  });
  return [{vertices:pin,delta:[0,0,1.48]}];
}

// Exterior inspection trolley along the open service sill. Its four axle
// centers follow one radius; each wheel touches a swept rail crown.
function inspectionTrolley(m) {
  const trackRadius=8.88, wheelRadius=.205, park=-10, wheelAngles=[park-3.35,park+3.35];
  const run=[-15,15], gauges=[1.24,1.68], wheels=[];
  m.layer(1);
  for(const z of gauges) {
    const profile=[[-.045,0],[.045,0],[.045,-.10],[-.045,-.10]];
    const track=a=>profile.map(([dz,dr])=>ringPoint(a,trackRadius+dr,z+dz));
    const sample=angles(...run,2);
    for(let i=1;i<sample.length;i++) {
      const a=track(sample[i-1]), b=track(sample[i]);
      a.forEach((p,j)=>{const k=(j+1)%4; m.edge(p,b[j]); m.quad(p,a[k],b[k],b[j]);});
    }
    m.loop(track(run[0])); m.loop(track(run[1]));
  }
  for(const a of [-15,-8,0,8,15]) {
    m.beam(ringPoint(a,8.75,.93),ringPoint(a,8.75,1.78),.12,.085);
    m.beam(ringPoint(a,8.55,.86),ringPoint(a,8.73,1.64),.07,.07);
  }
  m.layer(2);
  const rigid=m.movingGroup('trolley',()=>{
    const tangent=[Math.cos(park*DEGREE),-Math.sin(park*DEGREE),0];
    const place=([x,r,z])=>ringPoint(park,r,z).map((v,i)=>v+x*tangent[i]);
    function sidePlate(shape,z0,z1) {
      const side=z=>shape.map(([x,r])=>place([x,r,z]));
      m.loft(side(z0),side(z1));
    }
    // Flat rack with a low, finned drive at the trailing end. A cantilever
    // carries the two inspection optics clear of the deck and the rails.
    sidePlate([[-.75,9.30],[.73,9.30],[.76,9.34],[.76,9.43],[-.75,9.43]],1.12,1.80);
    sidePlate([[-.66,9.43],[-.12,9.43],[-.12,9.59],[-.19,9.65],[-.66,9.65]],1.20,1.75);
    for(const x of [-.60,-.43,-.26]) {
      sidePlate([[x,9.65],[x+.06,9.65],[x+.06,9.72],[x,9.72]],1.24,1.71);
    }
    sidePlate([[.10,9.43],[.28,9.43],[.28,9.57],[.10,9.57]],1.33,1.55);
    m.beam(place([.18,9.54,1.44]),place([.29,9.87,1.44]),.11,.12);
    m.beam(place([.27,9.86,1.44]),place([.69,9.87,1.44]),.10,.13);
    m.beam(place([.65,9.87,1.29]),place([.65,9.87,1.62]),.10,.10);
    for(const [axisZ,radius] of [[1.32,.12],[1.59,.095]]) {
      const rim=x=>Array.from({length:8},(_,i)=>{
        const t=i*Math.PI/4;
        return place([x+.35*radius*Math.sin(t),9.87+radius*Math.cos(t),axisZ+radius*Math.sin(t)]);
      });
      m.loft(rim(.56),rim(.82),2);
    }
    for(const a of wheelAngles) {
      const axle = z=>ringPoint(a,trackRadius+wheelRadius,z);
      m.beam(axle(1.16),axle(1.76),.09,.09);
      for(const z of [1.34,1.58]) m.beam(axle(z),ringPoint(a,9.36,z),.12,.07);
      for(const z of gauges) {
        const center=axle(z);
        const vertices=m.movingGroup('wheel'+wheels.length,()=>{
          const circle=(radius,h,n)=>Array.from({length:n},(_,i)=>{
            const theta=(i*360/n-90-a)*DEGREE;
            return [center[0]+radius*Math.cos(theta),center[1]+radius*Math.sin(theta),z+h];
          });
          const tread0=circle(wheelRadius,-.061,16), tread1=circle(wheelRadius,.061,16);
          m.loft(tread0,tread1,4);
          const rim=circle(wheelRadius*.82,.067,16), hub=circle(.054,.069,8);
          m.loop(rim); m.loop(hub);
          // Asymmetric wheel-face marks make the direction of rolling legible.
          for(const i of [0,2,4,6]) m.edge(hub[i],rim[2*i]);
          m.edge(hub[0],rim[1]);
        });
        wheels.push({vertices,center,axis:[0,0,1],radius:wheelRadius});
      }
    }
  });
  return {vertices:rigid,wheels,origin:[0,-RING_RADIUS,0],travelRad:20*DEGREE,trackRadius};
}

export function navigatorRingSegment() {
  const m=mesh();
  m.layer(0); skin(m); m.layer(1); frame(m); m.layer(2);
  const pinMotion=coupling(m), carriage=inspectionTrolley(m);
  const model=hydrate({name:'navigatorRing',label:{zh:'主居住环 · 轮辐环段',en:'Habitat ring · spoke sector'},
    verts:m.verts,edges:m.edges,parts});
  model.occluders=m.occluders;
  model.ring={arc:{origin:[0,-RING_RADIUS,0],axes:[1,0],startRad:-Math.PI/6,endRad:Math.PI/6},pinMotion,carriage};
  return model;
}

// Original station axes: the spine is +X and its main ring is in YZ.
// End cross-sections share the station's adjacent vertices. The shortened
// +Y spoke seats against the flat underside of the coupling flange at R6.5.
export function addNavigatorHabitat(b) {
  const stationPoint=([x,y,z])=>[2.5+z,RING_RADIUS+y,-x];
  const segment=navigatorRingSegment();
  const world=segment.verts.map(stationPoint);
  for(const [a,c] of segment.edges) b.line(world[a],world[c]);
  for(const [a,c,d] of segment.occluders) b.face([world[a],world[c],world[d]]);
  const theta=angles(30,330,7.5);
  for(let side=0;side<8;side++) {
    const [r,z]=roundSection(side), [nr,nz]=roundSection((side+1)%8);
    theta.forEach((a,i)=>{
      const p=stationPoint(ringPoint(a,r,z));
      if(i>0) {
        const prev=theta[i-1];
        b.line(stationPoint(ringPoint(prev,r,z)),p);
        b.face([stationPoint(ringPoint(prev,r,z)),p,stationPoint(ringPoint(a,nr,nz)),stationPoint(ringPoint(prev,nr,nz))]);
      }
      if(i%2===0 && i>0 && i<theta.length-1) b.line(p,stationPoint(ringPoint(a,nr,nz)));
    });
  }
  for(const sign of [-1,1]) {
    const rail=theta.map(a=>{
      const blend=Math.min(1,Math.min(a-30,330-a)/7.5);
      const r=RING_RADIUS+sign*(1.05*Math.cos(Math.PI/8)*(1-blend)+1.25*blend);
      return stationPoint(ringPoint(a,r,0));
    });
    for(let i=1;i<rail.length;i++) b.line(rail[i-1],rail[i]);
  }
}
