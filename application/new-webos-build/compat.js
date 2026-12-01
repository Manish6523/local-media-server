// Fallbacks for older TV engines. Does nothing on engines that support both features.
//   aspect-ratio    needs Chromium 88: cards get an explicit height instead.
//   gap in flexbox  needs Chromium 84: children get margins instead.
(function () {
  const force = window.VIDLOCK_FORCE_COMPAT === true;

  function flexGapSupported() {
    const probe = document.createElement('div');
    probe.style.cssText = 'display:flex;flex-direction:column;row-gap:1px;position:absolute;visibility:hidden';
    probe.appendChild(document.createElement('div'));
    probe.appendChild(document.createElement('div'));
    document.body.appendChild(probe);
    const supported = probe.scrollHeight === 1;
    probe.remove();
    return supported;
  }

  function applyRatios() {
    document.querySelectorAll('[class*="aspect-"]').forEach(el => {
      const match = /aspect-\[(\d+)\/(\d+)\]/.exec(el.className);
      const ratio = match ? match[2] / match[1] : (el.classList.contains('aspect-video') ? 9 / 16 : 0);
      if (ratio && el.offsetWidth) el.style.height = `${Math.round(el.offsetWidth * ratio)}px`;
    });
  }

  function applyGaps() {
    document.querySelectorAll('body, body *').forEach(el => {
      const style = window.getComputedStyle(el);
      if (style.display !== 'flex' && style.display !== 'inline-flex') return;
      const horizontal = style.flexDirection.indexOf('row') === 0;
      const gap = parseFloat(horizontal ? style.columnGap : style.rowGap) || 0;
      if (!gap) return;
      Array.from(el.children)
        .filter(child => {
          const s = window.getComputedStyle(child);
          return s.display !== 'none' && s.position !== 'absolute' && s.position !== 'fixed';
        })
        .forEach((child, i) => {
          child.style[horizontal ? 'marginLeft' : 'marginTop'] = i ? `${gap}px` : '';
        });
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    const noRatio = force || !(window.CSS && CSS.supports('aspect-ratio', '1 / 1'));
    const noGap = force || !flexGapSupported();
    if (!noRatio && !noGap) return;

    let queued = false;
    const apply = () => {
      queued = false;
      if (noGap) applyGaps();
      if (noRatio) applyRatios();
    };
    const queue = () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(apply);
    };
    new MutationObserver(queue).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    window.addEventListener('resize', queue);
    queue();
  });
})();
