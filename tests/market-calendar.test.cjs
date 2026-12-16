"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const calendar = require("../market-calendar.js");

function ist(value) {
  return new Date(value + "+05:30");
}

test("NSE regular cash session opens at 09:15 IST and closes at 15:30 IST", () => {
  assert.equal(calendar.getStatus(ist("2026-12-16T09:14")).code, "OUTSIDE_CASH_HOURS");
  assert.equal(calendar.getStatus(ist("2026-12-16T09:15")).open, true);
  assert.equal(calendar.getStatus(ist("2026-12-16T15:29")).open, true);
  assert.equal(calendar.getStatus(ist("2026-12-16T15:30")).code, "OUTSIDE_CASH_HOURS");
});

test("confirmed NSE 2026 weekday holidays block the session", () => {
  for (const day of [
    "2026-01-15", "2026-01-26", "2026-03-03", "2026-03-26",
    "2026-03-31", "2026-04-03", "2026-04-14", "2026-05-01",
    "2026-05-28", "2026-06-26", "2026-09-14", "2026-10-02",
    "2026-10-20", "2026-11-10", "2026-11-24", "2026-12-25"
  ]) {
    assert.equal(
      calendar.getStatus(ist(day + "T10:00")).code,
      "NSE_HOLIDAY",
      day + " must be closed"
    );
  }
});

test("weekends and the Muhurat special session never enable regular signals", () => {
  assert.equal(calendar.getStatus(ist("2026-12-19T10:00")).code, "WEEKEND");
  assert.equal(calendar.getStatus(ist("2026-11-08T18:30")).code, "SPECIAL_SESSION_BLOCKED");
});

test("an unpublished exchange calendar fails closed instead of guessing holidays", () => {
  const status = calendar.getStatus(ist("2027-01-05T10:00"));
  assert.equal(status.open, false);
  assert.equal(status.code, "CALENDAR_NOT_PUBLISHED");
  assert.match(status.reason, /2027/);
});

test("calendar uses India time even when the browser timezone differs", () => {
  const status = calendar.getStatus(new Date("2026-12-16T03:45:00.000Z"));
  assert.equal(status.date, "2026-12-16");
  assert.equal(status.open, true);
});
