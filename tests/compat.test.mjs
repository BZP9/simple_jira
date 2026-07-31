// Verifies the Chromium shim without a browser: a fake `chrome` namespace with
// callback-style APIs, loaded the same way the extension loads compat.js.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const SOURCE = readFileSync(new URL("../compat.js", import.meta.url), "utf8");

/** Fresh sandbox per test, with a callback-style chrome and no `browser`. */
function load({ lastError = null, withNative = true } = {}) {
  const calls = [];
  const chrome = {
    runtime: {
      lastError,
      getURL: p => `chrome-extension://fake/${p}`,
      sendMessage(msg, cb) { calls.push(["sendMessage", msg]); cb({ echo: msg }); },
      onMessage: { addListener(fn) { calls.push(["addListener"]); chrome._listener = fn; } }
    },
    storage: {
      local: {
        get(keys, cb) { calls.push(["get", keys]); cb({ jiraDomain: "x.atlassian.net" }); },
        set(items, cb) { calls.push(["set", items]); cb(); },
        remove(keys, cb) { calls.push(["remove", keys]); cb(); }
      }
    }
  };
  if (withNative) {
    chrome.runtime.sendNativeMessage = (host, msg, cb) => {
      calls.push(["native", host, msg]);
      cb({ ok: true, status: "ok" });
    };
  }

  const sandbox = { chrome, console };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox);
  return { browser: sandbox.browser, chrome, calls };
}

test("defines browser when only chrome exists", () => {
  const { browser } = load();
  assert.ok(browser, "browser global must be created — its absence was the Edge crash");
  assert.equal(typeof browser.storage.local.get, "function");
});

test("storage callbacks become promises", async () => {
  const { browser, calls } = load();
  assert.deepEqual(await browser.storage.local.get(["jiraDomain"]), { jiraDomain: "x.atlassian.net" });
  await browser.storage.local.set({ a: 1 });
  await browser.storage.local.remove("a");
  assert.deepEqual(calls.map(c => c[0]), ["get", "set", "remove"]);
});

test("runtime.lastError rejects instead of hanging", async () => {
  const { browser } = load({ lastError: { message: "Could not establish connection" } });
  await assert.rejects(() => browser.storage.local.get(["x"]), /Could not establish connection/);
});

test("sendNativeMessage is promisified, and absent without the permission", async () => {
  const { browser } = load();
  const native = await browser.runtime.sendNativeMessage("com.local.cal2jira", { action: "ping" });
  assert.equal(native.ok, true);
  assert.equal(native.status, "ok");

  const { browser: noNative } = load({ withNative: false });
  assert.equal(noNative.runtime.sendNativeMessage, undefined,
    "must be undefined so callHost falls through to the next transport");
});

test("a promise-returning listener is adapted to sendResponse + true", async () => {
  const { browser, chrome } = load();
  browser.runtime.onMessage.addListener(msg => Promise.resolve({ got: msg.action }));

  let answered;
  const held = chrome._listener({ action: "jiraFetch" }, {}, res => { answered = res; });
  assert.equal(held, true, "channel must stay open or Chromium drops the reply");
  await new Promise(r => setImmediate(r));
  assert.equal(answered.got, "jiraFetch");
});

test("a throwing listener answers instead of leaving the caller waiting", async () => {
  const { browser, chrome } = load();
  browser.runtime.onMessage.addListener(() => { throw new Error("boom"); });

  let answered;
  chrome._listener({ action: "x" }, {}, res => { answered = res; });
  // Field-wise: the object is constructed inside the vm realm, so its
  // prototype differs and strict deepEqual would reject it.
  assert.equal(answered.error, "boom");
});

test("a rejected listener promise still answers", async () => {
  const { browser, chrome } = load();
  browser.runtime.onMessage.addListener(() => Promise.reject(new Error("nope")));

  let answered;
  chrome._listener({ action: "x" }, {}, res => { answered = res; });
  await new Promise(r => setImmediate(r));
  assert.equal(answered.error, "nope");
});

test("does not clobber an existing browser global (Firefox)", () => {
  const sentinel = { runtime: { marker: true } };
  const sandbox = { chrome: { runtime: {} }, browser: sentinel, console };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox);
  assert.equal(sandbox.browser, sentinel, "Firefox's native promise APIs must win");
});
