import { providerRecurrenceChanges, providerSyncBaseline } from "./provider-sync-baseline.js";
import { matchesCalendarOwnedFiniteWeeklyCadenceAtOccurrence, type CalendarOwnedTodoistRecurrence } from "./calendar-owned-todoist-recurrence.js";
import { recurrenceIncludesDate } from "./recurrence-semantics.js";
import type { CalendarEvent, Mapping, Profile, TodoistTask } from "./types.js";

export type RecurrenceRepairDecision = "repair" | "ambiguous" | "converged";

/**
 * Decide whether a mapped Todoist recurrence may be repaired from Calendar.
 * The shared baseline detects independent edits; stable task/master identity
 * supplies source intent when the Calendar rule itself did not change.
 * A matching due date or title change is never authority by itself.
 */
export function calendarRecurrenceRepairAuthority(
  mapping: Mapping,
  task: TodoistTask,
  master: CalendarEvent,
): RecurrenceRepairDecision {
  const baseline = mapping.syncBaseline;
  const changes = providerRecurrenceChanges(task, master, baseline, mapping);
  if (!changes || !baseline?.todoist.due || !baseline.todoist.recurrence) return "ambiguous";
  const taskBaseline = providerSyncBaseline(task, master).todoist.due;
  // A task due later than the mapped Calendar occurrence can be a legitimate
  // completion advance. That is progress, not evidence for a repair.
  if (!task.due?.is_recurring || !taskBaseline) return "ambiguous";
  if (changes.todoistChanged) return "ambiguous";
  if (taskBaseline !== baseline.todoist.due) return "ambiguous";
  if (changes.calendarChanged) return "repair";
  // Calendar native mappings use the Calendar series identity; Todoist native
  // series use the task ID. Stable task/master correlation is the source evidence.
  if (Boolean(mapping.seriesId && mapping.seriesId !== mapping.taskId)) return "repair";
  return "ambiguous";
}

export interface FiniteSplitContinuationEvidence {
  profile: Profile;
  calendarId: string;
  projectId: string;
  predecessor: CalendarEvent;
  predecessorFuture: CalendarEvent[];
  predecessorExceptions: CalendarEvent[];
  occurrence: CalendarEvent;
  recurrence: CalendarOwnedTodoistRecurrence;
  instances: CalendarEvent[];
  mappings: Mapping[];
  taskOwner?: Mapping;
  aliases: CalendarEvent[];
  timeZone: string;
}

/**
 * Admit only the boundary-only continuation created by the existing verified
 * weekly split repair. All provider objects and mapping claims are supplied
 * by the caller's live reads; this predicate does not infer identity from
 * recurrence text, title, or dates alone.
 */
export function calendarFiniteSplitContinuationRepairAuthority(
  mapping: Mapping,
  task: TodoistTask,
  master: CalendarEvent,
  evidence: FiniteSplitContinuationEvidence,
): RecurrenceRepairDecision {
  const { profile, calendarId, projectId, predecessor, predecessorFuture, predecessorExceptions,
    occurrence, recurrence, instances, mappings,
    taskOwner, aliases, timeZone } = evidence;
  const shared = master.extendedProperties?.shared || {};
  const old = predecessor.extendedProperties?.shared || {};
  const active = occurrence.extendedProperties?.shared || {};
  const start = master.start?.date;
  const previousOccurrence = start && /^\d{4}-\d{2}-\d{2}$/.test(start)
    ? new Date(Date.parse(`${start}T00:00:00Z`) - 7 * 86_400_000).toISOString().slice(0, 10) : undefined;
  const previousBoundary = start && /^\d{4}-\d{2}-\d{2}$/.test(start)
    ? new Date(Date.parse(`${start}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10) : undefined;
  const due = task.due?.date || task.due?.datetime;
  const occurrenceOriginal = occurrence.originalStartTime?.date || occurrence.originalStartTime?.dateTime;
  const occurrenceEffective = occurrence.start?.date || occurrence.start?.dateTime;
  const currentMatches = Boolean(due && occurrenceOriginal === due && occurrenceEffective === due);
  const exactMapping = mapping.profile === profile && mapping.projectId === projectId
    && mapping.calendarId === calendarId && mapping.taskId === task.id && mapping.seriesId === task.id
    && mapping.eventId === master.id && mapping.masterEventId === master.id
    && Boolean(mapping.projectCommentId && Number.isSafeInteger(mapping.mappingRevision) && mapping.mappingRevision! > 0);
  const exactClaims = mappings.length === 1 && mappings[0].profile === profile
    && mappings[0].projectId === projectId && mappings[0].calendarId === calendarId
    && mappings[0].taskId === task.id && mappings[0].seriesId === task.id
    && mappings[0].eventId === master.id && mappings[0].masterEventId === master.id
    && mappings[0].projectCommentId === mapping.projectCommentId
    && mappings[0].mappingRevision === mapping.mappingRevision;
  const exactOwner = taskOwner?.profile === profile && taskOwner.projectId === projectId
    && taskOwner.calendarId === calendarId && taskOwner.taskId === task.id
    && taskOwner.seriesId === task.id && taskOwner.eventId === master.id
    && taskOwner.masterEventId === master.id && taskOwner.projectCommentId === mapping.projectCommentId
    && taskOwner.mappingRevision === mapping.mappingRevision;
  const uniqueOccurrence = instances.filter(item => item.status === "confirmed"
    && item.recurringEventId === master.id && item.originalStartTime?.date === due
    && item.start?.date === due).length === 1;
  const safeAliases = aliases.every(item => [predecessor.id, master.id, occurrence.id].includes(item.id));
  const noOldFuture = Boolean(start && [...predecessorFuture, ...predecessorExceptions].every(item => {
    const original = item.originalStartTime?.date || item.originalStartTime?.dateTime;
    const effective = item.start?.date || item.start?.dateTime;
    return item.recurringEventId === predecessor.id && Boolean(original) && original! < start
      && (item.status === "cancelled" || Boolean(effective && effective < start));
  }));
  const lineage = Boolean(previousOccurrence && start && predecessor.id === shared.syncHistoryMasterId
    && predecessor.status === "confirmed" && master.status === "confirmed"
    && occurrence.status === "confirmed" && occurrence.recurringEventId === master.id
    && old.syncHistoryOnly === "true" && old.syncHistoryTaskId === task.id
    && old.syncProfile === profile && old.syncCalendarId === calendarId && old.syncSchemaVersion === "2"
    && old.syncHistorySuccessorId === master.id && old.syncHistoryCutoff === previousOccurrence
    && old.syncHistoryOriginalRule === master.recurrence?.[0]
    && shared.syncHistoryMasterId === predecessor.id && shared.syncHistoryCutoff === previousOccurrence
    && shared.syncSplitVersion === "1" && shared.syncSchemaVersion === "2"
    && shared.syncProfile === profile && shared.syncCalendarId === calendarId
    && shared.taskId === task.id && shared.syncTaskId === task.id
    && shared.syncEventId === master.id && shared.syncMasterEventId === master.id
    && shared.syncSeriesId === task.id
    && [active.taskId, active.syncTaskId].every(value => !value || value === task.id)
    && (!active.syncProfile || active.syncProfile === profile)
    && (!active.syncCalendarId || active.syncCalendarId === calendarId));
  const predecessorBoundary = predecessor.recurrence?.length === 1
    && predecessor.recurrence[0].match(/(?:^|;)UNTIL=(\d{8})(?:;|$)/)?.[1]
      === previousBoundary?.replace(/-/g, "");
  const weeklyParts = (event: CalendarEvent) => {
    const rule = event.recurrence?.[0];
    if (!rule?.startsWith("RRULE:")) return undefined;
    const entries = rule.slice(6).split(";").map(part => /^([A-Z]+)=([^;=]+)$/.exec(part));
    if (entries.some(part => !part) || new Set(entries.map(part => part![1])).size !== entries.length) return undefined;
    const fields = new Map(entries.map(part => [part![1], part![2]]));
    if (fields.get("FREQ") !== "WEEKLY" || !/^(SU|MO|TU|WE|TH|FR|SA)$/.test(fields.get("BYDAY") || "")
      || (fields.get("INTERVAL") || "1") !== "1" || (fields.get("WKST") || "MO") !== "MO") return undefined;
    return fields.get("BYDAY");
  };
  const oldStart = predecessor.start?.date;
  const dayMs = 86_400_000;
  const oldStartMs = oldStart ? Date.parse(`${oldStart}T00:00:00Z`) : Number.NaN;
  const startMs = start ? Date.parse(`${start}T00:00:00Z`) : Number.NaN;
  const calendarShape = Boolean(previousOccurrence && previousBoundary && oldStart && start
    && Number.isFinite(oldStartMs) && Number.isFinite(startMs)
    && predecessor.end?.date === new Date(oldStartMs + dayMs).toISOString().slice(0, 10)
    && master.end?.date === new Date(startMs + dayMs).toISOString().slice(0, 10)
    && (startMs - oldStartMs) % (7 * dayMs) === 0
    && oldStartMs <= Date.parse(`${previousOccurrence}T00:00:00Z`)
    && weeklyParts(predecessor) && weeklyParts(predecessor) === weeklyParts(master));
  const completeFiniteInventory = recurrence.semantic?.frequency === "WEEKLY"
    && Boolean(recurrence.semantic.until) && Boolean(recurrence.endDate)
    && Boolean(start && recurrence.endDate && /^\d{4}-\d{2}-\d{2}$/.test(start))
    && (() => {
      if (!start || !recurrence.endDate || !recurrence.semantic) return false;
      const expected: string[] = [];
      for (let day = Date.parse(`${start}T00:00:00Z`); day <= Date.parse(`${recurrence.endDate}T00:00:00Z`);
        day += 86_400_000) {
        const date = new Date(day).toISOString().slice(0, 10);
        if (recurrenceIncludesDate(recurrence.semantic, date)) expected.push(date);
      }
      const observed = instances.filter(item => item.recurringEventId === master.id)
        .map(item => item.originalStartTime?.date).filter((date): date is string => Boolean(date)).sort();
      return expected.length >= 2 && JSON.stringify(expected) === JSON.stringify(observed)
        && instances.some(item => item.id === occurrence.id && item.etag === occurrence.etag);
    })();
  const baseline = mapping.syncBaseline;
  const changes = providerRecurrenceChanges(task, master, baseline, {
    originalStart: occurrenceOriginal, activeEffectiveStart: occurrenceEffective,
  });
  const observed = providerSyncBaseline(task, occurrence, master);
  const unchanged = Boolean(baseline?.todoist.due && baseline.todoist.recurrence
    && observed.todoist.due === baseline.todoist.due && changes
    && !changes.todoistChanged && !changes.calendarChanged);
  if (!exactMapping || !exactClaims || !exactOwner || !safeAliases || !noOldFuture || !lineage || !predecessorBoundary
    || !calendarShape || !currentMatches || !uniqueOccurrence || !completeFiniteInventory || !unchanged
    || !task.due?.is_recurring || !matchesCalendarOwnedFiniteWeeklyCadenceAtOccurrence(task, occurrence,
      recurrence, timeZone)) return "ambiguous";
  return "repair";
}
