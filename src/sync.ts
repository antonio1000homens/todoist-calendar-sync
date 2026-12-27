import {defaultProviderClientFactory} from "./mutation-budget.js";
import { createHash } from "node:crypto";
import {calendarReplaySourceIds} from "./calendar-provenance.js";
import { profileForTodoistProject, profiles, googleCredentials, todoistToken } from "./config.js";
import { otherProfileCalendarOrganizer } from "./calendar-profile-ownership.js";
import { attachProjectCommentReference, buildProjectMappingIndex,
  deleteExactTaskProjectMappingComments, deleteMappingComments, mappingFromProjectMappingComment, parseMappingComment,
  upsertProjectMappingComment, serializeMappingComment, migrateLegacyMetadataComment, MetadataMigrationDeferred } from "./mapping-comments.js";
import { GoogleCalendar, Todoist, withTodoistInventoryScope, readScopedExactState, invalidateScopedExactState, resolveLiveRecurringCalendarAlias, AmbiguousCalendarLinkError } from "./providers.js";
import { StateRepository } from "./repository.js";
import { ProviderMappingInventoryError, ReconciliationItemError } from "./reconciliation-diagnostics.js";
import { normalizedDescription, normalizedStart, normalizedText } from "./security.js";
import {
  calendarRuleMatches,
  calendarRecurrenceMatchesTodoist,
  isTodoistOwnedCalendarRecurrence,
  recurrenceEffectiveStart,
  recurrenceOriginalStart,
  selectNextEffectiveTodoistInstance,
  selectTodoistCurrentInstance,
  todoistRecurrenceKey,
  todoistRecurrenceToRrule,
} from "./todoist-recurrence.js";
import { protectUnmappedCompletedHistory } from "./completed-history-policy.js";
import { deleteMappedCalendarOccurrence } from "./calendar-occurrence-deletion.js";
import { hasLegacyRawMetadata, mirroredMetadataBaseline, mirroredMetadataHash, mirroredMetadataMatches, providerRecurrenceChanges, providerSyncBaseline, sameTodoistOccurrenceCadence, todoistMatchesCalendarCadence } from "./provider-sync-baseline.js";
import { calendarFiniteSplitContinuationRepairAuthority, calendarRecurrenceRepairAuthority } from "./recurrence-repair-authority.js";
import { attemptCancelledAnnualRecovery } from "./cancelled-annual-recovery.js";
import { finiteCalendarRecurrenceBoundaryElapsed, finiteSeriesHasNoFutureLiveInstances, hasFiniteCalendarRecurrence } from "./terminal-series-retirement.js";
import { recoveryPolicyForTask, recoveryReceiptMatchesTask, recoverySourceFingerprint } from "./cancelled-mapping-recovery-policy.js";
import { todoistPhaseBCandidate } from "./todoist-calendar-phase-b.js";
import { classifyCalendarRule, classifyTodoistRule, recurrenceCadenceMatchesAtDate } from "./recurrence-semantics.js";
import { admitNewTodoistPhaseBNative, verifyInitialPhaseBCalendarWrite } from "./todoist-phase-b-native-admission.js";
import { isSafeProviderReplay, SafeCalendarDeletionReplayError, SafeProviderReplayError } from "./safe-provider-replay.js";
import { shouldRetryOrQuarantineProviderRead } from "./sqs-failure-policy.js";
import { planFutureSeriesSplit, sameSafeFutureRecurrenceRule } from "./recurrence-split.js";
import { calendarPhaseCCandidate, matchesCalendarPhaseCTask } from "./calendar-todoist-phase-c.js";
import {
  calendarOwnedRecurringTaskPayload,
  calendarOwnedRecurringTaskReadback,
  calendarOwnedTodoistRecurrence,
  type CalendarOwnedTodoistRecurrence,
  verifiedCalendarOwnedRecurrence,
  finiteCalendarRuleCandidate,
  finiteWeeklyCalendarRuleCandidate,
  nativeCalendarRecurrenceCandidate,
  isPhaseCNativeCandidate,
  matchesCalendarOwnedRecurringRule,
  matchesCalendarOwnedRecurringRuleAtOccurrence,
  matchesCalendarOwnedFiniteWeeklyCadenceAtOccurrence,
  matchesCalendarOwnedRecurringTask,
  resolveCalendarTimeZone,
} from "./calendar-owned-todoist-recurrence.js";
import type { CalendarEvent, CompletedCalendarProjection, Delivery, Mapping, Profile, RecurrenceLink,
  RecurrenceReconciliationOutcome, RecurrenceReconciliationSummary, TodoistTask, TodoistWebhookPayload } from "./types.js";

interface VerifiedFiniteSplitContinuationEvidence {
  task: TodoistTask;
  master: CalendarEvent;
  occurrence: CalendarEvent;
  predecessor: CalendarEvent;
  mapping: Mapping;
}

function boundedWeeklyCadenceMaster(master: CalendarEvent): CalendarEvent | undefined {
  if (master.recurrence?.length !== 1 || !master.recurrence[0].startsWith("RRULE:")) return undefined;
  const fields = new Map<string, string>();
  for (const part of master.recurrence[0].slice(6).split(";")) {
    const match = /^([A-Z]+)=([^;=]+)$/.exec(part);
    if (!match || fields.has(match[1]) || !["FREQ", "BYDAY", "INTERVAL", "WKST", "UNTIL"].includes(match[1])) return undefined;
    fields.set(match[1], match[2]);
  }
  const until = fields.get("UNTIL");
  if (fields.get("FREQ") !== "WEEKLY" || !until || !/^\d{8}$/.test(until)
    || !/^(SU|MO|TU|WE|TH|FR|SA)$/.test(fields.get("BYDAY") || "")
    || (fields.get("INTERVAL") || "1") !== "1" || (fields.get("WKST") || "MO") !== "MO") return undefined;
  const date = `${until.slice(0, 4)}-${until.slice(4, 6)}-${until.slice(6, 8)}`;
  if (!Number.isFinite(Date.parse(`${date}T00:00:00Z`))
    || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) return undefined;
  return { ...master, recurrence: [master.recurrence[0].replace(/;UNTIL=\d{8}/, "")] };
}

function invalidCalendarCorrelationFields(shared: Record<string, string>): string[] {
  return ["taskId", "syncTaskId", "syncSchemaVersion", "syncProfile", "syncCalendarId",
    "syncEventId", "syncMasterEventId", "syncSeriesId"].filter(field => {
    const value = shared[field];
    return value !== undefined && (typeof value !== "string" || value.trim().length === 0);
  });
}

/**
 * Canonical matching deliberately excludes a recurring Todoist task when
 * considering a Calendar-owned active occurrence. That exclusion must not
 * be interpreted as permission to create a duplicate non-recurring task.
 * This conservative identity collision check is a guard, not a rebind.
 */
export function recurringTaskIdentityCandidates(event: CalendarEvent, tasks: TodoistTask[]): string[] {
  const title = normalizedText(event.summary).toLocaleLowerCase();
  const sharedTaskId = event.extendedProperties?.shared?.taskId;
  if (!sharedTaskId && (!title || !(event.start?.date || event.start?.dateTime))) return [];
  return tasks
    .filter((task) => Boolean(task.due?.is_recurring)
      && (task.id === sharedTaskId
        || (Boolean(title)
          && normalizedText(task.content).toLocaleLowerCase() === title
          && startsMatch(event, task))))
    .map((task) => task.id)
    .sort();
}

export interface CompatibleTodoistCalendarCandidate {
  task: TodoistTask;
  event: CalendarEvent;
}

/** Match a Calendar series to an existing Todoist recurring task without
 * requiring machine correlation metadata. Search each candidate's due window
 * so the master's historical DTSTART is never compared with current progress. */
export async function discoverCompatibleTodoistRecurringCandidatesForCalendar(
  master: CalendarEvent,
  recurrence: CalendarOwnedTodoistRecurrence,
  timeZone: string | undefined,
  tasks: TodoistTask[],
  profile: Profile,
  calendar: GoogleCalendar,
): Promise<CompatibleTodoistCalendarCandidate[]> {
  const candidates: CompatibleTodoistCalendarCandidate[] = [];
  const potential = tasks.filter(task => task.project_id === profiles[profile].todoistProjectId
    && !task.is_deleted && !task.is_completed && !task.completed_at && task.due?.is_recurring
    && normalizedText(task.content).length > 0);
  for (const task of potential) {
    const due = taskDateTime(task) || task.due?.date;
    if (!due || !matchesCalendarOwnedRecurringRule(task, recurrence, timeZone)) continue;
    const instances = await listBoundedRecurrenceInstances(calendar, master.id, due);
    for (const listed of instances) {
      if (listed.status === "cancelled" || listed.recurringEventId !== master.id || !startsMatch(listed, task)) continue;
      const event = await calendar.getEvent(listed.id);
      if (event.status !== "cancelled" && event.recurringEventId === master.id
        && recurrenceOriginalStart(event) === recurrenceOriginalStart(listed)
        && normalizedText(task.content).toLocaleLowerCase() === normalizedText(event.summary).toLocaleLowerCase()
        && normalizedDescription(task.description) === normalizedDescription(event.description)
        && matchesCalendarOwnedRecurringTask(task, event, recurrence, timeZone)) {
        candidates.push({ task, event });
      }
    }
  }
  return candidates;
}

export function calendarResourceAlreadyDeleted(error: unknown): boolean {
  const provider = error as { status?: number; body?: string };
  if (Number(provider.status) === 404) return true;
  if (Number(provider.status) !== 410) return false;
  try { return JSON.parse(provider.body || "").error?.errors?.[0]?.reason === "deleted"; }
  catch { return false; }
}

/**
 * A 410 from a direct events.get for the same event is evidence of a gone
 * resource, even when Google omits the structured "deleted" reason. Never use
 * this for events.list / expired sync tokens, or for an unverified DELETE.
 */
export function calendarEventGoneOnDirectRead(error: unknown): boolean {
  if (calendarResourceAlreadyDeleted(error)) return true;
  const provider = error as { status?: number; body?: string };
  if (Number(provider.status) !== 410) return false;
  if (!provider.body?.trim()) return true;
  try {
    const parsed = JSON.parse(provider.body) as {
      error?: { message?: string; errors?: Array<{ reason?: string }> };
    };
    const reasons = parsed.error?.errors?.map((entry) => entry.reason).filter(Boolean) || [];
    if (reasons.length) return reasons.every((reason) => reason === "deleted" || reason === "gone");
    return /(?:deleted|gone|not found)/i.test(parsed.error?.message || "");
  } catch {
    return /(?:deleted|gone|not found)/i.test(provider.body);
  }
}

function taskDateTime(task: TodoistTask): string | undefined {
  const due = task.due;
  return due?.datetime || (due?.date && due.date.includes("T") ? due.date : undefined);
}

function boundedRecurrenceWindow(anchor: string | undefined, nowMs = Date.now()): { start: string; end: string } | undefined {
  const anchorMs = anchor ? Date.parse(anchor) : Number.NaN;
  const pivot = Number.isFinite(anchorMs) ? anchorMs : nowMs;
  return Number.isFinite(pivot) && Number.isFinite(nowMs)
    ? {
      start: new Date(pivot - 24 * 60 * 60_000).toISOString(),
      end: new Date(Math.max(pivot, nowMs) + 3 * 366 * 24 * 60 * 60_000).toISOString(),
    }
    : undefined;
}

async function listBoundedRecurrenceInstances(
  calendar: GoogleCalendar,
  masterId: string,
  anchor: string | undefined,
): Promise<CalendarEvent[]> {
  const window = boundedRecurrenceWindow(anchor);
  if (!window) throw new Error(`Unable to establish bounded recurrence window for ${masterId}`);
  return calendar.listInstancesInWindow(masterId, window.start, window.end);
}

function taskHasDue(task: TodoistTask | undefined): boolean {
  return Boolean(task?.due?.date || task?.due?.datetime);
}

function taskIsAllDay(task: TodoistTask): boolean {
  return Boolean(task.due?.date && !taskDateTime(task));
}

function isTodoistOccurrenceUpdate(payload: TodoistWebhookPayload): boolean {
  const intent = payload.event_data_extra?.update_intent;
  return payload.event_name === "item:updated" && (!intent || intent === "item_updated");
}

function hasOffset(value: string): boolean {
  return /(?:Z|[+-]\d{2}:\d{2})$/i.test(value);
}

function localDateTime(value: string, timeZone: string): string {
  if (!hasOffset(value)) return value.slice(0, 19);
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const values = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date).filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}T${values.hour}:${values.minute}:${values.second}`;
}

function localCalendarDate(value: string | undefined, timeZone: string): string | undefined {
  if (!value) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const local = localDateTime(value, timeZone);
  return /^\d{4}-\d{2}-\d{2}T/.test(local) ? local.slice(0, 10) : undefined;
}

function occurrenceDueInstant(value: string, timeZone?: string): number {
  if (hasOffset(value) || /^\d{4}-\d{2}-\d{2}$/.test(value)) return Date.parse(value);
  if (!timeZone || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(value)) return NaN;
  const wallTime = Date.parse(value + "Z");
  if (!Number.isFinite(wallTime)) return NaN;
  // Test the offsets on both sides of the local day. A gap has no match,
  // and a repeated wall time needs an explicit offset from Todoist.
  const day = 86_400_000;
  const matches = new Set<number>();
  for (const probe of [wallTime - day, wallTime, wallTime + day]) {
    const localProbe = localDateTime(new Date(probe).toISOString(), timeZone);
    const candidate = wallTime - (Date.parse(localProbe + "Z") - probe);
    if (Number.isFinite(candidate) && localDateTime(new Date(candidate).toISOString(), timeZone) === value) {
      matches.add(candidate);
    }
  }
  return matches.size === 1 ? [...matches][0] : NaN;
}

export function startsMatch(event: CalendarEvent, task: TodoistTask): boolean {
  const eventDateTime = event.start?.dateTime;
  const eventDate = event.start?.date;
  const dueDateTime = taskDateTime(task);
  if (Boolean(eventDate) !== taskIsAllDay(task) || Boolean(eventDateTime) === taskIsAllDay(task)) return false;
  if (eventDate && task.due?.date) return eventDate.slice(0, 10) === task.due.date.slice(0, 10);
  if (!eventDateTime || !dueDateTime) return false;

  // Todoist represents floating timed dates without an offset. Google returns
  // them with an offset, so compare their wall-clock value in the event zone.
  if (!hasOffset(dueDateTime)) {
    return localDateTime(eventDateTime, event.start?.timeZone || task.due?.timezone || "Europe/London") === localDateTime(dueDateTime, "Europe/London");
  }
  return normalizedStart(eventDateTime, false) === normalizedStart(dueDateTime, false);
}

function sameOccurrenceStart(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) return false;
  if (left === right) return true;
  return hasOffset(left) && hasOffset(right) && Number.isFinite(Date.parse(left))
    && Date.parse(left) === Date.parse(right);
}

function isMappedOccurrence(mapping: Mapping, event: CalendarEvent): boolean {
  const shared = event.extendedProperties?.shared || {};
  return Boolean(mapping.masterEventId) && event.recurringEventId === mapping.masterEventId
    && event.status === "confirmed"
    && Boolean(recurrenceOriginalStart(event)
      && (!mapping.originalStart || sameOccurrenceStart(recurrenceOriginalStart(event), mapping.originalStart)))
    && (!mapping.activeInstanceId || event.id === mapping.activeInstanceId)
    && (![shared.taskId, shared.syncTaskId].some(Boolean)
      || [shared.taskId, shared.syncTaskId].filter(Boolean).every(id => id === mapping.taskId));
}

/**
 * A mapped, incomplete native recurring task owns its outstanding due,
 * including after the corresponding Calendar event has elapsed. Require the
 * exact existing occurrence and both provider identities; never infer a
 * historical occurrence merely from a matching title/date. Legacy completion
 * watermarks still fence previously consumed occurrences.
 */
export function selectMappedOutstandingOccurrence(
  instances: CalendarEvent[], task: TodoistTask | undefined, mapping: Mapping | undefined,
  master: CalendarEvent, profile: Profile,
): CalendarEvent | undefined {
  if (!task?.due?.is_recurring || task.is_deleted || task.is_completed || task.completed_at
    || !mapping || mapping.profile !== profile || mapping.taskId !== task.id
    || task.project_id !== profiles[profile].todoistProjectId
    || (mapping.projectId && mapping.projectId !== task.project_id)
    || (mapping.calendarId && mapping.calendarId !== profiles[profile].calendarId)
    || mapping.masterEventId !== master.id || master.status !== "confirmed"
    || !(mapping.seriesId === task.id || mapping.seriesId === (master.iCalUID || master.id))
    || !(mapping.eventId === master.id || mapping.masterEventId === master.id)) return undefined;
  const matching = instances.filter(event => event.recurringEventId === master.id
    && event.status === "confirmed" && startsMatch(event, task));
  if (matching.length !== 1) return undefined;
  const active = matching[0];
  const sharedIds = [master, active].flatMap(event => [
    event.extendedProperties?.shared?.taskId, event.extendedProperties?.shared?.syncTaskId,
  ]).filter(Boolean);
  if (sharedIds.some(id => id !== task.id)) return undefined;
  return active;
}

/**
 * Select the single confirmed successor matching Todoist's outstanding due.
 * This is correlation only, not proof that an occurrence was completed.
 * Do not use wall-clock time (an outstanding task may be overdue), or infer
 * a successor from the calendar's next future date.
 */
function taskDueMatchesMappedOriginalButNotEffective(task: TodoistTask, mapping: Mapping): boolean {
  const due = taskDateTime(task) || task.due?.date;
  const baselineEffectiveStart = mapping.activeEffectiveStart || mapping.syncedDue;
  if (!due || !mapping.originalStart || !baselineEffectiveStart) return false;
  const zone = task.due?.timezone;
  const dueMs = occurrenceDueInstant(due, zone);
  const originalMs = occurrenceDueInstant(mapping.originalStart, zone);
  const effectiveMs = occurrenceDueInstant(baselineEffectiveStart, zone);
  return Number.isFinite(dueMs) && dueMs === originalMs && dueMs !== effectiveMs;
}

/** Resolve timing using the exact occurrence's last synchronized effective start. */
function occurrenceTimingWinner(mapping: Mapping, event: CalendarEvent, task: TodoistTask): "calendar" | "todoist" | undefined {
  const baselineStart = mapping.activeEffectiveStart || mapping.syncedDue;
  if (!baselineStart || !isMappedOccurrence(mapping, event) || !taskHasDue(task)
    || startsMatch(event, task)) return undefined;
  const calendarChanged = !sameOccurrenceStart(eventEffectiveStart(event), baselineStart);
  const baselineEvent = { ...event, start: baselineStart.includes("T")
    ? { dateTime: baselineStart, timeZone: event.start?.timeZone } : { date: baselineStart } };
  const todoistChanged = !startsMatch(baselineEvent, task)
    && (!mapping.syncBaseline || providerSyncBaseline(task, event).todoist.due !== mapping.syncBaseline.todoist.due);
  const todoistUpdated = Date.parse(task.updated_at || "");
  const calendarUpdated = Date.parse(event.updated || "");
  if (calendarChanged && Number.isFinite(todoistUpdated) && Number.isFinite(calendarUpdated)
    && todoistUpdated > calendarUpdated) return "todoist";
  if (!todoistChanged) return "calendar";
  if (!calendarChanged) return "todoist";
  return Number.isFinite(calendarUpdated) && todoistUpdated > calendarUpdated ? "todoist" : "calendar";
}

export interface CompatibleCalendarCandidate {
  /** Calendar master for a series, or the standalone event for a one-off. */
  master: CalendarEvent;
  /** The exact standalone event or active recurrence instance representing the task. */
  event: CalendarEvent;
}

/** Return conflicting identities present in either provider's correlation
 * metadata, including aliases for the series master and active instance. */
export function compatibleCalendarCandidateOwnerConflicts(
  candidate: CompatibleCalendarCandidate,
  mappings: Mapping[],
  taskId: string,
  profile: Profile,
): string[] {
  const events = [...new Map([candidate.master, candidate.event].map(event => [event.id, event])).values()];
  const ids = new Set(events.map(event => event.id));
  const owners = new Set(mappings.filter(mapping =>
    [mapping.eventId, mapping.masterEventId, mapping.activeInstanceId]
      .some(id => Boolean(id && ids.has(id)))
    && (mapping.taskId !== taskId || mapping.profile !== profile || !ids.has(mapping.eventId)))
    .map(mapping => mapping.taskId));
  for (const event of events) {
    const shared = event.extendedProperties?.shared || {};
    for (const id of [shared.taskId, shared.syncTaskId]) if (id && id !== taskId) owners.add(id);
    if (shared.syncProfile && shared.syncProfile !== profile) owners.add(`profile:${shared.syncProfile}`);
    if (shared.syncCalendarId && shared.syncCalendarId !== profiles[profile].calendarId) owners.add(`calendar:${shared.syncCalendarId}`);
  }
  return [...owners].sort();
}

function candidateTextMatches(event: CalendarEvent, task: TodoistTask): boolean {
  return event.status !== "cancelled"
    && normalizedText(event.summary).toLocaleLowerCase() === normalizedText(task.content).toLocaleLowerCase()
    && normalizedDescription(event.description) === normalizedDescription(task.description);
}

/** Discover an unlinked counterpart using portable content and recurrence
 * semantics. This is intentionally separate from hasCanonicalState: linked
 * pairs may use machine baselines, while recovery must work before those
 * properties exist. Every inventory candidate is re-read before it is
 * returned, and incomplete provider reads throw so callers cannot create a
 * duplicate after an uncertain search. */
export async function discoverCompatibleCalendarCandidates(
  task: TodoistTask,
  inventory: CalendarEvent[],
  calendar: GoogleCalendar,
): Promise<CompatibleCalendarCandidate[]> {
  if (!task.due?.is_recurring) {
    const potential = inventory.filter(event => event.status !== "cancelled"
      && !event.recurrence?.length && !event.recurringEventId
      && !event.extendedProperties?.shared?.todoistRecurrence
      && candidateTextMatches(event, task) && startsMatch(event, task));
    const matches: CompatibleCalendarCandidate[] = [];
    for (const listed of potential) {
      const live = await calendar.getEvent(listed.id);
      if (live.status !== "cancelled" && !live.recurrence?.length && !live.recurringEventId
        && !live.extendedProperties?.shared?.todoistRecurrence
        && candidateTextMatches(live, task) && startsMatch(live, task)) {
        matches.push({ master: live, event: live });
      }
    }
    return matches;
  }

  if (!todoistRecurrenceToRrule(task)) return [];
  const recurrenceKey = todoistRecurrenceKey(task);
  const potentialMasters = inventory.filter(master => master.status !== "cancelled"
    && !master.recurringEventId && Boolean(master.recurrence?.length)
    && calendarRecurrenceMatchesTodoist(master, task)
    && (!master.extendedProperties?.shared?.todoistRecurrence
      || master.extendedProperties.shared.todoistRecurrence === recurrenceKey));
  const matches: CompatibleCalendarCandidate[] = [];
  for (const listedMaster of potentialMasters) {
    const master = await calendar.getEvent(listedMaster.id);
    if (master.status === "cancelled" || master.recurringEventId || !master.recurrence?.length
      || !calendarRecurrenceMatchesTodoist(master, task)
      || master.extendedProperties?.shared?.todoistRecurrence
        && master.extendedProperties.shared.todoistRecurrence !== recurrenceKey) continue;
    const instances = await listBoundedRecurrenceInstances(calendar, master.id,
      taskDateTime(task) || task.due?.date);
    const selected = selectTodoistCurrentInstance(instances, task);
    if (!selected || selected.status === "cancelled" || selected.recurringEventId !== master.id) continue;
    const event = await calendar.getEvent(selected.id);
    if (event.status === "cancelled" || event.recurringEventId !== master.id
      || recurrenceOriginalStart(event) !== recurrenceOriginalStart(selected)
      || !candidateTextMatches(event, task)) continue;
    matches.push({ master, event });
  }
  return matches;
}

/** Detect same-content objects that share the task's current occurrence but
 * fail the strict compatibility predicate. Such objects are conflicts, not
 * proof that a counterpart is absent, and must block automatic creation. */
export async function hasConflictingCalendarCandidate(
  task: TodoistTask,
  inventory: CalendarEvent[],
  calendar: GoogleCalendar,
): Promise<boolean> {
  const due = taskDateTime(task) || task.due?.date;
  if (!due) return false;
  const visitedMasters = new Set<string>();
  for (const listed of inventory) {
    if (listed.status === "cancelled") continue;
    if (!listed.recurrence?.length && !listed.recurringEventId) {
      if (!candidateTextMatches(listed, task)) continue;
      const live = await calendar.getEvent(listed.id);
      if (live.status !== "cancelled" && !live.recurrence?.length && !live.recurringEventId
        && candidateTextMatches(live, task) && startsMatch(live, task)) return true;
      continue;
    }
    const masterId = listed.recurringEventId || listed.id;
    if (visitedMasters.has(masterId)) continue;
    visitedMasters.add(masterId);
    const master = masterId === listed.id ? await calendar.getEvent(listed.id) : await calendar.getEvent(masterId);
    if (master.status === "cancelled" || master.recurringEventId || !master.recurrence?.length) continue;
    const instances = await listBoundedRecurrenceInstances(calendar, master.id, due);
    const matchingInstances = instances.filter(instance => instance.status !== "cancelled"
      && instance.recurringEventId === master.id && startsMatch(instance, task));
    for (const instance of matchingInstances) {
      const live = await calendar.getEvent(instance.id);
      if (live.status !== "cancelled" && live.recurringEventId === master.id
        && candidateTextMatches(live, task) && startsMatch(live, task)) return true;
    }
  }
  return false;
}

function addDays(date: string, days: number): string {
  const parsed = new Date(`${date.slice(0, 10)}T00:00:00Z`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

function durationMilliseconds(event: CalendarEvent | undefined, expectedAllDay: boolean): number {
  if (!event) return expectedAllDay ? 24 * 60 * 60_000 : 30 * 60_000;
  const wasAllDay = Boolean(event.start?.date && !event.start?.dateTime);
  if (wasAllDay !== expectedAllDay) return expectedAllDay ? 24 * 60 * 60_000 : 30 * 60_000;
  const start = event.start?.dateTime || event.start?.date;
  const end = event.end?.dateTime || event.end?.date;
  if (!start || !end) return expectedAllDay ? 24 * 60 * 60_000 : 30 * 60_000;
  const value = Date.parse(end) - Date.parse(start);
  return Number.isFinite(value) && value > 0 ? value : expectedAllDay ? 24 * 60 * 60_000 : 30 * 60_000;
}

function addMilliseconds(dateTime: string, milliseconds: number): string {
  if (!hasOffset(dateTime)) {
    const parsed = new Date(`${dateTime.slice(0, 19)}Z`);
    return new Date(parsed.getTime() + milliseconds).toISOString().slice(0, 19);
  }
  return new Date(Date.parse(dateTime) + milliseconds).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function recurrenceAnchorMatches(event: CalendarEvent): boolean {
  const shared = event.extendedProperties?.shared;
  if (!shared?.todoistAnchorStart || !shared.todoistAnchorEnd) return false;
  const start = event.start?.dateTime || event.start?.date;
  const end = event.end?.dateTime || event.end?.date;
  return start === shared.todoistAnchorStart && end === shared.todoistAnchorEnd;
}

function explicitExceptionFingerprint(events: CalendarEvent[]): string {
  return JSON.stringify(events.map(event => ({
    id: event.id,
    status: event.status,
    recurringEventId: event.recurringEventId,
    originalStartTime: event.originalStartTime,
    start: event.start,
    end: event.end,
    summary: event.summary,
    description: event.description,
    etag: event.etag,
  })).sort((left, right) => left.id.localeCompare(right.id)));
}

export function occurrenceStateMatches(event: CalendarEvent, task: TodoistTask): boolean {
  return event.status !== "cancelled"
    && normalizedText(event.summary) === normalizedText(task.content)
    && normalizedDescription(event.description) === normalizedDescription(task.description)
    && startsMatch(event, task);
}

export function compatibleTodoistOneOffCandidatesForCalendar(
  event: CalendarEvent,
  tasks: TodoistTask[],
  profile?: Profile,
): TodoistTask[] {
  if (event.status === "cancelled" || event.recurrence?.length || event.recurringEventId
    || !(event.start?.date || event.start?.dateTime)) return [];
  return tasks.filter(task => !task.is_deleted && !task.is_completed && !task.completed_at
    && (!profile || task.project_id === profiles[profile].todoistProjectId)
    && task.due && !task.due.is_recurring
    && normalizedText(task.content).toLocaleLowerCase() === normalizedText(event.summary).toLocaleLowerCase()
    && normalizedDescription(task.description) === normalizedDescription(event.description)
    && startsMatch(event, task));
}

export function matchingTask(event: CalendarEvent, tasks: TodoistTask[]): TodoistTask | undefined {
  if (!normalizedText(event.summary) || (!event.start?.date && !event.start?.dateTime)) return undefined;
  const candidates = compatibleTodoistOneOffCandidatesForCalendar(event, tasks);
  return candidates.length === 1 ? candidates[0] : undefined;
}

export function toTodoistTask(event: CalendarEvent): Omit<TodoistTask, "id"> {
  // Todoist has no duration: a Calendar event contributes its start only.
  // In particular, Google all-day end dates are exclusive and must never
  // become the Todoist due date, even for multi-day events.
  const start = event.start || {};
  const due = start.dateTime
    ? { datetime: start.dateTime, timezone: start.timeZone || "Europe/London" }
    : start.date ? { date: start.date } : undefined;
  return {
    content: normalizedText(event.summary) || "Untitled calendar event",
    description: normalizedDescription(event.description),
    due,
  };
}

/**
 * Phase B does not change the live Calendar projection policy. Add its read-only
 * candidate to existing audit records only, without additional provider calls,
 * DynamoDB writes or a new audit transaction.
 */
function phaseBProjectionPreview(task: TodoistTask, nativeRrule?: string): {
  phaseBFamily?: string;
  phaseBCandidateRrule?: string;
  phaseBReason?: string;
  phaseBDisposition?: string;
} {
  if (nativeRrule || !task.due?.is_recurring) return {};
  const result = todoistPhaseBCandidate(task);
  if (!result.family) return {};
  return {
    phaseBFamily: result.family,
    ...(result.candidateRrule ? { phaseBCandidateRrule: result.candidateRrule } : {}),
    phaseBReason: result.reason,
    phaseBDisposition: result.disposition,
  };
}

export function toCalendarEvent(task: TodoistTask, existing?: CalendarEvent, preserveRecurrenceAnchor = true): CalendarEvent {
  const due = task.due;
  if (!due || (!due.date && !due.datetime)) {
    throw new Error("Cannot create a Calendar projection for an undated Todoist task");
  }
  // Todoist API v1 can return a timed due value in `due.date` while leaving
  // `due.datetime` empty. Treat that ISO value as timed; sending it as a
  // Google all-day `date` produces a 400 and blocks the FIFO profile queue.
  const dueDateTime = taskDateTime(task);
  const isAllDay = Boolean(due.date && !dueDateTime);
  const duration = durationMilliseconds(existing, isAllDay);
  const taskStart = isAllDay
    ? { date: due.date! }
    : { dateTime: dueDateTime!, timeZone: due.timezone || "Europe/London" };
  // Todoist does not carry a Calendar end/duration. Preserve the exact live
  // end (including all-day multi-day spans and timed offsets) if the logical
  // start has not changed; otherwise shift the previous duration with the
  // newly requested start. Only synthesize a default end for new events or
  // representation changes.
  const taskEnd = existing && (existing.end?.date || existing.end?.dateTime) && startsMatch(existing, task)
    ? existing.end!
    : isAllDay
      ? { date: addDays(due.date!, Math.max(1, Math.round(duration / (24 * 60 * 60_000)))) }
      : { dateTime: addMilliseconds(dueDateTime!, duration), timeZone: due.timezone || "Europe/London" };

  const rrule = todoistRecurrenceToRrule(task);
  const recurrenceKey = todoistRecurrenceKey(task);
  const existingShared = existing?.extendedProperties?.shared;
  const preserveAnchor = preserveRecurrenceAnchor && Boolean(
    rrule
    && recurrenceKey
    && existingShared?.todoistRecurrence === recurrenceKey
    && existingShared?.todoistAnchorStart
    && existingShared?.todoistAnchorEnd,
  );
  const anchorAllDay = existingShared?.todoistAnchorAllDay === "true";
  const anchorTimeZone = existingShared?.todoistAnchorTimeZone || due.timezone || "Europe/London";
  const start = preserveAnchor
    ? anchorAllDay
      ? { date: existingShared!.todoistAnchorStart }
      : { dateTime: existingShared!.todoistAnchorStart, timeZone: anchorTimeZone }
    : taskStart;
  const end = preserveAnchor
    ? anchorAllDay
      ? { date: existingShared!.todoistAnchorEnd }
      : { dateTime: existingShared!.todoistAnchorEnd, timeZone: anchorTimeZone }
    : taskEnd;

  const anchorStart = start.dateTime || start.date || "";
  const anchorEnd = end.dateTime || end.date || "";
  return {
    id: "",
    summary: normalizedText(task.content) || "Untitled Todoist task",
    description: normalizedDescription(task.description),
    start,
    end,
    recurrence: rrule ? [rrule]
      : (Boolean(existing?.recurrence?.length) || Boolean(existing && !existing.recurringEventId)) ? [] : undefined,
    extendedProperties: {
      shared: {
        taskId: task.id,
        taskUrl: task.url || `https://app.todoist.com/app/task/${task.id}`,
        originalSummary: normalizedText(task.content),
        // An ordinary Todoist edit must not sever the archived history.
        ...(existingShared?.syncHistoryMasterId ? {
          syncHistoryMasterId: existingShared.syncHistoryMasterId,
          ...(existingShared.syncHistoryCutoff ? { syncHistoryCutoff: existingShared.syncHistoryCutoff } : {}),
          ...(existingShared.syncSplitVersion ? { syncSplitVersion: existingShared.syncSplitVersion } : {}),
        } : {}),
        ...(rrule && recurrenceKey ? {
          todoistRecurrence: recurrenceKey,
          todoistAnchorStart: anchorStart,
          todoistAnchorEnd: anchorEnd,
          todoistAnchorAllDay: start.date ? "true" : "false",
          todoistAnchorTimeZone: start.timeZone || "",
          todoistTemplateSummary: normalizedText(task.content),
          todoistTemplateDescription: normalizedDescription(task.description),
        } : {}),
      },
    },
  };
}

function eventStart(event: CalendarEvent): string | undefined {
  return recurrenceOriginalStart(event);
}

function eventEffectiveStart(event: CalendarEvent): string | undefined {
  return recurrenceEffectiveStart(event);
}

function eventEnd(event: CalendarEvent): string | undefined {
  return event.end?.dateTime || event.end?.date;
}

function localDateAt(now: number, timeZone: string): string | undefined {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(now);
    const value = (type: string) => parts.find((part) => part.type === type)?.value;
    const year = value("year"), month = value("month"), day = value("day");
    return year && month && day ? `${year}-${month}-${day}` : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Classify a Calendar event end without confusing all-day dates with UTC
 * instants. Date-only Google ends are exclusive and must be compared with the
 * Calendar's local date; timed ends are RFC3339 instants. Missing or
 * unparseable timezone data fails open so an incomplete response cannot
 * retire a live association. Callers apply their standalone/series policy.
 */
export function calendarEventHasElapsed(event: CalendarEvent, now = Date.now(), timeZone?: string): boolean {
  if (event.end?.date && !event.end.dateTime) {
    const localDate = timeZone ? localDateAt(now, timeZone) : undefined;
    return Boolean(localDate && /^\d{4}-\d{2}-\d{2}$/.test(event.end.date) && event.end.date <= localDate);
  }
  const end = event.end?.dateTime;
  if (!end || !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(end)) return false;
  const endTime = Date.parse(end);
  return Number.isFinite(endTime) && endTime <= now;
}

/** Only confirmed, non-recurring events may bypass historical ownership reads.
 * A cancelled event, master or instance must still run the normal recovery path. */
export function ignorableElapsedStandaloneCalendarEvent(
  event: CalendarEvent, now = Date.now(), timeZone?: string,
): boolean {
  return event.status === "confirmed"
    && !event.recurringEventId
    && !event.recurrence?.length
    && calendarEventHasElapsed(event, now, timeZone);
}

export function calendarOccurrenceHasEnded(event: CalendarEvent, now = Date.now(), timeZone?: string): boolean {
  if (event.status === "cancelled") return true;
  if (event.end?.date && !event.end.dateTime) {
    if (!timeZone) throw new Error("Calendar timezone is required to select an all-day recurrence instance");
    return calendarEventHasElapsed(event, now, timeZone);
  }
  const end = eventEnd(event);
  const endTime = end ? Date.parse(end) : Number.NaN;
  // Missing/invalid end data is treated conservatively: do not advance a live
  // mapping merely because Google returned an incomplete instance.
  return Number.isFinite(endTime) && endTime <= now;
}

function compareLogicalStarts(left: string, right: string): number {
  const leftTime = Date.parse(left);
  const rightTime = Date.parse(right);
  if (Number.isFinite(leftTime) && Number.isFinite(rightTime)) return leftTime - rightTime;
  return left.localeCompare(right);
}

function latestLogicalStart(...values: Array<string | undefined>): string | undefined {
  return values.filter((value): value is string => Boolean(value)).reduce<string | undefined>((latest, value) => {
    if (!latest) return value;
    return compareLogicalStarts(value, latest) > 0 ? value : latest;
  }, undefined);
}

function logicalStartAfter(value: string, boundary: string): boolean {
  return compareLogicalStarts(value, boundary) > 0;
}

function nextActiveInstance(instances: CalendarEvent[], after?: string, now = Date.now(), timeZone?: string): CalendarEvent | undefined {
  return instances
    .filter((event) => event.status !== "cancelled" && Boolean(eventStart(event)))
    .filter((event) => !calendarOccurrenceHasEnded(event, now, timeZone))
    .filter((event) => !after || logicalStartAfter(eventStart(event) || "", after))
    .sort((a, b) => compareLogicalStarts(eventStart(a) || "", eventStart(b) || ""))[0];
}

export function selectCalendarRecurrenceInstance(
  instances: CalendarEvent[],
  after?: string,
  now = Date.now(),
  timeZone?: string,
): CalendarEvent | undefined {
  if (instances.some((event) => event.end?.date && !event.end.dateTime) && !timeZone) {
    throw new Error("Calendar timezone is required to select all-day recurrence instances");
  }
  return nextActiveInstance(instances, after, now, timeZone);
}

// Only compare fields that this synchronizer can faithfully carry in both
// directions. A no-op here is the primary loop guard; the circuit breaker is
// retained only as a last-resort safety net for provider retries or defects.
export function hasCanonicalState(event: CalendarEvent, task: TodoistTask): boolean {
  return canonicalStateMismatchCategories(event, task).length === 0;
}

/** Return fixed field categories only; callers may safely include these in reconciliation diagnostics. */
export function canonicalStateMismatchCategories(event: CalendarEvent, task: TodoistTask): string[] {
  const mismatches: string[] = [];
  if (event.status === "cancelled") mismatches.push("canonical_state_mismatch");
  if (normalizedText(event.summary).toLocaleLowerCase() !== normalizedText(task.content).toLocaleLowerCase()) {
    mismatches.push("title_mismatch");
  }
  if (normalizedDescription(event.description) !== normalizedDescription(task.description)) {
    mismatches.push("description_mismatch");
  }
  if (todoistRecurrenceToRrule(task)) {
    if (!calendarRecurrenceMatchesTodoist(event, task)) mismatches.push("recurrence_mismatch");
    if (!recurrenceAnchorMatches(event)) mismatches.push("recurrence_anchor_mismatch");
  } else if (!startsMatch(event, task)) {
    mismatches.push("start_mismatch");
  }
  return mismatches;
}

/** Compare only identity, lifecycle and fields the Calendar writer can change.
 * Provider bookkeeping, labels, priority and timestamps are not sync fields. */
export function sameCalendarDeltaTaskEvidence(before: TodoistTask, current: TodoistTask): boolean {
  const evidence = (task: TodoistTask) => [
    task.id, task.project_id, Boolean(task.is_deleted), Boolean(task.is_completed),
    task.completed_at || null, normalizedText(task.content), normalizedDescription(task.description),
    task.due?.date || null, task.due?.datetime || null, task.due?.timezone || null,
    Boolean(task.due?.is_recurring),
    task.due?.is_recurring ? task.due.string || null : null,
    task.due?.is_recurring ? task.due.lang || null : null,
  ];
  return JSON.stringify(evidence(before)) === JSON.stringify(evidence(current));
}

/** A delayed Calendar delta must not roll back a Todoist edit made since the
 * last confirmed mirror. The Todoist webhook will write that newer state to
 * Calendar; if it is lost, snapshot reconciliation can still repair the pair. */
export function calendarDeltaIsStaleAgainstTodoist(mapping: Mapping | undefined, event: CalendarEvent, task: TodoistTask): boolean {
  if (!mapping || mapping.syncedDue === undefined
    || event.recurrence?.length || event.recurringEventId || task.due?.is_recurring) return false;
  const baseline = mirroredMetadataBaseline(mapping);
  // Older title-only comments implicitly treated a missing description as empty.
  if (!baseline?.title) return false;
  const description = baseline.description ?? mirroredMetadataHash("description", "");
  const calendarStillAtBaseline = mirroredMetadataHash("title", event.summary) === baseline.title
    && mirroredMetadataHash("description", event.description) === description
    && (event.start?.dateTime || event.start?.date) === mapping.syncedDue;
  if (!calendarStillAtBaseline) return false;
  return mirroredMetadataHash("title", task.content) !== baseline.title
    || mirroredMetadataHash("description", task.description) !== description
    || !startsMatch(event, task);
}

export async function verifyCalendarDeltaTaskUnchanged(todoist: Pick<Todoist, "getTask">, task: TodoistTask): Promise<void> {
  const changed = () => Object.assign(new Error("Todoist task changed before Calendar delta update"), {
    code: "calendar_delta_task_changed",
  });
  let current: TodoistTask;
  try { current = await todoist.getTask(task.id); }
  catch (error) {
    if (Number((error as {status?: number}).status) === 404) throw changed();
    throw error;
  }
  if (!sameCalendarDeltaTaskEvidence(task, current)) throw changed();
}

type TodoistCalendarAction = "upsert" | "delete_projection" | "skip";

export interface TodoistCalendarLifecycle {
  action: TodoistCalendarAction;
  reason: "deleted" | "completed" | "uncompleted" | "due_removed" | "undated" | "eligible";
  dueAdded: boolean;
}

function isLocalTodoistCompletion(reason: string | undefined): boolean {
  return reason === "completed" || reason === "uncompleted";
}

export function todoistCalendarLifecycle(payload: TodoistWebhookPayload): TodoistCalendarLifecycle | undefined {
  const task = payload.event_data;
  if (!task?.id) return undefined;
  const eventName = payload.event_name || "";
  const oldTask = payload.event_data_extra?.old_item;
  const explicitlyDeleted = /deleted/i.test(eventName) || Boolean(task.is_deleted);
  const uncompleted = /uncompleted/i.test(eventName);
  const completed = !uncompleted && (/completed/i.test(eventName) || Boolean(task.is_completed));
  const hadDue = taskHasDue(oldTask);
  const hasDue = taskHasDue(task);
  const dueRemoved = hadDue && !oldTask?.due?.is_recurring && !hasDue;
  const dueAdded = !hadDue && hasDue;
  if (explicitlyDeleted) return { action: "delete_projection", reason: "deleted", dueAdded: false };
  if (completed) return { action: "skip", reason: "completed", dueAdded: false };
  // Completion and uncompletion are local Todoist operations. The worker's
  // local-only guard acknowledges stale deliveries without synchronization.
  if (uncompleted) return { action: "skip", reason: "uncompleted", dueAdded: false };
  if (dueRemoved) return { action: "delete_projection", reason: "due_removed", dueAdded: false };
  if (!hasDue) return { action: "skip", reason: "undated", dueAdded: false };
  return { action: "upsert", reason: "eligible", dueAdded };
}

function isStrictlyNewer(candidate: string | undefined, baseline: string): boolean {
  const candidateTime = candidate ? Date.parse(candidate) : Number.NaN;
  const baselineTime = Date.parse(baseline);
  return Number.isFinite(candidateTime) && Number.isFinite(baselineTime) && candidateTime > baselineTime;
}

export function canRecreateCalendarProjection(lifecycle: TodoistCalendarLifecycle, taskUpdatedAt: string | undefined, tombstoneUpdatedAt: string): boolean {
  return isStrictlyNewer(taskUpdatedAt, tombstoneUpdatedAt) || (lifecycle.dueAdded && !taskUpdatedAt);
}

/**
 * Resolve metadata per field against the last mirrored values. Independent
 * edits merge. For a same-field collision, provider timestamps select the
 * latest edit; equal or unavailable timestamps use Calendar as the stable tie-break.
 */
export function calendarOwnedMetadataResolution(
  baseline: Pick<Mapping, "syncedTitle" | "syncedDescription" | "metadataBaseline" | "syncBaseline">,
  master: CalendarEvent,
  task: TodoistTask,
): {
  summary: string; description: string;
  calendarChanged: boolean; todoistChanged: boolean; conflicts: string[];
} {
  const conflicts: string[] = [];
  let calendarChanged = false;
  let todoistChanged = false;
  const calendarUpdatedAt = Date.parse(master.updated || "");
  const todoistUpdatedAt = Date.parse(task.updated_at || "");
  const mirrored = mirroredMetadataBaseline(baseline);
  const providerBaseline = baseline.syncBaseline;
  const metadata = {
    title: mirrored?.title ?? providerBaseline?.calendar.summary,
    description: mirrored?.description ?? (providerBaseline
      && providerBaseline.calendar.description === providerBaseline.todoist.description
      ? providerBaseline.calendar.description : undefined),
  };
  function field(kind: "title" | "description", initial: string | undefined, calendarValue: string, todoistValue: string): string {
    if (calendarValue === todoistValue) return calendarValue;
    if (initial === undefined) {
      if (Number.isFinite(todoistUpdatedAt)
        && (!Number.isFinite(calendarUpdatedAt) || todoistUpdatedAt > calendarUpdatedAt)) {
        calendarChanged = true;
        return todoistValue;
      }
      todoistChanged = true;
      return calendarValue;
    }
    if (mirroredMetadataHash(kind, calendarValue) === initial) { calendarChanged = true; return todoistValue; }
    if (mirroredMetadataHash(kind, todoistValue) === initial) { todoistChanged = true; return calendarValue; }
    if (Number.isFinite(calendarUpdatedAt) && Number.isFinite(todoistUpdatedAt)
      && calendarUpdatedAt !== todoistUpdatedAt && todoistUpdatedAt > calendarUpdatedAt) {
      calendarChanged = true;
      return todoistValue;
    }
    todoistChanged = true;
    return calendarValue;
  }
  return {
    summary: field("title", metadata?.title, normalizedText(master.summary), normalizedText(task.content)),
    description: field("description", metadata?.description, normalizedDescription(master.description), normalizedDescription(task.description)),
    calendarChanged, todoistChanged, conflicts,
  };
}

function taskComment(event: CalendarEvent): string {
  return `todoist-calendar-sync\ncalendarEventId=${event.id}\ncalendarUrl=${event.htmlLink || ""}`;
}

function modeAllowsMutations(delivery: Delivery, allowed: boolean): boolean {
  return delivery.mode === "aws" && allowed;
}

function recurrenceLink(mapping: Mapping): RecurrenceLink {
  if (!mapping.seriesId) throw new Error("Recurring mapping is missing its logical series ID");
  const owner = mapping.seriesId === mapping.taskId ? "todoist" : "calendar";
  return {
    profile: mapping.profile, owner, seriesId: mapping.seriesId,
    masterEventId: mapping.masterEventId, activeInstanceId: mapping.activeInstanceId,
    originalStart: mapping.originalStart, activeEffectiveStart: mapping.activeEffectiveStart,
    ...(mapping.syncedTitle !== undefined ? { syncedTitle: mapping.syncedTitle } : {}),
    ...(mapping.syncedDescription !== undefined ? { syncedDescription: mapping.syncedDescription } : {}),
    ...(mapping.metadataBaseline ? { metadataBaseline: mapping.metadataBaseline } : {}),
    taskId: mapping.taskId, eventId: mapping.eventId, updatedAt: mapping.updatedAt,
  };
}

// Determine the provider-native recurrence shape from exact stable IDs. The
// project comment stores seriesId/taskId correlation and the Calendar master
// stores its exact Todoist task ID; normal routing does not depend on an owner
// label or on DynamoDB recurrence rows.
export function nativeRecurrenceShape(mapping: Mapping | undefined): "calendar" | "todoist" | undefined {
  if (!mapping?.seriesId) return undefined;
  return mapping.seriesId === mapping.taskId ? "todoist" : "calendar";
}

/** Choose a same-field recurrence edit deterministically from provider edit times. */
export function recurrenceEditWinner(
  todoistUpdatedAt: string | undefined,
  calendarUpdatedAt: string | undefined,
): "todoist" | "calendar" {
  const todoistAt = Date.parse(todoistUpdatedAt || "");
  const calendarAt = Date.parse(calendarUpdatedAt || "");
  return Number.isFinite(todoistAt) && Number.isFinite(calendarAt) && todoistAt > calendarAt
    ? "todoist" : "calendar";
}

function isTodoistNativeSeries(mapping: Mapping | undefined): mapping is Mapping {
  return nativeRecurrenceShape(mapping) === "todoist";
}

function isCalendarNativeSeries(mapping: Mapping | undefined): mapping is Mapping {
  return nativeRecurrenceShape(mapping) === "calendar";
}

function completedCalendarProjection(
  mapping: Mapping,
  completedAt: string,
  eventId = mapping.eventId,
  originalStart = mapping.originalStart,
): CompletedCalendarProjection {
  return {
    profile: mapping.profile,
    taskId: mapping.taskId,
    eventId,
    completedAt,
    seriesId: mapping.seriesId,
    masterEventId: mapping.masterEventId,
    originalStart,
  };
}

function todoistOwnedMapping(mapping: Mapping, masterEventId: string, taskId: string, active?: CalendarEvent): Mapping {
  return {
    ...mapping,
    eventId: masterEventId,
    taskId,
    seriesId: taskId,
    masterEventId,
    activeInstanceId: active?.id,
    originalStart: active ? recurrenceOriginalStart(active) : mapping.originalStart,
    activeEffectiveStart: active ? eventEffectiveStart(active) : mapping.activeEffectiveStart,
    updatedAt: new Date().toISOString(),
  };
}

type ClientPair = { calendar: GoogleCalendar; todoist: Todoist };
type ClientFactory = (profile: Profile) => Promise<ClientPair>;

export function todoistStandaloneCalendarEventId(profile: Profile, taskId: string): string {
  return createHash("sha256")
    .update(`todoist-standalone:${profile}:${taskId}`)
    .digest("hex").slice(0, 32);
}

class DeletionCleanupConflictError extends Error {
  constructor(taskId: string) {
    super(`Deletion state cleanup changed concurrently for task ${taskId}; retry or review`);
    this.name = "DeletionCleanupConflictError";
  }
}

export class Synchronizer {
  constructor(
    private readonly state = new StateRepository(),
    private readonly scheduleOrphan?: (delivery: Delivery, eventId: string, taskId: string) => Promise<void>,
    private readonly clientFactory?: ClientFactory,
    private readonly onCalendarItemCompleted?: (replayVerified: boolean) => void,
  ) {}

  private async clients(profile: Profile): Promise<ClientPair> {
    const clients = this.clientFactory
      ? await this.clientFactory(profile)
      : await defaultProviderClientFactory(profile);
    return clients;
  }

  /** Retire sync metadata for a Calendar-owned finite series after complete
   * Calendar evidence proves its natural end. Task completion is independent
   * of whether the Calendar series has any future occurrences. Provider
   * objects are retained. */
  private async retireNaturallyExpiredCalendarSeries(
    profile: Profile, mapping: Mapping, master: CalendarEvent, taskId: string,
    calendar: GoogleCalendar, todoist: Todoist, linkedEvents: CalendarEvent[],
  ): Promise<boolean> {
    const projectId = profiles[profile].todoistProjectId;
    const calendarId = profiles[profile].calendarId;
    const decline = async (reason: string): Promise<false> => {
      await this.state.audit(profile, "calendar_recurrence_natural_expiry_deferred", {
        taskId, masterEventId: master.id, reason,
      });
      return false;
    };
    if (mapping.profile !== profile || mapping.projectId !== projectId
      || mapping.calendarId && mapping.calendarId !== calendarId
      || mapping.taskId !== taskId || !mapping.eventId || mapping.masterEventId !== master.id
      || mapping.seriesId !== (master.iCalUID || master.id)
      || mapping.projectCommentId !== undefined && mapping.projectCommentId !== null && !mapping.projectCommentId
      || mapping.mappingRevision !== undefined && mapping.mappingRevision !== null
        && (!Number.isSafeInteger(mapping.mappingRevision) || mapping.mappingRevision <= 0)
      || !mapping.updatedAt || !Number.isFinite(Date.parse(mapping.updatedAt))
      || mapping.seriesId === taskId || mapping.calendarNativeRecurring || mapping.todoistPhaseBVersion
      || !hasFiniteCalendarRecurrence(master) || master.status !== "confirmed" || master.recurringEventId
      || !master.etag || typeof calendar.listInstances !== "function"
      || typeof calendar.listExplicitSeriesExceptions !== "function" || typeof calendar.getTimeZone !== "function"
      || typeof calendar.updateSharedEventPropertiesIfUnchanged !== "function"
      || typeof calendar.listLinkedEventsByTodoistTaskId !== "function") return decline("initial_identity_or_provider_capability");
    const expectedProjectCommentId = typeof mapping.projectCommentId === "string" && mapping.projectCommentId.length > 0
      ? mapping.projectCommentId : undefined;
    const expectedMappingRevision = typeof mapping.mappingRevision === "number"
      && Number.isSafeInteger(mapping.mappingRevision) && mapping.mappingRevision > 0
      ? mapping.mappingRevision : undefined;
    const owner = await this.state.getMappingByTask(profile, taskId);
    const link = await this.state.getRecurrenceLink(profile, mapping.seriesId);
    const stateAlreadyRetired = !owner && !link;
    if (!stateAlreadyRetired && (!owner || !link)) return decline("incomplete_state_pair");
    const retirementMapping = owner || mapping;
    if (!stateAlreadyRetired && (owner!.profile !== profile || owner!.taskId !== mapping.taskId
      || (mapping.eventId !== master.id && owner!.eventId !== mapping.eventId)
      // The provider comment and legacy state may have independent versions.
      // The retirement lease and conditional deletes fence the state version;
      // exactComment separately rechecks the provider comment version.
      || !owner!.updatedAt || !Number.isFinite(Date.parse(owner!.updatedAt))
      || (owner!.projectCommentId !== mapping.projectCommentId && owner!.projectCommentId !== undefined
        && owner!.projectCommentId !== null)
      || (owner!.mappingRevision !== mapping.mappingRevision && owner!.mappingRevision !== undefined
        && owner!.mappingRevision !== null)
      || owner!.seriesId !== mapping.seriesId
      || owner!.masterEventId !== mapping.masterEventId
      || link!.owner !== "calendar" || link!.profile !== profile || link!.taskId !== taskId
      || link!.eventId !== owner!.eventId || link!.seriesId !== mapping.seriesId || link!.masterEventId !== master.id
      || !link!.updatedAt)) return decline("state_identity_mismatch");
    const masterShared = master.extendedProperties?.shared || {};
    const masterOwners = [masterShared.taskId, masterShared.syncTaskId].filter((id): id is string => Boolean(id));
    if (!stateAlreadyRetired && (!masterOwners.length || masterOwners.some(id => id !== taskId)
      || masterShared.syncProfile !== profile || masterShared.syncCalendarId !== calendarId
      || masterShared.syncMasterEventId !== master.id
      || masterShared.syncEventId !== master.id || masterShared.syncSchemaVersion !== "2"
      || masterShared.syncSeriesId !== mapping.seriesId && masterShared.syncSeriesId !== taskId)) return decline("master_correlation_mismatch");
    const linkedIdentity = (events: CalendarEvent[]) => JSON.stringify(events.map(event => [event.id, event.etag || null,
      event.status, event.recurringEventId || null]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
    const linkedNow = await calendar.listLinkedEventsByTodoistTaskId(taskId, calendarId);
    const linkedAtStart = linkedEvents.some(event => {
      const shared = event.extendedProperties?.shared || {};
      return (shared.taskId === taskId || shared.syncTaskId === taskId)
        && (event.id !== master.id && event.recurringEventId !== master.id);
    });
    const linkedHasSuccessor = (events: CalendarEvent[]) => events.some(event => {
      const shared = event.extendedProperties?.shared || {};
      return (shared.taskId === taskId || shared.syncTaskId === taskId)
        && (event.id !== master.id && event.recurringEventId !== master.id);
    });
    if (linkedAtStart || linkedHasSuccessor(linkedNow)) return decline("linked_successor");
    const hasLineageEvidence = (event: CalendarEvent) => {
      const shared = event.extendedProperties?.shared || {};
      const owners = [shared.taskId, shared.syncTaskId].filter((value): value is string => Boolean(value));
      return owners.some(id => id !== taskId)
        || shared.syncProfile && shared.syncProfile !== profile
        || shared.syncCalendarId && shared.syncCalendarId !== calendarId
        || shared.syncMasterEventId && shared.syncMasterEventId !== master.id
        || shared.syncSeriesId && shared.syncSeriesId !== mapping.seriesId
          && shared.syncSeriesId !== taskId
      || shared.syncHistoryTaskId || shared.syncHistoryMasterId || shared.syncHistorySuccessorId
        || shared.syncHistoryPredecessorId
        || shared.syncHistoryOnly === "true";
    };

    const fingerprint = (event: CalendarEvent) => JSON.stringify({ id: event.id, status: event.status,
      recurringEventId: event.recurringEventId || null, etag: event.etag || null,
      updated: event.updated || null, start: event.start || null, end: event.end || null,
      originalStartTime: event.originalStartTime || null, recurrence: event.recurrence || null });
    const readSeries = async () => {
      const [liveMaster, instances, exceptions, timeZone] = await Promise.all([
        calendar.getEvent(master.id), calendar.listInstances(master.id),
        calendar.listExplicitSeriesExceptions(master.id), calendar.getTimeZone(),
      ]);
      const byId = new Map(instances.map(event => [event.id, event]));
      if (exceptions.some(event => event.recurringEventId !== master.id || !byId.has(event.id)
        || fingerprint(byId.get(event.id)!) !== fingerprint(event))) return undefined;
      const combined = [...byId.values()];
      // Legacy mappings can point to an occurrence. Verify that exact ID is
      // part of this master's complete inventory on every read, including
      // the recheck under the retirement lease.
      const occurrenceId = retirementMapping.eventId;
      if (occurrenceId !== master.id) {
        const occurrence = combined.find(event => event.id === occurrenceId);
        if (!occurrence || occurrence.recurringEventId !== master.id || occurrence.status !== "confirmed"
          || !occurrence.etag) return undefined;
      }
      if ([liveMaster, ...combined].some(hasLineageEvidence)) return undefined;
      if (!finiteCalendarRecurrenceBoundaryElapsed(liveMaster, combined, Date.now(), timeZone)
        || !finiteSeriesHasNoFutureLiveInstances(liveMaster, combined, Date.now(), timeZone)) return undefined;
      return { master: liveMaster, instances: combined, timeZone,
        fingerprint: JSON.stringify([fingerprint(liveMaster), combined.map(fingerprint).sort()]) };
    };
    const exactComment = async () => {
      let found: { id: string; content: string } | undefined;
      const ids = new Set([taskId, master.id, mapping.seriesId!]);
      for (const candidateProfile of Object.keys(profiles) as Profile[]) {
        const client = candidateProfile === profile ? todoist : (await this.clients(candidateProfile)).todoist;
        const comments = await client.listProjectComments(profiles[candidateProfile].todoistProjectId, true);
        const index = buildProjectMappingIndex(comments);
        if (index.malformed.some(entry => [...ids].some(id => entry.comment.content?.includes(id)))) return undefined;
        const related = index.parsed.filter(entry => [...ids].some(id => [entry.payload.taskId,
          entry.payload.eventId, entry.payload.seriesId, entry.payload.masterEventId,
          entry.payload.activeInstanceId].includes(id)));
        if (candidateProfile !== profile) { if (related.length) return undefined; continue; }
        if (related.length !== 1) return undefined;
        const entry = related[0];
        // Legacy DynamoDB mappings may omit comment ID/revision. The complete
        // project scan above resolves that case only when one exact mapping
        // comment remains and all stored identity fields still agree.
        if ((expectedProjectCommentId && entry.comment.id !== expectedProjectCommentId)
          || (expectedMappingRevision !== undefined && entry.payload.mappingRevision !== expectedMappingRevision)
          || entry.comment.project_id !== projectId
          || entry.comment.task_id || entry.comment.is_deleted || entry.payload.profile !== profile
          || entry.payload.projectId !== projectId || entry.payload.taskId !== taskId
          || entry.payload.eventId !== mapping.eventId || entry.payload.seriesId !== mapping.seriesId
          || entry.payload.masterEventId !== master.id || entry.payload.updatedAt !== mapping.updatedAt) return undefined;
        found = { id: entry.comment.id, content: entry.comment.content || "" };
      }
      if (!found) return undefined;
      const direct = await todoist.getComment(found.id);
      return direct.id === found.id && direct.project_id === projectId && !direct.task_id
        && !direct.is_deleted && direct.content === found.content ? found : undefined;
    };

    if (!await this.state.mutationAllowed(profile)
      || await this.state.syncBlocked(profile, { taskId, eventId: master.id })) return false;
    let initial: Awaited<ReturnType<typeof readSeries>>;
    try { initial = await readSeries(); }
    catch (error) {
      if (error instanceof Error && /instance inventory|exception inventory|page limit|pagination|invalid items|unattributable/i.test(error.message)) return false;
      throw error;
    }
    const comment = await exactComment();
    if (!initial) return decline("series_inventory_or_boundary_unverified");
    if (!comment) return decline("project_comment_unverified");
    const token = stateAlreadyRetired ? undefined
      : await this.state.beginMappingRetirement(retirementMapping, { kind: "expired" });
    if (!stateAlreadyRetired && !token) return decline("retirement_reservation_rejected");
    try {
      // Recheck the complete Calendar inventory and exact mapping while the
      // mapping lease prevents a concurrent writer from replacing it.
      const before = await readSeries();
      const beforeLinked = await calendar.listLinkedEventsByTodoistTaskId(taskId, calendarId);
      const beforeComment = await exactComment();
      if (!before || before.fingerprint !== initial.fingerprint || !beforeComment
        || beforeComment.id !== comment.id || beforeComment.content !== comment.content
        || linkedHasSuccessor(beforeLinked) || linkedIdentity(beforeLinked) !== linkedIdentity(linkedNow)
        || !await this.state.mutationAllowed(profile)
        || await this.state.syncBlocked(profile, { taskId, eventId: master.id })) return false;
      const finalLinkedBeforeRetirement = await calendar.listLinkedEventsByTodoistTaskId(taskId, calendarId);
      if (linkedHasSuccessor(finalLinkedBeforeRetirement)) return false;
      if (!stateAlreadyRetired && !await this.state.retireNaturallyExpiredSeriesMapping(retirementMapping, link!, token!)) return false;

      const correlationKeys = ["taskId", "syncTaskId", "syncEventId", "syncMasterEventId", "syncSeriesId",
        "syncProfile", "syncCalendarId", "syncSchemaVersion", "syncSource", "syncRecurrenceOwner",
        "syncCalendarNative", "syncTodoistPhaseBVersion", "syncActiveInstanceId", "syncOriginalStart",
        "syncActiveEffectiveStart", "syncProgressVersion", "syncCompletedThrough", "todoistPhaseBVersion",
        "todoistRecurrence", "todoistAnchorStart", "todoistAnchorEnd", "todoistAnchorAllDay",
        "todoistAnchorTimeZone", "todoistTemplateSummary", "todoistTemplateDescription"];
      const ownedEvents = [before.master, ...before.instances].filter(event => {
        const shared = event.extendedProperties?.shared || {};
        return shared.taskId === taskId || shared.syncTaskId === taskId;
      });
      for (const event of ownedEvents) {
        const shared = event.extendedProperties?.shared || {};
        const changes = Object.fromEntries(correlationKeys.filter(key => shared[key] !== undefined)
          .map(key => [key, null]));
        if (!Object.keys(changes).length) continue;
        if (!event.etag) return false;
        try {
          await calendar.updateSharedEventPropertiesIfUnchanged(event.id, event.etag, changes);
          await this.state.recordMutation(profile);
        }
        catch (error) { if (Number((error as { status?: number }).status) === 412) return false; throw error; }
      }
      const after = await readSeries();
      if (!after || JSON.stringify([after.master.recurrence, after.master.start, after.master.end,
        after.instances.map(event => [event.id, event.status, event.start, event.end, event.originalStartTime]).sort()])
        !== JSON.stringify([before.master.recurrence, before.master.start, before.master.end,
          before.instances.map(event => [event.id, event.status, event.start, event.end, event.originalStartTime]).sort()])
        || [after.master, ...after.instances].some(event => correlationKeys.some(key =>
          event.extendedProperties?.shared?.[key] !== undefined && event.extendedProperties.shared[key] !== null))) {
        return false;
      }
      const freshComment = await exactComment();
      if (!freshComment || freshComment.content !== comment.content) return false;
      const finalLinked = await calendar.listLinkedEventsByTodoistTaskId(taskId, calendarId);
      if (linkedHasSuccessor(finalLinked) || !await this.state.mutationAllowed(profile)
        || await this.state.syncBlocked(profile, { taskId, eventId: master.id })) return false;
      await todoist.deleteComment(comment.id);
      await this.state.recordMutation(profile);
      let deleted;
      try { deleted = await todoist.getComment(comment.id); }
      catch (error) { if (![404, 410].includes(Number((error as { status?: number }).status))) throw error; }
      if (deleted && !deleted.is_deleted) return false;
      await this.state.audit(profile, "calendar_recurrence_naturally_expired_series_retired", {
        seriesId: mapping.seriesId, masterEventId: mapping.masterEventId,
        reason: "finite_calendar_series_has_no_future_live_instances_and_no_active_todoist_task",
      });
      return true;
    } finally { if (token) await this.state.endMappingRetirement(taskId, token); }
  }

  private async purgeDeletedPair(input:{profile:Profile;taskId:string;eventIds:string[];seriesIds:string[];
    verifiedLegacyRecurrenceEventId?:string}):Promise<void> {
    if(await this.state.purgeDeletedPair?.(input)===false)
      throw new DeletionCleanupConflictError(input.taskId);
    for(const eventId of input.eventIds) invalidateScopedExactState(`event-mapping:${input.profile}:${eventId}`);
  }

  /** Optional format-only migration respects the same mutation and identity
   * controls as provider writes, without refreshing either provider baseline. */
  async migrateLegacyMappingMetadata(mapping: Mapping, todoist: Todoist): Promise<Mapping | undefined> {
    if (!hasLegacyRawMetadata(mapping) || !this.providerCommentApiAvailable(todoist)) return undefined;
    const profile = mapping.profile;
    const ids = [...new Set([mapping.eventId, mapping.masterEventId, mapping.activeInstanceId]
      .filter((id): id is string => Boolean(id)))];
    if (!await this.state.mutationAllowed(profile)) return undefined;
    for (const eventId of ids) if (await this.state.syncBlocked(profile, { taskId: mapping.taskId, eventId })) return undefined;
    try {
      return await migrateLegacyMetadataComment(todoist, mapping);
    } catch (error) {
      if (!(error instanceof MetadataMigrationDeferred)) throw error;
      await this.state.audit(profile, "project_mapping_metadata_migration_deferred", {
        taskId: mapping.taskId, eventId: mapping.eventId, reason: error.message,
      });
      return undefined;
    }
  }

  async persistProviderMapping(mapping: Mapping, todoist?: Todoist, guard?: {
    masterEtag: string; task: TodoistTask; occurrence: CalendarEvent; previous?: Mapping; allowTodoistDueAdvance?: boolean;
  }, observed?: Mapping, observedOccurrence?: CalendarEvent): Promise<Mapping> {
    const projectId = mapping.projectId || profiles[mapping.profile].todoistProjectId;
    let next: Mapping = { ...mapping, projectId, calendarId: profiles[mapping.profile].calendarId };
    delete next.recurrenceOwner;
    delete next.calendarNativeRecurring;
    delete next.calendarProgressVersion;
    delete next.completedThroughOriginalStart;
    const clients = await this.clients(mapping.profile);
    const commentClient = todoist || clients.todoist;
    const canPersistProviderMapping = Boolean(projectId && this.providerCommentApiAvailable(commentClient));
    if (!canPersistProviderMapping) {
      if (this.isLegacyTestAdapter(commentClient)) {
        await this.state.putMapping(next);
        return next;
      }
      throw new Error("Todoist project comment correlation API unavailable");
    }
    let mappingOccurrence: CalendarEvent | undefined;
    if (typeof commentClient.getTask === "function" && typeof clients.calendar.getEvent === "function") {
      const [baselineTask, event, master] = await Promise.all([
        commentClient.getTask(next.taskId),
        clients.calendar.getEvent(next.eventId),
        next.masterEventId && next.masterEventId !== next.eventId
          ? clients.calendar.getEvent(next.masterEventId) : Promise.resolve(undefined),
      ]);
      let active: CalendarEvent | undefined;
      if (observedOccurrence) {
        active = await clients.calendar.getEvent(observedOccurrence.id);
      } else if (next.activeInstanceId && next.activeInstanceId !== next.eventId) {
        active = await clients.calendar.getEvent(next.activeInstanceId).catch(() => undefined);
      }
      mappingOccurrence = active;
      if (observedOccurrence && (!active || active.id !== observedOccurrence.id || active.etag !== observedOccurrence.etag
        || active.status !== "confirmed" || active.recurringEventId !== next.masterEventId
        || !sameOccurrenceStart(recurrenceOriginalStart(active), recurrenceOriginalStart(observedOccurrence)))) {
        throw new SafeProviderReplayError("Observed Calendar occurrence changed before mapping baseline write");
      }
      if (active && (!next.masterEventId || active.recurringEventId !== next.masterEventId
        || active.status === "cancelled")) {
        throw new Error("Active Calendar occurrence does not belong to the correlated series");
      }
      if (guard && ((master || event).etag !== guard.masterEtag
        || !sameCalendarDeltaTaskEvidence(guard.task, baselineTask)
        || (active || event).id !== guard.occurrence.id
        || (active || event).etag !== guard.occurrence.etag
        || (active || event).status !== "confirmed"
        || (!startsMatch(active || event, baselineTask) && !guard.allowTodoistDueAdvance
          && !(guard.previous && taskDueMatchesMappedOriginalButNotEffective(baselineTask, guard.previous))))) {
        throw new SafeProviderReplayError("Native outstanding occurrence changed before correlation write");
      }
      next = { ...next, syncBaseline: providerSyncBaseline(baselineTask, active || event, master || event) };
    }
    const projectIndex = buildProjectMappingIndex(await commentClient.listProjectComments(projectId!, guard ? true : undefined));
    if (guard) {
      const matching = projectIndex.parsed.filter(entry => entry.payload.profile === next.profile
        && entry.payload.projectId === projectId
        && (entry.payload.taskId === next.taskId || entry.payload.masterEventId === next.masterEventId
          || entry.payload.seriesId === next.seriesId));
      if (!guard.previous) {
        if (matching.length || projectIndex.malformed.some(entry =>
          [next.taskId, next.masterEventId, next.activeInstanceId, next.seriesId].some(id => id && entry.comment.content?.includes(id))))
          throw new SafeProviderReplayError("Native recovery correlation appeared or is malformed");
      } else {
      if (matching.length !== 1) throw new SafeProviderReplayError("Native outstanding correlation is not unique");
      const current = mappingFromProjectMappingComment(matching[0]);
      if (current.taskId !== guard.previous.taskId || current.masterEventId !== guard.previous.masterEventId
        || current.seriesId !== guard.previous.seriesId || current.eventId !== guard.previous.eventId
        || current.mappingRevision !== guard.previous.mappingRevision || current.updatedAt !== guard.previous.updatedAt) {
        throw new SafeProviderReplayError("Native outstanding project mapping changed before correlation write");
      }
      }
      if (typeof clients.calendar.ensureTaskCorrelation !== "function")
        throw new SafeProviderReplayError("Guarded native correlation API unavailable");
    }
    const stableSeries = next.seriesId || next.masterEventId;
    const existingSeriesMappings = stableSeries && projectIndex
      ? projectIndex.parsed.filter(entry => entry.payload.profile === next.profile
        && entry.payload.projectId === projectId
        && (entry.payload.seriesId === stableSeries || entry.payload.masterEventId === stableSeries))
      : [];
    const previousTaskIds = new Set(existingSeriesMappings.map(entry => entry.payload.taskId));
    if (previousTaskIds.size > 1)
      throw new Error("Provider-native series correlation is ambiguous across Todoist task IDs");
    const expectedTaskId = previousTaskIds.size === 1 ? [...previousTaskIds][0] : undefined;
    const correlationEventId = next.masterEventId || next.eventId;
    if (correlationEventId && typeof clients.calendar.ensureTaskCorrelation === "function") {
      const event = await clients.calendar.ensureTaskCorrelation(correlationEventId, next.taskId, expectedTaskId, next, guard?.masterEtag);
      const start = event.start?.dateTime || event.start?.date;
      const syncedDue = (mappingOccurrence ? eventEffectiveStart(mappingOccurrence) : undefined) || next.activeEffectiveStart
        || eventEffectiveStart(event) || start;
      next = {
        ...next,
        ...(event.summary !== undefined ? { syncedTitle: normalizedText(event.summary) } : {}),
        ...(event.description !== undefined ? { syncedDescription: normalizedDescription(event.description) } : {}),
        ...(syncedDue ? { syncedDue } : {}),
      };
    }
    next = await upsertProjectMappingComment(commentClient, next, projectId!, undefined, projectIndex, observed || guard?.previous || mapping);
    return next;
  }

  private async rescheduleMappedRecurringOccurrence(
    delivery: Delivery,
    task: TodoistTask,
    oldTask: TodoistTask | undefined,
    explicitUpdate: boolean,
    mapping: Mapping,
    calendar: GoogleCalendar,
    todoist: Todoist,
  ): Promise<boolean> {
    const handled = async (outcome: string, reason: string): Promise<true> => {
      await this.state.audit(delivery.profile, `todoist_recurring_occurrence_reschedule_${outcome}`, {
        taskId: task.id, masterEventId: mapping.masterEventId, eventId: mapping.activeInstanceId, reason,
      });
      return true;
    };
    const { masterEventId } = mapping;
    const nextDue = taskDateTime(task) || task.due?.date;
    const oldTaskDue = oldTask && (taskDateTime(oldTask) || oldTask.due?.date);
    const oldDue = oldTaskDue && (!mapping.syncedDue
      || sameOccurrenceStart(oldTaskDue, mapping.syncedDue)
      || sameOccurrenceStart(oldTaskDue, mapping.activeEffectiveStart)
      || sameOccurrenceStart(oldTaskDue, mapping.originalStart))
      ? oldTaskDue : mapping.syncedDue || oldTaskDue || mapping.activeEffectiveStart || mapping.originalStart;
    const priorTask = oldTask && sameOccurrenceStart(oldTaskDue, oldDue) ? oldTask : (oldDue ? { ...task, due: { ...task.due,
      ...(task.due?.datetime ? { datetime: oldDue, date: undefined } : { date: oldDue, datetime: undefined }),
    } } : undefined);
    if (!masterEventId || !nextDue || !task.due?.is_recurring
      || !oldDue || !priorTask?.due?.is_recurring
      || mapping.profile !== delivery.profile || mapping.taskId !== task.id
      || task.project_id !== profiles[delivery.profile].todoistProjectId
      || !task.due?.is_recurring) return false;
    if (sameOccurrenceStart(oldDue, nextDue)) {
      return false;
    }

    const master = await calendar.getEvent(masterEventId);
    const changes = providerRecurrenceChanges(task, master, mapping.syncBaseline, mapping);
    const oldDueInstant = occurrenceDueInstant(oldDue, priorTask.due?.timezone || master.start?.timeZone);
    const nextDueInstant = occurrenceDueInstant(nextDue, task.due?.timezone || master.start?.timeZone);
    if (!Number.isFinite(oldDueInstant) || !Number.isFinite(nextDueInstant)
      || typeof calendar.listInstancesInWindow !== "function") return false;
    const day = 86_400_000;
    const evidenceDues = [...new Set([oldDue, nextDue, mapping.activeEffectiveStart, mapping.originalStart]
      .filter((value): value is string => Boolean(value)))];
    const evidenceInstants = evidenceDues.map(value => occurrenceDueInstant(value,
      task.due?.timezone || priorTask.due?.timezone || master.start?.timeZone)).filter(Number.isFinite);
    const inventories = await Promise.all([...new Set([oldDueInstant, nextDueInstant, ...evidenceInstants])].map(instant =>
      calendar.listInstancesInWindow(masterEventId,
        new Date(instant - day).toISOString(), new Date(instant + day).toISOString())));
    const explicitExceptions = calendar.listExplicitSeriesExceptions
      ? await calendar.listExplicitSeriesExceptions(masterEventId) : [];
    const relevantExceptions = explicitExceptions.filter(event => event.recurringEventId === masterEventId
      && event.status === "confirmed"
      && [oldDue, nextDue, mapping.activeEffectiveStart, mapping.originalStart]
        .some(value => value && (sameOccurrenceStart(recurrenceOriginalStart(event), value)
          || sameOccurrenceStart(eventEffectiveStart(event), value))));
    const inventory = [...new Map([...inventories.flat(), ...relevantExceptions].map(event => [event.id, event])).values()];
    const matchesOldDue = inventory.filter(event => event.status === "confirmed"
      && event.recurringEventId === masterEventId && startsMatch(event, priorTask));
    const matchesCurrentDue = inventory.filter(event => event.status === "confirmed"
      && event.recurringEventId === masterEventId && startsMatch(event, task));
    const matchesOldOriginal = inventory.filter(event => event.status === "confirmed"
      && event.recurringEventId === masterEventId
      && [oldDue, mapping.originalStart].some(value => sameOccurrenceStart(recurrenceOriginalStart(event), value)));
    const dueInstances = matchesOldDue.length === 1 ? matchesOldDue
      : matchesOldDue.length === 0 && matchesCurrentDue.length === 1 ? matchesCurrentDue
        : matchesOldDue.length === 0 && matchesCurrentDue.length === 0 && matchesOldOriginal.length === 1
          ? matchesOldOriginal : [];
    let current: CalendarEvent | undefined = dueInstances.length === 1
      ? await calendar.getEvent(dueInstances[0].id) : undefined;
    if (!current) return false;
    const originalStart = recurrenceOriginalStart(current);
    const activeEffectiveStart = eventEffectiveStart(current);
    if (!originalStart || !activeEffectiveStart
      || dueInstances.length === 1 && current.etag !== dueInstances[0].etag) return false;
    const resolvedMapping: Mapping = { ...mapping, activeInstanceId: current.id,
      originalStart, activeEffectiveStart };
    const dueAlreadyMapped = sameOccurrenceStart(activeEffectiveStart, nextDue);
    if (dueAlreadyMapped ? sameOccurrenceStart(activeEffectiveStart, originalStart) : false) return false;
    const oldCadenceMatches = sameTodoistOccurrenceCadence(priorTask, task, master, originalStart);
    if ((priorTask.due?.string && !oldCadenceMatches)
      || priorTask.is_completed || priorTask.completed_at || priorTask.is_deleted) return false;
    const masterShared = master.extendedProperties?.shared;
    const legacyTextMatches = Boolean(masterShared?.todoistRecurrence
      && masterShared.todoistRecurrence === todoistRecurrenceKey(task));
    if (!changes && !oldCadenceMatches && (!legacyTextMatches || isCalendarNativeSeries(mapping))) return false;
    if (dueAlreadyMapped) {
      // A synced exception can sit outside its master cadence. A matching
      // echo is already resolved. Other edits keep their normal route.
      if (masterShared?.taskId === task.id && isMappedOccurrence(resolvedMapping, current)
        && occurrenceStateMatches(current, task)) {
        const nextMapping = { ...resolvedMapping, activeEffectiveStart, syncedDue: activeEffectiveStart,
          updatedAt: new Date().toISOString() };
        await this.persistProviderMapping(nextMapping, todoist);
        await this.state.audit(delivery.profile, "todoist_recurring_occurrence_rescheduled", {
          taskId: task.id, masterEventId, eventId: current.id, originalStart,
          effectiveStart: activeEffectiveStart, recoveredAppliedWrite: true,
        });
        return true;
      }
      return false;
    }
    const currentStart = eventEffectiveStart(current);
    const currentEnd = current.end?.dateTime || current.end?.date;
    const alreadyApplied = startsMatch(current, task);
    if (mapping.profile !== delivery.profile || mapping.taskId !== task.id
      || task.project_id !== profiles[delivery.profile].todoistProjectId
      || task.is_deleted || task.is_completed || task.completed_at
      || master.id !== masterEventId || master.status !== "confirmed" || master.recurringEventId
      || masterShared?.taskId !== task.id || masterShared.syncHistoryOnly === "true"
      || (masterShared.syncTaskId && masterShared.syncTaskId !== task.id)
      || (masterShared.syncProfile && masterShared.syncProfile !== delivery.profile)
      || (masterShared.syncCalendarId && masterShared.syncCalendarId !== profiles[delivery.profile].calendarId)
      || (masterShared.syncMasterEventId && masterShared.syncMasterEventId !== masterEventId)
      || !isMappedOccurrence(resolvedMapping, current) || !currentStart || !currentEnd || !current.etag) {
      return handled("unsupported", "provider_occurrence_identity_or_version_changed");
    }

    const previousDueVerified = sameOccurrenceStart(oldDue, activeEffectiveStart) || sameOccurrenceStart(oldDue, currentStart);
    // An explicit due edit can follow matching series edits on both providers
    // before their shared baseline catches up. Verify the live master below.
    if (changes?.todoistChanged && !(oldCadenceMatches && previousDueVerified)) return false;
    if (changes?.calendarChanged && !(oldCadenceMatches && previousDueVerified)) {
      return handled("deferred", "calendar_series_changed");
    }
    const isFiniteRule = finiteCalendarRuleCandidate(master);
    if (isFiniteRule) {
      const zone = await this.verifiedCalendarRecurrenceTimeZone(delivery.profile, calendar, todoist, master, {
        seriesId: mapping.seriesId || master.iCalUID || master.id, masterEventId, taskId: task.id,
      });
      const recurrence = zone && typeof calendar.listInstances === "function"
        ? await verifiedCalendarOwnedRecurrence(master, await calendar.listInstances(master.id), zone,
          calendar.listExplicitSeriesExceptions?.bind(calendar)) : undefined;
      if (!recurrence || !matchesCalendarOwnedRecurringRule(task, recurrence, zone)) {
        return handled("unsupported", "finite_recurrence_or_active_occurrence_unverified");
      }
    } else if (!todoistMatchesCalendarCadence(task, master, originalStart)) {
      return handled("unsupported", "recurrence_or_identity_changed");
    }

    // When old_item is absent, a due that belongs to another occurrence may
    // be Todoist's native completion advance. Leave it to the completion path.
    const zone = current.start?.timeZone || master.start?.timeZone || task.due.timezone;
    const dueMs = occurrenceDueInstant(nextDue, zone);
    if (!Number.isFinite(dueMs)) return handled("unsupported", "invalid_due_boundary");
    if ((!previousDueVerified || !explicitUpdate || !oldTask) && !alreadyApplied) {
      const day = 86_400_000;
      const instances = await calendar.listInstancesInWindow(master.id,
        new Date(dueMs - day).toISOString(), new Date(dueMs + day).toISOString());
      const anotherOccurrence = instances.some(instance => instance.id !== current.id
        && instance.recurringEventId === master.id
        && (startsMatch(instance, task) || sameOccurrenceStart(recurrenceOriginalStart(instance), nextDue)));
      if (anotherOccurrence) return handled("deferred", "due_matches_another_occurrence");
    }
    if (occurrenceTimingWinner(resolvedMapping, current, task) === "calendar") {
      return handled("deferred", "calendar_occurrence_timing_has_priority");
    }
    if (!modeAllowsMutations(delivery, await this.state.mutationAllowed(delivery.profile))) {
      return handled("suppressed", "mutations_disabled");
    }
    if (await this.calendarMutationBlockedByCompletion(delivery, current.id)) return true;

    const currentIsAllDay = Boolean(current.start?.date && !current.start.dateTime);
    let start: CalendarEvent["start"];
    let end: CalendarEvent["end"];
    const nextIsAllDay = /^\d{4}-\d{2}-\d{2}$/.test(nextDue);
    if (currentIsAllDay && nextIsAllDay && current.start?.date && current.end?.date && !current.end.dateTime) {
      const dayDelta = Math.round((Date.parse(`${current.end.date}T00:00:00Z`)
        - Date.parse(`${current.start.date}T00:00:00Z`)) / 86_400_000);
      if (!Number.isFinite(dayDelta) || dayDelta < 1 || !Number.isFinite(Date.parse(nextDue))) return handled("unsupported", "invalid_all_day_occurrence_boundaries");
      const nextEnd = new Date(Date.parse(`${nextDue}T00:00:00Z`) + dayDelta * 86_400_000)
        .toISOString().slice(0, 10);
      start = { date: nextDue };
      end = { date: nextEnd };
    } else if (!currentIsAllDay && !nextIsAllDay && current.start?.dateTime && current.end?.dateTime) {
      const duration = Date.parse(current.end.dateTime) - Date.parse(current.start.dateTime);
      if (!Number.isFinite(duration) || duration <= 0) return handled("unsupported", "invalid_timed_occurrence_boundaries");
      start = { dateTime: hasOffset(nextDue) ? nextDue : new Date(dueMs).toISOString(),
        ...(zone ? { timeZone: zone } : {}) };
      end = { dateTime: new Date(dueMs + duration).toISOString(),
        ...(current.end.timeZone || zone ? { timeZone: current.end.timeZone || zone } : {}) };
    } else {
      return handled("unsupported", "date_shape_conversion_not_supported");
    }

    try {
      await verifyCalendarDeltaTaskUnchanged(todoist, task);
      const updated = alreadyApplied ? current
        : await calendar.upsertEventIfUnchanged({
          ...current, start, end, summary: undefined, description: undefined,
        }, current.id, current.etag);
      if (!alreadyApplied) await this.state.recordMutation(delivery.profile);
      const [readback, masterReadback] = await Promise.all([
        calendar.getEvent(current.id), calendar.getEvent(master.id),
      ]);
      const sameMasterSchedule = JSON.stringify(masterReadback.recurrence) === JSON.stringify(master.recurrence)
        && JSON.stringify(masterReadback.start) === JSON.stringify(master.start);
      if (updated.id !== current.id || !isMappedOccurrence(resolvedMapping, readback) || !startsMatch(readback, task)
        || !sameOccurrenceStart(readback.end?.dateTime || readback.end?.date, end?.dateTime || end?.date)
        || masterReadback.id !== master.id || !sameMasterSchedule) {
        throw new Error("Calendar recurring instance reschedule readback mismatch");
      }
      await verifyCalendarDeltaTaskUnchanged(todoist, task);
      const effectiveStart = eventEffectiveStart(readback);
      const nextMapping = { ...resolvedMapping, activeEffectiveStart: effectiveStart, syncedDue: effectiveStart,
        updatedAt: new Date().toISOString() };
      const persisted = await this.persistProviderMapping(nextMapping, todoist);
      if (isCalendarNativeSeries(mapping) && mapping.syncBaseline
        && (normalizedText(masterReadback.summary) !== normalizedText(task.content)
          || normalizedDescription(masterReadback.description) !== normalizedDescription(task.description))) {
        // The occurrence write advanced the comment revision, but the
        // pending metadata edits must still resolve against their prior
        // shared baseline, not the freshly observed provider values.
        const metadataMapping = { ...nextMapping, projectCommentId: persisted.projectCommentId,
          mappingRevision: persisted.mappingRevision, updatedAt: persisted.updatedAt };
        const metadataMaster = await calendar.getEvent(master.id);
        if (metadataMaster.summary !== masterReadback.summary
          || metadataMaster.description !== masterReadback.description
          || metadataMaster.status !== masterReadback.status
          || JSON.stringify(metadataMaster.recurrence) !== JSON.stringify(masterReadback.recurrence)
          || JSON.stringify(metadataMaster.start) !== JSON.stringify(masterReadback.start)) {
          throw new SafeProviderReplayError("Calendar master changed before recurring metadata reconciliation");
        }
        await this.reconcileCalendarOwnedMetadata(delivery, metadataMapping, metadataMaster, task, calendar, todoist, readback);
      }
      await this.state.audit(delivery.profile, "todoist_recurring_occurrence_rescheduled", {
        taskId: task.id, masterEventId, eventId: current.id, originalStart,
        effectiveStart, recoveredAppliedWrite: alreadyApplied,
      });
      return true;
    } catch (error) {
      throw new SafeProviderReplayError(`Calendar occurrence reschedule needs retry for task ${task.id}`, { cause: error });
    }
  }

  async providerMappings(profile: Profile, todoist?: Todoist): Promise<Mapping[]> {
    const client = todoist || (await this.clients(profile)).todoist;
    if (!this.providerCommentReaderAvailable(client)) {
      if (this.isLegacyTestAdapter(client)) return await this.state.listMappings?.(profile) || [];
      throw new Error("Todoist project comment correlation API unavailable");
    }
    const providerMappings = await this.providerCommentMappings(profile, client);
    const resolvedProviderMappings = await Promise.all(providerMappings.map(mapping =>
      this.resolveCurrentOccurrence(profile, mapping, client)));
    if (!this.isLegacyTestAdapter(client)) return resolvedProviderMappings;
    // Legacy fake adapters in unit tests retain compatibility with seeded
    // state. Runtime Todoist clients never read these rows.
    const legacy = await this.state.listMappings?.(profile) || [];
    const providerTasks = new Set(resolvedProviderMappings.map(mapping => mapping.taskId));
    const providerEvents = new Set(resolvedProviderMappings.flatMap(mapping =>
      [mapping.eventId, mapping.masterEventId, mapping.activeInstanceId].filter((id): id is string => Boolean(id))));
    return [...resolvedProviderMappings, ...legacy.filter(mapping =>
      !providerTasks.has(mapping.taskId) && !providerEvents.has(mapping.eventId))];
  }

  async providerMappingByTask(profile: Profile, taskId: string, todoist?: Todoist,
    resolveOccurrence = true): Promise<Mapping | undefined> {
    const client = todoist || (await this.clients(profile)).todoist;
    if (!this.providerCommentReaderAvailable(client)) {
      if (this.isLegacyTestAdapter(client)) {
        const legacy = await this.legacyMappingByTask(profile, taskId);
        return legacy && resolveOccurrence ? this.resolveCurrentOccurrence(profile, legacy, client) : legacy;
      }
      throw new Error("Todoist project comment correlation API unavailable");
    }
    const candidates = (await this.providerCommentMappings(profile, client)).filter(mapping => mapping.taskId === taskId);
    if (!candidates.length) {
      const legacy = this.isLegacyTestAdapter(client) ? await this.legacyMappingByTask(profile, taskId) : undefined;
      return legacy && resolveOccurrence ? this.resolveCurrentOccurrence(profile, legacy, client) : legacy;
    }
    candidates.sort((a, b) => (b.mappingRevision || 0) - (a.mappingRevision || 0)
      || Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    const latest = candidates[0];
    const peers = candidates.filter(mapping => (mapping.mappingRevision || 0) === (latest.mappingRevision || 0)
      && Date.parse(mapping.updatedAt) === Date.parse(latest.updatedAt));
    const identities = new Set(peers.map(mapping => JSON.stringify([mapping.eventId, mapping.masterEventId, mapping.seriesId])));
    if (identities.size > 1) {
      await this.state.audit(profile, "todoist_provider_mapping_correlation_ambiguous", { taskId, candidateCount: peers.length });
      throw new Error(`Todoist task ${taskId} has conflicting provider mapping comments`);
    }
    return resolveOccurrence ? this.resolveCurrentOccurrence(profile, latest, client) : latest;
  }

  /** Active occurrence identity is derived for the live operation that needs
   * it. Provider comments and operational storage retain only series identity. */
  private async resolveCurrentOccurrence(profile: Profile, mapping: Mapping, todoist: Todoist,
    occurrenceHint?: string): Promise<Mapping> {
    if (!mapping.masterEventId || !mapping.seriesId || typeof todoist.getTask !== "function") return mapping;
    const { calendar } = await this.clients(profile);
    if (typeof calendar.listInstancesInWindow !== "function") return mapping;
    let task: TodoistTask;
    try { task = await todoist.getTask(mapping.taskId); }
    catch (error) {
      if ([404, 410].includes(Number((error as { status?: number }).status))) return mapping;
      throw error;
    }
    const currentDue = taskDateTime(task) || task.due?.date;
    if (task.id !== mapping.taskId || task.project_id !== profiles[profile].todoistProjectId
      || !task.due?.is_recurring || !currentDue) return mapping;
    let master: CalendarEvent;
    try { master = await calendar.getEvent(mapping.masterEventId); }
    catch (error) {
      if ([404, 410].includes(Number((error as { status?: number }).status))) return mapping;
      throw error;
    }
    if (master.id !== mapping.masterEventId || master.status === "cancelled" || !master.recurrence?.length) return mapping;
    const targets = [...new Set([occurrenceHint, mapping.syncedDue, currentDue]
      .filter((value): value is string => Boolean(value)))];
    for (const target of targets) {
      const instances = await listBoundedRecurrenceInstances(calendar, master.id, target);
      const candidates = instances.filter(event => event.recurringEventId === master.id
        && event.status === "confirmed"
        && (sameOccurrenceStart(recurrenceOriginalStart(event), target)
          || sameOccurrenceStart(eventEffectiveStart(event), target)));
      if (candidates.length !== 1) continue;
      const listed = candidates[0];
      let live: CalendarEvent;
      try {
        live = await calendar.getEvent(listed.id);
      } catch (error) {
        // A bounded list can race an instance disappearing or being
        // cancelled. That is not proof of a current occurrence; retain the
        // stable series mapping and let the caller's ordinary path decide.
        if ([404, 410].includes(Number((error as { status?: number }).status))) continue;
        throw error;
      }
      if (live.id !== listed.id || live.etag !== listed.etag || live.status !== "confirmed"
        || live.recurringEventId !== master.id
        || !(sameOccurrenceStart(recurrenceOriginalStart(live), target)
          || sameOccurrenceStart(eventEffectiveStart(live), target))) continue;
      return { ...mapping, activeInstanceId: live.id,
        originalStart: recurrenceOriginalStart(live), activeEffectiveStart: eventEffectiveStart(live) };
    }
    return mapping;
  }

  /** Repair a Todoist due that points at a moved Calendar exception's original
   * slot. Resolve the exception from a bounded live instance read and update
   * only Todoist's due; completion progress is never written to Calendar or
   * either provider correlation. */
  private async reconcileMovedOccurrenceDue(
    profile: Profile, task: TodoistTask, master: CalendarEvent, mapping: Mapping,
    calendar: GoogleCalendar, todoist: Todoist,
  ): Promise<boolean> {
    const due = taskDateTime(task) || task.due?.date;
    if (!due || !task.due?.is_recurring || !master.etag || !master.recurrence?.length
      || mapping.profile !== profile || mapping.taskId !== task.id
      || mapping.projectId !== task.project_id || mapping.masterEventId !== master.id
      || task.project_id !== profiles[profile].todoistProjectId
      || !(mapping.seriesId === task.id || mapping.seriesId === (master.iCalUID || master.id))
      || typeof calendar.listInstancesInWindow !== "function") return false;
    const dueInstant = occurrenceDueInstant(due, task.due.timezone || master.start?.timeZone);
    if (!Number.isFinite(dueInstant)) return false;
    const day = 86_400_000;
    const instances = await calendar.listInstancesInWindow(master.id,
      new Date(dueInstant - 366 * day).toISOString(), new Date(dueInstant + 366 * day).toISOString());
    const cadenceMatchesAtDue = todoistMatchesCalendarCadence(task, master);
    const exceptionMatches = instances.filter(event => event.status === "confirmed"
      && event.recurringEventId === master.id
      && sameOccurrenceStart(recurrenceOriginalStart(event), due)
      && !sameOccurrenceStart(recurrenceOriginalStart(event), eventEffectiveStart(event)));
    let exception: CalendarEvent | undefined = exceptionMatches.length === 1 ? exceptionMatches[0] : undefined;
    let advancedFromMovedException = false;
    if (!exception && !cadenceMatchesAtDue && mapping.syncBaseline) {
      // A native Todoist completion after a Calendar-moved occurrence can
      // advance from the moved date, which shifts an interval rule off the
      // Calendar's immutable phase. Recover only when the shared baseline
      // fingerprints one exact moved exception and the live due is precisely
      // one native interval after its effective start. This needs no history
      // scan or stored active-occurrence pointer; ambiguous/user-edited state
      // remains untouched.
      const timeZone = task.due?.timezone || master.start?.timeZone;
      const weeklyInterval = (() => {
        if (master.recurrence?.length !== 1) return undefined;
        const fields = new Map(master.recurrence[0].replace(/^RRULE:/, "").split(";")
          .map(part => part.split("=", 2) as [string, string]));
        if (fields.get("FREQ") !== "WEEKLY" || fields.has("COUNT") || fields.has("UNTIL")) return undefined;
        const interval = Number(fields.get("INTERVAL") || "1");
        return Number.isInteger(interval) && interval > 1 ? interval : undefined;
      })();
      const currentLocal = timeZone ? localDateTime(due, timeZone) : due;
      const matchesBaseline = (event: CalendarEvent): boolean => {
        const effective = eventEffectiveStart(event);
        const original = recurrenceOriginalStart(event);
        if (!effective || !original || sameOccurrenceStart(effective, original)
          || !todoistMatchesCalendarCadence(task, master, original)) return false;
        const priorTask: TodoistTask = { ...task, due: {
          ...task.due!, ...(effective.includes("T") ? { datetime: effective, date: undefined } : { date: effective, datetime: undefined }),
        } };
        const prior = providerSyncBaseline(priorTask, event, master);
        return JSON.stringify(prior.todoist) === JSON.stringify(mapping.syncBaseline!.todoist)
          && JSON.stringify(prior.calendar) === JSON.stringify(mapping.syncBaseline!.calendar);
      };
      const baselineExceptions = instances.filter(event => event.status === "confirmed"
        && event.recurringEventId === master.id && matchesBaseline(event));
      if (weeklyInterval && baselineExceptions.length === 1 && timeZone) {
        const candidateException = baselineExceptions[0];
        const effective = eventEffectiveStart(candidateException)!;
        const effectiveLocal = localDateTime(effective, timeZone);
        const expectedLocal = `${addDays(effectiveLocal.slice(0, 10), weeklyInterval * 7)}${effectiveLocal.length > 10 ? effectiveLocal.slice(10) : ""}`;
        if (currentLocal === expectedLocal) {
          exception = candidateException;
          advancedFromMovedException = true;
        }
      }
    }
    if (!exception || exceptionMatches.length > 1
      || !cadenceMatchesAtDue && !advancedFromMovedException) return false;
    const exceptionOriginal = recurrenceOriginalStart(exception);
    const nextCandidates = instances.filter(event => event.status === "confirmed"
      && event.recurringEventId === master.id
      && Boolean(recurrenceOriginalStart(event))
      && compareLogicalStarts(recurrenceOriginalStart(event)!, exceptionOriginal!) > 0
      && sameOccurrenceStart(recurrenceOriginalStart(event), eventEffectiveStart(event)));
    if (!nextCandidates.length) return false;
    const firstStart = nextCandidates.reduce((first, event) =>
      compareLogicalStarts(recurrenceOriginalStart(event)!, first) < 0
        ? recurrenceOriginalStart(event)! : first, recurrenceOriginalStart(nextCandidates[0])!);
    const nextMatches = nextCandidates.filter(event =>
      sameOccurrenceStart(recurrenceOriginalStart(event), firstStart));
    if (nextMatches.length !== 1) return false;
    const candidate = nextMatches[0];
    if (advancedFromMovedException && instances.some(event => event.status === "confirmed"
      && event.recurringEventId === master.id && startsMatch(event, task))) return false;
    if (!candidate.etag || normalizedText(task.content) !== normalizedText(candidate.summary)
      || normalizedDescription(task.description) !== normalizedDescription(candidate.description)) return false;
    const shared = master.extendedProperties?.shared || {};
    if (shared.syncTaskId !== task.id || shared.syncProfile !== profile
      || shared.syncCalendarId !== profiles[profile].calendarId
      || shared.syncMasterEventId !== master.id || shared.syncSeriesId !== mapping.seriesId) return false;
    if (await this.state.syncBlocked(profile, { taskId: task.id, eventId: master.id })
      || !await this.state.mutationAllowed(profile)) return false;
    const [liveTask, liveMaster, liveException, liveCandidate, liveMapping] = await Promise.all([
      todoist.getTask(task.id), calendar.getEvent(master.id), calendar.getEvent(exception.id),
      calendar.getEvent(candidate.id), this.providerMappingByTask(profile, task.id, todoist),
    ]);
    if (!sameCalendarDeltaTaskEvidence(task, liveTask) || liveMaster.etag !== master.etag
      || liveException.etag !== exception.etag || liveCandidate.etag !== candidate.etag
      || liveException.recurringEventId !== master.id || liveException.status !== "confirmed"
      || !sameOccurrenceStart(recurrenceOriginalStart(liveException), advancedFromMovedException ? exceptionOriginal : due)
      || sameOccurrenceStart(recurrenceOriginalStart(liveException), eventEffectiveStart(liveException))
      || liveCandidate.recurringEventId !== master.id || liveCandidate.status !== "confirmed"
      || !sameOccurrenceStart(recurrenceOriginalStart(liveCandidate), firstStart)
      || !sameOccurrenceStart(recurrenceOriginalStart(liveCandidate), eventEffectiveStart(liveCandidate))
      || liveMapping?.masterEventId !== master.id || liveMapping?.taskId !== task.id
      || liveMapping?.seriesId !== mapping.seriesId || liveMapping?.mappingRevision !== mapping.mappingRevision
      || !await this.state.mutationAllowed(profile)) return false;
    const updated = await todoist.updateRecurringOccurrence(liveTask, toTodoistTask(liveCandidate));
    if (updated.id !== task.id || updated.project_id !== task.project_id || updated.is_deleted
      || updated.is_completed || updated.completed_at || !updated.due?.is_recurring
      || updated.due.string !== task.due.string || !startsMatch(liveCandidate, updated)
      || !todoistMatchesCalendarCadence(updated, liveMaster)
      || normalizedText(updated.content) !== normalizedText(liveCandidate.summary)
      || normalizedDescription(updated.description) !== normalizedDescription(liveCandidate.description)) {
      throw new SafeProviderReplayError("Todoist did not retain the verified Calendar exception successor due");
    }
    await this.state.recordMutation(profile);
    await this.state.audit(profile, advancedFromMovedException
      ? "calendar_moved_exception_native_advance_repaired" : "calendar_exception_native_due_repaired", {
      taskId: task.id, masterEventId: master.id, exceptionId: exception.id, successorId: candidate.id,
    });
    return true;
  }

  private async verifyTodoistSeriesPair(
    profile: Profile, taskId: string, masterEventId: string, calendar: GoogleCalendar, todoist: Todoist,
    previous: { taskUpdatedAt?: string; masterUpdated?: string; mapping?: Mapping;
      onDiagnostic?: (outcome: "unsupported" | "unverified", reasons: string[]) => void } = {},
  ): Promise<RecurrenceReconciliationOutcome> {
    let task: TodoistTask;
    let master: CalendarEvent;
    try {
      [task, master] = await Promise.all([todoist.getTask(taskId), calendar.getEvent(masterEventId)]);
    } catch (error) {
      if ([404, 410].includes(Number((error as { status?: number }).status))) {
        await this.state.audit(profile, "calendar_recurrence_reconciliation_unverified", {
          taskId, masterEventId, reasons: ["provider_object_missing"],
        });
        previous.onDiagnostic?.("unverified", ["provider_object_missing"]);
        return "unverified";
      }
      throw error;
    }
    let mapping = await this.providerMappingByTask(profile, taskId, todoist);
    const shared = master.extendedProperties?.shared || {};
    const expectedRule = todoistRecurrenceToRrule(task);
    const projectId = profiles[profile].todoistProjectId;
    const calendarId = profiles[profile].calendarId;
    const exactSeriesId = Boolean(mapping?.seriesId
      && (mapping.seriesId === taskId || mapping.seriesId === (master.iCalUID || master.id)));
    let exactMappingEvent = Boolean(mapping?.eventId === master.id);
    const exactMasterCorrelation = Boolean(mapping && shared.syncSchemaVersion === "2"
      && shared.syncProfile === profile && shared.syncCalendarId === calendarId
      && shared.taskId === taskId && shared.syncTaskId === taskId
      && shared.syncEventId === master.id && shared.syncMasterEventId === master.id
      && mapping?.seriesId === shared.syncSeriesId);
    // Older project comments sometimes stored the current occurrence as
    // eventId. Accept that shape only when the stable series correlation and
    // the live occurrence are independently verified, then rewrite the
    // comment into the stable master-only form.
    if (!exactMappingEvent && mapping && exactSeriesId && exactMasterCorrelation
      && mapping.eventId === mapping.activeInstanceId && mapping.activeInstanceId
      && mapping.profile === profile && mapping.projectId === projectId
      && mapping.taskId === taskId && mapping.masterEventId === master.id) {
      const due = taskDateTime(task) || task.due?.date;
      const originalStart = mapping.originalStart;
      const effectiveStart = mapping.activeEffectiveStart;
      const active = await calendar.getEvent(mapping.activeInstanceId).catch(() => undefined);
      if (active && active.id === mapping.eventId && active.status === "confirmed"
        && active.recurringEventId === master.id
        && sameOccurrenceStart(recurrenceOriginalStart(active), originalStart)
        && sameOccurrenceStart(eventEffectiveStart(active), effectiveStart)
        && startsMatch(active, task) && due
        && sameOccurrenceStart(eventEffectiveStart(active), due)) {
        const { activeInstanceId: _activeInstanceId, activeEffectiveStart: _activeEffectiveStart,
          originalStart: _originalStart, ...stableMapping } = mapping;
        mapping = await this.persistProviderMapping({ ...stableMapping, eventId: master.id }, todoist,
          undefined, mapping);
        exactMappingEvent = mapping.eventId === master.id;
      }
    }
    const reasons: string[] = [];
    if (task.project_id !== projectId || mapping?.profile !== profile || mapping?.projectId !== projectId
      || mapping?.taskId !== taskId || mapping?.masterEventId !== masterEventId) reasons.push("mapping_identity_mismatch");
    if (!task.due?.is_recurring || master.status === "cancelled" || !master.recurrence?.length)
      reasons.push("recurrence_object_not_live");
    let recurrenceMatches = calendarRecurrenceMatchesTodoist(master, task);
    let finiteBoundaryMismatch = false;
    if (!recurrenceMatches && (expectedRule || finiteCalendarRuleCandidate(master)) && task.due?.is_recurring
      && typeof calendar.listInstancesInWindow === "function") {
      // The task due may be the effective date of a moved Calendar exception,
      // while recurrence identity remains its historical originalStartTime.
      // Compare the rule at that exact live occurrence before declaring drift.
      const due = taskDateTime(task) || task.due?.date;
      if (due) {
        let zone = master.start?.timeZone || task.due.timezone;
        let instances: CalendarEvent[];
        if (finiteCalendarRuleCandidate(master, zone) && typeof calendar.listInstances === "function")
          instances = await calendar.listInstances(master.id);
        else instances = await listBoundedRecurrenceInstances(calendar, master.id, due);
        const candidates = instances.filter(instance => instance.status === "confirmed"
          && instance.recurringEventId === master.id && startsMatch(instance, task));
        if (candidates.length === 1) {
          const listed = candidates[0];
          const active = await calendar.getEvent(listed.id);
          if (active.id === listed.id && active.etag === listed.etag
            && active.status === "confirmed" && active.recurringEventId === master.id
            && sameOccurrenceStart(recurrenceOriginalStart(active), recurrenceOriginalStart(listed))) {
            const [calendarTimeZone, todoistTimeZone] = await Promise.all([
              zone ? Promise.resolve(zone) : calendar.getTimeZone(), todoist.getTimeZone(),
            ]);
            if (calendarTimeZone === todoistTimeZone) {
              const recurrence = await verifiedCalendarOwnedRecurrence(master, instances, calendarTimeZone,
                calendar.listExplicitSeriesExceptions?.bind(calendar));
              recurrenceMatches = Boolean(recurrence
                && matchesCalendarOwnedRecurringRuleAtOccurrence(task, active, recurrence, calendarTimeZone));
              finiteBoundaryMismatch = Boolean(!recurrenceMatches && recurrence
                && finiteWeeklyCalendarRuleCandidate(master, calendarTimeZone)
                && matchesCalendarOwnedFiniteWeeklyCadenceAtOccurrence(task, active, recurrence, calendarTimeZone));
            }
          }
        }
      }
    }
    if (!recurrenceMatches) reasons.push("recurrence_rule_mismatch");
    if (!exactSeriesId || !exactMappingEvent || !exactMasterCorrelation) reasons.push("provider_correlation_mismatch");
    if (reasons.length) {
      if (finiteBoundaryMismatch && reasons.length === 1 && reasons[0] === "recurrence_rule_mismatch") {
        await this.state.audit(profile, "todoist_recurrence_finite_boundary_not_mirrored", {
          taskId, masterEventId, existingMirrorPreserved: true,
          outcome: "unsupported", nonBlocking: true,
        });
        previous.onDiagnostic?.("unsupported", ["finite_boundary_not_mirrored"]);
        return "unsupported";
      }
      if (task.due?.is_recurring && !expectedRule
        && reasons.length === 1 && reasons[0] === "recurrence_rule_mismatch") {
        await this.state.audit(profile, "todoist_recurrence_unsupported_rule", {
          taskId, masterEventId, existingMirrorPreserved: true,
          outcome: "unsupported", nonBlocking: true,
        });
        previous.onDiagnostic?.("unsupported", ["unsupported_rule"]);
        return "unsupported";
      }
      await this.state.audit(profile, "calendar_recurrence_reconciliation_unverified", {
        taskId, masterEventId, reasons, reason: reasons.join(","),
      });
      previous.onDiagnostic?.("unverified", reasons);
      return "unverified";
    }
    const mappingState = (value: Mapping | undefined): string => value ? JSON.stringify({
      profile: value.profile, projectId: value.projectId, calendarId: value.calendarId,
      taskId: value.taskId, eventId: value.eventId, seriesId: value.seriesId,
      masterEventId: value.masterEventId,
      todoistPhaseBVersion: value.todoistPhaseBVersion,
      metadataBaseline: mirroredMetadataBaseline(value), syncedDue: value.syncedDue,
      syncBaseline: value.syncBaseline ? {
        version: value.syncBaseline.version, todoist: value.syncBaseline.todoist, calendar: value.syncBaseline.calendar,
      } : undefined,
    }) : "missing";
    const repaired = previous.taskUpdatedAt !== task.updated_at
      || previous.masterUpdated !== master.updated
      || mappingState(previous.mapping) !== mappingState(mapping);
    return repaired ? "repaired" : "converged";
  }

  private async recurrenceControlOutcome(
    _profile: Profile, _ids: { taskId?: string; eventId?: string },
  ): Promise<RecurrenceReconciliationOutcome> {
    return "blocked";
  }

  async providerMappingByEvent(profile: Profile, eventId: string, todoist?: Todoist): Promise<Mapping | undefined> {
    const client = todoist || (await this.clients(profile)).todoist;
    if (!this.providerCommentReaderAvailable(client)) {
      if (this.isLegacyTestAdapter(client)) return this.legacyMappingByEvent(profile, eventId);
      throw new Error("Todoist project comment correlation API unavailable");
    }
    const candidates = (await this.providerCommentMappings(profile, client)).filter(mapping =>
      mapping.eventId === eventId || mapping.masterEventId === eventId || mapping.activeInstanceId === eventId);
    if (!candidates.length) {
      return this.isLegacyTestAdapter(client) ? this.legacyMappingByEvent(profile, eventId) : undefined;
    }
    candidates.sort((a, b) => (b.mappingRevision || 0) - (a.mappingRevision || 0)
      || Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    const latest = candidates[0];
    const peers = candidates.filter(mapping => (mapping.mappingRevision || 0) === (latest.mappingRevision || 0)
      && Date.parse(mapping.updatedAt) === Date.parse(latest.updatedAt));
    const identities = new Set(peers.map(mapping => JSON.stringify([mapping.taskId, mapping.masterEventId, mapping.seriesId])));
    if (identities.size > 1) {
      await this.state.audit(profile, "calendar_provider_mapping_correlation_ambiguous", { eventId, candidateCount: peers.length });
      throw new Error(`Calendar event ${eventId} has conflicting provider mapping comments`);
    }
    return latest;
  }

  private async providerCommentMappings(profile: Profile, todoist: Todoist): Promise<Mapping[]> {
    const projectId = profiles[profile].todoistProjectId;
    let index;
    try {
      index = typeof todoist.getProjectMappingIndex === "function"
        ? await todoist.getProjectMappingIndex(projectId)
        : buildProjectMappingIndex(await todoist.listProjectComments(projectId));
    } catch (error) {
      const status = Number((error as {status?:unknown})?.status);
      throw new ProviderMappingInventoryError(profile, projectId, "list_project_comments",
        Number.isInteger(status) && status >= 400 && status < 600 ? status : undefined, undefined, {cause:error});
    }
    return index.parsed
      .filter(entry => entry.payload.profile === profile
        && entry.payload.projectId === profiles[profile].todoistProjectId)
      .map(mappingFromProjectMappingComment);
  }

  private async legacyMappingByTask(profile: Profile, taskId: string): Promise<Mapping | undefined> {
    if (typeof this.state.getMappingByTask === "function") {
      const mapping = await this.state.getMappingByTask(profile, taskId);
      return mapping?.profile === profile ? mapping : undefined;
    }
    return (await this.state.listMappings?.(profile) || []).find(mapping => mapping.taskId === taskId);
  }

  private async legacyMappingByEvent(profile: Profile, eventId: string): Promise<Mapping | undefined> {
    if (typeof this.state.getMappingByEvent === "function") {
      const direct = await this.state.getMappingByEvent(profile, eventId);
      if (direct?.profile === profile) return direct;
      return (await this.state.listMappings?.(profile) || []).find(mapping =>
        mapping.masterEventId === eventId || mapping.activeInstanceId === eventId);
    }
    return (await this.state.listMappings?.(profile) || []).find(mapping =>
      mapping.eventId === eventId || mapping.masterEventId === eventId || mapping.activeInstanceId === eventId);
  }

  async providerMappingsForCalendarIdentity(
    currentProfile: Profile, eventIds: string[], currentTodoist?: Todoist,
  ): Promise<Mapping[]> {
    const ids = new Set(eventIds.filter(Boolean));
    if(ids.size>1000) throw new Error("Calendar identity ownership lookup exceeded the exact-ID limit");
    const mappings: Mapping[] = [];
    for (const profile of Object.keys(profiles) as Profile[]) {
      const todoist=profile===currentProfile&&currentTodoist
        ? currentTodoist:(await this.clients(profile)).todoist;
      const allowLegacyTestState=this.isLegacyTestAdapter(todoist);
      const providerMappings=this.providerCommentReaderAvailable(todoist)
        ? await this.providerCommentMappings(profile,todoist)
        : allowLegacyTestState&&typeof this.state.listMappings==="function"
          ? await this.state.listMappings(profile):[];
      const exactLegacyMappings=allowLegacyTestState&&typeof this.state.getMappingByEvent==="function"
        ? (await Promise.all([...ids].map(eventId=>readScopedExactState(
          `event-mapping:${profile}:${eventId}`,()=>this.state.getMappingByEvent!(profile,eventId),
        ))))
          .filter((mapping):mapping is Mapping=>Boolean(mapping&&mapping.profile===profile
            &&[mapping.eventId,mapping.masterEventId,mapping.activeInstanceId].some(id=>Boolean(id&&ids.has(id)))))
        : allowLegacyTestState&&typeof this.state.listMappings==="function"
          ? (await this.state.listMappings(profile)).filter(mapping=>[mapping.eventId,mapping.masterEventId,mapping.activeInstanceId]
            .some(id=>Boolean(id&&ids.has(id)))):[];
      // Older mappings can be keyed only by their occurrence ID. A master ID
      // point read cannot establish that no such mapping claims the master.
      const linkedMappings: Mapping[] = [];
      if (allowLegacyTestState && typeof this.state.getRecurrenceLink === "function" && typeof this.state.getMappingByTask === "function") {
        for (const id of ids) {
          const link = await this.state.getRecurrenceLink(profile, id);
          if (!link || ![link.seriesId, link.masterEventId, link.eventId, link.activeInstanceId]
            .some(value => Boolean(value && ids.has(value)))) continue;
          const linked = await this.state.getMappingByTask(profile, link.taskId);
          if (linked?.profile === profile && [linked.eventId, linked.masterEventId, linked.activeInstanceId]
            .some(value => Boolean(value && ids.has(value)))) linkedMappings.push(linked);
        }
      }
      const legacyInventory = allowLegacyTestState && typeof this.state.listMappingsForOwnership === "function"
        ? await this.state.listMappingsForOwnership(profile)
        : allowLegacyTestState && typeof this.state.listMappings === "function"
          ? await this.state.listMappings(profile) : [];
      const legacyCandidates = [...exactLegacyMappings, ...linkedMappings, ...legacyInventory.filter(mapping =>
        mapping.profile === profile && [mapping.eventId, mapping.masterEventId, mapping.activeInstanceId]
          .some(id => Boolean(id && ids.has(id))))];
      mappings.push(...providerMappings.filter(mapping=>[mapping.eventId,mapping.masterEventId,mapping.activeInstanceId]
        .some(id=>Boolean(id&&ids.has(id)))));
      mappings.push(...[...new Map(legacyCandidates.filter(mapping=>!providerMappings.some(provider =>
        provider.taskId === mapping.taskId && provider.eventId === mapping.eventId
        && provider.masterEventId === mapping.masterEventId && provider.activeInstanceId === mapping.activeInstanceId))
        .map(mapping=>[`${mapping.profile}:${mapping.eventId}:${mapping.taskId}`,mapping])).values()]);
    }
    return mappings;
  }

  mappingFromCalendarCorrelation(profile: Profile, event: CalendarEvent): Mapping | undefined {
    const shared = event.extendedProperties?.shared;
    if (!shared) return undefined;
    const taskId = shared.syncTaskId || shared.taskId;
    if (!taskId) return undefined;
    if (shared.syncSchemaVersion && shared.syncSchemaVersion !== "2") return undefined;
    if (shared.syncProfile && shared.syncProfile !== profile) return undefined;
    if (shared.syncCalendarId && shared.syncCalendarId !== profiles[profile].calendarId) return undefined;
    if (shared.syncTaskId && shared.taskId && shared.syncTaskId !== shared.taskId) return undefined;
    const masterEventId = shared.syncMasterEventId || event.recurringEventId
      || (event.recurrence?.length ? event.id : undefined);
    const eventId = masterEventId || shared.syncEventId || event.id;
    if (!eventId || shared.syncEventId && shared.syncEventId !== eventId && !masterEventId) return undefined;
    const seriesId = shared.syncSeriesId || masterEventId;
    return {
      profile, calendarId: profiles[profile].calendarId, eventId, taskId,
      ...(seriesId ? { seriesId } : {}),
      ...(masterEventId ? { masterEventId } : {}),
      ...(shared.syncTodoistPhaseBVersion === "1" ? { todoistPhaseBVersion: 1 as const } : {}),
      ...(event.summary !== undefined ? { syncedTitle: normalizedText(event.summary) } : {}),
      ...(event.description !== undefined ? { syncedDescription: normalizedDescription(event.description) } : {}),
      updatedAt: event.updated || new Date().toISOString(),
    };
  }

  async providerMappingByTaskAnyProfile(taskId: string): Promise<Mapping | undefined> {
    const candidates: Mapping[] = [];
    for (const profile of Object.keys(profiles) as Profile[]) {
      // Cross-profile ownership checks need the stable task/master pair only.
      // Resolving a current occurrence here adds provider reads unrelated to
      // the caller's decision and can fail on an otherwise valid stale link.
      const mapping = await this.providerMappingByTask(profile, taskId, undefined, false);
      if (mapping) candidates.push(mapping);
    }
    if (candidates.length > 1) {
      await this.state.audit(candidates[0].profile, "todoist_provider_mapping_cross_profile_ambiguous", {
        taskId, profiles: candidates.map(mapping => mapping.profile).sort(),
      });
      throw new Error(`Todoist task ${taskId} has provider mapping comments in multiple profiles`);
    }
    if (candidates[0]) return candidates[0];
    return undefined;
  }

  private providerCommentApiAvailable(client: Todoist): boolean {
    return typeof client.listProjectComments === "function"
      && typeof client.upsertProjectComment === "function"
      && typeof client.updateComment === "function";
  }

  private providerCommentReaderAvailable(client: Todoist): boolean {
    return typeof client.listProjectComments === "function";
  }

  private isLegacyTestAdapter(client: Todoist): boolean {
    // Lightweight legacy fakes in the unit suite still seed StateRepository
    // mappings. Real Todoist clients never take this branch; production fails
    // closed if provider-native correlation APIs are unavailable.
    return process.env.NODE_ENV === "test" && !(client instanceof Todoist);
  }

  async providerSeriesMapping(
    profile: Profile,
    seriesId: string,
    todoist?: Todoist,
    masterEventId?: string,
  ): Promise<Mapping | undefined> {
    const client = todoist || (await this.clients(profile)).todoist;
    if (!this.providerCommentReaderAvailable(client)) {
      if (this.isLegacyTestAdapter(client)) {
        if (typeof this.state.listMappings !== "function") return undefined;
        const mappings = await this.state.listMappings(profile);
        return mappings.find(mapping => mapping.seriesId === seriesId
          && (!masterEventId || mapping.masterEventId === masterEventId));
      }
      throw new Error("Todoist project comment correlation API unavailable");
    }
    const comments = await client.listProjectComments(profiles[profile].todoistProjectId);
    const candidates = buildProjectMappingIndex(comments).parsed
      .filter(entry => entry.payload.profile === profile
        && entry.payload.projectId === profiles[profile].todoistProjectId
        && entry.payload.seriesId && entry.payload.masterEventId
        && (entry.payload.seriesId === seriesId || (masterEventId && entry.payload.masterEventId === masterEventId)))
      .map(mappingFromProjectMappingComment);
    if (!candidates.length) return this.isLegacyTestAdapter(client)
      ? this.legacyMappingBySeries(profile, seriesId, masterEventId) : undefined;
    candidates.sort((a, b) => (b.mappingRevision || 0) - (a.mappingRevision || 0)
      || Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    const latest = candidates[0];
    const latestUpdatedAt = Date.parse(latest.updatedAt);
    const sameVersion = candidates.filter(candidate => (candidate.mappingRevision || 0) === (latest.mappingRevision || 0)
      && Date.parse(candidate.updatedAt) === latestUpdatedAt);
    const identities = new Set(sameVersion.map(candidate => JSON.stringify([
      candidate.taskId, candidate.masterEventId, candidate.seriesId === candidate.taskId ? "todoist-native" : "calendar-native",
    ])));
    if (identities.size > 1) {
      await this.state.audit(profile, "calendar_recurrence_provider_correlation_ambiguous", {
        seriesId, candidateCount: sameVersion.length,
      });
      return undefined;
    }
    return latest;
  }

  private async legacyMappingBySeries(
    profile: Profile, seriesId: string, masterEventId?: string,
  ): Promise<Mapping | undefined> {
    if (typeof this.state.getRecurrenceLink === "function") {
      const link = await this.state.getRecurrenceLink(profile, seriesId);
      if (link) {
        const mapping = await this.legacyMappingByTask(profile, link.taskId);
        if (mapping && (!masterEventId || mapping.masterEventId === masterEventId)) return mapping;
      }
    }
    const byTask = await this.legacyMappingByTask(profile, seriesId);
    if (byTask?.seriesId === seriesId && (!masterEventId || byTask.masterEventId === masterEventId)) return byTask;
    if (masterEventId) {
      const byMaster = await this.legacyMappingByEvent(profile, masterEventId);
      if (byMaster?.seriesId === seriesId && (!byMaster.masterEventId || byMaster.masterEventId === masterEventId)) return byMaster;
    }
    return undefined;
  }

  /** Compatibility adapter for review and verified-deletion workflows.
   * Ordinary synchronization consumes providerSeriesMapping directly. */
  async providerRecurrenceLink(
    profile: Profile, seriesId: string, todoist?: Todoist, masterEventId?: string,
  ): Promise<RecurrenceLink | undefined> {
    const mapping = await this.providerSeriesMapping(profile, seriesId, todoist, masterEventId);
    return mapping ? recurrenceLink(mapping) : undefined;
  }

  private completedState(): Partial<Pick<StateRepository,
    "getCompletedCalendarProjectionByEvent"
    | "listCompletedCalendarProjectionsByTask"
    | "putCompletedCalendarProjection"
    | "deleteCompletedCalendarProjection"
  >> {
    // Several focused unit tests use lightweight state doubles. Keeping the
    // adapter tolerant lets those doubles opt into the new completed state only
    // when the behavior under test needs it, while production always supplies
    // the full StateRepository implementation.
    return this.state as unknown as Partial<Pick<StateRepository,
      "getCompletedCalendarProjectionByEvent"
      | "listCompletedCalendarProjectionsByTask"
      | "putCompletedCalendarProjection"
      | "deleteCompletedCalendarProjection"
    >>;
  }

  private async getCompletedProjection(profile: Profile, eventId: string): Promise<CompletedCalendarProjection | undefined> {
    return this.completedState().getCompletedCalendarProjectionByEvent?.(profile, eventId);
  }

  private async calendarMutationBlockedByCompletion(delivery: Delivery, eventId: string): Promise<boolean> {
    const completedProjection = await this.getCompletedProjection(delivery.profile, eventId);
    if (!completedProjection) return false;
    await this.state.audit(delivery.profile, "calendar_completed_projection_ignored", {
      eventId,
      taskId: completedProjection.taskId,
      completedAt: completedProjection.completedAt,
      recheckedBeforeMutation: true,
    });
    return true;
  }

  private async verifiedCalendarRecurrenceTimeZone(
    profile: Profile,
    calendar: GoogleCalendar,
    todoist: Todoist,
    master: CalendarEvent,
    context: { seriesId: string; masterEventId: string; taskId?: string },
  ): Promise<string | undefined> {
    let calendarTimeZone: string;
    try { calendarTimeZone = await resolveCalendarTimeZone(master, calendar.getTimeZone.bind(calendar)); }
    catch (error) {
      if (shouldRetryOrQuarantineProviderRead(error)) throw error;
      await this.state.audit(profile, "calendar_recurrence_todoist_rule_unsupported", {
        ...context, reason: "calendar_timezone_unverified", outcome: "source_left_unchanged",
        nonBlocking: true, todoistProjectionCreated: false,
      });
      return undefined;
    }
    let todoistTimeZone: string;
    try { todoistTimeZone = await todoist.getTimeZone(); }
    catch (error) {
      if (shouldRetryOrQuarantineProviderRead(error)) throw error;
      await this.state.audit(profile, "calendar_recurrence_todoist_rule_unsupported", {
        ...context, calendarTimeZone, reason: "todoist_timezone_unverified",
        outcome: "source_left_unchanged", nonBlocking: true, todoistProjectionCreated: false,
      });
      return undefined;
    }
    if (todoistTimeZone !== calendarTimeZone) {
      await this.state.audit(profile, "calendar_recurrence_todoist_rule_unsupported", {
        ...context, calendarTimeZone, todoistTimeZone, reason: "calendar_todoist_timezone_mismatch",
        outcome: "source_left_unchanged", nonBlocking: true, todoistProjectionCreated: false,
      });
      return undefined;
    }
    return calendarTimeZone;
  }

  private async listCompletedProjections(profile: Profile, taskId: string): Promise<CompletedCalendarProjection[]> {
    return await this.completedState().listCompletedCalendarProjectionsByTask?.(profile, taskId) || [];
  }

  private async putCompletedProjection(projection: CompletedCalendarProjection): Promise<void> {
    await this.completedState().putCompletedCalendarProjection?.(projection);
  }

  private async deleteCompletedProjection(projection: CompletedCalendarProjection): Promise<void> {
    await this.completedState().deleteCompletedCalendarProjection?.(projection);
  }

  /**
   * Compare each editable metadata field with the last confirmed mirror.
   * Apply only changed fields: Calendar PATCH targets the MASTER with If-Match,
   * Todoist POST omits due to avoid a second native recurrence advance.
   */
  private async reconcileCalendarOwnedMetadata(
    delivery: Delivery,
    mapping: Mapping,
    master: CalendarEvent,
    task: TodoistTask,
    calendar: GoogleCalendar,
    todoist: Todoist,
    occurrence: CalendarEvent,
    allowMappingRecovery = false,
  ): Promise<{ blocked: boolean; changed: boolean; task: TodoistTask; mapping: Mapping }> {
    const profile = delivery.profile;
    const resolution = calendarOwnedMetadataResolution(mapping, master, task);
    if (resolution.conflicts.length) {
      await this.state.audit(profile, "calendar_owned_metadata_conflict", {
        seriesId: mapping.seriesId, taskId: task.id, masterEventId: master.id,
        fields: resolution.conflicts, reason: "concurrent_edits_or_missing_baseline",
      });
      return { blocked: true, changed: false, task, mapping };
    }
    const expected = { content: resolution.summary, description: resolution.description };
    let currentMaster = master;
    if (resolution.calendarChanged && !master.etag) {
      await this.state.audit(profile, "calendar_owned_metadata_conflict", {
        seriesId: mapping.seriesId, taskId: task.id, masterEventId: master.id,
        reason: "calendar_master_etag_missing",
      });
      return { blocked: true, changed: false, task, mapping };
    }
    if (resolution.calendarChanged) {
      if (!modeAllowsMutations(delivery, await this.state.mutationAllowed(profile))) {
        await this.state.audit(profile, "calendar_owned_metadata_mutation_blocked", { taskId: task.id, masterEventId: master.id });
        return { blocked: true, changed: false, task, mapping };
      }
      // Snapshot explicit instance metadata before changing the recurring
      // master. Google normally leaves exception overrides alone, but verify
      // that invariant against the live provider and restore an override only
      // when the master PATCH replaced it with the new inherited value.
      const exceptionsBefore = calendar.listExplicitSeriesExceptions
        ? await calendar.listExplicitSeriesExceptions(master.id) : undefined;
      const [liveTask, liveMaster] = await Promise.all([
        todoist.getTask(task.id), calendar.getEvent(master.id),
      ]);
      if (!sameCalendarDeltaTaskEvidence(task, liveTask) || liveTask.updated_at !== task.updated_at
        || liveMaster.id !== master.id || liveMaster.etag !== master.etag
        || liveMaster.status !== master.status
        || JSON.stringify(liveMaster.recurrence) !== JSON.stringify(master.recurrence)
        || JSON.stringify(liveMaster.start) !== JSON.stringify(master.start)) {
        await this.state.audit(profile, "calendar_owned_metadata_source_changed_before_calendar_write", {
          seriesId: mapping.seriesId, taskId: task.id, masterEventId: master.id,
        });
        return { blocked: true, changed: false, task, mapping };
      }
      const updated = await calendar.patchEventMetadataIfUnchanged(master.id, master.etag!, {
        summary: resolution.summary, description: resolution.description,
      });
      await this.state.recordMutation(profile);
      if (updated.id !== master.id || updated.recurringEventId || updated.status === "cancelled"
        || JSON.stringify(updated.recurrence) !== JSON.stringify(master.recurrence)
        || normalizedText(updated.summary) !== resolution.summary
        || normalizedDescription(updated.description) !== resolution.description) {
        await this.state.audit(profile, "calendar_owned_metadata_readback_mismatch", {
          seriesId: mapping.seriesId, taskId: task.id, masterEventId: master.id, provider: "calendar",
        });
        return { blocked: true, changed: false, task, mapping };
      }
      currentMaster = updated;
      if (exceptionsBefore) {
        for (const before of exceptionsBefore) {
          if (before.recurringEventId !== master.id || before.status === "cancelled") continue;
          const overrides: { summary?: string; description?: string } = {};
          if (normalizedText(before.summary) !== normalizedText(master.summary)) overrides.summary = before.summary || "";
          if (normalizedDescription(before.description) !== normalizedDescription(master.description))
            overrides.description = before.description || "";
          if (!Object.keys(overrides).length) continue;

          const current = await calendar.getEvent(before.id);
          const sameSchedule = current.id === before.id && current.status === before.status
            && current.recurringEventId === before.recurringEventId
            && JSON.stringify(current.originalStartTime) === JSON.stringify(before.originalStartTime)
            && JSON.stringify(current.start) === JSON.stringify(before.start)
            && JSON.stringify(current.end) === JSON.stringify(before.end);
          if (!sameSchedule) throw new Error("Calendar recurrence exception changed during series metadata update");
          const restore: { summary?: string; description?: string } = {};
          if (overrides.summary !== undefined) {
            const value = normalizedText(current.summary);
            if (value === normalizedText(before.summary)) { /* already preserved */ }
            else if (value === normalizedText(resolution.summary)) restore.summary = overrides.summary;
            else throw new Error("Calendar recurrence exception title changed concurrently");
          }
          if (overrides.description !== undefined) {
            const value = normalizedDescription(current.description);
            if (value === normalizedDescription(before.description)) { /* already preserved */ }
            else if (value === normalizedDescription(resolution.description)) restore.description = overrides.description;
            else throw new Error("Calendar recurrence exception description changed concurrently");
          }
          if (Object.keys(restore).length) {
            if (!current.etag) throw new Error("Calendar recurrence exception has no ETag for guarded metadata restore");
            await calendar.patchEventMetadataIfUnchanged(current.id, current.etag, restore);
            const restored = await calendar.getEvent(current.id);
            if (restored.id !== before.id || restored.recurringEventId !== master.id
              || JSON.stringify(restored.originalStartTime) !== JSON.stringify(before.originalStartTime)
              || JSON.stringify(restored.start) !== JSON.stringify(before.start)
              || JSON.stringify(restored.end) !== JSON.stringify(before.end)
              || (restore.summary !== undefined && normalizedText(restored.summary) !== normalizedText(before.summary))
              || (restore.description !== undefined
                && normalizedDescription(restored.description) !== normalizedDescription(before.description))) {
              throw new Error("Calendar recurrence exception metadata restore did not verify");
            }
            await this.state.recordMutation(profile);
          }
        }
      }
    }
    let nextTask = task;
    if (resolution.todoistChanged) {
      if (!modeAllowsMutations(delivery, await this.state.mutationAllowed(profile))) {
        await this.state.audit(profile, "calendar_owned_metadata_mutation_blocked", { taskId: task.id, masterEventId: master.id });
        return { blocked: true, changed: false, task, mapping };
      }
      const [liveTask, liveMaster] = await Promise.all([
        todoist.getTask(task.id), calendar.getEvent(master.id),
      ]);
      if (!sameCalendarDeltaTaskEvidence(nextTask, liveTask) || liveTask.updated_at !== nextTask.updated_at
        || liveMaster.id !== master.id || liveMaster.etag !== currentMaster.etag || liveMaster.status !== "confirmed"
        || JSON.stringify(liveMaster.recurrence) !== JSON.stringify(master.recurrence)
        || JSON.stringify(liveMaster.start) !== JSON.stringify(master.start)
        || liveMaster.summary !== currentMaster.summary || liveMaster.description !== currentMaster.description) {
        await this.state.audit(profile, "calendar_owned_metadata_source_changed_before_todoist_write", {
          seriesId: mapping.seriesId, taskId: task.id, masterEventId: master.id,
        });
        return { blocked: true, changed: false, task, mapping };
      }
      nextTask = await todoist.updateTaskMetadata(task.id, expected);
      await this.state.recordMutation(profile);
      const dueBefore = task.due, dueAfter = nextTask.due;
      if (nextTask.id !== task.id
        || normalizedText(nextTask.content) !== expected.content
        || normalizedDescription(nextTask.description) !== expected.description
        || Boolean(dueBefore?.is_recurring) !== Boolean(dueAfter?.is_recurring)
        || (dueBefore?.date || dueBefore?.datetime) !== (dueAfter?.date || dueAfter?.datetime)
        || dueBefore?.string !== dueAfter?.string) {
        await this.state.audit(profile, "calendar_owned_metadata_readback_mismatch", {
          seriesId: mapping.seriesId, taskId: task.id, masterEventId: master.id, provider: "todoist",
        });
        return { blocked: true, changed: false, task, mapping };
      }
    }
    if (!resolution.calendarChanged && !resolution.todoistChanged && hasLegacyRawMetadata(mapping)
      && mirroredMetadataMatches(mapping, resolution.summary, resolution.description)) {
      const migrated = await this.migrateLegacyMappingMetadata(mapping, todoist);
      return { blocked: false, changed: Boolean(migrated), task: nextTask, mapping: migrated || mapping };
    }
    const nextMapping: Mapping = {
      ...mapping, syncedTitle: resolution.summary, syncedDescription: resolution.description,
      updatedAt: new Date().toISOString(),
    };
    const needsMetadataBaseline = !mirroredMetadataMatches(mapping, resolution.summary, resolution.description)
      && !mapping.syncBaseline;
    // Provider comments are the authoritative baseline. Verify the active
    // series snapshot again before updating its revision; the profile writer
    // lease serializes competing webhook and scheduled mutations.
    if (resolution.calendarChanged || resolution.todoistChanged
      || hasLegacyRawMetadata(mapping) || needsMetadataBaseline
      || allowMappingRecovery && !mapping.mappingRevision) {
      const link = mapping.seriesId ? await this.providerSeriesMapping(profile, mapping.seriesId, todoist, master.id) : undefined;
      if ((!link && !allowMappingRecovery) || link && (link.seriesId !== mapping.seriesId || link.taskId !== task.id
        || link.eventId !== master.id || link.masterEventId !== master.id)) {
        await this.state.audit(profile, "calendar_owned_metadata_mapping_changed", {
          seriesId: mapping.seriesId, taskId: task.id, masterEventId: master.id,
        });
        return { blocked: true, changed: false, task: nextTask, mapping };
      }
      const [finalTask, finalMaster, finalOccurrence] = await Promise.all([
        todoist.getTask(task.id), calendar.getEvent(master.id), calendar.getEvent(occurrence.id),
      ]);
      // Provider comments intentionally omit active-occurrence fields. Keep
      // the resolved identity for the guarded write; Todoist may already have
      // advanced its due date past this still-current mapped occurrence.
      const previousMapping = link
        ? { ...mapping, projectCommentId: link.projectCommentId,
          mappingRevision: link.mappingRevision, updatedAt: link.updatedAt }
        : mapping.mappingRevision ? mapping : undefined;
      if (!sameCalendarDeltaTaskEvidence(nextTask, finalTask) || finalTask.updated_at !== nextTask.updated_at
        || finalTask.content !== resolution.summary || finalTask.description !== resolution.description
        || finalMaster.id !== master.id || finalMaster.etag !== currentMaster.etag || finalMaster.status !== "confirmed"
        || JSON.stringify(finalMaster.recurrence) !== JSON.stringify(master.recurrence)
        || finalMaster.summary !== resolution.summary || finalMaster.description !== resolution.description
        || finalOccurrence.id !== occurrence.id || finalOccurrence.status !== "confirmed"
        || finalOccurrence.recurringEventId !== master.id
        || !sameOccurrenceStart(recurrenceOriginalStart(finalOccurrence), recurrenceOriginalStart(occurrence))) {
        await this.state.audit(profile, "calendar_owned_metadata_source_changed_before_mapping_write", {
          seriesId: mapping.seriesId, taskId: task.id, masterEventId: master.id,
        });
        return { blocked: true, changed: false, task: nextTask, mapping };
      }
      await this.persistProviderMapping(nextMapping, todoist, {
        masterEtag: finalMaster.etag || "", task: finalTask, occurrence: finalOccurrence,
        previous: previousMapping, allowTodoistDueAdvance: true,
      }, previousMapping, finalOccurrence);
      const [verifiedTask, verifiedMaster, verifiedMapping] = await Promise.all([
        todoist.getTask(task.id), calendar.getEvent(master.id),
        this.providerMappingByTask(profile, task.id, todoist),
      ]);
      if (!sameCalendarDeltaTaskEvidence(finalTask, verifiedTask)
        || verifiedTask.updated_at !== finalTask.updated_at
        || verifiedMaster.summary !== resolution.summary || verifiedMaster.description !== resolution.description
        || verifiedMapping?.taskId !== task.id || verifiedMapping.masterEventId !== master.id
        || verifiedMapping.seriesId !== mapping.seriesId) {
        throw new SafeProviderReplayError("Recurring metadata changed before its provider baseline was verified");
      }
      if (resolution.calendarChanged || resolution.todoistChanged) {
        await this.state.audit(profile, "calendar_owned_metadata_propagated", {
          seriesId: mapping.seriesId, taskId: task.id, masterEventId: master.id,
          toCalendar: resolution.calendarChanged, toTodoist: resolution.todoistChanged,
        });
      }
    }
    return { blocked: false, changed: resolution.calendarChanged || resolution.todoistChanged
      || hasLegacyRawMetadata(mapping) || needsMetadataBaseline
      || allowMappingRecovery && !mapping.mappingRevision,
      task: nextTask, mapping: nextMapping };
  }

  private async bindTodoistOwnedOccurrence(
    profile: Profile,
    mapping: Mapping,
    task: TodoistTask,
    occurrence: CalendarEvent,
    todoist: Todoist,
  ): Promise<{ mapping: Mapping; task: TodoistTask; mutated: boolean }> {
    const mutated = !occurrenceStateMatches(occurrence, task);
    const nextTask = mutated ? await todoist.updateRecurringOccurrence(task, toTodoistTask(occurrence)) : task;
    const masterEventId = mapping.masterEventId || mapping.eventId;
    const nextMapping = todoistOwnedMapping(mapping, masterEventId, task.id, occurrence);
    await this.persistProviderMapping(nextMapping);
    if (mutated) await this.state.recordMutation(profile);
    return { mapping: nextMapping, task: nextTask, mutated };
  }

  private async applyCalendarOwnedInstanceChange(
    delivery: Delivery,
    changedInstance: CalendarEvent,
    mapping: Mapping,
    calendar: GoogleCalendar,
    todoist: Todoist,
    observationRetry = 0,
  ): Promise<void> {
    if (!mapping.masterEventId || !mapping.seriesId) {
      return this.state.audit(delivery.profile, "calendar_recurrence_instance_identity_unverified", {
        taskId: mapping.taskId, eventId: changedInstance.id,
      });
    }
    const current = await calendar.getEvent(changedInstance.id);
    if (current.status === "cancelled") {
      return this.state.audit(delivery.profile, "calendar_recurrence_instance_cancelled_re_read", {
        taskId: mapping.taskId, eventId: current.id, masterEventId: mapping.masterEventId,
      });
    }
    const originalStart = recurrenceOriginalStart(current);
    if (current.id !== changedInstance.id || current.status !== "confirmed"
      || current.recurringEventId !== mapping.masterEventId || !originalStart) {
      return this.state.audit(delivery.profile, "calendar_recurrence_instance_identity_unverified", {
        taskId: mapping.taskId, eventId: changedInstance.id, masterEventId: mapping.masterEventId,
      });
    }
    const master = await calendar.getEvent(mapping.masterEventId);
    if (master.status !== "confirmed" || master.recurringEventId || !master.recurrence?.length) {
      return this.state.audit(delivery.profile, "calendar_recurrence_master_unavailable", {
        taskId: mapping.taskId, masterEventId: mapping.masterEventId,
      });
    }
    let task: TodoistTask;
    try { task = await todoist.getTask(mapping.taskId); }
    catch (error) {
      if (Number((error as { status?: number }).status) !== 404) throw error;
      return this.state.audit(delivery.profile, "calendar_recurrence_mapped_task_missing", {
        taskId: mapping.taskId, masterEventId: mapping.masterEventId,
      });
    }
    if (task.id !== mapping.taskId || task.project_id !== profiles[delivery.profile].todoistProjectId
      || !task.due?.is_recurring) {
      return this.state.audit(delivery.profile, "calendar_recurrence_task_identity_unverified", {
        taskId: mapping.taskId, masterEventId: mapping.masterEventId,
      });
    }
    if (mapping.syncBaseline && occurrenceTimingWinner(mapping, current, task) === "todoist") {
      return this.state.audit(delivery.profile, "calendar_recurrence_active_todoist_due_preserved", {
        taskId: task.id, eventId: current.id, masterEventId: master.id,
      });
    }
    const timeZone = await this.verifiedCalendarRecurrenceTimeZone(delivery.profile, calendar, todoist, master, {
      seriesId: mapping.seriesId, masterEventId: master.id, taskId: task.id,
    });
    if (!timeZone) return;
    const taskDue = taskDateTime(task) || task.due?.date;
    const dueMatchesCurrent = Boolean(taskDue
      && (sameOccurrenceStart(taskDue, eventEffectiveStart(current))
        || sameOccurrenceStart(taskDue, originalStart)));
    const instances = finiteCalendarRuleCandidate(master)
      ? await calendar.listInstances(master.id)
      : await listBoundedRecurrenceInstances(calendar, master.id, originalStart);
    const listedCurrent = instances.find((instance) => instance.id === current.id);
    if (!listedCurrent || listedCurrent.status !== "confirmed"
      || compareLogicalStarts(recurrenceOriginalStart(listedCurrent) || "", originalStart) !== 0) {
      return this.state.audit(delivery.profile, "calendar_recurrence_instance_inventory_mismatch", {
        taskId: task.id, eventId: current.id, masterEventId: master.id,
      });
    }
    let verifiedInstances = instances;
    if (compareLogicalStarts(eventEffectiveStart(listedCurrent) || "", eventEffectiveStart(current) || "") !== 0) {
      // Calendar's bounded expansion can briefly lag an exact instance read
      // after a move/restore. Re-read the same instance and master after the
      // inventory call; if both versions are still stable, use that exact
      // provider object in the already bounded inventory.
      const [currentReadback, masterReadback] = await Promise.all([
        calendar.getEvent(current.id), calendar.getEvent(master.id),
      ]);
      if (currentReadback.etag !== current.etag || currentReadback.status !== "confirmed"
        || currentReadback.recurringEventId !== master.id
        || compareLogicalStarts(recurrenceOriginalStart(currentReadback) || "", originalStart) !== 0
        || masterReadback.etag !== master.etag) {
        return this.state.audit(delivery.profile, "calendar_recurrence_instance_inventory_mismatch", {
          taskId: task.id, eventId: current.id, masterEventId: master.id,
        });
      }
      verifiedInstances = instances.map(instance => instance.id === current.id ? currentReadback : instance);
    }
    const exactDueMatches = verifiedInstances.filter(instance => instance.status === "confirmed"
      && instance.recurringEventId === master.id
      && (startsMatch(instance, task) || sameOccurrenceStart(recurrenceOriginalStart(instance), taskDue)));
    const baseline = mapping.syncBaseline;
    const currentBaseline = providerSyncBaseline(task, current, master);
    const todoistDueUnchanged = Boolean(taskDue && baseline
      && currentBaseline.todoist.due === baseline.todoist.due);
    const calendarStartChanged = Boolean(baseline
      && currentBaseline.calendar.start !== baseline.calendar.start);
    const dueDate = taskDue && localCalendarDate(taskDue, timeZone);
    const sameDateInstances = dueDate ? verifiedInstances.filter(instance =>
      instance.status === "confirmed" && instance.recurringEventId === master.id
      && localCalendarDate(recurrenceOriginalStart(instance), timeZone) === dueDate) : [];
    const sameDateFallback = exactDueMatches.length === 0
      && todoistDueUnchanged && calendarStartChanged && sameDateInstances.length === 1
      && sameDateInstances[0].id === current.id
      && Date.parse(current.updated || "") > Date.parse(task.updated_at || "");
    const exactCurrentMatch = dueMatchesCurrent && exactDueMatches.length === 1 && exactDueMatches[0].id === current.id;
    if (exactDueMatches.length > 1 || (!exactCurrentMatch && !sameDateFallback)) {
      return this.state.audit(delivery.profile, "calendar_recurrence_future_instance_deferred", {
        taskId: task.id, eventId: current.id, masterEventId: master.id,
        reason: exactDueMatches.length > 1 ? "outstanding_due_matches_multiple_instances" : "outstanding_occurrence_not_exactly_resolved",
      });
    }
    const recurrence = await verifiedCalendarOwnedRecurrence(master, verifiedInstances, timeZone,
      calendar.listExplicitSeriesExceptions?.bind(calendar));
    if (!recurrence) {
      return this.state.audit(delivery.profile, "calendar_recurrence_unsupported_rule", {
        taskId: task.id, eventId: current.id, masterEventId: master.id,
        existingMirrorPreserved: true, outcome: "source_left_unchanged",
      });
    }
    const currentReadback = calendarOwnedRecurringTaskReadback(task, current, recurrence, timeZone);
    const currentStateMatches = currentReadback.matches;
    if (!currentStateMatches
      && !matchesCalendarOwnedRecurringRuleAtOccurrence(task, current, recurrence, timeZone)) {
      return this.state.audit(delivery.profile, "calendar_recurrence_unsupported_rule", {
        taskId: task.id, eventId: current.id, masterEventId: master.id,
        existingMirrorPreserved: true, outcome: "source_left_unchanged",
      });
    }
    // The active instance may be a stale exception. Resolve metadata against
    // the last confirmed mapping baseline so this delayed Calendar event does
    // not overwrite a newer Todoist edit (or vice versa).
    const masterSummary = normalizedText(master.summary) || "Untitled calendar event";
    const masterDescription = normalizedDescription(master.description);
    const taskSummary = normalizedText(task.content);
    const taskDescription = normalizedDescription(task.description);
    const metadata = mirroredMetadataBaseline(mapping);
    const baselineSummary = metadata?.title;
    const baselineDescription = metadata?.description;
    const taskTitleChanged = baselineSummary !== undefined && mirroredMetadataHash("title", taskSummary) !== baselineSummary;
    const masterTitleChanged = baselineSummary !== undefined && mirroredMetadataHash("title", masterSummary) !== baselineSummary;
    const taskDescriptionChanged = baselineDescription !== undefined && mirroredMetadataHash("description", taskDescription) !== baselineDescription;
    const masterDescriptionChanged = baselineDescription !== undefined && mirroredMetadataHash("description", masterDescription) !== baselineDescription;
    const titleUnverifiable = baselineSummary === undefined && taskSummary !== masterSummary;
    const descriptionUnverifiable = baselineDescription === undefined && taskDescription !== masterDescription;
    if ((taskTitleChanged && masterTitleChanged) || (taskDescriptionChanged && masterDescriptionChanged)
      || titleUnverifiable || descriptionUnverifiable) {
      return this.state.audit(delivery.profile, "calendar_owned_metadata_conflict", {
        seriesId: mapping.seriesId, taskId: task.id, masterEventId: master.id,
        fields: [
          ...(taskTitleChanged && masterTitleChanged || titleUnverifiable ? ["title"] : []),
          ...(taskDescriptionChanged && masterDescriptionChanged || descriptionUnverifiable ? ["description"] : []),
        ], reason: "concurrent_edits_or_missing_baseline",
      });
    }
    const seriesSummary = taskTitleChanged ? taskSummary : masterSummary;
    const seriesDescription = taskDescriptionChanged ? taskDescription : masterDescription;
    const nextMetadataBaseline = { version: 1 as const,
      title: taskTitleChanged && !masterTitleChanged ? baselineSummary : mirroredMetadataHash("title", seriesSummary),
      description: taskDescriptionChanged && !masterDescriptionChanged
        ? baselineDescription : mirroredMetadataHash("description", seriesDescription),
    };
    const metadataMatches = normalizedText(task.content) === seriesSummary
      && normalizedDescription(task.description) === seriesDescription;
    let nextTask = task;
    if (!currentStateMatches || !metadataMatches) {
      if (!modeAllowsMutations(delivery, await this.state.mutationAllowed(delivery.profile))) {
        return this.state.audit(delivery.profile, "calendar_recurrence_instance_mutation_suppressed", {
          taskId: task.id, eventId: current.id, masterEventId: master.id, mode: delivery.mode,
        });
      }
      const payload = { ...toTodoistTask(current), content: seriesSummary, description: seriesDescription };
      if (payload.due?.datetime) payload.due.timezone = timeZone;
      await verifyCalendarDeltaTaskUnchanged(todoist, task);
      nextTask = await todoist.updateRecurringOccurrence(task, payload);
      if (nextTask.id !== task.id || !calendarOwnedRecurringTaskReadback(nextTask, current, recurrence, timeZone).matches
        || normalizedText(nextTask.content) !== seriesSummary
        || normalizedDescription(nextTask.description) !== seriesDescription) {
        return this.state.audit(delivery.profile, "calendar_recurrence_instance_readback_mismatch", {
          taskId: task.id, eventId: current.id, masterEventId: master.id,
        });
      }
      await this.state.recordMutation(delivery.profile);
    }
    const { activeInstanceId: _activeInstanceId, originalStart: _originalStart,
      activeEffectiveStart: _activeEffectiveStart, calendarProgressVersion: _calendarProgressVersion,
      completedThroughOriginalStart: _completedThroughOriginalStart, ...stableMapping } = mapping;
    const nextMapping: Mapping = {
      ...stableMapping,
      eventId: mapping.eventId || master.id,
      taskId: task.id,
      seriesId: mapping.seriesId,
      masterEventId: master.id,
      syncedTitle: undefined,
      syncedDescription: undefined,
      metadataBaseline: nextMetadataBaseline,
      ...(eventEffectiveStart(current) ? { syncedDue: eventEffectiveStart(current) } : {}),
      updatedAt: new Date().toISOString(),
    };
    try {
      await this.persistProviderMapping(nextMapping, todoist, undefined, undefined, current);
    } catch (error) {
      const supersededOccurrence = error instanceof Error && isSafeProviderReplay(error)
        && error.message === "Observed Calendar occurrence changed before mapping baseline write";
      if (supersededOccurrence && observationRetry === 0) {
        const [freshMaster, freshTask, freshOccurrence] = await Promise.all([
          calendar.getEvent(master.id), todoist.getTask(task.id), calendar.getEvent(current.id),
        ]);
        const shared = freshMaster.extendedProperties?.shared || {};
        const taskLinks = [...new Set([shared.taskId, shared.syncTaskId].filter((id): id is string => Boolean(id)))];
        const stableMaster = freshMaster.id === master.id && freshMaster.status === "confirmed"
          && !freshMaster.recurringEventId
          && JSON.stringify(freshMaster.recurrence) === JSON.stringify(master.recurrence)
          && JSON.stringify(freshMaster.start) === JSON.stringify(master.start)
          && (!master.iCalUID || !freshMaster.iCalUID || freshMaster.iCalUID === master.iCalUID)
          && taskLinks.length <= 1 && taskLinks.every(id => id === task.id)
          && (!shared.syncProfile || shared.syncProfile === delivery.profile)
          && (!shared.syncCalendarId || shared.syncCalendarId === profiles[delivery.profile].calendarId)
          && (!shared.syncMasterEventId || shared.syncMasterEventId === master.id);
        const stableOccurrence = freshOccurrence.id === current.id && freshOccurrence.status === "confirmed"
          && freshOccurrence.recurringEventId === master.id
          && sameOccurrenceStart(recurrenceOriginalStart(freshOccurrence), originalStart);
        const liveTask = freshTask.id === task.id
          && freshTask.project_id === profiles[delivery.profile].todoistProjectId
          && !freshTask.is_deleted && !freshTask.is_completed && !freshTask.completed_at;
        if (stableMaster && stableOccurrence && liveTask) {
          await this.state.audit(delivery.profile, "calendar_recurrence_superseded_occurrence_replanned", {
            taskId: task.id, masterEventId: master.id, eventId: current.id,
          });
          return this.applyCalendarOwnedInstanceChange(delivery, freshOccurrence, mapping, calendar, todoist, 1);
        }
        await this.state.audit(delivery.profile, "calendar_recurrence_superseded_occurrence_replan_blocked", {
          taskId: task.id, masterEventId: master.id, eventId: current.id,
          stableMaster, stableOccurrence, liveTask,
        });
      }
      throw error;
    }
    return this.state.audit(delivery.profile, currentStateMatches && metadataMatches
      ? "calendar_recurrence_active_instance_noop" : "calendar_recurrence_active_exception_applied", {
      taskId: task.id, eventId: current.id, masterEventId: master.id,
      originalStart, effectiveStart: eventEffectiveStart(current),
    });
  }

  async process(delivery: Delivery): Promise<void> {
    return withTodoistInventoryScope(async () => {
      if (delivery.kind === "calendar") return this.processCalendar(delivery);
      if (delivery.kind === "todoist") return this.processTodoist(delivery);
      if (delivery.kind === "reconcile") { await this.reconcile(delivery.profile); return; }
      return this.processOrphan(delivery);
    });
  }

  async reconcile(profile: Profile, calendarSnapshot?: CalendarEvent[]): Promise<RecurrenceReconciliationSummary> {
    return withTodoistInventoryScope(() => this.reconcileInScope(profile, calendarSnapshot));
  }

  private async reconcileInScope(profile: Profile, calendarSnapshot?: CalendarEvent[]): Promise<RecurrenceReconciliationSummary> {
    const outcomes: RecurrenceReconciliationSummary = {
      total: 0, converged: 0, repaired: 0, unsupported: 0, excluded: 0, blocked: 0, stale: 0, unverified: 0,
      diagnostics: {}, details: [],
    };
    const diagnosticReason = (outcome: "unsupported" | "stale" | "unverified", reason: string): string => {
      if (reason === "unclassified") return "unclassified";
      if (outcome === "unsupported") return reason === "finite_boundary_not_mirrored" ? "finite_boundary"
        : reason === "legacy_one_off_rule_unsupported" ? "legacy_one_off_rule" : "unsupported_rule";
      if (outcome === "stale") {
        if (["master_missing", "master_not_live", "mapped_task_missing", "mapped_task_deleted",
          "mapped_task_completed", "todoist_due_preserved"].includes(reason)) return reason;
        return "correlation_stale";
      }
      if (reason.startsWith("legacy_")) return reason === "legacy_occurrence_identity"
        ? "legacy_occurrence_identity" : reason.slice("legacy_".length);
      if (reason === "provider_object_missing") return "provider_object_missing";
      if (reason === "provider_recurrence_baseline_missing_or_ambiguous") return "baseline_missing_or_ambiguous";
      if (reason === "recurrence_rule_mismatch") return "recurrence_mismatch";
      if (reason === "recurrence_object_not_live") return "recurrence_object_not_live";
      if (reason === "mapping_identity_mismatch" || reason === "provider_correlation_mismatch") return "correlation_mismatch";
      return "other";
    };
    let pendingDiagnosticOutcome: "unsupported" | "stale" | "unverified" | undefined;
    let pendingDiagnosticReasons: string[] = [];
    const recordDiagnostic = (outcome: "unsupported" | "stale" | "unverified", reasons: string[]): void => {
      pendingDiagnosticOutcome = outcome;
      pendingDiagnosticReasons = [...new Set(reasons)];
      for (const reason of new Set(reasons)) {
        const key = `${outcome}_${diagnosticReason(outcome, reason)}`;
        outcomes.diagnostics![key] = (outcomes.diagnostics![key] || 0) + 1;
      }
    };
    const recordSingleDiagnostic = (outcome: "unsupported" | "stale" | "unverified", reason: string): void =>
      recordDiagnostic(outcome, [reason]);
    const calendarDiagnosticUrl = (event: CalendarEvent): string => event.htmlLink
      || `https://calendar.google.com/calendar/u/0/r/event?eid=${Buffer.from(`${event.id} ${profiles[profile].calendarId}`).toString("base64url")}`;
    const calendarDetail = (event: CalendarEvent, fallbackTitle?: string) => ({ provider: "calendar" as const,
      id: event.id, title: event.summary || fallbackTitle, recurrence: event.recurrence?.join("; "), url: calendarDiagnosticUrl(event) });
    const taskDetail = (task: TodoistTask) => ({ provider: "todoist" as const, id: task.id, title: task.content,
      recurrence: task.due?.string, url: task.url || `https://app.todoist.com/app/task/${encodeURIComponent(task.id)}` });
    const recurrenceDetailReason = (value: string): string => ({
      unsupported_todoist_rule: "Todoist recurrence rule is outside the supported synchronized subset",
      legacy_one_off_rule_unsupported: "Calendar recurrence rule is outside the supported synchronized subset",
      legacy_timezone_unverified: "Calendar recurrence timezone could not be verified",
      completed_task: "Completed Todoist task; excluded from Calendar recovery",
      unsupported_rule: "Recurrence rule is outside the supported synchronized subset",
      finite_boundary: "Finite recurrence boundary could not be represented safely",
    } as Record<string, string>)[value] || value.replace(/_/g, " ").replace(/^./, char => char.toUpperCase());
    const recordOutcome = (outcome: RecurrenceReconciliationOutcome, reason?: string,
      detail?: { provider: "todoist" | "calendar"; id: string; title?: string; recurrence?: string; url?: string; counterpartUrl?: string }): void => {
      outcomes.total += 1;
      outcomes[outcome] += 1;
      if ((outcome === "unsupported" || outcome === "excluded") && detail) {
        const key = `${outcome}:${detail.provider}:${detail.id}`;
        if (!outcomes.details!.some(item => `${item.category}:${item.provider}:${item.id}` === key)
          && outcomes.details!.filter(item => item.category === outcome).length < 50) {
          outcomes.details!.push({ category: outcome, provider: detail.provider, id: detail.id.slice(0, 200),
            ...(detail.title ? { title: detail.title.slice(0, 180) } : {}),
            ...(detail.recurrence ? { recurrence: detail.recurrence.slice(0, 200) } : {}),
            ...(detail.url && detail.url.length <= 500 ? { url: detail.url } : {}),
            ...(detail.counterpartUrl && detail.counterpartUrl.length <= 500 ? { counterpartUrl: detail.counterpartUrl } : {}),
            reason: recurrenceDetailReason(reason || (pendingDiagnosticOutcome === outcome && pendingDiagnosticReasons.length
              ? pendingDiagnosticReasons.join(", ") : "Reason unavailable")).slice(0, 160) });
        }
      }
      if (reason && (outcome === "unsupported" || outcome === "stale" || outcome === "unverified"))
        recordDiagnostic(outcome, [reason]);
      else if ((outcome === "unsupported" || outcome === "stale" || outcome === "unverified")
        && pendingDiagnosticOutcome !== outcome)
        recordDiagnostic(outcome, ["unclassified"]);
      pendingDiagnosticOutcome = undefined;
      pendingDiagnosticReasons = [];
    };
    const { calendar, todoist } = await this.clients(profile);
    const projectId = profiles[profile].todoistProjectId;
    const projectComments = await todoist.listProjectComments(projectId);
    let providerMappings = buildProjectMappingIndex(projectComments).parsed
      .filter(entry => entry.payload.profile === profile && entry.payload.projectId === projectId)
      .sort((a, b) => a.payload.taskId.localeCompare(b.payload.taskId)
        || b.payload.mappingRevision - a.payload.mappingRevision
        || Date.parse(b.payload.updatedAt) - Date.parse(a.payload.updatedAt));
    // Older project comments can point directly at a native recurring
    // occurrence without carrying the stable master/series identity. Resolve
    // that identity from the exact live occurrence and its confirmed master,
    // then promote the existing comment under revision/ETag guards. Keep the
    // active occurrence transient; the durable comment stores only the series.
    const promotedLegacyTaskIds = new Set<string>();
    const reconciledLegacyOneOffMasterIds = new Set<string>();
    const markLegacyOccurrenceUnverified = async (taskId: string, eventId: string, reason: string,
      mismatchCategories: string[] = []) => {
      await this.state.audit(profile, "calendar_recurrence_legacy_occurrence_identity_unverified", {
        taskId, eventId, reason, ...(mismatchCategories.length ? { mismatchCategories } : {}),
      });
      if (mismatchCategories.length)
        recordDiagnostic("unverified", mismatchCategories.map(category => `legacy_${category}`));
      recordOutcome("unverified", `legacy_occurrence_${reason}`);
    };
    const mappingsByTask = new Map<string, typeof providerMappings>();
    const preRepairedMasterIds = new Set<string>();
    for (const entry of providerMappings) {
      const group = mappingsByTask.get(entry.payload.taskId) || [];
      group.push(entry);
      mappingsByTask.set(entry.payload.taskId, group);
    }
    for (const [taskId, entries] of mappingsByTask) {
      if (entries.length !== 1) {
        const occurrenceClaim = entries.find(entry => /_\d{8}(?:T\d{6}Z)?$/.test(entry.payload.eventId)
          && !entry.payload.seriesId && !entry.payload.masterEventId);
        if (occurrenceClaim)
          await markLegacyOccurrenceUnverified(taskId, occurrenceClaim.payload.eventId, "multiple_project_mapping_claims");
        const claims = entries.map(entry => entry.payload);
        const first = claims[0];
        const exactClaimSet = Boolean(first?.masterEventId && first.seriesId
          && claims.every(value => value.profile === profile && value.projectId === projectId
            && value.taskId === taskId && value.masterEventId === first.masterEventId
            && value.seriesId === first.seriesId
            && (!value.calendarId || value.calendarId === profiles[profile].calendarId)));
        if (exactClaimSet) {
          let exactTask: TodoistTask;
          let master: CalendarEvent;
          try {
            [exactTask, master] = await Promise.all([
              todoist.getTask(taskId), calendar.getEvent(first.masterEventId!),
            ]);
          } catch (error) {
            if ([404, 410].includes(Number((error as { status?: number }).status))) continue;
            throw error;
          }
          const shared = master.extendedProperties?.shared || {};
          const linkedIds = [shared.taskId, shared.syncTaskId].filter((id): id is string => Boolean(id));
          if (!invalidCalendarCorrelationFields(shared).length
            && exactTask.id === taskId && exactTask.project_id === projectId && !exactTask.is_deleted
            && !exactTask.is_completed && !exactTask.completed_at && exactTask.due?.is_recurring
            && master.id === first.masterEventId && master.status === "confirmed" && master.etag
            && master.recurrence?.length && !master.recurringEventId
            && linkedIds.length > 0 && linkedIds.every(id => id === taskId)
            && (!shared.syncSchemaVersion || shared.syncSchemaVersion === "2")
            && (!shared.syncProfile || shared.syncProfile === profile)
            && (!shared.syncCalendarId || shared.syncCalendarId === profiles[profile].calendarId)
            && (!shared.syncSeriesId || shared.syncSeriesId === first.seriesId)
            && (!shared.syncEventId || shared.syncEventId === master.id)
            && (!shared.syncMasterEventId || shared.syncMasterEventId === master.id)
            && calendarRecurrenceMatchesTodoist(master, exactTask)
            && !await this.state.syncBlocked(profile, { taskId, eventId: master.id })
            && await this.state.mutationAllowed(profile)) {
            const canonical = entries.map(mappingFromProjectMappingComment)
              .sort((a, b) => (b.mappingRevision || 0) - (a.mappingRevision || 0)
                || Date.parse(b.updatedAt || "") - Date.parse(a.updatedAt || ""))[0];
            if (canonical) {
              await this.persistProviderMapping({ ...canonical, eventId: master.id,
                masterEventId: master.id, seriesId: first.seriesId,
                calendarId: profiles[profile].calendarId }, todoist);
              preRepairedMasterIds.add(master.id);
              recordOutcome("repaired");
              providerMappings = buildProjectMappingIndex(await todoist.listProjectComments(projectId, true)).parsed
                .filter(entry => entry.payload.profile === profile && entry.payload.projectId === projectId)
                .sort((a, b) => a.payload.taskId.localeCompare(b.payload.taskId)
                  || b.payload.mappingRevision - a.payload.mappingRevision
                  || Date.parse(b.payload.updatedAt) - Date.parse(a.payload.updatedAt));
            }
          }
        }
        continue;
      }
      const legacy = mappingFromProjectMappingComment(entries[0]);
      if (legacy.seriesId || legacy.masterEventId) continue;
      if (!/_\d{8}(?:T\d{6}Z)?$/.test(legacy.eventId)) continue;
      let occurrence: CalendarEvent;
      try { occurrence = await calendar.getEvent(legacy.eventId); }
      catch (error) {
        if ([404, 410].includes(Number((error as { status?: number }).status))) {
          if (/_\d{8}(?:T\d{6}Z)?$/.test(legacy.eventId))
            await markLegacyOccurrenceUnverified(taskId, legacy.eventId, "linked_occurrence_missing");
          continue;
        }
        throw error;
      }
      const masterId = occurrence.recurringEventId;
      if (!masterId) continue;
      let task: TodoistTask, master: CalendarEvent;
      try { [task, master] = await Promise.all([todoist.getTask(taskId), calendar.getEvent(masterId)]); }
      catch (error) {
        if ([404, 410].includes(Number((error as { status?: number }).status))) {
          await markLegacyOccurrenceUnverified(taskId, legacy.eventId, "linked_task_or_master_missing");
          continue;
        }
        throw error;
      }
      const shared = master.extendedProperties?.shared || {};
      const occurrenceShared = occurrence.extendedProperties?.shared || {};
      const linkedIds = [shared.taskId, shared.syncTaskId].filter((id): id is string => Boolean(id));
      const mismatchCategories = [
        ...(invalidCalendarCorrelationFields(shared).length || invalidCalendarCorrelationFields(occurrenceShared).length
          ? ["malformed_correlation"] : []),
        ...(task.id !== taskId ? ["task_identity_mismatch"] : []),
        ...(task.project_id !== projectId ? ["task_project_mismatch"] : []),
        ...(task.due?.is_recurring ? [] : ["task_due_not_recurring"]),
        ...(task.is_deleted ? ["task_deleted"] : []),
        ...(task.is_completed ? ["task_completed"] : []),
        ...(task.completed_at ? ["task_completed_at_present"] : []),
        ...(occurrence.id !== legacy.eventId || occurrence.recurringEventId !== master.id
          ? ["occurrence_identity_mismatch"] : []),
        ...(occurrence.status !== "confirmed" ? ["occurrence_not_live"] : []),
        ...(master.id !== masterId ? ["master_identity_mismatch"] : []),
        ...(master.status !== "confirmed" || !master.etag || !master.recurrence?.length || master.recurringEventId
          ? ["master_not_live_recurring"] : []),
        ...(!linkedIds.length ? ["master_owner_missing"] : []),
        ...(linkedIds.some(id => id !== task.id) ? ["master_owner_mismatch"] : []),
        ...(shared.syncProfile && shared.syncProfile !== profile ? ["profile_correlation_mismatch"] : []),
        ...(shared.syncCalendarId && shared.syncCalendarId !== profiles[profile].calendarId
          ? ["calendar_correlation_mismatch"] : []),
        ...(shared.syncMasterEventId && shared.syncMasterEventId !== master.id
          ? ["master_correlation_mismatch"] : []),
        ...(shared.syncSeriesId && shared.syncSeriesId !== task.id
          && shared.syncSeriesId !== (master.iCalUID || master.id) ? ["series_correlation_mismatch"] : []),
        ...(!calendarRecurrenceMatchesTodoist(master, task) ? ["recurrence_mismatch"] : []),
      ];
      if (mismatchCategories.length) {
        // A legacy occurrence comment can be the only surviving exact link
        // for a Calendar-owned series whose Todoist task was flattened to a
        // one-off. Upgrade it only when the linked occurrence is still the
        // task's exact due, the content agrees, and the full Calendar rule
        // (including explicit exceptions) is supported. This preserves the
        // task ID while refusing title/date-based recovery.
        const legacyConversionGuardFailures = [
          ...(invalidCalendarCorrelationFields(occurrenceShared).length ? ["legacy_occurrence_malformed_correlation"] : []),
          ...(!task.due?.is_recurring && !startsMatch(occurrence, task) ? ["legacy_task_due_mismatch"] : []),
          ...(!task.due?.is_recurring && normalizedText(occurrence.summary) !== normalizedText(task.content)
            ? ["legacy_task_content_mismatch"] : []),
          ...(!task.due?.is_recurring
            && normalizedDescription(occurrence.description) !== normalizedDescription(task.description)
            ? ["legacy_task_description_mismatch"] : []),
          ...(!task.due?.is_recurring && [occurrenceShared.taskId, occurrenceShared.syncTaskId]
            .some(id => id && id !== task.id) ? ["legacy_occurrence_correlation_conflict"] : []),
          ...(!task.due?.is_recurring && providerMappings.some(entry => entry.payload.taskId !== task.id
            && (entry.payload.masterEventId === master.id
              || entry.payload.seriesId === (master.iCalUID || master.id)))
            ? ["legacy_series_mapping_conflict"] : []),
        ];
        const convertibleLegacyMismatch = mismatchCategories.length > 0
          && legacyConversionGuardFailures.length === 0
          && mismatchCategories.every(category => ["task_due_not_recurring", "master_owner_missing", "recurrence_mismatch"].includes(category))
          && !task.is_deleted && !task.is_completed && !task.completed_at
          && task.project_id === projectId && !task.due?.is_recurring
          && occurrence.status === "confirmed" && occurrence.recurringEventId === master.id
          && master.status === "confirmed" && master.etag && master.recurrence?.length && !master.recurringEventId
          && linkedIds.length === 0
          && (!shared.syncProfile || shared.syncProfile === profile)
          && (!shared.syncCalendarId || shared.syncCalendarId === profiles[profile].calendarId)
          && (!shared.syncMasterEventId || shared.syncMasterEventId === master.id)
          && (!shared.syncSeriesId || shared.syncSeriesId === (master.iCalUID || master.id))
          && (!occurrenceShared.taskId || occurrenceShared.taskId === task.id)
          && (!occurrenceShared.syncTaskId || occurrenceShared.syncTaskId === task.id)
          && (!occurrenceShared.syncProfile || occurrenceShared.syncProfile === profile)
          && (!occurrenceShared.syncCalendarId || occurrenceShared.syncCalendarId === profiles[profile].calendarId)
          && (!occurrenceShared.syncMasterEventId || occurrenceShared.syncMasterEventId === master.id)
          && (!occurrenceShared.syncSeriesId || occurrenceShared.syncSeriesId === (master.iCalUID || master.id))
          && startsMatch(occurrence, task)
          && normalizedText(occurrence.summary) === normalizedText(task.content)
          && normalizedDescription(occurrence.description) === normalizedDescription(task.description)
          && !(providerMappings.some(entry => entry.payload.taskId !== task.id
            && (entry.payload.masterEventId === master.id
              || entry.payload.seriesId === (master.iCalUID || master.id))));
        if (convertibleLegacyMismatch) {
          const recurrenceCandidate = finiteCalendarRuleCandidate(master)
            || nativeCalendarRecurrenceCandidate(master);
          if (!recurrenceCandidate) {
            await this.state.audit(profile, "calendar_recurrence_legacy_one_off_rule_unsupported", {
              taskId: task.id, masterEventId: master.id, reason: "rule_outside_supported_native_subset",
            });
            recordOutcome("unsupported", "legacy_one_off_rule_unsupported", {
              provider: "calendar", id: master.id, title: master.summary || task.content,
              recurrence: master.recurrence?.join("; "), url: calendarDiagnosticUrl(master),
            });
            continue;
          }
          const occurrenceStart = occurrence.start?.dateTime || occurrence.start?.date;
          const timeZone = await this.verifiedCalendarRecurrenceTimeZone(profile, calendar, todoist, master, {
            seriesId: master.iCalUID || master.id, masterEventId: master.id,
          });
          if (!timeZone) {
            recordOutcome("unsupported", "legacy_timezone_unverified", {
              provider: "calendar", id: master.id, title: master.summary || task.content,
              recurrence: master.recurrence?.join("; "), url: calendarDiagnosticUrl(master),
            });
            continue;
          }
          const instances = occurrenceStart
            ? await listBoundedRecurrenceInstances(calendar, master.id, occurrenceStart) : [];
          const exactOccurrences = instances.filter(item => item.id === occurrence.id
            && item.status === "confirmed" && item.recurringEventId === master.id && startsMatch(item, task));
          const recurrence = timeZone && exactOccurrences.length === 1
            ? await verifiedCalendarOwnedRecurrence(master, instances, timeZone,
              calendar.listExplicitSeriesExceptions?.bind(calendar)) : undefined;
          if (!occurrenceStart) legacyConversionGuardFailures.push("legacy_occurrence_start_missing");
          else if (exactOccurrences.length !== 1) legacyConversionGuardFailures.push("legacy_occurrence_inventory_unverified");
          if (!timeZone) legacyConversionGuardFailures.push("legacy_timezone_unverified");
          else if (exactOccurrences.length === 1 && !recurrence)
            legacyConversionGuardFailures.push("legacy_recurrence_inventory_unverified");
          if (recurrence && occurrence.etag) {
            const [freshTask, freshMaster, freshOccurrence, freshComment] = await Promise.all([
              todoist.getTask(task.id), calendar.getEvent(master.id), calendar.getEvent(occurrence.id),
              todoist.getComment(entries[0].comment.id),
            ]);
            const freshParsed = parseMappingComment(freshComment);
            const freshEvidenceUnchanged = Boolean(freshTask.updated_at === task.updated_at && !freshTask.due?.is_recurring
              && sameCalendarDeltaTaskEvidence(task, freshTask)
              && !invalidCalendarCorrelationFields(freshMaster.extendedProperties?.shared || {}).length
              && !invalidCalendarCorrelationFields(freshOccurrence.extendedProperties?.shared || {}).length
              && freshMaster.etag === master.etag && freshMaster.status === "confirmed"
              && freshOccurrence.etag === occurrence.etag && freshOccurrence.status === "confirmed"
              && freshOccurrence.recurringEventId === master.id && startsMatch(freshOccurrence, freshTask)
              && (!freshOccurrence.extendedProperties?.shared?.taskId
                || freshOccurrence.extendedProperties.shared.taskId === freshTask.id)
              && (!freshOccurrence.extendedProperties?.shared?.syncTaskId
                || freshOccurrence.extendedProperties.shared.syncTaskId === freshTask.id)
              && (!freshOccurrence.extendedProperties?.shared?.syncProfile
                || freshOccurrence.extendedProperties.shared.syncProfile === profile)
              && (!freshOccurrence.extendedProperties?.shared?.syncCalendarId
                || freshOccurrence.extendedProperties.shared.syncCalendarId === profiles[profile].calendarId)
              && freshParsed && !("error" in freshParsed)
              && freshComment.id === legacy.projectCommentId && freshComment.project_id === projectId
              && freshParsed.payload.taskId === task.id && freshParsed.payload.eventId === occurrence.id
              && freshParsed.payload.mappingRevision === legacy.mappingRevision
              && freshParsed.payload.updatedAt === legacy.updatedAt);
            const blocked = await this.state.syncBlocked(profile, { taskId: task.id, eventId: master.id })
              || await this.state.syncBlocked(profile, { taskId: task.id, eventId: occurrence.id });
            const mutationAllowed = await this.state.mutationAllowed(profile);
            if (!freshEvidenceUnchanged) legacyConversionGuardFailures.push("legacy_live_evidence_changed");
            if (blocked) legacyConversionGuardFailures.push("legacy_sync_blocked");
            if (!mutationAllowed) legacyConversionGuardFailures.push("legacy_mutations_unavailable");
            if (freshEvidenceUnchanged && !blocked && mutationAllowed) {
              const stableSeriesId = master.iCalUID || master.id;
              const { activeInstanceId: _activeInstanceId, originalStart: _originalStart,
                activeEffectiveStart: _activeEffectiveStart, ...stableLegacy } = legacy;
              const promoted: Mapping = {
                ...stableLegacy, profile, projectId, calendarId: profiles[profile].calendarId,
                eventId: master.id, masterEventId: master.id, seriesId: stableSeriesId,
                updatedAt: new Date().toISOString(),
              };
              const saved = await this.persistProviderMapping(promoted, todoist, {
                masterEtag: freshMaster.etag!, task: freshTask, occurrence: freshOccurrence, previous: legacy,
              }, legacy, freshOccurrence);
              if (saved.eventId !== master.id || saved.masterEventId !== master.id
                || saved.seriesId !== stableSeriesId || saved.activeInstanceId || saved.originalStart
                || saved.activeEffectiveStart)
                throw new Error("Legacy one-off mapping promotion did not verify stable series identity");
              await this.state.recordMutation(profile);
              promotedLegacyTaskIds.add(taskId);
              await this.state.audit(profile, "todoist_recurrence_legacy_one_off_mapping_promoted", {
                taskId, masterEventId: master.id, eventId: occurrence.id,
              });
              const delivery: Delivery = {
                id: `snapshot-reconcile:${profile}:legacy-one-off-conversion:${master.id}:${task.id}:${new Date().toISOString()}`,
                kind: "calendar", profile, mode: "aws", receivedAt: new Date().toISOString(), headers: {},
                body: JSON.stringify({ kind: "calendar", event: master }),
              };
              try {
                recordOutcome(await this.applyCalendarSeries(delivery, master, todoist, recordSingleDiagnostic, freshOccurrence), undefined, calendarDetail(master));
              } catch (error) {
                throw new ReconciliationItemError(error, { stage: "recurrence", taskId: task.id, eventId: master.id });
              }
              reconciledLegacyOneOffMasterIds.add(master.id);
              continue;
            }
          }
          if (recurrence && !occurrence.etag) legacyConversionGuardFailures.push("legacy_occurrence_etag_missing");
        }
        await markLegacyOccurrenceUnverified(taskId, legacy.eventId,
          "provider_identity_or_recurrence_mismatch", [...mismatchCategories, ...legacyConversionGuardFailures]);
        continue;
      }
      const due = taskDateTime(task) || task.due?.date;
      if (!due || !startsMatch(occurrence, task)) {
        await markLegacyOccurrenceUnverified(taskId, legacy.eventId, "mapped_occurrence_does_not_match_current_due");
        continue;
      }
      const candidates = (await listBoundedRecurrenceInstances(calendar, master.id, due)).filter(item =>
        item.status === "confirmed" && item.recurringEventId === master.id && startsMatch(item, task));
      if (candidates.length !== 1 || candidates[0].id !== occurrence.id) {
        await markLegacyOccurrenceUnverified(taskId, legacy.eventId, "current_occurrence_not_unique");
        continue;
      }
      const active = await calendar.getEvent(occurrence.id);
      const [freshTask, freshMaster, freshComment] = await Promise.all([
        todoist.getTask(task.id), calendar.getEvent(master.id), todoist.getComment(entries[0].comment.id),
      ]);
      const freshParsed = parseMappingComment(freshComment);
      if (!occurrence.etag || active.id !== occurrence.id || active.etag !== occurrence.etag || active.status !== "confirmed"
        || active.recurringEventId !== master.id || !startsMatch(active, freshTask)
        || freshMaster.id !== master.id || freshMaster.etag !== master.etag
        || invalidCalendarCorrelationFields(freshMaster.extendedProperties?.shared || {}).length
        || invalidCalendarCorrelationFields(active.extendedProperties?.shared || {}).length
        || freshTask.updated_at !== task.updated_at || !freshParsed || "error" in freshParsed
        || freshComment.id !== legacy.projectCommentId || freshComment.project_id !== projectId
        || freshParsed.payload.taskId !== task.id || freshParsed.payload.eventId !== occurrence.id
        || freshParsed.payload.mappingRevision !== legacy.mappingRevision
        || freshParsed.payload.updatedAt !== legacy.updatedAt) {
        await markLegacyOccurrenceUnverified(taskId, legacy.eventId, "provider_identity_changed_before_promotion");
        continue;
      }
      if (await this.state.syncBlocked(profile, { taskId, eventId: master.id })
        || await this.state.syncBlocked(profile, { taskId, eventId: occurrence.id })
        || !await this.state.mutationAllowed(profile)) {
        await this.state.audit(profile, "calendar_recurrence_legacy_occurrence_promotion_blocked", {
          taskId, eventId: legacy.eventId, masterEventId: master.id,
        });
        recordOutcome("blocked");
        continue;
      }
      const seriesId = shared.syncSeriesId || (shared.todoistPhaseBVersion === "1" || shared.todoistRecurrence
        ? task.id : master.iCalUID || master.id);
      const { activeInstanceId: _activeInstanceId, originalStart: _originalStart,
        activeEffectiveStart: _activeEffectiveStart, ...stableLegacy } = legacy;
      const promoted: Mapping = {
        ...stableLegacy, profile, projectId, calendarId: profiles[profile].calendarId,
        eventId: master.id, masterEventId: master.id, seriesId,
        syncBaseline: providerSyncBaseline(freshTask, active, freshMaster),
        updatedAt: new Date().toISOString(),
      };
      const saved = await this.persistProviderMapping(promoted, todoist, {
        masterEtag: freshMaster.etag!, task: freshTask, occurrence: active,
        previous: legacy,
      }, legacy, active);
      if (saved.eventId !== master.id || saved.masterEventId !== master.id || saved.seriesId !== seriesId
        || saved.activeInstanceId || saved.originalStart || saved.activeEffectiveStart)
        throw new Error("Legacy occurrence mapping promotion did not verify stable series identity");
      await this.state.recordMutation(profile);
      promotedLegacyTaskIds.add(taskId);
      await this.state.audit(profile, "todoist_recurrence_legacy_occurrence_mapping_promoted", {
        taskId, masterEventId: master.id, eventId: occurrence.id,
      });
    }
    if (promotedLegacyTaskIds.size) {
      providerMappings = buildProjectMappingIndex(await todoist.listProjectComments(projectId, true)).parsed
        .filter(entry => entry.payload.profile === profile && entry.payload.projectId === projectId)
        .sort((a, b) => a.payload.taskId.localeCompare(b.payload.taskId)
          || b.payload.mappingRevision - a.payload.mappingRevision
          || Date.parse(b.payload.updatedAt) - Date.parse(a.payload.updatedAt));
    }
    let mappedTaskIds = new Set(providerMappings.map(entry => entry.payload.taskId));
    // Reconcile each exact provider series through the same handler used by
    // webhooks. Choose the handler from current Calendar recurrence metadata;
    // mapping owner labels are not part of dispatch.
    let recurrenceMappings = providerMappings.map(mappingFromProjectMappingComment)
      .filter(mapping => mapping.seriesId && mapping.masterEventId);
    let masterIds = [...new Set(recurrenceMappings.map(mapping => mapping.masterEventId!))].sort();
    let linkedTaskInventory: Map<string, CalendarEvent[]> | undefined;
    const linkedCalendarEvents = async (taskId: string): Promise<CalendarEvent[]> => {
      if (typeof calendar.listTaskLinkInventory !== "function") {
        if (typeof calendar.listLinkedEventsByTodoistTaskId !== "function") return [];
        return calendar.listLinkedEventsByTodoistTaskId(taskId);
      }
      if (!linkedTaskInventory) {
        // SnapshotReconciler already builds a complete Calendar inventory for
        // unmapped candidate discovery. Reuse it instead of scanning history
        // a second time; direct callers fall back to the same bounded reader.
        const inventory = calendarSnapshot || await calendar.listTaskLinkInventory();
        linkedTaskInventory = new Map();
        for (const event of inventory) {
          const shared = event.extendedProperties?.shared || {};
          for (const id of new Set([shared.taskId, shared.syncTaskId].filter((value): value is string => Boolean(value)))) {
            const events = linkedTaskInventory.get(id) || [];
            events.push(event);
            linkedTaskInventory.set(id, events);
          }
        }
      }
      return (linkedTaskInventory.get(taskId) || []).map(event => structuredClone(event));
    };
    // Resolve an exact Calendar split before the stale mapped predecessor is
    // verified. Reuse the same Calendar series handler as the scheduled
    // continuation path so its existing split guards remain authoritative.
    if (typeof calendar.listLinkedEventsByTodoistTaskId === "function"
      || typeof calendar.listTaskLinkInventory === "function") {
      const checked = new Set(masterIds);
      for (const mapping of recurrenceMappings) {
        for (const linkedMasterId of [...new Set((await linkedCalendarEvents(mapping.taskId))
          .filter(event => event.status !== "cancelled"
            && (event.extendedProperties?.shared?.taskId === mapping.taskId
              || event.extendedProperties?.shared?.syncTaskId === mapping.taskId))
          .map(event => event.recurringEventId || event.id))].sort()) {
          if (checked.has(linkedMasterId) || linkedMasterId === mapping.masterEventId) continue;
          checked.add(linkedMasterId);
          let continuation: CalendarEvent;
          try { continuation = await calendar.getEvent(linkedMasterId); }
          catch (error) {
            if (calendarEventGoneOnDirectRead(error)) continue;
            throw error;
          }
          if (continuation.status !== "confirmed" || !boundedWeeklyCadenceMaster(continuation)) continue;
          const receivedAt = new Date().toISOString();
          const delivery: Delivery = {
            id: `snapshot-reconcile:${profile}:calendar-continuation:${linkedMasterId}:${receivedAt}`,
            kind: "calendar", profile, mode: "aws", receivedAt, headers: {},
            body: JSON.stringify({ kind: "calendar", event: continuation }),
          };
          const outcome = await this.applyCalendarSeries(delivery, continuation, todoist, recordSingleDiagnostic);
          recordOutcome(outcome, undefined, calendarDetail(continuation));
          if (outcome === "repaired") {
            providerMappings = buildProjectMappingIndex(await todoist.listProjectComments(projectId, true)).parsed
              .filter(entry => entry.payload.profile === profile && entry.payload.projectId === projectId)
              .sort((a, b) => a.payload.taskId.localeCompare(b.payload.taskId)
                || b.payload.mappingRevision - a.payload.mappingRevision
                || Date.parse(b.payload.updatedAt) - Date.parse(a.payload.updatedAt));
            mappedTaskIds = new Set(providerMappings.map(entry => entry.payload.taskId));
            recurrenceMappings = providerMappings.map(mappingFromProjectMappingComment)
              .filter(candidate => candidate.seriesId && candidate.masterEventId);
            masterIds = [...new Set(recurrenceMappings.map(candidate => candidate.masterEventId!))].sort();
          }
        }
      }
    }
    for (const masterEventId of masterIds) {
      if (preRepairedMasterIds.has(masterEventId)) continue;
      if (reconciledLegacyOneOffMasterIds.has(masterEventId)) continue;
      let master: CalendarEvent;
      try { master = await calendar.getEvent(masterEventId); }
      catch (error) {
        if (!calendarEventGoneOnDirectRead(error)) throw error;
        await this.state.audit(profile, "calendar_recurrence_recovery_stale_master", { masterEventId });
        recordOutcome("stale", "master_missing");
        continue;
      }
      if (master.status === "confirmed" && !master.recurrence?.length) {
        // A recurrence can be lost from a Todoist-owned master while the exact
        // task/master mapping remains intact. Repair only the narrowly
        // verifiable all-day case: the persisted mapping, Calendar ownership
        // metadata, title/description, original DTSTART and current Todoist
        // occurrence must all agree with one unbounded native rule.
        const claims = recurrenceMappings.filter(mapping => mapping.masterEventId === masterEventId);
        const claim = claims.length === 1 ? claims[0] : undefined;
        const shared = master.extendedProperties?.shared || {};
        if (claim && master.id === claim.eventId && !master.recurringEventId && master.etag
          && claim.profile === profile && claim.taskId === claim.seriesId
          && claim.projectId === profiles[profile].todoistProjectId
          && claim.calendarId === profiles[profile].calendarId
          && shared.syncSchemaVersion === "2" && shared.syncProfile === profile
          && shared.syncCalendarId === profiles[profile].calendarId
          && shared.taskId === claim.taskId && shared.syncTaskId === claim.taskId
          && shared.syncEventId === master.id && shared.syncMasterEventId === master.id
          && shared.syncSeriesId === claim.taskId
          && master.start?.date && !master.start.dateTime) {
          const task = await todoist.getTask(claim.taskId).catch(error => {
            if ([404, 410].includes(Number((error as { status?: number }).status))) return undefined;
            throw error;
          });
          const due = task?.due?.date;
          const expectedRule = task?.due?.is_recurring ? todoistRecurrenceToRrule(task) : undefined;
          const todoistSemantic = task?.due?.is_recurring && due && expectedRule
            ? classifyTodoistRule(todoistRecurrenceKey(task) || "", { start: due }).semantic : undefined;
          const calendarSemantic = expectedRule
            ? classifyCalendarRule(expectedRule, { start: master.start.date }).semantic : undefined;
          const phaseVerified = Boolean(due && todoistSemantic && calendarSemantic
            && recurrenceCadenceMatchesAtDate(calendarSemantic, todoistSemantic, due));
          const stateMatches = Boolean(task && !task.is_deleted && !task.is_completed && !task.completed_at
            && task.project_id === profiles[profile].todoistProjectId
            && normalizedText(master.summary) === normalizedText(task.content)
            && normalizedDescription(master.description) === normalizedDescription(task.description)
            && phaseVerified);
          if (stateMatches && expectedRule && await this.state.mutationAllowed(profile)
            && !await this.state.syncBlocked(profile, { taskId: task!.id, eventId: master.id })) {
            const live = await calendar.getEvent(master.id);
            const liveTask = await todoist.getTask(task!.id);
            if (live.etag === master.etag && live.status === "confirmed" && !live.recurrence?.length
              && liveTask.updated_at === task!.updated_at && liveTask.due?.string === task!.due?.string
              && liveTask.due?.date === due && todoistRecurrenceToRrule(liveTask) === expectedRule) {
              const repaired = await calendar.upsertEventIfUnchanged({
                ...live,
                recurrence: [expectedRule],
                extendedProperties: {
                  ...live.extendedProperties,
                  shared: { ...shared, todoistRecurrence: todoistRecurrenceKey(liveTask) || "" },
                },
              }, live.id, live.etag!);
              if (repaired.id === master.id && calendarRuleMatches(repaired, expectedRule)) {
                await this.state.recordMutation(profile);
                await this.state.audit(profile, "todoist_recurrence_missing_calendar_rule_repaired", {
                  taskId: task!.id, masterEventId: master.id,
                });
                recordOutcome("repaired");
                continue;
              }
            }
          }
        }
      }
      if (master.status === "cancelled" || !master.recurrence?.length) {
        await this.state.audit(profile, "calendar_recurrence_recovery_stale_master", { masterEventId });
        recordOutcome("stale", "master_not_live");
        continue;
      }
      const shared = master.extendedProperties?.shared || {};
      const linkedTaskIds = new Set([shared.taskId, shared.syncTaskId]
        .filter((id): id is string => typeof id === "string" && id.length > 0));
      const mapped = recurrenceMappings.filter(mapping => mapping.masterEventId === masterEventId);
      const candidateTaskIds = [...new Set(mapped.map(mapping => mapping.taskId))];
      const uniqueTaskId = shared.taskId || (candidateTaskIds.length === 1 ? candidateTaskIds[0] : undefined);
      const correlationMismatch = invalidCalendarCorrelationFields(shared).length > 0 || linkedTaskIds.size > 1
        || Boolean(shared.syncSchemaVersion && shared.syncSchemaVersion !== "2")
        || Boolean(shared.syncProfile && shared.syncProfile !== profile)
        || Boolean(shared.syncCalendarId && shared.syncCalendarId !== profiles[profile].calendarId)
        || Boolean(shared.syncEventId && shared.syncEventId !== master.id)
        || Boolean(shared.syncMasterEventId && shared.syncMasterEventId !== master.id)
        || Boolean(shared.syncSeriesId && uniqueTaskId
          && shared.syncSeriesId !== uniqueTaskId && shared.syncSeriesId !== (master.iCalUID || master.id));
      if (correlationMismatch) {
        await this.state.audit(profile, "calendar_recurrence_provider_correlation_ambiguous", {
          masterEventId, candidateTaskIds: [...new Set([...linkedTaskIds, ...candidateTaskIds])].sort(),
        });
        recordOutcome("unverified", "provider_correlation_mismatch");
        continue;
      }
      const taskId = shared.taskId || (new Set(mapped.map(mapping => mapping.taskId)).size === 1
        ? mapped[0]?.taskId : undefined);
      if (candidateTaskIds.length > 1 || shared.taskId && candidateTaskIds.length === 1
        && candidateTaskIds[0] !== shared.taskId) {
        await this.state.audit(profile, "calendar_recurrence_provider_correlation_ambiguous", {
          masterEventId, taskId: shared.taskId, candidateTaskIds,
        });
        recordOutcome("blocked");
        continue;
      }
      const receivedAt = new Date().toISOString();
      let exactTask: TodoistTask | undefined;
      let exactMapping = taskId ? mapped.find(mapping => mapping.taskId === taskId) : undefined;
      if (taskId) {
        if (hasFiniteCalendarRecurrence(master) && exactMapping) {
          const relatedCalendarEvents = await linkedCalendarEvents(taskId);
          if (await this.retireNaturallyExpiredCalendarSeries(profile, exactMapping, master, taskId,
            calendar, todoist, relatedCalendarEvents)) continue;
        }
        try { exactTask = await todoist.getTask(taskId); }
        catch (error) {
          if (![404, 410].includes(Number((error as { status?: number }).status))) throw error;
        }
        const exactTaskIsCompleted = Boolean(exactTask && (exactTask.is_completed || exactTask.completed_at));
        const exactCompletedCorrelation = Boolean(exactTaskIsCompleted && exactTask
          && exactTask.id === taskId && exactTask.project_id === projectId
          && shared.taskId === taskId
          && (!shared.syncTaskId || shared.syncTaskId === taskId)
          && (!shared.syncProfile || shared.syncProfile === profile)
          && (!shared.syncCalendarId || shared.syncCalendarId === profiles[profile].calendarId)
          && (!exactMapping || exactMapping.profile === profile && exactMapping.projectId === projectId
            && exactMapping.calendarId === profiles[profile].calendarId
            && exactMapping.taskId === taskId && exactMapping.masterEventId === master.id));
        if (exactCompletedCorrelation) {
          recordOutcome("excluded", "completed_task", {
            provider: "calendar", id: master.id, title: master.summary || exactTask?.content,
            recurrence: master.recurrence?.join("; "), url: calendarDiagnosticUrl(master),
            counterpartUrl: exactTask?.url || `https://app.todoist.com/app/task/${encodeURIComponent(taskId)}`,
          });
          continue;
        }
        if (exactTask && (exactTask.is_deleted || exactTask.is_completed || exactTask.completed_at
          || profileForTodoistProject(exactTask.project_id) !== profile)) exactTask = undefined;
      }
      if (exactTask) {
        const verifiedPairDetail = () => ({
          ...calendarDetail(master, exactTask!.content),
          ...(exactTask!.id === taskId && exactTask!.project_id === projectId && shared.taskId === taskId
            && (!exactMapping || exactMapping.profile === profile && exactMapping.projectId === projectId
              && exactMapping.calendarId === profiles[profile].calendarId && exactMapping.masterEventId === master.id
              && exactMapping.taskId === taskId)
            ? { counterpartUrl: exactTask!.url || `https://app.todoist.com/app/task/${encodeURIComponent(exactTask!.id)}` }
            : {}),
        });
        const expectedRule = todoistRecurrenceToRrule(exactTask);
        const resolvedMapping = exactMapping
          ? await this.resolveCurrentOccurrence(profile, exactMapping, todoist) : undefined;
        const activeId = resolvedMapping?.activeInstanceId;
        let mappedActive: CalendarEvent | undefined;
        if (activeId) {
          try { mappedActive = await calendar.getEvent(activeId); }
          catch (error) { if (![404, 410].includes(Number((error as { status?: number }).status))) throw error; }
        }
        const canBootstrapProviderBaseline = Boolean(exactMapping && !exactMapping.syncBaseline
          && exactMapping.profile === profile && exactMapping.taskId === exactTask.id
          && exactMapping.masterEventId === master.id && shared.taskId === exactTask.id
          && expectedRule && calendarRuleMatches(master, expectedRule)
          && mappedActive?.status === "confirmed" && mappedActive.recurringEventId === master.id
          && startsMatch(mappedActive, exactTask)
          && normalizedText(master.summary) === normalizedText(exactTask.content)
          && normalizedDescription(master.description) === normalizedDescription(exactTask.description));
        if (canBootstrapProviderBaseline) {
          if (await this.state.syncBlocked(profile, { taskId: exactTask.id, eventId: master.id })) {
            recordOutcome(await this.recurrenceControlOutcome(profile, { taskId: exactTask.id, eventId: master.id }));
            continue;
          }
          if (!await this.state.mutationAllowed(profile)) {
            await this.state.audit(profile, "calendar_recurrence_provider_baseline_bootstrap_suppressed", {
              taskId: exactTask.id, masterEventId: master.id,
            });
            recordOutcome("blocked");
            continue;
          }
          const bootstrapped = await this.persistProviderMapping({
            ...exactMapping!, projectId, calendarId: profiles[profile].calendarId,
          }, todoist);
          const verified = await this.verifyTodoistSeriesPair(profile, exactTask.id, master.id, calendar, todoist, {
            taskUpdatedAt: exactTask.updated_at, masterUpdated: master.updated, mapping: bootstrapped,
            onDiagnostic: recordDiagnostic,
          });
          recordOutcome(verified, undefined, verifiedPairDetail());
          continue;
        }
        const changes = providerRecurrenceChanges(exactTask, master, exactMapping?.syncBaseline, exactMapping);
        // A finite Calendar weekly rule carries an explicit terminal boundary.
        // If the exact mapped Todoist task still has the same weekly cadence
        // but no end condition, let the guarded common series writer mirror
        // that boundary before due-advance recovery considers the old due.
        const exactFiniteBoundaryPair = Boolean(finiteWeeklyCalendarRuleCandidate(master)
          && exactMapping?.profile === profile && exactMapping.projectId === projectId
          && exactMapping.calendarId === profiles[profile].calendarId
          && exactMapping.taskId === exactTask.id && exactMapping.masterEventId === master.id
          && exactMapping.seriesId
          && (exactMapping.seriesId !== exactTask.id
            || shared.syncHistoryMasterId && shared.syncSplitVersion === "1")
          && exactMapping.eventId === master.id && exactMapping.syncBaseline
          && changes && !changes.todoistChanged && !changes.calendarChanged
          && exactTask.due?.is_recurring && !/\b(?:ending|until)\b/i.test(exactTask.due.string || ""));
        if (exactFiniteBoundaryPair) {
          const delivery: Delivery = {
            id: `snapshot-reconcile:${profile}:finite-weekly-boundary:${master.id}:${exactTask.id}:${receivedAt}`,
            kind: "calendar", profile, mode: "aws", receivedAt, headers: {},
            body: JSON.stringify({ kind: "calendar", event: master }),
          };
          try { recordOutcome(await this.applyCalendarSeries(delivery, master, todoist, recordSingleDiagnostic), undefined, calendarDetail(master)); }
          catch (error) {
            throw new ReconciliationItemError(error, { stage: "recurrence", taskId: exactTask.id, eventId: master.id });
          }
          continue;
        }
        // Resolve a uniquely baselined moved exception before comparing a
        // native recurring due whose anchor may have advanced from the moved
        // effective date. The transient exception identity lets the due-only
        // recovery distinguish progress from a changed recurrence rule.
        if (exactMapping && (!changes || !changes.calendarChanged) && await this.reconcileMovedOccurrenceDue(
          profile, exactTask, master, exactMapping, calendar, todoist,
        )) {
          recordOutcome("repaired");
          continue;
        }
        const verifiedCalendarOwnedOneOff = Boolean(!exactTask.due?.is_recurring && exactTask.due?.date
          && exactMapping && exactMapping.profile === profile
          && exactMapping.projectId === projectId && exactMapping.calendarId === profiles[profile].calendarId
          && exactMapping.taskId === exactTask.id && exactMapping.masterEventId === master.id
          && exactMapping.seriesId && exactMapping.seriesId !== exactTask.id
          && exactMapping.syncBaseline && changes
          && !changes.todoistChanged
          && shared.taskId === exactTask.id
          && (!shared.syncTaskId || shared.syncTaskId === exactTask.id)
          && (!shared.syncProfile || shared.syncProfile === profile)
          && (!shared.syncCalendarId || shared.syncCalendarId === profiles[profile].calendarId));
        if (verifiedCalendarOwnedOneOff) {
          // A stable Calendar-series mapping and the field-level baseline
          // prove the one-off recurrence is unchanged in Todoist. A later
          // Todoist updated_at is not recurrence-edit evidence: failed
          // Calendar writes can roll back the due after the master edit.
          const target = taskDateTime(exactTask) || exactTask.due?.date;
          const candidates = target ? (await listBoundedRecurrenceInstances(calendar, master.id, target))
            .filter(event => event.status === "confirmed" && event.recurringEventId === master.id
              && event.originalStartTime && startsMatch(event, exactTask)
              && event.extendedProperties?.shared?.taskId === exactTask.id
              && (!event.extendedProperties.shared.syncTaskId || event.extendedProperties.shared.syncTaskId === exactTask.id)
              && (!event.extendedProperties.shared.syncProfile || event.extendedProperties.shared.syncProfile === profile)
              && (!event.extendedProperties.shared.syncCalendarId || event.extendedProperties.shared.syncCalendarId === profiles[profile].calendarId))
            : [];
          if (candidates.length === 1) {
            const listed = candidates[0];
            const live = await calendar.getEvent(listed.id);
            if (live.id === listed.id && live.etag === listed.etag && live.status === "confirmed"
              && live.recurringEventId === master.id && startsMatch(live, exactTask)
              && live.extendedProperties?.shared?.taskId === exactTask.id
              && (!live.extendedProperties.shared.syncProfile || live.extendedProperties.shared.syncProfile === profile)
              && (!live.extendedProperties.shared.syncCalendarId || live.extendedProperties.shared.syncCalendarId === profiles[profile].calendarId)) {
              const calendarDelivery: Delivery = {
                id: `snapshot-reconcile:${profile}:calendar-legacy-one-off:${master.id}:${exactTask.id}:${receivedAt}`,
                kind: "calendar", profile, mode: "aws", receivedAt, headers: {},
                body: JSON.stringify({ kind: "calendar", event: master }),
              };
              try { recordOutcome(await this.applyCalendarSeries(calendarDelivery, master, todoist, recordSingleDiagnostic), undefined, calendarDetail(master)); }
              catch (error) {
                throw new ReconciliationItemError(error, { stage: "recurrence", taskId: exactTask.id, eventId: master.id });
              }
              continue;
            }
          }
        }
        if (changes && !changes.todoistChanged && !changes.calendarChanged) {
          const verified = await this.verifyTodoistSeriesPair(profile, exactTask.id, master.id, calendar, todoist, {
            taskUpdatedAt: exactTask.updated_at, masterUpdated: master.updated, mapping: exactMapping,
            onDiagnostic: recordDiagnostic,
          });
          recordOutcome(promotedLegacyTaskIds.has(exactTask.id) && verified === "converged" ? "repaired" : verified,
            undefined, calendarDetail(master, exactTask.content));
          continue;
        }
        if (!changes && calendarRecurrenceMatchesTodoist(master, exactTask)) {
          const verified = await this.verifyTodoistSeriesPair(profile, exactTask.id, master.id, calendar, todoist, {
            taskUpdatedAt: exactTask.updated_at, masterUpdated: master.updated, mapping: exactMapping,
            onDiagnostic: recordDiagnostic,
          });
          recordOutcome(verified, undefined, verifiedPairDetail());
          continue;
        }
        let routeToTodoist: boolean | undefined;
        if (changes?.todoistChanged && !changes.calendarChanged) routeToTodoist = true;
        else if (changes?.calendarChanged && !changes.todoistChanged) routeToTodoist = false;
        else if (changes?.todoistChanged && changes.calendarChanged) {
          // Latest provider timestamp wins; Calendar is the deterministic
          // tie-break for an indistinguishable series-rule edit.
          routeToTodoist = recurrenceEditWinner(exactTask.updated_at, master.updated) === "todoist";
        }
        if (routeToTodoist === undefined) {
          if (!nativeCalendarRecurrenceCandidate(master) && !finiteCalendarRuleCandidate(master)) {
            const calendarDelivery: Delivery = {
              id: `snapshot-reconcile:${profile}:calendar-series:${masterEventId}:${receivedAt}`,
              kind: "calendar", profile, mode: "aws", receivedAt, headers: {},
              body: JSON.stringify({ kind: "calendar", event: master }),
            };
            try { recordOutcome(await this.applyCalendarSeries(calendarDelivery, master, todoist, recordSingleDiagnostic), undefined, calendarDetail(master)); }
            catch (error) {
              throw new ReconciliationItemError(error, { stage: "recurrence", eventId: masterEventId });
            }
            continue;
          }
          if (exactTask.due?.is_recurring && !expectedRule) {
            const verified = await this.verifyTodoistSeriesPair(profile, exactTask.id, master.id, calendar, todoist, {
              taskUpdatedAt: exactTask.updated_at, masterUpdated: master.updated, mapping: exactMapping,
              onDiagnostic: recordDiagnostic,
            });
            recordOutcome(verified, undefined, verifiedPairDetail());
            continue;
          }
          await this.state.audit(profile, "calendar_recurrence_reconciliation_unverified", {
            taskId: exactTask.id, masterEventId: master.id,
            reasons: ["provider_recurrence_baseline_missing_or_ambiguous"],
            reason: "provider_recurrence_baseline_missing_or_ambiguous",
          });
          recordOutcome("unverified", "provider_recurrence_baseline_missing_or_ambiguous");
          continue;
        }
        if (routeToTodoist) {
          const delivery: Delivery = {
            id: `snapshot-reconcile:${profile}:todoist-series:${exactTask.id}:${exactTask.updated_at || receivedAt}`,
            kind: "todoist", profile, mode: "aws", receivedAt,
            headers: { "x-todoist-calendar-sync-reconcile": "true" },
            body: JSON.stringify({ event_name: "item:updated", event_data: exactTask,
              event_data_extra: { old_item: exactTask } }),
          };
          await this.processTodoist(delivery, { reconciliation: true });
          const verified = await this.verifyTodoistSeriesPair(profile, exactTask.id, master.id, calendar, todoist, {
            taskUpdatedAt: exactTask.updated_at, masterUpdated: master.updated, mapping: exactMapping,
            onDiagnostic: recordDiagnostic,
          });
          recordOutcome(verified, undefined, verifiedPairDetail());
          continue;
        }
      }
      const delivery: Delivery = {
        id: `snapshot-reconcile:${profile}:calendar-series:${masterEventId}:${receivedAt}`,
        kind: "calendar", profile, mode: "aws", receivedAt, headers: {},
        body: JSON.stringify({ kind: "calendar", event: master }),
      };
      try { recordOutcome(await this.applyCalendarSeries(delivery, master, todoist, recordSingleDiagnostic), undefined, calendarDetail(master)); }
      catch (error) {
        throw new ReconciliationItemError(error, { stage: "recurrence", eventId: masterEventId });
      }
    }
    // A Calendar split can leave the sole project comment on its historical
    // predecessor while Google carries the exact task identity on a bounded
    // continuation master. Revisit only provider-linked bounded weekly
    // masters; repairStaleWeeklySplit still requires reciprocal split lineage,
    // unique claims, current task due, and ETag/revision checks before writing.
    if (typeof calendar.listLinkedEventsByTodoistTaskId === "function") {
      const checked = new Set(masterIds);
      for (const mapping of recurrenceMappings) {
        const linked = await linkedCalendarEvents(mapping.taskId);
        const linkedMasterIds = [...new Set(linked.filter(event => event.status !== "cancelled"
          && (event.extendedProperties?.shared?.taskId === mapping.taskId
            || event.extendedProperties?.shared?.syncTaskId === mapping.taskId))
          .map(event => event.recurringEventId || event.id))].sort();
        for (const linkedMasterId of linkedMasterIds) {
          if (checked.has(linkedMasterId) || linkedMasterId === mapping.masterEventId) continue;
          checked.add(linkedMasterId);
          let continuation: CalendarEvent;
          try { continuation = await calendar.getEvent(linkedMasterId); }
          catch (error) {
            if (calendarEventGoneOnDirectRead(error)) continue;
            throw error;
          }
          if (continuation.status !== "confirmed" || !boundedWeeklyCadenceMaster(continuation)) continue;
          const receivedAt = new Date().toISOString();
          const delivery: Delivery = {
            id: `snapshot-reconcile:${profile}:calendar-continuation:${linkedMasterId}:${receivedAt}`,
            kind: "calendar", profile, mode: "aws", receivedAt, headers: {},
            body: JSON.stringify({ kind: "calendar", event: continuation }),
          };
          try { recordOutcome(await this.applyCalendarSeries(delivery, continuation, todoist, recordSingleDiagnostic), undefined, calendarDetail(continuation)); }
          catch (error) {
            throw new ReconciliationItemError(error, { stage: "recurrence", eventId: linkedMasterId, taskId: mapping.taskId });
          }
        }
      }
    }
    // Recover recurring pairs when the project comment was lost but Calendar
    // still carries the exact Todoist task ID. This is deliberately a lookup
    // by provider ID, never by title or date. The live Calendar master tells
    // us which normal provider path to run; the source/owner label is not
    // consulted or recreated.
    if (typeof calendar.listLinkedEventsByTodoistTaskId === "function" || typeof calendar.listTaskLinkInventory === "function") {
      const tasks = await todoist.listTasks(projectId);
      for (const task of tasks) {
        if ((!task.due?.is_recurring && !task.due?.date && !task.due?.datetime)
          || task.is_deleted || task.is_completed || task.completed_at
          || profileForTodoistProject(task.project_id) !== profile || mappedTaskIds.has(task.id)) continue;
        const linked = await linkedCalendarEvents(task.id);
        // The native recurrence pass must use the same proof as the ordinary
        // linked-event lookup, including cancelled aliases: never discard an
        // independent cancelled projection merely to make a live one unique.
        let proven = linked;
        if (linked.length) {
          try {
            const resolved = await resolveLiveRecurringCalendarAlias(task.id, linked, profile, id => calendar.getEvent(id));
            proven = resolved ? [resolved] : [];
          } catch (error) {
            if (!(error instanceof AmbiguousCalendarLinkError)) throw error;
            await this.state.audit(profile, "calendar_recurrence_provider_correlation_ambiguous", {
              taskId: task.id, candidateEventIds: error.eventIds,
            });
            recordOutcome("blocked");
            continue;
          }
        }
        const masterIds = [...new Set(proven
          .filter(event => event.extendedProperties?.shared?.taskId === task.id && event.status !== "cancelled")
          .map(event => event.recurringEventId || event.id))].sort();
        if (!masterIds.length) {
          // Exact standalone links and unlinked ordinary one-offs stay on the
          // ordinary path; they are not recurrence failures.
          if (!task.due?.is_recurring) continue;
          const expectedRule = todoistRecurrenceToRrule(task);
          if (!expectedRule) {
            await this.state.audit(profile, "todoist_recurrence_provider_correlation_missing", {
              taskId: task.id, outcome: "unsupported", reason: "unsupported_todoist_rule",
            });
            recordOutcome("unsupported", "unsupported_todoist_rule", {
              provider: "todoist", id: task.id, title: task.content,
              recurrence: task.due?.string, url: task.url || `https://app.todoist.com/app/task/${encodeURIComponent(task.id)}`,
            });
            continue;
          }
          // An exact provider-ID lookup found no linked master. Re-enter the
          // ordinary Todoist projection path so it can perform complete,
          // profile-scoped candidate discovery before creating a counterpart.
          // That path uses deterministic Calendar identity and verifies both
          // provider-native links before returning; a failed write throws for
          // the normal bounded retry/DLQ path.
          const recoveryReceivedAt = new Date().toISOString();
          const delivery: Delivery = {
            id: `snapshot-reconcile:${profile}:todoist-series-create:${task.id}:${task.updated_at || recoveryReceivedAt}`,
            kind: "todoist", profile, mode: "aws", receivedAt: recoveryReceivedAt, headers: {},
            body: JSON.stringify({ event_name: "item:updated", event_data: task,
              event_data_extra: { update_intent: "item_updated", old_item: task } }),
          };
          try { await this.processTodoist(delivery, { reconciliation: true }); }
          catch (error) {
            throw new ReconciliationItemError(error, { stage: "recurrence", taskId: task.id });
          }
          const repairedMapping = await this.providerMappingByTask(profile, task.id, todoist);
          if (repairedMapping?.masterEventId) {
            const verified = await this.verifyTodoistSeriesPair(profile, task.id, repairedMapping.masterEventId,
              calendar, todoist, { taskUpdatedAt: task.updated_at, mapping: repairedMapping,
                onDiagnostic: recordDiagnostic });
            // This branch began with neither a project mapping nor an exact
            // Calendar task-ID link. A now-verified pair is therefore a repair
            // even if the readback helper sees only post-write timestamps.
            recordOutcome(verified === "converged" ? "repaired" : verified, undefined, taskDetail(task));
            continue;
          }
          const outcome = await this.recurrenceControlOutcome(profile, { taskId: task.id });
          await this.state.audit(profile, "todoist_recurrence_provider_correlation_missing", {
            taskId: task.id, outcome, reason: "supported_recurrence_projection_not_verified",
          });
          recordOutcome(outcome, undefined, taskDetail(task));
          continue;
        }
        if (masterIds.length > 1) {
          await this.state.audit(profile, "calendar_recurrence_provider_correlation_ambiguous", {
            taskId: task.id, candidateCount: masterIds.length,
          });
          recordOutcome("blocked");
          continue;
        }
        let master: CalendarEvent;
        try { master = await calendar.getEvent(masterIds[0]); }
        catch (error) {
          if (calendarEventGoneOnDirectRead(error)) {
            await this.state.audit(profile, "calendar_recurrence_provider_correlation_stale", {
              taskId: task.id, masterEventId: masterIds[0], reason: "master_missing_on_direct_read",
            });
            recordOutcome("stale", "master_missing"); continue;
          }
          throw error;
        }
        const shared = master.extendedProperties?.shared || {};
        const staleReason = master.status === "cancelled" ? "master_cancelled"
          : !master.recurrence?.length ? "master_recurrence_missing"
            : shared.taskId !== task.id ? "master_owner_mismatch" : undefined;
        if (staleReason) {
          await this.state.audit(profile, "calendar_recurrence_provider_correlation_stale", {
            taskId: task.id, masterEventId: master.id, reason: staleReason,
          });
          recordOutcome("stale", "master_not_live"); continue;
        }
        const proof = proven[0];
        if (!proof?.etag || master.id !== proof.id || master.etag !== proof.etag) {
          await this.state.audit(profile, "calendar_recurrence_provider_correlation_ambiguous", {
            taskId: task.id, masterEventId: master.id, reason: "master_changed_after_alias_lookup",
          });
          recordOutcome("blocked"); continue;
        }
        const receivedAt = new Date().toISOString();
        if (!task.due?.is_recurring) {
          // A stable exact Calendar task link and a currently matching active
          // occurrence are insufficient by themselves: a user may have
          // intentionally removed recurrence in Todoist. Only a newer (or
          // timestamp-tied) Calendar edit establishes Calendar authority;
          // Todoist-native series identities always preserve the user edit.
          const taskUpdated = Date.parse(task.updated_at || "");
          const masterUpdated = Date.parse(master.updated || "");
          const calendarWins = Number.isFinite(taskUpdated) && Number.isFinite(masterUpdated)
            && masterUpdated >= taskUpdated && shared.syncSeriesId !== task.id;
          const target = taskDateTime(task) || task.due?.date;
          const occurrences = calendarWins && target
            ? (await listBoundedRecurrenceInstances(calendar, master.id, target)).filter(event =>
              event.status === "confirmed" && event.recurringEventId === master.id
              && Boolean(event.originalStartTime?.date || event.originalStartTime?.dateTime)
              && startsMatch(event, task)
              && event.extendedProperties?.shared?.taskId === task.id
              && (!event.extendedProperties?.shared?.syncProfile || event.extendedProperties.shared.syncProfile === profile)
              && (!event.extendedProperties?.shared?.syncCalendarId || event.extendedProperties.shared.syncCalendarId === profiles[profile].calendarId))
            : [];
          if (occurrences.length === 1) {
            const listed = occurrences[0];
            const live = await calendar.getEvent(listed.id);
            if (live.id === listed.id && live.etag === listed.etag && live.status === "confirmed"
              && live.recurringEventId === master.id && startsMatch(live, task)
              && live.extendedProperties?.shared?.taskId === task.id
              && (!live.extendedProperties?.shared?.syncProfile || live.extendedProperties.shared.syncProfile === profile)
              && (!live.extendedProperties?.shared?.syncCalendarId || live.extendedProperties.shared.syncCalendarId === profiles[profile].calendarId)) {
              const delivery: Delivery = {
                id: `snapshot-reconcile:${profile}:calendar-edited-one-off:${master.id}:${task.id}:${receivedAt}`,
                kind: "calendar", profile, mode: "aws", receivedAt, headers: {},
                body: JSON.stringify({ kind: "calendar", event: master }),
              };
              try { recordOutcome(await this.applyCalendarSeries(delivery, master, todoist, recordSingleDiagnostic), undefined, calendarDetail(master)); }
              catch (error) {
                throw new ReconciliationItemError(error, { stage: "recurrence", taskId: task.id, eventId: master.id });
              }
              continue;
            }
          }
          await this.state.audit(profile, "calendar_recurrence_one_off_task_alias_preserved", {
            taskId: task.id, masterEventId: master.id,
            reason: shared.syncSeriesId === task.id ? "todoist_native_recurrence_removal"
              : calendarWins ? "active_occurrence_not_uniquely_verified" : "calendar_edit_not_newer_than_task",
          });
          continue;
        }
        if (shared.syncSeriesId === task.id) {
          const delivery: Delivery = {
            id: `snapshot-reconcile:${profile}:todoist-series:${task.id}:${task.updated_at || receivedAt}`,
            kind: "todoist", profile, mode: "aws", receivedAt,
            headers: { "x-todoist-calendar-sync-reconcile": "true" },
            body: JSON.stringify({ event_name: "item:updated", event_data: task,
              event_data_extra: { old_item: task } }),
          };
          await this.processTodoist(delivery, { reconciliation: true });
          const verified = await this.verifyTodoistSeriesPair(profile, task.id, master.id, calendar, todoist, {
            taskUpdatedAt: task.updated_at, masterUpdated: master.updated, onDiagnostic: recordDiagnostic,
          });
          recordOutcome(verified, undefined, calendarDetail(master, task.content));
        } else {
          const delivery: Delivery = {
            id: `snapshot-reconcile:${profile}:calendar-series:${master.id}:${receivedAt}`,
            kind: "calendar", profile, mode: "aws", receivedAt, headers: {},
            body: JSON.stringify({ kind: "calendar", event: master }),
          };
          recordOutcome(await this.recoverUnmappedLinkedCalendarSeries(profile, master, task, calendar, todoist, delivery), undefined, calendarDetail(master, task.content));
        }
      }
    }
    const { details: _details, ...auditOutcomes } = outcomes;
    await this.state.audit(profile, "calendar_recurrence_reconciliation_summary", auditOutcomes);
    return outcomes;
  }

  private async processCalendar(delivery: Delivery): Promise<void> {
    const { calendar, todoist } = await this.clients(delivery.profile);
    const token = await this.state.getSyncToken(delivery.profile);
    let baseline = !token;
    let delta: { items: CalendarEvent[]; nextSyncToken?: string };
    try {
      delta = await calendar.listDelta(token);
    } catch (error) {
      if ((error as { status?: number }).status !== 410) throw error;
      delivery.headers["x-calendar-sync-cursor-expired"] = "true";
      if (token) await this.state.deleteSyncToken(delivery.profile);
      delta = await calendar.listDelta();
      baseline = true;
    }
    if (baseline) {
      if (delta.nextSyncToken) await this.state.putSyncToken(delivery.profile, delta.nextSyncToken);
      await this.state.audit(delivery.profile, "calendar_sync_baselined", {
        deliveryId: delivery.id,
        count: delta.items.length,
        mode: delivery.mode,
      });
      return;
    }
    // Apply recurring occurrence cancellations before master echoes from the
    // same Calendar snapshot. A master echo can otherwise look inconsistent
    // while its current occurrence is cancelled but its Todoist task has not
    // yet advanced; failing on the master first prevents the exact cancelling
    // instance later in this same delta from making that repair.
    const calendarItems = [...delta.items].sort((left, right) => {
      const priority = (event: CalendarEvent) => event.status === "cancelled" && Boolean(event.recurringEventId) ? 0 : 1;
      return priority(left) - priority(right);
    });
    for (const event of calendarItems) {
      let replayVerified = false;
      try {
        await this.applyCalendarEvent(delivery, event, calendar, todoist, () => { replayVerified = true; });
        // Returning a diagnostic is not proof that a prior mutation converged.
        // Only explicitly verified item outcomes can release an attempted-write
        // boundary; the worker retains uncertainty across subsequent items.
        this.onCalendarItemCompleted?.(replayVerified);
      } catch (error) {
        if (error instanceof ReconciliationItemError) throw error;
        throw new ReconciliationItemError(error, {
          stage: "calendar",
          eventId: event.id,
          taskId: event.extendedProperties?.shared?.taskId,
          seriesId: event.recurringEventId || event.iCalUID,
        });
      }
    }
    // Advance only after every event delta has been processed successfully.
    if (delta.nextSyncToken) await this.state.putSyncToken(delivery.profile, delta.nextSyncToken);
    await this.state.audit(delivery.profile, "calendar_delta_processed", { deliveryId: delivery.id, count: delta.items.length, mode: delivery.mode });
  }

  private async applyCalendarEvent(delivery: Delivery, event: CalendarEvent, calendar: GoogleCalendar,
    todoist: Todoist, markReplayVerified: () => void): Promise<void> {
    // Historical masters and ALL their instances are immutable history. Google
    // instance deltas do not always inherit the parent's shared properties;
    // resolve that identity before any provider mutation.
    let archived = event.extendedProperties?.shared?.syncHistoryOnly === "true";
    if (archived) {
      return this.state.audit(delivery.profile, "calendar_archived_series_delta_ignored", {
        eventId: event.id, masterEventId: event.recurringEventId || event.id,
      });
    }
    // Most historical one-offs are irrelevant. Check the supplied Calendar
    // shape before any event-specific DynamoDB lookup (including a completion
    // marker). The existing elapsed-event policy already ignores these edits.
    if (event.status === "confirmed" && !event.recurringEventId && !event.recurrence?.length) {
      const timeZone = event.end?.date && !event.end.dateTime && calendar.getTimeZone
        ? await calendar.getTimeZone() : undefined;
      if (ignorableElapsedStandaloneCalendarEvent(event, Date.now(), timeZone)) {
        return this.state.audit(delivery.profile, "calendar_elapsed_standalone_event_ignored", {
          eventId: event.id, end: event.end?.dateTime || event.end?.date,
          ...(timeZone ? { timeZone } : {}),
        });
      }
    }
    if (event.status === "cancelled" && !event.recurringEventId && !event.iCalUID) {
      // Cancellation deltas can omit the master pointer. Re-read only this
      // exact Calendar resource and use its returned immutable series ID when
      // Google still exposes it; never infer a series from title/date.
      try {
        const current = await calendar.getEvent(event.id);
        if (current.id === event.id && current.status === "cancelled"
          && (current.recurringEventId || current.iCalUID)) event = current;
      } catch (error) {
        if (!calendarEventGoneOnDirectRead(error)) throw error;
      }
    }
    let ownershipEvent = event;
    const inventoryProjectId = profiles[delivery.profile].todoistProjectId;
    const projectMappingIndex = typeof todoist.getProjectMappingIndex === "function"
      ? await todoist.getProjectMappingIndex(inventoryProjectId)
      : buildProjectMappingIndex(await todoist.listProjectComments(inventoryProjectId));
    const providerCandidates = projectMappingIndex.parsed.filter(entry =>
      entry.payload.profile === delivery.profile
      && entry.payload.projectId === profiles[delivery.profile].todoistProjectId
      && (entry.payload.eventId === event.id
        || Boolean(event.recurringEventId && entry.payload.masterEventId === event.recurringEventId)))
      .sort((a, b) => b.payload.mappingRevision - a.payload.mappingRevision
        || Date.parse(b.payload.updatedAt) - Date.parse(a.payload.updatedAt));
    const providerIdentities = new Set(providerCandidates.map(entry => JSON.stringify([
      entry.payload.taskId, entry.payload.masterEventId || entry.payload.eventId,
    ])));
    if (providerIdentities.size > 1) return this.state.audit(delivery.profile,
      "calendar_provider_mapping_correlation_ambiguous", { eventId: event.id, candidateCount: providerIdentities.size });
    let mapping = providerCandidates[0] ? mappingFromProjectMappingComment(providerCandidates[0])
      : this.mappingFromCalendarCorrelation(delivery.profile, event);
    if (!mapping && event.status === "cancelled" && !event.recurringEventId)
      mapping = await this.providerMappingByEvent(delivery.profile, event.id, todoist);
    const knownMasterEventId = event.recurringEventId || mapping?.masterEventId;
    if (event.status === "cancelled" && !event.recurringEventId && !event.iCalUID && !mapping) {
      return this.state.audit(delivery.profile, "calendar_cancelled_copy_owner_unverified", {
        eventId: event.id, reason: "series_identity_missing",
      });
    }
    // Resolve the master for cancellations too: Google may omit organizer
    // metadata and recurrence IDs from a cancelled occurrence. Use the
    // persisted mapping as a fallback source of the master identity.
    if (!archived && knownMasterEventId) {
      let parent: CalendarEvent | undefined;
      try { parent = await calendar.getEvent(knownMasterEventId); }
      catch(error) {
        if (!calendarEventGoneOnDirectRead(error)) throw error;
        if (event.status !== "cancelled") {
          return this.state.audit(delivery.profile,"calendar_stale_series_instance_ignored",{eventId:event.id,masterEventId:knownMasterEventId});
        }
        if (mapping?.masterEventId) {
          return this.state.audit(delivery.profile, "calendar_cancelled_copy_owner_unverified", {
            eventId: event.id, masterEventId: knownMasterEventId, reason: "master_missing",
          });
        }
      }
      if (parent) {
        ownershipEvent = parent;
        if (!mapping) mapping = this.mappingFromCalendarCorrelation(delivery.profile, parent);
        if (event.status !== "cancelled" && (parent.status === "cancelled" || !parent.recurrence?.length)) {
          return this.state.audit(delivery.profile,"calendar_stale_series_instance_ignored",{eventId:event.id,masterEventId:parent.id});
        }
        archived = parent.extendedProperties?.shared?.syncHistoryOnly === "true";
      }
    }
    if (event.status === "cancelled" && knownMasterEventId
      && mapping?.activeInstanceId !== event.id) {
      const currentSeries = projectMappingIndex.parsed.filter(entry =>
        entry.payload.profile === delivery.profile
        && entry.payload.projectId === profiles[delivery.profile].todoistProjectId
        && entry.payload.masterEventId === knownMasterEventId)
        .sort((a, b) => b.payload.mappingRevision - a.payload.mappingRevision
          || Date.parse(b.payload.updatedAt) - Date.parse(a.payload.updatedAt));
      const identities = new Set(currentSeries.map(entry => JSON.stringify([
        entry.payload.taskId, entry.payload.masterEventId,
      ])));
      if (identities.size > 1) return this.state.audit(delivery.profile,
        "calendar_project_mapping_master_correlation_ambiguous", { eventId: event.id, masterEventId: knownMasterEventId });
      if (currentSeries[0]) mapping = mappingFromProjectMappingComment(currentSeries[0]);
    }
    if (archived) {
      return this.state.audit(delivery.profile, "calendar_archived_series_delta_ignored", {
        eventId: event.id, masterEventId: event.recurringEventId || event.id,
      });
    }
    mapping ||= await this.providerMappingByEvent(delivery.profile, event.id, todoist);
    if (!mapping) {
      const candidates = (projectMappingIndex.byEventId.get(event.id) || []).filter(entry =>
        entry.payload.profile === delivery.profile
        && entry.payload.projectId === profiles[delivery.profile].todoistProjectId);
      const identities = new Set(candidates.map(entry => JSON.stringify([
        entry.payload.taskId, entry.payload.seriesId || entry.payload.masterEventId || entry.payload.eventId,
      ])));
      if (identities.size > 1) return this.state.audit(delivery.profile,
        "calendar_project_mapping_correlation_ambiguous", { eventId: event.id, candidates: identities.size });
      const candidate = candidates.sort((a,b) => b.payload.mappingRevision - a.payload.mappingRevision
        || Date.parse(b.payload.updatedAt) - Date.parse(a.payload.updatedAt))[0];
      if (candidate) {
        const recovered = mappingFromProjectMappingComment(candidate);
        const shared = event.extendedProperties?.shared || ownershipEvent.extendedProperties?.shared;
        if (recovered.calendarId && recovered.calendarId !== profiles[delivery.profile].calendarId
          || shared?.syncProfile && shared.syncProfile !== delivery.profile
          || shared?.syncCalendarId && shared.syncCalendarId !== profiles[delivery.profile].calendarId
          || shared?.syncTaskId && shared.syncTaskId !== recovered.taskId
          || shared?.taskId && shared.taskId !== recovered.taskId)
          return this.state.audit(delivery.profile, "calendar_project_mapping_provider_mismatch", { eventId: event.id });
        mapping = recovered;
        await this.persistProviderMapping(recovered);
        await this.state.audit(delivery.profile, "calendar_project_mapping_recovered", {
          eventId: event.id, taskId: recovered.taskId, seriesId: recovered.seriesId,
        });
      }
    }
    const completedProjection = await this.getCompletedProjection(delivery.profile, event.id);
    if (completedProjection) {
      return this.state.audit(delivery.profile, "calendar_completed_projection_ignored", {
        eventId: event.id,
        taskId: completedProjection.taskId,
        completedAt: completedProjection.completedAt,
      });
    }
    let parentMapping = event.recurringEventId && mapping?.masterEventId === event.recurringEventId
      ? mapping
      : event.recurringEventId
        ? await this.providerMappingByEvent(delivery.profile, event.recurringEventId, todoist)
        : undefined;
    if (!parentMapping && event.recurringEventId) {
      const candidates = projectMappingIndex.parsed.filter(entry =>
        entry.payload.profile === delivery.profile
        && entry.payload.projectId === profiles[delivery.profile].todoistProjectId
        && entry.payload.masterEventId === event.recurringEventId);
      const identities = new Set(candidates.map(entry => JSON.stringify([
        entry.payload.taskId, entry.payload.seriesId || entry.payload.masterEventId,
      ])));
      if (identities.size > 1) return this.state.audit(delivery.profile,
        "calendar_project_mapping_master_correlation_ambiguous", { eventId: event.id, masterEventId: event.recurringEventId });
      const candidate = candidates.sort((a,b) => b.payload.mappingRevision - a.payload.mappingRevision
        || Date.parse(b.payload.updatedAt) - Date.parse(a.payload.updatedAt))[0];
      if (candidate) {
        parentMapping = mappingFromProjectMappingComment(candidate);
        if (parentMapping.calendarId && parentMapping.calendarId !== profiles[delivery.profile].calendarId)
          return this.state.audit(delivery.profile, "calendar_project_mapping_calendar_mismatch", {
            eventId: event.id, masterEventId: event.recurringEventId,
          });
        await this.persistProviderMapping(parentMapping);
      }
    }
    const seriesId = event.iCalUID || event.recurringEventId || event.id;
    const existingRecurrenceLink = event.recurrence?.length || event.recurringEventId
      ? await this.providerSeriesMapping(delivery.profile, seriesId, todoist, event.recurringEventId)
      : undefined;
    const originProfile = otherProfileCalendarOrganizer(delivery.profile, ownershipEvent);
    const suppressCrossProfileCopy = event.status === "cancelled"
      || (!mapping && !parentMapping && !existingRecurrenceLink);
    if (originProfile && (suppressCrossProfileCopy || event.status === "cancelled")) {
      return this.state.audit(delivery.profile, "calendar_cross_profile_copy_ignored", {
        eventId: event.id,
        ...(event.recurringEventId ? { masterEventId: event.recurringEventId } : {}),
        fromProfile: delivery.profile,
        toProfile: originProfile,
      });
    }
    // Calendar occurrence resources do not always inherit the master's shared
    // extended properties. The exact readback master is an authoritative
    // fallback for provider-native task correlation.
    const linkedTaskId = event.extendedProperties?.shared?.taskId
      || ownershipEvent.extendedProperties?.shared?.taskId;
    if (await this.state.syncBlocked(delivery.profile, {
      taskId: mapping?.taskId || parentMapping?.taskId || linkedTaskId,
      eventId: event.id,
    })) {
      return this.state.audit(delivery.profile, "calendar_event_sync_control_blocked", {
        eventId: event.id, taskId: mapping?.taskId || parentMapping?.taskId || linkedTaskId,
      });
    }
    if (!parentMapping && event.recurringEventId && linkedTaskId) {
      const candidate = await this.providerMappingByTask(delivery.profile, linkedTaskId, todoist);
      if (candidate?.masterEventId === event.recurringEventId) parentMapping = candidate;
    }
    if (parentMapping && event.recurringEventId && event.status === "confirmed"
      && nativeRecurrenceShape(parentMapping) !== "calendar") {
      const todoistOwnedMapping = parentMapping;
      const task = await todoist.getTask(todoistOwnedMapping.taskId);
      const knownDue = taskDateTime(task) || task.due?.date;
      const occurrenceStarts = [recurrenceOriginalStart(event), eventEffectiveStart(event)];
      const knownStarts = [knownDue, todoistOwnedMapping.syncedDue].filter((value): value is string => Boolean(value));
      let exactCurrentOccurrence = knownStarts.some(start =>
        occurrenceStarts.some(occurrence => sameOccurrenceStart(start, occurrence)));
      if (!exactCurrentOccurrence && knownStarts.length && recurrenceOriginalStart(event)) {
        const live = await calendar.getEvent(event.id);
        exactCurrentOccurrence = live.id === event.id && live.recurringEventId === event.recurringEventId
          && sameOccurrenceStart(recurrenceOriginalStart(live), recurrenceOriginalStart(event))
          && knownStarts.some(start => sameOccurrenceStart(start, eventEffectiveStart(live)));
      }
      if (exactCurrentOccurrence) {
        parentMapping = await this.resolveCurrentOccurrence(delivery.profile, todoistOwnedMapping, todoist,
          recurrenceOriginalStart(event) || eventEffectiveStart(event));
      }
    }
    if (parentMapping && event.recurringEventId && event.status === "cancelled") {
      const resolved = await this.resolveCurrentOccurrence(delivery.profile, parentMapping, todoist,
        recurrenceOriginalStart(event) || eventEffectiveStart(event));
      if (resolved.activeInstanceId) parentMapping = resolved;
      else {
        let task: TodoistTask;
        try { task = await todoist.getTask(parentMapping.taskId); }
        catch (error) {
          if ([404, 410].includes(Number((error as { status?: number }).status))) {
            await this.state.audit(delivery.profile, "calendar_recurrence_stale_instance_cancellation_ignored", {
              eventId: event.id, masterEventId: parentMapping.masterEventId,
              taskId: parentMapping.taskId, reason: "mapped_task_missing",
            });
            return;
          }
          throw error;
        }
        const cancelled = await calendar.getEvent(event.id);
        if (task.due?.is_recurring && startsMatch(cancelled, task)
          && cancelled.id === event.id && cancelled.status === "cancelled"
          && cancelled.recurringEventId === parentMapping.masterEventId) {
          parentMapping = { ...resolved, activeInstanceId: cancelled.id,
            originalStart: recurrenceOriginalStart(cancelled), activeEffectiveStart: eventEffectiveStart(cancelled) };
        } else parentMapping = resolved;
      }
    }
    const todoistOwnedInstance = Boolean(
      event.recurringEventId
      && (
        Boolean(event.extendedProperties?.shared?.todoistRecurrence)
        || isTodoistNativeSeries(parentMapping)
      ),
    );
    if (todoistOwnedInstance) {
      if (!parentMapping || !isTodoistNativeSeries(parentMapping)) {
        return this.state.audit(delivery.profile, "todoist_recurrence_calendar_instance_unbound", { eventId: event.id, masterEventId: event.recurringEventId, taskId: linkedTaskId });
      }
      if (event.id !== parentMapping.activeInstanceId) {
        return this.state.audit(
          delivery.profile,
          event.status === "cancelled" ? "todoist_recurrence_calendar_instance_cancelled_deferred" : "todoist_recurrence_calendar_instance_change_deferred",
          { eventId: event.id, masterEventId: event.recurringEventId, taskId: parentMapping.taskId,
            resolvedCurrentEventId: parentMapping.activeInstanceId,
            originalStart: recurrenceOriginalStart(event), effectiveStart: eventEffectiveStart(event) },
        );
      }
      if (!modeAllowsMutations(delivery, await this.state.mutationAllowed(delivery.profile))) {
        return this.state.audit(delivery.profile, "todoist_recurrence_calendar_active_exception_suppressed", { eventId: event.id, taskId: parentMapping.taskId, mode: delivery.mode });
      }
      let task: TodoistTask;
      try {
        task = await todoist.getTask(parentMapping.taskId);
      } catch (error) {
        if (![404, 410].includes(Number((error as { status?: number }).status))) throw error;
        return this.state.audit(delivery.profile, "todoist_recurrence_calendar_active_exception_task_missing", { eventId: event.id, taskId: parentMapping.taskId });
      }
      if (event.status === "cancelled") {
        const { calendar } = await this.clients(delivery.profile);
        const window = boundedRecurrenceWindow(parentMapping.activeEffectiveStart
          || eventEffectiveStart(event) || parentMapping.originalStart);
        if (!calendar.listInstancesInWindow || !window) {
          return this.state.audit(delivery.profile, "todoist_recurrence_calendar_active_instance_bounded_inventory_unavailable", {
            eventId: event.id, taskId: task.id, masterEventId: parentMapping.masterEventId,
          });
        }
        const instances = await calendar.listInstancesInWindow(parentMapping.masterEventId!, window.start, window.end);
        const next = selectNextEffectiveTodoistInstance(
          instances,
          parentMapping.activeInstanceId,
          parentMapping.activeEffectiveStart || eventEffectiveStart(event) || parentMapping.originalStart,
        );
        if (!next) {
          return this.state.audit(delivery.profile, "todoist_recurrence_calendar_active_instance_next_outside_bounded_window", {
            eventId: event.id, taskId: task.id, masterEventId: parentMapping.masterEventId,
          });
        }
        if (await this.calendarMutationBlockedByCompletion(delivery, event.id)) return;
        const result = await this.bindTodoistOwnedOccurrence(delivery.profile, parentMapping, task, next, todoist);
        return this.state.audit(delivery.profile, "todoist_recurrence_calendar_active_instance_deleted_skipped", {
          taskId: task.id,
          deletedEventId: event.id,
          nextEventId: next.id,
          nextOriginalStart: result.mapping.originalStart,
          nextEffectiveStart: result.mapping.activeEffectiveStart,
        });
      }
      if (await this.calendarMutationBlockedByCompletion(delivery, event.id)) return;
      const current = await calendar.getEvent(event.id);
      if (!isMappedOccurrence(parentMapping, current) || !task.due?.is_recurring
        || task.id !== parentMapping.taskId || task.is_deleted || task.is_completed || task.completed_at
        || (task.project_id && task.project_id !== profiles[delivery.profile].todoistProjectId)) {
        return this.state.audit(delivery.profile, "calendar_recurrence_instance_identity_unverified", {
          eventId: event.id, taskId: parentMapping.taskId,
        });
      }
      const timingEvent = parentMapping.originalStart
        && sameOccurrenceStart(eventEffectiveStart(event), parentMapping.originalStart)
        && !sameOccurrenceStart(eventEffectiveStart(current), parentMapping.originalStart)
        ? current : event;
      const timingWinner = parentMapping.syncBaseline
        ? occurrenceTimingWinner(parentMapping, timingEvent, task) : undefined;
      if (timingWinner === "todoist") {
        return this.state.audit(delivery.profile, "calendar_recurrence_active_todoist_due_preserved", {
          taskId: task.id, eventId: current.id, masterEventId: current.recurringEventId,
        });
      }
      await verifyCalendarDeltaTaskUnchanged(todoist, task);
      let occurrence = current;
      if (timingWinner === "calendar" && eventEffectiveStart(event) !== eventEffectiveStart(current)) {
        if (!current.etag || !event.start || !event.end
          || !sameOccurrenceStart(recurrenceOriginalStart(event), parentMapping.originalStart)) {
          return this.state.audit(delivery.profile, "calendar_recurrence_instance_identity_unverified", {
            eventId: event.id, taskId: task.id, reason: "calendar_exception_delta_unverified",
          });
        }
        occurrence = await calendar.upsertEventIfUnchanged({
          ...current, start: event.start, end: event.end,
        }, current.id, current.etag);
        await this.state.recordMutation(delivery.profile);
        const verified = await calendar.getEvent(current.id);
        if (verified.id !== current.id || verified.recurringEventId !== parentMapping.masterEventId
          || !sameOccurrenceStart(recurrenceOriginalStart(verified), parentMapping.originalStart)
          || !sameOccurrenceStart(eventEffectiveStart(verified), eventEffectiveStart(event))
          || !sameOccurrenceStart(verified.end?.dateTime || verified.end?.date,
            event.end.dateTime || event.end.date)) {
          throw new Error("Calendar exception timing repair did not verify");
        }
        occurrence = verified;
      }
      const result = await this.bindTodoistOwnedOccurrence(delivery.profile, parentMapping, task, occurrence, todoist);
      return this.state.audit(
        delivery.profile,
        result.mutated ? "todoist_recurrence_calendar_active_exception_applied" : "todoist_recurrence_calendar_active_exception_noop",
        { eventId: event.id, taskId: task.id, originalStart: result.mapping.originalStart, effectiveStart: result.mapping.activeEffectiveStart },
      );
    }
    if (event.recurringEventId && !todoistOwnedInstance && event.status !== "cancelled") {
      const calendarParentMapping = parentMapping?.masterEventId === event.recurringEventId
        ? parentMapping
        : mapping?.masterEventId === event.recurringEventId ? mapping : undefined;
      if (isCalendarNativeSeries(calendarParentMapping)) {
        return this.applyCalendarOwnedInstanceChange(delivery, event, calendarParentMapping, calendar, todoist);
      }
    }
    if (event.recurrence?.length && !event.recurringEventId && event.status !== "cancelled") {
      await this.applyCalendarSeries(delivery, event, todoist);
      return;
    }
    if (event.status === "cancelled") {
      const todoistNativeMaster = Boolean(mapping && mapping.masterEventId === event.id
        && (event.extendedProperties?.shared?.todoistRecurrence
          || event.extendedProperties?.shared?.todoistPhaseBVersion === "1"
          || mapping.seriesId === mapping.taskId));
      if (todoistNativeMaster && mapping) {
        if (!modeAllowsMutations(delivery, await this.state.mutationAllowed(delivery.profile))) {
          return this.state.audit(delivery.profile, "calendar_recurrence_master_delete_suppressed", { eventId: event.id, taskId: mapping.taskId, mode: delivery.mode });
        }
        const liveMaster = await calendar.getEvent(event.id);
        const shared = liveMaster.extendedProperties?.shared || {};
        const malformedCorrelationFields = invalidCalendarCorrelationFields(shared);
        const missingTaskCorrelation = shared.taskId !== mapping.taskId && shared.syncTaskId !== mapping.taskId;
        const mismatchedCorrelationFields = ([
          ["taskId", shared.taskId, mapping.taskId],
          ["syncTaskId", shared.syncTaskId, mapping.taskId],
          ["syncSchemaVersion", shared.syncSchemaVersion, "2"],
          ["syncProfile", shared.syncProfile, delivery.profile],
          ["syncCalendarId", shared.syncCalendarId, profiles[delivery.profile].calendarId],
          ["syncEventId", shared.syncEventId, event.id],
          ["syncMasterEventId", shared.syncMasterEventId, event.id],
          ["syncSeriesId", shared.syncSeriesId, mapping.seriesId],
        ] as const).filter(([_, actual, expected]) => actual !== undefined && actual !== "" && actual !== expected)
          .map(([field]) => field);
        if (liveMaster.id !== event.id || liveMaster.status !== "cancelled" || liveMaster.recurringEventId
          || !liveMaster.recurrence?.some(rule => rule.startsWith("RRULE:"))
          || missingTaskCorrelation || malformedCorrelationFields.length > 0 || mismatchedCorrelationFields.length > 0) {
          return this.state.audit(delivery.profile, "calendar_recurrence_master_delete_identity_conflict", {
            eventId: event.id, taskId: mapping.taskId, correlatedTaskId: shared.taskId || shared.syncTaskId,
            liveStatus: liveMaster.status, missingTaskCorrelation, malformedCorrelationFields,
            mismatchedCorrelationFields,
            reason: "cancelled_master_readback_mismatch",
          });
        }
        let task: TodoistTask | undefined;
        try { task = await todoist.getTask(mapping.taskId); }
        catch (error) { if (![404, 410].includes(Number((error as { status?: number }).status))) throw error; }
        if (task) {
          await todoist.deleteTask(task.id);
          await this.state.recordMutation(delivery.profile);
        }
        try {
          const remaining = await todoist.getTask(mapping.taskId);
          if (remaining.id === mapping.taskId && !remaining.is_deleted) {
            throw new SafeCalendarDeletionReplayError("Todoist task still exists after Calendar series deletion");
          }
        } catch (error) {
          if (![404, 410].includes(Number((error as { status?: number }).status))) throw error;
        }
        const projectId = profiles[delivery.profile].todoistProjectId;
        // The invocation-scoped inventory was already used to resolve this
        // exact Calendar mapping. deleteExactTaskProjectMappingComments does
        // fresh ID-level reads and post-delete readbacks before removal, so a
        // second paginated project inventory adds cost without strengthening
        // its concurrency guard.
        const projectComments = await todoist.listProjectComments(projectId);
        const removedHistory = await this.deleteCompletedCalendarHistory(delivery.profile, mapping.taskId, calendar, event.id);
        await this.purgeDeletedPair({profile:delivery.profile,taskId:mapping.taskId,
          eventIds:[mapping.eventId,mapping.masterEventId,mapping.activeInstanceId,event.id].filter((id):id is string=>Boolean(id)),
          seriesIds:[mapping.seriesId,mapping.masterEventId,event.iCalUID,event.recurringEventId]
            .filter((id):id is string=>Boolean(id)),
          verifiedLegacyRecurrenceEventId: liveMaster.id});
        await deleteExactTaskProjectMappingComments(todoist, projectComments, {
          profile: delivery.profile, projectId, taskId: mapping.taskId, eventIds: [event.id, mapping.eventId],
        });
        return this.state.audit(delivery.profile, "calendar_recurrence_master_deleted_counterpart", {
          eventId: event.id, taskId: mapping.taskId, removedHistory,
        });
      }

      // Cancelled Google exceptions can omit iCalUID and shared properties.
      // Resolve the persisted series before acting on any occurrence mapping.
      const series = (isCalendarNativeSeries(mapping) && mapping?.seriesId)
        || event.iCalUID || event.recurringEventId || event.id;
      let existingRecurrence = await this.providerSeriesMapping(delivery.profile, series, todoist, event.recurringEventId);
      if (existingRecurrence?.masterEventId && existingRecurrence.seriesId) {
        // Resolve the current logical occurrence from Todoist's live due and a
        // bounded Calendar read. The correlation itself remains the stable
        // task/master pair; the occurrence identity is local to this decision.
        const resolved = await this.resolveCurrentOccurrence(delivery.profile, existingRecurrence, todoist);
        if (!resolved.activeInstanceId && event.status === "cancelled" && event.recurringEventId === existingRecurrence.masterEventId) {
          // The due can point at the very occurrence being cancelled. It is
          // absent from confirmed-instance inventory, so verify that exact
          // cancelled resource directly and use its identity only for this
          // deletion decision. The existing branch will select and verify a
          // unique successor before changing Todoist.
          const task = await todoist.getTask(existingRecurrence.taskId);
          const due = taskDateTime(task) || task.due?.date;
          const cancelled = await calendar.getEvent(event.id);
          if (task.due?.is_recurring && due && cancelled.id === event.id && cancelled.status === "cancelled"
            && cancelled.recurringEventId === existingRecurrence.masterEventId
            && startsMatch(cancelled, task)) {
            existingRecurrence = { ...resolved, activeInstanceId: cancelled.id,
              originalStart: recurrenceOriginalStart(cancelled), activeEffectiveStart: eventEffectiveStart(cancelled) };
          } else existingRecurrence = resolved;
        } else existingRecurrence = resolved;
      }
      if (existingRecurrence && existingRecurrence.seriesId === existingRecurrence.taskId
        && existingRecurrence.masterEventId && event.status === "cancelled"
        && event.recurringEventId === existingRecurrence.masterEventId) {
        const activeId = existingRecurrence.activeInstanceId;
        if (!activeId) return this.state.audit(delivery.profile,
          "todoist_recurrence_calendar_instance_cancelled_deferred", {
            eventId: event.id, masterEventId: existingRecurrence.masterEventId,
            taskId: existingRecurrence.taskId, reason: "current_occurrence_unresolved",
          });
        if (event.id !== activeId) return this.state.audit(delivery.profile,
          "todoist_recurrence_calendar_instance_cancelled_deferred", {
            eventId: event.id, masterEventId: existingRecurrence.masterEventId,
            taskId: existingRecurrence.taskId, reason: "cancelled_occurrence_is_not_current",
          });
        const [task, master, instances] = await Promise.all([
          todoist.getTask(existingRecurrence.taskId), calendar.getEvent(existingRecurrence.masterEventId),
          listBoundedRecurrenceInstances(calendar, existingRecurrence.masterEventId,
            recurrenceOriginalStart(event) || eventEffectiveStart(event)),
        ]);
        const cancelled = await calendar.getEvent(event.id);
        const cancelledStart = recurrenceOriginalStart(cancelled);
        if (!task.due?.is_recurring || task.is_completed || task.is_deleted || task.completed_at
          || cancelled.status !== "cancelled" || cancelled.recurringEventId !== master.id || !cancelledStart
          || !calendarRuleMatches(master, todoistRecurrenceToRrule(task) || "")) {
          return this.state.audit(delivery.profile, "todoist_recurrence_calendar_instance_cancelled_deferred", {
            eventId: event.id, masterEventId: master.id, taskId: task.id, reason: "provider_identity_or_rule_unverified",
          });
        }
        const later = instances.filter(instance => instance.recurringEventId === master.id
          && instance.status === "confirmed" && recurrenceOriginalStart(instance)
          && compareLogicalStarts(recurrenceOriginalStart(instance)!, cancelledStart) > 0);
        if (!later.length) return this.state.audit(delivery.profile,
          "todoist_recurrence_calendar_instance_cancelled_deferred", {
            eventId: event.id, masterEventId: master.id, taskId: task.id, reason: "successor_unavailable",
          });
        const firstStart = later.reduce((first, instance) =>
          compareLogicalStarts(recurrenceOriginalStart(instance)!, first) < 0
            ? recurrenceOriginalStart(instance)! : first, recurrenceOriginalStart(later[0])!);
        const successors = later.filter(instance => sameOccurrenceStart(recurrenceOriginalStart(instance), firstStart));
        if (successors.length !== 1) return this.state.audit(delivery.profile,
          "todoist_recurrence_calendar_instance_cancelled_deferred", {
            eventId: event.id, masterEventId: master.id, taskId: task.id, reason: "successor_ambiguous",
          });
        const successor = await calendar.getEvent(successors[0].id);
        if (successor.status !== "confirmed" || successor.recurringEventId !== master.id
          || !sameOccurrenceStart(recurrenceOriginalStart(successor), firstStart)) return;
        const updated = await todoist.updateRecurringOccurrence(task, toTodoistTask(successor));
        if (updated.id !== task.id || !updated.due?.is_recurring
          || !sameOccurrenceStart(taskDateTime(updated) || updated.due.date, eventEffectiveStart(successor))) {
          throw new SafeProviderReplayError("Todoist cancellation successor update did not verify");
        }
        await this.state.recordMutation(delivery.profile);
        await this.persistProviderMapping({ ...existingRecurrence, eventId: master.id,
          syncedDue: eventEffectiveStart(successor), updatedAt: new Date().toISOString() }, todoist);
        return this.state.audit(delivery.profile, "todoist_recurrence_calendar_instance_cancelled_advanced", {
          taskId: task.id, masterEventId: master.id, cancelledEventId: event.id, successorId: successor.id,
        });
      }
      if (existingRecurrence && existingRecurrence.seriesId !== existingRecurrence.taskId && existingRecurrence.masterEventId) {
        // Deltas for cancelled exceptions may omit recurringEventId/iCalUID.
        // Classify against the transient live occurrence resolved above.
        if (event.id !== existingRecurrence.activeInstanceId
          && event.id !== existingRecurrence.masterEventId) {
          const activeInstanceId = existingRecurrence.activeInstanceId;
          if (!activeInstanceId) {
            return this.state.audit(delivery.profile, "calendar_recurrence_stale_instance_cancellation_ignored", {
              seriesId: existingRecurrence.seriesId, eventId: event.id, reason: "active_instance_unknown",
            });
          }
          // Never infer a deletion from a delayed delta alone. Read back both
          // instances, establish immutable logical ordering, and prove that the
          // later occurrence still owns the task before changing correlation.
          let cancelled: CalendarEvent;
          let active: CalendarEvent;
          try {
            cancelled = await calendar.getEvent(event.id);
            active = await calendar.getEvent(activeInstanceId);
          } catch (error) {
            if (!calendarEventGoneOnDirectRead(error)) throw error;
            return this.state.audit(delivery.profile, "calendar_recurrence_stale_instance_cancellation_ignored", {
              seriesId: existingRecurrence.seriesId, eventId: event.id, activeInstanceId, reason: "provider_read_missing",
            });
          }
          const oldStart = eventStart(cancelled) || eventStart(event);
          const activeStart = eventStart(active);
          const deltaStart = eventStart(event);
          const verified = cancelled.id === event.id && cancelled.status === "cancelled"
            && cancelled.recurringEventId === existingRecurrence.masterEventId
            && active.id === activeInstanceId && active.status === "confirmed"
            && active.recurringEventId === existingRecurrence.masterEventId
            && Boolean(oldStart && activeStart)
            && Number.isFinite(Date.parse(oldStart || ""))
            && Number.isFinite(Date.parse(activeStart || ""))
            && (!deltaStart || !eventStart(cancelled) || compareLogicalStarts(deltaStart, oldStart!) === 0);
          if (!verified || compareLogicalStarts(oldStart!, activeStart!) >= 0) {
            return this.state.audit(delivery.profile, "calendar_recurrence_stale_instance_cancellation_ignored", {
              seriesId: existingRecurrence.seriesId, eventId: event.id, activeInstanceId,
              reason: !verified ? "provider_or_identity_unverified" : "not_earlier_than_active",
            });
          }
          if (mapping && (mapping.taskId !== existingRecurrence.taskId
            || mapping.masterEventId !== existingRecurrence.masterEventId
            || mapping.seriesId !== existingRecurrence.seriesId)) {
            return this.state.audit(delivery.profile, "calendar_recurrence_stale_instance_cancellation_ignored", {
              seriesId: existingRecurrence.seriesId, eventId: event.id, activeInstanceId, reason: "mapping_ownership_unverified",
            });
          }
          if (!modeAllowsMutations(delivery, await this.state.mutationAllowed(delivery.profile))) {
            return this.state.audit(delivery.profile, "calendar_recurrence_delete_suppressed", {
              seriesId: existingRecurrence.seriesId, eventId: event.id, mode: delivery.mode,
            });
          }
          if (await this.calendarMutationBlockedByCompletion(delivery, event.id)) return;
          const staleMapping = mapping?.eventId === event.id ? mapping : undefined;
          const removed = staleMapping ? await deleteMappingComments(todoist, staleMapping) : 0;
          if (removed) await this.state.recordMutation(delivery.profile);
          return this.state.audit(delivery.profile,
            removed ? "calendar_recurrence_earlier_instance_cancellation_honored"
              : "calendar_recurrence_earlier_instance_cancellation_noop",
            { seriesId: existingRecurrence.seriesId, eventId: event.id, activeInstanceId,
              taskId: existingRecurrence.taskId, oldStart, activeStart, stateChanged: Boolean(removed) });
        }
        if (!modeAllowsMutations(delivery, await this.state.mutationAllowed(delivery.profile))) {
          return this.state.audit(delivery.profile, "calendar_recurrence_delete_suppressed", { seriesId: series, mode: delivery.mode });
        }
        if (await this.calendarMutationBlockedByCompletion(delivery, event.id)) return;
        const deletingMaster = !event.recurringEventId && event.id === existingRecurrence.masterEventId;
        let next: CalendarEvent | undefined;
        let successorRule: ReturnType<typeof calendarOwnedTodoistRecurrence>;
        let verifiedTimeZone: string | undefined;
        if (!deletingMaster) {
          let master: CalendarEvent;
          try { master = await calendar.getEvent(existingRecurrence.masterEventId); }
          catch (error) {
            if (!calendarEventGoneOnDirectRead(error)) throw error;
            return this.state.audit(delivery.profile, "calendar_recurrence_recovery_stale_master", {
              seriesId: series, masterEventId: existingRecurrence.masterEventId,
            });
          }
          if (master.status === "cancelled" || !master.recurrence?.length) {
            return this.state.audit(delivery.profile, "calendar_recurrence_recovery_stale_master", {
              seriesId: series, masterEventId: existingRecurrence.masterEventId,
            });
          }
          const timeZone = await this.verifiedCalendarRecurrenceTimeZone(delivery.profile, calendar, todoist, master, {
            seriesId: series, masterEventId: existingRecurrence.masterEventId, taskId: existingRecurrence.taskId,
          });
          if (!timeZone) return;
          verifiedTimeZone = timeZone;
          const finiteRule = finiteCalendarRuleCandidate(master);
          const native = nativeCalendarRecurrenceCandidate(master);
          const anchor = recurrenceOriginalStart(event) || eventStart(event);
          if (native && !calendar.listInstancesInWindow) {
            return this.state.audit(delivery.profile, "calendar_recurrence_recovery_bounded_inventory_unavailable", {
              seriesId: series, masterEventId: master.id,
            });
          }
          const instances = finiteRule
            ? await calendar.listInstances(master.id)
            : await listBoundedRecurrenceInstances(calendar, master.id, anchor);
          successorRule = finiteRule || native
            ? await verifiedCalendarOwnedRecurrence(master, instances, timeZone,
              calendar.listExplicitSeriesExceptions?.bind(calendar))
            : undefined;
          next = selectCalendarRecurrenceInstance(instances, recurrenceOriginalStart(event), Date.now(), timeZone);
        }
        if (deletingMaster) {
          try {
          // A webhook delta and a legacy recurrence row are not deletion
          // proof. Re-read the exact master and task after the provider write;
          // only then may the shared conditional cleanup retire its old
          // event-keyed recurrence index.
          const liveMaster = await calendar.getEvent(event.id);
          const shared = liveMaster.extendedProperties?.shared;
          if (liveMaster.id !== event.id || liveMaster.status !== "cancelled"
            || liveMaster.recurringEventId || liveMaster.iCalUID !== existingRecurrence.seriesId
            || !liveMaster.recurrence?.some(rule => rule.startsWith("RRULE:"))
            || shared?.taskId && shared.taskId !== existingRecurrence.taskId
            || shared?.syncTaskId && shared.syncTaskId !== existingRecurrence.taskId
            || shared?.syncProfile && shared.syncProfile !== delivery.profile
            || shared?.syncCalendarId && shared.syncCalendarId !== profiles[delivery.profile].calendarId) {
            throw new SafeCalendarDeletionReplayError("Cancelled Calendar master identity did not verify before state cleanup");
          }
          await todoist.deleteTask(existingRecurrence.taskId).catch((error: unknown) => {
            if (Number((error as { status?: number }).status) !== 404) throw error;
          });
          try {
            const remaining = await todoist.getTask(existingRecurrence.taskId);
            if (remaining.id === existingRecurrence.taskId && !remaining.is_deleted) {
              throw new SafeCalendarDeletionReplayError("Todoist task still exists after Calendar series deletion");
            }
          } catch (error) {
            if (Number((error as { status?: number }).status) !== 404) throw error;
          }
          const projectId = profiles[delivery.profile].todoistProjectId;
          await this.purgeDeletedPair({profile:delivery.profile,taskId:existingRecurrence.taskId,
            eventIds:[existingRecurrence.eventId,existingRecurrence.masterEventId,existingRecurrence.activeInstanceId,event.id]
              .filter((id):id is string=>Boolean(id)),
            seriesIds:[existingRecurrence.seriesId,existingRecurrence.masterEventId,series,event.iCalUID,event.recurringEventId]
              .filter((id):id is string=>Boolean(id)), verifiedLegacyRecurrenceEventId:event.id});
          // Keep the provider correlation until state cleanup succeeds so an
          // interrupted purge can recover the complete identity on retry.
          await deleteExactTaskProjectMappingComments(todoist, await todoist.listProjectComments(projectId), {
            profile: delivery.profile, projectId, taskId: existingRecurrence.taskId,
            eventIds: [existingRecurrence.eventId, event.id],
          });
          await this.state.recordMutation(delivery.profile);
          return this.state.audit(delivery.profile, "calendar_recurrence_master_deleted", { seriesId: series });
          } catch (error) {
            if (error instanceof DeletionCleanupConflictError) throw error;
            throw new SafeCalendarDeletionReplayError(
              `Calendar recurring master deletion cleanup needs retry for ${existingRecurrence.taskId}/${event.id}`, { cause: error });
          }
        }
        if (!next) {
          // An empty lookahead is not proof that an open-ended series ended.
          return this.state.audit(delivery.profile, "calendar_recurrence_instance_deleted_no_next", { seriesId: series });
        }
        if (!successorRule) {
          return this.state.audit(delivery.profile, "calendar_recurrence_todoist_rule_unsupported", {
            seriesId: series, eventId: next.id, masterEventId: existingRecurrence.masterEventId,
            taskId: existingRecurrence.taskId, reason: "cancelled_occurrence_cannot_be_represented_natively",
            existingMirrorPreserved: true, outcome: "source_left_unchanged", nonBlocking: true,
          });
        }
        let previousTask: TodoistTask | undefined;
        try { previousTask = await todoist.getTask(existingRecurrence.taskId); }
        catch (error) { if (Number((error as { status?: number }).status) !== 404) throw error; }
        if (previousTask?.due?.is_recurring
          && (!successorRule || !matchesCalendarOwnedRecurringRule(previousTask, successorRule, verifiedTimeZone))) {
          return this.state.audit(delivery.profile, "calendar_recurrence_todoist_rule_unsupported", {
            seriesId: series, taskId: previousTask.id, reason: "cancelled_instance_existing_recurrence_unverified",
          });
        }
        const nextTask = previousTask?.due?.is_recurring
          ? await todoist.updateRecurringOccurrence(previousTask, toTodoistTask(next))
          : await todoist.upsertTask(calendarOwnedRecurringTaskPayload(next, successorRule, verifiedTimeZone), previousTask?.id, calendarReplaySourceIds(next));
        if (!matchesCalendarOwnedRecurringTask(nextTask, next, successorRule, verifiedTimeZone)) {
          return this.state.audit(delivery.profile, "calendar_recurrence_todoist_readback_mismatch", {
            seriesId: series, eventId: next.id, taskId: nextTask.id, reason: "cancelled_instance_reanchoring",
          });
        }
        const nextMapping: Mapping = {
          profile: delivery.profile,
          eventId: existingRecurrence.masterEventId,
          taskId: nextTask.id,
          seriesId: existingRecurrence.seriesId,
          masterEventId: existingRecurrence.masterEventId,
          syncedDue: eventEffectiveStart(next),
          updatedAt: new Date().toISOString(),
        };
        await this.persistProviderMapping(nextMapping, todoist, undefined, existingRecurrence);
        await this.state.recordMutation(delivery.profile);
        return this.state.audit(delivery.profile, "calendar_recurrence_instance_deleted_rolled", { seriesId: series, eventId: next.id, taskId: nextTask.id });
      }
      // An unbound/legacy cancelled series instance must never fall through
      // to the standalone deletion path and delete the still-live Todoist task.
      if (event.recurringEventId && isCalendarNativeSeries(mapping)) {
        return this.state.audit(delivery.profile, "calendar_recurrence_unbound_instance_cancellation_deferred", {
          eventId: event.id, masterEventId: event.recurringEventId, taskId: mapping.taskId,
        });
      }
      if (!mapping) return;
      if (!modeAllowsMutations(delivery, await this.state.mutationAllowed(delivery.profile))) return this.state.audit(delivery.profile, "calendar_delete_suppressed", { eventId: event.id, mode: delivery.mode });
      if (await this.calendarMutationBlockedByCompletion(delivery, event.id)) return;
      // #369: a cancelled legacy event must not delete an active annually
      // recurring Todoist task while its source-driven replacement is being
      // created (including late Calendar deltas read before the reset).
      const pending = await this.state.getCancelledAnnualRecoveryReceipt?.(delivery.profile,mapping.taskId);
      let currentTask: TodoistTask | undefined;
      try {currentTask=await todoist.getTask(mapping.taskId);}
      catch(error) {if(Number((error as {status?:number}).status)!==404)throw error;}
      const recoveryLock = currentTask && await this.state.getCancelledAnnualRecoveryLock?.(delivery.profile,mapping.taskId);
      const newerSourceWithProof = Boolean(recoveryLock && currentTask
        && !currentTask.is_completed && !currentTask.is_deleted && !currentTask.completed_at
        && recoveryPolicyForTask(currentTask) && currentTask.updated_at
        && event.updated && Date.parse(currentTask.updated_at)>Date.parse(event.updated)
        && profileForTodoistProject(currentTask.project_id)===delivery.profile);
      // Preserve the previously validated annual backward-compatibility fence.
      const newerAnnual = Boolean(currentTask && !currentTask.is_completed && !currentTask.is_deleted
        && currentTask.due?.is_recurring && todoistRecurrenceToRrule(currentTask)==="RRULE:FREQ=YEARLY"
        && currentTask.updated_at && mapping.updatedAt
        && Date.parse(currentTask.updated_at)>Date.parse(mapping.updatedAt)
        && (!event.updated || Date.parse(currentTask.updated_at)>Date.parse(event.updated)));
      if ((pending && pending.oldEventId===mapping.eventId) || newerAnnual || newerSourceWithProof) {
        return this.state.audit(delivery.profile,"calendar_cancelled_annual_todoist_protected",{
          taskId:mapping.taskId,eventId:mapping.eventId,pendingReset:Boolean(pending),
        });
      }
      try {
        await todoist.deleteTask(mapping.taskId);
      } catch (error) {
        if ((error as { status?: number }).status !== 404) throw error;
        await this.scheduleOrphan?.(delivery, event.id, mapping.taskId);
        return this.state.audit(delivery.profile, "calendar_orphan_recheck_scheduled", { eventId: event.id, taskId: mapping.taskId });
      }
      const projectId = profiles[delivery.profile].todoistProjectId;
      await deleteExactTaskProjectMappingComments(todoist, await todoist.listProjectComments(projectId), {
        profile: delivery.profile, projectId, taskId: mapping.taskId,
        eventIds: [mapping.eventId, event.id],
      });
      await this.purgeDeletedPair({profile:delivery.profile,taskId:mapping.taskId,
        eventIds:[mapping.eventId,event.id],
        seriesIds:[mapping.seriesId,mapping.masterEventId,event.iCalUID,event.recurringEventId]
          .filter((id):id is string=>Boolean(id))});
      await this.state.recordMutation?.(delivery.profile);
      return this.state.audit(delivery.profile, "calendar_deleted_task", { eventId: event.id, taskId: mapping.taskId });
    }
    if (event.status && event.status !== "confirmed") return;

    let task: TodoistTask | undefined;
    const mappedTaskId = mapping?.taskId;
    if (mapping) {
      try { task = await todoist.getTask(mapping.taskId, false); }
      catch (error) {
        if ((error as { status?: number }).status !== 404) throw error;
        // Active-only GET cannot establish that a legacy occurrence task was
        // deleted rather than completed. Keep its identity until direct
        // readback and bounded completed-task evidence have been considered.
        if (event.recurringEventId && !mapping.seriesId && !mapping.masterEventId
          && mapping.eventId === event.id && typeof todoist.findCompletedTaskById === "function"
          && Number.isFinite(Date.parse(mapping.updatedAt))) {
          task = await todoist.findCompletedTaskById(mapping.taskId, mapping.updatedAt);
        }
        if (!task && !(event.recurringEventId && !mapping.seriesId && !mapping.masterEventId
          && mapping.eventId === event.id)) mapping = undefined;
      }
    }
    const correlatedShared = event.extendedProperties?.shared || ownershipEvent.extendedProperties?.shared;
    const exactStandaloneCorrelation = Boolean(mappedTaskId && !task
      && !event.recurringEventId && !event.recurrence?.length
      && (correlatedShared?.syncTaskId || correlatedShared?.taskId) === mappedTaskId
      && (!correlatedShared?.syncTaskId || correlatedShared.syncTaskId === mappedTaskId)
      && (!correlatedShared?.taskId || correlatedShared.taskId === mappedTaskId)
      && (!correlatedShared?.syncProfile || correlatedShared.syncProfile === delivery.profile)
      && (!correlatedShared?.syncCalendarId || correlatedShared.syncCalendarId === profiles[delivery.profile].calendarId)
      && (!correlatedShared?.syncSchemaVersion || correlatedShared.syncSchemaVersion === "2")
      && (!correlatedShared?.syncEventId || correlatedShared.syncEventId === event.id));
    if (exactStandaloneCorrelation) {
      // Completion markers and project comments expire after the seven-day
      // grace, but the Calendar resource can retain its exact task correlation.
      // An active-only GET returning 404 cannot distinguish completed history
      // from deletion, so preserve this correlated event instead of importing
      // it as a new Todoist task or binding it to another task.
      return this.state.audit(delivery.profile, "calendar_correlated_missing_task_deferred", {
        eventId: event.id, taskId: mappedTaskId, reason: "active_only_task_read_is_ambiguous",
      });
    }
    if (mapping && !mapping.seriesId && !mapping.masterEventId && mapping.eventId === event.id
      && event.recurringEventId && (!task || !task.due?.is_recurring && (task.is_completed || task.completed_at))) {
      const liveEvent = await calendar.getEvent(event.id);
      const liveMaster = await calendar.getEvent(event.recurringEventId);
      const activeTaskId = liveMaster.extendedProperties?.shared?.taskId;
      const original = recurrenceOriginalStart(liveEvent);
      const sharedMatches = (e: CalendarEvent) => {
        const p = e.extendedProperties?.shared || {};
        return (!p.taskId || p.taskId === activeTaskId) && (!p.syncTaskId || p.syncTaskId === activeTaskId)
          && (!p.syncProfile || p.syncProfile === delivery.profile)
          && (!p.syncCalendarId || p.syncCalendarId === profiles[delivery.profile].calendarId)
          && (!p.syncSchemaVersion || p.syncSchemaVersion === "2")
          && (!p.syncMasterEventId || p.syncMasterEventId === liveMaster.id)
          && (!p.syncSeriesId || [liveMaster.id, liveMaster.iCalUID, activeTaskId].includes(p.syncSeriesId));
      };
      if (activeTaskId && activeTaskId !== mapping.taskId) {
        // A competing live series is never a fallback target for an
        // unresolved historical mapping. Only positive completion evidence
        // may classify it as retained history.
        const zone = liveEvent.end?.date && !liveEvent.end.dateTime && calendar.getTimeZone
          ? await calendar.getTimeZone() : liveEvent.start?.timeZone;
        if (task?.id === mapping.taskId && task.project_id === inventoryProjectId
          && !task.is_deleted && !task.due?.is_recurring && (task.is_completed || task.completed_at)
          && liveEvent.id === event.id && liveEvent.status === "confirmed"
          && liveEvent.recurringEventId === liveMaster.id && liveMaster.id === event.recurringEventId
          && liveMaster.status === "confirmed" && !liveMaster.recurringEventId && liveMaster.recurrence?.length
          && !originProfile && original && calendarEventHasElapsed(liveEvent, Date.now(), zone)
          && startsMatch(liveEvent, task) && sharedMatches(liveEvent) && sharedMatches(liveMaster)) {
          let activeTask: TodoistTask | undefined;
          try { activeTask = await todoist.getTask(activeTaskId); }
          catch (error) { if (!calendarEventGoneOnDirectRead(error)) throw error; }
          const due = activeTask && (taskDateTime(activeTask) || activeTask.due?.date);
          const effective = eventEffectiveStart(liveEvent);
          const dueInstant = due ? occurrenceDueInstant(due, activeTask?.due?.timezone) : NaN;
          const historicalInstant = effective ? occurrenceDueInstant(effective, liveEvent.start?.timeZone || zone) : NaN;
          if (activeTask?.id === activeTaskId && activeTask.project_id === inventoryProjectId
            && activeTask.due?.is_recurring && !activeTask.is_deleted && !activeTask.is_completed && !activeTask.completed_at
            && Number.isFinite(dueInstant) && Number.isFinite(historicalInstant)
            && dueInstant > historicalInstant) {
            return this.state.audit(delivery.profile, "calendar_legacy_completed_occurrence_retained", {
              eventId: liveEvent.id, masterEventId: liveMaster.id, taskId: task.id, activeTaskId,
            });
          }
        }
        return this.state.audit(delivery.profile, "calendar_task_link_ambiguous_conflict", {
          eventId: event.id, taskId: mapping.taskId, ownerTaskId: activeTaskId,
          reason: "historical_completion_or_lineage_unverified",
        });
      }
      if (!task) mapping = undefined;
    }
    if (!task && linkedTaskId && linkedTaskId !== mappedTaskId) {
      try { task = await todoist.getTask(linkedTaskId, false); } catch (error) { if ((error as { status?: number }).status !== 404) throw error; }
    }
    if (!task && !mapping && !linkedTaskId) {
      const candidates = compatibleTodoistOneOffCandidatesForCalendar(event,
        await todoist.listTasks(profiles[delivery.profile].todoistProjectId), delivery.profile);
      if (candidates.length > 1) {
        return this.state.audit(delivery.profile, "calendar_provider_pair_ambiguous", {
          eventId: event.id, candidateTaskIds: candidates.map(candidate => candidate.id).sort(),
          reason: "multiple_exact_compatible_tasks",
        });
      }
      if (candidates.length === 1) {
        const [liveEvent, liveTask] = await Promise.all([
          calendar.getEvent(event.id), todoist.getTask(candidates[0].id),
        ]);
        const shared = liveEvent.extendedProperties?.shared || {};
        const sharedIds = [shared.taskId, shared.syncTaskId].filter((id): id is string => Boolean(id));
        if (liveEvent.id !== event.id
          || sharedIds.some(id => id !== liveTask.id)
          || compatibleTodoistOneOffCandidatesForCalendar(liveEvent, [liveTask], delivery.profile).length !== 1) {
          return this.state.audit(delivery.profile, "calendar_provider_pair_candidate_changed", {
            eventId: event.id, taskId: candidates[0].id,
          });
        }
        event = liveEvent;
        task = liveTask;
      }
    }
    const policyCandidate = task;
    // A fully bound standalone pair can prove identity in its own project.
    // Legacy, moved, ambiguous, recurring and partially linked pairs retain
    // the existing cross-profile discovery and guarded repair paths.
    const shared = event.extendedProperties?.shared || {};
    const taskEntries = task ? projectMappingIndex.byTaskId.get(task.id) || [] : [];
    // A flattened annual series may retain its moved final occurrence as
    // the exact counterpart of a one-off task. Admit only the all-day,
    // single-rule, explicitly capped shape with no surviving series mapping.
    // The ordinary exact local provider and baseline checks still apply.
    const cappedOriginal = event.originalStartTime?.date;
    const cappedRule = ownershipEvent.recurrence?.[0];
    const capMatch = cappedRule?.match(/^RRULE:FREQ=YEARLY;(?:UNTIL=(\d{8})(?:;INTERVAL=1)?|INTERVAL=1;UNTIL=(\d{8}))$/i);
    const exactCappedOccurrence = Boolean(event.status === "confirmed" && event.recurringEventId
      && ownershipEvent.id === event.recurringEventId && ownershipEvent.status === "confirmed"
      && ownershipEvent.recurrence?.length === 1 && capMatch
      && !ownershipEvent.recurringEventId && !originProfile
      && cappedOriginal && !event.originalStartTime?.dateTime
      && /^\d{4}-\d{2}-\d{2}$/.test(cappedOriginal)
      && cappedOriginal.replace(/-/g, "") === (capMatch[1] || capMatch[2])
      && event.start?.date && !event.start.dateTime
      && event.start.date >= cappedOriginal
      && !parentMapping && !existingRecurrenceLink
      && !shared.todoistRecurrence && !shared.syncSeriesId && !shared.syncMasterEventId
      && !shared.syncActiveInstanceId && !shared.syncProgressVersion && !shared.syncTodoistPhaseBVersion
      && (!ownershipEvent.extendedProperties?.shared?.taskId
        || ownershipEvent.extendedProperties.shared.taskId === task?.id)
      && (!ownershipEvent.extendedProperties?.shared?.syncTaskId
        || ownershipEvent.extendedProperties.shared.syncTaskId === task?.id)
      && (!ownershipEvent.extendedProperties?.shared?.syncProfile
        || ownershipEvent.extendedProperties.shared.syncProfile === delivery.profile)
      && (!ownershipEvent.extendedProperties?.shared?.syncCalendarId
        || ownershipEvent.extendedProperties.shared.syncCalendarId === profiles[delivery.profile].calendarId));
    const exactLocalPair = Boolean(task && mapping && (!event.recurringEventId || exactCappedOccurrence) && !event.recurrence?.length
      && !task.due?.is_recurring && !task.is_deleted && !task.is_completed && !task.completed_at
      && !mapping.masterEventId && !mapping.seriesId && !mapping.activeInstanceId
      && task.project_id === inventoryProjectId && mapping.projectId === inventoryProjectId
      && mapping.calendarId === profiles[delivery.profile].calendarId
      && mapping.taskId === task.id && mapping.eventId === event.id
      && taskEntries.length === 1 && taskEntries[0].payload.schemaVersion === 2
      && taskEntries[0].comment.id === mapping.projectCommentId
      && taskEntries[0].payload.profile === delivery.profile
      && taskEntries[0].payload.projectId === inventoryProjectId
      && shared.syncSchemaVersion === "2" && shared.syncProfile === delivery.profile
      && shared.syncCalendarId === profiles[delivery.profile].calendarId
      && shared.syncEventId === event.id && shared.taskId === task.id && shared.syncTaskId === task.id
      && shared.syncSource === undefined && shared.syncRecurrenceOwner === undefined);
    if (task && !(exactLocalPair && hasCanonicalState(event, task))) {
      const owner = await this.providerMappingByTaskAnyProfile(task.id);
      if (owner && (owner.profile !== delivery.profile || ![owner.eventId,owner.masterEventId,owner.activeInstanceId].includes(event.id))) {
        return this.state.audit(delivery.profile,"calendar_task_link_ambiguous_conflict",{eventId:event.id,taskId:task.id,ownerProfile:owner.profile,mappedEventId:owner.eventId});
      }
    }
    if (policyCandidate && await this.state.syncBlocked(delivery.profile, { taskId:policyCandidate.id, eventId:event.id }, !mapping)) {
      return this.state.audit(delivery.profile, "calendar_event_sync_control_blocked", { eventId:event.id, taskId:policyCandidate.id });
    }
    if (!mapping && await this.state.syncBlocked(delivery.profile, { eventId:event.id }, true)) {
      return this.state.audit(delivery.profile, "calendar_deleted_conflict_review_blocked", { eventId:event.id });
    }
    if (!modeAllowsMutations(delivery, await this.state.mutationAllowed(delivery.profile))) {
      return this.state.audit(delivery.profile, "calendar_mutation_suppressed", { eventId: event.id, taskId: task?.id, mode: delivery.mode });
    }
    if (await this.calendarMutationBlockedByCompletion(delivery, event.id)) return;
    if (task && calendarDeltaIsStaleAgainstTodoist(mapping, event, task)) {
      await this.state.audit(delivery.profile, "calendar_stale_delta_todoist_state_preserved", {
        eventId: event.id, taskId: task.id,
      });
      markReplayVerified();
      return;
    }
    if (task && hasCanonicalState(event, task)) {
      const baseline = providerSyncBaseline(task, event);
      if (exactLocalPair && mapping?.syncBaseline
        && JSON.stringify(mapping.syncBaseline.todoist) === JSON.stringify(baseline.todoist)
        && JSON.stringify(mapping.syncBaseline.calendar) === JSON.stringify(baseline.calendar)
        && mirroredMetadataMatches(mapping, event.summary, event.description)
        && mapping.syncedDue === (event.start?.dateTime || event.start?.date)) {
        if (hasLegacyRawMetadata(mapping)) await this.migrateLegacyMappingMetadata(mapping, todoist);
        return this.state.audit(delivery.profile, "calendar_noop_canonical_state", { eventId: event.id, taskId: task.id });
      }
      const nextMapping: Mapping = {
        ...(mapping || {}),
        profile: delivery.profile,
        eventId: event.id,
        taskId: task.id,
        projectId: task.project_id || mapping?.projectId || profiles[delivery.profile].todoistProjectId,
        updatedAt: new Date().toISOString(),
      };
      await this.persistProviderMapping(nextMapping);
      await this.state.audit(delivery.profile, "calendar_noop_canonical_state", { eventId: event.id, taskId: task.id });
      markReplayVerified();
      return;
    }
    if (task) {
      // Cached evidence is only sufficient to discard an unchanged echo.
      // Recheck an existing candidate before any provider mutation.
      await verifyCalendarDeltaTaskUnchanged(todoist, task);
    }
    const nextTask = await todoist.upsertTask(toTodoistTask(event), task?.id, calendarReplaySourceIds(event));
    const knownCommentId = mapping?.projectCommentId;
    const existingComment = knownCommentId ? { id: knownCommentId } : await todoist.findComment(nextTask.id, event.id);
    const projectId = nextTask.project_id || mapping?.projectId || profiles[delivery.profile].todoistProjectId;
    const draftMapping: Mapping = {
      ...(mapping || {}),
      profile: delivery.profile,
      calendarId: profiles[delivery.profile].calendarId,
      eventId: event.id,
      taskId: nextTask.id,
      projectId,
      syncedTitle: normalizedText(event.summary),
      syncedDescription: normalizedDescription(event.description),
      updatedAt: new Date().toISOString(),
    };
    const comment = await todoist.upsertComment(nextTask.id, taskComment(event), existingComment?.id, draftMapping, undefined, mapping);
    const committed = this.providerCommentReaderAvailable(todoist)
      ? await this.providerMappingByTask(delivery.profile, nextTask.id, todoist) : undefined;
    const nextMapping = attachProjectCommentReference({ ...draftMapping,
      ...(committed?.projectCommentId === comment.id ? { mappingRevision: committed.mappingRevision,
        syncedTitle: undefined, syncedDescription: undefined, metadataBaseline: committed.metadataBaseline } : {}) }, projectId, comment.id);
    await this.persistProviderMapping(nextMapping);
    await this.state.recordMutation(delivery.profile);
    await this.state.audit(delivery.profile, task ? "calendar_updated_task" : "calendar_created_task", { eventId: event.id, taskId: nextTask.id });
    // Both native links have independently verified and mutation accounting
    // has finished. A subsequent delta replay must rediscover this exact pair.
    markReplayVerified();
  }

  /**
   * Recover only an exact, same-cadence all-day weekly Google split. The
   * deterministic Google successor ID alone is not authority: require
   * independent provider-native task correlation or reciprocal split lineage,
   * a unique versioned project comment, and a non-overlapping history cap.
   * No provider create/delete or recurrence/date mutation is permitted here.
   */
  private async repairStaleWeeklySplit(
    delivery: Delivery, stale: Mapping, master: CalendarEvent, active: CalendarEvent,
    task: TodoistTask, recurrence: CalendarOwnedTodoistRecurrence, timeZone: string | undefined,
    calendar: GoogleCalendar, todoist: Todoist,
  ): Promise<boolean> {
    const profile = delivery.profile;
    const { calendarId, todoistProjectId: projectId } = profiles[profile];
    const oldId = stale.masterEventId;
    const decline = async (reason: string): Promise<false> => {
      await this.state.audit(profile, "calendar_split_mapping_repair_blocked", {
        taskId: task.id, oldMasterEventId: oldId, masterEventId: master.id, eventId: active.id, reason,
      });
      return false;
    };
    if (!oldId || oldId === master.id || stale.eventId !== oldId
      || stale.profile !== profile || stale.calendarId !== calendarId || stale.projectId !== projectId
      || stale.taskId !== task.id || !stale.seriesId || !stale.projectCommentId
      || !Number.isSafeInteger(stale.mappingRevision) || !stale.mappingRevision
      || stale.todoistPhaseBVersion
      || (!calendar.listLinkedEventsByTodoistTaskId && !calendar.listTaskLinkInventory)
      || !calendar.listExplicitSeriesExceptions
      || !calendar.listInstancesInWindow || !calendar.updateSharedEventPropertiesIfUnchanged
      || !todoist.updateComment || !todoist.updateTaskMetadata) return decline("unsupported_mapping_shape");
    const ids = [oldId, master.id, active.id];
    const allowed = async () => modeAllowsMutations(delivery, await this.state.mutationAllowed(profile))
      && !(await this.state.syncBlocked(profile, { taskId: task.id, eventId: oldId }))
      && !(await this.state.syncBlocked(profile, { taskId: task.id, eventId: master.id }))
      && !(await this.state.syncBlocked(profile, { taskId: task.id, eventId: active.id }))
      && !(await this.calendarMutationBlockedByCompletion(delivery, active.id));
    if (!await allowed()) return decline("sync_control_blocked");
    const [old, current, occurrence, liveTask] = await Promise.all([
      calendar.getEvent(oldId), calendar.getEvent(master.id), calendar.getEvent(active.id), todoist.getTask(task.id),
    ]);
    const date = (s: string | undefined) => {
      if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return undefined;
      const t = Date.parse(s + "T00:00:00Z");
      return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s ? t : undefined;
    };
    const day = 86_400_000;
    const start = date(current.start?.date), oldStart = date(old.start?.date);
    const original = date(occurrence.originalStartTime?.date), effective = date(occurrence.start?.date);
    const weekly = (event: CalendarEvent, requireBound: boolean) => {
      if (event.recurrence?.length !== 1 || !event.recurrence[0].startsWith("RRULE:")) return undefined;
      const fields = new Map<string, string>();
      for (const part of event.recurrence[0].slice(6).split(";")) {
        const m = /^([A-Z]+)=([^;=]+)$/.exec(part);
        if (!m || fields.has(m[1]) || !["FREQ", "BYDAY", "INTERVAL", "WKST", "UNTIL"].includes(m[1])) return undefined;
        fields.set(m[1], m[2]);
      }
      const weekday = fields.get("BYDAY"), until = fields.get("UNTIL");
      if (fields.get("FREQ") !== "WEEKLY" || !weekday || !/^(SU|MO|TU|WE|TH|FR|SA)$/.test(weekday)
        || (fields.get("INTERVAL") || "1") !== "1" || (fields.get("WKST") || "MO") !== "MO"
        || (requireBound ? !until || !/^\d{8}$/.test(until) : until !== undefined)) return undefined;
      return { weekday, until };
    };
    // Both halves may be capped. The successor UNTIL is Calendar authority and
    // is deliberately not translated into Todoist's unbounded native rule.
    const historicalRule = weekly(old, true), successorRule = weekly(current, true);
    const successorUntil = successorRule?.until
      ? date(`${successorRule.until.slice(0, 4)}-${successorRule.until.slice(4, 6)}-${successorRule.until.slice(6, 8)}`)
      : undefined;
    if (start === undefined || oldStart === undefined || original === undefined || effective === undefined)
      return decline("split_schedule_or_provider_version_unverified:date_missing");
    const scheduleFailures = [
      old.id !== oldId || current.id !== master.id || occurrence.id !== active.id ? "event_identity" : undefined,
      ![task.id, old.iCalUID || old.id].includes(stale.seriesId || "") ? "series_identity" : undefined,
      old.status !== "confirmed" || current.status !== "confirmed" || occurrence.status !== "confirmed"
        || old.recurringEventId || current.recurringEventId || occurrence.recurringEventId !== current.id ? "event_status" : undefined,
      !old.etag || !current.etag || !occurrence.etag || current.etag !== master.etag ? "event_version" : undefined,
      !historicalRule || !successorRule || historicalRule.weekday !== successorRule.weekday ? "weekly_rule" : undefined,
      old.start?.dateTime || old.end?.dateTime || current.start?.dateTime || current.end?.dateTime
        || occurrence.start?.dateTime || occurrence.end?.dateTime || occurrence.originalStartTime?.dateTime
        || date(old.end?.date) !== oldStart + day || date(current.end?.date) !== start + day
        || date(occurrence.end?.date) !== effective + day ? "all_day_schedule" : undefined,
      original !== effective || original < start || oldStart > start - 7 * day || (start - oldStart) % (7 * day) !== 0
        || (original - start) % (7 * day) !== 0 ? "occurrence_alignment" : undefined,
      start === undefined || ["SU","MO","TU","WE","TH","FR","SA"][new Date(start).getUTCDay()] !== successorRule?.weekday
        ? "successor_weekday" : undefined,
      start === undefined || oldStart === undefined || !historicalRule
        || historicalRule.until !== new Date(start - day).toISOString().slice(0, 10).replace(/-/g, "")
        ? "history_boundary" : undefined,
      successorUntil === undefined || start === undefined || successorUntil < start || original === undefined || original > successorUntil
        ? "successor_boundary" : undefined,
      liveTask.id !== task.id || liveTask.project_id !== projectId || liveTask.is_completed || liveTask.is_deleted
        || liveTask.completed_at || !liveTask.due?.is_recurring || !sameCalendarDeltaTaskEvidence(task, liveTask)
        ? "todoist_state" : undefined,
      !matchesCalendarOwnedRecurringTask(liveTask, occurrence, recurrence, timeZone) ? "todoist_recurrence" : undefined,
      normalizedText(current.summary) !== normalizedText(occurrence.summary)
        || normalizedDescription(current.description) !== normalizedDescription(occurrence.description)
        ? "occurrence_metadata" : undefined,
    ].filter((reason): reason is string => Boolean(reason));
    if (scheduleFailures.length) return decline(`split_schedule_or_provider_version_unverified:${scheduleFailures.join(",")}`);
    const oldShared = old.extendedProperties?.shared || {};
    const shared = current.extendedProperties?.shared || {};
    const instanceShared = occurrence.extendedProperties?.shared || {};
    const previous = new Date(start - 7 * day).toISOString().slice(0, 10);
    const linked = (s: Record<string, string>) => s.taskId === task.id || s.syncTaskId === task.id;
    const exactHistory = oldShared.syncHistoryOnly === "true" && oldShared.syncHistoryTaskId === task.id
      && oldShared.syncHistorySuccessorId === current.id && oldShared.syncHistoryCutoff === previous;
    const reciprocal = (exactHistory && shared.syncHistoryMasterId === oldId && shared.syncSplitVersion === "1")
      || (linked(oldShared) && linked(shared) && shared.syncHistoryMasterId === oldId
        && shared.syncHistoryCutoff === previous && shared.syncSplitVersion === "1");
    // Google may create a split successor with an opaque ID and a different
    // creator. Accept that native shape only when the successor still carries
    // the exact task/profile/calendar correlation copied from the mapped old
    // master, and the live task's due resolves to this successor occurrence.
    const providerLinkedSplit = linked(oldShared) && linked(shared)
      && oldShared.syncProfile === profile && shared.syncProfile === profile
      && oldShared.syncCalendarId === calendarId && shared.syncCalendarId === calendarId
      && oldShared.syncSchemaVersion === "2" && shared.syncSchemaVersion === "2"
      && shared.syncEventId === oldId && shared.syncMasterEventId === oldId
      && shared.syncSeriesId === (old.iCalUID || old.id)
      && liveTask.due?.date === occurrence.originalStartTime?.date;
    const foreign = (s: Record<string, string>) =>
      [s.taskId, s.syncTaskId, s.syncHistoryTaskId].some(id => Boolean(id && id !== task.id))
      || Boolean(s.syncProfile && s.syncProfile !== profile)
      || Boolean(s.syncCalendarId && s.syncCalendarId !== calendarId)
      || Boolean(s.syncSchemaVersion && s.syncSchemaVersion !== "2");
    if ((!reciprocal && !providerLinkedSplit) || foreign(oldShared) || foreign(shared) || foreign(instanceShared)
      || otherProfileCalendarOrganizer(profile, old) || otherProfileCalendarOrganizer(profile, current)
      || (oldShared.syncHistoryOnly !== undefined && !exactHistory)
      || (oldShared.syncHistorySuccessorId && oldShared.syncHistorySuccessorId !== current.id)
      || (shared.syncHistoryMasterId && shared.syncHistoryMasterId !== oldId)
      || (shared.syncHistoryCutoff && shared.syncHistoryCutoff !== previous)
      || (shared.syncHistoryOnly === "true")
      || [shared.syncMasterEventId, shared.syncEventId].some(id => Boolean(id && id !== oldId && id !== current.id)))
      return decline("split_lineage_unverified");

    // Without a baseline, the historical master is admissible only when the
    // task still agrees with that field (or already agrees with the successor).
    const content = normalizedText(current.summary), description = normalizedDescription(current.description);
    const metadata = mirroredMetadataBaseline(stale);
    const safeField = (kind: "title" | "description", before: string | undefined, historical: string, actual: string, desired: string) =>
      actual === desired || mirroredMetadataHash(kind, actual) === (before ?? mirroredMetadataHash(kind, historical));
    if (!safeField("title", metadata?.title, normalizedText(old.summary), normalizedText(liveTask.content), content)
      || !safeField("description", metadata?.description, normalizedDescription(old.description), normalizedDescription(liveTask.description), description))
      return decline("concurrent_metadata_edit");

    const taskAliases = typeof calendar.listLinkedEventsByTodoistTaskId === "function"
      ? calendar.listLinkedEventsByTodoistTaskId(task.id)
      : calendar.listTaskLinkInventory!().then(events => events.filter(event => {
        const shared = event.extendedProperties?.shared || {};
        return shared.taskId === task.id || shared.syncTaskId === task.id;
      }));
    const [aliases, oldFuture, exceptions, owner, claims] = await Promise.all([
      taskAliases,
      calendar.listInstancesInWindow(oldId, new Date(start).toISOString(), new Date(Math.max(effective, start) + 8 * day).toISOString()),
      calendar.listExplicitSeriesExceptions(oldId),
      this.providerMappingByTaskAnyProfile(task.id),
      this.providerMappingsForCalendarIdentity(profile, ids, todoist),
    ]);
    const notHistorical = (e: CalendarEvent) => {
      const originalDate = date(e.originalStartTime?.date), effectiveDate = date(e.start?.date);
      return e.recurringEventId !== oldId || originalDate === undefined || originalDate >= start
        || (e.status !== "cancelled" && (effectiveDate === undefined || effectiveDate >= start));
    };
    const sameMapping = (m: Mapping | undefined) => Boolean(m && m.profile === profile
      && m.calendarId === calendarId && m.projectId === projectId && m.seriesId === stale.seriesId
      && m.taskId === task.id && m.masterEventId === oldId && m.eventId === stale.eventId
      && m.projectCommentId === stale.projectCommentId && m.mappingRevision === stale.mappingRevision
      && m.updatedAt === stale.updatedAt
      && JSON.stringify(mirroredMetadataBaseline(m)) === JSON.stringify(mirroredMetadataBaseline(stale))
      && m.syncedDue === stale.syncedDue);
    if (!sameMapping(owner) || claims.some(m => !sameMapping(m))
      || aliases.some(e => e.status !== "cancelled" && !ids.includes(e.id)
        && e.recurringEventId !== oldId && e.recurringEventId !== current.id)
      || oldFuture.some(notHistorical) || exceptions.some(notHistorical))
      return decline("competing_claim_or_future_history");
    const loadExact = async () => {
      const index = buildProjectMappingIndex(await todoist.listProjectComments(projectId, true));
      const entries = index.parsed.filter(e => e.payload.taskId === task.id
        || [e.payload.eventId, e.payload.masterEventId, e.payload.activeInstanceId].some(id => id && ids.includes(id)));
      if (entries.length !== 1 || entries[0].payload.schemaVersion !== 2
        || !sameMapping(mappingFromProjectMappingComment(entries[0]))
        || index.malformed.some(e => [task.id, ...ids].some(id => e.comment.content?.includes(id)))) return undefined;
      return entries[0];
    };
    const entry = await loadExact();
    if (!entry || !await allowed()) return decline("mapping_revision_or_controls_changed");
    const [oldCheck, newCheck, activeCheck, taskCheck] = await Promise.all([
      calendar.getEvent(oldId), calendar.getEvent(current.id), calendar.getEvent(occurrence.id), todoist.getTask(task.id),
    ]);
    if (oldCheck.etag !== old.etag || newCheck.etag !== current.etag || activeCheck.etag !== occurrence.etag
      || !sameCalendarDeltaTaskEvidence(liveTask, taskCheck)) return decline("provider_version_changed");

    // First stamp the successor (conditional PATCH), then archive the capped
    // history, then update metadata and the SAME project comment. A retry
    // after either PATCH still has the exact reciprocal lineage to resume.
    const nextShared: Record<string, string | null> = {
      taskId: task.id, syncTaskId: task.id, syncSchemaVersion: "2", syncProfile: profile,
      syncCalendarId: calendarId, syncEventId: current.id, syncSeriesId: task.id,
      syncMasterEventId: current.id,
      syncHistoryMasterId: oldId, syncHistoryCutoff: previous, syncSplitVersion: "1",
      syncSource: null, syncRecurrenceOwner: null, syncCalendarNative: null,
    };
    const historyShared: Record<string, string | null> = {
      syncHistoryOnly: "true", syncHistoryTaskId: task.id, syncHistorySuccessorId: current.id,
      syncHistoryCutoff: previous, syncHistoryOriginalRule: current.recurrence![0],
    };
    for (const key of ["taskId", "syncTaskId", "taskUrl", "syncEventId", "syncSeriesId", "syncMasterEventId",
      "syncActiveInstanceId", "syncOriginalStart", "syncActiveEffectiveStart", "syncProgressVersion",
      "syncCompletedThrough", "syncTodoistPhaseBVersion", "todoistRecurrence", "todoistAnchorStart",
      "todoistAnchorEnd", "todoistAnchorAllDay", "todoistAnchorTimeZone", "todoistTemplateSummary",
      "todoistTemplateDescription", "todoistPhaseBVersion", "syncSource", "syncRecurrenceOwner", "syncCalendarNative"])
      historyShared[key] = null;
    const patch = async (event: CalendarEvent, desired: Record<string, string | null>) => {
      const props = event.extendedProperties?.shared || {};
      const changes = Object.fromEntries(Object.entries(desired).filter(([k,v]) => v === null ? props[k] !== undefined : props[k] !== v));
      if (Object.keys(changes).length) {
        await calendar.updateSharedEventPropertiesIfUnchanged(event.id, event.etag!, changes);
        await this.state.recordMutation(profile);
      }
      const read = await calendar.getEvent(event.id);
      if (read.id !== event.id || read.status !== "confirmed"
        || JSON.stringify(read.recurrence) !== JSON.stringify(event.recurrence)
        || JSON.stringify(read.start) !== JSON.stringify(event.start) || JSON.stringify(read.end) !== JSON.stringify(event.end)
        || normalizedText(read.summary) !== normalizedText(event.summary)
        || normalizedDescription(read.description) !== normalizedDescription(event.description)
        || Object.entries(desired).some(([k,v]) => v === null ? read.extendedProperties?.shared?.[k] !== undefined
          : read.extendedProperties?.shared?.[k] !== v))
        throw new Error("Weekly split correlation PATCH did not verify");
      return read;
    };
    const nextMaster = await patch(newCheck, nextShared);
    await patch(oldCheck, historyShared);
    if (!await allowed()) return decline("sync_control_changed_after_correlation");
    const beforeMetadata = await todoist.getTask(task.id);
    if (!sameCalendarDeltaTaskEvidence(liveTask, beforeMetadata)) return decline("task_changed_after_correlation");
    let nextTask = beforeMetadata;
    if (normalizedText(nextTask.content) !== content || normalizedDescription(nextTask.description) !== description) {
      nextTask = await todoist.updateTaskMetadata(task.id, { content, description });
      await this.state.recordMutation(profile);
      if (!sameCalendarDeltaTaskEvidence({ ...beforeMetadata, content, description }, nextTask))
        throw new Error("Weekly split Todoist metadata write did not verify");
    }
    const [latest, finalMaster, finalActive, finalTask] = await Promise.all([
      loadExact(), calendar.getEvent(current.id), calendar.getEvent(occurrence.id), todoist.getTask(task.id),
    ]);
    if (!latest || latest.comment.content !== entry.comment.content || finalMaster.etag !== nextMaster.etag
      || finalActive.recurringEventId !== current.id || finalActive.status !== "confirmed"
      || recurrenceOriginalStart(finalActive) !== recurrenceOriginalStart(occurrence)
      || eventEffectiveStart(finalActive) !== eventEffectiveStart(occurrence)
      || normalizedText(finalActive.summary) !== content || normalizedDescription(finalActive.description) !== description
      || JSON.stringify(finalActive.end) !== JSON.stringify(occurrence.end)
      || !sameCalendarDeltaTaskEvidence(nextTask, finalTask) || !await allowed())
      return decline("provider_or_mapping_changed_before_commit");
    const next: Mapping = {
      profile, calendarId, projectId, taskId: task.id, eventId: current.id, seriesId: task.id,
      masterEventId: current.id,
      projectCommentId: stale.projectCommentId, mappingRevision: stale.mappingRevision! + 1,
      syncedTitle: content, syncedDescription: description, syncedDue: occurrence.start!.date,
      syncBaseline: providerSyncBaseline(finalTask, finalActive, finalMaster), updatedAt: new Date().toISOString(),
    };
    // Use exact comment update, not a create-on-403/404 compatibility fallback.
    await todoist.updateComment(stale.projectCommentId!, serializeMappingComment(next, projectId));
    await this.state.recordMutation(profile);
    const committed = buildProjectMappingIndex(await todoist.listProjectComments(projectId, true));
    const matches = committed.parsed.filter(e => e.payload.taskId === task.id);
    if (matches.length !== 1 || matches[0].comment.id !== stale.projectCommentId
      || matches[0].payload.mappingRevision !== next.mappingRevision || matches[0].payload.masterEventId !== current.id
      || matches[0].payload.eventId !== current.id || matches[0].payload.activeInstanceId !== undefined)
      throw new Error("Weekly split mapping comment did not verify");
    await this.state.audit(profile, "calendar_split_mapping_repaired", {
      taskId: task.id, oldMasterEventId: oldId, masterEventId: current.id, eventId: occurrence.id,
    });
    return true;
  }

  /** Missing-comment recovery is correlation-only. Without a baseline,
   * neither provider may win a metadata or due disagreement by default. */
  private async recoverUnmappedLinkedCalendarSeries(
    profile: Profile, proof: CalendarEvent, observedTask: TodoistTask, calendar: GoogleCalendar,
    todoist: Todoist, delivery: Delivery,
  ): Promise<RecurrenceReconciliationOutcome> {
    const decline = async (reason: string): Promise<RecurrenceReconciliationOutcome> => {
      await this.state.audit(profile, "calendar_snapshot_recurring_identity_conflict", {
        taskId: observedTask.id, masterEventId: proof.id, reason,
      });
      return "blocked";
    };
    if (!proof.etag || typeof calendar.listLinkedEventsByTodoistTaskId !== "function"
      || typeof calendar.listInstancesInWindow !== "function") return decline("native_recovery_evidence_unavailable");
    const [task, aliases] = await Promise.all([
      todoist.getTask(observedTask.id), calendar.listLinkedEventsByTodoistTaskId(observedTask.id),
    ]);
    let master: CalendarEvent | undefined;
    try { master = await resolveLiveRecurringCalendarAlias(task.id, aliases, profile, id => calendar.getEvent(id)); }
    catch (error) { if (error instanceof AmbiguousCalendarLinkError) return decline("native_recovery_alias_conflict"); throw error; }
    if (!master || master.id !== proof.id || master.etag !== proof.etag
      || master.status !== "confirmed" || !master.recurrence?.length || master.recurringEventId
      || !sameCalendarDeltaTaskEvidence(observedTask, task)
      || task.project_id !== profiles[profile].todoistProjectId
      || !task.due?.is_recurring
      || task.is_completed || task.completed_at || task.is_deleted)
      return decline("native_recovery_provider_changed");
    for (const other of (Object.keys(profiles) as Profile[]).filter(p => p !== profile)) {
      const otherCalendar = (await this.clients(other)).calendar;
      if (typeof otherCalendar.listLinkedEventsByTodoistTaskId !== "function"
        || (await otherCalendar.listLinkedEventsByTodoistTaskId(task.id)).length)
        return decline("native_recovery_cross_profile_identity_unverified");
    }
    const shared = master.extendedProperties?.shared || {};
    const seriesId = shared.syncSeriesId || master.iCalUID || master.id;
    const due = taskDateTime(task) || task.due?.date;
    const instances = await listBoundedRecurrenceInstances(calendar, master.id, due);
    const matches = instances.filter(e => e.status === "confirmed" && e.recurringEventId === master!.id && startsMatch(e, task));
    if (matches.length !== 1) return decline("native_recovery_outstanding_occurrence_unverified");
    const active = await calendar.getEvent(matches[0].id);
    const p = active.extendedProperties?.shared || {};
    const original = recurrenceOriginalStart(active), effective = eventEffectiveStart(active);
    const mismatch = [
      !active.etag || active.etag !== matches[0].etag ? "occurrence_version" : undefined,
      active.status !== "confirmed" || active.recurringEventId !== master.id ? "occurrence_identity" : undefined,
      !original || !effective || !startsMatch(active, task) ? "due_mismatch" : undefined,
      [p.taskId, p.syncTaskId].some(id => id && id !== task.id) ? "occurrence_owner" : undefined,
      p.syncProfile && p.syncProfile !== profile ? "occurrence_profile" : undefined,
      p.syncCalendarId && p.syncCalendarId !== profiles[profile].calendarId ? "occurrence_calendar" : undefined,
      p.syncMasterEventId && p.syncMasterEventId !== master.id ? "occurrence_master" : undefined,
      p.syncSeriesId && p.syncSeriesId !== seriesId ? "occurrence_series" : undefined,
      normalizedText(master.summary) !== normalizedText(task.content) ? "master_title" : undefined,
      normalizedDescription(master.description) !== normalizedDescription(task.description) ? "master_description" : undefined,
      !candidateTextMatches(active, task) ? "occurrence_metadata" : undefined,
    ].filter((reason): reason is string => Boolean(reason));
    if (mismatch.length) return decline("native_recovery_due_or_metadata_authority_unverified:" + mismatch.join(","));
    const zone = await this.verifiedCalendarRecurrenceTimeZone(profile, calendar, todoist, master, {
      seriesId, masterEventId: master.id, taskId: task.id,
    });
    if (!zone) return "unsupported";
    const rule = zone && await verifiedCalendarOwnedRecurrence(master, instances, zone,
      calendar.listExplicitSeriesExceptions?.bind(calendar));
    if (!rule || !matchesCalendarOwnedRecurringRuleAtOccurrence(task, active, rule, zone!))
      return decline("native_recovery_rule_unverified");
    const claims = await this.providerMappingsForCalendarIdentity(profile, [master.id, active.id], todoist);
    const byTask = await this.providerMappingByTaskAnyProfile(task.id);
    const sameLegacy = (m: Mapping) => m.profile === profile && m.taskId === task.id
      && (!m.projectId || m.projectId === task.project_id)
      && (!m.calendarId || m.calendarId === profiles[profile].calendarId)
      && m.masterEventId === master!.id && m.seriesId === seriesId
      && m.eventId === master!.id
      && !m.projectCommentId;
    if (claims.some(m => !sameLegacy(m)) || byTask && !sameLegacy(byTask))
      return decline("native_recovery_competing_mapping");
    if (await this.state.syncBlocked(profile, { taskId: task.id, eventId: master.id }, true)
      || await this.state.syncBlocked(profile, { taskId: task.id, eventId: active.id }, true)
      || !modeAllowsMutations(delivery, await this.state.mutationAllowed(profile))) return decline("native_recovery_control_blocked");
    if (await this.getCompletedProjection(profile, active.id)) return decline("native_recovery_completed_occurrence");
    await this.persistProviderMapping({
      profile, taskId: task.id, projectId: task.project_id, eventId: master.id, seriesId,
      masterEventId: master.id, activeInstanceId: active.id, originalStart: original, activeEffectiveStart: effective,
      updatedAt: new Date().toISOString(),
    }, todoist, { masterEtag: master.etag!, task, occurrence: active });
    await this.state.recordMutation(profile);
    await this.state.audit(profile, "calendar_recurrence_active_occurrence_mapping_repaired", {
      taskId: task.id, masterEventId: master.id, eventId: active.id,
    });
    return "repaired";
  }

  private async verifiedFiniteSplitContinuationAuthority(
    delivery: Delivery, mapping: Mapping | undefined, task: TodoistTask, master: CalendarEvent,
    occurrence: CalendarEvent, recurrence: CalendarOwnedTodoistRecurrence, instances: CalendarEvent[],
    timeZone: string, calendar: GoogleCalendar, todoist: Todoist,
  ): Promise<VerifiedFiniteSplitContinuationEvidence | undefined> {
    const profile = delivery.profile;
    const predecessorId = master.extendedProperties?.shared?.syncHistoryMasterId;
    if (!mapping || mapping.seriesId !== task.id || !predecessorId
      || typeof calendar.listLinkedEventsByTodoistTaskId !== "function"
      || !calendar.listInstancesInWindow || !calendar.listExplicitSeriesExceptions
      || !master.start?.date || !recurrence.endDate) return undefined;
    let predecessor: CalendarEvent;
    try { predecessor = await calendar.getEvent(predecessorId); }
    catch { return undefined; }
    if (!modeAllowsMutations(delivery, await this.state.mutationAllowed(profile))
      || await this.state.syncBlocked(profile, { taskId: task.id, eventId: predecessor.id })
      || await this.state.syncBlocked(profile, { taskId: task.id, eventId: master.id })
      || await this.state.syncBlocked(profile, { taskId: task.id, eventId: occurrence.id })) return undefined;
    const ids = [predecessor.id, master.id, occurrence.id];
    const futureEnd = new Date(Date.parse(`${recurrence.endDate}T00:00:00Z`) + 8 * 86_400_000).toISOString();
    const [mappings, taskOwner, aliases, predecessorFuture, predecessorExceptions] = await Promise.all([
      this.providerMappingsForCalendarIdentity(profile, ids, todoist),
      this.providerMappingByTaskAnyProfile(task.id),
      calendar.listLinkedEventsByTodoistTaskId(task.id),
      calendar.listInstancesInWindow(predecessor.id, `${master.start.date}T00:00:00Z`, futureEnd),
      calendar.listExplicitSeriesExceptions(predecessor.id),
    ]);
    const eligible = calendarFiniteSplitContinuationRepairAuthority(mapping, task, master, {
      profile,
      calendarId: profiles[profile].calendarId,
      projectId: profiles[profile].todoistProjectId,
      predecessor,
      predecessorFuture,
      predecessorExceptions,
      occurrence,
      recurrence,
      instances,
      mappings,
      taskOwner,
      aliases,
      timeZone,
    }) === "repair";
    if (!eligible) return undefined;
    const [liveTask, liveMaster, liveOccurrence, livePredecessor, liveMapping] = await Promise.all([
      todoist.getTask(task.id), calendar.getEvent(master.id), calendar.getEvent(occurrence.id),
      calendar.getEvent(predecessor.id), this.providerMappingByTask(profile, task.id, todoist),
    ]);
    const verified = sameCalendarDeltaTaskEvidence(task, liveTask)
      && liveMaster.id === master.id && liveMaster.etag === master.etag && liveMaster.status === "confirmed"
      && JSON.stringify(liveMaster.recurrence) === JSON.stringify(master.recurrence)
      && JSON.stringify(liveMaster.start) === JSON.stringify(master.start)
      && liveOccurrence.id === occurrence.id && liveOccurrence.etag === occurrence.etag
      && liveOccurrence.status === "confirmed" && liveOccurrence.recurringEventId === master.id
      && recurrenceOriginalStart(liveOccurrence) === recurrenceOriginalStart(occurrence)
      && eventEffectiveStart(liveOccurrence) === eventEffectiveStart(occurrence)
      && livePredecessor.id === predecessor.id && livePredecessor.etag === predecessor.etag
      && liveMapping?.projectCommentId === mapping.projectCommentId
      && liveMapping?.mappingRevision === mapping.mappingRevision
      && liveMapping?.updatedAt === mapping.updatedAt
      && liveMapping?.profile === mapping.profile && liveMapping?.projectId === mapping.projectId
      && liveMapping?.calendarId === mapping.calendarId && liveMapping?.taskId === mapping.taskId
      && liveMapping?.eventId === mapping.eventId && liveMapping?.masterEventId === mapping.masterEventId
      && liveMapping?.seriesId === mapping.seriesId
      && JSON.stringify(liveMapping?.syncBaseline) === JSON.stringify(mapping.syncBaseline);
    return verified && liveMapping ? {
      task: liveTask, master: liveMaster, occurrence: liveOccurrence, predecessor: livePredecessor,
      mapping: liveMapping,
    } : undefined;
  }

  /** Reuse the webhook series writer for a candidate found by snapshot recovery. */
  async reconcileCalendarSeriesFromSnapshot(
    delivery: Delivery, master: CalendarEvent, todoist: Todoist, expectedOccurrence: CalendarEvent,
  ): Promise<RecurrenceReconciliationOutcome> {
    return this.applyCalendarSeries(delivery, master, todoist, undefined, expectedOccurrence);
  }

  private async applyCalendarSeries(delivery: Delivery, master: CalendarEvent, todoist: Todoist,
    onDiagnostic?: (outcome: "stale", reason: string) => void,
    expectedOccurrence?: CalendarEvent): Promise<RecurrenceReconciliationOutcome> {
    const { calendar } = await this.clients(delivery.profile);
    let providerChanged = false;
    // A queued delta can outlive a cancellation or a recurrence flattening.
    // Confirm the master still exists as a live series before recovering it.
    try { master = await calendar.getEvent(master.id); }
    catch (error) {
      if (!calendarEventGoneOnDirectRead(error)) throw error;
      await this.state.audit(delivery.profile, "calendar_recurrence_recovery_stale_master", { masterEventId: master.id });
      onDiagnostic?.("stale", "master_missing");
      return "stale";
    }
    if (master.status === "cancelled" || !master.recurrence?.length || master.extendedProperties?.shared?.syncHistoryOnly === "true") {
      await this.state.audit(delivery.profile, "calendar_recurrence_recovery_stale_master", { masterEventId: master.id });
      onDiagnostic?.("stale", "master_not_live");
      return "stale";
    }
    if (await this.state.syncBlocked(delivery.profile, { eventId: master.id }, true)) {
      await this.state.audit(delivery.profile, "calendar_deleted_conflict_review_blocked", { masterEventId: master.id });
      return this.recurrenceControlOutcome(delivery.profile, { eventId: master.id });
    }
    const observedSeriesId = master.iCalUID || master.id;
    const existing = await this.providerSeriesMapping(delivery.profile, observedSeriesId, todoist, master.id);
    // Some provider reads omit iCalUID even though the exact master ID still
    // resolves its project-comment correlation. Keep the provider's stable
    // series identity when that happens instead of deriving a second series.
    let seriesId = existing?.seriesId || observedSeriesId;
    const shared = master.extendedProperties?.shared || {};
    const linkedTaskIds = new Set([shared.taskId, shared.syncTaskId]
      .filter((id): id is string => typeof id === "string" && id.length > 0));
    const correlatedTaskId = shared.taskId || shared.syncTaskId || existing?.taskId;
    const invalidCorrelationFields = invalidCalendarCorrelationFields(shared);
    const knownSeriesIds = new Set([correlatedTaskId, master.iCalUID || master.id].filter(Boolean));
    const identityFieldsMismatch = Boolean(shared.syncEventId && shared.syncEventId !== master.id)
      || Boolean(shared.syncMasterEventId && shared.syncMasterEventId !== master.id)
      || Boolean(shared.syncSeriesId && correlatedTaskId && !knownSeriesIds.has(shared.syncSeriesId));
    let verifiedWeeklySuccessor = false;
    if (identityFieldsMismatch && correlatedTaskId && boundedWeeklyCadenceMaster(master)) {
      const predecessor = await this.providerMappingByTask(delivery.profile, correlatedTaskId, todoist, false);
      verifiedWeeklySuccessor = Boolean(predecessor && predecessor.profile === delivery.profile
        && predecessor.projectId === profiles[delivery.profile].todoistProjectId
        && predecessor.taskId === correlatedTaskId && predecessor.masterEventId
        && predecessor.masterEventId !== master.id
        && predecessor.eventId === shared.syncEventId
        && predecessor.masterEventId === shared.syncMasterEventId
        && predecessor.seriesId === shared.syncSeriesId);
    }
    const correlationMismatch = invalidCorrelationFields.length > 0 || linkedTaskIds.size > 1
      || Boolean(existing && correlatedTaskId && existing.taskId !== correlatedTaskId)
      || Boolean(shared.syncSchemaVersion && shared.syncSchemaVersion !== "2")
      || Boolean(shared.syncProfile && shared.syncProfile !== delivery.profile)
      || Boolean(shared.syncCalendarId && shared.syncCalendarId !== profiles[delivery.profile].calendarId)
      || identityFieldsMismatch && !verifiedWeeklySuccessor;
    if (correlationMismatch) {
      await this.state.audit(delivery.profile, "calendar_recurrence_provider_correlation_ambiguous", {
        masterEventId: master.id,
        candidateTaskIds: [...new Set([...linkedTaskIds, ...(existing?.taskId ? [existing.taskId] : [])])].sort(),
      });
      return "unverified";
    }
    const finiteRule = finiteCalendarRuleCandidate(master);
    const finiteWeekly = finiteWeeklyCalendarRuleCandidate(master);
    // Supported rules are admitted from the current provider representation,
    // including exact legacy mirrors whose Calendar master is now representable.
    const nativeRecurrence = nativeCalendarRecurrenceCandidate(master);
    // Native unbounded recurrences must not expand forever. Preserve the
    // current mapped occurrence (which can be overdue) within a bounded lookahead.
    const from = existing?.activeEffectiveStart || existing?.originalStart
      || master.start?.dateTime || master.start?.date;
    if (nativeRecurrence && !calendar.listInstancesInWindow) {
      await this.state.audit(delivery.profile, "calendar_recurrence_recovery_bounded_inventory_unavailable", {
        seriesId, masterEventId: master.id,
      });
      return "blocked";
    }
    const instances = finiteRule && typeof calendar.listInstances === "function"
      ? await calendar.listInstances(master.id)
      : await listBoundedRecurrenceInstances(calendar, master.id, from);
    const hasAllDayInstances = instances.some((instance) => instance.end?.date && !instance.end.dateTime);
    let calendarTimeZone = master.start?.timeZone;
    if (finiteRule || nativeRecurrence || hasAllDayInstances) {
      calendarTimeZone = await this.verifiedCalendarRecurrenceTimeZone(delivery.profile, calendar, todoist, master, {
        seriesId, masterEventId: master.id,
      });
      if (!calendarTimeZone) return "unsupported";
    }
    const calendarRecurrence = (finiteRule || nativeRecurrence) && calendarTimeZone
      ? await verifiedCalendarOwnedRecurrence(master, instances, calendarTimeZone,
        calendar.listExplicitSeriesExceptions?.bind(calendar))
      : undefined;
    // A bounded weekly successor can participate in a verified split only as
    // cadence evidence. Keep the original bounded master for lineage, ETag,
    // history, and UNTIL checks; never pass this unbounded clone to projection
    // or recurrence-equivalence decisions elsewhere in reconciliation.
    const splitCadenceMaster = calendarTimeZone
      ? boundedWeeklyCadenceMaster(master) : undefined;
    const splitCadenceRecurrence = splitCadenceMaster && calendarTimeZone
      ? await verifiedCalendarOwnedRecurrence(splitCadenceMaster, instances, calendarTimeZone,
        calendar.listExplicitSeriesExceptions?.bind(calendar))
      : undefined;
    if (!calendarRecurrence) {
      await this.state.audit(delivery.profile, "calendar_recurrence_todoist_rule_unsupported", {
        seriesId, masterEventId: master.id, reason: finiteRule
          ? "finite_rule_or_instance_inventory_not_representable" : nativeRecurrence ? "native_rule_or_complete_exception_inventory_not_representable" : "rrule_outside_supported_native_subset",
        existingMirrorPreserved: Boolean(existing || master.extendedProperties?.shared?.taskId),
        outcome: "source_left_unchanged",
      });
    }
    let active = selectCalendarRecurrenceInstance(instances, undefined, Date.now(), calendarTimeZone);
    if (expectedOccurrence) {
      const liveOccurrence = await calendar.getEvent(expectedOccurrence.id);
      if (liveOccurrence.id !== expectedOccurrence.id || liveOccurrence.etag !== expectedOccurrence.etag
        || liveOccurrence.status !== "confirmed" || liveOccurrence.recurringEventId !== master.id
        || !instances.some(instance => instance.id === liveOccurrence.id && instance.etag === liveOccurrence.etag
          && instance.status === "confirmed" && instance.recurringEventId === master.id)) {
        await this.state.audit(delivery.profile, "calendar_recurrence_expected_occurrence_changed", {
          masterEventId: master.id,
        });
        return "unverified";
      }
      active = liveOccurrence;
    }
    if (!modeAllowsMutations(delivery, await this.state.mutationAllowed(delivery.profile))) {
      await this.state.audit(delivery.profile, "calendar_recurrence_mutation_suppressed", { seriesId, mode: delivery.mode });
      return "blocked";
    }
    let task: TodoistTask | undefined;
    if (existing?.taskId) {
      try { task = await todoist.getTask(existing.taskId); }
      catch (error) {
        if (![404, 410].includes(Number((error as { status?: number }).status))) throw error;
        await this.state.audit(delivery.profile, "calendar_recurrence_mapped_task_unavailable", {
          seriesId, masterEventId: master.id, taskId: existing.taskId,
          reason: "exact_correlated_task_missing; recreation_suppressed",
        });
        onDiagnostic?.("stale", "mapped_task_missing");
        return "stale";
      }
      if (task.project_id !== profiles[delivery.profile].todoistProjectId) {
        await this.state.audit(delivery.profile, "calendar_recurrence_mapped_task_project_mismatch", {
          seriesId, masterEventId: master.id, taskId: task.id,
        });
        return "blocked";
      }
      if (task.is_deleted || task.is_completed || task.completed_at) {
        const terminalTask = task;
        if (terminalTask && !terminalTask.is_deleted && (terminalTask.is_completed || terminalTask.completed_at)
          && existing?.taskId === terminalTask.id && existing.masterEventId === master.id
          && existing.profile === delivery.profile
          && existing.projectId === profiles[delivery.profile].todoistProjectId
          && (!existing.calendarId || existing.calendarId === profiles[delivery.profile].calendarId)
          && hasFiniteCalendarRecurrence(master)
          && typeof calendar.listInstances === "function") {
          const terminalInstances = await calendar.listInstances(master.id);
          const terminalTimeZone = calendarTimeZone || await this.verifiedCalendarRecurrenceTimeZone(
            delivery.profile, calendar, todoist, master, { seriesId, masterEventId: master.id, taskId: terminalTask.id });
          const dueOccurrences = terminalInstances.filter(item => item.status === "confirmed"
            && item.recurringEventId === master.id && startsMatch(item, terminalTask));
          if (terminalTimeZone && dueOccurrences.length === 1
            && finiteSeriesHasNoFutureLiveInstances(master, terminalInstances, Date.now(), terminalTimeZone)) {
            await this.state.audit(delivery.profile, "calendar_recurrence_terminal_completed_series_retained", {
              seriesId, masterEventId: master.id, taskId: terminalTask.id,
              reason: "exact_completed_due_occurrence_and_finite_series_have_no_future_instance",
            });
            return "excluded";
          }
        }
        await this.state.audit(delivery.profile, "calendar_recurrence_mapped_task_terminal", {
          seriesId, masterEventId: master.id, taskId: task.id,
          completed: Boolean(task.is_completed || task.completed_at), deleted: Boolean(task.is_deleted),
          reason: task.is_deleted ? "mapped_task_deleted" : "mapped_task_completed",
        });
        onDiagnostic?.("stale", task.is_deleted ? "mapped_task_deleted" : "mapped_task_completed");
        return "stale";
      }
    }
    if (expectedOccurrence && (!task || !startsMatch(active!, task))) {
      await this.state.audit(delivery.profile, "calendar_recurrence_expected_occurrence_due_mismatch", {
        masterEventId: master.id, taskId: task?.id,
      });
      return "unverified";
    }
    const outstanding = nativeRecurrence || finiteRule
      ? selectMappedOutstandingOccurrence(instances, task, existing, master, delivery.profile) : undefined;
    if (outstanding && !expectedOccurrence) active = outstanding;
    if (active && await this.state.syncBlocked(delivery.profile, { eventId: active.id }, true)) {
      await this.state.audit(delivery.profile, "calendar_deleted_conflict_review_blocked", { masterEventId: master.id, eventId: active.id });
      return this.recurrenceControlOutcome(delivery.profile, { eventId: active.id });
    }
    if (active && await this.state.syncBlocked(delivery.profile, { taskId:existing?.taskId, eventId:active.id })) {
      await this.state.audit(delivery.profile, "calendar_event_sync_control_blocked", { eventId:active.id, taskId:existing?.taskId, masterEventId:master.id });
      return this.recurrenceControlOutcome(delivery.profile, { taskId: existing?.taskId, eventId: active.id });
    }
    const sharedTaskIds = [...new Set([
      master.extendedProperties?.shared?.taskId, master.extendedProperties?.shared?.syncTaskId,
      active?.extendedProperties?.shared?.taskId, active?.extendedProperties?.shared?.syncTaskId,
    ].filter((id): id is string => Boolean(id)))];
    // The Calendar master or exact active instance can repair a missing
    // Todoist project mapping. Read only the task ID carried by that provider
    // object; never infer a replacement from title/date when correlation is
    // absent or disagrees.
    if (!task && sharedTaskIds.length === 1) {
      try {
        const linked = await todoist.getTask(sharedTaskIds[0]);
        if (linked.project_id === profiles[delivery.profile].todoistProjectId) task = linked;
      } catch (error) {
        if (Number((error as { status?: number }).status) !== 404) throw error;
      }
    }
    const needsRecurringCandidateDiscovery = !task && !existing && !sharedTaskIds.length && calendarRecurrence;
    const projectTasks = needsRecurringCandidateDiscovery
      ? await todoist.listTasks(profiles[delivery.profile].todoistProjectId) : [];
    let discoveredTaskCandidate = false;
    if (needsRecurringCandidateDiscovery) {
      const compatible = await discoverCompatibleTodoistRecurringCandidatesForCalendar(master,
        calendarRecurrence, calendarTimeZone, projectTasks, delivery.profile, calendar);
      if (compatible.length > 1) {
        await this.state.audit(delivery.profile, "calendar_provider_pair_ambiguous", {
          masterEventId: master.id, eventId: active?.id || master.id,
          candidateTaskIds: compatible.map(candidate => candidate.task.id).sort(),
          reason: "multiple_exact_compatible_recurring_tasks",
        });
        return "blocked";
      }
      if (compatible.length === 1) {
        task = compatible[0].task;
        active = compatible[0].event;
        discoveredTaskCandidate = true;
        // A Todoist-native series keeps the Todoist task ID as its stable
        // series identity. When both provider links are missing, retained
        // native recurrence metadata on the Calendar master identifies that
        // representation and lets rediscovery reconstruct the same identity.
        const shared = master.extendedProperties?.shared || {};
        if (shared.todoistRecurrence || shared.todoistPhaseBVersion === "1") seriesId = task.id;
      }
    }
    if (!active) {
      const currentInstances = finiteRule ? instances
        : await listBoundedRecurrenceInstances(calendar, master.id, new Date().toISOString());
      active = selectCalendarRecurrenceInstance(currentInstances, undefined, Date.now(), calendarTimeZone);
    }
    if (!active) {
      await this.state.audit(delivery.profile, "calendar_recurrence_no_active_instance", { seriesId, masterEventId: master.id });
      return "blocked";
    }
    const mappedTask = task;
    const finiteBoundaryCandidate = Boolean(finiteWeekly && calendarRecurrence && mappedTask?.due?.is_recurring
      && startsMatch(active, mappedTask)
      && matchesCalendarOwnedFiniteWeeklyCadenceAtOccurrence(mappedTask, active, calendarRecurrence, calendarTimeZone));
    if (mappedTask?.due?.is_recurring && existing?.taskId === mappedTask.id && existing.syncBaseline
      && occurrenceTimingWinner(existing, active, mappedTask) === "todoist"
      && !finiteBoundaryCandidate
      && !instances.some(instance => instance.id !== active.id && instance.status === "confirmed" && startsMatch(instance, mappedTask))) {
      const changes = providerRecurrenceChanges(mappedTask, master, existing.syncBaseline, {
        originalStart: recurrenceOriginalStart(active), activeEffectiveStart: eventEffectiveStart(active),
      });
      if (changes && !changes.todoistChanged && !changes.calendarChanged) {
        await this.state.audit(delivery.profile, "calendar_recurrence_active_todoist_due_preserved", {
          taskId: mappedTask.id, eventId: active.id, masterEventId: master.id,
        });
        onDiagnostic?.("stale", "todoist_due_preserved");
        return "stale";
      }
    }
    const mappedOccurrenceCadenceMatches = (candidate: TodoistTask): boolean => Boolean(calendarRecurrence
      && existing?.taskId === candidate.id && isMappedOccurrence(existing, active) && startsMatch(active, candidate)
      && matchesCalendarOwnedRecurringRuleAtOccurrence(candidate, active, calendarRecurrence, calendarTimeZone));
    const taskMatchesCalendarCadence = Boolean(task && calendarRecurrence
      && (matchesCalendarOwnedRecurringRule(task, calendarRecurrence, calendarTimeZone)
        || mappedOccurrenceCadenceMatches(task)));
    const candidates = recurringTaskIdentityCandidates(active, projectTasks);
    // An exact provider identity must never silently become a different task,
    // even when it belongs to another project/profile or is now a one-off.
    const conflictingIds = [...new Set(candidates.filter((id) => id !== task?.id).concat(sharedTaskIds.filter((id) => id !== task?.id)))];
    // An exact Calendar master link can survive after its Todoist project
    // mapping comment is lost. Unsupported recurrence is not grounds to turn
    // that known pair into a blocking cadence conflict: restore only the
    // provider correlation, leave both schedules untouched, and report the
    // unsupported rule as nonblocking. Candidate text/date matching is never
    // used on this path.
    const activeShared = active.extendedProperties?.shared || {};
    const exactUnsupportedLinkedPair = !calendarRecurrence && !existing && task?.due?.is_recurring
      && task.project_id === profiles[delivery.profile].todoistProjectId
      && !task.is_deleted && !task.is_completed && !task.completed_at
      && (shared.taskId === task.id || shared.syncTaskId === task.id
        || activeShared.taskId === task.id || activeShared.syncTaskId === task.id)
      && sharedTaskIds.includes(task.id)
      && !conflictingIds.length && active.status === "confirmed";
    if (exactUnsupportedLinkedPair && task) {
      const knownSeriesId = shared.syncSeriesId || activeShared.syncSeriesId;
      const seriesIdForRepair = knownSeriesId === task.id || knownSeriesId === (master.iCalUID || master.id)
        ? knownSeriesId
        : shared.todoistPhaseBVersion === "1" || activeShared.todoistPhaseBVersion === "1"
          ? task.id : master.iCalUID || master.id;
      const repairedMapping: Mapping = {
        profile: delivery.profile,
        calendarId: profiles[delivery.profile].calendarId,
        projectId: task.project_id,
        eventId: master.id,
        taskId: task.id,
        seriesId: seriesIdForRepair,
        masterEventId: master.id,
        updatedAt: new Date().toISOString(),
      };
      await this.persistProviderMapping(repairedMapping, todoist);
      await this.state.recordMutation(delivery.profile);
      await this.state.audit(delivery.profile, "calendar_recurrence_todoist_rule_unsupported", {
        seriesId: seriesIdForRepair, masterEventId: master.id, eventId: active.id, taskId: task.id,
        reason: "exact_calendar_task_link_mapping_comment_restored",
        existingMirrorPreserved: true, outcome: "unsupported", nonBlocking: true,
      });
      return "unsupported";
    }
    if (task?.due?.is_recurring && !calendarRecurrence && splitCadenceRecurrence && active
      && !conflictingIds.length && startsMatch(active, task)) {
      const stale = await this.providerMappingByTask(delivery.profile, task.id, todoist);
      if (stale?.masterEventId && stale.masterEventId !== master.id
        && await this.repairStaleWeeklySplit(delivery, stale, master, active, task,
          splitCadenceRecurrence, calendarTimeZone, calendar, todoist)) return "repaired";
    }
    let verifiedFiniteSplitEvidence: VerifiedFiniteSplitContinuationEvidence | undefined;
    const exactCalendarRuleEdit = Boolean(task?.due?.is_recurring && task.due.string && calendarRecurrence
      && existing?.taskId === task.id && existing.masterEventId === master.id
      && (existing.seriesId === seriesId
        || existing.seriesId === task.id)
      && !conflictingIds.length
      && !taskMatchesCalendarCadence);
    if (exactCalendarRuleEdit && task) {
      const providerMapping = await this.providerMappingByTask(delivery.profile, task.id, todoist);
      const linkVerified = providerMapping?.profile === delivery.profile
        && providerMapping.projectId === profiles[delivery.profile].todoistProjectId
        && providerMapping.calendarId === profiles[delivery.profile].calendarId
        && providerMapping.taskId === task.id
        && (providerMapping.seriesId === seriesId
          || isTodoistNativeSeries(providerMapping) && providerMapping.seriesId === task.id)
        && providerMapping.masterEventId === master.id
        && providerMapping.eventId === existing?.eventId;
      if (!linkVerified) {
        await this.state.audit(delivery.profile, "calendar_recurrence_rule_edit_identity_unverified", {
          seriesId, masterEventId: master.id, eventId: active.id, taskId: task.id,
        });
        return "blocked";
      }
      const baseline = providerMapping?.syncBaseline;
      const observed = providerSyncBaseline(task, active, master);
      const occurrenceIdentity = { originalStart: recurrenceOriginalStart(active),
        activeEffectiveStart: eventEffectiveStart(active) };
      const recurrenceChanges = providerRecurrenceChanges(task, master, baseline, occurrenceIdentity);
      const calendarWinsConcurrentRuleEdit = Boolean(recurrenceChanges?.todoistChanged
        && recurrenceChanges.calendarChanged
        && recurrenceEditWinner(task.updated_at, master.updated) === "calendar");
      const finiteBoundaryCandidate = Boolean(finiteWeekly && calendarRecurrence && startsMatch(active, task)
        && matchesCalendarOwnedFiniteWeeklyCadenceAtOccurrence(task, active, calendarRecurrence, calendarTimeZone));
      // Recurrence authority is a field-level comparison: Todoist must still
      // match the shared baseline while Calendar alone changed. Due alignment
      // only relaxes the separate due-anchor check for the active occurrence.
      const finiteBoundaryOnlySplit = Boolean(finiteBoundaryCandidate
        && (verifiedFiniteSplitEvidence = await this.verifiedFiniteSplitContinuationAuthority(delivery, providerMapping,
          task, master, active, calendarRecurrence!, instances, calendarTimeZone!, calendar, todoist)));
      const authority = finiteBoundaryOnlySplit ? "repair"
        : calendarRecurrenceRepairAuthority(providerMapping, task, master);
      if (!baseline?.todoist.recurrence || !recurrenceChanges
        || authority !== "repair" && !calendarWinsConcurrentRuleEdit
        || !startsMatch(active, task) && (!baseline.todoist.due
          || observed.todoist.due !== baseline.todoist.due)) {
        if (finiteBoundaryCandidate && !finiteBoundaryOnlySplit && providerMapping?.seriesId === task.id
          && recurrenceChanges && !recurrenceChanges.todoistChanged && !recurrenceChanges.calendarChanged) {
          await this.state.audit(delivery.profile, "todoist_recurrence_finite_boundary_not_mirrored", {
            taskId: task.id, masterEventId: master.id, existingMirrorPreserved: true,
            outcome: "unsupported", nonBlocking: true,
          });
          return "unsupported";
        }
        await this.state.audit(delivery.profile, "calendar_snapshot_recurring_identity_conflict", {
          seriesId, masterEventId: master.id, eventId: active.id, candidateTaskIds: [task.id],
          reason: recurrenceChanges?.todoistChanged ? "todoist_recurrence_changed_since_verified_baseline"
            : "calendar_recurrence_authority_ambiguous",
        });
        return "blocked";
      }
      if (!modeAllowsMutations(delivery, await this.state.mutationAllowed(delivery.profile))) {
        await this.state.audit(delivery.profile, "calendar_recurrence_rule_edit_suppressed", {
          seriesId, masterEventId: master.id, taskId: task.id, mode: delivery.mode,
        });
        return "blocked";
      }
      const priorTask = task;
      const splitPredecessorId = finiteBoundaryOnlySplit
        ? verifiedFiniteSplitEvidence?.predecessor.id : undefined;
      const [liveTask, liveMaster, liveActive, livePredecessorBeforeWrite, liveSplitMapping] = await Promise.all([
        todoist.getTask(task.id), calendar.getEvent(master.id), calendar.getEvent(active.id),
        splitPredecessorId ? calendar.getEvent(splitPredecessorId) : Promise.resolve(undefined),
        verifiedFiniteSplitEvidence ? this.providerMappingByTask(delivery.profile, task.id, todoist) : Promise.resolve(undefined),
      ]);
      const liveChanges = providerRecurrenceChanges(liveTask, master, baseline, occurrenceIdentity);
      if (liveTask.updated_at !== priorTask.updated_at
        || liveMaster.etag !== master.etag || liveMaster.updated !== master.updated
        || liveMaster.id !== master.id || liveMaster.status !== master.status
        || JSON.stringify(liveMaster.recurrence) !== JSON.stringify(master.recurrence)
        || JSON.stringify(liveMaster.start) !== JSON.stringify(master.start)
        || finiteBoundaryOnlySplit && (liveActive.etag !== active.etag || liveActive.status !== "confirmed"
          || liveActive.recurringEventId !== master.id
          || !livePredecessorBeforeWrite || livePredecessorBeforeWrite.id !== splitPredecessorId
          || livePredecessorBeforeWrite.status !== "confirmed"
          || livePredecessorBeforeWrite.etag !== verifiedFiniteSplitEvidence?.predecessor.etag
          || !verifiedFiniteSplitEvidence
          || !sameCalendarDeltaTaskEvidence(verifiedFiniteSplitEvidence.task, liveTask)
          || liveMaster.etag !== verifiedFiniteSplitEvidence.master.etag
          || liveActive.etag !== verifiedFiniteSplitEvidence.occurrence.etag
          || liveSplitMapping?.projectCommentId !== verifiedFiniteSplitEvidence.mapping.projectCommentId
          || liveSplitMapping?.mappingRevision !== verifiedFiniteSplitEvidence.mapping.mappingRevision
          || liveSplitMapping?.updatedAt !== verifiedFiniteSplitEvidence.mapping.updatedAt
          || liveSplitMapping?.profile !== verifiedFiniteSplitEvidence.mapping.profile
          || liveSplitMapping?.projectId !== verifiedFiniteSplitEvidence.mapping.projectId
          || liveSplitMapping?.calendarId !== verifiedFiniteSplitEvidence.mapping.calendarId
          || liveSplitMapping?.taskId !== verifiedFiniteSplitEvidence.mapping.taskId
          || liveSplitMapping?.eventId !== verifiedFiniteSplitEvidence.mapping.eventId
          || liveSplitMapping?.masterEventId !== verifiedFiniteSplitEvidence.mapping.masterEventId
          || liveSplitMapping?.seriesId !== verifiedFiniteSplitEvidence.mapping.seriesId
          || JSON.stringify(liveSplitMapping?.syncBaseline) !== JSON.stringify(verifiedFiniteSplitEvidence.mapping.syncBaseline))
        || normalizedText(liveMaster.summary) !== normalizedText(master.summary)
        || normalizedDescription(liveMaster.description) !== normalizedDescription(master.description)
        || !sameCalendarDeltaTaskEvidence(priorTask, liveTask)
        || providerSyncBaseline(liveTask, active, master).todoist.due !== observed.todoist.due
        || !liveChanges || liveChanges.todoistChanged && !calendarWinsConcurrentRuleEdit) {
        await this.state.audit(delivery.profile, "calendar_snapshot_recurring_identity_conflict", {
          seriesId, masterEventId: master.id, eventId: active.id, candidateTaskIds: [task.id],
          reason: "todoist_recurrence_changed_before_guarded_repair",
        });
        return "blocked";
      }
      const recurrencePayload = calendarOwnedRecurringTaskPayload(active, calendarRecurrence!, calendarTimeZone,
        finiteBoundaryOnlySplit);
      // A finite boundary-only repair must not advance the outstanding due.
      // Keep its exact due fields while changing only the recurrence text.
      const preserveDueProgress = finiteWeekly
        && matchesCalendarOwnedFiniteWeeklyCadenceAtOccurrence(priorTask, active, calendarRecurrence!, calendarTimeZone);
      if (preserveDueProgress) {
        const { date: _payloadDate, datetime: _payloadDatetime, timezone: _payloadTimezone, ...ruleDue } = recurrencePayload.due || {};
        recurrencePayload.due = {
          ...ruleDue,
          ...(priorTask.due?.date ? { date: priorTask.due.date } : {}),
          ...(priorTask.due?.datetime ? { datetime: priorTask.due.datetime } : {}),
          ...(priorTask.due?.timezone ? { timezone: priorTask.due.timezone } : {}),
        };
      }
      const dueProgress = (value: TodoistTask) => JSON.stringify({
        date: value.due?.date, datetime: value.due?.datetime, timezone: value.due?.timezone,
      });
      const priorDueProgress = dueProgress(priorTask);
      const updated = await todoist.upsertTask(recurrencePayload, task.id);
      await this.state.recordMutation(delivery.profile);
      providerChanged = true;
      if (updated.id !== task.id
        || !matchesCalendarOwnedRecurringRule(updated, calendarRecurrence!, calendarTimeZone)
        || preserveDueProgress && dueProgress(updated) !== priorDueProgress) {
        if (!finiteBoundaryOnlySplit) {
          await todoist.upsertTask(priorTask, priorTask.id);
          await this.state.recordMutation(delivery.profile);
        }
        await this.state.audit(delivery.profile, "calendar_recurrence_rule_edit_readback_mismatch", {
          seriesId, masterEventId: master.id, eventId: active.id, taskId: task.id,
          reason: "provider_readback_did_not_prove_due_and_finite_boundary",
        });
        return "blocked";
      }
      task = updated;
      if (finiteBoundaryOnlySplit) {
        const predecessorId = master.extendedProperties?.shared?.syncHistoryMasterId;
        if (!predecessorId || await this.state.syncBlocked(delivery.profile,
          { taskId: task.id, eventId: predecessorId })
          || await this.state.syncBlocked(delivery.profile, { taskId: task.id, eventId: master.id })
          || await this.state.syncBlocked(delivery.profile, { taskId: task.id, eventId: active.id })
          || !modeAllowsMutations(delivery, await this.state.mutationAllowed(delivery.profile))) return "blocked";
        const [verifiedTask, verifiedMaster, verifiedActive, verifiedPredecessor, verifiedMapping] = await Promise.all([
          todoist.getTask(task.id), calendar.getEvent(master.id), calendar.getEvent(active.id),
          calendar.getEvent(predecessorId), this.providerMappingByTask(delivery.profile, task.id, todoist),
        ]);
        if (!sameCalendarDeltaTaskEvidence(updated, verifiedTask)
          || verifiedTask.id !== providerMapping.taskId || verifiedTask.project_id !== profiles[delivery.profile].todoistProjectId
          || verifiedTask.is_deleted || verifiedTask.is_completed || verifiedTask.completed_at
          || !calendarOwnedRecurringTaskReadback(verifiedTask, verifiedActive, calendarRecurrence!, calendarTimeZone).matches
          || dueProgress(verifiedTask) !== priorDueProgress
          || verifiedMaster.id !== master.id || verifiedMaster.etag !== master.etag
          || JSON.stringify(verifiedMaster.recurrence) !== JSON.stringify(master.recurrence)
          || verifiedActive.id !== active.id || verifiedActive.etag !== active.etag
          || verifiedActive.status !== "confirmed" || verifiedActive.recurringEventId !== master.id
          || recurrenceOriginalStart(verifiedActive) !== recurrenceOriginalStart(active)
          || eventEffectiveStart(verifiedActive) !== eventEffectiveStart(active)
          || verifiedPredecessor.id !== predecessorId
          || verifiedPredecessor.etag !== livePredecessorBeforeWrite?.etag
          || verifiedMapping?.projectCommentId !== providerMapping.projectCommentId
          || verifiedMapping?.mappingRevision !== providerMapping.mappingRevision
          || verifiedMapping?.updatedAt !== providerMapping.updatedAt) {
          await this.state.audit(delivery.profile, "calendar_recurrence_rule_edit_readback_mismatch", {
            seriesId, masterEventId: master.id, eventId: active.id, taskId: task.id,
            reason: "live_provider_state_changed_before_baseline_commit",
          });
          return "blocked";
        }
        const committed = await this.persistProviderMapping({
          ...verifiedMapping,
          syncedDue: eventEffectiveStart(verifiedActive),
          syncBaseline: providerSyncBaseline(verifiedTask, verifiedActive, verifiedMaster),
          updatedAt: new Date().toISOString(),
        }, todoist, undefined, verifiedMapping, verifiedActive);
        if (committed.projectCommentId !== providerMapping.projectCommentId
          || committed.taskId !== task.id || committed.masterEventId !== master.id
          || committed.seriesId !== task.id) return "blocked";
        await this.state.recordMutation(delivery.profile);
        task = verifiedTask;
      }
      await this.state.audit(delivery.profile, "calendar_recurrence_rule_updated_todoist", {
        seriesId, masterEventId: master.id, eventId: active.id, taskId: task.id,
      });
    }
    if (task?.due?.is_recurring && !calendarRecurrence && existing?.taskId === task.id
      && existing.masterEventId === master.id && !conflictingIds.length) {
      const providerMapping = await this.providerMappingByTask(delivery.profile, task.id, todoist);
      const exactMapping = providerMapping?.profile === delivery.profile
        && providerMapping.projectId === profiles[delivery.profile].todoistProjectId
        && providerMapping.taskId === task.id
        && providerMapping.eventId === existing.eventId
        && providerMapping.masterEventId === master.id
        && (providerMapping.seriesId === seriesId || providerMapping.seriesId === task.id);
      const nextOriginalStart = recurrenceOriginalStart(active);
      const nextEffectiveStart = eventEffectiveStart(active);
      const activeOccurrenceMatches = active.status === "confirmed" && active.recurringEventId === master.id
        && Boolean(nextOriginalStart && nextEffectiveStart) && startsMatch(active, task);
      if (exactMapping && activeOccurrenceMatches) {
        // Unsupported recurrence projection must leave the rule alone, while
        // an exact Todoist-native pair can still reconcile ordinary metadata.
        if (isTodoistNativeSeries(providerMapping)) {
          const metadata = await this.reconcileCalendarOwnedMetadata(
            delivery, providerMapping, master, task, calendar, todoist, active,
          );
          if (metadata.blocked) return "blocked";
          task = metadata.task;
          providerChanged ||= metadata.changed;
        }
        await this.state.audit(delivery.profile, "calendar_recurrence_todoist_rule_unsupported", {
          seriesId, masterEventId: master.id, eventId: active.id, taskId: task.id,
          reason: "existing_calendar_rule_outside_supported_subset",
          existingMirrorPreserved: true, outcome: "unsupported", nonBlocking: true,
        });
        return "unsupported";
      }
    }
    // A provider-confirmed split can leave a unique stale project comment.
    // Route only this exact linked task through the existing uniqueness,
    // history, current-due, ETag and revision proof before the generic cadence
    // mismatch guard. Every unproven mismatch still reaches that guard below.
    if (!existing && task?.due?.is_recurring && calendarRecurrence) {
      const stale = await this.providerMappingByTask(delivery.profile, task.id, todoist);
      if (stale?.masterEventId && stale.masterEventId !== master.id) {
        // The generic selector starts at the successor's first Calendar
        // occurrence. A stale predecessor mapping cannot identify the
        // outstanding successor occurrence, so use only the unique confirmed
        // occurrence matching Todoist's exact current due for repair proof.
        const dueOccurrences = instances.filter(instance => instance.status === "confirmed"
          && instance.recurringEventId === master.id && startsMatch(instance, task!));
        const repairRecurrence = splitCadenceRecurrence || calendarRecurrence;
        if (dueOccurrences.length === 1 && repairRecurrence) {
          const dueOccurrence = await calendar.getEvent(dueOccurrences[0].id);
          if (dueOccurrence.etag === dueOccurrences[0].etag
            && await this.repairStaleWeeklySplit(delivery, stale, master, dueOccurrence, task,
              repairRecurrence, calendarTimeZone, calendar, todoist)) return "repaired";
        }
        await this.state.audit(delivery.profile, "calendar_snapshot_recurring_identity_conflict", {
          seriesId, masterEventId: master.id, eventId: active.id, candidateTaskIds: [task.id],
          reason: "durable_mapping_missing_or_changed",
        });
        return "blocked";
      }
    }
    // Native due advancement is an ordinary provider state change. Validate
    // the recurrence rule independently so the stable series pair remains valid.
    const mappedRecurringMatches = Boolean(calendarRecurrence && task
      && (task.id === existing?.taskId || sharedTaskIds.includes(task.id) || discoveredTaskCandidate)
      && (matchesCalendarOwnedRecurringRule(task, calendarRecurrence, calendarTimeZone) || mappedOccurrenceCadenceMatches(task)));
    if ((task?.due?.is_recurring && !mappedRecurringMatches) || conflictingIds.length) {
      await this.state.audit(delivery.profile, "calendar_snapshot_recurring_identity_conflict", {
        seriesId, masterEventId: master.id, eventId: active.id,
        candidateTaskIds: [...new Set([...conflictingIds, ...(task?.due?.is_recurring ? [task.id] : [])])].sort(),
      });
      return "blocked";
    }
    if (task?.due?.is_recurring && !calendarRecurrence) {
      await this.state.audit(delivery.profile, "calendar_recurrence_todoist_rule_unsupported", {
        seriesId, masterEventId: master.id, taskId: task.id, reason: "existing_native_recurrence_cannot_be_safely_flattened",
      });
      return "unsupported";
    }
    // Keep any existing mirror intact while the rule is unsupported. Never
    // project an unsupported series as a one-off, even when its old mapped
    // task is missing: that would silently flatten recurrence and create a
    // false mirror that cannot be advanced correctly.
    if (!calendarRecurrence) return "unsupported";
    if (await this.state.syncBlocked(delivery.profile, { eventId:master.id, taskId:task?.id }, !existing)) {
      await this.state.audit(delivery.profile, "calendar_event_sync_control_blocked", { eventId:master.id, taskId:task?.id });
      return this.recurrenceControlOutcome(delivery.profile, { taskId: task?.id, eventId: master.id });
    }
    if (discoveredTaskCandidate && task && calendarRecurrence) {
      const [liveTask, liveMaster, liveActive] = await Promise.all([
        todoist.getTask(task.id), calendar.getEvent(master.id), calendar.getEvent(active.id),
      ]);
      const liveRecurrence = liveMaster.status === "confirmed" && liveMaster.id === master.id
        && liveMaster.recurrence?.length && !liveMaster.recurringEventId
        ? await verifiedCalendarOwnedRecurrence(liveMaster, instances, calendarTimeZone!,
          calendar.listExplicitSeriesExceptions?.bind(calendar))
        : undefined;
      const liveSharedIds = [...new Set([
        liveMaster.extendedProperties?.shared?.taskId, liveMaster.extendedProperties?.shared?.syncTaskId,
        liveActive.extendedProperties?.shared?.taskId, liveActive.extendedProperties?.shared?.syncTaskId,
      ].filter((id): id is string => Boolean(id)))];
      const refreshedCandidates = liveRecurrence
        ? await discoverCompatibleTodoistRecurringCandidatesForCalendar(liveMaster, liveRecurrence,
          calendarTimeZone, [liveTask], delivery.profile, calendar)
        : [];
      const stillCompatible = liveRecurrence?.rule === calendarRecurrence.rule
        && liveActive.status === "confirmed" && liveActive.recurringEventId === master.id
        && recurrenceOriginalStart(liveActive) === recurrenceOriginalStart(active)
        && refreshedCandidates.length === 1 && refreshedCandidates[0].event.id === liveActive.id
        && (liveSharedIds.length === 0 || liveSharedIds.length === 1 && liveSharedIds[0] === liveTask.id);
      const racedOwner = await this.providerMappingByTaskAnyProfile(liveTask.id);
      if (!stillCompatible || racedOwner) {
        await this.state.audit(delivery.profile, "calendar_provider_pair_candidate_changed", {
          masterEventId: master.id, eventId: active.id, taskId: task.id,
          reason: racedOwner ? "todoist_task_acquired_provider_link" : "provider_candidate_changed",
        });
        return "blocked";
      }
      const mapping: Mapping = {
        profile: delivery.profile, eventId: liveActive.id, taskId: liveTask.id,
        projectId: profiles[delivery.profile].todoistProjectId,
        seriesId, masterEventId: liveMaster.id, activeInstanceId: liveActive.id,
        originalStart: recurrenceOriginalStart(liveActive),
        activeEffectiveStart: eventEffectiveStart(liveActive),
        updatedAt: new Date().toISOString(),
      };
      await this.persistProviderMapping(mapping, todoist);
      const [verifiedMaster, verifiedMapping] = await Promise.all([
        calendar.getEvent(liveMaster.id), this.providerMappingByTask(delivery.profile, liveTask.id, todoist),
      ]);
      const verifiedShared = verifiedMaster.extendedProperties?.shared;
      if (verifiedShared?.taskId !== liveTask.id || verifiedShared?.syncTaskId !== liveTask.id
        || verifiedShared?.syncProfile !== delivery.profile
        || verifiedShared?.syncCalendarId !== profiles[delivery.profile].calendarId
        || verifiedShared?.syncMasterEventId !== liveMaster.id
        || verifiedMapping?.eventId !== liveMaster.id || verifiedMapping.masterEventId !== liveMaster.id
        || verifiedMapping.taskId !== liveTask.id) {
        throw new Error("Recovered Calendar series did not verify both provider-native links");
      }
      await this.state.audit(delivery.profile, "calendar_provider_pair_recovered_by_unique_match", {
        masterEventId: liveMaster.id, eventId: liveActive.id, taskId: liveTask.id,
        tieBreak: "unique_exact_compatible_recurring_task",
      });
      return "repaired";
    }
    const phaseBShared = master.extendedProperties?.shared || {};
    const phaseBNativeIdentity = Boolean(task?.due?.is_recurring
      && task.project_id === profiles[delivery.profile].todoistProjectId
      && (phaseBShared.todoistPhaseBVersion === "1"
        && (phaseBShared.taskId === task.id
          || existing?.taskId === task.id && existing.masterEventId === master.id && isTodoistNativeSeries(existing))
        || phaseBShared.taskId === task.id && phaseBShared.syncSeriesId === task.id
          && isTodoistNativeSeries(existing)));
    if (phaseBNativeIdentity) {
      const phaseBOutcome = await this.preserveTodoistPhaseBNativeMaster(delivery, task!, master, existing, todoist,
        Boolean(verifiedFiniteSplitEvidence));
      if (phaseBOutcome !== "not_phase_b") return phaseBOutcome;
    }
    if (task?.due?.is_recurring && calendarRecurrence) {
      const mapped = await this.providerMappingByTask(delivery.profile, task.id, todoist);
      const mappingSeriesMatches = mapped?.seriesId === seriesId
        || isTodoistNativeSeries(mapped) && mapped.seriesId === task.id;
      if ((!mapped && !sharedTaskIds.includes(task.id) && !discoveredTaskCandidate)
        || mapped && (mapped.masterEventId !== master.id || !mappingSeriesMatches
          || mapped.eventId !== existing?.eventId)) {
        await this.state.audit(delivery.profile, "calendar_snapshot_recurring_identity_conflict", {
          seriesId, masterEventId: master.id, eventId: active.id, candidateTaskIds: [task.id],
          reason: "durable_mapping_missing_or_changed",
        });
        return "blocked";
      }
      if (!mapped) {
        // The shared Calendar task ID is the surviving exact provider
        // correlation. The common write/readback below recreates the project
        // mapping without manufacturing an alternate task.
      } else {
        const metadata = await this.reconcileCalendarOwnedMetadata(delivery, mapped, master, task, calendar, todoist, active);
        if (metadata.blocked) return "blocked";
        task = metadata.task;
        providerChanged ||= metadata.changed;
      }
    }
    if (task && existing?.taskId === task.id && existing?.masterEventId === master.id
      && startsMatch(active, task)
      && (calendarRecurrence ? matchesCalendarOwnedRecurringTask(task, active, calendarRecurrence, calendarTimeZone)
        && normalizedText(active.summary) === normalizedText(task.content)
        && normalizedDescription(active.description) === normalizedDescription(task.description)
        : hasCanonicalState(active, task))) {
      await this.state.audit(delivery.profile, "calendar_recurrence_noop_active_instance", {
        seriesId, masterEventId: master.id, eventId: active.id, taskId: task.id,
      });
      return providerChanged ? "repaired" : "converged";
    }
    if (await this.calendarMutationBlockedByCompletion(delivery, active.id)) return "blocked";
    if (task?.due?.is_recurring && existing?.taskId === task.id && isMappedOccurrence(existing, active)) {
      if (existing.syncBaseline && occurrenceTimingWinner(existing, active, task) === "todoist") {
        await this.state.audit(delivery.profile, "calendar_recurrence_active_todoist_due_preserved", {
          taskId: task.id, eventId: active.id, masterEventId: master.id,
        });
        return "blocked";
      }
      await verifyCalendarDeltaTaskUnchanged(todoist, task);
    }
    const conversionPayload = calendarOwnedRecurringTaskPayload(active, calendarRecurrence, calendarTimeZone);
    let writeResponse: TodoistTask;
    try {
      writeResponse = task?.due?.is_recurring && calendarRecurrence
        && matchesCalendarOwnedRecurringRuleAtOccurrence(task, active, calendarRecurrence, calendarTimeZone)
        ? await todoist.updateRecurringOccurrence(task, toTodoistTask(active))
        : await todoist.upsertTask(conversionPayload, task?.id, calendarReplaySourceIds(active, master.id));
    } catch (error) {
      await this.state.audit(delivery.profile, "calendar_recurrence_todoist_write_failed", {
        seriesId, masterEventId: master.id, eventId: active.id, taskId: task?.id,
        attemptedDueString: conversionPayload.due?.string,
        providerStatus: Number((error as { status?: number }).status) || undefined,
      });
      throw error;
    }
    let nextTask: TodoistTask;
    try { nextTask = await todoist.getTask(writeResponse.id); }
    catch (error) {
      await this.state.audit(delivery.profile, "calendar_recurrence_todoist_readback_unavailable", {
        seriesId, masterEventId: master.id, eventId: active.id, taskId: writeResponse.id,
        attemptedDueString: conversionPayload.due?.string,
        providerStatus: Number((error as { status?: number }).status) || undefined,
      });
      throw new SafeProviderReplayError(`Todoist recurrence readback needs retry for ${writeResponse.id}`, { cause: error });
    }
    const responseReadback = calendarOwnedRecurringTaskReadback(writeResponse, active, calendarRecurrence, calendarTimeZone);
    const readback = calendarOwnedRecurringTaskReadback(nextTask, active, calendarRecurrence, calendarTimeZone);
    if (!readback.matches) {
      if (!task) {
        await todoist.deleteTask(nextTask.id).catch((error: unknown) => {
          if (Number((error as { status?: number }).status) !== 404) throw error;
        });
      } else {
        // Restore the prior Todoist payload, including its original native
        // due string, instead of flattening a failed recurring update.
        await todoist.upsertTask(task, task.id);
      }
      await this.state.audit(delivery.profile, "calendar_recurrence_todoist_readback_mismatch", {
        seriesId, masterEventId: master.id, eventId: active.id, taskId: nextTask.id,
        attemptedDueString: conversionPayload.due?.string,
        taskIdPreserved: nextTask.id === task?.id,
        writeResponse: responseReadback.observed,
        expected: readback.expected,
        observed: readback.observed,
      });
      return "blocked";
    }
    const mapping: Mapping = {
      profile: delivery.profile,
      eventId: active.id,
      taskId: nextTask.id,
      seriesId,
      masterEventId: master.id,
      activeInstanceId: active.id,
      originalStart: recurrenceOriginalStart(active),
      activeEffectiveStart: eventEffectiveStart(active),
      syncedTitle: normalizedText(active.summary),
      syncedDescription: normalizedDescription(active.description),
      updatedAt: new Date().toISOString(),
    };
    await this.persistProviderMapping(mapping, todoist, undefined, existing);
    await this.state.recordMutation(delivery.profile);
    await this.state.audit(delivery.profile, task ? "calendar_recurrence_updated_task" : "calendar_recurrence_created_task", { seriesId, eventId: active.id, taskId: nextTask.id });
    return "repaired";
  }

  private async deleteCompletedCalendarHistory(
    profile: Profile,
    taskId: string,
    calendar: GoogleCalendar,
    coveredByDeletedEventId?: string,
  ): Promise<number> {
    const completed = await this.listCompletedProjections(profile, taskId);
    let removed = 0;
    for (const projection of completed) {
      const covered = Boolean(coveredByDeletedEventId && (
        projection.eventId === coveredByDeletedEventId
        || projection.masterEventId === coveredByDeletedEventId
      ));
      if (!covered) {
        await calendar.deleteEvent(projection.eventId).catch((error: unknown) => {
          if (![404, 410].includes(Number((error as { status?: number }).status))) throw error;
        });
        await this.state.recordMutation(profile);
      }
      await this.deleteCompletedProjection(projection);
      removed += 1;
    }
    return removed;
  }

  /** Preserve an already committed #389 master through Todoist echoes and
   * Calendar reconciliation. Unsupported recurrence text never falls through
   * to the rolling writer, which would flatten the verified series. */
  private async preserveTodoistPhaseBNativeMaster(
    delivery: Delivery,
    task: TodoistTask,
    observedMaster: CalendarEvent,
    mapping: Mapping | undefined,
    todoist: Todoist,
    verifiedSplitContinuation = false,
  ): Promise<"not_phase_b" | "converged" | "repaired" | "unsupported" | "blocked"> {
    const observedShared = observedMaster.extendedProperties?.shared;
    const hasSplitMetadata = Boolean(observedShared?.syncSplitVersion || observedShared?.syncHistoryMasterId
      || observedShared?.syncHistoryCutoff || observedShared?.syncHistorySuccessorId);
    // A task-ID series can leave the generic Todoist-native classifier only
    // after applyCalendarSeries has proved the reciprocal split, inventory,
    // baseline and provider versions. Split-shaped metadata alone is not proof.
    if (hasSplitMetadata) {
      const verifiedIdentity = verifiedSplitContinuation && observedShared?.syncSplitVersion === "1"
        && Boolean(observedShared.syncHistoryMasterId)
        && mapping?.profile === delivery.profile && mapping.projectId === profiles[delivery.profile].todoistProjectId
        && mapping.calendarId === profiles[delivery.profile].calendarId && mapping.taskId === task.id
        && mapping.seriesId === task.id && mapping.eventId === observedMaster.id
        && mapping.masterEventId === observedMaster.id;
      if (verifiedIdentity) return "not_phase_b";
      await this.state.audit(delivery.profile, "todoist_phase_b_native_identity_conflict", {
        taskId: task.id, eventId: observedMaster.id, reason: "split_lineage_not_verified",
      });
      return "blocked";
    }
    const exactSeriesMapping = Boolean(isTodoistNativeSeries(mapping)
      && mapping.masterEventId === observedMaster.id
      && observedShared?.taskId === task.id && observedShared.syncSeriesId === task.id);
    if (observedShared?.todoistPhaseBVersion !== "1" && !exactSeriesMapping) return "not_phase_b";
    const { calendar } = await this.clients(delivery.profile);
    let master: CalendarEvent;
    try { master = await calendar.getEvent(observedMaster.id); }
    catch (error) {
      if (![404, 410].includes(Number((error as { status?: number }).status))) throw error;
      await this.state.audit(delivery.profile, "todoist_phase_b_native_write_retryable", {
        taskId: task.id, eventId: observedMaster.id, reason: "master_readback_missing",
      });
      throw new SafeProviderReplayError(`Calendar master readback is temporarily missing for Todoist task ${task.id}`, {
        cause: error,
      });
    }
    const shared = master.extendedProperties?.shared;
    if (!master.etag || master.status !== "confirmed" || !master.start?.date
      || master.recurrence?.length !== 1 || !task.due?.is_recurring
      || !shared?.todoistRecurrence
      || shared.todoistPhaseBVersion !== "1" && !exactSeriesMapping
      || shared.taskId !== task.id) {
      await this.state.audit(delivery.profile, "todoist_recurrence_unsupported_rule", {
        taskId: task.id, eventId: master.id, reason: "master_or_current_recurrence_unverified",
        existingMirrorPreserved: true, outcome: "source_left_unchanged", nonBlocking: true,
      });
      return "unsupported";
    }
    const [calendarTimeZone, todoistTimeZone] = await Promise.all([
      calendar.getTimeZone(), todoist.getTimeZone(),
    ]);
    const candidate = todoistPhaseBCandidate(task, {
      start: master.start.date, source: "verified_original_schedule", timeZone: calendarTimeZone,
    });
    if (calendarTimeZone !== todoistTimeZone || candidate.candidateRrule !== master.recurrence[0]
      || shared.todoistAnchorStart !== master.start.date) {
      await this.state.audit(delivery.profile, "todoist_recurrence_unsupported_rule", {
        taskId: task.id, eventId: master.id, reason: "current_due_or_rule_drift",
        existingMirrorPreserved: true, outcome: "source_left_unchanged", nonBlocking: true,
      });
      return "unsupported";
    }
    const due = task.due.date || "";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(due)) {
      await this.state.audit(delivery.profile, "todoist_recurrence_unsupported_rule", {
        taskId: task.id, eventId: master.id, reason: "all_day_due_unverified",
        existingMirrorPreserved: true, outcome: "source_left_unchanged", nonBlocking: true,
      });
      return "unsupported";
    }
    const instances = await calendar.listInstancesInWindow(master.id,
      `${due}T00:00:00Z`, `${addDays(due, 3)}T00:00:00Z`);
    const active = selectTodoistCurrentInstance(instances, task);
    if (!active || active.status === "cancelled" || !startsMatch(active, task)) {
      await this.state.audit(delivery.profile, "todoist_phase_b_native_write_retryable", {
        taskId: task.id, eventId: master.id, reason: "active_provider_instance_unresolved",
      });
      throw new SafeProviderReplayError(`Calendar has not exposed the active instance for Todoist task ${task.id}`);
    }
    const base = mapping || { profile: delivery.profile, eventId: master.id, taskId: task.id,
      projectId: task.project_id || profiles[delivery.profile].todoistProjectId,
      seriesId: task.id, masterEventId: master.id, updatedAt: new Date().toISOString() };
    const nextMapping = { ...todoistOwnedMapping({ ...base,
      projectId: task.project_id || base.projectId || profiles[delivery.profile].todoistProjectId,
    }, master.id, task.id, active), todoistPhaseBVersion: 1 as const };
    let metadataChanged = false;
    try {
      const metadata = await this.reconcileCalendarOwnedMetadata(
        delivery, nextMapping, master, task, calendar, todoist, active, true,
      );
      if (metadata.blocked) return "blocked";
      task = metadata.task;
      metadataChanged = metadata.changed;
    } catch (error) {
      throw new SafeProviderReplayError(
        `Calendar and Todoist mapping readback needs retry for task ${task.id}`,
        { cause: error },
      );
    }
    await this.state.audit(delivery.profile, "todoist_phase_b_existing_series_preserved", {
      taskId: task.id, eventId: master.id, activeInstanceId: active.id,
    });
    return metadataChanged ? "repaired" : "converged";
  }

  /** Apply a narrowly supported recurrence edit as a Calendar-owned
   * future-only split. The historical master is capped in place and the new
   * master keeps Calendar ownership; unsupported schedules remain intact and
   * produce a non-blocking diagnostic. */
  private async applyCalendarOwnedFutureRecurrenceEdit(
    delivery: Delivery,
    task: TodoistTask,
    oldTask: TodoistTask,
    mapping: Mapping,
    master: CalendarEvent,
    calendar: GoogleCalendar,
    todoist: Todoist,
  ): Promise<boolean> {
    const profile = delivery.profile;
    const decline = async (reason: string): Promise<true> => {
      await this.state.audit(profile, "todoist_recurrence_unsupported_rule", {
        taskId: task.id, eventId: mapping.activeInstanceId || mapping.eventId,
        masterEventId: master.id, reason, nonBlocking: true,
        existingMirrorPreserved: true, outcome: "source_left_unchanged",
      });
      return true;
    };
    const unsupported = async (reason: string): Promise<true> => {
      await this.state.audit(profile, "todoist_recurrence_unsupported_rule", {
        taskId: task.id, eventId: mapping.activeInstanceId || mapping.eventId,
        masterEventId: master.id, reason, nonBlocking: true,
        existingMirrorPreserved: true, outcome: "source_left_unchanged",
      });
      return true;
    };
    if (delivery.kind !== "todoist" || !task.id || !oldTask.due?.is_recurring
      || !task.due?.is_recurring || !task.updated_at || !mapping.syncBaseline
      || oldTask.due?.timezone !== task.due?.timezone
      || !/\bitem_updated\b/.test(String((JSON.parse(delivery.body) as TodoistWebhookPayload)
        .event_data_extra?.update_intent || ""))) return decline("explicit_edit_evidence_incomplete");

    const anchor = master.start?.dateTime || master.start?.date;
    const allDay = Boolean(master.start?.date && !master.start.dateTime);
    const taskDue = taskDateTime(task) || task.due?.date;
    const oldTaskDue = taskDateTime(oldTask) || oldTask.due?.date;
    const seriesId = master.iCalUID || master.id;
    const shared = master.extendedProperties?.shared || {};
    const archived = shared.syncHistoryOnly === "true";
    if (!anchor || (allDay ? !master.end?.date || Boolean(master.end.dateTime)
      : !master.start?.timeZone || !master.end?.dateTime || !task.due?.timezone
        || !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(anchor) || !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(taskDue || "")
        || task.due.timezone !== master.start.timeZone)
      || !taskDue || !oldTaskDue || allDay !== Boolean(task.due?.date && !taskDateTime(task))
      || allDay !== Boolean(oldTask.due?.date && !taskDateTime(oldTask))
      || mapping.profile !== profile || mapping.taskId !== task.id
      || mapping.projectId !== profiles[profile].todoistProjectId
      || mapping.masterEventId !== master.id || mapping.seriesId !== seriesId
      || mapping.eventId !== master.id
      || (!archived && (!mapping.activeInstanceId || !mapping.originalStart || !mapping.activeEffectiveStart))
      || normalizedText(task.content).toLowerCase() !== normalizedText(master.summary).toLowerCase()
      || normalizedDescription(task.description) !== normalizedDescription(master.description)) {
      return decline("mapped_recurrence_identity_or_date_shape_unverified");
    }
    if ((!archived && (shared.taskId !== task.id || shared.syncSeriesId !== seriesId))
      || (archived && (shared.syncHistoryTaskId !== task.id || !shared.syncHistorySuccessorId))) {
      return decline("calendar_master_correlation_unverified");
    }
    const baselineMaster = archived && shared.syncHistoryOriginalRule
      ? { ...master, recurrence: [shared.syncHistoryOriginalRule] } : master;
    const oldRule = todoistRecurrenceToRrule(oldTask, { start: anchor, timeZone: master.start?.timeZone });
    const newRule = todoistRecurrenceToRrule(task, { start: anchor, timeZone: master.start?.timeZone });
    if (!oldRule || !newRule) return unsupported("recurrence_rule_translation_unverified");
    // A delayed/replayed webhook after the successor was committed is an
    // echo: the current mapped master already matches the fresh Todoist rule.
    if (!archived && calendarRuleMatches(master, newRule)) return false;
    const previousChanges = providerRecurrenceChanges(oldTask, baselineMaster, mapping.syncBaseline, mapping);
    const editedChanges = providerRecurrenceChanges(task, baselineMaster, mapping.syncBaseline, mapping);
    const concurrentRuleEdit = Boolean(editedChanges?.todoistChanged && editedChanges.calendarChanged);
    // When both providers changed the recurrence field, a later provider
    // timestamp wins. Missing or equal timestamps use Calendar as the stable
    // tie-break so the same provider pair converges on every retry.
    const todoistWinsConcurrentEdit = concurrentRuleEdit
      && recurrenceEditWinner(task.updated_at, master.updated) === "todoist";
    if (concurrentRuleEdit && !todoistWinsConcurrentEdit) {
      const calendarDelivery: Delivery = {
        id: `todoist-recurrence-tie-break:${profile}:${master.id}:${master.etag || master.updated || "unknown"}`,
        kind: "calendar", profile, mode: delivery.mode, receivedAt: delivery.receivedAt,
        headers: {}, body: JSON.stringify({ kind: "calendar", event: master }),
      };
      await this.applyCalendarSeries(calendarDelivery, master, todoist);
      return true;
    }
    if (!previousChanges || (!todoistWinsConcurrentEdit
      && (previousChanges.todoistChanged || previousChanges.calendarChanged))
      || !editedChanges || !editedChanges.todoistChanged
      || (editedChanges.calendarChanged && !todoistWinsConcurrentEdit)) {
      return decline("semantic_baseline_does_not_prove_todoist_only_edit");
    }
    if (oldRule === newRule) return false;
    const ruleTimeZone = master.start?.timeZone || task.due?.timezone;
    if (!sameSafeFutureRecurrenceRule(baselineMaster.recurrence?.[0], baselineMaster.recurrence?.[0], anchor, ruleTimeZone)
      || (!todoistWinsConcurrentEdit
        && !sameSafeFutureRecurrenceRule(oldRule, baselineMaster.recurrence?.[0], anchor, ruleTimeZone))
      || !sameSafeFutureRecurrenceRule(newRule, newRule, taskDue, ruleTimeZone)) {
      return unsupported("future_only_edit_requires_supported_calendar_rules");
    }
    if (master.status !== "confirmed" || master.recurringEventId || !master.etag
      || !calendar.listInstancesInWindow || !calendar.listExplicitSeriesExceptions
      || !calendar.createFutureMasterOnce || !calendar.upsertEventIfUnchanged) {
      return decline("calendar_future_split_evidence_unavailable");
    }

    let timeZone: string;
    let todoistTimeZone: string;
    try {
      [timeZone, todoistTimeZone] = await Promise.all([calendar.getTimeZone(), todoist.getTimeZone()]);
    } catch (error) {
      if (shouldRetryOrQuarantineProviderRead(error)) throw error;
      return unsupported("provider_timezone_unverified");
    }
    if (timeZone !== todoistTimeZone) return unsupported("provider_timezone_mismatch");

    let plan;
    try {
      plan = planFutureSeriesSplit(profile, task, master, new Date(delivery.receivedAt), timeZone,
        undefined, seriesId);
    } catch (error) {
      return decline(`future_split_plan_rejected:${error instanceof Error ? error.message : "unknown"}`);
    }
    const currentDate = new Date(delivery.receivedAt);
    const [liveTask, liveMaster, active, freshMapping, allTasks, exceptions] = await Promise.all([
      todoist.getTask(task.id), calendar.getEvent(master.id), mapping.activeInstanceId
        ? calendar.getEvent(mapping.activeInstanceId).catch((error) => {
        // Once the old RRULE has been capped, Google may remove its previously
        // future instance. A retry can still prove the edit from the archived
        // master, Todoist task and exact mapping without that obsolete instance.
        if (archived && calendarEventGoneOnDirectRead(error)) return undefined;
        throw error;
      }) : Promise.resolve(undefined),
      this.providerMappingByTask(profile, task.id, todoist), todoist.listTasks(),
      calendar.listExplicitSeriesExceptions(master.id),
    ]);
    const expectedActiveStart = active ? eventEffectiveStart(active) : undefined;
    if (freshMapping?.updatedAt !== mapping.updatedAt || freshMapping?.masterEventId !== master.id
      || freshMapping?.eventId !== master.id
      || liveTask.id !== task.id || liveTask.updated_at !== task.updated_at
      || liveTask.due?.string !== task.due?.string || (taskDateTime(liveTask) || liveTask.due?.date) !== taskDue
      || liveMaster.etag !== master.etag || (!archived && (!active || active.id !== mapping.activeInstanceId
        || active.status !== "confirmed" || active.recurringEventId !== master.id
        || compareLogicalStarts(recurrenceOriginalStart(active) || "", mapping.originalStart || "") !== 0
        || compareLogicalStarts(expectedActiveStart || "", mapping.activeEffectiveStart || "") !== 0
        || compareLogicalStarts(expectedActiveStart || "", taskDue) !== 0))
      || allTasks.some((other) => other.id !== task.id
        && !other.is_deleted && normalizedText(other.content).toLowerCase() === normalizedText(task.content).toLowerCase())) {
      return decline("fresh_provider_identity_or_exception_check_failed");
    }
    if (!await modeAllowsMutations(delivery, await this.state.mutationAllowed(profile))
      || await this.state.syncBlocked(profile, { taskId: task.id, eventId: master.id })
      || (active && await this.state.syncBlocked(profile, { taskId: task.id, eventId: active.id }))
      || (active && await this.calendarMutationBlockedByCompletion(delivery, active.id))) {
      return decline("sync_safety_control_blocked");
    }

    const anchorInstant = allDay ? Date.parse(`${anchor}T00:00:00Z`) : Date.parse(anchor);
    const historyStart = new Date(anchorInstant - 86_400_000).toISOString();
    const historyEnd = plan.previousOccurrence
      ? new Date(Date.parse(plan.previousOccurrence) + (allDay ? 86_400_000 : 1)).toISOString()
      : new Date(anchorInstant).toISOString();
    const [history, upcoming] = await Promise.all([
      calendar.listInstancesInWindow(master.id, historyStart, historyEnd),
      calendar.listInstancesInWindow(master.id, currentDate.toISOString(),
        new Date(Date.parse(plan.nextOldOccurrence + "T00:00:00Z") + 10 * 366 * 86_400_000).toISOString()),
    ]);
    const historyStartOf = (event: CalendarEvent) => event.originalStartTime?.dateTime
      || event.originalStartTime?.date || event.start?.dateTime || event.start?.date;
    const historyFingerprint = (events: CalendarEvent[]) => JSON.stringify(events
      .map((event) => [event.id, event.status, event.recurringEventId, historyStartOf(event) || null,
        event.start?.dateTime || event.start?.date || null, event.end?.dateTime || event.end?.date || null,
        event.summary || "", event.description || ""])
      .sort(([left], [right]) => String(left).localeCompare(String(right))));
    const historicalOriginals = history.map((event) => historyStartOf(event))
      .filter((value): value is string => Boolean(value)).sort((left, right) => compareLogicalStarts(left, right));
    if (history.some((event) => event.recurringEventId !== master.id || !historyStartOf(event))
      || (plan.previousOccurrence && (!historicalOriginals.at(-1)
        || compareLogicalStarts(historicalOriginals.at(-1)!, plan.previousOccurrence) !== 0))
      || (!plan.previousOccurrence && historicalOriginals.length > 0)
      || exceptions.some((event) => {
        const original = event.originalStartTime?.dateTime || event.originalStartTime?.date;
        return !original || Boolean(plan.previousOccurrence && compareLogicalStarts(original, plan.previousOccurrence) > 0);
      })) {
      return decline("historical_or_future_exception_inventory_unverified");
    }
    const preservedHistory = historyFingerprint(history);
    if (upcoming.some((event) => event.status !== "confirmed"
      || event.recurringEventId !== master.id
      || compareLogicalStarts(recurrenceOriginalStart(event) || "", eventEffectiveStart(event) || "") !== 0
      || event.summary !== master.summary || (event.description || "") !== (master.description || ""))) {
      return decline("future_occurrence_exception_requires_review");
    }
    const pending = await this.state.getFutureSeriesSplitAnyProfile?.(task.id);
    if (pending && (pending.profile !== profile || pending.oldMasterId !== master.id
      || pending.newMasterId !== plan.newMasterId || pending.status !== "pending")) {
      return decline("another_future_series_edit_is_in_progress");
    }
    await this.state.beginFutureSeriesSplit?.(profile, task.id, master.id, plan.newMasterId, plan.previousOccurrence);

    try {
      if (!archived) {
        const historyShared: Record<string, string> = { ...shared };
        for (const key of ["taskId", "syncTaskId", "syncSeriesId", "syncEventId", "syncMasterEventId",
          "syncActiveInstanceId", "syncOriginalStart", "syncActiveEffectiveStart", "syncProgressVersion",
          "syncCompletedThrough", "syncRecurrenceOwner", "syncCalendarNative"]) delete historyShared[key];
        Object.assign(historyShared, {
          syncHistoryOnly: "true", syncHistoryTaskId: task.id,
          syncHistoryOriginalRule: plan.originalRule, syncHistorySuccessorId: plan.newMasterId,
          ...(plan.previousOccurrence ? { syncHistoryCutoff: plan.previousOccurrence } : {}),
        });
        await calendar.upsertEventIfUnchanged({ ...master, recurrence: [plan.truncatedRule],
          extendedProperties: { ...master.extendedProperties, shared: historyShared } }, master.id, master.etag);
        await this.state.recordMutation(profile);
      } else if (shared.syncHistorySuccessorId !== plan.newMasterId
        || shared.syncHistoryCutoff !== plan.previousOccurrence
        || !sameSafeFutureRecurrenceRule(shared.syncHistoryOriginalRule, plan.originalRule, anchor, ruleTimeZone)) {
        throw new Error("Archived history marker does not match this exact future edit");
      }
      const capped = await calendar.getEvent(master.id);
      const cappedShared = capped.extendedProperties?.shared || {};
      if (capped.status !== "confirmed" || !sameSafeFutureRecurrenceRule(capped.recurrence?.[0], plan.truncatedRule, anchor, ruleTimeZone)
        || cappedShared.syncHistoryOnly !== "true" || cappedShared.syncHistoryTaskId !== task.id
        || cappedShared.syncHistorySuccessorId !== plan.newMasterId || cappedShared.taskId) {
        throw new Error("Old Calendar history cap did not verify");
      }
      const afterCap = await calendar.listInstancesInWindow(master.id, currentDate.toISOString(),
        new Date(Date.parse(plan.nextOldOccurrence + "T00:00:00Z") + 10 * 366 * 86_400_000).toISOString());
      if (afterCap.length) throw new Error("Old recurrence still has future instances after the history cap");
      const historyReadback = await calendar.listInstancesInWindow(master.id, historyStart,
        currentDate.toISOString());
      if (historyFingerprint(historyReadback) !== preservedHistory)
        throw new Error("Historical Calendar instances changed during the future-only edit");

      const requested = toCalendarEvent(task);
      if (!allDay) {
        const duration = Date.parse(master.end?.dateTime || "") - Date.parse(master.start?.dateTime || "");
        if (!Number.isFinite(duration) || duration <= 0 || !requested.start?.dateTime) {
          throw new Error("Timed Calendar duration or successor start did not verify");
        }
        requested.end = { dateTime: addMilliseconds(requested.start.dateTime, duration),
          timeZone: master.start?.timeZone || ruleTimeZone };
      }
      // A cadence split changes recurrence identity and DTSTART, but it must
      // keep the Calendar-owned event's independent presentation and sharing
      // metadata. Do not carry old sync correlation onto the successor.
      const preservedCalendarKeys = ["colorId", "location", "visibility", "transparency", "attendees", "reminders",
        "guestsCanInviteOthers", "guestsCanModify", "guestsCanSeeOtherGuests", "conferenceData", "source",
        "attachments"] as const;
      for (const key of preservedCalendarKeys) {
        const value = master[key];
        if (value !== undefined) requested[key] = structuredClone(value) as never;
      }
      const inheritedShared = Object.fromEntries(Object.entries(shared)
        .filter(([key]) => key !== "taskId" && key !== "todoistPhaseBVersion" && !key.startsWith("sync")));
      requested.id = plan.newMasterId;
      requested.recurrence = [plan.newRule];
      requested.extendedProperties = {
        ...(master.extendedProperties?.private ? { private: structuredClone(master.extendedProperties.private) } : {}),
        ...(requested.extendedProperties || {}),
        shared: { ...inheritedShared, ...(requested.extendedProperties?.shared || {}) },
      };
      const successorShared = requested.extendedProperties.shared || {};
      Object.assign(successorShared, {
        taskId: task.id, syncProfile: profile, syncCalendarId: profiles[profile].calendarId,
        syncSeriesId: plan.newMasterId,
        syncHistoryMasterId: master.id,
        ...(plan.previousOccurrence ? { syncHistoryCutoff: plan.previousOccurrence } : {}),
        syncSplitVersion: "1",
      });
      requested.extendedProperties.shared = successorShared;
      await calendar.createFutureMasterOnce(requested, master.id);
      await this.state.recordMutation(profile);
      const future = await calendar.getEvent(plan.newMasterId);
      const newStartMs = Date.parse(allDay ? `${plan.newStart}T00:00:00Z` : plan.newStart);
      const futureInstances = await calendar.listInstancesInWindow(plan.newMasterId,
        new Date(newStartMs - 86_400_000).toISOString(), new Date(newStartMs + 2 * 86_400_000).toISOString());
      const nextActive = selectTodoistCurrentInstance(futureInstances, liveTask);
      const futureShared = future.extendedProperties?.shared || {};
      const metadataReadbackMismatch = preservedCalendarKeys.some((key) =>
        JSON.stringify(future[key]) !== JSON.stringify(requested[key]))
        || Object.entries(inheritedShared).some(([key, value]) => futureShared[key] !== value)
        || Object.entries(requested.extendedProperties?.private || {}).some(([key, value]) =>
          future.extendedProperties?.private?.[key] !== value);
      if (future.id !== plan.newMasterId || future.status !== "confirmed"
        || !sameSafeFutureRecurrenceRule(future.recurrence?.[0], plan.newRule, plan.newStart, ruleTimeZone)
        || compareLogicalStarts(future.start?.dateTime || future.start?.date || "", plan.newStart) !== 0 || futureShared.taskId !== task.id
        || futureShared.syncSeriesId !== plan.newMasterId
        || metadataReadbackMismatch
        || !nextActive || nextActive.recurringEventId !== future.id
        || compareLogicalStarts(eventEffectiveStart(nextActive) || "", plan.newStart) !== 0) {
        throw new Error("Future Calendar recurrence or active occurrence did not verify");
      }
      const nextMapping: Mapping = {
        ...mapping, eventId: future.id, seriesId: plan.newMasterId, masterEventId: future.id,
        recurrenceId: undefined, activeInstanceId: nextActive.id,
        originalStart: recurrenceOriginalStart(nextActive), activeEffectiveStart: eventEffectiveStart(nextActive),
        syncedTitle: normalizedText(task.content), syncedDescription: normalizedDescription(task.description),
        updatedAt: new Date().toISOString(),
      };
      const persisted = await this.persistProviderMapping(nextMapping, todoist);
      const finalMaster = await calendar.getEvent(future.id);
      const finalMapping = await this.providerMappingByTask(profile, task.id, todoist);
      if (persisted.eventId !== future.id || persisted.seriesId !== plan.newMasterId
        || finalMapping?.masterEventId !== future.id || finalMapping?.taskId !== task.id
        || finalMaster.extendedProperties?.shared?.taskId !== task.id
        || finalMaster.extendedProperties?.shared?.syncSeriesId !== plan.newMasterId) {
        throw new Error("Calendar-owned successor mapping did not verify");
      }
      await this.state.completeFutureSeriesSplit?.(profile, task.id, future.id);
      await this.state.audit(profile, "calendar_owned_todoist_future_recurrence_edit_applied", {
        taskId: task.id, oldMasterId: master.id, masterEventId: future.id,
        activeInstanceId: nextActive.id, originalStart: plan.newStart,
        previousOccurrence: plan.previousOccurrence, priorRule: plan.originalRule, newRule: plan.newRule,
      });
      return true;
    } catch (error) {
      await this.state.audit(profile, "calendar_owned_todoist_future_recurrence_edit_retryable", {
        taskId: task.id, oldMasterId: master.id, masterEventId: plan.newMasterId,
        reason: error instanceof Error ? error.message : "unknown",
      });
      throw new SafeProviderReplayError(`Calendar-owned future recurrence edit needs retry for task ${task.id}`, { cause: error });
    }
  }

  private async processTodoist(delivery: Delivery, options: { reconciliation?: boolean } = {}): Promise<void> {
    const payload = JSON.parse(delivery.body) as TodoistWebhookPayload;
    let task = payload.event_data;
    const webhookTask = task;
    let lifecycle = todoistCalendarLifecycle(payload);
    if (!task?.id || !lifecycle) return;
    // Todoist completion is local state. The revised recurring-sync contract
    // deliberately disables completion subscriptions; if a queued or manually
    // replayed completion delivery still arrives, it must not mutate Calendar,
    // advance correlation progress, or write completion watermarks. A normal
    // reconciliation reads the task's current outstanding due and converges
    // the existing native series from that provider state instead.
    if (isLocalTodoistCompletion(lifecycle.reason)) {
      return this.state.audit(delivery.profile, "todoist_completion_local_only", {
        taskId: task.id,
        event: payload.event_name,
        localOnly: true,
      });
    }
    const projectCommentClient=(await this.clients(delivery.profile)).todoist;
    const projectComments=await projectCommentClient.listProjectComments(profiles[delivery.profile].todoistProjectId);
    // Every Todoist-origin Calendar update/delete holds this task's durable
    // write fence until provider and mapping writes finish. Completion retries
    // rather than committing its immutable marker mid-mutation.
    const writeFence = lifecycle.action === "upsert" || lifecycle.action === "delete_projection"
      ? await this.state.beginTodoistCalendarWrite?.(task.id) : undefined;
    try {
    if (lifecycle.reason === "deleted") {
      try {
        const current = await projectCommentClient.getTask(task.id);
        if (!current.is_deleted) {
          return this.state.audit(delivery.profile, "todoist_stale_delete_replay_suppressed", {
            taskId: task.id, currentUpdatedAt: current.updated_at,
          });
        }
      } catch (error) {
        if (![404, 410].includes(Number((error as { status?: number }).status))) throw error;
        // An exact provider 404/410 confirms the deletion before the linked
        // Calendar projection is considered for cleanup.
      }
    }
    // Every mutation is based on this fresh provider read. Due-removal
    // webhooks are also revalidated: a failed recurrence write can emit a
    // transient undated echo before its rollback restores the same task. That
    // stale echo must never cancel a Calendar occurrence after the task has a
    // due date again.
    const dueRemovalDelivery = lifecycle.reason === "due_removed";
    if (lifecycle.action === "upsert" || dueRemovalDelivery) {
      let current: TodoistTask;
      try {
        current = await (await this.clients(delivery.profile)).todoist.getTask(task.id);
      } catch (error) {
        if (Number((error as { status?: number }).status) === 404) {
          return this.state.audit(delivery.profile, "todoist_missing_task_delivery_ignored", {
            event: payload.event_name, reason: "provider_task_not_found",
          });
        }
        throw error;
      }
      const currentProfile = profileForTodoistProject(current.project_id);
      if (currentProfile && currentProfile !== delivery.profile) {
        return this.state.audit(delivery.profile, "todoist_stale_profile_replay_suppressed", {
          currentProfile,
        });
      }
      task = current;
      // The webhook may be delayed until after the task was undated, completed,
      // deleted and recreated, or moved. Derive lifecycle only from the fresh
      // provider read; completion remains local even when an old update arrives.
      const currentPayload: TodoistWebhookPayload = {
        ...payload,
        event_name: "item:updated",
        event_data: current,
      };
      const currentLifecycle = todoistCalendarLifecycle(currentPayload) || lifecycle;
      if (dueRemovalDelivery && currentLifecycle.reason !== "due_removed") {
        return this.state.audit(delivery.profile, "todoist_stale_due_removal_suppressed", {
          taskId: current.id,
          event: payload.event_name,
          currentUpdatedAt: current.updated_at,
          currentDue: current.due?.datetime || current.due?.date,
          reason: "task_due_restored_before_delivery",
        });
      }
      lifecycle = currentLifecycle;
      if (isLocalTodoistCompletion(lifecycle.reason)) {
        return this.state.audit(delivery.profile, "todoist_completion_local_only", {
          taskId: current.id,
          event: payload.event_name,
          localOnly: true,
        });
      }
    }
    const projectMappingIndex = buildProjectMappingIndex(projectComments);
    const providerTaskMappings = (projectMappingIndex.byTaskId.get(task.id) || []).filter(entry =>
      entry.payload.profile === delivery.profile
      && entry.payload.projectId === profiles[delivery.profile].todoistProjectId);
    const identities = new Set(providerTaskMappings.map(entry => JSON.stringify([
      entry.payload.profile, entry.payload.projectId, entry.payload.taskId,
      entry.payload.seriesId || entry.payload.masterEventId || entry.payload.eventId,
    ])));
    if (identities.size > 1) return this.state.audit(delivery.profile,
      "todoist_project_mapping_correlation_ambiguous", { taskId: task.id, candidates: identities.size });
    const providerMapping = providerTaskMappings.sort((a,b) => b.payload.mappingRevision - a.payload.mappingRevision
      || Date.parse(b.payload.updatedAt) - Date.parse(a.payload.updatedAt))[0];
    let existingMapping = providerMapping ? mappingFromProjectMappingComment(providerMapping) : undefined;
    const oldDueHint = payload.event_data_extra?.old_item
      ? taskDateTime(payload.event_data_extra.old_item) || payload.event_data_extra.old_item.due?.date
      : existingMapping?.syncedDue;
    if (existingMapping && lifecycle.action === "upsert" && task.due?.is_recurring) {
      existingMapping = await this.resolveCurrentOccurrence(delivery.profile, existingMapping,
        projectCommentClient, oldDueHint);
    }
    if (existingMapping?.calendarId && existingMapping.calendarId !== profiles[delivery.profile].calendarId)
      return this.state.audit(delivery.profile, "todoist_project_mapping_calendar_mismatch", { taskId: task.id });
    // If this project's comments do not contain the task, check every
    // configured project comment index for a cross-profile owner before
    // treating it as an unmapped task.
    if (!existingMapping) existingMapping = await this.providerMappingByTaskAnyProfile(task.id);
    // #369: only a fresh, already-annual Todoist update may propose retiring
    // an unmodified failed validation-only repair with a cancelled projection.
    // The transaction retires only the no-write repair and releases its exact
    // controls; live provider correlation remains authoritative and is updated
    // by the normal projection write below. A blocked candidate stays held.
    if (lifecycle.action==="upsert" && writeFence && existingMapping?.profile===delivery.profile
      && !existingMapping.seriesId
      && !existingMapping.masterEventId && !existingMapping.activeInstanceId
      && recoveryPolicyForTask(task) && task.updated_at && existingMapping.updatedAt
      && Date.parse(task.updated_at)>Date.parse(existingMapping.updatedAt)
      && profileForTodoistProject(task.project_id)===delivery.profile
      && await this.state.mutationAllowed(delivery.profile)
      && modeAllowsMutations(delivery,true)) {
      const operationId=await this.state.getCancelledAnnualRecoveryLock?.(delivery.profile,task.id);
      if (operationId) {
        const providers=await this.clients(delivery.profile);
        const recovered=await attemptCancelledAnnualRecovery({
          profile:delivery.profile,task,mapping:existingMapping,operationId,writeToken:writeFence,
          state:this.state,calendar:providers.calendar,todoist:providers.todoist,
          calendarForProfile:async other=>(await this.clients(other)).calendar,
          todoistForProfile:async other=>(await this.clients(other)).todoist,
        });
        if (recovered) {
          await this.state.audit(delivery.profile,"todoist_cancelled_annual_projection_reset",{
            taskId:task.id,oldEventId:existingMapping.eventId,
          });
          existingMapping=undefined;
        }
      }
    }
    const completedHistory = lifecycle.action !== "upsert" && !existingMapping
      ? await this.state.listCompletedCalendarProjectionsByTask?.(delivery.profile, task.id) || []
      : [];
    // Calendar's native task link may be the only surviving correlation.
    // Check it before classifying a confirmed 404 as an unlinked deletion.
    const nativeDeleteAlias = lifecycle.reason === "deleted" && !existingMapping && !completedHistory.length
      ? await (await this.clients(delivery.profile)).calendar.findByTodoistTaskId(task.id) : undefined;
    if (lifecycle.action !== "upsert" && !existingMapping && !completedHistory.length
      && (!nativeDeleteAlias || nativeDeleteAlias.status === "cancelled")) {
      try {
        await (await this.clients(delivery.profile)).todoist.getTask(task.id);
      } catch (error) {
        if (Number((error as { status?: number }).status) === 404) {
          let commentsRemoved = 0;
          if (lifecycle.reason === "deleted"
            && modeAllowsMutations(delivery, await this.state.mutationAllowed(delivery.profile))
            && !await this.state.syncBlocked(delivery.profile, { taskId: task.id })) {
            commentsRemoved = await deleteExactTaskProjectMappingComments(projectCommentClient, projectComments, {
              profile: delivery.profile, projectId: profiles[delivery.profile].todoistProjectId, taskId: task.id,
            });
          }
          return this.state.audit(delivery.profile,
            commentsRemoved ? "todoist_deleted_task_project_comments_cleaned" : "todoist_missing_task_delivery_ignored",
            commentsRemoved ? { commentsRemoved } : { reason: "provider_task_not_found", event: payload.event_name });
        }
        throw error;
      }
    }
    const controlProfile = existingMapping?.profile || profileForTodoistProject(task.project_id) || delivery.profile;
    if (await this.state.syncBlocked(controlProfile, { taskId: task.id, eventId: existingMapping?.eventId },
      lifecycle.action === "upsert" && !existingMapping)) {
      return this.state.audit(controlProfile, "todoist_task_sync_control_blocked", { taskId: task.id });
    }
    // Do not admit a superseded delivery under the live task's newer version.
    // The corresponding fresh delivery still needs to project that version.
    if (lifecycle.action === "upsert" && !options.reconciliation && isTodoistOccurrenceUpdate(payload)
      && existingMapping?.masterEventId
      && webhookTask?.due?.is_recurring && task.due?.is_recurring
      && !sameOccurrenceStart(taskDateTime(webhookTask) || webhookTask.due.date, taskDateTime(task) || task.due.date)) {
      return this.state.audit(delivery.profile, "todoist_recurring_occurrence_reschedule_deferred", {
        taskId: task.id, masterEventId: existingMapping.masterEventId, reason: "webhook_due_superseded",
      });
    }
    const orderedLifecycle = lifecycle.action === "upsert"
      || lifecycle.reason === "due_removed" || lifecycle.reason === "undated";
    if (orderedLifecycle && !options.reconciliation
      && !await this.state.acceptTaskVersion(delivery.profile, task.id, task.updated_at, delivery.id)) {
      return this.state.audit(delivery.profile, "todoist_stale_version_suppressed", { taskId: task.id, event: payload.event_name, taskUpdatedAt: task.updated_at });
    }
    if (lifecycle.reason === "uncompleted") {
      // Within seven days this task still has its original mapping. Release
      // its completion guard, but DO NOT PATCH or recreate the Calendar event.
      // After retirement, no mapping can be reactivated from title/date.
      const mapped = existingMapping?.profile === delivery.profile ? existingMapping : undefined;
      let verifiedVersion: string | undefined;
      if (mapped && !mapped.seriesId) {
        // The webhook can be delayed. Never trust its uncompleted label or
        // timestamp as proof the current task is active.
        let current: TodoistTask | undefined;
        try { current = await (await this.clients(delivery.profile)).todoist.getTask(task.id); }
        catch (error) {
          if (Number((error as { status?: number }).status) !== 404) throw error;
        }
        if (current?.id === task.id && current.is_completed === false
          && !current.is_deleted && current.project_id === profiles[delivery.profile].todoistProjectId) {
          verifiedVersion = current.updated_at;
        }
      }
      const restored = mapped && verifiedVersion
        ? await this.state.reopenRetainedStandaloneMapping?.(mapped, verifiedVersion)
        : false;
      return this.state.audit(delivery.profile, restored ? "todoist_uncompleted_mapping_retained" : "todoist_uncompleted_no_active_mapping", {
        taskId: task.id, eventId: mapped?.eventId,
      });
    }
    if (lifecycle.action === "skip") {
      return this.state.audit(delivery.profile, "todoist_calendar_skipped_undated", { taskId: task.id, event: payload.event_name });
    }

    const { calendar, todoist } = await this.clients(delivery.profile);
    let mapping = existingMapping?.profile === delivery.profile
      ? existingMapping : await this.providerMappingByTask(delivery.profile, task.id, todoist);
    const pendingAnnualRecovery = lifecycle.action==="upsert"
      ? await this.state.getCancelledAnnualRecoveryReceipt?.(delivery.profile,task.id)
      : undefined;
    if (pendingAnnualRecovery && !recoveryReceiptMatchesTask(pendingAnnualRecovery,task)) {
      return this.state.audit(delivery.profile,"todoist_cancelled_annual_projection_source_changed",{
        taskId:task.id,
      });
    }
    const oldTask = payload.event_data_extra?.old_item;
    const previousDue = oldTask && (taskDateTime(oldTask) || oldTask.due?.date);
    const updatedDue = webhookTask && (taskDateTime(webhookTask) || webhookTask.due?.date);
    const recurringDateEdit = Boolean(isTodoistOccurrenceUpdate(payload) && oldTask?.due?.is_recurring
      && webhookTask?.due?.is_recurring && previousDue && updatedDue && !sameOccurrenceStart(previousDue, updatedDue));
    if (lifecycle.action === "upsert" && !options.reconciliation && isTodoistOccurrenceUpdate(payload)
      && mapping
      && await this.rescheduleMappedRecurringOccurrence(delivery, task, oldTask,
        payload.event_data_extra?.update_intent === "item_updated", mapping, calendar, todoist)) {
      return;
    }
    if (mapping && lifecycle.action === "upsert" && !mapping.seriesId) {
      const completed = await this.getCompletedProjection(delivery.profile, mapping.eventId);
      if (completed?.taskId === task.id) {
        return this.state.audit(delivery.profile, "todoist_completed_mapping_update_ignored", {
          taskId: task.id, eventId: mapping.eventId,
        });
      }
    }
    if (lifecycle.action === "upsert" && isCalendarNativeSeries(mapping) && mapping?.masterEventId
      && task.due?.is_recurring) {
      // A mapped Calendar-origin recurring Todoist task may legitimately have
      // user-edited metadata. Its automatic date advance is not an instruction
      // to rewrite a generated Calendar instance or transfer ownership.
      let master: CalendarEvent;
      try { master = await calendar.getEvent(mapping.masterEventId); }
      catch (error) {
        if (!calendarEventGoneOnDirectRead(error)) throw error;
        return this.state.audit(delivery.profile, "calendar_owned_todoist_master_missing", {
          taskId: task.id, masterEventId: mapping.masterEventId,
        });
      }
      if (master.status === "cancelled" || !master.recurrence?.length || master.recurringEventId
        || !task.due?.is_recurring) {
        return this.state.audit(delivery.profile, "calendar_recurrence_todoist_rule_unsupported", {
          taskId: task.id, masterEventId: mapping.masterEventId, taskUpdatedAt: task.updated_at,
          calendarEtag: master.etag, reason: "calendar_master_rule_missing_or_changed",
          outcome: "source_left_unchanged", nonBlocking: true, todoistProjectionCreated: false,
        });
      }
      const previousDue = payload.event_data_extra?.old_item?.due;
      if (payload.event_name === "item:updated" && previousDue?.is_recurring
        && (previousDue.string && previousDue.string !== task.due?.string
          || previousDue.timezone && previousDue.timezone !== task.due?.timezone)) {
        const oldTask = payload.event_data_extra?.old_item;
        if (oldTask && await this.applyCalendarOwnedFutureRecurrenceEdit(
          delivery, task, oldTask, mapping, master, calendar, todoist,
        )) return;
      }
      if (nativeCalendarRecurrenceCandidate(master)) {
        // Webhooks can omit old_item. Validate the native rule against the
        // verified Calendar master instead of trusting an unchanged due date:
        // cadence, weekday, month/day, start boundary and local time must
        // still match. Do not expand an infinite Calendar series here.
        let zone: string;
        try { zone = await resolveCalendarTimeZone(master, calendar.getTimeZone?.bind(calendar)); }
        catch (error) {
          if (shouldRetryOrQuarantineProviderRead(error)) throw error;
          return this.state.audit(delivery.profile, "calendar_recurrence_todoist_rule_unsupported", {
            taskId: task.id, masterEventId: mapping.masterEventId,
            taskUpdatedAt: task.updated_at, calendarEtag: master.etag,
            reason: "calendar_timezone_unverified", outcome: "source_left_unchanged",
            nonBlocking: true, todoistProjectionCreated: false,
          });
        }
        const phaseC = isPhaseCNativeCandidate(master)
          ? calendarPhaseCCandidate(master, zone) : undefined;
        const expectedRule = phaseC ? undefined : calendarOwnedTodoistRecurrence(master, [], zone);
        let matches = phaseC
          ? matchesCalendarPhaseCTask(task, phaseC, master.start?.dateTime || master.start?.date || "", zone)
          : Boolean(expectedRule && matchesCalendarOwnedRecurringRule(task, expectedRule, zone));
        if (!matches && expectedRule) {
          const due = taskDateTime(task!) || task!.due?.date;
          if (due) {
            const instances = await listBoundedRecurrenceInstances(calendar, mapping!.masterEventId!, due);
            const exact = instances.filter(instance => instance.status === "confirmed"
              && instance.recurringEventId === mapping!.masterEventId && startsMatch(instance, task!));
            matches = exact.length === 1
              && matchesCalendarOwnedRecurringRuleAtOccurrence(task!, exact[0], expectedRule, zone);
          }
        }
        if (!matches) {
          return this.state.audit(delivery.profile, "calendar_recurrence_todoist_rule_unsupported", {
            taskId: task.id, masterEventId: mapping.masterEventId,
            taskUpdatedAt: task.updated_at, calendarEtag: master.etag,
            reason: "native_rule_changed_or_unsupported", outcome: "source_left_unchanged",
            nonBlocking: true, todoistProjectionCreated: false,
          });
        }
      }
      if (!modeAllowsMutations(delivery, await this.state.mutationAllowed(delivery.profile))) {
        return this.state.audit(delivery.profile, "todoist_mutation_suppressed", {
          taskId: task.id, event: payload.event_name, mode: delivery.mode,
        });
      }
      const resolvedMapping = mapping!;
      const due = taskDateTime(task) || task.due?.date;
      const anchor = resolvedMapping.activeEffectiveStart || resolvedMapping.syncedDue || resolvedMapping.originalStart || due;
      const matches = anchor ? (await listBoundedRecurrenceInstances(calendar, master.id, anchor)).filter(instance =>
        instance.status === "confirmed" && instance.recurringEventId === master.id
        && Boolean(recurrenceOriginalStart(instance))
        && (startsMatch(instance, task!)
          || Boolean(resolvedMapping.originalStart && sameOccurrenceStart(recurrenceOriginalStart(instance), resolvedMapping.originalStart))
          || Boolean((resolvedMapping.activeEffectiveStart || resolvedMapping.syncedDue)
            && sameOccurrenceStart(eventEffectiveStart(instance), resolvedMapping.activeEffectiveStart || resolvedMapping.syncedDue)))) : [];
      if (matches.length !== 1) {
        return this.state.audit(delivery.profile, "calendar_owned_metadata_mapping_changed", {
          seriesId: mapping.seriesId, taskId: task.id, masterEventId: master.id,
          reason: "active_occurrence_not_unique", count: matches.length,
        });
      }
      const activeOccurrence = await calendar.getEvent(matches[0].id);
      if (activeOccurrence.id !== matches[0].id || activeOccurrence.etag !== matches[0].etag
        || activeOccurrence.status !== "confirmed" || activeOccurrence.recurringEventId !== master.id
        || !sameOccurrenceStart(recurrenceOriginalStart(activeOccurrence), recurrenceOriginalStart(matches[0]))
        || !(startsMatch(activeOccurrence, task!)
          || Boolean(resolvedMapping.originalStart && sameOccurrenceStart(recurrenceOriginalStart(activeOccurrence), resolvedMapping.originalStart))
          || Boolean((resolvedMapping.activeEffectiveStart || resolvedMapping.syncedDue)
            && sameOccurrenceStart(eventEffectiveStart(activeOccurrence), resolvedMapping.activeEffectiveStart || resolvedMapping.syncedDue)))) {
        return this.state.audit(delivery.profile, "calendar_owned_metadata_mapping_changed", {
          seriesId: mapping.seriesId, taskId: task.id, masterEventId: master.id,
          reason: "active_occurrence_changed_during_resolution",
        });
      }
      const metadata = await this.reconcileCalendarOwnedMetadata(
        delivery, mapping, master, task, calendar, todoist, activeOccurrence,
      );
      if (metadata.blocked) return;
      const historyMasterId = master.extendedProperties?.shared?.syncHistoryMasterId;
      if (historyMasterId && mapping.masterEventId === master.id && mapping.seriesId === master.id) {
        try {
          const historyMaster = await calendar.getEvent(historyMasterId);
          const historyShared = historyMaster.extendedProperties?.shared || {};
          if (historyShared.syncHistoryOnly === "true" && historyShared.syncHistoryTaskId === task.id
            && historyShared.syncHistorySuccessorId === master.id) {
          }
        } catch (error) {
          if (!calendarEventGoneOnDirectRead(error)) throw error;
        }
      }
      // An item:added echo or local due advancement is not a request to write
      // Todoist completion progress into Calendar.
      return this.state.audit(delivery.profile, "calendar_owned_todoist_echo_ignored", {
        taskId: task.id, seriesId: mapping.seriesId,
        due: task.due?.datetime || task.due?.date,
        mappedOccurrence: mapping.eventId, event: payload.event_name,
      });
    }
    // A completed mapping is retained solely for the grace period. Even a
    // delayed provider item:deleted / due-removed webhook must not interpret
    // that retained index as permission to delete the Calendar event.
    if (mapping && !mapping.seriesId && lifecycle.action === "delete_projection") {
      const completed = await this.getCompletedProjection(delivery.profile, mapping.eventId);
      if (completed?.taskId === task.id) {
        return this.state.audit(delivery.profile, "todoist_completed_mapping_deletion_ignored", {
          taskId: task.id, eventId: mapping.eventId,
        });
      }
    }
    if (lifecycle.reason === "due_removed") {
      if (!modeAllowsMutations(delivery, await this.state.mutationAllowed(delivery.profile))) {
        return this.state.audit(delivery.profile, "todoist_mutation_suppressed", { taskId: task.id, event: payload.event_name, mode: delivery.mode });
      }
      if (!mapping) {
        return this.state.audit(delivery.profile, "todoist_due_removed_no_calendar", { taskId: task.id, event: payload.event_name });
      }
      // A Calendar-native recurring task can temporarily lose its due date
      // while a failed recurrence conversion is rolled back. Treat that
      // webhook as a signal to compare the live series again; deleting the
      // mapped occurrence here would turn the transient Todoist response into
      // a permanent Calendar cancellation.
      if (isCalendarNativeSeries(mapping) && mapping.masterEventId) {
        let master: CalendarEvent | undefined;
        try {
          master = await calendar.getEvent(mapping.masterEventId);
        } catch (error) {
          if (!calendarEventGoneOnDirectRead(error)) throw error;
        }
        if (master?.id === mapping.masterEventId && master.status === "confirmed"
          && !master.recurringEventId && master.recurrence?.length) {
          const outcome = await this.applyCalendarSeries(delivery, master, todoist);
          return this.state.audit(delivery.profile, "calendar_native_due_removal_reconciled", {
            taskId: task.id, masterEventId: master.id, outcome,
          });
        }
      }
      await calendar.deleteEvent(mapping.eventId).catch((error: unknown) => {
        if (![404, 410].includes(Number((error as { status?: number }).status))) throw error;
      });
      await deleteMappingComments(todoist, mapping);
      await this.state.recordMutation(delivery.profile);
      return this.state.audit(delivery.profile, "todoist_due_removed_calendar", { taskId: task.id, eventId: mapping.eventId });
    }

    let cancelledCalendarLink = false;
    let cancelledCalendarEvent: CalendarEvent | undefined;
    if (task && pendingAnnualRecovery && pendingAnnualRecovery.sourcePolicy
      && pendingAnnualRecovery.sourcePolicy!=="yearly") {
      for (const other of ["home","antonio","work"] as const) {
        if (other===delivery.profile) continue;
        const aliases=await (await this.clients(other)).calendar.listLinkedEventsByTodoistTaskId(task.id);
        if (!Array.isArray(aliases) || aliases.length) {
          return this.state.audit(delivery.profile,"todoist_cancelled_recovery_cross_profile_alias_blocked",{
            taskId:task.id,otherProfile:other,
          });
        }
      }
    }
    if (!mapping && pendingAnnualRecovery && task) {
      // After a committed reset, old cancelled Calendar aliases deliberately
      // remain with the provider. The durable receipt allows a brand-new
      // projection, or recovery of a POST that succeeded before mapping ACK.
      const aliases=await calendar.listLinkedEventsByTodoistTaskId(task.id);
      // The shared-attribute search may lag a successful POST. Read the
      // receipt's immutable client-generated ID directly before any retry.
      let exactCounterpart:CalendarEvent|undefined;
      if (pendingAnnualRecovery.candidateEventId) {
        try {exactCounterpart=await calendar.getEvent(pendingAnnualRecovery.candidateEventId);}
        catch (error) {if (Number((error as {status?:number}).status)!==404) throw error;}
      }
      const active=[...new Map([
        ...aliases.filter(item=>item.status!=="cancelled"),
        ...(exactCounterpart ? [exactCounterpart] : []),
      ].map(item=>[item.id,item] as const)).values()];
      const standalone = pendingAnnualRecovery.sourcePolicy==="standalone";
      if (active.length>1 || active.some(item=>item.status!=="confirmed"
        || item.extendedProperties?.shared?.taskId!==task!.id
        || (pendingAnnualRecovery.candidateEventId && (
          item.id!==pendingAnnualRecovery.candidateEventId
          || item.extendedProperties?.shared?.syncRecoveryFingerprint!==pendingAnnualRecovery.sourceFingerprint))
        || (standalone
          ? Boolean(item.recurrence?.length || item.recurringEventId
            || item.extendedProperties?.shared?.todoistRecurrence)
          : !item.extendedProperties?.shared?.todoistRecurrence
            || !item.recurrence?.length)
        || !hasCanonicalState(item,task!))) {
        return this.state.audit(delivery.profile,"todoist_cancelled_annual_projection_alias_conflict",{
          taskId:task.id,candidateCount:active.length,
        });
      }
      if (active.length===1) {
        mapping={profile:delivery.profile,eventId:active[0].id,taskId:task.id,
          updatedAt:new Date().toISOString()};
      }
    }
    if (!mapping && !pendingAnnualRecovery) {
      let linkedEvent = nativeDeleteAlias;
      if (!linkedEvent && lifecycle.action === "upsert" && !task.due?.is_recurring
        && typeof calendar.listLinkedEventsByTodoistTaskId === "function") {
        const aliases = await calendar.listLinkedEventsByTodoistTaskId(task.id);
        const hasRecurringAlias = aliases.some(event => event.recurringEventId || event.recurrence?.length);
        if (hasRecurringAlias) {
          const liveRecurringAlias = aliases.some(event => event.status === "confirmed"
            && (event.recurringEventId || event.recurrence?.length && !event.recurringEventId));
          if (!liveRecurringAlias) return this.state.audit(delivery.profile, "calendar_recurrence_one_off_task_alias_preserved", {
            taskId: task.id, reason: "cancelled_only_recurring_aliases",
          });
          try {
            const master = await resolveLiveRecurringCalendarAlias(task.id, aliases,
              delivery.profile, id => calendar.getEvent(id));
            if (!master) return this.state.audit(delivery.profile, "calendar_recurrence_one_off_task_alias_preserved", {
              taskId: task.id, reason: "recurring_alias_not_live_or_exact",
            });
            return this.state.audit(delivery.profile, "calendar_recurrence_one_off_task_alias_preserved", {
              taskId: task.id, masterEventId: master.id,
              reason: "one_off_recurrence_intent_requires_calendar_edit_evidence",
            });
          } catch (error) {
            if (!(error instanceof AmbiguousCalendarLinkError)) throw error;
            return this.state.audit(delivery.profile, "calendar_recurrence_provider_correlation_ambiguous", {
              taskId: task.id, candidateEventIds: error.eventIds,
              reason: "one_off_task_exact_recurring_alias_conflict",
            });
          }
        }
        if (aliases.length > 1) throw new AmbiguousCalendarLinkError(task.id, aliases);
        linkedEvent = aliases[0];
      } else if (!linkedEvent) {
        linkedEvent = await calendar.findByTodoistTaskId(task.id,
          lifecycle.action === "upsert" && task.due?.is_recurring ? delivery.profile : undefined);
      }
      // A linked live series with no project comment belongs to the native
      // recurrence recovery path, never the ordinary one-off writer.
      if (lifecycle.action === "upsert" && task.due?.is_recurring
        && linkedEvent?.status === "confirmed" && linkedEvent.recurrence?.length
        && !linkedEvent.recurringEventId && linkedEvent.extendedProperties?.shared?.taskId === task.id
        && (linkedEvent.extendedProperties.shared.syncSeriesId !== task.id
          && !linkedEvent.extendedProperties.shared.todoistRecurrence
          && linkedEvent.extendedProperties.shared.todoistPhaseBVersion !== "1")) {
        await this.recoverUnmappedLinkedCalendarSeries(delivery.profile, linkedEvent, task, calendar, todoist, delivery);
        return;
      }
      const retainedLinkedEvent = linkedEvent
        ? await this.getCompletedProjection(delivery.profile, linkedEvent.id)
        : undefined;
      if (retainedLinkedEvent?.taskId === task.id && lifecycle.action !== "delete_projection") {
        // Once COMPLETED_TASK has been purged, event-keyed history is still
        // authoritative. Never rediscover that Calendar event or create a
        // replacement Todoist projection in response to a stale update.
        return this.state.audit(delivery.profile, "todoist_historical_projection_update_ignored", {
          taskId: task.id, eventId: retainedLinkedEvent.eventId,
        });
      }
      if (linkedEvent?.status === "cancelled") {
        cancelledCalendarLink = true;
        cancelledCalendarEvent = linkedEvent;
      } else if (linkedEvent && !retainedLinkedEvent) {
        mapping = { profile: delivery.profile, eventId: linkedEvent.id, taskId: task.id, updatedAt: new Date().toISOString() };
      }
    }
    const deleted = lifecycle.action === "delete_projection";
    const readdingDue = Boolean(cancelledCalendarEvent
      && canRecreateCalendarProjection(lifecycle, task.updated_at, cancelledCalendarEvent.updated || ""));
    if (cancelledCalendarLink && !deleted && !readdingDue) {
      return this.state.audit(delivery.profile, "todoist_update_suppressed_cancelled_calendar", { taskId: task.id, event: payload.event_name });
    }
    if (!modeAllowsMutations(delivery, await this.state.mutationAllowed(delivery.profile))) {
      return this.state.audit(delivery.profile, "todoist_mutation_suppressed", { taskId: task.id, event: payload.event_name, mode: delivery.mode });
    }
    if (deleted) {
      // A Calendar-origin Todoist one-off may be linked to one exact instance
      // of a native series. Deleting that task removes its occurrence only;
      // deleting the master here would also erase unrelated and future series
      // state. Series-level mappings use eventId === masterEventId and retain
      // the whole-series deletion behavior below.
      if (lifecycle.reason === "deleted" && mapping && isCalendarNativeSeries(mapping)
        && mapping.masterEventId && task && !task.due?.is_recurring) {
        if (!task || task.id !== mapping.taskId) throw new Error("Occurrence deletion task identity is unavailable");
        const deletedTaskId = task.id;
        const { master, occurrence, alreadyCancelled } = await deleteMappedCalendarOccurrence({
          calendar, mapping, taskId: deletedTaskId,
          due: taskDateTime(task) || task.due?.date,
        });
        await this.purgeDeletedPair({ profile: delivery.profile, taskId: task.id,
          eventIds: [occurrence.id, master.id],
          seriesIds: [mapping.seriesId, master.id].filter((id): id is string => Boolean(id)) });
        await deleteExactTaskProjectMappingComments(todoist, projectComments, {
          profile: delivery.profile, projectId: profiles[delivery.profile].todoistProjectId, taskId: deletedTaskId,
          eventIds: [occurrence.id, master.id],
        });
        if (!alreadyCancelled) await this.state.recordMutation?.(delivery.profile);
        return this.state.audit(delivery.profile, "todoist_deleted_calendar_occurrence", {
          taskId: task.id, eventId: occurrence.id, masterEventId: master.id,
          alreadyCancelled,
        });
      }
      if (!mapping) {
        const history = await this.listCompletedProjections(delivery.profile, task.id);
        // Todoist plan pruning arrives as an ordinary item:deleted webhook.
        // After seven full days historical events must never be deleted, even
        // when the maintenance worker has not yet retired COMPLETED_TASK.
        // Ambiguous recurrence history also fails safe when no live mapping
        // exists; it must not be interpreted as permission to erase history.
        if (lifecycle.reason === "deleted" && protectUnmappedCompletedHistory(history, Number.isFinite(Date.parse(delivery.receivedAt)) ? Date.parse(delivery.receivedAt) : Date.now())) {
          return this.state.audit(delivery.profile, "todoist_late_completed_deletion_ignored", {
            taskId: task.id, retainedHistory: history.length,
          });
        }
        await deleteExactTaskProjectMappingComments(todoist, projectComments, {
          profile: delivery.profile, projectId: profiles[delivery.profile].todoistProjectId, taskId: task.id,
        });
        const removedHistory = await this.deleteCompletedCalendarHistory(delivery.profile, task.id, calendar);
        if (!removedHistory) return;
        return this.state.audit(delivery.profile, "todoist_deleted_completed_calendar_history", { taskId: task.id, removedHistory });
      }
      if (isCalendarNativeSeries(mapping) && mapping.masterEventId && lifecycle.reason === "deleted") {
        await calendar.deleteEvent(mapping.masterEventId).catch((error: unknown) => {
          if (![404, 410].includes(Number((error as { status?: number }).status))) throw error;
        });
        // Keep the provider-native recovery link until the Calendar deletion
        // is confirmed. If this write fails, the webhook retry can still find
        // the exact master and finish cleanup without guessing by title/date.
        const removedHistory = await this.deleteCompletedCalendarHistory(delivery.profile, task.id, calendar, mapping.masterEventId);
        await this.purgeDeletedPair({profile:delivery.profile,taskId:task.id,
          eventIds:[mapping.eventId,mapping.masterEventId,mapping.activeInstanceId].filter((id):id is string=>Boolean(id)),
          seriesIds:[mapping.seriesId,mapping.masterEventId].filter((id):id is string=>Boolean(id))});
        await deleteExactTaskProjectMappingComments(todoist, projectComments, {
          profile: delivery.profile, projectId: profiles[delivery.profile].todoistProjectId, taskId: task.id,
        });
        await this.state.recordMutation(delivery.profile);
        return this.state.audit(delivery.profile, "todoist_deleted_calendar_recurrence", { taskId: task.id, masterEventId: mapping.masterEventId, removedHistory });
      }
      await calendar.deleteEvent(mapping.eventId).catch((error: unknown) => {
        if (![404, 410].includes(Number((error as { status?: number }).status))) throw error;
      });
      // Do not retire the only exact link before Calendar confirms deletion:
      // a provider failure must remain retryable from the same Todoist event.
      const removedHistory = await this.deleteCompletedCalendarHistory(delivery.profile, task.id, calendar, mapping.eventId);
      await this.purgeDeletedPair({profile:delivery.profile,taskId:task.id,
        eventIds:[mapping.eventId,mapping.masterEventId,mapping.activeInstanceId].filter((id):id is string=>Boolean(id)),
        seriesIds:[mapping.seriesId,mapping.masterEventId].filter((id):id is string=>Boolean(id))});
      await deleteExactTaskProjectMappingComments(todoist, projectComments, {
        profile: delivery.profile, projectId: profiles[delivery.profile].todoistProjectId, taskId: task.id,
      });
      await this.state.recordMutation?.(delivery.profile);
      return this.state.audit(delivery.profile, isTodoistNativeSeries(mapping) ? "todoist_deleted_calendar_recurrence_projection" : "todoist_deleted_calendar", { taskId: task.id, eventId: mapping.eventId, removedHistory });
    }
    let existingEvent: CalendarEvent | undefined;
    if (mapping) {
      try {
        existingEvent = await calendar.getEvent(mapping.eventId);
      } catch (error) {
        if (![404, 410].includes(Number((error as { status?: number }).status))) throw error;
        mapping = undefined;
      }
    }
    if (!existingEvent && !cancelledCalendarLink && !pendingAnnualRecovery) {
      const linkedEvent = await calendar.findByTodoistTaskId(task.id);
      if (lifecycle.action === "upsert" && task.due?.is_recurring
        && linkedEvent?.recurrence?.length && !linkedEvent.recurringEventId) {
        return this.state.audit(delivery.profile, "calendar_recurrence_provider_correlation_ambiguous", {
          taskId: task.id, masterEventId: linkedEvent.id, reason: "stale_mapping_requires_native_recovery",
        });
      }
      if (linkedEvent?.status === "cancelled") {
        if (!readdingDue) {
          return this.state.audit(delivery.profile, "todoist_update_suppressed_cancelled_calendar", { taskId: task.id, event: payload.event_name });
        }
      } else {
        existingEvent = linkedEvent;
        if (linkedEvent) mapping = { profile: delivery.profile, eventId: linkedEvent.id, taskId: task.id, updatedAt: new Date().toISOString() };
      }
    }
    // A one-off create can commit in Calendar before the Todoist mapping
    // comment is visible. Read its deterministic provider ID directly before
    // doing candidate discovery or issuing another POST, so a retry repairs
    // the same pair instead of creating a second event.
    const deterministicStandaloneId = !task.due?.is_recurring && !existingEvent && !mapping
      && !cancelledCalendarLink && !pendingAnnualRecovery
      ? todoistStandaloneCalendarEventId(delivery.profile, task.id)
      : undefined;
    if (deterministicStandaloneId) {
      try {
        const exact = await calendar.getEvent(deterministicStandaloneId);
        const shared = exact.extendedProperties?.shared || {};
        if (exact.status === "cancelled") {
          return this.state.audit(delivery.profile, "todoist_update_suppressed_cancelled_calendar", {
            taskId: task.id, eventId: exact.id,
          });
        }
        if (exact.id !== deterministicStandaloneId || exact.recurrence?.length || exact.recurringEventId
          || shared.taskId !== task.id
          || (shared.syncProfile && shared.syncProfile !== delivery.profile)
          || (shared.syncCalendarId && shared.syncCalendarId !== profiles[delivery.profile].calendarId)) {
          return this.state.audit(delivery.profile, "todoist_deterministic_calendar_identity_conflict", {
            taskId: task.id, eventId: deterministicStandaloneId,
          });
        }
        existingEvent = exact;
        mapping = { profile: delivery.profile, eventId: exact.id, taskId: task.id,
          projectId: task.project_id || profiles[delivery.profile].todoistProjectId,
          updatedAt: new Date().toISOString() };
      } catch (error) {
        if (Number((error as { status?: number }).status) === 410) {
          return this.state.audit(delivery.profile, "todoist_update_suppressed_cancelled_calendar", {
            taskId: task.id, eventId: deterministicStandaloneId,
          });
        }
        if (Number((error as { status?: number }).status) !== 404) throw error;
      }
    }
    const persistDeterministicPairMapping = async (nextMapping: Mapping, client?: Todoist): Promise<Mapping> => {
      try { return await this.persistProviderMapping(nextMapping, client); }
      catch (error) {
        if (!deterministicStandaloneId) throw error;
        throw new SafeProviderReplayError(
          `Calendar and Todoist mapping readback needs retry for task ${task!.id}`,
          { cause: error },
        );
      }
    };
    let candidateInventoryComplete = false;
    if (!existingEvent && !mapping && !cancelledCalendarLink && !pendingAnnualRecovery
      && typeof calendar.listDelta === "function") {
      const inventory = (await calendar.listDelta()).items;
      const candidates = await discoverCompatibleCalendarCandidates(task, inventory, calendar);
      if (candidates.length > 1) {
        return this.state.audit(delivery.profile, "todoist_provider_pair_ambiguous", {
          taskId: task.id, candidateEventIds: candidates.map(candidate => candidate.master.id).sort(),
          reason: "multiple_exact_compatible_calendar_events",
        });
      }
      if (candidates.length === 1) {
        let candidate = candidates[0];
        const refreshedCandidates = await discoverCompatibleCalendarCandidates(task, [candidate.master], calendar);
        if (refreshedCandidates.length !== 1 || refreshedCandidates[0].master.id !== candidate.master.id
          || refreshedCandidates[0].event.id !== candidate.event.id) {
          return this.state.audit(delivery.profile, "todoist_provider_pair_candidate_changed", {
            taskId: task.id, candidateEventIds: [candidate.master.id, candidate.event.id],
          });
        }
        candidate = refreshedCandidates[0];
        const candidateIds = [...new Set([candidate.master.id, candidate.event.id])];
        const ownerMappings = await this.providerMappingsForCalendarIdentity(
          delivery.profile, candidateIds, projectCommentClient,
        );
        const conflictingOwners = compatibleCalendarCandidateOwnerConflicts(candidate, ownerMappings,
          task.id, delivery.profile);
        if (conflictingOwners.length) {
          return this.state.audit(delivery.profile, "todoist_provider_pair_candidate_owned", {
            taskId: task.id, candidateEventIds: candidateIds,
            ownerTaskIds: conflictingOwners,
          });
        }
        if (!modeAllowsMutations(delivery, await this.state.mutationAllowed(delivery.profile))) {
          return this.state.audit(delivery.profile, "todoist_provider_pair_recovery_suppressed", {
            taskId: task.id, candidateEventIds: candidateIds, reason: "mutation_gate_closed",
          });
        }
        const discovered: Mapping = candidate.master.recurrence?.length
          ? todoistOwnedMapping({ profile: delivery.profile, eventId: candidate.master.id,
            taskId: task.id, projectId: task.project_id || profiles[delivery.profile].todoistProjectId,
            updatedAt: new Date().toISOString() }, candidate.master.id, task.id, candidate.event)
          : { profile: delivery.profile, eventId: candidate.event.id, taskId: task.id,
            projectId: task.project_id || profiles[delivery.profile].todoistProjectId,
            updatedAt: new Date().toISOString() };
        await persistDeterministicPairMapping(discovered, projectCommentClient);
        const [verifiedMaster, verifiedMapping] = await Promise.all([
          calendar.getEvent(candidate.master.id),
          this.providerMappingByTask(delivery.profile, task.id, projectCommentClient),
        ]);
        const verifiedShared = verifiedMaster.extendedProperties?.shared;
        if (verifiedShared?.taskId !== task.id || verifiedShared?.syncTaskId !== task.id
          || !verifiedMapping || verifiedMapping.eventId !== discovered.eventId
          || verifiedMapping.masterEventId !== discovered.masterEventId) {
          throw new Error("Recovered Calendar pair did not verify both provider-native links");
        }
        return this.state.audit(delivery.profile, "todoist_provider_pair_recovered_by_unique_match", {
          taskId: task.id, eventId: candidate.event.id, masterEventId: candidate.master.id,
          activeInstanceId: discovered.activeInstanceId,
        });
      }
      if (await hasConflictingCalendarCandidate(task, inventory, calendar)) {
        return this.state.audit(delivery.profile, "todoist_provider_pair_conflict", {
          taskId: task.id, reason: "same_occurrence_has_incompatible_calendar_object",
        });
      }
      candidateInventoryComplete = true;
    }
    if (!existingEvent && !mapping && !cancelledCalendarLink && !pendingAnnualRecovery
      && !task.due?.is_recurring && !candidateInventoryComplete) {
      return this.state.audit(delivery.profile, "todoist_provider_pair_discovery_incomplete", {
        taskId: task.id, reason: "complete_calendar_inventory_required_before_creation",
      });
    }
    if (existingEvent?.status === "cancelled") {
      return this.state.audit(delivery.profile, "todoist_update_suppressed_cancelled_calendar", { taskId: task.id, event: payload.event_name });
    }
    if (await this.state.syncBlocked(delivery.profile, { taskId: task.id, eventId: existingEvent?.id || mapping?.eventId })) {
      return this.state.audit(delivery.profile, "todoist_pair_sync_control_blocked", { taskId: task.id, eventId: existingEvent?.id || mapping?.eventId });
    }
    // A surviving exact Todoist project mapping can restore a missing Calendar
    // link without changing the recurring rule or field baseline. Do this
    // before native-series paths that may otherwise return early. Require the
    // mapped master, project, task and live cadence to agree, then use the
    // master's current ETag and verify the provider readback.
    if (lifecycle.action === "upsert" && task.due?.is_recurring
      && existingEvent && mapping && isTodoistNativeSeries(mapping)
      && existingEvent.extendedProperties?.shared?.todoistPhaseBVersion === "1"
      && mapping.profile === delivery.profile && mapping.taskId === task.id
      && mapping.projectId === profiles[delivery.profile].todoistProjectId
      && task.project_id === profiles[delivery.profile].todoistProjectId
      && mapping.eventId === existingEvent.id && mapping.masterEventId === existingEvent.id
      && mapping.seriesId === task.id && existingEvent.status !== "cancelled"
      && !existingEvent.recurringEventId && Boolean(existingEvent.recurrence?.length)
      && Boolean(todoistRecurrenceToRrule(task)
        && calendarRuleMatches(existingEvent, todoistRecurrenceToRrule(task)!)
        && recurrenceAnchorMatches(existingEvent))) {
      const shared = existingEvent.extendedProperties?.shared || {};
      const conflicts = (shared.taskId !== undefined && shared.taskId !== task.id)
        || (shared.syncTaskId !== undefined && shared.syncTaskId !== task.id)
        || (shared.syncSeriesId !== undefined && shared.syncSeriesId !== task.id)
        || (shared.syncMasterEventId !== undefined && shared.syncMasterEventId !== existingEvent.id)
        || (shared.syncProfile !== undefined && shared.syncProfile !== delivery.profile)
        || (shared.syncCalendarId !== undefined && shared.syncCalendarId !== profiles[delivery.profile].calendarId);
      if (conflicts) {
        return this.state.audit(delivery.profile, "todoist_calendar_series_correlation_conflict", {
          taskId: task.id, masterEventId: existingEvent.id,
        });
      }
      const missing = shared.taskId !== task.id || shared.syncTaskId !== task.id
        || shared.syncSeriesId !== task.id || shared.syncMasterEventId !== existingEvent.id
        || shared.syncProfile !== delivery.profile
        || shared.syncCalendarId !== profiles[delivery.profile].calendarId;
      if (missing && modeAllowsMutations(delivery, await this.state.mutationAllowed(delivery.profile))) {
        if (!existingEvent.etag || typeof calendar.ensureTaskCorrelation !== "function") {
          throw new SafeProviderReplayError("Exact Todoist series correlation repair is not safely writable");
        }
        const correlated = await calendar.ensureTaskCorrelation(existingEvent.id, task.id, task.id, mapping, existingEvent.etag);
        const verified = correlated.extendedProperties?.shared || {};
        if (correlated.id !== existingEvent.id || verified.taskId !== task.id
          || verified.syncTaskId !== task.id || verified.syncSeriesId !== task.id
          || verified.syncMasterEventId !== existingEvent.id
          || verified.syncProfile !== delivery.profile
          || verified.syncCalendarId !== profiles[delivery.profile].calendarId) {
          throw new SafeProviderReplayError("Exact Todoist series correlation repair did not verify");
        }
        await this.state.recordMutation(delivery.profile);
        existingEvent = correlated;
        await this.state.audit(delivery.profile, "todoist_calendar_series_correlation_recovered", {
          taskId: task.id, masterEventId: correlated.id,
        });
      }
    }
    // Calendar correlation can outlive a missing Todoist project comment. Use
    // the exact task and master IDs on that surviving provider object to
    // restore the recurring mapping, then refresh Calendar's mirrored fields.
    // A recurrence-owner/version label is not needed to establish identity.
    if (existingEvent && task.due?.is_recurring) {
      const masterId = existingEvent.recurringEventId || existingEvent.id;
      const master = masterId === existingEvent.id ? existingEvent : await calendar.getEvent(masterId);
      const shared = master.extendedProperties?.shared;
      const exactCalendarSeries = master.status !== "cancelled" && Boolean(master.recurrence?.length)
        && shared?.taskId === task.id && shared.syncSeriesId === task.id
        && (!shared.syncSchemaVersion || shared.syncSchemaVersion === "2")
        && (!shared.syncProfile || shared.syncProfile === delivery.profile)
        && (!shared.syncCalendarId || shared.syncCalendarId === profiles[delivery.profile].calendarId)
        && (!shared.syncTaskId || shared.syncTaskId === task.id)
        && (!shared.syncEventId || shared.syncEventId === master.id)
        && (!shared.syncMasterEventId || shared.syncMasterEventId === master.id);
      if (exactCalendarSeries && (!isTodoistNativeSeries(mapping)
        || mapping.masterEventId !== master.id || mapping.eventId !== master.id)) {
        const recovered = this.mappingFromCalendarCorrelation(delivery.profile, master);
        if (recovered?.taskId === task.id && recovered.seriesId === task.id
          && recovered.masterEventId === master.id) {
          mapping = {
            ...recovered,
            projectId: task.project_id || profiles[delivery.profile].todoistProjectId,
            updatedAt: new Date().toISOString(),
          };
          existingEvent = master;
          await this.persistProviderMapping(mapping, todoist);
          await this.state.audit(delivery.profile, "todoist_calendar_series_correlation_recovered", {
            taskId: task.id, masterEventId: master.id,
          });
        }
      }
    }
    // Preserve any existing mirror for a recurring rule that the legacy
    // converter cannot prove equivalent. Do not route it through legacy
    // ownership/review branches or flatten it into a rolling task.
    const existingShared = existingEvent?.extendedProperties?.shared;
    const verifiedTodoistNativeMaster = Boolean(existingEvent
      && existingShared?.taskId === task.id
      && (existingShared.todoistPhaseBVersion === "1"
        || isTodoistNativeSeries(mapping) && mapping.masterEventId === existingEvent.id
          && existingShared.syncSeriesId === task.id));
    const mappedRecurrenceAnchor = existingEvent?.recurrence?.length
      ? existingEvent.start?.dateTime || existingEvent.start?.date
      : undefined;
    const mappedRecurrenceZone = existingEvent?.start?.timeZone || task.due?.timezone;
    const mappedDesiredRrule = mappedRecurrenceAnchor
      ? todoistRecurrenceToRrule(task, { start: mappedRecurrenceAnchor, timeZone: mappedRecurrenceZone })
      : todoistRecurrenceToRrule(task);
    if (task.due?.is_recurring && !mappedDesiredRrule && (existingEvent || mapping)
      && !verifiedTodoistNativeMaster) {
      return this.state.audit(delivery.profile, "todoist_recurrence_unsupported_rule", {
        taskId: task.id, eventId: existingEvent?.id || mapping?.eventId,
        existingMirrorPreserved: true, outcome: "source_left_unchanged", nonBlocking: true,
      });
    }

    // A provider lookup may recreate a temporary unmarked mapping after a
    // create-before-mapping interruption. Route tagged masters through the
    // native verifier, never through ordinary canonical-state recovery.
    if (lifecycle.action === "upsert" && task.due?.is_recurring && existingEvent && verifiedTodoistNativeMaster) {
      if (existingEvent.extendedProperties?.shared?.taskId !== task.id) {
        return this.state.audit(delivery.profile, "todoist_phase_b_native_identity_conflict", {
          taskId: task.id, eventId: existingEvent.id,
        });
      }
      const nativeMaster = existingEvent.recurringEventId
        ? await calendar.getEvent(existingEvent.recurringEventId) : existingEvent;
      await this.preserveTodoistPhaseBNativeMaster(delivery, task, nativeMaster, mapping, todoist);
      return;
    }

    if (lifecycle.action === "upsert" && task.due?.is_recurring
      && isTodoistNativeSeries(mapping) && mapping?.masterEventId) {
      let phaseBMaster: CalendarEvent | undefined;
      try { phaseBMaster = await calendar.getEvent(mapping.masterEventId); }
      catch (error) { if (![404, 410].includes(Number((error as { status?: number }).status))) throw error; }
      if (phaseBMaster && phaseBMaster.extendedProperties?.shared?.taskId === task.id
        && phaseBMaster.extendedProperties.shared.todoistPhaseBVersion === "1") {
        await this.preserveTodoistPhaseBNativeMaster(delivery, task, phaseBMaster, mapping, todoist);
        return;
      }
    }

    // Revalidate after all remote lookups. The write fence prevents a new
    // completion from racing this check until the provider write is finished.
    if (existingEvent && await this.calendarMutationBlockedByCompletion(delivery, existingEvent.id)) return;
    const desiredRrule = mappedDesiredRrule;
    const todoistSeriesRuleEdit = Boolean(isTodoistNativeSeries(mapping)
      && mapping.masterEventId && existingEvent?.id === mapping.masterEventId
      && existingEvent.recurrence?.length && desiredRrule
      && !calendarRuleMatches(existingEvent, desiredRrule));
    const beforeSeriesExceptions = todoistSeriesRuleEdit && calendar.listExplicitSeriesExceptions
      ? await calendar.listExplicitSeriesExceptions(existingEvent!.id)
      : undefined;
    const phaseBPreview = phaseBProjectionPreview(task, desiredRrule);
    if (!mapping && existingEvent?.extendedProperties?.shared?.taskId === task.id
      && existingEvent.extendedProperties.shared.syncSeriesId === task.id) {
      return this.state.audit(delivery.profile, "todoist_recurrence_unsupported_rule", {
        taskId: task.id, eventId: existingEvent.id, reason: "native_master_mapping_unverified",
        existingMirrorPreserved: true, outcome: "source_left_unchanged", nonBlocking: true,
      });
    }
    // A fresh recurring task with no counterpart enters native projection
    // through the same verified writer used during ordinary synchronization.
    if ((payload.event_name === "item:added" || payload.event_name === "item:updated")
      && candidateInventoryComplete && webhookTask && !mapping && !existingEvent
      && !pendingAnnualRecovery
      && modeAllowsMutations(delivery, await this.state.mutationAllowed(delivery.profile))) {
      const projectId = profiles[delivery.profile].todoistProjectId;
      let nativePlan;
      let verifiedCalendarTimeZone: string | undefined;
      try {
        const [calendarTimeZone, todoistTimeZone] = await Promise.all([
          calendar.getTimeZone(), todoist.getTimeZone(),
        ]);
        verifiedCalendarTimeZone = calendarTimeZone;
        nativePlan = admitNewTodoistPhaseBNative({
          source: webhookTask, providerReadback: task, eventName: payload.event_name,
          receivedAt: delivery.receivedAt, projectId, calendarTimeZone,
          todoistTimeZone, hasMapping: Boolean(existingMapping), hasCalendarAlias: false,
          hasPendingRecovery: Boolean(pendingAnnualRecovery),
        });
      } catch (error) {
        await this.state.audit(delivery.profile, "todoist_phase_b_native_admission_rejected", {
          taskId: task.id, reason: "provider_evidence_unavailable",
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (nativePlan?.admitted) {
        const phaseBTask = task;
        const nativeEvent = toCalendarEvent(task);
        nativeEvent.id = createHash("sha256")
          .update(`todoist-phase-b:${delivery.profile}:${task.id}`).digest("hex").slice(0, 32);
        nativeEvent.recurrence = [nativePlan.rule];
        nativeEvent.extendedProperties ||= {};
        nativeEvent.extendedProperties.shared ||= {};
        const nativeAllDay = Boolean(nativeEvent.start?.date && !nativeEvent.start?.dateTime);
        Object.assign(nativeEvent.extendedProperties.shared, {
          todoistRecurrence: todoistRecurrenceKey(task)!,
          todoistAnchorStart: nativePlan.anchor.start,
          todoistAnchorEnd: nativeEvent.end?.dateTime || nativeEvent.end?.date || "",
          todoistAnchorAllDay: String(nativeAllDay),
          todoistAnchorTimeZone: nativePlan.anchor.timeZone,
          todoistPhaseBVersion: "1",
        });
        // A lost POST response is not proof no master exists. The deterministic
        // event ID and exact provider readback make the next delivery safe to
        // retry without a durable pair quarantine.
        let creation: Awaited<ReturnType<typeof calendar.createTodoistPhaseBNativeMasterOnce>>;
        try {
          creation = await calendar.createTodoistPhaseBNativeMasterOnce(nativeEvent);
        } catch (error) {
          await this.state.audit(delivery.profile, "todoist_phase_b_native_create_retryable", {
            taskId: task.id, eventId: nativeEvent.id,
            error: error instanceof Error ? error.message : String(error),
          });
          // The POST may have committed even when its response was lost. Let
          // SQS retry the same delivery; its deterministic Calendar ID will
          // read back that object and finish correlation instead of acking a
          // half-created pair.
          throw new SafeProviderReplayError(`Calendar master creation needs retry for Todoist task ${task.id}`, { cause: error });
        }
        const rejectCreatedMaster = async (reason: string, preserveForRetry = false): Promise<never> => {
          let rollback = "not_owned";
          const createdShared = creation.event.extendedProperties?.shared;
          const exactUncommittedIdentity = creation.event.id === nativeEvent.id
            && createdShared?.taskId === phaseBTask.id
            && createdShared?.todoistPhaseBVersion === "1"
            && createdShared?.todoistAnchorStart === nativePlan.anchor.start
            && JSON.stringify(creation.event.recurrence) === JSON.stringify(nativeEvent.recurrence);
          // Missing/lagging instances and failed reads are not proof that a
          // valid master is bad. Preserve it and retry the same deterministic
          // identity so delayed Calendar visibility cannot orphan the pair.
          if (preserveForRetry) rollback = "preserved_for_retry";
          // A previous delivery's 409 conflict never authorizes this delivery
          // to delete the pre-existing master, even on verification failure.
          else if (exactUncommittedIdentity && creation.created && creation.event.etag) {
            try {
              await calendar.deleteEventIfUnchanged(nativeEvent.id, creation.event.etag);
              rollback = "deleted";
            } catch (error) {
              rollback = "failed";
            }
            if (rollback === "deleted") {
              try { await this.state.recordMutation(delivery.profile); }
              catch { rollback = "deleted_budget_record_failed"; }
            }
          }
          if (rollback !== "deleted") {
            // Includes 409 conflicts, ETag precondition failures, missing
            // ETags and mutation-budget uncertainty. The next reconciliation
            // re-reads the deterministic ID and either verifies the existing
            // object or retries the same create. Never flatten to a one-off.
          }
          await this.state.audit(delivery.profile, "todoist_phase_b_native_write_retryable", {
            taskId: phaseBTask.id, eventId: nativeEvent.id, reason, rollback,
          });
          throw new SafeProviderReplayError(
            `Calendar native write needs retry for Todoist task ${phaseBTask.id}: ${reason}`,
          );
        };
        if (creation.created) {
          try { await this.state.recordMutation(delivery.profile); }
          catch {
            await rejectCreatedMaster("provider_write_budget_record_failed", true);
          }
        }
        let readback: CalendarEvent;
        let instances: CalendarEvent[];
        let active: CalendarEvent | undefined;
        let explicitExceptions: CalendarEvent[];
        try {
          readback = await calendar.getEvent(nativeEvent.id);
          const [observedInstances, observedExceptions] = await Promise.all([
            calendar.listInstancesInWindow(nativeEvent.id,
              nativePlan.readbackWindowStart, nativePlan.readbackWindowEnd),
            calendar.listExplicitSeriesExceptions(nativeEvent.id),
          ]);
          instances = observedInstances;
          explicitExceptions = observedExceptions;
        } catch {
          await rejectCreatedMaster("provider_readback_failed", true);
        }
        const verification = verifyInitialPhaseBCalendarWrite(nativePlan, task, {
          master: readback!, instances: instances!, explicitExceptions: explicitExceptions!, exceptionInventoryComplete: true,
          calendarTimeZone: verifiedCalendarTimeZone || "",
        });
        if (!verification.accepted) {
          const transientReadback = verification.reason === "calendar_master_or_instances_missing";
          await rejectCreatedMaster(verification.reason, transientReadback);
        }
        active = selectTodoistCurrentInstance(instances!, task);
        if (!active) await rejectCreatedMaster("active_instance_unresolved", true);
        const nextMapping: Mapping = {
          profile: delivery.profile, eventId: readback!.id, taskId: task.id,
          projectId: task.project_id, recurrenceId: active!.recurringEventId,
          seriesId: task.id, masterEventId: readback!.id,
          activeInstanceId: active!.id, originalStart: recurrenceOriginalStart(active!),
          activeEffectiveStart: eventEffectiveStart(active!), todoistPhaseBVersion: 1,
          updatedAt: new Date().toISOString(),
        };
        let persistedMapping: Mapping;
        let verifiedMaster: CalendarEvent;
        try {
          persistedMapping = await this.persistProviderMapping(nextMapping, projectCommentClient);
          verifiedMaster = await calendar.getEvent(readback!.id);
        } catch (error) {
          throw new SafeProviderReplayError(
            `Calendar and Todoist mapping readback needs retry for task ${task.id}: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          );
        }
        const shared = verifiedMaster.extendedProperties?.shared || {};
        if (verifiedMaster.id !== readback!.id || shared.taskId !== task.id || shared.syncTaskId !== task.id
          || shared.syncProfile !== delivery.profile
          || shared.syncCalendarId !== profiles[delivery.profile].calendarId
          || shared.syncEventId !== readback!.id || shared.syncMasterEventId !== readback!.id
          || persistedMapping.taskId !== task.id || persistedMapping.eventId !== readback!.id
          || persistedMapping.masterEventId !== readback!.id) {
          throw new SafeProviderReplayError(`Calendar and Todoist mapping readback needs retry for task ${task.id}`);
        }
        return this.state.audit(delivery.profile, "todoist_phase_b_native_calendar_created", {
          taskId: task.id, eventId: readback!.id, activeInstanceId: active!.id,
          family: nativePlan.family, rule: nativePlan.rule,
        });
      }
      if (nativePlan && !nativePlan.admitted) {
        await this.state.audit(delivery.profile, "todoist_phase_b_native_admission_rejected", {
          taskId: task.id, reason: nativePlan.reason,
        });
      }
    }
    // A recurring source without an already verified provider counterpart can
    // never enter the ordinary one-off writer. Native recurrence creation
    // above is the only path that may establish its Calendar master; if that
    // admission is unavailable, leave the Todoist source intact for a later
    // supported repair instead of flattening it into a standalone event.
    if (task.due?.is_recurring && !existingEvent && !pendingAnnualRecovery) {
      return this.state.audit(delivery.profile, "todoist_recurrence_unsupported_rule", {
        taskId: task.id, reason: "verified_native_calendar_master_required",
        nonBlocking: true, existingMirrorPreserved: false, outcome: "source_left_unchanged",
      });
    }
    if (task.due?.is_recurring && !todoistRecurrenceToRrule(task)) {
      return this.state.audit(delivery.profile, "todoist_recurrence_unsupported_rule", {
        taskId: task.id, eventId: existingEvent?.id || mapping?.eventId,
        existingMirrorPreserved: Boolean(existingEvent), outcome: "source_left_unchanged", nonBlocking: true,
      });
    }
    // Even when provider mapping correlation is missing, the Calendar master
    // may retain a verified Todoist ownership marker. Never overwrite/delete
    // that master for a still-unverified Phase B cadence.
    if (phaseBPreview.phaseBFamily && !desiredRrule && existingEvent?.recurrence?.length
      && (isTodoistNativeSeries(mapping)
        || Boolean(existingEvent.extendedProperties?.shared?.todoistRecurrence))) {
      return this.state.audit(delivery.profile, "todoist_recurrence_unsupported_rule", {
        taskId: task.id, eventId: existingEvent.id, ...phaseBPreview,
        reason: "existing_native_series_rule_unverified",
        existingMirrorPreserved: true, outcome: "source_left_unchanged", nonBlocking: true,
      });
    }
    if (!recurringDateEdit && isTodoistNativeSeries(mapping) && mapping?.masterEventId && existingEvent?.recurrence?.length && desiredRrule) {
      const instances = await listBoundedRecurrenceInstances(calendar, existingEvent.id,
        taskDateTime(task) || task.due?.date || mapping.activeEffectiveStart);
      const mappedActive = mapping.activeInstanceId
        ? instances.find((instance) => instance.id === mapping!.activeInstanceId && instance.status !== "cancelled")
        : undefined;
      const active = mappedActive && occurrenceStateMatches(mappedActive, task)
        ? mappedActive
        : selectTodoistCurrentInstance(instances, task);
      if (active && occurrenceStateMatches(active, task) && calendarRecurrenceMatchesTodoist(existingEvent, task) && recurrenceAnchorMatches(existingEvent)) {
        const nextMapping = todoistOwnedMapping(mapping, existingEvent.id, task.id, active);
        await this.persistProviderMapping(nextMapping);
        return this.state.audit(delivery.profile, "todoist_recurrence_active_instance_noop", { taskId: task.id, eventId: existingEvent.id, activeInstanceId: active.id });
      }
    }

    const convertingRecurringMasterToOneOff = Boolean(existingEvent?.recurrence?.length && !task.due?.is_recurring);
    if (!recurringDateEdit && !convertingRecurringMasterToOneOff
      && existingEvent && hasCanonicalState(existingEvent, task)) {
      const todoistRecurring = Boolean(task.due?.is_recurring);
      const todoistRrule = Boolean(desiredRrule && existingEvent.recurrence?.length);
      // A Calendar-owned recurrence may be echoed back by Todoist with an
      // ending-only recurrence phrase that we cannot convert to an RRULE.
      // Preserve its verified master link instead of transferring ownership
      // merely because Todoist marks the due date as recurring.
      const preservedCalendarMapping = isCalendarNativeSeries(mapping) && mapping?.masterEventId ? mapping : undefined;
      let active: CalendarEvent | undefined;
      if (todoistRrule) {
        const instances = await listBoundedRecurrenceInstances(calendar, existingEvent.id,
          taskDateTime(task) || task.due?.date || mapping?.activeEffectiveStart);
        const mappedActive = mapping?.activeInstanceId
          ? instances.find((instance) => instance.id === mapping!.activeInstanceId && instance.status !== "cancelled")
          : undefined;
        active = mappedActive && occurrenceStateMatches(mappedActive, task)
          ? mappedActive
          : selectTodoistCurrentInstance(instances, task);
      }
      if (pendingAnnualRecovery && (existingEvent.status!=="confirmed"
        || (pendingAnnualRecovery.sourcePolicy==="standalone"
          ? Boolean(existingEvent.recurrence?.length || existingEvent.recurringEventId || todoistRecurring)
          : !todoistRrule || !active || !occurrenceStateMatches(active,task)
            || !calendarRecurrenceMatchesTodoist(existingEvent,task)))) {
        return this.state.audit(delivery.profile,"todoist_cancelled_annual_projection_instance_unverified",{
          taskId:task.id,eventId:existingEvent.id,
        });
      }
      const nextMapping: Mapping = {
        ...(preservedCalendarMapping || {}),
        profile: delivery.profile,
        eventId: existingEvent.id,
        taskId: task.id,
        projectId: task.project_id || mapping?.projectId,
        projectCommentId: mapping?.projectCommentId,
        mappingRevision: mapping?.mappingRevision,
        recurrenceId: existingEvent.recurringEventId,
        seriesId: preservedCalendarMapping ? preservedCalendarMapping.seriesId : todoistRecurring ? task.id : undefined,
        masterEventId: preservedCalendarMapping ? preservedCalendarMapping.masterEventId : todoistRrule ? existingEvent.id : undefined,
        activeInstanceId: preservedCalendarMapping ? preservedCalendarMapping.activeInstanceId : todoistRrule ? active?.id : todoistRecurring ? existingEvent.id : undefined,
        originalStart: preservedCalendarMapping ? preservedCalendarMapping.originalStart : todoistRrule ? (active ? recurrenceOriginalStart(active) : mapping?.originalStart) : todoistRecurring ? recurrenceOriginalStart(existingEvent) : undefined,
        activeEffectiveStart: preservedCalendarMapping ? preservedCalendarMapping.activeEffectiveStart : todoistRrule ? (active ? eventEffectiveStart(active) : mapping?.activeEffectiveStart) : todoistRecurring ? eventEffectiveStart(existingEvent) : undefined,
        ...(existingEvent.extendedProperties?.shared?.todoistPhaseBVersion === "1" ? { todoistPhaseBVersion: 1 as const } : {}),
        updatedAt: new Date().toISOString(),
      };
      await persistDeterministicPairMapping(nextMapping);
      if (pendingAnnualRecovery) await this.state.completeCancelledAnnualRecovery?.(delivery.profile,task.id,existingEvent.id);
      // Only the verified uncompletion path can withdraw completion markers.
      return this.state.audit(delivery.profile, "todoist_noop_canonical_state", {
        taskId: task.id, eventId: existingEvent.id, ...phaseBPreview,
      });
    }
    // Re-read the authoritative source immediately before the provider POST.
    // A redelivered webhook must not project a superseded task revision.
    if (pendingAnnualRecovery) {
      const source = await todoist.getTask(task.id);
      if (!source || source.is_completed || source.is_deleted || source.completed_at
        || !recoveryReceiptMatchesTask(pendingAnnualRecovery,source)
        || recoverySourceFingerprint(source)!==recoverySourceFingerprint(task)) {
        return this.state.audit(delivery.profile,"todoist_cancelled_recovery_source_changed_prewrite",{
          taskId:task.id,
        });
      }
    }
    const event = toCalendarEvent(task, existingEvent, !recurringDateEdit);
    if (pendingAnnualRecovery?.candidateEventId) {
      if (mapping?.eventId && mapping.eventId!==pendingAnnualRecovery.candidateEventId) {
        return this.state.audit(delivery.profile,"todoist_cancelled_recovery_unapproved_counterpart",{
          taskId:task.id,
        });
      }
      event.id=pendingAnnualRecovery.candidateEventId;
      event.extendedProperties ||= {};
      event.extendedProperties.shared ||= {};
      event.extendedProperties.shared.syncRecoveryFingerprint=pendingAnnualRecovery.sourceFingerprint!;
    }
    const creatingDeterministicStandalone = Boolean(deterministicStandaloneId && !existingEvent && !mapping);
    if (creatingDeterministicStandalone) event.id = deterministicStandaloneId!;
    let stored:CalendarEvent;
    try {
      stored=await calendar.upsertEvent(event, existingEvent?.id || mapping?.eventId);
    } catch (error) {
      if (creatingDeterministicStandalone) {
        if (Number((error as { status?: number }).status) === 409) {
          try {
            const exact = await calendar.getEvent(deterministicStandaloneId!);
            const shared = exact.extendedProperties?.shared || {};
            if (exact.id === deterministicStandaloneId && exact.status !== "cancelled"
              && !exact.recurrence?.length && !exact.recurringEventId
              && shared.taskId === task.id
              && (!shared.syncProfile || shared.syncProfile === delivery.profile)
              && (!shared.syncCalendarId || shared.syncCalendarId === profiles[delivery.profile].calendarId)) {
              stored = exact;
            } else {
              throw new Error("Deterministic Calendar event ID is owned by a different object");
            }
          } catch (readbackError) {
            if (readbackError instanceof Error
              && readbackError.message === "Deterministic Calendar event ID is owned by a different object") throw readbackError;
            throw new SafeProviderReplayError(
              `Calendar creation needs retry for Todoist task ${task.id}`,
              { cause: readbackError },
            );
          }
        } else {
          throw new SafeProviderReplayError(
            `Calendar creation needs retry for Todoist task ${task.id}`,
            { cause: error },
          );
        }
      } else {
        if (deterministicStandaloneId) {
          throw new SafeProviderReplayError(
            `Calendar update needs retry for Todoist task ${task.id}`,
            { cause: error },
          );
        }
        if (!pendingAnnualRecovery?.candidateEventId || Number((error as {status?:number}).status)!==409)
          throw error;
        // A lost response cannot justify a second provider identity. A 409
        // can only adopt the exact receipt-owned, confirmed canonical object.
        const found=await calendar.getEvent(pendingAnnualRecovery.candidateEventId);
        if (found.id!==pendingAnnualRecovery.candidateEventId || found.status!=="confirmed"
          || found.extendedProperties?.shared?.taskId!==task.id
          || found.extendedProperties?.shared?.syncRecoveryFingerprint!==pendingAnnualRecovery.sourceFingerprint
          || !hasCanonicalState(found,task)) {
          return this.state.audit(delivery.profile,"todoist_cancelled_recovery_duplicate_id_conflict",{taskId:task.id});
        }
        stored=found;
      }
    }
    // Count the Calendar write before any readback can return or retry. A
    // failed recurrence verification may issue a second conditional rollback.
    try { await this.state.recordMutation(delivery.profile); }
    catch (error) {
      if (!deterministicStandaloneId) throw error;
      throw new SafeProviderReplayError(
        `Calendar mutation state recording needs retry for Todoist task ${task.id}`,
        { cause: error },
      );
    }
    const todoistRecurring = Boolean(task.due?.is_recurring);
    let verifiedStored = stored;
    if (todoistRecurring) {
      verifiedStored = await calendar.getEvent(stored.id);
      const phaseBNative = verifiedStored.extendedProperties?.shared?.todoistPhaseBVersion === "1"
        && verifiedStored.extendedProperties.shared.taskId === task.id;
      const recurrenceVerified = desiredRrule
        ? Boolean(calendarRuleMatches(verifiedStored, desiredRrule))
        : phaseBNative && Boolean(verifiedStored.recurrence?.length);
      if (!recurrenceVerified) {
        let rollback = "not_attempted";
        try {
          if (existingEvent?.id === stored.id && verifiedStored.etag) {
            await calendar.upsertEventIfUnchanged(existingEvent, stored.id, verifiedStored.etag);
            rollback = "previous_event_restored";
          } else if (!existingEvent && verifiedStored.etag) {
            await calendar.deleteEventIfUnchanged(stored.id, verifiedStored.etag);
            rollback = "created_event_deleted";
          }
          if (rollback !== "not_attempted") await this.state.recordMutation(delivery.profile);
        } catch {
          rollback = "failed";
        }
        await this.state.audit(delivery.profile, "todoist_recurrence_calendar_readback_mismatch", {
          taskId: task.id, eventId: verifiedStored.id, expectedRrule: desiredRrule,
          observedRecurrence: verifiedStored.recurrence || [], rollback,
        });
        throw new Error(`Calendar did not retain recurring projection for task ${task.id}`);
      }
    } else if (existingEvent?.recurrence?.length) {
      verifiedStored = await calendar.getEvent(stored.id);
      const shared = verifiedStored.extendedProperties?.shared || {};
      const staleRecurrenceMetadata = [
        "syncSeriesId", "syncMasterEventId", "syncActiveInstanceId", "syncOriginalStart",
        "syncActiveEffectiveStart", "syncProgressVersion", "syncCompletedThrough",
        "syncTodoistPhaseBVersion", "todoistRecurrence", "todoistAnchorStart", "todoistAnchorEnd",
        "todoistAnchorAllDay", "todoistAnchorTimeZone", "todoistTemplateSummary",
        "todoistTemplateDescription", "todoistPhaseBVersion",
      ].filter((property) => shared[property] !== undefined);
      if (verifiedStored.id !== existingEvent.id || verifiedStored.recurrence?.length || staleRecurrenceMetadata.length) {
        await this.state.audit(delivery.profile, "todoist_recurrence_to_one_off_readback_mismatch", {
          taskId: task.id, eventId: verifiedStored.id,
          observedRecurrence: verifiedStored.recurrence || [], staleRecurrenceMetadata,
        });
        throw new Error(`Calendar did not retain one-off conversion for task ${task.id}`);
      }
    }
    const todoistRrule = Boolean(verifiedStored.recurrence?.length);
    let active: CalendarEvent | undefined;
    if (todoistRrule) {
      const instances = await listBoundedRecurrenceInstances(calendar, verifiedStored.id,
        taskDateTime(task) || task.due?.date || mapping?.activeEffectiveStart);
      active = selectTodoistCurrentInstance(instances, task);
      if (!active) {
        await this.state.audit(delivery.profile, "todoist_recurrence_calendar_instance_unresolved", {
          taskId: task.id, eventId: verifiedStored.id,
          reason: "active_instance_not_visible_after_verified_master",
          outcome: "retryable", masterPreserved: true,
        });
        // A confirmed master with the requested RRULE is already a valid
        // provider write. Instance listings can lag that write, so keep the
        // master and let the bounded delivery retry finish its mapping once
        // Calendar exposes the current occurrence.
        throw new SafeProviderReplayError(
          `Calendar has not exposed a matching active instance for Todoist task ${task.id}`,
        );
      }
    }
    if (todoistSeriesRuleEdit) {
      const afterExceptions = beforeSeriesExceptions && calendar.listExplicitSeriesExceptions
        ? await calendar.listExplicitSeriesExceptions(stored.id)
        : undefined;
      const shared = verifiedStored.extendedProperties?.shared;
      const identityVerified = verifiedStored.id === mapping!.masterEventId
        && verifiedStored.status === "confirmed"
        && shared?.taskId === task.id
        && calendarRuleMatches(verifiedStored, desiredRrule!)
        && shared.todoistRecurrence === todoistRecurrenceKey(task)
        && Boolean(active && occurrenceStateMatches(active, task));
      const exceptionsVerified = beforeSeriesExceptions === undefined
        || afterExceptions !== undefined
          && explicitExceptionFingerprint(beforeSeriesExceptions) === explicitExceptionFingerprint(afterExceptions);
      if (!identityVerified || !exceptionsVerified) {
        return this.state.audit(delivery.profile, "todoist_series_rule_edit_readback_mismatch", {
          taskId: task.id, eventId: stored.id, expectedRule: desiredRrule,
          identityVerified, exceptionsVerified,
        });
      }
    }
    if (pendingAnnualRecovery && (
      (pendingAnnualRecovery.candidateEventId && (verifiedStored.id!==pendingAnnualRecovery.candidateEventId
        || verifiedStored.extendedProperties?.shared?.syncRecoveryFingerprint!==pendingAnnualRecovery.sourceFingerprint))
      || verifiedStored.status!=="confirmed"
      || (pendingAnnualRecovery.sourcePolicy==="standalone"
        ? Boolean(verifiedStored.recurrence?.length || verifiedStored.recurringEventId || todoistRecurring || !hasCanonicalState(verifiedStored,task))
        : !todoistRrule || !active || !occurrenceStateMatches(active,task)
          || !calendarRecurrenceMatchesTodoist(verifiedStored,task)))) {
      return this.state.audit(delivery.profile,"todoist_cancelled_annual_projection_instance_unverified",{
        taskId:task.id,eventId:verifiedStored.id,
      });
    }
    const nextMapping: Mapping = {
      profile: delivery.profile,
      eventId: verifiedStored.id,
      taskId: task.id,
      projectId: task.project_id || mapping?.projectId,
      projectCommentId: mapping?.projectCommentId,
      mappingRevision: mapping?.mappingRevision,
      recurrenceId: verifiedStored.recurringEventId,
      seriesId: todoistRecurring ? task.id : undefined,
      masterEventId: todoistRrule ? verifiedStored.id : undefined,
      activeInstanceId: todoistRrule ? active?.id : undefined,
      originalStart: todoistRrule ? (active ? recurrenceOriginalStart(active) : recurrenceOriginalStart(verifiedStored)) : undefined,
      activeEffectiveStart: todoistRrule ? (active ? eventEffectiveStart(active) : undefined) : undefined,
      ...(stored.extendedProperties?.shared?.todoistPhaseBVersion === "1" ? { todoistPhaseBVersion: 1 as const } : {}),
      updatedAt: new Date().toISOString(),
    };
    await persistDeterministicPairMapping(nextMapping);
    if (pendingAnnualRecovery) await this.state.completeCancelledAnnualRecovery?.(delivery.profile,task.id,stored.id);
    await this.state.audit(delivery.profile, mapping ? "todoist_updated_calendar" : "todoist_created_calendar", {
      taskId: task.id,
      eventId: verifiedStored.id,
      recurrenceProjection: todoistRrule ? "rrule" : "none",
      activeInstanceId: active?.id,
      recurrenceReanchored: recurringDateEdit && todoistRrule,
      ...phaseBPreview,
    });
    } finally {
      if (writeFence) await this.state.endTodoistCalendarWrite?.(task.id, writeFence);
    }
  }

  private async processOrphan(delivery: Delivery): Promise<void> {
    const orphan = delivery.orphan;
    if (!orphan) return;
    const completedProjection = await this.getCompletedProjection(delivery.profile, orphan.eventId);
    if (completedProjection) {
      return this.state.audit(delivery.profile, "orphan_completed_projection_retained", { ...orphan, completedAt: completedProjection.completedAt });
    }
    const { calendar, todoist } = await this.clients(delivery.profile);
    try {
      await todoist.getTask(orphan.taskId);
      return this.state.audit(delivery.profile, "orphan_recheck_recovered", orphan);
    } catch (error) {
      if ((error as { status?: number }).status !== 404) throw error;
    }
    const mapping = await this.providerMappingByEvent(delivery.profile, orphan.eventId, todoist);
    if (!mapping || mapping.taskId !== orphan.taskId) {
      await this.state.audit(delivery.profile, "orphan_recheck_mapping_changed", {
        ...orphan,
        mappedTaskId: mapping?.taskId,
      });
      return;
    }

    let alreadyDeleted = false;
    try {
      await calendar.deleteEvent(orphan.eventId);
    } catch (error) {
      if (calendarResourceAlreadyDeleted(error)) {
        alreadyDeleted = true;
      } else {
        // An unclassified 410 on DELETE is not by itself proof of deletion.
        // Read exactly this event: 404, a deleted/cancelled resource, or 410
        // from events.get confirms it is gone without replaying a mutation.
        if (Number((error as { status?: number }).status) !== 410) throw error;
        let existing: CalendarEvent | undefined;
        try {
          existing = await calendar.getEvent(orphan.eventId);
        } catch (readError) {
          if (!calendarEventGoneOnDirectRead(readError)) throw readError;
          alreadyDeleted = true;
        }
        // A still-live event (or any other unexpected state) must not have
        // its mapping silently discarded; quarantine it for operator review.
        if (existing?.status === "cancelled") alreadyDeleted = true;
        else if (existing) throw error;
      }
    }
    // Both exact provider reads have now established terminal absence. Retire
    // the provider-native correlation only after that proof so a retry can
    // still identify the same pair if Calendar deletion fails or is ambiguous.
    await deleteMappingComments(todoist, mapping);
    await this.purgeDeletedPair({profile:delivery.profile,taskId:mapping.taskId,
      eventIds:[mapping.eventId,mapping.masterEventId,mapping.activeInstanceId].filter((id):id is string=>Boolean(id)),
      seriesIds:[mapping.seriesId,mapping.masterEventId].filter((id):id is string=>Boolean(id))});
    await this.state.recordMutation?.(delivery.profile);
    await this.state.audit(delivery.profile, "orphan_confirmed_deleted", {
      ...orphan,
      alreadyDeleted,
    });
  }
}
