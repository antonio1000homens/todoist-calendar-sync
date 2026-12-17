import test from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { documentClient } from "../dist/dynamodb-capacity.js";
import { StateRepository } from "../dist/repository.js";

const base={profile:"home",taskId:"task-1",eventId:"event-1",updatedAt:"2026-11-28T10:00:00.000Z"};

test("verified pair purge removes exact rows and reports request counts plus capacity",async t=>{
  const log=t.mock.method(console,"log",()=>{});
  const old=documentClient.send;let transaction;const readKeys=[];
  const rows=new Map([
    ["TASK#home#task-1",{...base,pk:"TASK#home#task-1",sk:"MAP"}],
    ["TASKOWNER#task-1",{...base,pk:"TASKOWNER#task-1",sk:"MAP"}],
    ["EVENT#home#event-1",{...base,pk:"EVENT#home#event-1",sk:"MAP"}],
    ["EVENT#home#master-1",{...base,eventId:"master-1",pk:"EVENT#home#master-1",sk:"MAP"}],
    ["RECURRENCE#home#series-1",{...base,seriesId:"series-1",owner:"calendar",pk:"RECURRENCE#home#series-1",sk:"STATE"}],
    ["BASELINE#home#TASK#task-1",{...base,baseline:{todoist:{},calendar:{}},pk:"BASELINE#home#TASK#task-1",sk:"RECONCILE"}],
    ["VERSION#TASK#task-1",{sourceUpdatedAt:"2026-11-28T10:00:00.000Z",updatedAt:base.updatedAt,pk:"VERSION#TASK#task-1",sk:"STATE"}],
    ["ANNUAL_RECOVERY#home#task-1",{profile:"home",taskId:"task-1",oldEventId:"event-1",operationId:"repair-1",sourceUpdatedAt:base.updatedAt,status:"pending",pk:"ANNUAL_RECOVERY#home#task-1",sk:"STATE"}],
    ["FUTURE_SPLIT#TASK#task-1",{profile:"home",taskId:"task-1",oldMasterId:"master-1",newMasterId:"event-1",status:"completed",pk:"FUTURE_SPLIT#TASK#task-1",sk:"STATE"}],
    ["CANONICAL#home#todoist#task-1",{profile:"home",side:"todoist",providerId:"task-1",identity:{id:"task-1"},updatedAt:base.updatedAt,pk:"CANONICAL#home#todoist#task-1",sk:"STATE"}],
    ["CANONICAL#home#calendar#event-1",{profile:"home",side:"calendar",providerId:"event-1",identity:{id:"event-1"},updatedAt:base.updatedAt,pk:"CANONICAL#home#calendar#event-1",sk:"STATE"}],
    ["TASK#home#unrelated-task",{profile:"home",taskId:"unrelated-task",eventId:"unrelated-event",pk:"TASK#home#unrelated-task",sk:"MAP"}],
    ["TASKOWNER#unrelated-task",{profile:"home",taskId:"unrelated-task",eventId:"unrelated-event",pk:"TASKOWNER#unrelated-task",sk:"MAP"}],
    ["EVENT#home#unrelated-event",{profile:"home",taskId:"unrelated-task",eventId:"unrelated-event",pk:"EVENT#home#unrelated-event",sk:"MAP"}],
    ["TASK#work#unrelated-task",{profile:"work",taskId:"unrelated-task",eventId:"work-event",pk:"TASK#work#unrelated-task",sk:"MAP"}],
    ["COMPLETED_EVENT#home#event-1",{profile:"home",taskId:"task-1",eventId:"event-1",pk:"COMPLETED_EVENT#home#event-1",sk:"STATE"}],
    ["AUDIT#delivery-1",{taskId:"task-1",pk:"AUDIT#delivery-1",sk:"STATE"}],
    ["DELIVERY#delivery-1",{taskId:"task-1",pk:"DELIVERY#delivery-1",sk:"COMPLETED"}],
  ]);
  documentClient.send=async command=>{
    if(command instanceof GetCommand){readKeys.push(command.input.Key.pk);assert.equal(command.input.ReturnConsumedCapacity,"TOTAL");return {Item:rows.get(command.input.Key.pk),ConsumedCapacity:{CapacityUnits:0.5}};}
    if(command instanceof TransactWriteCommand){
      assert.equal(command.input.ReturnConsumedCapacity,"TOTAL");
      transaction=command.input.TransactItems;
      for(const item of transaction)if(item.Delete)rows.delete(item.Delete.Key.pk);
      return {ConsumedCapacity:[{CapacityUnits:2}]};
    }
    throw new Error("unexpected DynamoDB command");
  };
  try {
    assert.equal(await new StateRepository().purgeDeletedPair({profile:"home",taskId:"task-1",eventIds:["event-1","master-1"],seriesIds:["series-1"]}),true);
    assert.equal(transaction.length,10,"all live mapping and task-scoped recovery records are deleted atomically");
    const metric=log.mock.calls.map(call=>JSON.parse(call.arguments[0])).find(item=>item.event==="dynamodb_verified_deletion_cleanup");
    assert.deepEqual({readCount:metric.readCount,readCapacityUnits:metric.readCapacityUnits,
      candidateDeleteCount:metric.candidateDeleteCount,writeCapacityUnits:metric.writeCapacityUnits,outcome:metric.outcome},
    {readCount:11,readCapacityUnits:5.5,candidateDeleteCount:10,writeCapacityUnits:2,outcome:"deleted"});
    const deleted=transaction.map(item=>item.Delete);
    assert.ok(deleted.every(Boolean));
    assert.ok(deleted.every(item=>item.ConditionExpression.includes("#a0 = :v0")));
    for(const item of deleted) {
      const placeholders=Object.keys(item.ExpressionAttributeValues);
      assert.ok(placeholders.every(value=>item.ConditionExpression.includes(value)));
    }
    assert.equal(new Set(readKeys).size,readKeys.length,"cleanup uses only exact strongly-consistent keys");
    for(const pk of ["TASK#home#task-1","TASKOWNER#task-1","EVENT#home#event-1","EVENT#home#master-1",
      "RECURRENCE#home#series-1","VERSION#TASK#task-1",
      "ANNUAL_RECOVERY#home#task-1","FUTURE_SPLIT#TASK#task-1",
      "CANONICAL#home#todoist#task-1","CANONICAL#home#calendar#event-1"])
      assert.equal(rows.has(pk),false,`${pk} is gone after cleanup`);
    assert.equal(rows.has("BASELINE#home#TASK#task-1"),true,
      "legacy baseline remains for the reviewed inventory/cutover");
    for(const pk of ["TASK#home#unrelated-task","TASKOWNER#unrelated-task","EVENT#home#unrelated-event",
      "TASK#work#unrelated-task","COMPLETED_EVENT#home#event-1","AUDIT#delivery-1","DELIVERY#delivery-1"])
      assert.equal(rows.has(pk),true,`${pk} is preserved`);
  } finally {documentClient.send=old;}
});

test("verified pair purge refuses newer or unrelated references and reports transaction races",async()=>{
  const old=documentClient.send;let writes=0;
  documentClient.send=async command=>{
    if(command instanceof GetCommand) {
      const pk=command.input.Key.pk;
      if(pk==="TASK#home#task-1")return {Item:{...base,eventId:"successor-event",pk}};
      return {};
    }
    if(command instanceof TransactWriteCommand){writes++;throw Object.assign(new Error("conditional race"),{name:"TransactionCanceledException",CancellationReasons:[{Code:"ConditionalCheckFailed"}]});}
    throw new Error("unexpected DynamoDB command");
  };
  try {
    const state=new StateRepository();
    assert.equal(await state.purgeDeletedPair({profile:"home",taskId:"task-1",eventIds:["event-1"]}),false);
    assert.equal(writes,0,"a newer mapping must not be deleted");
    documentClient.send=async command=>{
      if(command instanceof GetCommand) {
        const pk=command.input.Key.pk;
        return pk==="EVENT#home#event-1"?{Item:{...base,pk}}:{};
      }
      if(command instanceof TransactWriteCommand){writes++;throw Object.assign(new Error("conditional race"),{name:"TransactionCanceledException",CancellationReasons:[{Code:"ConditionalCheckFailed"}]});}
      throw new Error("unexpected DynamoDB command");
    };
    assert.equal(await state.purgeDeletedPair({profile:"home",taskId:"task-1",eventIds:["event-1"]}),false);
    assert.equal(writes,1,"a concurrent update must surface as incomplete cleanup");
  } finally {documentClient.send=old;}
});

const legacyKey = "RECURRENCE#home#event-1";
const legacy = { pk: legacyKey, sk: "STATE", recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=TH"], updatedAt: base.updatedAt };
const indexedLegacy = { ...legacy, lookupPk: "PROFILE#home", lookupSk: "RECURRENCE#event-1" };
const versionKey = "VERSION#TASK#task-1";
const verifiedInput = { profile: "home", taskId: "task-1", eventIds: ["event-1"], verifiedLegacyRecurrenceEventId: "event-1" };

test("verified deletion purges exact legacy recurrence and version with atomic rebind guards", async t => {
  for (const [scenario, changedKey, replacement] of [
    ["unchanged"],
    ["unchanged with matching series alias"],
    ["indexed unchanged"],
    ["indexed lookup edit", legacyKey, { ...indexedLegacy, lookupSk: "RECURRENCE#other-event" }],
    ["indexed lookup removal", legacyKey, legacy],
    ["unindexed lookup added", legacyKey, indexedLegacy],
    ["recurrence edit", legacyKey, { ...legacy, recurrence: ["RRULE:FREQ=DAILY"] }],
    ["new identity on legacy row", legacyKey, { ...legacy, taskId: "new-task" }],
    ["new recurrence link", legacyKey, { ...legacy, ...base, seriesId: "event-1" }],
    ["task rebind", "TASK#home#task-1", { ...base, eventId: "new-event" }],
    ["owner rebind", "TASKOWNER#task-1", { ...base, profile: "work" }],
    ["event rebind", "EVENT#home#event-1", { ...base, taskId: "new-task" }],
  ]) {
    await t.test(scenario, async t => {
      const version = { pk: versionKey, sk: "STATE", sourceUpdatedAt: base.updatedAt };
      const rows = new Map([[legacyKey, scenario.startsWith("indexed") ? indexedLegacy : legacy], [versionKey, version]]);
      t.mock.method(documentClient, "send", async command => {
        if (command instanceof GetCommand) {
          assert.equal(command.input.ConsistentRead, true);
          return { Item: rows.get(command.input.Key.pk) };
        }
        assert.ok(command instanceof TransactWriteCommand);
        const actions = command.input.TransactItems;
        assert.deepEqual(actions.filter(item => item.Delete).map(item => item.Delete.Key.pk), [legacyKey, versionKey]);
        for (const pk of ["TASK#home#task-1", "TASKOWNER#task-1", "EVENT#home#event-1"]) {
          assert.ok(actions.some(item => item.ConditionCheck?.Key.pk === pk));
        }
        if (changedKey) rows.set(changedKey, { ...replacement, pk: changedKey });
        const reasons = actions.map(item => {
          const action = item.Delete || item.ConditionCheck;
          const row = rows.get(action.Key.pk);
          const matches = action.ConditionExpression.split(" AND ").every(predicate => {
            const missing = predicate.match(/^attribute_not_exists\((.+)\)$/);
            if (missing) return !Object.hasOwn(row || {}, action.ExpressionAttributeNames?.[missing[1]] || missing[1]);
            const [name, value] = predicate.split(" = ");
            return isDeepStrictEqual(row?.[action.ExpressionAttributeNames[name]], action.ExpressionAttributeValues[value]);
          });
          return { Code: matches ? "None" : "ConditionalCheckFailed" };
        });
        if (reasons.some(({ Code }) => Code === "ConditionalCheckFailed")) {
          throw Object.assign(new Error("conditional race"), { name: "TransactionCanceledException", CancellationReasons: reasons });
        }
        for (const { Delete } of actions) if (Delete) rows.delete(Delete.Key.pk);
        return {};
      });
      const state = new StateRepository();
      const result = await state.purgeDeletedPairWithOutcome(scenario === "unchanged with matching series alias"
        ? { ...verifiedInput, seriesIds: ["task-1", "event-1"] } : verifiedInput);
      if (changedKey) {
        assert.deepEqual(result, { ok: false, deletedCount: 0, outcome: "transaction_conflict" });
        assert.deepEqual(rows.get(changedKey), { ...replacement, pk: changedKey });
        assert.equal(rows.get(versionKey), version);
      } else {
        assert.deepEqual(result, { ok: true, deletedCount: 2, outcome: "deleted" });
        assert.equal(rows.size, 0);
        assert.deepEqual(await state.purgeDeletedPairWithOutcome(verifiedInput),
          { ok: true, deletedCount: 0, outcome: "already_absent" });
      }
    });
  }
});

test("verified recurring deletion retires legacy master state and retries an interrupted exact cleanup",async t=>{
  const old=documentClient.send;
  const eventIds=["active-instance","calendar-master","task-instance"];
  const masterKey="RECURRENCE#home#calendar-master";
  const unrelatedKey="RECURRENCE#home#unrelated-series";
  const rows=new Map([
    [masterKey,{pk:masterKey,sk:"STATE",updatedAt:base.updatedAt,recurrence:["RRULE:FREQ=MONTHLY"]}],
    [unrelatedKey,{pk:unrelatedKey,sk:"STATE",updatedAt:base.updatedAt,recurrence:["RRULE:FREQ=YEARLY"]}],
    ["DELIVERY#obsolete-delete-1",{pk:"DELIVERY#obsolete-delete-1",sk:"FAILED",taskId:"task-1"}],
  ]);
  let transactions=0;
  documentClient.send=async command=>{
    if(command instanceof GetCommand)return {Item:rows.get(command.input.Key.pk)};
    if(command instanceof TransactWriteCommand){
      transactions++;
      if(transactions===1)throw Object.assign(new Error("interrupted before transaction commit"),{
        name:"TransactionCanceledException",CancellationReasons:command.input.TransactItems.map((_,index)=>({
          Code:index===0?"ConditionalCheckFailed":"None",
        })),
      });
      for(const item of command.input.TransactItems)if(item.Delete)rows.delete(item.Delete.Key.pk);
      return {};
    }
    throw new Error("unexpected DynamoDB command");
  };
  try {
    const state=new StateRepository();
    const input={profile:"home",taskId:"task-1",eventIds,seriesIds:["task-1","calendar-master"],
      verifiedLegacyRecurrenceEventIds:eventIds};
    assert.deepEqual(await state.purgeDeletedPairWithOutcome(input),
      {ok:false,deletedCount:0,outcome:"transaction_conflict"});
    assert.ok(rows.has(masterKey),"a failed transaction leaves the obsolete master row available for retry");
    assert.deepEqual(await state.purgeDeletedPairWithOutcome(input),
      {ok:true,deletedCount:1,outcome:"deleted"});
    assert.equal(rows.has(masterKey),false);
    assert.equal(rows.has(unrelatedKey),true,"unrelated recurrence history is preserved");
    assert.equal(rows.has("DELIVERY#obsolete-delete-1"),true,"individual quarantined delivery remains for explicit retirement");
    assert.equal(transactions,2);
  } finally {documentClient.send=old;}
});

test("verified cancelled-series cleanup retries one transient transaction lock across distinct deliveries", async t => {
  const old = documentClient.send;
  const masterKey = "RECURRENCE#home#cancelled-master";
  const row = { pk: masterKey, sk: "STATE", updatedAt: base.updatedAt,
    recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=TU"] };
  const rows = new Map([[masterKey, row]]);
  let transactions = 0;
  documentClient.send = async command => {
    if (command instanceof GetCommand) return { Item: rows.get(command.input.Key.pk) };
    if (command instanceof TransactWriteCommand) {
      transactions++;
      if (transactions === 1) throw Object.assign(new Error("transient transaction lock"), {
        name: "TransactionCanceledException",
        CancellationReasons: command.input.TransactItems.map(() => ({ Code: "TransactionConflict" })),
      });
      for (const { Delete } of command.input.TransactItems) if (Delete) rows.delete(Delete.Key.pk);
      return {};
    }
    throw new Error("unexpected DynamoDB command");
  };
  try {
    const state = new StateRepository();
    const input = { profile: "home", taskId: "cancelled-task", eventIds: ["cancelled-master"],
      seriesIds: ["cancelled-master"], verifiedLegacyRecurrenceEventId: "cancelled-master" };
    assert.deepEqual(await state.purgeDeletedPairWithOutcome(input),
      { ok: true, deletedCount: 1, outcome: "deleted" });
    assert.equal(rows.has(masterKey), false, "only the verified obsolete recurrence row is removed");
    assert.equal(transactions, 2, "one transient transaction lock is retried with fresh exact reads");
    assert.deepEqual(await state.purgeDeletedPairWithOutcome(input),
      { ok: true, deletedCount: 0, outcome: "already_absent" });
    assert.equal(transactions, 2, "a distinct repeated delivery is idempotent after the first cleanup");
  } finally { documentClient.send = old; }
});

test("verified deletion admits only the exact task's enriched event-keyed legacy recurrence row", async t => {
  const recurrenceKey = "RECURRENCE#home#event-1";
  const eventKeyedRow = { pk: recurrenceKey, sk: "STATE", profile: "home", taskId: "task-1",
    eventId: "event-1", seriesId: "task-1", masterEventId: "event-1", owner: "todoist",
    updatedAt: base.updatedAt, recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=TU"] };
  const input = { profile: "home", taskId: "task-1", eventIds: ["event-1"],
    seriesIds: ["task-1", "event-1"], verifiedLegacyRecurrenceEventId: "event-1" };
  for (const [scenario, row, expected] of [
    ["exact pair", eventKeyedRow, { ok: true, deletedCount: 1, outcome: "deleted" }],
    ["foreign active occurrence", { ...eventKeyedRow, activeInstanceId: "foreign-instance" },
      { ok: false, deletedCount: 0, outcome: "identity_conflict" }],
  ]) {
    await t.test(scenario, async t => {
      const rows = new Map([[recurrenceKey, row]]);
      let transactions = 0;
      t.mock.method(documentClient, "send", async command => {
        if (command instanceof GetCommand) return { Item: rows.get(command.input.Key.pk) };
        assert.ok(command instanceof TransactWriteCommand);
        transactions++;
        for (const { Delete } of command.input.TransactItems) if (Delete) rows.delete(Delete.Key.pk);
        return {};
      });
      assert.deepEqual(await new StateRepository().purgeDeletedPairWithOutcome(input), expected);
      if (scenario === "exact pair") {
        assert.equal(rows.has(recurrenceKey), false);
        assert.equal(transactions, 1);
      } else {
        assert.equal(rows.has(recurrenceKey), true, "a recurrence row outside the verified pair is retained");
        assert.equal(transactions, 0, "identity conflicts stop before the destructive transaction");
      }
    });
  }
});

test("legacy recurrence admission requires an exact verified event key and the historical row shape", async t => {
  for (const [scenario, row, input] of [
    ["no verification", legacy, { ...verifiedInput, verifiedLegacyRecurrenceEventId: undefined }],
    ["unverified alias", legacy, { ...verifiedInput, eventIds: ["event-2"] }],
    ["partial identity", { ...legacy, profile: "home" }, verifiedInput],
    ["explicit foreign task", { ...legacy, taskId: "new-task" }, verifiedInput],
    ["explicit foreign event", { ...legacy, ...base, eventId: "new-event", seriesId: "event-1" }, verifiedInput],
    ["wrong stored series", { ...legacy, ...base, seriesId: "series-2" }, verifiedInput],
    ["invalid payload", { ...legacy, recurrence: "RRULE:FREQ=WEEKLY" }, verifiedInput],
    ["partial lookupPk", { ...legacy, lookupPk: "PROFILE#home" }, verifiedInput],
    ["partial lookupSk", { ...legacy, lookupSk: "RECURRENCE#event-1" }, verifiedInput],
    ["foreign lookup profile", { ...indexedLegacy, lookupPk: "PROFILE#work" }, verifiedInput],
    ["foreign lookup event", { ...indexedLegacy, lookupSk: "RECURRENCE#other-event" }, verifiedInput],
    ["indexed ownership", { ...indexedLegacy, owner: "calendar" }, verifiedInput],
    ["unexpected attribute", { ...indexedLegacy, unknown: true }, verifiedInput],
  ]) {
    await t.test(scenario, async t => {
      t.mock.method(documentClient, "send", async command => {
        assert.ok(command instanceof GetCommand, "conflicting identities must stop before the transaction");
        return command.input.Key.pk === legacyKey ? { Item: row } : {};
      });
      assert.deepEqual(await new StateRepository().purgeDeletedPairWithOutcome({
        ...input, seriesIds: ["event-1", "series-2"],
      }), { ok: false, deletedCount: 0, outcome: "identity_conflict" });
    });
  }
});

test("a transaction validation failure is propagated as a DynamoDB error", async t => {
  const error = Object.assign(new Error("invalid transaction"), {
    name: "TransactionCanceledException",
    CancellationReasons: [{ Code: "ValidationError" }],
  });
  t.mock.method(documentClient, "send", async command => {
    if (command instanceof GetCommand) return command.input.Key.pk === legacyKey ? { Item: legacy } : {};
    throw error;
  });
  await assert.rejects(new StateRepository().purgeDeletedPairWithOutcome(verifiedInput), caught => caught === error);
});
