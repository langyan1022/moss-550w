// The study lays three independent lanes around each of the three cable
// heads. Positions are in the same +Z boarding frame as the detailed car.
export const elevatorLanes=[
  [-3.4,2.32],[3.4,2.32],[0,-3.61],
  [-8.65,.90],[8.65,.90],[-2.60,-7.40],
  [-7.80,4.85],[7.80,4.85],[2.60,-7.40]
];
const collectors=[[-1.64,.96],[1.64,.96],[0,-1.95]];
const bundleNames=['A','B','C'];
const bundlePaint=['liftAmber','liftJade','liftIce'];

export function addElevatorBundles(b,routes) {
  const materials={tether:'tetherAlloy',loadSocket:'liftMachine'};
  const groups=collectors.map((head,i)=>({
    name:bundleNames[i],part:'bundle'+bundleNames[i],finePart:'fibres'+bundleNames[i],
    lanes:routes.filter(route=>route.bundle===i+1).map(route=>route.number),
    head,paint:bundlePaint[i]
  }));
  for(const route of routes) {
    const [x,z]=elevatorLanes[route.number-1],group=groups[route.bundle-1];
    const [headX,headZ]=group.head;
    const bank=route.lane-2;
    // Each lane has two exposed running guides. Behind each guide are eleven
    // load strands in two staggered ranks, all clear of the wheel housings.
    const guideZ=z-.99, loadZ=z-1.53,topZ=headZ+bank*.29;
    for(const side of [-1,1]){
      const gx=x+side*.92,topX=headX+side*.27;
      b.part('tether',{zh:'九轨滚轮导索',en:'Nine twin running guides'});
      b.cylinder({r:.046,h:39.20,seg:4,ribs:2,at:[gx,2.95,guideZ]});
      b.line([gx,42.15,guideZ],[topX,52.30,topZ+.065]);
      b.part('loadSocket',{zh:'缆床与端部承索座',en:'Cable beds and end sockets'});
      b.box({w:.78,h:.26,d:.95,at:[gx,2.69,(guideZ+loadZ)/2]});
      b.cylinder({r:.14,h:.38,seg:6,ribs:2,at:[gx,2.84,guideZ]});
      b.cylinder({r:.14,h:.40,seg:6,ribs:2,at:[gx,41.97,guideZ]});
      for(const y of [2.90,42.00]){
        b.box({w:.67,h:.25,d:.23,at:[gx,y,loadZ]});
      }
      for(let strand=-5;strand<=5;strand++){
        const fine=strand!==0;
        const id=fine ? group.finePart : group.part;
        b.part(id,{zh:group.name+' 束 · '+(fine?'承力细缆':'主承力缆'),
          en:'Bundle '+group.name+(fine?' / load strands':' / lead strands')});
        materials[id]=fine ? 'tetherFibre' : group.paint;
        const dx=strand*.055, dz=(Math.abs(strand)%2 ? 1 : -1)*.055;
        b.poly([[gx+dx,2.95,loadZ+dz],[gx+dx,42.15,loadZ+dz],
          [topX+.37*dx,52.30,topZ-.075+.4*dz]]);
      }
      b.part('loadSocket');
      b.box({w:.29,h:.29,d:.23,at:[topX,52.21,topZ]});
    }
    // At the ground end the spreader bears on the launch pit or sea deck.
    b.part('loadSocket');
    b.box({w:2.66,h:.34,d:1.04,at:[x,2.39,z-1.27]});
    for(const side of [-1,1]) b.box({w:.34,h:.70,d:.74,at:[x+side*1.11,1.71,z-1.31]});
    b.box({w:2.64,h:.27,d:.21,at:[x,41.86,loadZ]});
    const clipZ=loadZ-.20;
    b.truss({from:[x,42.0,clipZ],to:[x*.74,43.25,clipZ*.74],w:.19,bays:2});
    b.truss({from:[x*.74,43.25,clipZ*.74],to:[0,43.25,0],w:.23,bays:2});
  }
  for(const [i,group] of groups.entries()){
    const [x,z]=group.head;
    b.part('loadSocket');
    b.box({w:1.07,h:.30,d:1.21,at:[x,52.24,z]});
    b.part(group.part);
    for(let slot=0;slot<=i;slot++)
      b.box({w:.15,h:.055,d:.20,at:[x-.25+slot*.25,52.535,z+.44]});
  }
  return {materials,filaments:{count:216,perLane:24,groups:groups.map(({head,paint,...group})=>group)}};
}

// In the side lanes the small landings stand on twin columns at the ground
// end and hang from a cantilever above the tallest passing roof at the dock.
export function addFleetLandings(b) {
  for(const [i,[x,z]] of elevatorLanes.entries()) {
    const cx=x-.85,sill=z+1.64,end=sill+.80;
    for(const upper of [false,true]) {
      if(!upper && i<2) continue;
      if(upper && i===3) continue; // The outboard docking bay is suspended separately.
      const y=upper?37.14:8.73;
      b.part(upper?'upperBerths':'berthDeck',upper ?
        {zh:'上端检修泊位',en:'Orbital service landings'} :
        {zh:'低位靠泊平台',en:'Lower landings'});
      b.box({w:1.40,h:.19,d:.80,at:[cx,y,end-.40]});
      for(const side of [-1,1]) {
        const px=cx+side*.64,pz=end-.08;
        if(upper) {
          b.box({w:.095,h:4.50,d:.12,at:[px,y+.19,pz]});
          const k=7.44/Math.max(.5,Math.hypot(px,pz));
          b.truss({from:[px,41.82,pz],to:[px*k,41.82,pz*k],w:.16,bays:2});
        } else {
          b.box({w:.16,h:y-1.71,d:.20,at:[px,1.71,pz]});
          b.box({w:.35,h:.20,d:.46,at:[px,1.72,pz]});
          const footRadius=Math.hypot(px,pz);
          if(footRadius<5.85 || footRadius>10.45){
            const seat=(footRadius<5.85?6.1:10.25)/footRadius;
            b.truss({from:[px*seat,1.74,pz*seat],to:[px,1.74,pz],w:.30,bays:2});
          }
        }
        b.truss({from:[px,y+.03,sill+.04],to:[px,upper ? y+.78 : y-.67,pz],w:.085,bays:1});
      }
      // Crew access is on the rear edge, away from the passing hull. The
      // upper landing's ladder continues to the suspended dock gallery.
      const low=upper?y+.18:1.95, high=upper?41.82:y+.87;
      for(const dx of [-.44,-.04]) b.line([cx+dx,low,end+.035],[cx+dx,high,end+.035]);
      for(let rung=low+.18;rung<high-.1;rung+=.43)
        b.line([cx-.44,rung,end+.035],[cx-.04,rung,end+.035]);
      b.poly([[cx+.10,y+.19,end-.035],[cx+.10,y+.84,end-.035],[cx+.64,y+.84,end-.035],[cx+.64,y+.19,end-.035]]);
    }
  }
}
