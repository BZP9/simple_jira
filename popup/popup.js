// Simple Jira Worklog - Popup Script
"use strict";

import { initCalendarUI, clearMeetings, onTicketChanged, getMeetingIntervals } from "./calendar-ui.js";
import {
  busyIntervals, nextFreeSlot, fitSessionAroundBusy,
  hhmmFromMinutes, minutesFromHHMM
} from "./services/worklog.js";
import { createDamped } from "./services/damp.js";
import { suggestDescription, OllamaError } from "./services/ollama.js";
import * as gitlog from "./services/gitlog.js";
import { getBindings as getGitRepoBindings, setBinding as setGitRepoBinding, removeBinding as removeGitRepoBinding, matchRepoPath, recentRepoPaths } from "./services/gitrepos.js";

let selectedTicket = null;
let loggedMinutesToday = 0;
let dailyHoursTarget = 8;
let loggedWorklogs = [];
let dateChangeTimeout = null; // Debounce timer for date changes
let currentRequestId = 0; // Track current request to prevent stale updates
let statusTimeout = null; // Track status message timeout
let isSubmitting = false; // Prevent concurrent submissions
let isSearching = false; // Prevent concurrent searches
let inputMode = "endTime"; // "endTime" or "duration"
let editingWorklog = null; // { ticketKey, id } when editing an existing worklog
let wiggleEnabled = false;
let wiggleMaxMinutes = 10;

// Overview mode state
let overviewYear = new Date().getFullYear();
let overviewMonth = new Date().getMonth(); // 0-indexed
let overviewDayStats = {}; // { 'YYYY-MM-DD': { minutes, loaded } }
// Count, not a boolean: concurrent overview loads are now possible (an older
// request is left to finish rather than blocked — see overviewRequestId), so
// the reload button must stay disabled until ALL of them have settled, not
// just until whichever one's own finally happens to run first.
let overviewLoadsPending = 0;
// Same pattern as currentRequestId above, scoped to the overview month load:
// each loadMonthOverview() call stamps its own id and checks it before every
// render/status write. Without this, switching months while a live Jira
// fetch for the PREVIOUS month is still in flight let that stale fetch
// render into the month now on screen the moment it finally resolved —
// an unrelated repaint at a completely unpredictable time.
let overviewRequestId = 0;

// Constants for validation
const MAX_DOMAIN_LENGTH = 100;
const MAX_EMAIL_LENGTH = 254;
const MAX_TOKEN_LENGTH = 500;
const MAX_SEARCH_LENGTH = 200;
const MAX_DESCRIPTION_LENGTH = 5000;
const MAX_WORKLOG_HOURS = 24;

// Work schedule constants
const DEFAULT_START_TIME = "09:00";
const DEFAULT_END_TIME = "12:00"; // Lunch break start (morning default)
const LUNCH_START = 12 * 60; // 12:00 in minutes
const LUNCH_END = 13 * 60;   // 13:00 in minutes
const WORK_END = 18 * 60;    // 18:00 in minutes

const ENABLE_WIGGLE = true;
const MAX_WIGGLE_TIME = 10; // start and end time have some wiggle time to randomize the total time to prevent flat records
// DOM Elements
const elements = {};

// Nothing in this popup may fail silently. A crash with no visible trace is
// unfixable in the field — the user reports "nothing happened" and there is
// nothing to go on. Every uncaught error and rejected promise surfaces both in
// the console and on screen.
function reportFatal(source, error) {
  const detail = (error && (error.stack || error.message)) || String(error);
  console.error(`[${source}]`, error);

  const text = `Something broke (${source}): ${String((error && error.message) || error).slice(0, 140)}`;
  const banner = document.getElementById("fatal-error");
  if (banner) {
    banner.textContent = text;
    banner.title = detail;
    banner.style.display = "block";
    return;
  }
  // Pre-init fallback: the banner is not in the DOM yet.
  const login = document.getElementById("login-error");
  if (login) login.textContent = text;
}

window.addEventListener("error", e => reportFatal("uncaught", e.error || e.message));
window.addEventListener("unhandledrejection", e => reportFatal("promise", e.reason));

document.addEventListener("DOMContentLoaded", async () => {
  // Startup itself is a place this used to die quietly: any throw in
  // initElements or checkLoginStatus left a blank popup with no explanation.
  try {
    initElements();
    await checkLoginStatus();
  } catch (err) {
    reportFatal("startup", err);
  }
});

function initElements() {
  // Pages
  elements.loginPage = document.getElementById("login-page");
  elements.mainPage = document.getElementById("main-page");
  elements.overviewPage = document.getElementById("overview-page");

  // Login
  elements.jiraDomain = document.getElementById("jira-domain");
  elements.jiraEmail = document.getElementById("jira-email");
  elements.jiraToken = document.getElementById("jira-token");
  elements.loginBtn = document.getElementById("login-btn");
  elements.loginError = document.getElementById("login-error");

  // Main page - Header
  elements.refreshBtn = document.getElementById("refresh-btn");
  elements.logoutBtn = document.getElementById("logout-btn");
  elements.settingsBtn = document.getElementById("settings-btn");
  elements.settingsSheet = document.getElementById("settings-sheet");
  elements.settingsClose = document.getElementById("settings-close");
  elements.targetBarFill = document.getElementById("target-bar-fill");
  elements.workDate = document.getElementById("work-date");
  elements.dateLabel = document.getElementById("date-label");
  elements.prevDay = document.getElementById("prev-day");
  elements.nextDay = document.getElementById("next-day");
  elements.startTime = document.getElementById("start-time");
  elements.endTime = document.getElementById("end-time");
  elements.durationDisplay = document.getElementById("duration-display");

  // Summary section
  elements.dailyHours = document.getElementById("daily-hours");
  elements.loggedHours = document.getElementById("logged-hours");
  elements.remainingHours = document.getElementById("remaining-hours");
  elements.monthLogged = document.getElementById("month-logged");
  elements.monthLeft = document.getElementById("month-left");
  elements.monthLoggedLabel = document.getElementById("month-logged-label");
  elements.monthLeftLabel = document.getElementById("month-left-label");
  elements.worklogList = document.getElementById("worklog-list");
  elements.worklogLoadStatus = document.getElementById("worklog-load-status");

  // Search
  elements.ticketSearch = document.getElementById("ticket-search");
  elements.searchBtn = document.getElementById("search-btn");
  elements.searchResults = document.getElementById("search-results");

  // Worklog entry
  elements.worklogSection = document.getElementById("worklog-section");
  elements.selectedTicketKey = document.getElementById("selected-ticket-key");
  elements.selectedTicketSummary = document.getElementById("selected-ticket-summary");
  elements.clearTicket = document.getElementById("clear-ticket");
  elements.worklogDesc = document.getElementById("worklog-desc");
  elements.submitWorklog = document.getElementById("submit-worklog");
  elements.statusMessage = document.getElementById("status-message");

  // Pinned tickets
  elements.pinnedTickets = document.getElementById("pinned-tickets");
  elements.pinTicket = document.getElementById("pin-ticket");

  // Ticket dropdown
  elements.ticketDropdownBtn = document.getElementById("ticket-dropdown-btn");
  elements.ticketDropdownLabel = document.getElementById("ticket-dropdown-label");
  elements.ticketDropdownMenu = document.getElementById("ticket-dropdown-menu");
  elements.ticketDropdownList = document.getElementById("ticket-dropdown-list");

  // Last unlogged day
  elements.lastUnloggedDay = document.getElementById("last-unlogged-day");

  // Overview page
  elements.overviewBtn = document.getElementById("overview-btn");
  elements.overviewBackBtn = document.getElementById("overview-back-btn");
  elements.overviewPrevMonth = document.getElementById("overview-prev-month");
  elements.overviewNextMonth = document.getElementById("overview-next-month");
  elements.overviewReloadBtn = document.getElementById("overview-reload-btn");
  elements.overviewMonthLabel = document.getElementById("overview-month-label");
  elements.overviewCalendar = document.getElementById("overview-calendar");
  elements.overviewSummary = document.getElementById("overview-summary");
  elements.overviewHoursSummary = document.getElementById("overview-hours-summary");
  elements.overviewStatus = document.getElementById("overview-status");

  // Auto-advance & presets
  elements.autoAdvance = document.getElementById("auto-advance");
  elements.rememberTicket = document.getElementById("remember-ticket");
  elements.presetDescriptions = document.getElementById("preset-descriptions");
  elements.saveDescPreset = document.getElementById("save-desc-preset");

  // Duration/End time toggle
  elements.endTimeContainer = document.getElementById("end-time-container");
  elements.durationInputContainer = document.getElementById("duration-input-container");
  elements.durationHours = document.getElementById("duration-hours");
  elements.durationMinutes = document.getElementById("duration-minutes");
  elements.toggleInputMode = document.getElementById("toggle-input-mode");
  elements.durationLabel = document.getElementById("duration-label");

  // Collapsible time chip
  elements.timeChip = document.getElementById("time-chip");
  elements.timeChipText = document.getElementById("time-chip-text");
  elements.timeEditor = document.getElementById("time-editor");

  // Wiggle settings
  elements.wiggleEnabled = document.getElementById("wiggle-enabled");
  elements.wiggleValue = document.getElementById("wiggle-value");
  elements.wiggleInputGroup = document.querySelector(".wiggle-input-group");

  // AI-suggested description (local Ollama)
  elements.aiSuggestEnabled = document.getElementById("ai-suggest-enabled");
  elements.aiModel = document.getElementById("ai-model");
  elements.aiSuggestInputGroup = document.getElementById("ai-suggest-input-group");
  elements.aiSuggestBtn = document.getElementById("ai-suggest-btn");
  elements.gitRepoIndicator = document.getElementById("git-repo-indicator");
  elements.gitRepoIndicatorText = document.getElementById("git-repo-indicator-text");
  elements.gitRepoQuickbind = document.getElementById("git-repo-quickbind");
  elements.gitRepoQuickpick = document.getElementById("git-repo-quickpick");
  elements.gitRepoNewpathRow = document.getElementById("git-repo-newpath-row");
  elements.gitRepoNewpathInput = document.getElementById("git-repo-newpath-input");
  elements.gitRepoNewpathConfirm = document.getElementById("git-repo-newpath-confirm");

  // Git repo bindings (per exact ticket), used to pull the day's commits
  // into the AI suggestion prompt
  elements.gitRepoList = document.getElementById("git-repo-list");

  // Set default date to today
  elements.workDate.value = new Date().toISOString().split("T")[0];
  updateDateLabel();

  // Set default times
  elements.startTime.value = DEFAULT_START_TIME;
  elements.endTime.value = DEFAULT_END_TIME;

  setupEventListeners();
}

function setupEventListeners() {
  // Stir the aurora on any click anywhere in the popup (capture phase so it
  // still fires even through handlers that call stopPropagation elsewhere).
  document.addEventListener("click", stirAurora, true);

  // Login / Refresh
  elements.loginBtn.addEventListener("click", handleLogin);
  elements.logoutBtn.addEventListener("click", handleLogout);
  elements.refreshBtn.addEventListener("click", handleRefresh);

  // Settings sheet
  elements.settingsBtn.addEventListener("click", () => {
    const open = elements.settingsSheet.style.display === "none";
    elements.settingsSheet.style.display = open ? "block" : "none";
  });
  elements.settingsClose.addEventListener("click", () => {
    elements.settingsSheet.style.display = "none";
  });

  // Daily hours
  elements.dailyHours.addEventListener("change", async () => {
    let value = parseInt(elements.dailyHours.value) || 8;
    // Enforce bounds (1-24 hours)
    value = Math.max(1, Math.min(24, value));
    elements.dailyHours.value = value;
    dailyHoursTarget = value;
    await browser.storage.local.set({ dailyHours: dailyHoursTarget });
    updateHoursDisplay();
  });

  // Date change - reload worklogs for selected date
  elements.workDate.addEventListener("change", () => {
    updateDateLabel();
    scheduleWorklogLoad(elements.workDate.value);
  });

  // Ticket dropdown
  elements.ticketDropdownBtn.addEventListener("click", toggleTicketDropdown);
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".ticket-dropdown")) closeTicketDropdown();
  });

  // Search
  elements.searchBtn.addEventListener("click", searchTickets);
  elements.ticketSearch.addEventListener("keypress", (e) => {
    if (e.key === "Enter") searchTickets();
  });

  // Worklog
  elements.clearTicket.addEventListener("click", clearSelectedTicket);
  // Cmd/Ctrl+Enter in the description logs the work (zero-mouse path)
  elements.worklogDesc.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      submitWorklog();
    }
  });
  elements.startTime.addEventListener("change", () => {
    if (inputMode === "endTime") {
      updateDuration();
    } else {
      // In duration mode, keep duration fixed and update end time
      syncEndTimeFromDurationInputs();
      updateDurationBadgeDisplay();
    }
  });
  elements.endTime.addEventListener("change", updateDuration);
  elements.submitWorklog.addEventListener("click", submitWorklog);

  // Collapsible time editor
  elements.timeChip.addEventListener("click", () => {
    const open = elements.timeEditor.style.display === "none";
    elements.timeEditor.style.display = open ? "block" : "none";
    elements.timeChip.classList.toggle("open", open);
  });

  // Duration input mode toggle
  elements.toggleInputMode.addEventListener("click", toggleInputMode);
  elements.durationHours.addEventListener("change", updateDurationFromInputs);
  elements.durationMinutes.addEventListener("change", updateDurationFromInputs);
  elements.durationHours.addEventListener("input", updateDurationFromInputs);
  elements.durationMinutes.addEventListener("input", updateDurationFromInputs);

  // Date navigation
  elements.prevDay.addEventListener("click", () => changeDate(-1));
  elements.nextDay.addEventListener("click", () => changeDate(1));

  // Click on worklog status to force refresh
  elements.worklogLoadStatus.addEventListener("click", () => {
    scheduleWorklogLoad(elements.workDate.value, true);
  });

  // Pin ticket
  elements.pinTicket.addEventListener("click", togglePinTicket);

  // Last unlogged day
  elements.lastUnloggedDay.addEventListener("click", jumpToLastUnloggedDay);

  // Auto-advance preference
  elements.autoAdvance.addEventListener("change", async () => {
    await browser.storage.local.set({ autoAdvance: elements.autoAdvance.checked });
  });

  // Remember-last-ticket preference
  elements.rememberTicket.addEventListener("change", async () => {
    await browser.storage.local.set({ rememberTicket: elements.rememberTicket.checked });
  });

  // Wiggle settings (persisted so they survive reopening the popup)
  elements.wiggleEnabled.addEventListener("change", async () => {
    wiggleEnabled = elements.wiggleEnabled.checked;
    elements.wiggleInputGroup.style.display = wiggleEnabled ? "flex" : "none";
    await browser.storage.local.set({ wiggleEnabled });
    updateDuration();
  });

  elements.wiggleValue.addEventListener("change", async () => {
    wiggleMaxMinutes = Math.max(1, Math.min(30, parseInt(elements.wiggleValue.value) || 10));
    elements.wiggleValue.value = wiggleMaxMinutes;
    await browser.storage.local.set({ wiggleValue: wiggleMaxMinutes });
    updateDuration();
  });

  // Save description preset
  elements.saveDescPreset.addEventListener("click", saveDescriptionPreset);

  // AI-suggested description settings (persisted so they survive reopening)
  elements.aiSuggestEnabled.addEventListener("change", async () => {
    const enabled = elements.aiSuggestEnabled.checked;
    elements.aiSuggestInputGroup.style.display = enabled ? "flex" : "none";
    elements.aiSuggestBtn.style.display = enabled && selectedTicket ? "inline-flex" : "none";
    updateGitRepoIndicator();
    await browser.storage.local.set({ aiSuggestEnabled: enabled });
  });

  elements.aiModel.addEventListener("change", async () => {
    const model = sanitizeString(elements.aiModel.value.trim(), 100) || "gemma4:latest";
    elements.aiModel.value = model;
    await browser.storage.local.set({ aiModel: model });
  });

  elements.aiSuggestBtn.addEventListener("click", generateAiSuggestion);

  // Git repo bindings (per exact ticket) — inline quick-bind under the
  // selected ticket, not a form in settings; see updateGitRepoIndicator.
  elements.gitRepoQuickpick.addEventListener("change", handleGitRepoQuickpickChange);
  elements.gitRepoNewpathConfirm.addEventListener("click", confirmGitRepoNewPath);
  elements.gitRepoNewpathInput.addEventListener("keydown", e => {
    if (e.key === "Enter") { e.preventDefault(); confirmGitRepoNewPath(); }
  });

  // Overview mode
  elements.overviewBtn.addEventListener("click", showOverviewPage);
  elements.overviewBackBtn.addEventListener("click", showDailyPage);
  elements.overviewPrevMonth.addEventListener("click", () => navigateOverviewMonth(-1));
  elements.overviewNextMonth.addEventListener("click", () => navigateOverviewMonth(1));
  elements.overviewReloadBtn.addEventListener("click", () => {
    overviewDayStats = {};
    loadMonthOverview(overviewYear, overviewMonth, true);
  });

  // Load saved input mode preference
  loadInputModePreference();
}

async function loadInputModePreference() {
  const data = await browser.storage.local.get(["inputMode"]);
  if (data.inputMode === "duration") {
    inputMode = "duration";
    applyInputMode();
  }
}

function toggleInputMode() {
  inputMode = inputMode === "endTime" ? "duration" : "endTime";
  browser.storage.local.set({ inputMode });
  applyInputMode();
}

function applyInputMode() {
  if (inputMode === "duration") {
    elements.endTimeContainer.style.display = "none";
    elements.durationInputContainer.style.display = "block";
    elements.durationLabel.textContent = "End";
    // Sync duration inputs from current end time calculation
    syncDurationInputsFromEndTime();
  } else {
    elements.endTimeContainer.style.display = "block";
    elements.durationInputContainer.style.display = "none";
    elements.durationLabel.textContent = "Duration";
    // Sync end time from duration inputs
    syncEndTimeFromDurationInputs();
  }
  // Update badge display
  updateDurationBadgeDisplay();
}

function syncDurationInputsFromEndTime() {
  const minutes = calculateDurationMinutes();
  if (minutes > 0) {
    elements.durationHours.value = Math.floor(minutes / 60);
    elements.durationMinutes.value = minutes % 60;
  }
}

function syncEndTimeFromDurationInputs() {
  const hours = parseInt(elements.durationHours.value) || 0;
  const mins = parseInt(elements.durationMinutes.value) || 0;
  const totalMinutes = hours * 60 + mins;

  const start = elements.startTime.value;
  if (start) {
    const [startH, startM] = start.split(":").map(Number);
    const startMinutes = startH * 60 + startM;
    let endMinutes = startMinutes + totalMinutes;

    // Cap at 23:59 to prevent invalid times
    if (endMinutes >= 24 * 60) {
      endMinutes = 23 * 60 + 59;
    }

    const endH = Math.floor(endMinutes / 60);
    const endM = endMinutes % 60;
    elements.endTime.value = `${String(endH).padStart(2, "0")}:${String(endM).padStart(2, "0")}`;
  }
}

function updateDurationFromInputs() {
  let hours = parseInt(elements.durationHours.value) || 0;
  let mins = parseInt(elements.durationMinutes.value) || 0;

  // Clamp values
  hours = Math.max(0, Math.min(24, hours));
  mins = Math.max(0, Math.min(59, mins));

  // Update input fields if clamped (on blur will enforce this)
  if (parseInt(elements.durationHours.value) !== hours) {
    elements.durationHours.value = hours;
  }
  if (parseInt(elements.durationMinutes.value) !== mins) {
    elements.durationMinutes.value = mins;
  }

  const totalMinutes = hours * 60 + mins;

  if (totalMinutes > 0 && totalMinutes <= MAX_WORKLOG_HOURS * 60) {
    // Update end time based on duration
    syncEndTimeFromDurationInputs();
    // Show end time in the badge when in duration mode
    updateDurationBadgeDisplay();
  } else if (totalMinutes === 0) {
    elements.durationDisplay.textContent = "0h 0m";
  } else {
    elements.durationDisplay.textContent = "Invalid";
  }
}

function updateDurationBadgeDisplay() {
  if (inputMode === "duration") {
    // Show end time when in duration mode
    const end = elements.endTime.value;
    if (end) {
      elements.durationDisplay.textContent = `→ ${end}`;
    }
  } else {
    // Show duration when in end time mode
    const duration = calculateDurationMinutes();
    if (duration > 0) {
      elements.durationDisplay.textContent = formatMinutes(duration);
    } else {
      elements.durationDisplay.textContent = "Invalid";
    }
  }
  updateTimeChip();
}

// Keep the collapsed chip in sync with the current start/end/duration.
// When wiggle is on, the logged span is randomised at submit, so the chip
// marks the planned duration as approximate (~) to signal it will drift.
function updateTimeChip() {
  if (!elements.timeChipText) return;
  const start = elements.startTime.value || "--:--";
  const end = elements.endTime.value || "--:--";
  const duration = calculateDurationMinutes();
  const durText = duration > 0
    ? `${wiggleEnabled ? "~" : ""}${formatMinutes(duration)}`
    : "—";
  const wiggleTag = wiggleEnabled ? " · wiggle" : "";
  elements.timeChipText.textContent = `${start} → ${end} · ${durText}${wiggleTag}`;
}

// Several fixed pivot regions, each its own oval orbit (center, distinct
// x/y radii so it's an ellipse not a circle, a tilt, and its own running
// phase) — generated once per popup session, not from click position. Every
// stir randomly picks one of these and advances ITS phase, so the pivot
// wanders unpredictably between several distinct paths instead of repeating
// one ellipse or jumping to wherever you happened to click. Centers/radii
// are chosen to stay well clear of the edges (see clampPct below combined
// with the wrap's own generous overscan), so the aurora is always
// guaranteed to fully cover the UI no matter which pivot or phase is active.
const AURORA_PIVOT_COUNT = 4;
const auroraPivots = Array.from({ length: AURORA_PIVOT_COUNT }, () => ({
  centerX: 30 + Math.random() * 40, // 30-70%
  centerY: 30 + Math.random() * 40, // 30-70%
  radiusX: 8 + Math.random() * 14,  // 8-22%
  radiusY: 5 + Math.random() * 10,  // 5-15% — distinct range from radiusX, so it's an oval
  tilt: Math.random() * 360,        // degrees, fixed orientation of this pivot's ellipse
  phase: Math.random() * 360        // each pivot remembers its own progress independently
}));

// Aurora motion — impulse + decay, not target-chasing.
//
// Each input adds ANGULAR VELOCITY rather than retargeting a CSS transition.
// Retargeting was the source of the snappy feel: a transition restarted
// mid-flight begins a fresh ease-out from wherever it is, so every click
// injected a discontinuity in velocity. Adding an impulse keeps velocity
// continuous, so rapid clicks read as one accelerating sweep instead of
// several fights over a target — and nothing is ever swallowed the way a
// debounce window would swallow it.
//
// A rAF loop owns --stir-angle while there is energy, then stops entirely
// (no idle loop). Once things go quiet, a spring carries the aurora to a new
// resting orientation; any input cancels that and takes over, because both
// live in the same loop and the same state.
const AURORA = {
  // Input adds THRUST, not velocity. Thrust decays fast, so velocity ramps up
  // over ~0.17s instead of jumping in one frame — that jump was the sudden,
  // too-hard first impact. Velocity damping then eases it back out. Ease in
  // and ease out both fall out of the physics; no curve to author.
  kickMin: 900,            // deg/s^2
  kickMax: 1400,
  thrustDamping: 0.01,     // share of thrust surviving one second (short push)
  velocityDamping: 0.10,   // share of angular velocity surviving one second
  maxVelocity: 400,        // deg/s ceiling so spamming spins, never blurs
  energyTau: 0.9,          // seconds for input energy to fall to 1/e
  energyPerInput: 0.45,
  kickScaleBase: 0.6,      // first click still lands at 60% — not a weak tap
  sameDirectionBias: 0.78, // keep flowing rather than fighting on fast input
  idleEnergy: 0.02,
  idleVelocity: 4,         // deg/s below which motion is imperceptible
  idleThrust: 8,           // deg/s^2 below which the push is spent
  quietMs: 700,            // stillness before the settle drift begins
  settleStiffness: 5.5,
  settleDamping: 0.02,
  settleMin: 25,
  settleMax: 50,
  maxFrame: 0.05           // clamp dt so a throttled tab cannot lurch
};

let auroraAngle = 0;
let auroraAngVel = 0;
let auroraThrust = 0;
let auroraEnergy = 0;
let auroraSettleTarget = null;
let auroraRaf = null;
let auroraLastFrame = 0;
let auroraQuietTimer = null;

function auroraReducedMotion() {
  return window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

// Pivot moves only between gestures, never mid-flight. Sliding the pivot while
// rotating was what made the old version twist unpredictably.
function placeAuroraPivot(wrap) {
  const pivot = auroraPivots[Math.floor(Math.random() * auroraPivots.length)];
  pivot.phase = (pivot.phase + 40 + Math.random() * 70) % 360;
  const rad = (pivot.phase * Math.PI) / 180;
  const tiltRad = (pivot.tilt * Math.PI) / 180;
  const ux = pivot.radiusX * Math.cos(rad);
  const uy = pivot.radiusY * Math.sin(rad);
  const xPct = pivot.centerX + (ux * Math.cos(tiltRad) - uy * Math.sin(tiltRad));
  const yPct = pivot.centerY + (ux * Math.sin(tiltRad) + uy * Math.cos(tiltRad));
  wrap.style.setProperty("--stir-x", `${xPct.toFixed(1)}%`);
  wrap.style.setProperty("--stir-y", `${yPct.toFixed(1)}%`);
}

function auroraFrame(now) {
  const wrap = document.getElementById("aurora-wrap");
  if (!wrap) { auroraRaf = null; return; }

  const dt = Math.min((now - auroraLastFrame) / 1000, AURORA.maxFrame);
  auroraLastFrame = now;

  if (auroraSettleTarget !== null) {
    // Critically-damped pull toward the new resting orientation. Same loop as
    // the impulse path, so an input mid-settle simply adds thrust instead of
    // needing to cancel an in-flight CSS transition. A spring starts from rest
    // and decelerates into place, so this eases in and out too.
    auroraAngVel += (auroraSettleTarget - auroraAngle) * AURORA.settleStiffness * dt;
    auroraAngVel *= Math.pow(AURORA.settleDamping, dt);
  } else {
    // Ease in: thrust accelerates the rotation while it lasts.
    auroraAngVel += auroraThrust * dt;
    auroraThrust *= Math.pow(AURORA.thrustDamping, dt);
    // Ease out: whatever speed was reached bleeds away.
    auroraAngVel *= Math.pow(AURORA.velocityDamping, dt);
    auroraAngVel = Math.max(-AURORA.maxVelocity, Math.min(AURORA.maxVelocity, auroraAngVel));
  }

  auroraAngle += auroraAngVel * dt;
  auroraEnergy *= Math.exp(-dt / AURORA.energyTau);
  wrap.style.setProperty("--stir-angle", `${auroraAngle.toFixed(2)}deg`);

  const settling = auroraSettleTarget !== null;
  const arrived = settling && Math.abs(auroraSettleTarget - auroraAngle) < 0.3
                           && Math.abs(auroraAngVel) < AURORA.idleVelocity;
  const spent = !settling && auroraEnergy < AURORA.idleEnergy
                          && Math.abs(auroraAngVel) < AURORA.idleVelocity
                          && Math.abs(auroraThrust) < AURORA.idleThrust;

  if (arrived) {
    auroraSettleTarget = null;
    auroraAngVel = 0;
    auroraThrust = 0;
    auroraRaf = null;
    return;
  }

  if (spent) {
    auroraAngVel = 0;
    auroraThrust = 0;
    auroraRaf = null;
    scheduleAuroraSettle();   // quiet window starts once motion has stopped
    return;
  }

  auroraRaf = requestAnimationFrame(auroraFrame);
}

function startAuroraLoop() {
  if (auroraRaf !== null) return;
  auroraLastFrame = performance.now();
  auroraRaf = requestAnimationFrame(auroraFrame);
}

// After everything has been still for quietMs, drift to a new resting
// orientation. This is the "random rotate once input stops" — deliberately
// separate from the input response so it can never fight one.
function scheduleAuroraSettle() {
  clearTimeout(auroraQuietTimer);
  auroraQuietTimer = setTimeout(() => {
    if (auroraEnergy >= AURORA.idleEnergy || auroraReducedMotion()) return;
    const sign = Math.random() < 0.5 ? 1 : -1;
    const sweep = AURORA.settleMin + Math.random() * (AURORA.settleMax - AURORA.settleMin);
    auroraSettleTarget = auroraAngle + sign * sweep;
    startAuroraLoop();
  }, AURORA.quietMs);
}

// Stir the aurora like touching water: every click anywhere in the popup
// (attached once, capture phase in setupEventListeners, so it still fires
// through handlers that call stopPropagation) adds an impulse.
function stirAurora() {
  const wrap = document.getElementById("aurora-wrap");
  if (!wrap) return;

  // Reduced motion: no stir at all, rather than snapping a big rotation into
  // place with nothing to smooth it.
  if (auroraReducedMotion()) return;

  clearTimeout(auroraQuietTimer);

  // A fresh gesture — everything has come to rest — is the only moment the
  // pivot may move, and it takes over from any settle in progress.
  const freshGesture = auroraEnergy < AURORA.idleEnergy && auroraSettleTarget === null;
  if (freshGesture) placeAuroraPivot(wrap);
  auroraSettleTarget = null;

  auroraEnergy = Math.min(1, auroraEnergy + AURORA.energyPerInput);

  // Follow the current direction while genuinely moving, so fast repeat input
  // builds a flowing sweep instead of cancelling itself out.
  const moving = Math.abs(auroraAngVel) > AURORA.idleVelocity;
  const sign = moving
    ? (Math.random() < AURORA.sameDirectionBias ? Math.sign(auroraAngVel) : -Math.sign(auroraAngVel))
    : (Math.random() < 0.5 ? 1 : -1);

  // Thrust, not velocity: the rotation accelerates into the move rather than
  // starting at full speed. Scaled by accumulated energy, so a slow click gets
  // a full distinct swing and fast clicks build on each other.
  const kick = AURORA.kickMin + Math.random() * (AURORA.kickMax - AURORA.kickMin);
  auroraThrust += sign * kick * (AURORA.kickScaleBase + (1 - AURORA.kickScaleBase) * auroraEnergy);

  startAuroraLoop();

  // Brief "catching the light" flash — the only part still driven by CSS.
  wrap.classList.remove("aurora-stir");
  void wrap.offsetWidth; // force reflow so re-adding the class restarts it
  wrap.classList.add("aurora-stir");
  wrap.addEventListener("animationend", () => wrap.classList.remove("aurora-stir"), { once: true });
}

function changeDate(days) {
  const current = new Date(elements.workDate.value);
  current.setDate(current.getDate() + days);
  elements.workDate.value = current.toISOString().split("T")[0];
  updateDateLabel();
  scheduleWorklogLoad(elements.workDate.value);
}

// Debounced worklog loading - clears display immediately, loads after 100ms delay
function scheduleWorklogLoad(date, forceRefresh = false) {
  // Clear any pending load
  if (dateChangeTimeout) {
    clearTimeout(dateChangeTimeout);
    dateChangeTimeout = null;
  }

  // Increment request ID to invalidate any in-flight requests
  const requestId = ++currentRequestId;

  // Clear display immediately to prevent stale data. hoursPending keeps the
  // NUMBER from following this zero: it is a placeholder until the load lands,
  // and following it is what made browsing dates bounce value -> 0 -> value.
  hoursPending = true;
  loggedMinutesToday = 0;
  loggedWorklogs = [];
  updateHoursDisplay();
  hideWorklogLoadStatus();

  // Meeting cards belong to the old date and carry its times — logging them
  // after a date change would write yesterday's meetings onto today. Passing
  // the date lets the calendar keep cards on a same-date reload, so the
  // just-logged marks survive the refresh that follows logging.
  clearMeetings(date);

  // Schedule the actual load after 100ms
  dateChangeTimeout = setTimeout(() => {
    dateChangeTimeout = null;
    // Only proceed if this is still the current request
    if (requestId === currentRequestId) {
      loadWorklogsForDate(date, forceRefresh, requestId);
    }
  }, 100);
}

function updateDateLabel() {
  const today = new Date().toISOString().split("T")[0];
  const selected = elements.workDate.value;

  if (selected === today) {
    elements.dateLabel.textContent = "Today";
  } else {
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    const yesterdayStr = yesterday.toISOString().split("T")[0];

    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const tomorrowStr = tomorrow.toISOString().split("T")[0];

    if (selected === yesterdayStr) {
      elements.dateLabel.textContent = "Yesterday";
    } else if (selected === tomorrowStr) {
      elements.dateLabel.textContent = "Tomorrow";
    } else {
      const date = new Date(selected);
      const options = { weekday: 'short', month: 'short', day: 'numeric' };
      elements.dateLabel.textContent = date.toLocaleDateString('en-US', options);
    }
  }
}

async function checkLoginStatus() {
  const data = await browser.storage.local.get([
    "jiraDomain",
    "jiraEmail",
    "jiraToken",
    "dailyHours",
    "autoAdvance",
    "wiggleEnabled",
    "wiggleValue",
    "rememberTicket",
    "lastTicket",
    "aiSuggestEnabled",
    "aiModel"
  ]);

  if (data.jiraDomain && data.jiraEmail && data.jiraToken) {
    // Already logged in, show main page
    dailyHoursTarget = data.dailyHours || 8;
    elements.dailyHours.value = dailyHoursTarget;
    elements.autoAdvance.checked = data.autoAdvance || false;

    // Restore wiggle preference (persisted across popup sessions)
    wiggleEnabled = data.wiggleEnabled || false;
    wiggleMaxMinutes = data.wiggleValue || 10;
    elements.wiggleEnabled.checked = wiggleEnabled;
    elements.wiggleValue.value = wiggleMaxMinutes;
    elements.wiggleInputGroup.style.display = wiggleEnabled ? "flex" : "none";

    // Restore AI-suggest preference. The button's own visibility (only
    // relevant once a ticket is selected) is handled in selectTicket, called
    // just below — so this must run first.
    elements.aiSuggestEnabled.checked = data.aiSuggestEnabled || false;
    elements.aiModel.value = data.aiModel || "gemma4:latest";
    elements.aiSuggestInputGroup.style.display = elements.aiSuggestEnabled.checked ? "flex" : "none";

    // Memory mode: default on. Restore whichever ticket was last selected
    // immediately, independent of the day's worklog load (which can be slow
    // or fail) — the point is to never make you re-pick a ticket you were
    // already working from. autoSelectDefaultTicket() (recent/pinned
    // fallback) is a no-op once a ticket is already selected here.
    const rememberTicket = data.rememberTicket !== false; // default true
    elements.rememberTicket.checked = rememberTicket;
    if (rememberTicket && data.lastTicket && data.lastTicket.key) {
      selectTicket(data.lastTicket.key, data.lastTicket.summary || "");
    }

    showMainPage();
    loadTodayWorklogs();
  } else {
    // Show login page
    showLoginPage();
  }
}

function showLoginPage() {
  elements.loginPage.style.display = "block";
  elements.mainPage.style.display = "none";
}

function showMainPage() {
  elements.loginPage.style.display = "none";
  elements.mainPage.style.display = "block";
  renderTicketDropdown();
  renderDescriptionPresets();
  renderGitRepoList();

  // Context seam: the calendar UI reads current state through these rather than
  // reaching into popup globals, so either side can be reworked alone.
  initCalendarUI({
    getDate: () => elements.workDate.value,
    getTicket: () => selectedTicket,
    showStatus,
    showLoading,
    onLogged: async date => {
      await markJiraMutated();
      scheduleWorklogLoad(date, true);
    },
    onMeetingsLoaded: fitFormAroundMeetings
  });
}

// Hard ceiling on the login round-trip. The background fetch has its own 30s
// abort, but nothing bounded the message round-trip itself: if the background
// page is dead or never loaded, sendMessage can hang forever and the button
// sits on "Connecting..." with nothing reported. Comfortably longer than the
// fetch timeout so a real HTTP failure still produces the specific message.
const LOGIN_TIMEOUT_MS = 35000;

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    })
  ]);
}

function showLoginError(message) {
  // Always mirror to the console: the visible string is truncated for the UI,
  // and whoever has to debug this needs the untruncated version.
  console.error("[login]", message);
  elements.loginError.textContent = message;
}

async function handleLogin() {
  const domain = normalizeDomain(elements.jiraDomain.value.trim());
  const email = sanitizeString(elements.jiraEmail.value.trim(), MAX_EMAIL_LENGTH);
  const token = sanitizeString(elements.jiraToken.value.trim(), MAX_TOKEN_LENGTH);

  // Validate inputs
  if (!domain || !email || !token) {
    elements.loginError.textContent = "Please fill in all fields";
    return;
  }

  if (!isValidDomain(domain)) {
    elements.loginError.textContent = "Invalid domain format";
    return;
  }

  if (!isValidEmail(email)) {
    elements.loginError.textContent = "Invalid email format";
    return;
  }

  if (token.length < 10) {
    elements.loginError.textContent = "API token seems too short";
    return;
  }

  elements.loginBtn.disabled = true;
  elements.loginBtn.textContent = "Connecting...";
  elements.loginError.textContent = "";

  let response;
  try {
    // Save credentials first so background script can use them
    await browser.storage.local.set({
      jiraDomain: domain,
      jiraEmail: email,
      jiraToken: token
    });

    // Test connection using background script
    response = await withTimeout(
      jiraFetch(`https://${domain}/rest/api/3/myself`),
      LOGIN_TIMEOUT_MS,
      "Jira did not respond in time. Check the domain and your network, then try again."
    );
  } catch (err) {
    await browser.storage.local.remove(["jiraDomain", "jiraEmail", "jiraToken"]);
    const detail = sanitizeString((err && err.message) || String(err), 160);
    // "Could not establish connection" means the background script is not
    // running — a reload fixes it, and saying so beats a bare error string.
    showLoginError(/establish connection|receiving end/i.test(detail)
      ? `${detail} — reload the extension and try again.`
      : detail);
    return;
  } finally {
    // In a finally so no later throw can strand the button on "Connecting...".
    elements.loginBtn.disabled = false;
    elements.loginBtn.textContent = "Connect";
  }

  if (!response.ok) {
    await browser.storage.local.remove(["jiraDomain", "jiraEmail", "jiraToken"]);
    const byStatus = {
      401: "Invalid email or API token",
      403: "Access denied. Check permissions.",
      404: "Domain not found. Check your Jira URL.",
      429: "Rate limited by Jira. Wait a moment and try again."
    };
    showLoginError(byStatus[response.status] || `Connection failed (${response.status})`);
    return;
  }

  // Rendering runs outside the credential-clearing paths above: the login
  // itself succeeded, so a UI failure here must not discard working
  // credentials or masquerade as an auth error.
  try {
    showMainPage();
    loadTodayWorklogs();
  } catch (err) {
    console.error("[login] signed in but the main view failed to start", err);
    showLoginError(
      `Signed in, but the app failed to start: ${sanitizeString((err && err.message) || String(err), 120)}`
    );
  }
}

async function handleLogout() {
  // Cancel any pending requests
  if (dateChangeTimeout) {
    clearTimeout(dateChangeTimeout);
    dateChangeTimeout = null;
  }
  currentRequestId++; // Invalidate any in-flight requests

  await browser.storage.local.remove(["jiraDomain", "jiraEmail", "jiraToken"]);
  await clearWorklogCache();
  elements.jiraDomain.value = "";
  elements.jiraEmail.value = "";
  elements.jiraToken.value = "";
  hoursPending = false;
  dampedHours.set(0);
  loggedMinutesToday = 0;
  loggedWorklogs = [];
  selectedTicket = null;
  elements.worklogSection.style.display = "none";
  elements.searchResults.innerHTML = "";
  elements.worklogList.innerHTML = "";
  hideWorklogLoadStatus();
  updateHoursDisplay();
  showLoginPage();
}

async function handleRefresh() {
  elements.refreshBtn.disabled = true;

  // Clear all cached worklog data
  await clearWorklogCache();

  // Reset current state
  hoursPending = false;
  loggedMinutesToday = 0;
  loggedWorklogs = [];
  updateHoursDisplay();

  // Reload worklogs for the current date (force refresh)
  scheduleWorklogLoad(elements.workDate.value, true);

  // Re-render ticket dropdown (in case storage changed externally)
  renderTicketDropdown();

  elements.refreshBtn.disabled = false;
}

function normalizeDomain(domain) {
  if (!domain || typeof domain !== "string") return "";
  domain = domain.replace(/^https?:\/\//, "");
  domain = domain.replace(/\/+$/, "");
  // Remove any path components
  domain = domain.split("/")[0];
  if (!domain.includes(".")) {
    domain = domain + ".atlassian.net";
  }
  return domain.slice(0, MAX_DOMAIN_LENGTH);
}

// Input validation helpers
function isValidEmail(email) {
  if (!email || typeof email !== "string") return false;
  if (email.length > MAX_EMAIL_LENGTH) return false;
  // Basic email validation
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function isValidDomain(domain) {
  if (!domain || typeof domain !== "string") return false;
  if (domain.length > MAX_DOMAIN_LENGTH) return false;
  // Check for valid domain characters
  return /^[a-zA-Z0-9][a-zA-Z0-9.-]*\.[a-zA-Z]{2,}$/.test(domain);
}

function isValidTicketKey(key) {
  if (!key || typeof key !== "string") return false;
  // Jira ticket format: PROJECT-123
  return /^[A-Z][A-Z0-9]+-\d+$/i.test(key) && key.length <= 50;
}

function isValidDate(dateStr) {
  if (!dateStr || typeof dateStr !== "string") return false;
  // Check format YYYY-MM-DD
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const date = new Date(dateStr);
  return !isNaN(date.getTime());
}

function isValidTime(timeStr) {
  if (!timeStr || typeof timeStr !== "string") return false;
  // Check format HH:MM
  return /^([01]?\d|2[0-3]):[0-5]\d$/.test(timeStr);
}

function sanitizeString(str, maxLength = 1000) {
  if (str == null) return "";
  return String(str).slice(0, maxLength);
}

// With wiggle on, each entry can shave up to 2*wiggle minutes, so a full day
// lands up to 2*wiggle*entries short of target. Treat the day as met within
// that margin (the accepted margin) so "Done" and auto-advance still fire.
function targetToleranceMinutes(entryCount) {
  if (!wiggleEnabled) return 0;
  return 2 * wiggleMaxMinutes * Math.max(1, entryCount);
}

// The logged total is damped rather than snapped.
//
// Browsing dates zeroes the total while the next day loads, so the readout was
// jumping value -> 0 -> value on every step. Two changes: while a load is in
// flight the display HOLDS its last value instead of following the reset
// (hoursPending), and when a real value does arrive the number eases toward it
// instead of cutting. The bar and the aurora fill ride the same eased value,
// so they stop flickering together.
let hoursPending = false;      // a load is in flight; the zero is not real
const dampedHours = createDamped(minutes => renderHours(minutes));
const dampedMonthLogged = createDamped(minutes => {
  elements.monthLogged.textContent = formatMinutes(Math.round(minutes));
});
// Sign lives in the renderer, so nothing else writes this element — two
// writers on one node is how an eased value ends up flickering against a
// snapped one.
const dampedMonthLeft = createDamped(minutes => {
  const rounded = Math.round(minutes);
  elements.monthLeft.textContent = rounded >= 0
    ? formatMinutes(rounded)
    : `+${formatMinutes(Math.abs(rounded))}`;
});

/** Everything derived from the total, drawn at an arbitrary (eased) value. */
function renderHours(minutes) {
  const targetMinutes = dailyHoursTarget * 60;
  const rounded = Math.round(minutes);

  elements.loggedHours.textContent = formatMinutes(rounded);

  const remaining = targetMinutes - rounded;
  const tolerance = targetToleranceMinutes(loggedWorklogs.length);
  const metWithinMargin = rounded >= targetMinutes - tolerance;

  if (remaining <= 0) {
    elements.remainingHours.textContent = `+${formatMinutes(Math.abs(remaining))}`;
    elements.remainingHours.style.color = "#57e2b0";
  } else if (metWithinMargin) {
    elements.remainingHours.textContent = `${formatMinutes(remaining)} ✓`;
    elements.remainingHours.style.color = "#57e2b0";
  } else {
    elements.remainingHours.textContent = formatMinutes(remaining);
    elements.remainingHours.style.color = "";
  }

  if (elements.targetBarFill) {
    const pct = targetMinutes > 0
      ? Math.max(0, Math.min(100, (minutes / targetMinutes) * 100))
      : 0;
    elements.targetBarFill.style.width = `${pct}%`;
    elements.targetBarFill.classList.toggle("met", metWithinMargin);
  }

  // Aurora intensity rides the eased value too, so it breathes with the number
  // rather than stepping.
  const auroraFill = targetMinutes > 0
    ? Math.max(0, Math.min(1.2, minutes / targetMinutes))
    : 0;
  document.documentElement.style.setProperty("--aurora-fill", auroraFill.toFixed(3));
}

/** Call after the total settles to a known value. */
function settleHours() {
  hoursPending = false;
  dampedHours.release(loggedMinutesToday);
  updateHoursDisplay();
}

function updateHoursDisplay() {
  const targetMinutes = dailyHoursTarget * 60;

  // While a load is in flight the zeroed total is a placeholder, not a fact —
  // holding the last value is what stops the bounce when browsing dates.
  if (hoursPending) {
    dampedHours.hold();
  } else {
    dampedHours.to(loggedMinutesToday);
  }

  const remaining = targetMinutes - loggedMinutesToday;
  const tolerance = targetToleranceMinutes(loggedWorklogs.length);
  const metWithinMargin = loggedMinutesToday >= targetMinutes - tolerance;

  void remaining; void metWithinMargin; // drawn by renderHours from the eased value

  // Update monthly summary from cache
  updateMonthSummary();

  // Render worklog list
  if (loggedWorklogs.length === 0) {
    elements.worklogList.innerHTML = "";
  } else {
    elements.worklogList.innerHTML = loggedWorklogs
      .map((log, idx) => {
        const startTime = log.started ? log.started.substring(11, 16) : "";
        const endTime = getWorklogEndTime(log.started, log.minutes);
        const timeRange = startTime && endTime ? `${startTime}–${endTime}` : startTime;
        return `
        <div class="worklog-entry" data-index="${idx}">
          <span class="worklog-ticket">${escapeHtml(log.ticketKey || "")}</span>
          <span class="worklog-time">${timeRange}</span>
          <span class="worklog-comment">${log.comment ? escapeHtml(log.comment) : "-"}</span>
          <span class="worklog-duration">${formatMinutes(log.minutes || 0)}</span>
        </div>
      `;
      })
      .join("");

    // Add click handlers for toggle actions
    elements.worklogList.querySelectorAll(".worklog-entry").forEach(entry => {
      entry.addEventListener("click", () => {
        const idx = parseInt(entry.dataset.index);
        toggleWorklogActions(idx, entry);
      });
    });
  }
}

async function updateMonthSummary() {
  const selectedDate = elements.workDate.value || new Date().toISOString().split("T")[0];
  const [year, monthNum] = selectedDate.split("-").map(Number);
  const month = monthNum - 1;
  const daysInMonth = new Date(year, month + 1, 0).getDate();

  // Count total working days in month
  let totalWorkingDays = 0;
  for (let d = 1; d <= daysInMonth; d++) {
    const dow = new Date(year, month, d).getDay();
    if (dow !== 0 && dow !== 6) totalWorkingDays++;
  }

  // Sum logged minutes from cache for this month
  const pad = n => String(n).padStart(2, "0");
  const startDate = `${year}-${pad(month + 1)}-01`;
  const endDate = `${year}-${pad(month + 1)}-${pad(daysInMonth)}`;

  const cache = await getWorklogCache();
  let totalLoggedMinutes = 0;
  for (const [date, data] of Object.entries(cache)) {
    if (date >= startDate && date <= endDate) {
      totalLoggedMinutes += data.totalMinutes || 0;
    }
  }

  const totalExpectedMinutes = totalWorkingDays * dailyHoursTarget * 60;
  const monthLeftMinutes = totalExpectedMinutes - totalLoggedMinutes;

  const monthNames = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  const monthLabel = monthNames[month];
  elements.monthLoggedLabel.textContent = `${monthLabel} logged:`;
  elements.monthLeftLabel.textContent = `${monthLabel} left:`;

  // Same rule as the daily total: the month figure is recomputed from cache on
  // every refresh, so it stepped visibly. Ease it.
  dampedMonthLogged.to(totalLoggedMinutes);

  dampedMonthLeft.to(monthLeftMinutes);
  if (monthLeftMinutes >= 0) {
    elements.monthLeft.style.color = "";
  } else {
    elements.monthLeft.style.color = "#57e2b0";
  }
}

function formatMinutes(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${h}h ${m}m`;
}

// Compute end time (HH:MM) from a worklog's start timestamp + logged minutes.
// Lets the history show the actual logged span so wiggle's effect is visible.
function getWorklogEndTime(started, minutes) {
  if (!started || !minutes) return "";
  const startH = parseInt(started.substring(11, 13), 10);
  const startM = parseInt(started.substring(14, 16), 10);
  if (Number.isNaN(startH) || Number.isNaN(startM)) return "";
  const endTotal = startH * 60 + startM + minutes;
  const endH = Math.floor(endTotal / 60) % 24;
  const endM = endTotal % 60;
  return `${String(endH).padStart(2, "0")}:${String(endM).padStart(2, "0")}`;
}

function calculateDurationMinutes() {
  const start = elements.startTime.value;
  const end = elements.endTime.value;

  if (!start || !end) return 0;

  const [startH, startM] = start.split(":").map(Number);
  const [endH, endM] = end.split(":").map(Number);

  const startMinutes = startH * 60 + startM;
  const endMinutes = endH * 60 + endM;

  return endMinutes - startMinutes;
}

function updateDuration() {
  const duration = calculateDurationMinutes();

  if (duration > 0) {
    // Keep duration inputs in sync when in end time mode
    if (inputMode === "endTime") {
      elements.durationHours.value = Math.floor(duration / 60);
      elements.durationMinutes.value = duration % 60;
    }
  }
  // Update badge display based on current mode
  updateDurationBadgeDisplay();
}

async function getJiraDomain() {
  const data = await browser.storage.local.get(["jiraDomain"]);
  return data.jiraDomain;
}

async function jiraFetch(url, options = {}) {
  // Use background script to make API calls (avoids CORS issues)
  const result = await browser.runtime.sendMessage({
    action: "jiraFetch",
    url: url,
    options: options
  });

  if (result.error) {
    throw new Error(result.error);
  }

  // Return a response-like object
  return {
    ok: result.ok,
    status: result.status,
    json: async () => result.data,
    text: async () => typeof result.data === "string" ? result.data : JSON.stringify(result.data)
  };
}

// Issue search that survives Jira Cloud's removal of the classic
// GET /rest/api/3/search (now returns 410). Tries the classic endpoint for
// older Server/DC instances, then falls back to POST /rest/api/3/search/jql.
// Returns a jiraFetch response-like object; both endpoints expose `.issues`.
async function jiraSearchIssues(domain, jql, fields, maxResults) {
  const fieldList = (fields || ["key"]).join(",");
  let resp = await jiraFetch(
    `https://${domain}/rest/api/3/search?jql=${encodeURIComponent(jql)}&maxResults=${maxResults}&fields=${fieldList}`
  );

  if (resp.status === 410 || resp.status === 404) {
    resp = await jiraFetch(`https://${domain}/rest/api/3/search/jql`, {
      method: "POST",
      body: JSON.stringify({ jql, maxResults, fields: fields || ["key"] })
    });
  }

  return resp;
}

function loadTodayWorklogs() {
  const date = new Date().toISOString().split("T")[0];
  scheduleWorklogLoad(date);
}

function showWorklogLoadStatus(message, type) {
  elements.worklogLoadStatus.textContent = message;
  elements.worklogLoadStatus.className = `worklog-load-status ${type}`;
}

function hideWorklogLoadStatus() {
  elements.worklogLoadStatus.textContent = "";
  elements.worklogLoadStatus.className = "worklog-load-status";
}

// ===== Fetch guard =====
// Throttles live Jira reads to at most once per FETCH_GUARD_MS per scope
// (e.g. "day:2026-07-21", "month:2026-07"), persisted so it survives closing
// and reopening the popup. Any worklog mutation made by this extension bumps
// a monotonic mutationSeq, which invalidates every scope's freshness
// immediately regardless of the timer — a single write can shift what a
// month/day query returns, and we'd rather over-fetch once than show stale
// numbers after our own edit. A counter (not a timestamp) decides "mutated
// since last fetch" so same-millisecond mutation-then-fetch calls can't race;
// the 60s window still uses wall-clock time, which only needs to be
// approximately right. This does NOT know about changes made outside this
// popup (Jira web UI, teammates on a shared ticket) — those are only caught
// once the guard window naturally elapses.
const FETCH_GUARD_KEY = "fetchGuard";
const FETCH_GUARD_MS = 60 * 1000;

async function getFetchGuardState() {
  const stored = await browser.storage.local.get([FETCH_GUARD_KEY]);
  const state = stored[FETCH_GUARD_KEY] || {};
  // Normalize defensively rather than trusting the stored shape: storage may
  // hold an object saved by an earlier schema version (e.g. the original
  // {lastFetchAt, lastMutationAt} shape before mutationSeq replaced it), or be
  // partially written. Missing fields default to empty rather than crashing.
  return {
    lastFetchAt: state.lastFetchAt || {},
    lastFetchSeq: state.lastFetchSeq || {},
    mutationSeq: state.mutationSeq || 0
  };
}

async function isScopeFresh(scopeKey) {
  const state = await getFetchGuardState();
  const fetchedAt = state.lastFetchAt[scopeKey];
  if (!fetchedAt) return false;
  if ((state.lastFetchSeq[scopeKey] ?? -1) !== state.mutationSeq) return false; // mutated since last fetch
  return Date.now() - fetchedAt < FETCH_GUARD_MS;
}

async function markScopeFetched(scopeKey) {
  const state = await getFetchGuardState();
  state.lastFetchAt[scopeKey] = Date.now();
  state.lastFetchSeq[scopeKey] = state.mutationSeq;
  await browser.storage.local.set({ [FETCH_GUARD_KEY]: state });
}

// Call after any successful create/update/delete worklog request.
async function markJiraMutated() {
  const state = await getFetchGuardState();
  state.mutationSeq = (state.mutationSeq || 0) + 1;
  await browser.storage.local.set({ [FETCH_GUARD_KEY]: state });
}

// Cache management for worklog data
const CACHE_KEY = "worklogCache";
const CACHE_MAX_DAYS = 20;

async function getWorklogCache() {
  const stored = await browser.storage.local.get([CACHE_KEY]);
  return stored[CACHE_KEY] || {};
}

async function saveWorklogCache(cache) {
  // Clean up old entries - keep only last 20 days
  const dates = Object.keys(cache).sort().reverse();
  const cleanedCache = {};
  for (const date of dates.slice(0, CACHE_MAX_DAYS)) {
    cleanedCache[date] = cache[date];
  }
  await browser.storage.local.set({ [CACHE_KEY]: cleanedCache });
}

async function getCachedWorklogs(date) {
  const cache = await getWorklogCache();
  const cached = cache[date];
  if (!cached || !cached.worklogs) return null;

  // Derive the total from the individual entries rather than trusting the
  // stored totalMinutes field: summing independently-rounded per-entry
  // minutes doesn't always equal Math.round(sum of raw seconds) (e.g. three
  // 89-second logs round to 1min each = 3, but the true sum 267s rounds to
  // 4) — that's ordinary rounding drift, not corruption. An earlier version
  // rejected the whole cache entry whenever these disagreed, which combined
  // with the fetch guard meant: guard says "already fetched, don't re-hit
  // Jira" while this check independently threw the cached data away, leaving
  // the board blank until the guard window elapsed.
  const totalMinutes = cached.worklogs.reduce((sum, log) => sum + (log.minutes || 0), 0);
  return { worklogs: cached.worklogs, totalMinutes };
}

async function setCachedWorklogs(date, worklogs, totalMinutes) {
  const cache = await getWorklogCache();
  cache[date] = {
    worklogs: worklogs,
    totalMinutes: totalMinutes,
    cachedAt: Date.now()
  };
  await saveWorklogCache(cache);
}

async function clearWorklogCache() {
  await browser.storage.local.remove([CACHE_KEY, MONTH_CACHE_KEY]);
}

// ===== Month overview cache =====
// The daily worklog cache above is a rolling window of the last 20 DAYS, so
// it cannot hold a whole month (up to 31 days), and navigating to another
// month evicts the previous one entirely. The month overview therefore keeps
// its OWN per-month snapshot, keyed by "YYYY-MM", independent of that
// eviction — so a guard-served reload (fetched <60s ago, no mutation) after
// navigating away and back finds the full month intact instead of a cache
// the daily window has since overwritten. Stores the computed per-day stats
// map, keeps the most recent MONTH_CACHE_MAX months.
const MONTH_CACHE_KEY = "monthStatsCache";
const MONTH_CACHE_MAX = 12;

async function getMonthStatsCache() {
  const stored = await browser.storage.local.get([MONTH_CACHE_KEY]);
  return stored[MONTH_CACHE_KEY] || {};
}

async function getCachedMonthStats(monthKey) {
  const cache = await getMonthStatsCache();
  const entry = cache[monthKey];
  return entry && entry.days ? entry.days : null;
}

async function getCachedMonthTimestamp(monthKey) {
  const cache = await getMonthStatsCache();
  const entry = cache[monthKey];
  return entry && entry.cachedAt ? entry.cachedAt : null;
}

// "just now" / "3 min ago" / "2 hr ago" / "3 days ago" from a timestamp.
function formatRelativeTime(ts) {
  if (!ts) return "";
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 45) return "just now";
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} min ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr} hr ago`;
  const days = Math.round(hr / 24);
  return `${days} day${days !== 1 ? "s" : ""} ago`;
}

async function setCachedMonthStats(monthKey, days) {
  const cache = await getMonthStatsCache();
  cache[monthKey] = { days, cachedAt: Date.now() };
  // Prune to the most recent MONTH_CACHE_MAX months (keys sort chronologically)
  const keys = Object.keys(cache).sort().reverse();
  const pruned = {};
  for (const k of keys.slice(0, MONTH_CACHE_MAX)) pruned[k] = cache[k];
  await browser.storage.local.set({ [MONTH_CACHE_KEY]: pruned });
}

async function loadWorklogsForDate(date, forceRefresh = false, requestId = null) {
  // If no requestId provided (direct call), use current
  if (requestId === null) {
    requestId = ++currentRequestId;
  }

  const domain = await getJiraDomain();
  if (!domain) return;

  // Check cache first (unless force refresh).
  // Past dates: cache is trusted indefinitely (assumed immutable).
  // Today: only trust cache within the 1-min fetch guard, since today's
  // worklogs are the ones actively being added to.
  const today = new Date().toISOString().split("T")[0];
  const isToday = date === today;
  const dayScope = `day:${date}`;
  const useCacheForToday = isToday && await isScopeFresh(dayScope);

  if (!forceRefresh && (!isToday || useCacheForToday)) {
    const cached = await getCachedWorklogs(date);
    if (cached) {
      if (requestId !== currentRequestId) return;
      loggedMinutesToday = cached.totalMinutes;
      loggedWorklogs = [...cached.worklogs]; // Copy array to avoid reference issues
      settleHours();
      // Recalculate start time based on cached worklogs if a ticket is selected
      if (selectedTicket) {
        setSmartStartTime();
        syncDurationInputsFromEndTime();
        updateDurationBadgeDisplay();
      } else {
        autoSelectDefaultTicket();
      }
      showWorklogLoadStatus(
        isToday ? "Cached (refreshes within 1 min, tap to force)" : "From cache (tap to refresh)",
        "info"
      );
      return;
    }
  }

  if (requestId !== currentRequestId) return;
  showWorklogLoadStatus("Connecting to Jira...", "loading");

  try {
    // Get current user
    const meResponse = await jiraFetch(`https://${domain}/rest/api/3/myself`);
    if (!meResponse.ok) {
      if (requestId !== currentRequestId) return;
      showWorklogLoadStatus(`Failed to get user (${meResponse.status})`, "error");
      return;
    }

    const me = await meResponse.json();
    const accountId = me.accountId;

    if (requestId !== currentRequestId) return;
    showWorklogLoadStatus("Searching for tickets...", "loading");

    // Get tickets to check - combine JQL search + recent tickets list
    let ticketKeys = [];
    let jqlTicketCount = 0;

    // Try JQL search for worklogs on this date
    try {
      const jql = `worklogDate = "${date}" AND worklogAuthor = currentUser()`;
      const searchResponse = await jiraSearchIssues(domain, jql, ["key"], 50);
      if (searchResponse.ok) {
        const searchResult = await searchResponse.json();
        ticketKeys = (searchResult.issues || []).map(i => i.key);
        jqlTicketCount = ticketKeys.length;
      }
    } catch (e) {
      // JQL search failed, continue with recent tickets
    }

    // Also include recent tickets
    const stored = await browser.storage.local.get(["recentTickets"]);
    const recentTickets = stored.recentTickets || [];
    ticketKeys = [...new Set([...ticketKeys, ...recentTickets])];

    if (ticketKeys.length === 0) {
      if (requestId !== currentRequestId) return;
      loggedMinutesToday = 0;
      loggedWorklogs = [];
      settleHours();
      showWorklogLoadStatus("No tickets tracked - search and select tickets", "info");
      return;
    }

    if (requestId !== currentRequestId) return;
    showWorklogLoadStatus(`Found ${jqlTicketCount} tickets, fetching worklogs (0/${ticketKeys.length})...`, "loading");

    // Fetch worklogs from tickets and filter by date
    const result = await fetchWorklogsForDate(ticketKeys, accountId, date, domain, requestId);

    if (result === null) {
      if (requestId !== currentRequestId) return;
      showWorklogLoadStatus("Request cancelled", "info");
      return;
    }

    const { worklogs, totalMinutes } = result;

    // Save to cache
    await setCachedWorklogs(date, worklogs, totalMinutes);
    await markScopeFetched(dayScope);

    if (requestId !== currentRequestId) return;

    // Update UI
    loggedWorklogs = worklogs;
    loggedMinutesToday = totalMinutes;
    settleHours();

    // Recalculate start time based on new date's worklogs if a ticket is selected
    if (selectedTicket) {
      setSmartStartTime();
      syncDurationInputsFromEndTime();
      updateDurationBadgeDisplay();
    } else {
      autoSelectDefaultTicket();
    }

    if (worklogs.length === 0) {
      showWorklogLoadStatus("No worklogs for this date", "info");
    } else {
      showWorklogLoadStatus(`Loaded ${worklogs.length} worklogs (${formatMinutes(totalMinutes)})`, "info");
    }

  } catch (err) {
    if (requestId !== currentRequestId) return;
    console.error("Error loading worklogs:", err);
    loggedMinutesToday = 0;
    loggedWorklogs = [];
    settleHours();
    showWorklogLoadStatus(`Error: ${err.message}`, "error");
  }
}

async function fetchWorklogsForDate(ticketKeys, accountId, date, domain, requestId) {
  let totalSeconds = 0;
  const worklogs = [];
  const keysToCheck = ticketKeys.slice(0, 30);

  for (let idx = 0; idx < keysToCheck.length; idx++) {
    const ticketKey = keysToCheck[idx];
    if (requestId !== currentRequestId) return null;

    showWorklogLoadStatus(`Fetching worklogs (${idx + 1}/${keysToCheck.length}): ${ticketKey}...`, "loading");

    try {
      const response = await jiraFetch(
        `https://${domain}/rest/api/3/issue/${ticketKey}/worklog?maxResults=5000`
      );

      if (!response.ok) continue;

      const data = await response.json();

      for (const log of data.worklogs || []) {
        // Only include worklogs by current user on the selected date
        if (log.author?.accountId === accountId && log.started?.startsWith(date)) {
          const minutes = Math.round((log.timeSpentSeconds || 0) / 60);
          totalSeconds += log.timeSpentSeconds || 0;
          worklogs.push({
            id: log.id,
            ticketKey,
            minutes,
            comment: extractCommentText(log.comment),
            started: log.started
          });
        }
      }
    } catch (err) {
      // Skip failed tickets
    }
  }

  if (requestId !== currentRequestId) return null;

  // Sort by start time
  worklogs.sort((a, b) => (a.started || "").localeCompare(b.started || ""));

  return {
    worklogs,
    totalMinutes: Math.round(totalSeconds / 60)
  };
}

// Save ticket to recent list when selected
async function saveRecentTicket(ticketKey, summary) {
  const stored = await browser.storage.local.get(["recentTickets", "ticketSummaries"]);
  let recentTickets = stored.recentTickets || [];

  // Remove if already exists, then add to front
  recentTickets = recentTickets.filter(k => k !== ticketKey);
  recentTickets.unshift(ticketKey);

  // Keep only last 50
  recentTickets = recentTickets.slice(0, 50);

  // Cache the summary so the dropdown can label recents (keys carry no title)
  const ticketSummaries = stored.ticketSummaries || {};
  if (summary) ticketSummaries[ticketKey] = summary;

  await browser.storage.local.set({ recentTickets, ticketSummaries });
}

function extractCommentText(comment) {
  if (!comment) return "";
  if (typeof comment === "string") return comment;

  // Handle Atlassian Document Format
  if (comment.content) {
    let text = "";
    for (const block of comment.content) {
      if (block.content) {
        for (const item of block.content) {
          if (item.text) text += item.text;
        }
      }
    }
    return text;
  }
  return "";
}

async function searchTickets() {
  // Prevent concurrent searches
  if (isSearching) return;

  const query = sanitizeString(elements.ticketSearch.value.trim(), MAX_SEARCH_LENGTH);
  if (!query) return;

  // Whitelist validation - only allow safe characters in JQL queries
  if (!/^[a-zA-Z0-9\s\-_.,()]+$/.test(query)) {
    showStatus("Invalid characters in search", "error");
    return;
  }

  const domain = await getJiraDomain();

  if (!domain) {
    showStatus("Please login first", "error");
    return;
  }

  isSearching = true;
  elements.searchBtn.disabled = true;
  elements.searchResults.innerHTML = '<div class="loading">Searching...</div>';

  try {
    const isTicketKey = /^[A-Z]+-\d+$/i.test(query);

    if (isTicketKey) {
      const response = await jiraFetch(
        `https://${domain}/rest/api/3/issue/${query.toUpperCase()}?fields=key,summary`
      );

      if (response.ok) {
        const issue = await response.json();
        displaySearchResults([{
          key: issue.key,
          fields: { summary: issue.fields.summary }
        }]);
      } else if (response.status === 404) {
        elements.searchResults.innerHTML = '<div class="no-results">Ticket not found</div>';
      } else {
        throw new Error(`${response.status}: Could not fetch ticket`);
      }
    } else {
      let response = await jiraFetch(
        `https://${domain}/rest/api/3/issue/picker?query=${encodeURIComponent(query)}&currentJQL=&showSubTasks=true`
      );

      if (response.ok) {
        const result = await response.json();
        const issues = [];
        for (const section of result.sections || []) {
          for (const issue of section.issues || []) {
            issues.push({
              key: issue.key,
              fields: { summary: issue.summaryText || issue.summary || "" }
            });
          }
        }
        displaySearchResults(issues);
      } else {
        const jql = `summary ~ "${query}" OR text ~ "${query}" ORDER BY updated DESC`;
        response = await jiraFetch(
          `https://${domain}/rest/api/3/search?jql=${encodeURIComponent(jql)}&maxResults=10&fields=key,summary`
        );

        if (response.status === 410) {
          response = await jiraFetch(
            `https://${domain}/rest/api/3/search/jql`,
            {
              method: "POST",
              body: JSON.stringify({
                jql: jql,
                maxResults: 10,
                fields: ["key", "summary"]
              })
            }
          );
        }

        if (!response.ok) {
          throw new Error(`${response.status}: Search failed`);
        }

        const result = await response.json();
        displaySearchResults(result.issues || []);
      }
    }
  } catch (err) {
    elements.searchResults.innerHTML = "";
    showStatus(`Search error: ${sanitizeString(err.message, 100)}`, "error");
  } finally {
    isSearching = false;
    elements.searchBtn.disabled = false;
  }
}

function displaySearchResults(issues) {
  if (issues.length === 0) {
    elements.searchResults.innerHTML = '<div class="no-results">No tickets found</div>';
    return;
  }

  elements.searchResults.innerHTML = issues
    .map(
      (issue) => {
        const key = issue.key || "";
        const summary = issue.fields?.summary || "";
        // Escape for HTML content display
        const keyHtml = escapeHtml(key);
        const summaryHtml = escapeHtml(summary);
        // Escape for data attribute (different escaping)
        const keyAttr = key.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
        const summaryAttr = summary.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
        return `
      <div class="search-result-item" data-key="${keyAttr}" data-summary="${summaryAttr}">
        <div class="ticket-key">${keyHtml}</div>
        <div class="ticket-summary">${summaryHtml}</div>
      </div>
    `;
      }
    )
    .join("");

  elements.searchResults.querySelectorAll(".search-result-item").forEach((item) => {
    item.addEventListener("click", () => {
      selectTicket(item.dataset.key, item.dataset.summary);
    });
  });
}

function escapeHtml(text) {
  if (text == null) return "";
  const div = document.createElement("div");
  div.textContent = String(text);
  return div.innerHTML;
}

function selectTicket(key, summary) {
  selectedTicket = { key, summary };
  onTicketChanged(); // keep the "Log N to KEY" button truthful
  elements.selectedTicketKey.textContent = key;
  elements.selectedTicketSummary.textContent = summary;
  elements.worklogSection.style.display = "block";
  elements.aiSuggestBtn.style.display = elements.aiSuggestEnabled.checked ? "inline-flex" : "none";
  updateGitRepoIndicator();
  elements.searchResults.innerHTML = "";
  elements.ticketSearch.value = "";

  // Reflect selection on the dropdown button and close the menu
  setTicketDropdownLabel(key, summary);
  closeTicketDropdown();

  // Update pin button state
  updatePinButtonState(key);

  // Set smart start time based on existing worklogs
  setSmartStartTime();
  // Sync both duration inputs and badge display
  syncDurationInputsFromEndTime();
  updateDurationBadgeDisplay();
  saveRecentTicket(key, summary);
  browser.storage.local.set({ lastTicket: { key, summary } });
}

function setTicketDropdownLabel(key, summary) {
  elements.ticketDropdownLabel.textContent = summary ? `${key} · ${summary}` : key;
  elements.ticketDropdownLabel.classList.add("has-selection");
}

function toggleTicketDropdown() {
  if (elements.ticketDropdownMenu.style.display === "none") {
    openTicketDropdown();
  } else {
    closeTicketDropdown();
  }
}

function openTicketDropdown() {
  elements.ticketDropdownMenu.style.display = "block";
  elements.ticketDropdownBtn.classList.add("open");
  // Section clips overflow (.section { overflow: hidden }) so it can hug its
  // content height; when no ticket is selected the section is short and that
  // clip cuts the menu off entirely. Let it escape while open.
  elements.ticketDropdownBtn.closest(".section")?.classList.add("ticket-dropdown-open");
  renderTicketDropdown();
}

function closeTicketDropdown() {
  elements.ticketDropdownMenu.style.display = "none";
  elements.ticketDropdownBtn.classList.remove("open");
  elements.ticketDropdownBtn.closest(".section")?.classList.remove("ticket-dropdown-open");
}

// Merge pinned tickets (objects) with recent keys (labelled from the summary
// cache), pinned first, deduped. This is the dropdown's data source.
async function getMergedTickets() {
  const pinned = await getPinnedTickets();
  const stored = await browser.storage.local.get(["recentTickets", "ticketSummaries"]);
  const recentKeys = stored.recentTickets || [];
  const summaries = stored.ticketSummaries || {};
  const pinnedKeys = new Set(pinned.map(t => t.key));

  const list = pinned.map(t => ({
    key: t.key,
    summary: t.summary || summaries[t.key] || "",
    pinned: true
  }));
  for (const key of recentKeys) {
    if (pinnedKeys.has(key)) continue;
    list.push({ key, summary: summaries[key] || "", pinned: false });
  }
  return list;
}

async function renderTicketDropdown() {
  const tickets = await getMergedTickets();

  if (tickets.length === 0) {
    elements.ticketDropdownList.innerHTML =
      '<div class="ticket-dropdown-empty">No recent tickets yet — search below</div>';
    return;
  }

  elements.ticketDropdownList.innerHTML = tickets.map(t => {
    const keyAttr = t.key.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
    const summaryAttr = (t.summary || "").replace(/&/g, "&amp;").replace(/"/g, "&quot;");
    const isSel = selectedTicket && selectedTicket.key === t.key ? " selected" : "";
    const summaryHtml = t.summary
      ? escapeHtml(t.summary)
      : '<span class="ticket-option-nosummary">No description</span>';
    return `
      <div class="ticket-option${isSel}" data-key="${keyAttr}" data-summary="${summaryAttr}">
        <span class="ticket-option-key">${escapeHtml(t.key)}</span>
        <span class="ticket-option-summary">${summaryHtml}</span>
        ${t.pinned ? '<span class="ticket-option-pin" title="Pinned">&#9733;</span>' : ""}
      </div>`;
  }).join("");

  elements.ticketDropdownList.querySelectorAll(".ticket-option").forEach(opt => {
    opt.addEventListener("click", () => {
      selectTicket(opt.dataset.key, opt.dataset.summary);
    });
  });
}

// Pre-select the top ticket on open so the common case is "type desc → log".
async function autoSelectDefaultTicket() {
  if (selectedTicket) return;
  const tickets = await getMergedTickets();
  if (tickets.length === 0) return;
  const top = tickets[0];
  selectTicket(top.key, top.summary);
  elements.worklogDesc.focus();
}

// Calculate smart start time based on existing worklogs and imported meetings.
//
// The working pattern is: import the calendar, then log whatever the meetings
// do not cover. So meetings count as occupied time even before they are logged,
// and the suggested session ends where the next one begins instead of running
// straight through it.
function setSmartStartTime() {
  const meetings = getMeetingIntervals();
  if (meetings.length > 0) {
    const busy = busyIntervals({ worklogs: loggedWorklogs, meetings });
    const slot = nextFreeSlot(busy, {
      dayStart: 9 * 60,
      lunchStart: LUNCH_START,
      lunchEnd: LUNCH_END,
      dayEnd: WORK_END
    });

    if (slot) {
      elements.startTime.value = hhmmFromMinutes(slot.start);
      elements.endTime.value = hhmmFromMinutes(slot.end);
      syncFromSlot(slot);
      return;
    }
    // Day fully covered — fall through to the legacy path so the form still
    // gets sensible values rather than staying blank.
  }

  let startMinutes = 9 * 60; // Default 9:00 AM

  // If there are worklogs for this date, use the end time of the last one
  if (loggedWorklogs.length > 0) {
    // Find the latest worklog end time
    let latestEndMinutes = 0;

    for (const log of loggedWorklogs) {
      if (log.started) {
        // Parse the start time from worklog
        const timePart = log.started.split("T")[1];
        if (timePart) {
          const [h, m] = timePart.split(":").map(Number);
          const logStartMinutes = h * 60 + m;
          const logEndMinutes = logStartMinutes + (log.minutes || 0);

          if (logEndMinutes > latestEndMinutes) {
            latestEndMinutes = logEndMinutes;
          }
        }
      }
    }

    if (latestEndMinutes > 0) {
      // The logged end time may be wiggled off a round mark (e.g. 11:55
      // instead of 12:00) — snap it back before deriving the next default
      // start, so a wiggled end near lunch/day boundary still jumps the
      // next session to 13:00 instead of restarting at 11:55. This only
      // affects the computed default, not the worklog that was submitted.
      startMinutes = wiggleEnabled
        ? snapToHalfHour(latestEndMinutes, wiggleMaxMinutes)
        : latestEndMinutes;
    }
  }

  // Skip lunch break (12:00-13:00) for convenience only
  // User can still manually set times during lunch if needed
  startMinutes = skipLunchBreakForConvenience(startMinutes);

  // Cap at reasonable work hours (before midnight)
  startMinutes = Math.min(startMinutes, 23 * 60);

  // Format and set the start time
  const startH = Math.floor(startMinutes / 60);
  const startM = startMinutes % 60;
  elements.startTime.value = `${String(startH).padStart(2, "0")}:${String(startM).padStart(2, "0")}`;

  // Calculate default end time
  updateDefaultEndTime(startMinutes);
}

// Fit the composed session around meetings that were just imported.
//
// Importing does NOT move a start the user picked: starting at 09:00 with a
// 10:00 meeting still means 09:00, and the meeting only decides where that
// session ends. The start shifts in one case only — when it sits inside a
// meeting, where it cannot stand.
function fitFormAroundMeetings(meetingIntervals) {
  if (!meetingIntervals || !meetingIntervals.length) return;

  const start = minutesFromHHMM(elements.startTime.value);
  const end = minutesFromHHMM(elements.endTime.value);
  if (Number.isNaN(start) || Number.isNaN(end)) return;

  const busy = busyIntervals({ worklogs: loggedWorklogs, meetings: meetingIntervals });
  const fit = fitSessionAroundBusy(start, end, busy, { dayEnd: WORK_END });
  if (fit.start === start && fit.end === end) return;

  elements.startTime.value = hhmmFromMinutes(fit.start);
  elements.endTime.value = hhmmFromMinutes(fit.end);
  syncFromSlot(fit);
}

// Keep the duration inputs and badges in step after a gap-derived slot.
function syncFromSlot(slot) {
  const duration = slot.end - slot.start;
  if (duration > 0) {
    elements.durationHours.value = Math.floor(duration / 60);
    elements.durationMinutes.value = duration % 60;
  }
  updateDurationBadgeDisplay();
  updateTimeChip();
  updateDuration();
}

// Snap a wiggled time (minutes since midnight) to the nearest :00 or :30 mark
// if it's already within `maxDist` minutes of one. Used only when computing
// the NEXT session's default start (setSmartStartTime) so a wiggled end near
// a boundary (e.g. logged end 11:56) still jumps the next default to 12:00 /
// past lunch, instead of restarting from the odd wiggled minute. Never
// applied to the time actually being submitted.
function snapToHalfHour(minutes, maxDist) {
  const remainder = ((minutes % 30) + 30) % 30;
  if (remainder === 0) return minutes;
  if (remainder <= maxDist) return minutes - remainder;
  if (30 - remainder <= maxDist) return minutes + (30 - remainder);
  return minutes;
}

// Skip lunch break for convenience when auto-calculating start time
// This does NOT prevent logging during lunch - user can always adjust manually
function skipLunchBreakForConvenience(minutes) {
  // If time falls within lunch break, move to end of lunch
  if (minutes >= LUNCH_START && minutes < LUNCH_END) {
    return LUNCH_END;
  }
  return minutes;
}

// Update end time based on start time
// Sets end time to lunch break start (12:00) or work end time (18:00)
function updateDefaultEndTime(startMinutes) {
  let endMinutes;

  if (startMinutes < LUNCH_START) {
    // Morning: end at lunch break start (12:00)
    endMinutes = LUNCH_START;
  } else {
    // Afternoon: end at work end time (18:00)
    endMinutes = WORK_END;
  }

  // Make sure end is after start
  if (endMinutes <= startMinutes) {
    // Default to 1 hour if end would be before or same as start
    endMinutes = startMinutes + 60;
  }

  // Cap at end of day (23:59)
  endMinutes = Math.min(endMinutes, 23 * 60 + 59);

  const endH = Math.floor(endMinutes / 60);
  const endM = endMinutes % 60;
  elements.endTime.value = `${String(endH).padStart(2, "0")}:${String(endM).padStart(2, "0")}`;

  // Sync duration inputs - this is the actual duration (end - start)
  const duration = endMinutes - startMinutes;
  if (duration > 0) {
    elements.durationHours.value = Math.floor(duration / 60);
    elements.durationMinutes.value = duration % 60;
  }
}

function clearSelectedTicket() {
  selectedTicket = null;
  editingWorklog = null;
  elements.worklogSection.style.display = "none";
  elements.aiSuggestBtn.style.display = "none";
  elements.gitRepoIndicator.style.display = "none";
  elements.worklogDesc.value = "";
  elements.submitWorklog.textContent = "Log Work";
  // Reset pin button
  elements.pinTicket.innerHTML = "&#9744;";
  elements.pinTicket.classList.remove("pinned");
  // Reset dropdown label
  elements.ticketDropdownLabel.textContent = "Select a ticket…";
  elements.ticketDropdownLabel.classList.remove("has-selection");
  // An explicit clear means "don't re-pick this for me" — otherwise memory
  // mode would just re-select the same ticket next time the popup opens.
  browser.storage.local.remove(["lastTicket"]);
}

async function submitWorklog() {
  // Prevent concurrent submissions
  if (isSubmitting) return;

  if (!selectedTicket || !isValidTicketKey(selectedTicket.key)) {
    showStatus("Please select a valid ticket first", "error");
    return;
  }

  const start = elements.startTime.value;
  const date = elements.workDate.value;
  const description = sanitizeString(elements.worklogDesc.value.trim(), MAX_DESCRIPTION_LENGTH);

  // Validate date and time formats
  if (!isValidDate(date)) {
    showStatus("Invalid date format", "error");
    return;
  }

  if (!isValidTime(start)) {
    showStatus("Invalid start time format", "error");
    return;
  }

  // Calculate duration based on input mode
  let durationMinutes;

  if (inputMode === "duration") {
    // Use duration inputs directly
    const hours = parseInt(elements.durationHours.value) || 0;
    const mins = parseInt(elements.durationMinutes.value) || 0;
    durationMinutes = hours * 60 + mins;
  } else {
    // Use end time calculation
    const end = elements.endTime.value;
    if (!isValidTime(end)) {
      showStatus("Invalid end time format", "error");
      return;
    }

    const [startH, startM] = start.split(":").map(Number);
    const [endH, endM] = end.split(":").map(Number);

    const startMinutes = startH * 60 + startM;
    const endMinutes = endH * 60 + endM;
    durationMinutes = endMinutes - startMinutes;
  }

  if (durationMinutes <= 0) {
    showStatus("Duration must be greater than 0", "error");
    return;
  }

  // Sanity check - no worklog over 24 hours
  if (durationMinutes > MAX_WORKLOG_HOURS * 60) {
    showStatus(`Worklog cannot exceed ${MAX_WORKLOG_HOURS} hours`, "error");
    return;
  }

  // Apply wiggle: jitter the start later AND pull the end in, so both the
  // start time and the duration drift off round numbers (looks hand-entered).
  //   logged span = (end - wiggleEnd) - (start + wiggleStart)
  // Each entry loses 0..2*wiggle minutes, so the day undershoots the target by
  // a bounded amount — worst case total = target - 2*wiggle*entries. This
  // undershoot is intentional (accepted margin) and predictable by design.
  //
  // No snapping here — the submitted record should keep its full wiggle
  // drift (that's what makes it look hand-entered). Correcting near-round
  // results back to :00/:30 happens later, only when computing the NEXT
  // session's default start time (setSmartStartTime), not on the logged data.
  let startForLog = start;
  if (wiggleEnabled && durationMinutes > 0) {
    const wiggleStart = Math.floor(Math.random() * (wiggleMaxMinutes + 1));
    const wiggleEnd = Math.floor(Math.random() * (wiggleMaxMinutes + 1));
    const [sh, sm] = start.split(":").map(Number);
    const rawStartMinutes = sh * 60 + sm;

    const startMinutesForLog = rawStartMinutes + wiggleStart;
    const wiggledDuration = Math.max(1, durationMinutes - wiggleStart - wiggleEnd);

    durationMinutes = wiggledDuration;
    const nh = Math.floor(startMinutesForLog / 60) % 24;
    const nm = startMinutesForLog % 60;
    startForLog = `${String(nh).padStart(2, "0")}:${String(nm).padStart(2, "0")}`;
  }

  const domain = await getJiraDomain();

  if (!domain) {
    showStatus("Please login first", "error");
    return;
  }

  // Disable button and show full-screen loading
  isSubmitting = true;
  elements.submitWorklog.disabled = true;
  elements.submitWorklog.textContent = "Logging...";
  showLoading("Logging...");

  // Create proper ISO 8601 timestamp with user's local timezone
  // Jira expects format like: 2024-01-14T09:00:00.000+0800
  const localDate = new Date(`${date}T${startForLog}:00`);
  const tzOffset = -localDate.getTimezoneOffset();
  const tzHours = Math.floor(Math.abs(tzOffset) / 60).toString().padStart(2, "0");
  const tzMinutes = (Math.abs(tzOffset) % 60).toString().padStart(2, "0");
  const tzSign = tzOffset >= 0 ? "+" : "-";
  const started = `${date}T${startForLog}:00.000${tzSign}${tzHours}${tzMinutes}`;

  const payload = {
    timeSpentSeconds: durationMinutes * 60,
    started: started
  };

  if (description) {
    payload.comment = {
      type: "doc",
      version: 1,
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: description
            }
          ]
        }
      ]
    };
  }

  try {
    let url;
    let method;

    if (editingWorklog) {
      // Update existing worklog: PUT to the original ticket's worklog
      url = `https://${domain}/rest/api/3/issue/${editingWorklog.ticketKey}/worklog/${editingWorklog.id}`;
      method = "PUT";
    } else {
      // Create new worklog
      url = `https://${domain}/rest/api/3/issue/${selectedTicket.key}/worklog`;
      method = "POST";
    }

    const response = await jiraFetch(url, {
      method: method,
      body: JSON.stringify(payload)
    });

    if (!response.ok) {
      let errorMsg = `HTTP ${response.status}`;
      const responseText = await response.text();
      try {
        const error = JSON.parse(responseText);
        errorMsg = error.errorMessages?.[0] || error.errors?.started || error.message || responseText;
      } catch (e) {
        errorMsg = responseText || errorMsg;
      }
      throw new Error(errorMsg);
    }

    const isEditing = !!editingWorklog;
    editingWorklog = null;
    elements.submitWorklog.textContent = "Log Work";
    await markJiraMutated();

    // Calculate new remaining before deciding to advance
    const newLoggedMinutes = loggedMinutesToday + (isEditing ? 0 : durationMinutes);
    const targetMinutes = dailyHoursTarget * 60;
    const newRemaining = targetMinutes - newLoggedMinutes;
    // Count this new entry toward the wiggle tolerance so the day can register
    // as done within the accepted margin (otherwise wiggle never reaches 0).
    const advanceTolerance = targetToleranceMinutes(loggedWorklogs.length + (isEditing ? 0 : 1));

    showStatus(`${isEditing ? "Updated" : "Logged"} ${formatMinutes(durationMinutes)} to ${selectedTicket.key}`, "success");

    // Clear description but keep ticket selected for consecutive logs
    elements.worklogDesc.value = "";

    // Check if we should auto-advance to next workday
    if (elements.autoAdvance.checked && newRemaining <= advanceTolerance) {
      // Advance to next workday
      const current = new Date(date);
      current.setDate(current.getDate() + 1);
      while (isWeekend(current)) {
        current.setDate(current.getDate() + 1);
      }
      const nextDate = current.toISOString().split("T")[0];
      elements.workDate.value = nextDate;
      updateDateLabel();

      // Reset start time to default for new day
      elements.startTime.value = DEFAULT_START_TIME;
      updateDefaultEndTime(9 * 60); // 09:00
      syncDurationInputsFromEndTime();
      updateDurationBadgeDisplay();

      // Load worklogs for the new date
      scheduleWorklogLoad(nextDate, true);
    } else {
      // Update start time to the end time for quick consecutive logging
      const prevEnd = elements.endTime.value;
      const [endH, endM] = prevEnd.split(":").map(Number);
      let newStartMinutes = endH * 60 + endM;

      // Skip lunch break (12:00-13:00) for convenience
      newStartMinutes = skipLunchBreakForConvenience(newStartMinutes);

      // Format and set the new start time
      const startH = Math.floor(newStartMinutes / 60);
      const startM = newStartMinutes % 60;
      elements.startTime.value = `${String(startH).padStart(2, "0")}:${String(startM).padStart(2, "0")}`;

      // Update end time based on new start (uses smart defaults)
      updateDefaultEndTime(newStartMinutes);

      // Sync duration display
      syncDurationInputsFromEndTime();
      updateDurationBadgeDisplay();

      // Reload worklogs for the selected date to reflect actual logged time (force refresh to update cache)
      scheduleWorklogLoad(date, true);
    }
  } catch (err) {
    showStatus(`Error: ${sanitizeString(err.message, 100)}`, "error");
  } finally {
    // Re-enable button
    isSubmitting = false;
    editingWorklog = null;
    elements.submitWorklog.disabled = false;
    elements.submitWorklog.textContent = "Log Work";
  }
}

// Blur the UI and surge the real background aurora so it appears to cover the
// UI while a submit overlay is up. Idempotent — safe to call/exit repeatedly.
function enterAuroraOverlay() {
  document.body.classList.add("submitting");
  document.documentElement.style.setProperty("--aurora-fill", "1.6");
}
function exitAuroraOverlay() {
  if (!document.body.classList.contains("submitting")) return;
  document.body.classList.remove("submitting");
  // Restore the aurora's intensity to whatever the day's logged time implies.
  updateHoursDisplay();
}

function showLoading(message = "Logging...") {
  // Clear any existing timeout
  if (statusTimeout) {
    clearTimeout(statusTimeout);
    statusTimeout = null;
  }

  elements.statusMessage.className = "status-message loading";
  elements.statusMessage.textContent = sanitizeString(message, 200);

  // Trigger reflow to ensure transition works
  elements.statusMessage.offsetHeight;

  // Add show class to fade in
  elements.statusMessage.classList.add("show");

  enterAuroraOverlay();
}

function showStatus(message, type) {
  // Clear any existing timeout
  if (statusTimeout) {
    clearTimeout(statusTimeout);
    statusTimeout = null;
  }

  if (type === "error") {
    // Error is terminal — drop the submit blur/aurora surge so the modal
    // shows over the clean UI.
    exitAuroraOverlay();
    // Error: show modal with OK button that user must dismiss
    elements.statusMessage.className = "status-message error";
    elements.statusMessage.innerHTML = `
      <div class="error-content">${escapeHtml(sanitizeString(message, 500))}</div>
      <button class="error-dismiss">OK</button>
    `;
    elements.statusMessage.offsetHeight;
    elements.statusMessage.classList.add("show");
    elements.statusMessage.querySelector(".error-dismiss").addEventListener("click", dismissStatus);
  } else if (type === "success") {
    // Success: keep the blur/aurora surge through the flash, then auto-dismiss
    elements.statusMessage.textContent = sanitizeString(message, 200);
    elements.statusMessage.className = "status-message success show";

    statusTimeout = setTimeout(() => {
      elements.statusMessage.classList.remove("show");
      exitAuroraOverlay();
      setTimeout(() => {
        elements.statusMessage.textContent = "";
        elements.statusMessage.className = "status-message";
      }, 300);
      statusTimeout = null;
    }, 700);
  } else {
    // Info: simple flash
    elements.statusMessage.className = "status-message info";
    elements.statusMessage.textContent = sanitizeString(message, 200);
    elements.statusMessage.offsetHeight;
    elements.statusMessage.classList.add("show");

    statusTimeout = setTimeout(() => {
      elements.statusMessage.classList.remove("show");
      exitAuroraOverlay();
      setTimeout(() => {
        elements.statusMessage.textContent = "";
        elements.statusMessage.className = "status-message";
      }, 300);
      statusTimeout = null;
    }, 700);
  }
}

function dismissStatus() {
  elements.statusMessage.classList.remove("show");
  exitAuroraOverlay();
  setTimeout(() => {
    elements.statusMessage.innerHTML = "";
    elements.statusMessage.className = "status-message";
  }, 100);
}

// ===== Pinned Tickets =====

const MAX_PINNED_TICKETS = 10;

async function getPinnedTickets() {
  const data = await browser.storage.local.get(["pinnedTickets"]);
  return data.pinnedTickets || [];
}

async function savePinnedTickets(tickets) {
  await browser.storage.local.set({ pinnedTickets: tickets });
}

async function isTicketPinned(key) {
  const pinned = await getPinnedTickets();
  return pinned.some(t => t.key === key);
}

async function updatePinButtonState(key) {
  const pinned = await isTicketPinned(key);
  if (pinned) {
    elements.pinTicket.innerHTML = "&#9746;";
    elements.pinTicket.classList.add("pinned");
    elements.pinTicket.title = "Unpin this ticket";
  } else {
    elements.pinTicket.innerHTML = "&#9744;";
    elements.pinTicket.classList.remove("pinned");
    elements.pinTicket.title = "Pin this ticket";
  }
}

async function togglePinTicket() {
  if (!selectedTicket) return;

  const pinned = await getPinnedTickets();
  const idx = pinned.findIndex(t => t.key === selectedTicket.key);

  if (idx >= 0) {
    // Unpin
    pinned.splice(idx, 1);
  } else {
    // Pin - add to front
    if (pinned.length >= MAX_PINNED_TICKETS) {
      pinned.pop(); // Remove oldest
    }
    pinned.unshift({ key: selectedTicket.key, summary: selectedTicket.summary });
  }

  await savePinnedTickets(pinned);
  updatePinButtonState(selectedTicket.key);
  renderTicketDropdown();
}

async function unpinTicket(key) {
  const pinned = await getPinnedTickets();
  const filtered = pinned.filter(t => t.key !== key);
  await savePinnedTickets(filtered);
  renderTicketDropdown();

  // Update pin button if this ticket is currently selected
  if (selectedTicket && selectedTicket.key === key) {
    updatePinButtonState(key);
  }
}

// ===== Worklog Actions (Edit/Delete) =====

function toggleWorklogActions(index, entryElement) {
  // If already expanded, collapse it
  const existingBar = entryElement.nextElementSibling;
  if (existingBar && existingBar.classList.contains("worklog-actions-bar")) {
    existingBar.remove();
    entryElement.classList.remove("expanded");
    return;
  }

  // Collapse any other expanded entry
  const prevExpanded = elements.worklogList.querySelector(".worklog-entry.expanded");
  if (prevExpanded) {
    const prevBar = prevExpanded.nextElementSibling;
    if (prevBar && prevBar.classList.contains("worklog-actions-bar")) prevBar.remove();
    prevExpanded.classList.remove("expanded");
  }

  const log = loggedWorklogs[index];
  if (!log) return;

  entryElement.classList.add("expanded");

  const bar = document.createElement("div");
  bar.className = "worklog-actions-bar";
  bar.innerHTML = `
    <button class="worklog-action-btn action-edit">Edit</button>
    <button class="worklog-action-btn action-delete">Delete</button>
  `;

  entryElement.after(bar);

  bar.querySelector(".action-edit").addEventListener("click", (e) => {
    e.stopPropagation();
    loadWorklogForEdit(index);
    bar.remove();
    entryElement.classList.remove("expanded");
  });

  bar.querySelector(".action-delete").addEventListener("click", (e) => {
    e.stopPropagation();
    deleteWorklog(index);
    bar.remove();
    entryElement.classList.remove("expanded");
  });
}

function loadWorklogForEdit(index) {
  const log = loggedWorklogs[index];
  if (!log) return;

  // Select the ticket
  selectTicket(log.ticketKey, "");

  // Set the start time from the worklog
  if (log.started) {
    elements.startTime.value = log.started.substring(11, 16);
  }

  // Calculate end time from start + duration
  if (log.started && log.minutes) {
    const [h, m] = log.started.substring(11, 16).split(":").map(Number);
    const endMinutes = h * 60 + m + log.minutes;
    const endH = Math.floor(endMinutes / 60);
    const endM = endMinutes % 60;
    elements.endTime.value = `${String(endH).padStart(2, "0")}:${String(endM).padStart(2, "0")}`;
  }

  // Set description
  elements.worklogDesc.value = log.comment || "";

  // Sync duration display
  syncDurationInputsFromEndTime();
  updateDurationBadgeDisplay();

  // Store the editing worklog info so we can delete the old one on submit
  editingWorklog = { ticketKey: log.ticketKey, id: log.id };

  // Change button text to indicate editing
  elements.submitWorklog.textContent = "Update Work";
}

async function deleteWorklog(index) {
  const log = loggedWorklogs[index];
  if (!log || !log.id || !log.ticketKey) {
    showStatus("Cannot delete: missing worklog info", "error");
    return;
  }

  const domain = await getJiraDomain();
  if (!domain) return;

  showStatus("Deleting...", "loading");

  try {
    const response = await jiraFetch(
      `https://${domain}/rest/api/3/issue/${log.ticketKey}/worklog/${log.id}`,
      { method: "DELETE" }
    );

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    await markJiraMutated();
    showStatus(`Deleted worklog from ${log.ticketKey}`, "success");

    // Refresh worklogs
    scheduleWorklogLoad(elements.workDate.value, true);
  } catch (err) {
    showStatus(`Delete failed: ${sanitizeString(err.message, 100)}`, "error");
  }
}

// ===== Preset Descriptions =====

const MAX_PRESETS = 10;

async function getDescriptionPresets() {
  const data = await browser.storage.local.get(["descPresets"]);
  return data.descPresets || [];
}

async function saveDescriptionPresets(presets) {
  await browser.storage.local.set({ descPresets: presets });
}

async function saveDescriptionPreset() {
  const desc = elements.worklogDesc.value.trim();
  if (!desc) {
    showStatus("Enter a description first", "error");
    return;
  }

  const presets = await getDescriptionPresets();

  // Don't add duplicates
  if (presets.includes(desc)) {
    showStatus("Preset already exists", "info");
    return;
  }

  // Add to front, limit to MAX_PRESETS
  presets.unshift(desc);
  if (presets.length > MAX_PRESETS) presets.pop();

  await saveDescriptionPresets(presets);
  renderDescriptionPresets();

  // Visual feedback on save button
  const btn = elements.saveDescPreset;
  btn.textContent = "Saved!";
  btn.classList.add("saved");
  setTimeout(() => {
    btn.textContent = "+ Save as preset";
    btn.classList.remove("saved");
  }, 1500);
}

async function removeDescriptionPreset(index) {
  const presets = await getDescriptionPresets();
  presets.splice(index, 1);
  await saveDescriptionPresets(presets);
  renderDescriptionPresets();
}

async function editDescriptionPreset(index) {
  const presets = await getDescriptionPresets();
  const chip = elements.presetDescriptions.querySelector(`.preset-chip[data-index="${index}"]`);
  if (!chip || !presets[index]) return;

  // Switch chip to edit mode
  chip.classList.add("editing");
  chip.innerHTML = `
    <input type="text" class="preset-edit-input" value="${escapeHtml(presets[index])}" maxlength="200">
    <span class="preset-actions" style="opacity:1;max-width:50px;">
      <button class="preset-action-btn preset-save-edit" title="Save">&#10003;</button>
      <button class="preset-action-btn preset-cancel-edit" title="Cancel">&#10005;</button>
    </span>
  `;

  const input = chip.querySelector(".preset-edit-input");
  input.focus();
  input.select();

  const saveEdit = async () => {
    const newValue = input.value.trim();
    if (newValue && newValue !== presets[index]) {
      // Check for duplicates
      if (presets.includes(newValue)) {
        input.style.borderBottom = "2px solid #ff8f7a";
        return;
      }
      presets[index] = newValue;
      await saveDescriptionPresets(presets);
    }
    renderDescriptionPresets();
  };

  chip.querySelector(".preset-save-edit").addEventListener("click", (e) => {
    e.stopPropagation();
    saveEdit();
  });

  chip.querySelector(".preset-cancel-edit").addEventListener("click", (e) => {
    e.stopPropagation();
    renderDescriptionPresets();
  });

  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      saveEdit();
    } else if (e.key === "Escape") {
      renderDescriptionPresets();
    }
  });

  input.addEventListener("click", (e) => e.stopPropagation());
}

function requestDeletePreset(index, chipElement) {
  // If already confirming, ignore
  if (chipElement.classList.contains("confirm-delete")) return;

  chipElement.classList.add("confirm-delete");

  const actionsEl = chipElement.querySelector(".preset-actions");
  actionsEl.innerHTML = `
    <span class="preset-confirm-btns">
      <button class="preset-confirm-btn confirm-yes" title="Confirm delete">Del</button>
      <button class="preset-confirm-btn confirm-no" title="Cancel">No</button>
    </span>
  `;

  const textEl = chipElement.querySelector(".preset-text");
  textEl.textContent = "Delete?";

  actionsEl.querySelector(".confirm-yes").addEventListener("click", (e) => {
    e.stopPropagation();
    removeDescriptionPreset(index);
  });

  actionsEl.querySelector(".confirm-no").addEventListener("click", (e) => {
    e.stopPropagation();
    renderDescriptionPresets();
  });

  // Auto-cancel after 3 seconds
  setTimeout(() => {
    if (chipElement.classList.contains("confirm-delete")) {
      renderDescriptionPresets();
    }
  }, 3000);
}

async function renderDescriptionPresets() {
  const presets = await getDescriptionPresets();

  if (presets.length === 0) {
    elements.presetDescriptions.innerHTML = "";
    return;
  }

  elements.presetDescriptions.innerHTML = presets
    .map((desc, i) => {
      const displayText = desc.length > 25 ? desc.slice(0, 25) + "\u2026" : desc;
      const textHtml = escapeHtml(displayText);
      const fullHtml = escapeHtml(desc);
      return `
        <span class="preset-chip" data-index="${i}" title="${fullHtml}">
          <span class="preset-text">${textHtml}</span>
          <span class="preset-actions">
            <button class="preset-action-btn preset-edit-btn" title="Edit">\u270E</button>
            <button class="preset-action-btn preset-delete-btn" title="Delete">\u00D7</button>
          </span>
        </span>
      `;
    })
    .join("");

  // Click preset to fill description
  elements.presetDescriptions.querySelectorAll(".preset-chip").forEach(chip => {
    chip.addEventListener("click", async (e) => {
      if (e.target.closest(".preset-action-btn")) return;
      if (chip.classList.contains("editing") || chip.classList.contains("confirm-delete")) return;
      const presets = await getDescriptionPresets();
      const idx = parseInt(chip.dataset.index);
      if (presets[idx]) {
        elements.worklogDesc.value = presets[idx];
        // Brief highlight to confirm selection
        chip.style.background = "rgba(87, 226, 176, 0.18)";
        chip.style.borderColor = "#57e2b0";
        setTimeout(() => {
          chip.style.background = "";
          chip.style.borderColor = "";
        }, 400);
      }
    });
  });

  // Edit buttons
  elements.presetDescriptions.querySelectorAll(".preset-edit-btn").forEach(btn => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const chip = btn.closest(".preset-chip");
      editDescriptionPreset(parseInt(chip.dataset.index));
    });
  });

  // Delete buttons
  elements.presetDescriptions.querySelectorAll(".preset-delete-btn").forEach(btn => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const chip = btn.closest(".preset-chip");
      requestDeletePreset(parseInt(chip.dataset.index), chip);
    });
  });
}

// ===== Git Repo Bindings (per exact ticket) =====
//
// Maps ONE exact ticket key to a local repo path, so the AI suggestion
// (below) knows which repo to pull that day's commits from. Not per
// project-prefix: a shared request-queue project can span several services
// each with their own repo, so there is no way to derive the right repo from
// a ticket key alone — see services/gitrepos.js's header. Binding happens
// inline under the selected ticket (updateGitRepoIndicator); this settings
// list is just for reviewing/removing what's already bound.

async function renderGitRepoList() {
  const bindings = await getGitRepoBindings();
  if (bindings.length === 0) {
    elements.gitRepoList.innerHTML = "";
  } else {
    elements.gitRepoList.innerHTML = bindings
      .map(b => `
        <div class="git-repo-row" data-ticket-key="${escapeHtml(b.ticketKey)}">
          <span class="git-repo-key">${escapeHtml(b.ticketKey)}</span>
          <span class="git-repo-path" title="${escapeHtml(b.path)}">${escapeHtml(b.path)}</span>
          <button class="git-repo-remove" title="Remove binding">&times;</button>
        </div>`)
      .join("");

    elements.gitRepoList.querySelectorAll(".git-repo-row").forEach(row => {
      row.querySelector(".git-repo-remove").addEventListener("click", async () => {
        await removeGitRepoBinding(row.dataset.ticketKey);
        renderGitRepoList();
      });
    });
  }

  // Bindings may have just changed out from under whichever ticket is
  // currently selected — keep the indicator honest.
  updateGitRepoIndicator();
}

// Surfaces, right next to the selected ticket, whether it actually resolves
// to a bound repo — this is the thing that was missing when a prefix typo
// silently produced a binding that matched nothing: there was no way to see
// that from the log view, only by cross-checking the settings list. When
// unbound, this doubles as the bind UI itself (quick-pick a recent repo, or
// type a new path) rather than sending you off to settings.
async function updateGitRepoIndicator() {
  if (!elements.gitRepoIndicator) return;

  if (!selectedTicket || !elements.aiSuggestEnabled.checked) {
    elements.gitRepoIndicator.style.display = "none";
    elements.gitRepoQuickbind.style.display = "none";
    elements.gitRepoNewpathRow.style.display = "none";
    return;
  }

  const bindings = await getGitRepoBindings();
  const repoPath = matchRepoPath(selectedTicket.key, bindings);

  elements.gitRepoIndicator.style.display = "block";
  elements.gitRepoNewpathRow.style.display = "none";
  elements.gitRepoNewpathInput.value = "";

  if (repoPath) {
    const repoName = repoPath.split("/").filter(Boolean).pop() || repoPath;
    elements.gitRepoIndicatorText.textContent = `🔗 Git: ${repoName}`;
    elements.gitRepoIndicator.className = "git-repo-indicator matched";
    elements.gitRepoIndicator.title = repoPath;
    elements.gitRepoQuickbind.style.display = "none";
  } else {
    elements.gitRepoIndicatorText.textContent =
      `No git repo linked for ${selectedTicket.key} — AI suggestion won't include commits`;
    elements.gitRepoIndicator.className = "git-repo-indicator unmatched";
    elements.gitRepoIndicator.title = "";
    elements.gitRepoQuickbind.style.display = "block";
    populateGitRepoQuickpick(bindings);
  }
}

function populateGitRepoQuickpick(bindings) {
  const options = ['<option value="">Link this ticket to a repo…</option>'];
  for (const path of recentRepoPaths(bindings)) {
    options.push(`<option value="${escapeHtml(path)}">${escapeHtml(path)}</option>`);
  }
  options.push('<option value="__new__">+ New path…</option>');
  elements.gitRepoQuickpick.innerHTML = options.join("");
}

async function bindSelectedTicketToRepo(path) {
  if (!selectedTicket) return;
  try {
    await setGitRepoBinding(selectedTicket.key, path);
    updateGitRepoIndicator();
    renderGitRepoList();
  } catch (err) {
    elements.gitRepoIndicatorText.textContent = sanitizeString(err.message, 150);
  }
}

function handleGitRepoQuickpickChange() {
  const value = elements.gitRepoQuickpick.value;
  if (!value) return;
  if (value === "__new__") {
    elements.gitRepoNewpathRow.style.display = "flex";
    elements.gitRepoNewpathInput.focus();
    return;
  }
  bindSelectedTicketToRepo(value);
}

function confirmGitRepoNewPath() {
  const path = elements.gitRepoNewpathInput.value.trim();
  if (!path) return;
  bindSelectedTicketToRepo(path);
}

// ===== AI Suggested Description (local Ollama) =====

const AI_SUGGEST_TIMEOUT_MS = 30000; // longer than background's own OLLAMA_TIMEOUT (25s)
let isGeneratingSuggestion = false;

// That ticket's git commits for the given date, from whichever repo its
// prefix is bound to. Never throws: no binding, no native host, or a git
// error should all just mean "no git context for this suggestion" rather
// than blocking it — the AI suggestion is still useful from ticket +
// past-description context alone.
async function getGitCommitsForTicket(ticketKey, date) {
  try {
    const bindings = await getGitRepoBindings();
    const repoPath = matchRepoPath(ticketKey, bindings);
    if (!repoPath) return [];
    return await gitlog.getCommits(repoPath, date);
  } catch (err) {
    console.error("[git-commits]", err);
    return [];
  }
}

// This ticket's own past descriptions, most recent first, deduped — pulled
// from the local worklog cache (last CACHE_MAX_DAYS days) so the model
// matches how this user actually phrases entries on this ticket instead of
// writing generic filler. No extra API call: the cache is already populated
// by ordinary use of the daily/month views.
async function getPastDescriptionsForTicket(ticketKey, limit = 5) {
  const cache = await getWorklogCache();
  const dates = Object.keys(cache).sort().reverse();
  const seen = new Set();
  const result = [];

  for (const date of dates) {
    const worklogs = cache[date]?.worklogs;
    if (!worklogs) continue;
    for (const log of worklogs) {
      if (log.ticketKey !== ticketKey) continue;
      const comment = (log.comment || "").trim();
      if (!comment || seen.has(comment)) continue;
      seen.add(comment);
      result.push(comment);
      if (result.length >= limit) return result;
    }
  }
  return result;
}

async function generateAiSuggestion() {
  if (isGeneratingSuggestion) return;
  if (!selectedTicket) {
    showStatus("Select a ticket first", "error");
    return;
  }

  isGeneratingSuggestion = true;
  elements.aiSuggestBtn.disabled = true;
  const originalText = elements.aiSuggestBtn.textContent;
  elements.aiSuggestBtn.textContent = "生成中…";

  try {
    const pastDescriptions = await getPastDescriptionsForTicket(selectedTicket.key);
    const gitCommits = await getGitCommitsForTicket(selectedTicket.key, elements.workDate.value);
    const duration = calculateDurationMinutes();
    const durationLabel = duration > 0 ? formatMinutes(duration) : "（尚未設定）";

    const suggestion = await withTimeout(
      suggestDescription({
        ticketKey: selectedTicket.key,
        ticketSummary: selectedTicket.summary,
        durationLabel,
        pastDescriptions,
        gitCommits
      }),
      AI_SUGGEST_TIMEOUT_MS,
      "AI 建議逾時 — 確認 Ollama 是否還在跑，或稍後再試一次"
    );

    elements.worklogDesc.value = suggestion;
    elements.worklogDesc.focus();
  } catch (err) {
    console.error("[ai-suggest]", err);
    const detail = sanitizeString((err && err.message) || String(err), 200);
    const hint = err instanceof OllamaError
      ? detail
      : `${detail}（確認本機 Ollama 已啟動、且 OLLAMA_ORIGINS 允許這個擴充功能）`;
    showStatus(`AI 建議失敗: ${hint}`, "error");
  } finally {
    isGeneratingSuggestion = false;
    elements.aiSuggestBtn.disabled = false;
    elements.aiSuggestBtn.textContent = originalText;
  }
}

// ===== Last Unlogged Day =====

function isWeekend(date) {
  const day = date.getDay();
  return day === 0 || day === 6;
}

// Standalone worklog fetcher - does NOT use currentRequestId so it won't be
// cancelled by concurrent scheduleWorklogLoad/refresh calls
async function getLoggedMinutesForDate(dateStr, accountId, domain) {
  // Check cache first
  const cached = await getCachedWorklogs(dateStr);
  if (cached) return cached.totalMinutes;

  // Query Jira directly (no currentRequestId dependency)
  try {
    let ticketKeys = [];

    // Try JQL search for worklogs on this date
    try {
      const jql = `worklogDate = "${dateStr}" AND worklogAuthor = currentUser()`;
      const searchResponse = await jiraSearchIssues(domain, jql, ["key"], 50);
      if (searchResponse.ok) {
        const searchResult = await searchResponse.json();
        ticketKeys = (searchResult.issues || []).map(iss => iss.key);
      }
    } catch (e) {
      // JQL search failed, continue with recent tickets
    }

    // Also include recent tickets (same as loadWorklogsForDate)
    const stored = await browser.storage.local.get(["recentTickets"]);
    const recentTickets = stored.recentTickets || [];
    ticketKeys = [...new Set([...ticketKeys, ...recentTickets])];

    if (ticketKeys.length === 0) return 0;

    // Fetch worklogs directly without fetchWorklogsForDate (avoids currentRequestId race)
    let totalSeconds = 0;
    const worklogs = [];

    for (const ticketKey of ticketKeys.slice(0, 30)) {
      try {
        const response = await jiraFetch(
          `https://${domain}/rest/api/3/issue/${ticketKey}/worklog?maxResults=5000`
        );
        if (!response.ok) continue;

        const data = await response.json();
        for (const log of data.worklogs || []) {
          if (log.author?.accountId === accountId && log.started?.startsWith(dateStr)) {
            const minutes = Math.round((log.timeSpentSeconds || 0) / 60);
            totalSeconds += log.timeSpentSeconds || 0;
            worklogs.push({
              id: log.id,
              ticketKey,
              minutes,
              comment: extractCommentText(log.comment),
              started: log.started
            });
          }
        }
      } catch (err) {
        // Skip failed tickets
      }
    }

    const totalMinutes = Math.round(totalSeconds / 60);
    worklogs.sort((a, b) => (a.started || "").localeCompare(b.started || ""));
    await setCachedWorklogs(dateStr, worklogs, totalMinutes);
    return totalMinutes;
  } catch (e) {
    return 0;
  }
}

async function jumpToLastUnloggedDay() {
  const domain = await getJiraDomain();
  if (!domain) {
    showStatus("Please login first", "error");
    return;
  }

  elements.lastUnloggedDay.disabled = true;
  elements.lastUnloggedDay.textContent = "Connecting...";

  try {
    // Get current user
    const meResponse = await jiraFetch(`https://${domain}/rest/api/3/myself`);
    if (!meResponse.ok) {
      showStatus("Failed to get user info", "error");
      return;
    }
    const me = await meResponse.json();
    const accountId = me.accountId;

    // Strategy: search backwards from yesterday, skipping weekends.
    // Track the OLDEST under-logged day (<target). Stop when we hit a
    // fully-logged day (>=target) — that's the boundary.
    // e.g. dates: 6(8h), 9(0h), 10(3h) → oldest under-logged = 9
    const today = new Date();
    let checkDate = new Date(today);
    checkDate.setDate(checkDate.getDate() - 1);
    let oldestUnloggedDate = null;

    for (let i = 0; i < 30; i++) {
      // Skip weekends
      while (isWeekend(checkDate)) {
        checkDate.setDate(checkDate.getDate() - 1);
      }

      const dateStr = checkDate.toISOString().split("T")[0];
      elements.lastUnloggedDay.textContent = `Checking ${dateStr}...`;
      const totalMinutes = await getLoggedMinutesForDate(dateStr, accountId, domain);
      const status = totalMinutes >= dailyHoursTarget * 60 ? "full" : `${formatMinutes(totalMinutes)}`;
      elements.lastUnloggedDay.textContent = `${dateStr}: ${status}`;

      if (totalMinutes < dailyHoursTarget * 60) {
        // Under-logged day — track as candidate, keep searching older days
        oldestUnloggedDate = dateStr;
      } else {
        // Fully-logged day — this is the boundary, stop
        break;
      }

      checkDate.setDate(checkDate.getDate() - 1);
    }

    if (oldestUnloggedDate) {
      elements.workDate.value = oldestUnloggedDate;
      updateDateLabel();
      scheduleWorklogLoad(oldestUnloggedDate);
    } else {
      showStatus("All recent workdays are fully logged", "info");
    }
  } catch (err) {
    showStatus(`Error: ${sanitizeString(err.message, 100)}`, "error");
  } finally {
    elements.lastUnloggedDay.disabled = false;
    elements.lastUnloggedDay.textContent = "Last unlogged day";
  }
}

// ── Overview Mode ─────────────────────────────────────────────────────────────

function showOverviewPage() {
  elements.mainPage.style.display = "none";
  elements.overviewPage.style.display = "block";
  renderMonthCalendar();
  loadMonthOverview(overviewYear, overviewMonth);
}

function showDailyPage(dateStr) {
  elements.overviewPage.style.display = "none";
  elements.mainPage.style.display = "block";
  if (dateStr && typeof dateStr === "string") {
    elements.workDate.value = dateStr;
    updateDateLabel();
    scheduleWorklogLoad(dateStr);
  }
}

function navigateOverviewMonth(delta) {
  overviewMonth += delta;
  if (overviewMonth > 11) { overviewMonth = 0; overviewYear++; }
  if (overviewMonth < 0)  { overviewMonth = 11; overviewYear--; }
  transitionCalendar(() => {
    overviewDayStats = {};
    renderMonthCalendar();
    loadMonthOverview(overviewYear, overviewMonth);
  });
}

// Blur + fade the calendar out, swap its contents mid-fade, then ease it back
// in — so replacing the grid on month navigation glides instead of snapping.
// (The class lives on #overview-calendar; renderMonthCalendar only replaces
// that element's innerHTML, so the class and its transition survive the swap.)
function transitionCalendar(swap) {
  const cal = elements.overviewCalendar;
  const reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (!cal || reduce) {
    swap();
    return;
  }
  cal.classList.add("switching");
  // Swap content once the blur-out has fully played (matches the 0.2s CSS
  // transition), then remove the class to blur back in — a constant 0.2s
  // each way, not a variable delay.
  setTimeout(() => {
    swap();
    requestAnimationFrame(() => cal.classList.remove("switching"));
  }, 200);
}

// A day counts as met once its logged time is within the wiggle margin of the
// target (2*wiggle per entry), matching the daily view's completion tolerance.
function isDayMet(stats) {
  if (!stats || !stats.loaded || stats.minutes <= 0) return false;
  const tol = wiggleEnabled ? 2 * wiggleMaxMinutes * Math.max(1, stats.count || 1) : 0;
  return stats.minutes >= dailyHoursTarget * 60 - tol;
}

// Tracks which month's DOM the grid currently holds, so a same-month
// re-render (cache overlay landing, then the live Jira fetch landing on top
// of that) updates the existing cells in place instead of tearing the whole
// grid down and rebuilding it from an HTML string — that innerHTML rebuild on
// every stats update, sometimes minutes after the month itself finished
// blurring in, is what read as an unrelated flash/reframe.
let renderedOverviewMonthKey = null;

function renderMonthCalendar() {
  const monthKey = `${overviewYear}-${overviewMonth}`;
  if (monthKey !== renderedOverviewMonthKey) {
    buildMonthCalendarSkeleton();
    renderedOverviewMonthKey = monthKey;
  }
  updateMonthCalendarStats();
}

// Structure only: DOW headers + one cell per day, each with a stable
// data-date and an always-present (possibly empty) .overview-day-hours span.
// Built once per month so later stats passes never add/remove/replace nodes.
function buildMonthCalendarSkeleton() {
  const monthNames = [
    "January","February","March","April","May","June",
    "July","August","September","October","November","December"
  ];
  elements.overviewMonthLabel.textContent = `${monthNames[overviewMonth]} ${overviewYear}`;

  const numDays = new Date(overviewYear, overviewMonth + 1, 0).getDate();
  const firstDow = new Date(overviewYear, overviewMonth, 1).getDay();
  const startOffset = (firstDow + 6) % 7; // Mon=0 … Sun=6
  const today = new Date().toISOString().split("T")[0];

  let html = "";
  const dowLabels = ["M","T","W","T","F","S","S"];
  for (const d of dowLabels) {
    html += `<div class="overview-dow">${d}</div>`;
  }
  for (let i = 0; i < startOffset; i++) {
    html += `<div class="overview-day overview-day-empty"></div>`;
  }
  for (let d = 1; d <= numDays; d++) {
    const dateStr = `${overviewYear}-${String(overviewMonth + 1).padStart(2,"0")}-${String(d).padStart(2,"0")}`;
    const isFuture = dateStr > today;
    const dataAttr = !isFuture ? `data-date="${escapeHtml(dateStr)}"` : "";
    html += `<div class="overview-day" data-day="${d}" ${dataAttr}>` +
      `<span class="overview-day-num">${d}</span>` +
      `<span class="overview-day-hours"></span>` +
      `</div>`;
  }

  elements.overviewCalendar.innerHTML = html;

  // Click handlers for non-future days — bound once, here, not re-bound on
  // every stats update (the nodes they're bound to now persist).
  elements.overviewCalendar.querySelectorAll(".overview-day[data-date]").forEach(cell => {
    cell.addEventListener("click", () => showDailyPage(cell.dataset.date));
  });

  // The hold-last-value rule in updateMonthCalendarStats only applies within
  // a month (repeated stats passes as cache/fetch data lands); a genuine
  // month change must still clear the pills here, once, or the new month
  // would start out showing the previous month's met/partial/missed counts.
  elements.overviewSummary.innerHTML = "";
}

// Content only: updates each existing cell's class + hour label from
// overviewDayStats, and the summary pills. Safe to call as often as stats
// change (cache overlay, live fetch landing) — never touches DOM structure.
function updateMonthCalendarStats() {
  const today = new Date().toISOString().split("T")[0];
  const numDays = new Date(overviewYear, overviewMonth + 1, 0).getDate();

  let metCount = 0, partialCount = 0, missedCount = 0;
  let totalLoggedMinutes = 0;
  let totalWorkingDays = 0;

  for (let d = 1; d <= numDays; d++) {
    const dateStr = `${overviewYear}-${String(overviewMonth + 1).padStart(2,"0")}-${String(d).padStart(2,"0")}`;
    const cell = elements.overviewCalendar.querySelector(`.overview-day[data-day="${d}"]`);
    if (!cell) continue;

    const dow = new Date(overviewYear, overviewMonth, d).getDay();
    const isWeekend = dow === 0 || dow === 6;
    const isFuture = dateStr > today;
    const isToday = dateStr === today;
    const stats = overviewDayStats[dateStr];

    if (!isWeekend) totalWorkingDays++;
    if (stats && stats.loaded) totalLoggedMinutes += stats.minutes;

    let cls = "overview-day";
    if (isToday) cls += " overview-day-today";
    if (isFuture) {
      cls += " overview-day-future";
      if (isWeekend) cls += " day-weekend";
    } else if (isWeekend) {
      cls += " day-weekend";
    } else if (stats && stats.loaded) {
      if (isDayMet(stats)) {
        cls += " day-met";
        metCount++;
      } else if (stats.minutes > 0) {
        cls += " day-partial";
        partialCount++;
      } else {
        cls += " day-missed";
        missedCount++;
      }
    } else {
      cls += " day-no-data";
    }
    cell.className = cls;

    const hoursEl = cell.querySelector(".overview-day-hours");
    if (stats && stats.loaded) {
      const h = Math.floor(stats.minutes / 60);
      const m = stats.minutes % 60;
      hoursEl.textContent = m > 0 ? `${h}h${m}m` : `${h}h`;
      hoursEl.style.color = isDayMet(stats)
        ? "#57e2b0"
        : stats.minutes > 0 ? "#ffd166" : "#ff8f7a";
    } else if (!isFuture && !isWeekend) {
      hoursEl.textContent = "?";
      hoursEl.style.color = "rgba(255,255,255,0.4)";
    } else {
      hoursEl.textContent = "";
    }
  }

  // Total logged vs. target for the whole month (just for fun — not gated on
  // any API call, purely derived from whatever's in overviewDayStats so far)
  if (elements.overviewHoursSummary) {
    const targetMinutes = totalWorkingDays * dailyHoursTarget * 60;
    elements.overviewHoursSummary.innerHTML =
      `<span class="overview-hours-logged">${formatMinutes(totalLoggedMinutes)}</span>` +
      `<span class="overview-hours-sep">/</span>` +
      `<span class="overview-hours-target">${formatMinutes(targetMinutes)} target</span>`;
  }

  // Summary pills. Held at their last value rather than cleared to "" when
  // nothing's loaded yet (matches the hold()-not-snap rule in damp.js) — a
  // same-month re-render that hasn't found any stats YET should leave the
  // pills as they were rather than collapsing them to nothing and popping
  // them back a moment later.
  const totalLoaded = Object.values(overviewDayStats).filter(s => s.loaded).length;
  if (totalLoaded > 0) {
    elements.overviewSummary.innerHTML =
      `<span class="overview-stat"><span class="overview-stat-dot" style="background:#57e2b0"></span>${metCount} met</span>` +
      `<span class="overview-stat"><span class="overview-stat-dot" style="background:#ffd166"></span>${partialCount} partial</span>` +
      `<span class="overview-stat"><span class="overview-stat-dot" style="background:#ff8f7a"></span>${missedCount} missed</span>`;
  }
}

async function loadMonthOverview(year, month, forceRefresh = false) {
  // Stamp this call. A newer navigation bumps overviewRequestId and is free
  // to start its own fetch immediately — this one is left to finish
  // naturally (the network request itself isn't aborted), but every
  // render/status write below checks isStale() first, so whatever it
  // eventually finds out never overwrites what's now on screen.
  const requestId = ++overviewRequestId;
  const isStale = () => requestId !== overviewRequestId;

  overviewLoadsPending++;
  elements.overviewReloadBtn.disabled = true;
  // One finally for the WHOLE call, wrapping every exit path (including the
  // isStale() early-returns below) — overviewLoadsPending must decrement
  // exactly once per call regardless of which branch it left through, or a
  // stale request that exits early leaks a permanently-disabled button.
  try {
    await loadMonthOverviewBody(year, month, forceRefresh, isStale);
  } finally {
    overviewLoadsPending = Math.max(0, overviewLoadsPending - 1);
    if (overviewLoadsPending === 0) elements.overviewReloadBtn.disabled = false;
  }
}

async function loadMonthOverviewBody(year, month, forceRefresh, isStale) {
  const pad = n => String(n).padStart(2, "0");
  const startDate = `${year}-${pad(month + 1)}-01`;
  const lastDay = new Date(year, month + 1, 0).getDate();
  const endDate = `${year}-${pad(month + 1)}-${pad(lastDay)}`;
  const today = new Date().toISOString().split("T")[0];
  const monthScope = `month:${year}-${pad(month + 1)}`;

  // Load from cache first. Primary source is the per-month snapshot (survives
  // the daily cache's 20-day eviction and month-to-month navigation). Then
  // overlay any individual days still present in the daily worklog cache —
  // those may be fresher if a day was just viewed/edited in the daily view.
  // getCachedWorklogs is the same validated reader the daily view uses
  // (derives the total from the worklogs array, so a stale stored total
  // can't make a day silently drop out).
  const monthSnapshot = await getCachedMonthStats(monthScope);
  if (monthSnapshot) {
    for (const [dateStr, s] of Object.entries(monthSnapshot)) {
      overviewDayStats[dateStr] = { minutes: s.minutes, count: s.count, loaded: true };
    }
  }
  const cacheCursor = new Date(startDate);
  const cacheEnd = new Date(endDate);
  while (cacheCursor <= cacheEnd) {
    const cacheDateStr = cacheCursor.toISOString().split("T")[0];
    const cachedDay = await getCachedWorklogs(cacheDateStr);
    if (cachedDay) {
      overviewDayStats[cacheDateStr] = {
        minutes: cachedDay.totalMinutes,
        count: cachedDay.worklogs.length,
        loaded: true
      };
    }
    cacheCursor.setDate(cacheCursor.getDate() + 1);
  }
  // A newer navigation already owns the screen — this pass's cache overlay
  // still happened (harmless, keyed by absolute date), but rendering with it
  // now would just repaint the CURRENT month using data that arrived for a
  // request nobody's waiting on anymore.
  if (isStale()) return;
  renderMonthCalendar();

  // Skip the live fetch (myself + JQL search + one worklog request per
  // ticket) if we already fetched this month within the guard window and
  // nothing has been mutated since. The reload button always sets
  // forceRefresh to bypass this.
  if (!forceRefresh && await isScopeFresh(monthScope)) {
    if (isStale()) return;
    const cachedAt = await getCachedMonthTimestamp(monthScope);
    const when = cachedAt ? ` · updated ${formatRelativeTime(cachedAt)}` : "";
    showOverviewStatus(`Cached${when} (tap ↻ to refresh)`, "info");
    return;
  }

  // Fetch from API
  if (isStale()) return;
  showOverviewStatus("Loading from Jira...", "loading");
  try {
    const domain = await getJiraDomain();
    if (!domain) { if (!isStale()) showOverviewStatus("Not logged in", "error"); return; }

    const meResp = await jiraFetch(`https://${domain}/rest/api/3/myself`);
    if (!meResp.ok) { if (!isStale()) showOverviewStatus("Connection failed", "error"); return; }
    const me = await meResp.json();
    const accountId = me.accountId;

    // Single JQL to get all tickets with worklogs this month
    const jql = `worklogDate >= "${startDate}" AND worklogDate <= "${endDate}" AND worklogAuthor = currentUser()`;
    const searchResp = await jiraSearchIssues(domain, jql, ["key"], 100);
    if (!searchResp.ok) { if (!isStale()) showOverviewStatus("Failed to fetch month data", "error"); return; }

    const searchResult = await searchResp.json();
    const ticketKeys = (searchResult.issues || []).map(i => i.key);

    // Accumulate worklogs per day
    const dayAccum = {}; // { date: { seconds, worklogs[] } }

    for (const ticketKey of ticketKeys) {
      try {
        const resp = await jiraFetch(
          `https://${domain}/rest/api/3/issue/${ticketKey}/worklog?maxResults=5000`
        );
        if (!resp.ok) continue;
        const data = await resp.json();

        for (const log of data.worklogs || []) {
          if (log.author?.accountId !== accountId) continue;
          const logDate = log.started?.split("T")[0];
          if (!logDate || logDate < startDate || logDate > endDate) continue;

          if (!dayAccum[logDate]) dayAccum[logDate] = { seconds: 0, worklogs: [] };
          const minutes = Math.round((log.timeSpentSeconds || 0) / 60);
          dayAccum[logDate].seconds += log.timeSpentSeconds || 0;
          dayAccum[logDate].worklogs.push({
            id: log.id,
            ticketKey,
            minutes,
            comment: extractCommentText(log.comment),
            started: log.started
          });
        }
      } catch (e) {
        // skip failed ticket
      }
    }

    // Write results to overviewDayStats and cache
    for (const [date, { seconds, worklogs }] of Object.entries(dayAccum)) {
      const totalMinutes = Math.round(seconds / 60);
      overviewDayStats[date] = { minutes: totalMinutes, count: worklogs.length, loaded: true };
      const sorted = worklogs.sort((a, b) => (a.started || "").localeCompare(b.started || ""));
      await setCachedWorklogs(date, sorted, totalMinutes);
    }

    // Mark weekdays up to today with no worklogs as 0-minute loaded. This
    // MUST also persist to the worklog cache (setCachedWorklogs), not just
    // overviewDayStats in-memory — otherwise the confirmed-zero knowledge
    // evaporates the moment the popup closes. Next time the fetch guard
    // serves this month from cache (skipping the live fetch entirely), only
    // days that had real worklogs were ever persisted, so every previously
    // zero-filled day reverts to "no data" (?) instead of staying "missed" —
    // exactly the bug where only a couple of real-data days ever show up.
    const cursor = new Date(startDate);
    const endLimit = new Date(Math.min(new Date(endDate), new Date(today)));
    while (cursor <= endLimit) {
      const dateStr = cursor.toISOString().split("T")[0];
      const dow = cursor.getDay();
      if (dow !== 0 && dow !== 6 && !overviewDayStats[dateStr]) {
        overviewDayStats[dateStr] = { minutes: 0, count: 0, loaded: true };
        await setCachedWorklogs(dateStr, [], 0);
      }
      cursor.setDate(cursor.getDate() + 1);
    }

    // Persist the whole month as one snapshot, keyed by month — independent
    // of the daily cache's 20-day rolling eviction, so navigating to another
    // month and back doesn't lose it. This is what the guard-served reload
    // reads from.
    const snapshot = {};
    for (const [dateStr, s] of Object.entries(overviewDayStats)) {
      if (dateStr >= startDate && dateStr <= endDate && s.loaded) {
        snapshot[dateStr] = { minutes: s.minutes, count: s.count };
      }
    }
    await setCachedMonthStats(monthScope, snapshot);

    await markScopeFetched(monthScope);
    // Everything above (cache writes, month snapshot, fetch guard) is valid
    // and worth keeping regardless of staleness — only the actual repaint of
    // whatever's on screen right now needs to be current-request-only.
    if (isStale()) return;
    renderMonthCalendar();

    const loggedDays = Object.keys(dayAccum).length;
    showOverviewStatus(
      loggedDays > 0
        ? `${ticketKeys.length} ticket${ticketKeys.length !== 1 ? "s" : ""}, ${loggedDays} day${loggedDays !== 1 ? "s" : ""} logged`
        : "No worklogs found this month",
      "info"
    );
  } catch (err) {
    if (!isStale()) showOverviewStatus(`Error: ${sanitizeString(err.message, 100)}`, "error");
  }
}

function showOverviewStatus(message, type) {
  elements.overviewStatus.textContent = message;
  elements.overviewStatus.className = `worklog-load-status ${type}`;
}
