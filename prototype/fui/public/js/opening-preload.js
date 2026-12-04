/** Reveal pure-black opening curtain synchronously before the console paints. */
(() => {
  try {
    const qs = new URLSearchParams(location.search);
    const skip = matchMedia('(prefers-reduced-motion: reduce)').matches
      || qs.get('skipOpening') === '1' || qs.has('beat')
      || qs.get('paused') === '1' || qs.get('chat') === '1'
      || sessionStorage.getItem('moss-fui.opened') === '1';
    if (!skip) {
      const overlay = document.getElementById('opening-overlay');
      if (overlay) {
        overlay.hidden = false;
        setTimeout(() => { // fui-lint-ignore: R15 one-shot watchdog for an unclaimed boot overlay
          if (!overlay.dataset.managed) overlay.hidden = true;
        }, 5000);
      }
    }
  } catch { /* fallback to opening.js */ }
})();
