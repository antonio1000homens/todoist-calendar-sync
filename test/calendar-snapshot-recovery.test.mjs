import { mirroredMetadataBaseline, mirroredMetadataHash, providerSyncBaseline } from "../dist/provider-sync-baseline.js";
import assert from "node:assert/strict";
import test from "node:test";
import { reconcileUnmappedCalendar, recurringTaskIdentityCandidates } from "../dist/calendar-reconciliation.js";
import { ReconciliationMutationBudget } from "../dist/mutation-budget.js";
import { profiles } from "../dist/config.js";
import { serializeMappingComment } from "../dist/mapping-comments.js";
import { sha256 } from "../dist/security.js";

function futureEvent(id, day, summary = `Event ${id}`) {
  return {
    id,
    status: "confirmed",
    summary,
    description: "",
    htmlLink: `https://calendar.example/${id}`,
    start: { date: `2099-01-${String(day).padStart(2, "0")}` },
    end: { date: `2099-01-${String(day + 1).padStart(2, "0")}` },
  };
}

function fakeState() {
  const mappings = [];
  const completedProjections = [];
  const audits = [];
  let mutations = 0;
  return {
    mappings,
    completedProjections,
    audits,
    get mutations() { return mutations; },
    async syncBlocked() { return false; },
    async mutationAllowed() { return true; },
    async getMappingByEvent(profile, eventId) { return mappings.find((mapping) => mapping.profile === profile && mapping.eventId === eventId); },
    async getMappingByTaskAnyProfile(taskId) { return mappings.find((mapping) => mapping.taskId === taskId); },
    async listMappings(profile) { return mappings.filter((mapping) => mapping.profile === profile); },
    async getCompletedCalendarProjectionByEvent(profile, eventId) { return completedProjections.find((item) => item.profile === profile && item.eventId === eventId); },
    async getRecurrenceLink() { return undefined; },
    async putMapping(mapping) { mappings.push(mapping); },
    async updateCalendarOwnedMetadataIfUnchanged(previous, _link, next) {
      const current = mappings.find(m => m.profile === previous.profile && m.taskId === previous.taskId && m.eventId === previous.eventId);
      if (!current || current.updatedAt !== previous.updatedAt) return false;
      mappings[mappings.indexOf(current)] = structuredClone(next);
      return true;
    },
    async putRecurrenceLink() {},
    async recordMutation() { mutations += 1; },
    async audit(profile, action, detail) { audits.push({ profile, action, detail }); },
  };
}

function fakeClients(events, initialTasks = []) {
  const tasks = initialTasks.map((task) => ({ ...task }));
  const projectComments = [];
  let created = 0;
  let comments = 0;
  let deletedEvents = 0;
  let deletions = 0;
  let listInstancesCalls = 0;
  return {
    pair: {
      calendar: {
        async listDelta() { return { items: events, nextSyncToken: "snapshot-token-must-be-ignored" }; },
        async listInstances() { listInstancesCalls += 1; return []; },
        async listInstancesInWindow(masterId) { return this.listInstances(masterId); },
        async listExplicitSeriesExceptions() { return []; },
        async getTimeZone() { return "Europe/London"; },
        async deleteEvent() { deletedEvents += 1; },
      },
      todoist: {
        async listTasks() { return tasks; },
        async listProjectComments() { return projectComments; },
        async getTask(id) {
          const task = tasks.find((candidate) => candidate.id === id);
          if (task) return task;
          const error = new Error("not found"); error.status = 404; throw error;
        },
        async getTimeZone() { return "Europe/London"; },
        async upsertTask(task, existingId) {
          if (existingId) {
            const index = tasks.findIndex((candidate) => candidate.id === existingId);
            if (index >= 0) {
              tasks[index] = { ...tasks[index], ...task, id: existingId };
              return tasks[index];
            }
          }
          created += 1;
          const createdTask = { id: `created-${created}`, project_id: "home-project", ...task };
          return createdTask;
        },
        async updateTaskMetadata(id, changes) {
          const index = tasks.findIndex((candidate) => candidate.id === id);
          if (index < 0) throw new Error("task not found");
          tasks[index] = { ...tasks[index], ...changes };
          return tasks[index];
        },
        async deleteTask(id) { deletions += 1; const index = tasks.findIndex(task => task.id === id); if (index >= 0) tasks.splice(index,1); },
        async findComment() { return undefined; },
        async upsertComment() { comments += 1; return { id: `comment-${comments}` }; },
      },
    },
    get created() { return created; },
    get comments() { return comments; },
    get deletedEvents() { return deletedEvents; },
    get deletions() { return deletions; },
    get tasks() { return tasks; },
    projectComments,
    get listInstancesCalls() { return listInstancesCalls; },
  };
}

for (const [series,control] of [[false,"event"],[false,"task"],[false,"pair"],[true,"master"],[true,"instance"],[true,"task"],[true,"pair"]]) {
  test(`Calendar import respects ${control} controls for ${series ? "a series" : "a standalone event"}`,async()=>{
    const state=fakeState(),master=futureEvent("master",10,"Calendar item");
    if(series)master.recurrence=["RRULE:FREQ=WEEKLY"];
    const active={...futureEvent("active",10,"Calendar item"),recurringEventId:master.id,originalStartTime:{date:master.start.date}};
    const projection=series?active:master;
    const candidate={id:"candidate",content:projection.summary,description:"",due:{date:projection.start.date}};
    const clients=fakeClients([master],[candidate]);
    clients.pair.calendar.listInstances=async()=>[active];
    state.syncBlocked=async(_profile,ids)=>control==="task"?ids.taskId==="candidate":control==="pair"?ids.taskId==="candidate"&&ids.eventId===projection.id
      :ids.eventId===(control==="instance"?active.id:master.id);
    const summary=await reconcileUnmappedCalendar("home",state,async()=>clients.pair);
    assert.equal(summary.blocked,1);assert.equal(summary.imported,0);assert.equal(summary.rebound,0);
    assert.equal(state.mappings.length,0);assert.equal(clients.created,0);assert.equal(clients.comments,0);
  });
}

test("Calendar import rechecks a resolved pair after comment lookup before writing",async()=>{
  const state=fakeState(),source={...futureEvent("event",10,"Calendar item"),extendedProperties:{shared:{taskId:"candidate"}}};
  const clients=fakeClients([source],[{id:"candidate",content:source.summary,description:"",project_id:profiles.home.todoistProjectId,due:{date:source.start.date}}]);
  let blocked=false;
  state.syncBlocked=async(_profile,ids)=>blocked&&ids.taskId==="candidate";
  clients.pair.todoist.findComment=async()=>{blocked=true;return undefined;};
  const summary=await reconcileUnmappedCalendar("home",state,async()=>clients.pair);
  assert.equal(summary.blocked,1);assert.equal(state.mappings.length,0);assert.equal(clients.comments,0);
});

test("unsupported Calendar recurrence exception inventory never creates a flattened Todoist task", async () => {
  const master = { ...futureEvent("unsupported-exception-series", 15, "Series title"), recurrence: ["RRULE:FREQ=DAILY"] };
  const occurrence = {
    ...futureEvent("unsupported-exception-instance", 15, "Occurrence override"),
    recurringEventId: master.id,
    originalStartTime: { date: master.start.date },
  };
  const state = fakeState(), clients = fakeClients([master]);
  clients.pair.calendar.listInstances = async () => [occurrence];
  const summary = await reconcileUnmappedCalendar("home", state, async () => clients.pair);
  assert.equal(summary.conflicts, 0, "unsupported recurrence is diagnostic, not an actionable conflict");
  assert.equal(clients.created, 0);
  assert.equal(state.mappings.length, 0);
  const diagnostic = state.audits.find(({ action, detail }) => action === "calendar_recurrence_todoist_rule_unsupported"
    && detail.reason === "native_rule_or_complete_exception_inventory_not_representable");
  assert.equal(diagnostic?.detail.nonBlocking, true);
  assert.equal(diagnostic?.detail.outcome, "source_left_unchanged");
  assert.equal(diagnostic?.detail.todoistProjectionCreated, false);
});

test("unverifiable native recurrence is nonblocking when bounded instance inventory is unavailable", async () => {
  const master = { ...futureEvent("unverifiable-inventory", 15, "Native series"),
    recurrence: ["RRULE:FREQ=DAILY"] };
  const state = fakeState(), clients = fakeClients([master]);
  clients.pair.calendar.listInstancesInWindow = undefined;

  const summary = await reconcileUnmappedCalendar("home", state, async () => clients.pair);

  assert.equal(summary.conflicts, 0);
  assert.equal(summary.skipped, 1);
  assert.equal(summary.imported, 0);
  assert.equal(clients.created, 0);
  assert.equal(clients.comments, 0);
  assert.equal(state.mappings.length, 0);
  const finding = state.audits.find(({ action }) => action === "calendar_recurrence_todoist_rule_unsupported");
  assert.equal(finding.detail.nonBlocking, true);
  assert.equal(finding.detail.outcome, "source_left_unchanged");
  assert.equal(finding.detail.todoistProjectionCreated, false);
});

test("native recurrence with an out-of-range anchor is skipped without throwing", async () => {
  const master = { ...futureEvent("out-of-range-anchor", 15, "Native series"),
    iCalUID: "out-of-range-series", recurrence: ["RRULE:FREQ=DAILY"],
    extendedProperties: { shared: { taskId: "out-of-range-task", syncTaskId: "out-of-range-task" } } };
  const task = { id: "out-of-range-task", project_id: profiles.home.todoistProjectId,
    content: "Native series", description: "", due: { datetime: "+275760-09-13T00:00:00.000Z",
      string: "every day", is_recurring: true } };
  const mapping = { profile: "home", calendarId: profiles.home.calendarId,
    projectId: profiles.home.todoistProjectId, taskId: task.id, eventId: master.id,
    seriesId: master.iCalUID, masterEventId: master.id, updatedAt: new Date().toISOString() };
  const state = fakeState(), clients = fakeClients([master], [task]);
  clients.projectComments.push({ id: "out-of-range-mapping", project_id: mapping.projectId,
    content: serializeMappingComment(mapping, mapping.projectId) });

  const summary = await reconcileUnmappedCalendar("home", state, async () => clients.pair);

  assert.equal(summary.conflicts, 0);
  assert.equal(summary.skipped, 1);
  assert.equal(summary.imported, 0);
  assert.equal(clients.created, 0);
  assert.equal(clients.comments, 0);
  assert.equal(state.mappings.length, 0);
  const finding = state.audits.find(({ action }) => action === "calendar_recurrence_todoist_rule_unsupported");
  assert.equal(finding.detail.reason, "invalid_bounded_window", JSON.stringify(state.audits));
  assert.equal(finding.detail.nonBlocking, true);
  assert.equal(finding.detail.outcome, "source_left_unchanged");
});

test("Calendar snapshot defers a correlated event when active-only Todoist GET cannot prove task absence", async () => {
  const event = { ...futureEvent("erased-calendar-event", 10, "Erased appointment"),
    extendedProperties: { shared: { taskId: "erased-todoist-task" } } };
  const state = fakeState();
  const clients = fakeClients([event]);

  const summary = await reconcileUnmappedCalendar("home", state, async () => clients.pair);

  assert.equal(summary.imported, 0);
  assert.equal(summary.rebound, 0);
  assert.equal(summary.skipped, 1);
  assert.equal(clients.created, 0);
  assert.equal(clients.deletedEvents, 0);
  assert.equal(clients.comments, 0);
  assert.equal(state.mappings.length, 0);
  assert.ok(state.audits.some(entry => entry.action === "calendar_snapshot_correlated_task_missing_deferred"));
});

test("snapshot recovery imports one future unmapped Calendar event and binds it", async () => {
  const event = futureEvent("calendar-1", 10, "Recovered appointment");
  const state = fakeState();
  const clients = fakeClients([event]);

  const summary = await reconcileUnmappedCalendar("home", state, async () => clients.pair);

  assert.equal(summary.imported, 1);
  assert.equal(summary.rebound, 0);
  assert.equal(summary.conflicts, 0);
  assert.equal(summary.providerMutations, 2);
  assert.equal(clients.created, 1);
  assert.equal(clients.comments, 1);
  assert.equal(state.mappings.length, 1);
  assert.equal(state.mappings[0].eventId, "calendar-1");
  assert.equal(state.mappings[0].taskId, "created-1");
  assert.equal(state.mutations, 2);
});

test("incomplete cross-profile inventory blocks its candidate and continues unrelated Calendar items",async()=>{
  const events=[futureEvent("candidate-event",10,"Known task"),futureEvent("unrelated-event",11,"No matching task")];
  const candidate={id:"candidate-task",content:"Known task",description:"",project_id:profiles.home.todoistProjectId,due:{date:"2099-01-10"}};
  const state=fakeState();
  const clients=fakeClients(events,[candidate]);
  const requested=[];
  const factory=async profile=>{
    requested.push(profile);
    if(profile==="antonio")return {calendar:{},todoist:{async listProjectComments(){throw Object.assign(new Error("inaccessible project"),{status:404});}}};
    return clients.pair;
  };
  const summary=await reconcileUnmappedCalendar("home",state,factory);
  assert.equal(summary.scanned,2);
  assert.equal(summary.blocked,1,JSON.stringify({summary,requested,audits:state.audits}));
  assert.equal(summary.imported,1);
  assert.ok(requested.includes("antonio"));
  assert.equal(clients.created,1);
  assert.ok(state.audits.some(entry=>entry.action==="calendar_snapshot_reconcile_item_failed"
    &&entry.detail.provider==="todoist"&&entry.detail.profile==="antonio"));
});

test("snapshot recovery skips an accepted copy of another profile's recurrence before reading instances", async () => {
  const master = {
    ...futureEvent("home-master", 10, "Shared recurring reminder"),
    organizer: { email: "home@example.test", self: false },
    iCalUID: "home-series",
    recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"],
  };
  const state = fakeState();
  const clients = fakeClients([master]);

  const summary = await reconcileUnmappedCalendar("antonio", state, async () => clients.pair);

  assert.equal(summary.skipped, 1);
  assert.equal(summary.imported, 0);
  assert.equal(summary.rebound, 0);
  assert.equal(clients.listInstancesCalls, 0);
  assert.equal(clients.created, 0);
  assert.equal(clients.comments, 0);
  assert.ok(state.audits.some((entry) => entry.action === "calendar_cross_profile_copy_ignored"
    && entry.profile === "antonio" && entry.detail.toProfile === "home"));
});

test("snapshot recovery leaves a finite recurrence untouched when complete instance inventory is unavailable", async () => {
  const master = {
    ...futureEvent("external-master", 10, "External recurring reminder"),
    organizer: { email: "organizer@example.test", self: false },
    iCalUID: "external-series",
    recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"],
  };
  const active = {
    ...futureEvent("external-active", 10, master.summary),
    recurringEventId: master.id,
    iCalUID: master.iCalUID,
    originalStartTime: { date: master.start.date },
  };
  const state = fakeState();
  const clients = fakeClients([master]);
  clients.pair.calendar.listInstances = async () => [active];

  const summary = await reconcileUnmappedCalendar("home", state, async () => clients.pair);

  assert.equal(summary.imported, 0);
  assert.equal(summary.skipped, 1);
  assert.equal(clients.created, 0);
  assert.ok(state.audits.some((entry) => entry.action === "calendar_recurrence_todoist_rule_unsupported"));
});

test("snapshot recovery creates one finite weekly Todoist recurrence when account and Calendar zones match", async () => {
  const master = {
    id: "finite-master", iCalUID: "finite-series", status: "confirmed", summary: "Task", description: "",
    start: { dateTime: "2099-11-04T14:00:00Z", timeZone: "Europe/London" },
    end: { dateTime: "2099-11-04T14:15:00Z", timeZone: "Europe/London" },
    recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"],
  };
  const occurrences = [4, 11, 18, 25].map((day) => ({
    id: `finite-${day}`, status: "confirmed", summary: "Task", description: "",
    recurringEventId: master.id, iCalUID: master.iCalUID,
    originalStartTime: { dateTime: `2099-11-${String(day).padStart(2, "0")}T14:00:00Z`, timeZone: "Europe/London" },
    start: { dateTime: `2099-11-${String(day).padStart(2, "0")}T14:00:00Z`, timeZone: "Europe/London" },
    end: { dateTime: `2099-11-${String(day).padStart(2, "0")}T14:15:00Z`, timeZone: "Europe/London" },
  }));
  const state = fakeState();
  const tasks = [];
  const clients = {
    calendar: {
      async listDelta() { return { items: [master] }; },
      async listInstances() { return occurrences; },
      async getTimeZone() { return "Europe/London"; },
    },
    todoist: {
      async listProjectComments() { return []; },
      async listTasks() { return tasks.map((task) => structuredClone(task)); },
      async getTimeZone() { return "Europe/London"; },
      async upsertTask(payload) {
        const task = { id: "one-task", project_id: "home-project", ...structuredClone(payload) };
        tasks.push(task);
        return structuredClone(task);
      },
      async deleteTask(id) { const index = tasks.findIndex((task) => task.id === id); if (index >= 0) tasks.splice(index, 1); },
      async findComment() { return undefined; },
      async upsertComment() { return { id: "comment" }; },
    },
  };
  const summary = await reconcileUnmappedCalendar("home", state, async () => clients);
  assert.equal(summary.imported, 1);
  assert.equal(summary.conflicts, 0);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].due.is_recurring, true);
  assert.equal(tasks[0].due.string, "every Wednesday at 2:00pm starting 4 Nov 2099 and ending 25 Nov 2099");
  assert.equal(state.mappings.length, 1);
  assert.equal(state.mappings[0].taskId, "one-task");
  assert.equal(state.mappings[0].recurrenceOwner, undefined);
  assert.equal(state.mappings[0].eventId, master.id);
  assert.equal(state.mappings[0].seriesId, master.iCalUID || master.id);
});

test("finite historical import rolls back a first readback mismatch and succeeds on fresh processing", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-27T12:00:00Z") });
  const master = { id: "finite-history-master", iCalUID: "finite-history-series", status: "confirmed",
    summary: "Historical weekly task", description: "Keep this description",
    start: { date: "2026-10-30" }, end: { date: "2026-10-31" },
    recurrence: ["RRULE:FREQ=WEEKLY;COUNT=8"], etag: '"finite-history-v1"' };
  const occurrences = ["2026-10-30", "2026-11-06", "2026-11-13", "2026-11-20",
    "2026-11-27", "2026-12-04", "2026-12-11", "2026-12-18"].map((date, index) => ({
    id: `finite-history-${index}`, status: "confirmed", summary: master.summary,
    description: master.description, recurringEventId: master.id, iCalUID: master.iCalUID,
    originalStartTime: { date }, start: { date },
    end: { date: new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10) },
  }));
  const state = fakeState();
  const clients = fakeClients([master]);
  clients.pair.calendar.listInstances = async () => occurrences.map((event) => structuredClone(event));
  clients.pair.calendar.listExplicitSeriesExceptions = async () => [];
  let createAttempt = 0;
  let breakFirstReadback = true;
  clients.pair.todoist.upsertTask = async (payload) => {
    createAttempt += 1;
    const created = { id: `finite-provisional-${createAttempt}`, project_id: profiles.home.todoistProjectId, ...structuredClone(payload) };
    if (breakFirstReadback) created.due.string = "every Friday";
    return structuredClone(created);
  };

  const failed = await reconcileUnmappedCalendar("home", state, async () => clients.pair);
  assert.equal(failed.imported, 0);
  assert.equal(failed.conflicts, 1);
  assert.equal(clients.tasks.length, 0);
  assert.equal(clients.deletions, 1);
  assert.equal(clients.projectComments.length, 0);
  assert.equal(state.mappings.length, 0, "no mapping is committed before recurrence readback verifies");
  assert.ok(state.audits.some((entry) => entry.action === "calendar_recurrence_todoist_readback_mismatch"));

  breakFirstReadback = false;
  const recovered = await reconcileUnmappedCalendar("home", state, async () => clients.pair);
  assert.equal(recovered.imported, 1);
  assert.equal(recovered.conflicts, 0);
  assert.ok(clients.tasks.length > 0);
  assert.ok(clients.tasks.every((task) => task.id === "finite-provisional-2"));
  assert.equal(clients.tasks[0].id, "finite-provisional-2");
  assert.equal(clients.tasks[0].due.string, "every Friday starting 27 Nov 2026 and ending 18 Dec 2026");
  assert.equal(state.mappings.length, 1);
  assert.equal(state.mappings[0].taskId, "finite-provisional-2");
  assert.equal(state.mappings[0].masterEventId, master.id);
});


test("snapshot import creates one native recurring Todoist task for indefinite weekly, monthly and yearly series", async () => {
  const cases = [
    { date: "2099-09-02", rule: "RRULE:FREQ=WEEKLY", fragment: "Wednesday" },
    { date: "2099-09-15", rule: "RRULE:FREQ=MONTHLY;BYMONTHDAY=15", fragment: "15th" },
    { date: "2099-10-10", rule: "RRULE:FREQ=YEARLY;BYMONTH=10;BYMONTHDAY=10", fragment: "10 Oct" },
  ];
  for (const { date, rule, fragment } of cases) {
    const master = {
      id: "series-" + date, iCalUID: "uid-" + date, status: "confirmed", summary: "Task",
      start: { date }, end: { date: date }, recurrence: [rule],
    };
    const instance = {
      id: "active-" + date, iCalUID: master.iCalUID, status: "confirmed", summary: "Task",
      recurringEventId: master.id, originalStartTime: { date }, start: { date }, end: { date },
    };
    const state = fakeState();
    const tasks = [];
    const clients = {
      calendar: {
        async listDelta() { return { items: [master] }; },
        async listInstances() { return [instance]; },
        async listInstancesInWindow() { return [instance]; },
        async listExplicitSeriesExceptions() { return []; },
        async getTimeZone() { return "Europe/London"; },
      },
      todoist: {
        async listProjectComments() { return []; },
        async listTasks() { return tasks.map((task) => structuredClone(task)); },
        async getTimeZone() { return "Europe/London"; },
        async upsertTask(payload) {
          const task = { id: "one-" + date, project_id: "home-project", ...structuredClone(payload) };
          tasks.push(task);
          return structuredClone(task);
        },
        async findComment() { return undefined; },
        async upsertComment() { return { id: "comment" }; },
      },
    };
    const result = await reconcileUnmappedCalendar("home", state, async () => clients);
    assert.equal(result.imported, 1, rule);
    assert.equal(result.conflicts, 0, rule);
    assert.equal(tasks.length, 1, rule);
    assert.equal(tasks[0].due.is_recurring, true, rule);
    assert.ok(tasks[0].due.string.includes(fragment), rule);
    assert.equal(state.mappings[0].recurrenceOwner, undefined, rule);
    assert.equal(state.mappings[0].eventId, master.id, rule);
    assert.equal(state.mappings[0].seriesId, master.iCalUID || master.id, rule);
  }
});


test("existing Calendar-owned one-off mirror is upgraded in place only with exact canonical ownership", async () => {
  for (const changed of [false, true]) {
    const master = { ...futureEvent("monthly-master", 15, "Appointment"),
      iCalUID: "monthly-series", recurrence: ["RRULE:FREQ=MONTHLY"] };
    const active = { ...futureEvent("monthly-active", 15, master.summary),
      recurringEventId: master.id, iCalUID: master.iCalUID,
      originalStartTime: { date: master.start.date } };
    const state = fakeState();
    const mapping = { profile: "home", eventId: active.id, taskId: "existing-task",
      recurrenceOwner: "calendar", seriesId: master.iCalUID, masterEventId: master.id,
      activeInstanceId: active.id, originalStart: active.start.date,
      calendarProgressVersion: 1, updatedAt: "2099-01-01T00:00:00Z" };
    state.mappings.push(mapping);
    const existing = { id: "existing-task", content: changed ? "Edited independently" : master.summary,
      description: "", due: { date: active.start.date, is_recurring: false } };
    const clients = fakeClients([master], [existing]);
    clients.projectComments.push({ id: "existing-project-correlation", project_id: profiles.home.todoistProjectId,
      content: serializeMappingComment({ ...mapping, projectId: profiles.home.todoistProjectId }, profiles.home.todoistProjectId) });
    clients.pair.calendar.listInstances = async () => [active];
    clients.pair.todoist.getTask = async (id) => {
      assert.equal(id, existing.id);
      return structuredClone(existing);
    };
    let calls = 0;
    clients.pair.todoist.upsertTask = async (payload, id) => {
      calls++;
      assert.equal(id, existing.id);
      existing.due = structuredClone(payload.due);
      return structuredClone(existing);
    };
    const result = await reconcileUnmappedCalendar("home", state, async () => clients.pair);
    assert.equal(calls, changed ? 0 : 1);
    assert.equal(result.conflicts, changed ? 1 : 0);
    assert.equal(existing.due.is_recurring, !changed);
    // The fake records every putMapping; DynamoDB replaces the same keys.
    // Stable series/task IDs carry native-mirror classification.
    assert.equal(state.mappings.length, changed ? 1 : 2);
    assert.equal(state.mappings.at(-1).taskId, "existing-task");
    if (!changed) {
      assert.equal(state.mappings.at(-1).calendarProgressVersion, undefined);
      assert.equal(state.mappings.at(-1).calendarNativeRecurring, undefined);
      assert.notEqual(state.mappings.at(-1).seriesId, state.mappings.at(-1).taskId);
      assert.equal(mirroredMetadataBaseline(state.mappings.at(-1))?.title, mirroredMetadataHash("title", "Appointment"));
    }
  }
});

test("snapshot recovery retains an ending-only recurrence returned with a zone-less local due datetime", async () => {
  const master = {
    id: "verified-zone-master", iCalUID: "verified-zone-series", status: "confirmed", summary: "Task", description: "",
    start: { dateTime: "2026-11-05T09:00:00Z", timeZone: "Europe/London" },
    recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"],
  };
  const occurrences = [5, 12, 19, 26].map((day) => ({
    id: `verified-zone-${day}`, status: "confirmed", summary: "Task", description: "",
    recurringEventId: master.id, iCalUID: master.iCalUID,
    originalStartTime: { dateTime: `2026-11-${String(day).padStart(2, "0")}T09:00:00Z`, timeZone: "Europe/London" },
    start: { dateTime: `2026-11-${String(day).padStart(2, "0")}T09:00:00Z`, timeZone: "Europe/London" },
  }));
  const state = fakeState();
  const tasks = [];
  let deletes = 0;
  const clients = {
    calendar: {
      async listDelta() { return { items: [master] }; },
      async listInstances() { return occurrences; },
      async getTimeZone() { return "Europe/London"; },
    },
    todoist: {
      async listProjectComments() { return []; },
      async listTasks() { return tasks.map((task) => structuredClone(task)); },
      async getTimeZone() { return "Europe/London"; },
      async upsertTask() {
        // Model Todoist's normalized API readback: it retains the local due
        // datetime and recurrence text but omits due.timezone.
        const task = {
          id: "normalized-local-task", project_id: "home-project", content: "Task", description: "",
          due: {
            date: "2026-11-05T09:00:00", datetime: "2026-11-05T09:00:00",
            is_recurring: true, string: "every Thursday at 9am ending 26 Nov 2026",
          },
        };
        tasks.push(task);
        return structuredClone(task);
      },
      async deleteTask(id) { deletes += 1; const index = tasks.findIndex((task) => task.id === id); if (index >= 0) tasks.splice(index, 1); },
      async findComment() { return undefined; },
      async upsertComment() { return { id: "comment" }; },
    },
  };

  const summary = await reconcileUnmappedCalendar("home", state, async () => clients);

  assert.equal(summary.imported, 1);
  assert.equal(summary.conflicts, 0);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].id, "normalized-local-task");
  assert.equal(deletes, 0, "a matching provider readback must not be rolled back");
  assert.equal(state.mappings.length, 1);
  assert.equal(state.mappings[0].taskId, "normalized-local-task");
  assert.equal(state.mappings[0].recurrenceOwner, undefined);
  assert.equal(state.mappings[0].eventId, master.id);
  assert.notEqual(state.mappings[0].seriesId, state.mappings[0].taskId);
  assert.equal(state.audits.some((entry) => entry.action === "calendar_recurrence_todoist_readback_mismatch"), false);
});

test("snapshot recovery reports a timed recurrence timezone mismatch as nonblocking unsupported", async () => {
  const master = {
    id: "finite-master", iCalUID: "finite-series", status: "confirmed", summary: "Task", description: "",
    start: { dateTime: "2026-11-04T14:00:00Z", timeZone: "Europe/London" },
    recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"],
  };
  const occurrences = [4, 11, 18, 25].map((day) => ({
    id: `finite-${day}`, status: "confirmed", recurringEventId: master.id, iCalUID: master.iCalUID,
    originalStartTime: { dateTime: `2026-11-${String(day).padStart(2, "0")}T14:00:00Z`, timeZone: "Europe/London" },
    start: { dateTime: `2026-11-${String(day).padStart(2, "0")}T14:00:00Z`, timeZone: "Europe/London" },
  }));
  const state = fakeState();
  let creates = 0;
  const clients = {
    calendar: { async listDelta() { return { items: [master] }; }, async listInstances() { return occurrences; } },
    todoist: {
      async listProjectComments() { return []; },
      async listTasks() { return []; },
      async getTimeZone() { return "America/New_York"; },
      async upsertTask() { creates += 1; throw new Error("must not create"); },
      async findComment() { return undefined; },
      async upsertComment() { return { id: "comment" }; },
    },
  };
  const summary = await reconcileUnmappedCalendar("home", state, async () => clients);
  assert.equal(summary.conflicts, 0);
  assert.equal(summary.skipped, 1);
  assert.equal(summary.imported, 0);
  assert.equal(creates, 0);
  assert.equal(state.mappings.length, 0);
  const diagnostic = state.audits.find((entry) => entry.action === "calendar_recurrence_todoist_rule_unsupported");
  assert.equal(diagnostic.detail.reason, "calendar_todoist_timezone_mismatch");
  assert.equal(diagnostic.detail.nonBlocking, true);
  assert.equal(diagnostic.detail.todoistProjectionCreated, false);
});

test("snapshot recovery retries a transient Todoist timezone read failure before creating a projection", async () => {
  const master = { id: "timezone-retry-master", iCalUID: "timezone-retry-series", status: "confirmed",
    summary: "Task", description: "", start: { dateTime: "2026-11-04T14:00:00Z", timeZone: "Europe/London" },
    recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"] };
  const occurrences = [4, 11, 18, 25].map(day => ({ id: `timezone-retry-${day}`, status: "confirmed",
    recurringEventId: master.id, iCalUID: master.iCalUID,
    originalStartTime: { dateTime: `2026-11-${String(day).padStart(2, "0")}T14:00:00Z`, timeZone: "Europe/London" },
    start: { dateTime: `2026-11-${String(day).padStart(2, "0")}T14:00:00Z`, timeZone: "Europe/London" } }));
  const state = fakeState();
  let writes = 0;
  const retryable = Object.assign(new Error("Todoist timezone lookup throttled"), {
    status: 429, body: '{"error_tag":"LIMITS_REACHED"}',
  });
  const clients = {
    calendar: { async listDelta() { return { items: [master] }; }, async listInstances() { return occurrences; } },
    todoist: { async listProjectComments() { return []; }, async listTasks() { return []; },
      async getTimeZone() { throw retryable; }, async upsertTask() { writes += 1; },
      async findComment() { return undefined; }, async upsertComment() { writes += 1; } },
  };
  await assert.rejects(reconcileUnmappedCalendar("home", state, async () => clients), error => error.cause === retryable);
  assert.equal(writes, 0);
  assert.equal(state.mappings.length, 0);
});

test("snapshot recovery imports an all-day finite recurrence using the verified Calendar resource timezone", async () => {
  const master = {
    id: "all-day-master", iCalUID: "all-day-series", status: "confirmed", summary: "All-day task", description: "",
    start: { date: "2099-09-02" }, end: { date: "2099-09-03" }, recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"],
  };
  const occurrences = [2, 9, 16, 23].map((day, index) => ({
    id: `all-day-${day}`, status: index === 1 ? "cancelled" : "confirmed", recurringEventId: master.id,
    iCalUID: master.iCalUID, originalStartTime: { date: `2099-09-${String(day).padStart(2, "0")}` },
    start: { date: `2099-09-${String(day).padStart(2, "0")}` }, end: { date: `2099-09-${String(day + 1).padStart(2, "0")}` },
  }));
  const state = fakeState();
  const tasks = [];
  let calendarZoneReads = 0;
  const clients = {
    calendar: {
      async listDelta() { return { items: [master] }; },
      async listInstances() { return occurrences; },
      async getTimeZone() { calendarZoneReads += 1; return "Europe/London"; },
    },
    todoist: {
      async listProjectComments() { return []; },
      async listTasks() { return tasks; },
      async getTimeZone() { return "Europe/London"; },
      async upsertTask(payload) {
        // Todoist returns due.string as human-readable text, which may omit
        // years or normalize connectives while due.date remains canonical.
        const task = { id: "all-day-task", ...structuredClone(payload) };
        task.due.string = "every Wednesday starting 2 Sep and ending 23 Sep";
        tasks.push(task);
        return task;
      },
      async deleteTask(id) { const index = tasks.findIndex((task) => task.id === id); if (index >= 0) tasks.splice(index, 1); },
      async findComment() { return undefined; }, async upsertComment() { return { id: "comment" }; },
    },
  };
  const summary = await reconcileUnmappedCalendar("home", state, async () => clients);
  assert.equal(summary.imported, 1);
  assert.equal(summary.conflicts, 0);
  assert.ok(calendarZoneReads >= 1);
  assert.equal(tasks[0].due.date, "2099-09-02");
  assert.equal(tasks[0].due.datetime, undefined);
  assert.equal(tasks[0].due.string, "every Wednesday starting 2 Sep and ending 23 Sep");
  assert.equal(state.mappings[0].taskId, "all-day-task");
  assert.equal(state.audits.some((entry) => entry.action === "calendar_recurrence_todoist_readback_mismatch"), false);
});

test("snapshot recovery projects a historical annual master from its next eligible occurrence", async () => {
  const master = {
    id: "historical-annual-master", iCalUID: "historical-annual-series", status: "confirmed",
    summary: "Annual review", description: "Keep the original series history",
    start: { date: "2026-01-01" }, end: { date: "2026-01-02" }, recurrence: ["RRULE:FREQ=YEARLY"],
  };
  const dates = ["2026-01-01", "2027-01-01", "2028-01-01", "2029-01-01", "2030-01-01"];
  const occurrences = dates.map((date, index) => ({
    id: `historical-annual-${index}`, status: "confirmed", recurringEventId: master.id,
    originalStartTime: { date }, start: { date }, end: { date: `${date.slice(0, 4)}-01-02` },
  }));
  const state = fakeState();
  const tasks = [];
  const clients = {
    calendar: {
      async listDelta() { return { items: [master] }; },
      async listInstancesInWindow() { return occurrences; },
      async listExplicitSeriesExceptions() { return []; },
      async getTimeZone() { return "Europe/London"; },
    },
    todoist: {
      async listProjectComments() { return []; },
      async listTasks() { return tasks.map((task) => structuredClone(task)); },
      async getTimeZone() { return "Europe/London"; },
      async upsertTask(payload) {
        // Model Todoist honoring the explicit recurrence start, independently
        // of the structured due value included in the create request.
        const starting = payload.due.string.match(/\bstarting\s+(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})$/);
        assert.ok(starting, payload.due.string);
        const month = new Map([["Jan", "01"], ["Feb", "02"], ["Mar", "03"], ["Apr", "04"], ["May", "05"], ["Jun", "06"],
          ["Jul", "07"], ["Aug", "08"], ["Sep", "09"], ["Oct", "10"], ["Nov", "11"], ["Dec", "12"]]).get(starting[2]);
        const providerDue = `${starting[3]}-${month}-${starting[1].padStart(2, "0")}`;
        const task = { id: "historical-annual-task", ...structuredClone(payload),
          due: { ...structuredClone(payload.due), date: providerDue } };
        tasks.push(task);
        return structuredClone(task);
      },
      async deleteTask(id) { const index = tasks.findIndex((task) => task.id === id); if (index >= 0) tasks.splice(index, 1); },
      async findComment() { return undefined; },
      async upsertComment() { return { id: "comment" }; },
    },
  };
  const originalNow = Date.now;
  Date.now = () => Date.parse("2026-11-27T12:00:00Z");
  try {
    const summary = await reconcileUnmappedCalendar("home", state, async () => clients);
    assert.equal(summary.imported, 1);
    assert.equal(summary.conflicts, 0);
  } finally {
    Date.now = originalNow;
  }
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].due.date, "2027-01-01");
  assert.equal(tasks[0].due.is_recurring, true);
  assert.match(tasks[0].due.string, /starting 1 Jan 2027$/);
  assert.equal(state.mappings.length, 1);
  assert.equal(state.mappings[0].eventId, master.id);
  assert.equal(state.mappings[0].eventId, master.id);
  assert.equal(state.mappings[0].activeInstanceId, undefined);
  assert.equal(state.mappings[0].originalStart, undefined);
  assert.equal(state.completedProjections.length, 0, "the historical occurrence is not fabricated as a completion");
  assert.equal(master.start.date, "2026-01-01", "the Calendar DTSTART remains unchanged");
});

test("snapshot recovery projects a finite historical weekly series without resetting its final occurrence", async () => {
  const master = { id: "historical-finite-master", iCalUID: "historical-finite-series",
    status: "confirmed", summary: "Weekly review", description: "",
    start: { date: "2026-10-30" }, recurrence: ["RRULE:FREQ=WEEKLY;COUNT=8"] };
  const dates = ["2026-10-30", "2026-11-06", "2026-11-13", "2026-11-20",
    "2026-11-27", "2026-12-04", "2026-12-11", "2026-12-18"];
  const occurrences = dates.map((date, index) => ({ id: "historical-finite-" + index,
    status: "confirmed", recurringEventId: master.id, originalStartTime: { date }, start: { date },
    end: { date: new Date(Date.parse(date + "T00:00:00Z") + 86_400_000).toISOString().slice(0, 10) } }));
  const state = fakeState(), tasks = [];
  const clients = {
    calendar: { async listDelta() { return { items: [master] }; }, async listInstances() { return occurrences; },
      async getTimeZone() { return "Europe/London"; } },
    todoist: {
      async listProjectComments() { return []; }, async listTasks() { return tasks; },
      async getTimeZone() { return "Europe/London"; },
      async upsertTask(payload, existingId) {
        const start = /\bstarting\s+(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})/i.exec(payload.due.string);
        assert.ok(start, payload.due.string);
        const months = new Map("Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ")
          .map((month, index) => [month.toLowerCase(), String(index + 1).padStart(2, "0")]));
        const task = { id: existingId || "historical-finite-task", ...structuredClone(payload),
          due: { ...structuredClone(payload.due), date: start[3] + "-" + months.get(start[2].toLowerCase()) + "-" + start[1].padStart(2, "0") } };
        if (existingId) {
          const index = tasks.findIndex((candidate) => candidate.id === task.id);
          if (index >= 0) tasks[index] = task;
        }
        return structuredClone(task);
      },
      async deleteTask() {}, async findComment() { return undefined; }, async upsertComment() { return { id: "comment" }; },
    },
  };
  const originalNow = Date.now;
  Date.now = () => Date.parse("2026-11-27T12:00:00Z");
  try {
    const summary = await reconcileUnmappedCalendar("home", state, async () => clients);
    assert.equal(summary.imported, 1);
    assert.equal(summary.conflicts, 0);
  } finally { Date.now = originalNow; }
  assert.equal(tasks.length, 1, JSON.stringify(tasks));
  assert.equal(tasks.at(-1).due.date, "2026-11-27");
  assert.equal(tasks.at(-1).due.string, "every Friday starting 27 Nov 2026 and ending 18 Dec 2026");
  assert.equal(state.mappings[0].eventId, master.id);
  assert.equal(state.mappings[0].activeInstanceId, undefined);
  assert.equal(master.start.date, "2026-10-30");
});

test("snapshot recovery reports a moved active finite occurrence as nonblocking unsupported without creating a task", async () => {
  const master = { id: "moved-finite-master", iCalUID: "moved-finite-series",
    status: "confirmed", summary: "Weekly review", description: "",
    start: { date: "2026-10-30" }, recurrence: ["RRULE:FREQ=WEEKLY;COUNT=8"], etag: '"master-v1"' };
  const dates = ["2026-10-30", "2026-11-06", "2026-11-13", "2026-11-20",
    "2026-11-27", "2026-12-04", "2026-12-11", "2026-12-18"];
  const occurrences = dates.map((date, index) => ({ id: "moved-finite-" + index,
    status: "confirmed", recurringEventId: master.id, originalStartTime: { date },
    start: { date: index === 4 ? "2026-11-28" : date },
    end: { date: new Date(Date.parse((index === 4 ? "2026-11-28" : date) + "T00:00:00Z")
      + 86_400_000).toISOString().slice(0, 10) }, etag: '"instance-v1"' }));
  const state = fakeState(), tasks = [];
  let creates = 0;
  const clients = {
    calendar: { async listDelta() { return { items: [master] }; }, async listInstances() { return occurrences; },
      async getTimeZone() { return "Europe/London"; } },
    todoist: {
      async listProjectComments() { return []; }, async listTasks() { return tasks; },
      async getTimeZone() { return "Europe/London"; },
      async upsertTask() { creates += 1; throw new Error("moved finite occurrence must not create a projection"); },
      async deleteTask() {}, async findComment() { return undefined; }, async upsertComment() { return { id: "comment" }; },
    },
  };
  const originalNow = Date.now;
  Date.now = () => Date.parse("2026-11-27T12:00:00Z");
  try {
    const summary = await reconcileUnmappedCalendar("home", state, async () => clients);
    assert.equal(summary.conflicts, 0);
    assert.equal(summary.skipped, 1);
    assert.equal(summary.imported, 0);
  } finally { Date.now = originalNow; }
  assert.equal(creates, 0);
  assert.equal(tasks.length, 0);
  const diagnostic = state.audits.find((item) => item.action === "calendar_recurrence_todoist_rule_unsupported");
  assert.equal(diagnostic.detail.eventId, "moved-finite-4");
  assert.equal(diagnostic.detail.masterEventId, master.id);
  assert.equal(diagnostic.detail.reason, "active_moved_occurrence_cannot_anchor_finite_todoist_projection");
  assert.equal(diagnostic.detail.outcome, "source_left_unchanged");
  assert.equal(diagnostic.detail.nonBlocking, true);
  assert.equal(diagnostic.detail.todoistProjectionCreated, false);
});

test("all-day recurrence timezone mismatch fails closed before Todoist or mapping writes", async () => {
  const master = {
    id: "all-day-master", iCalUID: "all-day-series", status: "confirmed", summary: "All-day task", description: "",
    start: { date: "2099-09-02" }, end: { date: "2099-09-03" }, recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"],
  };
  const occurrences = [2, 9, 16, 23].map((day) => ({
    id: `all-day-${day}`, status: "confirmed", recurringEventId: master.id, iCalUID: master.iCalUID,
    originalStartTime: { date: `2099-09-${String(day).padStart(2, "0")}` },
    start: { date: `2099-09-${String(day).padStart(2, "0")}` }, end: { date: `2099-09-${String(day + 1).padStart(2, "0")}` },
  }));
  const state = fakeState();
  let writes = 0;
  const clients = {
    calendar: { async listDelta() { return { items: [master] }; }, async listInstances() { return occurrences; }, async getTimeZone() { return "Europe/Berlin"; } },
    todoist: {
      async listProjectComments() { return []; },
      async listTasks() { return []; }, async getTimeZone() { return "Europe/London"; },
      async upsertTask() { writes += 1; throw new Error("must not write"); },
      async findComment() { return undefined; }, async upsertComment() { writes += 1; },
    },
  };
  const summary = await reconcileUnmappedCalendar("home", state, async () => clients);
  assert.equal(summary.conflicts, 0);
  assert.equal(summary.skipped, 1);
  assert.equal(summary.imported, 0);
  assert.equal(writes, 0);
  assert.equal(state.mappings.length, 0);
  const diagnostic = state.audits.find((entry) => entry.action === "calendar_recurrence_todoist_rule_unsupported");
  assert.equal(diagnostic.detail.reason, "calendar_todoist_timezone_mismatch");
  assert.equal(diagnostic.detail.nonBlocking, true);
  assert.equal(diagnostic.detail.todoistProjectionCreated, false);
});

test("historical standalone events do not consume the single-item reconciliation budget", async () => {
  const old = {
    id: "a-history", status: "confirmed", summary: "Completed history", description: "",
    start: { date: "2000-01-01" }, end: { date: "2000-01-02" },
  };
  const future = futureEvent("z-current", 10, "Current item");
  const state = fakeState();
  const clients = fakeClients([old, future]);

  const summary = await reconcileUnmappedCalendar(
    "home", state, async () => clients.pair, new ReconciliationMutationBudget(10),
    undefined, 1,
  );
  assert.equal(summary.imported, 1);
  assert.equal(summary.scanned, 1, "history is excluded before candidate pagination");
  assert.equal(summary.continuation, undefined, "no extra reconciliation chunk for irrelevant history");
  assert.deepEqual(state.mappings.map(({ eventId }) => eventId), ["z-current"]);
});

test("snapshot recovery skips elapsed Calendar history and imports the future event", async () => {
  const historical = {
    id: "elapsed", status: "confirmed", summary: "Historical event", description: "",
    start: { date: "2000-01-01" }, end: { date: "2000-01-02" },
  };
  const future = futureEvent("future", 10, "Current appointment");
  const state = fakeState();
  const clients = fakeClients([historical, future]);
  clients.pair.calendar.getTimeZone = async () => "Europe/London";

  const summary = await reconcileUnmappedCalendar("home", state, async () => clients.pair);

  assert.equal(summary.imported, 1);
  assert.deepEqual(state.mappings.map((mapping) => mapping.eventId), ["future"]);
  assert.equal(clients.created, 1);
});

test("snapshot recovery ignores a retained completed Calendar projection", async () => {
  const event = futureEvent("calendar-completed", 10, "Completed appointment");
  const state = fakeState();
  state.completedProjections.push({
    profile: "home",
    taskId: "completed-task",
    eventId: event.id,
    completedAt: "2099-01-10T12:00:00Z",
  });
  const clients = fakeClients([event]);

  const summary = await reconcileUnmappedCalendar("home", state, async () => clients.pair);

  assert.equal(summary.skipped, 1);
  assert.equal(summary.imported, 0);
  assert.equal(summary.rebound, 0);
  assert.equal(clients.created, 0);
  assert.equal(clients.comments, 0);
  assert.equal(state.mappings.length, 0);
  assert.ok(state.audits.some((entry) => entry.action === "calendar_snapshot_completed_projection_ignored"));
});

test("snapshot recovery rechecks completion before importing an unmapped event", async () => {
  const event = futureEvent("calendar-completion-race", 10, "Race appointment");
  const state = fakeState();
  const marker = {
    profile: "home",
    taskId: "completed-task",
    eventId: event.id,
    completedAt: "2099-01-10T12:00:00Z",
  };
  let reads = 0;
  state.getCompletedCalendarProjectionByEvent = async () => {
    reads += 1;
    return reads === 1 ? undefined : marker;
  };
  const clients = fakeClients([event]);

  const summary = await reconcileUnmappedCalendar("home", state, async () => clients.pair);

  assert.equal(reads >= 2, true);
  assert.equal(summary.skipped, 1);
  assert.equal(summary.imported, 0);
  assert.equal(clients.created, 0);
  assert.equal(clients.comments, 0);
  assert.equal(state.mappings.length, 0);
  assert.ok(state.audits.some((entry) => entry.action === "calendar_snapshot_completed_projection_ignored" && entry.detail.recheckedBeforeMutation === true));
});

test("snapshot recovery treats multiple canonical Todoist matches as a nonblocking diagnostic", async () => {
  const event = futureEvent("calendar-ambiguous", 11, "Same appointment");
  const matchingTask = {
    content: "Same appointment",
    description: "",
    project_id: "home-project",
    due: { date: "2099-01-11" },
  };
  const state = fakeState();
  const clients = fakeClients([event], [
    { id: "task-a", ...matchingTask },
    { id: "task-b", ...matchingTask },
  ]);

  const summary = await reconcileUnmappedCalendar("home", state, async () => clients.pair);

  assert.equal(summary.conflicts, 0, "ambiguous eligible candidates do not block the profile reconciliation");
  assert.equal(summary.skipped, 1);
  assert.equal(summary.imported, 0);
  assert.equal(summary.providerMutations, 0);
  assert.equal(clients.created, 0);
  assert.equal(clients.comments, 0);
  assert.equal(state.mappings.length, 0);
  const audit = state.audits.find((entry) => entry.action === "calendar_snapshot_unmapped_ambiguous");
  assert.deepEqual(audit.detail.candidateTaskIds, ["task-a", "task-b"]);
  assert.deepEqual(audit.detail.eligibleCandidateTaskIds, ["task-a", "task-b"]);
  assert.deepEqual(audit.detail.mappedCandidateTaskIds, []);
  assert.deepEqual(audit.detail.reservedCandidateTaskIds, []);
});

test("snapshot recovery never reuses one task for two canonical Calendar events", async () => {
  const first = futureEvent("calendar-first", 12, "Shared appointment");
  const second = futureEvent("calendar-second", 12, "Shared appointment");
  const state = fakeState();
  const clients = fakeClients([first, second]);

  const summary = await reconcileUnmappedCalendar("home", state, async () => clients.pair);

  assert.equal(summary.imported, 1);
  assert.equal(summary.conflicts, 1);
  assert.equal(state.mappings.length, 1);
  assert.equal(state.mappings[0].eventId, "calendar-first");
  assert.equal(state.mappings[0].taskId, "created-1");
  assert.equal(clients.created, 1);
});

test("snapshot recovery binds one exact compatible Todoist task without creating a duplicate", async () => {
  const event = futureEvent("calendar-compatible", 11, "Existing appointment");
  const state = fakeState();
  const clients = fakeClients([event], [{
    id: "task-compatible", content: "Existing appointment", description: "",
    project_id: "home-project", due: { date: "2099-01-11" },
  }]);

  const summary = await reconcileUnmappedCalendar("home", state, async () => clients.pair);

  assert.equal(summary.rebound, 1);
  assert.equal(summary.imported, 0);
  assert.equal(clients.created, 0);
  assert.equal(state.mappings[0].eventId, event.id);
  assert.equal(state.mappings[0].taskId, "task-compatible");
});

test("snapshot recovery will not bind a canonical task already owned by another event", async () => {
  const event = futureEvent("calendar-new", 13, "Bound appointment");
  const task = { id: "task-bound", content: "Bound appointment", description: "", project_id: "home-project", due: { date: "2099-01-13" } };
  const state = fakeState();
  state.mappings.push({ profile: "work", eventId: "calendar-existing", taskId: "task-bound" });
  const clients = fakeClients([event], [task]);

  const summary = await reconcileUnmappedCalendar("home", state, async () => clients.pair);

  assert.equal(summary.conflicts, 1);
  assert.equal(summary.rebound, 0);
  assert.equal(clients.created, 0);
  assert.equal(state.mappings.length, 1);
  const audit = state.audits.find((entry) => entry.action === "calendar_snapshot_unmapped_owner_conflict");
  assert.deepEqual(audit.detail.candidateTaskIds, ["task-bound"]);
  assert.deepEqual(audit.detail.eligibleCandidateTaskIds, []);
  assert.deepEqual(audit.detail.mappedCandidateTaskIds, ["task-bound"]);
  assert.deepEqual(audit.detail.reservedCandidateTaskIds, []);
});

test("snapshot recovery stops provider writes at the ten-mutation budget", async () => {
  const events = Array.from({ length: 8 }, (_, index) => futureEvent(`calendar-${index + 1}`, index + 1));
  const state = fakeState();
  const clients = fakeClients(events);

  const summary = await reconcileUnmappedCalendar("home", state, async () => clients.pair);

  assert.equal(summary.providerMutations, 10);
  assert.equal(summary.imported, 5);
  assert.equal(summary.mutationCapReached, true);
  assert.equal(clients.created, 5);
  assert.equal(clients.comments, 5);
  assert.equal(state.mappings.length, 5);
  assert.equal(state.mutations, 10);
  assert.equal(summary.continuation.afterEventId, "calendar-5");
  const next=await reconcileUnmappedCalendar("home",state,async()=>clients.pair,
    new ReconciliationMutationBudget(10),summary.continuation);
  assert.equal(next.scanned,3);
  assert.equal(next.imported,3);
  assert.equal(next.providerMutations,6);
  assert.equal(next.continuation,undefined);
  assert.equal(clients.created,8);
  assert.equal(state.mappings.length,8);
});

test("rejected worst-case reservation still keeps reconciliation pending", async () => {
  const event = { ...futureEvent("calendar-reservation", 14, "Reservation appointment"), extendedProperties: { shared: { taskId: "task-reservation" } } };
  const task = { id: "task-reservation", content: "Reservation appointment", description: "", project_id: profiles.home.todoistProjectId, due: { date: "2099-01-14" } };
  const state = fakeState();
  const clients = fakeClients([event], [task]);
  clients.pair.todoist.findComment = async () => ({ id: "existing-comment" });
  const budget = new ReconciliationMutationBudget(10);
  budget.consume("todoist", "prior-writes", "home", 9);

  const summary = await reconcileUnmappedCalendar("home", state, async () => clients.pair, budget);

  assert.equal(budget.used, 9);
  assert.equal(budget.exhausted, false);
  assert.equal(summary.mutationCapReached, true);
  assert.equal(summary.providerMutations, 0);
  assert.equal(state.mappings.length, 0);
  assert.equal(summary.scanned, 0, "incomplete candidate must not count as scanned");
  assert.equal(summary.continuation.phase, "calendar");
  assert.equal(summary.continuation.afterEventId, undefined);
  const exhausted = state.audits.find((entry) => entry.action === "calendar_snapshot_reconcile_mutation_budget_deferred");
  assert.equal(exhausted.detail.eventId, event.id);
  assert.equal(exhausted.detail.reason, "mutation_budget_exhausted");
});

test("repeated recurrence snapshots bind one recurrence-compatible Todoist task once", async () => {
  const master = { ...futureEvent("annual-master", 11, "Fotmob expiry £2.60"), recurrence: ["RRULE:FREQ=YEARLY;INTERVAL=1"] };
  const occurrence = { ...futureEvent("annual-master_20990111", 11, "Fotmob expiry £2.60"), recurringEventId: master.id,
    originalStartTime: { date: master.start.date } };
  const original = {
    id: "original-yearly", content: "Fotmob expiry £2.60", description: "",
    project_id: "home-project", due: { date: "2099-01-11", is_recurring: true, string: "every year" },
  };
  assert.deepEqual(recurringTaskIdentityCandidates(occurrence, [original]), ["original-yearly"]);
  const state = fakeState();
  const clients = fakeClients([master], [original]);
  clients.pair.calendar.listInstances = async () => [occurrence];
  clients.pair.calendar.listExplicitSeriesExceptions = async () => [];
  const summaries = [];
  for (let snapshot = 0; snapshot < 2; snapshot += 1) {
    summaries.push(await reconcileUnmappedCalendar("home", state, async () => clients.pair));
  }
  for (const summary of summaries) {
    assert.equal(summary.conflicts, 0);
    assert.equal(summary.imported, 0);
    assert.equal(summary.rebound + summary.skipped, 1);
  }
  assert.equal(clients.created, 0);
  assert.equal(state.mappings.length, 1);
  assert.equal(state.mappings[0].taskId, "original-yearly");
  assert.equal(summaries[0].rebound, 1);
  assert.equal(summaries[1].skipped, 1);
  assert.ok(state.audits.some((entry) => entry.action === "calendar_snapshot_rebound_recurring_mapping"));
});

test("ambiguous series recovery audits every canonical candidate and mapped ownership without writes", async () => {
  const master = { ...futureEvent("ambiguous-series", 11, "Same appointment"), recurrence: ["RRULE:FREQ=YEARLY"] };
  const occurrence = { ...futureEvent("ambiguous-series_20990111", 11, "Same appointment"), recurringEventId: master.id,
    originalStartTime: { date: master.start.date } };
  const candidate = (id) => ({ id, content: "Same appointment", description: "", project_id: "home-project", due: { date: "2099-01-11" } });
  const state = fakeState();
  state.mappings.push({ profile: "home", eventId: "already-mapped-event", taskId: "mapped-task", projectId: "home-project", updatedAt: "2099-01-01T00:00:00Z" });
  const clients = fakeClients([master], [candidate("mapped-task"), candidate("eligible-task-a"), candidate("eligible-task-b")]);
  clients.pair.calendar.listInstances = async () => [occurrence];
  clients.pair.calendar.listExplicitSeriesExceptions = async () => [];

  const summary = await reconcileUnmappedCalendar("home", state, async () => clients.pair);

  assert.equal(summary.conflicts, 1, "a candidate already mapped to another task remains an ownership conflict");
  assert.equal(summary.skipped, 0);
  assert.equal(summary.providerMutations, 0);
  assert.equal(clients.created, 0);
  assert.equal(clients.comments, 0);
  assert.deepEqual(state.mappings, [{ profile: "home", eventId: "already-mapped-event", taskId: "mapped-task", projectId: "home-project", updatedAt: "2099-01-01T00:00:00Z" }]);
  assert.equal(state.mutations, 0);
  const audit = state.audits.find((entry) => ["calendar_snapshot_recurring_ambiguous", "calendar_snapshot_recurring_identity_conflict"].includes(entry.action));
  assert.ok(audit, "the second series must not reuse the task reserved by the first");
  assert.deepEqual(audit.detail.candidateTaskIds, ["eligible-task-a", "eligible-task-b", "mapped-task"]);
  assert.deepEqual(audit.detail.eligibleCandidateTaskIds, ["eligible-task-a", "eligible-task-b"]);
  assert.deepEqual(audit.detail.mappedCandidateTaskIds, ["mapped-task"]);
  assert.deepEqual(audit.detail.reservedCandidateTaskIds, []);
});

test("mapped recurring task without canonical Calendar state reports a safe identity conflict reason", async () => {
  const master = {
    ...futureEvent("mapped-conflict-series", 12, "Calendar title"),
    iCalUID: "mapped-conflict-series-uid",
    recurrence: ["RRULE:FREQ=YEARLY"],
    extendedProperties: { shared: { taskId: "mapped-conflict-task", syncTaskId: "mapped-conflict-task" } },
  };
  const occurrence = {
    ...futureEvent("mapped-conflict-series_20990112", 12, "Calendar title"),
    recurringEventId: master.id,
    originalStartTime: { date: master.start.date },
    extendedProperties: { shared: { taskId: "mapped-conflict-task", syncTaskId: "mapped-conflict-task" } },
  };
  const task = {
    id: "mapped-conflict-task", content: "Different title", description: "",
    project_id: profiles.home.todoistProjectId, due: { date: "2099-01-12" },
  };
  const mapping = {
    profile: "home", projectId: profiles.home.todoistProjectId, calendarId: profiles.home.calendarId,
    taskId: task.id, eventId: master.id, masterEventId: master.id, seriesId: master.iCalUID,
    updatedAt: "2026-12-17T00:00:00.000Z",
  };
  const state = fakeState();
  const clients = fakeClients([master], [task]);
  clients.projectComments.push({ id: "mapping-comment", project_id: mapping.projectId,
    content: serializeMappingComment(mapping, mapping.projectId) });
  clients.pair.calendar.listInstances = async () => [occurrence];
  clients.pair.calendar.listExplicitSeriesExceptions = async () => [];

  const summary = await reconcileUnmappedCalendar("home", state, async () => clients.pair);

  assert.equal(summary.conflicts, 1);
  assert.equal(summary.providerMutations, 0);
  assert.equal(clients.created, 0);
  const finding = state.audits.find(({ action }) => action === "calendar_snapshot_recurring_identity_conflict");
  assert.equal(finding?.detail?.reason, "mapped_task_lacks_canonical_calendar_state");
  assert.deepEqual(finding?.detail?.candidateTaskIds, [task.id]);
  assert.deepEqual(finding?.detail?.mismatchCategories, ["title_mismatch"]);
});

for (const edit of ["title", "description", "schedule"]) {
  test(`exact mapped recurring pair converges a baseline-proven Calendar ${edit} edit without duplication`, async () => {
    const priorMaster = { ...futureEvent(`mapped-${edit}`, 12, "Prior title"), recurrence: ["RRULE:FREQ=YEARLY"], etag: "etag-1" };
    const priorOccurrence = { ...futureEvent(`${priorMaster.id}_20990112`, 12, "Prior title"), recurringEventId: priorMaster.id,
      originalStartTime: { date: "2099-01-12" }, etag: "occurrence-1" };
    const master = structuredClone(priorMaster);
    const occurrence = structuredClone(priorOccurrence);
    if (edit === "title") master.summary = occurrence.summary = "Calendar title edit";
    if (edit === "description") master.description = occurrence.description = "Calendar description edit";
    if (edit === "schedule") {
      master.start = { date: "2099-01-13" }; master.end = { date: "2099-01-14" };
      occurrence.start = { date: "2099-01-13" }; occurrence.end = { date: "2099-01-14" };
      occurrence.originalStartTime = { date: "2099-01-13" };
    }
    master.etag = "etag-2"; occurrence.etag = "occurrence-2";
    master.extendedProperties = { shared: { taskId: "mapped-edit-task", syncTaskId: "mapped-edit-task" } };
    occurrence.extendedProperties = structuredClone(master.extendedProperties);
    const task = { id: "mapped-edit-task", content: "Prior title", description: "", project_id: profiles.home.todoistProjectId,
      due: { date: "2099-01-12", string: "every year starting 12 Jan 2099", is_recurring: true } };
    const mapping = { profile: "home", projectId: profiles.home.todoistProjectId, calendarId: profiles.home.calendarId,
      taskId: task.id, eventId: master.id, masterEventId: master.id, seriesId: master.id,
      syncBaseline: providerSyncBaseline(task, priorOccurrence, priorMaster), updatedAt: "2026-12-17T00:00:00.000Z" };
    const state = fakeState();
    const clients = fakeClients([master], [task]);
    clients.projectComments.push({ id: "mapping-comment", project_id: mapping.projectId,
      content: serializeMappingComment(mapping, mapping.projectId) });
    clients.pair.calendar.listInstances = async () => [occurrence];
    clients.pair.calendar.listExplicitSeriesExceptions = async () => [];
    clients.pair.calendar.getEvent = async id => id === master.id ? master : occurrence;

    const first = await reconcileUnmappedCalendar("home", state, async () => clients.pair);
    const second = await reconcileUnmappedCalendar("home", state, async () => clients.pair);

    assert.equal(first.conflicts, 0, JSON.stringify(state.audits));
    assert.equal(second.conflicts, 0);
    assert.equal(second.providerMutations, 0);
    assert.equal(second.rebound, 0);
    assert.equal(clients.created, 0);
    assert.equal(clients.tasks.length, 1);
    assert.equal(clients.tasks[0].id, task.id);
    assert.equal(clients.tasks[0].content, master.summary);
    assert.equal(clients.tasks[0].description, master.description);
    assert.equal(clients.tasks[0].due.is_recurring, true);
    assert.equal(clients.tasks[0].due.date, occurrence.start.date);
    assert.ok(first.providerMutations > 0, "the first pass applies the Calendar edit to the mapped task");
  });
}

test("mapped recurring recovery preserves a task edit that contradicts the Calendar baseline", async () => {
  const priorMaster = { ...futureEvent("mapped-contradiction", 12, "Shared title"), recurrence: ["RRULE:FREQ=YEARLY"], etag: "etag-1" };
  const priorOccurrence = { ...futureEvent("mapped-contradiction_20990112", 12, "Shared title"), recurringEventId: priorMaster.id,
    originalStartTime: { date: "2099-01-12" }, etag: "occurrence-1" };
  const master = { ...priorMaster };
  const occurrence = { ...priorOccurrence };
  master.extendedProperties = { shared: { taskId: "mapped-contradiction-task", syncTaskId: "mapped-contradiction-task" } };
  occurrence.extendedProperties = structuredClone(master.extendedProperties);
  const taskAtBaseline = { id: "mapped-contradiction-task", content: "Shared title", description: "",
    project_id: profiles.home.todoistProjectId, due: { date: "2099-01-12", string: "every year starting 12 Jan 2099", is_recurring: true } };
  const task = { ...taskAtBaseline, due: { ...taskAtBaseline.due, date: "2099-01-14" } };
  const mapping = { profile: "home", projectId: profiles.home.todoistProjectId, calendarId: profiles.home.calendarId,
    taskId: task.id, eventId: master.id, masterEventId: master.id, seriesId: master.id,
    syncBaseline: providerSyncBaseline(taskAtBaseline, priorOccurrence, priorMaster), updatedAt: "2026-12-17T00:00:00.000Z" };
  const state = fakeState();
  const clients = fakeClients([master], [task]);
  clients.projectComments.push({ id: "mapping-comment", project_id: mapping.projectId,
    content: serializeMappingComment(mapping, mapping.projectId) });
  clients.pair.calendar.listInstances = async () => [occurrence];
  clients.pair.calendar.getEvent = async id => id === master.id ? master : occurrence;

  const result = await reconcileUnmappedCalendar("home", state, async () => clients.pair);

  assert.equal(result.conflicts, 1);
  assert.equal(result.providerMutations, 0);
  assert.equal(clients.tasks[0].due.date, task.due.date);
  assert.equal(clients.tasks[0].due.is_recurring, true);
  assert.equal(clients.created, 0);
});

test("mapped recurring recovery merges independent Calendar title and Todoist description edits", async () => {
  const priorMaster = { ...futureEvent("mapped-independent-edits", 12, "Prior title"),
    description: "Prior description", recurrence: ["RRULE:FREQ=YEARLY"], etag: "etag-1" };
  const priorOccurrence = { ...futureEvent(`${priorMaster.id}_20990112`, 12, "Prior title"),
    description: "Prior description", recurringEventId: priorMaster.id,
    originalStartTime: { date: "2099-01-12" }, etag: "occurrence-1" };
  const master = structuredClone(priorMaster);
  const occurrence = structuredClone(priorOccurrence);
  master.summary = occurrence.summary = "Calendar title edit";
  master.etag = "etag-2";
  occurrence.etag = "occurrence-2";
  master.extendedProperties = { shared: { taskId: "mapped-independent-task", syncTaskId: "mapped-independent-task" } };
  occurrence.extendedProperties = structuredClone(master.extendedProperties);
  const taskAtBaseline = { id: "mapped-independent-task", content: "Prior title", description: "Prior description",
    project_id: profiles.home.todoistProjectId,
    due: { date: "2099-01-12", string: "every year starting 12 Jan 2099", is_recurring: true } };
  const task = { ...taskAtBaseline, description: "Todoist description edit", updated_at: "2026-12-17T10:01:00.000Z" };
  const mapping = { profile: "home", projectId: profiles.home.todoistProjectId, calendarId: profiles.home.calendarId,
    taskId: task.id, eventId: master.id, masterEventId: master.id, seriesId: master.id,
    syncBaseline: providerSyncBaseline(taskAtBaseline, priorOccurrence, priorMaster),
    updatedAt: "2026-12-17T10:00:00.000Z" };
  const state = fakeState();
  const clients = fakeClients([master], [task]);
  clients.projectComments.push({ id: "mapping-comment", project_id: mapping.projectId,
    content: serializeMappingComment(mapping, mapping.projectId) });
  clients.pair.calendar.listInstances = async () => [occurrence];
  clients.pair.calendar.listExplicitSeriesExceptions = async () => [];
  clients.pair.calendar.getEvent = async id => id === master.id ? master : occurrence;
  clients.pair.calendar.patchEventMetadataIfUnchanged = async (id, etag, changes) => {
    assert.equal(id, master.id);
    assert.equal(etag, master.etag);
    Object.assign(master, changes);
    Object.assign(occurrence, changes);
    return structuredClone(master);
  };

  const first = await reconcileUnmappedCalendar("home", state, async () => clients.pair);
  const second = await reconcileUnmappedCalendar("home", state, async () => clients.pair);

  assert.equal(first.conflicts, 0, JSON.stringify(state.audits));
  assert.equal(second.conflicts, 0);
  assert.equal(second.providerMutations, 0);
  assert.equal(clients.created, 0);
  assert.equal(clients.tasks.length, 1);
  assert.equal(clients.tasks[0].id, task.id);
  assert.equal(clients.tasks[0].content, "Calendar title edit");
  assert.equal(clients.tasks[0].description, "Todoist description edit");
  assert.equal(master.summary, "Calendar title edit");
  assert.equal(master.description, "Todoist description edit");
  assert.equal(clients.tasks[0].due.is_recurring, true);
  assert.equal(clients.tasks[0].due.date, "2099-01-12");
  assert.ok(first.providerMutations > 0, "the first pass writes each independent field to its unchanged peer");
});

test("ambiguous series recovery keeps the exact native master identity without mutating the second series", async () => {
  const firstMaster = { ...futureEvent("a-series", 11, "Same appointment"), recurrence: ["RRULE:FREQ=YEARLY"] };
  const secondMaster = { ...futureEvent("b-series", 11, "Same appointment"), recurrence: ["RRULE:FREQ=YEARLY"] };
  const firstOccurrence = { ...futureEvent("a-series_20990111", 11, "Same appointment"), recurringEventId: firstMaster.id,
    originalStartTime: { date: firstMaster.start.date } };
  const secondOccurrence = { ...futureEvent("b-series_20990111", 11, "Same appointment"), recurringEventId: secondMaster.id,
    originalStartTime: { date: secondMaster.start.date } };
  const state = fakeState();
  const clients = fakeClients([firstMaster, secondMaster]);
  clients.pair.calendar.listInstances = async (masterId) => [masterId === firstMaster.id ? firstOccurrence : secondOccurrence];
  clients.pair.calendar.listExplicitSeriesExceptions = async () => [];

  const summary = await reconcileUnmappedCalendar("home", state, async () => clients.pair);

  assert.equal(summary.conflicts, 0);
  assert.equal(summary.skipped, 1);
  assert.equal(summary.imported, 1);
  assert.equal(summary.providerMutations, 1);
  assert.equal(clients.created, 1);
  assert.equal(state.mappings.length, 1);
  assert.equal(state.mappings[0].eventId, firstMaster.id);
  assert.equal(state.mappings[0].masterEventId, firstMaster.id);
  assert.ok(state.audits.some((entry) => entry.action === "calendar_recurrence_identity_unverified"
    && entry.detail.candidateTaskIds.includes("created-1")));
});

test("recurrence snapshot guard trusts an exact shared task ID when title and start differ", async () => {
  const master = {
    ...futureEvent("ifttt-series", 15, "IFTTT renewal reminder"),
    recurrence: ["RRULE:FREQ=YEARLY;INTERVAL=1"],
  };
  const occurrence = {
    ...futureEvent("ifttt-series_20990115", 15, "IFTTT renewal reminder"),
    recurringEventId: master.id,
    originalStartTime: { date: master.start.date },
    extendedProperties: { shared: { taskId: "annual-task" } },
  };
  const annualTask = {
    id: "annual-task", content: "ifttt expire cancel auto-renew",
    due: { date: "2099-01-16", is_recurring: true, string: "every year" },
  };
  assert.deepEqual(recurringTaskIdentityCandidates(occurrence, [annualTask]), ["annual-task"]);

  const state = fakeState();
  const clients = fakeClients([master], [annualTask]);
  clients.pair.calendar.listInstances = async () => [occurrence];
  clients.pair.calendar.listExplicitSeriesExceptions = async () => [];
  const summary = await reconcileUnmappedCalendar("home", state, async () => clients.pair);

  assert.equal(summary.conflicts + summary.skipped, 1);
  assert.equal(summary.imported, 0);
  assert.equal(clients.created, 0);
  assert.equal(state.mappings.length, 0);
  assert.ok(state.audits.some(({ action, detail }) => action === "calendar_snapshot_recurring_identity_conflict"
    && detail.candidateTaskIds?.includes(annualTask.id)
    || action === "calendar_recurrence_todoist_rule_unsupported" && detail.taskId === annualTask.id));
});

test("snapshot repairs an exact mapped annual task and Calendar rename in place from an unchanged Todoist baseline", async () => {
  const master = {
    id: "bike-series", iCalUID: "bike-series-uid", status: "confirmed", etag: "calendar-v2",
    summary: "honda MOT Bike Expiry", description: "", start: { date: "2027-06-06" },
    end: { date: "2027-06-07" }, recurrence: ["RRULE:FREQ=YEARLY"],
    extendedProperties: { shared: { taskId: "bike-task", syncTaskId: "bike-task" } },
  };
  const occurrence = {
    id: "bike-series_20270606", status: "confirmed", summary: master.summary, description: "",
    start: { date: "2027-06-06" }, end: { date: "2027-06-07" }, recurringEventId: master.id,
    originalStartTime: { date: "2027-06-06" },
    extendedProperties: { shared: { taskId: "bike-task", syncTaskId: "bike-task" } },
  };
  const task = {
    id: "bike-task", content: "MOT Bike Expiry", description: "", project_id: profiles.home.todoistProjectId,
    due: { date: "2026-11-26", is_recurring: true, string: "every year" }, updated_at: "todoist-v1",
  };
  const priorMaster = { ...master, summary: "MOT Bike Expiry", start: { date: "2026-06-06" }, etag: "calendar-v1" };
  const mapping = {
    profile: "home", projectId: profiles.home.todoistProjectId, calendarId: profiles.home.calendarId,
    taskId: task.id, eventId: master.id, masterEventId: master.id, seriesId: master.iCalUID,
    activeInstanceId: occurrence.id, originalStart: occurrence.originalStartTime.date,
    activeEffectiveStart: occurrence.start.date, syncedTitle: "MOT Bike Expiry", syncedDescription: "",
    syncBaseline: { version: 1, todoist: {
      content: sha256(JSON.stringify("MOT Bike Expiry")), description: sha256(JSON.stringify("")),
      due: sha256(JSON.stringify({ date: task.due.date, datetime: null, isRecurring: true, timezone: null })),
      recurrence: sha256(JSON.stringify("every year")),
    }, calendar: {
      status: sha256(JSON.stringify("confirmed")), summary: sha256(JSON.stringify("MOT Bike Expiry")),
      description: sha256(JSON.stringify("")),
      start: sha256(JSON.stringify({ date: "2026-06-06", dateTime: null, timeZone: null })),
      recurrence: sha256(JSON.stringify(priorMaster.recurrence)),
    } }, mappingRevision: 5,
    updatedAt: "2026-11-26T08:57:01.091Z",
  };
  const state = fakeState();
  state.mappings.push(structuredClone(mapping));
  const clients = fakeClients([master], [task]);
  clients.projectComments.push({ id: "mapping-comment", project_id: mapping.projectId,
    content: serializeMappingComment(mapping, mapping.projectId) });
  clients.pair.calendar.getEvent = async (id) => id === master.id ? master : occurrence;
  clients.pair.calendar.listInstances = async () => [occurrence];
  clients.pair.calendar.listExplicitSeriesExceptions = async () => [];

  const summary = await reconcileUnmappedCalendar("home", state, async () => clients.pair);

  assert.equal(summary.conflicts, 0);
  assert.equal(summary.imported, 0);
  assert.equal(clients.created, 0);
  assert.equal(clients.tasks.length, 1);
  assert.equal(clients.tasks[0].id, task.id);
  assert.equal(clients.tasks[0].content, master.summary);
  assert.equal(clients.tasks[0].due.date, "2027-06-06");
  assert.equal(clients.tasks[0].due.is_recurring, true);
  assert.equal(state.audits.some(({ action }) => action === "calendar_snapshot_recurring_identity_conflict"), false);
});

test("Calendar-owned recurring series creates one native recurring mirror", async () => {
  const master = { ...futureEvent("calendar-series", 12, "Calendar-owned appointment"), recurrence: ["RRULE:FREQ=YEARLY"] };
  const occurrence = { ...futureEvent("calendar-series_20990112", 12, "Calendar-owned appointment"), recurringEventId: master.id,
    originalStartTime: { date: master.start.date } };
  const state = fakeState();
  const clients = fakeClients([master]);
  clients.pair.calendar.listInstances = async () => [occurrence];
  clients.pair.calendar.listExplicitSeriesExceptions = async () => [];
  const writes = [];
  const upsertTask = clients.pair.todoist.upsertTask;
  clients.pair.todoist.upsertTask = async (...args) => { writes.push(args[0]); return upsertTask(...args); };
  const first = await reconcileUnmappedCalendar("home", state, async () => clients.pair);
  assert.equal(first.imported, 1);
  assert.equal(clients.created, 1);
  assert.equal(writes[0].due.is_recurring, true);
  assert.equal(state.mappings[0].recurrenceOwner, undefined);
  assert.notEqual(state.mappings[0].seriesId, state.mappings[0].taskId,
    "Calendar master ID carries native series identity without a permanent owner marker");
  assert.equal(state.mappings[0].eventId, master.id,
    "native recurrence correlation uses the stable Calendar master ID");
  // Second run should recover the exact provider mapping, not create another task.
  const second = await reconcileUnmappedCalendar("home", state, async () => clients.pair);
  assert.equal(second.imported, 0);
  assert.equal(clients.created, 1);
});

test("recurring collision detection shares canonical whitespace-normalized title rules", () => {
  const occurrence = { ...futureEvent("occurrence", 16, "Pay invoice") };
  const recurring = { id: "recurring-spaces", content: "Pay  invoice", due: { date: "2099-01-16", is_recurring: true } };
  assert.deepEqual(recurringTaskIdentityCandidates(occurrence, [recurring]), ["recurring-spaces"]);
});

test("recurring collision detection compares offset timestamps across midnight", () => {
  const occurrence = {
    ...futureEvent("occurrence", 16, "Renewal"),
    start: { dateTime: "2099-06-11T00:30:00+01:00", timeZone: "Europe/London" },
    end: { dateTime: "2099-06-11T01:00:00+01:00" },
  };
  const matching = { id: "matching-utc", content: "Renewal", due: { date: "2099-06-10T23:30:00Z", is_recurring: true } };
  const floating = { id: "floating-local", content: "Renewal", due: { date: "2099-06-11T00:30:00", is_recurring: true } };
  const wrongInstant = { id: "wrong-instant", content: "Renewal", due: { date: "2099-06-11T00:30:00Z", is_recurring: true } };
  const allDay = { id: "all-day", content: "Renewal", due: { date: "2099-06-11", is_recurring: true } };
  assert.deepEqual(recurringTaskIdentityCandidates(occurrence, [matching, floating, wrongInstant, allDay]), [
    "floating-local", "matching-utc",
  ]);
});

test("recurring collision detection respects all-day versus timed events", () => {
  const day = { ...futureEvent("day", 20, "Payment") };
  const allDay = { id: "all-day", content: "Payment", due: { date: "2099-01-20", is_recurring: true } };
  const timed = { id: "timed", content: "Payment", due: { date: "2099-01-20T00:00:00Z", is_recurring: true } };
  assert.deepEqual(recurringTaskIdentityCandidates(day, [allDay, timed]), ["all-day"]);
});

test("recurrence snapshot binds one normalized title and cross-midnight recurrence match", async () => {
  const master = {
    ...futureEvent("series-offset", 18, "Pay invoice"),
    start: { dateTime: "2099-06-11T00:30:00+01:00", timeZone: "Europe/London" },
    end: { dateTime: "2099-06-11T01:00:00+01:00", timeZone: "Europe/London" },
    recurrence: ["RRULE:FREQ=YEARLY"],
  };
  const active = {
    ...master,
    id: "series-offset_20990611",
    recurringEventId: master.id,
    originalStartTime: { dateTime: master.start.dateTime },
    recurrence: undefined,
  };
  const recurringTask = {
    id: "existing-recurring", content: "Pay  invoice",
    due: { date: "2099-06-10T23:30:00Z", is_recurring: true, string: "every year" },
  };
  const state = fakeState();
  const clients = fakeClients([master], [recurringTask]);
  clients.pair.calendar.listInstances = async () => [active];
  clients.pair.calendar.listExplicitSeriesExceptions = async () => [];
  const summary = await reconcileUnmappedCalendar("home", state, async () => clients.pair);
  assert.equal(summary.conflicts, 0);
  assert.equal(summary.rebound, 1);
  assert.equal(summary.imported, 0);
  assert.equal(clients.created, 0);
  assert.equal(state.mappings.length, 1);
  assert.equal(state.mappings[0].taskId, recurringTask.id);
});


test("Calendar import rolls back a newly created task when controls change before comment write",async()=>{
  const state=fakeState(),source=futureEvent("event",10,"Calendar item"),clients=fakeClients([source]);
  let created=false;state.syncBlocked=async(_profile,ids)=>created&&ids.eventId==="event";
  const upsert=clients.pair.todoist.upsertTask;clients.pair.todoist.upsertTask=async(...args)=>{const task=await upsert(...args);created=true;return task;};
  const summary=await reconcileUnmappedCalendar("home",state,async()=>clients.pair);
  assert.equal(summary.blocked,1);assert.equal(clients.created,1);assert.equal(clients.deletions,1);
  assert.equal(clients.tasks.length,0);assert.equal(clients.comments,0);assert.equal(state.mappings.length,0);
});

for (const shape of ["missing-shared-task", "different-canonical-task"]) {
  test(`snapshot recurrence recovery preserves exact occurrence identity: ${shape}`, async () => {
    const master = {...futureEvent("owned-series",15,"Reminder"),recurrence:["RRULE:FREQ=YEARLY"]};
    const occurrence = {...futureEvent("owned-occurrence",15,"Reminder"),recurringEventId:master.id,
      originalStartTime:{date:master.start.date},extendedProperties:{shared:{taskId:"original-task"}}};
    const state = fakeState();
    const clients = fakeClients([master],shape === "different-canonical-task" ? [{id:"unrelated-task",content:"Reminder",due:{date:"2099-01-15"}}] : []);
    clients.pair.calendar.listInstances = async () => [occurrence];
    clients.pair.calendar.listExplicitSeriesExceptions = async () => [];
    await reconcileUnmappedCalendar("home",state,async () => clients.pair);
    await reconcileUnmappedCalendar("home",state,async () => clients.pair);
    assert.equal(clients.created,0);
    assert.equal(state.mappings.length,0);
    assert.ok(state.audits.some(({action,detail}) => action === "calendar_snapshot_recurring_identity_conflict" && detail.candidateTaskIds.includes("original-task")));
    const identityConflict = state.audits.find(({action}) => action === "calendar_snapshot_recurring_identity_conflict");
    assert.ok(["shared_task_id_ambiguous_candidate_match", "shared_task_id_disagrees_with_candidate"]
      .includes(identityConflict?.detail?.reason));
  });
}

for (const shared of [true,false]) {
  test(`snapshot refuses an unsupported recurring canonical task (shared identity: ${shared})`, async () => {
    const master = {...futureEvent("unsupported-series",15,"Reminder"),recurrence:["RRULE:FREQ=DAILY"]};
    const occurrence = {...futureEvent("unsupported-occurrence",15,"Reminder"),recurringEventId:master.id,
      originalStartTime:{date:master.start.date},
      ...(shared ? {extendedProperties:{shared:{taskId:"original-task"}}} : {})};
    const recurring = {id:"original-task",content:"Reminder",description:"",due:{date:"2099-01-15",is_recurring:true,string:"every! 365 days"}};
    const state = fakeState(), clients = fakeClients([master],[recurring]);
    clients.pair.calendar.listInstances = async () => [occurrence];
    const summary = await reconcileUnmappedCalendar("home",state,async () => clients.pair);
    assert.equal(summary.conflicts + summary.skipped,1);
    assert.equal(clients.created,0);
    assert.equal(state.mappings.length,0);
    if (shared) {
      assert.equal(summary.conflicts, 0);
      assert.equal(summary.skipped, 1);
    }
    assert.ok(state.audits.some(({action}) => ["calendar_snapshot_recurring_identity_conflict",
      "calendar_recurrence_todoist_rule_unsupported", "calendar_recurrence_identity_unverified"].includes(action)));
    if (shared) {
      const diagnostic = state.audits.find(({ action, detail }) => action === "calendar_recurrence_todoist_rule_unsupported"
        && detail.reason === "existing_todoist_recurrence_not_equivalent");
      assert.equal(diagnostic?.detail.nonBlocking, true, JSON.stringify(state.audits));
      assert.equal(diagnostic?.detail.outcome, "source_left_unchanged");
      assert.equal(diagnostic?.detail.todoistProjectionCreated, false);
    }
  });
}


for (const hasProjectMapping of [true, false]) {
for (const legacyOwner of [false, true]) {
test(`missing Calendar-native recurring mirror retires stale correlation, then fresh snapshot creates exactly one recurring task (project mapping: ${hasProjectMapping}, legacy owner: ${legacyOwner})`,async()=>{
  const master={...futureEvent("stale-series.test",15,"Birthday"),etag:"master-1",iCalUID:"stale-series@example.test",recurrence:["RRULE:FREQ=YEARLY"],extendedProperties:{shared:{taskId:"missing-task.test",syncTaskId:"missing-task.test",syncProfile:"home",humanKey:"keep"}}};
  const active={...futureEvent("stale-series_20990115.test",15,"Birthday"),etag:"instance-1",recurringEventId:master.id,originalStartTime:{date:master.start.date},extendedProperties:{shared:{taskId:"missing-task.test",humanKey:"keep"}}};
  const state=fakeState(),clients=fakeClients([master]);
  if (legacyOwner) {
    master.extendedProperties.shared.syncRecurrenceOwner = "todoist";
    active.extendedProperties.shared.syncRecurrenceOwner = "todoist";
  }
  const upsertTask = clients.pair.todoist.upsertTask;
  clients.pair.todoist.upsertTask = async (...args) => {
    const task = await upsertTask(...args);
    clients.tasks.push(task);
    return task;
  };
  const deleted=[];const writes=[];const deletedComments=[];
  const projectId=profiles.home.todoistProjectId;
  const oldMapping={profile:"home",projectId,taskId:"missing-task.test",eventId:master.id,seriesId:master.iCalUID,masterEventId:master.id,activeInstanceId:active.id,updatedAt:"2026-11-01T12:00:00Z"};
  const comment={id:"obsolete-project-comment.test",project_id:projectId,content:serializeMappingComment(oldMapping,projectId)};
  const human={id:"human-comment.test",project_id:projectId,content:"A normal project note"};
  if (hasProjectMapping) clients.projectComments.push(comment);
  clients.projectComments.push(human);
  clients.pair.todoist.listProjectComments=async id=>id===projectId?clients.projectComments.filter(c=>!c.is_deleted):[];
  clients.pair.todoist.getComment=async id=>{const c=clients.projectComments.find(c=>c.id===id);assert.ok(c);return structuredClone(c);};
  clients.pair.todoist.deleteComment=async id=>{assert.equal(id,comment.id);comment.is_deleted=true;deletedComments.push(id);};
  // Model the recurrence-only legacy row left after its task/mapping vanished.
  let legacyRecurrence = { pk: `RECURRENCE#home#${master.id}`, sk: "STATE", recurrence: [...master.recurrence], updatedAt: oldMapping.updatedAt };
  state.getRecurrenceLink = async (_profile, id) => id === master.id ? legacyRecurrence : undefined;
  state.purgeDeletedPair=async input=>{
    assert.equal(input.profile, "home");
    assert.equal(input.taskId, "missing-task.test");
    assert.equal(`RECURRENCE#${input.profile}#${input.verifiedLegacyRecurrenceEventId}`, legacyRecurrence.pk);
    deleted.push(input);legacyRecurrence=undefined;return true;
  };
  clients.pair.calendar.listInstances=async()=>[structuredClone(active)];
  clients.pair.calendar.getEvent=async id=>structuredClone(id===master.id?master:active);
  clients.pair.calendar.updateSharedEventPropertiesIfUnchanged=async(id,etag,patch)=>{
    const event=id===master.id?master:active;assert.equal(event.etag,etag);
    for(const key of Object.keys(patch))delete event.extendedProperties.shared[key];
    writes.push(id);event.etag+="x";return structuredClone(event);
  };
  // The original project comment is independently read back as soft-deleted.
  const first=await reconcileUnmappedCalendar("home",state,async()=>clients.pair);
  assert.equal(first.conflicts,0);assert.equal(clients.created,0);assert.equal(deleted.length,1);
  assert.deepEqual(deleted[0].eventIds,[master.id,active.id]);assert.equal(deleted[0].verifiedLegacyRecurrenceEventId,master.id);assert.ok(deleted[0].seriesIds.includes(master.id));assert.deepEqual(deletedComments,hasProjectMapping ? [comment.id] : []);assert.equal(human.is_deleted,undefined);assert.deepEqual(writes,[master.id,active.id]);
  assert.deepEqual(master.extendedProperties.shared,{humanKey:"keep"});assert.deepEqual(active.extendedProperties.shared,{humanKey:"keep"});
  assert.deepEqual(master.recurrence,["RRULE:FREQ=YEARLY"]);assert.equal(clients.deletedEvents,0);
  assert.equal(legacyRecurrence, undefined);
  assert.equal(state.mappings.length, 0);
  assert.ok(state.audits.some(({action}) => action === "calendar_snapshot_missing_recurring_link_retired"));
  const second=await reconcileUnmappedCalendar("home",state,async()=>clients.pair);
  assert.equal(second.imported,1);assert.equal(clients.created,1);assert.equal(state.mappings.length,1);
  assert.equal(state.mappings[0].seriesId, master.iCalUID);
  assert.equal(state.mappings[0].masterEventId, master.id);
  assert.equal(state.mappings[0].activeInstanceId, undefined);
  assert.equal(state.mappings[0].originalStart, undefined);
  assert.equal(clients.tasks[0].due.is_recurring, true);
  assert.equal(clients.tasks[0].due.string, "every year starting 15 Jan 2099");
  await reconcileUnmappedCalendar("home",state,async()=>clients.pair);
  assert.equal(clients.created,1);
});
}
}


const legacyHistoryMarkers = ["syncHistoryOnly", "syncHistoryTaskId", "syncHistoryMasterId", "syncHistorySuccessorId"];
for (const variant of ["historical_mapping", "shared_identity", "legacy_owner", ...legacyHistoryMarkers,
  "active_shared_identity", "malformed_comment", "etag_changed", "readback_shared_identity"]) {
  test(`stale birthday link cleanup explains and preserves rejected candidate: ${variant}`, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-02T08:04:24Z") });
    const projectId = profiles.home.todoistProjectId;
    const master = {
      id: "birthday-master.test", iCalUID: "birthday-series@example.test", status: "confirmed", etag: "master-v1",
      summary: "Annual birthday", description: "", start: { date: "2027-08-16" }, end: { date: "2027-08-17" },
      recurrence: ["RRULE:FREQ=YEARLY"], extendedProperties: { shared: { taskId: "missing-task.test",
        syncTaskId: "missing-task.test", syncProfile: "home",
        ...(variant === "shared_identity" ? { syncSeriesId: "different-series.test" } : {}),
        syncRecurrenceOwner: "todoist",
        ...(legacyHistoryMarkers.includes(variant) ? { [variant]: variant === "syncHistoryOnly" ? "false" : "old-history.test" } : {}),
        ...(variant === "legacy_owner" ? { syncSeriesId: "missing-task.test", syncRecurrenceOwner: "todoist", syncHistoryOnly: "false", syncHistoryMasterId: "old-master.test" } : {}),
        humanKey: "do-not-log-this" } },
    };
    const active = {
      id: "birthday-master_20270816.test", recurringEventId: master.id, status: "confirmed", etag: "active-v1",
      summary: master.summary, description: "", originalStartTime: { date: "2027-08-16" },
      start: { date: "2027-08-16" }, end: { date: "2027-08-17" },
      extendedProperties: { shared: { taskId: "missing-task.test", syncRecurrenceOwner: "todoist",
        ...(variant === "active_shared_identity" ? { syncMasterEventId: "wrong-master.test" } : {}) } },
    };
    const state = fakeState(), clients = fakeClients([master]);
    const projectMapping = { profile: "home", projectId, taskId: "missing-task.test", eventId: master.id,
      masterEventId: master.id, seriesId: master.iCalUID, activeInstanceId: "birthday-master_20260816.test",
      originalStart: "2026-08-16", activeEffectiveStart: "2026-08-16", updatedAt: "2026-11-07T16:49:54Z" };
    if (variant === "historical_mapping") {
      const [marker, payloadText] = serializeMappingComment(projectMapping, projectId).split("\n");
      const legacyPayload = { ...JSON.parse(payloadText), activeInstanceId: projectMapping.activeInstanceId,
        originalStart: projectMapping.originalStart, activeEffectiveStart: projectMapping.activeEffectiveStart };
      clients.projectComments.push({ id: "historical-mapping.test", project_id: projectId,
        content: `${marker}\n${JSON.stringify(legacyPayload)}` });
    }
    if (variant === "malformed_comment") {
      const valid = serializeMappingComment(projectMapping, projectId);
      clients.projectComments.push({ id: "malformed-mapping.test", project_id: projectId,
        content: valid.split("\n")[0] + "\n{ invalid json for missing-task.test" });
    }
    clients.pair.todoist.listProjectComments = async id => id === projectId ? clients.projectComments : [];
    clients.pair.calendar.listInstances = async () => [structuredClone(active)];
    clients.pair.calendar.getEvent = async id => structuredClone(id === master.id
      ? { ...master, etag: variant === "etag_changed" ? "master-v2" : master.etag,
        ...(variant === "readback_shared_identity" ? { extendedProperties: { shared: { ...master.extendedProperties.shared, syncProfile: "work" } } } : {}) } : active);
    state.purgeDeletedPair = async () => { throw new Error("unexpected state purge"); };
    clients.pair.calendar.updateSharedEventPropertiesIfUnchanged = async () => { throw new Error("unexpected calendar unlink"); };
    clients.pair.todoist.deleteComment = async () => { throw new Error("unexpected comment deletion"); };
    const before = structuredClone({ master, active, comments: clients.projectComments });
    await reconcileUnmappedCalendar("home", state, async () => clients.pair);
    const diagnostic = state.audits.find(entry => entry.action === "calendar_snapshot_stale_recurring_link_cleanup_declined");
    assert.ok(diagnostic, "cleanup must explain its rejection");
    assert.equal(diagnostic.detail.reason, {
      historical_mapping: "project_mapping_identity_or_occurrence_mismatch",
      shared_identity: "master_shared_identity_mismatch",
      legacy_owner: "master_shared_identity_mismatch",
      ...Object.fromEntries(legacyHistoryMarkers.map(marker => [marker, "master_shared_identity_mismatch"])),
      active_shared_identity: "active_shared_identity_mismatch",
      readback_shared_identity: "calendar_readback_identity_or_etag_changed",
      malformed_comment: "malformed_project_mapping_comment",
      etag_changed: "calendar_readback_identity_or_etag_changed",
    }[variant]);
    assert.deepEqual(diagnostic.detail.candidateTaskIds, ["missing-task.test"]);
    assert.equal(diagnostic.detail.masterEventId, master.id);
    const mismatch = (property, observed, expected) => ({ property, observed, expected });
    if (variant === "shared_identity") assert.deepEqual(diagnostic.detail.sharedPropertyMismatches, [
      mismatch("syncSeriesId", "different-series.test", master.iCalUID),
    ]);
    if (variant === "legacy_owner") assert.deepEqual(diagnostic.detail.sharedPropertyMismatches, [
      mismatch("syncSeriesId", "missing-task.test", master.iCalUID),
      mismatch("syncHistoryOnly", "false", "absent or empty"),
      mismatch("syncHistoryMasterId", "old-master.test", "absent or empty"),
    ]);
    if (legacyHistoryMarkers.includes(variant)) assert.deepEqual(diagnostic.detail.sharedPropertyMismatches, [
      mismatch(variant, variant === "syncHistoryOnly" ? "false" : "old-history.test", "absent or empty"),
    ]);
    if (variant === "active_shared_identity") assert.deepEqual(diagnostic.detail.sharedPropertyMismatches, [
      mismatch("syncMasterEventId", "wrong-master.test", master.id),
    ]);
    if (variant === "readback_shared_identity") {
      assert.deepEqual(diagnostic.detail.masterSharedPropertyMismatches, [mismatch("syncProfile", "work", "home")]);
      assert.deepEqual(diagnostic.detail.activeSharedPropertyMismatches, []);
    }
    assert.ok(!JSON.stringify(diagnostic.detail).includes("do-not-log-this"));
    assert.equal(state.mutations, 0);
    assert.equal(clients.created, 0);
    assert.equal(clients.deletedEvents, 0);
    assert.deepEqual({ master, active, comments: clients.projectComments }, before);
  });
}



// Live regression: a Tuesday all-day recurring task remains outstanding on
// Wednesday. The next Calendar Tuesday is not its current Todoist occurrence.
test("snapshot preserves overdue native weekly swimming occurrence without false conflict", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-02T08:03:25Z") });
  const master = {
    id: "swimming-master", iCalUID: "swimming-series", status: "confirmed", etag: "master-v1",
    summary: "Swimming at school", description: "", start: { date: "2026-12-01" },
    end: { date: "2026-12-02" }, recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=TU"],
    extendedProperties: { shared: {
      taskId: "swimming-task", syncTaskId: "swimming-task",
      syncSchemaVersion: "2", syncProfile: "home", syncCalendarId: profiles.home.calendarId,
      syncEventId: "swimming-master", syncMasterEventId: "swimming-master",
      syncSeriesId: "swimming-series", syncActiveInstanceId: "swimming-20261201",
      syncOriginalStart: "2026-12-01", syncActiveEffectiveStart: "2026-12-01", syncProgressVersion: "1",
    } },
  };
  const occurrence = (id, start, end) => ({
    id, recurringEventId: master.id, status: "confirmed", summary: master.summary,
    description: "", originalStartTime: { date: start }, start: { date: start }, end: { date: end },
  });
  const overdue = occurrence("swimming-20261201", "2026-12-01", "2026-12-02");
  const future = occurrence("swimming-20261208", "2026-12-08", "2026-12-09");
  const task = {
    id: "swimming-task", project_id: profiles.home.todoistProjectId,
    content: master.summary, description: "", updated_at: "2026-11-26T21:19:03Z",
    due: { date: "2026-12-01", is_recurring: true, string: "every Tuesday" },
  };
  const mapping = {
    profile: "home", projectId: profiles.home.todoistProjectId, calendarId: profiles.home.calendarId,
    taskId: task.id, eventId: master.id, masterEventId: master.id, seriesId: master.iCalUID,
    activeInstanceId: overdue.id, originalStart: "2026-12-01", activeEffectiveStart: "2026-12-01",
    syncedTitle: master.summary, syncedDescription: "", syncedDue: "2026-12-01",
    calendarProgressVersion: 1, mappingRevision: 5, updatedAt: "2026-11-26T21:19:03Z",
  };
  const state = fakeState();
  state.mappings.push(structuredClone(mapping));
  const clients = fakeClients([master], [task]);
  clients.projectComments.push({ id: "swimming-mapping", project_id: mapping.projectId,
    content: serializeMappingComment(mapping, mapping.projectId) });
  const events = new Map([master, overdue, future].map(event => [event.id, event]));
  clients.pair.calendar.getEvent = async id => structuredClone(events.get(id));
  clients.pair.calendar.listInstances = async () => [overdue, future];
  // Any write is a regression. This is a healthy existing pair.
  for (const [provider, names] of [[clients.pair.todoist, ["upsertTask", "updateTaskMetadata", "deleteTask", "upsertProjectComment", "deleteComment"]],
    [clients.pair.calendar, ["upsertEvent", "patchEventMetadataIfUnchanged", "ensureTaskCorrelation", "deleteEvent"]]]) {
    for (const name of names) provider[name] = async () => { throw new Error("unexpected provider write: " + name); };
  }
  const before = structuredClone({ task, master, overdue, future, comments: clients.projectComments });
  for (let pass = 0; pass < 2; pass += 1) {
    const summary = await reconcileUnmappedCalendar("home", state, async () => clients.pair);
    assert.equal(summary.conflicts, 0);
    assert.equal(summary.blocked, 0);
    assert.equal(summary.skipped, 1);
    assert.equal(summary.imported, 0);
    assert.equal(summary.rebound, 0);
    assert.equal(summary.providerMutations, 0);
    assert.equal(state.mutations, 0);
    assert.equal(state.audits.some(audit => audit.action === "calendar_recurrence_todoist_readback_mismatch"), false);
    assert.deepEqual(clients.tasks, [before.task]);
    assert.deepEqual(clients.projectComments, before.comments);
    assert.deepEqual([master, overdue, future], [before.master, before.overdue, before.future]);
  }
});

for (const outcome of ["identity_conflict", "transaction_conflict"]) {
  test(`stale recurring cleanup reports ${outcome} without provider mutations`, async () => {
    const master = { ...futureEvent("diagnostic-master.test", 15, "Annual test"),
      etag: "master-v1", iCalUID: "diagnostic-series@example.test", recurrence: ["RRULE:FREQ=YEARLY"],
      extendedProperties: { shared: { taskId: "missing-task.test", syncProfile: "home" } } };
    const active = { ...futureEvent("diagnostic-instance.test", 15, "Annual test"),
      etag: "instance-v1", recurringEventId: master.id, originalStartTime: { date: master.start.date },
      extendedProperties: { shared: { taskId: "missing-task.test" } } };
    const state = fakeState(), clients = fakeClients([master]);
    let calls = 0;
    state.purgeDeletedPairWithOutcome = async input => {
      calls++;
      assert.equal(input.verifiedLegacyRecurrenceEventId, master.id);
      return { ok: false, deletedCount: 0, outcome };
    };
    clients.pair.calendar.getEvent = async id => structuredClone(id === master.id ? master : active);
    clients.pair.calendar.listInstances = async () => [structuredClone(active)];
    clients.pair.calendar.updateSharedEventPropertiesIfUnchanged = async () => { throw new Error("unexpected unlink"); };
    clients.pair.todoist.deleteComment = async () => { throw new Error("unexpected comment deletion"); };
    const before = structuredClone([master, active]);
    const summary = await reconcileUnmappedCalendar("home", state, async () => clients.pair);
    assert.equal(summary.blocked, 1);
    assert.equal(calls, 1);
    assert.equal(clients.created, 0);
    assert.equal(clients.deletedEvents, 0);
    assert.equal(state.mutations, 0);
    assert.deepEqual([master, active], before);
  });
}

test("Calendar mixed-case cursor visits each candidate exactly once", async () => {
  const ids = ["event-A", "event-a", "event-Z", "event-z"];
  const state = fakeState();
  const clients = fakeClients(ids.map(id => ({ ...futureEvent(id, 15, "Excluded test"), status: "cancelled" })));
  const cursors = [];
  let continuation, scanned = 0;
  for (let i = 0; i < 6; i++) {
    const result = await reconcileUnmappedCalendar("home", state, async () => clients.pair,
      new ReconciliationMutationBudget(10), continuation, 1);
    scanned += result.scanned;
    continuation = result.continuation;
    if (!continuation) break;
    cursors.push(continuation.afterEventId);
  }
  assert.equal(continuation, undefined);
  assert.equal(scanned, ids.length);
  assert.deepEqual(cursors, ids.slice().sort().slice(0,-1));
  assert.equal(clients.created, 0);
});
