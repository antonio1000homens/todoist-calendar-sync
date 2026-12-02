import assert from "node:assert/strict";
import test from "node:test";
import {
  calendarResourceAbsent,
  calendarOwnedRecurrenceCorrelationMatches,
  sameProviderInstant,
  recurringCompletionChecks,
  uniqueProjectEventMapping,
  uniqueProjectTaskMapping,
  uniqueProjectTaskMappingForEvent,
  unsupportedCalendarRecurrencePreserved,
} from "../scripts/production-e2e-assertions.mjs";

test("Calendar cleanup treats cancelled resources as deleted", () => {
  assert.equal(calendarResourceAbsent(undefined), true);
  assert.equal(calendarResourceAbsent({ status: "cancelled" }), true);
  assert.equal(calendarResourceAbsent({ status: "confirmed" }), false);
});

test("provider due values compare by instant across serialization formats", () => {
  assert.equal(sameProviderInstant("2026-11-30T15:00:00Z", "2026-11-30T15:00:00.000Z"), true);
  assert.equal(sameProviderInstant("2026-11-30T15:00:00Z", "2026-11-30T16:00:00+01:00"), true);
  assert.equal(sameProviderInstant("2026-11-30T15:00:00Z", "2026-11-30T15:30:00Z"), false);
  assert.equal(sameProviderInstant(undefined, "2026-11-30T15:00:00Z"), false);
});

test("Calendar recurrence correlation uses the active occurrence and explicit master link", () => {
  const event = { extendedProperties: { shared: {
    taskId: "task-1", syncTaskId: "task-1", syncProfile: "antonio", syncCalendarId: "calendar",
    syncEventId: "master-1", syncMasterEventId: "master-1", syncActiveInstanceId: "instance-1",
    syncProgressVersion: "1",
  } } };
  const mapping = { profile: "antonio", calendarId: "calendar", masterEventId: "master-1",
    eventId: "instance-1", activeInstanceId: "instance-1", taskId: "task-1", calendarProgressVersion: 1 };
  assert.equal(calendarOwnedRecurrenceCorrelationMatches({
    event, mapping, profile: "antonio", calendarId: "calendar", masterEventId: "master-1",
  }), true);
  assert.equal(calendarOwnedRecurrenceCorrelationMatches({
    event, mapping: { ...mapping, eventId: "master-1" }, profile: "antonio", calendarId: "calendar", masterEventId: "master-1",
  }), false, "the stored event ID must be the active instance");
});

const rule = "RRULE:FREQ=MONTHLY;BYDAY=MO,TU;BYSETPOS=1";
const title = "[E2E fixture] Unsupported Calendar recurrence";
const passingState = {
  readback: { id: "calendar-master", status: "confirmed", recurrence: [rule] },
  expectedEventId: "calendar-master",
  expectedRule: [rule],
  tasks: [{ content: "Unrelated task" }],
  fixtureTitle: title,
  mapping: undefined,
};

test("unsupported Calendar recurrence acceptance requires the rule and source to remain unprojected", () => {
  assert.equal(unsupportedCalendarRecurrencePreserved(passingState), true);
  assert.equal(unsupportedCalendarRecurrencePreserved({
    ...passingState,
    readback: { recurrence: ["RRULE:FREQ=MONTHLY"] },
  }), false, "Calendar rule was rewritten");
  assert.equal(unsupportedCalendarRecurrencePreserved({
    ...passingState,
    readback: { ...passingState.readback, id: "other-master" },
  }), false, "the readback must be the exact Calendar master");
  assert.equal(unsupportedCalendarRecurrencePreserved({
    ...passingState,
    readback: { ...passingState.readback, status: "cancelled" },
  }), false, "a cancelled master does not prove the source was preserved");
  assert.equal(unsupportedCalendarRecurrencePreserved({
    ...passingState,
    tasks: [...passingState.tasks, { content: title }],
  }), false, "a flattened or native Todoist mirror was created");
  assert.equal(unsupportedCalendarRecurrencePreserved({
    ...passingState,
    mapping: { taskId: "unexpected-task", masterEventId: "calendar-master" },
  }), false, "provider correlation was created for an unsupported rule");
});

const mappingEntry = (id, payload) => ({ comment: { id }, payload });

test("live acceptance requires exactly one mapping for a project task and the expected event or master", () => {
  const current = mappingEntry("comment-current", {
    projectId: "project-1", taskId: "task-1", eventId: "instance-1", masterEventId: "master-1",
  });
  const index = { parsed: [current, mappingEntry("unrelated", {
    projectId: "project-1", taskId: "task-2", eventId: "other-master",
  })] };
  assert.equal(uniqueProjectTaskMapping(index, "project-1", "task-1"), current);
  assert.equal(uniqueProjectTaskMappingForEvent(index, "project-1", "master-1", "task-1"), current);
  assert.equal(uniqueProjectTaskMappingForEvent(index, "project-1", "wrong-event", "task-1"), undefined);
  assert.equal(uniqueProjectEventMapping(index, "project-1", "master-1"), current);
});

test("live acceptance rejects duplicate mapping comments instead of accepting the first page match", () => {
  const index = { parsed: [
    mappingEntry("comment-current", { projectId: "project-1", taskId: "task-1", eventId: "event-1" }),
    mappingEntry("comment-stale", { projectId: "project-1", taskId: "task-1", eventId: "event-2" }),
  ] };
  assert.throws(() => uniqueProjectTaskMapping(index, "project-1", "task-1"), /found 2/);
  assert.throws(() => uniqueProjectTaskMappingForEvent(index, "project-1", "event-1", "task-1"), /found 2/);
});

test("live acceptance rejects multiple tasks claiming one Calendar event", () => {
  const index = { parsed: [
    mappingEntry("comment-one", { projectId: "project-1", taskId: "task-1", eventId: "event-1" }),
    mappingEntry("comment-two", { projectId: "project-1", taskId: "task-2", masterEventId: "event-1" }),
  ] };
  assert.throws(() => uniqueProjectEventMapping(index, "project-1", "event-1"), /found 2/);
});

const completionExpected = {
  taskId: "task-1", masterEventId: "master-1", nextInstanceId: "moved-instance",
  expectedDue: "2026-12-06T12:00:00Z", expectedTitle: "Moved occurrence",
  expectedOriginalStart: "2026-12-05T10:00:00Z",
  completedOriginalStart: "2026-12-04T10:00:00Z",
};
const convergedTask = {
  id: "task-1", content: "Moved occurrence",
  due: { is_recurring: true, datetime: "2026-12-06T12:00:00.000Z" },
};
const convergedMapping = {
  taskId: "task-1", masterEventId: "master-1", eventId: "moved-instance",
  activeInstanceId: "moved-instance", originalStart: "2026-12-05T10:00:00Z",
  activeEffectiveStart: "2026-12-06T12:00:00Z", calendarProgressVersion: 1,
  completedThroughOriginalStart: "2026-12-04T10:00:00Z",
};
const acceptedCompletion = (overrides = {}) => Object.values(recurringCompletionChecks({
  ...completionExpected, task: convergedTask, mapping: convergedMapping, ...overrides,
})).every(Boolean);

test("recurring completion waits for exception projection and committed mapping, not native advance alone", () => {
  const immediate = { ...convergedTask, content: "Series", due: {
    is_recurring: true, datetime: "2026-12-05T10:00:00Z",
  } };
  assert.equal(acceptedCompletion({ task: immediate, mapping: undefined }), false);
  assert.equal(acceptedCompletion({ task: immediate }), false);
  assert.equal(acceptedCompletion({ mapping: undefined }), false);
  assert.equal(acceptedCompletion({ mapping: { ...convergedMapping,
    completedThroughOriginalStart: "2026-12-03T10:00:00Z" } }), false);
  assert.equal(acceptedCompletion(), true);
});

test("recurring completion uses original occurrence progress, not the moved effective due", () => {
  const next = {
    ...completionExpected, nextInstanceId: "following-instance",
    expectedDue: "2026-12-07T10:00:00Z", expectedTitle: undefined,
    expectedOriginalStart: "2026-12-07T10:00:00Z",
    completedOriginalStart: completionExpected.expectedOriginalStart,
  };
  const task = { ...convergedTask, due: { is_recurring: true, datetime: next.expectedDue } };
  const mapping = { ...convergedMapping, activeInstanceId: next.nextInstanceId,
    eventId: next.nextInstanceId, originalStart: next.expectedOriginalStart,
    activeEffectiveStart: next.expectedDue, completedThroughOriginalStart: next.completedOriginalStart };
  assert.equal(acceptedCompletion({ ...next, task, mapping }), true);
  assert.equal(acceptedCompletion({ ...next, task, mapping: {
    ...mapping, completedThroughOriginalStart: completionExpected.expectedDue,
  } }), false);
});

test("recurring completion rejects wrong identities, flattened recurrence and wrong exception metadata", () => {
  assert.equal(acceptedCompletion({ task: { ...convergedTask, id: "replacement" } }), false);
  assert.equal(acceptedCompletion({ task: { ...convergedTask, content: "Series" } }), false);
  assert.equal(acceptedCompletion({ task: { ...convergedTask, due: { ...convergedTask.due, is_recurring: false } } }), false);
  for (const patch of [
    { eventId: "master-1" }, { activeInstanceId: "cancelled-instance" },
    { masterEventId: "wrong-master" }, { taskId: "replacement" },
    { originalStart: completionExpected.expectedDue }, { activeEffectiveStart: completionExpected.expectedOriginalStart },
    { calendarProgressVersion: 0 },
  ]) {
    assert.equal(acceptedCompletion({ mapping: { ...convergedMapping, ...patch } }), false);
  }
});
