import { randomUUID } from "node:crypto";
import {defaultProviderClientFactory} from "./mutation-budget.js";
import { acquireErasureProtocolLease, ErasureEpochChangedError, getErasureEpoch } from "./erasure-protocol.js";
import { googleCredentials, profileForTodoistProject, profiles, todoistToken } from "./config.js";
import { attachProjectCommentReference, deleteMappingComments } from "./mapping-comments.js";
import { GoogleCalendar, Todoist, inspectCalendarDeletionAliases } from "./providers.js";
import { StateRepository } from "./repository.js";
import { hasCanonicalState, sameCalendarDeltaTaskEvidence, startsMatch, Synchronizer, toCalendarEvent, todoistCalendarLifecycle } from "./sync.js";
import { hasGuardedRecoveryDispatchCandidate } from "./guarded-recovery-dispatch.js";
import { todoistPhaseBCandidate } from "./todoist-calendar-phase-b.js";
import { executePhaseBNativeMove } from "./todoist-phase-b-native-move-executor.js";
import {
  calendarRuleMatches,
  calendarRecurrenceMatchesTodoist,
  recurrenceEffectiveStart,
  recurrenceOriginalStart,
  selectTodoistCurrentInstance,
  todoistRecurrenceToRrule,
} from "./todoist-recurrence.js";
import type { CalendarEvent, Delivery, Mapping, Profile, RecurrenceLink, TodoistTask, TodoistWebhookPayload } from "./types.js";

export type TodoistProjectAction = "skip" | "create_projection" | "delete_projection" | "upsert_projection" | "move_projection";

export interface TodoistProjectTransition {
  action: TodoistProjectAction;
  fromProfile?: Profile;
  toProfile?: Profile;
}

/** Cross-profile transitions must be visible to each profile's erasure fence.
 * The worker already holds the delivery-profile lease; acquire the other
 * affected profile leases before any transition state/provider mutation. */
export async function acquireMoveWriterLeases(profilesToWrite: Array<Profile | undefined>, deliveryProfile: Profile): Promise<() => Promise<void>> {
  if (process.env.ERASURE_PROTOCOL_VERSION !== "1") return async () => {};
  const profiles = [...new Set(profilesToWrite.filter((value): value is Profile => Boolean(value)))]
    .filter(value => value !== deliveryProfile).sort();
  const releases: Array<() => Promise<void>> = [];
  try {
    for (const profile of profiles) {
      let release: (() => Promise<void>) | undefined;
      for (let attempt = 0; attempt < 3 && !release; attempt++) {
        const epoch = await getErasureEpoch(profile);
        try {
          release = await acquireErasureProtocolLease(profile, "writer", randomUUID(), epoch);
        } catch (error) {
          if (!(error instanceof ErasureEpochChangedError) || attempt === 2) throw error;
        }
      }
      if (!release) throw new Error("Could not acquire cross-profile erasure writer lease");
      releases.push(release);
    }
  } catch (error) {
    for (const release of releases.reverse()) await release();
    throw error;
  }
  return async () => { for (const release of releases.reverse()) await release(); };
}

export function todoistProjectTransition(
  oldProjectId: string | undefined,
  newProjectId: string | undefined,
  persistedProfile?: Profile,
): TodoistProjectTransition {
  const oldProfile = profileForTodoistProject(oldProjectId);
  const toProfile = profileForTodoistProject(newProjectId);
  const fromProfile = persistedProfile || oldProfile;
  if (!fromProfile && !toProfile) return { action: "skip" };
  if (!fromProfile && toProfile) return { action: "create_projection", toProfile };
  if (fromProfile && !toProfile) return { action: "delete_projection", fromProfile };
  if (fromProfile === toProfile) return { action: "upsert_projection", fromProfile, toProfile };
  return { action: "move_projection", fromProfile, toProfile };
}

function eventStart(event: CalendarEvent): string | undefined {
  return recurrenceOriginalStart(event);
}

function eventEffectiveStart(event: CalendarEvent): string | undefined {
  return recurrenceEffectiveStart(event);
}

function normalizedOccurrenceStart(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : value.slice(0, 19);
}

function matchingRecurringInstance(instances: CalendarEvent[], task: TodoistTask, originalStart?: string): CalendarEvent | undefined {
  const desired = normalizedOccurrenceStart(originalStart || task.due?.datetime || task.due?.date);
  const active = instances.filter((instance) => instance.status !== "cancelled" && Boolean(eventStart(instance)));
  if (!desired) return active.sort((a, b) => (eventStart(a) || "").localeCompare(eventStart(b) || ""))[0];
  return active.find((instance) => normalizedOccurrenceStart(eventStart(instance)) === desired);
}

function taskComment(event: CalendarEvent): string {
  return `todoist-calendar-sync\ncalendarEventId=${event.id}\ncalendarUrl=${event.htmlLink || ""}`;
}

function recurrenceLink(mapping: Mapping, owner: RecurrenceLink["owner"] = "todoist"): RecurrenceLink {
  if (!mapping.seriesId) throw new Error("Recurring mapping is missing its logical series ID");
  return {
    profile: mapping.profile,
    owner,
    seriesId: mapping.seriesId,
    masterEventId: mapping.masterEventId,
    taskId: mapping.taskId,
    eventId: mapping.eventId,
    activeInstanceId: mapping.activeInstanceId,
    originalStart: mapping.originalStart,
    activeEffectiveStart: mapping.activeEffectiveStart,
    ...(owner === "calendar" && mapping.calendarProgressVersion === 1 ? { calendarProgressVersion: 1 as const } : {}),
    ...(owner === "calendar" && mapping.completedThroughOriginalStart ? { completedThroughOriginalStart: mapping.completedThroughOriginalStart } : {}),
    updatedAt: mapping.updatedAt,
  };
}

function calendarSeriesProjection(master: CalendarEvent, task: TodoistTask): CalendarEvent {
  return {
    id: "",
    summary: master.summary,
    description: master.description,
    start: master.start,
    end: master.end,
    recurrence: master.recurrence,
    extendedProperties: {
      ...(master.extendedProperties || {}),
      shared: {
        ...(master.extendedProperties?.shared || {}),
        taskId: task.id,
        taskUrl: task.url || `https://app.todoist.com/app/task/${task.id}`,
        originalSummary: task.content,
      },
    },
  };
}

function todoistOwnedOccurrenceIsException(master: CalendarEvent, occurrence: CalendarEvent): boolean {
  return eventEffectiveStart(occurrence) !== eventStart(occurrence)
    || (occurrence.summary || "") !== (master.summary || "")
    || (occurrence.description || "") !== (master.description || "");
}

export function todoistOccurrenceProjection(task: TodoistTask, existing: CalendarEvent): CalendarEvent {
  // The Todoist task remains recurring, but this write targets one Google
  // instance. Strip recurrence from the projection so Google never interprets
  // an active-occurrence edit as an RRULE/master rewrite.
  const nonRecurringTask: TodoistTask = {
    ...task,
    due: task.due ? { ...task.due, is_recurring: false } : task.due,
  };
  const projected = toCalendarEvent(nonRecurringTask, existing);
  return {
    ...projected,
    extendedProperties: existing.extendedProperties || projected.extendedProperties,
  };
}

function todoistTaskMetadataChanged(task: TodoistTask, oldTask: TodoistTask | undefined): boolean {
  if (!oldTask) return true;
  return (task.content || "") !== (oldTask.content || "")
    || (task.description || "") !== (oldTask.description || "");
}

type ClientPair = { calendar: GoogleCalendar; todoist: Todoist };
type ClientFactory = (profile: Profile) => Promise<ClientPair>;
type ScheduleOrphan = (delivery: Delivery, eventId: string, taskId: string) => Promise<void>;
type TodoistLifecycle = NonNullable<ReturnType<typeof todoistCalendarLifecycle>>;

export class ProjectAwareSynchronizer {
  private readonly delegate;

  constructor(
    private readonly state = new StateRepository(),
    scheduleOrphan?: ScheduleOrphan,
    private readonly clientFactory?: ClientFactory,
    // Tests inject a no-write runner; production always uses the verified
    // provider executor, which claims durable two-profile controls first.
    private readonly nativeMoveRunner: typeof executePhaseBNativeMove = executePhaseBNativeMove,
    onCalendarItemCompleted?: (replayVerified: boolean) => void,
  ) {
    this.delegate = new Synchronizer(state, scheduleOrphan, clientFactory, onCalendarItemCompleted);
  }

  private async clients(profile: Profile): Promise<ClientPair> {
    if (this.clientFactory) return this.clientFactory(profile);
    return defaultProviderClientFactory(profile);
  }

  private async completedProjectionsByTaskAnyProfile(taskId: string) {
    const completedState = this.state as unknown as Partial<Pick<StateRepository, "listCompletedCalendarProjectionsByTaskAnyProfile">>;
    return await completedState.listCompletedCalendarProjectionsByTaskAnyProfile?.(taskId) || [];
  }

  async process(delivery: Delivery): Promise<void> {
    if (delivery.kind === "todoist") return this.processTodoist(delivery);
    if (delivery.kind === "orphan") {
      const handled = await this.processMovedOrphan(delivery);
      if (handled) return;
    }
    return this.delegate.process(delivery);
  }

  private async processMovedOrphan(delivery: Delivery): Promise<boolean> {
    const orphan = delivery.orphan;
    if (!orphan) return false;
    const { todoist } = await this.clients(delivery.profile);
    try {
      const task = await todoist.getTask(orphan.taskId);
      const currentProfile = profileForTodoistProject(task.project_id);
      if (currentProfile === delivery.profile) return false;
      const mapping = await this.delegate.providerMappingByEvent(delivery.profile, orphan.eventId, todoist);
      const tagged = await this.phaseBNativeSource(orphan.taskId, [delivery.profile]);
      if (mapping?.todoistPhaseBVersion === 1 || tagged) {
        await this.state.audit(delivery.profile, "todoist_phase_b_cross_profile_move_requires_review", {
          taskId: orphan.taskId, eventId: tagged?.master.id || mapping?.eventId, toProfile: currentProfile,
        });
        return true;
      }
      if (mapping?.taskId === orphan.taskId) await deleteMappingComments(todoist, mapping);
      await this.state.audit(delivery.profile, "orphan_recheck_task_moved_project", {
        ...orphan,
        projectId: task.project_id,
        currentProfile,
      });
      return true;
    } catch (error) {
      if (Number((error as { status?: number }).status) === 404) return false;
      throw error;
    }
  }

  private async authoritativeTask(
    delivery: Delivery,
    payload: TodoistWebhookPayload,
    mapping: Mapping | undefined,
  ): Promise<TodoistTask> {
    const webhookTask = payload.event_data!;
    const oldProjectId = payload.event_data_extra?.old_item?.project_id;
    const currentProfile = profileForTodoistProject(webhookTask.project_id);
    const projectChanged = Boolean(oldProjectId && oldProjectId !== webhookTask.project_id);
    const ownershipConflict = Boolean(mapping && currentProfile !== mapping.profile);
    if (!webhookTask.project_id || projectChanged || ownershipConflict) {
      try {
        const { todoist } = await this.clients(delivery.profile);
        return await todoist.getTask(webhookTask.id);
      } catch (error) {
        if (Number((error as { status?: number }).status) !== 404) throw error;
      }
    }
    return webhookTask;
  }

  private async mutationAllowed(delivery: Delivery, profilesToMutate: Profile[]): Promise<boolean> {
    if (delivery.mode !== "aws") return false;
    for (const profile of [...new Set(profilesToMutate)]) {
      if (!await this.state.mutationAllowed(profile)) return false;
    }
    return true;
  }

  private async applyActiveTodoistExceptionMetadata(
    delivery: Delivery,
    task: TodoistTask,
    lifecycle: TodoistLifecycle,
    mapping: Mapping | undefined,
    profile: Profile,
    oldTask?: TodoistTask,
  ): Promise<boolean> {
    if (lifecycle.action !== "upsert"
      || !mapping?.seriesId || mapping.seriesId !== mapping.taskId
      || !mapping.masterEventId
      || !mapping.activeInstanceId
      || !todoistRecurrenceToRrule(task)
      // Google->Todoist propagation may itself cause a Todoist item:updated
      // webhook. Only a real Todoist field change is allowed to write back to
      // the active exception, otherwise the echo would become a false edit.
      || !todoistTaskMetadataChanged(task, oldTask)) return false;

    const { calendar, todoist } = await this.clients(profile);
    let master: CalendarEvent;
    try {
      master = await calendar.getEvent(mapping.masterEventId);
    } catch (error) {
      if ([404, 410].includes(Number((error as { status?: number }).status))) return false;
      throw error;
    }
    // A recurrence-rule edit belongs to Todoist as rule owner and must flow to
    // the master through the normal synchronizer, not be mistaken for a one-off
    // exception edit.
    if (!master.recurrence?.length || !calendarRecurrenceMatchesTodoist(master, task)) return false;

    let active: CalendarEvent;
    try {
      active = await calendar.getEvent(mapping.activeInstanceId);
    } catch (error) {
      if ([404, 410].includes(Number((error as { status?: number }).status))) return false;
      throw error;
    }
    // This path only handles metadata on an already synchronized exception.
    // Due changes and partially applied timing writes go through the guarded
    // occurrence handler with the original webhook evidence.
    if (active.id !== mapping.activeInstanceId || active.status !== "confirmed" || !active.etag
      || active.recurringEventId !== master.id
      || !mapping.originalStart || normalizedOccurrenceStart(eventStart(active)) !== normalizedOccurrenceStart(mapping.originalStart)
      || !mapping.activeEffectiveStart
      || normalizedOccurrenceStart(eventEffectiveStart(active)) !== normalizedOccurrenceStart(mapping.activeEffectiveStart)
      || !startsMatch(active, task) || !todoistOwnedOccurrenceIsException(master, active)
      || ((active.summary || "") === (task.content || "") && (active.description || "") === (task.description || ""))) return false;
    const liveTask = await todoist.getTask(task.id);
    if (!sameCalendarDeltaTaskEvidence(task, liveTask)) return false;

    const versionAccepted = await this.state.acceptTaskVersion(profile, task.id, liveTask.updated_at, delivery.id);
    if (!versionAccepted) {
      await this.state.audit(profile, "todoist_recurrence_active_exception_stale_version_suppressed", {
        taskId: task.id,
        eventId: active.id,
        taskUpdatedAt: task.updated_at,
      });
      return true;
    }

    if (!await this.mutationAllowed(delivery, [profile])) {
      await this.state.audit(profile, "todoist_recurrence_active_exception_writeback_suppressed", {
        taskId: task.id,
        eventId: active.id,
        mode: delivery.mode,
      });
      return true;
    }

    const stored = await calendar.upsertEventIfUnchanged({
      ...active, summary: liveTask.content, description: liveTask.description || "",
    }, active.id, active.etag);
    const nextMapping: Mapping = {
      ...mapping,
      eventId: master.id,
      activeInstanceId: stored.id,
      originalStart: recurrenceOriginalStart(stored) || mapping.originalStart,
      activeEffectiveStart: eventEffectiveStart(stored) || mapping.activeEffectiveStart,
      updatedAt: new Date().toISOString(),
    };
    await this.delegate.persistProviderMapping(nextMapping, todoist);
    await this.state.recordMutation(profile);
    await this.state.audit(profile, "todoist_recurrence_active_exception_written_back", {
      taskId: task.id,
      masterEventId: master.id,
      eventId: stored.id,
      originalStart: nextMapping.originalStart,
      effectiveStart: nextMapping.activeEffectiveStart,
      // We intentionally do not delete/recreate the Google instance merely to
      // erase exception metadata. Matching the master values is sufficient to
      // reconstitute the series visually while retaining stable logical identity.
      visuallyRejoinedSeries: !todoistOwnedOccurrenceIsException(master, stored),
    });
    return true;
  }

  /** A missing/stale DynamoDB mapping must not authorize deleting a native
   * provider master. Check exact linked identity across managed source profiles
   * before any project-move/delete/create transition. Provider errors fail closed. */
  private async phaseBNativeSource(taskId: string, candidates: Profile[]): Promise<{profile: Profile; master: CalendarEvent} | undefined> {
    for (const profile of [...new Set(candidates)]) {
      const { calendar } = await this.clients(profile);
      const alias = await calendar.findByTodoistTaskId(taskId);
      if (!alias) continue;
      const master = alias.recurringEventId ? await calendar.getEvent(alias.recurringEventId) : alias;
      if (master.extendedProperties?.shared?.todoistPhaseBVersion === "1") {
        // Do not act on mismatched/ambiguous provider identity.
        if (master.extendedProperties.shared.taskId !== taskId
          || !master.extendedProperties.shared.todoistRecurrence)
          throw new Error("Tagged Phase B source master identity is inconsistent");
        return { profile, master };
      }
    }
    return undefined;
  }

  private async processTodoist(delivery: Delivery): Promise<void> {
    const rawPayload = JSON.parse(delivery.body) as TodoistWebhookPayload;
    if (!rawPayload.event_data?.id) return;

    const eventTask=rawPayload.event_data;
    const localRoute=profileForTodoistProject(eventTask.project_id);
    const deletion=todoistCalendarLifecycle(rawPayload);
    const deletionOldProjectId=rawPayload.event_data_extra?.old_item?.project_id;
    const sameProjectDeletion=deletion?.reason==="deleted"&&localRoute===delivery.profile
      &&(!deletionOldProjectId||deletionOldProjectId===eventTask.project_id);
    const localClients=sameProjectDeletion?await this.clients(delivery.profile):undefined;
    let mapping:Mapping|undefined=sameProjectDeletion
      ? await this.delegate.providerMappingByTask(delivery.profile,eventTask.id,localClients!.todoist)
      : await this.delegate.providerMappingByTaskAnyProfile(eventTask.id);
    if(sameProjectDeletion&&!mapping)
      mapping=await this.state.getMappingByTaskAnyProfile?.(eventTask.id);
    const retainedBeforeDeletion = deletion?.reason === "deleted"
      ? await this.completedProjectionsByTaskAnyProfile(eventTask.id) : [];
    if (!mapping && !retainedBeforeDeletion.length
      && deletion?.reason === "deleted" && localRoute === delivery.profile) {
      // A missing mapping does not prove that another calendar has no native
      // correlation. Resolve every managed calendar before choosing an owner.
      const aliases: Mapping[] = [];
      const aliasEvidence = new Map<Profile, string | undefined>();
      const cancelledSeries: Array<{ profile: Profile; eventIds: string[]; seriesIds: string[] }> = [];
      for (const profile of Object.keys(profiles) as Profile[]) {
        const clients=profile===delivery.profile&&localClients?localClients:await this.clients(profile);
        const inspected = await inspectCalendarDeletionAliases(clients.calendar, profile, eventTask.id);
        aliasEvidence.set(profile, inspected.evidenceFingerprint);
        const alias = inspected.alias;
        if (inspected.cancelledSeries) cancelledSeries.push({ profile, ...inspected.cancelledSeries });
        if (alias && alias.status !== "cancelled"
          && !retainedBeforeDeletion.some(item => item.profile === profile && item.eventId === alias.id)) {
          const correlated = this.delegate.mappingFromCalendarCorrelation(profile, alias);
          if (correlated && correlated.taskId !== eventTask.id)
            throw new Error(`Calendar correlation does not match Todoist task ${eventTask.id}`);
          aliases.push(correlated || { profile, eventId: alias.id, taskId: eventTask.id, updatedAt: alias.updated || new Date().toISOString() });
        }
      }
      if (aliases.length > 1 || cancelledSeries.length > 1 || (aliases.length && cancelledSeries.length))
        throw new Error(`Todoist task ${eventTask.id} has Calendar correlations in multiple profiles`);
      mapping = aliases[0];
      if (!mapping) {
        try {
          const current = await (localClients || await this.clients(delivery.profile)).todoist.getTask(eventTask.id);
          if (!current.is_deleted) return this.state.audit(delivery.profile,"todoist_stale_delete_replay_suppressed",{
            taskId:eventTask.id,currentUpdatedAt:current.updated_at,
          });
        } catch(error) {
          if (Number((error as {status?:number}).status)!==404) throw error;
        }
        const cancelled = cancelledSeries[0];
        if (cancelled) {
          if (delivery.mode !== "aws" || !await this.state.mutationAllowed(cancelled.profile)
            || await this.state.syncBlocked(cancelled.profile, { taskId: eventTask.id })) {
            return this.state.audit(cancelled.profile, "todoist_cancelled_series_cleanup_suppressed", { taskId: eventTask.id });
          }
          const release = await acquireMoveWriterLeases([cancelled.profile], delivery.profile);
          try {
            // Re-check mappings and retained history after acquiring the writer
            // lease, and do not treat partially cleaned operational rows as a noop.
            if (await this.delegate.providerMappingByTask(cancelled.profile, eventTask.id)
              || (await this.completedProjectionsByTaskAnyProfile(eventTask.id)).length)
              throw new Error("Cancelled series correlation changed before cleanup; retry or review");
            // The lease fences worker writers, not external provider edits.
            // Refresh Todoist absence and every exact-task Calendar inventory
            // (including the direct recurring master read) immediately before
            // the conditional purge. Any changed or incomplete evidence fails
            // closed, including a new alias in a different managed calendar.
            if (await this.state.getMappingByTaskAnyProfile?.(eventTask.id)
              || !await this.state.mutationAllowed(cancelled.profile)
              || await this.state.syncBlocked(cancelled.profile, { taskId: eventTask.id }))
              throw new Error("Cancelled series cleanup admission changed; retry or review");
            try {
              const current = await (localClients || await this.clients(delivery.profile)).todoist.getTask(eventTask.id);
              if (current.id !== eventTask.id || !current.is_deleted)
                throw new Error("Todoist task no longer verified deleted; retry or review");
            } catch (error) {
              if (Number((error as { status?: number }).status) !== 404) throw error;
            }
            for (const profile of Object.keys(profiles) as Profile[]) {
              const clients = profile === delivery.profile && localClients ? localClients : await this.clients(profile);
              const fresh = await inspectCalendarDeletionAliases(clients.calendar, profile, eventTask.id);
              const expected = aliasEvidence.get(profile);
              if (!expected || !fresh.evidenceFingerprint || fresh.evidenceFingerprint !== expected)
                throw new Error("Calendar deletion alias evidence changed before cleanup; retry or review");
            }
            const outcome = await this.state.purgeDeletedPairWithOutcome({
              ...cancelled, taskId: eventTask.id,
            });
            if (!outcome.ok) throw new Error("Cancelled series state changed during cleanup; retry or review");
            if (outcome.deletedCount) {
              await this.state.recordMutation(cancelled.profile);
              return this.state.audit(cancelled.profile, "todoist_deleted_series_state_cleaned", {
                taskId: eventTask.id, deletedCount: outcome.deletedCount, meaningfulMutation: true,
              });
            }
          } finally { await release(); }
        }
        return this.state.audit(delivery.profile,"todoist_deleted_echo_noop",{
          taskId:eventTask.id,verifiedLocalRoute:true,verifiedNoCrossProfileCorrelation:true,
          meaningfulMutation:false,
        });
      }
    }
    const controlProfile = mapping?.profile || profileForTodoistProject(rawPayload.event_data.project_id) || delivery.profile;
    if (await this.state.syncBlocked(controlProfile, { taskId: rawPayload.event_data.id, eventId: mapping?.eventId })) {
      const recoverable=await hasGuardedRecoveryDispatchCandidate({
        profile:controlProfile,mapping,sourceTask:rawPayload.event_data,
        action:todoistCalendarLifecycle(rawPayload)?.action,
        getExactRepairLock:(profile,id)=>this.state.getCancelledAnnualRecoveryLock(profile,id),
      });
      if (recoverable) {
        // A mapped same-profile edit cannot be a project transfer.
        // Delegating to the final Synchronizer does NOT release its lock.
        // The guarded recovery must prove no-write and exact ownership first.
        await this.state.audit(controlProfile,"todoist_project_guarded_recovery_routed",{
          taskId:rawPayload.event_data.id,eventId:mapping?.eventId,
        });
        return this.delegate.process(delivery);
      }
      return this.state.audit(controlProfile, "todoist_task_sync_control_blocked", {
        taskId: rawPayload.event_data.id,eventId:mapping?.eventId,
      });
    }
    const task = await this.authoritativeTask(delivery, rawPayload, mapping);
    const payload: TodoistWebhookPayload = { ...rawPayload, event_data: task };
    const lifecycle = todoistCalendarLifecycle(payload);
    if (!lifecycle) return;

    // Retained completions can belong to a different profile than the live
    // projection. Give each owner its own guarded deletion decision.
    if (mapping && lifecycle.reason === "deleted") {
      for (const owner of new Set(retainedBeforeDeletion.map(item => item.profile))) {
        if (owner === mapping.profile) continue;
        const release = await acquireMoveWriterLeases([owner], delivery.profile);
        try { await this.delegate.process({ ...delivery, profile: owner, body: JSON.stringify(payload) }); }
        finally { await release(); }
      }
    }

    // Completed projections remain terminal even after their active mapping is
    // removed. Resolve the durable owner before project-transition handling so
    // a later item:updated/project move cannot rediscover and delete history.
    if (!mapping) {
      const retained = deletion?.reason === "deleted" ? retainedBeforeDeletion
        : await this.completedProjectionsByTaskAnyProfile(task.id);
      if (retained.length) {
        const ownerProfiles = [...new Set(retained.map((projection) => projection.profile))];
        if (lifecycle.reason === "deleted") {
          for (const ownerProfile of ownerProfiles) {
            const releaseOwnerWriter = await acquireMoveWriterLeases([ownerProfile], delivery.profile);
            try {
            await this.delegate.process({
              ...delivery,
              profile: ownerProfile,
              body: JSON.stringify(payload),
            });
            } finally { await releaseOwnerWriter(); }
          }
          return;
        }
        if (lifecycle.action === "complete_projection") {
          const releaseOwnerWriter = await acquireMoveWriterLeases([retained[0].profile], delivery.profile);
          try {
          return await this.delegate.process({
            ...delivery,
            profile: retained[0].profile,
            body: JSON.stringify(payload),
          });
          } finally { await releaseOwnerWriter(); }
        }
        return this.state.audit(retained[0].profile, "todoist_completed_projection_terminal_update_ignored", {
          taskId: task.id,
          event: payload.event_name,
          retainedEventIds: retained.map((projection) => projection.eventId),
          ownerProfiles,
        });
      }
    }

    if (mapping && lifecycle.reason === "deleted" && localRoute === delivery.profile
      && (!rawPayload.event_data_extra?.old_item?.project_id
        || rawPayload.event_data_extra.old_item.project_id === eventTask.project_id)) {
      const release = await acquireMoveWriterLeases([mapping.profile], delivery.profile);
      try { return await this.delegate.process({ ...delivery, profile: mapping.profile, body: JSON.stringify(payload) }); }
      finally { await release(); }
    }

    // Completion is terminal for synchronization. Preserve the projection in
    // the profile that currently owns it rather than interpreting a concurrent
    // project move as a reason to delete Calendar history.
    if (lifecycle.action === "complete_projection" && mapping?.profile) {
      const releaseOwnerWriter = await acquireMoveWriterLeases([mapping.profile], delivery.profile);
      try {
      return await this.delegate.process({
        ...delivery,
        profile: mapping.profile,
        body: JSON.stringify(payload),
      });
      } finally { await releaseOwnerWriter(); }
    }

    const oldProjectId = rawPayload.event_data_extra?.old_item?.project_id;
    const transition = todoistProjectTransition(oldProjectId, task.project_id, mapping?.profile);
    const explicitProjectChange = Boolean(oldProjectId && oldProjectId !== task.project_id);

    // A missing project comment is not evidence that a live recurring
    // task needs a new projection. Only ordinary same-project upserts may
    // use recurrence-aware alias resolution; explicit moves remain strict.
    if (!mapping && !explicitProjectChange && ["create_projection", "upsert_projection"].includes(transition.action)
      && lifecycle.action === "upsert" && task.due?.is_recurring
      && transition.toProfile === delivery.profile) {
      const { calendar } = await this.clients(delivery.profile);
      const linked = await calendar.findByTodoistTaskId(task.id, delivery.profile);
      if (linked?.status === "confirmed" && linked.recurrence?.length && !linked.recurringEventId
        && linked.extendedProperties?.shared?.taskId === task.id) {
        for (const other of (["home", "antonio", "work"] as Profile[]).filter(p => p !== delivery.profile)) {
          const otherCalendar = (await this.clients(other)).calendar;
          if (typeof otherCalendar.listLinkedEventsByTodoistTaskId === "function"
            ? (await otherCalendar.listLinkedEventsByTodoistTaskId(task.id)).length > 0
            : Boolean(await otherCalendar.findByTodoistTaskId(task.id))) {
            return this.state.audit(delivery.profile, "todoist_recurring_cross_profile_link_conflict", { taskId: task.id, toProfile: other });
          }
        }
        return this.delegate.process({ ...delivery, body: JSON.stringify(payload) });
      }
    }

    // Moving the backing Calendar master across profile calendars needs its
    // own deterministic native-master copy/readback protocol. Keep the source
    // mapping/master intact until that migration can be verified; never let
    // the ordinary rolling projection writer flatten this Phase B recurrence.
    if (["move_projection", "delete_projection", "create_projection"].includes(transition.action)) {
      // Destination identity is checked once by applyProjectMove's preflight;
      // never consume that lookup early or repeat it after source deletion.
      const nativeSourceProfiles = (["home", "antonio", "work"] as Profile[])
        .filter(profile => transition.action !== "move_projection" || profile !== transition.toProfile);
      const nativeSource = await this.phaseBNativeSource(task.id,
        [mapping?.profile, transition.fromProfile, ...nativeSourceProfiles]
          .filter((value): value is Profile => Boolean(value)));
      const originalDue = rawPayload.event_data?.due?.date;
      const newNativeCandidate = Boolean(payload.event_name === "item:added" && !oldProjectId && !mapping
        && originalDue && /^\d{4}-\d{2}-\d{2}$/.test(originalDue)
        && todoistPhaseBCandidate(rawPayload.event_data, {
          start: originalDue, source: "verified_original_schedule",
        }).reason === "provider_readback_required");
      const phaseBFamily = Boolean(task.due?.is_recurring && originalDue
        && todoistPhaseBCandidate(task, {
          start: originalDue, source: "verified_current_schedule",
        }).family);
      if (transition.action === "create_projection" && explicitProjectChange && phaseBFamily
        && mapping?.todoistPhaseBVersion !== 1 && !nativeSource && !mapping?.seriesId) {
        return this.state.audit(mapping?.profile || transition.fromProfile || delivery.profile,
          "todoist_project_recurrence_unsupported", {
            taskId: task.id, fromProfile: transition.fromProfile, toProfile: transition.toProfile,
            outcome: "source_left_unchanged", existingMirrorPreserved: Boolean(mapping), nonBlocking: true,
          });
      }
      if ((transition.action === "move_projection" || transition.action === "create_projection")
        && lifecycle.action === "upsert" && task.due?.is_recurring
        && !todoistRecurrenceToRrule(task)
        && mapping?.todoistPhaseBVersion !== 1 && !nativeSource && !newNativeCandidate) {
        return this.state.audit(mapping?.profile || transition.fromProfile || delivery.profile,
          "todoist_project_recurrence_unsupported", {
            taskId: task.id, fromProfile: transition.fromProfile, toProfile: transition.toProfile,
            outcome: "source_left_unchanged", existingMirrorPreserved: Boolean(mapping), nonBlocking: true,
          });
      }
      if (mapping?.todoistPhaseBVersion === 1 || nativeSource) {
        const fromProfile = nativeSource?.profile || mapping?.profile || transition.fromProfile || delivery.profile;
        // Only the original, signed project-move delivery may enter the
        // native provider executor. A routine update or stale/replayed webhook
        // must not infer a cross-calendar move merely from project mismatch.
        // Missing provider identity, durable mapping or recurrence link stays
        // review-required; never fall through to the rolling project writer.
        if (delivery.mode === "aws" && rawPayload.event_name === "item:updated"
          && transition.action === "move_projection" && transition.toProfile
          && fromProfile !== transition.toProfile
          && explicitProjectChange
          && oldProjectId === profiles[fromProfile].todoistProjectId
          && lifecycle.action === "upsert"
          && mapping?.todoistPhaseBVersion === 1
          && mapping.profile === fromProfile
          && mapping.masterEventId === nativeSource?.master.id
          && nativeSource?.profile === fromProfile) {
          const sourceMapping = await this.delegate.providerSeriesMapping(fromProfile, task.id);
          const sourceLink = sourceMapping
            ? await this.delegate.providerRecurrenceLink(fromProfile, task.id) : undefined;
          if (sourceMapping?.seriesId === task.id && sourceLink?.seriesId === task.id
            && sourceMapping.taskId === task.id
            && sourceMapping.profile === fromProfile
            && sourceMapping.masterEventId === mapping.masterEventId
            && sourceMapping.eventId === mapping.eventId
            && sourceLink.profile === fromProfile && sourceLink.masterEventId === sourceMapping.masterEventId
            && sourceLink.eventId === sourceMapping.eventId) {
            // The executor separately reads both providers, checks erasure
            // leases, stages an immutable operation, verifies three successor
            // instances and source history, then atomically hands off indexes.
            // Errors are intentionally propagated so an interrupted stage
            // stays fenced, without a normal-project fallback.
            await this.nativeMoveRunner({
              task, sourceProfile: fromProfile,
              destinationProfile: transition.toProfile,
              sourceMapping: mapping, sourceLink,
              source: await this.clients(fromProfile),
              destination: await this.clients(transition.toProfile),
              state: this.state,
            });
            return;
          }
        }
        return this.state.audit(fromProfile, "todoist_phase_b_cross_profile_move_requires_review", {
          taskId: task.id, eventId: nativeSource?.master.id || mapping?.masterEventId || mapping?.eventId,
          fromProfile, toProfile: transition.toProfile,
          reason: "native_move_not_admitted_or_flag_disabled",
        });
      }
    }

    if (transition.action === "skip") {
      return this.state.audit(delivery.profile, "todoist_calendar_skipped_unmapped_project", {
        taskId: task.id,
        projectId: task.project_id,
        event: payload.event_name,
      });
    }

    if (transition.action === "move_projection" || transition.action === "delete_projection" || transition.action === "create_projection") {
      const releaseMoveLeases = await acquireMoveWriterLeases(
        [transition.fromProfile, transition.toProfile, mapping?.profile], delivery.profile);
      try {
      // New item:added tasks are normally handled by createDestinationProjection.
      // That ordinary projection path bypassed the verified Phase B native
      // writer entirely. Admit only the three proven all-day families to the
      // final Synchronizer, which independently GETs the Todoist source,
      // verifies timezones/provider identity, and owns all write/quarantine
      // safeguards. Crucially this runs BEFORE the project-move version claim:
      // the final writer must accept that version exactly once.
      if (transition.action === "create_projection"
        && transition.toProfile && lifecycle.action === "upsert"
        && payload.event_name === "item:added" && !oldProjectId
        && !mapping) {
        const originalTask = rawPayload.event_data;
        const due = originalTask?.due?.date;
        const candidate = due && /^\d{4}-\d{2}-\d{2}$/.test(due)
          ? todoistPhaseBCandidate(originalTask, {
            start: due, source: "verified_original_schedule",
          }) : undefined;
        if (candidate?.reason === "provider_readback_required") {
          return this.delegate.process({
            ...delivery,
            profile: transition.toProfile,
            // Keep original source evidence; providerReadback must be a
            // separate authenticated GET in Synchronizer.processTodoist.
            body: JSON.stringify(rawPayload),
          });
        }
      }
      const versionAccepted = await this.state.acceptTaskVersion(delivery.profile, task.id, task.updated_at, delivery.id);
      if (!versionAccepted && !explicitProjectChange) {
        return this.state.audit(delivery.profile, "todoist_stale_project_move_suppressed", {
          taskId: task.id,
          taskUpdatedAt: task.updated_at,
          fromProfile: transition.fromProfile,
          toProfile: transition.toProfile,
        });
      }
      if (transition.action === "create_projection") {
        if (transition.toProfile && lifecycle.action === "upsert") {
          await this.createDestinationProjection(delivery, task, transition.toProfile);
        } else {
          await this.state.audit(transition.toProfile || delivery.profile, "todoist_project_projection_not_created", {
            taskId: task.id,
            toProfile: transition.toProfile,
            reason: lifecycle.reason,
          });
        }
        return;
      }
      await this.applyProjectMove(delivery, task, lifecycle, transition, mapping);
      return;
      } finally {
        await releaseMoveLeases();
      }
    }

    const destinationProfile = lifecycle.reason === "deleted" && mapping?.profile
      ? mapping.profile : transition.toProfile || mapping?.profile;
    if (!destinationProfile) return;
    const releaseDestinationWriter = await acquireMoveWriterLeases([destinationProfile], delivery.profile);
    try {
    if (await this.applyActiveTodoistExceptionMetadata(
      delivery,
      task,
      lifecycle,
      mapping,
      destinationProfile,
      rawPayload.event_data_extra?.old_item,
    )) return;

    const routed: Delivery = {
      ...delivery,
      profile: destinationProfile,
      body: lifecycle.action === "upsert" && mapping?.activeInstanceId && mapping.masterEventId
        ? delivery.body : JSON.stringify(payload),
    };
    return await this.delegate.process(routed);
    } finally { await releaseDestinationWriter(); }
  }

  /**
   * Manual approvals authorize updating one specific Calendar event, not
   * creating a replacement. Bypass the synthetic project-reentry path so
   * stale task versions and missing linked events cannot turn an approval into
   * an unbounded CREATE. This path is update-only with provider ETag guards.
   */
  async resolveApprovedUnmappedProjection(
    profile: Profile,
    task: TodoistTask,
    approvedEventId: string,
    approvedEtag: string,
  ): Promise<Mapping | undefined> {
    if (!approvedEventId || !approvedEtag) throw new Error("Approved Calendar ID and ETag required");
    if (task.project_id !== profiles[profile].todoistProjectId) throw new Error("Approved task moved out of project");
    const delivery: Delivery = {
      id: `manual-approved:${profile}:${task.id}:${approvedEventId}`,
      kind: "todoist",
      profile, mode: "aws", receivedAt: new Date().toISOString(),
      headers: {}, body: "",
    };
    return this.createDestinationProjection(
      delivery, task, profile,
      { linkedEvent: undefined, approvedExisting: { id: approvedEventId, etag: approvedEtag } },
    );
  }

  private async createDestinationProjection(
    delivery: Delivery,
    task: TodoistTask,
    destinationProfile: Profile,
    destinationCandidate?: {
      linkedEvent: CalendarEvent | undefined;
      approvedExisting?: { id: string; etag: string };
    },
  ): Promise<Mapping | undefined> {
    if (!await this.mutationAllowed(delivery, [destinationProfile])) {
      await this.state.audit(destinationProfile, "todoist_project_create_mutation_suppressed", { taskId: task.id, mode: delivery.mode });
      return undefined;
    }
    const todoistRecurring = Boolean(task.due?.is_recurring);
    const requestedRrule = todoistRecurring ? todoistRecurrenceToRrule(task) : undefined;
    if (todoistRecurring && !requestedRrule) {
      await this.state.audit(destinationProfile, "todoist_project_recurrence_unsupported", {
        taskId: task.id, eventId: destinationCandidate?.linkedEvent?.id || destinationCandidate?.approvedExisting?.id,
        outcome: "source_left_unchanged", existingMirrorPreserved: Boolean(destinationCandidate?.linkedEvent),
        nonBlocking: true,
      });
      return undefined;
    }
    const clients = await this.clients(destinationProfile);
    // Project moves preflight destination ambiguity before deleting the source.
    // Reuse that result instead of doing a second identity lookup after deletion.
    const approved = destinationCandidate?.approvedExisting;
    let existingEvent = approved
      ? await clients.calendar.getEvent(approved.id)
      : destinationCandidate
        ? destinationCandidate.linkedEvent
        : await clients.calendar.findByTodoistTaskId(task.id);
    if (await this.state.syncBlocked(destinationProfile, { taskId: task.id, eventId: existingEvent?.id || approved?.id })) {
      await this.state.audit(destinationProfile, "todoist_project_create_sync_control_blocked", { taskId: task.id, eventId: existingEvent?.id });
      return undefined;
    }
    if (approved && (!existingEvent || existingEvent.id !== approved.id
      || existingEvent.status !== "confirmed"
      || existingEvent.etag !== approved.etag
      || existingEvent.extendedProperties?.shared?.taskId !== task.id
      || existingEvent.recurringEventId || existingEvent.recurrence?.length)) {
      throw new Error("Approved Calendar event changed, cancelled or disappeared; no replacement permitted");
    }
    if (existingEvent) {
      const historical = await this.state.getCompletedCalendarProjectionByEvent?.(destinationProfile, existingEvent.id);
      if (historical?.taskId === task.id) {
        await this.state.audit(destinationProfile, "todoist_project_historical_projection_create_ignored", {
          taskId: task.id, eventId: existingEvent.id, completedAt: historical.completedAt,
        });
        return undefined;
      }
    }
    if (!approved && existingEvent?.status === "cancelled") existingEvent = undefined;
    const calendarWriteRequired = !existingEvent || !hasCanonicalState(existingEvent, task)
      || Boolean(requestedRrule && !calendarRuleMatches(existingEvent, requestedRrule));
    const stored = existingEvent && !calendarWriteRequired
      ? existingEvent
      : approved
        ? await clients.calendar.upsertEventIfUnchanged(
          toCalendarEvent(task, existingEvent), approved.id, approved.etag,
        )
        : await clients.calendar.upsertEvent(toCalendarEvent(task, existingEvent), existingEvent?.id);
    if (calendarWriteRequired) await this.state.recordMutation(destinationProfile);
    if (requestedRrule && !calendarRuleMatches(stored, requestedRrule)) {
      let rollback = "unavailable";
      try {
        if (existingEvent && existingEvent.id === stored.id && stored.etag) {
          await clients.calendar.upsertEventIfUnchanged(existingEvent, stored.id, stored.etag);
          await this.state.recordMutation(destinationProfile);
          rollback = "restored_previous_event";
        } else if (stored.etag) {
          await clients.calendar.deleteEventIfUnchanged(stored.id, stored.etag);
          await this.state.recordMutation(destinationProfile);
          rollback = "deleted_unverified_creation";
        }
      } catch {
        rollback = "failed";
      }
      await this.state.audit(destinationProfile, "todoist_project_recurrence_readback_mismatch", {
        taskId: task.id, eventId: stored.id, expectedRule: requestedRrule,
        outcome: "retryable", rollback,
      });
      throw new Error(`Calendar recurrence RRULE readback mismatch for Todoist task ${task.id}`);
    }
    if (approved) {
      if (stored.id !== approved.id || stored.status === "cancelled") {
        throw new Error("Approved Calendar update did not retain the same live event ID");
      }
      const live = await clients.calendar.getEvent(approved.id);
      if (live.status !== "confirmed" || live.id !== approved.id
        || live.etag !== stored.etag
        || live.extendedProperties?.shared?.taskId !== task.id) {
        throw new Error("Approved Calendar event changed before mapping; no mapping written");
      }
    }
    const existingComment = await clients.todoist.findComment(task.id, stored.id);
    const todoistRrule = Boolean(requestedRrule);
    let active: CalendarEvent | undefined;
    if (todoistRrule) active = selectTodoistCurrentInstance(await clients.calendar.listInstances(stored.id), task);
    const projectId = task.project_id || profiles[destinationProfile].todoistProjectId;
    const draftMapping: Mapping = {
      profile: destinationProfile,
      projectId,
      eventId: stored.id,
      taskId: task.id,
      recurrenceId: stored.recurringEventId,
      seriesId: todoistRecurring ? task.id : undefined,
      masterEventId: todoistRrule ? stored.id : undefined,
      activeInstanceId: todoistRrule ? active?.id : undefined,
      originalStart: todoistRrule ? (active ? recurrenceOriginalStart(active) : recurrenceOriginalStart(stored)) : undefined,
      activeEffectiveStart: todoistRrule ? (active ? eventEffectiveStart(active) : undefined) : undefined,
      updatedAt: new Date().toISOString(),
    };
    const comment = await clients.todoist.upsertComment(task.id, taskComment(stored), existingComment?.id, draftMapping);
    const referenceMapping = existingComment?.id ? { ...draftMapping, commentId: existingComment.id } : draftMapping;
    const nextMapping = attachProjectCommentReference(referenceMapping, projectId, comment.id);
    await this.delegate.persistProviderMapping(nextMapping, clients.todoist);
    await this.state.recordMutation(destinationProfile);
    await this.state.audit(destinationProfile, "todoist_project_projection_created", {
      taskId: task.id,
      eventId: stored.id,
      activeInstanceId: active?.id,
      recurrenceProjection: todoistRrule ? "rrule" : "none",
    });
    return nextMapping;
  }

  private async removeSourceProjection(
    delivery: Delivery,
    task: TodoistTask,
    sourceProfile: Profile,
    mapping: Mapping | undefined,
    deleteCalendarMaster = false,
  ): Promise<void> {
    const sourceClients = await this.clients(sourceProfile);
    const sourceMapping = mapping?.profile === sourceProfile ? mapping : undefined;
    let eventId = sourceMapping
      ? (deleteCalendarMaster && sourceMapping.masterEventId ? sourceMapping.masterEventId : sourceMapping.eventId)
      : undefined;
    if (!eventId) {
      const linked = await sourceClients.calendar.findByTodoistTaskId(task.id);
      if (linked?.status !== "cancelled") eventId = deleteCalendarMaster && linked?.recurringEventId ? linked.recurringEventId : linked?.id;
    }
    if (eventId && await this.state.syncBlocked(sourceProfile, { taskId: task.id, eventId })) {
      throw new Error("Source projection is protected by an in-flight repair or explicit exclusion");
    }
    // A task-side completed lookup can already be gone after seven days.
    // Always check the permanent event-side history marker before deleting a
    // provider event discovered from Calendar shared taskId properties.
    if (eventId) {
      const completed = await this.state.getCompletedCalendarProjectionByEvent?.(sourceProfile, eventId);
      if (completed?.taskId === task.id) {
        await this.state.audit(sourceProfile, "todoist_project_removal_historical_calendar_retained", {
          taskId: task.id, eventId, completedAt: completed.completedAt,
        });
        return;
      }
    }
    if (eventId) {
      await sourceClients.calendar.deleteEvent(eventId).catch((error: unknown) => {
        if (![404, 410].includes(Number((error as { status?: number }).status))) throw error;
      });
    }
    if (sourceMapping) await deleteMappingComments(sourceClients.todoist, sourceMapping);
    if (eventId || sourceMapping) await this.state.recordMutation(sourceProfile);
  }

  private async prepareCalendarOwnedDestinationSeries(
    task: TodoistTask,
    destinationProfile: Profile,
    sourceMaster: CalendarEvent,
    sourceMapping: Mapping,
  ): Promise<Mapping> {
    const destinationClients = await this.clients(destinationProfile);
    if (await this.state.syncBlocked(destinationProfile, { taskId: task.id })) throw new Error("Destination item is protected by an active repair or exclusion");
    const existing = await destinationClients.calendar.findByTodoistTaskId(task.id);
    if (existing && await this.state.syncBlocked(destinationProfile, { taskId: task.id, eventId: existing.id })) throw new Error("Destination pair is protected by an in-flight repair or explicit exclusion");
    let destinationMaster: CalendarEvent | undefined;
    if (existing?.recurringEventId) {
      try {
        destinationMaster = await destinationClients.calendar.getEvent(existing.recurringEventId);
      } catch (error) {
        if (![404, 410].includes(Number((error as { status?: number }).status))) throw error;
      }
    } else if (existing?.recurrence?.length) {
      destinationMaster = existing;
    } else if (existing && existing.status !== "cancelled") {
      destinationMaster = await destinationClients.calendar.upsertEvent(calendarSeriesProjection(sourceMaster, task), existing.id);
    }
    if (!destinationMaster) destinationMaster = await destinationClients.calendar.upsertEvent(calendarSeriesProjection(sourceMaster, task));

    const instances = await destinationClients.calendar.listInstances(destinationMaster.id);
    const active = matchingRecurringInstance(instances, task, sourceMapping.originalStart);
    if (!active) throw new Error(`Moved Calendar recurrence ${destinationMaster.id} has no instance matching Todoist task ${task.id}`);
    return {
      profile: destinationProfile,
      projectId: task.project_id,
      eventId: active.id,
      taskId: task.id,
      seriesId: destinationMaster.iCalUID || destinationMaster.id,
      masterEventId: destinationMaster.id,
      activeInstanceId: active.id,
      originalStart: recurrenceOriginalStart(active),
      activeEffectiveStart: eventEffectiveStart(active),
      ...(sourceMapping.calendarProgressVersion === 1 ? { calendarProgressVersion: 1 as const } : {}),
      ...(sourceMapping.completedThroughOriginalStart ? { completedThroughOriginalStart: sourceMapping.completedThroughOriginalStart } : {}),
      updatedAt: new Date().toISOString(),
    };
  }

  private async applyCalendarOwnedProjectMove(
    delivery: Delivery,
    task: TodoistTask,
    lifecycle: TodoistLifecycle,
    transition: TodoistProjectTransition,
    mapping: Mapping,
  ): Promise<void> {
    const sourceProfile = transition.fromProfile;
    const destinationProfile = transition.toProfile;
    if (!sourceProfile || !mapping.masterEventId) return;

    const willCreateDestination = Boolean(destinationProfile && lifecycle.action === "upsert");
    const affected = [sourceProfile, ...(willCreateDestination && destinationProfile ? [destinationProfile] : [])];
    if (!await this.mutationAllowed(delivery, affected)) {
      return this.state.audit(sourceProfile, "todoist_calendar_owned_project_move_mutation_suppressed", {
        taskId: task.id,
        fromProfile: sourceProfile,
        toProfile: destinationProfile,
        mode: delivery.mode,
      });
    }

    let preparedDestination: Mapping | undefined;
    if (willCreateDestination && destinationProfile) {
      const sourceClients = await this.clients(sourceProfile);
      let sourceMaster: CalendarEvent;
      try {
        sourceMaster = await sourceClients.calendar.getEvent(mapping.masterEventId);
      } catch (error) {
        if (![404, 410].includes(Number((error as { status?: number }).status))) throw error;
        // Even when the source master is missing, check destination identity
        // *before* deleting the remaining mapping and comments.
        const destinationClients = await this.clients(destinationProfile);
        const linkedEvent = await destinationClients.calendar.findByTodoistTaskId(task.id);
        await this.removeSourceProjection(delivery, task, sourceProfile, mapping, true);
        await this.createDestinationProjection(
          delivery, task, destinationProfile,
          { linkedEvent },
        );
        return;
      }
      preparedDestination = await this.prepareCalendarOwnedDestinationSeries(task, destinationProfile, sourceMaster, mapping);
    }

    await this.removeSourceProjection(
      delivery,
      task,
      sourceProfile,
      mapping,
      true,
    );

    if (!willCreateDestination || !destinationProfile) {
      return this.state.audit(sourceProfile, "todoist_calendar_owned_project_projection_removed", {
        taskId: task.id,
        fromProfile: sourceProfile,
        toProfile: destinationProfile,
        reason: lifecycle.reason,
      });
    }
    if (!preparedDestination) return;

    const destinationClients = await this.clients(destinationProfile);
    const existingComment = await destinationClients.todoist.findComment(task.id, preparedDestination.eventId);
    const activeEvent = await destinationClients.calendar.getEvent(preparedDestination.eventId).catch(() => undefined);
    const commentEvent: CalendarEvent = activeEvent || { id: preparedDestination.eventId };
    const projectId = preparedDestination.projectId || task.project_id || profiles[destinationProfile].todoistProjectId;
    const draftMapping: Mapping = { ...preparedDestination, projectId };
    const comment = await destinationClients.todoist.upsertComment(task.id, taskComment(commentEvent), existingComment?.id, draftMapping);
    const referenceMapping = existingComment?.id ? { ...draftMapping, commentId: existingComment.id } : draftMapping;
    const nextMapping = attachProjectCommentReference(referenceMapping, projectId, comment.id);
    await this.delegate.persistProviderMapping(nextMapping, destinationClients.todoist);
    await this.state.recordMutation(destinationProfile);
    await this.state.audit(destinationProfile, "todoist_calendar_owned_project_projection_moved", {
      taskId: task.id,
      fromProfile: sourceProfile,
      toProfile: destinationProfile,
      masterEventId: nextMapping.masterEventId,
      eventId: nextMapping.eventId,
    });
  }

  private async applyProjectMove(
    delivery: Delivery,
    task: TodoistTask,
    lifecycle: TodoistLifecycle,
    transition: TodoistProjectTransition,
    mapping: Mapping | undefined,
  ): Promise<void> {
    const sourceProfile = transition.fromProfile;
    const destinationProfile = transition.toProfile;
    if (!sourceProfile) return;

    if (mapping?.seriesId && mapping.seriesId !== mapping.taskId && mapping.masterEventId) {
      return this.applyCalendarOwnedProjectMove(delivery, task, lifecycle, transition, mapping);
    }

    const willCreateDestination = Boolean(destinationProfile && lifecycle.action === "upsert");
    const affected = [sourceProfile, ...(willCreateDestination && destinationProfile ? [destinationProfile] : [])];
    if (!await this.mutationAllowed(delivery, affected)) {
      return this.state.audit(sourceProfile, "todoist_project_move_mutation_suppressed", {
        taskId: task.id,
        fromProfile: sourceProfile,
        toProfile: destinationProfile,
        mode: delivery.mode,
      });
    }

    // A linked-event conflict in the destination MUST be discovered before
    // source deletion or mapping removal.
    const destinationCandidate = willCreateDestination && destinationProfile
      ? { linkedEvent: await (await this.clients(destinationProfile)).calendar.findByTodoistTaskId(task.id) }
      : undefined;

    await this.removeSourceProjection(
      delivery,
      task,
      sourceProfile,
      mapping,
      false,
    );

    if (!willCreateDestination || !destinationProfile) {
      return this.state.audit(sourceProfile, "todoist_project_projection_removed", {
        taskId: task.id,
        fromProfile: sourceProfile,
        toProfile: destinationProfile,
        reason: lifecycle.reason,
      });
    }

    const nextMapping = await this.createDestinationProjection(delivery, task, destinationProfile, destinationCandidate);
    if (nextMapping) {
      await this.state.audit(destinationProfile, "todoist_project_projection_moved", {
        taskId: task.id,
        fromProfile: sourceProfile,
        toProfile: destinationProfile,
        eventId: nextMapping.eventId,
      });
    }
  }
}
