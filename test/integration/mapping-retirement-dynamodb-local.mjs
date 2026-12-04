// Explicit opt-in: this integration suite never targets AWS or uses real credentials.
import test from "node:test";
import assert from "node:assert/strict";
import { DynamoDBClient, CreateTableCommand, DeleteTableCommand, waitUntilTableExists } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand, DeleteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";

assert.equal(process.env.DYNAMODB_LOCAL_TEST, "1", "run only with the explicit local integration flag");
const endpoint = process.env.DYNAMODB_LOCAL_ENDPOINT || "http://127.0.0.1:8000";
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
    for (const kind of ["completed", "orphan", "series", "occurrence"]) {
      await t.test(kind + ": reservation, live fence, stale lease, conditional rollback and retirement", async () => {
        const m = { profile: "home", taskId: "local-task-" + kind, eventId: "local-event-" + kind,
          projectId: "local-project", projectCommentId: "local-comment-" + kind,
          mappingRevision: 3, updatedAt: old,
          ...(kind === "series" || kind === "occurrence" ? { seriesId: "local-series-" + kind,
            masterEventId: "local-master-" + kind } : {}),
          ...(kind === "occurrence" ? { calendarId: "local-calendar", recurrenceId: "local-master-occurrence",
            recurrenceOwner: "calendar", originalStart: "2026-10-01T09:00:00Z" } : {}) };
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
        } else if (kind === "occurrence") {
          await put(recurrenceKey, { profile: m.profile, seriesId: m.seriesId, masterEventId: m.masterEventId,
            owner: "calendar", taskId: "local-active-series-task", eventId: m.masterEventId,
            activeInstanceId: "local-active-series-occurrence", updatedAt: old });
          const occurrenceProof = { ...proof, recurrenceOwner: "calendar", seriesId: m.seriesId,
            masterEventId: m.masterEventId, originalStart: m.originalStart };
          for (const k of markerKeys(m.eventId)) await put(k, occurrenceProof);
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
            : kind === "occurrence"
              ? state.retireVerifiedCompletedOccurrenceMapping(m, old, token)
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
          if (kind === "occurrence") assert.ok(await get(markerKeys(m.eventId)[0]));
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
        if (kind === "occurrence") {
          for (const k of markerKeys(m.eventId)) assert.ok(await get(k), "durable occurrence completion blocks reimport");
          assert.ok(await get(recurrenceKey), "active series ownership remains intact");
        }
        if (kind === "orphan") assert.equal(await get(orphanKey), undefined);
        if (kind === "series") {
          for (const row of projections) for (const k of markerKeys(row.eventId)) assert.equal(await get(k), undefined);
          assert.equal(await get(certKey), undefined);
          assert.equal(await get(recurrenceKey), undefined);
        }
        await state.endMappingRetirement(m.taskId, finalToken);
        assert.equal(await finish(finalToken), false);
        if (kind === "occurrence") {
          const repeated = await begin();
          assert.equal(typeof repeated, "string", "provider-authoritative occurrence proof permits a safe retry without legacy rows");
          assert.equal(await finish(repeated), true, "repeated occurrence retirement is idempotent");
          await state.endMappingRetirement(m.taskId, repeated);
          for (const k of markerKeys(m.eventId)) assert.ok(await get(k));
          assert.ok(await get(recurrenceKey));
        } else {
          assert.equal(await begin(), undefined, "no mapping can be retired twice");
        }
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

    await t.test("legacy recurring cleanup accepts exact indexed and unindexed rows; preserves conflicts and retries", async () => {
      const taskId = "local-legacy-task", eventId = "local-legacy-master";
      const recurrenceKey = key(`RECURRENCE#home#${eventId}`);
      const versionKey = key(`VERSION#TASK#${taskId}`);
      const mappingKey = key(`TASK#home#${taskId}`, "MAP");
      const recurrence = { updatedAt: old, recurrence: ["RRULE:FREQ=YEARLY"] };
      const indexed = { ...recurrence, lookupPk: "PROFILE#home", lookupSk: `RECURRENCE#${eventId}` };
      const version = { updatedAt: old, sourceUpdatedAt: old, deliveryId: "" };
      const input = { profile: "home", taskId, eventIds: [eventId, eventId + "_occurrence"],
        seriesIds: [eventId + "@example.test", eventId], verifiedLegacyRecurrenceEventId: eventId };
      const cleanup = () => state.purgeDeletedPairWithOutcome(input);
      for (const row of [recurrence, indexed]) {
        await put(recurrenceKey, row);
        await put(versionKey, version);
        assert.deepEqual(await cleanup(), { ok: true, deletedCount: 2, outcome: "deleted" });
        assert.equal(await get(recurrenceKey), undefined);
        assert.equal(await get(versionKey), undefined);
        assert.deepEqual(await cleanup(), { ok: true, deletedCount: 0, outcome: "already_absent" });
      }
      for (const row of [
        { ...recurrence, lookupPk: "PROFILE#home" },
        { ...recurrence, lookupSk: `RECURRENCE#${eventId}` },
        { ...indexed, lookupPk: "PROFILE#work" },
        { ...indexed, lookupSk: "RECURRENCE#other-master" },
        { ...indexed, taskId: "different-task" },
        { ...indexed, unknown: true },
      ]) {
        await put(recurrenceKey, row);
        await put(versionKey, version);
        assert.deepEqual(await cleanup(), { ok: false, deletedCount: 0, outcome: "identity_conflict" });
        assert.deepEqual(await get(recurrenceKey), { ...row, ...recurrenceKey });
        assert.deepEqual(await get(versionKey), { ...version, ...versionKey });
      }
      await put(recurrenceKey, indexed);
      await put(mappingKey, { profile: "home", taskId, eventId: "replacement-event", updatedAt: old });
      assert.deepEqual(await cleanup(), { ok: false, deletedCount: 0, outcome: "identity_conflict" });
      assert.ok(await get(mappingKey));
      await del(mappingKey);
      // Inject a real concurrent write between the consistent reads and the
      // transaction. The service must roll back BOTH deletes.
      const transport = documentClient.send;
      for (const race of ["lookup", "mapping"]) {
        await put(recurrenceKey, indexed);
        let injected = false;
        documentClient.send = async command => {
          if (!injected && command.input.TransactItems) {
            injected = true;
            if (race === "lookup") await put(recurrenceKey, { ...indexed, lookupSk: "RECURRENCE#new-master" });
            else await put(mappingKey, { profile: "home", taskId, eventId: "replacement-event", updatedAt: old });
          }
          return transport.call(documentClient, command);
        };
        try {
          assert.deepEqual(await cleanup(), { ok: false, deletedCount: 0, outcome: "transaction_conflict" });
          assert.equal(injected, true);
          assert.ok(await get(recurrenceKey));
          assert.ok(await get(versionKey));
          if (race === "lookup") assert.equal((await get(recurrenceKey)).lookupSk, "RECURRENCE#new-master");
          else assert.ok(await get(mappingKey));
        } finally { documentClient.send = transport; }
        await del(mappingKey);
      }
      await put(recurrenceKey, indexed);
      assert.deepEqual(await cleanup(), { ok: true, deletedCount: 2, outcome: "deleted" });
      assert.deepEqual(await cleanup(), { ok: true, deletedCount: 0, outcome: "already_absent" });
    });

    await t.test("provider revision 11 retires observed legacy revision 1 and absent revisions atomically", async () => {
      const m = { profile: "home", taskId: "local-revision-task", eventId: "local-revision-event",
        projectId: "local-project", projectCommentId: "local-revision-comment", mappingRevision: 11, updatedAt: old };
      const { mappingRevision, ...legacy } = m;
      const maps = [key(`EVENT#home#${m.eventId}`, "MAP"), key(`TASK#home#${m.taskId}`, "MAP"), key(`TASKOWNER#${m.taskId}`, "MAP")];
      const proof = { profile: "home", taskId: m.taskId, eventId: m.eventId, completedAt: old };
      const eventProof = key(`COMPLETED_EVENT#home#${m.eventId}`);
      await put(eventProof, proof);
      const begin = () => state.beginMappingRetirement(m, { kind: "completed", completedAt: old });
      const finish = token => state.retireVerifiedCompletedStandaloneMapping(m, old, undefined, token);
      for (const [index, k] of maps.entries()) await put(k, index === 0 ? { ...legacy, mappingRevision: 1 } : legacy);
      for (const changed of [{ mappingRevision: 12 }, { taskId: "foreign-task" }, { projectCommentId: "foreign-comment" }, { seriesId: "foreign-series" }]) {
        await put(maps[0], { ...legacy, ...changed });
        assert.equal(await begin(), undefined);
      }
      await put(maps[0], { ...legacy, mappingRevision: 1 });
      const token = await begin();
      assert.equal(typeof token, "string");
      await put(maps[1], { ...legacy, mappingRevision: 2 });
      assert.equal(await finish(token), false, "even a compatible revision change must invalidate the observed CAS");
      assert.ok(await get(eventProof));
      for (const k of maps) assert.ok(await get(k));
      await state.endMappingRetirement(m.taskId, token);
      const retry = await begin();
      assert.equal(typeof retry, "string");
      assert.equal(await finish(retry), true);
      for (const k of [...maps,eventProof]) assert.equal(await get(k), undefined);
      assert.equal(await begin(), undefined);
    });

    await t.test("obsolete occurrence cleanup preserves master indexes and atomically rejects changed alias ownership", async () => {
      const {profiles}=await import("../../dist/config.js");
      const master={profile:"home",taskId:"local-alias-task",eventId:"local-alias-master",
        projectId:profiles.home.todoistProjectId,projectCommentId:"local-master-comment",mappingRevision:1,updatedAt:old};
      const alias={...master,eventId:master.eventId+"_20200101",projectCommentId:"local-old-comment",
        updatedAt:"2020-01-01T00:00:00Z"};
      const taskKey=key(`TASK#home#${master.taskId}`,"MAP");
      const ownerKey=key(`TASKOWNER#${master.taskId}`,"MAP");
      const masterKey=key(`EVENT#home#${master.eventId}`,"MAP");
      const aliasKey=key(`EVENT#home#${alias.eventId}`,"MAP");
      const versionKey=key(`VERSION#TASK#${master.taskId}`);
      const control=key(`SYNC_CONTROL#home:calendar:${master.eventId}`);
      const {projectCommentId,mappingRevision,...legacy}=alias;
      const oldRow={...legacy,commentId:projectCommentId,lookupPk:"PROFILE#home",lookupSk:`MAPPING#EVENT#${alias.eventId}`};
      await put(taskKey,master);await put(ownerKey,master);await put(aliasKey,oldRow);await put(versionKey,{updatedAt:old});
      const cleanup=()=>state.purgeObsoleteLegacyOccurrenceAlias(master,alias);
      for (const changed of [{taskId:"foreign"},{seriesId:"new-series"},{commentId:"foreign-comment"}]) {
        await put(aliasKey,{...oldRow,...changed});
        assert.deepEqual(await cleanup(),{ok:false,deletedCount:0,outcome:"identity_conflict"});
      }
      await put(aliasKey,oldRow);
      await put(control,{excluded:true});
      assert.deepEqual(await cleanup(),{ok:false,deletedCount:0,outcome:"transaction_conflict"});
      assert.ok(await get(aliasKey));await del(control);
      const transport=documentClient.send;
      for(const race of ["master","alias","missing-master"]) {
        let injected=false;
        documentClient.send=async command=>{
          if(!injected && command.input.TransactItems) {
            injected=true;
            if(race==="master") await put(taskKey,{...master,mappingRevision:2});
            else if(race==="alias") await put(aliasKey,{...oldRow,commentId:"new-comment"});
            else await put(masterKey,{...master,mappingRevision:2});
          }
          return transport.call(documentClient,command);
        };
        try {
          assert.deepEqual(await cleanup(),{ok:false,deletedCount:0,outcome:"transaction_conflict"});
          assert.equal(injected,true);assert.ok(await get(aliasKey));assert.ok(await get(ownerKey));
        } finally {documentClient.send=transport;}
        await put(taskKey,master);await put(aliasKey,oldRow);await del(masterKey);
      }
      assert.deepEqual(await cleanup(),{ok:true,deletedCount:1,outcome:"deleted"});
      assert.equal(await get(aliasKey),undefined);
      assert.deepEqual(await get(taskKey),{...master,...taskKey});
      assert.deepEqual(await get(ownerKey),{...master,...ownerKey});
      assert.equal(await get(masterKey),undefined);assert.ok(await get(versionKey));
      assert.deepEqual(await cleanup(),{ok:true,deletedCount:0,outcome:"already_absent"});
    });

    await t.test("provider-only completed comment lease fences absent rows and detects competing mapping",async()=>{
      const {profiles}=await import("../../dist/config.js");
      const m={profile:"home",taskId:"missing-calendar-task",eventId:"missing-calendar-event",projectId:profiles.home.todoistProjectId,
        projectCommentId:"obsolete-comment",mappingRevision:1,updatedAt:"2020-01-01T00:00:00Z"};
      const done="2020-01-02T00:00:00Z", mapKey=key("TASK#work#"+m.taskId,"MAP");
      const token=await state.fenceMissingCalendarCompletedComment(m,done);
      assert.ok(token);
      assert.equal(await state.fenceMissingCalendarCompletedComment(m,done,token),token);
      assert.equal(await state.fenceMissingCalendarCompletedComment(m,done),undefined);
      await put(mapKey,{profile:"work",taskId:m.taskId,eventId:"different"});
      assert.equal(await state.fenceMissingCalendarCompletedComment(m,done,token),undefined);
      assert.ok(await get(mapKey));
      await state.endMappingRetirement(m.taskId,token);await del(mapKey);
      const fresh=await state.fenceMissingCalendarCompletedComment(m,done);
      assert.ok(fresh);await state.endMappingRetirement(m.taskId,fresh);
    });

    await t.test("minimal commentless orphan has a real seven-day grace and conditional retirement",async()=>{
      const m={profile:"home",taskId:"commentless-orphan-task",eventId:"commentless-orphan-event",updatedAt:old};
      const keys=[key("TASK#home#"+m.taskId,"MAP"),key("TASKOWNER#"+m.taskId,"MAP"),key("EVENT#home#"+m.eventId,"MAP")];
      for(const k of keys)await put(k,m);
      const calendarVersion="stable-v1";
      await state.recordOrphanRetirementCandidate(m,calendarVersion,old);
      const candidate=await state.getOrphanRetirementCandidate("home",m.taskId,m.eventId);
      assert.equal(candidate.firstAbsentAt,old);
      const reserve=()=>state.beginMappingRetirement(m,{kind:"orphan",firstAbsentAt:old,calendarVersion});
      const token=await reserve();assert.ok(token);
      // Newly attached comment/recurrence/owner must win, not be deleted.
      await put(keys[0],{...m,projectCommentId:"new-comment"});
      assert.equal(await state.retireConfirmedOrphanStandaloneMapping(m,old,calendarVersion,undefined,token),false);
      assert.ok(await get(keys[1]));await state.endMappingRetirement(m.taskId,token);
      await put(keys[0],m);
      const next=await reserve();assert.ok(next);
      assert.equal(await state.retireConfirmedOrphanStandaloneMapping(m,new Date().toISOString(),calendarVersion,undefined,next),false);
      assert.equal(await state.retireConfirmedOrphanStandaloneMapping(m,old,calendarVersion,undefined,next),true);
      for(const k of keys)assert.equal(await get(k),undefined);
      assert.equal(await state.getOrphanRetirementCandidate("home",m.taskId,m.eventId),undefined);
    });

    await t.test("cancelled completed comment lease retires only exact old proofs and baseline before comment deletion",async()=>{
      const {profiles}=await import("../../dist/config.js");
      const m={profile:"home",taskId:"cancelled-task",eventId:"cancelled-event",projectId:profiles.home.todoistProjectId,
        projectCommentId:"cancelled-comment",mappingRevision:1,updatedAt:"2020-01-01T00:00:00Z"};
      const done="2020-01-02T00:00:00Z",proof={profile:m.profile,taskId:m.taskId,eventId:m.eventId,completedAt:"2020-01-02T00:00:01Z"};
      const keys=[key("COMPLETED_EVENT#home#"+m.eventId),key("COMPLETED_TASK#home#"+m.taskId,"EVENT#"+m.eventId)];
      const baseline=key("BASELINE#home#TASK#"+m.taskId,"RECONCILE");
      for(const k of keys)await put(k,proof);await put(baseline,{updatedAt:m.updatedAt});
      const reserve=()=>state.fenceMissingCalendarCompletedComment(m,done,undefined,"cancelled:v1");
      const token=await reserve();assert.ok(token);
      await put(keys[0],{...proof,reopenedAt:"2020-01-03T00:00:00Z"});
      assert.equal(await state.fenceMissingCalendarCompletedComment(m,done,token,"cancelled:v1"),undefined);
      assert.ok(await get(keys[1]));await state.endMappingRetirement(m.taskId,token);
      await put(keys[0],proof);
      const next=await reserve();assert.ok(next);
      await put(baseline,{updatedAt:"2020-01-03T00:00:00Z"});
      assert.equal(await state.fenceMissingCalendarCompletedComment(m,done,next,"cancelled:v1"),undefined);
      await state.endMappingRetirement(m.taskId,next);await put(baseline,{updatedAt:m.updatedAt});
      const final=await reserve();assert.ok(final);
      assert.equal(await state.fenceMissingCalendarCompletedComment(m,done,final,"cancelled:v1"),final);
      for(const k of [...keys,baseline])assert.equal(await get(k),undefined);
      await state.endMappingRetirement(m.taskId,final);
      const retry=await reserve();assert.ok(retry);
      assert.equal(await state.fenceMissingCalendarCompletedComment(m,done,retry,"cancelled:v1"),retry);
      await state.endMappingRetirement(m.taskId,retry);
    });

    await t.test("untagged historical all-day orphan requires dual exact canonical evidence through final CAS",async()=>{
      const m={profile:"home",taskId:"canonical-orphan-task",eventId:"canonical-orphan-event",updatedAt:old};
      const maps=[key("TASK#home#"+m.taskId,"MAP"),key("TASKOWNER#"+m.taskId,"MAP"),key("EVENT#home#"+m.eventId,"MAP")];
      const sides=["todoist","calendar"],ids=[m.taskId,m.eventId];
      const canonical=sides.map((side,i)=>key("CANONICAL#home#"+side+"#"+ids[i]));
      const identity={normalizedTitle:"bag2school collection",normalizedStart:"2020-01-01",allDay:true};
      const rows=sides.map((side,i)=>({profile:"home",side,providerId:ids[i],identity,updatedAt:old,expiresAt:Math.floor(Date.now()/1000)+86400*30}));
      for(const k of maps)await put(k,m);
      await put(canonical[0],rows[0]);
      const evidence=()=>state.commentlessOrphanCanonicalFingerprint(m,identity.normalizedTitle,identity.normalizedStart);
      assert.equal(await evidence(),undefined);
      await put(canonical[1],rows[1]);
      assert.equal(await state.commentlessOrphanCanonicalFingerprint(m,"wrong title",identity.normalizedStart),undefined);
      const fingerprint=await evidence();assert.ok(fingerprint);
      const version="calendar-v1|canonical:"+fingerprint;
      await state.recordOrphanRetirementCandidate(m,version,old);
      const reserve=()=>state.beginMappingRetirement(m,{kind:"orphan",firstAbsentAt:old,calendarVersion:version});
      const token=await reserve();assert.ok(token);
      await put(canonical[1],{...rows[1],identity:{...identity,normalizedTitle:"different"}});
      assert.equal(await state.retireConfirmedOrphanStandaloneMapping(m,old,version,undefined,token),false);
      for(const k of maps)assert.ok(await get(k));
      await state.endMappingRetirement(m.taskId,token);await put(canonical[1],rows[1]);
      const foreign=key("CANONICAL#work#calendar#"+m.eventId);await put(foreign,{...rows[1],profile:"work"});
      assert.equal(await evidence(),undefined);assert.equal(await reserve(),undefined);await del(foreign);
      const final=await reserve();assert.ok(final);
      assert.equal(await state.retireConfirmedOrphanStandaloneMapping(m,old,version,undefined,final),true);
      for(const k of [...maps,...canonical])assert.equal(await get(k),undefined);
    });
  } finally {
    await raw.send(new DeleteTableCommand({ TableName: table }));
    raw.destroy();
  }
});
