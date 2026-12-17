import test from "node:test";
import assert from "node:assert/strict";
import { historicalOccurrenceCompletionIdentity } from "../dist/historical-occurrence-completion.js";

const nowMs = Date.parse("2026-12-04T16:00:00Z");
const mapping = {
  profile: "antonio", projectId: "project", calendarId: "calendar", taskId: "task",
  eventId: "occurrence", projectCommentId: "comment", mappingRevision: 3,
  updatedAt: "2026-10-01T00:00:00Z", recurrenceId: "master", seriesId: "ical",
  masterEventId: "master", originalStart: "2026-10-01T09:00:00Z",
};
const task = { id: "task", project_id: "project", is_completed: true,
  completed_at: "2026-10-01T10:00:00Z", due: { is_recurring: false } };
const occurrence = { id: "occurrence", status: "confirmed", recurringEventId: "master",
  originalStartTime: { dateTime: "2026-10-01T09:00:00Z" }, etag: "occ-v1",
  extendedProperties: { shared: { taskId: "task", syncProfile: "antonio", syncCalendarId: "calendar" } } };
const master = { id: "master", status: "confirmed", iCalUID: "ical", recurrence: ["RRULE:FREQ=WEEKLY"], etag: "master-v1" };

function decide(overrides = {}) {
  return historicalOccurrenceCompletionIdentity({ profile: "antonio", projectId: "project",
    calendarId: "calendar", mapping, task, occurrence, master, nowMs, ...overrides });
}

test("recognizes a completed one-off task attached to an exact historical Calendar occurrence", () => {
  assert.equal(decide(), true);
});

test("legacy recurrence owner labels do not override the exact historical occurrence proof", () => {
  for (const recurrenceOwner of ["calendar", "todoist"]) {
    assert.equal(decide({ mapping: { ...mapping, recurrenceOwner } }), true);
  }
});

test("rejects recurring, reopened, young, and cross-project Todoist task evidence", () => {
  for (const changed of [
    { ...task, due: { is_recurring: true } },
    { ...task, is_completed: false },
    { ...task, completed_at: "2026-12-01T10:00:00Z" },
    { ...task, project_id: "other" },
  ]) assert.equal(decide({ task: changed }), false);
});

test("rejects a changed occurrence, master version, or active master ownership", () => {
  assert.equal(decide({ occurrence: { ...occurrence, etag: undefined, updated: undefined } }), false);
  assert.equal(decide({ occurrence: { ...occurrence, originalStartTime: { dateTime: "2026-10-02T09:00:00Z" } } }), false);
  assert.equal(decide({ master: { ...master, etag: undefined, updated: undefined } }), false);
  assert.equal(decide({ master: { ...master, extendedProperties: { shared: { taskId: "task" } } } }), false);
});
