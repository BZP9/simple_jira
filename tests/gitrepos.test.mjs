// Pure-logic tests. No Mac, no Jira, no browser: node --test tests/
import test from "node:test";
import assert from "node:assert/strict";

// setBinding/getBindings/removeBinding touch browser.storage.local — stub just
// enough of it here (not shared elsewhere; no other test needs storage) to
// exercise the real functions instead of just their pure helpers.
globalThis.browser = {
  storage: {
    local: {
      _data: {},
      async get(keys) {
        const key = Array.isArray(keys) ? keys[0] : keys;
        return { [key]: this._data[key] };
      },
      async set(obj) {
        Object.assign(this._data, obj);
      }
    }
  }
};

const { normalizeTicketKey, matchRepoPath, recentRepoPaths, setBinding, removeBinding, getBindings } =
  await import("../popup/services/gitrepos.js");

test("normalizeTicketKey", () => {
  assert.equal(normalizeTicketKey("dttreq-227"), "DTTREQ-227");
  assert.equal(normalizeTicketKey("  DTTREQ-227  "), "DTTREQ-227");
  assert.equal(normalizeTicketKey(""), "");
  assert.equal(normalizeTicketKey(null), "");
});

test("matchRepoPath is per exact ticket key, not per prefix", () => {
  const bindings = [
    { ticketKey: "DTTREQ-227", path: "/repo/hh-assistants" },
    { ticketKey: "DTTREQ-2270", path: "/repo/tag-api" }
  ];
  // The real-world case this whole redesign exists for: two tickets sharing
  // the same project prefix, bound to two different repos.
  assert.equal(matchRepoPath("DTTREQ-227", bindings), "/repo/hh-assistants");
  assert.equal(matchRepoPath("DTTREQ-2270", bindings), "/repo/tag-api");
  assert.equal(matchRepoPath("dttreq-227", bindings), "/repo/hh-assistants", "case-insensitive");
  assert.equal(matchRepoPath("DTTREQ-9999", bindings), null, "an unbound ticket under the same prefix matches nothing");
  assert.equal(matchRepoPath("DTTREQ-227", []), null);
  assert.equal(matchRepoPath("DTTREQ-227", null), null);
});

test("recentRepoPaths: most-recently-bound distinct paths first", () => {
  const bindings = [
    { ticketKey: "A-1", path: "/repo/one" },
    { ticketKey: "A-2", path: "/repo/two" },
    { ticketKey: "A-3", path: "/repo/one" }, // re-used path, bound later than A-1
    { ticketKey: "A-4", path: "/repo/three" }
  ];
  assert.deepEqual(recentRepoPaths(bindings), ["/repo/three", "/repo/one", "/repo/two"]);
  assert.deepEqual(recentRepoPaths(bindings, 2), ["/repo/three", "/repo/one"], "respects the limit");
  assert.deepEqual(recentRepoPaths([]), []);
  assert.deepEqual(recentRepoPaths(null), []);
});

test("setBinding stores per exact ticket key and replaces on re-bind", async () => {
  globalThis.browser.storage.local._data = {};
  const first = await setBinding("dttreq-227", "/repo/a");
  assert.equal(first.ticketKey, "DTTREQ-227");
  assert.deepEqual(await getBindings(), [{ ticketKey: "DTTREQ-227", path: "/repo/a" }]);

  // Binding a different ticket under the SAME prefix must not touch the first.
  await setBinding("DTTREQ-2270", "/repo/b");
  assert.deepEqual(await getBindings(), [
    { ticketKey: "DTTREQ-227", path: "/repo/a" },
    { ticketKey: "DTTREQ-2270", path: "/repo/b" }
  ]);

  // Re-binding DTTREQ-227 replaces its path, doesn't duplicate or touch DTTREQ-2270.
  await setBinding("DTTREQ-227", "/repo/a2");
  assert.deepEqual(await getBindings(), [
    { ticketKey: "DTTREQ-2270", path: "/repo/b" },
    { ticketKey: "DTTREQ-227", path: "/repo/a2" }
  ]);
});

test("removeBinding deletes only the matching ticket key", async () => {
  globalThis.browser.storage.local._data = {
    gitRepoBindings: [
      { ticketKey: "DTTREQ-227", path: "/repo/a" },
      { ticketKey: "DTTREQ-2270", path: "/repo/b" }
    ]
  };
  const next = await removeBinding("DTTREQ-227");
  assert.deepEqual(next, [{ ticketKey: "DTTREQ-2270", path: "/repo/b" }]);
  assert.deepEqual(await getBindings(), [{ ticketKey: "DTTREQ-2270", path: "/repo/b" }]);
});
