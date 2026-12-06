import {nozzleState, nozzleIrradiance, drawNozzleVolume} from './we2-study-nozzle-light.js';
import {bayExposure} from './we2-study-bay-light.js';

// A small software depth buffer keeps the offline Canvas instrument self-contained.
// Faces are depth-only geometry as well as the dark metal underneath the engraved lines.
const MATERIALS = {
  shell: {base:[21,32,42], light:[32,43,49], ink:'#c7dce5', width:1.08},
  frame: {base:[13,28,34], light:[22,35,39], ink:'#78abb5', width:.92},
  joint: {base:[34,32,28], light:[45,38,28], ink:'#d0b596', width:1.22},
  optic: {base:[12,49,53], light:[26,69,64], ink:'#88e5da', width:1.12},
  ceramic: {base:[104,111,111], light:[57,57,54], ink:'#d7dedb', width:.96},
  graphite: {base:[20,23,26], light:[23,25,27], ink:'#829092', width:.88},
  steel: {base:[50,56,58], light:[45,48,48], ink:'#adb7b7', width:.90},
  glass: {base:[10,12,17], light:[12,13,19], ink:'#686c77', width:.84},
  ruby: {base:[55,9,17], light:[85,10,22], ink:'#8f3e48', width:.78},
  redLens: {base:[197,19,20], light:[52,27,21], ink:'#ff6c57', width:1.1},
  sensor: {base:[68,26,21], light:[81,34,23], ink:'#ff9a73', width:1.16},
  fleetShell: {base:[90,98,101], light:[94,93,85], ink:'#d3d6c9', surfaceInk:'#555f63', width:.91},
  liftHull: {base:[63,76,83], light:[69,77,78], ink:'#a9bec1', surfaceInk:'#5b6c70', width:.91},
  liftMachine: {base:[34,47,50], light:[47,56,56], ink:'#8da8ae', surfaceInk:'#627875', width:.84},
  liftBridge: {base:[104,78,43], light:[67,60,37], ink:'#ddc18e', surfaceInk:'#ac966d', width:.93},
  dockSurround: {base:[21,33,38], light:[23,32,33], ink:'#465b62', surfaceInk:'#34494e', width:.72},
  tetherAlloy: {base:[34,50,55], light:[43,56,60], ink:'#7f999f', surfaceInk:'#6f8589', width:.74},
  tetherFibre: {base:[28,36,40], light:[37,45,47], ink:'#65777b', width:.61},
  liftAmber: {base:[126,68,35], light:[85,63,35], ink:'#e6a76f', surfaceInk:'#967755', width:1.04},
  liftJade: {base:[28,72,68], light:[52,85,71], ink:'#8bcead', surfaceInk:'#57897c', width:1.04},
  liftIce: {base:[40,65,85], light:[68,86,103], ink:'#a4c4e2', surfaceInk:'#728d9f', width:1.04},
  fleetIron: {base:[31,35,37], light:[32,34,32], ink:'#858e8c', surfaceInk:'#707979', width:.83},
  bolsterSteel: {base:[63,67,66], light:[48,51,48], ink:'#a8afa9', surfaceInk:'#535c59', width:.92},
  serviceHousing: {base:[43,51,53], light:[43,51,49], ink:'#97a6a5', surfaceInk:'#637473', width:.85},
  serviceTube: {base:[59,78,76], light:[68,81,74], ink:'#b7c9bd', surfaceInk:'#92a79c', width:.82},
  serviceUnion: {base:[64,59,49], light:[57,52,42], ink:'#b9ae97', surfaceInk:'#847a66', width:.80},
  wheelRubber: {base:[30,27,25], light:[33,31,26], ink:'#8c867a', surfaceInk:'#5f5a50', width:.80},
  wheelHub: {base:[46,43,37], light:[44,42,36], ink:'#b5ac97', surfaceInk:'#97917e', width:.85},
  safetyOrange: {base:[140,56,28], light:[73,55,30], ink:'#f9a36f', width:1.02},
  cabGlass: {base:[11,22,29], light:[17,32,40], ink:'#709096', width:.91},
  surface: {base:[18,33,43], light:[30,54,64], ink:'#76a6b8', width:.84},
};
const WIDTHS = [0.78, 0.92, 1.02, 1.14];
const OPACITIES = [.49, .66, .82, .95];
const uncut=[0,0,0];
const projectionSlots=new WeakMap();

// Most vertices belong to exactly one moving part. Reserve extra slots only
// for shared coordinates whose parts may move apart during assembly.
function fleetSlots(model) {
  if(projectionSlots.has(model)) return projectionSlots.get(model);
  const owners=new Int32Array(model.verts.length).fill(-1),shared=new Map();
  const reserve=(i,k)=>{
    if(owners[i]===-1) owners[i]=k;
    else if(owners[i]!==k){
      const key=i*model.parts.length+k;
      if(!shared.has(key)) shared.set(key,owners.length+shared.size);
    }
  };
  for(const [a,b,k] of model.edges){reserve(a,k);reserve(b,k);}
  for(const [a,b,c,k] of model.occluders){reserve(a,k);reserve(b,k);reserve(c,k);}
  const slots={owners,shared,count:owners.length+shared.size};
  projectionSlots.set(model,slots);
  return slots;
}
const lerp = (a,b,t) => a.map((v,k) => v + (b[k]-v)*t);

function target(view) {
  const ratio = Math.min(1.35, 1280 / Math.max(view.w,view.h), window.devicePixelRatio || 1);
  const w = Math.max(1,Math.ceil(view.w*ratio)), h = Math.max(1,Math.ceil(view.h*ratio));
  let buf = view._ringTarget;
  if (!buf || w !== buf.w || h !== buf.h) {
    const surface = document.createElement('canvas');
    surface.width = w; surface.height = h;
    const ctx = surface.getContext('2d');
    const img = ctx.createImageData(w,h);
    buf = view._ringTarget = {surface,ctx,img,rgba:img.data,z:new Float32Array(w*h),w,h,ratio};
  }
  buf.ratio = ratio;
  buf.z.fill(-Infinity);
  buf.rgba.fill(0);
  return buf;
}

function scanner(model, t, section) {
  const arc = model.ring?.arc;
  if (!arc) {
    const axis=section.ax, lo=section.min[axis], span=section.max[axis]-lo, cut=lo+span*t;
    return point => {
      const distance=point[axis]-cut;
      return [distance,distance+.0175*span,distance-.0175*span];
    };
  }
  const span = arc.endRad-arc.startRad, theta = arc.startRad+t*span;
  const [up,side] = arc.axes;
  const planes = [theta,theta-.0175*span,theta+.0175*span].map(a => [Math.cos(a),-Math.sin(a)]);
  return point => {
    const x = point[side]-arc.origin[side], y = point[up]-arc.origin[up];
    return planes.map(([c,s]) => c*x+s*y);
  };
}

function metal(a,b,c,material) {
  const ux=b[0]-a[0], uy=b[1]-a[1], uz=b[2]-a[2];
  const vx=c[0]-a[0], vy=c[1]-a[1], vz=c[2]-a[2];
  const nx=uy*vz-uz*vy, ny=uz*vx-ux*vz, nz=ux*vy-uy*vx;
  const light=Math.abs((-.32*nx+.88*ny+.34*nz)/(Math.hypot(nx,ny,nz)||1));
  return material.base.map((v,k) => Math.round(v + material.light[k]*light));
}

// z*w, the two radial-plane distances*w and the screen position are linear in
// projected barycentric coordinates. Testing the signs needs no inverse divide.
function face(buf,A,B,C,color,openShell) {
  const ax=A.x, ay=A.y, bx=B.x, by=B.y, cx=C.x, cy=C.y;
  const area=(bx-ax)*(cy-ay)-(cx-ax)*(by-ay);
  if (Math.abs(area)<.04) return;
  const left=Math.max(0,Math.ceil(Math.min(ax,bx,cx)-.5));
  const right=Math.min(buf.w-1,Math.floor(Math.max(ax,bx,cx)-.5));
  const top=Math.max(0,Math.ceil(Math.min(ay,by,cy)-.5));
  const bottom=Math.min(buf.h-1,Math.floor(Math.max(ay,by,cy)-.5));
  if(left>right || top>bottom) return;
  const uDx=(cy-ay)/area, uDy=(ax-cx)/area;
  const vDx=(ay-by)/area, vDy=(bx-ax)/area;
  const dzB=B.depth-A.depth, dzC=C.depth-A.depth;
  const solar=A.sun!==undefined, sunB=B.sun-A.sun, sunC=C.sun-A.sun;
  const lit=A.irradiance!==undefined;
  const inBay=A.sky!==undefined, skyB=B.sky-A.sky,skyC=C.sky-A.sky;
  const glowB=B.irradiance-A.irradiance,glowC=C.irradiance-A.irradiance;
  const dlB=B.lo-A.lo, dlC=C.lo-A.lo, drB=B.hi-A.hi, drC=C.hi-A.hi;
  for (let y=top;y<=bottom;y++) {
    let u=(left+.5-ax)*uDx+(y+.5-ay)*uDy;
    let v=(left+.5-ax)*vDx+(y+.5-ay)*vDy;
    let idx=y*buf.w+left;
    for (let x=left;x<=right;x++,idx++,u+=uDx,v+=vDx) {
      if (u<-.00001 || v<-.00001 || u+v>1.00001) continue;
      const depth=A.depth+u*dzB+v*dzC;
      if (depth < buf.z[idx]) continue;
      if (openShell && A.lo+u*dlB+v*dlC>=0 && A.hi+u*drB+v*drC<=0) continue;
      buf.z[idx]=depth;
      const i=idx*4;
      // An unpainted nearer face still masks lines and lights behind it.
      if(color) {
        let exposure=inBay ? A.sky+u*skyB+v*skyC : 1;
        if(solar) {
          const altitude=A.sun+u*sunB+v*sunC;
          const dusk=Math.min(1,Math.max(0,(altitude+.065)/.13));
          exposure=.34+.56*dusk+.20*Math.max(0,altitude);
        }
        const glow=lit ? A.irradiance+u*glowB+v*glowC : 0;
        buf.rgba[i]=color[0]*exposure+glow*78; buf.rgba[i+1]=color[1]*exposure+glow*126; buf.rgba[i+2]=color[2]*exposure+glow*185; buf.rgba[i+3]=255;
      } else buf.rgba[i+3]=0;
    }
  }
}

// Clip a geometric edge against both boundaries of the wedge. Intersect in
// model space so perspective, orbit and explode move the trace with the part.
function clipped(A,B) {
  let lo=0, hi=1;
  for (const [index,sign] of [[1,1],[2,-1]]) {
    const a=A.dist[index]*sign, b=B.dist[index]*sign;
    if (a<0 && b<0) return null;
    if ((a<0)!==(b<0)) {
      const t=a/(a-b);
      if (a<0) lo=Math.max(lo,t); else hi=Math.min(hi,t);
    }
  }
  return lo<=hi ? [lo,hi] : null;
}

function strokes(ctx,segments,color,width,alpha=1,batch=false) {
  if (!segments.length) return;
  ctx.globalAlpha=alpha; ctx.strokeStyle=color; ctx.lineWidth=width;
  if(batch){
    ctx.beginPath();
    for(let i=0;i<segments.length;i+=4){
      ctx.moveTo(segments[i],segments[i+1]); ctx.lineTo(segments[i+2],segments[i+3]);
    }
    ctx.stroke();
    return;
  }
  for (let i=0;i<segments.length;i+=4) {
    ctx.beginPath();
    ctx.moveTo(segments[i],segments[i+1]); ctx.lineTo(segments[i+2],segments[i+3]);
    ctx.stroke();
  }
}

// Follow the actual depth field along each displayed edge; save only visible
// portions for picking. Four neighbouring samples retain subpixel silhouettes.
function trace(buf,A,B,out,pick,k,outline) {
  if((A.x<0 && B.x<0) || (A.x>=buf.w && B.x>=buf.w) ||
     (A.y<0 && B.y<0) || (A.y>=buf.h && B.y>=buf.h)) return;
  const dx=B.x-A.x, dy=B.y-A.y, dz=B.depth-A.depth;
  const n=Math.max(1,Math.ceil(Math.max(Math.abs(dx),Math.abs(dy))/1.6));
  const bias=Math.min(.019,.0038+1.3*Math.abs(dz)/n);
  const ratio=buf.ratio;
  let start=-1, rimStart=-1;
  const length=Math.hypot(dx,dy)||1, xAcross=Math.round(-2.2*dy/length), yAcross=Math.round(2.2*dx/length);
  function run(from,end,target,pickable) {
    const u=from/n, v=end/n;
    const x=(A.x+u*dx)/ratio, y=(A.y+u*dy)/ratio;
    const x2=(A.x+v*dx)/ratio, y2=(A.y+v*dy)/ratio;
    target.push(x,y,x2,y2);
    if (pickable) pickable.push([x,y],[x2,y2],k);
  }
  for (let s=0;s<n;s++) {
    const t=(s+.5)/n, x=Math.floor(A.x+dx*t), y=Math.floor(A.y+dy*t);
    let visible=false, rim=false;
    if (x>=0 && x<buf.w && y>=0 && y<buf.h) {
      const i=y*buf.w+x, ix=x+1<buf.w ? i+1:i, iy=y+1<buf.h ? buf.w:0;
      visible=A.depth+t*dz+bias>=Math.min(buf.z[i],buf.z[ix],buf.z[i+iy],buf.z[ix+iy]);
      if (outline && visible && x>2 && y>2 && x<buf.w-3 && y<buf.h-3) {
        const step=xAcross+yAcross*buf.w, shallow=Math.min(buf.z[i-step],buf.z[i+step]);
        rim=A.depth+t*dz-shallow>.075;
      }
    }
    if (visible && start<0) start=s;
    if (!visible && start>=0) { run(start,s,out,pick); start=-1; }
    if (rim && rimStart<0) rimStart=s;
    if (!rim && rimStart>=0) { run(rimStart,s,outline); rimStart=-1; }
  }
  if (start>=0) run(start,n,out,pick);
  if (rimStart>=0) run(rimStart,n,outline);
}

/** Render one sector inspection in the same camera/pose as Wire.project(). */
// Project the ground plane through the same camera as the axles. Each broad
// pool of light has a tighter occlusion patch where the rubber meets it.
function wheelShadows(ctx,camera,axles) {
  function pool(x,z,rx,rz,tint,opacity) {
    const p=camera([x,0,z]), a=camera([x+rx,0,z]), b=camera([x,0,z+rz]);
    ctx.save();
    ctx.transform(a[0]-p[0],a[1]-p[1],b[0]-p[0],b[1]-p[1],p[0],p[1]);
    const fade=ctx.createRadialGradient(0,0,0,0,0,1);
    fade.addColorStop(0,'rgba('+tint+','+opacity+')');
    fade.addColorStop(.48,'rgba('+tint+','+opacity*.76+')');
    fade.addColorStop(1,'rgba('+tint+',0)');
    ctx.fillStyle=fade;
    ctx.fillRect(-1,-1,2,2);
    ctx.restore();
  }
  for(const x of [-7.3,5.5]) pool(x,0,11,6.2,'105,132,133',.30);
  for(const x of axles) for(const z of [-2.67,2.67]) pool(x,z,2.0,1.05,'3,10,12',.88);
}

export function renderRing(view,camera,vertex,section,n) {
  const m=view.m, ctx=view.ctx, buf=target(view);
  const scan=section ? scanner(m,view.inspection.progress,section) : null;
  const layer=view.ringLayer, selected=view.selected;
  const f=view.o.fov>0 ? 1+1.05/Math.tan(view.o.fov*Math.PI/360) : 0;
  const id=k => m.parts[k].id;
  const role=k => m.study?.materials?.[id(k)] || (m.study ? 'shell' : id(k));
  // Keep the neighbouring cars and cables as solid occluders in the berth
  // lens, but give the moving interface at 04 the clearest line weight.
  const atUpper=view.upperInspection && m.study?.upperDock && layer==='all';
  const materials=m.parts.map((p,k)=>atUpper && !/^(upper4|cabin4)/.test(p.id)
    ? MATERIALS.dockSurround : MATERIALS[role(k)] || MATERIALS.shell);
  const material=k => materials[k];
  const hiddenLine=(view.o.drawing || m.study?.drawing)==='hidden-line';
  const bay=m.study?.bayLight && !hiddenLine && !view.cutaway && !view.driveParked &&
    layer==='all' && n===m.edges.length ? bayExposure(m) : null;
  const light=nozzleState(view,n===m.edges.length);
  const receivers=light ? m.parts.map(p=>[light.config.wall,light.config.vanes,light.config.part].includes(p.id)) : null;
  const fixture=m.study?.fixture;
  // Individual load strands sit 0.055 units apart. Resolve them only when
  // their projected separation is large enough to avoid subpixel striping.
  // Each bank retains its centre strand and its two working guides at range.
  const wires=m.study?.cableFilaments;
  let bundled=null,panoramic=false;
  if(wires && layer==='all'){
    const p=camera([0,23.5,0]),q=camera([.055,23.5,0]),up=camera([0,24.5,0]);
    panoramic=Math.hypot(up[0]-p[0],up[1]-p[1])<12;
    if(Math.hypot(p[0]-q[0],p[1]-q[1])<.75)
      bundled=new Set(wires.groups.map(g=>g.finePart));
  }
  const cableInk=panoramic ? new Set(['towerCables','tether',...wires.groups.map(g=>g.part)]) : null;
  const cables=m.parts.map(part=>cableInk?.has(part.id));
  const cutaway=view.cutaway;
  const context=cutaway?.context ? new Set(cutaway.context) : null;
  const show=k => (!context || context.has(id(k))) && !bundled?.has(id(k)) && (layer==='all' || layer===id(k)) &&
    (!fixture || id(k)!==fixture || view.fixture===fixture || layer===fixture);
  const screen=p => {
    const w=f ? f/(f-p[2]):1;
    return {x:p[0]*buf.ratio,y:p[1]*buf.ratio,depth:p[2]*w,w};
  };
  const numParts=m.parts.length,slots=wires ? fleetSlots(m) : null;
  const projected=slots ? new Array(slots.count) : [];
  const daylight=m.study?.daylight;
  const sunlit=daylight ? m.parts.map(part=>daylight.parts.includes(part.id)) : null;
  const albedo=daylight ? m.parts.map((_,k)=>{
    const mat=material(k);
    return mat.base.map((v,i)=>v+.78*mat.light[i]);
  }) : null;
  const openedParts=cutaway ? m.parts.map(part=>cutaway.parts ? cutaway.parts.includes(part.id) : part.id===cutaway.part) : null;
  const exposedEdges=[];
  // The engine pier and elevator base precede the moving machinery. At a
  // stationary camera their depths and colours are identical each frame.
  // Cache that prefix only, preserving the tie order for coplanar polygons.
  let backdrop=null;
  const fixedStation=m.name==='elevator' && n===m.edges.length && !view.driveParked && !view.trackingJoint;
  if((light || fixedStation) && !section && !cutaway && layer==='all' && buf.w*buf.h>45000) {
    const key=[view.w,view.h,buf.ratio,view.yaw,view.pitch,view.zoom,f,hiddenLine,Boolean(atUpper),...(view.viewTarget||m.bounds.center)].join('/');
    if(view._nozzleBase?.key!==key || view._nozzleBase.model!==m) {
      // A moving camera usually changes again on the next frame.
      view._nozzleBase={key,model:m};
    } else {
      backdrop=view._nozzleBase;
      if(!backdrop.staticParts) {
        backdrop.staticParts=m.parts.map((_,k)=>!receivers?.[k] && !view._mechanism?.centers[k]?.size);
        backdrop.points=[];
        const firstDynamic=m.occluders.findIndex(face=>!backdrop.staticParts[face[3]]);
        backdrop.count=firstDynamic<0 ? m.occluders.length : firstDynamic;
      }
    }
  } else view._nozzleBase=null;
  function point(i,k) {
    const key=slots ? (slots.owners[i]===k ? i : slots.shared.get(i*numParts+k)) : i*numParts+k;
    if (projected[key]) return projected[key];
    if(backdrop?.points[key]) return backdrop.points[key];
    const v=vertex(i,k), p=screen(v.screen);
    const dist=scan ? scan(v.world) : uncut;
    const result=p;
    result.world=v.world; result.dist=dist; result.lo=dist[1]*p.w; result.hi=dist[2]*p.w;
    if(bay?.receive[k]) result.sky=bay.exposure[i];
    if(openedParts?.[k]) {
      const [x,y,z]=cutaway.worldSpace ? v.world : m.verts[i], normal=cutaway.normal;
      result.side=x*normal[0]+y*normal[1]+z*normal[2]-cutaway.offset;
    }
    if(sunlit?.[k]) {
      const [x,y,z]=v.world, sun=daylight.direction;
      result.sun=(x*sun[0]+y*sun[1]+z*sun[2])/(Math.hypot(x,y,z)||1);
    }
    if(receivers?.[k]) result.irradiance=nozzleIrradiance(light,id(k),m.verts[i],v.world);
    if(backdrop?.staticParts[k]) backdrop.points[key]=result;
    return projected[key]=result;
  }
  const crossed=new Map(), bandWorld=[], contours=[], band=[], pins=[];
  const eps=m.bounds.radius*1e-7;
  const cutParts=new Set();
  function seamPoint(a,b) {
    const world=lerp(a.world,b.world,a.side/(a.side-b.side));
    const p=screen(camera(world)),dist=scan ? scan(world) : [0,0,0];
    return {...p,world,dist,lo:dist[1]*p.w,hi:dist[2]*p.w,side:0};
  }
  function sectionLine(A,B,C,k) {
    const cuts=[];
    for (const [a,b] of [[A,B],[B,C],[C,A]]) {
      const da=a.dist[0], db=b.dist[0];
      if (Math.abs(da)<eps) cuts.push(a.world);
      if (da*db < -eps*eps) cuts.push(lerp(a.world,b.world,da/(da-db)));
    }
    if (cuts.length===2) {
      contours.push(cuts);
      cutParts.add(id(k));
    }
  }
  function paintFace(A,B,C,k) {
      const mayOpen=scan && ['shell','surface','ceramic','fleetShell','liftHull'].includes(role(k)) && Math.max(A.lo,B.lo,C.lo)>=0 && Math.min(A.hi,B.hi,C.hi)<=0;
      const fullyOpen=mayOpen && Math.min(A.lo,B.lo,C.lo)>=0 && Math.max(A.hi,B.hi,C.hi)<=0;
      if (!fullyOpen) {
        const color=!hiddenLine || role(k)==='redLens' || (light && id(k)===light.config.part) ?
          (sunlit?.[k] ? albedo[k] : metal(A.world,B.world,C.world,material(k))) : null;
        face(buf,A,B,C,color,mayOpen);
      }
      if (scan && Math.min(A.dist[0],B.dist[0],C.dist[0])<=eps && Math.max(A.dist[0],B.dist[0],C.dist[0])>=-eps)
        sectionLine(A,B,C,k);
  }
  if (n===m.edges.length) {
    const faces=m.occluders || [];
    let first=0;
    if(backdrop?.depth) {
      buf.z.set(backdrop.depth);
      buf.rgba.set(backdrop.rgba);
      first=backdrop.count;
    }
    for(let index=first;index<faces.length;index++) {
      if(backdrop && !backdrop.depth && index===backdrop.count) {
        backdrop.depth=buf.z.slice();
        backdrop.rgba=buf.rgba.slice();
      }
      const [ia,ib,ic,k]=faces[index];
      if (!show(k)) continue;
      const A=point(ia,k),B=point(ib,k),C=point(ic,k);
      if(!openedParts?.[k]) { paintFace(A,B,C,k); continue; }
      // Only section the surveyed enclosure. Moving equipment retains its
      // full geometry, depth testing and visible contact patches.
      const kept=[],seam=[];
      for(const [a,b] of [[A,B],[B,C],[C,A]]) {
        if(a.side<=eps) kept.push(a);
        if(Math.abs(a.side)<=eps) seam.push(a);
        if((a.side < -eps && b.side > eps) || (b.side < -eps && a.side > eps)) {
          const p=seamPoint(a,b);
          kept.push(p); seam.push(p);
        }
      }
      for(let j=1;j+1<kept.length;j++) paintFace(kept[0],kept[j],kept[j+1],k);
      if(kept.length>=3 && seam.length===2) exposedEdges.push(seam);
    }
  }
  ctx.clearRect(0,0,Math.ceil(view.w),Math.ceil(view.h));
  if(m.study?.contactAxles && !hiddenLine && !view.fixture && layer==='all' && !view.driveParked &&
     view.pitch>.02 && view.o.fov && n===m.edges.length) wheelShadows(ctx,camera,m.study.contactAxles);
  buf.ctx.putImageData(buf.img,0,0);
  ctx.globalAlpha=1;
  ctx.drawImage(buf.surface,0,0,buf.w/buf.ratio,buf.h/buf.ratio);
  const lines=m.parts.map(()=>[[],[],[],[]]);
  const nightLines=daylight ? m.parts.map(()=>[]) : null;
  const silhouettes=m.parts.map(()=>[]);
  const pick=view._pick=[];
  const pos=p => screen(camera(p));
  function contact(world,k) {
    cutParts.add(id(k));
    const key=world.map(c => Math.round(c/eps)).join(',');
    if (!crossed.has(key)) crossed.set(key,{world,screen:camera(world)});
  }
  function scanStroke(a,b,out) {
    trace(buf,pos(a),pos(b),out,null,0);
  }
  for (let s=0;s<n;s++) {
    const [ia,ib,k]=m.edges[view.order[s]];
    const visible=show(k);
    // At range an unresolved strand only contributes its local cut, so
    // moving the scanner cannot brighten the entire length of the cable.
    if (!visible && !(scan && bundled?.has(id(k)))) continue;
    let A=point(ia,k), B=point(ib,k);
    if(openedParts?.[k]) {
      if(A.side>eps && B.side>eps) continue;
      if(A.side>eps) A=seamPoint(A,B);
      else if(B.side>eps) B=seamPoint(A,B);
    }
    const depth=(A.depth+B.depth)/2;
    const bucket=Math.max(0,Math.min(3,Math.floor((depth+.72)*2.65)));
    const night=sunlit?.[k] && A.sun+B.sun<-.06;
    if(visible) trace(buf,A,B,night ? nightLines[k] : lines[k][bucket],pick,k,!night && !cables[k] && n===m.edges.length ? silhouettes[k] : null);
    if (!scan) continue;
    const t=clipped(A,B);
    if (!t) continue;
    const a=lerp(A.world,B.world,t[0]), b=lerp(A.world,B.world,t[1]);
    scanStroke(a,b,band);
    bandWorld.push(a,b);
    const da=A.dist[0], db=B.dist[0];
    if (Math.abs(da)<eps) contact(A.world,k);
    if (Math.abs(db)<eps) contact(B.world,k);
    if (da*db < -eps*eps) contact(lerp(A.world,B.world,da/(da-db)),k);
  }
  ctx.lineCap='round';
  for (let k=0;k<m.parts.length;k++) {
    const mat=material(k);
    const ink=!hiddenLine && mat.surfaceInk || mat.ink;
    const focused=selected===id(k) || view.inspection.part===id(k);
    if(nightLines) strokes(ctx,nightLines[k],focused ? '#deebf2' : mat.ink,view.o.lineWidth*mat.width,focused ? .82 : .40);
    // At fleet scale the working lines read as fine taut strands. A second
    // silhouette stroke on each subpixel cable would turn them into ribbons.
    const cable=cables[k] && !focused;
    const lead=cable && wires.groups.some(group=>group.part===id(k));
    const wireWidth=lead ? .88 : cable ? .71 : 1;
    const wireOpacity=lead ? .78 : cable ? .55 : 1;
    const fixed=panoramic && !id(k).startsWith('cabin') && !focused;
    lines[k].forEach((segments,i)=>strokes(ctx,segments,focused ? '#deebf2' : lead ? mat.ink : ink,
      view.o.lineWidth*mat.width*WIDTHS[i]*wireWidth+(focused?.25:0),
      OPACITIES[i]*wireOpacity,panoramic));
    strokes(ctx,silhouettes[k],mat.ink,view.o.lineWidth*(mat.width+(fixed?.12:.42)),fixed?.56:.83,panoramic);
  }
  if(exposedEdges.length) {
    const visible=[];
    for(const [a,b] of exposedEdges) trace(buf,a,b,visible,null,0);
    strokes(ctx,visible,view.col.section,cutaway.parts ? .85 : 1.4);
  }
  // Engraved lines share the depth of their metal. Composite the integrated
  // front volume after the engraving so the rear rim disappears into a bright core.
  if(light) drawNozzleVolume(light,view,buf,camera);
  if (scan) {
    const rim=[];
    for (const [a,b] of contours) { scanStroke(a,b,rim); bandWorld.push(a,b); }
    strokes(ctx,band,view.col.section,1.7);
    strokes(ctx,rim,'#befff2',1.45);
    for (const {screen:p} of crossed.values()) {
      const a=screen(p), x=Math.floor(a.x), y=Math.floor(a.y);
      if (x<0 || y<0 || x>=buf.w || y>=buf.h || a.depth+.012<buf.z[y*buf.w+x]) continue;
      pins.push(p);
    }
    ctx.globalAlpha=1; ctx.fillStyle=view.col.crossing;
    for (const [x,y] of pins) ctx.fillRect(x-1,y-1,2,2);
  }
  view._scope=scan ? {section,crossings:crossed,bandWorld} : null;
  view.inspection.hits=crossed.size;
  view.inspection.cutParts=cutParts;
  ctx.globalAlpha=1;
}
