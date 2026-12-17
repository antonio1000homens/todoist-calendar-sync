import { mirroredMetadataBaseline, mirroredMetadataHash } from "../dist/provider-sync-baseline.js";

function parseLogRecord(message) {
  if (typeof message !== "string") return undefined;
  try { return JSON.parse(message); } catch { /* Runtime prefixes can precede the structured JSON payload. */ }
  const start = message.indexOf("{");
  const end = message.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try { return JSON.parse(message.slice(start, end + 1)); } catch { return undefined; }
}

export function summarizeProviderCorrelation({
  profile, projectId, calendarId, task, master, mappings, activeOccurrence, seriesInstances = [],
}) {
  const candidates = mappings.filter(entry => entry.payload.profile === profile
    && entry.payload.projectId === projectId && entry.payload.taskId === task?.id);
  const mapping = candidates.length === 1 ? candidates[0].payload : undefined;
  const shared = master?.extendedProperties?.shared || {};
  const activeShared = activeOccurrence?.extendedProperties?.shared || {};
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
  const taskDueMs = taskDue ? Date.parse(taskDue) : NaN;
  const relatedInstances = Array.isArray(seriesInstances)
    ? seriesInstances.filter(instance => instance?.recurringEventId === master?.id) : [];
  const laterConfirmedInstances = relatedInstances.filter(instance => {
    if (instance?.status !== "confirmed") return false;
    const start = instance.start?.dateTime || instance.start?.date;
    const startMs = start ? Date.parse(start) : NaN;
    return Number.isFinite(startMs) && Number.isFinite(taskDueMs) && startMs > taskDueMs;
  });
  const metadata = mapping ? mirroredMetadataBaseline(mapping) : undefined;
  const metadataEvidence = metadata ? {
    titleBaselinePresent: metadata.title !== undefined,
    descriptionBaselinePresent: metadata.description !== undefined,
    titleMatchesTask: metadata.title === undefined ? null : metadata.title === mirroredMetadataHash("title", task?.content),
    titleMatchesMaster: metadata.title === undefined ? null : metadata.title === mirroredMetadataHash("title", master?.summary),
    descriptionMatchesTask: metadata.description === undefined ? null : metadata.description === mirroredMetadataHash("description", task?.description),
    descriptionMatchesMaster: metadata.description === undefined ? null : metadata.description === mirroredMetadataHash("description", master?.description),
  } : null;
  return {
    status: "readback_completed",
    taskEvidence: {
      id: task?.id || null,
      projectId: task?.project_id || null,
      dueDate: task?.due?.date || null,
      dueDateTime: task?.due?.datetime || null,
      dueString: task?.due?.string || null,
      recurring: Boolean(task?.due?.is_recurring),
      completed: task?.is_completed === true,
      deleted: task?.is_deleted === true,
      completedAtPresent: typeof task?.completed_at === "string",
    },
    masterEvidence: {
      id: master?.id || null,
      iCalUID: master?.iCalUID || null,
      status: master?.status || null,
      recurrence: master?.recurrence || [],
      created: master?.created || null,
      updated: master?.updated || null,
      sequence: Number.isFinite(master?.sequence) ? master.sequence : null,
      creatorEmail: master?.creator?.email || null,
    },
    sharedCorrelation: {
      schemaVersion: shared.syncSchemaVersion || null,
      profile: shared.syncProfile || null,
      calendarId: shared.syncCalendarId || null,
      taskId: shared.taskId || null,
      syncTaskId: shared.syncTaskId || null,
      eventId: shared.syncEventId || null,
      masterEventId: shared.syncMasterEventId || null,
      seriesId: shared.syncSeriesId || null,
    },
    splitLineageEvidence: {
      historyOnly: shared.syncHistoryOnly || null,
      historyTaskId: shared.syncHistoryTaskId || null,
      historySuccessorId: shared.syncHistorySuccessorId || null,
      historyCutoff: shared.syncHistoryCutoff || null,
      historyMasterId: shared.syncHistoryMasterId || null,
      splitVersion: shared.syncSplitVersion || null,
    },
    projectMapping: mapping ? {
      profile: mapping.profile || null,
      projectId: mapping.projectId || null,
      calendarId: mapping.calendarId || null,
      taskId: mapping.taskId || null,
      eventId: mapping.eventId || null,
      masterEventId: mapping.masterEventId || null,
      seriesId: mapping.seriesId || null,
      activeInstanceId: mapping.activeInstanceId || null,
      originalStart: mapping.originalStart || null,
      activeEffectiveStart: mapping.activeEffectiveStart || null,
      hasTodoistPhaseBVersion: Boolean(mapping.todoistPhaseBVersion),
      mappingRevision: Number.isFinite(mapping.mappingRevision) ? mapping.mappingRevision : null,
      updatedAt: mapping.updatedAt || null,
    } : null,
    metadataEvidence,
    activeOccurrenceEvidence: activeOccurrence ? {
      id: activeOccurrence.id || null,
      status: activeOccurrence.status || null,
      recurringEventId: activeOccurrence.recurringEventId || null,
      originalStart: originalStart || null,
      start: occurrenceStart || null,
      sharedCorrelation: {
        schemaVersion: activeShared.syncSchemaVersion || null,
        profile: activeShared.syncProfile || null,
        calendarId: activeShared.syncCalendarId || null,
        taskId: activeShared.taskId || null,
        syncTaskId: activeShared.syncTaskId || null,
      },
    } : null,
    seriesInstanceEvidence: Array.isArray(seriesInstances) ? {
      count: relatedInstances.length,
      confirmedCount: relatedInstances.filter(instance => instance.status === "confirmed").length,
      cancelledCount: relatedInstances.filter(instance => instance.status === "cancelled").length,
      laterConfirmedCount: laterConfirmedInstances.length,
      latestLaterConfirmedStart: laterConfirmedInstances.map(instance => instance.start?.dateTime || instance.start?.date)
        .filter(value => typeof value === "string").sort().at(-1) || null,
    } : null,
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

export function summarizeAuditLogEvents(events, profile, taskId, masterEventId, profileOnly = false) {
  const allowed = new Set([
    "calendar_recurrence_legacy_occurrence_identity_unverified",
    "calendar_recurrence_reconciliation_unverified",
    "calendar_recurrence_recovery_stale_master",
    "calendar_recurrence_provider_correlation_stale",
    "calendar_snapshot_recurring_identity_conflict",
    "todoist_snapshot_reconcile_historical_occurrence_retirement_deferred",
    "todoist_snapshot_reconcile_completed_retirement_deferred",
    "todoist_snapshot_reconcile_completion_evidence_deferred",
    "todoist_snapshot_reconcile_completed_mapping_retired",
    "todoist_recurring_occurrence_reschedule_deferred",
    "todoist_recurring_occurrence_reschedule_unsupported",
    "todoist_recurring_occurrence_reschedule_suppressed",
    "todoist_recurring_occurrence_rescheduled",
    "delivery_started",
    "delivery_completed",
    "delivery_transient_retry_scheduled",
    "delivery_failed_for_dlq",
  ]);
  const selected = [];
  for (const event of events) {
    const record = parseLogRecord(event.message);
    if (!record || typeof record !== "object") continue;
    const eventProfile = record.profile || record.delivery?.profile;
    if (!allowed.has(record.event) || eventProfile !== profile
      || !profileOnly && record.taskId !== taskId && record.masterEventId !== masterEventId) continue;
    const summary = {
      timestamp: Number.isFinite(event.timestamp) ? new Date(event.timestamp).toISOString() : null,
      event: record.event,
      ...(!profileOnly ? {
        taskId: typeof record.taskId === "string" ? record.taskId : null,
        masterEventId: typeof record.masterEventId === "string" ? record.masterEventId : null,
      } : {}),
      reason: typeof record.reason === "string" ? record.reason : null,
      checks: record.checks && typeof record.checks === "object" ? Object.fromEntries(
        Object.entries(record.checks).filter(([name, value]) => ["completed", "deleted", "recurring",
          "validCompletionAge", "projectMatches", "mappingProfileMatches", "calendarConfirmed",
          "calendarIdentityMatches", "calendarIdentityCompatible", "retainedEvidencePresent"].includes(name)
          && typeof value === "boolean")) : undefined,
    };
    if (profileOnly && ["delivery_started", "delivery_completed", "delivery_transient_retry_scheduled", "delivery_failed_for_dlq"]
      .includes(record.event)) {
      const delivery = record.delivery && typeof record.delivery === "object" ? record.delivery : {};
      const eventName = delivery.todoist?.eventName;
      Object.assign(summary, {
        deliveryKind: ["calendar", "todoist", "reconcile"].includes(delivery.kind) ? delivery.kind : null,
        todoistEvent: typeof eventName === "string" && /^[a-z:_-]{1,80}$/.test(eventName) ? eventName : null,
        disposition: typeof record.dlqPolicy?.disposition === "string"
          && /^[a-z_]{1,80}$/.test(record.dlqPolicy.disposition) ? record.dlqPolicy.disposition : null,
        dlqAction: ["durable_handoff_acknowledge_source", "native_sqs_redrive", "retain_source_until_handoff_or_redrive"]
          .includes(record.dlqPolicy?.action) ? record.dlqPolicy.action : null,
        receiveCount: Number.isInteger(record.receiveCount) ? record.receiveCount
          : Number.isInteger(record.sqs?.receiveCount) ? record.sqs.receiveCount : null,
        providerStatus: Number.isInteger(record.error?.status) && record.error.status >= 400 && record.error.status <= 599
          ? record.error.status : null,
      });
    }
    selected.push(summary);
  }
  return selected.sort((a, b) => (a.timestamp || "").localeCompare(b.timestamp || "")).slice(-30);
}

export function summarizeProfileAuditEventCounts(events, profile) {
  const counts = new Map();
  for (const event of events) {
    const record = parseLogRecord(event.message);
    if (!record || typeof record !== "object") continue;
    if ((record.profile || record.delivery?.profile) !== profile
      || typeof record.event !== "string" || !/^[a-z][a-z0-9_]{0,99}$/.test(record.event)) continue;
    counts.set(record.event, (counts.get(record.event) || 0) + 1);
  }
  return [...counts].sort(([left], [right]) => left.localeCompare(right))
    .map(([event, count]) => ({ event, count }));
}

export function summarizeProfileAuditMessageShapes(events, profile) {
  const result = { total: events.length, stringMessage: 0, missingMessage: 0, startsObject: 0, startsQuoted: 0,
    containsObjectPayload: 0,
    json: 0, hasEventName: 0, topProfile: 0, nestedDeliveryProfile: 0, matchingProfileEvent: 0 };
  for (const event of events) {
    if (typeof event.message !== "string") { result.missingMessage += 1; continue; }
    result.stringMessage += 1;
    const message = event.message.trimStart();
    if (message.startsWith("{")) result.startsObject += 1;
    if (message.startsWith('"')) result.startsQuoted += 1;
    if (message.includes("{")) result.containsObjectPayload += 1;
    const record = parseLogRecord(message);
    if (!record || typeof record !== "object") continue;
    result.json += 1;
    if (typeof record.event === "string") result.hasEventName += 1;
    if (record.profile === profile) result.topProfile += 1;
    if (record.delivery?.profile === profile) result.nestedDeliveryProfile += 1;
    if ((record.profile === profile || record.delivery?.profile === profile) && typeof record.event === "string")
      result.matchingProfileEvent += 1;
  }
  return result;
}

export function summarizeSplitRepairLogEvents(events, profile, taskId) {
  const selected = [];
  for (const event of events) {
    let record;
    try { record = JSON.parse(event.message || ""); } catch { continue; }
    if (record.event !== "calendar_split_mapping_repair_blocked" || record.profile !== profile
      || record.taskId !== taskId) continue;
    selected.push({
      timestamp: Number.isFinite(event.timestamp) ? new Date(event.timestamp).toISOString() : null,
      reason: typeof record.reason === "string" ? record.reason : null,
      oldMasterEventId: typeof record.oldMasterEventId === "string" ? record.oldMasterEventId : null,
      masterEventId: typeof record.masterEventId === "string" ? record.masterEventId : null,
      eventId: typeof record.eventId === "string" ? record.eventId : null,
    });
  }
  return selected.sort((a, b) => (a.timestamp || "").localeCompare(b.timestamp || "")).slice(-10);
}

export function summarizeSyncControlEvidence(entries) {
  return Object.fromEntries(entries.map(({ label, control }) => [label, control ? {
    excluded: control.excluded === true,
    activeRepairPresent: typeof control.activeRepair === "string" && control.activeRepair.length > 0,
    pendingRefresh: control.pendingRefresh === true,
  } : null]));
}
