/**
 * 4-part sequential assembly power-on reveal (mount -> arm -> body -> optic).
 * Keeps material variants cached for instant zero-reload replay.
 */
const STEPS = [
  { id: 'mount', end: 0.19, color: 0x90ebff },
  { id: 'arm', end: 0.43, color: 0x55baff },
  { id: 'body', end: 0.74, color: 0x9ceaff },
  { id: 'optic', end: 0.96, color: 0xff784e },
];

function smooth(value) {
  const t = Math.min(1, Math.max(0, value));
  return t * t * (3 - 2 * t);
}

export function createAssemblyPowerUp(drawables, wires) {
  const variants = new Map();
  const groups = STEPS.map((step, index) => {
    const wire = wires.get(step.id);
    const objects = drawables.filter((entry) => entry.surface === step.id);
    if (!wire || !objects.length) return null;
    return {
      ...step,
      start: STEPS[index - 1]?.end ?? 0,
      wire,
      baseColor: wire.color.clone(),
      glow: wire.color.clone().setHex(step.color),
      baseOpacity: wire.opacity,
      objects,
    };
  }).filter(Boolean);

  if (!groups.length) {
    throw new Error('550W assembly phase unavailable');
  }

  let warmed = false;

  function variantFor(source) {
    if (!variants.has(source)) {
      const variant = source.clone();
      variant.alphaHash = !source.transparent || source.alphaHash;
      variant.onBeforeCompile = source.onBeforeCompile;
      variant.customProgramCacheKey = source.customProgramCacheKey;
      variants.set(source, variant);
    }
    return variants.get(source);
  }

  function fade(source, fill, glow, energy, optic) {
    const variant = variantFor(source);
    variant.opacity = source.opacity * fill;
    variant.color?.copy(source.color).lerp(glow, energy * 0.15);
    if (source.emissive) {
      variant.emissive.copy(source.emissive).lerp(glow, energy * (optic ? 0.5 : 0.24));
      variant.emissiveIntensity = source.emissiveIntensity + energy * (optic ? 1.25 : 0.32);
    }
    return variant;
  }

  function setBaseColor(hex) {
    if (!Number.isFinite(hex)) return;
    for (const group of groups) {
      group.baseColor.setHex(hex);
    }
  }

  function draw(render, progress) {
    const step = groups.find((group) => progress < group.end) ?? groups.at(-1);
    let partProgress = 0;
    try {
      for (const group of groups) {
        const local = Math.min(1, Math.max(0, (progress - group.start) / (group.end - group.start)));
        if (group === step) partProgress = local;
        const energy = Math.sin(Math.PI * local);
        const fill = smooth(local);
        group.wire.opacity = Math.min(1, group.baseOpacity + 0.55 * energy) * (1 - smooth((local - 0.45) / 0.55));
        group.wire.color.copy(group.baseColor).lerp(group.glow, energy);
        for (const { mesh, material } of group.objects) {
          if (!warmed || (local > 0 && local < 1)) {
            const optic = mesh.userData?.display === 'main-optic';
            const mask = (source) => fade(source, fill, group.glow, energy, optic);
            mesh.material = Array.isArray(material) ? material.map(mask) : mask(material);
          } else if (local === 0) {
            mesh.layers.mask = 0;
          }
        }
      }
      render();
      warmed = true;
    } finally {
      for (const { mesh, material, layers } of drawables) {
        mesh.material = material;
        mesh.layers.mask = layers;
      }
    }
    return { part: step.id, partProgress };
  }

  return {
    draw,
    setBaseColor,
    dispose() {
      for (const variant of variants.values()) variant.dispose();
      variants.clear();
    },
  };
}
