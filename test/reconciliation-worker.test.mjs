import assert from 'node:assert/strict';
import test from 'node:test';
import { SQSClient } from '@aws-sdk/client-sqs';
import { boundedBudgetContinuation, ensureReconciliationGeneration, processReconciliation } from '../dist/worker.js';
import { SnapshotReconciler } from '../dist/reconciliation.js';

test('legacy reconciliation deliveries enter the automatic pipeline with a retry-stable generation', () => {
  const legacy = {
    id: 'legacy-reconcile-message-1', kind: 'reconcile', profile: 'home', mode: 'aws',
    headers: {}, body: '', receivedAt: '2026-11-26T00:00:00.000Z',
  };
  const first = ensureReconciliationGeneration(legacy);
  const retry = ensureReconciliationGeneration(legacy);
  assert.equal(first.reconcile.reason, 'manual');
  assert.match(first.reconcile.generation, /^legacy-home-[a-f0-9]{24}$/);
  assert.equal(retry.reconcile.generation, first.reconcile.generation);
  assert.equal(ensureReconciliationGeneration({ ...legacy, reconcile: {
    reason: 'scheduled', generation: 'existing-generation',
  } }).reconcile.generation, 'existing-generation');
});

test('Calendar continuations keep increasing after mapped/unmapped chunk IDs', async (t) => {
  const previousQueue = process.env.QUEUE_URL;
  const previousLimit = process.env.TODOIST_CALENDAR_SYNC_RECONCILIATION_CANDIDATE_LIMIT;
  process.env.QUEUE_URL = 'https://sqs.example.test/sync.fifo';
  process.env.TODOIST_CALENDAR_SYNC_RECONCILIATION_CANDIDATE_LIMIT = '2';
  t.after(() => {
    if (previousQueue === undefined) delete process.env.QUEUE_URL;
    else process.env.QUEUE_URL = previousQueue;
    if (previousLimit === undefined) delete process.env.TODOIST_CALENDAR_SYNC_RECONCILIATION_CANDIDATE_LIMIT;
    else process.env.TODOIST_CALENDAR_SYNC_RECONCILIATION_CANDIDATE_LIMIT = previousLimit;
  });
  const queued = [];
  t.mock.method(SQSClient.prototype, 'send', async (command) => {
    queued.push(JSON.parse(command.input.MessageBody));
    return {};
  });
  const mapped = t.mock.method(SnapshotReconciler.prototype, 'reconcile', async () => ({ counts: { scanned: 2 } }));
  const aggregate = {};
  const completed = [];
  const state = {
    async beginReconciliation() { return true; },
    async mutationAllowed() { return true; },
    async markReconciliationEnqueued() {},
    async audit() {},
    async addReconciliationProgress(_profile, _generation, counts) {
      for (const [key, count] of Object.entries(counts)) aggregate[key] = (aggregate[key] || 0) + count;
    },
    async getReconciliationState() { return { result: aggregate }; },
    async completeReconciliation(...args) { completed.push(args); },
  };
  const clients = async () => ({
    calendar: { async listDelta() { return { items: Array.from({ length: 5 }, (_, i) => ({ id: `event-${i}`, status: 'cancelled' })) }; } },
    todoist: { async listTasks() { return []; }, async listProjectComments() { return []; } },
  });
  const delivery = {
    id: 'reconcile:home:gen:chunk:3', kind: 'reconcile', profile: 'home', mode: 'aws',
    headers: {}, body: '', receivedAt: new Date().toISOString(),
    reconcile: { generation: 'gen', reason: 'manual', continuation: { phase: 'unmapped', sequence: 3 } },
  };
  assert.equal((await processReconciliation(delivery, state, clients)).continuationQueued, true);
  assert.equal(completed.length, 0);
  assert.equal(queued[0].id, 'reconcile:home:gen:chunk:4');
  assert.equal((await processReconciliation(queued[0], state, clients)).continuationQueued, true);
  assert.equal(completed.length, 0);
  assert.equal(queued[1].id, 'reconcile:home:gen:chunk:5');
  assert.deepEqual(await processReconciliation(queued[1], state, clients), { continuationRequired: false });
  assert.equal(mapped.mock.callCount(), 1);
  assert.equal(aggregate.calendar_scanned, 5);
  assert.equal(aggregate.calendar_skipped, 5);
  assert.equal(completed.length, 1);
  assert.deepEqual(completed[0], ['home', 'gen', 0, aggregate]);
});

test("budget renewal stops after two unchanged cursor retries and 25 generation renewals",()=>{
  const start={phase:"mapped",sequence:1,afterTaskId:"a"};
  const one=boundedBudgetContinuation(start,{...start,sequence:2},true);
  assert.equal(one.budgetResumes,1);assert.equal(one.budgetStalls,1);
  const two=boundedBudgetContinuation(one,{...start,sequence:3},true);
  assert.equal(two.budgetStalls,2);
  assert.equal(boundedBudgetContinuation(two,{...start,sequence:4},true),undefined);
  const progress=boundedBudgetContinuation(two,{...start,sequence:4,afterTaskId:"b"},true);
  assert.equal(progress.budgetStalls,0);assert.equal(progress.budgetResumes,3);
  const ordinary=boundedBudgetContinuation(progress,{phase:"calendar",sequence:5},false);
  assert.equal(ordinary.budgetResumes,3);
  assert.equal(boundedBudgetContinuation({...ordinary,budgetResumes:25},{phase:"calendar",sequence:6,afterEventId:"z"},true),undefined);
});

test("worker queues fresh same-generation budget continuation with only completed counts; duplicate delivery ignored",async t=>{
  const oldQueue=process.env.QUEUE_URL;process.env.QUEUE_URL="https://sqs.example.test/sync.fifo";
  t.after(()=>{if(oldQueue===undefined)delete process.env.QUEUE_URL;else process.env.QUEUE_URL=oldQueue;});
  const queued=[],aggregate={},failures=[],completed=[],seen=new Set(),checkpoints=[];
  const generation="budget-gen";
  let expected="reconcile:home:budget-gen";
  t.mock.method(SQSClient.prototype,"send",async command=>{queued.push(JSON.parse(command.input.MessageBody));return {};});
  t.mock.method(SnapshotReconciler.prototype,"reconcile",async(_profile,continuation)=>{
    if(!continuation)return {counts:{noop:2},processedCandidates:2,budgetDeferred:true,
      continuation:{phase:"mapped",sequence:1,afterTaskId:"b"}};
    assert.equal(continuation.afterTaskId,"b");assert.equal(continuation.budgetResumes,1);
    return {counts:{noop:3},processedCandidates:3};
  });
  const state={
    async beginReconciliation(_p,g,id){if(g!==generation||id!==expected||seen.has(id))return false;seen.add(id);return true;},
    async mutationAllowed(){return true;},async markReconciliationEnqueued(_p,_g,id,next){expected=id;checkpoints.push(next);},
    async audit(){},async recordReconciliationFailure(...args){failures.push(args);},
    async addReconciliationProgress(_p,_g,counts){for(const [k,v] of Object.entries(counts))aggregate[k]=(aggregate[k]||0)+v;},
    async getReconciliationState(){return {result:aggregate};},async completeReconciliation(...args){completed.push(args);},
  };
  const clients=async()=>({calendar:{async listDelta(){return {items:[]};}},todoist:{async listTasks(){return [];},async listProjectComments(){return [];}}});
  const delivery={id:expected,kind:"reconcile",profile:"home",mode:"aws",headers:{},body:"",receivedAt:new Date().toISOString(),reconcile:{generation,reason:"manual"}};
  assert.equal((await processReconciliation(delivery,state,clients)).continuationQueued,true);
  assert.equal(aggregate.noop,2);assert.equal(queued[0].id,"reconcile:home:budget-gen:chunk:1");
  assert.equal(queued[0].reconcile.generation,generation);assert.equal(checkpoints[0].budgetResumes,1);
  assert.deepEqual(await processReconciliation(delivery,state,clients),{continuationRequired:false});
  assert.equal(aggregate.noop,2);assert.equal(queued.length,1);
  assert.deepEqual(await processReconciliation(queued[0],state,clients),{continuationRequired:false});
  assert.equal(aggregate.noop,5);assert.equal(completed.length,1);assert.deepEqual(failures,[]);
});

for(const realBlock of [false,true]){
  test("worker aggregates expected deferrals across chunks without hiding real blockers: "+realBlock,async t=>{
    const oldQueue=process.env.QUEUE_URL;process.env.QUEUE_URL="https://sqs.example.test/sync.fifo";
    t.after(()=>{if(oldQueue===undefined)delete process.env.QUEUE_URL;else process.env.QUEUE_URL=oldQueue;});
    const queued=[],aggregate={},completed=[],seen=new Set();
    const generation="grace-gen";let expected="reconcile:home:grace-gen";
    t.mock.method(SQSClient.prototype,"send",async command=>{queued.push(JSON.parse(command.input.MessageBody));return {};});
    t.mock.method(SnapshotReconciler.prototype,"reconcile",async(_profile,continuation)=>{
      if(!continuation)return {counts:{noop:1,orphan_grace_pending:1},processedCandidates:2,
        continuation:{phase:"mapped",sequence:1,afterTaskId:"b"}};
      return {counts:{orphan_grace_pending:1,series_history_prune_pending:1,completed_retained:1,blocked:realBlock?1:0},processedCandidates:4};
    });
    const state={
      async beginReconciliation(_p,g,id){if(g!==generation||id!==expected||seen.has(id))return false;seen.add(id);return true;},
      async mutationAllowed(){return true;},async markReconciliationEnqueued(_p,_g,id){expected=id;},
      async audit(){},async addReconciliationProgress(_p,_g,counts){for(const [k,v] of Object.entries(counts))aggregate[k]=(aggregate[k]||0)+v;},
      async getReconciliationState(){return {result:aggregate};},async completeReconciliation(...args){completed.push(args);},
    };
    const clients=async()=>({calendar:{async listDelta(){return {items:[]};}},todoist:{async listTasks(){return [];},async listProjectComments(){return [];}}});
    const delivery={id:expected,kind:"reconcile",profile:"home",mode:"aws",headers:{},body:"",receivedAt:new Date().toISOString(),reconcile:{generation,reason:"manual"}};
    assert.equal((await processReconciliation(delivery,state,clients)).continuationQueued,true);
    assert.equal(aggregate.orphan_grace_pending,1);
    await processReconciliation(delivery,state,clients);
    assert.equal(aggregate.orphan_grace_pending,1);
    assert.deepEqual(await processReconciliation(queued[0],state,clients),{continuationRequired:false});
    assert.equal(aggregate.orphan_grace_pending,2);
    assert.equal(aggregate.series_history_prune_pending,1);
    assert.equal(completed.length,1);
    assert.deepEqual(completed[0],["home",generation,realBlock?1:0,aggregate]);
  });
}
