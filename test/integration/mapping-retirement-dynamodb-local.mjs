// Explicit opt-in: this integration suite never targets AWS or uses real credentials.
import test from "node:test";
import assert from "node:assert/strict";
import { DynamoDBClient, CreateTableCommand, DeleteTableCommand, waitUntilTableExists } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand, DeleteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";

assert.equal(process.env.DYNAMODB_LOCAL_TEST, "1", "run only with the explicit local integration flag");
const endpoint = "http://127.0.0.1:8000";
const table = "retirement-local-test";
process.env.STATE_TABLE_NAME = table;
const { documentClient } = await import("../../dist/dynamodb-capacity.js");
const { StateRepository } = await import("../../dist/repository.js");
const raw = new DynamoDBClient({ endpoint, region: "us-east-1", credentials: {
  accessKeyId: "localtest", secretAccessKey: "localtest",
}, maxAttempts: 1 });
const local = DynamoDBDocumentClient.from(raw, { marshallOptions: { removeUndefinedValues: true } });
const state = new StateRepository();
const key = (pk, sk = "STATE") => ({ pk, sk });
const put = (k, item = {}) => local.send(new PutCommand({ TableName: table, Item: { ...item, ...k } }));
const get = async k => (await local.send(new GetCommand({ TableName: table, Key: k, ConsistentRead: true }))).Item;
const del = k => local.send(new DeleteCommand({ TableName: table, Key: k }));
const old = new Date(Date.now() - 30 * 86400000).toISOString();

test("real DynamoDB Local retirement transactions", async t => {
  // Redirect only transport; commands, SDK marshalling, conditions and transaction
  // execution are real. All other AWS calls are outside the scope of this test.
  t.mock.method(documentClient, "send", command => {
    assert.equal(command.input.TableName ?? table, table);
    for (const item of command.input.TransactItems || []) {
      for (const op of Object.values(item)) assert.equal(op.TableName, table);
    }
    return local.send(command);
  });
  await raw.send(new CreateTableCommand({ TableName: table, BillingMode: "PAY_PER_REQUEST",
    AttributeDefinitions: [{ AttributeName: "pk", AttributeType: "S" }, { AttributeName: "sk", AttributeType: "S" }],
    KeySchema: [{ AttributeName: "pk", KeyType: "HASH" }, { AttributeName: "sk", KeyType: "RANGE" }] }));
  try {
    await waitUntilTableExists({ client: raw, maxWaitTime: 30 }, { TableName: table });
    for (const kind of ["completed", "orphan", "series"]) {
      await t.test(kind + ": reservation, live fence, stale lease, conditional rollback and retirement", async () => {
        const m = { profile: "home", taskId: "local-task-" + kind, eventId: "local-event-" + kind,
          projectId: "local-project", projectCommentId: "local-comment-" + kind,
          mappingRevision: 3, updatedAt: old,
          ...(kind === "series" ? { seriesId: "local-series", masterEventId: "local-master" } : {}) };
        const maps = [key(`EVENT#home#${m.eventId}`, "MAP"), key(`TASK#home#${m.taskId}`, "MAP"),
          key(`TASKOWNER#${m.taskId}`, "MAP")];
        const versions = [1, 2, 3].map(day => new Date(Date.parse(old) + day * 86400000).toISOString());
        for (let i = 0; i < maps.length; i++) await put(maps[i], { ...m, updatedAt: versions[i] });
        const lock = key(`MAPPING_RETIREMENT#${m.taskId}`);
        const control = key(`SYNC_CONTROL#home:todoist:${m.taskId}`);
        const eventControl = key(`SYNC_CONTROL#home:calendar:${m.eventId}`);
        const markerKeys = eventId => [key(`COMPLETED_EVENT#home#${eventId}`),
          key(`COMPLETED_TASK#home#${m.taskId}`, `EVENT#${eventId}`)];
        const proof = { profile: m.profile, taskId: m.taskId, eventId: m.eventId, completedAt: old };
        const cert = { profile: m.profile, seriesId: m.seriesId, masterEventId: m.masterEventId,
          terminalEventId: m.eventId, terminalCompletedAt: old };
        const certKey = key(`COMPLETED_SERIES#home#${m.seriesId}`);
        const recurrenceKey = key(`RECURRENCE#home#${m.seriesId}`);
        const orphanKey = key(`ORPHAN_RETIRE#home#${m.taskId}`, `EVENT#${m.eventId}`);
        let projections = [];
        if (kind === "completed") {
          // Real service test for partially expired evidence: only one lookup remains.
          await put(markerKeys(m.eventId)[0], { ...proof, completedAt: new Date(Date.parse(old) + 618).toISOString() });
          await state.putCompletedCalendarProjection(proof);
          assert.equal((await get(markerKeys(m.eventId)[0])).completedAt, new Date(Date.parse(old) + 618).toISOString());
        } else if (kind === "orphan") {
          await state.recordOrphanRetirementCandidate(m, "local-etag", old);
        } else {
          await put(certKey, cert);
          await put(recurrenceKey, { ...m, owner: "todoist" });
          const earlier = { ...proof, seriesId: m.seriesId, masterEventId: m.masterEventId,
            eventId: "local-earlier-occurrence", terminalVerified: false };
          const terminal = { ...proof, seriesId: m.seriesId, masterEventId: m.masterEventId, terminalVerified: true };
          projections = [earlier, terminal];
          for (const row of projections) for (const k of markerKeys(row.eventId)) await put(k, row);
          const prune = { profile: m.profile, taskId: m.taskId, seriesId: m.seriesId,
            terminalEventId: m.eventId, projections, certificate: cert };
          assert.equal(await state.pruneCompletedSeriesTaskHistoryBatch({ ...prune, projections: [earlier, earlier] }), false);
          assert.equal(await state.pruneCompletedSeriesTaskHistoryBatch(prune), true);
          assert.ok(await get(markerKeys(earlier.eventId)[0]), "pruning preserves event evidence");
          assert.equal(await get(markerKeys(earlier.eventId)[1]), undefined);
          assert.ok(await get(certKey));
        }
        const intent = kind === "orphan" ? { kind, firstAbsentAt: old, calendarVersion: "local-etag" } : { kind, completedAt: old };
        const begin = () => state.beginMappingRetirement(m, intent);
        const finish = token => kind === "completed"
          ? state.retireVerifiedCompletedStandaloneMapping(m, old, undefined, token)
          : kind === "orphan"
            ? state.retireConfirmedOrphanStandaloneMapping(m, old, "local-etag", undefined, token)
            : state.retireVerifiedCompletedSeriesMapping({ mapping: m, completedAt: old,
                projections, certificate: cert, reservationToken: token });
        await put(control, { excluded: true });
        assert.equal(await begin(), undefined, "exclusion blocks reservation");
        await del(control);
        const first = await begin();
        assert.equal(typeof first, "string");
        assert.equal(await begin(), undefined, "active lease cannot be stolen");
        await local.send(new UpdateCommand({ TableName: table, Key: lock,
          UpdateExpression: "SET leaseUntilMs = :past", ExpressionAttributeValues: { ":past": Date.now() - 1 } }));
        const retry = await begin();
        assert.equal(typeof retry, "string");
        assert.notEqual(first, retry);
        await state.endMappingRetirement(m.taskId, first);
        assert.ok(await get(lock), "stale release cannot remove replacement");
        assert.equal(await finish(first), false);
        // Both exact control checks must be evaluated by DynamoDB, not mocked.
        for (const guard of [control, eventControl]) {
          await put(guard, { excluded: true });
          assert.equal(await finish(retry), false, "final transaction rolls back on exclusion");
          for (const k of maps) assert.ok(await get(k));
          assert.ok(await get(lock));
          if (kind === "completed") assert.ok(await get(markerKeys(m.eventId)[0]));
          if (kind === "series") assert.ok(await get(certKey));
          await del(guard);
        }
        await state.endMappingRetirement(m.taskId, retry);
        assert.equal(await get(lock), undefined);
        const finalToken = await begin();
        assert.equal(typeof finalToken, "string");
        assert.equal(await finish(finalToken), true);
        for (const k of maps) assert.equal(await get(k), undefined);
        assert.equal(await get(lock), undefined);
        if (kind === "completed") for (const k of markerKeys(m.eventId)) assert.equal(await get(k), undefined);
        if (kind === "orphan") assert.equal(await get(orphanKey), undefined);
        if (kind === "series") {
          for (const row of projections) for (const k of markerKeys(row.eventId)) assert.equal(await get(k), undefined);
          assert.equal(await get(certKey), undefined);
          assert.equal(await get(recurrenceKey), undefined);
        }
        await state.endMappingRetirement(m.taskId, finalToken);
        assert.equal(await finish(finalToken), false);
        assert.equal(await begin(), undefined, "no mapping can be retired twice");
      });
    }

    await t.test("completed provider mapping with no MAP rows: drift, exclusion, CAS and repeat", async () => {
      const m = { profile: "home", taskId: "local-absent-task", eventId: "local-absent-event",
        projectId: "local-project", projectCommentId: "local-absent-comment", mappingRevision: 1, updatedAt: old };
      const proof = { profile: m.profile, taskId: m.taskId, eventId: m.eventId, completedAt: old };
      const eventKey = key(`COMPLETED_EVENT#home#${m.eventId}`);
      const taskKey = key(`COMPLETED_TASK#home#${m.taskId}`, `EVENT#${m.eventId}`);
      const mapKey = key(`TASK#home#${m.taskId}`, "MAP");
      await put(eventKey, { ...proof, completedAt: new Date(Date.parse(old) + 1185).toISOString() });
      await put(taskKey, proof);
      await state.putCompletedCalendarProjection(proof);
      const intent = { kind: "completed", completedAt: old };
      const begin = () => state.beginMappingRetirement(m, intent);
      const finish = token => state.retireVerifiedCompletedStandaloneMapping(m, old, undefined, token);
      await put(mapKey, m);
      assert.equal(await begin(), undefined, "partial mapping indexes remain blocked");
      await del(mapKey);
      const token = await begin();
      assert.equal(typeof token, "string");
      await put(mapKey, m);
      assert.equal(await finish(token), false, "new mapping invalidates absence snapshot");
      assert.ok(await get(eventKey));
      await del(mapKey);
      await state.endMappingRetirement(m.taskId, token);
      const retry = await begin();
      assert.equal(typeof retry, "string");
      assert.equal(await finish(retry), true);
      assert.equal(await get(eventKey), undefined);
      assert.equal(await get(taskKey), undefined);
      assert.equal(await begin(), undefined, "missing proof cannot authorize a repeat");
    });
    await t.test("current active task invalidates drifted standalone evidence, recompletion starts grace again", async () => {
      const proof = { profile: "home", taskId: "local-reopen-task", eventId: "local-reopen-event", completedAt: old };
      const e = key(`COMPLETED_EVENT#home#${proof.eventId}`);
      const k = key(`COMPLETED_TASK#home#${proof.taskId}`, `EVENT#${proof.eventId}`);
      await put(e, proof);
      await put(k, { ...proof, completedAt: new Date(Date.parse(old) + 618).toISOString() });
      const reopened = new Date(Date.now() - 120000).toISOString();
      await state.invalidateReopenedStandaloneCompletion("home", proof.taskId, proof.eventId, old, reopened, true);
      assert.equal((await get(e)).reopenedAt, reopened);
      assert.equal((await get(k)).reopenedAt, reopened);
      const recent = new Date(Date.now() - 60000).toISOString();
      await state.putCompletedCalendarProjection({ ...proof, completedAt: recent });
      assert.equal((await get(e)).completedAt, recent);
      assert.equal((await get(k)).completedAt, recent);
      assert.equal((await get(k)).reopenedAt, undefined);
      const m = { profile: "home", taskId: proof.taskId, eventId: proof.eventId,
        projectId: "local-project", projectCommentId: "local-comment", mappingRevision: 1, updatedAt: old };
      assert.equal(await state.beginMappingRetirement(m, { kind: "completed", completedAt: old }), undefined);
    });
  } finally {
    await raw.send(new DeleteTableCommand({ TableName: table }));
    raw.destroy();
  }
});
