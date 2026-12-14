import assert from "node:assert/strict";
import test from "node:test";
import {GetCommand,QueryCommand,ScanCommand,TransactWriteCommand} from "@aws-sdk/lib-dynamodb";
import {ReviewStore} from "../dist/review-store.js";

const caseId="home-receipt-batching";
const expected={profile:"home",taskIds:["task-dead"],eventIds:["event-dead"]};
const rootPk="REVIEW_CASE#"+caseId;
const receipt=(i,profile="home")=>({
  pk:"DELIVERY#test-"+i,sk:"COMPLETED",profile,kind:"calendar",
  completedAt:"2026-10-25T00:00:00Z",expiresAt:2000000000,
  identityRefs:{taskIds:["task-dead","task-live"],eventIds:["event-dead","event-live"],
    seriesIds:["event-dead","series-live"],extra:"keep"},
});
function fixture(count=121,manual,caseOverrides={}){
  let current={id:caseId,profile:"home",status:"open",title:"Conflict",reason:"todoist_unmapped_conflict",
    taskId:"task-dead",eventId:"event-dead",createdAt:"2026-10-25T00:00:00Z",updatedAt:"2026-10-25T00:01:00Z",
    ...caseOverrides};
  const rows=Array.from({length:count},(_,i)=>receipt(i));
  let race=false,scans=0;
  const transactions=[];
  const store=new ReviewStore({send:async command=>{
    if(command instanceof GetCommand)return {Item:command.input.Key.pk===rootPk?structuredClone(current):
      command.input.Key.pk==="MANUAL#"+caseId?structuredClone(manual):undefined};
    if(command instanceof QueryCommand)return {Items:[]};
    if(command instanceof ScanCommand){
      scans++;
      const start=command.input.ExclusiveStartKey?.offset||0,end=start+40;
      return {Items:structuredClone(rows.slice(start,end)),...(end<rows.length?{LastEvaluatedKey:{offset:end}}:{})};
    }
    if(command instanceof TransactWriteCommand){
      const ops=command.input.TransactItems;transactions.push(ops);
      assert.ok(ops.length<=100);
      const keys=ops.map(op=>op.Update?.Key||op.Delete?.Key||op.ConditionCheck?.Key);
      assert.equal(new Set(keys.map(k=>k.pk+"|"+k.sk)).size,keys.length);
      if(race)throw Object.assign(Error("claim changed"),{name:"TransactionCanceledException"});
      for(const op of ops){
        const u=op.Update;if(!u)continue;
        const v=u.ExpressionAttributeValues;
        if(u.Key.pk===rootPk){
          if(u.UpdateExpression.startsWith("SET receiptCleanupFingerprint"))current.receiptCleanupFingerprint=v[":fingerprint"];
          else {current.status="resolved";delete current.receiptCleanupFingerprint;}
        }else if(u.Key.pk.startsWith("DELIVERY#")){
          const row=rows.find(r=>r.pk===u.Key.pk);
          assert.deepEqual(v[":observedRefs"],row.identityRefs);
          assert.match(u.ConditionExpression,/#refs = :observedRefs/);
          row.identityRefs.taskIds=v[":newTasks"];
          row.identityRefs.eventIds=v[":newEvents"];
          if(v[":newSeries"])row.identityRefs.seriesIds=v[":newSeries"];
        }
      }
      return {};
    }
    throw Error("Unexpected command "+command.constructor.name);
  }});
  return {store,rows,transactions,get current(){return current;},get scans(){return scans;},race(value){race=value;}};
}

test("#629 more than 100 receipts resume with full scans, conditional batches and atomic final retirement",async()=>{
  const f=fixture();
  let done=false,attempts=0;
  while(!done&&attempts++<8){
    const before=f.scans;
    done=await f.store.resolveVerifiedDeletedCase(caseId,expected);
    assert.ok(f.scans-before>=4,"fresh complete paginated receipt inventory each attempt");
    if(!done){
      assert.equal(f.current.status,"open");
      assert.match(f.current.receiptCleanupFingerprint,/^[a-f0-9]{64}$/);
      assert.equal(f.store.lastVerifiedDeletionBlocker,"delivery_receipt_cleanup_in_progress");
      const ops=f.transactions.at(-1);
      assert.ok(ops.some(x=>x.ConditionCheck?.Key.pk==="SYNC_CONTROL#home:todoist:task-dead"));
      assert.ok(ops.some(x=>x.ConditionCheck?.Key.pk==="TASKOWNER#task-dead"));
      assert.ok(ops.every(x=>!x.Delete),"partial progress must not retire any other state");
      assert.ok(ops.filter(x=>x.Update?.Key.pk.startsWith("DELIVERY#")).length<=50);
    }
  }
  assert.equal(done,true);
  assert.ok(attempts>1);
  assert.equal(f.current.status,"resolved");
  assert.equal(f.current.receiptCleanupFingerprint,undefined);
  for(const row of f.rows){
    assert.deepEqual(row.identityRefs,{taskIds:["task-live"],eventIds:["event-live"],seriesIds:["series-live"],extra:"keep"});
    assert.equal(row.expiresAt,2000000000);
    assert.equal(row.completedAt,"2026-10-25T00:00:00Z");
  }
});

test("#629 a failed conditional batch changes neither receipt nor case and resumes with fresh evidence",async()=>{
  const f=fixture();
  f.race(true);
  assert.equal(await f.store.resolveVerifiedDeletedCase(caseId,expected),false);
  assert.match(f.store.lastVerifiedDeletionBlocker,/_retry_required$/);
  assert.equal(f.current.receiptCleanupFingerprint,undefined);
  assert.ok(f.rows.every(r=>r.identityRefs.taskIds.includes("task-dead")));
  f.race(false);
  assert.equal(await f.store.resolveVerifiedDeletedCase(caseId,expected),false);
  const fingerprint=f.current.receiptCleanupFingerprint;
  const remaining=f.rows.filter(r=>r.identityRefs.taskIds.includes("task-dead")).length;
  f.race(true);
  assert.equal(await f.store.resolveVerifiedDeletedCase(caseId,expected),false);
  assert.equal(f.current.receiptCleanupFingerprint,fingerprint);
  assert.equal(f.rows.filter(r=>r.identityRefs.taskIds.includes("task-dead")).length,remaining);
  f.race(false);
  for(let i=0;i<8&&f.current.status!=="resolved";i++)await f.store.resolveVerifiedDeletedCase(caseId,expected);
  assert.equal(f.current.status,"resolved");
});

test("dismissed receipt batches retain the empty-operationId guard value",async()=>{
  const f=fixture(121,undefined,{status:"dismissed",operationId:""});
  assert.equal(await f.store.resolveVerifiedDeletedCase(caseId,expected),false);
  const root=f.transactions[0].find(op=>op.Update?.Key.pk===rootPk)?.Update;
  assert.ok(root);
  assert.match(root.ConditionExpression,/\(attribute_not_exists\(operationId\) OR operationId = :empty\)/);
  assert.equal(root.ExpressionAttributeValues[":empty"],"");
});

test("#629 a competing foreign receipt beyond the batch capacity prevents every write",async()=>{
  const f=fixture();
  f.rows.push(receipt("foreign","work"));
  assert.equal(await f.store.resolveVerifiedDeletedCase(caseId,expected),false);
  assert.equal(f.store.lastVerifiedDeletionBlocker,"cross_profile_delivery_receipt_identity_reference");
  assert.equal(f.transactions.length,0);
});

test("#629 changed case identity and newly arrived receipt claims are rechecked on resume",async()=>{
  const f=fixture();
  assert.equal(await f.store.resolveVerifiedDeletedCase(caseId,expected),false);
  const count=f.transactions.length;
  assert.equal(await f.store.resolveVerifiedDeletedCase(caseId,{...expected,eventIds:["event-dead","event-other"]}),false);
  assert.equal(f.store.lastVerifiedDeletionBlocker,"receipt_cleanup_identity_changed");
  assert.equal(f.transactions.length,count);
  f.rows.push(receipt("new"));
  for(let i=0;i<8&&f.current.status!=="resolved";i++)await f.store.resolveVerifiedDeletedCase(caseId,expected);
  assert.equal(f.current.status,"resolved");
  assert.ok(f.rows.every(r=>!r.identityRefs.eventIds.includes("event-dead")));
});


test("#629 partial receipt transaction does not pass unused manual update aliases to DynamoDB",async()=>{
  const f=fixture(121,{status:"pending",profile:"home",decisionId:caseId,createdAt:"2026-10-25T00:00:00Z"});
  assert.equal(await f.store.resolveVerifiedDeletedCase(caseId,expected),false);
  const guard=f.transactions.at(-1).find(x=>x.ConditionCheck?.Key.pk==="MANUAL#"+caseId)?.ConditionCheck;
  assert.ok(guard);
  assert.deepEqual(Object.keys(guard.ExpressionAttributeValues).sort(),[":createdAt",":id",":old",":profile"]);
  assert.deepEqual(guard.ExpressionAttributeNames,{"#status":"status"});
  for(const op of f.transactions.at(-1)){
    const check=op.ConditionCheck;if(!check)continue;
    const tokens=new Set(check.ConditionExpression.match(/[#:]\w+/g)||[]);
    for(const k of Object.keys(check.ExpressionAttributeNames||{}))assert.ok(tokens.has(k),k);
    for(const k of Object.keys(check.ExpressionAttributeValues||{}))assert.ok(tokens.has(k),k);
  }
});
