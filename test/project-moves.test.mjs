import assert from "node:assert/strict";
import test from "node:test";
import { profiles, profileForTodoistProject, rememberTodoistTokenProject } from "../dist/config.js";
import { Todoist, AmbiguousCalendarLinkError } from "../dist/providers.js";
import { ProjectAwareSynchronizer, todoistProjectTransition } from "../dist/project-sync.js";
import { serializeMappingComment } from "../dist/mapping-comments.js";

const HOME = profiles.home.todoistProjectId;
const WORK = profiles.work.todoistProjectId;
const ANTONIO = profiles.antonio.todoistProjectId;

test("maps configured Todoist projects to Calendar profiles", () => {
  assert.equal(profileForTodoistProject(HOME), "home");
  assert.equal(profileForTodoistProject(WORK), "work");
  assert.equal(profileForTodoistProject(ANTONIO), "antonio");
  assert.equal(profileForTodoistProject("inbox-project"), undefined);
});

test("classifies Todoist project membership transitions", () => {
  assert.deepEqual(todoistProjectTransition("inbox", "other"), { action: "skip" });
  assert.deepEqual(todoistProjectTransition("inbox", HOME), { action: "create_projection", toProfile: "home" });
  assert.deepEqual(todoistProjectTransition(HOME, "inbox"), { action: "delete_projection", fromProfile: "home" });
  assert.deepEqual(todoistProjectTransition(HOME, HOME), { action: "upsert_projection", fromProfile: "home", toProfile: "home" });
  assert.deepEqual(todoistProjectTransition(HOME, WORK), { action: "move_projection", fromProfile: "home", toProfile: "work" });
  assert.deepEqual(todoistProjectTransition(WORK, ANTONIO), { action: "move_projection", fromProfile: "work", toProfile: "antonio" });
  assert.deepEqual(todoistProjectTransition(undefined, WORK, "home"), { action: "move_projection", fromProfile: "home", toProfile: "work" });
});

test("Todoist project-scoped list requests filter out Inbox/unrelated tasks", async () => {
  const originalFetch = globalThis.fetch;
  const urls = [];
  rememberTodoistTokenProject("home-token", HOME);
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return new Response(JSON.stringify({ results: [], next_cursor: null }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const todoist = new Todoist("home-token");
    await todoist.listTasks();
    assert.match(urls[0], new RegExp(`project_id=${encodeURIComponent(HOME)}`));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Todoist task creation sends project_id but updates do not move projects", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  rememberTodoistTokenProject("token", HOME);
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), body: init.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(JSON.stringify({ id: calls.length === 1 ? "new-task" : "existing", content: "Task", project_id: HOME }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const todoist = new Todoist("token");
    await todoist.upsertTask({ content: "Task", project_id: HOME, due: { date: "2026-09-01" } });
    await todoist.upsertTask({ content: "Task", project_id: WORK, due: { date: "2026-09-02" } }, "existing");
    assert.equal(calls[0].body.project_id, HOME);
    assert.equal(calls[1].body.project_id, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

class FakeState {
  async syncBlocked() { return false; }
  constructor(mapping) {
    this.mapping = mapping;
    this.tombstones = new Map();
    this.versions = new Map();
    this.audits = [];
    this.operations = [];
    this.recurrenceLinks = [];
    this.completedProjections = [];
  }
  async getMappingByTaskAnyProfile() { return this.mapping; }
  async getRecurrenceLink(profile, taskId) { return this.recurrenceLinks.find(link => link.profile === profile && link.taskId === taskId); }
  async listCompletedCalendarProjectionsByTaskAnyProfile(taskId) {
    return this.completedProjections.filter((projection) => projection.taskId === taskId).map((projection) => structuredClone(projection));
  }
  async getMappingByTask(profile) { return this.mapping?.profile === profile ? this.mapping : undefined; }
  async getMappingByEvent(profile, eventId) { return this.mapping?.profile === profile && this.mapping?.eventId === eventId ? this.mapping : undefined; }
  async acceptTaskVersion(_profile, taskId, updatedAt, deliveryId) {
    if (!updatedAt) return true;
    const old = this.versions.get(taskId);
    if (old && (old.updatedAt > updatedAt || (old.updatedAt === updatedAt && old.deliveryId !== deliveryId))) return false;
    this.versions.set(taskId, { updatedAt, deliveryId });
    return true;
  }
  async mutationAllowed() { return true; }
  async getCalendarProjectionTombstone(profile, taskId) { return this.tombstones.get(`${profile}:${taskId}`); }
  async putCalendarProjectionTombstone(profile, taskId, sourceUpdatedAt) {
    this.operations.push(`tombstone:${profile}:${taskId}`);
    this.tombstones.set(`${profile}:${taskId}`, { sourceUpdatedAt });
  }
  async deleteCalendarProjectionTombstone(profile, taskId) {
    this.operations.push(`delete-tombstone:${profile}:${taskId}`);
    this.tombstones.delete(`${profile}:${taskId}`);
  }
  async putMapping(mapping) {
    this.operations.push(`put-mapping:${mapping.profile}:${mapping.eventId}`);
    this.mapping = mapping;
  }
  async deleteMapping(mapping) {
    this.operations.push(`delete-mapping:${mapping.profile}:${mapping.eventId}`);
    if (this.mapping?.profile === mapping.profile && this.mapping?.eventId === mapping.eventId) this.mapping = undefined;
  }
  async putRecurrenceLink(link) {
    this.operations.push(`put-recurrence:${link.profile}:${link.seriesId}`);
    this.recurrenceLinks = this.recurrenceLinks.filter((item) => !(item.profile === link.profile && item.seriesId === link.seriesId));
    this.recurrenceLinks.push(link);
  }
  async deleteRecurrenceLink(profile, seriesId) {
    this.operations.push(`delete-recurrence:${profile}:${seriesId}`);
    this.recurrenceLinks = this.recurrenceLinks.filter((item) => !(item.profile === profile && item.seriesId === seriesId));
  }
  async recordRecurrence() {}
  async recordMutation(profile) { this.operations.push(`mutation:${profile}`); }
  async audit(profile, action, detail) { this.audits.push({ profile, action, detail }); }
}

function fakeClients(currentTask, calendars, projectComments) {
  return async (profile) => ({
    calendar: {
      async getEvent(id) {
        const direct = calendars[profile].events.get(id);
        const instance = [...calendars[profile].instances.values()].flat().find((event) => event.id === id);
        const found = direct || instance;
        if (found) return found;
        const error = new Error(`Calendar event ${id} not found`);
        error.status = 404;
        throw error;
      },
      async findByTodoistTaskId(taskId) {
        return [
          ...calendars[profile].events.values(),
          ...[...calendars[profile].instances.values()].flat(),
        ].find((event) => event.extendedProperties?.shared?.taskId === taskId);
      },
      async deleteEvent(id) {
        calendars[profile].deleted.push(id);
        calendars[profile].events.delete(id);
        calendars[profile].instances.delete(id);
      },
      async upsertEvent(event, existingId) {
        const id = existingId || `${profile}-event-${calendars[profile].created.length + 1}`;
        const stored = { ...event, id, htmlLink: `https://calendar/${id}` };
        if (event.recurrence?.length) {
          stored.iCalUID = stored.iCalUID || `${profile}-ical-${id}`;
          const instance = {
            id: `${id}-instance`,
            status: "confirmed",
            summary: event.summary,
            description: event.description,
            start: event.start,
            end: event.end,
            recurringEventId: id,
            iCalUID: stored.iCalUID,
            originalStartTime: event.start,
            extendedProperties: event.extendedProperties,
            htmlLink: `https://calendar/${id}-instance`,
          };
          calendars[profile].instances.set(id, [instance]);
        }
        calendars[profile].events.set(id, stored);
        calendars[profile].created.push(id);
        return stored;
      },
      async listInstances(masterEventId) {
        calendars[profile].instanceReads.push(masterEventId);
        return calendars[profile].instances.get(masterEventId) || [];
      },
      async listInstancesInWindow(masterEventId, start, end) {
        calendars[profile].instanceWindowReads.push({ masterEventId, start, end });
        return calendars[profile].instances.get(masterEventId) || [];
      },
    },
    todoist: {
      async getTask() { return currentTask.value; },
      async upsertComment() { return { id: `${profile}-comment` }; },
      async deleteComment() {},
      async findComment() { return undefined; },
      async listTasks() { return []; },
      ...(projectComments ? { async listProjectComments(projectId) {
        return structuredClone(projectComments[projectId] || []);
      } } : {}),
      async upsertTask(task) { return { id: "created-task", ...task }; },
      async deleteTask() {},
      async updateRecurringOccurrence(task) { return task; },
    },
  });
}

function calendarSet() {
  return {
    home: { events: new Map(), instances: new Map(), created: [], deleted: [], instanceReads: [], instanceWindowReads: [] },
    work: { events: new Map(), instances: new Map(), created: [], deleted: [], instanceReads: [], instanceWindowReads: [] },
    antonio: { events: new Map(), instances: new Map(), created: [], deleted: [], instanceReads: [], instanceWindowReads: [] },
  };
}

function delivery(id, task, oldTask) {
  return {
    id,
    kind: "todoist",
    profile: "home",
    mode: "aws",
    receivedAt: "2026-09-03T12:00:00Z",
    headers: {},
    body: JSON.stringify({ event_name: "item:updated", event_data: task, ...(oldTask ? { event_data_extra: { old_item: oldTask } } : {}) }),
  };
}

test("Inbox -> mapped creates exactly one destination Calendar projection", async () => {
  const task = { id: "task-1", project_id: HOME, content: "Task", due: { date: "2026-09-05" }, updated_at: "2026-09-03T10:00:00Z" };
  const currentTask = { value: task };
  const calendars = calendarSet();
  const state = new FakeState();
  const sync = new ProjectAwareSynchronizer(state, undefined, fakeClients(currentTask, calendars));
  await sync.process(delivery("d1", task, { ...task, project_id: "inbox" }));
  assert.deepEqual(calendars.home.created, ["home-event-1"]);
  assert.equal(calendars.work.created.length, 0);
  assert.equal(state.mapping?.profile, "home");
  assert.equal(state.mapping?.projectId, HOME);
});

test("mapped -> Inbox deletes the old projection and does not create another", async () => {
  const previous = { id: "task-2", project_id: HOME, content: "Task", due: { date: "2026-09-05" }, updated_at: "2026-09-03T09:00:00Z" };
  const task = { ...previous, project_id: "inbox", updated_at: "2026-09-03T10:00:00Z" };
  const calendars = calendarSet();
  calendars.home.events.set("home-existing", { id: "home-existing", summary: "Task", start: { date: "2026-09-05" }, extendedProperties: { shared: { taskId: task.id } } });
  const state = new FakeState({ profile: "home", projectId: HOME, eventId: "home-existing", taskId: task.id, updatedAt: "2026-09-03T09:00:00Z" });
  const currentTask = { value: task };
  const sync = new ProjectAwareSynchronizer(state, undefined, fakeClients(currentTask, calendars));
  await sync.process(delivery("d2", task, previous));
  assert.deepEqual(calendars.home.deleted, ["home-existing"]);
  assert.equal(calendars.work.created.length, 0);
  assert.equal(state.mapping?.profile, "home", "ordinary sync no longer deletes a DynamoDB correlation row");
  assert.equal(state.tombstones.has(`home:${task.id}`), false);
});

test("same-profile deletion checks provider correlations without a legacy owner lookup",async()=>{
  for(const [fixture,taskId] of [["standalone-1","deleted-home-1"],["standalone-2","deleted-home-2"],["recurring","deleted-home-series"]]) {
    const profilesRequested=[];const calls={comments:0,taskReads:0,calendarDeletes:0,audits:[],ownerReads:0};
    const state={
      async getMappingByTaskAnyProfile(id){assert.equal(id,taskId);calls.ownerReads++;return undefined;},
      async syncBlocked(){return false;},
      async mutationAllowed(){return true;},
      async audit(profile,action,detail){calls.audits.push({profile,action,detail});},
    };
    const clientFactory=async profile=>{
      profilesRequested.push(profile);
      return {
        calendar:{async findByTodoistTaskId(){return undefined;},async deleteEvent(){calls.calendarDeletes++;}},
        todoist:{
          async listProjectComments(){calls.comments++;return [];},
          async getTask(){calls.taskReads++;const error=new Error("not found");error.status=404;throw error;},
        },
      };
    };
    const sync=new ProjectAwareSynchronizer(state,undefined,clientFactory);
    await sync.process({id:`delete-echo-${fixture}`,kind:"todoist",profile:"home",mode:"aws",
      receivedAt:"2026-11-28T08:41:00Z",headers:{},
      body:JSON.stringify({event_name:"item:deleted",event_data:{id:taskId,project_id:HOME,is_deleted:true},
        event_data_extra:{old_item:{project_id:HOME}}})});
    assert.ok(profilesRequested.includes("work"));
    assert.ok(profilesRequested.includes("antonio"));
    assert.equal(calls.comments,1,"same-project deletion reads only its own Todoist project mapping inventory");
    assert.equal(calls.ownerReads,0,"provider-native Calendar and comment evidence is authoritative");
    assert.equal(calls.taskReads,1);
    assert.equal(calls.calendarDeletes,0);
    assert.equal(calls.audits.at(-1).action,"todoist_deleted_echo_noop");
    assert.equal(calls.audits.at(-1).detail.verifiedNoCrossProfileCorrelation,true);
    assert.equal(calls.audits.at(-1).detail.meaningfulMutation,false);
  }
});

test("mapped Home -> Work migrates the projection without recreating the Todoist task", async () => {
  const previous = { id: "task-3", project_id: HOME, content: "Move me", due: { date: "2026-09-06" }, updated_at: "2026-09-03T09:00:00Z" };
  const task = { ...previous, project_id: WORK, updated_at: "2026-09-03T10:00:00Z" };
  const calendars = calendarSet();
  calendars.home.events.set("home-existing", { id: "home-existing", summary: "Move me", start: { date: "2026-09-06" }, extendedProperties: { shared: { taskId: task.id } } });
  const state = new FakeState({ profile: "home", projectId: HOME, eventId: "home-existing", taskId: task.id, updatedAt: "2026-09-03T09:00:00Z" });
  const currentTask = { value: task };
  const sync = new ProjectAwareSynchronizer(state, undefined, fakeClients(currentTask, calendars));
  await sync.process(delivery("d3", task, previous));
  assert.deepEqual(calendars.home.deleted, ["home-existing"]);
  assert.deepEqual(calendars.work.created, ["work-event-1"]);
  assert.equal(state.mapping?.profile, "work");
  assert.equal(state.mapping?.taskId, task.id);
  assert.equal(state.mapping?.projectId, WORK);
});

test("post-completion project updates cannot delete retained Calendar history", async () => {
  const previous = { id: "task-completed-move", project_id: HOME, content: "Completed history", due: { date: "2026-09-06" }, updated_at: "2026-09-03T09:00:00Z" };
  const task = { ...previous, project_id: WORK, updated_at: "2026-09-03T10:00:00Z" };
  const calendars = calendarSet();
  calendars.home.events.set("home-history", {
    id: "home-history",
    summary: task.content,
    start: { date: "2026-09-06" },
    extendedProperties: { shared: { taskId: task.id } },
  });
  const state = new FakeState();
  state.completedProjections.push({
    profile: "home",
    taskId: task.id,
    eventId: "home-history",
    completedAt: "2026-09-03T09:30:00Z",
  });
  const sync = new ProjectAwareSynchronizer(state, undefined, fakeClients({ value: task }, calendars));

  await sync.process(delivery("completed-project-update", task, previous));

  assert.deepEqual(calendars.home.deleted, []);
  assert.deepEqual(calendars.work.created, []);
  assert.equal(state.mapping, undefined);
  assert.equal(state.audits.at(-1).action, "todoist_completed_projection_terminal_update_ignored");
});

test("mapped Home -> Work migration is not suppressed when Todoist retains updated_at", async () => {
  const previous = { id: "task-3-unchanged-version", project_id: HOME, content: "Move me", due: { date: "2026-09-06" }, updated_at: "2026-09-03T09:00:00Z" };
  const task = { ...previous, project_id: WORK };
  const calendars = calendarSet();
  calendars.home.events.set("home-existing", { id: "home-existing", summary: "Move me", start: { date: "2026-09-06" }, extendedProperties: { shared: { taskId: task.id } } });
  const state = new FakeState({ profile: "home", projectId: HOME, eventId: "home-existing", taskId: task.id, updatedAt: previous.updated_at });
  await state.acceptTaskVersion("home", task.id, task.updated_at, "create-delivery");
  const sync = new ProjectAwareSynchronizer(state, undefined, fakeClients({ value: task }, calendars));
  await sync.process(delivery("move-delivery", task, previous));
  assert.deepEqual(calendars.home.deleted, ["home-existing"]);
  assert.deepEqual(calendars.work.created, ["work-event-1"]);
  assert.equal(state.mapping?.profile, "work");
  assert.equal(state.mapping?.taskId, task.id);
  assert.equal(state.audits.some((audit) => audit.action === "todoist_stale_project_move_suppressed"), false);
});

test("project move plus due removal deletes source but creates no destination projection", async () => {
  const previous = { id: "task-4", project_id: HOME, content: "Move undated", due: { date: "2026-09-06" }, updated_at: "2026-09-03T09:00:00Z" };
  const task = { ...previous, project_id: WORK, due: null, updated_at: "2026-09-03T10:00:00Z" };
  const calendars = calendarSet();
  calendars.home.events.set("home-existing", { id: "home-existing", summary: "Move undated", start: { date: "2026-09-06" }, extendedProperties: { shared: { taskId: task.id } } });
  const state = new FakeState({ profile: "home", projectId: HOME, eventId: "home-existing", taskId: task.id, updatedAt: "2026-09-03T09:00:00Z" });
  const currentTask = { value: task };
  const sync = new ProjectAwareSynchronizer(state, undefined, fakeClients(currentTask, calendars));
  await sync.process(delivery("d4", task, previous));
  assert.deepEqual(calendars.home.deleted, ["home-existing"]);
  assert.equal(calendars.work.created.length, 0);
  assert.equal(state.mapping?.profile, "home", "ordinary sync no longer deletes a DynamoDB correlation row");
});

test("due re-add without updated_at recreates despite an obsolete tombstone", async () => {
  const previous = { id: "task-5", project_id: "inbox", content: "Re-add due", due: null };
  const task = { ...previous, project_id: HOME, due: { date: "2026-09-08" } };
  const calendars = calendarSet();
  const state = new FakeState();
  state.tombstones.set(`home:${task.id}`, { sourceUpdatedAt: "2026-09-03T10:00:00Z" });
  const sync = new ProjectAwareSynchronizer(state, undefined, fakeClients({ value: task }, calendars));
  await sync.process(delivery("d5", task, previous));
  assert.deepEqual(calendars.home.created, ["home-event-1"]);
  assert.equal(state.mapping?.profile, "home");
  assert.equal(state.tombstones.has(`home:${task.id}`), true, "obsolete state is not consulted or mutated by ordinary sync");
});

test("project move repairs the destination despite obsolete tombstone state", async () => {
  const previous = { id: "task-6", project_id: HOME, content: "Stale destination", due: { date: "2026-09-09" } };
  const task = { ...previous, project_id: WORK };
  const calendars = calendarSet();
  calendars.home.events.set("home-existing", { id: "home-existing", summary: task.content, start: { date: "2026-09-09" }, extendedProperties: { shared: { taskId: task.id } } });
  const state = new FakeState({ profile: "home", projectId: HOME, eventId: "home-existing", taskId: task.id, updatedAt: "2026-09-03T09:00:00Z" });
  state.tombstones.set(`work:${task.id}`, { sourceUpdatedAt: "2026-09-03T10:00:00Z" });
  const sync = new ProjectAwareSynchronizer(state, undefined, fakeClients({ value: task }, calendars));
  await sync.process(delivery("d6", task, previous));
  assert.deepEqual(calendars.home.deleted, ["home-existing"]);
  assert.deepEqual(calendars.work.created, ["work-event-1"]);
  assert.equal(state.mapping?.profile, "work");
  assert.equal(state.tombstones.has(`home:${task.id}`), false);
});

test("recurring Calendar projection moves and persists only the stable master mapping", async () => {
  const previous = { id: "task-7", project_id: HOME, content: "Weekly task", due: { date: "2026-09-10" }, updated_at: "2026-09-03T09:00:00Z" };
  const task = { ...previous, project_id: WORK, updated_at: "2026-09-03T10:00:00Z" };
  const calendars = calendarSet();
  calendars.home.events.set("home-master", {
    id: "home-master",
    summary: task.content,
    start: { date: "2026-09-10" },
    end: { date: "2026-09-11" },
    recurrence: ["RRULE:FREQ=WEEKLY"],
    iCalUID: "home-series",
  });
  const mapping = {
    profile: "home",
    projectId: HOME,
    eventId: "home-instance",
    taskId: task.id,
    commentId: "home-comment",
    recurrenceOwner: "todoist", // contradictory legacy label; exact series/task IDs define the relationship
    seriesId: "home-series",
    masterEventId: "home-master",
    activeInstanceId: "home-instance",
    originalStart: "2026-09-10",
    activeEffectiveStart: "2026-09-10",
    updatedAt: "2026-09-03T09:00:00Z",
  };
  const state = new FakeState(mapping);
  const sync = new ProjectAwareSynchronizer(state, undefined, fakeClients({ value: task }, calendars));
  await sync.process(delivery("d7", task, previous));
  assert.deepEqual(calendars.home.deleted, ["home-master"]);
  assert.deepEqual(calendars.work.created, ["work-event-1"]);
  assert.equal(state.mapping?.profile, "work");
  assert.equal(state.mapping?.recurrenceOwner, undefined);
  assert.equal(state.mapping?.masterEventId, "work-event-1");
  assert.equal(state.mapping?.eventId, "work-event-1", "series correlation remains anchored to the master");
  assert.equal(state.mapping?.activeInstanceId, undefined);
  assert.equal(state.mapping?.originalStart, undefined);
  assert.equal(state.mapping?.activeEffectiveStart, undefined);
  assert.equal(state.mapping?.seriesId, "work-ical-work-event-1");
  assert.equal(state.operations.some((operation) => operation.startsWith("tombstone:")), false);
  assert.equal(state.operations.some((operation) => operation === "delete-mapping:home:home-instance"), false);
});

test("native Todoist RRULE move binds the destination master and current instance without persisted owner", async () => {
  const previous = {
    id: "task-rrule-move",
    project_id: HOME,
    content: "Daily recurring",
    description: "",
    due: { date: "2026-09-12", string: "every day", is_recurring: true },
    updated_at: "2026-09-03T09:00:00Z",
  };
  const task = { ...previous, project_id: WORK, updated_at: "2026-09-03T10:00:00Z" };
  const calendars = calendarSet();
  calendars.home.events.set("home-rrule-master", {
    id: "home-rrule-master",
    summary: task.content,
    description: "",
    start: { date: "2026-09-12" },
    end: { date: "2026-09-13" },
    recurrence: ["RRULE:FREQ=DAILY"],
    extendedProperties: { shared: { taskId: task.id, syncRecurrenceOwner: "calendar", todoistRecurrence: "every day" } },
  });
  const mapping = {
    profile: "home",
    projectId: HOME,
    eventId: "home-rrule-master",
    taskId: task.id,
    recurrenceOwner: "calendar", // contradictory legacy label; exact series/task IDs define the relationship
    seriesId: task.id,
    masterEventId: "home-rrule-master",
    activeInstanceId: "home-rrule-instance",
    originalStart: "2026-09-12",
    activeEffectiveStart: "2026-09-12",
    updatedAt: previous.updated_at,
  };
  const state = new FakeState(mapping);
  const sync = new ProjectAwareSynchronizer(state, undefined, fakeClients({ value: task }, calendars));

  await sync.process(delivery("rrule-move", task, previous));

  assert.deepEqual(calendars.home.deleted, ["home-rrule-master"]);
  assert.deepEqual(calendars.work.created, ["work-event-1"]);
  assert.equal(state.mapping?.profile, "work");
  assert.equal(state.mapping?.recurrenceOwner, undefined);
  assert.equal(state.mapping?.eventId, "work-event-1");
  assert.equal(state.mapping?.masterEventId, "work-event-1");
  assert.equal(state.mapping?.activeInstanceId, undefined);
  assert.equal(state.mapping?.originalStart, undefined);
  assert.equal(state.mapping?.activeEffectiveStart, undefined);
  assert.deepEqual(calendars.work.instanceReads, [], "an indefinite recurrence must not be expanded as a full series");
  assert.equal(calendars.work.instanceWindowReads.length, 1);
  assert.equal(calendars.work.instanceWindowReads[0].masterEventId, "work-event-1");
  assert.ok(Date.parse(calendars.work.instanceWindowReads[0].start) < Date.parse(task.due.date));
  assert.ok(Date.parse(calendars.work.instanceWindowReads[0].end) - Date.parse(calendars.work.instanceWindowReads[0].start)
    < 4 * 366 * 24 * 60 * 60_000);
  const serialized = JSON.parse(serializeMappingComment(state.mapping, WORK).split("\n")[1]);
  assert.equal(serialized.eventId, "work-event-1");
  assert.equal(serialized.activeInstanceId, undefined);
  assert.equal(serialized.originalStart, undefined);
  assert.equal(serialized.activeEffectiveStart, undefined);
});

test("Phase B native master stays intact when cross-profile copy protocol is unavailable", async () => {
  const previous = { id:"phase-b-move", project_id:HOME, content:"Quarterly", description:"",
    due:{date:"2027-04-10",string:"every quarter",is_recurring:true},updated_at:"2027-01-10T09:00:00Z" };
  const task={...previous,project_id:WORK,updated_at:"2027-01-10T10:00:00Z"};
  const calendars=calendarSet();
  calendars.home.events.set("phase-b-master",{id:"phase-b-master",summary:task.content,status:"confirmed",
    start:{date:"2027-01-10"},end:{date:"2027-01-11"},recurrence:["RRULE:FREQ=MONTHLY;INTERVAL=3"],
    extendedProperties:{shared:{taskId:task.id,todoistRecurrence:"every quarter",todoistPhaseBVersion:"1"}}});
  const mapping={profile:"home",projectId:HOME,eventId:"phase-b-master",taskId:task.id,
    recurrenceOwner:"todoist",seriesId:task.id,masterEventId:"phase-b-master",activeInstanceId:"phase-b-apr",
    originalStart:"2027-04-10",activeEffectiveStart:"2027-04-10",todoistPhaseBVersion:1,updatedAt:previous.updated_at};
  const state=new FakeState(mapping);
  const sync=new ProjectAwareSynchronizer(state,undefined,fakeClients({value:task},calendars));
  await sync.process(delivery("phase-b-move",task,previous));
  assert.deepEqual(calendars.home.deleted,[]);
  assert.deepEqual(calendars.work.created,[]);
  assert.equal(state.mapping.profile,"home");
  assert.equal(state.mapping.todoistPhaseBVersion,1);
  assert.equal(state.audits.at(-1).action,"todoist_phase_b_cross_profile_move_requires_review");
});

test("Phase B native project move routes only verified signed transition through staged executor", async () => {
  const saved = process.env.TODOIST_CALENDAR_SYNC_PHASE_B_NATIVE_ENABLED;
  const previous = { id: "phase-b-routed", project_id: HOME, content: "Quarterly", description: "",
    due: { date: "2027-04-10", string: "every quarter", is_recurring: true },
    updated_at: "2027-02-15T09:00:00Z" };
  const task = { ...previous, project_id: WORK, updated_at: "2027-02-15T10:00:00Z" };
  const makeCase = (options = {}) => {
    const calendars = calendarSet();
    const master = { id: "phase-b-master", summary: task.content, status: "confirmed",
      start: { date: "2027-01-10" }, end: { date: "2027-01-11" },
      recurrence: ["RRULE:FREQ=MONTHLY;INTERVAL=3"], etag: "old-etag",
      extendedProperties: { shared: { taskId: task.id, todoistRecurrence: "every quarter",
        todoistPhaseBVersion: "1" } } };
    calendars.home.events.set(master.id, master);
    const mapping = { profile: "home", projectId: HOME, eventId: master.id, taskId: task.id,
      masterEventId: master.id, recurrenceOwner: "todoist", todoistPhaseBVersion: 1,
      seriesId: task.id, activeInstanceId: "phase-b-apr", originalStart: "2027-04-10",
      activeEffectiveStart: "2027-04-10", updatedAt: previous.updated_at,
      projectCommentId: "source-project-comment" };
    const link = { profile: "home", taskId: task.id, eventId: master.id,
      masterEventId: master.id, owner: "todoist", seriesId: task.id,
      activeInstanceId: mapping.activeInstanceId, originalStart: mapping.originalStart,
      updatedAt: previous.updated_at };
    const state = new FakeState(options.missingMapping ? undefined : mapping);
    if (!options.missingLink) state.recurrenceLinks.push(link);
    const providerMapping = options.missingLink
      ? { ...mapping, seriesId:undefined, masterEventId:undefined }
      : mapping;
    const providerComments = options.missingMapping ? {} : {
      [HOME]: [{ id:"provider-phase-b-mapping", project_id:HOME,
        content:serializeMappingComment(providerMapping, HOME, undefined, 1) }],
    };
    const called = [];
    const runner = async input => {
      called.push(input);
      if (options.failExecutor) throw new Error("staged provider cutover failed");
      return { plan: {}, mapping, operationId: "verified-stage" };
    };
    const sync = new ProjectAwareSynchronizer(state, undefined,
      fakeClients({ value: task }, calendars, providerComments), runner);
    const source = delivery("phase-b-move-delivery", task,
      options.staleOldProject ? { ...previous, project_id: ANTONIO } : previous);
    return { sync, source, state, called, calendars, mapping, link };
  };
  try {
    delete process.env.TODOIST_CALENDAR_SYNC_PHASE_B_NATIVE_ENABLED;
    const good = makeCase();
    await good.sync.process(good.source);
    assert.equal(good.called.length, 1);
    assert.equal(good.called[0].task.id, task.id);
    assert.equal(good.called[0].sourceProfile, "home");
    assert.equal(good.called[0].destinationProfile, "work");
    assert.equal(good.called[0].sourceMapping.taskId, good.mapping.taskId);
    assert.equal(good.called[0].sourceMapping.masterEventId, good.mapping.masterEventId);
    assert.equal(good.called[0].sourceLink.taskId, good.link.taskId);
    assert.equal(good.called[0].sourceLink.seriesId, good.link.seriesId);
    assert.equal(good.called[0].sourceLink.masterEventId, good.link.masterEventId);
    assert.equal(good.called[0].state, good.state);
    assert.deepEqual(good.calendars.home.deleted, []);
    assert.deepEqual(good.calendars.work.created, []);
    assert.deepEqual(good.state.operations, []);
    assert.equal(good.state.audits.length, 0, "no legacy fallback should run after native handoff");
    for (const options of [{ missingMapping: true }, { missingLink: true }, { staleOldProject: true }]) {
      const blocked = makeCase(options);
      await blocked.sync.process(blocked.source);
      assert.equal(blocked.called.length, 0);
      assert.deepEqual(blocked.calendars.home.deleted, []);
      assert.deepEqual(blocked.calendars.work.created, []);
      assert.equal(blocked.state.audits.at(-1).action,
        "todoist_phase_b_cross_profile_move_requires_review");
    }
    const failed = makeCase({ failExecutor: true });
    await assert.rejects(() => failed.sync.process(failed.source), /staged provider cutover failed/);
    assert.equal(failed.called.length, 1);
    assert.deepEqual(failed.calendars.home.deleted, []);
    assert.deepEqual(failed.calendars.work.created, []);
    assert.deepEqual(failed.state.operations, [], "provider failure must not invoke legacy fallback");
    const wrongEvent = makeCase();
    wrongEvent.source = { ...wrongEvent.source, body: JSON.stringify({
      event_name: "item:added", event_data: task,
      event_data_extra: { old_item: previous },
    }) };
    await wrongEvent.sync.process(wrongEvent.source);
    assert.equal(wrongEvent.called.length, 0);
    assert.equal(wrongEvent.state.audits.at(-1).action,
      "todoist_phase_b_cross_profile_move_requires_review");
  } finally {
    if (saved === undefined) delete process.env.TODOIST_CALENDAR_SYNC_PHASE_B_NATIVE_ENABLED;
    else process.env.TODOIST_CALENDAR_SYNC_PHASE_B_NATIVE_ENABLED = saved;
  }
});

test("moved orphan does not mutate DynamoDB mapping state or write a tombstone", async () => {
  const task = { id: "task-8", project_id: WORK, content: "Moved orphan", due: { date: "2026-09-11" }, updated_at: "2026-09-03T10:00:00Z" };
  const mapping = { profile: "home", projectId: HOME, eventId: "home-orphan", taskId: task.id, updatedAt: "2026-09-03T09:00:00Z" };
  const calendars = calendarSet();
  const state = new FakeState(mapping);
  const sync = new ProjectAwareSynchronizer(state, undefined, fakeClients({ value: task }, calendars));
  await sync.process({
    id: "orphan-delivery",
    kind: "orphan",
    profile: "home",
    mode: "aws",
    receivedAt: "2026-09-03T12:00:00Z",
    headers: {},
    body: "",
    orphan: { eventId: "home-orphan", taskId: task.id, attempt: 2 },
  });
  assert.equal(state.tombstones.has(`home:${task.id}`), false);
  assert.equal(state.mapping?.profile, "home");
  assert.equal(state.operations.some((operation) => operation.startsWith("delete-mapping:")), false);
});

test("ambiguous destination project move leaves source Calendar and mapping untouched", async () => {
  const previous = {
    id: "task-ambiguous-move", project_id: HOME, content: "Protected move",
    due: { date: "2026-09-06" }, updated_at: "2026-09-03T09:00:00Z",
  };
  const task = { ...previous, project_id: WORK, updated_at: "2026-09-03T10:00:00Z" };
  const calendars = calendarSet();
  const original = {
    id: "home-original", summary: "Protected move", start: { date: "2026-09-06" },
    extendedProperties: { shared: { taskId: task.id } },
  };
  calendars.home.events.set(original.id, original);
  const initial = {
    profile: "home", projectId: HOME, eventId: original.id, taskId: task.id,
    updatedAt: previous.updated_at,
  };
  const state = new FakeState(initial);
  const regularClients = fakeClients({ value: task }, calendars);
  const clients = async (profile) => {
    const pair = await regularClients(profile);
    if (profile === "work") {
      pair.calendar.findByTodoistTaskId = async () => {
        throw new AmbiguousCalendarLinkError(task.id, [
          { id: "work-confirmed", status: "confirmed" },
          { id: "work-cancelled", status: "cancelled" },
        ]);
      };
    }
    return pair;
  };
  const sync = new ProjectAwareSynchronizer(state, undefined, clients);
  await assert.rejects(
    sync.process(delivery("ambiguous-project-move", task, previous)),
    (error) => error instanceof AmbiguousCalendarLinkError && error.eventIds.length === 2,
  );
  assert.deepEqual(calendars.home.deleted, []);
  assert.deepEqual(calendars.work.created, []);
  assert.equal(calendars.home.events.get(original.id), original);
  assert.deepEqual(state.mapping, initial);
  assert.equal(state.tombstones.size, 0);
  assert.ok(!state.operations.some((operation) => operation.startsWith("delete-mapping:")
    || operation.startsWith("tombstone:")));
});

test("project move uses the preflighted destination event without repeating identity lookup", async () => {
  const previous = {
    id: "task-reuse-destination", project_id: HOME, content: "Reuse destination",
    due: { date: "2026-09-06" }, updated_at: "2026-09-03T09:00:00Z",
  };
  const task = { ...previous, project_id: WORK, updated_at: "2026-09-03T10:00:00Z" };
  const calendars = calendarSet();
  const original = {
    id: "home-existing", summary: "Reuse destination", start: { date: "2026-09-06" },
    extendedProperties: { shared: { taskId: task.id } },
  };
  calendars.home.events.set(original.id, original);
  const state = new FakeState({
    profile: "home", projectId: HOME, eventId: original.id,
    taskId: task.id, updatedAt: previous.updated_at,
  });
  const regularClients = fakeClients({ value: task }, calendars);
  let destinationLookups = 0;
  const clients = async (profile) => {
    const pair = await regularClients(profile);
    if (profile === "work") {
      pair.calendar.findByTodoistTaskId = async () => {
        destinationLookups += 1;
        if (destinationLookups > 1) throw new Error("destination was looked up again after deletion");
        return undefined;
      };
    }
    return pair;
  };
  const sync = new ProjectAwareSynchronizer(state, undefined, clients);
  await sync.process(delivery("preflight-reuse", task, previous));
  assert.equal(destinationLookups, 1);
  assert.deepEqual(calendars.home.deleted, [original.id]);
  assert.equal(state.mapping?.profile, "work");
  assert.equal(calendars.work.created.length, 1);
});

test("pending legacy future split no longer intercepts ordinary Todoist webhook processing", async () => {
  const task = {
    id: "split-task", project_id: HOME, content: "Replace battery smoke alarm",
    due: { date: "2027-07-01", string: "every 2 years", is_recurring: true },
    updated_at: "2026-10-19T12:00:00Z",
  };
  const state = new FakeState();
  state.getFutureSeriesSplitAnyProfile = async () => { throw new Error("legacy split fence must not be read"); };
  const calendars = calendarSet();
  const sync = new ProjectAwareSynchronizer(state, undefined, fakeClients({ value: task }, calendars));
  await sync.process(delivery("split-pending-webhook", task, { ...task, project_id: "inbox" }));
  assert.ok(!state.audits.some((x) => x.action === "todoist_webhook_future_series_split_pending"));
});

test("Phase B tagged source blocks cross-profile move even when the mapping was lost",async()=>{
  const previous={id:"phase-b-unmapped-move",project_id:HOME,content:"Quarter",description:"",
    due:{date:"2027-04-10",string:"every quarter",is_recurring:true},updated_at:"2027-01-10T09:00:00Z"};
  const task={...previous,project_id:WORK,updated_at:"2027-01-10T10:00:00Z"};
  const calendars=calendarSet();
  calendars.home.events.set("phase-b-unmapped-master",{id:"phase-b-unmapped-master",
    extendedProperties:{shared:{taskId:task.id,todoistRecurrence:"every quarter",todoistPhaseBVersion:"1"}},
    recurrence:["RRULE:FREQ=MONTHLY;INTERVAL=3"],start:{date:"2027-01-10"}});
  for(const mapping of [undefined,{profile:"home",eventId:"phase-b-unmapped-master",
    taskId:task.id,updatedAt:previous.updated_at}]){
    const state=new FakeState(mapping);
    const sync=new ProjectAwareSynchronizer(state,undefined,fakeClients({value:task},calendars));
    await sync.process(delivery("unmapped-phase-b-move",task,previous));
    assert.deepEqual(calendars.home.deleted,[]);
    assert.deepEqual(calendars.work.created,[]);
    assert.equal(state.audits.at(-1).action,"todoist_phase_b_cross_profile_move_requires_review");
  }
});

test("Phase B tagged orphan cannot be stripped when its mapping has vanished",async()=>{
  const task={id:"phase-b-orphan",project_id:WORK,content:"Quarter",due:{date:"2027-04-10"}};
  const calendars=calendarSet();
  calendars.home.events.set("phase-b-orphan-master",{id:"phase-b-orphan-master",
    extendedProperties:{shared:{taskId:task.id,todoistRecurrence:"every quarter",todoistPhaseBVersion:"1"}},
    start:{date:"2027-01-10"},recurrence:["RRULE:FREQ=MONTHLY;INTERVAL=3"]});
  const state=new FakeState();
  const sync=new ProjectAwareSynchronizer(state,undefined,fakeClients({value:task},calendars));
  await sync.process({...delivery("phase-b-orphan",task),kind:"orphan",
    orphan:{taskId:task.id,eventId:"phase-b-orphan-master"}});
  assert.equal(state.tombstones.size,0);
  assert.equal(state.audits.at(-1).action,"todoist_phase_b_cross_profile_move_requires_review");
});

test("same-project deletion routes surviving cross-profile Calendar correlation to its owner", async () => {
  const task = { id: "cross-profile-deleted", project_id: HOME, is_deleted: true };
  const calendars = calendarSet();
  calendars.work.events.set("work-correlated", { id: "work-correlated", status: "confirmed",
    extendedProperties: { shared: { taskId: task.id } } });
  const state = new FakeState();
  const sync = new ProjectAwareSynchronizer(state, undefined, fakeClients({ value: task }, calendars));
  const routed = [];
  sync.delegate.process = async item => { routed.push(item.profile); };
  await sync.process({ ...delivery("cross-profile-deletion", task, task),
    body: JSON.stringify({ event_name: "item:deleted", event_data: task, event_data_extra: { old_item: task } }) });
  assert.deepEqual(routed, ["work"]);
});

test("same-project deletion routes retained completed projections to their owner", async () => {
  const task = { id: "retained-deleted", project_id: HOME, is_deleted: true };
  const calendars = calendarSet();
  const state = new FakeState();
  state.completedProjections.push({ profile: "work", taskId: task.id, eventId: "retained-event", completedAt: "2026-09-03T10:00:00Z" });
  const sync = new ProjectAwareSynchronizer(state, undefined, fakeClients({ value: task }, calendars));
  const routed = [];
  sync.delegate.process = async item => { routed.push(item.profile); };
  await sync.process({ ...delivery("retained-deletion", task, task),
    body: JSON.stringify({ event_name: "item:deleted", event_data: task, event_data_extra: { old_item: task } }) });
  assert.deepEqual(routed, ["work"]);
});

test("same-project deletion removes recent retained history through the real delegate", async () => {
  for (const owner of ["home", "work"]) {
    const task = { id: `retained-real-${owner}`, project_id: HOME, is_deleted: true };
    const calendars = calendarSet();
    const state = new FakeState();
    state.completedProjections.push(
      { profile: owner, taskId: task.id, eventId: "retained-event", completedAt: "2026-09-03T10:00:00Z" },
      { profile: owner, taskId: "unrelated", eventId: "unrelated-event", completedAt: "2026-09-03T10:00:00Z" },
    );
    state.listCompletedCalendarProjectionsByTask = async (profile, taskId) => state.completedProjections.filter(item => item.profile === profile && item.taskId === taskId);
    state.deleteCompletedCalendarProjection = async projection => { state.completedProjections = state.completedProjections.filter(item => item !== projection); };
    const base = fakeClients({ value: task }, calendars, {});
    const factory = async profile => {
      const clients = await base(profile);
      clients.todoist.getTask = async () => { throw Object.assign(new Error("gone"), { status: 404 }); };
      return clients;
    };
    const sync = new ProjectAwareSynchronizer(state, undefined, factory);
    await sync.process({ ...delivery(`retained-real-${owner}`, task, task),
      body: JSON.stringify({ event_name: "item:deleted", event_data: task, event_data_extra: { old_item: task } }) });
    assert.deepEqual(calendars[owner].deleted, ["retained-event"]);
    assert.deepEqual(state.completedProjections.map(item => item.eventId), ["unrelated-event"]);
  }
});

test("native-only cross-profile deletion reaches the real owner and leaves other calendars alone", async () => {
  const task = { id: "native-only-real", project_id: HOME, is_deleted: true };
  const calendars = calendarSet();
  calendars.work.events.set("work-event", { id: "work-event", status: "confirmed", extendedProperties: { shared: { taskId: task.id } } });
  calendars.home.events.set("unrelated-event", { id: "unrelated-event", status: "confirmed", extendedProperties: { shared: { taskId: "other" } } });
  const state = new FakeState();
  const base = fakeClients({ value: task }, calendars, {});
  const factory = async profile => {
    const clients = await base(profile);
    clients.todoist.getTask = async () => { throw Object.assign(new Error("gone"), { status: 404 }); };
    return clients;
  };
  const sync = new ProjectAwareSynchronizer(state, undefined, factory);
  await sync.process({ ...delivery("native-only-real", task, task),
    body: JSON.stringify({ event_name: "item:deleted", event_data: task, event_data_extra: { old_item: task } }) });
  assert.deepEqual(calendars.work.deleted, ["work-event"], JSON.stringify(state.audits));
  assert.deepEqual(calendars.home.deleted, []);
  assert.ok(calendars.home.events.has("unrelated-event"));
});


// #564: production returns a cancelled master AND multiple cancelled instances
// carrying the same exact shared taskId, including a previously moved instance.
test("verified cancelled series deletion echo is a noop or exact metadata cleanup, not ambiguous", async () => {
  for (const deletedCount of [0, 3]) {
    const task = { id: "deleted-series-echo", project_id: HOME, is_deleted: true };
    const master = { id: "series-master", status: "cancelled", iCalUID: "series-uid",
      extendedProperties: { shared: { taskId: task.id, syncSeriesId: task.id } } };
    const instances = ["instance-1", "instance-2", "moved-instance"].map(id => ({
      ...master, id, recurringEventId: master.id,
    }));
    const state = new FakeState();
    const purges = [];
    const inventoryReads = {};
    let masterReads = 0, taskReads = 0;
    state.purgeDeletedPairWithOutcome = async input => {
      purges.push(input); return { ok: true, deletedCount };
    };
    const calendars = calendarSet();
    const base = fakeClients({ value: task }, calendars, {});
    const factory = async profile => {
      const pair = await base(profile);
      pair.todoist.getTask = async () => { taskReads++; throw Object.assign(new Error("gone"), { status: 404 }); };
      pair.calendar.listLinkedEventsByTodoistTaskId = async () => {
        inventoryReads[profile] = (inventoryReads[profile] || 0) + 1;
        if (profile !== "home") return [];
        return inventoryReads[profile] === 1 ? [master, ...instances] : [...instances].reverse().concat(master);
      };
      pair.calendar.getEvent = async id => {
        masterReads++;
        assert.equal(id, master.id);
        return master;
      };
      pair.calendar.findByTodoistTaskId = async () => { throw new Error("strict lookup should not be used for this deletion"); };
      return pair;
    };
    const sync = new ProjectAwareSynchronizer(state, undefined, factory);
    await sync.process({ ...delivery("series-echo", task, task),
      body: JSON.stringify({ event_name: "item:deleted", event_data: task, event_data_extra: { old_item: task } }) });
    assert.equal(purges.length, 1);
    assert.deepEqual(inventoryReads, { home: 2, work: 2, antonio: 2 });
    assert.equal(masterReads, 2);
    assert.equal(taskReads, 2);
    assert.deepEqual(new Set(purges[0].eventIds), new Set([master.id, ...instances.map(e => e.id)]));
    assert.deepEqual(new Set(purges[0].seriesIds), new Set([master.id, task.id, "series-uid"]));
    assert.equal(purges[0].profile, "home");
    assert.deepEqual(calendars.home.deleted, []);
    assert.deepEqual(calendars.work.deleted, []);
    assert.deepEqual(calendars.antonio.deleted, []);
    assert.equal(state.audits.at(-1).action, deletedCount ? "todoist_deleted_series_state_cleaned" : "todoist_deleted_echo_noop");
    assert.equal(state.audits.at(-1).detail.meaningfulMutation, Boolean(deletedCount));
    assert.equal(state.operations.filter(value => value.startsWith("mutation:")).length, deletedCount ? 1 : 0);
  }
});

test("cancelled series exception fails closed on independent, live or unverifiable aliases", async () => {
  const task = { id: "conflicting-series-echo", project_id: HOME, is_deleted: true };
  const master = { id: "master", status: "cancelled", extendedProperties: { shared: { taskId: task.id } } };
  const child = { ...master, id: "child", recurringEventId: master.id };
  for (const [candidates, directMaster, status] of [
    [[master, { ...child, recurringEventId: "other-master" }], master, undefined],
    [[master, { ...child, status: "confirmed" }], master, undefined],
    [[master, { ...master, id: "unrelated-standalone" }], master, undefined],
    [[master, child], { ...master, status: "confirmed" }, undefined],
    [[master, child], master, 403],
    [[master, child], master, 429],
    [[master, child], master, 503],
    [[master, { ...child, extendedProperties: { shared: { taskId: task.id, syncTaskId: "other" } } }], master, undefined],
  ]) {
    const state = new FakeState();
    state.purgeDeletedPairWithOutcome = async () => { throw new Error("unsafe cleanup"); };
    const calendars = calendarSet();
    const base = fakeClients({ value: task }, calendars, {});
    const factory = async profile => {
      const pair = await base(profile);
      pair.calendar.listLinkedEventsByTodoistTaskId = async () => profile === "home" ? candidates : [];
      pair.calendar.getEvent = async () => {
        if (status) throw Object.assign(new Error("provider failure"), { status });
        return directMaster;
      };
      return pair;
    };
    const sync = new ProjectAwareSynchronizer(state, undefined, factory);
    await assert.rejects(sync.process({ ...delivery("conflicting-echo", task, task),
      body: JSON.stringify({ event_name: "item:deleted", event_data: task, event_data_extra: { old_item: task } }) }),
      status ? error => error.status === status : AmbiguousCalendarLinkError);
    assert.deepEqual(calendars.home.deleted, []);
    assert.equal(state.operations.length, 0);
  }
});


test("deletion cleanup revalidates all provider aliases and parent at mutation boundary", async () => {
  const task = { id: "race-deletion-echo", project_id: HOME, is_deleted: true };
  const master = { id: "master", status: "cancelled", etag: "v1", iCalUID: "uid",
    extendedProperties: { shared: { taskId: task.id } } };
  const child = { ...master, id: "child", recurringEventId: master.id };
  const original = [master, child];
  for (const scenario of [
    "live-child", "live-master", "changed-master-version", "changed-lineage",
    "added-cancelled-child", "missing-child", "cross-profile-live", "cross-profile-cancelled",
    "provider-403", "provider-429", "provider-503", "todoist-live", "incomplete-inventory",
  ]) {
    const state = new FakeState();
    let purges = 0, taskReads = 0, masterReads = 0;
    const inventoryReads = {};
    state.purgeDeletedPairWithOutcome = async () => { purges++; return { ok: true, deletedCount: 1 }; };
    const calendars = calendarSet();
    const base = fakeClients({ value: task }, calendars, {});
    const factory = async profile => {
      const pair = await base(profile);
      pair.todoist.getTask = async () => {
        taskReads++;
        if (scenario === "todoist-live" && taskReads > 1) return { ...task, is_deleted: false };
        throw Object.assign(new Error("gone"), { status: 404 });
      };
      pair.calendar.listLinkedEventsByTodoistTaskId = async () => {
        const count = inventoryReads[profile] = (inventoryReads[profile] || 0) + 1;
        if (count === 1) return profile === "home" ? original : [];
        if (profile === "work" && scenario.startsWith("cross-profile-"))
          return [{ ...master, id: "new-work-alias", status: scenario.endsWith("live") ? "confirmed" : "cancelled" }];
        if (profile !== "home") return [];
        if (scenario.startsWith("provider-")) throw Object.assign(new Error("provider failure"), { status: Number(scenario.slice(9)) });
        if (scenario === "live-child") return [master, { ...child, status: "confirmed" }];
        if (scenario === "changed-lineage") return [master, { ...child, recurringEventId: "new-parent" }];
        if (scenario === "added-cancelled-child") return [...original, { ...child, id: "new-child" }];
        if (scenario === "missing-child") return [master];
        return original;
      };
      if (scenario === "incomplete-inventory" && profile === "work" && inventoryReads.work)
        delete pair.calendar.listLinkedEventsByTodoistTaskId;
      pair.calendar.getEvent = async () => {
        masterReads++;
        if (masterReads > 1 && scenario === "live-master") return { ...master, status: "confirmed" };
        if (masterReads > 1 && scenario === "changed-master-version") return { ...master, etag: "v2" };
        return master;
      };
      return pair;
    };
    const sync = new ProjectAwareSynchronizer(state, undefined, factory);
    await assert.rejects(sync.process({ ...delivery("race-" + scenario, task, task),
      body: JSON.stringify({ event_name: "item:deleted", event_data: task, event_data_extra: { old_item: task } }) }),
      /changed before cleanup|Multiple Calendar projections|provider failure|no longer verified deleted/, scenario);
    assert.equal(purges, 0, scenario);
    assert.equal(state.operations.length, 0, scenario);
    for (const profile of Object.keys(calendars)) {
      assert.deepEqual(calendars[profile].deleted, [], scenario);
      assert.deepEqual(calendars[profile].created, [], scenario);
    }
    assert.equal(state.audits.some(a => a.action === "todoist_deleted_echo_noop"), false, scenario);
  }
});
