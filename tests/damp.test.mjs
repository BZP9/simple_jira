// Damping behaviour, driven by a fake clock — no browser, deterministic.
import test from "node:test";
import assert from "node:assert/strict";
import { createDamped } from "../popup/services/damp.js";

/** Manual scheduler: frames advance only when the test says so. */
function harness(options = {}) {
  const frames = [];
  const rendered = [];
  let t = 0;
  let nextId = 1;
  const pending = new Map();

  const damped = createDamped(v => rendered.push(v), {
    ...options,
    now: () => t,
    requestFrame: cb => { const id = nextId++; pending.set(id, cb); frames.push(id); return id; },
    cancelFrame: id => pending.delete(id)
  });

  function tick(ms = 1000 / 60, count = 1) {
    for (let i = 0; i < count; i++) {
      t += ms;
      const due = [...pending.entries()];
      pending.clear();
      due.forEach(([, cb]) => cb(t));
    }
  }

  return { damped, rendered, tick, pendingCount: () => pending.size };
}

test("eases toward the target instead of cutting", () => {
  const { damped, rendered, tick } = harness({ initial: 0 });
  damped.to(100);
  tick(1000 / 60, 5);

  assert.ok(rendered.length >= 5, "renders every frame");
  assert.ok(rendered[0] > 0 && rendered[0] < 40, `first step is partial, got ${rendered[0]}`);
  for (let i = 1; i < rendered.length; i++) {
    assert.ok(rendered[i] >= rendered[i - 1], "monotonic — an eased value never overshoots");
  }
  assert.ok(damped.value < 100, "still travelling after 5 frames");
});

test("lands exactly and stops the loop", () => {
  const { damped, tick, pendingCount } = harness({ initial: 0 });
  damped.to(100);
  tick(1000 / 60, 120);
  assert.equal(damped.value, 100);
  assert.equal(damped.isAnimating, false, "no idle loop once settled");
  assert.equal(pendingCount(), 0);
});

test("hold() ignores placeholder values — the browsing bounce", () => {
  const { damped, tick } = harness({ initial: 480 });   // 8h showing
  damped.hold();
  damped.to(0);                                          // load zeroes the total
  tick(1000 / 60, 10);
  assert.equal(damped.value, 480, "must not follow the placeholder down to zero");

  damped.release(300);                                   // real value arrives
  tick(1000 / 60, 120);
  assert.equal(damped.value, 300, "eases to the real value once known");
});

test("retargeting mid-flight is continuous", () => {
  const { damped, rendered, tick } = harness({ initial: 0 });
  damped.to(100);
  tick(1000 / 60, 4);
  const mid = damped.value;

  damped.to(50);
  tick(1000 / 60, 1);
  // The value must continue from where it was, not restart or jump.
  assert.ok(Math.abs(damped.value - mid) < 20,
    `continuous across retarget: ${mid} -> ${damped.value}`);
  tick(1000 / 60, 120);
  assert.equal(damped.value, 50);
  assert.ok(rendered.every(Number.isFinite), "no NaN leaks into the DOM");
});

test("set() jumps with no animation, for resets", () => {
  const { damped, tick, pendingCount } = harness({ initial: 480 });
  damped.set(0);
  assert.equal(damped.value, 0);
  assert.equal(pendingCount(), 0, "reset must not leave a frame queued");
  tick(1000 / 60, 3);
  assert.equal(damped.value, 0);
});

test("set() also clears a hold", () => {
  const { damped } = harness({ initial: 100 });
  damped.hold();
  damped.set(0);
  assert.equal(damped.isHeld, false);
  damped.to(42);
  assert.notEqual(damped.target, 0, "accepts targets again after a reset");
});

test("a long frame gap cannot lurch the value", () => {
  const { damped, tick } = harness({ initial: 0 });
  damped.to(1000);
  tick(5000, 1);   // tab was throttled for 5s
  // dt is clamped to 50ms, so one frame moves at most ~16% of the distance.
  assert.ok(damped.value < 200, `clamped, got ${damped.value}`);
});
