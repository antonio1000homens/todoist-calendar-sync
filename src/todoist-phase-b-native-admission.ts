/**
 * #290 Phase B: independent admission for NEW Todoist-owned recurrence masters.
 *
 * This function is deliberately pure and read-only. It builds an admission
 * plan for the guarded provider writer, NOT permission to upgrade historical
 * rolling mappings or an existing Calendar series. The reconciler must never
 * invent the initial DTSTART from an already advanced Todoist due date.
 */
import {
  sameLocalOccurrence, todoistPhaseBCandidate, type TodoistPhaseBFamily,
  type TodoistPhaseBAnchor,
} from "./todoist-calendar-phase-b.js";
import { classifyCalendarRule, compareOccurrenceSemantics, occurrenceDates } from "./recurrence-semantics.js";
import { todoistRecurrenceKey } from "./todoist-recurrence.js";
import type { TodoistTask, CalendarEvent } from "./types.js";

export interface TodoistPhaseBInitialEvidence {
  /** Current authenticated Todoist task after webhook admission. */
  source: TodoistTask;
  /** A separately GET-fetched, current version of that exact task. */
  providerReadback: TodoistTask;
  eventName: string;
  /** Ingress receipt for item:added, item:updated or a reconciliation repair. */
  receivedAt: string;
  /** Exact configured Todoist project in the current sync profile. */
  projectId: string;
  calendarTimeZone: string;
  todoistTimeZone: string;
  /** True when a mapping already exists, including rolling history. */
  hasMapping: boolean;
  /** True when a Calendar provider alias for this task already exists. */
  hasCalendarAlias: boolean;
  /** Fail closed for pending replacement/recovery/series split. */
  hasPendingRecovery: boolean;
}

export type TodoistPhaseBAdmission =
  | { admitted: false; reason: string; family?: TodoistPhaseBFamily }
  | { admitted: true; reason: "new_task_anchor_verified"; family: TodoistPhaseBFamily;
      rule: string; anchor: TodoistPhaseBAnchor; readbackWindowStart: string; readbackWindowEnd: string };

function observedDue(task: TodoistTask): string | undefined {
  return task.due?.datetime || task.due?.date;
}

/**
 * A new item uses its recent item:added receipt to prove the original anchor.
 * A supported recurrence repaired later uses the exact current due from a
 * fresh Todoist read as its anchor. In either case we require no existing
 * correlation, no provider alias, and complete caller-side candidate search.
 */
export function admitNewTodoistPhaseBNative(
  e: TodoistPhaseBInitialEvidence,
): TodoistPhaseBAdmission {
  const reject = (reason: string): TodoistPhaseBAdmission => ({ admitted: false, reason });
  const task = e.source;
  const current = e.providerReadback;
  const isNew = e.eventName === "item:added";
  const isRepair = e.eventName === "item:updated";
  if ((!isNew && !isRepair) || e.hasMapping || e.hasCalendarAlias
    || e.hasPendingRecovery)
    return reject("only_unmapped_add_or_update_without_pending_recovery");
  if (!task.id || task.id !== current.id
    || !e.projectId || task.project_id !== e.projectId
    || current.project_id !== e.projectId
    || task.is_deleted || current.is_deleted || task.is_completed || current.is_completed
    || task.completed_at || current.completed_at)
    return reject("source_identity_or_profile_not_verified");
  if (!e.calendarTimeZone || e.calendarTimeZone !== e.todoistTimeZone)
    return reject("timezone_not_verified");
  if (isNew) {
    // A new task must carry a fresh creation receipt so its due is a credible
    // DTSTART rather than an arbitrary point in an old recurrence.
    const observedAt = Date.parse(e.receivedAt);
    const createdAt = Date.parse(task.updated_at || "");
    const currentAt = Date.parse(current.updated_at || "");
    if (![observedAt, createdAt, currentAt].every(Number.isFinite)
      || createdAt > observedAt + 30_000 || observedAt - createdAt > 120_000
      || currentAt < createdAt || currentAt > observedAt + 30_000)
      return reject("fresh_creation_provenance_missing");
  } else if (!task.updated_at || task.updated_at !== current.updated_at) {
    // Repair is only allowed from a current source readback, never from a
    // stale update that could rewind a recurrence or resurrect a changed task.
    return reject("fresh_repair_source_version_missing");
  }
  const due = observedDue(task);
  const liveDue = observedDue(current);
  if (!due || due !== liveDue || !task.due?.is_recurring || !current.due?.is_recurring
    || !todoistRecurrenceKey(task) || todoistRecurrenceKey(task) !== todoistRecurrenceKey(current))
    return reject("todoist_source_rule_or_due_changed");
  const allDay = /^\d{4}-\d{2}-\d{2}$/.test(due);
  // An omitted due timezone means the task uses the Todoist account timezone.
  // The caller has independently read that timezone above and proved it
  // matches the Calendar; explicit fixed-zone dues must match it directly.
  const effectiveDueTimeZone = task.due?.timezone || e.todoistTimeZone;
  if (!allDay && (!effectiveDueTimeZone || effectiveDueTimeZone !== e.calendarTimeZone))
    return reject("timezone_not_verified");
  const anchorDate = candidateAnchorDate(due, e.calendarTimeZone);
  if (!anchorDate) return reject("invalid_or_unverified_due");
  if (isNew && anchorDate < e.receivedAt.slice(0, 10))
    return reject("overdue_original_anchor_not_verified");
  const anchor: TodoistPhaseBAnchor = {
    start: due, source: isNew ? "verified_original_schedule" : "verified_current_schedule",
    timeZone: e.calendarTimeZone,
  };
  const candidate = todoistPhaseBCandidate(current, anchor);
  if (!candidate.family || !candidate.semantic || !candidate.candidateRrule
    || candidate.reason !== "provider_readback_required")
    return { admitted: false, reason: candidate.reason, ...(candidate.family ? {family:candidate.family} : {}) };

  // An anchored Todoist candidate and its canonical Google rule must be
  // equivalent in a bounded series, not just have matching RRULE strings.
  const reverse = classifyCalendarRule(candidate.candidateRrule, {
    start: due, timeZone: e.calendarTimeZone,
  });
  if (!reverse.semantic || !compareOccurrenceSemantics(
    candidate.semantic, reverse.semantic,
  ).equivalent) return { admitted: false, reason: "roundtrip_semantics_mismatch", family: candidate.family };

  const dates = occurrenceDates(candidate.semantic, 3);
  if (dates.length !== 3) return { admitted: false, reason: "three_occurrence_window_unavailable", family: candidate.family };
  const windowStart = addCivilDays(dates[0], -1);
  const windowEnd = addCivilDays(dates[2], 2);

  return { admitted: true, reason: "new_task_anchor_verified",
    family: candidate.family, rule: candidate.candidateRrule, anchor,
    readbackWindowStart: `${windowStart}T00:00:00Z`, readbackWindowEnd: `${windowEnd}T00:00:00Z` };
}

function candidateAnchorDate(value: string, timeZone: string): string | undefined {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return undefined;
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(date).filter(part => part.type !== "literal").map(part => [part.type, part.value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
  } catch { return undefined; }
}

function addCivilDays(value: string, days: number): string {
  const date = new Date(`${value}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** Provider readbacks that a future guarded writer MUST obtain independently
 * after creating a fresh master and BEFORE committing a durable mapping.
 * A successful Calendar HTTP POST is not acceptance evidence by itself.
 */
export interface TodoistPhaseBCalendarReadback {
  master: CalendarEvent;
  instances: CalendarEvent[];
  explicitExceptions: CalendarEvent[];
  /** True only when the complete explicit exception inventory was obtained. */
  exceptionInventoryComplete: boolean;
  /** Independently retrieved Calendar time zone, never guessed from Lambda. */
  calendarTimeZone: string;
}
export interface TodoistPhaseBWriteVerification {
  accepted: boolean;
  reason: string;
}

/** Calendar returns RFC3339 timestamps with an offset even when a timed event
 * was submitted as a floating wall time plus an IANA time zone. The shared
 * property keeps Todoist's original floating representation, so compare its
 * wall-clock value in the independently verified zone instead of comparing
 * the two strings byte-for-byte.
 */
function sameAnchoredEnd(value: string | undefined, end: CalendarEvent["end"], timeZone: string | undefined): boolean {
  const observed = end?.dateTime || end?.date;
  if (!value || !observed) return false;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value) || /^\d{4}-\d{2}-\d{2}$/.test(observed))
    return value === observed;
  if (!timeZone) return false;
  const hasOffset = (input: string) => /(?:Z|[+-]\d{2}:?\d{2})$/i.test(input);
  if (hasOffset(value)) return Date.parse(value) === Date.parse(observed);
  if (!hasOffset(observed)) return value === observed;
  const instant = Date.parse(observed);
  if (!Number.isFinite(instant)) return false;
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    }).formatToParts(instant).filter(part => part.type !== "literal").map(part => [part.type, part.value]));
    const expected = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::(\d{2}))?/.exec(value);
    return Boolean(expected && `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}${expected[3] ? `:${parts.second}` : ""}`
      === `${expected[1]}T${expected[2]}${expected[3] ? `:${expected[3]}` : ""}`);
  } catch { return false; }
}

/** The initial commit gate: exact Calendar readback + three consecutive
 * originalStartTime occurrences + empty complete exception inventory.
 * It intentionally never infers completed Todoist iterations from Calendar.
 */
export function verifyInitialPhaseBCalendarWrite(
  plan: TodoistPhaseBAdmission,
  task: TodoistTask,
  evidence: TodoistPhaseBCalendarReadback,
): TodoistPhaseBWriteVerification {
  const reject = (reason: string): TodoistPhaseBWriteVerification => ({
    accepted: false, reason,
  });
  if (!plan.admitted) return reject("admission_missing");
  const { master, instances, explicitExceptions } = evidence;
  if (!evidence.exceptionInventoryComplete || !Array.isArray(explicitExceptions)
    || explicitExceptions.length !== 0) return reject("exception_inventory_not_empty");
  if (!master.id || !master.etag || master.status !== "confirmed"
    || master.recurringEventId || master.recurrence?.length !== 1
    || !Array.isArray(instances) || instances.length < 3)
    return reject("calendar_master_or_instances_missing");
  const desired = todoistPhaseBCandidate(task, plan.anchor);
  if (!desired.semantic || desired.candidateRrule !== plan.rule)
    return reject("todoist_recurrence_semantics_unavailable");
  const masterStart = master.start;
  const masterEnd = master.end;
  const shared = master.extendedProperties?.shared;
  if (!shared?.todoistRecurrence
    || shared?.todoistPhaseBVersion !== "1"
    || shared?.taskId !== task.id
    || shared?.todoistRecurrence !== todoistRecurrenceKey(task)
    || shared?.todoistAnchorStart !== plan.anchor.start
    || !sameAnchoredEnd(shared?.todoistAnchorEnd, master.end, plan.anchor.timeZone)
    || shared?.todoistAnchorAllDay !== String(/^\d{4}-\d{2}-\d{2}$/.test(plan.anchor.start)))
    return reject("master_identity_or_anchor_drift");
  const allDay = /^\d{4}-\d{2}-\d{2}$/.test(plan.anchor.start);
  if (evidence.calendarTimeZone !== plan.anchor.timeZone
    || (allDay && (masterStart?.date !== plan.anchor.start
      || masterStart.dateTime || masterEnd?.dateTime))
    || (!allDay && (!masterStart?.dateTime || masterStart.date || !masterEnd?.dateTime || masterEnd.date
      || masterStart.timeZone !== plan.anchor.timeZone
      || shared.todoistAnchorTimeZone !== plan.anchor.timeZone
      || !sameLocalOccurrence(masterStart, desired.semantic, desired.semantic.startDate))))
    return reject("calendar_timezone_or_first_occurrence_drift");
  const classified = classifyCalendarRule(master.recurrence[0], {
    start: masterStart!.dateTime || masterStart!.date!, timeZone: evidence.calendarTimeZone,
  });
  if (!classified.semantic || !desired.semantic
    || desired.candidateRrule !== plan.rule
    || classified.canonicalRrule !== plan.rule
    || !compareOccurrenceSemantics(desired.semantic, classified.semantic).equivalent)
    return reject("calendar_rrule_semantics_mismatch");
  const expected = occurrenceDates(desired.semantic, 100);
  const ids = new Set<string>();
  for (let i=0; i<instances.length; i++) {
    const instance = instances[i];
    const original = instance.originalStartTime;
    const expectedDate = expected[i];
    const correctShape = allDay
      ? Boolean(original?.date && !original.dateTime && instance.start?.date && !instance.start.dateTime)
      : Boolean(original?.dateTime && !original.date && instance.start?.dateTime && !instance.start.date);
    if (!instance.id || ids.has(instance.id) || instance.recurringEventId !== master.id
      || instance.status !== "confirmed" || instance.recurrence?.length
      || !correctShape || !expectedDate
      || (allDay
        ? original!.date !== expectedDate || instance.start?.date !== expectedDate
        : !sameLocalOccurrence(original, desired.semantic!, expectedDate)
          || !sameLocalOccurrence(instance.start, desired.semantic!, expectedDate)
          || Boolean(original?.timeZone && original.timeZone !== plan.anchor.timeZone)
          || Boolean(instance.start?.timeZone && instance.start.timeZone !== plan.anchor.timeZone)))
      return reject("calendar_instance_sequence_or_exception_mismatch");
    ids.add(instance.id);
  }
  return { accepted:true, reason:"calendar_provider_readback_verified" };
}
