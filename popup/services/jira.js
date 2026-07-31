// Jira service — every REST call in one place. No DOM.
// Credentials never reach this layer: background.js injects them.

import { buildWorklogPayload } from "./worklog.js";

export class JiraError extends Error {
  constructor(message, status, code) {
    super(message);
    this.name = "JiraError";
    this.status = status || 0;
    this.code = code || "jira_error";
  }
}

async function getDomain() {
  const { jiraDomain } = await browser.storage.local.get(["jiraDomain"]);
  if (!jiraDomain) throw new JiraError("Not logged in", 401, "no_domain");
  return jiraDomain;
}

/**
 * Jira error bodies come in three shapes depending on endpoint and failure
 * mode. Normalize here so no caller has to know that.
 */
function extractMessage(data, status) {
  if (typeof data === "string" && data) return data.slice(0, 300);
  if (data && typeof data === "object") {
    if (Array.isArray(data.errorMessages) && data.errorMessages.length) return data.errorMessages[0];
    if (data.errors && typeof data.errors === "object") {
      const first = Object.values(data.errors)[0];
      if (first) return String(first);
    }
    if (data.message) return String(data.message);
  }
  return `HTTP ${status}`;
}

async function request(path, options = {}) {
  const domain = await getDomain();
  let res;
  try {
    res = await browser.runtime.sendMessage({
      action: "jiraFetch",
      url: `https://${domain}${path}`,
      options
    });
  } catch (err) {
    throw new JiraError(
      `Background script unreachable (${err.message || err}). Reload the add-on.`,
      0, "no_background");
  }

  if (!res) {
    throw new JiraError(
      "Background script did not answer. Reload the add-on in about:debugging.",
      0, "no_background");
  }
  if (res.error) throw new JiraError(res.error, 0, "transport");
  if (!res.ok) throw new JiraError(extractMessage(res.data, res.status), res.status, "http");
  return res.data;
}

// --- identity ---------------------------------------------------------------

export function getCurrentUser() {
  return request("/rest/api/3/myself");
}

// --- issues -----------------------------------------------------------------

/**
 * GET /search returns 410 on current Jira Cloud; POST /search/jql replaced it.
 * Older Server/DC only has the former. Try classic, fall back on 410/404 — both
 * responses expose `.issues`, so callers see one shape.
 */
async function searchJql(jql, fields = ["key", "summary"], maxResults = 10) {
  const fieldList = fields.join(",");
  try {
    const data = await request(
      `/rest/api/3/search?jql=${encodeURIComponent(jql)}&maxResults=${maxResults}&fields=${fieldList}`
    );
    return data.issues || [];
  } catch (err) {
    if (!(err instanceof JiraError) || (err.status !== 410 && err.status !== 404)) throw err;
    const data = await request("/rest/api/3/search/jql", {
      method: "POST",
      body: JSON.stringify({ jql, maxResults, fields })
    });
    return data.issues || [];
  }
}

export async function getIssue(key) {
  const data = await request(`/rest/api/3/issue/${encodeURIComponent(key)}?fields=key,summary`);
  return { key: data.key, summary: data.fields?.summary || "" };
}

/**
 * Ticket lookup for a picker. An exact key resolves directly; anything else goes
 * through the picker endpoint, with JQL text search as a fallback because the
 * picker misses issues outside recent history.
 */
export async function searchIssues(query, accountId) {
  const trimmed = (query || "").trim();
  if (!trimmed) return recentIssues(accountId);

  if (/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(trimmed)) {
    try {
      return [await getIssue(trimmed.toUpperCase())];
    } catch {
      /* fall through to text search */
    }
  }

  try {
    const data = await request(
      `/rest/api/3/issue/picker?query=${encodeURIComponent(trimmed)}&currentJQL=&showSubTasks=true`
    );
    const sections = data.sections || [];
    const issues = sections.flatMap(s => s.issues || [])
      .map(i => ({ key: i.key, summary: i.summaryText || i.summary || "" }));
    if (issues.length) return issues;
  } catch {
    /* picker is best-effort; fall through */
  }

  const escaped = trimmed.replace(/["\\]/g, "\\$&");
  const issues = await searchJql(`text ~ "${escaped}*" ORDER BY updated DESC`);
  return issues.map(i => ({ key: i.key, summary: i.fields?.summary || "" }));
}

export async function recentIssues(accountId) {
  const jql = accountId
    ? `assignee = "${accountId}" ORDER BY updated DESC`
    : "ORDER BY updated DESC";
  const issues = await searchJql(jql, ["key", "summary"], 20);
  return issues.map(i => ({ key: i.key, summary: i.fields?.summary || "" }));
}

// --- worklogs ---------------------------------------------------------------

export async function getWorklogs(key, maxResults = 5000) {
  const data = await request(
    `/rest/api/3/issue/${encodeURIComponent(key)}/worklog?maxResults=${maxResults}`
  );
  return data.worklogs || [];
}

export function createWorklog(key, draft) {
  return request(`/rest/api/3/issue/${encodeURIComponent(key)}/worklog`, {
    method: "POST",
    body: JSON.stringify(buildWorklogPayload(draft))
  });
}

export function updateWorklog(key, id, draft) {
  return request(
    `/rest/api/3/issue/${encodeURIComponent(key)}/worklog/${encodeURIComponent(id)}`,
    { method: "PUT", body: JSON.stringify(buildWorklogPayload(draft)) }
  );
}

export async function deleteWorklog(key, id) {
  await request(
    `/rest/api/3/issue/${encodeURIComponent(key)}/worklog/${encodeURIComponent(id)}`,
    { method: "DELETE" }
  );
}

/**
 * Bulk log. Never unwinds the batch on one failure — partial success is the
 * normal outcome when one meeting has a bad time, and the caller needs to know
 * exactly which rows landed.
 */
export async function createWorklogs(key, drafts) {
  const results = { logged: [], failed: [] };
  for (const draft of drafts) {
    try {
      const worklog = await createWorklog(key, draft);
      results.logged.push({ uid: draft.uid, id: worklog.id });
    } catch (err) {
      results.failed.push({ uid: draft.uid, error: err.message });
    }
  }
  return results;
}
