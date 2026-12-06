// Car 04 local coordinates. Its outboard door faces -X. "Front" always
// identifies the same axle, including when the cart backs into the cabin.
const run={
  homeX:-.90, parkX:-5.42, radius:.145, axleOffset:.39, halfLength:.54,
  trackHalf:.265, centerZ:.36, sill:-2.10, stationEdge:-3.75, doorInside:-1.8815,
  start:5.60, end:12.60, blend:.90, margin:.05, entrySeconds:5.48
};
const length=run.homeX-run.parkX;
const duration=run.end-run.start;
const cruise=length/(duration-run.blend);
const clamp=n=>Math.max(0,Math.min(1,n));

// Ramp velocity with a smoothstep and integrate it. The middle section is
// constant speed: the time between the two axles visibly reflects wheelbase.
function runDistance(t) {
  const elapsed=Math.max(0,Math.min(duration,t-run.start));
  if(elapsed>=run.blend && elapsed<=duration-run.blend)
    return cruise*(elapsed-run.blend/2);
  const braking=elapsed>duration/2;
  const u=clamp((braking ? duration-elapsed : elapsed)/run.blend);
  const distance=cruise*run.blend*u*u*u*(1-u/2);
  return braking ? length-distance : distance;
}

function timeAt(centerX,inbound) {
  const d=inbound ? centerX-run.parkX : run.homeX-centerX;
  let low=run.start,high=run.end;
  for(let i=0;i<42;i++) {
    const mid=(low+high)/2;
    if(runDistance(mid)<d) low=mid; else high=mid;
  }
  return (low+high)/2;
}

const extent=Math.max(run.halfLength,run.axleOffset+run.radius);
const releaseX=[run.stationEdge-extent-run.margin,run.doorInside+extent+run.margin];
run.releaseTimes=releaseX.map((x,i)=>timeAt(x,Boolean(i)));

function frames(inbound) {
  const lead=inbound ? run.axleOffset : -run.axleOffset;
  const first=inbound ? run.stationEdge : run.sill;
  const last=inbound ? run.sill : run.stationEdge;
  const stop=run.releaseTimes[inbound?1:0];
  return [
    {label:inbound?'后轮上桥':'前轮过门槛',seconds:timeAt(first-lead,inbound)},
    {label:inbound?'前轮上桥':'后轮过门槛',seconds:timeAt(first+lead,inbound)},
    {label:inbound?'后轮入厢':'前轮上站台',seconds:timeAt(last-lead,inbound)},
    {label:inbound?'全车入厢':'后轮清桥',seconds:stop+.08},
    {label:'净空后关门',seconds:stop+.65}
  ];
}
run.frames={outbound:frames(false),inbound:frames(true)};
export const cargoRun=run;
export const cargoInbound=(seconds,period)=>Math.abs(Math.floor(seconds/period)%2)===1;

export function cargoTravel(local,inbound) {
  const moved=runDistance(local);
  return (inbound ? length-moved : moved)/length;
}

export function cargoRidesCabin(local,inbound) {
  // Both supports are level during the handoff; no Y snap when the parent changes.
  return inbound ? local>=run.end : local<run.start;
}

function cargoPhase(local,inbound,frontX,rearX,clear) {
  if(local<run.start) return inbound ? ['holdPlatform','上站待取'] : ['stowed','厢内待发'];
  if(local>=run.end) return inbound ? ['stowed','已回厢'] : ['holdPlatform','已进上站'];
  if(clear) return inbound ? ['clear','整车已入厢'] : ['clear','车尾清桥'];
  const sign=inbound ? 1 : -1;
  const lead=inbound ? rearX : frontX, tail=inbound ? frontX : rearX;
  const first=inbound ? run.stationEdge : run.sill,last=inbound ? run.sill : run.stationEdge;
  if(sign*(lead-first) < -run.radius) return ['starting',inbound?'倒车出货位':'小车出厢'];
  if(sign*(tail-first)<-run.radius) return ['leadFirst',inbound?'后轮上桥':'前轮过门槛'];
  if(sign*(tail-first)<=run.radius) return ['tailFirst',inbound?'前轮上桥':'后轮过门槛'];
  if(sign*(lead-last)<-run.radius) return ['onBridge','桥面行驶'];
  if(sign*(tail-last)<-run.radius) return ['leadLast',inbound?'后轮入厢':'前轮上站台'];
  return ['tailLast',inbound?'车头入厢':'后轮上站台'];
}

export function cargoRunState(local,inbound,cabinHeight,stationHeight) {
  const distance=length*cargoTravel(local,inbound);
  const centerX=run.homeX-distance,frontX=centerX-run.axleOffset,rearX=centerX+run.axleOffset;
  const stationClearance=run.stationEdge-(rearX+run.radius);
  const bodyClearance=run.stationEdge-(centerX+run.halfLength);
  const sillClearance=frontX-run.radius-run.sill;
  const doorClearance=centerX-run.halfLength-run.doorInside;
  const released=(inbound ? Math.min(sillClearance,doorClearance) :
    Math.min(stationClearance,bodyClearance))>=run.margin-1e-9;
  const u=clamp(Math.min(local-run.start,run.end-local)/run.blend);
  const velocityX=(inbound?1:-1)*cruise*u*u*(3-2*u);
  const [stage,label]=cargoPhase(local,inbound,frontX,rearX,released);
  return {direction:inbound?'inbound':'outbound',centerX,frontX,rearX,stationClearance,
    bodyClearance,sillClearance,doorClearance,released,stage,label,distance,
    rollDegrees:distance/run.radius*180/Math.PI,velocityX,
    height:cargoRidesCabin(local,inbound)?cabinHeight:stationHeight};
}
