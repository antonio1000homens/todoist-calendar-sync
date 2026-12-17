import assert from "node:assert/strict";
import test from "node:test";
import { serializeMappingComment } from "../dist/mapping-comments.js";
import { readProjectMappingSnapshot } from "../scripts/production-e2e-readback.mjs";

function mapping(overrides = {}) {
  return {
    profile: "antonio",
    projectId: "project-antonio",
    taskId: "task-1",
    eventId: "master-1",
    recurrenceOwner: "calendar",
    seriesId: "task-1",
    masterEventId: "master-1",
    mappingRevision: 1,
    updatedAt: "2026-12-17T12:00:00.000Z",
    ...overrides,
  };
}

function comment(id, payload) {
  return {
    id,
    project_id: "project-antonio",
    content: serializeMappingComment(payload, "project-antonio"),
  };
}

test("project mapping readback derives mapping and comment from one fresh paginated inventory", async () => {
  const stored = comment("comment-1", mapping());
  const calls = [];
  const todoist = {
    async listProjectComments(...args) {
      calls.push(args);
      return [structuredClone(stored)];
    },
  };

  const snapshot = await readProjectMappingSnapshot(todoist, "project-antonio", "master-1", "task-1");

  assert.deepEqual(calls, [["project-antonio", true]]);
  assert.equal(snapshot.mapping?.taskId, "task-1");
  assert.equal(snapshot.mapping?.masterEventId, "master-1");
  assert.equal(snapshot.comment?.id, "comment-1");
  assert.equal(snapshot.entries.length, 1);
  assert.equal(snapshot.error, undefined);
});

test("project mapping readback preserves duplicate evidence while rejecting ambiguous mapping", async () => {
  const calls = [];
  const todoist = {
    async listProjectComments(...args) {
      calls.push(args);
      return [
        comment("comment-1", mapping()),
        comment("comment-2", mapping({ eventId: "other-master", masterEventId: "other-master", mappingRevision: 2 })),
      ];
    },
  };

  const snapshot = await readProjectMappingSnapshot(todoist, "project-antonio", "master-1", "task-1");

  assert.deepEqual(calls, [["project-antonio", true]]);
  assert.equal(snapshot.mapping, undefined);
  assert.equal(snapshot.comment, undefined);
  assert.equal(snapshot.entries.length, 2);
  assert.match(snapshot.error?.message || "", /one active mapping comment/);
});
