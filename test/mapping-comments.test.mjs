import assert from "node:assert/strict";
import test from "node:test";
import { profiles, rememberTodoistTokenProject } from "../dist/config.js";
import {
  MAPPING_COMMENT_MARKER,
  DELETION_TOMBSTONE_COMMENT_MARKER,
  PROJECT_DELETION_TOMBSTONE_RETENTION_MS,
  activeProjectDeletionTombstone,
  attachProjectCommentReference,
  buildProjectMappingIndex,
  cleanupExpiredProjectDeletionTombstones,
  deleteMappingComments,
  findProjectMappingComment,
  mappingFromProjectMappingComment,
  parseMappingComment,
  parseDeletionTombstoneComment,
  projectDeletionTombstoneExpired,
  serializeDeletionTombstoneComment,
  serializeMappingComment,
  upsertProjectMappingComment,
  migrateLegacyMetadataComment,
  MetadataMigrationDeferred,
} from "../dist/mapping-comments.js";
import { mirroredMetadataBaseline, mirroredMetadataHash, mirroredMetadataMatches } from "../dist/provider-sync-baseline.js";
import { Todoist } from "../dist/providers.js";
import { Synchronizer } from "../dist/sync.js";

function mapping(overrides = {}) {
  return {
    profile: "home",
    projectId: "project-home",
    taskId: "task-1",
    eventId: "event-1",
    recurrenceOwner: "calendar",
    seriesId: "series-1",
    masterEventId: "master-1",
    activeInstanceId: "event-1",
    originalStart: "2026-09-08T09:00:00Z",
    activeEffectiveStart: "2026-09-08T09:30:00Z",
    mappingRevision: 3,
    updatedAt: "2026-09-08T10:00:00.000Z",
    ...overrides,
  };
}

test("v1 project mapping comment round-trips recurrence metadata", () => {
  const content = serializeMappingComment(mapping(), "project-home", "https://calendar.example/event", 3);
  assert.ok(content.startsWith(`${MAPPING_COMMENT_MARKER}\n`));

  const parsed = parseMappingComment({ id: "comment-1", content });
  assert.ok(parsed && !("error" in parsed));
  assert.equal(parsed.payload.profile, "home");
  assert.equal(Object.hasOwn(JSON.parse(content.split("\n")[1]), "recurrenceOwner"), false, "new project correlations do not persist a permanent recurrence owner");
  assert.equal(parsed.payload.projectId, "project-home");
  assert.equal(parsed.payload.taskId, "task-1");
  assert.equal(parsed.payload.eventId, "master-1");
  assert.equal(parsed.payload.seriesId, "series-1");
  assert.equal(parsed.payload.masterEventId, "master-1");
  assert.equal(parsed.payload.activeInstanceId, undefined);
  assert.equal(parsed.payload.originalStart, undefined);
  assert.equal(parsed.payload.activeEffectiveStart, undefined);
  assert.equal(parsed.payload.mappingRevision, 3);
});

test("legacy owner labels cannot invalidate an exact provider-native project mapping", () => {
  const payload = JSON.parse(serializeMappingComment(mapping(), "project-home").split("\n")[1]);
  payload.recurrenceOwner = "legacy-adapter-v3";
  const parsed = parseMappingComment({ id: "legacy-owner", content: `${MAPPING_COMMENT_MARKER}\n${JSON.stringify(payload)}` });
  assert.ok(parsed && !("error" in parsed));
  const recovered = mappingFromProjectMappingComment(parsed);
  assert.equal(recovered.taskId, "task-1");
  assert.equal(recovered.seriesId, "series-1");
  assert.equal(recovered.masterEventId, "master-1");
  assert.equal(recovered.recurrenceOwner, undefined, "the owner label is ignored rather than rehydrated");
});

test("legacy active-occurrence fields are parsed for compatibility but never rehydrated as current mapping state", () => {
  const payload = JSON.parse(serializeMappingComment(mapping(), "project-home").split("\n")[1]);
  Object.assign(payload, {
    activeInstanceId: "master-1_20260908T090000Z",
    originalStart: "2026-09-08T09:00:00Z",
    activeEffectiveStart: "2026-09-08T09:30:00Z",
    calendarProgressVersion: 1,
    completedThroughOriginalStart: "2026-09-01T09:00:00Z",
  });
  const parsed = parseMappingComment({ id: "legacy-progress", content: `${MAPPING_COMMENT_MARKER}\n${JSON.stringify(payload)}` });
  assert.ok(parsed && !("error" in parsed));
  const recovered = mappingFromProjectMappingComment(parsed);
  for (const field of ["activeInstanceId", "originalStart", "activeEffectiveStart",
    "calendarProgressVersion", "completedThroughOriginalStart"]) assert.equal(recovered[field], undefined, field);
  assert.equal(recovered.eventId, "master-1");
});

test("provider-native v2 mapping preserves calendar identity and the last-synced field baseline", () => {
  const comment={id:"v2",content:serializeMappingComment(mapping({calendarId:"calendar-home",
    todoistPhaseBVersion:1,calendarProgressVersion:1,
    completedThroughOriginalStart:"2026-11-25T09:00:00Z",
    syncedTitle:"Title",syncedDescription:"Description",syncedDue:"2026-12-01T10:00:00Z"}),"project-home")};
  const parsed=parseMappingComment(comment);
  assert.ok(parsed&&!('error' in parsed));
  assert.equal(parsed.payload.schemaVersion,2);
  assert.equal(parsed.payload.calendarId,"calendar-home");
  assert.equal(parsed.payload.baselineVersion,1);
  assert.equal(parsed.payload.syncedTitle,undefined);
  assert.equal(parsed.payload.syncedDescription,undefined);
  assert.deepEqual(parsed.payload.metadataBaseline,mirroredMetadataBaseline({syncedTitle:"Title",syncedDescription:"Description"}));
  assert.equal(parsed.payload.syncedDue,"2026-12-01T10:00:00Z");
  assert.equal(parsed.payload.calendarNativeRecurring,undefined,
    "legacy calendar-native flags are ignored; native shape is derived from provider IDs");
  assert.equal(parsed.payload.todoistPhaseBVersion,1);
  assert.equal(parsed.payload.calendarProgressVersion,undefined);
  assert.equal(Object.hasOwn(JSON.parse(comment.content.split("\n")[1]), "recurrenceOwner"), false);
  assert.equal(parsed.payload.completedThroughOriginalStart,undefined);
  const expectedMapping = mapping({calendarId:"calendar-home",
    todoistPhaseBVersion:1,
    projectCommentId:"v2",metadataBaseline:mirroredMetadataBaseline({syncedTitle:"Title",syncedDescription:"Description"}),syncedDue:"2026-12-01T10:00:00Z"});
  expectedMapping.eventId = "master-1";
  delete expectedMapping.activeInstanceId;
  delete expectedMapping.originalStart;
  delete expectedMapping.activeEffectiveStart;
  delete expectedMapping.recurrenceOwner;
  assert.deepEqual(mappingFromProjectMappingComment(parsed),expectedMapping);
  const emptyBaseline=parseMappingComment({id:"empty-baseline",content:serializeMappingComment(mapping({
    syncedTitle:"",syncedDescription:"",syncedDue:"2099-05-01"}),"project-home")});
  assert.ok(emptyBaseline&&!('error' in emptyBaseline),"empty titles/descriptions are valid synced values");
});

test("production mapping writes fail closed when provider comments are unavailable instead of writing DynamoDB correlation", async () => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  let dynamoWrites = 0;
  try {
    const state = { async putMapping() { dynamoWrites++; } };
    const sync = new Synchronizer(state, undefined, async () => ({ todoist: {}, calendar: {} }));
    await assert.rejects(sync.persistProviderMapping(mapping()), /Todoist project comment correlation API unavailable/);
    assert.equal(dynamoWrites, 0);
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
});

test("legacy recurrence owner labels do not override provider ID-derived series routing", () => {
  const calendarPayload = JSON.parse(serializeMappingComment(mapping(), "project-home").split("\n")[1]);
  calendarPayload.recurrenceOwner = "todoist";
  const calendarParsed = parseMappingComment({ id: "legacy-calendar", content: `${MAPPING_COMMENT_MARKER}\n${JSON.stringify(calendarPayload)}` });
  assert.ok(calendarParsed && !("error" in calendarParsed));
  const recoveredCalendarMapping = mappingFromProjectMappingComment(calendarParsed);
  assert.equal(recoveredCalendarMapping.recurrenceOwner, undefined);
  assert.notEqual(recoveredCalendarMapping.seriesId, recoveredCalendarMapping.taskId,
    "provider IDs retain the Calendar-native series identity without a permanent owner field");

  const todoistPayload = JSON.parse(serializeMappingComment(mapping({ taskId: "same-id", seriesId: "same-id", eventId: "calendar-master", masterEventId: "calendar-master" }), "project-home").split("\n")[1]);
  todoistPayload.recurrenceOwner = "calendar";
  const todoistParsed = parseMappingComment({ id: "legacy-todoist", content: `${MAPPING_COMMENT_MARKER}\n${JSON.stringify(todoistPayload)}` });
  assert.ok(todoistParsed && !("error" in todoistParsed));
  const recoveredTodoistMapping = mappingFromProjectMappingComment(todoistParsed);
  assert.equal(recoveredTodoistMapping.recurrenceOwner, undefined);
  assert.equal(recoveredTodoistMapping.seriesId, recoveredTodoistMapping.taskId,
    "provider IDs retain the Todoist-native series identity without a permanent owner field");
});

test("a rolling recurring series keeps one project correlation when its successor task ID changes", async () => {
  const current = { id: "series-comment", project_id: "project-home",
    content: serializeMappingComment(mapping(), "project-home") };
  const comments = [current];
  const writes = [];
  const client = {
    async listProjectComments() { return comments.map(comment => structuredClone(comment)); },
    async upsertProjectComment(projectId, content, existingId) {
      writes.push(existingId);
      const next = { id: existingId || "new-comment", project_id: projectId, content };
      const index = comments.findIndex(comment => comment.id === next.id);
      if (index < 0) comments.push(next); else comments[index] = next;
      return structuredClone(next);
    },
  };
  const next = await upsertProjectMappingComment(client, mapping({ taskId: "task-successor",
    eventId: "event-successor", activeInstanceId: "event-successor", mappingRevision: 4 }), "project-home");
  assert.equal(writes.length, 1);
  assert.equal(writes[0], "series-comment");
  assert.equal(comments.length, 1, "the rolling occurrence updates the stable series comment in place");
  assert.equal(next.taskId, "task-successor");
  const parsed = parseMappingComment(comments[0]);
  assert.ok(parsed && !("error" in parsed));
  assert.equal(parsed.payload.seriesId, "series-1");
  assert.equal(parsed.payload.taskId, "task-successor");
});

test("provider mapping persistence refuses a series linked to multiple task IDs without mutating either provider", async () => {
  const seriesId = "ambiguous-series";
  const comments = [
    { id: "mapping-current", project_id: "project-home",
      content: serializeMappingComment(mapping({ seriesId, taskId: "task-current", eventId: "master-current" }), "project-home") },
    { id: "mapping-other", project_id: "project-home",
      content: serializeMappingComment(mapping({ seriesId, taskId: "task-other", eventId: "master-other" }), "project-home") },
  ];
  let calendarWrites = 0;
  let commentWrites = 0;
  const todoist = {
    async listProjectComments() { return comments; },
    async upsertProjectComment() { commentWrites += 1; return { id: "unexpected" }; },
    async updateComment() { commentWrites += 1; },
  };
  const calendar = { async ensureTaskCorrelation() { calendarWrites += 1; } };
  const sync = new Synchronizer({ async putMapping() {} }, undefined, async () => ({ todoist, calendar }));

  await assert.rejects(sync.persistProviderMapping(
    mapping({ seriesId, taskId: "task-current", eventId: "master-current" }), todoist,
  ), /ambiguous across Todoist task IDs/);
  assert.equal(calendarWrites, 0);
  assert.equal(commentWrites, 0);
});

test("project deletion tombstone round-trips exact identities and expires without DynamoDB state", () => {
  assert.equal(PROJECT_DELETION_TOMBSTONE_RETENTION_MS, 18 * 24 * 60 * 60 * 1000,
    "four-day FIFO source retention plus fourteen-day FIFO DLQ retention");
  const payload = { schemaVersion: 1, profile: "home", projectId: "project-home", taskId: "task-1",
    eventIds: ["master-1", "event-1"], createdAt: "2026-11-08T12:00:00.000Z",
    expiresAt: "2026-11-26T12:00:00.000Z" };
  const content = serializeDeletionTombstoneComment(payload);
  assert.ok(content.startsWith(`${DELETION_TOMBSTONE_COMMENT_MARKER}\n`));
  const comment = { id: "comment-1", content };
  assert.deepEqual(parseDeletionTombstoneComment(comment), { ...payload, eventIds: ["event-1", "master-1"] });
  assert.equal(parseMappingComment(comment), undefined, "deleted mapping is no longer indexed as active");
  assert.equal(activeProjectDeletionTombstone([comment], { profile: "home", projectId: "project-home", taskId: "task-1" }, Date.parse("2026-11-26T11:59:59.000Z"))?.taskId, "task-1");
  assert.equal(activeProjectDeletionTombstone([comment], { profile: "home", projectId: "project-home", eventIds: ["event-1"] }, Date.parse("2026-11-26T12:00:00.000Z")), undefined);
  assert.equal(projectDeletionTombstoneExpired(comment, Date.parse("2026-11-26T12:00:00.000Z")), true);
});

test("project deletion tombstone parser rejects malformed or non-finite scopes", () => {
  const malformed = [
    `${DELETION_TOMBSTONE_COMMENT_MARKER}\n{bad`,
    `${DELETION_TOMBSTONE_COMMENT_MARKER}\n${JSON.stringify({ schemaVersion: 1, profile: "home", projectId: "p", taskId: "t", eventIds: Array.from({ length: 33 }, (_, i) => `event-${i}`), createdAt: "2026-11-08T12:00:00.000Z", expiresAt: "2026-11-26T12:00:00.000Z" })}`,
    `${DELETION_TOMBSTONE_COMMENT_MARKER}\n${JSON.stringify({ schemaVersion: 1, profile: "home", projectId: "p", taskId: "t", eventIds: [], createdAt: "2026-11-08T12:00:00.000Z", expiresAt: "2099-11-08T12:00:00.000Z" })}`,
  ];
  for (const content of malformed) assert.equal(parseDeletionTombstoneComment({ id: "bad", content }), undefined);
  assert.ok(serializeDeletionTombstoneComment({ schemaVersion: 1, profile: "home", projectId: "p", taskId: "t", eventIds: [], createdAt: "2026-11-08T12:00:00.000Z", expiresAt: "2026-11-26T12:00:00.000Z" }));
});

test("expired project tombstone cleanup is scoped, dry-run by default, and rechecks before delete", async () => {
  const now=Date.parse("2026-12-01T12:00:00.000Z");
  const expired={id:"expired",project_id:"project-home",content:serializeDeletionTombstoneComment({schemaVersion:1,
    profile:"home",projectId:"project-home",taskId:"task-old",eventIds:["event-old"],
    createdAt:"2026-11-08T12:00:00.000Z",expiresAt:"2026-11-26T12:00:00.000Z"})};
  const active={id:"active",project_id:"project-home",content:serializeDeletionTombstoneComment({schemaVersion:1,
    profile:"home",projectId:"project-home",taskId:"task-new",eventIds:["event-new"],
    createdAt:"2026-11-15T12:00:00.000Z",expiresAt:"2026-12-03T12:00:00.000Z"})};
  const other={id:"other",project_id:"project-other",content:serializeDeletionTombstoneComment({schemaVersion:1,
    profile:"antonio",projectId:"project-other",taskId:"task-other",eventIds:["event-other"],
    createdAt:"2026-11-01T12:00:00.000Z",expiresAt:"2026-11-19T12:00:00.000Z"})};
  const comments=new Map([[expired.id,expired],[active.id,active],[other.id,other]]);
  let deletes=0;
  const client={listProjectComments:async()=>[...comments.values()],
    getComment:async id=>{const value=comments.get(id);if(!value)throw Object.assign(new Error("missing"),{status:404});return value;},
    deleteComment:async id=>{deletes++;comments.delete(id);}};
  const report=await cleanupExpiredProjectDeletionTombstones(client,"home","project-home",{now});
  assert.deepEqual(report,{eligible:1,deleted:0,skippedChanged:0});
  assert.equal(deletes,0);
  const applied=await cleanupExpiredProjectDeletionTombstones(client,"home","project-home",{now,apply:true});
  assert.deepEqual(applied,{eligible:1,deleted:1,skippedChanged:0});
  assert.equal(deletes,1);
  assert.ok(comments.has(active.id));
  assert.ok(comments.has(other.id));
});

test("index ignores human comments, reports malformed mappings, and indexes task/event/series", () => {
  const valid = { id: "valid", content: serializeMappingComment(mapping(), "project-home", undefined, 3) };
  const malformed = { id: "bad", content: `${MAPPING_COMMENT_MARKER}\n{not-json` };
  const human = { id: "human", content: "Remember to buy milk" };
  const index = buildProjectMappingIndex([human, malformed, valid]);

  assert.equal(index.parsed.length, 1);
  assert.equal(index.malformed.length, 1);
  assert.equal(index.byTaskId.get("task-1")?.[0].comment.id, "valid");
  assert.equal(index.byEventId.get("master-1")?.[0].comment.id, "valid");
  assert.equal(index.bySeriesId.get("series-1")?.[0].comment.id, "valid");
});

test("referenced project comment wins only for the same mapping identity; otherwise newest exact mapping is selected", () => {
  const old = { id: "old", content: serializeMappingComment(mapping({ mappingRevision: 1 }), "project-home", undefined, 1) };
  const newer = { id: "new", content: serializeMappingComment(mapping({ mappingRevision: 2 }), "project-home", undefined, 2) };
  const unrelated = {
    id: "wrong-reference",
    content: serializeMappingComment(mapping({ taskId: "other-task", eventId: "other-event", mappingRevision: 9 }), "project-home", undefined, 9),
  };
  const index = buildProjectMappingIndex([old, newer, unrelated]);

  assert.equal(findProjectMappingComment(index, mapping())?.comment.id, "new");
  assert.equal(findProjectMappingComment(index, { ...mapping(), projectCommentId: "old" })?.comment.id, "old");
  assert.equal(findProjectMappingComment(index, { ...mapping(), projectCommentId: "wrong-reference" })?.comment.id, "new");
});

test("project comment reference discards deprecated task comment aliases", () => {
  const alreadyProject = attachProjectCommentReference(
    mapping({ commentId: "project-comment", projectCommentId: undefined, taskCommentId: undefined }),
    "project-home",
    "project-comment",
  );
  assert.equal(alreadyProject.projectCommentId, "project-comment");
  assert.equal(alreadyProject.commentId, undefined);
  assert.equal(alreadyProject.taskCommentId, undefined);

  const migratedLegacy = attachProjectCommentReference(
    mapping({ commentId: "legacy-task-comment", projectCommentId: undefined, taskCommentId: undefined }),
    "project-home",
    "project-comment",
  );
  assert.equal(migratedLegacy.projectCommentId, "project-comment");
  assert.equal(migratedLegacy.commentId, undefined);
  assert.equal(migratedLegacy.taskCommentId, undefined);
});

test("project mapping upsert never updates an unverified stored comment id", async () => {
  const upserts = [];
  const comments = [];
  const client = {
    async listProjectComments() { return comments.map(comment=>structuredClone(comment)); },
    async upsertProjectComment(projectId, content, existingId) {
      upserts.push({ projectId, content, existingId });
      const comment={ id: "new-project-comment", project_id: projectId, content };
      comments.push(comment);
      return structuredClone(comment);
    },
    async findLegacyTaskComment() { return undefined; },
    async deleteComment(id) { const index=comments.findIndex(comment=>comment.id===id);if(index>=0)comments.splice(index,1); },
  };

  const migrated = await upsertProjectMappingComment(
    client,
    mapping({ projectCommentId: "stale-or-task-comment", mappingRevision: 0 }),
    "project-home",
  );

  assert.equal(upserts.length, 1);
  assert.equal(upserts[0].existingId, undefined);
  assert.equal(migrated.projectCommentId, "new-project-comment");
});

test("project mapping upsert replaces stale same-task comments, removes duplicates, and verifies one current link",async()=>{
  const comments=[
    {id:"stale",project_id:"project-home",content:serializeMappingComment(mapping({eventId:"old-event",seriesId:"old-series",masterEventId:"old-event"}),"project-home")},
    {id:"duplicate",project_id:"project-home",content:serializeMappingComment(mapping({eventId:"other-old-event",seriesId:"other-series",masterEventId:"other-old-event",mappingRevision:1}),"project-home",undefined,1)},
    {id:"human",project_id:"project-home",content:"Personal note"},
  ];
  const writes=[];
  const client={
    async listProjectComments(){return comments.map(comment=>structuredClone(comment));},
    async upsertProjectComment(projectId,content,existingId){
      writes.push(existingId);
      const next={id:existingId||"created",project_id:projectId,content};
      const index=comments.findIndex(comment=>comment.id===next.id);
      if(index<0)comments.push(next);else comments[index]=next;
      return structuredClone(next);
    },
    async deleteComment(id){const index=comments.findIndex(comment=>comment.id===id);if(index>=0)comments.splice(index,1);},
  };
  const next=await upsertProjectMappingComment(client,mapping({eventId:"new-event",seriesId:"new-series",
    masterEventId:"new-event",activeInstanceId:"new-instance",originalStart:"2026-12-17",
    activeEffectiveStart:"2026-12-20",calendarProgressVersion:1,
    completedThroughOriginalStart:"2026-12-10"}),"project-home");
  assert.deepEqual(writes,["stale"],"recreation updates one verified same-task machine comment in place");
  assert.equal(comments.length,2);
  assert.equal(comments.find(comment=>comment.id==="human").content,"Personal note");
  const owned=buildProjectMappingIndex(comments).parsed;
  assert.equal(owned.length,1);
  assert.equal(owned[0].payload.eventId,"new-event");
  assert.equal(owned[0].payload.masterEventId,"new-event");
  assert.equal(owned[0].payload.seriesId,"new-series");
  assert.equal(owned[0].payload.activeInstanceId,undefined);
  assert.equal(owned[0].payload.originalStart,undefined);
  assert.equal(owned[0].payload.activeEffectiveStart,undefined);
  assert.equal(owned[0].payload.calendarProgressVersion,undefined);
  assert.equal(owned[0].payload.completedThroughOriginalStart,undefined);
  assert.equal(next.projectCommentId,"stale");
});

test("project mapping upsert fails retryably when the written comment is missing from provider readback",async()=>{
  const client={
    async listProjectComments(){return [];},
    async upsertProjectComment(projectId,content){return {id:"unreadable-write",project_id:projectId,content};},
    async deleteComment(){},
  };
  await assert.rejects(upsertProjectMappingComment(client,mapping(),"project-home"),/not visible on provider readback/);
});

test("Todoist project comment listing consumes every next_cursor page", async (t) => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (url) => {
    const value = String(url);
    requests.push(value);
    if (value.includes("cursor=next-page")) {
      return new Response(JSON.stringify({ results: [{ id: "comment-2", content: "human" }], next_cursor: null }), { status: 200 });
    }
    return new Response(JSON.stringify({ results: [{ id: "comment-1", content: "human" }], next_cursor: "next-page" }), { status: 200 });
  };

  const todoist = new Todoist("token");
  const comments = await todoist.listProjectComments("project-home");
  assert.deepEqual(comments.map((comment) => comment.id), ["comment-1", "comment-2"]);
  assert.equal(requests.length, 2);
  assert.match(requests[0], /project_id=project-home/);
  assert.match(requests[1], /cursor=next-page/);
});

test("Todoist provider uses canonical newest project mapping and skips task fallback", async (t) => {
  const originalFetch = globalThis.fetch;
  const token = "canonical-selection-token";
  const projectId = profiles.home.todoistProjectId;
  rememberTodoistTokenProject(token, projectId);
  const requests = [];
  t.after(() => { globalThis.fetch = originalFetch; });

  const older = serializeMappingComment(mapping({ projectId, mappingRevision: 1 }), projectId, undefined, 1);
  const newer = serializeMappingComment(mapping({ projectId, mappingRevision: 4 }), projectId, undefined, 4);
  globalThis.fetch = async (url) => {
    const value = String(url);
    requests.push(value);
    assert.match(value, new RegExp(`project_id=${projectId}`));
    return new Response(JSON.stringify({
      results: [
        { id: "older", content: older, project_id: projectId },
        { id: "newer", content: newer, project_id: projectId },
      ],
      next_cursor: null,
    }), { status: 200 });
  };

  const todoist = new Todoist(token);
  assert.deepEqual(await todoist.findComment("task-1", "master-1"), { id: "newer" });
  assert.equal(requests.length, 1, "project hit must avoid legacy task-comment lookup");
});


test("Todoist mapping writes target the project and retain recurrence metadata", async (t) => {
  const originalFetch = globalThis.fetch;
  const token = "project-write-token";
  const projectId = profiles.home.todoistProjectId;
  rememberTodoistTokenProject(token, projectId);
  const requests = [];
  t.after(() => { globalThis.fetch = originalFetch; });

  globalThis.fetch = async (url, init = {}) => {
    const value = String(url);
    requests.push({ url: value, method: init.method || "GET", body: init.body ? JSON.parse(String(init.body)) : undefined });
    if ((init.method || "GET") === "GET") {
      return new Response(JSON.stringify({ results: [], next_cursor: null }), { status: 200 });
    }
    return new Response(JSON.stringify({ id: "project-comment-1", project_id: projectId }), { status: 200 });
  };

  const todoist = new Todoist(token);
  await todoist.upsertComment(
    "task-1",
    "todoist-calendar-sync\ncalendarEventId=event-1\ncalendarUrl=https://calendar.example/event",
    undefined,
    mapping({ projectId }),
  );

  assert.equal(requests.some((request) => request.url.includes("task_id=")), false);
  const write = requests.find((request) => request.method === "POST");
  assert.ok(write);
  assert.equal(write.body.project_id, projectId);
  assert.equal(write.body.task_id, undefined);
  const parsed = parseMappingComment({ id: "project-comment-1", content: write.body.content });
  assert.ok(parsed && !("error" in parsed));
  assert.equal(parsed.payload.seriesId, "series-1");
  assert.equal(parsed.payload.masterEventId, "master-1");
  assert.equal(parsed.payload.activeInstanceId, undefined);
});

test("mapping comment creation with a lost response is recovered without a duplicate", async () => {
  const projectId = profiles.home.todoistProjectId;
  const records = new Map();
  let writes = 0;
  let loseFirstResponse = true;
  const client = {
    async listProjectComments(requestedProjectId) {
      assert.equal(requestedProjectId, projectId);
      return [...records.values()].map(value => structuredClone(value));
    },
    async upsertProjectComment(requestedProjectId, content, existingId) {
      assert.equal(requestedProjectId, projectId);
      writes++;
      const id = existingId || `mapping-${writes}`;
      const comment = { id, project_id: projectId, content };
      records.set(id, comment);
      if (loseFirstResponse) {
        loseFirstResponse = false;
        throw new TypeError("simulated lost response after mapping comment commit");
      }
      return structuredClone(comment);
    },
    async getComment(id) {
      const comment = records.get(id);
      if (!comment) throw Object.assign(new Error("Not found"), { status: 404 });
      return structuredClone(comment);
    },
    async deleteComment(id) { records.delete(id); },
  };
  const desired = { ...mapping({ projectId, projectCommentId: undefined, mappingRevision: undefined }),
    calendarId: profiles.home.calendarId };

  await assert.rejects(upsertProjectMappingComment(client, desired, projectId), /simulated lost response/);
  assert.equal(records.size, 1, "the first request committed exactly one mapping despite losing its response");
  const recovered = await upsertProjectMappingComment(client, desired, projectId);

  assert.equal(records.size, 1, "retry must leave exactly one provider mapping comment");
  assert.equal(writes, 1, "retry adopts the committed mapping instead of creating or rewriting another one");
  const persisted = [...records.values()][0];
  const parsed = parseMappingComment(persisted);
  assert.ok(parsed && !("error" in parsed));
  assert.equal(parsed.payload.taskId, desired.taskId);
  assert.equal(parsed.payload.eventId, desired.masterEventId);
  assert.equal(recovered.projectCommentId, persisted.id);
});

test("recreated Calendar link retries failed duplicate deletion without rewriting its mapping", async () => {
  const projectId = profiles.home.todoistProjectId;
  const records = new Map();
  const oldOne = { ...mapping({ projectId, eventId: "old-master", masterEventId: "old-master",
    seriesId: "old-series", mappingRevision: 2 }), calendarId: profiles.home.calendarId };
  const oldTwo = { ...oldOne, mappingRevision: 1, updatedAt: "2026-09-01T10:00:00.000Z" };
  const human = { id: "human-comment", project_id: projectId, content: "Human notes" };
  const unrelated = { ...mapping({ projectId, taskId: "unrelated-task", eventId: "unrelated-master",
    masterEventId: "unrelated-master", seriesId: "unrelated-series", mappingRevision: 1 }),
  calendarId: profiles.home.calendarId };
  records.set("mapping-newest", { id: "mapping-newest", project_id: projectId,
    content: serializeMappingComment(oldOne, projectId, undefined, oldOne.mappingRevision) });
  records.set("mapping-older", { id: "mapping-older", project_id: projectId,
    content: serializeMappingComment(oldTwo, projectId, undefined, oldTwo.mappingRevision) });
  records.set(human.id, human);
  records.set("mapping-other-task", { id: "mapping-other-task", project_id: projectId,
    content: serializeMappingComment(unrelated, projectId, undefined, unrelated.mappingRevision) });
  const deleted = [];
  let writes = 0;
  let failFirstDelete = true;
  const client = {
    async listProjectComments(requestedProjectId) {
      assert.equal(requestedProjectId, projectId);
      return [...records.values()].map(value => structuredClone(value));
    },
    async upsertProjectComment(requestedProjectId, content, existingId) {
      assert.equal(requestedProjectId, projectId);
      writes++;
      const comment = { id: existingId, project_id: projectId, content };
      records.set(existingId, comment);
      return structuredClone(comment);
    },
    async getComment(id) { return structuredClone(records.get(id)); },
    async deleteComment(id) {
      deleted.push(id);
      if (failFirstDelete) {
        failFirstDelete = false;
        throw new Error("simulated project comment deletion failure");
      }
      records.delete(id);
    },
  };
  const recreated = { ...oldOne, eventId: "new-master", masterEventId: "new-master",
    seriesId: "new-series", mappingRevision: undefined, projectCommentId: undefined,
    updatedAt: "2026-09-09T10:00:00.000Z" };

  await assert.rejects(upsertProjectMappingComment(client, recreated, projectId), /simulated project comment deletion failure/);
  assert.equal(records.size, 4, "a failed duplicate deletion leaves all provider evidence intact for retry");
  const result = await upsertProjectMappingComment(client, recreated, projectId);

  assert.equal(result.eventId, "new-master");
  assert.equal(records.size, 3, "retain the replacement, human note, and unrelated task mapping");
  assert.deepEqual(deleted, ["mapping-older", "mapping-older"]);
  assert.equal(writes, 1, "retry cleans the duplicate without another mapping write");
  assert.equal(records.has(human.id), true);
  assert.equal(records.has("mapping-other-task"), true);
  const current = [...records.values()].map(parseMappingComment).filter(parsed => parsed && !("error" in parsed));
  assert.equal(current.filter(parsed => parsed.payload.taskId === oldOne.taskId).length, 1);
  assert.equal(current.find(parsed => parsed.payload.taskId === oldOne.taskId)?.payload.eventId, "new-master");
});


test("Todoist mapping write respects explicit recurrence metadata clears", async (t) => {
  const originalFetch = globalThis.fetch;
  const token = "project-clear-token";
  const projectId = profiles.home.todoistProjectId;
  rememberTodoistTokenProject(token, projectId);
  const existingContent = serializeMappingComment(mapping({ projectId, mappingRevision: 5 }), projectId, undefined, 5);
  let writtenContent;
  t.after(() => { globalThis.fetch = originalFetch; });

  globalThis.fetch = async (_url, init = {}) => {
    const method = init.method || "GET";
    if (method === "GET") {
      return new Response(JSON.stringify({
        results: [{ id: "project-comment-existing", project_id: projectId, content: existingContent }],
        next_cursor: null,
      }), { status: 200 });
    }
    const body = JSON.parse(String(init.body || "{}"));
    writtenContent = body.content;
    return new Response(JSON.stringify({ id: "project-comment-existing", project_id: projectId, content: body.content }), { status: 200 });
  };

  const todoist = new Todoist(token);
  await todoist.upsertComment(
    "task-1",
    "todoist-calendar-sync\ncalendarEventId=event-1",
    "project-comment-existing",
    mapping({
      projectId,
      projectCommentId: "project-comment-existing",
      recurrenceOwner: undefined,
      seriesId: undefined,
      masterEventId: undefined,
      activeInstanceId: undefined,
      originalStart: undefined,
      activeEffectiveStart: undefined,
      calendarProgressVersion: undefined,
      completedThroughOriginalStart: undefined,
    }),
  );

  const parsed = parseMappingComment({ id: "project-comment-existing", content: writtenContent });
  assert.ok(parsed && !("error" in parsed));
  assert.equal(parsed.payload.recurrenceOwner, undefined);
  assert.equal(parsed.payload.seriesId, undefined);
  assert.equal(parsed.payload.masterEventId, undefined);
  assert.equal(parsed.payload.activeInstanceId, undefined);
  assert.equal(parsed.payload.originalStart, undefined);
  assert.equal(parsed.payload.activeEffectiveStart, undefined);
});


test("deleteMappingComments never deletes a user-authored or unrelated provider comment", async () => {
  const source = mapping({ projectCommentId: "project", taskCommentId: "task" });
  const deleted = [];
  const client = {
    async getComment(id) {
      return id === "project"
        ? { id, project_id: "project-home", content: "Notes by a person" }
        : { id, task_id: "task-1", content: "Private task notes" };
    },
    async deleteComment(id) { deleted.push(id); },
  };
  await deleteMappingComments(client, source);
  assert.deepEqual(deleted, []);
});

test("deleteMappingComments deletes only identity-matched project comments", async () => {
  const source = mapping({ projectCommentId: "project", taskCommentId: "task" });
  const deleted = [];
  const client = {
    async getComment(id) {
      assert.equal(id, "project", "task comment must never be read");
      return id === "project"
        ? { id, project_id: "project-home", content: serializeMappingComment(source, "project-home") }
        : { id, task_id: "task-1", content: "todoist-calendar-sync\ncalendarEventId=event-1" };
    },
    async deleteComment(id) { deleted.push(id); },
  };
  await deleteMappingComments(client, source);
  assert.deepEqual(deleted, ["project"]);
});


test("project mapping index ignores task-scoped and deleted mapping-shaped comments", () => {
  const content = serializeMappingComment(mapping(), "project-home");
  const index = buildProjectMappingIndex([
    {id:"task-note",task_id:"task-1",content},
    {id:"deleted",project_id:"project-home",content,is_deleted:true},
    {id:"project",project_id:"project-home",content},
  ]);
  assert.deepEqual(index.parsed.map(item=>item.comment.id), ["project"]);
});

test("Todoist project mapping miss never requests task comments", async (t) => {
  const originalFetch=globalThis.fetch;
  const token="project-only-miss-token";
  const projectId=profiles.home.todoistProjectId;
  rememberTodoistTokenProject(token,projectId);
  t.after(()=>{globalThis.fetch=originalFetch;});
  const requests=[];
  globalThis.fetch=async url=>{
    requests.push(String(url));
    assert.match(String(url),/project_id=/);
    assert.doesNotMatch(String(url),/task_id=/);
    return new Response(JSON.stringify({results:[],next_cursor:null}),{status:200});
  };
  assert.equal(await new Todoist(token).findComment("task-1","event-1"),undefined);
  assert.equal(requests.length,1);
});


test("raw metadata is never serialized, while legacy v1/v2 comments remain readable", () => {
  const title="Synthetic title — Ω", description="First line\nsecond line  \n\n第三行";
  const raw=mapping({syncedTitle:title,syncedDescription:description,syncedDue:"2026-12-01"});
  for(const schemaVersion of [1,2]){
    const legacy={id:"legacy",project_id:"project-home",content:
      `todoist-calendar-sync:mapping:v${schemaVersion}\n${JSON.stringify({...raw,schemaVersion})}`};
    const parsed=parseMappingComment(legacy);
    assert.ok(parsed&&!('error' in parsed));
    assert.equal(parsed.payload.syncedDescription,description);
    const encoded=serializeMappingComment(mappingFromProjectMappingComment(parsed),"project-home");
    assert.ok(!encoded.includes(title)&&!encoded.includes("First line")&&!encoded.includes("第三行"));
    const hashed=parseMappingComment({id:"legacy",content:encoded});
    assert.ok(hashed&&!('error' in hashed));
    assert.equal(hashed.payload.syncedTitle,undefined);
    assert.equal(hashed.payload.syncedDescription,undefined);
    assert.ok(mirroredMetadataMatches(mappingFromProjectMappingComment(hashed),title,description));
    assert.notEqual(hashed.payload.metadataBaseline.description,mirroredMetadataHash("description",description.replace(/\n/g," ")));
    assert.equal(hashed.payload.mappingRevision,raw.mappingRevision);
  }
});

test("legacy metadata-only rewrite uses exact comment readback, never upsert fallback; second pass is a no-op",async()=>{
  const raw=mapping({syncedTitle:"Synthetic old title",syncedDescription:"Synthetic notes"});
  const original={id:"legacy",project_id:"project-home",content:
    `todoist-calendar-sync:mapping:v2\n${JSON.stringify({...raw,schemaVersion:2})}`};
  let stored=structuredClone(original),writes=0,changed=false;
  const client={
    async listProjectComments(){return [structuredClone(stored)];},
    async getComment(){return {...stored,...(changed?{content:stored.content+" "}:{})};},
    async upsertProjectComment(){throw Error("unexpected fallback");},
    async updateComment(id,content){assert.equal(id,stored.id);writes++;stored={...stored,content};return stored;},
    async deleteComment(){throw Error("unexpected deletion");},
  };
  const old=mappingFromProjectMappingComment(parseMappingComment(original));
  changed=true;
  await assert.rejects(upsertProjectMappingComment(client,old,"project-home"),/changed before metadata migration/);
  assert.equal(writes,0);
  changed=false;
  const migrated=await upsertProjectMappingComment(client,old,"project-home");
  assert.equal(migrated.mappingRevision,4);
  assert.equal(migrated.projectCommentId,"legacy");
  assert.equal(migrated.syncedDescription,undefined);
  assert.ok(mirroredMetadataMatches(migrated,raw.syncedTitle,raw.syncedDescription));
  const repeated=await upsertProjectMappingComment(client,migrated,"project-home");
  assert.equal(repeated.mappingRevision,4);
  assert.equal(writes,1);
});


function legacyMigrationFixture(overrides={}) {
  const raw=mapping({syncedTitle:"Synthetic title",syncedDescription:"Synthetic\nnotes",syncedDue:"2026-12-01",...overrides});
  const make=(id,payload)=>({id,project_id:"project-home",content:
    `todoist-calendar-sync:mapping:v2\n${JSON.stringify({...payload,schemaVersion:2})}`});
  const original=make("legacy",raw);
  const observed=mappingFromProjectMappingComment(parseMappingComment(original));
  const records=new Map([[original.id,original]]);
  let writes=0,reads=0,afterWrite,inventoryHook;
  const deleted=[];
  const client={
    async listProjectComments(){reads++;inventoryHook?.(reads);return [...records.values()].map(x=>structuredClone(x));},
    async getComment(id){const value=records.get(id);if(!value)throw Object.assign(Error("missing"),{status:404});return structuredClone(value);},
    async upsertProjectComment(){throw Error("unexpected fallback");},
    async updateComment(id,content){writes++;records.set(id,{...records.get(id),content});afterWrite?.();return {id};},
    async deleteComment(id){deleted.push(id);records.delete(id);},
  };
  return {raw,observed,records,client,make,deleted,get writes(){return writes;},
    onInventory(fn){inventoryHook=fn;},onWrite(fn){afterWrite=fn;}};
}

test("format-only migration preserves prior provider fingerprints and observation timestamp",async()=>{
  const h="a".repeat(64), k="b".repeat(64);
  const syncBaseline={version:2,todoist:{content:h,description:k,due:h},calendar:{status:h,summary:k,description:h,start:k},updatedAt:"2026-09-01T00:00:00Z"};
  const f=legacyMigrationFixture({syncBaseline});
  const result=await migrateLegacyMetadataComment(f.client,f.observed);
  assert.deepEqual(result.syncBaseline,syncBaseline);
  assert.equal(result.updatedAt,f.observed.updatedAt);
  assert.equal(result.mappingRevision,f.observed.mappingRevision+1);
  assert.equal(result.completedThroughOriginalStart,f.observed.completedThroughOriginalStart);
  assert.ok(mirroredMetadataMatches(result,f.raw.syncedTitle,f.raw.syncedDescription));
  assert.equal(f.writes,1);
  assert.deepEqual(f.deleted,[]);
});

test("migration rejects competing claims across all event identity fields and stale observed revisions",async()=>{
  for(const field of ["eventId","masterEventId","activeInstanceId","seriesId"]){
    const f=legacyMigrationFixture();
    f.onInventory(n=>{if(n===2)f.records.set("foreign",f.make("foreign",{
      ...mapping(),taskId:"foreign-task",eventId:"foreign-event",seriesId:undefined,masterEventId:undefined,activeInstanceId:undefined,
      [field]:f.raw[field],
    }));});
    await assert.rejects(migrateLegacyMetadataComment(f.client,f.observed),MetadataMigrationDeferred);
    assert.equal(f.writes,0);
  }
  const stale=legacyMigrationFixture();
  stale.records.set("legacy",stale.make("legacy",{...stale.raw,mappingRevision:4}));
  await assert.rejects(migrateLegacyMetadataComment(stale.client,stale.observed),MetadataMigrationDeferred);
  await assert.rejects(upsertProjectMappingComment(stale.client,stale.observed,"project-home"),MetadataMigrationDeferred);
  assert.equal(stale.writes,0);
});

test("legacy occurrence mapping recovery migrates to master-only correlation and retries idempotently", async () => {
  const f = legacyMigrationFixture({ eventId: "annual-next-instance", masterEventId: undefined,
    seriesId: undefined, activeInstanceId: undefined, activeEffectiveStart: undefined,
    originalStart: "2026-12-31", mappingRevision: 15 });
  const recovered = { ...f.raw, eventId: "annual-master", masterEventId: "annual-master",
    seriesId: "annual-series", activeInstanceId: undefined, activeEffectiveStart: undefined,
    projectCommentId: undefined, mappingRevision: undefined,
    originalStart: "2026-12-31", updatedAt: "2026-12-15T18:39:00.000Z" };
  f.onWrite(() => { throw new Error("connection dropped after provider write"); });
  await assert.rejects(upsertProjectMappingComment(f.client, recovered, "project-home"), /connection dropped/);
  const firstRead = parseMappingComment(f.records.get("legacy"));
  assert.ok(firstRead && !("error" in firstRead));
  assert.equal(firstRead.payload.eventId, "annual-master");
  assert.equal(firstRead.payload.eventId === "annual-next-instance", false,
    "the recovered mapping targets the master, never the occurrence");
  assert.equal(firstRead.payload.seriesId, "annual-series");
  assert.equal(firstRead.payload.masterEventId, "annual-master");
  assert.equal(firstRead.payload.originalStart, undefined, "new series mappings do not persist occurrence progress");
  assert.equal(firstRead.payload.mappingRevision, 16);
  assert.equal(f.records.size, 1, "recovery rewrites the existing comment without creating a duplicate");
  f.onWrite(undefined);
  const retried = await upsertProjectMappingComment(f.client, recovered, "project-home");
  assert.equal(retried.eventId, "annual-master");
  assert.equal(retried.seriesId, "annual-series");
  assert.equal(retried.masterEventId, "annual-master");
  assert.equal(retried.mappingRevision, 16);
  assert.equal(f.writes, 1, "retry adopts the already written mapping without another comment write");
});

test("legacy recovery defers if its authoritative project-comment revision changes before rewrite", async () => {
  const f = legacyMigrationFixture({ eventId: "annual-next-instance", masterEventId: undefined,
    seriesId: undefined, activeInstanceId: undefined, activeEffectiveStart: undefined,
    originalStart: "2026-12-31", mappingRevision: 15 });
  const recovered = { ...f.raw, eventId: "annual-master", masterEventId: "annual-master",
    seriesId: "annual-series", activeInstanceId: undefined, activeEffectiveStart: undefined,
    projectCommentId: undefined, mappingRevision: undefined, originalStart: "2026-12-31" };
  f.onInventory(n => {
    if (n === 3) f.records.set("legacy", f.make("legacy", {
      ...f.raw, eventId: "concurrent-event", mappingRevision: 16,
    }));
  });
  await assert.rejects(upsertProjectMappingComment(f.client, recovered, "project-home"), MetadataMigrationDeferred);
  assert.equal(f.writes, 0);
});

test("ordinary legacy update can retire an observed older duplicate but pure migration cannot",async()=>{
  const f=legacyMigrationFixture();
  f.records.set("older",f.make("older",{...f.raw,eventId:"old-event",mappingRevision:2}));
  await assert.rejects(migrateLegacyMetadataComment(f.client,f.observed),MetadataMigrationDeferred);
  assert.equal(f.writes,0);
  const updated=await upsertProjectMappingComment(f.client,{...f.observed,syncedTitle:"New title"},"project-home");
  assert.equal(updated.projectCommentId,"legacy");
  assert.equal(f.writes,1);
  assert.deepEqual(f.deleted,["older"]);
  assert.ok(mirroredMetadataMatches(updated,"New title",f.raw.syncedDescription));
});

test("migration detects a concurrent overwrite at exact readback and never reports success",async()=>{
  const f=legacyMigrationFixture();
  f.onWrite(()=>f.records.set("legacy",f.make("legacy",{...f.raw,mappingRevision:5})));
  await assert.rejects(migrateLegacyMetadataComment(f.client,f.observed),/failed exact provider readback/);
  assert.deepEqual(f.deleted,[]);
});

test("optional migration honours mutation and repair controls and defers pre-write ambiguity",async()=>{
  const f=legacyMigrationFixture();
  let allowed=false,blocked=false;
  const audits=[];
  const state={async mutationAllowed(){return allowed;},async syncBlocked(_p,ids){assert.equal(ids.taskId,f.observed.taskId);return blocked;},
    async audit(_p,action){audits.push(action);}};
  const sync=new Synchronizer(state,undefined,async()=>({todoist:f.client,calendar:{}}));
  assert.equal(await sync.migrateLegacyMappingMetadata(f.observed,f.client),undefined);
  allowed=true;blocked=true;
  assert.equal(await sync.migrateLegacyMappingMetadata(f.observed,f.client),undefined);
  assert.equal(f.writes,0);
  blocked=false;
  f.records.set("legacy",f.make("legacy",{...f.raw,mappingRevision:4}));
  assert.equal(await sync.migrateLegacyMappingMetadata(f.observed,f.client),undefined);
  assert.deepEqual(audits,["project_mapping_metadata_migration_deferred"]);
  assert.equal(f.writes,0);
});
