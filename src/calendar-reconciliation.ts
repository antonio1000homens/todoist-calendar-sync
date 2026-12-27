import { profiles } from "./config.js";
import {calendarReplaySourceIds} from "./calendar-provenance.js";
import { otherProfileCalendarOrganizer } from "./calendar-profile-ownership.js";
import { attachProjectCommentReference, buildProjectMappingIndex, deleteExactTaskProjectMappingComments } from "./mapping-comments.js";
import { MutationBudgetExhaustedError } from "./mutation-budget.js";
import {
  createBudgetedClientFactory,
  defaultProviderClientFactory,
  isMutationBudgetExhausted,
  ReconciliationMutationBudget,
  type ProviderClientFactory,
} from "./mutation-budget.js";
import { StateRepository } from "./repository.js";
import {
  calendarOwnedRecurringTaskPayload,
  calendarOwnedRecurringTaskReadback,
  matchesCalendarOwnedRecurringRule,
  matchesCalendarOwnedRecurringRuleAtOccurrence,
  matchesCalendarOwnedFiniteWeeklyCadenceAtOccurrence,
  verifiedCalendarOwnedRecurrence,
  finiteCalendarRuleCandidate,
  nativeCalendarRecurrenceCandidate,
  resolveCalendarTimeZone,
} from "./calendar-owned-todoist-recurrence.js";
import { normalizedDescription, normalizedText } from "./security.js";
import { hasLegacyRawMetadata, mirroredMetadataMatches, providerRecurrenceChanges, providerSyncBaseline } from "./provider-sync-baseline.js";
import { calendarFiniteSplitContinuationRepairAuthority, calendarRecurrenceRepairAuthority } from "./recurrence-repair-authority.js";
import { ProviderMappingInventoryError, ReconciliationItemError, VerifiedDeletionCleanupError, reconciliationFailureDetails } from "./reconciliation-diagnostics.js";
import { logEvent } from "./observability.js";
import { shouldRetryOrQuarantineProviderRead } from "./sqs-failure-policy.js";
import { calendarEventHasElapsed, calendarOwnedMetadataResolution, canonicalStateMismatchCategories, hasCanonicalState, startsMatch, ignorableElapsedStandaloneCalendarEvent, selectCalendarRecurrenceInstance, selectMappedOutstandingOccurrence, recurringTaskIdentityCandidates, Synchronizer, toTodoistTask } from "./sync.js";
import { calendarRecurrenceMatchesTodoist } from "./todoist-recurrence.js";
import type { CalendarEvent, Mapping, Profile, ReconciliationContinuation, TodoistTask } from "./types.js";

const MAX_PROVIDER_MUTATIONS = 10;
const DEFAULT_CALENDAR_RECOVERY_CANDIDATE_LIMIT = 20;

function calendarOnlyCanonicalEdit(
  categories: string[], baseline: Mapping["syncBaseline"], observed: ReturnType<typeof providerSyncBaseline>,
): boolean {
  if (!categories.length || !baseline || baseline.version !== 2) return false;
  const calendarChanged = (calendarKey: keyof typeof observed.calendar, todoistKey: keyof typeof observed.todoist) =>
    observed.calendar[calendarKey] !== baseline.calendar[calendarKey]
      && observed.todoist[todoistKey] === baseline.todoist[todoistKey];
  return categories.every(category => {
    if (category === "title_mismatch") return calendarChanged("summary", "content");
    if (category === "description_mismatch") return calendarChanged("description", "description");
    if (category === "start_mismatch" || category === "recurrence_anchor_mismatch") {
      return calendarChanged("start", "due");
    }
    if (category === "recurrence_mismatch") return calendarChanged("recurrence", "recurrence");
    return false;
  });
}

function sameBaselineEvidence(left: ReturnType<typeof providerSyncBaseline>, right: ReturnType<typeof providerSyncBaseline>): boolean {
  return JSON.stringify({ todoist: left.todoist, calendar: left.calendar })
    === JSON.stringify({ todoist: right.todoist, calendar: right.calendar });
}

function boundedRecurrenceWindow(anchor: string | undefined, nowMs: number): { start: string; end: string } | undefined {
  const anchorMs = anchor ? Date.parse(anchor) : Number.NaN;
  const pivot = Number.isFinite(anchorMs) ? anchorMs : nowMs;
  if (!Number.isFinite(pivot) || !Number.isFinite(nowMs)) return undefined;
  const start = new Date(pivot - 24 * 60 * 60_000);
  const end = new Date(Math.max(pivot, nowMs) + 3 * 366 * 24 * 60 * 60_000);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime())) return undefined;
  return { start: start.toISOString(), end: end.toISOString() };
}

export interface CalendarRecoverySummary {
  scanned: number;
  skipped: number;
  imported: number;
  rebound: number;
  conflicts: number;
  blocked: number;
  providerMutations: number;
  mutationCapReached: boolean;
  circuitBlocked?: boolean;
  budgetCannotFit?: boolean;
  continuation?: ReconciliationContinuation;
}

function candidateLimit(): number {
  const configured = Number(process.env.TODOIST_CALENDAR_SYNC_RECONCILIATION_CANDIDATE_LIMIT);
  return Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_CALENDAR_RECOVERY_CANDIDATE_LIMIT;
}

function taskComment(event: CalendarEvent): string {
  return `todoist-calendar-sync\ncalendarEventId=${event.id}\ncalendarUrl=${event.htmlLink || ""}`;
}

function todoistTaskMatchesCalendarRecurrence(master: CalendarEvent, task: TodoistTask): boolean {
  return calendarRecurrenceMatchesTodoist(master, task);
}


function originalStart(event: CalendarEvent): string | undefined {
  return event.originalStartTime?.dateTime
    || event.originalStartTime?.date
    || event.start?.dateTime
    || event.start?.date;
}

async function completedProjection(
  state: StateRepository,
  profile: Profile,
  eventId: string,
) {
  const completionState = state as unknown as Partial<Pick<StateRepository, "getCompletedCalendarProjectionByEvent">>;
  return completionState.getCompletedCalendarProjectionByEvent?.(profile, eventId);
}

/**
 * Snapshot-style Calendar recovery independent of the incremental sync token.
 * listDelta(undefined) is used only as a read-only full listing here; its
 * nextSyncToken is deliberately ignored so recovery can never advance the
 * incremental cursor.
 *
 * Candidate processing is bounded independently from the provider mutation
 * budget. A mostly-no-op Calendar with many events can otherwise issue many
 * DynamoDB ownership/mapping reads in one tight loop even with Lambda
 * concurrency fixed at one.
 */
export async function reconcileUnmappedCalendar(
  profile: Profile,
  state = new StateRepository(),
  clientFactory: ProviderClientFactory = defaultProviderClientFactory,
  mutationBudget = new ReconciliationMutationBudget(MAX_PROVIDER_MUTATIONS),
  continuation?: ReconciliationContinuation,
  maxCandidates = candidateLimit(),
): Promise<CalendarRecoverySummary> {
  if (continuation && continuation.phase !== "calendar") {
    throw new Error(`Calendar recovery cannot resume continuation phase ${continuation.phase}`);
  }
  if (!Number.isInteger(maxCandidates) || maxCandidates < 1) {
    throw new Error("Calendar recovery candidate limit must be a positive integer");
  }

  const startMutationCount = mutationBudget.used;
  const summary: CalendarRecoverySummary = {
    scanned: 0,
    skipped: 0,
    imported: 0,
    rebound: 0,
    conflicts: 0,
    blocked: 0,
    providerMutations: 0,
    mutationCapReached: mutationBudget.exhausted,
  };

  const finishSummary = (): CalendarRecoverySummary => {
    summary.providerMutations = mutationBudget.used - startMutationCount;
    // Preserve a cap detected by a rejected worst-case reservation. In that
    // case used may still be below limit even though continuing is unsafe.
    summary.mutationCapReached = summary.mutationCapReached || mutationBudget.exhausted;
    return summary;
  };

  if (!await state.mutationAllowed(profile)) {
    summary.blocked += 1;
    summary.circuitBlocked = true;
    finishSummary();
    await state.audit(profile, "calendar_snapshot_reconcile_circuit_open", { summary });
    return summary;
  }

  if (mutationBudget.exhausted) {
    finishSummary();
    await state.audit(profile, "calendar_snapshot_reconcile_mutation_budget_exhausted", {
      reason: "mutation_budget_exhausted", summary, mutationBudget: mutationBudget.snapshot(),
    });
    return summary;
  }

  const profileClients = createBudgetedClientFactory(mutationBudget, clientFactory);
  const pair = await profileClients(profile);
  // Cross-profile ownership checks must use the credentials and project from
  // each profile's own provider pair. Reusing the active profile pair turns
  // an unrelated project 404 into either false absence or false failure.
  const mappingSync = new Synchronizer(state, undefined, async candidateProfile => profileClients(candidateProfile));
  const tasks = await pair.todoist.listTasks();
  const snapshot = await pair.calendar.listDelta();
  const eventsById = new Map(snapshot.items.map((event) => [event.id, event]));
  // Snapshot recovery can import an unmapped Calendar event after confirmed
  // erasure deliberately removed its DynamoDB mapping. Read the bounded
  const now = Date.now();
  let calendarTimeZone: string | undefined;
  if (snapshot.items.some((event) => event.end?.date && !event.end.dateTime) && pair.calendar.getTimeZone) {
    try { calendarTimeZone = await pair.calendar.getTimeZone(); }
    catch { /* Per-item recurrence handling retries and records an actionable diagnostic. */ }
  }
  const reservedTaskIds = new Set<string>();

  const canMutate = async (eventId?:string, taskId?:string): Promise<boolean> => {
    if (!await state.mutationAllowed(profile)) {
      summary.blocked += 1;
      summary.circuitBlocked = true;
      await state.audit(profile,"calendar_snapshot_reconcile_mutation_gate_blocked",{
        eventId,taskId,reason:"mutation_gate_closed",
      });
      return false;
    }
    return true;
  };
  const controlsBlockRecovery = async (eventIds: string[], taskId?: string): Promise<boolean> => {
    for (const eventId of eventIds) if (await state.syncBlocked(profile,{eventId,taskId}, true)) {
      summary.blocked += 1;
      await state.audit(profile,"calendar_snapshot_sync_control_blocked",{eventId,taskId});
      return true;
    }
    return false;
  };
  const rollbackCreatedTask = async (event: CalendarEvent, task: TodoistTask, fallback: Mapping, stage: string): Promise<void> => {
    try {
      if (!await canMutate(event.id,task.id)) throw new Error("Mutation circuit is open; task rollback is deferred");
      await pair.todoist.deleteTask(task.id);
      await state.recordMutation(profile);
    } catch (error) {
      // Keep a durable association when cleanup itself is unavailable so a
      // later sync or operator review can find the object instead of losing it.
      await mappingSync.persistProviderMapping(fallback, pair.todoist);
      await state.audit(profile,"calendar_snapshot_import_cleanup_deferred",{eventId:event.id,taskId:task.id,stage,error:error instanceof Error?error.message:String(error)});
    }
  };

  const completionBlocksRecovery = async (eventId: string, recheckedBeforeMutation = false): Promise<boolean> => {
    const completed = await completedProjection(state, profile, eventId);
    if (!completed) return false;
    summary.skipped += 1;
    await state.audit(profile, "calendar_snapshot_completed_projection_ignored", {
      eventId,
      taskId: completed.taskId,
      completedAt: completed.completedAt,
      ...(recheckedBeforeMutation ? { recheckedBeforeMutation: true } : {}),
    });
    return true;
  };

  const eligibleUniqueTask = async (matches: TodoistTask[], eventIds: string[]): Promise<{
    task?: TodoistTask;
    ambiguous: boolean;
    blocked?: boolean;
    candidateTaskIds: string[];
    eligibleCandidateTaskIds: string[];
    mappedCandidateTaskIds: string[];
    reservedCandidateTaskIds: string[];
  }> => {
    const eligible: TodoistTask[] = [];
    const mapped: string[] = [];
    const reserved: string[] = [];
    let ownershipConflict = false;
    for (const candidate of matches) {
      if (await controlsBlockRecovery(eventIds,candidate.id)) return {
        ambiguous: false,
        blocked: true,
        candidateTaskIds: matches.map((task) => task.id).sort(),
        eligibleCandidateTaskIds: [],
        mappedCandidateTaskIds: [],
        reservedCandidateTaskIds: [],
      };
      const isReserved = reservedTaskIds.has(candidate.id);
      const existing = await mappingSync.providerMappingByTaskAnyProfile(candidate.id);
      if (isReserved) reserved.push(candidate.id);
      if (existing) mapped.push(candidate.id);
      if (isReserved || existing) {
        ownershipConflict = true;
        continue;
      }
      eligible.push(candidate);
    }
    return {
      task: eligible.length === 1 && !ownershipConflict ? eligible[0] : undefined,
      ambiguous: eligible.length > 1 || ownershipConflict,
      candidateTaskIds: matches.map((task) => task.id).sort(),
      eligibleCandidateTaskIds: eligible.map((task) => task.id).sort(),
      mappedCandidateTaskIds: mapped.sort(),
      reservedCandidateTaskIds: reserved.sort(),
    };
  };

  type SharedTaskMatch = {
    task?: TodoistTask;
    ambiguous: boolean;
    blocked?: boolean;
    missingProviderTask?: boolean;
    inactiveProviderTask?: boolean;
    foreignProviderTask?: boolean;
    candidateTaskIds: string[];
    eligibleCandidateTaskIds: string[];
    mappedCandidateTaskIds: string[];
    reservedCandidateTaskIds: string[];
  };
  const findSharedTask = async (eventIds: string[]): Promise<SharedTaskMatch> => {
    const sharedTaskIds = [...new Set(eventIds.flatMap((id) => {
      const event = eventsById.get(id);
      const taskId = event?.extendedProperties?.shared?.taskId;
      return taskId ? [taskId] : [];
    }))];
    if (sharedTaskIds.length !== 1) return {
      task: undefined, ambiguous: sharedTaskIds.length > 1,
      candidateTaskIds: sharedTaskIds.sort(), eligibleCandidateTaskIds: [],
      mappedCandidateTaskIds: [], reservedCandidateTaskIds: [],
    };
    const taskId = sharedTaskIds[0];
    let current: TodoistTask;
    try {
      current = await pair.todoist.getTask(taskId);
    } catch (error) {
      const status = Number((error as { status?: number }).status);
      if (status === 404 || status === 410) return {
        // GET /tasks/{id} is active-only. A missing result cannot distinguish
        // a deleted task from completed history after its retention markers
        // expire, so preserve the correlated Calendar resource for review.
        task: undefined, ambiguous: false, missingProviderTask: true,
        candidateTaskIds: [taskId], eligibleCandidateTaskIds: [],
        mappedCandidateTaskIds: [], reservedCandidateTaskIds: [],
      };
      throw error;
    }
    if (current.is_deleted || current.is_completed || current.completed_at) return {
      task: undefined, ambiguous: false, inactiveProviderTask: true,
      candidateTaskIds: [taskId], eligibleCandidateTaskIds: [],
      mappedCandidateTaskIds: [], reservedCandidateTaskIds: [],
    };
    if (current.project_id !== profiles[profile].todoistProjectId) return {
      task: undefined, ambiguous: false, foreignProviderTask: true,
      candidateTaskIds: [taskId], eligibleCandidateTaskIds: [],
      mappedCandidateTaskIds: [], reservedCandidateTaskIds: [],
    };
    const listedIndex = tasks.findIndex((task) => task.id === taskId);
    if (listedIndex >= 0) tasks[listedIndex] = current;
    else tasks.push(current);
    return eligibleUniqueTask([current], eventIds);
  };

  const findPotentialCollision = async (
    event: CalendarEvent,
    eventIds = [event.id],
    compatible: (task: TodoistTask) => boolean = task => hasCanonicalState(event, task),
  ) => {
    // Recover a missing provider link only when all portable fields, including
    // recurrence, match exactly and ownership checks leave one eligible task.
    const candidates = tasks.filter(compatible);
    if (!candidates.length) return {
      task: undefined, ambiguous: false, candidateTaskIds: [],
      eligibleCandidateTaskIds: [], mappedCandidateTaskIds: [], reservedCandidateTaskIds: [],
    };
    return eligibleUniqueTask(candidates, eventIds);
  };

  const createOrBindStandalone = async (event: CalendarEvent): Promise<void> => {
    if (await controlsBlockRecovery([event.id])) return;
    if (await completionBlocksRecovery(event.id)) return;
    if (await mappingSync.providerMappingByEvent(profile, event.id, pair.todoist)) {
      summary.skipped += 1;
      return;
    }
    const originProfile = otherProfileCalendarOrganizer(profile, event);
    if (originProfile) {
      summary.skipped += 1;
      await state.audit(profile, "calendar_cross_profile_copy_ignored", {
        eventId: event.id, fromProfile: profile, toProfile: originProfile,
      });
      return;
    }
    const match = await findSharedTask([event.id]);
    const collision = match.candidateTaskIds.length ? match : await findPotentialCollision(event);
    if (!match.candidateTaskIds.length) Object.assign(match, collision);
    if (match.blocked) return;
    if ("missingProviderTask" in match && match.missingProviderTask) {
      summary.skipped += 1;
      await state.audit(profile, "calendar_snapshot_correlated_task_missing_deferred", {
        eventId: event.id, taskId: match.candidateTaskIds[0],
        reason: "active_only_task_read_is_ambiguous",
      });
      return;
    }
    if (("inactiveProviderTask" in match && match.inactiveProviderTask)
      || ("foreignProviderTask" in match && match.foreignProviderTask)) {
      summary.skipped += 1;
      await state.audit(profile, "calendar_snapshot_inactive_or_foreign_task_ignored", {
        eventId: event.id, taskId: match.candidateTaskIds[0],
        inactive: "inactiveProviderTask" in match && Boolean(match.inactiveProviderTask),
      });
      return;
    }
    if (match.ambiguous) {
      const explicitOwnerConflict = match.eligibleCandidateTaskIds.length === 0
        && match.mappedCandidateTaskIds.length > 0;
      if (explicitOwnerConflict) summary.conflicts += 1;
      else summary.skipped += 1;
      await state.audit(profile, explicitOwnerConflict
        ? "calendar_snapshot_unmapped_owner_conflict" : "calendar_snapshot_unmapped_ambiguous", {
        eventId: event.id,
        candidateTaskIds: match.candidateTaskIds,
        eligibleCandidateTaskIds: match.eligibleCandidateTaskIds,
        mappedCandidateTaskIds: match.mappedCandidateTaskIds,
        reservedCandidateTaskIds: match.reservedCandidateTaskIds,
      });
      return;
    }

    let task = match.task;
    let created = false;
    if (!task) {
      if (await controlsBlockRecovery([event.id])) return;
      if (!await canMutate(event.id)) return;
      if (await completionBlocksRecovery(event.id, true)) return;
      if (await controlsBlockRecovery([event.id])) return;
      task = await pair.todoist.upsertTask(toTodoistTask(event), undefined, calendarReplaySourceIds(event));
      tasks.push(task);
      await state.recordMutation(profile);
      created = true;
    }
    reservedTaskIds.add(task.id);
    if (await controlsBlockRecovery([event.id],task.id)) {
      if (created) await rollbackCreatedTask(event,task,{profile,eventId:event.id,taskId:task.id,projectId:task.project_id,updatedAt:new Date().toISOString()},"after_task_create");
      return;
    }

    const projectId = task.project_id || profiles[profile].todoistProjectId;
    const draftMapping: Mapping = {
      profile,
      eventId: event.id,
      taskId: task.id,
      projectId,
      updatedAt: new Date().toISOString(),
    };
    let mapping = draftMapping;
    if (await canMutate(event.id,task.id)) {
      if (await completionBlocksRecovery(event.id, true)) return;
      const existingComment = await pair.todoist.findComment(task.id, event.id);
      if (await controlsBlockRecovery([event.id],task.id)) {
        if (created) await rollbackCreatedTask(event,task,draftMapping,"before_comment_write");
        return;
      }
      const comment = await pair.todoist.upsertComment(task.id, taskComment(event), existingComment?.id, draftMapping);
      const referenceMapping = existingComment?.id ? { ...draftMapping, commentId: existingComment.id } : draftMapping;
      mapping = attachProjectCommentReference(referenceMapping, projectId, comment.id);
      await state.recordMutation(profile);
      if (await controlsBlockRecovery([event.id],task.id)) {
        if (created) await rollbackCreatedTask(event,task,mapping,"after_comment_write");
        else if (!existingComment) {
          try { if (!await canMutate(event.id,task.id)) throw new Error("Mutation circuit is open; comment rollback is deferred"); await pair.todoist.deleteComment(comment.id); await state.recordMutation(profile); }
          catch (error) { await mappingSync.persistProviderMapping(mapping, pair.todoist); await state.audit(profile,"calendar_snapshot_import_cleanup_deferred",{eventId:event.id,taskId:task.id,commentId:comment.id,stage:"after_comment_write",error:error instanceof Error?error.message:String(error)}); }
        } else await mappingSync.persistProviderMapping(mapping, pair.todoist);
        return;
      }
    }

    if (await controlsBlockRecovery([event.id],task.id)) {
      if (created) await rollbackCreatedTask(event,task,mapping,"before_mapping_write");
      return;
    }
    await mappingSync.persistProviderMapping(mapping, pair.todoist);
    if (created) summary.imported += 1;
    else summary.rebound += 1;
    const action = created ? "calendar_snapshot_imported_task" : "calendar_snapshot_rebound_mapping";
    await state.audit(profile, action, {
      eventId: event.id,
      taskId: task.id,
      projectCommentId: mapping.projectCommentId,
    });
  };

  // A missing mirror is not grounds to delete a Calendar-native series.
  // Retire only the exact stale identity. Creation is intentionally deferred
  // to a fresh snapshot, which re-runs the ordinary duplicate/ownership checks.
  const retireMissingRecurringLink = async (
    master: CalendarEvent, active: CalendarEvent, seriesId: string, links: Array<Mapping | undefined>,
  ): Promise<boolean> => {
    const sharedIds = (event: CalendarEvent) => [event.extendedProperties?.shared?.taskId,
      event.extendedProperties?.shared?.syncTaskId].filter((id): id is string => Boolean(id));
    const observedIds = [...new Set([...sharedIds(master), ...sharedIds(active)])];
    // Unmapped normal series are not stale-link cleanup candidates.
    if (!observedIds.length) return false;
    const decline = async (reason: string, detail: Record<string, unknown> = {}): Promise<false> => {
      await state.audit(profile, "calendar_snapshot_stale_recurring_link_cleanup_declined", {
        seriesId, masterEventId: master.id, eventId: active.id,
        candidateTaskIds: observedIds, reason, ...detail,
      });
      return false;
    };
    if (observedIds.length !== 1) return decline("multiple_calendar_task_ids");
    const taskId = observedIds[0], projectId = profiles[profile].todoistProjectId;
    const eventIds = [master.id, active.id];
    // Never recreate a Todoist-originated projection, split history, completed
    // active occurrence, or a series with another plausible live counterpart.
    const belongs = (mapping: Mapping) => mapping.profile === profile && mapping.taskId === taskId
      && (!mapping.projectId || mapping.projectId === projectId)
      && (!mapping.calendarId || mapping.calendarId === profiles[profile].calendarId)
      && (!mapping.seriesId || mapping.seriesId === seriesId)
      && mapping.seriesId !== taskId
      && (!mapping.masterEventId || mapping.masterEventId === master.id)
      && [master.id, active.id].includes(mapping.eventId)
      && (!mapping.activeInstanceId || mapping.activeInstanceId === active.id);
    // Derive the decision and its diagnostics from the same predicates, so
    // adding an explanation cannot accidentally relax a cleanup safeguard.
    // Only allowlisted correlation fields are reported; never dump the event
    // or arbitrary extended properties into CloudWatch.
    const sharedIdentityMismatches = (event: CalendarEvent) => {
      const props = event.extendedProperties?.shared || {};
      const mismatches: Array<{ property: string; observed: string; expected: string }> = [];
      const check = (property: string, observed: string | undefined, expected: string) => {
        if (observed && observed !== expected) mismatches.push({ property, observed, expected });
      };
      check("taskId", props.taskId, taskId);
      check("syncTaskId", props.syncTaskId, taskId);
      check("syncProfile", props.syncProfile, profile);
      check("syncCalendarId", props.syncCalendarId, profiles[profile].calendarId);
      check("syncMasterEventId", props.syncMasterEventId, master.id);
      check("syncSeriesId", props.syncSeriesId, seriesId);
      // Legacy owner metadata alone does not establish Todoist origin. The
      // identity/history checks still apply; unlink removes obsolete sync tags.
      for (const property of ["syncHistoryOnly", "syncHistoryTaskId", "syncHistoryMasterId", "syncHistorySuccessorId"]) {
        const observed = props[property];
        if (observed) mismatches.push({ property, observed, expected: "absent or empty" });
      }
      return mismatches;
    };
    const isSafe = (event: CalendarEvent) => sharedIdentityMismatches(event).length === 0;
    // A healthy linked task is not a cleanup candidate. Do not emit a
    // diagnostic for every normal recurring task in every snapshot.
    if (tasks.some(task => task.id === taskId)) return false;
    const invalidLinks = links.filter((link): link is Mapping => Boolean(link && !belongs(link)));
    if (invalidLinks.length) return decline("mapping_identity_or_occurrence_mismatch", {
      mappings: invalidLinks.map(link => ({
        profile: link.profile, taskId: link.taskId, eventId: link.eventId,
        seriesId: link.seriesId, masterEventId: link.masterEventId,
        activeInstanceId: link.activeInstanceId,
      })),
    });
    const masterMismatches = sharedIdentityMismatches(master);
    if (masterMismatches.length) return decline("master_shared_identity_mismatch", { sharedPropertyMismatches: masterMismatches });
    const activeMismatches = sharedIdentityMismatches(active);
    if (activeMismatches.length) return decline("active_shared_identity_mismatch", { sharedPropertyMismatches: activeMismatches });
    if (tasks.some(task => normalizedText(task.content).toLocaleLowerCase() === normalizedText(active.summary).toLocaleLowerCase()
      && startsMatch(active, task))) return decline("competing_live_task");
    if (!pair.calendar.getEvent || !pair.calendar.updateSharedEventPropertiesIfUnchanged
      || (!state.purgeDeletedPairWithOutcome && !state.purgeDeletedPair) || !pair.todoist.listProjectComments) return decline("required_cleanup_operation_unavailable");
    const missing = async (todoist: typeof pair.todoist): Promise<boolean> => {
      try { await todoist.getTask(taskId); return false; }
      catch (error) { if (Number((error as {status?:number}).status) === 404) return true; throw error; }
    };
    if (!await missing(pair.todoist)) return decline("task_still_exists");
    for (const other of Object.keys(profiles) as Profile[]) {
      if (other === profile) continue;
      const otherPair = await clientFactory(other);
      if (!await missing(otherPair.todoist)) return decline("task_exists_in_other_profile", { otherProfile: other });
      const index = buildProjectMappingIndex(await otherPair.todoist.listProjectComments(profiles[other].todoistProjectId,true));
      if (index.byTaskId.has(taskId)) return decline("cross_profile_project_mapping", { otherProfile: other });
    }
    if (await controlsBlockRecovery(eventIds,taskId)) return true;
    if (!await canMutate(master.id,taskId)) return true;
    if (await completionBlocksRecovery(active.id,true)) return true;
    const comments = await pair.todoist.listProjectComments(projectId,true);
    const index = buildProjectMappingIndex(comments);
    const candidates = index.parsed.filter(entry => entry.payload.taskId === taskId
      || eventIds.includes(entry.payload.eventId) || entry.payload.masterEventId === master.id
      || entry.payload.seriesId === seriesId);
    const malformed = index.malformed.filter(entry => [taskId,...eventIds,seriesId].some(id => entry.comment.content?.includes(id)));
    if (malformed.length) return decline("malformed_project_mapping_comment", { commentIds: malformed.map(entry => entry.comment.id) });
    const conflicting = candidates.filter(entry => !belongs(entry.payload as Mapping));
    if (conflicting.length) return decline("project_mapping_identity_or_occurrence_mismatch", {
      commentIds: conflicting.map(entry => entry.comment.id),
      mappings: conflicting.map(({ payload }) => ({
        taskId: payload.taskId, eventId: payload.eventId, masterEventId: payload.masterEventId,
        seriesId: payload.seriesId, activeInstanceId: payload.activeInstanceId,
      })),
    });
    const liveMaster = await pair.calendar.getEvent(master.id);
    const liveActive = await pair.calendar.getEvent(active.id);
    if (!liveMaster.etag || !liveActive.etag || liveMaster.id !== master.id || liveActive.id !== active.id
      || liveMaster.status !== "confirmed" || liveActive.status !== "confirmed"
      || liveActive.recurringEventId !== master.id
      || liveMaster.etag !== master.etag || liveActive.etag !== active.etag
      || !isSafe(liveMaster) || !isSafe(liveActive)
      || ![liveMaster,liveActive].some(event => sharedIds(event).includes(taskId))) return decline("calendar_readback_identity_or_etag_changed", {
        masterEtagPresent: Boolean(liveMaster.etag), activeEtagPresent: Boolean(liveActive.etag),
        masterEtagMatches: liveMaster.etag === master.etag, activeEtagMatches: liveActive.etag === active.etag,
        masterSafe: isSafe(liveMaster), activeSafe: isSafe(liveActive),
        masterSharedPropertyMismatches: sharedIdentityMismatches(liveMaster),
        activeSharedPropertyMismatches: sharedIdentityMismatches(liveActive),
      });
    // Reserve the whole operation before changing any durable state. Partial
    // failures leave at least one stale provider tag for a subsequent retry.
    const needed = candidates.length + 2;
    if (mutationBudget.remaining < needed)
      throw new MutationBudgetExhaustedError(mutationBudget.limit,mutationBudget.used,
        "calendar","retireMissingRecurringLink",profile,needed);
    if (!await missing(pair.todoist)) return decline("task_reappeared_before_cleanup");
    const cleanupInput = {profile,taskId,eventIds,seriesIds:[seriesId,master.id],
      verifiedLegacyRecurrenceEventId:master.id};
    if (state.purgeDeletedPairWithOutcome) {
      const cleanup = await state.purgeDeletedPairWithOutcome(cleanupInput);
      if (!cleanup.ok) throw new VerifiedDeletionCleanupError(cleanup.outcome);
    } else if (!await state.purgeDeletedPair(cleanupInput)) {
      // Older adapters return only a boolean; do not infer concurrency.
      throw new Error("Stale recurring correlation cleanup was not verified; retry or review");
    }
    await deleteExactTaskProjectMappingComments(pair.todoist,comments,{profile,projectId,taskId,eventIds});
    // Update the active instance first only when its tag is independent of
    // the master. Clearing the master first avoids creating an unnecessary
    // exception merely to remove inherited properties.
    const unlink = async (event: CalendarEvent): Promise<void> => {
      if (!isSafe(event) || event.status !== "confirmed" || !event.etag)
        throw new Error("Calendar recurring identity changed during stale-link cleanup");
      if (!sharedIds(event).includes(taskId)) return;
      const patch: Record<string,null> = {};
      for (const key of Object.keys(event.extendedProperties?.shared || {}))
        if (key === "taskId" || key === "taskUrl" || key === "originalSummary"
          || key.startsWith("sync") || key.startsWith("todoist")) patch[key] = null;
      await pair.calendar.updateSharedEventPropertiesIfUnchanged(event.id,event.etag,patch);
      const readback = await pair.calendar.getEvent(event.id);
      if (readback.id !== event.id || readback.status !== "confirmed"
        || Object.keys(patch).some(key => readback.extendedProperties?.shared?.[key] != null))
        throw new Error("Calendar stale recurring correlation removal did not verify");
      await state.recordMutation(profile);
    };
    await unlink(liveMaster);
    const currentActive = await pair.calendar.getEvent(active.id);
    if (currentActive.id !== active.id || currentActive.recurringEventId !== master.id
      || JSON.stringify(currentActive.start) !== JSON.stringify(liveActive.start)
      || JSON.stringify(currentActive.end) !== JSON.stringify(liveActive.end))
      throw new Error("Calendar active occurrence changed during stale-link cleanup");
    await unlink(currentActive);
    summary.skipped += 1;
    await state.audit(profile,"calendar_snapshot_missing_recurring_link_retired",{
      taskId,masterEventId:master.id,eventId:active.id,seriesId,
      outcome:"calendar_preserved_retry_on_fresh_snapshot",
    });
    return true;
  };

  const createOrBindSeries = async (master: CalendarEvent): Promise<void> => {
    const seriesId = master.iCalUID || master.id;
    if (master.extendedProperties?.shared?.syncHistoryOnly === "true") {
      summary.skipped += 1;
      return;
    }
    if (await controlsBlockRecovery([master.id])) return;
    // Prefer the stable series correlation, then recover an exact standalone
    // mirror when its Calendar event was converted to a recurring master.
    const existingLink = await mappingSync.providerSeriesMapping(profile, seriesId, pair.todoist)
      || await mappingSync.providerMappingByEvent(profile, master.id, pair.todoist);
    const originProfile = otherProfileCalendarOrganizer(profile, master);
    if (originProfile) {
      summary.skipped += 1;
      await state.audit(profile, "calendar_cross_profile_copy_ignored", {
        seriesId, masterEventId: master.id, fromProfile: profile, toProfile: originProfile,
      });
      return;
    }
    const boundedFiniteRule = finiteCalendarRuleCandidate(master);
    // Upgrade an exact legacy one-off mirror in place when the provider rule
    // can now be represented natively. Unsupported schedules remain intact.
    const nativeRecurrence = nativeCalendarRecurrenceCandidate(master);
    const finiteRule = boundedFiniteRule;
    if (!nativeRecurrence && !finiteRule) {
      summary.skipped += 1;
      await state.audit(profile, "calendar_recurrence_todoist_rule_unsupported", {
        seriesId, masterEventId: master.id, existingMirrorPreserved: Boolean(existingLink),
        outcome: "source_left_unchanged", nonBlocking: true,
      });
      return;
    }
    let outstandingTask: TodoistTask | undefined;
    if ((nativeRecurrence || finiteRule) && existingLink) {
      try { outstandingTask = await pair.todoist.getTask(existingLink.taskId); }
      catch (error) {
        if (![404, 410].includes(Number((error as { status?: number }).status))) throw error;
        await state.audit(profile, "calendar_recurrence_mapped_task_unavailable", {
          seriesId, masterEventId: master.id, taskId: existingLink.taskId,
          reason: "exact_correlated_task_missing; stale-link cleanup may proceed",
        });
      }
    }
    const mappedStart = outstandingTask?.due?.datetime || outstandingTask?.due?.date
      || master.start?.dateTime || master.start?.date;
    if (nativeRecurrence && !pair.calendar.listInstancesInWindow) {
      summary.skipped += 1;
      await state.audit(profile, "calendar_recurrence_todoist_rule_unsupported", {
        seriesId, masterEventId: master.id, reason: "bounded_instance_inventory_unavailable",
        outcome: "source_left_unchanged", nonBlocking: true, todoistProjectionCreated: false,
      });
      return;
    }
    const window = boundedRecurrenceWindow(mappedStart, now);
    if (!window) {
      summary.skipped += 1;
      await state.audit(profile, "calendar_recurrence_todoist_rule_unsupported", {
        seriesId, masterEventId: master.id, reason: "invalid_bounded_window",
        outcome: "source_left_unchanged", nonBlocking: true, todoistProjectionCreated: false,
      });
      return;
    }
    const instances = finiteRule
      ? await pair.calendar.listInstances(master.id)
      : await pair.calendar.listInstancesInWindow!(master.id, window.start, window.end);
    const hasAllDayInstances = instances.some((instance) => instance.end?.date && !instance.end.dateTime);
    let seriesTimeZone = master.start?.timeZone || calendarTimeZone;
    if (boundedFiniteRule || nativeRecurrence || hasAllDayInstances) {
      try { seriesTimeZone = await resolveCalendarTimeZone(master, pair.calendar.getTimeZone?.bind(pair.calendar)); }
      catch (error) {
        if (shouldRetryOrQuarantineProviderRead(error)) throw error;
        seriesTimeZone = undefined;
      }
      if (!seriesTimeZone) {
        summary.skipped += 1;
        await state.audit(profile, "calendar_recurrence_todoist_rule_unsupported", {
          seriesId, masterEventId: master.id, reason: "calendar_timezone_unverified",
          outcome: "source_left_unchanged", nonBlocking: true, todoistProjectionCreated: false,
        });
        return;
      }
    }
    let active = selectCalendarRecurrenceInstance(instances, undefined, now, seriesTimeZone);
    let preservedOverdue = false;
    if ((nativeRecurrence || finiteRule) && existingLink && outstandingTask) {
      const exact = selectMappedOutstandingOccurrence(instances, outstandingTask, existingLink, master, profile);
      if (exact) {
        active = exact;
        preservedOverdue = calendarEventHasElapsed(exact, now, seriesTimeZone);
      }
    }
    if (!active || active.status === "cancelled" || (!preservedOverdue && calendarEventHasElapsed(active, now, seriesTimeZone))) {
      summary.skipped += 1;
      return;
    }
    const activeOriginal = active.originalStartTime?.dateTime || active.originalStartTime?.date;
    const activeEffective = active.start?.dateTime || active.start?.date;
    const activeMoved = Boolean(activeOriginal && activeEffective && (activeOriginal.includes("T") || activeEffective.includes("T")
      ? !Number.isFinite(Date.parse(activeOriginal)) || !Number.isFinite(Date.parse(activeEffective))
        || Date.parse(activeOriginal) !== Date.parse(activeEffective)
      : activeOriginal !== activeEffective));
    if (finiteRule && activeMoved) {
      summary.skipped += 1;
      await state.audit(profile, "calendar_recurrence_todoist_rule_unsupported", {
        seriesId, masterEventId: master.id, eventId: active.id,
        reason: "active_moved_occurrence_cannot_anchor_finite_todoist_projection",
        outcome: "source_left_unchanged", nonBlocking: true, todoistProjectionCreated: false,
        calendarUpdatedAt: active.updated || master.updated,
        calendarEtag: active.etag || master.etag,
      });
      return;
    }
    eventsById.set(active.id, active);
    if (await controlsBlockRecovery([master.id,active.id])) return;
    const existingMapping = await mappingSync.providerMappingByEvent(profile, active.id, pair.todoist)
      || await mappingSync.providerMappingByEvent(profile, master.id, pair.todoist);
    if (await completionBlocksRecovery(active.id)) return;

    const recurrence = (finiteRule || nativeRecurrence) && seriesTimeZone
      ? await verifiedCalendarOwnedRecurrence(master, instances, seriesTimeZone,
        pair.calendar.listExplicitSeriesExceptions?.bind(pair.calendar))
      : undefined;
    if (!recurrence) {
      await state.audit(profile, "calendar_recurrence_todoist_rule_unsupported", {
        seriesId, masterEventId: master.id,
        existingMirrorPreserved: Boolean(existingLink),
        reason: finiteRule
          ? "finite_rule_or_instance_inventory_not_representable" : nativeRecurrence ? "native_rule_or_complete_exception_inventory_not_representable" : "rrule_outside_supported_native_subset",
        outcome: "source_left_unchanged", nonBlocking: true, todoistProjectionCreated: false,
      });
      // A Calendar series without a proven equivalent Todoist rule must remain
      // untouched. Creating a standalone task here would flatten the series.
      summary.skipped += 1;
      return;
    }
    if (finiteRule || nativeRecurrence || hasAllDayInstances) {
      let todoistTimeZone: string;
      try { todoistTimeZone = await pair.todoist.getTimeZone(); }
      catch (error) {
        if (shouldRetryOrQuarantineProviderRead(error)) throw error;
        summary.skipped += 1;
        await state.audit(profile, "calendar_recurrence_todoist_rule_unsupported", {
          seriesId, masterEventId: master.id, calendarTimeZone: seriesTimeZone,
          reason: "todoist_timezone_unverified", outcome: "source_left_unchanged",
          nonBlocking: true, todoistProjectionCreated: false,
        });
        return;
      }
      if (todoistTimeZone !== seriesTimeZone) {
        summary.skipped += 1;
        await state.audit(profile, "calendar_recurrence_todoist_rule_unsupported", {
          seriesId, masterEventId: master.id, calendarTimeZone: seriesTimeZone, todoistTimeZone,
          reason: "calendar_todoist_timezone_mismatch", outcome: "source_left_unchanged",
          nonBlocking: true, todoistProjectionCreated: false,
        });
        return;
      }
    }

    if (await retireMissingRecurringLink(master,active,seriesId,[existingLink,existingMapping])) return;
    if (existingMapping && !existingLink) {
      summary.skipped += 1;
      return;
    }
    if (existingLink) {
      // Rebind only the exact standalone/master pair. The provider IDs prove
      // identity; an old ownership marker or recurrence row is unnecessary.
      const existingTodoistNativeSeries = Boolean(existingMapping
        && existingMapping.seriesId === existingMapping.taskId);
      const exactMappedPair = Boolean(recurrence && existingMapping
        && existingMapping.profile === profile
        && (!existingMapping.projectId || existingMapping.projectId === profiles[profile].todoistProjectId)
        && (!existingMapping.calendarId || existingMapping.calendarId === profiles[profile].calendarId)
        && existingMapping.taskId === existingLink.taskId
        && [active.id, master.id].includes(existingMapping.eventId)
        && (!existingMapping.masterEventId || existingMapping.masterEventId === master.id)
        && (!existingMapping.seriesId || existingMapping.seriesId === seriesId || existingTodoistNativeSeries)
        && (!existingLink.masterEventId || existingLink.masterEventId === master.id)
        && (!existingLink.seriesId || existingLink.seriesId === seriesId
          || existingLink.seriesId === existingLink.taskId));
      if (!exactMappedPair || !existingMapping) {
        summary.skipped += 1;
        return;
      }
      let currentTask: TodoistTask;
      try { currentTask = await pair.todoist.getTask(existingLink.taskId); }
      catch (error) {
        if (Number((error as { status?: number }).status) === 404) {
          summary.skipped += 1;
          return;
        }
        throw error;
      }
      // A completion or edit may have occurred between selecting the overdue
      // occurrence and re-reading the task. Defer to fresh reconciliation
      // rather than applying Calendar's old due to the changed task.
      if (preservedOverdue && !selectMappedOutstandingOccurrence(instances, currentTask, existingMapping, master, profile)) {
        summary.skipped += 1;
        await state.audit(profile, "calendar_snapshot_outstanding_occurrence_changed", {
          seriesId, masterEventId: master.id, taskId: currentTask.id, eventId: active.id,
        });
        return;
      }
      if (currentTask.due?.is_recurring) {
        // Native recurrence belongs to this exact link, including after
        // Todoist itself advanced its due. Reconcile metadata and persist a
        // durable baseline, not just the recurrence rule.
        const matchesRuleAtActive = startsMatch(active, currentTask)
          && matchesCalendarOwnedRecurringRuleAtOccurrence(currentTask, active, recurrence, seriesTimeZone);
        const finiteBoundaryMismatch = finiteRule && startsMatch(active, currentTask)
          && matchesCalendarOwnedFiniteWeeklyCadenceAtOccurrence(currentTask, active, recurrence, seriesTimeZone);
        let finiteSplitBoundaryRepair = false;
        let finiteSplitPredecessor: CalendarEvent | undefined;
        if (finiteBoundaryMismatch && seriesTimeZone && existingMapping.seriesId === currentTask.id
          && existingMapping.syncBaseline && pair.calendar.listLinkedEventsByTodoistTaskId
          && pair.calendar.listInstancesInWindow && pair.calendar.listExplicitSeriesExceptions
          && master.start?.date && recurrence.endDate) {
          const predecessorId = master.extendedProperties?.shared?.syncHistoryMasterId;
          if (predecessorId) {
            try {
              const futureEnd = new Date(Date.parse(`${recurrence.endDate}T00:00:00Z`) + 8 * 86_400_000).toISOString();
              const [predecessor, mappings, taskOwner, aliases, predecessorFuture, predecessorExceptions] = await Promise.all([
                pair.calendar.getEvent(predecessorId),
                mappingSync.providerMappingsForCalendarIdentity(profile, [predecessorId, master.id, active.id], pair.todoist),
                mappingSync.providerMappingByTaskAnyProfile(currentTask.id),
                pair.calendar.listLinkedEventsByTodoistTaskId(currentTask.id),
                pair.calendar.listInstancesInWindow(predecessorId, `${master.start.date}T00:00:00Z`, futureEnd),
                pair.calendar.listExplicitSeriesExceptions(predecessorId),
              ]);
              finiteSplitPredecessor = predecessor;
              finiteSplitBoundaryRepair = calendarFiniteSplitContinuationRepairAuthority(existingMapping,
                currentTask, master, {
                  profile, calendarId: profiles[profile].calendarId,
                  projectId: profiles[profile].todoistProjectId,
                  predecessor, predecessorFuture, predecessorExceptions, occurrence: active, recurrence, instances,
                  mappings, taskOwner, aliases,
                  timeZone: seriesTimeZone,
                }) === "repair";
            } catch (error) {
              if (shouldRetryOrQuarantineProviderRead(error)) throw error;
            }
          }
        }
        if (!matchesRuleAtActive && !matchesCalendarOwnedRecurringRule(currentTask, recurrence, seriesTimeZone)
          && (!finiteBoundaryMismatch || finiteSplitBoundaryRepair)) {
          const baseline = existingMapping.syncBaseline;
          const observed = providerSyncBaseline(currentTask, active, master);
          const occurrenceIdentity = {
            originalStart: active.originalStartTime?.dateTime || active.originalStartTime?.date,
            activeEffectiveStart: active.start?.dateTime || active.start?.date,
          };
          const recurrenceChanges = providerRecurrenceChanges(currentTask, master, baseline, occurrenceIdentity);
          const authority = calendarRecurrenceRepairAuthority(existingMapping, currentTask, master);
          const competing = recurringTaskIdentityCandidates(active, tasks).filter(id => id !== currentTask.id);
          if (!baseline?.todoist.due || !baseline.todoist.recurrence || !recurrenceChanges
            || authority !== "repair" && !finiteSplitBoundaryRepair
            || observed.todoist.due !== baseline.todoist.due
            || competing.length) {
            summary.conflicts += 1;
            await state.audit(profile, "calendar_snapshot_recurring_identity_conflict", {
              seriesId, masterEventId: master.id, eventId: active.id,
              candidateTaskIds: [...new Set([currentTask.id, ...competing])].sort(),
              reason: competing.length ? "competing_recurring_task"
                : recurrenceChanges?.todoistChanged ? "todoist_recurrence_changed_since_verified_baseline"
                  : "calendar_recurrence_authority_ambiguous",
            });
            return;
          }
          const guardedIds = finiteSplitBoundaryRepair && finiteSplitPredecessor
            ? [finiteSplitPredecessor.id, master.id, active.id] : [master.id, active.id];
          if (await controlsBlockRecovery(guardedIds, currentTask.id)) return;
          if (!await canMutate(master.id, currentTask.id)) return;
          const liveTask = await pair.todoist.getTask(currentTask.id);
          const liveObserved = providerSyncBaseline(liveTask, active, master);
          const liveRecurrenceChanges = providerRecurrenceChanges(liveTask, master, baseline, occurrenceIdentity);
          if (liveTask.updated_at !== currentTask.updated_at
            || liveObserved.todoist.due !== observed.todoist.due
            || !liveRecurrenceChanges || liveRecurrenceChanges.todoistChanged) {
            summary.conflicts += 1;
            await state.audit(profile, "calendar_snapshot_recurring_identity_conflict", {
              seriesId, masterEventId: master.id, eventId: active.id,
              candidateTaskIds: [currentTask.id], reason: "todoist_recurrence_changed_before_guarded_repair",
            });
            return;
          }
          if (finiteSplitBoundaryRepair) {
            const predecessorId = master.extendedProperties?.shared?.syncHistoryMasterId;
            const liveMapping = await mappingSync.providerMappingByTask(profile, currentTask.id, pair.todoist);
            if (!predecessorId || !finiteSplitPredecessor
              || liveMapping?.projectCommentId !== existingMapping.projectCommentId
              || liveMapping?.mappingRevision !== existingMapping.mappingRevision
              || liveMapping?.updatedAt !== existingMapping.updatedAt) {
              summary.conflicts += 1;
              await state.audit(profile, "calendar_snapshot_recurring_identity_conflict", {
                seriesId, masterEventId: master.id, eventId: active.id,
                candidateTaskIds: [currentTask.id], reason: "mapping_revision_changed_before_guarded_repair",
              });
              return;
            }
            const [liveMaster, liveActive, livePredecessor] = await Promise.all([
              pair.calendar.getEvent(master.id), pair.calendar.getEvent(active.id),
              pair.calendar.getEvent(predecessorId),
            ]);
            if (liveMaster.etag !== master.etag || liveMaster.updated !== master.updated
              || JSON.stringify(liveMaster.recurrence) !== JSON.stringify(master.recurrence)
              || liveActive.etag !== active.etag || liveActive.status !== "confirmed"
              || liveActive.recurringEventId !== master.id
              || livePredecessor.etag !== finiteSplitPredecessor.etag) {
              summary.conflicts += 1;
              await state.audit(profile, "calendar_snapshot_recurring_identity_conflict", {
                seriesId, masterEventId: master.id, eventId: active.id,
                candidateTaskIds: [currentTask.id], reason: "provider_version_changed_before_guarded_repair",
              });
              return;
            }
          }
          const recurrencePayload = calendarOwnedRecurringTaskPayload(active, recurrence, seriesTimeZone);
          const priorDueProgress = JSON.stringify({ date: currentTask.due?.date,
            datetime: currentTask.due?.datetime, timezone: currentTask.due?.timezone });
          if (finiteSplitBoundaryRepair) {
            const { date: _payloadDate, datetime: _payloadDatetime, timezone: _payloadTimezone,
              ...ruleDue } = recurrencePayload.due || {};
            recurrencePayload.due = { ...ruleDue,
              ...(currentTask.due?.date ? { date: currentTask.due.date } : {}),
              ...(currentTask.due?.datetime ? { datetime: currentTask.due.datetime } : {}),
              ...(currentTask.due?.timezone ? { timezone: currentTask.due.timezone } : {}),
            };
          }
          const repaired = await pair.todoist.upsertTask(recurrencePayload, currentTask.id);
          await state.recordMutation(profile);
          if (repaired.id !== currentTask.id
            || !calendarOwnedRecurringTaskReadback(repaired, active, recurrence, seriesTimeZone).matches
            || finiteSplitBoundaryRepair && JSON.stringify({ date: repaired.due?.date,
              datetime: repaired.due?.datetime, timezone: repaired.due?.timezone }) !== priorDueProgress) {
            if (!finiteSplitBoundaryRepair) {
              await pair.todoist.upsertTask(currentTask, currentTask.id);
              await state.recordMutation(profile);
            }
            summary.conflicts += 1;
            await state.audit(profile, "calendar_recurrence_todoist_readback_mismatch", {
              seriesId, masterEventId: master.id, eventId: active.id, taskId: currentTask.id,
            });
            return;
          }
          currentTask = repaired;
        } else if (finiteBoundaryMismatch && !finiteSplitBoundaryRepair) {
          await state.audit(profile, "todoist_recurrence_finite_boundary_not_mirrored", {
            taskId: currentTask.id, masterEventId: master.id, existingMirrorPreserved: true,
            outcome: "unsupported", nonBlocking: true,
          });
          summary.skipped += 1;
          return;
        }
        const metadata = calendarOwnedMetadataResolution(existingMapping, master, currentTask);
        if (metadata.conflicts.length || metadata.calendarChanged && !master.etag) {
          summary.conflicts += 1;
          await state.audit(profile, "calendar_owned_metadata_conflict", {
            seriesId, taskId: currentTask.id, masterEventId: master.id,
            fields: metadata.conflicts, reason: master.etag ? "concurrent_edits_or_missing_baseline" : "master_etag_missing",
          });
          return;
        }
        const requiresProviderWrite = metadata.calendarChanged || metadata.todoistChanged;
        if (requiresProviderWrite) {
          if (await controlsBlockRecovery([master.id, active.id], currentTask.id)) return;
          if (!await canMutate(master.id, currentTask.id)) return;
        }
        if (metadata.calendarChanged) {
          const result = await pair.calendar.patchEventMetadataIfUnchanged(master.id, master.etag!, {
            summary: metadata.summary, description: metadata.description,
          });
          await state.recordMutation(profile);
          if (result.id !== master.id || JSON.stringify(result.recurrence) !== JSON.stringify(master.recurrence)
            || normalizedText(result.summary) !== metadata.summary
            || normalizedDescription(result.description) !== metadata.description) {
            summary.conflicts += 1;
            await state.audit(profile, "calendar_owned_metadata_readback_mismatch", { seriesId, taskId: currentTask.id, provider: "calendar" });
            return;
          }
        }
        if (metadata.todoistChanged) {
          if (!await canMutate(master.id,currentTask.id)) return;
          const updated = await pair.todoist.updateTaskMetadata(currentTask.id, {
            content: metadata.summary, description: metadata.description,
          });
          await state.recordMutation(profile);
          if (updated.id !== currentTask.id || normalizedText(updated.content) !== metadata.summary
            || normalizedDescription(updated.description) !== metadata.description
            || JSON.stringify(updated.due) !== JSON.stringify(currentTask.due)) {
            summary.conflicts += 1;
            await state.audit(profile, "calendar_owned_metadata_readback_mismatch", { seriesId, taskId: currentTask.id, provider: "todoist" });
            return;
          }
          currentTask = updated;
        }
        const verifiedTask = await pair.todoist.getTask(currentTask.id);
        const verifiedMaster = await pair.calendar.getEvent(master.id);
        const verifiedActive = await pair.calendar.getEvent(active.id);
        if (verifiedMaster.id !== master.id || verifiedMaster.status !== "confirmed"
          || JSON.stringify(verifiedMaster.recurrence) !== JSON.stringify(master.recurrence)
          || verifiedActive.recurringEventId !== verifiedMaster.id
          || !calendarOwnedRecurringTaskReadback(verifiedTask, verifiedActive, recurrence, seriesTimeZone).matches
          || normalizedText(verifiedTask.content) !== normalizedText(verifiedActive.summary)
          || normalizedDescription(verifiedTask.description) !== normalizedDescription(verifiedActive.description)) {
          summary.conflicts += 1;
          await state.audit(profile, "calendar_recurrence_todoist_readback_mismatch", {
            seriesId, masterEventId: master.id, eventId: active.id, taskId: currentTask.id,
            reason: "provider_changed_before_mapping_commit",
          });
          return;
        }
        const baseline: Mapping = {
          ...existingMapping, syncedTitle: metadata.summary, syncedDescription: metadata.description,
          syncBaseline: providerSyncBaseline(verifiedTask, verifiedActive, verifiedMaster),
          eventId: master.id,
          seriesId: existingTodoistNativeSeries ? existingMapping.seriesId : seriesId,
          masterEventId: master.id,
          updatedAt: new Date().toISOString(),
        };
        if (!mirroredMetadataMatches(existingMapping, metadata.summary, metadata.description)
          || existingMapping.eventId !== master.id
          || existingMapping.seriesId !== baseline.seriesId
          || existingMapping.masterEventId !== master.id
          || requiresProviderWrite || finiteSplitBoundaryRepair) {
          if (await controlsBlockRecovery([master.id, active.id], currentTask.id)) return;
          if (!await canMutate(master.id, currentTask.id)) return;
          await mappingSync.persistProviderMapping(baseline, pair.todoist);
        } else if (hasLegacyRawMetadata(existingMapping)) {
          await mappingSync.migrateLegacyMappingMetadata(existingMapping, pair.todoist);
        }
        summary.skipped += 1;
        return;
      }
      const competing = recurringTaskIdentityCandidates(active, await pair.todoist.listTasks())
        .filter((id) => id !== currentTask.id);
      const mismatchCategories = canonicalStateMismatchCategories(active, currentTask);
      const observed = providerSyncBaseline(currentTask, active, master);
      const calendarEditProven = calendarOnlyCanonicalEdit(
        mismatchCategories, existingMapping.syncBaseline, observed,
      );
      if (competing.length || mismatchCategories.length && !calendarEditProven) {
        summary.conflicts += 1;
        await state.audit(profile, "calendar_snapshot_recurring_identity_conflict", {
          seriesId, masterEventId: master.id, eventId: active.id,
          candidateTaskIds: [...new Set([currentTask.id, ...competing])].sort(),
          mismatchCategories,
          reason: competing.length ? "mapped_task_has_competing_recurring_candidate"
            : "mapped_task_lacks_canonical_calendar_state",
        });
        return;
      }
      if (await controlsBlockRecovery([master.id, active.id], currentTask.id)) return;
      if (!await canMutate(master.id, currentTask.id)) return;
      if (calendarEditProven) {
        const [liveTask, liveMaster, liveActive] = await Promise.all([
          pair.todoist.getTask(currentTask.id), pair.calendar.getEvent(master.id), pair.calendar.getEvent(active.id),
        ]);
        if (liveTask.updated_at !== currentTask.updated_at
          || liveMaster.id !== master.id || liveMaster.etag !== master.etag
          || liveActive.id !== active.id || liveActive.etag !== active.etag
          || liveActive.recurringEventId !== master.id
          || !sameBaselineEvidence(observed, providerSyncBaseline(liveTask, liveActive, liveMaster))) {
          summary.conflicts += 1;
          await state.audit(profile, "calendar_snapshot_recurring_identity_conflict", {
            seriesId, masterEventId: master.id, eventId: active.id,
            candidateTaskIds: [currentTask.id], mismatchCategories,
            reason: "provider_edit_changed_before_calendar_owned_repair",
          });
          return;
        }
      }
      const migrated = await pair.todoist.upsertTask(calendarOwnedRecurringTaskPayload(active, recurrence, seriesTimeZone), currentTask.id);
      await state.recordMutation(profile);
      if (!calendarOwnedRecurringTaskReadback(migrated, active, recurrence, seriesTimeZone).matches) {
        // Do not alter durable Calendar mapping when the provider fails to
        // persist recurrence semantics. Restore the exact prior task payload.
        await pair.todoist.upsertTask(currentTask, currentTask.id);
        await state.recordMutation(profile);
        summary.conflicts += 1;
        await state.audit(profile, "calendar_recurrence_todoist_readback_mismatch", {
          seriesId, masterEventId: master.id, eventId: active.id, taskId: currentTask.id,
        });
        return;
      }
      const migratedMapping: Mapping = {
        ...existingMapping, eventId: master.id, seriesId, masterEventId: master.id,
        syncedTitle: normalizedText(active.summary),
        syncedDescription: normalizedDescription(active.description),
        syncBaseline: providerSyncBaseline(migrated, active, master),
        updatedAt: new Date().toISOString(),
      };
      await mappingSync.persistProviderMapping(migratedMapping, pair.todoist);
      summary.rebound += 1;
      await state.audit(profile, calendarEditProven
        ? "calendar_snapshot_mapped_calendar_edit_converged" : "calendar_snapshot_migrated_native_recurring_task", {
        seriesId, masterEventId: master.id, eventId: active.id, taskId: currentTask.id,
        ...(calendarEditProven ? { mismatchCategories } : {}),
      });
      return;
    }

    const match = await findSharedTask([master.id,active.id]);
    const collision = match.candidateTaskIds.length ? match : await findPotentialCollision(active,[master.id,active.id], task =>
      normalizedText(active.summary).toLocaleLowerCase() === normalizedText(task.content).toLocaleLowerCase()
      && normalizedDescription(active.description) === normalizedDescription(task.description)
      && startsMatch(active, task)
      && (task.due?.is_recurring
        ? todoistTaskMatchesCalendarRecurrence(master, task)
        : matchesCalendarOwnedRecurringRule(task, recurrence, seriesTimeZone)));
    if (!match.candidateTaskIds.length) Object.assign(match, collision);
    if (match.blocked) return;
    if (!match.candidateTaskIds.length) {
      // Similar title/description/date with an incompatible recurrence is not
      // eligible for binding. Keep it as a collision guard so recovery does
      // not create a second series beside a likely counterpart.
      const nearMatches = tasks.filter(task =>
        normalizedText(active.summary).toLocaleLowerCase() === normalizedText(task.content).toLocaleLowerCase()
        && normalizedDescription(active.description) === normalizedDescription(task.description)
        && startsMatch(active, task));
      if (nearMatches.length) {
        const guarded = await eligibleUniqueTask(nearMatches, [master.id, active.id]);
        if (guarded.blocked) return;
        const ownershipConflict = guarded.eligibleCandidateTaskIds.length > 1
          || (guarded.mappedCandidateTaskIds.length > 0 && guarded.eligibleCandidateTaskIds.length > 0);
        if (ownershipConflict) summary.conflicts += 1;
        else summary.skipped += 1;
        await state.audit(profile, ownershipConflict
          ? "calendar_snapshot_recurring_ambiguous" : "calendar_recurrence_identity_unverified", {
          seriesId, masterEventId: master.id, eventId: active.id,
          candidateTaskIds: guarded.candidateTaskIds,
          eligibleCandidateTaskIds: guarded.eligibleCandidateTaskIds,
          mappedCandidateTaskIds: guarded.mappedCandidateTaskIds,
          reservedCandidateTaskIds: guarded.reservedCandidateTaskIds,
          outcome: "preserve_independent_objects",
        });
        return;
      }
    }
    const sharedTaskIds = [...new Set([master.extendedProperties?.shared?.taskId, active.extendedProperties?.shared?.taskId].filter((id): id is string => Boolean(id)))];
    const exactSharedRecurring = tasks.find((task) => sharedTaskIds.includes(task.id) && task.due?.is_recurring);
    const sharedTaskMapping = exactSharedRecurring
      ? await mappingSync.providerMappingByTask(profile, exactSharedRecurring.id, pair.todoist) : undefined;
    if (exactSharedRecurring && (!todoistTaskMatchesCalendarRecurrence(master, exactSharedRecurring)
      || !matchesCalendarOwnedRecurringRule(exactSharedRecurring, recurrence, seriesTimeZone))
      && ![existingMapping, sharedTaskMapping, existingLink].some(mapping => mapping && mapping.profile === profile
        && mapping.taskId === exactSharedRecurring.id && mapping.masterEventId === master.id
        && mapping.seriesId === seriesId && [master.id, active.id].includes(mapping.eventId))) {
      summary.skipped += 1;
      await state.audit(profile, "calendar_recurrence_todoist_rule_unsupported", {
        seriesId, masterEventId: master.id, taskId: exactSharedRecurring.id,
        eventId: active.id, reason: "existing_todoist_recurrence_not_equivalent",
        existingMirrorPreserved: true, outcome: "source_left_unchanged",
        nonBlocking: true, todoistProjectionCreated: false,
      });
      return;
    }
    if (match.ambiguous && !sharedTaskIds.length) {
      const recurringCandidates = tasks.filter((task) => task.due?.is_recurring && hasCanonicalState(active, task));
      if (recurringCandidates.length) {
        summary.skipped += 1;
        await state.audit(profile, "calendar_recurrence_identity_unverified", {
          seriesId, masterEventId: master.id, eventId: active.id,
          candidateTaskIds: recurringCandidates.map((task) => task.id).sort(),
          outcome: "preserve_independent_objects",
        });
        return;
      }
    }
    if (match.ambiguous && sharedTaskIds.length) {
      summary.conflicts += 1;
      await state.audit(profile, "calendar_snapshot_recurring_identity_conflict", {
        seriesId, masterEventId: master.id, eventId: active.id,
        candidateTaskIds: [...new Set([...sharedTaskIds, ...match.candidateTaskIds])].sort(),
        reason: "shared_task_id_ambiguous_candidate_match",
      });
      return;
    }
    if (match.ambiguous) {
      const explicitOwnerConflict = match.mappedCandidateTaskIds.length > 0;
      if (explicitOwnerConflict) summary.conflicts += 1;
      else summary.skipped += 1;
      await state.audit(profile, explicitOwnerConflict
        ? "calendar_snapshot_recurring_identity_conflict" : "calendar_snapshot_recurring_ambiguous", {
        seriesId,
        masterEventId: master.id,
        eventId: active.id,
        candidateTaskIds: match.candidateTaskIds,
        eligibleCandidateTaskIds: match.eligibleCandidateTaskIds,
        mappedCandidateTaskIds: match.mappedCandidateTaskIds,
        reservedCandidateTaskIds: match.reservedCandidateTaskIds,
      });
      return;
    }

    if (match.task?.due?.is_recurring && !todoistTaskMatchesCalendarRecurrence(master, match.task)) {
      summary.skipped += 1;
      await state.audit(profile, "calendar_recurrence_todoist_rule_unsupported", {
        seriesId, masterEventId: master.id, taskId: match.task.id,
        reason: "existing_todoist_recurrence_not_equivalent",
        existingMirrorPreserved: true, outcome: "source_left_unchanged",
        nonBlocking: true, todoistProjectionCreated: false,
      });
      return;
    }

    if (sharedTaskIds.some((id) => id !== match.task?.id)) {
      summary.conflicts += 1;
      await state.audit(profile, "calendar_snapshot_recurring_identity_conflict", {
        seriesId, masterEventId: master.id, eventId: active.id,
        candidateTaskIds: [...new Set([...sharedTaskIds, ...(match.task ? [match.task.id] : [])])].sort(),
        reason: "shared_task_id_disagrees_with_candidate",
      });
      return;
    }
    let task = match.task;
    let created = false;
    if (!task) {
      const competingRecurringTaskIds = recurringTaskIdentityCandidates(active, tasks);
      if (competingRecurringTaskIds.length) {
        summary.conflicts += 1;
        await state.audit(profile, "calendar_snapshot_recurring_identity_conflict", {
          seriesId, masterEventId: master.id, eventId: active.id,
          candidateTaskIds: competingRecurringTaskIds,
          reason: "competing_recurring_task",
        });
        return;
      }
      if (await controlsBlockRecovery([master.id,active.id])) return;
      if (!await canMutate(master.id)) return;
      if (await completionBlocksRecovery(active.id, true)) return;
      if (await controlsBlockRecovery([master.id,active.id])) return;
      task = await pair.todoist.upsertTask(calendarOwnedRecurringTaskPayload(active, recurrence, seriesTimeZone), undefined, calendarReplaySourceIds(active, master.id));
      tasks.push(task);
      await state.recordMutation(profile);
      created = true;
    } else {
      task = await pair.todoist.upsertTask(calendarOwnedRecurringTaskPayload(active, recurrence, seriesTimeZone), task.id);
      await state.recordMutation(profile);
    }
    const readback = calendarOwnedRecurringTaskReadback(task, active, recurrence, seriesTimeZone);
    if (!readback.matches) {
      summary.conflicts += 1;
      if (created) await rollbackCreatedTask(active, task, {
        profile, eventId: active.id, taskId: task.id, projectId: task.project_id,
        seriesId, masterEventId: master.id, activeInstanceId: active.id,
        originalStart: originalStart(active), updatedAt: new Date().toISOString(),
      }, "recurring_task_readback_mismatch");
      else {
        try {
          await pair.todoist.upsertTask(match.task!, match.task!.id);
          await state.recordMutation(profile);
        } catch (error) {
          await state.audit(profile, "calendar_recurrence_todoist_restore_deferred", {
            seriesId, masterEventId: master.id, taskId: task.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      await state.audit(profile, "calendar_recurrence_todoist_readback_mismatch", {
        seriesId, masterEventId: master.id, eventId: active.id, taskId: task.id,
        expected: readback.expected,
        observed: readback.observed,
      });
      return;
    }
    reservedTaskIds.add(task.id);

    const start = originalStart(active);
    const mapping: Mapping = {
      profile,
      eventId: master.id,
      taskId: task.id,
      projectId: task.project_id,
      seriesId,
      masterEventId: master.id,
      syncedTitle: normalizedText(active.summary),
      syncedDescription: normalizedDescription(active.description),
      updatedAt: new Date().toISOString(),
    };
    if (await controlsBlockRecovery([master.id,active.id],task.id)) {
      if (created) await rollbackCreatedTask(active,task,mapping,"after_series_task_create");
      return;
    }
    await mappingSync.persistProviderMapping(mapping, pair.todoist);
    if (created) summary.imported += 1;
    else summary.rebound += 1;
    await state.audit(profile, created ? "calendar_snapshot_imported_recurring_task" : "calendar_snapshot_rebound_recurring_mapping", {
      seriesId,
      masterEventId: master.id,
      eventId: active.id,
      taskId: task.id,
    });
  };

  const afterEventId = continuation?.afterEventId;
  // Do not let known historical standalone events consume the bounded
  // reconciliation candidate window or trigger per-event DynamoDB work.
  // Keep cancelled events, recurrence masters/instances and unknown dates.
  const candidates = snapshot.items
    .slice()
    .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    .filter((event) => (!afterEventId || event.id > afterEventId)
      && !ignorableElapsedStandaloneCalendarEvent(event, now, calendarTimeZone));

  let lastCompletedEventId = afterEventId;
  for (let index = 0; index < candidates.length; index += 1) {
    const event = candidates[index];
    // Counts describe fully handled candidates, not partially executed writes.
    const before = { scanned: summary.scanned, skipped: summary.skipped, imported: summary.imported,
      rebound: summary.rebound, conflicts: summary.conflicts, blocked: summary.blocked };
    summary.scanned += 1;
    try {
      if (event.status === "cancelled" || (event.status && event.status !== "confirmed")) {
        summary.skipped += 1;
      } else if (event.recurringEventId) {
        summary.skipped += 1;
      } else if (event.recurrence?.length) {
        await createOrBindSeries(event);
      } else if (event.end?.date && !event.end.dateTime && !calendarTimeZone) {
        summary.skipped += 1;
        await state.audit(profile, "calendar_snapshot_calendar_timezone_unverified", {
          eventId: event.id, reason: "Calendar resource timezone is unavailable for all-day event classification",
        });
      } else if (calendarEventHasElapsed(event, now, calendarTimeZone)) {
        summary.skipped += 1;
      } else {
        await createOrBindStandalone(event);
      }
    } catch (error) {
      if (error instanceof VerifiedDeletionCleanupError) {
        const detail = reconciliationFailureDetails(new ReconciliationItemError(error, { stage: "calendar", eventId: event.id }));
        summary.blocked += 1;
        logEvent("calendar_snapshot_reconcile_cleanup_blocked", { profile, ...detail }, "reconciliation");
        await state.audit(profile, "calendar_snapshot_reconcile_cleanup_blocked", detail);
      } else if (error instanceof ProviderMappingInventoryError) {
        const detail = reconciliationFailureDetails(new ReconciliationItemError(error, { stage: "calendar", eventId: event.id }));
        summary.blocked += 1;
        logEvent("calendar_snapshot_reconcile_item_failed", { profile, ...detail }, "reconciliation");
        try { await state.audit(profile, "calendar_snapshot_reconcile_item_failed", detail); }
        catch { logEvent("calendar_snapshot_reconcile_failure_audit_failed", { profile, ...detail }, "reconciliation"); }
      } else if (!isMutationBudgetExhausted(error)) {
        const failure = new ReconciliationItemError(error, { stage: "calendar", eventId: event.id });
        const detail = reconciliationFailureDetails(failure);
        logEvent("calendar_snapshot_reconcile_item_failed", { profile, ...detail }, "reconciliation");
        try {
          await state.audit(profile, "calendar_snapshot_reconcile_item_failed", detail);
        } catch {
          logEvent("calendar_snapshot_reconcile_failure_audit_failed", { profile, ...detail }, "reconciliation");
        }
        throw failure;
      }
      else {
        Object.assign(summary, before);
        summary.mutationCapReached = true;
        if (error.requested > error.limit) summary.budgetCannotFit = true;
        summary.continuation = { sequence: (continuation?.sequence || 0) + 1,
          phase: "calendar", afterEventId: lastCompletedEventId };
        await state.audit(profile, "calendar_snapshot_reconcile_mutation_budget_deferred", {
          eventId: event.id,
          reason: "mutation_budget_exhausted",
          error: error.message,
          mutationBudget: mutationBudget.snapshot(),
        });
        break;
      }
    }

    lastCompletedEventId = event.id;
    if (mutationBudget.exhausted && index < candidates.length - 1) {
      summary.mutationCapReached = true;
      summary.continuation = { sequence: (continuation?.sequence || 0) + 1,
        phase: "calendar", afterEventId: lastCompletedEventId };
      break;
    }

    if (summary.scanned >= maxCandidates && index < candidates.length - 1) {
      summary.continuation = {
        sequence: (continuation?.sequence || 0) + 1,
        phase: "calendar",
        afterEventId: event.id,
      };
      break;
    }
  }

  finishSummary();
  await state.audit(
    profile,
    summary.continuation ? "calendar_snapshot_reconcile_chunk_completed" : "calendar_snapshot_reconcile_completed",
    { summary, mutationBudget: mutationBudget.snapshot() },
  );
  return summary;
}

export { recurringTaskIdentityCandidates } from "./sync.js";
