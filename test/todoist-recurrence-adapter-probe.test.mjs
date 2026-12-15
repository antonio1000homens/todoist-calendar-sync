import test from "node:test";
import assert from "node:assert/strict";
import { profiles } from "../dist/config.js";
import { runTodoistRecurrenceAdapterProbe } from "../scripts/todoist-recurrence-adapter-probe.mjs";

const MARKER = "Codex #510 Todoist REST adapter probe unit-test";
const PHRASES = ["every 15 Mar starting 15 Mar 2027", "every year starting 15 Mar 2027"];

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

test("annual REST adapter probe tests both phrases on isolated tasks and cleans them", async () => {
  const a = fixture("probe-a");
  const b = fixture("probe-b");
  const todoist = {
    getTask: async id => (id === a.task.id ? a.todoist : b.todoist).getTask(id),
    upsertTask: async (payload, id) => (id === a.task.id ? a.todoist : b.todoist).upsertTask(payload, id),
    request: async (path, init) => (path.includes(a.task.id) ? a.todoist : b.todoist).request(path, init),
  };
  const result = await runTodoistRecurrenceAdapterProbe({ todoist, taskIds: [a.task.id, b.task.id] });
  assert.equal(result.status, "passed");
  assert.deepEqual(result.attempts.map(attempt => attempt.requestedDueString), PHRASES);
  assert.deepEqual(result.attempts.map(attempt => attempt.accepted), [true, true]);
  assert.deepEqual(result.cleanups.map(cleanup => cleanup.verified), [true, true]);
  assert.equal(a.current, undefined);
  assert.equal(b.current, undefined);
});

test("persistent annual conversion failures are reported and both exact tasks are cleaned", async () => {
  const a = fixture("probe-a", { accept: false });
  const b = fixture("probe-b", { accept: false });
  const todoist = {
    getTask: async id => (id === a.task.id ? a.todoist : b.todoist).getTask(id),
    upsertTask: async (payload, id) => (id === a.task.id ? a.todoist : b.todoist).upsertTask(payload, id),
    request: async (path, init) => (path.includes(a.task.id) ? a.todoist : b.todoist).request(path, init),
  };
  const result = await runTodoistRecurrenceAdapterProbe({ todoist, taskIds: [a.task.id, b.task.id] });
  assert.equal(result.status, "failed");
  assert.deepEqual(result.attempts.map(attempt => attempt.accepted), [false, false]);
  assert.deepEqual(result.cleanups.map(cleanup => cleanup.verified), [true, true]);
  assert.equal(a.current, undefined);
  assert.equal(b.current, undefined);
});

test("probe refuses configured sync tasks without mutating them", async () => {
  const configuredProjectId = profiles.antonio.todoistProjectId;
  const a = fixture("probe-a", { projectId: configuredProjectId });
  const b = fixture("probe-b");
  const todoist = {
    getTask: async id => (id === a.task.id ? a.todoist : b.todoist).getTask(id),
    upsertTask: async (payload, id) => (id === a.task.id ? a.todoist : b.todoist).upsertTask(payload, id),
    request: async (path, init) => (path.includes(a.task.id) ? a.todoist : b.todoist).request(path, init),
  };
  const result = await runTodoistRecurrenceAdapterProbe({ todoist, taskIds: [a.task.id, b.task.id] });
  assert.equal(result.status, "failed");
  assert.equal(result.attempts.length, 1);
  assert.deepEqual(result.cleanups.map(cleanup => cleanup.verified), [false, true]);
  assert.equal(a.current.id, a.task.id);
  assert.equal(b.current, undefined);
  assert.equal(a.calls.length, 0);
});
