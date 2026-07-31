// Pure-logic tests. No Mac, no Jira, no browser: node --test tests/
import test from "node:test";
import assert from "node:assert/strict";

import {
  isValidDate, isValidTime, isValidTicketKey,
  durationMinutes, formatStarted,
  toWorklogDraft, buildWorklogPayload,
  isAlreadyLogged, toCards, selectedMinutes, filterWorklogs
} from "../popup/services/worklog.js";

// Captured from the real host: native/cal_host --cli
const MEETINGS = [
  { subject: "研發應用(AI) 週會", startLocal: "10:30", endLocal: "11:30",
    showAs: "busy", calendar: "行事曆", uid: "A@1785292200", untitled: false },
  { subject: "", startLocal: "10:30", endLocal: "11:00",
    showAs: "busy", calendar: "行事曆", uid: "B@1785200000", untitled: true }
];

test("validators", () => {
  assert.ok(isValidDate("2026-07-29"));
  assert.ok(!isValidDate("2026-02-30"), "rejects a date that does not exist");
  assert.ok(!isValidDate("2026-7-9"));
  assert.ok(isValidTime("09:15") && isValidTime("23:59"));
  assert.ok(!isValidTime("24:00") && !isValidTime("9:15"));
  assert.ok(isValidTicketKey("ABC-123") && !isValidTicketKey("ABC123"));
});

test("durationMinutes", () => {
  assert.equal(durationMinutes("10:30", "11:30"), 60);
  assert.equal(durationMinutes("09:15", "12:00"), 165);
  assert.ok(durationMinutes("11:00", "10:00") < 0, "backwards pair is negative, not wrapped");
});

test("formatStarted matches Jira's required shape", () => {
  const started = formatStarted("2026-07-29", "10:30", 480);
  assert.equal(started, "2026-07-29T10:30:00.000+0800");
  // Three fractional digits, offset without a colon — ISO variants are rejected
  // by the API, so pin the exact shape.
  assert.match(started, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{4}$/);
  assert.equal(formatStarted("2026-07-29", "10:30", -330), "2026-07-29T10:30:00.000-0530");
  assert.equal(formatStarted("2026-07-29", "10:30", 0), "2026-07-29T10:30:00.000+0000");
  assert.equal(formatStarted("bad", "10:30", 480), null);
});

test("toWorklogDraft rejects bad rows instead of throwing", () => {
  const ok = toWorklogDraft(MEETINGS[0], "2026-07-29", 480);
  assert.deepEqual(ok.draft, {
    startedISO: "2026-07-29T10:30:00.000+0800",
    seconds: 3600, description: "研發應用(AI) 週會", uid: "A@1785292200"
  });

  assert.equal(toWorklogDraft({ startLocal: "11:00", endLocal: "10:00" }, "2026-07-29", 480).reason,
    "non-positive duration");
  assert.equal(toWorklogDraft({ startLocal: "x", endLocal: "10:00" }, "2026-07-29", 480).reason,
    "invalid time");
  assert.equal(toWorklogDraft(MEETINGS[0], "nope", 480).reason, "invalid date");
});

test("buildWorklogPayload omits an empty comment entirely", () => {
  const withText = buildWorklogPayload({ seconds: 3600, startedISO: "S", description: "hi" });
  assert.equal(withText.comment.content[0].content[0].text, "hi");
  assert.equal(withText.comment.type, "doc");

  const blank = buildWorklogPayload({ seconds: 3600, startedISO: "S", description: "" });
  assert.ok(!("comment" in blank), "empty ADF doc is rejected by Jira, so omit the field");
});

test("isAlreadyLogged is exact on instant and duration", () => {
  const draft = { startedISO: "2026-07-29T10:30:00.000+0800", seconds: 3600 };
  const logs = [{ started: "2026-07-29T10:30:00.000+0800", timeSpentSeconds: 3600 }];

  assert.ok(isAlreadyLogged(draft, logs));
  // Same instant written with a different offset still matches.
  assert.ok(isAlreadyLogged(draft, [{ started: "2026-07-29T02:30:00.000+0000", timeSpentSeconds: 3600 }]));
  // Same start, different length: a hand-edited log must not suppress it.
  assert.ok(!isAlreadyLogged(draft, [{ started: "2026-07-29T10:30:00.000+0800", timeSpentSeconds: 5400 }]));
  assert.ok(!isAlreadyLogged(draft, []));
});

test("toCards flags logged rows and deselects them", () => {
  const logs = [{ started: "2026-07-29T10:30:00.000+0800", timeSpentSeconds: 3600 }];
  const cards = toCards(MEETINGS, logs, "2026-07-29", 480);

  assert.equal(cards[0].alreadyLogged, true);
  assert.equal(cards[0].selected, false, "safe by default, but still listed");
  assert.equal(cards[1].alreadyLogged, false);
  assert.equal(cards[1].selected, true);
  assert.equal(cards[1].untitled, true);
  assert.equal(cards[1].subject, "");
  assert.equal(selectedMinutes(cards), 30);
});

test("filterWorklogs narrows to one author and one day", () => {
  const logs = [
    { author: { accountId: "me" }, started: "2026-07-29T10:30:00.000+0800", timeSpentSeconds: 3600 },
    { author: { accountId: "other" }, started: "2026-07-29T11:30:00.000+0800", timeSpentSeconds: 3600 },
    { author: { accountId: "me" }, started: "2026-07-28T10:30:00.000+0800", timeSpentSeconds: 3600 }
  ];
  assert.equal(filterWorklogs(logs, "me", "2026-07-29").length, 1);
  assert.equal(filterWorklogs(logs, "me", null).length, 2);
});

// --- gap filling ------------------------------------------------------------
import {
  minutesFromHHMM, hhmmFromMinutes, worklogInterval,
  mergeIntervals, busyIntervals, nextFreeSlot
} from "../popup/services/worklog.js";

test("time helpers round-trip", () => {
  assert.equal(minutesFromHHMM("10:30"), 630);
  assert.equal(hhmmFromMinutes(630), "10:30");
  assert.equal(hhmmFromMinutes(9 * 60), "09:00");
  assert.ok(Number.isNaN(minutesFromHHMM("nope")));
});

test("worklogInterval reads either duration field", () => {
  assert.deepEqual(
    worklogInterval({ started: "2026-07-29T10:30:00.000+0800", timeSpentSeconds: 3600 }),
    { start: 630, end: 690 });
  assert.deepEqual(
    worklogInterval({ started: "2026-07-29T10:30:00.000+0800", minutes: 30 }),
    { start: 630, end: 660 });
  assert.equal(worklogInterval({ started: "bad" }), null);
});

test("mergeIntervals collapses overlap and adjacency", () => {
  assert.deepEqual(
    mergeIntervals([{ start: 60, end: 120 }, { start: 100, end: 150 }, { start: 150, end: 180 }]),
    [{ start: 60, end: 180 }]);
  assert.deepEqual(
    mergeIntervals([{ start: 200, end: 240 }, { start: 60, end: 120 }]),
    [{ start: 60, end: 120 }, { start: 200, end: 240 }]);
});

test("meetings count as occupied whether or not they are logged yet", () => {
  const busy = busyIntervals({
    worklogs: [{ started: "2026-07-29T09:00:00.000+0800", timeSpentSeconds: 3600 }],
    meetings: [{ startLocal: "10:30", endLocal: "11:30" }]
  });
  assert.deepEqual(busy, [{ start: 540, end: 600 }, { start: 630, end: 690 }]);
});

test("nextFreeSlot stops at the next meeting instead of running through it", () => {
  // 10:30-11:30 meeting, nothing logged: the suggestion must end at 10:30.
  const slot = nextFreeSlot(busyIntervals({ meetings: [{ startLocal: "10:30", endLocal: "11:30" }] }));
  assert.deepEqual(slot, { start: 540, end: 630 });
});

test("nextFreeSlot fills the gap after a meeting, and never straddles lunch", () => {
  const busy = busyIntervals({
    worklogs: [{ started: "2026-07-29T09:00:00.000+0800", timeSpentSeconds: 5400 }],
    meetings: [{ startLocal: "10:30", endLocal: "11:30" }]
  });
  // 09:00-10:30 logged, 10:30-11:30 meeting -> next free is 11:30, capped at lunch.
  assert.deepEqual(nextFreeSlot(busy), { start: 690, end: 720 });
});

test("nextFreeSlot skips gaps shorter than the minimum", () => {
  const busy = busyIntervals({
    meetings: [{ startLocal: "09:00", endLocal: "10:00" }, { startLocal: "10:05", endLocal: "11:00" }]
  });
  // The 5-minute gap at 10:00 is not worth suggesting; next real slot is 11:00.
  assert.deepEqual(nextFreeSlot(busy), { start: 660, end: 720 });
});

test("nextFreeSlot returns null on a full day", () => {
  const busy = busyIntervals({ meetings: [{ startLocal: "09:00", endLocal: "18:00" }] });
  assert.equal(nextFreeSlot(busy), null);
});

test("afternoon meeting does not block a morning suggestion", () => {
  const busy = busyIntervals({ meetings: [{ startLocal: "15:00", endLocal: "16:00" }] });
  assert.deepEqual(nextFreeSlot(busy), { start: 540, end: 720 });
});

import { fitSessionAroundBusy } from "../popup/services/worklog.js";

test("importing a later meeting clamps the end but leaves the start alone", () => {
  // Start 09:00, meeting at 10:00 — still starting at 09:00.
  const busy = busyIntervals({ meetings: [{ startLocal: "10:00", endLocal: "11:00" }] });
  const fit = fitSessionAroundBusy(9 * 60, 12 * 60, busy);
  assert.equal(fit.start, 540, "start must not move for a meeting that is merely later");
  assert.equal(fit.end, 600, "end clamps to the meeting");
  assert.equal(fit.movedStart, false);
  assert.equal(fit.clampedEnd, true);
});

test("a start inside a meeting is the one case that moves it", () => {
  const busy = busyIntervals({ meetings: [{ startLocal: "09:00", endLocal: "10:00" }] });
  const fit = fitSessionAroundBusy(9 * 60 + 30, 12 * 60, busy);
  assert.equal(fit.start, 600, "09:30 sits inside the meeting, so it moves to 10:00");
  assert.equal(fit.movedStart, true);
});

test("a session that already ends before the next meeting is untouched", () => {
  const busy = busyIntervals({ meetings: [{ startLocal: "14:00", endLocal: "15:00" }] });
  const fit = fitSessionAroundBusy(9 * 60, 11 * 60, busy);
  assert.deepEqual([fit.start, fit.end, fit.clampedEnd], [540, 660, false]);
});

test("moving the start past a stale end produces a usable session", () => {
  const busy = busyIntervals({ meetings: [{ startLocal: "09:00", endLocal: "11:00" }] });
  const fit = fitSessionAroundBusy(9 * 60, 10 * 60, busy);
  assert.equal(fit.start, 660);
  assert.ok(fit.end > fit.start, "end must end up after the moved start");
});

// --- duplicate protection ---------------------------------------------------
import { applySessionMarks, sessionKey } from "../popup/services/worklog.js";

test("meetings posted this session stay marked across a re-import", () => {
  // Reproduces the report: Log all, re-import, Log all again -> duplicates.
  const fresh = toCards(MEETINGS, [], "2026-07-29", 480);
  assert.equal(fresh.every(c => c.selected), true, "nothing is marked before logging");

  const posted = new Set([sessionKey("ABC-123", "A@1785292200")]);
  const marked = applySessionMarks(fresh, posted, "ABC-123");

  assert.equal(marked[0].alreadyLogged, true);
  assert.equal(marked[0].selected, false, "must not be re-posted by Log all");
  assert.equal(marked[1].selected, true, "an unposted meeting stays available");
});

test("the same meeting on a different ticket is not a duplicate", () => {
  const fresh = toCards(MEETINGS, [], "2026-07-29", 480);
  const posted = new Set([sessionKey("ABC-123", "A@1785292200")]);
  const marked = applySessionMarks(fresh, posted, "XYZ-999");
  assert.equal(marked[0].selected, true, "logging to another ticket is legitimate");
});

test("applySessionMarks tolerates an empty or missing set", () => {
  const fresh = toCards(MEETINGS, [], "2026-07-29", 480);
  assert.equal(applySessionMarks(fresh, new Set(), "ABC-123")[0].selected, true);
  assert.equal(applySessionMarks(fresh, null, "ABC-123")[0].selected, true);
});
