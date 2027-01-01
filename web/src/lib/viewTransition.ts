/**
 * morph runs `update` inside a view transition when the browser has them, so an element that
 * carries the same view-transition-name before and after is seen to travel between its two
 * places. `settled` says when the new screen is in the document: the router commits a
 * navigation as a transition, so it is not there the moment `update` returns.
 *
 * With no view transitions, or for somebody who asked for less motion, `update` simply runs.
 */
export function morph(update: () => void, settled: () => boolean, timeoutMs = 700): void {
  const start = (document as unknown as { startViewTransition?: (cb: () => Promise<void>) => unknown })
    .startViewTransition;
  const still = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (typeof start !== "function" || still) {
    update();
    return;
  }
  start.call(document, () => {
    update();
    // Not requestAnimationFrame: the browser holds rendering, and so every frame callback,
    // until this promise settles. A timer and the document's own mutations still run.
    return new Promise<void>((resolve) => {
      if (settled()) {
        resolve();
        return;
      }
      const done = () => {
        observer.disconnect();
        window.clearTimeout(deadline);
        resolve();
      };
      const observer = new MutationObserver(() => {
        if (settled()) done();
      });
      observer.observe(document.body, { childList: true, subtree: true });
      const deadline = window.setTimeout(done, timeoutMs);
    });
  });
}
