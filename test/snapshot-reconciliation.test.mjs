import assert from "node:assert/strict";
import test from "node:test";
import { profiles } from "../dist/config.js";
import { serializeMappingComment } from "../dist/mapping-comments.js";
import { SnapshotReconciler } from "../dist/reconciliation.js";
import { providerSyncBaseline } from "../dist/provider-sync-baseline.js";
import { Todoist, GoogleCalendar } from "../dist/providers.js";

const HOME = profiles.home.todoistProjectId;
const WORK = profiles.work.todoistProjectId;

function task(overrides = {}) {
  return {
    id: "task-1",
    project_id: HOME,
    content: "Task",
    description: "Description",
    due: { date: "2026-09-10" },
    updated_at: "2026-09-03T20:00:00Z",
    ...overrides,
  };
}

function event(overrides = {}) {
  return {
    id: "event-1",
    status: "confirmed",
    summary: "Task",
    description: "Description",
    start: { date: "2026-09-10" },
    end: { date: "2026-09-11" },
    extendedProperties: { shared: { taskId: "task-1" } },
    ...overrides,
  };
}

function canonicalTodoist(value) {
  const due = value?.due && (value.due.date || value.due.datetime)
    ? {
        date: value.due.date || null,
        datetime: value.due.datetime || null,
        timezone: value.due.timezone || null,
        isRecurring: Boolean(value.due.is_recurring),
      }
    : null;
  return {
    content: String(value?.content || "").trim(),
    description: String(value?.description || "").trim(),
    due,
  };
}

function canonicalCalendar(value) {
  const point = (part) => part
    ? { date: part.date || null, dateTime: part.dateTime || null, timeZone: part.timeZone || null }
    : null;
  return {
    status: value?.status || "confirmed",
    summary: String(value?.summary || "").trim(),
    description: String(value?.description || "").trim(),
    start: point(value?.start),
  };
}

function baseline(todoistTask, calendarEvent) {
  return {
    todoist: canonicalTodoist(todoistTask),
    calendar: canonicalCalendar(calendarEvent),
    updatedAt: "2026-09-03T19:00:00Z",
  };
}

class FakeState {
  async syncBlocked() { return false; }
  constructor(mapping) {
    this.mapping = mapping;
    this.tombstones = new Map();
    this.completedProjections = new Map();
    this.eventMappings = new Map();
    this.recurrenceLinks = new Map();
    this.ownerMapping = undefined;
    this.otherProfileMappings = new Map();
    this.audits = [];
    this.operations = [];
    this.orphanCandidates = new Map();
  }
  async getMode() { return "aws"; }
  async getMappingByTask(profile, taskId) {
    return this.mapping?.profile === profile && this.mapping?.taskId === taskId ? this.mapping : undefined;
  }
  async getMappingByEvent(profile, eventId) {
    return this.eventMappings.get(`${profile}:${eventId}`);
  }
  async getRecurrenceLink(profile, seriesId) {
    return this.recurrenceLinks.get(`${profile}:${seriesId}`);
  }
  async putMapping(mapping) {
    this.mapping = mapping;
    this.operations.push(`put-mapping:${mapping.eventId}`);
  }
  async deleteMapping(mapping) {
    if (this.mapping?.eventId === mapping.eventId) this.mapping = undefined;
    this.operations.push(`delete-mapping:${mapping.eventId}`);
  }
  async putCalendarProjectionTombstone(profile, taskId, sourceUpdatedAt, reason) {
    this.tombstones.set(`${profile}:${taskId}`, { sourceUpdatedAt, ...(reason ? { reason } : {}) });
    this.operations.push(`tombstone:${profile}:${taskId}`);
  }
  async getCalendarProjectionTombstone(profile, taskId) {
    return this.tombstones.get(`${profile}:${taskId}`);
  }
  async getCompletedCalendarProjectionByEvent(profile, eventId) {
    return this.completedProjections.get(`${profile}:${eventId}`);
  }
  async readCompletedCalendarProjectionPair() { return this.completedPair || {}; }
  async invalidateReopenedStandaloneCompletion(profile, taskId, eventId, completedAt, reopenedAt, currentActive = false) {
    for (const row of [this.completedPair?.event, this.completedPair?.task]) {
      if (row?.profile === profile && row.taskId === taskId && row.eventId === eventId
        && (currentActive || row.completedAt === completedAt)) row.reopenedAt = reopenedAt;
    }
  }
  async recordOrphanRetirementCandidate(m, calendarVersion) {
    const key = `${m.profile}:${m.taskId}:${m.eventId}`;
    if (!this.orphanCandidates.has(key)) this.orphanCandidates.set(key,
      { firstAbsentAt: new Date().toISOString(), mappingUpdatedAt: m.updatedAt, calendarVersion });
  }
  async getOrphanRetirementCandidate(profile, taskId, eventId) {
    return this.orphanCandidates.get(`${profile}:${taskId}:${eventId}`);
  }
  async clearOrphanRetirementCandidate(profile, taskId, eventId) {
    this.orphanCandidates.delete(`${profile}:${taskId}:${eventId}`);
  }
  async retireConfirmedOrphanStandaloneMapping(m, firstAbsentAt, calendarVersion) {
    this.orphanRetirement = { mapping: m, firstAbsentAt, calendarVersion };
    this.mapping = undefined;
    return true;
  }
  async retireVerifiedCompletedStandaloneMapping(mapping, completedAt, baselineUpdatedAt) {
    this.retirement = { mapping, completedAt, baselineUpdatedAt };
    const retired = this.retirementResult ?? true;
    if (retired && this.mapping?.taskId === mapping.taskId) this.mapping = undefined;
    if (retired) this.operations.push(`retire-completed:${mapping.taskId}`);
    return retired;
  }
  async retireVerifiedCompletedOccurrenceMapping(mapping, completedAt, reservationToken) {
    this.occurrenceRetirement={mapping,completedAt,reservationToken};
    const retired=this.occurrenceRetirementResult??true;
    if(retired)this.mapping=undefined;
    this.operations.push(`retire-occurrence:${mapping.eventId}`);
    return retired;
  }
  async readCompletedSeriesRetirementEvidence() { return this.seriesEvidence; }
  async retireVerifiedCompletedSeriesMapping(input) {
    this.seriesRetirement = input;
    const retired = this.retirementResult ?? true;
    if (retired && this.mapping?.taskId === input.mapping.taskId) this.mapping = undefined;
    return retired;
  }
  async putCompletedCalendarProjection(projection) {
    this.completedProjections.set(`${projection.profile}:${projection.eventId}`, projection);
    this.completedPair ||= { event: { ...projection }, task: { ...projection } };
    this.operations.push(`completed:${projection.eventId}`);
  }
  async recordMutation(profile) { this.operations.push(`mutation:${profile}`); }
  async audit(profile, action, detail) { this.audits.push({ profile, action, detail }); }
}

// Opt in to the production fresh-terminal path with a state double that
// actually grants a reservation only for exact, non-reopened proof.
function enableFreshStandaloneFence(state, onReserve) {
  state.mutationAllowed = async () => true;
  let held = false;
  state.beginMappingRetirement = async (mapping, intent) => {
    assert.equal(intent.kind, "completed");
    assert.equal(intent.freshTerminal, true);
    const rows = [state.completedPair?.event, state.completedPair?.task].filter(Boolean);
    if (held || !rows.length || rows.some(row => row.profile !== mapping.profile
      || row.taskId !== mapping.taskId || row.eventId !== mapping.eventId || row.reopenedAt)) return undefined;
    held = true;
    onReserve?.();
    return "fresh-test-lease";
  };
  state.endMappingRetirement = async (taskId, token) => {
    assert.equal(token, "fresh-test-lease");
    assert.equal(held, true);
    held = false;
  };
  const retire = state.retireVerifiedCompletedStandaloneMapping.bind(state);
  state.retireVerifiedCompletedStandaloneMapping = async (mapping, completedAt, baselineUpdatedAt, token, fresh) => {
    assert.equal(held, true);
    assert.equal(token, "fresh-test-lease");
    assert.equal(fresh, true);
    return retire(mapping, completedAt, baselineUpdatedAt);
  };
}

class FakeStore {
  constructor(mapping, savedBaseline) {
    this.mappings = mapping ? [mapping] : [];
    this.baselines = new Map(savedBaseline ? [[`home:${mapping.taskId}`, savedBaseline]] : []);
    this.putBaselineCalls = 0;
  }
  async listMappings(profile) { return this.mappings.filter((mapping) => mapping.profile === profile); }
  async getBaseline(profile, taskId) { return this.baselines.get(`${profile}:${taskId}`); }
  async putBaseline(profile, taskId, todoistTask, calendarEvent) {
    this.putBaselineCalls += 1;
    this.baselines.set(`${profile}:${taskId}`, baseline(todoistTask, calendarEvent));
  }
  async deleteBaseline(profile, taskId) { this.baselines.delete(`${profile}:${taskId}`); }
}

function fakeClients({ listedTasks, taskById, calendarEvents, calendarInventory, upsertTaskError, projectComment, syncChanges }) {
  const todoistUpdates = [];
  const calendarUpdates = [];
  const calendarDeletes = [];
  const todoistDeletes = [];
  const comments = [];
  const commentDeletes = [];
  const factoryCalls = [];

  return {
    metrics: { todoistUpdates, calendarUpdates, calendarDeletes, todoistDeletes, comments, commentDeletes, factoryCalls },
    factory: async (profile) => {
      factoryCalls.push(profile);
      return {
        todoist: {
          async listTasks() { return listedTasks; },
          ...(syncChanges ? { async readTodoistItemChanges() {
            throw new Error("ordinary reconciliation must not read Todoist completion deltas");
          } } : {}),
          async getTask(taskId) {
            const value = taskById.get(taskId);
            if (value) return value;
            const error = new Error("not found");
            error.status = 404;
            throw error;
          },
          async upsertTask(next, existingId) {
            if (upsertTaskError) throw upsertTaskError;
            todoistUpdates.push({ next, existingId });
            const previous = taskById.get(existingId) || { id: existingId, project_id: HOME };
            const updated = { ...previous, ...next, id: existingId, project_id: previous.project_id || HOME };
            taskById.set(existingId, updated);
            return updated;
          },
          async deleteTask(taskId) { todoistDeletes.push(taskId); taskById.delete(taskId); },
          async findComment() { return undefined; },
          ...(projectComment ? { async listProjectComments(projectId) {
            return projectComment.project_id===projectId && !projectComment.is_deleted
              ? [structuredClone(projectComment)] : [];
          } } : {}),
          async upsertComment(taskId, content, existingId) {
            comments.push({ taskId, content, existingId });
            return { id: existingId || "comment-1" };
          },
          async getComment(id) {
            if (projectComment && projectComment.id === id) return structuredClone(projectComment);
            throw Object.assign(new Error("not found"), { status: 404 });
          },
          async deleteComment(id) {
            commentDeletes.push(id);
            if (projectComment?.id === id) projectComment.is_deleted = true;
          },
        },
        calendar: {
          async getEvent(eventId) {
            const value = calendarEvents.get(eventId);
            if (value) return value;
            const error = new Error("not found");
            error.status = 404;
            throw error;
          },
          async findByTodoistTaskId(taskId) {
            return [...calendarEvents.values()].find((value) => value.extendedProperties?.shared?.taskId === taskId);
          },
          async upsertEvent(next, existingId) {
            const id = existingId || `created-${calendarUpdates.length + 1}`;
            const stored = { ...next, id, status: "confirmed", htmlLink: `https://calendar/${id}` };
            calendarUpdates.push({ next, existingId, stored });
            calendarEvents.set(id, stored);
            return stored;
          },
          async deleteEvent(eventId) { calendarDeletes.push(eventId); calendarEvents.delete(eventId); },
          async listInstancesInWindow(masterId) {
            return [...calendarEvents.values()].filter(value => value.recurringEventId === masterId);
          },
          ...(calendarInventory ? { async listDelta() { return { items: calendarInventory, nextSyncToken: "snapshot-token" }; } } : {}),
        },
      };
    },
  };
}

function mapping() {
  return {
    profile: "home",
    projectId: HOME,
    eventId: "event-1",
    taskId: "task-1",
    commentId: "comment-1",
    updatedAt: "2026-09-03T19:00:00Z",
  };
}

function makeReconciler({ state, store, clients, repairs = [], reconcileRecurrence }) {
  return new SnapshotReconciler(
    state,
    clients.factory,
    store,
    async (delivery) => { repairs.push(JSON.parse(delivery.body)); },
    reconcileRecurrence || (async () => {}),
  );
}

test("ambiguous exact Calendar candidates are reported as unverified without blocking the reconciliation", async () => {
  const source = task({ id: "ambiguous-source", content: "Shared appointment", description: "Same details",
    due: { date: "2099-04-15" } });
  const candidate = (id) => event({ id, summary: source.content, description: source.description,
    start: { date: source.due.date }, end: { date: "2099-04-16" }, extendedProperties: undefined });
  const candidates = [candidate("calendar-candidate-a"), candidate("calendar-candidate-b")];
  const state = new FakeState();
  const clients = fakeClients({ listedTasks: [source], taskById: new Map([[source.id, source]]),
    calendarEvents: new Map(candidates.map(value => [value.id, value])), calendarInventory: candidates });
  const result = await makeReconciler({ state, clients }).reconcile("home");

  assert.equal(result.counts.unverified, 1);
  assert.equal(result.counts.conflict, 0);
  assert.equal(result.counts.blocked, 0);
  assert.equal(result.counts.created, 0);
  assert.equal(clients.metrics.calendarUpdates.length, 0);
  assert.equal(clients.metrics.comments.length, 0);
  assert.ok(state.audits.some(entry => entry.action === "todoist_snapshot_reconcile_unmapped_ambiguous"));
});

test("ordinary snapshot reconciliation retires a deleted one-off task's exact Calendar occurrence", async () => {
  const due = "2027-01-05";
  const master = event({ id: "master-1", iCalUID: "series-1", start: { date: "2025-01-05" },
    recurrence: ["RRULE:FREQ=YEARLY;WKST=TU;UNTIL=20280104"] });
  const occurrence = event({ id: "instance-1", recurringEventId: master.id, status: "confirmed",
    originalStartTime: { date: due }, start: { date: due }, extendedProperties: { shared: { taskId: "task-1" } } });
  const oneOff = task({ due: { date: due, is_recurring: false } });
  const independentTask = task({ id: "assigned-task-1", content: "Independent assigned task",
    due: { date: "2027-01-09" } });
  const independentEvent = event({ id: "standalone-event-1", summary: independentTask.content,
    start: { date: "2027-01-09" }, end: { date: "2027-01-10" },
    extendedProperties: { shared: { taskId: independentTask.id } } });
  const m = { ...mapping(), eventId: master.id, masterEventId: master.id, seriesId: "series-1",
    syncedDue: due, syncBaseline: providerSyncBaseline(oneOff, occurrence, master) };
  const state = new FakeState(m);
  state.mutationAllowed = async () => true;
  state.purgeDeletedPairWithOutcome = async () => ({ ok: true });
  const events = new Map([[master.id, master], [occurrence.id, occurrence],
    [independentEvent.id, independentEvent]]);
  const clients = fakeClients({ listedTasks: [independentTask],
    taskById: new Map([[independentTask.id, independentTask]]), calendarEvents: events });
  const store = new FakeStore(m);
  store.mappings.push({ ...mapping(), taskId: independentTask.id, eventId: independentEvent.id,
    projectId: HOME, syncBaseline: providerSyncBaseline(independentTask, independentEvent) });
  const result = await makeReconciler({ state, store, clients }).reconcile("home");
  assert.equal(result.counts.deleted_retired, 1);
  assert.equal(events.has(master.id), true);
  assert.equal(events.has(occurrence.id), false);
  assert.deepEqual(events.get(independentEvent.id), independentEvent);
  assert.deepEqual(clients.metrics.calendarDeletes, [occurrence.id]);
  assert.deepEqual(clients.metrics.calendarUpdates, []);
  assert.deepEqual(clients.metrics.todoistUpdates, []);
  assert.deepEqual(clients.metrics.todoistDeletes, []);
  assert.equal(store.baselines.has(`home:${m.taskId}`), false);
});

test("runtime snapshot mapping lookups never consult DynamoDB correlation rows", async () => {
  let legacyReads = 0;
  const state = {
    async getMappingByTask() { legacyReads++; throw new Error("legacy task mapping read"); },
    async getMappingByEvent() { legacyReads++; throw new Error("legacy event mapping read"); },
    async listMappings() { legacyReads++; throw new Error("legacy mapping scan"); },
  };
  const todoist = Object.assign(new Todoist("test-token"), {
    async listProjectComments() { return []; },
  });
  const reconciler = new SnapshotReconciler(state, async () => ({ todoist, calendar: {} }));

  assert.equal(await reconciler.providerMappingByTask("home", "legacy-task", todoist), undefined);
  assert.equal(await reconciler.providerMappingByEvent("home", "legacy-event", todoist), undefined);
  assert.equal(await reconciler.providerMappingByTaskAnyProfile("legacy-task"), undefined);
  assert.deepEqual(await reconciler.providerMappings("home", todoist), []);
  assert.equal(legacyReads, 0);
});

test("establishes a baseline only when existing Todoist and Calendar state already agree", async () => {
  const m = mapping();
  const t = task();
  const e = event();
  const state = new FakeState(m);
  const store = new FakeStore(m);
  const clients = fakeClients({ listedTasks: [t], taskById: new Map([[t.id, t]]), calendarEvents: new Map([[e.id, e]]) });
  await makeReconciler({ state, store, clients }).reconcile("home");
  assert.deepEqual(store.baselines.get(`home:${t.id}`).todoist, canonicalTodoist(t));
  assert.deepEqual(store.baselines.get(`home:${t.id}`).calendar, canonicalCalendar(e));
  assert.equal(clients.metrics.todoistUpdates.length, 0);
  assert.equal(clients.metrics.calendarUpdates.length, 0);
  assert.equal(clients.metrics.factoryCalls.filter((profile) => profile === "home").length, 1,
    "one fresh Todoist comment cache is shared across this reconciliation snapshot");
});

test("ordinary snapshot phase reloads a legacy occurrence mapping promoted earlier in the same generation", async () => {
  const recurringTask = task({ due: { date: "2027-09-02", string: "every year", is_recurring: true } });
  const master = event({ id: "annual-master", etag: "master-v1", iCalUID: "annual-series",
    start: { date: "2020-09-02" }, recurrence: ["RRULE:FREQ=YEARLY"],
    extendedProperties: { shared: { taskId: recurringTask.id, syncTaskId: recurringTask.id,
      syncProfile: "home", syncCalendarId: profiles.home.calendarId, todoistPhaseBVersion: "1" } } });
  const occurrence = event({ id: "annual-master_20270902", etag: "occurrence-v1", recurringEventId: master.id,
    start: { date: "2027-09-02" }, originalStartTime: { date: "2027-09-02" },
    extendedProperties: { shared: { taskId: recurringTask.id } } });
  const legacy = { profile: "home", projectId: HOME, calendarId: profiles.home.calendarId,
    taskId: recurringTask.id, eventId: occurrence.id, projectCommentId: "mapping-comment",
    mappingRevision: 16, updatedAt: "2026-12-15T23:00:00Z" };
  const projectComment = { id: legacy.projectCommentId, project_id: HOME,
    content: serializeMappingComment(legacy, HOME) };
  let commentWrites = 0;
  const todoist = {
    async listTasks() { return [recurringTask]; },
    async getTask(id) { assert.equal(id, recurringTask.id); return structuredClone(recurringTask); },
    async listProjectComments(projectId) { assert.equal(projectId, HOME); return [structuredClone(projectComment)]; },
    async getComment(id) { assert.equal(id, projectComment.id); return structuredClone(projectComment); },
    async updateComment(id, content) { assert.equal(id, projectComment.id); commentWrites++; projectComment.content = content; return structuredClone(projectComment); },
    async upsertProjectComment(projectId, content, id) { assert.equal(projectId, HOME); assert.equal(id, projectComment.id); commentWrites++; projectComment.content = content; return structuredClone(projectComment); },
    async upsertTask() { throw new Error("stale occurrence mapping must not mutate Todoist"); },
  };
  const calendar = {
    async getEvent(id) {
      if (id === master.id) return structuredClone(master);
      if (id === occurrence.id) return structuredClone(occurrence);
      throw Object.assign(new Error("not found"), { status: 404 });
    },
    async upsertEvent() { throw new Error("same-generation stale mapping must not update Calendar"); },
  };
  const state = new FakeState(legacy);
  state.mutationAllowed = async () => true;
  const clients = async () => ({ todoist, calendar });
  const reconciler = new SnapshotReconciler(state, clients, new FakeStore(legacy), async () => {}, async () => {
    const promoted = { ...legacy, eventId: master.id, masterEventId: master.id, seriesId: recurringTask.id,
      mappingRevision: 17, updatedAt: "2026-12-16T08:00:00Z",
      todoistPhaseBVersion: 1, syncBaseline: providerSyncBaseline(recurringTask, occurrence, master) };
    projectComment.content = serializeMappingComment(promoted, HOME);
    commentWrites++;
    return { total: 1, converged: 0, repaired: 1, unsupported: 0, excluded: 0,
      blocked: 0, stale: 0, unverified: 0 };
  });
  const result = await reconciler.reconcile("home");
  const finalMapping = JSON.parse(projectComment.content.split("\n")[1]);
  assert.equal(finalMapping.eventId, master.id);
  assert.equal(finalMapping.masterEventId, master.id);
  assert.equal(finalMapping.seriesId, recurringTask.id);
  assert.equal(finalMapping.mappingRevision, 17, "the promoted revision remains authoritative after ordinary reconciliation");
  assert.equal(commentWrites, 1, "only the promotion writes the provider comment");
  assert.equal(result.counts.noop, 1, "the ordinary phase sees the canonical series mapping");
});

test("a missing baseline repairs an exact live pair using Calendar's documented tie-break", async () => {
  const m = mapping();
  const t = task({ content: "Older Todoist title" });
  const e = event({ summary: "Current Calendar title" });
  const state = new FakeState(m);
  const store = new FakeStore(m);
  const clients = fakeClients({ listedTasks: [t], taskById: new Map([[t.id, t]]), calendarEvents: new Map([[e.id, e]]) });

  const result = await makeReconciler({ state, store, clients }).reconcile("home");

  assert.equal(result.counts.calendar_to_todoist, 1);
  assert.equal(clients.metrics.todoistUpdates.length, 1);
  assert.equal(clients.metrics.todoistUpdates[0].next.content, e.summary);
  assert.equal(clients.metrics.calendarUpdates.length, 0);
  assert.equal(store.baselines.has(`home:${t.id}`), true);
  assert.equal(state.audits.some(audit => audit.action === "todoist_snapshot_reconcile_baseline_missing_repaired_from_live_pair"), true);
});

test("a missing baseline retains an exact Calendar projection when Todoist reports completion", async () => {
  const m = mapping();
  const completed = task({ is_completed: true, completed_at: new Date(Date.now() - 60_000).toISOString() });
  const e = event();
  const state = new FakeState(m);
  const clients = fakeClients({ listedTasks: [completed], taskById: new Map([[completed.id, completed]]), calendarEvents: new Map([[e.id, e]]) });

  const result = await makeReconciler({ state, store: new FakeStore(m), clients }).reconcile("home");

  assert.equal(result.counts.completed_retained, 1);
  assert.equal(state.completedProjections.get(`home:${e.id}`).completedAt, completed.completed_at);
  assert.deepEqual(clients.metrics.calendarDeletes, []);
  assert.deepEqual(clients.metrics.todoistDeletes, []);
  assert.equal(state.mapping.eventId, e.id);
});

test("v1 checked completion reaches reconciliation through the real exact-read adapter", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const m = mapping();
  const completedAt = new Date(Date.now() - 60_000).toISOString();
  const raw = task({ checked: true, completed_at: completedAt, is_deleted: false });
  const e = event();
  globalThis.fetch = async url => {
    assert.equal(url, "https://api.todoist.com/api/v1/tasks/task-1");
    return Response.json(raw);
  };
  const state = new FakeState(m);
  const clients = fakeClients({ listedTasks: [], taskById: new Map(), calendarEvents: new Map([[e.id, e]]) });
  const pair = await clients.factory("home");
  pair.todoist = new Todoist("v1-reconciliation-test");
  const reconciler = makeReconciler({ state, store: new FakeStore(m), clients });
  assert.equal(await reconciler.reconcileMapping("home", m, undefined, pair), "completed_retained");
  assert.equal(state.completedProjections.get(`home:${e.id}`).completedAt, completedAt);
  assert.deepEqual(clients.metrics.calendarDeletes, []);
});

test("v1 unchecked task with null completed_at invalidates the exact retained proof before grace return", async () => {
  const m = { ...mapping(), projectCommentId: "comment-1", mappingRevision: 3 };
  const completedAt = new Date(Date.now() - 60_000).toISOString();
  const raw = task({ checked: false, is_completed: false, completed_at: null, is_deleted: false });
  const e = event();
  const state = new FakeState(m);
  state.completedPair = { event: { profile: "home", taskId: m.taskId, eventId: m.eventId, completedAt },
    task: { profile: "home", taskId: m.taskId, eventId: m.eventId, completedAt } };
  state.completedProjections.set(`home:${m.eventId}`, state.completedPair.event);
  const clients = fakeClients({ listedTasks: [], taskById: new Map([[raw.id, raw]]), calendarEvents: new Map([[e.id, e]]) });
  const pair = await clients.factory("home");
  pair.todoist = { ...pair.todoist, getTask: async id => { assert.equal(id, m.taskId); return raw; } };
  const reconciler = makeReconciler({ state, store: new FakeStore(m, baseline(task(), e)), clients });
  assert.equal(await reconciler.reconcileMapping("home", m, undefined, pair), "noop");
  assert.equal(state.completedPair.event.reopenedAt, raw.updated_at);
  assert.equal(state.completedPair.task.reopenedAt, raw.updated_at);
  assert.deepEqual(clients.metrics.calendarDeletes, []);
  assert.deepEqual(clients.metrics.todoistDeletes, []);
});

test("a fresh exact completed standalone pair retires its mapping after seven full days", async () => {
  const completedAt = new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString();
  const m = { ...mapping(), projectCommentId: "comment-1", mappingRevision: 3 };
  const completed = task({ is_completed: true, completed_at: completedAt });
  const e = event({ etag: "stable-event-version" });
  const comment = { id: "comment-1", project_id: HOME, content: serializeMappingComment(m, HOME) };
  const state = new FakeState(m);
  enableFreshStandaloneFence(state);
  const store = new FakeStore(m, baseline(task(), e));
  const clients = fakeClients({ listedTasks: [completed], taskById: new Map([[completed.id, completed]]),
    calendarEvents: new Map([[e.id, e]]), projectComment: comment });

  const result = await makeReconciler({ state, store, clients }).reconcile("home");

  assert.equal(result.counts.completed_retired, 1, JSON.stringify({ counts: result.counts, audits: state.audits }));
  assert.equal(state.mapping, undefined);
  assert.equal(state.retirement.completedAt, completedAt);
  assert.equal(state.retirement.baselineUpdatedAt, undefined, "fresh terminal evidence supersedes legacy baseline chronology");
  assert.deepEqual(clients.metrics.commentDeletes, ["comment-1"]);
  assert.deepEqual(clients.metrics.calendarDeletes, []);
  assert.deepEqual(clients.metrics.todoistDeletes, []);
});

test("a stable series-only mapping for a completed last occurrence retires after seven days", async () => {
  const completedAt = new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString();
  const taskId = "terminal-recurring-task";
  const masterId = "terminal-recurring-master";
  const seriesId = "terminal-recurring-series";
  const mappingValue = { profile: "home", projectId: HOME, calendarId: profiles.home.calendarId,
    taskId, eventId: masterId, masterEventId: masterId, seriesId,
    projectCommentId: "terminal-series-comment", mappingRevision: 4,
    updatedAt: "2026-12-01T00:00:00.000Z" };
  const taskValue = task({ id: taskId, is_completed: true, is_deleted: false, completed_at: completedAt,
    due: { date: "2020-01-03", string: "every day", is_recurring: true } });
  const master = { id: masterId, iCalUID: seriesId, etag: "terminal-master-etag", status: "confirmed",
    start: { date: "2020-01-01" }, end: { date: "2020-01-02" }, recurrence: ["RRULE:FREQ=DAILY;COUNT=3"],
    extendedProperties: { shared: { taskId, syncTaskId: taskId, syncProfile: "home",
      syncCalendarId: profiles.home.calendarId, syncEventId: masterId,
      syncMasterEventId: masterId, syncSeriesId: seriesId, syncSchemaVersion: "2" } } };
  const instances = ["2020-01-01", "2020-01-02", "2020-01-03"].map((date, index) => ({
    id: `${masterId}_${date.replaceAll("-", "")}`, etag: `terminal-occurrence-${index}`,
    status: "confirmed", recurringEventId: masterId, originalStartTime: { date },
    start: { date }, end: { date: new Date(Date.parse(`${date}T00:00:00Z`) + 86400000).toISOString().slice(0, 10) },
  }));
  const comment = { id: mappingValue.projectCommentId, project_id: HOME,
    content: serializeMappingComment(mappingValue, HOME) };
  const state = new FakeState(mappingValue);
  state.mutationAllowed = async () => true;
  state.beginMappingRetirement = async () => "terminal-series-lease";
  state.endMappingRetirement = async (_taskId, token) => assert.equal(token, "terminal-series-lease");
  const calendarEvents = new Map([[masterId, structuredClone(master)]]);
  const clients = fakeClients({ listedTasks: [taskValue], taskById: new Map([[taskId, structuredClone(taskValue)]]),
    calendarEvents, projectComment: comment });
  const factory = clients.factory;
  clients.factory = async profile => {
    const pair = await factory(profile);
    pair.calendar.getTimeZone = async () => "Europe/London";
    pair.calendar.listEventInstances = async id => {
      assert.equal(id, masterId);
      return structuredClone(instances);
    };
    pair.calendar.listLinkedEventsByTodoistTaskId = async id => id === taskId
      ? [...calendarEvents.values()].filter(item => item.extendedProperties?.shared?.taskId === id)
        .map(item => structuredClone(item)) : [];
    pair.calendar.updateSharedEventPropertiesIfUnchanged = async (id, etag, changes) => {
      const current = calendarEvents.get(id);
      assert.equal(current.etag, etag);
      const shared = { ...(current.extendedProperties?.shared || {}) };
      for (const [key, value] of Object.entries(changes)) {
        if (value === null) delete shared[key]; else shared[key] = value;
      }
      const updated = { ...current, etag: `${etag}-cleared`, extendedProperties: { ...current.extendedProperties, shared } };
      calendarEvents.set(id, updated);
      return structuredClone(updated);
    };
    return pair;
  };

  const result = await makeReconciler({ state, store: new FakeStore(mappingValue), clients }).reconcile("home");

  assert.equal(result.counts.completed_retired, 1, JSON.stringify({ counts: result.counts, audits: state.audits }));
  assert.deepEqual(clients.metrics.commentDeletes, [mappingValue.projectCommentId]);
  assert.deepEqual(clients.metrics.calendarDeletes, []);
  assert.deepEqual(clients.metrics.todoistDeletes, []);
  assert.equal(calendarEvents.get(masterId).recurrence[0], "RRULE:FREQ=DAILY;COUNT=3");
  assert.equal(calendarEvents.get(masterId).extendedProperties.shared.taskId, undefined);
  assert.equal(state.occurrenceRetirement.mapping.eventId, masterId);
  assert.equal(state.occurrenceRetirement.mapping.originalStart, "2020-01-03");
});

test("retirement reservation loss prevents project-comment deletion", async () => {
  const completedAt = new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString();
  const m = { ...mapping(), projectCommentId: "comment-1", mappingRevision: 3 };
  const completed = task({ is_completed: true, completed_at: completedAt });
  const e = event({ etag: "stable-event-version" });
  const comment = { id: "comment-1", project_id: HOME, content: serializeMappingComment(m, HOME) };
  const state = new FakeState(m);
  enableFreshStandaloneFence(state);
  state.beginMappingRetirement = async () => undefined;
  const clients = fakeClients({ listedTasks: [completed], taskById: new Map([[completed.id, completed]]),
    calendarEvents: new Map([[e.id, e]]), projectComment: comment });
  const result = await makeReconciler({ state, store: new FakeStore(m, baseline(task(), e)), clients }).reconcile("home");
  assert.equal(result.counts.blocked, 1);
  assert.deepEqual(clients.metrics.commentDeletes, []);
  assert.deepEqual(clients.metrics.calendarDeletes, []);
  assert.deepEqual(clients.metrics.todoistDeletes, []);
});

test("a conflicting surviving completion marker prevents comment and mapping retirement", async () => {
  const completedAt = new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString();
  const m = { ...mapping(), projectCommentId: "comment-1", mappingRevision: 3 };
  const completed = task({ is_completed: true, completed_at: completedAt });
  const e = event({ etag: "stable-event-version" });
  const comment = { id: "comment-1", project_id: HOME, content: serializeMappingComment(m, HOME) };
  const state = new FakeState(m);
  enableFreshStandaloneFence(state);
  state.completedPair = { event: { profile: "home", taskId: "different-task", eventId: m.eventId, completedAt } };
  const clients = fakeClients({ listedTasks: [completed], taskById: new Map([[completed.id, completed]]),
    calendarEvents: new Map([[e.id, e]]), projectComment: comment });

  const result = await makeReconciler({ state, store: new FakeStore(m), clients }).reconcile("home");

  assert.equal(result.counts.blocked, 1);
  assert.equal(state.mapping.taskId, m.taskId);
  assert.deepEqual(clients.metrics.commentDeletes, []);
});

test("retirement preserves the project comment when state CAS loses a race, then retries", async () => {
  const completedAt = new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString();
  const m = { ...mapping(), projectCommentId: "comment-1", mappingRevision: 3 };
  const completed = task({ is_completed: true, completed_at: completedAt });
  const e = event({ etag: "stable-event-version" });
  const comment = { id: "comment-1", project_id: HOME, content: serializeMappingComment(m, HOME) };
  const state = new FakeState(m);
  enableFreshStandaloneFence(state);
  state.retirementResult = false;
  const store = new FakeStore(m, baseline(task(), e));
  const clients = fakeClients({ listedTasks: [completed], taskById: new Map([[completed.id, completed]]),
    calendarEvents: new Map([[e.id, e]]), projectComment: comment });

  const first = await makeReconciler({ state, store, clients }).reconcile("home");
  assert.equal(first.counts.blocked, 1);
  assert.equal(state.mapping.taskId, m.taskId, "the original mapping remains discoverable");
  assert.equal(Boolean(comment.is_deleted), false);
  assert.deepEqual(clients.metrics.commentDeletes, [], "a failed CAS must not delete the project comment");

  state.retirementResult = true;
  const second = await makeReconciler({ state, store, clients }).reconcile("home");
  assert.equal(second.counts.completed_retired, 1);
  assert.equal(state.mapping, undefined);
  assert.deepEqual(clients.metrics.commentDeletes, ["comment-1"], "successful retry deletes the exact project comment once");
});

test("retire a completed one-off mapping from one verified historical Calendar occurrence", async () => {
  const completedAt=new Date(Date.now()-10*24*60*60_000).toISOString();
  const masterId="calendar-master";
  const originalStart="2026-10-01T09:00:00Z";
  const m={...mapping(),eventId:"calendar-occurrence",projectCommentId:"occurrence-comment",mappingRevision:3,
    calendarId:profiles.home.calendarId,seriesId:"calendar-series-ical",masterEventId:masterId,originalStart};
  const done=task({is_completed:true,completed_at:completedAt,due:{date:"2026-10-01",is_recurring:false}});
  const occurrence={...event({id:m.eventId,etag:"occ-v1",recurringEventId:masterId,
    originalStartTime:{dateTime:originalStart},extendedProperties:{shared:{taskId:m.taskId,
      syncProfile:"home",syncCalendarId:profiles.home.calendarId}}})};
  const master={id:masterId,status:"confirmed",etag:"master-v1",iCalUID:m.seriesId,
    recurrence:["RRULE:FREQ=WEEKLY"],extendedProperties:{shared:{taskId:"active-series-task",
      syncProfile:"home",syncCalendarId:profiles.home.calendarId}}};
  const state=new FakeState(m);
  state.mutationAllowed=async()=>true;
  const store=new FakeStore(m);
  const comment={id:m.projectCommentId,project_id:HOME,content:serializeMappingComment(m,HOME)};
  const calendarEvents=new Map([[occurrence.id,occurrence],[master.id,master]]);
  const active=task({id:"active-series-task",is_completed:false,completed_at:null,
    due:{date:"2026-12-31",is_recurring:true}});
  const taskById=new Map([[done.id,done],[active.id,active]]);
  const clients=fakeClients({listedTasks:[done],taskById,calendarEvents,projectComment:comment});
  const originalFactory=clients.factory;
  clients.factory=async profile=>{
    const pair=await originalFactory(profile),getTask=pair.todoist.getTask;
    pair.todoist.getTask=async id=>{
      if(id===done.id)throw Object.assign(new Error("completed tasks are absent from active-only GET"),{status:404});
      return getTask(id);
    };
    pair.todoist.findCompletedTaskById=async(id,recordedCompletedAt)=>{
      assert.equal(id,done.id);assert.equal(recordedCompletedAt,completedAt);return done;
    };
    return pair;
  };
  const result=await makeReconciler({state,store,clients,reconcileRecurrence:async()=>({total:0,converged:0,repaired:0,
    unsupported:0,excluded:0,blocked:0,stale:0,unverified:0})}).reconcile("home");
  assert.equal(result.counts.completed_retired,1,JSON.stringify({counts:result.counts,audits:state.audits}));
  assert.equal(state.occurrenceRetirement.mapping.eventId,m.eventId);
  assert.equal(state.completedProjections.get(`home:${m.eventId}`).masterEventId,masterId);
  assert.deepEqual(clients.metrics.commentDeletes,[m.projectCommentId]);
  assert.deepEqual(clients.metrics.calendarUpdates,[]);
  assert.deepEqual(clients.metrics.calendarDeletes,[]);
  assert.deepEqual(clients.metrics.todoistDeletes,[]);
  assert.equal(calendarEvents.get(masterId),master,"active series master is preserved by identity");
});

test("a newer legacy baseline does not block provider-verified historical-occurrence cleanup",async()=>{
  const completedAt=new Date(Date.now()-10*24*60*60_000).toISOString();
  const masterId="calendar-master",originalStart="2026-10-01T09:00:00Z";
  const m={...mapping(),eventId:"calendar-occurrence",projectCommentId:"occurrence-comment",mappingRevision:3,
    calendarId:profiles.home.calendarId,seriesId:"calendar-series-ical",masterEventId:masterId,originalStart};
  const done=task({is_completed:true,completed_at:completedAt,due:{date:"2026-10-01",is_recurring:false}});
  const occurrence=event({id:m.eventId,etag:"occ-v1",recurringEventId:masterId,
    originalStartTime:{dateTime:originalStart},extendedProperties:{shared:{taskId:m.taskId,
      syncProfile:"home",syncCalendarId:profiles.home.calendarId}}});
  const master={id:masterId,status:"confirmed",etag:"master-v1",iCalUID:m.seriesId,
    recurrence:["RRULE:FREQ=WEEKLY"],extendedProperties:{shared:{taskId:"active-series-task",
      syncProfile:"home",syncCalendarId:profiles.home.calendarId}}};
  const active=task({id:"active-series-task",is_completed:false,completed_at:null,
    due:{date:"2026-12-31",is_recurring:true}});
  const state=new FakeState(m);state.mutationAllowed=async()=>true;
  state.completedOccurrenceRetirementBaselineStatus=async()=>{
    throw new Error("historical occurrence cleanup must not consult a legacy baseline");
  };
  const comment={id:m.projectCommentId,project_id:HOME,content:serializeMappingComment(m,HOME)};
  const clients=fakeClients({listedTasks:[],taskById:new Map([[done.id,done],[active.id,active]]),
    calendarEvents:new Map([[occurrence.id,occurrence],[master.id,master]]),projectComment:comment});
  const result=await makeReconciler({state,store:new FakeStore(m),clients,
    reconcileRecurrence:async()=>({total:0,converged:0,repaired:0,unsupported:0,excluded:0,blocked:0,stale:0,unverified:0})
  }).reconcile("home");
  assert.equal(result.counts.completed_retired,1);
  assert.deepEqual(clients.metrics.commentDeletes,[m.projectCommentId]);
  assert.equal(state.mapping,undefined);
  assert.deepEqual(clients.metrics.calendarUpdates,[]);
  assert.deepEqual(clients.metrics.calendarDeletes,[]);
});

test("occurrence retirement resumes idempotently after project-comment deletion wins the race",async()=>{
  const completedAt=new Date(Date.now()-10*24*60*60_000).toISOString();
  const masterId="calendar-master";
  const originalStart="2026-10-01T09:00:00Z";
  const m={...mapping(),eventId:"calendar-occurrence",projectCommentId:"occurrence-comment",mappingRevision:3,
    calendarId:profiles.home.calendarId,seriesId:"calendar-series-ical",masterEventId:masterId,originalStart};
  const done=task({is_completed:true,completed_at:completedAt,due:{date:"2026-10-01",is_recurring:false}});
  const occurrence=event({id:m.eventId,etag:"occ-v1",recurringEventId:masterId,
    originalStartTime:{dateTime:originalStart},extendedProperties:{shared:{taskId:m.taskId,
      syncProfile:"home",syncCalendarId:profiles.home.calendarId}}});
  const master={id:masterId,status:"confirmed",etag:"master-v1",iCalUID:m.seriesId,
    recurrence:["RRULE:FREQ=WEEKLY"],extendedProperties:{shared:{taskId:"active-series-task",
      syncProfile:"home",syncCalendarId:profiles.home.calendarId}}};
  const active=task({id:"active-series-task",is_completed:false,completed_at:null,
    due:{date:"2026-12-31",is_recurring:true}});
  const state=new FakeState(m);state.mutationAllowed=async()=>true;state.occurrenceRetirementResult=false;
  const store=new FakeStore(m);
  const comment={id:m.projectCommentId,project_id:HOME,content:serializeMappingComment(m,HOME)};
  const calendarEvents=new Map([[occurrence.id,occurrence],[master.id,master]]);
  const clients=fakeClients({listedTasks:[],taskById:new Map([[done.id,done],[active.id,active]]),calendarEvents,projectComment:comment});
  const reconcileRecurrence=async()=>({total:0,converged:0,repaired:0,unsupported:0,excluded:0,blocked:0,stale:0,unverified:0});
  const reconciler=makeReconciler({state,store,clients,reconcileRecurrence});
  assert.equal((await reconciler.reconcile("home")).counts.blocked,1);
  assert.deepEqual(clients.metrics.commentDeletes,[m.projectCommentId]);
  assert.equal(state.mapping?.eventId,m.eventId,"the first transaction race leaves the legacy mapping retryable");
  state.occurrenceRetirementResult=true;
  assert.equal((await reconciler.reconcile("home")).counts.completed_retired,1);
  assert.equal(state.mapping,undefined);
  assert.deepEqual(clients.metrics.commentDeletes,[m.projectCommentId],"retry is idempotent after exact comment deletion");
  assert.deepEqual(clients.metrics.calendarDeletes,[]);
  assert.deepEqual(clients.metrics.calendarUpdates,[]);
});

test("a changed Calendar occurrence version defers occurrence retirement",async()=>{
  const completedAt=new Date(Date.now()-10*24*60*60_000).toISOString();
  const masterId="calendar-master",originalStart="2026-10-01T09:00:00Z";
  const m={...mapping(),eventId:"calendar-occurrence",projectCommentId:"occurrence-comment",mappingRevision:3,
    calendarId:profiles.home.calendarId,seriesId:"calendar-series-ical",masterEventId:masterId,originalStart};
  const done=task({is_completed:true,completed_at:completedAt,due:{date:"2026-10-01",is_recurring:false}});
  const occurrence=event({id:m.eventId,etag:"occ-v1",recurringEventId:masterId,
    originalStartTime:{dateTime:originalStart},extendedProperties:{shared:{taskId:m.taskId,
      syncProfile:"home",syncCalendarId:profiles.home.calendarId}}});
  const master={id:masterId,status:"confirmed",etag:"master-v1",iCalUID:m.seriesId,
    recurrence:["RRULE:FREQ=WEEKLY"],extendedProperties:{shared:{taskId:"active-series-task",
      syncProfile:"home",syncCalendarId:profiles.home.calendarId}}};
  const active=task({id:"active-series-task",is_completed:false,completed_at:null,
    due:{date:"2026-12-31",is_recurring:true}});
  const state=new FakeState(m);state.mutationAllowed=async()=>true;
  const store=new FakeStore(m),comment={id:m.projectCommentId,project_id:HOME,content:serializeMappingComment(m,HOME)};
  const calendarEvents=new Map([[occurrence.id,occurrence],[master.id,master]]);
  const clients=fakeClients({listedTasks:[],taskById:new Map([[done.id,done],[active.id,active]]),calendarEvents,projectComment:comment});
  const originalFactory=clients.factory;
  clients.factory=async profile=>{
    const pair=await originalFactory(profile),get=pair.calendar.getEvent;
    let occurrenceReads=0;
    pair.calendar.getEvent=async id=>{
      const current=await get(id);
      if(id===m.eventId&&++occurrenceReads>=3)return {...current,etag:"occ-v2"};
      return current;
    };
    return pair;
  };
  const result=await makeReconciler({state,store,clients,reconcileRecurrence:async()=>({total:0,converged:0,repaired:0,
    unsupported:0,excluded:0,blocked:0,stale:0,unverified:0})}).reconcile("home");
  assert.equal(result.counts.blocked,1);
  assert.equal(state.occurrenceRetirement,undefined,"a changed provider version never reaches the mapping transaction");
  assert.deepEqual(clients.metrics.commentDeletes,[m.projectCommentId]);
  assert.equal(state.completedProjections.get(`home:${m.eventId}`).eventId,m.eventId,
    "durable completion evidence remains available for an idempotent retry");
  assert.deepEqual(clients.metrics.calendarUpdates,[]);
  assert.deepEqual(clients.metrics.calendarDeletes,[]);
});

test("completed recurring mappings without terminal-series proof are preserved", async () => {
  const completedAt = new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString();
  const m = { ...mapping(), projectCommentId: "comment-1", seriesId: "finite-series", masterEventId: "event-1" };
  const completed = task({ is_completed: true, completed_at: completedAt, due: { date: "2026-09-10", is_recurring: false } });
  const e = event();
  const comment = { id: "comment-1", project_id: HOME, content: serializeMappingComment(m, HOME) };
  const state = new FakeState(m);
  const clients = fakeClients({ listedTasks: [completed], taskById: new Map([[completed.id, completed]]),
    calendarEvents: new Map([[e.id, e]]), projectComment: comment });

  const result = await makeReconciler({ state, store: new FakeStore(m), clients }).reconcile("home");

  assert.equal(result.counts.recurrence_unverified + result.counts.recurrence_blocked + result.counts.blocked > 0, true);
  assert.equal(state.mapping.taskId, m.taskId);
  assert.deepEqual(clients.metrics.commentDeletes, []);
});

async function runFiniteSeriesRetirementCase({ futureOccurrence = false, incompleteInventory = false,
  ambiguousOwner = false, concurrentChange = false, recurrenceOwner, recurrenceDiagnostics } = {}) {
  const completedAt = new Date(Date.now() - 10 * 24 * 60 * 60_000).toISOString();
  const originalStart = new Date(Date.now() - 20 * 24 * 60 * 60_000).toISOString();
  const occurrenceId = `master-1_${originalStart.replace(/[-:]/g, "").replace(".000", "")}`;
  const m = { profile: "home", projectId: HOME, calendarId: profiles.home.calendarId,
    taskId: "terminal-task", eventId: occurrenceId, projectCommentId: "terminal-comment",
    mappingRevision: 7, seriesId: "finite-series-uid", masterEventId: "master-1",
    ...(recurrenceOwner ? { recurrenceOwner } : {}),
    originalStart, updatedAt: new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString() };
  const completed = task({ id: m.taskId, is_completed: true, completed_at: completedAt,
    due: { date: originalStart.slice(0, 10), is_recurring: false } });
  const shared = { taskId: ambiguousOwner ? "other-task" : m.taskId, syncTaskId: m.taskId, syncProfile: "home",
    syncCalendarId: profiles.home.calendarId, syncSchemaVersion: "2", syncEventId: "master-1",
    syncMasterEventId: "master-1", syncSeriesId: m.seriesId };
  const until = new Date(Date.now() + (futureOccurrence ? 2 : -2) * 24 * 60 * 60_000).toISOString()
    .slice(0, 19).replace(/[-:]/g, "") + "Z";
  const master = { id: m.masterEventId, status: "confirmed", etag: "master-v1", iCalUID: m.seriesId,
    recurrence: [`RRULE:FREQ=WEEKLY;BYDAY=TH;UNTIL=${until}`],
    start: { dateTime: originalStart }, end: { dateTime: originalStart },
    extendedProperties: { shared: { ...shared } } };
  const occurrence = { id: occurrenceId, status: "confirmed", etag: "occurrence-v1", recurringEventId: master.id,
    originalStartTime: { dateTime: originalStart }, start: { dateTime: originalStart },
    end: { dateTime: originalStart }, extendedProperties: { shared: { ...shared } } };
  const comment = { id: m.projectCommentId, project_id: HOME, content: serializeMappingComment(m, HOME) };
  const calendarEvents = new Map([[master.id, master], [occurrence.id, occurrence]]);
  const state = new FakeState(m);
  state.mutationAllowed = async () => true;
  state.retireVerifiedCompletedOccurrenceMapping = async (mapping, at, token, terminal) => {
    state.terminalRetirement = { mapping, at, token, terminal };
    state.mapping = undefined;
    return true;
  };
  const store = new FakeStore(m);
  const clients = fakeClients({ listedTasks: [completed], taskById: new Map([[completed.id, completed]]),
    calendarEvents, projectComment: comment });
  const originalFactory = clients.factory;
  clients.factory = async profile => {
    const pair = await originalFactory(profile);
    if (profile !== "home") return pair;
    clients.metrics.calendarMetadataUpdates = [];
    pair.calendar.getTimeZone = async () => "Europe/London";
    const inventory = [occurrence, ...(futureOccurrence ? [{ id: "future-live",
      status: "confirmed", recurringEventId: master.id,
      start: { dateTime: new Date(Date.now() + 24 * 60 * 60_000).toISOString() } }] : [])];
    pair.calendar.listEventInstances = async id => {
      if (incompleteInventory) throw new Error("Calendar instance inventory exceeded page limit");
      return id === master.id ? inventory.map(value => structuredClone(value)) : [];
    };
    pair.calendar.listLinkedEventsByTodoistTaskId = async id => id === m.taskId
      ? [...calendarEvents.values()].filter(value => value.extendedProperties?.shared?.taskId === id)
        .map(value => structuredClone(value)) : [];
    let masterReads = 0;
    const getEvent = pair.calendar.getEvent.bind(pair.calendar);
    pair.calendar.getEvent = async id => {
      if (concurrentChange && id === master.id && ++masterReads === 2) master.etag = "master-v2";
      return getEvent(id);
    };
    pair.calendar.updateSharedEventPropertiesIfUnchanged = async (id, etag, changes) => {
      const current = calendarEvents.get(id);
      assert.equal(current.etag, etag);
      clients.metrics.calendarMetadataUpdates.push({ id, changes });
      for (const key of Object.keys(changes)) delete current.extendedProperties.shared[key];
      current.etag = `${etag}-retired`;
      return structuredClone(current);
    };
    return pair;
  };

  const result = await makeReconciler({ state, store, clients,
    reconcileRecurrence: async () => ({ total: 1, converged: 0, repaired: 0, unsupported: 0,
      excluded: 1, blocked: 0, stale: 0, unverified: 0, diagnostics: recurrenceDiagnostics }) }).reconcile("home");
  return { result, state, comment, clients, master, occurrence, calendarEvents };
}

test("retires an expired completed task's finite Calendar correlation without deleting series history", async () => {
  const { result, state, comment, clients, master, occurrence, calendarEvents } = await runFiniteSeriesRetirementCase();

  assert.equal(result.counts.completed_retired, 1, JSON.stringify({ counts: result.counts, audits: state.audits }));
  assert.equal(state.terminalRetirement.terminal, true);
  assert.equal(comment.is_deleted, true);
  assert.deepEqual(clients.metrics.calendarDeletes, []);
  assert.deepEqual(clients.metrics.todoistDeletes, []);
  assert.equal(clients.metrics.calendarMetadataUpdates.length > 0, true);
  assert.equal(calendarEvents.get(master.id).recurrence[0], master.recurrence[0]);
  assert.equal(calendarEvents.get(master.id).status, "confirmed");
  assert.equal(calendarEvents.get(occurrence.id).status, "confirmed");
  assert.equal(calendarEvents.get(master.id).extendedProperties.shared.taskId, undefined);
  assert.equal(calendarEvents.get(occurrence.id).extendedProperties.shared.taskId, undefined);
});

test("finite-series retirement uses exact provider evidence regardless of legacy recurrence owner label", async () => {
  for (const recurrenceOwner of ["calendar", "todoist"]) {
    const { result, comment, clients, calendarEvents, master, occurrence } =
      await runFiniteSeriesRetirementCase({ recurrenceOwner });

    assert.equal(result.counts.completed_retired, 1, `${recurrenceOwner}: ${JSON.stringify(result.counts)}`);
    assert.equal(comment.is_deleted, true);
    assert.deepEqual(clients.metrics.calendarDeletes, []);
    assert.deepEqual(clients.metrics.todoistDeletes, []);
    assert.equal(calendarEvents.get(master.id).status, "confirmed");
    assert.equal(calendarEvents.get(occurrence.id).status, "confirmed");
  }
});

test("keeps sanitized recurrence reason counters in acceptance reconciliation results", async () => {
  const { result } = await runFiniteSeriesRetirementCase({ recurrenceDiagnostics: {
    unverified_provider_object_missing: 1,
    stale_correlation_stale: 2,
    unsupported_unsupported_rule: 1,
    unverified_private_task_id: 99,
  } });

  assert.equal(result.counts.recurrence_diagnostic_unverified_provider_object_missing, 1);
  assert.equal(result.counts.recurrence_diagnostic_stale_correlation_stale, 2);
  assert.equal(result.counts.recurrence_diagnostic_unsupported_unsupported_rule, 1);
  assert.equal(result.counts.recurrence_diagnostic_unverified_private_task_id, undefined);
});

test("finite-series retirement keeps correlations when the instance inventory is incomplete", async () => {
  const { state, comment, clients } = await runFiniteSeriesRetirementCase({ incompleteInventory: true });
  assert.equal(state.terminalRetirement, undefined);
  assert.equal(comment.is_deleted, undefined);
  assert.deepEqual(clients.metrics.calendarUpdates, []);
  assert.deepEqual(clients.metrics.calendarMetadataUpdates, []);
  assert.deepEqual(clients.metrics.commentDeletes, []);
});

test("finite-series retirement preserves a series with a future live occurrence", async () => {
  const { state, comment, clients } = await runFiniteSeriesRetirementCase({ futureOccurrence: true });
  assert.equal(state.terminalRetirement, undefined);
  assert.equal(comment.is_deleted, undefined);
  assert.deepEqual(clients.metrics.calendarUpdates, []);
  assert.deepEqual(clients.metrics.calendarMetadataUpdates, []);
  assert.deepEqual(clients.metrics.commentDeletes, []);
});

test("finite-series retirement rejects contradictory Calendar ownership", async () => {
  const { state, comment, clients } = await runFiniteSeriesRetirementCase({ ambiguousOwner: true });
  assert.equal(state.terminalRetirement, undefined);
  assert.equal(comment.is_deleted, undefined);
  assert.deepEqual(clients.metrics.calendarUpdates, []);
  assert.deepEqual(clients.metrics.calendarMetadataUpdates, []);
  assert.deepEqual(clients.metrics.commentDeletes, []);
});

test("finite-series retirement preserves correlations when provider versions change concurrently", async () => {
  const { state, comment, clients } = await runFiniteSeriesRetirementCase({ concurrentChange: true });
  assert.equal(state.terminalRetirement, undefined);
  assert.equal(comment.is_deleted, undefined);
  assert.deepEqual(clients.metrics.calendarUpdates, []);
  assert.deepEqual(clients.metrics.calendarMetadataUpdates, []);
  assert.deepEqual(clients.metrics.commentDeletes, []);
});

test("a verified finite-series certificate permits retirement after grace with exact completed reads", async () => {
  const completedAt = new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString();
  const m = { ...mapping(), calendarId: profiles.home.calendarId, projectCommentId: "comment-1",
    mappingRevision: 4, seriesId: "finite-series", masterEventId: "event-1" };
  const completed = task({ is_completed: true, completed_at: completedAt, due: { date: "2026-09-10", is_recurring: false } });
  const e = event();
  const expiry = Math.ceil((Date.parse(completedAt) + 7 * 24 * 60 * 60_000) / 1000);
  const projection = { profile: "home", taskId: m.taskId, eventId: m.eventId, completedAt,
    seriesId: m.seriesId, masterEventId: m.masterEventId, terminalVerified: true,
    originalStart: "2026-09-10T09:00:00Z", expiresAt: expiry };
  const certificate = { profile: "home", seriesId: m.seriesId, masterEventId: m.masterEventId,
    terminalCompletedAt: completedAt, terminalEventId: m.eventId, expiresAt: expiry };
  const comment = { id: "comment-1", project_id: HOME, content: serializeMappingComment(m, HOME) };
  const state = new FakeState(m);
  state.seriesEvidence = { projections: [projection], certificate };
  const store = new FakeStore(m);
  const clients = fakeClients({ listedTasks: [completed], taskById: new Map([[completed.id, completed]]),
    calendarEvents: new Map([[e.id, e]]), projectComment: comment });

  const result = await makeReconciler({ state, store, clients }).reconcile("home");

  assert.equal(result.counts.completed_retired, 1);
  assert.equal(state.mapping, undefined);
  assert.equal(state.seriesRetirement.certificate.terminalEventId, m.eventId);
  assert.deepEqual(clients.metrics.commentDeletes, ["comment-1"]);
  assert.deepEqual(clients.metrics.calendarDeletes, []);
  assert.deepEqual(clients.metrics.todoistDeletes, []);
});

test("durable terminal-series proof permits metadata retirement after active-only GET 404", async () => {
  const completedAt = new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString();
  const m = { ...mapping(), calendarId: profiles.home.calendarId, projectCommentId: "comment-1",
    mappingRevision: 4, seriesId: "finite-series", masterEventId: "event-1" };
  const e = event();
  const projection = { profile: "home", taskId: m.taskId, eventId: m.eventId, completedAt,
    seriesId: m.seriesId, masterEventId: m.masterEventId, terminalVerified: true,
    originalStart: "2026-09-10T09:00:00Z" };
  const certificate = { profile: "home", seriesId: m.seriesId, masterEventId: m.masterEventId,
    terminalCompletedAt: completedAt, terminalEventId: m.eventId };
  const comment = { id: "comment-1", project_id: HOME, content: serializeMappingComment(m, HOME) };
  const state = new FakeState(m);
  state.seriesEvidence = { projections: [projection], certificate };
  state.completedPair = { event: projection, task: projection };
  const clients = fakeClients({ listedTasks: [], taskById: new Map(),
    calendarEvents: new Map([[e.id, e]]), projectComment: comment });

  const result = await makeReconciler({ state, store: new FakeStore(m), clients }).reconcile("home");

  assert.equal(result.counts.completed_retired, 1);
  assert.equal(state.mapping, undefined);
  assert.equal(state.seriesRetirement.certificate.terminalEventId, m.eventId);
  assert.deepEqual(clients.metrics.commentDeletes, [m.projectCommentId]);
  assert.deepEqual(clients.metrics.calendarDeletes, []);
  assert.deepEqual(clients.metrics.todoistDeletes, []);
});

test("a completion flag without a trustworthy completion timestamp cannot fall back to updated_at", async () => {
  const m = mapping();
  const claimed = task({ is_completed: true, updated_at: new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString() });
  const e = event();
  const state = new FakeState(m);
  const store = new FakeStore(m, baseline(task(), e));
  const clients = fakeClients({ listedTasks: [claimed], taskById: new Map([[claimed.id, claimed]]), calendarEvents: new Map([[e.id, e]]) });

  const result = await makeReconciler({ state, store, clients }).reconcile("home");

  assert.equal(result.counts.blocked, 1);
  assert.equal(state.completedProjections.size, 0);
  assert.equal(clients.metrics.calendarUpdates.length, 0);
  assert.equal(clients.metrics.todoistUpdates.length, 0);
  assert.ok(state.audits.some(audit => audit.action === "todoist_snapshot_reconcile_completion_evidence_deferred"));
});

test("exact Todoist 404 prevents an unmapped stale list snapshot from creating a Calendar projection", async () => {
  const stale = task();
  const state = new FakeState(undefined);
  const store = new FakeStore(undefined);
  const clients = fakeClients({
    listedTasks: [stale],
    taskById: new Map(),
    calendarEvents: new Map(),
  });

  const result = await makeReconciler({ state, store, clients }).reconcile("home");

  assert.equal(result.counts.noop, 1, JSON.stringify(result.counts));
  assert.equal(clients.metrics.calendarUpdates.length, 0);
  assert.equal(clients.metrics.todoistUpdates.length, 0);
  assert.equal(state.audits.some(audit => audit.action === "todoist_snapshot_reconcile_inactive_task_ignored"
    && audit.detail.reason === "exact_provider_read_not_found"), true);
});

test("repairs a missed Todoist due removal when Calendar is unchanged", async () => {
  const m = mapping();
  const oldTask = task();
  const oldEvent = event();
  const undated = task({ due: null, updated_at: "2026-09-03T21:00:00Z" });
  const state = new FakeState(m);
  const store = new FakeStore(m, baseline(oldTask, oldEvent));
  const clients = fakeClients({ listedTasks: [undated], taskById: new Map([[undated.id, undated]]), calendarEvents: new Map([[oldEvent.id, oldEvent]]) });
  await makeReconciler({ state, store, clients }).reconcile("home");
  assert.deepEqual(clients.metrics.calendarDeletes, [oldEvent.id]);
  assert.equal(state.mapping.eventId, oldEvent.id);
  assert.equal(state.operations.some((operation) => operation.startsWith("tombstone:")), false);
});

test("retained completion wins over a missing Todoist task during snapshot reconciliation", async () => {
  const m = mapping();
  const oldTask = task();
  const oldEvent = event();
  const state = new FakeState(m);
  state.completedProjections.set(`home:${m.eventId}`, {
    profile: "home", taskId: m.taskId, eventId: m.eventId, completedAt: "2026-09-03T21:00:00Z",
  });
  const store = new FakeStore(m, baseline(oldTask, oldEvent));
  const clients = fakeClients({ listedTasks: [], taskById: new Map(), calendarEvents: new Map([[oldEvent.id, oldEvent]]) });

  const result = await makeReconciler({ state, store, clients }).reconcile("home");

  assert.equal(result.counts.blocked, 1);
  assert.equal(state.mapping?.eventId, m.eventId, "completed mapping is retained for seven days");
  assert.equal(store.baselines.has(`home:${m.taskId}`), true);
  assert.deepEqual(clients.metrics.calendarDeletes, []);
  assert.deepEqual(clients.metrics.todoistDeletes, []);
  assert.equal(state.audits.some((audit) => audit.action === "todoist_snapshot_reconcile_exact_task_missing_deferred"), true);
});

test("an exact active-only Todoist 404 defers a mapped pair before missing-baseline repair", async () => {
  const m = mapping();
  const oldEvent = event();
  const state = new FakeState(m);
  const store = new FakeStore(m);
  const clients = fakeClients({ listedTasks: [], taskById: new Map(), calendarEvents: new Map([[oldEvent.id, oldEvent]]) });

  const result = await makeReconciler({ state, store, clients }).reconcile("home");

  assert.equal(result.counts.blocked, 1);
  assert.equal(clients.metrics.calendarDeletes.length, 0);
  assert.equal(clients.metrics.calendarUpdates.length, 0);
  assert.equal(clients.metrics.todoistUpdates.length, 0);
  assert.equal(state.mapping?.eventId, m.eventId);
  assert.equal(store.baselines.size, 0);
  assert.ok(state.audits.some(audit => audit.action === "todoist_snapshot_reconcile_exact_task_missing_deferred"));
});

test("durable completion proof permits metadata retirement after an active-only 404 without deleting Calendar history", async () => {
  const completedAt = "2026-09-02T00:00:00.000Z";
  const m = { ...mapping(), projectCommentId: "comment-1" };
  const oldEvent = event();
  const marker = { profile: "home", taskId: m.taskId, eventId: m.eventId, completedAt };
  const state = new FakeState(m);
  state.completedPair = { event: marker, task: marker };
  const store = new FakeStore(m);
  const projectComment = { id: m.projectCommentId, project_id: HOME,
    content: serializeMappingComment(m, HOME) };
  const clients = fakeClients({ listedTasks: [], taskById: new Map(),
    calendarEvents: new Map([[oldEvent.id, oldEvent]]), projectComment });

  const result = await makeReconciler({ state, store, clients }).reconcile("home");

  assert.equal(result.counts.completed_retired, 1);
  assert.equal(state.mapping, undefined);
  assert.deepEqual(clients.metrics.calendarDeletes, []);
  assert.deepEqual(clients.metrics.todoistDeletes, []);
  assert.deepEqual(clients.metrics.commentDeletes, [m.projectCommentId]);
  assert.equal(state.audits.some(a => a.action === "todoist_snapshot_reconcile_completed_mapping_retired"
    && a.detail.reason === "durable_completion_proof_and_active_only_task_absence_after_grace"), true);
});

test("ordinary reconciliation ignores Todoist completion deltas", async () => {
  const completedAt = new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString();
  const m = { ...mapping(), projectCommentId: "comment-1" };
  const oldEvent = event();
  const state = new FakeState(m);
  const comment = { id: m.projectCommentId, project_id: HOME, content: serializeMappingComment(m, HOME) };
  const clients = fakeClients({ listedTasks: [], taskById: new Map(),
    calendarEvents: new Map([[oldEvent.id, oldEvent]]), projectComment: comment,
    syncChanges: { fullSync: false, syncToken: "next-cursor", tasks: [task({
      is_completed: true, completed_at: completedAt,
    })] } });

  const result = await makeReconciler({ state, store: new FakeStore(m), clients }).reconcile("home");

  assert.equal(result.counts.completed_retired, 0);
  assert.equal(state.completedPair, undefined);
  assert.deepEqual(clients.metrics.calendarDeletes, []);
  assert.deepEqual(clients.metrics.todoistDeletes, []);
});

test("a reopened unchecked task invalidates durable completion proof and keeps its mapping", async () => {
  const completedAt = "2026-09-02T00:00:00.000Z";
  const m = mapping();
  const reopened = task({ is_completed: false, completed_at: completedAt, updated_at: "2026-11-01T00:00:00Z" });
  const e = event();
  const state = new FakeState(m);
  state.completedPair = {
    event: { profile: "home", taskId: m.taskId, eventId: m.eventId, completedAt },
    task: { profile: "home", taskId: m.taskId, eventId: m.eventId, completedAt },
  };
  const clients = fakeClients({ listedTasks: [reopened], taskById: new Map([[m.taskId, reopened]]),
    calendarEvents: new Map([[e.id, e]]) });

  const result = await makeReconciler({ state, store: new FakeStore(m), clients }).reconcile("home");

  assert.equal(result.counts.blocked, 1);
  assert.equal(state.mapping?.taskId, m.taskId);
  assert.equal(state.completedPair.event.reopenedAt, reopened.updated_at);
  assert.deepEqual(clients.metrics.calendarDeletes, []);
  assert.deepEqual(clients.metrics.todoistDeletes, []);
});

test("legacy orphan retirement waits seven days of exact absence and keeps the historical Calendar event", async () => {
  const m = { ...mapping(), projectCommentId: "comment-1" };
  const oldEvent = event({ start: { date: "2026-09-10" }, updated: "2026-09-01T00:00:00Z" });
  const state = new FakeState(m);
  state.orphanCandidates.set(`home:${m.taskId}:${m.eventId}`, {
    firstAbsentAt: new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString(), mappingUpdatedAt: m.updatedAt,
    calendarVersion: oldEvent.updated,
  });
  const comment = { id: m.projectCommentId, project_id: HOME, content: serializeMappingComment(m, HOME) };
  const clients = fakeClients({ listedTasks: [], taskById: new Map(),
    calendarEvents: new Map([[oldEvent.id, oldEvent]]), projectComment: comment });

  const result = await makeReconciler({ state, store: new FakeStore(m), clients }).reconcile("home");

  assert.equal(result.counts.orphan_retired, 1);
  assert.equal(state.orphanRetirement.mapping.taskId, m.taskId);
  assert.deepEqual(clients.metrics.commentDeletes, [m.projectCommentId]);
  assert.deepEqual(clients.metrics.calendarDeletes, []);
  assert.deepEqual(clients.metrics.todoistDeletes, []);
});

test("a returning task resets the legacy orphan absence interval", async () => {
  const m = { ...mapping(), projectCommentId: "comment-1" };
  const oldEvent = event({ start: { date: "2026-09-10" }, updated: "2026-09-01T00:00:00Z" });
  const state = new FakeState(m);
  const clients = fakeClients({ listedTasks: [], taskById: new Map(),
    calendarEvents: new Map([[oldEvent.id, oldEvent]]) });
  await makeReconciler({ state, store: new FakeStore(m), clients }).reconcile("home");
  assert.equal(state.orphanCandidates.has(`home:${m.taskId}:${m.eventId}`), true);

  const reopened = task({ is_completed: false, completed_at: "2026-09-02T00:00:00Z" });
  const activeClients = fakeClients({ listedTasks: [reopened], taskById: new Map([[m.taskId, reopened]]),
    calendarEvents: new Map([[oldEvent.id, oldEvent]]) });
  await makeReconciler({ state, store: new FakeStore(m), clients: activeClients }).reconcile("home");

  assert.equal(state.orphanCandidates.has(`home:${m.taskId}:${m.eventId}`), false);
  assert.equal(state.mapping?.taskId, m.taskId);
  assert.deepEqual(activeClients.metrics.calendarDeletes, []);
});

test("a mapped live Calendar event is deferred when exact Todoist GET cannot disambiguate completion", async () => {
  const m = mapping();
  const oldTask = task();
  const oldEvent = event();
  const state = new FakeState(m);
  let completedReads = 0;
  state.getCompletedCalendarProjectionByEvent = async () => { completedReads += 1; return undefined; };
  const store = new FakeStore(m, baseline(oldTask, oldEvent));
  const clients = fakeClients({ listedTasks: [], taskById: new Map(), calendarEvents: new Map([[oldEvent.id, oldEvent]]) });

  const result = await makeReconciler({ state, store, clients }).reconcile("home");

  assert.equal(completedReads, 1);
  assert.equal(result.counts.blocked, 1);
  assert.deepEqual(clients.metrics.calendarDeletes, []);
  assert.deepEqual(clients.metrics.todoistDeletes, []);
  assert.equal(state.mapping?.eventId, m.eventId, "completion cannot prematurely delete the mapping");
  assert.equal(store.baselines.has(`home:${m.taskId}`), true);
  assert.ok(state.audits.some(audit => audit.action === "todoist_snapshot_reconcile_exact_task_missing_deferred"));
});

test("ignores Calendar end-only drift because end is not a synchronized canonical field", async () => {
  const m = mapping();
  const oldTask = task();
  const oldEvent = event();
  const endDrift = event({ end: { date: "2026-09-15" } });
  const state = new FakeState(m);
  const store = new FakeStore(m, baseline(oldTask, oldEvent));
  const clients = fakeClients({ listedTasks: [oldTask], taskById: new Map([[oldTask.id, oldTask]]), calendarEvents: new Map([[endDrift.id, endDrift]]) });
  await makeReconciler({ state, store, clients }).reconcile("home");
  assert.equal(clients.metrics.todoistUpdates.length, 0);
  assert.equal(clients.metrics.calendarUpdates.length, 0);
  assert.equal(clients.metrics.calendarDeletes.length, 0);
  assert.equal(state.audits.some((audit) => audit.action === "todoist_snapshot_reconcile_conflict_both_sides_changed"), false);
});

test("existing linked multi-day pair ignores end-only Calendar edits without changing names or providers", async () => {
  const m = mapping();
  const t = task({ id: "task-1", content: "Leave Approved", description: "", due: { date: "2026-12-21" } });
  const original = event({
    summary: "Leave Approved", description: "", start: { date: "2026-12-21" }, end: { date: "2026-12-26" },
  });
  const edited = { ...original, end: { date: "2026-12-30" } };
  const state = new FakeState(m);
  const store = new FakeStore(m, baseline(t, original));
  const eventMap = new Map([[edited.id, edited]]);
  const taskMap = new Map([[t.id, t]]);
  const clients = fakeClients({ listedTasks: [t], taskById: taskMap, calendarEvents: eventMap });

  const result = await makeReconciler({ state, store, clients }).reconcile("home");
  assert.equal(result.counts.noop, 1);
  assert.equal(store.putBaselineCalls, 0);
  assert.deepEqual(clients.metrics.todoistUpdates, []);
  assert.deepEqual(clients.metrics.calendarUpdates, []);
  assert.deepEqual(clients.metrics.todoistDeletes, []);
  assert.deepEqual(clients.metrics.calendarDeletes, []);
  assert.strictEqual(eventMap.get(original.id), edited);
  assert.strictEqual(taskMap.get(t.id), t);
  assert.equal(t.content, "Leave Approved");
  assert.equal(edited.end.date, "2026-12-30");
  assert.equal(state.audits.some((entry) => entry.action === "todoist_snapshot_reconcile_conflict_both_sides_changed"), false);
});

test("Todoist date change alongside Calendar end-only edit keeps the edited multi-day duration", async () => {
  const m = mapping();
  const oldTask = task({ content: "Leave Approved", description: "", due: { date: "2026-12-21" } });
  const oldEvent = event({
    summary: "Leave Approved", description: "", start: { date: "2026-12-21" }, end: { date: "2026-12-26" },
  });
  const movedTask = task({ content: "Leave Approved", description: "", due: { date: "2026-12-22" } });
  const extendedEvent = { ...oldEvent, end: { date: "2026-12-30" } };
  const state = new FakeState(m);
  const store = new FakeStore(m, baseline(oldTask, oldEvent));
  const clients = fakeClients({
    listedTasks: [movedTask], taskById: new Map([[movedTask.id, movedTask]]),
    calendarEvents: new Map([[extendedEvent.id, extendedEvent]]),
  });

  const result = await makeReconciler({ state, store, clients }).reconcile("home");
  assert.equal(result.counts.todoist_to_calendar, 1);
  assert.equal(clients.metrics.todoistUpdates.length, 0);
  assert.equal(clients.metrics.calendarUpdates.length, 1);
  assert.deepEqual(clients.metrics.calendarUpdates[0].next.start, { date: "2026-12-22" });
  assert.deepEqual(clients.metrics.calendarUpdates[0].next.end, { date: "2026-12-31" });
  assert.equal(clients.metrics.calendarUpdates[0].next.summary, "Leave Approved");
  assert.equal(state.audits.some((entry) => entry.action === "todoist_snapshot_reconcile_conflict_both_sides_changed"), false);
});

test("Calendar multi-day start edits move the Todoist due date without truncating the Calendar event", async () => {
  const m = mapping();
  const t = task({ content: "Leave Approved", description: "", due: { date: "2026-12-21" } });
  const original = event({ summary: "Leave Approved", description: "", start: { date: "2026-12-21" }, end: { date: "2026-12-26" } });
  const shifted = { ...original, start: { date: "2026-12-23" } };
  const state = new FakeState(m);
  const store = new FakeStore(m, baseline(t, original));
  const clients = fakeClients({ listedTasks: [t], taskById: new Map([[t.id, t]]), calendarEvents: new Map([[shifted.id, shifted]]) });

  const result = await makeReconciler({ state, store, clients }).reconcile("home");
  assert.equal(result.counts.calendar_to_todoist, 1);
  assert.deepEqual(clients.metrics.todoistUpdates[0].next.due, { date: "2026-12-23" });
  assert.equal(clients.metrics.todoistUpdates[0].next.content, "Leave Approved");
  assert.deepEqual(clients.metrics.calendarUpdates, []);
  assert.deepEqual(shifted.end, { date: "2026-12-26" });
});

test("timed Calendar end-only edits are ignored while start changes update Todoist", async () => {
  const m = mapping();
  const t = task({ due: { datetime: "2026-09-10T08:00:00Z", timezone: "Europe/London" } });
  const original = event({
    start: { dateTime: "2026-09-10T09:00:00+01:00", timeZone: "Europe/London" },
    end: { dateTime: "2026-09-10T10:00:00+01:00", timeZone: "Europe/London" },
  });
  const endEdited = { ...original, end: { dateTime: "2026-09-10T13:00:00+01:00", timeZone: "Europe/London" } };
  const state = new FakeState(m);
  const store = new FakeStore(m, baseline(t, original));
  const calendarEvents = new Map([[endEdited.id, endEdited]]);
  const clients = fakeClients({ listedTasks: [t], taskById: new Map([[t.id, t]]), calendarEvents });
  const reconciler = makeReconciler({ state, store, clients });

  const first = await reconciler.reconcile("home");
  assert.equal(first.counts.noop, 1);
  assert.deepEqual(clients.metrics.todoistUpdates, []);
  assert.deepEqual(clients.metrics.calendarUpdates, []);

  calendarEvents.set(original.id, { ...endEdited, start: { dateTime: "2026-09-10T11:00:00+01:00", timeZone: "Europe/London" } });
  const second = await reconciler.reconcile("home");
  assert.equal(second.counts.calendar_to_todoist, 1);
  assert.deepEqual(clients.metrics.todoistUpdates[0].next.due, {
    datetime: "2026-09-10T11:00:00+01:00", timezone: "Europe/London",
  });
  assert.deepEqual(clients.metrics.calendarUpdates, []);
  assert.deepEqual(calendarEvents.get(original.id).end, endEdited.end);
});

test("blocks non-confirmed mapped Calendar state instead of baselining or mutating it", async () => {
  const m = mapping();
  const t = task();
  const tentative = event({ status: "tentative" });
  const state = new FakeState(m);
  const store = new FakeStore(m);
  const clients = fakeClients({ listedTasks: [t], taskById: new Map([[t.id, t]]), calendarEvents: new Map([[tentative.id, tentative]]) });
  await makeReconciler({ state, store, clients }).reconcile("home");
  assert.equal(store.baselines.has(`home:${t.id}`), false);
  assert.equal(clients.metrics.todoistUpdates.length, 0);
  assert.equal(clients.metrics.calendarUpdates.length, 0);
  assert.equal(clients.metrics.calendarDeletes.length, 0);
  assert.equal(state.audits.some((audit) => audit.action === "todoist_snapshot_reconcile_calendar_status_blocked" && audit.detail.calendarStatus === "tentative"), true);
});

test("blocks non-confirmed unmapped Calendar projections instead of repairing them", async () => {
  const t = task();
  const tentative = event({ status: "tentative" });
  const state = new FakeState();
  const store = new FakeStore();
  const clients = fakeClients({ listedTasks: [t], taskById: new Map([[t.id, t]]), calendarEvents: new Map([[tentative.id, tentative]]) });
  const repairs = [];
  await makeReconciler({ state, store, clients, repairs }).reconcile("home");
  assert.equal(repairs.length, 0);
  assert.equal(clients.metrics.todoistUpdates.length, 0);
  assert.equal(clients.metrics.calendarUpdates.length, 0);
  assert.equal(state.audits.some((audit) => audit.action === "todoist_snapshot_reconcile_calendar_status_blocked" && audit.detail.calendarStatus === "tentative"), true);
});

test("repairs a missed Calendar date change by updating Todoist", async () => {
  const m = mapping();
  const oldTask = task();
  const oldEvent = event();
  const movedEvent = event({ start: { date: "2026-09-12" }, end: { date: "2026-09-13" } });
  const state = new FakeState(m);
  const store = new FakeStore(m, baseline(oldTask, oldEvent));
  const clients = fakeClients({ listedTasks: [oldTask], taskById: new Map([[oldTask.id, oldTask]]), calendarEvents: new Map([[movedEvent.id, movedEvent]]) });
  await makeReconciler({ state, store, clients }).reconcile("home");
  assert.equal(clients.metrics.todoistUpdates.length, 1);
  assert.equal(clients.metrics.todoistUpdates[0].next.due.date, "2026-09-12");
  assert.equal(clients.metrics.calendarUpdates.length, 0);
});

test("retries a provider 404 when an exact Todoist reread still finds the task", async () => {
  const m = mapping();
  const oldTask = task();
  const oldEvent = event();
  const movedEvent = event({ start: { date: "2026-09-12" }, end: { date: "2026-09-13" } });
  const notFound = new Error("Task not found");
  notFound.status = 404;
  const state = new FakeState(m);
  const store = new FakeStore(m, baseline(oldTask, oldEvent));
  const clients = fakeClients({
    listedTasks: [oldTask],
    taskById: new Map([[oldTask.id, oldTask]]),
    calendarEvents: new Map([[movedEvent.id, movedEvent]]),
    upsertTaskError: notFound,
  });
  await assert.rejects(
    makeReconciler({ state, store, clients }).reconcile("home"),
    /Reconciliation mapped failed for task task-1, event event-1: HTTP 404/,
  );
  assert.equal(clients.metrics.todoistUpdates.length, 0);
  assert.equal(state.mapping?.taskId, m.taskId);
  assert.equal(state.audits.some((audit) => audit.action === "todoist_snapshot_reconcile_item_failed"), true);
});

test("merges simultaneous edits and uses Calendar for same-field ties", async () => {
  const m = mapping();
  const oldTask = task();
  const oldEvent = event();
  const undated = task({ due: null, content: "Todoist title edit", description: "Todoist edit" });
  const movedEvent = event({ start: { date: "2026-09-12" }, end: { date: "2026-09-13" }, description: "Calendar edit" });
  const state = new FakeState(m);
  const store = new FakeStore(m, baseline(oldTask, oldEvent));
  const clients = fakeClients({ listedTasks: [undated], taskById: new Map([[undated.id, undated]]), calendarEvents: new Map([[movedEvent.id, movedEvent]]) });
  await makeReconciler({ state, store, clients }).reconcile("home");
  assert.equal(clients.metrics.todoistUpdates.length, 1);
  assert.equal(clients.metrics.todoistUpdates[0].next.content, "Todoist title edit");
  assert.equal(clients.metrics.todoistUpdates[0].next.description, "Calendar edit");
  assert.equal(clients.metrics.todoistUpdates[0].next.due.date, "2026-09-12");
  assert.equal(clients.metrics.calendarUpdates.length, 1);
  assert.equal(clients.metrics.calendarUpdates[0].next.summary, "Todoist title edit");
  assert.equal(clients.metrics.calendarDeletes.length, 0);
  assert.equal(state.audits.some((audit) => audit.action === "todoist_snapshot_reconcile_simultaneous_edits_merged"), true);
});

test("simultaneous same-field edits use Todoist when its valid provider timestamp is later", async () => {
  const m = mapping();
  const oldTask = task();
  const oldEvent = event();
  const editedTask = task({
    content: "Todoist title",
    description: "Todoist description",
    due: { date: "2026-09-12" },
    updated_at: "2026-09-03T22:00:00Z",
  });
  const editedEvent = event({
    summary: "Calendar title",
    description: "Calendar description",
    start: { date: "2026-09-13" },
    end: { date: "2026-09-14" },
    updated: "2026-09-03T21:00:00Z",
  });
  const state = new FakeState(m);
  const store = new FakeStore(m, baseline(oldTask, oldEvent));
  const clients = fakeClients({ listedTasks: [editedTask], taskById: new Map([[editedTask.id, editedTask]]),
    calendarEvents: new Map([[editedEvent.id, editedEvent]]) });

  await makeReconciler({ state, store, clients }).reconcile("home");

  assert.equal(clients.metrics.todoistUpdates.length, 0, "Todoist already contains the winning values");
  assert.equal(clients.metrics.calendarUpdates.length, 1);
  assert.equal(clients.metrics.calendarUpdates[0].next.summary, "Todoist title");
  assert.equal(clients.metrics.calendarUpdates[0].next.description, "Todoist description");
  assert.equal(clients.metrics.calendarUpdates[0].next.start.date, "2026-09-12");
  const mergeAudit = state.audits.find((audit) => audit.action === "todoist_snapshot_reconcile_simultaneous_edits_merged");
  assert.equal(mergeAudit.detail.sameFieldWinner, "todoist_newer_provider_timestamp");
});

test("accepts both-sides-changed when the two providers have already converged", async () => {
  const m = mapping();
  const oldTask = task();
  const oldEvent = event();
  const newTask = task({ due: { date: "2026-09-12" }, description: "Same edit" });
  const newEvent = event({ start: { date: "2026-09-12" }, end: { date: "2026-09-13" }, description: "Same edit" });
  const state = new FakeState(m);
  const store = new FakeStore(m, baseline(oldTask, oldEvent));
  const clients = fakeClients({ listedTasks: [newTask], taskById: new Map([[newTask.id, newTask]]), calendarEvents: new Map([[newEvent.id, newEvent]]) });
  await makeReconciler({ state, store, clients }).reconcile("home");
  assert.equal(clients.metrics.todoistUpdates.length, 0);
  assert.equal(clients.metrics.calendarUpdates.length, 0);
  assert.deepEqual(store.baselines.get(`home:${newTask.id}`).todoist, canonicalTodoist(newTask));
  assert.equal(state.audits.some((audit) => audit.action === "todoist_snapshot_reconcile_converged"), true);
  const convergence = state.audits.find((audit) => audit.action === "todoist_snapshot_reconcile_converged");
  assert.deepEqual(convergence.detail.todoistChangedFields, ["description", "due.date"]);
  assert.deepEqual(convergence.detail.calendarChangedFields, ["description", "start.date"]);
  assert.equal(convergence.detail.providerStatesAgree, true);
});

test("treats equivalent canonical states with different object key order as a no-op", async () => {
  const m = mapping();
  const t = task();
  const e = event();
  const saved = {
    todoist: {
      due: { isRecurring: false, datetime: null, timezone: null, date: "2026-09-10" },
      content: "Task",
      description: "Description",
    },
    calendar: {
      summary: "Task",
      start: { dateTime: null, timeZone: null, date: "2026-09-10" },
      status: "confirmed",
      description: "Description",
    },
    updatedAt: "2026-09-03T19:00:00Z",
  };
  const state = new FakeState(m);
  const store = new FakeStore(m, saved);
  const clients = fakeClients({ listedTasks: [t], taskById: new Map([[t.id, t]]), calendarEvents: new Map([[e.id, e]]) });
  await makeReconciler({ state, store, clients }).reconcile("home");
  assert.equal(store.putBaselineCalls, 0);
  assert.equal(state.audits.some((audit) => audit.action === "todoist_snapshot_reconcile_converged"), false);
  assert.equal(state.audits.some((audit) => audit.action === "todoist_snapshot_reconcile_baseline_established"), false);
});

test("uses authoritative project membership to repair a missed mapped-project move", async () => {
  const m = mapping();
  const moved = task({ project_id: WORK });
  const oldEvent = event();
  const state = new FakeState(m);
  const store = new FakeStore(m, baseline(task(), oldEvent));
  const clients = fakeClients({ listedTasks: [], taskById: new Map([[moved.id, moved]]), calendarEvents: new Map([[oldEvent.id, oldEvent]]) });
  const repairs = [];
  await makeReconciler({ state, store, clients, repairs }).reconcile("home");
  assert.equal(repairs.length, 1);
  assert.equal(repairs[0].event_data.project_id, WORK);
  assert.equal(repairs[0].event_data_extra.old_item.project_id, HOME);
  assert.equal(store.baselines.has(`home:${moved.id}`), false);
});

test("keeps a cancelled projection blocked until a newer live Todoist edit proves intentional recreation", async () => {
  const t = task({ updated_at: "2026-09-03T19:00:00Z" });
  const cancelled = event({ status: "cancelled", updated: "2026-09-03T20:00:00Z" });
  const state = new FakeState();
  const store = new FakeStore();
  const clients = fakeClients({ listedTasks: [t], taskById: new Map([[t.id, t]]), calendarEvents: new Map([[cancelled.id, cancelled]]) });
  const repairs = [];
  await makeReconciler({ state, store, clients, repairs }).reconcile("home");
  assert.equal(repairs.length, 0);
  assert.equal(state.audits.some((audit) => audit.action === "todoist_snapshot_reconcile_cancelled_projection_blocked"), true);

  t.updated_at = "2026-09-03T21:00:00Z";
  await makeReconciler({ state, store, clients, repairs }).reconcile("home");
  assert.equal(repairs.length, 1);
  assert.equal(repairs[0].event_data_extra.old_item.project_id, "reconcile-unmapped");
});

test("unmapped canonical task recovers its provider correlation without relying on a DynamoDB EVENT index", async () => {
  const t = task();
  const e = event();
  const oldMapping = mapping();
  const state = new FakeState();
  state.eventMappings.set("home:event-1", oldMapping);
  const store = new FakeStore();
  const clients = fakeClients({
    listedTasks: [t], taskById: new Map([[t.id, t]]), calendarEvents: new Map([[e.id, e]]),
  });
  const repairs = [];
  const result = await makeReconciler({ state, store, clients, repairs }).reconcile("home");
  assert.equal(result.counts.baseline, 1);
  assert.equal(state.mapping, undefined, "exact Calendar correlation must not restore a DynamoDB mapping");
  assert.ok(store.baselines.get(`home:${t.id}`));
  assert.equal(repairs.length, 0);
  assert.equal(clients.metrics.calendarUpdates.length, 0);
  assert.equal(clients.metrics.todoistUpdates.length, 0);
  assert.ok(state.audits.some((entry) => entry.action === "todoist_snapshot_reconcile_provider_correlation_recovered"));
  // A later run sees a mapped task and does not create another projection.
  store.mappings.push(mapping());
  await makeReconciler({ state, store, clients, repairs }).reconcile("home");
  assert.equal(repairs.length, 0);
});

test("unmapped recovery will not steal a Calendar event owned by another Todoist task", async () => {
  const t = task();
  const e = event();
  const state = new FakeState();
  state.eventMappings.set("home:event-1", { ...mapping(), taskId: "other-task" });
  const store = new FakeStore();
  const clients = fakeClients({
    listedTasks: [t], taskById: new Map([[t.id, t]]), calendarEvents: new Map([[e.id, e]]),
  });
  const repairs = [];
  await makeReconciler({ state, store, clients, repairs }).reconcile("home");
  assert.equal(state.mapping, undefined);
  assert.equal(repairs.length, 0);
  assert.ok(state.audits.some((entry) => entry.action === "todoist_snapshot_reconcile_mapping_owner_conflict"));
});

test("snapshot reconciliation adopts an untagged recurring master through its current instance", async () => {
  const due = "2099-06-10";
  const recurringTask = task({ content: "Daily task", description: "details",
    due: { date: due, string: "every day", is_recurring: true } });
  const master = { id: "untagged-master", status: "confirmed", summary: "Daily task", description: "details",
    start: { date: "2020-01-01" }, recurrence: ["RRULE:FREQ=DAILY;INTERVAL=1"] };
  const active = { id: "active-instance", status: "confirmed", recurringEventId: master.id,
    summary: "Daily task", description: "details", originalStartTime: { date: due }, start: { date: due } };
  const state = new FakeState();
  const store = new FakeStore();
  const clients = fakeClients({ listedTasks: [recurringTask], taskById: new Map([[recurringTask.id, recurringTask]]),
    calendarEvents: new Map([[master.id, master], [active.id, active]]) });
  const pair = await clients.factory();
  pair.calendar.listDelta = async () => ({ items: [master] });
  pair.calendar.listInstancesInWindow = async (masterId) => {
    assert.equal(masterId, master.id);
    return [active];
  };
  clients.factory = async () => pair;
  const repairs = [];

  const result = await makeReconciler({ state, store, clients, repairs }).reconcile("home");

  assert.equal(result.counts.baseline, 1);
  assert.equal(state.mapping.eventId, master.id);
  assert.equal(state.mapping.masterEventId, master.id);
  assert.equal(state.mapping.activeInstanceId, active.id);
  assert.equal(state.mapping.seriesId, recurringTask.id);
  assert.equal(repairs.length, 0);
});

test("snapshot reconciliation reuses one Calendar inventory for recurrence and unmapped recovery", async () => {
  const mapped = task({ due: { date: "2099-06-10", string: "every day", is_recurring: true } });
  const unmapped = task({ id: "unmapped-task", due: { date: "2099-06-11" } });
  const master = { id: "mapped-master", status: "confirmed", summary: mapped.content,
    description: mapped.description, start: { date: "2020-01-01" }, recurrence: ["RRULE:FREQ=DAILY"],
    extendedProperties: { shared: { taskId: mapped.id } } };
  const mappedLink = { ...mapping(), taskId: mapped.id, eventId: master.id, seriesId: mapped.id,
    masterEventId: master.id, calendarId: profiles.home.calendarId };
  const state = new FakeState(mappedLink);
  const store = new FakeStore(mappedLink);
  const clients = fakeClients({ listedTasks: [mapped, unmapped], taskById: new Map([[mapped.id, mapped], [unmapped.id, unmapped]]),
    calendarEvents: new Map([[master.id, master]]) });
  const pair = await clients.factory();
  let inventoryReads = 0;
  pair.calendar.listDelta = async () => { inventoryReads += 1; return { items: [master] }; };
  clients.factory = async () => pair;
  let recurrenceInventory;
  const reconcileRecurrence = async (_profile, inventory) => {
    recurrenceInventory = inventory;
    return { total: 0, converged: 0, repaired: 0, unsupported: 0, excluded: 0, blocked: 0, stale: 0, unverified: 0 };
  };

  await makeReconciler({ state, store, clients, reconcileRecurrence }).reconcile("home");

  assert.equal(inventoryReads, 1);
  assert.equal(recurrenceInventory[0], master);
  assert.equal(clients.metrics.calendarUpdates.length, 0);
});

test("snapshot recovery does not adopt an untagged event whose master alias has a comment-only owner", async () => {
  const t = task({ content: "Existing appointment", description: "", due: { date: "2099-01-11" } });
  const e = event({ id: "comment-owned-event", summary: t.content, description: "", start: { date: "2099-01-11" },
    extendedProperties: undefined });
  const state = new FakeState();
  const store = new FakeStore();
  const clients = fakeClients({ listedTasks: [t], taskById: new Map([[t.id, t]]), calendarEvents: new Map([[e.id, e]]) });
  const pair = await clients.factory();
  pair.todoist.listProjectComments = async projectId => projectId === WORK ? [{
    id: "comment-only-owner", project_id: WORK,
    content: serializeMappingComment({ profile: "work", projectId: WORK, eventId: e.id,
      taskId: "different-task", updatedAt: "2098-01-01T00:00:00Z" }, WORK),
  }] : [];
  pair.calendar.listDelta = async () => ({ items: [e] });
  clients.factory = async () => pair;
  const repairs = [];

  const result = await makeReconciler({ state, store, clients, repairs }).reconcile("home");

  assert.equal(result.counts.conflict, 1);
  assert.equal(state.mapping, undefined);
  assert.equal(repairs.length, 0);
  assert.ok(state.audits.some(entry => entry.action === "todoist_snapshot_reconcile_mapping_owner_conflict"));
});

test("exact Calendar task correlation takes precedence over a stale cross-profile DynamoDB owner", async () => {
  const t = task();
  const e = event();
  const state = new FakeState();
  state.eventMappings.set("home:event-1", mapping());
  state.ownerMapping = { ...mapping(), profile: "work", projectId: WORK, eventId: "work-event" };
  const store = new FakeStore();
  const clients = fakeClients({ listedTasks: [t], taskById: new Map([[t.id, t]]), calendarEvents: new Map([[e.id, e]]) });
  const repairs = [];
  const result = await makeReconciler({ state, store, clients, repairs }).reconcile("home");
  assert.equal(result.counts.baseline, 1);
  assert.equal(state.mapping, undefined);
  assert.equal(state.ownerMapping.profile, "work");
  assert.equal(store.baselines.size, 1);
  assert.equal(repairs.length, 0);
  assert.ok(state.audits.some((x) => x.action === "todoist_snapshot_reconcile_provider_correlation_recovered"));
});

test("exact Calendar task correlation recovers despite a stale cross-profile TASK row", async () => {
  const t = task();
  const e = event();
  const state = new FakeState();
  state.eventMappings.set("home:event-1", mapping());
  state.otherProfileMappings.set("work", { ...mapping(), profile: "work", eventId: "work-event" });
  const store = new FakeStore();
  const clients = fakeClients({ listedTasks: [t], taskById: new Map([[t.id, t]]), calendarEvents: new Map([[e.id, e]]) });
  const result = await makeReconciler({ state, store, clients }).reconcile("home");
  assert.equal(result.counts.baseline, 1);
  assert.equal(state.mapping, undefined);
});

test("provider correlation repairs a known pair without consulting a stale projection tombstone", async () => {
  const t = task();
  const e = event();
  const state = new FakeState();
  state.eventMappings.set("home:event-1", mapping());
  state.tombstones.set(`home:${t.id}`, { sourceUpdatedAt: t.updated_at });
  const store = new FakeStore();
  const clients = fakeClients({ listedTasks: [t], taskById: new Map([[t.id, t]]), calendarEvents: new Map([[e.id, e]]) });
  const repairs = [];
  const result = await makeReconciler({ state, store, clients, repairs }).reconcile("home");
  assert.equal(result.counts.baseline, 1);
  assert.equal(state.mapping, undefined);
  assert.equal(store.baselines.size, 1);
  assert.equal(repairs.length, 0);
  assert.equal(state.operations.some((x) => x.startsWith("restore-mapping:")), false);
});

test("retained completed Calendar projection is never reactivated by index restoration", async () => {
  const t = task();
  const e = event();
  const state = new FakeState();
  state.eventMappings.set("home:event-1", mapping());
  state.completedProjections.set("home:event-1", {
    profile: "home", taskId: t.id, eventId: e.id, completedAt: "2026-09-04T12:00:00Z",
  });
  const store = new FakeStore();
  const clients = fakeClients({ listedTasks: [t], taskById: new Map([[t.id, t]]), calendarEvents: new Map([[e.id, e]]) });
  const repairs = [];
  const result = await makeReconciler({ state, store, clients, repairs }).reconcile("home");
  assert.equal(result.counts.completed_retained, 1);
  assert.equal(state.mapping, undefined);
  assert.equal(store.baselines.size, 0);
  assert.equal(repairs.length, 0);
  assert.equal(state.audits.some((x) => x.action === "todoist_snapshot_completed_projection_retained"), true);
});

test("completed Calendar projection with a competing task ID blocks relinking", async () => {
  const t = task();
  const e = event();
  const state = new FakeState();
  state.eventMappings.set("home:event-1", mapping());
  state.completedProjections.set("home:event-1", {
    profile: "home", taskId: "other-task", eventId: e.id, completedAt: "2026-09-04T12:00:00Z",
  });
  const store = new FakeStore();
  const clients = fakeClients({ listedTasks: [t], taskById: new Map([[t.id, t]]), calendarEvents: new Map([[e.id, e]]) });
  const result = await makeReconciler({ state, store, clients }).reconcile("home");
  assert.equal(result.counts.conflict, 1);
  assert.equal(state.mapping, undefined);
  assert.equal(state.audits.some((x) => x.action === "todoist_snapshot_reconcile_completed_owner_conflict"), true);
});

test("recurring EVENT correlation recovers without requiring a DynamoDB recurrence link", async () => {
  const t = task();
  const e = event();
  const m = { ...mapping(), recurrenceOwner: "calendar", seriesId: "series-1", masterEventId: "master-1", activeInstanceId: "event-1" };
  const state = new FakeState();
  state.eventMappings.set("home:event-1", m);
  const store = new FakeStore();
  const clients = fakeClients({ listedTasks: [t], taskById: new Map([[t.id, t]]), calendarEvents: new Map([[e.id, e]]) });
  const result = await makeReconciler({ state, store, clients }).reconcile("home");
  assert.equal(result.counts.baseline, 1);
  assert.equal(state.mapping, undefined);
  assert.equal(store.baselines.size, 1);
});

test("recurring EVENT correlation remains provider-native even when a legacy link exists", async () => {
  const t = task();
  const e = event();
  const m = { ...mapping(), recurrenceOwner: "calendar", seriesId: "series-1", masterEventId: "master-1", activeInstanceId: "event-1" };
  const link = {
    profile: "home", owner: "calendar", seriesId: m.seriesId, masterEventId: m.masterEventId,
    activeInstanceId: m.activeInstanceId, eventId: m.eventId, taskId: t.id, updatedAt: m.updatedAt,
  };
  const state = new FakeState();
  state.eventMappings.set("home:event-1", m);
  state.recurrenceLinks.set("home:series-1", link);
  const store = new FakeStore();
  const clients = fakeClients({ listedTasks: [t], taskById: new Map([[t.id, t]]), calendarEvents: new Map([[e.id, e]]) });
  const result = await makeReconciler({ state, store, clients }).reconcile("home");
  assert.equal(result.counts.baseline, 1);
  assert.equal(state.mapping, undefined);
  assert.equal(store.baselines.size, 1);
  assert.equal(clients.metrics.calendarUpdates.length, 0);
  assert.equal(clients.metrics.todoistUpdates.length, 0);
});

test("Calendar shared correlation supersedes a divergent legacy recurrence watermark", async () => {
  const t = task();
  const e = event();
  const m = {
    ...mapping(), recurrenceOwner: "calendar", seriesId: "series-1",
    masterEventId: "master-1", activeInstanceId: "event-1",
    calendarProgressVersion: 1, completedThroughOriginalStart: "2026-09-01",
  };
  const link = {
    profile: "home", owner: "calendar", seriesId: m.seriesId, masterEventId: m.masterEventId,
    activeInstanceId: m.activeInstanceId, eventId: m.eventId, taskId: t.id, updatedAt: m.updatedAt,
    calendarProgressVersion: 1, completedThroughOriginalStart: "2026-08-01",
  };
  const state = new FakeState();
  state.eventMappings.set("home:event-1", m);
  state.recurrenceLinks.set("home:series-1", link);
  const store = new FakeStore();
  const clients = fakeClients({ listedTasks: [t], taskById: new Map([[t.id, t]]), calendarEvents: new Map([[e.id, e]]) });
  const result = await makeReconciler({ state, store, clients }).reconcile("home");
  assert.equal(result.counts.baseline, 1);
  assert.equal(state.mapping, undefined);
  assert.equal(store.baselines.size, 1);
});

test("pending legacy future-only split does not block provider-state reconciliation", async () => {
  const t = task({ id: "split-task", due: { date: "2027-07-01", string: "every 2 years", is_recurring: true } });
  const state = new FakeState();
  state.getFutureSeriesSplitAnyProfile = async () => { throw new Error("legacy split fence must not be read"); };
  const store = new FakeStore();
  const clients = fakeClients({
    listedTasks: [t], taskById: new Map([[t.id, t]]), calendarEvents: new Map(),
  });
  await makeReconciler({ state, store, clients }).reconcile("home");
  assert.equal(clients.metrics.calendarUpdates.length, 0);
  assert.equal(store.putBaselineCalls, 0);
  assert.ok(!state.audits.some((x) => x.action === "todoist_snapshot_future_series_split_pending"));
});

test("legacy DynamoDB-only recurrence rows cannot authorize deletion or retirement", async () => {
  for (const calendarStatus of ["cancelled", "missing"]) {
    const m={...mapping(),seriesId:"task-1",
      masterEventId:"event-1",activeInstanceId:"instance-1"};
    const link={profile:"home",owner:"todoist",seriesId:m.seriesId,taskId:m.taskId,
      eventId:m.eventId,masterEventId:m.masterEventId,activeInstanceId:m.activeInstanceId,
      updatedAt:m.updatedAt};
    const state=new FakeState(m);
    state.recurrenceLinks.set("home:task-1",link);
    const store=new FakeStore(m,baseline(task(),event()));
    const events=new Map(calendarStatus==="cancelled"
      ? [["event-1",event({status:"cancelled"})],["instance-1",event({id:"instance-1",status:"cancelled",recurringEventId:"event-1"})]]
      : []);
    const clients=fakeClients({listedTasks:[],taskById:new Map(),calendarEvents:events});
    let retired=0;
    state.retireDeletedTodoistRecurrenceIfUnchanged=async(current,expected)=>{
      assert.deepEqual(current,m); assert.deepEqual(expected,link);
      retired++;
      state.mapping=undefined;
      state.recurrenceLinks.delete("home:task-1");
      return true;
    };
    const result=await makeReconciler({state,store,clients}).reconcile("home");
    assert.equal(result.counts.deleted_retired,0,calendarStatus);
    assert.equal(retired,0,calendarStatus);
    assert.ok(state.mapping, "unlinked legacy state is preserved until provider identity is verified");
    assert.equal(store.baselines.size,1);
    assert.deepEqual(clients.metrics.todoistUpdates,[]);
    assert.deepEqual(clients.metrics.calendarUpdates,[]);
    assert.deepEqual(clients.metrics.calendarDeletes,[]);
    assert.ok(!state.audits.some(a=>a.action==="todoist_snapshot_reconcile_verified_deletion_retired"));
  }
});

test("Todoist recurrence retirement follows exact provider reads without a legacy link dependency", async () => {
  for (const scenario of ["task-live","calendar-live","link-changed","repair-blocked"]) {
    const m={...mapping(),recurrenceOwner:"todoist",seriesId:"task-1",masterEventId:"event-1"};
    const state=new FakeState(m);
    state.recurrenceLinks.set("home:task-1",{profile:"home",owner:"todoist",seriesId:"task-1",
      taskId:scenario==="link-changed"?"different-task":"task-1",eventId:"event-1",
      masterEventId:"event-1",updatedAt:m.updatedAt});
    if (scenario==="repair-blocked") state.syncBlocked=async()=>true;
    const t=task();
    const tasks=scenario==="task-live"?[t]:[];
    const events=new Map([["event-1",event({status:scenario==="calendar-live"?"confirmed":"cancelled"})]]);
    const clients=fakeClients({listedTasks:tasks,taskById:new Map(tasks.map(x=>[x.id,x])),calendarEvents:events});
    let retired=0;
    state.retireDeletedTodoistRecurrenceIfUnchanged=async()=>{retired++;return true;};
    const result=await makeReconciler({state,store:new FakeStore(m),clients}).reconcile("home");
    const providerPairAbsent = scenario === "link-changed";
    assert.equal(retired,0,scenario);
    assert.equal(result.counts.deleted_retired,providerPairAbsent ? 1 : 0,scenario);
    assert.deepEqual(clients.metrics.todoistUpdates,[]);
    assert.deepEqual(clients.metrics.calendarUpdates,[]);
  }
});

test("verified deletion cleanup reports stored identity and transaction conflicts before retiring provider evidence", async () => {
  for (const [outcome, message] of [
    ["identity_conflict", /verified deletion cleanup found conflicting stored identities/],
    ["transaction_conflict", /verified deletion cleanup hit a transaction conflict/],
    ["deleted", undefined],
  ]) {
    const m = { ...mapping(), projectCommentId: "comment-1" };
    const state = new FakeState(m);
    const store = new FakeStore(m, baseline(task(), event()));
    const clients = fakeClients({ listedTasks: [], taskById: new Map(), calendarEvents: new Map() });
    const calls = [];
    const makePair = clients.factory;
    clients.factory = async profile => {
      const pair = await makePair(profile);
      for (const [provider, method] of [[pair.todoist, "getTask"], [pair.calendar, "getEvent"]]) {
        const read = provider[method];
        provider[method] = async id => {
          calls.push(method);
          return read(id);
        };
      }
      pair.todoist.getComment = async () => ({
        id: m.projectCommentId, project_id: HOME, content: serializeMappingComment(m, HOME),
      });
      pair.todoist.deleteComment = async () => { calls.push("deleteComment"); };
      return pair;
    };
    state.purgeDeletedPairWithOutcome = async input => {
      assert.deepEqual(input, {
        profile: "home", taskId: m.taskId, eventIds: [m.eventId], seriesIds: [],
        verifiedLegacyRecurrenceEventId: m.eventId,
      });
      calls.push("cleanup");
      return { ok: outcome === "deleted", deletedCount: outcome === "deleted" ? 1 : 0, outcome };
    };
    const run = makeReconciler({ state, store, clients }).reconcile("home");
    if (message) {
      assert.equal((await run).counts.blocked, 1);
      assert.deepEqual(calls, ["getTask", "getEvent", "cleanup"]);
      assert.equal(store.baselines.size, 1);
      assert.equal(state.audits.find(a => a.action === "todoist_snapshot_reconcile_cleanup_blocked").detail.cleanupConflict, outcome);
    } else {
      assert.equal((await run).counts.converged, 1);
      assert.deepEqual(calls, ["getTask", "getEvent", "cleanup", "deleteComment"]);
      assert.equal(store.baselines.size, 0);
    }
  }
});

test("cancelled recurring master cleanup retries exactly and never resurrects its deleted relationship",async()=>{
  const m={...mapping(),seriesId:"task-1",masterEventId:"event-1",
    projectCommentId:"recurrence-comment",mappingRevision:4};
  const projectComment={id:m.projectCommentId,project_id:HOME,content:serializeMappingComment(m,HOME)};
  const state=new FakeState(m);
  const store=new FakeStore(m,baseline(task(),event()));
  const calendarEvents=new Map([
    ["event-1",event({status:"cancelled",etag:"master-v1"})],
  ]);
  const clients=fakeClients({listedTasks:[],taskById:new Map(),calendarEvents,projectComment});
  const cleanups=[];
  state.purgeDeletedPairWithOutcome=async input=>{
    cleanups.push(input);
    assert.deepEqual(input,{profile:"home",taskId:"task-1",eventIds:["event-1","event-1"],
      seriesIds:["task-1","event-1"],verifiedLegacyRecurrenceEventId:"event-1",
      verifiedLegacyRecurrenceEventIds:["event-1"]},JSON.stringify(input));
    return cleanups.length===1
      ? {ok:false,deletedCount:0,outcome:"transaction_conflict"}
      : {ok:true,deletedCount:1,outcome:"deleted"};
  };

  const reconciler=makeReconciler({state,store,clients});
  const first=await reconciler.reconcile("home");
  assert.equal(first.counts.blocked,1);
  assert.deepEqual(clients.metrics.commentDeletes,[]);
  assert.equal(store.baselines.size,1);
  assert.equal(state.mapping?.taskId,"task-1");
  const retried=await reconciler.reconcile("home");
  assert.equal(retried.counts.deleted_retired,1);
  assert.equal(cleanups.length,2);
  assert.deepEqual(clients.metrics.commentDeletes,[m.projectCommentId]);
  assert.equal(store.baselines.size,0);
  assert.deepEqual(clients.metrics.todoistUpdates,[]);
  assert.deepEqual(clients.metrics.todoistDeletes,[]);
  assert.deepEqual(clients.metrics.calendarUpdates,[]);
  assert.deepEqual(clients.metrics.calendarDeletes,[]);
});

test("a completed task without an exact Calendar pair is deferred before deletion cleanup", async () => {
  const m = mapping();
  const completed = task({ is_completed: true });
  const state = new FakeState(m);
  const clients = fakeClients({
    listedTasks: [], taskById: new Map([[m.taskId, completed]]), calendarEvents: new Map(),
  });
  let cleanups = 0;
  state.purgeDeletedPairWithOutcome = async input => {
    cleanups++;
    assert.equal(input.verifiedLegacyRecurrenceEventId, undefined);
    return { ok: true, deletedCount: 0, outcome: "already_absent" };
  };
  const result = await makeReconciler({ state, store: new FakeStore(m), clients }).reconcile("home");
  assert.equal(result.counts.blocked, 1);
  assert.equal(cleanups, 0);
  assert.deepEqual(clients.metrics.todoistDeletes, []);
  assert.equal(state.mapping?.eventId, m.eventId);
});

test("verified completed standalone retirement ignores legacy receipt-time drift", async () => {
  const completedAt = new Date(Date.now() - 30 * 86400000).toISOString();
  const m = { ...mapping(), projectCommentId: "comment-1", mappingRevision: 3 };
  const completed = task({ is_completed: true, completed_at: completedAt });
  const e = event({ etag: "stable-event-version" });
  const state = new FakeState(m);
  enableFreshStandaloneFence(state);
  const proof = { profile: "home", taskId: m.taskId, eventId: m.eventId, completedAt };
  state.completedPair = {
    event: { ...proof, completedAt: new Date(Date.parse(completedAt) + 618).toISOString() },
    task: { ...proof, completedAt: new Date(Date.parse(completedAt) + 1185).toISOString() },
  };
  const projectComment = { id: m.projectCommentId, project_id: HOME, content: serializeMappingComment(m, HOME) };
  const clients = fakeClients({ listedTasks: [completed], taskById: new Map([[m.taskId, completed]]),
    calendarEvents: new Map([[e.id, e]]), projectComment });
  const result = await makeReconciler({ state, store: new FakeStore(m), clients }).reconcile("home");
  assert.equal(result.counts.completed_retired, 1);
  assert.deepEqual(clients.metrics.commentDeletes, [m.projectCommentId]);
  assert.deepEqual(clients.metrics.calendarDeletes, []);
  assert.deepEqual(clients.metrics.todoistDeletes, []);
  assert.deepEqual(clients.metrics.todoistUpdates, []);
});

test("retires a completed one-off mapped only by its exact project comment to a historical occurrence", async () => {
  const completedAt = new Date(Date.now() - 30 * 86400000).toISOString();
  const occurrenceStart = new Date(Date.now() - 40 * 86400000).toISOString();
  const m = { ...mapping(), projectCommentId: "occurrence-comment-v3", mappingRevision: 3,
    calendarId: profiles.home.calendarId, updatedAt: new Date(Date.now() - 35 * 86400000).toISOString() };
  const completed = task({ is_completed: true, completed_at: completedAt, due: { date: occurrenceStart, is_recurring: false } });
  const active = task({ id: "active-series-task", is_completed: false, completed_at: null,
    due: { date: new Date(Date.now() + 30 * 86400000).toISOString(), is_recurring: true } });
  const occurrence = event({ id: m.eventId, etag: "occ-v1", recurringEventId: "master-event",
    originalStartTime: { dateTime: occurrenceStart }, start: { dateTime: occurrenceStart },
    extendedProperties: { shared: { taskId: m.taskId, syncProfile: "home", syncCalendarId: profiles.home.calendarId } } });
  const master = { id: "master-event", status: "confirmed", iCalUID: "calendar-series-ical",
    recurrence: ["RRULE:FREQ=WEEKLY"], etag: "master-v1",
    extendedProperties: { shared: { taskId: active.id, syncTaskId: active.id,
      syncProfile: "home", syncCalendarId: profiles.home.calendarId } } };
  const projectComment = { id: m.projectCommentId, project_id: HOME, content: serializeMappingComment(m, HOME) };
  const state = new FakeState(m);
  // Legacy completion evidence may have only the event row and no recurrence
  // identity; the fresh occurrence/master/owner reads above are authoritative.
  state.completedPair = { event: { profile: "home", taskId: completed.id, eventId: m.eventId, completedAt }, task: undefined };
  state.mutationAllowed = async () => true;
  const clients = fakeClients({ listedTasks: [completed], taskById: new Map([[completed.id, completed], [active.id, active]]),
    calendarEvents: new Map([[occurrence.id, occurrence], [master.id, master]]), projectComment });
  const result = await makeReconciler({ state, store: new FakeStore(m), clients }).reconcile("home");
  assert.equal(result.counts.completed_retired, 1, JSON.stringify({ counts: result.counts, audits: state.audits }));
  assert.equal(state.occurrenceRetirement.mapping.masterEventId, master.id);
  assert.equal(state.occurrenceRetirement.mapping.seriesId, master.iCalUID);
  assert.equal(state.occurrenceRetirement.mapping.originalStart, occurrenceStart);
  assert.deepEqual(clients.metrics.commentDeletes, [m.projectCommentId]);
  assert.deepEqual(clients.metrics.calendarDeletes, []);
  assert.deepEqual(clients.metrics.calendarUpdates, []);
  assert.deepEqual(clients.metrics.todoistDeletes, []);
  assert.deepEqual(clients.metrics.todoistUpdates, []);
  assert.deepEqual(clients.metrics.comments, []);
});

for (const shape of [
  { name: "legacy rows, active owner inherited from the master", storedMapping: true, marker: "none", owner: "inherited" },
  { name: "comment-only mapping, event-only completion marker", storedMapping: false, marker: "event", owner: "inherited" },
  { name: "legacy rows, occurrence-owned task without a Todoist series owner", storedMapping: true, marker: "none", owner: "historical" },
  { name: "newer provider comment repairs a missing legacy revision", storedMapping: true, marker: "none", owner: "historical", refreshComment: true },
  { name: "exact deleted provider comment repairs a missing legacy revision", storedMapping: true, marker: "none", owner: "historical", refreshComment: true, deletedComment: true },
  { name: "legacy rows and partial completion markers without a Todoist series owner", storedMapping: true, marker: "partial", owner: "historical" },
  { name: "partial legacy marker with a small provider timestamp skew", storedMapping: true, marker: "partial-skew", owner: "historical" },
  { name: "partial legacy marker with an unverified timestamp skew", storedMapping: true, marker: "partial-mismatch", owner: "historical" },
  { name: "Todoist row label and Calendar comment label", storedMapping: true, marker: "legacy-owner-todoist",
    owner: "inherited", mappingOwner: "todoist", commentOwner: "calendar", markerOwner: "todoist" },
  { name: "Calendar row label and Todoist comment label", storedMapping: true, marker: "legacy-owner-calendar",
    owner: "inherited", mappingOwner: "calendar", commentOwner: "todoist", markerOwner: "todoist" },
]) {
  test(`retires verified historical occurrence ownership: ${shape.name}`, async () => {
    const completedAt = new Date(Date.now() - 30 * 86400000).toISOString();
    const occurrenceStart = new Date(Date.now() - 40 * 86400000).toISOString();
    const active = task({ id: "active-series-task", is_completed: false, completed_at: null,
      due: { date: new Date(Date.now() + 30 * 86400000).toISOString(), is_recurring: true } });
    const m = { ...mapping(), eventId: `occurrence-${shape.marker}-${shape.owner}`,
      projectCommentId: `comment-${shape.marker}-${shape.owner}`, mappingRevision: 25,
      calendarId: profiles.home.calendarId, recurrenceId: "master-event", masterEventId: "master-event",
      seriesId: "calendar-series-ical", originalStart: occurrenceStart,
      ...(shape.mappingOwner ? { recurrenceOwner: shape.mappingOwner } : {}),
      updatedAt: new Date(Date.now() - 2 * 86400000).toISOString() };
    const completed = task({ id: `completed-${shape.marker}-${shape.owner}`, is_completed: true,
      completed_at: completedAt, due: { date: occurrenceStart, is_recurring: false } });
    m.taskId = completed.id;
    const providerMapping = shape.refreshComment
      ? { ...m, updatedAt: new Date(Date.now() - 86400000).toISOString() } : m;
    const legacyMapping = shape.refreshComment
      ? { ...m, mappingRevision: undefined, updatedAt: new Date(Date.now() - 3 * 86400000).toISOString() } : m;
    const occurrenceShared = shape.owner === "inherited"
      ? { taskId: active.id, syncTaskId: active.id, syncProfile: "home", syncCalendarId: profiles.home.calendarId }
      : { taskId: completed.id, syncProfile: "home", syncCalendarId: profiles.home.calendarId,
        syncMasterEventId: m.masterEventId, syncSeriesId: m.seriesId };
    const occurrence = event({ id: m.eventId, etag: `occ-${shape.marker}-${shape.owner}`,
      recurringEventId: m.masterEventId, originalStartTime: { dateTime: occurrenceStart },
      start: { dateTime: occurrenceStart }, extendedProperties: { shared: occurrenceShared } });
    const master = { id: m.masterEventId, status: "confirmed", iCalUID: m.seriesId,
      recurrence: ["RRULE:FREQ=WEEKLY"], etag: `master-${shape.marker}-${shape.owner}`,
      extendedProperties: { shared: shape.owner === "inherited"
        ? { taskId: active.id, syncTaskId: active.id, syncProfile: "home", syncCalendarId: profiles.home.calendarId }
        : {} } };
    let projectCommentContent = serializeMappingComment(providerMapping, HOME);
    if (shape.commentOwner) {
      const separator = projectCommentContent.indexOf("\n");
      const payload = JSON.parse(projectCommentContent.slice(separator + 1));
      payload.recurrenceOwner = shape.commentOwner;
      projectCommentContent = `${projectCommentContent.slice(0, separator)}\n${JSON.stringify(payload)}`;
    }
    const projectComment = { id: m.projectCommentId, project_id: HOME, content: projectCommentContent,
      ...(shape.deletedComment ? { is_deleted: true } : {}) };
    const state = new FakeState(shape.storedMapping ? legacyMapping : undefined);
    state.mutationAllowed = async () => true;
    if (shape.marker === "event") state.completedPair = { event: {
      profile: "home", taskId: completed.id, eventId: m.eventId, completedAt,
    } };
    if (shape.marker.startsWith("partial")) {
      const markerTime = new Date(Date.parse(completedAt) + (shape.marker === "partial-skew" ? 1500
        : shape.marker === "partial-mismatch" ? 5000 : 0)).toISOString();
      state.completedPair = {
        event: { profile: "home", taskId: completed.id, eventId: m.eventId, completedAt: markerTime },
        task: { profile: "home", taskId: completed.id, eventId: m.eventId, completedAt: markerTime },
      };
    }
    if (shape.marker.startsWith("legacy-owner")) {
      const legacyMarker = { profile: "home", taskId: completed.id, eventId: m.eventId, completedAt,
        recurrenceOwner: shape.markerOwner, seriesId: m.seriesId, masterEventId: m.masterEventId,
        originalStart: m.originalStart };
      state.completedPair = { event: { ...legacyMarker }, task: { ...legacyMarker } };
    }
    const store = new FakeStore(shape.storedMapping ? legacyMapping : undefined);
    const taskById = new Map([[completed.id, completed], ...(shape.owner === "inherited" ? [[active.id, active]] : [])]);
    const clients = fakeClients({ listedTasks: [completed], taskById,
      calendarEvents: new Map([[occurrence.id, occurrence], [master.id, master]]), projectComment });
    if (shape.refreshComment) {
      const factory = clients.factory;
      let mappingInventoryReads = 0;
      clients.factory = async profile => {
        const pair = await factory(profile);
        if (profile === "home") {
          const list = pair.todoist.listProjectComments;
          pair.todoist.listProjectComments = async projectId => {
            mappingInventoryReads += 1;
            if (mappingInventoryReads === 1) return [];
            return list(projectId);
          };
        }
        return pair;
      };
    }
    const result = await makeReconciler({ state, store, clients }).reconcile("home");
    const shouldRetire = shape.marker !== "partial-mismatch";
    assert.equal(result.counts.completed_retired, shouldRetire ? 1 : 0,
      JSON.stringify({ counts: result.counts, audits: state.audits }));
    assert.deepEqual(clients.metrics.commentDeletes, shouldRetire && !shape.deletedComment ? [m.projectCommentId] : []);
    assert.deepEqual(clients.metrics.calendarDeletes, []);
    assert.deepEqual(clients.metrics.calendarUpdates, []);
    assert.deepEqual(clients.metrics.todoistDeletes, []);
    assert.deepEqual(clients.metrics.todoistUpdates, []);
    if (shouldRetire) {
      assert.equal(state.occurrenceRetirement.mapping.eventId, m.eventId);
      assert.equal(state.occurrenceRetirement.mapping.seriesId, m.seriesId);
      if (shape.marker.startsWith("legacy-owner")) {
        assert.equal(state.completedProjections.get(`home:${m.eventId}`).recurrenceOwner, undefined);
      }
    } else assert.equal(state.occurrenceRetirement, undefined);
  });
}

test("active-only absence with two different historical completion timestamps still retires", async () => {
  const completedAt = new Date(Date.now() - 30 * 86400000).toISOString();
  const m = { ...mapping(), projectCommentId: "comment-1", mappingRevision: 3 };
  const e = event();
  const state = new FakeState(m);
  const proof = { profile: "home", taskId: m.taskId, eventId: m.eventId, completedAt };
  state.completedPair = { event: proof, task: { ...proof, completedAt: new Date(Date.parse(completedAt) + 1185).toISOString() } };
  const projectComment = { id: m.projectCommentId, project_id: HOME, content: serializeMappingComment(m, HOME) };
  const clients = fakeClients({ listedTasks: [], taskById: new Map(), calendarEvents: new Map([[e.id, e]]), projectComment });
  const result = await makeReconciler({ state, store: new FakeStore(m), clients }).reconcile("home");
  assert.equal(result.counts.completed_retired, 1);
  assert.deepEqual(clients.metrics.calendarDeletes, []);
  assert.deepEqual(clients.metrics.todoistUpdates, []);
});

for (const variant of ["missing-tags", "foreign-tag", "missing-proof", "duplicate-comment", "calendar-version-changed", "calendar-version-changed-after-delete"]) {
  test(`completed provider-native mapping with absent legacy tags: ${variant}`, async () => {
    const completedAt = new Date(Date.now() - 30 * 86400000).toISOString();
    const m = { ...mapping(), projectCommentId: "comment-1", mappingRevision: 11 };
    const proof = { profile: "home", taskId: m.taskId, eventId: m.eventId, completedAt };
    const state = new FakeState(m);
    if (variant !== "missing-proof") {
      state.completedPair = { event: proof, task: proof };
      state.completedProjections.set(`home:${m.eventId}`, proof);
    }
    const completed = task({ is_completed: true, completed_at: completedAt });
    const e = event({ etag: "v1", extendedProperties: { shared: variant === "foreign-tag" ? { taskId: "foreign-task" } : {} } });
    const projectComment = { id: m.projectCommentId, project_id: HOME, content: serializeMappingComment(m, HOME) };
    enableFreshStandaloneFence(state, () => { if (variant === "calendar-version-changed") e.etag = "v2"; });
    const clients = fakeClients({ listedTasks: [completed], taskById: new Map([[m.taskId, completed]]),
      calendarEvents: new Map([[e.id, e]]), projectComment });
    const factory = clients.factory;
    clients.factory = async profile => {
      const pair = await factory(profile);
      pair.todoist.listProjectComments = async projectId => projectId !== HOME || projectComment.is_deleted ? [] : [
        structuredClone(projectComment), ...(variant === "duplicate-comment"
          ? [{ ...projectComment, id: "different-comment" }] : [])];
      if (variant === "calendar-version-changed-after-delete") {
        const deleteComment = pair.todoist.deleteComment;
        pair.todoist.deleteComment = async id => { await deleteComment(id); e.etag = "v2"; };
      }
      return pair;
    };
    const result = await makeReconciler({ state, store: new FakeStore(m), clients }).reconcile("home");
    const shouldRetire = ["missing-tags", "missing-proof"].includes(variant);
    assert.equal(result.counts.completed_retired, shouldRetire ? 1 : 0);
    if (shouldRetire) assert.equal(result.counts.blocked, 0);
    else assert.ok(result.counts.blocked >= 1);
    assert.deepEqual(clients.metrics.calendarDeletes, []);
    assert.deepEqual(clients.metrics.todoistDeletes, []);
    assert.deepEqual(clients.metrics.commentDeletes, shouldRetire || variant === "calendar-version-changed-after-delete" ? [m.projectCommentId] : []);
  });
}

for (const scenario of ["safe", "scoped_project_only", "mutation_suppressed", "identity_conflict", "live_occurrence", "foreign_comment", "foreign_profile"]) {
  test(`obsolete legacy occurrence alias: ${scenario}; unrelated candidates continue across chunks`, async () => {
    const master = { ...mapping(), taskId: "alias-task", eventId: "legacy-master", projectCommentId: "master-comment", mappingRevision: 1,
      updatedAt: "2026-10-12T12:00:00Z" };
    const alias = { ...master, eventId: "legacy-master_20261003", projectCommentId: "alias-comment",
      updatedAt: "2026-09-09T12:00:00Z" };
    const other = { ...mapping(), taskId: "other-task", eventId: "other-event", projectCommentId: "other-comment", mappingRevision: 1 };
    const comments = [master,alias,other].map(m=>({id:m.projectCommentId,project_id:HOME,content:serializeMappingComment(m,HOME)}));
    if (scenario==="scoped_project_only") for(const c of comments)delete c.project_id;
    const foreign={id:"foreign-profile",project_id:WORK,content:serializeMappingComment({...alias,profile:"work",projectId:WORK},WORK)};
    if (scenario==="foreign_comment") comments.push({id:"foreign",project_id:HOME,
      content:serializeMappingComment({...alias,taskId:"foreign-task"},HOME)});
    const otherTask = task({id:other.taskId});
    const masterEvent=event({id:master.eventId,status:"cancelled",etag:"master-v1",extendedProperties:{shared:{
      taskId:scenario==="identity_conflict"?"foreign-task":master.taskId}}});
    const events = new Map([[master.eventId,masterEvent],[other.eventId,event({id:other.eventId,extendedProperties:{shared:{taskId:other.taskId}}})]]);
    if (scenario==="live_occurrence") events.set(alias.eventId,event({id:alias.eventId,recurringEventId:master.eventId}));
    const state = new FakeState(master);
    state.mutationAllowed=async()=>true;
    const safe=["safe","scoped_project_only"].includes(scenario);
    let legacyRetirementCalls=0;
    state.purgeObsoleteLegacyOccurrenceAlias=async ()=>{
      legacyRetirementCalls++;throw new Error("normal reconciliation must not use legacy retirement state");
    };
    if(scenario==="mutation_suppressed")state.mutationAllowed=async()=>false;
    const clients=fakeClients({listedTasks:[otherTask],taskById:new Map([[otherTask.id,otherTask]]),calendarEvents:events});
    const factory=clients.factory;
    clients.factory=async profile=>{
      const pair=await factory(profile);
      pair.todoist.listProjectComments=async project=>structuredClone(project===HOME?comments:scenario==="foreign_profile"&&project===WORK?[foreign]:[]);
      pair.todoist.getComment=async id=>structuredClone(comments.find(c=>c.id===id));
      pair.todoist.deleteComment=async id=>{clients.metrics.commentDeletes.push(id);comments.splice(comments.findIndex(c=>c.id===id),1);};
      return pair;
    };
    const store=new FakeStore();
    const reconciler=makeReconciler({state,store,clients});
    const first=await reconciler.reconcile("home",undefined,1);
    assert.equal(first.processedCandidates,1);
    assert.equal(first.counts.deleted_retired,safe?1:0);
    assert.equal(first.counts.blocked,safe?0:1);
    assert.equal(legacyRetirementCalls,0);
    assert.equal(first.continuation.afterTaskId,master.taskId);
    if (scenario==="foreign_comment"||scenario==="foreign_profile") assert.ok(state.audits.some(a=>a.detail.reason===(scenario==="foreign_comment"?"alias_comment_related_count_not_two":"alias_comment_foreign_claim")));
    if (scenario!=="foreign_comment") {
      const second=await reconciler.reconcile("home",first.continuation,1);
      assert.equal(second.processedCandidates,1);
      assert.equal(second.counts.baseline+second.counts.noop,1);
    }
    assert.deepEqual(clients.metrics.commentDeletes,safe?["alias-comment"]:[]);
    assert.ok(comments.some(c=>c.id==="master-comment"));
    assert.deepEqual(clients.metrics.calendarDeletes,[]);
    assert.deepEqual(clients.metrics.todoistDeletes,[]);
  });
}

test("active future occurrence alias matching the canonical recurring mapping is a no-op", async () => {
  const masterId = "recurring-master";
  const activeInstanceId = `${masterId}_20991212`;
  const taskId = "recurring-task";
  const seriesId = "recurring-series";
  const canonical = {
    ...mapping(), profile: "home", projectId: HOME, taskId, eventId: masterId,
    projectCommentId: "master-comment", mappingRevision: 7, seriesId,
    masterEventId: masterId, activeInstanceId,
  };
  const active = {
    ...canonical, eventId: activeInstanceId, projectCommentId: "active-comment",
  };
  const projectComment = {
    id: active.projectCommentId, project_id: HOME, content: serializeMappingComment(active, HOME),
  };
  const recurringTask = task({ id: taskId,
    due: { date: "2099-12-12", string: "every year", is_recurring: true } });
  const masterEvent = event({ id: masterId, status: "confirmed", summary: recurringTask.content,
    start: { date: "2099-12-12" }, end: { date: "2099-12-13" }, recurrence: ["RRULE:FREQ=YEARLY"],
    extendedProperties: { shared: { taskId, syncTaskId: taskId, syncProfile: "home",
      syncCalendarId: profiles.home.calendarId, syncEventId: masterId, syncMasterEventId: masterId,
      syncSeriesId: seriesId, syncActiveInstanceId: activeInstanceId } } });
  const activeEvent = event({ id: activeInstanceId, recurringEventId: masterId,
    originalStartTime: { date: "2099-12-12" }, start: { date: "2099-12-12" }, end: { date: "2099-12-13" } });
  const state = new FakeState(canonical);
  state.getMappingByTask = async () => { throw new Error("active occurrence repair must not read DynamoDB mapping state"); };
  state.purgeObsoleteLegacyOccurrenceAlias = async () => {
    throw new Error("the active occurrence must not enter obsolete-alias cleanup");
  };
  const store = new FakeStore();
  const clients = fakeClients({ listedTasks: [recurringTask], taskById: new Map([[taskId, recurringTask]]),
    calendarEvents: new Map([[masterId, masterEvent], [activeInstanceId, activeEvent]]), projectComment });

  const result = await makeReconciler({ state, store, clients }).reconcile("home");

  assert.equal(result.counts.noop, 1, JSON.stringify(result.counts));
  assert.equal(result.counts.blocked, 0);
  assert.deepEqual(clients.metrics.todoistUpdates, []);
  assert.deepEqual(clients.metrics.calendarUpdates, []);
  assert.deepEqual(clients.metrics.calendarDeletes, []);
  assert.deepEqual(clients.metrics.commentDeletes, []);
});

for(const scenario of ["safe","reopened","recurring","young","foreign_claim","calendar_410","calendar_live","state_conflict","changed_comment"]){
  test("missing Calendar completed comment: "+scenario,async()=>{
    const m={...mapping(),projectCommentId:"obsolete-comment",mappingRevision:1,updatedAt:"2020-01-01T00:00:00Z"};
    const done=task({is_completed:true,completed_at:scenario==="young"?new Date().toISOString():"2020-01-02T00:00:00Z",
      due:{date:"2020-01-01",is_recurring:scenario==="recurring"}});
    let comment={id:m.projectCommentId,project_id:HOME,content:serializeMappingComment(m,HOME)};
    let deletes=0,leases=0,releases=0,reads=0;
    const state={async mutationAllowed(){return true;},async syncBlocked(){return false;},
      async fenceMissingCalendarCompletedComment(_m,_at,token){leases++;return scenario==="state_conflict"?undefined:token||"lease";},
      async endMappingRetirement(){releases++;}};
    const pair={todoist:{
      async listProjectComments(project){return project===HOME?(comment?[comment]:[]):scenario==="foreign_claim"?[comment]:[];},
      async getTask(){reads++;return scenario==="reopened"?{...done,is_completed:false}:done;},
      async getComment(){return scenario==="changed_comment"?{...comment,content:"changed"}:comment;},
      async deleteComment(){deletes++;comment=undefined;}
    },calendar:{async getEvent(){if(scenario==="calendar_live")return event();throw Object.assign(new Error("gone"),{status:scenario==="calendar_410"?410:404});}}};
    const reconciler=new SnapshotReconciler(state,async()=>pair);
    assert.equal(await reconciler.retireMissingCalendarCompletedComment("home",m,done,pair),scenario==="safe");
    assert.equal(deletes,scenario==="safe"?1:0);
    if(scenario==="safe"){assert.equal(leases,2);assert.equal(releases,1);assert.ok(reads>=2);}
  });
}

for(const scenario of ["young","mature","foreign_claim","reopened","missing_tag","changed_version","alternate_tag","canonical","canonical_changed","canonical_mismatch","contradictory_tag","future_observation","invalid_observation","missing_observation","wrong_version","reservation_conflict","grace_evidence_changed"]){
  test("commentless legacy orphan: "+scenario,async()=>{
    const m={profile:"home",taskId:"legacy-orphan",eventId:"legacy-event",updatedAt:"2020-01-01T00:00:00Z"};
    const old="2020-01-01T00:00:00Z",start={date:"2020-01-01"};
    let candidate,retired=0,released=0,reads=0,canonicalReads=0,reservations=0;const diagnostics=[];
    const state={async syncBlocked(){return false;},async audit(_p,_e,d){diagnostics.push(d.reason);},
      async commentlessOrphanCanonicalFingerprint(_m,title,date){assert.equal(title,"task");assert.equal(date,"2020-01-01");canonicalReads++;return scenario==="canonical"?"a".repeat(64):scenario==="canonical_changed"?(canonicalReads===1?"a":"b").repeat(64):undefined;},
      async recordOrphanRetirementCandidate(_m,version){
        if(scenario==="missing_observation")return;
        const firstAbsentAt=scenario==="future_observation"?new Date(Date.now()+60_000).toISOString():scenario==="invalid_observation"?"invalid":
          ["young","reservation_conflict","grace_evidence_changed"].includes(scenario)?new Date().toISOString():old;
        candidate={firstAbsentAt,calendarVersion:scenario==="wrong_version"?"foreign":version};
      },
      async getOrphanRetirementCandidate(){return candidate;},async clearOrphanRetirementCandidate(){candidate=undefined;},
      async beginMappingRetirement(){reservations++;return scenario==="reservation_conflict"?undefined:"lease";},async endMappingRetirement(){released++;},
      async retireConfirmedOrphanStandaloneMapping(){retired++;return true;}};
    const claim={id:"foreign",project_id:WORK,content:serializeMappingComment({...m,profile:"work",projectId:WORK,mappingRevision:1},WORK)};
    const pair={todoist:{async getTask(){if(scenario==="reopened")return task({id:m.taskId});throw Object.assign(new Error("gone"),{status:404});},
      async listProjectComments(project){return scenario==="foreign_claim"&&project===WORK?[claim]:[];}},
      calendar:{async getEvent(){reads++;return event({id:m.eventId,start,etag:["changed_version","grace_evidence_changed"].includes(scenario)&&reads>1?"v2":"v1",
        extendedProperties:{shared:scenario==="alternate_tag"?{syncTaskId:m.taskId}:scenario==="contradictory_tag"?{taskId:m.taskId,syncTaskId:"foreign"}:["missing_tag","canonical","canonical_changed","canonical_mismatch"].includes(scenario)?{}:{taskId:m.taskId}}});}}};
    const reconciler=new SnapshotReconciler(state,async()=>pair);
    const success=["mature","alternate_tag","canonical"].includes(scenario);
    assert.equal(await reconciler.reconcileCommentlessLegacyOrphan("home",m,pair),success?"orphan_retired":scenario==="young"?"orphan_grace_pending":"blocked");
    assert.equal(retired,success?1:0);
    if(success||scenario==="young")assert.equal(released,1);
    if(scenario==="young"){assert.equal(reservations,1);assert.ok(diagnostics.includes("seven_day_absence_grace"));}
    if(["future_observation","invalid_observation","missing_observation","wrong_version"].includes(scenario)){assert.equal(reservations,0);assert.ok(diagnostics.includes("legacy_mapping_identity_unverified"));}
    if(scenario==="reservation_conflict")assert.ok(diagnostics.includes("legacy_orphan_retirement_reservation_conflict"));
    if(scenario==="grace_evidence_changed")assert.ok(diagnostics.includes("legacy_orphan_evidence_changed"));
    if(scenario==="canonical_mismatch")assert.ok(diagnostics.includes("legacy_orphan_canonical_evidence_unverified"));
    if(scenario==="contradictory_tag")assert.ok(diagnostics.includes("legacy_orphan_calendar_identity_conflict"));
    if(scenario==="canonical_changed")assert.ok(diagnostics.includes("legacy_orphan_evidence_changed"));
    if(scenario==="foreign_claim"||scenario==="reopened"||scenario==="missing_tag"||scenario==="changed_version")assert.equal(candidate,undefined);
  });
}

for(const scenario of ["cancelled","changed_version","foreign_tag","recurring","restored","state_conflict","delete_retry"]){
  test("cancelled Calendar completed comment: "+scenario,async()=>{
    const m={...mapping(),projectCommentId:"cancelled-comment",mappingRevision:1,updatedAt:"2020-01-01T00:00:00Z"};
    const done=task({id:m.taskId,is_completed:true,completed_at:"2020-01-02T00:00:00Z",due:{date:"2020-01-01",is_recurring:false}});
    let comment={id:m.projectCommentId,project_id:HOME,content:serializeMappingComment(m,HOME)};
    let deletes=0,reads=0,cleans=0,releases=0,fail=scenario==="delete_retry";
    const state={async mutationAllowed(){return true;},async syncBlocked(){return false;},
      async fenceMissingCalendarCompletedComment(_m,_at,token,version){
        assert.equal(version,"cancelled:v1");
        if(token){if(scenario==="state_conflict")return undefined;cleans++;}
        return token||"lease";
      },async endMappingRetirement(){releases++;}};
    const pair={todoist:{async listProjectComments(p){return p===HOME&&comment?[comment]:[];},async getTask(){return done;},
      async getComment(){return comment;},async deleteComment(){assert.ok(cleans>0,"metadata first");if(fail){fail=false;throw Error("interrupted");}deletes++;comment=undefined;}},
      calendar:{async getEvent(){reads++;return event({id:m.eventId,status:scenario==="restored"?"confirmed":"cancelled",
        etag:scenario==="changed_version"&&reads>1?"v2":"v1",
        recurringEventId:scenario==="recurring"?"master":undefined,
        extendedProperties:{shared:scenario==="foreign_tag"?{taskId:"foreign"}:{}}});}}};
    const reconciler=new SnapshotReconciler(state,async()=>pair);
    if(scenario==="delete_retry"){
      await assert.rejects(()=>reconciler.retireMissingCalendarCompletedComment("home",m,done,pair,true),/interrupted/);
      assert.ok(comment);assert.equal(releases,1);
    }
    const success=scenario==="cancelled"||scenario==="delete_retry";
    assert.equal(await reconciler.retireMissingCalendarCompletedComment("home",m,done,pair,true),success);
    assert.equal(deletes,success?1:0);
  });
}

for(const scenario of ["verified","competing_state","changed_comment","foreign_calendar_tag","mature_failure","foreign_project_claim"]){
  test("comment-backed orphan grace reporting: "+scenario,async()=>{
    const m={...mapping(),projectCommentId:"comment-1",mappingRevision:1};
    const oldEvent=event({start:{date:"2020-01-01"},etag:"v1",
      extendedProperties:{shared:{taskId:m.taskId,...(scenario==="foreign_calendar_tag"?{syncTaskId:"other"}:{})}}});
    const state=new FakeState(m);
    state.beginMappingRetirement=async()=>scenario==="competing_state"||scenario==="mature_failure"?undefined:"lease";
    state.endMappingRetirement=async()=>{};
    if(scenario==="mature_failure")state.orphanCandidates.set(`home:${m.taskId}:${m.eventId}`,{
      firstAbsentAt:"2020-01-02T00:00:00Z",mappingUpdatedAt:m.updatedAt,calendarVersion:"v1"});
    const comment={id:m.projectCommentId,project_id:HOME,content:serializeMappingComment(scenario==="changed_comment"?{...m,eventId:"foreign"}:m,HOME)};
    const foreign={id:"foreign-comment",project_id:WORK,content:serializeMappingComment({...m,profile:"work",projectId:WORK},WORK)};
    const clients=fakeClients({listedTasks:[],taskById:new Map(),calendarEvents:new Map([[oldEvent.id,oldEvent]]),projectComment:comment});
    const factory=async p=>{const pair=await clients.factory(p);pair.todoist.listProjectComments=async project=>project===HOME?[comment]:scenario==="foreign_project_claim"&&project===WORK?[foreign]:[];return pair;};
    // Call mapped path directly, so provider inventory cannot change the
    // original legacy candidate used by this test.
    const reconciler=new SnapshotReconciler(state,factory,new FakeStore(m),async()=>{},async()=>{});
    const result=await reconciler.reconcileMapping("home",m,undefined,await factory("home"));
    assert.equal(result,scenario==="verified"?"orphan_grace_pending":"blocked");
    assert.deepEqual(clients.metrics.commentDeletes,[]);
    assert.deepEqual(clients.metrics.calendarDeletes,[]);
    assert.deepEqual(clients.metrics.todoistDeletes,[]);
  });
}
for(const scenario of ["young","young_conflict","young_reservation_conflict","young_truncated","pruned","prune_failed","foreign_history"]){
  test("finite-series automatic cleanup reporting: "+scenario,async()=>{
    const young=scenario.startsWith("young");
    const completedAt=new Date(Date.now()-(young?60_000:30*86400_000)).toISOString();
    const m={...mapping(),calendarId:profiles.home.calendarId,projectCommentId:"comment-1",mappingRevision:4,
      seriesId:"finite-series",masterEventId:"event-1"};
    const done=task({is_completed:true,completed_at:completedAt,due:{date:"2020-01-01",is_recurring:false}});
    const projection={profile:"home",taskId:m.taskId,eventId:m.eventId,completedAt,seriesId:m.seriesId,
      masterEventId:m.masterEventId,terminalVerified:true};
    const certificate={profile:"home",seriesId:m.seriesId,masterEventId:m.masterEventId,
      terminalCompletedAt:completedAt,terminalEventId:m.eventId};
    const state=new FakeState(m);
    state.seriesEvidence={certificate,projections:[scenario==="foreign_history"?{...projection,masterEventId:"other"}:projection],
      hasMore:["young_truncated","pruned","prune_failed","foreign_history"].includes(scenario)};
    if(scenario==="young_conflict")state.completedPair={event:{...projection,reopenedAt:completedAt}};
    state.beginMappingRetirement=async()=>scenario==="young_reservation_conflict"?undefined:"lease";
    state.endMappingRetirement=async()=>{};
    state.pruneCompletedSeriesTaskHistoryBatch=async()=>scenario==="pruned";
    const comment={id:m.projectCommentId,project_id:HOME,content:serializeMappingComment(m,HOME)};
    const e=event();
    const clients=fakeClients({listedTasks:[done],taskById:new Map([[done.id,done]]),calendarEvents:new Map([[e.id,e]]),projectComment:comment});
    const reconciler=makeReconciler({state,store:new FakeStore(m),clients});
    const outcome=await reconciler.retireCompletedSeriesCandidate("home",m,await clients.factory("home"));
    assert.equal(outcome,scenario==="young"?"completed_retained":scenario==="pruned"?"series_history_prune_pending":"blocked");
    assert.deepEqual(clients.metrics.commentDeletes,[]);
    assert.deepEqual(clients.metrics.calendarDeletes,[]);
    assert.deepEqual(clients.metrics.todoistDeletes,[]);
  });
}


// #642: the project comment is the provider-owned mapping, even when the
// legacy indexes have expired or its historical receipt time has drifted.
function freshStandaloneRecoveryFixture({ inactiveComment = false, untagged = true,
  denyCommit = false, reopenUnderFence = false, replaceCommentUnderFence = false,
  competingClaim = false, failFirstDelete = false, missingDirect = false } = {}) {
  const completedAt = new Date(Date.now() - 30 * 86400000).toISOString();
  const updatedAt = new Date(Date.now() - 10 * 86400000).toISOString();
  const m = { ...mapping(), projectCommentId: "comment-1", mappingRevision: 13, updatedAt };
  const t = task({ is_completed: true, completed_at: completedAt });
  const e = event({ etag: "stable-calendar-etag", ...(untagged ? { extendedProperties: { shared: {} } } : {}) });
  const comment = { id: "comment-1", project_id: HOME,
    content: serializeMappingComment({ ...m, updatedAt: inactiveComment ? completedAt : updatedAt }, HOME),
    is_deleted: inactiveComment };
  const state = new FakeState(m);
  let reserved = false;
  const operations = [];
  state.mutationAllowed = async () => true;
  state.beginMappingRetirement = async (candidate, intent) => {
    assert.equal(candidate.taskId, m.taskId);
    assert.equal(intent.kind, "completed");
    assert.equal(intent.freshTerminal, true);
    reserved = true;
    operations.push("reserve");
    if (reopenUnderFence) t.is_completed = false;
    if (replaceCommentUnderFence) comment.content = serializeMappingComment({ ...m, mappingRevision: 14 }, HOME);
    return "token";
  };
  state.endMappingRetirement = async () => { reserved = false; operations.push("release"); };
  state.retireVerifiedCompletedStandaloneMapping = async (candidate, at, baselineAt, token, fresh) => {
    assert.equal(reserved, true);
    assert.equal(token, "token");
    assert.equal(fresh, true);
    assert.equal(at, completedAt);
    assert.equal(baselineAt, undefined);
    operations.push("metadata-cas");
    if (!denyCommit) {
      state.mapping = undefined; state.completedPair = undefined;
      state.completedProjections.clear();
    }
    return !denyCommit;
  };
  const pair = {
    todoist: {
      async getTask() { return structuredClone(t); },
      async getComment() {
        if (missingDirect) throw Object.assign(new Error("missing"), { status: 404 });
        return structuredClone(comment);
      },
      async listProjectComments(project) {
        if (project === HOME) return comment.is_deleted ? [] : [structuredClone(comment)];
        if (competingClaim && project === WORK) return [{ ...comment, id: "foreign-comment", project_id: WORK,
          content: serializeMappingComment({ ...m, profile: "work", projectId: WORK }, WORK) }];
        return [];
      },
      async deleteComment(id) {
        assert.equal(id, comment.id);
        assert.equal(reserved, true);
        assert.equal(operations.at(-1), "metadata-cas");
        operations.push("delete-project-comment");
        if (failFirstDelete) {
          failFirstDelete = false;
          throw new Error("simulated interruption after state commit");
        }
        comment.is_deleted = true;
      },
    },
    calendar: { async getEvent() { return structuredClone(e); } },
  };
  const reconciler = makeReconciler({ state, store: new FakeStore(m), clients: { factory: async () => pair } });
  return { m, t, e, comment, state, pair, operations, reconciler };
}

test("fresh completion retires a provider-native-only untagged standalone pair before deleting its project comment", async () => {
  const f = freshStandaloneRecoveryFixture();
  assert.equal(await f.reconciler.reconcileMapping("home", f.m, undefined, f.pair), "completed_retired");
  assert.deepEqual(f.operations, ["reserve", "metadata-cas", "delete-project-comment", "release"]);
  assert.equal(f.comment.is_deleted, true);
});

test("historical deleted comment receipt drift is not a completion identity mismatch", async () => {
  const f = freshStandaloneRecoveryFixture({ inactiveComment: true });
  assert.equal(await f.reconciler.retireFreshCompletedStandaloneCandidate("home", f.m, f.pair), true);
  assert.deepEqual(f.operations, ["reserve", "metadata-cas", "release"]);
});

test("fresh completion cleanup preserves the only provider mapping when the state CAS fails", async () => {
  const f = freshStandaloneRecoveryFixture({ denyCommit: true });
  assert.equal(await f.reconciler.retireFreshCompletedStandaloneCandidate("home", f.m, f.pair), false);
  assert.deepEqual(f.operations, ["reserve", "metadata-cas", "release"]);
  assert.equal(f.comment.is_deleted, false);
});

test("interrupted provider-only cleanup is rediscovered and retries after metadata commit", async () => {
  const f = freshStandaloneRecoveryFixture({ failFirstDelete: true });
  await assert.rejects(f.reconciler.retireFreshCompletedStandaloneCandidate("home", f.m, f.pair),
    /simulated interruption/);
  assert.equal(f.state.mapping, undefined);
  assert.equal(f.comment.is_deleted, false);
  assert.equal(await f.reconciler.reconcileMapping("home", f.m, undefined, f.pair), "completed_retired");
  assert.equal(f.comment.is_deleted, true);
});

test("fresh completion retirement refuses reopening, replacement and foreign ownership", async () => {
  for (const options of [{ reopenUnderFence: true }, { replaceCommentUnderFence: true }, { competingClaim: true },
    { missingDirect: true }]) {
    const f = freshStandaloneRecoveryFixture(options);
    assert.equal(await f.reconciler.retireFreshCompletedStandaloneCandidate("home", f.m, f.pair), false);
    assert.equal(f.operations.includes("metadata-cas"), false);
    assert.equal(f.operations.includes("delete-project-comment"), false);
    assert.equal(f.comment.is_deleted, false);
  }
});

test("multi-day timed conversion is blocked and later independent mapping continues", async () => {
  const m = mapping();
  const original = task({ due: { date: "2026-12-18" } });
  const changed = task({ due: { date: "2026-12-18T19:50:00" } });
  const e = event({ start: { date: "2026-12-18" }, end: { date: "2026-12-26" }, etag: '"one"' });
  const m2 = { ...m, taskId: "task-2", eventId: "event-2", commentId: "comment-2" };
  const t2 = task({ id: "task-2" });
  const e2 = event({ id: "event-2", extendedProperties: { shared: { taskId: "task-2" } } });
  const state = new FakeState(m);
  const store = new FakeStore(m, baseline(original, e));
  store.mappings.push(m2);
  const clients = fakeClients({ listedTasks: [changed, t2], taskById: new Map([[changed.id, changed], [t2.id, t2]]),
    calendarEvents: new Map([[e.id, e], [e2.id, e2]]) });
  const factory = clients.factory;
  let patches = 0;
  clients.factory = async profile => {
    const pair = await factory(profile);
    const adapter = new GoogleCalendar({}, "synthetic-calendar");
    adapter.getEvent = pair.calendar.getEvent;
    adapter.request = async () => { patches++; throw new Error("unexpected provider PATCH"); };
    pair.calendar.upsertEvent = adapter.upsertEvent.bind(adapter);
    return pair;
  };
  const result = await makeReconciler({ state, store, clients }).reconcile("home");
  assert.equal(result.counts.blocked, 1);
  assert.equal(result.counts.baseline, 1);
  assert.equal(patches, 0);
  assert.equal(clients.metrics.todoistUpdates.length, 0);
  assert.equal(clients.metrics.calendarDeletes.length, 0);
  assert.equal(clients.metrics.todoistDeletes.length, 0);
  assert.ok(state.audits.some(a => a.action === "todoist_snapshot_reconcile_calendar_duration_conflict"));
});
