import assert from "node:assert/strict";
import test from "node:test";
import { GoogleCalendar, resolveLiveRecurringCalendarAlias, selectLinkedCalendarEvent, AmbiguousCalendarLinkError } from "../dist/providers.js";
import { CalendarCorrelationConflictError } from "../dist/reconciliation-diagnostics.js";

function isGoogleOAuthUrl(value) {
  return new URL(String(value)).hostname === "oauth2.googleapis.com";
}

function instancePageFetch(pages, calls = []) {
  let pageIndex = 0;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (isGoogleOAuthUrl(url)) return Response.json({ access_token: "test-access-token" });
    if (String(url).includes("/instances?")) {
      const page = pages[pageIndex++];
      return Response.json(page);
    }
    throw new Error(`Unexpected Calendar request ${url}`);
  };
  return calls;
}

function exceptionPageFetch(pages, calls = []) {
  let pageIndex = 0;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (isGoogleOAuthUrl(url)) return Response.json({ access_token: "test-access-token" });
    if (String(url).includes("/events?")) return Response.json(pages[pageIndex++]);
    throw new Error(`Unexpected Calendar request ${url}`);
  };
  return calls;
}

test("Calendar occurrence discovery follows every page within the requested window", async () => {
  const originalFetch = globalThis.fetch;
  const first = { id: "event_20270101", status: "confirmed" };
  const second = { id: "event_20270102", recurringEventId: "series", status: "confirmed" };
  const calls = exceptionPageFetch([
    { items: [first], nextPageToken: "next-page" },
    { items: [second] },
  ]);
  try {
    const calendar = new GoogleCalendar({ client_id: "id", client_secret: "secret", refresh_token: "refresh" }, "home@example.test");
    assert.deepEqual(await calendar.listOccurrencesInWindow("2027-01-01T00:00:00.000Z", "2027-01-03T00:00:00.000Z"), [first, second]);
    const requests = calls.filter(({ url }) => url.includes("/events?"));
    assert.equal(requests.length, 2);
    assert.equal(new URL(requests[0].url).searchParams.get("timeMin"), "2027-01-01T00:00:00.000Z");
    assert.equal(new URL(requests[0].url).searchParams.get("timeMax"), "2027-01-03T00:00:00.000Z");
    assert.equal(new URL(requests[1].url).searchParams.get("pageToken"), "next-page");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Calendar occurrence discovery rejects invalid windows before provider access", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; throw new Error("invalid window must not call Google Calendar"); };
  try {
    const calendar = new GoogleCalendar({ client_id: "id", client_secret: "secret", refresh_token: "refresh" }, "home@example.test");
    await assert.rejects(calendar.listOccurrencesInWindow("not-a-date", "2027-01-03T00:00:00.000Z"));
    await assert.rejects(calendar.listOccurrencesInWindow("2027-01-03T00:00:00.000Z", "2027-01-01T00:00:00.000Z"));
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

for (const [name, pages] of [
  ["malformed items", [{ items: null }]],
  ["event without ID", [{ items: [{ start: { date: "2027-01-01" } }] }]],
  ["changing duplicate", [
    { items: [{ id: "event", status: "confirmed" }], nextPageToken: "next" },
    { items: [{ id: "event", status: "cancelled" }] },
  ]],
  ["repeated pagination token", [{ items: [], nextPageToken: "next" }, { items: [], nextPageToken: "next" }]],
]) {
  test(`Calendar occurrence discovery rejects ${name}`, async () => {
    const originalFetch = globalThis.fetch;
    exceptionPageFetch(pages);
    try {
      const calendar = new GoogleCalendar({ client_id: "id", client_secret: "secret", refresh_token: "refresh" }, "home@example.test");
      await assert.rejects(calendar.listOccurrencesInWindow("2027-01-01T00:00:00.000Z", "2027-01-03T00:00:00.000Z"));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
}

test("Calendar exception inventory follows every page and returns only exact series exceptions", async () => {
  const originalFetch = globalThis.fetch;
  const first = { id: "series_20270101", recurringEventId: "series", status: "confirmed" };
  const second = { id: "series_20270102", recurringEventId: "series", status: "cancelled" };
  const calls = exceptionPageFetch([
    { items: [{ id: "unrelated" }, first], nextPageToken: "next-page" },
    { items: [second] },
  ]);
  try {
    const calendar = new GoogleCalendar({ client_id: "id", client_secret: "secret", refresh_token: "refresh" }, "home@example.test");
    assert.deepEqual(await calendar.listExplicitSeriesExceptions("series"), [first, second]);
    const requests = calls.filter(({ url }) => url.includes("/events?"));
    assert.equal(requests.length, 2);
    assert.equal(new URL(requests[0].url).searchParams.get("singleEvents"), "false");
    assert.equal(new URL(requests[1].url).searchParams.get("pageToken"), "next-page");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

for (const [name, pages] of [
  ["malformed items", [{ items: null }]],
  ["event without ID", [{ items: [{ recurringEventId: "series" }] }]],
  ["changing duplicate exception", [
    { items: [{ id: "instance", recurringEventId: "series", status: "confirmed" }], nextPageToken: "next" },
    { items: [{ id: "instance", recurringEventId: "series", status: "cancelled" }] },
  ]],
  ["repeated pagination token", [{ items: [], nextPageToken: "next" }, { items: [], nextPageToken: "next" }]],
]) {
  test(`Calendar exception inventory rejects ${name}`, async () => {
    const originalFetch = globalThis.fetch;
    exceptionPageFetch(pages);
    try {
      const calendar = new GoogleCalendar({ client_id: "id", client_secret: "secret", refresh_token: "refresh" }, "home@example.test");
      await assert.rejects(calendar.listExplicitSeriesExceptions("series"));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
}

test("bounded Calendar instance inventory follows every page and validates master identity", async () => {
  const originalFetch = globalThis.fetch;
  const first = { id: "series_20270101", recurringEventId: "series", status: "confirmed" };
  const second = { id: "series_20270102", recurringEventId: "series", status: "confirmed" };
  const calls = instancePageFetch([
    { items: [first], nextPageToken: "next-page" },
    { items: [second] },
  ]);
  try {
    const calendar = new GoogleCalendar({ client_id: "id", client_secret: "secret", refresh_token: "refresh" }, "home@example.test");
    const instances = await calendar.listInstancesInWindow("series", "2027-01-01T00:00:00.000Z", "2027-01-03T00:00:00.000Z");
    assert.deepEqual(instances, [first, second]);
    const pageRequests = calls.filter(({ url }) => url.includes("/instances?"));
    assert.equal(pageRequests.length, 2);
    assert.equal(new URL(pageRequests[0].url).searchParams.get("timeMin"), "2027-01-01T00:00:00.000Z");
    assert.equal(new URL(pageRequests[0].url).searchParams.get("timeMax"), "2027-01-03T00:00:00.000Z");
    assert.equal(new URL(pageRequests[1].url).searchParams.get("pageToken"), "next-page");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("full-series Calendar instance inventory follows pages and rejects incomplete evidence", async () => {
  const originalFetch = globalThis.fetch;
  const first = { id: "series_20270101", recurringEventId: "series", status: "confirmed" };
  const second = { id: "series_20270102", recurringEventId: "series", status: "confirmed" };
  const calls = instancePageFetch([
    { items: [first], nextPageToken: "next-page" },
    { items: [second] },
  ]);
  try {
    const calendar = new GoogleCalendar({ client_id: "id", client_secret: "secret", refresh_token: "refresh" }, "home@example.test");
    assert.deepEqual(await calendar.listInstances("series", "2027-01-01T00:00:00.000Z"), [first, second]);
    const pageRequests = calls.filter(({ url }) => url.includes("/instances?"));
    assert.equal(pageRequests.length, 2);
    assert.equal(new URL(pageRequests[0].url).searchParams.get("timeMin"), "2027-01-01T00:00:00.000Z");
    assert.equal(new URL(pageRequests[1].url).searchParams.get("pageToken"), "next-page");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

for (const [name, pages] of [
  ["malformed items", [{ items: null }]],
  ["foreign recurring parent", [{ items: [{ id: "instance", recurringEventId: "different" }] }]],
  ["master returned as instance", [{ items: [{ id: "series", recurringEventId: "series" }] }]],
  ["changing duplicate", [
    { items: [{ id: "instance", recurringEventId: "series", status: "confirmed" }], nextPageToken: "next" },
    { items: [{ id: "instance", recurringEventId: "series", status: "cancelled" }] },
  ]],
  ["repeated pagination token", [{ items: [], nextPageToken: "next" }, { items: [], nextPageToken: "next" }]],
]) {
  test(`full-series Calendar instance inventory rejects ${name}`, async () => {
    const originalFetch = globalThis.fetch;
    instancePageFetch(pages);
    try {
      const calendar = new GoogleCalendar({ client_id: "id", client_secret: "secret", refresh_token: "refresh" }, "home@example.test");
      await assert.rejects(calendar.listInstances("series"));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
}

test("full-series Calendar instance inventory rejects invalid bounds before provider access", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; throw new Error("invalid inventory must not call Google Calendar"); };
  try {
    const calendar = new GoogleCalendar({ client_id: "id", client_secret: "secret", refresh_token: "refresh" }, "home@example.test");
    await assert.rejects(calendar.listInstances("", undefined));
    await assert.rejects(calendar.listInstances("series", "not-a-date"));
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("bounded Calendar instance inventory rejects invalid or unbounded windows before provider access", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; throw new Error("invalid window must not call Google Calendar"); };
  try {
    const calendar = new GoogleCalendar({ client_id: "id", client_secret: "secret", refresh_token: "refresh" }, "home@example.test");
    await assert.rejects(calendar.listInstancesInWindow("series", "not-a-date", "2027-01-03T00:00:00.000Z"));
    await assert.rejects(calendar.listInstancesInWindow("series", "2027-01-03T00:00:00.000Z", "2027-01-01T00:00:00.000Z"));
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

for (const [name, pages] of [
  ["null item list", [{ items: null }]],
  ["foreign master identity", [{ items: [{ id: "other_20270101", recurringEventId: "other", status: "confirmed" }] }]],
  ["changed duplicate across pages", [
    { items: [{ id: "series_20270101", recurringEventId: "series", status: "confirmed" }], nextPageToken: "next-page" },
    { items: [{ id: "series_20270101", recurringEventId: "series", status: "cancelled" }] },
  ]],
  ["repeated page token", [
    { items: [], nextPageToken: "same-page" },
    { items: [], nextPageToken: "same-page" },
  ]],
]) {
  test(`bounded Calendar instance inventory rejects ${name}`, async () => {
    const originalFetch = globalThis.fetch;
    instancePageFetch(pages);
    try {
      const calendar = new GoogleCalendar({ client_id: "id", client_secret: "secret", refresh_token: "refresh" }, "home@example.test");
      await assert.rejects(calendar.listInstancesInWindow(
        "series", "2027-01-01T00:00:00.000Z", "2027-01-03T00:00:00.000Z",
      ));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
}

test("Google Calendar watch creates and stops a webhook channel", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url, init });
    if (isGoogleOAuthUrl(url)) {
      return new Response(JSON.stringify({ access_token: "test-access-token" }), { status: 200 });
    }
    if (url.endsWith("/events/watch")) {
      return new Response(JSON.stringify({ resourceId: "resource-1", expiration: String(Date.now() + 86_400_000) }), { status: 200 });
    }
    return new Response(null, { status: 204 });
  };
  try {
    const calendar = new GoogleCalendar({ client_id: "id", client_secret: "secret", refresh_token: "refresh" }, "home@example.test");
    const created = await calendar.watch("home-calendar-sync-v3-1", "https://calendar-sync.alf-broadcast.co.uk/calendar", "watch-token");
    await calendar.stopWatch("home-calendar-sync-v3-1", created.resourceId);
    assert.equal(calls.filter(({ url }) => url.endsWith("/events/watch")).length, 1);
    const watch = calls.find(({ url }) => url.endsWith("/events/watch"));
    assert.deepEqual(JSON.parse(watch.init.body), {
      id: "home-calendar-sync-v3-1",
      type: "web_hook",
      address: "https://calendar-sync.alf-broadcast.co.uk/calendar",
      token: "watch-token",
    });
    assert.match(calls.at(-1).url, /\/channels\/stop$/);
    assert.deepEqual(JSON.parse(calls.at(-1).init.body), { id: "home-calendar-sync-v3-1", resourceId: "resource-1" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("manual Calendar deletion sends If-Match for the exact approved event version", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({url,init});
    if (isGoogleOAuthUrl(url)) return Response.json({access_token:"test-access-token"});
    return new Response(null,{status:204});
  };
  try {
    const calendar = new GoogleCalendar({client_id:"id",client_secret:"secret",refresh_token:"refresh"},"home@example.test");
    await calendar.deleteEventIfUnchanged("exact-event-id","etag-approved");
    const deletion=calls.find(({init})=>init.method==="DELETE");
    assert.match(deletion.url,/\/events\/exact-event-id$/);
    assert.equal(deletion.init.headers.get("If-Match"),"etag-approved");
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test("ordinary Calendar deletion rereads exact event identity and uses its ETag",async()=>{
  const originalFetch=globalThis.fetch,calls=[];
  globalThis.fetch=async(url,init={})=>{
    calls.push({url,init});
    if(isGoogleOAuthUrl(url))return Response.json({access_token:"test-access-token"});
    if(!init.method||init.method==="GET")return Response.json({id:"exact-event",etag:"fresh-etag"});
    return new Response(null,{status:204});
  };
  try{
    const calendar=new GoogleCalendar({client_id:"id",client_secret:"secret",refresh_token:"refresh"},"home@example.test");
    await calendar.deleteEvent("exact-event");
    const deletion=calls.find(({init})=>init.method==="DELETE");
    assert.ok(deletion);
    assert.equal(deletion.init.headers.get("If-Match"),"fresh-etag");
    assert.ok(calls.findIndex(({init})=>!init.method||init.method==="GET")<calls.findIndex(({init})=>init.method==="DELETE"));
  }finally{globalThis.fetch=originalFetch;}
});

test("Calendar event upsert is a conditional patch and refuses a stale approved ETag",async()=>{
  const originalFetch=globalThis.fetch,calls=[];
  globalThis.fetch=async(url,init={})=>{
    calls.push({url,init});
    if(isGoogleOAuthUrl(url))return Response.json({access_token:"test-access-token"});
    return Response.json({id:"event-1",etag:"new-etag",extendedProperties:{shared:{humanKey:"keep"}}});
  };
  try{
    const calendar=new GoogleCalendar({client_id:"id",client_secret:"secret",refresh_token:"refresh"},"home@example.test");
    await assert.rejects(calendar.upsertEventIfUnchanged({summary:"Changed",description:"Details",start:{date:"2099-01-01"},end:{date:"2099-01-02"}},"event-1","approved-etag"),error=>error.status===412);
    assert.equal(calls.filter(({init})=>init.method==="PATCH"||init.method==="PUT").length,0);
  }finally{globalThis.fetch=originalFetch;}
});

test("recurring occurrence identity cleanup preserves live boundaries in its If-Match PATCH",async()=>{
  const originalFetch=globalThis.fetch,calls=[];
  globalThis.fetch=async(url,init={})=>{
    calls.push({url,init});
    if(isGoogleOAuthUrl(url))return Response.json({access_token:"test-access-token"});
    if(!init.method||init.method==="GET")return Response.json({id:"exact-instance",recurringEventId:"series-master",etag:"etag-approved",
      start:{date:"2026-11-25"},end:{date:"2026-11-26"},
      extendedProperties:{shared:{humanKey:"keep-me",taskId:"task-1",syncRecurrenceOwner:"calendar"}}});
    return Response.json({id:"exact-instance",recurringEventId:"series-master",etag:"etag-after",extendedProperties:{shared:{humanKey:"keep-me",taskId:"task-1",syncHistoryOnly:"true"}}});
  };
  try {
    const calendar=new GoogleCalendar({client_id:"id",client_secret:"secret",refresh_token:"refresh"},"home@example.test");
    await calendar.updateSharedEventPropertiesIfUnchanged("exact-instance","etag-approved",{taskId:null,syncRecurrenceOwner:null,syncHistoryOnly:"true"});
    const patch=calls.find(({init})=>init.method==="PATCH");
    assert.match(patch.url,/\/events\/exact-instance$/);
    assert.equal(patch.init.headers.get("If-Match"),"etag-approved");
    assert.deepEqual(JSON.parse(patch.init.body),{
      start:{date:"2026-11-25"},end:{date:"2026-11-26"},
      extendedProperties:{shared:{humanKey:"keep-me",taskId:null,syncRecurrenceOwner:null,syncHistoryOnly:"true"}},
    });
  } finally { globalThis.fetch=originalFetch; }
});

test("Todoist event writes stamp exact provider correlation and retain unrelated shared properties",async()=>{
  const originalFetch=globalThis.fetch,calls=[];
  globalThis.fetch=async(url,init={})=>{
    calls.push({url,init});
    if(isGoogleOAuthUrl(url))return Response.json({access_token:"test-access-token"});
    if(!init.method||init.method==="GET")return Response.json({id:"event-1",etag:"etag-1",extendedProperties:{shared:{providerField:"preserve",syncSource:"todoist-calendar-sync",syncRecurrenceOwner:"todoist"}}});
    return Response.json({...JSON.parse(init.body),id:"event-1",etag:"etag-2"});
  };
  try{
    const calendar=new GoogleCalendar({client_id:"id",client_secret:"secret",refresh_token:"refresh"},"home@example.test");
    await calendar.upsertEvent({id:"event-1",summary:"Task",start:{date:"2026-12-01"},end:{date:"2026-12-02"},
      extendedProperties:{shared:{taskId:"task-1",humanKey:"keep-me"}}},"event-1");
    const write=calls.find(({init})=>init.method==="PATCH");
    assert.equal(write.init.headers.get("If-Match"),"etag-1");
    const shared=JSON.parse(write.init.body).extendedProperties.shared;
    assert.equal(shared.taskId,"task-1");
    assert.equal(shared.humanKey,"keep-me");
    assert.equal(shared.syncTaskId,"task-1");
    assert.equal(shared.syncEventId,"event-1");
    assert.equal(shared.syncCalendarId,"home@example.test");
    assert.equal(shared.syncProfile,"home");
    assert.equal(shared.syncSchemaVersion,"2");
    assert.equal(shared.providerField,"preserve");
    assert.equal(shared.syncSource,null,"PATCH explicitly clears the legacy source marker");
    assert.equal(shared.syncRecurrenceOwner,null,"PATCH explicitly clears the legacy recurrence owner");
  }finally{globalThis.fetch=originalFetch;}
});

test("Calendar-originated links acquire task correlation with a conditional metadata-only patch",async()=>{
  const originalFetch=globalThis.fetch,calls=[];
  globalThis.fetch=async(url,init={})=>{
    calls.push({url,init});
    if(isGoogleOAuthUrl(url))return Response.json({access_token:"test-access-token"});
    if(!init.method||init.method==="GET")return Response.json({id:"event-1",etag:"etag-1",extendedProperties:{shared:{humanKey:"keep-me",syncRecurrenceOwner:"calendar",syncActiveInstanceId:"event-1",syncOriginalStart:"2026-11-25",syncActiveEffectiveStart:"2026-11-26",syncProgressVersion:"1",syncCompletedThrough:"2026-11-24"}}});
    return Response.json({id:"event-1",etag:"etag-2",extendedProperties:{shared:{humanKey:"keep-me",taskId:"task-1",syncTaskId:"task-1",syncProfile:"home",syncCalendarId:"home@example.test",syncEventId:"event-1",syncSchemaVersion:"2",syncSeriesId:"series-1",syncMasterEventId:"event-1",syncActiveInstanceId:"event-1",syncOriginalStart:"2026-11-25",syncProgressVersion:"1",syncCompletedThrough:"2026-11-24"}}});
  };
  try{
    const calendar=new GoogleCalendar({client_id:"id",client_secret:"secret",refresh_token:"refresh"},"home@example.test");
    await calendar.ensureTaskCorrelation("event-1","task-1",undefined,{seriesId:"series-1",masterEventId:"event-1",
      activeInstanceId:"event-1",originalStart:"2026-11-25",calendarProgressVersion:1,
      completedThroughOriginalStart:"2026-11-24"});
    const patch=calls.find(({init})=>init.method==="PATCH");
    assert.ok(patch);
    assert.equal(patch.init.headers.get("If-Match"),"etag-1");
    assert.deepEqual(JSON.parse(patch.init.body),{extendedProperties:{shared:{humanKey:"keep-me",taskId:"task-1",syncTaskId:"task-1",syncProfile:"home",syncCalendarId:"home@example.test",syncEventId:"event-1",syncSchemaVersion:"2",syncSeriesId:"series-1",syncMasterEventId:"event-1",syncRecurrenceOwner:null,syncActiveInstanceId:null,syncOriginalStart:null,syncActiveEffectiveStart:null,syncProgressVersion:null,syncCompletedThrough:null}}});
  }finally{globalThis.fetch=originalFetch;}
});

test("Calendar correlation refuses to overwrite a different exact task identity",async()=>{
  const originalFetch=globalThis.fetch,calls=[];
  globalThis.fetch=async(url,init={})=>{
    calls.push({url,init});
    if(isGoogleOAuthUrl(url))return Response.json({access_token:"test-access-token"});
    return Response.json({id:"event-1",etag:"etag-1",extendedProperties:{shared:{taskId:"other-task"}}});
  };
  try{
    const calendar=new GoogleCalendar({client_id:"id",client_secret:"secret",refresh_token:"refresh"},"home@example.test");
    await assert.rejects(calendar.ensureTaskCorrelation("event-1", "task-1", "expected-task"), error => {
      assert.ok(error instanceof CalendarCorrelationConflictError);
      assert.deepEqual(error.correlationConflict, {
        stage: "ensureTaskCorrelation", profile: "home", eventId: "event-1", taskId: "task-1",
        existingTaskId: "other-task", expectedTaskId: "expected-task",
        calendarEventState: "present", existingTaskState: "unverified",
      });
      return true;
    });
    assert.equal(calls.filter(({init})=>init.method==="PATCH").length,0);
  }finally{globalThis.fetch=originalFetch;}
});

test("Calendar correlation rejects missing or invalid identities before a metadata write", async t => {
  const calendar = new GoogleCalendar({}, "home@example.test");
  let current;
  const read = t.mock.method(calendar, "getEvent", async () => current);
  const patch = t.mock.method(calendar, "updateSharedEventPropertiesIfUnchanged", async () => {
    assert.fail("invalid identity must never reach a metadata write");
  });

  for (const args of [["", "task-1"], ["event-1", undefined], ["event-1", "invalid task"],
    ["event-1", "task-1", "invalid/previous"]]) {
    await assert.rejects(calendar.ensureTaskCorrelation(...args), /requires exact event and task IDs/);
  }
  assert.equal(read.mock.callCount(), 0);
  for (current of [{}, { id: "wrong-event" }]) {
    await assert.rejects(calendar.ensureTaskCorrelation("event-1", "task-1"), /did not match the exact event ID/);
  }
  for (const taskId of ["", 42, "bad\nvalue"]) {
    current = { id: "event-1", etag: "etag", extendedProperties: { shared: { taskId } } };
    await assert.rejects(calendar.ensureTaskCorrelation("event-1", "task-1"), /invalid shared task ID/);
  }
  assert.equal(patch.mock.callCount(), 0);
});

test("exact cancelled readback and an inaccessible event both fail closed with distinct evidence", async t => {
  const calendar = new GoogleCalendar({}, "home@example.test");
  const event = { id: "event-1", status: "cancelled", etag: "etag",
    extendedProperties: { shared: { taskId: "existing-task" } } };
  let readError;
  t.mock.method(calendar, "getEvent", async () => {
    if (readError) throw readError;
    return event;
  });
  const patch = t.mock.method(calendar, "updateSharedEventPropertiesIfUnchanged", async () => {
    assert.fail("unavailable or cancelled event must never reach a metadata write");
  });

  await assert.rejects(calendar.ensureTaskCorrelation(event.id, "requested-task"), error => {
    assert.ok(error instanceof CalendarCorrelationConflictError);
    assert.equal(error.correlationConflict.calendarEventState, "cancelled");
    assert.equal(error.correlationConflict.existingTaskState, "unverified");
    return true;
  });
  await assert.rejects(calendar.ensureTaskCorrelation(event.id, "requested-task", "existing-task"),
    /readback shows a cancelled event/);
  for (const status of [403, 404]) {
    readError = Object.assign(new Error("Calendar read unavailable"), { status });
    await assert.rejects(calendar.ensureTaskCorrelation(event.id, "requested-task"), error => error === readError);
  }
  assert.equal(patch.mock.callCount(), 0);
});

test("Calendar series correlation advances a task ID only from the exact previous provider comment identity",async()=>{
  const originalFetch=globalThis.fetch,calls=[];
  globalThis.fetch=async(url,init={})=>{
    calls.push({url,init});
    if(isGoogleOAuthUrl(url))return Response.json({access_token:"test-access-token"});
    if(!init.method||init.method==="GET")return Response.json({id:"master-1",etag:"etag-7",extendedProperties:{shared:{
      taskId:"task-old",syncTaskId:"task-old",syncProfile:"home",syncCalendarId:"home@example.test",
      syncEventId:"master-1",syncSchemaVersion:"2",humanKey:"preserve",
    }}});
    return Response.json({id:"master-1",etag:"etag-8"});
  };
  try{
    const calendar=new GoogleCalendar({client_id:"id",client_secret:"secret",refresh_token:"refresh"},"home@example.test");
    await calendar.ensureTaskCorrelation("master-1","task-next","task-old");
    const patch=calls.find(({init})=>init.method==="PATCH");
    assert.ok(patch);
    assert.equal(patch.init.headers.get("If-Match"),"etag-7");
    const shared=JSON.parse(patch.init.body).extendedProperties.shared;
    assert.equal(shared.taskId,"task-next");
    assert.equal(shared.syncTaskId,"task-next");
    assert.equal(shared.humanKey,"preserve");
  }finally{globalThis.fetch=originalFetch;}
});

test("legacy shared-property cleanup converges with Google PATCH merge semantics", async () => {
  const originalFetch = globalThis.fetch;
  const patches = [];
  let stored = {
    id: "event-1", etag: "etag-1", status: "confirmed",
    start: { date: "2099-11-27" }, end: { date: "2099-11-28" },
    extendedProperties: { private: { privateKey: "preserve" }, shared: {
      taskId: "task-1", syncTaskId: "task-1", syncSchemaVersion: "2", syncProfile: "home",
      syncCalendarId: "home@example.test", syncEventId: "event-1",
      syncSource: "todoist-calendar-sync", syncRecurrenceOwner: "todoist",
      syncCalendarNative: "true", humanKey: "preserve",
    } },
  };
  globalThis.fetch = async (url, init = {}) => {
    if (isGoogleOAuthUrl(url)) return Response.json({ access_token: "test-access-token" });
    if (!init.method || init.method === "GET") return Response.json(stored);
    assert.equal(init.method, "PATCH");
    assert.equal(init.headers.get("If-Match"), stored.etag);
    const body = JSON.parse(init.body);
    patches.push(body);
    // Google PATCH leaves omitted keys unchanged and clears only explicit nulls.
    const merged = { ...stored.extendedProperties.shared };
    for (const [key, value] of Object.entries(body.extendedProperties.shared)) {
      if (value === null) delete merged[key]; else merged[key] = value;
    }
    stored = { ...stored, etag: "etag-2", start: body.start, end: body.end,
      extendedProperties: { ...stored.extendedProperties, shared: merged } };
    return Response.json(stored);
  };
  try {
    const calendar = new GoogleCalendar({client_id:"id",client_secret:"secret",refresh_token:"refresh"},"home@example.test");
    await calendar.ensureTaskCorrelation("event-1", "task-1");
    assert.equal(patches.length, 1);
    assert.equal(patches[0].extendedProperties.shared.syncSource, null);
    assert.equal(patches[0].extendedProperties.shared.syncRecurrenceOwner, null);
    assert.equal(patches[0].extendedProperties.shared.syncCalendarNative, null);
    assert.equal(stored.extendedProperties.shared.humanKey, "preserve");
    assert.equal(stored.extendedProperties.private.privateKey, "preserve");
    assert.deepEqual(stored.start, { date: "2099-11-27" });
    assert.deepEqual(stored.end, { date: "2099-11-28" });
    await calendar.ensureTaskCorrelation("event-1", "task-1");
    assert.equal(patches.length, 1, "second delivery must not write another Calendar echo");
  } finally { globalThis.fetch = originalFetch; }
});


test("live recurring lookup collapses one proven series with moved and cancelled historical instances", async () => {
  const taskId = "live-task", masterId = "retro-master";
  const shared = { taskId, syncTaskId: taskId, syncProfile: "work", syncMasterEventId: masterId, syncSeriesId: "retro-series@example.test" };
  const master = { id: masterId, status: "confirmed", etag: "master-v1", iCalUID: shared.syncSeriesId,
    recurrence: ["RRULE:FREQ=WEEKLY;INTERVAL=4"], start: { dateTime: "2026-04-23T09:00:00Z" },
    extendedProperties: { shared } };
  const occurrence = (id, original, effective, status) => ({ id, recurringEventId: masterId, status,
    iCalUID: master.iCalUID, originalStartTime: { dateTime: original }, start: { dateTime: effective },
    extendedProperties: { shared: { ...shared } } });
  const moved = occurrence("moved", "2026-04-23T09:00:00Z", "2026-04-29T09:30:00Z", "confirmed");
  const cancelled = occurrence("cancelled", "2026-08-13T09:00:00Z", "2026-08-13T09:00:00Z", "cancelled");
  const historical = occurrence("historical", "2026-10-08T09:00:00Z", "2026-10-08T09:00:00Z", "confirmed");
  const candidates = [cancelled, moved, master, historical];
  const before = structuredClone(candidates);
  const read = async id => { assert.equal(id, masterId); return structuredClone(master); };
  assert.deepEqual(await resolveLiveRecurringCalendarAlias(taskId, candidates, "work", read), master);
  assert.deepEqual(await resolveLiveRecurringCalendarAlias(taskId, [moved, historical, cancelled], "work", read), master);
  assert.deepEqual(await resolveLiveRecurringCalendarAlias(taskId, [master], "work", read), master);
  assert.deepEqual(await resolveLiveRecurringCalendarAlias(taskId, [moved], "work", read), master);
  assert.deepEqual(candidates, before);
  assert.throws(() => selectLinkedCalendarEvent(taskId, candidates), AmbiguousCalendarLinkError, "deletion lookup remains strict");
  for (const [label, altered, reader] of [
    ["singleton foreign profile", [{ ...master, extendedProperties: { shared: { ...shared, syncProfile: "home" } } }], read],
    ["singleton missing parent", [moved], async () => { throw Object.assign(new Error("missing"), { status: 404 }); }],
    ["independent master", [...candidates, { ...master, id: "other-master" }], read],
    ["standalone", [...candidates, { id: "standalone", status: "confirmed", extendedProperties: { shared } }], read],
    ["foreign parent", [master, { ...moved, recurringEventId: "other-parent" }, historical], read],
    ["conflicting task", [master, { ...moved, extendedProperties: { shared: { ...shared, syncTaskId: "different-task" } } }], read],
    ["conflicting profile", [master, { ...moved, extendedProperties: { shared: { ...shared, syncProfile: "home" } } }], read],
    ["conflicting series", [master, { ...moved, extendedProperties: { shared: { ...shared, syncSeriesId: taskId } } }], read],
    ["missing original occurrence", [master, { ...moved, originalStartTime: undefined }], read],
    ["missing parent", candidates, async () => { throw Object.assign(new Error("missing"), { status: 404 }); }],
    ["cancelled parent", candidates, async () => ({ ...master, status: "cancelled" })],
    ["concurrent change", candidates, async () => ({ ...master, etag: "master-v2" })],
  ]) {
    await assert.rejects(resolveLiveRecurringCalendarAlias(taskId, altered, "work", reader), AmbiguousCalendarLinkError, label);
  }
});
