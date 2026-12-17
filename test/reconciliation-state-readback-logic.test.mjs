import assert from "node:assert/strict";
import test from "node:test";
import { sanitizeReconciliationDiagnostics } from "../scripts/reconciliation-state-readback-logic.mjs";

test("reconciliation readback retains safe conflict categories and drops provider identifiers", () => {
  const result = sanitizeReconciliationDiagnostics([{
    action: "calendar_snapshot_recurring_identity_conflict",
    outcome: "conflict",
    reason: "competing_recurring_task",
    taskId: "private-task-id",
    eventId: "private-event-id",
    seriesId: "private-series-id",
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
      mismatchCategories: ["title_mismatch", "recurrence_mismatch"],
    }],
  });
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
    mismatchCategories: [],
  });
});
