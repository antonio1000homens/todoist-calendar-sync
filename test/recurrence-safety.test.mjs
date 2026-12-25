import { mirroredMetadataBaseline, mirroredMetadataHash } from "../dist/provider-sync-baseline.js";
import assert from "node:assert/strict";
import test from "node:test";
import { GoogleCalendar } from "../dist/providers.js";
import { CalendarCorrelationConflictError, ReconciliationItemError } from "../dist/reconciliation-diagnostics.js";
import { profiles } from "../dist/config.js";
import { mappingFromProjectMappingComment, parseMappingComment, serializeMappingComment } from "../dist/mapping-comments.js";
import { nativeRecurrenceShape, recurrenceEditWinner, Synchronizer, selectCalendarRecurrenceInstance, toCalendarEvent } from "../dist/sync.js";
import { calendarRecurrenceMatchesTodoist, calendarRuleMatches, selectNextEffectiveTodoistInstance, todoistRecurrenceToRrule } from "../dist/todoist-recurrence.js";
import { providerSyncBaseline } from "../dist/provider-sync-baseline.js";
import { sha256 } from "../dist/security.js";
import { SnapshotReconciler } from "../dist/reconciliation.js";
import { formatReconciliationOutcome } from "../dist/reconciliation-outcomes.js";
import { calendarOwnedRecurringTaskPayload, calendarOwnedTodoistRecurrence, verifiedCalendarOwnedRecurrence } from "../dist/calendar-owned-todoist-recurrence.js";

const PROFILE = "home";
const MASTER = "calendar-master";
const SERIES = "calendar-series";

test("stable series/task identity determines recurrence provider shape", () => {
  const mapping = { taskId: "same-provider-id", seriesId: "same-provider-id", calendarProgressVersion: 1 };
  assert.equal(nativeRecurrenceShape(mapping), "todoist", "legacy progress metadata no longer overrides stable identity");
  assert.equal(nativeRecurrenceShape({ taskId: "todoist-task", seriesId: "todoist-task" }), "todoist");
  assert.equal(nativeRecurrenceShape({ taskId: "todoist-task", seriesId: "calendar-series" }), "calendar");
  assert.equal(nativeRecurrenceShape({ taskId: "todoist-task", seriesId: "todoist-task", recurrenceOwner: "calendar" }), "todoist");
  assert.equal(nativeRecurrenceShape({ taskId: "todoist-task", seriesId: "calendar-series", recurrenceOwner: "todoist" }), "calendar");
});

test("same-field recurrence edits use the newest timestamp and choose Calendar for ties or missing evidence", () => {
  assert.equal(recurrenceEditWinner("2026-11-28T10:02:00Z", "2026-11-28T10:01:00Z"), "todoist");
  assert.equal(recurrenceEditWinner("2026-11-28T10:01:00Z", "2026-11-28T10:02:00Z"), "calendar");
  assert.equal(recurrenceEditWinner("2026-11-28T10:02:00Z", "2026-11-28T10:02:00Z"), "calendar");
  assert.equal(recurrenceEditWinner(undefined, undefined), "calendar");
  assert.equal(recurrenceEditWinner("not-a-timestamp", "2026-11-28T10:02:00Z"), "calendar");
});

function instance(id, start, end, status = "confirmed") {
  return {
    id,
    status,
    summary: "Recurring reminder",
    description: "",
    recurringEventId: MASTER,
    iCalUID: SERIES,
    originalStartTime: { date: start },
    start: { date: start },
    end: { date: end },
  };
}

function todoistInstance(masterId, taskId, id, logicalStart, effectiveStart = logicalStart, status = "confirmed") {
  return {
    id,
    status,
    summary: "Water plants",
    description: "",
    recurringEventId: masterId,
    originalStartTime: { date: logicalStart },
    start: { date: effectiveStart },
    end: { date: addDay(effectiveStart) },
    extendedProperties: {
      shared: {
        taskId,
        syncRecurrenceOwner: "todoist",
      },
    },
  };
}

function addDay(value) {
  const date = new Date(`${value}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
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
    ...(link.syncedTitle !== undefined ? { syncedTitle: link.syncedTitle } : {}),
    ...(link.syncedDescription !== undefined ? { syncedDescription: link.syncedDescription } : {}),
    ...(link.metadataBaseline ? { metadataBaseline: link.metadataBaseline } : {}),
    ...(link.todoistPhaseBVersion === 1 ? { todoistPhaseBVersion: 1 } : {}),
    ...(link.syncBaseline ? { syncBaseline: link.syncBaseline } : {}),
    ...(link.syncedDue ? { syncedDue: link.syncedDue } : {}),
    updatedAt: link.updatedAt,
  };
}

class FakeState {
  async syncBlocked() { return false; }
  async getMappingByTaskAnyProfile(taskId) { return this.mappingsByTask.get(taskId); }
  constructor(link) {
    this.operations = [];
    this.audits = [];
    this.tombstones = [];
    this.completedProjections = [];
    this.canonicalByEvent = new Set();
    this.links = link ? [persistedSeriesLink(link)] : [];
    this.mappingsByTask = new Map();
    this.mappingsByEvent = new Map();
    if (link) this.storeMapping(mappingFromLink(link));
  }

  storeMapping(mapping) {
    const stable = persistedSeriesMapping(mapping);
    this.mappingsByTask.set(stable.taskId, structuredClone(stable));
    this.mappingsByEvent.set(stable.eventId, structuredClone(stable));
  }

  async listRecurrenceLinks(profile) {
    return this.links.filter((link) => link.profile === profile).map((link) => structuredClone(link));
  }

  async getRecurrenceLink(profile, seriesId) {
    return this.links.find((link) => link.profile === profile && link.seriesId === seriesId);
  }

  async putRecurrenceLink(link) {
    this.operations.push(`put-link:${link.taskId}:${link.eventId}`);
    this.links = this.links.filter((item) => !(item.profile === link.profile && item.seriesId === link.seriesId));
    this.links.push(persistedSeriesLink(link));
  }

  async deleteRecurrenceLink(profile, seriesId) {
    this.operations.push(`delete-link:${seriesId}`);
    this.links = this.links.filter((link) => !(link.profile === profile && link.seriesId === seriesId));
  }

  async getMappingByTask(_profile, taskId) {
    return this.mappingsByTask.get(taskId);
  }

  async getMappingByEvent(_profile, eventId) {
    return this.mappingsByEvent.get(eventId);
  }

  async putMapping(mapping) {
    this.operations.push(`put-mapping:${mapping.taskId}:${mapping.eventId}`);
    this.storeMapping(mapping);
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
    const active = this.mappingsByTask.get(previous.taskId);
    const recurrence = this.links.find((item) => item.profile === previous.profile && item.seriesId === previous.seriesId);
    if (active?.eventId !== previous.eventId || recurrence?.eventId !== previous.eventId) return false;
    this.operations.push(`advance-mapping:${mapping.taskId}:${mapping.eventId}`);
    this.mappingsByEvent.delete(previous.eventId);
    if (previous.taskId !== mapping.taskId) this.mappingsByTask.delete(previous.taskId);
    this.storeMapping(mapping);
    this.links = this.links.filter((item) => !(item.profile === link.profile && item.seriesId === link.seriesId));
    this.links.push(persistedSeriesLink(link));
    return true;
  }

  async deleteMapping(mapping) {
    this.operations.push(`delete-mapping:${mapping.taskId}:${mapping.eventId}`);
    if (this.mappingsByTask.get(mapping.taskId)?.eventId === mapping.eventId) this.mappingsByTask.delete(mapping.taskId);
    if (this.mappingsByEvent.get(mapping.eventId)?.taskId === mapping.taskId) this.mappingsByEvent.delete(mapping.eventId);
  }

  async purgeEarlierCancelledCalendarOccurrence(link, occurrenceId, staleMapping) {
    const active = this.mappingsByEvent.get(link.activeInstanceId);
    if (!active || active.taskId !== link.taskId || active.seriesId !== link.seriesId
      || active.masterEventId !== link.masterEventId || occurrenceId === link.activeInstanceId) return false;
    const old = this.mappingsByEvent.get(occurrenceId);
    if ((old && (!staleMapping || staleMapping.eventId !== old.eventId
      || staleMapping.taskId !== old.taskId)) || (!old && !this.canonicalByEvent.has(occurrenceId))) return false;
    this.mappingsByEvent.delete(occurrenceId);
    if (old?.taskId !== link.taskId && this.mappingsByTask.get(old?.taskId)?.eventId === occurrenceId) {
      this.mappingsByTask.delete(old.taskId);
    }
    this.canonicalByEvent.delete(occurrenceId);
    this.operations.push(`purge-earlier:${occurrenceId}`);
    return true;
  }

  async mutationAllowed() { return true; }
  async recordMutation() { this.operations.push("record-mutation"); }
  async acceptTaskVersion() { return true; }
  async getCalendarProjectionTombstone() { return undefined; }
  async putCalendarProjectionTombstone(profile, taskId, sourceUpdatedAt) {
    this.tombstones.push({ profile, taskId, sourceUpdatedAt });
  }
  async deleteCalendarProjectionTombstone() {}
  async recordRecurrence() {}
  async getCompletedCalendarProjectionByEvent(profile, eventId) { return this.completedProjections.find((item) => item.profile === profile && item.eventId === eventId); }
  async listCompletedCalendarProjectionsByTask(profile, taskId) { return this.completedProjections.filter((item) => item.profile === profile && item.taskId === taskId); }
  async putCompletedCalendarProjection(projection) {
    const index = this.completedProjections.findIndex((item) => item.profile === projection.profile && item.eventId === projection.eventId);
    if (index >= 0) this.completedProjections[index] = structuredClone(projection); else this.completedProjections.push(structuredClone(projection));
  }
  async deleteCompletedCalendarProjection(projection) {
    this.completedProjections = this.completedProjections.filter((item) => !(item.profile === projection.profile && item.eventId === projection.eventId));
  }
  async getSyncToken() { return "sync-token"; }
  async putSyncToken() {}
  async deleteSyncToken() {}

  async audit(_profile, action, detail) {
    this.audits.push({ action, detail });
  }
}

function fakeClients(state, instances, tasks = new Map(), deltaEvent, extraEvents = []) {
  let created = 0;
  const createdByRequest = new Map();
  const calendarDeletes = [];
  const calendarUpserts = [];
  const calendarCorrelationWrites = [];
  const todoistDeletes = [];
  const todoistUpserts = [];
  const todoistRecurringUpdates = [];
  const projectComments = [];
  const mirrorProviderMapping = (content) => {
    const parsed = parseMappingComment({ id: "provider-mapping", project_id: profiles[PROFILE].todoistProjectId, content });
    if (!parsed || "error" in parsed) return;
    const mapping = mappingFromProjectMappingComment(parsed);
    const previous = state.mappingsByTask.get(mapping.taskId);
    state.storeMapping(mapping);
    if (mapping.seriesId) {
      const link = {
        profile: mapping.profile, owner: mapping.seriesId === mapping.taskId ? "todoist" : "calendar", seriesId: mapping.seriesId,
        masterEventId: mapping.masterEventId, activeInstanceId: mapping.activeInstanceId,
        originalStart: mapping.originalStart, activeEffectiveStart: mapping.activeEffectiveStart,
        calendarProgressVersion: mapping.calendarProgressVersion,
        completedThroughOriginalStart: mapping.completedThroughOriginalStart,
        taskId: mapping.taskId, eventId: mapping.eventId, updatedAt: mapping.updatedAt,
      };
      state.links = state.links.filter(item => !(item.profile === link.profile && item.seriesId === link.seriesId));
      state.links.push(link);
      if (previous && previous.activeInstanceId !== mapping.activeInstanceId && mapping.completedThroughOriginalStart)
        state.operations.push({ action: "advance-mapping", link: structuredClone(link) });
    }
  };
  const initialLink = state.links?.find(link => link.profile === PROFILE);
  if (initialLink) {
    const projectId = profiles[PROFILE].todoistProjectId;
    const initialMapping = { ...mappingFromLink(initialLink), projectId, calendarId: profiles[PROFILE].calendarId, mappingRevision: 1 };
    let content = serializeMappingComment(initialMapping, projectId);
    if (!initialMapping.calendarProgressVersion && !initialMapping.todoistPhaseBVersion && initialMapping.recurrenceOwner) {
      const [marker, payload] = content.split("\n");
      content = `${marker}\n${JSON.stringify({ ...JSON.parse(payload), recurrenceOwner: initialMapping.recurrenceOwner })}`;
    }
    projectComments.push({ id: "provider-mapping", project_id: projectId, content });
  }
  const events = new Map();
  for (const event of [...instances, ...extraEvents, ...(deltaEvent ? [deltaEvent] : [])]) {
    events.set(event.id, structuredClone(event));
  }
  if (!events.has(MASTER)) {
    events.set(MASTER, {
      id: MASTER, status: "confirmed", start: { date: "2026-09-06" },
      recurrence: ["RRULE:FREQ=WEEKLY"],
    });
  }
  const calendar = {
    async getTimeZone() { return "Europe/London"; },
    async listInstances() { return instances.map((event) => structuredClone(event)); },
    async listInstancesInWindow(_id, _start, _end) {
      // Legacy fixtures use dates decades ahead to prove progression independently
      // of wall clock time; bounded API arguments are tested separately.
      return instances.map((event) => structuredClone(event));
    },
    async listExplicitSeriesExceptions(masterId) {
      const master = events.get(masterId);
      if (!master) return [];
      const value = item => item?.dateTime || item?.date;
      const duration = item => {
        const start = value(item.start); const end = value(item.end);
        return start && end ? Date.parse(end) - Date.parse(start) : undefined;
      };
      return instances.filter(item => item.recurringEventId === masterId && (
        item.status === "cancelled"
        || value(item.originalStartTime) !== value(item.start)
        || item.summary !== master.summary
        || (item.description || "") !== (master.description || "")
        || (duration(master) !== undefined && duration(item) !== duration(master))
      )).map(item => structuredClone(item));
    },
    async listDelta() {
      return { items: deltaEvent ? [structuredClone(deltaEvent)] : [], nextSyncToken: "sync-next" };
    },
    async listTaskLinkInventory() {
      return [...events.values()].map(event => structuredClone(event));
    },
    async deleteEvent(id) {
      calendarDeletes.push(id);
      events.delete(id);
    },
    async patchEventMetadataIfUnchanged(id, etag, metadata) {
      const master = events.get(id);
      if (!master || master.etag !== etag) throw Object.assign(new Error("stale master"), { status: 412 });
      const next = { ...master, ...structuredClone(metadata), etag: `etag-${calendarUpserts.length + 1}` };
      events.set(id, next);
      calendarUpserts.push({ id, metadataOnly: true, metadata: structuredClone(metadata) });
      return structuredClone(next);
    },
    async updateSharedEventPropertiesIfUnchanged(id, etag, sharedChanges) {
      const event = events.get(id);
      if (!event || event.etag !== etag) throw Object.assign(new Error("stale shared properties"), { status: 412 });
      const shared = { ...(event.extendedProperties?.shared || {}) };
      for (const [key, value] of Object.entries(sharedChanges)) {
        if (value === null) delete shared[key]; else shared[key] = value;
      }
      const updated = { ...event, etag: `${etag}-cleaned`, extendedProperties: { ...event.extendedProperties, shared } };
      events.set(id, updated);
      return structuredClone(updated);
    },
    async upsertEvent(payload, existingId) {
      const id = existingId || payload.id || `calendar-created-${calendarUpserts.length + 1}`;
      const stored = { ...structuredClone(payload), id, status: "confirmed" };
      events.set(id, stored);
      calendarUpserts.push({ id, payload: structuredClone(payload), existingId });
      return structuredClone(stored);
    },
    async upsertEventIfUnchanged(payload, existingId, etag) {
      const current = events.get(existingId);
      if (!current || current.etag !== etag) throw Object.assign(new Error("stale event"), { status: 412 });
      const stored = { ...current, ...structuredClone(payload), id: existingId,
        etag: `etag-${calendarUpserts.length + 1}`, status: "confirmed" };
      events.set(existingId, stored);
      calendarUpserts.push({ id: existingId, payload: structuredClone(payload), existingId, ifMatch: etag });
      return structuredClone(stored);
    },
    async findByTodoistTaskId(taskId) {
      return [...events.values()].find((event) => event.extendedProperties?.shared?.taskId === taskId);
    },
    async ensureTaskCorrelation(eventId, taskId, _expectedTaskId, mapping) {
      const event=events.get(eventId);
      const shared={...(event.extendedProperties?.shared||{}),taskId,
        syncSchemaVersion:"2",syncProfile:PROFILE,syncCalendarId:profiles[PROFILE].calendarId,
        syncTaskId:taskId,syncEventId:eventId,syncSeriesId:mapping.seriesId,
        syncMasterEventId:mapping.masterEventId};
      const previousShared = event.extendedProperties?.shared || {};
      if (Object.entries(shared).some(([key, value]) => previousShared[key] !== value)
        || Object.keys(previousShared).some(key => !(key in shared)))
        calendarCorrelationWrites.push({ eventId, shared: structuredClone(shared) });
      const stored={...event,extendedProperties:{...event.extendedProperties,shared}};
      events.set(eventId,stored);
      return structuredClone(stored);
    },
    async listLinkedEventsByTodoistTaskId(taskId) {
      return [...events.values()].filter((event) => event.extendedProperties?.shared?.taskId === taskId)
        .map((event) => structuredClone(event));
    },
    async getEvent(id) {
      const found = events.get(id);
      if (!found) { const error = new Error("not found"); error.status = 404; throw error; }
      return structuredClone(found);
    },
  };
  const todoist = {
    async listProjectComments(projectId) { return projectComments.filter(comment => comment.project_id === projectId
      && comment.is_deleted !== true).map(comment => structuredClone(comment)); },
    async upsertProjectComment(projectId, content, existingId) {
      const id = existingId || "provider-mapping";
      const comment = { id, project_id: projectId, content };
      const index = projectComments.findIndex(item => item.id === id);
      if (index >= 0) projectComments[index] = comment; else projectComments.push(comment);
      mirrorProviderMapping(content);
      return structuredClone(comment);
    },
    async updateComment(commentId, content) {
      const index = projectComments.findIndex(item => item.id === commentId);
      if (index < 0) throw new Error("missing comment");
      projectComments[index] = { ...projectComments[index], content };
      mirrorProviderMapping(content);
      return structuredClone(projectComments[index]);
    },
    async getComment(commentId) {
      const comment = projectComments.find(item => item.id === commentId);
      if (!comment) throw Object.assign(new Error("missing comment"), { status: 404 });
      return structuredClone(comment);
    },
    async deleteComment(commentId) {
      const index = projectComments.findIndex(item => item.id === commentId);
      if (index >= 0) projectComments[index] = { ...projectComments[index], is_deleted: true };
    },
    async getTimeZone() { return "Europe/London"; },
    async getTask(id) {
      if (!tasks.has(id)) { const error = new Error("not found"); error.status = 404; throw error; }
      return structuredClone(tasks.get(id));
    },
    async deleteTask(id) {
      state.operations.push(`delete-task:${id}`);
      todoistDeletes.push(id);
      tasks.delete(id);
    },
    async upsertTask(payload, existingId) {
      const id = existingId || `created-${++created}`;
      const stored = { id, ...structuredClone(payload), project_id: profiles[PROFILE].todoistProjectId };
      state.operations.push(`upsert-task:${id}`);
      todoistUpserts.push({ id, payload: structuredClone(payload), existingId });
      tasks.set(id, stored);
      return stored;
    },
    async createTaskOnce(payload, requestKey) {
      if (createdByRequest.has(requestKey)) return structuredClone(tasks.get(createdByRequest.get(requestKey)));
      const id = `created-${++created}`;
      const stored = { id, ...structuredClone(payload), project_id: profiles[PROFILE].todoistProjectId };
      createdByRequest.set(requestKey, id);
      tasks.set(id, stored);
      todoistUpserts.push({ id, requestKey, payload: structuredClone(payload) });
      state.operations.push(`create-task-once:${id}`);
      return structuredClone(stored);
    },
    async updateTaskMetadata(id, metadata) {
      const current = tasks.get(id);
      if (!current) throw Object.assign(new Error("missing"), { status: 404 });
      const stored = { ...structuredClone(current), ...structuredClone(metadata) };
      tasks.set(id, stored);
      state.operations.push(`update-task-metadata:${id}`);
      return structuredClone(stored);
    },
    async updateRecurringOccurrence(task, occurrence) {
      const concrete = occurrence.due?.datetime || occurrence.due?.date;
      const stored = {
        ...structuredClone(task),
        content: occurrence.content,
        description: occurrence.description || "",
        due: {
          ...structuredClone(task.due),
          date: concrete,
          ...(occurrence.due?.datetime ? { datetime: occurrence.due.datetime } : { datetime: undefined }),
          timezone: occurrence.due?.timezone || task.due?.timezone,
          string: task.due?.string,
          is_recurring: true,
        },
      };
      state.operations.push(`update-recurring-task:${task.id}:${concrete}`);
      todoistRecurringUpdates.push({ taskId: task.id, occurrence: structuredClone(occurrence), stored: structuredClone(stored) });
      tasks.set(task.id, stored);
      return structuredClone(stored);
    },
    async listTasks() { return [...tasks.values()].map((task) => structuredClone(task)); },
    async findComment() { return undefined; },
    async upsertComment() { return { id: "comment" }; },
  };
  return { calendar, todoist, calendarDeletes, calendarUpserts, calendarCorrelationWrites, todoistDeletes, todoistUpserts, todoistRecurringUpdates, tasks, events, projectComments };
}

function linkFor(active, taskId = "task-current") {
  return {
    profile: PROFILE,
    owner: "calendar",
    seriesId: SERIES,
    masterEventId: MASTER,
    syncedDue: active.start.date,
    taskId,
    eventId: MASTER,
    updatedAt: "2026-09-06T00:00:00Z",
  };
}

test("reconciliation restores a missing six-week Calendar rule on its verified mapped event", async () => {
  const taskId = "six-week-wednesday-task";
  const task = {
    id: taskId, project_id: profiles[PROFILE].todoistProjectId, content: "Change beds and towels", description: "",
    due: { date: "2026-12-09", string: "every 6 weeks Wed", is_recurring: true },
    updated_at: "2026-12-18T09:00:00Z",
  };
  const master = {
    id: MASTER, iCalUID: SERIES, etag: "missing-rule-v1", status: "confirmed",
    summary: task.content, description: "", start: { date: "2026-10-28" }, end: { date: "2026-10-29" },
    extendedProperties: { shared: {
      syncSchemaVersion: "2", syncProfile: PROFILE, syncCalendarId: profiles[PROFILE].calendarId,
      taskId, syncTaskId: taskId, syncEventId: MASTER, syncMasterEventId: MASTER, syncSeriesId: taskId,
    } },
  };
  const state = new FakeState({ profile: PROFILE, taskId, eventId: MASTER, seriesId: taskId,
    masterEventId: MASTER, owner: "todoist", updatedAt: "2026-12-18T09:00:00Z" });
  const clients = fakeClients(state, [], new Map([[taskId, task]]), undefined, [master]);
  const sync = new Synchronizer(state, undefined, async () => clients);

  const first = await sync.reconcile(PROFILE);
  assert.equal(first.repaired, 1, JSON.stringify({ first, audits: state.audits }));
  assert.deepEqual(clients.events.get(MASTER).recurrence,
    ["RRULE:FREQ=WEEKLY;INTERVAL=6;BYDAY=WE"]);
  assert.equal(clients.calendarUpserts.length, 1);
  assert.equal(clients.events.get(MASTER).start.date, "2026-10-28");

  const second = await sync.reconcile(PROFILE);
  assert.equal(second.repaired, 0);
  assert.equal(second.converged, 1);
  assert.equal(clients.calendarUpserts.length, 1, "a repeated reconciliation does not rewrite the rule");
  assert.equal(clients.events.get(MASTER).recurrence[0], "RRULE:FREQ=WEEKLY;INTERVAL=6;BYDAY=WE");
});

function todoistOwnedLink(master, active, taskId = "task-recurring") {
  return {
    profile: PROFILE,
    owner: "todoist",
    todoistPhaseBVersion: 1,
    seriesId: taskId,
    masterEventId: master.id,
    syncedDue: active?.start?.dateTime || active?.start?.date || master.start.dateTime || master.start.date,
    taskId,
    eventId: master.id,
    updatedAt: "2026-09-06T00:00:00Z",
  };
}

for (const completed of [false, true]) for (const legacyMetadata of [false, true]) for (const occurrenceLinked of [false, true]) for (const invalidOccurrence of occurrenceLinked ? ["", "missing", "wrong parent", "missing etag"] : [""]) test(`BAU handles an expired series (${completed ? "completed" : "open"}${legacyMetadata ? ", legacy metadata" : ""}${occurrenceLinked ? ", occurrence linked" : ""}${invalidOccurrence ? `, ${invalidOccurrence}` : ""})`, async () => {
  const taskId = "expired-calendar-task";
  const updatedAt = "2026-12-01T10:00:00.000Z";
  const link = { profile: PROFILE, owner: "calendar", taskId, eventId: occurrenceLinked ? "expired-0" : MASTER, masterEventId: MASTER,
    seriesId: SERIES, updatedAt };
  const state = new FakeState(link);
  const stateMapping = { ...mappingFromLink(link), projectId: profiles[PROFILE].todoistProjectId,
    calendarId: profiles[PROFILE].calendarId, projectCommentId: "provider-mapping", mappingRevision: 1,
    recurrenceOwner: "calendar" };
  if (legacyMetadata) {
    delete stateMapping.projectCommentId;
    delete stateMapping.mappingRevision;
  }
  state.storeMapping(stateMapping);
  state.beginMappingRetirement = async (_mapping, input) => { assert.equal(input.kind, "expired"); return "expired-lease"; };
  state.endMappingRetirement = async (_taskId, token) => assert.equal(token, "expired-lease");
  state.retireNaturallyExpiredSeriesMapping = async (mapping, observedLink, token) => {
    assert.equal(mapping.taskId, taskId); assert.equal(observedLink.seriesId, SERIES); assert.equal(token, "expired-lease");
    await state.deleteMapping(mapping); await state.deleteRecurrenceLink(PROFILE, SERIES); return true;
  };
  const shared = { syncSchemaVersion: "2", syncProfile: PROFILE, syncCalendarId: profiles[PROFILE].calendarId,
    taskId, syncTaskId: taskId, syncEventId: MASTER, syncMasterEventId: MASTER, syncSeriesId: SERIES };
  const master = { id: MASTER, iCalUID: SERIES, status: "confirmed", etag: "expired-master-v1",
    summary: "Recurring reminder", description: "", start: { date: "2026-11-27" }, end: { date: "2026-11-28" },
    recurrence: ["RRULE:FREQ=WEEKLY;COUNT=2"], extendedProperties: { shared } };
  const instances = ["2026-11-27", "2026-12-04"].map((date, index) => ({ ...instance(`expired-${index}`, date, addDay(date)),
    etag: `expired-instance-${index}`, extendedProperties: { shared: { ...shared, syncEventId: `expired-${index}` } } }));
  const clients = fakeClients(state, instances, new Map(), undefined, [master]);
  if (occurrenceLinked) {
    // Legacy state predates the independently updated provider comment.
    state.storeMapping({ ...stateMapping, updatedAt: "2026-11-19T10:00:00.000Z" });
  }
  clients.calendar.listInstances = async masterId => instances.filter(event => event.recurringEventId === masterId && (invalidOccurrence !== "missing" || event.id !== "expired-0"))
    .map(event => {
      const current = structuredClone(clients.events.get(event.id));
      if (event.id === "expired-0" && invalidOccurrence === "wrong parent") current.recurringEventId = "other-master";
      if (event.id === "expired-0" && invalidOccurrence === "missing etag") delete current.etag;
      return current;
    });
  const task = { id: taskId, project_id: profiles[PROFILE].todoistProjectId, content: "Recurring reminder",
    description: "", is_completed: completed, ...(completed ? { completed_at: "2026-12-05T00:00:00Z" } : {}),
    updated_at: "2026-12-05T00:00:00Z" };
  const originalGetTask = clients.todoist.getTask;
  let taskLookups = 0;
  clients.todoist.getTask = async id => {
    if (id !== taskId) return originalGetTask(id);
    taskLookups++;
    return structuredClone(task);
  };
  const sync = new Synchronizer(state, undefined, async () => clients);
  let retirementAttempted = false;
  const retirementResults = [];
  const retire = sync.retireNaturallyExpiredCalendarSeries.bind(sync);
  sync.retireNaturallyExpiredCalendarSeries = async (...args) => { retirementAttempted = true; const result = await retire(...args); retirementResults.push(result); return result; };
  const result = await sync.reconcile(PROFILE);
  assert.equal(retirementAttempted, true, JSON.stringify(clients.projectComments));
  if (invalidOccurrence) {
    assert.deepEqual(retirementResults, [false]);
    assert.ok(state.audits.some(item => item.action === "calendar_recurrence_natural_expiry_deferred"
      && item.detail.reason === "series_inventory_or_boundary_unverified"));
    assert.equal(state.mappingsByTask.has(taskId), true);
    assert.equal(clients.projectComments[0].is_deleted, undefined);
    return;
  }
  assert.deepEqual(retirementResults, [true], JSON.stringify({ audits: state.audits, operations: state.operations }));
  assert.equal(taskLookups, 0, "natural expiry is decided before any task status lookup");
  assert.equal(result.total, 0, JSON.stringify({ result, audits: state.audits }));
  assert.equal(result.unsupported + result.excluded + result.blocked + result.stale + result.unverified, 0);
  assert.equal(state.mappingsByTask.has(taskId), false);
  assert.equal(state.links.some(item => item.seriesId === SERIES), false);
  assert.equal(clients.todoistDeletes.length, 0);
  assert.equal(clients.todoistUpserts.length, 0);
  assert.equal(clients.events.get(MASTER).recurrence[0], "RRULE:FREQ=WEEKLY;COUNT=2");
  assert.equal(clients.events.get(MASTER).status, "confirmed");
  assert.equal(clients.events.get("expired-0").status, "confirmed");
  assert.equal(clients.events.get(MASTER).extendedProperties.shared.taskId, undefined);
  assert.equal(clients.projectComments[0].is_deleted, true);
  assert.equal(state.audits.filter(item => item.action === "calendar_recurrence_naturally_expired_series_retired").length, 1);
  const repeated = await new Synchronizer(state, undefined, async () => clients).reconcile(PROFILE);
  assert.equal(repeated.total, 0);
  assert.equal(state.audits.filter(item => item.action === "calendar_recurrence_naturally_expired_series_retired").length, 1);
});

test("selector keeps the linked occurrence until it actually ends", () => {
  const current = instance("current", "2099-01-01", "2099-01-02");
  const next = instance("next", "2100-01-01", "2100-01-02");
  const selected = selectCalendarRecurrenceInstance([current, next], undefined, Date.parse("2098-12-01T00:00:00Z"), "Europe/London");
  assert.equal(selected?.id, "current");
});

test("selector skips expired history and chooses one current or future occurrence", () => {
  const expired = instance("expired", "2000-01-01", "2000-01-02");
  const current = instance("current", "2099-01-01", "2099-01-02");
  const later = instance("later", "2100-01-01", "2100-01-02");
  assert.equal(selectCalendarRecurrenceInstance([expired, current, later], undefined, Date.parse("2026-09-06T00:00:00Z"), "Europe/London")?.id, "current");
});

test("repeated reconciliation cannot walk through future occurrences", async () => {
  const current = instance("current", "2099-01-01", "2099-01-02");
  const next = instance("next", "2100-01-01", "2100-01-02");
  const link = linkFor(current);
  const state = new FakeState(link);
  const tasks = new Map([[link.taskId, { id: link.taskId, content: current.summary, description: "", due: { date: current.start.date } }]]);
  const clients = fakeClients(state, [current, next], tasks);
  const sync = new Synchronizer(state, undefined, async () => clients);

  await sync.reconcile(PROFILE);
  await sync.reconcile(PROFILE);

  assert.deepEqual(clients.todoistDeletes, []);
  assert.deepEqual(clients.todoistUpserts, []);
  assert.equal(state.links[0].activeInstanceId, undefined);
});

test("scheduled reconciliation bootstraps provider correlation without advancing an overdue incomplete task", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-10-26T12:00:00Z") });
  const current = instance("oct-21", "2026-10-21", "2026-10-22");
  const successor = instance("oct-28", "2026-10-28", "2026-10-29");
  const link = { ...linkFor(current), calendarProgressVersion: 1 };
  const state = new FakeState(link);
  const tasks = new Map([[link.taskId, { id: link.taskId, project_id: profiles[PROFILE].todoistProjectId, content: current.summary,
    due: { date: "2026-10-21", string: "every Wednesday starting 21 Oct 2026", is_recurring: true },
  }]]);
  const clients = fakeClients(state, [current, successor], tasks);
  clients.events.set(MASTER, { id: MASTER, status: "confirmed", summary: current.summary,
    start: { date: "2026-10-21" }, recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=WE"], etag: "master-etag",
    extendedProperties: { shared: { taskId: link.taskId } } });
  clients.calendar.ensureTaskCorrelation = async (eventId, taskId, _expectedTaskId, mapping) => {
    const event = clients.events.get(eventId);
    const shared = { ...(event.extendedProperties?.shared || {}), taskId,
      syncSchemaVersion: "2", syncProfile: PROFILE, syncCalendarId: profiles[PROFILE].calendarId,
      syncTaskId: taskId, syncEventId: eventId, syncSeriesId: mapping.seriesId,
      syncMasterEventId: mapping.masterEventId };
    const updated = { ...event, extendedProperties: { ...event.extendedProperties, shared }, etag: "master-etag-2" };
    clients.events.set(eventId, updated);
    return structuredClone(updated);
  };
  clients.calendar.listInstances = async () => { throw new Error("unbounded expansion forbidden"); };
  const recurrenceSummary = await new Synchronizer(state, undefined, async () => clients).reconcile(PROFILE);
  assert.equal(recurrenceSummary.total, 1);
  assert.equal(recurrenceSummary.converged + recurrenceSummary.repaired + recurrenceSummary.unsupported
    + recurrenceSummary.excluded + recurrenceSummary.blocked + recurrenceSummary.stale
    + recurrenceSummary.unverified, recurrenceSummary.total);
  assert.equal(clients.todoistRecurringUpdates.length, 0, "elapsed time alone does not complete the represented task");
  assert.deepEqual(clients.todoistDeletes, []);
  assert.deepEqual(clients.todoistUpserts, []);
  assert.equal(state.links[0].taskId, link.taskId);
  assert.equal(state.links[0].activeInstanceId, undefined);
  assert.equal(tasks.get(link.taskId).due.is_recurring, true);
  assert.equal(tasks.get(link.taskId).due.date, current.start.date);
});

test("scheduled reconciliation applies the Calendar recurrence when same-field edit timestamps tie", async () => {
  const current = instance("tie-current", "2099-01-01", "2099-01-02");
  const next = instance("tie-next", "2099-01-15", "2099-01-16");
  const link = { ...linkFor(current), calendarProgressVersion: 1 };
  const state = new FakeState(link);
  const oldTask = { id: link.taskId, content: current.summary, description: "",
    project_id: profiles[PROFILE].todoistProjectId, updated_at: "2098-12-01T10:00:00Z",
    due: { date: "2099-01-01", string: "every week", is_recurring: true } };
  const task = { ...oldTask, updated_at: "2098-12-02T10:00:00Z",
    due: { ...oldTask.due, string: "every 3 weeks" } };
  const originalMaster = { id: MASTER, iCalUID: SERIES, status: "confirmed", summary: current.summary,
    description: "", start: structuredClone(current.start), end: structuredClone(current.end),
    recurrence: ["RRULE:FREQ=WEEKLY"], etag: "tie-master-v1", updated: "2098-12-01T10:00:00Z" };
  link.syncBaseline = providerSyncBaseline(oldTask, current, originalMaster);
  state.links[0].syncBaseline = link.syncBaseline;
  state.storeMapping({ ...mappingFromLink(link), projectId: profiles[PROFILE].todoistProjectId,
    calendarId: profiles[PROFILE].calendarId, syncBaseline: link.syncBaseline });
  const master = { ...originalMaster, recurrence: ["RRULE:FREQ=WEEKLY;INTERVAL=2"],
    etag: "tie-master-v2", updated: task.updated_at };
  const tasks = new Map([[task.id, task]]);
  const clients = fakeClients(state, [current, next], tasks, undefined, [master]);
  const result = await new Synchronizer(state, undefined, async () => clients).reconcile(PROFILE);

  assert.equal(result.unverified, 0, JSON.stringify({ result, audits: state.audits }));
  assert.equal(result.blocked, 0, JSON.stringify({ result, audits: state.audits }));
  assert.equal(clients.todoistUpserts.length, 1,
    `the exact mapped task receives Calendar's tied recurrence edit: ${JSON.stringify({ result, audits: state.audits })}`);
  assert.equal(tasks.get(task.id).id, task.id);
  assert.equal(todoistRecurrenceToRrule(tasks.get(task.id), { start: current.start.date }), master.recurrence[0]);
  assert.equal(state.audits.some(entry => entry.action === "calendar_snapshot_recurring_identity_conflict"), false);
});

test("Calendar series rule edit updates the exact native Todoist task in place", async () => {
  const current = instance("yearly-current", "2099-01-01", "2099-01-02");
  const next = instance("yearly-next", "2100-01-01", "2100-01-02");
  const link = { ...linkFor(current), calendarNativeRecurring: true };
  const state = new FakeState(link);
  const task = {
    id: link.taskId, content: current.summary, description: "",
    project_id: profiles[PROFILE].todoistProjectId,
    due: { date: current.start.date, string: "every week", is_recurring: true },
  };
  const tasks = new Map([[task.id, task]]);
  const master = {
    id: MASTER, iCalUID: SERIES, status: "confirmed", summary: current.summary,
    description: "", start: structuredClone(current.start), end: structuredClone(current.end),
    recurrence: ["RRULE:FREQ=YEARLY"], etag: "master-etag",
  };
  link.syncBaseline = providerSyncBaseline(task, current, { ...master,
    recurrence: ["RRULE:FREQ=WEEKLY"] });
  state.links[0].syncBaseline = link.syncBaseline;
  state.storeMapping({ ...mappingFromLink(link), projectId: profiles[PROFILE].todoistProjectId,
    calendarId: profiles[PROFILE].calendarId });
  const clients = fakeClients(state, [current, next], tasks, undefined, [master]);
  clients.todoist.listTasks = async () => { throw new Error("exact provider mapping must not trigger candidate inventory"); };
  const sync = new Synchronizer(state, undefined, async () => clients);
  assert.ok((await sync.providerMappingByTask(PROFILE, task.id, clients.todoist))?.syncBaseline);

  await sync.applyCalendarSeries({ id: "calendar-rule-edit", kind: "calendar", profile: PROFILE,
    mode: "aws", receivedAt: "2026-10-26T12:00:00Z", headers: {}, body: "" }, master, clients.todoist);

  assert.equal(clients.todoistUpserts.length, 1, JSON.stringify(state.audits));
  assert.equal(clients.todoistUpserts[0].existingId, task.id);
  assert.equal(tasks.get(task.id).id, task.id);
  assert.equal(tasks.get(task.id).due.is_recurring, true);
  assert.match(tasks.get(task.id).due.string, /starting 1 Jan 2099/i);
  assert.equal(state.links[0].taskId, task.id);
  assert.equal(state.audits.some((entry) => entry.action === "calendar_recurrence_rule_updated_todoist"
    && entry.detail.taskId === task.id), true);
  assert.equal(state.audits.some((entry) => entry.action === "calendar_snapshot_recurring_identity_conflict"), false);
});

test("Calendar-owned four-week rule accepts a moved historical occurrence and stays a no-op", async () => {
  const taskId = "four-week-moved-occurrence-task";
  const master = { id: MASTER, iCalUID: SERIES, status: "confirmed", etag: "four-week-master-v1",
    updated: "2026-12-15T17:00:00Z", summary: "Four-week review", description: "Keep series notes",
    start: { dateTime: "2026-12-03T10:00:00+00:00", timeZone: "Europe/London" },
    end: { dateTime: "2026-12-03T11:00:00+00:00", timeZone: "Europe/London" },
    recurrence: ["RRULE:FREQ=WEEKLY;INTERVAL=4;BYDAY=TH"],
    extendedProperties: { shared: { taskId, syncSeriesId: SERIES, syncMasterEventId: MASTER,
      syncProfile: PROFILE, syncCalendarId: profiles[PROFILE].calendarId, syncTaskId: taskId,
      syncEventId: MASTER, syncSchemaVersion: "2" } } };
  const active = { id: "four-week-instance-dec31", status: "confirmed", recurringEventId: MASTER,
    iCalUID: SERIES, etag: "four-week-instance-v1",
    originalStartTime: { dateTime: "2026-12-31T10:00:00+00:00" },
    start: { dateTime: "2027-01-08T10:00:00+00:00", timeZone: "Europe/London" },
    end: { dateTime: "2027-01-08T11:00:00+00:00", timeZone: "Europe/London" },
    summary: master.summary, description: master.description };
  const task = { id: taskId, project_id: profiles[PROFILE].todoistProjectId,
    content: master.summary, description: master.description, updated_at: "2026-12-15T17:01:00Z",
    due: { datetime: "2027-01-08T10:00:00+00:00", timezone: "Europe/London",
      string: "every 4 weeks at 10am", is_recurring: true } };
  const link = { ...linkFor(active, taskId), syncedTitle: task.content, syncedDescription: task.description,
    syncedDue: task.due.datetime, activeInstanceId: active.id,
    originalStart: active.originalStartTime.dateTime, activeEffectiveStart: active.start.dateTime };
  link.syncBaseline = providerSyncBaseline(task, active, master);
  const state = new FakeState(link);
  state.storeMapping({ ...mappingFromLink(link), projectId: task.project_id, calendarId: profiles[PROFILE].calendarId });
  state.links[0].syncBaseline = structuredClone(link.syncBaseline);
  const tasks = new Map([[task.id, structuredClone(task)]]);
  const clients = fakeClients(state, [active], tasks, undefined, [master]);
  const sync = new Synchronizer(state, undefined, async () => clients);
  const delivery = { id: "four-week-calendar-only-replay", kind: "todoist", profile: PROFILE,
    mode: "aws", receivedAt: "2026-12-15T17:02:00Z", headers: {},
    body: JSON.stringify({ event_name: "item:updated", event_data: task,
      event_data_extra: { update_intent: "item_updated" } }) };
  await sync.process(delivery);
  assert.equal(state.audits.some(entry => entry.action === "calendar_owned_todoist_recurrence_requires_review"
    && entry.detail.reason === "native_rule_changed_or_unsupported"), false, JSON.stringify(state.audits));
  assert.equal(clients.calendarUpserts.length, 0);
  assert.equal(clients.todoistUpserts.length, 0);
  assert.equal(tasks.get(taskId).id, taskId);
  assert.equal(tasks.get(taskId).due.datetime, "2027-01-08T10:00:00+00:00");
  const resolvedMapping = await sync.providerMappingByTask(PROFILE, taskId, clients.todoist);
  assert.ok(resolvedMapping?.originalStart?.startsWith("2026-12-31"));
  assert.equal(await sync.verifyTodoistSeriesPair(PROFILE, taskId, MASTER, clients.calendar, clients.todoist, {
    taskUpdatedAt: task.updated_at, masterUpdated: master.updated, mapping: resolvedMapping,
  }), "converged", "readback verifies recurrence against the moved exception's immutable original start");
  const commentBeforeReplay = clients.projectComments[0].content;
  await sync.process({ ...delivery, id: "four-week-no-op-replay" });
  assert.equal(clients.calendarUpserts.length, 0);
  assert.equal(clients.todoistUpserts.length, 0);
  assert.equal(clients.projectComments[0].content, commentBeforeReplay);

  const changedWithoutOldItem = { ...task, updated_at: "2026-12-15T17:03:00Z",
    due: { ...task.due, string: "every 3 weeks at 10am" } };
  tasks.set(taskId, changedWithoutOldItem);
  await sync.process({ ...delivery, id: "four-week-unsupported-task-rule",
    body: JSON.stringify({ event_name: "item:updated", event_data: changedWithoutOldItem,
      event_data_extra: { update_intent: "item_updated" } }) });
  const unsupported = state.audits.find(entry => entry.action === "calendar_recurrence_todoist_rule_unsupported"
    && entry.detail.reason === "native_rule_changed_or_unsupported");
  assert.equal(unsupported?.detail.nonBlocking, true);
  assert.equal(unsupported?.detail.outcome, "source_left_unchanged");
  assert.equal(state.audits.some(entry => entry.action === "calendar_owned_todoist_recurrence_requires_review"
    && entry.detail.reason === "native_rule_changed_or_unsupported"), false);
  assert.equal(clients.calendarUpserts.length, 0);
  assert.equal(clients.todoistUpserts.length, 0);

  clients.events.set(MASTER, { ...master, recurrence: [] });
  await sync.process({ ...delivery, id: "four-week-master-rule-removed",
    body: JSON.stringify({ event_name: "item:updated", event_data: changedWithoutOldItem,
      event_data_extra: { update_intent: "item_updated" } }) });
  const missingRule = state.audits.find(entry => entry.action === "calendar_recurrence_todoist_rule_unsupported"
    && entry.detail.reason === "calendar_master_rule_missing_or_changed");
  assert.equal(missingRule?.detail.nonBlocking, true);
  assert.equal(state.audits.some(entry => entry.action === "calendar_owned_todoist_recurrence_requires_review"
    && entry.detail.reason === "missing_or_changed_recurring_rule"), false);
  assert.equal(clients.calendarUpserts.length, 0);
  assert.equal(clients.todoistUpserts.length, 0);
});

test("ordinary reconciliation normalizes a verified legacy occurrence-linked series mapping", async () => {
  const taskId = "legacy-occurrence-linked-task";
  const active = { id: "legacy-active-occurrence", status: "confirmed", recurringEventId: MASTER,
    iCalUID: SERIES, etag: "legacy-occurrence-v1",
    originalStartTime: { dateTime: "2026-12-31T10:00:00+00:00" },
    start: { dateTime: "2027-01-08T10:00:00+00:00", timeZone: "Europe/London" },
    end: { dateTime: "2027-01-08T11:00:00+00:00", timeZone: "Europe/London" },
    summary: "Legacy recurring item", description: "" };
  const master = { id: MASTER, iCalUID: SERIES, status: "confirmed", etag: "legacy-master-v1",
    updated: "2026-12-15T17:00:00Z", summary: active.summary, description: "",
    start: { dateTime: "2026-12-03T10:00:00+00:00", timeZone: "Europe/London" },
    end: { dateTime: "2026-12-03T11:00:00+00:00", timeZone: "Europe/London" },
    recurrence: ["RRULE:FREQ=WEEKLY;INTERVAL=4;BYDAY=TH"],
    extendedProperties: { shared: { taskId, syncSeriesId: SERIES, syncMasterEventId: MASTER,
      syncProfile: PROFILE, syncCalendarId: profiles[PROFILE].calendarId, syncTaskId: taskId,
      syncEventId: MASTER, syncSchemaVersion: "2" } } };
  const task = { id: taskId, project_id: profiles[PROFILE].todoistProjectId,
    content: active.summary, description: "", updated_at: "2026-12-15T17:01:00Z",
    due: { datetime: "2027-01-08T10:00:00+00:00", timezone: "Europe/London",
      string: "every 4 weeks at 10am", is_recurring: true } };
  const link = { ...linkFor(active, taskId), eventId: MASTER, seriesId: SERIES,
    syncedTitle: task.content, syncedDescription: "", syncedDue: task.due.datetime,
    activeInstanceId: active.id, originalStart: active.originalStartTime.dateTime,
    activeEffectiveStart: active.start.dateTime };
  link.syncBaseline = providerSyncBaseline(task, active, master);
  const state = new FakeState(link);
  const tasks = new Map([[taskId, structuredClone(task)]]);
  const clients = fakeClients(state, [active], tasks, undefined, [master]);
  const payload = JSON.parse(clients.projectComments[0].content.split("\n")[1]);
  payload.eventId = active.id;
  payload.activeInstanceId = active.id;
  payload.originalStart = active.originalStartTime.dateTime;
  payload.activeEffectiveStart = active.start.dateTime;
  clients.projectComments[0].content = `${clients.projectComments[0].content.split("\n")[0]}\n${JSON.stringify(payload)}`;
  const sync = new Synchronizer(state, undefined, async () => clients);

  assert.equal(await sync.verifyTodoistSeriesPair(PROFILE, taskId, MASTER, clients.calendar, clients.todoist), "repaired");
  const stored = mappingFromProjectMappingComment(parseMappingComment(clients.projectComments[0]));
  assert.equal(stored.eventId, MASTER);
  assert.equal(stored.masterEventId, MASTER);
  assert.equal(stored.seriesId, SERIES);
  assert.equal(stored.activeInstanceId, undefined);
  assert.equal(stored.originalStart, undefined);
  assert.equal(stored.activeEffectiveStart, undefined);
  assert.equal(clients.calendarCorrelationWrites.length, 0, "already-correct shared correlation is not rewritten");
  const cleanMapping = await sync.providerMappingByTask(PROFILE, taskId, clients.todoist, false);
  assert.equal(await sync.verifyTodoistSeriesPair(PROFILE, taskId, MASTER, clients.calendar, clients.todoist, {
    taskUpdatedAt: task.updated_at, masterUpdated: master.updated, mapping: cleanMapping,
  }), "converged");
});

test("ordinary reconciliation adds a verified finite weekly end boundary in place", async () => {
  const taskId = "finite-weekly-unbounded-native-task";
  const first = new Date(Date.now() + 86400000);
  first.setUTCHours(0, 0, 0, 0);
  first.setUTCDate(first.getUTCDate() + (4 - first.getUTCDay() + 7) % 7);
  const dates = [0, 7, 14].map(weeks => {
    const date = new Date(first);
    date.setUTCDate(date.getUTCDate() + weeks);
    return date.toISOString().slice(0, 10);
  });
  const makeInstance = date => ({ id: `finite-weekly-${date}`, status: "confirmed", recurringEventId: MASTER,
    iCalUID: SERIES, originalStartTime: { date }, start: { date }, end: { date: addDay(date) },
    summary: "Finite weekly series", description: "Keep completion progress" });
  const instances = dates.map(makeInstance);
  const active = instances[0];
  const master = { id: MASTER, iCalUID: SERIES, status: "confirmed", etag: "finite-weekly-master-v1",
    updated: "2026-12-15T18:00:00Z", summary: active.summary, description: active.description,
    start: { date: dates[0] }, end: { date: addDay(dates[0]) },
    recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=TH;COUNT=3"],
    extendedProperties: { shared: { taskId, syncSeriesId: SERIES, syncMasterEventId: MASTER,
      syncProfile: PROFILE, syncCalendarId: profiles[PROFILE].calendarId, syncTaskId: taskId,
      syncEventId: MASTER, syncSchemaVersion: "2" } } };
  for (const instance of instances) { instance.summary = master.summary; instance.description = master.description; }
  const task = { id: taskId, project_id: profiles[PROFILE].todoistProjectId,
    content: master.summary, description: master.description, updated_at: "2026-12-15T18:01:00Z",
    due: { date: "2026-12-10", string: "every Thursday", is_recurring: true } };
  const link = { ...linkFor(active, taskId), syncedTitle: task.content, syncedDescription: task.description,
    syncedDue: "2026-12-10", activeInstanceId: active.id,
    originalStart: active.originalStartTime.date, activeEffectiveStart: active.start.date };
  link.syncBaseline = providerSyncBaseline(task, active, master);
  const state = new FakeState(link);
  state.storeMapping({ ...mappingFromLink(link), projectId: task.project_id, calendarId: profiles[PROFILE].calendarId });
  state.links[0].syncBaseline = structuredClone(link.syncBaseline);
  const tasks = new Map([[task.id, structuredClone(task)]]);
  const clients = fakeClients(state, instances, tasks, undefined, [master]);
  const sync = new Synchronizer(state, undefined, async () => clients);
  const result = await sync.reconcile(PROFILE);
  assert.equal(result.repaired, 1, JSON.stringify({ result, audits: state.audits }));
  assert.equal(clients.todoistUpserts.length, 1);
  assert.equal(clients.todoistUpserts[0].existingId, taskId);
  assert.equal(clients.todoistRecurringUpdates.length, 1, "the future outstanding occurrence is aligned before projecting the finite boundary");
  assert.equal(clients.calendarUpserts.length, 0);
  assert.equal(tasks.get(taskId).due.date, active.start.date);
  assert.equal(tasks.get(taskId).id, taskId);
  assert.equal(tasks.get(taskId).due.is_recurring, true);
  const lastDate = new Date(`${dates[2]}T00:00:00Z`);
  const expectedEnd = `${lastDate.getUTCDate()} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][lastDate.getUTCMonth()]} ${lastDate.getUTCFullYear()}`;
  assert.match(tasks.get(taskId).due.string, new RegExp(`ending ${expectedEnd}`, "i"));
  assert.equal(state.audits.some(entry => entry.action === "todoist_recurrence_finite_boundary_not_mirrored"), false);
  const second = await sync.reconcile(PROFILE);
  assert.equal(second.converged, 1, JSON.stringify({ second, audits: state.audits }));
  assert.equal(clients.todoistUpserts.length, 1, "second pass performs no Todoist write");
  assert.equal(clients.calendarUpserts.length, 0);
});

test("Calendar recurrence echoes cannot overwrite metadata on a Todoist Phase B series", async () => {
  const start = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const active = { ...instance("phase-b-current", start, addDay(start)),
    summary: "Phase B weekly task", description: "stale Calendar description", etag: "active-etag" };
  const task = { id: "phase-b-task", content: active.summary, description: "latest Todoist description",
    project_id: profiles[PROFILE].todoistProjectId, updated_at: "2026-12-15T16:42:48Z",
    due: { date: start, string: "every week", is_recurring: true } };
  const shared = { taskId: task.id, syncTaskId: task.id, syncEventId: MASTER,
    syncMasterEventId: MASTER, syncSeriesId: task.id, syncProfile: PROFILE,
    syncCalendarId: profiles[PROFILE].calendarId, todoistPhaseBVersion: "1",
    todoistRecurrence: "RRULE:FREQ=WEEKLY", todoistAnchorStart: start };
  const master = { id: MASTER, iCalUID: SERIES, status: "confirmed", summary: active.summary,
    description: "stale Calendar description", start: { date: start }, end: { date: addDay(start) },
    recurrence: ["RRULE:FREQ=WEEKLY"], etag: "phase-b-master-etag",
    extendedProperties: { shared } };
  const link = { ...todoistOwnedLink(master, active, task.id), activeInstanceId: active.id,
    originalStart: start, activeEffectiveStart: start };
  const state = new FakeState(link);
  state.storeMapping({ ...mappingFromLink(link), projectId: task.project_id,
    calendarId: profiles[PROFILE].calendarId });
  const tasks = new Map([[task.id, task]]);
  const clients = fakeClients(state, [active], tasks, undefined, [master]);
  const sync = new Synchronizer(state, undefined, async () => clients);

  const outcome = await sync.applyCalendarSeries({ id: "phase-b-calendar-echo", kind: "calendar",
    profile: PROFILE, mode: "aws", receivedAt: "2026-12-15T16:43:00Z", headers: {}, body: "" },
  master, clients.todoist);

  assert.equal(outcome, "repaired");
  assert.equal(clients.todoistUpserts.length, 0);
  assert.equal(clients.todoistRecurringUpdates.length, 0);
  assert.equal(tasks.get(task.id).description, "latest Todoist description");
  assert.equal(clients.events.get(MASTER).description, "latest Todoist description");
  assert.deepEqual(clients.events.get(MASTER).recurrence, ["RRULE:FREQ=WEEKLY"]);
  assert.equal(clients.events.get(MASTER).extendedProperties.shared.todoistPhaseBVersion, "1");
  assert.equal(state.audits.some(entry => entry.action === "todoist_phase_b_existing_series_preserved"), true);
});

test("incremental sync repairs the Honda annual mismatch from an unchanged Calendar rule and genuine v1 baseline", async () => {
  const active = instance("honda-current", "2027-06-06", "2027-06-07");
  active.summary = "Honda MOT Bike Expiry";
  const next = instance("honda-next", "2028-06-06", "2028-06-07");
  next.summary = active.summary;
  const task = { id: "honda-task", content: "MOT Bike Expiry", description: "",
    project_id: profiles[PROFILE].todoistProjectId, updated_at: "todoist-v1",
    due: { date: "2026-11-26", string: "every year", is_recurring: true } };
  const master = { id: MASTER, iCalUID: SERIES, status: "confirmed", summary: "Honda MOT Bike Expiry",
    description: "", start: { date: "2027-06-06" }, end: { date: "2027-06-07" },
    recurrence: ["RRULE:FREQ=YEARLY"], etag: "honda-calendar-v1" };
  const baselineV2 = providerSyncBaseline(task, active, master);
  const baselineV1 = { version: 1,
    todoist: { ...baselineV2.todoist, recurrence: sha256(JSON.stringify("every year")) },
    calendar: { ...baselineV2.calendar, recurrence: sha256(JSON.stringify(master.recurrence)) },
    updatedAt: "2026-11-26T08:57:01.091Z" };
  const link = { ...linkFor(active, task.id), syncBaseline: baselineV1 };
  const state = new FakeState(link);
  state.links[0].syncBaseline = baselineV1;
  state.storeMapping({ ...mappingFromLink(link), projectId: profiles[PROFILE].todoistProjectId,
    calendarId: profiles[PROFILE].calendarId, syncBaseline: baselineV1, syncedTitle: "MOT Bike Expiry" });
  const tasks = new Map([[task.id, task]]);
  const clients = fakeClients(state, [active, next], tasks, undefined, [master]);
  const sync = new Synchronizer(state, undefined, async () => clients);

  await sync.applyCalendarSeries({ id: "honda-incremental", kind: "calendar", profile: PROFILE,
    mode: "aws", receivedAt: "2026-11-30T09:10:23Z", headers: {}, body: "" }, master, clients.todoist);

  assert.equal(clients.todoistUpserts.length, 1, JSON.stringify(state.audits));
  assert.equal(clients.todoistUpserts[0].existingId, task.id);
  assert.equal(tasks.get(task.id).content, master.summary);
  assert.equal(tasks.get(task.id).due.date, "2027-06-06");
  assert.equal(tasks.get(task.id).due.is_recurring, true);
  assert.deepEqual(clients.calendarUpserts, []);
  assert.equal(state.audits.some(entry => entry.action === "calendar_snapshot_recurring_identity_conflict"), false);
});

test("scheduled reconciliation repairs a missing project mapping from the exact Calendar task ID", async () => {
  const current = { ...instance("yearly-current", "2099-01-01", "2099-01-02"), etag: "current-etag" };
  const next = { ...instance("yearly-next", "2100-01-01", "2100-01-02"), etag: "next-etag" };
  const link = { ...linkFor(current), calendarNativeRecurring: true };
  const state = new FakeState(link);
  const task = {
    id: link.taskId, content: current.summary, description: "",
    project_id: profiles[PROFILE].todoistProjectId,
    due: { date: current.start.date, string: "every 1 Jan starting 1 Jan 2099", is_recurring: true },
  };
  const tasks = new Map([[task.id, task]]);
  const master = {
    id: MASTER, iCalUID: SERIES, status: "confirmed", summary: current.summary,
    description: "", start: structuredClone(current.start), end: structuredClone(current.end),
    recurrence: ["RRULE:FREQ=YEARLY"], etag: "master-etag",
    extendedProperties: { shared: { taskId: task.id } },
  };
  const clients = fakeClients(state, [current, next], tasks, undefined, [master]);
  clients.projectComments.splice(0);
  const sync = new Synchronizer(state, undefined, async profile => profile === PROFILE ? clients : { todoist: clients.todoist, calendar: { async listLinkedEventsByTodoistTaskId() { return []; } } });

  assert.equal((await sync.providerMappingByTask(PROFILE, task.id, clients.todoist))?.eventId, MASTER,
    "the exact legacy mapping remains available as a stable master correlation");

  await sync.reconcile(PROFILE);

  assert.equal(clients.todoistRecurringUpdates.length, 0,
    "the already-correct task is left untouched while its missing provider mapping is repaired");
  assert.equal(clients.tasks.size, 1);
  assert.equal(clients.projectComments.length, 1, JSON.stringify(state.audits));
  assert.equal(parseMappingComment(clients.projectComments[0])?.payload.taskId, task.id);
  assert.equal(state.audits.some((entry) => entry.action === "calendar_snapshot_recurring_identity_conflict"), false);
});

test("ordinary recurrence reconciliation skips exact linked one-off tasks", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-15T09:20:00Z") });
  const taskId = "ifttt-annual-task";
  const master = {
    id: MASTER, iCalUID: SERIES, status: "confirmed", summary: "IFTTT renewal reminder",
    description: "Review the IFTTT subscription before renewal and cancel auto-renewal if no longer needed.",
    start: { date: "2026-03-15" }, end: { date: "2026-03-16" },
    recurrence: ["RRULE:FREQ=YEARLY;INTERVAL=1"], etag: "ifttt-master-v1",
    extendedProperties: { shared: { taskId } },
  };
  const active = {
    ...instance(`${MASTER}_20270315`, "2027-03-15", "2027-03-16"),
    summary: master.summary, description: master.description, iCalUID: SERIES, etag: "ifttt-instance-v1",
    extendedProperties: { shared: { taskId } },
  };
  const next = { ...active, id: `${MASTER}_20280315`, originalStartTime: { date: "2028-03-15" },
    start: { date: "2028-03-15" }, end: { date: "2028-03-16" }, etag: "ifttt-instance-v2" };
  const task = {
    id: taskId, content: master.summary, description: master.description,
    project_id: profiles[PROFILE].todoistProjectId, updated_at: "2026-12-15T09:19:00Z",
    due: { date: "2027-03-15", is_recurring: false },
  };
  const state = new FakeState();
  const tasks = new Map([[task.id, structuredClone(task)]]);
  const clients = fakeClients(state, [active, next], tasks, undefined, [master]);
  let aliasLookups = 0;
  const exactAliasLookup = clients.calendar.listLinkedEventsByTodoistTaskId.bind(clients.calendar);
  clients.calendar.listLinkedEventsByTodoistTaskId = async id => {
    aliasLookups += 1;
    return exactAliasLookup(id);
  };
  const sync = new Synchronizer(state, undefined, async profile => profile === PROFILE ? clients : {
    todoist: clients.todoist,
    calendar: { async listLinkedEventsByTodoistTaskId() { return []; } },
  });

  await sync.reconcile(PROFILE);
  assert.equal(aliasLookups, 0, "ordinary one-offs do not cause recurrence alias lookups");
  assert.equal(clients.todoistUpserts.length, 0);
  assert.equal(tasks.get(taskId).due.is_recurring, false);
  assert.equal(clients.calendarDeletes.length, 0);
  assert.equal(state.mappingsByTask.has(taskId), false);
});

test("ordinary reconciliation repairs a linked Calendar-owned legacy one-off once", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-15T09:20:00Z") });
  const taskId = "legacy-calendar-owned-one-off";
  const master = { id: MASTER, iCalUID: SERIES, etag: "legacy-calendar-master-v1", status: "confirmed",
    summary: "IFTTT renewal reminder", description: "Updated Calendar notes", updated: "2026-12-15T09:20:00Z",
    start: { date: "2026-03-15" }, end: { date: "2026-03-16" }, recurrence: ["RRULE:FREQ=YEARLY"],
    extendedProperties: { shared: { taskId } } };
  const active = { ...instance(`${MASTER}_20270315`, "2027-03-15", "2027-03-16"),
    summary: master.summary, description: master.description, etag: "legacy-calendar-active-v1",
    extendedProperties: { shared: { taskId } } };
  const task = { id: taskId, content: master.summary, description: "Pre-edit Todoist notes",
    project_id: profiles[PROFILE].todoistProjectId, updated_at: "2026-12-15T09:19:00Z",
    due: { date: "2027-03-15", is_recurring: false } };
  const state = new FakeState({ profile: PROFILE, owner: "calendar", seriesId: SERIES,
    masterEventId: MASTER, eventId: active.id, taskId, updatedAt: "2026-12-14T09:00:00Z",
    syncBaseline: providerSyncBaseline(task, active, master) });
  const tasks = new Map([[taskId, structuredClone(task)]]);
  const clients = fakeClients(state, [active], tasks, undefined, [master]);
  const sync = new Synchronizer(state, undefined, async profile => profile === PROFILE ? clients : {
    todoist: clients.todoist,
    calendar: { async listLinkedEventsByTodoistTaskId() { return []; } },
  });

  const first = await sync.reconcile(PROFILE);
  assert.equal(first.repaired, 1, JSON.stringify({ first, audits: state.audits }));
  assert.equal(clients.todoistUpserts.length, 1);
  assert.equal(clients.todoistUpserts[0].id, taskId);
  assert.equal(clients.todoistUpserts[0].payload.description, "Updated Calendar notes");
  assert.equal(tasks.get(taskId).due.is_recurring, true);
  assert.equal(tasks.get(taskId).due.date, "2027-03-15");

  const second = await sync.reconcile(PROFILE);
  assert.equal(second.repaired, 0);
  assert.equal(second.converged, 1);
  assert.equal(clients.todoistUpserts.length, 1, "the verified second pass is a no-op");
});

test("Calendar rule edit recovers a Todoist rollback even when Todoist updated_at is later", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-15T09:20:00Z") });
  const taskId = "ifttt-rollback-order-task";
  const baselineMaster = { id: MASTER, iCalUID: SERIES, etag: "ifttt-master-before", status: "confirmed",
    summary: "IFTTT renewal reminder", description: "Review the subscription before renewal.",
    updated: "2026-12-15T09:09:00Z", start: { date: "2026-03-15" }, end: { date: "2026-03-16" },
    extendedProperties: { shared: { taskId } } };
  const master = { ...baselineMaster, etag: "ifttt-master-after", updated: "2026-12-15T09:10:00Z",
    recurrence: ["RRULE:FREQ=YEARLY;INTERVAL=1"] };
  const active = { ...instance(`${MASTER}_20270315`, "2027-03-15", "2027-03-16"),
    summary: master.summary, description: master.description, etag: "ifttt-active-v1",
    extendedProperties: { shared: { taskId } } };
  const baselineTask = { id: taskId, content: master.summary, description: master.description,
    project_id: profiles[PROFILE].todoistProjectId, due: { date: "2027-03-15", is_recurring: false } };
  // The provider write that rolled back the failed recurrence conversion is
  // newer than the Calendar edit, but the recurrence field is still exactly
  // at its shared baseline. Timestamp ordering must not misclassify it as a
  // user's recurrence removal.
  const task = { ...baselineTask, updated_at: "2026-12-15T09:11:00Z" };
  const state = new FakeState({ profile: PROFILE, owner: "calendar", seriesId: SERIES,
    masterEventId: MASTER, eventId: active.id, taskId, updatedAt: "2026-12-15T09:08:00Z",
    syncBaseline: providerSyncBaseline(baselineTask, active, baselineMaster) });
  const tasks = new Map([[taskId, structuredClone(task)]]);
  const clients = fakeClients(state, [active], tasks, undefined, [master]);
  const sync = new Synchronizer(state, undefined, async profile => profile === PROFILE ? clients : {
    todoist: clients.todoist,
    calendar: { async listLinkedEventsByTodoistTaskId() { return []; } },
  });

  const outcome = await sync.reconcile(PROFILE);

  assert.equal(outcome.repaired, 1, JSON.stringify({ outcome, audits: state.audits }));
  assert.equal(tasks.get(taskId).due.is_recurring, true);
  assert.equal(tasks.get(taskId).due.date, "2027-03-15");
  assert.equal(clients.todoistUpserts.length, 1);
});

test("a newer Todoist recurrence removal wins against the legacy Calendar baseline", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-15T09:20:00Z") });
  const taskId = "legacy-calendar-user-removal";
  const master = { id: MASTER, iCalUID: SERIES, etag: "legacy-removal-master-v1", status: "confirmed",
    summary: "Annual review", description: "Notes", updated: "2026-12-15T09:10:00Z",
    start: { date: "2026-03-15" }, end: { date: "2026-03-16" }, recurrence: ["RRULE:FREQ=YEARLY"],
    extendedProperties: { shared: { taskId } } };
  const active = { ...instance(`${MASTER}_20270315`, "2027-03-15", "2027-03-16"),
    summary: master.summary, description: master.description, etag: "legacy-removal-active-v1",
    extendedProperties: { shared: { taskId } } };
  const recurringBaselineTask = { id: taskId, content: master.summary,
    description: master.description, project_id: profiles[PROFILE].todoistProjectId,
    due: { date: "2027-03-15", string: "every year starting 15 Mar 2027", is_recurring: true } };
  const task = { ...recurringBaselineTask, updated_at: "2026-12-15T09:19:00Z",
    due: { date: "2027-03-15", is_recurring: false } };
  const state = new FakeState({ profile: PROFILE, owner: "calendar", seriesId: SERIES,
    masterEventId: MASTER, eventId: active.id, taskId, updatedAt: "2026-12-14T09:00:00Z",
    syncBaseline: providerSyncBaseline(recurringBaselineTask, active, master) });
  const tasks = new Map([[taskId, structuredClone(task)]]);
  const clients = fakeClients(state, [active], tasks, undefined, [master]);
  const sync = new Synchronizer(state, undefined, async profile => profile === PROFILE ? clients : {
    todoist: clients.todoist,
    calendar: { async listLinkedEventsByTodoistTaskId() { return []; } },
  });

  await sync.reconcile(PROFILE);

  assert.equal(tasks.get(taskId).due.is_recurring, false);
  assert.equal(clients.todoistUpserts.some(write => write.payload.due?.is_recurring), false,
    "a stale legacy Calendar link cannot re-promote a newer Todoist recurrence removal");
  assert.ok(state.audits.some(entry => entry.action === "todoist_updated_calendar"
    || entry.action === "todoist_recurrence_updated_calendar_series"
    || entry.action === "todoist_recurrence_calendar_master_updated"
    || entry.action === "calendar_recurrence_one_off_task_alias_preserved"), JSON.stringify(state.audits));
});

test("failed past-start annual conversion records its exact due payload and does not churn on echoes", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-15T09:20:00Z") });
  const taskId = "ifttt-annual-task";
  const master = {
    id: MASTER, iCalUID: SERIES, status: "confirmed", summary: "IFTTT renewal reminder",
    description: "Review the IFTTT subscription before renewal and cancel auto-renewal if no longer needed.",
    start: { date: "2026-03-15" }, end: { date: "2026-03-16" },
    recurrence: ["RRULE:FREQ=YEARLY;INTERVAL=1"], etag: "ifttt-master-v1",
    extendedProperties: { shared: { taskId } },
  };
  const active = {
    ...instance(`${MASTER}_20270315`, "2027-03-15", "2027-03-16"),
    summary: master.summary, description: master.description, iCalUID: SERIES, etag: "ifttt-instance-v1",
    extendedProperties: { shared: { taskId } },
  };
  const next = { ...active, id: `${MASTER}_20280315`, originalStartTime: { date: "2028-03-15" },
    start: { date: "2028-03-15" }, end: { date: "2028-03-16" }, etag: "ifttt-instance-v2" };
  const task = {
    id: taskId, content: master.summary, description: "Pre-edit Todoist description",
    project_id: profiles[PROFILE].todoistProjectId, updated_at: "2026-12-15T09:19:00Z",
    due: { date: "2027-03-15", is_recurring: false },
  };
  const state = new FakeState();
  const tasks = new Map([[task.id, structuredClone(task)]]);
  const clients = fakeClients(state, [active, next], tasks, undefined, [master]);
  clients.todoist.upsertTask = async (payload, existingId) => {
    clients.todoistUpserts.push({ id: existingId, payload: structuredClone(payload), existingId });
    if (payload.due?.is_recurring) {
      const before = tasks.get(existingId);
      const damaged = { ...before, content: payload.content, description: payload.description,
        due: { date: "2027-03-16", is_recurring: false }, updated_at: "2026-12-15T09:20:01Z" };
      tasks.set(existingId, structuredClone(damaged));
      return structuredClone(damaged);
    }
    const before = tasks.get(existingId);
    const restored = { ...before, content: payload.content, description: payload.description,
      due: { date: payload.due?.date || null, is_recurring: false }, updated_at: "2026-12-15T09:20:02Z" };
    tasks.set(existingId, structuredClone(restored));
    return structuredClone(restored);
  };
  const sync = new Synchronizer(state, undefined, async profile => profile === PROFILE ? clients : {
    todoist: clients.todoist,
    calendar: { async listLinkedEventsByTodoistTaskId() { return []; } },
  });

  const outcome = await sync.applyCalendarEvent({ id: "ifttt-description-update", kind: "calendar",
    profile: PROFILE, mode: "aws", receivedAt: "2026-12-15T09:20:00Z", headers: {} },
  master, clients.calendar, clients.todoist, () => {});

  assert.equal(outcome, undefined);
  assert.equal(clients.todoistUpserts.length, 2, "failed conversion causes one attempted write and one rollback");
  assert.equal(clients.todoistUpserts[0].payload.due.string, "every year starting 15 Mar 2027");
  const mismatch = state.audits.find(entry => entry.action === "calendar_recurrence_todoist_readback_mismatch");
  assert.equal(mismatch.detail.attemptedDueString, "every year starting 15 Mar 2027");
  assert.deepEqual(mismatch.detail.observed, { recurring: false, dueDate: "2027-03-16", recurrenceParsed: false });
  assert.deepEqual(mismatch.detail.writeResponse, mismatch.detail.observed);
  assert.equal(tasks.get(taskId).id, taskId);
  assert.equal(tasks.get(taskId).due.is_recurring, false);
  assert.equal(tasks.get(taskId).due.date, "2027-03-15");
  assert.equal(tasks.get(taskId).description, "Pre-edit Todoist description",
    "a failed Calendar description edit rolls Todoist metadata back to its pre-edit value");
  assert.equal(clients.calendarDeletes.length, 0);
  assert.equal(state.mappingsByTask.has(taskId), false);

  const writesAfterFailure = clients.todoistUpserts.length;
  await sync.reconcile(PROFILE);
  assert.equal(clients.todoistUpserts.length, writesAfterFailure,
    "reconciliation does not repeat a failed conversion for an unlinked one-off task");

  await sync.process({ id: "ifttt-rollback-due-echo", kind: "todoist", profile: PROFILE,
    mode: "aws", receivedAt: "2026-12-15T09:21:00Z", headers: {},
    body: JSON.stringify({ event_name: "item:updated", event_data: tasks.get(taskId),
      event_data_extra: { old_item: { ...task, due: { ...task.due, is_recurring: true, string: "every year" } }, update_intent: "item_updated" } }) });
  assert.equal(clients.todoistUpserts.length, writesAfterFailure);
  assert.equal(clients.calendarDeletes.length, 0);
  assert.equal(tasks.get(taskId).due.is_recurring, false);
  assert.ok(state.audits.some(entry => entry.action === "calendar_recurrence_one_off_task_alias_preserved"));
});

test("failed annual conversion retains an existing legacy mapping comment", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-15T09:20:00Z") });
  const taskId = "ifttt-legacy-comment-task";
  const task = { id: taskId, content: "IFTTT legacy renewal", description: "Pre-edit legacy Todoist notes",
    project_id: profiles[PROFILE].todoistProjectId, due: { date: "2027-03-15", is_recurring: false } };
  const master = { id: MASTER, iCalUID: SERIES, etag: "legacy-master-v1", status: "confirmed",
    summary: task.content, description: "Updated Calendar renewal notes", start: { date: "2026-03-15" },
    end: { date: "2026-03-16" }, recurrence: ["RRULE:FREQ=YEARLY"],
    extendedProperties: { shared: { taskId } } };
  const active = { ...instance(`${MASTER}_20270315`, "2027-03-15", "2027-03-16"),
    etag: "legacy-active-v1", summary: task.content, description: "Updated Calendar renewal notes",
    extendedProperties: { shared: { taskId } } };
  const state = new FakeState({ profile: PROFILE, owner: "calendar", seriesId: SERIES,
    eventId: MASTER, masterEventId: MASTER, taskId, updatedAt: "2026-12-14T09:00:00Z" });
  const tasks = new Map([[taskId, structuredClone(task)]]);
  const clients = fakeClients(state, [active], tasks, undefined, [master]);
  const comment = clients.projectComments[0];
  const [marker, serialized] = comment.content.split("\n");
  const legacyPayload = { ...JSON.parse(serialized), schemaVersion: 1, recurrenceOwner: "calendar" };
  delete legacyPayload.metadataBaseline;
  delete legacyPayload.syncBaseline;
  comment.content = `${marker}\n${JSON.stringify(legacyPayload)}`;
  const originalComment = comment.content;
  clients.todoist.upsertTask = async (payload, existingId) => {
    clients.todoistUpserts.push({ id: existingId, payload: structuredClone(payload), existingId });
    return structuredClone(tasks.get(existingId));
  };
  const sync = new Synchronizer(state, undefined, async profile => profile === PROFILE ? clients : {
    todoist: clients.todoist,
    calendar: { async listLinkedEventsByTodoistTaskId() { return []; } },
  });

  await sync.applyCalendarEvent({ id: "legacy-calendar-description-edit", kind: "calendar", profile: PROFILE,
    mode: "aws", receivedAt: "2026-12-15T09:20:00Z", headers: {} },
  master, clients.calendar, clients.todoist, () => {});

  assert.equal(clients.todoistUpserts.length, 2, "one conversion attempt and one rollback");
  assert.equal(clients.todoistUpserts[0].payload.due.string, "every year starting 15 Mar 2027");
  assert.equal(clients.projectComments[0].content, originalComment,
    "a failed conversion leaves the pre-existing legacy mapping unchanged");
  assert.equal(clients.calendarDeletes.length, 0);
  assert.equal(tasks.get(taskId).due.is_recurring, false);
  assert.equal(tasks.get(taskId).description, "Pre-edit legacy Todoist notes");
});

test("an exact linked standalone task remains on the ordinary one-off update path", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-15T09:20:00Z") });
  const taskId = "ordinary-linked-one-off";
  const task = { id: taskId, content: "One-off renewal", description: "Before",
    project_id: profiles[PROFILE].todoistProjectId, due: { date: "2027-03-15", is_recurring: false } };
  const standalone = { id: "one-off-event", status: "confirmed", etag: "one-off-v1",
    summary: task.content, description: task.description, start: { date: "2027-03-15" }, end: { date: "2027-03-16" },
    extendedProperties: { shared: { taskId } } };
  const state = new FakeState();
  const tasks = new Map([[taskId, { ...task, description: "After" }]]);
  const clients = fakeClients(state, [], tasks, undefined, [standalone]);
  const sync = new Synchronizer(state, undefined, async profile => profile === PROFILE ? clients : {
    todoist: clients.todoist,
    calendar: { async listLinkedEventsByTodoistTaskId() { return []; } },
  });
  await sync.process({ id: "ordinary-one-off-update", kind: "todoist", profile: PROFILE,
    mode: "aws", receivedAt: "2026-12-15T09:20:00Z", headers: {},
    body: JSON.stringify({ event_name: "item:updated", event_data: tasks.get(taskId),
      event_data_extra: { old_item: task, update_intent: "item_updated" } }) });
  assert.equal(clients.calendarUpserts.length, 1);
  assert.equal(clients.calendarUpserts[0].id, standalone.id);
  assert.equal(clients.calendarDeletes.length, 0);
  assert.equal(clients.todoistUpserts.length, 0);
  assert.equal(state.audits.some(entry => String(entry.action).includes("recurrence")), false);
});

test("cancelled-only recurring aliases do not promote a one-off task", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-15T09:20:00Z") });
  const taskId = "ifttt-cancelled-alias-task";
  const task = { id: taskId, content: "IFTTT renewal reminder", description: "",
    project_id: profiles[PROFILE].todoistProjectId, due: { date: "2027-03-15", is_recurring: false } };
  const master = { id: MASTER, status: "cancelled", summary: task.content, description: "",
    start: { date: "2026-03-15" }, recurrence: ["RRULE:FREQ=YEARLY"], etag: "cancelled-master",
    extendedProperties: { shared: { taskId } } };
  const cancelled = { ...instance(`${MASTER}_20270315`, "2027-03-15", "2027-03-16", "cancelled"),
    extendedProperties: { shared: { taskId } } };
  const state = new FakeState();
  const tasks = new Map([[taskId, structuredClone(task)]]);
  const clients = fakeClients(state, [cancelled], tasks, undefined, [master]);
  const sync = new Synchronizer(state, undefined, async profile => profile === PROFILE ? clients : {
    todoist: clients.todoist,
    calendar: { async listLinkedEventsByTodoistTaskId() { return []; } },
  });
  await sync.process({ id: "cancelled-alias-one-off", kind: "todoist", profile: PROFILE,
    mode: "aws", receivedAt: "2026-12-15T09:20:00Z", headers: {},
    body: JSON.stringify({ event_name: "item:updated", event_data: task,
      event_data_extra: { old_item: task, update_intent: "item_updated" } }) });
  assert.equal(tasks.get(taskId).due.is_recurring, false);
  assert.equal(clients.todoistUpserts.length, 0);
  assert.equal(clients.calendarDeletes.length, 0);
  assert.equal(state.mappingsByTask.has(taskId), false);
});

test("an intentional recurring-to-one-off edit is preserved without re-promotion", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-15T09:20:00Z") });
  const taskId = "ifttt-intentional-one-off-task";
  const recurringBeforeEdit = { date: "2027-03-15", string: "every 15 Mar", is_recurring: true };
  const task = { id: taskId, content: "IFTTT renewal reminder", description: "Review renewal",
    project_id: profiles[PROFILE].todoistProjectId, due: { date: "2027-03-15", is_recurring: false } };
  const master = { id: MASTER, iCalUID: SERIES, etag: "intentional-master-v1", status: "confirmed", summary: task.content, description: task.description,
    start: { date: "2026-03-15" }, end: { date: "2026-03-16" }, recurrence: ["RRULE:FREQ=YEARLY"],
    extendedProperties: { shared: { taskId } } };
  const active = { ...instance(`${MASTER}_20270315`, "2027-03-15", "2027-03-16"), recurringEventId: MASTER, iCalUID: SERIES,
    extendedProperties: { shared: { taskId } } };
  const state = new FakeState();
  const tasks = new Map([[taskId, structuredClone(task)]]);
  const clients = fakeClients(state, [active], tasks, undefined, [master]);
  const sync = new Synchronizer(state, undefined, async profile => profile === PROFILE ? clients : {
    todoist: clients.todoist,
    calendar: { async listLinkedEventsByTodoistTaskId() { return []; } },
  });

  await sync.process({ id: "intentional-one-off-edit", kind: "todoist", profile: PROFILE,
    mode: "aws", receivedAt: "2026-12-15T09:20:00Z", headers: {},
    body: JSON.stringify({ event_name: "item:updated", event_data: task,
      event_data_extra: { old_item: { ...task, due: recurringBeforeEdit }, update_intent: "item_updated" } }) });

  assert.equal(tasks.get(taskId).due.is_recurring, false);
  assert.equal(clients.todoistUpserts.length, 0);
  assert.equal(clients.calendarDeletes.length, 0);
  assert.equal(state.mappingsByTask.has(taskId), false);
  assert.ok(state.audits.some(entry => entry.action === "calendar_recurrence_one_off_task_alias_preserved"
    && entry.detail.reason === "one_off_recurrence_intent_requires_calendar_edit_evidence"), JSON.stringify(state.audits));
});

test("scheduled reconciliation creates one native Calendar master for a supported unlinked Todoist series", async () => {
  const task = { id: "unlinked-recurring-task", content: "Daily greenhouse check", description: "",
    project_id: profiles[PROFILE].todoistProjectId, updated_at: "2098-12-01T10:00:00Z",
    due: { date: "2099-01-01", string: "every day", is_recurring: true } };
  const tasks = new Map([[task.id, structuredClone(task)]]);
  const state = new FakeState();
  const clients = fakeClients(state, [], tasks);
  const createdMasters = [];
  clients.calendar.createTodoistPhaseBNativeMasterOnce = async payload => {
    const existing = clients.events.get(payload.id);
    if (existing) return { event: structuredClone(existing), created: false };
    const master = { ...structuredClone(payload), id: payload.id, status: "confirmed",
      iCalUID: `${payload.id}@calendar`, etag: "native-master-etag" };
    clients.events.set(master.id, master);
    createdMasters.push(master.id);
    return { event: structuredClone(master), created: true };
  };
  clients.calendar.listInstancesInWindow = async masterId => {
    const master = clients.events.get(masterId);
    if (!master?.recurrence?.length) return [];
    const generated = [0, 1, 2].map(index => {
      const day = new Date(`${task.due.date}T00:00:00Z`);
      day.setUTCDate(day.getUTCDate() + index);
      const date = day.toISOString().slice(0, 10);
      const end = new Date(day);
      end.setUTCDate(end.getUTCDate() + 1);
      return { id: `${masterId}-instance-${index}`, status: "confirmed", summary: task.content,
        description: "", recurringEventId: masterId, originalStartTime: { date },
        start: { date }, end: { date: end.toISOString().slice(0, 10) }, etag: `instance-${index}` };
    });
    for (const event of generated) clients.events.set(event.id, event);
    return generated;
  };
  const sync = new Synchronizer(state, undefined, async profile => profile === PROFILE ? clients : {
    todoist: clients.todoist, calendar: { async listLinkedEventsByTodoistTaskId() { return []; } },
  });

  const first = await sync.reconcile(PROFILE);
  assert.equal(first.repaired, 1, JSON.stringify({ first, audits: state.audits }));
  assert.equal(createdMasters.length, 1);
  assert.equal(clients.projectComments.length, 1, "creation persists the provider-native project mapping");
  const mapping = parseMappingComment(clients.projectComments[0])?.payload;
  assert.equal(mapping?.taskId, task.id);
  assert.equal(mapping?.masterEventId, createdMasters[0]);

  const second = await sync.reconcile(PROFILE);
  assert.equal(second.converged, 1, JSON.stringify({ second, audits: state.audits }));
  assert.equal(createdMasters.length, 1, "repeat reconciliation reuses the exact correlated series");
  assert.equal(clients.projectComments.length, 1, "repeat reconciliation does not duplicate the mapping comment");
});

test("scheduled reconciliation repairs a missing Todoist-native series comment from the Calendar master", async () => {
  const current = { ...instance("daily-current", "2099-09-17", "2099-09-18"), recurringEventId: "todoist-native-master", summary: "Daily reminder", etag: "current-etag" };
  const next = { ...instance("daily-next", "2099-09-18", "2099-09-19"), recurringEventId: "todoist-native-master", summary: "Daily reminder", etag: "next-etag" };
  const task = {
    id: "todoist-native-task", content: "Daily reminder", description: "",
    project_id: profiles[PROFILE].todoistProjectId,
    due: { date: current.start.date, string: "every day", is_recurring: true },
  };
  const tasks = new Map([[task.id, structuredClone(task)]]);
  const master = {
    id: "todoist-native-master", status: "confirmed", summary: task.content, description: "",
    start: structuredClone(current.start), end: structuredClone(current.end),
    recurrence: ["RRULE:FREQ=DAILY"], etag: "master-etag",
    extendedProperties: { shared: { taskId: task.id, todoistRecurrence: "every day" } },
  };
  const state = new FakeState();
  const clients = fakeClients(state, [current, next], tasks, undefined, [master]);

  await new Synchronizer(state, undefined, async profile => profile === PROFILE ? clients : { todoist: clients.todoist, calendar: { async listLinkedEventsByTodoistTaskId() { return []; } } }).reconcile(PROFILE);

  assert.equal(clients.todoistUpserts.length, 0, "repair should not create a replacement Todoist task");
  assert.equal(clients.tasks.size, 1);
  assert.equal(clients.projectComments.length, 1);
  const mapping = parseMappingComment(clients.projectComments[0])?.payload;
  assert.equal(mapping?.taskId, task.id);
  assert.equal(mapping?.masterEventId, master.id);
  assert.equal(clients.events.get(master.id).recurrence[0], "RRULE:FREQ=DAILY");
});

test("scheduled reconciliation retires verified stale duplicate same-task mappings and preserves human comments", async () => {
  const current = { ...instance("daily-duplicate-current", "2099-09-17", "2099-09-18"),
    recurringEventId: "todoist-native-duplicate-master", summary: "Daily reminder", etag: "current-etag" };
  const next = { ...instance("daily-duplicate-next", "2099-09-18", "2099-09-19"),
    recurringEventId: "todoist-native-duplicate-master", summary: "Daily reminder", etag: "next-etag" };
  const task = { id: "todoist-native-duplicate-task", content: "Daily reminder", description: "",
    project_id: profiles[PROFILE].todoistProjectId,
    due: { date: current.start.date, string: "every day", is_recurring: true } };
  const master = { id: "todoist-native-duplicate-master", status: "confirmed", summary: task.content,
    description: "", start: structuredClone(current.start), end: structuredClone(current.end),
    recurrence: ["RRULE:FREQ=DAILY"], etag: "duplicate-master-etag",
    extendedProperties: { shared: { taskId: task.id, syncSchemaVersion: "2", syncTaskId: task.id,
      syncProfile: PROFILE, syncCalendarId: profiles[PROFILE].calendarId, syncEventId: "todoist-native-duplicate-master",
      syncMasterEventId: "todoist-native-duplicate-master", syncSeriesId: task.id, todoistRecurrence: "every day" } } };
  const state = new FakeState();
  const projectId = profiles[PROFILE].todoistProjectId;
  const clients = fakeClients(state, [current, next], new Map([[task.id, structuredClone(task)]]), undefined, [master]);
  const staleBase = { profile: PROFILE, projectId, calendarId: profiles[PROFILE].calendarId,
    taskId: task.id, eventId: "obsolete-occurrence", masterEventId: master.id,
    seriesId: task.id, mappingRevision: 2, updatedAt: "2098-12-01T09:00:00.000Z" };
  clients.projectComments.push(
    { id: "stale-current", project_id: projectId,
      content: serializeMappingComment({ ...staleBase, projectCommentId: "stale-current" }, projectId, undefined, 2) },
    { id: "stale-duplicate", project_id: projectId,
      content: serializeMappingComment({ ...staleBase, projectCommentId: "stale-duplicate", mappingRevision: 1 }, projectId, undefined, 1) },
    { id: "human-note", project_id: projectId, content: "Personal reminder; keep this note" },
  );
  const duplicateCommentSeed = structuredClone(clients.projectComments);
  assert.deepEqual(clients.projectComments.map(parseMappingComment).filter(value => value && !("error" in value))
    .map(value => value.payload.taskId), [task.id, task.id]);
  const sync = new Synchronizer(state, undefined, async profile => profile === PROFILE ? clients : {
    todoist: clients.todoist, calendar: { async listLinkedEventsByTodoistTaskId() { return []; } },
  });

  const first = await sync.reconcile(PROFILE);

  assert.equal(first.repaired, 1, JSON.stringify({ first, audits: state.audits }));
  const activeComments = clients.projectComments.filter(comment => comment.is_deleted !== true);
  assert.equal(activeComments.length, 2, "one canonical machine mapping and the human comment remain");
  assert.equal(activeComments.find(comment => comment.id === "human-note")?.content,
    "Personal reminder; keep this note");
  const parsedMappings = activeComments.map(parseMappingComment)
    .filter((parsed) => parsed && !("error" in parsed));
  assert.equal(parsedMappings.length, 1);
  assert.equal(parsedMappings[0].payload.taskId, task.id);
  assert.equal(parsedMappings[0].payload.eventId, master.id);
  assert.equal(parsedMappings[0].payload.masterEventId, master.id);
  assert.equal(clients.todoistUpserts.length, 0, "repair must preserve the existing Todoist task");

  const commentsAfterRepair = structuredClone(clients.projectComments);
  const second = await sync.reconcile(PROFILE);
  assert.equal(second.converged, 1, JSON.stringify({ second, audits: state.audits }));
  assert.deepEqual(clients.projectComments, commentsAfterRepair,
    "the next reconciliation leaves mapping comments unchanged");

  for (const [field, value] of [
    ["syncTaskId", "different-task"], ["syncProfile", "work"], ["syncCalendarId", "different-calendar"],
    ["syncEventId", "different-event"], ["syncMasterEventId", "different-master"], ["syncSeriesId", "different-series"],
    ["taskId", ""], ["syncTaskId", ""], ["syncSchemaVersion", ""], ["syncProfile", ""],
    ["syncCalendarId", ""], ["syncEventId", ""], ["syncMasterEventId", ""], ["syncSeriesId", ""],
  ]) {
    const contradictoryMaster = structuredClone(master);
    contradictoryMaster.extendedProperties.shared[field] = value;
    const contradictoryState = new FakeState();
    const contradictoryClients = fakeClients(contradictoryState, [current, next],
      new Map([[task.id, structuredClone(task)]]), undefined, [contradictoryMaster]);
    contradictoryClients.projectComments.push(...structuredClone(duplicateCommentSeed));
    const contradictorySync = new Synchronizer(contradictoryState, undefined, async profile => profile === PROFILE
      ? contradictoryClients : { todoist: contradictoryClients.todoist,
        calendar: { async listLinkedEventsByTodoistTaskId() { return []; } } });
    const incremental = await contradictorySync.applyCalendarSeries({ id: `contradiction-${field}`,
      kind: "calendar", profile: PROFILE, mode: "aws", receivedAt: "2099-09-17T00:00:00.000Z", headers: {} },
    contradictoryMaster, contradictoryClients.todoist);
    assert.equal(incremental, "unverified", `${field} contradiction must be non-mutating on the webhook path`);
    await contradictorySync.reconcile(PROFILE);
    assert.equal(contradictoryClients.projectComments.filter(comment => comment.is_deleted !== true).length, 3,
      `${field} contradiction must leave both machine mappings and the human comment untouched`);
    assert.equal(contradictoryClients.calendarUpserts.length, 0, `${field} contradiction cannot rewrite Calendar`);
    assert.equal(contradictoryClients.calendarCorrelationWrites.length, 0, `${field} contradiction cannot rewrite correlation`);
    assert.equal(contradictoryClients.todoistUpserts.length, 0, `${field} contradiction cannot rewrite Todoist`);
  }
});

test("scheduled reconciliation promotes a legacy occurrence comment to its verified native master once", async () => {
  const taskId = "annual-legacy-occurrence-task";
  const occurrenceId = `${MASTER}_20270902`;
  const task = { id: taskId, content: "Annual renewal", description: "Keep the same notes",
    project_id: profiles[PROFILE].todoistProjectId, updated_at: "2026-12-15T21:00:00Z",
    due: { date: "2027-09-02", string: "every year", is_recurring: true } };
  const master = { id: MASTER, iCalUID: SERIES, etag: "annual-master-v1", status: "confirmed",
    summary: task.content, description: task.description, updated: "2026-12-15T20:00:00Z",
    start: { date: "2026-09-02" }, end: { date: "2026-09-03" }, recurrence: ["RRULE:FREQ=YEARLY"],
    extendedProperties: { shared: { taskId, syncSchemaVersion: "2", syncTaskId: taskId, syncProfile: PROFILE,
      syncCalendarId: profiles[PROFILE].calendarId, syncEventId: MASTER, syncMasterEventId: MASTER,
      syncSeriesId: taskId, todoistRecurrence: task.due.string } } };
  const active = { ...instance(occurrenceId, "2027-09-02", "2027-09-03"), iCalUID: SERIES,
    summary: task.content, description: task.description, etag: "annual-occurrence-v1",
    extendedProperties: { shared: { taskId, syncTaskId: taskId, syncProfile: PROFILE,
      syncCalendarId: profiles[PROFILE].calendarId } } };
  const state = new FakeState();
  const clients = fakeClients(state, [active], new Map([[taskId, structuredClone(task)]]), undefined, [master]);
  assert.equal(calendarRecurrenceMatchesTodoist(master, task), true);
  // This is the post-regression state from the failed implementation: a
  // newer baseline/revision was written, but the exact project comment still
  // names the occurrence and has no stable master/series identity.
  const legacy = { profile: PROFILE, projectId: profiles[PROFILE].todoistProjectId,
    calendarId: profiles[PROFILE].calendarId, taskId, eventId: occurrenceId,
    projectCommentId: "annual-mapping-comment", mappingRevision: 16,
    updatedAt: "2026-12-15T21:24:51.000Z", syncBaseline: providerSyncBaseline(task, active, master) };
  clients.projectComments.push({ id: legacy.projectCommentId, project_id: legacy.projectId,
    content: serializeMappingComment(legacy, legacy.projectId, undefined, legacy.mappingRevision) });
  const sync = new Synchronizer(state, undefined, async profile => profile === PROFILE ? clients : {
    todoist: clients.todoist, calendar: { async listLinkedEventsByTodoistTaskId() { return []; } },
  });

  const first = await sync.reconcile(PROFILE);

  assert.equal(first.repaired, 1, JSON.stringify({ first, audits: state.audits }));
  assert.equal(clients.projectComments.length, 1, "promotion updates the existing comment in place");
  const promoted = parseMappingComment(clients.projectComments[0])?.payload;
  assert.equal(promoted?.mappingRevision, 17);
  assert.equal(promoted?.eventId, MASTER);
  assert.equal(promoted?.masterEventId, MASTER);
  assert.equal(promoted?.seriesId, taskId);
  assert.equal(promoted?.activeInstanceId, undefined, "the active occurrence remains transient");
  assert.equal(promoted?.originalStart, undefined);
  assert.equal(promoted?.syncBaseline?.version, 2);
  assert.equal(clients.calendarCorrelationWrites.length, 0,
    "the already verified Calendar master link needs no provider write");
  assert.equal(clients.todoistUpserts.length, 0);
  assert.equal(clients.calendarUpserts.length, 0);
  assert.equal(clients.events.get(MASTER).recurrence[0], "RRULE:FREQ=YEARLY");
  assert.equal(clients.tasks.get(taskId).due.date, "2027-09-02");
  assert.equal(clients.events.get(occurrenceId).id, occurrenceId, "occurrence history is retained");

  const writesAfterPromotion = clients.projectComments[0].content;
  const second = await sync.reconcile(PROFILE);
  assert.equal(second.converged, 1, JSON.stringify({ second, audits: state.audits }));
  assert.equal(clients.projectComments[0].content, writesAfterPromotion,
    "a stable second pass does not advance the mapping revision");
  assert.equal(clients.calendarCorrelationWrites.length, 0);
  assert.equal(clients.todoistUpserts.length, 0);
  assert.equal(clients.calendarUpserts.length, 0);
});

test("scheduled reconciliation converts an exact legacy one-off occurrence link to native recurrence", async () => {
  const taskId = "legacy-one-off-conversion-task";
  const occurrenceId = `${MASTER}_20990105`;
  const task = { id: taskId, content: "Daily reminder", description: "Same notes",
    project_id: profiles[PROFILE].todoistProjectId, updated_at: "2098-12-31T12:00:00Z",
    due: { date: "2099-01-05" } };
  const master = { id: MASTER, iCalUID: SERIES, etag: "legacy-daily-master-v1", status: "confirmed",
    summary: task.content, description: task.description, updated: "2098-12-30T12:00:00Z",
    start: { date: "2099-01-01" }, end: { date: "2099-01-02" }, recurrence: ["RRULE:FREQ=DAILY"] };
  const active = { ...instance(occurrenceId, "2099-01-05", "2099-01-06"), etag: "legacy-daily-occurrence-v1",
    summary: task.content, description: task.description };
  const next = { ...instance(`${MASTER}_20990106`, "2099-01-06", "2099-01-07"),
    etag: "legacy-daily-next-v1", summary: task.content, description: task.description };
  const state = new FakeState();
  const clients = fakeClients(state, [active, next], new Map([[taskId, structuredClone(task)]]), undefined, [master]);
  const projectId = profiles[PROFILE].todoistProjectId;
  const legacy = { profile: PROFILE, projectId, calendarId: profiles[PROFILE].calendarId,
    taskId, eventId: occurrenceId, projectCommentId: "legacy-one-off-comment",
    mappingRevision: 3, updatedAt: "2098-12-31T12:00:00.000Z" };
  clients.projectComments.push({ id: legacy.projectCommentId, project_id: projectId,
    content: serializeMappingComment(legacy, projectId, undefined, legacy.mappingRevision) });
  const sync = new Synchronizer(state, undefined, async () => clients);

  const result = await sync.reconcile(PROFILE);

  assert.equal(result.repaired, 1, JSON.stringify({ result, audits: state.audits }));
  assert.equal(clients.tasks.size, 1);
  assert.equal(clients.tasks.get(taskId).due.is_recurring, true);
  assert.match(clients.tasks.get(taskId).due.string, /^every day(?: starting 5 Jan 2099)?$/);
  assert.equal(clients.todoistUpserts.length, 1);
  assert.equal(clients.todoistUpserts[0].id, taskId, "the linked Todoist task ID is retained");
  assert.equal(clients.tasks.get(taskId).due.date, "2099-01-05", "the exact linked occurrence remains current");
  assert.equal(clients.events.get(occurrenceId).id, occurrenceId, "Calendar occurrence history is retained");
  assert.equal(clients.projectComments.length, 1);
  const mapping = parseMappingComment(clients.projectComments[0])?.payload;
  assert.equal(mapping?.taskId, taskId);
  assert.equal(mapping?.eventId, MASTER);
  assert.equal(mapping?.masterEventId, MASTER);
  assert.equal(mapping?.seriesId, SERIES);
  assert.equal(mapping?.activeInstanceId, undefined, "the active occurrence remains transient");
  assert.equal(clients.events.get(MASTER).extendedProperties.shared.taskId, taskId);
});

test("legacy one-off conversion fails closed when the linked occurrence has conflicting correlation", async () => {
  const taskId = "legacy-one-off-conflict-task";
  const occurrenceId = `${MASTER}_20990105`;
  const task = { id: taskId, content: "Daily reminder", description: "Same notes",
    project_id: profiles[PROFILE].todoistProjectId, due: { date: "2099-01-05" } };
  const master = { id: MASTER, iCalUID: SERIES, etag: "legacy-daily-master-v1", status: "confirmed",
    summary: task.content, description: task.description, start: { date: "2099-01-01" },
    end: { date: "2099-01-02" }, recurrence: ["RRULE:FREQ=DAILY"] };
  const active = { ...instance(occurrenceId, "2099-01-05", "2099-01-06"), etag: "legacy-daily-occurrence-v1",
    summary: task.content, description: task.description,
    extendedProperties: { shared: { taskId: "different-task" } } };
  const state = new FakeState();
  const clients = fakeClients(state, [active], new Map([[taskId, structuredClone(task)]]), undefined, [master]);
  const projectId = profiles[PROFILE].todoistProjectId;
  const legacy = { profile: PROFILE, projectId, calendarId: profiles[PROFILE].calendarId,
    taskId, eventId: occurrenceId, projectCommentId: "legacy-one-off-conflict-comment",
    mappingRevision: 3, updatedAt: "2098-12-31T12:00:00.000Z" };
  clients.projectComments.push({ id: legacy.projectCommentId, project_id: projectId,
    content: serializeMappingComment(legacy, projectId, undefined, legacy.mappingRevision) });
  const sync = new Synchronizer(state, undefined, async () => clients);

  const result = await sync.reconcile(PROFILE);

  assert.equal(result.unverified, 1);
  assert.equal(clients.tasks.get(taskId).due.is_recurring, undefined);
  assert.equal(clients.todoistUpserts.length, 0);
  assert.equal(clients.calendarCorrelationWrites.length, 0);
  assert.equal(clients.projectComments[0].content,
    serializeMappingComment(legacy, projectId, undefined, legacy.mappingRevision));
});

test("legacy one-off guard reports an exact due mismatch without changing either provider", async () => {
  const taskId = "legacy-one-off-due-mismatch-task";
  const occurrenceId = `${MASTER}_20990105`;
  const task = { id: taskId, content: "Daily reminder", description: "Same notes",
    project_id: profiles[PROFILE].todoistProjectId, due: { date: "2099-01-06" } };
  const master = { id: MASTER, iCalUID: SERIES, etag: "legacy-daily-master-v1", status: "confirmed",
    summary: task.content, description: task.description, start: { date: "2099-01-01" },
    end: { date: "2099-01-02" }, recurrence: ["RRULE:FREQ=DAILY"] };
  const active = { ...instance(occurrenceId, "2099-01-05", "2099-01-06"), etag: "legacy-daily-occurrence-v1",
    summary: task.content, description: task.description };
  const state = new FakeState();
  const clients = fakeClients(state, [active], new Map([[taskId, structuredClone(task)]]), undefined, [master]);
  const projectId = profiles[PROFILE].todoistProjectId;
  const legacy = { profile: PROFILE, projectId, calendarId: profiles[PROFILE].calendarId,
    taskId, eventId: occurrenceId, projectCommentId: "legacy-one-off-due-mismatch-comment",
    mappingRevision: 3, updatedAt: "2098-12-31T12:00:00.000Z" };
  const originalComment = serializeMappingComment(legacy, projectId, undefined, legacy.mappingRevision);
  clients.projectComments.push({ id: legacy.projectCommentId, project_id: projectId, content: originalComment });
  const sync = new Synchronizer(state, undefined, async () => clients);

  const result = await sync.reconcile(PROFILE);

  assert.equal(result.unverified, 1);
  assert.equal(result.diagnostics.unverified_legacy_task_due_mismatch, 1);
  assert.equal(clients.tasks.get(taskId).due.is_recurring, undefined);
  assert.equal(clients.todoistUpserts.length, 0);
  assert.equal(clients.calendarCorrelationWrites.length, 0);
  assert.equal(clients.projectComments[0].content, originalComment);
});

test("an exact legacy one-off link to an unsupported Calendar rule is non-blocking and unchanged", async () => {
  const taskId = "legacy-one-off-unsupported-task";
  const occurrenceId = `${MASTER}_20990105`;
  const task = { id: taskId, content: "Hourly reminder", description: "Same notes",
    project_id: profiles[PROFILE].todoistProjectId, due: { date: "2099-01-05" } };
  const master = { id: MASTER, iCalUID: SERIES, etag: "legacy-hourly-master-v1", status: "confirmed",
    summary: task.content, description: task.description, start: { date: "2099-01-01" },
    end: { date: "2099-01-02" }, recurrence: ["RRULE:FREQ=HOURLY"] };
  const active = { ...instance(occurrenceId, "2099-01-05", "2099-01-06"), etag: "legacy-hourly-occurrence-v1",
    summary: task.content, description: task.description };
  const state = new FakeState();
  const clients = fakeClients(state, [active], new Map([[taskId, structuredClone(task)]]), undefined, [master]);
  const projectId = profiles[PROFILE].todoistProjectId;
  const legacy = { profile: PROFILE, projectId, calendarId: profiles[PROFILE].calendarId,
    taskId, eventId: occurrenceId, projectCommentId: "legacy-one-off-unsupported-comment",
    mappingRevision: 3, updatedAt: "2098-12-31T12:00:00.000Z" };
  const originalComment = serializeMappingComment(legacy, projectId, undefined, legacy.mappingRevision);
  clients.projectComments.push({ id: legacy.projectCommentId, project_id: projectId, content: originalComment });
  const sync = new Synchronizer(state, undefined, async () => clients);

  const result = await sync.reconcile(PROFILE);

  assert.equal(result.unsupported, 1, JSON.stringify({ result, audits: state.audits }));
  assert.equal(result.unverified, 0);
  assert.equal(result.diagnostics.unsupported_legacy_one_off_rule, 1);
  assert.equal(result.details.length, 1);
  assert.equal(result.details[0].id, MASTER);
  assert.equal(result.details[0].title, task.content);
  assert.equal(result.details[0].recurrence, "RRULE:FREQ=HOURLY");
  assert.match(result.details[0].url, /^https:\/\/calendar\.google\.com\//);
  const summaryAudit = state.audits.find(entry => entry.action === "calendar_recurrence_reconciliation_summary");
  assert.equal(summaryAudit.detail.details, undefined);
  const summary = formatReconciliationOutcome({ profile: PROFILE, pending: false, generation: "test",
    reason: "manual", requestedAt: "2099-01-01T00:00:00.000Z", status: "succeeded", unresolved: 0,
    result: { recurrence_unsupported: result.unsupported }, recurrenceDetails: result.details });
  assert.match(summary, /Unsupported recurrences: 1/);
  assert.match(summary, /Hourly reminder/);
  assert.match(summary, /RRULE:FREQ=HOURLY/);
  assert.match(summary, /calendar\.google\.com/);
  assert.match(summary, /No action required/);
  assert.equal(clients.tasks.get(taskId).due.is_recurring, undefined);
  assert.equal(clients.todoistUpserts.length, 0);
  assert.equal(clients.calendarCorrelationWrites.length, 0);
  assert.equal(clients.projectComments[0].content, originalComment);
});

test("an unverified legacy occurrence link remains an unverified recurrence outcome", async () => {
  const taskId = "annual-unverified-occurrence-task";
  const occurrenceId = `${MASTER}_20270902`;
  const task = { id: taskId, content: "Annual renewal", description: "",
    project_id: profiles[PROFILE].todoistProjectId,
    due: { date: "2027-09-02", string: "every year", is_recurring: true } };
  const master = { id: MASTER, iCalUID: SERIES, etag: "unverified-master-v1", status: "confirmed",
    summary: task.content, description: "", start: { date: "2026-09-02" }, end: { date: "2026-09-03" },
    recurrence: ["RRULE:FREQ=YEARLY"], extendedProperties: { shared: { taskId, syncTaskId: "" } } };
  const active = { ...instance(occurrenceId, "2027-09-02", "2027-09-03"), etag: "unverified-occurrence-v1",
    summary: task.content, description: "", extendedProperties: { shared: { taskId } } };
  const state = new FakeState();
  const clients = fakeClients(state, [active], new Map([[taskId, task]]), undefined, [master]);
  const projectId = profiles[PROFILE].todoistProjectId;
  const legacy = { profile: PROFILE, projectId, calendarId: profiles[PROFILE].calendarId,
    taskId, eventId: occurrenceId, projectCommentId: "unverified-mapping-comment",
    mappingRevision: 4, updatedAt: "2026-12-15T21:00:00.000Z" };
  const originalComment = serializeMappingComment(legacy, projectId, undefined, legacy.mappingRevision);
  clients.projectComments.push({ id: legacy.projectCommentId, project_id: projectId, content: originalComment });
  const sync = new Synchronizer(state, undefined, async () => clients);

  const result = await sync.reconcile(PROFILE);

  assert.equal(result.total, 1);
  assert.equal(result.unverified, 1);
  assert.equal(result.diagnostics.unverified_malformed_correlation, 1,
    JSON.stringify({ diagnostics: result.diagnostics, audits: state.audits }));
  assert.equal(result.repaired, 0);
  const mismatchAudit = state.audits.find(entry => entry.action === "calendar_recurrence_legacy_occurrence_identity_unverified");
  assert.equal(mismatchAudit?.detail.reason, "provider_identity_or_recurrence_mismatch");
  assert.ok(mismatchAudit?.detail.mismatchCategories?.includes("malformed_correlation"));
  assert.equal(clients.projectComments[0].content, originalComment);
  assert.equal(clients.calendarCorrelationWrites.length, 0);
  assert.equal(clients.todoistUpserts.length, 0);
  assert.equal(clients.calendarUpserts.length, 0);

  clients.events.get(MASTER).extendedProperties.shared.syncProfile = "work";
  const identityMismatch = await sync.reconcile(PROFILE);
  assert.equal(identityMismatch.unverified, 1);
  assert.equal(identityMismatch.diagnostics.unverified_profile_correlation_mismatch, 1);
  const identityAudit = state.audits.filter(entry => entry.action === "calendar_recurrence_legacy_occurrence_identity_unverified").at(-1);
  assert.ok(identityAudit?.detail.mismatchCategories?.includes("profile_correlation_mismatch"));
  assert.ok(identityAudit.detail.mismatchCategories.every(category => /^[a-z_]+$/.test(category)),
    "diagnostic categories contain no provider identities or task content");
});

test("unsupported legacy Calendar recurrence preserves its existing Todoist mirror", async () => {
  const expired = instance("expired", "2000-01-01", "2000-01-02");
  const next = instance("next", "2099-01-01", "2099-01-02");
  const later = instance("later", "2100-01-01", "2100-01-02");
  const link = linkFor(expired, "task-old");
  delete link.calendarProgressVersion; // exercise migration of the old rolling mirror
  const state = new FakeState(link);
  const tasks = new Map([[link.taskId, { id: link.taskId, content: expired.summary, description: "", due: { date: expired.start.date } }]]);
  const clients = fakeClients(state, [expired, next, later], tasks);
  const sync = new Synchronizer(state, undefined, async () => clients);

  await sync.reconcile(PROFILE);

  assert.deepEqual(clients.todoistDeletes, []);
  assert.deepEqual(clients.todoistUpserts, []);
  assert.equal(state.links[0].activeInstanceId, undefined);
  assert.equal(state.links[0].taskId, "task-old");
  assert.equal(tasks.get("task-old").due.is_recurring, undefined);
  assert.equal(state.audits.some((entry) => entry.action === "calendar_recurrence_todoist_rule_unsupported"
    && entry.detail.existingMirrorPreserved), true);
});

test("new unsupported Calendar recurrence does not create a flattened one-off mirror", async () => {
  const current = instance("hourly-current", "2099-01-01", "2099-01-02");
  const next = instance("hourly-next", "2099-01-02", "2099-01-03");
  const state = new FakeState();
  const clients = fakeClients(state, [current, next]);
  const master = { id: MASTER, iCalUID: SERIES, status: "confirmed", summary: current.summary,
    start: { date: "2099-01-01" }, recurrence: ["RRULE:FREQ=HOURLY"] };
  clients.events.set(MASTER, master);
  const sync = new Synchronizer(state, undefined, async () => clients);

  await sync.applyCalendarSeries({ id: "unsupported-series", kind: "calendar", profile: PROFILE,
    mode: "aws", receivedAt: "2026-10-26T12:00:00Z", headers: {}, body: "" }, master, clients.todoist);

  assert.deepEqual(clients.todoistUpserts, []);
  assert.deepEqual(clients.todoistDeletes, []);
  assert.equal(state.links.length, 0);
  assert.equal(state.audits.some((entry) => entry.action === "calendar_recurrence_todoist_rule_unsupported"), true);
});

for (const link of [
  { label: "taskId and syncTaskId on the master", master: { taskId: true, syncTaskId: true } },
  { label: "legacy syncTaskId on the master", master: { syncTaskId: true } },
  { label: "taskId on the confirmed occurrence", active: { taskId: true, syncSeriesId: true } },
]) {
test(`an exact Calendar ${link.label} repairs a missing mapping for unsupported recurrence without a blocking conflict`, async () => {
  const taskId = "exact-unsupported-linked-task";
  const current = instance("exact-unsupported-current", "2099-01-01", "2099-01-02");
  current.extendedProperties = { shared: { ...(link.active?.taskId ? { taskId } : {}),
    ...(link.active?.syncTaskId ? { syncTaskId: taskId } : {}),
    ...(link.active?.syncSeriesId ? { syncSeriesId: taskId } : {}) } };
  const task = { id: taskId, project_id: profiles[PROFILE].todoistProjectId,
    content: current.summary, description: current.description, updated_at: "2098-12-01T12:00:00Z",
    due: { date: current.start.date, string: "every! 3 days", is_recurring: true } };
  const state = new FakeState();
  const master = { id: MASTER, iCalUID: SERIES, status: "confirmed", etag: "unsupported-linked-master",
    summary: task.content, description: task.description, start: { date: "2098-12-31" }, end: { date: "2099-01-01" },
    recurrence: ["RRULE:FREQ=HOURLY"], extendedProperties: { shared: { ...(link.master?.taskId ? { taskId } : {}),
      ...(link.master?.syncTaskId ? { syncTaskId: taskId } : {}),
      syncSchemaVersion: "2", syncProfile: PROFILE, syncCalendarId: profiles[PROFILE].calendarId,
      syncEventId: MASTER, syncMasterEventId: MASTER, syncSeriesId: taskId } } };
  const clients = fakeClients(state, [current], new Map([[taskId, task]]), undefined, [master]);
  const sync = new Synchronizer(state, undefined, async () => clients);
  const beforeSchedule = { start: structuredClone(master.start), end: structuredClone(master.end), recurrence: [...master.recurrence] };

  const outcome = await sync.applyCalendarSeries({ id: "unsupported-linked-master-delta", kind: "calendar", profile: PROFILE,
    mode: "aws", receivedAt: "2098-12-01T12:00:01Z", headers: {}, body: "" }, master, clients.todoist);

  assert.equal(outcome, "unsupported", JSON.stringify(state.audits));
  assert.equal(clients.todoistUpserts.length, 0);
  assert.equal(clients.todoistDeletes.length, 0);
  assert.equal(clients.todoistRecurringUpdates.length, 0);
  assert.equal(clients.projectComments.length, 1, "the exact task link on the Calendar series repairs the missing project link");
  const mapping = parseMappingComment(clients.projectComments[0])?.payload;
  assert.equal(mapping?.taskId, taskId);
  assert.equal(mapping?.masterEventId, master.id);
  assert.equal(mapping?.seriesId, taskId, "the exact provider series identity is preserved");
  assert.deepEqual({ start: clients.events.get(MASTER).start, end: clients.events.get(MASTER).end,
    recurrence: clients.events.get(MASTER).recurrence }, beforeSchedule);
  assert.equal(clients.events.get(MASTER).extendedProperties.shared.taskId
    || clients.events.get(MASTER).extendedProperties.shared.syncTaskId, taskId);
  assert.ok(state.audits.some(entry => entry.action === "calendar_recurrence_todoist_rule_unsupported"
    && entry.detail.nonBlocking === true && entry.detail.existingMirrorPreserved === true));
  assert.equal(state.audits.some(entry => /conflict|review/i.test(entry.action)), false);
});
}

test("Calendar reconciliation adopts the unique unlinked recurring Todoist candidate", async () => {
  const current=instance("unlinked-current","2099-01-02","2099-01-03");
  const task={id:"existing-unlinked-task",project_id:profiles[PROFILE].todoistProjectId,
    content:current.summary,description:current.description,
    due:{date:current.start.date,string:"every week",is_recurring:true}};
  const state=new FakeState();
  const master={id:MASTER,iCalUID:SERIES,status:"confirmed",summary:task.content,description:task.description,
    start:{date:"2010-01-01"},end:{date:"2010-01-02"},recurrence:["RRULE:FREQ=WEEKLY"],etag:"unlinked-master",
    extendedProperties:{shared:{todoistRecurrence:"every week"}}};
  const clients=fakeClients(state,[current],new Map([[task.id,task]]),undefined,[master]);
  clients.calendar.listInstancesInWindow=async(_id,start,end)=>{
    const from=start.slice(0,10),to=end.slice(0,10);
    return [current].filter(item=>item.start.date>=from&&item.start.date<to).map(item=>structuredClone(item));
  };
  const sync=new Synchronizer(state,undefined,async()=>clients);
  const result=await sync.applyCalendarSeries({id:"unlinked-calendar-series",kind:"calendar",profile:PROFILE,
    mode:"aws",receivedAt:"2026-11-26T12:00:00Z",headers:{},body:""},master,clients.todoist);

  assert.equal(result,"repaired");
  assert.equal(clients.todoistUpserts.length,0);
  assert.equal(clients.todoistRecurringUpdates.length,0);
  assert.equal(clients.tasks.size,1,"candidate adoption must keep the existing Todoist task ID");
  assert.equal(clients.projectComments.length,1);
  const recoveredMapping = parseMappingComment(clients.projectComments[0])?.payload;
  assert.equal(recoveredMapping?.taskId,task.id);
  assert.equal(recoveredMapping?.seriesId,task.id,"Todoist-native series identity must survive loss of both provider links");
  assert.equal(clients.events.get(MASTER).extendedProperties.shared.taskId,task.id);
  assert.equal(clients.events.get(MASTER).extendedProperties.shared.syncSeriesId,task.id);
  assert.equal(state.audits.at(-1).action,"calendar_provider_pair_recovered_by_unique_match");
});

test("Calendar delta worker rediscovers a weekly pair with no provider links or legacy mapping", async () => {
  const current = instance("incremental-unlinked-current", "2099-01-02", "2099-01-03");
  const task = {
    id: "incremental-existing-unlinked-task",
    project_id: profiles[PROFILE].todoistProjectId,
    content: current.summary,
    description: current.description,
    due: { date: current.start.date, string: "every week", is_recurring: true },
  };
  const master = {
    id: MASTER, iCalUID: SERIES, status: "confirmed", summary: task.content,
    // The series master keeps its original historical anchor while the task
    // represents the exact current occurrence. Rediscovery must compare the
    // active instance identity/effective start, not master.start to task.due.
    description: task.description, start: { date: "2010-01-01" }, end: { date: "2010-01-02" },
    recurrence: ["RRULE:FREQ=WEEKLY"], etag: "incremental-unlinked-master",
  };
  const state = new FakeState();
  const clients = fakeClients(state, [current], new Map([[task.id, task]]), master);
  const sync = new Synchronizer(state, undefined, async () => clients);
  const delivery = {
    id: "incremental-calendar-unlinked-series", kind: "calendar", profile: PROFILE,
    mode: "aws", receivedAt: "2026-11-26T12:00:00Z", headers: {}, body: "",
  };

  await sync.process(delivery);

  assert.equal(clients.projectComments.length, 1, JSON.stringify(state.audits));
  const linkedComment = parseMappingComment(clients.projectComments[0]);
  assert.equal(clients.todoistUpserts.length, 0);
  assert.equal(clients.todoistDeletes.length, 0);
  assert.equal(clients.tasks.size, 1, "candidate recovery must preserve the existing Todoist task ID");
  assert.equal(clients.projectComments.length, 1);
  assert.equal(linkedComment?.payload.taskId, task.id);
  assert.equal(linkedComment?.payload.masterEventId, master.id);
  assert.equal(linkedComment?.payload.seriesId, master.iCalUID,
    "Calendar-native identity must survive discovery after both correlations are absent");
  assert.equal(linkedComment?.payload.activeInstanceId, undefined);
  assert.equal(clients.events.get(master.id).extendedProperties.shared.taskId, task.id);
  assert.equal(clients.events.get(master.id).extendedProperties.shared.syncTaskId, task.id);
  assert.equal(clients.events.get(master.id).extendedProperties.shared.syncSeriesId, master.iCalUID);
  assert.ok(state.audits.some(entry => entry.action === "calendar_provider_pair_recovered_by_unique_match"));

  await sync.process({ ...delivery, id: "incremental-calendar-unlinked-series-replay" });
  assert.equal(clients.todoistUpserts.length, 0);
  assert.equal(clients.tasks.size, 1, "replayed delta must not create a duplicate task");
  assert.equal(clients.projectComments.length, 1, "replayed delta must retain one exact provider mapping");
  assert.equal(clients.events.get(master.id).extendedProperties.shared.taskId, task.id);
});

test("Calendar reconciliation refuses multiple compatible unlinked recurring tasks", async () => {
  const current=instance("ambiguous-current","2099-01-01","2099-01-02");
  const next=instance("ambiguous-next","2099-01-02","2099-01-03");
  const task={project_id:profiles[PROFILE].todoistProjectId,content:current.summary,description:current.description,
    due:{date:current.start.date,string:"every day",is_recurring:true}};
  const tasks=new Map([["candidate-a",{...task,id:"candidate-a"}],["candidate-b",{...task,id:"candidate-b"}]]);
  const state=new FakeState();
  const master={id:MASTER,iCalUID:SERIES,status:"confirmed",summary:task.content,description:task.description,
    start:{date:"2099-01-01"},end:{date:"2099-01-02"},recurrence:["RRULE:FREQ=DAILY"],etag:"ambiguous-master"};
  const clients=fakeClients(state,[current,next],tasks,undefined,[master]);
  const sync=new Synchronizer(state,undefined,async()=>clients);
  const result=await sync.applyCalendarSeries({id:"ambiguous-calendar-series",kind:"calendar",profile:PROFILE,
    mode:"aws",receivedAt:"2026-11-26T12:00:00Z",headers:{},body:""},master,clients.todoist);

  assert.equal(result,"blocked");
  assert.equal(clients.projectComments.length,0);
  assert.equal(clients.todoistUpserts.length,0);
  assert.equal(state.audits.at(-1).action,"calendar_provider_pair_ambiguous");
});

test("Calendar-origin recurring discovery fails closed when the Todoist project inventory is unavailable", async () => {
  const current=instance("inventory-current","2099-01-01","2099-01-02");
  const task={id:"existing-unlinked-task",project_id:profiles[PROFILE].todoistProjectId,
    content:current.summary,description:current.description,
    due:{date:current.start.date,string:"every day",is_recurring:true}};
  const state=new FakeState();
  const master={id:MASTER,iCalUID:SERIES,status:"confirmed",summary:task.content,description:task.description,
    start:{date:"2099-01-01"},end:{date:"2099-01-02"},recurrence:["RRULE:FREQ=DAILY"],etag:"inventory-master"};
  const clients=fakeClients(state,[current],new Map([[task.id,task]]),undefined,[master]);
  clients.todoist.listTasks=async()=>{throw new Error("Todoist project inventory timed out");};
  const sync=new Synchronizer(state,undefined,async()=>clients);

  await assert.rejects(sync.applyCalendarSeries({id:"incomplete-todoist-inventory",kind:"calendar",profile:PROFILE,
    mode:"aws",receivedAt:"2026-11-26T12:00:00Z",headers:{},body:""},master,clients.todoist),
  /Todoist project inventory timed out/);

  assert.equal(clients.projectComments.length,0);
  assert.equal(clients.todoistUpserts.length,0);
  assert.equal(clients.todoistDeletes.length,0);
  assert.equal(clients.todoistRecurringUpdates.length,0);
  assert.equal(state.links.length,0);
  assert.equal(clients.events.get(master.id).extendedProperties,undefined);
});

test("repeated Calendar master notifications upgrade an exact one-off mirror to native recurrence once", async () => {
  const current = instance("current", "2099-01-01", "2099-01-02");
  const next = instance("next", "2100-01-01", "2100-01-02");
  const link = linkFor(current);
  const state = new FakeState(link);
  const tasks = new Map([[link.taskId, { id: link.taskId, project_id: profiles[PROFILE].todoistProjectId,
    content: current.summary, description: "", due: { date: current.start.date } }]]);
  const master = { id: MASTER, iCalUID: SERIES, summary: current.summary, start: structuredClone(current.start),
    recurrence: ["RRULE:FREQ=YEARLY"], status: "confirmed" };
  const clients = fakeClients(state, [current, next], tasks, master);
  const sync = new Synchronizer(state, undefined, async () => clients);
  const delivery = { id: "calendar-master", kind: "calendar", profile: PROFILE, mode: "aws", receivedAt: "2026-09-06T00:00:00Z", headers: {}, body: "" };

  await sync.process(delivery);
  await sync.process({ ...delivery, id: "calendar-master-2" });

  assert.deepEqual(clients.todoistDeletes, []);
  assert.equal(clients.todoistUpserts.length, 1);
  assert.equal(clients.todoistUpserts[0].existingId, link.taskId);
  assert.equal(clients.todoistUpserts[0].payload.due.is_recurring, true);
  assert.equal(state.links[0].activeInstanceId, undefined);
  assert.equal(state.mappingsByTask.get(link.taskId).recurrenceOwner, undefined);
  assert.equal(state.mappingsByTask.get(link.taskId).seriesId, SERIES);
});

test("explicit cancellation of an earlier occurrence preserves the provider series correlation", async () => {
  const earlier = instance("day-20", "2099-10-20", "2099-10-21", "cancelled");
  const active = instance("day-21", "2099-10-21", "2099-10-22");
  // Some Google cancelled exceptions omit iCalUID; the master ID still resolves
  // to the existing recurrence link, not to a standalone task deletion.
  delete earlier.iCalUID;
  const link = linkFor(active);
  const state = new FakeState(link);
  const stale = { ...mappingFromLink(link), eventId: earlier.id, taskId: "old-task",
    activeInstanceId: earlier.id, originalStart: earlier.start.date };
  state.storeMapping(stale);
  state.canonicalByEvent.add(earlier.id);
  const tasks = new Map([[link.taskId, {
    id: link.taskId, project_id: profiles[PROFILE].todoistProjectId, content: active.summary, description: "",
    due: { date: active.start.date, string: "every day", is_recurring: true },
  }]]);
  const clients = fakeClients(state, [earlier, active], tasks, earlier);
  const sync = new Synchronizer(state, undefined, async () => clients);
  const delivery = {
    id: "cancel-earlier", kind: "calendar", profile: PROFILE,
    mode: "aws", receivedAt: "2099-10-21T09:00:00Z", headers: {}, body: "",
  };

  await sync.process(delivery);
  assert.equal(state.mappingsByEvent.get(MASTER).taskId, link.taskId);
  assert.equal(state.mappingsByTask.get(link.taskId).eventId, MASTER);
  assert.equal(state.links[0].activeInstanceId, undefined);
  assert.equal(state.links[0].taskId, link.taskId);
  assert.equal(tasks.has(link.taskId), true);
  assert.deepEqual(clients.todoistDeletes, []);
  assert.deepEqual(clients.todoistUpserts, []);
  assert.deepEqual(clients.calendarDeletes, []);
  assert.equal(state.audits.some((entry) =>
    entry.action === "calendar_recurrence_earlier_instance_cancellation_honored"
      || entry.action === "calendar_recurrence_earlier_instance_cancellation_noop"), true);

  await sync.process({ ...delivery, id: "cancel-earlier-delayed-duplicate" });
  await sync.reconcile(PROFILE);
  await sync.reconcile(PROFILE);
  const providerMapping=JSON.parse(clients.projectComments[0].content.split("\n")[1]);
  assert.equal(providerMapping.eventId,MASTER,"the provider stores one stable master correlation");
  assert.equal(providerMapping.activeInstanceId,undefined);
  assert.equal(state.links[0].activeInstanceId, undefined);
  assert.deepEqual(clients.todoistDeletes, []);
  assert.deepEqual(clients.todoistUpserts, []);
});

test("missing recurringEventId and iCalUID on an earlier cancellation cannot roll the active task", async () => {
  const earlier = instance("day-20", "2099-10-20", "2099-10-21", "cancelled");
  const active = instance("day-21", "2099-10-21", "2099-10-22");
  const delta = { ...earlier };
  delete delta.recurringEventId;
  delete delta.iCalUID;
  const link = linkFor(active);
  const state = new FakeState(link);
  const stale = { ...mappingFromLink(link), eventId: earlier.id, taskId: "stale-task",
    originalStart: earlier.start.date };
  state.storeMapping(stale);
  state.canonicalByEvent.add(earlier.id);
  const tasks = new Map([[link.taskId, {
    id: link.taskId, project_id: profiles[PROFILE].todoistProjectId, content: active.summary,
    due: { date: active.start.date, string: "every day", is_recurring: true },
  }]]);
  const clients = fakeClients(state, [earlier, active], tasks, delta);
  // Google direct read can still return complete instance metadata despite
  // omitting it from the webhook/delta. The persisted mapping resolves the link.
  clients.events.set(earlier.id, structuredClone(earlier));
  const sync = new Synchronizer(state, undefined, async () => clients);
  await sync.process({
    id: "metadata-free-cancelled-delta", kind: "calendar", profile: PROFILE,
    mode: "aws", receivedAt: "2099-10-21T09:00:00Z", headers: {}, body: "",
  });
  assert.equal(state.links[0].activeInstanceId, undefined);
  assert.equal(state.links[0].taskId, link.taskId);
  assert.equal(state.mappingsByEvent.get(MASTER).taskId, link.taskId);
  assert.equal(tasks.has(link.taskId), true);
  assert.deepEqual(clients.todoistDeletes, []);
  assert.deepEqual(clients.todoistUpserts, []);
  assert.equal(state.audits.some((entry) =>
    entry.action === "calendar_recurrence_earlier_instance_cancellation_honored"
      || entry.action === "calendar_recurrence_earlier_instance_cancellation_noop"), true);
});

test("missing recurrence metadata on both delta and direct read must not delete the active task", async () => {
  const earlier = instance("day-20", "2099-10-20", "2099-10-21", "cancelled");
  const active = instance("day-21", "2099-10-21", "2099-10-22");
  const delta = { ...earlier };
  delete delta.recurringEventId;
  delete delta.iCalUID;
  const link = linkFor(active);
  const state = new FakeState(link);
  state.storeMapping({ ...mappingFromLink(link), eventId: earlier.id, taskId: "stale-task" });
  const tasks = new Map([[link.taskId, {
    id: link.taskId, content: active.summary, due: { date: active.start.date },
  }]]);
  const clients = fakeClients(state, [earlier, active], tasks, delta);
  const sync = new Synchronizer(state, undefined, async () => clients);
  await sync.process({
    id: "unverified-metadata-free-delta", kind: "calendar", profile: PROFILE,
    mode: "aws", receivedAt: "2099-10-21T09:00:00Z", headers: {}, body: "",
  });
  assert.equal(state.links[0].activeInstanceId, undefined);
  assert.equal(tasks.has(link.taskId), true);
  assert.deepEqual(clients.todoistDeletes, []);
  assert.deepEqual(clients.todoistUpserts, []);
  const providerMapping=JSON.parse(clients.projectComments[0].content.split("\n")[1]);
  assert.equal(providerMapping.activeInstanceId,undefined,"provider correlation stays at the stable master");
});

test("an earlier cancelled event-side duplicate for the active task never removes TASK or TASKOWNER", async () => {
  const earlier = instance("day-20", "2099-10-20", "2099-10-21", "cancelled");
  const active = instance("day-21", "2099-10-21", "2099-10-22");
  const link = linkFor(active);
  const state = new FakeState(link);
  state.mappingsByEvent.set(earlier.id, {
    ...mappingFromLink(link), eventId: earlier.id, originalStart: earlier.start.date,
  });
  const tasks = new Map([[link.taskId, {
    id: link.taskId, content: active.summary, due: { date: active.start.date },
  }]]);
  const clients = fakeClients(state, [earlier, active], tasks, earlier);
  const sync = new Synchronizer(state, undefined, async () => clients);
  await sync.process({
    id: "same-task-earlier", kind: "calendar", profile: PROFILE,
    mode: "aws", receivedAt: "2099-10-21T09:00:00Z", headers: {}, body: "",
  });
  assert.equal(state.mappingsByTask.get(link.taskId).eventId, MASTER);
  assert.equal(state.links[0].activeInstanceId, undefined);
  assert.deepEqual(clients.todoistDeletes, []);
});

test("stale Calendar cancellation delta without provider confirmation cannot purge earlier occurrence", async () => {
  const earlier = instance("day-20", "2099-10-20", "2099-10-21", "cancelled");
  const active = instance("day-21", "2099-10-21", "2099-10-22");
  const link = linkFor(active);
  const state = new FakeState(link);
  state.canonicalByEvent.add(earlier.id);
  const clients = fakeClients(state, [earlier, active], new Map(), earlier);
  clients.events.set(earlier.id, { ...earlier, status: "confirmed" });
  const sync = new Synchronizer(state, undefined, async () => clients);
  await sync.process({
    id: "unverified-delete", kind: "calendar", profile: PROFILE,
    mode: "aws", receivedAt: "2099-10-21T09:00:00Z", headers: {}, body: "",
  });
  assert.equal(state.canonicalByEvent.has(earlier.id), true);
  assert.equal(state.links[0].activeInstanceId, undefined);
  assert.equal(state.audits.some((entry) => entry.action ===
    "calendar_recurrence_stale_instance_cancellation_ignored"), true);
});

test("cancellation of a future nonactive instance leaves the current task and master untouched", async () => {
  const active = instance("day-20", "2099-10-20", "2099-10-21");
  const future = instance("day-21", "2099-10-21", "2099-10-22", "cancelled");
  const link = linkFor(active);
  const state = new FakeState(link);
  const tasks = new Map([[link.taskId, {
    id: link.taskId, content: active.summary, due: { date: active.start.date },
  }]]);
  const clients = fakeClients(state, [active, future], tasks, future);
  const sync = new Synchronizer(state, undefined, async () => clients);
  await sync.process({
    id: "future-cancelled", kind: "calendar", profile: PROFILE,
    mode: "aws", receivedAt: "2099-10-20T09:00:00Z", headers: {}, body: "",
  });
  assert.equal(state.links[0].activeInstanceId, undefined);
  assert.deepEqual(clients.todoistDeletes, []);
  assert.deepEqual(clients.todoistUpserts, []);
  assert.deepEqual(clients.calendarDeletes, []);
});

test("cancelling the currently active instance advances the same native task without deleting the master", async () => {
  const current = instance("day-20", "2099-10-20", "2099-10-21", "cancelled");
  const successor = instance("day-21", "2099-10-21", "2099-10-22");
  const link = linkFor(current);
  const state = new FakeState(link);
  const tasks = new Map([[link.taskId, {
    id: link.taskId, content: current.summary, due: { date: current.start.date, string: "every day", is_recurring: true },
  }]]);
  const master = { id: MASTER, iCalUID: SERIES, status: "confirmed", summary: current.summary,
    start: { date: current.start.date }, recurrence: ["RRULE:FREQ=DAILY"] };
  const clients = fakeClients(state, [current, successor], tasks, current, [master]);
  const sync = new Synchronizer(state, undefined, async () => clients);
  await sync.process({
    id: "current-cancelled", kind: "calendar", profile: PROFILE,
    mode: "aws", receivedAt: "2099-10-20T09:00:00Z", headers: {}, body: "",
  });
  assert.deepEqual(clients.todoistDeletes, []);
  assert.equal(clients.todoistRecurringUpdates.length, 1, JSON.stringify(state.audits));
  assert.equal(state.links[0].activeInstanceId, undefined);
  assert.equal(state.links[0].masterEventId, MASTER);
  assert.equal(state.links[0].taskId, link.taskId);
  assert.deepEqual(clients.calendarDeletes, []);
});

test("a correlation conflict during Calendar cancellation reports the delta occurrence and the master readback", async t => {
  const cancelled = instance("cancelled-occurrence", "2099-10-20", "2099-10-21", "cancelled");
  const successor = instance("successor", "2099-10-21", "2099-10-22");
  const link = linkFor(cancelled);
  const state = new FakeState(link);
  const task = { id: link.taskId, content: cancelled.summary,
    due: { date: cancelled.start.date, string: "every day", is_recurring: true } };
  const master = { id: MASTER, iCalUID: SERIES, status: "confirmed", summary: cancelled.summary,
    start: cancelled.start, recurrence: ["RRULE:FREQ=DAILY"] };
  const clients = fakeClients(state, [cancelled, successor], new Map([[task.id, task]]), cancelled, [master]);
  const calendar = new GoogleCalendar({}, profiles[PROFILE].calendarId);
  t.mock.method(calendar, "getEvent", async id => {
    assert.equal(id, MASTER);
    return { ...master, status: "cancelled", extendedProperties: { shared: { taskId: "foreign-task" } } };
  });
  t.mock.method(calendar, "updateSharedEventPropertiesIfUnchanged", async () => {
    assert.fail("the foreign link must survive cleanup");
  });
  clients.calendar.ensureTaskCorrelation = calendar.ensureTaskCorrelation.bind(calendar);
  const update = t.mock.method(clients.todoist, "updateComment");
  const upsert = t.mock.method(clients.todoist, "upsertProjectComment");
  const cursor = t.mock.method(state, "putSyncToken");
  const sync = new Synchronizer(state, undefined, async () => clients);
  await assert.rejects(sync.process({
    id: "cancelled-occurrence-delta", kind: "calendar", profile: PROFILE,
    mode: "aws", receivedAt: "2099-10-20T09:00:00Z", headers: {}, body: "",
  }), error => {
    assert.ok(error instanceof ReconciliationItemError);
    assert.ok(error.cause instanceof CalendarCorrelationConflictError);
    assert.equal(error.eventId, cancelled.id);
    assert.equal(error.taskId, task.id);
    assert.deepEqual(error.correlationConflict, {
      eventId: MASTER, taskId: task.id, existingTaskId: "foreign-task", expectedTaskId: task.id,
      profile: PROFILE, stage: "ensureTaskCorrelation", calendarEventState: "cancelled", existingTaskState: "unverified",
    });
    assert.equal(error.correlationConflict, error.cause.correlationConflict);
    return true;
  });
  assert.equal(cursor.mock.callCount(), 0);
  assert.equal(update.mock.callCount(), 0);
  assert.equal(upsert.mock.callCount(), 0);
  assert.deepEqual(clients.todoistDeletes, []);
  assert.deepEqual(clients.calendarDeletes, []);
});

test("Todoist-native active-instance cancellation uses a bounded Calendar occurrence window", async () => {
  const current = instance("todoist-day-20", "2099-10-20", "2099-10-21", "cancelled");
  const successor = instance("todoist-day-21", "2099-10-21", "2099-10-22");
  const task = { id: "task-recurring", project_id: profiles[PROFILE].todoistProjectId,
    content: current.summary, due: { date: "2099-10-20", string: "every day", is_recurring: true } };
  const master = { id: MASTER, iCalUID: SERIES, status: "confirmed", summary: current.summary,
    start: { date: "2099-10-20" }, recurrence: ["RRULE:FREQ=DAILY"],
    extendedProperties: { shared: { taskId: task.id, todoistRecurrence: "every day" } } };
  const link = todoistOwnedLink(master, current, task.id);
  const state = new FakeState(link);
  const clients = fakeClients(state, [current, successor], new Map([[task.id, task]]), current, [master]);
  const originalBoundedRead = clients.calendar.listInstancesInWindow.bind(clients.calendar);
  let boundedRead;
  clients.calendar.listInstances = async () => { throw new Error("unbounded occurrence expansion forbidden"); };
  clients.calendar.listInstancesInWindow = async (masterId, start, end) => {
    boundedRead = { masterId, start, end };
    return originalBoundedRead(masterId, start, end);
  };
  await new Synchronizer(state, undefined, async () => clients).process({
    id: "todoist-native-current-cancelled", kind: "calendar", profile: PROFILE,
    mode: "aws", receivedAt: "2099-10-20T09:00:00Z", headers: {}, body: "",
  });
  assert.equal(clients.todoistRecurringUpdates.length, 1, JSON.stringify(state.audits));
  assert.equal(state.links[0].activeInstanceId, undefined);
  assert.equal(boundedRead.masterId, MASTER);
  assert.ok(Date.parse(boundedRead.end) - Date.parse(boundedRead.start) < 4 * 366 * 24 * 60 * 60_000);
});

test("Calendar delta applies current occurrence cancellation before its Todoist-native master echo", async () => {
  const current = todoistInstance(MASTER, "task-recurring", "todoist-day-20", "2099-10-20", "2099-10-20", "cancelled");
  const successor = todoistInstance(MASTER, "task-recurring", "todoist-day-21", "2099-10-21");
  const task = { id: "task-recurring", project_id: profiles[PROFILE].todoistProjectId,
    content: current.summary, description: "", due: { date: "2099-10-20", string: "every day", is_recurring: true } };
  const master = { id: MASTER, iCalUID: SERIES, status: "confirmed", summary: task.content, description: "",
    start: { date: "2099-10-20", timeZone: "Europe/London" }, recurrence: ["RRULE:FREQ=DAILY"],
    extendedProperties: { shared: { taskId: task.id, syncTaskId: task.id, syncSeriesId: task.id,
      todoistRecurrence: "every day", todoistAnchorStart: "2099-10-20" } } };
  const link = todoistOwnedLink(master, current, task.id);
  const state = new FakeState(link);
  const clients = fakeClients(state, [current, successor], new Map([[task.id, task]]), current, [master]);
  clients.calendar.listDelta = async () => ({ items: [structuredClone(master), structuredClone(current)], nextSyncToken: "ordered-delta" });

  await new Synchronizer(state, undefined, async () => clients).process({
    id: "current-cancelled-and-master-echo", kind: "calendar", profile: PROFILE,
    mode: "aws", receivedAt: "2099-10-20T09:00:00Z", headers: {}, body: "",
  });

  const advanced = clients.tasks.get(task.id);
  assert.equal(advanced.id, task.id);
  assert.equal(advanced.due.date, "2099-10-21");
  assert.equal(advanced.due.is_recurring, true);
  assert.equal(clients.todoistRecurringUpdates.length, 1, JSON.stringify(state.audits));
});

test("cancelled Calendar master still terminates a Calendar-owned recurrence", async () => {
  const current = instance("current", "2099-01-01", "2099-01-02");
  const link = linkFor(current, "task-current");
  const state = new FakeState(link);
  const purges=[];
  state.purgeDeletedPair=async input=>{purges.push(input);return true;};
  const task = { id: link.taskId, content: current.summary, description: "", due: { date: current.start.date } };
  const tasks = new Map([[task.id, task]]);
  const cancelledMaster = {
    id: MASTER,
    iCalUID: SERIES,
    summary: current.summary,
    status: "cancelled",
    recurrence: ["RRULE:FREQ=DAILY;COUNT=3"],
    extendedProperties: { shared: { taskId: link.taskId } },
  };
  const clients = fakeClients(state, [current], tasks, cancelledMaster);
  const sync = new Synchronizer(state, undefined, async () => clients);

  await sync.process({
    id: "calendar-master-cancelled",
    kind: "calendar",
    profile: PROFILE,
    mode: "aws",
    receivedAt: "2099-01-01T12:00:00Z",
    headers: {},
    body: "",
  });

  assert.deepEqual(clients.todoistDeletes, [task.id]);
  assert.equal(clients.projectComments.filter(comment => comment.is_deleted !== true).length, 0, JSON.stringify(clients.projectComments));
  assert.equal(purges.length,1,"verified whole-series deletion purges operational correlation state");
  assert.equal(purges[0].taskId,task.id);
  assert.ok(purges[0].eventIds.includes(MASTER));
  assert.ok(!purges[0].eventIds.includes(current.id));
  assert.ok(purges[0].seriesIds.includes(SERIES));
  assert.equal(purges[0].verifiedLegacyRecurrenceEventId, MASTER,
    "the exact directly verified cancelled master authorizes legacy event-key cleanup");
  assert.equal(state.audits.some((entry) => entry.action === "calendar_recurrence_master_deleted"), true);
});

test("cancelled master delta cannot clean recurrence state without a fresh cancelled-master read", async () => {
  const current = instance("current", "2099-01-01", "2099-01-02");
  const link = linkFor(current, "task-current");
  const state = new FakeState(link);
  let purgeCount = 0;
  state.purgeDeletedPair = async () => { purgeCount++; return true; };
  const task = { id: link.taskId, content: current.summary, description: "", due: { date: current.start.date } };
  const tasks = new Map([[task.id, task]]);
  const cancelledDelta = { id: MASTER, iCalUID: SERIES, summary: current.summary,
    status: "cancelled", recurrence: ["RRULE:FREQ=DAILY;COUNT=3"],
    extendedProperties: { shared: { taskId: link.taskId } } };
  const clients = fakeClients(state, [current], tasks, cancelledDelta);
  clients.events.set(MASTER, { ...cancelledDelta, status: "confirmed", etag: "live-master" });
  const sync = new Synchronizer(state, undefined, async () => clients);

  await assert.rejects(sync.process({ id: "stale-master-cancellation", kind: "calendar", profile: PROFILE,
    mode: "aws", receivedAt: "2099-01-01T12:00:00Z", headers: {}, body: "" }),
  error => error.message.includes("SafeCalendarDeletionReplayError"));

  assert.deepEqual(clients.todoistDeletes, []);
  assert.equal(purgeCount, 0);
});

test("explicit deletion of a Calendar-owned one-off deletes its exact occurrence, not the series master", async () => {
  const current = instance("current", "2099-01-01", "2099-01-02");
  const link = linkFor(current, "task-current");
  const state = new FakeState(link);
  const tasks = new Map([[link.taskId, { id: link.taskId, content: current.summary, description: "", due: { date: current.start.date } }]]);
  const master = { id: MASTER, iCalUID: SERIES, status: "confirmed", start: { date: "2026-01-01" },
    recurrence: ["RRULE:FREQ=WEEKLY"], etag: "master-etag" };
  const clients = fakeClients(state, [current], tasks, undefined, [master]);
  tasks.delete(link.taskId);
  const sync = new Synchronizer(state, undefined, async () => clients);

  await sync.process({
    id: "current-delete-webhook",
    kind: "todoist",
    profile: PROFILE,
    mode: "aws",
    receivedAt: "2026-09-06T00:00:00Z",
    headers: {},
    body: JSON.stringify({
      event_name: "item:deleted",
      event_data: { id: link.taskId, content: current.summary, project_id: "home-project", due: { date: current.start.date }, is_deleted: true },
    }),
  });

  assert.deepEqual(clients.calendarDeletes, [current.id]);
  assert.equal(clients.events.get(MASTER).status, "confirmed");
  assert.deepEqual(clients.events.get(MASTER).recurrence, master.recurrence);
  assert.equal(tasks.has(link.taskId), false);
  assert.equal(clients.projectComments.filter(comment => comment.is_deleted !== true).length, 0);
});

for (const initialStatus of ["confirmed", "cancelled"]) {
  test(`deleting a Calendar-owned one-off linked to a ${initialStatus} series occurrence preserves the master`, async () => {
    const taskId = `occurrence-task-${initialStatus}`;
    const due = "2027-01-05";
    const occurrence = instance(`calendar-series_${due.replaceAll("-", "")}`, due, "2027-01-06", initialStatus);
    const master = { id: MASTER, iCalUID: SERIES, status: "confirmed", summary: occurrence.summary,
      start: { date: "2025-01-05" }, recurrence: ["RRULE:FREQ=YEARLY;UNTIL=20280104"], etag: "master-etag" };
    const link = { ...linkFor(occurrence, taskId), syncedDue: due };
    const state = new FakeState(link);
    const purges = [];
    state.purgeDeletedPair = async input => { purges.push(input); return true; };
    const separateTask = { id: `separate-task-${initialStatus}`, content: "Unrelated active task",
      project_id: profiles[PROFILE].todoistProjectId, due: { date: "2027-01-09" } };
    const separateEvent = { id: `separate-event-${initialStatus}`, status: "confirmed",
      summary: separateTask.content, start: { date: "2027-01-09" }, etag: "separate-event-etag" };
    const tasks = new Map([[separateTask.id, separateTask]]);
    const clients = fakeClients(state, [occurrence], tasks, undefined, [master, separateEvent]);
    const sync = new Synchronizer(state, undefined, async () => clients);

    await sync.process({
      id: `delete-${taskId}`, kind: "todoist", profile: PROFILE, mode: "aws",
      receivedAt: "2026-12-17T12:00:00Z", headers: {},
      body: JSON.stringify({ event_name: "item:deleted", event_data: {
        id: taskId, content: occurrence.summary, project_id: profiles[PROFILE].todoistProjectId,
        due: { date: due }, is_deleted: true,
      } }),
    });

    assert.deepEqual(clients.calendarDeletes, initialStatus === "confirmed" ? [occurrence.id] : []);
    assert.equal(clients.events.get(MASTER).status, "confirmed");
    assert.deepEqual(clients.events.get(MASTER).recurrence, master.recurrence);
    assert.equal(tasks.has(taskId), false, "a deleted Todoist task is never recreated");
    assert.deepEqual(tasks.get(separateTask.id), separateTask);
    assert.deepEqual(clients.events.get(separateEvent.id), separateEvent,
      "the independent active task/event pair is left unchanged");
    assert.deepEqual(purges, [{ profile: PROFILE, taskId, eventIds: [occurrence.id, MASTER], seriesIds: [SERIES, MASTER] }]);
    assert.equal(clients.projectComments.filter(comment => comment.is_deleted !== true).length, 0);
    assert.equal(state.audits.at(-1).action, "todoist_deleted_calendar_occurrence");
  });
}

test("future Calendar instance deletion in a Todoist-owned RRULE is deferred", async () => {
  const task = { id: "task-recurring", content: "Water plants", description: "", due: { date: "2026-09-06", string: "every day", is_recurring: true } };
  const master = { ...toCalendarEvent(task), id: "todoist-master", status: "confirmed" };
  const current = todoistInstance(master.id, task.id, "instance-6", "2026-09-06");
  const cancelledFuture = todoistInstance(master.id, task.id, "instance-7", "2026-09-07", "2026-09-07", "cancelled");
  const later = todoistInstance(master.id, task.id, "instance-8", "2026-09-08");
  const link = todoistOwnedLink(master, current, task.id);
  const state = new FakeState(link);
  const tasks = new Map([[task.id, task]]);
  const clients = fakeClients(state, [current, cancelledFuture, later], tasks, cancelledFuture, [master]);
  const sync = new Synchronizer(state, undefined, async () => clients);

  await sync.process({ id: "calendar-instance-delete", kind: "calendar", profile: PROFILE, mode: "aws", receivedAt: "2026-09-06T10:00:00Z", headers: {}, body: "" });

  assert.deepEqual(clients.todoistDeletes, []);
  assert.deepEqual(clients.todoistRecurringUpdates, []);
  assert.equal(tasks.has(task.id), true);
  assert.equal(state.links[0].activeInstanceId, undefined);
  assert.equal(state.audits.some((entry) => entry.action === "todoist_recurrence_calendar_instance_cancelled_deferred"), true);
});

test("moved Calendar exception can cross another occurrence without changing logical identity", () => {
  const taskId = "task-recurring";
  const masterId = "todoist-master";
  const current = todoistInstance(masterId, taskId, "instance-7", "2026-09-07");
  const moved = todoistInstance(masterId, taskId, "instance-14", "2026-09-14", "2026-09-25");
  const intervening = todoistInstance(masterId, taskId, "instance-21", "2026-09-21");
  const instances = [current, moved, intervening];

  // The 14-Sep logical occurrence has been moved behind 21 Sep. Selection is
  // therefore 21 Sep first, then the moved 14-Sep occurrence on 25 Sep. Its
  // originalStartTime remains 14 Sep so identity is never confused with order.
  const firstNext = selectNextEffectiveTodoistInstance(instances, current.id, current.start.date);
  assert.equal(firstNext?.id, intervening.id);
  assert.equal(firstNext?.originalStartTime.date, "2026-09-21");

  const secondNext = selectNextEffectiveTodoistInstance(instances, intervening.id, intervening.start.date);
  assert.equal(secondNext?.id, moved.id);
  assert.equal(secondNext?.originalStartTime.date, "2026-09-14");
  assert.equal(secondNext?.start.date, "2026-09-25");
});

test("active Calendar exception updates the recurring Todoist task but preserves its rule", async () => {
  const task = { id: "task-recurring", project_id: profiles[PROFILE].todoistProjectId,
    content: "Water plants", description: "", due: { date: "2026-09-06", string: "every day", is_recurring: true } };
  const master = { ...toCalendarEvent(task), id: "todoist-master", status: "confirmed" };
  const active = todoistInstance(master.id, task.id, "instance-6", "2026-09-06");
  const movedActive = { ...todoistInstance(master.id, task.id, "instance-6", "2026-09-06", "2026-09-09"), summary: "Water plants outside" };
  const later = todoistInstance(master.id, task.id, "instance-7", "2026-09-07");
  const link = todoistOwnedLink(master, active, task.id);
  const state = new FakeState(link);
  const tasks = new Map([[task.id, task]]);
  const clients = fakeClients(state, [movedActive, later], tasks, movedActive, [master]);
  const sync = new Synchronizer(state, undefined, async () => clients);

  await sync.process({ id: "calendar-active-exception", kind: "calendar", profile: PROFILE, mode: "aws", receivedAt: "2026-09-06T10:00:00Z", headers: {}, body: "" });

  assert.equal(clients.todoistRecurringUpdates.length, 1, JSON.stringify(state.audits));
  assert.equal(clients.todoistRecurringUpdates[0].stored.content, "Water plants outside");
  assert.equal(clients.todoistRecurringUpdates[0].stored.due.date, "2026-09-09");
  assert.equal(clients.todoistRecurringUpdates[0].stored.due.string, "every day");
  assert.equal(state.links[0].originalStart, undefined);
  assert.equal(state.links[0].activeEffectiveStart, undefined);
  assert.equal(state.audits.some((entry) => entry.action === "todoist_recurrence_calendar_active_exception_applied"), true);
});

test("a stale active exception cannot overwrite newer Calendar series metadata", async () => {
  const current = instance("current", "2026-09-06", "2026-09-07");
  const moved = { ...current, start: { date: "2026-09-09" }, end: { date: "2026-09-10" },
    summary: "Old exception title" };
  const next = instance("next", "2026-09-13", "2026-09-14");
  const seriesTitle = "Renamed Calendar series";
  const link = { ...linkFor(moved), calendarProgressVersion: 1, syncedTitle: seriesTitle, syncedDescription: "" };
  const state = new FakeState(link);
  const task = { id: link.taskId, project_id: profiles[PROFILE].todoistProjectId, content: seriesTitle, description: "",
    due: { date: "2026-09-06", string: "every day", is_recurring: true } };
  const master = { id: MASTER, iCalUID: SERIES, status: "confirmed", summary: seriesTitle, description: "",
    start: { date: "2026-09-06" }, end: { date: "2026-09-07" }, recurrence: ["RRULE:FREQ=DAILY"],
    etag: "master-v2", extendedProperties: { shared: { taskId: link.taskId } } };
  const clients = fakeClients(state, [moved, next], new Map([[task.id, task]]), moved, [master]);
  const sync = new Synchronizer(state, undefined, async () => clients);

  await sync.process({ id: "stale-active-exception", kind: "calendar", profile: PROFILE, mode: "aws",
    receivedAt: "2026-09-06T10:00:00Z", headers: {}, body: "" });

  assert.equal(clients.todoistRecurringUpdates.length, 1);
  assert.equal(clients.todoistRecurringUpdates[0].stored.due.date, "2026-09-09");
  assert.equal(clients.todoistRecurringUpdates[0].stored.content, seriesTitle);
  assert.equal(mirroredMetadataBaseline(state.mappingsByTask.get(task.id))?.title, mirroredMetadataHash("title", seriesTitle));
});

test("a Calendar exception delivery preserves a newer Todoist rename for its webhook", async () => {
  const current = instance("current", "2026-09-06", "2026-09-07");
  const moved = { ...current, start: { date: "2026-09-09" }, end: { date: "2026-09-10" },
    summary: "Old exception title" };
  const next = instance("next", "2026-09-13", "2026-09-14");
  const baselineTitle = "Calendar series title";
  const todoistTitle = "New Todoist title";
  const link = { ...linkFor(moved), calendarProgressVersion: 1, syncedTitle: baselineTitle, syncedDescription: "" };
  const state = new FakeState(link);
  const task = { id: link.taskId, project_id: profiles[PROFILE].todoistProjectId, content: todoistTitle, description: "",
    updated_at: "2026-09-06T10:00:00Z",
    due: { date: "2026-09-06", string: "every day", is_recurring: true } };
  const master = { id: MASTER, iCalUID: SERIES, status: "confirmed", summary: baselineTitle, description: "",
    start: { date: "2026-09-06" }, end: { date: "2026-09-07" }, recurrence: ["RRULE:FREQ=DAILY"],
    etag: "master-v1", extendedProperties: { shared: { taskId: link.taskId } } };
  const clients = fakeClients(state, [moved, next], new Map([[task.id, task]]), moved, [master]);
  const sync = new Synchronizer(state, undefined, async () => clients);

  await sync.process({ id: "late-calendar-exception", kind: "calendar", profile: PROFILE, mode: "aws",
    receivedAt: "2026-09-06T10:00:01Z", headers: {}, body: "" });

  assert.equal(clients.todoistRecurringUpdates[0].stored.content, todoistTitle);
  assert.equal(mirroredMetadataBaseline(state.mappingsByTask.get(task.id))?.title, mirroredMetadataHash("title", baselineTitle),
    "keep the old baseline until the Todoist webhook updates the Calendar master");

  await sync.process({ id: "todoist-title-edit", kind: "todoist", profile: PROFILE, mode: "aws",
    receivedAt: "2026-09-06T10:00:02Z", headers: {}, body: JSON.stringify({
      event_name: "item:updated", event_data: { ...clients.tasks.get(task.id), updated_at: "2026-09-06T10:00:00Z" },
      event_data_extra: { update_intent: "item_updated" },
    }) });

  assert.equal(clients.events.get(MASTER).summary, todoistTitle);
  assert.equal(clients.tasks.get(task.id).content, todoistTitle);
  assert.equal(mirroredMetadataBaseline(state.mappingsByTask.get(task.id))?.title, mirroredMetadataHash("title", todoistTitle));
});

test("deleting a Todoist-native Calendar master deletes its task and a stale completion cannot recreate it", async () => {
  const task = { id: "task-recurring", content: "Water plants", description: "", due: { date: "2026-09-06", string: "every day", is_recurring: true } };
  const master = { ...toCalendarEvent(task), id: "todoist-master", status: "confirmed" };
  const active = todoistInstance(master.id, task.id, "instance-6", "2026-09-06");
  const link = todoistOwnedLink(master, active, task.id);
  const state = new FakeState(link);
  const purges = [];
  state.purgeDeletedPair = async input => { purges.push(input); return true; };
  const tasks = new Map([[task.id, task]]);
  const cancelledMaster = { ...master, status: "cancelled" };
  const clients = fakeClients(state, [active], tasks, cancelledMaster);
  const sync = new Synchronizer(state, undefined, async () => clients);

  await sync.process({ id: "calendar-master-delete", kind: "calendar", profile: PROFILE, mode: "aws", receivedAt: "2026-09-06T10:00:00Z", headers: {}, body: "" });

  assert.deepEqual(clients.todoistDeletes, [task.id]);
  assert.equal(tasks.has(task.id), false);
  assert.equal(clients.projectComments.filter(comment => comment.is_deleted !== true
    && parseMappingComment(comment)?.payload.taskId === task.id).length, 0);
  assert.equal(purges.length, 1);
  assert.equal(purges[0].verifiedLegacyRecurrenceEventId, master.id,
    "fresh direct cancellation proof admits only the exact event-keyed legacy recurrence row");
  assert.equal(state.tombstones.length, 0, "deleted relationships are not retained as replay tombstones");
  assert.equal(state.audits.some((entry) => entry.action === "calendar_recurrence_master_deleted_counterpart"), true);

  await sync.process({
    id: "todoist-complete-after-calendar-delete",
    kind: "todoist",
    profile: PROFILE,
    mode: "aws",
    receivedAt: "2026-09-07T10:00:00Z",
    headers: {},
    body: JSON.stringify({ event_name: "item:completed", event_data: task }),
  });

  assert.deepEqual(clients.calendarUpserts, []);
  assert.equal(tasks.has(task.id), false);
  assert.equal(state.audits.at(-1).action, "todoist_completion_local_only");
});

test("cancelled Todoist-native master with absent task retires only its exact legacy row across distinct deliveries", async () => {
  const task = { id: "task-recurring", content: "Water plants", description: "", due: { date: "2026-09-06", string: "every day", is_recurring: true } };
  const master = { ...toCalendarEvent(task), id: "todoist-master", status: "confirmed" };
  const active = todoistInstance(master.id, task.id, "instance-6", "2026-09-06");
  const link = todoistOwnedLink(master, active, task.id);
  const state = new FakeState(link);
  let legacyRowPresent = true;
  const cleanupInputs = [];
  const cleanupOutcomes = [];
  state.purgeDeletedPair = async input => {
    cleanupInputs.push(input);
    if (input.verifiedLegacyRecurrenceEventId !== master.id) return false;
    cleanupOutcomes.push(legacyRowPresent ? "deleted" : "already_absent");
    legacyRowPresent = false;
    await state.deleteMapping(mappingFromLink(link));
    await state.deleteRecurrenceLink(PROFILE, link.seriesId);
    return true;
  };
  const cancelledMaster = { ...master, status: "cancelled" };
  const clients = fakeClients(state, [active], new Map(), cancelledMaster);
  const sync = new Synchronizer(state, undefined, async () => clients);

  for (const id of ["calendar-delete-delivery-1", "calendar-delete-delivery-2", "calendar-delete-delivery-3"]) {
    await sync.process({ id, kind: "calendar", profile: PROFILE, mode: "aws",
      receivedAt: "2026-12-16T08:05:00Z", headers: {}, body: "" });
  }

  assert.equal(legacyRowPresent, false);
  assert.equal(cleanupInputs.length, 3, "each distinct cancellation delivery remains safe to retry");
  assert.deepEqual(cleanupInputs.map(input => input.verifiedLegacyRecurrenceEventId), [master.id, master.id, master.id]);
  assert.deepEqual(cleanupOutcomes, ["deleted", "already_absent", "already_absent"]);
  assert.deepEqual(clients.todoistDeletes, [], "the already-absent Todoist task is not recreated or deleted again");
  assert.equal(clients.projectComments.filter(comment => comment.is_deleted !== true
    && parseMappingComment(comment)?.payload.taskId === task.id).length, 0);
  assert.equal(state.tombstones.length, 0);
});

test("cancelled Todoist-native master with a blank correlation ID cannot delete the task or retire recurrence state", async () => {
  const task = { id: "task-recurring", content: "Water plants", description: "", due: { date: "2026-09-06", string: "every day", is_recurring: true } };
  const master = { ...toCalendarEvent(task), id: "todoist-master", status: "confirmed" };
  const active = todoistInstance(master.id, task.id, "instance-6", "2026-09-06");
  const link = todoistOwnedLink(master, active, task.id);
  const state = new FakeState(link);
  let purges = 0;
  state.purgeDeletedPair = async () => { purges++; return true; };
  const tasks = new Map([[task.id, task]]);
  const cancelledDelta = { ...master, status: "cancelled" };
  const clients = fakeClients(state, [active], tasks, cancelledDelta);
  clients.events.set(master.id, { ...cancelledDelta,
    extendedProperties: { shared: { taskId: task.id, syncTaskId: "", syncMasterEventId: "foreign-master",
      todoistRecurrence: "every day" } } });
  const sync = new Synchronizer(state, undefined, async () => clients);

  await sync.process({ id: "stale-calendar-master-delete", kind: "calendar", profile: PROFILE, mode: "aws",
    receivedAt: "2026-12-16T08:05:00Z", headers: {}, body: "" });

  assert.equal(tasks.has(task.id), true);
  assert.deepEqual(clients.todoistDeletes, []);
  assert.equal(purges, 0);
  const identityAudit = state.audits.find(entry => entry.action === "calendar_recurrence_master_delete_identity_conflict");
  assert.deepEqual(identityAudit?.detail.malformedCorrelationFields, ["syncTaskId"]);
  assert.deepEqual(identityAudit?.detail.mismatchedCorrelationFields, ["syncMasterEventId"]);
});

test("cancelled Todoist-native master without a task correlation cannot delete the task", async () => {
  const task = { id: "task-recurring", content: "Water plants", description: "", due: { date: "2026-09-06", string: "every day", is_recurring: true } };
  const master = { ...toCalendarEvent(task), id: "todoist-master", status: "confirmed" };
  const active = todoistInstance(master.id, task.id, "instance-6", "2026-09-06");
  const link = todoistOwnedLink(master, active, task.id);
  const state = new FakeState(link);
  let purges = 0;
  state.purgeDeletedPair = async () => { purges++; return true; };
  const tasks = new Map([[task.id, task]]);
  const cancelledDelta = { ...master, status: "cancelled" };
  const clients = fakeClients(state, [active], tasks, cancelledDelta);
  clients.events.set(master.id, { ...cancelledDelta,
    extendedProperties: { shared: { todoistRecurrence: "every day" } } });
  const sync = new Synchronizer(state, undefined, async () => clients);

  await sync.process({ id: "uncorrelated-cancelled-master", kind: "calendar", profile: PROFILE, mode: "aws",
    receivedAt: "2026-12-16T08:05:00Z", headers: {}, body: "" });

  assert.equal(tasks.has(task.id), true);
  assert.deepEqual(clients.todoistDeletes, []);
  assert.equal(purges, 0);
  const identityAudit = state.audits.find(entry => entry.action === "calendar_recurrence_master_delete_identity_conflict");
  assert.equal(identityAudit?.detail.missingTaskCorrelation, true);
});

test("Calendar series rule edit updates the Todoist-owned task without replacing either identity", async () => {
  const task = { id: "task-recurring", project_id: profiles[PROFILE].todoistProjectId,
    content: "Water plants", description: "", due: { date: "2099-01-01", string: "every day", is_recurring: true } };
  const projected = { ...toCalendarEvent(task), id: "todoist-master", status: "confirmed" };
  const active = todoistInstance(projected.id, task.id, "instance-1", "2099-01-01");
  const successor = todoistInstance(projected.id, task.id, "instance-8", "2099-01-08");
  const edited = { ...projected, recurrence: ["RRULE:FREQ=WEEKLY"] };
  const link = todoistOwnedLink(projected, active, task.id);
  link.syncBaseline = providerSyncBaseline(task, active, projected);
  const state = new FakeState(link);
  state.links[0].syncBaseline = link.syncBaseline;
  state.storeMapping({ ...mappingFromLink(link), projectId: profiles[PROFILE].todoistProjectId,
    calendarId: profiles[PROFILE].calendarId });
  const tasks = new Map([[task.id, task]]);
  const clients = fakeClients(state, [active, successor], tasks, edited);
  const sync = new Synchronizer(state, undefined, async () => clients);

  await sync.process({ id: "calendar-master-edit", kind: "calendar", profile: PROFILE, mode: "aws", receivedAt: "2098-12-30T10:00:00Z", headers: {}, body: "" });

  assert.equal(clients.todoistUpserts.length, 1, JSON.stringify(state.audits));
  assert.equal(clients.todoistUpserts[0].existingId, task.id);
  assert.equal(clients.todoistUpserts[0].id, task.id);
  assert.equal(clients.todoistUpserts[0].payload.due.is_recurring, true);
  assert.notEqual(clients.todoistUpserts[0].payload.due.string, "every day");
  assert.deepEqual(clients.calendarUpserts, []);
  assert.equal(state.links[0].taskId, task.id);
  assert.equal(state.audits.some((entry) => entry.action === "calendar_recurrence_rule_updated_todoist"
    && entry.detail.taskId === task.id), true);
});

test("deleting the Todoist recurring task deletes its Calendar RRULE master", async () => {
  const task = { id: "task-recurring", content: "Water plants", description: "", due: { date: "2026-09-06", string: "every day", is_recurring: true } };
  const master = { ...toCalendarEvent(task), id: "todoist-master", status: "confirmed" };
  const active = todoistInstance(master.id, task.id, "instance-6", "2026-09-06");
  const link = todoistOwnedLink(master, active, task.id);
  const state = new FakeState(link);
  const tasks = new Map([[task.id, task]]);
  const clients = fakeClients(state, [active], tasks, undefined, [master]);
  tasks.delete(task.id);
  const sync = new Synchronizer(state, undefined, async () => clients);

  await sync.process({
    id: "todoist-delete",
    kind: "todoist",
    profile: PROFILE,
    mode: "aws",
    receivedAt: "2026-09-06T10:00:00Z",
    headers: {},
    body: JSON.stringify({ event_name: "item:deleted", event_data: { ...task, is_deleted: true } }),
  });

  assert.deepEqual(clients.calendarDeletes, [master.id]);
  assert.equal(clients.projectComments.filter(comment => comment.is_deleted !== true).length, 0);
});

test("a stale Todoist deletion replay does not delete a currently live Calendar series", async () => {
  const task = { id: "task-recurring", content: "Water plants", description: "", due: { date: "2026-09-06", string: "every day", is_recurring: true } };
  const master = { ...toCalendarEvent(task), id: "todoist-master", status: "confirmed" };
  const active = todoistInstance(master.id, task.id, "instance-6", "2026-09-06");
  const state = new FakeState(todoistOwnedLink(master, active, task.id));
  const tasks = new Map([[task.id, task]]);
  const clients = fakeClients(state, [active], tasks, master);
  const sync = new Synchronizer(state, undefined, async () => clients);

  await sync.process({
    id: "stale-todoist-delete",
    kind: "todoist",
    profile: PROFILE,
    mode: "aws",
    receivedAt: "2026-09-06T10:00:00Z",
    headers: {},
    body: JSON.stringify({ event_name: "item:deleted", event_data: { ...task, is_deleted: true } }),
  });

  assert.deepEqual(clients.calendarDeletes, []);
  assert.equal(tasks.has(task.id), true);
  assert.equal(state.audits.at(-1).action, "todoist_stale_delete_replay_suppressed");
});

for (const shape of ["title-date", "shared-master", "shared-instance", "one-off-other-profile", "recurring-existing-mirror"]) {
  test(`Calendar worker handles duplicate recurrence recovery safely: ${shape}`, async () => {
    const current = instance("current", "2099-01-01", "2099-01-02");
    const master = { id: MASTER, iCalUID: SERIES, summary: current.summary, start: structuredClone(current.start),
      recurrence: ["RRULE:FREQ=YEARLY"], status: "confirmed" };
    const task = { id:"original-task", content:current.summary, project_id:profiles[PROFILE].todoistProjectId, due:{ date:current.start.date, is_recurring:true } };
    if (shape === "recurring-existing-mirror") task.due.string = "every week";
    if (shape === "shared-master" || shape === "one-off-other-profile") master.extendedProperties = {shared:{taskId:task.id}};
    if (shape === "shared-instance") current.extendedProperties = {shared:{taskId:task.id}};
    if (shape.startsWith("shared-")) task.content = "Renamed original";
    if (shape === "one-off-other-profile") { task.project_id = "other-project"; task.due.is_recurring = false; }
    const state = new FakeState(shape === "recurring-existing-mirror" ? linkFor(current,task.id) : undefined);
    const clients = fakeClients(state,[current],new Map(shape === "one-off-other-profile" ? [] : [[task.id,task]]),master);
    const sync = new Synchronizer(state,undefined,async () => clients);
    const delivery = {id:"first",kind:"calendar",profile:PROFILE,mode:"aws",receivedAt:"2098-12-01T00:00:00Z",headers:{},body:""};
    await sync.process(delivery);
    await sync.process({...delivery,id:"retry"});
    if (shape === "recurring-existing-mirror") {
      assert.equal(clients.todoistUpserts.length, 0);
      assert.equal(clients.tasks.get(task.id).due.string, "every week");
      assert.equal(state.audits.some(item => item.action === "calendar_snapshot_recurring_identity_conflict"), true);
    } else {
      assert.deepEqual(clients.todoistUpserts,[]);
      assert.equal(state.audits.filter(item => item.action === "calendar_snapshot_recurring_identity_conflict").length,2);
    }
    assert.deepEqual(clients.todoistDeletes,[]);
  });
}

test("new genuinely Calendar-owned series creates one mirror across retries", async () => {
  const current = instance("current", "2099-01-01", "2099-01-02");
  const master = {id:MASTER,iCalUID:SERIES,summary:current.summary,start:structuredClone(current.start),
    recurrence:["RRULE:FREQ=YEARLY"],status:"confirmed"};
  const state = new FakeState();
  const clients = fakeClients(state,[current],new Map(),master);
  const sync = new Synchronizer(state,undefined,async () => clients);
  const delivery = {id:"first",kind:"calendar",profile:PROFILE,mode:"aws",receivedAt:"2098-12-01T00:00:00Z",headers:{},body:""};
  await sync.process(delivery);
  await sync.process({...delivery,id:"retry"});
  assert.equal(clients.todoistUpserts.length,1);
  assert.equal(state.links[0].taskId,clients.todoistUpserts[0].id);
});

for (const status of ["cancelled", "flattened", "gone", "excluded", "todoist-owned", "archived"]) {
  test(`stale series delta cannot create a mirror after master is ${status}`, async () => {
    const current = instance("current", "2099-01-01", "2099-01-02");
    const master = {id:MASTER,iCalUID:SERIES,summary:current.summary,recurrence:["RRULE:FREQ=YEARLY"],status:"confirmed"};
    const state = new FakeState();
    const clients = fakeClients(state,[current],new Map(),master);
    if (status === "gone") clients.events.delete(MASTER);
    if (status === "cancelled") clients.events.set(MASTER,{...master,status:"cancelled"});
    if (status === "flattened") clients.events.set(MASTER,{...master,recurrence:undefined});
    if (status === "archived") clients.events.set(MASTER,{...master,extendedProperties:{shared:{syncHistoryOnly:"true"}}});
    if (status === "todoist-owned") clients.events.set(MASTER,{...master,extendedProperties:{shared:{syncRecurrenceOwner:"todoist",taskId:"annual-task"}}});
    if (status === "excluded") state.syncBlocked = async (_profile,ids) => ids.eventId === MASTER;
    const sync = new Synchronizer(state,undefined,async () => clients);
    await sync.process({id:"stale",kind:"calendar",profile:PROFILE,mode:"aws",receivedAt:"2098-12-01T00:00:00Z",headers:{},body:""});
    assert.deepEqual(clients.todoistUpserts,[]);
    assert.deepEqual(state.links,[]);
  });
}

test("Calendar-owned native task creation echo never PUTs the generated Calendar instance", async () => {
  const current = instance("oct-28", "2026-10-28", "2026-10-29");
  current.summary = "Weekly test";
  const master = { id: MASTER, etag: '"v1"', iCalUID: SERIES, status: "confirmed",
    summary: "Weekly test", description: "", start: { date: current.start.date },
    recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=WE"] };
  const link = { ...linkFor(current, "echo-task"), calendarProgressVersion: 1,
    syncedTitle: "Weekly test", syncedDescription: "" };
  const state = new FakeState(link);
  const initial = { id: link.taskId, project_id: "home-project",
    content: "Weekly test", description: "",
    due: { date: "2026-10-28", string: "every Wednesday", is_recurring: true } };
  const tasks = new Map([[initial.id, structuredClone(initial)]]);
  const clients = fakeClients(state, [current], tasks, undefined, [master]);
  await new Synchronizer(state, undefined, async () => clients).process({
    id: "echo", kind: "todoist", profile: PROFILE, mode: "aws",
    receivedAt: "2026-10-26T15:10:27Z", headers: {},
    body: JSON.stringify({ event_name: "item:added", event_data: initial }),
  });
  assert.equal(clients.calendarUpserts.length, 0);
  assert.equal(state.mappingsByTask.get(link.taskId).recurrenceOwner, "calendar");
  assert.equal(state.audits.at(-1).action, "calendar_owned_todoist_echo_ignored");
});

test("Calendar-owned occurrence move and restore resolve from bounded live evidence without active-instance metadata", async () => {
  const originalStart = "2099-01-01T10:00:00";
  const movedStart = "2099-01-01T10:30:00";
  const event = { id: "daily-current", status: "confirmed", recurringEventId: MASTER,
    iCalUID: SERIES, originalStartTime: { dateTime: originalStart, timeZone: "Europe/London" },
    start: { dateTime: originalStart, timeZone: "Europe/London" },
    end: { dateTime: "2099-01-01T10:30:00", timeZone: "Europe/London" },
    summary: "Daily reminder", description: "", etag: '"daily-v1"', updated: "2098-12-01T10:01:00Z" };
  const master = { id: MASTER, iCalUID: SERIES, status: "confirmed", etag: '"master-v1"',
    summary: event.summary, description: event.description,
    start: { dateTime: originalStart, timeZone: "Europe/London" },
    recurrence: ["RRULE:FREQ=DAILY"] };
  const task = { id: "daily-task", project_id: profiles[PROFILE].todoistProjectId,
    content: event.summary, description: event.description,
    due: { datetime: originalStart, timezone: "Europe/London", string: "every day at 10am", is_recurring: true },
    updated_at: "2098-12-01T10:00:00Z" };
  const link = { profile: PROFILE, owner: "calendar", seriesId: SERIES, masterEventId: MASTER,
    eventId: MASTER, taskId: task.id, syncedDue: originalStart,
    syncBaseline: providerSyncBaseline(task, event, master), updatedAt: "2098-12-01T10:00:00Z" };
  const state = new FakeState(link);
  state.links[0].syncBaseline = link.syncBaseline;
  const tasks = new Map([[task.id, structuredClone(task)]]);
  const instances = [structuredClone(event)];
  const clients = fakeClients(state, instances, tasks, undefined, [master]);
  const { calendar } = clients;
  calendar.listExplicitSeriesExceptions = async () => {
    const live = clients.events.get(event.id);
    return live && live.start.dateTime !== master.start.dateTime ? [structuredClone(live)] : [];
  };
  let delta;
  calendar.listDelta = async () => ({ items: delta ? [structuredClone(delta)] : [], nextSyncToken: "next" });
  const sync = new Synchronizer(state, undefined, async () => clients);

  const moved = { ...structuredClone(event), start: { dateTime: movedStart, timeZone: "Europe/London" },
    end: { dateTime: "2099-01-01T11:00:00", timeZone: "Europe/London" },
    etag: '"daily-v2"', updated: "2098-12-01T10:01:00Z" };
  clients.events.set(event.id, structuredClone(moved));
  delta = moved;
  await sync.process({ id: "daily-calendar-move", kind: "calendar", profile: PROFILE, mode: "aws",
    receivedAt: "2098-12-01T10:02:00Z", headers: {}, body: "" });
  assert.equal(tasks.get(task.id).due.datetime, movedStart);
  assert.equal(state.mappingsByTask.get(task.id).activeInstanceId, undefined);
  assert.equal(state.mappingsByTask.get(task.id).originalStart, undefined);
  assert.equal(state.mappingsByTask.get(task.id).activeEffectiveStart, undefined);
  assert.equal(state.audits.some(entry => entry.action === "calendar_recurrence_active_exception_applied"), true);

  // The occurrence expansion intentionally remains one version behind the
  // direct resource read, matching the short Calendar list/get race seen in
  // production. The stable baseline proves Todoist did not move independently.
  instances[0] = structuredClone(moved);
  const restored = { ...structuredClone(event), etag: '"daily-v3"', updated: "2098-12-01T10:03:00Z" };
  clients.events.set(event.id, structuredClone(restored));
  delta = restored;
  await sync.process({ id: "daily-calendar-restore", kind: "calendar", profile: PROFILE, mode: "aws",
    receivedAt: "2098-12-01T10:04:00Z", headers: {}, body: "" });
  assert.equal(tasks.get(task.id).due.datetime, originalStart,
    JSON.stringify(state.audits.slice(-5)));
  assert.equal(state.mappingsByTask.get(task.id).activeInstanceId, undefined);
  assert.equal(state.mappingsByTask.get(task.id).originalStart, undefined);
  assert.equal(state.mappingsByTask.get(task.id).activeEffectiveStart, undefined);
  const payload = JSON.parse(clients.projectComments[0].content.split("\n")[1]);
  for (const field of ["activeInstanceId", "originalStart", "activeEffectiveStart",
    "calendarProgressVersion", "completedThroughOriginalStart"]) assert.equal(payload[field], undefined, field);
  assert.equal(payload.eventId, MASTER);
  assert.deepEqual(clients.events.get(MASTER).recurrence, ["RRULE:FREQ=DAILY"]);
  assert.equal(state.audits.filter(entry => entry.action === "calendar_recurrence_active_exception_applied").length, 2);
});

test("genuine Todoist title and description edits PATCH only the Calendar master", async () => {
  const current = instance("oct-28", "2026-10-28", "2026-10-29");
  current.summary = "Weekly test";
  const master = { id: MASTER, etag: '"v1"', iCalUID: SERIES, status: "confirmed",
    summary: "Weekly test", description: "", start: { date: current.start.date },
    recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=WE"] };
  const link = { ...linkFor(current, "edited-task"), calendarProgressVersion: 1,
    syncedTitle: "Weekly test", syncedDescription: "" };
  const state = new FakeState(link);
  const task = { id: link.taskId, project_id: "home-project",
    content: "Renamed from Todoist", description: "Updated from Todoist",
    due: { date: "2026-11-04", string: "every Wednesday", is_recurring: true } };
  const tasks = new Map([[task.id, structuredClone(task)]]);
  const clients = fakeClients(state, [current], tasks, undefined, [master]);
  await new Synchronizer(state, undefined, async () => clients).process({
    id: "edit", kind: "todoist", profile: PROFILE, mode: "aws",
    receivedAt: "2026-10-26T15:10:27Z", headers: {},
    body: JSON.stringify({ event_name: "item:updated", event_data: task,
      event_data_extra: { update_intent: "item_updated",
        old_item: { ...task, content: "Weekly test", description: "" } } }),
  });
  assert.equal(clients.calendarUpserts.length, 1);
  assert.equal(clients.calendarUpserts[0].metadataOnly, true);
  assert.equal(clients.events.get(MASTER).summary, "Renamed from Todoist");
  assert.equal(clients.events.get(MASTER).description, "Updated from Todoist");
  assert.deepEqual(clients.events.get(MASTER).recurrence, ["RRULE:FREQ=WEEKLY;BYDAY=WE"]);
  assert.equal(tasks.get(task.id).due.date, "2026-11-04");
  assert.equal(state.audits.some((entry) => entry.action === "calendar_owned_todoist_date_edit_requires_review"), false);
  assert.equal(mirroredMetadataBaseline(state.mappingsByTask.get(task.id))?.title, mirroredMetadataHash("title", "Renamed from Todoist"));
  assert.equal(mirroredMetadataBaseline(state.mappingsByTask.get(task.id))?.description, mirroredMetadataHash("description", "Updated from Todoist"));
});

test("series metadata update restores explicit Calendar exception overrides if provider propagates the master value", async () => {
  const current = instance("oct-28", "2026-10-28", "2026-10-29");
  current.summary = "Weekly test";
  current.etag = '"active-v1"';
  const exception = instance("moved-custom", "2026-11-11", "2026-11-12");
  exception.originalStartTime = { date: "2026-11-04" };
  exception.start = { date: "2026-11-11" };
  exception.summary = "Custom instance title";
  exception.description = "Keep this instance description";
  exception.etag = '"exception-v1"';
  const master = { id: MASTER, etag: '"v1"', iCalUID: SERIES, status: "confirmed",
    summary: "Weekly test", description: "", start: { date: current.start.date },
    recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=WE"] };
  const link = { ...linkFor(current, "edited-task"), calendarProgressVersion: 1,
    syncedTitle: "Weekly test", syncedDescription: "" };
  const state = new FakeState(link);
  const task = { id: link.taskId, project_id: profiles[PROFILE].todoistProjectId,
    content: "Weekly test", description: "Updated series description",
    due: { date: "2026-10-28", string: "every Wednesday", is_recurring: true } };
  const tasks = new Map([[task.id, structuredClone(task)]]);
  const clients = fakeClients(state, [current, exception], tasks, undefined, [master]);
  const patchMetadata = clients.calendar.patchEventMetadataIfUnchanged;
  clients.calendar.patchEventMetadataIfUnchanged = async (id, etag, metadata) => {
    const result = await patchMetadata(id, etag, metadata);
    if (id === MASTER) {
      // Model a provider response that propagates the new master description
      // into an existing moved exception despite its explicit override.
      const live = clients.events.get(exception.id);
      const propagated = { ...live, summary: metadata.summary, description: metadata.description,
        etag: '"exception-propagated-v1"' };
      clients.events.set(exception.id, propagated);
      Object.assign(exception, structuredClone(propagated));
    }
    return result;
  };
  await new Synchronizer(state, undefined, async () => clients).process({
    id: "edit-series-description", kind: "todoist", profile: PROFILE, mode: "aws",
    receivedAt: "2026-10-26T15:10:27Z", headers: {},
    body: JSON.stringify({ event_name: "item:updated", event_data: task,
      event_data_extra: { update_intent: "item_updated",
        old_item: { ...task, description: "" } } }),
  });
  assert.equal(clients.events.get(MASTER).description, task.description);
  assert.equal(clients.events.get(exception.id).description, "Keep this instance description");
  assert.equal(clients.events.get(exception.id).summary, "Custom instance title");
  assert.deepEqual(clients.events.get(exception.id).start, exception.start);
  assert.deepEqual(clients.events.get(exception.id).end, exception.end);
  assert.equal(clients.calendarUpserts.some(write => write.id === exception.id && write.metadataOnly), true);
});

test("an explicit annual Todoist cadence edit creates a Calendar-owned future successor and preserves history", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-28T12:00:00Z") });
  const current = instance("annual-2027", "2027-01-01", "2027-01-02");
  current.summary = "Annual review";
  const master = { id: MASTER, etag: '"annual-master-v4"', iCalUID: SERIES, status: "confirmed",
    summary: "Annual review", description: "", start: { date: "2026-01-01" }, end: { date: "2026-01-02" },
    colorId: "5", location: "Studio 2", visibility: "private", transparency: "transparent",
    reminders: { useDefault: false, overrides: [{ method: "popup", minutes: 30 }] },
    recurrence: ["RRULE:FREQ=YEARLY"],
    extendedProperties: { shared: { taskId: "annual-task", syncSeriesId: SERIES,
      syncProgressVersion: "1", externalLabel: "blue" }, private: { clientRef: "review-42" } } };
  const link = { ...linkFor(current, "annual-task"), syncedTitle: "Annual review", syncedDescription: "" };
  const state = new FakeState(link);
  const oldTask = { id: link.taskId, project_id: profiles[PROFILE].todoistProjectId,
    content: "Annual review", description: "", labels: ["annual", "work"], priority: 3,
    updated_at: "2026-11-28T10:00:00Z",
    due: { date: "2027-01-01", string: "every year", is_recurring: true } };
  link.syncBaseline = providerSyncBaseline(oldTask, current, master);
  state.storeMapping(mappingFromLink(link));
  state.links[0].syncBaseline = structuredClone(link.syncBaseline);
  let task = { ...structuredClone(oldTask), due: { ...oldTask.due, string: "every 2 years" } };
  const tasks = new Map([[task.id, structuredClone(task)]]);
  const fixtureInstances = [current];
  const clients = fakeClients(state, fixtureInstances, tasks, undefined, [master]);
  const calendar = clients.calendar;
  const providerUpsertTask = clients.todoist.upsertTask.bind(clients.todoist);
  clients.todoist.upsertTask = async (payload, existingId, requestKey) => {
    const existing = existingId ? tasks.get(existingId) : undefined;
    return providerUpsertTask({ ...payload,
      ...(existing?.labels && payload.labels === undefined ? { labels: existing.labels } : {}),
      ...(existing?.priority !== undefined && payload.priority === undefined ? { priority: existing.priority } : {}),
    }, existingId, requestKey);
  };
  calendar.listExplicitSeriesExceptions = async (masterId) => {
    const masterEvent = clients.events.get(masterId);
    if (!masterEvent) return [];
    return fixtureInstances.filter((event) => event.recurringEventId === masterId && (
      event.status === "cancelled"
      || (event.originalStartTime?.date || event.originalStartTime?.dateTime)
        !== (event.start?.date || event.start?.dateTime)
      || event.summary !== masterEvent.summary
      || (event.description || "") !== (masterEvent.description || "")
    )).map((event) => structuredClone(event));
  };
  calendar.listInstancesInWindow = async (masterId, start, end) => {
    const masterEvent = clients.events.get(masterId);
    const until = masterEvent?.recurrence?.[0]?.match(/(?:^|;)UNTIL=(\d{8})/)?.[1];
    const cap = until && until.slice(0, 4) + "-" + until.slice(4, 6) + "-" + until.slice(6, 8);
    const fromDate = start.slice(0, 10), toDate = end.slice(0, 10);
    return fixtureInstances.filter((event) => event.recurringEventId === masterId
      && (event.originalStartTime?.date || event.start?.date) >= fromDate
      && (event.originalStartTime?.date || event.start?.date) <= toDate
      && (!cap || (event.originalStartTime?.date || event.start?.date) <= cap)
      && (event.originalStartTime?.date || event.start?.date) <= "2036-01-01")
      .map((event) => structuredClone(event));
  };
  calendar.upsertEventIfUnchanged = async (payload, eventId, etag) => {
    const existing = clients.events.get(eventId);
    assert.equal(existing.etag, etag);
    const updated = { ...structuredClone(payload), id: eventId, etag: '"annual-master-capped"' };
    clients.events.set(eventId, updated);
    const instanceIndex = fixtureInstances.findIndex((event) => event.id === eventId);
    if (instanceIndex >= 0) fixtureInstances[instanceIndex] = structuredClone(updated);
    for (let index = fixtureInstances.length - 1; index >= 0; index -= 1)
      if (fixtureInstances[index].recurringEventId === eventId
        && (fixtureInstances[index].originalStartTime?.date || fixtureInstances[index].start.date) > "2026-01-01")
        fixtureInstances.splice(index, 1);
    for (const [id, event] of clients.events) {
      if (event.recurringEventId === eventId
        && (event.originalStartTime?.date || event.start?.date) > "2026-01-01") clients.events.delete(id);
    }
    clients.calendarUpserts.push({ id: eventId, recurrence: structuredClone(updated.recurrence) });
    return structuredClone(updated);
  };
  let failSuccessorCreationOnce = true;
  calendar.createFutureMasterOnce = async (event) => {
    if (clients.events.has(event.id)) return clients.events.get(event.id);
    if (failSuccessorCreationOnce) {
      failSuccessorCreationOnce = false;
      throw new Error("simulated transient successor creation failure");
    }
    const created = { ...structuredClone(event), status: "confirmed", etag: '"future-master-v1"' };
    clients.events.set(event.id, created);
    const date = event.start.date;
    const futureInstance = { id: "future-annual-2027", status: "confirmed", recurringEventId: event.id,
      originalStartTime: { date }, start: { date }, end: { date: "2027-01-02" },
      summary: event.summary, description: event.description, etag: '"future-instance-v1"' };
    fixtureInstances.push(futureInstance);
    clients.events.set(futureInstance.id, structuredClone(futureInstance));
    return structuredClone(created);
  };
  fixtureInstances.splice(0, fixtureInstances.length,
    { ...instance("annual-2026", "2026-01-01", "2026-01-02"), summary: "Annual review",
      start: { date: "2026-01-03" }, end: { date: "2026-01-04" } },
    current,
  );
  clients.events.set(MASTER, structuredClone(master));
  const sync = new Synchronizer(state, undefined, async () => clients);
  const delivery = {
    id: "annual-cadence-edit", kind: "todoist", profile: PROFILE, mode: "aws",
    receivedAt: "2026-11-28T10:01:00Z", headers: {},
    body: JSON.stringify({ event_name: "item:updated", event_data: task,
      event_data_extra: { update_intent: "item_updated", old_item: oldTask } }),
  };
  const originalMasterRead = calendar.getEvent.bind(calendar);
  let masterReads = 0;
  calendar.getEvent = async (id) => {
    const event = await originalMasterRead(id);
    if (id !== MASTER) return event;
    masterReads += 1;
    return masterReads === 2 ? { ...event, etag: '"concurrently-updated-master"' } : event;
  };
  const writesBeforeStaleProviderRead = clients.calendarUpserts.length;
  await sync.process({ ...delivery, id: "annual-cadence-edit-stale-provider" });
  assert.ok(masterReads >= 2, "worker rereads the Calendar master before applying a cadence edit");
  assert.equal(clients.calendarUpserts.length, writesBeforeStaleProviderRead);
  assert.equal(state.audits.at(-1).detail.reason, "fresh_provider_identity_or_exception_check_failed");
  calendar.getEvent = originalMasterRead;
  await assert.rejects(() => sync.process(delivery), /needs retry/);
  assert.equal(clients.events.get(MASTER).extendedProperties.shared.syncHistoryOnly, "true",
    "the first attempt safely caps history before a transient successor failure");
  await sync.process(delivery);
  const oldAfter = clients.events.get(MASTER);
  assert.equal(oldAfter.start.date, "2026-01-01");
  assert.equal(oldAfter.extendedProperties.shared.syncHistoryOnly, "true");
  assert.equal(oldAfter.extendedProperties.shared.syncHistoryCutoff, "2026-01-01");
  assert.deepEqual(oldAfter.recurrence, ["RRULE:FREQ=YEARLY;UNTIL=20260101"]);
  assert.ok(fixtureInstances.some((event) => event.id === "annual-2026" && event.start.date === "2026-01-03"),
    "historical moved exception remains unchanged");
  const newMaster = [...clients.events.values()].find((event) => event.id !== MASTER
    && event.extendedProperties?.shared?.taskId === task.id);
  assert.ok(newMaster, JSON.stringify(state.audits.slice(-3)));
  assert.deepEqual(newMaster.recurrence, ["RRULE:FREQ=YEARLY;INTERVAL=2"]);
  assert.equal(newMaster.colorId, "5");
  assert.equal(newMaster.location, "Studio 2");
  assert.equal(newMaster.visibility, "private");
  assert.equal(newMaster.transparency, "transparent");
  assert.deepEqual(newMaster.reminders, { useDefault: false, overrides: [{ method: "popup", minutes: 30 }] });
  assert.equal(newMaster.extendedProperties.shared.externalLabel, "blue");
  assert.equal(newMaster.extendedProperties.private.clientRef, "review-42");
  const mapping = state.mappingsByTask.get(task.id);
  assert.equal(mapping.masterEventId, newMaster.id);
  assert.equal(mapping.seriesId, newMaster.id);
  assert.notEqual(mapping.seriesId, task.id, "Calendar ownership remains with the successor series");
  assert.equal(mapping.activeInstanceId, undefined);
  assert.equal(mapping.originalStart, undefined);
  assert.equal(mapping.activeEffectiveStart, undefined);
  assert.deepEqual(state.links.map((item) => item.seriesId), [SERIES, newMaster.id],
    "the in-memory provider mapping fixture retains its preexisting series row and mirrors the successor comment");
  assert.equal(providerSyncBaseline(task, fixtureInstances.at(-1), newMaster).calendar.recurrence,
    mapping.syncBaseline.calendar.recurrence);
  assert.equal(state.audits.at(-1).action, "calendar_owned_todoist_future_recurrence_edit_applied");
  const writesAfterApply = clients.calendarUpserts.length;
  await sync.process(delivery);
  assert.equal(clients.calendarUpserts.length, writesAfterApply, "replay must not cap history or create another successor");
  assert.equal([...clients.events.values()].filter((event) => event.extendedProperties?.shared?.taskId === task.id).length, 1);
  assert.equal(state.audits.at(-1).action, "calendar_owned_todoist_echo_ignored");
  const writesBeforeSnapshot = clients.calendarUpserts.length + clients.todoistUpserts.length;
  const snapshot = new SnapshotReconciler(state, async () => clients, undefined, undefined, async () => ({
    total: 0, converged: 0, repaired: 0, unsupported: 0, excluded: 0, blocked: 0, stale: 0, unverified: 0,
  }));
  const snapshotResult = await snapshot.reconcile(PROFILE);
  assert.equal(snapshotResult.counts.noop, 1, "snapshot preserves the exact correlated recurrence pair");
  assert.equal(clients.calendarUpserts.length + clients.todoistUpserts.length, writesBeforeSnapshot,
    "snapshot after the future split makes no unnecessary provider writes");

  const metadataTask = { ...task, content: "Annual review updated", description: "Annual details",
    updated_at: "2026-11-28T10:02:00Z" };
  tasks.set(task.id, metadataTask);
  const recurrenceBeforeMetadata = [...clients.events.get(newMaster.id).recurrence];
  const writesBeforeMetadata = clients.calendarUpserts.length;
  await sync.process({ ...delivery, id: "annual-metadata-edit", body: JSON.stringify({
    event_name: "item:updated", event_data: metadataTask, event_data_extra: { old_item: task },
  }) });
  assert.equal(clients.calendarUpserts.length, writesBeforeMetadata + 1);
  assert.equal(clients.calendarUpserts.at(-1).metadataOnly, true);
  assert.deepEqual(clients.events.get(newMaster.id).recurrence, recurrenceBeforeMetadata);
  assert.equal(clients.events.get(newMaster.id).summary, metadataTask.content);
  assert.equal(clients.events.get(newMaster.id).description, metadataTask.description);
  assert.equal(mirroredMetadataBaseline(state.mappingsByTask.get(task.id))?.title, mirroredMetadataHash("title", metadataTask.content));
  assert.equal(mirroredMetadataBaseline(state.mappingsByTask.get(task.id))?.description, mirroredMetadataHash("description", metadataTask.description));
  assert.deepEqual(state.mappingsByTask.get(task.id).syncBaseline,
    providerSyncBaseline(metadataTask, fixtureInstances.find((event) => event.id === "future-annual-2027"),
      clients.events.get(newMaster.id)), "metadata baseline is committed only after Calendar readback");
  assert.deepEqual(tasks.get(task.id).labels, ["annual", "work"]);
  assert.equal(tasks.get(task.id).priority, 3);
  const writesAfterMetadata = clients.calendarUpserts.length;
  await sync.process({ ...delivery, id: "annual-metadata-edit-replay", body: JSON.stringify({
    event_name: "item:updated", event_data: metadataTask, event_data_extra: { old_item: task },
  }) });
  assert.equal(clients.calendarUpserts.length, writesAfterMetadata,
    "a replayed metadata edit does not issue another Calendar patch");
  task = metadataTask;

  const calendarEditBack = { ...clients.events.get(newMaster.id), recurrence: ["RRULE:FREQ=YEARLY"], etag: '"future-master-v2"' };
  clients.events.set(newMaster.id, calendarEditBack);
  clients.calendar.listDelta = async () => ({ items: [structuredClone(calendarEditBack)], nextSyncToken: "sync-next" });
  await sync.process({ ...delivery, id: "calendar-edit-back", kind: "calendar", body: "",
    receivedAt: "2026-11-28T10:03:00Z" });
  assert.equal(tasks.get(task.id).due.string, "every year starting 1 Jan 2027");
  assert.deepEqual(tasks.get(task.id).labels, ["annual", "work"]);
  assert.equal(tasks.get(task.id).priority, 3);
  assert.equal(state.mappingsByTask.get(task.id).masterEventId, newMaster.id);
  assert.equal([...clients.events.values()].filter((event) => event.extendedProperties?.shared?.taskId === task.id).length, 1);
  const todoistWritesAfterCalendarEdit = clients.todoistUpserts.length;
  await sync.process({ ...delivery, id: "calendar-edit-back-replay", kind: "calendar", body: "",
    receivedAt: "2026-11-28T10:04:00Z" });
  assert.equal(clients.todoistUpserts.length, todoistWritesAfterCalendarEdit);

  const competingMaster = { ...calendarEditBack, recurrence: ["RRULE:FREQ=YEARLY;INTERVAL=2"], etag: '"future-master-v3"' };
  competingMaster.updated = "2026-11-28T10:03:30Z";
  clients.events.set(newMaster.id, competingMaster);
  const competingTask = { ...task, due: { ...task.due, string: "every 3 years" } };
  competingTask.updated_at = "2026-11-28T10:03:30Z";
  tasks.set(task.id, competingTask);
  const calendarWritesBeforeConflict = clients.calendarUpserts.length;
  const reviewCountBeforeConflict = state.audits.filter((entry) => entry.action === "calendar_owned_todoist_recurrence_requires_review").length;
  await sync.process({ ...delivery, id: "competing-cadence-edit", receivedAt: "2026-11-28T10:05:00Z",
    body: JSON.stringify({ event_name: "item:updated", event_data: competingTask,
      event_data_extra: { update_intent: "item_updated", old_item: task } }) });
  assert.equal(clients.calendarUpserts.length, calendarWritesBeforeConflict);
  assert.deepEqual(clients.events.get(newMaster.id).recurrence, ["RRULE:FREQ=YEARLY;INTERVAL=2"]);
  assert.equal(state.audits.filter((entry) => entry.action === "calendar_owned_todoist_recurrence_requires_review").length,
    reviewCountBeforeConflict, "equal provider timestamps choose Calendar and do not open a review conflict");
  assert.equal(todoistRecurrenceToRrule(tasks.get(task.id), { start: newMaster.start.date, timeZone: "Europe/London" }),
    competingMaster.recurrence[0], `Calendar's recurrence wins the deterministic tie-break: ${JSON.stringify(state.audits.slice(-5))}`);
  task = tasks.get(task.id);
  const rescheduledTask = { ...task, due: { ...task.due, date: "2027-01-02" } };
  tasks.set(task.id, rescheduledTask);
  const masterRuleBeforeReschedule = [...clients.events.get(newMaster.id).recurrence];
  await sync.process({ ...delivery, id: "reschedule-successor-occurrence", receivedAt: "2026-11-28T10:06:00Z",
    body: JSON.stringify({ event_name: "item:updated", event_data: rescheduledTask,
      event_data_extra: { update_intent: "item_updated", old_item: task } }) });
  const activeAfterReschedule = clients.events.get("future-annual-2027");
  assert.equal(activeAfterReschedule.originalStartTime.date, "2027-01-01");
  assert.equal(activeAfterReschedule.start.date, "2027-01-02");
  assert.deepEqual(clients.events.get(newMaster.id).recurrence, masterRuleBeforeReschedule,
    "a current-occurrence reschedule changes only its exception, not the RRULE master");
  assert.ok(fixtureInstances.some((event) => event.id === "annual-2026" && event.start.date === "2026-01-03"),
    "rescheduling the successor leaves the historical moved exception unchanged");

  const nextOccurrence = { id: "future-annual-2029", status: "confirmed", recurringEventId: newMaster.id,
    originalStartTime: { date: "2029-01-01" }, start: { date: "2029-01-01" }, end: { date: "2029-01-02" },
    summary: task.content, description: task.description, etag: '"future-instance-2029-v1"' };
  fixtureInstances.push(nextOccurrence);
  clients.events.set(nextOccurrence.id, structuredClone(nextOccurrence));
  const advancedTask = { ...rescheduledTask, due: { ...rescheduledTask.due, date: "2029-01-01" } };
  tasks.set(task.id, advancedTask);
  t.mock.timers.setTime(Date.parse("2027-01-03T12:00:00Z"));
  const calendarWritesBeforeCompletion = clients.calendarUpserts.length;
  await sync.process({ ...delivery, id: "complete-successor-occurrence", receivedAt: "2027-01-03T12:00:00Z",
    body: JSON.stringify({ event_name: "item:completed", event_data: rescheduledTask,
      event_data_extra: { old_item: rescheduledTask } }) });
  assert.equal(state.mappingsByTask.get(task.id).activeInstanceId, undefined);
  assert.equal(clients.calendarUpserts.length, calendarWritesBeforeCompletion);
  await sync.reconcile(PROFILE);
  assert.equal(state.mappingsByTask.get(task.id).activeInstanceId, undefined);
  assert.equal(state.mappingsByTask.get(task.id).originalStart, undefined);
  assert.equal(clients.calendarUpserts.length, calendarWritesBeforeCompletion,
    "ordinary reconciliation does not persist Todoist's completion progress in Calendar");
  assert.ok(fixtureInstances.some((event) => event.id === "annual-2026" && event.start.date === "2026-01-03"),
    "completion leaves the original moved historical exception unchanged");

  const todoistWritesBeforeDeletion = clients.todoistUpserts.length;
  tasks.delete(task.id);
  await sync.process({ ...delivery, id: "delete-successor-series", receivedAt: "2027-01-03T12:01:00Z",
    body: JSON.stringify({ event_name: "item:deleted", event_data: { ...advancedTask, is_deleted: true },
      event_data_extra: { old_item: advancedTask } }) });
  assert.ok(clients.calendarDeletes.includes(newMaster.id), "whole-series deletion removes the mapped successor master");
  assert.ok(!clients.calendarDeletes.includes(MASTER), "deletion leaves the historical master untouched");
  assert.equal(clients.projectComments.filter((comment) => comment.is_deleted !== true).length, 0,
    "deletion removes the provider-native task mapping");
  assert.equal(clients.events.has(newMaster.id), false);
  assert.equal(clients.events.get(MASTER).extendedProperties.shared.syncHistoryOnly, "true");
  await sync.process({ ...delivery, id: "stale-completion-after-series-delete", receivedAt: "2027-01-03T12:02:00Z",
    body: JSON.stringify({ event_name: "item:completed", event_data: rescheduledTask,
      event_data_extra: { old_item: rescheduledTask } }) });
  assert.equal(clients.todoistUpserts.length, todoistWritesBeforeDeletion,
    "a stale completion cannot recreate the deleted task or recurrence");

});

test("explicit all-day daily, weekly, monthly and yearly cadence edits preserve their provider history", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-27T12:00:00Z") });
  const cases = [
    { name: "daily interval", rule: "RRULE:FREQ=DAILY;INTERVAL=2", anchor: "2024-01-01",
      previous: "2026-11-26", active: "2026-11-28", nextDue: "2026-11-28", editedRule: "RRULE:FREQ=WEEKLY", editedPhrase: "every week" },
    { name: "weekly cadence", rule: "RRULE:FREQ=WEEKLY;BYDAY=WE", anchor: "2024-01-03",
      previous: "2026-11-25", active: "2026-12-02", nextDue: "2026-12-02", editedRule: "RRULE:FREQ=MONTHLY;INTERVAL=2", editedPhrase: "every 2 months" },
    { name: "monthly selector", rule: "RRULE:FREQ=MONTHLY;BYDAY=2TU", anchor: "2024-01-09",
      previous: "2026-11-10", active: "2026-12-08", nextDue: "2026-12-08", editedRule: "RRULE:FREQ=YEARLY;INTERVAL=2", editedPhrase: "every 2 years" },
    { name: "yearly interval selector", rule: "RRULE:FREQ=YEARLY;INTERVAL=2;BYMONTH=1;BYMONTHDAY=15", anchor: "2023-01-15",
      previous: "2025-01-15", active: "2027-01-15", nextDue: "2027-01-15", editedRule: "RRULE:FREQ=YEARLY;INTERVAL=3", editedPhrase: "every 3 years" },
  ];
  for (const [index, item] of cases.entries()) {
    const taskId = `cadence-matrix-task-${index}`;
    const makeInstance = (id, date) => ({ id, status: "confirmed", recurringEventId: MASTER, iCalUID: SERIES,
      originalStartTime: { date }, start: { date }, end: { date: addDay(date) },
      summary: `Cadence ${item.name}`, description: "Preserve history" });
    const master = { id: MASTER, etag: `"cadence-matrix-${index}-v1"`, iCalUID: SERIES, status: "confirmed",
      summary: `Cadence ${item.name}`, description: "Preserve history",
      start: { date: item.anchor }, end: { date: addDay(item.anchor) }, recurrence: [item.rule],
      extendedProperties: { shared: { taskId, syncSeriesId: SERIES, syncProgressVersion: "1" } } };
    const historical = makeInstance(`cadence-history-${index}`, item.previous);
    const active = makeInstance(`cadence-active-${index}`, item.active);
    const instances = [historical, active];
    const recurrence = calendarOwnedTodoistRecurrence(master, instances, "Europe/London");
    assert.ok(recurrence, `${item.name} original recurrence projects to Todoist`);
    const link = { ...linkFor(active, taskId), syncedTitle: master.summary, syncedDescription: master.description };
    const state = new FakeState(link);
    const oldTask = { id: taskId, project_id: profiles[PROFILE].todoistProjectId,
      ...calendarOwnedRecurringTaskPayload(active, recurrence, "Europe/London"),
      updated_at: "2026-11-27T10:00:00Z" };
    link.syncBaseline = providerSyncBaseline(oldTask, active, master);
    state.storeMapping(mappingFromLink(link));
    state.links[0].syncBaseline = structuredClone(link.syncBaseline);
    const editedTask = { ...structuredClone(oldTask), due: { ...oldTask.due, string: item.editedPhrase },
      updated_at: "2026-11-27T10:01:00Z" };
    const tasks = new Map([[taskId, editedTask]]);
    const clients = fakeClients(state, instances, tasks, undefined, [master]);
    clients.events.set(MASTER, structuredClone(master));
    clients.calendar.listInstancesInWindow = async (masterId, from, to) => {
      const event = clients.events.get(masterId);
      if (!event) return [];
      const until = event.recurrence?.[0]?.match(/(?:^|;)UNTIL=(\d{8})/)?.[1];
      const cap = until && `${until.slice(0, 4)}-${until.slice(4, 6)}-${until.slice(6, 8)}`;
      return instances.filter((candidate) => candidate.recurringEventId === masterId
        && (candidate.originalStartTime.date >= from.slice(0, 10))
        && (candidate.originalStartTime.date <= to.slice(0, 10))
        && (!cap || candidate.originalStartTime.date <= cap)).map((candidate) => structuredClone(candidate));
    };
    clients.calendar.listExplicitSeriesExceptions = async () => [];
    clients.calendar.upsertEventIfUnchanged = async (payload, eventId, etag) => {
      const existing = clients.events.get(eventId);
      assert.equal(existing.etag, etag, `${item.name} uses the fresh master ETag`);
      const updated = { ...structuredClone(payload), id: eventId, etag: `"cadence-matrix-${index}-capped"` };
      clients.events.set(eventId, updated);
      for (let cursor = instances.length - 1; cursor >= 0; cursor -= 1) {
        const candidate = instances[cursor];
        if (candidate.recurringEventId === eventId && candidate.originalStartTime.date > item.previous) {
          clients.events.delete(candidate.id);
          instances.splice(cursor, 1);
        }
      }
      clients.calendarUpserts.push({ id: eventId, recurrence: structuredClone(updated.recurrence) });
      return structuredClone(updated);
    };
    clients.calendar.createFutureMasterOnce = async (event) => {
      const created = { ...structuredClone(event), status: "confirmed", etag: `"cadence-matrix-${index}-successor"` };
      clients.events.set(created.id, created);
      const future = makeInstance(`cadence-successor-${index}`, item.nextDue);
      future.recurringEventId = created.id;
      future.iCalUID = created.iCalUID;
      future.summary = created.summary;
      future.description = created.description;
      instances.push(future);
      clients.events.set(future.id, structuredClone(future));
      return structuredClone(created);
    };
    const sync = new Synchronizer(state, undefined, async () => clients);
    const delivery = { id: `cadence-matrix-edit-${index}`, kind: "todoist", profile: PROFILE, mode: "aws",
      receivedAt: "2026-11-27T10:02:00Z", headers: {},
      body: JSON.stringify({ event_name: "item:updated", event_data: editedTask,
        event_data_extra: { update_intent: "item_updated", old_item: oldTask } }) };
    await sync.process(delivery);

    const archived = clients.events.get(MASTER);
    assert.equal(archived.extendedProperties.shared.syncHistoryOnly, "true", `${item.name} archives old owner safely ${JSON.stringify(state.audits.slice(-3))}`);
    assert.equal(archived.start.date, item.anchor, `${item.name} keeps historical DTSTART`);
    assert.deepEqual(archived.recurrence, [`${item.rule};UNTIL=${item.previous.replace(/-/g, "")}`]);
    assert.ok(instances.some((event) => event.id === historical.id), `${item.name} retains history instance`);
    assert.equal(instances.some((event) => event.id === active.id), false, `${item.name} caps old future instance`);
    const successor = [...clients.events.values()].find((event) => event.id !== MASTER
      && event.extendedProperties?.shared?.taskId === taskId);
    assert.ok(successor, `${item.name} creates exact successor`);
    assert.deepEqual(successor.recurrence, [item.editedRule]);
    assert.equal(successor.start.date, item.nextDue);
    const mapping = state.mappingsByTask.get(taskId);
    assert.equal(mapping.masterEventId, successor.id);
    assert.equal(mapping.activeInstanceId, undefined);
    assert.equal(mapping.syncBaseline.calendar.recurrence, providerSyncBaseline(editedTask,
      instances.find((event) => event.id === `cadence-successor-${index}`), successor).calendar.recurrence);
    const writes = clients.calendarUpserts.length;
    await sync.process(delivery);
    assert.equal(clients.calendarUpserts.length, writes, `${item.name} replay does not create another successor`);
    assert.equal([...clients.events.values()].filter((event) => event.extendedProperties?.shared?.taskId === taskId).length, 1);

    const reverseMaster = { ...successor, recurrence: [item.rule], etag: `"cadence-matrix-${index}-reverse"` };
    clients.events.set(successor.id, structuredClone(reverseMaster));
    clients.calendar.listDelta = async () => ({ items: [structuredClone(reverseMaster)], nextSyncToken: "reverse-token" });
    const todoistWrites = clients.todoistUpserts.length;
    await sync.process({ ...delivery, id: `cadence-matrix-calendar-reverse-${index}`, kind: "calendar", body: "",
      receivedAt: "2026-11-27T10:03:00Z" });
    const reversedTask = tasks.get(taskId);
    assert.ok(reversedTask, `${item.name} Calendar reversal retains the same Todoist task`);
    assert.ok(calendarRuleMatches(reverseMaster, todoistRecurrenceToRrule(reversedTask, {
      start: item.nextDue, timeZone: "Europe/London",
    })), `${item.name} Calendar edit returns to the same logical recurrence`);
    assert.equal(state.mappingsByTask.get(taskId).masterEventId, successor.id);
    assert.equal(state.mappingsByTask.get(taskId).activeInstanceId, undefined);
    const writesAfterReverse = clients.todoistUpserts.length;
    assert.ok(writesAfterReverse > todoistWrites, `${item.name} reverse Calendar cadence writes Todoist once`);
    await sync.process({ ...delivery, id: `cadence-matrix-calendar-reverse-replay-${index}`, kind: "calendar", body: "",
      receivedAt: "2026-11-27T10:04:00Z" });
    assert.equal(clients.todoistUpserts.length, writesAfterReverse,
      `${item.name} Calendar reverse edit replay makes no unnecessary Todoist write`);
  }
});

test("timed Europe/London cadence edit splits at the exact prior DST-crossing occurrence", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-03-27T12:00:00Z") });
  const taskId = "timed-cadence-task";
  const summary = "Sunday team handoff";
  const master = { id: MASTER, iCalUID: SERIES, status: "confirmed", etag: '"timed-master-v1"',
    summary, description: "Keep the event duration", location: "London",
    start: { dateTime: "2026-03-29T09:00:00+01:00", timeZone: "Europe/London" },
    end: { dateTime: "2026-03-29T10:00:00+01:00", timeZone: "Europe/London" },
    recurrence: ["RRULE:FREQ=WEEKLY"],
    extendedProperties: { shared: { taskId, syncSeriesId: SERIES, syncProgressVersion: "1" } } };
  const occurrence = (id, dateTime) => ({ id, status: "confirmed", recurringEventId: MASTER, iCalUID: SERIES,
    originalStartTime: { dateTime, timeZone: "Europe/London" },
    start: { dateTime, timeZone: "Europe/London" },
    end: { dateTime: new Date(Date.parse(dateTime) + 3_600_000).toISOString(), timeZone: "Europe/London" },
    summary, description: master.description });
  const previous = occurrence("timed-previous", "2027-03-21T09:00:00Z");
  const active = occurrence("timed-active", "2027-03-28T09:00:00+01:00");
  const instances = [previous, active];
  const recurrence = calendarOwnedTodoistRecurrence(master, instances, "Europe/London");
  assert.ok(recurrence);
  const link = { profile: PROFILE, owner: "calendar", calendarProgressVersion: 1, seriesId: SERIES,
    masterEventId: MASTER, activeInstanceId: active.id, originalStart: active.originalStartTime.dateTime,
    activeEffectiveStart: active.start.dateTime, taskId, eventId: active.id, syncedTitle: summary,
    syncedDescription: master.description, updatedAt: "2027-03-27T09:00:00Z" };
  const state = new FakeState(link);
  const oldTask = { id: taskId, project_id: profiles[PROFILE].todoistProjectId,
    ...calendarOwnedRecurringTaskPayload(active, recurrence, "Europe/London"),
    updated_at: "2027-03-27T10:00:00Z" };
  link.syncBaseline = providerSyncBaseline(oldTask, active, master);
  state.storeMapping(mappingFromLink(link));
  state.links[0].syncBaseline = structuredClone(link.syncBaseline);
  const editedTask = { ...structuredClone(oldTask), due: { ...oldTask.due, string: "every 2 weeks" },
    updated_at: "2027-03-27T10:01:00Z" };
  const tasks = new Map([[taskId, editedTask]]);
  const clients = fakeClients(state, instances, tasks, undefined, [master]);
  clients.events.set(MASTER, structuredClone(master));
  for (const event of instances) clients.events.set(event.id, structuredClone(event));
  clients.calendar.listInstancesInWindow = async (masterId, from, to) => {
    const event = clients.events.get(masterId);
    if (!event) return [];
    const until = event.recurrence?.[0]?.match(/(?:^|;)UNTIL=(\d{8}T\d{6}Z)/)?.[1];
    const cap = until && Date.parse(`${until.slice(0, 4)}-${until.slice(4, 6)}-${until.slice(6, 8)}T${until.slice(9, 11)}:${until.slice(11, 13)}:${until.slice(13, 15)}Z`);
    return instances.filter((item) => item.recurringEventId === masterId
      && Date.parse(item.originalStartTime.dateTime) >= Date.parse(from)
      && Date.parse(item.originalStartTime.dateTime) <= Date.parse(to)
      && (!cap || Date.parse(item.originalStartTime.dateTime) <= cap)).map((item) => structuredClone(item));
  };
  clients.calendar.listExplicitSeriesExceptions = async () => [];
  clients.calendar.upsertEventIfUnchanged = async (payload, eventId, etag) => {
    assert.equal(clients.events.get(eventId).etag, etag);
    const updated = { ...structuredClone(payload), id: eventId, etag: '"timed-master-capped"' };
    clients.events.set(eventId, updated);
    for (let index = instances.length - 1; index >= 0; index -= 1) {
      if (instances[index].recurringEventId === eventId
        && Date.parse(instances[index].originalStartTime.dateTime) > Date.parse("2027-03-21T09:00:00Z")) {
        clients.events.delete(instances[index].id);
        instances.splice(index, 1);
      }
    }
    clients.calendarUpserts.push({ id: eventId, recurrence: structuredClone(updated.recurrence) });
    return structuredClone(updated);
  };
  clients.calendar.createFutureMasterOnce = async (event) => {
    const created = { ...structuredClone(event), status: "confirmed", etag: '"timed-successor-v1"' };
    clients.events.set(created.id, created);
    const start = created.start.dateTime;
    const future = { ...occurrence("timed-successor-active", start), recurringEventId: created.id,
      summary: created.summary, description: created.description,
      end: structuredClone(created.end) };
    instances.push(future);
    clients.events.set(future.id, structuredClone(future));
    return structuredClone(created);
  };

  const sync = new Synchronizer(state, undefined, async () => clients);
  const delivery = { id: "timed-dst-cadence-edit", kind: "todoist", profile: PROFILE, mode: "aws",
    receivedAt: "2027-03-27T10:02:00Z", headers: {},
    body: JSON.stringify({ event_name: "item:updated", event_data: editedTask,
      event_data_extra: { update_intent: "item_updated", old_item: oldTask } }) };
  await sync.process(delivery);

  const archived = clients.events.get(MASTER);
  assert.equal(archived.extendedProperties.shared.syncHistoryOnly, "true");
  assert.deepEqual(archived.recurrence, ["RRULE:FREQ=WEEKLY;UNTIL=20270321T090000Z"]);
  assert.equal(archived.start.dateTime, master.start.dateTime);
  assert.ok(instances.some((event) => event.id === previous.id));
  assert.equal(instances.some((event) => event.id === active.id), false);
  const successor = [...clients.events.values()].find((event) => event.id !== MASTER
    && event.extendedProperties?.shared?.taskId === taskId);
  assert.ok(successor);
  assert.deepEqual(successor.recurrence, ["RRULE:FREQ=WEEKLY;INTERVAL=2"]);
  assert.equal(successor.start.dateTime, active.start.dateTime);
  assert.equal(Date.parse(successor.end.dateTime) - Date.parse(successor.start.dateTime), 3_600_000);
  assert.equal(state.mappingsByTask.get(taskId).masterEventId, successor.id);
  assert.equal(state.mappingsByTask.get(taskId).activeInstanceId, undefined);
  const writes = clients.calendarUpserts.length;
  await sync.process(delivery);
  assert.equal(clients.calendarUpserts.length, writes);
  assert.equal([...clients.events.values()].filter((event) => event.extendedProperties?.shared?.taskId === taskId).length, 1);

  const reverseMaster = { ...successor, recurrence: ["RRULE:FREQ=WEEKLY"], etag: '"timed-successor-reverse"' };
  clients.events.set(successor.id, structuredClone(reverseMaster));
  clients.calendar.listDelta = async () => ({ items: [structuredClone(reverseMaster)], nextSyncToken: "timed-reverse-token" });
  const todoistWrites = clients.todoistUpserts.length;
  await sync.process({ ...delivery, id: "timed-dst-calendar-reverse", kind: "calendar", body: "",
    receivedAt: "2027-03-27T10:03:00Z" });
  const reversedTask = tasks.get(taskId);
  assert.ok(reversedTask);
  assert.ok(calendarRuleMatches(reverseMaster, todoistRecurrenceToRrule(reversedTask, {
    start: active.start.dateTime, timeZone: "Europe/London",
  })));
  assert.equal(state.mappingsByTask.get(taskId).masterEventId, successor.id);
  assert.equal(state.mappingsByTask.get(taskId).activeInstanceId, undefined);
  const writesAfterReverse = clients.todoistUpserts.length;
  assert.ok(writesAfterReverse > todoistWrites);
  await sync.process({ ...delivery, id: "timed-dst-calendar-reverse-replay", kind: "calendar", body: "",
    receivedAt: "2027-03-27T10:04:00Z" });
  assert.equal(clients.todoistUpserts.length, writesAfterReverse);
});

test("historical Calendar-owned metadata edits preserve daily, weekly, monthly, selector and DST series", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-28T12:00:00Z") });
  const cases = [
    { name: "daily interval", rule: "RRULE:FREQ=DAILY;INTERVAL=2", anchor: "2023-01-01", active: "2026-11-29", next: "2026-12-01" },
    { name: "weekly cadence", rule: "RRULE:FREQ=WEEKLY;BYDAY=WE", anchor: "2023-01-04", active: "2026-12-02", next: "2026-12-09" },
    { name: "monthly interval", rule: "RRULE:FREQ=MONTHLY;INTERVAL=3;BYMONTHDAY=15", anchor: "2023-01-15", active: "2027-01-15", next: "2027-04-15" },
    { name: "monthly selector", rule: "RRULE:FREQ=MONTHLY;BYDAY=2TU", anchor: "2023-01-10", active: "2026-12-08", next: "2027-01-12" },
    { name: "yearly interval selector", rule: "RRULE:FREQ=YEARLY;INTERVAL=2;BYMONTH=1;BYMONTHDAY=15", anchor: "2023-01-15", active: "2027-01-15", next: "2029-01-15" },
    { name: "weekly London DST", rule: "RRULE:FREQ=WEEKLY",
      anchor: "2023-03-26T09:00:00+01:00", active: "2027-03-28T09:00:00+01:00",
      next: "2027-04-04T09:00:00+01:00", timed: true },
  ];
  for (const [index, item] of cases.entries()) {
    const at = (value, durationHours = 24) => {
      if (!item.timed) {
        const date = new Date(`${value}T00:00:00Z`);
        date.setUTCDate(date.getUTCDate() + 1);
        return { start: { date: value }, end: { date: date.toISOString().slice(0, 10) } };
      }
      const [, year, month, day, hour, minute, second, offset] =
        /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})([+-]\d{2}:\d{2})$/.exec(value) || [];
      const wallEnd = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour),
        Number(minute), Number(second)) + durationHours * 3_600_000).toISOString().slice(0, 19);
      return { start: { dateTime: value, timeZone: "Europe/London" },
        end: { dateTime: `${wallEnd}${offset}`, timeZone: "Europe/London" } };
    };
    const anchorSpan = at(item.anchor);
    const master = { id: MASTER, etag: `"matrix-${index}-v1"`, iCalUID: SERIES, status: "confirmed",
      summary: `Historical ${item.name}`, description: "Original description",
      ...anchorSpan, recurrence: [item.rule],
      extendedProperties: { shared: { taskId: `matrix-task-${index}`, syncSeriesId: SERIES,
        syncProgressVersion: "1" } } };
    const activeSpan = at(item.active, 1);
    const active = { id: `matrix-active-${index}`, status: "confirmed", recurringEventId: MASTER,
      iCalUID: SERIES, originalStartTime: structuredClone(activeSpan.start), ...activeSpan,
      summary: master.summary, description: master.description, etag: `"matrix-active-${index}-v1"` };
    const recurrence = calendarOwnedTodoistRecurrence(master, [], "Europe/London");
    assert.ok(recurrence, `${item.name} recurrence projects`);
    const payload = calendarOwnedRecurringTaskPayload(active, recurrence, "Europe/London");
    const task = { id: `matrix-task-${index}`, project_id: profiles[PROFILE].todoistProjectId,
      ...payload, updated_at: "2026-11-28T10:00:00Z" };
    const value = (point) => point.dateTime || point.date;
    const link = { ...linkFor(active, task.id), seriesId: SERIES, masterEventId: MASTER,
      originalStart: value(active.originalStartTime), activeEffectiveStart: value(active.start),
      syncedTitle: task.content, syncedDescription: task.description };
    link.syncBaseline = providerSyncBaseline(task, active, master);
    const state = new FakeState(link);
    state.storeMapping(mappingFromLink(link));
    state.links[0].syncBaseline = structuredClone(link.syncBaseline);
    const tasks = new Map([[task.id, structuredClone(task)]]);
    const seriesInstances = [active];
    const clients = fakeClients(state, seriesInstances, tasks, undefined, [master]);
    const calendar = clients.calendar;
    const sync = new Synchronizer(state, undefined, async () => clients);
    const edited = { ...task, content: `${task.content} updated`, description: "New description",
      updated_at: "2026-11-28T10:01:00Z" };
    tasks.set(task.id, edited);
    const delivery = { id: `matrix-metadata-${index}`, kind: "todoist", profile: PROFILE, mode: "aws",
      receivedAt: "2026-11-28T10:02:00Z", headers: {},
      body: JSON.stringify({ event_name: "item:updated", event_data: edited,
        event_data_extra: { old_item: task } }) };
    await sync.process(delivery);
    const storedMaster = clients.events.get(MASTER);
    assert.equal(storedMaster.summary, edited.content, `${item.name} metadata converges to Calendar`);
    assert.equal(storedMaster.description, edited.description);
    assert.equal(storedMaster.start.dateTime || storedMaster.start.date, item.anchor,
      `${item.name} historical DTSTART remains fixed`);
    assert.deepEqual(storedMaster.recurrence, [item.rule], `${item.name} RRULE remains unchanged`);
    const mapping = state.mappingsByTask.get(task.id);
    assert.equal(mapping.masterEventId, MASTER);
    assert.equal(mapping.activeInstanceId, undefined);
    assert.equal(mapping.originalStart, undefined);
    assert.equal(mapping.activeEffectiveStart, undefined);
    assert.deepEqual(mapping.syncBaseline,
      providerSyncBaseline(edited, active, storedMaster), `${item.name} baseline follows verified metadata readback`);
    const writes = clients.calendarUpserts.length;
    await sync.process(delivery);
    assert.equal(clients.calendarUpserts.length, writes, `${item.name} echo/replay does not patch again`);
    assert.equal(state.mappingsByTask.get(task.id).masterEventId, MASTER);
    const snapshotWrites = clients.calendarUpserts.length + clients.todoistUpserts.length;
    const snapshot = new SnapshotReconciler(state, async () => clients, undefined, undefined, async () => ({
      total: 0, converged: 0, repaired: 0, unsupported: 0, excluded: 0, blocked: 0, stale: 0, unverified: 0,
    }));
    const snapshotResult = await snapshot.reconcile(PROFILE);
    assert.equal(snapshotResult.counts.noop, 1, `${item.name} snapshot preserves the exact native recurrence pair`);
    assert.equal(clients.calendarUpserts.length + clients.todoistUpserts.length, snapshotWrites,
      `${item.name} snapshot makes no unnecessary provider writes`);
    const nextSpan = at(item.next, 1);
    const next = { id: `matrix-next-${index}`, status: "confirmed", recurringEventId: MASTER,
      iCalUID: SERIES, originalStartTime: structuredClone(nextSpan.start), ...nextSpan,
      summary: edited.content, description: edited.description, etag: `"matrix-next-${index}-v1"` };
    seriesInstances.push(next);
    clients.events.set(next.id, structuredClone(next));
    if (item.timed) assert.ok(await verifiedCalendarOwnedRecurrence(master, seriesInstances, "Europe/London",
      clients.calendar.listExplicitSeriesExceptions.bind(clients.calendar)));
    const activeEnd = item.timed ? Date.parse(item.active) + 2 * 3_600_000
      : Date.parse(`${item.active}T00:00:00Z`) + 36 * 3_600_000;
    t.mock.timers.setTime(activeEnd);
    const nextValue = value(next.start);
    const advancedTask = { ...edited, due: { ...edited.due,
      ...(edited.due.datetime ? { datetime: nextValue } : { date: nextValue }),
    }, updated_at: new Date(activeEnd).toISOString() };
    tasks.set(task.id, advancedTask);
    const completion = { ...delivery, id: `matrix-completion-${index}`, receivedAt: new Date(activeEnd).toISOString(),
      body: JSON.stringify({ event_name: "item:completed", event_data: edited,
        event_data_extra: { old_item: edited } }) };
    await sync.process(completion);
    assert.equal(state.mappingsByTask.get(task.id).activeInstanceId, undefined);
    tasks.set(task.id, advancedTask);
    await sync.reconcile(PROFILE);
    assert.equal(state.mappingsByTask.get(task.id).activeInstanceId, undefined);
    assert.equal(state.mappingsByTask.get(task.id).masterEventId, MASTER);
    assert.equal(clients.events.get(MASTER).start.dateTime || clients.events.get(MASTER).start.date, item.anchor);
    assert.deepEqual(clients.events.get(MASTER).recurrence, [item.rule]);

    const rescheduledStartDate = item.timed
      ? new Date(Date.parse(nextValue) + 24 * 3_600_000).toISOString().replace("Z", "+01:00")
      : new Date(Date.parse(`${nextValue}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    const rescheduledTask = { ...advancedTask, due: { ...advancedTask.due,
      ...(advancedTask.due.datetime ? { datetime: rescheduledStartDate } : { date: rescheduledStartDate }),
    }, updated_at: new Date(activeEnd + 60_000).toISOString() };
    const existingInstanceWrite = calendar.upsertEventIfUnchanged;
    calendar.upsertEventIfUnchanged = async (payload, eventId, etag) => {
      const currentEvent = clients.events.get(eventId);
      assert.equal(currentEvent?.etag, etag);
      const updated = { ...structuredClone(payload), id: eventId, etag: `"matrix-rescheduled-${index}"` };
      clients.events.set(eventId, updated);
      const instanceIndex = seriesInstances.findIndex((event) => event.id === eventId);
      if (instanceIndex >= 0) seriesInstances[instanceIndex] = structuredClone(updated);
      clients.calendarUpserts.push({ id: eventId, payload: structuredClone(payload) });
      return structuredClone(updated);
    };
    tasks.set(task.id, rescheduledTask);
    await sync.process({ ...delivery, id: `matrix-reschedule-${index}`,
      receivedAt: new Date(activeEnd + 120_000).toISOString(),
      body: JSON.stringify({ event_name: "item:updated", event_data: rescheduledTask,
        event_data_extra: { update_intent: "item_updated", old_item: advancedTask } }) });
    assert.equal(clients.events.get(next.id).originalStartTime.dateTime || clients.events.get(next.id).originalStartTime.date,
      nextValue, `${item.name} reschedule keeps the immutable original start`);
    assert.equal(clients.events.get(next.id).start.dateTime || clients.events.get(next.id).start.date,
      rescheduledStartDate, `${item.name} reschedule moves only the active occurrence`);
    assert.deepEqual(clients.events.get(MASTER).recurrence, [item.rule]);
    assert.equal(state.mappingsByTask.get(task.id).activeInstanceId, undefined);
    assert.equal(state.mappingsByTask.get(task.id).originalStart, undefined);
    assert.equal(state.mappingsByTask.get(task.id).activeEffectiveStart, undefined);
    const todoistWritesBeforeDeletion = clients.todoistUpserts.length;
    tasks.delete(task.id);
    await sync.process({ ...delivery, id: `matrix-delete-${index}`,
      receivedAt: new Date(activeEnd + 180_000).toISOString(),
      body: JSON.stringify({ event_name: "item:deleted", event_data: { ...rescheduledTask, is_deleted: true },
        event_data_extra: { old_item: rescheduledTask } }) });
    assert.ok(clients.calendarDeletes.includes(MASTER), `${item.name} deletion removes the exact Calendar master`);
    assert.equal(clients.events.has(MASTER), false);
    assert.equal(clients.projectComments.filter((comment) => comment.is_deleted !== true).length, 0,
      `${item.name} deletion cleans the provider-native mapping`);
    await sync.process({ ...delivery, id: `matrix-stale-completion-${index}`,
      receivedAt: new Date(activeEnd + 240_000).toISOString(),
      body: JSON.stringify({ event_name: "item:completed", event_data: advancedTask,
        event_data_extra: { old_item: advancedTask } }) });
    assert.equal(clients.todoistUpserts.length, todoistWritesBeforeDeletion,
      `${item.name} stale completion cannot recreate the deleted task`);
    if (existingInstanceWrite) calendar.upsertEventIfUnchanged = existingInstanceWrite;
  }
});

test("Calendar rename updates a native Todoist task without rewinding its automatically advanced due date", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-10-26T12:00:00Z") });
  const current = instance("oct-28", "2026-10-28", "2026-10-29");
  const next = instance("nov-04", "2026-11-04", "2026-11-05");
  current.summary = "Renamed from Calendar";
  next.summary = "Renamed from Calendar";
  const master = { id: MASTER, etag: '"v2"', iCalUID: SERIES, status: "confirmed",
    summary: "Renamed from Calendar", description: "",
    start: { date: current.start.date }, end: { date: current.end.date },
    recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=WE"] };
  const link = { ...linkFor(current, "advanced-task"), calendarProgressVersion: 1,
    syncedTitle: "Weekly test", syncedDescription: "" };
  const state = new FakeState(link);
  const task = { id: link.taskId, project_id: profiles[PROFILE].todoistProjectId, content: "Weekly test",
    description: "", due: { date: "2026-11-04", string: "every Wednesday", is_recurring: true } };
  const tasks = new Map([[task.id, structuredClone(task)]]);
  const clients = fakeClients(state, [current, next], tasks, master);
  await new Synchronizer(state, undefined, async () => clients).process({
    id: "calendar-rename", kind: "calendar", profile: PROFILE, mode: "aws",
    receivedAt: "2026-10-26T15:11:59Z", headers: {}, body: "",
  });
  assert.equal(tasks.get(task.id).content, "Renamed from Calendar");
  assert.equal(tasks.get(task.id).due.date, "2026-11-04");
  assert.equal(clients.todoistRecurringUpdates.length, 0);
  assert.equal(clients.calendarUpserts.length, 0);
  assert.equal(state.mappingsByTask.get(task.id).eventId, MASTER,
    "a Calendar metadata edit retains the stable master correlation");
  assert.ok(!state.audits.some(e => e.action === "calendar_owned_completion_advance_deferred"),
    "native Todoist due is resolved directly from the live Calendar inventory");
});

test("unchanged v2 one-off on moved final annual occurrence avoids correlation and cross-profile reads", async () => {
  const taskId = "guardian-one-off";
  const active = {
    ...instance("annual-final", "2099-11-27", "2099-11-28"),
    originalStartTime: { date: "2099-11-15" },
    extendedProperties: { shared: {
      taskId, syncTaskId: taskId, syncSchemaVersion: "2", syncProfile: PROFILE,
      syncCalendarId: profiles[PROFILE].calendarId, syncEventId: "annual-final",
    } },
  };
  const master = {
    id: MASTER, status: "confirmed", start: { date: "2096-11-15" },
    end: { date: "2096-11-16" }, recurrence: ["RRULE:FREQ=YEARLY;UNTIL=20991115;INTERVAL=1"],
  };
  const task = {
    id: taskId, project_id: profiles[PROFILE].todoistProjectId,
    content: active.summary, description: "", due: { date: active.start.date, is_recurring: false },
  };
  const state = new FakeState();
  const clients = fakeClients(state, [active], new Map([[taskId, task]]), active, [master]);
  const projectId = profiles[PROFILE].todoistProjectId;
  const mapping = {
    profile: PROFILE, projectId, calendarId: profiles[PROFILE].calendarId,
    eventId: active.id, taskId, syncedTitle: active.summary, syncedDescription: "",
    syncedDue: active.start.date, syncBaseline: providerSyncBaseline(task, active),
    mappingRevision: 1, updatedAt: "2026-11-26T12:21:32.498Z",
  };
  clients.projectComments.push({ id: "exact-v2", project_id: projectId,
    content: serializeMappingComment(mapping, projectId) });
    const sync = new Synchronizer(state, undefined, async () => clients);
  let crossProfileReads = 0, taskReads = 0, correlationAttempts = 0, replayVerified = 0;
  sync.providerMappingByTaskAnyProfile = async () => { crossProfileReads++; return mapping; };
  const getTask = clients.todoist.getTask.bind(clients.todoist);
  clients.todoist.getTask = async (...args) => { taskReads++; return getTask(...args); };
  clients.calendar.ensureTaskCorrelation = async () => { correlationAttempts++; throw new Error("unexpected correlation attempt"); };
  const originalComments = structuredClone(clients.projectComments);
  const delivery = { id: "guardian-delta", kind: "calendar", profile: PROFILE, mode: "aws", receivedAt: "2026-11-26T12:30:00Z", headers: {}, body: "" };
  for (let i = 0; i < 3; i++)
    await sync.applyCalendarEvent(delivery, structuredClone(active), clients.calendar, clients.todoist, () => replayVerified++);
  assert.equal(crossProfileReads, 0);
  assert.equal(taskReads, 3, "one task read per delta, no additional baseline read");
  assert.equal(correlationAttempts, 0);
  assert.equal(replayVerified, 0);
  assert.equal(clients.todoistUpserts.length, 0);
  assert.equal(clients.calendarUpserts.length, 0);
  assert.deepEqual(clients.projectComments, originalComments);
  assert.equal(state.audits.filter(entry => entry.action === "calendar_noop_canonical_state").length, 3);

  // An actual edit and an open-ended master must still take the guarded path.
  const changed = { ...active, summary: "Edited reminder" };
  clients.calendar.ensureTaskCorrelation = async () => { throw new Error("guarded correlation path"); };
  await assert.rejects(sync.applyCalendarEvent(delivery, changed, clients.calendar, clients.todoist, () => {}),
    /guarded correlation path/);
  assert.equal(crossProfileReads, 1, "real change still checks cross-profile ownership");
  assert.equal(clients.todoistUpserts.length, 1, "real change still reaches the existing task writer");
  clients.tasks.set(taskId, task);
  clients.events.set(MASTER, { ...master, recurrence: ["RRULE:FREQ=YEARLY"] });
  await assert.rejects(sync.applyCalendarEvent(delivery, active, clients.calendar, clients.todoist, () => {}),
    /guarded correlation path/);
  assert.equal(crossProfileReads, 2, "uncapped series never uses the special no-op shortcut");
});

test("mapped recurring task with unavailable Calendar timezone is skipped without review", async () => {
  const taskId = "timezone-unverified-linked-task";
  const active = instance("timezone-unverified-active", "2099-09-01", "2099-09-02");
  const link = { ...linkFor(active, taskId), calendarNativeRecurring: true };
  const state = new FakeState(link);
  const task = { id: taskId, project_id: profiles[PROFILE].todoistProjectId,
    content: active.summary, description: "", updated_at: "2026-12-17T23:00:00Z",
    due: { date: "2099-09-01", string: "every week starting 1 Sep 2099", is_recurring: true } };
  state.storeMapping({ ...mappingFromLink(link), projectId: task.project_id, calendarId: profiles[PROFILE].calendarId });
  const master = { id: MASTER, iCalUID: SERIES, status: "confirmed", summary: active.summary, description: "",
    start: { date: "2099-09-01" }, end: { date: "2099-09-02" },
    recurrence: ["RRULE:FREQ=WEEKLY"], etag: "timezone-unverified-master" };
  const tasks = new Map([[taskId, task]]);
  const clients = fakeClients(state, [active], tasks, undefined, [master]);
  clients.calendar.getTimeZone = async () => { throw new Error("Calendar timezone unavailable"); };
  const delivery = { id: "timezone-unverified-linked-delivery", kind: "todoist", profile: PROFILE,
    mode: "aws", receivedAt: "2026-12-17T23:00:01Z", headers: {},
    body: JSON.stringify({ event_name: "item:updated", event_data: task,
      event_data_extra: { update_intent: "item_updated" } }) };

  await new Synchronizer(state, undefined, async () => clients).process(delivery);

  const diagnostic = state.audits.find(entry => entry.action === "calendar_recurrence_todoist_rule_unsupported");
  assert.equal(diagnostic?.detail.reason, "calendar_timezone_unverified", JSON.stringify(state.audits));
  assert.equal(diagnostic?.detail.nonBlocking, true);
  assert.equal(clients.calendarUpserts.length, 0);
  assert.equal(clients.todoistUpserts.length, 0);
  assert.equal(state.audits.some(entry => entry.action === "calendar_owned_todoist_recurrence_requires_review"), false);
});

test("Calendar-owned recurrence edit with mismatched provider zones is nonblocking", async () => {
  const taskId = "timezone-mismatch-edit-task";
  const current = instance("timezone-mismatch-edit-current", "2099-01-01", "2099-01-02");
  const master = { id: MASTER, iCalUID: SERIES, status: "confirmed", etag: "timezone-mismatch-edit-master",
    summary: current.summary, description: "", start: { date: "2099-01-01" }, end: { date: "2099-01-02" },
    recurrence: ["RRULE:FREQ=YEARLY"], extendedProperties: { shared: { taskId, syncSeriesId: SERIES } } };
  const link = { ...linkFor(current, taskId), syncedTitle: current.summary, syncedDescription: "",
    activeInstanceId: current.id, originalStart: current.start.date, activeEffectiveStart: current.start.date };
  const oldTask = { id: taskId, project_id: profiles[PROFILE].todoistProjectId, content: current.summary,
    description: "", updated_at: "2026-12-17T20:00:00Z",
    due: { date: "2099-01-01", string: "every year", is_recurring: true } };
  link.syncBaseline = providerSyncBaseline(oldTask, current, master);
  const state = new FakeState(link);
  state.storeMapping({ ...mappingFromLink(link), projectId: oldTask.project_id,
    calendarId: profiles[PROFILE].calendarId, syncBaseline: link.syncBaseline });
  const task = { ...structuredClone(oldTask), updated_at: "2026-12-17T20:01:00Z",
    due: { ...oldTask.due, string: "every 2 years" } };
  const tasks = new Map([[taskId, task]]);
  const clients = fakeClients(state, [current], tasks, undefined, [master]);
  clients.calendar.getTimeZone = async () => "Europe/London";
  clients.calendar.upsertEventIfUnchanged = async () => { throw new Error("must not mutate Calendar"); };
  clients.calendar.createFutureMasterOnce = async () => { throw new Error("must not create Calendar master"); };
  clients.todoist.getTimeZone = async () => "America/New_York";
  const mapping = { ...mappingFromLink(link), projectId: oldTask.project_id,
    calendarId: profiles[PROFILE].calendarId, syncBaseline: link.syncBaseline,
    activeInstanceId: current.id, originalStart: current.start.date, activeEffectiveStart: current.start.date };
  const delivery = { id: "timezone-mismatch-edit", kind: "todoist", profile: PROFILE,
    mode: "aws", receivedAt: "2026-12-17T20:02:00Z", headers: {},
    body: JSON.stringify({ event_name: "item:updated", event_data: task,
      event_data_extra: { update_intent: "item_updated", old_item: oldTask } }) };
  const sync = new Synchronizer(state, undefined, async () => clients);

  assert.equal(await sync.applyCalendarOwnedFutureRecurrenceEdit(
    delivery, task, oldTask, mapping, master, clients.calendar, clients.todoist), true);

  const diagnostic = state.audits.find(entry => entry.action === "todoist_recurrence_unsupported_rule");
  assert.equal(diagnostic?.detail.reason, "provider_timezone_mismatch", JSON.stringify({ audits: state.audits, mapping }));
  assert.equal(diagnostic?.detail.nonBlocking, true);
  assert.equal(state.audits.some(entry => entry.action === "calendar_owned_todoist_recurrence_requires_review"), false);
  assert.equal(clients.calendarUpserts.length, 0);
  assert.equal(clients.todoistUpserts.length, 0);

  const incompleteDelivery = { ...delivery, id: "timezone-mismatch-edit-without-intent",
    body: JSON.stringify({ event_name: "item:updated", event_data: task, event_data_extra: {} }) };
  await sync.applyCalendarOwnedFutureRecurrenceEdit(
    incompleteDelivery, task, oldTask, mapping, master, clients.calendar, clients.todoist);
  assert.equal(state.audits.some(entry => entry.action === "todoist_recurrence_unsupported_rule"
    && entry.detail.reason === "explicit_edit_evidence_incomplete"), true);
  assert.equal(state.audits.some(entry => entry.action === "calendar_owned_todoist_recurrence_requires_review"), false);
  assert.equal(clients.calendarUpserts.length, 0);
  assert.equal(clients.todoistUpserts.length, 0);
});
