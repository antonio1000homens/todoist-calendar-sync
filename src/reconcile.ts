import type { Handler } from "aws-lambda";
import { ManualInterventionService } from "./manual-intervention.js";
import { reconciliationRunStatus, StateRepository } from "./repository.js";
import { deliverPendingReconciliationOutcome } from "./reconciliation-outcomes.js";
import { ManualDecisionStore } from "./manual-intervention.js";
import { ReviewStore } from "./review-store.js";
import { acquireProfileAdmissionLease } from "./erasure-protocol.js";
import type { Profile } from "./types.js";
import { requestReconciliation } from "./queue.js";
import { inspectQueueHealth } from "./queue-health.js";
import { DAILY_RECONCILIATION_REQUESTER, dailyReconciliationDue, reconciliationTrigger, healthMaintenanceDue } from "./reconciliation-schedule.js";

const profileList: Profile[] = ["home", "antonio", "work"];
const QUEUED_ALERT_MS = 10 * 60_000;
const RUNNING_ALERT_MS = 15 * 60_000;

function log(event: string, detail: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ service: "todoist-calendar-sync-health", event, ...detail }));
}

/** Inspect health and retry notifications under profile admission fences; never enqueue a full reconciliation. */
export async function checkReconciliationHealth(
  state: StateRepository, manual: ManualInterventionService, profiles: Profile[] = profileList,
  lookupBudget: { deadlineAtMs?: number; requestId?: string } = {},
  acquireWriteLease: (profile:Profile)=>Promise<()=>Promise<void>> = acquireProfileAdmissionLease,
  maintenanceDue = true,
): Promise<void> {
  for (const profile of profiles) {
    let releaseLease:(()=>Promise<void>)|undefined;
    try {
      // On light ticks the only unfenced operation is a strongly consistent,
      // read-only preflight. Idle profiles need no lease or outbox/index query.
      // Any admitted work must re-read under the fence before acting.
      if (!maintenanceDue) {
        const observed = await state.getReconciliationState(profile);
        if (!observed?.pending && !observed?.notificationPending) continue;
      }
      releaseLease=await acquireWriteLease(profile);
      const current = await state.getReconciliationState(profile);
      const runMaintenance = maintenanceDue || Boolean(current?.notificationPending);
      // Notifications belong to generations, so a new run cannot hide an
      // undelivered outcome from an earlier one.
      if (manual.enabled && runMaintenance) {
        if (current?.notificationPending) await state.preserveReconciliationOutcome(current);
        const outcomes = await state.listPendingReconciliationOutcomes(profile);
        for (const outcome of outcomes) {
          try {
            await deliverPendingReconciliationOutcome(state, manual, outcome);
          } catch (error) {
            log("outcome_notification_retry_failed", { profile, generation: outcome.generation, error: error instanceof Error ? error.message : String(error) });
          }
        }
        const reviewStore = new ReviewStore();
        for (const operation of await reviewStore.pendingNotifications(profile)) {
          try {
            const reviewCase = await reviewStore.getCase(operation.preview.intent.caseId);
            const decisionId = reviewCase?.decision?.decisionId;
            const decision = decisionId ? await new ManualDecisionStore().get(decisionId) : undefined;
            const status = operation.status === "succeeded" ? "Succeeded"
              : operation.status === "needs_review" ? "Needs review" : "Failed";
            const text = operation.notificationText || status + ": " + (operation.verified?.length || 0) + " pairs verified"
              + (operation.error ? ". " + operation.error : "");
            const replyTs = await manual.deliverReconciliationOutcome(
              decision?.slackChannelId, decision?.slackMessageTs, operation.notificationReplyTs, text,
            );
            await reviewStore.completeNotification(operation.id, replyTs);
          } catch (error) {
            log("repair_outcome_notification_retry_failed", { profile, operationId:operation.id, error:error instanceof Error ? error.message : String(error) });
          }
        }
      }
      if (!current) continue;
      const runStatus = reconciliationRunStatus(current);
      const active = current.pending && ["queued", "running", "failed"].includes(runStatus);
      const last = runStatus === "running"
        ? current.lastProgressAt || current.lastStartedAt
        : current.lastEnqueuedAt || current.requestedAt;
      const ageMs = last ? Date.now() - Date.parse(last) : Number.POSITIVE_INFINITY;
      const threshold = runStatus === "running" ? RUNNING_ALERT_MS : QUEUED_ALERT_MS;
      const stale = runStatus === "failed" || ageMs >= threshold;
      // Sweep older stuck incidents every maintenance tick and before a new
      // alert; never delay a newly detected stall until the next sweep.
      if (runMaintenance || (active && stale && !current.lastHealthAlertAt && manual.enabled)) {
        await manual.retireStaleReconciliationIncidents(profile,current.generation,current.pending,lookupBudget);
      }
      if (!active) continue;

      if (!stale) {
        if (current.lastHealthAlertAt) await state.clearReconciliationHealthAlert(profile, current.generation);
        continue;
      }
      if (current.lastHealthAlertAt || !manual.enabled) continue;

      const statusCode = current.lastError?.match(/\bHTTP\s+(\d{3})\b/i)?.[1];
      const failureCategory = runStatus !== "failed" ? undefined : current.failureContext?.category
        || (/timeout|timed out/i.test(current.lastError || "") ? "timeout"
          : /queue|enqueue|sqs/i.test(current.lastError || "") ? "queue_failure"
            : statusCode ? `provider_http_${statusCode}` : "worker_failure");
      const classifiedStatus = statusCode || failureCategory?.match(/(?:provider_http_)(\d{3})/)?.[1];
      const failureSummary = failureCategory === "timeout" ? "A worker operation timed out."
        : failureCategory === "queue_failure" ? "A queue handoff failed."
          : failureCategory === "deletion_cleanup_identity_conflict" ? "Verified deletion cleanup found conflicting stored identities."
          : failureCategory === "deletion_cleanup_transaction_conflict" ? "Verified deletion cleanup hit a transaction conflict."
          : classifiedStatus ? `A provider request returned HTTP ${classifiedStatus}.`
            : runStatus === "failed" ? "The worker recorded a failure; the underlying cause is not classified." : undefined;
      const detail = runStatus === "failed"
        ? `${failureSummary} A fresh generation is required after addressing the cause.`
        : `${runStatus} for ${Math.floor(ageMs / 60_000)} minutes without a recorded progress update. This monitor observation does not identify why progress stopped.`;
      const diagnostic = {
        reconciliationGeneration: current.generation,
        reconciliationStatus: runStatus,
        reconciliationPending: current.pending,
        requestedAt: current.requestedAt,
        lastEnqueuedAt: current.lastEnqueuedAt,
        lastStartedAt: current.lastStartedAt,
        lastProgressAt: current.lastProgressAt,
        lastCompletedAt: current.lastCompletedAt,
        lastFailedAt: current.lastFailedAt,
        reconciliationResult: current.result,
        progressCheckpoint: current.progressCheckpoint,
        nextContinuation: current.nextContinuation,
        lastDeliveryId: current.lastDeliveryId,
        lastStartedDeliveryId: current.lastStartedDeliveryId,
        queueState: current.queueState || "unknown",
        queueStateNote: "Queue acceptance is recorded when available; current SQS and DLQ state is reported separately by queue health monitoring.",
        failureCategory,
        failureSummary,
        failureContext: current.failureContext,
        incidentClassification: runStatus === "failed" ? "worker_failure" : "monitor_stall",
        observedAt: new Date().toISOString(),
      };
      const delivered = await manual.alertReconciliationNeeded(profile, current.generation, current.slackChannelId, detail, diagnostic);
      if (!delivered) continue;
      await state.markReconciliationHealthAlert(profile, current.generation);
      log("reconciliation_health_alerted", { profile, generation: current.generation, status: runStatus, ageMs });
    } catch (error) {
      console.error(JSON.stringify({
        service: "todoist-calendar-sync-health", event: "profile_health_check_failed", profile,
        error: error instanceof Error ? error.message : String(error),
      }));
    } finally {
      try { await releaseLease?.(); }
      catch(error) { console.error(JSON.stringify({service:"todoist-calendar-sync-health",event:"profile_admission_release_failed",profile,
        error:error instanceof Error?error.message:String(error)})); }
    }
  }
}

/** Daily admission checks are separate from health checks and queue monitoring. */
export async function requestDailyReconciliations(
  state: Pick<StateRepository, "getReconciliationState">,
  profiles: Profile[],
  acquireWriteLease: (profile: Profile) => Promise<() => Promise<void>>,
  schedule: (profile: Profile) => Promise<unknown>,
  now = Date.now(),
): Promise<void> {
  for (const profile of profiles) {
    try {
      const release = await acquireWriteLease(profile);
      let due: boolean;
      try {
        due = dailyReconciliationDue(await state.getReconciliationState(profile), now);
      } finally {
        await release();
      }
      // The request path also checks the daily guard against current state.
      if (!due) continue;
      const result = await schedule(profile) as { queued?: boolean; coalesced?: boolean; enqueueError?: string };
      log("scheduled_reconciliation_requested", {
        profile, queued: result.queued === true, coalesced: result.coalesced === true,
        enqueueFailed: Boolean(result.enqueueError),
      });
    } catch {
      log("scheduled_reconciliation_request_failed", { profile });
    }
  }
}

export const handler: Handler = async (event, context) => {
  const mode = reconciliationTrigger(event);
  if (mode === "ignore") return;
  if (mode === "daily") {
    const state = new StateRepository();
    await requestDailyReconciliations(state, profileList, acquireProfileAdmissionLease, profile =>
      requestReconciliation(state, profile, "scheduled", undefined, { requester: DAILY_RECONCILIATION_REQUESTER }));
    return;
  }
  log("reconciliation_health_check", { awsRequestId: context.awsRequestId, profiles: profileList });
  const remainingMs = typeof context.getRemainingTimeInMillis === "function" ? context.getRemainingTimeInMillis() : 25_000;
  const deadlineAtMs = Date.now() + Math.max(0, remainingMs - 4_000);
  const state = new StateRepository();
  const queueHealth = inspectQueueHealth(AbortSignal.timeout(Math.max(1, Math.min(10_000, remainingMs - 4_000)))).catch(() => {
    // SDK/Slack exceptions may contain credentials, URLs or provider payloads.
    console.error(JSON.stringify({ service: "todoist-calendar-sync-health", event: "queue_health_check_failed" }));
  });
  await checkReconciliationHealth(state, new ManualInterventionService(), profileList, {
    deadlineAtMs,
    requestId: context.awsRequestId,
  }, acquireProfileAdmissionLease, healthMaintenanceDue(event));
  await queueHealth;
};
