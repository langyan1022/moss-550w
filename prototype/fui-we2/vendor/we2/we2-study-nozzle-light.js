// An emissive volume in model coordinates. The field is sampled along a real
// camera ray and integrated only between the nearest metal and the viewer.
const NX=73, NY=112, SLICE=NX*NX;
const cache=new WeakMap();
const tau=2*Math.PI;
const clamp=x=>Math.max(0,Math.min(1,x));
const falloff=new Float32Array(1025);
for(let n=0;n<falloff.length;n++) falloff[n]=Math.exp(-n/90);
const gaussian=x=>falloff[Math.min(1024,Math.max(0,Math.round(x*90)))];
const smooth=x=>{x=clamp(x);return x*x*(3-2*x);};
// The circumferential variations live on the same transverse grid at every
// height. Rotate their harmonics per slice rather than recomputing angles.
let azimuths;
function polarHarmonics(){
  if(azimuths) return azimuths;
  azimuths=Array.from({length:6},()=>new Float32Array(SLICE));
  for(let z=0;z<NX;z++) for(let x=0;x<NX;x++){
    const a=Math.atan2(z-(NX-1)*.5,x-(NX-1)*.5),i=z*NX+x;
    for(const [m,n] of [[0,2],[2,3],[4,13]]){
      azimuths[m][i]=Math.sin(n*a);azimuths[m+1][i]=Math.cos(n*a);
    }
  }
  return azimuths;
}

function buildField(view,config,angle,open) {
  const {radius,floorY,lipY,outlets}=config;
  const extent=radius*1.02,bottom=floorY-.21,top=lipY+13.5;
  const dx=2*extent/(NX-1),dy=(top-bottom)/(NY-1);
  const field=cache.get(config)?.field || new Float32Array(NY*SLICE);
  const active=cache.get(config)?.active || new Uint32Array(NY*NX);
  field.fill(0);
  active.fill(0);
  const time=view.operatingTime;
  const [sin2,cos2,sin3,cos3,sin13,cos13]=polarHarmonics();
  const joint=view.m.study.joints[config.joint];
  const phase=tau*(time/joint.period+(joint.phase || 0));
  // Towering heavy-element fusion plasma jet with stacked Mach shock diamonds.
  const spacing=1.58+.48*open,reach=13.2+1.8*open;
  const start=floorY+.20;
  const radiusAt=h=>.68+.30*open+.26*(1-Math.exp(-1.55*Math.max(0,h)))+.028*h;
  const sinceOpening=((time/joint.period-.25)%1+1)%1;
  const wave=smooth((sinceOpening-.06)/.07)*(1-smooth((sinceOpening-.36)/.13));
  const front=(sinceOpening-.06)*8.5;
  for(let j=0;j<NY;j++){
    const y=bottom+j*dy, h=y-start;
    if(h<-.16 || h>reach) continue;
    const distance=Math.max(0,h)/spacing;
    const cell=.96*distance+.022*distance*distance+.06;
    const triangle=Math.abs(2*((cell+.5)%1)-1);
    const diamond=Math.pow(1-triangle,2.4);
    const strength=(1-smooth((h-reach*.68)/(reach*.34)))*smooth((h+.16)/.30);
    const corr=radiusAt(h), shockR=corr*(.14+triangle*.82);
    const coreWidth=corr*(.46+.18*diamond);
    const sheath=corr*(1.12+.055*Math.sin(tau*cell));
    const twist=.58*h-.75*phase;
    const ax=.085*Math.sin(twist*1.32)*smooth(h/4), az=.075*Math.sin(twist*2.1+.5)*smooth(h/4);
    const maxR=corr*2.55+Math.max(Math.abs(ax),Math.abs(az));
    const left=Math.max(0,Math.floor((extent-maxR)/dx)),right=Math.min(NX-1,Math.ceil((extent+maxR)/dx));
    const coreEnergy=(2.35+.35*open)*(1+.42*diamond*Math.exp(-.11*Math.max(0,h)));
    const shockEnergy=(1.85+open*.95)*Math.exp(-.14*Math.max(0,h-.45));
    const shockWidth=.068+.024*open+.010*Math.max(0,h);
    const tiltX=.045*Math.cos(twist),tiltZ=.05*Math.sin(twist);
    const widthMix=clamp((h-.6)/5.5);
    const cool=1-.32*smooth((h-.4)/reach);
    const rim=h*.65+.4,gap=h*.72+.5,fibre=1.15*h-phase*1.65;
    const rimCos=Math.cos(rim),rimSin=Math.sin(rim),gapCos=Math.cos(gap),gapSin=Math.sin(gap);
    const fibreCos=Math.cos(fibre),fibreSin=Math.sin(fibre);
    for(let k=left;k<=right;k++){
      const z=k*dx-extent-az;
      let i=j*SLICE+k*NX+left;
      for(let l=left;l<=right;l++,i++){
        const x=l*dx-extent-ax;
        const r2=x*x+z*z,r=Math.sqrt(r2);
        const cellIndex=k*NX+l,radial=clamp(r/.48);
        const ripple=(.028+.065*widthMix)*(sin3[cellIndex]*rimCos+cos3[cellIndex]*rimSin)*radial;
        const wall=(r-shockR-tiltX*x-tiltZ*z-ripple)/shockWidth;
        const fragment=1-(.16+.42*widthMix)*smooth(.5+.48*(sin2[cellIndex]*gapCos+cos2[cellIndex]*gapSin))*radial;
        const core=coreEnergy*gaussian(r2/(coreWidth*coreWidth));
        const shock=shockEnergy*gaussian(wall*wall)*fragment;
        const halo=.68*gaussian(r2/(sheath*sheath));
        const edge=(r-sheath-ripple*.45)/(.24+.036*Math.max(0,h));
        const streak=.5+.5*(sin13[cellIndex]*fibreCos+cos13[cellIndex]*fibreSin);
        const streak2=streak*streak,strands=streak2*streak2*streak;
        const shear=(.16+.62*strands)*gaussian(edge*edge);
        const distWave=Math.hypot(r,(y-lipY)*1.08);
        const waveDepth=(distWave-front)/.12;
        const wavelet=wave*1.15*gaussian(waveDepth*waveDepth)*smooth((y-lipY+.24)/.33);
        const value=strength*cool*(core+shock+halo+shear)+wavelet;
        field[i]=value;
        if(value>.0015) active[j*NX+k]|=1<<(l>>2);
      }
    }
  }
  // 24 peripheral wells erupt and converge aggressively into the main plasma throat.
  for(const [index,port] of outlets.entries()){
    const length=1.55+1.05*open+.18*Math.sin(index*1.7);
    const portPhase=index*2.41;
    for(let j=0;j<NY;j++){
      const y=bottom+j*dy, h=y-(floorY-.17), u=h/length;
      if(u<0 || u>=1) continue;
      const bend=1-.42*u*u;
      const cx=port.x*bend+.038*u*Math.sin(portPhase+phase*2.5+u*5);
      const cz=port.z*bend+.034*u*Math.cos(portPhase-phase*2.5+u*5);
      const width=port.r*(.50+.34*u+.18*open);
      const inv=1/(width*width),size=width*2.75;
      const x0=Math.max(0,Math.floor((cx+extent-size)/dx)),x1=Math.min(NX-1,Math.ceil((cx+extent+size)/dx));
      const z0=Math.max(0,Math.floor((cz+extent-size)/dx)),z1=Math.min(NX-1,Math.ceil((cz+extent+size)/dx));
      const amp=(1.85+open*.95)*(1-smooth(u))*(.90+.10*Math.cos(phase*2.4+portPhase));
      for(let k=z0;k<=z1;k++){
        const z=k*dx-extent-cz;
        let i=j*SLICE+k*NX+x0;
        for(let l=x0;l<=x1;l++,i++){
          const x=l*dx-extent-cx;
          field[i]+=amp*gaussian((x*x+z*z)*inv);
          if(field[i]>.0015) active[j*NX+k]|=1<<(l>>2);
        }
      }
    }
  }
  for(let j=0;j<NY-1;j++) for(let k=0;k<NX-1;k++){
    const i=j*NX+k,mask=active[i]|active[i+1]|active[i+NX]|active[i+NX+1];
    active[i]=mask|(mask>>>1);
  }
  return {field,active,bottom,top,extent,dx,dy,open,angle,time,config,spacing,reach};
}

export function nozzleState(view,complete) {
  const config=view.m.study?.nozzleLight;
  if(!config || !complete || view.driveParked) return null;
  if(view.ringLayer!=='all' && view.ringLayer!==config.part) return null;
  const joint=view.m.study.joints[config.joint];
  const angle=view.jointPosition(joint),time=view.operatingTime;
  const previous=cache.get(config);
  if(previous?.angle===angle && previous.time===time) return previous;
  const open=clamp(.5-(angle-(joint.offset||0))/(2*Math.abs(joint.amount)));
  const state=buildField(view,config,angle,open);
  cache.set(config,state);
  return state;
}

// Surface bounce is restricted to the recessed bowl and the inward skin of
// each moving petal. Rest coordinates distinguish its two physical sides.
export function nozzleIrradiance(state,id,rest,world) {
  const config=state.config,open=state.open;
  const [x,y,z]=world,r=Math.hypot(x,z);
  if(id===config.part) return 1.95+1.05*open;
  if(id===config.vanes) {
    const h=clamp((rest[1]-8.23)/.82);
    const inner=3.38+.14*h;
    const inside=1-smooth((Math.hypot(rest[0],rest[2])-inner-.03)/.14);
    return (.14+.36*(1-open))*inside*(.40+.60*smooth((y-8.25)/1.25));
  }
  if(id!==config.wall || r>config.radius*.96 || y<config.floorY-.24) return 0;
  const bowl=1-smooth((r-config.radius*.77)/(config.radius*.18));
  let nearest=Infinity;
  for(const {x:px,z:pz,r:pr} of config.outlets){
    const distance=((x-px)**2+(z-pz)**2)/pr**2;
    if(distance<nearest) nearest=distance;
  }
  const port=gaussian(nearest*.52);
  const central=gaussian(r*r/.82);
  return bowl*(.055+.085*(1-open)+(.28+.48*open)*port+(.36+.26*(1-open))*central);
}

function sample(state,x,y,z,i,j,k) {
  const row=j*SLICE+k*NX+i;
  const f=state.field,fx=x-i,fy=y-j,fz=z-k;
  const a=f[row]+fx*(f[row+1]-f[row]);
  const b=f[row+NX]+fx*(f[row+NX+1]-f[row+NX]);
  const c=f[row+SLICE]+fx*(f[row+SLICE+1]-f[row+SLICE]);
  const d=f[row+SLICE+NX]+fx*(f[row+SLICE+NX+1]-f[row+SLICE+NX]);
  return (a+(b-a)*fz)*(1-fy)+(c+(d-c)*fz)*fy;
}

// Parameterize each ray by camera-space depth. The perspective depth already
// in the hardware buffer inverts to the same parameter in model units.
export function drawNozzleVolume(state,view,buf,camera) {
  const {extent,bottom,top,dx,dy}=state, ratio=buf.ratio;
  let left=Infinity,right=-Infinity,upper=Infinity,lower=-Infinity;
  for(const x of [-extent,extent]) for(const y of [bottom,top]) for(const z of [-extent,extent]){
    const p=camera([x,y,z]);
    left=Math.min(left,p[0]); right=Math.max(right,p[0]);
    upper=Math.min(upper,p[1]); lower=Math.max(lower,p[1]);
  }
  left=Math.max(0,Math.floor(left*ratio)); right=Math.min(buf.w-1,Math.ceil(right*ratio));
  upper=Math.max(0,Math.floor(upper*ratio)); lower=Math.min(buf.h-1,Math.ceil(lower*ratio));
  const cy=Math.cos(view.yaw),sy=Math.sin(view.yaw),cp=Math.cos(view.pitch),sp=Math.sin(view.pitch);
  const [cx,centerY,cz]=view.viewTarget || view.m.bounds.center;
  const radius=view.m.bounds.radius;
  const pixel=radius/(Math.min(view.w,view.h)*.42*view.zoom*ratio);
  const f=view.o.fov>0 ? 1+1.05/Math.tan(view.o.fov*Math.PI/360) : Infinity;
  const invDist=1/(f*radius), maxSamples=36;
  function integrate(col,row,depth){
    const v=(view.h*ratio*.5-row-.5)*pixel;
      const u=(col+.5-view.w*ratio*.5)*pixel;
      const qx=cy*u-sy*sp*v,qy=cp*v,qz=-sy*u-cy*sp*v;
      const ox=cx+qx,oy=centerY+qy,oz=cz+qz;
      const vx=sy*cp-qx*invDist,vy=sp-qy*invDist,vz=cy*cp-qz*invDist;
      const tx0=(-extent-ox)/(vx || 1e-15),tx1=(extent-ox)/(vx || 1e-15);
      const ty0=(bottom-oy)/(vy || 1e-15),ty1=(top-oy)/(vy || 1e-15);
      const tz0=(-extent-oz)/(vz || 1e-15),tz1=(extent-oz)/(vz || 1e-15);
      let start=Math.max(Math.min(tx0,tx1),Math.min(ty0,ty1),Math.min(tz0,tz1));
      const end=Math.min(Math.max(tx0,tx1),Math.max(ty0,ty1),Math.max(tz0,tz1));
      if(depth!==-Infinity) start=Math.max(start,radius*depth/(1+depth/f));
      if(end<=start) return 0;
      const steps=Math.min(maxSamples,Math.max(1,Math.ceil((end-start)/.135)));
      const step=(end-start)/steps;
      const mid=start+step*.5;
      let x=(ox+vx*mid+extent)/dx,y=(oy+vy*mid-bottom)/dy,z=(oz+vz*mid+extent)/dx;
      const sx=vx*step/dx,sz=vz*step/dx,syStep=vy*step/dy;
      let dust=0,hot=0;
      const center=(NX-1)*.5,portTop=(state.config.floorY+2.4-bottom)/dy;
      const highWidth=(2.85/dx)**2;
      for(let n=0;n<steps;n++,x+=sx,y+=syStep,z+=sz) {
        if(y>portTop && (x-center)**2+(z-center)**2>highWidth) continue;
        const ix=x|0,iy=y|0,iz=z|0;
        if(ix<0 || ix>=NX-1 || iy<0 || iy>=NY-1 || iz<0 || iz>=NX-1) continue;
        if(!(state.active[iy*NX+iz] & (1<<(ix>>2)))) continue;
        const value=sample(state,x,y,z,ix,iy,iz);
        dust+=value;
        hot+=value*value;
      }
      dust*=step; hot*=step;
      if(dust<.006) return 0;
      const opacity=1-Math.exp(-dust*1.18);
      const white=1-Math.exp(-hot*1.05);
      return (Math.round(white*255)<<8)|Math.round(opacity*255);
  }
  // Optical density varies smoothly over a few display pixels. Boundaries
  // are resolved again at full resolution wherever opaque depths disagree.
  const stride=(right-left)*(lower-upper)>12500 ? 3 : 2;
  const cols=Math.max(0,Math.ceil((right-left)/stride))+1;
  const rows=Math.max(0,Math.ceil((lower-upper)/stride))+1;
  if(right<left || lower<upper) return;
  let optical=view._nozzleImage;
  if(!optical || optical.canvas.width!==buf.w || optical.canvas.height!==buf.h) {
    const canvas=document.createElement('canvas');
    canvas.width=buf.w;canvas.height=buf.h;
    const context=canvas.getContext('2d'),image=context.createImageData(buf.w,buf.h);
    optical=view._nozzleImage={canvas,context,image};
  }
  const rgba=optical.image.data;
  rgba.fill(0);
  const grid=new Uint16Array(cols*rows),depths=new Float32Array(cols*rows);
  for(let j=0;j<rows;j++) for(let i=0;i<cols;i++) {
    const col=Math.min(right,left+i*stride),row=Math.min(lower,upper+j*stride),k=j*cols+i;
    depths[k]=buf.z[row*buf.w+col];
    grid[k]=integrate(col,row,depths[k]);
  }
  const close=(a,b)=>a===b || Math.abs(a-b)<.0025;
  for(let row=upper;row<=lower;row++) {
    const gy=(row-upper)/stride,iy=Math.floor(gy),fy=gy-iy;
    for(let col=left;col<=right;col++){
      const gx=(col-left)/stride,ix=Math.floor(gx),fx=gx-ix;
      const a=iy*cols+ix,b=iy*cols+Math.min(ix+1,cols-1);
      const c=Math.min(iy+1,rows-1)*cols+ix,d=Math.min(iy+1,rows-1)*cols+Math.min(ix+1,cols-1);
      const idx=row*buf.w+col,depth=buf.z[idx];
      let opacity,white;
      if(close(depths[a],depth) && close(depths[b],depth) && close(depths[c],depth) && close(depths[d],depth)) {
        const A=grid[a],B=grid[b],C=grid[c],D=grid[d];
        if(!(A|B|C|D)) continue;
        const wa=(1-fx)*(1-fy),wb=fx*(1-fy),wc=(1-fx)*fy,wd=fx*fy;
        opacity=(wa*(A&255)+wb*(B&255)+wc*(C&255)+wd*(D&255))/255;
        white=(wa*(A>>8)+wb*(B>>8)+wc*(C>>8)+wd*(D>>8))/255;
      } else {
        const amount=integrate(col,row,depth);
        if(!amount) continue;
        opacity=(amount&255)/255; white=(amount>>8)/255;
      }
      if(opacity<=0) continue;
      const at=idx*4;
      // Electric Cherenkov sapphire -> luminous plasma cyan -> incandescent white core.
      const w2=white*white;
      rgba[at]=Math.round(22+66*white+167*w2);
      rgba[at+1]=Math.round(108+108*white+39*w2);
      rgba[at+2]=Math.round(248+7*white);
      rgba[at+3]=Math.round(255*clamp(opacity*1.12));
    }
  }
  const width=right-left+1,height=lower-upper+1;
  optical.context.putImageData(optical.image,0,0,left,upper,width,height);
  const ctx=view.ctx;
  const prevComp=ctx.globalCompositeOperation;
  const prevAlpha=ctx.globalAlpha;
  ctx.save();
  ctx.globalCompositeOperation='lighter';
  ctx.globalAlpha=0.96;
  ctx.drawImage(optical.canvas,left,upper,width,height,left/ratio,upper/ratio,width/ratio,height/ratio);

  // Cinematic collimated sky-piercing core beam, throat flare, Mach rings & ionized streaks.
  const {lipY,floorY}=state.config;
  const open=state.open;
  const t=state.time;
  const pBase=camera([0,floorY+.35,0]);
  const pLip=camera([0,lipY+.15,0]);
  const pMid=camera([0,lipY+6.5,0]);
  const pSky=camera([0,lipY+22.0,0]);
  const pRefR=camera([1.0,lipY+.15,0]);
  const unitPx=Math.max(2,Math.hypot(pRefR[0]-pLip[0],pRefR[1]-pLip[1]));
  const pulse=.92+.08*Math.sin(t*13.5)+.04*Math.sin(t*29.3);

  // 1. Multi-layer additive collimated light pillar extending smoothly past top frame.
  const dxAxis=pSky[0]-pBase[0], dyAxis=pSky[1]-pBase[1];
  const axisLen=Math.hypot(dxAxis,dyAxis);
  if(axisLen>6){
    const gradOuter=ctx.createLinearGradient(pBase[0],pBase[1],pSky[0],pSky[1]);
    gradOuter.addColorStop(0,`rgba(42,158,255,${(.44+.16*open)*pulse})`);
    gradOuter.addColorStop(0.28,`rgba(56,184,255,${(.32+.12*open)*pulse})`);
    gradOuter.addColorStop(0.70,`rgba(36,142,255,${(.15+.06*open)*pulse})`);
    gradOuter.addColorStop(1,'rgba(24,110,255,0)');
    ctx.lineCap='butt';
    ctx.strokeStyle=gradOuter;
    ctx.lineWidth=unitPx*(2.45+.55*open);
    ctx.beginPath(); ctx.moveTo(pBase[0],pBase[1]); ctx.lineTo(pSky[0],pSky[1]); ctx.stroke();

    const gradMid=ctx.createLinearGradient(pBase[0],pBase[1],pSky[0],pSky[1]);
    gradMid.addColorStop(0,`rgba(165,232,255,${(.62+.18*open)*pulse})`);
    gradMid.addColorStop(0.38,`rgba(120,218,255,${(.40+.14*open)*pulse})`);
    gradMid.addColorStop(0.82,`rgba(78,192,255,${(.16+.06*open)*pulse})`);
    gradMid.addColorStop(1,'rgba(56,170,255,0)');
    ctx.strokeStyle=gradMid;
    ctx.lineWidth=unitPx*(1.08+.26*open);
    ctx.beginPath(); ctx.moveTo(pBase[0],pBase[1]); ctx.lineTo(pSky[0],pSky[1]); ctx.stroke();

    const gradCore=ctx.createLinearGradient(pBase[0],pBase[1],pMid[0]+dxAxis*.42,pMid[1]+dyAxis*.42);
    gradCore.addColorStop(0,`rgba(248,253,255,${(.88+.10*open)*pulse})`);
    gradCore.addColorStop(0.45,`rgba(215,244,255,${(.58+.16*open)*pulse})`);
    gradCore.addColorStop(1,'rgba(140,224,255,0)');
    ctx.strokeStyle=gradCore;
    ctx.lineWidth=unitPx*(.42+.10*open);
    ctx.beginPath(); ctx.moveTo(pBase[0],pBase[1]); ctx.lineTo(pMid[0]+dxAxis*.42,pMid[1]+dyAxis*.42); ctx.stroke();
  }

  // 2. Incandescent throat bloom at the magnetic confinement mouth.
  const flareR=unitPx*(3.1+.75*open)*pulse;
  const flare=ctx.createRadialGradient(pLip[0],pLip[1],0,pLip[0],pLip[1],flareR);
  flare.addColorStop(0,`rgba(245,252,255,${(.72+.16*open)*pulse})`);
  flare.addColorStop(0.24,`rgba(110,214,255,${(.44+.14*open)*pulse})`);
  flare.addColorStop(0.58,`rgba(38,136,255,${(.16+.06*open)*pulse})`);
  flare.addColorStop(1,'rgba(18,90,255,0)');
  ctx.fillStyle=flare;
  ctx.beginPath(); ctx.arc(pLip[0],pLip[1],flareR,0,tau); ctx.fill();

  // 3. Crisp 3D-projected Mach shock-diamond rings & hot core nodes along the column.
  const spacing=state.spacing || 1.75;
  for(let m=0;m<6;m++){
    const hNode=(m+.55)*spacing;
    const yNode=floorY+.25+hNode;
    const fade=Math.exp(-m*.28)*pulse;
    const nodeR=(.52+.16*open+.04*m);
    const pNode=camera([0,yNode,0]);
    const nr=unitPx*nodeR*1.25;
    const ng=ctx.createRadialGradient(pNode[0],pNode[1],0,pNode[0],pNode[1],nr);
    ng.addColorStop(0,`rgba(255,255,255,${.72*fade})`);
    ng.addColorStop(0.38,`rgba(130,224,255,${.38*fade})`);
    ng.addColorStop(1,'rgba(40,150,255,0)');
    ctx.fillStyle=ng;
    ctx.beginPath(); ctx.arc(pNode[0],pNode[1],nr,0,tau); ctx.fill();

    // Fine perspective Mach collar ring.
    const ringR=nodeR*1.32;
    ctx.strokeStyle=`rgba(195,240,255,${.34*fade})`;
    ctx.lineWidth=1;
    ctx.beginPath();
    for(let s=0;s<=20;s++){
      const a=tau*s/20;
      const pt=camera([ringR*Math.cos(a),yNode,ringR*Math.sin(a)]);
      if(s===0) ctx.moveTo(pt[0],pt[1]); else ctx.lineTo(pt[0],pt[1]);
    }
    ctx.stroke();
  }

  // 4. Deterministic high-velocity rising ionized plasma filaments & luminous sparks.
  ctx.lineCap='round';
  for(let s=0;s<18;s++){
    const seed=s*1.61803398875;
    const speed=7.2+(s%5)*2.1;
    const prog=((t*speed/14.5+seed)%1+1)%1;
    const y0=lipY-.25+prog*13.8;
    const y1=y0+(.95+(s%4)*.55);
    const ang=seed*tau+t*.45*(s%2?1:-1);
    const rad=(.26+((s*7)%10)*.115)*(1+.18*prog+.22*open);
    const a0=camera([rad*Math.cos(ang),y0,rad*Math.sin(ang)]);
    const a1=camera([rad*1.03*Math.cos(ang),y1,rad*1.03*Math.sin(ang)]);
    const alpha=Math.sin(prog*Math.PI)*(.42+.28*(s%3===0?1:0))*pulse;
    ctx.strokeStyle=s%3===0 ? `rgba(235,250,255,${alpha})` : `rgba(96,208,255,${alpha})`;
    ctx.lineWidth=s%3===0 ? 1.4 : 1.0;
    ctx.beginPath(); ctx.moveTo(a0[0],a0[1]); ctx.lineTo(a1[0],a1[1]); ctx.stroke();
  }

  ctx.restore();
  ctx.globalCompositeOperation=prevComp;
  ctx.globalAlpha=prevAlpha;
}
