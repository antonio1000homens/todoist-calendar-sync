import assert from "node:assert/strict";
import test from "node:test";
import { Todoist } from "../dist/providers.js";
import { rememberTodoistTokenProject } from "../dist/config.js";
import { runTodoistRecurrenceDueProbe } from "../scripts/todoist-recurrence-due-probe.mjs";

function probeClient({ failUpdate = false, loseCreateAck = false } = {}) {
  const tasks = new Map();
  const calls = [];
  let nextId = 0;
  const client = {
    async listTodoistInventorySnapshot() { return { projectIds: ["sync-project", "probe-project"] }; },
    async upsertTask(payload, existingId) {
      calls.push({ operation: existingId ? "update" : "create", project_id: payload.project_id,
        due: structuredClone(payload.due) });
      if (!existingId) {
        const value = { ...structuredClone(payload), id: `probe-${++nextId}` };
        tasks.set(value.id, value);
        if (loseCreateAck) throw Object.assign(new Error("connection reset after write"), { code: "ECONNRESET" });
        return structuredClone(value);
      }
      const previous = tasks.get(existingId);
      const value = { ...previous, due: failUpdate
        ? { date: "2027-03-16", is_recurring: false }
        : { date: payload.due.date, string: payload.due.string, is_recurring: true } };
      tasks.set(existingId, structuredClone(value));
      return structuredClone(value);
    },
    async getTask(id) {
      const value = tasks.get(id);
      if (value) return structuredClone(value);
      throw Object.assign(new Error("not found"), { status: 404 });
    },
    async listAllTasksForErasureAudit() { return [...tasks.values()].map(value => structuredClone(value)); },
    async deleteTaskFromExactNonSyncProject(id, projectId, content) {
      calls.push({ operation: "delete", id, projectId, content });
      const value = tasks.get(id);
      assert.equal(value.project_id, projectId);
      assert.equal(value.content, content);
      tasks.delete(id);
    },
  };
  return { client, tasks, calls };
}

test("production due probe compares both annual phrases and cleans exact non-sync fixtures", async () => {
  const fake = probeClient();
  const result = await runTodoistRecurrenceDueProbe(fake.client, { syncProjectId: "sync-project", runId: "test-run" });
  assert.equal(result.passed, true);
  assert.deepEqual(result.results.map(item => item.attemptedDueString), [
    "every 15 Mar starting 15 Mar 2027", "every year starting 15 Mar 2027",
  ]);
  assert.ok(result.results.every(item => item.accepted && item.cleanupConfirmed && item.projectIsNonSync));
  assert.equal(fake.tasks.size, 0);
  assert.deepEqual(fake.calls.filter(call => call.operation === "delete").map(call => call.projectId),
    ["probe-project", "probe-project"]);
});

test("production due probe cleans up after a due mutation and failed conversion readback", async () => {
  const fake = probeClient({ failUpdate: true });
  const result = await runTodoistRecurrenceDueProbe(fake.client, {
    syncProjectId: "sync-project", runId: "failure-run", phrases: [{ name: "exact", dueString: "every 15 Mar starting 15 Mar 2027" }],
  });
  assert.equal(result.passed, false);
  assert.deepEqual(result.results[0].freshReadback, {
    recurring: false, dueDate: "2027-03-16", dueString: null, recurrenceParsed: false,
  });
  assert.equal(result.results[0].cleanupConfirmed, true);
  assert.equal(fake.tasks.size, 0);
});

test("production due probe recovers a task ID after a lost create acknowledgement", async () => {
  const fake = probeClient({ loseCreateAck: true });
  const result = await runTodoistRecurrenceDueProbe(fake.client, {
    syncProjectId: "sync-project", runId: "lost-ack-run", phrases: [{ name: "exact", dueString: "every 15 Mar starting 15 Mar 2027" }],
  });
  assert.equal(result.passed, false);
  assert.equal(result.results[0].cleanupConfirmed, true);
  assert.equal(fake.tasks.size, 0);
  assert.equal(fake.calls.filter(call => call.operation === "update").length, 0);
});

test("production due probe refuses to write without a separate project", async () => {
  const fake = probeClient();
  fake.client.listTodoistInventorySnapshot = async () => ({ projectIds: ["sync-project"] });
  await assert.rejects(runTodoistRecurrenceDueProbe(fake.client, { syncProjectId: "sync-project" }),
    /probe_requires_existing_non_sync_project/);
  assert.equal(fake.calls.length, 0);
});

test("exact non-sync cleanup checks project and marker before deleting", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  rememberTodoistTokenProject("probe-cleanup-token", "sync-project");
  let exists = true;
  let loseDeleteAck = false;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method || "GET" });
    if ((options.method || "GET") === "DELETE") {
      exists = false;
      return loseDeleteAck ? new Response("lost response", { status: 500 }) : new Response(null, { status: 204 });
    }
    if (!exists) return new Response("not found", { status: 404 });
    return Response.json({ id: "probe-task", project_id: "other-project", content: "unique probe marker",
      description: "fixture", due: { date: "2027-03-15", is_recurring: true, string: "every year" } });
  };
  const client = new Todoist("probe-cleanup-token");
  await client.deleteTaskFromExactNonSyncProject("probe-task", "other-project", "unique probe marker");
  assert.deepEqual(calls.map(call => call.method), ["GET", "DELETE", "GET"]);
  exists = true;
  loseDeleteAck = true;
  await client.deleteTaskFromExactNonSyncProject("probe-task", "other-project", "unique probe marker");
  assert.equal(exists, false, "fresh 404 confirms cleanup after a lost delete acknowledgement");
  await assert.rejects(client.deleteTaskFromExactNonSyncProject("probe-task", "sync-project", "unique probe marker"),
    /exact non-sync project/);
  exists = true;
  await assert.rejects(client.deleteTaskFromExactNonSyncProject("probe-task", "other-project", "different marker"),
    /changed or nonmatching task/);
  assert.equal(calls.length, 7);
});
