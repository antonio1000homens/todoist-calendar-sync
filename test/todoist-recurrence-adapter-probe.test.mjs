import test from "node:test";
import assert from "node:assert/strict";
import { profiles } from "../dist/config.js";
import { runTodoistRecurrenceAdapterProbe } from "../scripts/todoist-recurrence-adapter-probe.mjs";

const MARKER = "Codex #510 Todoist REST adapter probe unit-test";
const PHRASES = ["every 15 Mar", "every year", "every year starting 15 Mar", "every 15 Mar starting 15 Mar"];

function fixture(id, { accept = true, projectId = "inbox-project" } = {}) {
  const task = { id, project_id: projectId, content: `${MARKER} ${id}`, description: "Disposable probe fixture",
    due: { date: "2027-03-15", string: "15 Mar 2027", is_recurring: false } };
  let current = structuredClone(task);
  const calls = [];
  const todoist = {
    async getTask(taskId) {
      assert.equal(taskId, id);
      if (!current) throw Object.assign(new Error("not found"), { status: 404 });
      return structuredClone(current);
    },
    async upsertTask(payload, taskId) {
      assert.equal(payload.due.date, "2027-03-15");
      calls.push({ method: "upsertTask", id: taskId, dueString: payload.due.string });
      current = { ...current, due: accept ? { date: "2027-03-15", string: payload.due.string,
        is_recurring: true, timezone: "Europe/London" } : { date: "2027-03-15", is_recurring: false } };
      return structuredClone(current);
    },
    async request(path, init) {
      calls.push({ method: init.method, path });
      assert.equal(path, `/tasks/${id}`);
      assert.equal(init.method, "DELETE");
      current = undefined;
    },
  };
  return { task, todoist, calls, get current() { return current; } };
}

function clientFor(fixtures) {
  const byId = new Map(fixtures.map(f => [f.task.id, f.todoist]));
  return {
    getTask: async id => byId.get(id).getTask(id),
    upsertTask: async (payload, id) => byId.get(id).upsertTask(payload, id),
    request: async (path, init) => {
      const id = [...byId.keys()].find(key => path === `/tasks/${key}`);
      return byId.get(id).request(path, init);
    },
  };
}

const ids = () => PHRASES.map((_, index) => `probe-${index}`);

test("annual REST adapter probe tests phrases on isolated tasks and cleans them", async () => {
  const fixtures = ids().map(id => fixture(id));
  const result = await runTodoistRecurrenceAdapterProbe({ todoist: clientFor(fixtures), taskIds: ids() });
  assert.equal(result.status, "passed");
  assert.deepEqual(result.attempts.map(attempt => attempt.requestedDueString), PHRASES);
  assert.deepEqual(result.attempts.map(attempt => attempt.accepted), [true, true, true, true]);
  assert.deepEqual(result.cleanups.map(cleanup => cleanup.verified), [true, true, true, true]);
  assert.ok(fixtures.every(f => f.current === undefined));
});

test("persistent annual conversion failures are reported and all exact tasks are cleaned", async () => {
  const fixtures = ids().map(id => fixture(id, { accept: false }));
  const result = await runTodoistRecurrenceAdapterProbe({ todoist: clientFor(fixtures), taskIds: ids() });
  assert.equal(result.status, "failed");
  assert.deepEqual(result.attempts.map(attempt => attempt.accepted), [false, false, false, false]);
  assert.deepEqual(result.cleanups.map(cleanup => cleanup.verified), [true, true, true, true]);
  assert.ok(fixtures.every(f => f.current === undefined));
});

test("probe refuses configured sync tasks without mutating them", async () => {
  const configuredProjectId = profiles.antonio.todoistProjectId;
  const fixtures = ids().map((id, index) => fixture(id, { projectId: index === 0 ? configuredProjectId : "inbox-project" }));
  const result = await runTodoistRecurrenceAdapterProbe({ todoist: clientFor(fixtures), taskIds: ids() });
  assert.equal(result.status, "failed");
  assert.equal(result.attempts.length, 3);
  assert.deepEqual(result.cleanups.map(cleanup => cleanup.verified), [false, true, true, true]);
  assert.equal(fixtures[0].current.id, fixtures[0].task.id);
  assert.ok(fixtures.slice(1).every(f => f.current === undefined));
  assert.equal(fixtures[0].calls.length, 0);
});
