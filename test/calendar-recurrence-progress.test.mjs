import assert from "node:assert/strict";
import test from "node:test";
import { profiles } from "../dist/config.js";
import { providerRecurrenceChanges, providerSyncBaseline } from "../dist/provider-sync-baseline.js";
import { mappingFromProjectMappingComment, parseMappingComment, serializeDeletionTombstoneComment, serializeMappingComment } from "../dist/mapping-comments.js";
import { isSafeCalendarDeletionReplay, SafeProviderReplayError } from "../dist/safe-provider-replay.js";
import {
  Synchronizer,
  selectCalendarRecurrenceInstance,
  selectMappedOutstandingOccurrence,
} from "../dist/sync.js";

const PROFILE = "home";
const MASTER = "calendar-master";
const SERIES = "calendar-series";

function instance(id, start, end, status = "confirmed") {
  const timed = start.includes("T");
  return {
    id,
    status,
    summary: "Recurring reminder",
    description: "",
    recurringEventId: MASTER,
    iCalUID: SERIES,
    originalStartTime: timed ? { dateTime: start, timeZone: "Europe/London" } : { date: start },
    start: timed ? { dateTime: start, timeZone: "Europe/London" } : { date: start },
    end: timed ? { dateTime: end, timeZone: "Europe/London" } : { date: end },
  };
}

function linkFor(active, overrides = {}) {
  return {
    profile: PROFILE,
    owner: "calendar",
    seriesId: SERIES,
    masterEventId: MASTER,
    syncedDue: active.start.dateTime || active.start.date,
    taskId: "task-current",
    eventId: MASTER,
    updatedAt: "2026-09-16T00:00:00Z",
    ...overrides,
  };
}

function persistedSeriesMapping(value) {
  const { activeInstanceId, originalStart, activeEffectiveStart, calendarProgressVersion,
    completedThroughOriginalStart, ...stable } = value;
  return stable;
}

function persistedSeriesLink(value) {
  const { activeInstanceId, originalStart, activeEffectiveStart, calendarProgressVersion,
    completedThroughOriginalStart, ...stable } = value;
  return stable;
}

function mappingFromLink(link) {
  return {
    profile: link.profile,
    eventId: link.eventId,
    taskId: link.taskId,
    recurrenceOwner: link.owner,
    seriesId: link.seriesId,
    masterEventId: link.masterEventId,
    ...(link.syncedDue ? { syncedDue: link.syncedDue } : {}),
    updatedAt: link.updatedAt,
  };
}

class FakeState {
  async syncBlocked() { return false; }
  async getMappingByTaskAnyProfile(taskId) { return this.mappingsByTask.get(taskId); }
  constructor(link) {
    this.audits = [];
    this.operations = [];
    this.links = link ? [persistedSeriesLink(link)] : [];
    this.completedProjections = [];
    this.mappingsByTask = new Map();
    this.mappingsByEvent = new Map();
    if (link) this.storeMapping(mappingFromLink(link));
  }

  storeMapping(mapping) {
    const stable = persistedSeriesMapping(mapping);
    this.mappingsByTask.set(stable.taskId, structuredClone(stable));
    this.mappingsByEvent.set(stable.eventId, structuredClone(stable));
  }

  async getSyncToken() { return "sync-token"; }
  async putSyncToken() {}
  async deleteSyncToken() {}
  async getRecurrenceLink(profile, seriesId) { return this.links.find((link) => link.profile === profile && link.seriesId === seriesId); }
  async listRecurrenceLinks(profile) { return this.links.filter((link) => link.profile === profile).map((link) => structuredClone(link)); }
  async putRecurrenceLink(link) {
    this.operations.push({ action: "put-link", link: structuredClone(link) });
    this.links = this.links.filter((item) => !(item.profile === link.profile && item.seriesId === link.seriesId));
    this.links.push(persistedSeriesLink(link));
  }
  async updateCalendarOwnedMetadataIfUnchanged(previous, link, mapping) {
    const current = this.mappingsByTask.get(previous.taskId);
    const currentLink = this.links.find(item => item.profile === previous.profile && item.seriesId === previous.seriesId);
    if (!current || !currentLink || current.updatedAt !== previous.updatedAt
      || current.eventId !== previous.eventId || currentLink.updatedAt !== link.updatedAt
      || currentLink.eventId !== previous.eventId) return false;
    this.storeMapping(mapping);
    this.links = this.links.filter(item => !(item.profile === link.profile && item.seriesId === link.seriesId));
    this.links.push(persistedSeriesLink({ ...structuredClone(link), syncedTitle: mapping.syncedTitle,
      syncedDescription: mapping.syncedDescription, metadataBaseline: mapping.metadataBaseline, updatedAt: mapping.updatedAt }));
    return true;
  }
  async advanceCalendarSeriesMapping({ previous, mapping, link }) {
    this.operations.push({ action: "advance-mapping", previous: structuredClone(previous), mapping: structuredClone(mapping), link: structuredClone(link) });
    if (this.failAdvance) throw new Error("injected recurrence mapping transaction failure");
    if (this.mappingsByEvent.get(previous.eventId)?.taskId !== previous.taskId
      || this.links.find((item) => item.profile === previous.profile && item.seriesId === previous.seriesId)?.eventId !== previous.eventId) return false;
    this.mappingsByEvent.delete(previous.eventId);
    if (previous.taskId !== mapping.taskId) this.mappingsByTask.delete(previous.taskId);
    this.storeMapping(mapping);
    this.links = this.links.filter((item) => !(item.profile === link.profile && item.seriesId === link.seriesId));
    this.links.push(persistedSeriesLink(link));
    return true;
  }
  async deleteRecurrenceLink(profile, seriesId) {
    this.links = this.links.filter((link) => !(link.profile === profile && link.seriesId === seriesId));
  }
  async getMappingByTask(_profile, taskId) { return this.mappingsByTask.get(taskId); }
  async getMappingByEvent(_profile, eventId) { return this.mappingsByEvent.get(eventId); }
  async putMapping(mapping) {
    this.operations.push({ action: "put-mapping", mapping: structuredClone(mapping) });
    this.storeMapping(mapping);
  }
  async deleteMapping(mapping) {
    this.operations.push({ action: "delete-mapping", mapping: structuredClone(mapping) });
    if (this.mappingsByTask.get(mapping.taskId)?.eventId === mapping.eventId) this.mappingsByTask.delete(mapping.taskId);
    if (this.mappingsByEvent.get(mapping.eventId)?.taskId === mapping.taskId) this.mappingsByEvent.delete(mapping.eventId);
  }
  async mutationAllowed() { return true; }
  async recordMutation() { this.operations.push({ action: "record-mutation" }); }
  async acceptTaskVersion() { return true; }
  async getCalendarProjectionTombstone() { return undefined; }
  async putCalendarProjectionTombstone() {}
  async deleteCalendarProjectionTombstone() {}
  async recordRecurrence() {}
  async getCompletedCalendarProjectionByEvent(profile, eventId) { return this.completedProjections.find((item) => item.profile === profile && item.eventId === eventId); }
  async listCompletedCalendarProjectionsByTask(profile, taskId) { return this.completedProjections.filter((item) => item.profile === profile && item.taskId === taskId); }
  async putCompletedCalendarProjection(projection) {
    this.operations.push({ action: "put-completed", projection: structuredClone(projection) });
    const index = this.completedProjections.findIndex((item) => item.profile === projection.profile && item.eventId === projection.eventId);
    if (index >= 0) this.completedProjections[index] = structuredClone(projection); else this.completedProjections.push(structuredClone(projection));
  }
  async deleteCompletedCalendarProjection(projection) {
    this.completedProjections = this.completedProjections.filter((item) => !(item.profile === projection.profile && item.eventId === projection.eventId));
  }
  async audit(_profile, action, detail) { this.audits.push({ action, detail }); }
}

function fakeClients(state, instances, link, masterDelta, recurrenceString, projectComments = []) {
  const comments = projectComments.slice();
  const mirrorProviderMapping = (comment) => {
    const parsed = parseMappingComment(comment);
    if (!parsed || "error" in parsed) return;
    const mapping = mappingFromProjectMappingComment(parsed);
    const previous = state.mappingsByTask.get(mapping.taskId);
    state.storeMapping(mapping);
    if (!mapping.recurrenceOwner || !mapping.seriesId) return;
    const link = {
      profile: mapping.profile, owner: mapping.recurrenceOwner, seriesId: mapping.seriesId,
      masterEventId: mapping.masterEventId,
      calendarNativeRecurring: mapping.calendarNativeRecurring,
      syncedTitle: mapping.syncedTitle, syncedDescription: mapping.syncedDescription, metadataBaseline: mapping.metadataBaseline,
      taskId: mapping.taskId, eventId: mapping.eventId, updatedAt: mapping.updatedAt,
    };
    state.putRecurrenceLink(link);
  };
  if (link && !comments.some(comment => comment.content?.startsWith("todoist-calendar-sync:mapping:"))) {
    const projectId = profiles[link.profile || PROFILE].todoistProjectId;
    const mapped = { ...mappingFromLink(link), projectId, calendarId: profiles[link.profile || PROFILE].calendarId, mappingRevision: 1 };
    let content = serializeMappingComment(mapped, projectId);
    if (!mapped.calendarProgressVersion && !mapped.todoistPhaseBVersion && mapped.recurrenceOwner) {
      const [marker, payload] = content.split("\n");
      content = `${marker}\n${JSON.stringify({ ...JSON.parse(payload), recurrenceOwner: mapped.recurrenceOwner })}`;
    }
    comments.push({ id: "provider-mapping", project_id: projectId, content });
  }
  const failures = {};
  const tasks = new Map();
  const createdByRequest = new Map();
  if (link) {
    const active = instances.find(item => (item.start?.dateTime || item.start?.date) === link.syncedDue
      || (item.originalStartTime?.dateTime || item.originalStartTime?.date) === link.syncedDue);
    if (active) {
      tasks.set(link.taskId, {
        id: link.taskId,
        content: active.summary,
        description: active.description,
        due: active.start.date ? { date: active.start.date } : { datetime: active.start.dateTime, timezone: "Europe/London" },
      });
      if (recurrenceString) tasks.get(link.taskId).due = {
        ...tasks.get(link.taskId).due, string: recurrenceString, is_recurring: true,
      };
    }
  }
  const todoistDeletes = [];
  const todoistUpserts = [];
  const calendarDeletes = [];
  const calendarUpserts = [];
  const recurringUpdates = [];
  let created = 0;
  return {
    tasks,
    projectComments: comments,
    todoistDeletes,
    todoistUpserts,
    calendarDeletes,
    calendarUpserts,
    recurringUpdates,
    failures,
    calendar: {
      async listDelta() { return { items: masterDelta ? [masterDelta] : [], nextSyncToken: "next" }; },
      async listInstances() {
        if (failures.listInstances) throw new Error("injected Calendar instance read failure");
        return instances.map((item) => structuredClone(item));
      },
      async listInstancesInWindow() { return this.listInstances(); },
      async listExplicitSeriesExceptions() {
        return instances.filter((item) => item.status === "cancelled"
          || item.originalStartTime?.date !== item.start?.date
          || item.originalStartTime?.dateTime !== item.start?.dateTime)
          .map((item) => structuredClone(item));
      },
      async getTimeZone() {
        if (failures.calendarTimezone) throw new Error("injected Calendar timezone read failure");
        return failures.calendarTimeZone || "Europe/London";
      },
      async deleteEvent(id) { calendarDeletes.push(id); state.operations.push({ action: "delete-calendar", id }); },
      async getEvent(id) {
        if (id === masterDelta?.id) return structuredClone(masterDelta);
        if (id === MASTER) return structuredClone(masterDelta || masterEvent());
        return instances.find((item) => item.id === id);
      },
      async findByTodoistTaskId() { return undefined; },
      async upsertEvent(event) { calendarUpserts.push(structuredClone(event)); return { ...structuredClone(event), id: event.id || "stored" }; },
    },
    todoist: {
      async listProjectComments() { return comments.map(comment => structuredClone(comment)); },
      async getComment(id) {
        const comment = comments.find(item => item.id === id);
        if (!comment) throw Object.assign(new Error("missing comment"), { status: 404 });
        return structuredClone(comment);
      },
      async deleteComment(id) {
        const index = comments.findIndex(item => item.id === id);
        if (index >= 0) comments[index] = { ...comments[index], is_deleted: true };
      },
      async upsertProjectComment(projectId, content, existingId) {
        if (failures.mappingUpdate) throw new Error("injected provider mapping update failure");
        const id = existingId || "provider-mapping";
        const comment = { id, project_id: projectId, content };
        const index = comments.findIndex(item => item.id === id);
        if (index >= 0) comments[index] = comment; else comments.push(comment);
        mirrorProviderMapping(comment);
        return structuredClone(comment);
      },
      async updateComment(commentId, content) {
        if (failures.mappingUpdate) throw new Error("injected provider mapping update failure");
        const index = comments.findIndex(item => item.id === commentId);
        if (index < 0) throw new Error("missing comment");
        comments[index] = { ...comments[index], content };
        mirrorProviderMapping(comments[index]);
        return structuredClone(comments[index]);
      },
      async getTask(id) {
        const task = tasks.get(id);
        if (!task) throw Object.assign(new Error("missing"), { status: 404 });
        return structuredClone(task);
      },
      async upsertTask(payload, existingId) {
        const id = existingId || `created-${++created}`;
        const task = { id, ...structuredClone(payload) };
        tasks.set(id, task);
        todoistUpserts.push({ id, existingId, payload: structuredClone(payload) });
        state.operations.push({ action: "upsert-task", id, existingId });
        return structuredClone(task);
      },
      async createTaskOnce(payload, requestKey) {
        if (createdByRequest.has(requestKey)) return structuredClone(tasks.get(createdByRequest.get(requestKey)));
        const id = `created-${++created}`;
        const task = { id, project_id: profiles[PROFILE].todoistProjectId, ...structuredClone(payload) };
        tasks.set(id, task);
        createdByRequest.set(requestKey, id);
        todoistUpserts.push({ id, requestKey, payload: structuredClone(payload) });
        state.operations.push({ action: "create-task-once", id, requestKey });
        return structuredClone(task);
      },
      async deleteTask(id) { todoistDeletes.push(id); tasks.delete(id); state.operations.push({ action: "delete-task", id }); },
      async listTasks() { return [...tasks.values()].map((task) => structuredClone(task)); },
      async findComment() { return undefined; },
      async upsertComment() { return { id: "comment" }; },
      async getTimeZone() {
        if (failures.timezone) throw new Error("injected Todoist timezone read failure");
        return failures.todoistTimeZone || "Europe/London";
      },
      async updateRecurringOccurrence(task, occurrence) {
        if (failures.update) throw new Error("injected Todoist update failure");
        recurringUpdates.push({ taskId: task.id, occurrence: structuredClone(occurrence) });
        if (failures.staleReadback) {
          failures.staleReadback = false;
          return structuredClone(task);
        }
        const updated = {
          ...task, ...structuredClone(occurrence), id: task.id,
          due: { ...task.due, ...structuredClone(occurrence.due), string: task.due.string, is_recurring: true },
        };
        tasks.set(task.id, updated);
        state.operations.push({ action: "update-recurring", taskId: task.id, due: structuredClone(updated.due) });
        return structuredClone(updated);
      },
      async getTimeZone() {
        if (failures.timezone) throw new Error("injected Todoist timezone read failure");
        return failures.todoistTimeZone || "Europe/London";
      },
    },
  };
}

test("a superseded Calendar occurrence read is replanned once without duplicate writes", async () => {
  const active = { ...instance("race-active", "2099-09-17", "2099-09-18"), etag: "active-1" };
  const next = { ...instance("race-next", "2099-09-18", "2099-09-19"), etag: "next-1" };
  const link = linkFor(active);
  const master = { ...masterEvent(), extendedProperties: { shared: {
    taskId: link.taskId, syncTaskId: link.taskId, syncProfile: PROFILE,
    syncCalendarId: profiles[PROFILE].calendarId, syncMasterEventId: MASTER,
  } } };
  master.recurrence = ["RRULE:FREQ=DAILY"];
  const state = new FakeState(link);
  const clients = fakeClients(state, [active, next], link, master, "every day");
  const liveTask = clients.tasks.get(link.taskId);
  liveTask.project_id = profiles[PROFILE].todoistProjectId;
  const sync = new Synchronizer(state, undefined, async () => clients);
  const persist = sync.persistProviderMapping.bind(sync);
  let injected = false;
  let persistAttempts = 0;
  sync.persistProviderMapping = async (...args) => {
    persistAttempts += 1;
    if (!injected && args[4]?.id === active.id) {
      injected = true;
      const storedOccurrence = { ...active, etag: "active-2" };
      clients.calendar.getEvent = async id => id === storedOccurrence.id ? structuredClone(storedOccurrence)
        : id === MASTER ? structuredClone(master) : undefined;
      throw new SafeProviderReplayError("Observed Calendar occurrence changed before mapping baseline write");
    }
    return persist(...args);
  };

  await sync.applyCalendarOwnedInstanceChange({
    id: "calendar-occurrence-read-race", kind: "calendar", profile: PROFILE, mode: "aws",
    receivedAt: "2099-09-17T10:00:00Z", headers: {}, body: "",
  }, active, mappingFromLink(link), clients.calendar, clients.todoist);

  assert.equal(persistAttempts, 2, `one fresh read and replan completes the mapping write: ${JSON.stringify(state.audits)}`);
  assert.ok(state.audits.some(entry => entry.action === "calendar_recurrence_superseded_occurrence_replanned"));
  assert.equal(clients.recurringUpdates.length, 0, "the unchanged live exception does not get rewritten");
  assert.equal(clients.calendarUpserts.length, 0, "no Calendar duplicate or replay write is issued");
  const mapping = state.mappingsByTask.get(link.taskId);
  assert.equal(mapping.eventId, MASTER);
  assert.equal(mapping.masterEventId, MASTER);
  assert.equal(mapping.activeInstanceId, undefined, "the fix does not persist active-occurrence progress");
});

test("legacy project tombstones do not suppress live recurrence reconciliation", async () => {
  const active = instance("active", "2099-09-17", "2099-09-18");
  const next = instance("next", "2099-09-18", "2099-09-19");
  const link = linkFor(active, { calendarProgressVersion: 1 });
  const state = new FakeState(link);
  const createdAt = new Date(Date.now() - 60_000).toISOString();
  const marker = serializeDeletionTombstoneComment({
    schemaVersion: 1, profile: PROFILE, projectId: profiles[PROFILE].todoistProjectId,
    taskId: link.taskId, eventIds: [MASTER, active.id], createdAt,
    expiresAt: new Date(Date.parse(createdAt) + 18 * 24 * 60 * 60 * 1000).toISOString(),
  });
  const clients = fakeClients(state, [active, next], link, {
    id: MASTER, status: "confirmed", summary: active.summary, description: "",
    iCalUID: SERIES, start: { date: "2099-09-17" }, end: { date: "2099-09-18" },
    recurrence: ["RRULE:FREQ=DAILY"],
  }, "every day starting 17 Sep 2099",
    [{ id: "erasure-marker", project_id: profiles[PROFILE].todoistProjectId, content: marker }]);
  const originalGetEvent = clients.calendar.getEvent.bind(clients.calendar);
  let masterReads = 0;
  clients.calendar.getEvent = async (id) => {
    if (id === MASTER) masterReads += 1;
    return originalGetEvent(id);
  };
  const sync = new Synchronizer(state, undefined, async () => clients);

  await sync.reconcile(PROFILE);

  assert.ok(masterReads > 0, "live Calendar master should be read despite a legacy tombstone comment");
  assert.equal(state.audits.some((entry) => entry.action === "erasure_project_comment_replay_suppressed"), false);
});

function masterEvent() {
  return {
    id: MASTER,
    status: "confirmed",
    summary: "Recurring reminder",
    description: "",
    iCalUID: SERIES,
    start: { date: "2099-09-17" },
    end: { date: "2099-09-18" },
    recurrence: ["RRULE:FREQ=DAILY;COUNT=2"],
  };
}

test("Calendar recurrence selection does not read a stored occurrence pointer", () => {
  const earlier = instance("day-17", "2099-09-17", "2099-09-18");
  const current = instance("day-18", "2099-09-18", "2099-09-19");
  const stored = linkFor(current, { activeInstanceId: "stale-day-16", originalStart: "2099-09-16" });
  assert.equal(stored.activeInstanceId, "stale-day-16", "legacy metadata is deliberately ignored by the selector");
  assert.equal(selectCalendarRecurrenceInstance([current, earlier], undefined,
    Date.parse("2099-09-16T00:00:00Z"), "Europe/London")?.id, "day-17");
});

test("all-day selection uses Calendar local date at near-midnight UTC boundaries", () => {
  const occurrence = instance("berlin-day", "2026-11-03", "2026-11-04");
  const now = Date.parse("2026-11-03T23:30:00Z"); // already Nov 4 in Europe/Berlin
  assert.equal(selectCalendarRecurrenceInstance([occurrence], undefined, now, "Europe/Berlin"), undefined);
  assert.equal(selectCalendarRecurrenceInstance([occurrence], undefined, now, "UTC")?.id, "berlin-day");
  assert.throws(() => selectCalendarRecurrenceInstance([occurrence], undefined, now), /Calendar timezone is required/);
});

for (const failure of ["calendarTimezone", "todoistTimeZone"]) {
  test(`Calendar recurrence reconcile skips on all-day ${failure} uncertainty`, async () => {
    const expired = instance("expired-day", "2026-11-03", "2026-11-04");
    const next = instance("next-day", "2026-11-10", "2026-11-11");
    const link = linkFor(expired);
    const master = {
      id: MASTER, status: "confirmed", summary: "Recurring reminder", description: "", iCalUID: SERIES,
      start: { date: "2026-11-03" }, end: { date: "2026-11-04" }, recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"],
    };
    const state = new FakeState(link);
    const clients = fakeClients(state, [expired, next], link, master);
    clients.failures[failure] = failure === "todoistTimeZone" ? "Europe/Berlin" : true;
    const sync = new Synchronizer(state, undefined, async () => clients);

    await sync.reconcile(PROFILE);

    assert.deepEqual(clients.todoistDeletes, []);
    assert.deepEqual(clients.todoistUpserts, []);
    assert.equal(state.mappingsByTask.get(link.taskId).eventId, MASTER);
    assert.equal(state.mappingsByTask.get(link.taskId).activeInstanceId, undefined);
    assert.equal(state.mappingsByEvent.get(MASTER)?.taskId, link.taskId);
    assert.ok(state.audits.some((entry) => entry.action === "calendar_recurrence_todoist_rule_unsupported"
      && entry.detail.nonBlocking === true)
      || state.audits.some((entry) => entry.action === "calendar_recurrence_stale_instance_cancellation_ignored"));
  });
}

for (const failure of ["calendarTimezone", "todoistTimeZone"]) {
  test(`deleting the active all-day Calendar occurrence leaves state untouched when ${failure} cannot be verified`, async () => {
    const current = instance("cancelled-day", "2099-09-02", "2099-09-03", "cancelled");
    const successor = instance("successor-day", "2099-09-09", "2099-09-10");
    const master = {
      id: MASTER, status: "confirmed", summary: "Recurring reminder", description: "", iCalUID: SERIES,
      start: { date: "2099-09-02" }, end: { date: "2099-09-03" }, recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"],
    };
    const link = linkFor(current);
    const state = new FakeState(link);
    const clients = fakeClients(state, [current, successor], link, current);
    clients.calendar.listDelta = async () => ({ items: [structuredClone(current)], nextSyncToken: "next" });
    clients.calendar.getEvent = async (id) => id === MASTER ? structuredClone(master)
      : [current, successor].find((item) => item.id === id);
    clients.failures[failure] = failure === "todoistTimeZone" ? "Europe/Berlin" : true;
    const sync = new Synchronizer(state, undefined, async () => clients);

    await sync.process({
      id: `delete-all-day-${failure}`, kind: "calendar", profile: PROFILE, mode: "aws",
      receivedAt: "2099-09-02T12:00:00Z", headers: {}, body: "",
    });

    assert.deepEqual(clients.todoistDeletes, []);
    assert.deepEqual(clients.todoistUpserts, []);
    assert.equal(state.mappingsByTask.get(link.taskId).eventId, MASTER);
    assert.equal(state.mappingsByTask.get(link.taskId).activeInstanceId, undefined);
    assert.equal(state.mappingsByEvent.get(MASTER)?.taskId, link.taskId);
    assert.ok(state.audits.some((entry) => entry.action === "calendar_recurrence_todoist_rule_unsupported"
      && entry.detail.nonBlocking === true)
      || state.audits.some((entry) => entry.action === "calendar_recurrence_stale_instance_cancellation_ignored"));
  });
}

test("deleting the current Calendar occurrence advances the same native Todoist task", async () => {
  const current = instance("cancelled-current", "2099-09-02", "2099-09-03", "cancelled");
  const successor = instance("successor-current", "2099-09-09", "2099-09-10");
  const following = instance("following-current", "2099-09-16", "2099-09-17");
  const master = { id: MASTER, status: "confirmed", summary: "Recurring reminder", description: "",
    iCalUID: SERIES, start: { date: "2099-09-02" }, end: { date: "2099-09-03" },
    recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=WE"] };
  const link = linkFor(current);
  const state = new FakeState(link);
  const clients = fakeClients(state, [current, successor, following], link, current, "every Wednesday");
  clients.calendar.getEvent = async (id) => id === MASTER ? structuredClone(master)
    : [current, successor, following].find((item) => item.id === id);
  clients.calendar.listDelta = async () => ({ items: [structuredClone(current)], nextSyncToken: "next" });
  const sync = new Synchronizer(state, undefined, async () => clients);

  await sync.process({ id: "delete-current-occurrence", kind: "calendar", profile: PROFILE, mode: "aws",
    receivedAt: "2099-09-02T12:00:00Z", headers: {}, body: "" });

  assert.equal(clients.recurringUpdates.length, 1);
  assert.equal(clients.recurringUpdates[0].taskId, link.taskId);
  assert.equal(clients.recurringUpdates[0].occurrence.due.date, "2099-09-09");
  assert.equal(clients.tasks.get(link.taskId).due.date, "2099-09-09");
  assert.equal(clients.tasks.get(link.taskId).due.is_recurring, true);
  assert.equal(state.mappingsByTask.get(link.taskId).eventId, MASTER);
  assert.equal(state.mappingsByTask.get(link.taskId).activeInstanceId, undefined);
  assert.equal(clients.todoistUpserts.length, 0, "advance the existing task, never replace it");
  assert.equal(state.audits.some((entry) => entry.action === "calendar_recurrence_instance_deleted_rolled"), true,
    JSON.stringify(state.audits));
  assert.equal(state.completedProjections.length, 0, "a Calendar cancellation is not a Todoist completion");

  await sync.process({ id: "duplicate-delete-current-occurrence", kind: "calendar", profile: PROFILE, mode: "aws",
    receivedAt: "2099-09-02T12:01:00Z", headers: {}, body: "" });
  assert.equal(clients.recurringUpdates.length, 1, "a duplicate cancellation cannot advance the task twice");
  assert.equal(clients.tasks.get(link.taskId).due.date, "2099-09-09");
});

test("deleting the current Todoist-owned Calendar occurrence also advances the same task", async () => {
  const current = instance("todoist-cancelled-current", "2099-09-02", "2099-09-03", "cancelled");
  const successor = instance("todoist-successor-current", "2099-09-09", "2099-09-10");
  const following = instance("todoist-following-current", "2099-09-16", "2099-09-17");
  const master = { id: MASTER, status: "confirmed", summary: "Recurring reminder", description: "",
    iCalUID: SERIES, start: { date: "2099-09-02" }, end: { date: "2099-09-03" },
    recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=WE"] };
  const link = linkFor(current, { owner: "todoist", seriesId: "task-current", eventId: MASTER,
    masterEventId: MASTER });
  const state = new FakeState(link);
  const clients = fakeClients(state, [current, successor, following], link, current, "every Wednesday");
  clients.calendar.getEvent = async (id) => id === MASTER ? structuredClone(master)
    : [current, successor, following].find((item) => item.id === id);
  clients.calendar.listDelta = async () => ({ items: [structuredClone(current)], nextSyncToken: "next" });
  const sync = new Synchronizer(state, undefined, async () => clients);

  await sync.process({ id: "delete-current-todoist-owned-occurrence", kind: "calendar", profile: PROFILE, mode: "aws",
    receivedAt: "2099-09-02T12:00:00Z", headers: {}, body: "" });

  assert.equal(clients.recurringUpdates.length, 1);
  assert.equal(clients.recurringUpdates[0].taskId, link.taskId);
  assert.equal(clients.recurringUpdates[0].occurrence.due.date, "2099-09-09");
  assert.equal(clients.tasks.get(link.taskId).due.date, "2099-09-09");
  assert.equal(clients.tasks.get(link.taskId).due.is_recurring, true);
  assert.equal(state.mappingsByTask.get(link.taskId).eventId, MASTER);
  assert.equal(state.mappingsByTask.get(link.taskId).activeInstanceId, undefined);
  assert.equal(clients.todoistUpserts.length, 0, "advance the existing task, never replace it");
  assert.equal(state.completedProjections.length, 0, "a Calendar cancellation is not a Todoist completion");
  assert.equal(state.audits.some((entry) => entry.action === "todoist_recurrence_calendar_active_instance_deleted_skipped"), true,
    JSON.stringify(state.audits));

  await sync.process({ id: "duplicate-delete-current-todoist-owned-occurrence", kind: "calendar", profile: PROFILE, mode: "aws",
    receivedAt: "2099-09-02T12:01:00Z", headers: {}, body: "" });
  assert.equal(clients.recurringUpdates.length, 1, "a duplicate cancellation cannot advance the task twice");
  assert.equal(clients.tasks.get(link.taskId).due.date, "2099-09-09");
});

test("retry after a lost mapping update does not advance a Calendar-owned task twice", async () => {
  const current = instance("partial-cancelled-current", "2099-09-02", "2099-09-03", "cancelled");
  const successor = instance("partial-successor", "2099-09-09", "2099-09-10");
  const following = instance("partial-following", "2099-09-16", "2099-09-17");
  const master = { id: MASTER, status: "confirmed", summary: "Recurring reminder", description: "",
    iCalUID: SERIES, start: { date: "2099-09-02" }, end: { date: "2099-09-03" },
    recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=WE"] };
  const link = linkFor(current);
  const state = new FakeState(link);
  const clients = fakeClients(state, [current, successor, following], link, current, "every Wednesday");
  clients.calendar.getEvent = async (id) => id === MASTER ? structuredClone(master)
    : [current, successor, following].find((item) => item.id === id);
  clients.calendar.listDelta = async () => ({ items: [structuredClone(current)], nextSyncToken: "next" });
  const sync = new Synchronizer(state, undefined, async () => clients);
  clients.failures.mappingUpdate = true;

  await assert.rejects(sync.process({ id: "partial-current-occurrence-delete", kind: "calendar", profile: PROFILE,
    mode: "aws", receivedAt: "2099-09-02T12:00:00Z", headers: {}, body: "" }));

  assert.equal(clients.recurringUpdates.length, 1);
  assert.equal(clients.tasks.get(link.taskId).due.date, "2099-09-09",
    "the provider write may succeed before mapping persistence fails");
  clients.failures.mappingUpdate = false;
  await sync.process({ id: "retry-partial-current-occurrence-delete", kind: "calendar", profile: PROFILE,
    mode: "aws", receivedAt: "2099-09-02T12:01:00Z", headers: {}, body: "" });

  assert.equal(clients.recurringUpdates.length, 1, "retry recognizes the already advanced Todoist due");
  assert.equal(clients.tasks.get(link.taskId).due.date, "2099-09-09");
  assert.equal(state.completedProjections.length, 0);
});

test("finite daily re-anchor remains idempotent without persisting occurrence progress", async () => {
  const earlier = instance("day-17", "2099-09-17", "2099-09-18");
  const current = instance("day-18", "2099-09-18", "2099-09-19");
  const link = linkFor(current, { calendarProgressVersion: 1 });
  const state = new FakeState(link);
  const clients = fakeClients(state, [earlier, current], link, masterEvent());
  const sync = new Synchronizer(state, undefined, async () => clients);
  const delivery = {
    id: "calendar-reanchor",
    kind: "calendar",
    profile: PROFILE,
    mode: "aws",
    receivedAt: "2099-09-16T10:00:00Z",
    headers: {},
    body: "",
  };

  await sync.process(delivery);
  await sync.process({ ...delivery, id: "calendar-reanchor-duplicate" });

  assert.deepEqual(clients.todoistDeletes, []);
  assert.deepEqual(clients.todoistUpserts, []);
  assert.equal(state.mappingsByTask.get(link.taskId).eventId, MASTER);
  assert.equal(state.mappingsByTask.get(link.taskId).activeInstanceId, undefined);
  assert.equal(state.mappingsByTask.get(link.taskId).activeInstanceId, undefined);
});

test("a Home-owned recurrence mirrored to Antonio creates exactly one Todoist task", async () => {
  const master = {
    id: MASTER,
    status: "confirmed",
    organizer: { email: "home@example.test", self: true },
    summary: "Shared recurring reminder",
    description: "",
    iCalUID: SERIES,
    start: { date: "2099-09-02" },
    end: { date: "2099-09-03" },
    recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"],
  };
  const active = instance("home-active", "2099-09-02", "2099-09-03");
  const finiteInstances = [active,
    instance("home-next-1", "2099-09-09", "2099-09-10"),
    instance("home-next-2", "2099-09-16", "2099-09-17"),
    instance("home-next-3", "2099-09-23", "2099-09-24")];
  const homeState = new FakeState();
  const homeClients = fakeClients(homeState, finiteInstances, undefined, master);
  const homeSync = new Synchronizer(homeState, undefined, async () => homeClients);

  await homeSync.process({
    id: "home-owned-event",
    kind: "calendar",
    profile: "home",
    mode: "aws",
    receivedAt: "2099-08-30T12:00:00Z",
    headers: {},
    body: "",
  });

  const antonioState = new FakeState();
  const antonioClients = fakeClients(antonioState, finiteInstances, undefined, master);
  const antonioSync = new Synchronizer(antonioState, undefined, async () => antonioClients);
  await antonioSync.process({
    id: "antonio-accepted-home-event",
    kind: "calendar",
    profile: "antonio",
    mode: "aws",
    receivedAt: "2099-08-30T12:00:00Z",
    headers: {},
    body: "",
  });

  assert.equal(homeClients.todoistUpserts.length + antonioClients.todoistUpserts.length, 1);
  assert.equal(homeClients.todoistUpserts.length, 1);
  assert.deepEqual(antonioClients.todoistUpserts, []);
  assert.ok(antonioState.audits.some((entry) => entry.action === "calendar_cross_profile_copy_ignored"
    && entry.detail.fromProfile === "antonio" && entry.detail.toProfile === "home"));
});

test("cross-profile organizer suppression leaves an existing mapped series active", async () => {
  const master = {
    id: MASTER,
    status: "confirmed",
    organizer: { email: "home@example.test", self: false },
    summary: "Previously mapped shared reminder",
    description: "",
    iCalUID: SERIES,
    start: { date: "2099-09-02" },
    end: { date: "2099-09-03" },
    recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"],
  };
  const active = instance("antonio-active", "2099-09-02", "2099-09-03");
  const link = linkFor(active, { profile: "antonio" });
  const state = new FakeState(link);
  const clients = fakeClients(state, [active], link, master);
  const sync = new Synchronizer(state, undefined, async () => clients);

  await sync.process({
    id: "antonio-existing-home-series",
    kind: "calendar",
    profile: "antonio",
    mode: "aws",
    receivedAt: "2099-08-30T12:00:00Z",
    headers: {},
    body: "",
  });

  assert.ok(!state.audits.some((entry) => entry.action === "calendar_cross_profile_copy_ignored"));
});

test("cancelling an already mapped copy cannot delete its task when the master belongs to another profile", async () => {
  const master = {
    id: MASTER,
    status: "confirmed",
    organizer: { email: "home@example.test", self: false },
    summary: "Previously mapped shared reminder",
    description: "",
    iCalUID: SERIES,
    start: { date: "2099-09-02" },
    end: { date: "2099-09-03" },
    recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"],
  };
  const cancelled = instance("antonio-cancelled", "2099-09-02", "2099-09-03", "cancelled");
  delete cancelled.recurringEventId;
  delete cancelled.iCalUID;
  const successor = instance("antonio-successor", "2099-09-09", "2099-09-10");
  const link = linkFor(cancelled, { profile: "antonio" });
  const state = new FakeState(link);
  const clients = fakeClients(state, [cancelled, successor], link, master);
  clients.calendar.listDelta = async () => ({ items: [structuredClone(cancelled)], nextSyncToken: "next" });
  clients.calendar.getEvent = async (id) => id === MASTER ? structuredClone(master)
    : [cancelled, successor].find((item) => item.id === id);
  const sync = new Synchronizer(state, undefined, async () => clients);

  await sync.process({
    id: "antonio-cancelled-home-copy",
    kind: "calendar",
    profile: "antonio",
    mode: "aws",
    receivedAt: "2099-09-02T12:00:00Z",
    headers: {},
    body: "",
  });

  assert.deepEqual(clients.todoistDeletes, []);
  assert.deepEqual(clients.todoistUpserts, []);
  assert.deepEqual(clients.calendarDeletes, []);
  assert.ok(state.audits.some((entry) => entry.action === "calendar_cancelled_copy_owner_unverified"
    && entry.detail.reason === "series_identity_missing"), JSON.stringify(state.audits));
});

test("incremental import resolves all-day Calendar resource timezone before creating a recurring task", async () => {
  const scheduled = [2, 9, 16, 23].map((day, index) => instance(
    `incremental-${day}`, `2099-09-${String(day).padStart(2, "0")}`, `2099-09-${String(day + 1).padStart(2, "0")}`,
    index === 1 ? "cancelled" : "confirmed",
  ));
  const master = {
    id: MASTER, status: "confirmed", summary: "Recurring reminder", description: "", iCalUID: SERIES,
    start: { date: "2099-09-02" }, end: { date: "2099-09-03" }, recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"],
  };
  const state = new FakeState();
  const clients = fakeClients(state, scheduled, undefined, master);
  const sync = new Synchronizer(state, undefined, async () => clients);
  await sync.process({
    id: "incremental-all-day", kind: "calendar", profile: PROFILE, mode: "aws",
    receivedAt: "2099-09-01T10:00:00Z", headers: {}, body: "",
  });
  assert.equal(clients.todoistUpserts.length, 1);
  assert.equal(clients.todoistUpserts[0].payload.due.date, "2099-09-02");
  assert.equal(clients.todoistUpserts[0].payload.due.datetime, undefined);
  assert.equal(clients.todoistUpserts[0].payload.due.string, "every Wednesday starting 2 Sep 2099 and ending 23 Sep 2099");
  assert.equal(state.mappingsByTask.get(clients.todoistUpserts[0].id).eventId, MASTER);
  assert.equal(state.mappingsByTask.get(clients.todoistUpserts[0].id).activeInstanceId, undefined);
});

test("incremental all-day recurrence import skips on Todoist timezone mismatch", async () => {
  const scheduled = [2, 9, 16, 23].map((day) => instance(
    `incremental-${day}`, `2099-09-${String(day).padStart(2, "0")}`, `2099-09-${String(day + 1).padStart(2, "0")}`,
  ));
  const master = {
    id: MASTER, status: "confirmed", summary: "Recurring reminder", description: "", iCalUID: SERIES,
    start: { date: "2099-09-02" }, end: { date: "2099-09-03" }, recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"],
  };
  const state = new FakeState();
  const clients = fakeClients(state, scheduled, undefined, master);
  clients.failures.todoistTimeZone = "Europe/Berlin";
  const sync = new Synchronizer(state, undefined, async () => clients);
  await sync.process({
    id: "incremental-all-day-mismatch", kind: "calendar", profile: PROFILE, mode: "aws",
    receivedAt: "2099-09-01T10:00:00Z", headers: {}, body: "",
  });
  assert.equal(clients.todoistUpserts.length, 0);
  assert.equal(state.links.length, 0);
  const diagnostic = state.audits.find((entry) => entry.action === "calendar_recurrence_todoist_rule_unsupported");
  assert.equal(diagnostic?.detail.reason, "calendar_todoist_timezone_mismatch");
  assert.equal(diagnostic?.detail.nonBlocking, true);
});

test("incremental Google weekly WKST series creates exactly one native recurring Todoist task", async () => {
  const scheduled = [
    instance("google-friday-18", "2099-09-18T15:00:00Z", "2099-09-18T16:00:00Z"),
    instance("google-friday-25", "2099-09-25T15:00:00Z", "2099-09-25T16:00:00Z"),
    instance("google-friday-02", "2099-10-02T15:00:00Z", "2099-10-02T16:00:00Z"),
  ];
  const master = {
    ...masterEvent(), start: scheduled[0].start, end: scheduled[0].end,
    recurrence: ["RRULE:FREQ=WEEKLY;WKST=MO;BYDAY=FR"],
  };
  const state = new FakeState();
  const clients = fakeClients(state, scheduled, undefined, master);
  const sync = new Synchronizer(state, undefined, async () => clients);
  const delivery = {
    id: "incremental-google-weekly", kind: "calendar", profile: PROFILE, mode: "aws",
    receivedAt: "2099-09-17T10:00:00Z", headers: {}, body: "",
  };
  await sync.process(delivery);
  assert.equal(clients.todoistUpserts.length, 1);
  const { id, payload } = clients.todoistUpserts[0];
  assert.equal(payload.due.is_recurring, true);
  assert.equal(payload.due.string, "every Friday at 4:00pm starting 18 Sep 2099");
  assert.equal(state.mappingsByTask.get(id).eventId, MASTER);
  assert.equal(state.mappingsByTask.get(id).activeInstanceId, undefined);
  await sync.process({ ...delivery, id: "incremental-google-weekly-repeat" });
  assert.equal(clients.tasks.size, 1);
  assert.equal(clients.todoistUpserts.length, 1);
  assert.equal(clients.calendarDeletes.length, 0);
});

test("incremental Calendar annual month list creates one native Todoist task and one series mapping", async () => {
  const scheduled = [
    instance("annual-jan-14-2027", "2027-01-14", "2027-01-15"),
    instance("annual-apr-14-2027", "2027-04-14", "2027-04-15"),
    instance("annual-jan-14-2028", "2028-01-14", "2028-01-15"),
    instance("annual-apr-14-2028", "2028-04-14", "2028-04-15"),
  ];
  const master = {
    ...masterEvent(), start: scheduled[0].start, end: scheduled[0].end,
    recurrence: ["RRULE:FREQ=YEARLY;BYMONTH=1,4;BYMONTHDAY=14"],
  };
  const state = new FakeState();
  const clients = fakeClients(state, scheduled, undefined, master);
  const sync = new Synchronizer(state, undefined, async () => clients);
  const delivery = {
    id: "incremental-calendar-annual-month-list", kind: "calendar", profile: PROFILE, mode: "aws",
    receivedAt: "2026-12-18T10:00:00Z", headers: {}, body: "",
  };

  await sync.process(delivery);

  assert.equal(clients.todoistUpserts.length, 1, JSON.stringify(state.audits));
  const { id, payload } = clients.todoistUpserts[0];
  assert.equal(payload.due.is_recurring, true);
  assert.equal(payload.due.string, "every 14 Jan, 14 Apr starting 14 Jan 2027");
  assert.equal(state.mappingsByTask.get(id).eventId, MASTER);
  assert.equal(state.mappingsByTask.get(id).masterEventId, MASTER);
  assert.equal(state.mappingsByTask.get(id).activeInstanceId, undefined);

  await sync.process({ ...delivery, id: "incremental-calendar-annual-month-list-repeat" });
  assert.equal(clients.tasks.size, 1);
  assert.equal(clients.todoistUpserts.length, 1, "repeat delivery cannot create another recurring task");
  assert.equal(clients.calendarDeletes.length, 0);
});

test("incremental finite Calendar annual month list preserves all dates and its inclusive end", async () => {
  const scheduled = [
    instance("finite-annual-jan-14-2027", "2027-01-14", "2027-01-15"),
    instance("finite-annual-apr-14-2027", "2027-04-14", "2027-04-15"),
    instance("finite-annual-jan-14-2028", "2028-01-14", "2028-01-15"),
    instance("finite-annual-apr-14-2028", "2028-04-14", "2028-04-15"),
  ];
  const master = {
    ...masterEvent(), start: scheduled[0].start, end: scheduled[0].end,
    recurrence: ["RRULE:FREQ=YEARLY;BYMONTH=1,4;BYMONTHDAY=14;COUNT=4"],
  };
  const state = new FakeState();
  const clients = fakeClients(state, scheduled, undefined, master);
  const sync = new Synchronizer(state, undefined, async () => clients);
  const delivery = {
    id: "incremental-calendar-finite-annual-month-list", kind: "calendar", profile: PROFILE, mode: "aws",
    receivedAt: "2026-12-18T10:00:00Z", headers: {}, body: "",
  };

  await sync.process(delivery);

  assert.equal(clients.todoistUpserts.length, 1, JSON.stringify(state.audits));
  const { id, payload } = clients.todoistUpserts[0];
  assert.equal(payload.due.is_recurring, true);
  assert.equal(payload.due.string, "every 14 Jan, 14 Apr starting 14 Jan 2027 and ending 14 Apr 2028");
  assert.equal(state.mappingsByTask.get(id).eventId, MASTER);
  assert.equal(state.mappingsByTask.get(id).masterEventId, MASTER);
  assert.equal(state.mappingsByTask.get(id).activeInstanceId, undefined);

  await sync.process({ ...delivery, id: "incremental-calendar-finite-annual-month-list-repeat" });
  assert.equal(clients.tasks.size, 1);
  assert.equal(clients.todoistUpserts.length, 1, "repeat delivery cannot duplicate the finite task");
  assert.equal(clients.calendarDeletes.length, 0);
});

test("cancelled recurring master retains provider identity until state purge succeeds", async () => {
  const active = instance("retry-active", "2099-09-17", "2099-09-18");
  const link = linkFor(active, { calendarProgressVersion: 1 });
  const state = new FakeState(link);
  const clients = fakeClients(state, [active], link, { id: MASTER, status: "cancelled", iCalUID: SERIES,
    recurrence: ["RRULE:FREQ=DAILY"], extendedProperties: { shared: { taskId: link.taskId } } });
  const providerRequests=[];
  for (const [provider,client] of [["calendar",clients.calendar],["todoist",clients.todoist]]) {
    for (const name of Object.keys(client)) if (typeof client[name] === "function") {
      const original=client[name].bind(client);
      client[name]=(...args)=>{providerRequests.push(`${provider}.${name}`);return original(...args);};
    }
  }
  let attempts = 0;
  state.purgeDeletedPair = async input => {
    attempts++;
    assert.equal(input.taskId, link.taskId);
    assert.ok(input.eventIds.includes(MASTER));
    assert.ok(!input.eventIds.includes(active.id), "purge relies on stable master identity, not persisted occurrence identity");
    assert.ok(input.seriesIds.includes(SERIES));
    assert.equal(input.verifiedLegacyRecurrenceEventId, MASTER);
    if (attempts === 1) throw new Error("injected purge failure");
    return true;
  };
  const delivery = { id: "master-retry", kind: "calendar", profile: PROFILE, mode: "aws",
    receivedAt: "2099-09-16T10:00:00Z", headers: {}, body: "" };
  const sync = new Synchronizer(state, undefined, async () => clients);
  await assert.rejects(sync.process(delivery), error => isSafeCalendarDeletionReplay(error));
  assert.equal(attempts, 1);
  assert.equal(clients.projectComments.find(comment => comment.id === "provider-mapping").is_deleted, undefined);
  await sync.process({ ...delivery, id: "master-retry-2" });
  assert.equal(attempts, 2);
  assert.equal(clients.projectComments.find(comment => comment.id === "provider-mapping").is_deleted, true);
  assert.equal(providerRequests.filter(name=>name==="calendar.listDelta").length,2);
  assert.equal(providerRequests.filter(name=>name==="todoist.deleteTask").length,2);
  assert.equal(providerRequests.filter(name=>name==="todoist.deleteComment").length,1,
    "the provider mapping remains available after the failed purge and is retired once after retry succeeds");
});

function nativeOutstandingFixture({ legacy = false, todoistOrigin = false, sharedOverride = {}, scenario, watermark } = {}) {
  const previous = scenario?.previous || { ...instance("previous", "2026-01-01", "2026-01-02"), etag: "previous-1" };
  const next = scenario?.next || { ...instance("outstanding", "2026-01-02", "2026-01-03"), etag: "outstanding-1" };
  const link = linkFor(previous, todoistOrigin ? {
    seriesId: "task-current", eventId: MASTER, owner: "todoist",
  } : {});
  const projectId = profiles[PROFILE].todoistProjectId;
  const calendarId = profiles[PROFILE].calendarId;
  const master = {
    ...masterEvent(), etag: "master-1", updated: "2026-01-01T00:00:00Z",
    start: scenario?.masterStart || previous.start, end: scenario?.masterEnd || previous.end,
    recurrence: scenario?.recurrence || ["RRULE:FREQ=DAILY"],
    extendedProperties: { shared: {
      syncSchemaVersion: "2", syncProfile: PROFILE, syncCalendarId: calendarId,
      syncEventId: MASTER, syncMasterEventId: MASTER, syncSeriesId: link.seriesId,
      taskId: link.taskId, syncTaskId: link.taskId,
      ...sharedOverride,
    } },
  };
  const oldTask = { id: link.taskId, project_id: projectId, content: previous.summary, description: "",
    due: { ...(previous.start.dateTime ? { datetime: previous.start.dateTime, timezone: "Europe/London" } : { date: previous.start.date }),
      string: scenario?.dueString || "every day", is_recurring: true } };
  const originalMapping = { ...mappingFromLink(link), projectId, calendarId, mappingRevision: 1,
    syncBaseline: providerSyncBaseline(oldTask, previous, master) };
  const state = new FakeState(link);
  const clients = fakeClients(state, [previous, next], link, master, oldTask.due.string, [{
    id: "provider-mapping", project_id: projectId,
    content: serializeMappingComment(originalMapping, projectId),
  }]);
  clients.tasks.set(link.taskId, { ...oldTask, due: { ...oldTask.due,
    ...(scenario?.liveDue ? { datetime: scenario.liveDue } : next.start.dateTime
      ? { datetime: next.start.dateTime } : { date: next.start.date }) } });
  if (scenario) {
    // The effective-date inventory must not pretend the moved December event
    // still occupies 25 Dec, or return January from a two-day December query.
    const inventory = [previous, next, ...(scenario.following ? [scenario.following] : [])];
    clients.calendar.listInstancesInWindow = async (id, start, end) => {
      assert.equal(id, MASTER);
      const instant = value => Date.parse(value.dateTime || `${value.date}T00:00:00Z`);
      return inventory.filter(event => instant(event.start) < Date.parse(end)
        && instant(event.end) > Date.parse(start)).map(event => structuredClone(event));
    };
  }
  let calendarWrites = 0;
  clients.calendar.ensureTaskCorrelation = async (id, taskId, expectedTaskId, mapping, expectedEtag) => {
    assert.equal(id, MASTER);
    assert.equal(taskId, link.taskId);
    assert.equal(expectedTaskId, link.taskId);
    if (clients.failures.masterRace) master.etag = "raced-etag";
    if (expectedEtag && master.etag !== expectedEtag) throw Object.assign(new Error("master version changed"), { status: 412 });
    const shared = master.extendedProperties.shared;
    if (shared.syncTaskId !== mapping.taskId || shared.syncMasterEventId !== mapping.masterEventId) {
      calendarWrites += 1;
      Object.assign(shared, { syncTaskId: mapping.taskId, syncMasterEventId: mapping.masterEventId });
      master.etag = "master-" + (calendarWrites + 1);
      master.updated = "2026-01-02T00:00:00Z";
    }
    return structuredClone(master);
  };
  const sync = new Synchronizer(state, undefined, async () => clients);
  const readMapping = () => mappingFromProjectMappingComment(parseMappingComment(clients.projectComments[0]));
  return { sync, state, clients, master, previous, next, readMapping, calendarWrites: () => calendarWrites };
}

for (const todoistOrigin of [false, true]) {
  test(`native Todoist advancement leaves Calendar schedule and series correlation untouched (Todoist origin: ${todoistOrigin})`, async () => {
    const f = nativeOutstandingFixture({ todoistOrigin });
    const beforeMaster = structuredClone(f.master);
    const beforeMapping = structuredClone(f.readMapping());
    const beforeComment = structuredClone(f.clients.projectComments[0]);
    const result = await f.sync.reconcile(PROFILE);
    assert.equal(result.converged, 1, JSON.stringify({ result, audits: f.state.audits }));
    assert.deepEqual(f.master, beforeMaster);
    assert.deepEqual(f.readMapping(), beforeMapping);
    assert.deepEqual(f.clients.projectComments[0], beforeComment);
    assert.equal(f.calendarWrites(), 0);
    assert.equal(f.clients.calendarUpserts.length, 0);
    assert.equal(f.clients.todoistUpserts.length, 0);
    assert.equal(f.clients.recurringUpdates.length, 0);
    assert.equal(f.state.completedProjections.length, 0);
    assert.equal((await f.sync.reconcile(PROFILE)).converged, 1);
  });
}

test("native advancement with a missing baseline remains local and does not rewrite either provider link", async () => {
  const f = nativeOutstandingFixture();
  const beforeMaster = structuredClone(f.master);
  const beforeMapping = { ...f.readMapping(), syncBaseline: undefined };
  delete beforeMapping.syncBaseline;
  f.clients.projectComments[0].content = serializeMappingComment(beforeMapping, profiles[PROFILE].todoistProjectId);
  const beforeComment = structuredClone(f.clients.projectComments[0]);
  const result = await f.sync.reconcile(PROFILE);
  assert.equal(result.converged, 1);
  assert.deepEqual(f.master, beforeMaster);
  assert.deepEqual(f.readMapping(), beforeMapping);
  assert.deepEqual(f.clients.projectComments[0], beforeComment);
  assert.equal(f.clients.recurringUpdates.length, 0);
  assert.equal(f.clients.calendarUpserts.length, 0);
});

test("an exactly linked completed Todoist task is excluded from Calendar recurrence recovery", async () => {
  const f = nativeOutstandingFixture();
  const task = f.clients.tasks.get("task-current");
  task.is_completed = true;
  task.completed_at = "2026-01-02T10:00:00Z";
  const beforeTask = structuredClone(task);
  const beforeMaster = structuredClone(f.master);
  const beforeMapping = structuredClone(f.readMapping());

  const result = await f.sync.reconcile(PROFILE);

  assert.equal(result.total, 1);
  assert.equal(result.excluded, 1);
  assert.equal(result.stale, 0);
  assert.deepEqual(f.clients.tasks.get(task.id), beforeTask);
  assert.deepEqual(f.master, beforeMaster);
  assert.deepEqual(f.readMapping(), beforeMapping);
  assert.equal(f.clients.todoistUpserts.length, 0);
  assert.equal(f.clients.calendarUpserts.length, 0);
  assert.equal(f.clients.recurringUpdates.length, 0);
});

test("two native Todoist completions keep the task and provider correlation stable across ordinary reconciliation", async () => {
  const following = { ...instance("following", "2026-01-03", "2026-01-04"), etag: "following-1" };
  const f = nativeOutstandingFixture({ todoistOrigin: true, scenario: {
    liveDue: "2026-01-01", following,
  } });
  const beforeMaster = structuredClone(f.master);
  const beforeMapping = structuredClone(f.readMapping());
  const beforeComment = structuredClone(f.clients.projectComments[0]);
  const task = f.clients.tasks.get("task-current");
  for (const due of ["2026-01-02", "2026-01-03"]) {
    task.due = { ...task.due, date: due };
    task.updated_at = `${due}T00:00:00Z`;
    assert.equal((await f.sync.reconcile(PROFILE)).converged, 1);
    assert.deepEqual(f.master, beforeMaster);
    assert.deepEqual(f.readMapping(), beforeMapping);
    assert.deepEqual(f.clients.projectComments[0], beforeComment);
    assert.equal(f.clients.calendarUpserts.length, 0);
    assert.equal(f.clients.recurringUpdates.length, 0);
  }
  assert.equal(f.clients.tasks.size, 1);
  assert.equal(task.id, "task-current");
  assert.equal(task.due.date, "2026-01-03");
});

test("Todoist completion and uncompletion deliveries stay local; ordinary reconciliation does not mirror progress", async () => {
  const f = nativeOutstandingFixture({ todoistOrigin: true });
  const task = f.clients.tasks.get("task-current");
  const beforeMaster = structuredClone(f.master);
  const beforeMapping = structuredClone(f.readMapping());
  for (const eventName of ["item:completed", "item:uncompleted"]) {
    await f.sync.process({
      id: `local-${eventName}`,
      kind: "todoist",
      profile: PROFILE,
      mode: "aws",
      receivedAt: "2026-01-02T12:00:00Z",
      headers: {},
      body: JSON.stringify({ event_name: eventName, event_data: task }),
    });
  }
  task.is_completed = true;
  await f.sync.process({
    id: "completion-hidden-in-update-readback",
    kind: "todoist",
    profile: PROFILE,
    mode: "aws",
    receivedAt: "2026-01-02T12:00:01Z",
    headers: {},
    body: JSON.stringify({ event_name: "item:updated", event_data: { ...task, is_completed: false } }),
  });
  task.is_completed = false;
  assert.equal(f.clients.calendarUpserts.length, 0);
  assert.equal(f.clients.calendarDeletes.length, 0);
  assert.equal(f.clients.todoistUpserts.length, 0);
  assert.equal(f.state.completedProjections.length, 0, "no completion watermark or projection history is written");
  assert.equal(f.readMapping().activeInstanceId, undefined);
  assert.equal(f.readMapping().eventId, MASTER);
  assert.deepEqual(f.master, beforeMaster, "completion webhooks do not change Calendar schedule or metadata");

  const result = await f.sync.reconcile(PROFILE);
  assert.equal(result.converged, 1);
  assert.equal(f.readMapping().activeInstanceId, undefined);
  assert.equal(f.readMapping().eventId, MASTER);
  assert.deepEqual(f.master, beforeMaster);
  assert.equal(f.state.completedProjections.length, 0);
  assert.equal((await f.sync.reconcile(PROFILE)).converged, 1);
});

// Regression from P&S Monthly Team Brief (work profile, anonymised fixture):
// fourth Friday at noon; Christmas occurrence moved a week earlier.
// No item:completed or item:uncompleted delivery is sent to Synchronizer.
// The observed native due is simulated, not a claim about live Todoist's parser
// or completion behaviour for this exact recurrence.
const christmasOriginal = "2026-12-25T12:00:00Z";
const christmasMoved = "2026-12-18T12:00:00Z";
const januaryNext = "2027-01-22T12:00:00Z";

function christmasExceptionFixture(liveDue) {
  const previous = {
    ...instance("december-exception", christmasMoved, "2026-12-18T13:00:00Z"),
    originalStartTime: { dateTime: christmasOriginal, timeZone: "Europe/London" },
    etag: "december-1",
  };
  const next = {
    ...instance("january-regular", januaryNext, "2027-01-22T13:00:00Z"),
    etag: "january-1",
  };
  return nativeOutstandingFixture({ scenario: {
    previous, next, liveDue,
    masterStart: { dateTime: "2026-11-27T12:00:00Z", timeZone: "Europe/London" },
    masterEnd: { dateTime: "2026-11-27T13:00:00Z", timeZone: "Europe/London" },
    recurrence: ["RRULE:FREQ=MONTHLY;BYDAY=4FR"],
    dueString: "every 4th Friday at 12:00",
  } });
}

function assertChristmasSchedulePreserved(f, before, expectedDue) {
  const task = f.clients.tasks.get("task-current");
  assert.equal(f.clients.tasks.size, 1, "exactly one outstanding Todoist task");
  assert.equal(task.id, "task-current");
  assert.equal(task.due.is_recurring, true);
  assert.equal(task.due.string, before.dueString);
  assert.equal(Date.parse(task.due.datetime), Date.parse(expectedDue));
  const withoutProgress = value => {
    const copy = structuredClone(value);
    for (const key of ["activeInstanceId", "originalStart", "activeEffectiveStart",
      "calendarProgressVersion", "completedThroughOriginalStart", "syncActiveInstanceId",
      "syncOriginalStart", "syncActiveEffectiveStart", "syncProgressVersion", "syncCompletedThrough"]) delete copy[key];
    return copy;
  };
  const mapping = f.readMapping();
  assert.equal(mapping.taskId, before.mapping.taskId);
  assert.equal(mapping.masterEventId, before.mapping.masterEventId);
  assert.equal(mapping.eventId, before.mapping.masterEventId);
  assert.equal(mapping.activeInstanceId, undefined);
  assert.equal(mapping.completedThroughOriginalStart, undefined);
  assert.deepEqual(withoutProgress(f.master.extendedProperties.shared), withoutProgress(before.shared),
    "obsolete Calendar progress fields are retired without writing occurrence progress");
  assert.equal(f.state.completedProjections.length, 0, "no synthetic completion history");
  assert.deepEqual({start:f.master.start, end:f.master.end, recurrence:f.master.recurrence}, before.master);
  assert.deepEqual(f.previous, before.previous);
  assert.deepEqual(f.next, before.next);
  assert.equal(f.clients.calendarUpserts.length, 0, "never rewrite Calendar scheduling");
  assert.equal(f.clients.calendarDeletes.length, 0);
  assert.equal(f.clients.todoistUpserts.length, 0, "do not recreate or flatten recurring task");
  assert.equal(f.clients.todoistDeletes.length, 0);
}

function christmasScheduleBefore(f) {
  return structuredClone({
    master: { start: f.master.start, end: f.master.end, recurrence: f.master.recurrence },
    mapping: f.readMapping(), shared: f.master.extendedProperties.shared,
    previous: f.previous, next: f.next,
    dueString: f.clients.tasks.get("task-current").due.string,
  });
}

test("unsupported Christmas recurrence preserves its current moved occurrence without blocking", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-19T10:00:00Z") });
  const f = christmasExceptionFixture(christmasMoved);
  const before = christmasScheduleBefore(f);
  const result = await f.sync.reconcile(PROFILE);
  assertChristmasSchedulePreserved(f, before, christmasMoved);
  assert.equal(f.clients.recurringUpdates.length, 0, "no premature advance based on wall-clock time");
  assert.equal(f.calendarWrites(), 0);
  assert.equal(result.unsupported, 1);
  assert.equal(f.state.audits.some(entry => entry.action === "todoist_recurrence_unsupported_rule"
    && entry.detail.nonBlocking), true);
});

test("Christmas moved exception: ordinary reconciliation corrects only the exact phantom Todoist due", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-19T10:00:00Z") });
  const f = christmasExceptionFixture(christmasOriginal);
  const before = christmasScheduleBefore(f);
  const result = await f.sync.reconcile(PROFILE);
  assertChristmasSchedulePreserved(f, before, januaryNext);
  assert.equal(result.repaired, 1);
  assert.equal(f.clients.recurringUpdates.length, 1, "repair only the same task's outstanding due");
  const writes = f.calendarWrites();
  const second = await f.sync.reconcile(PROFILE);
  assert.equal(second.converged, 1);
  assertChristmasSchedulePreserved(f, before, januaryNext);
  assert.equal(f.clients.recurringUpdates.length, 1, "idempotent: no duplicate advancement");
  assert.equal(f.calendarWrites(), writes);
});

test("four-week Calendar cadence repairs an exact linked Todoist due that drifted off phase", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-15T10:00:00Z") });
  const previous = { ...instance("asops-previous", "2026-12-11T10:00:00Z", "2026-12-11T11:00:00Z"),
    originalStartTime: { dateTime: "2026-12-03T10:00:00Z", timeZone: "Europe/London" }, etag: "asops-prev" };
  const next = { ...instance("asops-next", "2026-12-31T10:00:00Z", "2026-12-31T11:00:00Z"), etag: "asops-next" };
  const following = { ...instance("asops-following", "2027-01-28T10:00:00Z", "2027-01-28T11:00:00Z"), etag: "asops-following" };
  const f = nativeOutstandingFixture({ scenario: {
    previous, next, following,
    liveDue: "2027-01-08T10:00:00Z",
    masterStart: { dateTime: "2026-04-23T09:00:00Z", timeZone: "Europe/London" },
    masterEnd: { dateTime: "2026-04-23T10:00:00Z", timeZone: "Europe/London" },
    recurrence: ["RRULE:FREQ=WEEKLY;INTERVAL=4"],
    dueString: "every 4 weeks at 10am",
  } });
  const before = structuredClone(f.master);
  const mappingBefore = structuredClone(f.readMapping());
  const commentBefore = structuredClone(f.clients.projectComments[0]);
  const result = await f.sync.reconcile(PROFILE);
  assert.equal(result.repaired, 1, JSON.stringify({ result, audits: f.state.audits }));
  assert.equal(f.clients.tasks.get("task-current").due.datetime, "2026-12-31T10:00:00Z");
  assert.equal(f.clients.tasks.get("task-current").due.string, "every 4 weeks at 10am");
  assert.equal(f.clients.tasks.get("task-current").due.is_recurring, true);
  assert.deepEqual(f.master, before, "Calendar master and its cadence remain unchanged");
  assert.deepEqual(f.previous, previous);
  assert.deepEqual(f.next, next);
  assert.deepEqual(f.readMapping(), mappingBefore, "repair does not persist completion or active-instance progress");
  assert.deepEqual(f.clients.projectComments[0], commentBefore, "provider mapping baseline stays unchanged");
  assert.equal(f.clients.recurringUpdates.length, 1);
  const second = await f.sync.reconcile(PROFILE);
  assert.equal(second.converged, 1);
  assert.equal(f.clients.recurringUpdates.length, 1, "repeat reconciliation is a no-op");
  assert.deepEqual(f.master, before);
});

test("off-phase due without exact native-interval evidence is preserved", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-15T10:00:00Z") });
  const previous = { ...instance("asops-previous", "2026-12-11T10:00:00Z", "2026-12-11T11:00:00Z"),
    originalStartTime: { dateTime: "2026-12-03T10:00:00Z", timeZone: "Europe/London" }, etag: "asops-prev" };
  const next = { ...instance("asops-next", "2026-12-31T10:00:00Z", "2026-12-31T11:00:00Z"), etag: "asops-next" };
  const following = { ...instance("asops-following", "2027-01-28T10:00:00Z", "2027-01-28T11:00:00Z"), etag: "asops-following" };
  const f = nativeOutstandingFixture({ scenario: {
    previous, next, following,
    liveDue: "2027-01-09T10:00:00Z",
    masterStart: { dateTime: "2026-04-23T09:00:00Z", timeZone: "Europe/London" },
    masterEnd: { dateTime: "2026-04-23T10:00:00Z", timeZone: "Europe/London" },
    recurrence: ["RRULE:FREQ=WEEKLY;INTERVAL=4"],
    dueString: "every 4 weeks at 10am",
  } });
  const beforeMaster = structuredClone(f.master);
  const beforeMapping = structuredClone(f.readMapping());
  const result = await f.sync.reconcile(PROFILE);
  assert.equal(result.repaired, 0);
  assert.equal(result.unverified, 1);
  assert.equal(f.clients.tasks.get("task-current").due.datetime, "2027-01-09T10:00:00Z");
  assert.equal(f.clients.recurringUpdates.length, 0);
  assert.deepEqual(f.master, beforeMaster);
  assert.deepEqual(f.readMapping(), beforeMapping);
});

test("Christmas exception: if Todoist already advances to 22 Jan, leave stable correlation untouched", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-19T10:00:00Z") });
  const f = christmasExceptionFixture(januaryNext);
  const before = christmasScheduleBefore(f);
  const result = await f.sync.reconcile(PROFILE);
  assertChristmasSchedulePreserved(f, before, januaryNext);
  assert.equal(result.converged, 1);
  assert.equal(f.clients.recurringUpdates.length, 0, "native due already correct");
  assert.equal((await f.sync.reconcile(PROFILE)).converged, 1);
  assertChristmasSchedulePreserved(f, before, januaryNext);
});

test("mapped outstanding selector preserves overdue native due but rejects unproven historical occurrences", () => {
  const old = instance("overdue", "2026-12-01", "2026-12-02");
  const next = instance("future", "2026-12-08", "2026-12-09");
  const master = { ...masterEvent(), iCalUID: SERIES, recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=TU"],
    extendedProperties: { shared: { taskId: "task-current" } } };
  const mapping = { ...mappingFromLink(linkFor(old, { calendarProgressVersion: 1 })),
    projectId: profiles[PROFILE].todoistProjectId, calendarId: profiles[PROFILE].calendarId };
  const task = { id: mapping.taskId, project_id: mapping.projectId,
    due: { date: "2026-12-01", string: "every Tuesday", is_recurring: true } };
  const choose = (events = [old, next], candidate = task, link = mapping, series = master) =>
    selectMappedOutstandingOccurrence(events, candidate, link, series, PROFILE);
  assert.equal(choose()?.id, old.id);
  assert.equal(choose([next]), undefined);
  assert.equal(choose([old, { ...old, id: "duplicate" }]), undefined);
  assert.equal(choose([{ ...old, status: "cancelled" }, next]), undefined);
  assert.equal(choose([old, next], { ...task, is_completed: true }), undefined);
  assert.equal(choose([old, next], { ...task, due: { ...task.due, date: "2026-12-08" } })?.id, next.id);
  assert.equal(choose([old, next], { ...task, due: { ...task.due, is_recurring: false } }), undefined);
  assert.equal(choose([old, next], task, { ...mapping, completedThroughOriginalStart: "2026-12-01" })?.id, old.id,
    "legacy completion metadata does not override Todoist's live due");
  assert.equal(choose([old, next], task, { ...mapping, activeInstanceId: next.id })?.id, old.id,
    "legacy occurrence metadata does not override Todoist's live due");
  assert.equal(choose([old, next], task, { ...mapping, calendarId: "wrong-calendar" }), undefined);
  assert.equal(choose([old, next], task, mapping, { ...master,
    extendedProperties: { shared: { taskId: "other-task" } } }), undefined);
});

test("Portuguese class regression: completed nonrecurring legacy mirror cannot reclaim a live recurring occurrence", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-02T10:20:29Z") });
  const state = new FakeState();
  const projectId = profiles[PROFILE].todoistProjectId;
  const currentTaskId = "current-recurring-task", historicalTaskId = "completed-one-off";
  const shared = { taskId: currentTaskId, syncTaskId: currentTaskId, syncProfile: PROFILE,
    syncCalendarId: profiles[PROFILE].calendarId, syncMasterEventId: MASTER, syncSeriesId: SERIES };
  const moved = { ...instance("historical-moved", "2026-04-29T09:30:00Z", "2026-04-29T10:30:00Z"),
    originalStartTime: { dateTime: "2026-04-23T09:00:00Z", timeZone: "Europe/London" },
    extendedProperties: { shared: { ...shared } } };
  const master = { ...masterEvent(), start: { dateTime: "2026-04-23T09:00:00Z" },
    end: { dateTime: "2026-04-23T10:00:00Z" }, recurrence: ["RRULE:FREQ=WEEKLY;INTERVAL=4"],
    extendedProperties: { shared: { ...shared } } };
  const legacyMapping = { profile: PROFILE, projectId, eventId: moved.id, taskId: historicalTaskId,
    updatedAt: "2026-04-29T12:00:00Z" };
  const comment = { id: "old-completed-mapping", project_id: projectId, content: serializeMappingComment(legacyMapping, projectId) };
  const clients = fakeClients(state, [moved], undefined, undefined, undefined, [comment]);
  const historical = { id: historicalTaskId, project_id: projectId, content: moved.summary, description: "",
    due: { datetime: moved.start.dateTime, timezone: "Europe/London", is_recurring: false },
    is_completed: true, completed_at: "2026-04-29T12:00:00Z" };
  const current = { id: currentTaskId, project_id: projectId, content: moved.summary, description: "",
    due: { datetime: "2026-12-03T10:00:00Z", timezone: "Europe/London", is_recurring: true, string: "every 4 weeks at 10am" } };
  clients.tasks.set(historical.id, historical);
  clients.tasks.set(current.id, current);
  const delta = { ...moved, extendedProperties: { shared: { taskId: historicalTaskId } } };
  clients.calendar.listDelta = async () => ({ items: [structuredClone(delta)], nextSyncToken: "next" });
  const ordinaryGet = clients.todoist.getTask.bind(clients.todoist);
  clients.todoist.getTask = async id => {
    if (id === historicalTaskId) throw Object.assign(new Error("completed tasks are not active"), { status: 404 });
    return ordinaryGet(id);
  };
  clients.todoist.findCompletedTaskById = async (id, date) => {
    assert.equal(id, historicalTaskId); assert.equal(date, legacyMapping.updatedAt);
    return structuredClone(historical);
  };
  clients.calendar.getEvent = async id => structuredClone(id === MASTER ? master : moved);
  for (const [provider, names] of [[clients.calendar, ["ensureTaskCorrelation", "upsertEvent", "deleteEvent"]],
    [clients.todoist, ["upsertTask", "updateRecurringOccurrence", "upsertProjectComment", "deleteComment", "deleteTask"]]]) {
    for (const name of names) provider[name] = async () => { throw new Error("unexpected provider write: " + name); };
  }
  const sync = new Synchronizer(state, undefined, async () => clients);
  const before = structuredClone({ master, moved, historical, current, comments: clients.projectComments });
  for (const suffix of ["first", "retry"]) {
    await sync.process({ id: "historical-delta-" + suffix, kind: "calendar", profile: PROFILE, mode: "aws",
      receivedAt: "2026-12-02T10:20:29Z", headers: {}, body: "" });
  }
  assert.equal(state.audits.filter(x => x.action === "calendar_legacy_completed_occurrence_retained").length, 2);
  assert.equal(state.operations.length, 0);
  assert.deepEqual({ master, moved, historical: clients.tasks.get(historical.id), current: clients.tasks.get(current.id),
    comments: clients.projectComments }, before);
});

test("missing-comment recovery never advances an overdue outstanding occurrence or chooses metadata authority", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-02T10:00:00Z") });
  const profile = PROFILE, projectId = profiles[profile].todoistProjectId;
  const task = { id: "outstanding-task", project_id: projectId, content: "Recurring reminder", description: "",
    due: { date: "2026-12-01", is_recurring: true, string: "every Tuesday" } };
  const shared = { taskId: task.id, syncTaskId: task.id, syncProfile: profile,
    syncCalendarId: profiles[profile].calendarId, syncMasterEventId: MASTER, syncSeriesId: task.id,
    syncProgressVersion: "1" };
  const master = { ...masterEvent(), etag: "master-1", start: { date: "2026-09-01" }, end: { date: "2026-09-02" },
    recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=TU"], extendedProperties: { shared } };
  const overdue = { ...instance("overdue", "2026-12-01", "2026-12-02"), etag: "overdue-1" };
  const future = { ...instance("future", "2026-12-08", "2026-12-09"), etag: "future-1" };
  const delivery = { id: "recovery", kind: "todoist", mode: "aws", profile, receivedAt: new Date().toISOString(), headers: {}, body: "" };
  for (const variant of ["matching", "metadata", "missing-due", "duplicate-due", "master-race", "active-race", "foreign-alias"]) {
    const state = new FakeState();
    const clients = fakeClients(state, [overdue, future], undefined, undefined, undefined);
    const liveTask = { ...structuredClone(task), ...(variant === "metadata" ? { content: "User edited title" } : {}) };
    clients.tasks.set(task.id, liveTask);
    const liveMaster = { ...master, etag: variant === "master-race" ? "master-2" : master.etag };
    clients.calendar.listLinkedEventsByTodoistTaskId = async () => [structuredClone(liveMaster)];
    clients.calendar.getEvent = async id => structuredClone(id === MASTER ? liveMaster : id === overdue.id
      ? { ...overdue, etag: variant === "active-race" ? "overdue-2" : overdue.etag } : future);
    clients.calendar.listInstancesInWindow = async () => variant === "missing-due" ? [future] : variant === "duplicate-due"
      ? [overdue, { ...overdue, id: "duplicate" }, future] : [overdue, future];
    const sync = new Synchronizer(state, undefined, async p => p === profile ? clients : {
      todoist: clients.todoist, calendar: { async listLinkedEventsByTodoistTaskId() { return variant === "foreign-alias" ? [master, future] : []; } },
    });
    const mappings = [];
    sync.persistProviderMapping = async (mapping, _client, guard) => { mappings.push({ mapping, guard }); return mapping; };
    for (const [provider, names] of [[clients.calendar, ["upsertEvent", "deleteEvent"]],
      [clients.todoist, ["upsertTask", "updateRecurringOccurrence", "deleteTask"]]]) {
      for (const name of names) provider[name] = async () => { throw new Error("unexpected provider write: " + name); };
    }
    const outcome = await sync.recoverUnmappedLinkedCalendarSeries(profile, master, liveTask, clients.calendar, clients.todoist, delivery);
    if (variant === "matching") {
      assert.equal(outcome, "repaired", JSON.stringify(state.audits));
      assert.equal(mappings.length, 1);
      assert.equal(mappings[0].mapping.activeInstanceId, overdue.id,
        "the exact occurrence identity is transiently resolved for the guarded repair");
      assert.equal(mappings[0].mapping.calendarProgressVersion, undefined);
      assert.equal(mappings[0].guard.masterEtag, master.etag);
      assert.equal(mappings[0].guard.occurrence.id, overdue.id);
      assert.equal(mappings[0].guard.previous, undefined);
      const providerPayload = JSON.parse(serializeMappingComment(mappings[0].mapping, projectId).split("\n")[1]);
      assert.equal(providerPayload.activeInstanceId, undefined, "the transient pointer is not persisted");
    } else {
      assert.equal(outcome, "blocked", variant);
      assert.equal(mappings.length, 0, variant);
    }
    assert.deepEqual(clients.tasks.get(task.id), liveTask);
  }
});
