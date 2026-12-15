import assert from "node:assert/strict";
import test from "node:test";
import { profiles } from "../dist/config.js";
import { serializeMappingComment } from "../dist/mapping-comments.js";
import { ProjectAwareSynchronizer } from "../dist/project-sync.js";

const HOME = profiles.home.todoistProjectId;

class FakeState {
  async syncBlocked() { return false; }
  constructor(mapping) {
    this.mapping = mapping;
    this.audits = [];
    this.mutations = 0;
    this.versionAccepted = true;
  }
  async getMappingByTaskAnyProfile() { return this.mapping; }
  async acceptTaskVersion() { return this.versionAccepted; }
  async mutationAllowed() { return true; }
  async putMapping(mapping) {
    const { activeInstanceId, originalStart, activeEffectiveStart,
      calendarProgressVersion, completedThroughOriginalStart, ...stable } = mapping;
    this.mapping = stable;
  }
  async putRecurrenceLink(link) { this.link = link; }
  async recordMutation() { this.mutations += 1; }
  async audit(profile, action, detail) { this.audits.push({ profile, action, detail }); }
}

function fixture({ activeStart = "2026-09-16", activeSummary = "Weekly task", taskDate = "2026-09-14", taskSummary = "Weekly task" } = {}) {
  const master = {
    id: "master-1",
    status: "confirmed",
    summary: "Weekly task",
    description: "",
    start: { date: "2026-09-14" },
    end: { date: "2026-09-15" },
    recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"],
    extendedProperties: {
      shared: {
        taskId: "task-1",
        syncRecurrenceOwner: "todoist",
        todoistRecurrence: "every monday",
        todoistAnchorStart: "2026-09-14",
        todoistAnchorEnd: "2026-09-15",
        todoistAnchorAllDay: "true",
        todoistAnchorTimeZone: "",
        todoistTemplateSummary: "Weekly task",
        todoistTemplateDescription: "",
      },
    },
  };
  const active = {
    id: "instance-1",
    status: "confirmed",
    etag: "active-etag",
    recurringEventId: master.id,
    originalStartTime: { date: "2026-09-14" },
    summary: activeSummary,
    description: "",
    start: { date: activeStart },
    end: { date: activeStart === "2026-09-16" ? "2026-09-17" : "2026-09-15" },
    extendedProperties: master.extendedProperties,
  };
  const task = {
    id: "task-1",
    project_id: HOME,
    content: taskSummary,
    description: "",
    updated_at: "2026-09-06T02:20:00Z",
    due: { date: taskDate, is_recurring: true, string: "every monday" },
  };
  const mapping = {
    profile: "home",
    projectId: HOME,
    eventId: master.id,
    taskId: task.id,
    recurrenceOwner: "todoist",
    seriesId: task.id,
    masterEventId: master.id,
    activeInstanceId: active.id,
    originalStart: "2026-09-14",
    activeEffectiveStart: activeStart,
    updatedAt: "2026-09-06T02:00:00Z",
  };
  const writes = [];
  let current = active;
  const calendar = {
    async getEvent(id) {
      assert.ok(id === master.id || id === active.id);
      return structuredClone(id === master.id ? master : current);
    },
    async listInstancesInWindow(id) {
      assert.equal(id, master.id);
      return [structuredClone(current)];
    },
    async upsertEventIfUnchanged(event, existingId, etag) {
      assert.equal(existingId, active.id);
      assert.equal(etag, current.etag);
      writes.push({ event, existingId });
      const patch = Object.fromEntries(Object.entries(event).filter(([, value]) => value !== undefined));
      current = { ...current, ...patch, etag: "updated-etag" };
      return structuredClone(current);
    },
  };
  const todoist = {
    async getTask(id) {
      assert.equal(id, task.id);
      return structuredClone(task);
    },
    async listProjectComments(projectId) {
      return projectId === HOME
        ? [{ id: "mapping", project_id: HOME, content: serializeMappingComment(mapping, HOME) }]
        : [];
    },
  };
  return { master, active, task, mapping, writes, calendar, todoist };
}

function delivery(task, oldTask) {
  return {
    id: "delivery-1",
    kind: "todoist",
    profile: "home",
    mode: "aws",
    receivedAt: "2026-09-06T02:20:01Z",
    headers: {},
    body: JSON.stringify({
      event_name: "item:updated",
      event_data: task,
      event_data_extra: { old_item: oldTask },
    }),
  };
}

test("Todoist can move an active Calendar exception back to its logical slot without changing the RRULE master", async () => {
  const f = fixture();
  const state = new FakeState(f.mapping);
  const sync = new ProjectAwareSynchronizer(state, undefined, async () => ({ calendar: f.calendar, todoist: f.todoist }));
  const oldTask = { ...f.task, due: { ...f.task.due, date: "2026-09-16" } };

  await sync.process(delivery(f.task, oldTask));

  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].existingId, f.active.id);
  assert.equal(f.writes[0].event.start.date, "2026-09-14");
  assert.equal(f.writes[0].event.recurrence, undefined);
  assert.equal(state.mapping.eventId, f.master.id);
  assert.equal(state.mapping.masterEventId, f.master.id);
  assert.equal(state.mapping.activeInstanceId, undefined);
  assert.equal(state.mutations, 1);
  assert.equal(state.audits.at(-1).action, "todoist_recurring_occurrence_rescheduled");
  assert.equal(state.mapping.originalStart, undefined);
  assert.equal(state.mapping.activeEffectiveStart, undefined);
});

test("Todoist can rename an active Calendar exception back to the series title without changing the master", async () => {
  const f = fixture({ activeStart: "2026-09-14", activeSummary: "Special weekly task", taskSummary: "Weekly task" });
  const state = new FakeState(f.mapping);
  const sync = new ProjectAwareSynchronizer(state, undefined, async () => ({ calendar: f.calendar, todoist: f.todoist }));
  const oldTask = { ...f.task, content: "Special weekly task" };

  await sync.process(delivery(f.task, oldTask));

  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].existingId, f.active.id);
  assert.equal(f.writes[0].event.summary, "Weekly task");
  assert.equal(f.writes[0].event.recurrence, undefined);
  assert.equal(state.mapping.eventId, f.master.id);
  assert.equal(state.audits.at(-1).detail.visuallyRejoinedSeries, true);
});

test("Todoist metadata edits resolve the live exception without persisted active-occurrence fields", async () => {
  const f = fixture({ activeStart: "2026-09-16", activeSummary: "Special weekly task", taskSummary: "Weekly task" });
  const { activeInstanceId: _activeInstanceId, originalStart: _originalStart,
    activeEffectiveStart: _activeEffectiveStart, ...mapping } = f.mapping;
  const state = new FakeState(mapping);
  const sync = new ProjectAwareSynchronizer(state, undefined, async () => ({ calendar: f.calendar, todoist: f.todoist }));
  const oldTask = { ...f.task, content: "Special weekly task" };

  await sync.process(delivery(f.task, oldTask));

  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].existingId, f.active.id);
  assert.equal(f.writes[0].event.summary, "Weekly task");
  assert.equal(state.mapping.activeInstanceId, undefined);
  assert.equal(state.mapping.originalStart, undefined);
  assert.equal(state.mapping.activeEffectiveStart, undefined);
});

test("stale Todoist exception edits cannot overwrite a newer Calendar exception", async () => {
  const f = fixture();
  const state = new FakeState(f.mapping);
  state.versionAccepted = false;
  const sync = new ProjectAwareSynchronizer(state, undefined, async () => ({ calendar: f.calendar, todoist: f.todoist }));
  const oldTask = { ...f.task, due: { ...f.task.due, date: "2026-09-16" } };

  await sync.process(delivery(f.task, oldTask));

  assert.equal(f.writes.length, 0);
  assert.equal(state.mutations, 0);
  assert.equal(state.audits.at(-1).action, "todoist_stale_version_suppressed");
});
