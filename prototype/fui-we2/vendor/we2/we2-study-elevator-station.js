// Local engineering study of the offshore terminal. The deck carries three
// cable pylons and three banks of four launcher towers. The main launch
// pits sit under the inner lane of each three-car bundle.
const circle=2*Math.PI;
const sequence=n=>Array.from({length:n},(_,i)=>i);

function loft(b,rings,drawSeams=true) {
  b.face(rings[0]).face(rings[rings.length-1]);
  for(const ring of rings) b.poly(ring,true);
  for(let k=1;k<rings.length;k++){
    const a=rings[k-1],c=rings[k];
    for(const [i,p] of a.entries()){
      const j=(i+1)%a.length;
      b.face([p,a[j],c[j],c[i]]);
      if(drawSeams) b.line(p,c[i]);
    }
  }
}

// A level octagonal cross-section with broad faces and small edge bevels.
function shoe(x,y,z,length,width,bevel) {
  const l=length/2,w=width/2,d=Math.min(bevel,l*.6,w*.6);
  return [[-l+d,-w],[l-d,-w],[l,-w+d],[l,w-d],[l-d,w],[-l+d,w],[-l,w-d],[-l,-w+d]]
    .map(([dx,dz])=>[x+dx,y,z+dz]);
}

function girder(b,a,c,width,depth) {
  const axis=c.map((v,i)=>v-a[i]);
  const n=axis.map(v=>v/Math.hypot(...axis));
  const ref=Math.abs(n[1])<.95 ? [0,1,0] : [0,0,1];
  const cross=(v,w)=>[v[1]*w[2]-v[2]*w[1],v[2]*w[0]-v[0]*w[2],v[0]*w[1]-v[1]*w[0]];
  const side=cross(n,ref), u=side.map(v=>v/Math.hypot(...side)), v=cross(n,u);
  const section=p=>[[-1,-1],[1,-1],[1,1],[-1,1]].map(([h,j])=>
    p.map((x,i)=>x+(width*h*u[i]+depth*j*v[i])/2));
  loft(b,[section(a),section(c)]);
}

function deckRing(b,profile,segments,divisions,gallery=false) {
  const point=(r,y,i)=>[r*Math.cos(circle*i/segments),y,r*Math.sin(circle*i/segments)];
  for(const [r,y] of profile) b.poly(sequence(segments).map(i=>point(r,y,i)),true);
  for(const [j,[r,y]] of profile.entries()){
    const [rr,yy]=profile[(j+1)%profile.length];
    for(const i of sequence(segments)){
      if(gallery && j===2 && (i%8===1 || i%8===2)){
        // Two sheltered service bays share each eighth-circle seawall run.
        // Roof, sill and reveal have depth; the inner wall remains watertight.
        const mouth=[point(r,y,i),point(r,y,i+1),point(rr,yy,i+1),point(rr,yy,i)];
        const inner=[point(r-.68,y+.08,i+.08),point(r-.68,y+.08,i+.92),
          point(rr-.68,yy-.12,i+.92),point(rr-.68,yy-.12,i+.08)];
        b.part('stationService',{zh:'环台机务廊与泵舱',en:'Service gallery and pump houses'});
        b.face(inner).poly(inner,true);
        b.part('anchor');
        for(const k of [0,1,2,3]){
          const n=(k+1)%4;
          b.face([mouth[k],mouth[n],inner[n],inner[k]]).line(mouth[k],inner[k]);
        }
        continue;
      }
      b.face([point(r,y,i),point(r,y,i+1),point(rr,yy,i+1),point(rr,yy,i)]);
      if(i%divisions===0) b.line(point(r,y,i),point(rr,yy,i));
    }
  }
}

function seaPlatform(b) {
  b.part('anchor',{zh:'环形承台与径向栈桥',en:'Annular caisson and access piers'});
  deckRing(b,[[5.45,.52],[10.62,.52],[11.14,.93],[11.14,1.68],[10.84,1.92],
    [7.95,1.92],[7.71,2.19],[5.66,2.19],[5.45,1.94]],48,4,true);
  // The shadow band under the projecting perimeter does not close the shaft.
  deckRing(b,[[9.21,.59],[10.42,.59],[10.62,.34],[10.62,.05],[9.33,.05]],48,8);
  for(const sector of sequence(6)){
    b.push({r:[0,-(sector*60+30),0]});
    b.part('damperDeck',{zh:'水下阻尼舱与支承墩',en:'Submerged damper caissons'});
    loft(b,[shoe(9.0,-2.15,0,2.45,2.92,.52),shoe(9.0,-1.76,0,2.69,3.28,.56),
      shoe(9.0,-.81,0,2.69,3.28,.56),shoe(9.0,-.64,0,2.36,2.87,.42)]);
    for(const z of [-.82,.82]){
      b.cylinder({r:.31,h:1.50,seg:8,ribs:2,at:[9.0,-.70,z]});
      b.cylinder({r:.42,h:.27,seg:8,ribs:2,at:[9.0,.34,z]});
    }
    b.part('anchor');
    if(sector%2===0){
      loft(b,[shoe(11.43,1.04,0,2.60,1.23,.26),shoe(11.68,1.50,0,3.0,1.65,.28),
        shoe(11.68,1.74,0,3.0,1.65,.28)]);
      for(const z of [-.57,.57]) girder(b,[10.81,.35,z],[12.62,1.34,z],.22,.23);
      b.part('stationService');
      // Three shore-access heads land behind the radial outer quays. The
      // paired Plant Rooms stand clear of the centre aisle between them.
      for(const s of [-1,1]){
        loft(b,[shoe(9.15,1.92,s*1.10,2.40,1.33,.22),shoe(9.15,2.15,s*1.10,2.25,1.25,.18),
          shoe(9.04,2.94,s*1.10,1.99,1.25,.18),shoe(8.99,3.04,s*1.10,1.81,1.13,.16)]);
        const panel=(dx,y)=>[9.06+dx,y,s*1.73];
        b.poly([panel(-.55,2.29),panel(.53,2.29),panel(.46,2.77),panel(-.55,2.77)],true);
        for(const y of [2.42,2.55,2.68]) b.line(panel(-.44,y),panel(.34,y));
        b.box({w:.40,h:.20,d:.64,at:[8.78,3.02,s*1.12]});
      }
      // A grated apron and a broken edge stripe mark the three service
      // approaches. Leave the central path between the pump rooms open.
      const grate=[[10.34,1.945,-.48],[11.02,1.945,-.48],[11.02,1.945,.48],[10.34,1.945,.48]];
      b.face(grate).poly(grate,true);
      for(const z of [-.32,-.16,0,.16,.32]) b.line([10.40,1.952,z],[10.96,1.952,z]);
      for(const side of [-1,1]){
        b.part('stationService');
        for(const x of [11.45,12.10,12.72]) b.box({w:.09,h:.46,d:.09,at:[x,1.74,side*.65]});
        b.box({w:1.39,h:.075,d:.075,at:[12.08,2.18,side*.65]});
        b.part('stationTrim',{zh:'缆头锁套与站端标识',en:'Socket collars and berth markings'});
        for(const x of [11.52,12.20]) {
          const stripe=[[x,1.752,side*.38],[x+.43,1.752,side*.38],[x+.43,1.752,side*.48],[x,1.752,side*.48]];
          b.face(stripe);
        }
      }
    } else {
      loft(b,[shoe(10.21,1.92,0,1.08,2.4,.21),shoe(10.21,2.44,0,.91,2.12,.22)]);
    }
    b.pop();
  }
}

function cablePylon(b,angle) {
  b.push({r:[0,-angle,0]});
  b.part('towerPiers',{zh:'主塔斜墩与塔帽',en:'Battered pylons and cable heads'});
  loft(b,[shoe(7.69,1.84,0,5.35,3.62,.60),shoe(7.62,2.38,0,4.73,3.29,.49),
    shoe(7.28,3.26,0,3.64,2.82,.38)]);
  for(const s of [-1,1]){
    // The two raked webs carry the cable head independently. The window
    // between them remains open through both sides of the tower.
    const sections=[[7.48,2.68,1.03,3.95,.90],[7.16,4.24,1.15,3.12,.79],
      [6.23,8.15,.87,1.91,.58],[6.13,13.00,.55,1.39,.46],[6.13,14.41,.52,1.36,.48]];
    loft(b,sections.map(([x,y,z,l,w])=>shoe(x,y,s*z,l,w,.13)));
    girder(b,[9.43,2.29,s*1.24],[7.34,7.06,s*.98],.29,.40);
    const edge=(x,y,t)=>[x,y,s*t];
    const servicePlate=[edge(6.17,4.44,1.56),edge(7.98,4.44,1.56),
      edge(6.99,7.16,1.28),edge(6.05,7.16,1.28)];
    b.face(servicePlate).poly(servicePlate,true);
    b.poly([edge(6.23,4.68,1.55),edge(7.56,4.68,1.55),edge(6.97,6.52,1.365)]);
  }
  girder(b,[6.09,4.61,-1.02],[6.09,7.51,.80],.31,.26);
  girder(b,[6.09,7.51,.80],[6.09,11.98,-.57],.25,.26);
  b.box({w:1.78,h:.26,d:2.09,at:[6.19,7.76,0]});
  // A deep saddle receives the three separated stay heads. An inspection
  // recess remains visible between the cap and the crossbar below.
  loft(b,[shoe(6.13,12.91,0,1.50,1.52,.14),shoe(6.13,13.28,0,1.54,1.62,.14)]);
  loft(b,[shoe(6.13,14.17,0,1.60,1.82,.23),shoe(6.13,14.65,0,1.29,1.61,.18)]);
  for(const t of [-.46,0,.46]){
    b.part('stationTrim');
    b.cylinder({r:.193,h:.30,seg:8,ribs:0,at:[6.13,14.60,t]});
    b.part('towerCables',{zh:'主塔承力索与锚套',en:'Main tower stays and terminations'});
    b.lathe({profile:[[.145,14.87],[.156,15.18],[.092,15.68]],seg:8,ribs:2,at:[6.13,0,t]});
    // The offshore section is vertical. Above the compressed orbital dock
    // the model joins the narrower terminal with a separate cable reach.
    const knots=[[6.13,15.65,t],[6.13,42.20,t],[1.70,52.05,t*.54]];
    for(let i=1;i<knots.length;i++) girder(b,knots[i-1],knots[i],.088,.088);
  }
  b.pop();
}

function launchTowers(b,lanes) {
  b.part('launchBanks',{zh:'三组发射架与托臂',en:'Three launcher banks and support arms'});
  for(const [x,z] of lanes){
    // The ends of these beams are built into the launch pit, leaving an
    // unobstructed central shaft. Four towers stand on each rectangular rim.
    for(const side of [-1,1]){
      // The launch pit is inside the annular caisson. Radial floor girders
      // extend from both corners of the pit into the surrounding ring.
      const cornerX=x+side*1.97,cornerZ=z+Math.sign(z)*1.51;
      const radialLength=Math.hypot(cornerX,cornerZ);
      girder(b,[cornerX,1.66,cornerZ],[cornerX/radialLength*6.1,1.66,cornerZ/radialLength*6.1],.55,.60);
      b.box({w:.59,h:.62,d:3.52,at:[x+side*1.97,1.67,z]});
      b.box({w:4.60,h:.44,d:.53,at:[x,1.72,z+side*1.51]});
      for(const end of [-1,1]){
        const fore=z+end*1.39;
        const root=x+side*2.0, knee=x+side*1.84,head=x+side*1.62;
        loft(b,[shoe(root,2.05,fore,.96,.79,.16),shoe(root,2.65,fore,.91,.70,.13),
          shoe(knee,4.85,fore,.59,.57,.10),shoe(head,6.29,fore,.53,.56,.08)]);
        for(const cheek of [-1,1]){
          girder(b,[head,6.17,fore+cheek*.20],[head-side*.26,7.27,fore+cheek*.20],.18,.21);
          girder(b,[root+side*.29,2.72,fore+cheek*.23],[knee+side*.42,4.28,fore+cheek*.20],.15,.18);
        }
        b.cylinder({r:.20,h:.69,seg:10,ribs:2,axis:'z',at:[head-side*.25,7.13,fore-.345]});
        girder(b,[head-side*.23,7.12,fore],[head-side*.72,6.67,fore],.27,.29);
        b.part('stationTrim');
        b.box({w:.48,h:.14,d:.59,at:[knee,4.95,fore]});
        b.part('launchBanks');
      }
    }
  }
}

function secondBerth(b,lane) {
  b.part('berthDeck',{zh:'二号低位靠泊平台',en:'Second lane landing'});
  const [x,z]=lane,centre=x-.85,mouth=z+1.66;
  const end=mouth+2.25;
  // The first car has its own moving passenger bridge. This is a separate
  // fixed threshold at the second lane, clear of the moving shell.
  b.box({w:1.52,h:.20,d:end-mouth,at:[centre,8.73,(end+mouth)/2]});
  for(const s of [-1,1]){
    const edge=centre+s*.69;
    b.box({w:.12,h:.89,d:.19,at:[edge,8.93,end-.18]});
    b.box({w:.09,h:.62,d:.11,at:[edge,8.93,mouth+.44]});
    girder(b,[edge,9.51,mouth+.44],[edge,9.72,end-.18],.085,.085);
    girder(b,[edge,8.84,mouth+.08],[edge,8.28,end-.30],.11,.17);
    girder(b,[edge,8.32,end-.20],[edge,8.85,end-.20],.12,.15);
    b.box({w:.23,h:6.80,d:.34,at:[edge,1.93,end-.21]});
    girder(b,[edge,3.03,end-.18],[edge,6.61,end-.99],.18,.20);
    girder(b,[edge,6.61,end-.99],[edge,8.76,mouth+.33],.18,.20);
    b.box({w:.40,h:.21,d:.57,at:[edge,1.90,end-.25]});
  }
  b.part('stationTrim');
  b.box({w:1.25,h:.045,d:.10,at:[centre,8.929,mouth+.11]});
}

export function buildElevatorStation(b,lanes) {
  seaPlatform(b);
  for(const angle of [90,210,330]) cablePylon(b,angle);
  launchTowers(b,lanes);
  secondBerth(b,lanes[1]);
}
