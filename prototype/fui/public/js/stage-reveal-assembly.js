/**
 * Zero-compile per-subsystem wireframe excitation accompanying the axial GLSL
 * laser 3D-print foundry sweep across MOUNT -> ARM -> CHASSIS -> OPTIC.
 */
const STEPS = [
  { id: 'mount', end: 0.22, color: 0x90ebff },
  { id: 'arm', end: 0.48, color: 0x55baff },
  { id: 'body', end: 0.78, color: 0x9ceaff },
  { id: 'optic', end: 0.98, color: 0xff784e },
];

export function createAssemblyPowerUp(drawables, wires) {
  const groups = STEPS.map((step, index) => {
    const wire = wires.get(step.id);
    const objects = drawables.filter((entry) => entry.surface === step.id);
    if (!wire || !objects.length) throw new Error(`550W assembly phase unavailable: ${step.id}`);
    return {
      ...step,
      start: STEPS[index - 1]?.end ?? 0,
      wire,
      baseColor: wire.color.clone(),
      glow: wire.color.clone().setHex(step.color),
      baseOpacity: wire.opacity,
    };
  });

  function draw(render, progress) {
    const step = groups.find((group) => progress < group.end) ?? groups.at(-1);
    let partProgress = 0;
    for (const group of groups) {
      const local = Math.min(1, Math.max(0, (progress - group.start) / Math.max(0.001, group.end - group.start)));
      if (group === step) partProgress = local;
      if (local <= 0) {
        group.wire.opacity = group.baseOpacity * 0.78;
        group.wire.color.copy(group.baseColor);
      } else if (local < 0.75) {
        const charge = Math.sin((local / 0.75) * Math.PI);
        group.wire.opacity = Math.min(0.98, group.baseOpacity + 0.56 * charge);
        group.wire.color.copy(group.baseColor).lerp(group.glow, 0.45 + 0.55 * charge);
      } else {
        const cool = (local - 0.75) / 0.25;
        group.wire.opacity = Math.max(0.18, 0.85 * (1 - cool * 0.75));
        group.wire.color.copy(group.glow);
      }
    }
    render();
    return { part: step.id, partProgress };
  }

  return { draw, dispose() {} };
}
