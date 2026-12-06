/**
 * Lens-origin radial wireframe-to-solid pulse reveal shader injector.
 * Supports dynamic attach/detach so solid/wire/assembly/pulse can switch
 * instantaneously without reloading GLB assets.
 */
const COMMON = '#include <common>';
const PROJECT = '#include <project_vertex>';
const CLIP = '#include <clipping_planes_fragment>';
const OUTPUT = '#include <opaque_fragment>';
const POSITION = 'varying vec3 vMossPulsePosition;';

const PULSE_DECLARATIONS = `${POSITION}
uniform vec3 mossPulseOrigin;
uniform vec3 mossPulseRight;
uniform vec3 mossPulseUp;
uniform vec3 mossPulseTint;
uniform float mossPulseRadius;
uniform float mossPulseWidth;
uniform float mossPulseEnergy;
uniform float mossPulseProgress;
uniform float mossPulseCharge;`;

const PULSE_DISTANCE = `
  vec3 lensOffset = vMossPulsePosition - mossPulseOrigin;
  float lensDistance = length(lensOffset);
  vec3 lensDirection = lensOffset / max(lensDistance, 0.0001);
  float pulseX = dot(lensDirection, mossPulseRight);
  float pulseY = dot(lensDirection, mossPulseUp);
  float shoulderDelay = 0.11 * pulseY;
  float contourBend = -0.08 * pulseX * pulseY + 0.05 * pulseY * (3.0 * pulseX * pulseX - pulseY * pulseY);
  float pulseDistance = lensDistance * (1.0 + shoulderDelay + contourBend) - mossPulseRadius;`;

const PULSE_LIGHT = `
  float drift = sin(3.0 * pulseY + 2.7 * pulseX - 6.0 * mossPulseProgress);
  float shimmer = sin(4.0 * pulseX - 1.2 * pulseY + 4.6 * mossPulseProgress + 0.7);
  float crest = 0.54 + 0.28 * drift + 0.18 * shimmer;
  float bandWidth = mossPulseWidth * (0.77 + 0.38 * crest);
  float pulseOffset = pulseDistance / bandWidth;
  float rim = exp2(-23.0 * pulseOffset * pulseOffset);
  float wake = exp2(-1.8 * abs(pulseOffset + 0.52)) * (1.0 - smoothstep(-0.38, 0.36, pulseOffset));
  float halo = exp2(-2.8 * abs(pulseOffset));
  float lensGlow = lensDistance / mossPulseWidth;
  float charge = exp2(-3.2 * lensGlow * lensGlow) * mossPulseCharge;
  float intensity = (rim * (0.39 + 0.53 * crest) + wake * (0.17 + 0.25 * crest) + halo * 0.18) * mossPulseEnergy;
  vec3 pulseInk = mix(mossPulseTint * 0.65, min(vec3(1.0), mossPulseTint * 1.32 + vec3(0.08)), rim * (0.32 + 0.65 * crest));
  float projection = (rim * 0.51 + wake * 0.11) * (0.64 + 0.36 * crest) * mossPulseEnergy;
  outgoingLight = mix(outgoingLight, pulseInk * 1.22, projection);
  outgoingLight += pulseInk * intensity + mossPulseTint * 0.85 * charge;`;

const WIRE_OPACITY = '\n  diffuseColor.a = mix(diffuseColor.a, 0.88, (rim * 0.64 + wake * 0.14) * mossPulseEnergy + charge * 0.36);';
const SURFACE_WAKE = `
  float settled = smoothstep(0.06, 1.37, -pulseOffset);
  vec3 freshSurface = outgoingLight * vec3(0.72, 0.86, 0.95) + mossPulseTint * 0.07;
  outgoingLight = mix(outgoingLight, freshSurface, (1.0 - settled) * mossPulseEnergy);`;

function smooth(value) {
  const t = Math.max(0, Math.min(1, value));
  return t * t * (3 - 2 * t);
}

function hexToRgbVec(hex, out) {
  const clean = Number.isFinite(hex) ? (hex >>> 0) : 0x5ad7f5;
  const r = ((clean >> 16) & 255) / 255;
  const g = ((clean >> 8) & 255) / 255;
  const b = (clean & 255) / 255;
  if (out?.set) out.set(r, g, b);
  return out;
}

export function createLensPulse(lens, localOrigin, low, high, initialColor = 0x5ad7f5) {
  const worldOrigin = localOrigin.clone();
  const corner = localOrigin.clone();
  let reach = 0;
  for (const x of [low.x, high.x]) for (const y of [low.y, high.y]) for (const z of [low.z, high.z]) {
    reach = Math.max(reach, corner.set(x, y, z).distanceTo(localOrigin));
  }
  const width = Math.max(0.01, reach * 0.051);
  const tintVec = hexToRgbVec(initialColor, worldOrigin.clone());
  const uniforms = {
    mossPulseOrigin: { value: worldOrigin.clone() },
    mossPulseRight: { value: worldOrigin.clone() },
    mossPulseUp: { value: worldOrigin.clone() },
    mossPulseTint: { value: tintVec },
    mossPulseRadius: { value: 0 },
    mossPulseWidth: { value: width },
    mossPulseEnergy: { value: 0 },
    mossPulseProgress: { value: 0 },
    mossPulseCharge: { value: 0 },
  };
  const releaseHooks = [];
  let attached = false;

  function apply(material, wire = false) {
    if (!material) return;
    const compile = material.onBeforeCompile;
    const ownedCompile = Object.hasOwn(material, 'onBeforeCompile');
    const cacheKey = material.customProgramCacheKey;
    const ownedKey = Object.hasOwn(material, 'customProgramCacheKey');
    const key = `${cacheKey.call(material)}|we2-moss-lens-pulse-${wire ? 'wire' : 'surface'}`;
    material.onBeforeCompile = function (shader, renderer) {
      compile.call(this, shader, renderer);
      if (![COMMON, PROJECT].every((chunk) => shader.vertexShader.includes(chunk))
        || ![COMMON, CLIP, OUTPUT].every((chunk) => shader.fragmentShader.includes(chunk))) {
        throw new Error('550W lens pulse shader hooks unavailable');
      }
      Object.assign(shader.uniforms, uniforms);
      shader.vertexShader = shader.vertexShader.replace(COMMON, `${COMMON}\n${POSITION}`)
        .replace(PROJECT, `${PROJECT}\n  vMossPulsePosition = mvPosition.xyz;`);
      shader.fragmentShader = shader.fragmentShader.replace(COMMON, `${COMMON}\n${PULSE_DECLARATIONS}`)
        .replace(CLIP, `${CLIP}${PULSE_DISTANCE}
  if (pulseDistance ${wire ? '<' : '>='} 0.0) discard;`)
        .replace(OUTPUT, `${PULSE_LIGHT}${wire ? WIRE_OPACITY : SURFACE_WAKE}\n${OUTPUT}`);
    };
    material.customProgramCacheKey = () => key;
    material.needsUpdate = true;
    attached = true;
    releaseHooks.push(() => {
      if (ownedCompile) material.onBeforeCompile = compile;
      else delete material.onBeforeCompile;
      if (ownedKey) material.customProgramCacheKey = cacheKey;
      else delete material.customProgramCacheKey;
      material.needsUpdate = true;
    });
  }

  function detach() {
    if (!releaseHooks.length) {
      attached = false;
      return;
    }
    for (const restore of releaseHooks) restore();
    releaseHooks.length = 0;
    attached = false;
  }

  function setTintColor(hex) {
    hexToRgbVec(hex, uniforms.mossPulseTint.value);
  }

  return {
    apply,
    detach,
    setTintColor,
    get isAttached() { return attached; },
    update(camera, progress, charge) {
      camera.updateWorldMatrix(true, false);
      lens.localToWorld(worldOrigin.copy(lens.geometry.boundingSphere.center));
      const view = camera.matrixWorldInverse;
      uniforms.mossPulseOrigin.value.copy(worldOrigin).applyMatrix4(view);
      uniforms.mossPulseRight.value.set(1, 0, 0).transformDirection(lens.matrixWorld).transformDirection(view);
      uniforms.mossPulseUp.value.set(0, 1, 0).transformDirection(lens.matrixWorld).transformDirection(view);
      const eased = progress ** 1.21;
      const radius = -width * 0.37 + (reach * 1.19 + width * 1.9) * eased;
      uniforms.mossPulseRadius.value = radius;
      uniforms.mossPulseProgress.value = progress;
      uniforms.mossPulseEnergy.value = smooth(progress / 0.19) * (1 - smooth((progress - 0.63) / 0.37));
      uniforms.mossPulseCharge.value = smooth(charge) * (1 - smooth(progress / 0.29)) * 0.56;
      return { origin: worldOrigin.toArray(), radius: Math.max(0, radius) };
    },
    dispose: detach,
  };
}
