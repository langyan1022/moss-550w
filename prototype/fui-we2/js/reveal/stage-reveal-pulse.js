/**
 * Dual-Mode 550W Quantum Materialization Shader Injector (Zero-Recompile, HDR-Tuned).
 *
 * Compiles ONCE on boot and drives both cinematic wireframe-to-solid transforms
 * with zero D3D11 shader recompile stalls:
 *   - mode = 0 ('pulse')    : Lens-origin radial quantum shockwave (HDR white-hot
 *                             laser cutting core + electric cyan plasma rim + 550W
 *                             crimson-ember secondary thermal weld ring + precursor
 *                             CAD wireframe surge + crisp model-anchored 3D blueprint
 *                             lattice cooling into PBR armor).
 *   - mode = 1 ('assembly') : Precision top-down 4-stage laser 3D-print foundry
 *                             sweeping horizontally through MOUNT -> ARM -> CHASSIS -> OPTIC
 *                             with blazing molten laser deposition seam & cooling lattice.
 *
 * Guarantees bit-for-bit unmodified PBR in 'solid' (energy == 0, charge == 0)
 * and clean static 26k CAD contours in 'wire'.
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
uniform vec3 mossPulseForward;
uniform vec3 mossPulseTint;
uniform vec3 mossPulseEyeTint;
uniform float mossPulseRadius;
uniform float mossPulseWidth;
uniform float mossPulseEnergy;
uniform float mossPulseProgress;
uniform float mossPulseCharge;
uniform float mossPulseMode;
uniform float mossPulseTopY;
uniform float mossPulseSpanY;`;

const PULSE_DISTANCE = `
  vec3 lensOffset = vMossPulsePosition - mossPulseOrigin;
  float lensDistance = length(lensOffset);
  vec3 lensDirection = lensOffset / max(lensDistance, 0.0001);
  float pulseX = dot(lensDirection, mossPulseRight);
  float pulseY = dot(lensDirection, mossPulseUp);
  vec3 localCoord = vec3(
    dot(lensOffset, mossPulseRight),
    dot(lensOffset, mossPulseUp),
    dot(lensOffset, mossPulseForward)
  );
  float shoulderDelay = 0.09 * pulseY;
  float contourBend = -0.065 * pulseX * pulseY
    + 0.042 * pulseY * (3.0 * pulseX * pulseX - pulseY * pulseY)
    + 0.015 * sin(16.0 * pulseY - 12.0 * mossPulseProgress) * mossPulseEnergy;
  float radialDist = lensDistance * (1.0 + shoulderDelay + contourBend) - mossPulseRadius;
  // Precision aerospace CNC horizontal laser deposition plane with micro-harmonic tremor
  float axialRipple = (0.0045 * sin(localCoord.x * 26.0 + mossPulseProgress * 14.0)
    + 0.003 * cos(localCoord.z * 22.0 - mossPulseProgress * 10.0)) * mossPulseSpanY * mossPulseEnergy;
  float axialDist = (mossPulseTopY - localCoord.y) + axialRipple - mossPulseRadius;
  float pulseDistance = mix(radialDist, axialDist, mossPulseMode);`;

const PULSE_LIGHT = `
  float drift = sin(3.6 * pulseY + 3.1 * pulseX - 8.0 * mossPulseProgress);
  float shimmer = sin(5.6 * pulseX - 2.0 * pulseY + 6.2 * mossPulseProgress + 0.7);
  float crest = 0.58 + 0.25 * drift + 0.17 * shimmer;
  float bandWidth = mossPulseWidth * (0.78 + 0.34 * crest);
  float pulseOffset = pulseDistance / bandWidth;

  // 1. Blazing HDR white-hot laser cutting core right on the materialization frontier
  float laserCore = exp2(-76.0 * pulseOffset * pulseOffset);
  // 2. Electric cyan quantum plasma rim
  float rim = exp2(-18.0 * pulseOffset * pulseOffset);
  // 3. Separated 550W crimson-ember thermal weld echo trailing cleanly behind the cyan cut
  float echoOffset = pulseOffset + 0.96;
  float crimsonEcho = exp2(-26.0 * echoOffset * echoOffset) * (1.0 - smoothstep(-0.35, 0.05, pulseOffset));
  // 4. Broad luminous plasma wake & halo
  float wake = exp2(-1.65 * abs(pulseOffset + 0.45)) * (1.0 - smoothstep(-0.28, 0.26, pulseOffset));
  float halo = exp2(-3.2 * abs(pulseOffset));
  // 5. MOSS crimson optical iris ignition burst
  float lensGlow = lensDistance / max(0.01, mossPulseWidth * 1.25);
  float chargeCore = exp2(-3.8 * lensGlow * lensGlow) * mossPulseCharge;
  float chargeRing = exp2(-20.0 * (lensGlow - 1.25 * mossPulseCharge) * (lensGlow - 1.25 * mossPulseCharge)) * mossPulseCharge;

  vec3 whiteHot = vec3(3.2, 4.0, 4.8);
  vec3 cyanHdr = mossPulseTint * 2.7 + vec3(0.06, 0.36, 0.62);
  vec3 crimsonHdr = mossPulseEyeTint * 3.2 + vec3(0.55, 0.06, 0.01);
  vec3 frontColor = mix(cyanHdr, whiteHot, laserCore * 0.88);

  float cutMix = clamp((laserCore * 0.92 + rim * 0.52) * mossPulseEnergy, 0.0, 0.96);
  outgoingLight = mix(outgoingLight, frontColor * 0.62, cutMix);
  outgoingLight += frontColor * (laserCore * 0.95 + rim * (0.52 + 0.44 * crest) + wake * 0.16 + halo * 0.14) * mossPulseEnergy;
  // Use mix() so the 550W crimson/thermal secondary wave stays saturated crimson instead of washing into white over cyan!
  float echoMix = clamp(crimsonEcho * (0.76 + 0.24 * crest) * mossPulseEnergy, 0.0, 0.88);
  outgoingLight = mix(outgoingLight, crimsonHdr * 0.72, echoMix);
  outgoingLight += crimsonHdr * (crimsonEcho * 0.35 * mossPulseEnergy + chargeCore * 0.92);
  outgoingLight += cyanHdr * (chargeRing * 0.68 + chargeCore * 0.22);`;

const WIRE_OPACITY = `
  float preOffset = pulseOffset - 0.85;
  float precursor = exp2(-10.0 * preOffset * preOffset) * step(0.0, pulseOffset);
  float weldFade = smoothstep(-0.46, 0.04, pulseOffset);
  outgoingLight += (whiteHot * (laserCore * 0.85 + precursor * 0.38) + crimsonHdr * crimsonEcho * 0.65) * mossPulseEnergy;
  diffuseColor.a = mix(diffuseColor.a, 0.98, clamp((laserCore * 0.95 + rim * 0.78 + precursor * 0.68 + wake * 0.18) * mossPulseEnergy + chargeCore * 0.55, 0.0, 1.0)) * mix(1.0, weldFade, mossPulseEnergy);`;

const SURFACE_WAKE = `
  float wakeZone = (1.0 - smoothstep(0.08, 3.35, -pulseOffset)) * smoothstep(-0.06, 0.10, -pulseOffset) * mossPulseEnergy;
  float settled = smoothstep(0.12, 2.35, -pulseOffset);
  // Crisp model-anchored 3D tri-planar holographic blueprint grid cooling onto PBR armor
  vec3 fineGrid = abs(fract(localCoord * 14.5 - 0.5) - 0.5) * 2.0;
  float fineLine = max(
    smoothstep(0.86, 0.97, fineGrid.x),
    max(smoothstep(0.86, 0.97, fineGrid.y), smoothstep(0.86, 0.97, fineGrid.z))
  );
  vec3 majorGrid = abs(fract(localCoord * 4.8 - 0.5) - 0.5) * 2.0;
  float majorLine = max(
    smoothstep(0.90, 0.98, majorGrid.x),
    max(smoothstep(0.90, 0.98, majorGrid.y), smoothstep(0.90, 0.98, majorGrid.z))
  );
  float scanLines = smoothstep(0.76, 0.96, abs(sin(localCoord.y * 92.0 - mossPulseProgress * 28.0)));
  vec3 coolShell = outgoingLight * vec3(0.36, 0.64, 0.88);
  vec3 latticeGlow = cyanHdr * (fineLine * 0.42 + majorLine * 0.68 + scanLines * 0.16)
    + crimsonHdr * (majorLine * crimsonEcho * 0.72);
  outgoingLight = mix(outgoingLight, coolShell + latticeGlow, clamp((1.0 - settled) * mossPulseEnergy * 0.82, 0.0, 0.92));
  outgoingLight += latticeGlow * (wakeZone * 0.62);`;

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
  const width = Math.max(0.01, reach * 0.062);
  const topY = high.y - localOrigin.y;
  const spanY = Math.max(0.05, high.y - low.y);

  const tintVec = hexToRgbVec(initialColor, worldOrigin.clone());
  const eyeTintVec = hexToRgbVec(0xe5281b, worldOrigin.clone());
  const uniforms = {
    mossPulseOrigin: { value: worldOrigin.clone() },
    mossPulseRight: { value: worldOrigin.clone() },
    mossPulseUp: { value: worldOrigin.clone() },
    mossPulseForward: { value: worldOrigin.clone() },
    mossPulseTint: { value: tintVec },
    mossPulseEyeTint: { value: eyeTintVec },
    mossPulseRadius: { value: 0 },
    mossPulseWidth: { value: width },
    mossPulseEnergy: { value: 0 },
    mossPulseProgress: { value: 0 },
    mossPulseCharge: { value: 0 },
    mossPulseMode: { value: 0 },
    mossPulseTopY: { value: topY },
    mossPulseSpanY: { value: spanY },
  };
  const releaseHooks = [];
  let attached = false;

  function apply(material, wire = false) {
    if (!material) return;
    const compile = material.onBeforeCompile;
    const ownedCompile = Object.hasOwn(material, 'onBeforeCompile');
    const cacheKey = material.customProgramCacheKey;
    const ownedKey = Object.hasOwn(material, 'customProgramCacheKey');
    const key = `${cacheKey.call(material)}|we2-moss-lens-pulse-v3-${wire ? 'wire' : 'surface'}`;
    material.onBeforeCompile = function (shader, renderer) {
      compile.call(this, shader, renderer);
      if (![COMMON, PROJECT].every((chunk) => shader.vertexShader.includes(chunk))
        || ![COMMON, CLIP, OUTPUT].every((chunk) => shader.fragmentShader.includes(chunk))) {
        throw new Error('550W lens pulse shader hooks unavailable');
      }
      Object.assign(shader.uniforms, uniforms);
      shader.vertexShader = shader.vertexShader.replace(COMMON, `${COMMON}\n${POSITION}`)
        .replace(PROJECT, `${PROJECT}\n  vMossPulsePosition = mvPosition.xyz;`);
      const clipExpr = wire
        ? 'if (pulseDistance < -mossPulseWidth * 0.44 * mossPulseEnergy) discard;'
        : 'if (pulseDistance >= 0.0) discard;';
      shader.fragmentShader = shader.fragmentShader.replace(COMMON, `${COMMON}\n${PULSE_DECLARATIONS}`)
        .replace(CLIP, `${CLIP}${PULSE_DISTANCE}\n  ${clipExpr}`)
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
    update(camera, progress, charge, waveMode = 'pulse') {
      camera.updateWorldMatrix(true, false);
      lens.localToWorld(worldOrigin.copy(lens.geometry.boundingSphere.center));
      const view = camera.matrixWorldInverse;
      uniforms.mossPulseOrigin.value.copy(worldOrigin).applyMatrix4(view);
      uniforms.mossPulseRight.value.set(1, 0, 0).transformDirection(lens.matrixWorld).transformDirection(view);
      uniforms.mossPulseUp.value.set(0, 1, 0).transformDirection(lens.matrixWorld).transformDirection(view);
      uniforms.mossPulseForward.value.set(0, 0, 1).transformDirection(lens.matrixWorld).transformDirection(view);

      const isAxial = waveMode === 'assembly';
      uniforms.mossPulseMode.value = isAxial ? 1.0 : 0.0;

      let radius;
      if (isAxial) {
        const eased = Math.max(0, Math.min(1, progress));
        const smoothEased = eased < 0.5
          ? 2 * eased * eased
          : 1 - Math.pow(-2 * eased + 2, 2) / 2;
        radius = -width * 0.48 + (spanY * 1.14 + width * 2.2) * smoothEased;
        uniforms.mossPulseEnergy.value = smooth(progress / 0.08) * (1 - smooth((progress - 0.86) / 0.14));
        const endFlare = smooth((progress - 0.68) / 0.16) * (1 - smooth((progress - 0.88) / 0.12));
        uniforms.mossPulseCharge.value = Math.max(
          smooth(charge) * (1 - smooth(progress / 0.16)) * 0.45,
          endFlare * 0.82,
        );
      } else {
        const eased = progress >= 1 ? progress : Math.pow(Math.max(0, progress), 1.16);
        radius = -width * 0.42 + (reach * 1.24 + width * 2.4) * eased;
        uniforms.mossPulseEnergy.value = smooth(progress / 0.12) * (1 - smooth((progress - 0.74) / 0.26));
        uniforms.mossPulseCharge.value = smooth(charge) * (1 - smooth(progress / 0.34)) * 0.88;
      }

      uniforms.mossPulseRadius.value = radius;
      uniforms.mossPulseProgress.value = progress;
      return { origin: worldOrigin.toArray(), radius: Math.max(0, radius) };
    },
    dispose: detach,
  };
}
