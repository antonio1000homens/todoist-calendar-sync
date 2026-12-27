import type { CalendarEvent, TodoistTask } from "./types.js";
import {
  classifyCalendarRule, classifyTodoistRule, recurrenceCadenceMatchesAtDate,
  recurrenceCivilAnchor, recurrenceIncludesDate, parseTodoistStartBoundary, todoistRuleExpression,
  type RecurrenceSemantics,
} from "./recurrence-semantics.js";
import {
  calendarPhaseCCandidate, calendarPhaseCInstancesConform,
  matchesCalendarPhaseCTask, type CalendarPhaseCCandidate,
} from "./calendar-todoist-phase-c.js";

export function isPhaseCNativeCandidate(master: CalendarEvent, timeZone = master.start?.timeZone): boolean {
  const candidate = calendarPhaseCCandidate(master, timeZone);
  if (candidate.reason !== "provider_readback_required" || !candidate.semantic) return false;
  // Actual Todoist completion readback: "every 29, 30, 31" advanced from
  // 2027-01-31 to 2027-02-28, whereas RFC5545 skips February entirely.
  // Prevent false native equivalence for end-of-month semantics, including
  // simple monthly intervals anchored on an absent February date.
  if (candidate.family === "multi_month_day"
    && candidate.semantic.byMonthDay?.some((day) => day > 28)) return false;
  if (candidate.family === "monthly_interval"
    && Number(candidate.semantic.startDate.slice(-2)) > 28) return false;
  return true;
}

export interface CalendarOwnedTodoistRecurrence {
  dueString: string;
  endDate?: string;
  /** Canonical RRULE semantics plus its verified DTSTART/timezone context. */
  semantic?: RecurrenceSemantics;
  weekday?: string;
  weekdays?: string[];
  rule: string;
  /** Native Todoist cadence; omitted for legacy finite-weekly rules. */
  frequency?: "daily" | "weekly" | "monthly" | "yearly";
  interval?: number;
  dayOfMonth?: number;
  monthDays?: number[];
  monthlyOrdinal?: number;
  month?: number;
  months?: number[];
  time?: string;
  startDate?: string;
  /** Phase C verified provider candidate; never a recurrence-owner transfer. */
  phaseCCandidate?: CalendarPhaseCCandidate;
}

export interface CalendarOwnedRecurringTaskReadback {
  matches: boolean;
  expected: {
    frequency: "daily" | "weekly" | "monthly" | "yearly";
    interval?: number;
    weekday?: string;
    weekdays?: string[];
    monthDays?: number[];
    dayOfMonth?: number;
    monthlyOrdinal?: number;
    month?: number;
    months?: number[];
    time?: string;
    startDate?: string;
    endDate?: string;
  };
  observed: {
    recurring: boolean;
    dueDate?: string;
    recurrenceParsed: boolean;
    frequency?: "daily" | "weekly" | "monthly" | "yearly";
    interval?: number;
    weekday?: string;
    weekdays?: string[];
    monthDays?: number[];
    dayOfMonth?: number;
    monthlyOrdinal?: number;
    month?: number;
    months?: number[];
    time?: string;
    startDate?: string;
    endDate?: string;
    startYearOmitted?: boolean;
    endYearOmitted?: boolean;
  };
}

const weekdayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const longMonthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const weekdayCodes: Record<string, string> = { SU: "Sunday", MO: "Monday", TU: "Tuesday", WE: "Wednesday", TH: "Thursday", FR: "Friday", SA: "Saturday" };
const ordinalWords = ["first", "second", "third", "fourth", "fifth"];
const ordinalLabels = ["1st", "2nd", "3rd", "4th", "5th"];

/** Civil Gregorian dates; a fifth weekday does not exist in every month. */
function matchingMonthlyWeekday(date: string, weekday: string, position: number): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m || (position !== -1 && (position < 1 || position > 5))) return false;
  const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day
    || weekdayNames[d.getUTCDay()] !== weekday) return false;
  return position === -1 ? day + 7 > new Date(Date.UTC(year, month, 0)).getUTCDate()
    : Math.floor((day - 1) / 7) + 1 === position;
}

const weekdayLookup = new Map(weekdayNames.flatMap((name) => [[name.toLowerCase(), name], [name.slice(0, 3).toLowerCase(), name]]));
const monthLookup = new Map(monthNames.flatMap((name, index) => [
  [name.toLowerCase(), index + 1],
  [longMonthNames[index].toLowerCase(), index + 1],
]));

interface ParsedDate {
  day: number;
  month: number;
  year?: number;
}

interface ParsedWeeklySchedule {
  weekday: string;
  time?: string;
  start: ParsedDate;
  end: ParsedDate;
}

type WeeklyPhraseKind = "starting_ending" | "starting_on_ending_on" | "from_until" | "starting_only" | "ending_only" | "other";

interface WeeklyScheduleParseDiagnostics {
  phraseKind: WeeklyPhraseKind;
  weekdayRecognized: boolean;
  startDateParsed: boolean;
  endDateParsed: boolean;
  timePresent: boolean;
  timeParsed: boolean;
}

interface WeeklyScheduleParseResult {
  schedule?: ParsedWeeklySchedule;
  diagnostics: WeeklyScheduleParseDiagnostics;
}

function parseNaturalDate(value: string): ParsedDate | undefined {
  const normalized = value.trim().toLowerCase().replace(/,/g, "").replace(/(\d)(st|nd|rd|th)\b/g, "$1");
  const iso = normalized.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) return { year: Number(iso[1]), month: Number(iso[2]), day: Number(iso[3]) };
  const dayFirst = normalized.match(/^(\d{1,2})\s+([a-z]+)(?:\s+(\d{4}))?$/);
  const monthFirst = normalized.match(/^([a-z]+)\s+(\d{1,2})(?:\s+(\d{4}))?$/);
  const match = dayFirst || monthFirst;
  if (!match) return undefined;
  const day = Number(dayFirst ? match[1] : match[2]);
  const monthText = (dayFirst ? match[2] : match[1]).replace(/\.$/, "");
  const month = monthLookup.get(monthText);
  const yearText = dayFirst ? match[3] : match[3];
  const year = yearText ? Number(yearText) : undefined;
  if (!month || day < 1 || day > 31 || (year !== undefined && (!Number.isInteger(year) || year < 1))) return undefined;
  return { day, month, ...(year ? { year } : {}) };
}

function parseTime(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const match = value.trim().toLowerCase().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/);
  if (!match) return undefined;
  let hour = Number(match[1]);
  const minute = Number(match[2] || "0");
  if (minute > 59) return undefined;
  if (match[3]) {
    if (hour < 1 || hour > 12) return undefined;
    hour = (hour % 12) + (match[3] === "pm" ? 12 : 0);
  } else if (hour > 23) return undefined;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function parseWeeklyScheduleDetailed(value: string | undefined, currentDueDate?: string, timeZone?: string): WeeklyScheduleParseResult {
  const emptyDiagnostics: WeeklyScheduleParseDiagnostics = {
    phraseKind: "other", weekdayRecognized: false,
    startDateParsed: false, endDateParsed: false, timePresent: false, timeParsed: true,
  };
  if (!value) return { diagnostics: emptyDiagnostics };
  const normalized = value.trim().replace(/\s+/g, " ");
  const weekdayMatch = normalized.match(/^every\s+([a-z]+)\b/i);
  const weekday = weekdayMatch ? weekdayLookup.get(weekdayMatch[1].toLowerCase()) : undefined;
  const hasStarting = /\bstarting\b/i.test(normalized);
  const hasEnding = /\bending\b/i.test(normalized);
  const hasFrom = /\bfrom\b/i.test(normalized);
  const hasUntil = /\b(?:until|to)\b/i.test(normalized);
  const startEndMatch = normalized.match(/\bstarting\s+(on\s+)?[\s\S]+?\s+(?:and\s+)?ending\s+(on\s+)?/i);
  const phraseKind: WeeklyPhraseKind = hasStarting && hasEnding
    ? (startEndMatch?.[1] || startEndMatch?.[2] ? "starting_on_ending_on" : "starting_ending")
    : hasFrom && hasUntil ? "from_until"
      : hasStarting ? "starting_only"
        : hasEnding ? "ending_only" : "other";
  const beforeDates = normalized.split(/\b(?:starting|from)\b/i, 1)[0];
  const timePresent = Boolean(weekdayMatch && /\bat\b/i.test(beforeDates.slice(weekdayMatch[0].length)));
  const timeCandidate = timePresent
    ? beforeDates.slice(weekdayMatch?.[0].length || 0).match(/\bat\s+(.+)$/i)?.[1]?.trim()
    : undefined;
  const parsedTime = timeCandidate ? parseTime(timeCandidate) : undefined;
  const match = normalized.match(/^every\s+([a-z]+)(?:\s+at\s+(.+?))?\s+starting\s+(.+?)\s+(?:and\s+)?ending\s+(.+)$/i);
  // Todoist normalizes some finite rules to an ending-only phrase. Its Help
  // Center defines that form as starting today and ending inclusively; the
  // API's due.date is the current iteration, so use that date as the anchor.
  // All-day Calendar tasks use a date-only due value. Timed Todoist tasks can
  // return a local datetime in `due.date`; its calendar date is safe to use as
  // the anchor because the caller verifies the provider and Calendar zones.
  const endingOnly = normalized.match(/^every\s+([a-z]+)(?:\s+at\s+(.+?))?\s+ending\s+(.+)$/i);
  const localDueMatch = currentDueDate?.match(/^(\d{4}-\d{2}-\d{2})(?:$|T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$)/);
  const zonedDueMatch = currentDueDate?.match(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i);
  let currentDueText = localDueMatch?.[1];
  if (!currentDueText && zonedDueMatch && timeZone) {
    const instant = new Date(currentDueDate!);
    if (Number.isFinite(instant.getTime())) {
      try {
        const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
          timeZone, year: "numeric", month: "2-digit", day: "2-digit",
        }).formatToParts(instant).filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
        currentDueText = `${parts.year}-${parts.month}-${parts.day}`;
      } catch {
        // An invalid or unavailable zone must fail closed rather than throw.
      }
    }
  }
  const currentDue = currentDueText
    && new Date(`${currentDueText}T00:00:00Z`).toISOString().slice(0, 10) === currentDueText
    ? parseNaturalDate(currentDueText) : undefined;
  const endingOnlyEnd = endingOnly ? parseNaturalDate(endingOnly[3]) : undefined;
  const startText = match?.[3];
  const endText = match?.[4];
  const boundedDates = normalized.match(/\b(?:starting|from)\s+(.+?)\s+(?:and\s+)?(?:ending|until|to)\s+(.+)$/i);
  const parseDateCandidate = (candidate: string | undefined): ParsedDate | undefined => candidate
    ? parseNaturalDate(candidate.trim().replace(/^on\s+/i, ""))
    : undefined;
  const start = parseDateCandidate(boundedDates?.[1] || startText);
  const end = parseDateCandidate(boundedDates?.[2] || endText);
  const time = match?.[2] === undefined ? undefined : parseTime(match[2]);
  const diagnostics: WeeklyScheduleParseDiagnostics = {
    phraseKind,
    weekdayRecognized: Boolean(weekday),
    startDateParsed: Boolean(phraseKind === "ending_only" ? currentDue : start),
    endDateParsed: Boolean(phraseKind === "ending_only" ? endingOnlyEnd : end),
    timePresent,
    timeParsed: phraseKind === "ending_only"
      ? !endingOnly || endingOnly[2] === undefined || Boolean(parseTime(endingOnly[2]))
      : !timePresent || Boolean(parsedTime),
  };
  if (phraseKind === "ending_only") {
    const endingWeekday = endingOnly ? weekdayLookup.get(endingOnly[1].toLowerCase()) : undefined;
    const endingTime = endingOnly?.[2] === undefined ? undefined : parseTime(endingOnly[2]);
    if (!endingOnly || !endingWeekday || !currentDue || !endingOnlyEnd
      || (endingOnly[2] !== undefined && !endingTime)) return { diagnostics };
    return { schedule: { weekday: endingWeekday, ...(endingTime ? { time: endingTime } : {}), start: currentDue, end: endingOnlyEnd }, diagnostics };
  }
  if (!match || !weekday || !start || !end || (match[2] !== undefined && !time)) return { diagnostics };
  return { schedule: { weekday, ...(time ? { time } : {}), start, end }, diagnostics };
}

function parseWeeklySchedule(value: string | undefined): ParsedWeeklySchedule | undefined {
  return parseWeeklyScheduleDetailed(value).schedule;
}

function sameDate(expected: ParsedDate, observed: ParsedDate, allowYearOmission: boolean): boolean {
  return expected.day === observed.day && expected.month === observed.month
    && (observed.year === expected.year || (allowYearOmission && observed.year === undefined));
}

function endingOnlyAnchorMatchesSeries(expected: ParsedWeeklySchedule, observed: ParsedWeeklySchedule): boolean {
  if (expected.start.year === undefined || expected.end.year === undefined || observed.start.year === undefined) return false;
  const dateOrdinal = (date: ParsedDate): number | undefined => {
    if (date.year === undefined) return undefined;
    const value = Date.UTC(date.year, date.month - 1, date.day);
    const roundTrip = new Date(value);
    if (roundTrip.getUTCFullYear() !== date.year || roundTrip.getUTCMonth() !== date.month - 1 || roundTrip.getUTCDate() !== date.day) return undefined;
    return value / 86_400_000;
  };
  const first = dateOrdinal(expected.start);
  const current = dateOrdinal(observed.start);
  const last = dateOrdinal(expected.end);
  if (first === undefined || current === undefined || last === undefined) return false;
  const offset = current - first;
  return offset >= 0 && current <= last && offset % 7 === 0;
}

function scheduleStartMatches(
  expected: ParsedWeeklySchedule,
  observed: ParsedWeeklySchedule,
  allowYearOmission: boolean,
  phraseKind: WeeklyPhraseKind,
): boolean {
  return sameDate(expected.start, observed.start, allowYearOmission)
    || ((phraseKind === "ending_only" || Boolean(expected.end.year && observed.start.year && observed.end.year))
      && endingOnlyAnchorMatchesSeries(expected, observed));
}

function formatParsedDate(date: ParsedDate): string {
  return `${date.year ? `${date.year}-` : ""}${String(date.month).padStart(2, "0")}-${String(date.day).padStart(2, "0")}`;
}

export async function resolveCalendarTimeZone(
  master: CalendarEvent,
  readCalendarTimeZone?: () => Promise<string>,
): Promise<string> {
  const timeZone = master.start?.timeZone || (readCalendarTimeZone ? await readCalendarTimeZone() : undefined);
  if (!timeZone) throw new Error("Calendar timezone is unavailable");
  try { new Intl.DateTimeFormat("en-GB", { timeZone }); }
  catch { throw new Error("Calendar timezone is invalid"); }
  return timeZone;
}

function localParts(value: string, timeZone: string): Record<string, string> {
  const date = value.length === 10 ? new Date(`${value}T00:00:00Z`) : new Date(value);
  const zone = value.length === 10 ? "UTC" : timeZone;
  if (!Number.isFinite(date.getTime())) throw new Error("Calendar recurrence start is not a valid date-time");
  return Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: zone, weekday: "short", day: "numeric", month: "short", year: "numeric",
    ...(value.includes("T") ? { hour: "numeric", minute: "2-digit", hourCycle: "h12" as const } : {}),
  }).formatToParts(date).filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
}

function localDate(value: string, timeZone: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [year, month, day] = value.split("-");
    return `${Number(day)} ${monthNames[Number(month) - 1]} ${year}`;
  }
  const parts = localParts(value, timeZone);
  const month = monthNames.find((name) => name.toLowerCase().startsWith(parts.month.toLowerCase().slice(0, 3))) || parts.month;
  return `${parts.day} ${month} ${parts.year}`;
}

function localIsoDate(value: string, timeZone: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const parts = localParts(value, timeZone);
  const month = monthLookup.get(parts.month.toLowerCase().slice(0, 3));
  const day = Number(parts.day);
  if (!month || !Number.isInteger(day)) throw new Error("Calendar recurrence date is invalid");
  return `${parts.year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Expand a bounded weekly finite subset with an exact native Todoist cadence. */
function finiteWeeklyDates(semantic: RecurrenceSemantics): string[] | undefined {
  if (semantic.frequency !== "WEEKLY" || !Number.isInteger(semantic.interval)
    || semantic.interval < 1 || semantic.interval > 999
    || semantic.byDay && (!semantic.byDay.length || semantic.byDay.some(day => day.length !== 2)
      || new Set(semantic.byDay).size !== semantic.byDay.length)) return undefined;
  const start = Date.parse(`${semantic.startDate}T00:00:00Z`);
  if (!Number.isFinite(start)) return undefined;
  if (semantic.count !== undefined && (semantic.count < 2 || semantic.count > 1000)) return undefined;
  if (semantic.count === undefined && (!semantic.until || semantic.until.length !== 8)) return undefined;
  const until = semantic.until && `${semantic.until.slice(0, 4)}-${semantic.until.slice(4, 6)}-${semantic.until.slice(6, 8)}`;
  const dates: string[] = [];
  for (let offset = 0; offset <= 365_250; offset += 1) {
    const date = new Date(start + offset * 86_400_000).toISOString().slice(0, 10);
    if (until && date > until) break;
    if (recurrenceIncludesDate(semantic, date)) dates.push(date);
    if (semantic.count !== undefined && dates.length === semantic.count) return dates;
    if (dates.length > 1000) return undefined;
  }
  return semantic.count === undefined && dates.length >= 2 ? dates : undefined;
}

/** Only exact, indefinitely repeating Gregorian rules can be expressed with these
 * Todoist natural-language patterns.  Finite non-weekly/UNTIL and exceptional
 * rules deliberately stay on the Calendar-owned rolling mirror path. */
export function nativeCalendarRecurrenceCandidate(master: CalendarEvent, verifiedTimeZone = master.start?.timeZone): boolean {
  if (master.recurrence?.length !== 1) return false;
  const phaseC = calendarPhaseCCandidate(master, verifiedTimeZone);
  // Without the explicit opt-in, these formerly unsupported families must
  // retain their original rolling representation and scanning policy.
  if (phaseC.family) return isPhaseCNativeCandidate(master);
  const start = master.start?.dateTime || master.start?.date;
  if (!start) return false;
  const semantic = classifyCalendarRule(master.recurrence[0], {
    start, timeZone: verifiedTimeZone,
  }).semantic;
  if (!semantic || semantic.count || semantic.until) return false;
  if (semantic.frequency === "DAILY") return semantic.interval <= 999;
  if (semantic.frequency === "WEEKLY") return !semantic.byMonthDay && !semantic.byMonth
    && (semantic.interval === 1 || !semantic.byDay || semantic.byDay.length === 1
      || semantic.interval > 1 && semantic.byDay.length > 1)
    && !semantic.byDay?.some((day) => day.length > 2);
  if (semantic.frequency === "MONTHLY") return !semantic.byMonth && (
    semantic.byDay?.length === 1 && /^(?:-1|[1-5])(?:MO|TU|WE|TH|FR)$/.test(semantic.byDay[0])
      && !semantic.byMonthDay?.length
    || !semantic.byDay?.length && (semantic.byMonthDay?.length || 0) <= 1);
  const months = semantic.byMonth || [];
  const days = semantic.byMonthDay || [];
  const startDay = Number(start.slice(8, 10));
  const startMonth = Number(start.slice(5, 7));
  return semantic.frequency === "YEARLY" && (months.length <= 1 || semantic.interval === 1 && months.length > 1
    && months.every((month) => Number.isInteger(month) && month >= 1 && month <= 12)
    && new Set(months).size === months.length && months.includes(startMonth))
    && days.length <= 1 && (!days.length || days[0] === startDay)
    && (months.length ? months : [startMonth]).every((month) => new Date(Date.UTC(2000, month, 0)).getUTCDate() >= startDay)
    && !(startDay === 29 && (months.length ? months : [startMonth]).includes(2)) && !semantic.byDay?.length;
}

function openCalendarRecurrence(master: CalendarEvent, instances: CalendarEvent[], timeZone: string): CalendarOwnedTodoistRecurrence | undefined {
  if (!nativeCalendarRecurrenceCandidate(master, timeZone)) return undefined;
  const rule = master.recurrence![0];
  const start = master.start?.dateTime || master.start?.date;
  if (!start) return undefined;
  const classified = classifyCalendarRule(rule, { start, timeZone });
  const semantic = classified.semantic;
  if (!semantic || classified.disposition === "unsupported") return undefined;
  const fields: Record<string, string> = {
    FREQ: semantic.frequency,
    ...(semantic.interval !== 1 ? { INTERVAL: String(semantic.interval) } : {}),
    ...(semantic.byDay ? { BYDAY: semantic.byDay.join(",") } : {}),
    ...(semantic.byMonthDay ? { BYMONTHDAY: semantic.byMonthDay.join(",") } : {}),
    ...(semantic.byMonth ? { BYMONTH: semantic.byMonth.join(",") } : {}),
  };
  const interval = fields.INTERVAL === undefined ? 1 : Number(fields.INTERVAL);
  if (!Number.isInteger(interval) || interval < 1 || interval > 999) return undefined;
  // Newly whitelisted Phase C families use exact two-provider-verified phrases.
  // They never bypass the complete exception inventory performed by
  // verifiedCalendarOwnedRecurrence().
  const phaseC = calendarPhaseCCandidate(master, timeZone);
  if (phaseC?.reason === "provider_readback_required" && phaseC.semantic && phaseC.todoistPhrase) {
    if (!calendarPhaseCInstancesConform(master, instances, phaseC, timeZone)) return undefined;
    return {
      rule, semantic: phaseC.semantic, startDate: phaseC.semantic.startDate,
      ...(phaseC.semantic.localTime ? { time: phaseC.semantic.localTime } : {}),
      frequency: phaseC.semantic.frequency === "WEEKLY" ? "weekly" : "monthly",
      dueString: phaseC.todoistPhrase + " starting " + localDate(start, timeZone),
      phaseCCandidate: phaseC,
    };
  }
  let parts: Record<string, string>;
  try { parts = localParts(start, timeZone); } catch { return undefined; }
  const weekday = weekdayNames.find((name) => name.toLowerCase().startsWith(parts.weekday.toLowerCase()));
  // en-GB abbreviates September as "Sept"; normalize to the three-letter key.
  const month = monthLookup.get(parts.month.toLowerCase().slice(0, 3));
  const day = Number(parts.day);
  if (!weekday || !month || !Number.isInteger(day) || day < 1 || day > 31) return undefined;
  const months: number[] = semantic.byMonth || [month];
  // Do not approximate ordinal weekdays with a fixed day of month.
  const time = parts.hour ? parseTime(`${parts.hour}:${parts.minute}${(parts.dayPeriod || "").toLowerCase()}`) : undefined;
  if (parts.hour && !time) return undefined;
  const timePhrase = parts.hour ? ` at ${parts.hour}:${parts.minute}${(parts.dayPeriod || "").toLowerCase()}` : "";
  const monthlyDay = fields.FREQ === "MONTHLY" ? fields.BYDAY?.match(/^(-1|[1-5])(MO|TU|WE|TH|FR)$/) : undefined;
  const position = monthlyDay ? Number(monthlyDay[1]) : undefined;
  if (fields.FREQ === "MONTHLY" && fields.BYDAY && (position === undefined
    || (position !== -1 && (position < 1 || position > 5))
    || !monthlyDay || weekdayCodes[monthlyDay[2]] !== weekday || fields.BYMONTHDAY || fields.BYMONTH)) return undefined;
  // A provider instance's immutable originalStartTime must satisfy the master
  // cadence. Its effective start and metadata may be an explicit occurrence
  // exception; the task keeps the base recurrence and applies that exception
  // only while the occurrence is current.
  const seenInstanceIds = new Set<string>();
  for (const instance of instances.filter((item) => item.recurringEventId === master.id)) {
    if (!instance.id || seenInstanceIds.has(instance.id)
      || (instance.status !== undefined && instance.status !== "confirmed" && instance.status !== "cancelled")) return undefined;
    seenInstanceIds.add(instance.id);
    const original = instance.originalStartTime?.dateTime || instance.originalStartTime?.date;
    if (!original) return undefined;
    if (instance.status !== "cancelled") {
      const effective = instance.start?.dateTime || instance.start?.date;
      const end = instance.end?.dateTime || instance.end?.date;
      const originalIsDate = original.length === 10;
      if (!effective || (effective.length === 10) !== originalIsDate) return undefined;
      const isMoved = originalIsDate ? effective !== original : Date.parse(effective) !== Date.parse(original);
      if (isMoved && (!end || (end.length === 10) !== originalIsDate
        || (originalIsDate ? end <= effective : !Number.isFinite(Date.parse(effective))
          || !Number.isFinite(Date.parse(end)) || Date.parse(end) <= Date.parse(effective)))) return undefined;
    }
    let originalParts: Record<string, string>;
    try { originalParts = localParts(original, timeZone); }
    catch { return undefined; }
    const originalMonth = monthLookup.get(originalParts.month.toLowerCase().slice(0, 3));
    const originalDay = Number(originalParts.day);
    const originalWeekday = weekdayNames.find((name) => name.toLowerCase().startsWith(originalParts.weekday.toLowerCase()));
    if (!originalMonth || !originalWeekday || !Number.isInteger(originalDay)) return undefined;
    if (fields.FREQ === "DAILY") {
      const anchorDate = localIsoDate(start, timeZone);
      const originalDate = localIsoDate(original, timeZone);
      const dayDelta = (Date.parse(`${originalDate}T00:00:00Z`) - Date.parse(`${anchorDate}T00:00:00Z`)) / 86_400_000;
      if (!Number.isInteger(dayDelta) || dayDelta < 0 || dayDelta % interval !== 0) return undefined;
    }
    if (fields.FREQ === "WEEKLY") {
      const allowedWeekdays = semantic.byDay?.map((code) => weekdayCodes[code]) || [weekday];
      if (!allowedWeekdays.includes(originalWeekday)) return undefined;
    }
    if (fields.FREQ === "MONTHLY" && (position !== undefined
      ? !matchingMonthlyWeekday(
        `${originalParts.year}-${String(originalMonth).padStart(2, "0")}-${String(originalDay).padStart(2, "0")}`,
        weekday, position)
      : originalDay !== day)) return undefined;
    if (fields.FREQ === "YEARLY" && (!months.includes(originalMonth) || originalDay !== day)) return undefined;
  }
  const startPhrase = localDate(start, timeZone);
  // The UTC date of an offset timestamp can differ from its Calendar-local day.
  const recurrenceStartIsoDate = `${parts.year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const base = { rule, semantic, startDate: recurrenceStartIsoDate,
    ...(interval > 1 ? { interval } : {}), ...(time ? { time } : {}) };
  if (fields.FREQ === "DAILY") {
    return { ...base, frequency: "daily",
      dueString: `every ${interval > 1 ? `${interval} days` : "day"}${timePhrase} starting ${startPhrase}` };
  }
  if (fields.FREQ === "WEEKLY") {
    const byDays = semantic.byDay?.map((code) => weekdayCodes[code]);
    const weekdays = byDays?.length ? byDays : [weekday];
    if (fields.BYMONTH || fields.BYMONTHDAY || weekdays.some((value) => !value)
      || !weekdays.includes(weekday)) return undefined;
    const weekdayPhrase = weekdays.join(", ");
    const intervalPhrase = interval > 1
      ? `${interval} weeks${weekdays.length > 1 ? ` on ${weekdayPhrase}` : ""}`
      : weekdayPhrase;
    return { ...base, frequency: "weekly", ...(weekdays.length === 1 ? { weekday } : {}),
      ...(weekdays.length > 1 ? { weekdays } : {}),
      dueString: `every ${intervalPhrase}${timePhrase} starting ${startPhrase}` };
  }
  if (fields.FREQ === "MONTHLY") {
    if (position !== undefined) {
      if (interval > 1) return undefined;
      return { ...base, frequency: "monthly", weekday, monthlyOrdinal: position,
        dueString: `every ${position === -1 ? "last" : ordinalLabels[position - 1]} ${weekday}${timePhrase} starting ${startPhrase}` };
    }
    if (fields.BYDAY || fields.BYSETPOS || fields.BYMONTH || day > 28
      || (fields.BYMONTHDAY && fields.BYMONTHDAY !== String(day))) return undefined;
    return { ...base, frequency: "monthly", dayOfMonth: day,
      dueString: `every ${interval > 1 ? `${interval} months` : `${day}${day % 100 >= 11 && day % 100 <= 13 ? "th" : day % 10 === 1 ? "st" : day % 10 === 2 ? "nd" : day % 10 === 3 ? "rd" : "th"}`}${timePhrase} starting ${startPhrase}` };
  }
  if (fields.FREQ === "YEARLY") {
    if (fields.BYDAY || (day === 29 && months.includes(2))
      || (fields.BYMONTHDAY && fields.BYMONTHDAY !== String(day))) return undefined;
    const monthList = months.length > 1 ? months.map((value) =>
      `${day} ${new Intl.DateTimeFormat("en", { month: "short", timeZone: "UTC" }).format(new Date(Date.UTC(2020, value - 1, 1)))}`).join(", ") : undefined;
    return { ...base, frequency: "yearly", dayOfMonth: day, month: months.length === 1 ? month : undefined,
      ...(months.length > 1 ? { months } : {}),
      // The date in the starting clause anchors month/day. Todoist's REST
      // update endpoint accepts this explicit cadence, while `every 15 Mar`
      // can return HTTP 200 and silently remove a past-start task's due.
      dueString: monthList ? `every ${monthList}${timePhrase} starting ${startPhrase}`
        : `every ${interval > 1 ? `${interval} years` : "year"}${timePhrase} starting ${startPhrase}` };
  }
  return undefined;
}

/** Parse Todoist's normalized, possibly start-date-free representation.
 * Only a single cadence is accepted; unrecognized modifiers fail closed. */
function parseOpenTodoistRule(value: string | undefined, task: TodoistTask, verifiedTimeZone?: string): {
  frequency: "daily" | "weekly" | "monthly" | "yearly"; interval?: number; weekday?: string; weekdays?: string[];
  dayOfMonth?: number; monthDays?: number[]; monthlyOrdinal?: number; month?: number; months?: number[]; time?: string; start?: ParsedDate;
  end?: ParsedDate; semantic: RecurrenceSemantics;
} | undefined {
  if (!value) return undefined;
  const normalized = value.trim().replace(/\s+/g, " ");
  const boundary = parseTodoistStartBoundary(normalized);
  if (boundary.invalid) return undefined;
  const expression = boundary.expression;
  const start = boundary.startDate ? parseNaturalDate(boundary.startDate)
    : boundary.startMonthDay ? parseNaturalDate(boundary.startMonthDay.slice(3) + " " + monthNames[Number(boundary.startMonthDay.slice(0, 2)) - 1])
      : undefined;
  if (boundary.hasBoundary && !start) return undefined;
  const ending = /\s+(?:and\s+)?(?:ending|until)\s+(.+)$/i.exec(normalized);
  const end = ending ? parseNaturalDate(ending[1]) : undefined;
  if (ending && !end) return undefined;
  const dueAnchor = task.due?.datetime || task.due?.date;
  if (!dueAnchor) return undefined;
  const anchor = recurrenceCivilAnchor(dueAnchor, verifiedTimeZone);
  if (!anchor) return undefined;
  const classification = classifyTodoistRule(expression, { start: dueAnchor, timeZone: verifiedTimeZone });
  const baseSemantic = classification.semantic;
  if (!baseSemantic) return undefined;
  const semantic = end?.year ? { ...baseSemantic,
    until: `${end.year}${String(end.month).padStart(2, "0")}${String(end.day).padStart(2, "0")}` } : baseSemantic;
  const frequency = semantic.frequency.toLowerCase() as "daily" | "weekly" | "monthly" | "yearly";
  const byDay = semantic.byDay?.length === 1 ? semantic.byDay[0] : undefined;
  const ordinal = byDay && /^(-1|[1-5])(?:MO|TU|WE|TH|FR)$/.exec(byDay);
  const weekdayCode = ordinal ? byDay!.slice(ordinal[1].length) : byDay;
  const weekday = weekdayCode ? weekdayCodes[weekdayCode] : undefined;
  const weekdays = semantic.byDay?.length && semantic.byDay.length > 1
    ? semantic.byDay.map(code => weekdayCodes[code]) : undefined;
  const monthDays = semantic.byMonthDay?.length && semantic.byMonthDay.length > 1
    ? semantic.byMonthDay : undefined;
  if (semantic.byDay?.length && (!weekday && !weekdays?.length || weekdays?.some(day => !day))) return undefined;
  const months = semantic.byMonth?.length && semantic.byMonth.length > 1 ? semantic.byMonth : undefined;
  const month = semantic.byMonth?.length === 1 ? semantic.byMonth[0]
    : months ? undefined : Number(anchor.date.slice(5, 7));
  const dayOfMonth = semantic.byMonthDay?.length === 1 ? semantic.byMonthDay[0]
    : monthDays ? undefined : Number(anchor.date.slice(8, 10));
  if (frequency === "yearly" && (months || [month]).includes(2) && dayOfMonth === 29) return undefined;
  return {
    frequency,
    ...(semantic.interval > 1 ? { interval: semantic.interval } : {}),
    ...(frequency === "weekly" && !weekdays ? { weekday: weekday || weekdayNames[new Date(anchor.date + "T00:00:00Z").getUTCDay()] } : {}),
    ...(weekdays?.length ? { weekdays } : {}),
    ...(monthDays ? { monthDays } : {}),
    ...(frequency === "monthly" && ordinal ? { weekday, monthlyOrdinal: Number(ordinal[1]) } : {}),
    ...(frequency === "monthly" && !ordinal ? { dayOfMonth } : {}),
    ...(frequency === "yearly" ? { ...(month ? { month } : {}), dayOfMonth } : {}),
    ...(frequency === "yearly" && months ? { months } : {}),
    ...(semantic.localTime ? { time: semantic.localTime } : anchor.time ? { time: anchor.time } : {}),
    ...(start ? { start } : {}),
    ...(end ? { end } : {}),
    semantic,
  };
}

function openRuleMatches(
  task: TodoistTask,
  recurrence: CalendarOwnedTodoistRecurrence,
  verifiedTimeZone?: string,
  occurrence?: CalendarEvent,
): { matches: boolean; ruleMatches: boolean; parsed: ReturnType<typeof parseOpenTodoistRule> } {
  const occurrenceAnchor = occurrence?.originalStartTime?.dateTime || occurrence?.originalStartTime?.date;
  const ruleTask = occurrenceAnchor ? {
    ...task,
    due: { ...task.due, ...(occurrenceAnchor.includes("T")
      ? { datetime: occurrenceAnchor } : { date: occurrenceAnchor }) },
  } : task;
  const parsed = parseOpenTodoistRule(task.due?.string, ruleTask, verifiedTimeZone);
  const expectedStart = recurrence.startDate ? parseNaturalDate(recurrence.startDate) : undefined;
  const anchor = parsed?.start;
  // DTSTART is the immutable Calendar cadence anchor. A provider may retain
  // a later, explicitly projected start after a historical series is first
  // mirrored. Validate that start independently instead of demanding equality
  // with the master date. Never accept a future or off-phase explicit start.
  const originalStartMatches = Boolean(expectedStart && anchor && anchor.day === expectedStart.day
    && anchor.month === expectedStart.month && (!anchor.year || anchor.year === expectedStart.year));
  const due = occurrence?.originalStartTime?.dateTime || occurrence?.originalStartTime?.date
    || occurrence?.start?.dateTime || occurrence?.start?.date
    || task.due?.date || task.due?.datetime;
  // Todoist can return UTC/offset datetimes that fall on the previous local
  // day. Use an independently verified Calendar/Todoist zone to check cadence.
  let currentDay: string | undefined;
  if (due && /^\d{4}-\d{2}-\d{2}$/.test(due)) currentDay = due;
  else if (due && /^\d{4}-\d{2}-\d{2}T/.test(due)) {
    if (/Z|[+-]\d{2}:?\d{2}$/i.test(due)) {
      if (verifiedTimeZone) {
        const instant = new Date(due);
        if (Number.isFinite(instant.getTime())) {
          try {
            const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
              timeZone: verifiedTimeZone, year: "numeric", month: "2-digit", day: "2-digit",
            }).formatToParts(instant).filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
            currentDay = `${parts.year}-${parts.month}-${parts.day}`;
          } catch { /* Invalid zones cannot prove a recurrence. */ }
        }
      }
    } else if (verifiedTimeZone) currentDay = due.slice(0, 10);
  }
  const expectedCadenceDate = Boolean(currentDay && recurrence.semantic
    && recurrenceIncludesDate(recurrence.semantic, currentDay));
  const projectedStartMatches = Boolean(anchor && recurrence.semantic && currentDay && (() => {
    // A yearless provider normalization can refer to a prior eligible
    // occurrence, so try the bounded range between original and active years.
    const first = anchor.year || Number(recurrence.semantic!.startDate.slice(0, 4));
    const last = anchor.year || Number(currentDay!.slice(0, 4));
    for (let year = first; year <= last; year++) {
      const candidate = formatParsedDate({ ...anchor, year });
      if (candidate <= currentDay! && recurrenceIncludesDate(recurrence.semantic!, candidate)) return true;
    }
    return false;
  })());
  const correctStart = !anchor || originalStartMatches || projectedStartMatches;
  // Provider due time and zone are semantic readback, not just phrase text.
  const zoneMatches = !task.due?.timezone || task.due.timezone === verifiedTimeZone;
  const dueValue = task.due?.datetime || task.due?.date;
  const timeValue = occurrence?.originalStartTime?.dateTime || occurrence?.originalStartTime?.date
    || occurrence?.start?.dateTime || occurrence?.start?.date || dueValue;
  let observedTime: string | undefined;
  if (timeValue?.includes("T") && verifiedTimeZone) {
    if (/Z|[+-]\d{2}:?\d{2}$/i.test(timeValue)) {
      const instant = new Date(timeValue);
      if (Number.isFinite(instant.getTime())) {
        try {
          const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
            timeZone: verifiedTimeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23",
          }).formatToParts(instant).filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
          observedTime = `${parts.hour}:${parts.minute}`;
        } catch { /* Invalid zone fails closed. */ }
      }
    } else observedTime = timeValue.slice(11, 16);
  }
  const timeMatches = recurrence.time ? observedTime === recurrence.time : Boolean(timeValue && !timeValue.includes("T"));
  const semanticMatch = Boolean(recurrence.semantic && parsed?.semantic && currentDay
    && recurrenceCadenceMatchesAtDate(recurrence.semantic, parsed.semantic, currentDay));
  const expectedEnd = recurrence.endDate ? parseNaturalDate(recurrence.endDate) : undefined;
  const endMatches = recurrence.endDate ? Boolean(expectedEnd && parsed?.end
    && sameDate(expectedEnd, parsed.end, true)) : !parsed?.end;
  const ruleMatches = Boolean(task.due?.is_recurring && parsed && correctStart && expectedCadenceDate && zoneMatches && timeMatches
    && endMatches
    && semanticMatch
    && parsed.frequency === recurrence.frequency
    && parsed.interval === recurrence.interval
    && parsed.weekday === recurrence.weekday
    && JSON.stringify(parsed.weekdays || []) === JSON.stringify(recurrence.weekdays || [])
    && parsed.monthlyOrdinal === recurrence.monthlyOrdinal
    && parsed.dayOfMonth === recurrence.dayOfMonth
    && JSON.stringify(parsed.monthDays || []) === JSON.stringify(recurrence.monthDays || [])
    && parsed.month === recurrence.month
    && JSON.stringify(parsed.months || []) === JSON.stringify(recurrence.months || [])
    && parsed.time === recurrence.time);
  return { parsed, ruleMatches, matches: ruleMatches && (occurrence ? true : expectedCadenceDate) };
}

/**
 * A bounded instances expansion cannot prove that an open-ended series has no
 * exceptions elsewhere. Require Google's complete explicit exception inventory
 * before creating or maintaining a native Todoist recurrence. Preserve valid
 * cancellations and overrides by their immutable originalStartTime; the sync
 * worker applies them when each occurrence becomes current.
 */
export async function verifiedCalendarOwnedRecurrence(
  master: CalendarEvent,
  instances: CalendarEvent[],
  timeZone: string,
  listExplicitSeriesExceptions?: (masterId: string) => Promise<CalendarEvent[]>,
): Promise<CalendarOwnedTodoistRecurrence | undefined> {
  if (!nativeCalendarRecurrenceCandidate(master, timeZone) && !finiteCalendarRuleCandidate(master, timeZone)) {
    return calendarOwnedTodoistRecurrence(master, instances, timeZone);
  }
  // A finite supported rule plus a fully paginated instances endpoint is itself a
  // complete inventory, including canceled exceptions. Open-ended series need
  // the dedicated exception list because a bounded range cannot prove there
  // are no exceptions outside it.
  if (finiteCalendarRuleCandidate(master, timeZone)) return calendarOwnedTodoistRecurrence(master, instances, timeZone);
  if (!listExplicitSeriesExceptions) return undefined;
  const exceptions = await listExplicitSeriesExceptions(master.id);
  const exceptionById = new Map<string, CalendarEvent>();
  for (const item of exceptions) {
    if (item.recurringEventId !== master.id || !item.id || !item.originalStartTime
      || (item.status !== "confirmed" && item.status !== "cancelled") || exceptionById.has(item.id)) return undefined;
    if (item.status === "confirmed") {
      const start = item.start?.dateTime || item.start?.date;
      const end = item.end?.dateTime || item.end?.date;
      if (!start || !end || (start.length === 10) !== (end.length === 10)
        || (start.length === 10 ? end <= start : !Number.isFinite(Date.parse(start))
          || !Number.isFinite(Date.parse(end)) || Date.parse(end) <= Date.parse(start))) return undefined;
    }
    exceptionById.set(item.id, item);
  }
  const sameStart = (left?: { date?: string; dateTime?: string }, right?: { date?: string; dateTime?: string }): boolean => {
    if (!left || !right) return left === right;
    if (left.date !== undefined || right.date !== undefined) return left.date === right.date;
    const a = Date.parse(left.dateTime || ""), b = Date.parse(right.dateTime || "");
    return Number.isFinite(a) && Number.isFinite(b) && a === b;
  };
  const sameDuration = (
    leftStart?: { date?: string; dateTime?: string }, leftEnd?: { date?: string; dateTime?: string },
    rightStart?: { date?: string; dateTime?: string }, rightEnd?: { date?: string; dateTime?: string },
  ): boolean => {
    if (!leftEnd) return true;
    if (!leftStart || !rightStart || !rightEnd) return false;
    const values = [leftStart.dateTime || leftStart.date, leftEnd.dateTime || leftEnd.date,
      rightStart.dateTime || rightStart.date, rightEnd.dateTime || rightEnd.date];
    if (values.some((value) => !value) || values.some((value) => value!.length === 10) !== values.every((value) => value!.length === 10)) return false;
    const parsed = values.map((value) => Date.parse(value!));
    return parsed.every(Number.isFinite) && parsed[1] - parsed[0] === parsed[3] - parsed[2];
  };
  const sameOverride = (item: CalendarEvent): boolean => item.status === "cancelled"
    || !sameStart(item.originalStartTime, item.start)
    || !sameDuration(master.start, master.end, item.start, item.end)
    || (item.summary !== undefined && item.summary !== (master.summary || ""))
    || (item.description !== undefined && item.description !== (master.description || ""));
  const boundedById = new Map(instances.filter((item) => item.recurringEventId === master.id && item.id)
    .map((item) => [item.id!, item]));
  for (const item of boundedById.values()) {
    if (sameOverride(item) && !exceptionById.has(item.id!)) return undefined;
    const explicit = exceptionById.get(item.id!);
    if (explicit && (explicit.status !== item.status
      || !sameStart(explicit.originalStartTime, item.originalStartTime)
      || (explicit.start && !sameStart(explicit.start, item.start))
      || (explicit.end && !sameStart(explicit.end, item.end))
      || (explicit.summary !== undefined && explicit.summary !== item.summary)
      || (explicit.description !== undefined && explicit.description !== item.description))) return undefined;
  }
  const combined = new Map<string, CalendarEvent>();
  for (const item of [...exceptions, ...instances]) {
    if (item.recurringEventId === master.id && item.id) combined.set(item.id, item);
  }
  return calendarOwnedTodoistRecurrence(master, [...combined.values()], timeZone);
}

export function finiteWeeklyCalendarRuleCandidate(master: CalendarEvent, verifiedTimeZone = master.start?.timeZone): boolean {
  const semantic = finiteCalendarSemantic(master, verifiedTimeZone);
  return Boolean(semantic?.frequency === "WEEKLY" && semantic.interval === 1
    && (!semantic.byDay || semantic.byDay.length === 1 && semantic.byDay[0].length === 2));
}

/** Finite RRULE subset with an exact Todoist native cadence and bounded expansion. */
export function finiteCalendarRuleCandidate(master: CalendarEvent, verifiedTimeZone = master.start?.timeZone): boolean {
  return Boolean(finiteCalendarSemantic(master, verifiedTimeZone));
}

function finiteCalendarSemantic(master: CalendarEvent, verifiedTimeZone?: string): RecurrenceSemantics | undefined {
  if (master.recurrence?.length !== 1) return undefined;
  const start = master.start?.dateTime || master.start?.date;
  if (!start) return undefined;
  const semantic = classifyCalendarRule(master.recurrence[0], {
    start, timeZone: verifiedTimeZone,
  }).semantic;
  if (!semantic || !(semantic.count !== undefined && semantic.count >= 2 && semantic.count <= 1000
    || semantic.until !== undefined && !semantic.localTime) || semantic.interval > 999) return undefined;
  let anchor: Record<string, string>;
  try { anchor = localParts(start, verifiedTimeZone || "UTC"); } catch { return undefined; }
  const anchorDay = Number(anchor.day);
  const anchorMonth = monthLookup.get(anchor.month.toLowerCase().slice(0, 3));
  const byMonthDays = semantic.byMonthDay || [];
  const ordinalWeekday = semantic.frequency === "MONTHLY" && semantic.interval === 1
    && !semantic.byMonth && !semantic.byMonthDay && semantic.byDay?.length === 1
    ? /^(-1|[1-5])(MO|TU|WE|TH|FR)$/.exec(semantic.byDay[0]) : undefined;
  const monthlyDates = semantic.frequency === "MONTHLY" && semantic.interval === 1
    && !semantic.byMonth && !semantic.byDay && byMonthDays.length >= 2
    && byMonthDays.every(day => day >= 1 && day <= 28)
    && byMonthDays.includes(anchorDay);
  const annualMonths = semantic.byMonth || [];
  const simple = semantic.frequency === "DAILY" && !semantic.byDay && !semantic.byMonthDay && !semantic.byMonth
    || semantic.frequency === "WEEKLY" && semantic.interval >= 1 && semantic.interval <= 999
      && (!semantic.byDay || semantic.byDay.length > 0 && semantic.byDay.every(day => day.length === 2
        && Boolean(weekdayCodes[day])) && new Set(semantic.byDay).size === semantic.byDay.length)
    || semantic.frequency === "MONTHLY" && !semantic.byMonth && anchorDay <= 28
      && !semantic.byDay && (!semantic.byMonthDay || semantic.byMonthDay.length === 1 && semantic.byMonthDay[0] === anchorDay)
    || Boolean(ordinalWeekday)
    || Boolean(monthlyDates)
    || semantic.frequency === "YEARLY" && (annualMonths.length <= 1 || semantic.interval === 1
      && new Set(annualMonths).size === annualMonths.length && annualMonths.every((month) => month >= 1 && month <= 12)
      && annualMonths.includes(anchorMonth!))
      && (!semantic.byMonthDay || semantic.byMonthDay.length === 1 && semantic.byMonthDay[0] === anchorDay)
      && (!annualMonths.length || annualMonths.includes(anchorMonth!))
      && (annualMonths.length ? annualMonths : [anchorMonth!]).every((month) => new Date(Date.UTC(2000, month, 0)).getUTCDate() >= anchorDay)
      && !(anchorDay === 29 && (annualMonths.length ? annualMonths : [anchorMonth]).includes(2)) && !semantic.byDay;
  return simple ? semantic : undefined;
}

/**
 * Convert only finite weekly Google rules to a Todoist recurrence. A caller
 * must verify the Todoist account timezone matches the Calendar timezone.
 * COUNT is represented by its final scheduled date. All-day UNTIL preserves
 * its exact inclusive boundary after the complete finite sequence is verified.
 */
export function calendarOwnedTodoistRecurrence(
  master: CalendarEvent,
  instances: CalendarEvent[],
  timeZone: string,
): CalendarOwnedTodoistRecurrence | undefined {
  if (master.recurrence?.length !== 1) return undefined;
  const open = openCalendarRecurrence(master, instances, timeZone);
  if (open) return open;
  const rule = master.recurrence[0];
  const startValue = master.start?.dateTime || master.start?.date;
  if (!startValue) return undefined;
  const semantic = classifyCalendarRule(rule, { start: startValue, timeZone }).semantic;
  const count = semantic?.count;
  if (!semantic || !finiteCalendarRuleCandidate(master, timeZone)) return undefined;
  const startParts = localParts(startValue, timeZone);
  const startWeekday = weekdayNames.find((name) => name.toLowerCase().startsWith(startParts.weekday.toLowerCase()));
  if (!startWeekday) return undefined;
  const byDay = semantic.byDay;
  const weeklyDays = semantic.frequency === "WEEKLY"
    ? byDay?.map(code => weekdayCodes[code]) : undefined;
  const anchorWeekdayCode = Object.entries(weekdayCodes).find(([, value]) => value === startWeekday)?.[0];
  if (semantic.frequency === "WEEKLY" && (weeklyDays?.some(day => !day)
    || !byDay && !startWeekday || byDay && !byDay.includes(anchorWeekdayCode || ""))) return undefined;
  const weekday = semantic.frequency === "WEEKLY"
    ? weeklyDays?.length === 1 ? weeklyDays[0] : !weeklyDays ? startWeekday : undefined
    : undefined;
  const monthlyOrdinalMatch = semantic.frequency === "MONTHLY" && semantic.byDay?.length === 1
    ? /^(-1|[1-5])(MO|TU|WE|TH|FR)$/.exec(semantic.byDay[0]) : undefined;
  const monthlyOrdinal = monthlyOrdinalMatch ? Number(monthlyOrdinalMatch[1]) : undefined;
  const monthlyWeekday = monthlyOrdinalMatch ? weekdayCodes[monthlyOrdinalMatch[2]] : undefined;
  if (monthlyOrdinalMatch && (!monthlyWeekday || semantic.interval !== 1)) return undefined;
  const monthDays = semantic.frequency === "MONTHLY" && semantic.byMonthDay && semantic.byMonthDay.length > 1
    ? semantic.byMonthDay : undefined;
  if (monthDays && (semantic.interval !== 1 || monthDays.some(day => day < 1 || day > 28))) return undefined;

  // Google returns canceled exceptions in this inventory. They still count
  // toward COUNT and remain scheduled members of UNTIL-bounded series.
  const scheduled = instances
    .filter((event) => event.recurringEventId === master.id)
    .filter((event) => event.originalStartTime?.dateTime || event.originalStartTime?.date)
    .sort((a, b) => (a.originalStartTime?.dateTime || a.originalStartTime?.date || "").localeCompare(b.originalStartTime?.dateTime || b.originalStartTime?.date || ""));
  let endBoundary: string;
  const expectedDates = finiteCalendarDates(semantic);
  if (!expectedDates) return undefined;
  const observedDates = scheduled.map((event) => localIsoDate(
    event.originalStartTime!.dateTime || event.originalStartTime!.date!, timeZone));
  if (scheduled.some((event) => {
    const value = event.originalStartTime?.dateTime || event.originalStartTime?.date;
    if (!value) return true;
    const parts = localParts(value, timeZone);
    return parts.hour !== startParts.hour || parts.minute !== startParts.minute;
  })) return undefined;
  if (count !== undefined) {
    if (scheduled.length !== count || expectedDates.length !== count) return undefined;
    if (expectedDates.some((date, index) => date !== observedDates[index])) return undefined;
    endBoundary = observedDates.at(-1)!;
  } else {
    if (!semantic.until || expectedDates.length < 2 || expectedDates.length > 1000
      || observedDates.length !== expectedDates.length
      || expectedDates.some((date, index) => date !== observedDates[index])) return undefined;
    const digits = semantic.until.slice(0, 8);
    endBoundary = `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
  }
  const end = scheduled.at(-1);
  const endStart = end?.originalStartTime?.dateTime || end?.originalStartTime?.date;
  if (!endStart) return undefined;

  const timeValue = startParts.hour ? parseTime(`${startParts.hour}:${startParts.minute}${(startParts.dayPeriod || "").toLowerCase()}`) : undefined;
  if (startParts.hour && !timeValue) return undefined;
  const timePhrase = startParts.hour ? ` at ${startParts.hour}:${startParts.minute}${(startParts.dayPeriod || "").toLowerCase()}` : "";
  const startDate = localDate(startValue, timeZone);
  const endDate = endBoundary;
  const frequency = semantic.frequency.toLowerCase() as "daily" | "weekly" | "monthly" | "yearly";
  const startDay = Number(startParts.day);
  const startMonth = monthLookup.get(startParts.month.toLowerCase().slice(0, 3));
  const yearlyMonths = semantic.frequency === "YEARLY" ? semantic.byMonth || [startMonth!] : [];
  const annualList = yearlyMonths.length > 1 ? yearlyMonths.map((month) =>
    `${startDay} ${new Intl.DateTimeFormat("en", { month: "short", timeZone: "UTC" }).format(new Date(Date.UTC(2020, month - 1, 1)))}`).join(", ") : undefined;
  const cadence = annualList ? `every ${annualList}`
    : weeklyDays && weeklyDays.length > 1
    ? semantic.interval > 1
      ? `every ${semantic.interval} weeks on ${weeklyDays.join(", ")}`
      : `every ${weeklyDays.map(day => day.slice(0, 3).toLowerCase()).join(", ")}`
    : monthlyOrdinal !== undefined && monthlyWeekday
    ? `every ${monthlyOrdinal === -1 ? "last" : ordinalLabels[monthlyOrdinal - 1]} ${monthlyWeekday}`
    : semantic.frequency === "WEEKLY" ? `every ${weekday}`
    : semantic.frequency === "DAILY" ? `every ${semantic.interval === 1 ? "day" : `${semantic.interval} days`}`
    : monthDays ? `every ${monthDays.join(", ")}`
      : semantic.frequency === "MONTHLY" ? `every ${semantic.interval === 1 ? "month" : `${semantic.interval} months`}`
        : `every ${semantic.interval === 1 ? "year" : `${semantic.interval} years`}`;
  const dueString = `${cadence}${timePhrase} starting ${startDate} and ending ${localDate(endDate, "UTC")}`;
  // Todoist exposes a finite natural-language end date, not Calendar's COUNT.
  // The complete instance inventory proves that the final included date is the
  // same, so compare the equivalent inclusive UNTIL representation on readback.
  const verifiedSemantic = !count || semantic.frequency === "WEEKLY" && (semantic.byDay?.length || 0) <= 1
    ? semantic
    : { ...semantic, count: undefined, until: endBoundary.replace(/-/g, "") };
  return { dueString, endDate, ...(weekday ? { weekday } : {}),
    ...(weeklyDays && weeklyDays.length > 1 ? { weekdays: weeklyDays } : {}),
    ...(monthlyOrdinal !== undefined && monthlyWeekday ? { monthlyOrdinal, weekday: monthlyWeekday } : {}),
    ...(monthDays ? { monthDays } : {}),
    rule, semantic: verifiedSemantic,
    ...(semantic.frequency === "WEEKLY" && !weeklyDays?.length || weeklyDays?.length === 1 ? {} : { frequency }),
    ...(semantic.interval > 1 ? { interval: semantic.interval } : {}),
    ...((semantic.byMonthDay?.length === 1 ? semantic.byMonthDay[0]
      : (semantic.frequency === "MONTHLY" && !monthlyOrdinalMatch && !monthDays || semantic.frequency === "YEARLY" ? startDay : undefined))
      ? { dayOfMonth: semantic.byMonthDay?.[0] || startDay } : {}),
    ...((semantic.byMonth?.[0] || (semantic.frequency === "YEARLY" ? startMonth : undefined))
      ? semantic.byMonth?.length && semantic.byMonth.length > 1 ? { months: semantic.byMonth } : { month: semantic.byMonth?.[0] || startMonth } : {}), time: timeValue,
    startDate: semantic.startDate };
}

function finiteCalendarDates(semantic: RecurrenceSemantics): string[] | undefined {
  if (semantic.frequency === "WEEKLY") return finiteWeeklyDates(semantic);
  const startMs = Date.parse(`${semantic.startDate}T00:00:00Z`);
  if (!Number.isFinite(startMs)) return undefined;
  const dates: string[] = [];
  if (semantic.count !== undefined) {
    if (semantic.count < 2 || semantic.count > 1000) return undefined;
    for (let offset = 0; dates.length < semantic.count && offset <= 365_250; offset += 1) {
      const date = new Date(startMs + offset * 86_400_000).toISOString().slice(0, 10);
      if (recurrenceIncludesDate(semantic, date)) dates.push(date);
    }
    return dates.length === semantic.count ? dates : undefined;
  }
  if (!semantic.until || semantic.until.length !== 8) return undefined;
  const until = `${semantic.until.slice(0, 4)}-${semantic.until.slice(4, 6)}-${semantic.until.slice(6, 8)}`;
  const untilMs = Date.parse(`${until}T00:00:00Z`);
  if (!Number.isFinite(untilMs) || untilMs < startMs || untilMs - startMs > 365_250 * 86_400_000) return undefined;
  for (let ms = startMs; ms <= untilMs; ms += 86_400_000) {
    const date = new Date(ms).toISOString().slice(0, 10);
    if (recurrenceIncludesDate(semantic, date)) dates.push(date);
    if (dates.length > 1000) return undefined;
  }
  return dates.length >= 2 ? dates : undefined;
}

/**
 * Todoist's starting clause takes precedence over the structured due date.
 * Re-anchor an open native projection only at an independently verified,
 * unmodified occurrence of the original RRULE. Keep the master semantic
 * anchor untouched for reverse sync, completion and readback.
 */
function projectionDueString(
  event: CalendarEvent,
  recurrence: CalendarOwnedTodoistRecurrence,
  verifiedTimeZone?: string,
  allowVerifiedFiniteSplitReanchor = false,
): string {
  const semantic = recurrence.semantic;
  const original = event.originalStartTime?.dateTime || event.originalStartTime?.date;
  const effective = event.start?.dateTime || event.start?.date;
  const zone = verifiedTimeZone || semantic?.timeZone;
  if (!semantic || (semantic.count !== undefined && !recurrence.endDate)
    || semantic.until !== undefined && !allowVerifiedFiniteSplitReanchor
    || !original || !effective
    || (original.includes("T") && !zone)) return recurrence.dueString;
  const anchor = recurrenceCivilAnchor(original, zone);
  const active = recurrenceCivilAnchor(effective, zone);
  if (!anchor || !active || anchor.date !== active.date || anchor.time !== active.time
    || anchor.time !== semantic.localTime || anchor.date <= semantic.startDate
    || recurrence.endDate && anchor.date > recurrence.endDate
    || !recurrenceIncludesDate(semantic, anchor.date)) return recurrence.dueString;
  // Keep an existing inclusive end boundary when projecting a supported
  // finite COUNT schedule from its next outstanding Calendar occurrence.
  return recurrence.dueString.replace(/(\s+starting(?:\s+on)?\s+)(.+?)(?=\s+and\s+ending\b|$)/i,
    (_all, prefix: string) => prefix + localDate(original, zone || "UTC"));
}

export function calendarOwnedRecurringTaskPayload(
  event: CalendarEvent,
  recurrence: CalendarOwnedTodoistRecurrence,
  verifiedTimeZone?: string,
  allowVerifiedFiniteSplitReanchor = false,
): Omit<TodoistTask, "id"> {
  const start = event.start || {};
  return {
    content: event.summary || "Untitled calendar event",
    description: event.description || "",
    due: {
      ...(start.dateTime ? { datetime: start.dateTime, ...(verifiedTimeZone || start.timeZone ? { timezone: verifiedTimeZone || start.timeZone } : {}) } : {}),
      ...(start.date ? { date: start.date } : {}),
      string: projectionDueString(event, recurrence, verifiedTimeZone, allowVerifiedFiniteSplitReanchor),
      lang: "en",
      is_recurring: true,
    },
  };
}

export function matchesCalendarOwnedRecurringTask(
  task: TodoistTask,
  event: CalendarEvent,
  recurrence: CalendarOwnedTodoistRecurrence,
  verifiedTimeZone?: string,
): boolean {
  return calendarOwnedRecurringTaskReadback(task, event, recurrence, verifiedTimeZone).matches;
}

export function matchesCalendarOwnedRecurringRule(
  task: TodoistTask,
  recurrence: CalendarOwnedTodoistRecurrence,
  verifiedTimeZone?: string,
): boolean {
  if (recurrence.phaseCCandidate)
    return matchesCalendarPhaseCTask(task, recurrence.phaseCCandidate, recurrence.startDate!, verifiedTimeZone);
  if (recurrence.frequency) return openRuleMatches(task, recurrence, verifiedTimeZone).matches;
  const expected = parseWeeklySchedule(recurrence.dueString);
  const observedParse = parseWeeklyScheduleDetailed(task.due?.string, task.due?.date || task.due?.datetime, verifiedTimeZone);
  const observed = observedParse.schedule;
  const allowYearOmission = Boolean(expected?.start.year && expected.start.year === expected.end.year);
  return Boolean(task.due?.is_recurring && expected && observed
    && expected.weekday === observed.weekday
    && expected.time === observed.time
    && scheduleStartMatches(expected, observed, allowYearOmission, observedParse.diagnostics.phraseKind)
    && sameDate(expected.end, observed.end, allowYearOmission));
}

/**
 * Verify a recurring Todoist rule against a Calendar occurrence while allowing
 * the task's active due value to differ from that occurrence. Calendar-owned
 * occurrence edits can temporarily leave those dates out of step; the rule
 * text still has to match the verified Calendar cadence before Calendar may
 * repair the active date.
 */
/** Detect a native Todoist rule with the same finite weekly cadence but no
 * explicit terminal boundary. Callers preserve the native task and report the
 * boundary mismatch as non-blocking drift; they must not rewrite or flatten it.
 */
export function matchesCalendarOwnedFiniteWeeklyCadenceAtOccurrence(
  task: TodoistTask,
  event: CalendarEvent,
  recurrence: CalendarOwnedTodoistRecurrence,
  verifiedTimeZone?: string,
): boolean {
  if (!task.due?.is_recurring || !recurrence.semantic
    || recurrence.semantic.frequency !== "WEEKLY"
    || !recurrence.semantic.count && !recurrence.semantic.until) return false;
  const original = event.originalStartTime?.dateTime || event.originalStartTime?.date;
  if (!original) return false;
  const boundary = parseTodoistStartBoundary(task.due.string || "");
  if (boundary.invalid) return false;
  const parsed = classifyTodoistRule(todoistRuleExpression(task.due.string || "", boundary), {
    start: original, timeZone: verifiedTimeZone,
  }).semantic;
  if (!parsed || parsed.count || parsed.until) return false;
  const calendarOpen = { ...recurrence.semantic, count: undefined, until: undefined };
  const taskOpen = { ...parsed, count: undefined, until: undefined };
  const anchor = recurrenceCivilAnchor(original, verifiedTimeZone);
  return Boolean(anchor && recurrenceCadenceMatchesAtDate(calendarOpen, taskOpen, anchor.date));
}

export function matchesCalendarOwnedRecurringRuleAtOccurrence(
  task: TodoistTask,
  event: CalendarEvent,
  recurrence: CalendarOwnedTodoistRecurrence,
  verifiedTimeZone?: string,
): boolean {
  if (recurrence.phaseCCandidate)
    return matchesCalendarPhaseCTask(task, recurrence.phaseCCandidate, recurrence.startDate!, verifiedTimeZone);
  if (recurrence.frequency)
    return openRuleMatches(task, recurrence, verifiedTimeZone, event).ruleMatches;
  return matchesCalendarOwnedRecurringRule(task, recurrence, verifiedTimeZone);
}

/**
 * Verify the structured recurrence meaning of Todoist's human-readable due
 * string. Todoist documents `due.string` as a human-readable representation,
 * not an echo of the exact request text. Accept its harmless month/year
 * formatting normalization while requiring cadence and inclusive boundaries
 * to remain the same. Omitted years are resolved against the expected dates;
 * explicit different years remain a mismatch.
 */
export function calendarOwnedRecurringTaskReadback(
  task: TodoistTask,
  event: CalendarEvent,
  recurrence: CalendarOwnedTodoistRecurrence,
  verifiedTimeZone?: string,
): CalendarOwnedRecurringTaskReadback {
  if (recurrence.phaseCCandidate) {
    const candidate = recurrence.phaseCCandidate;
    const matches = matchesCalendarPhaseCTask(task, candidate, recurrence.startDate!, verifiedTimeZone)
      && startsMatchCalendarEvent(event, task, verifiedTimeZone);
    const frequency = recurrence.frequency!;
    return {
      matches,
      expected: { frequency, ...(recurrence.startDate ? { startDate: recurrence.startDate } : {}),
        ...(recurrence.weekdays ? { weekdays: recurrence.weekdays } : {}),
        ...(recurrence.time ? { time: recurrence.time } : {}) },
      observed: { recurring: Boolean(task.due?.is_recurring),
        ...(task.due?.date || task.due?.datetime ? { dueDate: task.due?.date || task.due?.datetime } : {}),
        recurrenceParsed: matchesCalendarPhaseCTask(task, candidate, recurrence.startDate!, verifiedTimeZone),
      },
    };
  }
  if (recurrence.frequency) {
    const { parsed, ruleMatches } = openRuleMatches(task, recurrence, verifiedTimeZone, event);
    return {
      matches: ruleMatches && startsMatchCalendarEvent(event, task, verifiedTimeZone),
      expected: { frequency: recurrence.frequency, ...(recurrence.interval ? { interval: recurrence.interval } : {}), ...(recurrence.weekday ? { weekday: recurrence.weekday } : {}),
        ...(recurrence.weekdays ? { weekdays: recurrence.weekdays } : {}),
        ...(recurrence.dayOfMonth ? { dayOfMonth: recurrence.dayOfMonth } : {}),
        ...(recurrence.monthDays ? { monthDays: recurrence.monthDays } : {}),
        ...(recurrence.monthlyOrdinal !== undefined ? { monthlyOrdinal: recurrence.monthlyOrdinal } : {}),
        ...(recurrence.month ? { month: recurrence.month } : {}),
        ...(recurrence.months ? { months: recurrence.months } : {}),
        ...(recurrence.time ? { time: recurrence.time } : {}),
        ...(recurrence.startDate ? { startDate: recurrence.startDate } : {}),
        ...(recurrence.endDate ? { endDate: recurrence.endDate } : {}) },
      observed: { recurring: Boolean(task.due?.is_recurring),
        ...(task.due?.date || task.due?.datetime ? { dueDate: task.due.date || task.due.datetime } : {}),
        recurrenceParsed: Boolean(parsed),
          ...(parsed ? { frequency: parsed.frequency, ...(parsed.interval ? { interval: parsed.interval } : {}),
          ...(parsed.weekday ? { weekday: parsed.weekday } : {}),
          ...(parsed.weekdays ? { weekdays: parsed.weekdays } : {}),
          ...(parsed.dayOfMonth ? { dayOfMonth: parsed.dayOfMonth } : {}),
          ...(parsed.monthDays ? { monthDays: parsed.monthDays } : {}),
          ...(parsed.monthlyOrdinal !== undefined ? { monthlyOrdinal: parsed.monthlyOrdinal } : {}),
          ...(parsed.month ? { month: parsed.month } : {}),
          ...(parsed.months ? { months: parsed.months } : {}),
          ...(parsed.time ? { time: parsed.time } : {}),
          ...(parsed.start ? { startDate: formatParsedDate(parsed.start) } : {}),
          ...(parsed.end ? { endDate: formatParsedDate(parsed.end) } : {}) } : {}) },
    };
  }
  const expectedSchedule = parseWeeklySchedule(recurrence.dueString);
  const observedParse = parseWeeklyScheduleDetailed(task.due?.string, task.due?.date || task.due?.datetime, verifiedTimeZone);
  const observedSchedule = observedParse.schedule;
  const allowYearOmission = Boolean(expectedSchedule?.start.year
    && expectedSchedule.start.year === expectedSchedule.end.year);
  const expected = {
    frequency: "weekly" as const,
    ...(expectedSchedule ? {
      weekday: expectedSchedule.weekday,
      ...(expectedSchedule.time ? { time: expectedSchedule.time } : {}),
      startDate: formatParsedDate(expectedSchedule.start),
      endDate: formatParsedDate(expectedSchedule.end),
    } : {}),
  };
  const observed = {
    recurring: Boolean(task.due?.is_recurring),
    ...(task.due?.date || task.due?.datetime ? { dueDate: task.due.date || task.due.datetime } : {}),
    recurrenceParsed: Boolean(observedSchedule),
    ...observedParse.diagnostics,
    ...(observedSchedule ? {
      frequency: "weekly" as const,
      weekday: observedSchedule.weekday,
      ...(observedSchedule.time ? { time: observedSchedule.time } : {}),
      startDate: formatParsedDate(observedSchedule.start),
      endDate: formatParsedDate(observedSchedule.end),
      startYearOmitted: observedSchedule.start.year === undefined,
      endYearOmitted: observedSchedule.end.year === undefined,
    } : {}),
  };
  const matches = Boolean(task.due?.is_recurring && expectedSchedule && observedSchedule
    && expectedSchedule.weekday === observedSchedule.weekday
    && expectedSchedule.time === observedSchedule.time
    && scheduleStartMatches(expectedSchedule, observedSchedule, allowYearOmission, observedParse.diagnostics.phraseKind)
    && sameDate(expectedSchedule.end, observedSchedule.end, allowYearOmission)
    && startsMatchCalendarEvent(event, task, verifiedTimeZone));
  return { matches, expected, observed };
}

function startsMatchCalendarEvent(event: CalendarEvent, task: TodoistTask, verifiedTimeZone?: string): boolean {
  if (event.start?.date && task.due?.date) return event.start.date === task.due.date;
  const eventStart = event.start?.dateTime;
  const taskStart = task.due?.datetime || task.due?.date;
  if (!eventStart || !taskStart) return false;
  const localTaskTime = taskStart.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?)(?:\.\d+)?$/);
  if (localTaskTime && !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(taskStart)) {
    const eventTimeZone = event.start?.timeZone;
    if (!verifiedTimeZone || !eventTimeZone || verifiedTimeZone !== eventTimeZone
      || (task.due?.timezone && task.due.timezone !== verifiedTimeZone)) return false;
    const instant = Date.parse(eventStart);
    if (!Number.isFinite(instant)) return false;
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: verifiedTimeZone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    }).formatToParts(new Date(instant));
    const part = (type: string) => parts.find((value) => value.type === type)?.value;
    const eventLocalTime = `${part("year")}-${part("month")}-${part("day")}T${part("hour")}:${part("minute")}:${part("second")}`;
    const taskWallTime = localTaskTime[1].length === 16 ? `${localTaskTime[1]}:00` : localTaskTime[1];
    return eventLocalTime === taskWallTime;
  }
  const left = Date.parse(eventStart);
  const right = Date.parse(taskStart);
  return Number.isFinite(left) && Number.isFinite(right) ? left === right : eventStart.slice(0, 19) === taskStart.slice(0, 19);
}
