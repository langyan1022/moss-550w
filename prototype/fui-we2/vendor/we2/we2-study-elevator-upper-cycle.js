import {cargoRun,cargoInbound,cargoTravel,cargoRidesCabin,cargoRunState} from './we2-study-elevator-cargo-run.js';

// All times are seconds on the running fleet clock. This car spends longer
// at the orbital landing; its other eight neighbours keep their timetables.
const period=28, aligned=1.40, depart=17, rise=4.73, fall=6.07;
const bottom=9.3, top=37.7;
const groundArrival=depart+fall, groundDeparture=period+aligned-rise;
const pin=[1.72,2.62,16.03,16.72];
function sequenceFor(clearAt) {
  const closing=clearAt+.28;
  const door=[4.60,5.38,closing,closing+.82];
  const retract=door[3]+.25, bridge=[2.90,4.32,retract,retract+1.13];
  return {upperLock:pin,upperBridge:bridge,upperDoor:door};
}
// The closure clock is armed by the last occupied surface crossing the
// receiving boundary, including both the tread radius and tail overhang.
const sequences=cargoRun.releaseTimes.map(sequenceFor);
export const upperJointProfiles=new Set(['upperTravel','upperCargoLift','upperCargoTravel',...Object.keys(sequences[0])]);

export const upperDockCycle={
  period, bottom, top, aligned, depart, rise, fall, actuators:sequences[0],cargo:cargoRun,
  stepFrames:[
    {label:'减速对位',seconds:.72},
    {label:'锁销入座',seconds:2.75},
    {label:'接驳开门',seconds:5.50},
    {label:'退桥解锁',seconds:16.39},
    {label:'解锁下行',seconds:18.05}
  ]
};

const localTime=t=>((t%period)+period)%period;
const clamp=t=>Math.max(0,Math.min(1,t));
const ramp=t=>t*t*t*(10+t*(-15+6*t));
const ease=t=>t>.5 ? 1-ramp(1-t) : ramp(t);
const slope=t=>30*t*t*(1-t)*(1-t);

function actuatorPosition(t,[outStart,outEnd,inStart,inEnd]) {
  return ease(clamp((t-outStart)/(outEnd-outStart)))-ease(clamp((t-inStart)/(inEnd-inStart)));
}

// The ascending leg straddles the loop seam. Use one polynomial across
// that seam so height, speed and acceleration stay continuous.
function travel(t,derivative=false) {
  if(t<aligned || t>=groundDeparture) {
    const u=clamp((t+(t<aligned ? period : 0)-groundDeparture)/rise);
    return derivative ? slope(u)/rise : ease(u);
  }
  if(t<depart) return derivative ? 0 : 1;
  if(t<groundArrival) {
    const u=clamp((t-depart)/fall);
    return derivative ? -slope(u)/fall : 1-ease(u);
  }
  return 0;
}
const firstHeight=travel(0);

// Positions map onto the renderer's signed, half-stroke travel convention.
// Wheel angle and cabin position receive the very same displacement.
export function upperJointFraction(profile,seconds) {
  const t=localTime(seconds);
  if(profile==='upperTravel') return 2*(travel(t)-firstHeight);
  const inbound=cargoInbound(seconds,period);
  if(profile==='upperCargoTravel') return cargoTravel(t,inbound);
  if(profile==='upperCargoLift') return (cargoRidesCabin(t,inbound)?travel(t):1)-firstHeight;
  return actuatorPosition(t,sequences[inbound?1:0][profile]);
}

// The end of one state is the start of the next. Hold frames keep the last
// actual direction rather than treating a paused playback as a parked car.
function stagesFor({upperBridge:bridge,upperDoor:door}) {
  return [
  [.68,'approach','进站减速',0],
  [aligned,'align','低速平层',0],
  [pin[0],'aligned','平层到位',0],
  [pin[1],'locking','锁销伸入',1],
  [bridge[0],'locked','锁销入座',1],
  [bridge[1],'extending','廊桥伸出',2],
  [door[0],'bridged','桥头接稳',2],
  [door[1],'opening','舱门开启中',2],
  [door[2],'transfer','舱门已开',2],
  [door[3],'closing','舱门关闭中',3],
  [bridge[2],'sealed','舱门已闭',3],
  [bridge[3],'retracting','廊桥收回',3],
  [pin[2],'clear','桥头退清',3],
  [pin[3],'unlocking','锁销退出',3],
  [depart,'released','解锁待行',4],
  [groundArrival,'descending','解锁下行',4],
  [groundDeparture,'lower','下站停靠',-1],
  [groundDeparture+rise/2,'ascending','上行返站',-1],
  [period,'approach','进站减速',0]
  ];
}
const stagesByDirection=sequences.map(stagesFor);

export function upperDockState(seconds) {
  const local=localTime(seconds);
  const inbound=cargoInbound(seconds,period),seq=inbound?1:0;
  const [,stage,label,index]=stagesByDirection[seq].find(([until])=>local<until);
  const {upperBridge:bridge,upperDoor:door}=sequences[seq];
  const height=bottom+(top-bottom)*travel(local);
  return {local,stage,label,index,height,gap:Math.max(0,top-height),
    velocity:(top-bottom)*travel(local,true),lock:actuatorPosition(local,pin),
    bridge:actuatorPosition(local,bridge),door:actuatorPosition(local,door),
    cargo:cargoRunState(local,inbound,height,top)};
}
