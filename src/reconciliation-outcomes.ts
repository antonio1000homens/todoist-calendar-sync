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
    if ((counts[key] || 0) > 0) {
      lines.push(`${label}: ${counts[key]}`);
      if (key === "recurrence_unsupported" || key === "recurrence_excluded") {
        const category = key === "recurrence_unsupported" ? "unsupported" : "excluded";
        const details = (run.recurrenceDetails || []).filter(item => item.category === category);
        const shown = details.slice(0, 5);
        for (const item of shown) {
          const title = slackSafe(short(item.title || `${item.provider} item ${item.id}`, 120));
          const url = safeProviderUrl(item.url, item.provider);
          const linked = url ? `<${url}|${title}>` : title;
          const counterpartProvider = item.provider === "calendar" ? "todoist" : "calendar";
          const counterpartUrl = safeProviderUrl(item.counterpartUrl, counterpartProvider);
          const counterpart = counterpartUrl ? ` · <${counterpartUrl}|${counterpartProvider}>` : "";
          const recurrence = item.recurrence ? ` — ${slackSafe(short(item.recurrence, 90))}` : "";
          lines.push(`• ${linked} (${item.provider} ${slackSafe(short(item.id, 80))})${counterpart}${recurrence}: ${slackSafe(short(item.reason, 100))}`);
        }
        const omitted = details.length - shown.length;
        if (omitted) lines.push(`• ${omitted} additional ${category} recurrence detail(s) omitted`);
        if ((counts[key] || 0) > details.length)
          lines.push("• Additional details may be omitted or unavailable, or outcomes may share an item.");
      }
    }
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
  const overflowNotice = "• Additional recurrence details omitted to fit Slack message limit";
  let omittedForSize = false;
  while (lines.join("\n").length + (omittedForSize ? overflowNotice.length + 1 : 0) > 3500) {
    let detailIndex = lines.length - 1;
    while (detailIndex >= 0 && (!lines[detailIndex].startsWith("• ") || lines[detailIndex].includes("omitted"))) detailIndex--;
    if (detailIndex < 0) break;
    lines.splice(detailIndex, 1);
    omittedForSize = true;
  }
  if (omittedForSize) lines.splice(lines.length - 1, 0, overflowNotice);
  return lines.join("\n");
}

function slackSafe(value: string): string { return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
function short(value: string, max: number): string { return value.length <= max ? value : `${value.slice(0, max - 1)}…`; }
function safeProviderUrl(value: string | undefined, provider: "todoist" | "calendar"): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    const allowed = provider === "todoist" ? ["app.todoist.com", "todoist.com"] : ["calendar.google.com", "www.google.com"];
    return url.protocol === "https:" && allowed.includes(url.hostname) ? value.replace(/[<>|]/g, "") : undefined;
  } catch { return undefined; }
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
