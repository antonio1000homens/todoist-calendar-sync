import test from "node:test";
import assert from "node:assert/strict";
import { GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { documentClient } from "../dist/dynamodb-capacity.js";
import { StateRepository } from "../dist/repository.js";

const state=new StateRepository();
const mapping={profile:"antonio",taskId:"one-off",eventId:"occurrence",projectId:"project",
  projectCommentId:"comment-v3",mappingRevision:3,updatedAt:"2026-10-01T10:00:00Z",
  recurrenceId:"master",seriesId:"ical",masterEventId:"master",originalStart:"2026-10-01T09:00:00Z",
  recurrenceOwner:"calendar",calendarId:"calendar"};
const completedAt=new Date(Date.now()-8*24*60*60_000).toISOString();
const token="occurrence-reservation";
const row=(updatedAt,extra={})=>({profile:mapping.profile,taskId:mapping.taskId,eventId:mapping.eventId,
  projectId:mapping.projectId,updatedAt,...extra});

test("occurrence retirement CAS-deletes only captured task mapping rows and retains durable completion markers",async t=>{
  const rows=[row("2026-10-01T10:01:00Z",{recurrenceId:"master",seriesId:"ical",masterEventId:"master",originalStart:mapping.originalStart}),
    row("2026-10-01T10:02:00Z",{recurrenceId:"master"}),row("2026-10-01T10:03:00Z")];
  const persistedSnapshot=JSON.stringify({eventUpdatedAt:rows[0].updatedAt,taskUpdatedAt:rows[1].updatedAt,
    ownerUpdatedAt:rows[2].updatedAt,completedRows:rows,recurrenceRow:null});
  let transaction;
  const reads=[];
  t.mock.method(documentClient,"send",async command=>{
    if(command instanceof GetCommand){
      reads.push(command.input.Key);
      if(command.input.Key.pk===`MAPPING_RETIREMENT#${mapping.taskId}`)return {Item:{token,profile:mapping.profile,
        taskId:mapping.taskId,eventId:mapping.eventId,projectId:mapping.projectId,projectCommentId:mapping.projectCommentId,
        mappingRevision:mapping.mappingRevision,kind:"occurrence",persistedSnapshot}};
      if(command.input.Key.pk.startsWith("COMPLETED_EVENT#"))return {Item:{profile:mapping.profile,taskId:mapping.taskId,
        eventId:mapping.eventId,completedAt,recurrenceOwner:"calendar",seriesId:"ical",masterEventId:"master",
        originalStart:mapping.originalStart}};
      if(command.input.Key.pk.startsWith("COMPLETED_TASK#"))return {Item:{profile:mapping.profile,taskId:mapping.taskId,
        eventId:mapping.eventId,completedAt,recurrenceOwner:"calendar",seriesId:"ical",masterEventId:"master",
        originalStart:mapping.originalStart}};
      return {};
    }
    if(command instanceof TransactWriteCommand){transaction=command.input.TransactItems;return {};}
    throw new Error("Unexpected command "+command.constructor.name);
  });
  assert.equal(await state.retireVerifiedCompletedOccurrenceMapping(mapping,completedAt,token),true);
  const deletes=transaction.filter(item=>item.Delete);
  assert.equal(deletes.filter(item=>item.Delete.Key.sk==="MAP").length,3);
  assert.ok(deletes.every(item=>!item.Delete.Key.pk.startsWith("COMPLETED_")));
  assert.equal(transaction.filter(item=>item.ConditionCheck?.Key.pk.startsWith("COMPLETED_")).length,2);
  assert.ok(transaction.some(item=>item.Delete?.Key.pk===`MAPPING_RETIREMENT#${mapping.taskId}`));
  assert.equal(reads.some(key=>key.pk.startsWith("BASELINE#")),false,
    "historical occurrence retirement does not consult legacy reconciliation baselines");
  assert.equal(deletes.some(item=>item.Delete.Key.pk.startsWith("BASELINE#")),false,
    "historical baseline remains for the reviewed inventory/cutover");
  assert.ok(deletes.filter(item=>item.Delete.Key.sk==="MAP")
    .every(item=>/updatedAt = :updated/.test(item.Delete.ConditionExpression)));
});

test("finite-series terminal retirement needs no durable completion marker and CAS-deletes exact legacy recurrence state",async t=>{
  const rows=[row("2026-10-01T10:01:00Z",{recurrenceId:"master",seriesId:"ical",masterEventId:"master",originalStart:mapping.originalStart}),
    row("2026-10-01T10:02:00Z",{recurrenceId:"master"}),row("2026-10-01T10:03:00Z")];
  const recurrenceRow={profile:mapping.profile,owner:"calendar",seriesId:mapping.seriesId,taskId:mapping.taskId,
    eventId:mapping.eventId,masterEventId:mapping.masterEventId,activeInstanceId:mapping.eventId,
    originalStart:mapping.originalStart,updatedAt:"2026-10-01T10:04:00Z"};
  const persistedSnapshot=JSON.stringify({eventUpdatedAt:rows[0].updatedAt,taskUpdatedAt:rows[1].updatedAt,
    ownerUpdatedAt:rows[2].updatedAt,completedRows:rows,recurrenceRow});
  let transaction;
  t.mock.method(documentClient,"send",async command=>{
    if(command instanceof GetCommand){
      if(command.input.Key.pk===`MAPPING_RETIREMENT#${mapping.taskId}`)return {Item:{token,profile:mapping.profile,
        taskId:mapping.taskId,eventId:mapping.eventId,projectId:mapping.projectId,projectCommentId:mapping.projectCommentId,
        mappingRevision:mapping.mappingRevision,kind:"occurrence",persistedSnapshot}};
      if(command.input.Key.pk===`RECURRENCE#${mapping.profile}#${mapping.seriesId}`)return {Item:recurrenceRow};
      return {};
    }
    if(command instanceof TransactWriteCommand){transaction=command.input.TransactItems;return {};}
    throw new Error("Unexpected command "+command.constructor.name);
  });
  assert.equal(await state.retireVerifiedCompletedOccurrenceMapping(mapping,completedAt,token,true),true);
  assert.equal(transaction.filter(item=>item.Delete?.Key.sk==="MAP").length,3);
  assert.ok(transaction.some(item=>item.Delete?.Key.pk===`RECURRENCE#${mapping.profile}#${mapping.seriesId}`));
  assert.equal(transaction.filter(item=>item.Delete?.Key.pk.startsWith("COMPLETED_")).length,0,
    "missing markers remain missing; terminal proof is supplied by the live provider verification");
  assert.equal(transaction.filter(item=>item.ConditionCheck?.Key.pk.startsWith("COMPLETED_")
    && item.ConditionCheck.ConditionExpression==="attribute_not_exists(pk)").length,2);
});

test("reopened or conflicting occurrence completion proof prevents retirement",async t=>{
  const persistedSnapshot=JSON.stringify({eventUpdatedAt:"v1",taskUpdatedAt:"v2",ownerUpdatedAt:"v3",
    completedRows:[row("v1"),row("v2"),row("v3")],recurrenceRow:null});
  let writes=0;
  t.mock.method(documentClient,"send",async command=>{
    if(command instanceof GetCommand){
      if(command.input.Key.pk===`MAPPING_RETIREMENT#${mapping.taskId}`)return {Item:{token,profile:mapping.profile,
        taskId:mapping.taskId,eventId:mapping.eventId,projectId:mapping.projectId,projectCommentId:mapping.projectCommentId,
        mappingRevision:mapping.mappingRevision,kind:"occurrence",persistedSnapshot}};
      if(command.input.Key.pk.startsWith("COMPLETED_EVENT#"))return {Item:{profile:mapping.profile,taskId:mapping.taskId,
        eventId:mapping.eventId,completedAt,reopenedAt:"2026-12-01T00:00:00Z",seriesId:"ical",
        masterEventId:"master",originalStart:mapping.originalStart}};
      return {};
    }
    if(command instanceof TransactWriteCommand){writes++;return {};}
    throw new Error("Unexpected command "+command.constructor.name);
  });
  assert.equal(await state.retireVerifiedCompletedOccurrenceMapping(mapping,completedAt,token),false);
  assert.equal(writes,0);
});

test("a concurrent occurrence reopen marks durable evidence with an exact conditional update",async t=>{
  let transaction;
  t.mock.method(documentClient,"send",async command=>{
    if(command instanceof GetCommand)return command.input.Key.pk.startsWith("COMPLETED_EVENT#")
      ?{Item:{profile:mapping.profile,taskId:mapping.taskId,eventId:mapping.eventId,completedAt,
        recurrenceOwner:"calendar",seriesId:"ical",masterEventId:"master",originalStart:mapping.originalStart}}:{};
    if(command instanceof TransactWriteCommand){transaction=command.input.TransactItems;return {};}
    throw new Error("Unexpected command "+command.constructor.name);
  });
  await state.invalidateReopenedOccurrenceCompletion(mapping.profile,mapping.taskId,mapping.eventId,
    "ical","master",mapping.originalStart,"2026-12-01T12:00:00Z");
  assert.equal(transaction.length,1,"the missing peer remains absent and is not recreated");
  assert.match(transaction[0].Update.ConditionExpression,/attribute_not_exists\(reopenedAt\)/);
  assert.equal(transaction[0].Update.UpdateExpression,"SET reopenedAt = :reopened");
});

test("reservation recognizes the four reported legacy row and marker shapes",async t=>{
  const scenarios=[
    {name:"three recurrence-index rows",rows:true,markers:[true,true]},
    {name:"no legacy mapping rows",rows:false,markers:[true,false]},
    {name:"one legacy index row is missing",rows:[true,false,true],markers:[true,true]},
    {name:"three recurrence rows without retained markers",rows:true,markers:[true,true]},
    {name:"three recurrence rows and both marker rows",rows:true,markers:[true,true]},
  ];
  for(const scenario of scenarios){
    let transaction;
    t.mock.method(documentClient,"send",async command=>{
      if(command instanceof GetCommand){
        const {pk,sk}=command.input.Key;
        if(pk.startsWith("EVENT#")||pk.startsWith("TASK#")||pk.startsWith("TASKOWNER#")){
          const index=pk.startsWith("EVENT#")?0:pk.startsWith("TASKOWNER#")?2:1;
          if(!scenario.rows||Array.isArray(scenario.rows)&&!scenario.rows[index])return {};
          return {Item:row(`2026-10-01T10:0${index}:00Z`,index===0?{recurrenceId:"master",seriesId:"ical",
            masterEventId:"master",originalStart:mapping.originalStart}: {})};
        }
        if(pk.startsWith("COMPLETED_")){
          const index=pk.startsWith("COMPLETED_EVENT#")?0:1;
          if(!scenario.markers[index])return {};
          return {Item:{profile:mapping.profile,taskId:mapping.taskId,eventId:mapping.eventId,completedAt,
            recurrenceOwner:"calendar",seriesId:"ical",masterEventId:"master",originalStart:mapping.originalStart}};
        }
        return {};
      }
      if(command instanceof TransactWriteCommand){transaction=command.input.TransactItems;return {};}
      throw new Error("Unexpected command "+command.constructor.name);
    });
    const reservation=await state.beginMappingRetirement(mapping,{kind:"occurrence",completedAt});
    assert.equal(typeof reservation,"string",scenario.name);
    assert.ok(transaction.some(item=>item.Put?.Item.kind==="occurrence"),scenario.name);
    assert.ok(transaction.some(item=>item.ConditionCheck?.Key.pk===`RECURRENCE#${mapping.profile}#${mapping.seriesId}`),scenario.name);
    assert.equal(transaction.some(item=>item.Delete?.Key.pk.startsWith("COMPLETED_")),false,scenario.name);
    t.mock.restoreAll();
  }
});

test("reservation recognizes only the exact stale recurrence link for the retired historical occurrence",async t=>{
  const recurrenceRow={profile:mapping.profile,owner:"calendar",seriesId:mapping.seriesId,taskId:mapping.taskId,
    eventId:mapping.eventId,masterEventId:mapping.masterEventId,activeInstanceId:mapping.eventId,
    originalStart:mapping.originalStart,updatedAt:"2026-11-06T20:17:01.157Z"};
  let transaction;
  t.mock.method(documentClient,"send",async command=>{
    if(command instanceof GetCommand){
      const {pk}=command.input.Key;
      if(pk.startsWith("EVENT#")||pk.startsWith("TASK#")||pk.startsWith("TASKOWNER#"))
        return {Item:row("2026-10-01T10:00:00Z",{recurrenceId:"master"})};
      if(pk===`RECURRENCE#${mapping.profile}#${mapping.seriesId}`)return {Item:recurrenceRow};
      if(pk.startsWith("COMPLETED_"))return {Item:{profile:mapping.profile,taskId:mapping.taskId,eventId:mapping.eventId,
        completedAt,recurrenceOwner:"calendar",seriesId:mapping.seriesId,masterEventId:mapping.masterEventId,
        originalStart:mapping.originalStart}};
      return {};
    }
    if(command instanceof TransactWriteCommand){transaction=command.input.TransactItems;return {};}
    throw new Error("Unexpected command "+command.constructor.name);
  });
  const reservation=await state.beginMappingRetirement(mapping,{kind:"occurrence",completedAt});
  assert.equal(typeof reservation,"string");
  assert.ok(transaction.some(item=>item.ConditionCheck?.Key.pk===`RECURRENCE#${mapping.profile}#${mapping.seriesId}`));
  documentClient.send.mock.restore();

  t.mock.method(documentClient,"send",async command=>{
    if(command instanceof GetCommand){
      const {pk}=command.input.Key;
      if(pk===`MAPPING_RETIREMENT#${mapping.taskId}`)return {Item:{token,profile:mapping.profile,taskId:mapping.taskId,
        eventId:mapping.eventId,projectId:mapping.projectId,projectCommentId:mapping.projectCommentId,
        mappingRevision:mapping.mappingRevision,kind:"occurrence",persistedSnapshot:JSON.stringify({
          eventUpdatedAt:"2026-10-01T10:01:00Z",taskUpdatedAt:"2026-10-01T10:02:00Z",ownerUpdatedAt:"2026-10-01T10:03:00Z",
          completedRows:[row("2026-10-01T10:01:00Z",{recurrenceId:"master"}),row("2026-10-01T10:02:00Z"),row("2026-10-01T10:03:00Z")],
          recurrenceRow})}};
      if(pk.startsWith("COMPLETED_"))return {Item:{profile:mapping.profile,taskId:mapping.taskId,eventId:mapping.eventId,
        completedAt,recurrenceOwner:"calendar",seriesId:mapping.seriesId,masterEventId:mapping.masterEventId,
        originalStart:mapping.originalStart}};
      return {};
    }
    if(command instanceof TransactWriteCommand){transaction=command.input.TransactItems;return {};}
    throw new Error("Unexpected command "+command.constructor.name);
  });
  assert.equal(await state.retireVerifiedCompletedOccurrenceMapping(mapping,completedAt,token),true);
  const cleanup=transaction.find(item=>item.Delete?.Key.pk===`RECURRENCE#${mapping.profile}#${mapping.seriesId}`);
  assert.ok(cleanup,"the stale legacy occurrence link is removed atomically with its exact MAP rows");
  assert.equal(cleanup.Delete.ExpressionAttributeValues[":rec3"],mapping.taskId);
  assert.equal(cleanup.Delete.ExpressionAttributeValues[":rec4"],mapping.eventId);
  assert.equal(transaction.some(item=>item.Delete?.Key.pk.includes("MASTER")),false);
});

test("reservation rejects a recurrence link that only partially claims the historical occurrence",async t=>{
  const recurrenceRow={profile:mapping.profile,owner:"calendar",seriesId:mapping.seriesId,taskId:mapping.taskId,
    eventId:mapping.eventId,masterEventId:mapping.masterEventId,activeInstanceId:"different-active-occurrence",
    originalStart:mapping.originalStart,updatedAt:"2026-11-06T20:17:01.157Z"};
  t.mock.method(documentClient,"send",async command=>{
    if(command instanceof GetCommand){const {pk}=command.input.Key;
      if(pk.startsWith("EVENT#")||pk.startsWith("TASK#")||pk.startsWith("TASKOWNER#"))
        return {Item:row("2026-10-01T10:00:00Z",{recurrenceId:"master"})};
      if(pk===`RECURRENCE#${mapping.profile}#${mapping.seriesId}`)return {Item:recurrenceRow};
      return {};}
    if(command instanceof TransactWriteCommand)throw new Error("An unverified recurrence link must not reserve retirement");
    throw new Error("Unexpected command "+command.constructor.name);
  });
  assert.equal(await state.beginMappingRetirement(mapping,{kind:"occurrence",completedAt}),undefined);
});
