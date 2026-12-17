import assert from "node:assert/strict";
import test from "node:test";
import {
  calendarResourceAbsent,
  currentOccurrenceDeletionConverged,
  findRecurringFixtureMasterForCleanup,
  calendarSchedule,
  calendarOwnedRecurrenceCorrelationMatches,
  sameProviderInstant,
  uniqueProjectEventMapping,
  uniqueProjectTaskMapping,
  uniqueProjectTaskMappingForEvent,
  unsupportedCalendarRecurrencePreserved,
  reconciliationCanBeRecovered,
  deleteCurrentOccurrenceWithRetry,
  waitForReconciliationCompletion,
  reconciliationFailureCode,
} from "../scripts/production-e2e-assertions.mjs";

test("reconciliation failures use safe stable codes rather than raw error messages", () => {
  assert.equal(reconciliationFailureCode(new Error("Provider edit reconciliation queue admission failed")),
    "reconciliation_queue_admission_failed");
  assert.equal(reconciliationFailureCode(new Error("Provider edit reconciliation was not independently queued")),
    "reconciliation_not_independently_queued");
  assert.equal(reconciliationFailureCode(new Error("Provider edit reconciliation needs review")),
    "reconciliation_terminal_needs_review");
  assert.equal(reconciliationFailureCode(Object.assign(new Error("sensitive provider payload"), {
    name: "AccessDeniedException", $metadata: { httpStatusCode: 403 },
  })), "provider_http_status_403");
  assert.equal(reconciliationFailureCode(new Error("arbitrary error with identifiers")), undefined);
});

test("unlinked recurring discovery exposes only its fixed allowlisted boolean checks", () => {
  const checks = [
    "master_recurring=true", "master_task_link=false", "master_sync_task_link=false",
    "task_identity_preserved=true", "task_project_preserved=true", "task_title_matches_master=true",
    "task_description_matches_master=true", "task_due_recurring=true", "task_due_preserved=true",
    "mapping_task_identity=true", "mapping_master_identity=true", "mapping_series_identity=true",
    "legacy_mapping_absent=true",
  ];
  const failure = new Error(`calendar_unlinked_series_discovery_failed:${checks.join(",")}`);
  assert.equal(reconciliationFailureCode(failure),
    `calendar_unlinked_series_discovery_failed:${checks.join(",")}`);
  assert.equal(reconciliationFailureCode(new Error(
    `calendar_unlinked_series_discovery_failed:${checks.slice(0, -1).join(",")},legacy_mapping_absent=task-123`,
  )), undefined);
  assert.equal(reconciliationFailureCode(new Error(
    `calendar_unlinked_series_discovery_failed:${checks.join(",")},provider_id=secret`,
  )), undefined);
});

test("unadmitted reconciliation requests recover immediately, while active runs observe the lease", () => {
  const now = Date.parse("2026-12-14T14:00:00Z");
  assert.equal(reconciliationCanBeRecovered(undefined, now), true);
  assert.equal(reconciliationCanBeRecovered({ pending: false }, now), true);
  assert.equal(reconciliationCanBeRecovered({ pending: true, lastProgressAt: "2026-12-14T13:59:59Z" }, now), true);
  assert.equal(reconciliationCanBeRecovered({
    pending: true, lastProgressAt: "2026-12-14T13:59:59Z", lastEnqueuedAt: "2026-12-14T13:59:59Z",
  }, now), false);
  assert.equal(reconciliationCanBeRecovered({
    pending: true, lastProgressAt: "2026-12-14T13:44:59Z", lastEnqueuedAt: "2026-12-14T13:44:59Z",
  }, now), true);
  assert.equal(reconciliationCanBeRecovered({
    pending: true, lastEnqueuedAt: now.toString(), lastFailedAt: "2026-12-14T13:59:59Z",
  }, now), true);
});

test("independent reconciliation re-admits a stalled generation and waits for its terminal result", async () => {
  let now = Date.parse("2026-12-14T14:00:00Z");
  let current = { generation: "generation-1", pending: true, status: "running",
    lastEnqueuedAt: new Date(now).toISOString(), lastProgressAt: new Date(now).toISOString() };
  let requests = 0;
  const recoveries = [];
  const terminal = await waitForReconciliationCompletion({
    state: { async getReconciliationState() { return structuredClone(current); } },
    profile: "antonio",
    initialRequest: { queued: true, generation: "generation-1" },
    timeoutMs: 20 * 60_000,
    pollIntervalMs: 60_000,
    now: () => now,
    sleep: async ms => {
      now += ms;
      if (requests > 0) current = { ...current, pending: false, status: "succeeded" };
    },
    async request() {
      requests += 1;
      current = { generation: "generation-2", pending: true, status: "queued",
        lastEnqueuedAt: new Date(now).toISOString(), lastProgressAt: new Date(now).toISOString() };
      return { queued: true, generation: current.generation };
    },
    onRecovery: (number, value) => recoveries.push([number, value.generation]),
  });
  assert.equal(terminal.status, "succeeded");
  assert.equal(requests, 1);
  assert.deepEqual(recoveries, [[1, "generation-2"]]);
});

test("independent reconciliation retries a transient queue admission failure", async () => {
  let now = Date.parse("2026-12-14T14:00:00Z");
  let current = { generation: "generation-1", pending: true, status: "running",
    lastEnqueuedAt: new Date(now - 16 * 60_000).toISOString(),
    lastProgressAt: new Date(now - 16 * 60_000).toISOString() };
  let requests = 0;
  const terminal = await waitForReconciliationCompletion({
    state: { async getReconciliationState() { return structuredClone(current); } },
    profile: "antonio",
    initialRequest: { queued: true, generation: "generation-1" },
    timeoutMs: 60_000,
    pollIntervalMs: 1000,
    now: () => now,
    sleep: async ms => {
      now += ms;
      if (current.generation === "generation-2") current = { ...current, pending: false, status: "succeeded" };
    },
    async request() {
      requests += 1;
      if (requests === 1) return { queued: false, coalesced: false, enqueueError: "sensitive message" };
      current = { generation: "generation-2", pending: true, status: "queued",
        lastEnqueuedAt: new Date(now).toISOString(), lastProgressAt: new Date(now).toISOString() };
      return { queued: true, generation: current.generation };
    },
  });
  assert.equal(terminal.status, "succeeded");
  assert.equal(requests, 2);
});

test("independent reconciliation fails closed when another request supersedes its generation", async () => {
  await assert.rejects(() => waitForReconciliationCompletion({
    state: { async getReconciliationState() { return { generation: "generation-other", pending: false }; } },
    profile: "antonio",
    initialRequest: { queued: true, generation: "generation-1" },
    timeoutMs: 1000,
    now: () => 0,
    sleep: async () => {},
  }), /generation changed/);
});

test("Calendar current occurrence deletion retries a 412 only after revalidating live identity and mapping", async () => {
  const due = "2026-12-16T14:00:00Z";
  const event = {
    id: "occurrence-1", recurringEventId: "master-1", etag: "etag-old",
    originalStartTime: { dateTime: "2026-12-16T13:00:00Z" },
    start: { dateTime: due },
  };
  let reads = 0;
  const deletes = [];
  let retries = 0;
  const result = await deleteCurrentOccurrenceWithRetry({
    calendar: {
      async getEvent() { reads += 1; return { ...event, etag: reads === 1 ? "etag-old" : "etag-refreshed" }; },
      async deleteEventIfUnchanged(id, etag) {
        deletes.push([id, etag]);
        if (deletes.length === 1) throw Object.assign(new Error("precondition"), { status: 412 });
      },
    },
    todoist: { async getTask() { return { id: "task-1", due: { datetime: due } }; } },
    getMapping: async () => ({ activeInstanceId: "occurrence-1" }),
    taskId: "task-1", event, expectedDue: due,
    onPreconditionRetry() { retries += 1; },
  });
  assert.equal(result, "deleted");
  assert.equal(retries, 1);
  assert.deepEqual(deletes, [["occurrence-1", "etag-old"], ["occurrence-1", "etag-refreshed"]]);
});

test("Calendar current occurrence deletion fails closed if its occurrence identity changes", async () => {
  const event = {
    id: "occurrence-1", recurringEventId: "master-1", etag: "etag-1",
    originalStartTime: { dateTime: "2026-12-16T13:00:00Z" },
    start: { dateTime: "2026-12-16T14:00:00Z" },
  };
  let deletes = 0;
  await assert.rejects(() => deleteCurrentOccurrenceWithRetry({
    calendar: {
      async getEvent() { return { ...event, originalStartTime: { dateTime: "2026-12-17T13:00:00Z" } }; },
      async deleteEventIfUnchanged() { deletes += 1; },
    },
    todoist: { async getTask() { return { due: { datetime: "2026-12-16T14:00:00Z" } }; } },
    getMapping: async () => ({ activeInstanceId: "occurrence-1" }),
    taskId: "task-1", event, expectedDue: "2026-12-16T14:00:00Z",
  }), /changed before guarded acceptance deletion/);
  assert.equal(deletes, 0);
});

test("Calendar cleanup treats cancelled resources as deleted", () => {
  assert.equal(calendarResourceAbsent(undefined), true);
  assert.equal(calendarResourceAbsent({ status: "cancelled" }), true);
  assert.equal(calendarResourceAbsent({ status: "confirmed" }), false);
});

test("current Calendar occurrence deletion advances the same recurring task without completion or duplication", () => {
  const expectedRecurrence = ["RRULE:FREQ=WEEKLY"];
  const input = {
    task: { id: "task-1", project_id: "project-1", content: "fixture", due: { date: "2026-12-25", is_recurring: true } },
    master: { id: "master-1", recurrence: expectedRecurrence,
      extendedProperties: { shared: { taskId: "task-1", syncTaskId: "task-1" } } },
    mapping: { taskId: "task-1", masterEventId: "master-1", seriesId: "task-1" },
    deletedOccurrence: { status: "cancelled" },
    tasks: [{ id: "task-1", content: "fixture" }],
    taskId: "task-1", projectId: "project-1", masterEventId: "master-1",
    expectedDue: "2026-12-25T00:00:00Z", expectedRecurrence, fixtureTitle: "fixture",
  };
  assert.equal(currentOccurrenceDeletionConverged(input), true);
  assert.equal(currentOccurrenceDeletionConverged({ ...input,
    task: { ...input.task, is_completed: true } }), false, "deletion must not fabricate a completion");
  assert.equal(currentOccurrenceDeletionConverged({ ...input,
    mapping: { ...input.mapping, seriesId: "other-series" } }), false, "series identity must stay stable");
  assert.equal(currentOccurrenceDeletionConverged({ ...input,
    tasks: [...input.tasks, { id: "duplicate", content: "fixture" }] }), false, "no duplicate Todoist task is allowed");
});

test("recurring fixture cleanup recovers only the exact unique master in a bounded due window", async () => {
  const due = "2026-12-16T14:00:00Z";
  const calls = [];
  const calendar = {
    async listOccurrencesInWindow(start, end) {
      calls.push([start, end]);
      return [
        { id: "instance-1", recurringEventId: "master-1", summary: "fixture", description: "token" },
        { id: "instance-2", recurringEventId: "master-1", summary: "fixture", description: "token" },
        { id: "unrelated", recurringEventId: "master-other", summary: "other", description: "token" },
      ];
    },
    async getEvent(id) {
      return { id, summary: "fixture", description: "token", recurrence: ["RRULE:FREQ=WEEKLY"] };
    },
  };
  assert.equal(await findRecurringFixtureMasterForCleanup({ calendar, due, title: "fixture", description: "token" }), "master-1");
  assert.deepEqual(calls, [["2026-12-13T14:00:00.000Z", "2026-12-20T14:00:00.000Z"]]);
});

test("recurring fixture cleanup fails closed on ambiguous masters or mismatched master identity", async () => {
  const options = { due: "2026-12-16T14:00:00Z", title: "fixture", description: "token" };
  await assert.rejects(() => findRecurringFixtureMasterForCleanup({
    ...options,
    calendar: {
      async listOccurrencesInWindow() { return [
        { recurringEventId: "master-1", summary: "fixture", description: "token" },
        { recurringEventId: "master-2", summary: "fixture", description: "token" },
      ]; },
    },
  }), /ambiguous masters/);
  await assert.rejects(() => findRecurringFixtureMasterForCleanup({
    ...options,
    calendar: {
      async listOccurrencesInWindow() { return [
        { recurringEventId: "master-1", summary: "fixture", description: "token" },
      ]; },
      async getEvent() { return { id: "master-1", summary: "different", description: "token", recurrence: ["RRULE:FREQ=WEEKLY"] }; },
    },
  }), /did not match its exact identity/);
});

test("provider due values compare by instant across serialization formats", () => {
  assert.equal(sameProviderInstant("2026-11-30T15:00:00Z", "2026-11-30T15:00:00.000Z"), true);
  assert.equal(sameProviderInstant("2026-11-30T15:00:00Z", "2026-11-30T16:00:00+01:00"), true);
  assert.equal(sameProviderInstant("2026-11-30T15:00:00Z", "2026-11-30T15:30:00Z"), false);
  assert.equal(sameProviderInstant(undefined, "2026-11-30T15:00:00Z"), false);
});

test("Calendar recurrence correlation uses stable task and master identities", () => {
  const event = { extendedProperties: { shared: {
    taskId: "task-1", syncTaskId: "task-1", syncProfile: "antonio", syncCalendarId: "calendar",
    syncEventId: "master-1", syncMasterEventId: "master-1", syncSeriesId: "series-1",
  } } };
  const mapping = { profile: "antonio", calendarId: "calendar", masterEventId: "master-1",
    eventId: "instance-1", activeInstanceId: "old-instance", taskId: "task-1", seriesId: "series-1" };
  assert.equal(calendarOwnedRecurrenceCorrelationMatches({
    event, mapping, profile: "antonio", calendarId: "calendar", masterEventId: "master-1",
  }), true);
  assert.equal(calendarOwnedRecurrenceCorrelationMatches({
    event, mapping: { ...mapping, masterEventId: "other-master" }, profile: "antonio", calendarId: "calendar", masterEventId: "master-1",
  }), false, "the series master identity must match");
});

const rule = "RRULE:FREQ=MONTHLY;BYDAY=MO,TU;BYSETPOS=1";
const title = "[E2E fixture] Unsupported Calendar recurrence";
const passingState = {
  readback: { id: "calendar-master", status: "confirmed", recurrence: [rule] },
  expectedEventId: "calendar-master",
  expectedRule: [rule],
  tasks: [{ content: "Unrelated task" }],
  fixtureTitle: title,
  mapping: undefined,
};

test("unsupported Calendar recurrence acceptance requires the rule and source to remain unprojected", () => {
  assert.equal(unsupportedCalendarRecurrencePreserved(passingState), true);
  assert.equal(unsupportedCalendarRecurrencePreserved({
    ...passingState,
    readback: { recurrence: ["RRULE:FREQ=MONTHLY"] },
  }), false, "Calendar rule was rewritten");
  assert.equal(unsupportedCalendarRecurrencePreserved({
    ...passingState,
    readback: { ...passingState.readback, id: "other-master" },
  }), false, "the readback must be the exact Calendar master");
  assert.equal(unsupportedCalendarRecurrencePreserved({
    ...passingState,
    readback: { ...passingState.readback, status: "cancelled" },
  }), false, "a cancelled master does not prove the source was preserved");
  assert.equal(unsupportedCalendarRecurrencePreserved({
    ...passingState,
    tasks: [...passingState.tasks, { content: title }],
  }), false, "a flattened or native Todoist mirror was created");
  assert.equal(unsupportedCalendarRecurrencePreserved({
    ...passingState,
    mapping: { taskId: "unexpected-task", masterEventId: "calendar-master" },
  }), false, "provider correlation was created for an unsupported rule");
});

const mappingEntry = (id, payload) => ({ comment: { id }, payload });

test("live acceptance requires exactly one mapping for a project task and the expected event or master", () => {
  const current = mappingEntry("comment-current", {
    projectId: "project-1", taskId: "task-1", eventId: "instance-1", masterEventId: "master-1",
  });
  const index = { parsed: [current, mappingEntry("unrelated", {
    projectId: "project-1", taskId: "task-2", eventId: "other-master",
  })] };
  assert.equal(uniqueProjectTaskMapping(index, "project-1", "task-1"), current);
  assert.equal(uniqueProjectTaskMappingForEvent(index, "project-1", "master-1", "task-1"), current);
  assert.equal(uniqueProjectTaskMappingForEvent(index, "project-1", "wrong-event", "task-1"), undefined);
  assert.equal(uniqueProjectEventMapping(index, "project-1", "master-1"), current);
});

test("live acceptance rejects duplicate mapping comments instead of accepting the first page match", () => {
  const index = { parsed: [
    mappingEntry("comment-current", { projectId: "project-1", taskId: "task-1", eventId: "event-1" }),
    mappingEntry("comment-stale", { projectId: "project-1", taskId: "task-1", eventId: "event-2" }),
  ] };
  assert.throws(() => uniqueProjectTaskMapping(index, "project-1", "task-1"), /found 2/);
  assert.throws(() => uniqueProjectTaskMappingForEvent(index, "project-1", "event-1", "task-1"), /found 2/);
});

test("live acceptance rejects multiple tasks claiming one Calendar event", () => {
  const index = { parsed: [
    mappingEntry("comment-one", { projectId: "project-1", taskId: "task-1", eventId: "event-1" }),
    mappingEntry("comment-two", { projectId: "project-1", taskId: "task-2", masterEventId: "event-1" }),
  ] };
  assert.throws(() => uniqueProjectEventMapping(index, "project-1", "event-1"), /found 2/);
});

test("Todoist completion acceptance compares Calendar schedule and history, not transport metadata", () => {
  const master = { id: "master", status: "confirmed", recurrence: ["RRULE:FREQ=DAILY"],
    start: { dateTime: "2026-12-05T10:00:00Z" }, etag: "one" };
  const instance = { id: "occurrence", recurringEventId: "master", status: "confirmed",
    originalStartTime: { dateTime: "2026-12-06T10:00:00Z" },
    start: { dateTime: "2026-12-06T12:00:00Z" }, end: { dateTime: "2026-12-06T12:30:00Z" } };
  const before = calendarSchedule(master, [instance]);
  assert.equal(calendarSchedule({ ...master, etag: "two", updated: "later" }, [instance]), before);
  assert.notEqual(calendarSchedule(master, [{ ...instance, status: "cancelled" }]), before);
  assert.notEqual(calendarSchedule(master, [{ ...instance, start: { dateTime: "2026-12-06T13:00:00Z" } }]), before);
  assert.notEqual(calendarSchedule({ ...master, recurrence: ["RRULE:FREQ=WEEKLY"] }, [instance]), before);
});
