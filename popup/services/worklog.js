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

/** Identity of one posted meeting: same meeting on another ticket is not a dup. */
export function sessionKey(ticketKey, uid) {
  return `${ticketKey || ""}|${uid}`;
}

/**
 * Re-apply "already posted in this session" marks after a re-import.
 *
 * Belt to the Jira-side dedup's braces: if that lookup returns nothing —
 * wrong ticket, failed request, cache miss — a re-import would otherwise
 * present posted meetings as fresh and invite a second round of duplicates.
 */
export function applySessionMarks(cards, loggedKeys, ticketKey) {
  return (cards || []).map(card => {
    if (!loggedKeys || !loggedKeys.has(sessionKey(ticketKey, card.uid))) return card;
    return { ...card, alreadyLogged: true, selected: false };
  });
}

/** Total minutes across the selected cards — for a "logging Xh Ym" affordance. */
export function selectedMinutes(cards) {
  return (cards || [])
    .filter(c => c.selected && !c.invalid)
    .reduce((sum, c) => sum + durationMinutes(c.startLocal, c.endLocal), 0);
}

// --- occupied time / gap filling --------------------------------------------
//
// The working pattern is: import the calendar first, then log the time meetings
// do not cover. That needs the day modelled as intervals, not as "the latest
// end so far" — a meeting at 15:00 has to stop a manual 13:00 session from
// swallowing it, which a latest-end model cannot express.

export function minutesFromHHMM(value) {
  if (!isValidTime(value)) return NaN;
  const [h, m] = value.split(":").map(Number);
  return h * 60 + m;
}

export function hhmmFromMinutes(minutes) {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, Math.round(minutes)));
  return `${String(Math.floor(clamped / 60)).padStart(2, "0")}:${String(clamped % 60).padStart(2, "0")}`;
}

/** Local-time interval of a Jira worklog, in minutes since midnight. */
export function worklogInterval(log) {
  if (!log || typeof log.started !== "string") return null;
  const timePart = log.started.split("T")[1];
  if (!timePart) return null;
  const [h, m] = timePart.split(":").map(Number);
  if (Number.isNaN(h) || Number.isNaN(m)) return null;

  const start = h * 60 + m;
  const minutes = log.minutes !== undefined
    ? Number(log.minutes)
    : Math.round(Number(log.timeSpentSeconds || 0) / 60);
  if (!(minutes > 0)) return null;
  return { start, end: start + minutes };
}

/** Overlapping/touching intervals collapsed into a sorted, disjoint list. */
export function mergeIntervals(intervals) {
  const sorted = (intervals || [])
    .filter(i => i && i.end > i.start)
    .sort((a, b) => a.start - b.start);

  const merged = [];
  for (const interval of sorted) {
    const last = merged[merged.length - 1];
    if (last && interval.start <= last.end) {
      last.end = Math.max(last.end, interval.end);
    } else {
      merged.push({ start: interval.start, end: interval.end });
    }
  }
  return merged;
}

/**
 * Everything already accounted for on this day: worklogs already in Jira plus
 * meetings on screen. Meetings count as occupied whether or not they have been
 * logged yet — the time is spent either way, so a manual session must not be
 * suggested on top of one.
 */
export function busyIntervals({ worklogs = [], meetings = [] } = {}) {
  const fromLogs = worklogs.map(worklogInterval).filter(Boolean);
  const fromMeetings = meetings
    .map(m => ({ start: minutesFromHHMM(m.startLocal), end: minutesFromHHMM(m.endLocal) }))
    .filter(i => !Number.isNaN(i.start) && !Number.isNaN(i.end));
  return mergeIntervals([...fromLogs, ...fromMeetings]);
}

export const DAY_DEFAULTS = {
  dayStart: 9 * 60,
  lunchStart: 12 * 60,
  lunchEnd: 13 * 60,
  dayEnd: 18 * 60,
  minMinutes: 15
};

/**
 * First stretch of the working day not already covered, as {start, end}.
 *
 * Lunch is treated as occupied so a suggestion never straddles it, and the slot
 * ends where the next busy block begins — that is what makes "log around the
 * meetings" work: the suggested session stops at the meeting rather than
 * running through it.
 *
 * Returns null when the day is full, which the caller should treat as "nothing
 * left to suggest" rather than an error.
 */
export function nextFreeSlot(busy, options = {}) {
  const { dayStart, lunchStart, lunchEnd, dayEnd, minMinutes } = { ...DAY_DEFAULTS, ...options };

  const blocks = mergeIntervals([...(busy || []), { start: lunchStart, end: lunchEnd }]);
  let cursor = dayStart;

  for (const block of blocks) {
    if (block.end <= cursor) continue;
    if (block.start - cursor >= minMinutes) {
      return { start: cursor, end: Math.min(block.start, dayEnd) };
    }
    cursor = Math.max(cursor, block.end);
    if (cursor >= dayEnd) return null;
  }

  if (dayEnd - cursor >= minMinutes) return { start: cursor, end: dayEnd };
  return null;
}

/**
 * Fit a session the user is already composing around known busy time.
 *
 * Importing meetings must not move a start the user has chosen: starting at
 * 09:00 with a 10:00 meeting still means starting at 09:00 — the meeting only
 * decides where that session *ends*. The start moves in exactly one case: it
 * sits inside a meeting, where it cannot stand.
 *
 * Returns {start, end, movedStart, clampedEnd} in minutes.
 */
export function fitSessionAroundBusy(startMinutes, endMinutes, busy, options = {}) {
  const { dayEnd, minMinutes } = { ...DAY_DEFAULTS, ...options };
  const blocks = mergeIntervals(busy);

  let start = startMinutes;
  let movedStart = false;

  // Only an actual overlap displaces the start.
  for (const block of blocks) {
    if (start >= block.start && start < block.end) {
      start = block.end;
      movedStart = true;
    }
  }

  const nextBusy = blocks.find(block => block.start > start);
  const ceiling = Math.min(nextBusy ? nextBusy.start : dayEnd, dayEnd);

  let end = endMinutes;
  let clampedEnd = false;

  // A session may not run through the next meeting.
  if (end > ceiling) {
    end = ceiling;
    clampedEnd = true;
  }

  // If the start moved, the old end may now be behind it.
  if (end <= start) {
    end = Math.min(start + Math.max(minMinutes, 60), ceiling);
    clampedEnd = true;
  }

  return { start, end, movedStart, clampedEnd };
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
