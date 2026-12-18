import assert from "node:assert/strict";
import test from "node:test";
import { mirroredMetadataBaseline } from "../dist/provider-sync-baseline.js";
import { calendarEventHasElapsed, ignorableElapsedStandaloneCalendarEvent, canRecreateCalendarProjection, calendarDeltaIsStaleAgainstTodoist, compatibleCalendarCandidateOwnerConflicts, discoverCompatibleCalendarCandidates, hasConflictingCalendarCandidate, hasCanonicalState, matchingTask, Synchronizer, toCalendarEvent, toTodoistTask, todoistCalendarLifecycle } from "../dist/sync.js";
import { Todoist, todoistTaskPayload } from "../dist/providers.js";
import { providerSyncBaseline } from "../dist/provider-sync-baseline.js";
import { calendarRecurrenceMatchesTodoist, todoistRecurrenceToRrule } from "../dist/todoist-recurrence.js";
import { validTodoistSignature } from "../dist/security.js";
import { createHmac } from "node:crypto";
import { profiles } from "../dist/config.js";
import { serializeMappingComment } from "../dist/mapping-comments.js";

test("matches a unique Calendar counterpart by exact normalized fields and all-day date", () => {
  const event = { id: "event-1", summary: "  Pay\nInvoice ", start: { date: "2026-09-01" } };
  const tasks = [
    { id: "wrong-date", content: "pay invoice", due: { date: "2026-09-02" } },
    { id: "match", content: "Pay invoice", due: { date: "2026-09-01" } },
  ];
  assert.equal(matchingTask(event, tasks)?.id, "match");
  assert.equal(matchingTask(event, [...tasks, { ...tasks[1], id: "second-compatible" }]), undefined);
  assert.equal(matchingTask(event, [{ ...tasks[1], description: "different details" }]), undefined);
});

test("Calendar correlation reads keep stable series identity and ignore legacy occurrence progress", () => {
  const profile = "antonio";
  const sync = new Synchronizer();
  const mapping = sync.mappingFromCalendarCorrelation(profile, {
    id: "master-1234",
    recurrence: ["RRULE:FREQ=WEEKLY"],
    extendedProperties: { shared: {
      syncSchemaVersion: "2",
      syncProfile: profile,
      syncCalendarId: profiles[profile].calendarId,
      taskId: "task-1234",
      syncTaskId: "task-1234",
      syncEventId: "master-1234",
      syncMasterEventId: "master-1234",
      syncSeriesId: "task-1234",
      syncActiveInstanceId: "master-1234_20261218",
      syncOriginalStart: "2026-12-18T10:00:00Z",
      syncActiveEffectiveStart: "2026-12-18T11:00:00Z",
    } },
  });

  assert.equal(mapping?.taskId, "task-1234");
  assert.equal(mapping?.eventId, "master-1234");
  assert.equal(mapping?.masterEventId, "master-1234");
  assert.equal(mapping?.seriesId, "task-1234");
  assert.equal(mapping?.activeInstanceId, undefined);
  assert.equal(mapping?.originalStart, undefined);
  assert.equal(mapping?.activeEffectiveStart, undefined);
});

test("a delayed Calendar delta preserves a newer Todoist edit against the last mirrored baseline", () => {
  const baseline = { syncedTitle: "Original", syncedDescription: "", syncedDue: "2026-11-30T10:00:00Z" };
  const event = { summary: "Original", description: "", start: { dateTime: "2026-11-30T10:00:00Z" } };
  const task = { content: "Edited in Todoist", description: "", due: { datetime: "2026-11-30T11:00:00Z" } };
  assert.equal(calendarDeltaIsStaleAgainstTodoist(baseline, event, task), true);
  assert.equal(calendarDeltaIsStaleAgainstTodoist(baseline,
    { ...event, summary: "Edited in Calendar" }, task), false,
  "a real Calendar edit must continue through normal conflict resolution");
});

test("discovers an untagged recurring master from its current occurrence and equivalent cadence", async () => {
  const due = new Date(Date.now() + 40 * 24 * 60 * 60_000).toISOString().slice(0, 10);
  const task = { id: "recurring-task", content: "Pay invoice", description: "monthly details",
    due: { date: due, string: "every day", is_recurring: true } };
  const master = { id: "untagged-series", status: "confirmed", summary: "Pay invoice", description: "monthly details",
    start: { date: "2020-01-01" }, recurrence: ["RRULE:INTERVAL=1;FREQ=DAILY"] };
  const occurrence = { id: "current-occurrence", status: "confirmed", recurringEventId: master.id,
    summary: task.content, description: task.description, originalStartTime: { date: due }, start: { date: due } };
  const calendar = {
    async getEvent(id) { return id === master.id ? master : occurrence; },
    async listInstancesInWindow(id) { assert.equal(id, master.id); return [occurrence]; },
  };

  const matches = await discoverCompatibleCalendarCandidates(task, [master], calendar);

  assert.equal(matches.length, 1);
  assert.equal(matches[0].master.id, master.id);
  assert.equal(matches[0].event.id, occurrence.id);
});

test("candidate discovery rejects one-off and recurring type collisions", async () => {
  const date = new Date(Date.now() + 40 * 24 * 60 * 60_000).toISOString().slice(0, 10);
  const recurringMaster = { id: "series", status: "confirmed", summary: "Same title", description: "",
    start: { date: "2020-01-01" }, recurrence: ["RRULE:FREQ=DAILY"] };
  const standalone = { id: "standalone", status: "confirmed", summary: "Same title", description: "", start: { date } };
  const calendar = { async getEvent(id) { return id === recurringMaster.id ? recurringMaster : standalone; },
    async listInstancesInWindow() { return []; } };

  const oneOff = await discoverCompatibleCalendarCandidates({ id: "one-off", content: "Same title", due: { date } },
    [recurringMaster], calendar);
  const recurrence = await discoverCompatibleCalendarCandidates({ id: "recurring", content: "Same title",
    due: { date, string: "every day", is_recurring: true } }, [standalone], calendar);

  assert.deepEqual(oneOff, []);
  assert.deepEqual(recurrence, []);
});

test("a one-off task matching a recurring Calendar occurrence is a conflict, not proof to create a duplicate", async () => {
  const date = new Date(Date.now() + 40 * 24 * 60 * 60_000).toISOString().slice(0, 10);
  const task = { id: "one-off", content: "Same title", description: "same details", due: { date } };
  const master = { id: "series", status: "confirmed", summary: "Same title", description: "same details",
    start: { date: "2020-01-01" }, recurrence: ["RRULE:FREQ=DAILY"] };
  const instance = { id: "series-instance", status: "confirmed", summary: task.content, description: task.description,
    recurringEventId: master.id, originalStartTime: { date }, start: { date } };
  const calendar = { async getEvent(id) { return id === master.id ? master : instance; },
    async listInstancesInWindow(id) { assert.equal(id, master.id); return [instance]; } };

  assert.deepEqual(await discoverCompatibleCalendarCandidates(task, [master], calendar), []);
  assert.equal(await hasConflictingCalendarCandidate(task, [master], calendar), true);
});

test("recurring conflict discovery checks the current exception, not historical master text", async () => {
  const date = new Date(Date.now() + 40 * 24 * 60 * 60_000).toISOString().slice(0, 10);
  const task = { id: "recurring-task", content: "Renamed occurrence", description: "current details",
    due: { date, string: "every day", is_recurring: true } };
  const master = { id: "series", status: "confirmed", summary: "Historical series title", description: "old details",
    start: { date: "2020-01-01" }, recurrence: ["RRULE:FREQ=WEEKLY"] };
  const active = { id: "series-instance", status: "confirmed", recurringEventId: master.id,
    summary: task.content, description: task.description, originalStartTime: { date }, start: { date } };
  const calendar = { async getEvent(id) { return id === master.id ? master : active; },
    async listInstancesInWindow() { return [active]; } };

  assert.equal(await hasConflictingCalendarCandidate(task, [master], calendar), true);
});

test("candidate ownership checks include a comment-only link on any series alias", () => {
  const master = { id: "series-master", status: "confirmed", recurrence: ["RRULE:FREQ=DAILY"] };
  const active = { id: "active-instance", recurringEventId: master.id, status: "confirmed" };
  const candidate = { master, event: active };
  const commentsOnlyOwner = [{ profile: "home", eventId: master.id, taskId: "different-task" }];

  assert.deepEqual(compatibleCalendarCandidateOwnerConflicts(candidate, commentsOnlyOwner, "current-task", "home"),
    ["different-task"]);
});

function candidateSyncFixture(task, event, initialComments = []) {
  const audits = [];
  const comments = [...initialComments];
  const events = new Map([[event.id, structuredClone(event)]]);
  const effects = { correlationWrites: 0, commentWrites: 0 };
  const state = {
    async beginTodoistCalendarWrite() { return "fence"; },
    async endTodoistCalendarWrite() {},
    async listMappings() { return []; },
    async getMappingByTaskAnyProfile() { return undefined; },
    async syncBlocked() { return false; },
    async acceptTaskVersion() { return true; },
    async mutationAllowed() { return true; },
    async getCompletedCalendarProjectionByEvent() { return undefined; },
    async recordMutation() {},
    async audit(profile, action, detail) { audits.push({ profile, action, detail }); },
  };
  const todoist = {
    async listProjectComments(projectId) { return projectId === profiles.home.todoistProjectId ? comments : []; },
    async getTask(id) { assert.equal(id, task.id); return structuredClone(task); },
    async updateComment(id, content) {
      const index = comments.findIndex(value => value.id === id);
      comments[index] = { ...comments[index], content };
      effects.commentWrites += 1;
      return comments[index];
    },
    async upsertProjectComment(projectId, content, existingId) {
      const value = { id: existingId || "recovered-comment", project_id: projectId, content };
      const index = comments.findIndex(entry => entry.id === value.id);
      if (index < 0) comments.push(value);
      else comments[index] = value;
      effects.commentWrites += 1;
      return value;
    },
  };
  const calendar = {
    async listDelta() { return { items: [...events.values()] }; },
    async getEvent(id) {
      const value = events.get(id);
      if (value) return structuredClone(value);
      const error = new Error("not found"); error.status = 404; throw error;
    },
    async findByTodoistTaskId(taskId) {
      return [...events.values()].find(value => value.extendedProperties?.shared?.taskId === taskId);
    },
    async ensureTaskCorrelation(id, taskId, _expectedTaskId, mapping) {
      const value = events.get(id);
      effects.correlationWrites += 1;
      value.extendedProperties = { ...value.extendedProperties, shared: {
        ...value.extendedProperties?.shared, taskId, syncSchemaVersion: "2", syncProfile: "home",
        syncCalendarId: profiles.home.calendarId, syncTaskId: taskId, syncEventId: id,
        ...(mapping.seriesId ? { syncSeriesId: mapping.seriesId } : {}),
        ...(mapping.masterEventId ? { syncMasterEventId: mapping.masterEventId } : {}),
      } };
      return structuredClone(value);
    },
  };
  return { sync: new Synchronizer(state, undefined, async () => ({ calendar, todoist })), audits, comments, events, effects, calendar, todoist };
}

test("an unsupported new Todoist recurrence does not create a one-off Calendar projection", async () => {
  const task = { id: "unsupported-relative-task", project_id: profiles.home.todoistProjectId,
    content: "Water plants", description: "", updated_at: "2098-12-01T12:00:00Z",
    due: { date: "2099-01-11", string: "every! 3 days", is_recurring: true } };
  const unrelated = { id: "unrelated-event", status: "confirmed", summary: "Other item",
    start: { date: "2099-01-11" }, end: { date: "2099-01-12" } };
  const fixture = candidateSyncFixture(task, unrelated);
  let calendarCreates = 0;
  fixture.calendar.upsertEvent = async () => {
    calendarCreates += 1;
    return { id: "incorrect-one-off", status: "confirmed" };
  };

  await fixture.sync.process({ id: "unsupported-relative-create", kind: "todoist", profile: "home", mode: "aws",
    receivedAt: "2098-12-01T12:00:01Z", headers: {},
    body: JSON.stringify({ event_name: "item:added", event_data: task }) });

  assert.equal(calendarCreates, 0);
  assert.equal(fixture.comments.length, 0);
  assert.ok(fixture.audits.some(entry => entry.action === "todoist_recurrence_unsupported_rule"
    && entry.detail.outcome === "source_left_unchanged" && entry.detail.nonBlocking === true));
});

test("an unsupported recurrence update preserves its existing linked Calendar mirror", async () => {
  const taskId = "unsupported-existing-series-task";
  const task = { id: taskId, project_id: profiles.home.todoistProjectId,
    content: "Water plants", description: "Keep the established mirror", updated_at: "2098-12-02T12:00:00Z",
    due: { date: "2099-01-11", string: "every! 3 days", is_recurring: true } };
  const master = { id: "unsupported-existing-series-master", status: "confirmed", etag: "master-v1",
    summary: task.content, description: task.description,
    start: { date: "2099-01-11" }, end: { date: "2099-01-12" }, recurrence: ["RRULE:FREQ=DAILY"],
    extendedProperties: { shared: { taskId, syncTaskId: taskId, syncSchemaVersion: "2",
      syncProfile: "home", syncCalendarId: profiles.home.calendarId, syncEventId: "unsupported-existing-series-master",
      syncMasterEventId: "unsupported-existing-series-master", syncSeriesId: taskId,
      todoistPhaseBVersion: "1" } } };
  const priorTask = { ...task, updated_at: "2098-12-01T12:00:00Z",
    due: { date: "2099-01-10", string: "every day", is_recurring: true } };
  const mappingComment = { id: "existing-series-mapping", project_id: task.project_id,
    content: serializeMappingComment({ profile: "home", projectId: task.project_id, taskId,
      eventId: master.id, seriesId: taskId, masterEventId: master.id, todoistPhaseBVersion: 1,
      syncedDue: "2099-01-10", mappingRevision: 1, updatedAt: "2098-12-01T12:00:00.000Z" }, task.project_id) };
  const fixture = candidateSyncFixture(task, master, [mappingComment]);
  fixture.calendar.upsertEvent = async () => { throw new Error("unsupported recurrence must not rewrite the existing mirror"); };
  fixture.calendar.deleteEvent = async () => { throw new Error("unsupported recurrence must not delete the existing mirror"); };
  const beforeMaster = structuredClone(master);
  const beforeComment = structuredClone(mappingComment);

  await fixture.sync.process({ id: "unsupported-existing-series-update", kind: "todoist", profile: "home", mode: "aws",
    receivedAt: "2098-12-02T12:00:01Z", headers: {},
    body: JSON.stringify({ event_name: "item:updated", event_data: task,
      event_data_extra: { update_intent: "item_updated", old_item: priorTask } }) });

  assert.deepEqual(fixture.events.get(master.id), beforeMaster);
  assert.deepEqual(fixture.comments, [beforeComment]);
  assert.equal(fixture.effects.correlationWrites, 0);
  assert.equal(fixture.effects.commentWrites, 0);
  assert.ok(fixture.audits.some(entry => entry.action === "todoist_recurrence_unsupported_rule"
    && entry.detail.eventId === master.id && entry.detail.existingMirrorPreserved === true
    && entry.detail.outcome === "source_left_unchanged" && entry.detail.nonBlocking === true));
  assert.equal(fixture.audits.some(entry => /conflict|review/i.test(entry.action)), false);
});

test("ordinary one-off creation retries a failed mapping comment against the same Calendar event", async () => {
  const task = { id: "one-off-create-retry", project_id: profiles.home.todoistProjectId,
    content: "Renew passport", description: "Gather documents", updated_at: "2098-12-01T12:00:00Z",
    due: { date: "2099-01-11" } };
  const unrelated = { id: "unrelated-retry-event", status: "confirmed", summary: "Other item",
    start: { date: "2099-01-11" }, end: { date: "2099-01-12" } };
  const fixture = candidateSyncFixture(task, unrelated);
  let calendarCreates = 0;
  let failNextCommentWrite = true;
  fixture.calendar.upsertEvent = async (event, existingId) => {
    calendarCreates += 1;
    assert.equal(existingId, undefined);
    const stored = { ...structuredClone(event), id: event.id, status: "confirmed", etag: "event-v1" };
    fixture.events.set(stored.id, stored);
    return structuredClone(stored);
  };
  // Inject the failure at the provider boundary after the Calendar POST has
  // committed; the next delivery must finish the exact same pair.
  const upsertProjectComment = fixture.todoist.upsertProjectComment;
  fixture.todoist.upsertProjectComment = async (...args) => {
    if (failNextCommentWrite) {
      failNextCommentWrite = false;
      await upsertProjectComment(...args);
      throw new Error("simulated lost response after mapping comment commit");
    }
    return upsertProjectComment(...args);
  };
  const delivery = { id: "ordinary-one-off-create", kind: "todoist", profile: "home", mode: "aws",
    receivedAt: "2098-12-01T12:00:01Z", headers: {},
    body: JSON.stringify({ event_name: "item:added", event_data: task }) };

  await assert.rejects(fixture.sync.process(delivery), { name: "SafeProviderReplayError" });
  assert.equal(calendarCreates, 1);
  assert.equal(fixture.comments.length, 1, "the mapping comment committed before its response was lost");
  await fixture.sync.process(delivery);

  assert.equal(calendarCreates, 1, "retry reuses the deterministic Calendar event");
  assert.equal(fixture.comments.length, 1);
  const mapping = JSON.parse(fixture.comments[0].content.split("\n")[1]);
  assert.equal(mapping.taskId, task.id);
  assert.equal(mapping.eventId, [...fixture.events.keys()].find(id => id !== unrelated.id));
});

test("Todoist incremental sync recovers an untagged exact Calendar counterpart", async () => {
  const task = { id: "unmapped-task", project_id: profiles.home.todoistProjectId, content: "Existing appointment",
    description: "details", due: { date: "2099-01-11" }, updated_at: "2098-12-01T12:00:00Z" };
  const event = { id: "untagged-event", status: "confirmed", summary: task.content, description: task.description,
    start: { date: task.due.date }, end: { date: "2099-01-12" } };
  const fixture = candidateSyncFixture(task, event);

  await fixture.sync.process({ id: "recover-unmapped", kind: "todoist", profile: "home", mode: "aws",
    receivedAt: "2098-12-01T12:00:01Z", headers: {},
    body: JSON.stringify({ event_name: "item:updated", event_data: task }) });

  assert.equal(fixture.effects.correlationWrites, 1);
  assert.equal(fixture.effects.commentWrites, 1);
  assert.equal(fixture.comments.length, 1, JSON.stringify(fixture.audits));
  const mapping = JSON.parse(fixture.comments[0].content.split("\n")[1]);
  assert.equal(mapping.taskId, task.id);
  assert.equal(mapping.eventId, event.id);
  assert.equal(fixture.events.get(event.id).extendedProperties.shared.taskId, task.id);
  assert.ok(fixture.audits.some(entry => entry.action === "todoist_provider_pair_recovered_by_unique_match"));
});

test("Todoist incremental sync adopts an unlinked recurring Calendar master without occurrence progress metadata", async () => {
  const task = { id: "unmapped-weekly-task", project_id: profiles.home.todoistProjectId,
    content: "Weekly inventory", description: "Count cold storage", updated_at: "2098-12-01T12:00:00Z",
    due: { date: "2099-01-09", string: "every week", is_recurring: true } };
  const master = { id: "untagged-weekly-master", status: "confirmed", summary: task.content,
    description: task.description, start: { date: "2098-01-03" }, end: { date: "2098-01-04" },
    recurrence: ["RRULE:FREQ=WEEKLY"], etag: "weekly-master-v1" };
  const active = { id: "untagged-weekly-current", status: "confirmed", recurringEventId: master.id,
    summary: task.content, description: task.description, originalStartTime: { date: task.due.date },
    start: { date: task.due.date }, end: { date: "2099-01-10" }, etag: "weekly-instance-v1" };
  const fixture = candidateSyncFixture(task, master);
  fixture.events.set(active.id, structuredClone(active));
  fixture.calendar.listInstancesInWindow = async id => {
    assert.equal(id, master.id);
    return [structuredClone(active)];
  };

  await fixture.sync.process({ id: "recover-unlinked-weekly", kind: "todoist", profile: "home", mode: "aws",
    receivedAt: "2098-12-01T12:00:01Z", headers: {},
    body: JSON.stringify({ event_name: "item:updated", event_data: task }) });

  const shared = fixture.events.get(master.id).extendedProperties?.shared || {};
  assert.equal(fixture.comments.length, 1, JSON.stringify(fixture.audits));
  assert.equal(fixture.effects.commentWrites, 1);
  assert.equal(fixture.effects.correlationWrites, 1);
  assert.equal(fixture.events.size, 2, "candidate recovery must preserve one Calendar master and its current instance");
  assert.equal(JSON.parse(fixture.comments[0].content.split("\n")[1]).taskId, task.id);
  assert.equal(shared.taskId, task.id);
  assert.equal(shared.syncMasterEventId, master.id);
  assert.equal(shared.syncSeriesId, task.id);
  assert.equal(shared.syncActiveInstanceId, undefined);
  assert.equal(shared.syncOriginalStart, undefined);
  assert.equal(shared.syncActiveEffectiveStart, undefined);
  assert.equal(fixture.audits.some(entry => entry.action === "todoist_provider_pair_recovered_by_unique_match"), true);

  await fixture.sync.process({ id: "recover-unlinked-weekly-replay", kind: "todoist", profile: "home", mode: "aws",
    receivedAt: "2098-12-01T12:00:02Z", headers: {},
    body: JSON.stringify({ event_name: "item:updated", event_data: task }) });
  assert.equal(fixture.comments.length, 1, "reconciliation replay must retain one provider mapping");
  assert.equal(fixture.events.size, 2, "reconciliation replay must not duplicate the Calendar series");
  assert.equal(fixture.audits.filter(entry => entry.action === "todoist_provider_pair_recovered_by_unique_match").length, 1);
});

test("Todoist incremental recovery leaves ambiguous unlinked recurring Calendar candidates untouched", async () => {
  const due = new Date(Date.now() + 40 * 24 * 60 * 60_000).toISOString().slice(0, 10);
  const task = { id: "ambiguous-weekly-task", project_id: profiles.home.todoistProjectId,
    content: "Weekly inventory", description: "Count cold storage", updated_at: "2098-12-01T12:00:00Z",
    due: { date: due, string: "every day", is_recurring: true } };
  const firstMaster = { id: "ambiguous-series-a", status: "confirmed", summary: task.content,
    description: task.description, start: { date: "2020-01-01" }, recurrence: ["RRULE:FREQ=DAILY"] };
  const secondMaster = { ...structuredClone(firstMaster), id: "ambiguous-series-b" };
  const firstOccurrence = { id: "ambiguous-instance-a", status: "confirmed", recurringEventId: firstMaster.id,
    summary: task.content, description: task.description, originalStartTime: { date: due }, start: { date: due } };
  const secondOccurrence = { ...structuredClone(firstOccurrence), id: "ambiguous-instance-b",
    recurringEventId: secondMaster.id };
  const fixture = candidateSyncFixture(task, firstMaster);
  fixture.events.set(secondMaster.id, structuredClone(secondMaster));
  fixture.events.set(firstOccurrence.id, structuredClone(firstOccurrence));
  fixture.events.set(secondOccurrence.id, structuredClone(secondOccurrence));
  fixture.calendar.listInstancesInWindow = async id => id === firstMaster.id
    ? [structuredClone(firstOccurrence)] : [structuredClone(secondOccurrence)];

  await fixture.sync.process({ id: "refuse-ambiguous-recurring-candidate", kind: "todoist", profile: "home", mode: "aws",
    receivedAt: "2098-12-01T12:00:01Z", headers: {},
    body: JSON.stringify({ event_name: "item:updated", event_data: task }) });

  assert.equal(fixture.effects.correlationWrites, 0);
  assert.equal(fixture.effects.commentWrites, 0);
  assert.equal(fixture.comments.length, 0);
  assert.equal(fixture.events.size, 4, "both existing series and their occurrences must remain untouched");
  assert.equal(fixture.events.get(firstMaster.id).extendedProperties, undefined);
  assert.equal(fixture.events.get(secondMaster.id).extendedProperties, undefined);
  assert.ok(fixture.audits.some(entry => entry.action === "todoist_provider_pair_ambiguous"));
});

test("Todoist recurring discovery fails closed when Calendar inventory is incomplete", async () => {
  const due = new Date(Date.now() + 40 * 24 * 60 * 60_000).toISOString().slice(0, 10);
  const task = { id: "incomplete-inventory-task", project_id: profiles.home.todoistProjectId,
    content: "Weekly inventory", description: "Count cold storage", updated_at: "2098-12-01T12:00:00Z",
    due: { date: due, string: "every day", is_recurring: true } };
  const event = { id: "inventory-placeholder", status: "confirmed", summary: task.content,
    description: task.description, start: { date: due } };
  const fixture = candidateSyncFixture(task, event);
  fixture.calendar.listDelta = async () => { throw new Error("Calendar inventory timed out"); };

  await assert.rejects(fixture.sync.process({ id: "reject-incomplete-recurring-inventory", kind: "todoist",
    profile: "home", mode: "aws", receivedAt: "2098-12-01T12:00:01Z", headers: {},
    body: JSON.stringify({ event_name: "item:updated", event_data: task }) }), /Calendar inventory timed out/);

  assert.equal(fixture.effects.correlationWrites, 0);
  assert.equal(fixture.effects.commentWrites, 0);
  assert.equal(fixture.comments.length, 0);
  assert.equal(fixture.events.size, 1, "incomplete search must not create a Calendar counterpart");
  assert.equal(fixture.events.get(event.id).extendedProperties, undefined);
});

test("Todoist incremental recovery refuses a candidate linked only by another task's project comment", async () => {
  const task = { id: "current-task", project_id: profiles.home.todoistProjectId, content: "Existing appointment",
    description: "details", due: { date: "2099-01-11" }, updated_at: "2098-12-01T12:00:00Z" };
  const event = { id: "comment-owned-event", status: "confirmed", summary: task.content, description: task.description,
    start: { date: task.due.date }, end: { date: "2099-01-12" } };
  const owner = { id: "other-task-comment", project_id: profiles.home.todoistProjectId,
    content: serializeMappingComment({ profile: "home", projectId: profiles.home.todoistProjectId,
      eventId: event.id, taskId: "different-task", updatedAt: "2098-12-01T11:00:00Z" }, profiles.home.todoistProjectId) };
  const fixture = candidateSyncFixture(task, event, [owner]);

  await fixture.sync.process({ id: "refuse-comment-owned-candidate", kind: "todoist", profile: "home", mode: "aws",
    receivedAt: "2098-12-01T12:00:01Z", headers: {},
    body: JSON.stringify({ event_name: "item:updated", event_data: task }) });

  assert.equal(fixture.effects.correlationWrites, 0);
  assert.equal(fixture.effects.commentWrites, 0);
  assert.equal(fixture.comments.length, 1);
  assert.equal(fixture.events.get(event.id).extendedProperties, undefined);
  assert.ok(fixture.audits.some(entry => entry.action === "todoist_provider_pair_candidate_owned"));
});

test("Todoist incremental creation refuses a one-off that collides with a recurring Calendar occurrence", async () => {
  const task = { id: "one-off-collision", project_id: profiles.home.todoistProjectId,
    content: "Existing appointment", description: "details", due: { date: "2099-01-11" },
    updated_at: "2098-12-01T12:00:00Z" };
  const master = { id: "unrelated-recurring-master", status: "confirmed", summary: task.content,
    description: task.description, start: { date: "2020-01-11" }, recurrence: ["RRULE:FREQ=YEARLY"] };
  const instance = { id: "unrelated-current-instance", status: "confirmed", summary: task.content,
    description: task.description, recurringEventId: master.id, originalStartTime: { date: task.due.date },
    start: { date: task.due.date } };
  const fixture = candidateSyncFixture(task, master);
  fixture.events.set(instance.id, structuredClone(instance));
  fixture.calendar.listInstancesInWindow = async id => {
    assert.equal(id, master.id);
    return [structuredClone(instance)];
  };

  await fixture.sync.process({ id: "avoid-recurring-duplicate", kind: "todoist", profile: "home", mode: "aws",
    receivedAt: "2098-12-01T12:00:01Z", headers: {},
    body: JSON.stringify({ event_name: "item:updated", event_data: task }) });

  assert.equal(fixture.effects.correlationWrites, 0);
  assert.equal(fixture.effects.commentWrites, 0);
  assert.equal(fixture.events.size, 2, "the existing Calendar series remains the only related object");
  assert.ok(fixture.audits.some(entry => entry.action === "todoist_provider_pair_conflict"));
});

test("converts Calendar all-day and timed representations into Todoist", () => {
  const allDay = toTodoistTask({ id: "event-1", summary: "All day", start: { date: "2026-09-01" } });
  assert.deepEqual(allDay.due, { date: "2026-09-01" });
  const timed = toTodoistTask({ id: "event-2", summary: "Timed", start: { dateTime: "2026-09-01T09:30:00+01:00", timeZone: "Europe/London" } });
  assert.deepEqual(timed.due, { datetime: "2026-09-01T09:30:00+01:00", timezone: "Europe/London" });
});

test("mapping persistence writes provider correlation and a minimal shared-field baseline", async () => {
  const state={};
  const comments=[];
  const todoist={
    async listProjectComments(){return comments;},
    async upsertProjectComment(projectId,content,existingId){
      const comment={id:existingId||"project-correlation",project_id:projectId,content};
      comments.splice(0,comments.length,comment);
      return comment;
    },
    async updateComment(){throw new Error("no existing comment expected");},
  };
  const correlations=[];
  const calendar={async ensureTaskCorrelation(eventId,taskId,_expectedTaskId,mapping){
    correlations.push({eventId,taskId,mapping});
    return {id:eventId,summary:"Exact title",description:"Exact details",start:{dateTime:"2099-05-01T09:00:00Z"}};
  }};
  const sync=new Synchronizer(state,undefined,async()=>({todoist,calendar}));
  await sync.persistProviderMapping({profile:"home",calendarId:"old-calendar",eventId:"event-master",masterEventId:"event-master",
    taskId:"task-42",activeEffectiveStart:"2099-05-08T09:00:00Z",updatedAt:"2099-05-01T09:00:00Z"});
  assert.equal(correlations[0].eventId,"event-master");
  assert.equal(correlations[0].taskId,"task-42");
  assert.equal(correlations[0].mapping.calendarId,profiles.home.calendarId);
  const serialized=comments[0].content;
  assert.match(serialized,/"schemaVersion":2/);
  assert.match(serialized,/"baselineVersion":1/);
  assert.doesNotMatch(serialized,/Exact title|Exact details|"syncedTitle"|"syncedDescription"/);
  assert.deepEqual(JSON.parse(serialized.split("\n")[1]).metadataBaseline,mirroredMetadataBaseline({syncedTitle:"Exact title",syncedDescription:"Exact details"}));
  assert.match(serialized,/"syncedDue":"2099-05-08T09:00:00Z"/);
  assert.equal(JSON.parse(serialized.split("\n")[1]).calendarId,profiles.home.calendarId);
});

test("legacy test mapping reads prefer provider comments over seeded legacy rows", async () => {
  const providerMapping = { profile: "home", eventId: "event-current", taskId: "task-current",
    projectId: profiles.home.todoistProjectId, updatedAt: "2099-01-01T00:00:00Z" };
  const legacyOnly = { profile: "home", eventId: "event-legacy", taskId: "task-legacy",
    projectId: profiles.home.todoistProjectId, updatedAt: "2098-01-01T00:00:00Z" };
  const staleDuplicate = { ...providerMapping, eventId: "event-stale" };
  const state = { async listMappings() { return [legacyOnly, staleDuplicate]; } };
  const todoist = { async listProjectComments() { return [{
    id: "project-link", project_id: profiles.home.todoistProjectId,
    content: serializeMappingComment(providerMapping),
  }]; } };
  const sync = new Synchronizer(state, undefined, async () => ({ todoist, calendar: {} }));

  const mappings = await sync.providerMappings("home", todoist);

  assert.deepEqual(mappings.map(mapping => mapping.taskId).sort(), ["task-current", "task-legacy"]);
});

test("legacy test adapters retain exact mapping fallback after comment lookup misses", async () => {
  const provider = { profile: "home", eventId: "event-provider", taskId: "task-provider",
    projectId: profiles.home.todoistProjectId, updatedAt: "2099-01-01T00:00:00Z" };
  const legacy = { profile: "home", eventId: "event-legacy", taskId: "task-legacy",
    projectId: profiles.home.todoistProjectId, updatedAt: "2098-01-01T00:00:00Z" };
  let comments = [{ id: "provider-comment", project_id: profiles.home.todoistProjectId,
    content: serializeMappingComment(provider, profiles.home.todoistProjectId) }];
  let taskReads = 0, eventReads = 0, listReads = 0;
  const commentRefreshFlags = [];
  const state = {
    async getMappingByTask(profile, taskId) { taskReads++; return profile === legacy.profile && taskId === legacy.taskId ? legacy : undefined; },
    async getMappingByEvent(profile, eventId) { eventReads++; return profile === legacy.profile && eventId === legacy.eventId ? legacy : undefined; },
    async listMappings() { listReads++; return [legacy]; },
  };
  const todoist = { async listProjectComments(_projectId, refresh) { commentRefreshFlags.push(refresh); return comments; } };
  const sync = new Synchronizer(state, undefined, async () => ({ todoist, calendar: {} }));

  assert.equal((await sync.providerMappingByTask("home", provider.taskId, todoist)).eventId, provider.eventId);
  assert.equal(taskReads, 0, "a provider-native task mapping wins without a DynamoDB read");
  comments = [];
  assert.equal((await sync.providerMappingByTask("home", legacy.taskId, todoist)).eventId, legacy.eventId);
  assert.equal(taskReads, 1, "DynamoDB remains a point-read compatibility fallback");
  assert.equal((await sync.providerMappingByEvent("home", legacy.eventId, todoist)).taskId, legacy.taskId);
  assert.equal(eventReads, 1, "event fallback also uses the exact DynamoDB key");
  assert.equal(listReads, 0, "ordinary task/event lookups do not enumerate the legacy mapping table");
  assert.deepEqual(commentRefreshFlags, [undefined, undefined, undefined],
    "ordinary mapping reads reuse the Todoist client's per-project comment cache");
});

test("runtime Todoist mapping lookups never fall back to DynamoDB correlation rows", async () => {
  let legacyReads = 0;
  const legacy = { profile: "home", eventId: "legacy-event", taskId: "legacy-task",
    projectId: profiles.home.todoistProjectId, updatedAt: "2098-01-01T00:00:00Z" };
  const state = {
    async getMappingByTask() { legacyReads++; return legacy; },
    async getMappingByEvent() { legacyReads++; return legacy; },
    async getMappingByTaskAnyProfile() { legacyReads++; return legacy; },
    async listMappings() { legacyReads++; return [legacy]; },
    async listMappingsForOwnership() { legacyReads++; return [legacy]; },
    async getRecurrenceLink() { legacyReads++; return undefined; },
  };
  const todoist = Object.assign(new Todoist("test-token"), {
    async listProjectComments() { return []; },
  });
  const sync = new Synchronizer(state, undefined, async () => ({ todoist, calendar: {} }));

  assert.deepEqual(await sync.providerMappings("home", todoist), []);
  assert.equal(await sync.providerMappingByTask("home", legacy.taskId, todoist), undefined);
  assert.equal(await sync.providerMappingByEvent("home", legacy.eventId, todoist), undefined);
  assert.equal(await sync.providerSeriesMapping("home", legacy.taskId, todoist), undefined);
  assert.equal(await sync.providerMappingByTaskAnyProfile(legacy.taskId), undefined);
  assert.deepEqual(await sync.providerMappingsForCalendarIdentity("home", [legacy.eventId], todoist), []);
  assert.equal(legacyReads, 0);
});

test("multi-day Calendar events use only their first day as the Todoist due date", () => {
  const original = {
    id: "leave-event", status: "confirmed", summary: "Leave Approved",
    start: { date: "2026-12-21" }, end: { date: "2026-12-26" },
  };
  const task = { id: "leave-task", content: "Leave Approved", due: { date: "2026-12-21" } };
  assert.deepEqual(toTodoistTask(original).due, { date: "2026-12-21" });
  assert.equal(hasCanonicalState(original, task), true);

  const extended = { ...original, end: { date: "2026-12-30" } };
  assert.deepEqual(toTodoistTask(extended).due, { date: "2026-12-21" });
  assert.equal(hasCanonicalState(extended, task), true);
  const renamed = toCalendarEvent({ ...task, content: "Leave Approved (updated)" }, extended);
  assert.deepEqual(renamed.end, extended.end, "Todoist cannot overwrite an independently edited multi-day span");
  assert.deepEqual(renamed.start, extended.start);
  assert.equal(extended.summary, "Leave Approved");

  const moved = toCalendarEvent({ ...task, due: { date: "2026-12-22" } }, original);
  assert.deepEqual(moved.start, { date: "2026-12-22" });
  assert.deepEqual(moved.end, { date: "2026-12-27" }, "a start edit shifts the original five-day span");
});

test("elapsed Calendar event classification honors exclusive all-day end dates in Calendar timezone", () => {
  const event = { id: "all-day", start: { date: "2027-01-01" }, end: { date: "2027-01-02" } };
  const now = Date.parse("2027-01-01T23:00:00Z");
  assert.equal(calendarEventHasElapsed(event, now, "Europe/London"), false,
    "the exclusive end date has not begun in the Calendar timezone");
  assert.equal(calendarEventHasElapsed(event, now, "Asia/Tokyo"), true,
    "the exclusive end date has begun in the Calendar timezone");
  assert.equal(calendarEventHasElapsed(event, now), false,
    "missing timezone data must not classify an all-day event as elapsed");
  assert.equal(calendarEventHasElapsed({ ...event, end: { dateTime: "2027-01-01T23:00:00Z" } }, now), true);
  assert.equal(calendarEventHasElapsed({ ...event, end: { dateTime: "2027-01-02T00:00:00Z" } }, now), false);
  assert.equal(calendarEventHasElapsed({ ...event, recurringEventId: "master" }, now, "Asia/Tokyo"), true,
    "occurrence end classification is independent; callers apply their series policy");
});

test("only confirmed elapsed one-offs are eligible for the no-DynamoDB historical fast path", () => {
  const past = { id: "old", status: "confirmed", start: { dateTime: "2020-01-01T10:00:00Z" },
    end: { dateTime: "2020-01-01T11:00:00Z" } };
  const now = Date.parse("2026-11-01T10:00:00Z");
  assert.equal(ignorableElapsedStandaloneCalendarEvent(past, now), true);
  assert.equal(ignorableElapsedStandaloneCalendarEvent({ ...past, status: "cancelled" }, now), false);
  assert.equal(ignorableElapsedStandaloneCalendarEvent({ ...past, recurringEventId: "master" }, now), false);
  assert.equal(ignorableElapsedStandaloneCalendarEvent({ ...past, recurrence: ["RRULE:FREQ=DAILY"] }, now), false);
  assert.equal(ignorableElapsedStandaloneCalendarEvent({ ...past, end: undefined }, now), false);
  assert.equal(ignorableElapsedStandaloneCalendarEvent({
    ...past, end: { dateTime: "2099-01-01T11:00:00Z" },
  }, now), false, "moving a historical event into the future must re-enter sync");
});

test("elapsed standalone Calendar delta cannot update the current Todoist task", async () => {
  const mapping = { profile: "home", eventId: "old-calendar-event", taskId: "current-task", updatedAt: "2026-10-01T00:00:00Z" };
  const event = {
    id: mapping.eventId, status: "confirmed", summary: "Vehicle tax", description: "",
    start: { date: "2025-05-02" }, end: { date: "2025-05-03" },
    extendedProperties: { shared: { taskId: mapping.taskId, syncSource: "todoist-calendar-sync" } },
  };
  const audits = [];
  let mappingReads = 0, completedReads = 0, mappingWrites = 0, taskReads = 0, taskWrites = 0;
  const state = {
    async syncBlocked() { return false; },
    async getMappingByEvent() { mappingReads += 1; return structuredClone(mapping); },
    async getMappingByTask() { return structuredClone(mapping); },
    async getCompletedCalendarProjectionByEvent() { completedReads += 1; return undefined; },
    async mutationAllowed() { return true; },
    async putMapping() { mappingWrites += 1; },
    async recordMutation() {},
    async getSyncToken() { return "sync-token"; },
    async putSyncToken() {},
    async audit(_profile, action, detail) { audits.push({ action, detail }); },
  };
  const calendar = {
    async listDelta() { return { items: [event], nextSyncToken: "next-token" }; },
    async getTimeZone() { return "Europe/London"; },
  };
  const todoist = {
    async listProjectComments() { return []; },
    async getTask() { taskReads += 1; return { id: mapping.taskId, content: "Vehicle tax", due: { date: "2027-05-02" } }; },
    async upsertTask() { taskWrites += 1; },
  };
  const sync = new Synchronizer(state, undefined, async () => ({ calendar, todoist }));

  await sync.process({ id: "elapsed-calendar-delta", kind: "calendar", profile: "home", mode: "aws", receivedAt: new Date().toISOString(), headers: {}, body: "" });

  assert.equal(mappingReads, 0, "do not read EVENT# mapping for elapsed one-offs");
  assert.equal(completedReads, 0, "do not read permanent COMPLETED_EVENT# guard for elapsed one-offs");
  assert.equal(mappingWrites, 0);
  assert.equal(taskReads, 0);
  assert.equal(taskWrites, 0);
  assert.equal(audits.some(({ action }) => action === "calendar_elapsed_standalone_event_ignored"), true);
});

test("timed Calendar events project the start only and preserve existing end offsets", () => {
  const original = {
    id: "timed-event", status: "confirmed", summary: "Long meeting",
    start: { dateTime: "2026-09-01T09:30:00+01:00", timeZone: "Europe/London" },
    end: { dateTime: "2026-09-01T10:45:00+01:00", timeZone: "Europe/London" },
  };
  const task = { id: "timed-task", content: "Long meeting", due: { datetime: "2026-09-01T08:30:00Z", timezone: "Europe/London" } };
  assert.deepEqual(toTodoistTask(original).due, {
    datetime: "2026-09-01T09:30:00+01:00", timezone: "Europe/London",
  });
  assert.equal(hasCanonicalState({ ...original, end: { dateTime: "2026-09-01T13:00:00+01:00" } }, task), true);
  const updated = toCalendarEvent({ ...task, description: "Edited in Todoist" }, original);
  assert.deepEqual(updated.end, original.end, "preserve the exact end instead of converting it to UTC");
  assert.deepEqual(updated.start, { dateTime: task.due.datetime, timeZone: "Europe/London" });

  const moved = toCalendarEvent({ ...task, due: { datetime: "2026-09-01T09:00:00Z", timezone: "Europe/London" } }, original);
  assert.equal(Date.parse(moved.end.dateTime) - Date.parse(moved.start.dateTime), 75 * 60_000);
});

test("converts Todoist all-day and timed representations into valid Calendar spans", () => {
  const allDay = toCalendarEvent({ id: "task-all-day", content: "All day", due: { date: "2026-09-01" } });
  assert.deepEqual(allDay.start, { date: "2026-09-01" });
  assert.deepEqual(allDay.end, { date: "2026-09-02" });
  assert.equal(allDay.start.dateTime, undefined);
  assert.equal(allDay.end.dateTime, undefined);
  const calendar = toCalendarEvent({ id: "task-1", content: "Timed", due: { datetime: "2026-09-01T09:30:00+01:00", timezone: "Europe/London" } });
  assert.equal(calendar.start.dateTime, "2026-09-01T09:30:00+01:00");
  assert.equal(Date.parse(calendar.end.dateTime) - Date.parse(calendar.start.dateTime), 30 * 60_000);
  assert.equal(calendar.extendedProperties.shared.taskId, "task-1");
  const v1Timed = toCalendarEvent({ id: "task-v1", content: "Timed v1", due: { date: "2026-09-01T09:30:00Z", timezone: "Europe/London" } });
  assert.equal(v1Timed.start.dateTime, "2026-09-01T09:30:00Z");
  assert.equal(v1Timed.start.date, undefined);
});

test("rejects undated Todoist tasks from Calendar projection", () => {
  assert.throws(() => toCalendarEvent({ id: "task-undated", content: "No date", due: null }), /undated Todoist task/);
  assert.throws(() => toCalendarEvent({ id: "task-empty-due", content: "No usable date", due: {} }), /undated Todoist task/);
});

test("classifies Todoist due removal separately from deletion and completion", () => {
  const due = { date: "2026-09-01" };
  assert.deepEqual(todoistCalendarLifecycle({ event_name: "item:updated", event_data: { id: "task-1", content: "Task", due: null }, event_data_extra: { old_item: { id: "task-1", content: "Task", due } } }), {
    action: "delete_projection",
    reason: "due_removed",
    dueAdded: false,
  });
  assert.deepEqual(todoistCalendarLifecycle({ event_name: "item:updated", event_data: { id: "task-empty", content: "Task", due: {} }, event_data_extra: { old_item: { id: "task-empty", content: "Task", due } } }), {
    action: "delete_projection",
    reason: "due_removed",
    dueAdded: false,
  });
  assert.deepEqual(todoistCalendarLifecycle({ event_name: "item:updated", event_data: { id: "task-2", content: "Task", due: null } }), {
    action: "skip",
    reason: "undated",
    dueAdded: false,
  });
  assert.deepEqual(todoistCalendarLifecycle({ event_name: "item:updated", event_data: { id: "task-empty-new", content: "Task", due: {} } }), {
    action: "skip",
    reason: "undated",
    dueAdded: false,
  });
  assert.deepEqual(todoistCalendarLifecycle({ event_name: "item:updated", event_data: { id: "task-3", content: "Task", due: { date: "2026-09-02" } }, event_data_extra: { old_item: { id: "task-3", content: "Task", due: null } } }), {
    action: "upsert",
    reason: "eligible",
    dueAdded: true,
  });
  assert.deepEqual(todoistCalendarLifecycle({ event_name: "item:completed", event_data: { id: "task-4", content: "Task", due } }), {
    action: "skip",
    reason: "completed",
    dueAdded: false,
  });
  assert.deepEqual(todoistCalendarLifecycle({ event_name: "item:deleted", event_data: { id: "task-4", content: "Task", due, is_deleted: true } }), {
    action: "delete_projection",
    reason: "deleted",
    dueAdded: false,
  });
  assert.deepEqual(todoistCalendarLifecycle({ event_name: "item:updated", event_data: { id: "task-5", content: "Recurring", due: null }, event_data_extra: { old_item: { id: "task-5", content: "Recurring", due: { ...due, is_recurring: true } } } }), {
    action: "skip",
    reason: "undated",
    dueAdded: false,
  });
});

test("suppresses a stale due-removal echo after a recurring task due date is restored", async () => {
  const task = { id: "annual-recovery", content: "Annual review", project_id: profiles.home.todoistProjectId,
    due: { date: "2027-03-15", string: "every year starting 15 Mar 2027", is_recurring: true },
    updated_at: "2026-12-15T09:14:10Z" };
  const audits = [];
  let calendarDeletes = 0;
  let providerReads = 0;
  const state = {
    async audit(profile, action, detail) { audits.push({ profile, action, detail }); },
  };
  const calendar = { async deleteEvent() { calendarDeletes += 1; } };
  const todoist = {
    async listProjectComments() { return []; },
    async getTask(id) { providerReads += 1; assert.equal(id, task.id); return structuredClone(task); },
  };
  const sync = new Synchronizer(state, undefined, async () => ({ calendar, todoist }));
  await sync.process({ id: "stale-due-removal", kind: "todoist", profile: "home", mode: "aws",
    headers: {}, receivedAt: "2026-12-15T09:14:11Z",
    body: JSON.stringify({ event_name: "item:updated",
      event_data: { id: task.id, content: task.content, due: null },
      event_data_extra: { old_item: { id: task.id, content: task.content, due: { date: "2027-03-15" } } } }) });
  assert.equal(providerReads, 1);
  assert.equal(calendarDeletes, 0);
  assert.ok(audits.some(entry => entry.action === "todoist_stale_due_removal_suppressed"
    && entry.detail.currentDue === "2027-03-15"));
});

test("rechecks completion immediately before Calendar-to-Todoist mutation", async () => {
  const mapping = { profile: "home", eventId: "event-race", taskId: "task-race", updatedAt: "2026-09-28T10:00:00Z" };
  const event = {
    id: mapping.eventId,
    status: "confirmed",
    summary: "Edited after completion",
    description: "",
    start: { date: "2026-09-28" },
    end: { date: "2026-09-29" },
    extendedProperties: { shared: { taskId: mapping.taskId } },
  };
  const task = { id: mapping.taskId, content: "Before completion", description: "", due: { date: "2026-09-28" } };
  const marker = { profile: "home", taskId: mapping.taskId, eventId: mapping.eventId, completedAt: "2026-09-28T12:00:00Z" };
  let completionReads = 0;
  let todoistUpserts = 0;
  const audits = [];

  const state = {
    async syncBlocked() { return false; },
    async getMappingByTaskAnyProfile() { return mapping; },
    async getCompletedCalendarProjectionByEvent() {
      completionReads += 1;
      return completionReads === 1 ? undefined : marker;
    },
    async getMappingByEvent() { return mapping; },
    async getMappingByTask() { return mapping; },
    async mutationAllowed() { return true; },
    async getSyncToken() { return "sync-token"; },
    async putSyncToken() {},
    async audit(_profile, action, detail) { audits.push({ action, detail }); },
  };
  const calendar = {
    async listDelta() { return { items: [event], nextSyncToken: "next-token" }; },
  };
  const todoist = {
    async listProjectComments() { return []; },
    async getTask() { return task; },
    async upsertTask() { todoistUpserts += 1; return task; },
  };
  const sync = new Synchronizer(state, undefined, async () => ({ calendar, todoist }));

  await sync.process({
    id: "calendar-completion-race",
    kind: "calendar",
    profile: "home",
    mode: "aws",
    receivedAt: "2026-09-28T12:00:01Z",
    headers: {},
    body: "",
  });

  assert.equal(completionReads >= 2, true);
  assert.equal(todoistUpserts, 0);
  assert.equal(audits.some((entry) => entry.action === "calendar_completed_projection_ignored" && entry.detail.recheckedBeforeMutation === true), true);
});

test("a Calendar task correlation survives expired completion markers and blocks history reimport", async () => {
  const taskId = "synthetic-retired-task";
  const eventId = "synthetic-retained-event";
  const start = new Date(Date.now() + 3 * 24 * 60 * 60_000).toISOString().slice(0, 10);
  const event = {
    id: eventId, status: "confirmed", summary: "Historical task", description: "",
    start: { date: start }, end: { date: new Date(Date.parse(start) + 24 * 60 * 60_000).toISOString().slice(0, 10) },
    extendedProperties: { shared: {
      taskId, syncTaskId: taskId, syncEventId: eventId, syncSchemaVersion: "2",
      syncProfile: "home", syncCalendarId: profiles.home.calendarId,
    } },
  };
  const audits = [];
  let taskUpserts = 0;
  let taskReads = 0;
  const state = {
    async syncBlocked() { return false; },
    async mutationAllowed() { return true; },
    async getCompletedCalendarProjectionByEvent() { return undefined; },
    async getSyncToken() { return "synthetic-token"; },
    async putSyncToken() {},
    async audit(_profile, action, detail) { audits.push({ action, detail }); },
  };
  const calendar = {
    async listDelta() { return { items: [event], nextSyncToken: "next-token" }; },
    async getEvent(id) { assert.equal(id, eventId); return event; },
  };
  const todoist = {
    async listProjectComments() { return []; },
    async getTask(id) {
      assert.equal(id, taskId); taskReads++;
      throw Object.assign(new Error("not found"), { status: 404 });
    },
    async upsertTask() { taskUpserts++; return { id: "synthetic-relinked-task" }; },
  };
  const sync = new Synchronizer(state, undefined, async () => ({ calendar, todoist }));

  await sync.process({ id: "calendar-after-retention", kind: "calendar", profile: "home", mode: "aws",
    receivedAt: new Date().toISOString(), headers: {}, body: "" });

  assert.equal(taskReads, 1);
  assert.equal(taskUpserts, 0);
  const deferred = audits.find(entry => entry.action === "calendar_correlated_missing_task_deferred");
  assert.ok(deferred);
  assert.equal(deferred.detail.taskId, taskId);
});

test("allows a newer due-date re-add but suppresses stale dated webhooks", () => {
  const readded = todoistCalendarLifecycle({ event_name: "item:updated", event_data: { id: "task-1", content: "Task", due: { date: "2026-09-02" }, updated_at: "2026-09-01T12:01:00Z" }, event_data_extra: { old_item: { id: "task-1", content: "Task", due: null } } });
  assert.equal(canRecreateCalendarProjection(readded, "2026-09-01T12:01:00Z", "2026-09-01T12:00:00Z"), true);
  const stale = todoistCalendarLifecycle({ event_name: "item:updated", event_data: { id: "task-1", content: "Task", due: { date: "2026-09-01" }, updated_at: "2026-09-01T11:59:00Z" }, event_data_extra: { old_item: { id: "task-1", content: "Task", due: { date: "2026-08-31" } } } });
  assert.equal(canRecreateCalendarProjection(stale, "2026-09-01T11:59:00Z", "2026-09-01T12:00:00Z"), false);
  assert.equal(canRecreateCalendarProjection(stale, "2026-09-01T12:00:00Z", "2026-09-01T12:00:00Z"), false);
});

test("preserves duration within a representation and resets it when converting representations", () => {
  const timedEvent = {
    id: "event-timed",
    summary: "Task",
    start: { dateTime: "2026-09-01T09:30:00+01:00", timeZone: "Europe/London" },
    end: { dateTime: "2026-09-01T10:45:00+01:00", timeZone: "Europe/London" },
  };
  const timed = toCalendarEvent({ id: "task", content: "Task", due: { datetime: "2026-09-02T09:30:00+01:00", timezone: "Europe/London" } }, timedEvent);
  assert.equal(Date.parse(timed.end.dateTime) - Date.parse(timed.start.dateTime), 75 * 60_000);

  const allDay = toCalendarEvent({ id: "task", content: "Task", due: { date: "2026-09-02" } }, timedEvent);
  assert.deepEqual(allDay.start, { date: "2026-09-02" });
  assert.deepEqual(allDay.end, { date: "2026-09-03" });

  const timedFromAllDay = toCalendarEvent({ id: "task", content: "Task", due: { datetime: "2026-09-02T09:30:00Z", timezone: "Europe/London" } }, allDay);
  assert.equal(Date.parse(timedFromAllDay.end.dateTime) - Date.parse(timedFromAllDay.start.dateTime), 30 * 60_000);
});

test("detects canonical state to suppress bidirectional echo webhooks", () => {
  const task = { id: "task-1", content: "  Pay\ninvoice ", description: "  September ", due: { datetime: "2026-09-01T08:30:00Z", timezone: "Europe/London" } };
  const syncedEvent = {
    id: "event-1",
    summary: "Pay invoice",
    description: "September",
    start: { dateTime: "2026-09-01T09:30:00+01:00", timeZone: "Europe/London" },
    end: { dateTime: "2026-09-01T10:00:00+01:00", timeZone: "Europe/London" },
  };
  assert.equal(hasCanonicalState(syncedEvent, task), true);
  const floatingTask = { ...task, due: { date: "2026-09-01T09:30:00" } };
  assert.equal(hasCanonicalState(syncedEvent, floatingTask), true);
  assert.equal(hasCanonicalState({ ...syncedEvent, start: { date: "2026-09-01" }, end: { date: "2026-09-02" } }, task), false);
});

test("clears stale timed Todoist fields when Calendar becomes all-day", () => {
  assert.deepEqual(todoistTaskPayload({ content: "All day", due: { date: "2026-09-01" } }), {
    content: "All day",
    description: "",
    due_date: "2026-09-01",
    due_datetime: null,
    due_timezone: null,
  });
  assert.deepEqual(todoistTaskPayload({ content: "Timed", due: { datetime: "2026-09-01T09:30:00Z", timezone: "Europe/London" } }), {
    content: "Timed",
    description: "",
    due_datetime: "2026-09-01T09:30:00Z",
    due_timezone: "Europe/London",
  });
  assert.deepEqual(todoistTaskPayload({ content: "Recurring", due: {
    date: "2026-11-04", datetime: "2026-11-04T14:00:00Z", timezone: "Europe/London",
    string: "every Wednesday at 2:00pm starting 4 Nov 2026 ending 25 Nov 2026", lang: "en", is_recurring: true,
  } }), {
    content: "Recurring",
    description: "",
    due_string: "every Wednesday at 2:00pm starting 4 Nov 2026 ending 25 Nov 2026",
    due_lang: "en",
    due_datetime: "2026-11-04T14:00:00Z",
    due_timezone: "Europe/London",
  });
  assert.deepEqual(todoistTaskPayload({ content: "Annual", due: {
    date: "2027-03-15", string: "every year", is_recurring: true,
  } }), {
    content: "Annual",
    description: "",
    due_string: "every year",
    due_date: "2027-03-15",
  });
});

test("projects supported Todoist recurrence as a Calendar RRULE master", () => {
  const task = { id: "task-1", content: "Daily", due: { date: "2026-09-01", string: "every day", is_recurring: true } };
  const event = toCalendarEvent(task);
  assert.deepEqual(event.recurrence, ["RRULE:FREQ=DAILY"]);
  assert.deepEqual(event.start, { date: "2026-09-01" });
  assert.deepEqual(event.end, { date: "2026-09-02" });
  assert.equal(event.extendedProperties.shared.syncRecurrenceOwner, undefined);
  assert.equal(event.extendedProperties.shared.todoistRecurrence, "every day");
  assert.equal(todoistRecurrenceToRrule(task), "RRULE:FREQ=DAILY");
});

test("preserves the original RRULE anchor when Todoist advances to its next occurrence", () => {
  const first = { id: "task-1", content: "Daily", due: { date: "2026-09-01", string: "every day", is_recurring: true } };
  const master = { ...toCalendarEvent(first), id: "master-1", status: "confirmed" };
  const advanced = { ...first, due: { ...first.due, date: "2026-09-02" } };
  const updated = toCalendarEvent(advanced, master);
  assert.deepEqual(updated.start, { date: "2026-09-01" });
  assert.deepEqual(updated.end, { date: "2026-09-02" });
  assert.deepEqual(updated.recurrence, ["RRULE:FREQ=DAILY"]);
  assert.equal(hasCanonicalState(master, advanced), true);
});

test("does not translate Todoist recurrence expressions without a lossless RRULE mapping", () => {
  const completionRelative = { id: "task-relative", content: "Water plants", due: { date: "2026-09-01", string: "every! 3 days", is_recurring: true } };
  const ordinal = { id: "task-ordinal", content: "Report", due: { date: "2026-09-01", string: "every 1st monday", is_recurring: true } };
  assert.equal(todoistRecurrenceToRrule(completionRelative), undefined);
  assert.equal(todoistRecurrenceToRrule(ordinal), undefined);
  assert.equal(toCalendarEvent(completionRelative).recurrence, undefined);
});

test("translates common interval, weekday and timed recurrence phrases", () => {
  assert.equal(todoistRecurrenceToRrule({ id: "a", content: "A", due: { date: "2026-09-01", string: "every 2 weeks", is_recurring: true } }), "RRULE:FREQ=WEEKLY;INTERVAL=2");
  assert.equal(todoistRecurrenceToRrule({ id: "b", content: "B", due: { date: "2026-09-01", string: "every monday and friday", is_recurring: true } }), "RRULE:FREQ=WEEKLY;BYDAY=MO,FR");
  assert.equal(todoistRecurrenceToRrule({ id: "c", content: "C", due: { datetime: "2026-09-01T09:00:00+01:00", timezone: "Europe/London", string: "every day at 9am", is_recurring: true } }), "RRULE:FREQ=DAILY");
  assert.equal(todoistRecurrenceToRrule({ id: "d", content: "D", due: { datetime: "2026-09-19T09:30:00+01:00", timezone: "Europe/London", string: "every week 09:30", is_recurring: true } }), "RRULE:FREQ=WEEKLY");
  assert.equal(todoistRecurrenceToRrule({ id: "e", content: "E", due: { datetime: "2026-09-19T09:30:00+01:00", timezone: "Europe/London", string: "every saturday 09:30", is_recurring: true } }), "RRULE:FREQ=WEEKLY;BYDAY=SA");
  assert.equal(todoistRecurrenceToRrule({ id: "e-sunday", content: "E Sunday", due: { date: "2026-09-06", string: "every Sunday", is_recurring: true } }), "RRULE:FREQ=WEEKLY;BYDAY=SU",
    "the previously rejected ordinary weekly Sunday schedule has an exact RRULE mapping");
  assert.equal(todoistRecurrenceToRrule({ id: "f", content: "F", due: { datetime: "2026-09-19T09:30:00+01:00", timezone: "Europe/London", string: "every 2 weeks 09:30", is_recurring: true } }), "RRULE:FREQ=WEEKLY;INTERVAL=2");
  assert.equal(todoistRecurrenceToRrule({ id: "g", content: "G", due: { date: "2026-09-06", string: "every 2 weeks on Sunday", is_recurring: true } }), "RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=SU");
  assert.equal(todoistRecurrenceToRrule({ id: "h", content: "H", due: { date: "2026-09-06", string: "every other Sunday", is_recurring: true } }), undefined,
    "ambiguous shorthand remains gated until provider readback proves the normalized interval");
  assert.equal(todoistRecurrenceToRrule({ id: "i", content: "I", due: { date: "2026-09-06", string: "every 2 weeks Sunday", is_recurring: true } }), "RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=SU");
});

test("translates an anchored annual month-day Todoist recurrence", () => {
  const task = { id: "annual-date", content: "Annual date", due: { date: "2027-11-01", string: "every November 1", is_recurring: true } };
  const explicitAnnualRule = "RRULE:FREQ=YEARLY;BYMONTHDAY=1;BYMONTH=11";
  assert.equal(todoistRecurrenceToRrule(task), explicitAnnualRule);
  assert.equal(todoistRecurrenceToRrule({ ...task, due: { ...task.due, date: "2027-11-02" } }), undefined,
    "a month-day rule that conflicts with its due-date anchor must remain unsupported");
  assert.equal(todoistRecurrenceToRrule({ ...task, due: { ...task.due, date: "2027-02-31", string: "every February 31" } }), undefined,
    "an impossible calendar date must not become a yearly rule");
  assert.equal(todoistRecurrenceToRrule({ ...task, due: { datetime: "2027-11-01T00:30:00+14:00", string: "every November 1", is_recurring: true } }), undefined,
    "an offset datetime without a named timezone has no verified local recurrence anchor");
  assert.equal(todoistRecurrenceToRrule({ ...task, due: { datetime: "2027-11-01T00:30:00+14:00", timezone: "Europe/London", string: "every November 1", is_recurring: true } }), undefined,
    "a named timezone converts the instant to its local recurrence date before comparing the anchor");
  assert.equal(todoistRecurrenceToRrule({ ...task, due: { datetime: "2027-11-01T12:30:00+00:00", timezone: "Europe/London", string: "every November 1", is_recurring: true } }), explicitAnnualRule,
    "a named timezone accepts an instant whose local date matches the recurrence anchor");
  for (const phrase of ["every 1 November", "every November 1st", "every 1st November",
    "every 1 Nov", "every Nov 1", "EVERY 1ST NOVEMBER"]) {
    assert.equal(todoistRecurrenceToRrule({ ...task, due: { ...task.due, string: phrase } }), explicitAnnualRule, phrase);
  }
  assert.equal(todoistRecurrenceToRrule({ ...task, due: { ...task.due, string: "every 2 November" } }), undefined,
    "an explicit annual date must agree with the provider due anchor");
});

test("historical projection boundary preserves the mapped Calendar DTSTART in reverse recurrence checks", () => {
  const master = { id: "historical-master", start: { date: "2026-01-01", timeZone: "Europe/London" },
    recurrence: ["RRULE:FREQ=YEARLY"] };
  const task = { id: "historical-task", content: "Annual task", due: { date: "2027-01-01",
    string: "every year starting 1 Jan 2027", is_recurring: true } };
  assert.equal(todoistRecurrenceToRrule(task, { start: master.start.date, timeZone: "Europe/London" }), "RRULE:FREQ=YEARLY");
  assert.equal(calendarRecurrenceMatchesTodoist(master, task), true);
  const normalized = { ...task, due: { ...task.due, date: "2028-01-01", string: "every year starting 1 Jan" } };
  assert.equal(todoistRecurrenceToRrule(normalized, { start: master.start.date, timeZone: "Europe/London" }), "RRULE:FREQ=YEARLY");
  assert.equal(calendarRecurrenceMatchesTodoist(master, normalized), true,
    "yearless provider normalization can still be checked against the historical Calendar phase");
  const offPhase = { ...task, due: { ...task.due, string: "every year starting 2 Jan 2027" } };
  assert.equal(todoistRecurrenceToRrule(offPhase, { start: master.start.date, timeZone: "Europe/London" }), undefined);
  assert.equal(calendarRecurrenceMatchesTodoist(master, offPhase), false);
  assert.equal(master.start.date, "2026-01-01", "reverse translation never infers DTSTART from the active due");
});

test("projects Todoist normalized timed weekly recurrence as a Calendar RRULE master", () => {
  const task = {
    id: "trampoline",
    content: "trampoline",
    due: {
      datetime: "2026-09-19T09:30:00+01:00",
      timezone: "Europe/London",
      string: "every week 09:30",
      is_recurring: true,
    },
  };
  const event = toCalendarEvent(task);
  assert.deepEqual(event.recurrence, ["RRULE:FREQ=WEEKLY"]);
  assert.deepEqual(event.start, { dateTime: "2026-09-19T09:30:00+01:00", timeZone: "Europe/London" });
  assert.equal(event.extendedProperties.shared.syncRecurrenceOwner, undefined);
  assert.equal(event.extendedProperties.shared.todoistRecurrence, "every week 09:30");
});

test("validates Todoist HMAC over the exact raw body", () => {
  const body = '{"event_name":"item:added"}';
  const secret = "test secret";
  const signature = createHmac("sha256", secret).update(body).digest("base64");
  assert.equal(validTodoistSignature(body, signature, secret), true);
  assert.equal(validTodoistSignature(`${body} `, signature, secret), false);
});

test("Todoist canonical no-op preserves canonical project-comment mapping references", async () => {
  const task = {
    id: "task-canonical",
    project_id: profiles.home.todoistProjectId,
    content: "Canonical task",
    description: "",
    due: { date: "2026-10-05" },
    updated_at: "2026-10-05T18:00:00Z",
  };
  const event = {
    id: "event-canonical",
    status: "confirmed",
    summary: "Canonical task",
    description: "",
    start: { date: "2026-10-05" },
    end: { date: "2026-10-06" },
    extendedProperties: { shared: { taskId: task.id } },
  };
  const original = {
    profile: "home",
    projectId: profiles.home.todoistProjectId,
    eventId: event.id,
    taskId: task.id,
    projectCommentId: "project-comment-7",
    taskCommentId: "legacy-task-comment-2",
    mappingRevision: 7,
    updatedAt: "2026-10-05T17:00:00Z",
  };
  const initialComment={id:original.projectCommentId,project_id:profiles.home.todoistProjectId,
    content:serializeMappingComment({...original,calendarId:profiles.home.calendarId},profiles.home.todoistProjectId)};
  const comments=[initialComment];
  let fenceHeld = false;
  const state = {
    async beginTodoistCalendarWrite(id) {
      assert.equal(id, task.id);
      assert.equal(fenceHeld, false);
      fenceHeld = true;
      return "fence-token";
    },
    async endTodoistCalendarWrite(id, token) {
      assert.equal(id, task.id);
      assert.equal(token, "fence-token");
      assert.equal(fenceHeld, true);
      fenceHeld = false;
    },
    async syncBlocked() { return false; },
    async getMappingByTaskAnyProfile() { return structuredClone(original); },
    async acceptTaskVersion() { return true; },
    async getCalendarProjectionTombstone() { return undefined; },
    async getMappingByTask() { return structuredClone(original); },
    async mutationAllowed() { return true; },
    async getCompletedCalendarProjectionByEvent() { return undefined; },
    async audit() {},
  };
  const calendar = {
    async getEvent() {
      assert.equal(fenceHeld, true, "the fence precedes the provider lookup");
      return structuredClone(event);
    },
  };
  const sync = new Synchronizer(state, undefined, async () => ({ calendar, todoist: {
    async listProjectComments() { return comments.map(value=>structuredClone(value)); },
    async updateComment(id,content) { const index=comments.findIndex(value=>value.id===id);comments[index]={...comments[index],content};return structuredClone(comments[index]); },
    async upsertProjectComment(projectId,content,existingId) { const value={id:existingId||"new-comment",project_id:projectId,content};const index=comments.findIndex(entry=>entry.id===value.id);if(index<0)comments.push(value);else comments[index]=value;return structuredClone(value); },
    async getTask() { return structuredClone(task); } } }));

  await sync.process({
    id: "canonical-noop",
    kind: "todoist",
    profile: "home",
    mode: "aws",
    receivedAt: "2026-10-05T18:00:01Z",
    headers: {},
    body: JSON.stringify({ event_name: "item:updated", event_data: task }),
  });

  assert.equal(comments.length,1);
  assert.equal(fenceHeld, false, "the fence is released after the complete no-op workflow");
  const persisted=JSON.parse(comments[0].content.split("\n")[1]);
  assert.equal(persisted.projectId,profiles.home.todoistProjectId);
  assert.equal(persisted.taskId,task.id);
  assert.equal(persisted.eventId,event.id);
  assert.ok(persisted.mappingRevision>=7);
});

test("missing Todoist tasks are confirmed from live provider reads before stale deliveries are ignored", async () => {
  const audits = [];
  const state = {
    async audit(profile, action, detail) { audits.push({ profile, action, detail }); },
    async getMappingByTaskAnyProfile() { return undefined; },
    async listCompletedCalendarProjectionsByTask() { return []; },
    async mutationAllowed() { return true; },
    async syncBlocked() { return false; },
  };
  const todoist = {
    async listProjectComments() { return []; },
    async getTask() { const error = new Error("not found"); error.status = 404; throw error; },
  };
  const sync = new Synchronizer(state, undefined, async () => ({ calendar: { async findByTodoistTaskId() { return undefined; } }, todoist }));
  const erasedTask = { id: "erased-task-id", content: "Old item", due: { date: "2026-10-23" } };
  for (const eventName of ["item:updated", "item:deleted"]) {
    await sync.process({
      id: `old-${eventName}`, kind: "todoist", profile: "home", mode: "aws",
      receivedAt: new Date().toISOString(), headers: {},
      body: JSON.stringify({ event_name: eventName, event_data: { ...erasedTask, is_deleted: eventName === "item:deleted" } }),
    });
  }
  assert.equal(audits.length, 2);
  for (const audit of audits) {
    assert.equal(audit.action, "todoist_missing_task_delivery_ignored");
    assert.equal(audit.detail.reason, "provider_task_not_found");
  }
});

test("deleted Todoist task removes its exact project mapping comment even without DynamoDB mapping", async () => {
  const projectId = profiles.home.todoistProjectId;
  const taskId = "deleted-task-with-orphan-comment";
  const eventId = "linked-calendar-event";
  const content = serializeMappingComment({ profile: "home", projectId, taskId, eventId,
    updatedAt: "2026-11-11T12:00:00.000Z" }, projectId);
  const comment = { id: "app-mapping-comment", project_id: projectId, content };
  const userNote = { id: "user-authored-note", project_id: projectId, content: "Keep these personal notes" };
  const deletedComments = [];
  let commentExists = new Set([comment.id, userNote.id]);
  const state = {
    async getMappingByTaskAnyProfile() { return undefined; },
    async syncBlocked() { return false; },
    async mutationAllowed() { return true; },
    async listCompletedCalendarProjectionsByTask() { return []; },
    async audit() {},
  };
  const todoist = {
    async listProjectComments(id) { assert.equal(id, projectId); return [comment, userNote]; },
    async getTask() { const error = new Error("not found"); error.status = 404; throw error; },
    async getComment(id) {
      if (!commentExists.has(id)) { const error = new Error("not found"); error.status = 404; throw error; }
      return id === comment.id ? comment : userNote;
    },
    async deleteComment(id) { deletedComments.push(id); commentExists.delete(id); },
  };
  const calendar = {
    async findByTodoistTaskId() { return undefined; },
    async getEvent(id) { return {id,status:"confirmed",extendedProperties:{shared:{taskId}}}; },
    async deleteEvent(id) { deletedCalendarEvents.push(id); },
  };
  const deletedCalendarEvents=[];
  const sync = new Synchronizer(state, undefined, async () => ({ calendar, todoist }));

  await sync.process({ id: "deleted-task-orphan-comment", kind: "todoist", profile: "home", mode: "aws",
    receivedAt: "2026-11-11T12:01:00.000Z", headers: {},
    body: JSON.stringify({ event_name: "item:deleted", event_data: {
      id: taskId, content: "Deleted item", project_id: projectId, is_deleted: true,
    } }),
  });

  assert.deepEqual(deletedComments, [comment.id]);
  assert.deepEqual(deletedCalendarEvents,[eventId]);
  assert.equal(commentExists.has(comment.id), false);
  assert.equal(commentExists.has(userNote.id), true);
});

test("Calendar deletion failure preserves project-comment correlation for retry", async () => {
  const projectId = profiles.home.todoistProjectId;
  const taskId = "deleted-task-comment-retry";
  const mapping = { profile: "home", eventId: "event-retry", taskId, updatedAt: "2026-11-11T11:00:00.000Z" };
  const comment = { id: "app-mapping-comment-retry", project_id: projectId,
    content: serializeMappingComment({ profile: "home", projectId, taskId, eventId: "event-retry",
      updatedAt: "2026-11-11T12:00:00.000Z" }, projectId) };
  const effects = [];
  let commentExists = true;
  let calendarDeleteAttempts = 0;
  const state = {
    async getMappingByTaskAnyProfile() { return mapping; },
    async getMappingByTask() { return mapping; },
    async getCompletedCalendarProjectionByEvent() { return undefined; },
    async syncBlocked() { return false; },
    async mutationAllowed() { return true; },
    async listCompletedCalendarProjectionsByTask() { return []; },
    async deleteMapping() { assert.equal(commentExists, false); effects.push("mapping-delete"); },
    async purgeDeletedPair(input) { assert.equal(input.taskId, taskId); effects.push("state-purge"); return true; },
    async deleteCalendarProjectionTombstone() {},
    async recordMutation() {},
    async audit() {},
  };
  const todoist = {
    async listProjectComments() { return commentExists ? [comment] : []; },
    async getTask() { const error = new Error("not found"); error.status = 404; throw error; },
    async getComment() {
      if (!commentExists) { const error = new Error("not found"); error.status = 404; throw error; }
      return comment;
    },
    async deleteComment() {
      effects.push("comment-delete");
      commentExists = false;
    },
  };
  const calendar = { async deleteEvent() {
    effects.push("calendar-delete");
    calendarDeleteAttempts++;
    if (calendarDeleteAttempts === 1) { const error = new Error("provider unavailable"); error.status = 503; throw error; }
  } };
  const sync = new Synchronizer(state, undefined, async () => ({ calendar, todoist }));

  const delivery = { id: "deleted-task-comment-retry", kind: "todoist", profile: "home", mode: "aws",
    receivedAt: "2026-11-11T12:01:00.000Z", headers: {},
    body: JSON.stringify({ event_name: "item:deleted", event_data: {
      id: taskId, content: "Deleted item", project_id: projectId, is_deleted: true,
    } }),
  };
  await assert.rejects(sync.process(delivery), /provider unavailable/);
  assert.deepEqual(effects, ["calendar-delete"], "keep the exact provider mapping until Calendar confirms deletion");
  assert.equal(commentExists, true);
  await sync.process(delivery);
  assert.deepEqual(effects, ["calendar-delete", "calendar-delete", "state-purge", "comment-delete"],
    "the retry uses the same provider-native mapping and retires it after Calendar confirms absence");
  assert.equal(commentExists, false);
});

test("a stale due-bearing Todoist webhook uses current task state and cannot recreate an undated Calendar projection",async()=>{
  const projectId=profiles.home.todoistProjectId;
  const audits=[];let taskReads=0,calendarWrites=0;
  const current={id:"undated-task",content:"Reminder",project_id:projectId,
    is_completed:false,is_deleted:false,updated_at:"2026-11-12T12:00:00Z"};
  const state={async audit(_profile,action){audits.push(action);},async syncBlocked(){return false;},
    async acceptTaskVersion(){return true;}};
  const todoist={async listProjectComments(){return [];},async getTask(id){assert.equal(id,current.id);taskReads++;return current;}};
  const calendar={async upsertEvent(){calendarWrites++;throw new Error("stale task must not create a Calendar projection");}};
  const sync=new Synchronizer(state,undefined,async()=>({calendar,todoist}));
  await sync.process({id:"late-task-added",kind:"todoist",profile:"home",mode:"aws",
    receivedAt:"2026-11-12T12:01:00Z",headers:{},
    body:JSON.stringify({event_name:"item:added",event_data:{id:current.id,content:current.content,
      project_id:projectId,due:{date:"2026-11-20"}}})});
  assert.equal(taskReads,2);
  assert.equal(calendarWrites,0);
  assert.ok(audits.includes("todoist_calendar_skipped_undated"));
});

test("pending cancelled annual reset preserves a verified master while its instance listing catches up",async()=>{
  const task={
    id:"task-annual-after-reset",content:"Annual celebration",description:"",
    project_id:profiles.home.todoistProjectId,is_completed:false,is_deleted:false,
    updated_at:"2026-11-07T16:00:00Z",
    due:{date:"2027-08-16",is_recurring:true,string:"every year"},
  };
  let lease=false, mapping, link, completion=0, created=0, instanceReads=0, deletes=0;
  let receipt={profile:"home",taskId:task.id,oldEventId:"old-cancelled",
    operationId:"failed-repair",sourceUpdatedAt:task.updated_at,sourceDueDate:task.due.date,status:"pending"};
  const logs=[];
  const state={
    async beginTodoistCalendarWrite(){lease=true;return "owned-writer";},
    async endTodoistCalendarWrite(_,token){assert.equal(token,"owned-writer");lease=false;},
    async getMappingByTaskAnyProfile(){return mapping;},
    async getMappingByTask(){return mapping;},
    async getCancelledAnnualRecoveryReceipt(){return receipt;},
    async getCalendarProjectionTombstone(){return undefined;},
    async acceptTaskVersion(){return true;},
    async syncBlocked(){return false;},
    async mutationAllowed(){return true;},
    async putMapping(v){assert.equal(lease,true);mapping=structuredClone(v);},
    async putRecurrenceLink(v){assert.equal(lease,true);link=structuredClone(v);},
    async completeCancelledAnnualRecovery(){assert.ok(mapping);receipt=undefined;completion++;return true;},
    async recordRecurrence(){},async recordMutation(){},
    async audit(_profile,action,details){logs.push({action,details});},
  };
  let master;
  const calendar={
    async getEvent(id){
      if(id==="old-cancelled")return {id,status:"cancelled",updated:"2026-11-07T15:00:00Z"};
      if(master?.id===id)return structuredClone(master);
      const error=new Error("Calendar event not found");error.status=404;throw error;
    },
    async listLinkedEventsByTodoistTaskId(){
      return master?[{id:"old-cancelled",status:"cancelled"},master]
        :[{id:"old-cancelled",status:"cancelled"}];
    },
    async findByTodoistTaskId(){throw new Error("must not resurrect a cancelled link");},
    async upsertEvent(value,existingId){
      assert.equal(existingId,undefined);
      assert.deepEqual(value.recurrence,["RRULE:FREQ=YEARLY"]);
      created++;
      master={...structuredClone(value),id:"new-yearly-master",status:"confirmed"};
      return structuredClone(master);
    },
    async listInstances(id){
      assert.equal(id,"new-yearly-master");
      instanceReads++;
      if(instanceReads===1)return [];
      return [{
        id:"new-yearly-master_20270816",status:"confirmed",recurringEventId:id,
        summary:task.content,description:"",start:{date:task.due.date},
        end:{date:"2027-08-17"},originalStartTime:{date:task.due.date},
      }];
    },
    async listInstancesInWindow(id){
      return this.listInstances(id);
    },
    async deleteEventIfUnchanged(){deletes++;},
  };
  const todoist={async listProjectComments(){return [];},async getTask(id){assert.equal(id,task.id);return structuredClone(task);}};
  const sync=new Synchronizer(state,undefined,async()=>({calendar,todoist}));
  const delivery={id:"annual-update",kind:"todoist",profile:"home",mode:"aws",
    headers:{},receivedAt:"2026-11-07T16:00:01Z",
    body:JSON.stringify({event_name:"item:updated",event_data:task,
      event_data_extra:{old_item:{...task,due:{...task.due,is_recurring:false}}}})};
  await assert.rejects(sync.process(delivery),{name:"SafeProviderReplayError"});
  assert.equal(created,1);
  assert.equal(deletes,0,"a verified Calendar master is retained while instance visibility catches up");
  assert.equal(master.id,"new-yearly-master");
  assert.ok(logs.some(x=>x.action==="todoist_recurrence_calendar_instance_unresolved"
    && x.details.masterPreserved===true && x.details.outcome==="retryable"));

  await sync.process(delivery);
  assert.equal(created,1);
  assert.equal(instanceReads,2);
  assert.equal(completion,1);
  assert.equal(receipt,undefined);
  assert.equal(mapping.eventId,"new-yearly-master");
  assert.equal(mapping.recurrenceOwner,undefined);
  assert.equal(mapping.taskId,task.id);
  assert.equal(lease,false);
  assert.ok(logs.some(x=>x.action==="todoist_noop_canonical_state"),
    "the retry completes correlation against the already-created Calendar master");
});

test("pending annual recovery refuses to recreate a Calendar event if the user changes its due date",async()=>{
  const task={id:"task-source-shift",content:"Annual celebration",project_id:profiles.home.todoistProjectId,
    is_completed:false,is_deleted:false,updated_at:"2026-11-07T17:00:00Z",
    due:{date:"2027-08-17",string:"every year",is_recurring:true}};
  let created=0,held=false;
  const logs=[];
  const state={
    async beginTodoistCalendarWrite(){held=true;return "token";},
    async endTodoistCalendarWrite(){held=false;},
    async getMappingByTaskAnyProfile(){return undefined;},
    async getMappingByTask(){return undefined;},
    async getCancelledAnnualRecoveryReceipt(){return {profile:"home",taskId:task.id,
      oldEventId:"cancelled",sourceDueDate:"2027-08-16",sourceUpdatedAt:"2026-11-07T16:00:00Z"};},
    async getCalendarProjectionTombstone(){return undefined;},
    async acceptTaskVersion(){return true;},
    async syncBlocked(){return false;},
    async audit(_profile,action){logs.push(action);},
  };
  const calendar={async listLinkedEventsByTodoistTaskId(){created++;return [];}};
  const sync=new Synchronizer(state,undefined,async()=>({calendar,todoist:{async listProjectComments(){return [];},async getTask(){return task;}}}));
  await sync.process({id:"annual-edited",kind:"todoist",profile:"home",mode:"aws",
    headers:{},receivedAt:"2026-11-07T17:00:01Z",
    body:JSON.stringify({event_name:"item:updated",event_data:task})});
  assert.equal(created,0);
  assert.equal(held,false);
  assert.ok(logs.includes("todoist_cancelled_annual_projection_source_changed"));
});

test("pending standalone reset reuses exact Calendar ID after POST succeeded but acknowledgement was lost",async()=>{
  const {recoverySourceFingerprint,recoveryCounterpartEventId}=await import("../dist/cancelled-mapping-recovery-policy.js");
  const source={id:"task-378-post-lost",content:"One-off reminder",description:"",
    project_id:profiles.home.todoistProjectId,
    updated_at:"2026-11-07T17:00:00Z",is_completed:false,is_deleted:false,
    due:{date:"2027-08-16",is_recurring:false,string:"2027-08-16"}};
  const candidate=recoveryCounterpartEventId("home",source.id,"old-cancelled",source.updated_at);
  let receipt={profile:"home",taskId:source.id,oldEventId:"old-cancelled",
    sourceDueDate:source.due.date,sourceUpdatedAt:source.updated_at,status:"pending",
    sourcePolicy:"standalone",sourceFingerprint:recoverySourceFingerprint(source),
    candidateEventId:candidate};
  let mapping,providerPost=0,completion=0,lease=false,master;
  const state={
    async beginTodoistCalendarWrite(){assert.equal(lease,false);lease=true;return "writer-378";},
    async endTodoistCalendarWrite(_,token){assert.equal(token,"writer-378");lease=false;},
    async getMappingByTaskAnyProfile(){return mapping;},
    async getMappingByTask(){return mapping;},
    async getCancelledAnnualRecoveryReceipt(){return receipt;},
    async getCalendarProjectionTombstone(){return undefined;},
    async acceptTaskVersion(){return true;},
    async syncBlocked(){return false;},
    async mutationAllowed(){return true;},
    async putMapping(value){assert.equal(lease,true);mapping=structuredClone(value);},
    async completeCancelledAnnualRecovery(){
      assert.equal(mapping.eventId,candidate);
      assert.equal(mapping.recurrenceOwner,undefined);
      assert.equal(mapping.masterEventId,undefined);
      receipt=undefined;completion++;return true;
    },
    async recordMutation(){},async recordRecurrence(){},async audit(){},
  };
  const calendar={
    async listLinkedEventsByTodoistTaskId(){
      // Force stale shared-ID index: the new event is only visible by direct ID.
      return [{id:"old-cancelled",status:"cancelled"}];
    },
    async findByTodoistTaskId(){throw new Error("cancelled alias must never be adopted");},
    async getEvent(id){
      assert.equal(id,candidate);
      if(master)return structuredClone(master);
      const error=new Error("not found");error.status=404;throw error;
    },
    async upsertEvent(value,existingId){
      assert.equal(existingId,undefined);
      assert.equal(value.id,candidate);
      assert.equal(value.extendedProperties.shared.syncRecoveryFingerprint,receipt.sourceFingerprint);
      providerPost++;
      master={...structuredClone(value),status:"confirmed"};
      const error=new Error("response lost after Google created the event");
      error.status=503;throw error;
    },
  };
  const todoist={async listProjectComments(){return [];},async getTask(id){assert.equal(id,source.id);return structuredClone(source);}};
  const foreign={calendar:{async listLinkedEventsByTodoistTaskId(){return [];}},todoist};
  const synchronizer=new Synchronizer(state,undefined,async p=>p==="home"?{calendar,todoist}:foreign);
  const delivery=id=>({id,kind:"todoist",profile:"home",mode:"aws",
    headers:{},receivedAt:"2026-11-07T17:00:01Z",
    body:JSON.stringify({event_name:"item:updated",event_data:source})});
  await assert.rejects(synchronizer.process(delivery("lost-post-ack")),/response lost/);
  assert.equal(lease,false);
  assert.equal(providerPost,1);
  assert.equal(mapping,undefined);
  assert.ok(receipt,"pending receipt must survive a lost Calendar response");
  await synchronizer.process(delivery("retry-lost-post-ack"));
  assert.equal(providerPost,1,"replay must adopt the exact identity rather than creating another event");
  assert.equal(mapping.eventId,candidate);
  assert.equal(completion,1);
  assert.equal(receipt,undefined);
  assert.equal(lease,false);
});

test("20 canonical Calendar delta items and a duplicate replay use one inventory per operation and no provider writes", async t => {
  const profile = "home", {todoistProjectId:projectId,calendarId} = profiles[profile];
  const date = "2099-01-01";
  const tasks = Array.from({length:20},(_,i)=>({id:"task-"+i,project_id:projectId,content:"Task "+i,
    description:"details",due:{date,is_recurring:false}}));
  const events = tasks.map((task,i)=>({id:"event-"+i,status:"confirmed",summary:task.content,description:task.description,
    start:{date},end:{date:"2099-01-02"},extendedProperties:{shared:{
      taskId:task.id,syncTaskId:task.id,syncProfile:profile,syncCalendarId:calendarId,
      syncSchemaVersion:"2",syncEventId:"event-"+i,
    }}}));
  const comments = tasks.map((task,i)=>({id:"comment-"+i,project_id:projectId,content:serializeMappingComment({
    profile,projectId,calendarId,taskId:task.id,eventId:events[i].id,
    syncedTitle:task.content,syncedDescription:task.description,syncedDue:date,
    syncBaseline:providerSyncBaseline(task,events[i]),mappingRevision:7,updatedAt:new Date().toISOString(),
  },projectId)}));
  const calls = [];
  t.mock.method(globalThis,"fetch",async (url,init={})=>{
    const path=new URL(url).pathname;
    calls.push({path,method:init.method||"GET"});
    if(path.endsWith("/sync"))return Response.json({full_sync:true,sync_token:"snapshot",
      full_sync_date_utc:new Date().toISOString(),items:tasks,notes:[],project_notes:comments,
      projects:[{id:projectId}],user:{timezone:"Europe/London"}});
    if(new URL(url).searchParams.get("project_id")===projectId&&path.endsWith("/comments"))return Response.json({results:comments,next_cursor:null});
    const task=tasks.find(task=>path.endsWith("/tasks/"+task.id));
    if(task&&(init.method||"GET")==="GET")return Response.json(task);
    assert.fail("unexpected Todoist request "+path);
  });
  const audits=[];
  const state={
    async getSyncToken(){return "valid";},async putSyncToken(){},
    async syncBlocked(){return false;},async mutationAllowed(){return true;},
    async audit(_profile,action){audits.push(action);},
    async recordMutation(){assert.fail("canonical delta must not mutate");},
  };
  const sync=new Synchronizer(state,undefined,async current=>{
    assert.equal(current,profile,"canonical pair must not expand cross-profile discovery");
    return {todoist:new Todoist("528-canonical-delta"),calendar:{
      async listDelta(){return {items:events,nextSyncToken:"next"};},
      async getTimeZone(){return "Europe/London";},
      async getEvent(){assert.fail("canonical pair must not reread Calendar correlation");},
    }};
  });
  for(let run=0;run<2;run++){
    const start=calls.length;
    await sync.process({id:"528-canonical-"+run,kind:"calendar",profile,mode:"aws",
      receivedAt:new Date().toISOString(),headers:{},body:""});
    const batch=calls.slice(start);
    assert.equal(batch.filter(call=>call.path.endsWith("/sync")).length,0);
    const exact=batch.filter(call=>call.path.includes("/tasks/"));
    assert.equal(exact.length,20);
    assert.equal(new Set(exact.map(call=>call.path)).size,20);
    assert.equal(batch.filter(call=>call.path.endsWith("/comments")).length,1);
    assert.equal(batch.length,21,"one project-only inventory and no provider writes");
  }
  assert.equal(audits.filter(action=>action==="calendar_noop_canonical_state").length,40);
});

test("Calendar delta fresh evidence ignores unrelated task metadata but defers relevant edits and disappearance", async () => {
  const {verifyCalendarDeltaTaskUnchanged} = await import("../dist/sync.js");
  const {failedDeliveryDisposition} = await import("../dist/sqs-failure-policy.js");
  const before = {id:"task",project_id:"project",content:"Original",description:"details",
    due:{date:"2099-01-01",is_recurring:false},priority:1,labels:[],updated_at:"old"};
  let reads=0;
  await verifyCalendarDeltaTaskUnchanged({async getTask(id,refresh=true) {
    assert.equal(id,before.id);assert.equal(refresh,true);reads++;
    return {...before,priority:4,labels:["changed"],updated_at:"new",due:{is_recurring:false,date:"2099-01-01"}};
  }},before);
  assert.equal(reads,1);
  for (const current of [{...before,content:"Concurrent edit"},{...before,project_id:"moved"},
    {...before,is_completed:true},{...before,due:{date:"2099-02-01"}},{...before,is_deleted:true}]) {
    await assert.rejects(verifyCalendarDeltaTaskUnchanged({async getTask(){return current;}},before), error => {
      assert.equal(error.code,"calendar_delta_task_changed");
      assert.equal(failedDeliveryDisposition(error,{kind:"calendar"},false,1).kind,"retry_fifo");
      return true;
    });
  }
  await assert.rejects(verifyCalendarDeltaTaskUnchanged({async getTask(){throw Object.assign(new Error("gone"),{status:404});}},before),
    {code:"calendar_delta_task_changed"});
  await assert.rejects(verifyCalendarDeltaTaskUnchanged({async getTask(){throw Object.assign(new Error("forbidden"),{status:403});}},before),
    {status:403});
});

test("completed Calendar item boundary permits replay after later cooldown without repeating committed fixture creation", async () => {
  const {failedDeliveryDisposition} = await import("../dist/sqs-failure-policy.js");
  const {createObservedProviderClientFactory} = await import("../dist/mutation-budget.js");
  const items=[{id:"first"},{id:"second"}], committed=new Set();
  let cursor="old", writes=0, totalAttempt=false, itemAttempt=false, rateLimited=true;
  const factory=createObservedProviderClientFactory(()=>{totalAttempt=true;itemAttempt=true;},async()=>({
    calendar:{async listDelta(){return {items,nextSyncToken:"new"};}},
    todoist:{async upsertTask(event){writes++;return {id:event.id};}},
  }));
  const state={async getSyncToken(){return cursor;},async putSyncToken(_p,value){cursor=value;},async audit(){}};
  let earlierUnverified=false, verifyFirst=true;
  const sync=new Synchronizer(state,undefined,factory,verified=>{
    if(itemAttempt&&!verified)earlierUnverified=true;
    itemAttempt=false;
  });
  // Exercise real delta orchestration and observed provider boundary with a
  // minimal idempotent item fixture. Full native mapping replay is covered
  // separately by provider integration and live acceptance tests.
  sync.applyCalendarEvent=async (_delivery,event,_calendar,todoist,markReplayVerified)=>{
    if(committed.has(event.id)) return;
    if(event.id==="second" && rateLimited) throw Object.assign(new Error("cooldown"),{status:429,code:"todoist_account_cooldown"});
    await todoist.upsertTask(event);
    committed.add(event.id);
    if(event.id!=="first" || verifyFirst) markReplayVerified();
  };
  const delivery={id:"boundary",kind:"calendar",profile:"home",mode:"aws",headers:{},body:"",receivedAt:new Date().toISOString()};
  await assert.rejects(sync.process(delivery),error=>{
    assert.equal(totalAttempt,true);
    assert.equal(itemAttempt,false);
    assert.equal(failedDeliveryDisposition(error,delivery,totalAttempt,5,earlierUnverified||itemAttempt).kind,"retry_fifo");
    return true;
  });
  assert.equal(cursor,"old");
  assert.equal(writes,1);
  rateLimited=false; totalAttempt=false;itemAttempt=false;
  await sync.process(delivery);
  assert.equal(cursor,"new");
  assert.equal(writes,2);
  assert.deepEqual([...committed],["first","second"]);

  // A mutation followed by a non-convergence diagnostic (normal return, no
  // verified boundary) must stay quarantinable even after a later read-only item.
  items.splice(1,0,{id:"read-only"});
  committed.clear(); committed.add("read-only");
  cursor="old";writes=0;rateLimited=true;verifyFirst=false;
  totalAttempt=false;itemAttempt=false;earlierUnverified=false;
  await assert.rejects(sync.process(delivery),error=>{
    assert.equal(earlierUnverified,true);
    assert.equal(itemAttempt,false);
    assert.equal(failedDeliveryDisposition(error,delivery,totalAttempt,5,earlierUnverified||itemAttempt).reason,"partial_provider_mutation");
    return true;
  });
  assert.equal(cursor,"old");
  assert.equal(writes,1);
});

test("hash-only standalone baseline preserves delayed Calendar delta protection",()=>{
  const baseline={metadataBaseline:mirroredMetadataBaseline({syncedTitle:"Original",syncedDescription:"first\nsecond"}),syncedDue:"2026-11-30T10:00:00Z"};
  const event={summary:"Original",description:"first\nsecond",start:{dateTime:baseline.syncedDue}};
  const task={content:"Original",description:"first second",due:{datetime:baseline.syncedDue}};
  assert.equal(calendarDeltaIsStaleAgainstTodoist(baseline,event,task),true);
  assert.equal(calendarDeltaIsStaleAgainstTodoist(baseline,{...event,description:"Calendar edit"},task),false);
});

test("title-only legacy hash baseline retains stale delta protection for empty descriptions",()=>{
  const legacy={syncedTitle:"Original",syncedDue:"2026-11-30T10:00:00Z"};
  const hashed={metadataBaseline:mirroredMetadataBaseline(legacy),syncedDue:legacy.syncedDue};
  const event={summary:"Original",start:{dateTime:legacy.syncedDue}};
  const task={content:"New Todoist title",description:"New notes",due:{datetime:legacy.syncedDue}};
  assert.equal(calendarDeltaIsStaleAgainstTodoist(legacy,event,task),true);
  assert.equal(calendarDeltaIsStaleAgainstTodoist(hashed,event,task),true);
  assert.equal(calendarDeltaIsStaleAgainstTodoist(hashed,{...event,description:"Calendar edit"},task),false);
});
