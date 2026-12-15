import test from "node:test";
import assert from "node:assert/strict";
import { profiles } from "../dist/config.js";
import { runTodoistRecurrenceAdapterProbe } from "../scripts/todoist-recurrence-adapter-probe.mjs";

const MARKER = "Codex #510 Todoist REST adapter probe unit-test";
const TARGET = "every 15 Mar starting 15 Mar 2027";
const EQUIVALENT = "every year starting 15 Mar 2027";

function fixture({ rejectRules = false, projectId = "inbox-project" } = {}) {
  const task = { id: "probe-task", project_id: projectId, content: MARKER, description: "Disposable probe fixture",
    due: { date: "2027-03-15", string: "15 Mar 2027", is_recurring: false } };
  let current = structuredClone(task);
  const calls = [];
  const todoist = {
    async getTask(id) {
      assert.equal(id, task.id);
      if (!current) throw Object.assign(new Error("not found"), { status: 404 });
      return structuredClone(current);
    },
    async upsertTask(payload, id) {
      calls.push({ method: "upsertTask", id, dueString: payload.due.string });
      if (rejectRules) {
        current = { ...current, due: { date: "2027-03-15", is_recurring: false } };
      } else {
        current = { ...current, due: { date: "2027-03-15", string: payload.due.string,
          is_recurring: true, timezone: "Europe/London" } };
      }
      return structuredClone(current);
    },
    async request(path, init) {
      calls.push({ method: init.method, path });
      assert.equal(path, "/tasks/probe-task");
      assert.equal(init.method, "DELETE");
      current = undefined;
    },
  };
  return { task, todoist, calls, get current() { return current; } };
}

test("annual REST adapter probe checks both exact phrases and removes its non-sync task", async () => {
  const f = fixture();
  const result = await runTodoistRecurrenceAdapterProbe({ todoist: f.todoist, taskId: f.task.id });

  assert.equal(result.status, "passed");
  assert.deepEqual(result.attempts.map(attempt => attempt.requestedDueString), [TARGET, EQUIVALENT]);
  assert.ok(result.attempts.every(attempt => attempt.accepted));
  assert.equal(result.cleanup.verified, true);
  assert.equal(f.current, undefined);
  assert.deepEqual(f.calls.filter(call => call.method === "upsertTask").map(call => call.dueString), [TARGET, EQUIVALENT]);
});

test("persistent annual conversion failure is reported and still cleans the exact disposable task", async () => {
  const f = fixture({ rejectRules: true });
  const result = await runTodoistRecurrenceAdapterProbe({ todoist: f.todoist, taskId: f.task.id });

  assert.equal(result.status, "failed");
  assert.equal(result.attempts.length, 2);
  assert.ok(result.attempts.every(attempt => !attempt.accepted));
  assert.equal(result.cleanup.verified, true);
  assert.equal(f.current, undefined);
});

test("probe refuses a task in a configured sync project and leaves it untouched", async () => {
  const configuredProjectId = profiles.antonio.todoistProjectId;
  const f = fixture({ projectId: configuredProjectId });
  const result = await runTodoistRecurrenceAdapterProbe({ todoist: f.todoist, taskId: f.task.id });

  assert.equal(result.status, "failed");
  assert.equal(result.attempts.length, 0);
  assert.equal(result.cleanup.verified, false);
  assert.equal(f.current.id, f.task.id);
  assert.equal(f.calls.length, 0);
});
