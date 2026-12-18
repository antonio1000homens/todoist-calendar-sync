import assert from "node:assert/strict";
import test from "node:test";
import { admitNewTodoistPhaseBNative, verifyInitialPhaseBCalendarWrite } from "../dist/todoist-phase-b-native-admission.js";
import { todoistPhaseBCandidate, verifyTodoistPhaseBReadback } from "../dist/todoist-calendar-phase-b.js";
import { GoogleCalendar } from "../dist/providers.js";

const at = "2026-11-08T09:20:00Z";
const project = "profile-project-id";
function task(due="2027-01-02", phrase="every 2, 15, 27", overrides={}) {
  return { id:"task-290", content:"test", project_id:project,
    updated_at:"2026-11-08T09:19:00Z",
    due:{date:due, string:phrase, is_recurring:true}, ...overrides };
}
function evidence(source, current=source) {
  return { source, providerReadback:current, eventName:"item:added",
    receivedAt:at, projectId:project, calendarTimeZone:"Europe/London",
    todoistTimeZone:"Europe/London", hasMapping:false,
    hasCalendarAlias:false, hasPendingRecovery:false };
}
test("fresh Todoist monthly-list creates an anchored candidate with explicit source identity", () => {
  const admitted=admitNewTodoistPhaseBNative(evidence(task()));
  assert.equal(admitted.admitted,true);
  assert.equal(admitted.rule,"RRULE:FREQ=MONTHLY;BYMONTHDAY=2,15,27");
  assert.equal(admitted.anchor.start,"2027-01-02");
  assert.equal(admitted.family,"multi_month_day");
});
test("alternate Friday and normalized quarterly aliases use anchored exact rules", () => {
  const fri=admitNewTodoistPhaseBNative(evidence(task("2027-01-08","every other Friday")));
  assert.equal(fri.admitted,true);
  assert.equal(fri.rule,"RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=FR");
  for(const alias of ["every quarter","quarterly","every 3 months"]){
    const quarter=admitNewTodoistPhaseBNative(evidence(task("2027-01-10",alias)));
    assert.equal(quarter.admitted,true,alias);
    assert.equal(quarter.rule,"RRULE:FREQ=MONTHLY;INTERVAL=3");
  }
});
test("common all-day recurrence families are admitted only with exact normalized semantics", () => {
  const cases = [
    ["2027-01-02", "every day", "RRULE:FREQ=DAILY"],
    ["2027-01-04", "every weekday", "RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR"],
    ["2027-01-04", "every 2 weeks on Monday and Wednesday", "RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE"],
    ["2027-01-15", "every 15th", "RRULE:FREQ=MONTHLY;BYMONTHDAY=15"],
    ["2027-01-05", "every first Tuesday", "RRULE:FREQ=MONTHLY;BYDAY=1TU"],
    ["2027-06-11", "every June 11", "RRULE:FREQ=YEARLY;BYMONTHDAY=11;BYMONTH=6"],
    ["2027-06-11", "every year", "RRULE:FREQ=YEARLY"],
  ];
  for (const [due, phrase, expected] of cases) {
    const admitted = admitNewTodoistPhaseBNative(evidence(task(due, phrase)));
    assert.equal(admitted.admitted, true, `${phrase}: ${JSON.stringify(admitted)}`);
    assert.equal(admitted.rule, expected, phrase);
  }
});
test("finite all-day recurrence is admitted with an inclusive bounded native rule", () => {
  const source = task("2027-01-01", "every Friday until 2027-01-15");
  const admitted = admitNewTodoistPhaseBNative(evidence(source));
  assert.equal(admitted.admitted, true, JSON.stringify(admitted));
  assert.equal(admitted.rule, "RRULE:FREQ=WEEKLY;BYDAY=FR;UNTIL=20270115");
});
test("finite annual month-list remains a native candidate with its exact inclusive end", () => {
  const source = task("2027-01-14", "every 14 Jan, 14 Apr ending 14 Apr 2028");
  const candidate = todoistPhaseBCandidate(source, {
    start: "2027-01-14", source: "verified_current_schedule", timeZone: "Europe/London",
  });
  assert.equal(candidate.reason, "provider_readback_required");
  assert.equal(candidate.candidateRrule,
    "RRULE:FREQ=YEARLY;BYMONTHDAY=14;BYMONTH=1,4;UNTIL=20280414");
});
test("supported recurrence repair uses the fresh current due as its new anchor",()=>{
  const source=task("2027-06-11","every June 11",{updated_at:"2026-11-26T10:42:42Z"});
  const repair=evidence(source,structuredClone(source));
  repair.eventName="item:updated";
  repair.receivedAt="2026-11-26T10:43:00Z";
  const admitted=admitNewTodoistPhaseBNative(repair);
  assert.equal(admitted.admitted,true);
  assert.equal(admitted.rule,"RRULE:FREQ=YEARLY;BYMONTHDAY=11;BYMONTH=6");
  assert.equal(admitted.anchor.start,"2027-06-11");
  assert.equal(admitted.anchor.source,"verified_current_schedule");
});
test("existing mapping, provider alias, recovery, edits, stale replay and task switch never infer DTSTART",()=>{
  const base=evidence(task());
  const faults=[
    {hasMapping:true}, {hasCalendarAlias:true}, {hasPendingRecovery:true},
    {receivedAt:"2026-11-09T09:20:00Z"},
    {source:task(undefined,undefined,{id:"another"})},
    {providerReadback:task("2027-01-15")},
    {providerReadback:task(undefined,undefined,{project_id:"other-profile"})},
    {providerReadback:task(undefined,undefined,{updated_at:undefined})},
    {source:task(undefined,undefined,{updated_at:undefined})},
    {calendarTimeZone:"UTC"}, {todoistTimeZone:"UTC"},
    {source:task(undefined,undefined,{is_completed:true})},
    {source:task(undefined,undefined,{completed_at:"2026-11-07T10:00:00Z"})},
  ];
  for(const change of faults) assert.equal(admitNewTodoistPhaseBNative({...base,...change}).admitted,false,JSON.stringify(change));
  const staleRepair={...base,eventName:"item:updated",providerReadback:task("2027-01-15")};
  assert.equal(admitNewTodoistPhaseBNative(staleRepair).admitted,false);
  const versionMismatch={...base,eventName:"item:updated",providerReadback:task(undefined,undefined,{updated_at:"2026-11-08T09:19:30Z"})};
  assert.equal(admitNewTodoistPhaseBNative(versionMismatch).admitted,false);
});
test("refuse overdue, timezone-mismatched timed, completion-relative, unsupported finite and month-end drift",()=>{
  for(const source of [
    task("2026-01-02"),
    task("2027-01-02T09:00:00", "every 2, 15, 27", {
      due: { date: "2027-01-02T09:00:00", timezone: "UTC", string: "every 2, 15, 27", is_recurring: true },
    }),
    task("2027-01-02","every! 2 days"),
    task("2027-01-02","every 2,15,27 until 31 Dec"),
    task("2027-01-29","every 29, 30, 31"),
    task("2027-01-31","every quarter"),
    task("2027-01-31","every 3 months"),
  ]) assert.equal(admitNewTodoistPhaseBNative(evidence(source)).admitted,false,source.due?.string);
});
test("phase B candidate rejects real-provider 29/30/31 and quarterly 31st divergence",()=>{
  const anchor=start=>({start,source:"verified_original_schedule"});
  assert.equal(todoistPhaseBCandidate(task("2027-01-29","every 29, 30, 31"),
    anchor("2027-01-29")).reason,"month_end_provider_drift");
  assert.equal(todoistPhaseBCandidate(task("2027-01-31","every 3 months"),
    anchor("2027-01-31")).reason,"month_end_provider_drift");
  const good=todoistPhaseBCandidate(task("2027-01-10","every 3 months"),anchor("2027-01-10"));
  assert.equal(good.reason,"provider_readback_required");
});
test("Todoist due.date timed values are parsed as instants, even when due.datetime is absent",()=>{
  const anchor={start:"2027-03-26T09:00:00Z",timeZone:"Europe/London",
    source:"verified_original_schedule"};
  const timed=task(undefined,"every other Friday at 9am",{
    due:{ date:"2027-03-26T09:00:00Z", timezone:"Europe/London",
      string:"every other Friday at 9am",is_recurring:true },
  });
  assert.equal(todoistPhaseBCandidate(timed,anchor).reason,"provider_readback_required");
  const moved={...timed,due:{...timed.due,date:"2027-04-09T08:00:00Z"}};
  assert.equal(todoistPhaseBCandidate(moved,anchor).reason,"provider_readback_required");
  assert.equal(todoistPhaseBCandidate({...timed,due:{...timed.due,date:"2027-04-09T09:00:00Z"}},anchor)
    .reason,"anchor_or_occurrence_mismatch");
  // A floating local timestamp without independent timezone proof is not admissible.
  const floating={...timed,due:{...timed.due,date:"2027-03-26T09:00:00"}};
  assert.equal(todoistPhaseBCandidate(floating,{start:anchor.start,
    source:"verified_original_schedule"}).reason,"invalid_or_unverified_due");
});

test("verified account timezone admits a floating timed due when Todoist omits its per-task timezone",()=>{
  const floating = task("2027-03-26", "every Friday at 9am", {
    due: { date: "2027-03-26T09:00:00", string: "every Friday at 9am", is_recurring: true },
  });
  const plan = admitNewTodoistPhaseBNative(evidence(floating));
  assert.equal(plan.admitted, true, JSON.stringify(plan));
  assert.equal(plan.rule, "RRULE:FREQ=WEEKLY;BYDAY=FR");
  const mismatched = structuredClone(floating);
  mismatched.due.timezone = "UTC";
  assert.equal(admitNewTodoistPhaseBNative(evidence(mismatched)).admitted, false);
});

test("timed weekly creation requires timezone agreement and verifies occurrences across DST", () => {
  const source = task("2027-03-26", "every Friday", {
    updated_at: "2026-11-08T09:19:00Z",
    due: { date: "2027-03-26T09:00:00Z", datetime: "2027-03-26T09:00:00Z",
      timezone: "Europe/London", string: "every Friday", is_recurring: true },
  });
  const plan = admitNewTodoistPhaseBNative(evidence(source));
  assert.equal(plan.admitted, true, JSON.stringify(plan));
  assert.equal(plan.rule, "RRULE:FREQ=WEEKLY;BYDAY=FR");
  assert.equal(plan.anchor.timeZone, "Europe/London");
  assert.equal(plan.readbackWindowStart, "2027-03-25T00:00:00Z");
  assert.equal(plan.readbackWindowEnd, "2027-04-11T00:00:00Z");
  const accountZoneTask = structuredClone(source);
  delete accountZoneTask.due.timezone;
  const accountZonePlan = admitNewTodoistPhaseBNative(evidence(accountZoneTask));
  assert.equal(accountZonePlan.admitted, true, JSON.stringify(accountZonePlan));
  assert.equal(accountZonePlan.anchor.timeZone, "Europe/London");
  const master = {
    id: "timed-master", etag: "timed-etag", status: "confirmed",
    start: { dateTime: "2027-03-26T09:00:00Z", timeZone: "Europe/London" },
    end: { dateTime: "2027-03-26T09:30:00Z", timeZone: "Europe/London" },
    recurrence: [plan.rule],
    extendedProperties: { shared: { taskId: source.id, todoistRecurrence: source.due.string.toLowerCase(),
      todoistAnchorStart: source.due.datetime, todoistAnchorAllDay: "false",
      todoistAnchorEnd: "2027-03-26T09:30:00Z", todoistAnchorTimeZone: "Europe/London",
      todoistPhaseBVersion: "1" } },
  };
  const instances = ["2027-03-26T09:00:00Z", "2027-04-02T08:00:00Z", "2027-04-09T08:00:00Z"]
    .map((dateTime, index) => {
      const end = new Date(Date.parse(dateTime) + 30 * 60_000).toISOString();
      const start = { dateTime, timeZone: "Europe/London" };
      return { id: `timed-${index}`, recurringEventId: master.id, status: "confirmed",
        originalStartTime: start, start, end: { dateTime: end, timeZone: "Europe/London" } };
    });
  assert.deepEqual(verifyInitialPhaseBCalendarWrite(plan, source, { master, instances,
    explicitExceptions: [], exceptionInventoryComplete: true, calendarTimeZone: "Europe/London" }),
  { accepted: true, reason: "calendar_provider_readback_verified" });
  const floatingAnchorReadback = structuredClone(master);
  floatingAnchorReadback.extendedProperties.shared.todoistAnchorEnd = "2027-03-26T09:30:00";
  assert.deepEqual(verifyInitialPhaseBCalendarWrite(plan, source, { master: floatingAnchorReadback, instances,
    explicitExceptions: [], exceptionInventoryComplete: true, calendarTimeZone: "Europe/London" }),
  { accepted: true, reason: "calendar_provider_readback_verified" });
  floatingAnchorReadback.extendedProperties.shared.todoistAnchorEnd = "2027-03-26T10:30:00";
  assert.equal(verifyInitialPhaseBCalendarWrite(plan, source, { master: floatingAnchorReadback, instances,
    explicitExceptions: [], exceptionInventoryComplete: true, calendarTimeZone: "Europe/London" }).reason,
  "master_identity_or_anchor_drift");
  assert.equal(admitNewTodoistPhaseBNative({ ...evidence(source), calendarTimeZone: "UTC" }).admitted, false);
});

test("strict Phase B Calendar provider admission requires exact master and instances",()=>{
  const source=task();
  const plan=admitNewTodoistPhaseBNative(evidence(source));
  assert.equal(plan.admitted,true);
  const master={
    id:"master-290",etag:"observed-etag",status:"confirmed",
    summary:source.content, start:{date:"2027-01-02"},end:{date:"2027-01-03"},
    recurrence:[plan.rule],
    extendedProperties:{shared:{
      taskId:source.id,
      todoistRecurrence:source.due.string,
      todoistAnchorStart:"2027-01-02",todoistAnchorEnd:"2027-01-03",todoistAnchorAllDay:"true",todoistPhaseBVersion:"1",
    }},
  };
  const instances=["2027-01-02","2027-01-15","2027-01-27"].map((date,i)=>({
    id:"i-"+i, status:"confirmed",recurringEventId:"master-290",
    originalStartTime:{date},start:{date},end:{date:"2027-01-03"},
  }));
  const clean={master,instances,calendarTimeZone:"Europe/London",
    explicitExceptions:[],exceptionInventoryComplete:true};
  const good=verifyInitialPhaseBCalendarWrite(plan,source,clean);
  assert.deepEqual(good,{accepted:true,reason:"calendar_provider_readback_verified"});
  const bad=[
    {master:{...master,etag:undefined}},
    {master:{...master,extendedProperties:{shared:{...master.extendedProperties.shared,todoistPhaseBVersion:undefined}}}},
    {master:{...master,extendedProperties:{shared:{...master.extendedProperties.shared,todoistPhaseBVersion:"2"}}}},
    {master:{...master,extendedProperties:{shared:{...master.extendedProperties.shared,todoistRecurrence:"wrong-rule"}}}},
    {master:{...master,extendedProperties:{shared:{...master.extendedProperties.shared,taskId:"other"}}}},
    {master:{...master,recurrence:["RRULE:FREQ=MONTHLY;BYMONTHDAY=2,15"]}},
    {master:{...master,start:{date:"2027-01-15"}}},
    {instances:instances.slice(0,2)},
    {instances:[instances[0],{...instances[1],start:{date:"2027-01-16"}},instances[2]]},
    {instances:[instances[0],{...instances[1],recurringEventId:"other"},instances[2]]},
    {instances:[instances[0],{...instances[2]},instances[1]]},
    {explicitExceptions:[{id:"exception",recurringEventId:master.id,status:"cancelled"}]},
    {exceptionInventoryComplete:false},
    {calendarTimeZone:"UTC"},
  ];
  for(const change of bad)
    assert.equal(verifyInitialPhaseBCalendarWrite(plan,source,{...clean,...change}).accepted,false,
      JSON.stringify(change));
});

test("Phase B master create uses its deterministic Calendar identity and never creates a duplicate on retry", async()=>{
  const taskId="task-290", eventId="ab".repeat(16);
  const event={id:eventId,status:"confirmed",start:{date:"2027-01-02"},end:{date:"2027-01-03"},
    recurrence:["RRULE:FREQ=MONTHLY;BYMONTHDAY=2,15,27"],extendedProperties:{shared:{
      taskId,todoistRecurrence:"every month on the 2nd, 15th, and 27th",todoistAnchorStart:"2027-01-02",
      todoistAnchorAllDay:"true",todoistPhaseBVersion:"1",
    }}};
  const calls=[];
  const previous=globalThis.fetch;
  globalThis.fetch=async (input,init={})=>{
    const url=String(input); calls.push({url,init});
    if(url==="https://oauth2.googleapis.com/token")
      return new Response(JSON.stringify({access_token:"test-token"}),{status:200});
    if(url.endsWith("/events") && init.method==="POST") return new Response(JSON.stringify(event),{status:200});
    if(url.endsWith(`/events/${eventId}`)) return new Response(JSON.stringify(event),{status:200});
    throw new Error(`Unexpected Calendar request ${init.method||"GET"} ${url}`);
  };
  try {
    const calendar=new GoogleCalendar({client_id:"client",client_secret:"secret",refresh_token:"refresh"},"calendar");
    const first=await calendar.createTodoistPhaseBNativeMasterOnce(event);
    assert.equal(first.created,true);
    assert.equal(first.event.id,eventId);
    // Simulate a lost first response: a second deterministic POST conflicts,
    // then reads back the exact identity instead of inserting another master.
    let postCount=0;
    globalThis.fetch=async (input,init={})=>{
      const url=String(input); calls.push({url,init});
      if(url==="https://oauth2.googleapis.com/token") return new Response(JSON.stringify({access_token:"test-token"}),{status:200});
      if(url.endsWith("/events") && init.method==="POST" && postCount++===0) return new Response("conflict",{status:409});
      if(url.endsWith(`/events/${eventId}`)) return new Response(JSON.stringify(event),{status:200});
      throw new Error(`Unexpected Calendar request ${init.method||"GET"} ${url}`);
    };
    const retryCalendar=new GoogleCalendar({client_id:"client",client_secret:"secret",refresh_token:"refresh"},"calendar");
    const retry=await retryCalendar.createTodoistPhaseBNativeMasterOnce(event);
    assert.equal(retry.created,false);
    assert.equal(retry.event.id,eventId);
    assert.equal(calls.filter(call=>call.url.endsWith("/events")&&call.init.method==="POST").length,2);
  } finally { globalThis.fetch=previous; }
});

test("Google Calendar creates an anchored timed native recurrence with the verified IANA zone", async () => {
  const event = { id: "cd".repeat(16), status: "confirmed",
    start: { dateTime: "2027-03-26T09:00:00Z", timeZone: "Europe/London" },
    end: { dateTime: "2027-03-26T09:30:00Z", timeZone: "Europe/London" },
    recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=FR"],
    extendedProperties: { shared: { taskId: "timed-task", todoistRecurrence: "every friday",
      todoistAnchorStart: "2027-03-26T09:00:00Z", todoistAnchorEnd: "2027-03-26T09:30:00Z",
      todoistAnchorAllDay: "false", todoistAnchorTimeZone: "Europe/London", todoistPhaseBVersion: "1" } } };
  let submitted;
  const previous = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    if (String(input) === "https://oauth2.googleapis.com/token")
      return new Response(JSON.stringify({ access_token: "test-token" }), { status: 200 });
    submitted = JSON.parse(init.body);
    return new Response(JSON.stringify({ ...event, etag: "timed-master-etag" }), { status: 200 });
  };
  try {
    const calendar = new GoogleCalendar({ client_id: "client", client_secret: "secret", refresh_token: "refresh" }, "calendar");
    const result = await calendar.createTodoistPhaseBNativeMasterOnce(event);
    assert.equal(result.created, true);
    assert.equal(submitted.start.timeZone, "Europe/London");
    assert.equal(submitted.start.dateTime, event.start.dateTime);
    assert.equal(result.event.recurrence[0], event.recurrence[0]);
    await assert.rejects(calendar.createTodoistPhaseBNativeMasterOnce({
      ...event, start: { ...event.start, timeZone: "UTC" },
    }), /anchored deterministic identity/);
  } finally { globalThis.fetch = previous; }
});
