import assert from "node:assert/strict";
import test from "node:test";

import { profiles } from "../dist/config.js";
import { SnapshotReconciler } from "../dist/reconciliation.js";
import { MutationBudgetExhaustedError } from "../dist/mutation-budget.js";
import { serializeMappingComment } from "../dist/mapping-comments.js";

const HOME = profiles.home.todoistProjectId;
const commentsFor = mappings => mappings.map((mapping, index) => ({
  id: `mapping-${index}`, project_id: HOME, content: serializeMappingComment(mapping, HOME),
}));

function task(id) {
  return {
    id,
    project_id: HOME,
    content: `Task ${id}`,
    description: "",
    due: { date: "2026-09-10" },
    updated_at: "2026-09-08T09:00:00Z",
  };
}

function event(id) {
  return {
    id: `event-${id}`,
    status: "confirmed",
    summary: `Task ${id}`,
    description: "",
    start: { date: "2026-09-10" },
    end: { date: "2026-09-11" },
    extendedProperties: { shared: { taskId: id } },
  };
}

function baseline(t, e) {
  return {
    todoist: {
      content: t.content,
      description: "",
      due: { date: "2026-09-10", datetime: null, timezone: null, isRecurring: false },
    },
    calendar: {
      status: "confirmed",
      summary: e.summary,
      description: "",
      start: { date: "2026-09-10", dateTime: null, timeZone: null },
    },
    updatedAt: "2026-09-08T08:00:00Z",
  };
}

test("snapshot reconciliation resumes after the last processed task id and does not rerun recurrence work", async () => {
  const ids = ["task-1", "task-2", "task-3", "task-4", "task-5"];
  const tasks = ids.map(task);
  const events = new Map(ids.map((id) => [`event-${id}`, event(id)]));
  const mappings = ids.map((id) => ({
    profile: "home",
    projectId: HOME,
    eventId: `event-${id}`,
    taskId: id,
    updatedAt: "2026-09-08T08:00:00Z",
  }));
  const baselines = new Map(ids.map((id) => [id, baseline(task(id), event(id))]));
  const inspectedEvents = [];
  const audits = [];
  let recurrenceRuns = 0;
  const recurrence = { total: 3, converged: 2, repaired: 0, unsupported: 1, excluded: 0, blocked: 0, stale: 0, unverified: 0 };

  const state = {
    async syncBlocked() { return false; },
    async audit(profile, action, detail) { audits.push({ profile, action, detail }); },
  };
  const store = {
    async getBaseline(_profile, taskId) { return baselines.get(taskId); },
    async putBaseline() {},
    async deleteBaseline() {},
  };
  const clients = async () => ({
    todoist: {
      async listTasks() { return [...tasks].reverse(); },
      async getTask(taskId) { return tasks.find((candidate) => candidate.id === taskId); },
      async listProjectComments() { return commentsFor([...mappings].reverse()); },
    },
    calendar: {
      async getEvent(eventId) {
        inspectedEvents.push(eventId);
        return events.get(eventId);
      },
    },
  });

  const reconciler = new SnapshotReconciler(
    state,
    clients,
    store,
    async () => {},
    async () => { recurrenceRuns += 1; return recurrence; },
  );

  const first = await reconciler.reconcile("home", undefined, 2);
  assert.deepEqual(first.continuation, { sequence: 1, phase: "mapped", afterTaskId: "task-2", recurrence });
  assert.equal(first.processedCandidates, 2);
  assert.equal(first.counts.recurrence_converged, 2);
  assert.equal(first.counts.recurrence_unsupported, 1);
  assert.equal(first.counts.recurrence_reported, 1);

  const second = await reconciler.reconcile("home", first.continuation, 2);
  assert.deepEqual(second.continuation, { sequence: 2, phase: "mapped", afterTaskId: "task-4", recurrence });
  assert.equal(second.processedCandidates, 2);

  const third = await reconciler.reconcile("home", second.continuation, 2);
  assert.equal(third.continuation, undefined);
  assert.equal(third.processedCandidates, 1);

  assert.equal(recurrenceRuns, 1);
  assert.deepEqual(inspectedEvents, ids.map((id) => `event-${id}`));
  assert.equal(audits.filter((entry) => entry.action === "todoist_snapshot_reconcile_chunk_completed").length, 2);
  assert.equal(audits.filter((entry) => entry.action === "todoist_snapshot_reconcile_completed").length, 1);
});

test("mapped recurring occurrence 400 fails closed with the exact item and permits a fresh reconciliation", async () => {
  const eventId = "5rio60tp27c1g98p449p5curbl_20261016T152000Z";
  const mappings = ["task-1", "task-2", "task-3"].map((id) => ({
    profile: "home", projectId: HOME, taskId: id,
    eventId: id === "task-2" ? eventId : `event-${id}`,
  }));
  const tasks = mappings.map((mapping) => task(mapping.taskId));
  const audits = [];
  const inspected = [];
  let rejectOccurrence = true;
  let deletedTasks = 0;
  const state = {
    async syncBlocked() { return false; },
    async audit(profile, action, detail) { audits.push({ profile, action, detail }); },
  };
  const store = {
    async getBaseline(_profile, taskId) {
      const mapping = mappings.find((m) => m.taskId === taskId);
      return baseline(task(taskId), { ...event(taskId), id: mapping.eventId });
    },
  };
  const clients = async () => ({
    todoist: {
      async listTasks() { return tasks; },
      async deleteTask() { deletedTasks++; },
      async listProjectComments() { return commentsFor(mappings); },
    },
    calendar: {
      async getEvent(id) {
        inspected.push(id);
        if (id === eventId && rejectOccurrence) {
          throw Object.assign(new Error("Provider request failed: 400"), {
            status: 400,
            body: JSON.stringify({ error: { errors: [{ reason: "invalid" }], message: "Private event detail" } }),
          });
        }
        const mapping = mappings.find((m) => m.eventId === id);
        return { ...event(mapping.taskId), id };
      },
      async deleteEvent() { throw new Error("Calendar deletion must not happen"); },
    },
  });
  const reconciler = new SnapshotReconciler(state, clients, store, async () => {}, async () => {});
  const continuation = { phase: "mapped", sequence: 1 };
  await assert.rejects(reconciler.reconcile("home", continuation, 3), (error) => {
    assert.equal(error.name, "ReconciliationItemError");
    assert.equal(error.status, 400);
    assert.match(error.message, /task task-2.*event 5rio60tp27c1g98p449p5curbl_20261016T152000Z.*invalid/);
    return true;
  });
  assert.deepEqual(inspected, ["event-task-1", eventId]);
  assert.equal(deletedTasks, 0);
  const incident = audits.find((entry) => entry.action === "todoist_snapshot_reconcile_item_failed");
  assert.deepEqual(incident.detail, {
    stage: "mapped", taskId: "task-2", eventId, seriesId: undefined,
    providerStatus: 400, providerReason: "invalid",
  });

  // A manually requested fresh pass restarts from current state. There is no
  // blind replay, and the earlier 400 never reclassified the event as deleted.
  rejectOccurrence = false;
  const retry = await reconciler.reconcile("home", continuation, 3);
  assert.equal(retry.processedCandidates, 3);
  assert.equal(retry.counts.noop, 3);
  assert.equal(deletedTasks, 0);
});

test("mixed-case mapped and unmapped cursors inspect each exact candidate once and report exclusions separately", async () => {
  const mappedIds = ["6hA", "6ha", "6hZ", "6hz"];
  const unmappedIds = ["6jA", "6ja", "6jZ", "6jz"];
  const tasks = [...mappedIds, ...unmappedIds].map(task);
  const mappings = mappedIds.map(id => ({ profile: "home", projectId: HOME, taskId: id,
    eventId: `event-${id}`, updatedAt: "2026-09-08T08:00:00Z" }));
  const visited = [], reads = [], repairs = [];
  const excluded = new Set(["6hZ", ...unmappedIds]);
  const state = {
    async explicitlyExcluded(_profile, {taskId}) { visited.push(taskId); return excluded.has(taskId); },
    async syncBlocked() { return false; },
    async audit() {},
  };
  const store = { async getBaseline(_profile, id) { return baseline(task(id), event(id)); } };
  const clients = async () => ({
    todoist: {
      async listTasks() { return [...tasks].reverse(); },
      async getTask(id) { reads.push(id); return tasks.find(t => t.id === id); },
      async listProjectComments() { return commentsFor([...mappings].reverse()); },
    },
    calendar: { async getEvent(id) { return event(id.slice("event-".length)); } },
  });
  const recurrence = { total: 0, converged: 0, repaired: 0, unsupported: 0, excluded: 0, blocked: 0, stale: 0, unverified: 0 };
  const reconciler = new SnapshotReconciler(state, clients, store, async delivery => repairs.push(delivery), async () => recurrence);
  let continuation, total = 0, blocked = 0, excludedCount = 0, noop = 0;
  for (let i = 0; i < 12; i++) {
    const result = await reconciler.reconcile("home", continuation, 1);
    total += result.processedCandidates;
    blocked += result.counts.blocked;
    excludedCount += result.counts.excluded;
    noop += result.counts.noop;
    continuation = result.continuation;
    if (!continuation) break;
  }
  assert.equal(continuation, undefined);
  assert.equal(total, 8);
  assert.deepEqual(visited, [...mappedIds.sort(), ...unmappedIds.sort()]);
  assert.deepEqual(reads, mappedIds.filter(id => !excluded.has(id)));
  assert.equal(excludedCount, 5);
  assert.equal(noop, 3);
  assert.equal(blocked, 0);
  assert.deepEqual(repairs, []);
});

test("mapped budget stop checkpoints completed candidates, not partially processed item", async t => {
  const ids=["task-a","task-b","task-c"];
  const mappings=ids.map(id=>({profile:"home",projectId:HOME,taskId:id,eventId:`event-${id}`,updatedAt:"2026-09-08T08:00:00Z"}));
  const calls=[], writes=[];
  let stopped=false, recurrenceRuns=0;
  t.mock.method(SnapshotReconciler.prototype,"reconcileMappedIdentity",async (_profile,group)=>{
    const id=group[0].taskId; calls.push(id);
    if(id==="task-b"&&!stopped){stopped=true;writes.push(id);throw new MutationBudgetExhaustedError(10,10,"todoist","deleteComment","home");}
    return "noop";
  });
  const state={async audit(){}};
  const clients=async()=>({todoist:{async listTasks(){return ids.map(task);},async listProjectComments(){return commentsFor(mappings);}},calendar:{}});
  const reconciler=new SnapshotReconciler(state,clients,undefined,async()=>{},async()=>{recurrenceRuns++;return {total:0,converged:0,repaired:0,unsupported:0,excluded:0,blocked:0,stale:0,unverified:0};});
  const first=await reconciler.reconcile("home",undefined,20);
  assert.equal(first.budgetDeferred,true);assert.equal(first.counts.noop,1);assert.equal(first.processedCandidates,1);
  assert.equal(first.continuation.afterTaskId,"task-a");assert.equal(first.continuation.sequence,1);
  const second=await reconciler.reconcile("home",first.continuation,20);
  assert.equal(second.counts.noop,2);assert.equal(second.processedCandidates,2);assert.equal(second.continuation,undefined);
  assert.deepEqual(calls,["task-a","task-b","task-b","task-c"]);assert.deepEqual(writes,["task-b"]);
  assert.equal(recurrenceRuns,1);assert.equal(second.counts.recurrence_reported,0);
});

test("partially repaired unmapped task is checked via its new mapping rather than recreated", async t=>{
  const id="task-a", mappings=[], visits=[];
  t.mock.method(SnapshotReconciler.prototype,"reconcileUnmappedTask",async(_profile,candidate)=>{
    visits.push("create:"+candidate.id);
    mappings.push({profile:"home",projectId:HOME,taskId:id,eventId:"event-a",updatedAt:"2026-09-08T08:00:00Z"});
    throw new MutationBudgetExhaustedError(10,10,"todoist","upsertProjectComment","home");
  });
  t.mock.method(SnapshotReconciler.prototype,"reconcileMappedIdentity",async(_profile,group)=>{
    visits.push("verify:"+group[0].taskId);return "noop";
  });
  const clients=async()=>({todoist:{async listTasks(){return [task(id)];},async listProjectComments(){return commentsFor(mappings);}},calendar:{}});
  const reconciler=new SnapshotReconciler({async audit(){}},clients,undefined,async()=>{},async()=>{});
  const first=await reconciler.reconcile("home",undefined,20);
  assert.equal(first.budgetDeferred,true);assert.equal(first.processedCandidates,0);
  assert.equal(first.continuation.phase,"unmapped");assert.equal(first.continuation.retryTaskId,id);
  const second=await reconciler.reconcile("home",first.continuation,20);
  assert.equal(second.processedCandidates,1);assert.equal(second.counts.noop,1);assert.equal(second.continuation,undefined);
  assert.deepEqual(visits,["create:"+id,"verify:"+id]);
});
