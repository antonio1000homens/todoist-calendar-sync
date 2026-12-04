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
  const { profile, projectId, calendarId, mapping, task, occurrence, master } = input;
  const nowMs = input.nowMs ?? Date.now();
  if (!Number.isFinite(nowMs) || mapping.profile !== profile || mapping.projectId !== projectId
    || mapping.calendarId && mapping.calendarId !== calendarId || !mapping.projectCommentId
    || !mapping.mappingRevision || !mapping.updatedAt || !Number.isFinite(Date.parse(mapping.updatedAt))
    || !mapping.masterEventId || !mapping.seriesId
    || mapping.activeInstanceId === mapping.eventId || mapping.calendarNativeRecurring
    || mapping.todoistPhaseBVersion || mapping.recurrenceOwner === "todoist"
    || !task || task.id !== mapping.taskId || task.project_id !== projectId
    || task.is_completed !== true || task.is_deleted || task.due?.is_recurring === true
    || typeof task.completed_at !== "string" || !Number.isFinite(Date.parse(task.completed_at))
    || Date.parse(task.completed_at) > nowMs
    || nowMs - Date.parse(task.completed_at) < 7 * 24 * 60 * 60_000
    || !occurrence || occurrence.id !== mapping.eventId || occurrence.status !== "confirmed"
    || occurrence.recurringEventId !== mapping.masterEventId
    || mapping.recurrenceId && occurrence.recurringEventId !== mapping.recurrenceId
    || !occurrence.originalStartTime || !(occurrence.originalStartTime.dateTime || occurrence.originalStartTime.date)
    || mapping.originalStart && occurrence.originalStartTime.dateTime !== mapping.originalStart
      && occurrence.originalStartTime.date !== mapping.originalStart
    || !master || master.id !== mapping.masterEventId || master.recurringEventId
    || master.status !== "confirmed" || !master.recurrence?.length
    || !master.iCalUID || master.iCalUID !== mapping.seriesId
    || !(occurrence.etag || occurrence.updated) || !(master.etag || master.updated)) return false;

  const occurrenceShared = occurrence.extendedProperties?.shared || {};
  const masterShared = master.extendedProperties?.shared || {};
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
  return (occurrenceOwnedByHistory || occurrenceInheritsActiveOwner)
    && masterOwners.every(id => id !== mapping.taskId)
    && (!occurrenceShared.syncProfile || occurrenceShared.syncProfile === profile)
    && (!masterShared.syncProfile || masterShared.syncProfile === profile)
    && (!occurrenceShared.syncCalendarId || occurrenceShared.syncCalendarId === calendarId)
    && (!masterShared.syncCalendarId || masterShared.syncCalendarId === calendarId)
    && (!occurrenceShared.syncMasterEventId || occurrenceShared.syncMasterEventId === mapping.masterEventId)
    && (!occurrenceShared.syncSeriesId || occurrenceShared.syncSeriesId === mapping.seriesId);
}
