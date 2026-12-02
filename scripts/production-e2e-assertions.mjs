/** Return the single active machine mapping for this project/task pair.
 * Live acceptance must fail on stale or duplicate mappings instead of
 * accepting whichever entry happens to appear first in provider pagination. */
export function uniqueProjectTaskMapping(index, projectId, taskId) {
  const entries = [...new Map((index?.parsed || [])
    .filter((entry) => entry.payload.projectId === projectId && entry.payload.taskId === taskId)
    .map((entry) => [entry.comment.id, entry])).values()];
  if (entries.length > 1) {
    throw new Error(`Expected one active mapping comment for task ${taskId}; found ${entries.length}`);
  }
  return entries[0];
}

export function uniqueProjectTaskMappingForEvent(index, projectId, eventId, taskId) {
  const entry = uniqueProjectTaskMapping(index, projectId, taskId);
  if (!entry) return undefined;
  return entry.payload.eventId === eventId || entry.payload.masterEventId === eventId
    ? entry : undefined;
}

export function uniqueProjectEventMapping(index, projectId, eventId) {
  const entries = [...new Map((index?.parsed || [])
    .filter((entry) => entry.payload.projectId === projectId
      && (entry.payload.eventId === eventId || entry.payload.masterEventId === eventId))
    .map((entry) => [entry.comment.id, entry])).values()];
  if (entries.length > 1) {
    throw new Error(`Expected at most one active mapping comment for event ${eventId}; found ${entries.length}`);
  }
  return entries[0];
}

/** Google Calendar retains a cancelled resource ID after DELETE. */
export function calendarResourceAbsent(event) {
  return !event || event.status === "cancelled";
}

export function sameProviderInstant(left, right) {
  const leftTime = Date.parse(left || "");
  const rightTime = Date.parse(right || "");
  return Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime === rightTime;
}

export function calendarOwnedRecurrenceCorrelationMatches({ event, mapping, profile, calendarId, masterEventId }) {
  const shared = event?.extendedProperties?.shared;
  return Boolean(shared && mapping
    && shared.taskId === mapping.taskId && shared.syncTaskId === mapping.taskId
    && shared.syncProfile === profile && shared.syncCalendarId === calendarId
    && shared.syncEventId === masterEventId && shared.syncMasterEventId === masterEventId
    && shared.syncActiveInstanceId === mapping.activeInstanceId && shared.syncProgressVersion === "1"
    && mapping.profile === profile && mapping.calendarId === calendarId
    && mapping.masterEventId === masterEventId && mapping.taskId
    && mapping.eventId === mapping.activeInstanceId && mapping.calendarProgressVersion === 1);
}

export function unsupportedCalendarRecurrencePreserved({
  readback,
  expectedEventId,
  expectedRule,
  tasks,
  fixtureTitle,
  mapping,
}) {
  return Boolean(readback?.id && readback.id === expectedEventId && readback.status === "confirmed"
    && Array.isArray(expectedRule) && expectedRule.length > 0
    && Array.isArray(readback.recurrence)
    && JSON.stringify(readback.recurrence) === JSON.stringify(expectedRule)
    && !tasks.some((task) => task.content === fixtureTitle)
    && !mapping);
}

// Completion advances Todoist immediately, before the sync worker applies a
// moved/cancelled Calendar exception and commits the provider mapping. Accept
// only a coherent readback of the final task and exact logical occurrence.
export function recurringCompletionChecks({
  task, mapping, taskId, masterEventId, nextInstanceId,
  expectedDue, expectedTitle, expectedOriginalStart, completedOriginalStart,
}) {
  const sameStart = (left, right) => Boolean(left && right && (
    /^\d{4}-\d{2}-\d{2}$/.test(right)
      ? left === right
      : typeof left === "string" && left.includes("T") && sameProviderInstant(left, right)
  ));
  return {
    task_identity: task?.id === taskId,
    task_recurring: Boolean(task?.due?.is_recurring && !task.is_completed && !task.is_deleted),
    task_due: sameStart(task?.due?.datetime || task?.due?.date, expectedDue),
    task_title: expectedTitle === undefined || task?.content === expectedTitle,
    mapping_task: mapping?.taskId === taskId,
    mapping_master: mapping?.masterEventId === masterEventId,
    mapping_instance: mapping?.eventId === nextInstanceId && mapping?.activeInstanceId === nextInstanceId,
    mapping_original: sameStart(mapping?.originalStart, expectedOriginalStart),
    mapping_due: sameStart(mapping?.activeEffectiveStart, expectedDue),
    mapping_progress: mapping?.calendarProgressVersion === 1
      && sameStart(mapping?.completedThroughOriginalStart, completedOriginalStart),
  };
}
