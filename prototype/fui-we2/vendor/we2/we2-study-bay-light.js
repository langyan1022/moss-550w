// Static sky occlusion under the cargo sill. A ray in direction (dx,1,dz)
// stays at the same (u,v), so only triangles in its own grid cell are tested.
const baked=new WeakMap();

function buildShadowGrid(model,casters,dx,dz) {
  const grid=new Map();
  const points=model.verts.map(([x,y,z])=>[x-y*dx,z-y*dz,y]);
  const key=(x,z)=>x+','+z;
  for(const [ia,ib,ic,part] of model.occluders) {
    if(!casters.has(part)) continue;
    const [a,b,c]=[points[ia],points[ib],points[ic]];
    const bu=b[0]-a[0],bv=b[1]-a[1],cu=c[0]-a[0],cv=c[1]-a[1];
    const area=bu*cv-bv*cu;
    if(Math.abs(area)<1e-6) continue;
    const face={a,bu,bv,cu,cv,inv:1/area,by:b[2]-a[2],cy:c[2]-a[2]};
    const left=Math.floor(Math.min(a[0],b[0],c[0])),right=Math.floor(Math.max(a[0],b[0],c[0]));
    const bottom=Math.floor(Math.min(a[1],b[1],c[1])),top=Math.floor(Math.max(a[1],b[1],c[1]));
    for(let x=left;x<=right;x++) for(let z=bottom;z<=top;z++) {
      const id=key(x,z);
      if(!grid.has(id)) grid.set(id,[]);
      grid.get(id).push(face);
    }
  }
  return i=>{
    const [u,v,y]=points[i],faces=grid.get(key(Math.floor(u),Math.floor(v)));
    return faces?.some(({a,bu,bv,cu,cv,inv,by,cy})=>{
      const du=u-a[0],dv=v-a[1],s=(du*cv-dv*cu)*inv,t=(dv*bu-du*bv)*inv;
      return s>=0 && t>=0 && s+t<=1 && a[2]+s*by+t*cy>y+.055;
    });
  };
}

export function bayExposure(model) {
  if(baked.has(model)) return baked.get(model);
  const {casters,receivers}=model.study.bayLight;
  const casterIds=new Set(),receive=model.parts.map((p,i)=>{
    if(casters.includes(p.id)) casterIds.add(i);
    return receivers.includes(p.id);
  });
  const verts=new Set();
  for(const [a,b,c,k] of model.occluders) if(receive[k]) { verts.add(a); verts.add(b); verts.add(c); }
  const exposure=new Float32Array(model.verts.length).fill(1);
  // A low lateral light still reaches the visible outer flanges. Overhead
  // light is mostly intercepted in the enclosed bays. Sample each vehicle side.
  for(const side of [-1,1]) for(const [dx,dz,weight] of [[.28,.26,.24],[-.48,.91,.16],[.56,2.1,.10]]) {
    const blocked=buildShadowGrid(model,casterIds,dx,dz*side);
    for(const i of verts) if((model.verts[i][2]<0 ? -1 : 1)===side && blocked(i)) exposure[i]-=weight;
  }
  const result={receive,exposure};
  baked.set(model,result);
  return result;
}
