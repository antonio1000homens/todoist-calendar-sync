export const workerLifecycleEvents = [
  "reconciliation_started",
  "reconciliation_stale_or_completed_skipped",
  "reconciliation_completed",
  "delivery_started",
  "delivery_completed",
  "delivery_completed_with_queued_continuation",
  "delivery_completed_with_deferred_continuation",
  "delivery_transient_retry_scheduled",
  "delivery_failed_for_dlq",
  "delivery_dlq_handoff_failed_source_retained",
];

export const reconciliationFindingEvents = [
  "calendar_snapshot_recurring_identity_conflict",
  "calendar_snapshot_recurring_ambiguous",
  "calendar_snapshot_unmapped_ambiguous",
  "todoist_snapshot_reconcile_unmapped_ambiguous",
  "todoist_snapshot_reconcile_unmapped_conflict",
  "todoist_snapshot_reconcile_completed_owner_conflict",
  "todoist_snapshot_reconcile_mapping_owner_conflict",
  "todoist_snapshot_reconcile_calendar_duration_conflict",
  "todoist_snapshot_reconcile_missing_task_conflict",
];

export function workerLogFilterPatterns(profile) {
  const groupPattern = `($.delivery.profile = "${profile}" || $.profile = "${profile}")`;
  return [workerLifecycleEvents, reconciliationFindingEvents].map(events =>
    `{ ${groupPattern} && (${events.map(event => `$.event = "${event}"`).join(" || ")}) }`);
}

/** Keep only structured, bounded failure details from worker lifecycle logs. */
export function sanitizeWorkerError(error) {
  if (!error || typeof error !== "object") return {};
  const cause = error.cause && typeof error.cause === "object" ? error.cause : {};
  const safeCauseMessages = new Map([
    ["Todoist cancellation successor update did not verify", "todoist_cancellation_successor_update_did_not_verify"],
    ["Todoist did not retain the verified Calendar exception successor due", "todoist_calendar_exception_successor_due_not_retained"],
    ["Calendar master changed before recurring metadata reconciliation", "calendar_master_changed_before_metadata_reconciliation"],
    ["Recurring metadata changed before its provider baseline was verified", "recurring_metadata_baseline_verification_failed"],
    ["Exact Todoist series correlation repair is not safely writable", "exact_todoist_series_correlation_not_safely_writable"],
    ["Exact Todoist series correlation repair did not verify", "exact_todoist_series_correlation_verification_failed"],
  ]);
  const safeCausePrefixes = [
    ["Calendar occurrence reschedule needs retry for task ", "calendar_occurrence_reschedule_needs_retry"],
    ["Todoist recurrence readback needs retry for ", "todoist_recurrence_readback_needs_retry"],
    ["Calendar master readback is temporarily missing for Todoist task ", "calendar_master_readback_temporarily_missing"],
    ["Calendar has not exposed the active instance for Todoist task ", "calendar_active_instance_not_exposed"],
    ["Calendar and Todoist mapping readback needs retry for task ", "provider_mapping_readback_needs_retry"],
    ["Calendar-owned future recurrence edit needs retry for task ", "calendar_owned_future_recurrence_edit_needs_retry"],
    ["Calendar master creation needs retry for Todoist task ", "calendar_master_creation_needs_retry"],
    ["Calendar native write needs retry for Todoist task ", "calendar_native_write_needs_retry"],
    ["Calendar creation needs retry for Todoist task ", "calendar_creation_needs_retry"],
    ["Calendar update needs retry for Todoist task ", "calendar_update_needs_retry"],
    ["Calendar mutation state recording needs retry for Todoist task ", "calendar_mutation_state_recording_needs_retry"],
  ];
  const causeReason = safeCauseMessages.get(cause.message)
    || safeCausePrefixes.find(([prefix]) => typeof cause.message === "string" && cause.message.startsWith(prefix))?.[1]
    || null;
  return {
    errorName: typeof error.name === "string" && /^[A-Za-z][A-Za-z0-9_]{0,59}$/.test(error.name)
      ? error.name : null,
    errorCode: typeof error.code === "string" && /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/.test(error.code)
      ? error.code : null,
    errorStatus: Number.isInteger(error.status) && error.status >= 400 && error.status < 600
      ? error.status : Number.isInteger(error.providerStatus) && error.providerStatus >= 400 && error.providerStatus < 600
        ? error.providerStatus : null,
    failureStage: ["recurrence", "mapped", "unmapped", "calendar"].includes(error.stage)
      ? error.stage : null,
    providerReason: typeof error.providerReason === "string"
      && /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/.test(error.providerReason) ? error.providerReason : null,
    cleanupConflict: ["identity_conflict", "transaction_conflict"].includes(error.cleanupConflict)
      ? error.cleanupConflict : null,
    causeName: typeof cause.name === "string" && /^[A-Za-z][A-Za-z0-9_]{0,59}$/.test(cause.name)
      ? cause.name : null,
    causeCode: typeof cause.code === "string" && /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/.test(cause.code)
      ? cause.code : null,
    causeStatus: Number.isInteger(cause.status) && cause.status >= 400 && cause.status < 600
      ? cause.status : null,
    causeReason,
  };
}

/** Project diagnostic rows to stable categories without provider identifiers. */
export function sanitizeReconciliationDiagnostics(items, hasMore = false) {
  const safeReasons = new Set([
    "competing_recurring_task",
    "todoist_recurrence_changed_since_verified_baseline",
    "calendar_recurrence_authority_ambiguous",
    "todoist_recurrence_changed_before_guarded_repair",
    "durable_mapping_missing_or_changed",
    "shared_task_id_ambiguous_candidate_match",
    "shared_task_id_disagrees_with_candidate",
    "mapped_task_has_competing_recurring_candidate",
    "mapped_task_lacks_canonical_calendar_state",
  ]);
  const safeCaseStatuses = new Set([
    "detector_disabled", "not_applicable", "not_actionable", "policy_off", "observe_only", "not_created",
    "open", "resolved", "dismissed", "stale", "cancelled", "expired", "case_not_found", "detector_unavailable",
  ]);
  const safeMismatchCategories = new Set([
    "title_mismatch", "description_mismatch", "recurrence_anchor_mismatch", "recurrence_mismatch",
    "start_mismatch", "canonical_state_mismatch", "task_due_not_recurring", "master_owner_missing",
    "legacy_task_due_not_recurring", "legacy_master_owner_missing", "legacy_recurrence_mismatch",
  ]);
  const records = items.map(item => {
    const action = typeof item.action === "string"
      && /^(?:calendar_snapshot|todoist_snapshot_reconcile)_[a-z0-9_]{1,100}$/.test(item.action)
      ? item.action : "unknown";
    const reason = typeof item.reason === "string"
      && (item.reason === action || safeReasons.has(item.reason)) ? item.reason : "unknown";
    const detail = item.detail && typeof item.detail === "object" ? item.detail : {};
    const candidateTaskIds = Array.isArray(item.candidateTaskIds) ? item.candidateTaskIds : [];
    const candidateEventIds = Array.isArray(item.candidateEventIds) ? item.candidateEventIds : [];
    const mismatchCategories = Array.isArray(detail.mismatchCategories)
      ? [...new Set(detail.mismatchCategories.filter(value => typeof value === "string"
        && safeMismatchCategories.has(value)))].slice(0, 20)
      : [];
    return {
      action,
      outcome: ["conflict", "blocked", "deferred"].includes(item.outcome) ? item.outcome : "unknown",
      reason,
      caseStatus: safeCaseStatuses.has(item.caseStatus) ? item.caseStatus : "unknown",
      recurrenceOwner: ["calendar", "todoist", "unknown"].includes(item.recurrenceOwner)
        ? item.recurrenceOwner : "unknown",
      hasTaskId: typeof item.taskId === "string",
      hasEventId: typeof item.eventId === "string",
      hasSeriesId: typeof item.seriesId === "string",
      candidateTaskCount: Math.min(candidateTaskIds.length, 100),
      candidateEventCount: Math.min(candidateEventIds.length, 100),
      mismatchCategories,
    };
  });
  return { status: "readback_completed", count: records.length, records, hasMore };
}

export function isReconciliationFindingEvent(event) {
  return reconciliationFindingEvents.includes(event);
}
