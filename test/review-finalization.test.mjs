import assert from "node:assert/strict";
import test from "node:test";
import { ReviewStore, SyncControls } from "../dist/review-store.js";
import { documentClient } from "../dist/dynamodb-capacity.js";

process.env.STATE_TABLE_NAME ||= "test-state";
const operation = () => ({ id:"repair",status:"running",steps:{},preview:{intent:{caseId:"case",profile:"home",action:"create"}} });
const releases = () => [
  {ref:{profile:"home",side:"calendar",id:"missing"}},
  {ref:{profile:"home",side:"todoist",id:"task"},providerUpdatedAt:"2026-10-21T15:00:00Z"},
];

test("successful repair result, case resolution, and every barrier release share one transaction", async t => {
  const store = new ReviewStore(), commands=[];
  store.getCase = async () => ({id:"case",createdAt:"2026-10-21T12:00:00Z",decision:{decisionId:"decision",status:"pending",resolution:undefined}});
  t.mock.method(documentClient,"send",async command => { commands.push(command); return {}; });
  const result = await store.finalizeOperation(operation(),releases());
  assert.equal(result.status,"succeeded"); assert.equal(result.notificationPending,true);
  assert.equal(commands.length,1); assert.equal(commands[0].constructor.name,"TransactWriteCommand");
  const items = commands[0].input.TransactItems;
  assert.equal(items.length,4);
  assert.deepEqual(items.slice(0,2).map(item=>item.Update.Key.pk),["SYNC_CONTROL#home:calendar:missing","SYNC_CONTROL#home:todoist:task"]);
  assert.ok(items.slice(0,2).every(item=>item.Update.ConditionExpression === "activeRepair = :id"));
  assert.equal(items[0].Update.ExpressionAttributeValues[":now"],items[1].Update.ExpressionAttributeValues[":now"]);
  assert.equal(items[1].Update.UpdateExpression,"SET fencedAt = :now, providerUpdatedAt = :version REMOVE activeRepair");
  assert.equal(items[1].Update.ExpressionAttributeValues[":false"],undefined);
  assert.equal(items[2].Put.Item.status,"succeeded");
  assert.equal(items[2].Put.Item.lookupSk,"REPAIR#NOTIFY#repair");
  assert.equal(items[3].Update.ExpressionAttributeValues[":status"],"resolved");
  assert.equal(items[3].Update.ConditionExpression,"#status = :repairing AND operationId = :id");
  assert.equal(items[3].Update.ExpressionAttributeValues[":repairing"],"repairing");
  assert.equal(items[3].Update.ExpressionAttributeValues[":decision"].status,"resolved");
  assert.equal(items[3].Update.ExpressionAttributeValues[":decision"].decisionId,"decision");
  assert.equal(items[3].Update.ExpressionAttributeValues[":decision"].resolution,"Resolved and verified in the review page");
  assert.equal(items[3].Update.ExpressionAttributeValues[":decision"].resolvedAt,items[3].Update.ExpressionAttributeValues[":now"]);
});

test("excluded repair finalization also closes the embedded pending decision snapshot", async t => {
  const commands=[];
  const store=new ReviewStore();
  store.getCase=async()=>({id:"case",profile:"home",status:"repairing",createdAt:"2026-10-21T12:00:00Z",
    decision:{decisionId:"decision",status:"pending",createdAt:"2026-10-20T12:00:00Z"}});
  t.mock.method(documentClient,"send",async command=>{commands.push(command);return {};});
  await store.finalizeOperation({...operation(),preview:{...operation().preview,intent:{caseId:"case",profile:"home",action:"exclude"}}},[]);
  const caseUpdate=commands[0].input.TransactItems.at(-1).Update;
  assert.equal(caseUpdate.ExpressionAttributeValues[":status"],"excluded");
  assert.equal(caseUpdate.ExpressionAttributeValues[":decision"].status,"resolved");
});

test("unchanged entity finalization releases its barrier without rewriting control state", async t => {
  const store = new ReviewStore(), commands=[];
  store.getCase = async () => ({id:"case",createdAt:"2026-10-21T12:00:00Z"});
  t.mock.method(documentClient,"send",async command => { commands.push(command); return {}; });
  await store.finalizeOperation(operation(),[{ref:{profile:"home",side:"calendar",id:"unchanged"},preserveControlState:true}]);
  const update=commands[0].input.TransactItems[0].Update;
  assert.equal(update.UpdateExpression,"REMOVE activeRepair");
  assert.equal(update.ConditionExpression,"activeRepair = :id");
  assert.deepEqual(update.ExpressionAttributeValues,{":id":"repair"});
});

test("operation save sends only values referenced by the selected terminal condition", async t => {
  const store = new ReviewStore(), commands=[];
  t.mock.method(documentClient,"send",async command => { commands.push(command); return {}; });
  const base = operation();
  const cases = [
    [{...base,status:"succeeded"}, [":succeeded"]],
    [{...base,status:"failed",abandoned:true}, [":failed",":yes"]],
    [{...base,status:"running"}, [":succeeded"]],
  ];
  for (const [value, expected] of cases) {
    await store.saveOperation(value);
    const input = commands.at(-1).input;
    assert.deepEqual(Object.keys(input.ExpressionAttributeValues).sort(), expected.sort());
  }
});

test("transaction failure performs no separate release or terminal-result write",async t=>{
  const store = new ReviewStore(),commands=[];
  store.getCase=async()=>({id:"case",createdAt:"2026-10-21"});
  store.getOperation=async()=>operation();
  t.mock.method(documentClient,"send",async command=>{commands.push(command);throw new Error("Transaction cancelled");});
  await assert.rejects(store.finalizeOperation(operation(),releases()),/Transaction cancelled/);
  assert.deepEqual(commands.map(command=>command.constructor.name),["TransactWriteCommand"]);
});

test("a lost finalization response returns the durably committed success",async t=>{
  const store=new ReviewStore(); let committed;
  store.getCase=async()=>({id:"case",createdAt:"2026-10-21"});
  store.getOperation=async()=>committed;
  t.mock.method(documentClient,"send",async command=>{
    committed=command.input.TransactItems.find(item=>item.Put)?.Put.Item;
    throw new Error("Response lost after commit");
  });
  const result=await store.finalizeOperation(operation(),releases());
  assert.equal(result.status,"succeeded"); assert.equal(result.notificationPending,true);
});

test("saving stale failure state cannot overwrite an atomically completed repair",async t=>{
  const commands=[];
  t.mock.method(documentClient,"send",async command=>{commands.push(command.input);return {};});
  await new ReviewStore().saveOperation({...operation(),status:"needs_review"});
  assert.match(commands[0].ConditionExpression,/#status <> :succeeded/);
  assert.equal(commands[0].Item.status,"needs_review");
  assert.equal(commands[0].ExpressionAttributeValues[":succeeded"],"succeeded");
});

test("stale retry cannot erase the abandoned marker after an atomic failed-before-write release",async t=>{
  const commands=[];
  t.mock.method(documentClient,"send",async command=>{commands.push(command.input);return {};});
  const store=new ReviewStore();
  await store.saveOperation({...operation(),status:"queued"});
  assert.match(commands[0].ConditionExpression,/attribute_not_exists\(abandoned\)/);
  await store.saveOperation({...operation(),status:"failed",abandoned:true});
  assert.match(commands[1].ConditionExpression,/abandoned = :yes/);
  assert.match(commands[1].ConditionExpression,/#status = :failed/);
});

test("expired repair writer with partial write evidence releases its lease for fresh reconciliation",async t=>{
  let controlReads=0;
  const commands=[];
  t.mock.method(ReviewStore.prototype,"get",async pk=>{
    if(!pk.startsWith("SYNC_CONTROL#")) return undefined;
    controlReads+=1;
    return controlReads===1?{activeRepair:"expired-repair"}:undefined;
  });
  t.mock.method(ReviewStore.prototype,"getOperation",async()=>({id:"expired-repair",status:"running",
    updatedAt:new Date(Date.now()-17*60_000).toISOString(),writeStarted:true,outcomes:{provider:{status:"done"}}}));
  t.mock.method(documentClient,"send",async command=>{commands.push(command);return {};});

  const blocked=await new SyncControls().blockedForReconciliation("home",{taskId:"task-expired"});
  assert.equal(blocked,false);
  const transaction=commands[0].input.TransactItems;
  assert.equal(commands[0].constructor.name,"TransactWriteCommand");
  assert.equal(transaction[0].Update.ConditionExpression,"activeRepair = :operationId");
  assert.match(transaction[1].ConditionCheck.ConditionExpression,/#status = :status AND updatedAt = :updatedAt/);
  assert.doesNotMatch(transaction[1].ConditionCheck.ConditionExpression,/writeStarted|outcomes|verified/);
  assert.equal(controlReads,2);
});

test("live repair remains fenced and queues a refresh instead of retiring its lock",async t=>{
  const commands=[];
  t.mock.method(ReviewStore.prototype,"get",async pk=>pk.startsWith("SYNC_CONTROL#")
    ?{activeRepair:"live-repair"}:undefined);
  t.mock.method(ReviewStore.prototype,"getOperation",async()=>({id:"live-repair",status:"running",
    updatedAt:new Date().toISOString()}));
  t.mock.method(documentClient,"send",async command=>{commands.push(command);return {};});

  const blocked=await new SyncControls().blockedForReconciliation("home",{eventId:"event-live"});
  assert.equal(blocked,true);
  assert.equal(commands.length,1);
  assert.equal(commands[0].constructor.name,"UpdateCommand");
  assert.equal(commands[0].input.ConditionExpression,"activeRepair = :activeRepair");
});

test("concurrent repair operation update wins the retirement compare-and-swap",async t=>{
  const commands=[];
  t.mock.method(ReviewStore.prototype,"get",async pk=>pk.startsWith("SYNC_CONTROL#")
    ?{activeRepair:"changed-repair"}:undefined);
  t.mock.method(ReviewStore.prototype,"getOperation",async()=>({id:"changed-repair",status:"running",
    updatedAt:new Date(Date.now()-17*60_000).toISOString()}));
  t.mock.method(documentClient,"send",async command=>{
    commands.push(command);
    if(command.constructor.name==="TransactWriteCommand")
      throw Object.assign(new Error("operation changed during retirement"),{name:"TransactionCanceledException"});
    return {};
  });

  const blocked=await new SyncControls().blockedForReconciliation("home",{eventId:"event-raced"});
  assert.equal(blocked,true);
  assert.deepEqual(commands.map(command=>command.constructor.name),["TransactWriteCommand","UpdateCommand"]);
  assert.match(commands[0].input.TransactItems[1].ConditionCheck.ConditionExpression,/updatedAt = :updatedAt/);
  assert.equal(commands[1].input.ConditionExpression,"activeRepair = :activeRepair");
});

test("a previously dismissed alert can enter an explicit repair without losing its history",async t=>{
  const commands=[];
  const store=new ReviewStore();
  store.getCase=async()=>({id:"case",status:"dismissed",createdAt:"2026-10-21T12:00:00Z",operationId:""});
  t.mock.method(documentClient,"send",async command=>{commands.push(command);return {};});
  await store.updateCase("case","repairing","Repair in progress","repair-1");
  const command=commands[0].input;
  assert.match(command.ConditionExpression,/#s = :dismissed/);
  assert.equal(command.ExpressionAttributeValues[":empty"],"");
  assert.equal(command.ExpressionAttributeValues[":op"],"repair-1");
});

test("unapplied release compares preview control state in one conditional transaction", async t => {
  const { SyncControls } = await import("../dist/review-store.js");
  const controls=new SyncControls(),commands=[];
  t.mock.method(documentClient,"send",async command=>{commands.push(command);return {};});
  await controls.releaseUnapplied([
    {profile:"home",side:"todoist",id:"task"},
    {profile:"home",side:"calendar",id:"event"},
    {profile:"home",side:"todoist",id:"task"},
  ],"repair",[
    {ref:{profile:"home",side:"todoist",id:"task"},object:null,control:{excluded:true,fencedAt:"old",providerUpdatedAt:"v1"}},
    {ref:{profile:"home",side:"calendar",id:"event"},object:null},
  ],{error:"read-only failed validation",nextAction:"fresh preview"});
  assert.equal(commands.length,1);
  const tx=commands[0].input.TransactItems;
  assert.equal(tx.length,3);
  assert.ok(tx.slice(0,2).every(x=>x.Update.ConditionExpression.includes("activeRepair = :id")));
  assert.match(tx[0].Update.ConditionExpression,/excluded = :excluded/);
  assert.match(tx[0].Update.ConditionExpression,/providerUpdatedAt = :providerUpdatedAt/);
  assert.equal(tx[0].Update.ExpressionAttributeValues[":providerUpdatedAt"],"v1");
  assert.match(tx[1].Update.ConditionExpression,/attribute_not_exists\(excluded\)/);
  assert.ok(tx.slice(0,2).every(x=>!x.Update.UpdateExpression.includes("providerUpdatedAt")));
  assert.match(tx[2].Update.UpdateExpression,/abandoned = :yes/);
  assert.match(tx[2].Update.ConditionExpression,/attribute_not_exists\(abandoned\)/);
  assert.match(tx[2].Update.ConditionExpression,/attribute_not_exists\(writeStarted\)/);
  await assert.rejects(controls.releaseUnapplied([{profile:"home",side:"calendar",id:"unknown"}],"repair",[],{error:"failed",nextAction:"new preview"}),/No preview control snapshot/);
  assert.equal(commands.length,1);
});

test("atomic abandonment rejects concurrent late pending-refresh changes",async t=>{
  const { SyncControls }=await import("../dist/review-store.js");
  const controls=new SyncControls(),captured=[];
  t.mock.method(documentClient,"send",async cmd=>{captured.push(cmd);return {};});
  const ref={profile:"home",side:"todoist",id:"task"},snapshots=[{ref,object:null}];
  await controls.releaseUnapplied([ref],"repair",snapshots,{error:"validation failed",nextAction:"fresh preview"},[]);
  const noPending=captured[0].input.TransactItems[0].Update;
  assert.match(noPending.ConditionExpression,/attribute_not_exists\(pendingRefreshAt\)/);
  assert.match(noPending.ConditionExpression,/attribute_not_exists\(pendingRefresh\)/);
  await controls.releaseUnapplied([ref],"repair",snapshots,{error:"validation failed",nextAction:"fresh preview"},[{...ref,pendingRefreshAt:"generation-1"}]);
  const pending=captured[1].input.TransactItems[0].Update;
  assert.match(pending.ConditionExpression,/pendingRefreshAt = :pendingAt/);
  assert.equal(pending.ExpressionAttributeValues[":pendingAt"],"generation-1");
  assert.equal(pending.ExpressionAttributeValues[":pendingTrue"],true);
});

test("successful no-op releases only its temporary barrier without changing sync-control fields",async t=>{
  const commands=[];
  const store=new ReviewStore();
  store.getCase=async()=>({id:"case",profile:"home",createdAt:"2026-10-23T00:00:00.000Z"});
  t.mock.method(documentClient,"send",async command=>{commands.push(command);return {};});
  const ref={profile:"home",side:"calendar",id:"unchanged-event"};
  await store.finalizeOperation({id:"repair",status:"running",updatedAt:"2026-10-23T00:00:00.000Z",steps:{},preview:{intent:{caseId:"case",profile:"home",action:"link"},case:{id:"case",createdAt:"2026-10-23T00:00:00.000Z"}}},[
    {ref,preserveControlState:true},
  ]);
  const update=commands[0].input.TransactItems[0].Update;
  assert.equal(update.UpdateExpression,"REMOVE activeRepair");
  assert.equal(update.ConditionExpression,"activeRepair = :id");
  assert.deepEqual(update.ExpressionAttributeValues,{":id":"repair"});
});

test("dismissal preserves failed repair history and atomically closes the inbox index",async t=>{
  const commands=[],store=new ReviewStore();
  const item={id:"case",status:"open",operationId:"failed",createdAt:"2026-10-20",updatedAt:"case-v1"};
  store.getCase=async()=>item;
  store.get=async()=>undefined;
  store.getOperation=async()=>({id:"failed",status:"failed",updatedAt:"op-v1",steps:{validated:{status:"done"}},preview:{snapshots:[]}});
  t.mock.method(documentClient,"send",async command=>{commands.push(command);return {};});
  const dismissed=await store.dismissCase("case","Acknowledged");
  assert.equal(dismissed.status,"dismissed"); assert.equal(dismissed.operationId,"failed");
  const tx=commands[0].input.TransactItems;
  assert.equal(tx.length,2);
  assert.equal(tx[0].Update.ExpressionAttributeValues[":op"],"failed");
  assert.equal(tx[0].Update.ExpressionAttributeValues[":lookup"],"REVIEW#CLOSED#2026-10-20#case");
  assert.match(tx[0].Update.ConditionExpression,/updatedAt = :version/);
  assert.doesNotMatch(tx[0].Update.UpdateExpression,/operationId/);
  assert.equal(tx[1].ConditionCheck.Key.pk,"REPAIR#failed");
  assert.match(tx[1].ConditionCheck.ConditionExpression,/attribute_not_exists\(writeStarted\)/);
});

test("dismissal atomically resolves the same-profile pending manual decision and removes its profile index keys",async t=>{
  const commands=[],store=new ReviewStore();
  store.getCase=async()=>({id:"case",profile:"home",status:"open",createdAt:"2026-10-20",updatedAt:"case-v1"});
  store.get=async pk=>pk==="MANUAL#case"?{decisionId:"case",profile:"home",status:"pending",createdAt:"decision-v1",
    lookupPk:"PROFILE#home",lookupSk:"MANUAL#PENDING#2026-10-20#case"}:undefined;
  t.mock.method(documentClient,"send",async command=>{commands.push(command);return {};});
  await store.dismissCase("case","Acknowledged in review");
  const tx=commands[0].input.TransactItems;
  assert.equal(tx.length,2);
  const manualUpdate=tx[1].Update;
  assert.equal(manualUpdate.Key.pk,"MANUAL#case");
  assert.match(manualUpdate.UpdateExpression,/SET #s = :resolved/);
  assert.match(manualUpdate.UpdateExpression,/REMOVE lookupPk, lookupSk/);
  assert.match(manualUpdate.ConditionExpression,/#s = :pending AND profile = :profile AND decisionId = :id AND createdAt = :createdAt/);
  assert.equal(manualUpdate.ExpressionAttributeValues[":profile"],"home");
  assert.equal(manualUpdate.ExpressionAttributeValues[":createdAt"],"decision-v1");
});

test("dismissal loses cleanly when the manual decision resolves concurrently",async t=>{
  const commands=[],store=new ReviewStore();
  store.getCase=async()=>({id:"case",profile:"home",status:"open",createdAt:"created",updatedAt:"case-v1"});
  store.get=async pk=>pk==="MANUAL#case"?{decisionId:"case",profile:"home",status:"pending",createdAt:"decision-v1"}:undefined;
  t.mock.method(documentClient,"send",async command=>{
    commands.push(command);
    if(command.constructor.name==="TransactWriteCommand")
      throw Object.assign(new Error("manual row changed"),{name:"TransactionCanceledException"});
    return {};
  });
  await assert.rejects(store.dismissCase("case","Acknowledged"),error=>error.status===409);
  const tx=commands[0].input.TransactItems;
  assert.equal(tx.length,2,"case close and manual resolution share the cancelled transaction");
  assert.equal(tx[0].Update.Key.pk,"REVIEW_CASE#case");
  assert.equal(tx[1].Update.Key.pk,"MANUAL#case");
});

test("dismissal does not claim an orphaned or cross-profile pending manual decision",async t=>{
  const commands=[],store=new ReviewStore();
  store.getCase=async()=>({id:"case",profile:"home",status:"open",createdAt:"created",updatedAt:"case-v1"});
  store.get=async pk=>pk==="MANUAL#case"?{decisionId:"case",profile:"work",status:"pending",createdAt:"decision-v1"}:undefined;
  t.mock.method(documentClient,"send",async command=>{commands.push(command);return {};});
  await store.dismissCase("case","Acknowledged");
  const tx=commands[0].input.TransactItems;
  assert.equal(tx.length,1,"only the exact same-profile manual row may be resolved with its case");
  assert.equal(tx[0].Update.Key.pk,"REVIEW_CASE#case");
});

test("dismissal refuses missing, active, or partially written repair operations",async t=>{
  const store=new ReviewStore();let writes=0;
  store.getCase=async()=>({id:"case",status:"open",operationId:"repair",updatedAt:"v1"});
  t.mock.method(documentClient,"send",async()=>{writes++;return {};});
  for (const op of [undefined,{status:"running",steps:{}},{status:"failed",steps:{event:{status:"running"}}},{status:"failed",steps:{},writeStarted:true}]) {
    store.getOperation=async()=>op;
    await assert.rejects(store.dismissCase("case","dismiss"),e=>e.status===409);
  }
  assert.equal(writes,0);
});

test("dismiss retry returns persisted dismissal and raced repair yields actionable conflict",async t=>{
  const store=new ReviewStore();let item={id:"case",status:"open",createdAt:"old",updatedAt:"v1"};
  store.getCase=async()=>item;
  t.mock.method(documentClient,"send",async command=>{
    if(command.constructor.name==="TransactWriteCommand")
      throw Object.assign(new Error("race"),{name:"TransactionCanceledException"});
    return {};
  });
  await assert.rejects(store.dismissCase("case","dismiss"),e=>e.status===409 && /refresh/.test(e.message));
  item={...item,status:"dismissed",result:"Already dismissed"};
  assert.deepEqual(await store.dismissCase("case","dismiss"),item);
});


test("Slack dismissal atomically fences review revision, manual message identity and actor", async t => {
  const store = new ReviewStore(), commands = [];
  const guard = {profile:"home",updatedAt:"case-v1",channel:"C123",messageTs:"123.456",userId:"U123"};
  const item = {id:"case",profile:"home",status:"open",createdAt:"created",updatedAt:"case-v1"};
  let manual = {decisionId:"case",profile:"home",status:"pending",createdAt:"decision-v1",slackChannelId:"C123",slackMessageTs:"123.456"};
  store.getCase = async () => item;
  store.get = async pk => pk === "MANUAL#case" ? manual : undefined;
  t.mock.method(documentClient,"send",async command => {commands.push(command);return {};});
  await store.dismissCase("case","dismissed: slack alert acknowledged",guard);
  const tx=commands[0].input.TransactItems;
  assert.equal(tx.length,2);
  assert.match(tx[0].Update.ConditionExpression,/updatedAt = :version/);
  assert.equal(tx[0].Update.ExpressionAttributeValues[":version"],"case-v1");
  assert.match(tx[1].Update.ConditionExpression,/slackChannelId = :channel AND slackMessageTs = :messageTs/);
  assert.match(tx[1].Update.UpdateExpression,/resolvedBySlackUserId = :actor/);
  assert.equal(tx[1].Update.ExpressionAttributeValues[":actor"],"U123");
  manual={...manual,slackMessageTs:"new-message"};
  await assert.rejects(store.dismissCase("case","dismissed",guard), e=>e.status===409);
  await assert.rejects(store.dismissCase("case","dismissed",{...guard,updatedAt:"old-case"}),e=>e.status===409);
  assert.equal(commands.length,1);
});
