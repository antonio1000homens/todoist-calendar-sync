import assert from "node:assert/strict";
import test from "node:test";
import { profiles } from "../dist/config.js";
import { Synchronizer } from "../dist/sync.js";
import { calendarOwnedTodoistRecurrence } from "../dist/calendar-owned-todoist-recurrence.js";
import { mirroredMetadataHash, providerSyncBaseline } from "../dist/provider-sync-baseline.js";
import { parseMappingComment, mappingFromProjectMappingComment, serializeMappingComment } from "../dist/mapping-comments.js";
import { reconcileUnmappedCalendar } from "../dist/calendar-reconciliation.js";
import { ReconciliationMutationBudget } from "../dist/mutation-budget.js";
import { calendarFiniteSplitContinuationRepairAuthority } from "../dist/recurrence-repair-authority.js";

const profile = "home";
const { calendarId, todoistProjectId: projectId } = profiles[profile];
const taskId = "6j5GWChMH6X7W95j", oldId = "45cfd37b4f124fda8c1fce983b523b24", masterId = "4dngl4m2a7v9dbdhi4p59jljkq";
// Production Home readback: the historical rule ends Mon 28 Dec, the
// successor begins Tue 29 Dec, and the currently due occurrence is Tue 5 Jan.
const activeId = masterId + "_20270105";
function fixture() {
  const old = { id: oldId, status: "confirmed", etag: "old-1", summary: "School swimming", description: "",
    start: {date:"2026-12-01"}, end:{date:"2026-12-02"},
    recurrence:["RRULE:FREQ=WEEKLY;UNTIL=20261228;BYDAY=TU"],
    iCalUID:oldId+"@calendar.example.test", creator:{email:"creator-a@example.test"},
    extendedProperties:{shared:{taskId,syncTaskId:taskId,syncSchemaVersion:"2",syncProfile:profile,
      syncCalendarId:calendarId,syncEventId:oldId,syncMasterEventId:oldId,syncSeriesId:oldId+"@calendar.example.test",humanKey:"preserve"}} };
  const master = { ...structuredClone(old), id: masterId, etag:"new-1", iCalUID:masterId+"@calendar.example.test",
    creator:{email:"creator-b@example.test"},
    start:{date:"2026-12-29"},end:{date:"2026-12-30"},
    recurrence:["RRULE:FREQ=WEEKLY;WKST=MO;UNTIL=20270319;BYDAY=TU"],description:"Weekly school swimming lesson",
    extendedProperties:{shared:{taskId,syncTaskId:taskId,syncSchemaVersion:"2",syncProfile:profile,
      syncCalendarId:calendarId,syncEventId:oldId,syncMasterEventId:oldId,syncSeriesId:oldId+"@calendar.example.test",humanKey:"preserve"}} };
  const successorOccurrences = Array.from({length:12},(_,index)=>{
    const date=new Date(Date.UTC(2026,11,29+index*7)).toISOString().slice(0,10);
    const id=masterId+"_"+date.replace(/-/g,"");
    return {id,etag:id===activeId?"active-1":`successor-${index}`,status:"confirmed",recurringEventId:masterId,
      summary:master.summary,description:master.description,originalStartTime:{date},start:{date},
      end:{date:new Date(Date.parse(date+"T00:00:00Z")+86_400_000).toISOString().slice(0,10)}};
  });
  const active = successorOccurrences.find(event=>event.id===activeId);
  assert.ok(active);
  const oldHistory = {id:oldId+"_20261222",etag:"old-history-1",status:"confirmed",recurringEventId:oldId,
    summary:old.summary,description:old.description,originalStartTime:{date:"2026-12-22"},
    start:{date:"2026-12-22"},end:{date:"2026-12-23"}};
  const stale = {profile,calendarId,projectId,taskId,eventId:oldId,masterEventId:oldId,seriesId:oldId+"@calendar.example.test",
    originalStart:"2026-12-08",activeEffectiveStart:"2026-12-08",syncedTitle:old.summary,syncedDue:"2026-12-08",
    mappingRevision:21,projectCommentId:"mapping-comment",updatedAt:"2026-11-26T09:09:07.553Z"};
  const f = {events:new Map([[oldId,old],[masterId,master],...successorOccurrences.map(event=>[event.id,event])]),
    task:{id:taskId,project_id:projectId,content:old.summary,description:"",due:{date:"2027-01-05",is_recurring:true,string:"every Tue"}},
    comments:[{id:stale.projectCommentId,project_id:projectId,content:serializeMappingComment(stale,projectId)}],
    writes:[],audits:[],exceptions:[],future:[oldHistory],extraAliases:[],failAt:undefined,blocked:false,activeId,
    oldHistory};
  const state={async mutationAllowed(){return true},async syncBlocked(){return f.blocked},
    async getSyncToken(){return "previous-token"},async putSyncToken(){},
    async getCompletedCalendarProjectionByEvent(){return undefined},async recordMutation(){},
    async audit(_p,action,detail){f.audits.push({action,detail})}};
  const calendar={
    async getEvent(id){return structuredClone(f.events.get(id))},
    async listDelta(){return {items:[structuredClone(f.events.get(masterId))],nextSyncToken:"next-token"}},
    async listLinkedEventsByTodoistTaskId(){return [...f.events.values()].filter(e=>e.extendedProperties?.shared?.taskId===taskId).concat(f.extraAliases).map(e=>structuredClone(e))},
    async listInstancesInWindow(id){return structuredClone(id===oldId?f.future:successorOccurrences.map(event=>f.events.get(event.id)))},
    async listInstances(id){return structuredClone(id===oldId?f.future:successorOccurrences.map(event=>f.events.get(event.id)))},
    async listExplicitSeriesExceptions(id){return structuredClone(id===oldId?f.exceptions:[])},
    async getTimeZone(){return "Europe/London"},
    async updateSharedEventPropertiesIfUnchanged(id,etag,changes){
      const e=f.events.get(id);assert.equal(e.etag,etag);
      if(f.failAt===id)throw new Error("simulated provider failure");
      const shared={...e.extendedProperties?.shared};
      for(const [key,value] of Object.entries(changes)){if(value===null)delete shared[key];else shared[key]=value;}
      const next={...e,etag:e.etag+"-next",extendedProperties:{...e.extendedProperties,shared}};
      f.events.set(id,next);f.writes.push(id);return structuredClone(next);
    }
  };
  const todoist={
    async getTask(){return structuredClone(f.task)},
    async getTimeZone(){return "Europe/London"},
    async listTasks(){return [structuredClone(f.task)]},
    async listProjectComments(){return structuredClone(f.comments)},
    async upsertProjectComment(project,content,existingId){
      assert.equal(project,projectId);
      const index=existingId?f.comments.findIndex(comment=>comment.id===existingId):-1;
      const comment={id:existingId||"mapping-comment-new",project_id:project,content};
      if(index>=0)f.comments[index]=comment;else f.comments.push(comment);
      f.writes.push("mapping");
      return structuredClone(comment);
    },
    async updateTaskMetadata(id,metadata){assert.equal(id,taskId);f.task={...f.task,...metadata};f.writes.push("task");return structuredClone(f.task)},
    async updateComment(id,content){assert.equal(id,stale.projectCommentId);if(f.failAt==="comment")throw new Error("simulated provider failure");
      f.comments[0]={...f.comments[0],content};f.writes.push("comment");return structuredClone(f.comments[0]);}
  };
  const sync=new Synchronizer(state,undefined,async()=>({calendar,todoist}));
  sync.verifiedCalendarRecurrenceTimeZone=async()=>"Europe/London";
  const mapped=()=>mappingFromProjectMappingComment(parseMappingComment(f.comments[0]));
  let observedMapping=mapped();
  sync.providerMappingByTaskAnyProfile=async()=>mapped();
  sync.providerMappingByTask=async()=>mapped();
  sync.providerMappingByEvent=async()=>undefined;
  sync.providerSeriesMapping=async()=>undefined;
  sync.providerMappingsForCalendarIdentity=async()=>[mapped()];
  const delivery={id:"test-split",kind:"calendar",profile,mode:"aws",receivedAt:"2026-11-26T20:47:31Z",headers:{},body:""};
  f.run=async()=> {
    const next=await calendar.getEvent(masterId),instance=await calendar.getEvent(f.activeId);
    // Compare Todoist cadence only. The actual Calendar series remains bounded.
    const cadenceOnly={...next,recurrence:[next.recurrence[0].replace(/;UNTIL=\d{8}/,"")]};
    const recurrence=calendarOwnedTodoistRecurrence(cadenceOnly,[instance],"Europe/London");
    assert.ok(recurrence);
    return sync.repairStaleWeeklySplit(delivery,observedMapping,next,instance,await todoist.getTask(taskId),recurrence,"Europe/London",calendar,todoist);
  };
  f.refreshObservedMapping=()=>{observedMapping=mapped();};
  f.setActiveDate=date=>{
    f.events.delete(f.activeId);
    f.activeId=`${masterId}_${date.replace(/-/g,"")}`;
    f.events.set(f.activeId,{...active,id:f.activeId,originalStartTime:{date},start:{date},
      end:{date:new Date(Date.parse(`${date}T00:00:00Z`)+86_400_000).toISOString().slice(0,10)}});
  };
  f.mapped=mapped;
  f.sync=sync;
  f.state=state;
  f.calendar=calendar;
  f.todoist=todoist;
  f.delivery=delivery;
  return f;
}
async function alreadyReboundFixture() {
  const f=fixture();
  assert.equal(await f.run(),true,"the fixture first establishes the verified reciprocal split lineage");
  f.writes.length=0;
  const master=f.events.get(masterId), active=f.events.get(activeId);
  const rebound={...f.mapped(),eventId:masterId,masterEventId:masterId,seriesId:taskId,
    activeInstanceId:undefined,originalStart:undefined,activeEffectiveStart:undefined,
    syncBaseline:providerSyncBaseline(f.task,active,master),mappingRevision:8};
  master.extendedProperties.shared.syncSeriesId=taskId;
  f.comments[0].content=serializeMappingComment(rebound,projectId);
  f.refreshObservedMapping();
  f.sync.providerMappingByEvent=async()=>f.mapped();
  f.sync.providerSeriesMapping=async()=>f.mapped();
  return f;
}
test("verified adjacent historical and successor series rebind the same task and preserve the Jan 5 due",async()=>{
  const f=fixture(),old=structuredClone(f.events.get(oldId)),due=structuredClone(f.task.due);
  const oldHistory=structuredClone(f.oldHistory);
  assert.equal(await f.run(),true);
  assert.deepEqual(f.writes,[masterId,oldId,"task","comment"]);
  assert.equal(f.task.id,taskId);
  assert.deepEqual(f.task.due,due);
  assert.equal(f.task.description,"Weekly school swimming lesson");
  assert.equal(f.events.get(oldId).extendedProperties.shared.syncHistoryOnly,"true");
  assert.equal(f.events.get(oldId).extendedProperties.shared.taskId,undefined);
  assert.equal(f.events.get(oldId).extendedProperties.shared.humanKey,"preserve");
  assert.deepEqual(f.events.get(oldId).recurrence,old.recurrence);
  assert.deepEqual(f.events.get(oldId).start,old.start);
  assert.deepEqual(f.events.get(oldId).end,old.end);
  assert.deepEqual(f.future,[oldHistory],"the verified Dec 22 historical occurrence remains intact");
  assert.equal(f.events.get(oldId).recurrence[0].match(/UNTIL=(\d{8})/)?.[1],"20261228");
  assert.equal(f.events.get(masterId).start.date,"2026-12-29");
  assert.equal(f.events.get(masterId).recurrence[0].match(/UNTIL=(\d{8})/)?.[1],"20270319");
  assert.equal(f.events.get(masterId).extendedProperties.shared.syncHistoryMasterId,oldId);
  assert.deepEqual(f.events.get(masterId).recurrence,["RRULE:FREQ=WEEKLY;WKST=MO;UNTIL=20270319;BYDAY=TU"]);
  assert.equal(f.mapped().masterEventId,masterId,JSON.stringify(f.audits));
  assert.equal(f.mapped().activeInstanceId,undefined);
  assert.equal(f.mapped().originalStart,undefined);
  assert.equal(f.mapped().mappingRevision,22);
  assert.equal(f.comments.length,1);
  assert.equal(f.audits.at(-1).action,"calendar_split_mapping_repaired");
});
test("normal incremental Calendar processing uses the bounded continuation guard",async()=>{
  const f=fixture();
  await f.sync.process({id:"incremental",kind:"calendar",profile,mode:"aws",receivedAt:"2026-12-06T00:00:00Z",
    headers:{},body:"{}"});
  assert.equal(f.mapped().masterEventId,masterId,JSON.stringify(f.audits));
  assert.deepEqual(f.events.get(masterId).recurrence,["RRULE:FREQ=WEEKLY;WKST=MO;UNTIL=20270319;BYDAY=TU"]);
  assert.equal(f.task.due.date,"2027-01-05");
});
test("finite successor repairs the unique occurrence matching Todoist due before the cadence guard",async()=>{
  const f=fixture(),repairs=[];
  const repair=f.sync.repairStaleWeeklySplit.bind(f.sync);
  f.sync.repairStaleWeeklySplit=async(...args)=>{repairs.push(args[3]?.id);return repair(...args);};
  const outcome=await f.sync.applyCalendarSeries(f.delivery,structuredClone(f.events.get(masterId)),f.todoist);
  assert.equal(outcome,"repaired",JSON.stringify(f.audits));
  assert.deepEqual(repairs,[activeId]);
  assert.equal(f.mapped().masterEventId,masterId);
  assert.deepEqual(f.task.due,{date:"2027-01-05",is_recurring:true,string:"every Tue"});
  assert.deepEqual(f.writes,[masterId,oldId,"task","comment"]);
});
test("scheduled reconciliation finds and guards a bounded continuation linked to the mapped task",async()=>{
  const f=fixture();
  const summary=await f.sync.reconcile(profile);
  assert.equal(summary.repaired,1);
  assert.equal(f.mapped().masterEventId,masterId);
  assert.deepEqual(f.events.get(masterId).recurrence,["RRULE:FREQ=WEEKLY;WKST=MO;UNTIL=20270319;BYDAY=TU"]);
  assert.equal(f.task.due.date,"2027-01-05");
});
test("scheduled reconciliation repairs a split without routing through the legacy verifier",async()=>{
  const f=fixture(), verified=[], repairs=[];
  delete f.calendar.listLinkedEventsByTodoistTaskId;
  f.calendar.listTaskLinkInventory=async()=>[...f.events.values()].map(event=>structuredClone(event));
  const repair=f.sync.repairStaleWeeklySplit.bind(f.sync);
  f.sync.repairStaleWeeklySplit=async(...args)=>{repairs.push(args[2]?.id);return repair(...args);};
  f.sync.verifyTodoistSeriesPair=async(_profile,id,masterId)=>{
    verified.push({id,masterId});
    return "unsupported";
  };
  const summary=await f.sync.reconcile(profile);
  assert.equal(summary.repaired,1,JSON.stringify(f.audits));
  assert.deepEqual(repairs,[masterId]);
  assert.equal(summary.unverified,0,JSON.stringify(f.audits));
  assert.deepEqual(verified,[]);
  assert.equal(f.mapped().masterEventId,masterId);
  assert.equal(f.mapped().mappingRevision,22);
  assert.deepEqual(f.task.due,{date:"2027-01-05",is_recurring:true,string:"every Tue"});
  assert.deepEqual(f.writes,[masterId,oldId,"task","comment"]);
});
test("already-rebound finite continuation mirrors its UNTIL without moving the outstanding due",async()=>{
  const f=await alreadyReboundFixture();
  const master=f.events.get(masterId);
  const due=structuredClone(f.task.due);
  const projectCommentId=f.mapped().projectCommentId;
  f.todoist.upsertTask=async(payload,id)=>{
    assert.equal(id,taskId);
    f.writes.push("recurrence");
    f.task={...f.task,...payload};
    return structuredClone(f.task);
  };
  const first=await f.sync.reconcile(profile);
  assert.equal(first.repaired,1,JSON.stringify({first,audits:f.audits}));
  assert.equal(f.task.id,taskId);
  assert.deepEqual(f.task.due.date,due.date);
  assert.equal(f.task.due.is_recurring,true);
  assert.match(f.task.due.string,/ending 19 Mar 2027/i);
  assert.deepEqual(f.events.get(masterId).recurrence,master.recurrence);
  assert.equal(f.mapped().seriesId,taskId);
  const writes=f.writes.filter(value=>value==="recurrence").length;
  assert.equal(writes,1);
  const second=await f.sync.reconcile(profile);
  assert.equal(second.converged,1,JSON.stringify({second,audits:f.audits}));
  assert.equal(f.writes.filter(value=>value==="recurrence").length,writes);
  assert.equal(f.audits.some(entry=>entry.action==="todoist_recurrence_finite_boundary_not_mirrored"),false);
  assert.equal(f.mapped().projectCommentId,projectCommentId);
  assert.equal(f.comments.length,1);
  f.task={...f.task,updated_at:"2027-01-12T00:00:00Z",due:{...f.task.due,date:"2027-01-12"}};
  const advanced=await f.sync.reconcile(profile);
  assert.equal(f.task.due.date,"2027-01-12");
  assert.equal(f.writes.filter(value=>value==="recurrence").length,writes,
    JSON.stringify({advanced,audits:f.audits}));
});
test("normal Calendar delivery repairs the already-rebound finite boundary in the existing task",async()=>{
  const f=await alreadyReboundFixture();
  const projectCommentId=f.mapped().projectCommentId;
  f.todoist.upsertTask=async(payload,id)=>{
    assert.equal(id,taskId);
    const start=payload.due.string.match(/\bstarting\s+(\d{1,2}\s+[A-Za-z]{3}\s+\d{4})/i)?.[1];
    assert.ok(start,"provider stub honors the natural-language start clause");
    const parsed=new Date(`${start} 00:00:00Z`);
    f.task={...f.task,...payload,due:{...payload.due,date:parsed.toISOString().slice(0,10)}};
    f.writes.push("recurrence");
    return structuredClone(f.task);
  };
  await f.sync.process(f.delivery);
  assert.equal(f.task.id,taskId);
  assert.equal(f.task.due.date,"2027-01-05");
  assert.match(f.task.due.string,/starting 5 Jan 2027 and ending 19 Mar 2027/i);
  assert.equal(f.writes.filter(value=>value==="recurrence").length,1);
  const observed=providerSyncBaseline(f.task,f.events.get(activeId),f.events.get(masterId));
  assert.equal(f.mapped().syncBaseline.todoist.recurrence,observed.todoist.recurrence);
  assert.equal(f.mapped().syncBaseline.calendar.recurrence,observed.calendar.recurrence);
  assert.equal(f.mapped().projectCommentId,projectCommentId);
  assert.equal(f.comments.length,1);
  const writes=f.writes.filter(value=>value==="recurrence").length;
  await f.sync.process(f.delivery);
  assert.equal(f.writes.filter(value=>value==="recurrence").length,writes,"Calendar delivery replay is idempotent");
});
test("Calendar snapshot recovery uses the same verified finite split authority",async()=>{
  const f=await alreadyReboundFixture();
  const projectCommentId=f.mapped().projectCommentId;
  f.todoist.upsertTask=async(payload,id)=>{
    assert.equal(id,taskId);
    f.task={...f.task,...payload};
    f.writes.push("recurrence");
    return structuredClone(f.task);
  };
  const result=await reconcileUnmappedCalendar(profile,f.state,async()=>({calendar:f.calendar,todoist:f.todoist}),
    new ReconciliationMutationBudget(10));
  assert.equal(result.rebound,0);
  assert.equal(result.conflicts,0,JSON.stringify(f.audits));
  assert.equal(f.task.id,taskId);
  assert.equal(f.task.due.date,"2027-01-05");
  assert.match(f.task.due.string,/ending 19 Mar 2027/i);
  assert.equal(f.writes.filter(value=>value==="recurrence").length,1);
  const observed=providerSyncBaseline(f.task,f.events.get(activeId),f.events.get(masterId));
  assert.equal(f.mapped().syncBaseline.todoist.recurrence,observed.todoist.recurrence);
  assert.equal(f.mapped().syncBaseline.calendar.recurrence,observed.calendar.recurrence);
  assert.equal(f.mapped().projectCommentId,projectCommentId);
  assert.equal(f.comments.length,1);
});
test("finite repair readback mismatch does not commit a baseline or blindly roll back",async()=>{
  const f=await alreadyReboundFixture();
  const baseline=structuredClone(f.mapped().syncBaseline);
  let writes=0;
  f.todoist.upsertTask=async(payload,id)=>{
    assert.equal(id,taskId);
    writes+=1;
    f.task={...f.task,...payload,due:{...payload.due,date:"2026-12-29"}};
    return structuredClone(f.task);
  };
  await f.sync.process(f.delivery);
  assert.equal(writes,1,"no blind rollback overwrites the provider readback");
  assert.equal(f.task.due.date,"2026-12-29");
  assert.deepEqual(f.mapped().syncBaseline,baseline,"unverified provider state is not committed as baseline");
  assert.equal(f.audits.some(entry=>entry.action==="calendar_recurrence_rule_edit_readback_mismatch"),true);
});
test("finite repair rejects a predecessor version change after authority verification",async()=>{
  const f=await alreadyReboundFixture();
  const baseline=structuredClone(f.mapped().syncBaseline);
  const getEvent=f.calendar.getEvent.bind(f.calendar);
  let predecessorReads=0,taskWrites=0;
  f.calendar.getEvent=async id=>{
    const observed=await getEvent(id);
    if(id===oldId&&++predecessorReads===2) {
      f.events.set(oldId,{...f.events.get(oldId),etag:"predecessor-changed-after-authority"});
    }
    return observed;
  };
  f.todoist.upsertTask=async(payload,id)=>{
    taskWrites+=1;
    f.task={...f.task,...payload};
    return {...structuredClone(f.task),id};
  };
  await f.sync.process(f.delivery);
  assert.equal(taskWrites,0,"the final pre-write check must compare with the predecessor version authority verified");
  assert.deepEqual(f.mapped().syncBaseline,baseline,
    JSON.stringify({message:"no baseline commit follows stale predecessor evidence",writes:f.writes,audits:f.audits}));
});
test("finite snapshot repair uses the same predecessor version guard and rejects stale proof",async()=>{
  const f=await alreadyReboundFixture();
  const getEvent=f.calendar.getEvent.bind(f.calendar);
  let predecessorReads=0,taskWrites=0;
  f.calendar.getEvent=async id=>{
    const observed=await getEvent(id);
    if(id===oldId&&++predecessorReads===2) {
      f.events.set(oldId,{...f.events.get(oldId),etag:"snapshot-predecessor-changed-after-authority"});
    }
    return observed;
  };
  f.todoist.upsertTask=async(payload,id)=>{taskWrites+=1;f.task={...f.task,...payload};return {...f.task,id};};
  const baseline=structuredClone(f.mapped().syncBaseline);
  const result=await reconcileUnmappedCalendar(profile,f.state,async()=>({calendar:f.calendar,todoist:f.todoist}),
    new ReconciliationMutationBudget(10));
  assert.equal(taskWrites,0,"snapshot recovery must use the guarded series writer");
  assert.equal(result.conflicts,1,JSON.stringify({result,audits:f.audits}));
  assert.deepEqual(f.mapped().syncBaseline,baseline,"stale predecessor evidence cannot commit a baseline");
});
for(const [label,corrupt] of [
  ["stale predecessor cutoff",shared=>{shared.syncHistoryCutoff="2026-12-15";}],
  ["missing predecessor link",shared=>{delete shared.syncHistoryMasterId;}],
  ["malformed split version",shared=>{shared.syncSplitVersion="2";}],
  ["contradictory predecessor link",shared=>{shared.syncHistoryMasterId="other-master";}],
]) {
  test(`Phase B classification rejects ${label} without verified split lineage`,async()=>{
    const f=await alreadyReboundFixture();
    const master=f.events.get(masterId);
    corrupt(master.extendedProperties.shared);
    const outcome=await f.sync.preserveTodoistPhaseBNativeMaster(f.delivery,f.task,master,f.mapped(),f.todoist);
    assert.equal(outcome,"blocked");
    assert.deepEqual(f.writes,[]);
    assert.equal(f.audits.at(-1).action,"todoist_phase_b_native_identity_conflict");
    assert.equal(f.audits.at(-1).detail.reason,"split_lineage_not_verified");
  });
}
test("unrelated task-ID native series keeps ordinary Phase B classification",async()=>{
  const f=await alreadyReboundFixture();
  const master=f.events.get(masterId);
  const shared=master.extendedProperties.shared;
  delete shared.syncSplitVersion;
  delete shared.syncHistoryMasterId;
  delete shared.syncHistoryCutoff;
  const outcome=await f.sync.preserveTodoistPhaseBNativeMaster(f.delivery,f.task,master,f.mapped(),f.todoist);
  assert.equal(outcome,"unsupported");
  assert.equal(f.audits.at(-1).action,"todoist_recurrence_unsupported_rule");
  assert.deepEqual(f.writes,[]);
});
test("finite split authority rejects task-ID series without the exact split proof",async()=>{
  const f=await alreadyReboundFixture();
  const mapping=f.mapped(), master=f.events.get(masterId), occurrence=f.events.get(activeId);
  const recurrence=calendarOwnedTodoistRecurrence(master,await f.calendar.listInstances(masterId),"Europe/London");
  const evidence={profile,calendarId,projectId,predecessor:f.events.get(oldId),occurrence,recurrence,
    predecessorFuture:f.future,predecessorExceptions:f.exceptions,
    instances:await f.calendar.listInstances(masterId),mappings:[mapping],taskOwner:mapping,
    aliases:await f.calendar.listLinkedEventsByTodoistTaskId(taskId),timeZone:"Europe/London"};
  assert.equal(calendarFiniteSplitContinuationRepairAuthority(mapping,f.task,master,evidence),"repair");
  const rejects=[
    ["unrelated native series",{...evidence,predecessor:{...evidence.predecessor,
      extendedProperties:{shared:{}}}}],
    ["missing predecessor",{...evidence,predecessor:{...evidence.predecessor,id:"missing-predecessor"}}],
    ["ambiguous comment claims",{...evidence,mappings:[mapping,{...mapping,projectCommentId:"other-comment"}]}],
    ["foreign task owner",{...evidence,taskOwner:{...mapping,profile:"work"}}],
    ["competing Calendar alias",{...evidence,aliases:[...evidence.aliases,{id:"another-series",status:"confirmed"}]}],
    ["incomplete finite inventory",{...evidence,instances:evidence.instances.slice(1)}],
    ["moved current occurrence",{...evidence,occurrence:{...occurrence,start:{date:"2027-01-06"}}}],
    ["cross-profile Calendar correlation",{...evidence,predecessor:evidence.predecessor,
      occurrence:{...occurrence,extendedProperties:{shared:{syncProfile:"work"}}}}],
  ];
  for(const [label,changed] of rejects) {
    assert.equal(calendarFiniteSplitContinuationRepairAuthority(mapping,f.task,master,changed),"ambiguous",label);
  }
  assert.equal(calendarFiniteSplitContinuationRepairAuthority({...mapping,syncBaseline:undefined},f.task,master,evidence),
    "ambiguous","missing baseline");
  assert.equal(calendarFiniteSplitContinuationRepairAuthority(mapping,{...f.task,
    due:{...f.task.due,date:"2027-01-12"}},master,evidence),"ambiguous","independently advanced due");
  assert.equal(calendarFiniteSplitContinuationRepairAuthority(mapping,{...f.task,
    due:{...f.task.due,string:"every Wednesday"}},master,evidence),"ambiguous","independent recurrence edit");
  assert.deepEqual(f.writes,[]);
});
test("bounded future successor does not rebind before Todoist naturally reaches its first occurrence",async()=>{
  const f=fixture();
  f.task={...f.task,due:{...f.task.due,date:"2026-12-08"}};
  assert.equal(await f.run(),false);
  assert.deepEqual(f.writes,[]);
  assert.equal(f.mapped().masterEventId,oldId);
});
test("partial successor patch and lost comment write can resume without repeating successful writes",async()=>{
  const f=fixture();
  f.failAt=oldId;
  await assert.rejects(f.run(),/simulated provider failure/);
  assert.deepEqual(f.writes,[masterId]);
  f.failAt="comment";
  await assert.rejects(f.run(),/simulated provider failure/);
  assert.deepEqual(f.writes,[masterId,oldId,"task"]);
  f.failAt=undefined;
  assert.equal(await f.run(),true);
  assert.deepEqual(f.writes,[masterId,oldId,"task","comment"]);
  assert.equal(f.comments.length,1);
  assert.equal(f.mapped().masterEventId,masterId);
});
test("bounded continuation refuses an active occurrence beyond its UNTIL",async()=>{
  const f=fixture();
  f.setActiveDate("2027-03-23");
  f.task={...f.task,due:{...f.task.due,date:"2027-03-23"}};
  assert.equal(await f.run(),false);
  assert.deepEqual(f.writes,[]);
});
test("bounded continuation accepts the final in-range Tuesday and preserves its due date",async()=>{
  const f=fixture();
  f.setActiveDate("2027-03-16");
  f.task={...f.task,due:{...f.task.due,date:"2027-03-16"}};
  const due=structuredClone(f.task.due);
  assert.equal(await f.run(),true);
  assert.deepEqual(f.task.due,due);
  assert.deepEqual(f.events.get(masterId).recurrence,["RRULE:FREQ=WEEKLY;WKST=MO;UNTIL=20270319;BYDAY=TU"]);
});
for (const format of ["legacy-raw", "hash-only-v2"]) {
  test(`bounded continuation accepts the exact ${format} project comment without creating another comment`,async()=>{
    const f=fixture();
    if(format==="legacy-raw") {
      f.comments[0].content=f.comments[0].content.replace("todoist-calendar-sync:mapping:v2","todoist-calendar-sync:mapping:v1");
    } else {
      const payload=JSON.parse(f.comments[0].content.split("\n")[1]);
      delete payload.syncedTitle;
      delete payload.syncedDescription;
      payload.metadataBaseline={version:1,title:mirroredMetadataHash("title","School swimming"),
        description:mirroredMetadataHash("description","")};
      f.comments[0].content=`todoist-calendar-sync:mapping:v2\n${JSON.stringify(payload)}`;
    }
    f.refreshObservedMapping();
    assert.equal(await f.run(),true);
    assert.equal(f.comments.length,1);
    assert.equal(f.mapped().masterEventId,masterId);
  });
}
for(const [label,change] of [
  ["no independent split identity",f=>{delete f.events.get(masterId).extendedProperties.shared.taskId;delete f.events.get(masterId).extendedProperties.shared.syncTaskId;}],
  ["unbounded successor recurrence",f=>{f.events.get(masterId).recurrence=["RRULE:FREQ=WEEKLY;BYDAY=TU"]; }],
  ["overlapping old recurrence",f=>{f.events.get(oldId).recurrence=["RRULE:FREQ=WEEKLY;UNTIL=20261201;BYDAY=TU"];}],
  ["foreign task link",f=>{f.events.get(masterId).extendedProperties.shared.syncTaskId="another-task";}],
  ["conflicting alias",f=>{f.extraAliases.push({id:"unrelated-master",status:"confirmed"});}],
  ["duplicate project mapping",f=>{f.comments.push({...f.comments[0],id:"another-comment"});}],
  ["mapping revision changed",f=>{const m=f.mapped();f.comments[0].content=serializeMappingComment({...m,mappingRevision:22},projectId);}],
  ["concurrent Todoist description edit",f=>{f.task.description="Independent Todoist edit";}],
  ["sync control",f=>{f.blocked=true;}],
  ["old future exception",f=>{f.exceptions.push({id:"late-old-instance",status:"confirmed",recurringEventId:oldId,originalStartTime:{date:"2026-12-22"},start:{date:"2026-12-29"}});}],
]){
  test("weekly split repair refuses "+label,async()=>{const f=fixture();change(f);assert.equal(await f.run(),false);assert.deepEqual(f.writes,[]);});
}
