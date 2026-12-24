import type { Context, SQSHandler, SQSRecord } from "aws-lambda";
import { createHash } from "node:crypto";
import { reconcileUnmappedCalendar } from "./calendar-reconciliation.js";
import { ManualInterventionService } from "./manual-intervention.js";
import {
  createBudgetedClientFactory,
  createObservedProviderClientFactory,
  defaultProviderClientFactory,
  isMutationBudgetExhausted,
  ReconciliationMutationBudget,
  type ProviderClientFactory,
} from "./mutation-budget.js";
import { OrphanRecoveringSynchronizer } from "./orphan-recovery.js";
import { ProjectAwareSynchronizer } from "./project-sync.js";
import { CalendarSyncAdmissionError, enqueueCalendarSync, enqueueDelivery, queuePendingRefresh, requestReconciliation } from "./queue.js";
import { SnapshotReconciler } from "./reconciliation.js";
import { ReconciliationItemError, reconciliationFailureDetails } from "./reconciliation-diagnostics.js";
import { CalendarSyncStartContentionError, StateRepository } from "./repository.js";
import { profiles, todoistToken } from "./config.js";
import { deliverPendingReconciliationOutcome } from "./reconciliation-outcomes.js";
import { processStatusInbox } from "./status-inbox.js";
import { Synchronizer } from "./sync.js";
import { todoistAccountIdentity, withTodoistInventoryScope, withTodoistCooldownStore } from "./providers.js";
import { logEvent } from "./observability.js";
import {
  MAX_SYNC_RECEIVES, failedDeliveryDisposition,
  providerRetryAfterMs, quarantineFailedRecord, shortenTransientRetryVisibility, transientRetryVisibilitySeconds,
} from "./sqs-failure-policy.js";
import type { Delivery, Profile, ReconciliationContinuation, TodoistWebhookPayload } from "./types.js";
import { decodeSlackInteractionDelivery, isSlackControlUserAllowed } from "./slack-interaction.js";

function log(event: string, detail: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ service: "todoist-calendar-sync-worker", event, ...detail }));
}

type ReconcileDelivery = Delivery & { kind: "reconcile"; reconcile: NonNullable<Delivery["reconcile"]> };

export function ensureReconciliationGeneration(delivery: ReconcileDelivery): ReconcileDelivery;
export function ensureReconciliationGeneration(delivery: Delivery): Delivery;
export function ensureReconciliationGeneration(delivery: Delivery): Delivery {
  if (delivery.kind !== "reconcile" || delivery.reconcile?.generation) return delivery;
  const digest = createHash("sha256").update(delivery.id).digest("hex").slice(0, 24);
  return {
    ...delivery,
    reconcile: {
      reason: delivery.reconcile?.reason || "manual",
      generation: `legacy-${delivery.profile}-${digest}`,
    },
  };
}

function serializeError(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { name: "Error", message: String(error) };
  const provider = error as Error & { status?: number; body?: string; code?: string; cause?: unknown };
  return {
    name: error.name,
    message: error.message,
    stack: error.stack,
    status: provider.status,
    code: provider.code,
    providerBody: provider.body?.slice(0, 2000),
    cause: provider.cause instanceof Error ? { name: provider.cause.name, message: provider.cause.message } : provider.cause,
    ...reconciliationFailureDetails(error),
  };
}

function deliverySummary(delivery: Delivery | undefined): Record<string, unknown> {
  if (!delivery) return {};
  const summary: Record<string, unknown> = {
    deliveryId: delivery.id,
    kind: delivery.kind,
    profile: delivery.profile,
    receivedAt: delivery.receivedAt,
    providerMetadata: delivery.headers,
  };
  if (delivery.orphan) summary.orphan = delivery.orphan;
  if (delivery.reconcile) summary.reconcile = delivery.reconcile;
  if (delivery.manual) {
    summary.manual = {
      decisionId: delivery.manual.decisionId,
      action: delivery.manual.action,
      command: delivery.manual.command,
      targetType: delivery.manual.targetType,
      targetId: delivery.manual.targetId,
      slackUserId: delivery.manual.slackUserId,
    };
  }
  if (delivery.kind === "todoist") {
    try {
      const payload = JSON.parse(delivery.body) as TodoistWebhookPayload;
      summary.todoist = {
        eventName: payload.event_name,
        taskId: payload.event_data?.id,
        projectId: payload.event_data?.project_id,
        updatedAt: payload.event_data?.updated_at,
        oldProjectId: payload.event_data_extra?.old_item?.project_id,
        updateIntent: payload.event_data_extra?.update_intent,
      };
    } catch {
      summary.todoist = { parseable: false, bodyBytes: Buffer.byteLength(delivery.body || "") };
    }
  }
  return summary;
}

function sqsSummary(record: SQSRecord): Record<string, unknown> {
  const sentTimestamp = Number(record.attributes.SentTimestamp);
  const receiveCount = Number(record.attributes.ApproximateReceiveCount || "1");
  return {
    messageId: record.messageId,
    messageGroupId: record.attributes.MessageGroupId,
    sequenceNumber: record.attributes.SequenceNumber,
    receiveCount,
    sentTimestamp: Number.isFinite(sentTimestamp) ? new Date(sentTimestamp).toISOString() : record.attributes.SentTimestamp,
    approximateAgeMs: Number.isFinite(sentTimestamp) ? Math.max(0, Date.now() - sentTimestamp) : undefined,
    bodyBytes: Buffer.byteLength(record.body || ""),
    expectedDlqAfterFailure: receiveCount >= MAX_SYNC_RECEIVES,
  };
}

async function scheduleOrphan(delivery: Delivery, eventId: string, taskId: string): Promise<void> {
  const message: Delivery = {
    ...delivery,
    id: `${delivery.id}:orphan:${eventId}:${taskId}`,
    kind: "orphan",
    orphan: { eventId, taskId, attempt: 2 },
  };
  await enqueueDelivery(message);
  log("orphan_recheck_enqueued", { ...deliverySummary(message), messageGroupId: `sync:${message.profile}` });
}

interface ReconciliationProcessingResult {
  continuationRequired: boolean;
  continuationQueued?: boolean;
}

/** Bound auto-renewals independently of candidate chunk size. Two retries
 * at an unchanged cursor allow a partial write to converge, but not an
 * endlessly expensive candidate or recurring prelude. */
export function boundedBudgetContinuation(
  previous: ReconciliationContinuation | undefined, next: ReconciliationContinuation, budgetStop: boolean,
): ReconciliationContinuation | undefined {
  const {budgetResumes=0,budgetStalls=0}=previous||{};
  if (!budgetStop) return {...next,...(budgetResumes ? {budgetResumes,budgetStalls:0} : {})};
  const progressed = next.phase !== (previous?.phase || "mapped")
    || (next.afterTaskId || "") > (previous?.afterTaskId || "")
    || (next.afterEventId || "") > (previous?.afterEventId || "");
  const stalls=progressed?0:budgetStalls+1;
  if (budgetResumes>=25 || stalls>2) return undefined;
  return {...next,budgetResumes:budgetResumes+1,budgetStalls:stalls};
}

async function enqueueReconciliationContinuation(
  delivery: Delivery,
  state: StateRepository,
  continuation: ReconciliationContinuation,
): Promise<Delivery> {
  if (!delivery.reconcile?.generation) throw new Error("Reconciliation continuation requires a generation");
  const next: Delivery = {
    ...delivery,
    id: `reconcile:${delivery.profile}:${delivery.reconcile.generation}:chunk:${continuation.sequence}`,
    receivedAt: new Date().toISOString(),
    headers: { ...delivery.headers, "x-todoist-calendar-sync-continuation": "true" },
    reconcile: {
      reason: delivery.reconcile.reason,
      generation: delivery.reconcile.generation,
      continuation,
      pendingRefreshRefs: delivery.reconcile.pendingRefreshRefs,
    },
  };
  await enqueueDelivery(next);
  await state.markReconciliationEnqueued(delivery.profile, delivery.reconcile.generation, next.id, {
    phase: continuation.phase, sequence: continuation.sequence, deliveryId: next.id,
    afterTaskId: continuation.afterTaskId, afterEventId: continuation.afterEventId,
    budgetResumes: continuation.budgetResumes, budgetStalls: continuation.budgetStalls,
    retryTaskId: continuation.retryTaskId, recurrence: continuation.recurrence,
  });
  return next;
}

export async function processReconciliation(
  delivery: ReconcileDelivery,
  state: StateRepository,
  clientFactory: ProviderClientFactory = defaultProviderClientFactory,
): Promise<ReconciliationProcessingResult> {
  return withTodoistInventoryScope(() => processReconciliationInScope(delivery, state, clientFactory));
}

async function processReconciliationInScope(
  delivery: ReconcileDelivery,
  state: StateRepository,
  clientFactory: ProviderClientFactory,
): Promise<ReconciliationProcessingResult> {
  delivery = ensureReconciliationGeneration(delivery);
  const mutationBudget = new ReconciliationMutationBudget();
  const budgetedClientFactory = createBudgetedClientFactory(mutationBudget, clientFactory);
  const reconciler = new SnapshotReconciler(
    state,
    budgetedClientFactory,
    undefined,
    (repairDelivery) => new ProjectAwareSynchronizer(state, undefined, budgetedClientFactory).process(repairDelivery),
    (profile, calendarInventory) => new Synchronizer(state, undefined, budgetedClientFactory).reconcile(profile, calendarInventory),
  );

  const { generation, reason, continuation } = delivery.reconcile;
  if (!await state.beginReconciliation(delivery.profile, generation, delivery.id)) {
    log("reconciliation_stale_or_completed_skipped", { ...deliverySummary(delivery) });
    return { continuationRequired: false };
  }

  const startedAt = Date.now();
  log("reconciliation_started", { ...deliverySummary(delivery), mutationBudget: mutationBudget.snapshot() });

  const deferContinuation = async (
    action: string,
    stage: "mapped_state" | "calendar_snapshot",
    detail: Record<string, unknown> = {},
  ): Promise<ReconciliationProcessingResult> => {
    const message = `${action}: ${stage}; reconciliation stopped and will retry on a fresh scheduled or manual run`;
    await state.recordReconciliationFailure(delivery.profile, generation, message);
    await state.audit(delivery.profile, action, {
      deliveryId: delivery.id,
      generation,
      reason,
      stage,
      mutationBudget: mutationBudget.snapshot(),
      ...detail,
    });
    log("reconciliation_continuation_required", {
      ...deliverySummary(delivery),
      reason,
      stage,
      action,
      mutationBudget: mutationBudget.snapshot(),
      durationMs: Date.now() - startedAt,
      continuation: "stopped; a fresh scheduled or manual run will retry after addressing the cause",
      ...detail,
    });
    return { continuationRequired: true };
  };

  if (!await state.mutationAllowed(delivery.profile)) {
    return deferContinuation("reconciliation_circuit_open_deferred", "mapped_state");
  }

  const deferForMutationBudget = async (
    stage: "mapped_state" | "calendar_snapshot",
    detail: Record<string, unknown> = {},
  ): Promise<ReconciliationProcessingResult> => deferContinuation(
    "reconciliation_mutation_budget_exhausted",
    stage,
    detail,
  );

  let snapshot;
  try {
    snapshot = continuation?.phase === "calendar" ? undefined : await reconciler.reconcile(delivery.profile, continuation);
  } catch (error) {
    const budgetError = isMutationBudgetExhausted(error) ? error
      : error instanceof Error && isMutationBudgetExhausted(error.cause) ? error.cause : undefined;
    if (!budgetError) throw error;
    // Recurrence prelude has no per-series cursor. Retry its fresh inventory
    // only within the same bounded no-progress policy; never fake completion.
    const next=boundedBudgetContinuation(continuation,{
      ...continuation, sequence:(continuation?.sequence||0)+1,phase:continuation?.phase||"mapped",
    },true);
    if (!next || budgetError.requested>budgetError.limit) return deferForMutationBudget("mapped_state", { budgetError: serializeError(budgetError) });
    try {
      await enqueueReconciliationContinuation(delivery,state,next);
      return { continuationRequired:false, continuationQueued:true };
    } catch (enqueueError) {
      return deferContinuation("reconciliation_chunk_enqueue_deferred","mapped_state",{enqueueError:serializeError(enqueueError)});
    }
  }

  if (snapshot?.continuation) {
    try {
      await state.addReconciliationProgress(delivery.profile, generation, snapshot.counts, {
        phase: continuation?.phase || "mapped", sequence: continuation?.sequence || 0, deliveryId: delivery.id,
        afterTaskId: continuation?.afterTaskId, afterEventId: continuation?.afterEventId,
        observedAt: new Date().toISOString(),
      }, snapshot.recurrence?.details);
      const planned = boundedBudgetContinuation(continuation,snapshot.continuation,Boolean(snapshot.budgetDeferred));
      if (!planned || snapshot.budgetCannotFit) return deferForMutationBudget("mapped_state",{continuation:snapshot.continuation});
      const next = await enqueueReconciliationContinuation(delivery, state, planned);
      await state.audit(delivery.profile, "reconciliation_chunk_queued", {
        deliveryId: delivery.id,
        generation,
        reason,
        processedCandidates: snapshot.processedCandidates,
        continuation: snapshot.continuation,
        nextDeliveryId: next.id,
        mutationBudget: mutationBudget.snapshot(),
      });
      log("reconciliation_chunk_queued", {
        ...deliverySummary(delivery),
        processedCandidates: snapshot.processedCandidates,
        nextDelivery: deliverySummary(next),
        mutationBudget: mutationBudget.snapshot(),
        durationMs: Date.now() - startedAt,
      });
      return { continuationRequired: false, continuationQueued: true };
    } catch (error) {
      return deferContinuation("reconciliation_chunk_enqueue_deferred", "mapped_state", {
        processedCandidates: snapshot.processedCandidates,
        continuation: snapshot.continuation,
        enqueueError: serializeError(error),
      });
    }
  }

  if (snapshot) await state.addReconciliationProgress(delivery.profile, generation, snapshot.counts, {
    phase: continuation?.phase || "mapped", sequence: continuation?.sequence || 0, deliveryId: delivery.id,
    afterTaskId: continuation?.afterTaskId, afterEventId: continuation?.afterEventId,
    observedAt: new Date().toISOString(),
  }, snapshot.recurrence?.details);
  if (mutationBudget.exhausted) {
    const planned=boundedBudgetContinuation(continuation,{phase:"calendar",sequence:(continuation?.sequence||0)+1},true);
    if (!planned) return deferForMutationBudget("mapped_state");
    try {
      await enqueueReconciliationContinuation(delivery,state,planned);
      return {continuationRequired:false,continuationQueued:true};
    } catch(error) {
      return deferContinuation("reconciliation_calendar_chunk_enqueue_deferred","calendar_snapshot",{enqueueError:serializeError(error)});
    }
  }

  const calendarRecovery = await reconcileUnmappedCalendar(
    delivery.profile,
    state,
    clientFactory,
    mutationBudget,
    continuation?.phase === "calendar" ? continuation : { phase: "calendar", sequence: continuation?.sequence || 0 },
  );
  await state.addReconciliationProgress(delivery.profile, generation, {
    calendar_scanned: calendarRecovery.scanned,
    calendar_imported: calendarRecovery.imported,
    calendar_rebound: calendarRecovery.rebound,
    calendar_conflicts: calendarRecovery.conflicts,
    calendar_blocked: calendarRecovery.blocked,
    calendar_skipped: calendarRecovery.skipped,
    // Report every provider write attempted in this reconciliation chunk,
    // including recurrence mapping and shared-correlation repairs performed
    // before the Calendar recovery phase.
    provider_mutations: mutationBudget.used,
  }, {
    phase: "calendar", sequence: continuation?.sequence || 0, deliveryId: delivery.id,
    afterTaskId: continuation?.afterTaskId, afterEventId: continuation?.afterEventId,
    observedAt: new Date().toISOString(),
  });

  if (calendarRecovery.circuitBlocked) return deferContinuation("reconciliation_calendar_snapshot_circuit_deferred", "calendar_snapshot", { calendarRecovery });
  if (calendarRecovery.continuation) {
    try {
      const planned = boundedBudgetContinuation(continuation,calendarRecovery.continuation,calendarRecovery.mutationCapReached);
      if (!planned || calendarRecovery.budgetCannotFit) return deferForMutationBudget("calendar_snapshot",{calendarRecovery});
      const next = await enqueueReconciliationContinuation(delivery, state, planned);
      await state.audit(delivery.profile, "reconciliation_chunk_queued", {
        deliveryId: delivery.id, generation, reason, continuation:planned,
        nextDeliveryId: next.id, phase: "calendar", calendarRecovery,
      });
      return { continuationRequired: false, continuationQueued: true };
    } catch (error) {
      return deferContinuation("reconciliation_calendar_chunk_enqueue_deferred", "calendar_snapshot", {
        calendarRecovery, enqueueError: serializeError(error),
      });
    }
  }

  // Exactly consuming the limit on the final completed event is success.
  // Expected per-item blocks contribute to needs_review, not circuit failure.
  if (calendarRecovery.mutationCapReached && calendarRecovery.scanned === 0) {
    return deferForMutationBudget("calendar_snapshot", { calendarRecovery });
  }

  const aggregate = (await state.getReconciliationState(delivery.profile))?.result || {};
  const unresolved = (aggregate.conflict || 0) + (aggregate.blocked || 0)
    + (aggregate.calendar_conflicts || 0) + (aggregate.calendar_blocked || 0);
  await state.completeReconciliation(delivery.profile, generation, unresolved, aggregate);
  log("reconciliation_completed", {
    ...deliverySummary(delivery),
    reason,
    calendarRecovery,
    mutationBudget: mutationBudget.snapshot(),
    durationMs: Date.now() - startedAt,
  });
  return { continuationRequired: false };
}

async function deliverReconciliationOutcome(state: StateRepository, manual: ManualInterventionService, profile: Profile, generation: string): Promise<void> {
  const current = await state.getReconciliationOutcome(profile, generation);
  if (!current?.notificationPending || !manual.enabled) return;
  try {
    await deliverPendingReconciliationOutcome(state, manual, current);
  } catch (error) {
    log("reconciliation_outcome_notification_failed", { profile, generation, error: serializeError(error) });
  }
}

export async function assertTodoistAccountNotCooling(
  profile: Profile,
  state: Pick<StateRepository, "getTodoistCooldown">,
  readToken: (profile: Profile) => Promise<string> = todoistToken,
): Promise<string> {
  const accountIdentity = todoistAccountIdentity(await readToken(profile));
  const cooldownUntil = await state.getTodoistCooldown(accountIdentity);
  if (cooldownUntil && cooldownUntil > Date.now()) {
    const error = new Error("Todoist account is in a shared rate-limit cooldown") as Error & {
      status: number; retryAfterMs: number; body: string; code: string;
    };
    error.status = 429;
    error.retryAfterMs = cooldownUntil - Date.now();
    error.body = '{"error_tag":"LIMITS_REACHED"}';
    error.code = "todoist_account_cooldown";
    throw error;
  }
  return accountIdentity;
}

const handleDeliveries = async (event: Parameters<SQSHandler>[0], context: Context) => {
  const failures: { itemIdentifier: string }[] = [];
  for (const record of event.Records) {
    const startedAt = Date.now();
    let delivery: Delivery | undefined;
    let state: StateRepository | undefined;
    let manual: ManualInterventionService | undefined;
    let meaningfulMutation = false;
    // Separate delivery-wide diagnostics from an in-flight Calendar item.
    let calendarItemMutationObserved: boolean | undefined;
    let earlierCalendarMutationUnverified = false;
    let earlierCalendarMutationObserved = false;
    let calendarMutationBlocked = false;
    let suppressCompletionReceipt = false;
    let calendarSyncGeneration: number | undefined;
    try {
      delivery = ensureReconciliationGeneration(JSON.parse(record.body) as Delivery);
      state = new StateRepository();
      manual = new ManualInterventionService();
      const identityRefs = { taskIds: new Set<string>(), eventIds: new Set<string>(), seriesIds: new Set<string>(), generation: delivery.reconcile?.generation };
      const collectIdentityRefs = (value: unknown, field = ""): void => {
        if (Array.isArray(value)) {
          if (field === "candidateTaskIds" || field === "taskIds") for (const id of value) if (typeof id === "string") identityRefs.taskIds.add(id);
          if (field === "candidateEventIds" || field === "eventIds") for (const id of value) if (typeof id === "string") identityRefs.eventIds.add(id);
          for (const item of value) collectIdentityRefs(item, field);
          return;
        }
        if (!value || typeof value !== "object") return;
        for (const [name, item] of Object.entries(value as Record<string, unknown>)) {
          if (typeof item === "string" && ["taskId", "providerTaskId", "linkedTaskId", "ownerTaskId", "discardedTaskId", "retainedTaskId"].includes(name)) identityRefs.taskIds.add(item);
          if (typeof item === "string" && ["eventId", "providerEventId", "masterEventId", "activeInstanceId", "occurrenceId", "selectedEventId"].includes(name)) identityRefs.eventIds.add(item);
          if (typeof item === "string" && name === "seriesId") identityRefs.seriesIds.add(item);
          collectIdentityRefs(item, name);
        }
      };
      if (delivery.kind === "todoist") {
        try { collectIdentityRefs(JSON.parse(delivery.body).event_data); } catch { /* malformed deliveries are retained for operator review */ }
      }
      if (delivery.kind === "orphan" && delivery.orphan) collectIdentityRefs(delivery.orphan);
      if (delivery.manual?.targetId) {
        if (delivery.manual.targetType === "task") identityRefs.taskIds.add(delivery.manual.targetId);
        if (delivery.manual.targetType === "event") identityRefs.eventIds.add(delivery.manual.targetId);
      }
      const markCompleted = () => suppressCompletionReceipt ? Promise.resolve() : state!.markDeliveryCompleted(delivery!.id, delivery!.profile, delivery!.kind, {
        taskIds: [...identityRefs.taskIds], eventIds: [...identityRefs.eventIds],
        seriesIds: [...identityRefs.seriesIds], generation: identityRefs.generation,
      });

      // Retain post-write mutation accounting for logging. Retry safety
      // additionally observes the provider boundary before a write is
      // attempted, since mapping writes may precede recordMutation.
      const recordMutation = state.recordMutation.bind(state);
      state.recordMutation = async (profile) => {
        // A provider write already succeeded before recordMutation was
        // invoked. If this DynamoDB accounting write throttles, the result is
        // ambiguous and must NOT be automatically replayed.
        meaningfulMutation = true;
        if (calendarItemMutationObserved !== undefined) calendarItemMutationObserved = true;
        await recordMutation(profile);
      };

      // Keep the normal audit record as the source of truth, then let the
      // manual-control observer turn only conflict/blocked outcomes into Slack
      // decisions. Notification failure never suppresses the underlying audit.
      const audit = state.audit.bind(state);
      state.audit = async (profile, action, detail) => {
        if (action === "todoist_erased_item_replay_suppressed"
          || action === "erasure_project_comment_replay_suppressed"
          || action === "erasure_replay_admission_suppressed") {
          suppressCompletionReceipt = true;
          identityRefs.taskIds.clear();
          identityRefs.eventIds.clear();
          identityRefs.seriesIds.clear();
        }
        collectIdentityRefs(detail);
        await audit(profile, action, detail);
        if (delivery && action !== "todoist_erased_item_replay_suppressed"
          && action !== "erasure_project_comment_replay_suppressed"
          && action !== "erasure_replay_admission_suppressed") {
          const observedCase = await manual?.observeAudit(delivery, profile, action, detail, state!);
          if (delivery.kind === "reconcile" && delivery.reconcile?.generation) {
            try {
              let linkedCase = observedCase;
              if (!linkedCase?.caseId) {
                try { linkedCase = await state!.getConflictIncidentCase(profile, action, detail) || linkedCase; }
                catch (error) {
                  log("reconciliation_case_link_lookup_failed", { profile, generation:delivery.reconcile.generation,
                    deliveryId:delivery.id, action, error:serializeError(error) });
                }
              }
              linkedCase ||= { caseStatus: "detector_unavailable" };
              await state!.recordReconciliationDiagnostic(profile, delivery.reconcile.generation, delivery.id, action, detail,
                linkedCase);
            } catch (error) {
              log("reconciliation_item_diagnostic_persist_failed", {
                profile, generation: delivery.reconcile.generation, deliveryId: delivery.id, action,
                error: serializeError(error),
              });
            }
          }
        }
      };

      // A Calendar delta must never advance its incremental cursor past changes
      // that were suppressed after the circuit opened mid-delivery. Track every
      // mutation gate result and withhold putSyncToken once a Calendar event is
      // blocked. Baseline establishment is unaffected because it does not call
      // mutationAllowed while applying provider changes.
      const mutationAllowed = state.mutationAllowed.bind(state);
      state.mutationAllowed = async (profile) => {
        const allowed = await mutationAllowed(profile);
        if (!allowed && delivery?.kind === "calendar") calendarMutationBlocked = true;
        return allowed;
      };
      const putSyncToken = state.putSyncToken.bind(state);
      state.putSyncToken = async (profile, token) => {
        if (delivery?.kind === "calendar" && calendarMutationBlocked) {
          log("calendar_sync_token_withheld_circuit_block", {
            awsRequestId: context.awsRequestId,
            delivery: deliverySummary(delivery),
            profile,
          });
          return;
        }
        await putSyncToken(profile, token);
      };

      log("delivery_started", {
        awsRequestId: context.awsRequestId,
        sqs: sqsSummary(record),
        delivery: deliverySummary(delivery),
      });

      if (await state.isDeliveryCompleted(delivery.id)) {
        log("delivery_duplicate_completed_skipped", {
          awsRequestId: context.awsRequestId,
          sqs: sqsSummary(record),
          delivery: deliverySummary(delivery),
        });
        continue;
      }

      if (delivery.kind === "calendar" && delivery.calendarSync) {
        calendarSyncGeneration = await state.startCalendarSync(delivery.profile, delivery.calendarSync.generation);
        if (calendarSyncGeneration === undefined) {
          await markCompleted();
          log("calendar_sync_duplicate_request_skipped", {
            awsRequestId: context.awsRequestId, profile: delivery.profile,
            generation: delivery.calendarSync.generation,
          });
          continue;
        }
      }

      if (delivery.slackInteraction) {
        const interaction = delivery.slackInteraction;
        delivery = decodeSlackInteractionDelivery(delivery);
        const userId = delivery.manual?.slackUserId || "";
        if (!isSlackControlUserAllowed(userId)) {
          log("slack_interaction_rejected", {
            awsRequestId: context.awsRequestId,
            deliveryId: delivery.id,
            reason: "user_not_allowlisted",
            allowlistConfigured: String(process.env.SLACK_CONTROL_ALLOWED_USER_IDS || "").split(",").some((id) => Boolean(id.trim())),
          });
          continue;
        }
        log("slack_interaction_decoded", {
          awsRequestId: context.awsRequestId,
          deliveryId: delivery.id,
          schemaVersion: interaction.schemaVersion,
          interactionType: interaction.type,
          profile: delivery.profile,
        });
      }

      if (delivery.kind === "manual") {
        if (delivery.manual?.command === "show_status") {
          await processStatusInbox(delivery, state);
        } else {
          await manual.processManualDelivery(delivery, state);
        }
        await markCompleted();
        log("manual_delivery_completed", {
          awsRequestId: context.awsRequestId,
          durationMs: Date.now() - startedAt,
          delivery: deliverySummary(delivery),
        });
        continue;
      }

      if (delivery.kind === "reconcile") {
        const reconcileDelivery = ensureReconciliationGeneration(delivery as ReconcileDelivery);
        delivery = reconcileDelivery;
        const reconciliation = await processReconciliation(reconcileDelivery, state);
        if (!reconciliation.continuationRequired && !reconciliation.continuationQueued && delivery.reconcile?.generation) {
          const current = await state.getReconciliationState(delivery.profile);
          if (current?.generation === delivery.reconcile.generation && !current.pending) {
            const pending = current.pendingRefreshRefs || [];
            const followUp = current.followUpRefreshRefs || [];
            const followUpKeys = new Set(followUp.map(ref => `${ref.profile}:${ref.side}:${ref.id}`));
            // A ref requested after this reconciliation started may also be in
            // this generation. Keep its marker intact so the required fresh
            // pass can observe it even if this run already passed its cursor.
            const clearNow = pending.filter(ref => !followUpKeys.has(`${ref.profile}:${ref.side}:${ref.id}`));
            if(clearNow.length) await state.clearPendingRefresh(clearNow);
            const refreshCandidates = [...new Map([...pending,...followUp].map(ref=>[`${ref.profile}:${ref.side}:${ref.id}`,ref])).values()];
            const stillPending = refreshCandidates.length ? await state.pendingRefreshRefs(refreshCandidates) : [];
            const byProfile = new Map<Profile,typeof stillPending>();
            for(const ref of stillPending){const group=byProfile.get(ref.profile)||[];group.push(ref);byProfile.set(ref.profile,group);}
            for(const [profile,refs] of byProfile){
              const requested=await queuePendingRefresh(state,profile,refs);
              if(requested.enqueueError) log("pending_refresh_enqueue_deferred",{profile,enqueueError:requested.enqueueError,generation:requested.generation,referenceCount:refs.length});
            }
          }
          await deliverReconciliationOutcome(state, manual, delivery.profile, delivery.reconcile.generation);
        }
        if (!reconciliation.continuationRequired) {
          await markCompleted();
          log(reconciliation.continuationQueued ? "delivery_completed_with_queued_continuation" : "delivery_completed", {
            awsRequestId: context.awsRequestId,
            durationMs: Date.now() - startedAt,
            delivery: deliverySummary(delivery),
            continuationQueued: reconciliation.continuationQueued || false,
          });
        } else {
          log("delivery_completed_with_deferred_continuation", {
            awsRequestId: context.awsRequestId,
            durationMs: Date.now() - startedAt,
            delivery: deliverySummary(delivery),
            completedDeliveryMarkerWritten: false,
          });
        }
        continue;
      }

      if (delivery.kind === "repair") {
        // Legacy repair messages contain a preview/decision operation that
        // may no longer describe provider state. Replace them with an ordinary
        // full reconciliation, which re-reads exact live provider IDs and
        // performs automatic repair without replaying stale reviewed actions.
        const request = await requestReconciliation(state, delivery.profile, "scheduled", undefined, {
          requester: "scheduled",
        });
        if (request.enqueueError) throw new Error("Unable to enqueue fresh reconciliation for a legacy repair delivery");
        await markCompleted();
        log("legacy_repair_replaced_by_reconciliation", {
          awsRequestId: context.awsRequestId, profile: delivery.profile,
          queued: request.queued, coalesced: request.coalesced,
        });
        continue;
      }

      const hadCalendarToken = delivery.kind === "calendar"
        ? Boolean(await state.getSyncToken(delivery.profile))
        : true;

      if (delivery.kind === "calendar" && !await state.mutationAllowed(delivery.profile)) {
        await state.audit(delivery.profile, "calendar_delivery_deferred_circuit_open", {
          deliveryId: delivery.id,
          providerMetadata: delivery.headers,
        });
        log("calendar_delivery_deferred_circuit_open", {
          awsRequestId: context.awsRequestId,
          delivery: deliverySummary(delivery),
          reconciliationRequired: true,
          syncTokenAdvanced: false,
        });
        await manual.alertReconciliationNeeded(
          delivery.profile, `circuit:${delivery.id}`, undefined,
          "Calendar changes were deferred because the mutation circuit is open. Request reconciliation manually after the circuit cools down.",
        );
        if (calendarSyncGeneration !== undefined) {
          const followUpNeeded = await state.completeCalendarSync(delivery.profile, calendarSyncGeneration);
          if (followUpNeeded) await enqueueCalendarSync(state, delivery.profile);
        }
        await markCompleted();
        continue;
      }

      // An ambiguous linked Calendar identity is not resolved by this delivery.
      // Let the existing failure/retry/quarantine flow retain the original
      // payload (including deletes), rather than acknowledging lost work.
      // Track *attempted* provider writes before entering the provider method.
      // Project/orphan/sync paths may persist mappings or recurrence state
      // before calling recordMutation, so that signal alone is too late to
      // decide that SQS replay is safe after a DynamoDB throttle.
      if (delivery.kind === "calendar") calendarItemMutationObserved = false;
      const observedClientFactory = createObservedProviderClientFactory(() => {
        meaningfulMutation = true;
        if (calendarItemMutationObserved !== undefined) calendarItemMutationObserved = true;
      });
      await withTodoistInventoryScope(() =>
        new OrphanRecoveringSynchronizer(state, scheduleOrphan, observedClientFactory, replayVerified => {
          if (calendarItemMutationObserved !== undefined) {
            if (calendarItemMutationObserved) earlierCalendarMutationObserved = true;
            if (calendarItemMutationObserved && !replayVerified) earlierCalendarMutationUnverified = true;
            calendarItemMutationObserved = false;
          }
        }).process(delivery!));

      if (calendarSyncGeneration !== undefined) {
        const followUpNeeded = await state.completeCalendarSync(delivery.profile, calendarSyncGeneration);
        if (followUpNeeded) await enqueueCalendarSync(state, delivery.profile);
      }

      if (delivery.kind === "calendar" && delivery.headers["x-calendar-sync-cursor-expired"] === "true") {
        await state.audit(delivery.profile, "calendar_sync_cursor_expired_reconciliation_needed", { deliveryId: delivery.id });
        await manual.alertReconciliationNeeded(
          delivery.profile,
          `cursor:${delivery.id}`,
          undefined,
          "The Calendar incremental sync cursor expired. The event batch was baselined, which cannot detect earlier missed changes. Request a guarded reconciliation manually.",
        );
      }

      if (delivery.kind === "calendar" && calendarMutationBlocked) {
        await manual.alertReconciliationNeeded(
          delivery.profile, `blocked:${delivery.id}`, undefined,
          "A Calendar event could not be repaired because the mutation circuit opened, and the sync cursor was withheld. Request a guarded reconciliation manually after the circuit cools down.",
        );
      }

      if (delivery.kind === "calendar" || delivery.kind === "todoist") log("incremental_sync_completed", {
        awsRequestId: context.awsRequestId, delivery: deliverySummary(delivery), meaningfulMutation,
        baselineRecovery: delivery.kind === "calendar" && !hadCalendarToken, calendarMutationBlocked,
      });

      await markCompleted();
      log("delivery_completed", {
        awsRequestId: context.awsRequestId,
        durationMs: Date.now() - startedAt,
        delivery: deliverySummary(delivery),
      });
    } catch (error) {
      if (suppressCompletionReceipt) {
        failures.push({ itemIdentifier: record.messageId });
        continue;
      }
      if (delivery?.kind === "calendar" && delivery.calendarSync && error instanceof CalendarSyncStartContentionError) {
        // No running claim or provider cursor was acquired. Retain this FIFO
        // delivery for retry; never fail somebody else's running generation.
        // If SQS eventually redrives it, the existing dispatch lease expires
        // and scheduled admission can recover the still-dirty generation.
        log("calendar_sync_start_contention_retry", {
          profile: delivery.profile, generation: delivery.calendarSync.generation,
          error: serializeError(error),
        });
        failures.push({ itemIdentifier: record.messageId });
        continue;
      }
      if (delivery?.kind === "calendar" && delivery.calendarSync && error instanceof CalendarSyncAdmissionError) {
        // Provider processing and its cursor commit already succeeded. Keep
        // the original FIFO request retryable so it can re-admit the durable
        // follow-up generation after the SQS outage clears.
        log("calendar_sync_followup_admission_retry", {
          profile: delivery.profile, generation: delivery.calendarSync.generation,
          error: serializeError(error),
        });
        failures.push({ itemIdentifier: record.messageId });
        continue;
      }
      const receiveCount = Math.max(1, Number(record.attributes?.ApproximateReceiveCount || "1") || 1);
      const retryAfterMs = providerRetryAfterMs(error);
      // The actual Todoist request boundary persists credential-specific
      // cooldowns. Calendar Retry-After hints only affect FIFO visibility.
      const disposition = failedDeliveryDisposition(error, delivery, meaningfulMutation, receiveCount,
        earlierCalendarMutationUnverified ? true : calendarItemMutationObserved,
        earlierCalendarMutationObserved);
      if (disposition.kind === "retry_fifo") {
        // SQS retains the same payload at the head of the original profile
        // group; no new message is enqueued and no completion receipt is
        // written. A short visibility backoff is optional: an API outage
        // leaves the original, longer queue visibility timeout in force.
        try {
          await shortenTransientRetryVisibility(record, receiveCount, retryAfterMs);
        } catch (visibilityError) {
          log("transient_retry_visibility_fallback", {
            delivery: deliverySummary(delivery),
            error: serializeError(visibilityError),
          });
        }
        log("delivery_transient_retry_scheduled", {
          delivery: deliverySummary(delivery),
          sqs: sqsSummary(record),
          reason: disposition.reason,
          receiveCount,
          maxReceiveCount: MAX_SYNC_RECEIVES,
          targetVisibilitySeconds: transientRetryVisibilitySeconds(receiveCount, retryAfterMs),
          error: serializeError(error),
        });
        failures.push({ itemIdentifier: record.messageId });
        continue;
      }
      if (delivery?.kind === "reconcile" && delivery.reconcile?.generation && state) {
        await state.recordReconciliationFailure(
          delivery.profile,
          delivery.reconcile.generation,
          error instanceof Error ? error.message : String(error),
          error instanceof ReconciliationItemError ? {
            category: error.cleanupConflict ? `deletion_cleanup_${error.cleanupConflict}`
              : error.providerReason || (error.status ? `provider_http_${error.status}` : "provider_item_failure"),
            stage: error.stage, status: error.status, taskId: error.taskId, eventId: error.eventId, seriesId: error.seriesId,
          } : undefined,
        ).catch((stateError: unknown) => {
          console.error(JSON.stringify({
            service: "todoist-calendar-sync-worker",
            event: "reconciliation_failure_state_write_failed",
            delivery: deliverySummary(delivery),
            error: serializeError(stateError),
          }));
        });
        if (manual) await deliverReconciliationOutcome(state, manual, delivery.profile, delivery.reconcile.generation).catch((notifyError: unknown) => {
          log("reconciliation_outcome_notification_retry_deferred", { profile: delivery?.profile, generation: delivery?.reconcile?.generation, error: serializeError(notifyError) });
        });
      }

      // Reconciliation already has a run-level outcome. Create an actionable
      // review incident only when the failing item is actually identified.
      if (delivery?.kind !== "reconcile" || error instanceof ReconciliationItemError) await manual?.reportDeliveryFailure(delivery, error).catch((manualError: unknown) => {
        console.error(JSON.stringify({
          service: "todoist-calendar-sync-worker",
          event: "manual_failure_notification_failed",
          delivery: deliverySummary(delivery),
          error: serializeError(manualError),
        }));
      });

      // Once the bounded source attempts are exhausted, SQS's native redrive
      // handles the original message. For nonretryable/ambiguous failures,
      // explicitly copy the ORIGINAL payload to the DLQ and return success
      // only after the durable handoff is confirmed. If handoff fails,
      // return batchItemFailures: SQS retains the source for another attempt.
      let quarantined = false;
      if (disposition.reason !== "retries_exhausted" && delivery) {
        try {
          await quarantineFailedRecord(record, delivery.profile);
          quarantined = true;
        } catch (handoffError) {
          log("delivery_dlq_handoff_failed_source_retained", {
            delivery: deliverySummary(delivery),
            sqs: sqsSummary(record),
            error: serializeError(handoffError),
          });
        }
      }
      // Hold a terminal Calendar generation only after its original payload is
      // durably in the DLQ, or when SQS is applying its configured native
      // redrive. If DLQ handoff fails, keep the source generation resumable.
      if (delivery?.kind === "calendar" && delivery.calendarSync && state
        && calendarSyncGeneration !== undefined && (quarantined || disposition.reason === "retries_exhausted")) {
        await state.failCalendarSync(delivery.profile, calendarSyncGeneration).catch((stateError: unknown) => {
          log("calendar_sync_failure_state_write_failed", {
            profile: delivery?.profile, generation: delivery?.calendarSync?.generation,
            error: serializeError(stateError),
          });
        });
      }
      console.error(JSON.stringify({
        service: "todoist-calendar-sync-worker",
        event: "delivery_failed_for_dlq",
        awsRequestId: context.awsRequestId,
        durationMs: Date.now() - startedAt,
        sqs: sqsSummary(record),
        delivery: deliverySummary(delivery),
        error: serializeError(error),
        dlqPolicy: {
          maxReceiveCount: MAX_SYNC_RECEIVES,
          disposition: disposition.reason,
          action: quarantined ? "durable_handoff_acknowledge_source"
            : disposition.reason === "retries_exhausted" ? "native_sqs_redrive"
              : "retain_source_until_handoff_or_redrive",
        },
      }));
      if (!quarantined) failures.push({ itemIdentifier: record.messageId });
    } finally { /* SQS FIFO serializes normal deliveries by profile. */ }
  }
  return { batchItemFailures: failures };
};

export const handler: SQSHandler = async (event, context) =>
  process.env.NODE_ENV === "test" ? handleDeliveries(event, context)
    : withTodoistCooldownStore(new StateRepository(), () => handleDeliveries(event, context));
