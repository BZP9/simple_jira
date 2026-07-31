// Calendar meeting cards for the log view.
//
// Owns rendering and edit state only. All data work lives in services/; the
// host contract is in output/cal2jira/API.md. The popup hands this module a
// small context object (current date, current ticket, status reporting) so the
// surrounding UI can be reworked without touching this file.

import * as calendar from "./services/calendar.js";
import { createDamped } from "./services/damp.js";
import * as jira from "./services/jira.js";
import {
  toCards, toWorklogDraft, selectedMinutes, filterWorklogs,
  minutesFromHHMM, isValidTicketKey, applySessionMarks, sessionKey
} from "./services/worklog.js";

const STORAGE_CALENDARS = "calendarSelection";
const STORAGE_TENTATIVE = "calendarIncludeTentative";
const STORAGE_MEETING_TICKET = "meetingTicket";

let ctx = null;
let cards = [];          // current day's cards, including user edits
let cardsDate = null;    // the date `cards` belong to
let isLogging = false;   // re-entrancy guard: a second click must not re-post
// Every meeting posted in this popup session, keyed ticket|uid. Survives a
// re-import, so a card cannot be logged twice even if the Jira-side dedup
// lookup fails or is skipped.
const loggedThisSession = new Set();
let meetingTicket = null; // { key, summary } — meetings log here regardless of
                          // whatever ticket the main picker has selected

const el = {};

// Declared before init so the renderer can no-op until the element exists.
const dampedSelected = createDamped(minutes => {
  if (!el.summary) return;
  const rounded = Math.round(minutes);
  el.summary.textContent = rounded
    ? `${Math.floor(rounded / 60)}h ${rounded % 60}m selected`
    : "";
});

export async function initCalendarUI(context) {
  ctx = context;

  el.panel = document.getElementById("calendar-panel");
  el.fetchBtn = document.getElementById("calendar-fetch-btn");
  el.list = document.getElementById("calendar-cards");
  el.actions = document.getElementById("calendar-actions");
  el.logBtn = document.getElementById("calendar-log-btn");
  el.summary = document.getElementById("calendar-summary");
  el.settingsBody = document.getElementById("calendar-settings-body");
  el.status = document.getElementById("calendar-access-status");
  el.grantBtn = document.getElementById("calendar-grant-btn");
  el.calList = document.getElementById("calendar-picker-list");
  el.tentative = document.getElementById("calendar-tentative");

  el.autoBtn = document.getElementById("calendar-auto-btn");
  el.ticketInput = document.getElementById("calendar-ticket-input");
  el.ticketBindBtn = document.getElementById("calendar-ticket-bind");
  el.ticketUseCurrent = document.getElementById("calendar-ticket-current");
  el.ticketState = document.getElementById("calendar-ticket-state");

  el.fetchBtn.addEventListener("click", () => loadMeetings());
  el.logBtn.addEventListener("click", () => logSelected());
  el.autoBtn.addEventListener("click", () => autoLog());
  el.grantBtn.addEventListener("click", () => grantAccess());
  el.ticketBindBtn.addEventListener("click", () => bindMeetingTicket(el.ticketInput.value));
  el.ticketUseCurrent.addEventListener("click", () => {
    const current = ctx.getTicket();
    if (current) bindMeetingTicket(current.key, current.summary);
  });
  el.ticketInput.addEventListener("keydown", e => {
    if (e.key === "Enter") { e.preventDefault(); bindMeetingTicket(el.ticketInput.value); }
  });
  el.tentative.addEventListener("change", async () => {
    await browser.storage.local.set({ [STORAGE_TENTATIVE]: el.tentative.checked });
  });

  const stored = await browser.storage.local.get([STORAGE_TENTATIVE, STORAGE_MEETING_TICKET]);
  el.tentative.checked = stored[STORAGE_TENTATIVE] !== false;
  meetingTicket = stored[STORAGE_MEETING_TICKET] || null;
  renderMeetingTicket();

  await refreshAccess();
}

// --- meeting ticket ---------------------------------------------------------

// Meetings nearly always belong to one standing ticket, and it is rarely the
// ticket being worked on. Binding it here means importing and logging never
// disturbs the main picker.
async function bindMeetingTicket(key, summary) {
  const trimmed = (key || "").trim().toUpperCase();
  if (!trimmed) {
    meetingTicket = null;
    await browser.storage.local.remove(STORAGE_MEETING_TICKET);
    renderMeetingTicket();
    updateLogButton();
    return;
  }

  if (!isValidTicketKey(trimmed)) {
    el.ticketState.textContent = "Not a ticket key (e.g. ABC-123)";
    el.ticketState.className = "calendar-ticket-state warn";
    return;
  }

  // Resolve the summary so the binding is readable later; an unreachable Jira
  // still binds, just without the summary.
  let resolved = summary;
  if (!resolved) {
    try {
      resolved = (await jira.getIssue(trimmed)).summary;
    } catch {
      resolved = "";
    }
  }

  meetingTicket = { key: trimmed, summary: resolved || "" };
  await browser.storage.local.set({ [STORAGE_MEETING_TICKET]: meetingTicket });
  renderMeetingTicket();
  updateLogButton();
}

function renderMeetingTicket() {
  el.ticketInput.value = meetingTicket ? meetingTicket.key : "";
  if (meetingTicket) {
    el.ticketState.textContent = meetingTicket.summary
      ? `Meetings log to ${meetingTicket.key} — ${meetingTicket.summary}`
      : `Meetings log to ${meetingTicket.key}`;
    el.ticketState.className = "calendar-ticket-state ok";
  } else {
    el.ticketState.textContent = "Unset — meetings use the ticket selected in the log view.";
    el.ticketState.className = "calendar-ticket-state";
  }
}

/** Where meetings go: the bound ticket wins, else whatever is selected. */
function targetTicket() {
  return meetingTicket || ctx.getTicket();
}

// --- access -----------------------------------------------------------------

// getAccess never prompts, so this is safe on open. Only the Grant button
// raises the system dialog.
async function refreshAccess() {
  const access = await calendar.getAccess();
  renderAccess(access);

  // The panel stays visible even without access — hiding it left no way to
  // trigger the permission prompt at all, since ping never raises one.
  el.panel.style.display = "";
  el.fetchBtn.disabled = !access.granted;
  el.fetchBtn.textContent = access.granted
    ? "📅 Import meetings"
    : "📅 Enable calendar import";
  el.fetchBtn.disabled = false; // clicking while ungranted asks for access

  if (access.granted) await renderCalendarPicker();
  return access;
}

// Every failure state keeps a working control. Nothing here replaces the
// settings body with dead text: an instruction the user cannot act on is worse
// than no message at all.
function renderAccess(access) {
  el.status.className = `calendar-access ${access.granted ? "ok" : "warn"}`;
  el.status.textContent = "";
  el.grantBtn.style.display = access.granted ? "none" : "";

  if (access.granted) {
    el.status.textContent = `Connected${access.app ? ` via ${access.app}` : ""}`;
    return;
  }

  // Button label states what the click will do, since the three failure modes
  // need different actions: prompt, re-check after a terminal fix, or retry
  // after installing the helper.
  el.grantBtn.textContent = {
    not_determined: "Grant calendar access",
    host_unavailable: "Retry — helper not found",
    background_unavailable: "Retry"
  }[access.status] || "Re-check calendar access";

  el.status.append(access.error || `Calendar access: ${access.status}`);

  if (access.status === "host_unavailable") {
    // Actionable: the exact command for THIS browser, selectable in one click,
    // with a retry button above that re-probes without reopening the popup.
    el.status.append(buildHint(
      "The macOS helper is not registered for this browser. Run this, then hit Retry:",
      installCommand()
    ));
    return;
  }

  // The host computes this from the process that actually spawned it, so it
  // names the right browser on any machine. Never hardcode a Settings path —
  // the wording moves between macOS versions.
  if (access.reset) {
    el.status.append(buildHint("Run this in a terminal, then hit Re-check:", access.reset));
  }
}

const INSTALL_HINT_PATH = "native";

/**
 * The install command for whichever browser this is.
 *
 * Chromium derives an unpacked extension's id from its install path, so the
 * host manifest cannot be written ahead of time the way it can for Firefox's
 * fixed gecko id — and a manifest carrying the placeholder id fails with
 * "Specified native messaging host not found". The popup knows its own id, so
 * it can hand over the complete command rather than a half-command the user
 * has to repair.
 */
function installCommand() {
  const id = (globalThis.chrome?.runtime?.id) || (globalThis.browser?.runtime?.id) || "";
  // Firefox ids are the gecko id ("{uuid}") or an addr-style id; Chromium ids
  // are 32 lowercase letters.
  const isChromium = id && !id.startsWith("{") && !id.includes("@");
  return isChromium
    ? `${INSTALL_HINT_PATH}/install.sh --chromium-id ${id}`
    : `${INSTALL_HINT_PATH}/install.sh`;
}

function buildHint(text, command) {
  const hint = document.createElement("div");
  hint.className = "calendar-hint";
  hint.append(text);
  const code = document.createElement("code");
  code.textContent = command;
  code.title = "Click to select";
  code.addEventListener("click", () => {
    const range = document.createRange();
    range.selectNodeContents(code);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  });
  hint.append(code);
  return hint;
}

// Serves all three failure modes: prompts when undetermined, and otherwise
// re-probes so a fix made in a terminal takes effect without reopening.
async function grantAccess() {
  el.grantBtn.disabled = true;
  el.grantBtn.textContent = "Checking…";

  // requestAccess is the only action that raises the prompt; ping cannot.
  const access = await calendar.requestAccess();

  el.grantBtn.disabled = false;
  renderAccess(access);
  if (access.granted) {
    await renderCalendarPicker();
    el.fetchBtn.textContent = "📅 Import meetings";
  }
  return access;
}

// --- calendar picker --------------------------------------------------------

async function getSelectedCalendars() {
  const stored = await browser.storage.local.get([STORAGE_CALENDARS]);
  const selection = stored[STORAGE_CALENDARS];
  return Array.isArray(selection) && selection.length ? selection : calendar.DEFAULTS.calendars;
}

async function renderCalendarPicker() {
  let all;
  try {
    all = await calendar.listCalendars();
  } catch (err) {
    el.calList.textContent = err.message;
    return;
  }

  const selected = new Set(await getSelectedCalendars());
  el.calList.innerHTML = "";

  all.forEach(cal => {
    const row = document.createElement("label");
    row.className = "calendar-picker-row";

    const check = document.createElement("input");
    check.type = "checkbox";
    check.checked = selected.has(cal.title);
    check.addEventListener("change", async () => {
      const next = new Set(await getSelectedCalendars());
      check.checked ? next.add(cal.title) : next.delete(cal.title);
      await browser.storage.local.set({ [STORAGE_CALENDARS]: [...next] });
    });

    const dot = document.createElement("span");
    dot.className = "calendar-dot";
    if (cal.color) dot.style.background = cal.color;

    const name = document.createElement("span");
    name.className = "calendar-picker-name";
    name.textContent = cal.title;

    const source = document.createElement("span");
    source.className = "calendar-picker-source";
    source.textContent = cal.source;

    row.append(check, dot, name, source);
    el.calList.append(row);
  });
}

// --- loading ----------------------------------------------------------------

/**
 * Called by the popup whenever worklogs reload. Cards are dropped only when
 * they belong to a different date — a forced reload after logging must NOT
 * discard the cards just marked as logged, or the list comes back unmarked and
 * invites a second round of duplicates.
 */
export function clearMeetings(nextDate) {
  if (nextDate && cardsDate && nextDate === cardsDate) return;
  dampedSelected.set(0);   // a new day is a reset, not a transition
  cards = [];
  cardsDate = null;
  if (el.list) el.list.innerHTML = "";
  if (el.actions) el.actions.style.display = "none";
}

async function loadMeetings() {
  // Importing while ungranted asks for access first — otherwise the only way to
  // reach the prompt is a button buried in settings.
  const access = await calendar.getAccess();
  if (!access.granted) {
    const granted = await grantAccess();
    if (!granted.granted) {
      ctx.showStatus(granted.error || "Calendar access not granted", "error");
      return;
    }
    await refreshAccess();
  }

  const date = ctx.getDate();
  clearMeetings();
  el.fetchBtn.disabled = true;
  el.list.innerHTML = '<div class="calendar-loading">Loading meetings…</div>';

  try {
    const meetings = await calendar.getMeetings(date, {
      calendars: await getSelectedCalendars(),
      includeTentative: el.tentative.checked
    });

    // Dedup needs what is already on the ticket for this day. Without a ticket
    // chosen yet there is nothing to compare against — cards still render.
    let existing = [];
    // targetTicket(), not the picker selection: with a meeting ticket bound
    // and nothing selected in the picker this was empty, so nothing deduped
    // and every re-import offered the same meetings as fresh.
    const ticket = targetTicket();
    if (ticket) {
      try {
        const [me, worklogs] = await Promise.all([
          jira.getCurrentUser(),
          jira.getWorklogs(ticket.key)
        ]);
        existing = filterWorklogs(worklogs, me.accountId, date);
      } catch {
        /* dedup is best-effort; never block the import on it */
      }
    }

    cards = toCards(meetings, existing, date);
    cardsDate = date;

    // Anything posted earlier in this session stays marked even if the Jira
    // lookup above returned nothing.
    cards = applySessionMarks(cards, loggedThisSession, ticket ? ticket.key : "");
    render();

    // Let the form fit itself around what was just imported. This clamps the
    // end at the next meeting; it does not move a start the user chose.
    if (ctx.onMeetingsLoaded) ctx.onMeetingsLoaded(getMeetingIntervals());
  } catch (err) {
    el.list.innerHTML = "";
    if (err.status) renderAccess({ granted: false, status: err.status, error: err.message, reset: err.reset });
    ctx.showStatus(`Calendar: ${err.message}`, "error");
  } finally {
    el.fetchBtn.disabled = false;
  }
}

// --- rendering --------------------------------------------------------------

function render() {
  el.list.innerHTML = "";

  if (!cards.length) {
    el.list.innerHTML = '<div class="calendar-empty">No meetings on this day</div>';
    el.actions.style.display = "none";
    return;
  }

  cards.forEach((card, index) => el.list.append(renderCard(card, index)));
  el.actions.style.display = "";
  updateLogButton();
}

function renderCard(card, index) {
  const row = document.createElement("div");
  row.className = "calendar-card";
  if (card.alreadyLogged) row.classList.add("is-logged");
  if (card.invalid) row.classList.add("is-invalid");

  const check = document.createElement("input");
  check.type = "checkbox";
  check.className = "calendar-card-check";
  check.checked = card.selected;
  check.disabled = !!card.invalid;
  check.addEventListener("change", () => {
    card.selected = check.checked;
    row.classList.toggle("is-selected", check.checked);
    updateLogButton();
  });

  // The whole body is the edit affordance — untitled cards are not special-cased
  // into an auto-open editor, they are simply clickable like every other card.
  const body = document.createElement("button");
  body.type = "button";
  body.className = "calendar-card-body";
  body.title = "Click to edit";
  body.addEventListener("click", () => startEdit(index));

  const time = document.createElement("span");
  time.className = "calendar-card-time";
  time.textContent = `${card.startLocal}–${card.endLocal}`;

  const subject = document.createElement("span");
  subject.className = "calendar-card-subject";
  if (card.subject) {
    subject.textContent = card.subject;
  } else {
    subject.textContent = "(no title)";
    subject.classList.add("is-untitled");
  }

  body.append(time, subject);
  row.append(check, body);

  if (card.alreadyLogged) {
    const badge = document.createElement("span");
    badge.className = "calendar-card-badge";
    badge.textContent = "logged";
    badge.title = "A worklog with this exact start and duration already exists";
    row.append(badge);
  } else if (card.invalid) {
    const badge = document.createElement("span");
    badge.className = "calendar-card-badge is-invalid";
    badge.textContent = card.invalid;
    row.append(badge);
  }

  return row;
}

// Same interaction as the description presets: inline inputs, ✓/✕, Enter saves,
// Escape cancels.
function startEdit(index) {
  const card = cards[index];
  const row = el.list.children[index];
  row.classList.add("is-editing");
  row.innerHTML = "";

  const times = document.createElement("div");
  times.className = "calendar-edit-times";

  const start = document.createElement("input");
  start.type = "time";
  start.className = "calendar-edit-time";
  start.value = card.startLocal;

  const end = document.createElement("input");
  end.type = "time";
  end.className = "calendar-edit-time";
  end.value = card.endLocal;

  times.append(start, document.createTextNode("–"), end);

  const subject = document.createElement("input");
  subject.type = "text";
  subject.className = "calendar-edit-input";
  subject.value = card.subject;
  subject.placeholder = "Description";
  subject.maxLength = 200;

  const save = document.createElement("button");
  save.type = "button";
  save.className = "calendar-edit-btn";
  save.textContent = "✓";
  save.title = "Save";

  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "calendar-edit-btn";
  cancel.textContent = "✕";
  cancel.title = "Cancel";

  const commit = () => {
    // Edits are in-memory only; the host is read-only and never writes back to
    // Calendar.
    card.subject = subject.value.trim();
    card.startLocal = start.value || card.startLocal;
    card.endLocal = end.value || card.endLocal;

    const result = toWorklogDraft(card, ctx.getDate());
    card.invalid = result.ok ? null : result.reason;
    if (card.invalid) card.selected = false;

    render();
  };

  save.addEventListener("click", commit);
  cancel.addEventListener("click", render);

  [subject, start, end].forEach(input => {
    input.addEventListener("keydown", e => {
      if (e.key === "Enter") { e.preventDefault(); commit(); }
      if (e.key === "Escape") { e.preventDefault(); render(); }
    });
  });

  row.append(times, subject, save, cancel);
  subject.focus();
  subject.select();
}

function updateLogButton() {
  const chosen = cards.filter(c => c.selected && !c.invalid);
  const ticket = targetTicket();

  if (!chosen.length) {
    el.logBtn.disabled = true;
    el.logBtn.textContent = "Nothing selected";
  } else if (!ticket) {
    // Say what to do rather than letting the click through and erroring.
    el.logBtn.disabled = true;
    el.logBtn.textContent = "Bind a meeting ticket, or pick one below";
  } else {
    el.logBtn.disabled = false;
    el.logBtn.textContent =
      `Log ${chosen.length} meeting${chosen.length > 1 ? "s" : ""} to ${ticket.key}`;
  }

  // One-click path: everything not already logged, straight to the bound
  // ticket, no selecting and no touching the main picker.
  const pending = cards.filter(c => !c.alreadyLogged && !c.invalid);
  el.autoBtn.style.display = meetingTicket && pending.length ? "" : "none";
  el.autoBtn.disabled = !pending.length;
  el.autoBtn.textContent = `Auto-log all ${pending.length} → ${meetingTicket ? meetingTicket.key : ""}`;

  // Same rule as the daily total: this changes on every checkbox toggle, so it
  // eases rather than stepping.
  dampedSelected.to(selectedMinutes(cards));
}

/**
 * Every meeting on screen as an occupied interval, logged or not — the manual
 * form uses this to suggest sessions in the gaps between them.
 */
export function getMeetingIntervals() {
  return cards
    .filter(c => !c.invalid)
    .map(c => ({ start: minutesFromHHMM(c.startLocal), end: minutesFromHHMM(c.endLocal) }))
    .filter(i => !Number.isNaN(i.start) && !Number.isNaN(i.end) && i.end > i.start);
}

/** The popup calls this when the ticket changes, so the button stays truthful. */
export function onTicketChanged() {
  if (cards.length) updateLogButton();
}

// --- logging ----------------------------------------------------------------

/** Select every unlogged card and log the lot to the bound meeting ticket. */
async function autoLog() {
  if (!meetingTicket || isLogging) return;
  cards.forEach(card => {
    if (!card.alreadyLogged && !card.invalid) card.selected = true;
  });
  render();
  await logSelected();
}

async function logSelected() {
  // Without this, a second click while the first batch is still in flight
  // posts the same drafts again — the cards are not marked until the batch
  // returns, so nothing else stops it.
  if (isLogging) return;

  const ticket = targetTicket();
  if (!ticket) return;

  const date = ctx.getDate();
  const drafts = [];
  for (const card of cards.filter(c => c.selected && !c.invalid)) {
    const result = toWorklogDraft(card, date);
    if (result.ok) drafts.push(result.draft);
  }
  if (!drafts.length) return;

  isLogging = true;
  el.logBtn.disabled = true;
  el.autoBtn.disabled = true;   // was left live, so Auto-log stayed clickable
  el.logBtn.textContent = `Logging ${drafts.length}…`;

  // Same submit treatment as a manual worklog: blur the UI and surge the
  // aurora. Every showStatus branch calls exitAuroraOverlay, so the paths
  // below tear it down — including the error path, which must not leave the
  // UI blurred and unusable.
  ctx.showLoading(`Logging ${drafts.length} meeting${drafts.length > 1 ? "s" : ""}…`);

  let logged = [];
  let failed = [];
  try {
    ({ logged, failed } = await jira.createWorklogs(ticket.key, drafts));
  } catch (err) {
    ctx.showStatus(`Logging failed: ${(err && err.message) || err}`, "error");
    return;
  } finally {
    // In a finally: a throw here must not leave the buttons dead, nor the
    // guard stuck on, which would block every later attempt.
    isLogging = false;
    el.autoBtn.disabled = false;
    el.logBtn.disabled = false;
  }

  // Mark what landed rather than clearing the list: a partial failure must stay
  // visible and retryable.
  const loggedUids = new Set(logged.map(l => l.uid));
  logged.forEach(l => loggedThisSession.add(sessionKey(ticket.key, l.uid)));
  cards.forEach(card => {
    if (loggedUids.has(card.uid)) {
      card.alreadyLogged = true;
      card.selected = false;
    }
  });
  render();

  // Refreshing totals is bookkeeping, not the outcome. If it throws, the
  // worklogs are still posted — and more importantly the aurora overlay is
  // still up, so the status message below must be reached either way.
  if (logged.length) {
    try {
      await ctx.onLogged(date);
    } catch (err) {
      console.error("[calendar] worklogs posted but the refresh failed", err);
    }
  }

  if (failed.length) {
    ctx.showStatus(
      `Logged ${logged.length}/${drafts.length} to ${ticket.key}. First failure: ${failed[0].error}`,
      logged.length ? "info" : "error"
    );
  } else {
    ctx.showStatus(
      `Logged ${logged.length} meeting${logged.length > 1 ? "s" : ""} to ${ticket.key}`,
      "success"
    );
  }
}
