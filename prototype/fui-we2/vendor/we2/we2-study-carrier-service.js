// The service side carries the two headers, a filter bowl, the distribution
// block and the strapped reservoir. The opposite side has the dry control rack.
// These mechanisms interpret the equipment silhouettes in the cargo-truck study.
const tau=2*Math.PI;
const difference=(a,b)=>a.map((n,i)=>n-b[i]);
const unit=v=>v.map(n=>n/(Math.hypot(...v)||1));
const mix=(a,b,t)=>a.map((n,i)=>n+t*(b[i]-n));
const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];

function housing(b,outline,z0,z1) {
  const loop=z=>outline.map(([x,y])=>[x,y,z]);
  const back=loop(z0), front=loop(z1);
  b.face(back).face(front).poly(back,true).poly(front,true);
  for(let i=0;i<front.length;i++) {
    const j=(i+1)%front.length;
    b.face([back[i],back[j],front[j],front[i]]).line(back[i],front[i]);
  }
}

// Eight-sided tube with rounded elbows and a continuous outer wall. Only
// longitudinal edges are inked; an elbow has no spurious transverse seams.
function pipe(b,knots,radius) {
  const path=[knots[0]];
  for(let i=1;i<knots.length-1;i++) {
    const a=knots[i-1],p=knots[i],c=knots[i+1];
    const before=Math.hypot(...difference(a,p)),after=Math.hypot(...difference(c,p));
    const trim=Math.min(.24,.33*before,.33*after);
    const entry=mix(p,a,trim/before),exit=mix(p,c,trim/after);
    for(const t of [0,.33,.67,1]) path.push(mix(mix(entry,p,t),mix(p,exit,t),t));
  }
  path.push(knots.at(-1));
  const initial=unit(difference(path[1],path[0]));
  let normal=unit(cross(initial,Math.abs(initial[1])<.85 ? [0,1,0] : [1,0,0]));
  const rings=path.map((p,i)=>{
    const tangent=unit(difference(path[Math.min(i+1,path.length-1)],path[Math.max(0,i-1)]));
    const second=unit(cross(tangent,normal));
    normal=unit(cross(second,tangent));
    return Array.from({length:8},(_,j)=>{
      const a=tau*j/8;
      return p.map((n,k)=>n+radius*(Math.cos(a)*normal[k]+Math.sin(a)*second[k]));
    });
  });
  b.face(rings[0]).face(rings.at(-1));
  for(let i=1;i<rings.length;i++) for(let j=0;j<8;j++){
    const next=(j+1)%8, prev=rings[i-1], curr=rings[i];
    b.face([prev[j],prev[next],curr[next],curr[j]]);
    if(j%2===0) b.line(prev[j],curr[j]);
  }
}

const machines=b=>b.part('cargoEquipment',{zh:'轴间滤筒、阀箱与储筒',en:'Filter, valve chest and reservoir'});
const pipes=b=>b.part('cargoPipes',{zh:'箱底主管与支管',en:'Underbody headers and branch lines'});
const fittings=b=>b.part('cargoFittings',{zh:'管接头、鞍座与抱箍',en:'Unions, mounting feet and straps'});

function rearCabinet(b,x,s) {
  // The bottom service edge is raked back from the last tyre and mud flap.
  const face=(points,z0,z1)=>housing(b,points.map(([dx,y])=>[x+dx,y]),s*z0,s*z1);
  machines(b);
  face([[-.87,1.52],[-.60,1.19],[.48,1.19],[.82,1.51],[.82,2.68],[-.87,2.68]],2.00,2.79);
  face([[-.75,1.57],[-.56,1.36],[.40,1.36],[.68,1.60],[.68,2.48],[-.75,2.48]],2.79,2.88);
  fittings(b);
  for(const dx of [-.63,.55]){
    b.box({w:.16,h:.27,d:.50,at:[x+dx,2.63,s*2.22]});
    b.box({w:.32,h:.10,d:.67,at:[x+dx,2.84,s*2.08]});
  }
  if(s>0){
    b.box({w:.38,h:.065,d:.095,at:[x+.32,2.17,2.91]});
    for(const dx of [-.60,-.36,-.12]) b.line([x+dx,1.61,2.887],[x+dx+.11,1.92,2.887]);
  } else {
    for(const dx of [-.51,-.20,.11,.42]) {
      face([[dx,1.64],[dx+.08,1.64],[dx+.08,2.32],[dx,2.32]],2.881,2.94);
    }
  }
}

function valveChest(b,x,s) {
  // This casting flares ABOVE the adjacent shoulders. Its thin lower tip
  // sits in the smaller clearance between the two tyres at axle height.
  const skin=(points,z0,z1)=>housing(b,points.map(([dx,y])=>[x+dx,y]),s*z0,s*z1);
  machines(b);
  const stations=[[1.28,.23],[1.92,.265],[2.31,.39],[2.50,.52],[2.69,.70],[2.95,.70]];
  const sections=stations.map(([y,w])=>[
    [x-w,y,s*2.02],[x+w,y,s*2.02],[x+w,y,s*2.88],[x-w,y,s*2.88]
  ]);
  // Build the concave wheel relief in horizontal lifts. Triangulating one
  // entire side with a fan would put invisible diagonal faces inside a tyre.
  b.face(sections[0]).poly(sections[0],true).face(sections.at(-1)).poly(sections.at(-1),true);
  for(let i=1;i<sections.length;i++) for(let j=0;j<4;j++){
    const prev=sections[i-1],cur=sections[i],k=(j+1)%4;
    b.face([prev[j],prev[k],cur[k],cur[j]]).line(prev[j],cur[j]);
  }
  // Two mounting ears stay at the chassis flange as the outer cover projects.
  fittings(b);
  for(const side of [-1,1]){
    b.box({w:.25,h:.20,d:.86,at:[x+side*.56,2.67,s*2.04]});
    b.box({w:.25,h:.12,d:.30,at:[x+side*.56,2.86,s*1.85]});
  }
  machines(b);
  skin([[-.47,2.53],[-.20,1.87],[.20,1.87],[.48,2.54],[.48,2.72],[-.47,2.72]],2.88,2.97);
  fittings(b);
  for(const [dx,y] of [[-.34,2.57],[.34,2.57],[0,2.02]])
    b.cylinder({axis:'z',r:.065,h:.065,seg:6,ribs:0,at:[x+dx,y,s>0?2.97:-3.035]});
}

function filterBowl(b,x,s) {
  machines(b);
  b.lathe({axis:'y',at:[x,1.27,s*2.56],seg:12,ribs:2,
    profile:[[.04,0],[.22,.08],[.28,.22],[.28,.67],[.36,.95],[.41,1.04],[.41,1.13],[.31,1.18]]});
  b.box({w:.88,h:.34,d:.90,at:[x,2.44,s*2.50]});
  fittings(b);
  b.cylinder({axis:'y',r:.33,h:.12,at:[x,1.97,s*2.56],seg:12,ribs:0});
  b.box({w:.92,h:.13,d:1.02,at:[x,2.77,s*2.46]});
  for(const dx of [-.32,.32]) b.box({w:.14,h:.30,d:.76,at:[x+dx,2.76,s*2.00]});
}

function reservoir(b,x) {
  const y=1.94,z=2.51;
  machines(b);
  b.lathe({axis:'x',at:[x,y,z],seg:14,ribs:3,profile:[
    [.05,-.81],[.33,-.75],[.49,-.60],[.51,-.46],[.51,.44],[.48,.59],[.32,.73],[.07,.78]
  ]});
  fittings(b);
  for(const dx of [-.42,.40]){
    // Full-width strap returns over the crown into a chassis-mounted saddle.
    b.cylinder({axis:'x',at:[x+dx-.07,y,z],seg:14,ribs:2,r:.535,h:.14});
    b.box({w:.22,h:.28,d:.89,at:[x+dx,2.39,2.24]});
    b.box({w:.34,h:.12,d:.63,at:[x+dx,2.63,2.07]});
  }
}

export function buildCarrierService(b,trailerAxles) {
  const [front,middle,rear]=trailerAxles;
  const valve=(front+middle)/2, filter=(middle+rear)/2;
  const cabinet=rear-2.90, tank=front+2.48;
  for(const s of [-1,1]) rearCabinet(b,cabinet,s);
  valveChest(b,valve,1);
  filterBowl(b,filter,1);
  valveChest(b,filter,-1);
  reservoir(b,tank);

  // Feed and return have different diameters. Each ends in a real device.
  // The common straight section runs through the apertures of the cradle webs.
  for(const [n,{y,z,r}] of [{y:3.89,z:2.65,r:.072},{y:4.14,z:2.66,r:.095}].entries()){
    const tail=cabinet+(n ? .56 : .17), nose=tank+(n ? .15 : -.15);
    pipes(b);
    pipe(b,[[tail,2.66,2.54],[tail,3.02,2.54],[tail,3.33,2.86],[tail,y,2.86],
      [tail+.36,y,z],[-1.63,y,z],[-1.21,y-.04,2.83],
      [nose,3.54,2.85],[nose,3.01,2.57],[nose,2.42,2.57]],r);
    fittings(b);
    for(const end of [[tail,2.67,2.54],[nose,2.42,2.57]])
      b.cylinder({r:r*1.75,h:.14,seg:6,ribs:2,axis:'y',at:end});
    for(const x of [-12.16,-7.38,-3.10]){
      b.cylinder({r:r+.046,h:.13,seg:8,ribs:0,axis:'x',at:[x-.065,y,z]});
      b.box({w:.12,h:.09,d:.40,at:[x,y-.042,z-.23]});
    }
  }
  // Each lower branch ends at a flange pair straddling the wheel guard.
  for(const [x,top,port] of [[filter,4.14,2.88],[valve,3.89,2.94]]){
    const tap=x+.29;
    pipes(b);
    // Step out round the folded lower flange before entering the mudguard
    // gland. The guard mount and the pipe share one vertical centre line.
    pipe(b,[[tap+.20,top,2.65],[tap,top,2.65],[x,3.83,2.83],[x,3.50,2.83],
      [x,3.15,2.83],[x,3.05,2.50],[x,port,2.50]],.078);
    fittings(b);
    b.cylinder({r:.133,h:.21,seg:8,ribs:2,axis:'x',at:[tap+.12,top,2.65]});
    for(const [y,r,h,z] of [[3.32,.16,.075,2.83],[3.15,.15,.085,2.83],[port-.01,.142,.14,2.50]])
      b.cylinder({r,h,seg:8,ribs:2,axis:'y',at:[x,y,z]});
  }
  // A protected wiring trunk on the dry side connects the aft box to the
  // control rack. It stays inboard of the outer flange of the cradle.
  pipes(b);
  const outlet=cabinet+.32;
  pipe(b,[[outlet,2.67,-2.55],[outlet,3.00,-2.55],[outlet,3.33,-2.86],[outlet,4,-2.86],
    [outlet+.32,4,-2.67],[filter-.62,4,-2.67],[filter,3.85,-2.85],
    [filter,3.16,-2.85],[filter,3.05,-2.54],[filter,2.94,-2.54]],.105);
  fittings(b);
  for(const x of [cabinet+.78,filter-.85]){
    b.cylinder({axis:'x',r:.144,h:.13,seg:8,ribs:2,at:[x-.065,4,-2.67]});
    b.box({w:.12,h:.11,d:.47,at:[x,3.94,-2.42]});
  }
  for(const [x,y,z] of [[outlet,2.67,-2.55],[filter,2.94,-2.54],[filter,3.33,-2.85]])
    b.cylinder({axis:'y',r:.17,h:.13,seg:8,ribs:2,at:[x,y,z]});
}
