#!/usr/bin/env node
// One-off #510 maintenance only. Never called by a runtime or CI job.
// Dry-run by default; apply requires the hash of a fresh, identical inventory.
// Run while provider edits, E2E and other maintenance are quiescent.
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { profiles, googleCredentials, todoistToken } from "../dist/config.js";
import { GoogleCalendar, Todoist } from "../dist/providers.js";
import { buildProjectMappingIndex } from "../dist/mapping-comments.js";
import { StateRepository } from "../dist/repository.js";

const fields = ["activeInstanceId", "originalStart", "activeEffectiveStart",
  "calendarProgressVersion", "completedThroughOriginalStart"];
const sharedFields = ["syncActiveInstanceId", "syncOriginalStart",
  "syncActiveEffectiveStart", "syncProgressVersion", "syncCompletedThrough"];
const own = (x, k) => Object.hasOwn(x || {}, k);
const present = (x, keys) => keys.filter(k => own(x, k));
const strip = (x, keys) => Object.fromEntries(Object.entries(x || {}).filter(([k]) => !keys.includes(k)));
const canonical = x => Array.isArray(x) ? x.map(canonical) : x && typeof x === "object"
  ? Object.fromEntries(Object.keys(x).sort().map(k => [k, canonical(x[k])])) : x;
const equal = (a,b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
const hash = x => createHash("sha256").update(JSON.stringify(canonical(x))).digest("hex");
const fail = message => { throw new Error(message); };
const args = process.argv.slice(2);
const profile = args.find(a => a.startsWith("--profile="))?.slice(10);
const apply = args.find(a => a.startsWith("--apply="))?.slice(8);
const backup = args.find(a => a.startsWith("--backup="))?.slice(9);
if (!["antonio","home","work"].includes(profile) ||
    args.some(a => !/^--(profile|apply|backup)=.+$/.test(a)) ||
    new Set(args.map(a => a.split("=")[0])).size !== args.length ||
    (apply && (!/^[a-f0-9]{64}$/.test(apply) || !backup)))
  fail("Usage: --profile=antonio|home|work [--apply=<preview hash> --backup=<new local file>]");
const table = process.env.STATE_TABLE_NAME;
if (table !== "todoist-calendar-sync-state-production") fail("Explicit production state table required");
const cfg = profiles[profile];
const state = new StateRepository();
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const calendar = new GoogleCalendar(await googleCredentials(profile), cfg.calendarId);
const todoist = new Todoist(await todoistToken(profile));
const getRow = async Key => (await ddb.send(new GetCommand({TableName:table, Key, ConsistentRead:true}))).Item;
const getKey = row => ({pk:row.pk,sk:row.sk});
const currentTask = t => t && t.project_id === cfg.todoistProjectId && t.due?.is_recurring
  && !t.is_deleted && !t.is_completed && !t.completed_at;
const schedule = e => ({id:e.id, status:e.status, summary:e.summary, description:e.description,
  start:e.start,end:e.end,recurrence:e.recurrence,recurringEventId:e.recurringEventId,
  originalStartTime:e.originalStartTime,private:e.extendedProperties?.private});
const stableTask = t => ({id:t.id, project_id:t.project_id, updated_at:t.updated_at,
  due:t.due, content:t.content,description:t.description,is_completed:t.is_completed,
  is_deleted:t.is_deleted,completed_at:t.completed_at});
const stableRow = (row,p) => row && row.profile===profile && row.taskId===p.taskId &&
  row.eventId===p.masterEventId && row.masterEventId===p.masterEventId &&
  row.seriesId===p.seriesId && !own(row,"expiresAt") && !own(row,"completedAt");
const stableMaster = (e,p) => {
  const s=e?.extendedProperties?.shared || {};
  return e?.id===p.masterEventId && e.status==="confirmed" && !e.recurringEventId &&
    e.recurrence?.length && e.etag && s.syncHistoryOnly!=="true" &&
    s.syncSchemaVersion==="2" && s.syncProfile===profile && s.syncCalendarId===cfg.calendarId &&
    s.taskId===p.taskId && s.syncTaskId===p.taskId && s.syncEventId===e.id &&
    s.syncMasterEventId===e.id && s.syncSeriesId===p.seriesId &&
    (p.seriesId===p.taskId || p.seriesId===(e.iCalUID || e.id));
};
const claims = (index,p) => index.parsed.filter(({payload:q}) =>
  q.taskId===p.taskId || q.eventId===p.masterEventId ||
  q.masterEventId===p.masterEventId || q.seriesId===p.seriesId);
const ambiguous = (index,p) => index.malformed.some(({comment}) =>
  [p.taskId,p.masterEventId,p.seriesId].some(id => id && comment.content?.includes(id)));
async function idle() {
  if ((await state.getReconciliationState(profile))?.pending || !await state.mutationAllowed(profile))
    fail("Profile reconciliation pending or mutation circuit open");
}
async function inventory() {
  await idle();
  const [comments,events,tasks,links] = await Promise.all([
    todoist.listProjectComments(cfg.todoistProjectId,true),
    calendar.listAllEventsForErasureAudit(),
    todoist.listTasks(cfg.todoistProjectId),
    state.listRecurrenceLinks(profile),
  ]);
  const index=buildProjectMappingIndex(comments);
  const masters=events.filter(e=>e.recurrence?.length && !e.recurringEventId);
  const candidates=[], skipped=[];
  const matched=new Set();
  const skip=(p,reason)=>skipped.push({taskId:p.taskId,masterEventId:p.masterEventId,reason});
  for (const entry of index.parsed) {
    const p=entry.payload;
    if (!p.masterEventId || !p.seriesId) continue;
    const master=masters.find(e=>e.id===p.masterEventId);
    const task=tasks.find(t=>t.id===p.taskId);
    const link=links.find(l=>l.seriesId===p.seriesId);
    const legacyComment=present(p,fields), legacyMaster=present(master?.extendedProperties?.shared,sharedFields);
    const keys=[{pk:"TASK#"+profile+"#"+p.taskId,sk:"MAP"},
      {pk:"EVENT#"+profile+"#"+p.masterEventId,sk:"MAP"},
      {pk:"TASKOWNER#"+p.taskId,sk:"MAP"},
      {pk:"RECURRENCE#"+profile+"#"+p.seriesId,sk:"STATE"}];
    // Only exact canonical v2 live pairs are eligible; terminal and old
    // instance-keyed records need separate identity/retention assessment.
    if (p.schemaVersion!==2 || p.profile!==profile || p.projectId!==cfg.todoistProjectId ||
        p.calendarId!==cfg.calendarId || p.eventId!==p.masterEventId ||
        !currentTask(task) || !stableMaster(master,p) || claims(index,p).length!==1 ||
        ambiguous(index,p) ||
        masters.filter(e=>e.status!=="cancelled" && e.extendedProperties?.shared?.taskId===p.taskId).length!==1) {
      if (legacyComment.length || legacyMaster.length || present(link,fields).length) skip(p,"unverified_or_noncanonical_pair");
      continue;
    }
    const rows=(await Promise.all(keys.map(getRow))).filter(Boolean);
    const eligibleRows=rows.filter(row=>stableRow(row,p) && present(row,fields).length);
    for(const row of rows) if(present(row,fields).length && !stableRow(row,p))
      skipped.push({pk:row.pk,sk:row.sk,reason:"noncanonical_or_terminal_state"});
    if (!legacyComment.length && !legacyMaster.length && !eligibleRows.length) continue;
    if(await state.syncBlocked(profile,{taskId:p.taskId,eventId:p.masterEventId})){
      skip(p,"sync_control_blocked");continue;
    }
    matched.add(master.id); matched.add(p.seriesId);
    candidates.push({p,comment:entry.comment,master,task:stableTask(task),rows:eligibleRows,
      legacyComment,legacyMaster});
  }
  for(const e of masters) if(present(e.extendedProperties?.shared,sharedFields).length && !matched.has(e.id))
    skipped.push({masterEventId:e.id,reason:"legacy_master_without_eligible_pair"});
  for(const row of links) if(present(row,fields).length && !matched.has(row.seriesId))
    skipped.push({pk:row.pk,sk:row.sk,seriesId:row.seriesId,reason:"legacy_link_without_eligible_pair"});
  candidates.sort((a,b)=>a.p.taskId.localeCompare(b.p.taskId));
  // Bind the preview to all exact original values that may be changed.
  const fingerprint=hash(candidates.map(c=>({p:c.p,commentId:c.comment.id,content:c.comment.content,
    etag:c.master.etag,schedule:schedule(c.master),shared:c.master.extendedProperties?.shared,
    task:c.task,rows:c.rows})));
  return {candidates,skipped,fingerprint,counts:{comments:comments.length,masters:masters.length,
    tasks:tasks.length,recurrenceLinks:links.length,malformed:index.malformed.length}};
}
async function cleanRow(row) {
  const remove=present(row,fields);
  const names={},values={},conditions=[];
  const guard=[...new Set(["profile","taskId","eventId","masterEventId","seriesId","updatedAt",
    "expiresAt","completedAt",...fields])];
  for(const [i,k] of guard.entries()){
    const n="#g"+i; names[n]=k;
    if(own(row,k)){const v=":g"+i;values[v]=row[k];conditions.push(n+" = "+v);}
    else conditions.push("attribute_not_exists("+n+")");
  }
  const removal=remove.map((k,i)=>{const n="#r"+i;names[n]=k;return n;});
  await ddb.send(new UpdateCommand({TableName:table,Key:getKey(row),
    UpdateExpression:"REMOVE "+removal.join(", "),
    ConditionExpression:"attribute_exists(pk) AND "+conditions.join(" AND "),
    ExpressionAttributeNames:names,ExpressionAttributeValues:values}));
  const after=await getRow(getKey(row));
  if(!equal(after,strip(row,fields)))fail("DynamoDB readback changed more than obsolete fields");
}
const plan=await inventory();
const summary={profile,mode:apply?"apply":"preview",fingerprint:plan.fingerprint,
  counts:plan.counts,candidates:plan.candidates.map(c=>({taskId:c.p.taskId,masterEventId:c.p.masterEventId,
    commentId:c.comment.id,commentFields:c.legacyComment,calendarFields:c.legacyMaster,
    stateRows:c.rows.map(r=>({pk:r.pk,sk:r.sk,fields:present(r,fields)}))})),skipped:plan.skipped};
console.log(JSON.stringify(summary,null,2));
if(apply){
  if(apply!==plan.fingerprint)fail("Inventory changed; generate a new preview");
  // Backup exact before-images locally, not in public CI logs/artifacts.
  await writeFile(backup,JSON.stringify(plan.candidates,null,2),{flag:"wx",mode:0o600});
  for(const c of plan.candidates){
    await idle();
    const p=c.p;
    const [task,master,comment,comments,...rows]=await Promise.all([
      todoist.getTask(p.taskId),calendar.getEvent(p.masterEventId),todoist.getComment(c.comment.id),
      todoist.listProjectComments(cfg.todoistProjectId,true),...c.rows.map(r=>getRow(getKey(r)))]);
    const index=buildProjectMappingIndex(comments);
    if(!currentTask(task)||!equal(stableTask(task),c.task)||!stableMaster(master,p)||
      master.etag!==c.master.etag||comment.content!==c.comment.content||
      claims(index,p).length!==1||ambiguous(index,p)||
      !equal(rows,c.rows)||await state.syncBlocked(profile,{taskId:p.taskId,eventId:p.masterEventId}))
      fail("Pair changed before apply: "+p.taskId);
    if(c.legacyMaster.length){
      await calendar.updateSharedEventPropertiesIfUnchanged(master.id,master.etag,
        Object.fromEntries(c.legacyMaster.map(k=>[k,null])));
      const after=await calendar.getEvent(master.id);
      if(!equal(schedule(after),schedule(master))||
        !equal(after.extendedProperties?.shared,strip(master.extendedProperties?.shared,sharedFields)))
        fail("Calendar readback mismatch: "+p.taskId);
    }
    if(c.legacyComment.length){
      // Todoist has no atomic If-Match for comments: exact reread, quiescent
      // maintenance window and immediate readback are mandatory.
      const live=await todoist.getComment(c.comment.id);
      if(live.content!==c.comment.content)fail("Comment changed during apply: "+p.taskId);
      const marker=c.comment.content.split(/\r?\n/)[0];
      const next=marker+"\n"+JSON.stringify(strip(p,fields));
      await todoist.updateComment(c.comment.id,next);
      if((await todoist.getComment(c.comment.id)).content!==next)fail("Comment readback mismatch: "+p.taskId);
    }
    for(const row of c.rows) await cleanRow(row);
    const finalTask=await todoist.getTask(p.taskId);
    if(!equal(stableTask(finalTask),c.task))fail("Task changed during cleanup: "+p.taskId);
    console.log(JSON.stringify({event:"pair_verified",profile,taskId:p.taskId,masterEventId:p.masterEventId}));
  }
  const after=await inventory();
  console.log(JSON.stringify({event:"cleanup_verified",profile,remainingEligible:after.candidates.length,
    skipped:after.skipped},null,2));
  if(after.candidates.length)process.exitCode=2;
}
