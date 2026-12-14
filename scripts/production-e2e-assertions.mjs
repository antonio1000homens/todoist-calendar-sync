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

/** Compare provider-visible schedule/history while ignoring transport metadata
 * such as ETags, updated timestamps and shared correlation properties. */
export function calendarSchedule(master, instances) {
  const eventSchedule = event => ({
    id: event.id,
    status: event.status || "confirmed",
    recurringEventId: event.recurringEventId || null,
    originalStartTime: event.originalStartTime || null,
    start: event.start || null,
    end: event.end || null,
    summary: event.summary || "",
    description: event.description || "",
    recurrence: event.recurrence || null,
  });
  return JSON.stringify({
    master: eventSchedule(master),
    instances: instances.map(eventSchedule).sort((left, right) => left.id.localeCompare(right.id)),
  });
}

/** Retry pending generations that have no confirmed queue admission; only
 * wait through the lease for requests that were durably enqueued already. */
export function reconciliationCanBeRecovered(state, now = Date.now()) {
  if (!state?.pending) return true;
  if (!state.lastEnqueuedAt || state.lastFailedAt) return true;
  const stalledAt = state.lastProgressAt || state.lastStartedAt || state.lastEnqueuedAt;
  const stalledAtMs = Date.parse(stalledAt || "");
  return Number.isFinite(stalledAtMs) && now - stalledAtMs >= 15 * 60_000;
}

/** Verify that ordinary reconciliation after local Todoist completion kept
 * one native task mapped to the same Calendar series and current occurrence. */
export function nativeRecurringPairAfterReconciliation({
  task, tasks, mapping, master, instances, taskId, title, masterEventId, priorMaster, priorInstances,
}) {
  const active = instances.find(event => event.id === mapping?.activeInstanceId);
  const due = task?.due?.datetime || task?.due?.date;
  const activeStart = active?.start?.dateTime || active?.start?.date;
  return Boolean(task?.id === taskId && task.due?.is_recurring && due
    && tasks.filter(candidate => candidate.content === title && !candidate.is_deleted
      && !candidate.is_completed && !candidate.completed_at).length === 1
    && mapping?.taskId === taskId && mapping.masterEventId === masterEventId
    && master?.id === masterEventId && master.status === "confirmed" && master.recurrence?.length
    && active?.status === "confirmed" && active.recurringEventId === masterEventId
    && sameProviderInstant(activeStart, due)
    && calendarSchedule(master, instances) === calendarSchedule(priorMaster, priorInstances));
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
