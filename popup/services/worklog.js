// Worklog domain logic. Pure — no DOM, no browser APIs, no network — so it can
// be unit-tested in plain node and reused by any UI.

export const MAX_DESCRIPTION_LENGTH = 200;

// --- validation -------------------------------------------------------------

export function isValidDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const probe = new Date(y, m - 1, d);
  return probe.getFullYear() === y && probe.getMonth() === m - 1 && probe.getDate() === d;
}

export function isValidTime(value) {
  return typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

export function isValidTicketKey(value) {
  return typeof value === "string" && /^[A-Z][A-Z0-9_]*-\d+$/.test(value.toUpperCase());
}

// --- time -------------------------------------------------------------------

/**
 * Minutes between two "HH:MM" values on the same day. Negative or zero means the
 * caller has a bad pair; callers reject rather than silently wrapping midnight,
 * because a meeting crossing midnight is not something the day view can log.
 */
export function durationMinutes(startLocal, endLocal) {
  if (!isValidTime(startLocal) || !isValidTime(endLocal)) return NaN;
  const [sh, sm] = startLocal.split(":").map(Number);
  const [eh, em] = endLocal.split(":").map(Number);
  return eh * 60 + em - (sh * 60 + sm);
}

/**
 * Jira's `started` format: exactly three fractional digits and a +HHMM offset
 * with no colon. ISO-8601 variants ("Z", "+08:00", no millis) are rejected by
 * the API. The offset is computed for that specific date so DST transitions
 * produce the offset actually in force, not today's.
 */
export function formatStarted(date, timeLocal, offsetMinutes) {
  if (!isValidDate(date) || !isValidTime(timeLocal)) return null;

  const offset = offsetMinutes === undefined
    ? -new Date(`${date}T${timeLocal}:00`).getTimezoneOffset()
    : offsetMinutes;

  const sign = offset >= 0 ? "+" : "-";
  const abs = Math.abs(offset);
  const hh = String(Math.floor(abs / 60)).padStart(2, "0");
  const mm = String(abs % 60).padStart(2, "0");
  return `${date}T${timeLocal}:00.000${sign}${hh}${mm}`;
}

// --- drafts -----------------------------------------------------------------

/**
 * Turn a card (meeting, possibly with user edits) into what Jira needs.
 * Returns { ok: false, reason } instead of throwing so a bulk log can report
 * per-row failures without unwinding the whole batch.
 */
export function toWorklogDraft(card, date, offsetMinutes) {
  if (!isValidDate(date)) return { ok: false, reason: "invalid date" };
  if (!isValidTime(card.startLocal) || !isValidTime(card.endLocal)) {
    return { ok: false, reason: "invalid time" };
  }

  const minutes = durationMinutes(card.startLocal, card.endLocal);
  if (!(minutes > 0)) return { ok: false, reason: "non-positive duration" };

  const startedISO = formatStarted(date, card.startLocal, offsetMinutes);
  if (!startedISO) return { ok: false, reason: "invalid start" };

  const description = (card.subject || "").trim().slice(0, MAX_DESCRIPTION_LENGTH);

  return {
    ok: true,
    draft: { startedISO, seconds: minutes * 60, description, uid: card.uid }
  };
}

/**
 * Request body for POST/PUT worklog. The comment is an ADF document; an empty
 * one is rejected by Jira, so the field is omitted entirely when there is no
 * description rather than sent empty.
 */
export function buildWorklogPayload(draft) {
  const payload = { timeSpentSeconds: draft.seconds, started: draft.startedISO };
  if (draft.description) {
    payload.comment = {
      type: "doc",
      version: 1,
      content: [{ type: "paragraph", content: [{ type: "text", text: draft.description }] }]
    };
  }
  return payload;
}

// --- dedup ------------------------------------------------------------------

/**
 * Exact match only: same instant and same duration. Deliberately not fuzzy — a
 * meeting that ran long and was logged with hand-edited times must still be
 * loggable, not silently suppressed as a near-duplicate.
 *
 * Compares parsed instants rather than strings so an equivalent offset spelling
 * from the server still matches.
 */
export function isAlreadyLogged(draft, existingWorklogs) {
  if (!draft || !Array.isArray(existingWorklogs)) return false;
  const target = Date.parse(draft.startedISO);
  if (Number.isNaN(target)) return false;

  return existingWorklogs.some(log => {
    if (Number(log.timeSpentSeconds) !== Number(draft.seconds)) return false;
    const started = Date.parse(log.started);
    return !Number.isNaN(started) && started === target;
  });
}

/**
 * Meetings -> cards, flagged against what is already on the ticket.
 * Already-logged cards come back deselected so a bulk log is safe by default,
 * but they stay in the list and remain selectable — the user can force a
 * duplicate deliberately.
 */
export function toCards(meetings, existingWorklogs, date, offsetMinutes) {
  return (meetings || []).map(meeting => {
    const result = toWorklogDraft(meeting, date, offsetMinutes);
    const alreadyLogged = result.ok
      ? isAlreadyLogged(result.draft, existingWorklogs)
      : false;

    return {
      uid: meeting.uid,
      subject: meeting.subject || "",
      startLocal: meeting.startLocal,
      endLocal: meeting.endLocal,
      calendar: meeting.calendar,
      showAs: meeting.showAs,
      untitled: !!meeting.untitled,
      alreadyLogged,
      selected: !alreadyLogged && result.ok,
      invalid: result.ok ? null : result.reason
    };
  });
}

/** Total minutes across the selected cards — for a "logging Xh Ym" affordance. */
export function selectedMinutes(cards) {
  return (cards || [])
    .filter(c => c.selected && !c.invalid)
    .reduce((sum, c) => sum + durationMinutes(c.startLocal, c.endLocal), 0);
}

/**
 * Worklogs belonging to one person on one local date. The Jira endpoint returns
 * every author's entries for the whole issue, so both filters live here.
 */
export function filterWorklogs(worklogs, accountId, date) {
  return (worklogs || []).filter(log => {
    if (accountId && log.author?.accountId !== accountId) return false;
    if (date && typeof log.started === "string" && !log.started.startsWith(date)) return false;
    return true;
  });
}
