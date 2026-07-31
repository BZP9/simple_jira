// Calendar service — the only place that speaks to the native host.
// No DOM. Callers get plain objects and never see native messaging.

const DEFAULT_CALENDARS = ["行事曆"];

const HOST = "com.local.cal2jira";

/**
 * Talks to the native host directly from the popup.
 *
 * Deliberately NOT routed through the background script. jiraFetch needs that
 * hop for CORS; native messaging does not, and the round-trip only added a way
 * to fail — a stale or unloaded background page answers nothing, which surfaced
 * as "No response from background". The throwaway tester worked precisely
 * because it called the host straight from its popup.
 */
/**
 * Native messaging is not exposed identically everywhere: some popup contexts
 * have `browser.runtime.sendNativeMessage`, some only the callback-style
 * `chrome.runtime.sendNativeMessage`, and in some it is absent entirely. Try
 * each, then fall back to asking the background script — which always has it.
 * Direct-first because the extra hop is a failure mode of its own.
 */
async function callHost(request) {
  const runtime = (typeof browser !== "undefined" && browser.runtime) || null;
  const chromeRuntime = (typeof chrome !== "undefined" && chrome.runtime) || null;

  if (runtime && typeof runtime.sendNativeMessage === "function") {
    return runtime.sendNativeMessage(HOST, request);
  }

  if (chromeRuntime && typeof chromeRuntime.sendNativeMessage === "function") {
    return new Promise((resolve, reject) => {
      chromeRuntime.sendNativeMessage(HOST, request, res => {
        const err = chromeRuntime.runtime?.lastError || chromeRuntime.lastError;
        err ? reject(new Error(err.message)) : resolve(res);
      });
    });
  }

  if (runtime && typeof runtime.sendMessage === "function") {
    const res = await runtime.sendMessage({ action: "calendar", request });
    if (!res) throw new Error("Background script did not answer — reload the add-on");
    return res;
  }

  throw new Error("No native messaging API available in this context");
}

async function send(request) {
  try {
    const res = await callHost(request);
    if (!res) return { ok: false, status: "error", error: "Empty response from calendar helper" };
    return res;
  } catch (err) {
    // A throw means the host could not be reached: not installed, wrong path in
    // the host manifest, not macOS, or no transport at all.
    return {
      ok: false,
      status: "host_unavailable",
      error: String((err && err.message) || err)
    };
  }
}

/** Access state without ever raising the macOS prompt. Safe to call on open. */
export async function getAccess() {
  const res = await send({ action: "ping" });
  return {
    status: res.status || "error",
    granted: res.status === "ok",
    app: res.app || null,
    bundleId: res.bundleId || null,
    macos: res.macos || null,
    error: res.error || null,
    reset: res.reset || null
  };
}

/**
 * Deliberately raise the macOS permission prompt. `ping` cannot do this — it
 * only reads the recorded state — so a "grant" affordance must call this.
 * Once a state is recorded macOS never re-prompts; a denied or add-only state
 * comes back with `reset`, the exact command that clears it.
 */
export async function requestAccess() {
  const res = await send({ action: "requestAccess" });
  return {
    status: res.status || "error",
    granted: res.status === "ok",
    error: res.error || null,
    reset: res.reset || null,
    app: res.app || null
  };
}

/** True when the host is installed and reachable at all (false on non-macOS). */
export async function isAvailable() {
  const res = await send({ action: "ping" });
  return res.status !== "host_unavailable";
}

export async function listCalendars() {
  const res = await send({ action: "listCalendars" });
  if (!res.ok) throw new CalendarError(res);
  return res.calendars || [];
}

/**
 * One local day's meetings. Filtering (all-day, cancelled, free, declined,
 * calendar allowlist) happens in the host, so callers can trust the result.
 */
export async function getMeetings(date, options = {}) {
  const res = await send({
    action: "getEvents",
    date,
    timeZone: options.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone,
    calendars: options.calendars || DEFAULT_CALENDARS,
    includeTentative: options.includeTentative !== false
  });
  if (!res.ok) throw new CalendarError(res);
  return res.events || [];
}

/** Carries the host's status so a caller can branch without parsing prose. */
export class CalendarError extends Error {
  constructor(res) {
    super(res.error || `Calendar host error: ${res.status}`);
    this.name = "CalendarError";
    this.status = res.status;
    this.reset = res.reset || null;
    this.app = res.app || null;
  }
}

export const DEFAULTS = { calendars: DEFAULT_CALENDARS };
