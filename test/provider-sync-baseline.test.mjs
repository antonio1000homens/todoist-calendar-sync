import assert from "node:assert/strict";
import test from "node:test";
import { sha256 } from "../dist/security.js";
import { providerRecurrenceChanges, providerSyncBaseline } from "../dist/provider-sync-baseline.js";
import { calendarRecurrenceRepairAuthority } from "../dist/recurrence-repair-authority.js";

test("recurrence baselines treat natural-language aliases and RRULE field order as the same cadence", () => {
  const task = { id: "annual", due: { date: "2027-06-06", is_recurring: true, string: "every June 6" } };
  const master = { id: "annual-master", start: { date: "2027-06-06" },
    recurrence: ["RRULE:FREQ=YEARLY;BYMONTHDAY=6;BYMONTH=6"] };
  const baseline = providerSyncBaseline(task, master, master);
  const aliasTask = { ...task, due: { ...task.due, string: "every 6 June" } };
  const reorderedMaster = { ...master,
    recurrence: ["RRULE:BYMONTH=6;FREQ=YEARLY;BYMONTHDAY=6"] };
  assert.deepEqual(providerRecurrenceChanges(aliasTask, reorderedMaster, baseline), {
    todoistChanged: false, calendarChanged: false,
  });
});

test("historical v1 recurrence baseline uses its original Todoist text and Calendar components", () => {
  const task = { id: "legacy", due: { date: "2027-06-06", is_recurring: true, string: "every June 6" } };
  const master = { id: "legacy-master", start: { date: "2027-06-06" },
    recurrence: ["RRULE:FREQ=YEARLY;BYMONTH=6;BYMONTHDAY=6"] };
  const legacyHash = value => sha256(JSON.stringify(value));
  const baseline = {
    version: 1,
    todoist: { recurrence: legacyHash("every June 6") },
    calendar: { recurrence: legacyHash(master.recurrence) },
  };
  assert.deepEqual(providerRecurrenceChanges(task, master, baseline), {
    todoistChanged: false, calendarChanged: false,
  });
  assert.deepEqual(providerRecurrenceChanges({ ...task,
    due: { ...task.due, string: "every 2 weeks" } }, master, baseline), {
    todoistChanged: true, calendarChanged: false,
  });
});

test("shared repair authority permits unchanged Calendar rule only with durable Calendar intent", () => {
  const task = { id: "honda", content: "MOT Bike Expiry", project_id: "project",
    due: { date: "2026-11-26", is_recurring: true, string: "every year" } };
  const master = { id: "honda-master", start: { date: "2027-06-06" }, summary: "Honda MOT Bike Expiry",
    recurrence: ["RRULE:FREQ=YEARLY"] };
  const legacyHash = value => sha256(JSON.stringify(value));
  const oldRule = task.due.string;
  const dueHash = providerSyncBaseline(task, master).todoist.due;
  const mapping = { taskId: task.id, seriesId: master.id, syncBaseline: { version: 1,
    todoist: { due: dueHash, recurrence: legacyHash(oldRule) },
    calendar: { recurrence: legacyHash(master.recurrence) } } };

  assert.equal(calendarRecurrenceRepairAuthority(mapping, task, master), "repair");
  assert.equal(calendarRecurrenceRepairAuthority(mapping, { ...task,
    due: { ...task.due, date: "2027-11-26" } }, { ...master,
    recurrence: ["RRULE:FREQ=YEARLY;BYMONTH=6;BYMONTHDAY=6"] }), "ambiguous",
  "a completion advance stays protected even when Calendar also changes");
  assert.equal(calendarRecurrenceRepairAuthority({ ...mapping, seriesId: task.id }, task, master), "ambiguous");
  assert.equal(calendarRecurrenceRepairAuthority(mapping, { ...task, due: { ...task.due, string: "every 2 years" } }, master), "ambiguous");
  assert.equal(calendarRecurrenceRepairAuthority(mapping, { ...task, due: { ...task.due, date: "2027-11-26" } }, master), "ambiguous");
  assert.equal(calendarRecurrenceRepairAuthority({ ...mapping, syncBaseline: undefined }, task, master), "ambiguous");
});

test("projection boundaries normalize with Calendar cadence and preserve old v2 baselines", () => {
  const master = { id: "historical-master", start: { date: "2026-01-01" },
    recurrence: ["RRULE:FREQ=YEARLY"] };
  const task = { id: "projected", due: { date: "2027-01-01", is_recurring: true,
    string: "every 1 Jan starting 1 Jan 2027" } };
  const baseline = providerSyncBaseline(task, master, master);
  for (const phrase of ["every January 1 starting 2027-01-01", "every Jan 1", "every 1 January starting 1 Jan"]) {
    assert.deepEqual(providerRecurrenceChanges({ ...task, due: { ...task.due, string: phrase } }, master, baseline), {
      todoistChanged: false, calendarChanged: false,
    }, phrase);
  }
  assert.deepEqual(providerRecurrenceChanges({ ...task,
    due: { ...task.due, string: "every 1 Jan starting 2 Jan 2027" } }, master, baseline), {
    todoistChanged: true, calendarChanged: false,
  }, "an off-phase explicit boundary is never normalized away");

  const oldV2 = structuredClone(baseline);
  oldV2.todoist.recurrence = sha256(JSON.stringify("every 1 jan starting 1 jan 2027"));
  assert.deepEqual(providerRecurrenceChanges({ ...task,
    due: { ...task.due, string: "every January 1 starting 2027-01-01" } }, master, oldV2), {
    todoistChanged: false, calendarChanged: false,
  }, "a prior v2 raw-text hash migrates when current state proves the Calendar cadence");
});

test("Calendar DTSTART edits do not make an explicit Todoist recurrence boundary look edited", () => {
  const task = { id: "annual", due: { date: "2099-01-12", string: "every year starting 12 Jan 2099", is_recurring: true } };
  const master = { id: "annual-master", start: { date: "2099-01-12" },
    recurrence: ["RRULE:FREQ=YEARLY"] };
  const baseline = providerSyncBaseline(task, master, master);
  const movedMaster = { ...master, start: { date: "2099-01-13" } };
  assert.deepEqual(providerRecurrenceChanges(task, movedMaster, baseline, {
    originalStart: "2099-01-13", activeEffectiveStart: "2099-01-13",
  }), { todoistChanged: false, calendarChanged: true });
});

test("explicit interval boundaries preserve phase and equivalent historical boundaries", () => {
  const cases = [
    { due: "2026-12-13", boundary: "10 Dec 2026", equivalent: "7 Dec 2026", opposite: "8 Dec 2026",
      phrase: "every 3 days", rule: "RRULE:FREQ=DAILY;INTERVAL=3" },
    { due: "2027-01-04", boundary: "21 Dec 2026", equivalent: "7 Dec 2026", opposite: "14 Dec 2026",
      phrase: "every 2 weeks", rule: "RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO" },
    { due: "2027-04-07", boundary: "7 Feb 2027", equivalent: "7 Dec 2026", opposite: "7 Jan 2027",
      phrase: "every 2 months", rule: "RRULE:FREQ=MONTHLY;INTERVAL=2;BYMONTHDAY=7" },
    { due: "2030-12-07", boundary: "7 Dec 2028", equivalent: "7 Dec 2026", opposite: "7 Dec 2027",
      phrase: "every 2 years", rule: "RRULE:FREQ=YEARLY;INTERVAL=2;BYMONTH=12;BYMONTHDAY=7" },
  ];
  for (const item of cases) {
    const task = { id: "interval", due: { date: item.due, string: `${item.phrase} starting ${item.boundary}`, is_recurring: true } };
    const master = { id: "interval-master", start: { date: "2026-12-07" }, recurrence: [item.rule] };
    const baseline = providerSyncBaseline(task, master, master);
    // Change Calendar's cadence while retaining its original interval phase.
    const changedCalendar = { ...master, recurrence: [item.rule.replace(/INTERVAL=\d+/, "INTERVAL=4")] };
    const changedTask = boundary => ({ ...task, due: { ...task.due, string: `${item.phrase} starting ${boundary}` } });
    assert.deepEqual(providerRecurrenceChanges(changedTask(item.equivalent), changedCalendar, baseline), {
      todoistChanged: false, calendarChanged: true,
    }, `${item.phrase}: equivalent historical boundary`);
    assert.deepEqual(providerRecurrenceChanges(changedTask(item.opposite), changedCalendar, baseline), {
      todoistChanged: true, calendarChanged: true,
    }, `${item.phrase}: opposite interval phase`);
  }
});

test("the recurrence baseline uses originalStartTime while the effective due remains independently editable", () => {
  const master = { id: "weekly", start: { dateTime: "2026-09-07T09:00:00+01:00", timeZone: "Europe/London" },
    recurrence: ["RRULE:FREQ=WEEKLY"] };
  const event = { id: "weekly-active", recurringEventId: master.id,
    originalStartTime: { dateTime: "2026-09-14T09:00:00+01:00" },
    start: { dateTime: "2026-09-15T10:00:00+01:00", timeZone: "Europe/London" } };
  const mapping = { originalStart: event.originalStartTime.dateTime, activeEffectiveStart: event.start.dateTime };
  const task = { id: "task", due: { date: "2026-09-15", datetime: "2026-09-15T09:00:00Z",
    timezone: "Europe/London", string: "every week at 9am", is_recurring: true } };
  const moved = { ...task, due: { ...task.due, date: "2026-09-16", datetime: "2026-09-16T13:30:00Z",
    string: "every week 09:00" } };
  const baseline = providerSyncBaseline(task, event, master);
  const after = providerSyncBaseline(moved, event, master);
  assert.equal(after.todoist.recurrence, baseline.todoist.recurrence);
  assert.notEqual(after.todoist.due, baseline.todoist.due);

  const historicalV2 = providerSyncBaseline(task, master);
  for (const previous of [baseline, historicalV2]) {
    assert.deepEqual(providerRecurrenceChanges(moved, master, previous, mapping),
      { todoistChanged: false, calendarChanged: false });
    for (const string of ["every 2 weeks 09:00", "every week 13:30", "every week starting 2026-09-16"]) {
      assert.deepEqual(providerRecurrenceChanges({ ...moved, due: { ...moved.due, string } }, master, previous, mapping),
        { todoistChanged: true, calendarChanged: false }, string);
    }
  }
});
