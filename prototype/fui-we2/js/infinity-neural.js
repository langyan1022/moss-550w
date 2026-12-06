/**
 * Self-contained WE2 WebGL2 ∞ GPU Particle Neural Brain Renderer
 * with non-blocking KHR_parallel_shader_compile prewarm and graceful
 * deterministic Canvas2D fallback (zero Math.random, zero blur/shadowBlur).
 *
 * Exports:
 *   INFINITY_STYLES, getInfinityStyle, setInfinityStyle,
 *   createInfinityCameraState, stepInfinityCamera,
 *   prewarmInfinityGpu, renderInfinityGpu, disposeGpuRenderer,
 *   getInfinityGpuDiagnostics, renderInfinityFallback2D
 */
export const INFINITY_STYLES = Object.freeze(['beam', 'aura']);

const STORAGE_KEY = 'moss.infinity.style';
const TAU = Math.PI * 2;
const HOME_YAW = 0.28;
const HOME_PITCH = 0.24;
const ORBIT_ZOOM = 9.65;
const ACTIVE_ZOOM = 8.35;
const ORBIT_YAW_RATE = 0.24;   // ~26.2s per 360°, ~52.4s per full 720° double cycle
const ORBIT_PITCH_RATE = 0.12; // 1:2 Hopf ratio: 720° yaw pairs with 360° full meridian pitch

function shortestAngleDelta(current, target) {
  let d = (target - current) % TAU;
  if (d > Math.PI) d -= TAU;
  if (d < -Math.PI) d += TAU;
  return d;
}

export function createInfinityCameraState({
  yaw = HOME_YAW,
  pitch = HOME_PITCH,
  zoom = ORBIT_ZOOM,
} = {}) {
  return {
    yaw,
    pitch,
    zoom,
    homeYaw: yaw,
    homePitch: pitch,
    orbitZoom: zoom,
    activeZoom: Math.max(7.2, Math.min(ACTIVE_ZOOM, zoom - 1.2)),
    speedMult: 0.95,
    orbitActive: true,
    manualHoldUntil: 0,
    userZoomOverride: false,
    swayTime: 0,
  };
}

/**
 * Advances ∞ Quantum Brain camera & particle velocity:
 * - Standby: smooth 720° dual-axis spherical orbit (2:1 yaw:pitch ratio) so every 3D face is revealed.
 * - Thinking / active cognition: shortest-arc gimbal return to canonical front-facing ∞ view +
 *   subtle push-in zoom + smooth particle overdrive (~2.65× velocity).
 * - Honors manual pointer drag (brief 4.5s inspection hold on release), [F] freeze, and reduced motion.
 */
export function stepInfinityCamera(cam, {
  dt = 0.016,
  phase = 'standby',
  thinkingActive = false,
  dragging = false,
  nowMs = 0,
  frozen = false,
} = {}) {
  const normPhase = String(phase || 'standby').toLowerCase();
  const cognizing = Boolean(thinkingActive || normPhase === 'thinking' || normPhase === 'takeover');
  const engaged = cognizing || normPhase === 'speaking' || normPhase === 'listening';

  const targetSpeed = normPhase === 'takeover'
    ? 3.2
    : cognizing
      ? 2.65
      : normPhase === 'speaking'
        ? 1.65
        : normPhase === 'listening'
          ? 1.35
          : 0.95;

  if (frozen) {
    return { speedMult: cam.speedMult, cognizing, engaged, orbitActive: cam.orbitActive };
  }

  const safeDt = clamp(Number(dt) || 0.016, 0, 0.08);
  cam.speedMult += (targetSpeed - cam.speedMult) * (1 - Math.exp(-safeDt * 4.5));
  cam.swayTime += safeDt;

  if (dragging) {
    cam.orbitActive = false;
    return { speedMult: cam.speedMult, cognizing, engaged, orbitActive: false };
  }

  if (engaged) {
    cam.orbitActive = false;
    cam.manualHoldUntil = 0;
    const ease = 1 - Math.exp(-safeDt * (cognizing ? 5.2 : 3.6));
    const microYaw = Math.sin(cam.swayTime * (cognizing ? 1.1 : 0.65)) * 0.04;
    const microPitch = Math.cos(cam.swayTime * (cognizing ? 0.85 : 0.5)) * 0.025;
    const targetYaw = cam.homeYaw + microYaw;
    const targetPitch = cam.homePitch + microPitch;
    const dy = shortestAngleDelta(cam.yaw, targetYaw);
    const dp = shortestAngleDelta(cam.pitch, targetPitch);
    cam.yaw += dy * ease;
    cam.pitch += dp * ease;
    if (Math.abs(dy) < 0.004 && Math.abs(cam.yaw) > TAU) {
      cam.yaw = targetYaw - dy;
    }
    if (Math.abs(dp) < 0.004 && Math.abs(cam.pitch) > TAU) {
      cam.pitch = targetPitch - dp;
    }
    if (!cam.userZoomOverride) {
      const targetZoom = cognizing ? cam.activeZoom : (cam.activeZoom + 0.3);
      cam.zoom += (targetZoom - cam.zoom) * (1 - Math.exp(-safeDt * 4.0));
    }
  } else if (nowMs < (cam.manualHoldUntil || 0)) {
    cam.orbitActive = false;
  } else {
    cam.orbitActive = true;
    cam.yaw = (cam.yaw + safeDt * ORBIT_YAW_RATE) % (TAU * 2);
    cam.pitch = (cam.pitch + safeDt * ORBIT_PITCH_RATE) % TAU;
    if (!cam.userZoomOverride) {
      cam.zoom += (cam.orbitZoom - cam.zoom) * (1 - Math.exp(-safeDt * 2.2));
    }
  }

  return { speedMult: cam.speedMult, cognizing, engaged, orbitActive: cam.orbitActive };
}
const STAGE_IDS = ['perceive', 'memory', 'route', 'tools', 'synthesize', 'affect'];
const STAGE_NAMES = ['PERCEIVE', 'MEMORY', 'ROUTE', 'TOOLS', 'SYNTH', 'AFFECT'];

const renderers = new Map();
const lostUntil = new Map();
const recoveryCleanups = new Map();
const prewarmTimers = new Map();

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const finite = (n, fallback) => (Number.isFinite(Number(n)) ? Number(n) : fallback);

export function getInfinityStyle() {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'aura' ? 'aura' : 'beam';
  } catch {
    return 'beam';
  }
}

export function setInfinityStyle(style) {
  const next = style === 'aura' ? 'aura' : 'beam';
  const previous = getInfinityStyle();
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // Private browsing can block storage.
  }
  if (next !== previous && typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
    window.dispatchEvent(new CustomEvent('moss-infinity-style', { detail: { style: next } }));
  }
  return next;
}

const VS_POINTS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
layout(location=1) in vec3 aEnd;
uniform vec2 uSize;
uniform vec4 uCamera;
uniform float uT;
uniform float uCoh;
uniform float uHot[6];
uniform int uMode;
uniform int uStyle;
uniform int uActive;
uniform float uFlash;
out vec3 vColor;
out float vAlpha;
out float vSoft;
const float TAU = 6.28318530718;
const float LA = 4.6, LB = 1.95, LD = 1.8, W = .42, BS = 1.4;
float hash(float x) { return fract(sin(x * 127.1 + 17.7) * 43758.5453123); }
vec3 curve(float u) { return vec3(LA*cos(u), LB*sin(2.*u), LD*sin(2.*u)*cos(u)); }
vec3 tangent(float u) {
  return normalize(vec3(-LA*sin(u), 2.*LB*cos(2.*u),
    LD*(2.*cos(2.*u)*cos(u)-sin(2.*u)*sin(u))));
}
vec3 ribbon(float u, float across, float fiber) {
  vec3 t = tangent(u);
  vec3 n = normalize(cross(vec3(.0,.0,1.), t) + vec3(.0,.001,.0));
  vec3 b = normalize(cross(t,n));
  float bank = .85*sin(2.*u) + .3*sin(uT*.35 + u);
  float wd = W * (.78 + .22*sin(u*3. + fiber*.3));
  return curve(u) + across*wd*(n*cos(bank)+b*sin(bank));
}
float brainFade(vec3 p) {
  return mix(.04, 1., smoothstep(.70, 1.12,
    length((p - vec3(0., .1, 0.)) / vec3(1.40, .92, 1.12))));
}
float fold(vec3 p) {
  vec3 w = p + .08*sin(p.yzx*11. + sin(p.zxy*6.)*1.3);
  return .095*sin(w.y*25. + 2.8*sin(w.z*10.) + 1.2*sin(w.x*7.))
    + .027*sin(w.x*29. + w.z*13.);
}
vec3 brainPoint(int i) {
  float id = float(i), N = i < 20000 ? 20000. : 4000.;
  float j = i < 20000 ? id : id - 20000.;
  float y = 1. - 2.*(j+.5)/N;
  float a = j*2.3999632297;
  vec3 p = vec3(cos(a)*sqrt(max(.0,1.-y*y)), y, sin(a)*sqrt(max(.0,1.-y*y)));
  float vol = i < 20000 ? 1. : pow(hash(j*3.91+4.), .333)*.88;
  float fissure = 1. - .18*exp(-abs(p.z)*22.)*smoothstep(-.20,.55,p.y);
  float base = smoothstep(-.90,-.57,p.y);
  float r = (1. + fold(p))*vol;
  p *= vec3(1.0,.68,1.05)*r*BS;
  p.z *= fissure; p.y = max(p.y*mix(.78,1.,base),-.72);
  p.z *= .88 + .12*cos(p.x*1.6);
  return vec3(p.z,p.y+.05,-p.x);
}
vec3 nodePos(float q) { return curve(q*TAU/6. + .5 + uT*.06); }
vec3 bezier(vec3 a, vec3 b, float t, float side) {
  if(t<.5) {
    float u=t*2., s=1.-u;
    vec3 c=a*.38+vec3(0.,.35*side,.18);
    return s*s*a+2.*s*u*c;
  }
  float u=(t-.5)*2.,s=1.-u;
  vec3 c=b*.38+vec3(0.,-.35*side,-.18);
  return 2.*s*u*c+u*u*b;
}
vec3 beamTint(float fiber, float u) {
  float f = mod(fiber,5.);
  vec3 tint=f<1. ? vec3(.18,.92,1.) : f<2. ? vec3(.14,.56,.98)
    : f<3. ? vec3(1.,.24,.20) : f<4. ? vec3(1.,.68,.22) : vec3(.84,.96,1.);
  vec3 cyan=mix(vec3(.14,.58,.98),vec3(.10,.82,1.),.5+.5*sin(u*2.));
  vec3 crimson=mix(vec3(.96,.18,.18),vec3(1.,.42,.22),.5+.5*sin(u*2.));
  float right=smoothstep(-.15,.15,cos(u));
  float tintWeight=f<2. ? right : f<4. ? 1.-right : 1.;
  return mix(mix(crimson,cyan,right),tint,.22*tintWeight);
}
void main() {
  int id = gl_VertexID;
  vec3 p=vec3(0.); vec3 color=vec3(1.); float alpha=1., point=2., soft=.28;
  bool aura = uStyle == 1;
  if (uMode == 0) {
    p=brainPoint(id);
    float ridge=pow(.5+.5*sin(p.y*31.+2.2*sin(p.x*8.)+1.4*sin(p.z*9.)),5.);
    color = aura ? mix(vec3(.05,.36,.52),vec3(1.,.70,.26),ridge*.84)
      : mix(vec3(.06,.30,.48),vec3(.98,.22,.18),ridge*.84);
    float wave = .5+.5*sin(p.y*13. + p.z*8. - uT*(uCoh> .6 ? 4.5 : 2.0));
    color += (aura ? vec3(.28,.92,1.) : vec3(.22,.88,1.))
      *wave*.32*(1.-ridge*.78);
    for(int k=0;k<6;k++) {
      float a=float(k)*2.39996;
      vec3 hot=vec3(sin(a)*.70, cos(a*1.7)*.38+.12, cos(a)*.52);
      float h=exp(-dot(p-hot,p-hot)*17.)*uHot[k];
      color += (aura ? vec3(1.,.38,.22) : vec3(1.,.72,.24))*h*2.8
        + vec3(1.,.94,.76)*h*h*1.2;
    }
    float fissureShade=mix(.16,1.,smoothstep(.04,.15,abs(p.x)));
    if (id >= 20000) { color*=.65; alpha=.07; point=1.0; }
    else { alpha=(.045+.40*ridge)*(.72+.28*wave)*fissureShade;
      point=1.0+.7*hash(float(id)*.17); }
    color *= 1. + uFlash*.85;
  } else if (uMode == 1) {
    if (aura) {
      float f=float(id), h0=hash(f*1.43+7.), s1=hash(f*2.31+19.);
      float s2=hash(f*4.11+31.), s3=hash(f*7.33+43.);
      float speed=.04+.08*s1, u=fract(h0+uT*speed)*TAU;
      vec3 t=tangent(u), n=normalize(cross(vec3(0.,0.,1.),t)+vec3(0.,.001,0.));
      vec3 wd=normalize(cross(t,n));
      float rad; vec2 off; float lf=1.;
      if(id<9800) {
        rad=pow(s2,.72)*.95;
        off=vec2(cos(s1*TAU),sin(s1*TAU))*rad
          + .14*vec2(sin(u*2.+uT*.38+h0*TAU),cos(u*3.-uT*.27+s3*TAU));
      } else {
        rad=pow(s2,.7)*.85+pow(s3,6.)*1.8;
        float angle=hash(f*5.17+11.)*TAU;
        off=vec2(cos(angle),sin(angle))*rad;
        if(s1>.92) off*=2.8;
        float life=fract(uT*(.055+.085*s1)+s2*7.);
        lf=smoothstep(0.,.12,life)*(1.-smoothstep(.62,1.,life));
        p+=vec3(sin(life*5.+s1*20.)*.34*life,
          pow(life,1.45)*(1.0+2.1*s3),cos(life*4.+s2*20.)*.34*life);
      }
      p+=curve(u)+wd*off.x*W+n*off.y*W*.65;
      float tw=.18+1.25*pow(.5+.5*sin(uT*(.6+1.6*s1)+h0*40.),2.);
      float big=hash(f*9.13)<.10 ? (2.0+2.2*hash(f*4.77))
        : (.35+.65*hash(f*4.77));
      float bright=big/(1.+big*big*big*.28);
      float lobe=smoothstep(-.25,.25,cos(u));
      color=id<9800 ? mix(vec3(1.,.66,.20),vec3(.08,.80,.96),lobe)
        : mix(vec3(1.,.72,.26),vec3(.22,.90,1.),s1);
      if(id>=9800 && hash(f*13.71)<.12) color=vec3(1.,.28,.22);
      alpha=(id<9800 ? .26+.26*s3 : .28+.32*s3)*tw*bright*lf*brainFade(p);
      point=.7+1.7*big; soft=big>1.5?.88:.52;
    } else if (id < 48160) {
      float fiber = mod(float(id),22.);
      float along = floor(float(id)/22.)/ceil(48160./22.);
      float u = along*TAU + .013*fiber;
      float across = fiber/21. * 2.-1.;
      across += .025*sin(u*13. + fiber*2. + uT*6.)*uCoh;
      p = ribbon(u,across,fiber);
      p += .010*uCoh*sin(u*21.+fiber*1.7+uT*8.)*normalize(vec3(0.,1.,.5));
      float head=0.;
      int heads=int(mod(fiber,3.))+1;
      for(int j=0;j<3;j++) {
        if(j>=heads) continue;
        float hu=fract(uT*.26 + fiber*.071 + float(j)*.333)*TAU;
        float dist=mod(hu-u+TAU,TAU);
        head=max(head, exp(-dist*220.) + .45*exp(-dist*23.));
      }
      color=beamTint(fiber,u);
      color=mix(color,vec3(1.),clamp(head*.88,0.,1.));
      alpha=(.40*.95 + min(1.,head)*.68)*brainFade(p);
      point=1.05+head*4.0; soft=.38;
    } else {
      float f=float(id-48160), h0=hash(f*1.43+7.), s1=hash(f*2.31+19.);
      float s2=hash(f*4.11+31.), s3=hash(f*7.33+43.);
      float u=fract(h0+uT*(.06+.11*s1))*TAU;
      vec3 t=tangent(u), n=normalize(cross(vec3(0.,0.,1.),t)+vec3(0.,.001,0.));
      vec3 wd=normalize(cross(t,n));
      float angle=hash(f*5.17+11.)*TAU, rad=.25+.75*sqrt(s3);
      float life=fract(uT*(.075+.055*s1)+s2*7.);
      p=curve(u)+wd*cos(angle)*rad*W+n*sin(angle)*rad*W*.65;
      p+=vec3(.20*sin(life*5.+s1*20.)*life,pow(life,1.3)*(.4+.9*s3),
        .20*cos(life*4.+s2*20.)*life);
      color=h0<.5 ? vec3(.22,.90,1.) : vec3(1.,.72,.24);
      alpha=(.08+.22*hash(f*9.73))*smoothstep(0.,.16,life)
        *(1.-smoothstep(.82,1.,life))*brainFade(p);
      point=1.1+1.6*hash(f*3.71); soft=.45;
    }
  } else if (uMode == 2) {
    float f=float(id);
    float sy=hash(f*4.27)*2.-1., sa=hash(f*7.13)*TAU, sr=9.5+hash(f*2.37)*4.5;
    float sxy=sqrt(max(0.,1.-sy*sy));
    p=vec3(cos(sa)*sxy, sy, sin(sa)*sxy)*sr;
    color=aura ? vec3(.24,.67,.80) : vec3(.32,.59,.76);
    alpha=.13+.28*hash(f*1.91); point=.8+1.4*hash(f*8.3); soft=.1;
  } else if (uMode == 3) {
    p=aPos;
    float pulse=pow(.5+.5*sin(uT*(uCoh>.6?13.:5.)+float(id)*2.7),13.);
    vec3 firing=aura && hash(float(id)*4.13)<.12 ? vec3(1.,.28,.22)
      : vec3(1.,.72,.26);
    color=mix(aura?vec3(.06,.36,.52):vec3(.08,.49,.68),firing,pulse);
    alpha=.48+.52*pulse; point=2.2+2.5*pulse; soft=.45;
  } else if (uMode == 4) {
    p=aPos; color=aura ? mix(vec3(.06,.34,.49),vec3(1.,.70,.26),hash(float(id)*1.61)*.22)
      : mix(vec3(.08,.46,.62),vec3(.72,.20,.20),hash(float(id)*1.61)*.36);
    alpha=(.09+.13*uCoh); point=1.; soft=0.;
  } else if (uMode == 5) {
    float speed=uCoh>.6?2.7:1.2;
    float t=fract(uT*speed + hash(float(id)*3.73));
    p=mix(aPos,aEnd,t);
    color=aura && hash(float(id)*4.13)<.12 ? vec3(1.,.28,.22) : vec3(1.,.72,.24);
    alpha=(.22+.7*pow(.5+.5*sin(uT*5.+float(id)),6.))*uCoh;
    point=1.5+1.7*uCoh; soft=.55;
  } else if (uMode == 6) {
    int q=id/4, layer=id%4;
    p=nodePos(float(q));
    if(layer>=2) {
      float a=uT*1.5+float(q)*TAU/6.+float(layer)*3.14159;
      p+=vec3(cos(a),sin(a),.5*sin(a*1.5))*.17;
    }
    float inB=brainFade(p);
    color=aura ? mix(vec3(1.,.72,.26),vec3(.22,.90,1.),step(0.,p.x))
      : mix(vec3(1.,.32,.22),vec3(.18,.92,1.),step(0.,p.x));
    if (q==uActive) color=vec3(1.,.72,.24);
    alpha=(layer==0?.20:layer==1?.94:.7)*inB;
    point=layer==0?22.:layer==1?5.5:2.8;
    soft=layer==0?.85:.35;
  } else if (uMode == 7) {
    int arc=id/48, segment=(id%48)/2, endpoint=id%2;
    float t=(float(segment+endpoint))/24.;
    p=bezier(nodePos(float(arc)),nodePos(float((arc+3)%6)),t,arc%2==0?1.:-1.);
    color=aura ? (arc%2==0 ? vec3(.22,.90,1.) : vec3(1.,.72,.26))
      : (arc%2==0 ? vec3(.18,.92,1.) : vec3(1.,.46,.22));
    alpha=(.035+.24*uCoh)*(1.-.3*abs(t-.5))*brainFade(p); point=1.; soft=0.;
  }
  float cy=cos(uCamera.x), sy=sin(uCamera.x), cp=cos(uCamera.y), sp=sin(uCamera.y);
  float rx=cy*p.x+sy*p.z, rz=-sy*p.x+cy*p.z;
  float ry=cp*p.y-sp*rz, depth=sp*p.y+cp*rz;
  if (uMode == 2) {
    alpha *= smoothstep(5.5, 0.5, depth);
  }
  float viewZ=max(1.,uCamera.z-depth);
  float scale=uCamera.w/viewZ;
  gl_Position=vec4(rx*scale/(uSize.x*.5),ry*scale*.86/(uSize.y*.5),
    clamp((viewZ-2.)/20.*2.-1.,-1.,1.),1.);
  gl_PointSize=clamp(point*scale/(uCamera.w/uCamera.z),.5,40.);
  vColor=color; vAlpha=alpha; vSoft=soft;
}`;

const FS_POINTS = `#version 300 es
precision highp float;
in vec3 vColor;
in float vAlpha;
in float vSoft;
uniform int uLines;
out vec4 o;
void main() {
  float a=vAlpha;
  if(uLines==0) {
    float r=length(gl_PointCoord-.5)*2.;
    a *= (1.-smoothstep(.28,1.,r)) * mix(1.,exp(-r*r*2.4),vSoft);
  }
  o=vec4(vColor*a,a);
}`;

const VS_FULL = `#version 300 es
precision highp float;
out vec2 uv;
void main() {
  vec2 p=vec2(float((gl_VertexID<<1)&2),float(gl_VertexID&2));
  uv=p; gl_Position=vec4(p*2.-1.,0.,1.);
}`;

const FS_BLOOM = `#version 300 es
precision highp float;
in vec2 uv;
uniform sampler2D uInput;
uniform vec2 uDir;
out vec4 o;
void main() {
  vec3 c=texture(uInput,uv).rgb*.227027;
  c+=(texture(uInput,uv+uDir*1.384615).rgb+texture(uInput,uv-uDir*1.384615).rgb)*.316216;
  c+=(texture(uInput,uv+uDir*3.230769).rgb+texture(uInput,uv-uDir*3.230769).rgb)*.070270;
  o=vec4(c,1.);
}`;

const FS_COMP = `#version 300 es
precision highp float;
in vec2 uv;
uniform sampler2D uScene;
uniform sampler2D uBloom0;
uniform sampler2D uBloom1;
uniform sampler2D uBloom2;
uniform vec2 uPixel;
uniform float uTransparent;
uniform int uStyle;
out vec4 o;
void main() {
  vec3 scene=texture(uScene,uv).rgb;
  vec2 chroma=vec2(uPixel.x*1.1,0.);
  scene.r=texture(uScene,uv+chroma).r;
  scene.b=texture(uScene,uv-chroma).b;
  vec3 bloom=texture(uBloom0,uv).rgb*.54 + texture(uBloom1,uv).rgb*.32
    + texture(uBloom2,uv).rgb*.19;
  vec3 c=scene+bloom;
  c=1.-exp(-c*1.35);
  c=pow(c,vec3(.94));
  if(uTransparent>.5) {
    float a=clamp(max(c.r,max(c.g,c.b))*1.55,0.,1.);
    o=vec4(c,a);
  } else {
    float d=length((uv-.5)*vec2(1.5,1.));
    vec3 glow=uStyle==1 ? vec3(.006,.018,.024) : vec3(.018,.012,.014);
    vec3 base=vec3(4.,7.,10.)/255. + glow*exp(-d*d*7.);
    c+=base;
    c*=1.-.20*smoothstep(.40,.88,d);
    o=vec4(c,1.);
  }
}`;

function startShader(gl, type, source) {
  const s = gl.createShader(type);
  gl.shaderSource(s, source);
  gl.compileShader(s);
  return s;
}

function startProgram(gl, vert, frag, name) {
  const vs = startShader(gl, gl.VERTEX_SHADER, vert);
  const fs = startShader(gl, gl.FRAGMENT_SHADER, frag);
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  return { name, prog, vs, fs };
}

function deterministicRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function makeNeuralGraph() {
  const rand = deterministicRng(0x5500b1a1);
  const nodes = [];
  for (let i = 0; i < 120; i += 1) {
    const u = rand() * TAU;
    const v = rand() * 2 - 1;
    const r = Math.cbrt(rand()) * 0.79;
    const planar = Math.sqrt(1 - v * v);
    const x = Math.cos(u) * planar * r * 1.4;
    const y = v * r * 0.90 + 0.05;
    const z = Math.sin(u) * planar * r * 1.08;
    nodes.push([z, y, -x]);
  }
  const edges = [];
  const edgeKeys = new Set();
  for (let i = 0; i < nodes.length; i += 1) {
    const near = [];
    for (let j = 0; j < nodes.length; j += 1) {
      if (i === j) continue;
      const a = nodes[i], b = nodes[j];
      near.push([j, (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2]);
    }
    near.sort((a, b) => a[1] - b[1]);
    for (let n = 0; n < 3; n += 1) {
      const j = near[n][0];
      const a = Math.min(i, j), b = Math.max(i, j);
      const key = `${a}:${b}`;
      if (!edgeKeys.has(key)) {
        edgeKeys.add(key);
        edges.push([a, b]);
      }
    }
  }
  return {
    positions: new Float32Array(nodes.flat()),
    lines: new Float32Array(edges.flatMap(([i, j]) => [...nodes[i], ...nodes[j]])),
    starts: new Float32Array(edges.flatMap(([i]) => nodes[i])),
    ends: new Float32Array(edges.flatMap(([, j]) => nodes[j])),
    signals: edges.length,
  };
}

const NEURAL_GRAPH = makeNeuralGraph();

function createTarget(gl, w, h, format) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    format,
    w,
    h,
    0,
    gl.RGBA,
    format === gl.RGBA16F ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE,
    null,
  );
  const fbo = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
    gl.deleteFramebuffer(fbo);
    gl.deleteTexture(tex);
    throw new Error('Infinity GPU framebuffer incomplete');
  }
  return { tex, fbo, w, h };
}

function makeBuffer(gl, values) {
  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, values, gl.STATIC_DRAW);
  return buf;
}

function curveJS(u) {
  return {
    x: 4.6 * Math.cos(u),
    y: 1.95 * Math.sin(2 * u),
    z: 1.8 * Math.sin(2 * u) * Math.cos(u),
  };
}

function projectPoint(p, camera, w, h) {
  const cy = Math.cos(camera.yaw), sy = Math.sin(camera.yaw);
  const cp = Math.cos(camera.pitch), sp = Math.sin(camera.pitch);
  const rx = cy * p.x + sy * p.z;
  const rz = -sy * p.x + cy * p.z;
  const ry = cp * p.y - sp * rz;
  const depth = sp * p.y + cp * rz;
  const scale = camera.focal / Math.max(1, camera.zoom - depth);
  return { sx: w * 0.5 + rx * scale, sy: h * 0.5 - ry * scale * 0.86, scale, depth };
}

function drawMemoryOrbitOverlay(ctx, w, h, camera, o, hitTargets) {
  const fragments = Array.isArray(o.memoryFragments)
    ? o.memoryFragments
    : (Array.isArray(o.memoryOrbs) ? o.memoryOrbs : []);
  if (!fragments.length) return;
  const count = Math.min(18, fragments.length);
  ctx.save();
  ctx.font = '9px "JetBrains Mono", ui-monospace, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (let i = 0; i < count; i += 1) {
    const item = fragments[i];
    if (!item) continue;
    const u = (i / Math.max(1, count)) * TAU + camera.t * 0.11 + 0.35;
    const base = curveJS(u);
    const lift = ((i % 3) - 1) * 0.34;
    const pt = projectPoint({ x: base.x * 1.06, y: base.y + lift, z: base.z * 1.06 }, camera, w, h);
    const hit = Boolean(item.hit || item.pinned);
    const id = String(item.id || `mem-${i}`);
    const label = String(item.label || item.key || item.text || item.title || `MEM-${i + 1}`).slice(0, 18);
    const color = hit ? '#f5b938' : '#7bc9e8';
    const sz = hit ? 5 : 3;
    ctx.fillStyle = color;
    ctx.fillRect(pt.sx - sz * 0.5, pt.sy - sz * 0.5, sz, sz);
    const target = {
      id,
      kind: 'memory',
      label,
      detail: String(item.detail || item.value || item.text || '').slice(0, 80),
      sx: pt.sx,
      sy: pt.sy,
      r: hit ? 10 : 7,
      hit,
    };
    hitTargets.push(target);
    if (o.hoveredId === id) {
      ctx.strokeStyle = '#f5b938';
      ctx.lineWidth = 1;
      ctx.strokeRect(pt.sx - 8, pt.sy - 8, 16, 16);
      ctx.fillStyle = '#f2f6f8';
      ctx.fillText(label, clamp(pt.sx, 48, w - 48), clamp(pt.sy - 16, 12, h - 12));
    }
  }
  ctx.restore();
}

function clearPrewarmTimer(key) {
  const cancel = prewarmTimers.get(key);
  if (cancel) {
    cancel();
    prewarmTimers.delete(key);
  }
}

function clearContextCooldown(key) {
  recoveryCleanups.get(key)?.();
  recoveryCleanups.delete(key);
  lostUntil.delete(key);
}

function waitForContextRestore(key, canvas) {
  disposeGpuRenderer(key);
  lostUntil.set(key, Date.now() + 1200);
  const allowRestore = (event) => event.preventDefault();
  const onRestore = () => clearContextCooldown(key);
  canvas.addEventListener?.('webglcontextlost', allowRestore);
  canvas.addEventListener?.('webglcontextrestored', onRestore);
  recoveryCleanups.set(key, () => {
    canvas.removeEventListener?.('webglcontextlost', allowRestore);
    canvas.removeEventListener?.('webglcontextrestored', onRestore);
  });
}

class InfinityRenderer {
  constructor(canvas, key, gl) {
    this.canvas = canvas;
    this.key = key;
    this.gl = gl;
    this.parallelExt = gl.getExtension('KHR_parallel_shader_compile') || null;
    this.format = gl.getExtension('EXT_color_buffer_float') && gl.getExtension('EXT_float_blend')
      ? gl.RGBA16F
      : gl.RGBA8;

    // Kick off compilation & linking for all 3 programs asynchronously when supported
    this.pendingPrograms = {
      points: startProgram(gl, VS_POINTS, FS_POINTS, 'particles'),
      bloom: startProgram(gl, VS_FULL, FS_BLOOM, 'bloom'),
      comp: startProgram(gl, VS_FULL, FS_COMP, 'compositor'),
    };
    this.points = this.pendingPrograms.points.prog;
    this.bloom = this.pendingPrograms.bloom.prog;
    this.comp = this.pendingPrograms.comp.prog;
    this.ready = false;
    this.failed = false;
    this.warmed = false;

    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    this.buffers = {
      nodes: makeBuffer(gl, NEURAL_GRAPH.positions),
      lines: makeBuffer(gl, NEURAL_GRAPH.lines),
      starts: makeBuffer(gl, NEURAL_GRAPH.starts),
      ends: makeBuffer(gl, NEURAL_GRAPH.ends),
    };
    this.targets = [];
    this.hot = new Float32Array(6);
    this.flash = 0;
    this.lastT = 0;
    this.lastCross = -1;
    this.lastStage = -1;
    this.lastReplay = 0;
    this.frameCount = 0;
    this.webglErrors = [];
    this.width = 0;
    this.height = 0;
    this.hdr = this.format === gl.RGBA16F;
    this.locations = {};

    this.onContextLost = (event) => {
      event.preventDefault();
      waitForContextRestore(key, canvas);
    };
    this.onContextRestored = () => clearContextCooldown(key);
    canvas.addEventListener?.('webglcontextlost', this.onContextLost);
    canvas.addEventListener?.('webglcontextrestored', this.onContextRestored);
  }

  checkReady(allowSync = false) {
    if (this.ready) return true;
    if (this.failed) return false;
    const gl = this.gl;
    if (this.parallelExt && !allowSync) {
      const statusEnum = this.parallelExt.COMPLETION_STATUS_KHR;
      for (const entry of Object.values(this.pendingPrograms)) {
        if (!gl.getProgramParameter(entry.prog, statusEnum)) {
          return false;
        }
      }
    }

    for (const [key, entry] of Object.entries(this.pendingPrograms)) {
      gl.deleteShader(entry.vs);
      gl.deleteShader(entry.fs);
      if (!gl.getProgramParameter(entry.prog, gl.LINK_STATUS)) {
        this.failed = true;
        return false;
      }
      this.locations[key] = {};
      const uniforms = key === 'points'
        ? ['uSize', 'uCamera', 'uT', 'uCoh', 'uHot', 'uMode', 'uStyle', 'uActive', 'uFlash', 'uLines']
        : key === 'bloom'
          ? ['uInput', 'uDir']
          : ['uScene', 'uBloom0', 'uBloom1', 'uBloom2', 'uPixel', 'uTransparent', 'uStyle'];
      for (const uniform of uniforms) {
        this.locations[key][uniform] = gl.getUniformLocation(entry.prog, uniform);
      }
    }
    this.pendingPrograms = null;
    this.ready = true;
    return true;
  }

  warmup() {
    if (this.warmed || !this.checkReady(true)) return false;
    try {
      this.resize(64, 64);
      this.scenePass(64, 64, {
        style: getInfinityStyle(),
        timeSec: 0.42,
        ambient: true,
        reducedMotion: true,
        transparentBg: false,
      });
      this.passBloom();
      this.composite(false, getInfinityStyle());
      this.gl.flush();
      this.warmed = true;
      return true;
    } catch {
      return false;
    }
  }

  resize(width, height) {
    if (width === this.width && height === this.height) return;
    this.destroyTargets();
    this.canvas.width = width;
    this.canvas.height = height;
    this.width = width;
    this.height = height;
    const gl = this.gl;
    const build = () => {
      this.scene = createTarget(gl, width, height, this.format);
      this.targets = [];
      for (let level = 1; level <= 3; level += 1) {
        const w = Math.max(1, width >> level);
        const h = Math.max(1, height >> level);
        this.targets.push([createTarget(gl, w, h, this.format), createTarget(gl, w, h, this.format)]);
      }
    };
    try {
      build();
    } catch (error) {
      if (this.format !== gl.RGBA16F) throw error;
      this.destroyTargets();
      this.format = gl.RGBA8;
      this.hdr = false;
      build();
    }
  }

  destroyTargets() {
    const gl = this.gl;
    for (const target of [this.scene, ...(this.targets || []).flat()].filter(Boolean)) {
      gl.deleteFramebuffer(target.fbo);
      gl.deleteTexture(target.tex);
    }
    this.scene = null;
    this.targets = [];
  }

  bindPosition(buffer, end = null) {
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    if (end) {
      gl.bindBuffer(gl.ARRAY_BUFFER, end);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);
    } else {
      gl.disableVertexAttribArray(1);
    }
  }

  scenePass(w, h, o) {
    const gl = this.gl;
    const loc = this.locations.points;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.scene.fbo);
    gl.viewport(0, 0, this.width, this.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    gl.disable(gl.DEPTH_TEST);
    gl.useProgram(this.points);
    gl.bindVertexArray(this.vao);

    const t = o.reducedMotion ? 0.42 : finite(o.timeSec, 0);
    const ambient = o.ambient !== false;
    const coh = ambient ? 0.35 : 0.92;
    const stage = clamp(Math.round(finite(o.activeStageIdx, 0)), 0, 5);
    const dt = this.lastT ? clamp(finite(o.dtSec, t - this.lastT), 0, 0.15) : 0;
    if (t < this.lastT) {
      this.hot.fill(0);
      this.flash = 0;
      this.lastCross = -1;
    }
    this.lastT = t;
    for (let i = 0; i < 6; i += 1) this.hot[i] *= Math.exp(-dt * (ambient ? 3 : 1.8));
    this.flash *= Math.exp(-dt * 9);
    const pulse = t * (ambient ? 0.58 : 1.46);
    const crossed = Math.floor((pulse - Math.PI * 0.5) / Math.PI);
    if (crossed > this.lastCross) {
      const n = ((crossed % 6) + 6) % 6;
      this.hot[n] = 1;
      this.hot[(n + 3) % 6] = Math.max(this.hot[(n + 3) % 6], 0.58);
      this.lastCross = crossed;
    }
    const memList = Array.isArray(o.memoryFragments) ? o.memoryFragments : (Array.isArray(o.memoryOrbs) ? o.memoryOrbs : []);
    const memoryHits = memList.filter((orb) => orb?.hit || orb?.pinned).length;
    if (!ambient && memoryHits > 0) this.hot[1] = Math.max(this.hot[1], Math.min(0.65, 0.14 + memoryHits * 0.08));
    if (o.isError) this.hot[stage] = Math.max(this.hot[stage], 0.85);
    const progress = finite(o.replayProgress, 1);
    if (!ambient && ((progress >= 0.95 && this.lastReplay < 0.95) || (stage === 5 && this.lastStage !== 5))) {
      this.hot[stage] = 1;
      this.flash = 1;
    }
    this.lastReplay = progress;
    this.lastStage = stage;

    const yaw = finite(o.yaw, 0.28);
    const pitch = finite(o.pitch, 0.26);
    const zoom = clamp(finite(o.zoom, 9.4), 6.2, 14);
    const focal = Math.min(w / 10.1, h / 4.8) * 8.0;

    gl.uniform2f(loc.uSize, w, h);
    gl.uniform4f(loc.uCamera, yaw, pitch, zoom, focal);
    gl.uniform1f(loc.uT, t);
    gl.uniform1f(loc.uCoh, coh);
    gl.uniform1fv(loc.uHot, this.hot);
    gl.uniform1i(loc.uStyle, o.style === 'aura' ? 1 : 0);
    gl.uniform1i(loc.uActive, stage);
    gl.uniform1f(loc.uFlash, this.flash);
    gl.uniform1i(loc.uLines, 0);

    const draw = (mode, count, primitive = gl.POINTS) => {
      gl.uniform1i(loc.uMode, mode);
      gl.drawArrays(primitive, 0, count);
    };
    gl.disableVertexAttribArray(0);
    gl.disableVertexAttribArray(1);
    if (!o.transparentBg) draw(2, 900);
    draw(7, 6 * 48, gl.LINES);
    draw(1, o.style === 'aura' ? 28000 : 56000);
    this.bindPosition(this.buffers.lines);
    gl.uniform1i(loc.uLines, 1);
    draw(4, NEURAL_GRAPH.lines.length / 3, gl.LINES);
    gl.uniform1i(loc.uLines, 0);
    this.bindPosition(this.buffers.nodes);
    draw(3, 120);
    this.bindPosition(this.buffers.starts, this.buffers.ends);
    draw(5, NEURAL_GRAPH.signals);
    gl.disableVertexAttribArray(0);
    gl.disableVertexAttribArray(1);
    draw(0, 24000);
    draw(6, 24);
    gl.disable(gl.BLEND);
    return { yaw, pitch, zoom, focal, t };
  }

  passBloom() {
    const gl = this.gl;
    const loc = this.locations.bloom;
    gl.useProgram(this.bloom);
    gl.bindVertexArray(this.vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(loc.uInput, 0);
    let source = this.scene;
    for (const [a, b] of this.targets) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, a.fbo);
      gl.viewport(0, 0, a.w, a.h);
      gl.bindTexture(gl.TEXTURE_2D, source.tex);
      gl.uniform2f(loc.uDir, 0, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.bindFramebuffer(gl.FRAMEBUFFER, b.fbo);
      gl.bindTexture(gl.TEXTURE_2D, a.tex);
      gl.uniform2f(loc.uDir, 1 / a.w, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.bindFramebuffer(gl.FRAMEBUFFER, a.fbo);
      gl.bindTexture(gl.TEXTURE_2D, b.tex);
      gl.uniform2f(loc.uDir, 0, 1 / a.h);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      source = a;
    }
  }

  composite(transparent, style) {
    const gl = this.gl;
    const loc = this.locations.comp;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.width, this.height);
    gl.useProgram(this.comp);
    gl.bindVertexArray(this.vao);
    const textures = [this.scene.tex, ...this.targets.map((pair) => pair[0].tex)];
    ['uScene', 'uBloom0', 'uBloom1', 'uBloom2'].forEach((name, i) => {
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, textures[i]);
      gl.uniform1i(loc[name], i);
    });
    gl.uniform2f(loc.uPixel, 1 / this.width, 1 / this.height);
    gl.uniform1f(loc.uTransparent, transparent ? 1 : 0);
    gl.uniform1i(loc.uStyle, style === 'aura' ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  targetsFor(o, camera, w, h) {
    const stages = Array.isArray(o.stages) ? o.stages : [];
    const targets = [{
      id: 'brain',
      kind: 'brain',
      label: '550W BRAIN',
      detail: 'QUANTUM NEURAL CORE',
      ...projectPoint({ x: 0, y: 0, z: 0 }, camera, w, h),
      r: Math.max(17, (camera.focal / camera.zoom) * 0.65),
      hit: true,
    }];
    for (let q = 0; q < 6; q += 1) {
      const p = curveJS((q * TAU) / 6 + 0.5 + camera.t * 0.06);
      const spec = stages.find((s) => s?.id === STAGE_IDS[q]) || stages[q] || {};
      targets.push({
        id: STAGE_IDS[q],
        kind: 'node',
        label: String(spec.name || spec.short || STAGE_NAMES[q]),
        detail: String(spec.sub || spec.detail || spec.short || STAGE_NAMES[q]),
        ...projectPoint(p, camera, w, h),
        r: Math.max(8, (camera.focal / camera.zoom) * 0.13),
        hit: q === o.activeStageIdx || Boolean(spec.fired),
      });
    }
    return targets;
  }

  render(ctx, w, h, o) {
    this.resize(Math.max(1, Math.round(w)), Math.max(1, Math.round(h)));
    const camera = this.scenePass(w, h, o);
    this.passBloom();
    this.composite(Boolean(o.transparentBg), o.style);
    if (o.transparentBg) ctx.clearRect(0, 0, w, h);
    ctx.drawImage(this.canvas, 0, 0, w, h);

    const hitTargets = this.targetsFor(o, camera, w, h);
    drawMemoryOrbitOverlay(ctx, w, h, camera, o, hitTargets);

    ctx.save();
    ctx.font = '9px "JetBrains Mono", ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#7bc9e8';
    ctx.fillText('550W BRAIN', w * 0.5, h * 0.5 + Math.min(40, h * 0.17));
    const highlighted = hitTargets.find((target) => target.id === o.hoveredId)
      || (o.ambient === false ? hitTargets[clamp(Math.round(finite(o.activeStageIdx, 0)) + 1, 1, 6)] : null);
    if (highlighted && highlighted.id !== 'brain' && highlighted.kind !== 'memory') {
      ctx.fillStyle = '#f5b938';
      ctx.fillText(highlighted.label, clamp(highlighted.sx, 40, w - 40), clamp(highlighted.sy - 18, 12, h - 12));
    }
    ctx.restore();

    this.warmed = true;
    this.frameCount += 1;
    if (this.frameCount === 1 || this.frameCount % 120 === 0) {
      const error = this.gl.getError();
      if (error !== this.gl.NO_ERROR) this.webglErrors.push(error);
    }
    return { rendered: true, mode: 'webgl2', hitTargets };
  }

  destroy() {
    this.canvas.removeEventListener?.('webglcontextlost', this.onContextLost);
    this.canvas.removeEventListener?.('webglcontextrestored', this.onContextRestored);
    const gl = this.gl;
    this.destroyTargets();
    if (this.pendingPrograms) {
      for (const entry of Object.values(this.pendingPrograms)) {
        gl.deleteShader(entry.vs);
        gl.deleteShader(entry.fs);
      }
      this.pendingPrograms = null;
    }
    for (const buf of Object.values(this.buffers)) gl.deleteBuffer(buf);
    gl.deleteVertexArray(this.vao);
    gl.deleteProgram(this.points);
    gl.deleteProgram(this.bloom);
    gl.deleteProgram(this.comp);
  }
}

function getOrCreateRenderer(key, ownerDoc) {
  const retryAt = lostUntil.get(key);
  if (retryAt !== undefined) {
    if (Date.now() < retryAt) return null;
    clearContextCooldown(key);
  }
  let renderer = renderers.get(key);
  if (renderer) return renderer;

  const owner = ownerDoc || (typeof document !== 'undefined' ? document : null);
  const canvas = owner?.createElement?.('canvas')
    || (typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(1, 1) : null);
  const gl = canvas?.getContext?.('webgl2', {
    alpha: true,
    premultipliedAlpha: true,
    antialias: false,
    preserveDrawingBuffer: true,
    powerPreference: 'high-performance',
  });
  if (!gl || typeof gl.getExtension !== 'function' || typeof gl.createShader !== 'function'
    || typeof gl.drawArrays !== 'function' || typeof gl.isContextLost !== 'function'
    || typeof gl.RGBA16F !== 'number') {
    return null;
  }
  if (gl.isContextLost()) {
    waitForContextRestore(key, canvas);
    return null;
  }
  try {
    renderer = new InfinityRenderer(canvas, key, gl);
    renderers.set(key, renderer);
    return renderer;
  } catch {
    return null;
  }
}

/** Pre-creates the offscreen WebGL2 renderer and compiles/warms shaders during idle so first entry is <300ms. */
export function prewarmInfinityGpu(key = 'default', ownerDoc = null) {
  const id = String(key || 'default');
  if (prewarmTimers.has(id)) return;
  const renderer = getOrCreateRenderer(id, ownerDoc);
  if (!renderer || renderer.warmed) return;

  let attempts = 0;
  const scheduleStep = (fn) => {
    if (typeof requestIdleCallback === 'function') {
      const handle = requestIdleCallback(fn, { timeout: 600 });
      prewarmTimers.set(id, () => cancelIdleCallback(handle));
    } else {
      const handle = setTimeout(fn, 60);
      prewarmTimers.set(id, () => clearTimeout(handle));
    }
  };

  const step = () => {
    prewarmTimers.delete(id);
    const active = renderers.get(id);
    if (!active || active.failed || active.gl.isContextLost()) return;
    attempts += 1;
    if (active.checkReady(attempts >= 12)) {
      active.warmup();
      return;
    }
    if (attempts < 20) scheduleStep(step);
  };
  scheduleStep(step);
}

/** Graceful deterministic Canvas2D fallback when WebGL2 is unavailable or still compiling asynchronously. */
export function renderInfinityFallback2D(ctx, width, height, opts = {}) {
  if (!ctx) return { rendered: false, mode: 'none', hitTargets: [] };
  const w = Math.max(1, finite(width, 400));
  const h = Math.max(1, finite(height, 260));
  const t = opts.reducedMotion ? 0.42 : finite(opts.timeSec, 0);
  const yaw = finite(opts.yaw, 0.28);
  const pitch = finite(opts.pitch, 0.26);
  const zoom = clamp(finite(opts.zoom, 9.4), 6.2, 14);
  const focal = Math.min(w / 10.1, h / 4.8) * 8.0;
  const camera = { yaw, pitch, zoom, focal, t };
  const aura = opts.style === 'aura';
  const activeIdx = clamp(Math.round(finite(opts.activeStageIdx, 0)), 0, 5);

  ctx.save();
  if (opts.transparentBg) ctx.clearRect(0, 0, w, h);
  else {
    ctx.fillStyle = '#04070a';
    ctx.fillRect(0, 0, w, h);
  }

  ctx.lineWidth = 1;
  ctx.strokeStyle = aura ? '#f5b938' : '#7bc9e8';
  ctx.globalAlpha = 0.35;
  ctx.beginPath();
  for (let i = 0; i <= 96; i += 1) {
    const u = (i / 96) * TAU;
    const pt = projectPoint(curveJS(u), camera, w, h);
    if (i === 0) ctx.moveTo(pt.sx, pt.sy);
    else ctx.lineTo(pt.sx, pt.sy);
  }
  ctx.closePath();
  ctx.stroke();

  for (let i = 0; i < 160; i += 1) {
    const u = ((i / 160) * TAU + t * (aura ? 0.22 : 0.48)) % TAU;
    const base = curveJS(u);
    const spread = ((i % 7) - 3) * 0.08;
    const pt = projectPoint({ x: base.x, y: base.y + spread, z: base.z + spread * 0.6 }, camera, w, h);
    ctx.globalAlpha = clamp(0.35 + (pt.depth + 3) * 0.1, 0.2, 0.92);
    ctx.fillStyle = base.x < 0 ? (aura ? '#f5b938' : '#e5281b') : '#5ad7f5';
    const sz = i % 11 === 0 ? 3 : 1.5;
    ctx.fillRect(pt.sx - sz * 0.5, pt.sy - sz * 0.5, sz, sz);
  }

  const corePt = projectPoint({ x: 0, y: 0, z: 0 }, camera, w, h);
  ctx.globalAlpha = 0.92;
  ctx.strokeStyle = '#e5281b';
  ctx.strokeRect(corePt.sx - 12, corePt.sy - 12, 24, 24);
  ctx.fillStyle = '#e5281b';
  ctx.fillRect(corePt.sx - 3, corePt.sy - 3, 6, 6);

  const hitTargets = [{
    id: 'brain',
    kind: 'brain',
    label: '550W BRAIN',
    detail: 'QUANTUM NEURAL CORE',
    sx: corePt.sx,
    sy: corePt.sy,
    r: 18,
    hit: true,
  }];
  ctx.font = '9px "JetBrains Mono", ui-monospace, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (let q = 0; q < 6; q += 1) {
    const pt = projectPoint(curveJS((q * TAU) / 6 + 0.5 + t * 0.06), camera, w, h);
    const active = q === activeIdx && opts.ambient === false;
    ctx.globalAlpha = active ? 1 : 0.78;
    ctx.fillStyle = active ? '#f5b938' : '#5ad7f5';
    const sz = active ? 6 : 4;
    ctx.fillRect(pt.sx - sz * 0.5, pt.sy - sz * 0.5, sz, sz);
    ctx.fillText(STAGE_NAMES[q], clamp(pt.sx, 36, w - 36), clamp(pt.sy + 12, 12, h - 10));
    hitTargets.push({
      id: STAGE_IDS[q],
      kind: 'node',
      label: STAGE_NAMES[q],
      detail: STAGE_NAMES[q],
      sx: pt.sx,
      sy: pt.sy,
      r: 10,
      hit: active,
    });
  }

  drawMemoryOrbitOverlay(ctx, w, h, camera, opts, hitTargets);
  ctx.restore();
  return { rendered: true, mode: 'canvas2d', hitTargets };
}

/** Renders ∞ Neural Brain via WebGL2; non-blocking fallback while shaders compile asynchronously. */
export function renderInfinityGpu(ctx2d, width, height, opts = {}) {
  if (!ctx2d?.drawImage) return { rendered: false, mode: 'none', hitTargets: [] };
  const w = Math.max(1, finite(width, 1));
  const h = Math.max(1, finite(height, 1));
  const key = String(opts.key || 'default');
  const owner = ctx2d.canvas?.ownerDocument || (typeof document !== 'undefined' ? document : null);
  const renderer = getOrCreateRenderer(key, owner);
  if (!renderer) {
    return renderInfinityFallback2D(ctx2d, w, h, opts);
  }
  if (renderer.gl.isContextLost()) {
    waitForContextRestore(key, renderer.canvas);
    return renderInfinityFallback2D(ctx2d, w, h, opts);
  }
  if (!renderer.checkReady(false)) {
    return renderInfinityFallback2D(ctx2d, w, h, opts);
  }
  try {
    return renderer.render(ctx2d, w, h, opts);
  } catch {
    disposeGpuRenderer(key);
    return renderInfinityFallback2D(ctx2d, w, h, opts);
  }
}

export function getInfinityGpuDiagnostics(key) {
  const renderer = renderers.get(String(key || 'default'));
  return renderer
    ? {
        renderedFrames: renderer.frameCount,
        hdr: renderer.hdr,
        ready: renderer.ready,
        warmed: renderer.warmed,
        webglErrors: [...renderer.webglErrors],
        size: [renderer.width, renderer.height],
      }
    : null;
}

export function disposeGpuRenderer(key) {
  if (key == null) {
    for (const k of new Set([...renderers.keys(), ...lostUntil.keys(), ...prewarmTimers.keys()])) {
      disposeGpuRenderer(k);
    }
    return;
  }
  const id = String(key);
  clearPrewarmTimer(id);
  clearContextCooldown(id);
  const renderer = renderers.get(id);
  if (renderer) {
    renderers.delete(id);
    renderer.destroy();
  }
}
