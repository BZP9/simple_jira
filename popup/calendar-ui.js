// Calendar meeting cards for the log view.
//
// Owns rendering and edit state only. All data work lives in services/; the
// host contract is in output/cal2jira/API.md. The popup hands this module a
// small context object (current date, current ticket, status reporting) so the
// surrounding UI can be reworked without touching this file.

import * as calendar from "./services/calendar.js";
import * as jira from "./services/jira.js";
import { toCards, toWorklogDraft, selectedMinutes, filterWorklogs } from "./services/worklog.js";

const STORAGE_CALENDARS = "calendarSelection";
const STORAGE_TENTATIVE = "calendarIncludeTentative";

let ctx = null;
let cards = [];          // current day's cards, including user edits
let available = false;   // native host reachable at all

const el = {};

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

  el.fetchBtn.addEventListener("click", () => loadMeetings());
  el.logBtn.addEventListener("click", () => logSelected());
  el.grantBtn.addEventListener("click", () => grantAccess());
  el.tentative.addEventListener("change", async () => {
    await browser.storage.local.set({ [STORAGE_TENTATIVE]: el.tentative.checked });
  });

  // A non-macOS machine or a missing host is not an error: hide the feature.
  available = await calendar.isAvailable();
  if (!available) {
    el.panel.style.display = "none";
    el.settingsBody.innerHTML =
      '<div class="calendar-hint">Calendar import needs the macOS helper. ' +
      "Run <code>native/install.sh</code>, then reopen.</div>";
    return;
  }

  const stored = await browser.storage.local.get([STORAGE_TENTATIVE]);
  el.tentative.checked = stored[STORAGE_TENTATIVE] !== false;

  await refreshAccess();
}

// --- access -----------------------------------------------------------------

// getAccess never prompts, so this is safe on open. Only the Grant button
// raises the system dialog.
async function refreshAccess() {
  const access = await calendar.getAccess();
  renderAccess(access);
  if (access.granted) {
    el.panel.style.display = "";
    await renderCalendarPicker();
  } else {
    el.panel.style.display = "none";
  }
  return access;
}

function renderAccess(access) {
  el.status.className = `calendar-access ${access.granted ? "ok" : "warn"}`;
  el.grantBtn.style.display = access.status === "not_determined" ? "" : "none";

  if (access.granted) {
    el.status.textContent = `Connected${access.app ? ` via ${access.app}` : ""}`;
    return;
  }

  el.status.textContent = access.error || `Calendar access: ${access.status}`;

  // The host computes this from the process that actually spawned it, so it
  // names the right browser on any machine. Never hardcode a Settings path —
  // the wording moves between macOS versions.
  if (access.reset) {
    const hint = document.createElement("div");
    hint.className = "calendar-hint";
    hint.append("Run this in a terminal, then reopen:");
    const code = document.createElement("code");
    code.textContent = access.reset;
    hint.append(code);
    el.status.append(hint);
  }
}

async function grantAccess() {
  el.grantBtn.disabled = true;
  el.grantBtn.textContent = "Waiting for macOS…";
  const access = await calendar.requestAccess();
  el.grantBtn.disabled = false;
  el.grantBtn.textContent = "Grant calendar access";
  renderAccess(access);
  if (access.granted) {
    el.panel.style.display = "";
    await renderCalendarPicker();
  }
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

/** Called by the popup when the date changes: stale cards must never survive. */
export function clearMeetings() {
  cards = [];
  if (el.list) el.list.innerHTML = "";
  if (el.actions) el.actions.style.display = "none";
}

async function loadMeetings() {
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
    const ticket = ctx.getTicket();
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
    render();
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
  const ticket = ctx.getTicket();

  if (!chosen.length) {
    el.logBtn.disabled = true;
    el.logBtn.textContent = "Nothing selected";
  } else if (!ticket) {
    // Say what to do rather than letting the click through and erroring.
    el.logBtn.disabled = true;
    el.logBtn.textContent = "Select a ticket below";
  } else {
    el.logBtn.disabled = false;
    el.logBtn.textContent =
      `Log ${chosen.length} meeting${chosen.length > 1 ? "s" : ""} to ${ticket.key}`;
  }

  const minutes = selectedMinutes(cards);
  el.summary.textContent = minutes
    ? `${Math.floor(minutes / 60)}h ${minutes % 60}m selected`
    : "";
}

/** The popup calls this when the ticket changes, so the button stays truthful. */
export function onTicketChanged() {
  if (cards.length) updateLogButton();
}

// --- logging ----------------------------------------------------------------

async function logSelected() {
  const ticket = ctx.getTicket();
  if (!ticket) return;

  const date = ctx.getDate();
  const drafts = [];
  for (const card of cards.filter(c => c.selected && !c.invalid)) {
    const result = toWorklogDraft(card, date);
    if (result.ok) drafts.push(result.draft);
  }
  if (!drafts.length) return;

  el.logBtn.disabled = true;
  el.logBtn.textContent = `Logging ${drafts.length}…`;

  const { logged, failed } = await jira.createWorklogs(ticket.key, drafts);

  // Mark what landed rather than clearing the list: a partial failure must stay
  // visible and retryable.
  const loggedUids = new Set(logged.map(l => l.uid));
  cards.forEach(card => {
    if (loggedUids.has(card.uid)) {
      card.alreadyLogged = true;
      card.selected = false;
    }
  });
  render();

  if (logged.length) await ctx.onLogged(date);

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
