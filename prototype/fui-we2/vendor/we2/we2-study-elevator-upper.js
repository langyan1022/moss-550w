import {addCargoLanding,addSlidingCargoRails} from './we2-study-elevator-cart.js';

// Both mating halves are drawn in car 04's local axes at the orbital stop.
// The gangway projects towards -X, away from the next car on the +Z side.
export const upperDockFit={
  height:37.7, sillY:-.36, sillX:-2.10, doorCentreZ:.36,
  pinY:.12, pinZ:[-.42,1.14], socketMouth:-2.28, socketBack:-1.99,
  pinHome:-2.72, pinReach:.70, bridgeHome:-3.17, bridgeReach:1.07,
  gauge:[-2.569,.45,1.70],pinWitness:[-.23,.217,1.14],
  bridgeWitness:[-.065,-.36,.36],doorWitness:[-1.982,.20,.817]
};

const box=(b,at,w,h,d)=>b.box({at,w,h,d});
const pinAxis=(b,x,y,z,profile,seg=12)=>b.lathe({at:[x,y,z],axis:'x',profile,seg,ribs:4});

// The wheel plane stays behind the vehicle. Only the outboard face opens:
// the liner inside this vestibule can actually be seen between the leaves.
export function addUpperCabinBody(b,travel,materials) {
  const body='cabin4',glass='cabin4Glass',mark='cabin4Mark';
  const fit=upperDockFit, cz=fit.doorCentreZ;
  b.part(body);
  box(b,[0,-.36,-.54],3.61,.97,.11);
  box(b,[1.83,-.36,.38],.14,.97,1.77);
  box(b,[0,-.36,1.33],3.58,.31,.12);
  box(b,[0,.49,1.33],3.56,.12,.12);
  for(const x of [-1.74,-1.17,-.52,.15,.80,1.46])
    box(b,[x,-.05,1.33],.085,.54,.12);
  b.part(glass,{zh:'四号 · 舷窗',en:'Car 04 / glazing'});
  box(b,[0,-.045,1.302],3.47,.54,.032);
  b.part(body);
  for(const sign of [-1,1]) {
    const z=cz+sign*.702;
    // Two cheeks leave a slot along each door's sliding axis.
    box(b,[-1.958,-.36,z],.042,.99,.495);
    box(b,[-1.848,-.36,z],.050,.99,.495);
  }
  const liner='cabin4Vestibule';
  b.part(liner,{zh:'四号 · 凹入门廊与踏步',en:'Car 04 / recessed vestibule'});
  materials[liner]='fleetIron'; travel.parts.push(liner);
  for(const sign of [-1,1]) {
    box(b,[-1.697,-.36,cz+sign*.479],.32,.92,.040);
  }
  box(b,[-1.68,.595,cz],.58,.067,.96);
  // The freight aisle extends beyond the parked cart and both wheel tracks.
  // All the tread grooves in this area are flush with the continuous floor.
  const bulkhead=.11;
  box(b,[bulkhead+.035,-.36,cz],.07,.95,.99);
  b.poly([[bulkhead-.001,-.31,cz-.33],[bulkhead-.001,.44,cz-.33],[bulkhead-.001,.53,cz-.23],
    [bulkhead-.001,.53,cz+.31],[bulkhead-.001,-.31,cz+.31]],true);
  b.part(mark,{zh:'四号 · 舷侧色带与轮位标',en:'Car 04 / livery and wheel marks'});
  for(const z of [-.28,.23]) {
    box(b,[bulkhead-.025,.03,cz+z],.047,.026,.030);
    box(b,[bulkhead-.025,.19,cz+z],.047,.026,.030);
    box(b,[bulkhead-.052,.035,cz+z],.025,.167,.025);
  }
  b.part(liner);
  for(const x of [-1.96,-1.82,-1.68,-1.54]) b.line([x,-.3597,cz-.376],[x,-.3597,cz+.376]);
  for(const side of [-1,1]) b.line([-.18,-.3597,cz+side*.374],[-1.55,-.3597,cz+side*.374]);
  const leafId='cabin4Doors';
  b.part(leafId,{zh:'四号 · 外舷双扇舱门',en:'Car 04 / sliding doors'});
  travel.parts.push(leafId);
  materials[leafId]='liftHull';
  const leaves=[];
  for(const side of [-1,1]) {
    const z=cz+side*.226;
    const vertices=b.group(()=>{
      b.part(leafId);
      box(b,[-1.905,-.359,z],.047,.949,.449);
      b.part(glass);
      box(b,[-1.931,.055,z],.008,.38,.268);
      b.part(mark,{zh:'四号 · 舷侧色带与轮位标',en:'Car 04 / livery and wheel marks'});
      box(b,[-1.934,-.183,z],.009,.064,.32);
    });
    leaves.push({vertices,kind:'slide',axis:'z',amount:side*.457});
  }
  const sockets='cabin4Sockets';
  b.part(sockets,{zh:'四号 · 锁销承窝与对位线',en:'Car 04 / pin receivers and sill index'});
  travel.parts.push(sockets);
  materials[sockets]='serviceUnion';
  for(const z of fit.pinZ) {
    box(b,[-1.962,-.095,z],.077,.43,.43);
    // The socket is an annulus with a conical lead-in and a blind back stop.
    pinAxis(b,fit.socketMouth,fit.pinY,z,[[.162,0],[.205,0],[.215,.035],[.20,.066],
      [.16,.095],[.16,.285],[.109,.285],[.109,.067],[.162,0]]);
    for(const dz of [-.155,.155]) box(b,[-2.008,-.04,z+dz],.02,.051,.044);
  }
  b.part(mark);
  const tooth=[[-2.568,.45,1.625],[-2.568,.54,1.400],[-2.568,.36,1.400]];
  box(b,[-2.22,.413,1.325],.705,.067,.056);
  box(b,[-2.541,.415,1.371],.055,.064,.114);
  b.face(tooth).poly(tooth,true);
  return leaves;
}

export function addUpperStation(b,centre,travel) {
  const fit=upperDockFit, cz=fit.doorCentreZ,fy=fit.sillY;
  b.push({t:[centre[0],fit.height,centre[1]]});
  b.part('upper4Dock',{zh:'四号上站 · 悬挂廊台与对位尺',en:'Berth 04 / suspended gallery and level gauge'});
  // The two suspension stays sit beyond the moving shell's outboard edge.
  // Their upper arms join the fixed orbital ring above the travelling roof.
  for(const z of [-1.25,2.55]){
    const hx=-4.83;
    box(b,[hx,fy-.23,z],.36,.22,.36);
    box(b,[hx,fy-.01,z],.15,4.62,.16);
    const gx=centre[0]+hx,gz=centre[1]+z,k=7.44/Math.hypot(gx,gz);
    b.truss({from:[hx,4.10,z],to:[gx*k-centre[0],4.10,gz*k-centre[1]],w:.23,bays:5});
    box(b,[hx-.10,3.92,z],.36,.36,.25);
    const rim=cz+Math.sign(z-cz)*.78;
    b.truss({from:[hx,1.40,z],to:[-3.76,fy-.18,rim],w:.115,bays:2});
  }
  box(b,[-4.83,fy-.24,.65],.27,.16,4.05);
  b.truss({from:[-4.83,4.10,-1.25],to:[-4.83,4.10,2.55],w:.19,bays:3});
  box(b,[-4.42,fy-.27,cz],1.48,.23,1.70);
  box(b,[-3.95,fy-.22,cz],1.40,.15,1.54);
  for(const side of [-1,1]){
    const z=cz+side*.73;
    box(b,[-3.78,fy-.27,z],1.65,.15,.13);
    for(const x of [-4.78,-4.29,-3.82]) box(b,[x,fy-.04,z],.08,.99,.07);
    box(b,[-4.29,fy+.90,z],1.06,.065,.08);
    box(b,[-4.29,fy+.46,z],1.04,.048,.06);
  }
  // Indicator teeth in this stationary strip and the moving bronze index
  // share a face plane as well as Y=.45. The open transverse gap separates
  // them throughout the vertical sweep, even at the matching height.
  box(b,[-2.514,-1.12,1.831],.088,1.98,.325);
  b.part('upper4Scale',{zh:'四号上站 · 平层零位尺',en:'Berth 04 / levelling datum'});
  for(let i=-6;i<=2;i++){
    const y=.45+i*.18, length=i===0?.29:i%2===0?.21:.112;
    box(b,[-2.562,y-.011,1.681+length/2],.012,.022,length);
  }
  b.part('upper4Dock');
  b.truss({from:[-2.51,-.96,1.83],to:[-3.82,fy-.17,1.09],w:.09,bays:2});
  b.part('upper4Saddles',{zh:'四号上站 · 锁销导筒与支座',en:'Berth 04 / locking cylinders'});
  for(const z of fit.pinZ){
    box(b,[-3.24,fy-.18,z],1.14,.14,.32);
    for(const x of [-3.52,-3.03]) box(b,[x,fy-.06,z],.16,.44,.29);
    pinAxis(b,-3.63,fit.pinY,z,[[.16,0],[.21,.08],[.19,.14],[.19,.68],[.205,.71],
      [.205,.80],[.131,.80],[.131,.74],[.131,.04],[.16,0]]);
    box(b,[-3.55,fy-.15,z],.35,.13,.41);
  }
  b.part('upper4Pins',{zh:'四号上站 · 双锁销',en:'Berth 04 / twin locking bolts'});
  for(const z of fit.pinZ){
    pinAxis(b,fit.pinHome,fit.pinY,z,[[.09,-1.11],[.125,-1.10],[.125,-.34],[.098,-.31],
      [.098,-.09],[.058,0],[0,0]]);
    // A short exposed collar marks the rod's travel between its bearings.
    b.circle({at:[fit.pinHome-.20,fit.pinY,z],r:.101,axis:'x',seg:12});
  }
  b.part('upper4Bridge',{zh:'四号上站 · 伸缩桥板与门槛',en:'Berth 04 / sliding transfer deck'});
  const lip=fit.bridgeHome, tail=lip-1.69;
  box(b,[(lip+tail)/2,fy-.13,cz],lip-tail,.103,1.11);
  box(b,[lip-.08,fy-.030,cz],.16,.030,.98);
  for(const side of [-1,1]){
    const z=cz+side*.53;
    box(b,[(lip+tail)/2,fy-.065,z],lip-tail,.13,.077);
    for(const x of [lip-.15,lip-.67,tail+.09]) box(b,[x,fy+.064,z],.05,.565,.053);
    box(b,[(lip+tail)/2,fy+.604,z],lip-tail-.12,.05,.055);
  }
  for(let i=0;i<8;i++) b.line([lip-.15-i*.18,fy-.024,cz-.44],[lip-.15-i*.18,fy-.024,cz+.44]);
  addSlidingCargoRails(b,lip,fy,cz);
  addCargoLanding(b,fy,cz);
  b.pop();
  const slide=(part,amount,profile)=>({parts:[part],axis:'x',kind:'slide',amount,profile,period:travel.period});
  return [slide('upper4Pins',fit.pinReach,'upperLock'),slide('upper4Bridge',fit.bridgeReach,'upperBridge')];
}
