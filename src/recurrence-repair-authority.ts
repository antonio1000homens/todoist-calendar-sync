import { providerRecurrenceChanges, providerSyncBaseline } from "./provider-sync-baseline.js";
import type { CalendarEvent, Mapping, TodoistTask } from "./types.js";

export type RecurrenceRepairDecision = "repair" | "ambiguous" | "converged";

/**
 * Decide whether a mapped Todoist recurrence may be repaired from Calendar.
 * The shared baseline detects independent edits; Calendar progress metadata
 * supplies durable source intent when the Calendar rule itself did not change.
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
  // series use the task ID. This durable provider mapping shape is source
  // evidence and does not depend on the legacy owner label.
  if (mapping.calendarProgressVersion === 1 || mapping.calendarNativeRecurring === true
    || Boolean(mapping.seriesId && mapping.seriesId !== mapping.taskId)) return "repair";
  return "ambiguous";
}
