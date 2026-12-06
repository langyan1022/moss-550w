import {addUpperCabinBody} from './we2-study-elevator-upper.js';

// All dimensions are in the inspection model's local frame. +Z is the
// boarding face; the two fixed guide cables are behind the load deck.
function chamferedDeck(b,levels) {
  const rings=levels.map(([y,half,back,front,cut])=>[
    [-half+cut,y,back],[half-cut,y,back],[half,y,back+cut],[half,y,front-cut],
    [half-cut,y,front],[-half+cut,y,front],[-half,y,front-cut],[-half,y,back+cut]
  ]);
  for(const ring of rings) b.poly(ring,true);
  for(let i=1;i<rings.length;i++) for(let j=0;j<8;j++) {
    const a=rings[i-1],c=rings[i],k=(j+1)%8;
    b.face([a[j],a[k],c[k],c[j]]).line(a[j],c[j]);
  }
  b.face(rings[0]).face(rings.at(-1));
}

function plate(b,outline,z0,z1) {
  const a=outline.map(([x,y])=>[x,y,z0]),c=outline.map(([x,y])=>[x,y,z1]);
  b.face(a).face(c).poly(a,true).poly(c,true);
  for(let j=0;j<a.length;j++) {
    const k=(j+1)%a.length;
    b.face([a[j],a[k],c[k],c[j]]).line(a[j],c[j]);
  }
}

// These fleet cars share the full-size hull, sill and roller datums. Their
// medium-detail casings omit recessed trim that disappears in a fleet view.
function fleetCabin(b,origin,travel,number) {
  const body=travel.parts[0], glass=body+'Glass',gear=body+'Guide',mark=body+'Mark';
  const bundle=(number-1)%3, lane=Math.floor((number-1)/3)+1;
  const materials={[body]:'fleetShell',[glass]:'cabGlass',[gear]:'fleetIron',
    [mark]:['liftAmber','liftJade','liftIce'][bundle]};
  travel.parts.push(glass,gear,mark);
  const sub=(id,zh,en)=>b.part(id,{zh:number+'号 · '+zh,en:'Car '+number+' / '+en});
  b.part(body);
  chamferedDeck(b,[[-.67,1.94,-.60,1.42,.30],[-.49,2.10,-.68,1.54,.28],
    [-.36,2.10,-.68,1.54,.28]]);
  const upperPort=number===4;
  const doorLeaves=upperPort ? addUpperCabinBody(b,travel,materials) : [];
  b.part(body);
  if(!upperPort) chamferedDeck(b,[[-.36,1.93,-.58,1.40,.18],[.61,1.81,-.53,1.33,.24]]);
  chamferedDeck(b,[[.61,2.05,-.63,1.50,.30],[.77,2.10,-.64,1.50,.30],[.95,1.79,-.43,1.24,.31]]);
  for(const x of [-1.20,0,1.20]) b.box({w:1.01,h:.055,d:1.18,at:[x,.95,.37]});
  for(const x of [-1.36,1.36]) b.box({w:.35,h:.28,d:1.62,at:[x,-.91,.41]});
  sub(gear,'背侧走行架与护盾承盘','Rear running gear and shield trays');
  for(const x of [-1.0,0,1.0]) b.box({w:.82,h:.18,d:1.22,at:[x,-1.08,.35]});
  for(const side of [-1,1]) {
    const rail=side*.92;
    b.box({w:1.41,h:.10,d:.42,at:[rail,-.66,-.70]});
    b.box({w:1.41,h:.10,d:.42,at:[rail,.58,-.70]});
    for(const sign of [-1,1]){
      const axle=rail+sign*.306;
      b.box({w:.13,h:1.19,d:.14,at:[axle,-.56,-.77]});
      for(const y of [-.34,.31])
        b.cylinder({axis:'z',r:.071,h:.34,at:[axle,y,-1.07],seg:6,ribs:0});
    }
  }
  if(!upperPort){
    sub(glass,'舷窗与门玻璃','Glazing');
    for(const x of [-1.14,-.64,.11,.65,1.19]) {
      const w=x<0?.28:.42;
      const pane=[[x,-.01,1.397],[x+w,-.01,1.397],[x+w+.05,.47,1.352],
        [x+w-.02,.53,1.348],[x+.04,.53,1.348]];
      b.face(pane).poly(pane,true);
    }
    b.part(body);
    b.poly([[-1.37,-.35,1.412],[-1.31,.58,1.343],[-.41,.58,1.343],[-.36,-.35,1.412]]);
    b.line([-.855,-.35,1.412],[-.855,.58,1.343]);
  }
  sub(mark,'组别色带与轮位标','Bundle band and wheel witnesses');
  for(const side of [-1,1]){
    const band=[[side*1.22,-.483,1.543],[side*1.82,-.483,1.543],
      [side*2.102,-.483,1.26],[side*2.102,-.380,1.26],
      [side*1.82,-.380,1.543],[side*1.40,-.380,1.543]];
    b.face(band.slice(0,2).concat(band.slice(4))).face(band.slice(1,5)).poly(band,true);
  }
  for(let n=0;n<lane;n++){
    const x=-.30+n*.13;
    const stripe=[[x,-.04,1.401],[x+.06,-.04,1.401],[x+.14,.30,1.374],[x+.08,.30,1.374]];
    b.face(stripe).poly(stripe,true);
  }
  const rollerJoints=[];
  for(const rail of [-.92,.92]) for(const side of [-1,1]) for(const y of [-.34,.31]){
    const x=rail+side*.306;
    const vertices=b.group(()=>{
      b.part(gear);
      b.lathe({axis:'z',seg:8,ribs:2,at:[x,y,-.99],profile:[
        [.105,-.145],[.273,-.09],[.26,-.027],[.26,.027],[.273,.09],[.105,.145]
      ]});
      b.part(mark);
      b.line([x+.045,y+.051,-1.137],[x+.19,y+.130,-1.10]);
    });
    rollerJoints.push({vertices,kind:'hinge',axis:'z',pivot:[origin[0]+x,origin[1]+y,origin[2]-.99],
      amount:side*travel.amount/.26*180/Math.PI,period:travel.period,phase:travel.phase,dwell:travel.dwell,profile:travel.profile});
  }
  return {materials,rollerJoints,doorLeaves};
}

export function addClimberCabin(b,origin,travel) {
  const body=travel.parts[0],number=Number(body.at(-1));
  if(number>2) return fleetCabin(b,origin,travel,number);
  const frame=body+'Frame',glass=body+'Glass',guide=body+'Guide',mark=body+'Mark',shield=body+'Shield';
  const sub=(id,zh,en)=>b.part(id,{zh:number+'号 · '+zh,en:'Car '+number+' / '+en});
  travel.parts.push(frame,glass,guide,mark,shield);
  const materials={[body]:'fleetShell',[frame]:'fleetIron',[glass]:'cabGlass',[guide]:'steel',[shield]:'serviceTube',
    [mark]:['liftAmber','liftJade'][number-1]};
  const rollerJoints=[],doorLeaves=[];

  // Two broad stepped flanges carry the square floor, corner blocks and
  // cargo roof hatches. The space between the flanges remains hollow.
  b.part(body);
  chamferedDeck(b,[[-.68,1.96,-.61,1.42,.33],[-.54,2.10,-.69,1.54,.27],[-.37,2.10,-.69,1.54,.27]]);
  chamferedDeck(b,[[.64,2.06,-.64,1.51,.30],[.77,2.10,-.65,1.52,.32],[.90,1.88,-.54,1.31,.35]]);
  for(const cx of [-1.26,0,1.26]) {
    b.push({t:[cx,0,0]});
    chamferedDeck(b,[[.90,.59,-.44,1.18,.13],[.995,.55,-.36,1.09,.14]]);
    for(const s of [-1,1]) b.poly([[s*.44,.996,.10],[s*.44,.996,-.17],[s*.24,.996,-.17]]);
    b.pop();
  }
  // Front returns, a recessed vestibule, and a roofed window bay. No
  // concealed full-width front panel runs through the doorway.
  const leftPocket=[[-1.85,-.37],[-1.28,-.37],[-1.28,.64],[-1.72,.64],[-1.85,.50]];
  const rightPocket=[[-.42,-.37],[.055,-.37],[.055,.64],[-.42,.64]];
  for(const pocket of [leftPocket,rightPocket]){
    plate(b,pocket,1.414,1.43);
    plate(b,pocket,1.295,1.324);
  }
  plate(b,[[.055,-.37],[1.78,-.37],[1.82,-.22],[1.72,-.045],[.055,-.045]],1.29,1.43);
  for(const s of [-1,1]){
    b.box({w:.12,h:.99,d:1.43,at:[s*1.91,-.37,.32]});
    b.push({t:[s*1.87,0,.32],r:[0,s*90,0]});
    plate(b,[[-.68,-.34],[.53,-.34],[.71,-.16],[.66,.11],[-.64,.11]],.08,.17);
    plate(b,[[-.69,.36],[.61,.36],[.70,.54],[.51,.65],[-.55,.65]],.08,.18);
    b.pop();
  }
  b.box({w:3.74,h:.90,d:.12,at:[0,-.33,-.52]});

  sub(frame,'承力底架与门廊','Load frame and vestibule');
  for(const x of [-1.37,1.37]){
    b.box({w:.32,h:.13,d:1.95,at:[x,-.98,.39]});
    b.box({w:.13,h:.24,d:1.92,at:[x,-.86,.39]});
    b.box({w:.43,h:.12,d:1.40,at:[x,-1.08,.37]});
  }
  for(const z of [-.41,.78]) b.box({w:3.67,h:.15,d:.17,at:[0,-.82,z]});
  for(const z of [-.17,.62]) b.box({w:3.11,h:.11,d:.20,at:[0,-.983,z]});
  // Open rigging eyes rise just above the roof line; their two feet
  // attach either side of a hatch seam without blocking the hatch.
  for(const x of [-.64,.64]) {
    for(const z of [-.30,.72]) {
      b.box({w:.12,h:.14,d:.10,at:[x,.9,z]});
      b.box({w:.12,h:.14,d:.10,at:[x,.9,z+.30]});
      b.box({w:.12,h:.055,d:.40,at:[x,1.025,z+.15]});
    }
  }
  for(const s of [-1,1]) {
    plate(b,[[s*1.88,-.80],[s*2.05,-.65],[s*2.03,-.51],[s*1.53,-.57],[s*1.25,-.88],[s*1.39,-.98]],-.43,-.21);
    b.push({t:[s*1.98,0,.32],r:[0,s*90,0]});
    b.box({w:1.30,h:.23,d:.10,at:[0,.11,.025]});
    for(const pos of [-.43,-.22,0,.21,.43]) {
      b.box({w:.065,h:.21,d:.055,at:[pos,.12,.085]});
    }
    for(const dx of [-.60,.53]) {
      plate(b,[[dx,-.54],[dx+.10,-.54],[dx+.17,-.21],[dx+.15,.12],[dx+.09,.15],[dx,-.13]],.052,.11);
    }
    b.pop();
  }
  // The reference puts the expendable ice shield below the climber. In
  // the docked study these are the empty shield trays on the carrier beams.
  sub(shield,'下部冰盾承盘','Underslung shield trays');
  for(const x of [-1.04,0,1.04]) for(const z of [-.17,.62]) {
    b.push({t:[x,0,z]});
    chamferedDeck(b,[[-1.13,.40,-.28,.28,.11],[-1.05,.50,-.37,.37,.13],[-.96,.50,-.37,.37,.13]]);
    b.poly([[-.29,-1.132,-.14],[.22,-1.132,-.14],[.29,-1.132,-.07],[.29,-1.132,.13]]);
    b.pop();
  }
  sub(frame,'承力底架与门廊','Load frame and vestibule');
  b.box({w:.86,h:.059,d:.72,at:[-.85,-.429,1.20]});
  for(const x of [-1.305,-.395]) {
    b.box({w:.05,h:1.04,d:.20,at:[x,-.37,1.19]});
    b.box({w:.05,h:1.04,d:.05,at:[x,-.37,1.435]});
  }
  b.box({w:.91,h:.055,d:.36,at:[-.85,.62,1.29]});
  b.box({w:.94,h:.98,d:.10,at:[-.85,-.37,.47]});
  for(const x of [-1.32,-.38]) b.box({w:.07,h:.98,d:.73,at:[x,-.37,.82]});
  b.box({w:.71,h:.07,d:.22,at:[-.85,-.36,.69]});
  b.poly([[-1.13,-.18,.528],[-1.13,.42,.528],[-1.01,.53,.528],[-.55,.53,.528],[-.55,-.17,.528]],true);
  // Each leaf retracts behind its own return in the casing. Keep the
  // cheeks in front of the open leaves, leaving a clear line to the sill.
  const leaf=(side)=>{
    const x=-.85+side*.215;
    b.part(body);
    b.box({w:.428,h:.988,d:.05,at:[x,-.369,1.368]});
    sub(glass,'舷窗与门窗','Glazing');
    const window=[[x-.11,.03],[x+.11,.03],[x+.11,.45],[x-.06,.45],[x-.11,.39]];
    plate(b,window,1.394,1.399);
    sub(mark,'识别条与轮位标','Livery and wheel witnesses');
    b.box({w:.31,h:.055,d:.008,at:[x,-.17,1.400]});
  };
  for(const side of [-1,1]) {
    const vertices=b.group(()=>leaf(side));
    if(number===1) doorLeaves.push({vertices,kind:'slide',axis:'x',amount:side*.44});
  }

  b.part(body);
  for(const x of [.058,.58,1.10,1.62]) {
    plate(b,[[x,-.04],[x+.07,-.04],[x+.14,.58],[x+.06,.58]],1.25,1.40);
  }
  sub(glass,'舷窗与门窗','Glazing');
  for(const x of [.07,.59,1.11]) {
    const pane=[[x+.07,.00,1.37],[x+.50,.00,1.37],[x+.54,.47,1.26],
      [x+.47,.53,1.245],[x+.11,.53,1.245]];
    b.face(pane).poly(pane,true);
  }
  sub(mark,'识别条与轮位标','Livery and wheel witnesses');
  // Read the lane number even on a monochrome monitor. Both faces carry
  // the same one, two or three slanted bars as the car identification.
  for(let i=0;i<number;i++) for(const [center,z] of [[-.17,1.434],[0,-.584]]) {
    const x=center+(i-(number-1)/2)*.115;
    const bar=[[x-.065,.03,z],[x+.012,.03,z],[x+.09,.31,z],[x+.013,.31,z]];
    b.face(bar).poly(bar,true);
  }
  // The band wraps the chamfered corners of the load deck at full scale.
  for(const s of [-1,1]){
    const face=[[s*1.33,-.525,1.546],[s*1.81,-.525,1.546],
      [s*1.81,-.422,1.546],[s*1.44,-.422,1.546]];
    b.face(face).poly(face,true);
    const corner=[[s*1.82,-.525,1.544],[s*2.103,-.525,1.266],
      [s*2.103,-.422,1.266],[s*1.82,-.422,1.544]];
    b.face(corner).poly(corner,true);
  }

  for(const rail of [-.92,.92]){
    sub(frame,'承力底架与门廊','Load frame and vestibule');
    // Upper and lower cast yokes carry the bearings at the deck. Their
    // transverse members are behind the cable plane and leave it open.
    for(const y of [-.64,.63]) {
      b.box({w:1.31,h:.105,d:.42,at:[rail,y,-.70]});
    }
    for(const side of [-1,1]){
      sub(frame,'承力底架与门廊','Load frame and vestibule');
      const x=rail+side*.595;
      plate(b,[[x-.053,-.66],[x+.053,-.66],[x+.053,.66],[x-.053,.66]],-.97,-.69);
      b.box({w:.11,h:.15,d:.32,at:[x,-.64,-.91]});
      b.box({w:.11,h:.15,d:.32,at:[x,.50,-.91]});
      const radius=.26,cx=rail+side*(radius+.046);
      for(const cy of [-.34,.31]){
        sub(guide,'导轮与轴座','Guide rollers and bearings');
        b.cylinder({axis:'z',r:.073,h:.48,at:[cx,cy,-1.186],seg:8,ribs:0});
        b.box({w:.13,h:.17,d:.12,at:[cx,cy-.085,-.73]});
        const vertices=b.group(()=>{
          b.lathe({axis:'z',seg:16,ribs:2,at:[cx,cy,-.99],profile:[
            [.075,-.163],[.143,-.163],[.271,-.11],[.273,-.069],[.26,-.027],
            [.26,.027],[.273,.069],[.273,.11],[.122,.148],[.075,.148]
          ]});
          sub(mark,'识别条与轮位标','Livery and wheel witnesses');
          const stamp=[[cx+.052,cy+.11,-1.157],[cx+.104,cy+.052,-1.157],
            [cx+.215,cy+.114,-1.112],[cx+.146,cy+.174,-1.112]];
          b.face(stamp).poly(stamp,true);
        });
        rollerJoints.push({vertices,kind:'hinge',axis:'z',pivot:[origin[0]+cx,origin[1]+cy,origin[2]-.99],
          amount:side*travel.amount/radius*180/Math.PI,period:travel.period,phase:travel.phase,dwell:travel.dwell});
      }
    }
  }
  return {rollerJoints,doorLeaves,materials};
}
