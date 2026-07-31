// Damped numeric readouts.
//
// House rule for anything that updates live: never cut from one value to
// another, and never follow a placeholder. A number that snaps reads as a
// glitch, and one that follows a "loading" zero bounces on every refresh.
//
// Same model as the aurora motion: the target moves, the displayed value
// chases it with an exponential approach. No overshoot, and retargeting
// mid-flight is smooth because only the destination changes — never the
// current value.
//
// The scheduler is injectable so this is testable without a browser.

export const DAMP_DEFAULTS = {
  tau: 0.28,   // seconds to cover ~63% of the remaining distance
  snap: 0.5    // close enough to land exactly and stop the loop
};

export function createDamped(render, options = {}) {
  const { tau, snap } = { ...DAMP_DEFAULTS, ...options };
  const raf = options.requestFrame
    || (cb => requestAnimationFrame(cb));
  const cancel = options.cancelFrame
    || (id => cancelAnimationFrame(id));
  const now = options.now || (() => performance.now());

  let current = options.initial || 0;
  let target = current;
  let frame = null;
  let last = 0;
  let held = false;

  function step(t) {
    const dt = Math.min((t - last) / 1000, 0.05); // clamp: a throttled tab must not lurch
    last = t;

    const delta = target - current;
    if (Math.abs(delta) < snap) {
      current = target;
      render(current);
      frame = null;
      return;
    }

    current += delta * (1 - Math.exp(-dt / tau));
    render(current);
    frame = raf(step);
  }

  function start() {
    if (frame !== null || current === target) return;
    last = now();
    frame = raf(step);
  }

  return {
    /** Move toward `value`. Ignored while held, so placeholders cannot pull it. */
    to(value) {
      if (held) return;
      target = value;
      start();
    },

    /**
     * Hold the current value: a load is in flight and whatever the state says
     * right now is a placeholder, not a fact.
     */
    hold() {
      held = true;
      if (frame !== null) { cancel(frame); frame = null; }
    },

    /** A real value has arrived; resume and ease toward it. */
    release(value) {
      held = false;
      this.to(value);
    },

    /** Jump with no animation — resets, logout, first paint. */
    set(value) {
      held = false;
      if (frame !== null) { cancel(frame); frame = null; }
      current = target = value;
      render(current);
    },

    get value() { return current; },
    get target() { return target; },
    get isHeld() { return held; },
    get isAnimating() { return frame !== null; }
  };
}
