import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyCalendarRule, classifyTodoistRule, occurrenceDates, compareOccurrenceSemantics,
  recurrenceCadenceMatchesAtDate,
} from "../dist/recurrence-semantics.js";

const london = { timeZone: "Europe/London", start: "2027-01-01" };
const evidence = { calendarReadback: true, todoistReadback: true,
  anchorVerified: true, progressionVerified: true, exceptionInventoryComplete: true,
  timeZoneVerified: true };
const verified = (start, timeZone = "Europe/London") => ({ start, timeZone, evidence });

test("multiple monthly days are the same anchored sequence in either direction", () => {
  const todoist = classifyTodoistRule("every 2, 15, 27", verified("2027-01-02"));
  const google = classifyCalendarRule("RRULE:BYMONTHDAY=27,2,15;FREQ=MONTHLY;INTERVAL=1", verified("2027-01-02"));
  assert.equal(todoist.disposition, "native_exact");
  assert.equal(google.disposition, "native_exact");
  assert.equal(todoist.canonicalRrule, "RRULE:FREQ=MONTHLY;BYMONTHDAY=2,15,27");
  assert.equal(google.canonicalRrule, todoist.canonicalRrule);
  assert.deepEqual(occurrenceDates(todoist.semantic, 7),
    ["2027-01-02", "2027-01-15", "2027-01-27", "2027-02-02", "2027-02-15", "2027-02-27", "2027-03-02"]);
  assert.equal(compareOccurrenceSemantics(todoist.semantic, google.semantic).equivalent, true);
});

test("weekday list order canonicalizes and remains an anchored single weekly schedule", () => {
  const fromTodoist = classifyTodoistRule("every fri, mon", verified("2027-01-01"));
  const fromGoogle = classifyCalendarRule("RRULE:BYDAY=FR,MO;FREQ=WEEKLY", verified("2027-01-01"));
  assert.equal(fromTodoist.canonicalRrule, "RRULE:FREQ=WEEKLY;BYDAY=MO,FR");
  assert.equal(compareOccurrenceSemantics(fromTodoist.semantic, fromGoogle.semantic).equivalent, true);
  assert.deepEqual(occurrenceDates(fromGoogle.semantic, 5),
    ["2027-01-01", "2027-01-04", "2027-01-08", "2027-01-11", "2027-01-15"]);
});

test("six-week abbreviated and full weekday phrases preserve the historical phase", () => {
  for (const weekday of ["Wed", "Wednesday"]) {
    const todoist = classifyTodoistRule(`every 6 weeks ${weekday}`, { start: "2026-12-09" });
    assert.equal(todoist.canonicalRrule, "RRULE:FREQ=WEEKLY;INTERVAL=6;BYDAY=WE");
    const calendar = classifyCalendarRule(todoist.canonicalRrule, { start: "2026-10-28" });
    assert.equal(recurrenceCadenceMatchesAtDate(calendar.semantic, todoist.semantic, "2026-12-09"), true);
    assert.deepEqual(occurrenceDates(calendar.semantic, 4),
      ["2026-10-28", "2026-12-09", "2027-01-20", "2027-03-03"]);
    const wrongPhase = classifyCalendarRule(todoist.canonicalRrule, { start: "2026-11-04" });
    assert.equal(recurrenceCadenceMatchesAtDate(wrongPhase.semantic, todoist.semantic, "2026-12-09"), false);
  }
});

test("alternate Friday phase comes from DTSTART, not today's week number", () => {
  const a = classifyTodoistRule("every other Friday", verified("2027-01-08"));
  const b = classifyCalendarRule("RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=FR", verified("2027-01-08"));
  const shifted = classifyCalendarRule("RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=FR", verified("2027-01-15"));
  assert.equal(a.canonicalRrule, "RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=FR");
  assert.deepEqual(occurrenceDates(a.semantic, 4),
    ["2027-01-08", "2027-01-22", "2027-02-05", "2027-02-19"]);
  assert.equal(compareOccurrenceSemantics(a.semantic, b.semantic).equivalent, true);
  assert.equal(compareOccurrenceSemantics(a.semantic, shifted.semantic).equivalent, false);
});

test("interval weekday parser rejects long malformed lists without regex backtracking", () => {
  const malformed = `every 9 week a,${"aand ".repeat(2_000)}`;
  const result = classifyTodoistRule(malformed, verified("2027-01-03"));
  assert.notEqual(result.disposition, "native_exact");
});

test("quarterly alias is a month interval, never a ninety-day approximation", () => {
  const q = classifyTodoistRule("quarterly", verified("2027-01-31"));
  const r = classifyCalendarRule("RRULE:FREQ=MONTHLY;INTERVAL=3", verified("2027-01-31"));
  assert.equal(q.canonicalRrule, "RRULE:FREQ=MONTHLY;INTERVAL=3");
  assert.deepEqual(occurrenceDates(q.semantic, 5),
    ["2027-01-31", "2027-07-31", "2027-10-31", "2028-01-31", "2028-07-31"]);
  assert.equal(compareOccurrenceSemantics(q.semantic, r.semantic).equivalent, true);
});

test("29th, 30th and 31st skip short months rather than moving to the 28th", () => {
  for (const day of [29, 30, 31]) {
    const r = classifyCalendarRule("RRULE:FREQ=MONTHLY;BYMONTHDAY=" + day, verified("2027-01-" + day));
    assert.equal(r.semantic.byMonthDay[0], day);
    assert.ok(!occurrenceDates(r.semantic, 6).includes("2027-02-28"));
  }
  assert.deepEqual(occurrenceDates(
    classifyCalendarRule("RRULE:FREQ=MONTHLY;BYMONTHDAY=31", verified("2027-01-31")).semantic, 4),
  ["2027-01-31", "2027-03-31", "2027-05-31", "2027-07-31"]);
});

test("yearly leap day is not shifted into non-leap years", () => {
  const r = classifyCalendarRule("RRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29", verified("2028-02-29"));
  assert.deepEqual(occurrenceDates(r.semantic, 3), ["2028-02-29", "2032-02-29", "2036-02-29"]);
});

test("civil clock remains 09:00 Europe/London across BST changes", () => {
  const a = classifyCalendarRule("RRULE:FREQ=WEEKLY;BYDAY=FR",
    verified("2027-03-26T09:00:00Z"));
  const b = classifyCalendarRule("RRULE:FREQ=WEEKLY;BYDAY=FR",
    verified("2027-04-02T08:00:00Z"));
  assert.equal(a.semantic.localTime, "09:00");
  assert.equal(b.semantic.localTime, "09:00");
  assert.equal(a.semantic.timeZone, "Europe/London");
  assert.deepEqual(occurrenceDates(a.semantic, 3), ["2027-03-26", "2027-04-02", "2027-04-09"]);
  assert.deepEqual(occurrenceDates(b.semantic, 3), ["2027-04-02", "2027-04-09", "2027-04-16"]);
  assert.equal(classifyCalendarRule("RRULE:FREQ=DAILY", { start:"2027-03-26T09:00:00Z" }).reason,
    "timezone_not_verified");
});

test("no provider evidence, partial evidence or uncertain anchor can authorize native writing", () => {
  const unverified = classifyTodoistRule("every 2, 15, 27", london);
  assert.equal(unverified.disposition, "rolling_required");
  assert.equal(unverified.reason, "anchor_not_verified");
  const partial = classifyCalendarRule("RRULE:FREQ=WEEKLY;BYDAY=MO,FR", {
    ...london, evidence: { anchorVerified: true, calendarReadback: true },
  });
  assert.equal(partial.disposition, "rolling_required");
  assert.equal(partial.reason, "provider_readback_required");
  assert.equal(classifyCalendarRule("RRULE:FREQ=WEEKLY;BYDAY=MO,FR", {
    ...london, evidence, exceptionPresent:true,
  }).reason, "calendar_exception");
});

test("finite, completion-relative and exception-bearing cases are never promoted", () => {
  assert.equal(classifyTodoistRule("every! 2 days", verified("2027-01-01")).reason, "completion_relative");
  assert.equal(classifyTodoistRule("every Monday ending 10 June", verified("2027-01-01")).reason,
    "finite_provider_validation_required");
  for (const rule of [
    "RRULE:FREQ=WEEKLY;COUNT=8", "RRULE:FREQ=WEEKLY;UNTIL=20270801",
  ]) {
    const result = classifyCalendarRule(rule, verified("2027-01-01"));
    assert.equal(result.disposition, "rolling_required");
    assert.equal(result.reason, "finite_provider_validation_required");
  }
});

test("explicit all-day finite Todoist end dates preserve inclusive Calendar UNTIL semantics", () => {
  for (const phrase of ["every Friday ending 15 Jan 2027", "every Friday until 2027-01-15"]) {
    const result = classifyTodoistRule(phrase, verified("2027-01-01"));
    assert.equal(result.semantic.until, "20270115");
    assert.equal(result.canonicalRrule, "RRULE:FREQ=WEEKLY;BYDAY=FR;UNTIL=20270115");
    assert.deepEqual(occurrenceDates(result.semantic, 8), ["2027-01-01", "2027-01-08", "2027-01-15"]);
  }
  assert.equal(classifyTodoistRule("every Friday ending 15 Jan", verified("2027-01-01")).semantic,
    undefined, "a missing end year is ambiguous and stays unsupported");
});

test("finite COUNT and inclusive UNTIL compare only when the whole schedule is proven", () => {
  const counted = classifyCalendarRule(
    "RRULE:FREQ=YEARLY;BYMONTHDAY=14;BYMONTH=1,4;COUNT=4", verified("2027-01-14"));
  const ended = classifyTodoistRule(
    "every 14 Jan, 14 Apr ending 14 Apr 2028", verified("2027-01-14"));
  assert.equal(ended.semantic.until, "20280414");
  assert.equal(compareOccurrenceSemantics(counted.semantic, ended.semantic).equivalent, true);

  const earlyEnd = { ...ended.semantic, until: "20280114" };
  assert.equal(compareOccurrenceSemantics(counted.semantic, earlyEnd).equivalent, false);

  // The next date is outside the expander's 160-year horizon, so apparent
  // equality of the single visible occurrence is not a completeness proof.
  const sparseCount = { frequency: "YEARLY", interval: 1000, startDate: "2027-01-14", count: 1 };
  const sparseUntil = { frequency: "YEARLY", interval: 1000, startDate: "2027-01-14", until: "30270114" };
  assert.equal(compareOccurrenceSemantics(sparseCount, sparseUntil).equivalent, false);
});

test("strictly rejects unknown/duplicated/invalid and compound components", () => {
  for (const [rule, reason] of [
    ["RRULE:FREQ=WEEKLY;INTERVAL=1;INTERVAL=2", "duplicate_component"],
    ["RRULE:FREQ=WEEKLY;BYHOUR=9", "unsupported_component"],
    ["RRULE:FREQ=WEEKLY;BYDAY=ZZ", "invalid_component"],
    ["RRULE:FREQ=MONTHLY;BYMONTHDAY=32", "invalid_component"],
    ["RRULE:FREQ=MONTHLY;INTERVAL=0", "invalid_component"],
    ["RRULE:FREQ=WEEKLY;COUNT=3;UNTIL=20270131", "invalid_component"],
    ["RRULE:FREQ=WEEKLY;WKST=SU", "compound_rule_not_verified"],
    ["RRULE:FREQ=MONTHLY;BYDAY=MO;BYMONTHDAY=3", "compound_rule_not_verified"],
  ]) assert.equal(classifyCalendarRule(rule, verified("2027-01-01")).reason, reason, rule);
  assert.equal(classifyTodoistRule("every last workday", verified("2027-01-01")).reason, "unknown_todoist_phrase");
  assert.equal(classifyTodoistRule("every 2, 42", verified("2027-01-01")).reason, "invalid_component");
  assert.equal(classifyCalendarRule("RRULE:FREQ=DAILY", verified("2027-02-31")).reason, "invalid_start");
});

test("fifth and last Friday remain distinct; months without a fifth occurrence are skipped", () => {
  const fifth = classifyCalendarRule("RRULE:FREQ=MONTHLY;BYDAY=5FR", verified("2027-01-29"));
  const last = classifyCalendarRule("RRULE:FREQ=MONTHLY;BYDAY=-1FR", verified("2027-01-29"));
  assert.equal(fifth.disposition, "rolling_required", "ordinal family is not promoted without its own provider proof");
  assert.deepEqual(occurrenceDates(fifth.semantic, 3), ["2027-01-29", "2027-04-30", "2027-07-30"]);
  assert.deepEqual(occurrenceDates(last.semantic, 3), ["2027-01-29", "2027-02-26", "2027-03-26"]);
  assert.equal(compareOccurrenceSemantics(fifth.semantic, last.semantic).equivalent, false);
});

test("truncated windows never prove equivalence for distant long intervals", () => {
  const a = classifyCalendarRule("RRULE:FREQ=YEARLY;INTERVAL=900", verified("2027-01-01"));
  const b = classifyCalendarRule("RRULE:FREQ=YEARLY;INTERVAL=1000", verified("2027-01-01"));
  assert.deepEqual(occurrenceDates(a.semantic, 12), ["2027-01-01"]);
  assert.deepEqual(occurrenceDates(b.semantic, 12), ["2027-01-01"]);
  assert.equal(compareOccurrenceSemantics(a.semantic, b.semantic).equivalent, false);
});

test("timed and all-day rules do not compare equivalent; timezone is semantic", () => {
  const allDay = classifyCalendarRule("RRULE:FREQ=WEEKLY;BYDAY=MO", {
    start:"2027-01-04", evidence,
  }).semantic;
  const timed = classifyCalendarRule("RRULE:FREQ=WEEKLY;BYDAY=MO", verified("2027-01-04T09:00:00Z")).semantic;
  const otherZone = classifyCalendarRule("RRULE:FREQ=WEEKLY;BYDAY=MO",
    verified("2027-01-04T09:00:00Z", "Europe/Paris")).semantic;
  assert.equal(compareOccurrenceSemantics(allDay, timed).equivalent, false);
  assert.equal(compareOccurrenceSemantics(timed, otherZone).equivalent, false);
});


test("timed native_exact requires independently verified timezone readback", () => {
  const start = "2027-03-26T09:00:00Z";
  const partialEvidence = { ...evidence, timeZoneVerified: false };
  for (const classify of [
    (context) => classifyCalendarRule("RRULE:FREQ=WEEKLY;BYDAY=FR", context),
    (context) => classifyTodoistRule("every Friday", context),
  ]) {
    const unverified = classify({ start, timeZone: "Europe/London", evidence: partialEvidence });
    assert.equal(unverified.disposition, "rolling_required");
    assert.equal(unverified.reason, "timezone_not_verified");
    const confirmed = classify({ start, timeZone: "Europe/London", evidence });
    assert.equal(confirmed.disposition, "native_exact");
  }
  // All-day recurrence needs no timed-zone verification.
  const allDay = classifyCalendarRule("RRULE:FREQ=WEEKLY", {
    start: "2027-03-26", evidence: partialEvidence,
  });
  assert.equal(allDay.disposition, "native_exact");
});

test("reject non-zero seconds and fractional seconds instead of losing precision", () => {
  for (const start of [
    "2027-01-04T09:00:30Z",
    "2027-01-04T09:00:00.100Z",
    "2027-01-04T09:00:00.0001+00:00",
    "2027-01-04T09:00:30",
  ]) {
    const c = classifyCalendarRule("RRULE:FREQ=WEEKLY", verified(start));
    const t = classifyTodoistRule("every week", verified(start));
    assert.equal(c.disposition, "unsupported", start);
    assert.equal(c.reason, "subminute_precision_not_supported", start);
    assert.equal(t.reason, c.reason, start);
  }
  const zero = classifyCalendarRule("RRULE:FREQ=WEEKLY",
    verified("2027-01-04T09:00:00.000Z"));
  assert.equal(zero.disposition, "native_exact");
  assert.equal(zero.semantic.localTime, "09:00");
});

test("canonical BYDAY includes a deterministic tie-breaker for ordinal positions", () => {
  const a = classifyCalendarRule("RRULE:FREQ=MONTHLY;BYDAY=5FR,1FR", verified("2027-01-01"));
  const b = classifyCalendarRule("RRULE:BYDAY=1FR,5FR;FREQ=MONTHLY", verified("2027-01-01"));
  const negative = classifyCalendarRule("RRULE:BYDAY=5FR,-1FR,1FR;FREQ=MONTHLY", verified("2027-01-01"));
  assert.equal(a.canonicalRrule, "RRULE:FREQ=MONTHLY;BYDAY=1FR,5FR");
  assert.equal(a.canonicalRrule, b.canonicalRrule);
  assert.equal(negative.canonicalRrule, "RRULE:FREQ=MONTHLY;BYDAY=-1FR,1FR,5FR");
  assert.equal(a.disposition, "rolling_required", "compound monthly ordinals are not enabled");
});

test("UNTIL clock range is validated and timed cutoffs are never date-truncated", () => {
  for (const until of [
    "20270101T996000Z",
    "20270101T246000Z",
    "20270101T236099Z",
    "20270101T235960Z",
    "20270230T090000Z",
  ]) {
    const rule = classifyCalendarRule("RRULE:FREQ=DAILY;UNTIL=" + until, verified("2027-01-01"));
    assert.equal(rule.disposition, "unsupported", until);
    assert.equal(rule.reason, "invalid_component", until);
  }
  for (const until of ["20270101T010000Z", "20270101T090000Z"]) {
    const rule = classifyCalendarRule("RRULE:FREQ=DAILY;UNTIL=" + until,
      verified("2027-01-01T09:00:00Z"));
    assert.equal(rule.disposition, "unsupported");
    assert.equal(rule.reason, "timed_until_requires_instant_expansion");
    assert.equal(rule.semantic, undefined);
  }
  const open = classifyCalendarRule("RRULE:FREQ=DAILY", verified("2027-01-01")).semantic;
  assert.throws(() => occurrenceDates({ ...open, until: "20270101T010000Z" }),
    /instant-aware expansion/);
  const allDay = classifyCalendarRule("RRULE:FREQ=DAILY;UNTIL=20270105", verified("2027-01-01"));
  assert.equal(allDay.disposition, "rolling_required");
  assert.deepEqual(occurrenceDates(allDay.semantic, 12),
    ["2027-01-01", "2027-01-02", "2027-01-03", "2027-01-04", "2027-01-05"]);
});

test("yearly and larger yearly intervals provide the full comparison window", () => {
  for (const interval of [1, 2, 3, 10]) {
    const rule = "RRULE:FREQ=YEARLY" + (interval === 1 ? "" : ";INTERVAL=" + interval);
    const a = classifyCalendarRule(rule, verified("2027-01-01"));
    const b = classifyTodoistRule("every " + interval + " years", verified("2027-01-01"));
    const dates = occurrenceDates(a.semantic, 12);
    assert.equal(dates.length, 12, rule);
    assert.equal(dates[0], "2027-01-01");
    assert.equal(dates.at(-1), String(2027 + 11 * interval) + "-01-01");
    assert.equal(compareOccurrenceSemantics(a.semantic, b.semantic).equivalent, true);
  }
  const leap = classifyCalendarRule("RRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29",
    verified("2028-02-29"));
  assert.equal(occurrenceDates(leap.semantic, 12).length, 12);
});

test("canonical cadence matching uses verified DTSTART defaults and current-date phase for every frequency", () => {
  const pairs = [
    ["every day", "RRULE:FREQ=DAILY", "2027-01-03", "2027-01-05"],
    ["every Wednesday", "RRULE:FREQ=WEEKLY;BYDAY=WE", "2027-01-06", "2027-01-13"],
    ["every other Friday", "RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=FR", "2027-01-08", "2027-01-22"],
    ["every month", "RRULE:FREQ=MONTHLY", "2027-01-15", "2027-03-15"],
    ["every 4th Friday", "RRULE:FREQ=MONTHLY;BYDAY=4FR", "2027-01-22", "2027-02-26"],
    ["every year", "RRULE:FREQ=YEARLY", "2027-06-06", "2028-06-06"],
    ["every 6 June", "RRULE:FREQ=YEARLY;BYMONTH=6;BYMONTHDAY=6", "2027-06-06", "2028-06-06"],
  ];
  for (const [phrase, rrule, start, due] of pairs) {
    const calendar = classifyCalendarRule(rrule, { start, evidence });
    const todoist = classifyTodoistRule(phrase, { start: due, evidence });
    assert.ok(calendar.semantic && todoist.semantic, `${phrase} and ${rrule} parse`);
    assert.equal(recurrenceCadenceMatchesAtDate(calendar.semantic, todoist.semantic, due), true,
      `${phrase} is equivalent to ${rrule} at ${due}`);
  }

  const hondaCalendar = classifyCalendarRule("RRULE:FREQ=YEARLY", { start: "2027-06-06", evidence });
  const hondaTodoist = classifyTodoistRule("every year", { start: "2026-11-26", evidence });
  assert.equal(recurrenceCadenceMatchesAtDate(hondaCalendar.semantic, hondaTodoist.semantic, "2026-11-26"), false,
    "a generic annual phrase takes its own due anchor and cannot inherit the compared Calendar month/day");
  const offPhase = classifyCalendarRule("RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=FR", { start: "2027-01-08", evidence });
  const shiftedPhase = classifyTodoistRule("every other Friday", { start: "2027-01-15", evidence });
  assert.equal(recurrenceCadenceMatchesAtDate(offPhase.semantic, shiftedPhase.semantic, "2027-01-15"), false,
    "matching RRULE fields do not hide an interval phase mismatch");
});
