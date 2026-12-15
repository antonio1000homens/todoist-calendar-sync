import assert from 'node:assert/strict';
import test from 'node:test';
import { StateRepository } from '../dist/repository.js';
import { ReviewStore, SyncControls } from '../dist/review-store.js';
import { documentClient } from '../dist/dynamodb-capacity.js';
import { profiles } from '../dist/config.js';
import { serializeMappingComment } from '../dist/mapping-comments.js';
import {
  decisionBlocks,
  MANUAL_DECISION_CATALOG,
  ManualInterventionService,
} from '../dist/manual-intervention.js';

class FakeDecisionStore {
  constructor() {
    this.decisions = new Map();
  }

  async putPending(input) {
    const existing = this.decisions.get(input.decisionId);
    if (existing) return { decision: existing, created: false };
    const decision = {
      ...input,
      status: 'pending',
      createdAt: '2026-09-07T14:00:00.000Z',
      decisionDeadline: '2099-09-14T14:00:00.000Z',
    };
    this.decisions.set(decision.decisionId, decision);
    return { decision, created: true };
  }

  async get(id) {
    return this.decisions.get(id);
  }

  async finish(id, status, resolution, user) {
    const decision = this.decisions.get(id);
    if (!decision || decision.status !== 'pending') throw new Error('not pending');
    Object.assign(decision, { status, resolution, resolvedBySlackUserId: user, resolvedAt: '2026-09-07T14:01:00.000Z' });
  }

  async listPending() {
    return [...this.decisions.values()].filter((decision) => decision.status === 'pending');
  }

  async setSlackLocation() {}
}

class FakePolicyStore {
  constructor(effective = { mode: 'prompt', source: 'catalog' }) {
    this.effective = effective;
    this.saved = [];
    this.deleted = [];
  }
  async resolve() { return this.effective; }
  async put(input) {
    const policy = { ...input, updatedAt: '2026-09-07T14:02:00.000Z' };
    this.saved.push(policy);
    return policy;
  }
  async delete(...args) { this.deleted.push(args); }
  async list() { return this.saved; }
}

class FakeNotifier {
  constructor() {
    this.posted = [];
    this.updated = [];
    this.text = [];
  }
  async postDecision(decision) { this.posted.push(decision); return true; }
  async updateResolution(decision, text, blocks) { this.updated.push({ decision, text, blocks }); }
  async postText(text) { this.text.push(text); }
  async reconciliationOutcome(_channel, _thread, text) { this.text.push(text); }
  async reconciliationLocation(channel, ts) { return `<https://example.slack.com/archives/${channel}/p${ts.replace('.', '')}|active reconciliation thread>`; }
  async updateReconciliationIncident(channel, ts, text) { this.updated.push({ channel, ts, text }); }
}

function mappedCalendarRecurrence() {
  return {
    profile: 'antonio',
    eventId: 'instance-1',
    taskId: 'task-1',
    recurrenceOwner: 'calendar',
    seriesId: 'series-1',
    masterEventId: 'master-1',
    activeInstanceId: 'instance-1',
    originalStart: '2026-09-15T00:00:00Z',
    activeEffectiveStart: '2026-09-15T00:00:00Z',
    updatedAt: '2026-09-07T13:59:00.000Z',
  };
}

function providerMappingReader(mapping) {
  const projectId = profiles[mapping.profile].todoistProjectId;
  return {
    async listProjectComments() {
      return [{ id: 'provider-mapping', project_id: projectId,
        content: serializeMappingComment({ ...mapping, projectId }, projectId) }];
    },
    async upsertProjectComment() { throw new Error('mapping detection must not write provider comments'); },
    async updateComment() { throw new Error('mapping detection must not update provider comments'); },
  };
}

function todoistDeleteDelivery() {
  return {
    id: 'todoist-delete-1',
    kind: 'todoist',
    profile: 'antonio',
    mode: 'aws',
    receivedAt: '2026-09-07T14:00:00.000Z',
    headers: {},
    body: JSON.stringify({
      event_name: 'item:deleted',
      event_data: { id: 'task-1', content: 'test recurring', is_deleted: true },
    }),
  };
}

function decisionFor(type, overrides = {}) {
  const policy = MANUAL_DECISION_CATALOG[type];
  return {
    decisionId: `antonio-${type}-test`,
    profile: 'antonio',
    type,
    severity: policy.severity,
    status: 'pending',
    createdAt: '2026-09-07T14:00:00.000Z',
    decisionDeadline: '2099-09-14T14:00:00.000Z',
    context: {},
    fingerprint: 'test',
    permittedActions: policy.actions,
    ...overrides,
  };
}

function reconciliationState() {
  return {
    state: {
      profile: 'antonio',
      pending: true,
      generation: 'generation-1',
      reason: 'manual',
      requestedAt: '2026-09-07T14:01:00.000Z',
      lastRequestedAt: '2026-09-07T14:01:00.000Z',
      lastEnqueuedAt: '2026-09-07T14:01:00.000Z',
    },
    shouldEnqueue: false,
    created: false,
  };
}

test('native Todoist mirror deletion has one automatic whole-series action; rolling mirrors retain review choices', () => {
  const native = MANUAL_DECISION_CATALOG.calendar_owned_native_recurrence_task_deleted;
  assert.equal(native.detection, 'pre_mutation');
  assert.equal(native.defaultMode, 'auto');
  assert.equal(native.defaultAction, 'delete_whole_series');
  assert.deepEqual(native.actions.map(action => action.id), ['delete_whole_series']);
  assert.equal(native.actions[0].destructive, true);
  assert.equal(native.actions[0].autoAllowed, true);
  const rolling = MANUAL_DECISION_CATALOG.calendar_owned_recurrence_task_deleted;
  assert.deepEqual(rolling.actions.map(action => action.id), [
    'skip_occurrence', 'delete_this_and_future', 'delete_whole_series', 'restore_todoist_task',
  ]);
  assert.equal(rolling.defaultMode, undefined);
});

test('mapped recurring Todoist deletion queues whole-series removal without prompting, overriding old profile defaults', async () => {
  process.env.TODOIST_CALENDAR_SYNC_MANUAL_INTERVENTION_ENABLED = 'true';
  const decisions = new FakeDecisionStore();
  const notifier = new FakeNotifier();
  const policies = new FakePolicyStore({ mode: 'prompt', source: 'profile', defaultAction: 'restore_todoist_task' });
  const queued = [];
  const mapping = { ...mappedCalendarRecurrence(), calendarNativeRecurring: true };
  const audits = [];
  const state = {
    async syncBlocked() { return false; },
    async getMappingByTask(profile, taskId) {
      assert.equal(profile, 'antonio');
      assert.equal(taskId, 'task-1');
      return mapping;
    },
    async audit(profile, action, detail) { audits.push({ profile, action, detail }); },
  };
  const service = new ManualInterventionService(decisions, notifier, async () => ({
    todoist: {
      async getTask() {
        const error = new Error('not found');
        error.status = 404;
        throw error;
      },
    },
    calendar: {
      async getEvent() {
        return { id: 'instance-1', summary: 'test recurring', start: { dateTime: '2026-09-15T00:00:00Z' } };
      },
    },
  }), policies, async delivery => { queued.push(delivery); });

  assert.equal(await service.interceptTodoistDeletion(todoistDeleteDelivery(), state), true);
  assert.equal(notifier.posted.length, 0);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].kind, 'manual');
  assert.equal(queued[0].manual.action, 'delete_whole_series');
  assert.equal(queued[0].manual.slackUserId, 'AUTO_POLICY');
  assert.equal(audits.at(-1).action, 'manual_decision_requested');
  assert.equal(audits.at(-1).detail.handlingMode, 'auto');
});

test('stale Todoist deletion webhook does not create a prompt when the task already exists', async () => {
  process.env.TODOIST_CALENDAR_SYNC_MANUAL_INTERVENTION_ENABLED = 'true';
  const decisions = new FakeDecisionStore();
  const notifier = new FakeNotifier();
  const audits = [];
  const mapping = mappedCalendarRecurrence();
  const state = {
    async syncBlocked() { return false; },
    async getMappingByTask() { return mapping; },
    async audit(profile, action, detail) { audits.push({ profile, action, detail }); },
  };
  const service = new ManualInterventionService(decisions, notifier, async () => ({
    todoist: { async getTask() { return { id: 'task-1', content: 'test recurring' }; } },
    calendar: {},
  }), new FakePolicyStore());

  assert.equal(await service.interceptTodoistDeletion(todoistDeleteDelivery(), state), true);
  assert.equal(decisions.decisions.size, 0);
  assert.equal(notifier.posted.length, 0);
  assert.equal(audits.at(-1).action, 'manual_decision_suppressed_current_task_exists');
});

test('terminal deterministic decision is not reopened by the same detector state', async () => {
  process.env.TODOIST_CALENDAR_SYNC_MANUAL_INTERVENTION_ENABLED = 'true';
  const decisions = new FakeDecisionStore();
  const notifier = new FakeNotifier();
  const policies = new FakePolicyStore();
  const mapping = { ...mappedCalendarRecurrence(), calendarNativeRecurring: true };
  const state = {
    async syncBlocked() { return false; },
    async getMappingByTask() { return mapping; },
    async audit() {},
  };
  const service = new ManualInterventionService(decisions, notifier, async () => ({
    todoist: {
      async getTask() {
        const error = new Error('not found');
        error.status = 404;
        throw error;
      },
    },
    calendar: {
      async getEvent() {
        return { id: 'instance-1', summary: 'test recurring', start: { dateTime: '2026-09-15T00:00:00Z' } };
      },
    },
  }), policies, async () => {});

  await service.interceptTodoistDeletion(todoistDeleteDelivery(), state);
  const original = [...decisions.decisions.values()][0];
  original.status = 'resolved';
  original.resolution = 'restore_todoist_task';
  await service.interceptTodoistDeletion(todoistDeleteDelivery(), state);

  assert.equal(decisions.decisions.size, 1);
  assert.equal([...decisions.decisions.values()][0].status, 'resolved');
  assert.equal(notifier.posted.length, 0);
});

test('observe mode detects and blocks a pre-mutation ambiguity without posting Slack', async () => {
  process.env.TODOIST_CALENDAR_SYNC_MANUAL_INTERVENTION_ENABLED = 'true';
  const decisions = new FakeDecisionStore();
  const notifier = new FakeNotifier();
  const policies = new FakePolicyStore({ mode: 'observe', source: 'profile' });
  const mapping = mappedCalendarRecurrence();
  const audits = [];
  const state = {
    async syncBlocked() { return false; },
    async getMappingByTask() { return mapping; },
    async audit(profile, action, detail) { audits.push({ profile, action, detail }); },
  };
  const service = new ManualInterventionService(decisions, notifier, async () => ({
    todoist: providerMappingReader(mapping), calendar: {},
  }), policies);

  assert.equal(await service.interceptTodoistDeletion(todoistDeleteDelivery(), state), true);
  assert.equal(notifier.posted.length, 0);
  assert.equal(decisions.decisions.size, 0);
  assert.equal(audits.at(-1).action, 'manual_detector_observed_no_mutation');
});

test('off mode disconnects the detector and allows the legacy synchronizer path', async () => {
  process.env.TODOIST_CALENDAR_SYNC_MANUAL_INTERVENTION_ENABLED = 'true';
  const decisions = new FakeDecisionStore();
  const notifier = new FakeNotifier();
  const policies = new FakePolicyStore({ mode: 'off', source: 'profile' });
  const mapping = mappedCalendarRecurrence();
  const audits = [];
  const state = {
    async syncBlocked() { return false; },
    async getMappingByTask() { return mapping; },
    async audit(profile, action, detail) { audits.push({ profile, action, detail }); },
  };
  const service = new ManualInterventionService(decisions, notifier, async () => ({
    todoist: providerMappingReader(mapping), calendar: {},
  }), policies);

  assert.equal(await service.interceptTodoistDeletion(todoistDeleteDelivery(), state), false);
  assert.equal(audits.at(-1).action, 'manual_detector_disabled');
});

test('the standard whole-series deletion is eligible for unattended execution', async () => {
  process.env.TODOIST_CALENDAR_SYNC_MANUAL_INTERVENTION_ENABLED = 'true';
  const policies = new FakePolicyStore();
  const notifier = new FakeNotifier();
  const service = new ManualInterventionService(new FakeDecisionStore(), notifier, async () => ({}), policies);
  await service.processManualDelivery({
    id: 'manual:antonio:policy:auto-delete-series',
    kind: 'manual',
    profile: 'antonio',
    mode: 'aws',
    receivedAt: '2026-09-07T14:00:00.000Z',
    headers: {},
    body: '',
    manual: {
      command: 'set_policy',
      slackUserId: 'U123',
      policy: {
        decisionType: 'calendar_owned_native_recurrence_task_deleted',
        scope: 'profile',
        mode: 'auto',
        defaultAction: 'delete_whole_series',
      },
    },
  }, {});
  assert.equal(policies.saved.length, 1);
  assert.equal(policies.saved[0].defaultAction, 'delete_whole_series');
});

test('rolling mirror restore-task policy remains valid for explicit review', async () => {
  process.env.TODOIST_CALENDAR_SYNC_MANUAL_INTERVENTION_ENABLED = 'true';
  const policies = new FakePolicyStore();
  const notifier = new FakeNotifier();
  const service = new ManualInterventionService(new FakeDecisionStore(), notifier, async () => ({}), policies);
  await service.processManualDelivery({
    id: 'manual:antonio:policy:auto-restore',
    kind: 'manual',
    profile: 'antonio',
    mode: 'aws',
    receivedAt: '2026-09-07T14:00:00.000Z',
    headers: {},
    body: '',
    manual: {
      command: 'set_policy',
      slackUserId: 'U123',
      policy: {
        decisionType: 'calendar_owned_recurrence_task_deleted',
        scope: 'profile',
        mode: 'auto',
        defaultAction: 'restore_todoist_task',
      },
    },
  }, {});
  assert.equal(policies.saved.length, 1);
});

test('expired decision is atomically closed before provider clients are read', async () => {
  process.env.TODOIST_CALENDAR_SYNC_MANUAL_INTERVENTION_ENABLED = 'true';
  const decisions = new FakeDecisionStore();
  const notifier = new FakeNotifier();
  const mapping = mappedCalendarRecurrence();
  const decision = decisionFor('calendar_owned_recurrence_task_deleted', {
    decisionId: 'antonio-expired-decision',
    decisionDeadline: '2020-01-01T00:00:00.000Z',
    taskId: mapping.taskId,
    eventId: mapping.eventId,
    masterEventId: mapping.masterEventId,
    activeInstanceId: mapping.activeInstanceId,
    mappingSnapshot: mapping,
  });
  decisions.decisions.set(decision.decisionId, decision);
  const service = new ManualInterventionService(decisions, notifier, async () => {
    throw new Error('expired decision must not read providers');
  }, new FakePolicyStore());

  await service.processManualDelivery({
    id: 'manual:expired',
    kind: 'manual',
    profile: 'antonio',
    mode: 'aws',
    receivedAt: '2026-09-07T14:01:00.000Z',
    headers: {},
    body: '',
    manual: { decisionId: decision.decisionId, action: 'delete_whole_series', slackUserId: 'U123' },
  }, {});

  assert.equal(decisions.decisions.get(decision.decisionId).status, 'expired');
  assert.match(notifier.updated.at(-1).text, /expired/);
  assert.match(notifier.updated.at(-1).text, /No provider mutation/);
});

test('manual provider mutation is deferred while normal mutation circuit is open', async () => {
  process.env.TODOIST_CALENDAR_SYNC_MANUAL_INTERVENTION_ENABLED = 'true';
  const decisions = new FakeDecisionStore();
  const notifier = new FakeNotifier();
  const mapping = mappedCalendarRecurrence();
  const decision = decisionFor('calendar_owned_recurrence_task_deleted', {
    decisionId: 'antonio-circuit-decision',
    taskId: mapping.taskId,
    eventId: mapping.eventId,
    seriesId: mapping.seriesId,
    masterEventId: mapping.masterEventId,
    activeInstanceId: mapping.activeInstanceId,
    mappingSnapshot: mapping,
  });
  decisions.decisions.set(decision.decisionId, decision);
  const audits = [];
  let calendarWrites = 0;
  const state = {
    async syncBlocked() { return false; },
    async getMappingByTask() { return mapping; },
    async getRecurrenceLink() { return { owner: 'calendar', taskId: mapping.taskId, masterEventId: mapping.masterEventId, eventId: mapping.eventId }; },
    async mutationAllowed() { return false; },
    async recordMutation() { throw new Error('recordMutation must not run when circuit is open'); },
    async audit(profile, action, detail) { audits.push({ profile, action, detail }); },
  };
  const clients = async () => ({
    todoist: {
      async getTask() { const error = new Error('not found'); error.status = 404; throw error; },
    },
    calendar: {
      async getEvent() { return { id: 'master-1', recurrence: ['RRULE:FREQ=WEEKLY'] }; },
      async deleteEvent() { calendarWrites += 1; },
    },
  });
  const service = new ManualInterventionService(decisions, notifier, clients, new FakePolicyStore());

  await service.processManualDelivery({
    id: 'manual:circuit',
    kind: 'manual',
    profile: 'antonio',
    mode: 'aws',
    receivedAt: '2026-09-07T14:01:00.000Z',
    headers: {},
    body: '',
    manual: { decisionId: decision.decisionId, action: 'delete_whole_series', slackUserId: 'U123' },
  }, state);

  assert.equal(calendarWrites, 0);
  assert.equal(decisions.decisions.get(decision.decisionId).status, 'pending');
  assert.equal(audits.at(-1).action, 'manual_action_deferred_safety');
  assert.match(notifier.updated.at(-1).text, /deferred by the normal sync safety controls/);
});

test('calendar_wins recreates a missing Todoist side instead of DLQing the conflict', async () => {
  process.env.TODOIST_CALENDAR_SYNC_MANUAL_INTERVENTION_ENABLED = 'true';
  const decisions = new FakeDecisionStore();
  const notifier = new FakeNotifier();
  const mapping = {
    profile: 'antonio',
    eventId: 'event-1',
    taskId: 'missing-task',
    updatedAt: '2026-09-07T13:59:00.000Z',
  };
  const decision = decisionFor('both_sides_changed', {
    decisionId: 'antonio-both-sides-missing-task',
    taskId: mapping.taskId,
    eventId: mapping.eventId,
  });
  decisions.decisions.set(decision.decisionId, decision);
  const operations = [];
  const state = {
    async syncBlocked() { return false; },
    async getMappingByTask() { return mapping; },
    async mutationAllowed() { return true; },
    async recordMutation() { operations.push('state:recordMutation'); },
    async deleteMapping() { operations.push('state:deleteMapping'); },
    async putMapping(next) { operations.push(`state:putMapping:${next.taskId}`); },
    async requestReconciliation() { return reconciliationState(); },
  };
  const clients = async () => ({
    calendar: {
      async getEvent() {
        return { id: 'event-1', summary: 'Recovered appointment', start: { date: '2026-09-20' }, end: { date: '2026-09-21' } };
      },
    },
    todoist: {
      async getTask() { const error = new Error('not found'); error.status = 404; throw error; },
      async upsertTask() { operations.push('todoist:create'); return { id: 'task-new', content: 'Recovered appointment', due: { date: '2026-09-20' } }; },
    },
  });
  const service = new ManualInterventionService(decisions, notifier, clients, new FakePolicyStore());

  await service.processManualDelivery({
    id: 'manual:calendar-wins-recreate',
    kind: 'manual',
    profile: 'antonio',
    mode: 'aws',
    receivedAt: '2026-09-07T14:01:00.000Z',
    headers: {},
    body: '',
    manual: { decisionId: decision.decisionId, action: 'calendar_wins', slackUserId: 'U123' },
  }, state);

  assert.deepEqual(operations.slice(0, 3), [
    'todoist:create',
    'state:recordMutation',
    'state:putMapping:task-new',
  ]);
  assert.equal(decisions.decisions.get(decision.decisionId).status, 'resolved');
});

test('delete whole recurrence uses circuit/budgeted provider write before removing mapping ownership', async () => {
  process.env.TODOIST_CALENDAR_SYNC_MANUAL_INTERVENTION_ENABLED = 'true';
  const decisions = new FakeDecisionStore();
  const notifier = new FakeNotifier();
  const policies = new FakePolicyStore();
  const mapping = mappedCalendarRecurrence();
  const operations = [];

  const decision = decisionFor('calendar_owned_recurrence_task_deleted', {
    decisionId: 'antonio-calendar_owned_recurrence_task_deleted-test',
    taskId: 'task-1',
    eventId: 'instance-1',
    seriesId: 'series-1',
    masterEventId: 'master-1',
    activeInstanceId: 'instance-1',
    mappingSnapshot: mapping,
  });
  decisions.decisions.set(decision.decisionId, decision);

  const state = {
    async syncBlocked() { return false; },
    async getMappingByTask() { return mapping; },
    async getRecurrenceLink() { return { owner: 'calendar', taskId: mapping.taskId, masterEventId: mapping.masterEventId, eventId: mapping.eventId }; },
    async deleteMappingIfUnchanged() { operations.push('state:deleteMapping'); return true; },
    async mutationAllowed() { return true; },
    async deleteMapping() { operations.push('state:deleteMapping'); },
    async deleteRecurrenceLink() { operations.push('state:deleteRecurrenceLink'); },
    async recordMutation() { operations.push('state:recordMutation'); },
    async requestReconciliation() { return reconciliationState(); },
  };

  const clients = async () => ({
    todoist: {
      async getTask() { const error = new Error('not found'); error.status = 404; throw error; },
    },
    calendar: {
      async getEvent() { return { id: 'master-1', recurrence: ['RRULE:FREQ=WEEKLY'] }; },
      async deleteEvent(id) { operations.push(`calendar:delete:${id}`); },
    },
  });
  const service = new ManualInterventionService(decisions, notifier, clients, policies);
  await service.processManualDelivery({
    id: `manual:antonio:${decision.decisionId}:delete_whole_series`,
    kind: 'manual',
    profile: 'antonio',
    mode: 'aws',
    receivedAt: '2026-09-07T14:01:00.000Z',
    headers: {},
    body: '',
    manual: {
      decisionId: decision.decisionId,
      action: 'delete_whole_series',
      slackUserId: 'U123',
    },
  }, state);

  assert.deepEqual(operations.slice(0, 2), [
    'calendar:delete:master-1',
    'state:recordMutation',
  ]);
  assert.equal(decisions.decisions.get(decision.decisionId).status, 'resolved');
  assert.match(notifier.updated.at(-1).text, /Delete whole Calendar series/);
  assert.ok(notifier.updated.at(-1).blocks, 'resolved prompt should offer future policy controls');
});

test('unmapped conflict remains a non-blocking diagnostic without a manual decision', async (t) => {
  t.mock.method(ReviewStore.prototype, 'observeDecision', async () => {});
  process.env.TODOIST_CALENDAR_SYNC_MANUAL_INTERVENTION_ENABLED = 'true';
  const decisions = new FakeDecisionStore();
  const notifier = new FakeNotifier();
  const service = new ManualInterventionService(
    decisions, notifier,
    async () => ({
      todoist: { async getTask() { return { id: 'task-1', content: 'Renew annually', due: { date: '2027-01-01', is_recurring: true } }; } },
      calendar: { async getEvent() { return { id: 'legacy-event', status: 'confirmed', summary: 'Renew annually', start: { date: '2027-01-01' } }; } },
    }),
    new FakePolicyStore(),
  );
  const delivery = { ...todoistDeleteDelivery(), kind: 'reconcile', id: 'reconcile-1' };
  const detail = { taskId: 'task-1', eventId: 'legacy-event', mismatchCategories:['title_mismatch'],
    taskUpdatedAt:'2026-09-07T13:59:00.000Z', calendarEtag:'etag-1' };
  assert.equal((await service.observeAudit(delivery, 'antonio', 'todoist_snapshot_reconcile_unmapped_conflict', detail)).caseStatus, 'not_actionable');
  assert.equal((await service.observeAudit({ ...delivery, id: 'reconcile-2' }, 'antonio', 'todoist_snapshot_reconcile_unmapped_conflict', detail)).caseStatus, 'not_actionable');
  assert.equal(notifier.posted.length, 0);
});

test('provider conflicts never create or retain manual decisions', async (t) => {
  t.mock.method(ReviewStore.prototype, 'observeDecision', async () => {});
  process.env.TODOIST_CALENDAR_SYNC_MANUAL_INTERVENTION_ENABLED = 'true';
  const decisions=new FakeDecisionStore(),notifier=new FakeNotifier();
  const service=new ManualInterventionService(decisions,notifier,async()=>({
    todoist:{async getTask(){return {id:'task-1',content:'Annual task',due:{date:'2027-01-01',is_recurring:true}};}},
    calendar:{async getEvent(){return {id:'event-1',status:'confirmed',summary:'Changed event',start:{date:'2027-01-02'}};}},
  }),new FakePolicyStore());
  const delivery={...todoistDeleteDelivery(),kind:'reconcile',id:'reconcile-state-change',reconcile:{generation:'generation-2',reason:'manual'}};
  const first=await service.observeAudit(delivery,'antonio','todoist_snapshot_reconcile_unmapped_conflict',{
    taskId:'task-1',eventId:'event-1',mismatchCategories:['title_mismatch'],taskUpdatedAt:'task-v1',calendarEtag:'etag-v1',
  });
  const changed=await service.observeAudit(delivery,'antonio','todoist_snapshot_reconcile_unmapped_conflict',{
    taskId:'task-1',eventId:'event-1',mismatchCategories:['title_mismatch','start_mismatch'],taskUpdatedAt:'task-v2',calendarEtag:'etag-v2',
  });
  const repeated=await service.observeAudit({...delivery,id:'reconcile-state-change-2'},'antonio','todoist_snapshot_reconcile_unmapped_conflict',{
    taskId:'task-1',eventId:'event-1',mismatchCategories:['title_mismatch','start_mismatch'],taskUpdatedAt:'task-v2',calendarEtag:'etag-v2',
  });
  assert.equal(first.caseStatus,'not_actionable');
  assert.equal(changed.caseStatus,'not_actionable');
  assert.equal(repeated.caseStatus,'not_actionable');
  assert.equal(notifier.posted.length,0);
});

test('cancelled Calendar projection conflict is left for fresh reconciliation without a decision', async () => {
  process.env.TODOIST_CALENDAR_SYNC_MANUAL_INTERVENTION_ENABLED = 'true';
  const decisions = new FakeDecisionStore();
  const notifier = new FakeNotifier();
  const service = new ManualInterventionService(
    decisions, notifier,
    async () => ({
      todoist: { async getTask() { return { id: 'task-1', content: 'Renew annually', due: { date: '2027-01-01' } }; } },
      calendar: { async getEvent() { return { id: 'cancelled', status: 'cancelled', summary: 'Renew annually' }; } },
    }),
    new FakePolicyStore(),
  );
  const delivery = { ...todoistDeleteDelivery(), kind: 'reconcile' };
  const result = await service.observeAudit(delivery, 'antonio', 'todoist_snapshot_reconcile_cancelled_projection_blocked', {
    taskId: 'task-1', eventId: 'cancelled',
  });
  assert.equal(result.caseStatus, 'not_actionable');
  assert.equal(notifier.posted.length, 0);
});


test('unmapped conflicts no longer expose a manual retry action', async () => {
  process.env.TODOIST_CALENDAR_SYNC_MANUAL_INTERVENTION_ENABLED = 'true';
  const decisions = new FakeDecisionStore();
  const notifier = new FakeNotifier();
  const decision = decisionFor('todoist_unmapped_conflict', {
    decisionId: 'antonio-unmapped-retry-test',
  });
  decisions.decisions.set(decision.decisionId, decision);
  let requested = 0;
  const state = {
    async syncBlocked() { return false; },
    async requestReconciliation(profile, reason) {
      requested += 1;
      assert.equal(profile, 'antonio');
      assert.equal(reason, 'manual');
      return reconciliationState();
    },
  };
  const service = new ManualInterventionService(decisions, notifier, async () => ({}), new FakePolicyStore());

  await assert.rejects(service.processManualDelivery({
    id: 'manual:unmapped-retry',
    kind: 'manual',
    profile: 'antonio',
    mode: 'aws',
    receivedAt: '2026-09-07T14:01:00.000Z',
    headers: {},
    body: '',
    manual: { decisionId: decision.decisionId, action: 'reconcile_now', slackUserId: 'U123' },
  }, state), /not permitted/);

  assert.equal(requested, 0);
  assert.equal(decisions.decisions.get(decision.decisionId).status, 'pending');
  assert.equal(notifier.text.length, 0);
  assert.equal(notifier.updated.length, 0, 'the originating incident card stays open during reconciliation');
});

test('recurring Calendar identity ambiguity opens a review case without repair action', async () => {
  process.env.TODOIST_CALENDAR_SYNC_MANUAL_INTERVENTION_ENABLED = 'true';
  const decisions = new FakeDecisionStore();
  const notifier = new FakeNotifier();
  const service = new ManualInterventionService(
    decisions, notifier,
    async () => ({
      todoist: {
        async getTask(id) {
          return { id, content: 'Renewal task', due: { date: '2027-06-11', is_recurring: true } };
        },
      },
      calendar: {
        async getEvent(id) {
          return {
            id,
            status: 'confirmed',
            summary: 'Renewal series',
            start: { date: '2027-06-11' },
            recurrence: ['RRULE:FREQ=YEARLY'],
          };
        },
      },
    }),
    new FakePolicyStore(),
  );
  const result = await service.observeAudit(
    { ...todoistDeleteDelivery(), kind: 'reconcile', id: 'reconcile-calendar-only' },
    'antonio',
    'calendar_provider_pair_ambiguous',
    { eventId: 'series-event', seriesId: 'series-1', candidateTaskIds: ['task-a', 'task-b'] },
  );

  assert.equal(result.caseStatus, 'open');
  assert.equal(notifier.posted.length, 1);
  assert.deepEqual(notifier.posted[0].permittedActions.map(action => action.id), ['repair_from_calendar', 'leave_unchanged']);
  assert.equal(notifier.posted[0].context.repairEligible, false);
});

for (const mappingShape of ['master', 'occurrence', 'concurrent-edit']) {
  test(`repair_from_calendar verifies ${mappingShape} without stale rollback`, async () => {
    process.env.TODOIST_CALENDAR_SYNC_MANUAL_INTERVENTION_ENABLED = 'true';
    const profile = 'antonio';
    const projectId = profiles[profile].todoistProjectId;
    const calendarId = profiles[profile].calendarId;
    const task = { id: 'manual-honda', content: 'Honda MOT Bike Expiry', description: 'keep this',
      project_id: projectId, updated_at: 'todoist-v1', labels: ['vehicle'],
      due: { date: '2026-11-26', string: 'every year', is_recurring: true } };
    const master = { id: 'manual-honda-master', iCalUID: 'manual-honda-series', status: 'confirmed',
      etag: 'calendar-v1', summary: 'Honda MOT Bike Expiry renamed', description: 'keep this',
      start: { date: '2027-06-06' }, end: { date: '2027-06-07' },
      recurrence: ['RRULE:FREQ=YEARLY'], extendedProperties: { shared: {
        taskId: task.id, syncTaskId: task.id, syncProfile: profile, syncCalendarId: calendarId,
        syncMasterEventId: 'manual-honda-master',
      } } };
    const active = { id: 'manual-honda-master_20270606', status: 'confirmed',
      summary: master.summary, description: master.description, recurringEventId: master.id,
      originalStartTime: { date: '2027-06-06' }, start: { date: '2027-06-06' }, end: { date: '2027-06-07' } };
    const nextActive = { ...active, id: 'manual-honda-master_20280606',
      originalStartTime: { date: '2028-06-06' }, start: { date: '2028-06-06' }, end: { date: '2028-06-07' } };
    const mapping = { profile, projectId, calendarId, taskId: task.id,
      eventId: mappingShape === 'master' ? master.id : active.id, seriesId: master.iCalUID,
      masterEventId: master.id, activeInstanceId: active.id, originalStart: '2027-06-06',
      activeEffectiveStart: '2027-06-06', mappingRevision: 1,
      syncedTitle: task.content, syncedDescription: task.description, updatedAt: '2026-11-27T10:00:00.000Z' };
    const comment = { id: 'manual-honda-map', project_id: projectId,
      content: serializeMappingComment(mapping, projectId) };
    const tasks = new Map([[task.id, structuredClone(task)]]);
    const comments = [comment];
    let repairWrites = 0;
    const clients = {
      todoist: {
        async listProjectComments() { return comments; },
        async getTask(id) { return structuredClone(tasks.get(id)); },
        async getTimeZone() { return 'Europe/London'; },
        async upsertTask(payload, id) {
          repairWrites++;
          const next = { ...tasks.get(id), ...payload, id, project_id: projectId, labels: ['vehicle'], updated_at: 'todoist-v2' };
          tasks.set(id, mappingShape === 'concurrent-edit' ? { ...next, content: 'Concurrent user edit', updated_at: 'todoist-v3' } : next);
          return structuredClone(next);
        },
        async upsertProjectComment(_projectId, content, id) {
          comment.id = id || comment.id;
          comment.content = content;
          return comment;
        },
        async updateComment(id, content) { comment.content = content; return comment; },
      },
      calendar: {
        async getEvent(id) { return structuredClone(id === master.id ? master : active); },
        async getTimeZone() { return 'Europe/London'; },
        async listInstancesInWindow() { return [structuredClone(active), structuredClone(nextActive)]; },
        async listExplicitSeriesExceptions() { return []; },
      },
    };
    const decision = decisionFor('calendar_recurrence_conflict', {
      decisionId: `antonio-calendar-repair-${mappingShape}`, taskId: task.id,
      eventId: master.id, masterEventId: master.id, activeInstanceId: active.id,
      seriesId: master.iCalUID, context: { repairEligible: true },
    });
    const decisions = new FakeDecisionStore();
    decisions.decisions.set(decision.decisionId, decision);
    const notifier = new FakeNotifier();
    const service = new ManualInterventionService(decisions, notifier, async () => clients, new FakePolicyStore());
    const state = { async syncBlocked() { return false; }, async mutationAllowed() { return true; }, async audit() {}, async recordMutation() {},
      async getMappingByTask(profileId, taskId) { return profileId === profile && taskId === task.id ? mapping : undefined; },
      async putMapping(next) { Object.assign(mapping, next); } };

    await service.processManualDelivery({ id: `manual-repair-${mappingShape}`, kind: 'manual', profile,
      mode: 'aws', receivedAt: '2026-11-27T10:01:00.000Z', headers: {}, body: '',
      manual: { decisionId: decision.decisionId, action: 'repair_from_calendar', slackUserId: 'U123' } }, state);


    const repaired = tasks.get(task.id);
    assert.equal(repairWrites, 1);
    if (mappingShape === 'concurrent-edit') {
      assert.equal(repaired.content, 'Concurrent user edit');
      assert.equal(decisions.decisions.get(decision.decisionId).status, 'stale');
      assert.equal(mapping.mappingRevision, 1);
      assert.match(notifier.updated.at(-1).text, /repair write was attempted/);
      return;
    }
    assert.equal(repaired.content, master.summary);
    assert.deepEqual(repaired.due, { date: '2027-06-06', string: 'every 6 Jun starting 6 Jun 2027', lang: 'en', is_recurring: true });
    assert.equal(repaired.description, task.description);
    assert.deepEqual(repaired.labels, ['vehicle']);
    const committedMapping = JSON.parse(comment.content.split('\n').slice(1).join('\n'));
    assert.equal(committedMapping.mappingRevision, 2);
    assert.equal(committedMapping.syncBaseline.version, 2);
    assert.equal(decisions.decisions.get(decision.decisionId).status, 'resolved');
  });
}

test('unsupported recurrence projection opens a Todoist-only review decision', async () => {
  process.env.TODOIST_CALENDAR_SYNC_MANUAL_INTERVENTION_ENABLED = 'true';
  const decisions = new FakeDecisionStore();
  const notifier = new FakeNotifier();
  const task = { id: 'task-unsupported', content: 'Quarterly on month end', due: {
    date: '2027-01-31', string: 'every 3 months on the last day', is_recurring: true,
  } };
  let providerWrites = 0;
  const service = new ManualInterventionService(decisions, notifier, async () => ({
    todoist: { async getTask() { return task; }, async upsertTask() { providerWrites += 1; } },
    calendar: {},
  }), new FakePolicyStore());
  const delivery = { ...todoistDeleteDelivery(), kind: 'todoist', id: 'unsupported-recurrence' };
  const observed = await service.observeAudit(delivery, 'antonio', 'todoist_recurrence_unsupported_rule', {
    taskId: task.id, outcome: 'source_left_unchanged', existingMirrorPreserved: false,
  });

  assert.equal(observed.caseStatus, 'open');
  assert.equal(notifier.posted.length, 1);
  assert.equal(notifier.posted[0].type, 'unsupported_recurrence');
  assert.equal(notifier.posted[0].taskId, task.id);
  assert.deepEqual(notifier.posted[0].permittedActions.map(action => action.id), ['keep_todoist_only']);
  assert.equal(notifier.posted[0].context.todoistRecurrenceText, task.due.string);

  await service.processManualDelivery({
    ...todoistDeleteDelivery(), kind: 'manual', id: 'manual-unsupported-recurrence',
    manual: { decisionId: notifier.posted[0].decisionId, action: 'keep_todoist_only', slackUserId: 'U123' },
  }, { async syncBlocked() { return false; } });
  assert.equal(decisions.decisions.get(notifier.posted[0].decisionId).status, 'resolved');
  assert.equal(providerWrites, 0);
});

test('benign unsupported recurrence telemetry does not open an intervention case', async () => {
  process.env.TODOIST_CALENDAR_SYNC_MANUAL_INTERVENTION_ENABLED = 'true';
  const service = new ManualInterventionService(new FakeDecisionStore(), new FakeNotifier(), async () => ({}), new FakePolicyStore());
  const result = await service.observeAudit(todoistDeleteDelivery(), 'antonio', 'todoist_recurrence_unsupported_rule', {
    taskId: 'task-unsupported', outcome: 'source_left_unchanged', nonBlocking: true,
  });
  assert.equal(result.caseStatus, 'not_actionable');
});

test('reconciliation actions cannot be saved as automatic policies', async () => {
  for (const policy of Object.values(MANUAL_DECISION_CATALOG)) {
    for (const action of policy.actions.filter((candidate) => candidate.id === 'reconcile_now')) {
      assert.notEqual(action.autoAllowed, true);
    }
  }
});

test('saved automatic reconciliation policies fall back to an explicit decision', async () => {
  process.env.TODOIST_CALENDAR_SYNC_MANUAL_INTERVENTION_ENABLED = 'true';
  const decisions = new FakeDecisionStore();
  const notifier = new FakeNotifier();
  const service = new ManualInterventionService(decisions, notifier, async () => {
    throw new Error('provider clients must not be read');
  }, new FakePolicyStore({ mode: 'auto', defaultAction: 'reconcile_now', source: 'profile' }));
  await service.observeAudit({ ...todoistDeleteDelivery(), kind: 'reconcile' }, 'antonio', 'reconciliation_circuit_open_deferred', {});
  assert.equal(notifier.posted.length, 1);
  assert.equal(notifier.posted[0].policyMode, 'prompt');
  assert.equal(notifier.posted[0].status, 'pending');
});

test('old queued AUTO_POLICY reconciliation actions require a new Slack click', async () => {
  const decisions = new FakeDecisionStore();
  const notifier = new FakeNotifier();
  const decision = decisionFor('operational_dlq', {
    permittedActions: [{ id: 'reconcile_now', label: 'Reconcile', autoAllowed: true }],
  });
  decisions.decisions.set(decision.decisionId, decision);
  const service = new ManualInterventionService(decisions, notifier);
  await service.processManualDelivery({
    ...todoistDeleteDelivery(), kind: 'manual',
    manual: { decisionId: decision.decisionId, action: 'reconcile_now', slackUserId: 'AUTO_POLICY' },
  }, { async requestReconciliation() { throw new Error('automatic reconciliation must not run'); } });
  assert.equal(notifier.posted.length, 1);
  assert.equal(decisions.decisions.get(decision.decisionId).status, 'pending');
  assert.equal(notifier.posted[0].permittedActions[0].autoAllowed, undefined);
});

for (const entry of ['decision', 'command']) {
  test(`coalesced ${entry} requests point to the active run instead of promising another outcome`, async () => {
    const decisions = new FakeDecisionStore();
    const notifier = new FakeNotifier();
    notifier.postText = async (text) => { notifier.text.push(text); return '2.000'; };
    const decision = decisionFor('operational_dlq', { slackChannelId: 'CSECOND', slackMessageTs: '2.000' });
    decisions.decisions.set(decision.decisionId, decision);
    const service = new ManualInterventionService(decisions, notifier);
    const state = {
    async syncBlocked() { return false; },
      async requestReconciliation() {
        const result = reconciliationState();
        result.state.slackChannelId = 'CFIRST';
        result.state.slackThreadTs = '1.000';
        return result;
      },
    };
    await service.processManualDelivery({
      ...todoistDeleteDelivery(), kind: 'manual',
      manual: { slackUserId: 'U123', slackChannelId: 'CSECOND', ...(entry === 'command'
        ? { command: 'reconcile_now' } : { decisionId: decision.decisionId, action: 'reconcile_now' }) },
    }, state);
    assert.match(notifier.text.at(-1), /already active/);
    assert.match(notifier.text.at(-1), /https:\/\/example.slack.com\/archives\/CFIRST\/p1000/);
    assert.doesNotMatch(notifier.text.at(-1), /final outcome in this thread/);
    if (entry === 'command') assert.match(notifier.updated.at(-1).text, /already active/);
  });
}

for (const protection of ['activeRepair','excluded','rejectedPair']) {
  for (const ownRepair of [false,true]) test(`Slack Calendar-wins action handles ${protection} with ownRepair=${ownRepair}`,async t=>{
    process.env.STATE_TABLE_NAME ||= 'test-state';
    const decisions=new FakeDecisionStore(),notifier=new FakeNotifier(),writes=[];
    const decision=decisionFor('both_sides_changed',{decisionId:'protected-pair',taskId:'task-1',eventId:'event-1'});
    decisions.decisions.set(decision.decisionId,decision);
    t.mock.method(documentClient,'send',async()=>({}));
    t.mock.method(ReviewStore.prototype,'get',async pk=>pk.startsWith('REJECTED_PAIR#')&&protection==='rejectedPair'
      ?{operationId:ownRepair?'repair':'another-repair'}:undefined);
    t.mock.method(SyncControls.prototype,'control',async()=>({
      activeRepair:ownRepair?'repair':protection==='activeRepair'?'other-repair':undefined,
      excluded:protection==='excluded',
    }));
    t.mock.method(SyncControls.prototype,'rejected',async()=>protection==='rejectedPair');
    const state={
      repairOperationId:ownRepair?'repair':undefined,
      syncBlocked:StateRepository.prototype.syncBlocked,
      async getMappingByTask(){return {profile:'antonio',taskId:'task-1',eventId:'event-1'};},
      async mutationAllowed(){return true;},async recordMutation(){},async audit(){},
    };
    const service=new ManualInterventionService(decisions,notifier,async()=>({
      calendar:{async getEvent(){return {id:'event-1',summary:'Calendar title',status:'confirmed',start:{date:'2099-12-18'}};}},
      todoist:{async getTask(){return {id:'task-1',content:'Old title'};},async upsertTask(value){writes.push(value);return {id:'task-1',...value};}},
    }),new FakePolicyStore());
    await service.processManualDelivery({id:'manual-protected',kind:'manual',profile:'antonio',mode:'aws',headers:{},body:'',
      manual:{decisionId:decision.decisionId,action:'calendar_wins'}},state);
    const persistentlyRejected = protection === 'rejectedPair';
    const blocked = !persistentlyRejected && !ownRepair;
    assert.equal(writes.length,blocked?0:1);
    assert.equal(decision.status,blocked?'pending':'resolved');
    if(blocked)assert.match(notifier.updated[0].text,/protected by an in-flight repair or explicit exclusion/);
  });
}

test('manual provider writes recheck a barrier established after initial decision validation',async t=>{
  process.env.STATE_TABLE_NAME ||= 'test-state';
  const decisions=new FakeDecisionStore(),notifier=new FakeNotifier();let barrier=false,writes=0;
  const decision=decisionFor('both_sides_changed',{decisionId:'new-barrier',taskId:'task-1',eventId:'event-1'});
  decisions.decisions.set(decision.decisionId,decision);
  t.mock.method(documentClient,'send',async()=>({}));
  t.mock.method(SyncControls.prototype,'control',async()=>barrier?{activeRepair:'another-repair'}:undefined);
  t.mock.method(SyncControls.prototype,'rejected',async()=>false);
  const state={syncBlocked:StateRepository.prototype.syncBlocked,
    async getMappingByTask(){return {profile:'antonio',taskId:'task-1',eventId:'event-1'};},
    async mutationAllowed(){return true;},async recordMutation(){},async audit(){},
  };
  const service=new ManualInterventionService(decisions,notifier,async()=>({
    calendar:{async getEvent(){barrier=true;return {id:'event-1',summary:'Calendar title',status:'confirmed',start:{date:'2099-12-18'}};}},
    todoist:{async getTask(){return {id:'task-1',content:'Old title'};},async upsertTask(){writes++;}},
  }),new FakePolicyStore());
  await service.processManualDelivery({id:'late-barrier',kind:'manual',profile:'antonio',mode:'aws',headers:{},body:'',
    manual:{decisionId:decision.decisionId,action:'calendar_wins'}},state);
  assert.ok(barrier);assert.equal(writes,0);assert.equal(decision.status,'pending');
});


test("pending Slack alerts offer a separate non-policy Dismiss alert button", () => {
  for (const type of ["calendar_recurrence_conflict", "operational_dlq", "operational_reconciliation_stuck"]) {
    const decision = decisionFor(type);
    const blocks = decisionBlocks(decision);
    assert.doesNotMatch(JSON.stringify(blocks), /gcp_sync_decision_open_review|calendar-sync\.alf-broadcast\.co\.uk\/review/);
    const buttons = blocks.flatMap(block => block.elements || [])
      .filter(button => button.action_id === "gcp_sync_decision_dismiss_alert");
    assert.equal(buttons.length, 1);
    assert.equal(buttons[0].text.text, "Dismiss alert");
    assert.equal(buttons[0].style, undefined);
    assert.deepEqual(JSON.parse(buttons[0].value), {
      realm: "gcp-sync", profile: decision.profile, decisionId: decision.decisionId,
      action: "dismiss_alert", confirmRequired: false,
    });
    assert.equal(MANUAL_DECISION_CATALOG[type].actions.some(a => a.id === "dismiss_alert"), false);
    assert.equal(decisionBlocks({ ...decision, status: "resolved" }).flatMap(b => b.elements || [])
      .some(b => b.action_id === "gcp_sync_decision_dismiss_alert"), false);
  }
});

test("Slack dismissal closes only the exact review using its current message and revision", async () => {
  for (const scenario of ["success", "repeat", "wrong-profile", "old-message", "missing-user",
    "auto-policy", "not-open", "repair-raced"]) {
    const store = new FakeDecisionStore(), notifier = new FakeNotifier();
    const decision = decisionFor("operational_dlq", { slackChannelId: "C123", slackMessageTs: "123.456" });
    store.decisions.set(decision.decisionId, decision);
    let calls = 0;
    const review = {
      async getCase(id) {
        assert.equal(id, decision.decisionId);
        return { id, profile: decision.profile, updatedAt: "revision-1",
          status: scenario === "not-open" ? "repairing" : "open" };
      },
      async dismissCase(id, result, guard) {
        calls++;
        assert.equal(id, decision.decisionId);
        assert.deepEqual(guard, { profile: "antonio", updatedAt: "revision-1", channel: "C123", messageTs: "123.456", userId: "U123" });
        if (scenario === "repair-raced") throw Object.assign(new Error("changed"), { status: 409 });
        await store.finish(id, "resolved", result, guard.userId);
        return { id, status: "dismissed" };
      },
    };
    const forbidden = () => { throw new Error("dismissal must not perform sync work"); };
    const service = new ManualInterventionService(store, notifier, forbidden,
      new Proxy({}, { get: () => forbidden }), forbidden, review);
    const state = new Proxy({}, { get: () => forbidden });
    const delivery = {
      ...todoistDeleteDelivery(), kind: "manual", profile: scenario === "wrong-profile" ? "home" : "antonio",
      manual: { decisionId: decision.decisionId, action: "dismiss_alert",
        slackUserId: scenario === "missing-user" ? undefined : scenario === "auto-policy" ? "AUTO_POLICY" : "U123",
        slackChannelId: "C123", slackMessageTs: scenario === "old-message" ? "old" : "123.456" },
    };
    await service.processManualDelivery(delivery, state);
    if (scenario === "repeat") await service.processManualDelivery(delivery, state);
    const successful = scenario === "success" || scenario === "repeat";
    assert.equal(calls, successful || scenario === "repair-raced" ? 1 : 0, scenario);
    assert.equal(decision.status, successful ? "resolved" : "pending", scenario);
    assert.equal(notifier.updated.length, successful ? scenario === "repeat" ? 2 : 1 : 0, scenario);
    if (successful) assert.match(notifier.updated[0].text, /Dismissed.*remain unchanged/);
  }
});
