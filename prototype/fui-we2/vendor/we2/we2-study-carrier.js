import {geo} from './we2-wire.js';
import {buildCarrierService} from './we2-study-carrier-service.js';

const tau=2*Math.PI;
const seq=n=>Array.from({length:n},(_,i)=>i);

// Extrude a convex side elevation between two transverse stations.
function plate(b,profile,z0,z1) {
  const ring=z=>profile.map(([x,y])=>[x,y,z]);
  const a=ring(z0), c=ring(z1);
  b.poly(a,true).poly(c,true).face(a).face(c);
  a.forEach((p,i)=>{
    const next=(i+1)%a.length;
    b.line(p,c[i]).face([p,a[next],c[next],c[i]]);
  });
}

function panel(b,pts) { b.poly(pts,true).face(pts); }

// Front and rear chassis are separate forgings; the space between their rails
// must stay open in the side elevation. The amber clevis sits in that gap.
function runningGear(b,axles) {
  b.part('chassis',{zh:'双车架与轴桥',en:'Frames and axle bridges'});
  for(const [rear,front] of [[-14.80,.25],[2.90,12.55]]){
    for(const side of [-1,1]){
      const z=1.76*side;
      plate(b,[[rear,2.40],[rear+.72,1.92],[front-.55,1.92],[front,2.28],[front,3.04],[rear,3.04]],z-.17,z+.17);
      b.box({w:front-rear,h:.16,d:.60,at:[(rear+front)/2,2.91,z]});
    }
    for(const f of [.08,.38,.69,.95]) b.box({w:.29,h:.55,d:3.58,at:[rear+f*(front-rear),2.37,0]});
  }
  for(const x of axles){
    b.cylinder({r:.23,h:5.22,axis:'z',seg:10,ribs:3,at:[x,1.55,-2.61]});
    b.lathe({profile:[[.23,-.66],[.50,-.42],[.59,-.14],[.57,.28],[.30,.63]],axis:'z',seg:10,ribs:3,at:[x,1.55,0]});
    for(const side of [-1,1]) {
      const z=2.03*side;
      plate(b,[[x-.95,2.26],[x-.79,2.54],[x+.18,1.69],[x+.12,1.43],[x-.13,1.45]],z-.10,z+.10);
    }
  }
  b.part('coupling',{zh:'牵引耳座与横销',en:'Drawbar clevis and pin'});
  for(const side of [-1,1]){
    const z=side*.53;
    plate(b,[[-.42,2.01],[-.42,2.68],[.15,2.75],[1.38,2.46],[1.43,2.12]],z-.13,z+.13);
    b.poly([[.0,2.85,side*.94],[.44,2.89,side*.91],[1.06,2.56,side*.89],[1.80,2.52,side*.86],[2.31,2.94,side*.91],[3.23,2.98,side*.94]]);
  }
  plate(b,[[1.01,2.16],[1.02,2.51],[2.47,2.83],[3.51,2.77],[3.51,2.12],[2.22,2.18]],-.32,.32);
  b.cylinder({r:.20,axis:'z',h:1.56,caps:true,ribs:0,seg:12,at:[1.18,2.31,-.78]});
  b.box({w:1.18,h:.29,d:2.25,at:[2.69,2.78,0]});
  b.part('guards',{zh:'轮上护板与挡泥帘',en:'Wheel guards and mud flaps'});
  const axleGroups=[axles.slice(0,2),axles.slice(2)];
  for(const group of axleGroups) for(const side of [-1,1]){
    const rear=Math.min(...group)-1.53,front=Math.max(...group)+1.53;
    const deck=[[rear-.15,2.58],[rear+.09,3.11],[rear+.51,3.33],[front-.48,3.33],[front-.10,3.17],[front+.14,2.80]];
    for(let i=1;i<deck.length;i++){
      const [x0,y0]=deck[i-1],[x1,y1]=deck[i];
      plate(b,[[x0,y0],[x1,y1],[x1,y1-.11],[x0,y0-.11]],side*2.00,side*3.23);
    }
    // The flap hangs from the rear return; its free edge clears the ground.
    plate(b,[[rear-.13,2.58],[rear+.00,2.57],[rear-.12,1.18],[rear-.25,1.15]],side*2.06,side*3.17);
    for(const x of [group[0],group.at(-1)]) {
      b.box({w:.20,h:.11,d:.91,at:[x,3.13,side*2.12]});
    }
  }
}

// One motor phase per wheel/roller pair, shared by tread and inset hub.
function wheelsAndBench(b,axles) {
  const joints=[],radius=1.55,roller=.29,spacing=.65,period=5.2;
  const rollerY=radius-Math.sqrt((radius+roller)**2-spacing**2);
  b.part('wheels',{zh:'越野轮胎与肩部胎纹',en:'Tyres and shoulder tread'});
  b.part('hubs',{zh:'轮毂与螺栓圈',en:'Wheel centres'});
  b.part('bench',{zh:'联试滚筒',en:'Test rollers'});
  for(const x of axles) for(const side of [-1,1]){
    const z=side*2.67;
    const pivot=[x,radius,z];
    const wheel=b.group(()=>{
      b.part('wheels');
      b.lathe({profile:[[.75,-.55],[1.17,-.57],[1.41,-.44],[1.48,-.27],[1.48,.27],[1.41,.44],[1.17,.57],[.75,.55]],
        axis:'z',at:pivot,seg:32,ribs:0});
      const point=(a,r,d)=>[x+r*Math.cos(a),radius+r*Math.sin(a),z+d*side];
      // Broad alternating shoulder blocks have a crown and two shear faces.
      // The sidewall stays quiet enough for the recessed cast hub to read.
      for(const i of seq(14)) for(const sign of [-1,1]) {
        const a=i*tau/14+(sign<0 ? tau/28 : 0);
        const lug=(t,r,d)=>point(a+t,r,d*sign);
        const crown=[lug(-.13,1.55,.035),lug(.036,1.55,.035),lug(.13,1.54,.32),lug(-.035,1.54,.32)];
        const shoulder=[lug(.13,1.54,.32),lug(.15,1.36,.495),lug(-.012,1.36,.495),lug(-.035,1.54,.32)];
        b.face(crown).face(shoulder);
        b.face([crown[1],crown[2],shoulder[1],lug(.11,1.36,.45),lug(.012,1.47,.035)]);
        b.poly([crown[0],crown[3],shoulder[2]]).poly([crown[1],crown[2],shoulder[1],shoulder[2]]);
      }
      b.part('hubs');
      b.lathe({profile:[[.77,.528*side],[.72,.567*side],[.58,.505*side],[.34,.507*side],[.31,.59*side],[.20,.65*side]],
        seg:24,ribs:0,axis:'z',at:pivot});
      const cap=seq(10).map(i=>point(i*tau/10,.20,.652));
      panel(b,cap);
      for(const i of seq(6)){
        const a=i*tau/6;
        b.poly([point(a-.18,.49,.542),point(a-.135,.65,.552),point(a+.13,.65,.552),point(a+.16,.49,.542)]);
        b.cylinder({r:.062,h:.07,axis:'z',seg:6,ribs:0,caps:true,at:point(a,.423,side>0 ? .52 : .59)});
      }
      b.line(point(.2,.31,.595),point(.2,.48,.532));
    });
    joints.push({vertices:wheel,station:'bench',kind:'spin',axis:'z',pivot,amount:-360,period});
    b.part('bench');
    b.box({w:2.10,h:.17,d:1.65,at:[x,rollerY-.43,z]});
    for(const sign of [-1,1]){
      const cx=x+sign*spacing;
      for(const s of [-1,1]) b.box({w:.43,h:.27,d:.12,at:[cx,rollerY-.255,z+s*.74]});
      const rotating=b.group(()=>{
        b.cylinder({r:roller,h:1.37,axis:'z',seg:12,ribs:3,at:[cx,rollerY,z-.685]});
        const end=seq(12).map(i=>[cx+roller*Math.cos(tau*i/12),rollerY+roller*Math.sin(tau*i/12),z+.687*side]);
        b.face(end).line([cx,rollerY,z+.688*side],[cx+.22,rollerY+.08,z+.688*side]);
      });
      joints.push({vertices:rotating,station:'bench',kind:'spin',axis:'z',pivot:[cx,rollerY,z],amount:360,period:period*roller/radius});
    }
  }
  return joints;
}

function tractorBody(b) {
  const joints=[];
  // Four genuine reveal walls. The broad outer panels have no radial trim lines.
  function recess(outer, inset, offset) {
    const back=inset.map(point=>point.map((v,i)=>v+offset[i]));
    b.poly(outer,true).poly(inset,true).poly(back,true);
    for(const i of seq(outer.length)){
      const j=(i+1)%outer.length;
      b.face([outer[i],outer[j],inset[j],inset[i]]);
      b.face([inset[i],inset[j],back[j],back[i]]);
    }
    return back;
  }
  function sideAt(profile,z){ return profile.map(([x,y])=>[x,y,z]); }
  function fan(center,radius,axis,period) {
    const [x,y,z]=center;
    const point=(angle,r,depth=0)=>axis==='x'
      ? [x+depth,y+Math.sin(angle)*r,z+Math.cos(angle)*r]
      : [x+Math.cos(angle)*r,y+Math.sin(angle)*r,z+depth];
    const rotor=b.group(()=>{
      for(const i of seq(5)){
        const a=i*tau/5;
        panel(b,[point(a,.18*radius),point(a+.21,.51*radius),point(a+.30,.93*radius),
          point(a+.66,.95*radius),point(a+.67,.70*radius),point(a+.32,.20*radius)]);
      }
      panel(b,seq(12).map(i=>point(i*tau/12,radius*.23,.025)));
      b.line(point(.12,radius*.32,.03),point(.44,radius*.85,.03));
    });
    joints.push({vertices:rotor,kind:'spin',axis,pivot:center,amount:-360,period});
    b.circle({r:radius,at:center,axis,seg:32});
  }
  b.part('power',{zh:'牵引车动力舱',en:'Tractor power pack'});
  // Rear radiator cassette stands apart from the long, low motor cover.
  plate(b,[[2.99,3.34],[6.30,3.34],[6.30,6.02],[5.91,6.37],[3.37,6.37],[2.99,5.83]],-2.38,2.38);
  plate(b,[[6.40,3.34],[9.62,3.34],[9.62,5.64],[8.94,5.96],[6.40,5.96]],-2.40,2.40);
  for(const side of [-1,1]){
    const z=side*2.46;
    plate(b,[[6.43,3.75],[8.79,3.75],[9.33,4.22],[9.33,5.48],[8.82,5.77],[6.43,5.77]],z,z+side*.15);
    const pos=(x,y)=>[x,y,z+side*.17];
    b.poly([pos(6.70,4.75),pos(7.04,5.46),pos(8.69,5.46)]);
    b.poly([pos(8.39,4.00),pos(8.72,4.00),pos(8.86,4.15)]);
  }
  b.part('exhaust',{zh:'散热器与风机',en:'Radiator and cooling fans'});
  for(const side of [-1,1]){
    const z=side*2.70;
    const outer=sideAt([[3.18,3.65],[5.91,3.65],[6.13,3.94],[6.13,5.86],[5.76,6.13],[3.40,6.13],[3.18,5.82]],z);
    const inner=sideAt([[3.40,3.85],[5.76,3.85],[5.90,4.00],[5.90,5.74],[5.67,5.92],[3.57,5.92],[3.40,5.68]],z);
    recess(outer,inner,[0,0,-side*.24]);
    fan([4.68,4.88,side*2.48],.93,'z',side>0?3.6:3.9);
    for(const x of [3.66,5.38]){
      const near=sideAt([[x,3.88],[x+.08,3.88],[x+.50,5.82],[x+.42,5.82]],side*2.65);
      panel(b,near);
      b.face([near[0],near[3],[x+.35,5.82,side*2.56],[x-.06,3.88,side*2.56]]);
    }
  }
  b.box({w:2.30,h:.18,d:2.20,at:[4.68,6.37,-.52]});
  for(const i of seq(4)) b.line([3.75,6.57,-1.32+i*.50],[5.59,6.57,-1.32+i*.50]);
  for(const x of [4.48,8.14]) b.box({w:.43,h:.36,d:5.09,at:[x,3.04,0]});

  // The broad observation bay and the smaller service cheek sit either side
  // of an open front throat. They meet on a setback bulkhead, not on the bumper.
  b.part('cab',{zh:'偏置驾驶舱与双颊护壳',en:'Offset driving cab and cheek guards'});
  plate(b,[[9.60,2.05],[11.50,2.05],[12.10,2.72],[12.10,3.78],[11.80,5.94],[9.60,6.04]],-2.42,2.42);
  const pilotBottom=[[9.53,1.77],[12.30,1.77],[13.73,2.99],[14.18,4.12],[9.53,4.12]];
  plate(b,pilotBottom,-.40,2.83);
  const aft=9.53, rearZ=-.40, nearZ=2.83;
  const shape=(y,z)=>[14.16-(y-4.12)*.34,y,z];
  const sill=4.12,top=6.32;
  const openings=[];
  // Broad near-vertical windscreen, recessed behind a visor that casts an eyelid.
  openings.push(recess([shape(sill,rearZ),shape(sill,nearZ),shape(top,nearZ),shape(top,rearZ)],
    [shape(4.38,-.17),shape(4.38,2.61),shape(6.01,2.61),shape(6.01,-.17)],[-.15,0,0]));
  for(const side of [rearZ,nearZ]){
    const wall=sideAt([[aft,sill],[14.16,sill],[13.41,top],[aft,top]],side);
    const aperture=sideAt([[9.86,4.34],[13.77,4.34],[13.13,6.00],[9.86,6.00]],side);
    openings.push(recess(wall,aperture,[0,0,side>0?-.14:.14]));
  }
  panel(b,[[aft,sill,rearZ],[aft,sill,nearZ],[aft,top,nearZ],[aft,top,rearZ]]);
  plate(b,[[9.37,6.26],[13.48,6.26],[13.68,6.38],[13.51,6.55],[9.63,6.55]],-.54,2.97);
  const serviceSide=-2.83,serviceInner=-.90;
  // The upper work-light box sits behind the canted intake on the short wing.
  plate(b,[[9.55,2.32],[11.42,2.32],[12.28,2.96],[12.28,4.63],[11.91,6.07],[9.78,6.07],[9.55,5.66]],serviceSide,serviceInner);
  const horn=[[11.88,2.69],[12.34,2.48],[14.26,3.97],[14.32,4.44],[13.30,5.55],[12.06,5.72],[11.83,5.36]];
  for(const edgeZ of [serviceSide-.06,serviceInner])
    plate(b,horn,edgeZ-.10,edgeZ+.10);
  b.part('frontMask',{zh:'内嵌灯台与斜进气面',en:'Inset lamp fascia and intake mask'});
  const intake=(h,z)=>[12.40+(h-2.64)*.98,h,z];
  const mouth=[intake(2.64,serviceSide+.04),intake(2.64,serviceInner-.08),intake(4.33,serviceInner-.08),intake(4.33,serviceSide+.04)];
  const ductEntry=recess(mouth,[intake(2.83,serviceSide+.17),intake(2.83,serviceInner-.22),intake(4.15,serviceInner-.22),intake(4.15,serviceSide+.17)],[-.22,0,0]);
  const ductBack=ductEntry.map(([,y,z])=>[12.34,y,z]);
  b.face(ductBack);
  for(const i of seq(ductEntry.length)){
    const j=(i+1)%ductEntry.length;
    b.face([ductEntry[i],ductEntry[j],ductBack[j],ductBack[i]]);
  }
  const upperIntake=(h,z,d=0)=>[14.18-.805*(h-4.35)+d,h,z];
  const upperOpening=recess(
    [[4.35,serviceSide],[5.54,serviceSide],[5.54,serviceInner],[4.35,serviceInner]].map(([y,z])=>upperIntake(y,z)),
    [[4.54,serviceSide+.20],[5.32,serviceSide+.20],[5.32,serviceInner-.20],[4.54,serviceInner-.20]].map(([y,z])=>upperIntake(y,z)),
    [-.13,0,0]);
  b.face(upperOpening);
  for(const y of [4.72,5.05]){
    const lo=upperIntake(y,serviceSide+.23,-.035), hi=upperIntake(y,serviceInner-.23,-.035);
    panel(b,[lo,hi,upperIntake(y+.10,hi[2],-.115),upperIntake(y+.10,lo[2],-.115)]);
  }
  b.part('glazing',{zh:'内凹前挡与侧窗',en:'Inset bridge glazing'});
  for(const glass of openings) panel(b,glass);
  b.part('cab');
  const division=.51, lo=shape(4.38,division), hi=shape(6.01,division);
  panel(b,[[lo[0]-.09,lo[1],division-.05],[lo[0]-.09,lo[1],division+.05],
    [hi[0]-.09,hi[1],division+.05],[hi[0]-.09,hi[1],division-.05]]);
  plate(b,[[12.05,4.34],[12.18,4.34],[12.24,6.00],[12.09,6.00]],2.71,2.82);
  b.part('exhaust');
  // Set the rotor behind all three louvres; the open ends reveal its rotation.
  fan([12.62,3.50,-1.89],.55,'x',3.2);
  for(const y of [3.07,3.50,3.94]){
    const lo=intake(y,serviceSide+.19), hi=intake(y,serviceInner-.23);
    panel(b,[[lo[0]-.13,y,lo[2]],[hi[0]-.13,y,hi[2]],[hi[0]-.23,y+.095,hi[2]],[lo[0]-.23,y+.095,lo[2]]]);
  }
  // Set-back crossmember and two short tow sockets under the separated chin tips.
  plate(b,[[11.68,1.65],[12.58,1.65],[13.10,2.08],[13.10,2.45],[11.68,2.45]],-2.56,2.54);
  for(const z of [-1.88,1.54]){
    const cheekZ=z-.46;
    plate(b,[[12.26,1.78],[13.01,1.78],[13.32,2.04],[13.32,2.43],[12.26,2.43]],cheekZ,z+.46);
    panel(b,[[13.33,2.04,z-.26],[13.33,2.04,z+.26],[13.33,2.28,z+.26],[13.33,2.28,z-.26]]);
  }

  b.part('cockpit',{zh:'驾驶座与球形操纵器',en:'Crew seat and spherical controller'});
  const seatZ=1.46;
  b.box({w:.84,h:.30,d:.94,at:[11.05,3.95,seatZ]});
  plate(b,[[10.40,4.12],[10.72,4.12],[10.59,4.95],[10.35,5.11],[10.21,5.00]],seatZ-.43,seatZ+.43);
  b.box({w:.26,h:.38,d:.58,at:[10.37,5.05,seatZ]});
  plate(b,[[12.16,4.14],[13.76,4.14],[13.76,4.36],[12.72,4.57],[12.16,4.38]],-.16,2.62);
  b.sphere({r:.23,lat:4,lon:8,at:[12.49,4.60,seatZ]});

  b.part('roofGear',{zh:'舱顶逃生口与登车件',en:'Escape hatch and boarding gear'});
  const wipe=(y,z)=>{const [x]=shape(y,z);return [x-.07,y,z];};
  b.poly([wipe(4.35,2.37),wipe(4.60,1.75),wipe(4.78,1.38)]);
  b.line(wipe(4.59,.98),wipe(4.95,1.80));
  b.part('frontMask');
  const belt=(y,z,d)=>[13.73+(y-2.99)*(y<2.99?1.17:.398)+d,y,z];
  const beltProfile=[[2.80,-.27],[2.80,2.45],[3.14,2.73],[4.04,2.73],[4.04,-.27]];
  const lensProfile=[[3.02,-.09],[3.02,2.33],[3.27,2.55],[3.84,2.55],[3.84,-.09]];
  const beltRear=recess(beltProfile.map(([y,z])=>belt(y,z,.19)),lensProfile.map(([y,z])=>belt(y,z,.19)),[-.105,0,0]);
  b.face(beltRear);
  // Two low work lamps, spaced independently of the upper service lights.
  b.part('roofGear');
  for(const z of [1.78,2.23]){
    const [x,y]=belt(3.49,z,.135);
    b.lathe({profile:[[.19,0],[.17,.075],[.12,.079]],axis:'x',seg:12,ribs:0,at:[x,y,z]});
  }
  for(const y of [3.27,3.52,3.71]){
    const edge=[belt(y,.10,.128),belt(y,1.32,.128)];
    panel(b,[...edge,belt(y+.055,1.32,.096),belt(y+.055,.10,.096)]);
  }
  b.box({w:1.22,h:.14,d:1.22,at:[11.34,6.55,1.12]});
  b.poly([[10.96,6.70,1.33],[10.96,6.91,1.33],[11.61,6.91,1.33],[11.61,6.70,1.33]]);
  plate(b,[[11.58,5.51],[13.26,5.51],[13.45,5.77],[13.45,6.15],[13.22,6.31],[11.58,6.31]],-2.82,-1.00);
  // Two inset lamps remain confined to the equipment shoulder.
  const lamp=(y,z)=>[13.46,y,z];
  b.part('frontMask');
  const lampBack=recess([lamp(5.74,-2.77),lamp(5.74,-1.06),lamp(6.15,-1.06),lamp(6.15,-2.77)],
    [lamp(5.79,-2.64),lamp(5.79,-1.18),lamp(6.09,-1.18),lamp(6.09,-2.64)],[-.08,0,0]);
  b.face(lampBack);
  b.part('roofGear');
  for(const z of [-2.27,-1.58]) b.circle({r:.112,axis:'x',seg:12,at:[13.47,5.94,z]});
  // Outboard service cover stands proud of the horn. Its lower forward corner
  // breaks into the diagonal guard, leaving the centre of the cheek uninterrupted.
  const shieldProfile=[[11.98,3.44],[12.66,3.41],[13.88,4.43],[13.10,5.28],[12.08,5.41]];
  plate(b,shieldProfile,-3.02,-2.93);
  b.poly(sideAt([[12.20,4.87],[12.20,5.18],[12.84,5.08]],-3.03));
  b.poly([[10.66,6.10,-2.65],[10.82,6.62,-2.65],[11.89,6.62,-2.65],[12.01,6.35,-2.65]]);
  const door=sideAt([[9.84,2.21],[11.89,2.21],[12.08,2.48],[12.08,4.04],[9.84,4.04]],2.85);
  b.poly(door,true);
  b.box({w:.39,h:.10,d:.10,at:[11.63,3.73,2.88]});
  for(const x of [10.45,11.31]) b.box({w:.085,h:1.48,d:.10,at:[x,.25,2.61]});
  for(const y of [.29,.83,1.36]) b.box({w:.94,h:.10,d:.39,at:[10.88,y,2.68]});
  b.part('cabMark',{zh:'折边识别护板',en:'Folded registration guards'});
  // A strip of bent plate wraps both front planes of the service cheek.
  // The transverse flange stays visible head-on. The returned edge reads in profile.
  const strap=[[12.47,2.66],[14.28,4.16],[14.37,4.43],[13.39,5.52],[13.19,5.60]];
  const lip=z=>strap.map(([x,y])=>[x,y,z]);
  const outer=lip(-1.12),inner=lip(-.63),returned=inner.map(([x,y,z])=>[x-.16,y,z]);
  for(const i of seq(strap.length-1)){
    panel(b,[outer[i],outer[i+1],inner[i+1],inner[i]]);
    panel(b,[inner[i],inner[i+1],returned[i+1],returned[i]]);
  }
  plate(b,[[11.83,3.27],[12.16,3.23],[12.64,3.61],[13.43,3.68],[13.72,3.97],[12.41,3.95]],2.85,2.92);
  return joints;
}


// Four transverse load stations carry the box down to the two inboard rails.
// At each station the two pipes can pass fore/aft through the same cast opening.
function cargoBolsters(b,rear,neck) {
  const stations=[-14.35,-10.20,-6.48,-2.56];
  const bolsters=()=>b.part('cargoBolsters',{zh:'承台边梁与过管斜腹',en:'Bolster girders and ported knees'});
  const saddles=()=>b.part('cargoSaddles',{zh:'隔振托座与横梁',en:'Body saddles and crossbearers'});
  for(const s of [-1,1]){
    bolsters();
    // The inboard web and the two projecting flanges show different depths
    // even in a three-quarter view. Both ends taper back into the chassis.
    plate(b,[[rear+.10,4.99],[rear+.32,4.89],[neck+.15,4.89],[neck+.68,5.09],
      [neck+.45,5.21],[rear+.16,5.21]],s*2.30,s*2.98);
    plate(b,[[rear+.07,3.47],[rear+.30,3.37],[neck+.32,3.37],[neck+.66,3.52],
      [neck+.49,3.65],[rear+.20,3.65]],s*1.86,s*2.53);
    plate(b,[[rear+.06,3.53],[rear+.18,3.49],[neck+.41,3.49],[neck+.69,3.60],
      [neck+.52,3.68],[rear+.19,3.68]],s*2.43,s*2.65);
  }
  for(const x of stations){
    saddles();
    for(const s of [-1,1]){
      b.box({w:.97,h:.12,d:.56,at:[x+.41,3.03,s*1.76]});
      b.box({w:.77,h:.12,d:.44,at:[x+.41,3.15,s*1.76]});
    }
    b.box({w:.67,h:.16,d:3.92,at:[x+.41,3.27,0]});
    b.box({w:.83,h:.105,d:4.70,at:[x+.41,3.425,0]});
    for(const s of [-1,1]){
      bolsters();
      // The toe is deeper inboard than the top shelf. Leave a real port
      // between the two webs at mid-height, including in the depth mesh.
      const slab=(y0,y1,inside0,outside0,inside1,outside1)=>{
        const ring=(y,inside,outside)=>{
          const t=(y-3.53)/(4.98-3.53), left=x+.13-.30*t, right=x+.69-.14*t;
          return [[left,y,s*inside],[right,y,s*inside],[right,y,s*outside],[left,y,s*outside]];
        };
        const base=ring(y0,inside0,outside0),top=ring(y1,inside1,outside1);
        b.face(base).face(top).poly(base,true).poly(top,true);
        for(let i=0;i<4;i++){
          const j=(i+1)%4;
          b.face([base[i],base[j],top[j],top[i]]).line(base[i],top[i]);
        }
      };
      slab(3.53,3.74,1.94,2.55,1.98,2.88);
      slab(3.74,4.32,1.98,2.46,2.08,2.46);
      slab(3.74,4.32,2.79,2.88,2.79,2.98);
      slab(4.32,4.98,2.08,2.98,2.22,3.04);
      saddles();
      b.box({w:1.04,h:.14,d:.60,at:[x+.19,4.94,s*2.78]});
      for(const dx of [-.21,.40]){
        const z=s>0 ? 3.071 : -3.111;
        b.cylinder({r:.077,h:.045,axis:'z',seg:6,ribs:0,at:[x+dx,5.01,z]});
      }
    }
  }
}

function boxBody(b) {
  const joints=[];
  const rear=-14.94, front=.15, neck=-1.72;
  const rearCap=rear+.32;
  b.part('cargo',{zh:'货厢外皮与悬挑额帽',en:'Cargo shell and cantilevered hood'});
  // These sections follow the narrow underfloor, shoulder, and crown. A
  // separate end profile lets the head project over the recessed machinery.
  function section(x,shoulder,crown,half){
    const side=[[x,3.66,2.04],[x,4.30,2.13],[x,4.62,2.27],[x,5.26,half],
      [x,6.22,half],[x,shoulder,half],[x,crown,2.47]];
    return [...side,...side.slice().reverse().map(([a,y,z])=>[a,y,-z])];
  }
  const hoodSide=[[front-1.28,3.66,2.10],[front-1.29,4.30,2.13],[front-1.13,4.62,2.36],
    [front-.82,5.26,2.52],[front+.83,6.22,2.53],[front+.83,7.02,2.52],[front-.08,7.88,2.30]];
  const hood=[...hoodSide,...hoodSide.slice().reverse().map(([x,y,z])=>[x,y,-z])];
  const rings=[section(rear+.08,7.48,7.84,2.73),section(rearCap,7.72,8.04,2.85),
    section(neck,7.72,8.04,2.85),hood];
  const edgeLevels=new Set([0,1,2,5,6,7,8,11,12,13]);
  const shell=()=>b.part('cargo'), cradle=()=>b.part('cargoFrame',{zh:'内收厢底与下裙',en:'Recessed cargo base and skirt'});
  for(let i=1;i<rings.length;i++){
    const a=rings[i-1], c=rings[i];
    for(const [j,p] of a.entries()){
      const k=(j+1)%a.length;
      const underfloor=j<3 || j>=10;
      if(underfloor || (i===3 && (j===3 || j===9))) cradle(); else shell();
      b.face([p,a[k],c[k],c[j]]);
      if(edgeLevels.has(j) || i===3) b.line(p,c[j]);
    }
  }
  for(const rim of [rings[1],rings[2]]){shell();b.poly(rim,true);}
  // Close the fixed front wall in horizontal bands. The angled chin and
  // vertical end are separate faces, leaving no coplanar false bulkhead.
  for(let j=0;j<6;j++){
    if(j<5) cradle(); else shell();
    panel(b,[hood[j],hood[j+1],hood[12-j],hood[13-j]]);
  }
  // Roof cover joints do not cross the main side skin.
  shell();
  for(const x of [-10.05,-5.10]) for(const dx of [-.048,.048]){
    b.poly([[x+dx,7.77,-2.82],[x+dx,8.053,-2.47],[x+dx,8.053,2.47],[x+dx,7.77,2.82]]);
  }

  cargoBolsters(b,rear,neck);
  cradle();
  for(const s of [-1,1]){
    const near=(x,y,z)=>[x,y,s*z];
    plate(b,[[rear+.11,7.44],[neck,7.44],[neck,7.74],[rearCap,7.74]],s*2.83,s*2.95);
    plate(b,[[rear+.04,3.59],[rear+.36,3.59],[rear+.36,7.49],[rear+.04,7.49]],s*2.76,s*2.91);
    for(const x of [-9.96,-5.04]) b.line(near(x,5.28,2.858),near(x,7.43,2.858));
    // One flush louvred outlet, clustered near the nose as in the light
    // cargo-box study. Leave the long centre panel clear.
    const vent=(x,y,z=2.870)=>near(x,y,z);
    panel(b,[vent(-4.71,6.90),vent(-2.76,6.90),vent(-2.76,7.25),vent(-4.71,7.25)]);
    for(const y of [6.99,7.09,7.19]) b.poly([vent(-4.60,y,2.883),vent(-2.86,y,2.883)]);
    const hatch=(x,y)=>near(x,y,2.861);
    b.poly([hatch(-14.20,5.28),hatch(-13.13,5.28),hatch(-13.13,6.22),hatch(-13.31,6.40),hatch(-14.20,6.40)],true);
    b.poly([hatch(-13.36,5.68),hatch(-13.26,5.68),hatch(-13.26,5.89)]);
    // Short rear overhang and underride bar, outside the three wheel arches.
    plate(b,[[rear+.40,3.49],[rear+1.04,3.49],[rear+.63,2.10],[rear+.43,2.10]],s*2.15,s*2.33);
    plate(b,[[rear+.04,2.02],[rear+2.08,2.47],[rear+2.08,2.63],[rear+.04,2.23]],s*2.17,s*2.34);
    // A folded nose corbel catches the hood behind the last saddle. The
    // cross-pin projects from a thick boss, seated between both cheek plates.
    b.part('cargoBolsters');
    const corbel=[[neck-.46,3.49],[neck+.17,3.44],[front-.40,4.05],
      [front-.04,4.82],[front-.29,5.60],[front-.70,5.42]];
    const eye=[[-.78,4.75],[-.62,4.69],[-.44,4.73],[-.31,4.96],[-.40,5.20],[-.58,5.04]];
    const rim=(profile,z)=>profile.map(([x,y])=>near(x,y,z));
    const wall=rim(corbel,2.27),back=rim(corbel,1.82),mouth=rim(eye,2.27),bore=rim(eye,1.82);
    for(const loop of [wall,back,mouth,bore]) b.poly(loop,true);
    for(let i=0;i<wall.length;i++){
      const j=(i+1)%wall.length;
      b.face([wall[i],wall[j],mouth[j],mouth[i]]).face([back[i],back[j],bore[j],bore[i]]);
      b.face([wall[i],wall[j],back[j],back[i]]).face([mouth[i],mouth[j],bore[j],bore[i]]);
      b.line(wall[i],back[i]).line(mouth[i],bore[i]);
    }
    plate(b,[[neck-.58,3.49],[neck+.11,3.39],[front-.34,4.01],[front-.38,4.17],
      [neck+.11,3.60]],s*1.76,s*2.35);
    b.part('cargoSaddles');
    const hub=[front-.92,4.22,0];
    b.lathe({axis:'z',seg:12,ribs:3,profile:[[.40,s*2.24],[.40,s*2.31],[.30,s*2.39],[.22,s*2.40]],at:hub});
    panel(b,seq(8).map(i=>[hub[0]+.22*Math.cos(i*tau/8),hub[1]+.22*Math.sin(i*tau/8),s*2.40]));
    cradle();
    b.poly([near(front+.835,6.41,.25),near(front+.835,6.41,1.90),near(front+.835,6.80,2.10)]);
  }
  b.part('cargoSaddles');
  b.cylinder({axis:'z',r:.27,h:3.72,seg:12,ribs:3,at:[front-.92,4.22,-1.86]});
  cradle();
  b.box({w:.24,h:.24,d:5.10,at:[rear+.03,2.01,0]});
  // A true portal: inner sill, loading runners, and bulkhead remain visible
  // through open doors. Only the forward end of the payload volume is sealed.
  const floorY=3.92, bulkhead=neck-.22, innerWidth=2.53;
  panel(b,[[rear-.12,floorY,-innerWidth],[bulkhead,floorY,-innerWidth],[bulkhead,floorY,innerWidth],[rear-.12,floorY,innerWidth]]);
  panel(b,[[bulkhead,floorY,-innerWidth],[bulkhead,7.62,-innerWidth],[bulkhead,7.62,innerWidth],[bulkhead,floorY,innerWidth]]);
  for(const s of [-1,1]){
    for(const z of [.83,1.96]) b.box({w:bulkhead-rear-.22,h:.055,d:.12,at:[(rear+bulkhead)/2+.05,floorY+.008,s*z]});
    for(const x of [-11.35,-7.60,-3.88]){
      b.poly([[x,floorY+.02,s*2.31],[x,4.67,s*2.78],[x,7.40,s*2.78],[x,7.79,s*2.40]]);
    }
    const jamb=(x,y,z)=>[rear+x,y,s*z];
    panel(b,[jamb(-.09,3.90,2.52),jamb(-.09,7.44,2.52),jamb(.30,7.59,2.78),jamb(.30,4.60,2.78)]);
  }
  b.box({w:.33,h:.26,d:5.60,at:[rear-.01,3.63,0]});
  b.box({w:.34,h:.28,d:5.60,at:[rear-.01,7.47,0]});
  for(const s of [-1,1]){
    b.box({w:.27,h:3.75,d:.20,at:[rear-.02,3.76,s*2.68]});
    // Separate fixed knuckles and rod keepers from swinging straps and cams.
    const hinge=[rear-.22,4.05,s*2.63], rod=[rear-.22,4.02,s*.53];
    for(const y of [4.39,6.68]) b.cylinder({at:[hinge[0],y,hinge[2]],r:.092,h:.35,seg:9,ribs:2});
    for(const y of [3.79,7.48]) b.box({w:.22,h:.18,d:.34,at:[rear-.16,y,s*.53]});
    b.part('doors',{zh:'尾门与铰链',en:'Rear doors and hinges'});
    let latch;
    const leaf=b.group(()=>{
      const r=(x,y,z)=>[rear+x,y,s*z];
      const outline=[[.052,3.94],[2.51,3.94],[2.57,4.02],[2.57,7.28],[2.36,7.46],[.052,7.46]];
      const skin=outline.map(([z,y])=>r(-.12,y,z)),inner=outline.map(([z,y])=>r(-.01,y,z));
      panel(b,skin);panel(b,inner);
      for(let i=0;i<skin.length;i++){
        const k=(i+1)%skin.length;
        b.face([skin[i],skin[k],inner[k],inner[i]]).line(skin[i],inner[i]);
      }
      b.poly([r(-.132,4.17,.21),r(-.132,4.17,2.22),r(-.132,4.32,2.37),r(-.132,7.00,2.37),r(-.132,7.20,2.14),r(-.132,7.20,.21)],true);
      for(const y of [4.51,6.80]){
        panel(b,[r(-.22,y,2.62),r(-.22,y+.14,2.62),r(-.145,y+.20,2.12),r(-.145,y+.04,2.12)]);
      }
      for(const y of [4.16,5.47,7.10]) b.box({w:.20,h:.12,d:.28,at:[rear-.18,y,s*.53]});
      b.part('latches',{zh:'双锁杆与偏心锁舌',en:'Cam-lock rods and handles'});
      latch=b.group(()=>{
        b.cylinder({r:.060,h:3.51,seg:8,ribs:2,at:[rod[0],3.94,rod[2]]});
        for(const y of [3.95,7.34]){
          panel(b,[r(-.22,y,.49),r(-.31,y,.59),r(-.30,y+.075,.79),r(-.20,y+.10,.65)]);
        }
        b.poly([r(-.22,5.48,.53),r(-.35,5.34,.77),r(-.35,5.34,1.17)]);
        b.box({w:.075,h:.085,d:.31,at:[rear-.35,5.30,s*1.06]});
      });
    });
    joints.push({vertices:leaf,kind:'swing',axis:'y',pivot:hinge,amount:s*102,period:9,profile:'cargoDoor'},
      {vertices:latch,kind:'swing',axis:'y',pivot:rod,amount:-s*68,period:9,profile:'cargoLatch'});
    cradle();
  }
  return joints;
}

export function carrier() {
  const b=geo.builder('carrier',{zh:'箱式运载车',en:'Box Transporter'});
  const axles=[8.38,4.75,-3.25,-6.96,-10.71];
  runningGear(b,axles);
  const joints=wheelsAndBench(b,axles);
  joints.push(...tractorBody(b));
  for(const joint of boxBody(b)) joints.push({...joint,station:'vehicle'});
  buildCarrierService(b,axles.slice(2));
  const model=b.done();
  model.study={drawing:'surface',drive:'驻车 · 后门联试',fixture:'bench',
    contactAxles:axles,
    bayLight:{casters:['cargo','cargoFrame','cargoBolsters','cargoSaddles','guards'],
      receivers:['cargoFrame','cargoBolsters','cargoSaddles','cargoEquipment','cargoPipes','cargoFittings']},
    checkpoints:[{label:'门锁闭合',seconds:0},{label:'锁杆释放',seconds:1.26},{label:'双门全开',seconds:4.65}],
    note:'厢底正侧可看轮胎和阀箱的间隙，斜侧可沿两根主管找到腹板上的通孔。驻车时锁杆先于后门动作，轮组旋转另在台架检视。',
    materials:{chassis:'fleetIron',coupling:'joint',guards:'fleetIron',wheels:'wheelRubber',hubs:'wheelHub',bench:'frame',power:'fleetIron',
      exhaust:'graphite',cab:'fleetShell',cabMark:'safetyOrange',frontMask:'fleetIron',glazing:'cabGlass',cockpit:'fleetIron',roofGear:'steel',
      cargo:'fleetShell',cargoFrame:'fleetIron',cargoBolsters:'bolsterSteel',cargoSaddles:'wheelHub',
      cargoEquipment:'serviceHousing',cargoPipes:'serviceTube',cargoFittings:'serviceUnion',doors:'fleetShell',latches:'joint'},joints};
  return model;
}
