// Simple Jira Worklog - Background Script
"use strict";

// manifest.json lists background.scripts (compat.js, then this file) for
// Firefox, which still runs a classic non-persistent event page under MV3 —
// compat.js has already run by the time this executes there, same as MV2.
// Chrome instead uses background.service_worker, which loads only this one
// file, so compat.js never gets a chance to run as a separate script; pull
// it in here. importScripts only exists inside an actual service worker, so
// this is a no-op on Firefox's path (browser is already defined there too).
if (typeof globalThis.browser === "undefined" && typeof importScripts === "function") {
  importScripts("compat.js");
}

console.log("Simple Jira Worklog extension loaded");

// Constants
const API_TIMEOUT = 30000; // 30 seconds
const MAX_URL_LENGTH = 2000;
const ALLOWED_DOMAINS = [".atlassian.net", ".jira.com"];

// Ollama runs unauthenticated on the loopback interface, so the allowlist
// exists to keep this handler from becoming an open relay to arbitrary hosts
// (it takes a full URL from the popup, same shape as jiraFetch) rather than
// to guard a secret — there's nothing secret about a local model server.
const OLLAMA_TIMEOUT = 25000;
const OLLAMA_ALLOWED_HOSTS = ["localhost", "127.0.0.1"];

// Handle messages from popup.
//
// Returns a promise rather than using sendResponse + `return true`: with the
// callback form a listener that falls through to `undefined` can close the
// channel before the async work finishes, and the caller then sees an
// undefined response.
//
// Calendar traffic does NOT come through here. The popup calls the native host
// directly — jiraFetch needs this hop for CORS, native messaging does not, and
// the extra round-trip only added a way to fail.
browser.runtime.onMessage.addListener(message => {
  if (!message || typeof message !== "object") return;

  if (message.action === "jiraFetch") {
    return handleJiraFetch(message.url, message.options)
      .catch(err => ({ error: sanitizeError(err.message) }));
  }

  // Fallback path for calendar traffic. The popup calls the native host
  // directly when it can; this exists for contexts where
  // runtime.sendNativeMessage is not exposed to the page.
  if (message.action === "calendar") {
    return handleCalendar(message.request)
      .catch(err => ({ ok: false, status: "host_unavailable", error: sanitizeError(err.message) }));
  }

  // Local Ollama call for AI-suggested worklog descriptions. Entirely
  // optional — see services/ollama.js. Routed through here (rather than
  // fetched from the popup directly) for the same CORS/XSRF reason jiraFetch
  // is: the popup document's own origin can't be granted host permissions,
  // only the extension's background context can.
  if (message.action === "ollamaGenerate") {
    return handleOllamaGenerate(message.url, message.payload)
      .catch(err => ({ error: sanitizeError(err.message) }));
  }

  // Fallback path for git-log traffic (native/git_host.swift), same reasoning
  // as the calendar fallback above: the popup calls the native host directly
  // when it can, this exists for contexts where sendNativeMessage is not
  // exposed to the page.
  if (message.action === "gitLog") {
    return handleGitLog(message.request)
      .catch(err => ({ ok: false, status: "host_unavailable", error: sanitizeError(err.message) }));
  }

  // Answer explicitly so a caller never waits on a dropped channel.
  return Promise.resolve({
    ok: false,
    status: "unknown_action",
    error: `Unknown action: ${String(message.action).slice(0, 40)}`
  });
});

// ---------------------------------------------------------------------------
// macOS Calendar host (native/cal_host.swift), used only as a fallback — see
// the listener above.
// ---------------------------------------------------------------------------

const CAL_HOST = "com.local.cal2jira";

async function handleCalendar(request) {
  if (!request || typeof request !== "object") {
    return { ok: false, status: "bad_request", error: "Missing request" };
  }
  try {
    return await browser.runtime.sendNativeMessage(CAL_HOST, request);
  } catch (err) {
    return {
      ok: false,
      status: "host_unavailable",
      error: sanitizeError(err.message || "Calendar helper not reachable")
    };
  }
}

// ---------------------------------------------------------------------------
// git log host (native/git_host.swift), used only as a fallback — see the
// listener above.
// ---------------------------------------------------------------------------

const GIT_HOST = "com.local.git2jira";

async function handleGitLog(request) {
  if (!request || typeof request !== "object") {
    return { ok: false, status: "bad_request", error: "Missing request" };
  }
  try {
    return await browser.runtime.sendNativeMessage(GIT_HOST, request);
  } catch (err) {
    return {
      ok: false,
      status: "host_unavailable",
      error: sanitizeError(err.message || "git helper not reachable")
    };
  }
}

// Sanitize error messages to prevent information leakage
function sanitizeError(message) {
  if (!message || typeof message !== "string") return "Unknown error";
  // Truncate and remove any potentially sensitive info
  return message.slice(0, 200);
}

// Validate URL is for Jira
function isValidJiraUrl(url) {
  if (!url || typeof url !== "string") return false;
  if (url.length > MAX_URL_LENGTH) return false;

  try {
    const urlObj = new URL(url);
    // Must be HTTPS
    if (urlObj.protocol !== "https:") return false;
    // Must be an allowed Jira domain
    const hostname = urlObj.hostname.toLowerCase();
    return ALLOWED_DOMAINS.some(domain => hostname.endsWith(domain));
  } catch {
    return false;
  }
}

// Fetch with timeout
async function fetchWithTimeout(url, options, timeout = API_TIMEOUT) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeout);

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal
    });
    return response;
  } finally {
    clearTimeout(timeoutId);
  }
}

// Validate URL is a local Ollama server
function isValidOllamaUrl(url) {
  if (!url || typeof url !== "string") return false;
  if (url.length > MAX_URL_LENGTH) return false;

  try {
    const urlObj = new URL(url);
    if (urlObj.protocol !== "http:") return false;
    return OLLAMA_ALLOWED_HOSTS.includes(urlObj.hostname.toLowerCase());
  } catch {
    return false;
  }
}

async function handleOllamaGenerate(url, payload) {
  if (!isValidOllamaUrl(url)) {
    return { error: "Invalid Ollama URL — must be http://localhost:11434 or http://127.0.0.1:11434" };
  }

  try {
    const response = await fetchWithTimeout(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    }, OLLAMA_TIMEOUT);

    const responseText = await response.text();
    let responseData;

    try {
      responseData = JSON.parse(responseText);
    } catch (e) {
      responseData = responseText;
    }

    return {
      ok: response.ok,
      status: response.status,
      data: responseData
    };
  } catch (err) {
    if (err.name === "AbortError") {
      return { error: "Ollama request timed out. Is the model loaded and Ollama running?" };
    }
    // A fetch that fails outright (rather than resolving with a bad status)
    // almost always means one of: Ollama isn't running, or OLLAMA_ORIGINS
    // doesn't allow this extension yet — say so, not just the raw TypeError.
    return { error: `Ollama unreachable (${sanitizeError(err.message)}). Check Ollama is running and OLLAMA_ORIGINS allows this extension's origin.` };
  }
}

async function handleJiraFetch(url, options = {}) {
  // Validate URL
  if (!isValidJiraUrl(url)) {
    return { error: "Invalid or unauthorized URL" };
  }

  const data = await browser.storage.local.get(["jiraEmail", "jiraToken"]);

  if (!data.jiraEmail || !data.jiraToken) {
    return { error: "Not authenticated" };
  }

  const credentials = btoa(`${data.jiraEmail}:${data.jiraToken}`);

  // Extract origin from URL for CORS/XSRF headers
  const urlObj = new URL(url);
  const origin = urlObj.origin;

  const headers = {
    "Authorization": `Basic ${credentials}`,
    "Accept": "application/json",
    "Content-Type": "application/json",
    "X-Atlassian-Token": "no-check",
    "Origin": origin,
    "Referer": origin + "/"
  };

  try {
    const response = await fetchWithTimeout(url, {
      ...options,
      headers: {
        ...headers,
        ...options.headers
      },
      referrer: origin + "/",
      referrerPolicy: "origin"
    }, API_TIMEOUT);

    const responseText = await response.text();
    let responseData;

    try {
      responseData = JSON.parse(responseText);
    } catch (e) {
      responseData = responseText;
    }

    return {
      ok: response.ok,
      status: response.status,
      data: responseData
    };
  } catch (err) {
    if (err.name === "AbortError") {
      return { error: "Request timed out" };
    }
    return { error: sanitizeError(err.message) };
  }
}
