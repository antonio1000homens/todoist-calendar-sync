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

/** Acceptance predicate for deleting the mapped current recurring occurrence.
 * The task must advance without fabricating completion or changing its series. */
export function currentOccurrenceDeletionConverged({ task, master, mapping, deletedOccurrence, tasks,
  taskId, projectId, masterEventId, expectedDue, expectedRecurrence, fixtureTitle }) {
  const shared = master?.extendedProperties?.shared || {};
  return Boolean(task?.id === taskId && task.project_id === projectId && task.due?.is_recurring
    && !task.is_completed && !task.completed_at
    && sameProviderInstant(task.due?.datetime || task.due?.date, expectedDue)
    && master?.id === masterEventId && JSON.stringify(master.recurrence) === JSON.stringify(expectedRecurrence)
    && shared.taskId === taskId && shared.syncTaskId === taskId
    && mapping?.taskId === taskId && mapping.masterEventId === masterEventId && mapping.seriesId === taskId
    && calendarResourceAbsent(deletedOccurrence)
    && Array.isArray(tasks) && tasks.filter(item => !item.is_deleted && item.content === fixtureTitle).length === 1);
}

/** Recover a disposable recurring master for cleanup from a bounded occurrence
 * window when provider correlation was never written. Require the unique token
 * title and description on both the expanded occurrence and its live master. */
export async function findRecurringFixtureMasterForCleanup({ calendar, due, title, description }) {
  const dueMs = Date.parse(due || "");
  if (!Number.isFinite(dueMs) || typeof title !== "string" || typeof description !== "string") {
    throw new Error("Recurring fixture cleanup identity is incomplete");
  }
  const start = new Date(dueMs - 3 * 24 * 60 * 60 * 1000).toISOString();
  const end = new Date(dueMs + 4 * 24 * 60 * 60 * 1000).toISOString();
  const occurrences = await calendar.listOccurrencesInWindow(start, end);
  const masterIds = new Set(occurrences
    .filter(event => event.summary === title && event.description === description
      && typeof event.recurringEventId === "string" && event.recurringEventId)
    .map(event => event.recurringEventId));
  if (masterIds.size > 1) throw new Error("Recurring fixture cleanup found ambiguous masters");
  if (masterIds.size === 0) return undefined;
  const [masterId] = masterIds;
  const master = await calendar.getEvent(masterId);
  if (!master || master.id !== masterId || !Array.isArray(master.recurrence) || !master.recurrence.length
    || master.summary !== title || master.description !== description) {
    throw new Error("Recurring fixture cleanup master did not match its exact identity");
  }
  return master.id;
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

/** Convert reconciliation runner failures into stable, non-sensitive codes.
 * Never include provider identifiers, AWS messages, or request payloads. */
export function reconciliationFailureCode(error) {
  const message = typeof error?.message === "string" ? error.message : "";
  const unlinkedDiscoveryPrefix = "calendar_unlinked_series_discovery_failed:";
  if (message.startsWith(unlinkedDiscoveryPrefix)) {
    const expected = [
      "master_recurring", "master_task_link", "master_sync_task_link", "task_identity_preserved",
      "task_project_preserved", "task_title_matches_master", "task_description_matches_master",
      "task_due_recurring", "task_due_preserved", "mapping_task_identity", "mapping_master_identity",
      "mapping_series_identity", "legacy_mapping_absent",
    ];
    const checks = message.slice(unlinkedDiscoveryPrefix.length).split(",").map(value => value.split("="));
    if (checks.length === expected.length
      && checks.every(([name, value]) => expected.includes(name) && ["true", "false"].includes(value))
      && new Set(checks.map(([name]) => name)).size === expected.length
      && expected.every(name => checks.some(([check]) => check === name))) {
      return unlinkedDiscoveryPrefix + expected.map(name => {
        const [, value] = checks.find(([check]) => check === name);
        return `${name}=${value}`;
      }).join(",");
    }
    return undefined;
  }
  const codes = new Map([
    ["Provider edit reconciliation queue admission failed", "queue_admission_failed"],
    ["Provider edit reconciliation was not independently queued", "not_independently_queued"],
    ["Provider edit reconciliation needs review", "terminal_needs_review"],
    ["Provider edit reconciliation queue admission returned no result", "queue_admission_unknown"],
    ["Reconciliation was not queued", "not_queued"],
    ["Reconciliation queue admission failed", "queue_admission_failed"],
    ["Reconciliation recovery limit was exhausted", "recovery_limit_exhausted"],
    ["Reconciliation generation changed", "generation_changed"],
    ["Reconciliation timed out", "reconciliation_timeout"],
  ]);
  if (codes.has(message)) return `reconciliation_${codes.get(message)}`;
  if (/^Unable to request reconciliation for (?:antonio|home|work) because state changed repeatedly$/.test(message)) {
    return "reconciliation_request_state_changed_repeatedly";
  }
  if (error?.name === "AbortError" || error?.name === "TimeoutError") return "provider_request_timeout";
  const status = Number(error?.$metadata?.httpStatusCode || error?.status);
  if (Number.isInteger(status) && status >= 100 && status <= 599) return `provider_http_status_${status}`;
  if (error?.$metadata && typeof error.name === "string"
    && /^[A-Za-z][A-Za-z0-9]{0,60}$/.test(error.name)) return `aws_${error.name}`;
  return undefined;
}

/** Wait for an independently queued reconciliation, re-admitting its durable
 * generation only after it has failed or stopped making progress for the
 * worker lease. */
export async function waitForReconciliationCompletion({
  state, request, profile, initialRequest, timeoutMs,
  pollIntervalMs = 3000, maxRecoveries = 2,
  now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  onRecovery = () => {},
}) {
  if (!initialRequest?.queued || !initialRequest.generation) {
    throw new Error("Reconciliation was not queued");
  }
  const deadline = now() + timeoutMs;
  let expectedGeneration = initialRequest.generation;
  let recoveries = 0;
  let queueAdmissionFailures = 0;
  while (now() < deadline) {
    const current = await state.getReconciliationState(profile);
    if (current?.generation !== expectedGeneration) {
      throw new Error("Reconciliation generation changed");
    }
    if (current && !current.pending) return current;
    if (current?.pending && reconciliationCanBeRecovered(current, now())) {
      if (recoveries >= maxRecoveries) {
        throw new Error("Reconciliation recovery limit was exhausted");
      }
      const next = await request();
      if (next.enqueueError) {
        queueAdmissionFailures += 1;
        if (queueAdmissionFailures > maxRecoveries) {
          throw new Error("Reconciliation queue admission failed");
        }
        await sleep(pollIntervalMs);
        continue;
      }
      if (!next.queued && !next.coalesced) {
        throw new Error("Reconciliation was not queued");
      }
      if (next.queued) queueAdmissionFailures = 0;
      expectedGeneration = next.generation;
      recoveries += 1;
      onRecovery(recoveries, next);
    }
    await sleep(pollIntervalMs);
  }
  throw new Error("Reconciliation timed out");
}

/** Delete only the still-current mapped occurrence. A Calendar 412 is safe to
 * retry after rereading its immutable instance identity, schedule and mapping. */
export async function deleteCurrentOccurrenceWithRetry({
  calendar, todoist, getMapping, taskId, event, expectedDue,
  maxAttempts = 3, onPreconditionRetry = () => {},
}) {
  const identity = value => value?.originalStartTime?.dateTime || value?.originalStartTime?.date;
  const due = value => value?.due?.datetime || value?.due?.date;
  const start = value => value?.start?.dateTime || value?.start?.date;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const [liveEvent, liveTask, mapping] = await Promise.all([
      calendar.getEvent(event.id), todoist.getTask(taskId), getMapping(),
    ]);
    if (calendarResourceAbsent(liveEvent)) return "already_absent";
    if (liveEvent.id !== event.id || liveEvent.recurringEventId !== event.recurringEventId
      || identity(liveEvent) !== identity(event)
      || !sameProviderInstant(due(liveTask), expectedDue)
      || !sameProviderInstant(start(liveEvent), expectedDue)) {
      throw new Error("Calendar current occurrence changed before guarded acceptance deletion");
    }
    if (!liveEvent.etag) throw new Error("Calendar current occurrence has no ETag before guarded acceptance deletion");
    try {
      await calendar.deleteEventIfUnchanged(liveEvent.id, liveEvent.etag);
      return "deleted";
    } catch (error) {
      const status = Number(error?.status || error?.$metadata?.httpStatusCode || 0);
      if (status !== 412 || attempt === maxAttempts - 1) throw error;
      onPreconditionRetry(attempt + 1);
    }
  }
  throw new Error("Calendar current occurrence deletion retry limit was exhausted");
}

export function calendarOwnedRecurrenceCorrelationMatches({ event, mapping, profile, calendarId, masterEventId }) {
  const shared = event?.extendedProperties?.shared;
  return Boolean(shared && mapping
    && shared.taskId === mapping.taskId && shared.syncTaskId === mapping.taskId
    && shared.syncProfile === profile && shared.syncCalendarId === calendarId
    && shared.syncEventId === masterEventId && shared.syncMasterEventId === masterEventId
    && mapping.profile === profile && mapping.calendarId === calendarId
    && mapping.masterEventId === masterEventId && mapping.taskId
    && shared.syncSeriesId === mapping.seriesId);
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
