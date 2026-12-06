import {geo} from './we2-wire.js';

const tau = 2 * Math.PI;
const seq = n => Array.from({length:n}, (_,i)=>i);
const around = (r,y,a) => [r*Math.cos(a),y,r*Math.sin(a)];

// Connect convex sections with opaque skins. Sparse longitudinal edges keep
// the outlines legible when several wings or retaining walls overlap.
function loft(b, sections, ribs) {
  for (const ring of [sections[0], sections.at(-1)]) b.face(ring);
  for (const ring of sections) b.poly(ring,true);
  for (let j=1;j<sections.length;j++) {
    const previous=sections[j-1], current=sections[j];
    for (const i of seq(current.length)) {
      const next=(i+1)%current.length;
      b.face([previous[i],previous[next],current[next],current[i]]);
    }
    for (const i of ribs) b.line(previous[i],current[i]);
  }
}

function armoredLeg(b, sections) {
  const rings=sections.map(([x,low,high,w])=>{
    const shoulder=Math.min(.24,(high-low)*.25);
    return [[x,low,-w*.75],[x,low,w*.75],[x,low+shoulder,w],
      [x,high-shoulder,w],[x,high,w*.76],[x,high,-w*.76],
      [x,high-shoulder,-w],[x,low+shoulder,-w]];
  });
  loft(b,rings,[0,1,3,4,5,6]);
}

// A narrow plate pressed into a diagonal. Its thickness gives a readable
// front/rear edge at a grazing view and an actual intersection in section.
function cheekBrace(b,x0,y0,x1,y1,z) {
  const dx=x1-x0,dy=y1-y0,length=Math.hypot(dx,dy);
  const nx=-.105*dy/length, ny=.105*dx/length;
  const end=(x,y)=>[[x+nx,y+ny,z-.10],[x+nx,y+ny,z+.10],
    [x-nx,y-ny,z+.10],[x-nx,y-ny,z-.10]];
  loft(b,[end(x0,y0),end(x1,y1)],[0,1,2,3]);
}

function retainingArc(b,inner,outer,low,high,start,end) {
  const samples=4;
  const ring=(angle)=>[around(inner,low,angle),around(outer,low,angle),
    around(outer-.10,high,angle),around(inner+.10,high,angle)];
  let previous=ring(start);
  b.poly(previous,true).face(previous);
  for(const i of seq(samples)){
    const current=ring(start+(i+1)*(end-start)/samples);
    for(const j of seq(4)){
      const k=(j+1)%4;
      b.face([previous[j],previous[k],current[k],current[j]]);
      b.line(previous[j],current[j]);
    }
    previous=current;
  }
  b.poly(previous,true).face(previous);
}

export function engine() {
  const b=geo.builder('engine',{zh:'行星发动机 · 一号试验机',en:'No. 1 Planetary Test Engine'});
  const joints=[];
  b.part('base',{zh:'外围环坝与桥台',en:'Perimeter dam'});
  for(const i of seq(28)){
    const a=tau*i/28;
    retainingArc(b,12.3,13.0,.02,.87,a+.006,a+tau/28-.006);
    if (i%4===0) {
      b.push({r:[0,-360*i/28,0]});
      b.box({w:1.32,h:.93,d:2.13,at:[12.15,0,0]});
      b.pop();
    }
  }
  // Uneven work terraces between the seven feet. Their open ends keep the
  // perimeter legible and leave the structural triangles visible in elevation.
  for (const i of seq(7)){
    const a=tau*i/7;
    for(const [index,r] of [9.4,10.4,11.43].entries()){
      const points=seq(10).map(j=>{
        const phi=a+.17+j*.063;
        const rr=r+.19*Math.sin(6*phi+index)+.10*Math.cos(13*phi);
        return around(rr,.12+.13*index+.09*Math.cos(5*phi),phi);
      });
      b.poly(points);
    }
  }
  b.part('tower',{zh:'中央承重柱',en:'Central pier'});
  b.lathe({profile:[[2.65,.08],[2.7,.46],[2.24,1.05],[2.08,4.0],
    [2.30,5.8],[2.66,6.1]],seg:21,ribs:7});
  // The annular works read as two stacked galleries behind the legs. Open
  // bays reveal the fixed pier; radial access halls step down to the basin.
  b.lathe({profile:[[2.05,2.64],[2.88,2.75],[2.88,2.98],[2.29,3.03]],seg:21,ribs:7});
  b.lathe({profile:[[2.15,4.38],[3.09,4.45],[3.09,4.71],[2.27,4.77]],seg:21,ribs:7});
  for (const i of seq(7)) {
    b.push({r:[0,-360*(i+.5)/7,0]});
    armoredLeg(b,[[2.34,.05,2.51,1.28],[3.80,.05,2.53,1.54],
      [4.33,.06,2.17,1.48],[6.10,.07,1.82,1.12],[6.42,.07,1.46,1.02]]);
    // Half-open canopy with a recessed face, a deck lip and two uprights.
    b.box({w:1.22,h:.18,d:2.49,at:[5.86,1.99,0]});
    b.box({w:.24,h:.16,d:2.16,at:[6.44,.59,0]});
    for(const z of [-.88,0,.88]) b.box({w:.15,h:.72,d:.10,at:[6.47,.75,z]});
    for(const y of [.90,1.20]) b.line([6.435,y,-.78],[6.435,y,.78]);
    for(const side of [-1,1]) {
      b.box({w:.24,h:1.24,d:.20,at:[6.32,.75,side*1.09]});
      b.box({w:.27,h:1.49,d:.27,at:[2.65,2.98,side*.91]});
    }
    b.line([6.50,.37,-.88],[6.50,.37,.88]);
    for(const z of [-.88,.88]) b.line([5.72,1.98,z],[6.50,.37,z]);
    b.pop();
  }
  b.part('buttress',{zh:'七向承重支腿',en:'Seven radial supports'});
  for (const i of seq(7)) {
    b.push({r:[0,-360*i/7,0]});
    armoredLeg(b,[[2.15,4.66,6.47,1.15],[3.39,4.27,6.55,1.28],
      [4.35,3.78,5.91,1.11],[6.20,2.39,4.75,1.02],
      [9.35,.65,2.38,.94],[11.82,.31,1.33,.85]]);
    // The separated lower chord and web leave a triangular daylight gap.
    armoredLeg(b,[[3.00,.38,1.10,.82],[6.12,.31,1.03,.77],[9.22,.22,1.23,.82],[11.66,.20,.81,.80]]);
    for (const side of [-1,1]) {
      const z=.85*side;
      for(const [x,top,next] of [[4.02,3.93,5.47],[5.76,2.91,7.04],[7.39,1.93,8.33]])
        cheekBrace(b,x,top,next,1.00,z);
      b.poly([[4.58,5.74,side*.68],[6.32,4.54,side*.68],[9.47,2.32,side*.64],[11.49,1.42,side*.55]]);
    }
    const deck=[[4.48,5.84],[6.20,4.76],[9.35,2.38],[11.72,1.37]];
    for(const [j,[x,y]] of deck.slice(0,-1).entries()){
      const [nextX,nextY]=deck[j+1];
      for(const n of seq(j===1?4:3)){
        const count=j===1?4:3,t0=(n+.12)/count,t1=(n+.88)/count;
        const deckPoint=(t,z)=>[x+(nextX-x)*t,y+(nextY-y)*t+.049,z];
        const plate=[deckPoint(t0,-.54),deckPoint(t0,.54),deckPoint(t1,.48),deckPoint(t1,-.48)];
        b.poly(plate,true);
        b.line(deckPoint(t0+.04,-.18),deckPoint(t1-.02,-.18));
      }
    }
    b.box({w:1.30,h:.46,d:2.17,at:[10.79,.02,0]});
    b.pop();
  }
  b.part('chamber',{zh:'承力环与喷口座',en:'Crown bearing'});
  // The well bottoms sit on a solid backing. Underside observers see this
  // plate, including through the otherwise open ends of the turned shells.
  b.cylinder({r:3.36,h:.14,at:[0,8.16,0],seg:42,ribs:7,caps:true});
  b.lathe({profile:[[2.50,5.67],[3.61,5.89],[4.17,6.32],[4.22,6.94],
    [3.90,7.22],[3.67,7.33],[3.58,8.23],[3.37,8.39]],seg:35,ribs:7});
  for(const i of seq(7)) {
    b.push({r:[0,-360*i/7,0]});
    armoredLeg(b,[[2.93,6.48,7.80,.91],[3.61,6.42,7.81,.79],[4.38,6.46,7.36,.59]]);
    b.pop();
  }
  b.part('nozzle',{zh:'七扇区喷口阵列',en:'Seven-sector outlet'});
  const floorY=8.68, lipY=9.71;
  const outlets=[];
  b.lathe({profile:[[3.25,8.10],[3.44,8.54],[3.49,9.22],[3.31,9.42],
    [3.02,9.38],[2.92,8.96],[2.72,floorY]],seg:42,ribs:7});
  b.lathe({profile:[[.63,floorY],[.63,9.25],[.51,9.35],[.44,8.96],[.38,8.48]],seg:42,ribs:7});
  for(const i of seq(7)){
    b.push({r:[0,-360*i/7,0]});
    armoredLeg(b,[[.56,8.74,9.29,.115],[1.20,8.71,9.31,.18],[2.66,8.72,9.13,.26],[2.83,8.71,9.00,.24]]);
    // A broken cap over each divider keeps its upper edge and recessed
    // shoulder distinguishable as light spreads across the lower deck.
    for(const [r0,r1] of [[.72,1.23],[1.30,1.83],[1.90,2.40]]) {
      const top=r=>9.313-.075*Math.max(0,r-1.2);
      const cap=[[r0,top(r0),-.075],[r1,top(r1),-.105],[r1,top(r1),.105],[r0,top(r0),.075]];
      b.face(cap).poly(cap,true);
    }
    const apertures=[[1.28,.44,.23],[2.05,.30,.23],[2.19,.58,.23]];
    // Seven sectors share 24 small outlets. Place the three remaining
    // collars in alternate outer bays with enough clearance to read them.
    if([0,2,4].includes(i)) apertures.push([2.56,.435,.17]);
    for(const [r,a,width] of apertures) {
      const [x,,z]=around(r,0,a);
      b.lathe({at:[x,floorY,z],profile:[[width,0],[width*1.04,.115],[width*.79,.115],
        [width*.71,.025],[width*.64,-.18]],seg:14,ribs:0});
      const [worldX,,worldZ]=around(r,0,a+tau*i/7);
      outlets.push({x:worldX,z:worldZ,r:width});
    }
    b.pop();
  }
  // Cut the 24 wells through the same plate the collar rims rest on.
  const rim=seq(42).map(i=>[2.72*Math.cos(i*tau/42),2.72*Math.sin(i*tau/42)]);
  const holes=[[0,0,.625],...outlets.map(p=>[p.x,p.z,p.r*.88])];
  perforatedPlate(b,holes,rim,(x,z)=>[x,floorY,z]);
  b.part('vanes',{zh:'分段矢量外瓣',en:'Segmented outer lip'});
  for(const i of seq(21)) {
    const angle=tau*i/21;
    const vertices=b.group(()=>{
      b.push({r:[0,-360*i/21,0]});
      const half=.115;
      const section=(r1,r2,h,w)=>[around(r1,h,-w),around(r2,h,-w),around(r2,h,w),around(r1,h,w)];
      loft(b,[section(3.38,3.61,8.23,half),section(3.52,3.73,9.05,half),
        section(3.52,3.68,lipY,half*.94)],[0,1,2,3]);
      // The recessed liner and its ribs belong to the moving panel. The
      // exposed dark gaps between panels survive both lit operating poses.
      for(const a of [-.065,0,.065]) {
        const rib=(r,y,w)=>[around(r,y,a-w),around(r+.06,y,a-w),
          around(r+.06,y,a+w),around(r,y,a+w)];
        loft(b,[rib(3.42,8.92,.012),rib(3.44,9.15,.012),
          rib(3.44,9.61,.009)],[0,3]);
      }
      // Three lugs give the eye a longer lever than the short, nearly
      // cylindrical lip. The fixed arc behind each lug is built below.
      if(i%7===0) {
        const pointer=[[3.59,8.31,.15],[3.80,8.48,.15],[3.87,9.47,.15],[3.77,9.47,.15]];
        b.face(pointer).poly(pointer,true);
      }
      b.pop();
    });
    joints.push({vertices,kind:'swing',axis:[-Math.sin(angle),0,Math.cos(angle)],
      pivot:around(3.53,8.23,angle),amount:10,offset:-2,period:7.0});
  }
  b.part('chamber');
  for(const i of [0,7,14]) {
    b.push({r:[0,-360*i/21,0]});
    // All tick ends are on the arc traced by the tip of the moving lug.
    const tick=(deg,r)=>{
      const angle=deg*Math.PI/180+Math.atan2(.305,1.24);
      return [3.53+r*Math.sin(angle),8.23+r*Math.cos(angle),.24];
    };
    b.poly(seq(13).map(j=>tick(-10+2*j,1.38)));
    for(const deg of [-10,-6,-2,2,6,10,14]) b.line(tick(deg,1.38),tick(deg,deg===2?1.21:1.28));
    b.poly([[4.03,7.22,.24],[4.27,7.40,.24],[4.27,9.22,.24],tick(14,1.38)]);
    b.pop();
  }
  b.part('beam',{zh:'孔底发光面',en:'Recessed emission surfaces'});
  const emitters=[{x:0,z:0,r:.38,y:8.48},
    ...outlets.map(({x,z,r})=>({x,z,r:r*.64,y:floorY-.18}))];
  for(const {x,z,r,y} of emitters){
    const disc=seq(14).map(i=>[x+r*Math.cos(i*tau/14),y,z+r*Math.sin(i*tau/14)]);
    b.face(disc).poly(disc,true);
  }
  const model=b.done();
  model.study={drive:'外瓣调节与喷流',
    note:'沿瓣口向内看，七道辐板围住下沉的孔阵。外瓣、内壁反照和喷流共用运行时钟。震波节与亮度变化按展示编排。',
    nozzleLight:{part:'beam',wall:'nozzle',vanes:'vanes',joint:0,floorY,lipY,radius:3.5,outlets},
    checkpoints:[{seconds:1.75,label:'瓣口内收'},{seconds:3.5,label:'外瓣张开中'},{seconds:5.25,label:'瓣口外张'}],
    materials:{base:'frame',buttress:'shell',tower:'frame',chamber:'shell',nozzle:'surface',vanes:'joint',beam:'optic'},joints};
  return model;
}

// Connect circular mouths to the rectangular front plate. A weighted
// Voronoi split gives the larger central mouth enough room. The physical
// holes, not painted circles, must survive an oblique or cutaway inspection.
function outletBaffle(b,outlets,y0,z) {
  perforatedPlate(b,outlets,[[-2.36,-1.20],[2.36,-1.20],[2.36,1.20],[-2.36,1.20]],
    (x,y)=>[x,y0+y,z]);
}

function perforatedPlate(b,outlets,outline,onPlane) {
  for (const [x,y,r] of outlets) {
    let cell=outline;
    for(const [u,v,s] of outlets){
      if(x===u && y===v) continue;
      const nx=u-x,ny=v-y,k=(u*u+v*v-x*x-y*y+r*r-s*s)/2;
      const clipped=[];
      for(const [i,a] of cell.entries()){
        const c=cell[(i+1)%cell.length],da=a[0]*nx+a[1]*ny-k,dc=c[0]*nx+c[1]*ny-k;
        if(da<=0) clipped.push(a);
        if((da<0)!==(dc<0)){
          const t=da/(da-dc);
          clipped.push([a[0]+t*(c[0]-a[0]),a[1]+t*(c[1]-a[1])]);
        }
      }
      cell=clipped;
    }
    const sides=cell.map((a,i)=>[a,cell[(i+1)%cell.length]]);
    const angles=seq(20).map(i=>tau*i/20).concat(cell.map(p=>(Math.atan2(p[1]-y,p[0]-x)+tau)%tau)).sort((a,c)=>a-c);
    const rings=angles.map(a=>{
      const dx=Math.cos(a),dy=Math.sin(a);
      let t=Infinity;
      for(const [p,q] of sides){
        const ex=q[0]-p[0],ey=q[1]-p[1],den=dx*ey-dy*ex;
        if(Math.abs(den)<1e-8) continue;
        const hit=((p[0]-x)*ey-(p[1]-y)*ex)/den;
        const along=((p[0]-x)*dy-(p[1]-y)*dx)/den;
        if(hit>=0 && along>=-1e-6 && along<=1.000001) t=Math.min(t,hit);
      }
      return [onPlane(x+dx*t,y+dy*t),onPlane(x+dx*.99*r,y+dy*.99*r)];
    });
    for(const [i,[p,q]] of rings.entries()){
      const [nextP,nextQ]=rings[(i+1)%rings.length];
      b.face([p,nextP,nextQ,q]);
    }
  }
}

// Sections run across X at selected Z stations. The broad, bevelled civil
// structures occlude embedded modules both from above and from the back.
function damSlab(b,stations) {
  const sections=stations.map(([z,x1,x2,bottom,top])=>{
    const bevel=Math.min(.32,(x2-x1)*.24,(top-bottom)*.35);
    return [[x1,bottom,z],[x2,bottom,z],[x2,top-bevel,z],
      [x2-bevel,top,z],[x1+bevel*.6,top,z],[x1,top-bevel*.6,z]];
  });
  loft(b,sections,[0,1,2,3,4,5]);
}

export function lunarEngine() {
  const b=geo.builder('lunarEngine',{zh:'逐月卫星发动机 · 一号试验机',en:'No. 1 Lunar Test Engine'});
  b.part('regolith',{zh:'环形山内壁截面',en:'Crater wall section'});
  // A continuous cropped crater wall. The excavation falls away at the
  // nozzle face and rises around the rear wall, seating both in the rock.
  function soilHeight(x,z) {
    const rim=Math.max(0,Math.min(1,(4.2-z+Math.max(0,Math.abs(x)-5)*.62)/6.0));
    const shoulder=Math.max(0,Math.min(1,(Math.abs(x)+.24*(2-z)-7.7)/3.6));
    return -1.27+(2.36+1.57*shoulder)*rim+.16*Math.sin(.93*x+.27*z)+.12*Math.cos(.38*x-1.26*z);
  }
  const soil=seq(13).map(j=>seq(18).map(i=>{
    const u=i/17,v=j/12;
    const w=11.62-1.42*Math.abs(2*v-1)**2+.24*Math.sin(.74*j);
    const x=(2*u-1)*w;
    const z=-13.3+22.18*v+(.19+.37*Math.abs(2*v-1))*Math.sin(1.42*i+j*.18);
    return [x,soilHeight(x,z),z];
  }));
  for(let j=1;j<soil.length;j++) for(let i=1;i<soil[j].length;i++)
    b.face([soil[j-1][i-1],soil[j-1][i],soil[j][i],soil[j][i-1]]);
  const perimeter=[...soil[0],...soil.slice(1).map(row=>row.at(-1)),
    ...soil.at(-1).slice(0,-1).reverse(),...soil.slice(1,-1).reverse().map(row=>row[0])];
  b.poly(perimeter,true);
  for(const [i,p] of perimeter.entries()){
    const q=perimeter[(i+1)%perimeter.length],foot=v=>[v[0],-1.57,v[2]];
    b.face([p,q,foot(q),foot(p)]).line(foot(p),foot(q));
    // The exposed cut face has two uneven seams. Keep shallow excavation
    // edges bare where little soil remains above the bottom of this crop.
    if(Math.min(p[1],q[1])+.98>0) {
      const edge=Math.hypot(q[0]-p[0],q[2]-p[2]);
      const ox=(q[2]-p[2])*.026/edge,oz=(p[0]-q[0])*.026/edge;
      const seam=(point,f)=>[point[0]+ox,-1.57+(point[1]+1.57)*
        (f+.055*Math.sin(point[0]*.65+point[2]*.38+f)),point[2]+oz];
      for(const layer of [.29,.65]) b.line(seam(p,layer),seam(q,layer));
    }
  }
  // The two exposed shoulders carry shallow excavation traces and joints.
  for(const side of [-1,1]){
    for(const i of seq(4)){
      const path=seq(12).map(j=>{
        const z=8.25-j*1.36;
        const x=side*(7.0+.90*i+.13*Math.sin(j*.83+i));
        return [x,soilHeight(x,z)+.05,z];
      });
      b.poly(path);
    }
  }
  b.part('platform',{zh:'嵌壁双侧坝体',en:'Embedded retaining dam'});
  for(const side of [-1,1]){
    b.push({s:[side,1,1]});
    // Three receding steps expose the retaining structure and give the
    // forebay an inner aisle between the abutment and the central engine.
    damSlab(b,[[6.36,3.12,6.54,-1.16,-.10],[5.31,2.58,8.35,-1.03,.28],
      [2.47,2.55,9.77,-.72,.62],[-2.80,2.62,9.22,-.30,1.25],[-5.30,2.66,6.94,-.22,1.46]]);
    damSlab(b,[[5.29,2.83,7.50,.14,1.16],[4.23,2.84,8.31,.12,1.58],
      [1.12,2.84,9.20,.48,1.97],[-3.00,2.94,8.49,1.08,2.20],[-5.25,3.03,6.61,1.22,2.22]]);
    damSlab(b,[[4.37,3.02,6.94,1.31,2.57],[3.38,3.07,7.80,1.26,2.87],
      [.85,3.06,8.49,1.59,3.00],[-2.92,3.12,7.86,1.95,2.93],[-5.14,3.18,6.23,1.97,2.82]]);
    for(const x of [3.64,5.72]) {
      damSlab(b,[[5.64,x-.18,x+.22,.25,1.13],[4.89,x-.25,x+.22,.30,1.87],
        [4.13,x-.25,x+.27,1.12,2.69],[3.02,x-.25,x+.27,1.57,2.96]]);
    }
    b.pop();
  }
  b.part('reactor',{zh:'中轴机体与联接梁',en:'Axial engine housing'});
  b.box({w:4.50,h:2.53,d:7.65,at:[0,.34,.9]});
  b.box({w:3.55,h:1.72,d:4.30,at:[0,.67,-4.86]});
  for(const side of [-1,1]){
    b.box({w:.32,h:.47,d:11.40,at:[side*1.96,2.70,-.8]});
    for(const z of [-3.65,-1.25,1.12,3.48]){
      b.box({w:1.14,h:.25,d:.38,at:[side*2.62,1.80,z]});
      b.box({w:.48,h:.48,d:.56,at:[side*2.77,1.70,z]});
      b.box({w:.69,h:.21,d:1.63,at:[side*1.24,2.86,z]});
    }
  }
  for(const z of [-4.01,-1.82,.45,2.82]){
    b.box({w:1.63,h:.22,d:1.62,at:[0,2.85,z]});
    for(const x of [-.48,0,.48]) b.line([x,3.08,z-.63],[x,3.08,z+.63]);
  }
  b.part('buffer',{zh:'后段缓冲墙',en:'Segmented buffer wall'});
  for(const [z,w] of [[-6.79,3.82],[-8.67,4.0],[-10.55,4.16],[-12.43,4.33]]){
    b.box({w,h:2.12,d:1.49,at:[0,.46,z]});
    for(const x of [-1.05,1.05])b.box({w:.49,h:1.14,d:.42,at:[x,.91,z-.90]});
    b.line([-w*.43,2.585,z],[w*.43,2.585,z]);
  }
  const faceZ=5.24, centerY=1.97;
  const outlets=[[0,0,.78]];
  for(const s of [-1,1]) outlets.push([s*1.25,0,.35],[s*1.92,.55,.32],[s*1.92,-.55,.32],
    [s*.74,.79,.19],[s*.74,-.79,.19]);
  b.part('reactor');
  outletBaffle(b,outlets,centerY,5.16);
  for(const side of [-1,1]){
    b.box({w:.16,h:2.42,d:.54,at:[2.39*side,.76,4.96]});
    for(const x of [.39,1.46]) b.box({w:.65,h:.15,d:.67,at:[x*side,3.16,4.96]});
    for(const x of [.38,1.37]) b.box({w:.50,h:.15,d:.60,at:[x*side,.61,4.98]});
    for(const y of [.77,3.17])b.line([0,y,5.17],[2.34*side,y,5.17]);
  }
  b.part('nozzle',{zh:'正面十一主次喷口',en:'Eleven forward outlets'});
  for(const [x,dy,r] of outlets){
    const y=centerY+dy;
    b.lathe({profile:[[r*1.10,-.09],[r*1.09,.10],[r,.12],
      [r*.72,-.26],[r*.48,-.33]],axis:'z',at:[x,y,faceZ],seg:r>.7?28:16,ribs:r>.7?7:0});
    if(r>.7){
      for(const i of seq(7)){
        const a=tau*i/7, cs=Math.cos(a),sn=Math.sin(a);
        b.poly([[x+cs*.17,y+sn*.17,faceZ-.15],[x+cs*.61,y+sn*.61,faceZ-.21]]);
      }
      b.circle({r:.17,seg:12,axis:'z',at:[x,y,faceZ-.15]});
    }
  }
  b.part('bunker',{zh:'坝底点火堡垒与下沉舱',en:'Recessed ignition shelter'});
  b.box({w:3.34,h:.20,d:2.08,at:[0,-.92,5.87]});
  for(const x of [-1.55,1.55]) b.box({w:.20,h:1.22,d:2.08,at:[x,-.72,5.87]});
  b.box({w:2.92,h:1.22,d:.19,at:[0,-.72,4.92]});
  // The forward parapet is deliberately low: its visible inner edge,
  // fixed console backs and two side rails survive a low front view.
  b.box({w:2.92,h:.61,d:.22,at:[0,-.72,6.80]});
  for(const x of [-.86,0,.86]) {
    const profile=z=>[[x-.31,-.71,z],[x+.31,-.71,z],[x+.31,-.20,z],[x-.31,-.20,z]];
    const back=profile(5.13),front=profile(5.63);
    for(const idx of [2,3]) back[idx][1]=.30;
    loft(b,[back,front],[0,1,2,3]);
    b.poly([[x-.22,.23,5.21],[x+.22,.23,5.21],[x+.22,-.02,5.46],[x-.22,-.02,5.46]],true);
  }
  for(const z of [5.04,6.66]) {
    b.box({w:5.96,h:.15,d:.12,at:[0,.46,z]});
    for(const x of [-2.96,2.96]) b.box({w:.12,h:.20,d:.26,at:[x,.49,z]});
  }
  for(const side of [-1,1]) {
    const x=side*2.66;
    b.box({w:.24,h:.14,d:1.82,at:[x,.38,5.85]});
    for(const z of [5.04,6.66]) b.poly([[side*1.57,-.20,z],[x,.38,z],[side*1.57,.38,z]]);
  }
  b.part('shutter',{zh:'操控区防护顶',en:'Shelter roof shutters'});
  const joints=[];
  for(const side of [-1,1]){
    const vertices=b.group(()=>{
      const x=side*.81;
      b.box({w:1.62,h:.16,d:1.87,at:[x,.61,5.85]});
      for(const z of [5.18,5.56,5.94,6.32]) b.line([x-.66,.775,z],[x+.66,.775,z]);
      b.poly([[x-side*.65,.78,5.17],[x-side*.40,.78,5.40],[x-side*.65,.78,5.63]]);
    });
    joints.push({vertices,kind:'slide',axis:'x',amount:side*.65,offset:side*.65,period:7.6});
  }
  const model=b.done();
  model.study={drive:'点火堡垒防护顶开闭',
    note:'防护顶在前后双轨上错开，露出固定的下沉席位和矮墙内沿；坝外切面刻出地层。坑壁截段、堡垒内部及开启行程为演示推演。',
    checkpoints:[{seconds:5.70,label:'双扇合拢'},{seconds:1.90,label:'露出下沉舱'}],
    materials:{regolith:'frame',platform:'shell',reactor:'surface',buffer:'frame',nozzle:'shell',bunker:'shell',shutter:'joint'},joints};
  return model;
}
