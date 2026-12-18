import assert from "node:assert/strict";
import test from "node:test";
import { calendarRecurrenceMatchesTodoist, calendarRuleMatches, todoistRecurrenceToRrule } from "../dist/todoist-recurrence.js";

const task = { due: { date: "2027-06-06", is_recurring: true, string: "every June 6" } };
const master = { start: { date: "2027-06-06" },
  recurrence: ["RRULE:FREQ=YEARLY;BYMONTH=6;BYMONTHDAY=6"] };

test("recurrence readback accepts one semantically equivalent RRULE", () => {
  assert.equal(calendarRuleMatches(master, "RRULE:BYMONTHDAY=6;FREQ=YEARLY;BYMONTH=6"), true);
  assert.equal(calendarRecurrenceMatchesTodoist(master, task), true);
});

test("recurrence readback rejects extra rules and explicit exception components", () => {
  for (const component of [
    "RRULE:FREQ=YEARLY;BYMONTH=12;BYMONTHDAY=25",
    "RDATE:2027-12-25",
    "EXDATE:2027-12-25",
    "EXRULE:FREQ=YEARLY;BYMONTH=12;BYMONTHDAY=25",
  ]) {
    const altered = { ...master, recurrence: [...master.recurrence, component] };
    assert.equal(calendarRuleMatches(altered, master.recurrence[0]), false, component);
    assert.equal(calendarRecurrenceMatchesTodoist(altered, task), false, component);
  }
});

test("finite Todoist end boundaries participate in recurrence readback parity", () => {
  const finiteTask = { due: { date: "2027-01-01", is_recurring: true,
    string: "every Friday starting 1 Jan 2027 until 15 Jan 2027" } };
  const finiteMaster = { start: { date: "2027-01-01" },
    recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=FR;UNTIL=20270115"] };
  assert.equal(calendarRecurrenceMatchesTodoist(finiteMaster, finiteTask), true);
  assert.equal(calendarRecurrenceMatchesTodoist({ ...finiteMaster,
    recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=FR"] }, finiteTask), false);
});

test("finite daily, monthly, and yearly Todoist rules keep their inclusive Calendar boundary", () => {
  const examples = [
    { start: "2027-01-01", phrase: "every 2 days starting 1 Jan 2027 ending 7 Jan 2027",
      rule: "RRULE:FREQ=DAILY;INTERVAL=2;UNTIL=20270107" },
    { start: "2027-01-15", phrase: "every month starting 15 Jan 2027 ending 30 Apr 2027",
      rule: "RRULE:FREQ=MONTHLY;UNTIL=20270430" },
    { start: "2027-01-01", phrase: "every year starting 1 Jan 2027 ending 1 Jan 2029",
      rule: "RRULE:FREQ=YEARLY;UNTIL=20290101" },
  ];
  for (const example of examples) {
    const finiteTask = { due: { date: example.start, is_recurring: true, string: example.phrase } };
    const finiteMaster = { start: { date: example.start }, recurrence: [example.rule] };
    assert.equal(todoistRecurrenceToRrule(finiteTask, { start: example.start }), example.rule);
    assert.equal(calendarRecurrenceMatchesTodoist(finiteMaster, finiteTask), true, example.phrase);
    assert.equal(calendarRecurrenceMatchesTodoist({ ...finiteMaster, recurrence: [example.rule.replace(/;UNTIL=.*/, "")] }, finiteTask), false,
      "dropping the finite boundary must not compare equal");
  }
});

test("finite annual month-list COUNT matches the Todoist inclusive end only for the same full schedule", () => {
  const start = "2027-01-14";
  const finiteTask = { due: { date: start, is_recurring: true,
    string: "every 14 Jan, 14 Apr starting 14 Jan 2027 and ending 14 Apr 2028" } };
  const finiteMaster = { start: { date: start },
    recurrence: ["RRULE:FREQ=YEARLY;BYMONTHDAY=14;BYMONTH=1,4;COUNT=4"] };
  const translated = todoistRecurrenceToRrule(finiteTask, { start });
  assert.equal(translated, "RRULE:FREQ=YEARLY;BYMONTHDAY=14;BYMONTH=1,4;UNTIL=20280414");
  assert.equal(calendarRuleMatches(finiteMaster, translated), true);
  assert.equal(calendarRuleMatches({ ...finiteMaster,
    recurrence: ["RRULE:FREQ=YEARLY;BYMONTHDAY=14;BYMONTH=1,4;COUNT=3"] }, translated), false);

  const todoistOriginTask = { due: { date: start, is_recurring: true,
    string: "every 14 Jan, 14 Apr ending 14 Apr 2028" } };
  const todoistOriginRule = todoistRecurrenceToRrule(todoistOriginTask, { start });
  assert.equal(todoistOriginRule, translated);
  assert.equal(calendarRuleMatches(finiteMaster, todoistOriginRule), true);
});
