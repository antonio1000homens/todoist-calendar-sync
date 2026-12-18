import type { CalendarEvent } from "./types.js";

function finiteRule(master: CalendarEvent): boolean {
  const rules = (master.recurrence || []).map((part) => part.trim()).filter((part) => /^RRULE:/i.test(part));
  if (rules.length !== 1) return false;
  const fields = new Map(rules[0].slice(rules[0].indexOf(":") + 1).split(";").map((part) => {
    const separator = part.indexOf("=");
    return separator < 0 ? [part.toUpperCase(), ""] : [part.slice(0, separator).toUpperCase(), part.slice(separator + 1)];
  }));
  const count = fields.get("COUNT");
  const until = fields.get("UNTIL");
  if (count !== undefined) return /^[1-9]\d*$/.test(count);
  if (!until) return false;
  if (/^\d{8}$/.test(until)) {
    const year = Number(until.slice(0, 4)), month = Number(until.slice(4, 6)), day = Number(until.slice(6, 8));
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  }
  if (!/^\d{8}T\d{6}Z$/i.test(until)) return false;
  const date = new Date(`${until.slice(0, 4)}-${until.slice(4, 6)}-${until.slice(6, 8)}T${until.slice(9, 11)}:${until.slice(11, 13)}:${until.slice(13, 15)}Z`);
  return Number.isFinite(date.getTime());
}

/** Whether a Calendar master has one syntactically valid finite RRULE. */
export function hasFiniteCalendarRecurrence(master: CalendarEvent): boolean {
  return finiteRule(master);
}

function localDate(nowMs: number, timeZone: string): string | undefined {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(nowMs);
    const fields = new Map(parts.map((part) => [part.type, part.value]));
    return `${fields.get("year")}-${fields.get("month")}-${fields.get("day")}`;
  } catch {
    return undefined;
  }
}

/** True only when a finite master has a complete, attributable instance inventory and no live future instance. */
export function finiteSeriesHasNoFutureLiveInstances(
  master: CalendarEvent,
  instances: CalendarEvent[],
  nowMs: number,
  timeZone: string,
): boolean {
  if (!master.id || master.status !== "confirmed" || master.recurringEventId || !finiteRule(master)
    || !Array.isArray(instances) || !Number.isFinite(nowMs)) return false;
  const today = localDate(nowMs, timeZone);
  if (!today) return false;
  const seen = new Set<string>();
  for (const instance of instances) {
    if (!instance || !instance.id || seen.has(instance.id) || instance.recurringEventId !== master.id
      || !["confirmed", "cancelled"].includes(instance.status || "")) return false;
    seen.add(instance.id);
    if (instance.status === "cancelled") continue;
    if (instance.start?.date) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(instance.start.date) || instance.start.date > today) return false;
      continue;
    }
    const startMs = Date.parse(instance.start?.dateTime || "");
    if (!Number.isFinite(startMs) || startMs > nowMs) return false;
  }
  return true;
}
