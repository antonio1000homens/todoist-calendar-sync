import assert from 'node:assert/strict';
import test from 'node:test';
import { SSMClient } from '@aws-sdk/client-ssm';
process.env.STATE_TABLE_NAME ||= 'test-reconciliation-state';
const { StateRepository, reconciliationRunStatus } = await import('../dist/repository.js');
const { ManualInterventionService, SlackManualNotifier, MANUAL_DECISION_CATALOG } = await import('../dist/manual-intervention.js');
const { checkReconciliationHealth, requestDailyReconciliations } = await import('../dist/reconcile.js');
const { deliverPendingReconciliationOutcome, formatReconciliationOutcome } = await import('../dist/reconciliation-outcomes.js');
const { ReviewStore } = await import('../dist/review-store.js');
const { reconciliationDatabase } = await import('./support/reconciliation-state.mjs');

const old = new Date(Date.now() - 30 * 60_000).toISOString();
function run(overrides = {}) {
  return { pk: 'RECONCILE#home', sk: 'STATE', profile: 'home', pending: true, generation: 'old',
    reason: 'manual', requestedAt: old, lastRequestedAt: old, lastEnqueuedAt: old,
    slackChannelId: 'CTEST', slackMessageTs: '1.000', slackThreadTs: '1.000', slackDecisionId: 'incident', ...overrides };
}
function decision(overrides = {}) {
  return { decisionId: 'incident', profile: 'home', type: 'operational_dlq', severity: 'warning', status: 'pending',
    createdAt: old, decisionDeadline: '2099-01-01T00:00:00Z', fingerprint: 'incident', context: {},
    permittedActions: MANUAL_DECISION_CATALOG.operational_dlq.actions, ...overrides };
}
class Store {
  decisions = new Map();
  finishes = 0;
  async get(id) { return structuredClone(this.decisions.get(id)); }
  async listPending(profile) { return [...this.decisions.values()].filter(item => item.status === 'pending' && (!profile || item.profile === profile)); }
  async putPending(input) {
    const current = this.decisions.get(input.decisionId);
    if (current) return { decision: current, created: false };
    const value = decision(input);
    this.decisions.set(input.decisionId, value);
    return { decision: value, created: true };
  }
  async setSlackLocation(id, channel, ts) {
    Object.assign(this.decisions.get(id), { slackChannelId: channel, slackMessageTs: ts });
  }
  async finish(id, status = 'resolved', resolution) {
    const current = this.decisions.get(id);
    if (current?.status !== 'pending') throw Object.assign(new Error('not pending'), { name: 'ConditionalCheckFailedException' });
    current.status = status;
    current.resolution = resolution;
    this.finishes++;
  }
}
function fakeSlack(t, respond) {
  const previous = process.env.TODOIST_CALENDAR_SYNC_MANUAL_INTERVENTION_ENABLED;
  process.env.TODOIST_CALENDAR_SYNC_MANUAL_INTERVENTION_ENABLED = 'true';
  t.after(() => {
    if (previous === undefined) delete process.env.TODOIST_CALENDAR_SYNC_MANUAL_INTERVENTION_ENABLED;
    else process.env.TODOIST_CALENDAR_SYNC_MANUAL_INTERVENTION_ENABLED = previous;
  });
  t.mock.method(SSMClient.prototype, 'send', async () => ({ Parameter: { Value: 'test-slack-token' } }));
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.ok(String(url).startsWith('https://slack.com/api/'), `unexpected request ${url}`);
    const payload = JSON.parse(init.body);
    const method = String(url).split('/').at(-1);
    calls.push({ method, payload });
    const result = respond?.(method, payload, calls.length) || { ok: true, channel: 'CTEST', ts: '1.001' };
    return new Response(JSON.stringify(result), { status: 200 });
  });
  return calls;
}

test('successful Slack outcome is concise, run-scoped and does not expose technical counters', async (t) => {
  const calls = fakeSlack(t);
  const state = new StateRepository();
  const counts = { baseline: 6, blocked: 0, calendar_blocked: 0, calendar_conflicts: 0,
    calendar_imported: 1, calendar_scanned: 302, calendar_skipped: 301, completed_retained: 7,
    conflict: 0, noop: 51, provider_mutations: 15, recurrence_converged: 9, recurrence_total: 9,
    recurrence_reported: 1, recurrence_repaired: 0 };
  const db = reconciliationDatabase(t, [run({ slackDecisionId: undefined })]);
  await state.completeReconciliation('home', 'old', 0, counts);
  const service = new ManualInterventionService(new Store(), new SlackManualNotifier(new Store()));
  await deliverPendingReconciliationOutcome(state, service, await state.getReconciliationOutcome('home', 'old'));
  const message = calls.find(({ method }) => method === 'chat.postMessage').payload.text;
  assert.equal(message, [
    '*Home — Reconciliation Successful*', 'Items already in sync: 51', 'Completed mappings retained: 7', 'Calendar items imported: 1',
    'Recurring tasks verified: 9', 'Conflicts: 0', 'Unresolved issues: 0',
    '*No action required for this run.*',
  ].join('\n'));
  assert.deepEqual(db.get('RECONCILE_OUTCOME#home', 'old').result, counts);
});

test('review outcome combines phase conflicts, shows changes and requires action', () => {
  const message = formatReconciliationOutcome(run({ pending: false, status: 'needs_review', unresolved: 7,
    result: { conflict: 2, calendar_conflicts: 3, blocked: 1, calendar_blocked: 1,
      calendar_rebound: 1, recurrence_repaired: 2, recurrence_unverified: 1, created: 1 } }));
  for (const value of ['Reconciliation Needs review', 'Conflicts: 5', 'Blocked items: 2',
    'Unresolved issues: 7', 'Calendar links restored: 1', 'Recurring tasks repaired: 2',
    'Unverified recurrences: 1', 'Items created: 1', 'Action required']) {
    assert.ok(message.includes(value), value);
  }
  assert.ok(!message.includes('No action required'));
});

test('failed and empty summaries do not imply global inbox clearance or successful failure recovery', () => {
  for (const profile of ['antonio', 'home', 'work']) {
    const failed = formatReconciliationOutcome(run({ profile, status: 'failed', lastError: 'provider unavailable' }));
    assert.ok(failed.includes('Reconciliation Failed'));
    assert.ok(failed.includes('Reason: provider unavailable'));
    assert.ok(failed.includes('Action required'));
    assert.ok(!failed.includes('No action required'));
    const empty = formatReconciliationOutcome(run({ profile, pending: false, status: 'succeeded' }));
    assert.ok(empty.includes('Conflicts: 0'));
    assert.ok(empty.includes('Unresolved issues: 0'));
    assert.ok(empty.includes('No action required for this run.'));
    assert.ok(!empty.includes('Items already in sync: 0'));
  }
});

for (const status of ['failed', 'needs_review']) {
  test(`${status} outcomes keep the incident's retry buttons`, async (t) => {
    const calls = fakeSlack(t);
    const store = new Store();
    store.decisions.set('incident', decision());
    const service = new ManualInterventionService(store, new SlackManualNotifier(store));
    await service.updateReconciliationIncident('CTEST', '1.000', status, false, 'incident');
    const blocks = calls[0].payload.blocks;
    assert.equal(blocks[0].text.text, status);
    assert.ok(blocks.some((block) => block.type === 'actions' && block.elements.some((element) => JSON.parse(element.value).action === 'reconcile_now')));
    await service.updateReconciliationIncident('CTEST', '1.000', 'Succeeded', true, 'incident');
    assert.deepEqual(calls[1].payload.blocks, []);
  });
}

test('health retries a failed alert post and only deduplicates confirmed delivery', async (t) => {
  const calls = fakeSlack(t, (_method, _payload, count) => count === 1 ? { ok: false, error: 'temporary_slack_outage' } : undefined);
  const db = reconciliationDatabase(t, [run({ slackDecisionId: undefined })]);
  const store = new Store();
  const state = new StateRepository();
  const service = new ManualInterventionService(store, new SlackManualNotifier(store));
  await checkReconciliationHealth(state, service, ['home']);
  assert.equal(db.get('RECONCILE#home').lastHealthAlertAt, undefined);
  assert.equal(calls.length, 1);
  await checkReconciliationHealth(state, service, ['home']);
  assert.ok(db.get('RECONCILE#home').lastHealthAlertAt);
  assert.equal(calls.length, 2);
  assert.equal(store.decisions.size, 1);
  await checkReconciliationHealth(state, service, ['home']);
  assert.equal(calls.length, 2);
});

test('daily reconciliation queues a full reconciliation when the profile has no prior run', async (t) => {
  reconciliationDatabase(t);
  const queued = [];
  let held = false;
  const state = { async getReconciliationState() { return undefined; } };
  await requestDailyReconciliations(state, ['antonio', 'home'], async () => {
    held = true;
    return async () => { held = false; };
  }, async profile => {
    assert.equal(held, false, 'the FIFO enqueue must acquire the profile lease itself');
    queued.push(profile);
    return { queued: true };
  });
  assert.deepEqual(queued, ['antonio', 'home']);
  assert.equal(held, false);
});

test('daily reconciliation leaves an active or same-day completed run alone', async () => {
  const recent = { profile: 'home', pending: false, reason: 'scheduled', status: 'succeeded',
    lastCompletedAt: new Date().toISOString() };
  const queued = [];
  const state = { async getReconciliationState() { return recent; } };
  await requestDailyReconciliations(state, ['home'], async () => async () => {},
    async profile => { queued.push(profile); });
  assert.deepEqual(queued, []);
});

test('scheduled health holds admission across alert, manual-decision, and state writes', async (t) => {
  const current=run({status:'failed',lastFailedAt:old,lastError:'HTTP 503'});
  let held=false, fenceBlocked=0;
  const state={
    async getReconciliationState(){assert.equal(held,true,'admission lease must precede health reads');return current;},
    async listPendingReconciliationOutcomes(){assert.equal(held,true);return [];},
    async markReconciliationHealthAlert(){assert.equal(held,true,'state alert write must stay leased');assert.equal(await tryFence(),false);current.lastHealthAlertAt=new Date().toISOString();},
  };
  const tryFence=async()=>{if(held){fenceBlocked++;return false;}return true;};
  t.mock.method(ReviewStore.prototype,'pendingNotifications',async()=>{assert.equal(held,true);return [];});
  const manual={enabled:true,
    async retireStaleReconciliationIncidents(){assert.equal(held,true,'manual decision retirement must stay leased');assert.equal(await tryFence(),false);},
    async alertReconciliationNeeded(){assert.equal(held,true,'manual alert write must stay leased');assert.equal(await tryFence(),false);return true;},
  };
  const acquired=[];
  await checkReconciliationHealth(state,manual,['home'],{},async profile=>{
    assert.equal(held,false);
    held=true;acquired.push(profile);
    return async()=>{assert.equal(held,true);held=false;};
  });
  assert.deepEqual(acquired,['home']);
  assert.equal(held,false,'lease must release after all health writes');
  assert.equal(fenceBlocked,3,'a concurrent fence attempt must lose at each scheduled health write');
  assert.ok(current.lastHealthAlertAt,'health alert state checkpoint should happen under the lease');
});

test('stuck incidents persist structured generation diagnostics without exposing raw errors', async (t) => {
  fakeSlack(t);
  const store = new Store();
  const state = new StateRepository();
  const checkpoint = { phase: 'mapped', sequence: 2, deliveryId: 'reconcile:home:old:chunk:2', afterTaskId: 'task-25', observedAt: old };
  reconciliationDatabase(t, [run({
    status: 'failed', lastFailedAt: old, lastProgressAt: old, lastError: 'secret-bearing provider response',
    failureContext: { category: 'provider_http_503', stage: 'mapped', status: 503, taskId: 'task-7' },
    progressCheckpoint: checkpoint, lastDeliveryId: 'reconcile:home:old:chunk:2',
  })]);
  const service = new ManualInterventionService(store, new SlackManualNotifier(store));
  await checkReconciliationHealth(state, service, ['home']);
  const incident = [...store.decisions.values()][0];
  assert.equal(incident.context.reconciliationGeneration, 'old');
  assert.equal(incident.context.incidentClassification, 'worker_failure');
  assert.equal(incident.context.failureCategory, 'provider_http_503');
  assert.equal(incident.context.failureSummary, 'A provider request returned HTTP 503.');
  assert.equal(incident.context.progressCheckpoint.afterTaskId, 'task-25');
  assert.equal(incident.context.failureContext.taskId, 'task-7');
  assert.equal(incident.context.detail.includes('secret-bearing'), false);
  assert.match(incident.context.queueStateNote, /reported separately by queue health monitoring/);
});

test('monitor-only stalls are labeled without inferring a worker failure or raw cause', async (t) => {
  fakeSlack(t);
  const store = new Store();
  reconciliationDatabase(t, [run({ status: 'running', lastStartedAt: old, lastProgressAt: old })]);
  const service = new ManualInterventionService(store, new SlackManualNotifier(store));
  await checkReconciliationHealth(new StateRepository(), service, ['home']);
  const incident = [...store.decisions.values()][0];
  assert.equal(incident.context.incidentClassification, 'monitor_stall');
  assert.equal(incident.context.failureCategory, undefined);
  assert.match(incident.context.detail, /does not identify why progress stopped/);
  assert.equal(incident.context.progressCheckpoint, undefined);
});

test('fresh progress suppresses a delayed-but-active monitor alert', async (t) => {
  fakeSlack(t);
  const store = new Store();
  reconciliationDatabase(t, [run({ status: 'running', lastStartedAt: old, lastProgressAt: new Date().toISOString() })]);
  const service = new ManualInterventionService(store, new SlackManualNotifier(store));
  await checkReconciliationHealth(new StateRepository(), service, ['home']);
  assert.equal(store.decisions.size, 0);
});

test('a later terminal generation marks only its older stuck-run alert stale', async (t) => {
  const calls = fakeSlack(t);
  const store = new Store();
  store.decisions.set('old-stuck', decision({ decisionId: 'old-stuck', type: 'operational_reconciliation_stuck',
    slackChannelId: 'CTEST', slackMessageTs: '1.000',
    context: { reconciliationGeneration: 'old-generation' } }));
  store.decisions.set('other-case', decision({ decisionId: 'other-case', type: 'both_sides_changed',
    context: {} }));
  reconciliationDatabase(t, [run({ generation: 'new-generation', pending: false, status: 'succeeded' })]);
  const service = new ManualInterventionService(store, new SlackManualNotifier(store));
  await checkReconciliationHealth(new StateRepository(), service, ['home']);
  assert.equal(store.decisions.get('old-stuck').status, 'resolved');
  assert.match(store.decisions.get('old-stuck').resolution, /no longer actionable/);
  assert.equal(store.decisions.get('other-case').status, 'pending');
  const incidentUpdate = calls.find(({ method, payload }) => method === 'chat.update' && payload.ts === '1.000');
  assert.ok(incidentUpdate);
  assert.equal((incidentUpdate.payload.blocks || []).some((block) => block.type === 'actions'), false);
});

test('stale retirement updates Slack after a concurrent successful finish', async (t) => {
  const calls = fakeSlack(t);
  const store = new Store();
  const incident = decision({ decisionId: 'old-stuck', type: 'operational_reconciliation_stuck',
    slackChannelId: 'CTEST', slackMessageTs: '1.000', context: { reconciliationGeneration: 'old-generation' } });
  store.decisions.set(incident.decisionId, incident);
  const finish = store.finish.bind(store);
  store.finish = async (...args) => {
    await finish(...args);
    throw Object.assign(new Error('conditional write lost after commit'), { name: 'ConditionalCheckFailedException' });
  };
  const service = new ManualInterventionService(store, new SlackManualNotifier(store));
  await service.retireStaleReconciliationIncidents('home', 'new-generation', false);
  assert.equal(store.decisions.get(incident.decisionId).status, 'resolved');
  assert.ok(calls.some(({ method, payload }) => method === 'chat.update' && payload.ts === '1.000'));
});

test('notification retry reuses its reply and tolerates an already-resolved incident after a new generation starts', async (t) => {
  const calls = fakeSlack(t);
  const db = reconciliationDatabase(t, [run()]);
  const state = new StateRepository();
  const store = new Store();
  store.decisions.set('incident', decision({ slackChannelId: 'CTEST', slackMessageTs: '1.000' }));
  const service = new ManualInterventionService(store, new SlackManualNotifier(store));
  await state.completeReconciliation('home', 'old', 0, { repaired: 2 });
  const markNotified = state.markReconciliationNotified.bind(state);
  let failMark = true;
  state.markReconciliationNotified = async (...args) => {
    if (failMark) { failMark = false; throw new Error('synthetic acknowledgement write failure'); }
    return markNotified(...args);
  };
  await assert.rejects(deliverPendingReconciliationOutcome(state, service,
    await state.getReconciliationOutcome('home', 'old')), /acknowledgement write failure/);
  assert.equal(store.decisions.get('incident').status, 'resolved');
  assert.equal(db.get('RECONCILE_OUTCOME#home', 'old').notificationReplyTs, '1.001');
  const next = await state.requestReconciliation('home', 'manual', { slackChannelId: 'CNEW', slackThreadTs: '2.000' });
  await checkReconciliationHealth(state, service, ['home']);
  assert.equal(db.get('RECONCILE_OUTCOME#home', 'old').notificationPending, false);
  assert.equal(db.get('RECONCILE#home').generation, next.state.generation);
  assert.equal(store.finishes, 1);
  assert.equal(calls.filter(({ method }) => method === 'chat.postMessage').length, 1);
  assert.equal(calls.filter(({ method, payload }) => method === 'chat.update' && payload.ts === '1.001').length, 1);
  assert.equal(calls.find(({ method }) => method === 'chat.postMessage').payload.thread_ts, '1.000');
});

test('unrelated decision failures still leave outcome delivery pending', async (t) => {
  fakeSlack(t);
  const db = reconciliationDatabase(t, [run()]);
  const store = new Store();
  store.decisions.set('incident', decision({ status: 'stale' }));
  const state = new StateRepository();
  await state.completeReconciliation('home', 'old');
  const service = new ManualInterventionService(store, new SlackManualNotifier(store));
  await assert.rejects(deliverPendingReconciliationOutcome(state, service,
    await state.getReconciliationOutcome('home', 'old')), { name: 'ConditionalCheckFailedException' });
  assert.equal(db.get('RECONCILE_OUTCOME#home', 'old').notificationPending, true);
});

test('legacy failed states report Failed consistently in the health check and Slack outcome', async (t) => {
  const calls = fakeSlack(t);
  const legacy = run({ lastFailedAt: old, lastError: 'task-1: Invalid start time', notificationPending: true });
  assert.equal(reconciliationRunStatus(legacy), 'failed');
  const state = { async storeReconciliationReply() {}, async markReconciliationNotified() {} };
  const store = new Store();
  store.decisions.set('incident', decision({ slackChannelId: 'CTEST', slackMessageTs: '1.000' }));
  await deliverPendingReconciliationOutcome(state, new ManualInterventionService(store, new SlackManualNotifier(store)), legacy);
  assert.match(calls[0].payload.text, /Failed/);
  assert.match(calls[0].payload.text, /task-1: Invalid start time/);
  assert.equal(store.finishes, 0);
});

test('health delivers a legacy pending outcome even when no new run is requested', async (t) => {
  const calls = fakeSlack(t);
  const db = reconciliationDatabase(t, [run({ pending: false, status: 'succeeded', notificationPending: true })]);
  const store = new Store();
  store.decisions.set('incident', decision({ slackChannelId: 'CTEST', slackMessageTs: '1.000' }));
  await checkReconciliationHealth(new StateRepository(), new ManualInterventionService(store, new SlackManualNotifier(store)), ['home']);
  assert.equal(db.get('RECONCILE_OUTCOME#home', 'old').notificationPending, false);
  assert.equal(calls.filter(({ method }) => method === 'chat.postMessage').length, 1);
});

test('coalesced acknowledgements obtain the active Slack thread permalink', async (t) => {
  const calls = fakeSlack(t, () => ({ ok: true, permalink: 'https://example.slack.com/archives/CFIRST/p1000' }));
  const notifier = new SlackManualNotifier();
  assert.equal(await notifier.reconciliationLocation('CFIRST', '1.000'), '<https://example.slack.com/archives/CFIRST/p1000|active reconciliation thread>');
  assert.deepEqual(calls[0], { method: 'chat.getPermalink', payload: { channel: 'CFIRST', message_ts: '1.000' } });
});

test('daily reconciliation leaves an old pending failure alone and processes other profiles', async () => {
  const queued = [];
  const state = { async getReconciliationState(profile) {
    return profile === 'home' ? { pending: true, lastFailedAt: '2026-10-01T10:00:00Z' } : undefined;
  } };
  await requestDailyReconciliations(state, ['home','work'], async () => async () => {},
    async profile => { queued.push(profile); return { queued: true }; });
  assert.deepEqual(queued, ['work']);
});

test('light health tick skips idle profiles without admission leases or outbox queries', async () => {
  const reads=[];
  const state={async getReconciliationState(profile){reads.push(profile);return profile==='home'?{pending:false,status:'succeeded'}:undefined;},
    async listPendingReconciliationOutcomes(){assert.fail('idle outbox query');}};
  const manual={enabled:true,async retireStaleReconciliationIncidents(){assert.fail('idle incident sweep');}};
  await checkReconciliationHealth(state,manual,['home','work'],{},async()=>{assert.fail('idle admission lease');},false);
  assert.deepEqual(reads,['home','work']);
});
test('light health tick detects a stalled run under admission without querying outboxes', async () => {
  const current=run({status:'running',lastProgressAt:old});
  let held=false,reads=0,alerts=0,sweeps=0;
  const state={async getReconciliationState(){reads++;assert.equal(held,reads===2);return current;},
    async listPendingReconciliationOutcomes(){assert.fail('light tick outbox query');},
    async markReconciliationHealthAlert(){assert.equal(held,true);alerts++;}};
  const manual={enabled:true,async retireStaleReconciliationIncidents(){assert.equal(held,true);sweeps++;},
    async alertReconciliationNeeded(){assert.equal(held,true);return true;}};
  await checkReconciliationHealth(state,manual,['home'],{},async()=>{held=true;return async()=>{held=false;};},false);
  assert.equal(reads,2);assert.equal(alerts,1);assert.equal(sweeps,1);assert.equal(held,false);
});
test('light tick re-reads under admission and skips a generation that became idle', async () => {
  let reads=0,held=false;
  const state={async getReconciliationState(){reads++;return reads===1?run({status:'running'}):run({pending:false,status:'succeeded'});},
    async listPendingReconciliationOutcomes(){assert.fail('idle outbox query');}};
  const manual={enabled:true,async retireStaleReconciliationIncidents(){assert.fail('idle sweep');},
    async alertReconciliationNeeded(){assert.fail('stale preflight alert');}};
  await checkReconciliationHealth(state,manual,['home'],{},async()=>{held=true;return async()=>{held=false;};},false);
  assert.equal(reads,2);assert.equal(held,false);
});
test('maintenance tick visits idle profiles and retries historical outbox even with no current run', async t => {
  let held=false,outboxReads=0,repairReads=0,sweeps=0;
  t.mock.method(ReviewStore.prototype,'pendingNotifications',async()=>{assert.equal(held,true);repairReads++;return [];});
  const state={async getReconciliationState(profile){assert.equal(held,true);return profile==='home'?run({pending:false,status:'succeeded'}):undefined;},
    async listPendingReconciliationOutcomes(){assert.equal(held,true);outboxReads++;return [];}};
  const manual={enabled:true,async retireStaleReconciliationIncidents(){assert.equal(held,true);sweeps++;}};
  await checkReconciliationHealth(state,manual,['home','work'],{},async()=>{held=true;return async()=>{held=false;};},true);
  assert.equal(outboxReads,2);assert.equal(repairReads,2);assert.equal(sweeps,1);assert.equal(held,false);
});
test('current pending notification bypasses the light tick and retains prompt delivery', async t => {
  let held=false,preserved=0,queried=0;
  const current=run({pending:false,status:'succeeded',notificationPending:true});
  t.mock.method(ReviewStore.prototype,'pendingNotifications',async()=>[]);
  const state={async getReconciliationState(){return current;},
    async preserveReconciliationOutcome(){assert.equal(held,true);preserved++;},
    async listPendingReconciliationOutcomes(){assert.equal(held,true);queried++;return [];}};
  const manual={enabled:true,async retireStaleReconciliationIncidents(){}};
  await checkReconciliationHealth(state,manual,['home'],{},async()=>{held=true;return async()=>{held=false;};},false);
  assert.equal(preserved,1);assert.equal(queried,1);assert.equal(held,false);
});

test("explicit exclusions are reported without unresolved issues", () => {
  const message = formatReconciliationOutcome(run({ pending: false, status: "succeeded", unresolved: 0,
    result: { excluded: 5, completed_retired: 2, noop: 3, blocked: 0 } }));
  assert.match(message, /Intentionally excluded tasks: 5/);
  assert.match(message, /Completed mappings retired: 2/);
  assert.match(message, /Items already in sync: 3/);
  assert.match(message, /Unresolved issues: 0/);
  assert.doesNotMatch(message, /Blocked items|Action required/);
});

test("recurrence details are escaped, linked, capped, and keep the complete counts visible", () => {
  const details = Array.from({ length: 7 }, (_, index) => ({ category: "unsupported", provider: "todoist",
    id: `task-${index}`, title: index === 0 ? "Plan <review> & ship" : `Task ${index}`,
    recurrence: "every 2 weeks", reason: "unsupported_rule",
    url: `https://app.todoist.com/app/task/task-${index}` }));
  const message = formatReconciliationOutcome(run({ pending: false, status: "succeeded", unresolved: 0,
    result: { recurrence_unsupported: 8, recurrence_excluded: 1 }, recurrenceDetails: [
      ...details, { category: "excluded", provider: "calendar", id: "master", title: "Finished series",
        recurrence: "RRULE:FREQ=WEEKLY", reason: "completed_task", url: "https://calendar.google.com/event",
        counterpartUrl: "https://app.todoist.com/app/task/verified" },
    ] }));
  assert.match(message, /Unsupported recurrences: 8/);
  assert.match(message, /<https:\/\/app\.todoist\.com\/app\/task\/task-0\|Plan &lt;review&gt; &amp; ship>/);
  assert.match(message, /2 additional unsupported recurrence detail\(s\) omitted/);
  assert.match(message, /Additional details may be omitted or unavailable/);
  assert.match(message, /Excluded recurrences: 1\n• <https:\/\/calendar\.google\.com\/event\|Finished series>/);
  assert.match(message, /<https:\/\/app\.todoist\.com\/app\/task\/verified\|todoist>/);
  assert.match(message, /No action required for this run/);
});

test("recurrence details reject untrusted counterpart links and support legacy outcomes", () => {
  const detail = { category: "unsupported", provider: "calendar", id: "master", reason: "unsupported",
    url: "https://calendar.google.com/event", counterpartUrl: "https://example.com/task" };
  const message = formatReconciliationOutcome(run({ pending: false, status: "succeeded", unresolved: 0,
    result: { recurrence_unsupported: 1 }, recurrenceDetails: [detail] }));
  assert.doesNotMatch(message, /example\.com/);
  const legacy = formatReconciliationOutcome(run({ pending: false, status: "succeeded", unresolved: 0,
    result: { recurrence_unsupported: 1 } }));
  assert.match(legacy, /Unsupported recurrences: 1/);
  assert.match(legacy, /details may be omitted or unavailable/);
  assert.match(legacy, /No action required/);
});

test("long recurrence details preserve complete Slack links and final status", () => {
  const details = Array.from({ length: 10 }, (_, index) => ({
    category: index < 5 ? "unsupported" : "excluded", provider: "todoist", id: `task-${index}`,
    title: "a".repeat(120), recurrence: "b".repeat(90), reason: "c".repeat(100),
    url: `https://app.todoist.com/app/task/${"x".repeat(400)}${index}`,
  }));
  const message = formatReconciliationOutcome(run({ pending: false, status: "succeeded", unresolved: 0,
    result: { recurrence_unsupported: 5, recurrence_excluded: 5 }, recurrenceDetails: details }));
  assert.ok(message.length <= 3500);
  assert.match(message, /Additional recurrence details omitted/);
  assert.match(message, /No action required for this run/);
  assert.equal((message.match(/<https:/g) || []).length, (message.match(/\|[^>]*>/g) || []).length);
});

test("ambiguous candidate diagnostics are visible without making a reconciliation require review", () => {
  const message = formatReconciliationOutcome(run({ pending: false, status: "succeeded", unresolved: 0,
    result: { unverified: 2, conflict: 0, blocked: 0 } }));
  assert.match(message, /Preserved with unverified candidate match: 2/);
  assert.match(message, /Unresolved issues: 0/);
  assert.doesNotMatch(message, /Needs review|Action required|Blocked items/);
  assert.match(message, /No action required for this run/);
});

test('expected grace and successful bounded cleanup appear in durable successful outcome without action required', async t=>{
  const calls=fakeSlack(t);
  const state=new StateRepository();
  const counts={noop:51,blocked:0,calendar_blocked:0,conflict:0,calendar_conflicts:0,
    orphan_grace_pending:1,completed_retained:2,series_history_prune_pending:1};
  const db=reconciliationDatabase(t,[run({slackDecisionId:undefined})]);
  await state.completeReconciliation('home','old',0,counts);
  const outcome=await state.getReconciliationOutcome('home','old');
  assert.equal(outcome.status,'succeeded');
  await deliverPendingReconciliationOutcome(state,new ManualInterventionService(new Store(),new SlackManualNotifier(new Store())),outcome);
  const message=calls.find(c=>c.method==='chat.postMessage').payload.text;
  for(const part of ['Reconciliation Successful','Awaiting automatic orphan retirement (grace period): 1',
    'Completed mappings retained: 2','Series history cleanup progressing (next reconciliation): 1',
    'Unresolved issues: 0','No action required for this run.'])assert.ok(message.includes(part),part);
  assert.doesNotMatch(message,/Blocked items:|\*Action required:/);
  assert.deepEqual(db.get('RECONCILE_OUTCOME#home','old').result,counts);
});
test('expected deferrals do not hide real blocked or failed outcomes',()=>{
  for(const status of ['needs_review','failed']){
    const message=formatReconciliationOutcome(run({status,pending:false,unresolved:2,lastError:'provider unavailable',
      result:{orphan_grace_pending:1,series_history_prune_pending:1,blocked:1,calendar_conflicts:1}}));
    assert.match(message,/Awaiting automatic orphan retirement/);
    assert.match(message,/Blocked items: 1/);
    assert.match(message,/Unresolved issues: 2/);
    assert.match(message,/Action required/);
    assert.doesNotMatch(message,/No action required/);
  }
});
