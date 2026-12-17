import type { GoogleCalendar } from "./providers.js";
import type { CalendarEvent, Mapping } from "./types.js";

function sameStart(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) return false;
  if (left === right) return true;
  return /(?:Z|[+-]\d{2}:\d{2})$/i.test(left) && /(?:Z|[+-]\d{2}:\d{2})$/i.test(right)
    && Number.isFinite(Date.parse(left)) && Date.parse(left) === Date.parse(right);
}

/** Delete or confirm the one exact Calendar occurrence linked to a deleted
 * non-recurring Todoist task. The Calendar master is read for identity only
 * and is never written or deleted here. */
export async function deleteMappedCalendarOccurrence(input: {
  calendar: GoogleCalendar;
  mapping: Mapping;
  taskId: string;
  due?: string;
}): Promise<{ master: CalendarEvent; occurrence: CalendarEvent; alreadyCancelled: boolean }> {
  const { calendar, mapping, taskId } = input;
  const masterId = mapping.masterEventId;
  if (!mapping.seriesId || !masterId || mapping.taskId !== taskId || mapping.seriesId === taskId)
    throw new Error("Calendar occurrence deletion is missing an exact series mapping");
  const master = await calendar.getEvent(masterId);
  if (master.id !== masterId || master.status !== "confirmed" || master.recurringEventId
    || !master.recurrence?.length || mapping.seriesId !== master.iCalUID && mapping.seriesId !== master.id)
    throw new Error("Calendar occurrence deletion master identity could not be verified");

  const dueAnchor = mapping.originalStart || input.due || mapping.syncedDue;
  let occurrenceId = mapping.eventId !== masterId ? mapping.eventId : undefined;
  if (!occurrenceId) {
    if (!dueAnchor || typeof calendar.listInstancesInWindow !== "function")
      throw new Error("Calendar occurrence deletion has no bounded exact-instance lookup");
    const pivot = Date.parse(dueAnchor);
    if (!Number.isFinite(pivot)) throw new Error("Calendar occurrence deletion due anchor is invalid");
    const day = 86_400_000;
    const candidates = (await calendar.listInstancesInWindow(masterId,
      new Date(pivot - day).toISOString(), new Date(pivot + day).toISOString())).filter(event => {
      const originalStart = event.originalStartTime?.dateTime || event.originalStartTime?.date;
      const effectiveStart = event.start?.dateTime || event.start?.date;
      return event.recurringEventId === masterId
        && (sameStart(originalStart, dueAnchor) || sameStart(effectiveStart, dueAnchor));
    });
    if (candidates.length !== 1)
      throw new Error("Deleted Todoist task did not resolve to one exact Calendar occurrence");
    occurrenceId = candidates[0].id;
  }

  const occurrence = await calendar.getEvent(occurrenceId);
  const originalStart = occurrence.originalStartTime?.dateTime || occurrence.originalStartTime?.date;
  const effectiveStart = occurrence.start?.dateTime || occurrence.start?.date;
  const sharedTaskIds = [occurrence.extendedProperties?.shared?.taskId,
    occurrence.extendedProperties?.shared?.syncTaskId].filter((id): id is string => Boolean(id));
  if (occurrence.id !== occurrenceId || occurrence.recurringEventId !== masterId || !originalStart
    || mapping.originalStart && !sameStart(mapping.originalStart, originalStart)
    || mapping.eventId === masterId && dueAnchor
      && !sameStart(dueAnchor, originalStart) && !sameStart(dueAnchor, effectiveStart)
    || sharedTaskIds.some(id => id !== taskId)) {
    throw new Error("Exact Calendar occurrence deletion identity could not be verified");
  }
  if (occurrence.status === "cancelled") return { master, occurrence, alreadyCancelled: true };
  if (occurrence.status !== "confirmed") throw new Error("Calendar occurrence is not in a deletable state");

  await calendar.deleteEvent(occurrence.id).catch((error: unknown) => {
    if (![404, 410].includes(Number((error as { status?: number }).status))) throw error;
  });
  try {
    const readback = await calendar.getEvent(occurrence.id);
    if (readback.id !== occurrence.id || readback.recurringEventId !== masterId || readback.status !== "cancelled")
      throw new Error("Calendar occurrence deletion did not verify");
  } catch (error) {
    if (![404, 410].includes(Number((error as { status?: number }).status))) throw error;
  }
  return { master, occurrence, alreadyCancelled: false };
}
