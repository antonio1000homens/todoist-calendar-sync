import { normalizedDescription, normalizedText, sha256 } from "./security.js";
import {
  classifyCalendarRule, classifyTodoistRule, parseTodoistStartBoundary,
  recurrenceCivilAnchor, recurrenceStartBoundaryMatches, todoistRuleExpression,
} from "./recurrence-semantics.js";
import type { CalendarEvent, Mapping, MirroredMetadataBaseline, ProviderSyncBaseline, TodoistTask } from "./types.js";

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value)
    .sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)]));
  return value;
}

function hash(value: unknown): string {
  return sha256(JSON.stringify(stable(value)));
}

/** Reuse the existing deterministic SHA-256 encoding. Legacy raw description
 * comparisons preserved line breaks; do not reinterpret v1/v2 snapshot
 * hashes (which used normalizedText) as exact description fingerprints. */
export function mirroredMetadataHash(field: "title" | "description", value: unknown): string {
  return hash(field === "title" ? normalizedText(value) : normalizedDescription(value));
}

export function mirroredMetadataBaseline(mapping: Pick<Mapping, "syncedTitle" | "syncedDescription" | "metadataBaseline">): MirroredMetadataBaseline | undefined {
  const title = mapping.syncedTitle !== undefined
    ? mirroredMetadataHash("title", mapping.syncedTitle) : mapping.metadataBaseline?.title;
  const description = mapping.syncedDescription !== undefined
    ? mirroredMetadataHash("description", mapping.syncedDescription) : mapping.metadataBaseline?.description;
  return title !== undefined || description !== undefined ? { version: 1,
    ...(title !== undefined ? { title } : {}), ...(description !== undefined ? { description } : {}) } : undefined;
}

export function mirroredMetadataMatches(mapping: Pick<Mapping, "syncedTitle" | "syncedDescription" | "metadataBaseline">,
  title: unknown, description: unknown): boolean {
  const baseline = mirroredMetadataBaseline(mapping);
  return baseline?.title === mirroredMetadataHash("title", title)
    && baseline?.description === mirroredMetadataHash("description", description);
}

export function hasLegacyRawMetadata(mapping: Pick<Mapping, "syncedTitle" | "syncedDescription">): boolean {
  return mapping.syncedTitle !== undefined || mapping.syncedDescription !== undefined;
}

function normalizedRuleShape(semantic: NonNullable<ReturnType<typeof classifyTodoistRule>["semantic"]>) {
  const date = new Date(semantic.startDate + "T00:00:00Z");
  const weekday = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"][date.getUTCDay()];
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  return [semantic.frequency, semantic.interval,
    semantic.byDay?.length ? semantic.byDay : semantic.frequency === "WEEKLY" ? [weekday] : [],
    semantic.byMonthDay?.length ? semantic.byMonthDay
      : (semantic.frequency === "MONTHLY" || semantic.frequency === "YEARLY") && !semantic.byDay ? [day] : [],
    semantic.byMonth?.length ? semantic.byMonth : semantic.frequency === "YEARLY" ? [month] : [],
    semantic.count || null, semantic.until || null];
}

function recurrenceBoundaryPhase(task: TodoistTask): string | undefined {
  const boundary = parseTodoistStartBoundary(task.due?.string || "");
  if (!boundary.hasBoundary || boundary.invalid) return undefined;
  const due = task.due?.datetime || task.due?.date;
  const boundaryDate = boundary.startDate || (boundary.startMonthDay && due
    ? `${due.slice(0, 4)}-${boundary.startMonthDay}` : undefined);
  if (!boundaryDate) return undefined;
  const rule = classifyTodoistRule(todoistRuleExpression(task.due?.string || "", boundary), {
    start: boundaryDate, timeZone: task.due?.timezone,
  }).semantic;
  if (!rule || rule.interval <= 1) return undefined;
  const [year, month, day] = boundaryDate.split("-").map(Number);
  const dayIndex = Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
  const date = new Date(Date.UTC(year, month - 1, day));
  const phase = rule.frequency === "DAILY" ? dayIndex % rule.interval
    : rule.frequency === "WEEKLY"
      ? Math.floor((dayIndex - ((date.getUTCDay() + 6) % 7)) / 7) % rule.interval
      : rule.frequency === "MONTHLY" ? (year * 12 + month - 1) % rule.interval
        : rule.frequency === "YEARLY" ? year % rule.interval : undefined;
  return phase === undefined ? undefined : `${rule.frequency}:${rule.interval}:${phase}`;
}

function semanticTodoistRecurrence(
  task: TodoistTask, seriesMaster?: CalendarEvent, occurrenceStart?: string, boundaryIndependent = false,
): unknown {
  if (!task.due?.is_recurring) return null;
  const due = task.due.datetime || task.due.date;
  const boundary = parseTodoistStartBoundary(task.due.string || "");
  const boundaryDate = boundary.startDate || (boundary.startMonthDay && due
    ? `${due.slice(0, 4)}-${boundary.startMonthDay}` : undefined);
  const dueTime = due?.includes("T") ? due.slice(due.indexOf("T")) : "";
  const start = boundaryIndependent && boundaryDate
    ? `${boundaryDate}${dueTime}` : occurrenceStart || due;
  if (!start) return normalizedText(task.due.string) || null;
  if (boundary.invalid) return { invalidProjectionBoundary: normalizedText(task.due.string) };
  const parsed = classifyTodoistRule(todoistRuleExpression(task.due.string || "", boundary), {
    start, timeZone: task.due.timezone,
  }).semantic;
  if (!parsed) return normalizedText(task.due.string) || null;
  const anchor = recurrenceCivilAnchor(start, task.due.timezone);
  const boundaryPhase = recurrenceBoundaryPhase(task);
  if (boundary.hasBoundary && !boundaryIndependent) {
    const masterStart = seriesMaster?.start?.dateTime || seriesMaster?.start?.date;
    const calendar = masterStart && seriesMaster?.recurrence?.length === 1
      ? classifyCalendarRule(seriesMaster.recurrence[0], {
        start: masterStart, timeZone: seriesMaster.start?.timeZone || task.due.timezone,
      }).semantic : undefined;
    if (!anchor || !calendar || !recurrenceStartBoundaryMatches(boundary, calendar, anchor.date))
      return { invalidProjectionBoundary: normalizedText(task.due.string) };
  }
  return { rule: normalizedRuleShape(parsed),
    ...(boundaryPhase ? { boundaryPhase } : {}),
    dateOnly: Boolean(anchor && !anchor.time), localTime: parsed.localTime || null,
    timeZone: parsed.timeZone || null };
}

export function todoistMatchesCalendarCadence(task: TodoistTask, master: CalendarEvent, occurrenceStart?: string): boolean {
  if (!task.due?.is_recurring || !master.recurrence || master.recurrence.length !== 1) return false;
  const due = occurrenceStart || task.due.datetime || task.due.date;
  const masterStart = master.start?.dateTime || master.start?.date;
  if (!due || !masterStart) return false;
  const boundary = parseTodoistStartBoundary(task.due.string || "");
  const calendarZone = master.start?.timeZone;
  if (boundary.invalid || (occurrenceStart && calendarZone && task.due.timezone && task.due.timezone !== calendarZone)) return false;
  const anchor = recurrenceCivilAnchor(due, calendarZone || task.due.timezone);
  const calendar = classifyCalendarRule(master.recurrence[0], {
    start: masterStart, timeZone: master.start?.timeZone || task.due.timezone,
  }).semantic;
  const todoist = classifyTodoistRule(todoistRuleExpression(task.due.string || "", boundary), {
    start: due, timeZone: master.start?.timeZone || task.due.timezone,
  }).semantic;
  if (!anchor || !calendar || !todoist
    || !recurrenceStartBoundaryMatches(boundary, calendar, anchor.date)) return false;
  return JSON.stringify({
    rule: normalizedRuleShape(todoist), dateOnly: !todoist.localTime,
    localTime: todoist.localTime || null, timeZone: todoist.timeZone || null,
  }) === JSON.stringify({
    rule: normalizedRuleShape(calendar), dateOnly: !calendar.localTime,
    localTime: calendar.localTime || null, timeZone: calendar.timeZone || null,
  });
}

function semanticCalendarRecurrence(master: CalendarEvent): unknown {
  if (!master.recurrence?.length) return null;
  const start = master.start?.dateTime || master.start?.date;
  if (!start) return [...master.recurrence];
  const context = { start, timeZone: master.start?.timeZone };
  const values = master.recurrence.map((rule) => {
    const parsed = classifyCalendarRule(rule, context).semantic;
    return parsed ? { rule: normalizedRuleShape(parsed),
      dateOnly: !parsed.localTime, localTime: parsed.localTime || null,
      timeZone: parsed.timeZone || null } : rule;
  });
  return values.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

export function sameTodoistOccurrenceCadence(
  previous: TodoistTask, current: TodoistTask, master: CalendarEvent, originalStart: string,
): boolean {
  return Boolean(previous.due?.is_recurring && current.due?.is_recurring && previous.due.string
    && (previous.due.timezone || null) === (current.due.timezone || null)
    && hash(semanticTodoistRecurrence(previous, master, originalStart))
      === hash(semanticTodoistRecurrence(current, master, originalStart)));
}

/** Hash only the minimal state needed to recognize provider edits and echoes. */
export function providerSyncBaseline(
  task: TodoistTask,
  event: CalendarEvent,
  seriesMaster: CalendarEvent = event,
): ProviderSyncBaseline {
  const due = task.due && (task.due.date || task.due.datetime) ? {
    date: task.due.date || null,
    datetime: task.due.datetime || null,
    timezone: task.due.timezone || null,
    isRecurring: Boolean(task.due.is_recurring),
  } : null;
  const start = event.start ? {
    date: event.start.date || null,
    dateTime: event.start.dateTime || null,
    timeZone: event.start.timeZone || null,
  } : null;
  // The current due may be a moved exception. Only an instance of this
  // exact master supplies an immutable occurrence anchor.
  const originalStart = event.recurringEventId === seriesMaster.id
    ? event.originalStartTime?.dateTime || event.originalStartTime?.date : undefined;
  const recurrence = semanticTodoistRecurrence(task, seriesMaster, originalStart);
  const calendarRecurrence = semanticCalendarRecurrence(seriesMaster);
  return {
    version: 2,
    todoist: {
      content: hash(normalizedText(task.content)),
      description: hash(normalizedText(task.description)),
      due: hash(due),
      recurrence: hash(recurrence),
    },
    calendar: {
      status: hash(event.status || "confirmed"),
      summary: hash(normalizedText(event.summary)),
      description: hash(normalizedText(event.description)),
      start: hash(start),
      recurrence: hash(calendarRecurrence),
    },
    updatedAt: new Date().toISOString(),
  };
}

/** Identify which provider changed the recurring rule since the last shared read. */
export function providerRecurrenceChanges(
  task: TodoistTask,
  master: CalendarEvent,
  baseline: ProviderSyncBaseline | undefined,
  occurrence?: { originalStart?: string; activeEffectiveStart?: string },
): { todoistChanged: boolean; calendarChanged: boolean } | undefined {
  if (!baseline?.todoist.recurrence || !baseline.calendar.recurrence) return undefined;
  const todoistRule = baseline.version === 1
    ? task.due?.is_recurring ? normalizedText(task.due.string) || null : null
    : semanticTodoistRecurrence(task, master, occurrence?.originalStart);
  const calendarRule = baseline.version === 1
    ? master.recurrence?.length ? [...master.recurrence] : null
    : semanticCalendarRecurrence(master);
  const calendarChanged = hash(calendarRule) !== baseline.calendar.recurrence;
  let todoistChanged = hash(todoistRule) !== baseline.todoist.recurrence;
  // A changed Calendar DTSTART can invalidate a projected Todoist boundary
  // even though Todoist did not change. Only discount that mismatch when the
  // due and the boundary-independent recurrence shape still match the stored
  // baseline; all Todoist edits and uncertain baselines remain visible.
  if (todoistChanged && calendarChanged && baseline.version === 2
    && baseline.todoist.due === providerSyncBaseline(task, master).todoist.due
    && hash(semanticTodoistRecurrence(task, master, occurrence?.originalStart, true))
      === baseline.todoist.recurrence) todoistChanged = false;
  // Older v2 baselines sometimes hashed a raw start phrase because the
  // semantic parser did not yet understand provider projection boundaries.
  // If Calendar itself is unchanged and the current task proves that exact
  // canonical cadence, treat it as normalization and migrate on convergence.
  if (todoistChanged && !calendarChanged && baseline.version === 2
    && (todoistMatchesCalendarCadence(task, master, occurrence?.originalStart)
      // Existing v2 comments hashed the effective due at the time of sync.
      || Boolean(occurrence?.activeEffectiveStart && baseline.todoist.recurrence
        === hash(semanticTodoistRecurrence(task, master, occurrence.activeEffectiveStart))))) todoistChanged = false;
  return { todoistChanged, calendarChanged };
}
