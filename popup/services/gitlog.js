// git log service — the only place that speaks to native/git_host.swift.
// No DOM. Callers get plain objects and never see native messaging.
//
// Mirrors services/calendar.js's transport exactly (same direct-first,
// background-fallback strategy, same reasons) — see that file for why.

const HOST = "com.local.git2jira";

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
    const res = await runtime.sendMessage({ action: "gitLog", request });
    if (!res) throw new Error("Background script did not answer — reload the add-on");
    return res;
  }

  throw new Error("No native messaging API available in this context");
}

async function send(request) {
  try {
    const res = await callHost(request);
    if (!res) return { ok: false, status: "error", error: "Empty response from git helper" };
    return res;
  } catch (err) {
    // A throw means the host could not be reached: not installed, wrong path
    // in the host manifest, or no transport at all.
    return {
      ok: false,
      status: "host_unavailable",
      error: String((err && err.message) || err)
    };
  }
}

/** True when the host is installed and reachable at all. */
export async function isAvailable() {
  const res = await send({ action: "ping" });
  return res.status !== "host_unavailable";
}

/**
 * One local day's commits by the repo's own git identity (git config
 * user.email), each as { subject, statSummary }. Empty array is a valid,
 * non-error result — it just means no local commits landed that day.
 */
export async function getCommits(repoPath, date) {
  const res = await send({ action: "gitLog", repoPath, date });
  if (!res.ok) throw new GitLogError(res);
  return res.commits || [];
}

/** Carries the host's status so a caller can branch without parsing prose. */
export class GitLogError extends Error {
  constructor(res) {
    super(res.error || `git helper error: ${res.status}`);
    this.name = "GitLogError";
    this.status = res.status;
  }
}
