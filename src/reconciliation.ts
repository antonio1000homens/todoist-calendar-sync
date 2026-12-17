import { createHash } from "node:crypto";
import {defaultProviderClientFactory} from "./mutation-budget.js";
import { DeleteCommand, GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { documentClient } from "./dynamodb-capacity.js";
import { ReviewStore, reviewHash } from "./review-store.js";
import { cancelledOccurrenceMasterId, verifyCancelledSeries, verifyCancelledSeriesInstances } from "./verified-deletion.js";
import { googleCredentials, profileForTodoistProject, profiles, todoistToken } from "./config.js";
import { buildProjectMappingIndex, deleteMappingComments, mappingFromProjectMappingComment, parseMappingComment } from "./mapping-comments.js";
import { ProjectAwareSynchronizer } from "./project-sync.js";
import { AmbiguousCalendarLinkError, GoogleCalendar, Todoist } from "./providers.js";
import { StateRepository } from "./repository.js";
import { reviewCaseEvidenceIds } from "./deleted-review-identities.js";
import { isMutationBudgetExhausted } from "./mutation-budget.js";
import { CalendarDurationConflictError, ProviderMappingInventoryError, ReconciliationItemError, VerifiedDeletionCleanupError, reconciliationFailureDetails, type ReconciliationFailureContext } from "./reconciliation-diagnostics.js";
import { normalizedText } from "./security.js";
import { compatibleCalendarCandidateOwnerConflicts, discoverCompatibleCalendarCandidates, hasCanonicalState, startsMatch, Synchronizer, toCalendarEvent, toTodoistTask } from "./sync.js";
import { calendarRecurrenceMatchesTodoist, todoistRecurrenceToRrule } from "./todoist-recurrence.js";
import { recoveryPolicyForTask, recoveryReceiptMatchesTask } from "./cancelled-mapping-recovery-policy.js";
import { logEvent } from "./observability.js";
import { hasLegacyRawMetadata, mirroredMetadataMatches, providerSyncBaseline } from "./provider-sync-baseline.js";
import { historicalOccurrenceCompletionIdentityFailure } from "./historical-occurrence-completion.js";
import { COMPLETED_TASK_GRACE_MS, terminalCompletionDecision } from "./completed-history-policy.js";
import { finiteSeriesHasNoFutureLiveInstances } from "./terminal-series-retirement.js";
import type { CalendarEvent, Delivery, Mapping, Profile, ProviderSyncBaseline, ReconciliationContinuation,
  CompletedCalendarProjection, RecurrenceReconciliationSummary, TodoistTask } from "./types.js";

interface TodoistCanonicalState {
  content: string;
  description: string;
  due: {
    date: string | null;
    datetime: string | null;
    timezone: string | null;
    isRecurring: boolean;
  } | null;
  recurrence: string | null;
}

// The reconciled Calendar projection deliberately excludes end/duration:
// Todoist has no equivalent, so end-only edits cannot count as Calendar-side
// changes or trigger a both-sides-changed conflict.
interface CalendarCanonicalState {
  status: string;
  summary: string;
  description: string;
  start: { date: string | null; dateTime: string | null; timeZone: string | null } | null;
  recurrence: string[] | null;
}

export interface ReconciliationBaseline {
  todoist: TodoistCanonicalState;
  calendar: CalendarCanonicalState;
  updatedAt: string;
}

interface ReconciliationStore {
  listMappings?(profile: Profile): Promise<Mapping[]>;
  getBaseline(profile: Profile, taskId: string): Promise<ReconciliationBaseline | undefined>;
  putBaseline(profile: Profile, taskId: string, task: TodoistTask, event: CalendarEvent): Promise<void>;
  deleteBaseline(profile: Profile, taskId: string): Promise<void>;
  readCompletedCalendarProjectionPair?(profile: Profile, taskId: string, eventId: string): Promise<{
    event?: Record<string, unknown>; task?: Record<string, unknown>;
  }>;
  retireVerifiedCompletedStandaloneMapping?(mapping: Mapping, completedAt: string, baselineUpdatedAt?: string,
    reservationToken?: string, freshTerminal?: boolean): Promise<boolean>;
  retireVerifiedCompletedOccurrenceMapping?(mapping: Mapping, completedAt: string, reservationToken: string,
    terminalFiniteSeriesNoFuture?: boolean): Promise<boolean>;
  invalidateReopenedOccurrenceCompletion?(profile:Profile,taskId:string,eventId:string,seriesId:string,
    masterEventId:string,originalStart:string,reopenedAt:string):Promise<void>;
  retireConfirmedOrphanStandaloneMapping?(mapping: Mapping, firstAbsentAt: string, calendarVersion: string,
    baselineUpdatedAt?: string, reservationToken?: string): Promise<boolean>;
  beginMappingRetirement?(mapping: Mapping, input: { kind: "completed" | "occurrence" | "orphan" | "series";
    completedAt?: string; firstAbsentAt?: string; calendarVersion?: string; freshTerminal?: boolean }): Promise<string | undefined>;
  endMappingRetirement?(taskId: string, token: string): Promise<void>;
  getTodoistSyncCursor?(profile: Profile): Promise<string | undefined>;
  saveTodoistSyncCursor?(profile: Profile, expected: string | undefined, next: string): Promise<void>;
  readCompletedSeriesRetirementEvidence?(profile: Profile, taskId: string, seriesId: string, maxRows?: number): Promise<{
    projections: CompletedCalendarProjection[]; certificate?: Record<string, unknown>; hasMore?: boolean;
  } | undefined>;
  pruneCompletedSeriesTaskHistoryBatch?(input: { profile: Profile; taskId: string; seriesId: string;
    terminalEventId: string; projections: CompletedCalendarProjection[]; certificate: Record<string, unknown> }): Promise<boolean>;
  retireVerifiedCompletedSeriesMapping?(input: { mapping: Mapping; completedAt: string; baselineUpdatedAt?: string;
    projections: CompletedCalendarProjection[]; certificate: Record<string, unknown>; reservationToken?: string }): Promise<boolean>;
}

type ClientPair = { calendar: GoogleCalendar; todoist: Todoist };
type ClientFactory = (profile: Profile) => Promise<ClientPair>;
type RepairCurrentState = (delivery: Delivery) => Promise<void>;
type ReconcileRecurrence = (profile: Profile, calendarInventory?: CalendarEvent[]) => Promise<RecurrenceReconciliationSummary | void>;

type ReconcileOutcome =
  | "noop"
  | "excluded"
  | "baseline"
  | "converged"
  | "todoist_to_calendar"
  | "calendar_to_todoist"
  | "removed"
  | "moved"
  | "created"
  | "blocked"
  | "conflict"
  | "completed_retained"
  | "completed_retired"
  | "orphan_retired"
  | "orphan_grace_pending"
  | "series_history_prune_pending"
  | "deleted_retired"
  | "recurrence_converged"
  | "recurrence_repaired"
  | "recurrence_unsupported"
  | "recurrence_excluded"
  | "recurrence_blocked"
  | "recurrence_stale"
  | "recurrence_unverified"
  | "recurrence_reported"
  | "recurrence_total";

export interface SnapshotReconciliationResult {
  continuation?: ReconciliationContinuation;
  budgetDeferred?: boolean;
  budgetCannotFit?: boolean;
  processedCandidates: number;
  counts: Record<ReconcileOutcome, number>;
  recurrence?: RecurrenceReconciliationSummary;
}

// Do not require obsolete Calendar tags when independently retained proof
// and a unique current project mapping establish the same standalone pair.
function standaloneCalendarCompletionIdentity(event: CalendarEvent | undefined, mapping: Mapping,
  allowUntagged = false): boolean {
  if (!event || event.id !== mapping.eventId || event.status !== "confirmed"
    || event.recurringEventId || event.recurrence?.length) return false;
  const shared = event.extendedProperties?.shared || {};
  const ids = [shared.taskId, shared.syncTaskId].filter(Boolean);
  return ids.every(id => id === mapping.taskId)
    && (!shared.syncProfile || shared.syncProfile === mapping.profile)
    && (!shared.syncCalendarId || shared.syncCalendarId === profiles[mapping.profile].calendarId)
    && !shared.syncSeriesId && !shared.syncMasterEventId && !shared.syncActiveInstanceId
    && !shared.syncHistoryTaskId && !shared.syncHistoryMasterId && !shared.syncHistorySuccessorId
    && (ids.length > 0 || allowUntagged);
}
const DEFAULT_RECONCILIATION_CANDIDATE_LIMIT = 20;
const tableName = process.env.STATE_TABLE_NAME || "";

function reconciliationCandidateLimit(): number {
  const configured = Number(process.env.TODOIST_CALENDAR_SYNC_RECONCILIATION_CANDIDATE_LIMIT);
  return Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_RECONCILIATION_CANDIDATE_LIMIT;
}

function key(pk: string, sk = "STATE"): { pk: string; sk: string } {
  return { pk, sk };
}

function ttl(days: number): number {
  return Math.floor(Date.now() / 1000) + days * 24 * 60 * 60;
}

function canonicalTodoist(task: TodoistTask): TodoistCanonicalState {
  const due = task.due && (task.due.date || task.due.datetime)
    ? {
        date: task.due.date || null,
        datetime: task.due.datetime || null,
        timezone: task.due.timezone || null,
        isRecurring: Boolean(task.due.is_recurring),
      }
    : null;
  return {
    content: normalizedText(task.content),
    description: normalizedText(task.description),
    due,
    recurrence: task.due?.is_recurring ? normalizedText(task.due.string) || null : null,
  };
}

function canonicalCalendar(event: CalendarEvent): CalendarCanonicalState {
  const point = (value: CalendarEvent["start"]): CalendarCanonicalState["start"] => value
    ? {
        date: value.date || null,
        dateTime: value.dateTime || null,
        timeZone: value.timeZone || null,
      }
    : null;
  return {
    status: event.status || "confirmed",
    summary: normalizedText(event.summary),
    description: normalizedText(event.description),
    start: point(event.start),
    recurrence: event.recurrence?.length ? [...event.recurrence] : null,
  };
}

function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(stableValue(left)) === JSON.stringify(stableValue(right));
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value)
      .sort(([leftKey], [rightKey]) => leftKey.localeCompare(rightKey))
      .map(([key, entry]) => [key, stableValue(entry)]));
  }
  return value;
}

function fieldHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(stableValue(value))).digest("hex");
}

function providerBaseline(task: TodoistTask, event: CalendarEvent): ProviderSyncBaseline {
  return providerSyncBaseline(task, event);
}

function todoistDiffFields(left: TodoistCanonicalState | null, right: TodoistCanonicalState | null): string[] {
  const fields: string[] = [];
  for (const field of ["content", "description", "recurrence"] as const) {
    if (!same(left?.[field] ?? null, right?.[field] ?? null)) fields.push(field);
  }
  if (!same(left?.due ?? null, right?.due ?? null)) {
    if (Boolean(left?.due) !== Boolean(right?.due)) fields.push("due");
    else {
      for (const field of ["date", "datetime", "timezone", "isRecurring"] as const) {
        if (!same(left?.due?.[field] ?? null, right?.due?.[field] ?? null)) fields.push(`due.${field}`);
      }
    }
  }
  return fields;
}

function calendarDiffFields(left: CalendarCanonicalState | null, right: CalendarCanonicalState | null): string[] {
  const fields: string[] = [];
  for (const field of ["status", "summary", "description"] as const) {
    if (!same(left?.[field] ?? null, right?.[field] ?? null)) fields.push(field);
  }
  if (!same(left?.recurrence ?? null, right?.recurrence ?? null)) fields.push("recurrence");
  if (!same(left?.start ?? null, right?.start ?? null)) {
    if (Boolean(left?.start) !== Boolean(right?.start)) fields.push("start");
    else {
      for (const field of ["date", "dateTime", "timeZone"] as const) {
        if (!same(left?.start?.[field] ?? null, right?.start?.[field] ?? null)) fields.push(`start.${field}`);
      }
    }
  }
  return fields;
}

function todoistProviderDiffFields(current: TodoistCanonicalState | null, baseline: ProviderSyncBaseline): string[] {
  return [
    ...(fieldHash(current?.content ?? null) !== baseline.todoist.content ? ["content"] : []),
    ...(fieldHash(current?.description ?? null) !== baseline.todoist.description ? ["description"] : []),
    ...(fieldHash(current?.due ?? null) !== baseline.todoist.due ? ["due"] : []),
    ...(baseline.todoist.recurrence && fieldHash(current?.recurrence ?? null) !== baseline.todoist.recurrence ? ["recurrence"] : []),
  ];
}

function calendarProviderDiffFields(current: CalendarCanonicalState | null, baseline: ProviderSyncBaseline): string[] {
  return [
    ...(fieldHash(current?.status ?? null) !== baseline.calendar.status ? ["status"] : []),
    ...(fieldHash(current?.summary ?? null) !== baseline.calendar.summary ? ["summary"] : []),
    ...(fieldHash(current?.description ?? null) !== baseline.calendar.description ? ["description"] : []),
    ...(fieldHash(current?.start ?? null) !== baseline.calendar.start ? ["start"] : []),
    ...(baseline.calendar.recurrence && fieldHash(current?.recurrence ?? null) !== baseline.calendar.recurrence ? ["recurrence"] : []),
  ];
}

function hasDue(task: TodoistTask | undefined): boolean {
  return Boolean(task?.due?.date || task?.due?.datetime);
}

function isBlockedCalendarStatus(event: CalendarEvent | undefined): boolean {
  return Boolean(event?.status && event.status !== "confirmed" && event.status !== "cancelled");
}

function isStrictlyNewer(candidate: string | undefined, baseline: string): boolean {
  const candidateTime = candidate ? Date.parse(candidate) : Number.NaN;
  const baselineTime = Date.parse(baseline);
  return Number.isFinite(candidateTime) && Number.isFinite(baselineTime) && candidateTime > baselineTime;
}


function unmappedMismatchCategories(event: CalendarEvent, task: TodoistTask): string[] {
  const categories: string[] = [];
  if (normalizedText(event.summary) !== normalizedText(task.content)) categories.push("title_mismatch");
  if (normalizedText(event.description) !== normalizedText(task.description)) categories.push("description_mismatch");
  if (todoistRecurrenceToRrule(task)) {
    categories.push(calendarRecurrenceMatchesTodoist(event, task)
      ? "recurrence_anchor_mismatch"
      : "recurrence_mismatch");
  } else if (!startsMatch(event, task)) {
    categories.push("start_mismatch");
  }
  return categories.length ? categories.sort() : ["canonical_state_mismatch"];
}

function isResolvedConflictOutcome(outcome: ReconcileOutcome): boolean {
  return !["conflict", "blocked", "excluded"].includes(outcome);
}

function emptyCounts(): Record<ReconcileOutcome, number> {
  return {
    noop: 0,
    excluded: 0,
    baseline: 0,
    converged: 0,
    todoist_to_calendar: 0,
    calendar_to_todoist: 0,
    removed: 0,
    moved: 0,
    created: 0,
    blocked: 0,
    conflict: 0,
    completed_retained: 0,
    completed_retired: 0,
    orphan_retired: 0,
    orphan_grace_pending: 0,
    series_history_prune_pending: 0,
    deleted_retired: 0,
    recurrence_converged: 0,
    recurrence_repaired: 0,
    recurrence_unsupported: 0,
    recurrence_excluded: 0,
    recurrence_blocked: 0,
    recurrence_stale: 0,
    recurrence_unverified: 0,
    recurrence_reported: 0,
    recurrence_total: 0,
  };
}

export class DynamoReconciliationStore implements ReconciliationStore {
  private ensureTable(): string {
    if (!tableName) throw new Error("STATE_TABLE_NAME is not configured");
    return tableName;
  }

  async getBaseline(profile: Profile, taskId: string): Promise<ReconciliationBaseline | undefined> {
    const result = await documentClient.send(new GetCommand({
      TableName: this.ensureTable(),
      Key: key(`BASELINE#${profile}#TASK#${taskId}`, "RECONCILE"),
    }));
    return result.Item?.baseline as ReconciliationBaseline | undefined;
  }

  async putBaseline(profile: Profile, taskId: string, task: TodoistTask, event: CalendarEvent): Promise<void> {
    const baseline: ReconciliationBaseline = {
      todoist: canonicalTodoist(task),
      calendar: canonicalCalendar(event),
      updatedAt: new Date().toISOString(),
    };
    await documentClient.send(new PutCommand({
      TableName: this.ensureTable(),
      Item: {
        ...key(`BASELINE#${profile}#TASK#${taskId}`, "RECONCILE"),
        baseline,
        updatedAt: baseline.updatedAt,
        expiresAt: ttl(90),
      },
    }));
  }

  async deleteBaseline(profile: Profile, taskId: string): Promise<void> {
    await documentClient.send(new DeleteCommand({
      TableName: this.ensureTable(),
      Key: key(`BASELINE#${profile}#TASK#${taskId}`, "RECONCILE"),
    }));
  }

  async deleteBaselineIfUnchanged(profile:Profile,taskId:string,expected:ReconciliationBaseline|null|undefined,allowAbsentAfterCheckpoint=false):Promise<boolean> {
    if(!tableName) throw new Error("STATE_TABLE_NAME is not configured");
    const key= {pk:`BASELINE#${profile}#TASK#${taskId}`,sk:"RECONCILE"};
    const current=await documentClient.send(new GetCommand({TableName:tableName,Key:key,ConsistentRead:true}));
    if(!expected) return !current.Item;
    if(!current.Item) return allowAbsentAfterCheckpoint;
    if(reviewHash(current.Item.baseline)!==reviewHash(expected) || current.Item.updatedAt!==expected.updatedAt) return false;
    try {
      await documentClient.send(new DeleteCommand({TableName:tableName,Key:key,
        ConditionExpression:"updatedAt = :updated AND baseline = :baseline",
        ExpressionAttributeValues:{":updated":expected.updatedAt,":baseline":expected}}));
      return true;
    } catch(error) {
      if((error as {name?:string}).name!=="ConditionalCheckFailedException") throw error;
      return false;
    }
  }
}

export class SnapshotReconciler {
  private readonly clientPairs = new Map<Profile, Promise<ClientPair>>();

  constructor(
    private readonly state = new StateRepository(),
    private readonly clientFactory?: ClientFactory,
    private readonly store?: ReconciliationStore,
    private readonly repairCurrentState?: RepairCurrentState,
    private readonly reconcileRecurrence?: ReconcileRecurrence,
  ) {}

  private async clients(profile: Profile): Promise<ClientPair> {
    let pending = this.clientPairs.get(profile);
    if (!pending) {
      pending = this.clientFactory
        ? this.clientFactory(profile)
        : defaultProviderClientFactory(profile);
      this.clientPairs.set(profile, pending);
    }
    try {
      return await pending;
    } catch (error) {
      if (this.clientPairs.get(profile) === pending) this.clientPairs.delete(profile);
      throw error;
    }
  }

  private async captureIncrementalCompletionEvidence(profile: Profile, clients: ClientPair,
    mappings: Mapping[]): Promise<void> {
    const todoist = clients.todoist as Todoist & {
      readTodoistItemChanges?: (token: string) => Promise<{ fullSync: boolean; syncToken: string; tasks: TodoistTask[] }>;
    };
    const cursorOwner = this.state as unknown as ReconciliationStore;
    if (typeof todoist.readTodoistItemChanges !== "function"
      || typeof cursorOwner.getTodoistSyncCursor !== "function"
      || typeof cursorOwner.saveTodoistSyncCursor !== "function") return;
    const previous = await cursorOwner.getTodoistSyncCursor.call(this.state, profile);
    const changes = await todoist.readTodoistItemChanges(previous || "*");
    // A first full sync seeds only the cursor; it is an active inventory and
    // cannot reconstruct a completion transition that predates this cursor.
    if (previous && !changes.fullSync) {
      const byTask = new Map(mappings.map(mapping => [mapping.taskId, mapping]));
      for (const changed of changes.tasks) {
        const mapping = byTask.get(changed.id);
        if (!mapping || mapping.profile !== profile || mapping.projectId !== profiles[profile].todoistProjectId
          || mapping.seriesId || mapping.masterEventId || mapping.recurrenceId || mapping.recurrenceOwner) continue;
        if (changed.is_completed !== true || changed.is_deleted
          || changed.due?.is_recurring === true || changed.project_id !== profiles[profile].todoistProjectId
          || typeof changed.completed_at !== "string" || !Number.isFinite(Date.parse(changed.completed_at))
          || Date.parse(changed.completed_at) > Date.now()) {
          if (changed.is_completed === false) {
            // Sync deltas can be stale. Re-read the exact active task before
            // invalidating durable evidence, especially when completed_at is
            // null on the v1 active-task contract.
            const current = await this.currentTask(clients.todoist, mapping.taskId);
            await this.invalidateReopenedProof(profile, mapping, current);
          }
          continue;
        }
        const event = await this.currentEvent(clients.calendar, mapping.eventId);
        if (event?.id !== mapping.eventId || event.status !== "confirmed"
          || event.extendedProperties?.shared?.taskId !== mapping.taskId) continue;
        await this.state.putCompletedCalendarProjection({ profile, taskId: mapping.taskId,
          eventId: mapping.eventId, completedAt: changed.completed_at });
        await this.state.audit(profile, "todoist_sync_completion_evidence_captured", {
          taskId: mapping.taskId, eventId: mapping.eventId, completedAt: changed.completed_at,
          reason: "incremental_items_checked_true_exact_mapping",
        });
      }
    }
    // Persist only after every candidate was validated and proof writes have
    // succeeded. A retry replays the same delta and is idempotent.
    await cursorOwner.saveTodoistSyncCursor.call(this.state, profile, previous, changes.syncToken);
  }

  private async providerMappings(profile: Profile, todoist?: Todoist): Promise<Mapping[]> {
    const client = todoist || (await this.clients(profile)).todoist;
    if (typeof client.listProjectComments !== "function") {
      if (!this.isLegacyTestAdapter(client)) throw new Error("Todoist project comment correlation API unavailable");
      return this.store?.listMappings ? this.store.listMappings(profile)
        : await this.state.listMappings?.(profile) || [];
    }
    const providerMappings = buildProjectMappingIndex(
      await client.listProjectComments(profiles[profile].todoistProjectId, true),
    ).parsed
      .filter(entry => entry.payload.profile === profile
        && entry.payload.projectId === profiles[profile].todoistProjectId)
      .map(mappingFromProjectMappingComment);
    if (!this.isLegacyTestAdapter(client)) return providerMappings;
    const legacyMappings = this.store?.listMappings
      ? await this.store.listMappings(profile)
      : await this.state.listMappings?.(profile) || [];
    const providerTasks = new Set(providerMappings.map(mapping => mapping.taskId));
    const providerEvents = new Set(providerMappings.flatMap(mapping =>
      [mapping.eventId, mapping.masterEventId, mapping.activeInstanceId].filter((id): id is string => Boolean(id))));
    return [...providerMappings, ...legacyMappings.filter(mapping =>
      !providerTasks.has(mapping.taskId) && !providerEvents.has(mapping.eventId))];
  }

  private async providerCommentMappings(profile: Profile, todoist: Todoist): Promise<Mapping[]> {
    const projectId = profiles[profile].todoistProjectId;
    let comments;
    try { comments = await todoist.listProjectComments(projectId); }
    catch (error) {
      const status = Number((error as {status?:unknown})?.status);
      throw new ProviderMappingInventoryError(profile, projectId, "list_project_comments",
        Number.isInteger(status) && status >= 400 && status < 600 ? status : undefined, undefined, {cause:error});
    }
    return buildProjectMappingIndex(comments).parsed
      .filter(entry => entry.payload.profile === profile && entry.payload.projectId === profiles[profile].todoistProjectId)
      .map(mappingFromProjectMappingComment);
  }

  private async reconciliationBaseline(mapping: Mapping): Promise<ReconciliationBaseline | ProviderSyncBaseline | undefined> {
    if (mapping.syncBaseline) return mapping.syncBaseline;
    // Older unit fixtures use a repository double. Production baselines live
    // in the provider-owned project correlation comment and never fall back
    // to DynamoDB.
    if (process.env.NODE_ENV === "test") return this.store?.getBaseline(mapping.profile, mapping.taskId);
    return undefined;
  }

  private async reserveMappingRetirement(mapping: Mapping, input: {
    kind: "completed" | "occurrence" | "orphan" | "series"; completedAt?: string;
    firstAbsentAt?: string; calendarVersion?: string; freshTerminal?: boolean;
  }): Promise<{ owner: ReconciliationStore; token?: string } | undefined> {
    const state = this.state as unknown as ReconciliationStore;
    const owner = state.beginMappingRetirement ? state : (this.store || state);
    if (!owner.beginMappingRetirement) return { owner };
    const token = await owner.beginMappingRetirement(mapping, input);
    if (!token) {
      try {
        await this.state.audit(mapping.profile, "todoist_mapping_retirement_deferred", {
          reason: "persisted_mapping_snapshot_changed_or_conflicted",
        });
      } catch {
        logEvent("todoist_mapping_retirement_deferred_audit_failed", {
          profile: mapping.profile, reason: "persisted_mapping_snapshot_changed_or_conflicted",
        }, "reconciliation");
      }
    }
    return token ? { owner, token } : undefined;
  }

  private async releaseMappingRetirement(mapping: Mapping,
    reservation: { owner: ReconciliationStore; token?: string } | undefined): Promise<void> {
    if (reservation?.token) await reservation.owner.endMappingRetirement?.(mapping.taskId, reservation.token);
  }

  private async persistReconciliationBaseline(
    mapping: Mapping, task: TodoistTask, event: CalendarEvent, clients: ClientPair,
  ): Promise<Mapping> {
    if (process.env.NODE_ENV === "test" && this.store) {
      await this.store.putBaseline(mapping.profile, task.id, task, event);
      return mapping;
    }
    return this.persistProviderMapping({ ...mapping, syncBaseline: providerBaseline(task, event) }, clients);
  }

  private async deleteReconciliationBaseline(profile: Profile, taskId: string): Promise<void> {
    if (process.env.NODE_ENV === "test") await this.store?.deleteBaseline(profile, taskId);
  }

  private async purgeVerifiedDeletion(profile: Profile, mapping: Mapping, allowLegacyRecurrence = true,
    verifiedLegacyRecurrenceEventIds?: string[]): Promise<void> {
    const eventIds = [mapping.eventId, mapping.masterEventId, mapping.activeInstanceId].filter((id): id is string => Boolean(id));
    const result = await this.state.purgeDeletedPairWithOutcome?.({
      profile, taskId: mapping.taskId, eventIds,
      seriesIds: [mapping.seriesId, mapping.masterEventId].filter((id): id is string => Boolean(id)),
      verifiedLegacyRecurrenceEventId: allowLegacyRecurrence ? mapping.eventId : undefined,
      ...(allowLegacyRecurrence && verifiedLegacyRecurrenceEventIds
        ? { verifiedLegacyRecurrenceEventIds } : {}),
    });
    if (result?.ok === false) throw new VerifiedDeletionCleanupError(result.outcome);
  }

  private async providerMappingByTaskAnyProfile(taskId: string): Promise<Mapping | undefined> {
    const values: Mapping[] = [];
    for (const profile of Object.keys(profiles) as Profile[]) {
      const value = await this.providerMappingByTask(profile, taskId);
      if (value) values.push(value);
    }
    if (values.length > 1) throw new Error(`Todoist task ${taskId} has provider mappings in multiple profiles`);
    return values[0];
  }

  private async providerMappingByEvent(profile: Profile, eventId: string, todoist?: Todoist): Promise<Mapping | undefined> {
    const client = todoist || (await this.clients(profile)).todoist;
    if (typeof client.listProjectComments !== "function") {
      if (this.isLegacyTestAdapter(client)) return this.legacyMappingByEvent(profile, eventId);
      throw new Error("Todoist project comment correlation API unavailable");
    }
    const provider = (await this.providerCommentMappings(profile, client)).find(mapping => mapping.eventId === eventId
      || mapping.masterEventId === eventId || mapping.activeInstanceId === eventId);
    if (provider) return provider;
    return this.isLegacyTestAdapter(client) ? this.legacyMappingByEvent(profile, eventId) : undefined;
  }

  private async providerMappingByTask(profile: Profile, taskId: string, todoist?: Todoist): Promise<Mapping | undefined> {
    const client = todoist || (await this.clients(profile)).todoist;
    if (typeof client.listProjectComments !== "function") {
      if (this.isLegacyTestAdapter(client)) return this.legacyMappingByTask(profile, taskId);
      throw new Error("Todoist project comment correlation API unavailable");
    }
    const provider = (await this.providerCommentMappings(profile, client)).find(mapping => mapping.taskId === taskId);
    return provider || (this.isLegacyTestAdapter(client) ? this.legacyMappingByTask(profile, taskId) : undefined);
  }

  private async legacyMappingByTask(profile: Profile, taskId: string): Promise<Mapping | undefined> {
    if (typeof this.state.getMappingByTask === "function") {
      const mapping = await this.state.getMappingByTask(profile, taskId);
      if (mapping?.profile === profile) return mapping;
    }
    if (this.store?.listMappings) return (await this.store.listMappings(profile)).find(mapping => mapping.taskId === taskId);
    return typeof this.state.getMappingByTask === "function" ? undefined
      : (await this.state.listMappings?.(profile) || []).find(mapping => mapping.taskId === taskId);
  }

  private async legacyMappingByEvent(profile: Profile, eventId: string): Promise<Mapping | undefined> {
    if (typeof this.state.getMappingByEvent === "function") {
      const direct = await this.state.getMappingByEvent(profile, eventId);
      if (direct?.profile === profile) return direct;
      if (this.store?.listMappings) return (await this.store.listMappings(profile)).find(mapping =>
        mapping.masterEventId === eventId || mapping.activeInstanceId === eventId);
      return typeof this.state.getMappingByEvent === "function" ? undefined
        : (await this.state.listMappings?.(profile) || []).find(mapping =>
          mapping.eventId === eventId || mapping.masterEventId === eventId || mapping.activeInstanceId === eventId);
    }
    return (this.store?.listMappings ? await this.store.listMappings(profile)
      : await this.state.listMappings?.(profile) || []).find(mapping =>
      mapping.eventId === eventId || mapping.masterEventId === eventId || mapping.activeInstanceId === eventId);
  }

  private async persistProviderMapping(mapping: Mapping, clients: ClientPair): Promise<Mapping> {
    return new Synchronizer(this.state, undefined, async () => clients)
      .persistProviderMapping(mapping, clients.todoist);
  }

  private isLegacyTestAdapter(client: Todoist): boolean {
    return process.env.NODE_ENV === "test" && !(client instanceof Todoist);
  }

  private async completedProjection(profile: Profile, eventId: string) {
    const state = this.state as unknown as Partial<Pick<StateRepository, "getCompletedCalendarProjectionByEvent">>;
    return state.getCompletedCalendarProjectionByEvent?.(profile, eventId);
  }

  private async retainCompletedProjectionIfMarked(profile: Profile, mapping: Mapping,
    knownProjection?: CompletedCalendarProjection | null): Promise<ReconcileOutcome | undefined> {
    const completedProjection = knownProjection === null ? undefined
      : knownProjection || await this.completedProjection(profile, mapping.eventId);
    if (completedProjection?.taskId !== mapping.taskId || completedProjection.reopenedAt) return undefined;
    const completedAtMs = Date.parse(completedProjection.completedAt);
    if (Number.isFinite(completedAtMs) && Date.now() - completedAtMs >= COMPLETED_TASK_GRACE_MS) return undefined;
    // The mapping is kept throughout the seven-day completion grace.
    // The maintenance worker retires all three indexes transactionally.
    // Reconciliation must not delete these rows early or mutate providers.
    await this.state.audit(profile, "todoist_snapshot_completed_projection_retained", {
      taskId: mapping.taskId,
      eventId: mapping.eventId,
      completedAt: completedProjection.completedAt,
    });
    return "completed_retained";
  }

  /** Active Todoist v1 reads use checked=false and completed_at=null after a
   * reopen. The durable proof, rather than that nullable provider timestamp,
   * identifies exactly which completion generation must be invalidated. */
  private async invalidateReopenedProof(profile: Profile, mapping: Mapping, task: TodoistTask | undefined): Promise<void> {
    if (!task || task.id !== mapping.taskId || task.is_completed !== false || task.is_deleted
      || task.project_id !== profiles[profile].todoistProjectId || task.due?.is_recurring === true
      || mapping.profile !== profile || mapping.projectId !== profiles[profile].todoistProjectId
      ) return;
    const pair = await (this.state as unknown as StateRepository)
      .readCompletedCalendarProjectionPair?.(profile, mapping.taskId, mapping.eventId);
    const timestamps = [...new Set([pair?.event?.completedAt, pair?.task?.completedAt]
      .filter((value): value is string => typeof value === "string" && Number.isFinite(Date.parse(value))))];
    if (!timestamps.length) return;
    const reopenedAt=task.updated_at||new Date().toISOString();
    const occurrence=pair?.event||pair?.task;
    const occurrenceRows=[pair?.event,pair?.task].filter((row):row is Record<string,unknown>=>Boolean(row));
    if(occurrence&&typeof occurrence.seriesId==="string"&&typeof occurrence.masterEventId==="string"
      &&typeof occurrence.originalStart==="string"&&occurrence.reopenedAt===undefined
      &&occurrenceRows.every(row=>row.seriesId===occurrence.seriesId
        &&row.masterEventId===occurrence.masterEventId&&row.originalStart===occurrence.originalStart)){
      await (this.state as unknown as StateRepository).invalidateReopenedOccurrenceCompletion?.(
        profile,mapping.taskId,mapping.eventId,occurrence.seriesId,occurrence.masterEventId,occurrence.originalStart,reopenedAt);
      return;
    }
    if(mapping.seriesId||mapping.masterEventId||mapping.recurrenceId||mapping.recurrenceOwner)return;
    // A fresh active task invalidates standalone evidence regardless of receipt-time drift.
    await (this.state as unknown as StateRepository).invalidateReopenedStandaloneCompletion?.(
      profile, mapping.taskId, mapping.eventId, timestamps[0], reopenedAt, true);
  }

  private async repair(delivery: Delivery): Promise<void> {
    if (this.repairCurrentState) return this.repairCurrentState(delivery);
    return new ProjectAwareSynchronizer(this.state).process(delivery);
  }

  private async handleCandidateError(profile:Profile,error:unknown,context:ReconciliationFailureContext):Promise<ReconcileOutcome> {
    if (error instanceof CalendarDurationConflictError && context.stage === "mapped") {
      // The adapter rejected the projected change before any Calendar PATCH.
      // Preserve both resources and expose an actionable, item-scoped block.
      await this.state.audit(profile, "todoist_snapshot_reconcile_calendar_duration_conflict", {
        taskId: context.taskId, eventId: context.eventId, reason: "multi_day_all_day_to_timed_duration_loss",
      });
      return "blocked";
    }
    if (!(error instanceof VerifiedDeletionCleanupError)) return this.rethrowCandidateError(profile,error,context);
    const detail=reconciliationFailureDetails(new ReconciliationItemError(error,context));
    logEvent("todoist_snapshot_reconcile_cleanup_blocked",{profile,...detail},"reconciliation");
    await this.state.audit(profile,"todoist_snapshot_reconcile_cleanup_blocked",detail);
    return "blocked";
  }

  private async rethrowCandidateError(
    profile: Profile, error: unknown, context: ReconciliationFailureContext,
  ): Promise<never> {
    // Mutation-budget failures are handled by the worker's deferred, non-DLQ
    // path; never turn them into an item/provider incident.
    if (isMutationBudgetExhausted(error)) throw error;
    const failure = new ReconciliationItemError(error, context);
    const detail = reconciliationFailureDetails(failure);
    logEvent("todoist_snapshot_reconcile_item_failed", { profile, ...detail }, "reconciliation");
    try {
      await this.state.audit(profile, "todoist_snapshot_reconcile_item_failed", detail);
    } catch {
      // Audit availability must not replace or hide the original provider error.
      logEvent("todoist_snapshot_reconcile_failure_audit_failed", { profile, ...detail }, "reconciliation");
    }
    throw failure;
  }

  private async reconcileExistingRecurrence(profile: Profile, calendarInventory?: CalendarEvent[]): Promise<RecurrenceReconciliationSummary | void> {
    if (this.reconcileRecurrence) return this.reconcileRecurrence(profile, calendarInventory);
    return new Synchronizer(this.state).reconcile(profile, calendarInventory);
  }

  private reconcileDelivery(profile: Profile, task: TodoistTask, oldProjectId: string, suffix: string): Delivery {
    const receivedAt = new Date().toISOString();
    return {
      id: `snapshot-reconcile:${profile}:${task.id}:${suffix}:${receivedAt}`,
      kind: "todoist",
      profile,
      mode: "aws",
      receivedAt,
      headers: { "x-todoist-calendar-sync-reconcile": "true" },
      body: JSON.stringify({
        event_name: "item:updated",
        event_data: task,
        event_data_extra: { old_item: { ...task, project_id: oldProjectId } },
      }),
    };
  }

  private async currentEvent(calendar: GoogleCalendar, eventId: string): Promise<CalendarEvent | undefined> {
    try {
      return await calendar.getEvent(eventId);
    } catch (error) {
      if ([404, 410].includes(Number((error as { status?: number }).status))) return undefined;
      throw error;
    }
  }

  private async currentTask(todoist: Todoist, taskId: string): Promise<TodoistTask | undefined> {
    try {
      return await todoist.getTask(taskId);
    } catch (error) {
      if ([404, 410].includes(Number((error as { status?: number }).status))) return undefined;
      throw error;
    }
  }

  private async exactTask404(todoist: Todoist, taskId: string): Promise<boolean> {
    try { await todoist.getTask(taskId); return false; }
    catch (error) { if (Number((error as { status?: number }).status) === 404) return true; throw error; }
  }

  private async applyTodoistChange(
    profile: Profile,
    mapping: Mapping,
    task: TodoistTask | undefined,
    event: CalendarEvent | undefined,
    clients: ClientPair,
    missingCompletedProjection = false,
  ): Promise<ReconcileOutcome> {
    const completedOutcome = await this.retainCompletedProjectionIfMarked(profile, mapping);
    if (completedOutcome) return completedOutcome;
    if (!hasDue(task)) {
      if (event && event.status !== "cancelled") {
        await clients.calendar.deleteEvent(event.id).catch((error: unknown) => {
          if (![404, 410].includes(Number((error as { status?: number }).status))) throw error;
        });
      }
      if (!task) await this.purgeVerifiedDeletion(profile, mapping, !missingCompletedProjection);
      await deleteMappingComments(clients.todoist, mapping);
      await this.deleteReconciliationBaseline(profile, mapping.taskId);
      await this.state.recordMutation(profile);
      await this.state.audit(profile, "todoist_snapshot_reconcile_projection_removed", {
        taskId: mapping.taskId,
        eventId: mapping.eventId,
        reason: task ? "undated" : "todoist_missing",
      });
      return "removed";
    }

    if (!task) {
      await this.state.audit(profile, "todoist_snapshot_reconcile_missing_task_conflict", {
        taskId: mapping.taskId,
        eventId: mapping.eventId,
      });
      return "conflict";
    }

    if (!event || event.status === "cancelled") {
      await clients.todoist.deleteTask(task.id).catch((error: unknown) => {
        if (Number((error as { status?: number }).status) !== 404) throw error;
      });
      await this.purgeVerifiedDeletion(profile, mapping);
      await deleteMappingComments(clients.todoist, mapping);
      await this.deleteReconciliationBaseline(profile, mapping.taskId);
      await this.state.recordMutation(profile);
      await this.state.audit(profile, "todoist_snapshot_reconcile_calendar_deletion_propagated", {
        taskId: task.id, eventId: mapping.eventId,
      });
      return "removed";
    }

    const stored = await clients.calendar.upsertEvent(toCalendarEvent(task, event), event.id);
    const projectId = task.project_id || mapping.projectId || profiles[profile].todoistProjectId;
    const draftMapping: Mapping = {
      ...mapping,
      projectId,
      eventId: stored.id,
      updatedAt: new Date().toISOString(),
    };
    const nextMapping = await this.persistProviderMapping(draftMapping, clients);
    await this.persistReconciliationBaseline(nextMapping, task, stored, clients);
    await this.state.recordMutation(profile);
    await this.state.audit(profile, "todoist_snapshot_reconcile_calendar_updated", {
      taskId: task.id,
      eventId: stored.id,
    });
    return "todoist_to_calendar";
  }

  private async applyCalendarChange(
    profile: Profile,
    mapping: Mapping,
    task: TodoistTask | undefined,
    event: CalendarEvent | undefined,
    clients: ClientPair,
  ): Promise<ReconcileOutcome> {
    const completedOutcome = await this.retainCompletedProjectionIfMarked(profile, mapping);
    if (completedOutcome) return completedOutcome;
    if (!event || event.status === "cancelled") {
      // #369: a newer, still-live annual Todoist source must never be
      // destroyed by the cancelled Calendar projection's stale baseline.
      // The guarded reset may have already retired the old mapping in a
      // transaction while this reconciliation held an older snapshot.
      const pending = await this.state.getCancelledAnnualRecoveryReceipt?.(profile,mapping.taskId);
      const recoveryLock=task && await this.state.getCancelledAnnualRecoveryLock?.(profile,mapping.taskId);
      const newerSourceWithProof=Boolean(recoveryLock && task && !task.is_deleted
        && !task.is_completed && !task.completed_at && recoveryPolicyForTask(task)
        && task.updated_at && event?.updated
        && Date.parse(task.updated_at)>Date.parse(event.updated)
        && profileForTodoistProject(task.project_id)===profile);
      const newerAnnual = Boolean(task && !task.is_deleted && !task.is_completed
        && task.due?.is_recurring && todoistRecurrenceToRrule(task)==="RRULE:FREQ=YEARLY"
        && task.updated_at && mapping.updatedAt
        && Date.parse(task.updated_at)>Date.parse(mapping.updatedAt)
        && (!event?.updated || Date.parse(task.updated_at)>Date.parse(event.updated)));
      if ((pending && pending.oldEventId===mapping.eventId) || newerAnnual || newerSourceWithProof) {
        await this.state.audit(profile,"calendar_cancelled_annual_todoist_protected",{
          taskId:mapping.taskId,eventId:mapping.eventId,
          pendingReset:Boolean(pending),
        });
        return "blocked";
      }
      if (task) {
        await clients.todoist.deleteTask(task.id).catch((error: unknown) => {
          if (Number((error as { status?: number }).status) !== 404) throw error;
        });
      }
      await this.purgeVerifiedDeletion(profile, mapping);
      await deleteMappingComments(clients.todoist, mapping);
      await this.deleteReconciliationBaseline(profile, mapping.taskId);
      await this.state.recordMutation(profile);
      await this.state.audit(profile, "todoist_snapshot_reconcile_task_removed", {
        taskId: mapping.taskId,
        eventId: mapping.eventId,
        reason: event?.status === "cancelled" ? "calendar_cancelled" : "calendar_missing",
      });
      return "removed";
    }

    if (!task) {
      if (event.status !== "cancelled") await clients.calendar.deleteEvent(event.id).catch((error: unknown) => {
        if (![404, 410].includes(Number((error as { status?: number }).status))) throw error;
      });
      await this.purgeVerifiedDeletion(profile, mapping);
      await deleteMappingComments(clients.todoist, mapping);
      await this.deleteReconciliationBaseline(profile, mapping.taskId);
      await this.state.recordMutation(profile);
      await this.state.audit(profile, "todoist_snapshot_reconcile_task_deletion_propagated", {
        taskId: mapping.taskId, eventId: event.id,
      });
      return "removed";
    }

    let nextTask: TodoistTask;
    try {
      nextTask = await clients.todoist.upsertTask(toTodoistTask(event), task.id);
    } catch (error) {
      // The snapshot list and this write are not atomic. A task can be deleted
      // after listTasks() returns it. Re-read the exact ID before deciding
      // whether this is deletion or an actual provider write failure.
      if (Number((error as { status?: number }).status) !== 404) throw error;
      const liveTask = await this.currentTask(clients.todoist, task.id);
      if (!liveTask) {
        await clients.calendar.deleteEvent(event.id).catch((deleteError: unknown) => {
          if (![404, 410].includes(Number((deleteError as { status?: number }).status))) throw deleteError;
        });
        await this.purgeVerifiedDeletion(profile, mapping);
        await deleteMappingComments(clients.todoist, mapping);
        await this.deleteReconciliationBaseline(profile, mapping.taskId);
        await this.state.recordMutation(profile);
        await this.state.audit(profile, "todoist_snapshot_reconcile_task_deletion_propagated", {
          taskId: mapping.taskId, eventId: event.id, reason: "task_disappeared_during_provider_update",
        });
        return "removed";
      }
      throw error;
    }
    const nextMapping: Mapping = {
      ...mapping,
      projectId: nextTask.project_id || mapping.projectId,
      updatedAt: new Date().toISOString(),
    };
    await this.persistProviderMapping(nextMapping, clients);
    await this.persistReconciliationBaseline(nextMapping, nextTask, event, clients);
    await this.state.recordMutation(profile);
    await this.state.audit(profile, "todoist_snapshot_reconcile_todoist_updated", {
      taskId: task.id,
      eventId: event.id,
    });
    return "calendar_to_todoist";
  }

  /** Apply a simultaneous-edit merge to both providers. Calendar is written
   * first so a partial failure leaves Todoist's source edits available for the
   * next fresh reconciliation; a second pass can safely finish the Todoist
   * update from the now-converged Calendar values. */
  private async applyMergedChanges(
    profile: Profile,
    mapping: Mapping,
    task: TodoistTask,
    event: CalendarEvent,
    mergedTask: TodoistTask,
    mergedEvent: CalendarEvent,
    clients: ClientPair,
  ): Promise<ReconcileOutcome> {
    const calendarChanged = !hasCanonicalState(event, mergedTask);
    const todoistChanged = JSON.stringify(canonicalTodoist(task)) !== JSON.stringify(canonicalTodoist(mergedTask));
    const storedEvent = calendarChanged
      ? await clients.calendar.upsertEvent(mergedEvent, event.id)
      : event;
    const nextTask = todoistChanged
      ? await clients.todoist.upsertTask(toTodoistTask(mergedEvent), task.id)
      : task;
    const nextMapping: Mapping = {
      ...mapping,
      projectId: nextTask.project_id || mapping.projectId,
      eventId: storedEvent.id,
      updatedAt: new Date().toISOString(),
    };
    const persistedMapping = await this.persistProviderMapping(nextMapping, clients);
    await this.persistReconciliationBaseline(persistedMapping, nextTask, storedEvent, clients);
    if (calendarChanged || todoistChanged) await this.state.recordMutation(profile);
    return calendarChanged && !todoistChanged ? "todoist_to_calendar"
      : todoistChanged && !calendarChanged ? "calendar_to_todoist" : "converged";
  }

  /**
   * The recurrence reconciler deliberately defers Todoist-owned series. Before
   * deferring, however, verify whether their exact task and Calendar resources
   * were both deleted. A cancelled master is not a live Calendar event.
   */
  private async retireDeletedTodoistRecurrence(
    profile: Profile, mapping: Mapping, clients: ClientPair,
  ): Promise<ReconcileOutcome | undefined> {
    if (mapping.seriesId !== mapping.taskId || mapping.masterEventId !== mapping.eventId) return undefined;
    const task = await this.currentTask(clients.todoist, mapping.taskId);
    if (task) return undefined;
    const eventIds = [...new Set([mapping.eventId, mapping.masterEventId, mapping.activeInstanceId]
      .filter((id): id is string => Boolean(id)))];
    if (!eventIds.length) return undefined;
    for (const eventId of eventIds) {
      const current = await this.currentEvent(clients.calendar, eventId);
      if (current && current.status !== "cancelled") return undefined;
      if (await this.completedProjection(profile, eventId)) return undefined;
    }
    // The exact task/master/instance IDs from the provider-native mapping and
    // fresh provider reads above are the deletion proof. A legacy DynamoDB
    // recurrence row may be stale or absent after migration and must not gate
    // cleanup of an otherwise verified deleted pair.
    // Keep only the short-lived concurrency barrier around destructive
    // retirement.
    if (await this.state.syncBlocked(profile, { taskId: mapping.taskId, eventId: mapping.masterEventId })) return undefined;
    await this.purgeVerifiedDeletion(profile, mapping, true, eventIds);
    await deleteMappingComments(clients.todoist, mapping);
    await this.deleteReconciliationBaseline(profile, mapping.taskId);
    await this.state.audit(profile, "todoist_snapshot_reconcile_verified_deletion_retired", {
      taskId: mapping.taskId, eventId: mapping.eventId, seriesId: mapping.seriesId,
      reason: "todoist_task_absent_calendar_projection_cancelled_or_missing",
    });
    return "deleted_retired";
  }

  /** Remove stale review identities only when every exact provider ID is gone.
   * This is intentionally bounded and never infers an ID from title/date.
   * A one-sided deletion remains actionable, including recurring masters.
   */
  private async retireVerifiedDeletedCases(profile: Profile, clients: ClientPair, includeHistory = false): Promise<void> {
    if (!(this.state instanceof StateRepository)) return;
    const review = new ReviewStore();
    let cursor = await review.deletionSweepCursor(profile, includeHistory);
    let examined = 0;
    do {
      const page = await review.listCases(profile, cursor, includeHistory, 10);
      for (const item of page.items) {
        examined += 1;
        if (item.status !== (includeHistory ? "dismissed" : "open") || item.operationId
          || item.reason.startsWith("operational_")) continue;
        const { taskIds, eventIds } = reviewCaseEvidenceIds(item);
        if (!taskIds.length || !eventIds.length || taskIds.length + eventIds.length > 20) continue;
        const recurring = item.decision?.type?.includes("recurrence_task_deleted") === true;
        const contextMaster = typeof item.decision?.context?.masterEventId === "string"
          ? item.decision.context.masterEventId : undefined;
        const unmappedRecurring = !recurring
          && (item.decision?.type === "todoist_unmapped_conflict"
            || item.reason === "calendar_snapshot_recurring_identity_conflict")
          && Boolean(item.decision?.masterEventId || contextMaster);
        const recordedMasterId = item.decision?.masterEventId
          || item.decision?.mappingSnapshot?.masterEventId
          || (unmappedRecurring ? contextMaster : undefined);
        const activeInstanceId = item.decision?.activeInstanceId
          || item.decision?.mappingSnapshot?.activeInstanceId
          || (unmappedRecurring ? item.decision?.eventId || item.eventId : undefined);
        if ((recurring || unmappedRecurring)
          && (!activeInstanceId || !eventIds.includes(activeInstanceId)
            || !recordedMasterId && unmappedRecurring)) continue;
        // Legacy Todoist-owned recurrence mappings did not persist masterEventId.
        // Recover only from the cancelled active occurrence's direct provider
        // recurringEventId; independently verify the cancelled master below.
        const legacyMaster = recurring && !recordedMasterId;
        const masterId = legacyMaster
          ? cancelledOccurrenceMasterId(activeInstanceId,
            await this.currentEvent(clients.calendar, activeInstanceId!))
          : recordedMasterId;
        const recurringIdentity = recurring || unmappedRecurring;
        if (recurringIdentity && (!masterId || masterId === activeInstanceId)) continue;
        const verifiedEventIds = recurringIdentity
          ? [...new Set([...eventIds,masterId!])]
          : eventIds;
        if (taskIds.length + verifiedEventIds.length > 20) continue;

        const readProviders = async (): Promise<{
          absent: boolean; masterSeriesId?: string; reason?: string;
          legacyMasterProof?: { master: CalendarEvent; occurrence: CalendarEvent };
          legacyInstanceFingerprint?: string;
        }> => {
          for (const taskId of taskIds) {
            if (await this.currentTask(clients.todoist, taskId)
              || await this.providerMappingByTaskAnyProfile(taskId)) return { absent: false };
          }
          const events = new Map<string, CalendarEvent | undefined>();
          for (const eventId of verifiedEventIds) {
            const event = await this.currentEvent(clients.calendar, eventId);
            events.set(eventId, event);
            if (event && event.status !== "cancelled") return { absent: false };
            if ((await Promise.all((["home", "antonio", "work"] as const)
              .map(candidate => this.providerMappingByEvent(candidate, eventId)))).some(Boolean)
            ) return { absent: false };
          }
          if (!recurringIdentity) return { absent: true };
          // An unmapped conflict is not a recurrence-deletion decision, but a
          // recorded Calendar master and active instance still represent a
          // whole series. A cancelled master/child alone cannot justify purging
          // its audit history if another instance or exception survives.
          const relationship = verifyCancelledSeries(masterId, activeInstanceId, verifiedEventIds, events);
          const active = events.get(activeInstanceId!);
          // A recovered master must remain the one independently named by
          // the cancelled occurrence at BOTH preflight reads.
          const legacyVerified = legacyMaster && relationship.valid
            && cancelledOccurrenceMasterId(activeInstanceId,active) === masterId;
          let legacyInstanceFingerprint: string | undefined;
          if(legacyVerified || unmappedRecurring && relationship.valid){
            // A cancelled master with a surviving live/exception occurrence is
            // not a fully deleted series. Inventory every page; a historical
            // confirmed child is allowed only with an immutable completion
            // marker, and that marker is never deleted by this operation.
            let instances: CalendarEvent[];
            try {instances=await clients.calendar.listEventInstances(masterId!);}
            catch {return {absent:false,reason:"Complete cancelled-series instance inventory unavailable"};}
            const checked=await verifyCancelledSeriesInstances({
              profile,taskIds,masterId:masterId!,masterSeriesId:relationship.masterSeriesId!,
              activeInstanceId:activeInstanceId!,instances,nowMs:Date.now(),
            },id=>this.state.getCompletedCalendarProjectionByEvent(profile,id));
            if(!checked.valid)return {absent:false,reason:checked.reason};
            legacyInstanceFingerprint=checked.fingerprint;
          }
          return { absent: relationship.valid && (!legacyMaster || legacyVerified),
            masterSeriesId: relationship.masterSeriesId,
            ...(legacyVerified ? {legacyMasterProof: {
              master: events.get(masterId!)!, occurrence: active!,
            }} : {}),
            ...(legacyVerified || unmappedRecurring ? {legacyInstanceFingerprint} : {}),
            reason: relationship.reason };
        };
        const first = await readProviders();
        if (!first.absent || recurringIdentity && !first.masterSeriesId
          || legacyMaster && !first.legacyMasterProof) continue;
        const seriesKeys = recurringIdentity
          ? [...new Set([...taskIds, ...verifiedEventIds, first.masterSeriesId!,
            item.decision?.seriesId, item.decision?.mappingSnapshot?.seriesId]
            .filter((id): id is string => typeof id === "string" && id.length > 0))]
          : [...new Set([...taskIds, ...verifiedEventIds])];
        if (seriesKeys.length > 20) continue;

        // Re-read all provider identities immediately before cleanup. Exact
        // provider absence and the independently verified recurring master
        // relationship are authoritative; legacy DynamoDB recurrence rows
        // are not correlation or ownership evidence.
        const final = await readProviders();
        if (!final.absent || recurringIdentity && final.masterSeriesId !== first.masterSeriesId
          || (legacyMaster && !final.legacyMasterProof)
          || (legacyMaster || unmappedRecurring)
            && final.legacyInstanceFingerprint!==first.legacyInstanceFingerprint) continue;
        const closed = await review.resolveVerifiedDeletedCase(item.id, {
          profile, taskIds, eventIds: verifiedEventIds,
          ...(recurring ? { seriesKeys,
            masterId, activeInstanceId, masterSeriesId: first.masterSeriesId,
            ...(legacyMaster ? {legacyMasterProof: final.legacyMasterProof} : {}),
          } : {}),
        });
        if (closed) {
          await this.state.audit(profile, "verified_deletion_cleanup_completed", {
            taskId: taskIds[0], eventId: eventIds[0],
          });
        } else {
          await review.noteVerifiedDeletionCleanupDeferred(item.id, item.updatedAt,
            review.lastVerifiedDeletionBlocker || "case_or_provider_snapshot_changed_before_cleanup");
          await this.state.audit(profile, "verified_deletion_cleanup_deferred", {
            taskId: taskIds[0], eventId: eventIds[0],
            reason: review.lastVerifiedDeletionBlocker || "case_or_provider_snapshot_changed_before_cleanup",
          });
        }
      }
      cursor = page.cursor as Record<string, unknown> | undefined;
    } while (cursor && examined < 40);
    await review.saveDeletionSweepCursor(profile, includeHistory, cursor);
  }

  /** Only the exact project comment is obsolete. Require positive terminal
   * task evidence on every read; a missing task is not completion proof. */
  private async retireMissingCalendarCompletedComment(profile:Profile,mapping:Mapping,task:TodoistTask,clients:ClientPair,allowCancelled=false):Promise<boolean>{
    const projectId=profiles[profile].todoistProjectId, completedAt=task.completed_at;
    const terminal=(value:TodoistTask|undefined)=>Boolean(value && value.id===mapping.taskId
      && value.project_id===projectId && value.is_completed===true && !value.is_deleted
      && value.due?.is_recurring!==true && typeof value.completed_at==="string"
      && value.completed_at===completedAt && Date.now()-Date.parse(value.completed_at)>=COMPLETED_TASK_GRACE_MS);
    if (!terminal(task)||!completedAt||mapping.profile!==profile||mapping.projectId!==projectId
      || !mapping.projectCommentId||!mapping.mappingRevision||mapping.calendarId&&mapping.calendarId!==profiles[profile].calendarId
      || mapping.seriesId||mapping.masterEventId||mapping.activeInstanceId||mapping.recurrenceId||mapping.recurrenceOwner
      || mapping.originalStart||mapping.activeEffectiveStart||mapping.calendarProgressVersion||mapping.completedThroughOriginalStart
      || mapping.todoistPhaseBVersion||mapping.calendarNativeRecurring|| !this.state.fenceMissingCalendarCompletedComment) return false;
    if (!Number.isFinite(Date.parse(mapping.updatedAt))||Date.parse(mapping.updatedAt)>Date.parse(completedAt)
      || mapping.syncBaseline && Date.parse(mapping.syncBaseline.updatedAt)>Date.parse(completedAt)) return false;
    const ids=[mapping.taskId,mapping.eventId];
    const inventory=async()=>{
      let exact:Awaited<ReturnType<Todoist["getComment"]>>|undefined;
      for(const p of Object.keys(profiles) as Profile[]){
        const todoist=(await this.clients(p)).todoist;
        if(typeof todoist.listProjectComments!=="function")return undefined;
        const index=buildProjectMappingIndex(await todoist.listProjectComments(profiles[p].todoistProjectId,true));
        if(index.malformed.some(e=>ids.some(id=>e.comment.content?.includes(id))))return undefined;
        const related=index.parsed.filter(e=>ids.some(id=>[e.payload.taskId,e.payload.eventId,e.payload.seriesId,
          e.payload.masterEventId,e.payload.activeInstanceId].includes(id)));
        if(p!==profile){if(related.length)return undefined;continue;}
        if(related.length!==1)return undefined;
        const {payload,comment}=related[0];
        if(comment.id!==mapping.projectCommentId||comment.project_id!==projectId||comment.task_id||comment.is_deleted
          ||payload.profile!==profile||payload.projectId!==projectId||payload.taskId!==mapping.taskId||payload.eventId!==mapping.eventId
          ||payload.mappingRevision!==mapping.mappingRevision||payload.updatedAt!==mapping.updatedAt
          ||payload.calendarId&&payload.calendarId!==profiles[profile].calendarId
          ||payload.seriesId||payload.masterEventId||payload.activeInstanceId||payload.recurrenceOwner||payload.originalStart
          ||payload.activeEffectiveStart||payload.calendarProgressVersion||payload.completedThroughOriginalStart
          ||payload.calendarNativeRecurring||payload.todoistPhaseBVersion)return undefined;
        exact=comment;
      }
      return exact;
    };
    const live=async():Promise<string|undefined>=>{
      if(!terminal(await this.currentTask(clients.todoist,mapping.taskId)))return undefined;
      try {
        const current=await clients.calendar.getEvent(mapping.eventId);
        if(!allowCancelled||!current||current.status!=="cancelled"||current.originalStartTime
          ||!standaloneCalendarCompletionIdentity({...current,status:"confirmed"},mapping,true))return undefined;
        const version=current.etag||current.updated;
        return version?"cancelled:"+version:undefined;
      }catch(error){const status=Number((error as {status?:number}).status);
        if(status===404)return allowCancelled?undefined:"absent";
        if(status===410)return undefined;throw error;}
    };
    const first=await inventory();
    const observedVersion=await live();
    if(!first||!observedVersion||!await this.state.mutationAllowed(profile)
      ||await this.state.syncBlocked(profile,{taskId:mapping.taskId,eventId:mapping.eventId}))return false;
    const cancelledVersion=allowCancelled?observedVersion:undefined;
    const token=await this.state.fenceMissingCalendarCompletedComment(mapping,completedAt,undefined,cancelledVersion);
    if(!token)return false;
    try {
      const fresh=await inventory();
      if(!fresh||fresh.content!==first.content||await live()!==observedVersion)return false;
      const direct=await clients.todoist.getComment(mapping.projectCommentId);
      if(direct.id!==fresh.id||direct.project_id!==projectId||direct.task_id||direct.is_deleted||direct.content!==fresh.content
        ||!await this.state.mutationAllowed(profile)
        ||await live()!==observedVersion
        ||!await this.state.fenceMissingCalendarCompletedComment(mapping,completedAt,token,cancelledVersion))return false;
      await clients.todoist.deleteComment(fresh.id);
      const remaining=await clients.todoist.listProjectComments(projectId,true);
      if(remaining.some(c=>c.id===fresh.id&&!c.is_deleted))return false;
      return true;
    }finally{await this.state.endMappingRetirement(mapping.taskId,token);}
  }

  /** Retire only the provider correlation after an exact completed task's finite series has no live future occurrence. */
  private async retireExpiredFiniteSeriesMapping(profile: Profile, mapping: Mapping, listedTask: TodoistTask | undefined,
    clients: ClientPair): Promise<boolean | string | undefined> {
    const defer = (reason: string): string => `finite_series_${reason}`;
    if (!listedTask) return defer("completed_snapshot_missing");
    if (listedTask.is_completed !== true || listedTask.is_deleted || typeof listedTask.completed_at !== "string") return undefined;
    if (!mapping.seriesId || !mapping.masterEventId || !mapping.projectCommentId || !mapping.mappingRevision
      || !mapping.updatedAt || !Number.isFinite(Date.parse(mapping.updatedAt)) || mapping.profile !== profile
      || mapping.projectId !== profiles[profile].todoistProjectId
      || mapping.calendarId && mapping.calendarId !== profiles[profile].calendarId
      || mapping.recurrenceOwner === "todoist" || mapping.calendarNativeRecurring || mapping.todoistPhaseBVersion)
      return mapping.eventId === mapping.masterEventId ? defer("mapping_scope_or_authority_unverified") : undefined;
    if (typeof clients.calendar.listEventInstances !== "function" || typeof clients.calendar.getTimeZone !== "function"
      || typeof clients.calendar.listLinkedEventsByTodoistTaskId !== "function"
      || typeof clients.calendar.updateSharedEventPropertiesIfUnchanged !== "function")
      return undefined;
    const completedAt = listedTask.completed_at;
    if (!Number.isFinite(Date.parse(completedAt)) || Date.now() - Date.parse(completedAt) < COMPLETED_TASK_GRACE_MS) return undefined;
    const projectId = profiles[profile].todoistProjectId;
    const calendarId = profiles[profile].calendarId;
    const state = this.state as unknown as ReconciliationStore;
    const exactMappingEntry = (entry: ReturnType<typeof buildProjectMappingIndex>["parsed"][number]) => {
      const value = entry.payload;
      const stableSeriesOnly = mapping.eventId === mapping.masterEventId
        && !value.originalStart && !value.activeInstanceId && !value.activeEffectiveStart;
      return entry.comment.id === mapping.projectCommentId && entry.comment.project_id === projectId
        && !entry.comment.task_id && !entry.comment.is_deleted && value.profile === profile
        && value.projectId === projectId && value.taskId === mapping.taskId && value.eventId === mapping.eventId
        && value.seriesId === mapping.seriesId && value.masterEventId === mapping.masterEventId
        && (stableSeriesOnly || !mapping.originalStart || value.originalStart === mapping.originalStart)
        && value.updatedAt === mapping.updatedAt
        && value.mappingRevision === mapping.mappingRevision
        && (!value.calendarId || value.calendarId === calendarId)
        && value.recurrenceOwner !== "todoist" && !value.calendarNativeRecurring && !value.todoistPhaseBVersion;
    };
    const identityIds = new Set([mapping.taskId, mapping.eventId, mapping.masterEventId, mapping.seriesId]);
    const readProjectEvidence = async () => {
      let exact: ReturnType<typeof buildProjectMappingIndex>["parsed"][number] | undefined;
      for (const candidateProfile of Object.keys(profiles) as Profile[]) {
        const todoist = candidateProfile === profile ? clients.todoist : (await this.clients(candidateProfile)).todoist;
        if (typeof todoist.listProjectComments !== "function") return undefined;
        const index = buildProjectMappingIndex(await todoist.listProjectComments(
          profiles[candidateProfile].todoistProjectId, true,
        ));
        if (index.malformed.some(entry => [...identityIds].some(id => entry.comment.content?.includes(id)))) return undefined;
        const related = index.parsed.filter(entry => [...identityIds].some(id => [entry.payload.taskId,
          entry.payload.eventId, entry.payload.seriesId, entry.payload.masterEventId,
          entry.payload.activeInstanceId].includes(id)));
        if (candidateProfile !== profile) {
          if (related.length) return undefined;
          continue;
        }
        if (related.length !== 1 || !exactMappingEntry(related[0])) return undefined;
        exact = related[0];
      }
      if (!exact) return undefined;
      let direct;
      try { direct = await clients.todoist.getComment(mapping.projectCommentId!); }
      catch (error) { if ([404, 410].includes(Number((error as { status?: number }).status))) return undefined; throw error; }
      return direct.id === mapping.projectCommentId && direct.project_id === projectId
        && !direct.task_id && !direct.is_deleted && direct.content === exact.comment.content
        ? { entry: exact, content: direct.content } : undefined;
    };
    const verifyNoProjectClaims = async () => {
      for (const candidateProfile of Object.keys(profiles) as Profile[]) {
        const todoist = candidateProfile === profile ? clients.todoist : (await this.clients(candidateProfile)).todoist;
        if (typeof todoist.listProjectComments !== "function") return false;
        const index = buildProjectMappingIndex(await todoist.listProjectComments(
          profiles[candidateProfile].todoistProjectId, true,
        ));
        if (index.malformed.some(entry => [...identityIds].some(id => entry.comment.content?.includes(id)))
          || index.parsed.some(entry => [...identityIds].some(id => [entry.payload.taskId,
            entry.payload.eventId, entry.payload.seriesId, entry.payload.masterEventId,
            entry.payload.activeInstanceId].includes(id)))) return false;
      }
      return true;
    };
    const readProviderEvidence = async () => {
      const [liveTask, master, mappedEvent, instances, timeZone, linkedEvents, project] = await Promise.all([
        this.currentTask(clients.todoist, mapping.taskId),
        this.currentEvent(clients.calendar, mapping.masterEventId!),
        this.currentEvent(clients.calendar, mapping.eventId),
        clients.calendar.listEventInstances(mapping.masterEventId!),
        clients.calendar.getTimeZone(),
        typeof clients.calendar.listLinkedEventsByTodoistTaskId === "function"
          ? clients.calendar.listLinkedEventsByTodoistTaskId(mapping.taskId, calendarId) : Promise.resolve(undefined),
        readProjectEvidence(),
      ]);
      let exactTask = liveTask;
      if (!exactTask || exactTask.is_completed !== true) {
        if (typeof clients.todoist.findCompletedTaskById !== "function") return undefined;
        exactTask = await clients.todoist.findCompletedTaskById(mapping.taskId, completedAt);
      }
      if (!exactTask || exactTask.id !== mapping.taskId || exactTask.project_id !== projectId
        || exactTask.is_completed !== true || exactTask.is_deleted || exactTask.completed_at !== completedAt
        || !master || !mappedEvent || !project
        || master.id !== mapping.masterEventId || master.status !== "confirmed" || master.recurringEventId
        || master.iCalUID !== mapping.seriesId || !master.etag
        || !finiteSeriesHasNoFutureLiveInstances(master, instances, Date.now(), timeZone)
        || !linkedEvents) return undefined;
      const stableSeriesOnlyMapping = mapping.eventId === master.id
        && !project.entry.payload.originalStart && !project.entry.payload.activeInstanceId
        && !project.entry.payload.activeEffectiveStart;
      const terminalOccurrences = instances.filter(instance => instance.status === "confirmed"
        && instance.recurringEventId === master.id && startsMatch(instance, exactTask));
      const terminalOccurrence = stableSeriesOnlyMapping
        ? terminalOccurrences.length === 1 ? terminalOccurrences[0] : undefined
        : mappedEvent;
      if (mappedEvent.id !== mapping.eventId || mappedEvent.status !== "confirmed" || !mappedEvent.etag
        || (stableSeriesOnlyMapping
          ? mappedEvent.id !== master.id
          : mappedEvent.id === master.id || mappedEvent.recurringEventId !== master.id
            || !mappedEvent.originalStartTime
            || (mapping.originalStart && (mappedEvent.originalStartTime.dateTime || mappedEvent.originalStartTime.date) !== mapping.originalStart)))
        return undefined;
      const originalStart = terminalOccurrence?.originalStartTime?.dateTime || terminalOccurrence?.originalStartTime?.date;
      if (!terminalOccurrence || !originalStart || stableSeriesOnlyMapping && !startsMatch(terminalOccurrence, exactTask)
        || (stableSeriesOnlyMapping
          ? Boolean(project.entry.payload.originalStart || project.entry.payload.activeInstanceId
            || project.entry.payload.activeEffectiveStart)
          : project.entry.payload.originalStart !== originalStart
            || project.entry.payload.activeInstanceId && project.entry.payload.activeInstanceId !== mapping.eventId
            || project.entry.payload.activeEffectiveStart && terminalOccurrence.start?.dateTime !== project.entry.payload.activeEffectiveStart
              && terminalOccurrence.start?.date !== project.entry.payload.activeEffectiveStart))
        return undefined;
      const relatedInstances = instances.filter(instance => instance.id === terminalOccurrence.id);
      if (relatedInstances.length !== 1 || relatedInstances[0].etag !== terminalOccurrence.etag
        || (relatedInstances[0].originalStartTime?.dateTime || relatedInstances[0].originalStartTime?.date) !== originalStart)
        return undefined;
      for (const event of [master, ...instances]) {
        const shared = event.extendedProperties?.shared || {};
        const owners = [shared.taskId, shared.syncTaskId].filter((id): id is string => Boolean(id));
        if (owners.some(id => id !== mapping.taskId)
          || shared.syncProfile && shared.syncProfile !== profile
          || shared.syncCalendarId && shared.syncCalendarId !== calendarId
          || shared.syncMasterEventId && shared.syncMasterEventId !== master.id
          || shared.syncSeriesId && shared.syncSeriesId !== mapping.seriesId
          || shared.syncEventId && ![master.id, mapping.eventId, terminalOccurrence.id].includes(shared.syncEventId)
          || shared.syncHistoryTaskId || shared.syncHistoryMasterId || shared.syncHistorySuccessorId
          || shared.syncHistoryOnly === "true") return undefined;
        if (shared.syncSource && !["todoist", "calendar"].includes(shared.syncSource)
          || shared.syncRecurrenceOwner && !["todoist", "calendar"].includes(shared.syncRecurrenceOwner)
          || shared.syncSchemaVersion && !["1", "2"].includes(shared.syncSchemaVersion)
          || shared.syncTodoistPhaseBVersion && shared.syncTodoistPhaseBVersion !== "1"
          || shared.todoistPhaseBVersion && shared.todoistPhaseBVersion !== "1"
          || shared.syncCalendarNative && !["1", "true"].includes(shared.syncCalendarNative)
          || shared.syncActiveInstanceId && shared.syncActiveInstanceId !== mapping.eventId
            && shared.syncActiveInstanceId !== terminalOccurrence.id
          || shared.syncOriginalStart && shared.syncOriginalStart !== originalStart
          || shared.syncActiveEffectiveStart && project.entry.payload.activeEffectiveStart
            && shared.syncActiveEffectiveStart !== project.entry.payload.activeEffectiveStart
          || shared.syncProgressVersion && shared.syncProgressVersion !== "1"
          || shared.syncCompletedThrough && !Number.isFinite(Date.parse(shared.syncCompletedThrough))) return undefined;
      }
      const uniqueLinked = new Map(linkedEvents.map(event => [event.id, event]));
      if (uniqueLinked.size !== linkedEvents.length || linkedEvents.some(event => event.id !== master.id
        && event.recurringEventId !== master.id)) return undefined;
      const linkedIds = new Set(uniqueLinked.keys());
      if (instances.some(event => event.id !== master.id
        && [event.extendedProperties?.shared?.taskId, event.extendedProperties?.shared?.syncTaskId]
          .includes(mapping.taskId) && !linkedIds.has(event.id))) return undefined;
      for (const event of linkedEvents) {
        const shared = event.extendedProperties?.shared || {};
        const owners = [shared.taskId, shared.syncTaskId].filter((id): id is string => Boolean(id));
        if (owners.some(id => id !== mapping.taskId)
          || shared.syncProfile && shared.syncProfile !== profile
          || shared.syncCalendarId && shared.syncCalendarId !== calendarId
          || shared.syncMasterEventId && shared.syncMasterEventId !== master.id
          || shared.syncSeriesId && shared.syncSeriesId !== mapping.seriesId
          || shared.syncHistoryTaskId || shared.syncHistoryMasterId || shared.syncHistorySuccessorId
          || shared.syncHistoryOnly === "true") return undefined;
      }
      const relevantCalendar = [master, ...instances].map(event => ({ id: event.id, status: event.status,
        recurringEventId: event.recurringEventId || null, etag: event.etag || null, updated: event.updated || null,
        start: event.start || null, originalStartTime: event.originalStartTime || null,
        recurrence: event.id === master.id ? event.recurrence || null : null,
        shared: event.extendedProperties?.shared || {},
      }));
      return { task: exactTask, master, mappedEvent, terminalOccurrence, instances, linkedEvents, project,
        mapping: { ...mapping, recurrenceId: master.id, originalStart,
          ...(project.entry.payload.activeInstanceId ? { activeInstanceId: project.entry.payload.activeInstanceId } : {}),
          ...(project.entry.payload.activeEffectiveStart ? { activeEffectiveStart: project.entry.payload.activeEffectiveStart } : {}),
          ...(project.entry.payload.recurrenceOwner ? { recurrenceOwner: project.entry.payload.recurrenceOwner } : {}) },
        fingerprint: JSON.stringify([exactTask.updated_at || null, exactTask.completed_at, exactTask.due || null,
          relevantCalendar, project.content]) };
    };
    if (!await this.state.mutationAllowed(profile)
      || await this.state.syncBlocked(profile, { taskId: mapping.taskId, eventId: mapping.masterEventId }))
      return defer("mutation_or_sync_fence_blocked");
    let initial;
    try { initial = await readProviderEvidence(); }
    catch (error) {
      if (error instanceof Error && /instance inventory|page limit|pagination|invalid items|unattributable/i.test(error.message))
        return defer("complete_instance_inventory_unavailable");
      throw error;
    }
    if (!initial) return defer("provider_identity_or_terminal_inventory_unverified");
    mapping = initial.mapping;
    const reservation = await this.reserveMappingRetirement(mapping, { kind: "occurrence", completedAt });
    if (!reservation) return defer("retirement_reservation_rejected");
    try {
      const beforeCommit = await readProviderEvidence();
      if (!beforeCommit || beforeCommit.fingerprint !== initial.fingerprint
        || !await this.state.mutationAllowed(profile)
        || await this.state.syncBlocked(profile, { taskId: mapping.taskId, eventId: mapping.masterEventId }))
        return defer("provider_evidence_changed_before_retirement");
      const retirementOwner = this.store?.retireVerifiedCompletedOccurrenceMapping
        ? this.store : state;
      const retire = retirementOwner.retireVerifiedCompletedOccurrenceMapping;
      if (typeof retire !== "function"
        || !await retire.call(retirementOwner, mapping, completedAt, reservation.token || "", true))
        return defer("conditional_state_retirement_rejected");
      const correlationKeys = ["taskId", "syncTaskId", "syncEventId", "syncMasterEventId", "syncSeriesId",
        "syncProfile", "syncCalendarId", "syncSchemaVersion", "syncSource", "syncRecurrenceOwner",
        "syncCalendarNative", "syncTodoistPhaseBVersion", "syncActiveInstanceId", "syncOriginalStart",
        "syncActiveEffectiveStart", "syncProgressVersion", "syncCompletedThrough", "todoistPhaseBVersion",
        "todoistRecurrence", "todoistAnchorStart", "todoistAnchorEnd", "todoistAnchorAllDay",
        "todoistAnchorTimeZone", "todoistTemplateSummary", "todoistTemplateDescription"];
      const scheduleFingerprint = (master: CalendarEvent, instances: CalendarEvent[]) => JSON.stringify([
        master.id, master.status, master.recurrence || null, master.start || null, master.end || null,
        instances.map(event => [event.id, event.status, event.recurringEventId, event.start || null,
          event.end || null, event.originalStartTime || null]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      ]);
      const scheduledState = scheduleFingerprint(beforeCommit.master, beforeCommit.instances);
      const linkedForCleanup = [...beforeCommit.linkedEvents]
        .filter(event => event.id !== beforeCommit.master.id)
        .concat(beforeCommit.master);
      for (const event of linkedForCleanup) {
        const shared = event.extendedProperties?.shared || {};
        const changes: Record<string, null> = {};
        for (const key of correlationKeys) {
          const value = shared[key];
          if (value === undefined || value === null) continue;
          if (key === "taskId" || key === "syncTaskId") {
            if (value !== mapping.taskId) return defer("calendar_shared_owner_changed");
          } else if (key === "syncProfile" && value !== profile
            || key === "syncCalendarId" && value !== calendarId
            || key === "syncMasterEventId" && value !== mapping.masterEventId
            || key === "syncSeriesId" && value !== mapping.seriesId
            || key === "syncEventId" && ![mapping.eventId, mapping.masterEventId,
              beforeCommit.terminalOccurrence.id].includes(value)
            || key === "syncActiveInstanceId" && value !== mapping.eventId
              && value !== beforeCommit.terminalOccurrence.id
            || key === "syncOriginalStart" && value !== mapping.originalStart
            || key === "syncSource" && !["todoist", "calendar"].includes(value)
            || key === "syncRecurrenceOwner" && !["todoist", "calendar"].includes(value)
            || key === "syncSchemaVersion" && !["1", "2"].includes(value)
            || key === "syncTodoistPhaseBVersion" && value !== "1"
            || key === "todoistPhaseBVersion" && value !== "1") {
            return defer("calendar_shared_correlation_changed");
          }
          changes[key] = null;
        }
        if (!Object.keys(changes).length) continue;
        if (!event.etag || typeof clients.calendar.updateSharedEventPropertiesIfUnchanged !== "function")
          return defer("calendar_shared_correlation_cleanup_unavailable");
        try { await clients.calendar.updateSharedEventPropertiesIfUnchanged(event.id, event.etag, changes); }
        catch (error) {
          if (Number((error as { status?: number }).status) === 412) return defer("calendar_changed_during_correlation_cleanup");
          throw error;
        }
      }
      const afterMetadata = await Promise.all([
        this.currentEvent(clients.calendar, mapping.masterEventId!),
        clients.calendar.listEventInstances(mapping.masterEventId!),
        clients.calendar.listLinkedEventsByTodoistTaskId(mapping.taskId, calendarId),
        readProjectEvidence(),
      ]);
      const [verifiedMaster, verifiedInstances, remainingLinked, verifiedProject] = afterMetadata;
      if (!verifiedMaster || !verifiedProject || scheduleFingerprint(verifiedMaster, verifiedInstances) !== scheduledState
        || remainingLinked.length > 0
        || [verifiedMaster, ...verifiedInstances].some(event => correlationKeys.some(key =>
          event.extendedProperties?.shared?.[key] !== undefined && event.extendedProperties.shared[key] !== null)))
        return defer("calendar_correlation_cleanup_not_verified");
      await clients.todoist.deleteComment(mapping.projectCommentId!);
      let deletedComment;
      try { deletedComment = await clients.todoist.getComment(mapping.projectCommentId!); }
      catch (error) { if (![404, 410].includes(Number((error as { status?: number }).status))) throw error; }
      if (deletedComment && (deletedComment.id !== mapping.projectCommentId || !deletedComment.is_deleted))
        return defer("project_mapping_comment_delete_not_verified");
      if (!await verifyNoProjectClaims()) return defer("project_mapping_claim_remains_after_retirement");
      await this.state.audit(profile, "todoist_snapshot_reconcile_completed_finite_series_retirement_verified", {
        taskId: mapping.taskId, eventId: mapping.eventId, masterEventId: mapping.masterEventId,
        completedAt, reason: "finite_series_has_no_future_live_occurrences_after_grace",
      });
      return true;
    } finally { await this.releaseMappingRetirement(mapping, reservation); }
  }

  private async retireCompletedHistoricalOccurrence(profile: Profile, mapping: Mapping, clients: ClientPair,
    completedTask?: TodoistTask): Promise<boolean|string> {
    let deferredReason="occurrence_identity_unverified";
    let deletedProjectCommentContent:string|undefined;
    const projectId=profiles[profile].todoistProjectId, calendarId=profiles[profile].calendarId;
    if(mapping.profile!==profile||mapping.projectId&&mapping.projectId!==projectId
      ||mapping.calendarId&&mapping.calendarId!==calendarId
      ||mapping.recurrenceOwner==="todoist"||mapping.calendarNativeRecurring||mapping.todoistPhaseBVersion)
      return "mapping_scope_or_owner_unverified";
    // A newer provider-owned project comment may be the only authoritative
    // mapping revision when legacy rows have a missing revision or were
    // partially expired. Re-read that exact comment inventory and merge only
    // non-conflicting identity fields before the occurrence proof.
    if(!mapping.projectCommentId||!mapping.mappingRevision||!mapping.updatedAt
      ||!Number.isFinite(Date.parse(mapping.updatedAt))||!mapping.projectId){
      if(typeof clients.todoist.listProjectComments!=="function")return "provider_mapping_comment_unavailable";
      const index=buildProjectMappingIndex(await clients.todoist.listProjectComments(projectId,true));
      const related=[mapping.taskId,mapping.eventId,mapping.masterEventId,mapping.seriesId]
        .filter((id):id is string=>Boolean(id));
      if(index.malformed.some(entry=>related.some(id=>entry.comment.content?.includes(id))))
        return "provider_mapping_comment_malformed_related_claim";
      const exact=index.parsed.filter(entry=>entry.payload.taskId===mapping.taskId
        &&entry.payload.eventId===mapping.eventId);
      let entry:ReturnType<typeof buildProjectMappingIndex>["parsed"][number]|undefined=exact[0];
      if(exact.length>1)return "provider_mapping_comment_missing_or_ambiguous";
      if(!entry&&mapping.projectCommentId&&typeof clients.todoist.getComment==="function"){
        // A deleted project breadcrumb remains useful as exact historical
        // identity evidence when Todoist still returns it by ID. The full
        // active inventory above must contain no competing task/event claim.
        // The deleted comment is never recreated or deleted again.
        try{
          const deleted=await clients.todoist.getComment(mapping.projectCommentId);
          if(deleted.id===mapping.projectCommentId&&deleted.project_id===projectId&&!deleted.task_id
            &&deleted.is_deleted===true){
            const parsed=buildProjectMappingIndex([{...deleted,is_deleted:false}]);
            if(parsed.parsed.length===1&&parsed.malformed.length===0)entry=parsed.parsed[0];
            if(entry?.comment.id===deleted.id&&entry.payload.taskId===mapping.taskId
              &&entry.payload.eventId===mapping.eventId)deletedProjectCommentContent=deleted.content;
            else entry=undefined;
          }
        }catch(error){if(![404,410].includes(Number((error as {status?:number}).status)))throw error;}
      }
      if(!entry)return "provider_mapping_comment_missing_or_ambiguous";
      const fresh=mappingFromProjectMappingComment(entry);
      if(entry.comment.id!==mapping.projectCommentId||entry.comment.project_id!==projectId||entry.comment.task_id
        ||entry.comment.is_deleted
        ||fresh.profile!==profile||fresh.projectId!==projectId||fresh.taskId!==mapping.taskId||fresh.eventId!==mapping.eventId
        ||mapping.projectCommentId&&mapping.projectCommentId!==fresh.projectCommentId
        ||mapping.mappingRevision&&fresh.mappingRevision!<mapping.mappingRevision
        ||mapping.updatedAt&&Date.parse(fresh.updatedAt)<Date.parse(mapping.updatedAt))
        return "provider_mapping_comment_identity_or_version_mismatch";
      const identityFields=["calendarId","recurrenceOwner","seriesId","masterEventId","activeInstanceId",
        "originalStart","activeEffectiveStart","calendarProgressVersion","completedThroughOriginalStart",
        "calendarNativeRecurring","todoistPhaseBVersion"] as const;
      if(identityFields.some(field=>mapping[field]!==undefined&&fresh[field]!==undefined
        &&mapping[field]!==fresh[field]))return "provider_mapping_comment_conflicts_with_legacy_identity";
      mapping={...mapping,...fresh,...Object.fromEntries(identityFields.flatMap(field=>
        mapping[field]!==undefined&&fresh[field]===undefined?[[field,mapping[field]]]:[]))};
    }
    if(mapping.projectId!==projectId||!mapping.projectCommentId||!mapping.mappingRevision||!mapping.updatedAt)
      return "provider_mapping_comment_identity_incomplete";
    const readLive=async()=>{
      const [currentTask,occurrence]=await Promise.all([this.currentTask(clients.todoist,mapping.taskId),
        this.currentEvent(clients.calendar,mapping.eventId)]);
      let task=currentTask;
      // Todoist's exact task GET is active-only. For completed tasks, require
      // a fresh exact match from the bounded completed-task inventory, anchored
      // to the completion timestamp observed in the reconciliation snapshot.
      if(!task&&completedTask?.id===mapping.taskId&&typeof completedTask.completed_at==="string"
        &&typeof clients.todoist.findCompletedTaskById==="function"){
        const evidence=await clients.todoist.findCompletedTaskById(mapping.taskId,completedTask.completed_at);
        if(evidence?.id===mapping.taskId&&evidence.completed_at===completedTask.completed_at)task=evidence;
      }
      const masterId=occurrence?.recurringEventId;
      if(!masterId||mapping.masterEventId&&mapping.masterEventId!==masterId
        ||mapping.recurrenceId&&mapping.recurrenceId!==masterId){deferredReason="occurrence_master_identity_mismatch";return undefined;}
      const master=await this.currentEvent(clients.calendar,masterId);
      const seriesId=master?.iCalUID;
      if(!seriesId||mapping.seriesId&&mapping.seriesId!==seriesId){deferredReason="series_identity_mismatch";return undefined;}
      const originalStart=occurrence?.originalStartTime?.dateTime||occurrence?.originalStartTime?.date;
      if(!originalStart||mapping.originalStart&&mapping.originalStart!==originalStart){deferredReason="original_occurrence_start_mismatch";return undefined;}
      const resolved={...mapping,recurrenceId:masterId,seriesId,masterEventId:masterId,originalStart};
      const identityFailure=historicalOccurrenceCompletionIdentityFailure({profile,projectId,calendarId,
        mapping:resolved,task,occurrence,master});
      if(identityFailure){deferredReason=`historical_${identityFailure}`;return undefined;}
      const masterShared=master!.extendedProperties?.shared||{};
      const owners=[...new Set([masterShared.taskId,masterShared.syncTaskId].filter((id):id is string=>Boolean(id)))];
      if(owners.length>1||owners[0]===resolved.taskId
        ||!owners.length&&masterShared.syncRecurrenceOwner==="todoist"){
        deferredReason="active_series_owner_ambiguous";return undefined;
      }
      let activeTask:TodoistTask|undefined;
      if(owners.length){
        const activeTaskId=owners[0];
        try{activeTask=await clients.todoist.getTask(activeTaskId);}
        catch(error){if(Number((error as {status?:number}).status)===404){deferredReason="active_series_task_missing";return undefined;}throw error;}
        const activeDue=activeTask.due?.datetime||activeTask.due?.date;
        const effectiveStart=occurrence!.start?.dateTime||occurrence!.start?.date;
        const activeDueMs=activeDue?Date.parse(activeDue):NaN;
        const occurrenceMs=effectiveStart?Date.parse(effectiveStart):NaN;
        if(activeTask.id!==activeTaskId||activeTask.project_id!==projectId||activeTask.is_deleted
          ||activeTask.is_completed||activeTask.completed_at||!activeTask.due?.is_recurring
          ||!Number.isFinite(activeDueMs)||!Number.isFinite(occurrenceMs)||activeDueMs<=occurrenceMs){
          deferredReason="active_series_task_not_current_recurring_owner";return undefined;
        }
      }
      return {task:task!,occurrence:occurrence!,master:master!,mapping:resolved,activeTask};
    };
    const live=await readLive();
    if(!live)return deferredReason;
    mapping=live.mapping;
    const completedAt=live.task.completed_at!;
    const providerVersion=JSON.stringify([live.occurrence.etag||live.occurrence.updated,
      live.master.etag||live.master.updated,live.task.updated_at||null,live.activeTask?.id||null,
      live.activeTask?.updated_at||null,live.activeTask?.due?.datetime||live.activeTask?.due?.date||null]);
    const state=this.state as unknown as StateRepository;
    const pair=await state.readCompletedCalendarProjectionPair?.(profile,mapping.taskId,mapping.eventId);
    const matches=(row:Record<string,unknown>|undefined)=>!row||row.profile===profile&&row.taskId===mapping.taskId
      &&row.eventId===mapping.eventId
      &&(row.completedAt===completedAt||typeof row.completedAt==="string"
        &&Math.abs(Date.parse(row.completedAt)-Date.parse(completedAt))<=2_000
        &&["seriesId","masterEventId","originalStart"].some(field=>row[field]===undefined))
      // Pre-occurrence-retirement completion markers can be partial. Their
      // missing recurrence fields are accepted only after readLive() has
      // independently verified the exact occurrence, master, owner and task.
      // Any recurrence identity that is present must still match exactly.
      &&(row.seriesId===undefined||row.seriesId===mapping.seriesId)
      &&(row.masterEventId===undefined||row.masterEventId===mapping.masterEventId)
      &&(row.originalStart===undefined||row.originalStart===mapping.originalStart)
      &&row.reopenedAt===undefined&&(row.recurrenceOwner===undefined||row.recurrenceOwner==="calendar");
    if(pair&&(!matches(pair.event)||!matches(pair.task)))return "completion_marker_identity_or_time_mismatch";
    let existingMarker=Boolean(pair&&(pair.event||pair.task));
    const inventory=async(allowMissing:boolean)=>{
      const exact:Array<{profile:Profile;comment:import("./mapping-comments.js").TodoistCommentRecord;payload:import("./mapping-comments.js").ProjectMappingCommentPayload}>=[];
      let ambiguous=false;
      for(const p of Object.keys(profiles) as Profile[]){
        const todoist=(await this.clients(p)).todoist;
        if(typeof todoist.listProjectComments!=="function")return undefined;
        const index=buildProjectMappingIndex(await todoist.listProjectComments(profiles[p].todoistProjectId,true));
        if(index.malformed.some(entry=>[mapping.taskId,mapping.eventId,mapping.masterEventId!,mapping.seriesId!]
          .some(id=>entry.comment.content?.includes(id))))return undefined;
        for(const entry of index.parsed){const x=entry.payload;
          const sameOccurrence=x.eventId===mapping.eventId, sameTask=x.taskId===mapping.taskId;
          if(sameOccurrence&&sameTask)exact.push({profile:p,comment:entry.comment,payload:x});
          else if(sameOccurrence||sameTask)ambiguous=true;
          else if(x.masterEventId===mapping.masterEventId||x.seriesId===mapping.seriesId||x.eventId===mapping.masterEventId){
            // A distinct active series breadcrumb is expected and preserved.
            // It must remain in this profile and name a different task.
            if(p!==profile||x.profile!==profile||x.projectId!==projectId||x.taskId===mapping.taskId
              ||x.masterEventId&&x.masterEventId!==mapping.masterEventId
              ||x.seriesId&&x.seriesId!==mapping.seriesId)ambiguous=true;
          }
        }
      }
      if(ambiguous)return undefined;
      if(exact.length===0)return allowMissing&&(existingMarker||deletedProjectCommentContent!==undefined)
        ?{profile,comment:undefined,payload:undefined}:undefined;
      if(exact.length!==1)return undefined;
      const x=exact[0];
      return x.profile===profile&&x.comment.id===mapping.projectCommentId&&x.comment.project_id===projectId
        &&!x.comment.task_id&&!x.comment.is_deleted&&x.payload.profile===profile&&x.payload.projectId===projectId
        &&x.payload.taskId===mapping.taskId&&x.payload.eventId===mapping.eventId
        &&(!x.payload.seriesId||x.payload.seriesId===mapping.seriesId)
        &&(!x.payload.masterEventId||x.payload.masterEventId===mapping.masterEventId)
        &&(!x.payload.originalStart||x.payload.originalStart===mapping.originalStart)&&x.payload.updatedAt===mapping.updatedAt
        &&(mapping.mappingRevision===undefined||x.payload.mappingRevision===mapping.mappingRevision)
        &&x.payload.recurrenceOwner!=="todoist"&&!x.payload.calendarNativeRecurring&&!x.payload.todoistPhaseBVersion
        ?x:undefined;
    };
    const exactComment=await inventory(existingMarker||deletedProjectCommentContent!==undefined);
    if(!exactComment)return "project_mapping_comment_missing_ambiguous_or_changed";
    if(!await this.state.mutationAllowed(profile)
      ||await this.state.syncBlocked(profile,{taskId:mapping.taskId,eventId:mapping.eventId}))return "mutation_or_sync_fence_blocked";
    const marker={profile,taskId:mapping.taskId,eventId:mapping.eventId,completedAt,
      recurrenceOwner:"calendar" as const,seriesId:mapping.seriesId,masterEventId:mapping.masterEventId,
      originalStart:mapping.originalStart,verifyLegacyOccurrence:true as const};
    await this.state.putCompletedCalendarProjection(marker);
    existingMarker=true;
    const reservation=await this.reserveMappingRetirement(mapping,{kind:"occurrence",completedAt});
    if(!reservation)return "mapping_version_reservation_failed";
    try{
      const baselineStatus=await state.completedOccurrenceRetirementBaselineStatus(mapping,completedAt);
      if(baselineStatus!=="clear")return `completed_occurrence_baseline_${baselineStatus}`;
      const current=await readLive();
      let comment:import("./mapping-comments.js").TodoistCommentRecord|undefined;
      try{comment=await clients.todoist.getComment(mapping.projectCommentId!);}
      catch(error){if(![404,410].includes(Number((error as {status?:number}).status)))throw error;}
      if(comment?.id!==undefined&&comment.id!==mapping.projectCommentId)return "project_comment_id_changed";
      if(deletedProjectCommentContent!==undefined&&(!comment||comment.id!==mapping.projectCommentId
        ||comment.project_id!==projectId||comment.task_id||comment.is_deleted!==true
        ||comment.content!==deletedProjectCommentContent))return "deleted_project_comment_changed";
      if(comment?.is_deleted)comment=undefined;
      const reindexed=await inventory(true);
      if(!current||current.task.completed_at!==completedAt
        ||JSON.stringify([current.occurrence.etag||current.occurrence.updated,
          current.master.etag||current.master.updated,current.task.updated_at||null,current.activeTask?.id||null,
          current.activeTask?.updated_at||null,current.activeTask?.due?.datetime||current.activeTask?.due?.date||null])!==providerVersion||!reindexed
        ||Boolean(reindexed.comment)!==Boolean(exactComment.comment)
        ||reindexed.comment&&exactComment.comment&&(reindexed.comment.id!==exactComment.comment.id
          ||reindexed.comment.content!==exactComment.comment.content)
        ||Boolean(comment)!==Boolean(exactComment.comment)
        ||comment&&(comment.id!==exactComment.comment?.id||comment.content!==exactComment.comment?.content
          ||comment.project_id!==projectId||comment.task_id||comment.is_deleted)
        ||!await this.state.mutationAllowed(profile)
        ||await this.state.syncBlocked(profile,{taskId:mapping.taskId,eventId:mapping.eventId}))return "provider_or_retirement_fence_changed_before_cleanup";
      if(comment){
        await clients.todoist.deleteComment(mapping.projectCommentId!);
        try{const after=await clients.todoist.getComment(mapping.projectCommentId!);
          if(after.id===mapping.projectCommentId&&!after.is_deleted)return "project_comment_delete_not_confirmed";
        }catch(error){if(![404,410].includes(Number((error as {status?:number}).status)))throw error;}
      }
      const postCommentDelete=await readLive();
      if(!postCommentDelete||postCommentDelete.task.completed_at!==completedAt
        ||JSON.stringify([postCommentDelete.occurrence.etag||postCommentDelete.occurrence.updated,
          postCommentDelete.master.etag||postCommentDelete.master.updated,postCommentDelete.task.updated_at||null,
          postCommentDelete.activeTask?.id||null,postCommentDelete.activeTask?.updated_at||null,
          postCommentDelete.activeTask?.due?.datetime||postCommentDelete.activeTask?.due?.date||null])!==providerVersion
        ||!await this.state.mutationAllowed(profile)
        ||await this.state.syncBlocked(profile,{taskId:mapping.taskId,eventId:mapping.eventId}))return "provider_or_retirement_fence_changed_after_comment_cleanup";
      const owner=this.store?.retireVerifiedCompletedOccurrenceMapping?this.store:state;
      const retire=owner.retireVerifiedCompletedOccurrenceMapping;
      if(typeof retire!=="function")return "mapping_retirement_transaction_unavailable";
      const retired=await retire.call(owner,mapping,completedAt,reservation.token||"");
      if(retired)await this.state.audit(profile,"todoist_snapshot_reconcile_historical_occurrence_retired",{
        taskId:mapping.taskId,eventId:mapping.eventId,masterEventId:mapping.masterEventId,completedAt,
        reason:"verified_completed_one_off_historical_occurrence_after_grace"});
      return retired||"mapping_retirement_compare_and_swap_failed";
    }finally{await this.releaseMappingRetirement(mapping,reservation);}
  }

  /**
   * Fresh positive completion is authoritative for standalone retirement.
   * Project comment identity and a stable exact provider pair, not legacy
   * baseline chronology, establish eligibility. Commit state before removing
   * the provider breadcrumb so a failed state transaction is discoverable.
   */
  private async retireFreshCompletedStandaloneCandidate(
    profile: Profile, mapping: Mapping, clients: ClientPair,
  ): Promise<boolean> {
    const projectId = profiles[profile].todoistProjectId;
    const calendarId = profiles[profile].calendarId;
    const defer = (reason: string): false => {
      logEvent("todoist_snapshot_reconcile_completed_retirement_precondition", {
        profile, taskId: mapping.taskId, eventId: mapping.eventId, reason,
      }, "reconciliation");
      return false;
    };
    if (mapping.profile !== profile || mapping.projectId !== projectId
      || mapping.calendarId && mapping.calendarId !== calendarId
      || !mapping.projectCommentId || !mapping.mappingRevision
      || !Number.isFinite(Date.parse(mapping.updatedAt))
      || mapping.recurrenceOwner || mapping.recurrenceId || mapping.seriesId || mapping.masterEventId
      || mapping.activeInstanceId || mapping.originalStart || mapping.activeEffectiveStart
      || mapping.calendarNativeRecurring || mapping.todoistPhaseBVersion
      || mapping.calendarProgressVersion || mapping.completedThroughOriginalStart)
      return defer("standalone_mapping_identity_incomplete_or_recurring");
    const commentId = mapping.projectCommentId;
    const revision = mapping.mappingRevision;
    const state = this.state as unknown as StateRepository;
    const owner = this.store?.retireVerifiedCompletedStandaloneMapping ? this.store : state;
    if (typeof owner.retireVerifiedCompletedStandaloneMapping !== "function"
      || typeof state.beginMappingRetirement !== "function") return defer("retirement_storage_unavailable");
    const ids = [mapping.taskId, mapping.eventId];
    const exactComment = (comment: Awaited<ReturnType<Todoist["getComment"]>>) => {
      const parsed = parseMappingComment({ ...comment, is_deleted: false });
      if (!parsed || "error" in parsed || comment.id !== commentId || comment.project_id !== projectId
        || comment.task_id || parsed.payload.profile !== profile || parsed.payload.projectId !== projectId
        || parsed.payload.taskId !== mapping.taskId || parsed.payload.eventId !== mapping.eventId
        || parsed.payload.mappingRevision !== revision
        || parsed.payload.calendarId && parsed.payload.calendarId !== calendarId
        || parsed.payload.recurrenceOwner || parsed.payload.seriesId || parsed.payload.masterEventId
        || parsed.payload.activeInstanceId || parsed.payload.originalStart || parsed.payload.activeEffectiveStart
        || parsed.payload.calendarNativeRecurring || parsed.payload.todoistPhaseBVersion
        || parsed.payload.calendarProgressVersion || parsed.payload.completedThroughOriginalStart) return undefined;
      return parsed;
    };
    const inventory = async () => {
      let exact: Awaited<ReturnType<Todoist["getComment"]>> | undefined;
      for (const p of Object.keys(profiles) as Profile[]) {
        const todoist = p === profile ? clients.todoist : (await this.clients(p)).todoist;
        if (typeof todoist.listProjectComments !== "function") return undefined;
        const index = buildProjectMappingIndex(await todoist.listProjectComments(profiles[p].todoistProjectId, true));
        if (index.malformed.some(entry => ids.some(id => entry.comment.content?.includes(id)))) return undefined;
        const related = index.parsed.filter(entry => ids.some(id => [entry.payload.taskId, entry.payload.eventId,
          entry.payload.seriesId, entry.payload.masterEventId, entry.payload.activeInstanceId].includes(id)));
        if (p !== profile) { if (related.length) return undefined; continue; }
        if (related.length > 1) return undefined;
        if (related.length === 1) {
          const candidate = related[0].comment;
          if (!exactComment(candidate) || candidate.is_deleted) return undefined;
          exact = candidate;
        }
      }
      return { exact };
    };
    const readComment = async () => {
      try { return await clients.todoist.getComment(commentId); }
      catch (error) {
        if ([404, 410].includes(Number((error as { status?: number }).status))) return undefined;
        throw error;
      }
    };
    const firstInventory = await inventory();
    if (!firstInventory) return defer("project_mapping_inventory_ambiguous");
    const originalComment = await readComment();
    if (originalComment && !exactComment(originalComment)) return defer("project_comment_identity_or_revision_mismatch");
    if (firstInventory.exact && (!originalComment || originalComment.is_deleted
      || originalComment.content !== firstInventory.exact.content)) return defer("project_comment_readback_mismatch");
    // An active inventory comment must be the exact provider-native snapshot.
    // On retry of a deleted legacy comment, the same revision and identity
    // may have a different receipt timestamp in the three legacy indexes.
    if (firstInventory.exact && exactComment(firstInventory.exact)?.payload.updatedAt !== mapping.updatedAt)
      return defer("active_project_comment_version_changed");
    const commentFingerprint = (comment: typeof originalComment) => comment
      ? reviewHash([comment.id, comment.project_id, comment.content, Boolean(comment.is_deleted)]) : null;
    const firstCommentFingerprint = commentFingerprint(originalComment);
    const livePair = async () => {
      const [task, event] = await Promise.all([
        this.currentTask(clients.todoist, mapping.taskId),
        this.currentEvent(clients.calendar, mapping.eventId),
      ]);
      if (!task || task.id !== mapping.taskId || task.project_id !== projectId
        || task.is_completed !== true || task.is_deleted || task.due?.is_recurring === true
        || typeof task.completed_at !== "string" || !Number.isFinite(Date.parse(task.completed_at))
        || Date.now() - Date.parse(task.completed_at) < COMPLETED_TASK_GRACE_MS
        || !standaloneCalendarCompletionIdentity(event, mapping, Boolean(originalComment))
        || event?.originalStartTime || !(event?.etag || event?.updated)) return undefined;
      return { task, event: event!, fingerprint: reviewHash([
        task.updated_at || null, canonicalTodoist(task), canonicalCalendar(event!), event!.etag || event!.updated,
        event!.extendedProperties?.shared || {},
      ]) };
    };
    const first = await livePair();
    if (!first) return defer("fresh_terminal_pair_or_calendar_version_unverified");
    const sameAuthority = async () => {
      const [current, indexed, direct] = await Promise.all([livePair(), inventory(), readComment()]);
      return Boolean(current && current.fingerprint === first.fingerprint && indexed
        && commentFingerprint(indexed.exact) === commentFingerprint(firstInventory.exact)
        && commentFingerprint(direct) === firstCommentFingerprint
        && await state.mutationAllowed(profile)
        && !await state.syncBlocked(profile, { taskId: mapping.taskId, eventId: mapping.eventId }));
    };
    if (!await sameAuthority()) return defer("provider_authority_changed_before_reservation");
    const completedAt = first.task.completed_at!;
    await state.putCompletedCalendarProjection({ profile, taskId: mapping.taskId, eventId: mapping.eventId, completedAt });
    const reservation = await this.reserveMappingRetirement(mapping, { kind: "completed", completedAt, freshTerminal: true });
    if (!reservation?.token) return defer("retirement_reservation_rejected");
    try {
      if (!await sameAuthority()) return defer("provider_authority_changed_under_reservation");
      // The transaction binds the baseline (including contents) and each
      // surviving or absent index. It retains the write fence until finally.
      const retired = await owner.retireVerifiedCompletedStandaloneMapping!.call(owner,
        mapping, completedAt, undefined, reservation.token, true);
      if (!retired) return defer("conditional_retirement_finalization_rejected");
      if (!await sameAuthority()) return defer("provider_authority_changed_before_comment_cleanup");
      if (originalComment && !originalComment.is_deleted) {
        try { await clients.todoist.deleteComment(commentId); }
        catch (error) {
          if (![404, 410].includes(Number((error as { status?: number }).status))) throw error;
        }
        const after = await readComment();
        if (after && (after.id !== commentId || !after.is_deleted)) return defer("comment_deletion_not_confirmed");
      }
      const remaining = await inventory();
      if (!remaining || remaining.exact) return defer("project_mapping_claim_remains_after_cleanup");
      const finalPair = await livePair();
      if (!finalPair || finalPair.fingerprint !== first.fingerprint)
        return defer("provider_authority_changed_after_comment_cleanup");
      return true;
    } finally { await this.releaseMappingRetirement(mapping, reservation); }
  }

  private async retireCompletedStandaloneCandidate(
    profile: Profile, mapping: Mapping, completedAt: string, clients: ClientPair,
  ): Promise<boolean> {
    const expectedProjectId = profiles[profile].todoistProjectId;
    const defer = (reason: string): false => {
      logEvent("todoist_snapshot_reconcile_completed_retirement_precondition", {
        profile, taskId: mapping.taskId, eventId: mapping.eventId, reason,
      }, "reconciliation");
      return false;
    };
    if (mapping.profile !== profile || mapping.projectId !== expectedProjectId
      || mapping.recurrenceOwner || mapping.recurrenceId || mapping.seriesId || mapping.masterEventId
      || mapping.activeInstanceId || mapping.originalStart || mapping.activeEffectiveStart
      || !mapping.projectCommentId) return defer("invalid_standalone_mapping_identity");
    const state = this.state as unknown as StateRepository;
    const pairOwner = this.store?.readCompletedCalendarProjectionPair ? this.store : state;
    const retirementOwner = this.store?.retireVerifiedCompletedStandaloneMapping ? this.store : state;
    const readPair = pairOwner.readCompletedCalendarProjectionPair;
    const retire = retirementOwner.retireVerifiedCompletedStandaloneMapping;
    if (typeof readPair !== "function" || typeof retire !== "function") return defer("retirement_storage_unavailable");
    const matchesMarker = (row: Record<string, unknown> | undefined) => !row || (
      row.profile === profile && row.taskId === mapping.taskId && row.eventId === mapping.eventId
      && typeof row.completedAt === "string" && Number.isFinite(Date.parse(row.completedAt))
      && Date.now() - Date.parse(row.completedAt) >= COMPLETED_TASK_GRACE_MS
      && !row.recurrenceOwner && !row.seriesId
      && !row.masterEventId && !row.originalStart && row.terminalVerified === undefined
      && row.reopenedAt === undefined
      && (row.expiresAt === undefined
        || row.expiresAt === Math.ceil((Date.parse(row.completedAt as string) + COMPLETED_TASK_GRACE_MS) / 1000))
    );
    const pair = await readPair.call(pairOwner, profile, mapping.taskId, mapping.eventId);
    if (!matchesMarker(pair.event) || !matchesMarker(pair.task)
      || !pair.event && !pair.task) return defer("missing_or_conflicting_completion_markers");
    const baseline = await this.reconciliationBaseline(mapping);
    const baselineTime = baseline?.updatedAt ? Date.parse(baseline.updatedAt) : NaN;
    const completionTime = Date.parse(completedAt);
    if (baseline && (!Number.isFinite(baselineTime) || baselineTime > completionTime)) return defer("provider_baseline_invalid_or_newer_without_fresh_completion");

    // The mapping row retains the comment ID until the state transaction
    // commits, allowing a retry if Todoist accepted deletion first.
    let comment: Awaited<ReturnType<Todoist["getComment"]>> | undefined;
    try { comment = await clients.todoist.getComment(mapping.projectCommentId); }
    catch (error) {
      if (![404, 410].includes(Number((error as { status?: number }).status))) throw error;
    }
    if (comment && comment.is_deleted !== true) {
      const parsed = parseMappingComment(comment);
      if (!parsed || "error" in parsed || comment.id !== mapping.projectCommentId
        || comment.project_id !== expectedProjectId || comment.task_id
        || parsed.payload.profile !== profile || parsed.payload.projectId !== expectedProjectId
        || parsed.payload.taskId !== mapping.taskId || parsed.payload.eventId !== mapping.eventId
          || mapping.mappingRevision !== undefined && parsed.payload.mappingRevision !== mapping.mappingRevision
          || parsed.payload.updatedAt !== mapping.updatedAt) return defer("project_comment_identity_or_version_mismatch");
    }
    let untaggedVersion: string | undefined;
    const verifyLivePair = async (allowNewUntagged = false) => {
      const [freshTask, freshEvent] = await Promise.all([
        this.currentTask(clients.todoist, mapping.taskId),
        this.currentEvent(clients.calendar, mapping.eventId),
      ]);
      if (!standaloneCalendarCompletionIdentity(freshEvent, mapping)) {
        if (!standaloneCalendarCompletionIdentity(freshEvent, mapping, true)) return false;
        const version = freshEvent?.etag || freshEvent?.updated;
        if (!version) return false;
        if (!untaggedVersion) {
          if (!allowNewUntagged || !comment || comment.is_deleted === true
            || typeof clients.todoist.listProjectComments !== "function") return false;
          const index = buildProjectMappingIndex(await clients.todoist.listProjectComments(expectedProjectId, true));
          const related = index.parsed.filter(entry => entry.payload.taskId === mapping.taskId
            || entry.payload.eventId === mapping.eventId);
          if (related.length !== 1 || related[0].comment.id !== mapping.projectCommentId
            || related[0].payload.taskId !== mapping.taskId || related[0].payload.eventId !== mapping.eventId
            || related[0].payload.profile !== profile || related[0].payload.projectId !== expectedProjectId
            || index.malformed.some(entry => [mapping.taskId, mapping.eventId].some(id => entry.comment.content?.includes(id)))) return false;
          untaggedVersion = version;
        }
        if (untaggedVersion !== version) return false;
      } else if (untaggedVersion && untaggedVersion !== (freshEvent?.etag || freshEvent?.updated)) return false;
      return Boolean((!freshTask || freshTask.id === mapping.taskId && freshTask.is_completed === true
        && !freshTask.is_deleted && freshTask.due?.is_recurring !== true
        && typeof freshTask.completed_at === "string" && Number.isFinite(Date.parse(freshTask.completed_at))
        && Date.now() - Date.parse(freshTask.completed_at) >= COMPLETED_TASK_GRACE_MS
        && freshTask.project_id === expectedProjectId)
        && standaloneCalendarCompletionIdentity(freshEvent, mapping, Boolean(untaggedVersion)));
    };
    if (!await verifyLivePair(true)) return defer("live_pair_preflight_failed");
    const reservation = await this.reserveMappingRetirement(mapping, { kind: "completed", completedAt });
    if (!reservation) return defer("retirement_reservation_or_legacy_baseline_rejected");
    try {
      // Re-read every provider fact after acquiring the conditional state
      // fence. A replacement project comment is never deleted on retry.
      let protectedComment;
      try { protectedComment = await clients.todoist.getComment(mapping.projectCommentId); }
      catch (error) { if (![404, 410].includes(Number((error as { status?: number }).status))) throw error; }
      if (protectedComment && protectedComment.is_deleted !== true) {
        const parsed = parseMappingComment(protectedComment);
        if (!parsed || "error" in parsed || protectedComment.id !== mapping.projectCommentId
          || protectedComment.project_id !== expectedProjectId || protectedComment.task_id
          || parsed.payload.profile !== profile || parsed.payload.projectId !== expectedProjectId
          || parsed.payload.taskId !== mapping.taskId || parsed.payload.eventId !== mapping.eventId
          || mapping.mappingRevision !== undefined && parsed.payload.mappingRevision !== mapping.mappingRevision
        || parsed.payload.updatedAt !== mapping.updatedAt) return defer("protected_comment_identity_or_version_mismatch");
      }
      if (!await verifyLivePair()) return defer("live_pair_changed_under_reservation");
      if (protectedComment && protectedComment.is_deleted !== true) {
        await clients.todoist.deleteComment(mapping.projectCommentId);
        try {
          const afterDelete = await clients.todoist.getComment(mapping.projectCommentId);
          if (afterDelete.id !== mapping.projectCommentId || afterDelete.is_deleted !== true) return false;
        } catch (error) {
          if (![404, 410].includes(Number((error as { status?: number }).status))) throw error;
        }
      }
      if (typeof clients.todoist.listProjectComments === "function") {
        const index = buildProjectMappingIndex(await clients.todoist.listProjectComments(expectedProjectId, true));
        if (index.parsed.some(entry => entry.payload.taskId === mapping.taskId
          || entry.payload.eventId === mapping.eventId)) return false;
      }
      if (!await verifyLivePair()) return defer("live_pair_changed_after_comment_cleanup");
      const retired = await retire.call(retirementOwner, mapping, completedAt, baseline?.updatedAt, reservation.token);
      return retired || defer("conditional_retirement_finalization_rejected");
    } finally { await this.releaseMappingRetirement(mapping, reservation); }
  }

  /** No comment ID can be invented for these earliest legacy records.
   * Exact Calendar correlation plus complete absence of project claims
   * establishes ownership, not completion. Keep the seven-day clock. */
  /** Expected waiting is not an actionable diagnostic. Only call after
   * fresh provider verification and successful exact state reservation. */
  private async reportOrphanGracePending(mapping:Mapping,firstAbsentAt:string):Promise<ReconcileOutcome>{
    const detail={profile:mapping.profile,taskId:mapping.taskId,eventId:mapping.eventId,
      reason:"seven_day_absence_grace",firstAbsentAt,
      eligibleAt:new Date(Date.parse(firstAbsentAt)+COMPLETED_TASK_GRACE_MS).toISOString()};
    logEvent("todoist_snapshot_reconcile_orphan_grace_waiting",detail,"reconciliation");
    await this.state.audit(mapping.profile,"todoist_snapshot_reconcile_orphan_grace_waiting",detail);
    return "orphan_grace_pending";
  }

  private async reconcileCommentlessLegacyOrphan(profile:Profile,mapping:Mapping,clients:ClientPair):Promise<ReconcileOutcome|undefined>{
    if(mapping.profile!==profile||mapping.projectId!==undefined||mapping.projectCommentId!==undefined
      ||mapping.commentId!==undefined||mapping.taskCommentId!==undefined||mapping.mappingRevision!==undefined
      ||mapping.calendarId!==undefined||mapping.seriesId||mapping.masterEventId||mapping.activeInstanceId
      ||mapping.recurrenceId||mapping.recurrenceOwner||mapping.originalStart||mapping.activeEffectiveStart
      ||mapping.calendarProgressVersion||mapping.completedThroughOriginalStart||mapping.calendarNativeRecurring
      ||mapping.todoistPhaseBVersion||mapping.syncBaseline||mapping.syncedTitle!==undefined
      ||mapping.syncedDescription!==undefined||mapping.metadataBaseline||mapping.syncedDue!==undefined)return undefined;
    const state=this.state as unknown as StateRepository;
    if(typeof state.recordOrphanRetirementCandidate!=="function"||typeof state.getOrphanRetirementCandidate!=="function"
      ||typeof state.retireConfirmedOrphanStandaloneMapping!=="function"||typeof state.beginMappingRetirement!=="function")return undefined;
    const ids=[mapping.taskId,mapping.eventId];
    const clear=async()=>{if(await state.getOrphanRetirementCandidate(profile,mapping.taskId,mapping.eventId))
      await state.clearOrphanRetirementCandidate(profile,mapping.taskId,mapping.eventId);};
    let failureReason="legacy_orphan_evidence_unverified";
    const fail=(reason:string)=>{failureReason=reason;return undefined;};
    const deferred=async(reason:string):Promise<ReconcileOutcome>=>{
      const detail={profile,taskId:mapping.taskId,eventId:mapping.eventId,reason};
      // The blocked cause must be visible even when routine audit retention
      // filters diagnostics. No provider content is emitted.
      logEvent("todoist_snapshot_reconcile_commentless_orphan_deferred",detail,"reconciliation");
      await state.audit(profile,"todoist_snapshot_reconcile_commentless_orphan_deferred",detail);
      return "blocked";
    };
    const verify=async():Promise<string|undefined>=>{
      if(!await this.exactTask404(clients.todoist,mapping.taskId))return fail("legacy_orphan_task_not_exactly_absent");
      if(await state.syncBlocked(profile,{taskId:mapping.taskId,eventId:mapping.eventId}))return fail("legacy_orphan_identity_control");
      const current=await this.currentEvent(clients.calendar,mapping.eventId);
      if(!current||!standaloneCalendarCompletionIdentity(current,mapping,true)||current.originalStartTime)
        return fail("legacy_orphan_calendar_identity_conflict");
      const raw=current.start?.dateTime||(current.start?.date?`${current.start.date}T23:59:59.999Z`:undefined);
      if(!raw||!Number.isFinite(Date.parse(raw))||Date.now()-Date.parse(raw)<COMPLETED_TASK_GRACE_MS)
        return fail("legacy_orphan_calendar_not_historical");
      const eventVersion=current.etag||current.updated;
      if(!eventVersion)return fail("legacy_orphan_calendar_version_missing");
      const shared=current.extendedProperties?.shared||{};
      let version=eventVersion;
      if(!shared.taskId&&!shared.syncTaskId){
        // A title/date resemblance alone is not ownership. Only accept an
        // untagged all-day event if both exact persisted canonical identities
        // corroborate the three matching minimal MAP indexes.
        if(!current.start?.date||current.start.dateTime||typeof state.commentlessOrphanCanonicalFingerprint!=="function")
          return fail("legacy_orphan_calendar_correlation_missing");
        const fingerprint=await state.commentlessOrphanCanonicalFingerprint(mapping,
          normalizedText(current.summary).toLowerCase(),current.start.date);
        if(!fingerprint)return fail("legacy_orphan_canonical_evidence_unverified");
        version+=`|canonical:${fingerprint}`;
      }
      for(const p of Object.keys(profiles) as Profile[]){
        const client=(await this.clients(p)).todoist;
        if(typeof client.listProjectComments!=="function")return fail("legacy_orphan_project_inventory_unavailable");
        const index=buildProjectMappingIndex(await client.listProjectComments(profiles[p].todoistProjectId,true));
        if(index.parsed.some(e=>ids.some(id=>[e.payload.taskId,e.payload.eventId,e.payload.seriesId,
          e.payload.masterEventId,e.payload.activeInstanceId].includes(id)))
          ||index.malformed.some(e=>ids.some(id=>e.comment.content?.includes(id))))
          return fail("legacy_orphan_competing_project_claim");
      }
      return version;
    };
    const version=await verify();
    if(!version){await clear();return deferred(failureReason);}
    await state.recordOrphanRetirementCandidate(mapping,version);
    const candidate=await state.getOrphanRetirementCandidate(profile,mapping.taskId,mapping.eventId);
    const firstAbsentMs=Date.parse(candidate?.firstAbsentAt||"");
    if(!candidate||candidate.calendarVersion!==version||!Number.isFinite(firstAbsentMs)||firstAbsentMs>Date.now()){
      return deferred("legacy_mapping_identity_unverified");
    }
    const reservation=await this.reserveMappingRetirement(mapping,{kind:"orphan",firstAbsentAt:candidate.firstAbsentAt,calendarVersion:version});
    if(!reservation?.token)return deferred("legacy_orphan_retirement_reservation_conflict");
    try {
      if(await verify()!==version){await clear();return deferred("legacy_orphan_evidence_changed");}
      if(Date.now()-firstAbsentMs<COMPLETED_TASK_GRACE_MS)
        return await this.reportOrphanGracePending(mapping,candidate.firstAbsentAt);
      const retired=await state.retireConfirmedOrphanStandaloneMapping(mapping,candidate.firstAbsentAt,version,undefined,reservation.token);
      if(!retired)return deferred("legacy_orphan_retirement_transaction_conflict");
      await state.audit(profile,"todoist_snapshot_reconcile_orphan_mapping_retired",{taskId:mapping.taskId,eventId:mapping.eventId,
        reason:"commentless_legacy_exact_absence_after_grace"});
      return "orphan_retired";
    }finally{await this.releaseMappingRetirement(mapping,reservation);}
  }

  private async retireConfirmedLegacyOrphan(
    profile: Profile, mapping: Mapping, firstAbsentAt: string, calendarVersion: string, clients: ClientPair,
    verifyGraceOnly = false,
  ): Promise<boolean> {
    const expectedProjectId = profiles[profile].todoistProjectId;
    const calendarId = profiles[profile].calendarId;
    if (mapping.profile !== profile || mapping.projectId !== expectedProjectId
      || mapping.calendarId && mapping.calendarId !== calendarId
      || mapping.recurrenceOwner || mapping.recurrenceId || mapping.seriesId || mapping.masterEventId
      || mapping.activeInstanceId || mapping.originalStart || mapping.activeEffectiveStart
      || !mapping.projectCommentId) return false;
    const eventStart = (value: CalendarEvent | undefined): number => {
      const raw = value?.start?.dateTime || (value?.start?.date
        ? `${value.start.date}T23:59:59.999Z` : undefined);
      const parsed = typeof raw === "string" ? Date.parse(raw) : NaN;
      return Number.isFinite(parsed) ? parsed : NaN;
    };
    const readHistoricalEvent = async (): Promise<CalendarEvent | undefined> => {
      const current = await this.currentEvent(clients.calendar, mapping.eventId);
      const startMs = eventStart(current);
      if (!current || !standaloneCalendarCompletionIdentity(current,mapping) || current.originalStartTime
        || current.extendedProperties?.shared?.taskId !== mapping.taskId
        || (current.etag || current.updated) !== calendarVersion
        || !Number.isFinite(startMs) || Date.now() - startMs < COMPLETED_TASK_GRACE_MS) return undefined;
      return current;
    };
    if (!await this.exactTask404(clients.todoist, mapping.taskId)) return false;
    const firstEvent = await readHistoricalEvent();
    if (!firstEvent) return false;
    let comment;
    try { comment = await clients.todoist.getComment(mapping.projectCommentId); }
    catch (error) { if (![404, 410].includes(Number((error as { status?: number }).status))) throw error; }
    if (comment && comment.is_deleted !== true) {
      const parsed = parseMappingComment(comment);
      if (!parsed || "error" in parsed || comment.id !== mapping.projectCommentId
        || comment.project_id !== expectedProjectId || comment.task_id
        || parsed.payload.profile !== profile || parsed.payload.projectId !== expectedProjectId
        || parsed.payload.taskId !== mapping.taskId || parsed.payload.eventId !== mapping.eventId
          || mapping.mappingRevision !== undefined && parsed.payload.mappingRevision !== mapping.mappingRevision
          || parsed.payload.updatedAt !== mapping.updatedAt) return false;
    }
    const sameHistoricalState = async () => {
      if (!await this.exactTask404(clients.todoist, mapping.taskId)) return false;
      const current = await readHistoricalEvent();
      return Boolean(current && eventStart(current) === eventStart(firstEvent));
    };
    if (!await sameHistoricalState()) return false;
    const reservation = await this.reserveMappingRetirement(mapping, { kind: "orphan",
      firstAbsentAt, calendarVersion });
    if (!reservation) return false;
    try {
    if(verifyGraceOnly && !reservation.token)return false;
    let protectedComment;
    try { protectedComment = await clients.todoist.getComment(mapping.projectCommentId); }
    catch (error) { if (![404, 410].includes(Number((error as { status?: number }).status))) throw error; }
    if (protectedComment && protectedComment.is_deleted !== true) {
      const parsed = parseMappingComment(protectedComment);
      if (!parsed || "error" in parsed || protectedComment.id !== mapping.projectCommentId
        || protectedComment.project_id !== expectedProjectId || protectedComment.task_id
        || parsed.payload.profile !== profile || parsed.payload.projectId !== expectedProjectId
        || parsed.payload.taskId !== mapping.taskId || parsed.payload.eventId !== mapping.eventId
        || mapping.mappingRevision !== undefined && parsed.payload.mappingRevision !== mapping.mappingRevision
        || parsed.payload.updatedAt !== mapping.updatedAt) return false;
    }
    if (!await sameHistoricalState()) return false;
    if(verifyGraceOnly){
      if(await this.state.syncBlocked(profile,{taskId:mapping.taskId,eventId:mapping.eventId}))return false;
      // In the production adapter the inventory proves the exact comment is
      // unique across configured projects, including successor claims.
      const ids=[mapping.taskId,mapping.eventId];
      for(const p of Object.keys(profiles) as Profile[]){
        const todoist=(await this.clients(p)).todoist;
        if(typeof todoist.listProjectComments!=="function")return false;
        const index=buildProjectMappingIndex(await todoist.listProjectComments(profiles[p].todoistProjectId,true));
        if(index.malformed.some(e=>ids.some(id=>e.comment.content?.includes(id))))return false;
        const related=index.parsed.filter(e=>ids.some(id=>[e.payload.taskId,e.payload.eventId,e.payload.seriesId,
          e.payload.masterEventId,e.payload.activeInstanceId].includes(id)));
        if(related.some(e=>p!==profile||e.comment.id!==mapping.projectCommentId||e.payload.profile!==profile
          ||e.payload.projectId!==expectedProjectId||e.payload.taskId!==mapping.taskId||e.payload.eventId!==mapping.eventId
          ||e.payload.seriesId||e.payload.masterEventId||e.payload.activeInstanceId
          ||e.payload.updatedAt!==mapping.updatedAt||e.payload.mappingRevision!==mapping.mappingRevision)
          ||related.length>1)return false;
        if(p===profile&&protectedComment&&!protectedComment.is_deleted
          &&(related.length!==1||related[0].comment.content!==protectedComment.content))return false;
        if(p===profile&&(!protectedComment||protectedComment.is_deleted)&&related.length)return false;
      }
      return await sameHistoricalState();
    }
    if (protectedComment && protectedComment.is_deleted !== true) {
      await clients.todoist.deleteComment(mapping.projectCommentId);
      try {
        const after = await clients.todoist.getComment(mapping.projectCommentId);
        if (after.id !== mapping.projectCommentId || after.is_deleted !== true) return false;
      } catch (error) { if (![404, 410].includes(Number((error as { status?: number }).status))) throw error; }
    }
    if (!await sameHistoricalState()) return false;
    const state = this.state as unknown as StateRepository;
    const retirementOwner = this.store?.retireConfirmedOrphanStandaloneMapping
      ? this.store : state;
    const retire = retirementOwner.retireConfirmedOrphanStandaloneMapping;
    if (typeof retire !== "function") return false;
    const baseline = await this.reconciliationBaseline(mapping);
    return await retire.call(retirementOwner, mapping, firstAbsentAt, calendarVersion,
      baseline?.updatedAt, reservation.token);
    } finally { await this.releaseMappingRetirement(mapping, reservation); }
  }

  private async retireCompletedSeriesCandidate(
    profile: Profile, mapping: Mapping, clients: ClientPair,
  ): Promise<ReconcileOutcome | undefined> {
    if (!mapping.seriesId || !mapping.masterEventId) return undefined;
    // A persisted terminal certificate is the proof that makes exact provider
    // reads worthwhile. Ordinary recurring mappings (including already-retired
    // snapshot fixtures) must remain a no-op without touching either provider.
    const state = this.state as unknown as StateRepository;
    const evidenceOwner = this.store?.readCompletedSeriesRetirementEvidence ? this.store : state;
    const readEvidence = evidenceOwner.readCompletedSeriesRetirementEvidence;
    if (typeof readEvidence !== "function") return undefined;
    const evidence = await readEvidence.call(evidenceOwner, profile, mapping.taskId, mapping.seriesId, 20);
    const certificate = evidence?.certificate;
    if (!evidence || !certificate || certificate.profile !== profile
      || certificate.seriesId !== mapping.seriesId || certificate.masterEventId !== mapping.masterEventId
      || certificate.terminalEventId !== mapping.eventId) return undefined;
    const task = await this.currentTask(clients.todoist, mapping.taskId);
    const taskMissing = !task && await this.exactTask404(clients.todoist, mapping.taskId);
    if (!task && !taskMissing) return "blocked";
    if (task && task.is_completed !== true) return undefined;
    const completedAt = typeof task?.completed_at === "string"
      ? task.completed_at : String(certificate.terminalCompletedAt || "");
    const completedAtMs = Date.parse(completedAt);
    const expectedProjectId = profiles[profile].todoistProjectId;
    const calendarId = profiles[profile].calendarId;
    const event = await this.currentEvent(clients.calendar, mapping.eventId);
    if (task && (task.id !== mapping.taskId || task.is_completed !== true || task.is_deleted
      || task.due?.is_recurring === true || task.project_id !== expectedProjectId)
      || !Number.isFinite(completedAtMs) || completedAtMs > Date.now() || mapping.profile !== profile
      || mapping.projectId !== expectedProjectId || mapping.calendarId && mapping.calendarId !== calendarId
      || event?.id !== mapping.eventId || event.status !== "confirmed"
      || event.extendedProperties?.shared?.taskId !== mapping.taskId) {
      await this.state.audit(profile, "todoist_snapshot_reconcile_completion_evidence_deferred", {
        taskId: mapping.taskId, eventId: mapping.eventId,
        reason: "completed_finite_series_identity_or_provider_state_mismatch",
      });
      return "blocked";
    }
    const retirementOwner = this.store?.retireVerifiedCompletedSeriesMapping ? this.store : state;
    const retire = retirementOwner.retireVerifiedCompletedSeriesMapping;
    if (typeof retire !== "function") return "blocked";
    if (certificate.terminalCompletedAt !== completedAt) {
      await this.state.audit(profile, "todoist_snapshot_reconcile_completed_retirement_deferred", {
        taskId: mapping.taskId, eventId: mapping.eventId, completedAt,
        reason: "missing_or_mismatched_immutable_terminal_series_certificate",
      });
      return "blocked";
    }
    const rows = evidence.projections;
    if (evidence.hasMore) {
      // A truncated inventory cannot establish verified grace. Keep incomplete
      // young histories actionable; successful old-history pruning is progress.
      if (Date.now() - completedAtMs < COMPLETED_TASK_GRACE_MS) return "blocked";
      if(!rows.length||rows.some(row=>row.profile!==profile||row.taskId!==mapping.taskId
        ||row.seriesId!==mapping.seriesId||row.masterEventId!==mapping.masterEventId||row.reopenedAt
        ||!Number.isFinite(Date.parse(row.completedAt))||Date.parse(row.completedAt)>completedAtMs))return "blocked";
      const pruneOwner = this.store?.pruneCompletedSeriesTaskHistoryBatch ? this.store : state;
      const prune = pruneOwner.pruneCompletedSeriesTaskHistoryBatch;
      if (typeof prune !== "function" || !await prune.call(pruneOwner, {
        profile, taskId: mapping.taskId, seriesId: mapping.seriesId, terminalEventId: mapping.eventId,
        projections: rows, certificate,
      })) return "blocked";
      await this.state.audit(profile, "todoist_snapshot_reconcile_completed_series_history_pruned", {
        taskId: mapping.taskId, seriesId: mapping.seriesId, batchSize: rows.length,
        reason: "bounded_task_history_prune_preserves_event_guards_and_terminal_certificate",
      });
      return "series_history_prune_pending";
    }
    if (taskMissing && !rows.some(row => row.profile === profile && row.taskId === mapping.taskId
      && row.eventId === mapping.eventId && row.completedAt === completedAt
      && row.seriesId === mapping.seriesId && row.masterEventId === mapping.masterEventId
      && row.terminalVerified === true)) {
      const terminal = await state.getCompletedCalendarProjectionByEvent?.(profile, mapping.eventId);
      if (terminal?.taskId !== mapping.taskId || terminal.completedAt !== completedAt
        || terminal.seriesId !== mapping.seriesId || terminal.masterEventId !== mapping.masterEventId
        || terminal.terminalVerified !== true) return "blocked";
    }
    const seriesDecision = rows.length
      ? terminalCompletionDecision(rows, Date.now(), certificate as never)
      : Date.now() - completedAtMs >= COMPLETED_TASK_GRACE_MS ? "eligible" : "too_recent";
    if (seriesDecision === "ambiguous" || rows.some(row=>row.profile!==profile||row.taskId!==mapping.taskId
      ||row.seriesId!==mapping.seriesId||row.masterEventId!==mapping.masterEventId||row.reopenedAt
      ||Date.parse(row.completedAt)>completedAtMs)) {
      await this.state.audit(profile, "todoist_snapshot_reconcile_completed_retirement_deferred", {
        taskId: mapping.taskId, eventId: mapping.eventId, completedAt,
        reason: "terminal_series_history_is_ambiguous",
      });
      return "blocked";
    }
    const inGrace=seriesDecision==="too_recent"||Date.now()-completedAtMs<COMPLETED_TASK_GRACE_MS;
    const historyRows = rows.slice() as CompletedCalendarProjection[];
    const markerMatches = (stored: Record<string, unknown> | undefined, expected: CompletedCalendarProjection) => !stored || (
      stored.profile === expected.profile && stored.taskId === expected.taskId && stored.eventId === expected.eventId
      && stored.completedAt === expected.completedAt && !stored.reopenedAt && stored.seriesId === expected.seriesId
      && stored.masterEventId === expected.masterEventId
      && stored.recurrenceOwner === expected.recurrenceOwner
      && stored.terminalVerified === expected.terminalVerified
      && stored.originalStart === expected.originalStart
      && (stored.expiresAt === undefined || stored.expiresAt === expected.expiresAt)
    );
    for (const row of rows) {
      const pair = await state.readCompletedCalendarProjectionPair(profile, mapping.taskId, row.eventId);
      if (!markerMatches(pair.task, row) || !markerMatches(pair.event, row)
        ) {
        await this.state.audit(profile, "todoist_snapshot_reconcile_completed_retirement_deferred", {
          taskId: mapping.taskId, eventId: mapping.eventId,
          reason: "terminal_series_completion_row_conflict",
        });
        return "blocked";
      }
    }
    const mappedPair = await state.readCompletedCalendarProjectionPair(profile, mapping.taskId, mapping.eventId);
    const mappedProjectionExpected: CompletedCalendarProjection = { profile, taskId: mapping.taskId,
      eventId: mapping.eventId, completedAt, seriesId: mapping.seriesId,
      masterEventId: mapping.masterEventId, terminalVerified: true,
      expiresAt: Math.ceil((completedAtMs + COMPLETED_TASK_GRACE_MS) / 1000) };
    if (typeof mappedPair.event?.originalStart === "string")
      mappedProjectionExpected.originalStart = mappedPair.event.originalStart;
    if (!markerMatches(mappedPair.event, mappedProjectionExpected) || inGrace && !markerMatches(mappedPair.task,mappedProjectionExpected)) {
      await this.state.audit(profile, "todoist_snapshot_reconcile_completed_retirement_deferred", {
        taskId: mapping.taskId, eventId: mapping.eventId, reason: "mapped_terminal_history_conflict",
      });
      return "blocked";
    }
    if (mappedPair.event && !historyRows.some(row => row.eventId === mapping.eventId)) {
      historyRows.push(mappedPair.event as unknown as CompletedCalendarProjection);
    }
    const baseline = await this.reconciliationBaseline(mapping);
    const baselineTime = baseline?.updatedAt ? Date.parse(baseline.updatedAt) : NaN;
    if (baseline && (!Number.isFinite(baselineTime) || baselineTime > completedAtMs)) return "blocked";

    if (!mapping.projectCommentId) return "blocked";
    let comment;
    try { comment = await clients.todoist.getComment(mapping.projectCommentId); }
    catch (error) { if (![404, 410].includes(Number((error as { status?: number }).status))) throw error; }
    if (comment && comment.is_deleted !== true) {
      const parsed = parseMappingComment(comment);
      if (!parsed || "error" in parsed || comment.id !== mapping.projectCommentId
        || comment.project_id !== expectedProjectId || comment.task_id
        || parsed.payload.profile !== profile || parsed.payload.projectId !== expectedProjectId
        || parsed.payload.taskId !== mapping.taskId || parsed.payload.eventId !== mapping.eventId
        || parsed.payload.seriesId !== mapping.seriesId || parsed.payload.masterEventId !== mapping.masterEventId
        || mapping.mappingRevision !== undefined && parsed.payload.mappingRevision !== mapping.mappingRevision
        || parsed.payload.updatedAt !== mapping.updatedAt) return "blocked";
    }
    const verify = async () => {
      const [freshTask, freshEvent] = await Promise.all([
        this.currentTask(clients.todoist, mapping.taskId), this.currentEvent(clients.calendar, mapping.eventId),
      ]);
      const exactAbsence = !freshTask && await this.exactTask404(clients.todoist, mapping.taskId);
      return Boolean((freshTask
        ? freshTask.id === mapping.taskId && freshTask.is_completed === true && !freshTask.is_deleted
          && freshTask.due?.is_recurring !== true && freshTask.completed_at === completedAt
          && freshTask.project_id === expectedProjectId
        : exactAbsence) && freshEvent?.id === mapping.eventId
        && freshEvent.status === "confirmed" && freshEvent.extendedProperties?.shared?.taskId === mapping.taskId);
    };
    if (!await verify()) return "blocked";
    const reservation = await this.reserveMappingRetirement(mapping, { kind: "series", completedAt });
    if (!reservation) return "blocked";
    let retired: boolean;
    try {
    let protectedComment;
    try { protectedComment = await clients.todoist.getComment(mapping.projectCommentId); }
    catch (error) { if (![404, 410].includes(Number((error as { status?: number }).status))) throw error; }
    if (protectedComment && protectedComment.is_deleted !== true) {
      const parsed = parseMappingComment(protectedComment);
      if (!parsed || "error" in parsed || protectedComment.id !== mapping.projectCommentId
        || protectedComment.project_id !== expectedProjectId || protectedComment.task_id
        || parsed.payload.profile !== profile || parsed.payload.projectId !== expectedProjectId
        || parsed.payload.taskId !== mapping.taskId || parsed.payload.eventId !== mapping.eventId
        || parsed.payload.seriesId !== mapping.seriesId || parsed.payload.masterEventId !== mapping.masterEventId
        || mapping.mappingRevision !== undefined && parsed.payload.mappingRevision !== mapping.mappingRevision
        || parsed.payload.updatedAt !== mapping.updatedAt) return "blocked";
    }
    if (!await verify()) return "blocked";
    if(inGrace){
      if(!reservation.token||await this.state.syncBlocked(profile,{taskId:mapping.taskId,eventId:mapping.eventId}))return "blocked";
      // The certificate and mapping reservation have succeeded, and every
      // bounded history row and provider identity has been verified.
      await this.state.audit(profile,"todoist_snapshot_reconcile_completed_series_grace_waiting",{
        taskId:mapping.taskId,eventId:mapping.eventId,seriesId:mapping.seriesId,completedAt,
        reason:"terminal_series_grace_not_elapsed"});
      return "completed_retained";
    }
    if (protectedComment && protectedComment.is_deleted !== true) {
      await clients.todoist.deleteComment(mapping.projectCommentId);
      try {
        const deleted = await clients.todoist.getComment(mapping.projectCommentId);
        if (deleted.id !== mapping.projectCommentId || deleted.is_deleted !== true) return "blocked";
      } catch (error) { if (![404, 410].includes(Number((error as { status?: number }).status))) throw error; }
    }
    if (!await verify()) return "blocked";
    retired = await retire.call(retirementOwner, {
      mapping, completedAt, baselineUpdatedAt: baseline?.updatedAt,
      projections: historyRows, certificate, reservationToken: reservation.token,
    });
    } finally { await this.releaseMappingRetirement(mapping, reservation); }
    if (!retired) return "blocked";
    await this.state.audit(profile, "todoist_snapshot_reconcile_completed_mapping_retired", {
      taskId: mapping.taskId, eventId: mapping.eventId, seriesId: mapping.seriesId, completedAt,
      reason: taskMissing ? "durable_terminal_series_proof_and_active_only_task_absence_after_grace"
        : "fresh_exact_task_calendar_pair_and_verified_terminal_series_after_grace",
    });
    return "completed_retired";
  }

  /** A task may have two legacy project breadcrumbs after an occurrence
   * was replaced by its master. Never feed the obsolete alias to ordinary
   * bidirectional deletion. Process the identity once per snapshot. */
  private async reconcileMappedIdentity(profile: Profile, candidates: Mapping[],
    listedTask: TodoistTask | undefined, clients: ClientPair): Promise<ReconcileOutcome> {
    const first=candidates[0];
    const block=async(reason:string,masterEventId?:string):Promise<ReconcileOutcome>=>{
      await this.state.audit(profile,"todoist_snapshot_obsolete_occurrence_alias_blocked",{
        taskId:first.taskId,eventId:first.eventId,masterEventId,reason});
      return "blocked";
    };
    const activeSeries = candidates.find(mapping => Boolean(mapping.seriesId && mapping.masterEventId
      && mapping.activeInstanceId && (mapping.eventId === mapping.activeInstanceId
        || mapping.eventId === mapping.masterEventId)));
    if (activeSeries && typeof clients.calendar.getEvent === "function"
      && candidates.every(mapping => mapping.taskId === activeSeries.taskId
      && mapping.profile === profile && mapping.projectId === profiles[profile].todoistProjectId
      && mapping.seriesId === activeSeries.seriesId && mapping.masterEventId === activeSeries.masterEventId
      && mapping.activeInstanceId === activeSeries.activeInstanceId)) {
      const [task, master, active] = await Promise.all([
        this.currentTask(clients.todoist, activeSeries.taskId),
        this.currentEvent(clients.calendar, activeSeries.masterEventId!),
        this.currentEvent(clients.calendar, activeSeries.activeInstanceId!),
      ]);
      const shared=master?.extendedProperties?.shared||{};
      const recurrenceTask = task && activeSeries.originalStart && task.due
        ? { ...task, due: {
            ...task.due,
            ...(task.due.datetime
              ? { datetime: activeSeries.originalStart }
              : { date: activeSeries.originalStart }),
            ...(task.due.string ? { string: task.due.string.replace(/\s+(?:until|ending)\s+.+$/i, "") } : {}),
          } }
        : task;
      const linked=Boolean(task && master && active && task.id===activeSeries.taskId
        && task.project_id===profiles[profile].todoistProjectId
        && !task.is_deleted && !task.is_completed && !task.completed_at && task.due?.is_recurring
        && master?.id===activeSeries.masterEventId && master.status==="confirmed" && master.recurrence?.length
        && active?.id===activeSeries.activeInstanceId && active.status==="confirmed"
        && active.recurringEventId===master.id && startsMatch(active,task)
        && (!activeSeries.originalStart || (active.originalStartTime?.dateTime||active.originalStartTime?.date)===activeSeries.originalStart)
        && (!activeSeries.activeEffectiveStart || (active.start?.dateTime||active.start?.date)===activeSeries.activeEffectiveStart)
        && shared.taskId===task.id && shared.syncSeriesId===activeSeries.seriesId);
      if(!linked)return block("provider_active_series_identity_unverified",activeSeries.masterEventId);
      if(master && recurrenceTask && !calendarRecurrenceMatchesTodoist(master,recurrenceTask))
        return this.reconcileMapping(profile,activeSeries,listedTask,clients);
      await this.state.audit(profile,"todoist_snapshot_active_occurrence_alias_noop",{
        taskId:activeSeries.taskId,eventId:activeSeries.activeInstanceId,
        masterEventId:activeSeries.masterEventId,seriesId:activeSeries.seriesId});
      return "noop";
    }
    const occurrencePattern=/_\d{8}(?:T\d{6}Z)?$/;
    const occurrenceLike=candidates.some(m=>occurrencePattern.test(m.eventId));
    const canonicalCandidates=candidates.filter(mapping=>!occurrencePattern.test(mapping.eventId));
    const persisted=occurrenceLike || candidates.length>1
      ? canonicalCandidates.length===1 ? canonicalCandidates[0] : undefined
      : undefined;
    if (candidates.length===1)
      return this.reconcileMapping(profile,first,listedTask,clients);
    if (!persisted || persisted.profile!==profile || persisted.taskId!==first.taskId
      || !persisted.projectCommentId || typeof clients.todoist.listProjectComments!=="function") return block("master_identity_unverified");
    const masterId=persisted.eventId, projectId=profiles[profile].todoistProjectId;
    const aliases=candidates.filter(m=>m.eventId!==masterId);
    if (aliases.length!==1 || candidates.length>2) return block("ambiguous_mapping_candidates");
    const aliasId=aliases[0].eventId;
    const suffix=aliasId.startsWith(masterId+"_")?aliasId.slice(masterId.length+1):"";
    if (!/^\d{8}(?:T\d{6}Z)?$/.test(suffix)) return block("not_exact_occurrence_alias");
    const day=suffix.slice(0,8), date=`${day.slice(0,4)}-${day.slice(4,6)}-${day.slice(6,8)}`;
    if (!Number.isFinite(Date.parse(date))) return block("invalid_occurrence_date");
    // A project breadcrumb can legitimately point at the current occurrence
    // while DynamoDB retains the canonical recurring master. That is not an
    // obsolete alias to retire: require both records to agree on the active
    // instance and series before treating the future occurrence as healthy.
    const activeOccurrence=aliases[0];
    if (persisted.masterEventId===masterId && persisted.activeInstanceId===aliasId
      && persisted.seriesId && activeOccurrence.masterEventId===masterId
      && activeOccurrence.activeInstanceId===aliasId
      && activeOccurrence.seriesId===persisted.seriesId
      && activeOccurrence.taskId===first.taskId && activeOccurrence.profile===profile
      && activeOccurrence.projectId===profiles[profile].todoistProjectId) {
      await this.state.audit(profile,"todoist_snapshot_active_occurrence_alias_noop",{
        taskId:first.taskId,eventId:aliasId,masterEventId:masterId,seriesId:persisted.seriesId});
      return "noop";
    }
    if (!Number.isFinite(Date.parse(date)) || Date.parse(date+"T23:59:59Z")>=Date.now())
      return block("occurrence_not_historical");
    if (await this.state.explicitlyExcluded?.(profile,{taskId:first.taskId,eventId:aliasId})
      || await this.state.explicitlyExcluded?.(profile,{eventId:masterId})) return "excluded";
    if (!await this.state.mutationAllowed(profile)) return block("mutation_suppressed");
    let commentBlockReason="provider_project_comments_unverified";
    const readComments=async()=>{
      const ids=[first.taskId,masterId,aliasId];
      const index=buildProjectMappingIndex(await clients.todoist.listProjectComments(projectId,true));
      const related=index.parsed.filter(entry=>ids.some(id=>[entry.payload.taskId,entry.payload.eventId,
        entry.payload.seriesId,entry.payload.masterEventId,entry.payload.activeInstanceId].includes(id)));
      if(index.malformed.some(entry=>ids.some(id=>entry.comment.content?.includes(id)))){
        commentBlockReason="alias_comment_malformed_related_claim";return undefined;
      }
      if(related.length!==2){commentBlockReason="alias_comment_related_count_not_two";return undefined;}
      const master=related.find(entry=>entry.payload.eventId===masterId && entry.comment.id===persisted.projectCommentId);
      const alias=related.find(entry=>entry.payload.eventId===aliasId);
      if(!master||!alias){commentBlockReason="alias_comment_exact_pair_missing";return undefined;}
      // The complete project-scoped inventory proves project membership
      // when the provider omits its optional project_id field. An explicit
      // mismatch, a task comment, or a conflicting payload still fails closed.
      if([master,alias].some(entry=>entry.payload.taskId!==first.taskId
        ||entry.payload.profile!==profile||entry.payload.projectId!==projectId
        ||entry.comment.project_id!=null&&entry.comment.project_id!==projectId
        ||entry.comment.task_id||entry.comment.is_deleted
        ||entry.payload.calendarId&&entry.payload.calendarId!==profiles[profile].calendarId)){
        commentBlockReason="alias_comment_identity_mismatch";return undefined;
      }
      if([master,alias].some(entry=>entry.payload.seriesId||entry.payload.masterEventId||entry.payload.activeInstanceId
        ||entry.payload.recurrenceOwner||entry.payload.calendarNativeRecurring||entry.payload.todoistPhaseBVersion
        ||entry.payload.originalStart||entry.payload.activeEffectiveStart||entry.payload.calendarProgressVersion
        ||entry.payload.completedThroughOriginalStart)){
        commentBlockReason="alias_comment_recurrence_claim";return undefined;
      }
      if(Date.parse(alias.payload.updatedAt)>Date.parse(master.payload.updatedAt)){
        commentBlockReason="alias_comment_newer_than_master";return undefined;
      }
      for(const p of Object.keys(profiles) as Profile[]){
        if(p===profile)continue;
        const other=(await this.clients(p)).todoist;
        if(typeof other.listProjectComments!=="function"){commentBlockReason="alias_comment_other_inventory_unavailable";return undefined;}
        const claims=buildProjectMappingIndex(await other.listProjectComments(profiles[p].todoistProjectId,true));
        if(claims.parsed.some(e=>ids.some(id=>[e.payload.taskId,e.payload.eventId,e.payload.seriesId,
          e.payload.masterEventId,e.payload.activeInstanceId].includes(id)))
          ||claims.malformed.some(e=>ids.some(id=>e.comment.content?.includes(id)))){
          commentBlockReason="alias_comment_foreign_claim";return undefined;
        }
      }
      return {master,alias};
    };
    const comments=await readComments();
    if (!comments) return block(commentBlockReason);
    const verifyCalendar=async()=>{
      const master=await this.currentEvent(clients.calendar,masterId);
      const alias=await this.currentEvent(clients.calendar,aliasId);
      if (!master || master.id!==masterId || !["confirmed","cancelled"].includes(master.status||"")
        || master.recurringEventId || !(master.etag||master.updated)
        || alias && (alias.id!==aliasId || alias.status!=="cancelled" || alias.recurringEventId!==masterId)) return undefined;
      const shared=master.extendedProperties?.shared||{};
      if ([shared.taskId,shared.syncTaskId].some(id=>id && id!==first.taskId)
        || shared.syncProfile && shared.syncProfile!==profile) return undefined;
      return JSON.stringify([master.etag||master.updated,master.status,alias?.etag||alias?.updated||null,alias?.status||null]);
    };
    const calendarVersion=await verifyCalendar();
    if (!calendarVersion) return block("occurrence_or_master_unverified");
    const task=await this.currentTask(clients.todoist,first.taskId);
    if (task && (task.id!==first.taskId || task.project_id!==projectId)) return block("task_identity_changed");
    const fresh=await readComments();
    if(!fresh)return block(commentBlockReason);
    if (fresh.master.comment.content!==comments.master.comment.content
      || fresh.alias.comment.content!==comments.alias.comment.content || fresh.alias.comment.id!==comments.alias.comment.id
      || await verifyCalendar()!==calendarVersion) return block("provider_evidence_changed");
    // Only delete the verified obsolete PROJECT comment; never the master
    // comment or a task comment. Provider reads are the authority; no mapping
    // retirement record or legacy identity row participates in this cleanup.
    const after=await readComments();
    if(!after)return block(commentBlockReason);
    if (after.alias.comment.id!==fresh.alias.comment.id || after.alias.comment.content!==fresh.alias.comment.content
      || after.master.comment.content!==fresh.master.comment.content || await verifyCalendar()!==calendarVersion)
      return block("provider_evidence_changed_after_alias_cleanup");
    let oldComment;
    try { oldComment=await clients.todoist.getComment(after.alias.comment.id); }
    catch(error) { if (Number((error as {status?:number}).status)!==404) throw error; }
    if (oldComment && !oldComment.is_deleted) {
      if (oldComment.id!==after.alias.comment.id || oldComment.project_id!=null && oldComment.project_id!==projectId || oldComment.task_id
        || oldComment.content!==after.alias.comment.content) return block("obsolete_comment_changed");
      // Recheck the exact master/alias state after the direct comment read.
      // No provider delete if a new occurrence owner has appeared.
      const finalComments=await readComments();
      if(!await this.state.mutationAllowed(profile)||!finalComments||finalComments.alias.comment.id!==oldComment.id
        ||finalComments.alias.comment.content!==oldComment.content||finalComments.master.comment.content!==after.master.comment.content
        ||await verifyCalendar()!==calendarVersion)return block("alias_comment_final_verification_changed");
      await clients.todoist.deleteComment(oldComment.id);
    }
    const final=buildProjectMappingIndex(await clients.todoist.listProjectComments(projectId,true));
    if (final.parsed.some(entry=>entry.payload.eventId===aliasId || entry.comment.id===fresh.alias.comment.id)
      || !final.parsed.some(entry=>entry.comment.id===fresh.master.comment.id
        && entry.comment.content===fresh.master.comment.content)) return block("comment_cleanup_unverified");
    await this.state.audit(profile,"todoist_snapshot_obsolete_occurrence_alias_retired",{
      taskId:first.taskId,eventId:aliasId,masterEventId:masterId});
    // Do not apply deletion or changes to the master during alias retirement.
    return "deleted_retired";
  }

  private async reconcileMapping(
    profile: Profile,
    mapping: Mapping,
    listedTask: TodoistTask | undefined,
    clients: ClientPair,
  ): Promise<ReconcileOutcome> {
    if (await this.state.explicitlyExcluded?.(profile, { taskId: mapping.taskId, eventId: mapping.eventId })) return "excluded";
    // Check for an active reopen before the short completion grace can return
    // early. GET /tasks/{id} is active-only and returns checked=false,
    // completed_at=null after reopening; use the retained timestamp to mark
    // only that proof generation stale.
    const retained = await this.completedProjection(profile, mapping.eventId);
    if (retained?.taskId === mapping.taskId) {
      const current = await this.currentTask(clients.todoist, mapping.taskId);
      await this.invalidateReopenedProof(profile, mapping, current);
    }
    // Operator retirement is a terminal no-op, not another blocked or deferred
    // diagnostic. The future Apply transaction will remove this mapping.
    const completedOutcome = await this.retainCompletedProjectionIfMarked(profile, mapping,
      retained ? await this.completedProjection(profile, mapping.eventId) || null : null);
    if (completedOutcome) return completedOutcome;
    const completedSeriesOutcome = await this.retireCompletedSeriesCandidate(profile, mapping, clients);
    if (completedSeriesOutcome) return completedSeriesOutcome;
    if (listedTask?.is_completed === true && mapping.seriesId && mapping.masterEventId) {
      const finiteSeriesRetirement = await this.retireExpiredFiniteSeriesMapping(profile, mapping, listedTask, clients);
      if (finiteSeriesRetirement === true) return "completed_retired";
      if (typeof finiteSeriesRetirement === "string") {
        await this.state.audit(profile, "todoist_snapshot_reconcile_completed_finite_series_retirement_deferred", {
          taskId: mapping.taskId, eventId: mapping.eventId, masterEventId: mapping.masterEventId,
          reason: finiteSeriesRetirement,
        });
        return "blocked";
      }
    }
    if ((mapping.recurrenceId || mapping.masterEventId && mapping.seriesId && mapping.originalStart)
      && mapping.recurrenceOwner !== "todoist" && !mapping.calendarNativeRecurring) {
      const activeOccurrenceTask = await this.currentTask(clients.todoist, mapping.taskId);
      // The active-only endpoint returns 404 for a completed task. A completed
      // snapshot may enter this path only as a timestamp anchor; the retirement
      // helper re-reads bounded completed-task history before trusting it.
      const occurrenceTask = activeOccurrenceTask || (listedTask?.is_completed === true ? listedTask : undefined);
      if (occurrenceTask?.is_completed === true || typeof occurrenceTask?.completed_at === "string") {
        if (typeof occurrenceTask.completed_at === "string"
          && Date.now() - Date.parse(occurrenceTask.completed_at) < COMPLETED_TASK_GRACE_MS) return "completed_retained";
        const occurrenceRetirement=await this.retireCompletedHistoricalOccurrence(profile,mapping,clients,occurrenceTask);
        if(occurrenceRetirement===true)return "completed_retired";
        await this.state.audit(profile,"todoist_snapshot_reconcile_historical_occurrence_retirement_deferred",{
          taskId:mapping.taskId,eventId:mapping.eventId,masterEventId:mapping.masterEventId,
          reason:occurrenceRetirement||"occurrence_identity_or_provider_comment_or_retirement_fence_unverified"});
        return "blocked";
      }
    }
    const todoistNativeSeries = mapping.seriesId === mapping.taskId
      && mapping.masterEventId === mapping.eventId;
    if (todoistNativeSeries) {
      const retired = await this.retireDeletedTodoistRecurrence(profile, mapping, clients);
      if (retired) return retired;
    }
    // Recurring mappings were processed by reconcileExistingRecurrence() at
    // the start of this full snapshot run. This mapped-item pass handles only
    // standalone projections; emitting a deferred outcome here would count a
    // successfully handled series as unresolved and reintroduce the obsolete
    // second reconciliation path.
    if (mapping.seriesId || mapping.masterEventId || mapping.activeInstanceId) return "noop";

    // Inventory supplies candidates, never mutation authority. Real provider
    // clients re-read the exact task immediately before comparison; lean test
    // adapters without a direct GET use their supplied snapshot.
    const task = typeof clients.todoist.getTask === "function"
      ? await this.currentTask(clients.todoist, mapping.taskId)
      : listedTask;
    if (task) {
      const orphanState = this.state as unknown as StateRepository;
      const candidate = await orphanState.getOrphanRetirementCandidate?.(profile, mapping.taskId, mapping.eventId);
      if (candidate) await orphanState.clearOrphanRetirementCandidate?.(profile, mapping.taskId, mapping.eventId);
      const currentProfile = profileForTodoistProject(task.project_id);
      if (currentProfile !== profile) {
        const sourceProjectId = mapping.projectId || profiles[profile].todoistProjectId;
        await this.repair(this.reconcileDelivery(profile, task, sourceProjectId, "project-change"));
        await this.deleteReconciliationBaseline(profile, task.id);
        return "moved";
      }
    }

    const event = await this.currentEvent(clients.calendar, mapping.eventId);
    if (isBlockedCalendarStatus(event)) {
      await this.state.audit(profile, "todoist_snapshot_reconcile_calendar_status_blocked", {
        taskId: mapping.taskId,
        eventId: mapping.eventId,
        calendarStatus: event?.status,
      });
      return "blocked";
    }

    // GET /tasks/{id} is active-only. A direct 404 may be a completed task
    // whose seven-day marker has expired, so classify that uncertainty before
    // baseline repair or either provider mutation path. The scheduled
    // completed-task inventory is not consulted here: absence from it, from a
    // task listing, or from a 404 is not completion evidence.
    if (typeof clients.todoist.getTask === "function" && !task && event && event.status !== "cancelled") {
      if (!mapping.seriesId && !mapping.masterEventId && !mapping.recurrenceId
        && event.id === mapping.eventId && event.status === "confirmed") {
        const state = this.state as unknown as StateRepository;
        const evidenceOwner = this.store?.readCompletedCalendarProjectionPair ? this.store : state;
        const readPair = evidenceOwner.readCompletedCalendarProjectionPair;
        const pair = typeof readPair === "function"
          ? await readPair.call(evidenceOwner, profile, mapping.taskId, mapping.eventId) : undefined;
        const proof = pair?.event || pair?.task;
        const timestamps = [pair?.event, pair?.task].filter(Boolean)
          .map(row => typeof row!.completedAt === "string" ? row!.completedAt : "");
        const proofCompletedAt = timestamps.reduce((latest, value) =>
          Date.parse(value) > Date.parse(latest) ? value : latest, timestamps[0] || "");
        const proofAt = Date.parse(proofCompletedAt);
        const validProof = Boolean(proof && pair && [pair.event, pair.task].filter(Boolean).every(row =>
          row!.profile === profile && row!.taskId === mapping.taskId && row!.eventId === mapping.eventId
          && typeof row!.completedAt === "string" && Number.isFinite(Date.parse(row!.completedAt))
           && Date.now() - Date.parse(row!.completedAt) >= COMPLETED_TASK_GRACE_MS
           && row!.recurrenceOwner === undefined
          && row!.seriesId === undefined && row!.masterEventId === undefined
          && row!.originalStart === undefined && row!.terminalVerified === undefined && row!.reopenedAt === undefined
          && (row!.expiresAt === undefined
            || row!.expiresAt === Math.ceil((Date.parse(row!.completedAt as string) + COMPLETED_TASK_GRACE_MS) / 1000)))
          && Number.isFinite(proofAt) && Date.now() - proofAt >= COMPLETED_TASK_GRACE_MS
          && proofAt <= Date.now());
        if (validProof && await this.retireCompletedStandaloneCandidate(profile, mapping, proofCompletedAt, clients)) {
          await this.state.audit(profile, "todoist_snapshot_reconcile_completed_mapping_retired", {
            taskId: mapping.taskId, eventId: mapping.eventId, completedAt: proofCompletedAt,
            reason: "durable_completion_proof_and_active_only_task_absence_after_grace",
          });
          return "completed_retired";
        }
        if(!proof){
          const commentless=await this.reconcileCommentlessLegacyOrphan(profile,mapping,clients);
          if(commentless)return commentless;
        }
        const eventVersion = event?.etag || event?.updated;
        const eventStartRaw = event?.start?.dateTime || (event?.start?.date
          ? `${event.start.date}T23:59:59.999Z` : undefined);
        const eventStartMs = typeof eventStartRaw === "string" ? Date.parse(eventStartRaw) : NaN;
        const historicalOrphanEvent = Boolean(event?.id === mapping.eventId && event.status === "confirmed"
          && event.extendedProperties?.shared?.taskId === mapping.taskId && eventVersion
          && Number.isFinite(eventStartMs) && Date.now() - eventStartMs >= COMPLETED_TASK_GRACE_MS);
        if (!proof && !mapping.seriesId && !mapping.masterEventId && !mapping.recurrenceId
          && historicalOrphanEvent && await this.exactTask404(clients.todoist, mapping.taskId)) {
          const orphanState = this.state as unknown as StateRepository;
          await orphanState.recordOrphanRetirementCandidate?.(mapping, eventVersion!);
          const candidate = await orphanState.getOrphanRetirementCandidate?.(profile, mapping.taskId, mapping.eventId);
          const firstAbsentMs=Date.parse(candidate?.firstAbsentAt||"");
          if(candidate && candidate.calendarVersion===eventVersion && Number.isFinite(firstAbsentMs)
            && firstAbsentMs<=Date.now()){
            const inGrace=Date.now()-firstAbsentMs<COMPLETED_TASK_GRACE_MS;
            if(await this.retireConfirmedLegacyOrphan(profile,mapping,candidate.firstAbsentAt,
              candidate.calendarVersion,clients,inGrace)){
              if(inGrace)return this.reportOrphanGracePending(mapping,candidate.firstAbsentAt);
              await this.state.audit(profile,"todoist_snapshot_reconcile_orphan_mapping_retired",{
                taskId:mapping.taskId,eventId:mapping.eventId,firstAbsentAt:candidate.firstAbsentAt,
                reason:"repeated_exact_absence_and_historical_calendar_event_after_grace"});
              return "orphan_retired";
            }
          }
        }
      }
      await this.state.audit(profile, "todoist_snapshot_reconcile_exact_task_missing_deferred", {
        taskId: mapping.taskId, eventId: mapping.eventId,
        calendarPresent: Boolean(event && event.status !== "cancelled"),
        reason: "active_only_task_missing_without_retirable_durable_completion_proof",
      });
      return "blocked";
    }

    const completionClaimed = Boolean(task && (task.is_completed === true
      || task.completed_at !== undefined && task.completed_at !== null));
    if (completionClaimed) {
      const completedAtMs = Date.parse(String(task?.completed_at || ""));
      const expectedProjectId = profiles[profile].todoistProjectId;
      const verifiedCompletion = Boolean(task && task.is_completed === true && !task.is_deleted
        && task.due?.is_recurring !== true && Number.isFinite(completedAtMs)
        && completedAtMs <= Date.now() && task.project_id === expectedProjectId
        && (!mapping.projectId || mapping.projectId === expectedProjectId)
        && mapping.profile === profile
        && standaloneCalendarCompletionIdentity(event, mapping, Boolean((mapping.projectCommentId
          && typeof clients.todoist.listProjectComments === "function"
          && Date.now() - completedAtMs >= COMPLETED_TASK_GRACE_MS) || retained
          && retained.profile === profile && retained.taskId === mapping.taskId && retained.eventId === mapping.eventId
          && !retained.reopenedAt && !retained.seriesId && !retained.masterEventId && !retained.recurrenceOwner
          && retained.originalStart === undefined && retained.terminalVerified === undefined
          && Number.isFinite(Date.parse(retained.completedAt))
          && Date.now() - Date.parse(retained.completedAt) >= COMPLETED_TASK_GRACE_MS)));
      if (!verifiedCompletion && task && ((!event && !retained)||event?.status==="cancelled")
        && await this.retireMissingCalendarCompletedComment(profile,mapping,task,clients,event?.status==="cancelled")) {
        await this.state.audit(profile,"todoist_snapshot_reconcile_completed_mapping_retired",{
          taskId:mapping.taskId,eventId:mapping.eventId,reason:event?.status==="cancelled"
            ?"positive_terminal_task_cancelled_standalone_obsolete_comment":"positive_terminal_task_exact_calendar_404_obsolete_comment"});
        return "completed_retired";
      }
      // Occurrences in a live Calendar series have their own ownership proof;
      // they must not be forced through the standalone-event predicate above.
      // This dedicated path derives series identity from the exact occurrence
      // and master GETs, then verifies the distinct active recurring owner.
      if(!verifiedCompletion&&task?.is_completed===true&&!task.is_deleted
        &&task.due?.is_recurring!==true&&event?.id===mapping.eventId&&event.recurringEventId
        &&Number.isFinite(completedAtMs)&&Date.now()-completedAtMs>=COMPLETED_TASK_GRACE_MS
        ){
        const occurrenceRetirement=await this.retireCompletedHistoricalOccurrence(profile,mapping,clients,task);
        if(occurrenceRetirement===true)return "completed_retired";
        if(typeof occurrenceRetirement==="string")await this.state.audit(profile,
          "todoist_snapshot_reconcile_historical_occurrence_retirement_deferred",{
            taskId:mapping.taskId,eventId:mapping.eventId,masterEventId:mapping.masterEventId,reason:occurrenceRetirement});
      }
      if (!verifiedCompletion) {
        if (task?.is_completed === false && typeof task.completed_at === "string"
          && !mapping.seriesId && !mapping.masterEventId && !mapping.recurrenceId) {
          await (this.state as unknown as StateRepository).invalidateReopenedStandaloneCompletion?.(
            profile, mapping.taskId, mapping.eventId, task.completed_at, task.updated_at || new Date().toISOString());
        }
        await this.state.audit(profile, "todoist_snapshot_reconcile_completion_evidence_deferred", {
          taskId: mapping.taskId, eventId: mapping.eventId,
          reason: "completion_not_explicit_terminal_nonrecurring_or_exact_pair_mismatch",
          checks: { completed: task?.is_completed === true, deleted: Boolean(task?.is_deleted),
            recurring: task?.due?.is_recurring === true, validCompletionAge: Number.isFinite(completedAtMs) && completedAtMs <= Date.now(),
            projectMatches: task?.project_id === expectedProjectId, mappingProfileMatches: mapping.profile === profile,
            calendarConfirmed: event?.id === mapping.eventId && event.status === "confirmed",
            calendarIdentityMatches: standaloneCalendarCompletionIdentity(event, mapping),
            calendarIdentityCompatible: standaloneCalendarCompletionIdentity(event, mapping, true),
            retainedEvidencePresent: Boolean(retained) },
        });
        return "blocked";
      }
      const completedAt = task!.completed_at!;
      if (Date.now() - completedAtMs >= COMPLETED_TASK_GRACE_MS) {
        if (typeof clients.todoist.listProjectComments === "function") {
          const retired = await this.retireFreshCompletedStandaloneCandidate(profile, mapping, clients);
          if (retired) {
            await this.state.audit(profile, "todoist_snapshot_reconcile_completed_mapping_retired", {
              taskId: mapping.taskId, eventId: mapping.eventId, completedAt,
              reason: "fresh_terminal_provider_authority_and_exact_metadata_cas",
            });
            return "completed_retired";
          }
          return "blocked";
        }
        // The exact active-only GET still reports this task completed. Capture
        // non-expiring proof before removing the mapping, so a subsequent 404
        // can safely retire metadata without deleting Calendar history.
        await this.state.putCompletedCalendarProjection({
          profile, taskId: mapping.taskId, eventId: event!.id, completedAt,
        });
        const retired = await this.retireCompletedStandaloneCandidate(profile, mapping, completedAt, clients);
        if (retired) {
          await this.state.audit(profile, "todoist_snapshot_reconcile_completed_mapping_retired", {
            taskId: mapping.taskId, eventId: mapping.eventId, completedAt,
            reason: "fresh_exact_terminal_task_and_calendar_pair_after_grace",
          });
          return "completed_retired";
        }
        await this.state.audit(profile, "todoist_snapshot_reconcile_completed_retirement_deferred", {
          taskId: mapping.taskId, eventId: mapping.eventId, completedAt,
          reason: "retirement_preconditions_missing_or_changed_before_conditional_cleanup",
        });
        return "blocked";
      }
      await this.state.putCompletedCalendarProjection({
        profile, taskId: mapping.taskId, eventId: event!.id, completedAt,
      });
      await this.state.audit(profile, "todoist_snapshot_reconcile_completed_projection_retained", {
        taskId: mapping.taskId, eventId: event!.id, completedAt, reason: "exact_live_task_reports_completion",
      });
      return "completed_retained";
    }

    const baseline = await this.reconciliationBaseline(mapping);

    if (!baseline) {
      if (task && event && event.status !== "cancelled" && hasCanonicalState(event, task)) {
        await this.persistReconciliationBaseline(mapping, task, event, clients);
        await this.state.audit(profile, "todoist_snapshot_reconcile_baseline_established", {
          taskId: mapping.taskId,
          eventId: mapping.eventId,
        });
        return "baseline";
      }
      await this.state.audit(profile, "todoist_snapshot_reconcile_baseline_missing_repaired_from_live_pair", {
        taskId: mapping.taskId,
        eventId: mapping.eventId,
        todoistPresent: Boolean(task),
        calendarPresent: Boolean(event),
        calendarStatus: event?.status,
        tieBreak: "calendar_for_unbased_shared_fields",
      });
      // The provider IDs in this mapping establish the exact pair. A lost
      // baseline is not evidence for a conflict: use current provider reads,
      // apply the documented Calendar tie-break when both live values differ,
      // and propagate a confirmed one-sided deletion. Provider read failures
      // throw earlier and are retried through the normal reconciliation path.
      if (!task || task.is_deleted)
        return this.applyTodoistChange(profile, mapping, undefined, event, clients);
      return this.applyCalendarChange(profile, mapping, task, event, clients);
    }

    const todoistCurrent = task ? canonicalTodoist(task) : null;
    const calendarCurrent = event ? canonicalCalendar(event) : null;
    const todoistChangedFields = "version" in baseline
      ? todoistProviderDiffFields(todoistCurrent, baseline)
      : todoistDiffFields(todoistCurrent, baseline.todoist);
    const calendarChangedFields = "version" in baseline
      ? calendarProviderDiffFields(calendarCurrent, baseline)
      : calendarDiffFields(calendarCurrent, baseline.calendar);
    const todoistChanged = todoistChangedFields.length > 0;
    const calendarChanged = calendarChangedFields.length > 0;

    if (!todoistChanged && !calendarChanged) {
      if (hasLegacyRawMetadata(mapping) && task && event?.status === "confirmed"
        && hasCanonicalState(event, task) && mirroredMetadataMatches(mapping, event.summary, event.description)) {
        // Only migrate an already-converged, exact legacy pair. A divergent
        // snapshot must go through ordinary edit/authority handling.
        await new Synchronizer(this.state, undefined, async () => clients)
          .migrateLegacyMappingMetadata(mapping, clients.todoist);
      }
      return "noop";
    }

    if (todoistChanged && calendarChanged) {
      if (!task && (!event || event.status === "cancelled")) {
        await this.purgeVerifiedDeletion(profile, mapping);
        await deleteMappingComments(clients.todoist, mapping);
        await this.deleteReconciliationBaseline(profile, mapping.taskId);
        await this.state.audit(profile, "todoist_snapshot_reconcile_converged_deletion", {
          taskId: mapping.taskId,
          eventId: mapping.eventId,
        });
        return "converged";
      }
      if (task && event && event.status !== "cancelled" && hasCanonicalState(event, task)) {
        await this.persistReconciliationBaseline(mapping, task, event, clients);
        await this.state.audit(profile, "todoist_snapshot_reconcile_converged", {
          taskId: task.id,
          eventId: event.id,
          todoistChangedFields,
          calendarChangedFields,
          todoistChangedFromBaseline: true,
          calendarChangedFromBaseline: true,
          providerStatesAgree: true,
        });
        return "converged";
      }
      if (task && event && event.status !== "cancelled") {
        // Merge independent fields. When both providers changed the same
        // field, use provider timestamps only when both parse and differ;
        // equal/missing timestamps use the documented Calendar tie-break.
        const todoistUpdatedAt = Date.parse(task.updated_at || "");
        const calendarUpdatedAt = Date.parse(event.updated || "");
        const todoistIsNewer = Number.isFinite(todoistUpdatedAt) && Number.isFinite(calendarUpdatedAt)
          && todoistUpdatedAt > calendarUpdatedAt;
        const todoistChangedSummary = todoistChangedFields.includes("content");
        const calendarChangedSummary = calendarChangedFields.includes("summary");
        const todoistChangedDescription = todoistChangedFields.includes("description");
        const calendarChangedDescription = calendarChangedFields.includes("description");
        const todoistChangedDue = todoistChangedFields.some(field => field === "due" || field.startsWith("due."));
        const calendarChangedStart = calendarChangedFields.some(field => field === "start" || field.startsWith("start."));
        const todoistWinsSummary = todoistChangedSummary
          && (!calendarChangedSummary || todoistIsNewer);
        const todoistWinsDescription = todoistChangedDescription
          && (!calendarChangedDescription || todoistIsNewer);
        const todoistWinsDue = todoistChangedDue && (!calendarChangedStart || todoistIsNewer);
        const taskProjection = hasDue(task) ? toCalendarEvent(task, event) : event;
        const mergedEvent: CalendarEvent = { ...event };
        if (todoistWinsSummary) mergedEvent.summary = task.content;
        if (todoistWinsDescription) mergedEvent.description = task.description || "";
        if (todoistWinsDue) {
          mergedEvent.start = taskProjection.start;
          mergedEvent.end = taskProjection.end;
        }
        const mergedTaskProjection = toTodoistTask(mergedEvent);
        const mergedTask: TodoistTask = {
          ...task,
          ...(todoistWinsSummary
            ? { content: task.content } : { content: mergedTaskProjection.content }),
          ...(todoistWinsDescription
            ? { description: task.description } : { description: mergedTaskProjection.description }),
          due: mergedTaskProjection.due,
        };
        const outcome = await this.applyMergedChanges(profile, mapping, task, event, mergedTask, mergedEvent, clients);
        await this.state.audit(profile, "todoist_snapshot_reconcile_simultaneous_edits_merged", {
          taskId: task.id, eventId: event.id, todoistChangedFields, calendarChangedFields,
          sameFieldWinner: todoistIsNewer ? "todoist_newer_provider_timestamp" : "calendar_default",
        });
        return outcome;
      }
      return this.applyCalendarChange(profile, mapping, task, event, clients);
    }

    if (todoistChanged) return this.applyTodoistChange(profile, mapping, task, event, clients);
    return this.applyCalendarChange(profile, mapping, task, event, clients);
  }

  private async reconcileUnmappedTask(
    profile: Profile,
    listedTask: TodoistTask,
    clients: ClientPair,
    calendarInventory?: CalendarEvent[],
  ): Promise<ReconcileOutcome> {
    if (await this.state.explicitlyExcluded?.(profile, { taskId: listedTask.id })) return "excluded";
    // listTasks is a paginated snapshot, not proof the source still exists.
    // Re-read the exact Todoist ID before repairing an unmapped projection so
    // a concurrent deletion cannot be replayed into a new Calendar event.
    let task = listedTask;
    if (typeof clients.todoist.getTask === "function") {
      task = await this.currentTask(clients.todoist, listedTask.id) as TodoistTask;
      if (!task) {
        await this.state.audit(profile, "todoist_snapshot_reconcile_inactive_task_ignored", {
          taskId: listedTask.id, reason: "exact_provider_read_not_found",
        });
        return "noop";
      }
    }
    // Scheduled inventory can race a provider deletion or completion. A
    // stale list entry is not an active source and must never create a fresh
    // Calendar projection in the absence of an exact live mapping.
    if (task.is_deleted || task.is_completed || task.completed_at) {
      await this.state.audit(profile, "todoist_snapshot_reconcile_inactive_task_ignored", {
        taskId: task.id, deleted: Boolean(task.is_deleted), completed: Boolean(task.is_completed || task.completed_at),
      });
      return "noop";
    }
    if (!hasDue(task)) return "noop";
    // #369: a reset that committed before its Todoist webhook/provider POST
    // finished must remain retryable. Reconciliation drives the normal
    // source-upsert path from the exact current Todoist task; it must not
    // interpret preserved cancelled provider aliases as a new conflict.
    const pendingAnnual = await this.state.getCancelledAnnualRecoveryReceipt?.(profile,task.id);
    if (pendingAnnual) {
      if (task.is_deleted || task.is_completed || task.completed_at
        || !recoveryReceiptMatchesTask(pendingAnnual,task)) {
        await this.state.audit(profile,"todoist_snapshot_annual_reset_source_changed",{
          taskId:task.id,
        });
        return "blocked";
      }
      await this.repair(this.reconcileDelivery(profile,task,"reconcile-unmapped","projection-create"));
      const next=await this.providerMappingByTask(profile, task.id, clients.todoist);
      const standalone=pendingAnnual.sourcePolicy==="standalone";
      if (!next || (standalone
        ? Boolean(next.masterEventId || next.seriesId || next.activeInstanceId)
        : next.seriesId!==next.taskId || !next.masterEventId
          || next.masterEventId!==next.eventId)) {
        await this.state.audit(profile,"todoist_snapshot_annual_reset_recheck_required",{taskId:task.id});
        return "blocked";
      }
      const event=await this.currentEvent(clients.calendar,next.eventId);
      if (!event || event.status!=="confirmed"
        || (standalone
          ? Boolean(event.recurrence?.length || event.recurringEventId) || !hasCanonicalState(event,task)
          : !calendarRecurrenceMatchesTodoist(event,task) || !hasCanonicalState(event,task))) {
        await this.state.audit(profile,"todoist_snapshot_annual_reset_recheck_required",{taskId:task.id});
        return "blocked";
      }
      await this.persistReconciliationBaseline(next, task, event, clients);
      return "created";
    }
    let existing: CalendarEvent | undefined;
    let discoveredCandidate: Awaited<ReturnType<typeof discoverCompatibleCalendarCandidates>>[number] | undefined;
    try {
      existing = await clients.calendar.findByTodoistTaskId(task.id, task.due?.is_recurring ? profile : undefined);
    } catch (error) {
      if (!(error instanceof AmbiguousCalendarLinkError)) throw error;
      await this.state.audit(profile, "todoist_snapshot_reconcile_unmapped_ambiguous", {
        taskId: task.id,
        candidateEventIds: error.eventIds,
      });
      return "conflict";
    }
    // A native linked series is reconciled by the recurrence pass. Never
    // compare its historical DTSTART to today's outstanding Todoist due
    // or run the standalone baseline/repair path on the series master.
    if (task.due?.is_recurring && existing?.status === "confirmed"
      && existing.recurrence?.length && !existing.recurringEventId
      && existing.extendedProperties?.shared?.taskId === task.id) {
      await this.state.audit(profile, "todoist_snapshot_recurring_series_deferred_to_native_reconciliation", {
        taskId: task.id, masterEventId: existing.id,
      });
      return "blocked";
    }
    if (!existing && typeof clients.calendar.listDelta === "function") {
      const inventory = calendarInventory || (await clients.calendar.listDelta()).items;
      const compatible = await discoverCompatibleCalendarCandidates(task, inventory, clients.calendar);
      if (compatible.length > 1) {
        await this.state.audit(profile, "todoist_snapshot_reconcile_unmapped_ambiguous", {
          taskId: task.id, candidateEventIds: compatible.map(candidate => candidate.master.id).sort(),
          reason: "multiple_exact_compatible_calendar_events",
        });
        return "conflict";
      }
      if (compatible.length === 1) {
        discoveredCandidate = compatible[0];
        existing = discoveredCandidate.master;
      }
    }
    // A cancelled provider object is the deletion evidence. A later live
    // Todoist edit can intentionally recreate its projection; no durable
    // deletion tombstone is needed to distinguish the two states.
    const cancelledProjectionRecreationAllowed = Boolean(existing?.status === "cancelled"
      && isStrictlyNewer(task.updated_at, existing.updated || ""));

    if (isBlockedCalendarStatus(existing)) {
      await this.state.audit(profile, "todoist_snapshot_reconcile_calendar_status_blocked", {
        taskId: task.id,
        eventId: existing?.id,
        calendarStatus: existing?.status,
      });
      return "blocked";
    }

    if (existing?.status === "cancelled" && !cancelledProjectionRecreationAllowed) {
      await this.state.audit(profile, "todoist_snapshot_reconcile_cancelled_projection_blocked", {
        taskId: task.id,
        eventId: existing.id,
        taskUpdatedAt: task.updated_at,
        calendarUpdatedAt: existing.updated,
        calendarEtag: existing.etag,
      });
      return "blocked";
    }

    // A retained completed occurrence is history, never a fresh active link.
    // Check before baseline and recovery decisions; only deletion decisions
    // may intentionally change these terminal records.
    if (existing && existing.status !== "cancelled") {
      const completed = await this.completedProjection(profile, existing.id);
      if (completed?.taskId === task.id) {
        await this.state.audit(profile, "todoist_snapshot_completed_projection_retained", {
          taskId: task.id, eventId: existing.id, completedAt: completed.completedAt,
        });
        return "completed_retained";
      }
      if (completed) {
        await this.state.audit(profile, "todoist_snapshot_reconcile_completed_owner_conflict", {
          taskId: task.id, eventId: existing.id, ownerTaskId: completed.taskId,
        });
        return "conflict";
      }
    }

    if (existing && existing.status !== "cancelled") {
      const synchronizer = new Synchronizer(this.state, undefined, async () => clients);
      if (discoveredCandidate) {
        const refreshed = await discoverCompatibleCalendarCandidates(task, [discoveredCandidate.master], clients.calendar);
        if (refreshed.length !== 1 || refreshed[0].master.id !== discoveredCandidate.master.id
          || refreshed[0].event.id !== discoveredCandidate.event.id) {
          await this.state.audit(profile, "todoist_snapshot_reconcile_candidate_changed", {
            taskId: task.id, candidateEventIds: [discoveredCandidate.master.id, discoveredCandidate.event.id],
          });
          return "conflict";
        }
        discoveredCandidate = refreshed[0];
        existing = discoveredCandidate.master;
      }
      const identityIds = discoveredCandidate
        ? [...new Set([discoveredCandidate.master.id, discoveredCandidate.event.id])]
        : [existing.id];
      const identityOwners = await synchronizer.providerMappingsForCalendarIdentity(profile, identityIds, clients.todoist);
      const conflictingOwners = discoveredCandidate
        ? compatibleCalendarCandidateOwnerConflicts(discoveredCandidate, identityOwners, task.id, profile)
        : identityOwners.filter(owner => owner.taskId !== task.id).map(owner => owner.taskId);
      const byCalendar = synchronizer.mappingFromCalendarCorrelation(profile, existing);
      if (conflictingOwners.length || byCalendar && byCalendar.taskId !== task.id) {
        await this.state.audit(profile, "todoist_snapshot_reconcile_mapping_owner_conflict", {
          taskId: task.id, eventId: existing.id,
          ownerTaskId: conflictingOwners[0] || byCalendar?.taskId,
        });
        return "conflict";
      }
      const byComment = await this.providerMappingByEvent(profile, existing.id, clients.todoist);
      const correlation = byComment || byCalendar;
      if ((byComment && byComment.taskId !== task.id) || (byCalendar && byCalendar.taskId !== task.id)) {
        await this.state.audit(profile, "todoist_snapshot_reconcile_mapping_owner_conflict", {
          taskId: task.id, eventId: existing.id, ownerTaskId: correlation?.taskId,
        });
        return "conflict";
      }
      if (discoveredCandidate) {
        const discovered: Mapping = discoveredCandidate.master.recurrence?.length
          ? { profile, eventId: discoveredCandidate.master.id, taskId: task.id,
            projectId: profiles[profile].todoistProjectId, seriesId: task.id,
            masterEventId: discoveredCandidate.master.id, activeInstanceId: discoveredCandidate.event.id,
            originalStart: discoveredCandidate.event.originalStartTime?.dateTime
              || discoveredCandidate.event.originalStartTime?.date
              || discoveredCandidate.event.start?.dateTime || discoveredCandidate.event.start?.date,
            activeEffectiveStart: discoveredCandidate.event.start?.dateTime || discoveredCandidate.event.start?.date,
            updatedAt: new Date().toISOString() }
          : { profile, eventId: discoveredCandidate.event.id, taskId: task.id,
            projectId: profiles[profile].todoistProjectId, updatedAt: new Date().toISOString() };
        const persisted = await this.persistProviderMapping(discovered, clients);
        await this.persistReconciliationBaseline(persisted, task, discoveredCandidate.event, clients);
        await this.state.audit(profile, "todoist_snapshot_reconcile_provider_pair_recovered", {
          taskId: task.id, eventId: discoveredCandidate.event.id,
          masterEventId: discoveredCandidate.master.id,
          tieBreak: "unique_exact_compatible_match",
        });
        return "baseline";
      }
      if (correlation?.taskId === task.id) {
        if (hasCanonicalState(existing, task)) {
          await this.persistReconciliationBaseline({ ...correlation, ...byCalendar }, task, existing, clients);
          await this.state.audit(profile, "todoist_snapshot_reconcile_provider_correlation_recovered", {
            taskId: task.id, eventId: existing.id,
          });
          return "baseline";
        }
        const outcome = await this.applyCalendarChange(profile, { ...correlation, ...byCalendar }, task, existing, clients);
        await this.state.audit(profile, "todoist_snapshot_reconcile_provider_pair_repaired", {
          taskId: task.id, eventId: existing.id, tieBreak: "calendar_without_baseline",
        });
        return outcome;
      }
    }

    if (existing && existing.status !== "cancelled" && !hasCanonicalState(existing, task)) {
      await this.state.audit(profile, "todoist_snapshot_reconcile_unmapped_conflict", {
        taskId: task.id,
        eventId: existing.id,
        mismatchCategories: unmappedMismatchCategories(existing, task),
        taskUpdatedAt: task.updated_at,
        calendarUpdatedAt: existing.updated,
        calendarEtag: existing.etag,
      });
      return "conflict";
    }

    if (existing && existing.status !== "cancelled") {
      const mapping = await this.persistProviderMapping({
        profile, eventId: existing.recurringEventId || existing.id, taskId: task.id,
        projectId: profiles[profile].todoistProjectId,
        ...(existing.recurringEventId || existing.recurrence?.length
          ? { seriesId: existing.iCalUID || existing.recurringEventId || existing.id,
            masterEventId: existing.recurringEventId || existing.id }
          : {}),
        updatedAt: new Date().toISOString(),
      }, clients);
      await this.persistReconciliationBaseline(mapping, task, existing, clients);
      await this.state.audit(profile, "todoist_snapshot_reconcile_provider_pair_recovered", {
        taskId: task.id, eventId: existing.id, tieBreak: "unique_exact_compatible_match",
      });
      return "baseline";
    }

    await this.repair(this.reconcileDelivery(profile, task, "reconcile-unmapped", "projection-create"));
    const mapping = await this.providerMappingByTask(profile, task.id, clients.todoist);
    if (!mapping) {
      await this.state.audit(profile, "todoist_snapshot_reconcile_mapping_missing_after_repair", {
        taskId: task.id, reason: "projection_repair_did_not_persist_mapping",
      });
      return "blocked";
    }
    const stored = await this.currentEvent(clients.calendar, mapping.eventId);
    if (stored && !isBlockedCalendarStatus(stored) && stored.status !== "cancelled") {
      await this.persistReconciliationBaseline(mapping, task, stored, clients);
    }
    return "created";
  }

  async reconcile(
    profile: Profile,
    continuation?: ReconciliationContinuation,
    maxCandidates = reconciliationCandidateLimit(),
  ): Promise<SnapshotReconciliationResult> {
    if (!Number.isInteger(maxCandidates) || maxCandidates < 1) throw new Error("Reconciliation candidate limit must be a positive integer");
    // Reuse one provider client per profile within this snapshot so cached
    // project comment pages are shared across mapping lookups. A new
    // reconciliation gets a fresh provider inventory.
    this.clientPairs.clear();
    const clients = await this.clients(profile);
    const tasks = (await clients.todoist.listTasks()).slice();
    // A partially handled task can disappear from the inventory between chunks.
    // Re-read its exact ID before treating absence as terminal; never recreate
    // from the stale continuation payload.
    const pendingRetryId = continuation?.retryTaskId;
    if (pendingRetryId && !tasks.some(task => task.id === pendingRetryId)) {
      const live = await this.currentTask(clients.todoist, pendingRetryId);
      if (live && live.id === pendingRetryId && live.project_id === profiles[profile].todoistProjectId) tasks.push(live);
    }
    tasks.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const taskById = new Map(tasks.map((task) => [task.id, task]));
    let mappings = (await this.providerMappings(profile, clients.todoist)).slice()
      .sort((a, b) => a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0);
    let mappedTaskIds = new Set(mappings.map((mapping) => mapping.taskId));
    let unmappedTasks = tasks.filter((task) => !mappedTaskIds.has(task.id));
    // One bounded Calendar snapshot serves recurrence alias recovery and the
    // ordinary unmapped-candidate pass below. Do not fetch a second complete
    // history inventory later in the same reconciliation.
    const needsCalendarInventory = unmappedTasks.length > 0
      || mappings.some(mapping => Boolean(mapping.seriesId && mapping.masterEventId));
    let calendarInventory = needsCalendarInventory && typeof clients.calendar.listDelta === "function"
      ? (await clients.calendar.listDelta()).items : undefined;
    const recurrence = continuation?.recurrence
      ?? (await this.reconcileExistingRecurrence(profile, calendarInventory))
      ?? { total: 1, converged: 0, repaired: 0, unsupported: 0, excluded: 0, blocked: 0, stale: 0, unverified: 1 };
    if (!continuation?.recurrence) {
      // The recurrence pass may promote legacy occurrence-only comments or
      // otherwise change a provider mapping. Never feed its earlier inventory
      // snapshot into ordinary reconciliation in the same generation.
      mappings = (await this.providerMappings(profile, clients.todoist)).slice()
        .sort((a, b) => a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0);
      mappedTaskIds = new Set(mappings.map(mapping => mapping.taskId));
      unmappedTasks = tasks.filter(task => !mappedTaskIds.has(task.id));
    }
    await this.captureIncrementalCompletionEvidence(profile, clients, mappings);
    const counts = emptyCounts();
    if (!continuation?.recurrence && recurrence) {
      counts.recurrence_reported = 1;
      counts.recurrence_total += recurrence.total;
      counts.recurrence_converged += recurrence.converged;
      counts.recurrence_repaired += recurrence.repaired;
      counts.recurrence_unsupported += recurrence.unsupported;
      counts.recurrence_excluded += recurrence.excluded;
      counts.recurrence_blocked += recurrence.blocked;
      counts.recurrence_stale += recurrence.stale;
      counts.recurrence_unverified += recurrence.unverified;
      const diagnosticCounts = counts as Record<string, number>;
      const allowedRecurrenceDiagnostics = new Set([
        "unsupported_finite_boundary", "unsupported_unsupported_rule", "unsupported_legacy_one_off_rule",
        "stale_master_missing", "stale_master_not_live", "stale_correlation_stale",
        "stale_unclassified", "unverified_unclassified", "unsupported_unclassified",
        "stale_mapped_task_missing", "stale_mapped_task_deleted", "stale_mapped_task_completed",
        "stale_todoist_due_preserved",
        "unverified_legacy_occurrence_identity", "unverified_provider_object_missing",
        "unverified_baseline_missing_or_ambiguous", "unverified_recurrence_mismatch",
        "unverified_recurrence_object_not_live", "unverified_correlation_mismatch", "unverified_other",
        "unverified_task_identity_mismatch", "unverified_task_project_mismatch", "unverified_task_due_not_recurring",
        "unverified_task_deleted", "unverified_task_completed", "unverified_task_completed_at_present",
        "unverified_occurrence_identity_mismatch", "unverified_occurrence_not_live", "unverified_master_identity_mismatch",
        "unverified_master_not_live_recurring", "unverified_master_owner_missing", "unverified_master_owner_mismatch",
        "unverified_profile_correlation_mismatch", "unverified_calendar_correlation_mismatch",
        "unverified_master_correlation_mismatch", "unverified_series_correlation_mismatch",
        "unverified_legacy_task_due_mismatch", "unverified_legacy_task_content_mismatch",
        "unverified_legacy_task_description_mismatch", "unverified_legacy_occurrence_correlation_conflict",
        "unverified_legacy_series_mapping_conflict", "unverified_legacy_recurrence_inventory_unverified",
        "unverified_legacy_occurrence_start_missing", "unverified_legacy_occurrence_inventory_unverified",
        "unverified_legacy_timezone_unverified", "unverified_legacy_live_evidence_changed",
        "unverified_legacy_sync_blocked", "unverified_legacy_mutations_unavailable",
        "unverified_legacy_occurrence_etag_missing",
      ]);
      for (const [reason, count] of Object.entries(recurrence.diagnostics || {})) {
        // The recurrence synchronizer emits only bounded, identity-free reason labels.
        if (allowedRecurrenceDiagnostics.has(reason) && Number.isFinite(count))
          diagnosticCounts[`recurrence_diagnostic_${reason}`] = count;
      }
    }
    let processedCandidates = 0;
    // An incomplete candidate which lost both its mapping and task cannot
    // be declared reconciled merely because a provider inventory omitted it.
    // Retain a review outcome instead of manufacturing deletion authority.
    if (pendingRetryId && !mappedTaskIds.has(pendingRetryId) && !taskById.has(pendingRetryId)) {
      counts.blocked += 1;
      processedCandidates += 1;
      await this.state.audit(profile,"todoist_snapshot_reconcile_budget_retry_identity_missing_blocked",{taskId:pendingRetryId});
    }
    const nextSequence = (continuation?.sequence || 0) + 1;

    const finishChunk = async (next: ReconciliationContinuation, budgetDeferred = false, budgetCannotFit = false): Promise<SnapshotReconciliationResult> => {
      await this.state.audit(profile, "todoist_snapshot_reconcile_chunk_completed", {
        processedCandidates,
        candidateLimit: maxCandidates,
        continuation: next,
        taskCount: tasks.length,
        mappingCount: mappings.length,
        counts,
        recurrence,
      });
      return { continuation: { ...next, ...(recurrence ? { recurrence } : {}) }, processedCandidates, counts, recurrence, ...(budgetDeferred ? { budgetDeferred: true } : {}), ...(budgetCannotFit ? { budgetCannotFit: true } : {}) };
    };

    if (!continuation || continuation.phase === "mapped") {
      const afterTaskId = continuation?.phase === "mapped" ? continuation.afterTaskId : undefined;
      const groups = new Map<string, Mapping[]>();
      for (const mapping of mappings.filter(mapping => !afterTaskId || mapping.taskId > afterTaskId)) {
        const group=groups.get(mapping.taskId) || []; group.push(mapping); groups.set(mapping.taskId,group);
      }
      const candidates=[...groups.values()];
      let lastCompletedTaskId = afterTaskId;
      for (let index = 0; index < candidates.length; index += 1) {
        const group = candidates[index], mapping=group[0];
        let outcome: ReconcileOutcome;
        try {
          outcome = await this.reconcileMappedIdentity(profile, group, taskById.get(mapping.taskId), clients)
            .catch((error: unknown) => this.handleCandidateError(profile, error, { stage: "mapped", taskId: mapping.taskId, eventId: mapping.eventId }));
        } catch (error) {
          if (!isMutationBudgetExhausted(error)) throw error;
          return finishChunk({ sequence: nextSequence, phase: "mapped", afterTaskId: lastCompletedTaskId, retryTaskId: mapping.taskId }, true, error.requested > error.limit);
        }
        counts[outcome] += 1;
        if (isResolvedConflictOutcome(outcome)) {
          const resolve = (this.state as StateRepository & { resolveConflictAudits?: StateRepository["resolveConflictAudits"] }).resolveConflictAudits;
          await resolve?.call(this.state, profile, { taskId: mapping.taskId });
        }
        processedCandidates += 1;
        lastCompletedTaskId = mapping.taskId;

        if (processedCandidates >= maxCandidates) {
          const moreMapped = index < candidates.length - 1;
          if (moreMapped) {
            return finishChunk({ sequence: nextSequence, phase: "mapped", afterTaskId: mapping.taskId });
          }
          if (unmappedTasks.length) {
            return finishChunk({ sequence: nextSequence, phase: "unmapped" });
          }
        }
      }
    }

    const afterUnmappedTaskId = continuation?.phase === "unmapped" ? continuation.afterTaskId : undefined;
    // A budget stop may occur after repair created the mapping but before
    // its readback. Include that exact task even if it is now mapped, and
    // reconcile the fresh mapping rather than repeating its creation.
    const retryTaskId = continuation?.phase === "unmapped" ? continuation.retryTaskId : undefined;
    const unmappedCandidates = [...new Set([
      ...tasks.filter(task => !mappedTaskIds.has(task.id) || task.id === retryTaskId).map(task=>task.id),
      ...(retryTaskId && mappedTaskIds.has(retryTaskId) ? [retryTaskId] : []),
    ])].filter(id=>!afterUnmappedTaskId || id>afterUnmappedTaskId).sort();
    let lastCompletedUnmappedId = afterUnmappedTaskId;
    if (!calendarInventory && unmappedCandidates.length && typeof clients.calendar.listDelta === "function") {
      // A retry-only continuation may not have appeared in the active task
      // snapshot used above. Fetch once only if that exact candidate now needs
      // discovery, then reuse the result for every remaining candidate.
      calendarInventory = (await clients.calendar.listDelta()).items;
    }
    for (let index = 0; index < unmappedCandidates.length; index += 1) {
      const taskId = unmappedCandidates[index], task = taskById.get(taskId);
      let outcome: ReconcileOutcome;
      try {
        const freshMappings = taskId === retryTaskId ? mappings.filter(mapping => mapping.taskId === taskId) : [];
        outcome = await (freshMappings.length
          ? this.reconcileMappedIdentity(profile, freshMappings, task, clients)
          : this.reconcileUnmappedTask(profile, task!, clients, calendarInventory))
          .catch((error: unknown) => this.handleCandidateError(profile, error, { stage: "unmapped", taskId }));
      } catch (error) {
        if (!isMutationBudgetExhausted(error)) throw error;
        return finishChunk({ sequence: nextSequence, phase: "unmapped", afterTaskId: lastCompletedUnmappedId, retryTaskId: taskId }, true, error.requested > error.limit);
      }
      counts[outcome] += 1;
      if (isResolvedConflictOutcome(outcome)) {
        const resolve = (this.state as StateRepository & { resolveConflictAudits?: StateRepository["resolveConflictAudits"] }).resolveConflictAudits;
        await resolve?.call(this.state, profile, { taskId });
      }
      processedCandidates += 1;
      lastCompletedUnmappedId = taskId;

      if (processedCandidates >= maxCandidates && index < unmappedCandidates.length - 1) {
        return finishChunk({ sequence: nextSequence, phase: "unmapped", afterTaskId: taskId });
      }
    }

    await this.state.audit(profile, "todoist_snapshot_reconcile_completed", {
      taskCount: tasks.length,
      mappingCount: mappings.length,
      processedCandidates,
      continuationSequence: continuation?.sequence || 0,
      counts,
      recurrence,
    });
    await this.retireVerifiedDeletedCases(profile, clients);
    await this.retireVerifiedDeletedCases(profile, clients, true);
    return { processedCandidates, counts, recurrence };
  }
}
