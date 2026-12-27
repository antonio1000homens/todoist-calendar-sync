import assert from "node:assert/strict";
import test from "node:test";
import {
  calendarOwnedRecurringTaskPayload,
  calendarOwnedRecurringTaskReadback,
  calendarOwnedTodoistRecurrence,
  verifiedCalendarOwnedRecurrence,
  nativeCalendarRecurrenceCandidate,
  finiteCalendarRuleCandidate,
  matchesCalendarOwnedRecurringRule,
  matchesCalendarOwnedRecurringRuleAtOccurrence,
  matchesCalendarOwnedRecurringTask,
} from "../dist/calendar-owned-todoist-recurrence.js";
import { Todoist } from "../dist/providers.js";
import { todoistRecurrenceToRrule } from "../dist/todoist-recurrence.js";
import { classifyTodoistRule } from "../dist/recurrence-semantics.js";

function weeklyMaster(start, rule = "RRULE:FREQ=WEEKLY;COUNT=4") {
  return {
    id: "master", iCalUID: "series", summary: "Task", description: "",
    start: { dateTime: start, timeZone: "Europe/London" },
    recurrence: [rule],
  };
}

function instances(dates, cancelledIndex = -1) {
  return dates.map((date, index) => ({
    id: `instance-${index + 1}`, recurringEventId: "master", iCalUID: "series",
    status: index === cancelledIndex ? "cancelled" : "confirmed",
    originalStartTime: { dateTime: date, timeZone: "Europe/London" },
    start: { dateTime: date, timeZone: "Europe/London" },
  }));
}

test("finite weekly COUNT maps to one anchored Todoist recurrence including canceled dates and an inclusive end", () => {
  const master = weeklyMaster("2026-11-04T14:00:00Z");
  const schedule = instances([
    "2026-11-04T14:00:00Z", "2026-11-11T14:00:00Z",
    "2026-11-18T14:00:00Z", "2026-11-25T14:00:00Z",
  ], 1);
  const recurrence = calendarOwnedTodoistRecurrence(master, schedule, "Europe/London");
  assert.equal(recurrence.dueString, "every Wednesday at 2:00pm starting 4 Nov 2026 and ending 25 Nov 2026");
  const payload = calendarOwnedRecurringTaskPayload({ ...schedule[0], summary: "Task", description: "" }, recurrence);
  assert.equal(payload.due.is_recurring, true);
  assert.equal(payload.due.string, recurrence.dueString);
  const shiftedWallTime = structuredClone(schedule);
  shiftedWallTime[2].originalStartTime.dateTime = "2026-11-18T15:00:00Z";
  assert.equal(calendarOwnedTodoistRecurrence(master, shiftedWallTime, "Europe/London"), undefined,
    "all finite frequencies, including weekly, must preserve their Calendar-local wall time");
  // Finite Calendar-owned rules must not enter the generic Todoist-owned
  // Calendar projection path, which cannot preserve their inclusive end.
});

test("yearly same-day multi-month rules roundtrip exactly for open and finite series", async () => {
  const open = { id: "annual-list", summary: "Annual list", start: { date: "2027-01-14" },
    recurrence: ["RRULE:FREQ=YEARLY;BYMONTH=1,4;BYMONTHDAY=14"] };
  const dates = ["2027-01-14", "2027-04-14", "2028-01-14", "2028-04-14"];
  const schedule = dates.map((date, index) => ({ id: `annual-${index}`, recurringEventId: open.id,
    status: "confirmed", originalStartTime: { date }, start: { date } }));
  const recurrence = await verifiedCalendarOwnedRecurrence(open, schedule, "Europe/London", async () => []);
  assert.equal(recurrence.dueString, "every 14 Jan, 14 Apr starting 14 Jan 2027");
  assert.deepEqual(recurrence.months, [1, 4]);
  const task = { id: "annual-task", ...calendarOwnedRecurringTaskPayload(schedule[0], recurrence, "Europe/London") };
  assert.equal(todoistRecurrenceToRrule(task, { start: "2027-01-14", timeZone: "Europe/London" }),
    "RRULE:FREQ=YEARLY;BYMONTHDAY=14;BYMONTH=1,4");
  assert.equal(matchesCalendarOwnedRecurringTask(task, schedule[0], recurrence, "Europe/London"), true);
  assert.equal(matchesCalendarOwnedRecurringTask({ ...task, due: { ...task.due, string: "every 14 Jan, 14 Jun starting 14 Jan 2027" } },
    schedule[0], recurrence, "Europe/London"), false, "Todoist readback must preserve the exact month set");

  const finite = { ...open, id: "finite-annual-list", recurrence: ["RRULE:FREQ=YEARLY;BYMONTH=1,4;BYMONTHDAY=14;COUNT=4"] };
  const finiteSchedule = dates.map((date, index) => ({ id: `finite-annual-${index}`, recurringEventId: finite.id,
    status: "confirmed", originalStartTime: { date }, start: { date }, end: { date: new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10) } }));
  const finiteRecurrence = await verifiedCalendarOwnedRecurrence(finite, finiteSchedule, "Europe/London");
  assert.equal(finiteRecurrence.dueString, "every 14 Jan, 14 Apr starting 14 Jan 2027 and ending 14 Apr 2028");
  assert.deepEqual(finiteRecurrence.months, [1, 4]);
  const finiteTask = { id: "finite-annual-task", ...calendarOwnedRecurringTaskPayload(finiteSchedule[0], finiteRecurrence, "Europe/London") };
  assert.equal(matchesCalendarOwnedRecurringTask(finiteTask, finiteSchedule[0], finiteRecurrence, "Europe/London"), true);
  assert.equal(await verifiedCalendarOwnedRecurrence(finite, finiteSchedule.slice(0, -1), "Europe/London"), undefined,
    "finite annual multi-month conversion requires the complete occurrence inventory");
  assert.equal(calendarOwnedTodoistRecurrence({ ...open, recurrence: ["RRULE:FREQ=YEARLY;BYMONTH=1,2;BYMONTHDAY=29"] }, schedule, "Europe/London"), undefined,
    "Feb 29 multi-month rules cannot be represented without rollover ambiguity");
  assert.equal(calendarOwnedTodoistRecurrence({ ...open, recurrence: ["RRULE:FREQ=YEARLY;BYMONTH=1,4;BYMONTHDAY=31"] }, schedule, "Europe/London"), undefined,
    "a date absent from any selected month must fail closed");
});

test("finite daily and monthly rules map only after complete exact instance inventories", async () => {
  const daily = { id: "daily", summary: "Daily", start: { date: "2027-01-01" },
    recurrence: ["RRULE:FREQ=DAILY;INTERVAL=2;COUNT=4"] };
  const dailyInstances = [0, 2, 4, 6].map((offset, index) => {
    const date = new Date(Date.parse("2027-01-01T00:00:00Z") + offset * 86_400_000).toISOString().slice(0, 10);
    return { id: `daily-${index}`, recurringEventId: daily.id, status: "confirmed",
      originalStartTime: { date }, start: { date }, end: { date: new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10) } };
  });
  assert.equal(finiteCalendarRuleCandidate(daily, "Europe/London"), true);
  const dailyRule = await verifiedCalendarOwnedRecurrence(daily, dailyInstances, "Europe/London");
  assert.equal(dailyRule.dueString, "every 2 days starting 1 Jan 2027 and ending 7 Jan 2027");
  assert.equal(dailyRule.frequency, "daily");
  const dailyTask = { id: "daily-task", ...calendarOwnedRecurringTaskPayload(dailyInstances[0], dailyRule, "Europe/London") };
  assert.equal(matchesCalendarOwnedRecurringTask(dailyTask, dailyInstances[0], dailyRule, "Europe/London"), true);
  assert.equal(await verifiedCalendarOwnedRecurrence(daily, dailyInstances.slice(1), "Europe/London"), undefined,
    "a partial finite daily inventory cannot be adopted");

  const monthly = { id: "monthly", summary: "Monthly", start: { date: "2027-01-15" },
    recurrence: ["RRULE:FREQ=MONTHLY;BYMONTHDAY=15;UNTIL=20270430"] };
  const monthlyInstances = ["2027-01-15", "2027-02-15", "2027-03-15", "2027-04-15"].map((date, index) => ({
    id: `monthly-${index}`, recurringEventId: monthly.id, status: "confirmed",
    originalStartTime: { date }, start: { date }, end: { date: new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10) },
  }));
  const monthlyRule = await verifiedCalendarOwnedRecurrence(monthly, monthlyInstances, "Europe/London");
  assert.equal(monthlyRule.dueString, "every month starting 15 Jan 2027 and ending 30 Apr 2027");
  assert.equal(monthlyRule.frequency, "monthly");
  const monthlyTask = { id: "monthly-task", ...calendarOwnedRecurringTaskPayload(monthlyInstances[0], monthlyRule, "Europe/London") };
  assert.equal(matchesCalendarOwnedRecurringTask(monthlyTask, monthlyInstances[0], monthlyRule, "Europe/London"), true);
  assert.equal(await verifiedCalendarOwnedRecurrence(monthly, monthlyInstances.slice(0, 3), "Europe/London"), undefined);

  const yearly = { id: "yearly", summary: "Yearly", start: { date: "2027-01-01" },
    recurrence: ["RRULE:FREQ=YEARLY;BYMONTH=1;BYMONTHDAY=1;COUNT=3"] };
  const yearlyInstances = ["2027-01-01", "2028-01-01", "2029-01-01"].map((date, index) => ({
    id: `yearly-${index}`, recurringEventId: yearly.id, status: "confirmed",
    originalStartTime: { date }, start: { date }, end: { date: new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10) },
  }));
  const yearlyRule = await verifiedCalendarOwnedRecurrence(yearly, yearlyInstances, "Europe/London");
  assert.equal(yearlyRule.dueString, "every year starting 1 Jan 2027 and ending 1 Jan 2029");
  const yearlyTask = { id: "yearly-task", ...calendarOwnedRecurringTaskPayload(yearlyInstances[0], yearlyRule, "Europe/London") };
  assert.equal(matchesCalendarOwnedRecurringTask(yearlyTask, yearlyInstances[0], yearlyRule, "Europe/London"), true);
});

test("finite monthly ordinal weekdays map only when the complete inventory matches", () => {
  const master = { id: "ordinal-monthly", summary: "Task", start: { date: "2027-01-11" },
    recurrence: ["RRULE:FREQ=MONTHLY;BYDAY=2MO;UNTIL=20270430"] };
  const dates = ["2027-01-11", "2027-02-08", "2027-03-08", "2027-04-12"];
  const schedule = dates.map((date, index) => ({ id: `ordinal-${index}`, recurringEventId: master.id,
    status: "confirmed", originalStartTime: { date }, start: { date } }));
  const recurrence = calendarOwnedTodoistRecurrence(master, schedule, "Europe/London");
  assert.equal(recurrence.dueString, "every 2nd Monday starting 11 Jan 2027 and ending 30 Apr 2027");
  assert.equal(recurrence.monthlyOrdinal, 2);
  assert.equal(recurrence.weekday, "Monday");
  const task = { id: "ordinal-task", ...calendarOwnedRecurringTaskPayload(schedule[0], recurrence, "Europe/London") };
  assert.equal(matchesCalendarOwnedRecurringTask(task, schedule[0], recurrence, "Europe/London"), true,
    JSON.stringify(calendarOwnedRecurringTaskReadback(task, schedule[0], recurrence, "Europe/London")));
  const incomplete = schedule.slice(0, -1);
  assert.equal(calendarOwnedTodoistRecurrence(master, incomplete, "Europe/London"), undefined);
});

test("finite multi-weekday series preserves the full weekday set and inclusive end", () => {
  const master = { id: "finite-multiday", summary: "Task", start: { date: "2027-01-04" },
    recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO,FR;UNTIL=20270120"] };
  const dates = ["2027-01-04", "2027-01-08", "2027-01-11", "2027-01-15", "2027-01-18"];
  const schedule = dates.map((date, index) => ({ id: `multi-${index}`, recurringEventId: master.id,
    status: "confirmed", originalStartTime: { date }, start: { date } }));
  const recurrence = calendarOwnedTodoistRecurrence(master, schedule, "Europe/London");
  assert.equal(recurrence.dueString, "every mon, fri starting 4 Jan 2027 and ending 20 Jan 2027");
  assert.deepEqual(recurrence.weekdays, ["Monday", "Friday"]);
  const task = { id: "multi-task", ...calendarOwnedRecurringTaskPayload(schedule[0], recurrence, "Europe/London") };
  assert.equal(matchesCalendarOwnedRecurringTask(task, schedule[0], recurrence, "Europe/London"), true,
    JSON.stringify(calendarOwnedRecurringTaskReadback(task, schedule[0], recurrence, "Europe/London")));
  assert.equal(calendarOwnedTodoistRecurrence(master, schedule.slice(1), "Europe/London"), undefined);
});

test("multi-weekday recurrence preserves its multi-week interval", async () => {
  const finite = { id: "finite-alternating-weekdays", summary: "Task", start: { date: "2027-01-04" },
    recurrence: ["RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;COUNT=5"] };
  const dates = ["2027-01-04", "2027-01-06", "2027-01-18", "2027-01-20", "2027-02-01"];
  const schedule = dates.map((date, index) => ({ id: `alternating-${index}`, recurringEventId: finite.id,
    status: "confirmed", originalStartTime: { date }, start: { date } }));
  const recurrence = await verifiedCalendarOwnedRecurrence(finite, schedule, "Europe/London");
  assert.equal(recurrence.dueString,
    "every 2 weeks on Monday, Wednesday starting 4 Jan 2027 and ending 1 Feb 2027");
  assert.deepEqual(recurrence.weekdays, ["Monday", "Wednesday"]);
  const task = { id: "alternating-task", ...calendarOwnedRecurringTaskPayload(schedule[0], recurrence, "Europe/London") };
  assert.equal(matchesCalendarOwnedRecurringTask(task, schedule[0], recurrence, "Europe/London"), true,
    JSON.stringify(calendarOwnedRecurringTaskReadback(task, schedule[0], recurrence, "Europe/London")));
  assert.equal(await verifiedCalendarOwnedRecurrence(finite, schedule.slice(1), "Europe/London"), undefined,
    "an incomplete finite multi-week inventory cannot be adopted");

  const open = { ...finite, id: "open-alternating-weekdays",
    recurrence: ["RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE"] };
  const openSchedule = schedule.slice(0, 4).map((instance) => ({ ...instance, recurringEventId: open.id }));
  const openRecurrence = calendarOwnedTodoistRecurrence(open, openSchedule, "Europe/London");
  assert.equal(openRecurrence.dueString,
    "every 2 weeks on Monday, Wednesday starting 4 Jan 2027");
  const current = openSchedule[1];
  const openTask = { id: "open-alternating-task", due: { date: current.start.date,
    is_recurring: true, string: openRecurrence.dueString } };
  assert.equal(matchesCalendarOwnedRecurringRuleAtOccurrence(openTask, current, openRecurrence, "Europe/London"), true);
  assert.equal(matchesCalendarOwnedRecurringRuleAtOccurrence({ ...openTask, due: { ...openTask.due,
    string: "every 2 weeks on Monday, Friday starting 4 Jan 2027" } }, current, openRecurrence, "Europe/London"), false);

  const threeWeek = { id: "three-week-alternating-weekdays", summary: "Task", start: { date: "2027-01-04" },
    recurrence: ["RRULE:FREQ=WEEKLY;INTERVAL=3;BYDAY=MO,WE;COUNT=6"] };
  const threeWeekDates = ["2027-01-04", "2027-01-06", "2027-01-25", "2027-01-27", "2027-02-15", "2027-02-17"];
  const threeWeekSchedule = threeWeekDates.map((date, index) => ({ id: `three-week-${index}`,
    recurringEventId: threeWeek.id, status: "confirmed", originalStartTime: { date }, start: { date } }));
  assert.equal(finiteCalendarRuleCandidate(threeWeek), true);
  const threeWeekRecurrence = await verifiedCalendarOwnedRecurrence(threeWeek, threeWeekSchedule, "Europe/London");
  assert.equal(threeWeekRecurrence.dueString,
    "every 3 weeks on Monday, Wednesday starting 4 Jan 2027 and ending 17 Feb 2027");
  assert.deepEqual(threeWeekRecurrence.weekdays, ["Monday", "Wednesday"]);
  const threeWeekTask = { id: "three-week-task",
    ...calendarOwnedRecurringTaskPayload(threeWeekSchedule[0], threeWeekRecurrence, "Europe/London") };
  assert.equal(matchesCalendarOwnedRecurringTask(threeWeekTask, threeWeekSchedule[0], threeWeekRecurrence, "Europe/London"), true,
    JSON.stringify(calendarOwnedRecurringTaskReadback(threeWeekTask, threeWeekSchedule[0], threeWeekRecurrence, "Europe/London")));
  assert.equal(await verifiedCalendarOwnedRecurrence(threeWeek, threeWeekSchedule.slice(1), "Europe/London"), undefined,
    "an incomplete finite three-week inventory cannot be adopted");

  const threeWeekOpen = { ...threeWeek, id: "three-week-open",
    recurrence: ["RRULE:FREQ=WEEKLY;INTERVAL=3;BYDAY=MO,WE"] };
  assert.equal(nativeCalendarRecurrenceCandidate(threeWeekOpen), true);
  const threeWeekOpenSchedule = threeWeekSchedule.slice(0, 4)
    .map(instance => ({ ...instance, recurringEventId: threeWeekOpen.id }));
  const threeWeekOpenRecurrence = calendarOwnedTodoistRecurrence(threeWeekOpen, threeWeekOpenSchedule, "Europe/London");
  assert.equal(threeWeekOpenRecurrence.dueString, "every 3 weeks on Monday, Wednesday starting 4 Jan 2027");
  const threeWeekCurrent = threeWeekOpenSchedule[1];
  const threeWeekOpenTask = { id: "three-week-open-task", due: { date: threeWeekCurrent.start.date,
    is_recurring: true, string: threeWeekOpenRecurrence.dueString } };
  assert.equal(matchesCalendarOwnedRecurringRuleAtOccurrence(
    threeWeekOpenTask, threeWeekCurrent, threeWeekOpenRecurrence, "Europe/London"), true);

  const timedThreeWeek = { id: "timed-three-week-alternating-weekdays", summary: "Task",
    start: { dateTime: "2027-03-08T09:00:00+00:00", timeZone: "Europe/London" },
    recurrence: ["RRULE:FREQ=WEEKLY;INTERVAL=3;BYDAY=MO,WE;COUNT=6"] };
  const timedThreeWeekStarts = ["2027-03-08T09:00:00+00:00", "2027-03-10T09:00:00+00:00",
    "2027-03-29T08:00:00+00:00", "2027-03-31T08:00:00+00:00",
    "2027-04-19T08:00:00+00:00", "2027-04-21T08:00:00+00:00"];
  const timedThreeWeekSchedule = timedThreeWeekStarts.map((dateTime, index) => ({
    id: `timed-three-week-${index}`, recurringEventId: timedThreeWeek.id, status: "confirmed",
    originalStartTime: { dateTime, timeZone: "Europe/London" },
    start: { dateTime, timeZone: "Europe/London" },
  }));
  const timedThreeWeekRecurrence = await verifiedCalendarOwnedRecurrence(
    timedThreeWeek, timedThreeWeekSchedule, "Europe/London",
  );
  assert.equal(timedThreeWeekRecurrence.dueString,
    "every 3 weeks on Monday, Wednesday at 9:00am starting 8 Mar 2027 and ending 21 Apr 2027");
  const timedThreeWeekTask = { id: "timed-three-week-task",
    ...calendarOwnedRecurringTaskPayload(timedThreeWeekSchedule[0], timedThreeWeekRecurrence, "Europe/London") };
  assert.equal(matchesCalendarOwnedRecurringTask(
    timedThreeWeekTask, timedThreeWeekSchedule[0], timedThreeWeekRecurrence, "Europe/London",
  ), true, JSON.stringify(calendarOwnedRecurringTaskReadback(
    timedThreeWeekTask, timedThreeWeekSchedule[0], timedThreeWeekRecurrence, "Europe/London",
  )));

  const timed = { id: "timed-alternating-weekdays", summary: "Task",
    start: { dateTime: "2027-03-08T09:00:00+00:00", timeZone: "Europe/London" },
    recurrence: ["RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;COUNT=5"] };
  const timedStarts = ["2027-03-08T09:00:00+00:00", "2027-03-10T09:00:00+00:00",
    "2027-03-22T09:00:00+00:00", "2027-03-24T09:00:00+00:00", "2027-04-05T08:00:00+00:00"];
  const timedSchedule = timedStarts.map((dateTime, index) => ({ id: `timed-alternating-${index}`,
    recurringEventId: timed.id, status: "confirmed", originalStartTime: { dateTime, timeZone: "Europe/London" },
    start: { dateTime, timeZone: "Europe/London" } }));
  const timedRecurrence = await verifiedCalendarOwnedRecurrence(timed, timedSchedule, "Europe/London");
  assert.equal(timedRecurrence.dueString,
    "every 2 weeks on Monday, Wednesday at 9:00am starting 8 Mar 2027 and ending 5 Apr 2027");
  const timedTask = { id: "timed-alternating-task",
    ...calendarOwnedRecurringTaskPayload(timedSchedule[0], timedRecurrence, "Europe/London") };
  assert.equal(matchesCalendarOwnedRecurringTask(timedTask, timedSchedule[0], timedRecurrence, "Europe/London"), true,
    JSON.stringify(calendarOwnedRecurringTaskReadback(timedTask, timedSchedule[0], timedRecurrence, "Europe/London")));
});

test("finite fixed monthly day lists preserve every date and the inclusive end", () => {
  const master = { id: "finite-month-days", summary: "Task", start: { date: "2027-01-02" },
    recurrence: ["RRULE:FREQ=MONTHLY;BYMONTHDAY=2,15,27;UNTIL=20270331"] };
  const dates = ["2027-01-02", "2027-01-15", "2027-01-27", "2027-02-02", "2027-02-15", "2027-02-27",
    "2027-03-02", "2027-03-15", "2027-03-27"];
  const schedule = dates.map((date, index) => ({ id: `month-day-${index}`, recurringEventId: master.id,
    status: "confirmed", originalStartTime: { date }, start: { date } }));
  const recurrence = calendarOwnedTodoistRecurrence(master, schedule, "Europe/London");
  assert.equal(recurrence.dueString, "every 2, 15, 27 starting 2 Jan 2027 and ending 31 Mar 2027");
  assert.deepEqual(recurrence.monthDays, [2, 15, 27]);
  const task = { id: "month-day-task", ...calendarOwnedRecurringTaskPayload(schedule[0], recurrence, "Europe/London") };
  assert.match(calendarOwnedRecurringTaskPayload(schedule[1], recurrence, "Europe/London").due.string,
    /starting 2 Jan 2027 and ending 31 Mar 2027$/i,
    "a general multi-date monthly UNTIL projection must not re-anchor from a later instance");
  assert.equal(matchesCalendarOwnedRecurringTask(task, schedule[0], recurrence, "Europe/London"), true,
    JSON.stringify(calendarOwnedRecurringTaskReadback(task, schedule[0], recurrence, "Europe/London")));
  assert.equal(calendarOwnedTodoistRecurrence(master, schedule.slice(1), "Europe/London"), undefined);
  assert.equal(finiteCalendarRuleCandidate({ id: "month-end-days", start: { date: "2027-01-29" },
    recurrence: ["RRULE:FREQ=MONTHLY;BYMONTHDAY=29,31;COUNT=4"] }, "Europe/London"), false,
  "Todoist month-end rollover is not equivalent to Calendar's skipped dates");
});

test("finite all-day weekly UNTIL preserves its inclusive boundary after exact instance readback", async () => {
  const master = {
    id: "master", iCalUID: "series", summary: "Task", description: "",
    start: { date: "2027-01-01" }, recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=FR;UNTIL=20270123"],
  };
  const schedule = ["2027-01-01", "2027-01-08", "2027-01-15", "2027-01-22"].map((date, index) => ({
    id: `instance-${index + 1}`, recurringEventId: "master", status: "confirmed",
    originalStartTime: { date }, start: { date }, end: { date: new Date(Date.parse(`${date}T00:00:00Z`) + 86400000).toISOString().slice(0, 10) },
  }));
  const recurrence = await verifiedCalendarOwnedRecurrence(master, schedule, "Europe/London");
  assert.equal(recurrence.endDate, "2027-01-23");
  assert.match(recurrence.dueString, /ending 23 Jan 2027$/);
  assert.equal(recurrence.semantic.until, "20270123");
  const payload = calendarOwnedRecurringTaskPayload({ ...schedule[0], summary: "Task" }, recurrence, "Europe/London");
  assert.equal(todoistRecurrenceToRrule({ id: "task", due: payload.due }, {
    start: "2027-01-01", timeZone: "Europe/London",
  }), "RRULE:FREQ=WEEKLY;BYDAY=FR;UNTIL=20270123");
  assert.equal(await verifiedCalendarOwnedRecurrence(master, schedule.slice(1), "Europe/London"), undefined,
    "an incomplete finite occurrence inventory is rejected");
});

test("finite weekly UNTIL payload starts at the verified outstanding occurrence and keeps the inclusive end", async () => {
  const master={id:"finite-continuation",iCalUID:"finite-continuation-series",summary:"Task",
    start:{date:"2026-12-29"},recurrence:["RRULE:FREQ=WEEKLY;WKST=MO;UNTIL=20270319;BYDAY=TU"]};
  const schedule=Array.from({length:12},(_,index)=>{
    const date=new Date(Date.UTC(2026,11,29+index*7)).toISOString().slice(0,10);
    return {id:`finite-${date}`,recurringEventId:master.id,status:"confirmed",originalStartTime:{date},
      start:{date},end:{date:new Date(Date.parse(`${date}T00:00:00Z`)+86400000).toISOString().slice(0,10)}};
  });
  const recurrence=await verifiedCalendarOwnedRecurrence(master,schedule,"Europe/London");
  assert.ok(recurrence);
  assert.equal(recurrence.endDate,"2027-03-19");
  assert.equal(schedule.length,12);
  assert.equal(schedule.at(-1).start.date,"2027-03-16");
  assert.equal(schedule.some(item=>item.start.date>"2027-03-19"),false);
  const active=schedule[1];
  const ordinaryProjection=calendarOwnedRecurringTaskPayload(active,recurrence,"Europe/London");
  assert.match(ordinaryProjection.due.string,/starting 29 Dec 2026 and ending 19 Mar 2027$/i,
    "general UNTIL projections retain their original anchor");
  const payload=calendarOwnedRecurringTaskPayload(active,recurrence,"Europe/London",true);
  assert.match(payload.due.string,/starting 5 Jan 2027 and ending 19 Mar 2027$/i);
  assert.equal(payload.due.date,"2027-01-05");
  assert.equal(todoistRecurrenceToRrule({id:"task",due:payload.due},{start:"2027-01-05",timeZone:"Europe/London"}),
    "RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20270319");
  const endingOnly={id:"task",due:{...payload.due,
    string:"every Tuesday ending 19 Mar 2027"}};
  assert.equal(calendarOwnedRecurringTaskReadback(endingOnly,active,recurrence,"Europe/London").matches,true,
    "provider ending-only canonicalization is accepted by semantic readback");
});

test("finite weekly COUNT verifies more than the shared 100-occurrence comparison window", () => {
  const start = "2027-01-01";
  const master = { id: "master", start: { date: start }, recurrence: ["RRULE:FREQ=WEEKLY;COUNT=101"] };
  const schedule = Array.from({ length: 101 }, (_, index) => {
    const date = new Date(Date.parse(`${start}T00:00:00Z`) + index * 7 * 86_400_000).toISOString().slice(0, 10);
    return { id: `instance-${index + 1}`, recurringEventId: "master", status: "confirmed",
      originalStartTime: { date }, start: { date }, end: { date: new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10) } };
  });
  const recurrence = calendarOwnedTodoistRecurrence(master, schedule, "Europe/London");
  assert.equal(recurrence.endDate, "2028-12-01");
  assert.match(recurrence.dueString, /ending 1 Dec 2028$/);
  const untilMaster = { ...master, recurrence: ["RRULE:FREQ=WEEKLY;UNTIL=20281201"] };
  const untilRecurrence = calendarOwnedTodoistRecurrence(untilMaster, schedule, "Europe/London");
  assert.equal(untilRecurrence.endDate, "2028-12-01");
  assert.match(untilRecurrence.dueString, /ending 1 Dec 2028$/);
});

test("weekly recurrence phrase preserves Calendar wall time through the London DST boundary", () => {
  const master = weeklyMaster("2027-03-21T09:00:00Z");
  const schedule = instances([
    "2027-03-21T09:00:00Z", "2027-03-28T08:00:00Z",
    "2027-04-04T08:00:00Z", "2027-04-11T08:00:00Z",
  ]);
  const recurrence = calendarOwnedTodoistRecurrence(master, schedule, "Europe/London");
  assert.equal(recurrence.dueString, "every Sunday at 9:00am starting 21 Mar 2027 and ending 11 Apr 2027");
});

test("all-day finite weekly recurrence preserves date-only Todoist due values", () => {
  const master = { ...weeklyMaster("2099-09-02"), start: { date: "2099-09-02" } };
  const schedule = [2, 9, 16, 23].map((day, index) => ({
    id: `all-day-${day}`, recurringEventId: master.id, status: index === 1 ? "cancelled" : "confirmed",
    originalStartTime: { date: `2099-09-${String(day).padStart(2, "0")}` },
    start: { date: `2099-09-${String(day).padStart(2, "0")}` }, end: { date: `2099-09-${String(day + 1).padStart(2, "0")}` },
  }));
  const recurrence = calendarOwnedTodoistRecurrence(master, schedule, "Europe/London");
  assert.equal(recurrence.dueString, "every Wednesday starting 2 Sep 2099 and ending 23 Sep 2099");
  const payload = calendarOwnedRecurringTaskPayload(schedule[0], recurrence);
  assert.equal(payload.due.date, "2099-09-02");
  assert.equal(payload.due.datetime, undefined);
  assert.equal(matchesCalendarOwnedRecurringTask({
    id: "task", content: "Task", due: { date: "2099-09-02", is_recurring: true, string: recurrence.dueString },
  }, schedule[0], recurrence), true);
});

test("historical finite weekly projection preserves its remaining inclusive end bound", () => {
  const master = { id: "finite-historical", status: "confirmed", summary: "Weekly task",
    start: { date: "2099-09-02" }, recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"] };
  const schedule = [2, 9, 16, 23].map((day, index) => ({
    id: "finite-historical-" + index, recurringEventId: master.id, status: "confirmed",
    originalStartTime: { date: `2099-09-${String(day).padStart(2, "0")}` },
    start: { date: `2099-09-${String(day).padStart(2, "0")}` },
  }));
  const recurrence = calendarOwnedTodoistRecurrence(master, schedule, "Europe/London");
  const payload = calendarOwnedRecurringTaskPayload(schedule[1], recurrence, "Europe/London");
  assert.equal(payload.due.date, "2099-09-09");
  assert.equal(payload.due.string, "every Wednesday starting 9 Sep 2099 and ending 23 Sep 2099");
  const task = { id: "finite-projection", ...payload };
  assert.equal(matchesCalendarOwnedRecurringTask(task, schedule[1], recurrence, "Europe/London"), true);
  assert.equal(matchesCalendarOwnedRecurringTask({ ...task, due: { ...task.due, date: "2099-09-02" } },
    schedule[1], recurrence, "Europe/London"), false);
  assert.equal(recurrence.semantic.startDate, "2099-09-02");
});

test("unsupported or incomplete finite weekly recurrence inventories fail closed", () => {
  const master = weeklyMaster("2026-11-04T14:00:00Z", "RRULE:FREQ=DAILY;COUNT=4");
  const schedule = instances(["2026-11-04T14:00:00Z"]);
  assert.equal(calendarOwnedTodoistRecurrence(master, schedule, "Europe/London"), undefined);
   assert.equal(calendarOwnedTodoistRecurrence(weeklyMaster("2026-11-04T14:00:00Z"), schedule, "Europe/London"), undefined);
});


test("indefinite weekly, monthly and annual Calendar patterns produce real Todoist recurrences", () => {
  const examples = [
    { start: "2026-11-04T14:00:00Z", rule: "RRULE:FREQ=WEEKLY;BYDAY=WE",
      text: "every Wednesday at 2:00pm starting 4 Nov 2026", frequency: "weekly" },
    { start: "2026-11-15T14:00:00Z", rule: "RRULE:FREQ=MONTHLY;BYMONTHDAY=15",
      text: "every 15th at 2:00pm starting 15 Nov 2026", frequency: "monthly" },
    { start: "2026-10-10T14:00:00Z", rule: "RRULE:FREQ=YEARLY;BYMONTH=10;BYMONTHDAY=10",
      text: "every year at 3:00pm starting 10 Oct 2026", frequency: "yearly" },
  ];
  for (const { start, rule, text, frequency } of examples) {
    const master = weeklyMaster(start, rule);
    assert.equal(nativeCalendarRecurrenceCandidate(master), true);
    const recurrence = calendarOwnedTodoistRecurrence(master, [], "Europe/London");
    assert.equal(recurrence.frequency, frequency);
    assert.equal(recurrence.dueString, text);
    const event = { id: "active", start: master.start, summary: "Appointment" };
    const due = { date: start, datetime: start, is_recurring: true, string: text };
    const task = { id: "task", content: "Appointment", due };
    assert.equal(calendarOwnedRecurringTaskPayload(event, recurrence).due.is_recurring, true);
    assert.equal(matchesCalendarOwnedRecurringTask(task, event, recurrence, "Europe/London"), true);
    assert.equal(matchesCalendarOwnedRecurringRule(task, recurrence, "Europe/London"), true);
    assert.equal(matchesCalendarOwnedRecurringTask({ ...task, due: { ...due, string: "every day" } },
      event, recurrence, "Europe/London"), false);
  }
});

test("cross-midnight Calendar exception keeps Friday cadence and projects its Saturday effective start", () => {
  const master = { id: "overnight-master", summary: "Overnight shift", description: "",
    start: { dateTime: "2027-01-01T23:30:00Z", timeZone: "Europe/London" },
    end: { dateTime: "2027-01-02T00:30:00Z", timeZone: "Europe/London" },
    recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=FR"] };
  const moved = { id: "overnight-moved-instance", recurringEventId: master.id, status: "confirmed",
    originalStartTime: { dateTime: "2027-01-08T23:30:00Z", timeZone: "Europe/London" },
    start: { dateTime: "2027-01-09T00:15:00Z", timeZone: "Europe/London" },
    end: { dateTime: "2027-01-09T01:15:00Z", timeZone: "Europe/London" } };
  const recurrence = calendarOwnedTodoistRecurrence(master, [moved], "Europe/London");
  assert.ok(recurrence);
  assert.equal(recurrence.dueString, "every Friday at 11:30pm starting 1 Jan 2027");

  const payload = calendarOwnedRecurringTaskPayload(moved, recurrence, "Europe/London");
  const task = { id: "overnight-task", ...payload };
  assert.equal(task.due.datetime, moved.start.dateTime,
    "Todoist's current due follows the moved occurrence's effective start after midnight");
  assert.equal(task.due.string, recurrence.dueString,
    "the recurrence rule remains anchored to the immutable Friday originalStartTime");
  assert.equal(matchesCalendarOwnedRecurringTask(task, moved, recurrence, "Europe/London"), true);
  assert.equal(master.end.dateTime, "2027-01-02T00:30:00Z", "the Calendar master duration still crosses midnight");
});

test("daily Calendar rules, including intervals, map to equivalent Todoist recurrences", () => {
  for (const [rule, text, interval] of [
    ["RRULE:FREQ=DAILY", "every day starting 4 Nov 2026", undefined],
    ["RRULE:FREQ=DAILY;INTERVAL=2", "every 2 days starting 4 Nov 2026", 2],
  ]) {
    const master = { id: "master", start: { date: "2026-11-04" }, recurrence: [rule] };
    assert.equal(nativeCalendarRecurrenceCandidate(master), true);
    const recurrence = calendarOwnedTodoistRecurrence(master, [], "Europe/London");
    assert.equal(recurrence.frequency, "daily");
    assert.equal(recurrence.interval, interval);
    assert.equal(recurrence.dueString, text);
    const event = { id: "active", start: { date: "2026-11-08" }, summary: "Daily task" };
    const task = { id: "task", content: "Daily task", due: {
      date: "2026-11-08", is_recurring: true, string: text,
    } };
    assert.equal(matchesCalendarOwnedRecurringTask(task, event, recurrence, "Europe/London"), true);
    assert.equal(matchesCalendarOwnedRecurringRule(task, recurrence, "Europe/London"), true);
    assert.equal(matchesCalendarOwnedRecurringRule({ ...task, due: { ...task.due, string: "every day" } }, recurrence, "Europe/London"), interval === undefined);
  }
});

test("Calendar-owned recurrence rule remains verifiable when the active Todoist due needs restoration", () => {
  const master = { id: "master", start: { dateTime: "2026-11-04T15:00:00Z", timeZone: "Europe/London" },
    recurrence: ["RRULE:FREQ=DAILY"] };
  const recurrence = calendarOwnedTodoistRecurrence(master, [], "Europe/London");
  const event = { id: "active", recurringEventId: "master", status: "confirmed",
    originalStartTime: { dateTime: "2026-11-08T15:00:00Z", timeZone: "Europe/London" },
    start: { dateTime: "2026-11-08T15:00:00Z", timeZone: "Europe/London" },
    end: { dateTime: "2026-11-08T15:30:00Z", timeZone: "Europe/London" } };
  const task = { id: "task", due: { datetime: "2026-11-08T15:30:00Z", timezone: "Europe/London",
    string: recurrence.dueString, is_recurring: true } };

  assert.equal(matchesCalendarOwnedRecurringRule(task, recurrence, "Europe/London"), false,
    "the active due time differs while the recurrence text remains unchanged");
  assert.equal(matchesCalendarOwnedRecurringRuleAtOccurrence(task, event, recurrence, "Europe/London"), true,
    "the rule is checked using the immutable Calendar occurrence anchor");
});

test("historical weekly, monthly, and yearly interval rules project from an active date without resetting phase", () => {
  const cases = [
    { rule: "RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO", dates: ["2026-11-02", "2026-11-16", "2026-11-30", "2026-12-14"], phrase: "every other mon starting 16 Nov 2026" },
    { rule: "RRULE:FREQ=MONTHLY;INTERVAL=3;BYMONTHDAY=15", dates: ["2026-01-15", "2026-04-15", "2026-07-15", "2026-10-15"], phrase: "every 3 months starting 15 Apr 2026" },
    { rule: "RRULE:FREQ=YEARLY;INTERVAL=2;BYMONTH=1;BYMONTHDAY=1", dates: ["2023-01-01", "2025-01-01", "2027-01-01", "2029-01-01"], phrase: "every 2 years starting 1 Jan 2025" },
  ];
  for (const example of cases) {
    const master = { id: "interval-master", start: { date: example.dates[0] }, recurrence: [example.rule] };
    const schedule = example.dates.map((date, index) => ({ id: `interval-${index}`, recurringEventId: master.id,
      status: "confirmed", originalStartTime: { date }, start: { date } }));
    assert.equal(nativeCalendarRecurrenceCandidate(master), true, example.rule);
    const recurrence = calendarOwnedTodoistRecurrence(master, schedule, "Europe/London");
    assert.ok(recurrence, example.rule);
    const active = schedule[1];
    const payload = calendarOwnedRecurringTaskPayload(active, recurrence, "Europe/London");
    assert.equal(payload.due.string, example.phrase);
    const task = { id: "interval-task", ...payload };
    assert.equal(matchesCalendarOwnedRecurringTask(task, active, recurrence, "Europe/London"), true,
      `${example.rule}: ${JSON.stringify(calendarOwnedRecurringTaskReadback(task, active, recurrence, "Europe/London"))}`);
    for (const occurrence of schedule.slice(1)) {
      const advanced = { ...task, due: { ...task.due, date: occurrence.start.date } };
      assert.equal(matchesCalendarOwnedRecurringTask(advanced, occurrence, recurrence, "Europe/London"), true,
        `${example.rule} at ${occurrence.start.date}`);
    }
    assert.equal(recurrence.semantic.startDate, example.dates[0], "the immutable RRULE anchor remains unchanged");
  }
});

test("all-day native rules and Todoist's normalized no-start recurrence remain valid", () => {
  const shapes = [
    { date: "2099-09-02", rule: "RRULE:FREQ=WEEKLY", normalized: "every Wednesday" },
    { date: "2099-09-15", rule: "RRULE:FREQ=MONTHLY", normalized: "every 15th" },
    { date: "2099-10-10", rule: "RRULE:FREQ=YEARLY", normalized: "every October 10" },
  ];
  for (const { date, rule, normalized } of shapes) {
    const event = { id: "master", start: { date }, recurrence: [rule] };
    const recurrence = calendarOwnedTodoistRecurrence(event, [], "Europe/London");
    const task = { id: "task", due: { date, string: normalized, is_recurring: true } };
    assert.equal(matchesCalendarOwnedRecurringTask(task, event, recurrence, "Europe/London"), true);
    assert.equal(matchesCalendarOwnedRecurringRule(task, recurrence, "Europe/London"), true);
    assert.equal(matchesCalendarOwnedRecurringRule({ ...task, due: { ...task.due, is_recurring: false } }, recurrence), false);
    if (rule === "RRULE:FREQ=YEARLY") {
      for (const phrase of ["every year", "yearly", "annually", "annual", "every 10 Oct",
        "every 10 October", "every October 10th", "every 10th October", "every Oct 10"]) {
        const matching = { ...task, due: { ...task.due, string: phrase } };
        const genericAnnual = ["every year", "yearly", "annually", "annual"].includes(phrase.toLowerCase());
        assert.equal(todoistRecurrenceToRrule(matching), genericAnnual ? rule : "RRULE:FREQ=YEARLY;BYMONTHDAY=10;BYMONTH=10", phrase);
        assert.equal(classifyTodoistRule(phrase, { start: date }).semantic.frequency, "YEARLY", phrase);
        assert.equal(matchesCalendarOwnedRecurringRule(matching, recurrence, "Europe/London"), true, phrase);
        assert.equal(matchesCalendarOwnedRecurringTask(matching, event, recurrence, "Europe/London"), true, phrase);
        assert.equal(matchesCalendarOwnedRecurringTask({ ...matching, due: { ...matching.due, date: "2099-11-26" } },
          event, recurrence, "Europe/London"), false, phrase);
      }
    }
  }
});


test("generic annual cadence uses the task's own verified civil date, not the compared occurrence", () => {
  const master = { id: "master", start: { date: "2027-06-06" }, recurrence: ["RRULE:FREQ=YEARLY"] };
  const recurrence = calendarOwnedTodoistRecurrence(master, [], "Europe/London");
  const task = { id: "task", due: { date: "2026-11-26", string: "every year", is_recurring: true } };
  assert.equal(matchesCalendarOwnedRecurringRule(task, recurrence, "Europe/London"), false);
  assert.equal(calendarOwnedRecurringTaskReadback(task, master, recurrence, "Europe/London").observed.month, 11);
  const missing = { ...task, due: { string: "every year", is_recurring: true } };
  assert.equal(calendarOwnedRecurringTaskReadback(missing, master, recurrence, "Europe/London").observed.recurrenceParsed, false);
  const timed = weeklyMaster("2027-06-05T23:30:00Z", "RRULE:FREQ=YEARLY");
  const timedRule = calendarOwnedTodoistRecurrence(timed, [], "Europe/London");
  const timedTask = { id: "task", due: { datetime: "2027-06-05T23:30:00Z", string: "every year", is_recurring: true } };
  assert.equal(matchesCalendarOwnedRecurringRule(timedTask, timedRule, "Europe/London"), true);
  assert.equal(matchesCalendarOwnedRecurringRule(timedTask, timedRule), false);
});

test("native weekly recurrence checks the London-local day across UTC midnight", () => {
  const master = weeklyMaster("2027-07-06T23:30:00Z", "RRULE:FREQ=WEEKLY;BYDAY=WE");
  const scheduled = instances(["2027-07-06T23:30:00Z"]);
  const recurrence = calendarOwnedTodoistRecurrence(master, scheduled, "Europe/London");
  assert.equal(recurrence.weekday, "Wednesday");
  assert.equal(recurrence.startDate, "2027-07-07");
  const event = { ...scheduled[0], start: master.start };
  const task = { id: "task", due: {
    date: "2027-07-06T23:30:00Z", is_recurring: true, string: recurrence.dueString,
  } };
  assert.equal(matchesCalendarOwnedRecurringRule(task, recurrence, "Europe/London"), true);
  assert.equal(matchesCalendarOwnedRecurringTask(task, event, recurrence, "Europe/London"), true);
  assert.equal(matchesCalendarOwnedRecurringRule(task, recurrence), false,
    "unverified timezone cannot prove an offset datetime's logical weekday");
});

test("complex, incomplete, or unrepresentable Calendar recurrences are never silently approximated", () => {
  const invalid = [
    ["2026-11-30", "RRULE:FREQ=MONTHLY"],
    ["2026-11-15", "RRULE:FREQ=MONTHLY;COUNT=5"],
    ["2026-11-15", "RRULE:FREQ=MONTHLY;UNTIL=20271231"],
    ["2028-02-29", "RRULE:FREQ=YEARLY"],
    ["2026-11-04", "RRULE:FREQ=WEEKLY;BYDAY=WE,FR"],
    ["2026-11-04", "RRULE:FREQ=WEEKLY;BYSETPOS=1"],
    ["2026-11-15", "RRULE:FREQ=MONTHLY;BYDAY=3SU"],
  ];
  for (const [date, rule] of invalid) {
    const master = { id: "master", start: { date }, recurrence: [rule] };
    assert.equal(calendarOwnedTodoistRecurrence(master, [], "Europe/London"), undefined, rule);
  }
  const weekly = calendarOwnedTodoistRecurrence({
    id: "master", start: { date: "2099-09-02" }, recurrence: ["RRULE:FREQ=WEEKLY"],
  }, [], "Europe/London");
  const event = { start: { date: "2099-09-02" } };
  assert.equal(matchesCalendarOwnedRecurringTask({
    id: "task", due: { date: "2099-09-02", is_recurring: true, string: "every Tuesday" },
  }, event, weekly), false);
  assert.equal(matchesCalendarOwnedRecurringTask({
    id: "task", due: { date: "2099-09-02", is_recurring: true, string: "every Wednesday ending 30 Sep" },
  }, event, weekly), false);
});

test("native recurrence requires a complete explicit exception inventory", async () => {
  const master = weeklyMaster("2026-11-04T14:00:00Z", "RRULE:FREQ=WEEKLY");
  const scoped = instances(["2026-11-04T14:00:00Z"]);
  assert.equal(await verifiedCalendarOwnedRecurrence(master, scoped, "Europe/London"), undefined,
    "missing provider method is not proof that there are no future exceptions");
  assert.equal((await verifiedCalendarOwnedRecurrence(master, scoped, "Europe/London", async () => [])).frequency, "weekly");
  let queried;
  const farFuture = { ...instances(["2028-11-01T14:00:00Z"])[0],
    id: "far-future", status: "cancelled" };
  const cancelled = await verifiedCalendarOwnedRecurrence(master, scoped, "Europe/London", async (id) => {
    queried = id; return [farFuture];
  });
  assert.equal(queried, master.id);
  assert.equal(cancelled?.frequency, "weekly", "a proven cancellation is retained as an occurrence exception");
  const moved = { ...farFuture, status: "confirmed", start: { dateTime: "2028-11-02T14:00:00Z" },
    end: { dateTime: "2028-11-02T14:30:00Z" } };
  assert.equal((await verifiedCalendarOwnedRecurrence(master, scoped, "Europe/London", async () => [moved]))?.frequency, "weekly");
});

test("native task payload uses verified timezone without a London default", () => {
  const master = {
    ...weeklyMaster("2026-11-04T14:00:00Z", "RRULE:FREQ=WEEKLY"),
    start: { dateTime: "2026-11-04T14:00:00Z" },
  };
  const recurrence = calendarOwnedTodoistRecurrence(master, [], "Europe/Berlin");
  const event = { ...master, recurrence: undefined };
  assert.equal(calendarOwnedRecurringTaskPayload(event, recurrence, "Europe/Berlin").due.timezone, "Europe/Berlin");
  assert.equal(calendarOwnedRecurringTaskPayload(event, recurrence).due.timezone, undefined);
});

test("native recurrence preserves moved Calendar exceptions and cancellations", () => {
  const master = weeklyMaster("2026-11-04T14:00:00Z", "RRULE:FREQ=WEEKLY");
  const series = instances(["2026-11-04T14:00:00Z", "2026-11-11T14:00:00Z"]);
  const moved = structuredClone(series);
  moved[1].start.dateTime = "2026-11-12T14:00:00Z";
  moved[1].end = { dateTime: "2026-11-12T14:30:00Z" };
  assert.equal(calendarOwnedTodoistRecurrence(master, moved, "Europe/London")?.frequency, "weekly",
    "the immutable original start keeps the base recurrence identity while Calendar retains the move");
  const cancelled = structuredClone(series);
  cancelled[1].status = "cancelled";
  assert.equal(calendarOwnedTodoistRecurrence(master, cancelled, "Europe/London").frequency, "weekly");
});

test("recurring task readback accepts Todoist date-text normalization but rejects changed schedule fields", () => {
  const master = weeklyMaster("2026-11-04T14:00:00Z");
  const schedule = instances([
    "2026-11-04T14:00:00Z", "2026-11-11T14:00:00Z",
    "2026-11-18T14:00:00Z", "2026-11-25T14:00:00Z",
  ]);
  const recurrence = calendarOwnedTodoistRecurrence(master, schedule, "Europe/London");
  const active = schedule[0];
  const task = {
    id: "task", content: "Task", description: "",
    due: { datetime: "2026-11-04T14:00:00Z", is_recurring: true, string: recurrence.dueString },
  };
  assert.equal(matchesCalendarOwnedRecurringTask(task, active, recurrence), true);
  const normalizedReadback = {
    ...task,
    due: { ...task.due, string: "every Wed at 2pm starting Nov 4 and ending Nov 25" },
  };
  assert.equal(matchesCalendarOwnedRecurringTask(normalizedReadback, active, recurrence), true);
  const mismatch = (due) => calendarOwnedRecurringTaskReadback({ ...task, due: { ...task.due, ...due } }, active, recurrence);
  assert.equal(mismatch({ string: "every Thursday at 2pm starting Nov 4 and ending Nov 25" }).matches, false);
  assert.equal(mismatch({ string: "every Wednesday at 2pm starting Nov 5 and ending Nov 25" }).matches, false);
  assert.equal(mismatch({ string: "every Wednesday at 2pm starting Nov 4 and ending Nov 26" }).matches, false);
  assert.equal(mismatch({ string: "every Wednesday at 2pm starting Nov 4 2027 and ending Nov 25 2027" }).matches, false);
  assert.equal(matchesCalendarOwnedRecurringTask({ ...task, due: { ...task.due, datetime: "2026-11-11T14:00:00Z" } }, active, recurrence), false);
  assert.equal(matchesCalendarOwnedRecurringTask({ ...task, due: { ...task.due, is_recurring: false } }, active, recurrence), false);

  const crossYear = { ...recurrence, dueString: "every Wednesday starting 23 Dec 2026 and ending 13 Jan 2027" };
  assert.equal(matchesCalendarOwnedRecurringRule({
    id: "task", due: { is_recurring: true, string: "every Wednesday starting 23 Dec and ending 13 Jan" },
  }, crossYear), false);

  const diagnostic = calendarOwnedRecurringTaskReadback(normalizedReadback, active, recurrence);
  assert.equal(diagnostic.expected.startDate, "2026-11-04");
  assert.equal(diagnostic.expected.endDate, "2026-11-25");
  assert.equal(diagnostic.observed.weekday, "Wednesday");
  assert.equal(diagnostic.observed.startYearOmitted, true);
  assert.equal(diagnostic.observed.endYearOmitted, true);
  assert.equal("dueString" in diagnostic.observed, false);
  const unrecognized = calendarOwnedRecurringTaskReadback({
    ...task,
    due: { ...task.due, string: "every Wednesday at 2pm starting on 4 Nov 2026 and ending on 25 Nov 2026" },
  }, active, recurrence);
  assert.deepEqual({
    phraseKind: unrecognized.observed.phraseKind,
    weekdayRecognized: unrecognized.observed.weekdayRecognized,
    startDateParsed: unrecognized.observed.startDateParsed,
    endDateParsed: unrecognized.observed.endDateParsed,
    timePresent: unrecognized.observed.timePresent,
    timeParsed: unrecognized.observed.timeParsed,
  }, {
    phraseKind: "starting_on_ending_on", weekdayRecognized: true,
    startDateParsed: true, endDateParsed: true, timePresent: true, timeParsed: true,
  });
  const invalidStart = calendarOwnedRecurringTaskReadback({
    ...task,
    due: { ...task.due, string: "every Wednesday starting on nonsense and ending on 25 Nov 2026" },
  }, active, recurrence);
  assert.equal(invalidStart.observed.startDateParsed, false);
  assert.equal(invalidStart.observed.endDateParsed, true);
  assert.equal(invalidStart.observed.weekdayRecognized, true);
  const invalidTime = calendarOwnedRecurringTaskReadback({
    ...task,
    due: { ...task.due, string: "every Wednesday at nonsense starting on 4 Nov 2026 and ending on 25 Nov 2026" },
  }, active, recurrence);
  assert.equal(invalidTime.observed.startDateParsed, true);
  assert.equal(invalidTime.observed.endDateParsed, true);
  assert.equal(invalidTime.observed.timePresent, true);
  assert.equal(invalidTime.observed.timeParsed, false);
  const fromUntil = calendarOwnedRecurringTaskReadback({
    ...task,
    due: { ...task.due, string: "every Wednesday at 2pm from 4 Nov 2026 until 25 Nov 2026" },
  }, active, recurrence);
  assert.deepEqual({
    phraseKind: fromUntil.observed.phraseKind,
    weekdayRecognized: fromUntil.observed.weekdayRecognized,
    startDateParsed: fromUntil.observed.startDateParsed,
    endDateParsed: fromUntil.observed.endDateParsed,
    timePresent: fromUntil.observed.timePresent,
    timeParsed: fromUntil.observed.timeParsed,
  }, {
    phraseKind: "from_until", weekdayRecognized: true,
    startDateParsed: true, endDateParsed: true, timePresent: true, timeParsed: true,
  });
  const wrongEnd = mismatch({ string: "every Wednesday at 2pm starting Nov 4 and ending Nov 26" });
  assert.equal(wrongEnd.expected.endDate, "2026-11-25");
  assert.equal(wrongEnd.observed.endDate, "11-26");
  assert.equal("dueString" in wrongEnd.observed, false);
});

test("ending-only Todoist readback uses the current date as the inclusive weekly start anchor", () => {
  const master = { id: "all-day-master", summary: "Task", start: { date: "2026-11-05" }, recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"] };
  const active = {
    id: "all-day-first", recurringEventId: master.id, status: "confirmed",
    originalStartTime: { date: "2026-11-05" }, start: { date: "2026-11-05" },
  };
  const schedule = ["2026-11-05", "2026-11-12", "2026-11-19", "2026-11-26"].map((date, index) => ({
    id: `all-day-${index}`, recurringEventId: master.id, status: "confirmed",
    originalStartTime: { date }, start: { date },
  }));
  const recurrence = calendarOwnedTodoistRecurrence(master, schedule, "Europe/London");
  const task = { id: "task", content: "Task", due: {
    date: "2026-11-05", is_recurring: true, string: "every Thursday ending 26 Nov 2026",
  } };

  const accepted = calendarOwnedRecurringTaskReadback(task, active, recurrence);
  assert.equal(accepted.matches, true);
  assert.deepEqual({ weekday: accepted.observed.weekday, startDate: accepted.observed.startDate, endDate: accepted.observed.endDate }, {
    weekday: "Thursday", startDate: "2026-11-05", endDate: "2026-11-26",
  });
  assert.equal("dueString" in accepted.observed, false);
  assert.equal("string" in accepted.observed, false);

  const readback = (due) => calendarOwnedRecurringTaskReadback({ ...task, due: { ...task.due, ...due } }, active, recurrence);
  assert.equal(readback({ string: "every Thursday ending 25 Nov 2026" }).matches, false, "wrong inclusive end is rejected");
  assert.equal(readback({ date: "2026-11-12" }).matches, false, "wrong current iteration is rejected");
  assert.equal(readback({ date: "2026-02-31" }).matches, false, "malformed current date is rejected");
  assert.equal(readback({ date: undefined }).matches, false, "missing current date is rejected");
  assert.equal(readback({ string: "every Thursday ending sometime" }).matches, false, "malformed ending is rejected");
  assert.equal(readback({ string: "every Friday ending 26 Nov 2026" }).matches, false, "wrong weekday is rejected");
  assert.equal(readback({ is_recurring: false }).matches, false, "non-recurring tasks are rejected");
  assert.equal(readback({ datetime: "2026-11-05T00:00:00Z", date: undefined }).matches, false, "timestamp-only anchors fail closed");

  const advancedTask = { ...task, due: { ...task.due, date: "2026-11-12" } };
  assert.equal(matchesCalendarOwnedRecurringRule(advancedTask, recurrence), true,
    "Todoist may advance its ending-only anchor before the completion webhook is handled");
  assert.equal(calendarOwnedRecurringTaskReadback(advancedTask, schedule[1], recurrence).matches, true,
    "an advanced current occurrence remains a valid recurrence readback");
  assert.equal(matchesCalendarOwnedRecurringRule({
    ...advancedTask, due: { ...advancedTask.due, date: "2026-11-06" },
  }, recurrence), false, "a due date outside the weekly series cadence is rejected");
  assert.equal(matchesCalendarOwnedRecurringRule({
    ...advancedTask, due: { ...advancedTask.due, date: "2026-12-03" },
  }, recurrence), false, "a due date beyond the finite series is rejected");

  const zonedAdvancedTask = {
    ...task,
    due: { ...task.due, date: "2026-11-13T02:00:00Z" },
  };
  assert.equal(matchesCalendarOwnedRecurringRule(zonedAdvancedTask, recurrence, "America/Los_Angeles"), true,
    "a verified timezone converts Todoist's zoned completion readback to the correct local recurrence date");
  assert.equal(matchesCalendarOwnedRecurringRule(zonedAdvancedTask, recurrence), false,
    "zoned timestamps fail closed when no timezone has been verified");
  assert.equal(matchesCalendarOwnedRecurringRule(zonedAdvancedTask, recurrence, "Not/A_Timezone"), false,
    "an invalid timezone fails closed instead of throwing");
  const zonedReadback = calendarOwnedRecurringTaskReadback(zonedAdvancedTask, active, recurrence, "America/Los_Angeles");
  assert.equal(zonedReadback.observed.startDate, "2026-11-12",
    "the anchor is derived from the timezone-local date across a UTC date boundary");
});

test("ending-only timed recurrence accepts Todoist's local datetime as the current date anchor", () => {
  const master = weeklyMaster("2026-11-05T14:00:00Z");
  const schedule = instances([
    "2026-11-05T14:00:00Z", "2026-11-12T14:00:00Z",
    "2026-11-19T14:00:00Z", "2026-11-26T14:00:00Z",
  ]);
  const recurrence = calendarOwnedTodoistRecurrence(master, schedule, "Europe/London");
  const active = schedule[0];
  const task = { id: "task", content: "Task", due: {
    date: "2026-11-05T14:00:00", datetime: "2026-11-05T14:00:00",
    timezone: "Europe/London", is_recurring: true,
    string: "every Thursday at 2pm ending 26 Nov 2026",
  } };

  const accepted = calendarOwnedRecurringTaskReadback(task, active, recurrence, "Europe/London");
  assert.equal(accepted.matches, true);
  assert.deepEqual({ weekday: accepted.observed.weekday, time: accepted.observed.time, startDate: accepted.observed.startDate, endDate: accepted.observed.endDate }, {
    weekday: "Thursday", time: "14:00", startDate: "2026-11-05", endDate: "2026-11-26",
  });
  assert.equal(calendarOwnedRecurringTaskReadback({
    ...task, due: { ...task.due, timezone: "America/New_York" },
  }, active, recurrence, "Europe/London").matches, false, "an explicit due timezone mismatch is rejected");
  assert.equal(calendarOwnedRecurringTaskReadback({
    ...task, due: { ...task.due, timezone: undefined },
  }, active, recurrence).matches, false, "a zone-less local datetime requires an independently verified timezone");
  assert.equal(calendarOwnedRecurringTaskReadback({
    ...task, due: { ...task.due, timezone: undefined },
  }, active, recurrence, "America/New_York").matches, false, "a verified timezone mismatch is rejected");
});

test("production-shaped timed recurrence readback accepts zone-less Todoist due only with verified matching zone", () => {
  const master = weeklyMaster("2026-11-05T09:00:00Z");
  const schedule = instances([
    "2026-11-05T09:00:00Z", "2026-11-12T09:00:00Z",
    "2026-11-19T09:00:00Z", "2026-11-26T09:00:00Z",
  ]);
  const recurrence = calendarOwnedTodoistRecurrence(master, schedule, "Europe/London");
  const task = { id: "task", content: "Task", due: {
    date: "2026-11-05T09:00:00", datetime: "2026-11-05T09:00:00",
    is_recurring: true, string: "every Thursday at 9am ending 26 Nov 2026",
  } };

  const missingVerification = calendarOwnedRecurringTaskReadback(task, schedule[0], recurrence);
  assert.equal(missingVerification.expected.weekday, "Thursday");
  assert.equal(missingVerification.expected.time, "09:00");
  assert.equal(missingVerification.expected.startDate, "2026-11-05");
  assert.equal(missingVerification.expected.endDate, "2026-11-26");
  assert.equal(missingVerification.observed.weekday, "Thursday");
  assert.equal(missingVerification.observed.time, "09:00");
  assert.equal(missingVerification.observed.startDate, "2026-11-05");
  assert.equal(missingVerification.observed.endDate, "2026-11-26");
  assert.equal(missingVerification.matches, false, "matching visible schedule fields are insufficient without verified zone context");

  assert.equal(calendarOwnedRecurringTaskReadback(task, schedule[0], recurrence, "Europe/London").matches, true);
  assert.equal(calendarOwnedRecurringTaskReadback(task, schedule[0], recurrence, "America/Los_Angeles").matches, false);
});

test("Todoist timezone lookup reads only user resource and exposes the IANA timezone", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let request;
  globalThis.fetch = async (url, init) => {
    request = { url: String(url), init };
    return new Response(JSON.stringify({ user: {
      timezone: "GMT +0:00", tz_info: { timezone: "Europe/London" }, token: "must-not-be-logged",
    } }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const zone = await new Todoist("secret-token").getTimeZone();
  assert.equal(zone, "Europe/London");
  assert.equal(request.url, "https://api.todoist.com/api/v1/sync");
  assert.equal(request.init.method, "POST");
  assert.equal(request.init.headers.get("authorization"), "Bearer secret-token");
  assert.deepEqual(JSON.parse(new URLSearchParams(request.init.body).get("resource_types")), ["user"]);
  assert.equal(new URLSearchParams(request.init.body).get("sync_token"), "*");
});


test("Google default WKST=MO preserves a native timed weekly Friday recurrence", async () => {
  const start = "2026-11-27T16:00:00Z";
  const master = weeklyMaster(start, "RRULE:FREQ=WEEKLY;WKST=MO;BYDAY=FR");
  const schedule = instances([start, "2026-12-04T16:00:00Z", "2026-12-11T16:00:00Z"]);
  assert.equal(nativeCalendarRecurrenceCandidate(master), true);
  const recurrence = calendarOwnedTodoistRecurrence(master, schedule, "Europe/London");
  assert.equal(recurrence?.dueString, "every Friday at 4:00pm starting 27 Nov 2026");
  const implicit = calendarOwnedTodoistRecurrence(weeklyMaster(start, "RRULE:FREQ=WEEKLY;BYDAY=FR"), schedule, "Europe/London");
  assert.equal(recurrence.dueString, implicit.dueString);
  const payload = calendarOwnedRecurringTaskPayload(schedule[0], recurrence, "Europe/London");
  assert.equal(payload.due.is_recurring, true);
  assert.equal(payload.due.string, recurrence.dueString);
  const task = { id: "same-task", due: { datetime: start, is_recurring: true, string: recurrence.dueString } };
  assert.equal(matchesCalendarOwnedRecurringTask(task, schedule[0], recurrence, "Europe/London"), true);
  assert.equal(matchesCalendarOwnedRecurringTask({ ...task, due: { ...task.due, datetime: schedule[1].start.dateTime } },
    schedule[1], recurrence, "Europe/London"), true);
  assert.equal(await verifiedCalendarOwnedRecurrence(master, schedule, "Europe/London"), undefined,
    "explicit exception inventory is still mandatory");
  for (const rule of [
    "RRULE:FREQ=WEEKLY;WKST=SU;BYDAY=FR",
    "RRULE:FREQ=WEEKLY;WKST=XX;BYDAY=FR",
    "RRULE:FREQ=WEEKLY;WKST=;BYDAY=FR",
    "RRULE:FREQ=WEEKLY;WKST=MO;WKST=MO;BYDAY=FR",
    "RRULE:FREQ=WEEKLY;WKST=MO;BYDAY=FR;BYHOUR=16",
  ]) {
    const invalid = weeklyMaster(start, rule);
    assert.equal(nativeCalendarRecurrenceCandidate(invalid), false, rule);
    assert.equal(calendarOwnedTodoistRecurrence(invalid, schedule, "Europe/London"), undefined, rule);
  }
});

test("weekly weekday lists translate through the shared RRULE semantics", async () => {
  const start = "2026-11-23";
  const master = {
    id: "weekday-list", status: "confirmed", start: { date: start },
    end: { date: "2026-11-24" },
    recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO,WE"],
  };
  const schedule = ["2026-11-23", "2026-11-25", "2026-11-30"].map((date, index) => {
    const end = new Date(date + "T00:00:00Z");
    end.setUTCDate(end.getUTCDate() + 1);
    return { id: `weekday-instance-${index}`, status: "confirmed", recurringEventId: master.id,
      originalStartTime: { date }, start: { date }, end: { date: end.toISOString().slice(0, 10) } };
  });
  assert.equal(nativeCalendarRecurrenceCandidate(master), true);
  const recurrence = calendarOwnedTodoistRecurrence(master, schedule, "Europe/London");
  assert.equal(recurrence?.dueString, "every mon, wed starting 23 Nov 2026");
  const task = { id: "weekday-list-task", due: { date: "2026-11-25", is_recurring: true, string: recurrence.dueString } };
  assert.equal(matchesCalendarOwnedRecurringTask(task, schedule[1], recurrence, "Europe/London"), true);
});


// #551: the provider honors the recurrence expression's starting clause
// rather than the separately supplied due.date. Exercise both boundaries.
for (const example of [
  { name: "annual production reproduction", rule: "RRULE:FREQ=YEARLY",
    dates: ["2026-01-01", "2027-01-01", "2028-01-01", "2029-01-01"], phrase: "1 Jan 2027" },
  { name: "daily interval", rule: "RRULE:FREQ=DAILY;INTERVAL=3",
    dates: ["2026-11-21", "2026-11-24", "2026-11-27", "2026-11-30"], phrase: "24 Nov 2026" },
  { name: "weekly", rule: "RRULE:FREQ=WEEKLY;BYDAY=MO",
    dates: ["2026-11-16", "2026-11-23", "2026-11-30", "2026-12-07"], phrase: "23 Nov 2026" },
  { name: "monthly", rule: "RRULE:FREQ=MONTHLY",
    dates: ["2026-10-15", "2026-11-15", "2026-12-15", "2027-01-15"], phrase: "15 Nov 2026" },
  { name: "monthly ordinal", rule: "RRULE:FREQ=MONTHLY;BYDAY=2MO",
    dates: ["2026-10-12", "2026-11-09", "2026-12-14", "2027-01-11"], phrase: "9 Nov 2026" },
  { name: "alternate weekly", rule: "RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO",
    dates: ["2026-11-02", "2026-11-16", "2026-11-30", "2026-12-14"], phrase: "16 Nov 2026" },
  { name: "monthly interval", rule: "RRULE:FREQ=MONTHLY;INTERVAL=3",
    dates: ["2026-01-15", "2026-04-15", "2026-07-15", "2026-10-15"], phrase: "15 Apr 2026" },
]) {
  test("#551: historical " + example.name + " projection preserves master cadence", () => {
    const master = { id: "historical", status: "confirmed",
      start: { date: example.dates[0] }, recurrence: [example.rule] };
    const schedule = example.dates.map((date, index) => ({
      id: "historical-" + index, recurringEventId: master.id, status: "confirmed",
      originalStartTime: { date }, start: { date },
    }));
    const recurrence = calendarOwnedTodoistRecurrence(master, schedule, "Europe/London");
    assert.ok(recurrence, example.name);
    const active = schedule[1];
    const payload = calendarOwnedRecurringTaskPayload(active, recurrence, "Europe/London");
    assert.equal(payload.due.date, example.dates[1]);
    assert.ok(payload.due.string.endsWith("starting " + example.phrase), payload.due.string);
    assert.equal(recurrence.startDate, example.dates[0], "master anchor stays immutable");
    // Readback models Todoist interpreting the generated starting clause.
    const task = { id: "task", ...payload };
    assert.equal(matchesCalendarOwnedRecurringTask(task, active, recurrence, "Europe/London"), true);
    assert.equal(matchesCalendarOwnedRecurringRule(task, recurrence, "Europe/London"), true);
    const advanced = { ...task, due: { ...task.due, date: example.dates[2] } };
    assert.equal(matchesCalendarOwnedRecurringTask(advanced, schedule[2], recurrence, "Europe/London"), true,
      "completion advancement retains original Calendar phase and projected start");
    assert.equal(matchesCalendarOwnedRecurringTask({ ...task, due: { ...task.due, date: example.dates[0] } },
      active, recurrence, "Europe/London"), false, "historical provider due must not pass readback");
    assert.deepEqual(master.start, { date: example.dates[0] });
    assert.deepEqual(master.recurrence, [example.rule]);
  });
}
