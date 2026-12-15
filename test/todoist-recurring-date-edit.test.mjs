import assert from "node:assert/strict";
import test from "node:test";
import { profiles } from "../dist/config.js";
import { mappingFromProjectMappingComment, parseMappingComment, serializeMappingComment } from "../dist/mapping-comments.js";
import { providerSyncBaseline } from "../dist/provider-sync-baseline.js";
import { Synchronizer } from "../dist/sync.js";
import { OrphanRecoveringSynchronizer } from "../dist/orphan-recovery.js";

const PROFILE = "home";
const TASK_ID = "task-recurring";
const MASTER_ID = "todoist-master";

function recurringTask(date, content = "Water plants", updatedAt = "2026-09-14T10:00:00Z", rule = "every monday") {
  return {
    id: TASK_ID,
    content,
    description: "",
    project_id: "test-home-project",
    updated_at: updatedAt,
    due: {
      date,
      is_recurring: true,
      string: rule,
    },
  };
}

function masterEvent() {
  return {
    id: MASTER_ID,
    status: "confirmed",
    summary: "Water plants",
    description: "",
    start: { date: "2026-09-14" },
    end: { date: "2026-09-15" },
    recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"],
    etag: "master-etag",
    extendedProperties: {
      shared: {
        taskId: TASK_ID,
        syncSource: "todoist-calendar-sync",
        syncRecurrenceOwner: "todoist",
        todoistRecurrence: "every monday",
        todoistAnchorStart: "2026-09-14",
        todoistAnchorEnd: "2026-09-15",
        todoistAnchorAllDay: "true",
        todoistAnchorTimeZone: "",
        todoistTemplateSummary: "Water plants",
        todoistTemplateDescription: "",
      },
    },
  };
}

function instance(id, date) {
  const next = new Date(`${date}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return {
    id,
    status: "confirmed",
    summary: "Water plants",
    description: "",
    recurringEventId: MASTER_ID,
    originalStartTime: { date },
    start: { date },
    end: { date: next.toISOString().slice(0, 10) },
    etag: `etag-${id}`,
    extendedProperties: {
      shared: {
        taskId: TASK_ID,
        syncRecurrenceOwner: "todoist",
      },
    },
  };
}

function timedInstance(id, startDateTime) {
  const end = new Date(Date.parse(startDateTime) + 60 * 60 * 1000).toISOString();
  return {
    id, status: "confirmed", summary: "Water plants", description: "",
    recurringEventId: MASTER_ID,
    originalStartTime: { dateTime: startDateTime },
    start: { dateTime: startDateTime, timeZone: "Europe/London" },
    end: { dateTime: end, timeZone: "Europe/London" },
    etag: `etag-${id}`,
    extendedProperties: { shared: { taskId: TASK_ID, syncRecurrenceOwner: "todoist" } },
  };
}

function mapping() {
  return {
    profile: PROFILE,
    eventId: MASTER_ID,
    taskId: TASK_ID,
    recurrenceOwner: "todoist",
    seriesId: TASK_ID,
    masterEventId: MASTER_ID,
    activeInstanceId: "instance-14",
    originalStart: "2026-09-14",
    activeEffectiveStart: "2026-09-14",
    syncedDue: "2026-09-14",
    updatedAt: "2026-09-14T09:00:00Z",
  };
}

class FakeState {
  async getMappingByTaskAnyProfile() { return this.mapping; }
  async syncBlocked() { return false; }
  constructor(initialMapping) {
    this.mapping = structuredClone(initialMapping);
    this.links = [];
    this.audits = [];
    this.mutations = 0;
  }

  async acceptTaskVersion() { return true; }
  async getCalendarProjectionTombstone() { return undefined; }
  async getMappingByTask(_profile, taskId) {
    return taskId === this.mapping?.taskId ? structuredClone(this.mapping) : undefined;
  }
  async mutationAllowed() { return true; }
  async getSyncToken() { return "sync-token"; }
  async putMapping(next) {
    const { activeInstanceId, originalStart, activeEffectiveStart,
      calendarProgressVersion, completedThroughOriginalStart, ...stable } = next;
    this.mapping = structuredClone(stable);
  }
  async putRecurrenceLink(link) { this.links.push(structuredClone(link)); }
  async deleteRecurrenceLink() {}
  async deleteCalendarProjectionTombstone() {}
  async recordRecurrence() {}
  async recordMutation() { this.mutations += 1; }
  async audit(_profile, action, detail) { this.audits.push({ action, detail }); }
}

let currentTodoistTask;

function fixture({
  unlinked = false, unmapped = false, timed = false, initialMapping = mapping(),
  calendarOrigin = false, verifiedTask, legacyBaseline = false, workerEntry = false,
} = {}) {
  const master = masterEvent();
  const instances = timed ? [
    timedInstance("instance-14", "2026-09-14T09:00:00+01:00"),
    timedInstance("instance-21", "2026-09-21T09:00:00+01:00"),
    timedInstance("instance-28", "2026-09-28T09:00:00+01:00"),
  ] : [
    instance("instance-14", "2026-09-14"),
    instance("instance-21", "2026-09-21"),
    instance("instance-28", "2026-09-28"),
  ];
  if (timed) {
    master.start = { dateTime: "2026-09-07T09:00:00+01:00", timeZone: "Europe/London" };
    master.end = { dateTime: "2026-09-07T10:00:00+01:00", timeZone: "Europe/London" };
  }
  if (calendarOrigin) {
    delete master.extendedProperties.shared.todoistRecurrence;
    delete master.extendedProperties.shared.syncRecurrenceOwner;
  }
  if (verifiedTask) {
    initialMapping = { ...initialMapping, syncBaseline: providerSyncBaseline(verifiedTask,
      legacyBaseline ? master : instances[0], master),
      syncedDue: initialMapping.activeEffectiveStart || initialMapping.syncedDue ||
        instances[0].start?.dateTime || instances[0].start?.date };
  }
  const state = new FakeState(unlinked || unmapped ? undefined : initialMapping);
  const events = new Map(unlinked ? [] : [[MASTER_ID, master]]);
  for (const event of instances) events.set(event.id, event);
  const upserts = [];
  const deletes = [];
  const todoistUpdates = [];
  const projectId = profiles[PROFILE].todoistProjectId;
  const projectComments = !unlinked && !unmapped && initialMapping ? [{
    id: "provider-mapping", project_id: projectId,
    content: serializeMappingComment({ ...initialMapping, projectId, mappingRevision: 1 }, projectId),
  }] : [];
  const calendar = {
    async getTimeZone() { return "Europe/London"; },
    async getEvent(id) {
      const event = events.get(id);
      if (!event) {
        const error = new Error("not found");
        error.status = 404;
        throw error;
      }
      return structuredClone(event);
    },
    async ensureTaskCorrelation(eventId, taskId, _expectedTaskId, mapping, expectedEtag) {
      const event = events.get(eventId);
      if (expectedEtag && event?.etag !== expectedEtag) throw Object.assign(new Error("stale correlation"), { status: 412 });
      const shared = { ...(event?.extendedProperties?.shared || {}), taskId,
        syncSchemaVersion: "2", syncProfile: PROFILE, syncCalendarId: profiles[PROFILE].calendarId,
        syncTaskId: taskId, syncEventId: eventId, syncSeriesId: mapping.seriesId,
        syncMasterEventId: mapping.masterEventId, syncActiveInstanceId: mapping.activeInstanceId,
        syncOriginalStart: mapping.originalStart, syncActiveEffectiveStart: mapping.activeEffectiveStart };
      const updated = { ...event, etag: `${event.etag || "etag"}-correlation`,
        extendedProperties: { ...event.extendedProperties, shared } };
      events.set(eventId, updated);
      return structuredClone(updated);
    },
    async findByTodoistTaskId(taskId) {
      return taskId === TASK_ID ? structuredClone(events.get(MASTER_ID)) : undefined;
    },
    async listInstances() {
      return instances.map((event) => structuredClone(event));
    },
    async listInstancesInWindow() {
      return [...events.values()].filter(event => event.recurringEventId === MASTER_ID).map(event => structuredClone(event));
    },
    async listExplicitSeriesExceptions(masterId) {
      return [...events.values()].filter(event => event.recurringEventId === masterId
        && (event.status === "cancelled"
          || JSON.stringify(event.originalStartTime) !== JSON.stringify(event.start)))
        .map(event => structuredClone(event));
    },
    async upsertEvent(payload, existingId) {
      const id = existingId || MASTER_ID;
      const stored = { ...structuredClone(payload), id, status: "confirmed", etag: `updated-${upserts.length + 1}` };
      if (payload.recurrence?.length === 0 && events.get(id)?.recurrence?.length) {
        for (const property of ["todoistRecurrence", "todoistAnchorStart", "todoistAnchorEnd",
          "todoistAnchorAllDay", "todoistAnchorTimeZone", "todoistTemplateSummary", "todoistTemplateDescription",
          "syncSeriesId", "syncMasterEventId", "syncActiveInstanceId", "syncOriginalStart",
          "syncActiveEffectiveStart", "syncProgressVersion", "syncCompletedThrough", "syncTodoistPhaseBVersion",
          "todoistPhaseBVersion"]) delete stored.extendedProperties.shared[property];
      }
      events.set(id, stored);
      upserts.push({ id, payload: structuredClone(payload), existingId });
      return structuredClone(stored);
    },
    async upsertEventIfUnchanged(payload, existingId, etag) {
      assert.equal(events.get(existingId)?.etag, etag);
      const patch = Object.fromEntries(Object.entries(payload).filter(([, value]) => value !== undefined));
      return this.upsertEvent({ ...events.get(existingId), ...patch }, existingId);
    },
    async deleteEvent(id) { deletes.push(id); },
  };
  const todoist = {
    async getTimeZone() { return "Europe/London"; },
    async listProjectComments() { return projectComments.filter(comment => comment.is_deleted !== true).map(comment => structuredClone(comment)); },
    async upsertProjectComment(nextProjectId, content, existingId) {
      const id = existingId || "provider-mapping";
      const comment = { id, project_id: nextProjectId, content };
      const index = projectComments.findIndex(item => item.id === id);
      if (index >= 0) projectComments[index] = comment; else projectComments.push(comment);
      const parsed = parseMappingComment(comment);
      if (parsed && !("error" in parsed)) state.mapping = mappingFromProjectMappingComment(parsed);
      return structuredClone(comment);
    },
    async getTask() { return structuredClone(currentTodoistTask); },
    async updateRecurringOccurrence(task, occurrence) {
      todoistUpdates.push(structuredClone(occurrence));
      currentTodoistTask = { ...task, content: occurrence.content, description: occurrence.description,
        due: { ...task.due, ...occurrence.due, is_recurring: true } };
      return structuredClone(currentTodoistTask);
    },
  };
  if (verifiedTask) todoist.updateComment = async () => { throw new Error("unexpected generic comment update"); };
  const Writer = workerEntry ? OrphanRecoveringSynchronizer : Synchronizer;
  const sync = new Writer(state, undefined, async () => ({ calendar, todoist }));
  return { state, sync, upserts, deletes, events, calendar, todoist, todoistUpdates };
}

function delivery(task, oldTask, updateIntent = "item_updated") {
  currentTodoistTask = task;
  return {
    id: `delivery-${task.updated_at}-${updateIntent}`,
    kind: "todoist",
    profile: PROFILE,
    mode: "aws",
    receivedAt: task.updated_at,
    headers: {},
    body: JSON.stringify({
      event_name: "item:updated",
      event_data: task,
      event_data_extra: { old_item: oldTask, update_intent: updateIntent },
    }),
  };
}

test("a temporary due removal re-runs Calendar series reconciliation instead of cancelling its occurrence", async () => {
  const before = { ...recurringTask("2026-09-14"), due: { date: "2026-09-14", is_recurring: false } };
  const current = { ...before, updated_at: "2026-09-14T10:05:00Z", due: null };
  const initialMapping = { ...mapping(), seriesId: MASTER_ID, calendarProgressVersion: 1 };
  const { sync, state, deletes, events } = fixture({
    calendarOrigin: true, initialMapping,
  });
  const reconciled = [];
  sync.applyCalendarSeries = async (receivedDelivery, master, todoist) => {
    reconciled.push({ profile: receivedDelivery.profile, masterId: master.id, todoist });
    return "repaired";
  };

  await sync.process(delivery(current, before));

  assert.equal(reconciled.length, 1);
  assert.equal(reconciled[0].profile, PROFILE);
  assert.equal(reconciled[0].masterId, MASTER_ID);
  assert.deepEqual(deletes, [], "the due-removal echo must not cancel the exact mapped occurrence");
  assert.equal(events.get("instance-14").status, "confirmed");
  assert.equal(state.audits.at(-1).action, "calendar_native_due_removal_reconciled");
  assert.equal(state.audits.at(-1).detail.outcome, "repaired");
});

test("a due-removal webhook is ignored after a fresh Todoist read confirms rollback restored the due", async () => {
  const before = { ...recurringTask("2026-09-14"), due: { date: "2026-09-14", is_recurring: false } };
  const transient = { ...before, updated_at: "2026-09-14T10:05:00Z", due: null };
  const restored = { ...before, description: "Calendar edit", updated_at: "2026-09-14T10:06:00Z" };
  const { sync, state, deletes } = fixture({
    calendarOrigin: true,
    initialMapping: { ...mapping(), seriesId: MASTER_ID, calendarProgressVersion: 1 },
  });
  const staleDelivery = delivery(transient, before);
  currentTodoistTask = restored;
  let reconciliationCalls = 0;
  sync.applyCalendarSeries = async () => { reconciliationCalls += 1; return "repaired"; };

  await sync.process(staleDelivery);

  assert.equal(reconciliationCalls, 0);
  assert.deepEqual(deletes, []);
  assert.equal(state.audits.at(-1).action, "todoist_stale_due_removal_suppressed");
});

test("manual date edit reschedules only the mapped Todoist-owned Calendar occurrence", async () => {
  const oldTask = recurringTask("2026-09-14");
  const task = recurringTask("2026-09-16", "Water plants", "2026-09-14T10:05:00Z");
  const { state, sync, upserts } = fixture();

  await sync.process(delivery(task, oldTask));

  assert.equal(upserts.length, 1, "the exact Calendar occurrence should be updated");
  assert.equal(upserts[0].existingId, "instance-14");
  assert.deepEqual(upserts[0].payload.start, { date: "2026-09-16" });
  assert.deepEqual(upserts[0].payload.end, { date: "2026-09-17" });
  assert.deepEqual(upserts[0].payload.originalStartTime, { date: "2026-09-14" });
  assert.equal(state.mapping.masterEventId, MASTER_ID);
  assert.equal(state.mapping.activeInstanceId, undefined);
  assert.equal(state.mapping.originalStart, undefined);
  assert.equal(state.mapping.activeEffectiveStart, undefined);
  assert.deepEqual(upserts[0].payload.recurrence, undefined, "an instance update must not write the master RRULE");
  assert.equal(state.audits.at(-1).action, "todoist_recurring_occurrence_rescheduled");
});

test("Todoist series rule edit conditionally updates and verifies the exact Calendar master", async () => {
  const oldTask = recurringTask("2026-09-14");
  const task = recurringTask("2026-09-14", "Water plants", "2026-09-14T10:05:00Z", "every month");
  const { state, sync, upserts, events } = fixture();

  await sync.process(delivery(task, oldTask));

  assert.equal(upserts.length, 1);
  assert.equal(upserts[0].existingId, MASTER_ID);
  assert.equal(upserts[0].payload.id, "");
  assert.deepEqual(events.get(MASTER_ID).recurrence, ["RRULE:FREQ=MONTHLY"]);
  assert.equal(events.get(MASTER_ID).extendedProperties.shared.taskId, TASK_ID);
  assert.equal(events.get(MASTER_ID).extendedProperties.shared.todoistRecurrence, "every month");
  assert.equal(state.mapping.eventId, MASTER_ID);
  assert.equal(state.mapping.masterEventId, MASTER_ID);
  assert.equal(state.mapping.activeInstanceId, undefined);
  assert.equal(state.audits.at(-1).action, "todoist_updated_calendar");
});

test("converting a Todoist recurring task to one-off updates the same Calendar event in place", async () => {
  const oldTask = recurringTask("2026-09-14");
  const task = { ...recurringTask("2026-09-15", "Water plants", "2026-09-14T11:00:00Z"),
    due: { date: "2026-09-15", is_recurring: false } };
  const { state, sync, upserts, deletes, events } = fixture();

  await sync.process(delivery(task, oldTask));

  const converted = events.get(MASTER_ID);
  assert.equal(upserts.length, 1);
  assert.equal(upserts[0].id, MASTER_ID);
  assert.equal(upserts[0].existingId, MASTER_ID);
  assert.deepEqual(upserts[0].payload.recurrence, []);
  assert.deepEqual(converted.recurrence, []);
  assert.equal(converted.extendedProperties.shared.taskId, TASK_ID);
  for (const key of ["todoistRecurrence", "todoistAnchorStart", "syncSeriesId", "syncMasterEventId",
    "syncActiveInstanceId", "syncProgressVersion"]) {
    assert.equal(converted.extendedProperties.shared[key], undefined, `${key} was retired during conversion`);
  }
  assert.deepEqual(deletes, [], "conversion must not delete the linked Calendar identity before relinking");
  assert.equal(state.mapping.taskId, TASK_ID);
  assert.equal(state.mapping.eventId, MASTER_ID);
  assert.equal(state.mapping.seriesId, undefined);
  assert.equal(state.mapping.masterEventId, undefined);
  assert.equal(state.mapping.activeInstanceId, undefined);
});

test("scheduled reconciliation repairs a Todoist-native series from exact provider correlation", async () => {
  const task = recurringTask("2026-09-14", "Water plants", "2026-09-14T10:05:00Z", "every month");
  const { state, sync, upserts, events, todoist, calendar } = fixture();
  currentTodoistTask = task;
  // This fixture models Todoist as the later of two divergent provider edits.
  // Give Calendar a comparable timestamp so reconciliation can choose the
  // actual latest edit rather than relying on an unavailable-time tie-break.
  events.get(MASTER_ID).updated = "2026-09-14T09:00:00Z";
  const calendarUpsertEvent = calendar.upsertEvent.bind(calendar);
  calendar.upsertEvent = async (payload, existingId) => {
    const updated = await calendarUpsertEvent(payload, existingId);
    if (existingId !== MASTER_ID) return updated;
    const withTimestamp = { ...updated, updated: "2026-09-14T09:00:00Z" };
    events.set(MASTER_ID, withTimestamp);
    return structuredClone(withTimestamp);
  };
  const projectId = profiles[PROFILE].todoistProjectId;
  const previousTask = recurringTask("2026-09-14", "Water plants", "2026-09-14T09:00:00Z", "every monday");
  const commentMapping = { ...state.mapping, projectId, mappingRevision: 1,
    syncBaseline: providerSyncBaseline(previousTask, events.get("instance-14"), events.get(MASTER_ID)) };
  todoist.listProjectComments = async () => [{
    id: "project-mapping", project_id: projectId,
    content: serializeMappingComment(commentMapping, projectId),
  }];
  calendar.ensureTaskCorrelation = async (eventId, taskId, _expectedTaskId, mapping) => {
    const current = events.get(eventId);
    const shared = { ...(current.extendedProperties?.shared || {}), taskId,
      syncSchemaVersion: "2", syncProfile: PROFILE, syncCalendarId: profiles[PROFILE].calendarId,
      syncTaskId: taskId, syncEventId: eventId, syncSeriesId: mapping.seriesId,
      syncMasterEventId: mapping.masterEventId, syncActiveInstanceId: mapping.activeInstanceId,
      syncOriginalStart: mapping.originalStart, syncActiveEffectiveStart: mapping.activeEffectiveStart,
      ...(mapping.todoistPhaseBVersion === 1 ? { syncTodoistPhaseBVersion: "1" } : {}) };
    const updated = { ...current, extendedProperties: { ...current.extendedProperties, shared }, etag: "updated-metadata" };
    events.set(eventId, updated);
    upserts.push({ id: eventId, payload: { extendedProperties: { shared } }, existingId: eventId });
    return structuredClone(updated);
  };

  await sync.reconcile(PROFILE);
  await sync.reconcile(PROFILE);

  assert.equal(upserts.length, 1, `the second full reconciliation is a no-op: ${JSON.stringify({ audits: state.audits, upserts })}`);
  assert.equal(upserts[0].existingId, MASTER_ID);
  assert.deepEqual(events.get(MASTER_ID).recurrence, ["RRULE:FREQ=MONTHLY"]);
  assert.equal(events.get(MASTER_ID).extendedProperties.shared.taskId, TASK_ID);
  assert.equal(state.mapping.taskId, TASK_ID);
  assert.equal(state.mapping.masterEventId, MASTER_ID);
});

test("timed recurring due edit changes only the exact instance and preserves duration and zone", async () => {
  const initialMapping = {
    ...mapping(),
    originalStart: "2026-09-14T09:00:00+01:00",
    activeEffectiveStart: "2026-09-14T09:00:00+01:00",
  };
  const oldTask = recurringTask("2026-09-14T09:00:00+01:00");
  const task = recurringTask("2026-09-14T10:30:00+01:00", "Water plants", "2026-09-14T10:05:00Z");
  const { state, sync, upserts } = fixture({ timed: true, initialMapping });

  await sync.process(delivery(task, oldTask));

  assert.equal(upserts.length, 1);
  assert.equal(upserts[0].existingId, "instance-14");
  assert.equal(upserts[0].payload.start.dateTime, "2026-09-14T10:30:00+01:00");
  assert.equal(upserts[0].payload.end.dateTime, "2026-09-14T10:30:00.000Z");
  assert.equal(upserts[0].payload.start.timeZone, "Europe/London");
  assert.equal(upserts[0].payload.originalStartTime.dateTime, initialMapping.originalStart);
  assert.equal(state.mapping.activeInstanceId, undefined);
  assert.equal(state.mapping.masterEventId, MASTER_ID);
  assert.equal(state.mapping.activeEffectiveStart, undefined);
});

test("date edit without old_item is detected from the exact mapped effective occurrence", async () => {
  const task = recurringTask("2026-09-16", "Water plants", "2026-09-14T10:05:00Z");
  const { state, sync, upserts } = fixture();

  await sync.process(delivery(task, undefined));

  assert.equal(upserts.length, 1);
  assert.equal(upserts[0].existingId, "instance-14");
  assert.equal(upserts[0].payload.start.date, "2026-09-16");
  assert.equal(upserts[0].payload.originalStartTime.date, "2026-09-14");
  assert.equal(state.mapping.activeEffectiveStart, undefined);
});

test("Calendar-origin recurrence reschedules from exact task and master IDs without a permanent owner marker", async () => {
  const initialMapping = { ...mapping(), recurrenceOwner: "calendar", seriesId: MASTER_ID };
  const oldTask = recurringTask("2026-09-14");
  const task = recurringTask("2026-09-16", "Water plants", "2026-09-14T10:05:00Z");
  const { state, sync, upserts, events } = fixture({ initialMapping });
  const master = events.get(MASTER_ID);
  delete master.extendedProperties.shared.todoistRecurrence;
  delete master.extendedProperties.shared.syncRecurrenceOwner;

  await sync.process(delivery(task, oldTask));

  assert.equal(upserts.length, 1);
  assert.equal(upserts[0].existingId, "instance-14");
  assert.equal(upserts[0].payload.start.date, "2026-09-16");
  assert.equal(state.mapping.recurrenceOwner, undefined);
  assert.equal(state.mapping.originalStart, undefined);
  assert.equal(state.mapping.activeEffectiveStart, undefined);
});

test("a retry after Calendar accepted the occurrence patch completes correlation without another write", async () => {
  const oldTask = recurringTask("2026-09-14");
  const task = recurringTask("2026-09-16", "Water plants", "2026-09-14T10:05:00Z");
  const { state, sync, upserts, events } = fixture();
  const accepted = events.get("instance-14");
  accepted.start = { date: "2026-09-16" };
  accepted.end = { date: "2026-09-17" };
  events.set(accepted.id, accepted);

  await sync.process(delivery(task, oldTask));

  assert.equal(upserts.length, 0);
  assert.equal(state.mapping.activeInstanceId, undefined);
  assert.equal(state.mapping.originalStart, undefined);
  assert.equal(state.mapping.activeEffectiveStart, undefined);
  assert.equal(state.audits.at(-1).action, "todoist_recurring_occurrence_rescheduled");
  assert.equal(state.audits.at(-1).detail.recoveredAppliedWrite, true);
});

test("content-only edit keeps the existing Todoist recurrence anchor", async () => {
  const oldTask = recurringTask("2026-09-14");
  const task = recurringTask("2026-09-14", "Water indoor plants", "2026-09-14T10:05:00Z");
  const { state, sync, upserts } = fixture();

  await sync.process(delivery(task, oldTask));

  assert.equal(upserts.length, 1);
  assert.equal(upserts[0].existingId, MASTER_ID);
  assert.equal(upserts[0].payload.summary, "Water indoor plants");
  assert.deepEqual(upserts[0].payload.start, { date: "2026-09-14" });
  assert.equal(upserts[0].payload.extendedProperties.shared.todoistAnchorStart, "2026-09-14");
  assert.equal(state.mapping.activeInstanceId, undefined);
});

test("an exact Todoist project mapping restores a missing Calendar series correlation", async () => {
  const projectId = profiles[PROFILE].todoistProjectId;
  const initialMapping = { ...mapping(), projectId };
  const oldTask = { ...recurringTask("2026-09-14"), project_id: projectId };
  const task = { ...recurringTask("2026-09-14", "Water indoor plants", "2026-09-14T10:05:00Z"),
    project_id: projectId };
  const { state, sync, events, calendar } = fixture({ initialMapping });
  const master = events.get(MASTER_ID);
  master.extendedProperties.shared.todoistPhaseBVersion = "1";
  delete master.extendedProperties.shared.taskId;
  events.set(MASTER_ID, master);
  const repaired = [];
  calendar.ensureTaskCorrelation = async (eventId, taskId, expectedTaskId, currentMapping, expectedEtag) => {
    assert.equal(eventId, MASTER_ID);
    assert.equal(taskId, TASK_ID);
    assert.equal(expectedTaskId, TASK_ID);
    assert.equal(currentMapping.masterEventId, MASTER_ID);
    assert.equal(expectedEtag, events.get(MASTER_ID).etag);
    const current = events.get(eventId);
    const shared = { ...(current.extendedProperties?.shared || {}), taskId, syncTaskId: taskId,
      syncSeriesId: taskId, syncEventId: eventId, syncMasterEventId: eventId, syncProfile: PROFILE,
      syncCalendarId: profiles[PROFILE].calendarId, syncSchemaVersion: "2" };
    const next = { ...current, etag: `correlation-${repaired.length + 1}`,
      extendedProperties: { ...current.extendedProperties, shared } };
    events.set(eventId, next);
    repaired.push(eventId);
    return structuredClone(next);
  };
  calendar.patchEventMetadataIfUnchanged = async (eventId, etag, patch) => {
    const current = events.get(eventId);
    assert.equal(current.etag, etag);
    const next = { ...current, ...patch, etag: `metadata-${repaired.length + 1}` };
    events.set(eventId, next);
    return structuredClone(next);
  };

  await sync.process(delivery(task, oldTask));

  assert.ok(repaired.length >= 1, "the missing link is repaired from the exact project mapping");
  assert.equal(events.get(MASTER_ID).extendedProperties.shared.taskId, TASK_ID);
  assert.equal(events.get(MASTER_ID).extendedProperties.shared.syncTaskId, TASK_ID);
  assert.equal(events.get(MASTER_ID).extendedProperties.shared.syncMasterEventId, MASTER_ID);
  assert.ok(state.audits.some(record => record.action === "todoist_calendar_series_correlation_recovered"));
});

test("unsupported Todoist recurrence edits leave the existing Calendar master and mapping intact", async () => {
  const oldTask = recurringTask("2026-09-14");
  const task = recurringTask("2026-09-14", "Water plants", "2026-09-14T10:09:00Z");
  task.due.string = "every other Monday";
  const { state, sync, upserts } = fixture();
  await sync.process(delivery(task, oldTask));
  assert.equal(upserts.length, 0, "unproven Phase B edit must not replace the master");
  assert.equal(state.mapping.masterEventId, MASTER_ID, "preserve the existing recurrence mapping");
  assert.equal(state.mapping.activeInstanceId, "instance-14", "unsupported edit leaves the existing mapping untouched");
  const record = state.audits.at(-1);
  assert.equal(record.action, "todoist_recurrence_unsupported_rule");
  assert.equal(record.detail.existingMirrorPreserved, true);
  assert.equal(record.detail.outcome, "source_left_unchanged");
});

test("new unsupported Todoist recurrence remains untouched with a non-blocking diagnostic", async () => {
  for (const [date, phrase] of [
    ["2026-09-14", "every other Monday"],
    ["2026-09-15", "every 2, 15, 27"],
    ["2026-09-15", "every quarter"],
  ]) {
    const task = recurringTask(date, "Water plants", "2026-09-14T11:00:00Z");
    task.due.string = phrase;
    const { state, sync, upserts } = fixture({ unlinked: true });
    await sync.process(delivery(task));
    assert.equal(upserts.length, 0, phrase);
    assert.equal(state.mapping, undefined, phrase);
    const record = state.audits.at(-1);
    assert.equal(record.action, "todoist_recurrence_unsupported_rule", phrase);
    assert.equal(record.detail.outcome, "source_left_unchanged", phrase);
  }
});

test("Phase B never overwrites a Todoist-owned Calendar master when DynamoDB mapping is absent", async () => {
  const task = recurringTask("2026-09-14", "Water plants edited", "2026-09-14T10:10:00Z");
  task.due.string = "every other Monday";
  const { state, sync, upserts } = fixture({ unmapped: true });
  await sync.process(delivery(task, undefined));
  assert.equal(upserts.length, 0);
  assert.equal(state.mapping, undefined);
  const record = state.audits.at(-1);
  assert.equal(record.action, "todoist_recurrence_unsupported_rule");
  assert.equal(record.detail.eventId, MASTER_ID);
});

function calendarDelivery(calendar, snapshot) {
  calendar.listDelta = async () => ({ items: [structuredClone(snapshot)] });
  return { id: "calendar-delta", kind: "calendar", profile: PROFILE, mode: "aws",
    receivedAt: "2026-09-14T11:00:00Z", headers: {}, body: "" };
}

for (const calendarOrigin of [true, false]) {
  const origin = calendarOrigin ? "Calendar" : "Todoist";
  test(`a delayed Calendar delta preserves a newer timed ${origin}-origin due edit without old_item`, async () => {
    const original = "2026-09-14T09:00:00+01:00";
    const before = recurringTask("2026-09-14", "Water plants", undefined, "every Monday at 9am");
    before.due = { ...before.due, datetime: "2026-09-14T08:00:00Z", timezone: "Europe/London" };
    const moved = { ...before, updated_at: "2026-09-14T10:15:00Z",
      due: { ...before.due, date: "2026-09-16", datetime: "2026-09-16T10:30:00Z", string: "every monday 09:00" } };
    const initialMapping = { ...mapping(), seriesId: calendarOrigin ? MASTER_ID : TASK_ID,
      ...(calendarOrigin ? { calendarProgressVersion: 1 } : {}),
      syncedTitle: before.content, syncedDescription: before.description,
      originalStart: original, activeEffectiveStart: original };
    const { state, sync, upserts, events, calendar, todoistUpdates } = fixture({
      calendarOrigin, timed: true, initialMapping, verifiedTask: before, legacyBaseline: true, workerEntry: true,
    });
    const active = events.get("instance-14");
    const next = events.get("instance-21");
    const masterRule = [...events.get(MASTER_ID).recurrence];
    const todoistUpdate = delivery(moved, undefined, null);

    await sync.process(calendarDelivery(calendar, active));
    assert.deepEqual(todoistUpdates, []);
    assert.ok(state.audits.some(entry => entry.action === "calendar_recurrence_active_todoist_due_preserved"));
    await sync.process(todoistUpdate);
    await sync.process(calendarDelivery(calendar, active));
    await sync.process(delivery(moved, undefined, null));
    assert.deepEqual(todoistUpdates, []);
    assert.deepEqual(upserts.map(entry => entry.id), [active.id]);
    assert.equal(events.get(active.id).start.dateTime, moved.due.datetime);
    assert.equal(events.get(active.id).end.dateTime, "2026-09-16T11:30:00.000Z");
    assert.deepEqual(events.get(active.id).originalStartTime, active.originalStartTime);
    assert.deepEqual(events.get(next.id), next);
    assert.deepEqual(events.get(MASTER_ID).recurrence, masterRule);
    assert.equal(state.mapping.taskId, TASK_ID);
    assert.equal(state.mapping.activeEffectiveStart, undefined);
    assert.equal(state.mapping.syncedDue, moved.due.datetime);
  });
}

test("an omitted old_item cannot mistake a native completion advance for a moved Calendar occurrence", async () => {
  const before = recurringTask("2026-09-14");
  const advanced = recurringTask("2026-09-21", before.content, "2026-09-14T10:05:00Z");
  const { sync, state, upserts } = fixture({ calendarOrigin: true, verifiedTask: before,
    initialMapping: { ...mapping(), seriesId: MASTER_ID, calendarProgressVersion: 1 } });
  await sync.process(delivery(advanced, undefined));
  assert.deepEqual(upserts, []);
  assert.equal(state.mapping.activeInstanceId, "instance-14");
  assert.equal(state.audits.at(-1).detail.reason, "due_matches_another_occurrence");
});

for (const [name, calendarUpdated, expected] of [
  ["newer Todoist edit wins", "2026-09-14T10:04:00Z", "2026-09-16"],
  ["newer Calendar edit wins", "2026-09-14T10:06:00Z", "2026-09-17"],
  ["Calendar wins equal timestamps", "2026-09-14T10:05:00Z", "2026-09-17"],
  ["Calendar wins without comparable timestamps", undefined, "2026-09-17"],
]) {
  test(`simultaneous occurrence moves: ${name}`, async () => {
    const before = recurringTask("2026-09-14");
    const todoistEdit = recurringTask("2026-09-16", before.content, "2026-09-14T10:05:00Z");
    const { sync, state, events, calendar } = fixture({ verifiedTask: before });
    const calendarEdit = { ...events.get("instance-14"), updated: calendarUpdated,
      start: { date: "2026-09-17" }, end: { date: "2026-09-18" } };
    events.set(calendarEdit.id, calendarEdit);
    await sync.process(delivery(todoistEdit, before));
    await sync.process(calendarDelivery(calendar, calendarEdit));
    assert.equal(events.get(calendarEdit.id).start.date, expected);
    assert.equal(currentTodoistTask.due.date, expected);
    assert.equal(state.mapping.activeEffectiveStart, undefined);
    assert.equal(state.mapping.originalStart, undefined);
  });
}

test("a newer Todoist due is never replayed from an older webhook", async () => {
  const before = recurringTask("2026-09-14");
  const stale = recurringTask("2026-09-16", before.content, "2026-09-14T10:05:00Z");
  const newer = recurringTask("2026-09-17", before.content, "2026-09-14T10:10:00Z");
  const { sync, state, upserts } = fixture({ verifiedTask: before });
  const admittedVersions = [];
  state.acceptTaskVersion = async (_profile, _taskId, version) => {
    if (admittedVersions.includes(version)) return false;
    admittedVersions.push(version);
    return true;
  };
  const staleDelivery = delivery(stale, before);
  currentTodoistTask = newer;
  await sync.process(staleDelivery);
  assert.deepEqual(admittedVersions, []);
  assert.deepEqual(upserts, []);
  assert.equal(state.audits.at(-1).detail.reason, "webhook_due_superseded");
  // The intervening Todoist value was never projected to Calendar.
  await sync.process(delivery(newer, stale));
  assert.deepEqual(upserts.map(entry => entry.payload.start.date), ["2026-09-17"]);
});

test("the same delivery retries the mapping commit after the Calendar write", async () => {
  const before = recurringTask("2026-09-14");
  const moved = recurringTask("2026-09-16", before.content, "2026-09-14T10:05:00Z");
  const { sync, state, todoist, upserts } = fixture({ verifiedTask: before });
  let admittedDelivery;
  state.acceptTaskVersion = async (_profile, _taskId, version, id) => {
    assert.equal(version, moved.updated_at);
    if (admittedDelivery !== undefined) return Boolean(id && id === admittedDelivery);
    admittedDelivery = id || "";
    return true;
  };
  const upsertComment = todoist.upsertProjectComment;
  todoist.upsertProjectComment = async () => { throw new Error("simulated project comment write failure"); };

  const item = delivery(moved, undefined);
  await assert.rejects(sync.process(item), { name: "SafeProviderReplayError" });
  assert.equal(state.mapping.syncedDue, "2026-09-14");
  todoist.upsertProjectComment = upsertComment;
  await sync.process(item);
  assert.equal(upserts.length, 1);
  assert.equal(state.mapping.activeEffectiveStart, undefined);
  assert.equal(state.audits.at(-1).detail.recoveredAppliedWrite, true);
});

test("a floating Todoist due uses the occurrence's Calendar timezone and preserves elapsed duration", async () => {
  const original = "2026-09-14T09:00:00+01:00";
  const before = recurringTask("2026-09-14");
  before.due = { ...before.due, datetime: "2026-09-14T08:00:00Z", timezone: "Europe/London" };
  const task = { ...before, updated_at: "2026-09-14T10:05:00Z",
    due: { ...before.due, date: "2026-10-24", datetime: "2026-10-24T19:30:00" } };
  const { sync, upserts, state } = fixture({ timed: true, verifiedTask: before,
    initialMapping: { ...mapping(), originalStart: original, activeEffectiveStart: original } });

  await sync.process(delivery(task, before));

  assert.equal(upserts.length, 1);
  assert.deepEqual(upserts[0].payload.start, { dateTime: "2026-10-24T18:30:00.000Z", timeZone: "Europe/London" });
  assert.deepEqual(upserts[0].payload.end, { dateTime: "2026-10-24T19:30:00.000Z", timeZone: "Europe/London" });
  assert.equal(state.mapping.originalStart, undefined);
});

test("worker routing sends a second move of an existing exception through the guarded occurrence writer", async () => {
  const before = recurringTask("2026-09-16", "Water plants", undefined, "every day");
  const task = recurringTask("2026-09-17", before.content, "2026-09-14T10:05:00Z", before.due.string);
  const { sync, state, events, upserts } = fixture({ workerEntry: true, verifiedTask: before,
    initialMapping: { ...mapping(), activeEffectiveStart: before.due.date } });
  const master = events.get(MASTER_ID);
  master.recurrence = ["RRULE:FREQ=DAILY"];
  master.extendedProperties.shared.todoistRecurrence = before.due.string;
  const active = events.get("instance-14");
  active.start = { date: before.due.date };
  active.end = { date: "2026-09-17" };

  await sync.process(delivery(task, before));

  assert.deepEqual(upserts.map(entry => entry.id), [active.id]);
  assert.equal(events.get(active.id).start.date, task.due.date);
  assert.equal(state.mapping.originalStart, undefined);
  assert.equal(state.audits.at(-1).action, "todoist_recurring_occurrence_rescheduled");
});

test("a Calendar-origin occurrence move merges independent series metadata edits", async () => {
  const before = recurringTask("2026-09-14");
  const task = { ...recurringTask("2026-09-16", before.content, "2026-09-14T10:05:00Z"),
    description: "New Todoist notes" };
  const initialMapping = { ...mapping(), seriesId: MASTER_ID, calendarProgressVersion: 1,
    syncedTitle: before.content, syncedDescription: before.description };
  const { sync, state, calendar, todoist, events, upserts } = fixture({
    calendarOrigin: true, initialMapping, verifiedTask: before, workerEntry: true,
  });
  const master = events.get(MASTER_ID);
  master.summary = "New Calendar title";
  calendar.patchEventMetadataIfUnchanged = async (id, etag, metadata) =>
    calendar.upsertEventIfUnchanged(metadata, id, etag);
  todoist.updateTaskMetadata = async (id, metadata) => {
    assert.equal(id, task.id);
    currentTodoistTask = { ...currentTodoistTask, ...metadata };
    return structuredClone(currentTodoistTask);
  };

  await sync.process(delivery(task, before));

  assert.deepEqual(upserts.map(entry => entry.id), ["instance-14", MASTER_ID]);
  assert.deepEqual(events.get(MASTER_ID).recurrence, ["RRULE:FREQ=WEEKLY;BYDAY=MO"]);
  assert.equal(events.get(MASTER_ID).summary, "New Calendar title");
  assert.equal(events.get(MASTER_ID).description, "New Todoist notes");
  assert.equal(currentTodoistTask.content, "New Calendar title");
  assert.equal(currentTodoistTask.description, "New Todoist notes");
  assert.equal(currentTodoistTask.due.date, "2026-09-16");
  assert.equal(state.mapping.activeEffectiveStart, undefined);
});
