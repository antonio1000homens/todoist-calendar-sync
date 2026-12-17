import { writeFile } from "node:fs/promises";
import { GetQueueAttributesCommand, SQSClient } from "@aws-sdk/client-sqs";
import { StateRepository } from "../dist/repository.js";

const profiles = new Set(["antonio", "home", "work"]);
const profile = process.env.RECONCILIATION_STATE_PROFILE || "";
const resultFile = process.env.RECONCILIATION_STATE_RESULT_FILE || "reconciliation-state-readback.json";
const sqs = new SQSClient({});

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

async function readback() {
  if (!profiles.has(profile)) throw new Error("A supported production profile is required");
  if (!process.env.STATE_TABLE_NAME || !process.env.AWS_REGION)
    throw new Error("Production state table and AWS region are required");
  const state = await new StateRepository().getReconciliationState(profile);
  const queues = {};
  for (const [name, url] of [["sync", process.env.SYNC_QUEUE_URL], ["dlq", process.env.SYNC_DLQ_URL]]) {
    if (!url) throw new Error("Production queue URLs are required");
    const response = await sqs.send(new GetQueueAttributesCommand({
      QueueUrl: url,
      AttributeNames: [
        "ApproximateNumberOfMessages",
        "ApproximateNumberOfMessagesNotVisible",
        "ApproximateNumberOfMessagesDelayed",
        "ApproximateAgeOfOldestMessage",
      ],
    }));
    const attributes = response.Attributes || {};
    queues[name] = {
      visible: Number(attributes.ApproximateNumberOfMessages || 0),
      inFlight: Number(attributes.ApproximateNumberOfMessagesNotVisible || 0),
      delayed: Number(attributes.ApproximateNumberOfMessagesDelayed || 0),
      oldestMessageAgeSeconds: Number(attributes.ApproximateAgeOfOldestMessage || 0),
    };
  }
  return {
    status: "readback_completed",
    profile,
    observedAt: new Date().toISOString(),
    reconciliation: safeState(state, Date.now()),
    queues,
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
