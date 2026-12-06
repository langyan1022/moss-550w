// The outer gallery is bolted to the pier. Its smaller inner gallery can
// retract over a fixed floor, clear of the cabin's vertical running envelope.
export function buildPassengerBridge(b,origin,travel) {
  const x=origin[0]-.85, floor=origin[1]-.37;
  const sill=origin[2]+1.56, stroke=1.16, lip=sill+stroke;
  const point=(dx,dy,z)=>[x+dx,floor+dy,z];
  const box=(dx,dy,z,w,h,d)=>b.box({at:point(dx,dy,z),w,h,d});
  const outerStart=lip+1.0, terminal=outerStart+2.55;
  b.part('boardingPier',{zh:'一号泊位与固定廊桥',en:'Berth 01 and outer boarding gallery'});
  box(0,-.23,(outerStart+terminal)/2,1.74,.26,terminal-outerStart);
  box(0,1.22,(outerStart+terminal)/2,1.80,.13,terminal-outerStart+.13);
  box(0,-.28,terminal+.46,2.35,.34,1.19);
  for (const side of [-1,1]) {
    box(side*.82,.02,(outerStart+terminal)/2,.10,.34,terminal-outerStart);
    for(const z of [outerStart+.04,outerStart+.86,terminal-.84,terminal-.04]) {
      box(side*.83,.04,z,.095,1.21,.12);
    }
    box(side*.84,.74,(outerStart+terminal)/2,.065,.065,terminal-outerStart);
    const deck=1.92, footHeight=.15;
    box(side*.71,deck-floor,terminal,.53,footHeight,.83);
    box(side*.71,deck+footHeight-floor,terminal,.28,floor-.20-deck-footHeight,.51);
    const brace=[point(side*.74,-.23,outerStart+.35),point(side*.74,-2.30,terminal)];
    b.truss({from:brace[0],to:brace[1],w:.17,bays:2});
  }
  b.part('boardingNose',{zh:'伸缩桥头与登厢门槛',en:'Telescoping gallery and threshold'});
  const innerLength=2.6;
  box(0,-.135,lip+innerLength/2,1.44,.135,innerLength);
  box(0,1.08,lip+innerLength/2,1.42,.10,innerLength);
  for(const side of [-1,1]) {
    box(side*.67,.01,lip+innerLength/2,.08,.25,innerLength);
    for(const z of [lip+.08,lip+.81,lip+innerLength-.07]) box(side*.67,.02,z,.09,1.06,.12);
    box(side*.68,.59,lip+innerLength/2,.055,.065,innerLength);
    box(side*.67,-.09,lip+.048,.11,1.21,.092);
    // A diagonal on the inner sleeve makes its overlap visible in side view.
    b.poly([point(side*.69,.28,lip+.17),point(side*.69,.95,lip+.74)]);
  }
  box(0,-.033,lip+.07,1.24,.033,.14);
  return {parts:['boardingNose'],kind:'slide',axis:'z',amount:-stroke,
    period:travel.period,phase:travel.phase,dwell:travel.dwell,profile:'boardingBridge'};
}
