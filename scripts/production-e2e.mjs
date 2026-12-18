import { createHash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { GetQueueAttributesCommand, SQSClient } from "@aws-sdk/client-sqs";
import { googleCredentials, profiles, todoistToken } from "../dist/config.js";
import { mirroredMetadataBaseline, mirroredMetadataHash, providerSyncBaseline } from "../dist/provider-sync-baseline.js";
import { GoogleCalendar, Todoist } from "../dist/providers.js";
import { buildProjectMappingIndex } from "../dist/mapping-comments.js";
import { StateRepository } from "../dist/repository.js";
import { SyncControls } from "../dist/review-store.js";
import { normalizedDescription } from "../dist/security.js";
import { requestReconciliation } from "../dist/queue.js";
import { calendarPhaseCCandidate, matchesCalendarPhaseCTask } from "../dist/calendar-todoist-phase-c.js";
import { todoistPhaseBCandidate } from "../dist/todoist-calendar-phase-b.js";
import { calendarRuleMatches, todoistRecurrenceToRrule } from "../dist/todoist-recurrence.js";
import {
  uniqueProjectEventMapping,
  calendarResourceAbsent,
  calendarSchedule,
  calendarOwnedRecurrenceCorrelationMatches,
  deleteCurrentOccurrenceWithRetry,
  waitForReconciliationCompletion,
  reconciliationCanBeRecovered,
  reconciliationFailureCode,
  sameProviderInstant,
  currentOccurrenceDeletionConverged,
  findRecurringFixtureMasterForCleanup,
  unsupportedCalendarRecurrencePreserved,
} from "./production-e2e-assertions.mjs";
import { providerNotFound, safeDeleteCalendar, safeDeleteTodoist } from "./production-provider-cleanup.mjs";
import { readProjectMappingSnapshot } from "./production-e2e-readback.mjs";

const PROFILE_NAMES = ["antonio"];
const DEFAULT_TIMEOUT_SECONDS = 180;
const POLL_INTERVAL_MS = 3000;
const RECONCILIATION_STALL_LEASE_MS = 15 * 60_000;
let lastAcceptanceStage = "provider_scope_verification";

class AcceptanceTimeoutError extends Error {
  constructor(stage, lastOperationFailureCode) {
    super(`Timed out waiting for ${stage}`);
    this.name = "AcceptanceTimeoutError";
    this.stage = stage;
    this.lastOperationFailureCode = lastOperationFailureCode;
  }
}

function parseArgs(argv) {
  const values = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) continue;
    const [key, inlineValue] = arg.slice(2).split("=", 2);
    if (inlineValue !== undefined) values.set(key, inlineValue);
    else if (argv[index + 1] && !argv[index + 1].startsWith("--")) values.set(key, argv[++index]);
    else values.set(key, "true");
  }
  const profile = values.get("profile") || process.env.E2E_PROFILE || "antonio";
  if (!PROFILE_NAMES.includes(profile)) throw new Error(`Production acceptance is only permitted for profile antonio; received ${profile}`);
  const timeoutSeconds = Number(values.get("timeout-seconds") || process.env.E2E_TIMEOUT_SECONDS || DEFAULT_TIMEOUT_SECONDS);
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 30 || timeoutSeconds > 900) {
    throw new Error("timeout-seconds must be between 30 and 900");
  }
  const cleanupRaw = values.get("cleanup") || process.env.E2E_CLEANUP || "true";
  const cleanup = !["false", "0", "no"].includes(String(cleanupRaw).toLowerCase());
  if (!cleanup) throw new Error("Production acceptance must clean up every disposable fixture");
  const correlationRecoveryOnly = values.get("correlation-recovery-only") === "true";
  const unlinkedRecurringDiscoveryOnly = values.get("unlinked-recurring-discovery-only") === "true";
  const currentOccurrenceDeletionOnly = values.get("current-occurrence-deletion-only") === "true";
  const mappedRecurringEditOnly = values.get("mapped-recurring-edit-only") === "true";
  const todoistCompletionLocalOnly = values.get("todoist-completion-local-only") === "true";
  if ([correlationRecoveryOnly, unlinkedRecurringDiscoveryOnly, currentOccurrenceDeletionOnly,
    mappedRecurringEditOnly, todoistCompletionLocalOnly].filter(Boolean).length > 1) {
    throw new Error("Choose only one targeted production acceptance mode");
  }
  return { profiles: [profile], timeoutMs: timeoutSeconds * 1000, cleanup,
    correlationRecoveryOnly, unlinkedRecurringDiscoveryOnly, currentOccurrenceDeletionOnly,
    mappedRecurringEditOnly, todoistCompletionLocalOnly };
}

function log(event, detail = {}) {
  if (!event.endsWith("_failed") && event !== "run_started" && event !== "run_passed") {
    lastAcceptanceStage = event.replace(/\b(?:home|antonio|work)\b/gi, "profile");
  }
  console.log(JSON.stringify({ service: "todoist-calendar-sync-production-e2e", event, ...detail }));
}

function acceptanceCheckpoint(profile, stage) {
  lastAcceptanceStage = stage;
  console.log(JSON.stringify({
    service: "todoist-calendar-sync-production-e2e",
    event: "acceptance_checkpoint",
    profile,
    stage,
  }));
}

function safeFailure(error) {
  if (typeof error?.message === "string" && error.message.startsWith("series_edit_")) {
    return error.message;
  }
  if (error instanceof AcceptanceTimeoutError) {
    const stage = error.stage.replace(/\b(?:home|antonio|work)\b/gi, "profile");
    return `timeout:${stage}${error.lastOperationFailureCode ? `:${error.lastOperationFailureCode}` : ""}`;
  }
  return reconciliationFailureCode(error) || "acceptance_operation_failed";
}

function safeProviderFailure(error) {
  const status = Number(error?.status ?? error?.$metadata?.httpStatusCode);
  if (Number.isInteger(status) && status >= 400 && status <= 599) return `provider_http_${status}`;
  if (error?.name === "AbortError" || error?.name === "TimeoutError") return "provider_request_timeout";
  return "provider_error_unknown";
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function poll(description, timeoutMs, operation, predicate) {
  lastAcceptanceStage = description.replace(/\b(?:home|antonio|work)\b/gi, "profile");
  const deadline = Date.now() + timeoutMs;
  let lastValue;
  let lastOperationFailureCode;
  while (Date.now() < deadline) {
    try {
      lastValue = await operation();
      if (await predicate(lastValue)) return lastValue;
    } catch (error) {
      lastOperationFailureCode = reconciliationFailureCode(error) || "operation_failed";
    }
    await sleep(POLL_INTERVAL_MS);
  }
  throw new AcceptanceTimeoutError(description, lastOperationFailureCode);
}

async function reconcileAfterProviderEdit(profile, timeoutMs, requester) {
  const state = new StateRepository();
  let request;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const existing = await poll(
      `${profile} existing reconciliation finishes or becomes recoverable`,
      Math.max(timeoutMs, RECONCILIATION_STALL_LEASE_MS + 60_000),
      () => state.getReconciliationState(profile),
      run => reconciliationCanBeRecovered(run),
    );
    if (existing?.pending) log("provider_edit_reconciliation_recovery_requested", {
      profile, status: existing.status || "unknown", requester,
    });
    try {
      request = await requestReconciliation(state, profile, "scheduled", undefined, { requester });
    } catch (error) {
      if (error?.message !== `Unable to request reconciliation for ${profile} because state changed repeatedly`
        || attempt === 9) throw error;
      await sleep(500);
      continue;
    }
    if (request.enqueueError) {
      log("provider_edit_reconciliation_queue_admission_retry", {
        profile, attempt: attempt + 1,
        errorName: request.enqueueErrorName || "unknown",
        errorStatus: request.enqueueErrorStatus || null,
      });
      if (attempt === 9) throw new Error("Provider edit reconciliation queue admission failed");
      await sleep(500);
      continue;
    }
    if (request.queued) break;
    if (!request.coalesced) throw new Error("Provider edit reconciliation queue admission failed");
    await sleep(500);
  }
  if (!request?.queued) throw new Error("Provider edit reconciliation was not independently queued");
  const completed = await waitForReconciliationCompletion({
    state, profile, initialRequest: request,
    timeoutMs: Math.max(timeoutMs, (RECONCILIATION_STALL_LEASE_MS + 60_000) * 2),
    request: () => requestReconciliation(state, profile, "scheduled", undefined, { requester }),
    onRecovery: recovery => log("provider_edit_reconciliation_retry_queued", { profile, requester, recovery }),
  });
  if (completed.status !== "succeeded") {
    lastAcceptanceStage = "provider_edit_reconciliation_terminal";
    log("provider_edit_reconciliation_terminal", {
      profile,
      status: completed.status === "needs_review" ? "needs_review" : "other",
      unresolved: Number.isFinite(completed.unresolved) ? completed.unresolved : null,
      conflictCount: Number.isFinite(completed.result?.conflict) ? completed.result.conflict : null,
      blockedCount: Number.isFinite(completed.result?.blocked) ? completed.result.blocked : null,
    });
    throw new Error("Provider edit reconciliation needs review");
  }
  return completed;
}

function futureWindow() {
  const start = new Date(Date.now() + 36 * 60 * 60 * 1000);
  start.setUTCMinutes(0, 0, 0);
  const end = new Date(start.getTime() + 30 * 60 * 1000);
  return { start, end };
}

function recurrenceMatrixMatchesCalendarTask(master, task, expectedRule, timeZone) {
  const start = master.start?.dateTime || master.start?.date;
  if (!start || !calendarRuleMatches(master, expectedRule)) return false;
  const translated = todoistRecurrenceToRrule(task, { start, timeZone });
  if (translated) return calendarRuleMatches(master, translated);
  const phaseC = calendarPhaseCCandidate(master, timeZone);
  return matchesCalendarPhaseCTask(task, phaseC, start, timeZone);
}

function recurrenceMatrixTaskRule(task, timeZone) {
  const start = task.due?.datetime || task.due?.date;
  if (!start) return undefined;
  const candidate = todoistPhaseBCandidate(task, {
    start, source: "verified_current_schedule", timeZone,
  });
  return candidate.reason === "provider_readback_required" ? candidate.candidateRrule : undefined;
}

function timestampsMatch(left, right) {
  const a = Date.parse(left || "");
  const b = Date.parse(right || "");
  return Number.isFinite(a) && Number.isFinite(b) && a === b;
}

async function queueDepth(client, url) {
  const response = await client.send(new GetQueueAttributesCommand({
    QueueUrl: url,
    AttributeNames: ["ApproximateNumberOfMessages", "ApproximateNumberOfMessagesNotVisible", "ApproximateNumberOfMessagesDelayed"],
  }));
  const attributes = response.Attributes || {};
  return ["ApproximateNumberOfMessages", "ApproximateNumberOfMessagesNotVisible", "ApproximateNumberOfMessagesDelayed"]
    .reduce((total, name) => total + Number(attributes[name] || 0), 0);
}

async function providerMapping(todoist, projectId, eventId, taskId) {
  const snapshot = await readProjectMappingSnapshot(todoist, projectId, eventId, taskId);
  if (snapshot.error) throw snapshot.error;
  return snapshot.mapping;
}

async function providerMappingComment(todoist, projectId, eventId, taskId) {
  const snapshot = await readProjectMappingSnapshot(todoist, projectId, eventId, taskId);
  if (snapshot.error) throw snapshot.error;
  return snapshot.comment;
}

async function providerMappingByTask(todoist, projectId, taskId) {
  const snapshot = await readProjectMappingSnapshot(todoist, projectId, undefined, taskId);
  if (snapshot.error) throw snapshot.error;
  return snapshot.mapping;
}

function recurringDueSnapshot(task) {
  const due = task.due || {};
  return JSON.stringify({ date: due.date || null, datetime: due.datetime || null,
    timezone: due.timezone || null, isRecurring: due.is_recurring === true,
    recurrence: due.string || null, lang: due.lang || null });
}

async function recurrenceScheduleFingerprint(calendar, master) {
  const start = master.start?.dateTime || (master.start?.date ? `${master.start.date}T00:00:00.000Z` : "");
  const startMs = Date.parse(start);
  if (!Number.isFinite(startMs)) throw new Error("Correlation diagnostic master has no verified schedule start");
  const instances = await calendar.listInstancesInWindow(master.id,
    new Date(startMs - 86_400_000).toISOString(), new Date(startMs + 5 * 366 * 86_400_000).toISOString());
  const schedule = {
    master: { id: master.id, status: master.status || "confirmed", recurringEventId: master.recurringEventId || null,
      start: master.start || null, end: master.end || null, recurrence: master.recurrence || null },
    instances: instances.map(event => ({ id: event.id, status: event.status || "confirmed",
      recurringEventId: event.recurringEventId || null, originalStartTime: event.originalStartTime || null,
      start: event.start || null, end: event.end || null })).sort((a, b) => a.id.localeCompare(b.id)),
  };
  return createHash("sha256").update(JSON.stringify(schedule)).digest("hex");
}

async function correlationRecoveryDiagnostics({ profile, config, calendar, todoist, taskId, eventId, latestDescription }) {
  const state = new StateRepository();
  const controls = new SyncControls();
  const [event, task, mapping, todoistControl, calendarControl, blocked, excluded, reconciliation] = await Promise.all([
    calendar.getEvent(eventId), todoist.getTask(taskId),
    providerMapping(todoist, config.todoistProjectId, eventId, taskId),
    controls.control({ profile, side: "todoist", id: taskId }),
    controls.control({ profile, side: "calendar", id: eventId }),
    state.syncBlocked(profile, { taskId, eventId }),
    state.explicitlyExcluded(profile, { taskId, eventId }),
    state.getReconciliationState(profile),
  ]);
  const shared = event.extendedProperties?.shared || {};
  const same = (actual, expected) => actual === expected;
  return {
    taskId, eventId,
    task: { exactId: same(task.id, taskId), exactProject: same(task.project_id, config.todoistProjectId),
      recurring: Boolean(task.due?.is_recurring), latestDescription:
        normalizedDescription(task.description) === normalizedDescription(latestDescription),
      updatedAtPresent: Boolean(task.updated_at) },
    mapping: { present: Boolean(mapping), exactTask: same(mapping?.taskId, taskId),
      exactEvent: same(mapping?.eventId, eventId), exactMaster: same(mapping?.masterEventId, eventId),
      exactSeries: same(mapping?.seriesId, taskId), exactProfile: same(mapping?.profile, profile),
      exactProject: same(mapping?.projectId, config.todoistProjectId),
      revisionPresent: Number.isInteger(mapping?.mappingRevision), baselinePresent: Boolean(mapping?.syncBaseline),
      metadataBaselineMatchesTodoist: mirroredMetadataBaseline(mapping || {})?.description
        === mirroredMetadataHash("description", task.description),
      metadataBaselineMatchesCalendar: mirroredMetadataBaseline(mapping || {})?.description
        === mirroredMetadataHash("description", event.description) },
    calendar: { exactId: same(event.id, eventId), confirmed: event.status === "confirmed",
      master: !event.recurringEventId, recurrencePresent: Boolean(event.recurrence?.length), etagPresent: Boolean(event.etag),
      latestDescription: normalizedDescription(event.description) === normalizedDescription(latestDescription),
      taskIdPresent: shared.taskId !== undefined, taskIdMatches: same(shared.taskId, taskId),
      syncTaskIdPresent: shared.syncTaskId !== undefined, syncTaskIdMatches: same(shared.syncTaskId, taskId),
      seriesIdMatches: same(shared.syncSeriesId, taskId), masterIdMatches: same(shared.syncMasterEventId, eventId),
      profileMatches: same(shared.syncProfile, profile), calendarMatches: same(shared.syncCalendarId, config.calendarId),
      conflictingTaskId: shared.taskId !== undefined && shared.taskId !== taskId,
      conflictingSyncTaskId: shared.syncTaskId !== undefined && shared.syncTaskId !== taskId },
    controls: { blocked, explicitlyExcluded: excluded,
      todoistExcluded: todoistControl?.excluded === true, todoistRepairActive: Boolean(todoistControl?.activeRepair),
      todoistRefreshPending: todoistControl?.pendingRefresh === true,
      calendarExcluded: calendarControl?.excluded === true, calendarRepairActive: Boolean(calendarControl?.activeRepair),
      calendarRefreshPending: calendarControl?.pendingRefresh === true },
    reconciliation: { present: Boolean(reconciliation), status: reconciliation?.status || "absent",
      pending: Boolean(reconciliation?.pending), generationPresent: Boolean(reconciliation?.generation) },
  };
}

function correlationReadbackComparisons({ task, event, mapping, profile, config, taskId, eventId,
  latestDescription, expectedDue, expectedRecurrence, expectedStart, expectedEnd,
  expectedScheduleFingerprint, actualScheduleFingerprint }) {
  const shared = event.extendedProperties?.shared || {};
  const baseline = mirroredMetadataBaseline(mapping || {});
  const calendarIdentityMatches = event.id === eventId && event.status === "confirmed" && !event.recurringEventId
    && shared.taskId === taskId && shared.syncTaskId === taskId && shared.syncEventId === eventId
    && shared.syncMasterEventId === eventId && shared.syncSeriesId === taskId
    && shared.syncProfile === profile && shared.syncCalendarId === config.calendarId
    && shared.todoistPhaseBVersion === "1";
  const taskIdentityMatches = task.id === taskId && task.project_id === config.todoistProjectId
    && task.due?.is_recurring === true;
  const mappingIdentityMatches = mapping?.profile === profile && mapping?.calendarId === config.calendarId
    && mapping?.projectId === config.todoistProjectId && mapping?.taskId === taskId
    && mapping?.eventId === eventId && mapping?.masterEventId === eventId && mapping?.seriesId === taskId
    && mapping?.todoistPhaseBVersion === 1 && Number.isInteger(mapping?.mappingRevision);
  const taskDescriptionMatches = normalizedDescription(task.description) === normalizedDescription(latestDescription);
  const calendarDescriptionMatches = normalizedDescription(event.description) === normalizedDescription(latestDescription);
  const correlationMatches = calendarIdentityMatches && taskIdentityMatches && mappingIdentityMatches;
  const dueMatches = recurringDueSnapshot(task) === expectedDue;
  const recurrenceMatches = JSON.stringify(event.recurrence || null) === JSON.stringify(expectedRecurrence)
    && JSON.stringify(event.start || null) === JSON.stringify(expectedStart)
    && JSON.stringify(event.end || null) === JSON.stringify(expectedEnd);
  const metadataBaselineMatchesTodoist = Boolean(baseline?.description)
    && baseline.description === mirroredMetadataHash("description", task.description);
  const metadataBaselineMatchesCalendar = Boolean(baseline?.description)
    && baseline.description === mirroredMetadataHash("description", event.description);
  const providerBaseline = providerSyncBaseline(task, event, event);
  const syncBaselineMatchesTodoist = mapping?.syncBaseline?.todoist?.description === providerBaseline.todoist.description;
  const syncBaselineMatchesCalendar = mapping?.syncBaseline?.calendar?.description === providerBaseline.calendar.description;
  return {
    taskDescriptionMatches, calendarDescriptionMatches, correlationMatches, calendarIdentityMatches,
    taskIdentityMatches, mappingIdentityMatches, dueMatches, recurrenceMatches,
    metadataBaselineMatchesTodoist, metadataBaselineMatchesCalendar,
    syncBaselinePresent: Boolean(mapping?.syncBaseline),
    syncBaselineMatchesTodoist: mapping?.syncBaseline ? syncBaselineMatchesTodoist : null,
    syncBaselineMatchesCalendar: mapping?.syncBaseline ? syncBaselineMatchesCalendar : null,
    expectedScheduleFingerprintPresent: Boolean(expectedScheduleFingerprint),
    recurrenceScheduleUnchanged: Boolean(expectedScheduleFingerprint)
      && actualScheduleFingerprint === expectedScheduleFingerprint,
    allRequired: taskDescriptionMatches && calendarDescriptionMatches && correlationMatches && dueMatches
      && recurrenceMatches && metadataBaselineMatchesTodoist && metadataBaselineMatchesCalendar
      && (!mapping?.syncBaseline || (syncBaselineMatchesTodoist && syncBaselineMatchesCalendar))
      && Boolean(expectedScheduleFingerprint) && actualScheduleFingerprint === expectedScheduleFingerprint,
  };
}

async function readCorrelationRecoveryState({ profile, config, calendar, todoist, taskId, eventId,
  latestDescription, expectedDue, expectedRecurrence, expectedStart, expectedEnd, expectedScheduleFingerprint }) {
  const [event, task, mapping] = await Promise.all([
    calendar.getEvent(eventId), todoist.getTask(taskId),
    providerMapping(todoist, config.todoistProjectId, eventId, taskId),
  ]);
  const common = { task, event, mapping, profile, config, taskId, eventId, latestDescription, expectedDue,
    expectedRecurrence, expectedStart, expectedEnd, expectedScheduleFingerprint };
  const basic = correlationReadbackComparisons({ ...common, actualScheduleFingerprint: "" });
  const scheduleReady = basic.taskDescriptionMatches && basic.calendarDescriptionMatches
    && basic.correlationMatches && basic.dueMatches && basic.recurrenceMatches
    && basic.metadataBaselineMatchesTodoist && basic.metadataBaselineMatchesCalendar
    && (!mapping?.syncBaseline || (basic.syncBaselineMatchesTodoist && basic.syncBaselineMatchesCalendar));
  const actualScheduleFingerprint = scheduleReady
    ? await recurrenceScheduleFingerprint(calendar, event) : "";
  return { event, task, mapping, checks: correlationReadbackComparisons({
    ...common, actualScheduleFingerprint,
  }) };
}

async function runPhaseBMetadataCorrelationRecovery({ profile, config, calendar, todoist, taskId, eventId,
  timeoutMs, latestDescription, recoveryDescription, requester }) {
  const [masterBefore, taskBefore, mappingBefore] = await Promise.all([
    calendar.getEvent(eventId), todoist.getTask(taskId),
    providerMapping(todoist, config.todoistProjectId, eventId, taskId),
  ]);
  const due = recurringDueSnapshot(taskBefore);
  const recurrence = masterBefore.recurrence || null;
  const start = masterBefore.start || null;
  const end = masterBefore.end || null;
  const scheduleFingerprint = await recurrenceScheduleFingerprint(calendar, masterBefore);
  const preconditions = correlationReadbackComparisons({ task: taskBefore, event: masterBefore,
    mapping: mappingBefore, profile, config, taskId, eventId, latestDescription: taskBefore.description,
    expectedDue: due, expectedRecurrence: recurrence, expectedStart: start, expectedEnd: end,
    expectedScheduleFingerprint: scheduleFingerprint, actualScheduleFingerprint: scheduleFingerprint });
  log("correlation_recovery_initial_state_checks", { profile, taskId, eventId,
    checks: preconditions, mappingBaselinePresent: Boolean(mirroredMetadataBaseline(mappingBefore)?.description),
    syncBaselinePresent: Boolean(mappingBefore?.syncBaseline) });
  if (!preconditions.correlationMatches || !preconditions.dueMatches || !preconditions.recurrenceMatches)
    throw new Error("Phase B recovery fixture did not begin in a fully correlated native-series state");
  const shared = masterBefore.extendedProperties?.shared || {};
  const lostKeys = Object.keys(shared).filter(key => key === "taskId" || key.startsWith("sync"));
  if (!lostKeys.includes("taskId") || !lostKeys.includes("syncTaskId"))
    throw new Error("Phase B recovery fixture lacks the expected Calendar identity keys");
  await calendar.updateSharedEventPropertiesIfUnchanged(eventId, masterBefore.etag,
    Object.fromEntries(lostKeys.map(key => [key, null])));
  const afterRemoval = await calendar.getEvent(eventId);
  const removed = lostKeys.every(key => afterRemoval.extendedProperties?.shared?.[key] === undefined);
  log("correlation_recovery_removal_readback", { profile, taskId, eventId,
    conditionalUpdateAccepted: true, freshReadConfirmedMissing: removed, removedKeyCount: lostKeys.length });
  if (!removed) throw new Error("Conditional Calendar correlation removal was not visible on immediate fresh read");

  for (const [revision, description] of [["first", recoveryDescription], ["latest", latestDescription]]) {
    const current = await todoist.getTask(taskId);
    const edited = await todoist.updateTaskMetadata(taskId, { content: current.content, description });
    const valid = edited.id === taskId && edited.project_id === config.todoistProjectId
      && recurringDueSnapshot(edited) === due
      && normalizedDescription(edited.description) === normalizedDescription(description);
    log("correlation_recovery_source_edit_readback", { profile, taskId, exactTask: edited.id === taskId,
      exactProject: edited.project_id === config.todoistProjectId, dueUnchanged: recurringDueSnapshot(edited) === due,
      descriptionMatches: normalizedDescription(edited.description) === normalizedDescription(description), revision });
    if (!valid) throw new Error(`Todoist ${revision} metadata-only recovery edit failed exact readback`);
  }

  const read = () => readCorrelationRecoveryState({ profile, config, calendar, todoist, taskId, eventId,
    latestDescription, expectedDue: due, expectedRecurrence: recurrence, expectedStart: start, expectedEnd: end,
    expectedScheduleFingerprint: scheduleFingerprint });
  let route = "todoist_delivery";
  try {
    await poll(`${profile} Phase B webhook full two-provider convergence`, timeoutMs, read, value => value.checks.allRequired);
  } catch (error) {
    if (!(error instanceof AcceptanceTimeoutError)) throw error;
    route = "scheduled_reconciliation";
    const diagnostics = await correlationRecoveryDiagnostics({ profile, config, calendar, todoist, taskId, eventId, latestDescription });
    let observedChecks;
    try { observedChecks = (await read()).checks; } catch { observedChecks = { readbackAvailable: false }; }
    log("correlation_recovery_timeout_diagnostics", { ...diagnostics, baselineDescriptionMatchesTodoist:
      diagnostics.mapping.metadataBaselineMatchesTodoist, baselineDescriptionMatchesCalendar:
      diagnostics.mapping.metadataBaselineMatchesCalendar, observedChecks });
    const reconciliation = await reconcileAfterProviderEdit(profile, timeoutMs, requester);
    log("correlation_recovery_scheduled_reconciliation_completed", { profile, taskId, eventId,
      status: reconciliation.status, counts: reconciliation.counts || {} });
    try {
      await poll(`${profile} Phase B scheduled reconciliation full convergence`, timeoutMs, read,
        value => value.checks.allRequired);
    } catch (recoveryError) {
      if (!(recoveryError instanceof AcceptanceTimeoutError)) throw recoveryError;
      let afterReconciliationChecks;
      try { afterReconciliationChecks = (await read()).checks; }
      catch { afterReconciliationChecks = { readbackAvailable: false }; }
      let afterReconciliationDiagnostics;
      try { afterReconciliationDiagnostics = await correlationRecoveryDiagnostics({
        profile, config, calendar, todoist, taskId, eventId, latestDescription,
      }); } catch { afterReconciliationDiagnostics = { readbackAvailable: false }; }
      log("correlation_recovery_after_reconciliation_timeout", {
        checks: afterReconciliationChecks,
        taskDescriptionLatest: afterReconciliationDiagnostics.task?.latestDescription,
        calendarDescriptionLatest: afterReconciliationDiagnostics.calendar?.latestDescription,
        metadataBaselineMatchesTodoist: afterReconciliationDiagnostics.mapping?.metadataBaselineMatchesTodoist,
        metadataBaselineMatchesCalendar: afterReconciliationDiagnostics.mapping?.metadataBaselineMatchesCalendar,
        mappingPresent: afterReconciliationDiagnostics.mapping?.present,
        calendarIdentityMatches: afterReconciliationDiagnostics.calendar?.taskIdMatches
          && afterReconciliationDiagnostics.calendar?.syncTaskIdMatches,
      });
      throw recoveryError;
    }
  }
  const final = await read();
  if (!final.checks.allRequired) throw new Error("Phase B recovery full convergence checks failed");
  log("correlation_recovery_diagnostic_passed", { profile, taskId, eventId, route, checks: final.checks });
  let noop = final;
  for (let pass = 1; pass <= 2; pass += 1) {
    const reconciliation = await reconcileAfterProviderEdit(profile, timeoutMs, `${requester}-noop-${pass}`);
    noop = await read();
    const counts = reconciliation.counts || {};
    const noProviderMutations = ["todoist_to_calendar", "calendar_to_todoist", "created", "removed", "moved",
      "provider_mutations", "calendar_imported", "calendar_rebound", "recurrence_repaired"]
      .every(key => Number(counts[key] || 0) === 0);
    log("correlation_recovery_noop_readback", { profile, taskId, eventId, pass,
      checks: noop.checks, noOpPreservedState: noop.checks.allRequired,
      reconciliationSucceeded: reconciliation.status === "succeeded", noProviderMutations,
      recurrenceConverged: Number(counts.recurrence_converged || 0),
      recurrenceUnverified: Number(counts.recurrence_unverified || 0) });
    if (!noop.checks.allRequired) throw new Error(`Reconciliation no-op pass ${pass} changed Phase B recovery state`);
    if (reconciliation.status !== "succeeded" || !noProviderMutations)
      throw new Error(`Reconciliation pass ${pass} was not a provider no-op`);
  }
  return { route, checks: noop.checks };
}

async function runCorrelationRecoveryOnly(profile, { timeoutMs, runTag }) {
  const config = profiles[profile];
  const calendar = new GoogleCalendar(await googleCredentials(profile), config.calendarId);
  const todoist = new Todoist(await todoistToken(profile));
  const [project, calendarAccess, calendarTimeZone] = await Promise.all([
    todoist.getProject(config.todoistProjectId), calendar.listCalendarListForErasureAudit(), calendar.getTimeZone(),
  ]);
  const writable = calendarAccess.filter(entry => entry.configured && entry.id === config.calendarId
    && ["owner", "writer", "writerWithoutPrivateAccess"].includes(entry.accessRole));
  if (project.name.trim().toLowerCase() !== "antonio1000homens" || writable.length !== 1) {
    throw new Error("Configured antonio acceptance project or calendar is not writable");
  }
  const token = `${runTag}-${profile}-${randomUUID().slice(0, 8)}`;
  const title = `[E2E ${token}] exact correlation recovery`;
  const latestDescription = `Disposable correlation recovery fixture ${token}; latest edit.`;
  const recoveryDescription = `Disposable correlation recovery fixture ${token}; first edit.`;
  let taskId;
  let eventId;
  let failure;
  try {
    const task = await todoist.upsertTask({
      content: title, description: `Disposable correlation recovery fixture ${token}.`,
      project_id: config.todoistProjectId, due: { string: "every week", is_recurring: true },
    });
    taskId = task.id;
    if (!taskId || !task.due?.is_recurring) throw new Error("Todoist did not create a native weekly fixture");
    const master = await poll(`${profile} correlation diagnostic Calendar master`, timeoutMs,
      () => calendar.findByTodoistTaskId(taskId), candidate => Boolean(candidate?.recurrence?.length));
    eventId = master.id;
    await poll(`${profile} correlation diagnostic provider mapping`, timeoutMs,
      async () => ({ event: await calendar.getEvent(eventId), mapping: await providerMapping(todoist,
        config.todoistProjectId, eventId, taskId) }),
      ({ event, mapping }) => event.extendedProperties?.shared?.taskId === taskId
        && event.extendedProperties?.shared?.todoistPhaseBVersion === "1"
        && mapping?.taskId === taskId && mapping.masterEventId === eventId && mapping.seriesId === taskId);

    await runPhaseBMetadataCorrelationRecovery({ profile, config, calendar, todoist, taskId, eventId,
      timeoutMs, recoveryDescription, latestDescription,
      requester: "production-e2e-correlation-recovery-diagnostic" });
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (taskId) await safeDeleteTodoist(todoist, taskId);
    if (eventId) await safeDeleteCalendar(calendar, eventId);
    if (eventId && taskId) {
      const mappingComment = await providerMappingComment(todoist, config.todoistProjectId, eventId, taskId);
      if (mappingComment?.id) await todoist.deleteComment(mappingComment.id);
    }
    if (taskId || eventId) {
      const remaining = await poll(`${profile} correlation diagnostic fixture cleanup`, Math.min(timeoutMs, 30_000),
        () => fixtureStillPresent(calendar, todoist, config.todoistProjectId, eventId, taskId), present => !present);
      if (remaining) throw new Error("Disposable correlation diagnostic fixture cleanup failed");
      log("correlation_recovery_diagnostic_cleanup_verified", { profile, taskRemoved: Boolean(taskId), eventRemoved: Boolean(eventId) });
    }
    if (failure) log("correlation_recovery_diagnostic_finished_failed", { profile, error: safeFailure(failure) });
  }
  return { profile, token, cleanup: true, status: "passed", scope: "correlation_recovery_only" };
}

async function runUnlinkedRecurringDiscovery({ profile, config, calendar, todoist, fixture, timeoutMs }) {
  const state = new StateRepository();
  const discoverySnapshot = await readProjectMappingSnapshot(
    todoist, config.todoistProjectId, fixture.eventId, fixture.taskId,
  );
  if (discoverySnapshot.error) throw discoverySnapshot.error;
  const discoveryComment = discoverySnapshot.comment;
  if (!discoveryComment?.id) throw new Error("Calendar no-legacy discovery fixture has no exact project mapping comment to remove");
  const discoveryMapping = discoverySnapshot.mapping;
  if (!discoveryMapping?.seriesId) throw new Error("Calendar no-legacy discovery fixture has no stable series identity to preserve");
  const readLegacyCorrelationRows = () => Promise.all([
    state.getMappingByTask(profile, fixture.taskId),
    state.getTaskOwnerMapping(fixture.taskId),
    state.getRecurrenceLink(profile, discoveryMapping.seriesId),
  ]);
  if ((await readLegacyCorrelationRows()).some(Boolean)) {
    throw new Error("Calendar no-legacy discovery fixture unexpectedly has legacy mapping, owner, or recurrence state");
  }
  const taskOnlyBefore = await todoist.getTask(fixture.taskId);
  const masterOnlyBefore = await calendar.getEvent(fixture.eventId);
  const taskOnlyShared = structuredClone(masterOnlyBefore.extendedProperties?.shared || {});
  const taskOnlyRecurrence = JSON.stringify(masterOnlyBefore.recurrence || []);
  const taskOnlyDue = recurringDueSnapshot(taskOnlyBefore);
  const taskOnlyDescription = `${taskOnlyBefore.description || ""}\nTodoist mapping-comment recovery ${fixture.taskId}`;
  await todoist.deleteComment(discoveryComment.id);
  await todoist.updateTaskMetadata(fixture.taskId, {
    content: taskOnlyBefore.content, description: taskOnlyDescription,
  });
  await poll(`${profile} Todoist edit restores only the missing project mapping`, timeoutMs,
    async () => {
      const [master, task, mappingSnapshot] = await Promise.all([
        calendar.getEvent(fixture.eventId), todoist.getTask(fixture.taskId),
        readProjectMappingSnapshot(todoist, config.todoistProjectId, fixture.eventId, fixture.taskId),
      ]);
      if (mappingSnapshot.error) throw mappingSnapshot.error;
      const exactEntries = mappingSnapshot.entries.filter(entry => entry.payload.profile === profile
        && entry.payload.projectId === config.todoistProjectId && entry.payload.taskId === fixture.taskId
        && entry.payload.masterEventId === fixture.eventId);
      return { master, task, mappingSnapshot, exactEntries };
    }, ({ master, task, mappingSnapshot, exactEntries }) => master.id === fixture.eventId
      && task.id === fixture.taskId && task.description === taskOnlyDescription
      && recurringDueSnapshot(task) === taskOnlyDue
      && JSON.stringify(master.recurrence || []) === taskOnlyRecurrence
      && JSON.stringify(master.extendedProperties?.shared || {}) === JSON.stringify(taskOnlyShared)
      && mappingSnapshot.mapping?.taskId === fixture.taskId
      && mappingSnapshot.mapping.masterEventId === fixture.eventId && exactEntries.length === 1);
  log("todoist_mapping_comment_only_recovery_verified", {
    profile, taskIdPreserved: true, masterIdPreserved: true,
    calendarCorrelationPreserved: true, recurringDuePreserved: true, exactlyOneMappingComment: true,
  });

  const discoverySnapshotAfterCommentRecovery = await readProjectMappingSnapshot(
    todoist, config.todoistProjectId, fixture.eventId, fixture.taskId,
  );
  if (discoverySnapshotAfterCommentRecovery.error) throw discoverySnapshotAfterCommentRecovery.error;
  const recoveredComment = discoverySnapshotAfterCommentRecovery.comment;
  if (!recoveredComment?.id || discoverySnapshotAfterCommentRecovery.mapping?.taskId !== fixture.taskId) {
    throw new Error("Todoist-side correlation recovery did not persist its exact provider mapping");
  }
  await todoist.deleteComment(recoveredComment.id);
  const eventBeforeNativeDiscovery = await calendar.getEvent(fixture.eventId);
  const discoveryShared = eventBeforeNativeDiscovery.extendedProperties?.shared || {};
  const discoveryLinkKeys = Object.keys(discoveryShared)
    .filter(key => key === "taskId" || key.startsWith("sync"));
  if (!discoveryLinkKeys.includes("taskId") || !discoveryLinkKeys.includes("syncTaskId")) {
    throw new Error("Calendar no-legacy discovery fixture lacks the expected shared task identifiers");
  }
  const unlinkedMaster = await calendar.updateSharedEventPropertiesIfUnchanged(
    fixture.eventId, eventBeforeNativeDiscovery.etag,
    Object.fromEntries(discoveryLinkKeys.map(key => [key, null])),
  );
  if (unlinkedMaster.extendedProperties?.shared?.taskId
    || unlinkedMaster.extendedProperties?.shared?.syncTaskId) {
    throw new Error("Calendar no-legacy discovery write did not clear the exact provider links");
  }
  let nativeDiscoveryState;
  try {
    await poll(
      `${profile} Calendar update rediscovers recurring task without legacy mapping`, timeoutMs,
      async () => {
        const [master, currentTask, mapping, stored] = await Promise.all([
          calendar.getEvent(fixture.eventId), todoist.getTask(fixture.taskId),
          providerMapping(todoist, config.todoistProjectId, fixture.eventId, fixture.taskId),
          readLegacyCorrelationRows(),
        ]);
        return { master, currentTask, mapping, legacyRows };
      },
      ({ master, currentTask, mapping, legacyRows }) => {
        const shared = master.extendedProperties?.shared || {};
        nativeDiscoveryState = {
          master_recurring: master.recurrence?.length === 1,
          master_task_link: shared.taskId === fixture.taskId,
          master_sync_task_link: shared.syncTaskId === fixture.taskId,
          task_identity_preserved: currentTask.id === fixture.taskId,
          task_project_preserved: currentTask.project_id === config.todoistProjectId,
          task_title_matches_master: currentTask.content === master.summary,
          task_description_matches_master: (currentTask.description || "") === (master.description || ""),
          task_due_recurring: Boolean(currentTask.due?.is_recurring),
          task_due_preserved: sameProviderInstant(
            currentTask.due?.datetime || currentTask.due?.date, discoveryMapping.syncedDue,
          ),
          mapping_task_identity: mapping?.taskId === fixture.taskId,
          mapping_master_identity: mapping?.masterEventId === fixture.eventId,
          mapping_series_identity: mapping?.seriesId === discoveryMapping.seriesId,
          legacy_mapping_absent: legacyRows.every(row => !row),
        };
        return Object.values(nativeDiscoveryState).every(Boolean);
      },
    );
  } catch (error) {
    if (error instanceof AcceptanceTimeoutError && nativeDiscoveryState) {
      throw new Error(`calendar_unlinked_series_discovery_failed:${Object.entries(nativeDiscoveryState)
        .map(([name, passed]) => `${name}=${passed}`).join(",")}`);
    }
    throw error;
  }
  log("calendar_recurring_candidate_recovered_without_legacy_mapping", {
    profile, taskIdPreserved: true, masterIdPreserved: true,
    providerLinksRestored: true, legacyMappingAbsent: true,
  });
}

async function runUnlinkedRecurringDiscoveryOnly(profile, { timeoutMs, runTag }) {
  const config = profiles[profile];
  const calendar = new GoogleCalendar(await googleCredentials(profile), config.calendarId);
  const todoist = new Todoist(await todoistToken(profile));
  const [project, calendarAccess] = await Promise.all([
    todoist.getProject(config.todoistProjectId), calendar.listCalendarListForErasureAudit(),
  ]);
  const writable = calendarAccess.filter(entry => entry.configured && entry.id === config.calendarId
    && ["owner", "writer", "writerWithoutPrivateAccess"].includes(entry.accessRole));
  if (project.name.trim().toLowerCase() !== "antonio1000homens" || writable.length !== 1) {
    throw new Error("Configured antonio acceptance project or calendar is not writable");
  }
  const token = `${runTag}-${profile}-${randomUUID().slice(0, 8)}`;
  const fixture = {
    title: `[E2E ${token}] Calendar-native unlinked weekly rediscovery`,
    description: `Disposable Calendar-native weekly rediscovery fixture ${token}.`,
  };
  let failure;
  try {
    const startsAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
    const startsOn = startsAt.toISOString().slice(0, 10);
    const endsOn = new Date(startsAt.getTime() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const master = await calendar.upsertEvent({
      summary: fixture.title, description: fixture.description,
      start: { date: startsOn }, end: { date: endsOn },
      recurrence: ["RRULE:FREQ=WEEKLY"],
    });
    fixture.eventId = master.id;
    const task = await poll(`${profile} Calendar-native weekly fixture creates one recurring Todoist task`, timeoutMs,
      () => todoist.listTasks(config.todoistProjectId), tasks =>
        tasks.filter(candidate => candidate.content === fixture.title && candidate.due?.is_recurring).length === 1,
    ).then(tasks => tasks.find(candidate => candidate.content === fixture.title && candidate.due?.is_recurring));
    fixture.taskId = task?.id;
    fixture.due = task?.due?.datetime || task?.due?.date;
    if (!fixture.eventId || !fixture.taskId || !task?.due?.is_recurring) {
      throw new Error("Calendar-native weekly fixture did not produce its exact recurring Todoist projection");
    }
    const mappedFixture = await poll(`${profile} Calendar-native unlinked weekly discovery provider mapping`, timeoutMs,
      async () => ({ event: await calendar.getEvent(fixture.eventId),
        mapping: await providerMapping(todoist, config.todoistProjectId, fixture.eventId, fixture.taskId) }),
      ({ event, mapping }) => event.extendedProperties?.shared?.taskId === fixture.taskId
        && mapping?.taskId === fixture.taskId && mapping.masterEventId === fixture.eventId
        && Boolean(mapping.seriesId));
    fixture.seriesId = mappedFixture.mapping.seriesId;
    if (!fixture.seriesId) throw new Error("Calendar-native fixture mapping has no stable series identity");
    const shared = mappedFixture.event.extendedProperties?.shared || {};
    if (fixture.seriesId === fixture.taskId || shared.todoistRecurrence || shared.todoistPhaseBVersion === "1") {
      throw new Error("Calendar-native fixture unexpectedly carries Todoist-native recurrence identity");
    }
    const expectedCalendarSeriesId = mappedFixture.event.iCalUID || mappedFixture.event.id;
    if (fixture.seriesId !== expectedCalendarSeriesId) {
      throw new Error("Calendar-native fixture mapping does not use its provider series identity");
    }
    await runUnlinkedRecurringDiscovery({ profile, config, calendar, todoist, fixture, timeoutMs });
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    let cleanupFailure;
    if (!fixture.eventId && fixture.taskId) {
      try {
        fixture.eventId = (await calendar.findByTodoistTaskId(fixture.taskId))?.id
          || await findRecurringFixtureMasterForCleanup({ calendar, due: fixture.due,
            title: fixture.title, description: fixture.description });
      } catch (error) {
        cleanupFailure = error;
        log("unlinked_weekly_discovery_event_lookup_failed", { profile, error: safeFailure(error) });
      }
    }
    if (fixture.taskId) await safeDeleteTodoist(todoist, fixture.taskId);
    if (fixture.eventId) await safeDeleteCalendar(calendar, fixture.eventId);
    if (fixture.eventId && fixture.taskId) {
      const comment = await providerMappingComment(todoist, config.todoistProjectId, fixture.eventId, fixture.taskId);
      if (comment?.id) await todoist.deleteComment(comment.id);
    }
    if ((fixture.taskId || fixture.eventId) && !cleanupFailure) {
      await poll(`${profile} unlinked weekly discovery cleanup`, Math.min(timeoutMs, 30_000),
        () => fixtureStillPresent(calendar, todoist, config.todoistProjectId, fixture.eventId, fixture.taskId),
        present => !present);
      log("unlinked_weekly_discovery_cleanup_verified", { profile, taskRemoved: Boolean(fixture.taskId), eventRemoved: Boolean(fixture.eventId) });
    }
    if (failure) log("unlinked_weekly_discovery_finished_failed", { profile, error: safeFailure(failure) });
    if (cleanupFailure) throw new Error("Recurring fixture cleanup could not safely identify its Calendar master", { cause: cleanupFailure });
  }
  return { profile, token, cleanup: true, status: "passed", scope: "calendar_native_unlinked_recurring_discovery_only" };
}

async function runCurrentOccurrenceDeletionOnly(profile, { timeoutMs, runTag }) {
  const config = profiles[profile];
  const calendar = new GoogleCalendar(await googleCredentials(profile), config.calendarId);
  const todoist = new Todoist(await todoistToken(profile));
  const [project, calendarAccess] = await Promise.all([
    todoist.getProject(config.todoistProjectId), calendar.listCalendarListForErasureAudit(),
  ]);
  const writable = calendarAccess.filter(entry => entry.configured && entry.id === config.calendarId
    && ["owner", "writer", "writerWithoutPrivateAccess"].includes(entry.accessRole));
  if (project.name.trim().toLowerCase() !== "antonio1000homens" || writable.length !== 1) {
    throw new Error("Configured antonio acceptance project or calendar is not writable");
  }
  const token = `${runTag}-${profile}-${randomUUID().slice(0, 8)}`;
  const fixture = {
    title: `[E2E ${token}] current occurrence deletion`,
    description: `Disposable current occurrence deletion fixture ${token}.`,
  };
  let failure;
  try {
    const task = await todoist.upsertTask({
      content: fixture.title, description: fixture.description, project_id: config.todoistProjectId,
      due: { string: "every week", is_recurring: true },
    });
    fixture.taskId = task.id;
    const due = task.due?.datetime || task.due?.date;
    fixture.due = due;
    if (!fixture.taskId || !task.due?.is_recurring || !due) {
      throw new Error("Todoist did not create a native recurring deletion fixture");
    }
    const master = await poll(`${profile} current deletion Calendar master`, timeoutMs,
      () => calendar.findByTodoistTaskId(fixture.taskId), event => Boolean(event?.recurrence?.length));
    fixture.eventId = master.id;
    await poll(`${profile} current deletion provider mapping`, timeoutMs,
      () => providerMapping(todoist, config.todoistProjectId, fixture.eventId, fixture.taskId),
      value => value?.taskId === fixture.taskId && value.masterEventId === fixture.eventId
        && value.seriesId === fixture.taskId);
    const dueMs = Date.parse(due);
    const instances = await calendar.listOccurrencesInWindow(
      new Date(dueMs - 2 * 86_400_000).toISOString(), new Date(dueMs + 16 * 86_400_000).toISOString(),
    );
    const currentMatches = instances.filter(event => event.recurringEventId === fixture.eventId
      && event.status !== "cancelled"
      && sameProviderInstant(event.originalStartTime?.dateTime || event.originalStartTime?.date
        || event.start?.dateTime || event.start?.date, due));
    if (currentMatches.length !== 1 || !currentMatches[0].etag) {
      throw new Error("Current deletion fixture did not resolve to one ETag-guarded Calendar occurrence");
    }
    const current = await calendar.getEvent(currentMatches[0].id);
    const next = instances.filter(event => event.recurringEventId === fixture.eventId
      && event.status !== "cancelled" && event.id !== current.id
      && Date.parse(event.originalStartTime?.dateTime || event.originalStartTime?.date
        || event.start?.dateTime || event.start?.date || "") > dueMs)
      .sort((left, right) => Date.parse(left.originalStartTime?.dateTime || left.originalStartTime?.date
        || left.start?.dateTime || left.start?.date || "")
        - Date.parse(right.originalStartTime?.dateTime || right.originalStartTime?.date
          || right.start?.dateTime || right.start?.date || ""))[0];
    if (!next) throw new Error("Current deletion fixture has no bounded next occurrence to verify");
    const expectedNextDue = next.start?.dateTime || next.start?.date;
    if (!expectedNextDue) throw new Error("Next Calendar occurrence has no effective start");
    const masterBefore = await calendar.getEvent(fixture.eventId);
    await calendar.deleteEventIfUnchanged(current.id, current.etag);
    await poll(`${profile} current Calendar deletion advances the same Todoist task`, timeoutMs,
      async () => {
        const [liveTask, liveMaster, liveMapping, deletedOccurrence, tasks] = await Promise.all([
          todoist.getTask(fixture.taskId), calendar.getEvent(fixture.eventId),
          providerMapping(todoist, config.todoistProjectId, fixture.eventId, fixture.taskId),
          calendar.getEvent(current.id).catch(error => {
            if (providerNotFound(error)) return undefined;
            throw error;
          }), todoist.listTasks(config.todoistProjectId),
        ]);
        return { liveTask, liveMaster, liveMapping, deletedOccurrence, tasks };
      }, ({ liveTask, liveMaster, liveMapping, deletedOccurrence, tasks }) => currentOccurrenceDeletionConverged({
        task: liveTask, master: liveMaster, mapping: liveMapping, deletedOccurrence, tasks,
        taskId: fixture.taskId, projectId: config.todoistProjectId, masterEventId: fixture.eventId,
        expectedDue: expectedNextDue, expectedRecurrence: masterBefore.recurrence, fixtureTitle: fixture.title,
      }));
    log("current_calendar_occurrence_deletion_advanced_without_completion", {
      profile, taskIdPreserved: true, recurrencePreserved: true, completionNotFabricated: true,
      nextDueVerified: true, mappingPreserved: true,
    });
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    let cleanupFailure;
    if (!fixture.eventId && fixture.taskId) {
      try {
        fixture.eventId = (await calendar.findByTodoistTaskId(fixture.taskId))?.id
          || await findRecurringFixtureMasterForCleanup({ calendar, due: fixture.due,
            title: fixture.title, description: fixture.description });
      } catch (error) {
        cleanupFailure = error;
        log("current_occurrence_deletion_event_lookup_failed", { profile, error: safeFailure(error) });
      }
    }
    if (fixture.taskId) await safeDeleteTodoist(todoist, fixture.taskId);
    if (fixture.eventId) await safeDeleteCalendar(calendar, fixture.eventId);
    if (fixture.eventId && fixture.taskId) {
      const comment = await providerMappingComment(todoist, config.todoistProjectId, fixture.eventId, fixture.taskId);
      if (comment?.id) await todoist.deleteComment(comment.id);
    }
    if ((fixture.taskId || fixture.eventId) && !cleanupFailure) {
      await poll(`${profile} current deletion cleanup`, Math.min(timeoutMs, 30_000),
        () => fixtureStillPresent(calendar, todoist, config.todoistProjectId, fixture.eventId, fixture.taskId),
        present => !present);
      log("current_occurrence_deletion_cleanup_verified", { profile,
        taskRemoved: Boolean(fixture.taskId), eventRemoved: Boolean(fixture.eventId) });
    }
    if (failure) log("current_occurrence_deletion_finished_failed", { profile, error: safeFailure(failure) });
    if (cleanupFailure) throw new Error("Current deletion cleanup could not safely identify its Calendar master", { cause: cleanupFailure });
  }
  return { profile, token, cleanup: true, status: "passed", scope: "current_occurrence_deletion_only" };
}

async function logMappedRecurringEditFailureReadback({ profile, config, calendar, todoist, fixture,
  expectedSeriesId, expectedRecurrence, expectedDate, requester }) {
  const state = new StateRepository();
  const reads = await Promise.allSettled([
    todoist.getTask(fixture.taskId),
    calendar.getEvent(fixture.eventId),
    readProjectMappingSnapshot(todoist, config.todoistProjectId, fixture.eventId, fixture.taskId),
    calendar.listLinkedEventsByTodoistTaskId(fixture.taskId),
    state.getReconciliationState(profile),
  ]);
  const value = index => reads[index].status === "fulfilled" ? reads[index].value : undefined;
  const task = value(0);
  const master = value(1);
  const mappingSnapshot = value(2);
  const mapping = mappingSnapshot?.mapping;
  const linkedEvents = value(3);
  const run = value(4);
  const due = task?.due?.datetime || task?.due?.date;
  const mappingComments = mappingSnapshot?.entries?.filter(entry => entry.payload.profile === profile
    && entry.payload.projectId === config.todoistProjectId
    && entry.payload.taskId === fixture.taskId
    && entry.payload.masterEventId === fixture.eventId);
  log("mapped_recurring_edit_failure_readback", {
    profile, requester,
    taskRead: reads[0].status === "fulfilled", taskIdentityMatches: task?.id === fixture.taskId,
    taskRecurring: Boolean(task?.due?.is_recurring), taskDueMatchesExpected: sameProviderInstant(due, expectedDate),
    taskDueMatchesMaster: sameProviderInstant(due, master?.start?.dateTime || master?.start?.date),
    masterRead: reads[1].status === "fulfilled", masterConfirmed: master?.status === "confirmed",
    masterRecurrencePreserved: JSON.stringify(master?.recurrence) === JSON.stringify(expectedRecurrence),
    masterSharedTaskLinkMatches: master?.extendedProperties?.shared?.taskId === fixture.taskId,
    taskTitleMatchesMaster: Boolean(task && master && task.content === master.summary),
    taskDescriptionMatchesMaster: Boolean(task && master
      && (task.description || "") === (master.description || "")),
    mappingRead: reads[2].status === "fulfilled" && !mappingSnapshot?.error,
    mappingTaskMatches: mapping?.taskId === fixture.taskId,
    mappingMasterMatches: mapping?.masterEventId === fixture.eventId,
    mappingSeriesMatches: mapping?.seriesId === expectedSeriesId,
    mappingCommentCount: mappingComments?.length,
    linkedMasterCount: linkedEvents?.filter(event => event.id === fixture.eventId).length,
    reconciliationRead: reads[4].status === "fulfilled", reconciliationStatus: run?.status,
    unresolved: Number.isFinite(run?.unresolved) ? run.unresolved : null,
    conflictCount: Number.isFinite(run?.result?.conflict) ? run.result.conflict : null,
    blockedCount: Number.isFinite(run?.result?.blocked) ? run.result.blocked : null,
    failedReadCount: reads.filter(result => result.status === "rejected").length
      + Number(Boolean(mappingSnapshot?.error)),
  });
}

async function runMappedRecurringEditOnly(profile, { timeoutMs, runTag }) {
  if (profile !== "antonio") {
    throw new Error("Mapped recurring edit acceptance is restricted to the antonio profile");
  }
  const config = profiles[profile];
  const calendar = new GoogleCalendar(await googleCredentials(profile), config.calendarId);
  const todoist = new Todoist(await todoistToken(profile));
  const [project, calendarAccess] = await Promise.all([
    todoist.getProject(config.todoistProjectId), calendar.listCalendarListForErasureAudit(),
  ]);
  const writable = calendarAccess.filter(entry => entry.configured && entry.id === config.calendarId
    && ["owner", "writer", "writerWithoutPrivateAccess"].includes(entry.accessRole));
  if (project.name.trim().toLowerCase() !== "antonio1000homens" || writable.length !== 1) {
    throw new Error("Configured antonio acceptance project or calendar is not writable");
  }
  const token = `${runTag}-${profile}-${randomUUID().slice(0, 8)}`;
  const startDate = new Date(Date.now() + 45 * 86_400_000).toISOString().slice(0, 10);
  const shiftedDate = new Date(Date.parse(`${startDate}T00:00:00.000Z`) + 86_400_000).toISOString().slice(0, 10);
  const followingDate = date => new Date(Date.parse(`${date}T00:00:00.000Z`) + 86_400_000).toISOString().slice(0, 10);
  const boundaryText = date => {
    const [year, month, day] = date.split("-").map(Number);
    return `${day} ${new Intl.DateTimeFormat("en-GB", { month: "short", timeZone: "UTC" }).format(new Date(Date.UTC(year, month - 1, day)))} ${year}`;
  };
  const fixture = {
    title: `[E2E ${token}] mapped recurring edit`,
    description: `Disposable mapped recurring edit fixture ${token}.`,
  };
  let failure;
  let fixtureStage = "fixture_creation";
  try {
    const task = await todoist.upsertTask({
      content: fixture.title, description: fixture.description, project_id: config.todoistProjectId,
      due: { string: `every year starting ${boundaryText(startDate)}`, is_recurring: true },
    });
    fixture.taskId = task.id;
    fixture.due = task.due?.datetime || task.due?.date;
    if (!fixture.taskId || !fixture.due || !task.due?.is_recurring) {
      throw new Error("Todoist did not create the native annual mapped-edit fixture");
    }
    fixtureStage = "calendar_master_discovery";
    const master = await poll(`${profile} mapped recurring edit Calendar master`, timeoutMs,
      () => calendar.findByTodoistTaskId(fixture.taskId), event => Boolean(event?.recurrence?.length));
    fixture.eventId = master.id;
    fixtureStage = "provider_mapping_readback";
    const original = await poll(`${profile} mapped recurring edit provider mapping`, timeoutMs,
      async () => ({ event: await calendar.getEvent(fixture.eventId),
        mapping: await providerMapping(todoist, config.todoistProjectId, fixture.eventId, fixture.taskId) }),
      ({ event, mapping }) => event.extendedProperties?.shared?.taskId === fixture.taskId
        && mapping?.taskId === fixture.taskId && mapping.masterEventId === fixture.eventId
        && Boolean(mapping.seriesId) && Boolean(mapping.syncBaseline));
    const expectedSeriesId = original.mapping.seriesId;
    if (!original.event.etag || original.event.status !== "confirmed"
      || !sameProviderInstant(fixture.due, original.mapping.syncedDue)) {
      log("mapped_recurring_edit_fixture_precondition_failed", {
        profile,
        masterHasEtag: Boolean(original.event.etag),
        masterConfirmed: original.event.status === "confirmed",
        sourceDuePresent: Boolean(fixture.due),
        mappingDuePresent: Boolean(original.mapping.syncedDue),
        sourceDueMatchesMappingDue: sameProviderInstant(fixture.due, original.mapping.syncedDue),
        syncBaselinePresent: Boolean(original.mapping.syncBaseline),
      });
      throw new Error("Mapped recurring fixture lacks exact baseline, ETag, or due readback");
    }
    fixtureStage = "guarded_calendar_edit";
    const changed = await calendar.upsertEventIfUnchanged({
      ...original.event,
      summary: `${fixture.title} Calendar edit`,
      description: `${fixture.description} Calendar edit.`,
      start: { date: shiftedDate }, end: { date: followingDate(shiftedDate) },
    }, fixture.eventId, original.event.etag);
    fixtureStage = "guarded_calendar_edit_readback";
    if (changed.id !== fixture.eventId || changed.status !== "confirmed"
      || JSON.stringify(changed.recurrence) !== JSON.stringify(original.event.recurrence)) {
      throw new Error("Calendar did not retain the exact recurring master and RRULE after the guarded edit");
    }
    const requester = "production-e2e-mapped-recurring-edit";
    fixtureStage = "ordinary_reconciliation";
    const reconcileAndCaptureFailure = async passRequester => {
      try {
        await reconcileAfterProviderEdit(profile, timeoutMs, passRequester);
      } catch (error) {
        try {
          await logMappedRecurringEditFailureReadback({ profile, config, calendar, todoist, fixture,
            expectedSeriesId, expectedRecurrence: original.event.recurrence, expectedDate: shiftedDate,
            requester: passRequester });
        } catch (diagnosticError) {
          log("mapped_recurring_edit_failure_readback_failed", { profile, error: safeFailure(diagnosticError) });
        }
        throw error;
      }
    };
    await reconcileAndCaptureFailure(requester);
    fixtureStage = "first_pass_convergence";
    let expected;
    try {
      expected = await poll(`${profile} mapped recurring Calendar edit converges`, timeoutMs,
        async () => {
          const [liveTask, liveMaster, mappingSnapshot, linkedEvents] = await Promise.all([
            todoist.getTask(fixture.taskId), calendar.getEvent(fixture.eventId),
            readProjectMappingSnapshot(todoist, config.todoistProjectId, fixture.eventId, fixture.taskId),
            calendar.listLinkedEventsByTodoistTaskId(fixture.taskId),
          ]);
          return { liveTask, liveMaster, mappingSnapshot, linkedEvents };
        }, ({ liveTask, liveMaster, mappingSnapshot, linkedEvents }) => {
          if (mappingSnapshot.error) throw mappingSnapshot.error;
          const mapping = mappingSnapshot.mapping;
          const matchingComments = mappingSnapshot.entries.filter(entry =>
            entry.payload.profile === profile && entry.payload.projectId === config.todoistProjectId
            && entry.payload.taskId === fixture.taskId && entry.payload.masterEventId === fixture.eventId);
          const due = liveTask.due?.datetime || liveTask.due?.date;
          return liveTask.id === fixture.taskId && liveTask.due?.is_recurring
            && sameProviderInstant(due, shiftedDate)
            && liveTask.content === `${fixture.title} Calendar edit`
            && liveTask.description === `${fixture.description} Calendar edit.`
            && liveMaster.id === fixture.eventId && liveMaster.status === "confirmed"
            && JSON.stringify(liveMaster.recurrence) === JSON.stringify(original.event.recurrence)
            && liveMaster.summary === liveTask.content && liveMaster.description === liveTask.description
            && liveMaster.extendedProperties?.shared?.taskId === fixture.taskId
            && mapping?.taskId === fixture.taskId && mapping.masterEventId === fixture.eventId
            && mapping.seriesId === expectedSeriesId && matchingComments.length === 1
            && linkedEvents.filter(event => event.id === fixture.eventId).length === 1;
        });
    } catch (error) {
      try {
        await logMappedRecurringEditFailureReadback({ profile, config, calendar, todoist, fixture,
          expectedSeriesId, expectedRecurrence: original.event.recurrence, expectedDate: shiftedDate,
          requester: `${requester}-first-pass-convergence` });
      } catch (diagnosticError) {
        log("mapped_recurring_edit_failure_readback_failed", { profile, error: safeFailure(diagnosticError) });
      }
      throw error;
    }
    const baselineBeforeNoop = expected.mappingSnapshot.mapping.syncBaseline?.updatedAt;
    fixtureStage = "ordinary_reconciliation_second_pass";
    await reconcileAndCaptureFailure(`${requester}-second-pass`);
    fixtureStage = "second_pass_convergence";
    const second = await poll(`${profile} mapped recurring edit second pass is stable`, timeoutMs,
      async () => ({ task: await todoist.getTask(fixture.taskId), master: await calendar.getEvent(fixture.eventId),
        mapping: await providerMapping(todoist, config.todoistProjectId, fixture.eventId, fixture.taskId) }),
      ({ task: liveTask, master: liveMaster, mapping }) => liveTask.id === fixture.taskId
        && liveTask.due?.is_recurring && sameProviderInstant(liveTask.due?.datetime || liveTask.due?.date, shiftedDate)
        && liveMaster.id === fixture.eventId && liveMaster.summary === liveTask.content
        && liveMaster.description === liveTask.description && mapping?.seriesId === expectedSeriesId
        && mapping.masterEventId === fixture.eventId
        && mapping.syncBaseline?.todoist?.due === providerSyncBaseline(liveTask, liveMaster, liveMaster).todoist.due);
    if (second.mapping?.syncBaseline?.updatedAt !== baselineBeforeNoop)
      throw new Error("Mapped recurring second reconciliation rewrote the verified provider baseline");
    log("mapped_recurring_edit_second_pass_reused_baseline", { profile, taskIdPreserved: true, masterIdPreserved: true });
    log("mapped_recurring_calendar_edit_converged", {
      profile, taskIdPreserved: true, masterIdPreserved: true, recurrencePreserved: true,
      metadataConverged: true, secondPassStable: true,
    });
  } catch (error) {
    failure = error;
    log("mapped_recurring_edit_operation_failed", {
      profile, stage: fixtureStage, error: safeFailure(error),
    });
    throw error;
  } finally {
    let cleanupFailure;
    if (!fixture.eventId && fixture.taskId) {
      try {
        fixture.eventId = (await calendar.findByTodoistTaskId(fixture.taskId))?.id
          || await findRecurringFixtureMasterForCleanup({ calendar, due: fixture.due,
            title: fixture.title, description: fixture.description });
      } catch (error) {
        cleanupFailure = error;
        log("mapped_recurring_edit_event_lookup_failed", { profile, error: safeFailure(error) });
      }
    }
    if (fixture.taskId) await safeDeleteTodoist(todoist, fixture.taskId);
    if (fixture.eventId) await safeDeleteCalendar(calendar, fixture.eventId);
    if (fixture.eventId && fixture.taskId) {
      const comment = await providerMappingComment(todoist, config.todoistProjectId, fixture.eventId, fixture.taskId);
      if (comment?.id) await todoist.deleteComment(comment.id);
    }
    if ((fixture.taskId || fixture.eventId) && !cleanupFailure) {
      await poll(`${profile} mapped recurring edit cleanup`, Math.min(timeoutMs, 30_000),
        () => fixtureStillPresent(calendar, todoist, config.todoistProjectId, fixture.eventId, fixture.taskId),
        present => !present);
      log("mapped_recurring_edit_cleanup_verified", { profile,
        taskRemoved: Boolean(fixture.taskId), eventRemoved: Boolean(fixture.eventId) });
    }
    if (failure) log("mapped_recurring_edit_finished_failed", { profile, error: safeFailure(failure) });
    if (cleanupFailure) throw new Error("Mapped recurring edit cleanup could not safely identify its Calendar master", { cause: cleanupFailure });
  }
  return { profile, token, cleanup: true, status: "passed", scope: "mapped_recurring_edit_only" };
}

async function runTodoistCompletionLocalOnly(profile, { timeoutMs, runTag }) {
  if (profile !== "antonio") {
    throw new Error("Todoist completion acceptance is restricted to the antonio profile");
  }
  const config = profiles[profile];
  const calendar = new GoogleCalendar(await googleCredentials(profile), config.calendarId);
  const todoist = new Todoist(await todoistToken(profile));
  const [project, calendarAccess] = await Promise.all([
    todoist.getProject(config.todoistProjectId), calendar.listCalendarListForErasureAudit(),
  ]);
  const writable = calendarAccess.filter(entry => entry.configured && entry.id === config.calendarId
    && ["owner", "writer", "writerWithoutPrivateAccess"].includes(entry.accessRole));
  if (project.name.trim().toLowerCase() !== "antonio1000homens" || writable.length !== 1) {
    throw new Error("Configured antonio acceptance project or calendar is not writable");
  }
  const token = `${runTag}-${profile}-${randomUUID().slice(0, 8)}`;
  const fixture = {
    title: `[E2E ${token}] Todoist-local completion`,
    description: `Disposable Todoist-local completion fixture ${token}.`,
  };
  let failure;
  let fixtureStage = "fixture_creation";
  try {
    const task = await todoist.upsertTask({
      content: fixture.title, description: fixture.description, project_id: config.todoistProjectId,
      due: { string: "every week", is_recurring: true },
    });
    fixture.taskId = task.id;
    fixture.due = task.due?.datetime || task.due?.date;
    fixture.recurrenceText = task.due?.string;
    if (!fixture.taskId || !fixture.due || !task.due?.is_recurring || !fixture.recurrenceText) {
      throw new Error("Todoist did not create the native recurring completion fixture");
    }
    fixtureStage = "calendar_master_discovery";
    const master = await poll(`${profile} completion Calendar master`, timeoutMs,
      () => calendar.findByTodoistTaskId(fixture.taskId), event => Boolean(event?.recurrence?.length));
    fixture.eventId = master.id;
    fixtureStage = "provider_mapping_readback";
    const initial = await poll(`${profile} completion provider mapping`, timeoutMs,
      async () => ({ task: await todoist.getTask(fixture.taskId), master: await calendar.getEvent(fixture.eventId),
        mappingSnapshot: await readProjectMappingSnapshot(todoist, config.todoistProjectId, fixture.eventId, fixture.taskId) }),
      ({ task: liveTask, master: liveMaster, mappingSnapshot }) => {
        if (mappingSnapshot.error) throw mappingSnapshot.error;
        const mapping = mappingSnapshot.mapping;
        return liveTask.id === fixture.taskId && liveTask.due?.is_recurring === true
          && sameProviderInstant(liveTask.due?.datetime || liveTask.due?.date, fixture.due)
          && liveTask.due?.string === fixture.recurrenceText
          && liveMaster.id === fixture.eventId && liveMaster.status === "confirmed"
          && Boolean(liveMaster.recurrence?.length)
          && liveMaster.extendedProperties?.shared?.taskId === fixture.taskId
          && mapping?.taskId === fixture.taskId && mapping.masterEventId === fixture.eventId
          && mapping.seriesId === fixture.taskId && mapping.syncBaseline
          && typeof mappingSnapshot.comment?.content === "string"
          && mappingSnapshot.entries.filter(entry => entry.payload.profile === profile
            && entry.payload.projectId === config.todoistProjectId
            && entry.payload.taskId === fixture.taskId && entry.payload.masterEventId === fixture.eventId).length === 1;
      });
    const initialMapping = initial.mappingSnapshot.mapping;
    const initialCommentContent = initial.mappingSnapshot.comment?.content;
    const initialShared = structuredClone(initial.master.extendedProperties?.shared || {});
    const dueStart = Date.parse(fixture.due);
    if (!Number.isFinite(dueStart)) throw new Error("Completion fixture due date is not a valid provider instant");
    const windowStart = new Date(dueStart - 86_400_000).toISOString();
    const windowEnd = new Date(dueStart + 60 * 86_400_000).toISOString();
    const initialInstances = await calendar.listInstancesInWindow(fixture.eventId, windowStart, windowEnd);
    const initialSchedule = calendarSchedule(initial.master, initialInstances);
    const assertCorrelationUnchanged = async label => {
      const [liveMaster, instances, mappingSnapshot] = await Promise.all([
        calendar.getEvent(fixture.eventId),
        calendar.listInstancesInWindow(fixture.eventId, windowStart, windowEnd),
        readProjectMappingSnapshot(todoist, config.todoistProjectId, fixture.eventId, fixture.taskId),
      ]);
      if (mappingSnapshot.error) throw mappingSnapshot.error;
      const matchingMappings = mappingSnapshot.entries.filter(entry => entry.payload.profile === profile
        && entry.payload.projectId === config.todoistProjectId && entry.payload.taskId === fixture.taskId
        && entry.payload.masterEventId === fixture.eventId);
      if (liveMaster.id !== fixture.eventId || liveMaster.status !== "confirmed"
        || JSON.stringify(liveMaster.extendedProperties?.shared || {}) !== JSON.stringify(initialShared)
        || calendarSchedule(liveMaster, instances) !== initialSchedule
        || JSON.stringify(mappingSnapshot.mapping) !== JSON.stringify(initialMapping)
        || mappingSnapshot.comment?.content !== initialCommentContent || matchingMappings.length !== 1) {
        throw new Error(`Todoist ${label} changed Calendar schedule or provider correlation`);
      }
    };
    const assertNoDuplicateFixture = async label => {
      const [tasks, linkedEvents] = await Promise.all([
        todoist.listTasks(config.todoistProjectId),
        calendar.listLinkedEventsByTodoistTaskId(fixture.taskId),
      ]);
      const matchingTasks = tasks.filter(task => task.project_id === config.todoistProjectId
        && task.content === fixture.title);
      if (matchingTasks.length !== 1 || matchingTasks[0].id !== fixture.taskId
        || linkedEvents.length !== 1 || linkedEvents[0].id !== fixture.eventId) {
        throw new Error(`Todoist ${label} created a duplicate task or Calendar series`);
      }
    };
    const completeAndVerifyLocal = async (due, ordinal) => {
      fixtureStage = `completion_${ordinal}`;
      acceptanceCheckpoint(profile, `todoist_native_completion_${ordinal}_command`);
      const result = await todoist.completeTask(fixture.taskId, due);
      if (!["completed", "already_completed"].includes(result)) {
        throw new Error(`Todoist native recurrence completion ${ordinal} was not accepted`);
      }
      const advanced = await poll(`${profile} Todoist completion ${ordinal} advances locally`, timeoutMs,
        () => todoist.getTask(fixture.taskId), liveTask => liveTask.id === fixture.taskId
          && liveTask.due?.is_recurring === true
          && (liveTask.due?.datetime || liveTask.due?.date) !== due
          && liveTask.due?.string === fixture.recurrenceText);
      await assertCorrelationUnchanged(`completion ${ordinal}`);
      log("todoist_native_completion_local_verified", {
        profile, ordinal, taskIdPreserved: advanced.id === fixture.taskId,
        dueAdvanced: (advanced.due?.datetime || advanced.due?.date) !== due,
        calendarAndMappingUnchanged: true,
      });
      return advanced;
    };

    let advanced = await completeAndVerifyLocal(fixture.due, 1);
    const secondDue = advanced.due?.datetime || advanced.due?.date;
    advanced = await completeAndVerifyLocal(secondDue, 2);
    const reopenedDue = advanced.due?.datetime || advanced.due?.date;
    fixtureStage = "uncompletion";
    acceptanceCheckpoint(profile, "todoist_native_uncompletion_command");
    await todoist.reopenTask(fixture.taskId);
    const reopened = await poll(`${profile} Todoist uncompletion remains local`, timeoutMs,
      () => todoist.getTask(fixture.taskId), liveTask => liveTask.id === fixture.taskId
        && liveTask.due?.is_recurring === true && !liveTask.is_completed && !liveTask.completed_at
        && (liveTask.due?.datetime || liveTask.due?.date) === reopenedDue
        && liveTask.due?.string === fixture.recurrenceText);
    await assertCorrelationUnchanged("uncompletion");
    await assertNoDuplicateFixture("completion and uncompletion");
    log("todoist_native_uncompletion_local_verified", {
      profile, taskIdPreserved: reopened.id === fixture.taskId,
      recurringDuePreserved: true, calendarAndMappingUnchanged: true,
    });

    const assertNoopReconciliation = (result, pass) => {
      const counts = result?.result || {};
      const zeroCounters = ["provider_mutations", "conflict", "blocked", "todoist_to_calendar",
        "calendar_to_todoist", "created", "removed", "moved", "recurrence_repaired",
        "recurrence_blocked", "recurrence_unverified"];
      if (result?.status !== "succeeded" || result.unresolved !== 0
        || zeroCounters.some(key => !Number.isFinite(counts[key]) || counts[key] !== 0)) {
        throw new Error(`Ordinary reconciliation pass ${pass} was not a clean provider no-op`);
      }
      log("todoist_completion_ordinary_reconciliation_pass_verified", {
        profile, pass, unresolved: result.unresolved,
        providerMutations: counts.provider_mutations,
        conflicts: counts.conflict, blocked: counts.blocked,
      });
    };
    const requester = "production-e2e-todoist-completion-local";
    fixtureStage = "ordinary_reconciliation_after_completion";
    const firstReconciliation = await reconcileAfterProviderEdit(profile, timeoutMs, requester);
    assertNoopReconciliation(firstReconciliation, 1);
    await assertCorrelationUnchanged("ordinary reconciliation after completion");
    await assertNoDuplicateFixture("ordinary reconciliation after completion");
    fixtureStage = "ordinary_reconciliation_second_pass";
    const secondReconciliation = await reconcileAfterProviderEdit(profile, timeoutMs, `${requester}-second-pass`);
    assertNoopReconciliation(secondReconciliation, 2);
    await assertCorrelationUnchanged("second ordinary reconciliation after completion");
    await assertNoDuplicateFixture("second ordinary reconciliation after completion");
    log("todoist_completion_ordinary_reconciliation_noop_verified", {
      profile, passes: 2, taskIdPreserved: true, calendarAndMappingUnchanged: true,
    });
  } catch (error) {
    failure = error;
    log("todoist_completion_local_operation_failed", {
      profile, stage: fixtureStage, error: safeFailure(error),
    });
    throw error;
  } finally {
    let cleanupFailure;
    if (!fixture.eventId && fixture.taskId) {
      try {
        fixture.eventId = (await calendar.findByTodoistTaskId(fixture.taskId))?.id
          || await findRecurringFixtureMasterForCleanup({ calendar, due: fixture.due,
            title: fixture.title, description: fixture.description });
      } catch (error) {
        cleanupFailure = error;
        log("todoist_completion_event_lookup_failed", { profile, error: safeFailure(error) });
      }
    }
    if (fixture.taskId) await safeDeleteTodoist(todoist, fixture.taskId);
    if (fixture.eventId) await safeDeleteCalendar(calendar, fixture.eventId);
    if (fixture.eventId && fixture.taskId) {
      const comment = await providerMappingComment(todoist, config.todoistProjectId, fixture.eventId, fixture.taskId);
      if (comment?.id) await todoist.deleteComment(comment.id);
    }
    if ((fixture.taskId || fixture.eventId) && !cleanupFailure) {
      await poll(`${profile} completion fixture cleanup`, Math.min(timeoutMs, 30_000),
        () => fixtureStillPresent(calendar, todoist, config.todoistProjectId, fixture.eventId, fixture.taskId),
        present => !present);
      log("todoist_completion_local_cleanup_verified", { profile,
        taskRemoved: Boolean(fixture.taskId), eventRemoved: Boolean(fixture.eventId) });
    }
    if (failure) log("todoist_completion_local_finished_failed", { profile, error: safeFailure(failure) });
    if (cleanupFailure) throw new Error("Completion fixture cleanup could not safely identify its Calendar master", { cause: cleanupFailure });
  }
  return { profile, token, cleanup: true, status: "passed", scope: "todoist_completion_local_only" };
}

async function exerciseMovedOccurrenceCadenceRecovery({ profile, config, calendar, todoist, timeoutMs, fixture }) {
  const anchor = new Date(Date.now() + 3 * 86_400_000);
  anchor.setUTCHours(0, 0, 0, 0);
  const anchorDate = anchor.toISOString().slice(0, 10);
  fixture.due = anchorDate;
  const created = await todoist.upsertTask({ content: fixture.title, description: fixture.description,
    project_id: config.todoistProjectId,
    due: { date: anchorDate, string: "every 4 weeks", is_recurring: true } });
  fixture.taskId = created.id;
  if (!fixture.taskId || !created.due?.is_recurring || created.due?.date !== anchorDate) {
    throw new Error("Todoist did not create the anchored four-week cadence fixture");
  }
  const master = await poll(`${profile} four-week Calendar master for moved-occurrence acceptance`, timeoutMs,
    () => calendar.findByTodoistTaskId(fixture.taskId),
    event => Boolean(event?.id && event.recurrence?.some(rule => /(?:^|;)FREQ=WEEKLY(?:;|$)/.test(rule)
      && /(?:^|;)INTERVAL=4(?:;|$)/.test(rule))));
  fixture.eventId = master.id;
  const due = created.due.date;
  const startMs = Date.parse(due + "T00:00:00Z");
  const windowStart = new Date(startMs - 86_400_000).toISOString();
  const windowEnd = new Date(startMs + 70 * 86_400_000).toISOString();
  const [liveMaster, mappingSnapshot, inventory] = await Promise.all([
    calendar.getEvent(fixture.eventId),
    readProjectMappingSnapshot(todoist, config.todoistProjectId, fixture.eventId, fixture.taskId),
    calendar.listInstancesInWindow(fixture.eventId, windowStart, windowEnd),
  ]);
  if (mappingSnapshot.error) throw mappingSnapshot.error;
  const mapping = mappingSnapshot.mapping;
  if (!mapping?.syncBaseline || mapping.taskId !== fixture.taskId || mapping.masterEventId !== fixture.eventId) {
    throw new Error("Four-week recurrence did not persist its exact provider mapping and baseline");
  }
  const currentMatches = inventory.filter(event => event.recurringEventId === fixture.eventId
    && event.status === "confirmed"
    && (event.originalStartTime?.date || event.start?.date) === due);
  if (currentMatches.length !== 1) throw new Error("Four-week fixture has no unique current Calendar occurrence");
  const current = await calendar.getEvent(currentMatches[0].id);
  if (!current.originalStartTime?.date || !current.end?.date) {
    throw new Error("Four-week cadence fixture requires an all-day occurrence with immutable identity");
  }
  const next = inventory.filter(event => event.recurringEventId === fixture.eventId
    && event.status === "confirmed" && event.id !== current.id
    && event.originalStartTime?.date > current.originalStartTime.date
    && event.originalStartTime.date === event.start?.date)
    .sort((left, right) => left.originalStartTime.date.localeCompare(right.originalStartTime.date))[0];
  if (!next?.start?.date) throw new Error("Four-week fixture has no exact ordinary successor");
  const movedDate = new Date(startMs + 86_400_000).toISOString().slice(0, 10);
  const movedEnd = new Date(Date.parse(current.end.date + "T00:00:00Z") + 86_400_000).toISOString().slice(0, 10);
  await calendar.upsertEvent({ ...current, start: { date: movedDate }, end: { date: movedEnd } }, current.id);
  let movedTask;
  try {
    movedTask = await poll(`${profile} moved current four-week occurrence updates Todoist`, timeoutMs,
      async () => ({ task: await todoist.getTask(fixture.taskId), event: await calendar.getEvent(current.id) }),
      ({ task, event }) => task.id === fixture.taskId && task.due?.is_recurring
        && task.due?.date === movedDate && event.originalStartTime?.date === current.originalStartTime.date
        && event.start?.date === movedDate);
  } catch (error) {
    if (!(error instanceof AcceptanceTimeoutError)) throw error;
    await reconcileAfterProviderEdit(profile, timeoutMs, "production-e2e-moved-occurrence-calendar-edit");
    movedTask = await poll(`${profile} ordinary reconciliation applies moved four-week occurrence`, timeoutMs,
      async () => ({ task: await todoist.getTask(fixture.taskId), event: await calendar.getEvent(current.id) }),
      ({ task, event }) => task.id === fixture.taskId && task.due?.is_recurring
        && task.due?.date === movedDate && event.start?.date === movedDate);
  }
  const movedMaster = await calendar.getEvent(fixture.eventId);
  if (JSON.stringify(movedMaster.recurrence) !== JSON.stringify(liveMaster.recurrence)
    || movedMaster.start?.date !== liveMaster.start?.date) {
    throw new Error("Moving a Calendar occurrence changed the four-week master cadence");
  }
  const movedInstances = await calendar.listInstancesInWindow(fixture.eventId, windowStart, windowEnd);
  const movedMappingSnapshot = await readProjectMappingSnapshot(todoist, config.todoistProjectId, fixture.eventId, fixture.taskId);
  if (movedMappingSnapshot.error) throw movedMappingSnapshot.error;
  const movedMapping = movedMappingSnapshot.mapping;
  const movedMappingEntries = movedMappingSnapshot.entries.filter(entry => entry.payload.profile === profile
    && entry.payload.projectId === config.todoistProjectId && entry.payload.taskId === fixture.taskId
    && entry.payload.masterEventId === fixture.eventId);
  if (movedMapping?.taskId !== fixture.taskId || movedMapping.masterEventId !== fixture.eventId
    || !movedMapping.syncBaseline || movedMappingEntries.length !== 1) {
    throw new Error("Moved four-week occurrence did not retain exactly one verified provider mapping and baseline");
  }
  const movedComment = movedMappingSnapshot.comment?.content;
  const shared = structuredClone(movedMaster.extendedProperties?.shared || {});
  const schedule = calendarSchedule(movedMaster, movedInstances);
  const completionDue = movedTask.task.due.date;
  const completion = await todoist.completeTask(fixture.taskId, completionDue);
  if (!["completed", "already_completed"].includes(completion)) {
    throw new Error("Todoist did not accept the moved four-week occurrence completion");
  }
  const advanced = await poll(`${profile} moved four-week completion remains Todoist-local`, timeoutMs,
    () => todoist.getTask(fixture.taskId),
    task => task.id === fixture.taskId && task.due?.is_recurring
      && task.due?.string === movedTask.task.due.string && task.due?.date !== completionDue);
  const [masterAfterCompletion, instancesAfterCompletion, mappingAfterCompletion] = await Promise.all([
    calendar.getEvent(fixture.eventId), calendar.listInstancesInWindow(fixture.eventId, windowStart, windowEnd),
    readProjectMappingSnapshot(todoist, config.todoistProjectId, fixture.eventId, fixture.taskId),
  ]);
  if (mappingAfterCompletion.error) throw mappingAfterCompletion.error;
  if (calendarSchedule(masterAfterCompletion, instancesAfterCompletion) !== schedule
    || JSON.stringify(masterAfterCompletion.extendedProperties?.shared || {}) !== JSON.stringify(shared)
    || JSON.stringify(mappingAfterCompletion.mapping) !== JSON.stringify(movedMapping)
    || mappingAfterCompletion.comment?.content !== movedComment) {
    throw new Error("Native completion changed Calendar schedule or correlation after a moved occurrence");
  }
  const cadenceDrifted = advanced.due.date !== next.start.date;
  if (cadenceDrifted) {
    const repair = await reconcileAfterProviderEdit(profile, timeoutMs,
      "production-e2e-moved-occurrence-cadence-recovery");
    const counts = repair.result || {};
    if (repair.unresolved !== 0 || Number(counts.recurrence_repaired) !== 1
      || !Number.isFinite(Number(counts.provider_mutations)) || Number(counts.provider_mutations) < 1) {
      throw new Error("Ordinary reconciliation did not repair the exact moved-occurrence cadence drift");
    }
  }
  const repairedTask = await poll(`${profile} moved cadence matches the exact next Calendar occurrence`, timeoutMs,
    () => todoist.getTask(fixture.taskId),
    task => task.id === fixture.taskId && task.due?.is_recurring && task.due?.date === next.start.date);
  const [masterAfterRepair, instancesAfterRepair, mappingAfterRepair] = await Promise.all([
    calendar.getEvent(fixture.eventId), calendar.listInstancesInWindow(fixture.eventId, windowStart, windowEnd),
    readProjectMappingSnapshot(todoist, config.todoistProjectId, fixture.eventId, fixture.taskId),
  ]);
  if (mappingAfterRepair.error) throw mappingAfterRepair.error;
  if (calendarSchedule(masterAfterRepair, instancesAfterRepair) !== schedule
    || JSON.stringify(masterAfterRepair.extendedProperties?.shared || {}) !== JSON.stringify(shared)
    || JSON.stringify(mappingAfterRepair.mapping) !== JSON.stringify(movedMapping)
    || mappingAfterRepair.comment?.content !== movedComment) {
    throw new Error("Moved-occurrence cadence recovery changed Calendar schedule or correlation");
  }
  const second = await reconcileAfterProviderEdit(profile, timeoutMs,
    "production-e2e-moved-occurrence-cadence-convergence");
  const secondCounts = second.result || {};
  if (second.unresolved !== 0 || Number(secondCounts.provider_mutations) !== 0
    || Number(secondCounts.conflict) !== 0 || Number(secondCounts.blocked) !== 0) {
    throw new Error("Moved-occurrence cadence recovery did not converge to a clean second pass");
  }
  const [taskInventory, linkedEvents] = await Promise.all([
    todoist.listTasks(config.todoistProjectId),
    calendar.listLinkedEventsByTodoistTaskId(fixture.taskId),
  ]);
  const fixtureTasks = taskInventory.filter(task => task.project_id === config.todoistProjectId
    && task.content === fixture.title && !task.is_deleted);
  if (fixtureTasks.length !== 1 || fixtureTasks[0].id !== fixture.taskId
    || linkedEvents.length !== 1 || linkedEvents[0].id !== fixture.eventId) {
    throw new Error("Moved-occurrence cadence acceptance created a duplicate task or Calendar series");
  }
  log("moved_occurrence_cadence_recovery_verified", {
    profile, taskIdPreserved: repairedTask.id === fixture.taskId,
    originalStartPreserved: current.originalStartTime.date,
    nativeDueAfterCompletion: advanced.due.date, expectedSuccessorDue: next.start.date,
    cadenceDrifted, repairedByOrdinaryReconciliation: cadenceDrifted,
    calendarAndCorrelationUnchanged: true, secondPassProviderMutations: 0,
  });
}

async function fixtureStillPresent(calendar, todoist, projectId, eventId, taskId) {
  let event;
  let task;
  if (eventId) {
    try { event = await calendar.getEvent(eventId); }
    catch (error) { if (!providerNotFound(error)) throw error; }
  }
  if (taskId) {
    try { task = await todoist.getTask(taskId); }
    catch (error) { if (!providerNotFound(error)) throw error; }
  }
  const mapping = eventId && taskId ? await providerMapping(todoist, projectId, eventId, taskId) : undefined;
  return Boolean((event && event.status !== "cancelled") || (task && !task.is_deleted) || mapping);
}

async function runProfile(profile, { timeoutMs, cleanup, runTag }) {
  lastAcceptanceStage = "provider_scope_verification";
  const config = profiles[profile];
  const calendar = new GoogleCalendar(await googleCredentials(profile), config.calendarId);
  const todoist = new Todoist(await todoistToken(profile));
  const [project, calendarAccess, calendarTimeZone] = await Promise.all([
    todoist.getProject(config.todoistProjectId),
    calendar.listCalendarListForErasureAudit(),
    calendar.getTimeZone(),
  ]);
  if (project.name.trim().toLowerCase() !== "antonio1000homens") {
    throw new Error("Configured antonio project ID does not resolve to antonio1000homens");
  }
  const configuredCalendars = calendarAccess.filter((entry) => entry.configured && entry.id === config.calendarId);
  if (configuredCalendars.length !== 1 || !["owner", "writer", "writerWithoutPrivateAccess"].includes(configuredCalendars[0].accessRole)) {
    throw new Error("Configured antonio Calendar is not listed with write access");
  }
  log("acceptance_scope_verified", { profile, projectName: "antonio1000homens", calendarWriteAccess: true, calendarTimeZone });
  const { start, end } = futureWindow();
  const token = `${runTag}-${profile}-${randomUUID().slice(0, 8)}`;
  const title = `[E2E ${token}] Calendar to Todoist`;
  const updatedTitle = `[E2E ${token}] Todoist to Calendar`;
  const updatedDue = new Date(start.getTime() + 60 * 60 * 1000).toISOString();
  const recurringStart = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  const recurringEnd = new Date(recurringStart.getTime() + 30 * 60 * 1000);
  const recurringTitle = `[E2E ${token}] Calendar daily recurrence`;
  const reverseTitle = `[E2E ${token}] Todoist to Calendar creation`;
  const reverseDue = new Date(start.getTime() + 2 * 60 * 60 * 1000).toISOString();
  const todoistRecurringTitle = `[E2E ${token}] Todoist timed weekly recurrence`;
  let eventId;
  let taskId;
  let reverseEventId;
  let reverseTaskId;
  let todoistRecurringEventId;
  let todoistRecurringTaskId;
  let recurringEventId;
  let recurringTaskId;
  const recurrenceMatrixFixtures = [];
  const seriesDeletionFixtures = [];

  log("profile_started", { profile, token, cleanup });
  try {
    lastAcceptanceStage = "calendar_event_create";
    const createdEvent = await calendar.upsertEvent({
      summary: title,
      description: "Disposable todoist-calendar-sync production E2E item. Safe to delete.",
      start: { dateTime: start.toISOString(), timeZone: calendarTimeZone },
      end: { dateTime: end.toISOString(), timeZone: calendarTimeZone },
    });
    eventId = createdEvent.id;
    if (!eventId) throw new Error("Google Calendar did not return an event ID");
    log("calendar_event_created", { profile });

    let projectionTasks;
    try {
      // Google push notifications are a latency optimization, not the only
      // route to convergence. Give the deployed webhook path a bounded chance
      // to admit this live Calendar fixture before asking the same worker to
      // discover it through ordinary reconciliation.
      projectionTasks = await poll(
        `${profile} Todoist projection creation`,
        Math.min(timeoutMs, 60_000),
        () => todoist.listTasks(config.todoistProjectId),
        (tasks) => tasks.filter((task) => task.content === title).length === 1,
      );
      log("calendar_push_projection_observed", { profile });
    } catch (error) {
      if (!(error instanceof AcceptanceTimeoutError)
        || error.stage !== `${profile} Todoist projection creation`) throw error;
      log("calendar_push_projection_not_observed_requesting_reconciliation", { profile });
      await reconcileAfterProviderEdit(profile, timeoutMs, "production-e2e-calendar-projection");
      projectionTasks = await poll(
        `${profile} Todoist projection after reconciliation`,
        timeoutMs,
        () => todoist.listTasks(config.todoistProjectId),
        (tasks) => tasks.filter((task) => task.content === title).length === 1,
      );
      log("calendar_reconciliation_projection_observed", { profile });
    }
    const mirroredTask = projectionTasks.find((task) => task.content === title);
    taskId = mirroredTask?.id;
    if (!taskId) throw new Error("Todoist projection did not expose a task ID");
    log("todoist_projection_created", { profile });

    await poll(
      `${profile} provider-native correlation creation`,
      timeoutMs,
      async () => {
        const [event, mapping] = await Promise.all([
          calendar.getEvent(eventId), providerMapping(todoist, config.todoistProjectId, eventId, taskId),
        ]);
        return { event, mapping };
      },
      ({ event, mapping }) => event.extendedProperties?.shared?.taskId === taskId
        && event.extendedProperties.shared.syncSchemaVersion === "2"
        && event.extendedProperties.shared.syncProfile === profile
        && event.extendedProperties.shared.syncCalendarId === config.calendarId
        && event.extendedProperties.shared.syncEventId === eventId
        && event.extendedProperties.shared.syncTaskId === taskId
        && mapping?.profile === profile && mapping.eventId === eventId
        && mapping.calendarId === config.calendarId && mirroredMetadataBaseline(mapping)?.title === mirroredMetadataHash("title",title) && mapping.syncedTitle === undefined && mapping.syncedDescription === undefined
        && typeof mapping.syncedDue === "string",
    );
    log("provider_correlation_verified", { profile });

    const updatedTask = await todoist.upsertTask({
      ...mirroredTask,
      content: updatedTitle,
      due: {
        ...(mirroredTask.due || {}),
        datetime: updatedDue,
        timezone: mirroredTask.due?.timezone || calendarTimeZone,
      },
    }, taskId);
    log("todoist_task_updated", { profile, updatedAt: updatedTask.updated_at });

    const updatedEvent = await poll(
      `${profile} Calendar projection update`,
      timeoutMs,
      () => calendar.getEvent(eventId),
      (candidate) => candidate.summary === updatedTitle && timestampsMatch(candidate.start?.dateTime, updatedDue),
    );
    log("calendar_projection_updated", { profile, start: updatedEvent.start?.dateTime });

    const calendarEditedTitle = `[E2E ${token}] Calendar-origin one-off edit`;
    const calendarEditedDescription = `Calendar-origin one-off edit ${token}.`;
    const calendarEditedStart = new Date(Date.parse(updatedEvent.start?.dateTime || "") + 30 * 60 * 1000);
    const calendarEditedEnd = new Date(Date.parse(updatedEvent.end?.dateTime || "") + 30 * 60 * 1000);
    if (!Number.isFinite(calendarEditedStart.getTime()) || !Number.isFinite(calendarEditedEnd.getTime())
      || calendarEditedEnd <= calendarEditedStart) {
      throw new Error("Calendar-origin one-off edit fixture lost valid timed boundaries");
    }
    await calendar.upsertEvent({
      ...updatedEvent,
      summary: calendarEditedTitle,
      description: calendarEditedDescription,
      start: { dateTime: calendarEditedStart.toISOString(), timeZone: calendarTimeZone },
      end: { dateTime: calendarEditedEnd.toISOString(), timeZone: calendarTimeZone },
    }, eventId);
    await reconcileAfterProviderEdit(profile, timeoutMs, "production-e2e-calendar-one-off-edit");
    const calendarEditedTask = await poll(
      `${profile} Calendar-origin one-off edit updates the linked Todoist task`, timeoutMs,
      () => todoist.getTask(taskId),
      task => task.id === taskId && task.content === calendarEditedTitle
        && task.description === calendarEditedDescription
        && timestampsMatch(task.due?.datetime || task.due?.date, calendarEditedStart.toISOString())
        && !task.due?.is_recurring,
    );
    const [calendarEditedReadback, calendarEditedMapping] = await Promise.all([
      calendar.getEvent(eventId), providerMapping(todoist, config.todoistProjectId, eventId, taskId),
    ]);
    if (calendarEditedTask.id !== taskId || calendarEditedReadback.id !== eventId
      || calendarEditedMapping?.taskId !== taskId || calendarEditedMapping.eventId !== eventId) {
      throw new Error("Calendar-origin one-off edit changed the linked task, event, or correlation");
    }
    log("calendar_origin_one_off_edit_verified", { profile, taskIdPreserved: true, eventIdPreserved: true });

    const stableMapping = await providerMapping(todoist, config.todoistProjectId, eventId, taskId);
    const stableEvent = await calendar.getEvent(eventId);
    if (stableMapping?.taskId !== taskId || stableEvent.extendedProperties?.shared?.taskId !== taskId) {
      throw new Error(`Provider-native correlation changed unexpectedly for ${profile}`);
    }

    if (cleanup) {
      await calendar.deleteEvent(eventId);
      log("calendar_event_deleted", { profile });

      const todoistDeletionObserved = async () => {
        try {
          const task = await todoist.getTask(taskId);
          // Todoist can keep a deleted-item tombstone readable by ID. Treat
          // that terminal provider state as absence just like a 404.
          return Boolean(task.is_deleted);
        } catch (error) {
          if (providerNotFound(error)) return true;
          throw error;
        }
      };
      try {
        await poll(
          `${profile} Todoist cleanup propagation`,
          Math.min(timeoutMs, 60_000),
          todoistDeletionObserved,
          Boolean,
        );
        log("calendar_deletion_push_projection_observed", { profile });
      } catch (error) {
        if (!(error instanceof AcceptanceTimeoutError)
          || error.stage !== `${profile} Todoist cleanup propagation`) throw error;
        log("calendar_deletion_push_projection_not_observed_requesting_reconciliation", { profile });
        await reconcileAfterProviderEdit(profile, timeoutMs, "production-e2e-calendar-deletion-projection");
        await poll(
          `${profile} Todoist cleanup after reconciliation`,
          timeoutMs,
          todoistDeletionObserved,
          Boolean,
        );
        log("calendar_deletion_reconciliation_projection_observed", { profile });
      }

      await poll(
        `${profile} provider correlation cleanup`,
        timeoutMs,
        async () => {
          try {
            const [event, mapping] = await Promise.all([
              calendar.getEvent(eventId), providerMapping(todoist, config.todoistProjectId, eventId, taskId),
            ]);
            return { event, mapping };
          } catch (error) {
            if (providerNotFound(error)) return { event: undefined, mapping: undefined };
            throw error;
          }
        },
        ({ event, mapping }) => (!event || event.status === "cancelled") && !mapping,
      );
      log("cleanup_verified", { profile });
    }

    const reverseTask = await todoist.upsertTask({
      content: reverseTitle,
      description: "Disposable todoist-calendar-sync production E2E item created in Todoist. Safe to delete.",
      project_id: config.todoistProjectId,
      due: { datetime: reverseDue, timezone: calendarTimeZone },
    });
    reverseTaskId = reverseTask.id;
    if (!reverseTaskId) throw new Error("Todoist did not return an ID for the Todoist-originated fixture");
    log("todoist_originated_fixture_created", { profile });

    const reverseEvent = await poll(
      `${profile} Calendar projection creation from Todoist`,
      timeoutMs,
      () => calendar.findByTodoistTaskId(reverseTaskId),
      (candidate) => candidate?.summary === reverseTitle,
    );
    reverseEventId = reverseEvent.id;
    if (!reverseEventId) throw new Error("Calendar projection did not expose its event ID");
    await poll(
      `${profile} Todoist-originated provider correlation`,
      timeoutMs,
      async () => {
        const [event, mapping] = await Promise.all([
          calendar.getEvent(reverseEventId), providerMapping(todoist, config.todoistProjectId, reverseEventId, reverseTaskId),
        ]);
        return { event, mapping };
      },
      ({ event, mapping }) => event.extendedProperties?.shared?.taskId === reverseTaskId
        && event.extendedProperties.shared.syncProfile === profile
        && event.extendedProperties.shared.syncCalendarId === config.calendarId
        && event.extendedProperties.shared.syncEventId === reverseEventId
        && event.extendedProperties.shared.syncTaskId === reverseTaskId
        && mapping?.taskId === reverseTaskId && mapping.eventId === reverseEventId
        && mapping.calendarId === config.calendarId,
    );
    log("todoist_originated_correlation_verified", { profile });

    const reverseEditedTitle = `[E2E ${token}] Todoist-origin one-off edit`;
    const reverseEditedDescription = `Todoist-origin one-off edit ${token}.`;
    const reverseEditedDue = new Date(Date.parse(reverseDue) + 45 * 60 * 1000).toISOString();
    await todoist.upsertTask({
      ...reverseTask,
      content: reverseEditedTitle,
      description: reverseEditedDescription,
      due: { ...(reverseTask.due || {}), datetime: reverseEditedDue,
        timezone: reverseTask.due?.timezone || calendarTimeZone },
    }, reverseTaskId);
    const reverseEditedEvent = await poll(
      `${profile} Todoist-origin one-off edit updates the linked Calendar event`, timeoutMs,
      () => calendar.getEvent(reverseEventId),
      event => event.id === reverseEventId && event.summary === reverseEditedTitle
        && event.description === reverseEditedDescription
        && timestampsMatch(event.start?.dateTime, reverseEditedDue),
    );
    const [reverseEditedTask, reverseEditedMapping] = await Promise.all([
      todoist.getTask(reverseTaskId), providerMapping(todoist, config.todoistProjectId, reverseEventId, reverseTaskId),
    ]);
    if (reverseEditedTask.id !== reverseTaskId || reverseEditedEvent.id !== reverseEventId
      || reverseEditedMapping?.taskId !== reverseTaskId || reverseEditedMapping.eventId !== reverseEventId) {
      throw new Error("Todoist-origin one-off edit changed the linked task, event, or correlation");
    }
    log("todoist_origin_one_off_edit_verified", { profile, taskIdPreserved: true, eventIdPreserved: true });

    if (cleanup) {
      await safeDeleteTodoist(todoist, reverseTaskId);
      await poll(
        `${profile} Todoist-originated Calendar cleanup`,
        timeoutMs,
        async () => {
          try { return await calendar.getEvent(reverseEventId); }
          catch (error) { if (providerNotFound(error)) return undefined; throw error; }
        },
        calendarResourceAbsent,
      );
      await poll(
        `${profile} Todoist-originated provider correlation cleanup`,
        timeoutMs,
        () => providerMapping(todoist, config.todoistProjectId, reverseEventId, reverseTaskId),
        (mapping) => !mapping,
      );
      log("todoist_originated_cleanup_verified", { profile });
    }

    const todoistRecurringTask = await todoist.upsertTask({
      content: todoistRecurringTitle,
      description: "Disposable todoist-calendar-sync production recurring acceptance item. Safe to delete.",
      project_id: config.todoistProjectId,
      due: { string: "every Friday at 9am", is_recurring: true },
    });
    todoistRecurringTaskId = todoistRecurringTask.id;
    if (!todoistRecurringTaskId || !todoistRecurringTask.due?.is_recurring) {
      throw new Error("Todoist did not create a native recurring task");
    }
    const todoistRecurringEvent = await poll(
      `${profile} Calendar recurrence creation from Todoist`,
      timeoutMs,
      () => calendar.findByTodoistTaskId(todoistRecurringTaskId),
      (candidate) => Boolean(candidate?.recurrence?.length),
    );
    todoistRecurringEventId = todoistRecurringEvent.id;
    if (!todoistRecurringEventId) throw new Error("Todoist-originated Calendar series did not expose its master ID");
    const [todoistTimedMaster, todoistTimedInstances] = await Promise.all([
      calendar.getEvent(todoistRecurringEventId),
      calendar.listInstancesInWindow(todoistRecurringEventId,
        new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
        new Date(Date.now() + 35 * 24 * 60 * 60 * 1000).toISOString()),
    ]);
    const timedOccurrences = todoistTimedInstances.filter(instance => instance.status === "confirmed"
      && instance.recurringEventId === todoistRecurringEventId && instance.originalStartTime?.dateTime)
      .sort((a, b) => Date.parse(a.originalStartTime.dateTime) - Date.parse(b.originalStartTime.dateTime));
    if (!todoistTimedMaster.start?.dateTime || todoistTimedMaster.start.timeZone !== calendarTimeZone
      || timedOccurrences.length < 3 || timedOccurrences.slice(0, 3).some(instance => {
        const value = instance.originalStartTime.dateTime;
        const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
          timeZone: calendarTimeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23",
        }).formatToParts(new Date(value)).filter(part => part.type !== "literal")
          .map(part => [part.type, part.value]));
        return `${parts.hour}:${parts.minute}` !== "09:00";
      })) {
      throw new Error("Todoist timed weekly recurrence did not preserve its native 09:00 Calendar schedule");
    }
    await poll(
      `${profile} Todoist-originated recurring provider correlation`,
      timeoutMs,
      async () => {
        const [master, mapping] = await Promise.all([
          calendar.getEvent(todoistRecurringEventId),
          providerMapping(todoist, config.todoistProjectId, todoistRecurringEventId, todoistRecurringTaskId),
        ]);
        return { master, mapping };
      },
      ({ master, mapping }) => master.extendedProperties?.shared?.taskId === todoistRecurringTaskId
        && master.extendedProperties.shared.syncProfile === profile
        && master.extendedProperties.shared.syncCalendarId === config.calendarId
        && master.recurrence?.length > 0
        && mapping?.taskId === todoistRecurringTaskId && mapping.eventId === todoistRecurringEventId
        && mapping.calendarId === config.calendarId
        && mapping.masterEventId === todoistRecurringEventId && mapping.seriesId === todoistRecurringTaskId,
    );
    log("todoist_originated_timed_weekly_recurrence_verified", { profile, occurrencesVerified: 3 });

    if (cleanup) {
      await safeDeleteTodoist(todoist, todoistRecurringTaskId);
      await poll(
        `${profile} Todoist-originated recurring Calendar cleanup`,
        timeoutMs,
        async () => {
          try { return await calendar.getEvent(todoistRecurringEventId); }
          catch (error) { if (providerNotFound(error)) return undefined; throw error; }
        },
        calendarResourceAbsent,
      );
      await poll(
        `${profile} Todoist-originated recurring correlation cleanup`,
        timeoutMs,
        () => providerMapping(todoist, config.todoistProjectId, todoistRecurringEventId, todoistRecurringTaskId),
        (mapping) => !mapping,
      );
      log("todoist_originated_recurrence_cleanup_verified", { profile });
    }

    const multiWeekStartDate = new Date(Date.now() + 3 * 86_400_000);
    multiWeekStartDate.setUTCHours(0, 0, 0, 0);
    while (multiWeekStartDate.getUTCDay() !== 1) multiWeekStartDate.setUTCDate(multiWeekStartDate.getUTCDate() + 1);
    const multiWeekFixture = {
      cadence: "todoist_three_week_multi_weekday",
      title: `[E2E ${token}] Todoist three-week Monday Wednesday recurrence`,
      description: `Disposable three-week multi-weekday fixture ${token}.`,
      taskId: undefined, eventId: undefined,
    };
    recurrenceMatrixFixtures.push(multiWeekFixture);
    const multiWeekStart = multiWeekStartDate.toISOString().slice(0, 10);
    const multiWeekPhrase = `every 3 weeks on Monday, Wednesday starting ${multiWeekStart}`;
    const multiWeekTask = await todoist.upsertTask({
      content: multiWeekFixture.title, description: multiWeekFixture.description,
      project_id: config.todoistProjectId,
      due: { date: multiWeekStart, string: multiWeekPhrase, is_recurring: true },
    });
    multiWeekFixture.taskId = multiWeekTask.id;
    const multiWeekRule = "RRULE:FREQ=WEEKLY;INTERVAL=3;BYDAY=MO,WE";
    if (!multiWeekTask.due?.is_recurring
      || todoistRecurrenceToRrule(multiWeekTask, { start: multiWeekStart, timeZone: calendarTimeZone }) !== multiWeekRule) {
      throw new Error("Todoist did not preserve the exact three-week multi-weekday recurrence");
    }
    const multiWeekMaster = await poll(`${profile} Todoist three-week multi-weekday Calendar master`, timeoutMs,
      () => calendar.findByTodoistTaskId(multiWeekFixture.taskId),
      event => Boolean(event?.id && calendarRuleMatches(event, multiWeekRule)));
    multiWeekFixture.eventId = multiWeekMaster.id;
    const [multiWeekReadback, multiWeekMapping, multiWeekInstances] = await Promise.all([
      calendar.getEvent(multiWeekFixture.eventId),
      providerMapping(todoist, config.todoistProjectId, multiWeekFixture.eventId, multiWeekFixture.taskId),
      calendar.listInstancesInWindow(multiWeekFixture.eventId,
        new Date(multiWeekStartDate.getTime() - 86_400_000).toISOString(),
        new Date(multiWeekStartDate.getTime() + 60 * 86_400_000).toISOString()),
    ]);
    const expectedMultiWeekDates = [0, 2, 21, 23, 42, 44].map(dayOffset =>
      new Date(multiWeekStartDate.getTime() + dayOffset * 86_400_000).toISOString().slice(0, 10));
    const actualMultiWeekDates = multiWeekInstances.filter(event => event.recurringEventId === multiWeekFixture.eventId
      && event.status === "confirmed" && event.originalStartTime?.date)
      .map(event => event.originalStartTime.date).sort();
    if (!calendarRuleMatches(multiWeekReadback, multiWeekRule)
      || multiWeekMapping?.taskId !== multiWeekFixture.taskId
      || multiWeekMapping.masterEventId !== multiWeekFixture.eventId
      || multiWeekMapping.seriesId !== multiWeekFixture.taskId
      || actualMultiWeekDates.length !== expectedMultiWeekDates.length
      || expectedMultiWeekDates.some((date, index) => actualMultiWeekDates[index] !== date)) {
      throw new Error("Todoist three-week multi-weekday recurrence failed exact Calendar/readback verification");
    }
    log("todoist_originated_three_week_multi_weekday_verified", {
      profile, taskIdPreserved: true, masterIdPreserved: true, occurrenceCount: actualMultiWeekDates.length,
    });

    const recurringEvent = await calendar.upsertEvent({
      summary: recurringTitle,
      description: "Disposable todoist-calendar-sync production recurrence acceptance item. Safe to delete.",
      start: { dateTime: recurringStart.toISOString(), timeZone: calendarTimeZone },
      end: { dateTime: recurringEnd.toISOString(), timeZone: calendarTimeZone },
      recurrence: ["RRULE:FREQ=DAILY"],
    });
    recurringEventId = recurringEvent.id;
    if (!recurringEventId) throw new Error("Google Calendar did not return a recurring master ID");
    log("calendar_recurrence_created", { profile });

    let recurringTasks;
    try {
      recurringTasks = await poll(
        profile + " recurring Todoist projection creation",
        Math.min(timeoutMs, 60_000),
        () => todoist.listTasks(config.todoistProjectId),
        (tasks) => tasks.filter((task) => task.content === recurringTitle && task.due?.is_recurring).length === 1,
      );
      log("calendar_recurrence_push_projection_observed", { profile });
    } catch (error) {
      if (!(error instanceof AcceptanceTimeoutError)
        || error.stage !== profile + " recurring Todoist projection creation") throw error;
      log("calendar_recurrence_push_projection_not_observed_requesting_reconciliation", { profile });
      await reconcileAfterProviderEdit(profile, timeoutMs, "production-e2e-calendar-recurrence-projection");
      recurringTasks = await poll(
        profile + " recurring Todoist projection after reconciliation",
        timeoutMs,
        () => todoist.listTasks(config.todoistProjectId),
        (tasks) => tasks.filter((task) => task.content === recurringTitle && task.due?.is_recurring).length === 1,
      );
      log("calendar_recurrence_reconciliation_projection_observed", { profile });
    }
    const recurringTask = recurringTasks.find((task) => task.content === recurringTitle && task.due?.is_recurring);
    recurringTaskId = recurringTask?.id;
    let completedDue = recurringTask?.due?.datetime || recurringTask?.due?.date;
    if (!recurringTaskId || !completedDue) throw new Error("Recurring Todoist projection did not expose its ID and due");

    const initialRecurringMapping = await poll(
      `${profile} recurring provider-native correlation creation`,
      timeoutMs,
      async () => {
        const [event, mapping] = await Promise.all([
          calendar.getEvent(recurringEventId), providerMapping(todoist, config.todoistProjectId, recurringEventId, recurringTaskId),
        ]);
        return { event, mapping };
      },
      ({ event, mapping }) => calendarOwnedRecurrenceCorrelationMatches({
        event, mapping, profile, calendarId: config.calendarId, masterEventId: recurringEventId,
      }) && mapping.taskId === recurringTaskId
        && !event.extendedProperties.shared.syncSource && !event.extendedProperties.shared.syncRecurrenceOwner,
    );
    log("recurring_provider_correlation_verified", { profile });

    const exceptionTitle = `[E2E ${token}] Calendar moved occurrence`;
    const calendarSeriesTitle = `[E2E ${token}] Calendar series rename`;
    const todoistSeriesTitle = `[E2E ${token}] Todoist series rename`;
    const instanceInventory = await poll(
      `${profile} recurring instance inventory`, timeoutMs,
      () => calendar.listInstancesInWindow(recurringEventId,
        new Date(recurringStart.getTime() - 24 * 60 * 60 * 1000).toISOString(),
        new Date(recurringStart.getTime() + 10 * 24 * 60 * 60 * 1000).toISOString()),
      (items) => items.filter((item) => item.recurringEventId === recurringEventId
        && item.originalStartTime && item.status !== "cancelled").length >= 5,
    );
    const orderedInstances = instanceInventory
      .filter((item) => item.recurringEventId === recurringEventId && item.originalStartTime)
      .sort((left, right) => Date.parse(left.originalStartTime.dateTime || left.originalStartTime.date || "")
        - Date.parse(right.originalStartTime.dateTime || right.originalStartTime.date || ""));
    const currentInstance = orderedInstances.find((item) =>
      timestampsMatch(item.start?.dateTime || item.start?.date, completedDue));
    if (!currentInstance || currentInstance.status === "cancelled") {
      throw new Error("Calendar recurrence did not expose its exactly mapped current instance");
    }
    const currentForMove = await calendar.getEvent(currentInstance.id);
    const currentOriginalStart = currentForMove.originalStartTime?.dateTime || currentForMove.originalStartTime?.date;
    const currentOriginalEffectiveStart = currentForMove.start?.dateTime || currentForMove.start?.date;
    const currentOriginalEnd = currentForMove.end?.dateTime || currentForMove.end?.date;
    const currentDurationMs = Date.parse(currentOriginalEnd || "") - Date.parse(currentOriginalEffectiveStart || "");
    if (!currentOriginalStart || !currentOriginalEffectiveStart?.includes("T")
      || !timestampsMatch(completedDue, currentOriginalEffectiveStart)
      || !Number.isFinite(currentDurationMs) || currentDurationMs <= 0) {
      throw new Error("Calendar current-occurrence move acceptance requires valid timed instance boundaries");
    }
    const currentMasterRule = (await calendar.getEvent(recurringEventId)).recurrence;
    const movedCalendarCurrentStart = new Date(Date.parse(currentOriginalEffectiveStart) + 30 * 60 * 1000);
    const movedCalendarCurrentEnd = new Date(movedCalendarCurrentStart.getTime() + currentDurationMs);
    await calendar.upsertEvent({
      ...currentForMove,
      start: { dateTime: movedCalendarCurrentStart.toISOString(), timeZone: calendarTimeZone },
      end: { dateTime: movedCalendarCurrentEnd.toISOString(), timeZone: calendarTimeZone },
    }, currentForMove.id);
    const movedCalendarCurrent = await poll(
      `${profile} moving the current Calendar occurrence updates only Todoist due`, timeoutMs,
      async () => {
        const [task, instance, master, mapping] = await Promise.all([
          todoist.getTask(recurringTaskId),
          calendar.getEvent(currentForMove.id),
          calendar.getEvent(recurringEventId),
          providerMapping(todoist, config.todoistProjectId, recurringEventId, recurringTaskId),
        ]);
        return { task, instance, master, mapping };
      },
      ({ task, instance, master, mapping }) => task.id === recurringTaskId && task.due?.is_recurring
        && timestampsMatch(task.due?.datetime || task.due?.date, movedCalendarCurrentStart.toISOString())
        && timestampsMatch(instance.start?.dateTime, movedCalendarCurrentStart.toISOString())
        && (instance.originalStartTime?.dateTime || instance.originalStartTime?.date) === currentOriginalStart
        && JSON.stringify(master.recurrence) === JSON.stringify(currentMasterRule)
        && mapping?.taskId === recurringTaskId && mapping.eventId === recurringEventId,
    );
    await calendar.upsertEvent({
      ...movedCalendarCurrent.instance,
      start: { dateTime: currentOriginalEffectiveStart, timeZone: calendarTimeZone },
      end: { dateTime: currentOriginalEnd, timeZone: calendarTimeZone },
    }, currentForMove.id);
    const restoredCalendarCurrent = await poll(
      `${profile} restoring the current Calendar occurrence after move acceptance`, timeoutMs,
      async () => {
        const [task, instance, master, mapping] = await Promise.all([
          todoist.getTask(recurringTaskId), calendar.getEvent(currentForMove.id),
          calendar.getEvent(recurringEventId),
          providerMapping(todoist, config.todoistProjectId, recurringEventId, recurringTaskId),
        ]);
        return { task, instance, master, mapping };
      },
      ({ task, instance, master, mapping }) => task.id === recurringTaskId && task.due?.is_recurring
        && timestampsMatch(task.due?.datetime || task.due?.date, currentOriginalEffectiveStart)
        && timestampsMatch(instance.start?.dateTime, currentOriginalEffectiveStart)
        && (instance.originalStartTime?.dateTime || instance.originalStartTime?.date) === currentOriginalStart
        && JSON.stringify(master.recurrence) === JSON.stringify(currentMasterRule)
        && mapping?.taskId === recurringTaskId && mapping.eventId === recurringEventId,
    );
    // Provider callbacks can deliver a delayed restoration after readbacks
    // converge. Let the complete callback chain settle before issuing the next
    // Todoist edit.
    await sleep(180_000);
    const settledCalendarCurrent = await poll(
      `${profile} current Calendar occurrence restoration settles`, timeoutMs,
      async () => {
        const [task, instance, master, mapping] = await Promise.all([
          todoist.getTask(recurringTaskId), calendar.getEvent(currentForMove.id),
          calendar.getEvent(recurringEventId),
          providerMapping(todoist, config.todoistProjectId, recurringEventId, recurringTaskId),
        ]);
        return { task, instance, master, mapping };
      },
      ({ task, instance, master, mapping }) => task.id === recurringTaskId && task.due?.is_recurring
        && timestampsMatch(task.due?.datetime || task.due?.date, currentOriginalEffectiveStart)
        && timestampsMatch(instance.start?.dateTime, currentOriginalEffectiveStart)
        && (instance.originalStartTime?.dateTime || instance.originalStartTime?.date) === currentOriginalStart
        && JSON.stringify(master.recurrence) === JSON.stringify(currentMasterRule)
        && mapping?.taskId === recurringTaskId && mapping.eventId === recurringEventId,
    );
    completedDue = settledCalendarCurrent.task.due?.datetime || settledCalendarCurrent.task.due?.date;
    if (!completedDue) throw new Error("Restored Calendar current occurrence lost the Todoist due date");
    log("calendar_current_occurrence_reschedule_verified", {
      profile, taskIdPreserved: true, originalStartPreserved: true, recurrenceRulePreserved: true,
    });
    log("current_occurrence_edit_verified", { profile, taskIdPreserved: true, recurrencePreserved: true });
    const [movedInstance, cancelledInstance, followingInstance] = orderedInstances
      .filter((item) => item.id !== currentInstance.id && item.status !== "cancelled");
    if (!movedInstance || !cancelledInstance || !followingInstance) {
      throw new Error("Calendar recurrence did not expose enough future instances for exception acceptance");
    }
    const originalMovedStart = movedInstance.start?.dateTime || movedInstance.start?.date;
    const originalMovedEnd = movedInstance.end?.dateTime || movedInstance.end?.date;
    const durationMs = Date.parse(originalMovedEnd || "") - Date.parse(originalMovedStart || "");
    if (!originalMovedStart || !Number.isFinite(durationMs) || durationMs <= 0 || !originalMovedStart.includes("T")) {
      throw new Error("Calendar daily acceptance requires valid timed instance boundaries");
    }
    const movedStart = new Date(Date.parse(originalMovedStart) + 26 * 60 * 60 * 1000);
    const movedEnd = new Date(movedStart.getTime() + durationMs);
    await calendar.upsertEvent({
      ...movedInstance,
      summary: exceptionTitle,
      description: "Disposable moved Calendar occurrence for production acceptance.",
      start: { dateTime: movedStart.toISOString(), timeZone: calendarTimeZone },
      end: { dateTime: movedEnd.toISOString(), timeZone: calendarTimeZone },
    }, movedInstance.id);
    await calendar.deleteEvent(cancelledInstance.id);
    await poll(
      `${profile} future Calendar exception readback`, timeoutMs,
      async () => {
        const [moved, currentTask] = await Promise.all([
          calendar.getEvent(movedInstance.id), todoist.getTask(recurringTaskId),
        ]);
        let cancelled;
        try { cancelled = await calendar.getEvent(cancelledInstance.id); }
        catch (error) { if (providerNotFound(error)) cancelled = { status: "cancelled" }; else throw error; }
        return { moved, cancelled, currentTask };
      },
      ({ moved, cancelled, currentTask }) => moved.summary === exceptionTitle
        && timestampsMatch(moved.start?.dateTime, movedStart.toISOString())
        && cancelled.status === "cancelled" && currentTask.id === recurringTaskId
        && sameProviderInstant(currentTask.due?.datetime || currentTask.due?.date, completedDue)
        && currentTask.due?.is_recurring,
    );
    log("future_calendar_exceptions_verified", { profile, moved: true, cancelled: true, currentTaskUnchanged: true });

    // Description-only acceptance. Use the same disposable series and two
    // different exceptions: one with an explicit description override, and
    // one moved in time only (omit description from the PATCH entirely).
    const inheritedCandidate = orderedInstances.find(item => item.status !== "cancelled"
      && ![currentInstance.id, movedInstance.id, cancelledInstance.id, followingInstance.id].includes(item.id)
      && item.originalStartTime?.dateTime
      && Date.parse(item.originalStartTime.dateTime) > Date.parse(followingInstance.originalStartTime?.dateTime || ""));
    if (!inheritedCandidate) throw new Error("series_edit_description_inherited_fixture_missing");
    const inheritedBefore = await calendar.getEvent(inheritedCandidate.id);
    const inheritedOriginal = inheritedBefore.originalStartTime?.dateTime;
    const inheritedStart = inheritedBefore.start?.dateTime;
    const inheritedEnd = inheritedBefore.end?.dateTime;
    if (!inheritedBefore.etag || !inheritedOriginal || !inheritedStart || !inheritedEnd
      || Date.parse(inheritedEnd) <= Date.parse(inheritedStart)) {
      throw new Error("series_edit_description_inherited_fixture_invalid");
    }
    const inheritedMovedStart = new Date(Date.parse(inheritedStart) + 2 * 60 * 60 * 1000).toISOString();
    const inheritedMovedEnd = new Date(Date.parse(inheritedEnd) + 2 * 60 * 60 * 1000).toISOString();
    await calendar.upsertEventIfUnchanged({
      id: inheritedBefore.id,
      start: { dateTime: inheritedMovedStart, timeZone: calendarTimeZone },
      end: { dateTime: inheritedMovedEnd, timeZone: calendarTimeZone },
    }, inheritedBefore.id, inheritedBefore.etag);
    const [descriptionMaster, descriptionTask, customBefore, dateOnlyBefore, normalBefore] = await Promise.all([
      calendar.getEvent(recurringEventId), todoist.getTask(recurringTaskId),
      calendar.getEvent(movedInstance.id), calendar.getEvent(inheritedBefore.id),
      calendar.getEvent(followingInstance.id),
    ]);
    if (customBefore.description !== "Disposable moved Calendar occurrence for production acceptance."
      || dateOnlyBefore.description !== descriptionMaster.description
      || normalBefore.description !== descriptionMaster.description
      || !timestampsMatch(dateOnlyBefore.start?.dateTime, inheritedMovedStart)
      || !timestampsMatch(dateOnlyBefore.end?.dateTime, inheritedMovedEnd)
      || dateOnlyBefore.originalStartTime?.dateTime !== inheritedOriginal
      || descriptionTask.description !== descriptionMaster.description
      || !descriptionTask.due?.is_recurring) {
      throw new Error("series_edit_description_fixture_readback_failed");
    }
    const newSeriesDescription = "Disposable series description updated in Todoist.\n\nSecond paragraph.";
    const descriptionWrite = await todoist.updateTaskMetadata(recurringTaskId, {
      content: descriptionTask.content, description: newSeriesDescription,
    });
    const descriptionDue = descriptionTask.due.datetime || descriptionTask.due.date;
    if (descriptionWrite.id !== recurringTaskId || descriptionWrite.description !== newSeriesDescription
      || descriptionWrite.content !== descriptionTask.content || !descriptionWrite.due?.is_recurring
      || descriptionWrite.due.string !== descriptionTask.due.string
      || !sameProviderInstant(descriptionWrite.due.datetime || descriptionWrite.due.date, descriptionDue)) {
      throw new Error("series_edit_description_todoist_write_readback_failed");
    }
    let descriptionChecks;
    try {
      await poll(`${profile} Todoist description propagation and Calendar exception preservation`, timeoutMs,
        async () => {
          const [master, task, mapping, custom, inherited, normal] = await Promise.all([
            calendar.getEvent(recurringEventId), todoist.getTask(recurringTaskId),
            providerMapping(todoist, config.todoistProjectId, recurringEventId, recurringTaskId),
            calendar.getEvent(movedInstance.id), calendar.getEvent(inheritedBefore.id),
            calendar.getEvent(followingInstance.id),
          ]);
          return { master, task, mapping, custom, inherited, normal };
        },
        ({ master, task, mapping, custom, inherited, normal }) => {
          const instanceUnchanged = (before, after) => after.id === before.id
            && after.recurringEventId === recurringEventId && after.status === before.status
            && after.originalStartTime?.dateTime === before.originalStartTime?.dateTime
            && timestampsMatch(after.start?.dateTime, before.start?.dateTime)
            && timestampsMatch(after.end?.dateTime, before.end?.dateTime);
          descriptionChecks = {
            master_description: master.description === newSeriesDescription,
            master_title: master.summary === descriptionMaster.summary,
            master_schedule: JSON.stringify(master.recurrence) === JSON.stringify(descriptionMaster.recurrence)
              && timestampsMatch(master.start?.dateTime, descriptionMaster.start?.dateTime)
              && timestampsMatch(master.end?.dateTime, descriptionMaster.end?.dateTime),
            normal_description: normal.description === newSeriesDescription,
            inherited_exception_description: inherited.description === newSeriesDescription,
            custom_exception_description: custom.description === customBefore.description,
            normal_schedule: instanceUnchanged(normalBefore, normal),
            inherited_exception_schedule: instanceUnchanged(dateOnlyBefore, inherited),
            custom_exception_schedule: instanceUnchanged(customBefore, custom),
            task_identity: task.id === recurringTaskId && task.content === descriptionTask.content,
            task_description: task.description === newSeriesDescription,
            task_due_and_rule: Boolean(task.due?.is_recurring)
              && task.due?.string === descriptionTask.due.string
              && sameProviderInstant(task.due?.datetime || task.due?.date, descriptionDue),
            mapping_description: mapping?.taskId === recurringTaskId
              && mapping?.masterEventId === recurringEventId && mirroredMetadataBaseline(mapping || {})?.description === mirroredMetadataHash("description",newSeriesDescription) && mapping?.syncedDescription === undefined,
          };
          return Object.values(descriptionChecks).every(Boolean);
        },
      );
    } catch (error) {
      if (error instanceof AcceptanceTimeoutError && descriptionChecks) {
        throw new Error(`series_edit_description_propagation_failed:${Object.entries(descriptionChecks)
          .map(([name, passed]) => `${name}=${passed}`).join(",")}`);
      }
      throw error;
    }
    log("todoist_series_description_verified", {
      profile, inheritedExceptionUpdated: true, customExceptionPreserved: true,
      movedDatesPreserved: true, recurrencePreserved: true,
    });

    let recurringMaster;
    try {
      recurringMaster = await calendar.getEvent(recurringEventId);
    } catch (error) {
      const failure = safeProviderFailure(error);
      log("calendar_series_master_read_failed", { profile, failure });
      throw new Error(`series_edit_calendar_master_read_failed:${failure}`);
    }
    try {
      await calendar.upsertEvent({ ...recurringMaster, summary: calendarSeriesTitle }, recurringEventId);
    } catch (error) {
      const failure = safeProviderFailure(error);
      log("calendar_series_metadata_write_failed", { profile, failure });
      throw new Error(`series_edit_calendar_metadata_write_failed:${failure}`);
    }
    let calendarSeriesPropagationState;
    let calendarSeriesEdit;
    try {
      calendarSeriesEdit = await poll(
        `${profile} Calendar series metadata propagation`, timeoutMs,
        async () => {
          const [task, mapping] = await Promise.all([
            todoist.getTask(recurringTaskId),
            providerMapping(todoist, config.todoistProjectId, recurringEventId, recurringTaskId),
          ]);
          return { task, mapping };
        },
        ({ task, mapping }) => {
          calendarSeriesPropagationState = {
            task_title: task.content === calendarSeriesTitle,
            task_recurring: Boolean(task.due?.is_recurring),
            task_due_preserved: sameProviderInstant(task.due?.datetime || task.due?.date, completedDue),
            mapping_title: mirroredMetadataBaseline(mapping || {})?.title === mirroredMetadataHash("title", calendarSeriesTitle)
              && mapping?.syncedTitle === undefined,
          };
          return Object.values(calendarSeriesPropagationState).every(Boolean);
        },
      );
    } catch (error) {
      if (error instanceof AcceptanceTimeoutError && calendarSeriesPropagationState) {
        throw new Error(`calendar_series_metadata_propagation_failed:${Object.entries(calendarSeriesPropagationState)
          .map(([name, passed]) => `${name}=${passed}`).join(",")}`);
      }
      throw error;
    }
    const writtenSeriesTask = await todoist.updateTaskMetadata(recurringTaskId, {
      content: todoistSeriesTitle,
      description: calendarSeriesEdit.task.description || "",
    });
    const todoistWriteReadback = {
      task_title: writtenSeriesTask.content === todoistSeriesTitle,
      task_recurring: Boolean(writtenSeriesTask.due?.is_recurring),
      task_due_preserved: sameProviderInstant(
        writtenSeriesTask.due?.datetime || writtenSeriesTask.due?.date, completedDue,
      ),
    };
    log("todoist_series_metadata_write_readback", { profile, ...todoistWriteReadback });
    if (Object.values(todoistWriteReadback).some((passed) => !passed)) {
      throw new Error(`series_edit_todoist_write_failed:${Object.entries(todoistWriteReadback)
        .map(([name, passed]) => `${name}=${passed}`).join(",")}`);
    }
    let todoistSeriesPropagationState;
    let todoistSeriesEdit;
    try {
      todoistSeriesEdit = await poll(
        `${profile} Todoist series metadata propagation`, timeoutMs,
        async () => {
          const [master, mapping, task] = await Promise.all([
            calendar.getEvent(recurringEventId),
            providerMapping(todoist, config.todoistProjectId, recurringEventId, recurringTaskId),
            todoist.getTask(recurringTaskId),
          ]);
          return { master, mapping, task };
        },
        ({ master, mapping, task }) => {
          todoistSeriesPropagationState = {
            task_title: task.content === todoistSeriesTitle,
            task_recurring: Boolean(task.due?.is_recurring),
            task_due_preserved: sameProviderInstant(task.due?.datetime || task.due?.date, completedDue),
            master_title: master.summary === todoistSeriesTitle,
            master_recurrence: Boolean(master.recurrence?.length),
            mapping_title: mirroredMetadataBaseline(mapping || {})?.title === mirroredMetadataHash("title",todoistSeriesTitle) && mapping?.syncedTitle === undefined,
          };
          return todoistSeriesPropagationState.task_title && todoistSeriesPropagationState.task_recurring
            && todoistSeriesPropagationState.task_due_preserved && todoistSeriesPropagationState.master_title
            && todoistSeriesPropagationState.master_recurrence && todoistSeriesPropagationState.mapping_title;
        },
      );
    } catch (error) {
      if (error instanceof AcceptanceTimeoutError && todoistSeriesPropagationState) {
        log("todoist_series_metadata_webhook_wait_expired", { profile, reconciliationFallback: true });
        await reconcileAfterProviderEdit(profile, timeoutMs, "production-e2e-series-metadata");
        todoistSeriesEdit = await poll(
          `${profile} Todoist series metadata propagation after reconciliation`, timeoutMs,
          async () => {
            const [master, mapping, task] = await Promise.all([
              calendar.getEvent(recurringEventId),
              providerMapping(todoist, config.todoistProjectId, recurringEventId, recurringTaskId),
              todoist.getTask(recurringTaskId),
            ]);
            return { master, mapping, task };
          },
          ({ master, mapping, task }) => task.content === todoistSeriesTitle && task.due?.is_recurring
            && sameProviderInstant(task.due?.datetime || task.due?.date, completedDue)
            && master.summary === todoistSeriesTitle && Boolean(master.recurrence?.length)
            && mirroredMetadataBaseline(mapping || {})?.title === mirroredMetadataHash("title", todoistSeriesTitle)
            && mapping?.syncedTitle === undefined,
        );
        log("todoist_series_metadata_reconciled", { profile, taskIdPreserved: true, masterIdPreserved: true });
      } else {
        throw error;
      }
    }
    const renamedException = await calendar.getEvent(movedInstance.id);
    const seriesEditTask = await todoist.getTask(recurringTaskId);
    const failedSeriesEditInvariants = [
      // Google Calendar propagates a recurring-master title edit to exception
      // instances, even when they had a different summary before the edit.
      renamedException.summary !== todoistSeriesTitle && "exception_series_title",
      !timestampsMatch(renamedException.start?.dateTime, movedStart.toISOString()) && "moved_exception_start",
      !sameProviderInstant(seriesEditTask.due?.datetime || seriesEditTask.due?.date, completedDue) && "task_due",
      !seriesEditTask.due?.is_recurring && "task_is_recurring",
      todoistSeriesEdit.master.extendedProperties?.shared?.taskId !== recurringTaskId && "master_task_link",
    ].filter(Boolean);
    if (failedSeriesEditInvariants.length) {
      throw new Error(`series_edit_invariants_failed:${failedSeriesEditInvariants.join(",")}`);
    }
    log("bidirectional_series_edits_verified", {
      profile, calendarToTodoist: true, todoistToCalendar: true,
      exceptionReschedulePreserved: true, exceptionTitleTracksSeries: true,
    });

    const currentTaskBeforeReschedule = await todoist.getTask(recurringTaskId);
    const recurrenceMappingBeforeReschedule = await providerMapping(
      todoist, config.todoistProjectId, recurringEventId, recurringTaskId,
    );
    if (recurrenceMappingBeforeReschedule?.taskId !== recurringTaskId || !currentTaskBeforeReschedule.due?.is_recurring
      || !currentTaskBeforeReschedule.due.string) {
      throw new Error("Todoist recurrence did not expose its exact active occurrence before reschedule acceptance");
    }
    const rescheduleDue = currentTaskBeforeReschedule.due.datetime || currentTaskBeforeReschedule.due.date;
    const rescheduleInventory = await calendar.listInstancesInWindow(recurringEventId,
      new Date(Date.parse(rescheduleDue) - 24 * 60 * 60 * 1000).toISOString(),
      new Date(Date.parse(rescheduleDue) + 24 * 60 * 60 * 1000).toISOString());
    const currentOccurrence = rescheduleInventory.find(item => item.recurringEventId === recurringEventId
      && item.status !== "cancelled" && timestampsMatch(item.start?.dateTime || item.start?.date, rescheduleDue));
    if (!currentOccurrence) throw new Error("Todoist current due did not resolve to one live Calendar occurrence");
    const immutableOriginalStart = currentOccurrence.originalStartTime?.dateTime
      || currentOccurrence.originalStartTime?.date;
    const masterRuleBeforeReschedule = (await calendar.getEvent(recurringEventId)).recurrence;
    const currentDueBeforeReschedule = currentTaskBeforeReschedule.due.datetime || currentTaskBeforeReschedule.due.date;
    if (!immutableOriginalStart || !currentDueBeforeReschedule?.includes("T")) {
      throw new Error("Todoist current-occurrence reschedule acceptance requires a timed mapped instance");
    }
    const movedCurrentDue = new Date(Date.parse(currentDueBeforeReschedule) + 30 * 60 * 1000).toISOString();
    const todoistRescheduleWriteback = await todoist.updateRecurringOccurrence(currentTaskBeforeReschedule, {
      content: currentTaskBeforeReschedule.content,
      description: currentTaskBeforeReschedule.description || "",
      due: {
        datetime: movedCurrentDue,
        string: currentTaskBeforeReschedule.due.string,
        ...(currentTaskBeforeReschedule.due.timezone ? { timezone: currentTaskBeforeReschedule.due.timezone } : {}),
      },
    });
    const todoistRescheduleWriteReadback = {
      task_id: todoistRescheduleWriteback.id === recurringTaskId,
      task_recurring: Boolean(todoistRescheduleWriteback.due?.is_recurring),
      task_due: todoistRescheduleWriteback.due?.is_recurring
        && timestampsMatch(todoistRescheduleWriteback.due.datetime || todoistRescheduleWriteback.due.date, movedCurrentDue),
    };
    log("todoist_current_occurrence_reschedule_write_readback", {
      profile, ...todoistRescheduleWriteReadback,
    });
    if (Object.values(todoistRescheduleWriteReadback).some((passed) => !passed)) {
      throw new Error(`series_edit_todoist_reschedule_write_failed:${Object.entries(todoistRescheduleWriteReadback)
        .map(([name, passed]) => `${name}=${passed}`).join(",")}`);
    }
    let todoistRescheduleState;
    try {
      await poll(
        `${profile} Todoist current occurrence reschedule patches only the mapped Calendar instance`, timeoutMs,
        async () => {
          const [task, instance, master, mapping] = await Promise.all([
            todoist.getTask(recurringTaskId),
            calendar.getEvent(currentOccurrence.id),
            calendar.getEvent(recurringEventId),
            providerMapping(todoist, config.todoistProjectId, recurringEventId, recurringTaskId),
          ]);
          return { task, instance, master, mapping };
        },
        ({ task, instance, master, mapping }) => {
          todoistRescheduleState = {
            task_due: task.due?.is_recurring
              && timestampsMatch(task.due.datetime || task.due.date, movedCurrentDue),
            instance_start: timestampsMatch(instance.start?.dateTime, movedCurrentDue),
            original_start_preserved: (instance.originalStartTime?.dateTime || instance.originalStartTime?.date)
              === immutableOriginalStart,
            master_recurrence_preserved: JSON.stringify(master.recurrence) === JSON.stringify(masterRuleBeforeReschedule),
            stable_mapping_preserved: mapping?.taskId === recurringTaskId && mapping.eventId === recurringEventId,
          };
          return Object.values(todoistRescheduleState).every(Boolean);
        },
      );
    } catch (error) {
      if (error instanceof AcceptanceTimeoutError && todoistRescheduleState) {
        throw new Error(`series_edit_todoist_reschedule_failed:${Object.entries(todoistRescheduleState)
          .map(([name, passed]) => `${name}=${passed}`).join(",")}`);
      }
      throw error;
    }
    const movedCurrentTask = await todoist.getTask(recurringTaskId);
    await todoist.updateRecurringOccurrence(movedCurrentTask, {
      content: movedCurrentTask.content,
      description: movedCurrentTask.description || "",
      due: {
        datetime: currentDueBeforeReschedule,
        string: movedCurrentTask.due.string,
        ...(movedCurrentTask.due.timezone ? { timezone: movedCurrentTask.due.timezone } : {}),
      },
    });
    let todoistCurrentRestoreState;
    let restoredTodoistCurrent;
    try {
      restoredTodoistCurrent = await poll(
        `${profile} Todoist current occurrence due restoration`, timeoutMs,
        async () => {
          const [task, instance, master] = await Promise.all([
            todoist.getTask(recurringTaskId),
            calendar.getEvent(currentOccurrence.id),
            calendar.getEvent(recurringEventId),
          ]);
          return { task, instance, master };
        },
        ({ task, instance, master }) => {
          todoistCurrentRestoreState = {
            task_recurring: Boolean(task.due?.is_recurring),
            task_due: Boolean(task.due?.is_recurring
              && timestampsMatch(task.due.datetime || task.due.date, currentDueBeforeReschedule)),
            calendar_instance_due: timestampsMatch(instance.start?.dateTime, currentDueBeforeReschedule),
            original_start_preserved: (instance.originalStartTime?.dateTime || instance.originalStartTime?.date)
              === immutableOriginalStart,
            master_recurrence_preserved: JSON.stringify(master.recurrence) === JSON.stringify(masterRuleBeforeReschedule),
          };
          return Object.values(todoistCurrentRestoreState).every(Boolean);
        },
      );
    } catch (error) {
      if (error instanceof AcceptanceTimeoutError && todoistCurrentRestoreState) {
        throw new Error(`series_edit_todoist_due_restoration_failed:${Object.entries(todoistCurrentRestoreState)
          .map(([name, passed]) => `${name}=${passed}`).join(",")}`);
      }
      throw error;
    }
    log("todoist_current_occurrence_reschedule_verified", {
      profile, instanceOnly: true, originalStartPreserved: true, recurrenceRulePreserved: true,
    });

    const activeMapping = await providerMapping(todoist, config.todoistProjectId, recurringEventId, recurringTaskId);
    if (activeMapping?.taskId !== recurringTaskId) throw new Error("Calendar recurrence lost stable task/master mapping before deletion acceptance");
    const preDeletionInstances = await calendar.listInstancesInWindow(recurringEventId,
      new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
      new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString());
    const taskBeforeDeletion = await todoist.getTask(recurringTaskId);
    const dueBeforeDeletion = taskBeforeDeletion.due?.datetime || taskBeforeDeletion.due?.date;
    const activeBeforeDeletion = preDeletionInstances.find((item) => item.recurringEventId === recurringEventId
      && item.status !== "cancelled" && timestampsMatch(item.start?.dateTime || item.start?.date, dueBeforeDeletion));
    const activeOriginalStart = activeBeforeDeletion?.originalStartTime?.dateTime
      || activeBeforeDeletion?.originalStartTime?.date;
    const nextAfterDeletion = preDeletionInstances
      .filter((item) => item.recurringEventId === recurringEventId && item.status !== "cancelled"
        && item.id !== activeBeforeDeletion?.id && item.originalStartTime)
      .filter((item) => {
        const original = item.originalStartTime.dateTime || item.originalStartTime.date;
        return Boolean(activeOriginalStart && original && Date.parse(original) > Date.parse(activeOriginalStart));
      })
      .sort((left, right) => Date.parse(left.originalStartTime.dateTime || left.originalStartTime.date || "")
        - Date.parse(right.originalStartTime.dateTime || right.originalStartTime.date || ""))[0];
    if (!activeBeforeDeletion || activeBeforeDeletion.status === "cancelled" || !nextAfterDeletion) {
      throw new Error("Calendar recurrence did not expose the active and successor occurrences for deletion acceptance");
    }
    if (!dueBeforeDeletion) throw new Error("Recurring Todoist task has no due before Calendar occurrence deletion");
    await deleteCurrentOccurrenceWithRetry({
      calendar, todoist, taskId: recurringTaskId, event: activeBeforeDeletion,
      expectedDue: dueBeforeDeletion,
      getMapping: () => providerMapping(todoist, config.todoistProjectId, recurringEventId, recurringTaskId),
      onPreconditionRetry: attempt => log("calendar_occurrence_delete_precondition_retry", { profile, attempt }),
    });
    const successorStart = nextAfterDeletion.start?.dateTime || nextAfterDeletion.start?.date;
    const afterActiveDeletion = await poll(
      `${profile} current Calendar occurrence deletion advances the mapped task`, timeoutMs,
      async () => {
        const [task, mapping] = await Promise.all([
          todoist.getTask(recurringTaskId),
          providerMapping(todoist, config.todoistProjectId, recurringEventId, recurringTaskId),
        ]);
        return { task, mapping };
      },
      ({ task, mapping }) => task.id === recurringTaskId && task.due?.is_recurring
        && (task.due?.datetime || task.due?.date) !== dueBeforeDeletion
        && mapping?.taskId === recurringTaskId && mapping.eventId === recurringEventId
        && timestampsMatch(task.due?.datetime || task.due?.date, successorStart),
    );
    if (!successorStart || !(successorStart.includes("T")
      ? timestampsMatch(afterActiveDeletion.task.due?.datetime || afterActiveDeletion.task.due?.date || "", successorStart)
      : (afterActiveDeletion.task.due?.datetime || afterActiveDeletion.task.due?.date) === successorStart)) {
      throw new Error("Deleting the active Calendar occurrence did not advance Todoist to the verified successor");
    }

    // Todoist completion is local. Its native recurring due may advance, but
    // that action alone must not edit Calendar history, exceptions, or the
    // recurring master. Completion/uncompletion webhook subscriptions remain
    // disabled; the normal reconciliation acceptance runs after this journey.
    const completionTask = afterActiveDeletion.task;
    const completionDue = completionTask.due?.datetime || completionTask.due?.date;
    const [completionMasterBefore, completionMappingSnapshotBefore, completionInstancesBefore] = await Promise.all([
      calendar.getEvent(recurringEventId),
      readProjectMappingSnapshot(todoist, config.todoistProjectId, recurringEventId, recurringTaskId),
      calendar.listInstancesInWindow(recurringEventId,
        new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
        new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString()),
    ]);
    if (completionMappingSnapshotBefore.error) throw completionMappingSnapshotBefore.error;
    const completionMappingBefore = completionMappingSnapshotBefore.mapping;
    const completionSharedBefore = structuredClone(completionMasterBefore.extendedProperties?.shared || {});
    const completionCommentBefore = completionMappingSnapshotBefore.comment;
    acceptanceCheckpoint(profile, "todoist_native_completion_command");
    const completionResult = await todoist.completeTask(recurringTaskId, completionDue);
    log("todoist_native_completion_command_result", {
      profile,
      result: ["completed", "already_completed", "stale"].includes(completionResult)
        ? completionResult : "other",
    });
    if (!["completed", "already_completed"].includes(completionResult)) {
      throw new Error(`Todoist native recurrence completion was not accepted: ${completionResult}`);
    }
    const completedTask = await poll(
      `${profile} Todoist native recurrence progresses without Calendar mutation`, timeoutMs,
      () => todoist.getTask(recurringTaskId),
      task => task.id === recurringTaskId && task.due?.is_recurring
        && (task.due?.datetime || task.due?.date) !== completionDue,
    );
    acceptanceCheckpoint(profile, "todoist_native_completion_calendar_schedule_readback");
    const [completionMasterAfter, completionInstancesAfter] = await Promise.all([
      calendar.getEvent(recurringEventId),
      calendar.listInstancesInWindow(recurringEventId,
        new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
        new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString()),
    ]);
    acceptanceCheckpoint(profile, "todoist_native_completion_correlation_readback");
    const completionMappingSnapshotAfter = await readProjectMappingSnapshot(
      todoist, config.todoistProjectId, recurringEventId, recurringTaskId,
    );
    if (completionMappingSnapshotAfter.error) throw completionMappingSnapshotAfter.error;
    const completionMappingAfter = completionMappingSnapshotAfter.mapping;
    const completionCommentAfter = completionMappingSnapshotAfter.comment;
    if (calendarSchedule(completionMasterAfter, completionInstancesAfter)
      !== calendarSchedule(completionMasterBefore, completionInstancesBefore)) {
      throw new Error("Todoist completion changed the Calendar recurring schedule or occurrence history");
    }
    if (JSON.stringify(completionMasterAfter.extendedProperties?.shared || {}) !== JSON.stringify(completionSharedBefore)
      || JSON.stringify(completionMappingAfter) !== JSON.stringify(completionMappingBefore)
      || JSON.stringify(completionCommentAfter?.content) !== JSON.stringify(completionCommentBefore?.content)) {
      throw new Error("Todoist completion changed provider correlation or the mapping comment");
    }
    log("todoist_native_completion_local_verified", {
      profile, taskIdPreserved: completedTask.id === recurringTaskId,
      dueAdvanced: (completedTask.due?.datetime || completedTask.due?.date) !== completionDue,
      calendarUnchanged: true,
    });

    const secondCompletionDue = completedTask.due?.datetime || completedTask.due?.date;
    acceptanceCheckpoint(profile, "todoist_second_native_completion_command");
    const secondCompletionResult = await todoist.completeTask(recurringTaskId, secondCompletionDue);
    log("todoist_second_native_completion_command_result", {
      profile,
      result: ["completed", "already_completed", "stale"].includes(secondCompletionResult)
        ? secondCompletionResult : "other",
    });
    if (!["completed", "already_completed"].includes(secondCompletionResult)) {
      throw new Error(`Todoist second native recurrence completion was not accepted: ${secondCompletionResult}`);
    }
    const twiceCompletedTask = await poll(
      `${profile} second Todoist native recurrence advancement stays local`, timeoutMs,
      () => todoist.getTask(recurringTaskId),
      task => task.id === recurringTaskId && task.due?.is_recurring
        && (task.due?.datetime || task.due?.date) !== secondCompletionDue,
    );
    acceptanceCheckpoint(profile, "todoist_second_native_completion_calendar_and_correlation_readback");
    const [twiceCompletedMaster, twiceCompletedInstances, twiceCompletedMappingSnapshot] = await Promise.all([
      calendar.getEvent(recurringEventId),
      calendar.listInstancesInWindow(recurringEventId,
        new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
        new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString()),
      readProjectMappingSnapshot(todoist, config.todoistProjectId, recurringEventId, recurringTaskId),
    ]);
    if (twiceCompletedMappingSnapshot.error) throw twiceCompletedMappingSnapshot.error;
    const twiceCompletedMapping = twiceCompletedMappingSnapshot.mapping;
    const twiceCompletedComment = twiceCompletedMappingSnapshot.comment;
    if (calendarSchedule(twiceCompletedMaster, twiceCompletedInstances)
        !== calendarSchedule(completionMasterBefore, completionInstancesBefore)
      || JSON.stringify(twiceCompletedMaster.extendedProperties?.shared || {}) !== JSON.stringify(completionSharedBefore)
      || JSON.stringify(twiceCompletedMapping) !== JSON.stringify(completionMappingBefore)
      || JSON.stringify(twiceCompletedComment?.content) !== JSON.stringify(completionCommentBefore?.content)) {
      throw new Error("Second Todoist completion changed Calendar schedule or provider correlation");
    }
    log("todoist_second_native_completion_local_verified", {
      profile, taskIdPreserved: twiceCompletedTask.id === recurringTaskId,
      dueAdvanced: (twiceCompletedTask.due?.datetime || twiceCompletedTask.due?.date) !== secondCompletionDue,
      calendarUnchanged: true,
    });

    await todoist.reopenTask(recurringTaskId);
    const reopenedRecurringTask = await poll(
      `${profile} uncompleting the latest Todoist recurrence remains local`, timeoutMs,
      () => todoist.getTask(recurringTaskId),
      task => task.id === recurringTaskId && task.due?.is_recurring
        && !task.is_completed && !task.completed_at,
    );
    const [reopenedMaster, reopenedInstances, reopenedMappingSnapshot] = await Promise.all([
      calendar.getEvent(recurringEventId),
      calendar.listInstancesInWindow(recurringEventId,
        new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
        new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString()),
      readProjectMappingSnapshot(todoist, config.todoistProjectId, recurringEventId, recurringTaskId),
    ]);
    if (reopenedMappingSnapshot.error) throw reopenedMappingSnapshot.error;
    const reopenedMapping = reopenedMappingSnapshot.mapping;
    const reopenedComment = reopenedMappingSnapshot.comment;
    if (calendarSchedule(reopenedMaster, reopenedInstances)
        !== calendarSchedule(completionMasterBefore, completionInstancesBefore)
      || JSON.stringify(reopenedMaster.extendedProperties?.shared || {}) !== JSON.stringify(completionSharedBefore)
      || JSON.stringify(reopenedMapping) !== JSON.stringify(completionMappingBefore)
      || JSON.stringify(reopenedComment?.content) !== JSON.stringify(completionCommentBefore?.content)) {
      throw new Error("Todoist uncompletion changed Calendar schedule or provider correlation");
    }
    log("todoist_native_uncompletion_local_verified", {
      profile, taskIdPreserved: reopenedRecurringTask.id === recurringTaskId,
      recurringDuePreserved: reopenedRecurringTask.due?.is_recurring === true,
      calendarUnchanged: true,
    });

    const movedCadenceFixture = {
      cadence: "moved_occurrence_cadence_recovery",
      title: `[E2E ${token}] Four-week moved occurrence cadence`,
      description: `Disposable moved-occurrence cadence fixture ${token}.`,
      taskId: undefined,
      eventId: undefined,
    };
    recurrenceMatrixFixtures.push(movedCadenceFixture);
    await exerciseMovedOccurrenceCadenceRecovery({
      profile, config, calendar, todoist, timeoutMs, fixture: movedCadenceFixture,
    });

    await safeDeleteCalendar(calendar, recurringEventId);
    await poll(
      `${profile} deleting a Calendar recurring master deletes its exact Todoist task and mapping`, timeoutMs,
      () => fixtureStillPresent(calendar, todoist, config.todoistProjectId, recurringEventId, recurringTaskId),
      present => !present,
    );
    log("calendar_series_deletion_verified", { profile, taskId: recurringTaskId, masterId: recurringEventId });

    const todoistSeriesDeletionFixture = {
      cadence: "todoist_series_delete",
      title: `[E2E ${token}] Todoist series deletion`,
      eventId: undefined,
      taskId: undefined,
    };
    seriesDeletionFixtures.push(todoistSeriesDeletionFixture);
    const todoistSeriesDeletionTask = await todoist.upsertTask({
      content: todoistSeriesDeletionFixture.title,
      description: "Disposable recurring series deletion acceptance fixture. Safe to delete.",
      project_id: config.todoistProjectId,
      due: { string: "every week", is_recurring: true },
    });
    todoistSeriesDeletionFixture.taskId = todoistSeriesDeletionTask.id;
    const todoistSeriesDeletionMaster = await poll(
      `${profile} Todoist recurring series creation before deletion`, timeoutMs,
      () => calendar.findByTodoistTaskId(todoistSeriesDeletionTask.id),
      event => Boolean(event?.id && event.recurrence?.length),
    );
    todoistSeriesDeletionFixture.eventId = todoistSeriesDeletionMaster.id;
    await poll(
      `${profile} Todoist recurring series correlation before deletion`, timeoutMs,
      () => providerMapping(todoist, config.todoistProjectId, todoistSeriesDeletionMaster.id, todoistSeriesDeletionTask.id),
      mapping => mapping?.taskId === todoistSeriesDeletionTask.id
        && mapping.masterEventId === todoistSeriesDeletionMaster.id,
    );
    await safeDeleteTodoist(todoist, todoistSeriesDeletionTask.id);
    await poll(
      `${profile} deleting a Todoist recurring task deletes its exact Calendar master and mapping`, timeoutMs,
      () => fixtureStillPresent(calendar, todoist, config.todoistProjectId,
        todoistSeriesDeletionMaster.id, todoistSeriesDeletionTask.id),
      present => !present,
    );
    log("todoist_series_deletion_verified", {
      profile, taskId: todoistSeriesDeletionTask.id, masterId: todoistSeriesDeletionMaster.id,
    });
    log("current_occurrence_deletion_verified", { profile, taskIdPreserved: true, successorMapped: true });

    const nextMatrixDate = predicate => {
      const date = new Date(recurringStart);
      date.setUTCHours(0, 0, 0, 0);
      date.setUTCDate(date.getUTCDate() + 2);
      for (let offset = 0; offset < 370; offset += 1) {
        if (predicate(date)) return date.toISOString().slice(0, 10);
        date.setUTCDate(date.getUTCDate() + 1);
      }
      throw new Error("Unable to find a future recurrence matrix anchor");
    };
    const lastFridayOfMonth = (year, monthIndex) => {
      const date = new Date(Date.UTC(year, monthIndex + 1, 0));
      date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() - 5 + 7) % 7));
      return date.toISOString().slice(0, 10);
    };
    const lastFridayMatrixDates = anchor => {
      const [year, month] = anchor.split("-").map(Number);
      return Array.from({ length: 6 }, (_, offset) => {
        const monthIndex = month - 1 + offset;
        return lastFridayOfMonth(year + Math.floor(monthIndex / 12), monthIndex % 12);
      });
    };
    const annualMonthListStart = nextMatrixDate(date => date.getUTCMonth() === 0 && date.getUTCDate() === 14);
    const lastFridayStart = nextMatrixDate(date => date.getUTCDay() === 5
      && date.getUTCDate() + 7 > new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate());
    const annualMonthListYear = Number(annualMonthListStart.slice(0, 4));
    const recurrenceMatrix = [
      { cadence: "daily", start: nextMatrixDate(() => true), rule: "RRULE:FREQ=DAILY", todoistPhrase: "every day" },
      { cadence: "weekly", start: new Date(recurringStart.getTime() + 3 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10), rule: "RRULE:FREQ=WEEKLY", todoistPhrase: "every week" },
      { cadence: "monthly", start: new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 15)).toISOString().slice(0, 10), rule: "RRULE:FREQ=MONTHLY;BYMONTHDAY=15", todoistPhrase: "every month" },
      { cadence: "monthly_last_friday", start: lastFridayStart, rule: "RRULE:FREQ=MONTHLY;BYDAY=-1FR", todoistPhrase: "every last Friday" },
      { cadence: "yearly", start: new Date(Date.UTC(new Date().getUTCFullYear() + 1, new Date().getUTCMonth(), 15)).toISOString().slice(0, 10), rule: "RRULE:FREQ=YEARLY", todoistPhrase: "every year" },
      { cadence: "annual_month_list", start: annualMonthListStart,
        rule: "RRULE:FREQ=YEARLY;BYMONTHDAY=14;BYMONTH=1,4", todoistPhrase: "every 14 Jan, 14 Apr" },
      { cadence: "finite_annual_month_list", start: annualMonthListStart,
        rule: "RRULE:FREQ=YEARLY;BYMONTHDAY=14;BYMONTH=1,4;COUNT=4",
        todoistPhrase: `every 14 Jan, 14 Apr ending 14 Apr ${annualMonthListYear + 1}` },
      { cadence: "multi_weekday", start: nextMatrixDate(date => [1, 5].includes(date.getUTCDay())), rule: "RRULE:FREQ=WEEKLY;BYDAY=MO,FR", todoistPhrase: "every mon, fri" },
      { cadence: "three_week_multi_weekday", start: nextMatrixDate(date => date.getUTCDay() === 1),
        rule: "RRULE:FREQ=WEEKLY;INTERVAL=3;BYDAY=MO,WE", todoistPhrase: "every 3 weeks on Monday, Wednesday" },
      { cadence: "alternate_weekday", start: nextMatrixDate(date => date.getUTCDay() === 5), rule: "RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=FR", todoistPhrase: "every other Friday" },
      { cadence: "multi_month_day", start: nextMatrixDate(date => [2, 15, 27].includes(date.getUTCDate())), rule: "RRULE:FREQ=MONTHLY;BYMONTHDAY=2,15,27", todoistPhrase: "every 2, 15, 27" },
      { cadence: "monthly_interval", start: new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 15)).toISOString().slice(0, 10), rule: "RRULE:FREQ=MONTHLY;INTERVAL=2" },
      { cadence: "finite_weekly", start: new Date(recurringStart.getTime() + 10 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10), rule: "RRULE:FREQ=WEEKLY;COUNT=4" },
    ];
    for (const spec of recurrenceMatrix) {
      const fixture = {
        cadence: spec.cadence,
        title: `[E2E ${token}] Calendar ${spec.cadence} recurrence`,
        eventId: undefined,
        taskId: undefined,
      };
      recurrenceMatrixFixtures.push(fixture);
      const matrixStart = new Date(`${spec.start}T00:00:00.000Z`);
      const matrixEnd = new Date(matrixStart.getTime() + 24 * 60 * 60 * 1000);
      const master = await calendar.upsertEvent({
        summary: fixture.title,
        description: "Disposable recurrence matrix fixture for production acceptance. Safe to delete.",
        start: { date: spec.start },
        end: { date: matrixEnd.toISOString().slice(0, 10) },
        recurrence: [spec.rule],
      });
      fixture.eventId = master.id;
      if (!fixture.eventId) throw new Error(`Calendar ${spec.cadence} fixture has no master ID`);
      const projected = await poll(
        `${profile} Calendar ${spec.cadence} recurrence becomes one native Todoist task`, timeoutMs,
        () => todoist.listTasks(config.todoistProjectId),
        (tasks) => tasks.filter((candidate) => candidate.content === fixture.title && candidate.due?.is_recurring).length === 1,
      ).then((tasks) => tasks.find((candidate) => candidate.content === fixture.title && candidate.due?.is_recurring));
      fixture.taskId = projected?.id;
      if (!fixture.taskId) throw new Error(`Calendar ${spec.cadence} recurrence did not retain a native Todoist task`);
      await poll(
        `${profile} Calendar ${spec.cadence} recurrence correlation readback`, timeoutMs,
        async () => {
          const [readback, mapping] = await Promise.all([
            calendar.getEvent(fixture.eventId),
            providerMapping(todoist, config.todoistProjectId, fixture.eventId, fixture.taskId),
          ]);
          return { readback, mapping };
        },
        ({ readback, mapping }) => readback.recurrence?.length === 1
          && readback.extendedProperties?.shared?.taskId === fixture.taskId
          && mapping?.taskId === fixture.taskId && mapping.masterEventId === fixture.eventId
          && mapping.seriesId
          && (spec.cadence === "finite_weekly"
            ? calendarRuleMatches(readback, spec.rule) && projected.due?.is_recurring
            : spec.cadence === "finite_annual_month_list"
              ? calendarRuleMatches(readback, spec.rule) && projected.due?.is_recurring
                && calendarRuleMatches(readback, todoistRecurrenceToRrule(projected, {
                  start: projected.due?.date || projected.due?.datetime || "", timeZone: calendarTimeZone,
                }) || "")
                && projected.due.string === `every 14 Jan, 14 Apr starting 14 Jan ${spec.start.slice(0, 4)} and ending 14 Apr ${Number(spec.start.slice(0, 4)) + 1}`
            : recurrenceMatrixMatchesCalendarTask(readback,
              { ...projected, id: fixture.taskId }, spec.rule, calendarTimeZone)),
      );
      if (spec.cadence === "finite_annual_month_list") {
        const year = Number(spec.start.slice(0, 4));
        const expectedDates = [
          `${year}-01-14`, `${year}-04-14`, `${year + 1}-01-14`, `${year + 1}-04-14`,
        ];
        const start = new Date(`${expectedDates[0]}T00:00:00.000Z`);
        const end = new Date(`${expectedDates.at(-1)}T00:00:00.000Z`);
        const instances = await calendar.listInstancesInWindow(
          fixture.eventId,
          new Date(start.getTime() - 24 * 60 * 60 * 1000).toISOString(),
          new Date(end.getTime() + 24 * 60 * 60 * 1000).toISOString(),
        );
        const actualDates = instances.filter(item => item.recurringEventId === fixture.eventId
          && item.status !== "cancelled" && item.originalStartTime)
          .map(item => item.originalStartTime.dateTime || item.originalStartTime.date).sort();
        if (actualDates.length !== expectedDates.length
          || expectedDates.some((date, index) => actualDates[index] !== date)) {
          throw new Error(`Finite annual month-list expected ${expectedDates.length} exact Calendar instances; observed ${actualDates.length}`);
        }
      }
      if (spec.cadence === "monthly_last_friday") {
        const expectedDates = lastFridayMatrixDates(spec.start);
        const anchorMs = Date.parse(`${spec.start}T00:00:00.000Z`);
        const instances = await calendar.listInstancesInWindow(
          fixture.eventId, new Date(anchorMs - 86_400_000).toISOString(),
          new Date(Date.parse(`${expectedDates.at(-1)}T00:00:00.000Z`) + 86_400_000).toISOString(),
        );
        const actualDates = instances.filter(item => item.recurringEventId === fixture.eventId
          && item.status !== "cancelled" && item.originalStartTime?.date)
          .map(item => item.originalStartTime.date).sort();
        if (actualDates.length !== expectedDates.length
          || expectedDates.some((date, index) => actualDates[index] !== date)) {
          throw new Error(`Calendar monthly last-Friday recurrence expected six exact dates; observed ${actualDates.length}`);
        }
      }
      if (["finite_weekly", "finite_annual_month_list"].includes(spec.cadence)) {
        const finiteAnnualDates = spec.cadence === "finite_annual_month_list"
          ? [
            `${annualMonthListYear}-01-14`, `${annualMonthListYear}-04-14`,
            `${annualMonthListYear + 1}-01-14`, `${annualMonthListYear + 1}-04-14`,
          ] : undefined;
        const finiteWindowStart = new Date(finiteAnnualDates
          ? new Date(`${finiteAnnualDates[0]}T00:00:00.000Z`).getTime() - 24 * 60 * 60 * 1000
          : matrixStart.getTime() - 24 * 60 * 60 * 1000).toISOString();
        const finiteWindowEnd = new Date(finiteAnnualDates
          ? new Date(`${finiteAnnualDates.at(-1)}T00:00:00.000Z`).getTime() + 24 * 60 * 60 * 1000
          : matrixStart.getTime() + 90 * 24 * 60 * 60 * 1000).toISOString();
        const finiteOccurrences = (await calendar.listInstancesInWindow(
          fixture.eventId, finiteWindowStart, finiteWindowEnd,
        )).filter((item) => item.recurringEventId === fixture.eventId && item.status !== "cancelled"
          && item.originalStartTime);
        finiteOccurrences.sort((left, right) => Date.parse(left.originalStartTime.dateTime || left.originalStartTime.date || "")
          - Date.parse(right.originalStartTime.dateTime || right.originalStartTime.date || ""));
        if (finiteOccurrences.length !== 4
          || (finiteAnnualDates && finiteAnnualDates.some((date, index) =>
            (finiteOccurrences[index]?.originalStartTime?.dateTime || finiteOccurrences[index]?.originalStartTime?.date)
              !== date))) {
          throw new Error(`Finite ${spec.cadence} acceptance expected four exact Calendar occurrences; observed ${finiteOccurrences.length}`);
        }
        let finiteTask = await todoist.getTask(fixture.taskId);
        let finiteDue = finiteTask.due?.datetime || finiteTask.due?.date;
        const finiteMasterBefore = await calendar.getEvent(fixture.eventId);
        const finiteInstancesBefore = await calendar.listInstancesInWindow(
          fixture.eventId, finiteWindowStart, finiteWindowEnd,
        );
        if (!finiteDue || !finiteTask.due?.is_recurring) {
          throw new Error("Finite weekly task did not expose its native recurring due");
        }
        for (let completedIndex = 0; completedIndex < finiteOccurrences.length; completedIndex += 1) {
          const completion = await todoist.completeTask(fixture.taskId, finiteDue);
          if (!["completed", "already_completed"].includes(completion)) {
            throw new Error(`Finite occurrence ${completedIndex + 1} was not completed: ${completion}`);
          }
          const nextOccurrence = finiteOccurrences[completedIndex + 1];
          if (nextOccurrence) {
            finiteTask = await poll(
              `${profile} finite ${spec.cadence} Todoist recurrence advances its own task ${completedIndex + 1}`,
              timeoutMs,
              () => todoist.getTask(fixture.taskId),
              task => task.id === fixture.taskId && task.due?.is_recurring
                && (task.due?.datetime || task.due?.date) !== finiteDue,
            );
            finiteDue = finiteTask.due?.datetime || finiteTask.due?.date;

          } else {
            const terminal = await poll(
              `${profile} last finite ${spec.cadence} occurrence completes without changing Calendar`, timeoutMs,
              async () => {
                const [tasks, master, instances] = await Promise.all([
                  todoist.listTasks(config.todoistProjectId), calendar.getEvent(fixture.eventId),
                  calendar.listInstancesInWindow(fixture.eventId, finiteWindowStart, finiteWindowEnd),
                ]);
                return { tasks, master, instances };
              },
              ({ tasks, master, instances }) => {
                const activeTask = tasks.find((item) => item.id === fixture.taskId);
                return (!activeTask || activeTask.is_completed || Boolean(activeTask.completed_at))
                  && calendarSchedule(master, instances) === calendarSchedule(finiteMasterBefore, finiteInstancesBefore);
              },
            );
            const stillActiveByTitle = terminal.tasks.filter((item) => item.content === fixture.title
              && !item.is_completed && !item.completed_at);
            if (stillActiveByTitle.length) {
              throw new Error(`Completing the last finite ${spec.cadence} occurrence left an active duplicate Todoist task`);
            }
          }
          const [currentMaster, currentInstances] = await Promise.all([
            calendar.getEvent(fixture.eventId),
            calendar.listInstancesInWindow(fixture.eventId, finiteWindowStart, finiteWindowEnd),
          ]);
          if (calendarSchedule(currentMaster, currentInstances)
            !== calendarSchedule(finiteMasterBefore, finiteInstancesBefore)) {
            throw new Error(`Finite ${spec.cadence} Todoist completion changed Calendar recurrence history`);
          }
        }
        log("finite_recurrence_terminal_completion_verified", {
          profile, cadence: spec.cadence, taskIdPreservedUntilTerminal: true, noCalendarMutation: true,
        });
      }
      if (spec.cadence === "weekly") {
        const state = new StateRepository();
        const mappingComment = await providerMappingComment(todoist, config.todoistProjectId, fixture.eventId, fixture.taskId);
        if (!mappingComment?.id) throw new Error("Calendar correlation recovery fixture has no exact project mapping comment");
        await todoist.deleteComment(mappingComment.id);
        const eventBeforeRecovery = await calendar.getEvent(fixture.eventId);
        const recoveryDescription = `${eventBeforeRecovery.description || ""}\nCalendar correlation recovery ${token}`;
        const retriedDescription = `${recoveryDescription}\nCalendar correlation retry ${token}`;
        const firstRecoveryWrite = await calendar.upsertEventIfUnchanged({
          ...eventBeforeRecovery, description: recoveryDescription,
        }, fixture.eventId, eventBeforeRecovery.etag);
        // Consecutive provider changes exercise duplicate/out-of-order worker
        // deliveries after a partial correlation write. The latest live state
        // must win while the exact task/master pair is repaired in place.
        await calendar.upsertEventIfUnchanged({
          ...firstRecoveryWrite, description: retriedDescription,
        }, fixture.eventId, firstRecoveryWrite.etag);
        await poll(
          `${profile} Calendar task ID repairs a missing Todoist project mapping`, timeoutMs,
          async () => {
            const [event, task, mapping] = await Promise.all([
              calendar.getEvent(fixture.eventId), todoist.getTask(fixture.taskId),
              providerMapping(todoist, config.todoistProjectId, fixture.eventId, fixture.taskId),
            ]);
            return { event, task, mapping };
          },
          ({ event, task, mapping }) => event.extendedProperties?.shared?.taskId === fixture.taskId
            && task.id === fixture.taskId && task.description === retriedDescription
            && mapping?.taskId === fixture.taskId && mapping.masterEventId === fixture.eventId,
        );
        log("calendar_provider_correlation_retry_verified", { profile, taskIdPreserved: true, masterIdPreserved: true, latestStateWon: true });

        await runUnlinkedRecurringDiscovery({ profile, config, calendar, todoist, fixture, timeoutMs });

        const before = await todoist.getTask(fixture.taskId);
        const masterBeforeRuleEdit = await calendar.getEvent(fixture.eventId);
        const changed = await calendar.upsertEventIfUnchanged({
          ...masterBeforeRuleEdit, recurrence: ["RRULE:FREQ=YEARLY"],
        }, fixture.eventId, masterBeforeRuleEdit.etag);
        await poll(
          `${profile} Calendar series rule edit updates its exact Todoist task`, timeoutMs,
          async () => {
            const [event, task, mapping] = await Promise.all([
              calendar.getEvent(fixture.eventId),
              todoist.getTask(fixture.taskId),
              providerMapping(todoist, config.todoistProjectId, fixture.eventId, fixture.taskId),
            ]);
            return { event, task, mapping };
          },
          ({ event, task, mapping }) => event.recurrence?.includes("RRULE:FREQ=YEARLY")
            && task.due?.is_recurring && task.due?.string !== before.due?.string
            && task.id === fixture.taskId && mapping?.taskId === fixture.taskId
            && mapping.masterEventId === fixture.eventId,
        );
        if (changed.id !== fixture.eventId) throw new Error("Calendar series edit changed the master ID");
        log("calendar_series_rule_edit_verified", { profile, taskIdPreserved: true, masterIdPreserved: true });

        const seriesTitle = `${fixture.title} renamed in Calendar`;
        const seriesDescription = `Calendar series description edit ${token}`;
        const beforeCalendarMetadata = await calendar.getEvent(fixture.eventId);
        const updatedCalendarMetadata = await calendar.upsertEventIfUnchanged({
          ...beforeCalendarMetadata, summary: seriesTitle, description: seriesDescription,
        }, fixture.eventId, beforeCalendarMetadata.etag);
        await poll(
          `${profile} Calendar series metadata updates its exact Todoist task`, timeoutMs,
          async () => {
            const [event, task, mapping] = await Promise.all([
              calendar.getEvent(fixture.eventId), todoist.getTask(fixture.taskId),
              providerMapping(todoist, config.todoistProjectId, fixture.eventId, fixture.taskId),
            ]);
            return { event, task, mapping };
          },
          ({ event, task, mapping }) => event.summary === seriesTitle
            && event.description === seriesDescription && task.id === fixture.taskId
            && task.content === seriesTitle && task.description === seriesDescription
            && task.due?.is_recurring && mapping?.taskId === fixture.taskId
            && mapping.masterEventId === fixture.eventId,
        );
        if (updatedCalendarMetadata.id !== fixture.eventId) throw new Error("Calendar series metadata edit changed the master ID");
        log("calendar_series_metadata_edit_verified", { profile, taskIdPreserved: true, masterIdPreserved: true });
      }
      log("recurrence_matrix_case_verified", { profile, cadence: spec.cadence, nativeTaskPreserved: true });
    }
    for (const spec of recurrenceMatrix.filter((candidate) => candidate.todoistPhrase)) {
      const fixture = {
        cadence: `todoist_${spec.cadence}`,
        title: `[E2E ${token}] Todoist ${spec.cadence} recurrence`,
        eventId: undefined,
        taskId: undefined,
      };
      recurrenceMatrixFixtures.push(fixture);
      const task = await todoist.upsertTask({
        content: fixture.title,
        description: "Disposable recurrence matrix fixture for production acceptance. Safe to delete.",
        project_id: config.todoistProjectId,
        due: { ...(spec.cadence === "monthly_last_friday" ? { date: spec.start } : {}),
          string: spec.todoistPhrase, is_recurring: true },
      });
      fixture.taskId = task.id;
      if (!fixture.taskId || !task.due?.is_recurring) throw new Error(`Todoist ${spec.cadence} fixture is not a native recurring task`);
      const todoistTimeZone = await todoist.getTimeZone();
      const expectedRule = recurrenceMatrixTaskRule(task, todoistTimeZone);
      if (!expectedRule) throw new Error(`Todoist ${spec.cadence} fixture did not produce a verified recurrence candidate`);
      const master = await poll(
        `${profile} Todoist ${spec.cadence} recurrence becomes one Calendar master`, timeoutMs,
        () => calendar.findByTodoistTaskId(fixture.taskId),
        (candidate) => Boolean(candidate?.recurrence?.length
          && calendarRuleMatches(candidate, expectedRule)),
      );
      fixture.eventId = master.id;
      if (!fixture.eventId) throw new Error(`Todoist ${spec.cadence} recurrence did not expose a Calendar master ID`);
      await poll(
        `${profile} Todoist ${spec.cadence} recurrence correlation readback`, timeoutMs,
        async () => {
          const [readback, mapping] = await Promise.all([
            calendar.getEvent(fixture.eventId),
            providerMapping(todoist, config.todoistProjectId, fixture.eventId, fixture.taskId),
          ]);
          return { readback, mapping };
        },
        ({ readback, mapping }) => readback.recurrence?.length === 1
          && readback.extendedProperties?.shared?.taskId === fixture.taskId
          && mapping?.taskId === fixture.taskId && mapping.masterEventId === fixture.eventId
          && mapping.seriesId === fixture.taskId,
      );
      if (spec.cadence === "finite_annual_month_list") {
        const year = Number(spec.start.slice(0, 4));
        const expectedDates = [
          `${year}-01-14`, `${year}-04-14`, `${year + 1}-01-14`, `${year + 1}-04-14`,
        ];
        const start = new Date(`${expectedDates[0]}T00:00:00.000Z`);
        const end = new Date(`${expectedDates.at(-1)}T00:00:00.000Z`);
        const instances = await calendar.listInstancesInWindow(
          fixture.eventId,
          new Date(start.getTime() - 24 * 60 * 60 * 1000).toISOString(),
          new Date(end.getTime() + 24 * 60 * 60 * 1000).toISOString(),
        );
        const actualDates = instances.filter(item => item.recurringEventId === fixture.eventId
          && item.status !== "cancelled" && item.originalStartTime)
          .map(item => item.originalStartTime.dateTime || item.originalStartTime.date).sort();
        if (actualDates.length !== expectedDates.length
          || expectedDates.some((date, index) => actualDates[index] !== date)) {
          throw new Error(`Todoist-origin finite annual month-list expected ${expectedDates.length} exact Calendar instances; observed ${actualDates.length}`);
        }
      }
      if (spec.cadence === "three_week_multi_weekday") {
        const anchorMs = Date.parse(`${spec.start}T00:00:00.000Z`);
        const expectedDates = [0, 2, 21, 23, 42, 44].map(dayOffset =>
          new Date(anchorMs + dayOffset * 86_400_000).toISOString().slice(0, 10));
        const instances = await calendar.listInstancesInWindow(
          fixture.eventId, new Date(anchorMs - 86_400_000).toISOString(),
          new Date(anchorMs + 60 * 86_400_000).toISOString(),
        );
        const actualDates = instances.filter(item => item.recurringEventId === fixture.eventId
          && item.status !== "cancelled" && item.originalStartTime?.date)
          .map(item => item.originalStartTime.date).sort();
        if (actualDates.length !== expectedDates.length
          || expectedDates.some((date, index) => actualDates[index] !== date)) {
          throw new Error(`Three-week multi-weekday recurrence expected six exact dates; observed ${actualDates.length}`);
        }
      }
      if (spec.cadence === "monthly_last_friday") {
        const expectedDates = lastFridayMatrixDates(spec.start);
        const anchorMs = Date.parse(`${spec.start}T00:00:00.000Z`);
        const instances = await calendar.listInstancesInWindow(
          fixture.eventId, new Date(anchorMs - 86_400_000).toISOString(),
          new Date(Date.parse(`${expectedDates.at(-1)}T00:00:00.000Z`) + 86_400_000).toISOString(),
        );
        const actualDates = instances.filter(item => item.recurringEventId === fixture.eventId
          && item.status !== "cancelled" && item.originalStartTime?.date)
          .map(item => item.originalStartTime.date).sort();
        if (actualDates.length !== expectedDates.length
          || expectedDates.some((date, index) => actualDates[index] !== date)) {
          throw new Error(`Todoist-origin monthly last-Friday recurrence expected six exact dates; observed ${actualDates.length}`);
        }
      }
      if (spec.cadence === "weekly") {
        const state = new StateRepository();
        const taskBeforeTaskOnlyRecovery = await todoist.getTask(fixture.taskId);
        const recoveryDescription = `${taskBeforeTaskOnlyRecovery.description || ""}\nTodoist correlation recovery ${token}`;
        const retriedDescription = `${recoveryDescription}\nTodoist correlation retry ${token}`;
        await runPhaseBMetadataCorrelationRecovery({ profile, config, calendar, todoist,
          taskId: fixture.taskId, eventId: fixture.eventId, timeoutMs,
          recoveryDescription, latestDescription: retriedDescription,
          requester: "production-e2e-weekly-correlation-matrix" });
        log("todoist_provider_correlation_retry_verified", { profile, taskIdPreserved: true,
          masterIdPreserved: true, latestStateWon: true });

        const storedBeforeNativeDiscovery = await state.getMappingByTask(profile, fixture.taskId);
        if (storedBeforeNativeDiscovery) {
          throw new Error("No-legacy discovery fixture unexpectedly has a correlation row");
        }
        const discoveryComment = await providerMappingComment(
          todoist, config.todoistProjectId, fixture.eventId, fixture.taskId,
        );
        if (!discoveryComment?.id) throw new Error("No-legacy discovery fixture has no exact project mapping comment to remove");
        await todoist.deleteComment(discoveryComment.id);
        const eventBeforeNativeDiscovery = await calendar.getEvent(fixture.eventId);
        const discoveryShared = eventBeforeNativeDiscovery.extendedProperties?.shared || {};
        const discoveryLinkKeys = Object.keys(discoveryShared)
          .filter((key) => key === "taskId" || key.startsWith("sync"));
        if (!discoveryLinkKeys.includes("taskId") || !discoveryLinkKeys.includes("syncTaskId")) {
          throw new Error("No-legacy discovery fixture lacks the expected Calendar task identifiers");
        }
        await calendar.updateSharedEventPropertiesIfUnchanged(
          fixture.eventId, eventBeforeNativeDiscovery.etag,
          Object.fromEntries(discoveryLinkKeys.map((key) => [key, null])),
        );
        const storedAfterLinkRemoval = await state.getMappingByTask(profile, fixture.taskId);
        if (storedAfterLinkRemoval?.taskId === fixture.taskId
          || await providerMappingByTask(todoist, config.todoistProjectId, fixture.taskId)) {
          throw new Error("No-legacy discovery fixture still has a Todoist mapping after targeted removal");
        }
        const unlinkedMaster = await calendar.getEvent(fixture.eventId);
        if (unlinkedMaster.extendedProperties?.shared?.taskId
          || unlinkedMaster.extendedProperties?.shared?.syncTaskId) {
          throw new Error("No-legacy discovery fixture still has Calendar task correlation");
        }
        const taskBeforeNativeDiscovery = await todoist.getTask(fixture.taskId);
        const discoveryPriority = taskBeforeNativeDiscovery.priority === 4 ? 3 : 4;
        await todoist.upsertTask({ ...taskBeforeNativeDiscovery, priority: discoveryPriority }, fixture.taskId);
        await poll(
          `${profile} unique recurring candidate restores links without legacy mapping`, timeoutMs,
          async () => {
            const [master, currentTask, mapping, stored] = await Promise.all([
              calendar.getEvent(fixture.eventId), todoist.getTask(fixture.taskId),
              providerMapping(todoist, config.todoistProjectId, fixture.eventId, fixture.taskId),
              state.getMappingByTask(profile, fixture.taskId),
            ]);
            return { master, currentTask, mapping, stored };
          },
          ({ master, currentTask, mapping, stored }) => master.recurrence?.length === 1
            && master.extendedProperties?.shared?.taskId === fixture.taskId
            && master.extendedProperties?.shared?.syncTaskId === fixture.taskId
            && currentTask.id === fixture.taskId && currentTask.priority === discoveryPriority
            && mapping?.taskId === fixture.taskId && mapping.masterEventId === fixture.eventId
            && mapping.seriesId === fixture.taskId && !stored,
        );
        log("todoist_recurring_candidate_recovered_without_legacy_mapping", {
          profile, taskIdPreserved: true, masterIdPreserved: true,
          providerLinksRestored: true, legacyMappingAbsent: true,
        });

        const beforeCalendarRuleEdit = await todoist.getTask(fixture.taskId);
        const masterBeforeCalendarRuleEdit = await calendar.getEvent(fixture.eventId);
        const changedCalendarRule = await calendar.upsertEventIfUnchanged({
          ...masterBeforeCalendarRuleEdit, recurrence: ["RRULE:FREQ=YEARLY"],
        }, fixture.eventId, masterBeforeCalendarRuleEdit.etag);
        await poll(
          `${profile} Calendar edit updates a Todoist-created series`, timeoutMs,
          async () => {
            const [readback, currentTask, mapping] = await Promise.all([
              calendar.getEvent(fixture.eventId), todoist.getTask(fixture.taskId),
              providerMapping(todoist, config.todoistProjectId, fixture.eventId, fixture.taskId),
            ]);
            return { readback, currentTask, mapping };
          },
          ({ readback, currentTask, mapping }) => readback.recurrence?.includes("RRULE:FREQ=YEARLY")
            && currentTask.id === fixture.taskId && currentTask.due?.is_recurring
            && currentTask.due?.string !== beforeCalendarRuleEdit.due?.string
            && mapping?.taskId === fixture.taskId && mapping.masterEventId === fixture.eventId,
        );
        if (changedCalendarRule.id !== fixture.eventId) throw new Error("Calendar edit changed the Todoist-created master ID");
        log("calendar_rule_edit_on_todoist_created_series_verified", { profile, taskIdPreserved: true, masterIdPreserved: true });

        const beforeTaskRuleChange = await todoist.getTask(fixture.taskId);
        const before = beforeTaskRuleChange.due?.string;
        const changed = await todoist.upsertTask({
          ...beforeTaskRuleChange,
          due: { ...beforeTaskRuleChange.due, string: "every month", is_recurring: true },
        }, fixture.taskId);
        await poll(
          `${profile} Todoist series rule edit updates its exact Calendar master`, timeoutMs,
          async () => {
            const [readback, currentTask, mapping] = await Promise.all([
              calendar.getEvent(fixture.eventId),
              todoist.getTask(fixture.taskId),
              providerMapping(todoist, config.todoistProjectId, fixture.eventId, fixture.taskId),
            ]);
            return { readback, currentTask, mapping };
          },
          ({ readback, currentTask, mapping }) => readback.recurrence?.includes("RRULE:FREQ=MONTHLY")
            && currentTask.id === fixture.taskId && currentTask.due?.is_recurring
            && currentTask.due?.string !== before && mapping?.taskId === fixture.taskId
            && mapping.masterEventId === fixture.eventId && mapping.seriesId === fixture.taskId,
        );
        if (changed.id !== fixture.taskId) throw new Error("Todoist series edit changed the task ID");
        log("todoist_series_rule_edit_verified", { profile, taskIdPreserved: true, masterIdPreserved: true });

        const seriesTitle = `${fixture.title} renamed in Todoist`;
        const seriesDescription = `Todoist series description edit ${token}`;
        const beforeTaskMetadata = await todoist.getTask(fixture.taskId);
        const updatedTaskMetadata = await todoist.upsertTask({
          ...beforeTaskMetadata, content: seriesTitle, description: seriesDescription,
        }, fixture.taskId);
        await poll(
          `${profile} Todoist series metadata updates its exact Calendar master`, timeoutMs,
          async () => {
            const [event, task, mapping] = await Promise.all([
              calendar.getEvent(fixture.eventId), todoist.getTask(fixture.taskId),
              providerMapping(todoist, config.todoistProjectId, fixture.eventId, fixture.taskId),
            ]);
            return { event, task, mapping };
          },
          ({ event, task, mapping }) => event.summary === seriesTitle
            && event.description === seriesDescription && task.id === fixture.taskId
            && task.content === seriesTitle && task.description === seriesDescription
            && task.due?.is_recurring && event.recurrence?.includes("RRULE:FREQ=MONTHLY")
            && mapping?.taskId === fixture.taskId && mapping.masterEventId === fixture.eventId,
        );
        if (updatedTaskMetadata.id !== fixture.taskId) throw new Error("Todoist series metadata edit changed the task ID");
        log("todoist_series_metadata_edit_verified", { profile, taskIdPreserved: true, masterIdPreserved: true });
      }
      log("recurrence_matrix_case_verified", { profile, cadence: fixture.cadence, nativeMasterPreserved: true });
    }

    const finiteFixture = {
      cadence: "todoist_finite_weekly",
      title: `[E2E ${token}] Todoist finite weekly recurrence`,
      eventId: undefined,
      taskId: undefined,
    };
    recurrenceMatrixFixtures.push(finiteFixture);
    const finiteStart = new Date(Date.now() + 9 * 24 * 60 * 60 * 1000);
    finiteStart.setUTCHours(0, 0, 0, 0);
    const finiteEnd = new Date(finiteStart.getTime() + 28 * 24 * 60 * 60 * 1000);
    const finiteStartText = finiteStart.toISOString().slice(0, 10);
    const finiteEndText = finiteEnd.toISOString().slice(0, 10);
    const finiteTask = await todoist.upsertTask({
      content: finiteFixture.title,
      description: "Disposable finite recurrence fixture for production acceptance. Safe to delete.",
      project_id: config.todoistProjectId,
      due: { date: finiteStartText, string: `every week until ${finiteEndText}`, is_recurring: true },
    });
    finiteFixture.taskId = finiteTask.id;
    if (!finiteTask.due?.is_recurring) throw new Error("Finite Todoist recurrence fixture was not natively recurring");
    const finiteEvent = await poll(
      `${profile} finite Todoist recurrence becomes a bounded native Calendar series`, timeoutMs,
      () => calendar.findByTodoistTaskId(finiteFixture.taskId),
      (event) => Boolean(event?.id && event.recurrence?.some((rule) => rule.includes(`UNTIL=${finiteEndText.replace(/-/g, "")}`))),
    );
    finiteFixture.eventId = finiteEvent.id;
    const [finiteMapping, finiteTaskInventory] = await Promise.all([
      providerMappingByTask(todoist, config.todoistProjectId, finiteFixture.taskId),
      todoist.listTasks(config.todoistProjectId),
    ]);
    const finiteTaskCount = finiteTaskInventory.filter(task => task.content === finiteFixture.title
      && !task.is_completed && !task.completed_at && task.due?.is_recurring).length;
    if (!finiteMapping || finiteMapping.taskId !== finiteFixture.taskId
      || finiteMapping.masterEventId !== finiteEvent.id || finiteTaskCount !== 1) {
      throw new Error("Finite Todoist recurrence did not establish exactly one task, master and mapping");
    }
    const finiteOccurrences = await calendar.listInstancesInWindow(
      finiteEvent.id,
      new Date(finiteStart.getTime() - 24 * 60 * 60 * 1000).toISOString(),
      new Date(finiteEnd.getTime() + 3 * 24 * 60 * 60 * 1000).toISOString(),
    );
    if (finiteOccurrences.length !== 5) throw new Error(`Finite Todoist recurrence expected five Calendar occurrences; observed ${finiteOccurrences.length}`);
    log("todoist_finite_recurrence_verified", { profile, eventId: finiteEvent.id, occurrenceCount: finiteOccurrences.length });
    const unsupportedFixture = {
      cadence: "todoist_finite_ambiguous_unsupported",
      title: `[E2E ${token}] Todoist ambiguous finite recurrence`,
      eventId: undefined,
      taskId: undefined,
    };
    recurrenceMatrixFixtures.push(unsupportedFixture);
    const unsupportedTask = await todoist.upsertTask({
      content: unsupportedFixture.title,
      description: "Disposable ambiguous finite recurrence fixture for production acceptance. Safe to delete.",
      project_id: config.todoistProjectId,
      due: { string: "every 2 weeks ending 31 December", is_recurring: true },
    });
    unsupportedFixture.taskId = unsupportedTask.id;
    if (!unsupportedTask.due?.is_recurring) throw new Error("Ambiguous finite Todoist recurrence fixture was not natively recurring");
    const unsupportedNativeFixture = {
      cadence: "todoist_rrule_without_native_admission",
      title: `[E2E ${token}] Todoist RRULE without native admission`,
      eventId: undefined,
      taskId: undefined,
    };
    recurrenceMatrixFixtures.push(unsupportedNativeFixture);
    const unsupportedNativeTask = await todoist.upsertTask({
      content: unsupportedNativeFixture.title,
      description: "Disposable RRULE recurrence outside native admission for production acceptance. Safe to delete.",
      project_id: config.todoistProjectId,
      due: { string: "every 2 years", is_recurring: true },
    });
    unsupportedNativeFixture.taskId = unsupportedNativeTask.id;
    if (!unsupportedNativeTask.due?.is_recurring) throw new Error("RRULE recurrence fixture was not natively recurring");
    const unsupportedCalendarFixture = {
      cadence: "calendar_unsupported_rule",
      title: `[E2E ${token}] Calendar unsupported recurrence`,
      eventId: undefined,
      taskId: undefined,
    };
    recurrenceMatrixFixtures.push(unsupportedCalendarFixture);
    const unsupportedCalendarStart = new Date(recurringStart.getTime() + 14 * 24 * 60 * 60 * 1000);
    const unsupportedCalendarEnd = new Date(unsupportedCalendarStart.getTime() + 24 * 60 * 60 * 1000);
    const unsupportedCalendarMaster = await calendar.upsertEvent({
      summary: unsupportedCalendarFixture.title,
      description: "Disposable unsupported Calendar recurrence fixture for production acceptance. Safe to delete.",
      start: { date: unsupportedCalendarStart.toISOString().slice(0, 10) },
      end: { date: unsupportedCalendarEnd.toISOString().slice(0, 10) },
      recurrence: ["RRULE:FREQ=MONTHLY;BYDAY=MO,TU;BYSETPOS=1"],
    });
    unsupportedCalendarFixture.eventId = unsupportedCalendarMaster.id;
    if (!unsupportedCalendarFixture.eventId) throw new Error("Unsupported Calendar recurrence fixture has no master ID");
    const unsupportedNativeDue = JSON.stringify({
      date: unsupportedNativeTask.due.date,
      datetime: unsupportedNativeTask.due.datetime,
      string: unsupportedNativeTask.due.string,
      timezone: unsupportedNativeTask.due.timezone,
      is_recurring: unsupportedNativeTask.due.is_recurring,
    });
    const unsupportedDue = JSON.stringify({
      date: unsupportedTask.due.date,
      datetime: unsupportedTask.due.datetime,
      string: unsupportedTask.due.string,
      timezone: unsupportedTask.due.timezone,
      is_recurring: unsupportedTask.due.is_recurring,
    });
    const unrelatedFixture = {
      cadence: "unrelated_one_off_during_unsupported_recurrence",
      title: `[E2E ${token}] One-off beside unsupported recurrence`,
      eventId: undefined,
      taskId: undefined,
    };
    recurrenceMatrixFixtures.push(unrelatedFixture);
    const unrelatedTask = await todoist.upsertTask({
      content: unrelatedFixture.title,
      description: "Disposable one-off proving unsupported recurrence does not pause unrelated synchronization. Safe to delete.",
      project_id: config.todoistProjectId,
      due: { date: recurringStart.toISOString().slice(0, 10) },
    });
    unrelatedFixture.taskId = unrelatedTask.id;
    const unrelatedEvent = await poll(
      `${profile} unrelated one-off sync completes beside unsupported recurrence`, timeoutMs,
      () => calendar.findByTodoistTaskId(unrelatedFixture.taskId),
      (candidate) => Boolean(candidate?.id && !candidate.recurrence?.length),
    );
    unrelatedFixture.eventId = unrelatedEvent.id;
    const unsupportedCheckDeadline = Date.now() + Math.min(timeoutMs, 30_000);
    while (Date.now() < unsupportedCheckDeadline) {
      const [event, mapping, currentTask, nativeEvent, nativeMapping, nativeCurrentTask,
        unsupportedCalendarReadback, unsupportedCalendarTasks, unsupportedCalendarComments] = await Promise.all([
        calendar.findByTodoistTaskId(unsupportedFixture.taskId),
        providerMappingByTask(todoist, config.todoistProjectId, unsupportedFixture.taskId),
        todoist.getTask(unsupportedFixture.taskId),
        calendar.findByTodoistTaskId(unsupportedNativeFixture.taskId),
        providerMappingByTask(todoist, config.todoistProjectId, unsupportedNativeFixture.taskId),
        todoist.getTask(unsupportedNativeFixture.taskId),
        calendar.getEvent(unsupportedCalendarFixture.eventId),
        todoist.listTasks(config.todoistProjectId),
        todoist.listProjectComments(config.todoistProjectId, true),
      ]);
      const unsupportedCalendarIndex = buildProjectMappingIndex(unsupportedCalendarComments);
      const unsupportedCalendarMapping = uniqueProjectEventMapping(
        unsupportedCalendarIndex, config.todoistProjectId, unsupportedCalendarFixture.eventId,
      );
      const currentDue = JSON.stringify({
        date: currentTask.due?.date,
        datetime: currentTask.due?.datetime,
        string: currentTask.due?.string,
        timezone: currentTask.due?.timezone,
        is_recurring: currentTask.due?.is_recurring,
      });
      const nativeCurrentDue = JSON.stringify({
        date: nativeCurrentTask.due?.date,
        datetime: nativeCurrentTask.due?.datetime,
        string: nativeCurrentTask.due?.string,
        timezone: nativeCurrentTask.due?.timezone,
        is_recurring: nativeCurrentTask.due?.is_recurring,
      });
      if (event || mapping || currentDue !== unsupportedDue
        || nativeEvent || nativeMapping || nativeCurrentDue !== unsupportedNativeDue
        || !unsupportedCalendarRecurrencePreserved({
          readback: unsupportedCalendarReadback,
          expectedEventId: unsupportedCalendarFixture.eventId,
          expectedRule: unsupportedCalendarMaster.recurrence,
          tasks: unsupportedCalendarTasks,
          fixtureTitle: unsupportedCalendarFixture.title,
          mapping: unsupportedCalendarMapping,
        }))
        throw new Error("Unsupported recurrence was projected or changed during unrelated sync");
      await sleep(POLL_INTERVAL_MS);
    }
    log("unsupported_recurrence_nonblocking_behavior_verified", {
      profile, sourcePreserved: true, oneOffProjectionCreated: false,
      calendarRulePreserved: true, unrelatedOneOffSynchronized: true,
    });

    if (cleanup) {
      await safeDeleteCalendar(calendar, recurringEventId);
      await safeDeleteTodoist(todoist, recurringTaskId);
      await poll(
        `${profile} recurring fixture cleanup`,
        timeoutMs,
        async () => {
          const [events, tasks, mapping] = await Promise.all([
            calendar.listInstancesInWindow(recurringEventId,
              new Date(recurringStart.getTime() - 24 * 60 * 60 * 1000).toISOString(),
              new Date(recurringStart.getTime() + 5 * 24 * 60 * 60 * 1000).toISOString()).catch((error) => {
              if (providerNotFound(error)) return [];
              throw error;
            }),
            todoist.listTasks(config.todoistProjectId),
            providerMapping(todoist, config.todoistProjectId, recurringEventId, recurringTaskId),
          ]);
          return { events, tasks, mapping };
        },
        ({ events, tasks, mapping }) => !events.some((event) => event.status !== "cancelled")
          && !tasks.some((task) => task.id === recurringTaskId) && !mapping,
      );
      log("recurring_cleanup_verified", { profile });
      for (const fixture of recurrenceMatrixFixtures) {
        await safeDeleteCalendar(calendar, fixture.eventId);
        await safeDeleteTodoist(todoist, fixture.taskId);
        await poll(
          `${profile} ${fixture.cadence} recurrence fixture cleanup`, timeoutMs,
          () => fixtureStillPresent(calendar, todoist, config.todoistProjectId, fixture.eventId, fixture.taskId),
          (present) => !present,
        );
      }
      log("recurrence_matrix_cleanup_verified", { profile, fixtureCount: recurrenceMatrixFixtures.length });
      for (const fixture of seriesDeletionFixtures) {
        await safeDeleteCalendar(calendar, fixture.eventId);
        await safeDeleteTodoist(todoist, fixture.taskId);
        await poll(
          `${profile} ${fixture.cadence} fixture cleanup`, timeoutMs,
          () => fixtureStillPresent(calendar, todoist, config.todoistProjectId, fixture.eventId, fixture.taskId),
          present => !present,
        );
      }
    }

    return { profile, token, cleanup, status: "passed" };
  } catch (error) {
    log("profile_failed", { profile, stage: lastAcceptanceStage, error: safeFailure(error) });
    if (cleanup) {
      try { await safeDeleteCalendar(calendar, eventId); } catch (cleanupError) { log("fallback_calendar_cleanup_failed", { profile, error: safeFailure(cleanupError) }); }
      try { await safeDeleteTodoist(todoist, taskId); } catch (cleanupError) { log("fallback_todoist_cleanup_failed", { profile, error: safeFailure(cleanupError) }); }
      try { await safeDeleteTodoist(todoist, reverseTaskId); } catch (cleanupError) { log("fallback_reverse_todoist_cleanup_failed", { profile, error: safeFailure(cleanupError) }); }
      try { await safeDeleteCalendar(calendar, reverseEventId); } catch (cleanupError) { log("fallback_reverse_calendar_cleanup_failed", { profile, error: safeFailure(cleanupError) }); }
      try { await safeDeleteTodoist(todoist, todoistRecurringTaskId); } catch (cleanupError) { log("fallback_todoist_recurrence_cleanup_failed", { profile, error: safeFailure(cleanupError) }); }
      try { await safeDeleteCalendar(calendar, todoistRecurringEventId); } catch (cleanupError) { log("fallback_calendar_recurrence_cleanup_failed", { profile, error: safeFailure(cleanupError) }); }
      try { await safeDeleteCalendar(calendar, recurringEventId); } catch (cleanupError) { log("fallback_recurring_calendar_cleanup_failed", { profile, error: safeFailure(cleanupError) }); }
      try { await safeDeleteTodoist(todoist, recurringTaskId); } catch (cleanupError) { log("fallback_recurring_todoist_cleanup_failed", { profile, error: safeFailure(cleanupError) }); }
      for (const fixture of recurrenceMatrixFixtures) {
        if (!fixture.eventId && fixture.taskId) {
          try {
            fixture.eventId = (await calendar.findByTodoistTaskId(fixture.taskId))?.id
              || await findRecurringFixtureMasterForCleanup({ calendar, due: fixture.due,
                title: fixture.title, description: fixture.description });
          } catch (cleanupError) {
            log("fallback_matrix_calendar_lookup_failed", { profile, cadence: fixture.cadence,
              error: safeFailure(cleanupError) });
          }
        }
        try { await safeDeleteCalendar(calendar, fixture.eventId); } catch (cleanupError) { log("fallback_matrix_calendar_cleanup_failed", { profile, cadence: fixture.cadence, error: safeFailure(cleanupError) }); }
        try {
          if (!fixture.taskId) {
            fixture.taskId = (await todoist.listTasks(config.todoistProjectId))
              .find((task) => task.content === fixture.title)?.id;
          }
          await safeDeleteTodoist(todoist, fixture.taskId);
        } catch (cleanupError) { log("fallback_matrix_todoist_cleanup_failed", { profile, cadence: fixture.cadence, error: safeFailure(cleanupError) }); }
      }
      for (const fixture of seriesDeletionFixtures) {
        try { await safeDeleteCalendar(calendar, fixture.eventId); } catch (cleanupError) { log("fallback_series_calendar_cleanup_failed", { profile, error: safeFailure(cleanupError) }); }
        try { await safeDeleteTodoist(todoist, fixture.taskId); } catch (cleanupError) { log("fallback_series_todoist_cleanup_failed", { profile, error: safeFailure(cleanupError) }); }
      }
      const fixtures = [
        [eventId, taskId],
        [reverseEventId, reverseTaskId],
        [todoistRecurringEventId, todoistRecurringTaskId],
        [recurringEventId, recurringTaskId],
        ...recurrenceMatrixFixtures.map((fixture) => [fixture.eventId, fixture.taskId]),
        ...seriesDeletionFixtures.map((fixture) => [fixture.eventId, fixture.taskId]),
      ].filter(([fixtureEventId, fixtureTaskId]) => fixtureEventId || fixtureTaskId);
      const verification = await Promise.allSettled(fixtures.map(([fixtureEventId, fixtureTaskId]) => poll(
        `${profile} failure cleanup verification`, Math.min(timeoutMs, 30_000),
        () => fixtureStillPresent(calendar, todoist, config.todoistProjectId, fixtureEventId, fixtureTaskId),
        (present) => !present,
      )));
      const cleanupVerified = verification.filter((result) => result.status === "fulfilled").length;
      log("failure_cleanup_verification_finished", {
        profile, fixtureCount: fixtures.length, verified: cleanupVerified,
        unresolved: fixtures.length - cleanupVerified,
      });
    }
    throw error;
  }
}

async function main() {
  if (!process.env.SYNC_DLQ_URL) throw new Error("SYNC_DLQ_URL is required");
  const options = parseArgs(process.argv.slice(2));
  const sqs = new SQSClient({});
  const runTag = process.env.E2E_RUN_TAG || process.env.GITHUB_RUN_ID || `local-${Date.now()}`;
  const resultFile = process.env.E2E_RESULT_FILE || "e2e-result.json";
  const results = [];
  const initialDlqDepth = await queueDepth(sqs, process.env.SYNC_DLQ_URL);
  log("run_started", { profiles: options.profiles, cleanup: options.cleanup,
    correlationRecoveryOnly: options.correlationRecoveryOnly,
    unlinkedRecurringDiscoveryOnly: options.unlinkedRecurringDiscoveryOnly,
    currentOccurrenceDeletionOnly: options.currentOccurrenceDeletionOnly,
    mappedRecurringEditOnly: options.mappedRecurringEditOnly,
    todoistCompletionLocalOnly: options.todoistCompletionLocalOnly, initialDlqDepth });

  try {
    for (const profile of options.profiles) {
      results.push(options.correlationRecoveryOnly
        ? await runCorrelationRecoveryOnly(profile, { ...options, runTag })
        : options.unlinkedRecurringDiscoveryOnly
          ? await runUnlinkedRecurringDiscoveryOnly(profile, { ...options, runTag })
          : options.currentOccurrenceDeletionOnly
            ? await runCurrentOccurrenceDeletionOnly(profile, { ...options, runTag })
            : options.mappedRecurringEditOnly
              ? await runMappedRecurringEditOnly(profile, { ...options, runTag })
            : options.todoistCompletionLocalOnly
              ? await runTodoistCompletionLocalOnly(profile, { ...options, runTag })
            : await runProfile(profile, { ...options, runTag }));
    }
    await sleep(2000);
    const finalDlqDepth = await queueDepth(sqs, process.env.SYNC_DLQ_URL);
    if (finalDlqDepth > initialDlqDepth) {
      throw new Error(`DLQ depth increased during E2E run: ${initialDlqDepth} -> ${finalDlqDepth}`);
    }
    const summary = { status: "passed", initialDlqDepth, finalDlqDepth, results };
    await writeFile(resultFile, `${JSON.stringify(summary, null, 2)}\n`);
    log("run_passed", summary);
  } catch (error) {
    let finalDlqDepth;
    try { finalDlqDepth = await queueDepth(sqs, process.env.SYNC_DLQ_URL); } catch { finalDlqDepth = undefined; }
    const summary = {
      status: "failed", initialDlqDepth, finalDlqDepth, results,
      stage: lastAcceptanceStage, error: safeFailure(error),
    };
    await writeFile(resultFile, `${JSON.stringify(summary, null, 2)}\n`);
    throw error;
  }
}

main().catch(() => {
  console.error(JSON.stringify({
    service: "todoist-calendar-sync-production-e2e", event: "run_failed",
  }));
  process.exitCode = 1;
});
