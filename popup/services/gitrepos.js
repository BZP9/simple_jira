// Git repo bindings — maps one exact ticket key (e.g. "DTTREQ-227") to a
// local repo path, so the AI suggestion knows which repo to read commits
// from without asking every time. No DOM.
//
// Deliberately keyed by the FULL ticket key, not a project-prefix guess: a
// shared request-queue project (many tickets, one prefix) commonly spans
// several services each with their own repo, so "prefix -> repo" is wrong
// by construction for exactly that case — there is no way to derive which
// repo a ticket belongs to from its key alone. recentRepoPaths exists so
// binding the NEXT ticket to an already-seen repo is a pick, not a retype:
// the number of distinct repos one person actually touches is small even
// when the number of tickets against a shared prefix is not.
//
// matchRepoPath/recentRepoPaths are pure — no storage access — so they can
// be unit tested directly; getBindings/setBinding/removeBinding are the thin
// storage.local wrapper around them.

const STORAGE_KEY = "gitRepoBindings"; // [{ ticketKey, path }], push-ordered

export function normalizeTicketKey(ticketKey) {
  return (ticketKey || "").trim().toUpperCase();
}

/** The bound repo path for this exact ticket, or null if never bound. */
export function matchRepoPath(ticketKey, bindings) {
  const key = normalizeTicketKey(ticketKey);
  if (!key || !bindings || !bindings.length) return null;
  const found = bindings.find(b => (b.ticketKey || "").toUpperCase() === key);
  return found ? found.path : null;
}

/**
 * Distinct repo paths, most-recently-bound first, for a "pick instead of
 * retype" list. Bindings are push-ordered (setBinding always appends), so
 * walking from the end and deduping by path gives recency for free.
 */
export function recentRepoPaths(bindings, limit = 8) {
  if (!bindings || !bindings.length) return [];
  const seen = new Set();
  const result = [];
  for (let i = bindings.length - 1; i >= 0; i--) {
    const path = bindings[i] && bindings[i].path;
    if (!path || seen.has(path)) continue;
    seen.add(path);
    result.push(path);
    if (result.length >= limit) break;
  }
  return result;
}

export async function getBindings() {
  const stored = await browser.storage.local.get([STORAGE_KEY]);
  return stored[STORAGE_KEY] || [];
}

/** Binding a ticket that's already bound replaces its path. */
export async function setBinding(ticketKey, path) {
  const key = normalizeTicketKey(ticketKey);
  const trimmedPath = (path || "").trim();
  if (!key) throw new Error("Ticket key is required");
  if (!trimmedPath) throw new Error("Repo path is required");

  const bindings = await getBindings();
  const next = bindings.filter(b => (b.ticketKey || "").toUpperCase() !== key);
  next.push({ ticketKey: key, path: trimmedPath });
  await browser.storage.local.set({ [STORAGE_KEY]: next });
  return { ticketKey: key, bindings: next };
}

export async function removeBinding(ticketKey) {
  const key = normalizeTicketKey(ticketKey);
  const bindings = await getBindings();
  const next = bindings.filter(b => (b.ticketKey || "").toUpperCase() !== key);
  await browser.storage.local.set({ [STORAGE_KEY]: next });
  return next;
}
