import assert from "node:assert/strict";
import test from "node:test";
import { StateRepository } from "../dist/repository.js";
import { documentClient } from "../dist/dynamodb-capacity.js";

process.env.STATE_TABLE_NAME ||= "test-state";

function transferFixture() {
  const previous={profile:"home",taskId:"old-task",eventId:"active",projectId:"todoist-project",recurrenceOwner:"calendar",
    seriesId:"birthday-series",masterEventId:"master",activeInstanceId:"active",updatedAt:"2026-10-22T12:00:00.000Z"};
  const expectedLink={profile:"home",owner:"calendar",seriesId:"birthday-series",taskId:"old-task",eventId:"active",
    masterEventId:"master",activeInstanceId:"active",updatedAt:"2026-10-22T12:00:01.000Z"};
  const mapping={profile:"home",taskId:"annual-task",eventId:"active",projectId:"todoist-project",recurrenceOwner:"calendar",
    seriesId:"birthday-series",masterEventId:"master",activeInstanceId:"active",updatedAt:"2026-10-23T12:00:00.000Z"};
  const link={...expectedLink,taskId:"annual-task",updatedAt:"2026-10-23T12:00:01.000Z"};
  return {previous,expectedLink,mapping,link};
}

test("exact one-off mapping deletion conditions all three indexes on the previewed version",async t=>{
  const mapping={profile:"home",taskId:"duplicate-task",eventId:"duplicate-event",updatedAt:"2026-10-24T12:00:00.000Z"};
  let transaction;
  t.mock.method(documentClient,"send",async command=>{transaction=command.input.TransactItems;return {};});
  assert.equal(await new StateRepository().deleteMappingIfUnchanged(mapping),true);
  assert.equal(transaction.length,4);
  assert.ok(transaction.some(item=>item.ConditionCheck?.Key.pk==="MAPPING_RETIREMENT#duplicate-task"),
    "one-off cleanup honors the active retirement reservation");
  assert.deepEqual(transaction.filter(item=>item.Delete).map(item=>item.Delete.Key.pk).sort(),[
    "EVENT#home#duplicate-event","TASK#home#duplicate-task","TASKOWNER#duplicate-task",
  ]);
  for(const item of transaction.filter(item=>item.Delete)) {
    const deletion=item.Delete;
    assert.match(deletion.ConditionExpression,/updatedAt = :updated/);
    assert.match(deletion.ConditionExpression,/attribute_not_exists\(seriesId\)/);
  }
});

test("exact one-off mapping cleanup refuses a partial index set rather than erasing newer ownership",async t=>{
  const mapping={profile:"home",taskId:"duplicate-task",eventId:"duplicate-event",updatedAt:"2026-10-24T12:00:00.000Z"};
  t.mock.method(documentClient,"send",async command=>{
    if(command.input.TransactItems) throw Object.assign(new Error("stale mapping"),{name:"TransactionCanceledException"});
    return command.input.Key.pk==="EVENT#home#duplicate-event"?{Item:{pk:"EVENT#home#duplicate-event",taskId:"other-task"}}:{};
  });
  assert.equal(await new StateRepository().deleteMappingIfUnchanged(mapping),false);
});

test("completed projection transaction annotates the actual DynamoDB failure",async t=>{
  const error=Object.assign(new Error("not authorized"),{name:"AccessDeniedException"});
  t.mock.method(documentClient,"send",async command=>{
    if(command.constructor.name==="GetCommand")return {};
    throw error;
  });
  await assert.rejects(()=>new StateRepository().putCompletedCalendarProjection({
    profile:"home",taskId:"task-510",eventId:"event-510",completedAt:new Date(Date.now()-60_000).toISOString(),
  }),caught=>caught===error);
  assert.equal(error.providerAction,"dynamodb:TransactWriteItems");
  assert.equal(error.providerSubAction,"dynamodb:ConditionCheckItem");
});
