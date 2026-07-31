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
