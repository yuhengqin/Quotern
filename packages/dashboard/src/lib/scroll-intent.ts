// Stop deferred restoration before input can change the page. Capture click
// also covers activation without a pointerdown (including assistive technology).
export function onScrollIntent(stop: () => void) {
  const controller = new AbortController();
  const options = { signal: controller.signal, capture: true, passive: true };
  for (const event of ['wheel', 'touchstart', 'pointerdown', 'keydown', 'click']) {
    document.addEventListener(event, stop, options);
  }
  return () => controller.abort();
}
