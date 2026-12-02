import test from "node:test";
import assert from "node:assert/strict";
import { GetCommand, PutCommand, QueryCommand, ScanCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";

// repository.ts captures the table name at module import; configure before
// loading the production repository and cleanup implementations.
const priorTable=process.env.STATE_TABLE_NAME;
process.env.STATE_TABLE_NAME="terminal-lifecycle-test";
const {documentClient}=await import("../dist/dynamodb-capacity.js");
const {StateRepository}=await import("../dist/repository.js");
const {runCompletedHistoryCleanup}=await import("../dist/completed-history-cleanup.js");
const {SnapshotReconciler}=await import("../dist/reconciliation.js");

const completedAt=new Date(Date.now()-60_000).toISOString();
const at=(days,extra=0)=>Date.parse(completedAt)+days*86_400_000+extra;
const storageKey=({pk,sk="STATE"})=>pk+"|"+sk;
const providerMutation=()=>{throw new Error("No Todoist or Google Calendar mutation is permitted");};

function failedCondition(){
  const error=new Error("conditional item changed; no transaction applied");
  error.name="TransactionCanceledException";
  error.CancellationReasons=[{Code:"ConditionalCheckFailed"}];
  return error;
}

/** Minimal version-aware in-memory DynamoDB boundary for real repository and cleanup calls.
 * A failed condition aborts the entire transaction before writing any item.
 */
async function memory(t,seed=[]){
  const previousSend=documentClient.send;
  const previousTable=process.env.STATE_TABLE_NAME;
  process.env.STATE_TABLE_NAME="terminal-lifecycle-test";
  const rows=new Map(seed.map(item=>[storageKey(item),structuredClone(item)]));
  const transactions=[];
  let writes=0;
  t.after(()=>{
    documentClient.send=previousSend;
    if(previousTable===undefined)delete process.env.STATE_TABLE_NAME;
    else process.env.STATE_TABLE_NAME=previousTable;
  });
  documentClient.send=async command=>{
    const req=command.input;
    if(command instanceof GetCommand){
      assert.equal(req.ConsistentRead,true,"critical lookup must be consistent");
      return {Item:structuredClone(rows.get(storageKey(req.Key)))};
    }
    if(command instanceof QueryCommand){
      assert.equal(req.ConsistentRead,true,"terminal history cannot read stale task entries");
      const pk=req.ExpressionAttributeValues[":pk"];
      const prefix=req.ExpressionAttributeValues[":event"];
      const matches=[...rows.values()].filter(row=>row.pk===pk && row.sk.startsWith(prefix))
        .sort((a,b)=>a.sk.localeCompare(b.sk));
      const items=matches.slice(0,req.Limit);
      return {Items:items.map(value=>structuredClone(value)),
        ...(matches.length>req.Limit?{LastEvaluatedKey:{pk,sk:items.at(-1).sk}}:{})};
    }
    if(command instanceof ScanCommand){
      const all=[...rows.values()].filter(x=>x.pk.startsWith("COMPLETED_TASK#"));
      return {Items:all.slice(0,1).map(value=>structuredClone(value)),ScannedCount:all.length};
    }
    if(command instanceof TransactWriteCommand){
      transactions.push(req.TransactItems);
      // Preflight all constraints. No partial writes even if the last
      // mapping, link, task history, or owner changed under the writer.
      for(const item of req.TransactItems){
        const op=item.ConditionCheck||item.Put||item.Update||item.Delete;
        const existing=rows.get(storageKey(op.Key||op.Item));
        const expr=op.ConditionExpression||"";
        if(expr.includes("attribute_not_exists(pk)") && existing)throw failedCondition();
        if(item.Update && !existing)throw failedCondition();
        if(item.Delete && !existing)throw failedCondition();
        if(expr.includes("terminalCompletedAt = :time") &&
          existing?.terminalCompletedAt!==op.ExpressionAttributeValues[":time"])throw failedCondition();
        if(expr.includes("updatedAt = :updated") && existing &&
          existing.updatedAt!==op.ExpressionAttributeValues[":updated"])throw failedCondition();
        if(expr.includes("completedAt = :completed") && existing &&
          existing.completedAt!==op.ExpressionAttributeValues[":completed"])throw failedCondition();
        if(expr.includes("taskId = :task") && existing &&
          existing.taskId!==op.ExpressionAttributeValues[":task"])throw failedCondition();
      }
      for(const item of req.TransactItems){
        if(item.Put)rows.set(storageKey(item.Put.Item),structuredClone(item.Put.Item));
        if(item.Delete)rows.delete(storageKey(item.Delete.Key));
        if(item.Update){
          const key=storageKey(item.Update.Key);
          rows.set(key,{...rows.get(key),
            ...(item.Update.UpdateExpression.includes("terminalVerified")?{terminalVerified:true}:{})});
        }
      }
      writes++;
      return {};
    }
    if(command instanceof PutCommand){
      rows.set(storageKey(req.Item),structuredClone(req.Item));
      writes++;
      return {};
    }
    throw new Error("Unexpected command "+command.constructor.name);
  };
  return {rows,transactions,get writes(){return writes;}};
}

const completed=(owner,profile="home",taskId="finite-task",eventId="occurrence-final")=>({
  profile,taskId,eventId,completedAt,
  seriesId:owner === "todoist" ? taskId : "series-finite",masterEventId:"master-finite",
  originalStart:"2026-10-22T09:00:00Z",
});

test("#358 Todoist-owned final iteration writes terminal certificate with immutable event and task history",async t=>{
  const db=await memory(t);
  const repo=new StateRepository();
  const projection={...completed("todoist"),terminalVerified:true};
  await repo.putCompletedCalendarProjection(projection);
  const taskKey="COMPLETED_TASK#home#finite-task|EVENT#occurrence-final";
  const eventKey="COMPLETED_EVENT#home#occurrence-final|STATE";
  const seriesKey=`COMPLETED_SERIES#home#${projection.seriesId}|STATE`;
  assert.equal(db.rows.get(eventKey).terminalVerified,true);
  assert.equal(db.rows.get(taskKey).terminalVerified,true);
  assert.deepEqual(
    [db.rows.get(seriesKey).masterEventId,db.rows.get(seriesKey).terminalCompletedAt],
    ["master-finite",completedAt]
  );
  assert.equal(db.transactions[0].filter(op=>op.Put).length,3,
    "event, task, and series evidence commit in the same transaction");
  const before=await runCompletedHistoryCleanup({apply:true,maxPages:1,nowMs:at(7,-1)});
  assert.equal(before.too_recent,1);
  assert.ok(db.rows.has(taskKey));
  assert.ok(db.rows.has(eventKey));
  const after=await runCompletedHistoryCleanup({apply:true,maxPages:1,nowMs:at(7)});
  assert.equal(after.retired,1);
  assert.equal(db.rows.has(taskKey),false,"task-facing history retired at exact 7-day boundary");
  assert.equal(db.rows.has(eventKey),true,"Calendar event replay guard remains immutable");
  assert.equal(db.rows.has(seriesKey),true,"terminal series evidence remains");
  const repeated=await runCompletedHistoryCleanup({apply:true,maxPages:1,nowMs:at(8)});
  assert.equal(repeated.retired,0,"next scan cannot re-retire or resurrect completed task");
  assert.equal(db.rows.has(eventKey),true);
});

test("#612 a 21 occurrence finite series prunes bounded task history and keeps the terminal guard",async t=>{
  const taskId="long-series-task",seriesId="long-series",profile="work",masterEventId="long-master";
  const rows=Array.from({length:21},(_,index)=>({
    pk:`COMPLETED_TASK#${profile}#${taskId}`,sk:`EVENT#occ-${String(index).padStart(2,"0")}`,
    profile,taskId,eventId:`occ-${String(index).padStart(2,"0")}`,completedAt,
    seriesId,masterEventId,originalStart:`2026-09-${String(index+1).padStart(2,"0")}T09:00:00Z`,
    ...(index===20?{terminalVerified:true}:{}),
  }));
  const eventRows=rows.map(row=>({...row,pk:`COMPLETED_EVENT#${profile}#${row.eventId}`,sk:"STATE"}));
  const certificate={pk:`COMPLETED_SERIES#${profile}#${seriesId}`,sk:"STATE",profile,seriesId,
    masterEventId,terminalCompletedAt:completedAt,terminalEventId:"occ-20"};
  const db=await memory(t,[...rows,...eventRows,certificate]);
  const repo=new StateRepository();
  const evidence=await repo.readCompletedSeriesRetirementEvidence(profile,taskId,seriesId,20);
  assert.equal(evidence.hasMore,true);
  assert.equal(evidence.projections.length,20);
  assert.equal(await repo.pruneCompletedSeriesTaskHistoryBatch({profile,taskId,seriesId,
    terminalEventId:"occ-20",projections:evidence.projections,certificate}),true);
  assert.equal([...db.rows.values()].filter(row=>row.pk===`COMPLETED_TASK#${profile}#${taskId}`).length,1);
  assert.equal(db.rows.has(`COMPLETED_TASK#${profile}#${taskId}|EVENT#occ-20`),true);
  assert.equal(db.rows.has(`COMPLETED_EVENT#${profile}#occ-00|STATE`),true,
    "pruning task-facing rows never removes Calendar replay guards");
  assert.equal(db.rows.has(`COMPLETED_SERIES#${profile}#${seriesId}|STATE`),true,
    "the terminal certificate remains until mapping retirement");
  const next=await repo.readCompletedSeriesRetirementEvidence(profile,taskId,seriesId,20);
  assert.equal(next.hasMore,false);
  assert.equal(next.projections.length,1);
});

test("#358 an earlier recurring completion must not manufacture terminal proof or expire by age",async t=>{
  const db=await memory(t);
  const repo=new StateRepository();
  const projection=completed("todoist");
  await repo.putCompletedCalendarProjection(projection);
  const key="COMPLETED_TASK#home#finite-task|EVENT#occurrence-final";
  assert.equal(db.rows.has("COMPLETED_SERIES#home#series-finite|STATE"),false);
  assert.equal(db.rows.get("COMPLETED_EVENT#home#occurrence-final|STATE").terminalVerified,undefined);
  const later=await runCompletedHistoryCleanup({apply:true,maxPages:1,nowMs:at(40)});
  assert.equal(later.skipped_ambiguous,1);
  assert.equal(db.rows.has(key),true);
  assert.equal(db.rows.has("COMPLETED_EVENT#home#occurrence-final|STATE"),true);
});

test("#358 Calendar final iteration retains terminal history without mutating legacy recurrence indexes",async t=>{
  const link={pk:"RECURRENCE#work#series-finite",sk:"STATE",
    profile:"work",owner:"calendar",taskId:"finite-task",eventId:"occurrence-final",
    seriesId:"series-finite",masterEventId:"master-finite",activeInstanceId:"occurrence-final",
    updatedAt:"2026-10-22T11:00:00Z"};
  const db=await memory(t,[link]);
  const repo=new StateRepository();
  const projection=completed("calendar","work");
  await repo.putCompletedCalendarProjection(projection);
  assert.equal(db.rows.has("COMPLETED_SERIES#work#series-finite|STATE"),false);
  assert.equal(await repo.verifyTerminalCompletedCalendarProjection(projection,link),true);
  assert.equal(db.rows.has(storageKey(link)),true,"terminal retention does not depend on or retire a DynamoDB recurrence row");
  assert.equal(db.rows.get("COMPLETED_EVENT#work#occurrence-final|STATE").terminalVerified,true);
  assert.equal(db.rows.get("COMPLETED_TASK#work#finite-task|EVENT#occurrence-final").terminalVerified,true);
  assert.equal(db.rows.get("COMPLETED_SERIES#work#series-finite|STATE").recurrenceOwner,undefined);
  assert.equal(db.transactions.at(-1).some(x=>x.Delete?.Key.pk===link.pk),false);
  assert.equal(db.transactions.at(-1).some(x=>x.ConditionCheck?.Key.pk==="TASKOWNER#finite-task"),false);
  const before=await runCompletedHistoryCleanup({apply:true,maxPages:1,nowMs:at(7,-1)});
  assert.equal(before.too_recent,1);
  const after=await runCompletedHistoryCleanup({apply:true,maxPages:1,nowMs:at(7)});
  assert.equal(after.retired,1);
  assert.equal(db.rows.has("COMPLETED_TASK#work#finite-task|EVENT#occurrence-final"),false);
  assert.equal(db.rows.has("COMPLETED_EVENT#work#occurrence-final|STATE"),true);
});

test("#358 stale competing DynamoDB correlation rows do not block provider-verified terminal certification",async t=>{
  const link={pk:"RECURRENCE#work#series-finite",sk:"STATE",
    profile:"work",owner:"calendar",taskId:"finite-task",eventId:"occurrence-final",
    seriesId:"series-finite",masterEventId:"master-finite",activeInstanceId:"occurrence-final",
    updatedAt:"2026-10-22T11:00:00Z"};
  const futureMapping={pk:"TASKOWNER#finite-task",sk:"MAP",
    profile:"work",taskId:"finite-task",eventId:"future-occurrence",
    recurrenceOwner:"calendar",seriesId:"future-series"};
  const db=await memory(t,[link,futureMapping]);
  const repo=new StateRepository();
  const projection=completed("calendar","work");
  await repo.putCompletedCalendarProjection(projection);
  assert.equal(await repo.verifyTerminalCompletedCalendarProjection(projection,link),true);
  assert.equal(db.rows.has(storageKey(link)),true);
  assert.equal(db.rows.has(storageKey(futureMapping)),true);
  assert.equal(db.rows.has("COMPLETED_SERIES#work#series-finite|STATE"),true);
  const cleanup=await runCompletedHistoryCleanup({apply:true,maxPages:1,nowMs:at(30)});
  assert.equal(cleanup.skipped_active,1,"legacy correlation rows remain for the migration cleanup to retire before history cleanup");
});

test("#358 retired associations are ignored on repeated snapshot reconciliation without touching providers",async()=>{
  const target={profile:"work",taskId:"historic-task",eventId:"historic-occurrence",
    recurrenceOwner:"calendar",seriesId:"historic-series",masterEventId:"historic-master",
    activeInstanceId:"historic-occurrence",updatedAt:completedAt};
  const future={...target,taskId:"future-task",eventId:"future-occurrence",
    seriesId:"future-series",masterEventId:"future-master"};
  const activeIndexes=new Map([[target.taskId,target],[future.taskId,future]]);
  const checked=[];
  const state={
    async isRetired(identity){
      checked.push(identity);
      return identity.taskId===target.taskId;
    },
    async audit(){throw new Error("A retired identity must not emit recurring_deferred");},
    async syncBlocked(){throw new Error("Retired identity must not enter sync controls");},
  };
  const clients={calendar:{getEvent:providerMutation,listEventInstances:providerMutation},
    todoist:{getTask:providerMutation}};
  const reconciler=new SnapshotReconciler(state);
  const first=await reconciler.reconcileMapping("work",target,undefined,clients);
  const second=await reconciler.reconcileMapping("work",target,undefined,clients);
  assert.equal(first,"noop");
  assert.equal(second,"noop");
  assert.equal(checked.length,0,"ordinary reconciliation does not consult persistent retired-identity state");
  assert.deepEqual(activeIndexes.get(future.taskId),future,"unrelated future series remains mapped");
});
