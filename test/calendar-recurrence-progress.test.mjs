import assert from "node:assert/strict";
import test from "node:test";
import { profiles } from "../dist/config.js";
import { providerRecurrenceChanges, providerSyncBaseline } from "../dist/provider-sync-baseline.js";
import { mappingFromProjectMappingComment, parseMappingComment, serializeDeletionTombstoneComment, serializeMappingComment } from "../dist/mapping-comments.js";
import { isSafeCalendarDeletionReplay } from "../dist/safe-provider-replay.js";
import {
  Synchronizer,
  selectCalendarRecurrenceInstance,
  selectNativeOutstandingSuccessor,
  selectMappedOutstandingOccurrence,
  suppressedLegacyCalendarRecurrenceCandidate,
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
    activeInstanceId: active.id,
    originalStart: active.originalStartTime.dateTime || active.originalStartTime.date,
    activeEffectiveStart: active.start.dateTime || active.start.date,
    taskId: "task-current",
    eventId: active.id,
    updatedAt: "2026-09-16T00:00:00Z",
    ...overrides,
  };
}

function mappingFromLink(link) {
  return {
    profile: link.profile,
    eventId: link.eventId,
    taskId: link.taskId,
    recurrenceOwner: link.owner,
    seriesId: link.seriesId,
    masterEventId: link.masterEventId,
    activeInstanceId: link.activeInstanceId,
    originalStart: link.originalStart,
    activeEffectiveStart: link.activeEffectiveStart,
    calendarProgressVersion: link.calendarProgressVersion,
    completedThroughOriginalStart: link.completedThroughOriginalStart,
    updatedAt: link.updatedAt,
  };
}

class FakeState {
  async syncBlocked() { return false; }
  async getMappingByTaskAnyProfile(taskId) { return this.mappingsByTask.get(taskId); }
  constructor(link) {
    this.audits = [];
    this.operations = [];
    this.links = link ? [structuredClone(link)] : [];
    this.completedProjections = [];
    this.mappingsByTask = new Map();
    this.mappingsByEvent = new Map();
    if (link) this.storeMapping(mappingFromLink(link));
  }

  storeMapping(mapping) {
    this.mappingsByTask.set(mapping.taskId, structuredClone(mapping));
    this.mappingsByEvent.set(mapping.eventId, structuredClone(mapping));
  }

  async getSyncToken() { return "sync-token"; }
  async putSyncToken() {}
  async deleteSyncToken() {}
  async getRecurrenceLink(profile, seriesId) { return this.links.find((link) => link.profile === profile && link.seriesId === seriesId); }
  async listRecurrenceLinks(profile) { return this.links.filter((link) => link.profile === profile).map((link) => structuredClone(link)); }
  async putRecurrenceLink(link) {
    this.operations.push({ action: "put-link", link: structuredClone(link) });
    this.links = this.links.filter((item) => !(item.profile === link.profile && item.seriesId === link.seriesId));
    this.links.push(structuredClone(link));
  }
  async updateCalendarOwnedMetadataIfUnchanged(previous, link, mapping) {
    const current = this.mappingsByTask.get(previous.taskId);
    const currentLink = this.links.find(item => item.profile === previous.profile && item.seriesId === previous.seriesId);
    if (!current || !currentLink || current.updatedAt !== previous.updatedAt
      || current.eventId !== previous.eventId || currentLink.updatedAt !== link.updatedAt
      || currentLink.eventId !== previous.eventId) return false;
    this.storeMapping(mapping);
    this.links = this.links.filter(item => !(item.profile === link.profile && item.seriesId === link.seriesId));
    this.links.push({ ...structuredClone(link), syncedTitle: mapping.syncedTitle,
      syncedDescription: mapping.syncedDescription, metadataBaseline: mapping.metadataBaseline, updatedAt: mapping.updatedAt });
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
    this.links.push(structuredClone(link));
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
      masterEventId: mapping.masterEventId, activeInstanceId: mapping.activeInstanceId,
      originalStart: mapping.originalStart, activeEffectiveStart: mapping.activeEffectiveStart,
      calendarProgressVersion: mapping.calendarProgressVersion,
      completedThroughOriginalStart: mapping.completedThroughOriginalStart,
      calendarNativeRecurring: mapping.calendarNativeRecurring,
      syncedTitle: mapping.syncedTitle, syncedDescription: mapping.syncedDescription, metadataBaseline: mapping.metadataBaseline,
      taskId: mapping.taskId, eventId: mapping.eventId, updatedAt: mapping.updatedAt,
    };
    state.putRecurrenceLink(link);
    if (previous && previous.activeInstanceId !== mapping.activeInstanceId && mapping.completedThroughOriginalStart)
      state.operations.push({ action: "advance-mapping", link: structuredClone(link) });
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
    const active = instances.find((item) => item.id === link.activeInstanceId);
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

function completedDelivery(id, taskId, occurrence, receivedAt) {
  return {
    id,
    kind: "todoist",
    profile: PROFILE,
    mode: "aws",
    receivedAt,
    headers: {},
    body: JSON.stringify({
      event_name: "item:completed",
      event_data: {
        id: taskId,
        content: occurrence.summary,
        description: "",
        due: occurrence.start.date ? { date: occurrence.start.date } : { datetime: occurrence.start.dateTime },
        is_completed: true,
      },
    }),
  };
}

test("legacy Calendar recurrence keeps a live mapped occurrence and exposes the suppressed earlier candidate", () => {
  const earlier = instance("day-17", "2099-09-17", "2099-09-18");
  const current = instance("day-18", "2099-09-18", "2099-09-19");
  const link = linkFor(current);
  assert.equal(selectCalendarRecurrenceInstance([earlier, current], link, Date.parse("2099-09-16T00:00:00Z"), "Europe/London")?.id, "day-18");
  assert.equal(suppressedLegacyCalendarRecurrenceCandidate([earlier, current], link, Date.parse("2099-09-16T00:00:00Z"), "Europe/London")?.id, "day-17");
});

test("progress-aware Calendar recurrence re-anchors to the earliest uncompleted occurrence", () => {
  const earlier = instance("day-17", "2099-09-17", "2099-09-18");
  const current = instance("day-18", "2099-09-18", "2099-09-19");
  const link = linkFor(current, { calendarProgressVersion: 1 });
  assert.equal(selectCalendarRecurrenceInstance([current, earlier], link, Date.parse("2099-09-16T00:00:00Z"), "Europe/London")?.id, "day-17");
  assert.equal(suppressedLegacyCalendarRecurrenceCandidate([earlier, current], link, Date.parse("2099-09-16T00:00:00Z"), "Europe/London"), undefined);
});

test("progress watermark permanently consumes occurrences at or before the completed logical start", () => {
  const completed = instance("completed", "2099-09-17", "2099-09-18");
  const successor = instance("successor", "2099-09-18", "2099-09-19");
  const link = linkFor(successor, { calendarProgressVersion: 1, completedThroughOriginalStart: "2099-09-17" });
  assert.equal(selectCalendarRecurrenceInstance([completed, successor], link, Date.parse("2099-09-16T00:00:00Z"), "Europe/London")?.id, "successor");
});

test("timed completion boundaries compare logical instants across offsets", () => {
  const sameInstant = instance("same", "2099-09-17T08:00:00Z", "2099-09-17T09:00:00Z");
  const later = instance("later", "2099-09-17T08:30:00Z", "2099-09-17T09:30:00Z");
  const link = linkFor(later, { calendarProgressVersion: 1, completedThroughOriginalStart: "2099-09-17T09:00:00+01:00" });
  assert.equal(selectCalendarRecurrenceInstance([sameInstant, later], link, Date.parse("2099-09-16T00:00:00Z"))?.id, "later");
});

test("all-day selection uses Calendar local date at near-midnight UTC boundaries", () => {
  const occurrence = instance("berlin-day", "2026-11-03", "2026-11-04");
  const now = Date.parse("2026-11-03T23:30:00Z"); // already Nov 4 in Europe/Berlin
  assert.equal(selectCalendarRecurrenceInstance([occurrence], undefined, now, "Europe/Berlin"), undefined);
  assert.equal(selectCalendarRecurrenceInstance([occurrence], undefined, now, "UTC")?.id, "berlin-day");
  assert.throws(() => selectCalendarRecurrenceInstance([occurrence], undefined, now), /Calendar timezone is required/);
});

for (const failure of ["calendarTimezone", "todoistTimeZone"]) {
  test(`Calendar recurrence reconcile fails closed on all-day ${failure} uncertainty`, async () => {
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
    assert.equal(state.mappingsByTask.get(link.taskId).activeInstanceId, expired.id);
    assert.equal(state.mappingsByEvent.get(expired.id)?.taskId, link.taskId);
    assert.ok(state.audits.some((entry) => entry.action === (failure === "calendarTimezone"
      ? "calendar_recurrence_calendar_timezone_unverified" : "calendar_recurrence_todoist_timezone_mismatch")));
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
    assert.equal(state.mappingsByTask.get(link.taskId).activeInstanceId, current.id);
    assert.equal(state.mappingsByEvent.get(current.id)?.taskId, link.taskId);
    assert.ok(state.audits.some((entry) => entry.action === (failure === "calendarTimezone"
      ? "calendar_recurrence_calendar_timezone_unverified" : "calendar_recurrence_todoist_timezone_mismatch")));
  });
}

test("unsupported finite daily re-anchor preserves its existing mirror", async () => {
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
  assert.equal(state.mappingsByTask.get(link.taskId).activeInstanceId, current.id);
  assert.equal(state.mappingsByTask.get(link.taskId).calendarProgressVersion, 1);
  assert.ok(state.audits.some((entry) => entry.action === "calendar_recurrence_todoist_rule_unsupported"));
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
  assert.ok(state.audits.some((entry) => entry.action === "calendar_cross_profile_copy_ignored"
    && entry.detail.toProfile === "home"));
});

test("legacy Calendar master re-anchor remains pinned and emits the dedicated suppression audit", async () => {
  const earlier = instance("day-17", "2099-09-17", "2099-09-18");
  const current = instance("day-18", "2099-09-18", "2099-09-19");
  const link = linkFor(current);
  const state = new FakeState(link);
  const clients = fakeClients(state, [earlier, current], link, masterEvent());
  const sync = new Synchronizer(state, undefined, async () => clients);

  await sync.process({
    id: "legacy-reanchor",
    kind: "calendar",
    profile: PROFILE,
    mode: "aws",
    receivedAt: "2099-09-16T10:00:00Z",
    headers: {},
    body: "",
  });

  assert.deepEqual(clients.todoistDeletes, []);
  assert.deepEqual(clients.todoistUpserts, []);
  const audit = state.audits.find((entry) => entry.action === "calendar_recurrence_backward_shift_suppressed_legacy_state");
  assert.ok(audit);
  assert.equal(audit.detail.currentInstanceId, "day-18");
  assert.equal(audit.detail.candidateInstanceId, "day-17");
});

test("unsupported Calendar recurrence completion never creates a flattened successor", async () => {
  const completed = instance("day-17", "2099-09-17", "2099-09-18");
  const successor = instance("day-18", "2099-09-18", "2099-09-19");
  const link = linkFor(completed, {
    calendarProgressVersion: 1,
    completedThroughOriginalStart: "2099-09-16",
  });
  const state = new FakeState(link);
  const clients = fakeClients(state, [completed, successor], link, masterEvent());
  const sync = new Synchronizer(state, undefined, async () => clients);

  await sync.process(completedDelivery("complete-day-17", link.taskId, completed, "2099-09-17T12:00:00Z"));

  assert.deepEqual(clients.todoistUpserts, []);
  assert.deepEqual(clients.recurringUpdates, []);
  assert.equal(state.completedProjections.length, 0);
  assert.ok(state.audits.some((entry) => entry.action === "calendar_recurrence_todoist_rule_unsupported"
    && entry.detail.nonBlocking === true && entry.detail.outcome === "source_left_unchanged"));
});

test("Google WKST weekly recurrence upgrades its exact legacy task in place across mapping retry", async () => {
  const completed = instance("oneoff-day-17", "2099-09-17T14:00:00Z", "2099-09-17T14:15:00Z");
  const successor = instance("oneoff-day-24", "2099-09-24T14:00:00Z", "2099-09-24T14:15:00Z");
  const following = instance("oneoff-day-01", "2099-10-01T14:00:00Z", "2099-10-01T14:15:00Z");
  const link = linkFor(completed, { calendarProgressVersion: 1 });
  const state = new FakeState(link);
  const master = {
    ...masterEvent(),
    start: { dateTime: "2099-09-17T14:00:00Z", timeZone: "Europe/London" },
    end: { dateTime: "2099-09-17T14:15:00Z", timeZone: "Europe/London" },
    recurrence: ["RRULE:FREQ=WEEKLY;WKST=MO;BYDAY=TH"],
  };
  const clients = fakeClients(state, [completed, successor, following], link, master);
  const delivery = completedDelivery("complete-oneoff", link.taskId, completed, "2099-09-17T15:00:00Z");
  clients.failures.mappingUpdate = true;
  const first = new Synchronizer(state, undefined, async () => clients);
  await assert.rejects(first.process(delivery), /injected provider mapping update failure/);
  const upgraded = await clients.todoist.getTask(link.taskId);
  assert.equal(upgraded.id, link.taskId);
  assert.equal(upgraded.due.is_recurring, true);
  assert.equal(upgraded.due.datetime, successor.start.dateTime);
  assert.equal(clients.todoistUpserts.length, 1);
  assert.equal(clients.todoistUpserts[0].id, link.taskId);
  assert.equal(state.completedProjections.some((projection) => projection.eventId === completed.id), false,
    "failed mapping correlation must leave the completion retryable");
  clients.failures.mappingUpdate = false;
  await new Synchronizer(state, undefined, async () => clients).process(delivery);
  assert.equal(clients.todoistUpserts.length, 1, "retry reuses the same already-upgraded task");
  const providerMapping = clients.projectComments
    .map(comment => parseMappingComment(comment))
    .filter(parsed => parsed && !("error" in parsed) && parsed.payload.taskId === link.taskId)
    .map(parsed => parsed.payload)
    .sort((left, right) => (right.mappingRevision || 0) - (left.mappingRevision || 0))[0];
  assert.equal(providerMapping?.eventId, successor.id);
  assert.equal(providerMapping?.activeInstanceId, successor.id);
  assert.equal(state.completedProjections.some((projection) => projection.eventId === completed.id), true);

  await new Synchronizer(state, undefined, async () => clients).process(
    completedDelivery("complete-upgraded-day-24", link.taskId, successor, "2099-09-24T15:00:00Z"),
  );
  const advancedAgain = await clients.todoist.getTask(link.taskId);
  assert.equal(advancedAgain.id, link.taskId);
  assert.equal(advancedAgain.due.datetime, following.start.dateTime);
  assert.equal(clients.todoistUpserts.length, 1, "later completion keeps the original Todoist task ID");
  assert.equal(state.completedProjections.filter((item) => item.taskId === link.taskId).length, 2);
});

test("multiple Calendar-owned completions advance the watermark monotonically and stale completion replays cannot roll it back", async () => {
  const day17 = instance("day-17", "2099-09-17T14:00:00Z", "2099-09-17T14:15:00Z");
  const day24 = instance("day-24", "2099-09-24T14:00:00Z", "2099-09-24T14:15:00Z");
  const oct1 = instance("day-oct-1", "2099-10-01T14:00:00Z", "2099-10-01T14:15:00Z");
  const link = linkFor(day17, { calendarProgressVersion: 1 });
  const state = new FakeState(link);
  const master = {
    ...masterEvent(),
    start: { dateTime: "2099-09-17T14:00:00Z", timeZone: "Europe/London" },
    end: { dateTime: "2099-09-17T14:15:00Z", timeZone: "Europe/London" },
    recurrence: ["RRULE:FREQ=WEEKLY"],
  };
  const clients = fakeClients(state, [day17, day24, oct1], link, master, "every Thursday at 3:00pm starting 17 Sep 2099");
  const sync = new Synchronizer(state, undefined, async () => clients);

  await sync.process(completedDelivery("complete-day-17", link.taskId, day17, "2099-09-17T15:00:00Z"));
  const day18TaskId = link.taskId;
  assert.equal(state.mappingsByTask.get(link.taskId).completedThroughOriginalStart, "2099-09-17T14:00:00Z");
  assert.equal(state.mappingsByTask.get(link.taskId).activeInstanceId, "day-24");

  await sync.process(completedDelivery("complete-day-24", day18TaskId, day24, "2099-09-24T15:00:00Z"));
  assert.equal(state.mappingsByTask.get(link.taskId).completedThroughOriginalStart, "2099-09-24T14:00:00Z");
  assert.equal(state.mappingsByTask.get(link.taskId).activeInstanceId, "day-oct-1");

  await sync.process(completedDelivery("stale-replay-day-17", link.taskId, day17, "2099-09-25T12:00:00Z"));
  assert.equal(state.completedProjections.some((projection) => projection.eventId === day17.id), true);
  assert.equal(state.completedProjections.some((projection) => projection.eventId === day24.id), true);
  assert.equal(state.mappingsByTask.get(link.taskId).completedThroughOriginalStart, "2099-09-24T14:00:00Z");
  assert.equal(state.mappingsByTask.get(link.taskId).activeInstanceId, "day-oct-1");
});

test("Calendar-owned finite weekly completion skips a canceled occurrence and advances the same Todoist task", async () => {
  const scheduled = [4, 11, 18, 25].map((day, index) => instance(
    `nov-${day}`, `2099-11-${String(day).padStart(2, "0")}T14:00:00Z`,
    `2099-11-${String(day).padStart(2, "0")}T14:15:00Z`, index === 1 ? "cancelled" : "confirmed",
  ));
  const master = {
    id: MASTER, status: "confirmed", summary: "Task", description: "", iCalUID: SERIES,
    start: { dateTime: "2099-11-04T14:00:00Z", timeZone: "Europe/London" },
    recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"],
  };
  const current = scheduled[0];
  const recurringString = "every Wednesday at 2:00pm starting 4 Nov 2099 ending 25 Nov 2099";
  const link = linkFor(current, { calendarProgressVersion: 1 });
  const state = new FakeState(link);
  const clients = fakeClients(state, scheduled, link, master, recurringString);
  const sync = new Synchronizer(state, undefined, async () => clients);
  const delivery = completedDelivery("complete-nov-4", link.taskId, current, "2099-11-04T15:00:00Z");
  const parsed = JSON.parse(delivery.body);
  parsed.event_data_extra = { old_item: structuredClone(clients.tasks.get(link.taskId)) };
  delivery.body = JSON.stringify(parsed);

  await sync.process(delivery);

  const task = clients.tasks.get(link.taskId);
  assert.equal(task.id, link.taskId);
  assert.equal(task.due.is_recurring, true);
  assert.equal(task.due.string, recurringString);
  assert.equal(task.due.datetime, "2099-11-18T14:00:00Z");
  assert.deepEqual(clients.recurringUpdates.map((entry) => entry.taskId), [link.taskId]);
  assert.equal(clients.todoistUpserts.length, 0);
  assert.equal(clients.todoistDeletes.length, 0);
  assert.equal(clients.calendarDeletes.length, 0);
  assert.equal(clients.calendarUpserts.length, 0);
  assert.equal(state.mappingsByTask.get(link.taskId).taskId, link.taskId);
  assert.equal(state.mappingsByTask.get(link.taskId).activeInstanceId, "nov-18");
  assert.equal(state.mappingsByTask.get(link.taskId).completedThroughOriginalStart, "2099-11-04T14:00:00Z");

  await sync.process(delivery);
  assert.equal(clients.tasks.get(link.taskId).due.datetime, "2099-11-18T14:00:00Z");
  assert.equal(clients.recurringUpdates.length, 1, "replay must not advance the same task twice");
  assert.equal(clients.calendarUpserts.length, 0, "Calendar series remains untouched on replay");
});

test("native completion never creates a flattened task when Todoist readback has 404", async () => {
  const scheduled = [
    instance("native-current", "2026-11-04", "2026-11-05"),
    instance("native-next", "2026-11-11", "2026-11-12"),
  ];
  const master = { id: MASTER, status: "confirmed", iCalUID: SERIES,
    start: { date: "2026-11-04" }, recurrence: ["RRULE:FREQ=WEEKLY"] };
  const link = linkFor(scheduled[0], { calendarProgressVersion: 1 });
  const state = new FakeState(link);
  const clients = fakeClients(state, scheduled, link, master, "every Wednesday starting 4 Nov 2026");
  clients.todoist.getTask = async () => { throw Object.assign(new Error("no active item"), { status: 404 }); };
  const delivery = completedDelivery("native-readback-404", link.taskId, scheduled[0], "2026-11-04T15:00:00Z");
  const body = JSON.parse(delivery.body);
  body.event_data_extra = { old_item: structuredClone(clients.tasks.get(link.taskId)) };
  delivery.body = JSON.stringify(body);
  await new Synchronizer(state, undefined, async () => clients).process(delivery);
  assert.deepEqual(clients.todoistUpserts, []);
  assert.deepEqual(clients.todoistDeletes, []);
  assert.equal(state.mappingsByTask.get(link.taskId).activeInstanceId, scheduled[0].id);
  assert.equal(state.audits.some((entry) => entry.action === "calendar_recurrence_completed_recurring_readback_missing"), true);
});

test("completion with missing Calendar master never invokes unbounded instance expansion", async () => {
  const scheduled = [instance("missing-master-current", "2026-11-04", "2026-11-05"),
    instance("missing-master-next", "2026-11-11", "2026-11-12")];
  const link = linkFor(scheduled[0], { calendarProgressVersion: 1 });
  const state = new FakeState(link);
  const clients = fakeClients(state, scheduled, link);
  clients.calendar.getEvent = async () => { throw Object.assign(new Error("master gone"), { status: 404 }); };
  clients.calendar.listInstances = async () => { throw new Error("unbounded read must not run"); };
  const delivery = completedDelivery("missing-calendar-master", link.taskId, scheduled[0], "2026-11-04T15:00:00Z");
  await new Synchronizer(state, undefined, async () => clients).process(delivery);
  assert.deepEqual(clients.todoistUpserts, []);
  assert.equal(state.mappingsByTask.get(link.taskId).activeInstanceId, scheduled[0].id);
  assert.equal(state.audits.some((entry) => entry.action === "calendar_recurrence_completed_master_unavailable"), true);
});

test("Calendar-owned all-day weekly completion skips canceled dates and preserves the same Todoist task", async () => {
  const scheduled = [2, 9, 16, 23].map((day, index) => instance(
    `sep-${day}`, `2099-09-${String(day).padStart(2, "0")}`, `2099-09-${String(day + 1).padStart(2, "0")}`,
    index === 1 ? "cancelled" : "confirmed",
  ));
  const master = {
    id: MASTER, status: "confirmed", summary: "Recurring reminder", description: "", iCalUID: SERIES,
    start: { date: "2099-09-02" }, end: { date: "2099-09-03" }, recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"],
  };
  const current = scheduled[0];
  const recurringString = "every Wednesday starting 2 Sep 2099 ending 23 Sep 2099";
  const link = linkFor(current, { calendarProgressVersion: 1 });
  const state = new FakeState(link);
  const clients = fakeClients(state, scheduled, link, master, recurringString);
  const sync = new Synchronizer(state, undefined, async () => clients);
  const delivery = completedDelivery("complete-sep-2", link.taskId, current, "2099-09-02T12:00:00Z");
  const parsed = JSON.parse(delivery.body);
  parsed.event_data_extra = { old_item: structuredClone(clients.tasks.get(link.taskId)) };
  delivery.body = JSON.stringify(parsed);

  await sync.process(delivery);
  const task = clients.tasks.get(link.taskId);
  assert.equal(task.id, link.taskId);
  assert.equal(task.due.date, "2099-09-16");
  assert.equal(task.due.datetime, undefined);
  assert.equal(task.due.string, recurringString);
  assert.equal(state.mappingsByTask.get(link.taskId).activeInstanceId, "sep-16");
  assert.equal(clients.calendarDeletes.length, 0);
  assert.equal(clients.calendarUpserts.length, 0);
});

test("all-day completion timezone mismatch fails closed without Todoist or Calendar writes", async () => {
  const scheduled = [2, 9, 16, 23].map((day, index) => instance(
    `mismatch-${day}`, `2099-09-${String(day).padStart(2, "0")}`, `2099-09-${String(day + 1).padStart(2, "0")}`,
    index === 1 ? "cancelled" : "confirmed",
  ));
  const master = {
    id: MASTER, status: "confirmed", summary: "Recurring reminder", description: "", iCalUID: SERIES,
    start: { date: "2099-09-02" }, end: { date: "2099-09-03" }, recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"],
  };
  const current = scheduled[0];
  const recurrenceString = "every Wednesday starting 2 Sep 2099 ending 23 Sep 2099";
  const link = linkFor(current, { calendarProgressVersion: 1 });
  const state = new FakeState(link);
  const clients = fakeClients(state, scheduled, link, master, recurrenceString);
  clients.failures.todoistTimeZone = "Europe/Berlin";
  const sync = new Synchronizer(state, undefined, async () => clients);
  const delivery = completedDelivery("all-day-zone-mismatch", link.taskId, current, "2099-09-02T12:00:00Z");
  const parsed = JSON.parse(delivery.body);
  parsed.event_data_extra = { old_item: structuredClone(clients.tasks.get(link.taskId)) };
  delivery.body = JSON.stringify(parsed);

  await sync.process(delivery);
  assert.equal(clients.recurringUpdates.length, 0);
  assert.equal(clients.todoistUpserts.length, 0);
  assert.equal(clients.calendarUpserts.length, 0);
  assert.equal(clients.calendarDeletes.length, 0);
  assert.equal(state.mappingsByTask.get(link.taskId).activeInstanceId, current.id);
  assert.equal(clients.tasks.get(link.taskId).due.date, "2099-09-02");
  assert.ok(state.audits.some((entry) => entry.action === "calendar_recurrence_todoist_timezone_mismatch"));
});

test("non-recurring Todoist completion of an all-day Calendar series also requires matching timezones", async () => {
  const scheduled = [2, 9, 16, 23].map((day, index) => instance(
    `all-day-${day}`, `2099-09-${String(day).padStart(2, "0")}`, `2099-09-${String(day + 1).padStart(2, "0")}`,
    index === 1 ? "cancelled" : "confirmed",
  ));
  const completed = scheduled[0];
  const link = linkFor(completed, { calendarProgressVersion: 1 });
  const state = new FakeState(link);
  const master = {
    id: MASTER, status: "confirmed", summary: "Recurring reminder", description: "", iCalUID: SERIES,
    start: { date: "2099-09-02" }, end: { date: "2099-09-03" }, recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"],
  };
  const clients = fakeClients(state, scheduled, link, master);
  clients.failures.todoistTimeZone = "Europe/Berlin";
  const sync = new Synchronizer(state, undefined, async () => clients);

  await sync.process(completedDelivery("complete-all-day-nonrecurring", link.taskId, completed, "2099-09-02T12:00:00Z"));

  assert.equal(clients.todoistUpserts.length, 0);
  assert.equal(clients.recurringUpdates.length, 0);
  assert.equal(clients.calendarUpserts.length, 0);
  assert.equal(state.mappingsByTask.get(link.taskId).activeInstanceId, completed.id);
  assert.ok(state.audits.some((entry) => entry.action === "calendar_recurrence_todoist_timezone_mismatch"));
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
  assert.equal(state.mappingsByTask.get(clients.todoistUpserts[0].id).activeInstanceId, "incremental-2");
});

test("incremental all-day recurrence import fails closed on Todoist timezone mismatch", async () => {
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
  assert.ok(state.audits.some((entry) => entry.action === "calendar_recurrence_todoist_timezone_mismatch"));
});

for (const failurePoint of ["listInstances", "timezone", "update", "advance"]) {
  test(`Calendar-owned completion retries after ${failurePoint} failure without losing its advance`, async () => {
    const scheduled = [4, 11, 18, 25].map((day, index) => instance(
      `retry-nov-${day}`, `2099-11-${String(day).padStart(2, "0")}T14:00:00Z`,
      `2099-11-${String(day).padStart(2, "0")}T14:15:00Z`, index === 1 ? "cancelled" : "confirmed",
    ));
    const master = {
      id: MASTER, status: "confirmed", summary: "Task", description: "", iCalUID: SERIES,
      start: { dateTime: "2099-11-04T14:00:00Z", timeZone: "Europe/London" },
      recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"],
    };
    const current = scheduled[0];
    const recurrenceString = "every Wednesday at 2:00pm starting 4 Nov 2099 ending 25 Nov 2099";
    const link = linkFor(current, { calendarProgressVersion: 1 });
    const state = new FakeState(link);
    const clients = fakeClients(state, scheduled, link, master, recurrenceString);
    const sync = new Synchronizer(state, undefined, async () => clients);
    const delivery = completedDelivery(`retry-${failurePoint}`, link.taskId, current, "2099-11-04T15:00:00Z");
    const parsed = JSON.parse(delivery.body);
    parsed.event_data_extra = { old_item: structuredClone(clients.tasks.get(link.taskId)) };
    delivery.body = JSON.stringify(parsed);
    clients.failures[failurePoint] = true;
    if (failurePoint === "advance") clients.failures.mappingUpdate = true;

    if (failurePoint === "timezone") await sync.process(delivery);
    else await assert.rejects(sync.process(delivery), /injected/);
    assert.equal(state.mappingsByTask.get(link.taskId).activeInstanceId, current.id);
    assert.equal(state.mappingsByTask.get(link.taskId).completedThroughOriginalStart, undefined);
    assert.equal(state.mappingsByTask.get(link.taskId).activeInstanceId, current.id);

    clients.failures[failurePoint] = false;
    if (failurePoint === "advance") clients.failures.mappingUpdate = false;
    await sync.process(delivery);
    assert.equal(state.mappingsByTask.get(link.taskId).activeInstanceId, "retry-nov-18");
    assert.equal(state.mappingsByTask.get(link.taskId).completedThroughOriginalStart, "2099-11-04T14:00:00Z");
    assert.equal(state.mappingsByTask.get(link.taskId).taskId, link.taskId);
    assert.equal(clients.tasks.get(link.taskId).due.datetime, "2099-11-18T14:00:00Z");
  });
}

test("Calendar-owned completion does not bind a successor until Todoist readback confirms recurrence and due occurrence", async () => {
  const scheduled = [4, 11, 18, 25].map((day, index) => instance(
    `readback-nov-${day}`, `2099-11-${String(day).padStart(2, "0")}T14:00:00Z`,
    `2099-11-${String(day).padStart(2, "0")}T14:15:00Z`, index === 1 ? "cancelled" : "confirmed",
  ));
  const master = {
    id: MASTER, status: "confirmed", summary: "Task", description: "", iCalUID: SERIES,
    start: { dateTime: "2099-11-04T14:00:00Z", timeZone: "Europe/London" },
    recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"],
  };
  const current = scheduled[0];
  const recurrenceString = "every Wednesday at 2:00pm starting 4 Nov 2099 ending 25 Nov 2099";
  const link = linkFor(current, { calendarProgressVersion: 1 });
  const state = new FakeState(link);
  const clients = fakeClients(state, scheduled, link, master, recurrenceString);
  const sync = new Synchronizer(state, undefined, async () => clients);
  const delivery = completedDelivery("readback-mismatch", link.taskId, current, "2099-11-04T15:00:00Z");
  const parsed = JSON.parse(delivery.body);
  parsed.event_data_extra = { old_item: structuredClone(clients.tasks.get(link.taskId)) };
  delivery.body = JSON.stringify(parsed);
  clients.failures.staleReadback = true;

  await sync.process(delivery);
  assert.equal(state.mappingsByTask.get(link.taskId).activeInstanceId, current.id);
  assert.equal(state.mappingsByTask.get(link.taskId).completedThroughOriginalStart, undefined);
  assert.equal(state.mappingsByTask.get(link.taskId).activeInstanceId, current.id);
  assert.equal(state.audits.at(-1).action, "calendar_recurrence_todoist_readback_mismatch");

  await sync.process(delivery);
  assert.equal(state.mappingsByTask.get(link.taskId).activeInstanceId, "readback-nov-18");
  assert.equal(clients.tasks.get(link.taskId).due.datetime, "2099-11-18T14:00:00Z");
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
  assert.equal(state.mappingsByTask.get(id).activeInstanceId, scheduled[0].id);
  await sync.process({ ...delivery, id: "incremental-google-weekly-repeat" });
  assert.equal(clients.tasks.size, 1);
  assert.equal(clients.todoistUpserts.length, 1);
  assert.equal(clients.calendarDeletes.length, 0);
});

test("cancelled recurring master retains provider identity until state purge succeeds", async () => {
  const active = instance("retry-active", "2099-09-17", "2099-09-18");
  const link = linkFor(active, { calendarProgressVersion: 1 });
  const state = new FakeState(link);
  const clients = fakeClients(state, [active], link, { id: MASTER, status: "cancelled", iCalUID: SERIES });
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
    assert.ok(input.eventIds.includes(active.id));
    assert.ok(input.seriesIds.includes(SERIES));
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

test("native outstanding successor is chosen by exact Todoist due even when overdue", () => {
  const previous = instance("old", "2020-01-01T10:00:00Z", "2020-01-01T11:00:00Z");
  const outstanding = instance("current", "2020-01-08T10:00:00Z", "2020-01-08T11:00:00Z");
  const future = instance("future", "2030-01-09T10:00:00Z", "2030-01-09T11:00:00Z");
  const mapping = mappingFromLink(linkFor(previous));
  const task = { id: mapping.taskId, due: { is_recurring: true, datetime: "2020-01-08T10:00:00.000Z" } };
  assert.equal(selectNativeOutstandingSuccessor([future, previous, outstanding], task, mapping)?.id, outstanding.id);
  assert.equal(selectNativeOutstandingSuccessor([previous, future], task, mapping), undefined);
  assert.equal(selectNativeOutstandingSuccessor([previous, outstanding], { ...task,
    due: { ...task.due, datetime: "2020-01-01T10:00:00Z" } }, mapping), undefined);
  assert.equal(selectNativeOutstandingSuccessor([previous, outstanding], { ...task, is_completed: true }, mapping), undefined);
  assert.equal(selectNativeOutstandingSuccessor([previous, outstanding], { ...task, id: "other-task" }, mapping), undefined);
});

test("native outstanding correlation fails closed for ambiguous, cancelled and foreign instances", () => {
  const previous = instance("old", "2020-01-01", "2020-01-02");
  const current = instance("current", "2020-01-08", "2020-01-09");
  const mapping = mappingFromLink(linkFor(previous));
  const task = { id: mapping.taskId, due: { is_recurring: true, date: "2020-01-08" } };
  assert.equal(selectNativeOutstandingSuccessor([current], task, mapping)?.id, current.id);
  assert.equal(selectNativeOutstandingSuccessor([current, { ...current, id: "duplicate" }], task, mapping), undefined);
  assert.equal(selectNativeOutstandingSuccessor([{ ...current, status: "cancelled" }], task, mapping), undefined);
  assert.equal(selectNativeOutstandingSuccessor([{ ...current, recurringEventId: "different-master" }], task, mapping), undefined);
  assert.equal(selectNativeOutstandingSuccessor([{ ...current, originalStartTime: undefined }], task, mapping), undefined);
  assert.equal(selectNativeOutstandingSuccessor([current], { ...task, due: { ...task.due, is_recurring: false } }, mapping), undefined);
});

function nativeOutstandingFixture({ legacy = false, todoistOrigin = false, sharedOverride = {}, scenario, watermark } = {}) {
  const previous = scenario?.previous || { ...instance("previous", "2026-01-01", "2026-01-02"), etag: "previous-1" };
  const next = scenario?.next || { ...instance("outstanding", "2026-01-02", "2026-01-03"), etag: "outstanding-1" };
  const link = linkFor(previous, todoistOrigin ? {
    seriesId: "task-current", eventId: MASTER, owner: "todoist",
  } : { calendarProgressVersion: legacy ? undefined : 1, ...(watermark ? { completedThroughOriginalStart: watermark } : {}) });
  const projectId = profiles[PROFILE].todoistProjectId;
  const calendarId = profiles[PROFILE].calendarId;
  const master = {
    ...masterEvent(), etag: "master-1", updated: "2026-01-01T00:00:00Z",
    start: scenario?.masterStart || previous.start, end: scenario?.masterEnd || previous.end,
    recurrence: scenario?.recurrence || ["RRULE:FREQ=DAILY"],
    extendedProperties: { shared: {
      syncSchemaVersion: "2", syncProfile: PROFILE, syncCalendarId: calendarId,
      syncEventId: MASTER, syncMasterEventId: MASTER, syncSeriesId: link.seriesId,
      taskId: link.taskId, syncTaskId: link.taskId, syncActiveInstanceId: previous.id,
      syncOriginalStart: link.originalStart, syncActiveEffectiveStart: link.activeEffectiveStart,
      ...(link.calendarProgressVersion === 1 ? { syncProgressVersion: "1" } : {}),
      ...(link.completedThroughOriginalStart ? { syncCompletedThrough: link.completedThroughOriginalStart } : {}),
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
    const inventory = [previous, next];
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
    if (master.etag !== expectedEtag) throw Object.assign(new Error("master version changed"), { status: 412 });
    const shared = master.extendedProperties.shared;
    if (shared.syncActiveInstanceId !== mapping.activeInstanceId
      || mapping.completedThroughOriginalStart === undefined && shared.syncCompletedThrough !== undefined) {
      calendarWrites += 1;
      Object.assign(shared, { syncActiveInstanceId: mapping.activeInstanceId,
        syncOriginalStart: mapping.originalStart, syncActiveEffectiveStart: mapping.activeEffectiveStart });
      if (mapping.completedThroughOriginalStart === undefined) delete shared.syncCompletedThrough;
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
  test(`native outstanding reconciliation repairs both provider links and converges again (Todoist origin: ${todoistOrigin})`, async () => {
    const f = nativeOutstandingFixture({ todoistOrigin });
    const before = structuredClone(f.master.recurrence);
    const first = await f.sync.reconcile(PROFILE);
    assert.equal(first.repaired, 1);
    assert.equal(f.readMapping().activeInstanceId, f.next.id);
    assert.equal(f.readMapping().eventId, todoistOrigin ? MASTER : f.next.id);
    assert.equal(f.master.extendedProperties.shared.syncActiveInstanceId, f.next.id);
    assert.equal(f.readMapping().completedThroughOriginalStart, undefined);
    assert.deepEqual(f.master.recurrence, before);
    assert.equal(f.calendarWrites(), 1);
    assert.equal(f.clients.todoistUpserts.length, 0);
    assert.equal(f.clients.recurringUpdates.length, 0);
    assert.equal(f.clients.calendarUpserts.length, 0);
    assert.equal(f.state.completedProjections.length, 0);
    const second = await f.sync.reconcile(PROFILE);
    assert.equal(second.converged, 1);
    assert.equal(f.calendarWrites(), 1);
  });
}

test("finite Todoist-owned weekly series reconciles its advanced due without changing Calendar history", async () => {
  const previous = { ...instance("finite-jan-01", "2027-01-01", "2027-01-02"), etag: "finite-jan-01-v1" };
  const next = { ...instance("finite-jan-08", "2027-01-08", "2027-01-09"), etag: "finite-jan-08-v1" };
  const f = nativeOutstandingFixture({ todoistOrigin: true, scenario: {
    previous, next,
    masterStart: { date: "2027-01-01" }, masterEnd: { date: "2027-01-02" },
    recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=FR;UNTIL=20270122"],
    dueString: "every Friday until 22 Jan 2027",
  } });
  assert.equal(f.clients.tasks.get("task-current").due.date, "2027-01-08");
  assert.equal(f.clients.tasks.get("task-current").due.datetime, undefined);
  assert.deepEqual(providerRecurrenceChanges(f.clients.tasks.get("task-current"), f.master,
    f.readMapping().syncBaseline, f.readMapping()), { todoistChanged: false, calendarChanged: false });
  const beforeRule = structuredClone(f.master.recurrence);
  const beforeInstances = structuredClone([f.previous, f.next]);
  const first = await f.sync.reconcile(PROFILE);
  assert.equal(first.repaired, 1, JSON.stringify({ first, audits: f.state.audits }));
  assert.equal(f.clients.tasks.size, 1);
  assert.equal(f.readMapping().taskId, "task-current");
  assert.equal(f.readMapping().activeInstanceId, next.id);
  assert.equal(f.readMapping().completedThroughOriginalStart, undefined);
  assert.deepEqual(f.master.recurrence, beforeRule);
  assert.deepEqual([f.previous, f.next], beforeInstances);
  assert.equal(f.state.completedProjections.length, 0);
  assert.equal(f.clients.todoistUpserts.length, 0);
  assert.equal(f.clients.recurringUpdates.length, 0);
  assert.equal((await f.sync.reconcile(PROFILE)).converged, 1);
  assert.deepEqual(f.master.recurrence, beforeRule);
  assert.deepEqual([f.previous, f.next], beforeInstances);
});

test("native outstanding reconciliation recovers the exact Calendar-first partial write", async () => {
  const f = nativeOutstandingFixture();
  f.clients.failures.mappingUpdate = true;
  await assert.rejects(f.sync.reconcile(PROFILE), /injected provider mapping update failure/);
  assert.equal(f.master.extendedProperties.shared.syncActiveInstanceId, f.next.id);
  assert.equal(f.readMapping().activeInstanceId, f.previous.id);
  f.clients.failures.mappingUpdate = false;
  const result = await f.sync.reconcile(PROFILE);
  assert.equal(result.repaired, 1);
  assert.equal(f.readMapping().activeInstanceId, f.next.id);
  assert.equal(f.calendarWrites(), 1);
  assert.equal((await f.sync.reconcile(PROFILE)).converged, 1);
});

test("annual native due readback recovers a missed completion without rewriting the Calendar series", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-06T12:00:00Z") });
  const previous = { ...instance("annual-2026", "2026-01-10T09:00:00Z", "2026-01-10T10:00:00Z"), etag: "annual-2026-v1" };
  const next = { ...instance("annual-2027", "2027-01-10T09:00:00Z", "2027-01-10T10:00:00Z"), etag: "annual-2027-v1" };
  const f = nativeOutstandingFixture({ todoistOrigin: true, scenario: {
    previous, next,
    masterStart: { dateTime: "2026-01-10T09:00:00Z", timeZone: "Europe/London" },
    masterEnd: { dateTime: "2026-01-10T10:00:00Z", timeZone: "Europe/London" },
    recurrence: ["RRULE:FREQ=YEARLY;BYMONTHDAY=10;BYMONTH=1"],
    dueString: "every 10 January at 9am",
  } });
  const beforeRule = structuredClone(f.master.recurrence);
  const result = await f.sync.reconcile(PROFILE);
  assert.equal(result.repaired, 1);
  assert.equal(f.readMapping().activeInstanceId, next.id);
  assert.equal(f.master.extendedProperties.shared.syncActiveInstanceId, next.id);
  assert.deepEqual(f.master.recurrence, beforeRule);
  assert.equal(f.clients.tasks.size, 1);
  assert.equal(f.state.completedProjections.length, 0, "a missed webhook must not fabricate completion history");
  assert.equal(f.clients.calendarUpserts.length, 0);
  assert.equal(f.clients.todoistUpserts.length, 0);
  assert.equal((await f.sync.reconcile(PROFILE)).converged, 1);
});

test("current Todoist due reconciles and retires a legacy completion watermark", async () => {
  const watermark = "2025-12-31";
  const f = nativeOutstandingFixture({ watermark });
  const beforeRule = structuredClone(f.master.recurrence);
  const result = await f.sync.reconcile(PROFILE);
  assert.equal(result.repaired, 1);
  assert.equal(f.readMapping().activeInstanceId, f.next.id);
  assert.equal(f.readMapping().completedThroughOriginalStart, undefined);
  assert.equal(f.master.extendedProperties.shared.syncCompletedThrough, undefined);
  assert.deepEqual(f.master.recurrence, beforeRule);
  assert.equal(f.calendarWrites(), 1);
  assert.equal(f.state.completedProjections.length, 0);
  assert.equal((await f.sync.reconcile(PROFILE)).converged, 1);
});

test("native outstanding reconciliation rejects contradictory identity, legacy mirrors and master races before writing", async () => {
  for (const options of [
    { sharedOverride: { syncSchemaVersion: "1" } },
    { sharedOverride: { syncEventId: "wrong" } },
    { sharedOverride: { syncSeriesId: "wrong" } },
    { legacy: true },
  ]) {
    const f = nativeOutstandingFixture(options);
    const result = await f.sync.reconcile(PROFILE);
    assert.equal(result.repaired, 0);
    assert.equal(f.calendarWrites(), 0);
    assert.equal(f.readMapping().activeInstanceId, f.previous.id);
  }
  const f = nativeOutstandingFixture();
  f.clients.failures.masterRace = true;
  await assert.rejects(f.sync.reconcile(PROFILE), /master version changed/);
  assert.equal(f.calendarWrites(), 0);
  assert.equal(f.readMapping().activeInstanceId, f.previous.id);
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

function assertChristmasSchedulePreserved(f, before, expectedDue, expectedActive) {
  const task = f.clients.tasks.get("task-current");
  assert.equal(f.clients.tasks.size, 1, "exactly one outstanding Todoist task");
  assert.equal(task.id, "task-current");
  assert.equal(task.due.is_recurring, true);
  assert.equal(task.due.string, before.dueString);
  assert.equal(Date.parse(task.due.datetime), Date.parse(expectedDue));
  assert.equal(f.readMapping().activeInstanceId, expectedActive);
  assert.equal(f.master.extendedProperties.shared.syncActiveInstanceId, expectedActive);
  const expectedOriginal = expectedActive === f.previous.id ? christmasOriginal : januaryNext;
  assert.equal(Date.parse(f.readMapping().originalStart), Date.parse(expectedOriginal));
  assert.equal(Date.parse(f.readMapping().activeEffectiveStart), Date.parse(expectedDue));
  assert.equal(f.readMapping().completedThroughOriginalStart, undefined);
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
    previous: f.previous, next: f.next,
    dueString: f.clients.tasks.get("task-current").due.string,
  });
}

test("Christmas exception: on 19 Dec keep the outstanding 18 Dec task if not completed", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-19T10:00:00Z") });
  const f = christmasExceptionFixture(christmasMoved);
  const before = christmasScheduleBefore(f);
  const result = await f.sync.reconcile(PROFILE);
  assertChristmasSchedulePreserved(f, before, christmasMoved, f.previous.id);
  assert.equal(f.clients.recurringUpdates.length, 0, "no premature advance based on wall-clock time");
  assert.equal(f.calendarWrites(), 0);
  assert.equal(result.converged, 1);
});

test("Christmas exception: after native advancement to phantom 25 Dec, reconcile to 22 Jan without a completion webhook", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-19T10:00:00Z") });
  const f = christmasExceptionFixture(christmasOriginal);
  const before = christmasScheduleBefore(f);
  const result = await f.sync.reconcile(PROFILE);
  assertChristmasSchedulePreserved(f, before, januaryNext, f.next.id);
  assert.equal(result.repaired, 1);
  assert.equal(f.clients.recurringUpdates.length, 1, "repair only the same task's outstanding due");
  const writes = f.calendarWrites();
  const second = await f.sync.reconcile(PROFILE);
  assert.equal(second.converged, 1);
  assertChristmasSchedulePreserved(f, before, januaryNext, f.next.id);
  assert.equal(f.clients.recurringUpdates.length, 1, "idempotent: no duplicate advancement");
  assert.equal(f.calendarWrites(), writes);
});

test("Christmas exception: if Todoist already advances to 22 Jan, only repair correlation", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-19T10:00:00Z") });
  const f = christmasExceptionFixture(januaryNext);
  const before = christmasScheduleBefore(f);
  const result = await f.sync.reconcile(PROFILE);
  assertChristmasSchedulePreserved(f, before, januaryNext, f.next.id);
  assert.equal(result.repaired, 1);
  assert.equal(f.clients.recurringUpdates.length, 0, "native due already correct");
  assert.equal((await f.sync.reconcile(PROFILE)).converged, 1);
  assertChristmasSchedulePreserved(f, before, januaryNext, f.next.id);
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
  assert.equal(choose([old, next], { ...task, due: { ...task.due, date: "2026-12-08" } }), undefined);
  assert.equal(choose([old, next], { ...task, due: { ...task.due, is_recurring: false } }), undefined);
  assert.equal(choose([old, next], task, { ...mapping, completedThroughOriginalStart: "2026-12-01" }), undefined);
  assert.equal(choose([old, next], task, { ...mapping, activeInstanceId: next.id }), undefined);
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
      assert.equal(mappings[0].mapping.activeInstanceId, overdue.id);
      assert.equal(mappings[0].mapping.calendarProgressVersion, 1);
      assert.equal(mappings[0].guard.masterEtag, master.etag);
      assert.equal(mappings[0].guard.occurrence.id, overdue.id);
      assert.equal(mappings[0].guard.previous, undefined);
    } else {
      assert.equal(outcome, "blocked", variant);
      assert.equal(mappings.length, 0, variant);
    }
    assert.deepEqual(clients.tasks.get(task.id), liveTask);
  }
});
