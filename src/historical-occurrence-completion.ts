import type { CalendarEvent, Mapping, Profile, TodoistTask } from "./types.js";

/**
 * Narrow proof for a non-recurring Todoist task attached to one historical
 * Google Calendar occurrence. This is deliberately separate from the
 * standalone-event identity check: the event must be an occurrence, while its
 * master must not claim the completed task as the active series owner.
 */
export function historicalOccurrenceCompletionIdentity(input: {
  profile: Profile;
  projectId: string;
  calendarId: string;
  mapping: Mapping;
  task: TodoistTask | undefined;
  occurrence: CalendarEvent | undefined;
  master: CalendarEvent | undefined;
  nowMs?: number;
}): boolean {
  return historicalOccurrenceCompletionIdentityFailure(input) === undefined;
}

/** Bounded machine-readable failure reason for production reconciliation logs. */
export function historicalOccurrenceCompletionIdentityFailure(input: {
  profile: Profile;
  projectId: string;
  calendarId: string;
  mapping: Mapping;
  task: TodoistTask | undefined;
  occurrence: CalendarEvent | undefined;
  master: CalendarEvent | undefined;
  nowMs?: number;
}): string | undefined {
  const { profile, projectId, calendarId, mapping, task, occurrence, master } = input;
  const nowMs = input.nowMs ?? Date.now();
  const checks: Array<[string, boolean]> = [
    ["clock_invalid", Number.isFinite(nowMs)],
    ["mapping_profile_mismatch", mapping.profile === profile],
    ["mapping_project_mismatch", mapping.projectId === projectId],
    ["mapping_calendar_mismatch", !mapping.calendarId || mapping.calendarId === calendarId],
    ["project_comment_missing", Boolean(mapping.projectCommentId)],
    ["mapping_revision_or_timestamp_missing", Boolean(mapping.mappingRevision && mapping.updatedAt
      && Number.isFinite(Date.parse(mapping.updatedAt)))],
    ["mapping_series_identity_missing", Boolean(mapping.masterEventId && mapping.seriesId)],
    ["active_instance_or_recurring_owner_claimed", mapping.activeInstanceId !== mapping.eventId
      && !mapping.calendarNativeRecurring && !mapping.todoistPhaseBVersion && mapping.recurrenceOwner !== "todoist"],
    ["completed_task_identity_mismatch", Boolean(task && task.id === mapping.taskId && task.project_id === projectId)],
    ["task_not_terminal_nonrecurring", Boolean(task && task.is_completed === true && !task.is_deleted
      && task.due?.is_recurring !== true)],
    ["task_completion_timestamp_invalid", Boolean(task && typeof task.completed_at === "string"
      && Number.isFinite(Date.parse(task.completed_at)))],
    ["task_completion_in_future", Boolean(task && typeof task.completed_at === "string"
      && Date.parse(task.completed_at) <= nowMs)],
    ["task_completion_grace_pending", Boolean(task && typeof task.completed_at === "string"
      && nowMs - Date.parse(task.completed_at) >= 7 * 24 * 60 * 60_000)],
    ["occurrence_identity_mismatch", Boolean(occurrence && occurrence.id === mapping.eventId
      && occurrence.status === "confirmed" && occurrence.recurringEventId === mapping.masterEventId
      && (!mapping.recurrenceId || occurrence.recurringEventId === mapping.recurrenceId))],
    ["original_occurrence_start_missing_or_changed", Boolean(occurrence?.originalStartTime
      && (occurrence.originalStartTime.dateTime || occurrence.originalStartTime.date)
      && (!mapping.originalStart || occurrence.originalStartTime.dateTime === mapping.originalStart
        || occurrence.originalStartTime.date === mapping.originalStart))],
    ["master_series_identity_mismatch", Boolean(master && master.id === mapping.masterEventId
      && !master.recurringEventId && master.status === "confirmed" && master.recurrence?.length
      && master.iCalUID && master.iCalUID === mapping.seriesId)],
    ["provider_version_missing", Boolean((occurrence?.etag || occurrence?.updated)
      && (master?.etag || master?.updated))],
  ];
  const failed = checks.find(([, passed]) => !passed);
  if (failed) return failed[0];

  const occurrenceShared = occurrence!.extendedProperties?.shared || {};
  const masterShared = master!.extendedProperties?.shared || {};
  const occurrenceOwners = [...new Set([occurrenceShared.taskId, occurrenceShared.syncTaskId].filter(Boolean))];
  const masterOwners = [...new Set([masterShared.taskId, masterShared.syncTaskId].filter(Boolean))];
  const occurrenceOwnedByHistory = occurrenceOwners.length > 0
    && occurrenceOwners.every(id => id === mapping.taskId);
  // Google can expose the active series owner's shared properties on every
  // occurrence. The exact project mapping comment identifies the historical
  // one-off task; accept that inherited owner only when it agrees with the
  // master and names a different task.
  const occurrenceInheritsActiveOwner = masterOwners.length > 0
    && occurrenceOwners.length === masterOwners.length
    && occurrenceOwners.every(id => masterOwners.includes(id) && id !== mapping.taskId);
  if (!(occurrenceOwnedByHistory || occurrenceInheritsActiveOwner)) return "occurrence_shared_owner_mismatch";
  if (!masterOwners.every(id => id !== mapping.taskId)) return "master_claims_completed_task";
  if (occurrenceShared.syncProfile && occurrenceShared.syncProfile !== profile
    || masterShared.syncProfile && masterShared.syncProfile !== profile) return "shared_profile_mismatch";
  if (occurrenceShared.syncCalendarId && occurrenceShared.syncCalendarId !== calendarId
    || masterShared.syncCalendarId && masterShared.syncCalendarId !== calendarId) return "shared_calendar_mismatch";
  if (occurrenceShared.syncMasterEventId && occurrenceShared.syncMasterEventId !== mapping.masterEventId)
    return "shared_master_id_mismatch";
  if (occurrenceShared.syncSeriesId && occurrenceShared.syncSeriesId !== mapping.seriesId)
    return "shared_series_id_mismatch";
  return undefined;
}
