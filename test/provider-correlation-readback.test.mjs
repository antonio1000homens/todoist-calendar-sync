import assert from "node:assert/strict";
import test from "node:test";
import { summarizeAuditLogEvents, summarizeProfileAuditEventCounts, summarizeProfileAuditMessageShapes, summarizeProviderCorrelation, summarizeSplitRepairLogEvents, summarizeSyncControlEvidence } from "../scripts/provider-correlation-readback-logic.mjs";

test("profile-only audit readback includes sanitized recurring occurrence outcomes without provider IDs", () => {
  const events = [
    { timestamp: 1_000, message: JSON.stringify({ event: "todoist_recurring_occurrence_reschedule_deferred",
      profile: "antonio", taskId: "private-task-id", masterEventId: "private-calendar-id",
      eventId: "private-instance-id", reason: "calendar_occurrence_timing_has_priority" }) },
    { timestamp: 2_000, message: JSON.stringify({ event: "todoist_recurring_occurrence_rescheduled",
      profile: "antonio", taskId: "private-task-id", masterEventId: "private-calendar-id" }) },
    { timestamp: 3_000, message: JSON.stringify({ event: "todoist_recurring_occurrence_rescheduled",
      profile: "home", taskId: "other-task", masterEventId: "other-master" }) },
  ];

  const result = summarizeAuditLogEvents(events, "antonio", "", "", true);

  assert.deepEqual(result, [
    { timestamp: "1970-01-01T00:00:01.000Z", event: "todoist_recurring_occurrence_reschedule_deferred",
      reason: "calendar_occurrence_timing_has_priority", checks: undefined },
    { timestamp: "1970-01-01T00:00:02.000Z", event: "todoist_recurring_occurrence_rescheduled",
      reason: null, checks: undefined },
  ]);
  assert.equal(JSON.stringify(result).includes("private-task-id"), false);
  assert.equal(JSON.stringify(result).includes("private-calendar-id"), false);
  assert.equal(JSON.stringify(result).includes("private-instance-id"), false);
});

test("profile-only audit readback shows DLQ disposition without message content or identities", () => {
  const events = [{ timestamp: 4_000, message: JSON.stringify({
    event: "delivery_failed_for_dlq", profile: "antonio",
    delivery: { kind: "todoist", profile: "antonio", todoist: { eventName: "item:updated",
      taskId: "private-task-id", content: "private task title" } },
    sqs: { receiveCount: 3, messageId: "private-message-id" },
    error: { name: "SafeProviderReplayError", status: 503, message: "private provider response" },
    dlqPolicy: { disposition: "nonretryable_failure", action: "durable_handoff_acknowledge_source" },
  }) }];

  const result = summarizeAuditLogEvents(events, "antonio", "", "", true);

  assert.deepEqual(result, [{ timestamp: "1970-01-01T00:00:04.000Z", event: "delivery_failed_for_dlq",
    reason: null, checks: undefined,
    deliveryKind: "todoist", todoistEvent: "item:updated", disposition: "nonretryable_failure",
    dlqAction: "durable_handoff_acknowledge_source", receiveCount: 3, providerStatus: 503 }]);
  const serialized = JSON.stringify(result);
  for (const privateValue of ["private-task-id", "private-message-id", "private task title", "private provider response"])
    assert.equal(serialized.includes(privateValue), false);
});

test("profile audit counts expose only event names for top-level and nested deliveries", () => {
  const events = [
    { message: `runtime-prefix ${JSON.stringify({ event: "delivery_started", delivery: { profile: "antonio", taskId: "private-id" } })}` },
    { message: JSON.stringify({ event: "delivery_started", delivery: { profile: "antonio", taskId: "other-private-id" } }) },
    { message: JSON.stringify({ event: "calendar_recurrence_reconciliation_unverified", profile: "antonio",
      taskId: "private-id", reason: "private_reason" }) },
    { message: JSON.stringify({ event: "delivery_started", delivery: { profile: "home" } }) },
  ];

  const result = summarizeProfileAuditEventCounts(events, "antonio");

  assert.deepEqual(result, [
    { event: "calendar_recurrence_reconciliation_unverified", count: 1 },
    { event: "delivery_started", count: 2 },
  ]);
  assert.equal(JSON.stringify(result).includes("private-id"), false);
  assert.equal(JSON.stringify(result).includes("private_reason"), false);
});

test("profile audit message shapes expose only parsing and profile-match counts", () => {
  const events = [
    { message: `runtime-prefix ${JSON.stringify({ event: "delivery_started", delivery: { profile: "antonio", taskId: "private-id" } })}` },
    { message: JSON.stringify({ event: "delivery_started", delivery: { profile: "home" } }) },
    { message: "private provider content" },
  ];

  assert.deepEqual(summarizeProfileAuditMessageShapes(events, "antonio"), {
    total: 3, stringMessage: 3, missingMessage: 0, startsObject: 1, startsQuoted: 0, containsObjectPayload: 2,
    json: 2, hasEventName: 2, topProfile: 0, nestedDeliveryProfile: 1, matchingProfileEvent: 1,
  });
});

test("provider readback recognizes a legacy occurrence comment only when the master links are exact", () => {
  const task = { id: "task-1234", project_id: "project-1234", content: "private task title",
    due: { date: "2027-10-28", string: "every year", is_recurring: true } };
  const master = { id: "master-1234", iCalUID: "series-1234", status: "confirmed", created: "2026-01-01T00:00:00Z",
    creator: { email: "owner@example.test" }, summary: "private calendar title", description: "private notes",
    recurrence: ["RRULE:FREQ=YEARLY"],
    extendedProperties: { shared: { syncSchemaVersion: "2", syncProfile: "antonio",
      syncCalendarId: "calendar-1234", taskId: task.id, syncTaskId: task.id,
      syncEventId: "master-1234", syncMasterEventId: "master-1234", syncSeriesId: task.id } } };
  const mapping = { profile: "antonio", projectId: "project-1234", calendarId: "calendar-1234", taskId: task.id,
    eventId: "master-1234_20271028", activeInstanceId: "master-1234_20271028",
    activeEffectiveStart: "2027-10-28", originalStart: "2027-10-28",
    masterEventId: master.id, seriesId: task.id, mappingRevision: 7, updatedAt: "2026-01-02T00:00:00Z" };
  const occurrence = { id: mapping.activeInstanceId, status: "confirmed", recurringEventId: master.id,
    originalStartTime: { date: "2027-10-28" }, start: { date: "2027-10-28" } };

  const result = summarizeProviderCorrelation({ profile: "antonio", projectId: "project-1234",
    calendarId: "calendar-1234", task, master, mappings: [{ payload: mapping }], activeOccurrence: occurrence });

  assert.equal(result.status, "readback_completed");
  assert.equal(result.mappingIdentityMatches, true);
  assert.equal(result.mappingCalendarMatches, true);
  assert.equal(result.mappingEventIdIsMaster, false);
  assert.equal(result.mappingEventIdMatchesActiveInstance, true);
  assert.equal(result.sharedIdentityMatches, true);
  assert.equal(result.activeOccurrenceBelongsToMaster, true);
  assert.equal(result.activeOccurrenceOriginalStartMatches, true);
  assert.equal(result.activeOccurrenceStartMatchesTodoistDue, true);
  assert.deepEqual(result.sharedCorrelation, { schemaVersion: "2", profile: "antonio", calendarId: "calendar-1234",
    taskId: "task-1234", syncTaskId: "task-1234", eventId: "master-1234", masterEventId: "master-1234", seriesId: "task-1234" });
  assert.equal(result.projectMapping.mappingRevision, 7);
  assert.equal(result.projectMapping.hasTodoistPhaseBVersion, false);
  assert.deepEqual(result.metadataEvidence, null);
  assert.equal(result.masterEvidence.creatorEmail, "owner@example.test");
  assert.equal(result.masterEvidence.recurrence[0], "RRULE:FREQ=YEARLY");
  assert.equal(result.taskEvidence.dueDate, "2027-10-28");
  assert.equal(JSON.stringify(result).includes("private task title"), false);
  assert.equal(JSON.stringify(result).includes("private calendar title"), false);
  assert.equal(JSON.stringify(result).includes("private notes"), false);
});

test("provider readback exposes only the presence of legacy phase-B and baseline flags", () => {
  const mapping = { profile: "home", projectId: "project-1234", calendarId: "calendar-1234", taskId: "task-1234",
    eventId: "old-master", masterEventId: "old-master", seriesId: "old-series", todoistPhaseBVersion: "1",
    syncedTitle: "private", syncedDescription: "private notes" };
  const result = summarizeProviderCorrelation({ profile: "home", projectId: "project-1234", calendarId: "calendar-1234",
    task: { id: "task-1234", content: "private", description: "private notes" },
    master: { id: "new-master", summary: "private", description: "private notes" }, mappings: [{ payload: mapping }] });

  assert.equal(result.projectMapping.hasTodoistPhaseBVersion, true);
  assert.deepEqual(result.metadataEvidence, { titleBaselinePresent: true, descriptionBaselinePresent: true,
    titleMatchesTask: true, titleMatchesMaster: true, descriptionMatchesTask: true, descriptionMatchesMaster: true });
  assert.equal(JSON.stringify(result).includes("private"), false);
});

test("provider readback rejects a contradictory master shared task identity", () => {
  const task = { id: "task-1234", project_id: "project-1234", due: { date: "2027-10-28", is_recurring: true } };
  const master = { id: "master-1234", status: "confirmed", recurrence: ["RRULE:FREQ=YEARLY"],
    extendedProperties: { shared: { syncSchemaVersion: "2", syncProfile: "antonio",
      syncCalendarId: "calendar-1234", taskId: task.id, syncTaskId: "different-task",
      syncEventId: "master-1234", syncMasterEventId: "master-1234", syncSeriesId: task.id } } };
  const mapping = { profile: "antonio", projectId: "project-1234", calendarId: "calendar-1234", taskId: task.id,
    eventId: "master-1234", masterEventId: master.id, seriesId: task.id };

  const result = summarizeProviderCorrelation({ profile: "antonio", projectId: "project-1234",
    calendarId: "calendar-1234", task, master, mappings: [{ payload: mapping }] });

  assert.equal(result.mappingIdentityMatches, true);
  assert.equal(result.sharedIdentityMatches, false);
});

test("split-repair log readback returns only the exact task's sanitized decline fields", () => {
  const events = [
    { timestamp: 1000, message: JSON.stringify({ event: "calendar_split_mapping_repair_blocked", profile: "home",
      taskId: "task-1234", oldMasterEventId: "old-master", masterEventId: "new-master", eventId: "new-instance",
      reason: "split_lineage_unverified", summary: "private title" }) },
    { timestamp: 2000, message: JSON.stringify({ event: "calendar_split_mapping_repair_blocked", profile: "home",
      taskId: "another-task", reason: "wrong_task" }) },
    { timestamp: 3000, message: JSON.stringify({ event: "other_action", profile: "home", taskId: "task-1234" }) },
  ];
  const result = summarizeSplitRepairLogEvents(events, "home", "task-1234");
  assert.deepEqual(result, [{ timestamp: "1970-01-01T00:00:01.000Z", reason: "split_lineage_unverified",
    oldMasterEventId: "old-master", masterEventId: "new-master", eventId: "new-instance" }]);
  assert.equal(JSON.stringify(result).includes("private title"), false);
});

test("provider readback exposes only the exact split lineage and occurrence correlation fields", () => {
  const task = { id: "task-1234", project_id: "project-1234", due: { date: "2027-01-05", is_recurring: true } };
  const master = { id: "master-1234", status: "confirmed", recurrence: ["RRULE:FREQ=WEEKLY;UNTIL=20270131;BYDAY=TU"],
    extendedProperties: { shared: { syncSchemaVersion: "2", syncProfile: "home", syncCalendarId: "calendar-1234",
      taskId: task.id, syncTaskId: task.id, syncEventId: "old-master", syncMasterEventId: "old-master",
      syncSeriesId: "old-series", syncHistoryMasterId: "old-master", syncHistoryCutoff: "2026-12-29", syncSplitVersion: "1" } } };
  const mapping = { profile: "home", projectId: "project-1234", calendarId: "calendar-1234", taskId: task.id,
    eventId: "old-master", masterEventId: "old-master", seriesId: "old-series", mappingRevision: 7 };
  const occurrence = { id: "master-instance", status: "confirmed", recurringEventId: master.id,
    originalStartTime: { date: "2027-01-05" }, start: { date: "2027-01-05" },
    extendedProperties: { shared: { syncSchemaVersion: "2", syncProfile: "home", syncCalendarId: "calendar-1234",
      taskId: task.id, syncTaskId: task.id, private: "omit" } } };
  const result = summarizeProviderCorrelation({ profile: "home", projectId: "project-1234", calendarId: "calendar-1234",
    task, master, mappings: [{ payload: mapping }], activeOccurrence: occurrence });
  assert.deepEqual(result.splitLineageEvidence, { historyOnly: null, historyTaskId: null, historySuccessorId: null,
    historyCutoff: "2026-12-29", historyMasterId: "old-master", splitVersion: "1" });
  assert.deepEqual(result.activeOccurrenceEvidence.sharedCorrelation, { schemaVersion: "2", profile: "home",
    calendarId: "calendar-1234", taskId: "task-1234", syncTaskId: "task-1234" });
  assert.equal(JSON.stringify(result).includes("omit"), false);
});

test("sync-control readback returns only exclusion and active-repair flags", () => {
  const result = summarizeSyncControlEvidence([
    { label: "task", control: { excluded: true, activeRepair: "sensitive-operation", pendingRefresh: true,
      private: "omit" } },
    { label: "master", control: undefined },
  ]);
  assert.deepEqual(result, { task: { excluded: true, activeRepairPresent: true, pendingRefresh: true }, master: null });
  assert.equal(JSON.stringify(result).includes("sensitive-operation"), false);
  assert.equal(JSON.stringify(result).includes("private"), false);
});
