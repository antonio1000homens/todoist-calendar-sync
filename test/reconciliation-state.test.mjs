import assert from 'node:assert/strict';
import test from 'node:test';
process.env.STATE_TABLE_NAME ||= 'test-reconciliation-state';
const { StateRepository, reconciliationDiagnosticOutcome, reconciliationSummary } = await import('../dist/repository.js');
const { reconciliationDatabase } = await import('./support/reconciliation-state.mjs');
const { formatReconciliationOutcome } = await import('../dist/reconciliation-outcomes.js');

const old = new Date(Date.now() - 30 * 60_000).toISOString();
function run(overrides = {}) {
  return { pk: 'RECONCILE#home', sk: 'STATE', profile: 'home', pending: true, generation: 'old',
    reason: 'manual', requestedAt: old, lastRequestedAt: old, ...overrides };
}

for (const timestamp of ['lastStartedAt', 'lastEnqueuedAt']) {
  test(`manual retry replaces a stalled legacy run with only ${timestamp}`, async (t) => {
    const previous = run({ [timestamp]: old });
    const db = reconciliationDatabase(t, [previous]);
    const result = await new StateRepository().requestReconciliation('home', 'manual');
    assert.equal(result.created, true);
    assert.notEqual(result.state.generation, previous.generation);
    assert.equal(db.get('RECONCILE_RUN#home#old').generation, 'old');
    assert.equal(db.get('RECONCILE#home').generation, result.state.generation);
  });
}

test('manual reconciliation re-enqueues a stale accepted generation with no worker start', async (t) => {
  const previous = run({ status: 'queued', queueState: 'accepted', lastEnqueuedAt: old, lastProgressAt: old });
  const db = reconciliationDatabase(t, [previous]);
  const result = await new StateRepository().requestReconciliation('home', 'manual');

  assert.equal(result.created, true);
  assert.equal(result.shouldEnqueue, true);
  assert.notEqual(result.state.generation, previous.generation);
  assert.equal(db.get('RECONCILE_RUN#home#old').generation, previous.generation);
  assert.equal(db.get('RECONCILE#home').pending, true);
});

test('a legacy run that resumes during retry is coalesced instead of superseded', async (t) => {
  const db = reconciliationDatabase(t, [run({ lastStartedAt: old })]);
  db.fault.beforeWrite = (items) => {
    items.get(JSON.stringify(['RECONCILE#home', 'STATE'])).lastProgressAt = new Date().toISOString();
  };
  const result = await new StateRepository().requestReconciliation('home', 'manual');
  assert.equal(result.created, false);
  assert.equal(result.state.generation, 'old');
});

test('progress and terminal results persist with reserved attributes aliased', async (t) => {
  const db = reconciliationDatabase(t, [run({ result: { repaired: 2 } })]);
  const state = new StateRepository();
  await state.addReconciliationProgress('home', 'old', { repaired: 1, scanned: 5 });
  assert.deepEqual(db.get('RECONCILE#home').result, { repaired: 3, scanned: 5 });
  await state.completeReconciliation('home', 'old', 1, db.get('RECONCILE#home').result);
  assert.equal(db.get('RECONCILE#home').status, 'needs_review');
  assert.equal(db.get('RECONCILE_OUTCOME#home', 'old').notificationPending, true);
  assert.deepEqual(db.get('RECONCILE_OUTCOME#home', 'old').result, { repaired: 3, scanned: 5 });
});

for (const initialRevision of [undefined, 0, 3]) {
  test(`progress updates supply only referenced DynamoDB values (initial revision: ${initialRevision})`, async (t) => {
    const db = reconciliationDatabase(t, [run(initialRevision === undefined ? {} : { progressRevision: initialRevision })]);
    const state = new StateRepository();
    for (let sequence = 0; sequence < 2; sequence++) {
      await state.addReconciliationProgress('home', 'old', { scanned: 20 }, {
        phase: 'mapped', sequence, deliveryId: `chunk-${sequence}`, observedAt: old,
      });
    }
    const updates = db.calls.filter(command => command.constructor.name === 'UpdateCommand');
    assert.equal(updates.length, 2);
    for (const [index, command] of updates.entries()) {
      const input = command.input;
      // DynamoDB rejects unused expression values, even when the condition succeeds.
      const referenced = new Set(`${input.UpdateExpression} ${input.ConditionExpression}`.match(/:[A-Za-z0-9_]+/g));
      assert.deepEqual(new Set(Object.keys(input.ExpressionAttributeValues)), referenced);
      const expectedRevision = index === 0 ? initialRevision : (initialRevision ?? 0) + 1;
      if (expectedRevision === undefined) {
        assert.match(input.ConditionExpression, /attribute_not_exists\(progressRevision\)/);
        assert.equal(Object.hasOwn(input.ExpressionAttributeValues, ':revision'), false);
      } else {
        assert.match(input.ConditionExpression, /progressRevision = :revision/);
        assert.equal(input.ExpressionAttributeValues[':revision'], expectedRevision);
      }
    }
    assert.equal(db.get('RECONCILE#home').progressRevision, (initialRevision ?? 0) + 2);
    assert.deepEqual(db.get('RECONCILE#home').result, { scanned: 40 });
  });
}

test('reconciliation progress checkpoint replay and concurrent redelivery count each phase once', async (t) => {
  const db = reconciliationDatabase(t, [run()]);
  const state = new StateRepository();
  const mapped = { phase: 'mapped', sequence: 4, deliveryId: 'chunk-4', observedAt: old };
  await Promise.all([
    state.addReconciliationProgress('home', 'old', { scanned: 20, repaired: 2 }, mapped),
    state.addReconciliationProgress('home', 'old', { scanned: 20, repaired: 2 }, mapped),
  ]);
  await state.addReconciliationProgress('home', 'old', { calendar_scanned: 7 }, {
    phase: 'calendar', sequence: 4, deliveryId: 'chunk-4', observedAt: old,
  });
  await state.addReconciliationProgress('home', 'old', { scanned: 20, repaired: 2 }, mapped);
  assert.deepEqual(db.get('RECONCILE#home').result, { scanned: 20, repaired: 2, calendar_scanned: 7 });
  assert.equal(db.get('RECONCILE#home').progressRevision, 2);
});

test('recurrence details are deduplicated, capped per category and retained in the outcome', async (t) => {
  const db = reconciliationDatabase(t, [run()]);
  const state = new StateRepository();
  const details = Array.from({ length: 52 }, (_, index) => ({
    category: 'unsupported', provider: 'todoist', id: `task-${index}`, reason: 'unsupported',
  }));
  details.push({ category: 'excluded', provider: 'calendar', id: 'master', reason: 'completed', counterpartUrl: 'https://app.todoist.com/app/task/verified' });
  await state.addReconciliationProgress('home', 'old', { recurrence_unsupported: 52, recurrence_excluded: 1 }, undefined, details);
  await state.addReconciliationProgress('home', 'old', {}, undefined, [details[0], details[52]]);
  const saved = db.get('RECONCILE#home');
  assert.equal(saved.recurrenceDetails.filter(item => item.category === 'unsupported').length, 50);
  assert.equal(saved.recurrenceDetails.filter(item => item.category === 'excluded').length, 1);
  await state.completeReconciliation('home', 'old', 0, saved.result);
  assert.deepEqual(db.get('RECONCILE_OUTCOME#home', 'old').recurrenceDetails, saved.recurrenceDetails);
});

test('chunk replay preserves recurrence details in the delivered outcome without a provider URL', async (t) => {
  const db = reconciliationDatabase(t, [run()]);
  const state = new StateRepository();
  const checkpoint = { phase: 'mapped', sequence: 1, deliveryId: 'chunk-1', observedAt: old };
  const detail = { category: 'unsupported', provider: 'todoist', id: 'task-1', title: 'Example task', reason: 'Reason unavailable' };
  await state.addReconciliationProgress('home', 'old', { recurrence_unsupported: 1 }, checkpoint, [detail]);
  await state.addReconciliationProgress('home', 'old', { recurrence_unsupported: 1 }, checkpoint, [detail]);
  const progress = db.get('RECONCILE#home');
  assert.equal(progress.result.recurrence_unsupported, 1);
  assert.deepEqual(progress.recurrenceDetails, [detail]);
  await state.completeReconciliation('home', 'old', 0, progress.result);
  const message = formatReconciliationOutcome(db.get('RECONCILE_OUTCOME#home', 'old'));
  assert.match(message, /Unsupported recurrences: 1/);
  assert.match(message, /Example task/);
  assert.match(message, /Reason unavailable/);
  assert.match(message, /No action required/);
});

test('scheduled reconciliation records operational completion without creating a Slack notification', async (t) => {
  const db = reconciliationDatabase(t, [run({ reason: 'scheduled', requester: 'scheduler' })]);
  await new StateRepository().completeReconciliation('home', 'old', 0, { scanned: 12 });
  assert.equal(db.get('RECONCILE#home').notificationPending, false);
  assert.equal(db.get('RECONCILE_OUTCOME#home', 'old').notificationPending, false);
  assert.equal(db.get('RECONCILE_OUTCOME#home', 'old').result.scanned, 12);
});

for (const terminal of ['succeeded', 'needs_review']) {
  test(`run-scoped ${terminal} summary remains distinct from open review cases after an earlier failure`, async (t) => {
    const db = reconciliationDatabase(t, [run()]);
    const state = new StateRepository();
    await state.recordReconciliationFailure('home', 'old', 'previous generation failed');
    const next = await state.requestReconciliation('home', 'manual');
    await state.completeReconciliation('home', next.state.generation, terminal === 'needs_review' ? 1 : 0, { repaired: 4 });
    const latest = db.get('RECONCILE#home');
    const summary = reconciliationSummary(latest, 2);
    assert.equal(summary.runStatus, terminal);
    assert.equal(summary.runUnresolved, terminal === 'needs_review' ? 1 : 0);
    assert.equal(summary.actionableCaseCount, 2);
    assert.equal(summary.inboxClear, false);
    assert.equal((await state.getReconciliationOutcome('home', 'old')).status, 'failed');
  });
}

test('reconciliation diagnostics persist accepted delivery, checkpoint, and next cursor', async (t) => {
  const db = reconciliationDatabase(t, [run()]);
  const state = new StateRepository();
  await state.markReconciliationEnqueued('home', 'old', 'reconcile:home:old');
  assert.equal(db.get('RECONCILE#home').queueState, 'accepted');
  await state.beginReconciliation('home', 'old', 'reconcile:home:old');
  await state.addReconciliationProgress('home', 'old', { scanned: 25 }, {
    phase: 'mapped', sequence: 1, deliveryId: 'reconcile:home:old', afterTaskId: 'task-25', observedAt: old,
  });
  await state.markReconciliationEnqueued('home', 'old', 'reconcile:home:old:chunk:2', {
    phase: 'mapped', sequence: 2, deliveryId: 'reconcile:home:old:chunk:2', afterTaskId: 'task-50',
  });
  const saved = db.get('RECONCILE#home');
  assert.equal(saved.queueState, 'accepted');
  assert.equal(saved.lastStartedDeliveryId, 'reconcile:home:old');
  assert.equal(saved.progressCheckpoint.afterTaskId, 'task-25');
  assert.equal(saved.nextContinuation.deliveryId, 'reconcile:home:old:chunk:2');
  assert.equal(saved.nextContinuation.afterTaskId, 'task-50');
});

test('superseded reconciliation deliveries cannot restart after a newer chunk is queued', async (t) => {
  const db = reconciliationDatabase(t, [run()]);
  const state = new StateRepository();
  await state.markReconciliationEnqueued('home', 'old', 'reconcile:home:old');
  assert.equal(await state.beginReconciliation('home', 'old', 'reconcile:home:old'), true);
  await state.markReconciliationEnqueued('home', 'old', 'reconcile:home:old:chunk:1', {
    phase: 'mapped', sequence: 1, deliveryId: 'reconcile:home:old:chunk:1', afterTaskId: 'task-20',
  });
  assert.equal(await state.beginReconciliation('home', 'old', 'reconcile:home:old'), false);
  assert.equal(await state.beginReconciliation('home', 'old', 'reconcile:home:old:chunk:1'), true);
  assert.equal(db.get('RECONCILE#home').lastStartedDeliveryId, 'reconcile:home:old:chunk:1');
});

test('concurrent duplicate reconciliation deliveries acquire only one lease', async (t) => {
  const db = reconciliationDatabase(t, [run()]);
  const state = new StateRepository();
  const results = await Promise.all([
    state.beginReconciliation('home', 'old', 'reconcile:home:old'),
    state.beginReconciliation('home', 'old', 'reconcile:home:old'),
  ]);
  assert.deepEqual(results.sort(), [false, true]);
  assert.equal(db.get('RECONCILE#home').lastStartedDeliveryId, 'reconcile:home:old');
});

test('an expired reconciliation worker lease can retry once after maximum Lambda runtime', async (t) => {
  const db = reconciliationDatabase(t, [run({
    lastStartedAt: old,
    lastStartedDeliveryId: 'reconcile:home:old',
  })]);
  const retryState = new StateRepository();
  assert.equal(await retryState.beginReconciliation('home', 'old', 'reconcile:home:old'), true,
    'a redelivery can resume after the maximum Lambda execution time plus margin');
  assert.equal(await retryState.beginReconciliation('home', 'old', 'reconcile:home:old'), false,
    'the renewed lease rejects another concurrent attempt');
  assert.notEqual(db.get('RECONCILE#home').lastStartedAt, old);
});

test('unresolved reconciliation diagnostics are run-scoped, idempotent, bounded, and retain case status', async (t) => {
  const db = reconciliationDatabase(t, [run()]);
  const state = new StateRepository();
  const detail = { taskId: 'task-7', eventId: 'e'.repeat(256), seriesId: 'series-7', recurrenceOwner: 'calendar',
    taskUpdatedAt: 'task-v1', calendarEtag: 'etag-v1', mismatchCategories: ['start_mismatch'], taskTitle: 'sensitive title' };
  await state.recordReconciliationDiagnostic('home', 'old', 'delivery-1', 'todoist_snapshot_reconcile_unmapped_conflict', detail,
    { caseId: 'home-decision-1', caseStatus: 'dismissed' });
  await state.recordReconciliationDiagnostic('home', 'old', 'delivery-2', 'todoist_snapshot_reconcile_unmapped_conflict', detail,
    { caseId: 'home-decision-1', caseStatus: 'dismissed' });
  await state.recordReconciliationDiagnostic('home', 'old', 'delivery-3', 'todoist_snapshot_reconcile_unmapped_conflict',
    { ...detail, calendarEtag: 'etag-v2' }, { caseId: 'home-decision-2', caseStatus: 'open' });
  await state.recordReconciliationDiagnostic('home', 'new-generation', 'delivery-4', 'todoist_snapshot_reconcile_unmapped_conflict', detail);
  await state.recordReconciliationDiagnostic('work', 'old', 'delivery-work', 'todoist_snapshot_reconcile_unmapped_conflict',
    { taskId: 'work-only-task', eventId: 'work-only-event' });
  await state.recordReconciliationDiagnostic('home', 'old', 'delivery-5', 'todoist_snapshot_reconcile_baseline_established', detail);

  const first = await state.listReconciliationDiagnostics('home', 'old', 1);
  assert.equal(first.items.length, 1);
  assert.ok(first.next);
  const second = await state.listReconciliationDiagnostics('home', 'old', 1, first.next);
  assert.equal(second.items.length, 1);
  assert.equal(second.next, undefined);
  assert.equal(first.items[0].outcome, 'conflict');
  assert.equal(first.items[0].taskId, 'task-7');
  assert.equal(first.items[0].eventId, detail.eventId);
  assert.equal(first.items[0].recurrenceOwner, 'calendar');
  assert.equal(first.items[0].detail.taskTitle, undefined);
  assert.deepEqual(new Set([first.items[0].caseStatus, second.items[0].caseStatus]), new Set(['dismissed','open']));
  assert.equal((await state.listReconciliationDiagnostics('home', 'new-generation')).items.length, 1);
  const homeRows = await state.listReconciliationDiagnostics('home', 'old', 50);
  const workRows = await state.listReconciliationDiagnostics('work', 'old', 50);
  assert.ok(homeRows.items.every(item => item.profile === 'home' && item.taskId !== 'work-only-task'));
  assert.deepEqual(workRows.items.map(item => item.taskId), ['work-only-task']);
});

test('consolidated duplicates and Calendar mutation-budget exhaustion persist actionable item identities', async (t) => {
  const db = reconciliationDatabase(t, [run()]);
  const state = new StateRepository();
  assert.equal(reconciliationDiagnosticOutcome('todoist_snapshot_consolidated_duplicate_ignored'), 'blocked');
  assert.equal(reconciliationDiagnosticOutcome('calendar_snapshot_reconcile_mutation_budget_exhausted'), 'blocked');
  await state.recordReconciliationDiagnostic('home', 'old', 'delivery-duplicate',
    'todoist_snapshot_consolidated_duplicate_ignored', {
      taskId: 'discarded-task', discardedTaskId: 'discarded-task', retainedTaskId: 'retained-task', decisionId: 'decision-1',
    });
  await state.recordReconciliationDiagnostic('home', 'old', 'delivery-budget',
    'calendar_snapshot_reconcile_mutation_budget_exhausted', { eventId: 'blocked-event', reason: 'mutation_budget_exhausted' });

  const { items } = await state.listReconciliationDiagnostics('home', 'old');
  const duplicate = items.find(item => item.action === 'todoist_snapshot_consolidated_duplicate_ignored');
  const budget = items.find(item => item.action === 'calendar_snapshot_reconcile_mutation_budget_exhausted');
  assert.equal(duplicate.outcome, 'blocked');
  assert.equal(duplicate.taskId, 'discarded-task');
  assert.equal(duplicate.detail.discardedTaskId, 'discarded-task');
  assert.equal(duplicate.detail.retainedTaskId, 'retained-task');
  assert.equal(duplicate.detail.decisionId, 'decision-1');
  assert.equal(budget.outcome, 'blocked');
  assert.equal(budget.eventId, 'blocked-event');
  assert.equal(budget.reason, 'mutation_budget_exhausted');
});

test('worker failure context is retained separately from its free-form error', async (t) => {
  const db = reconciliationDatabase(t, [run()]);
  await new StateRepository().recordReconciliationFailure('home', 'old', 'provider failure details', {
    category: 'provider_http_503', stage: 'mapped', status: 503, taskId: 'task-7',
  });
  assert.deepEqual(db.get('RECONCILE#home').failureContext, {
    category: 'provider_http_503', stage: 'mapped', status: 503, taskId: 'task-7',
  });
});

test('failed live keys never overwrite the archival evidence key', async (t) => {
  const db = reconciliationDatabase(t, [run({ lastFailedAt: old, lastError: 'Invalid start time' })]);
  await new StateRepository().requestReconciliation('home', 'manual');
  assert.equal(db.get('RECONCILE_RUN#home#old').lastError, 'Invalid start time');
  assert.notEqual(db.get('RECONCILE#home').generation, 'old');
});

for (const terminal of ['succeeded', 'needs_review', 'failed']) {
  test(`a new generation preserves and can notify an older ${terminal} outcome`, async (t) => {
    const db = reconciliationDatabase(t, [run({ slackChannelId: 'COLD', slackThreadTs: '1.0' })]);
    const state = new StateRepository();
    if (terminal === 'failed') await state.recordReconciliationFailure('home', 'old', 'task-1: Invalid start time');
    else await state.completeReconciliation('home', 'old', terminal === 'needs_review' ? 1 : 0, { repaired: 3 });
    const request = await state.requestReconciliation('home', 'manual', { slackChannelId: 'CNEW', slackThreadTs: '2.0' });
    assert.equal(request.created, true);
    const [outcome] = await state.listPendingReconciliationOutcomes('home');
    assert.equal(outcome.status, terminal);
    assert.equal(outcome.slackChannelId, 'COLD');
    assert.equal(outcome.slackThreadTs, '1.0');
    await state.storeReconciliationReply('home', 'old', '1.1');
    assert.equal((await state.getReconciliationOutcome('home', 'old')).notificationReplyTs, '1.1');
    await state.markReconciliationNotified('home', 'old', '1.1');
    assert.deepEqual(await state.listPendingReconciliationOutcomes('home'), []);
    assert.equal(db.get('RECONCILE#home').generation, request.state.generation);
    assert.equal(db.get('RECONCILE#home').notificationReplyTs, undefined);
  });
}

test('notifications already pending on legacy state survive replacement and paginated retries', async (t) => {
  reconciliationDatabase(t, [run({ pending: false, status: 'succeeded', notificationPending: true, slackThreadTs: '1.0' }),
    { ...run({ notificationPending: false }), pk: 'RECONCILE_OUTCOME#home', sk: 'a-acknowledged' }]);
  const state = new StateRepository();
  await state.requestReconciliation('home', 'manual');
  assert.deepEqual((await state.listPendingReconciliationOutcomes('home')).map((outcome) => outcome.generation), ['old']);
});

test('failed outcome persistence cannot falsely commit a terminal live state', async (t) => {
  const db = reconciliationDatabase(t, [run()]);
  db.fault.failTransaction = true;
  await assert.rejects(new StateRepository().completeReconciliation('home', 'old'), /transaction failure/);
  assert.equal(db.get('RECONCILE#home').pending, true);
  assert.equal(db.get('RECONCILE_OUTCOME#home', 'old'), undefined);
});

test('superseded and already-failed deliveries cannot restart provider work', async (t) => {
  reconciliationDatabase(t, [run({ lastFailedAt: old, status: 'failed' })]);
  const state = new StateRepository();
  assert.equal(await state.beginReconciliation('home', 'superseded'), false);
  assert.equal(await state.beginReconciliation('home', 'old'), false);
});

test('daily request guard rejects even a stale pending generation without replacing it', async t => {
  const previous = run({ lastFailedAt: old, status: 'failed' });
  const db = reconciliationDatabase(t, [previous]);
  const result = await new StateRepository().requestReconciliation('home', 'scheduled', { requester: 'daily-scheduler' });
  assert.equal(result.created, false);
  assert.equal(result.shouldEnqueue, false);
  assert.equal(db.get('RECONCILE#home').generation, 'old');
});
test('duplicate daily request after a same-day terminal result does not create a generation', async t => {
  const today = new Date().toISOString();
  const previous = run({ pending: false, status: 'succeeded', requestedAt: today, lastRequestedAt: today, lastCompletedAt: today });
  const db = reconciliationDatabase(t, [previous]);
  const result = await new StateRepository().requestReconciliation('home', 'scheduled', { requester: 'daily-scheduler' });
  assert.equal(result.created, false);
  assert.equal(result.shouldEnqueue, false);
  assert.equal(db.get('RECONCILE#home').generation, 'old');
});
