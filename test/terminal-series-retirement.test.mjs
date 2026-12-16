import assert from "node:assert/strict";
import test from "node:test";
import { finiteSeriesHasNoFutureLiveInstances } from "../dist/terminal-series-retirement.js";

function master(recurrence = ["RRULE:FREQ=WEEKLY;COUNT=4"]) {
  return { id: "master-1", status: "confirmed", iCalUID: "series-1", recurrence };
}

function instance(id, date, status = "confirmed") {
  return { id, recurringEventId: "master-1", status,
    ...(date ? { start: { dateTime: `${date}T09:00:00Z` } } : {}) };
}

test("finite series retirement needs a complete attributable inventory with no future live occurrence", () => {
  const now = Date.parse("2026-12-16T12:00:00Z");
  assert.equal(finiteSeriesHasNoFutureLiveInstances(master(), [instance("m_1", "2026-12-01")], now, "Europe/London"), true);
  assert.equal(finiteSeriesHasNoFutureLiveInstances(master(), [instance("m_1", "2026-12-01"),
    instance("m_2", "2026-12-17")], now, "Europe/London"), false);
  assert.equal(finiteSeriesHasNoFutureLiveInstances(master(), [instance("m_1", "2026-12-01"),
    instance("m_2", "2026-12-17", "cancelled")], now, "Europe/London"), true);
  assert.equal(finiteSeriesHasNoFutureLiveInstances(master(["RRULE:FREQ=WEEKLY"]),
    [instance("m_1", "2026-12-01")], now, "Europe/London"), false);
});

test("finite series retirement rejects malformed, duplicate, or unattributable instance evidence", () => {
  const now = Date.parse("2026-12-16T12:00:00Z");
  assert.equal(finiteSeriesHasNoFutureLiveInstances(master(["RRULE:FREQ=WEEKLY;UNTIL=20261301"]), [], now, "Europe/London"), false);
  assert.equal(finiteSeriesHasNoFutureLiveInstances(master(), [instance("m_1", "2026-12-01"),
    instance("m_1", "2026-12-01")], now, "Europe/London"), false);
  assert.equal(finiteSeriesHasNoFutureLiveInstances(master(), [{ ...instance("m_1", "2026-12-01"),
    recurringEventId: "other-master" }], now, "Europe/London"), false);
  assert.equal(finiteSeriesHasNoFutureLiveInstances(master(), [instance("m_1", undefined)], now, "Europe/London"), false);
});

test("all-day future occurrences are compared in the calendar time zone", () => {
  const now = Date.parse("2026-12-16T23:30:00Z");
  const allDay = { id: "day-1", recurringEventId: "master-1", status: "confirmed", start: { date: "2026-12-17" } };
  assert.equal(finiteSeriesHasNoFutureLiveInstances(master(), [allDay], now, "Pacific/Kiritimati"), true);
  assert.equal(finiteSeriesHasNoFutureLiveInstances(master(), [allDay], now, "America/Los_Angeles"), false);
});
