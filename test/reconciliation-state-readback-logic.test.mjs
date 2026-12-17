import assert from "node:assert/strict";
import test from "node:test";
import { isReconciliationFindingEvent, sanitizeReconciliationDiagnostics, sanitizeWorkerError, workerLogFilterPatterns } from "../scripts/reconciliation-state-readback-logic.mjs";

test("readback allowlists reconciliation conflict events without querying protected state partitions", () => {
  assert.equal(isReconciliationFindingEvent("calendar_snapshot_recurring_identity_conflict"), true);
  assert.equal(isReconciliationFindingEvent("todoist_snapshot_reconcile_unmapped_ambiguous"), true);
  assert.equal(isReconciliationFindingEvent("calendar_snapshot_imported_task"), false);
  assert.equal(isReconciliationFindingEvent("arbitrary_event"), false);
});

test("CloudWatch readback splits allowlisted event filters below the filter-pattern size limit", () => {
  const patterns = workerLogFilterPatterns("antonio");
  assert.equal(patterns.length, 2);
  assert.ok(patterns.every(pattern => pattern.length <= 1024));
});

test("worker error readback keeps bounded failure stage and provider codes, dropping free text and identifiers", () => {
  assert.deepEqual(sanitizeWorkerError({
    name: "ReconciliationItemError",
    providerStatus: 400,
    stage: "recurrence",
    providerReason: "invalid_grant",
    cleanupConflict: "transaction_conflict",
    cause: { name: "GoogleCalendarError", status: 412, message: "private provider response" },
    message: "private task title and id",
    taskId: "private-task-id",
  }), {
    errorName: "ReconciliationItemError",
    errorCode: null,
    errorStatus: 400,
    failureStage: "recurrence",
    providerReason: "invalid_grant",
    cleanupConflict: "transaction_conflict",
    causeName: "GoogleCalendarError",
    causeCode: null,
    causeStatus: 412,
    causeReason: null,
  });
  assert.deepEqual(sanitizeWorkerError({
    name: "Exception with free text",
    status: 200,
    stage: "private-user-name",
    providerReason: "private title",
    cleanupConflict: "private content",
    cause: { name: "Error with private data", message: "private provider response" },
  }), {
    errorName: null,
    errorCode: null,
    errorStatus: null,
    failureStage: null,
    providerReason: null,
    cleanupConflict: null,
    causeName: null,
    causeCode: null,
    causeStatus: null,
    causeReason: null,
  });
});

test("reconciliation readback retains safe conflict categories and drops provider identifiers", () => {
  const result = sanitizeReconciliationDiagnostics([{
    action: "calendar_snapshot_recurring_identity_conflict",
    outcome: "conflict",
    reason: "competing_recurring_task",
    taskId: "private-task-id",
    eventId: "private-event-id",
    seriesId: "private-series-id",
    candidateTaskIds: ["private-candidate-1", "private-candidate-2"],
    candidateEventIds: ["private-event-candidate"],
    recurrenceOwner: "calendar",
    caseStatus: "open",
    detail: { mismatchCategories: ["title_mismatch", "recurrence_mismatch", "private-event-id"] },
  }], true);

  assert.deepEqual(result, {
    status: "readback_completed",
    count: 1,
    hasMore: true,
    records: [{
      action: "calendar_snapshot_recurring_identity_conflict",
      outcome: "conflict",
      reason: "competing_recurring_task",
      caseStatus: "open",
      recurrenceOwner: "calendar",
      hasTaskId: true,
      hasEventId: true,
      hasSeriesId: true,
      candidateTaskCount: 2,
      candidateEventCount: 1,
      mismatchCategories: ["title_mismatch", "recurrence_mismatch"],
    }],
  });
});

test("reconciliation readback retains explicit recurring identity conflict branches", () => {
  const reasons = ["shared_task_id_ambiguous_candidate_match", "shared_task_id_disagrees_with_candidate",
    "mapped_task_has_competing_recurring_candidate", "mapped_task_lacks_canonical_calendar_state"];
  const result = sanitizeReconciliationDiagnostics(reasons.map(reason => ({
    action: "calendar_snapshot_recurring_identity_conflict", reason,
  })));
  assert.deepEqual(result.records.map(record => record.reason), reasons);
});

test("reconciliation readback rejects free text from diagnostic fields", () => {
  const result = sanitizeReconciliationDiagnostics([{
    action: "Calendar conflict for Jane's task",
    outcome: "unexpected",
    reason: "Task title: confidential",
    caseStatus: "customer-name",
    recurrenceOwner: "personal-calendar",
  }]);
  assert.deepEqual(result.records[0], {
    action: "unknown",
    outcome: "unknown",
    reason: "unknown",
    caseStatus: "unknown",
    recurrenceOwner: "unknown",
    hasTaskId: false,
    hasEventId: false,
    hasSeriesId: false,
    candidateTaskCount: 0,
    candidateEventCount: 0,
    mismatchCategories: [],
  });
});
