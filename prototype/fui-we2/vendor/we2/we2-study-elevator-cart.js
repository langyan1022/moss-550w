import {upperDockCycle} from './we2-study-elevator-upper-cycle.js';

const box=(b,at,w,h,d)=>b.box({at,w,h,d});
const cartParts=['upper4Cart','upper4Load','upper4Tyres','upper4Hubs','upper4CartTrim'];
const trackHalf=.265, halfTyre=.048;
export const cartMaterials={
  upper4Cart:'liftMachine',upper4Load:'liftJade',upper4Tyres:'wheelRubber',
  upper4Hubs:'wheelHub',upper4CartTrim:'liftAmber',upper4CargoBay:'liftMachine',
  upper4BayMarks:'ceramic'
};

// The wheel inspection looks through the open side of a longitudinal cut.
// Its plane is just outside the near hub cap; both running strips and the
// entire freight cart are on the retained (-Z) side.
export function freightSection(parts,routeZ) {
  const rig=parts.map(p=>p.id).filter(id=>id.startsWith('cabin4')||id.startsWith('upper4'));
  const cut=rig.filter(id=>!cartParts.includes(id));
  return {normal:[0,0,1],offset:routeZ+.36+.355,worldSpace:true,parts:cut,context:rig};
}

// A short raised land on each tyre touches the deck. Chamfers take the
// shoulders away from the rail, and a unique bright index rotates with the hub.
function wheel(b,x,z,side,radius) {
  const z0=z+side*halfTyre;
  const polar=(r,a,depth)=>[x+r*Math.cos(a),radius+r*Math.sin(a),z+side*depth];
  b.part('upper4Tyres',{zh:'货车 · 四只实心胎',en:'Freight cart / solid tyres'});
  b.lathe({axis:'z',at:[x,radius,z],seg:32,ribs:0,profile:[
    [.076,-halfTyre],[.125,-halfTyre],[.14,-.043],[radius,-.034],
    [radius,.034],[.14,.043],[.125,halfTyre],[.076,halfTyre],[.076,-halfTyre]
  ]});
  for(let k=0;k<14;k++) {
    const a=2*Math.PI*k/14;
    b.poly([polar(.14,a-.105,-.043),polar(radius,a,-.018),polar(radius,a+.04,.019),polar(.14,a+.115,.043)]);
  }
  b.part('upper4Hubs',{zh:'货车 · 轮毂与轴承盖',en:'Freight cart / retained hubs'});
  b.cylinder({axis:'z',at:[x,radius,z-.052],r:.077,h:.104,seg:16,ribs:0,caps:true});
  b.cylinder({axis:'z',at:[x,radius,z0+(side<0?-.012:.005)],r:.038,h:.007,seg:10,ribs:2,caps:true});
  b.part('upper4CartTrim',{zh:'货车 · 防撞角与轮标',en:'Freight cart / bumpers and wheel indices'});
  // A single broad shoulder dash gives the eye one unambiguous revolution.
  const dash=[polar(.084,.10,.049),polar(.125,.10,.049),polar(.125,.45,.049),polar(.084,.45,.049)];
  b.face(dash).poly(dash,true);
  const needle=[polar(.034,.122,.065),polar(.068,.17,.056),polar(.068,.39,.056),polar(.034,.42,.065)];
  b.face(needle).poly(needle,true);
}

// Chamfer the crate corners, so the corner castings, lid and steel pallet
// can be picked out separately without adding a dense wire mesh.
function freightCase(b) {
  b.part('upper4Load',{zh:'货车 · 系固器材箱',en:'Freight cart / tie-down container'});
  const outline=[[-.365,-.216],[.365,-.216],[.397,-.181],[.397,.181],
    [.365,.216],[-.365,.216],[-.397,.181],[-.397,-.181]];
  const end=y=>outline.map(([x,z])=>[x,y,z]);
  const a=end(.28),c=end(.635);
  b.face(a).face(c).poly(a,true).poly(c,true);
  for(let i=0;i<a.length;i++){
    const j=(i+1)%a.length;
    b.face([a[i],a[j],c[j],c[i]]).line(a[i],c[i]);
  }
  box(b,[0,.635,0],.733,.042,.385);
  for(const z of [-.218,.218]) {
    for(const x of [-.245,0,.245]){
      const seam=[[x-.084,.350,z],[x-.056,.329,z],[x+.084,.329,z],
        [x+.084,.545,z],[x+.052,.576,z],[x-.084,.576,z]];
      b.poly(seam,true);
    }
  }
  b.part('upper4CartTrim');
  for(const x of [-.316,.316]){
    for(const z of [-.218,.218]) box(b,[x,.286,z],.028,.331,.014);
    box(b,[x,.678,0],.028,.009,.389);
  }
  b.part('upper4Cart');
  for(const x of [-.22,0,.22]) box(b,[x,.678,0],.027,.014,.280);
  for(const side of [-1,1]) {
    const z=side*.222;
    for(const x of [-.316,.316]) {
      box(b,[x,.399,z],.052,.060,.022);
      box(b,[x,.422,z+side*.013],.032,.012,.011);
    }
    // Fold-flat lifting handle: feet stay on the panel and the middle
    // grip stands proud of it, above the reinforcing stampings.
    const gripZ=side*.240;
    for(const x of [-.094,.094]) box(b,[x,.529,z],.027,.071,.040);
    b.cylinder({axis:'x',at:[-.094,.583,gripZ],r:.013,h:.188,seg:8,ribs:0});
    box(b,[side*.34,.275,0],.064,.021,.412);
  }
}

export function addFreightCart(b,route) {
  const cargo=upperDockCycle.cargo;
  const origin=[route.x+cargo.homeX,route.origin-.36,route.z+.36];
  const travel=cargo.parkX-cargo.homeX,period=upperDockCycle.period;
  const joints=[
    {parts:cartParts,kind:'slide',axis:'y',profile:'upperCargoLift',amount:upperDockCycle.top-upperDockCycle.bottom,period},
    {parts:cartParts,kind:'slide',axis:'x',profile:'upperCargoTravel',amount:travel,period}
  ];
  b.push({t:origin});
  b.part('upper4Cart',{zh:'货车 · 动力底盘与托盘',en:'Freight cart / chassis and pallet'});
  box(b,[0,.104,0],.81,.113,.376);
  box(b,[0,.216,0],.974,.058,.457);
  for(const z of [-.202,.202]) box(b,[0,.271,z],.91,.015,.046);
  for(const sign of [-1,1]){
    const x=sign*cargo.axleOffset;
    b.part('upper4Cart');
    b.cylinder({axis:'z',at:[x,cargo.radius,-trackHalf],r:.048,h:2*trackHalf,seg:8,ribs:0});
    for(const z of [-.249,.249]) {
      // The fender clears the rotating shoulder; most of the sidewall stays exposed.
      box(b,[x,.298,z],.286,.023,.120);
      box(b,[sign*.188,.158,z],.23,.065,.078);
    }
    b.part('upper4CartTrim',{zh:'货车 · 防撞角与轮标',en:'Freight cart / bumpers and wheel indices'});
    for(const z of [-.19,.19]) box(b,[sign*(cargo.halfLength-.029),.18,z],.058,.074,.085);
    for(const side of [-1,1]){
      const z=side*trackHalf;
      const vertices=b.group(()=>wheel(b,x,z,side,cargo.radius));
      joints.push({vertices,kind:'hinge',axis:'z',pivot:[origin[0]+x,origin[1]+cargo.radius,origin[2]+z],
        amount:-travel/cargo.radius*180/Math.PI,period,profile:'upperCargoTravel'});
    }
  }
  freightCase(b);
  b.pop();
  return joints;
}

// The runway is a pair of interleaved fingers at each wheel. The moving
// centre strip can withdraw between the fixed shoulders without crossing
// their surfaces. All three running lands share the cabin sill elevation.
export function addSlidingCargoRails(b,lip,fy,cz) {
  const c=upperDockCycle.cargo;
  const activeLength=-2.10-c.stationEdge;
  b.part('upper4Bridge');
  for(const side of [-1,1]){
    const z=cz+side*trackHalf;
    box(b,[lip-(activeLength+.16)/2,fy-.025,z],activeLength-.16,.025,.040);
  }
}

export function addCargoLanding(b,fy,cz) {
  const c=upperDockCycle.cargo,end=c.parkX-.80;
  b.part('upper4CargoBay',{zh:'四号上站 · 收货平台与轮道',en:'Berth 04 / receiving deck and tyre lands'});
  // This underlapping deck receives the nose of the retracted walkway.
  // The stop at the back is beyond the van's full loaded envelope.
  const fixedFront=c.stationEdge,split=-4.87;
  box(b,[(end+fixedFront)/2,fy-.24,cz],fixedFront-end,.141,1.22);
  box(b,[(end+split)/2,fy-.098,cz],split-end,.098,1.145);
  for(const side of [-1,1]){
    const z=cz+side*trackHalf;
    for(const offset of [-.0315,.0315]){
      box(b,[(split+fixedFront)/2,fy-.021,z+offset],fixedFront-split,.021,.019);
    }
    b.truss({from:[-4.81,fy-.23,cz+side*.50],to:[end+.15,fy-.23,cz+side*.50],w:.12,bays:4});
    b.truss({from:[-4.80,fy-.88,cz+side*.50],to:[end+.53,fy-.25,cz+side*.50],w:.105,bays:3});
    box(b,[-4.80,fy-.88,cz+side*.50],.17,.66,.15);
    for(const x of [end+.15,split-.13]) box(b,[x,fy,cz+side*.55],.046,.735,.046);
    box(b,[(end+split)/2,fy+.707,cz+side*.55],split-end-.24,.048,.046);
  }
  box(b,[end+.03,fy,cz],.060,.128,1.02);
  b.part('upper4BayMarks',{zh:'四号上站 · 对接白线与停位角标',en:'Berth 04 / fixed deck edge and parking marks'});
  for(const side of [-1,1]){
    box(b,[fixedFront-.032,fy-.031,cz+side*.388],.062,.030,.076);
    for(const x of [c.parkX-.596,c.parkX+.596]){
      b.poly([[x,fy+.001,cz+side*.312],[x,fy+.001,cz+side*.433],
        [x+(x<c.parkX?.115:-.115),fy+.001,cz+side*.433]]);
    }
  }
}
