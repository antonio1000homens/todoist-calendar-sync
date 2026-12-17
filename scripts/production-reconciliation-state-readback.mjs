import { writeFile } from "node:fs/promises";
import { CloudWatchLogsClient, FilterLogEventsCommand } from "@aws-sdk/client-cloudwatch-logs";
import { GetQueueAttributesCommand, SQSClient } from "@aws-sdk/client-sqs";
import { StateRepository } from "../dist/repository.js";
import { isReconciliationFindingEvent, sanitizeReconciliationDiagnostics } from "./reconciliation-state-readback-logic.mjs";

const profiles = new Set(["antonio", "home", "work"]);
const profile = process.env.RECONCILIATION_STATE_PROFILE || "";
const resultFile = process.env.RECONCILIATION_STATE_RESULT_FILE || "reconciliation-state-readback.json";
const sqs = new SQSClient({});
const logEvents = new CloudWatchLogsClient({});
const workerEventAllowlist = new Set([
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
  "calendar_snapshot_recurring_identity_conflict",
  "calendar_snapshot_recurring_ambiguous",
  "calendar_snapshot_unmapped_ambiguous",
  "todoist_snapshot_reconcile_unmapped_ambiguous",
  "todoist_snapshot_reconcile_unmapped_conflict",
  "todoist_snapshot_reconcile_completed_owner_conflict",
  "todoist_snapshot_reconcile_mapping_owner_conflict",
  "todoist_snapshot_reconcile_calendar_duration_conflict",
  "todoist_snapshot_reconcile_missing_task_conflict",
]);

function ageMs(value, now) {
  if (typeof value !== "string") return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? Math.max(0, now - timestamp) : null;
}

function safeState(state, now) {
  if (!state) return { found: false };
  const allowedStatus = new Set(["queued", "running", "succeeded", "needs_review", "failed"]);
  const allowedQueueState = new Set(["accepted", "running", "terminal"]);
  const counts = state.result && typeof state.result === "object"
    ? Object.fromEntries(Object.entries(state.result).filter(([key, value]) =>
      /^[A-Za-z][A-Za-z0-9_]{0,80}$/.test(key) && Number.isFinite(value)))
    : undefined;
  return {
    found: true,
    pending: state.pending === true,
    status: allowedStatus.has(state.status) ? state.status : "unknown",
    queueState: allowedQueueState.has(state.queueState) ? state.queueState : "unknown",
    reason: state.reason === "manual" || state.reason === "scheduled" ? state.reason : "unknown",
    requestedAgeMs: ageMs(state.requestedAt, now),
    lastEnqueuedAgeMs: ageMs(state.lastEnqueuedAt, now),
    lastStartedAgeMs: ageMs(state.lastStartedAt, now),
    lastProgressAgeMs: ageMs(state.lastProgressAt, now),
    lastCompletedAgeMs: ageMs(state.lastCompletedAt, now),
    lastFailedAgeMs: ageMs(state.lastFailedAt, now),
    checkpoint: state.progressCheckpoint ? {
      phase: ["mapped", "unmapped", "calendar"].includes(state.progressCheckpoint.phase)
        ? state.progressCheckpoint.phase : "unknown",
      sequence: Number.isSafeInteger(state.progressCheckpoint.sequence)
        ? state.progressCheckpoint.sequence : null,
      observedAgeMs: ageMs(state.progressCheckpoint.observedAt, now),
    } : null,
    failure: state.failureContext ? {
      category: typeof state.failureContext.category === "string"
        && /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/.test(state.failureContext.category)
        ? state.failureContext.category : "unknown",
      stage: typeof state.failureContext.stage === "string"
        && /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/.test(state.failureContext.stage)
        ? state.failureContext.stage : null,
      status: Number.isInteger(state.failureContext.status) ? state.failureContext.status : null,
    } : null,
    unresolved: Number.isFinite(state.unresolved) ? state.unresolved : null,
    counts: counts || null,
  };
}

function parseWorkerLogRecord(message) {
  if (typeof message !== "string") return undefined;
  const trimmed = message.trim();
  const start = trimmed.indexOf("{");
  const candidates = [trimmed, ...(start > 0 ? [trimmed.slice(start)] : [])];
  for (const candidate of candidates) {
    let record;
    try { record = JSON.parse(candidate); } catch { continue; }
    for (let depth = 0; depth < 4 && record && typeof record === "object"; depth += 1) {
      if (typeof record.event === "string") return record;
      const nested = [record.record, record.message, record.log].find(value =>
        value && (typeof value === "string" || typeof value === "object"));
      if (typeof nested === "string") {
        try { record = JSON.parse(nested); } catch { break; }
      } else if (nested && typeof nested === "object") record = nested;
      else break;
    }
  }
  return undefined;
}

async function readWorkerEvents(state) {
  const prefix = process.env.RESOURCE_NAME_PREFIX;
  if (!prefix || !process.env.AWS_REGION) return { status: "not_configured", events: [] };
  const groups = [
    { name: `/aws/lambda/${prefix}-worker-production`, source: "worker" },
    { name: `/aws/lambda/${prefix}-reconciler-production`, source: "reconciler" },
  ];
  try {
    const startTime = Date.now() - 2 * 60 * 60 * 1000;
    const allowedEvents = [...workerEventAllowlist].map(event => `$.event = "${event}"`).join(" || ");
    const pattern = `{ ($.delivery.profile = "${profile}" || $.profile = "${profile}") && (${allowedEvents}) }`;
    const results = await Promise.all(groups.map(async group => {
      const events = [];
      let nextToken;
      for (let page = 0; page < 10; page += 1) {
        const response = await logEvents.send(new FilterLogEventsCommand({
          logGroupName: group.name,
          startTime,
          filterPattern: pattern,
          limit: 1000,
          nextToken,
        }));
        events.push(...(response.events || []));
        if (!response.nextToken || response.nextToken === nextToken) {
          nextToken = undefined;
          break;
        }
        nextToken = response.nextToken;
      }
      return { source: group.source, events, truncated: Boolean(nextToken) };
    }));
    const safeEvents = [];
    const reconciliationFindings = [];
    const projectionCounts = {};
    for (const result of results) {
      let parseable = 0;
      let allowlisted = 0;
      let profileMatched = 0;
      for (const entry of result.events) {
        const record = parseWorkerLogRecord(entry.message);
        if (!record) continue;
        parseable += 1;
        const delivery = record.delivery && typeof record.delivery === "object" ? record.delivery : {};
        if (!workerEventAllowlist.has(record.event)) continue;
        allowlisted += 1;
        if ((delivery.profile || record.profile) !== profile) continue;
        profileMatched += 1;
        if (isReconciliationFindingEvent(record.event)) {
          const [finding] = sanitizeReconciliationDiagnostics([{
            action: record.event,
            outcome: "conflict",
            reason: record.reason,
            taskId: record.taskId,
            eventId: record.eventId,
            seriesId: record.seriesId,
            recurrenceOwner: record.recurrenceOwner,
            detail: { mismatchCategories: record.mismatchCategories },
          }]).records;
          reconciliationFindings.push({
            timestamp: Number.isFinite(entry.timestamp) ? new Date(entry.timestamp).toISOString() : null,
            ...finding,
          });
        }
        const sqsDetails = record.sqs && typeof record.sqs === "object" ? record.sqs : {};
        const error = record.error && typeof record.error === "object" ? record.error : {};
        safeEvents.push({
          timestamp: Number.isFinite(entry.timestamp) ? new Date(entry.timestamp).toISOString() : null,
          source: result.source,
          event: record.event,
          deliveryKind: ["calendar", "todoist", "reconcile", "slack"].includes(delivery.kind) ? delivery.kind : null,
          generationMatchesCurrent: typeof delivery.reconcile?.generation === "string"
            && typeof state?.generation === "string" ? delivery.reconcile.generation === state.generation : null,
          deliveryIdMatchesCurrent: typeof delivery.deliveryId === "string"
            && typeof state?.lastDeliveryId === "string" ? delivery.deliveryId === state.lastDeliveryId : null,
          currentHasLastStartedDeliveryId: typeof state?.lastStartedDeliveryId === "string",
          currentLastStartedDeliveryMatches: typeof delivery.deliveryId === "string"
            && typeof state?.lastStartedDeliveryId === "string"
            ? delivery.deliveryId === state.lastStartedDeliveryId : null,
          currentHasLastStartedAt: typeof state?.lastStartedAt === "string",
          currentHasLastFailedAt: typeof state?.lastFailedAt === "string",
          currentStatePending: state?.pending === true,
          receiveCount: Number.isFinite(sqsDetails.receiveCount) ? sqsDetails.receiveCount : null,
          errorName: typeof error.name === "string" && /^[A-Za-z][A-Za-z0-9_]{0,59}$/.test(error.name) ? error.name : null,
          errorCode: typeof error.code === "string" && /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/.test(error.code) ? error.code : null,
          errorStatus: Number.isInteger(error.status) ? error.status : null,
        });
      }
      projectionCounts[result.source] = { parseable, allowlisted, profileMatched };
    }
    return {
      status: "readback_completed",
      events: safeEvents.sort((left, right) => (left.timestamp || "").localeCompare(right.timestamp || "")).slice(-100),
      reconciliationFindings: reconciliationFindings.slice(-50),
      reconciliationFindingCount: reconciliationFindings.length,
      reconciliationFindingsTruncated: reconciliationFindings.length > 50,
      matchedEventCounts: Object.fromEntries(results.map(result => [result.source, result.events.length])),
      projectionCounts,
      truncated: results.some(result => result.truncated),
    };
  } catch (error) {
    return {
      status: error?.name === "ResourceNotFoundException" ? "log_group_not_found" : "read_unavailable",
      events: [],
    };
  }
}

async function readback() {
  if (!profiles.has(profile)) throw new Error("A supported production profile is required");
  if (!process.env.STATE_TABLE_NAME || !process.env.AWS_REGION)
    throw new Error("Production state table and AWS region are required");
  const state = await new StateRepository().getReconciliationState(profile);
  const workerDiagnostics = await readWorkerEvents(state);
  const queues = {};
  for (const [name, url] of [["sync", process.env.SYNC_QUEUE_URL], ["dlq", process.env.SYNC_DLQ_URL]]) {
    if (!url) throw new Error("Production queue URLs are required");
    const response = await sqs.send(new GetQueueAttributesCommand({
      QueueUrl: url,
      AttributeNames: [
        "ApproximateNumberOfMessages",
        "ApproximateNumberOfMessagesNotVisible",
        "ApproximateNumberOfMessagesDelayed",
      ],
    }));
    const attributes = response.Attributes || {};
    queues[name] = {
      visible: Number(attributes.ApproximateNumberOfMessages || 0),
      inFlight: Number(attributes.ApproximateNumberOfMessagesNotVisible || 0),
      delayed: Number(attributes.ApproximateNumberOfMessagesDelayed || 0),
    };
  }
  return {
    status: "readback_completed",
    profile,
    observedAt: new Date().toISOString(),
    reconciliation: safeState(state, Date.now()),
    queues,
    workerDiagnostics,
  };
}

try {
  const result = await readback();
  await writeFile(resultFile, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result));
} catch (error) {
  const result = {
    status: "readback_failed",
    failure: error?.$metadata && typeof error.name === "string"
      && /^[A-Za-z][A-Za-z0-9]{0,60}$/.test(error.name) ? `aws_${error.name}` : "state_read_failed",
  };
  await writeFile(resultFile, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result));
  process.exitCode = 1;
}
