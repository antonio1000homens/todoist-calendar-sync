export function summarizeProviderCorrelation({
  profile, projectId, calendarId, task, master, mappings, activeOccurrence,
}) {
  const candidates = mappings.filter(entry => entry.payload.profile === profile
    && entry.payload.projectId === projectId && entry.payload.taskId === task?.id);
  const mapping = candidates.length === 1 ? candidates[0].payload : undefined;
  const shared = master?.extendedProperties?.shared || {};
  const seriesMatches = Boolean(mapping && (mapping.seriesId === task?.id
    || mapping.seriesId === (master?.iCalUID || master?.id)));
  const mappingProfileMatches = mapping?.profile === profile;
  const mappingProjectMatches = mapping?.projectId === projectId;
  const mappingCalendarMatches = mapping?.calendarId === calendarId;
  const mappingTaskMatches = mapping?.taskId === task?.id;
  const mappingMasterEventMatches = mapping?.masterEventId === master?.id;
  const mappingSeriesMatches = seriesMatches;
  const mappingIdentityMatches = Boolean(mapping && mappingProfileMatches && mappingProjectMatches
    && mappingCalendarMatches && mappingTaskMatches && mappingMasterEventMatches && mappingSeriesMatches);
  const sharedSchemaMatches = shared.syncSchemaVersion === "2";
  const sharedProfileMatches = shared.syncProfile === profile;
  const sharedCalendarMatches = shared.syncCalendarId === calendarId;
  const sharedTaskIdMatches = shared.taskId === task?.id;
  const sharedSyncTaskIdMatches = shared.syncTaskId === task?.id;
  const sharedEventMatches = shared.syncEventId === master?.id;
  const sharedMasterEventMatches = shared.syncMasterEventId === master?.id;
  const sharedSeriesMatches = Boolean(mapping && shared.syncSeriesId === mapping.seriesId);
  const sharedIdentityMatches = Boolean(mapping && sharedSchemaMatches && sharedProfileMatches
    && sharedCalendarMatches && sharedTaskIdMatches && sharedSyncTaskIdMatches && sharedEventMatches
    && sharedMasterEventMatches && sharedSeriesMatches);
  const originalStart = activeOccurrence?.originalStartTime?.date
    || activeOccurrence?.originalStartTime?.dateTime;
  const taskDue = task?.due?.date || task?.due?.datetime;
  const occurrenceStart = activeOccurrence?.start?.date || activeOccurrence?.start?.dateTime;
  return {
    status: "readback_completed",
    taskFound: Boolean(task),
    taskInConfiguredProject: task?.project_id === projectId,
    taskRecurring: Boolean(task?.due?.is_recurring),
    taskDuePresent: Boolean(taskDue),
    masterFound: Boolean(master),
    masterConfirmed: master?.status === "confirmed",
    masterRecurring: Boolean(master?.recurrence?.length),
    matchingProjectMappingCount: candidates.length,
    mappingProfileMatches,
    mappingProjectMatches,
    mappingCalendarMatches,
    mappingTaskMatches,
    mappingMasterEventMatches,
    mappingSeriesMatches,
    mappingIdentityMatches,
    mappingEventIdIsMaster: Boolean(mapping && mapping.eventId === master?.id),
    mappingEventIdMatchesActiveInstance: Boolean(mapping?.activeInstanceId
      && mapping.eventId === mapping.activeInstanceId),
    mappingHasActiveInstanceMetadata: Boolean(mapping?.activeInstanceId || mapping?.activeEffectiveStart
      || mapping?.originalStart),
    sharedSchemaMatches,
    sharedProfileMatches,
    sharedCalendarMatches,
    sharedTaskIdMatches,
    sharedSyncTaskIdMatches,
    sharedEventMatches,
    sharedMasterEventMatches,
    sharedSeriesMatches,
    sharedIdentityMatches,
    sharedSyncEventIdIsMaster: shared.syncEventId === master?.id,
    sharedSyncMasterEventIdIsMaster: shared.syncMasterEventId === master?.id,
    activeOccurrenceFound: Boolean(activeOccurrence),
    activeOccurrenceBelongsToMaster: Boolean(activeOccurrence
      && activeOccurrence.recurringEventId === master?.id && activeOccurrence.status === "confirmed"),
    activeOccurrenceOriginalStartMatches: Boolean(originalStart && mapping?.originalStart
      && originalStart === mapping.originalStart),
    activeOccurrenceStartMatchesTodoistDue: Boolean(occurrenceStart && taskDue && occurrenceStart === taskDue),
  };
}
