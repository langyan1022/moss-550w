// Shared by the lunar mesh and the moving footprint. Width and relief are
// deliberately enlarged in this inspection model; the values are schematic.
export function lunarRadius(unit, terrain) {
  let radius=terrain.radius;
  for(const crater of terrain.craters) {
    const n=crater.center;
    const d=unit[0]*n[0]+unit[1]*n[1]+unit[2]*n[2];
    if(d<.965) continue;
    const q=Math.sqrt(Math.max(0,1-d*d))/(d*crater.tan);
    if(q>1.4) continue;
    let h;
    if(q<.14) h=.095-.157*q/.14;
    else if(q<.65) h=-.062-.058*(q-.14)/.51;
    else if(q<.81) h=-.12+.16*(q-.65)/.16;
    else if(q<1) h=.04+.156*(q-.81)/.19;
    else h=.196*(1-(q-1)/.4);
    radius+=h*(crater.reliefScale??1);
  }
  return radius;
}

export function projectLunarTrace(point, terrain) {
  const distance=Math.hypot(...point);
  // The upper endpoints of the optical sightlines stay at the lens.
  if(distance>terrain.radius+.5) return point;
  const unit=point.map(v=>v/distance);
  const radius=lunarRadius(unit,terrain)+.065;
  return unit.map(v=>v*radius);
}
