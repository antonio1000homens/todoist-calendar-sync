import assert from "node:assert/strict";
import test from "node:test";
import { profiles } from "../dist/config.js";
import { MAPPING_COMMENT_MARKER } from "../dist/mapping-comments.js";
import { Synchronizer } from "../dist/sync.js";

const projectId="test-home-project";
const task={id:"phase-b-new-task",content:"Quarterly review",description:"",project_id:projectId,
  updated_at:"2026-11-09T11:59:00Z",due:{date:"2027-01-10",is_recurring:true,string:"every quarter"}};
function eventInstance(id,date,masterId="phase-b-master") {
  const next=new Date(`${date}T00:00:00Z`); next.setUTCDate(next.getUTCDate()+1);
  return {id,status:"confirmed",summary:task.content,description:task.description,
    recurringEventId:masterId,originalStartTime:{date},start:{date},end:{date:next.toISOString().slice(0,10)},
    extendedProperties:{shared:{taskId:task.id,syncRecurrenceOwner:"todoist"}}};
}
class State {
  constructor(){this.mapping=undefined;this.audits=[];this.mutations=0;this.links=[];this.completed=[];}
  async isRetired(){return false;}
  async getMappingByTaskAnyProfile(){return this.mapping;}
  async getMappingByTask(){return this.mapping;}
  async getCalendarProjectionTombstone(){return undefined;}
  async getCancelledAnnualRecoveryReceipt(){return undefined;}
  async syncBlocked(){return false;}
  async acceptTaskVersion(){return true;}
  async mutationAllowed(){return true;}
  async putMapping(mapping){this.mapping=structuredClone(mapping);}
  async deleteMapping(){this.mapping=undefined;}
  async putRecurrenceLink(link){this.links.push(structuredClone(link));}
  async deleteRecurrenceLink(){}
  async deleteCalendarProjectionTombstone(){}
  async listCompletedCalendarProjectionsByTask(){return [];}
  async putCompletedCalendarProjection(projection){this.completed.push(structuredClone(projection));}
  async getCompletedCalendarProjectionByEvent(_profile,eventId){return this.completed.find(x=>x.eventId===eventId);}
  async recordMutation(){this.mutations++;}
  async recordRecurrence(){}
  async audit(_profile,action,detail){this.audits.push({action,detail});}
}
function setup({exception=false, lookupExisting=false, missingVersion=false,
  changedBeforeRollback=false, rollbackFailure=false, createdConflict=false,
  unconfirmedCreation=false, delayedInstancesOnce=false, loseFirstMappingResponse=false,
  sourceTask=task, eventName="item:added"}={}){
  const state=new State(), instances=["2027-01-10","2027-04-10","2027-07-10"].map((d,i)=>eventInstance(`phase-b-instance-${i}`,d));
  const projectComments=[];
  let mappingResponseLost=false;
  const master={id:"phase-b-master",etag:"etag-1",status:"confirmed",summary:task.content,description:task.description,
    start:{date:"2027-01-10"},end:{date:"2027-01-11"},recurrence:["RRULE:FREQ=MONTHLY;INTERVAL=3"],
    extendedProperties:{shared:{taskId:task.id,syncRecurrenceOwner:"todoist",todoistRecurrence:"every quarter",
      todoistAnchorStart:"2027-01-10",todoistAnchorEnd:"2027-01-11",todoistAnchorAllDay:"true",
      todoistAnchorTimeZone:"Europe/London",todoistPhaseBVersion:"1"}}};
  const events=new Map([[master.id,master]]), creates=[], upserts=[], deletes=[];
  let instanceListings=0;
  let taskExists=true;
  const calendar={
    async listDelta(){return {items:[]};},
    async findByTodoistTaskId(){return lookupExisting ? [...events.values()].find(
      e=>e.extendedProperties?.shared?.taskId===task.id) : undefined;},
    async getTimeZone(){return "Europe/London";},
    async getEvent(id){const e=events.get(id)||instances.find(item=>item.id===id);if(!e){const err=new Error("missing");err.status=404;throw err;}
      if(!events.has(id)&&e.recurringEventId){
        const masterId=[...events.values()].filter(item=>item.recurrence?.length).at(-1)?.id||e.recurringEventId;
        return {...structuredClone(e),recurringEventId:masterId};
      }
      return structuredClone(e);},
    async ensureTaskCorrelation(id,taskId,_expectedTaskId,mapping){
      const current=events.get(id);
      const shared={...(current.extendedProperties?.shared||{}),taskId,syncSchemaVersion:"2",
        syncProfile:"home",syncCalendarId:profiles.home.calendarId,syncTaskId:taskId,syncEventId:id,
        syncSeriesId:mapping.seriesId,syncMasterEventId:mapping.masterEventId,
        syncActiveInstanceId:mapping.activeInstanceId,syncOriginalStart:mapping.originalStart,
        syncActiveEffectiveStart:mapping.activeEffectiveStart,syncProgressVersion:"1"};
      const updated={...current,extendedProperties:{...current.extendedProperties,shared}};
      events.set(id,updated);return structuredClone(updated);
    },
    async createTodoistPhaseBNativeMasterOnce(e){
      creates.push(structuredClone(e));
      if(events.has(e.id)) return {event:structuredClone(events.get(e.id)),created:false};
      events.set(e.id,{...structuredClone(e),etag:"etag-1",status:"confirmed"});
      const creationReadback=structuredClone(events.get(e.id));
      if(missingVersion) delete events.get(e.id).extendedProperties.shared.todoistPhaseBVersion;
      if(unconfirmedCreation) throw new Error("connection dropped after POST");
      return {event:creationReadback,created:!createdConflict};
    },
    async listInstancesInWindow(masterId){
      instanceListings++;
      if(delayedInstancesOnce&&instanceListings===1)return [];
      return instances.map(x=>({...structuredClone(x),recurringEventId:masterId}));
    },
    async listInstances(masterId){return instances.map(x=>({...structuredClone(x),recurringEventId:masterId}));},
    async listExplicitSeriesExceptions(){return exception?[{id:"unexpected-exception",recurringEventId:"unused",status:"cancelled"}]:[];},
    async upsertEvent(e){upserts.push(structuredClone(e));return {...structuredClone(e),id:"rolling-event",status:"confirmed"};},
    async deleteEvent(id){deletes.push(id);events.delete(id);},
    async deleteEventIfUnchanged(id,etag){
      const current=events.get(id);
      if(changedBeforeRollback&&current)current.etag="user-edit-etag";
      if(rollbackFailure||!current||current.etag!==etag){
        const e=new Error("Calendar ETag conflict");e.status=412;throw e;
      }
      deletes.push(id);events.delete(id);
    },
    async patchEventMetadataIfUnchanged(id,etag,metadata){const saved=events.get(id);assert.equal(etag,saved.etag);Object.assign(saved,metadata);saved.etag="etag-2";return structuredClone(saved);},
  };
  const todoist={
    async listProjectComments(){return projectComments.map(comment=>structuredClone(comment));},
    async upsertProjectComment(projectId,content,existingId){
      const id=existingId||`mapping-${projectComments.length+1}`;
      const comment={id,project_id:projectId,content};
      const index=projectComments.findIndex(value=>value.id===id);
      if(index<0)projectComments.push(comment);else projectComments[index]=comment;
      const [marker,payload]=content.split("\n");
      if(marker===MAPPING_COMMENT_MARKER)state.mapping=JSON.parse(payload);
      if(loseFirstMappingResponse&&!mappingResponseLost&&marker===MAPPING_COMMENT_MARKER){
        mappingResponseLost=true;
        throw new TypeError("connection dropped after mapping comment commit");
      }
      return structuredClone(comment);
    },
    async updateComment(commentId,content){
      const index=projectComments.findIndex(value=>value.id===commentId);
      if(index<0)throw new Error("missing mapping comment");
      projectComments[index]={...projectComments[index],content};
      state.mapping=JSON.parse(content.split("\n")[1]);
      return structuredClone(projectComments[index]);
    },
    async getComment(id){const found=projectComments.find(value=>value.id===id);if(!found)throw Object.assign(new Error("missing"),{status:404});return structuredClone(found);},
    async deleteComment(id){const index=projectComments.findIndex(value=>value.id===id);if(index>=0)projectComments.splice(index,1);},
    async findLegacyTaskComment(){return undefined;},
    async getTask(){if(!taskExists)throw Object.assign(new Error("missing task"),{status:404});return structuredClone(sourceTask);},
    async getTimeZone(){return "Europe/London";},
  };
  const sync=new Synchronizer(state,undefined,async()=>({calendar,todoist}));
  const delivery={id:"phase-b-item-added",kind:"todoist",profile:"home",mode:"aws",receivedAt:"2026-11-09T12:00:00Z",
    headers:{},body:JSON.stringify({event_name:eventName,event_data:task})};
  return {state,calendar,sync,delivery,creates,upserts,deletes,events,projectComments,
    deleteSourceTask(){taskExists=false;}};
}
function withGate(_enabled,fn){const old=process.env.TODOIST_CALENDAR_SYNC_PHASE_B_NATIVE_ENABLED;
  delete process.env.TODOIST_CALENDAR_SYNC_PHASE_B_NATIVE_ENABLED;
  return Promise.resolve().then(fn).finally(()=>{if(old===undefined)delete process.env.TODOIST_CALENDAR_SYNC_PHASE_B_NATIVE_ENABLED;else process.env.TODOIST_CALENDAR_SYNC_PHASE_B_NATIVE_ENABLED=old;});}

test("verified new all-day quarterly item creates one native master and repeat webhook preserves it",()=>withGate(true,async()=>{
  const f=setup();
  await f.sync.process(f.delivery);
  assert.equal(f.creates.length,1);
  assert.equal(f.upserts.length,0);
  assert.equal(f.state.mapping.recurrenceOwner,undefined);
  assert.equal(f.state.mapping.todoistPhaseBVersion,1);
  assert.equal(f.state.mapping.masterEventId,f.creates[0].id);
  assert.equal(f.state.audits.at(-1).action,"todoist_phase_b_native_calendar_created");
  await f.sync.process({...f.delivery,id:"replay-item-added"});
  assert.equal(f.creates.length,1,"repeat delivery must not create a second Calendar master");
  assert.equal(f.upserts.length,0,"repeat delivery must not replace the native master with a rolling event");
  assert.equal(f.state.audits.at(-1).action,"todoist_phase_b_existing_series_preserved");
  task.due={...task.due,date:"2027-04-10"};
  task.updated_at="2027-01-10T09:00:00Z";
  await f.sync.process({...f.delivery,id:"advanced-quarter-item-added"});
  assert.equal(f.creates.length,1,"an advanced due date must keep the original Calendar master");
  assert.equal(f.upserts.length,0);
  assert.equal(f.state.mapping.masterEventId,f.creates[0].id);
  assert.equal(f.state.mapping.activeInstanceId,undefined);
  assert.equal(f.state.mapping.originalStart,undefined);
  assert.deepEqual(f.creates[0].recurrence,["RRULE:FREQ=MONTHLY;INTERVAL=3"]);
  task.due={...task.due,date:"2027-01-10"};
  task.updated_at="2026-11-09T11:59:00Z";
}));

test("delayed Calendar occurrence visibility preserves deterministic master and retry finishes mapping",()=>withGate(true,async()=>{
  const f=setup({delayedInstancesOnce:true});
  // The fixture's pre-existing master belongs to a separate test path; this
  // case starts with no Calendar counterpart to the newly created task.
  f.events.delete("phase-b-master");

  await assert.rejects(f.sync.process(f.delivery),/needs retry/);
  const deterministicId=f.creates[0].id;
  assert.equal(f.events.has(deterministicId),true,"do not delete a valid master when its instances are not visible yet");
  assert.deepEqual(f.deletes,[]);
  assert.equal(f.state.mapping,undefined,"do not acknowledge a half-correlated pair");

  await f.sync.process({...f.delivery,id:"retry-after-delayed-instance-visibility"});
  assert.equal(f.creates.length,2);
  assert.equal(f.creates[1].id,deterministicId,"retry must address the same Calendar master");
  assert.equal(f.state.mapping?.masterEventId,deterministicId);
  assert.equal(f.projectComments.filter(comment=>comment.content.startsWith(MAPPING_COMMENT_MARKER)).length,1);
  assert.ok(f.state.audits.some(entry=>entry.action==="todoist_phase_b_native_calendar_created"));
}));

test("recurring create retries a committed mapping comment after its response is lost",()=>withGate(true,async()=>{
  const f=setup({loseFirstMappingResponse:true});
  f.events.delete("phase-b-master");

  await assert.rejects(f.sync.process(f.delivery),/mapping readback needs retry/);
  const deterministicId=f.creates[0].id;
  const machineComments=()=>f.projectComments.filter(comment=>comment.content.startsWith(MAPPING_COMMENT_MARKER));
  assert.equal(f.events.has(deterministicId),true);
  assert.equal(machineComments().length,1,"the first delivery committed a single machine mapping before losing its response");

  await f.sync.process({...f.delivery,id:"retry-after-mapping-comment-response-loss"});

  assert.ok(f.creates.every(event=>event.id===deterministicId),"redelivery must reuse the deterministic master identity");
  assert.equal([...f.events.values()].filter(event=>event.extendedProperties?.shared?.taskId===task.id
    &&event.extendedProperties?.shared?.todoistPhaseBVersion==="1").length,1);
  assert.equal(machineComments().length,1,"redelivery must retain exactly one verified mapping comment");
  const payload=JSON.parse(machineComments()[0].content.split("\n")[1]);
  assert.equal(payload.taskId,task.id);
  assert.equal(payload.masterEventId,deterministicId);
  assert.ok(f.state.audits.some(entry=>entry.action==="todoist_phase_b_native_calendar_created"
    ||entry.action==="todoist_phase_b_existing_series_preserved"));
}));

test("supported recurrence uses native Calendar creation without a feature flag",()=>withGate(false,async()=>{
  const f=setup();
  await f.sync.process(f.delivery);
  assert.equal(f.creates.length,1);
  assert.equal(f.upserts.length,0);
  assert.equal(f.state.mapping.recurrenceOwner,undefined);
  assert.equal(f.state.mapping.todoistPhaseBVersion,1);
  assert.equal(f.state.audits.at(-1).action,"todoist_phase_b_native_calendar_created");
}));
test("an unverified native recurrence remains intact with a nonblocking unsupported diagnostic",()=>withGate(true,async()=>{
  const f=setup();
  await f.sync.process(f.delivery);
  const masterId=f.state.mapping.masterEventId;
  const before=structuredClone(f.events.get(masterId));
  const mappingBefore=structuredClone(f.state.mapping);
  f.events.get(masterId).recurrence=["RRULE:FREQ=DAILY"];

  await f.sync.process({...f.delivery,id:"unsupported-native-series-rule"});

  assert.equal(f.creates.length,1);
  assert.equal(f.upserts.length,0);
  assert.deepEqual(f.events.get(masterId),{...before,recurrence:["RRULE:FREQ=DAILY"]});
  assert.deepEqual(f.state.mapping,mappingBefore);
  assert.equal(f.projectComments.length,1);
  const diagnostic=f.state.audits.at(-1);
  assert.equal(diagnostic.action,"todoist_recurrence_unsupported_rule");
  assert.equal(diagnostic.detail.nonBlocking,true);
  assert.equal(diagnostic.detail.existingMirrorPreserved,true);
  assert.equal(diagnostic.detail.outcome,"source_left_unchanged");
}));
test("supported recurring item:updated self-heals a missing Calendar counterpart exactly once",()=>withGate(true,async()=>{
  const repaired={...task,updated_at:"2026-11-09T11:59:30Z"};
  const f=setup({sourceTask:repaired,eventName:"item:updated"});
  f.delivery.body=JSON.stringify({event_name:"item:updated",event_data:repaired,
    event_data_extra:{update_intent:"item_updated"}});
  await f.sync.process(f.delivery);
  assert.equal(f.creates.length,1);
  assert.equal(f.creates[0].start.date,"2027-01-10");
  assert.equal(f.creates[0].recurrence[0],"RRULE:FREQ=MONTHLY;INTERVAL=3");
  assert.equal(f.state.mapping.taskId,repaired.id);
  assert.equal(f.state.audits.at(-1).action,"todoist_phase_b_native_calendar_created");
  await f.sync.process({...f.delivery,id:"repair-reconciliation-replay"});
  assert.equal(f.creates.length,1,"repeated repair must reuse the verified provider pair");
}));

test("completion-relative recurrence is not flattened into a one-off Calendar event",()=>withGate(true,async()=>{
  const source={...task,due:{date:"2027-01-10",is_recurring:true,string:"every! 2 years"}};
  const f=setup({sourceTask:source});
  await f.sync.process({...f.delivery,id:"unsupported-new-recurrence",body:JSON.stringify({
    event_name:"item:added",event_data:source,
  })});
  assert.equal(f.creates.length,0);
  assert.equal(f.upserts.length,0);
  assert.equal(f.events.size,1,"no standalone or alternate Calendar mirror is created");
  assert.equal(f.state.mapping,undefined);
  assert.ok(f.state.audits.some(x=>x.action==="todoist_recurrence_unsupported_rule"
    && x.detail.outcome==="source_left_unchanged"));
}));

test("provider exception after create deletes only the uncommitted deterministic master",()=>withGate(true,async()=>{
  const f=setup({exception:true});
  await assert.rejects(f.sync.process(f.delivery),/Calendar native write needs retry/);
  assert.equal(f.creates.length,1);
  assert.deepEqual(f.deletes,[f.creates[0].id]);
  assert.equal(f.events.has(f.creates[0].id),false);
  assert.equal(f.state.mapping,undefined);
  assert.equal(f.state.mutations,2,"both the create and rollback delete are counted");
  assert.equal(f.state.audits.at(-1).detail.reason,"exception_inventory_not_empty");
}));

test("ordinary Todoist deletion still deletes the tagged native Calendar series",()=>withGate(true,async()=>{
  const f=setup();
  await f.sync.process(f.delivery);
  const masterId=f.state.mapping.masterEventId;
  f.deleteSourceTask();
  await f.sync.process({...f.delivery,id:"delete-native-task",body:JSON.stringify({
    event_name:"item:deleted",event_data:task,
  })});
  assert.equal(f.events.has(masterId),false);
  assert.equal(f.projectComments.some(comment=>comment.content.startsWith(MAPPING_COMMENT_MARKER)),false);
  assert.ok(f.state.audits.some(x=>x.action==="todoist_deleted_calendar_recurrence_projection"));
}));

test("mapping loss rediscovers the tagged master and restores exact provider correlation",()=>withGate(true,async()=>{
  const f=setup({lookupExisting:true});
  // Do not rely on a durable mapping: provider master is the independent proof.
  await f.sync.process({...f.delivery,id:"provider-native-recovery",
    body:JSON.stringify({event_name:"item:updated",event_data:task})});
  assert.equal(f.creates.length,0);
  assert.equal(f.upserts.length,0,"never flatten a tagged provider master");
  assert.equal(f.state.mapping?.taskId,task.id);
  assert.equal(f.state.mapping?.seriesId,task.id);
  assert.equal(f.state.mapping?.masterEventId,"phase-b-master");
}));

test("exact Calendar series IDs restore the project mapping without a phase owner marker",()=>withGate(true,async()=>{
  const f=setup({lookupExisting:true});
  const shared=f.events.get("phase-b-master").extendedProperties.shared;
  delete shared.todoistPhaseBVersion;
  shared.syncSchemaVersion="2";
  shared.syncTaskId=task.id;
  shared.syncSeriesId=task.id;
  shared.syncEventId="phase-b-master";
  shared.syncMasterEventId="phase-b-master";
  delete shared.syncRecurrenceOwner;

  await f.sync.process({...f.delivery,id:"phase-owner-marker-lost",body:JSON.stringify({
    event_name:"item:updated",event_data:task,
  })});

  assert.equal(f.creates.length,0);
  assert.equal(f.upserts.length,0);
  assert.equal(f.state.mapping?.taskId,task.id);
  assert.equal(f.state.mapping?.seriesId,task.id);
  assert.equal(f.state.mapping?.masterEventId,"phase-b-master");
  assert.equal(f.projectComments.filter(comment=>comment.content.startsWith(MAPPING_COMMENT_MARKER)).length,1);
  assert.ok(f.state.audits.some(entry=>entry.action==="todoist_calendar_series_correlation_recovered"));
}));

test("initial native readback without version marker never commits a mapping",()=>withGate(true,async()=>{
  const f=setup({missingVersion:true});
  await assert.rejects(f.sync.process(f.delivery),/Calendar native write needs retry/);
  assert.equal(f.state.mapping,undefined);
  assert.equal(f.upserts.length,0);
  assert.deepEqual(f.deletes,[f.creates[0].id]);
  assert.equal(f.state.audits.at(-1).detail.reason,"master_identity_or_anchor_drift");
}));

test("rollback is ETag conditional and retries a user-edited deterministic master without blocking",()=>withGate(true,async()=>{
  const f=setup({exception:true,changedBeforeRollback:true});
  await assert.rejects(f.sync.process(f.delivery),/Calendar native write needs retry/);
  assert.deepEqual(f.deletes,[]);
  assert.equal(f.events.has(f.creates[0].id),true);
  assert.equal(f.state.mapping,undefined);
  await assert.rejects(f.sync.process({...f.delivery,id:"replayed-after-failed-rollback"}),/Calendar native write needs retry/);
  assert.equal(f.creates.length,2,"retry reads the same deterministic event ID");
  assert.equal(f.upserts.length,0);
  assert.equal(f.state.audits.at(-1).action,"todoist_phase_b_native_write_retryable");
  assert.equal(f.events.has(f.creates[0].id),true,"the edited provider object remains intact");
}));

test("failed rollback and uncertain POST remain retryable without adopting a mismatched master",()=>withGate(true,async()=>{
  for(const options of [{exception:true,rollbackFailure:true},{exception:true,createdConflict:true},
    {unconfirmedCreation:true}]){
    const f=setup(options);
    await assert.rejects(f.sync.process(f.delivery));
    assert.equal(f.state.mapping,undefined);
    assert.deepEqual(f.deletes,[]);
    assert.ok(f.state.audits.some(x=>x.action==="todoist_phase_b_native_write_retryable"
      || x.action==="todoist_phase_b_native_create_retryable"));
  }
}));

