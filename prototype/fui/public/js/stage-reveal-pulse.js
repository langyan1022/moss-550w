const COMMON = '#include <common>';
const PROJECT = '#include <project_vertex>';
const CLIP = '#include <clipping_planes_fragment>';
const OUTPUT = '#include <opaque_fragment>';
const POSITION = 'varying vec3 vMossPulsePosition;';

const PULSE_DECLARATIONS = `${POSITION}
uniform vec3 mossPulseOrigin;
uniform float mossPulseRadius;
uniform float mossPulseWidth;
uniform float mossPulseEnergy;`;

const PULSE_LIGHT = `
  float pulseOffset = pulseDistance / mossPulseWidth;
  float rim = exp2(-18.0 * pulseOffset * pulseOffset);
  float echoOffset = pulseOffset + 0.65;
  float echo = exp2(-44.0 * echoOffset * echoOffset);
  float halo = exp2(-3.2 * abs(pulseOffset));
  float intensity = (rim * 0.92 + echo * 0.39 + halo * 0.24) * mossPulseEnergy;
  vec3 pulseInk = mix(vec3(0.015, 0.33, 0.73), vec3(0.31, 0.86, 1.0), rim);
  float projection = (rim * 0.57 + echo * 0.15) * mossPulseEnergy;
  outgoingLight = mix(outgoingLight, pulseInk * 1.35, projection);
  outgoingLight += pulseInk * intensity;`;

export function createLensPulse(lens, localOrigin, low, high) {
  const worldOrigin = localOrigin.clone();
  const corner = localOrigin.clone();
  let reach = 0;
  for (const x of [low.x, high.x]) for (const y of [low.y, high.y]) for (const z of [low.z, high.z]) {
    reach = Math.max(reach, corner.set(x, y, z).distanceTo(localOrigin));
  }
  const width = Math.max(0.01, reach * 0.051);
  const uniforms = {
    mossPulseOrigin: { value: worldOrigin.clone() },
    mossPulseRadius: { value: 0 },
    mossPulseWidth: { value: width },
    mossPulseEnergy: { value: 0 },
  };
  const releaseHooks = [];

  function apply(material, wire = false) {
    const compile = material.onBeforeCompile;
    const ownedCompile = Object.hasOwn(material, 'onBeforeCompile');
    const cacheKey = material.customProgramCacheKey;
    const ownedKey = Object.hasOwn(material, 'customProgramCacheKey');
    const key = `${cacheKey.call(material)}|moss-lens-pulse-${wire ? 'wire' : 'surface'}`;
    material.onBeforeCompile = function (shader, renderer) {
      compile.call(this, shader, renderer);
      if (!shader.vertexShader.includes(PROJECT) || !shader.fragmentShader.includes(CLIP) || !shader.fragmentShader.includes(OUTPUT)) {
        throw new Error('550W lens pulse shader hooks unavailable');
      }
      Object.assign(shader.uniforms, uniforms);
      shader.vertexShader = shader.vertexShader.replace(COMMON, `${COMMON}\n${POSITION}`)
        .replace(PROJECT, `${PROJECT}\n  vMossPulsePosition = mvPosition.xyz;`);
      shader.fragmentShader = shader.fragmentShader.replace(COMMON, `${COMMON}\n${PULSE_DECLARATIONS}`)
        .replace(CLIP, `${CLIP}
  float pulseDistance = distance(vMossPulsePosition, mossPulseOrigin) - mossPulseRadius;
  if (pulseDistance ${wire ? '<' : '>='} 0.0) discard;`)
        .replace(OUTPUT, `${PULSE_LIGHT}${wire ? '\n  diffuseColor.a = mix(diffuseColor.a, 0.94, rim * mossPulseEnergy);' : ''}\n${OUTPUT}`);
    };
    material.customProgramCacheKey = () => key;
    material.needsUpdate = true;
    releaseHooks.push(() => {
      if (ownedCompile) material.onBeforeCompile = compile;
      else delete material.onBeforeCompile;
      if (ownedKey) material.customProgramCacheKey = cacheKey;
      else delete material.customProgramCacheKey;
      material.needsUpdate = true;
    });
  }

  return {
    apply,
    update(camera, progress) {
      camera.updateWorldMatrix(true, false);
      lens.localToWorld(worldOrigin.copy(lens.geometry.boundingSphere.center));
      uniforms.mossPulseOrigin.value.copy(worldOrigin).applyMatrix4(camera.matrixWorldInverse);
      const eased = progress * progress * (3 - 2 * progress);
      const radius = -width * 0.55 + (reach + width * 2.45) * eased;
      uniforms.mossPulseRadius.value = radius;
      uniforms.mossPulseEnergy.value = Math.min(1, 0.22 + progress * 11) * Math.min(1, (1 - progress) * 7);
      return { origin: worldOrigin.toArray(), radius: Math.max(0, radius) };
    },
    dispose() {
      for (const restore of releaseHooks) restore();
      releaseHooks.length = 0;
    },
  };
}
