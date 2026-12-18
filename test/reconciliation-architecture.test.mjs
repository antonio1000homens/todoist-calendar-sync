import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { syncMessageGroupId } from "../dist/types.js";

const readText = async (path) => (await readFile(new URL(path, import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const template = await readText("../template.yaml");
const workerSource = await readText("../src/worker.ts");
const handlerSource = await readText("../src/handler.ts");
const repositorySource = await readText("../src/repository.ts");
const reconciliationSource = await readText("../src/reconciliation.ts");
const reviewStoreSource = await readText("../src/review-store.ts");
const syncSource = await readText("../src/sync.ts");
const mappingCommentsSource = await readText("../src/mapping-comments.ts");
const queueSource = await readText("../src/queue.ts");
const calendarDispatcherSource = await readText("../src/calendar-sync-dispatcher.ts");
const healthSource = await readText("../src/reconcile.ts");
const typesSource = await readText("../src/types.ts");
const backfillSource = await readText("../scripts/backfill-profile-lookup-index.mjs");
const deployPolicy = await readText("../infrastructure/github-actions-deploy-role.yaml");
const deployRoleBootstrap = await readText("../infrastructure/bootstrap-deployment-role.sh");
const legacyCutoverAuditSource = await readText("../scripts/legacy-erasure-cutover-audit.mjs");
const deployScript = await readText("../deploy.sh");
const productionWorkflow = await readText("../.github/workflows/deploy.yml");
const productionE2e = await readText("../scripts/production-e2e.mjs");
const productionReconciliation = await readText("../scripts/production-reconciliation-acceptance.mjs");
const ciWorkflow = await readText("../.github/workflows/ci.yml");

test("DynamoDB Local integration uses the pinned AWS public ECR image", () => {
  assert.match(ciWorkflow, /docker logout public\.ecr\.aws[\s\S]*?public\.ecr\.aws\/aws-dynamodb-local\/aws-dynamodb-local:2\.6\.1/);
});

test("live Calendar acceptance falls back from missed push delivery to the deployed reconciliation worker", () => {
  assert.match(productionE2e, /Math\.min\(timeoutMs, 60_000\)/);
  assert.match(productionE2e, /calendar_push_projection_not_observed_requesting_reconciliation/);
  assert.match(productionE2e, /reconcileAfterProviderEdit\(profile, timeoutMs, "production-e2e-calendar-projection"\)/);
  assert.match(productionE2e, /calendar_reconciliation_projection_observed/);
  assert.match(productionE2e, /calendar_recurrence_push_projection_not_observed_requesting_reconciliation/);
  assert.match(productionE2e, /reconcileAfterProviderEdit\(profile, timeoutMs, "production-e2e-calendar-recurrence-projection"\)/);
  assert.match(productionE2e, /calendar_recurrence_reconciliation_projection_observed/);
  assert.match(productionE2e, /calendar_deletion_push_projection_not_observed_requesting_reconciliation/);
  assert.match(productionE2e, /reconcileAfterProviderEdit\(profile, timeoutMs, "production-e2e-calendar-deletion-projection"\)/);
  assert.match(productionE2e, /calendar_deletion_reconciliation_projection_observed/);
});

test("completed history is retired only from provider-verified reconciliation, not a DynamoDB history scan", async () => {
  const packageJson = JSON.parse(await readText("../package.json"));
  const cleanupWorker = await readText("../src/completed-history-cleanup.ts").catch(() => "");
  const cleanupScript = await readText("../scripts/cleanup-terminal-completions.mjs").catch(() => "");
  const lifecycleRegression = await readText("./terminal-series-lifecycle-regression.test.mjs");
  assert.doesNotMatch(template, /CompletedHistoryCleanup/);
  assert.doesNotMatch(deployScript, /CompletedHistoryCleanup/);
  assert.doesNotMatch(productionWorkflow, /COMPLETED_HISTORY_CLEANUP/);
  assert.equal(packageJson.scripts["state:cleanup-completed"], undefined);
  assert.equal(cleanupWorker, "");
  assert.equal(cleanupScript, "");
  assert.match(reconciliationSource, /retireCompletedStandaloneCandidate/);
  assert.match(reconciliationSource, /retireCompletedSeriesCandidate/);
  assert.match(lifecycleRegression, /retired from provider-verified reconciliation, not a table scan/);
});

test("legacy cutover inventory includes consumed confirmation records", () => {
  assert.match(legacyCutoverAuditSource, /startsWith\("ERASURE_CONFIRMATION#"\)/);
});

test("production provider diagnostics can read only application Lambda log events", () => {
  const logReadPolicy = deployPolicy.match(/- Sid: ManageApplicationLogGroups[\s\S]*?- Sid: InspectLogGroups/)?.[0] || "";
  assert.match(logReadPolicy, /logs:FilterLogEvents/);
  assert.match(logReadPolicy, /Resource:[\s\S]*?log-group:\/aws\/lambda\/\$\{ResourceNamePrefix\}-\*/);
  assert.doesNotMatch(logReadPolicy, /Resource:\s*"\*"/);
});

test("FIFO ordering is isolated by profile", () => {
  assert.equal(syncMessageGroupId("home"), "sync:home");
  assert.equal(syncMessageGroupId("antonio"), "sync:antonio");
  assert.equal(syncMessageGroupId("work"), "sync:work");
  assert.equal(new Set(["home", "antonio", "work"].map(syncMessageGroupId)).size, 3);
});

test("worker remains single-concurrency while project moves lack cross-profile coordination", () => {
  const workerBlock = template.match(/WorkerFunction:[\s\S]*?ReconcilerFunction:/)?.[0] || "";
  assert.match(workerBlock, /ReservedConcurrentExecutions:\s*1/);
});

test("DLQ retains originals for 14 days and source FIFO leaves room for durable provider cooldown deferrals", () => {
  const dlqBlock = template.match(/SyncDlq:[\s\S]*?SyncQueue:/)?.[0] || "";
  const queueBlock = template.match(/SyncQueue:[\s\S]*?AlertTopic:/)?.[0] || "";
  assert.match(dlqBlock, /MessageRetentionPeriod:\s*1209600/);
  assert.match(queueBlock, /maxReceiveCount:\s*1000/);
  assert.match(queueBlock, /durable[\s\S]*account cooldown/i);
  const workerBlock = template.match(/WorkerFunction:[\s\S]*?ErasureWorkerLogGroup:/)?.[0] || "";
  assert.match(workerBlock, /SYNC_QUEUE_URL: !Ref SyncQueue/);
  assert.match(workerBlock, /QueueName: !GetAtt SyncDlq.QueueName/);
  assert.match(workerBlock, /Action: sqs:ChangeMessageVisibility/);
});

test("worker emits a searchable structured log before returning a DLQ failure", () => {
  assert.match(workerSource, /delivery_failed_for_dlq/);
  assert.match(workerSource, /messageGroupId/);
  assert.match(workerSource, /receiveCount/);
  assert.match(workerSource, /providerBody/);
  assert.match(workerSource, /deliverySummary/);
  assert.match(workerSource, /createObservedProviderClientFactory/);
  assert.match(workerSource, /new OrphanRecoveringSynchronizer\(state, scheduleOrphan, observedClientFactory, replayVerified =>/);
});

test("capped or circuit-blocked reconciliation keeps its durable generation pending", () => {
  assert.match(workerSource, /calendarRecovery\.mutationCapReached/);
  assert.match(workerSource, /calendarRecovery\.circuitBlocked/);
  assert.match(workerSource, /reconciliation_circuit_open_deferred/);
  assert.match(workerSource, /reconciliation_calendar_snapshot_circuit_deferred/);
  assert.match(workerSource, /reconciliation_continuation_required/);
  assert.match(workerSource, /completedDeliveryMarkerWritten:\s*false/);
  assert.match(workerSource, /continuationRequired/);
});

test("webhooks never start full reconciliation and the daily trigger queues bounded full runs independently of health", () => {
  assert.match(workerSource, /let meaningfulMutation = false/);
  assert.match(workerSource, /meaningfulMutation = true/);
  assert.match(workerSource, /let calendarMutationBlocked = false/);
  assert.match(workerSource, /calendarMutationBlocked = true/);
  const legacyRepairBranch = workerSource.match(/if \(delivery\.kind === "repair"\) \{([\s\S]*?)\n\s*continue;\n\s*\}/)?.[1] || "";
  assert.match(legacyRepairBranch, /requestReconciliation/);
  assert.equal((workerSource.match(/requestReconciliation\(/g) || []).length, 1);
  assert.match(workerSource, /calendar_sync_token_withheld_circuit_block/);
  assert.match(workerSource, /incremental_sync_completed/);
  assert.match(healthSource, /requestReconciliation/);
  assert.match(healthSource, /requestDailyReconciliations/);
  assert.match(healthSource, /reconciliationTrigger\(event\)/);
  assert.doesNotMatch(healthSource, /SCHEDULED_RECONCILIATION_INTERVAL_MS/);
  assert.doesNotMatch(healthSource, /listDelta|listTasks/);
  assert.match(template, /ScheduleExpression:\s*rate\(5 minutes\)/);
  assert.ok(template.includes('InputTemplate: \'{"mode":"health","scheduledAt":<scheduledAt>}\''));
  assert.ok(template.includes("ScheduleExpression: cron(0 7,8 * * ? *)"));
  assert.ok(template.includes("State: !If [RunDailyReconciliation, ENABLED, DISABLED]"));
  const healthBlock = template.match(/ReconcilerFunction:[\s\S]*?ReconcilerFunctionEveryFifteenMinutes:/)?.[0] || "";
  assert.match(healthBlock, /Action: sqs:SendMessage/);
});

test("Calendar snapshot continuations run to exhaustion before terminal reconciliation status", () => {
  assert.match(workerSource, /continuation\?\.phase === "calendar" \? undefined : await reconciler\.reconcile/);
  assert.match(workerSource, /continuation\?\.phase === "calendar" \? continuation : \{ phase: "calendar", sequence: continuation\?\.sequence \|\| 0 \}/);
  assert.match(workerSource, /if \(calendarRecovery\.continuation\)/);
  assert.match(workerSource, /await state\.completeReconciliation\(delivery\.profile, generation, unresolved, aggregate\)/);
  assert.match(workerSource, /return \{ continuationRequired: false, continuationQueued: true \}/);
});

test("stale mapping cleanup cannot delete a newer counterpart index", () => {
  const cleanup = repositorySource.match(/private async deleteProfileMappingIndexes[\s\S]*?\n  }\n\n  async deleteMapping/)?.[0] || "";
  assert.match(cleanup, /ConditionExpression:\s*"taskId = :taskId"/);
  assert.match(cleanup, /ConditionExpression:\s*"eventId = :eventId"/);
});

test("transaction cancellation fallback confirms ownership before cleanup", () => {
  const cancellationBlock = repositorySource.match(/catch \(error\) \{[\s\S]*?currentOwner[\s\S]*?throw error;\n    \}/)?.[0] || "";
  assert.match(cancellationBlock, /TransactionCanceledException/);
  assert.match(cancellationBlock, /ConsistentRead:\s*true/);
  assert.match(cancellationBlock, /currentOwner\.Item\?\.profile/);
  assert.match(cancellationBlock, /currentOwner\.Item\?\.eventId/);
  assert.match(cancellationBlock, /throw error/);
});

test("reconciliation API does not expose an unimplemented dry-run mode", () => {
  assert.doesNotMatch(queueSource, /dryRun/);
  assert.doesNotMatch(typesSource, /dryRun/);
});

test("standalone deployment role scopes SNS and removes the legacy deploy path", () => {
  const legacyResourcePrefix = ["gcp", "app2", "sync"].join("-");
  const snsBlock = deployPolicy.match(/- Sid: ManageApplicationAlertTopic[\s\S]*?\nOutputs:/)?.[0] || "";
  assert.match(snsBlock, /arn:\$\{AWS::Partition\}:sns:\$\{AWS::Region\}:\$\{AWS::AccountId\}:\$\{ResourceNamePrefix\}-alerts-\*/);
  assert.match(deployPolicy, /ResourceNamePrefix:[\s\S]*?Default:\s*todoist-calendar-sync/);
  assert.doesNotMatch(deployPolicy, new RegExp(legacyResourcePrefix));
  assert.doesNotMatch(deployPolicy, /LegacyApplicationStackName|LegacyResourceNamePrefix/);
  assert.doesNotMatch(deployRoleBootstrap, new RegExp(legacyResourcePrefix));
  assert.doesNotMatch(deployRoleBootstrap, /LEGACY_APPLICATION_STACK_NAME|LEGACY_RESOURCE_NAME_PREFIX/);
  assert.match(deployPolicy, /SamCliManagedSourceBucketName/);
  assert.match(deployRoleBootstrap, /SAM_CLI_MANAGED_SOURCE_BUCKET_NAME/);
  assert.doesNotMatch(snsBlock, /Resource:\s*"\*"/);
  assert.doesNotMatch(snsBlock, /StringLikeIfExists/);
  assert.doesNotMatch(deployPolicy, /ssm:PutParameter/);
  assert.match(deployPolicy, /ssm:GetParameter/);
  assert.match(deployPolicy, /parameter\/todoist-calendar-sync\/\*/);
  assert.match(deployPolicy, /repo:antonio1000homens@36929120\/todoist-calendar-sync@1370572332:environment:production/);
});

test("ingress no longer claims DynamoDB delivery state before SQS enqueue", () => {
  assert.doesNotMatch(handlerSource, /claimDelivery\s*\(/);
  assert.match(handlerSource, /await enqueueDelivery\(delivery\)/);
});

test("pending Calendar notifications have an independent lightweight dispatch recovery schedule", () => {
  const dispatcher = template.match(/  CalendarSyncDispatcherFunction:[\s\S]*?\n  ErasureWorkerLogGroup:/)?.[0] || "";
  assert.match(dispatcher, /Handler: calendar-sync-dispatcher\.handler/);
  assert.match(dispatcher, /Schedule: rate\(1 minute\)/);
  assert.match(dispatcher, /Enabled: true/);
  assert.match(dispatcher, /dynamodb:GetItem/);
  assert.match(dispatcher, /dynamodb:UpdateItem/);
  assert.match(dispatcher, /SQSSendMessagePolicy/);
  assert.match(calendarDispatcherSource, /calendarSyncDispatchDue\(profile\)/);
  assert.match(calendarDispatcherSource, /enqueueCalendarSync\(state, profile\)/);
  assert.doesNotMatch(calendarDispatcherSource, /GoogleCalendar|Todoist|listDelta|reconcile/);
});

test("ordinary ingress and processing do not use persistent erasure admission state", () => {
  assert.doesNotMatch(handlerSource, /assertReplayAdmission|replayAdmissionEnabled|ERASURE_PROTOCOL_VERSION/);
  assert.doesNotMatch(queueSource, /assertReplayAdmission|replayAdmissionEnabled|acquireProfileAdmissionLease|ERASURE_PROTOCOL_VERSION/);
  assert.doesNotMatch(workerSource, /assertReplayAdmission|replayAdmissionEnabled|acquireErasureProtocolLease|getErasureEpoch|ERASURE_PROTOCOL_VERSION/);
  assert.doesNotMatch(workerSource, /ReviewEngine|deliverRepairOutcome/);
  assert.match(workerSource, /legacy_repair_replaced_by_reconciliation/);
  assert.doesNotMatch(reconciliationSource, /guardReplayProviderClients|assertReplayAdmissionIfEnabled/);
});

test("snapshot reconciliation relies on fresh provider state, not retained deletion comments", () => {
  assert.doesNotMatch(reconciliationSource, /activeProjectDeletionTombstone|DELETION_TOMBSTONE_COMMENT_MARKER/);
  assert.doesNotMatch(reconciliationSource, /projectComments/);
  assert.match(reconciliationSource, /currentTask\(clients\.todoist, listedTask\.id\)/);
  assert.doesNotMatch(reviewStoreSource, /activeProjectDeletionTombstone|DELETION_TOMBSTONE_COMMENT_MARKER/);
});

test("enqueue failures stay retryable without an erased-item suppression branch", () => {
  const enqueueCatch = handlerSource.match(/await enqueueDelivery\(delivery\);([\s\S]*?)log\("webhook_enqueued"/)?.[1] || "";
  const fallback = enqueueCatch.split('logError("webhook_enqueue_failed"')[1];
  assert.ok(fallback, "generic enqueue errors must be logged and handled separately");
  assert.match(fallback, /return response\(503,\s*\{\s*error:\s*"enqueue_failed",\s*accepted:\s*false/);
  assert.doesNotMatch(enqueueCatch, /ErasureReplayBlockedError|suppressed/);
});

test("state table uses budgeted 20/20 provisioned capacity, remains protected and worker can transact mappings", () => {
  assert.match(template, /BillingMode:\s*PROVISIONED/);
  assert.match(template, /StateTableReadCapacity:[\s\S]*?Default:\s*20/);
  assert.match(template, /StateTableWriteCapacity:[\s\S]*?Default:\s*20/);
  assert.match(template, /ReadCapacityUnits:\s*!Ref StateTableReadCapacity/);
  assert.match(template, /WriteCapacityUnits:\s*!Ref StateTableWriteCapacity/);
  assert.doesNotMatch(template, /AWS::ApplicationAutoScaling::/);
  assert.match(template, /DeletionProtectionEnabled:\s*true/);
  assert.match(template, /PointInTimeRecoveryEnabled:\s*true/);
  assert.match(template, /dynamodb:TransactWriteItems/);
});

test("profile lookup GSI is additive and validated hot paths are query-only", () => {
  assert.match(template, /IndexName:\s*ProfileLookupIndex/);
  assert.match(template, /AttributeName:\s*lookupPk/);
  assert.match(template, /AttributeName:\s*lookupSk/);
  assert.match(template, /DeletionPolicy:\s*Retain/);
  const mappingMethod = repositorySource.match(/async listRecurrenceLinks[\s\S]*?\n  }/)?.[0] || "";
  assert.match(mappingMethod, /readProfileLookup/);
  assert.doesNotMatch(mappingMethod, /scan_fallback|pacedScan/);
  assert.match(repositorySource, /mappingEventLookupAttributes\(mapping\)/);
  assert.match(repositorySource, /mappingLookupAttributes\(mapping\)/);
  assert.match(repositorySource, /mappingOwnerLookupAttributes\(mapping\)/);
  assert.match(repositorySource, /recurrenceLookupAttributes\(next\)/);
  assert.match(repositorySource, /recurrenceLookupQueryInput\(table, profile\)/);
  assert.match(reconciliationSource, /listProjectComments\(profiles\[profile\]\.todoistProjectId, true\)/,
    'production snapshot reconciliation must enumerate authoritative Todoist project comments');
  assert.match(reconciliationSource, /this\.state\.listMappings\?\.\(profile\)/,
    'legacy DynamoDB mappings remain available as a transition fallback');
  assert.match(backfillSource, /Limit:\s*25/);
  assert.match(backfillSource, /profileLookupBackfillCondition\(lookup\)/);
  assert.match(backfillSource, /PROFILE_LOOKUP_READY_KEY/);
});

test("production mapping correlation is written only to provider-native records", () => {
  const writer = syncSource.match(/async persistProviderMapping\([\s\S]*?\n  async providerMappingByTaskAnyProfile/)?.[0] || "";
  const testAdapterWrite = writer.match(/if \(this\.isLegacyTestAdapter\(commentClient\)\) \{[\s\S]*?\n    \}/)?.[0] || "";
  assert.match(testAdapterWrite, /this\.state\.putMapping\(/,
    "test-only adapters may seed the legacy repository to preserve focused unit fixtures");
  assert.doesNotMatch(writer.replace(testAdapterWrite, ""), /this\.state\.(?:putMapping|putRecurrenceLink)\(/,
    "the production mapping writer must not persist correlation in DynamoDB");
  const serializer = mappingCommentsSource.match(/export function serializeMappingComment\([\s\S]*?\n\}/)?.[0] || "";
  assert.doesNotMatch(serializer, /recurrenceOwner|syncSource/,
    "provider correlation stores exact IDs and progress, not a permanent owner/source label");
  assert.match(serializer, /seriesId: mapping\.seriesId/);
  assert.match(serializer, /masterEventId: mapping\.masterEventId/);
});

test("normal sync recovers provider mappings, retains the legacy fallback, and has no migration runner", async () => {
  assert.match(syncSource, /async providerMappings\([\s\S]*?this\.state\.listMappings\(profile\)/);
  assert.match(syncSource, /return candidates\.length === 1 \? candidates\[0\] : undefined/);
  await assert.rejects(readText("../.github/workflows/project-comment-migration.yml"));
  await assert.rejects(readText("../src/project-comment-migration.ts"));
  const e2eWorkflow = await readText("../.github/workflows/production-e2e.yml");
  const providerReadback = await readText("../scripts/production-provider-correlation-readback.mjs");
  assert.doesNotMatch(e2eWorkflow, /automatic-project-comment-migration/);
  assert.match(e2eWorkflow, /timeout_seconds:[\s\S]*?default: '600'[\s\S]*?options:[\s\S]*?- '600'[\s\S]*?- '900'/,
    "live acceptance must allow the delayed Google Calendar notification window and its bounded retry margin");
  assert.match(e2eWorkflow, /reconciliation_only:[\s\S]*?default: false[\s\S]*?type: boolean/,
    "production reconciliation convergence must be dispatchable without the disposable provider journey");
  assert.match(e2eWorkflow, /reconciliation_scope:[\s\S]*?default: all[\s\S]*?options:[\s\S]*?- all[\s\S]*?- home[\s\S]*?- work[\s\S]*?RECONCILIATION_PROFILES: \$\{\{ inputs\.reconciliation_scope \|\| 'all' \}\}/,
    "the default acceptance remains all-profile while Home and Work can be checked independently");
  assert.match(e2eWorkflow, /role-duration-seconds: \$\{\{ \(inputs\.provider_readback_only == true[\s\S]*?\) && 3600 \|\| 14400 \}\}/,
    "long reconciliation acceptance gets four hours while bounded diagnostic runs retain one-hour sessions");
  assert.match(deployPolicy, /MaxSessionDuration: 14400/,
    "the OIDC role maximum must permit the requested four-hour acceptance session");
  assert.match(productionReconciliation, /sanitizedAcceptanceFailure\(error, failureContext\)/,
    "acceptance failures must retain sanitized stage and AWS error metadata");
  assert.match(productionReconciliation, /scope === "home" \? \["home"\] : scope === "work" \? \["work"\] : \["antonio", "home", "work"\]/,
    "Home-only acceptance must not enqueue Antonio or Work reconciliations");
  assert.match(productionReconciliation, /scope === "work" \? \["work"\]/,
    "Work-only acceptance must not enqueue Antonio or Home reconciliations");
  assert.match(e2eWorkflow, /Run full provider journey\n\s+if: \$\{\{ inputs\.provider_readback_only != true && inputs\.adapter_probe_task_ids == '' && inputs\.correlation_recovery_only != true && inputs\.unlinked_recurring_discovery_only != true && inputs\.current_occurrence_deletion_only != true && inputs\.mapped_recurring_edit_only != true && inputs\.todoist_completion_local_only != true && inputs\.reconciliation_only != true \}\}/,
    "reconciliation-only acceptance must not create disposable provider fixtures");
  assert.match(e2eWorkflow, /Verify two consecutive clean reconciliations for every profile\n\s+if: \$\{\{ inputs\.provider_readback_only != true && inputs\.adapter_probe_task_ids == '' && \(inputs\.reconciliation_only == true \|\| \(inputs\.correlation_recovery_only != true && inputs\.unlinked_recurring_discovery_only != true && inputs\.current_occurrence_deletion_only != true && inputs\.mapped_recurring_edit_only != true && inputs\.todoist_completion_local_only != true\)\) \}\}/,
    "the reconciliation-only path must run the existing all-profile two-pass acceptance");
  assert.match(e2eWorkflow, /mapped_recurring_edit_only:[\s\S]*?type: boolean[\s\S]*?Run targeted mapped recurring edit diagnostic[\s\S]*?node scripts\/production-e2e\.mjs --mapped-recurring-edit-only/,
    "the mapped recurring guard must have an independently dispatchable live acceptance and targeted cleanup");
  assert.match(productionE2e, /async function runMappedRecurringEditOnly\(profile,[\s\S]*?if \(profile !== "antonio"\)[\s\S]*?Mapped recurring edit acceptance is restricted to the antonio profile/,
    "mapped recurring edit acceptance must not create disposable fixtures outside the authorized Antonio profile");
  assert.match(e2eWorkflow, /todoist_completion_local_only:[\s\S]*?type: boolean[\s\S]*?Run targeted Todoist-local completion diagnostic[\s\S]*?node scripts\/production-e2e\.mjs --todoist-completion-local-only/,
    "Todoist-local completion must have an independently dispatchable acceptance mode");
  assert.match(productionE2e, /async function runTodoistCompletionLocalOnly\(profile,[\s\S]*?if \(profile !== "antonio"\)[\s\S]*?Todoist completion acceptance is restricted to the antonio profile/,
    "completion acceptance must be restricted to the authorized Antonio profile");
  const completionAcceptance = productionE2e.match(/async function runTodoistCompletionLocalOnly\([\s\S]*?(?=\nasync function |\nfunction |\nconst |\nexport )/)?.[0] || "";
  assert.match(completionAcceptance, /completeAndVerifyLocal\(fixture\.due, 1\)[\s\S]*?completeAndVerifyLocal\(secondDue, 2\)[\s\S]*?todoist\.reopenTask\(fixture\.taskId\)/,
    "focused completion acceptance must verify two local advances and uncompletion");
  assert.doesNotMatch(completionAcceptance, /reconcileAfterProviderEdit|requesting_post_completion_reconciliation|ordinary_reconciliation_after_completion/,
    "Todoist completion acceptance must not schedule a special post-completion reconciliation stage");
  assert.match(productionE2e, /async function runTodoistCompletionLocalOnly\([\s\S]*?calendarAndMappingUnchanged:[\s\S]*?todoist_completion_local_cleanup_verified/,
    "completion acceptance must verify unchanged Calendar/mapping state and targeted cleanup");
  assert.doesNotMatch(completionAcceptance, /assertNoopReconciliation|todoist_completion_ordinary_reconciliation/,
    "completion acceptance must remain independent of ordinary reconciliation");
  assert.match(productionE2e, /assertNoDuplicateFixture = async label[\s\S]*?todoist\.listTasks\(config\.todoistProjectId\)[\s\S]*?calendar\.listLinkedEventsByTodoistTaskId\(fixture\.taskId\)[\s\S]*?matchingTasks\.length !== 1[\s\S]*?linkedEvents\.length !== 1/,
    "completion acceptance must use fresh exact project and Calendar inventories to reject duplicate fixtures");
  assert.match(productionE2e, /async function exerciseMovedOccurrenceCadenceRecovery[\s\S]*?due: \{ date: anchorDate, string: "every 4 weeks"[\s\S]*?completeTask\(fixture\.taskId, completionDue\)[\s\S]*?reconcileAfterProviderEdit\(profile, timeoutMs,[\s\S]*?recurrence_repaired[\s\S]*?secondPassProviderMutations: 0/,
    "live acceptance must move a current four-week occurrence, complete it locally, and verify exact ordinary-reconciliation repair and convergence");
  assert.match(productionE2e, /const movedCadenceFixture = \{[\s\S]*?cadence: "moved_occurrence_cadence_recovery"[\s\S]*?recurrenceMatrixFixtures\.push\(movedCadenceFixture\)[\s\S]*?exerciseMovedOccurrenceCadenceRecovery\(/,
    "moved-occurrence cadence acceptance must be included in the normal fixture-cleanup inventory");
  assert.match(productionE2e, /cadence: "three_week_multi_weekday"[\s\S]*?INTERVAL=3;BYDAY=MO,WE[\s\S]*?expectedDates = \[0, 2, 21, 23, 42, 44\]/,
    "Calendar-origin acceptance must verify the exact three-week multi-weekday schedule");
  assert.match(productionE2e, /todoist_three_week_multi_weekday[\s\S]*?every 3 weeks on Monday, Wednesday starting \$\{multiWeekStart\}[\s\S]*?RRULE:FREQ=WEEKLY;INTERVAL=3;BYDAY=MO,WE[\s\S]*?todoist_originated_three_week_multi_weekday_verified/,
    "Todoist-origin acceptance must verify a three-week multi-weekday Calendar master and its exact occurrences");
  assert.match(productionE2e, /monthly_last_friday[\s\S]*?RRULE:FREQ=MONTHLY;BYDAY=-1FR[\s\S]*?lastFridayMatrixDates\(spec\.start\)[\s\S]*?Todoist-origin monthly last-Friday recurrence expected six exact dates/,
    "both provider-origin paths must verify the exact six-month last-Friday occurrence sequence");
  assert.match(productionE2e, /calendar_origin_one_off_edit_verified[\s\S]*?todoist_origin_one_off_edit_verified/,
    "ordinary one-off live acceptance must verify edits in both directions while retaining task/event correlation");
  assert.match(productionE2e, /const taskOnlyDescription = [\s\S]*?await todoist\.deleteComment\(discoveryComment\.id\)[\s\S]*?await todoist\.updateTaskMetadata\(fixture\.taskId/);
  assert.match(productionE2e, /todoist_mapping_comment_only_recovery_verified/);
  assert.match(productionE2e, /JSON\.stringify\(master\.extendedProperties\?\.shared \|\| \{\}\) === JSON\.stringify\(taskOnlyShared\)/,
    "live recovery acceptance must restore a missing Todoist mapping comment while Calendar correlation remains intact");
  assert.match(productionE2e, /const readLegacyCorrelationRows = \(\) => Promise\.all\([\s\S]*?state\.getMappingByTask\(profile, fixture\.taskId\)[\s\S]*?state\.getTaskOwnerMapping\(fixture\.taskId\)[\s\S]*?state\.getRecurrenceLink\(profile, discoveryMapping\.seriesId\)/,
    "no-legacy discovery must point-read exact mapping, owner, and recurrence rows before provider recovery");
  assert.match(productionE2e, /async function logMappedRecurringEditFailureReadback[\s\S]*?taskDueMatchesMaster:[\s\S]*?masterRecurrencePreserved:[\s\S]*?reconciliationStatus/,
    "mapped recurring guard failures must capture exact-pair due, recurrence, and reconciliation diagnostics");
  assert.match(productionE2e, /const reconcileAndCaptureFailure = async passRequester[\s\S]*?await reconcileAndCaptureFailure\(requester\)[\s\S]*?await reconcileAndCaptureFailure\(`\$\{requester\}-second-pass`\)/,
    "both mapped edit reconciliation passes must capture sanitized failure evidence before fixture cleanup");
  assert.match(e2eWorkflow, /unlinked_recurring_discovery_only:[\s\S]*?type: boolean[\s\S]*?Run targeted unlinked weekly rediscovery diagnostic[\s\S]*?node scripts\/production-e2e\.mjs --unlinked-recurring-discovery-only/,
    "weekly no-legacy rediscovery must be independently dispatchable with its disposable fixture cleanup");
  assert.match(e2eWorkflow, /current_occurrence_deletion_only:[\s\S]*?type: boolean[\s\S]*?Run targeted current occurrence deletion diagnostic[\s\S]*?node scripts\/production-e2e\.mjs --current-occurrence-deletion-only/,
    "current-occurrence deletion must be independently testable without dispatching the broad provider journey");
  assert.match(e2eWorkflow, /provider_readback_only:[\s\S]*?default: false[\s\S]*?type: boolean/,
    "exact provider correlation readback must be independently dispatchable");
  assert.match(e2eWorkflow, /provider_readback_profile:[\s\S]*?default: antonio[\s\S]*?options:[\s\S]*?- antonio[\s\S]*?- home[\s\S]*?PROVIDER_READBACK_PROFILE: \$\{\{ inputs\.provider_readback_profile \|\| 'antonio' \}\}/,
    "read-only Home diagnostics must not broaden the full acceptance profile choice");
  assert.match(providerReadback, /FilterLogEventsCommand[\s\S]*?calendar_split_mapping_repair_blocked[\s\S]*?summarizeSplitRepairLogEvents/,
    "read-only provider diagnostics must retrieve only sanitized split-repair audit fields");
  assert.match(providerReadback, /new SyncControls\(\)[\s\S]*?syncControls\.control\(entry\.ref\)/,
    "provider diagnostics must point-read the exact profile/task/master exclusion and repair controls");
  assert.doesNotMatch(providerReadback.match(/async function readSyncControlDiagnostics[\s\S]*?\n\}/)?.[0] || "", /blockedForReconciliation|\.allow\(|\.reject\(/,
    "sync-control diagnostics must remain read-only");
  assert.match(e2eWorkflow, /RECONCILER_LOG_GROUP: \/aws\/lambda\/\$\{\{ vars\.RESOURCE_NAME_PREFIX \}\}-reconciler-production/,
    "provider readback uses the configured production reconciler log group");
  assert.match(e2eWorkflow, /Run full provider journey\n\s+if: \$\{\{ inputs\.provider_readback_only != true/,
    "readback-only dispatch must not create provider fixtures");
  assert.match(e2eWorkflow, /Verify two consecutive clean reconciliations for every profile\n\s+if: \$\{\{ inputs\.provider_readback_only != true/,
    "readback-only dispatch must not start reconciliation or provider writes");
});
