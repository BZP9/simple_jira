// Cross-browser shim. Must load BEFORE any other script in every context.
//
// Firefox exposes `browser.*` returning promises. Chromium (Chrome, Edge,
// Brave) exposes `chrome.*` with callbacks and no `browser` global at all —
// which surfaced as "browser is not defined" the moment the popup ran on Edge.
//
// Deliberately not the webextension-polyfill dependency: only five API shapes
// are used here, and a ~40KB vendored file is harder to audit than this.
// If usage grows past this list, reconsider.
"use strict";

(function () {
  if (typeof globalThis.browser !== "undefined" && globalThis.browser.runtime) return;
  if (typeof chrome === "undefined") return; // neither namespace: nothing to shim

  // Chromium reports failures via runtime.lastError, readable only inside the
  // callback. Unread, it becomes an unchecked-error warning; unhandled, the
  // caller hangs waiting on a promise that never settles.
  function promisify(fn, thisArg) {
    return (...args) =>
      new Promise((resolve, reject) => {
        try {
          fn.call(thisArg, ...args, result => {
            const err = chrome.runtime.lastError;
            err ? reject(new Error(err.message)) : resolve(result);
          });
        } catch (err) {
          reject(err);
        }
      });
  }

  const storageArea = chrome.storage && chrome.storage.local;

  globalThis.browser = {
    storage: {
      local: {
        get: promisify(storageArea.get, storageArea),
        set: promisify(storageArea.set, storageArea),
        remove: promisify(storageArea.remove, storageArea)
      }
    },

    runtime: {
      get lastError() { return chrome.runtime.lastError; },
      get id() { return chrome.runtime.id; },
      getURL: (...args) => chrome.runtime.getURL(...args),

      sendMessage: promisify(chrome.runtime.sendMessage, chrome.runtime),

      // Absent entirely unless the nativeMessaging permission is granted.
      sendNativeMessage: chrome.runtime.sendNativeMessage
        ? promisify(chrome.runtime.sendNativeMessage, chrome.runtime)
        : undefined,

      onMessage: {
        // Firefox lets a listener return a promise. Chromium requires
        // sendResponse plus `return true` to hold the channel open, so adapt:
        // a promise return is wired to sendResponse here.
        addListener(handler) {
          chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
            let result;
            try {
              result = handler(message, sender, sendResponse);
            } catch (err) {
              sendResponse({ error: String((err && err.message) || err) });
              return true;
            }

            if (result && typeof result.then === "function") {
              result.then(
                value => sendResponse(value),
                err => sendResponse({ error: String((err && err.message) || err) })
              );
              return true; // keep the channel open for the async answer
            }

            return result === true;
          });
        },
        removeListener: (...args) => chrome.runtime.onMessage.removeListener(...args)
      }
    }
  };
})();
