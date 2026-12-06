// we2-wire-models.js — wireframe model library for The Wandering Earth II FUI.
// Unofficial film-inspired models and original engineering studies built from
// primitives in we2-wire.js. Every model: named, bilingual, split into selectable parts,
// +Y up, built bottom-up (or part-by-part for long vehicles/stations) so the construction
// draw-on reads like assembly.
// Spec and catalogue: ../references/wireframes.md
//
//   import { models, catalogue } from './we2-wire-models.js';
//   new Wire(canvas, { model: models.engine(), build: true });

import { geo } from './we2-wire.js';
import { engine, lunarEngine } from './we2-study-engines.js';
import { carrier } from './we2-study-carrier.js';
import {buildElevatorStation} from './we2-study-elevator-station.js';
import {addClimberCabin} from './we2-study-elevator-cabin.js';
import {buildPassengerBridge} from './we2-study-elevator-berth.js';
import {addUpperStation,upperDockFit} from './we2-study-elevator-upper.js';
import {addFreightCart,cartMaterials,freightSection} from './we2-study-elevator-cart.js';
import {elevatorRoutes,elevatorBoarding,elevatorCheckpoints,upperDockCycle} from './we2-study-elevator-traffic.js';
import {elevatorLanes,addElevatorBundles,addFleetLandings} from './we2-study-elevator-bundles.js';
import { lunarRadius } from './we2-study-celestial.js';
import { addNavigatorHabitat, navigatorRingSegment } from './we2-ring-cassette.js';

export { navigatorRingSegment };

const R = (n) => Array.from({ length: n }, (_, i) => i);


/* ------------------------------------------------------------------ */
/* 领航员国际空间站 · Navigator International Space Station              */
/* Long central truss spine along X, large rotating habitat ring on     */
/* spokes, smaller secondary ring, bow docking hub, solar/radiator      */
/* panel arrays, aft propulsion cluster, and dorsal antenna mast.       */
/* ------------------------------------------------------------------ */
function navigator() {
  const b = geo.builder('navigator', { zh: '领航员国际空间站', en: 'Navigator Space Station' });
  // The production boards identify rotating-ring hardware; this four-drum
  // inspection cycle supplies explicit illustrative periods and directions.
  const drums=[
    {id:'habRing',zh:'前主环',en:'Forward habitat wheel',x:2.5,r:9.4,tube:1.05,amount:360,period:30},
    {id:'secRing',zh:'后主环',en:'Aft habitat wheel',x:-1.9,r:9.35,tube:.62,amount:-360,period:30},
    {id:'forwardModuleRing',zh:'前舱环',en:'Forward module wheel',x:-7,r:5.45,tube:.58,amount:360,period:24},
    {id:'aftModuleRing',zh:'后舱环',en:'Aft module wheel',x:-10.4,r:5.45,tube:.58,amount:-360,period:24},
  ];

  b.part('spine', { zh: '中央桁架', en: 'Central Spine' });
  b.truss({ from: [-16.5, 0, 0], to: [14.5, 0, 0], w: 1.35, bays: 20 });
  b.cylinder({ r: 0.52, h: 31, seg: 12, rings: 8, ribs: 6, at: [-16.5, 0, 0], axis: 'x' });
  [-11.5, -2.0, 6.5, 12.0].forEach((x) => {
    b.cylinder({ r: 1.15, h: 0.9, seg: 16, rings: 2, ribs: 8, at: [x, 0, 0], axis: 'x' });
  });
  // Fixed bearing keepers flank each rotating wheel. Their top witness tips
  // give the moving hub marks a stationary neighbour without crossing spokes.
  for(const {x} of drums) {
    for(const side of [-1,1]) {
      b.cylinder({r:1.49,h:.19,seg:16,ribs:4,at:[x+side*1.27-.095,0,0],axis:'x'});
    }
    b.box({w:.35,h:.47,d:.25,at:[x+1.30,1.34,0]});
  }

  b.part('bowHub', { zh: '舰首对接舱', en: 'Bow Docking Hub' });
  b.lathe({
    profile: [[1.2, 0], [2.1, 0.8], [2.4, 2.2], [2.1, 3.6], [1.3, 4.6], [0.8, 5.3]],
    seg: 20,
    ribs: 10,
    at: [14.5, 0, 0],
    axis: 'x',
  });
  // Four radial shuttle docking ports on the bow node
  [0, 90, 180, 270].forEach((deg) => {
    b.push({ t: [16.7, 0, 0], r: [deg, 0, 0] })
      .cylinder({ r: 0.62, r2: 0.52, h: 1.5, seg: 12, rings: 2, ribs: 6, at: [0, 2.1, 0], axis: 'y' })
      .pop();
  });

  b.part('habRing', drums[0]);
  addNavigatorHabitat(b);
  // End elevation: six spoke bays around the bearing.
  b.cylinder({ r: 1.75, h: 2.2, seg: 20, rings: 3, ribs: 10, at: [1.4, 0, 0], axis: 'x' });
  R(6).forEach((i) => {
    const a = (i / 6) * Math.PI * 2;
    const endRadius = i === 0 ? 6.5 : 8.35;
    b.truss({
      from: [2.5, 1.75 * Math.cos(a), 1.75 * Math.sin(a)],
      to: [2.5, endRadius * Math.cos(a), endRadius * Math.sin(a)],
      w: 0.65,
      bays: 6,
    });
  });

  // The second large wheel sits behind the inspected habitat. Narrow inner
  // rims leave open space between the spokes in the end elevation.
  b.torus({R:5.6,r:.22,segU:42,segV:4,ribs:14,at:[2.5,0,0],axis:'x'});
  for(const drum of drums.slice(1)) {
    const {id,x,r:radius,tube}=drum;
    b.part(id,drum);
    b.torus({R:radius,r:tube,segU:42,segV:6,ribs:21,at:[x,0,0],axis:'x'});
    b.cylinder({r:1.5,h:1.2,seg:16,ribs:6,at:[x-.6,0,0],axis:'x'});
    for(const i of R(6)){
      const a=i*Math.PI/3;
      const spokePoint=r=>[x,r*Math.cos(a),r*Math.sin(a)];
      b.truss({from:spokePoint(1.5),to:spokePoint(radius-tube),w:radius*.052,bays:4});
    }
  }
  for(const drum of drums) {
    const {id,x,r,tube}=drum;
    b.part(id);
    // Keyed saddle at +Y. One formed triangle is legible from both axial
    // ends, with an uninterrupted joint back to that wheel's outer rail.
    const sides=[-1,1].map(s=>[
      [x+s*tube*.73,r+tube*.70,-tube*.86],
      [x+s*tube*.73,r+tube+1.05,0],
      [x+s*tube*.73,r+tube*.70,tube*.86]]);
    for(const side of sides) b.poly(side,true).face(side);
    for(const i of R(3)) {
      const j=(i+1)%3;
      b.line(sides[0][i],sides[1][i]).face([sides[0][i],sides[0][j],sides[1][j],sides[1][i]]);
    }
    // Six service cassettes sit in the webs of the smaller wheels. Each
    // stays rigidly aligned to its own spoke, with a recessed access lip.
    if(r<6) for(const sector of R(6)) {
      b.push({r:[sector*60,0,0]});
      b.box({w:1.23,h:.68,d:1.70,at:[x,r-.94,0]});
      b.box({w:1.36,h:.22,d:1.36,at:[x,r-.83,0]});
      b.pop();
    }
  }

  b.part('arrays', { zh: '太阳翼与散热阵', en: 'Solar & Radiator Arrays' });
  // Auxiliary panels stay within the silhouette of the main wheels.
  [-1, 1].forEach((side) => {
    b.truss({ from: [-13.2, 0, side * 1.1], to: [-13.2, 0, side * 4.2], w: 0.25, bays: 3 });
    b.panel({ w: 2.2, h: 2.8, nx: 3, ny: 4, at: [-13.2,.15,side*2.9], plane:'xz' });
  });
  // Forward thermal radiator wings (±Z)
  [-1, 1].forEach((side) => {
    b.line([9.5, 0, side * 1.1], [9.5, 0, side * 3.7]);
    b.panel({ w: 2.8, h: 2.4, nx: 3, ny: 4, at: [9.5, 0, side * 2.5], plane: 'xz' });
  });

  b.part('sternDrive', { zh: '推进燃料段', en: 'Propulsion Module' });
  b.lathe({
    profile: [[1.3, 0], [2.1, -1.0], [2.1, -3.2], [1.4, -4.0], [1.9, -5.2]],
    seg: 20,
    ribs: 10,
    at: [-16.5, 0, 0],
    axis: 'x',
  });
  R(4).forEach((i) => {
    const a = ((i + 0.5) / 4) * Math.PI * 2;
    b.cylinder({
      r: 0.68,
      h: 3.2,
      seg: 12,
      rings: 3,
      ribs: 6,
      at: [-19.6, 1.95 * Math.cos(a), 1.95 * Math.sin(a)],
      axis: 'x',
    });
  });

  b.part('antenna', { zh: '深空通信桅杆', en: 'Antenna Mast' });
  b.truss({ from: [11.6, 0.9, 0], to: [11.6, 7.6, 0], w: 0.42, bays: 6 });
  b.line([11.6, 7.6, 0], [11.6, 9.6, 0]);
  b.line([10.3, 8.5, 0], [12.9, 8.5, 0]);
  b.line([11.6, 8.5, -1.3], [11.6, 8.5, 1.3]);
  // High-gain parabolic dish facing forward-up
  b.push({ t: [12.4, 6.2, 0], r: [0, 0, -55] })
    .lathe({ profile: [[0.15, 0], [0.85, 0.25], [1.5, 0.72], [2.0, 1.35]], seg: 20, ribs: 10 })
    .line([0, 0, 0], [0, 1.75, 0])
    .pop();

  const model = b.done();
  model.ring = { rotor: { part: 'habRing', origin: [2.5, 0, 0], axis: [1, 0, 0] } };
  model.study = {drive:'四环相位联试',note:'环缘三角标从同一零位出发。两只主环成对反转，两只小舱环按较短周期反转。桁架、承座和对接口固定。转向与周期取演示值。',
    materials:{spine:'frame',habRing:'shell',secRing:'frame',forwardModuleRing:'surface',aftModuleRing:'joint',arrays:'surface',bowHub:'joint',sternDrive:'shell',antenna:'optic'},
    joints:drums.map(({id,x,amount,period})=>({parts:[id],kind:'spin',axis:'x',pivot:[x,0,0],amount,period}))};
  return model;
}

/* ------------------------------------------------------------------ */
// Shared dock shape for the corridor overview and dock inspection.
// The dock reference has open rectangular girder bays around flat concentric
// rings. Keeping this silhouette shared lets the overview match the close-up.
function addDockRing(b, count) {
  const step=2*Math.PI/count;
  const at=(r,a,y)=>[r*Math.cos(a),y,r*Math.sin(a)];
  for (const [radius,depth,lip] of [[6.6,.53,.19],[9.15,.47,.15],[11.1,.68,.22]]) {
    // Flanges close the top and bottom of the girder. Diagonal webs and
    // open bays are dark through the ring when seen obliquely.
    for(const y of [-depth,depth]) {
      for(const r of [radius-lip,radius+lip]) b.circle({r,seg:count,at:[0,y,0]});
    }
    for(const i of R(count)) {
      const a=i*step, c=(i+1)*step;
      for(const y of [-depth,depth])
        b.face([at(radius-lip,a,y),at(radius+lip,a,y),at(radius+lip,c,y),at(radius-lip,c,y)]);
      const post=Math.min(.045,step*.18);
      b.face([at(radius+lip,a,-depth),at(radius+lip,a+post,-depth),at(radius+lip,a+post,depth),at(radius+lip,a,depth)]);
      b.line(at(radius+lip,a,-depth),at(radius+lip,a,depth));
      const slope=i%2===0 ? 1 : -1;
      b.line(at(radius,a,slope*depth),at(radius,c,-slope*depth));
      // Alternating deck sectors leave full-width inspection wells.
      if(radius===11.1 && i%3!==2){
        const deck=[at(9.18,a+.017,depth-.1),at(10.90,a+.017,depth-.1),
          at(10.90,c-.017,depth-.1),at(9.18,c-.017,depth-.1)];
        b.face(deck).poly(deck,true);
        if(i%3===0) b.line(at(9.40,(a+c)/2,depth-.09),at(10.68,(a+c)/2,depth-.09));
      }
    }
  }
  for (const i of R(12)) {
    b.push({r:[0,30*i,0]});
    b.truss({from:[2.2,0,0],to:[11.06,0,0],w:.45,bays:4});
    b.box({w:3.0,h:.12,d:.41,at:[7.93,.53,0]});
    b.pop();
  }
}

function elevator() {
  const b=geo.builder('elevator',{zh:'太空电梯',en:'Space Elevator'});
  const lanes=elevatorLanes,routes=elevatorRoutes();
  buildElevatorStation(b,lanes.slice(0,3));
  const bundles=addElevatorBundles(b,routes);
  b.part('tether');
  // Witnesses at the same elevation sit behind the front two guide runs.
  // Their arms clear the full moving envelope of the roller cassettes.
  for(const [i,[x,z]] of lanes.slice(0,2).entries()) {
    const side=i===0?-1:1,outer=x+side*2.51,front=z-1.64;
    b.box({w:.18,h:2.5,d:.12,at:[outer,22.25,front]});
    for(const y of [22.45,24.55]) b.poly([[outer,y,front],[outer,y,z-1.99],[x+side*.92,y,z-1.99]]);
    for(const m of [-2,-1,0,1,2]) {
      const y=23.5+m*.44;
      b.line([outer,y,front-.065],[outer-side*(m===0?.87:.39),y,front-.065]);
    }
    const head=[[outer-side*1.05,23.50,front-.065],[outer-side*.75,23.73,front-.065],[outer-side*.75,23.27,front-.065]];
    b.face(head).poly(head,true);
    b.line([x+side*.92,22.45,z-1.99],[x+side*.92,2.95,z-1.99]);
    b.line([x+side*.92,22.45,z-1.99],[x+side*.92,42.15,z-1.99]);
    for(const y of [2.95,42.15]) b.line([x+side*.92,y,z-1.99],[x+side*.92,y,z-.99]);
  }
  b.part('ark',{zh:'方舟建造船坞',en:'Ark construction dock'});
  b.push({t:[0,42.2,0],s:[.67,.8,.67]});
  addDockRing(b,24);
  b.lathe({profile:[[.82,-3],[1.85,-1.5],[2.2,0],[1.6,1.65],[.82,2.3]],seg:12,ribs:6});
  b.pop();
  addFleetLandings(b);
  b.part('counterweight',{zh:'配重终端',en:'Counterweight'});
  b.lathe({profile:[[2.56,52.48],[2.79,52.80],[2.79,53.02],[2.11,53.11]],seg:12,ribs:4});
  for(const angle of [90,210,330]) {
    b.push({r:[0,-angle,0]});
    for(const offset of [-.2484,0,.2484]) b.cylinder({r:.13,h:.45,seg:8,ribs:2,at:[1.70,52.04,offset]});
    for(const [i,width] of [2.54,2.54,2.32].entries()) {
      b.box({w:1.74,h:.72,d:width,at:[1.46,53.03+i*.76,0]});
    }
    b.box({w:2.04,h:.19,d:2.51,at:[1.40,55.29,0]});
    b.pop();
  }
  const cabinJoints=routes.map(route=>route.travel),rollerJoints=[],doorJoints=[],cabinMaterials={};
  const upperJoints=addUpperStation(b,lanes[3],cabinJoints[3]);
  const bridge=buildPassengerBridge(b,[lanes[0][0],routes[0].origin,lanes[0][1]],cabinJoints[0]);
  for(const route of routes) {
    const {number,part,origin,travel}=route,[x,z]=lanes[number-1];
    b.part(part,{zh:number+'号轿厢',en:'Cabin 0'+number});
    b.push({t:[x,origin,z]});
    const cabin=addClimberCabin(b,[x,origin,z],travel);
    b.pop();
    rollerJoints.push(...cabin.rollerJoints);
    Object.assign(cabinMaterials,cabin.materials);
    for(const door of cabin.doorLeaves) doorJoints.push({...door,kind:'slide',period:travel.period,
      phase:travel.phase,dwell:travel.dwell,profile:number===4?'upperDoor':'boardingDoor'});
  }
  const cargoJoints=addFreightCart(b,{...routes[3],x:lanes[3][0],z:lanes[3][1]});
  const model=b.done();
  model.study={
    drive:'三组缆束 · 九厢联运',
    note:'九台轿厢沿三组缆束分道运行。海面一号泊位以活动廊桥接客，轨道端四号泊位从外舷锁定和接驳。',
    upperDock:{...upperDockCycle,fit:upperDockFit,cargoSection:freightSection(model.parts,lanes[3][1])},
    cabinRoutes:routes.map(({travel,...route})=>({...route,x:lanes[route.number-1][0],z:lanes[route.number-1][1]})),
    cableFilaments:bundles.filaments,boarding:elevatorBoarding,checkpoints:elevatorCheckpoints,
    materials:{anchor:'liftHull',damperDeck:'fleetIron',stationService:'liftMachine',towerPiers:'liftHull',launchBanks:'liftMachine',
      towerCables:'tetherAlloy',tether:'tetherAlloy',berthDeck:'fleetIron',stationTrim:'safetyOrange',
      boardingPier:'liftHull',boardingNose:'liftBridge',ark:'liftMachine',upperBerths:'steel',counterweight:'liftHull',
      upper4Dock:'liftHull',upper4Scale:'ceramic',upper4Saddles:'liftMachine',upper4Pins:'safetyOrange',upper4Bridge:'liftBridge',
      ...bundles.materials,...cabinMaterials,...cartMaterials},
    joints:[...cabinJoints,...rollerJoints,bridge,...upperJoints,...doorJoints,...cargoJoints]
  };
  return model;
}

// SIGNE and TX identify this concentric structure as the construction dock
// for the Ark. The service trolley is an interpretive operating detail.
function ark() {
  const b=geo.builder('ark',{zh:'方舟空间站建造船坞',en:'Ark Station Construction Dock'});
  b.part('tetherCore',{zh:'贯通缆束',en:'Through-cables'});
  for (const i of R(3)) {
    b.push({r:[0,120*i,0]});
    for (const z of [-.35,0,.35]) {
      b.line([2.65,-13.20,z],[2.65,9.9,z]);
    }
    b.pop();
  }
  b.part('hub',{zh:'船坞中央支座',en:'Dock hub'});
  b.lathe({profile:[[.78,-10.55],[1.30,-9.72],[1.48,-4.22],[2.48,-2.25],[2.60,.15],[2.20,1.05],[1.47,2.40]],seg:18,ribs:9});
  for(const y of [-8.1,-6.25,-4.57,-1.15]) b.circle({r:y<-4?1.56:2.66,seg:18,at:[0,y,0]});
  for (const i of R(3)) {
    b.push({r:[0,120*i,0]});
    // The cable bundle has daylight all the way through its guide tower.
    // Fit crossheads around the vertical run, with no cap across the slot.
    for(const side of [-1,1]) {
      b.box({w:.95,h:5.60,d:.16,at:[2.62,.18,side*.71]});
      b.box({w:.15,h:5.60,d:.96,at:[2.62+side*.40,.18,0]});
    }
    for(const y of [.3,2.1,3.88,5.64]) {
      for(const side of [-1,1]) {
        b.box({w:1.16,h:.18,d:.2,at:[2.62,y,side*.75]});
        b.box({w:.2,h:.18,d:1.32,at:[2.62+side*.50,y,0]});
      }
    }
    b.truss({from:[2.72,-9.8,0],to:[2.72,-.38,0],w:.67,bays:5});
    b.truss({from:[2.62,3.35,0],to:[4.3,.26,0],w:.43,bays:3});
    b.pop();
  }
  b.part('wheel',{zh:'固定同心环架',en:'Fixed dock girders'});
  addDockRing(b,36);
  b.part('cabinPort',{zh:'轿厢接收架',en:'Cabin receiving frames'});
  for (const i of R(3)) {
    b.push({r:[0,120*i,0]});
    b.box({w:2.0,h:.22,d:1.56,at:[2.40,-8.82,0]});
    for (const side of [-1,1]) b.box({w:.26,h:1.15,d:1.84,at:[2.40+side*.97,-8.60,0]});
    b.pop();
  }
  b.part('dockArms',{zh:'外伸作业栈桥',en:'Service gantries'});
  // The nearest berth keeps its twin longitudinal rails exposed in close-up.
  for (const degree of [45,135,225,315]) {
    b.push({r:[0,-degree,0]});
    for(const side of [-1,1]) {
      const z=side*.54;
      b.box({w:14.35,h:.15,d:.16,at:[9.18,-2.66,z]});
      b.box({w:14.35,h:.13,d:.16,at:[9.18,-3.53,z]});
      for(const bay of R(8)) {
        const x=2+bay*1.79, y=bay%2 ? -2.65 : -3.4;
        b.line([x,-3.48,z],[x,-2.64,z]);
        b.line([x,y,z],[x+1.79,y===-2.65 ? -3.4 : -2.65,z]);
        if(side===1) b.box({w:.16,h:.11,d:1.28,at:[x,-2.73,0]});
      }
    }
    b.truss({from:[2.65,-5.0,0],to:[9.0,-2.92,0],w:.39,bays:4});
    for (const z of [-.54,.54]) {
      b.box({w:5.15,h:.13,d:.14,at:[13.74,-2.52,z]});
    }
    b.box({w:.28,h:.56,d:1.47,at:[16.27,-2.65,0]});
    b.pop();
  }
  b.part('radiators',{zh:'外缘设备平台',en:'Equipment platforms'});
  for (const degree of [15,75,165,255,345]) {
    b.push({r:[0,-degree,0]});
    b.panel({w:2.90,h:1.05,nx:3,ny:1,at:[11.47,.29,0],plane:'xz'});
    b.line([10.24,-.30,0],[12.78,.28,0]);
    b.pop();
  }
  b.part('testSocket',{zh:'栈桥端部校验座（推演）',en:'Berth-end proving socket'});
  b.push({r:[0,-135,0]});
  // A fixed test socket on the outside of the berth. Twin cheek plates
  // straddle the trolley envelope and support the receiving bell.
  for(const z of [-1.00,1.00]) {
    b.box({w:1.32,h:.20,d:.32,at:[16.06,-2.57,z]});
    b.box({w:.30,h:1.67,d:.21,at:[16.49,-2.37,z]});
    b.poly([[15.47,-2.37,z],[16.49,-.80,z],[16.49,-2.37,z]],true);
    b.line([15.60,-2.52,z],[15.60,-2.52,Math.sign(z)*.54]);
  }
  b.box({w:.38,h:.20,d:2.12,at:[16.48,-.80,0]});
  const socketX=16.10;
  const socketProfile=[[.32,.56],[.44,.46],[.46,.31],[.51,.09],[.49,-.12],[.41,-.12],[.28,.02],[.24,.32],[.24,.48]];
  b.lathe({axis:'x',at:[socketX,-1.22,0],seg:16,ribs:4,profile:socketProfile});
  const socketBase=socketProfile[socketProfile.length-1];
  for(const [radius,depth] of [socketBase,socketProfile[0]]) {
    const x=socketX+depth;
    b.face(R(16).map(i=>[x,-1.22+radius*Math.cos(i*Math.PI/8),radius*Math.sin(i*Math.PI/8)]));
  }
  for(const z of [-.72,.72]) b.line([16.47,-.77,z],[16.10,-1.22,Math.sign(z)*.49]);
  // A rail scale has a longer cut at the position of the socket mouth.
  b.box({w:3.75,h:.13,d:.13,at:[14.82,-2.60,1.00]});
  for(const j of R(11)) {
    const x=13.19+j*.31;
    b.line([x,-2.46,.96],[x,-2.46,j%5===0?1.30:1.13]);
  }
  for(const x of [13.22,15.23]) b.line([x,-2.59,.54],[x,-2.59,1]);
  b.pop();
  b.part('shuttle',{zh:'轨上检修滑台（推演）',en:'Service trolley study'});
  const wheelJoints=[];
  b.push({r:[0,-135,0]});
  for (const z of [-.54,.54]) {
    b.box({w:1.48,h:.16,d:.23,at:[13.91,-2.15,z]});
    for (const x of [13.32,14.50]) {
      const vertices=b.group(()=>{
        b.cylinder({r:.145,h:.23,axis:'z',seg:12,ribs:3,at:[x,-2.245,z-.115]});
        b.line([x,-2.245,z+.116],[x+.101,-2.172,z+.116]);
      });
      // A wheel marking travels exactly one circumference per turn.
      wheelJoints.push({vertices,kind:'hinge',
        pivot:[-(x+z)*Math.SQRT1_2,-2.245,(x-z)*Math.SQRT1_2],
        axis:[-Math.SQRT1_2,0,-Math.SQRT1_2],amount:-1.31/.145*180/Math.PI,period:7.2});
      b.line([x-.14,-2.06,z],[x,-2.23,z]).line([x,-2.23,z],[x+.14,-2.06,z]);
    }
  }
  b.box({w:1.82,h:.22,d:1.58,at:[13.91,-2.01,0]});
  b.box({w:.74,h:.34,d:1.04,at:[14.30,-1.79,0]});
  b.panel({w:.47,h:.19,nx:3,ny:1,at:[14.3,-1.60,.526],plane:'xy'});
  // A stepped gauge head is coaxial to the receiving bell at every pose.
  // Its nose enters the mouth at outer travel; the broad shoulder stops
  // outside. This is a tooling study rather than an in-film mechanism.
  b.box({w:.48,h:.37,d:.44,at:[14.02,-1.45,0]});
  const noseX=14.04;
  const noseProfile=[[.34,-.45],[.39,-.33],[.39,.10],[.32,.17],[.32,.50],[.26,.55],[.24,.66],[.18,.81],[.13,1.08],[.06,1.12]];
  b.lathe({axis:'x',at:[noseX,-1.22,0],seg:14,ribs:3,profile:noseProfile});
  b.circle({r:.34,axis:'x',seg:14,at:[14.36,-1.22,0]});
  b.poly([[13.66,-1.22,-.22],[13.45,-1.23,-.33],[13.37,-1.54,-.41],[13.38,-1.77,-.41]]);
  for (const z of [-.55,.55]) {
    b.line([13.15,-1.79,z],[13.15,-1.37,z]).line([13.15,-1.37,z],[13.70,-1.37,z]);
    b.line([13.70,-1.37,z],[13.70,-1.79,z]);
  }
  b.pop();
  const model=b.done();
  const carriageDrive={parts:['shuttle'],kind:'slide',axis:[-Math.SQRT1_2,0,Math.SQRT1_2],amount:1.31,period:7.2};
  const mouth=socketX+Math.min(...socketProfile.map(p=>p[1]));
  const tip=noseX+noseProfile[noseProfile.length-1][1];
  const entryTime=Math.asin((mouth-tip)/carriageDrive.amount)*carriageDrive.period/(2*Math.PI);
  model.study={
    drive:'检修滑台端座对接',
    note:'滑台四轮沿双轨往返；外端分级量头进入固定喇叭座，粗肩留在口外。检修台、校验端座和行程为演示推演。',
    axialGauge:{part:'shuttle',mouth,floor:socketX+socketBase[1],tip},
    checkpoints:[{seconds:5.4,label:'量头退回'},
      {seconds:entryTime,label:'量头过口'},
      {seconds:1.8,label:'量头入座'}],
    materials:{tetherCore:'frame',hub:'shell',wheel:'frame',cabinPort:'shell',dockArms:'frame',radiators:'surface',testSocket:'surface',shuttle:'joint'},
    joints:[carriageDrive,...wheelJoints]
  };
  return model;
}

/* ------------------------------------------------------------------ */
/* MOSS 悬挂终端 · 550W overhead terminal, front toward +Z.               */
/* Proportions follow the WE2 prop front view and G!Film Studio rail CAD. */
/* ------------------------------------------------------------------ */
function quantum550w() {
  const b = geo.builder('quantum550w', {zh:'MOSS 悬挂终端', en:'MOSS Overhead Terminal'});
  const materials = {};
  function part(id, zh, en, material) {
    b.part(id, {zh, en});
    materials[id] = material;
  }
  // Layered cut plates. The face centre allows stepped, star-shaped panel outlines
  // to keep their re-entrant corners without drawing tessellation on the paint.
  function plate(outline, low, high, plane='xy', edge=true) {
    const place = (u,v,depth) => plane==='xy' ? [u,v,depth] : plane==='yz' ? [depth,v,u] : [u,depth,v];
    const a=outline.map(([u,v])=>place(u,v,low));
    const c=outline.map(([u,v])=>place(u,v,high));
    const centre=(points)=>points.reduce((sum,p)=>sum.map((v,i)=>v+p[i]/points.length),[0,0,0]);
    const ac=centre(a), cc=centre(c);
    for(let i=0;i<a.length;i++) {
      const next=(i+1)%a.length;
      b.face([ac,a[next],a[i]]).face([cc,c[i],c[next]]).face([a[i],a[next],c[next],c[i]]);
      if(edge) b.line(a[i],c[i]);
    }
    if(edge) b.poly(a,true).poly(c,true);
  }
  const bevel=(x0,y0,x1,y1,k) => [[x0+k,y0],[x1-k,y0],[x1,y0+k],[x1,y1-k],
    [x1-k,y1],[x0+k,y1],[x0,y1-k],[x0,y0+k]];
  function puck(x,y,z,r,z1,edges=true) {
    const segments=r<.12 ? 8 : r<.23 ? 20 : 32;
    const ring=R(segments).map(i=>[x+r*Math.cos(i*2*Math.PI/segments),y+r*Math.sin(i*2*Math.PI/segments)]);
    plate(ring,z,z1,'xy',false);
    if(edges) b.poly(ring.map(([u,v])=>[u,v,z1]),true);
  }
  function ink(path,plane,at,ox,oy,size) {
    const point=(u,v)=>plane==='xy' ? [ox+size*u,oy+size*v,at] : [at,oy+size*v,ox+size*u];
    for(let i=1;i<path.length;i++) {
      const [u,v]=path[i-1], [x,y]=path[i], length=Math.hypot(x-u,y-v);
      const dx=(y-v)*.052/length, dy=(u-x)*.052/length;
      b.face([point(u-dx,v-dy),point(x-dx,y-dy),point(x+dx,y+dy),point(u+dx,v+dy)]);
    }
  }
  const letters={
    '5':[[[.69,1],[0,1],[0,.54],[.48,.54],[.66,.43],[.66,.14],[.52,0],[0,0]]],
    '0':[[[.14,0],[.51,0],[.67,.17],[.67,.84],[.52,1],[.14,1],[0,.83],[0,.16],[.14,0]]],
    'H':[[[0,0],[0,1]],[[.64,0],[.64,1]],[[0,.52],[.64,.52]]],
    'W':[[[0,1],[.13,0],[.38,.51],[.65,0],[.82,1]]],
    'M':[[[0,0],[0,1],[.37,.49],[.74,1],[.74,0]]],
    '-':[[[0,.46],[.52,.46]]], '1':[[[0,.8],[.23,1],[.23,0]]]
  };
  function stencil(label,plane,at,ox,oy,size) {
    for(const ch of label) {
      for(const path of letters[ch]) ink(path,plane,at,ox,oy,size);
      ox+=size*(ch==='-'?.70:ch==='1'?.50:.90);
    }
  }

  part('track','吊轨与安装座','Overhead track','steel');
  plate(bevel(-2.75,-7.0,2.65,3.85,.25),12.45,13.14,'xz');
  for(const x of [-2.45,2.35]) {
    plate(bevel(x-.31,-6.95,x+.31,3.79,.14),12.07,12.55,'xz');
    plate(bevel(x-.40,-6.78,x+.40,-6.15,.10),11.99,12.30,'xz');
  }
  part('slide','滑槽与回转轴承','Guideway and slew bearing','graphite');
  plate(bevel(-2.12,-6.75,2.03,3.60,.31),12.34,12.47,'xz');
  for(const x of [-1.43,1.34]) b.box({w:.13,h:.12,d:10.16,at:[x,12.22,-1.52]});
  plate(bevel(-1.65,-1.63,1.60,1.58,.39),11.87,12.35,'xz');
  b.lathe({profile:[[.82,11.33],[.84,11.46],[.76,11.47],[.76,11.65],[.92,11.67],[.92,11.88]],at:[0,0,0],ribs:4,seg:28});

  part('hanger','偏置悬臂','Offset suspension arm','ceramic');
  plate(bevel(-1.05,-1.22,1.02,1.42,.24),11.66,11.94,'xz');
  b.lathe({profile:[[.78,9.67],[.93,9.84],[.93,10.65],[.86,10.70],[.86,11.33]],ribs:4,seg:24});
  plate([[.62,10.24],[1.19,10.21],[3.52,9.60],[4.49,9.60],[4.91,9.93],
    [4.91,10.64],[4.62,10.84],[3.52,10.83],[1.36,11.42],[.62,11.42]],-.74,.74);
  plate(bevel(3.42,-.84,5.10,.83,.26),9.66,10.82,'xz');
  b.lathe({profile:[[.68,8.99],[.79,9.11],[.79,9.41],[.77,9.56],[.66,9.64]],at:[4.25,0,0],seg:24,ribs:4});
  const upright=[[3.52,3.90],[4.96,3.90],[5.07,4.11],[5.04,8.85],[4.93,9.01],
    [3.67,9.01],[3.50,8.77],[3.50,6.38],[3.40,6.22],[3.40,4.10]];
  plate(upright,-.78,.77);
  plate([[1.49,1.88],[4.85,1.88],[5.24,2.23],[5.24,3.83],[4.94,4.07],[1.49,4.07]],-.95,.98);
  plate(bevel(3.64,-.70,4.99,.76,.18),1.62,1.97,'xz');
  part('bearings','铰链与检修缝','Hinges and access seams','graphite');
  for(const y of [8.56,8.83]) b.box({w:1.56,h:.075,d:1.60,at:[4.23,y,0]});
  b.lathe({profile:[[.55,0],[.64,.12],[.64,.35],[.53,.44]],axis:'x',at:[1.55,2.98,-.02],seg:24,ribs:4});
  b.poly([[3.55,8.02,.785],[3.83,7.98,.785],[4.34,7.24,.785],[4.34,5.46,.785],[3.56,5.46,.785]]);
  b.poly(bevel(3.50,2.50,4.93,3.55,.12).map(([x,y])=>[x,y,.997]),true);
  b.push({s:[1,1,-1]});
  stencil('M-01','yz',5.075,-.59,6.14,.40);
  b.pop();

  part('housing','灰白分段机壳','Segmented housing','ceramic');
  const body=[[-2.69,.03],[1.45,.03],[1.78,.37],[1.78,3.36],[2.11,3.80],[2.11,8.13],
    [1.90,8.39],[-2.34,8.39],[-2.72,8.08],[-3.02,7.05],[-3.02,5.39],[-2.83,5.16],[-2.83,.34]];
  plate(body,-3.59,2.83);
  plate([[-2.67,.24],[1.42,.24],[1.59,.45],[1.59,3.51],[1.97,3.94],[1.97,7.99],
    [1.82,8.14],[-2.40,8.14],[-2.87,7.12],[-2.88,5.49],[-2.59,5.25],[-2.59,.43]],2.84,3.03);
  plate([[-2.80,5.50],[-1.49,5.50],[-1.28,5.28],[-1.28,3.79],[-.87,3.37],[-.87,.43],
    [.65,.43],[1.34,1.11],[1.34,3.61],[1.81,4.15],[1.81,7.08],[1.65,7.23],[-1.44,7.23]],3.03,3.108);
  // Separate lower casting, removable skid and the projecting angled inspection shoe.
  plate(bevel(-2.61,-3.25,1.75,2.67,.31),-.42,.19,'xz');
  plate(bevel(-2.18,-2.87,1.30,2.50,.29),-.69,-.40,'xz');
  plate(bevel(-1.96,-2.41,.89,1.57,.26),-.79,-.69,'xz');
  b.push({t:[1.04,-.50,.95],r:[-22,0,-20]});
  plate(bevel(-.61,-.97,.63,0,.15),-.84,.82);
  b.pop();
  // Side hatch following the casting, with an intervening seam between nose and back.
  const sideCover=[[-3.18,1.74],[-2.78,1.35],[.93,1.35],[1.27,1.74],[1.27,5.03],
    [.77,5.88],[-2.67,5.88],[-3.18,5.41]];
  plate(sideCover,-2.99,-2.81,'yz');
  plate([[-3.33,6.04],[-3.33,7.67],[-2.94,8.02],[1.21,8.02],[1.51,7.68],[1.33,6.15]],-3.09,-2.98,'yz');
  plate(bevel(-2.83,2.59,1.10,5.47,.24),1.78,1.91,'yz');
  plate(bevel(-2.59,.59,1.52,7.75,.37),-3.77,-3.57);

  part('service','检修盖与侧面进气口','Access covers and vents','graphite');
  // Lower left instrument well and lower right asymmetric H05 cover.
  plate([[-2.35,.46],[-1.16,.46],[-1.16,3.12],[-1.73,3.78],[-2.36,3.78]],3.032,3.15);
  plate([[-2.28,3.65],[-1.84,3.65],[-1.48,3.19],[-1.48,2.80],[-2.28,2.93]],3.15,3.23);
  plate([[-2.30,.65],[-2.15,.59],[-1.22,1.55],[-1.22,1.74],[-1.39,1.75],[-2.30,.87]],3.15,3.27);
  plate([[-.18,.62],[.56,.62],[1.12,1.18],[1.12,2.27],[1.0,2.4],[-.09,2.4],[-.21,2.23]],3.11,3.185);
  plate(bevel(-2.08,7.47,1.57,8.01,.13),3.025,3.049);
  // Dark recessed side handle and catch; four load-bearing screw seats around the cover.
  plate(bevel(-2.67,1.69,-1.16,2.11,.10),-3.05,-2.98,'yz');
  plate(bevel(.51,1.82,1.03,2.34,.10),-3.045,-2.98,'yz');
  for(const [z,y] of [[-2.94,5.24],[.88,4.97],[-2.79,1.61],[.97,1.67]]) {
    const cut=R(8).map(i=>[z+.070*Math.cos(i*Math.PI/4),y+.070*Math.sin(i*Math.PI/4)]);
    plate(cut,-3.032,-3.006,'yz',false);
  }
  plate(bevel(-1.44,-1.86,.58,.60,.13),-.810,-.79,'xz');
  plate(bevel(-2.98,6.43,-1.58,7.38,.15),-3.13,-3.075,'yz');
  for(const y of [6.59,6.78,6.97,7.16]) b.line([-3.15,y,-2.82],[-3.15,y,-1.75]);
  b.poly(sideCover.map(([z,y])=>[-3.012,y,z]),true);
  plate(bevel(-2.23,3.41,1.21,6.78,.18),-3.80,-3.76);
  for(const y of [3.72,4.08,4.44,4.80,5.16,5.52,5.88,6.24]) b.line([-1.90,y,-3.82],[.88,y,-3.82]);
  stencil('550W','yz',-3.11,-.86,6.59,.64);
  b.part('housing');
  plate(bevel(-2.02,7.50,1.51,7.98,.115),3.049,3.056);
  plate([[-2.24,2.89],[-1.52,2.74],[-1.47,2.66],[-2.24,2.76]],3.19,3.24);
  b.part('service');
  const emblem=R(24).map(i=>[-.18+.67*Math.cos(i*Math.PI/12),7.74+.12*Math.sin(i*Math.PI/12)]);
  b.poly(emblem.map(([x,y])=>[x,y,3.064]),true);
  plate([[-.72,7.67],[-.51,7.66],[.39,7.82],[.25,7.83]],3.064,3.068);
  part('trim','铭牌与镜圈','Engraving and optical collars','steel');
  // Three distinct depths inside the service well, with one row of connector heads.
  for(const [x,w] of [[-2.03,.29],[-1.61,.29]]) {
    b.box({w,h:.35,d:.09,at:[x,2.07,3.23]});
    b.line([x-w*.34,2.13,3.282],[x+w*.34,2.32,3.282]);
  }
  for(const x of [-2.10,-1.85,-1.60]) puck(x,1.63,3.19,.079,3.245);
  for(const [x,y] of [[.87,2.14],[.01,2.15],[-.04,.8],[.50,.77]]) puck(x,y,3.185,.054,3.20);
  stencil('H05','xy',3.20,-.09,1.20,.40);
  for(const [x,y] of [[1.55,7.05],[-1.50,7.04],[-2.68,5.65],[1.66,4.31],[-.07,2.26],[.94,2.22],
    [-.05,.78],[1.36,.48],[-2.48,.51],[-2.41,7.99],[1.62,7.92]]) {
    puck(x,y,3.111,.046,3.123);
  }
  for(const z of [-2.33,-1.50]) b.line([-3.062,1.90,z],[-3.062,1.90,z+.20]);
  // The tilted carrier is on the FACE of the housing. Its upper-right corner
  // holds a small pale sensor. A second independent red lamp projects on the left.
  const eyeX=0, eyeY=4.62;
  part('opticalBed','水滴形光学座','Teardrop optical carrier','graphite');
  const bed=[[.95,6.30],[1.18,6.23],[1.34,6.03],[1.32,5.79],[.98,4.29],[.81,3.94],
    [.52,3.70],[.20,3.56],[-.14,3.55],[-.56,3.66],[-.88,3.92],[-1.08,4.25],
    [-1.13,4.64],[-1.06,4.96],[-.91,5.25],[-.67,5.47]];
  plate(bed,3.11,3.25);
  b.lathe({profile:[[.82,0],[.86,.10],[.83,.16],[.70,.17],[.65,.22]],axis:'z',at:[eyeX,eyeY,3.24],seg:40,ribs:4});
  puck(-.87,6.37,3.11,.32,3.19);
  part('trim','铭牌与镜圈','Engraving and optical collars','steel');
  b.lathe({profile:[[.64,0],[.62,.08],[.50,.08],[.47,.035]],axis:'z',at:[eyeX,eyeY,3.455],seg:40,ribs:4});
  puck(1.00,5.99,3.253,.21,3.285);
  // Bolt heads are placed on the retaining ring, away from the optical glass.
  for(const i of R(4)) {
    const a=i*Math.PI/2;
    puck(.735*Math.cos(a),eyeY+.735*Math.sin(a),3.414,.059,3.435);
  }
  for(const [x,y] of [[-.97,6.42],[-.77,6.42],[-.87,6.22]]) puck(x,y,3.193,.07,3.20);
  part('pilotCase','左侧指示灯壳','Projecting indicator housing','ceramic');
  plate(bevel(-3.77,3.89,-1.64,5.41,.13),2.43,3.39);
  part('glass','镜面与灯罩','Optical glass','glass');
  puck(eyeX,eyeY,3.488,.474,3.521);
  b.circle({r:.35,axis:'z',at:[eyeX,eyeY,3.526],seg:36});
  b.part('trim');
  plate([[-.30,4.80],[-.25,4.87],[-.13,4.90],[-.10,4.88],[-.24,4.82]],3.525,3.529);
  b.part('glass');
  plate(bevel(-3.60,3.97,-2.73,5.32,.07),3.40,3.43);
  puck(-3.16,4.64,3.43,.38,3.52);
  b.push({t:[1.04,-.50,.95],r:[-22,0,-20]});
  plate(bevel(-.40,-.81,.44,-.38,.06),.823,.84);
  b.pop();
  // Colour is confined to the visible optical glass. The dark outer ring,
  // red interior and off-axis reflection keep their depth at oblique angles.
  part('lensCoating','主镜镀膜','Red optical coating','ruby');
  const dome=[[.236,3.525],[.192,3.550],[.102,3.565]];
  for(let j=1;j<dome.length;j++) {
    const point=(k,i)=>[eyeX+dome[k][0]*Math.cos(i*Math.PI/16),
      eyeY+dome[k][0]*Math.sin(i*Math.PI/16),dome[k][1]];
    for(const i of R(32)) b.face([point(j-1,i),point(j-1,i+1),point(j,i+1),point(j,i)]);
  }
  b.circle({r:.235,axis:'z',at:[eyeX,eyeY,3.527],seg:32});
  b.part('housing');
  puck(eyeX-.055,eyeY+.070,3.566,.032,3.570,false);
  part('emitter','主眼与左侧灯芯','Eye and indicator emitters','redLens');
  puck(eyeX,eyeY,3.554,.106,3.566);
  for(const x of [-3.33,-3.16,-2.99]) plate(bevel(x-.060,4.559,x+.060,4.733,.027),3.523,3.55);

  const head=['housing','service','trim','opticalBed','pilotCase','glass','lensCoating','emitter'];
  const model=b.done();
  model.study={drawing:'hidden-line',drive:'悬臂转向与机头俯仰',
    note:'看顶轨下的回转节带动偏置吊臂，再从侧面看机头绕横轴轻俯。正面的主镜与左侧独立指示灯随机身一起运动。',
    materials, joints:[
      {parts:['hanger','bearings',...head],kind:'swing',axis:'y',pivot:[0,11.60,0],amount:9,period:9.4},
      {parts:head,kind:'swing',axis:'x',pivot:[1.70,2.98,-.02],amount:4,period:6.5}
    ]};
  return model;
}

/* ------------------------------------------------------------------ */
/* 地球 · Earth — graticule sphere with the axis                        */
/* ------------------------------------------------------------------ */
function earth() {
  const b = geo.builder('earth', { zh: '地球', en: 'Earth' });
  const rad = Math.PI/180, tilt = 23.4;
  const point = (lon,lat,r) => {
    const a=(lon-95)*rad, p=lat*rad;
    return [r*Math.cos(p)*Math.sin(a),r*Math.sin(p),r*Math.cos(p)*Math.cos(a)];
  };
  // Generalized from Natural Earth 1:110m land polygons (public domain):
  // https://www.naturalearthdata.com/downloads/110m-physical-vectors/110m-land/
  // Closed rings preserve the narrow isthmuses and land across the antimeridian.
  const shores = [
    [-45,-78,-43.5,-80,-53,-81,-48.5,-78,-45,-78],
    [-68.5,-71,-69,-72,-75,-72,-72,-71,-70.5,-69,-68.5,-71],
    [-58.5,-64,-62,-65,-62,-66,-65.5,-68,-62,-71,-61,-74,-70.5,-77,-77,-77,-73.5,-78,-78,-79,-58,-83,-50,-82,
     -43,-82,-28.5,-80,-29.5,-79,-35.5,-79,-35.5,-78,-17.5,-75,-15.5,-73,-10.5,-71,-7.5,-72,-7,-71,0,-72,7.5,-70,
     11,-71,13.5,-70,27,-70,32,-70,34,-69,38.5,-70,54.5,-66,61.5,-68,64,-67,69,-68,68,-72,70,-72,
     74,-70,77.5,-69,83,-67,87,-67,88,-66,89.5,-67,96,-67,99.5,-67,103,-66,106,-67,113.5,-66,120,-67,
     123,-66,135,-66,135,-65,137.5,-67,145.5,-67,149,-68,154.5,-69,161.5,-71,171,-72,163.5,-76,167,-79,162,-79,
     160,-81,169.5,-84,180,-85,180,-90,-180,-90,-179,-84,-174.5,-85,-170,-84,-158,-85,-143,-85,-153.5,-84,-157,-81,
     -150.5,-81,-146.5,-80,-155.5,-79,-158.5,-77,-151.5,-77,-146,-76,-145,-75,-135,-74,-119.5,-74,-114,-74,-112.5,-75,-100.5,-75,
     -103.5,-73,-96.5,-74,-90,-73,-89,-73,-81.5,-74,-80.5,-73,-75,-74,-67.5,-72,-67.5,-67,-63.5,-65,-58,-63,-58.5,-64],
    [-68,-54,-65,-55,-65.5,-55,-67,-55,-68,-56,-71,-55,-74.5,-53,-71,-54,-69.5,-53,-68,-54],
    [145.5,-41,148.5,-41,148,-43,146,-44,144.5,-41,145.5,-41],
    [173,-41,174,-41,173,-44,171.5,-44,169.5,-47,166.5,-46,167,-45,173,-41],
    [174.5,-36,177,-38,178.5,-38,175,-42,175,-40,174,-40,174.5,-37,172.5,-35,174.5,-35,174.5,-36],
    [50,-14,50.5,-16,49.5,-16,47.5,-24,47,-25,45.5,-26,44,-25,43.5,-23,44.5,-19,44,-17,44.5,-16,47.5,-15,
     49,-12,50,-14],
    [143.5,-14,145.5,-15,146.5,-19,149,-20,149.5,-22,150.5,-22,153,-26,153,-32,150,-37,146.5,-39,145,-38,143.5,-39,
     140.5,-38,139.5,-36,138,-36,138,-34,137,-35,138,-33,136,-35,134.5,-33,131.5,-31,126,-32,123.5,-34,120,-34,
     118,-35,115,-34,115.5,-32,113.5,-26,114,-27,113.5,-26,114,-26,113.5,-24,114,-22,114,-23,116.5,-21,121,-20,
     123,-16,124,-17,123.5,-17,125.5,-14,127,-14,129.5,-15,130.5,-13,132.5,-12,132,-11,132.5,-11,135.5,-12,136.5,-12,
     137,-12,135.5,-15,140,-18,141.5,-16,142.5,-11,143.5,-14],
    [124.5,-10,123.5,-10,125,-9,127.5,-8,124.5,-10],
    [108.5,-7,111,-6,115.5,-8,114.5,-9,105.5,-7,106,-6,108.5,-7],
    [152,-5,150,-6,148.5,-6,150,-5,151,-5,151.5,-4,152.5,-4,152,-5],
    [134,-1,134.5,-3,135.5,-3,136.5,-2,138.5,-2,144.5,-4,146,-5,147.5,-6,147,-7,150.5,-11,148,-10,146,-8,
     144.5,-8,142.5,-9,139,-8,137.5,-8,138.5,-7,138,-5,133.5,-4,133,-4,132,-3,133.5,-2,132,-2,130.5,-1,
     132.5,0,134,-1],
    [125,1,123.5,0,120,0,121,-1,123.5,-1,121.5,-2,123,-5,122,-5,122.5,-4,121.5,-5,121,-3,120.5,-3,
     120.5,-6,119.5,-5,119.5,-3,119,-3,120,1,121,1,123,1,125,1],
    [106,-6,104.5,-6,102.5,-4,95.5,5,97.5,5,100.5,2,101.5,2,104,0,103.5,-1,106,-3,106,-6],
    [118,2,119,1,118,1,116,-4,110,-3,109,0,109.5,2,111,2,111.5,3,113,3,116.5,7,119,5,
     117.5,3,118,2],
    [126.5,8,126.5,7,126,6,126,7,125.5,7,125.5,6,124,6,123.5,8,122,7,123.5,9,124,8,125.5,9,
     125.5,10,126.5,8],
    [121.5,19,122,18,122.5,17,121.5,16,121.5,14,124,14,124,13,123,14,120.5,14,121,15,120,15,120,16,
     120.5,16,120.5,19,121.5,19],
    [-72.5,20,-70,20,-68.5,19,-70.5,18,-71.5,18,-74.5,18,-72.5,19,-73.5,20,-72.5,20],
    [-155.5,19,-156,20,-155,20,-155.5,19],
    [-79.5,23,-74.5,20,-78,20,-77,20,-78.5,22,-82,23,-85,22,-82.5,23,-79.5,23],
    [141,37,140.5,35,137,35,136,33,135,35,131,34,132,33,131.5,31,130,31,130.5,32,129.5,33,132.5,35,
     135.5,36,136.5,37,137.5,37,139.5,38,140,41,141.5,41,142,39,141,37],
    [144,44,145.5,44,145.5,43,143,42,141.5,43,141,42,140,42,142,46,144,44],
    [-123.5,49,-125.5,49,-128.5,51,-126,50,-123.5,49],
    [-56,51,-57,50,-53.5,49,-53,47,-54,47,-54,48,-55.5,47,-56.5,48,-59.5,48,-57.5,51,-55.5,52,-56,51],
    [143.5,51,144.5,49,143,49,142.5,48,143.5,46,142.5,47,142,46,141.5,53,142.5,54,143.5,51],
    [-3,59,-4,58,-2,58,-3,56,1.5,53,1.5,51,-5,50,-3.5,51,-5.5,52,-4,52,-4.5,53,-3,53,
     -3,54,-5,56,-5.5,55,-6,57,-5,59,-3,59],
    [-85,66,-80,64,-83,64,-85.5,63,-87,64,-85,66],
    [-14.5,66,-13.5,65,-15,64,-18.5,63,-23,64,-22,64,-24,65,-22,65,-24.5,66,-23.5,66,-20.5,66,-14.5,66],
    [-175,67,-172,67,-170,66,-172.5,65,-173,64,-178.5,65,-178.5,66,-180,65,-180,69,-175,67],
    [-90.5,69,-90.5,68,-89,69,-87.5,67,-85.5,70,-82.5,70,-81.5,68,-83.5,66,-86,67,-87.5,65,-93,62,-94.5,59,
     -93,59,-92.5,57,-82.5,55,-82,53,-80,51,-78.5,53,-80,55,-76.5,57,-78.5,59,-77.5,60,-78,62,-74,62,
     -69.5,61,-69.5,59,-67.5,58,-64.5,60,-62,56,-57.5,55,-55.5,52,-60,50,-66.5,50,-71,47,-65,49,-64,49,
     -65,48,-64.5,46,-61.5,46,-60.5,47,-60,46,-65.5,44,-66,44,-64.5,45,-67,45,-70,44,-71,42,-70,42,
     -73.5,41,-72,41,-74,41,-75,39,-75.5,39,-75,38,-76,37,-76.5,39,-76.5,38,-77,38,-75.5,36,-81.5,31,
     -80,27,-80.5,25,-81.5,26,-83,29,-84,30,-85,30,-86.5,30,-89,30,-89,29,-90,29,-94,30,-96.5,28,
     -97.5,27,-98,22,-96.5,19,-94.5,18,-92,19,-91,19,-90.5,21,-87,22,-89,16,-85,16,-83.5,15,-84,11,
     -81.5,9,-79.5,10,-77,9,-75,11,-72,12,-71,12,-72,11,-71.5,9,-71,10,-71.5,11,-70,11,-70,12,
     -68,11,-65,10,-62,11,-62.5,10,-61,9,-60.5,9,-59,8,-57,6,-54,6,-51.5,4,-50,2,-50.5,0,
     -48.5,0,-48.5,-1,-48,-1,-45,-2,-44.5,-3,-40,-3,-35.5,-5,-34.5,-7,-35,-9,-38.5,-13,-39.5,-18,-41,-22,
     -42,-23,-44.5,-23,-47.5,-25,-49,-29,-54,-34,-56,-35,-58.5,-34,-57,-37,-59,-39,-62.5,-39,-62.5,-41,-65,-41,
     -65,-42,-63.5,-43,-65,-43,-65.5,-45,-67.5,-46,-65.5,-47,-66,-48,-69,-51,-68,-52,-71,-53,-71.5,-54,-75,-52,
     -75.5,-49,-74,-47,-75.5,-47,-74.5,-44,-73,-44,-72.5,-42,-73.5,-42,-73.5,-43,-74.5,-43,-73,-39,-73.5,-37,-71.5,-32,
     -70,-20,-70.5,-18,-71.5,-17,-76,-15,-80,-7,-81,-6,-81.5,-5,-80,-3,-81,-2,-81,-1,-77,4,-78,8,
     -79.5,9,-80.5,8,-80,8,-81,7,-81,8,-83.5,8,-85,10,-85.5,10,-85.5,11,-87.5,13,-91,14,-94.5,16,
     -96.5,16,-103.5,18,-105.5,20,-105.5,21,-106,23,-112,29,-113,31,-115,32,-114.5,30,-109.5,23,-110,23,-112,25,
     -112.5,26,-115,28,-114,29,-115.5,30,-117.5,33,-120.5,35,-124.5,40,-124,46,-124.5,48,-123,48,-122.5,47,-123,49,
     -127.5,51,-128,52,-134,58,-147,61,-151.5,59,-150.5,61,-158.5,56,-165,54,-157.5,58,-157,59,-162,59,-162,60,
     -164,60,-166,62,-164.5,63,-161,64,-161,65,-165,64,-168,66,-164.5,67,-161.5,66,-167,68,-156.5,71,-136.5,69,
     -128,70,-126,69,-124.5,70,-124.5,69,-121.5,70,-115,69,-114,68,-115.5,68,-110,68,-109,67,-108,69,-106,69,
     -101.5,68,-98.5,68,-97.5,69,-96,67,-94,69,-96.5,70,-95,72,-90.5,69],
    [-114,73,-114.5,73,-111,72,-110,73,-108,72,-108.5,73,-105.5,73,-104.5,71,-101,70,-102.5,69,-106,69,-113.5,69,
     -116,69,-117.5,70,-112.5,70,-118,71,-116,71,-119.5,72,-118,73,-114,73],
    [-86.5,73,-86,73,-82.5,74,-80.5,72,-78,73,-74,71,-72,72,-68,70,-67,69,-69,69,-62,67,-64,65,
     -68,66,-64.5,63,-65,63,-69,64,-66,62,-75,65,-78.5,65,-78,65,-74,65,-73,68,-79,70,-81.5,70,
     -88.5,70,-90,72,-86,74,-86.5,73],
    [-100.5,74,-97,73,-98.5,71,-102.5,73,-100.5,74],
    [-120.5,71,-123,71,-126,72,-125,74,-117.5,74,-115.5,73,-120.5,71],
    [-108,76,-106.5,75,-113.5,74,-112,75,-117.5,75,-115.5,76,-109,75,-109.5,77,-108,76],
    [57.5,71,51.5,71,55.5,75,68,77,68,76,58.5,74,55.5,72,57.5,71],
    [-94.5,77,-89,76,-81,76,-80.5,75,-92.5,75,-97,77,-94.5,77],
    [107,77,114,76,109.5,74,113.5,73,115.5,74,123,73,123.5,74,127,74,131.5,71,132.5,72,140,71,140.5,73,
     149.5,72,153,71,159,71,161,69,168,70,169.5,69,170.5,70,175.5,70,180,69,180,65,177.5,65,179,62,
     173.5,62,170.5,60,169,61,163.5,60,162,58,163,58,162,55,160.5,54,157,51,156,57,163.5,61,164.5,63,
     160,61,159.5,62,156.5,61,154,60,155,59,151.5,59,151.5,60,150,60,142,59,135,55,138,54,140,54,
     141.5,52,138,46,135,43,133.5,43,132.5,43,127.5,40,129.5,37,129,35,126.5,34,126,37,127,37,124.5,38,
     125.5,40,124.5,40,121,39,122,40,121.5,41,118,39,117.5,39,119,37,122.5,37,119,35,122,32,121.5,31,
     122,30,121.5,28,118.5,25,116,23,111,21,110.5,20,110,20,110,21,108.5,22,106,20,105.5,19,109,15,
     109.5,13,109,12,105,9,105,10,103.5,11,102.5,12,101,13,100,13,99,9,103,6,104,1,101.5,3,
     100,6,98.5,8,99,11,97,17,95.5,16,94,16,94.5,18,91.5,23,90.5,23,90.5,22,87,21,86.5,20,
     82,17,80.5,16,80,10,77.5,8,73.5,16,72.5,21,70.5,21,69,22,69.5,23,66.5,25,61.5,25,57.5,26,
     56.5,27,54.5,26,51.5,28,50,30,48,30,51,25,51,26,51.5,26,52,24,54,24,56.5,26,57,24,
     60,22,58,20,57.5,19,55.5,17,52.5,16,52,16,48.5,14,43.5,13,42.5,17,39,21,38.5,24,34.5,28,
     35,30,34,28,32.5,30,35.5,23,37,22,37.5,19,39.5,16,43.5,12,42.5,12,44.5,10,51,12,51,11,
     47.5,4,40.5,-3,39,-5,39,-6,40.5,-11,41,-15,39.5,-17,35,-20,35.5,-24,32.5,-26,32,-29,28,-33,
     26,-34,22.5,-34,19.5,-35,18,-34,18,-32,15,-27,14.5,-22,12,-18,12,-16,13.5,-11,12,-5,9,-1,
     10,3,9.5,4,8.5,5,6,4,4.5,6,2,6,-2,5,-4.5,5,-7.5,4,-9,5,-12.5,7,-15,11,
     -16.5,12,-17.5,15,-16.5,16,-16,18,-17,22,-14.5,26,-9.5,30,-9.5,33,-7,34,-6,36,-2,35,1.5,37,
     9.5,37,11,37,10.5,34,19,30,20,32,21.5,33,29,31,31,32,34,31,36,35,36,37,32.5,36,
     27.5,37,26,39,29,41,31,41,33.5,42,38.5,41,40.5,41,41.5,42,36.5,45,39,47,35,46,36.5,45,
     34,44,32.5,45,33.5,46,30.5,47,27.5,43,29,41,26.5,40,25,41,23.5,41,24,40,22.5,40,24,38,
     23,38,23,36,22.5,36,19.5,40,19.5,42,13,46,12.5,45,12.5,44,18.5,40,17,40,17,39,16,38,
     15.5,40,9,44,6.5,43,3,43,3,42,1,41,0,39,-2,37,-4.5,37,-5.5,36,-6.5,37,-9,37,
     -9.5,43,-8,44,-2,43,-1.5,44,-1,46,-4.5,49,-1.5,49,-2,50,-1,49,1.5,50,4.5,53,8,54,
     8.5,57,10.5,58,9.5,55,11,54,12.5,54,14,54,17.5,55,19.5,54,21.5,55,21.5,57,22.5,58,24,57,
     23.5,59,29,60,28,61,23,60,21.5,61,21.5,63,25.5,65,24,66,22,66,18,63,17,61,19,60,
     17,59,16,56,13,55,10.5,59,8.5,58,5.5,59,5,62,15,68,24.5,71,28,71,31.5,70,31,70,
     32,70,40.5,68,40,66,33,67,35,64,37,64,37,65,39.5,65,42,66,44,66,43.5,69,46.5,68,
     46.5,67,53.5,69,53.5,68,59,69,60,68,60.5,70,68.5,68,66.5,71,69,73,72.5,73,72.5,66,75,68,
     73,71,74.5,73,76.5,71,77.5,72,81.5,72,80.5,74,87,74,87,75,101,76,104.5,78,107,77],
    [49,41,50.5,40,49,39,49,38,51,37,54,37,54,39,52.5,40,53,41,54.5,41,53.5,42,53,41,
     52.5,43,50.5,45,53,45,53,47,49,46,46.5,45,49,41],
    [18.5,80,21.5,79,16,77,10.5,80,18.5,80],
    [51,81,47.5,80,45,81,51,81],
    [-87,80,-89,78,-93,78,-96.5,80,-94.5,81,-87,80],
    [-68.5,83,-62,82,-77,79,-78,77,-86,76,-89.5,77,-88.5,78,-85,78,-87,80,-82,80,-87.5,81,-91.5,82,
     -79.5,83,-68.5,83],
    [-27,84,-21,83,-31.5,82,-23,82,-23,81,-16,82,-12,81,-20,80,-17.5,80,-18.5,77,-21.5,77,-19.5,74,
     -23.5,73,-22.5,72,-25,72,-22,71,-23.5,70,-25.5,71,-26.5,70,-22.5,70,-40,65,-43,63,-43.5,60,-45,60,
     -48.5,61,-51.5,64,-54,67,-51,70,-54.5,70,-54.5,71,-51.5,71,-56,72,-57.5,75,-61.5,76,-68.5,76,-71.5,77,
     -67,77,-73,78,-65.5,79,-68,80,-60.5,82,-50.5,82,-44.5,82,-43.5,83,-27,84]
  ];
  b.push({r:[0,0,tilt]});
  b.part('globe', {zh:'海面与经纬网', en:'Ocean & graticule'});
  for(let lat=-90;lat<90;lat+=6) for(let lon=-180;lon<180;lon+=8) {
    b.face([point(lon,lat,10),point(lon+8,lat,10),point(lon+8,lat+6,10),point(lon,lat+6,10)]);
  }
  for (const lat of [-60,-30,30,60]) b.poly(R(73).map(i=>point(5*i,lat,10.09)));
  for (let lon=-180;lon<180;lon+=30) b.poly(R(37).map(i=>point(lon,-90+i*5,10.09)));

  b.part('land',{zh:'海岸与陆面',en:'Continents & coastline'});
  const segments = [], levels = new Set([-90,90]);
  for (let lat=-90;lat<=90;lat+=6) levels.add(lat);
  for (const pairs of shores) {
    const outline = [];
    for (let i=0;i<pairs.length;i+=2) {
      const lon=pairs[i], lat=pairs[i+1];
      levels.add(lat);
      if(i) {
        const x=pairs[i-2], y=pairs[i-1];
        if(y!==lat) segments.push([x,y,lon,lat]);
        const n=Math.max(1,Math.ceil(Math.max(Math.abs(lon-x),Math.abs(lat-y))/5));
        for(let j=0;j<n;j++) outline.push(point(x+(lon-x)*j/n,y+(lat-y)*j/n,10.105));
      }
    }
    outline.push(point(pairs.at(-2),pairs.at(-1),10.105));
    b.poly(outline);
  }
  // Fill between successive coastal crossings. Splitting at shoreline
  // vertices preserves bays/islands and avoids connecting land across a gulf.
  function clipMeridian(points, lon, keepEast) {
    const out = [];
    let a = points.at(-1);
    for(const c of points) {
      const aInside=keepEast ? a[0]>=lon : a[0]<=lon;
      const cInside=keepEast ? c[0]>=lon : c[0]<=lon;
      if(aInside!==cInside) out.push([lon,a[1]+(c[1]-a[1])*(lon-a[0])/(c[0]-a[0])]);
      if(cInside) out.push(c);
      a=c;
    }
    return out;
  }
  const latitudes = [...levels].sort((a,c)=>a-c);
  for(let i=1;i<latitudes.length;i++) {
    const south=latitudes[i-1], north=latitudes[i], mid=(south+north)/2;
    const cuts=[];
    for(const [x,y,u,v] of segments) {
      if(mid<=Math.min(y,v)||mid>=Math.max(y,v)) continue;
      const at=lat=>x+(u-x)*(lat-y)/(v-y);
      cuts.push([at(south),at(north),at(mid)]);
    }
    cuts.sort((a,c)=>a[2]-c[2]);
    for(let j=0;j<cuts.length;j+=2) {
      const left=cuts[j],right=cuts[j+1];
      const strip=[[left[0],south],[right[0],south],[right[1],north],[left[1],north]];
      // Neighbouring latitude strips share the same spherical edge vertices.
      // Subdividing by varying percentages of a strip opens hairline water gaps.
      for(let x=Math.floor(Math.min(left[0],left[1])/6)*6;x<Math.max(right[0],right[1]);x+=6) {
        const west=clipMeridian(strip,x,true);
        if(!west.length)continue;
        const cell=clipMeridian(west,x+6,false);
        if(cell.length>=3) b.face(cell.map(([lon,lat])=>point(lon,lat,10.065)));
      }
    }
  }
  b.part('equator',{zh:'赤道基准',en:'Equatorial datum'});
  b.circle({r:10.14,seg:120});
  // A known longitude travels with the ground. Its two open chevrons
  // bracket the sampled point and stay legible when it enters shadow.
  b.part('sample',{zh:'赤道样点 · 东经 95°',en:'Equator sample · 95° E'});
  for(const side of [-1,1]) {
    b.poly([[side*.9,1.6],[side*2.2,0],[side*.9,-1.6]].map(([dx,dy])=>point(95+dx,dy,10.25)));
  }
  b.line(point(95,0,10.19),point(95,0,10.65));
  b.poly([[-.63,0],[0,.63],[.63,0],[0,-.63]].map(([dx,dy])=>point(95+dx,dy,10.65)),true);
  b.part('axis',{zh:'自转轴',en:'Rotation axis'});
  b.line([0,-12.4,0],[0,12.8,0]);
  for (const y of [-11,11]) b.circle({r:.35,seg:12,at:[0,y,0]});
  b.pop();
  b.part('ecliptic',{zh:'黄道参考面',en:'Ecliptic reference'});
  b.circle({r:11.25,seg:112});
  for(let i=0;i<24;i++) {
    const a=i*Math.PI/12, end=i%6===0?11.82:11.47;
    b.line([11.25*Math.sin(a),0,11.25*Math.cos(a)],[end*Math.sin(a),0,end*Math.cos(a)]);
  }
  // The Sun lies in the ecliptic. The reference circle and the lighting
  // below share this fixed direction while the ground rotates underneath.
  const sun=[-Math.sin(70*rad),0,Math.cos(70*rad)];
  const boundary=(theta,r)=>[r*sun[2]*Math.cos(theta),r*Math.sin(theta),-r*sun[0]*Math.cos(theta)];
  b.part('terminator',{zh:'固定晨昏线与日向标',en:'Terminator and sunward index'});
  b.poly(R(181).map(i=>boundary(i*2*rad,10.15)));
  for(let i=0;i<36;i++) {
    const p=boundary(i*10*rad,10.16), width=i%3===0 ? .34 : .16;
    b.line(p,p.map((v,k)=>v+width*sun[k]));
  }
  const arrow=R(3).map(i=>{
    const distance=i===1 ? 12.18 : 11.54, side=(i-1)*.29;
    return [distance*sun[0]+side*sun[2],0,distance*sun[2]-side*sun[0]];
  });
  b.poly(arrow,true);
  const duskSeconds=Math.atan2(sun[2],-sun[0]*Math.cos(tilt*rad))*36/(2*Math.PI);
  const model=b.done();
  model.study={
    drive:'自转与日落观测',note:'在赤道找东经 95° 的双尖标。样点随海岸转入夜侧，金色晨昏线与地球外的日向箭头保持固定。每圈 36 秒，日向取演示值。',
    materials:{globe:'surface',land:'optic',equator:'frame',axis:'frame',ecliptic:'frame',terminator:'joint',sample:'ceramic'},
    daylight:{direction:sun,parts:['globe','land']},
    checkpoints:[{seconds:0,label:'样点在昼侧'},{seconds:duskSeconds,label:'样点日落'},{seconds:4.8,label:'样点在夜侧'}],
    joints:[{parts:['globe','land','equator','sample'],kind:'spin',axis:[-Math.sin(tilt*rad),Math.cos(tilt*rad),0],pivot:[0,0,0],amount:360,period:36}]
  };
  return model;
}

/* ------------------------------------------------------------------ */
/* 月球 · Moon — survey globe with a film-site locator                  */
/* ------------------------------------------------------------------ */
function moon() {
  const b = geo.builder('moon', { zh: '月球', en: 'Moon' });
  const rad=Math.PI/180;
  const direction=(lon,lat)=>[Math.sin(lon*rad)*Math.cos(lat*rad),Math.sin(lat*rad),Math.cos(lon*rad)*Math.cos(lat*rad)];
  const scale=(p,r)=>p.map(x=>x*r);
  const local=(lon,lat,east,north)=>{
    const normal=direction(lon,lat), tangent=[Math.cos(lon*rad),0,-Math.sin(lon*rad)], up=direction(lon,lat+90);
    const v=normal.map((x,i)=>x+east*tangent[i]+north*up[i]);
    return scale(v,1/Math.hypot(...v));
  };
  // The first centres follow Tycho and Copernicus (USGS Gazetteer 6163 and
  // 1296). Crater widths and relief are exaggerated for the inspection scale.
  const craters=[[-11,-43,7.5],[-20,10,6.1],[-43,-4,4.6],[-11,-60,7.4],[36,-21,5.2],
    [48,46,4.2],[47,-47,5.1],[-66,42,4.8],[95,15,6.5],[-98,-30,5.4],
    [146,-26,8],[-158,-12,7],[-138,26,6],[-93,54,5],[114,-52,6.1],[124,37,6.8],[174,7,5.4],
    [-27.90,-28.04,2.75,.62]]
    .map(([lon,lat,width,reliefScale=1])=>({lon,lat,tan:Math.tan(width*rad),center:direction(lon,lat),reliefScale}));
  const lunarTrace={part:'swath',radius:6,craters};
  const height=unit=>lunarRadius(unit,lunarTrace);
  b.part('globe',{zh:'月面高地',en:'Lunar highlands'});
  const terrain=(lon,lat)=>{
    const unit=direction(lon,lat);
    let radius=6;
    for(const crater of craters) {
      const d=unit[0]*crater.center[0]+unit[1]*crater.center[1]+unit[2]*crater.center[2];
      if(d<.965) continue;
      const q=Math.sqrt(Math.max(0,1-d*d))/(d*crater.tan);
      if(q<1.45) radius=Math.min(radius,6-.20*crater.reliefScale*Math.min(1,(1.45-q)/.22));
    }
    return scale(unit,radius);
  };
  for(let lat=-90;lat<90;lat+=6) for(let lon=-180;lon<180;lon+=6) {
    const center=direction(lon+3,lat+3);
    // Refine only cells near bowls. The highland shell recedes beneath the
    // detailed crater patch, so a coarse base facet cannot cover its floor.
    const nearCrater=craters.some(c=>center[0]*c.center[0]+center[1]*c.center[1]+center[2]*c.center[2]>
      Math.cos(Math.atan(c.tan)*1.55+4.3*rad));
    const step=nearCrater ? 1.5 : 6;
    for(let y=lat;y<lat+6;y+=step) for(let x=lon;x<lon+6;x+=step)
      b.face([terrain(x,y),terrain(x+step,y),terrain(x+step,y+step),terrain(x,y+step)]);
  }
  // Only survey baselines are engraved on the lunar globe.
  for (const lon of [-120,0,120]) b.poly(R(37).map(i=>scale(direction(lon,-90+i*5),6.018)));
  b.poly(R(73).map(i=>scale(direction(i*5,0),6.018)));

  b.part('maria',{zh:'月海盆地',en:'Mare basins'});
  // Rounded centres of Mare Imbrium and Serenitatis correspond to Gazetteer
  // 3678/3686. Margin profiles are drawn for this model, not elevation data.
  for (const [lon,lat,w,h,seed] of [[-15,35,.36,.27,1],[18,27,.17,.16,4],
    [30,8,.20,.155,2],[59,17,.13,.099,3],[-47,13,.24,.38,6],[-17,-22,.16,.13,1],
    [51,-8,.14,.18,3],[151,26,.12,.08,1]]) {
    const ring=(q)=>R(48).map(i=>{
      const a=i*Math.PI/24, margin=1+.16*Math.cos(3*a+seed)+.10*Math.sin(5*a-seed)+.06*Math.cos(8*a+seed);
      const east=w*q*(margin*Math.cos(a)+.15*Math.sin(a)+.10*Math.sin(2*a)*q);
      const n=local(lon,lat,east,h*q*margin*Math.sin(a));
      return scale(n,height(n)+.045);
    });
    const center=scale(direction(lon,lat),height(direction(lon,lat))+.045);
    let prev=null;
    for(const q of [.26,.52,.78,1]) {
      const next=ring(q);
      for(let k=0;k<next.length;k++) {
        const j=(k+1)%next.length;
        b.face(prev ? [prev[k],next[k],next[j],prev[j]] : [center,next[k],next[j]]);
      }
      prev=next;
    }
    // The ridge thins into basalt along the southeastern margin. The floor
    // keeps its full silvery/dark silhouette without a uniform perimeter line.
    b.poly(prev.slice(1,18));
    b.poly(prev.slice(22,34));
    const highRim=R(15).map(i=>{
      const a=(i+9)*Math.PI/24, margin=1+.16*Math.cos(3*a+seed)+.10*Math.sin(5*a-seed)+.06*Math.cos(8*a+seed);
      const n=local(lon,lat,w*1.048*(margin*Math.cos(a)+.15*Math.sin(a)+.10*Math.sin(2*a)),h*1.048*margin*Math.sin(a));
      return scale(n,height(n)+.05);
    });
    b.poly(highRim);
  }
  b.part('relief',{zh:'坑壁与中央峰',en:'Terraced crater rims'});
  for(const [index,c] of craters.entries()) {
    const rimSegments=40;
    const ring=(q,alt)=>R(rimSegments).map(i=>{
      const a=i*2*Math.PI/rimSegments, noise=1+.042*Math.sin(3*a+index)+.025*Math.cos(7*a);
      const relief=alt*(1+.09*Math.cos(3*a+index)+.045*Math.sin(6*a-index));
      return scale(local(c.lon,c.lat,c.tan*q*noise*Math.cos(a),c.tan*q*noise*Math.sin(a)),6+relief*c.reliefScale);
    });
    let prev=null;
    for(const [q,alt] of [[.14,-.062],[.65,-.12],[.81,.04],[1,.196],[1.29,.026],[1.47,0]]) {
      const next=ring(q,alt);
      for(let k=0;k<rimSegments;k++){
        const j=(k+1)%rimSegments;
        b.face(prev ? [prev[k],next[k],next[j],prev[j]] : [scale(c.center,6+.095*c.reliefScale),next[k],next[j]]);
      }
      if(q===1 || (c.tan>.09 && q===.65)) b.poly(next,true);
      if(q===.81 && c.tan>.09) {
        b.poly(next.slice(3,13));
        b.poly(next.slice(24,33));
      }
      prev=next;
    }
    if(index<2) {
      // Long, broken ejecta traces fan out from the two major near-side
      // craters. They lie on the sphere and terminate at different distances.
      for(let ray=0;ray<(index===0 ? 14 : 8);ray++) {
        const bearing=ray*2.39996+index*.7;
        const reach=(index===0 ? .28 : .17)+.17*(1+Math.sin(ray*2.41+1))*.5;
        for(const [q0,q1] of [[.06,.56],[.65,1]]) {
          if(q0>.6 && ray%3===0)continue;
          const points=R(5).map(k=>{
            const t=q0+(q1-q0)*k/4, d=c.tan*1.34+t*reach;
            const a=bearing+.07*t*t*Math.sin(ray*1.7);
            const n=local(c.lon,c.lat,d*Math.cos(a),d*Math.sin(a));
            return scale(n,height(n)+.045);
          });
          b.poly(points);
        }
      }
    }
  }
  // Small rim chains break up the southern highlands. These are schematic
  // satellite pits, spaced outside the central bowls of the parent craters.
  for(const [index,c] of craters.entries()) for(let satellite=0;satellite<3;satellite++) {
    const a=index*2.17+satellite*2.1, offset=c.tan*(1.60+satellite*.39);
    const lonOffset=offset*Math.cos(a), latOffset=offset*Math.sin(a);
    const width=c.tan*[.25,.37,.17][satellite];
    const rim=R(15).map(i=>{
      const angle=i*Math.PI/7, n=local(c.lon,c.lat,lonOffset+width*Math.cos(angle),latOffset+width*Math.sin(angle));
      return scale(n,height(n)+.055);
    });
    b.poly(rim.slice(0,12));
    const normal=local(c.lon,c.lat,lonOffset,latOffset);
    const floor=scale(normal,height(normal)+.012);
    for(let i=0;i<14;i++) b.face([floor,rim[i],rim[i+1]]);
  }
  b.part('engines',{zh:'坎帕努斯基地定位',en:'Campanus site locator'});
  // Film notes identify the crater. Mark its centre in the geographic
  // frame, leaving the unsourced position of the installation within it open.
  const siteLon=-27.90, siteLat=-28.04;
  const marker=(dx,dy)=>{
    const unit=local(siteLon,siteLat,dx,dy);
    return scale(unit,height(unit)+.084);
  };
  for(const x of [-1,1]) for(const y of [-1,1])
    b.poly([marker(.046*x,.077*y),marker(.077*x,.077*y),marker(.077*x,.046*y)]);
  const orbitRadius=8.15, period=30;
  const orbit=t=>[0,-orbitRadius*Math.sin(t),orbitRadius*Math.cos(t)];
  // A polar demonstration pass crosses the named crater; spacecraft,
  // instantaneous imaged line and recent exposures share this one plane.
  b.push({r:[0,siteLon,0]});
  b.part('orbit',{zh:'测绘轨道',en:'Survey orbit'});
  for(let i=0;i<48;i++) b.poly(R(3).map(j=>orbit((i+j*.34)*Math.PI/24)));
  b.part('mapper',{zh:'月面测绘器',en:'Mapping orbiter'});
  b.box({w:.64,h:.68,d:.58,at:[0,-.34,orbitRadius]});
  b.box({w:.49,h:.41,d:.11,at:[0,-.205,orbitRadius+.34]});
  for(let i=0;i<5;i++) b.line([-.20,-.14+.07*i,orbitRadius+.405],[.20,-.14+.07*i,orbitRadius+.405]);
  b.lathe({profile:[[.21,0],[.23,.08],[.17,.13],[.20,.31],[.28,.34]],seg:12,ribs:4,at:[0,0,orbitRadius-.63],axis:'z'});
  for(const side of [-1,1]) {
    b.box({w:.28,h:.08,d:.09,at:[side*.44,-.04,orbitRadius]});
    b.panel({w:.90,h:.56,nx:4,ny:2,plane:'xy',at:[side*1.03,0,orbitRadius]});
  }
  b.part('swath',{zh:'瞬时幅线与近期条带',en:'Line footprint and recent strip'});
  const ground=(across,back)=>scale(direction(across,back),6);
  const stripLine=back=>R(17).map(i=>ground(i-8,back));
  const lens=[0,0,orbitRadius-.635];
  for(const side of [-1,1]) {
    b.line(lens,ground(side*8,0));
    b.poly(R(9).map(i=>ground(side*8,i*1.5)));
  }
  b.poly(stripLine(0));
  for(const back of [3,6,9,12]) {
    const line=stripLine(back);
    // Sparse trailing lines leave the crater rim visible through the strip.
    for(let i=0;i<16;i+=4) b.poly(line.slice(i,i+3));
  }
  b.pop();
  const model=b.done();
  model.study={
    drive:'月面推扫成像',note:'从镜筒沿两条视线找到当前成像幅线，后方短划保留最近四条采样。沿西经 27.90° 向南越过四角标内的坎帕努斯。轨道、幅宽、地形起伏与每圈 30 秒均为演示值。',
    materials:{globe:'shell',maria:'frame',relief:'surface',engines:'ceramic',orbit:'frame',mapper:'optic',swath:'joint'},
    lunarTrace,
    checkpoints:[{seconds:1.3,label:'从站址北侧接近'},{seconds:-siteLat*period/360,label:'坎帕努斯过顶'},{seconds:period/2,label:'月背航段'}],
    joints:[{parts:['mapper','swath'],kind:'spin',axis:[Math.cos(siteLon*rad),0,-Math.sin(siteLon*rad)],pivot:[0,0,0],amount:360,period}]
  };
  return model;
}

/* North Arc station. The reflector, backup structure and feed share an
   elevation bearing at [0,5,0]. The dish is a paraboloid in local XZ. */
function dish() {
  const b = geo.builder('dish', { zh: '北弧深空天线', en: 'North Arc Antenna' });
  b.part('foundation', { zh: '环轨基座', en: 'Track Foundation' });
  b.lathe({ profile: [[3.45, 0], [3.45, .28], [2.85, .28], [2.85, .58]], seg: 32, ribs: 12 });
  b.circle({ r: 2.52, seg: 36, at: [0,.6,0] });
  // Three fixed service feet and a datum on the track make azimuth observable.
  for (const angle of [0,120,240]) {
    b.push({r:[0,angle,0]});
    b.box({w:1.25,h:.34,d:1.36,at:[0,0,3.29]});
    b.cylinder({at:[0,.34,3.64],r:.15,h:.14,seg:6,caps:true});
    b.pop();
  }
  b.poly([[-.26,.32,3.91],[0,.32,3.53],[.26,.32,3.91]],true);

  b.part('turntable', { zh: '方位转台', en: 'Azimuth Turntable' });
  b.lathe({ profile: [[2.45,.61], [2.45,.92], [1.84,1.26]], seg: 24, ribs: 8 });
  b.box({ w: 3.38, h: .42, d: 2.4, at: [0,1.45,0] });
  b.cylinder({r:1.64,h:.21,at:[0,1.25,0],seg:24,ribs:8});
  b.box({w:.96,h:.78,d:1.16,at:[1.78,.81,.38]});
  for (const z of [0,.25,.5,.75]) b.box({w:1.02,h:.07,d:.10,at:[1.77,1.57,z]});

  b.part('yoke', { zh: '俯仰轴座', en: 'Elevation Yoke' });
  for (const side of [-1,1]) {
    const x = side * 1.47;
    for (const z of [-1.02,1.02]) {
      b.truss({ from: [x,1.64,z], to: [x,4.98,0], w: .38, bays: 2 });
    }
    b.cylinder({ axis: 'x', at: [x-.31,5,0], r: .51, h: .62, seg: 16, ribs: 6 });
    b.circle({ axis: 'x', at: [x + side*.33,5,0], r: .29, seg: 16 });
    for (let i=0;i<4;i++) {
      const a=Math.PI*(.25+i*.5);
      b.cylinder({axis:'x',at:[x+side*.33-.04,5+.38*Math.cos(a),.38*Math.sin(a)],
        r:.072,h:.08,seg:6,caps:true});
    }
  }
  b.cylinder({ axis: 'x', at: [-1.45,5,0], h: 2.9, r: .28, seg: 16, ribs: 4 });

  // The graduated sector bolts to the yoke. The pointer below
  // is keyed to the trunnion, so azimuth can never change its reading.
  const sectorPoint=(x,r,degrees)=>{
    const a=degrees*Math.PI/180;
    return [x,5+r*Math.cos(a),r*Math.sin(a)];
  };
  for(const side of [-1,1]){
    const x=side*2.46, angles=R(15).map(i=>-78+i*5);
    const track=(r)=>angles.map(a=>sectorPoint(x,r,a));
    b.poly(track(1.53)).poly(track(1.83));
    angles.forEach((a,i)=>{
      const inner=sectorPoint(x,1.53,a), outer=sectorPoint(x,1.83,a);
      b.line(sectorPoint(x, i%2 ? 1.68:1.53,a),outer);
      if(i) b.face([sectorPoint(x,1.53,a-5),inner,outer,sectorPoint(x,1.83,a-5)]);
    });
    for(const a of [-73,-13]) {
      b.line(sectorPoint(x,1.54,a),sectorPoint(side*1.48,.47,a));
    }
  }

  b.push({ t: [0,5,0], r: [47,0,0] });
  const radius = 6.4, sag = 1.8, vertexY = 1.12;
  const surfaceY = r => vertexY + sag * (r / radius) ** 2;
  const point = (r, y, a) => [r*Math.cos(a), y, r*Math.sin(a)];
  b.part('balance', { zh: '配重与耳轴指针', en: 'Counterweights and Index' });
  // Side-mounted balance booms clear both columns. Each weight is split
  // into clamped slabs; its load path ends at the same elevation shaft.
  for(const side of [-1,1]){
    const x=side*2.24;
    b.cylinder({axis:'x',at:[side*1.97-.31,0,0],r:.42,h:.62,seg:16,ribs:4});
    for(const z of [-.46,.46]) {
      b.truss({from:[x,.36,z*.67],to:[x,-2.5,z],w:.22,bays:2});
      b.line([x,.36,z*.67],[side*2.62,.8,z*1.9]);
      b.line([side*2.62,.8,z*1.9],point(3.6,.92,side>0 ? z*.62:Math.PI-z*.62));
    }
    for(const y of [-2.96,-2.63,-2.30])
      b.box({w:.95,h:.29,d:1.63,at:[x,y,0]});
    for(const z of [-.52,.52]) b.cylinder({at:[x,-3.04,z],r:.105,h:1.12,seg:8,ribs:3});
    const blade=[[side*2.51,-.12,-.32],[side*2.51,0,-1.75],[side*2.51,.12,-.32]];
    b.cylinder({axis:'x',at:[side*2.34-.18,0,0],r:.39,h:.36,seg:16,ribs:4});
    b.poly(blade,true).face(blade);
  }
  b.part('backframe', { zh: '碟背承力桁架', en: 'Reflector Backup Truss' });
  b.cylinder({ r: .86, r2: 1.43, h: 1.05, at: [0,0,0], seg: 16, ribs: 8 });
  b.circle({ r: 3.6, at: [0,.92,0], seg: 32 });
  for (const i of R(16)) {
    const a = Math.PI*i/8;
    const hub = point(1.1,.34,a), mid = point(3.6,.92,a);
    const face = point(3.6,surfaceY(3.6),a), lip = point(radius,surfaceY(radius)-.08,a);
    b.poly([hub,mid,lip]);
    b.line(mid,face);
    b.line(mid,point(3.6,surfaceY(3.6),a+Math.PI/8));
    b.truss({from:mid,to:lip,w:.095,bays:2});
  }

  b.part('reflector', { zh: '抛物反射面', en: 'Parabolic Reflector' });
  // Individual doubly curved panels terminate at a real annular service bore.
  // Only the panel boundaries and folded rim enter the engineering line drawing.
  const bands=[.72,2.3,4.24,radius], petals=24, pitch=2*Math.PI/petals;
  for (let band=0;band<bands.length-1;band++) {
    const a=bands[band]+.025, c=bands[band+1]-.025;
    for (const i of R(petals)) {
      const first=pitch*(i+.028), last=pitch*(i+.972);
      const ringEdge=r=>[first,(first+last)/2,last].map(theta=>point(r,surfaceY(r),theta));
      const low=ringEdge(a), high=ringEdge(c);
      b.poly(low).poly(high).line(low[0],high[0]).line(low[2],high[2]);
      for (const j of [0,1]) {
        b.face([low[j],low[j+1],high[j+1],high[j]]);
        if (band===2) {
          const underside=k=>[high[k][0],high[k][1]-.19,high[k][2]];
          b.face([high[j],high[j+1],underside(j+1),underside(j)]);
          b.line(underside(j),underside(j+1));
        }
      }
    }
  }

  b.part('feed', { zh: '馈源与撑杆', en: 'Feed and Quadripod' });
  const focusY = vertexY + radius*radius/(4*sag);
  for (const i of R(4)) {
    const a = (.25+i/2)*Math.PI;
    const tip = point(.43,focusY+.14,a);
    b.line(point(6.05,surfaceY(6.05),a-.055),tip);
    b.line(point(6.05,surfaceY(6.05),a+.055),tip);
    b.truss({from:point(6.05,surfaceY(6.05),a),to:tip,w:.095,bays:3});
  }
  b.lathe({ profile: [[.46,focusY-.24],[.25,focusY+.12],[.40,focusY+.18],[.40,focusY+.7]], seg: 16, ribs: 8 });
  b.pop();
  const model=b.done();
  model.study={
    drive:'双轴跟踪',note:'地脚固定。俯仰时，碟面与轴后配重分处轴心两侧；耳座上的扇尺随转台走，细指针跟着碟背走。',
    checkpoints:[{seconds:6,label:'高仰角'},{seconds:18,label:'低仰角'}],
    materials:{foundation:'shell',turntable:'joint',yoke:'frame',balance:'joint',backframe:'frame',reflector:'surface',feed:'joint'},
    joints:[
      {parts:['turntable','yoke','balance','backframe','reflector','feed'],kind:'swing',axis:'y',pivot:[0,0,0],amount:31,period:12},
      {parts:['balance','backframe','reflector','feed'],kind:'swing',axis:'x',pivot:[0,5,0],amount:12,period:8}
    ]
  };
  return model;
}

/* A shoulder and an elbow with transverse bearings, followed by a roll
   wrist and three curved tool fingers. Joint pivots lie in the XY plane. */
function manipulator() {
  const b = geo.builder('manipulator', { zh: '轨道检修机械臂', en: 'Orbital Service Arm' });
  const shoulder = [-6,2.8,0], elbow = [-2,11,0], wrist = [6,7.9,0];
  b.part('base', { zh: '安装基盘', en: 'Mounting Foot' });
  b.lathe({ at: [-6,0,0], profile: [[2.22,0],[2.22,.32],[1.48,.32],[1.48,.83],[1.10,1.03]], seg: 24, ribs: 8 });
  for (const i of R(6)) {
    const angle=i*Math.PI/3;
    b.cylinder({at:[-6+1.86*Math.cos(angle),.32,1.86*Math.sin(angle)],r:.14,h:.10,seg:6,caps:true});
  }
  for (const side of [-1,1]) {
    b.truss({ from: [-6,1.03,side*.83], to: [-6,2.8,side*.83], w: .55, bays: 2 });
  }
  // Each revolute joint has an axle, outer bearing plates and inspection caps.
  function bearing([x,y], r, depth) {
    b.cylinder({ axis: 'z', at: [x,y,-depth/2], h: depth, r: r*.78, seg: 20, ribs: 8 });
    for (const side of [-1,1]) {
      b.cylinder({ axis: 'z', at: [x,y,side*depth/2-.12], h: .24, r, seg: 24, ribs: 8 });
      b.circle({ axis: 'z', at: [x,y,side*(depth/2+.13)], r: r*.48, seg: 16 });
      const z=side*(depth/2+.13);
      b.cylinder({axis:'z',at:[x,y,z-.055],h:.11,r:r*.48,seg:16,ribs:4,caps:true});
      for (const index of R(6)) {
        const angle=index*Math.PI/3;
        b.circle({axis:'z',at:[x+r*.74*Math.cos(angle),y+r*.74*Math.sin(angle),z],r:.078*r,seg:6});
      }
    }
  }
  function spar(start, end, width, depth) {
    const angle = Math.atan2(end[1]-start[1],end[0]-start[0]);
    const length = Math.hypot(end[0]-start[0],end[1]-start[1]);
    b.push({ t: start, r: [0,0,angle*180/Math.PI] });
    const profiles = [[.45,.62],[1.25,1],[length-1.2,.77],[length-.42,.55]];
    const rings = profiles.map(([x,s]) => [[x,-s*width,-depth],[x,s*width,-depth],[x,s*width,depth],[x,-s*width,depth]]);
    rings.forEach(ring => b.poly(ring,true));
    for (let i=1; i<rings.length; i++) {
      for (const j of R(4)) b.line(rings[i-1][j],rings[i][j]);
      for (const j of [1,3]) {
        const k=(j+1)%4;
        b.face([rings[i-1][j],rings[i-1][k],rings[i][k],rings[i][j]]);
      }
    }
    // A perforated box beam. The side webs leave two radiused access slots
    // with visible return lips; viewed along Z the opposite web can be seen.
    function halfHeight(x) {
      const right=profiles.findIndex(([pos])=>pos>=x);
      if (right<=0) return width*profiles[right<0?profiles.length-1:0][1];
      const [x0,h0]=profiles[right-1], [x1,h1]=profiles[right];
      return width*(h0+(h1-h0)*(x-x0)/(x1-x0));
    }
    const slots=[[1.75,length*.48],[length*.55,length-1.65]];
    const stations=[...new Set([...profiles.map(([x])=>x),...slots.flatMap(([l,r])=>[l,l+.31,r-.31,r])])].sort((a,c)=>a-c);
    for (const z of [-depth,depth]) {
      for (let i=1;i<stations.length;i++) {
        const x0=stations[i-1],x1=stations[i], slot=slots.find(([l,r])=>x0>=l && x1<=r);
        const span=x=>slot ? Math.min(1,(x-slot[0])/.31,(slot[1]-x)/.31)*.60*halfHeight(x) : 0;
        const h0=halfHeight(x0),h1=halfHeight(x1),v0=span(x0),v1=span(x1);
        for (const sign of [1,-1]) {
          const a=[x0,sign*v0,z],d=[x1,sign*v1,z];
          b.face([[x0,sign*h0,z],[x1,sign*h1,z],d,a]);
          if (slot) {
            const lip=[a[0],a[1],z*.78], end=[d[0],d[1],z*.78];
            b.line(a,d).line(lip,end).face([a,d,end,lip]);
          }
        }
      }
    }
    for (const z of [-depth*.48,depth*.48]) {
      b.poly([[.65,-.62*width,z],[1.4,-width-.25,z],[length-1.25,-.8*width-.25,z],[length-.65,-.6*width,z]]);
      for (const x of [2.3,length*.51,length-2]) b.line([x,-halfHeight(x),z],[x,-halfHeight(x)-.26,z]);
    }
    b.pop();
  }

  b.part('shoulder', { zh: '肩部回转轴', en: 'Shoulder Joint' });
  bearing(shoulder,1.21,2.22);
  b.part('upperArm', { zh: '上臂承力梁', en: 'Upper Boom' });
  spar(shoulder,elbow,.84,.6);
  b.part('elbow', { zh: '肘部铰轴', en: 'Elbow Bearing' });
  bearing(elbow,1.09,1.68);
  b.part('forearm', { zh: '前臂伸出梁', en: 'Forearm' });
  spar(elbow,wrist,.65,.44);
  b.part('wrist', { zh: '腕部滚转头', en: 'Roll Wrist' });
  bearing(wrist,.74,1.17);
  b.lathe({ axis: 'x', at: wrist, profile: [[.58,.12],[.66,.64],[.66,1.02],[.50,1.09],[.50,1.43]], seg: 20, ribs: 8 });
  // A fixed inspection camera looks down the jaws past the rotating chuck.
  // Its line of sight aims at the gauge. Two ears close the load path back
  // to the wrist shell; lens and asymmetric hood make roll easy to see.
  const eye=[7.11,9.02,.70], aim=[9.85,7.90,0];
  const sight=aim.map((v,i)=>v-eye[i]);
  const yaw=-Math.atan2(sight[2],sight[0])*180/Math.PI;
  const tilt=Math.atan2(sight[1],Math.hypot(sight[0],sight[2]))*180/Math.PI;
  for(const x of [6.61,6.96]) b.truss({from:[x,8.40,.27],to:[x,8.96,.72],w:.18,bays:1});
  b.push({t:eye,r:[0,yaw,0]}).push({r:[0,0,tilt]});
  b.box({w:.84,h:.52,d:.62,at:[-.23,-.26,0]});
  b.lathe({axis:'x',profile:[[.20,.17],[.28,.21],[.28,.49],[.205,.49],[.17,.30]],seg:12,ribs:4});
  b.circle({axis:'x',at:[.31,0,0],r:.145,seg:12});
  b.pop().pop();
  const bezelPoint=(x,r,a)=>[x,7.9+r*Math.cos(a),r*Math.sin(a)];
  for(const i of R(9)){
    const a=(i-4)*Math.PI/12;
    b.line(bezelPoint(7.02,.665,a),bezelPoint(i%2?6.93:6.81,.669,a));
  }
  b.part('grapple', { zh: '三指抓具', en: 'Three-Jaw Grapple' });
  b.lathe({axis:'x',at:wrist,profile:[[.53,1.05],[.66,1.11],[.66,1.38],[.58,1.42]],seg:18,ribs:6});
  // The witness tooth and the palm belong to the same output spindle.
  const tooth=[[7.06,8.56,0],[7.35,8.57,-.12],[7.35,8.57,.12]];
  b.poly(tooth,true).face(tooth);
  b.cylinder({ axis: 'x', at: [7.4,7.9,0], h: .36, r: .72, seg: 18, ribs: 6 });
  const padX=2.09, padRadius=.65, pinRadius=.46, gripAngle=8;
  const jawDrives=[];
  for (const i of R(3)) {
    b.push({ t: [7.73,7.9,0], r: [i*120,0,0] });
    b.cylinder({axis:'z',at:[0,.46,-.28],r:.23,h:.56,seg:12,ribs:4,caps:true});
    const fingers=b.group(()=>{
      const stations=[[-.12,.34,.58],[.38,.47,.80],[.85,1.12,1.48],[1.75,1.04,1.42],[2.16,.66,.91]];
      const ribs=stations.map(([x,low,high])=>[[x,low,-.16],[x,high,-.16],[x,high,.16],[x,low,.16]]);
      ribs.forEach((ring,j)=>{
        b.poly(ring,true);
        if (!j) return;
        const prev=ribs[j-1];
        ring.forEach((p,k)=>{
          const next=(k+1)%4;
          b.line(prev[k],p).face([prev[k],prev[next],ring[next],p]);
        });
      });
      b.face(ribs[0]).face(ribs[ribs.length-1]);
      // At full closure the pad face lies parallel to the mandrel flat.
      b.push({t:[padX,padRadius,0],r:[0,0,gripAngle]});
      b.box({w:.33,h:.10,d:.39,at:[0,0,0]});
      b.pop();
    });
    const a=i*2*Math.PI/3;
    jawDrives.push({vertices:fingers,kind:'swing',axis:[0,-Math.sin(a),Math.cos(a)],
      pivot:[7.73,7.9+pinRadius*Math.cos(a),pinRadius*Math.sin(a)],amount:gripAngle,period:9});
    b.pop();
  }
  b.part('mandrel',{zh:'掌盘校准芯棒',en:'Palm-mounted gauge mandrel'});
  const jawAngle=gripAngle*Math.PI/180;
  const gaugeFlat=pinRadius-padX*Math.sin(jawAngle)+(padRadius-pinRadius)*Math.cos(jawAngle);
  const contactX=7.73+padX*Math.cos(jawAngle)+(padRadius-pinRadius)*Math.sin(jawAngle);
  b.lathe({axis:'x',at:[7.70,7.9,0],profile:[[.29,0],[.29,.16],[.16,.24],[.16,1.54],[.22,1.74],[.22,1.95]],seg:14,ribs:4});
  const gaugeRing=(x,flat)=>R(6).map(i=>{
    const a=(i+.5)*Math.PI/3, r=flat/Math.cos(Math.PI/6);
    return [x,7.9+r*Math.cos(a),r*Math.sin(a)];
  });
  const gauge=[gaugeRing(contactX-.34,gaugeFlat*.81),gaugeRing(contactX-.22,gaugeFlat),
    gaugeRing(contactX+.22,gaugeFlat),gaugeRing(contactX+.33,gaugeFlat*.81)];
  for(const [j,ring] of gauge.entries()){
    b.poly(ring,true);
    if(!j) continue;
    for(const i of R(6)){
      const next=(i+1)%6, previous=gauge[j-1];
      b.face([previous[i],ring[i],ring[next],previous[next]]).line(previous[i],ring[i]);
    }
  }
  b.face(gauge[0]).face(gauge.at(-1));
  const model=b.done();
  model.study={
    drive:'腕爪联动校验',note:'腕侧相机对着芯棒。掌盘沿前臂末端的纵轴滚转，外圈齿标跟着三指转；闭合时三块指腹各贴一个校准面。',
    checkpoints:[{seconds:2.25,label:'张爪正滚'},{seconds:6.75,label:'合爪反滚'}],
    materials:{base:'shell',shoulder:'joint',upperArm:'frame',elbow:'joint',forearm:'shell',wrist:'joint',grapple:'optic',mandrel:'shell'},
    joints:[
      {parts:['forearm','wrist','grapple','mandrel'],kind:'swing',axis:'z',pivot:elbow,amount:14,period:9},
      {parts:['wrist','grapple','mandrel'],kind:'swing',axis:'z',pivot:wrist,amount:-14,period:9},
      {parts:['grapple','mandrel'],kind:'swing',axis:'x',pivot:wrist,amount:43,period:9},
      ...jawDrives
    ]
  };
  return model;
}

/* Four hinged solar leaves open along X. The hinge shafts run along Z;
   the gaps between the cell blankets expose the folding mechanism. */
function solarWing() {
  const b = geo.builder('solarWing', { zh: '折展式太阳翼', en: 'Deployable Solar Array' });
  b.part('bus', { zh: '星体设备舱', en: 'Equipment Bus' });
  b.lathe({ profile: [[1.18,-1.85],[1.52,-1.5],[1.52,1.55],[1.16,1.85]], seg: 8, ribs: 8 });
  b.cylinder({ r: .78, h: .38, at: [0,1.85,0], seg: 16, ribs: 8 });
  for (const z of [-1.5,1.5]) {
    b.box({ w: 1.3, h: 1.72, d: .18, at: [0,0,z] });
    for (const y of [-.57,-.20,.17,.54]) b.line([-.52,y,z*1.07],[.52,y,z*1.07]);
  }
  b.part('drive', { zh: '双翼驱动座', en: 'Array Drive' });
  b.cylinder({ axis: 'x', r: .53, at: [-2,0,0], h: 4, seg: 16, ribs: 8 });
  function hinge(x,z,length) {
    b.cylinder({ axis: 'z', r: .16, at: [x,0,z-length/2], h: length, seg: 10, ribs: 5 });
  }
  const trackingDrives=[];
  for (const side of [-1,1]) {
    // The stator remains with the bus. Its carrier rotates about the X
    // journal, carrying the transverse folding knuckle at x = ±2.
    b.cylinder({axis:'x',r:.68,h:.26,at:[side*1.56-.13,0,0],seg:16,ribs:6,caps:true});
    const carrier=b.group(()=>{
      b.cylinder({axis:'x',r:.43,h:.34,at:[side*1.80-.17,0,0],seg:12,ribs:6});
      b.box({w:.28,h:.42,d:1.86,at:[side*1.96,-.21,0]});
      for (const z of [-.84,.84]) hinge(side*2,z,.36);
      // Inboard barrels at ±2.45 need a load path too. A fork reaches the
      // two outboard journals; retaining ears straddle the panel knuckle.
      for(const end of [-1,1]){
        const x=side*2, z=end*2.45;
        b.truss({from:[side*1.79,-.15,end*.48],to:[side*1.86,-.15,z],w:.27,bays:3});
        b.truss({from:[side*1.65,.17,end*.35],to:[side*1.86,-.15,z],w:.15,bays:2});
        for(const dz of [-.43,.43]){
          hinge(x,z+dz,.18);
          b.box({w:.27,h:.12,d:.20,at:[side*1.91,-.14,z+dz]});
        }
        b.cylinder({axis:'z',r:.081,h:1.08,at:[x,0,z-.54],seg:8,ribs:3});
      }
      b.box({w:.16,h:.14,d:.20,at:[side*1.88,.39,0]});
    });
    const prefix=side<0?'port':'starboard';
    const motion={kind:'swing',axis:'x',pivot:[side*2,0,0],amount:29,period:15};
    trackingDrives.push({...motion,vertices:carrier},{
      ...motion,parts:[prefix+'Inner',prefix+'Outer',prefix+'Bridge',prefix+'Pad']
    });
  }
  function leaf(side, root, length, inner) {
    const xx=u=>side*(root+u), rim=3.16;
    const clip=inner ? .16 : .61;
    const edge=[[.10,-rim+.20],[.30,-rim],[length-.1-clip,-rim],[length-.1,-rim+clip],
      [length-.1,rim-clip],[length-.1-clip,rim],[.30,rim],[.10,rim-.20]];
    for (let i=0;i<edge.length;i++) {
      const [u,z]=edge[i],[v,s]=edge[(i+1)%edge.length];
      const a=[xx(u),-.13,z],d=[xx(v),-.13,s],top=[xx(u),.03,z],end=[xx(v),.03,s];
      b.line(a,d).line(top,end).line(a,top).face([a,d,end,top]);
    }
    // Independent cell blankets hang inside the perimeter rails. Clear
    // expansion slots reveal the shallow folded section of the rear spar.
    for (const z of [-1.52,1.52]) {
      for (let j=0;j<3;j++) {
        const u=.40+j*1.77;
        const cellLength=!inner && j===2?1.49:1.67;
        const center=xx(u+cellLength/2);
        b.box({w:cellLength,h:.088,d:2.55,at:[center,-.013,z]});
        b.panel({plane:'xz',w:cellLength-.08,h:2.43,nx:3,ny:5,at:[center,.083,z]});
        for (const s of [-1,1]) b.line([center,.035,z+s*1.28],[center,-.065,z+s*1.5]);
      }
    }
    // Central torque spar and backing triangles connect to the barrel sockets.
    b.truss({from:[xx(.16),-.18,0],to:[xx(length-.16),-.18,0],w:.28,bays:4});
    for (const z of [-2.66,2.66]) {
      b.truss({from:[xx(.28),-.09,z],to:[xx(length/2),-.44,0],w:.095,bays:2});
      b.truss({from:[xx(length/2),-.44,0],to:[xx(length-.32),-.09,z],w:.095,bays:2});
    }
    // Each pair of cell blankets feeds its own junction box on the back.
    // The clipped corner and connector differ from the uninterrupted front
    // grid, so observers can identify the reverse even at oblique angles.
    for(const s of [-1,1]){
      const jx=xx(1.19), jz=s*.85;
      b.box({w:.96,h:.32,d:.64,at:[jx,-.42,jz]});
      b.box({w:1.04,h:.095,d:.70,at:[jx,-.45,jz]});
      for(const j of R(3)){
        const u=1.23+j*1.77, lane=s*(.55+j*.12);
        b.poly([[xx(u),-.12,s*1.40],[xx(u),-.30,s*1.12],[xx(u-.26),-.31,lane],[jx,-.31,lane]]);
      }
      b.poly([[xx(.81),-.35,jz],[xx(.53),-.35,jz],[xx(.31),-.17,s*1.15],[xx(0),0,s*1.15]]);
    }
    for (const z of [-2.45,2.45]) {
      hinge(side*root,z,.64);
      b.box({w:.44,h:.15,d:.46,at:[xx(.19),-.14,z]});
      if (inner) {
        // Staggered inner and outer knuckles share the same axle.
        for (const dz of [-.42,.42]) hinge(side*(root+length),z+dz,.18);
        b.cylinder({axis:'z',r:.085,h:.99,at:[side*(root+length),0,z-.50],seg:8,ribs:3});
        b.box({w:.34,h:.14,d:1.03,at:[xx(length-.21),-.14,z]});
      }
    }
    if (inner) {
      hinge(side*root,0,1.13);
      b.cylinder({axis:'z',r:.095,h:1.94,at:[side*root,0,-.97],seg:10,ribs:4});
    } else {
      b.box({w:.65,h:.24,d:.32,at:[xx(.43),-.04,0]});
      // Two exposed insulation folds at the tip make the outboard leaf legible.
      for (const z of [-1.58,1.58]) b.box({w:.20,h:.22,d:.68,at:[xx(length-.28),-.10,z]});
    }
  }
  for (const [side,id,zh,en] of [[-1,'port','左','Port'],[1,'starboard','右','Starboard']]) {
    b.part(id+'Inner', { zh:zh+'内翼板', en:en+' Inner Leaf' });
    leaf(side,2,6,true);
    b.part(id+'Outer', { zh:zh+'外翼板', en:en+' Outer Leaf' });
    leaf(side,8,6,false);
    // The inner bridge opens downwards; the outboard wear block meets it
    // from below only at full extension. The block's plinth stays with the leaf.
    const seam=side*8;
    b.part(id+'Bridge',{zh:zh+'翼止挡叉桥',en:en+' Stop Bridge'});
    for(const edge of [-1,1]) {
      const profile=[[-.78,.05],[-.44,.60],[.64,.60],[.64,.43],[-.32,.43],[-.59,.05]];
      const cheeks=[.24,.30].map(d=>profile.map(([u,y])=>[seam+side*u,y,edge*d]));
      for(const face of cheeks) {
        b.poly(face,true).face([face[0],face[1],face[4],face[5]]).face([face[1],face[2],face[3],face[4]]);
      }
      for(let i=0;i<profile.length;i++){
        const j=(i+1)%profile.length;
        b.face([cheeks[0][i],cheeks[0][j],cheeks[1][j],cheeks[1][i]]);
      }
      b.box({w:.31,h:.07,d:.14,at:[seam-side*.68,0,edge*.27]});
    }
    b.box({w:.38,h:.14,d:.48,at:[seam+side*.44,.43,0]});
    b.part(id+'Pad',{zh:zh+'翼耐磨垫',en:en+' Wear Pad'});
    b.box({w:.34,h:.23,d:.33,at:[seam+side*.44,.20,0]});
  }
  const model=b.done();
  model.study={
    drive:'双翼对日校姿',note:'沿翼缝找到银灰叉桥。外翼伸平时，金色耐磨垫从下方贴上桥面。整翼跟踪时两面一起转，根部叉架带着横销走。',
    checkpoints:[{seconds:3.75,label:'正向偏转'},{seconds:11.25,label:'反向偏转'}],
    materials:{bus:'shell',drive:'joint',portInner:'surface',portOuter:'surface',starboardInner:'surface',starboardOuter:'surface',
      portBridge:'steel',starboardBridge:'steel',portPad:'joint',starboardPad:'joint'},
    joints:trackingDrives
  };
  return model;
}

/* Registry — keep catalogue in sync (id, zh, en, film, note, view?, buildOrder?). */
export const models = {
  engine,
  lunarEngine,
  navigator,
  navigatorRing: navigatorRingSegment,
  elevator,
  ark,
  quantum550w,
  carrier,
  earth,
  moon,
  dish,
  manipulator,
  solarWing,
};

export const catalogue = [
  { id: 'engine', zh: '行星发动机 · 一号试验机', en: 'No. 1 Planetary Test Engine', film: 'WE2', note: '加蓬一号的七条宽腿落在环坝内。喷口有三个固定弧尺，指耳随外瓣内收、外张。', view: { yaw: -24, pitch: 22, zoom: 1.16 }, buildOrder: 'y' },
  { id: 'lunarEngine', zh: '逐月卫星发动机 · 一号试验机', en: 'No. 1 Lunar Test Engine', film: 'WE2', note: '坎帕努斯环形山剖段，中央机体向前开十一口。下方双扇防护顶滑开后，可看见凹入坝底的席位。', view: { yaw: -26, pitch: 24, zoom: 1.14 }, buildOrder: 'part' },
  { id: 'navigator', zh: '领航员国际空间站', en: 'Navigator Space Station', film: 'WE1 · WE2', note: '前后主环及两只舱环各有轮辐、承座和零位标记，沿固定桁轴作分组联试。转向、周期及检修机构为演示推演。', view: { yaw: -29, pitch: 15, zoom:1.12 }, buildOrder: 'part' },
  { id: 'elevator', zh: '太空电梯', en: 'Space Elevator', film: 'WE2', note: '三组缆束连接海上基座与轨道船坞。九台客货轿厢分道升降、交会、轮流在两端靠泊。', view: { yaw: -22, pitch: 10 }, buildOrder: 'y' },
  { id: 'ark', zh: '方舟空间站建造船坞', en: 'Ark Station Construction Dock', film: 'WE2 · 前期概设', note: '三束主缆贯穿固定环架。检修滑台沿近侧双轨把量头送入校验座，粗肩止于座口。', view: { yaw: -24, pitch: 29, zoom:1.08 }, buildOrder: 'y' },
  { id: 'quantum550w', zh: 'MOSS 悬挂终端', en: 'MOSS Overhead Terminal', film: 'WE2', note: '550W 悬挂观察终端，偏置吊臂承托机头，正面配主镜与独立指示灯。', view: { yaw: -25, pitch: -8 }, buildOrder: 'part' },
  { id: 'carrier', zh: '箱式运载车', en: 'Box Transporter', film: 'WE1 · 箱式概设', note: '偏置驾驶位、低牵引颈、前额悬伸的三轴箱体。', view: { yaw: 43, pitch: 7, zoom:1.74 }, buildOrder: 'part' },
  { id: 'earth', zh: '地球', en: 'Earth', film: '天体观测', note: '东经 95° 赤道样点随海岸穿过固定晨昏线。日向箭头与表面光照共用同一方向。', view: { yaw: -16, pitch: 14 }, buildOrder: 'y' },
  { id: 'moon', zh: '月球', en: 'Moon', film: '天体观测 · WE2 站址', note: '月面推扫演示。沿镜筒找到贴地的成像幅线，跟至坎帕努斯环形山。', view: { yaw: 3, pitch: -15 }, buildOrder: 'y' },
  { id: 'dish', zh: '北弧深空天线', en: 'North Arc Antenna', film: '原创扩展', note: '拼片碟面与轴后配重共用耳轴。对照固定扇尺，看方位归零后的两个仰角。', view: { yaw: -67, pitch: 13 }, buildOrder: 'part' },
  { id: 'manipulator', zh: '轨道检修机械臂', en: 'Orbital Service Arm', film: '原创扩展', note: '腕侧观察头对准校验芯棒。看掌盘相对相机滚转，再看三指与校准面之间的间隙。', view: { yaw: -24, pitch: 18, zoom: 1.10 }, buildOrder: 'part' },
  { id: 'solarWing', zh: '折展式太阳翼', en: 'Deployable Solar Array', film: '原创扩展', note: '叉形驱动头跨接两端根铰。内外翼摊平后，止挡桥和抵接垫一起随翼面转动。', view: { yaw: -22, pitch: 30, zoom: 1.07 }, buildOrder: 'part' },
];
