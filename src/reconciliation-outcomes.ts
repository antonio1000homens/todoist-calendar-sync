import type { ManualInterventionService } from "./manual-intervention.js";
import { reconciliationRunStatus, type ReconciliationState, type StateRepository } from "./repository.js";

/** User-facing, run-scoped summary; the complete counters remain in the durable outcome. */
export function formatReconciliationOutcome(run: ReconciliationState): string {
  const runStatus = reconciliationRunStatus(run);
  const status = runStatus === "failed" ? "Failed" : runStatus === "needs_review" ? "Needs review" : "Successful";
  const counts = run.result || {};
  const lines = [`*${run.profile.charAt(0).toUpperCase() + run.profile.slice(1)} — Reconciliation ${status}*`];
  const highlights: ReadonlyArray<readonly [string, string]> = [
    ["noop", "Items already in sync"],
    ["excluded", "Intentionally excluded tasks"],
    ["completed_retired", "Completed mappings retired"],
    ["completed_retained", "Completed mappings retained"],
    ["orphan_grace_pending", "Awaiting automatic orphan retirement (grace period)"],
    ["orphan_retired", "Orphan mappings retired"],
    ["series_history_prune_pending", "Series history cleanup progressing (next reconciliation)"],
    ["calendar_imported", "Calendar items imported"],
    ["created", "Items created"],
    ["todoist_to_calendar", "Changes sent to Calendar"],
    ["calendar_to_todoist", "Changes sent to Todoist"],
    ["calendar_rebound", "Calendar links restored"],
    ["converged", "Items brought into sync"],
    ["repaired", "Items repaired"],
    ["unverified", "Preserved with unverified candidate match"],
    ["moved", "Items moved"],
    ["removed", "Items removed"],
    ["deleted_retired", "Obsolete links retired"],
    ["recurrence_converged", "Recurring tasks verified"],
    ["recurrence_repaired", "Recurring tasks repaired"],
    ["recurrence_unsupported", "Unsupported recurrences"],
    ["recurrence_excluded", "Excluded recurrences"],
    ["recurrence_blocked", "Blocked recurrences"],
    ["recurrence_stale", "Stale recurrences"],
    ["recurrence_unverified", "Unverified recurrences"],
  ];
  for (const [key, label] of highlights) {
    if ((counts[key] || 0) > 0) lines.push(`${label}: ${counts[key]}`);
  }
  const conflicts = (counts.conflict || 0) + (counts.calendar_conflicts || 0);
  const blocked = (counts.blocked || 0) + (counts.calendar_blocked || 0);
  const unresolved = run.unresolved || 0;
  lines.push(`Conflicts: ${conflicts}`);
  if (blocked > 0) lines.push(`Blocked items: ${blocked}`);
  lines.push(`Unresolved issues: ${unresolved}`);
  if (runStatus === "failed") {
    if (run.lastError) lines.push(`Reason: ${run.lastError}`);
    lines.push("*Action required:* fix the reported issue, then request a fresh reconciliation in Slack.");
  } else if (runStatus === "needs_review" || unresolved > 0 || conflicts > 0 || blocked > 0) {
    lines.push("*Action required:* review the reconciliation issues.");
  } else if (runStatus === "succeeded") {
    lines.push("*No action required for this run.*");
  }
  return lines.join("\n");
}

/** Retrying Slack delivery never starts or modifies a reconciliation run. */
export async function deliverPendingReconciliationOutcome(
  state: StateRepository, manual: ManualInterventionService, run: ReconciliationState,
): Promise<void> {
  if (!run.notificationPending) return;
  const runStatus = reconciliationRunStatus(run);
  const text = formatReconciliationOutcome(run);
  const replyTs = await manual.deliverReconciliationOutcome(run.slackChannelId, run.slackThreadTs, run.notificationReplyTs, text);
  if (!replyTs) throw new Error("Slack did not confirm delivery of the reconciliation outcome");
  if (!run.notificationReplyTs) {
    await state.storeReconciliationReply(run.profile, run.generation, replyTs);
    run.notificationReplyTs = replyTs;
  }
  const succeeded = runStatus === "succeeded";
  if (succeeded && run.slackDecisionId) await manual.finishReconciliationDecision(run.slackDecisionId, text);
  else await manual.updateReconciliationIncident(run.slackChannelId, run.slackMessageTs, text, false, run.slackDecisionId);
  await state.markReconciliationNotified(run.profile, run.generation, replyTs);
}
