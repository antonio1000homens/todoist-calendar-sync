import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_SYNC_RECEIVES, DLQ_RETENTION_SECONDS, failedDeliveryDisposition,
  isTransientDynamoDbFailure, isTransientProviderFailure, shouldRetryOrQuarantineProviderRead, quarantineFailedRecord,
  shortenTransientRetryVisibility, syncFailureQueueClient,
  transientRetryVisibilitySeconds,
} from "../dist/sqs-failure-policy.js";
import { CalendarCorrelationConflictError, ReconciliationItemError } from "../dist/reconciliation-diagnostics.js";
import { handler } from "../dist/worker.js";
import { StateRepository } from "../dist/repository.js";
import { ManualInterventionService } from "../dist/manual-intervention.js";
import { OrphanRecoveringSynchronizer } from "../dist/orphan-recovery.js";
import { syncMessageGroupId } from "../dist/types.js";
import { createObservedProviderClientFactory } from "../dist/mutation-budget.js";
import { SafeProviderReplayError } from "../dist/safe-provider-replay.js";
import { SafeCalendarDeletionReplayError } from "../dist/safe-provider-replay.js";

function namedError(name, fields = {}) {
  const e = new Error(name);
  e.name = name;
  Object.assign(e, fields);
  return e;
}
const throttle = () => namedError("ProvisionedThroughputExceededException");
const record = (kind="calendar", profile="home", receiveCount="1") => ({
  messageId:`message-${profile}-${kind}`, receiptHandle:"receipt",
  attributes:{ApproximateReceiveCount:receiveCount,MessageGroupId:syncMessageGroupId(profile),SequenceNumber:"101",SentTimestamp:String(Date.now())},
  body:JSON.stringify({
    id:`delivery-${profile}-${kind}`,kind,profile,mode:"aws",receivedAt:new Date().toISOString(),
    headers:{},body:kind==="todoist"?JSON.stringify({event_name:"item:updated",event_data:{id:"task-1"}}):"",
  }),
});

test("transient DynamoDB classification is strict across wrapped errors and transaction reasons", () => {
  for (const name of ["ProvisionedThroughputExceededException", "ThrottlingException", "RequestLimitExceeded",
    "ServiceUnavailable", "InternalServerError", "TransactionInProgressException"]) {
    assert.equal(isTransientDynamoDbFailure(namedError(name)), true, name);
  }
  assert.equal(isTransientDynamoDbFailure(namedError("ReconciliationItemError", {cause:throttle()})), true);
  assert.equal(isTransientDynamoDbFailure(namedError("TransactionCanceledException", {
    CancellationReasons:[{Code:"None"},{Code:"ProvisionedThroughputExceeded"}],
  })), true);
  for (const error of [
    namedError("TransactionCanceledException"), // unknown cancellation == unsafe
    namedError("TransactionCanceledException",{CancellationReasons:[{Code:"ConditionalCheckFailed"},{Code:"ThrottlingError"}]}),
    namedError("TransactionCanceledException",{CancellationReasons:[{Code:"TransactionConflict"}]}),
    namedError("TransactionCanceledException",{CancellationReasons:[{Code:undefined},{Code:"ProvisionedThroughputExceeded"}]}),
    namedError("TransactionCanceledException",{CancellationReasons:[{}, {Code:"ThrottlingError"}]}),
    namedError("TransactionCanceledException",{CancellationReasons:[{Code:"Unknown"},{Code:"ThrottlingError"}]}),
    namedError("ConditionalCheckFailedException"),
    namedError("ErasureEpochChangedError"),
    namedError("ProviderError",{status:429,$retryable:{throttling:true}}),
    namedError("ProviderError",{status:400}),
  ]) assert.equal(isTransientDynamoDbFailure(error), false, error.name);
});

test("provider throttling and temporary outages retry only before a provider write", () => {
  const response = (status, body = '{"error_tag":"LIMITS_REACHED"}') =>
    namedError("ReconciliationItemError", { status, body, cause:namedError("Error", {status, body}) });
  for (const status of [408, 429, 500, 503, 599]) {
    assert.equal(isTransientProviderFailure(response(status)), true, `HTTP ${status}`);
    assert.deepEqual(failedDeliveryDisposition(response(status), {kind:"reconcile"}, false, 1), {
      kind:"retry_fifo", reason:"transient_provider", receiveCount:1,
    });
  }
  assert.equal(failedDeliveryDisposition(response(429), {kind:"todoist"}, false, 4).kind, "retry_fifo");
  assert.equal(failedDeliveryDisposition(response(429), {kind:"calendar"}, false, 5).reason, "retries_exhausted");
  assert.equal(failedDeliveryDisposition(response(429), {kind:"reconcile"}, true, 1).reason, "partial_provider_mutation");
  for (const kind of ["repair", "manual", "orphan"]) {
    assert.equal(failedDeliveryDisposition(response(429), {kind}, false, 1).reason, "unverified_delivery_type");
  }
  assert.equal(isTransientProviderFailure(response(400)), false);
  assert.equal(isTransientProviderFailure(namedError("ProviderError", {status:429,$retryable:{throttling:true}})), false);
  assert.equal(isTransientProviderFailure(namedError("Error", {status:503,body:"not a provider response"})), false);
  const networkFailure = namedError("TypeError", { cause:namedError("Error", {code:"ECONNRESET"}) });
  assert.equal(isTransientProviderFailure(networkFailure), true);
  const wrappedForbiddenRead = namedError("ReconciliationItemError", {
    cause:namedError("TodoistProviderError", {status:403}),
  });
  assert.equal(shouldRetryOrQuarantineProviderRead(wrappedForbiddenRead), true);
  assert.equal(isTransientProviderFailure(wrappedForbiddenRead), false);
  assert.deepEqual(failedDeliveryDisposition(networkFailure, {kind:"reconcile"}, false, 1), {
    kind:"retry_fifo", reason:"transient_provider", receiveCount:1,
  });
});

test("a durable Todoist account cooldown re-defers every delivery kind beyond the normal retry ceiling", () => {
  const cooldown = Object.assign(new Error("account cooldown"), {
    status:429, code:"todoist_account_cooldown", retryAfterMs:1_280_000,
    body:'{"error_tag":"LIMITS_REACHED"}',
  });
  for (const kind of ["calendar", "todoist", "orphan", "reconcile", "manual", "repair"]) {
    assert.deepEqual(failedDeliveryDisposition(cooldown, {kind}, false, MAX_SYNC_RECEIVES), {
      kind:"retry_fifo", reason:"transient_provider", receiveCount:MAX_SYNC_RECEIVES,
    });
  }
});

test("Calendar cooldown and edit races retry only at a proven completed-item boundary", () => {
  const cooldown = namedError("Error", {status:429, code:"todoist_account_cooldown", retryAfterMs:1280000});
  const changed = namedError("Error", {code:"calendar_delta_task_changed"});
  for (const cause of [cooldown, changed]) {
    const wrapped = new Error("Calendar item failed", {cause});
    assert.equal(failedDeliveryDisposition(wrapped,{kind:"calendar"},true,1,false).kind,"retry_fifo");
    assert.equal(failedDeliveryDisposition(wrapped,{kind:"calendar"},true,1,true).reason,"partial_provider_mutation");
    assert.equal(failedDeliveryDisposition(wrapped,{kind:"calendar"},true,1).reason,"partial_provider_mutation");
  }
  assert.equal(failedDeliveryDisposition(cooldown,{kind:"calendar"},true,MAX_SYNC_RECEIVES,false).kind,"retry_fifo");
  assert.equal(failedDeliveryDisposition(changed,{kind:"calendar"},true,MAX_SYNC_RECEIVES,false).reason,"retries_exhausted");
  assert.equal(failedDeliveryDisposition(cooldown,{kind:"todoist"},true,1,false).reason,"partial_provider_mutation");
  assert.equal(failedDeliveryDisposition(throttle(),{kind:"calendar"},true,1,false).reason,"partial_provider_mutation");
});

test("only explicitly deterministic provider replays may retry after a write", () => {
  const replay = new SafeProviderReplayError("Calendar master already exists; readback still pending");
  assert.deepEqual(failedDeliveryDisposition(replay, {kind:"todoist"}, true, 1), {
    kind:"retry_fifo", reason:"safe_provider_replay", receiveCount:1,
  });
  assert.equal(failedDeliveryDisposition(replay, {kind:"todoist"}, true, MAX_SYNC_RECEIVES).reason,
    "retries_exhausted");
  assert.equal(failedDeliveryDisposition(throttle(), {kind:"todoist"}, true, 1).reason,
    "partial_provider_mutation");
  assert.equal(failedDeliveryDisposition(replay, {kind:"reconcile"}, true, 1).reason,
    "unverified_delivery_type");
  assert.equal(failedDeliveryDisposition({cause:replay}, {kind:"todoist"}, true, 1).kind, "retry_fifo");
});

test("verified Calendar master deletion cleanup retries after writes only without earlier delta mutations",()=>{
  const replay=new SafeCalendarDeletionReplayError("exact cancelled master cleanup can resume");
  assert.deepEqual(failedDeliveryDisposition(replay,{kind:"calendar"},true,1,true,false),{
    kind:"retry_fifo",reason:"transient_provider",receiveCount:1,
  });
  assert.equal(failedDeliveryDisposition(replay,{kind:"calendar"},true,1,true,true).reason,"partial_provider_mutation");
  assert.equal(failedDeliveryDisposition(replay,{kind:"todoist"},true,1).reason,"non_transient");
  assert.equal(failedDeliveryDisposition(replay,{kind:"calendar"},true,MAX_SYNC_RECEIVES,true,false).reason,"retries_exhausted");
  const throttled=new SafeCalendarDeletionReplayError("exact cleanup transaction throttled",{cause:throttle()});
  assert.equal(failedDeliveryDisposition(throttled,{kind:"calendar"},true,1,true,false).kind,"retry_fifo");
});

test("the earliest provider write boundary prevents retry of a later DynamoDB mapping throttle", async () => {
  const sequence = [];
  const events = [];
  const source = async () => ({
    calendar: {
      listDelta: async () => ({ items: [] }),
      upsertEvent: async () => {
        sequence.push("provider-write");
        events.push("created");
        return { id: "new-event" };
      },
      deleteEvent: async () => { sequence.push("provider-delete"); },
    },
    todoist: {
      getTask: async () => ({ id: "task-1" }),
      upsertTask: async () => {
        sequence.push("todoist-write");
        return { id: "task-1" };
      },
    },
  });
  let providerAttemptObserved = false;
  const factory = createObservedProviderClientFactory((profile, provider, operation) => {
    assert.equal(profile, "home");
    sequence.push(`attempt:${provider}.${operation}`);
    providerAttemptObserved = true;
  }, source);
  const { calendar, todoist } = await factory("home");
  await calendar.listDelta("token");
  await todoist.getTask("task-1");
  assert.deepEqual(sequence, [], "read-only methods never trip the provider-write fence");
  const created = await calendar.upsertEvent({ id: "" });
  assert.equal(created.id, "new-event");
  assert.deepEqual(sequence, ["attempt:calendar.upsertEvent", "provider-write"]);
  assert.equal(providerAttemptObserved, true);
  const stateThrottle = throttle(); // e.g. StateRepository.putMapping fails after Google success
  assert.equal(failedDeliveryDisposition(stateThrottle, {kind:"todoist"}, providerAttemptObserved, 1).reason,
    "partial_provider_mutation", "a state write after provider success cannot replay the provider call");
  assert.deepEqual(events, ["created"]);
  await todoist.upsertTask({});
  assert.deepEqual(sequence.slice(-2), ["attempt:todoist.upsertTask", "todoist-write"]);
});

test("unknown result of a provider attempt still fails closed before state can commit", async () => {
  let attempted = false;
  const factory = createObservedProviderClientFactory(() => { attempted = true; }, async () => ({
    calendar: { deleteEvent: async () => { throw new Error("lost Google acknowledgement"); } },
    todoist: { updateComment: async () => { throw new Error("lost Todoist acknowledgement"); } },
  }));
  const clients = await factory("work");
  await assert.rejects(clients.calendar.deleteEvent("old-event"), /lost Google acknowledgement/);
  assert.equal(attempted, true);
  assert.equal(failedDeliveryDisposition(throttle(), {kind:"calendar"}, attempted, 1).kind,"quarantine");
  attempted = false;
  await assert.rejects(clients.todoist.updateComment("comment-1",""), /lost Todoist acknowledgement/);
  assert.equal(attempted, true, "direct comment updates must also count as provider writes");
});

test("only safe incremental types can retry; the fifth receive is terminal", () => {
  const ddb=throttle();
  assert.deepEqual(failedDeliveryDisposition(ddb,{kind:"calendar"},false,1),{
    kind:"retry_fifo",reason:"transient_dynamodb",receiveCount:1,
  });
  assert.equal(failedDeliveryDisposition(ddb,{kind:"todoist"},false,4).kind,"retry_fifo");
  assert.equal(failedDeliveryDisposition(ddb,{kind:"calendar"},false,5).reason,"retries_exhausted");
  assert.equal(failedDeliveryDisposition(ddb,{kind:"calendar"},true,1).reason,"partial_provider_mutation");
  for(const kind of ["reconcile","repair","manual","orphan"]){
    assert.equal(failedDeliveryDisposition(ddb,{kind},false,1).reason,"unverified_delivery_type");
  }
  assert.equal(failedDeliveryDisposition(namedError("ConditionalCheckFailedException"),{kind:"calendar"},false,1).reason,"non_transient");
  assert.equal(MAX_SYNC_RECEIVES,5);
  assert.equal(DLQ_RETENTION_SECONDS,1209600);
  assert.deepEqual([1,2,3,4].map(transientRetryVisibilitySeconds),[30,60,120,240]);
});

test("SQS retry only changes original receipt visibility, while quarantine preserves original body and group", async (t) => {
  const sent=[];
  t.mock.method(syncFailureQueueClient,"send",async cmd=>{sent.push(cmd);return {}});
  const oldDlq=process.env.DLQ_URL,oldSource=process.env.SYNC_QUEUE_URL;
  process.env.DLQ_URL="https://example.test/dlq.fifo";
  process.env.SYNC_QUEUE_URL="https://example.test/source.fifo";
  t.after(()=>{
    if(oldDlq===undefined)delete process.env.DLQ_URL;else process.env.DLQ_URL=oldDlq;
    if(oldSource===undefined)delete process.env.SYNC_QUEUE_URL;else process.env.SYNC_QUEUE_URL=oldSource;
  });
  const message=record("calendar","work");
  await shortenTransientRetryVisibility(message,2);
  assert.equal(sent[0].constructor.name,"ChangeMessageVisibilityCommand");
  assert.equal(sent[0].input.QueueUrl,process.env.SYNC_QUEUE_URL);
  assert.equal(sent[0].input.ReceiptHandle,message.receiptHandle);
  assert.equal(sent[0].input.VisibilityTimeout,60);
  await quarantineFailedRecord(message,"work");
  assert.equal(sent[1].constructor.name,"SendMessageCommand");
  assert.equal(sent[1].input.QueueUrl,process.env.DLQ_URL);
  assert.equal(sent[1].input.MessageBody,message.body);
  assert.equal(sent[1].input.MessageGroupId,"sync:work");
  assert.match(sent[1].input.MessageDeduplicationId,/^[a-f0-9]{64}$/);
});

function setupHandler(t,{receive="1",failure=throttle(),kind="calendar",profile="home",priorMutation=false,
 completed=false,failHandoff=false,failVisibility=false,failureAt="receipt"}={}){
  const older={protocol:process.env.ERASURE_PROTOCOL_VERSION,source:process.env.SYNC_QUEUE_URL,dlq:process.env.DLQ_URL};
  // State fixtures exercise the worker without AWS or provider calls.
  delete process.env.ERASURE_PROTOCOL_VERSION;
  process.env.SYNC_QUEUE_URL="https://example.test/source.fifo";
  process.env.DLQ_URL="https://example.test/dlq.fifo";
  t.after(()=>{
    for(const [key,value] of [["ERASURE_PROTOCOL_VERSION",older.protocol],["SYNC_QUEUE_URL",older.source],["DLQ_URL",older.dlq]]){
      if(value===undefined)delete process.env[key];else process.env[key]=value;
    }
  });
  const sent=[];
  t.mock.method(syncFailureQueueClient,"send",async cmd=>{
    sent.push(cmd);
    if(cmd.constructor.name==="SendMessageCommand"&&failHandoff)throw new Error("SQS handoff unavailable");
    if(cmd.constructor.name==="ChangeMessageVisibilityCommand"&&failVisibility)throw new Error("SQS visibility unavailable");
    return {};
  });
  t.mock.method(StateRepository.prototype,"isDeliveryCompleted",async()=>{if(failureAt==="receipt"&&!completed&&!priorMutation)throw failure;return completed;});
  const mark=t.mock.method(StateRepository.prototype,"markDeliveryCompleted",async()=>{});
  t.mock.method(StateRepository.prototype,"getSyncToken",async()=> "token");
  t.mock.method(StateRepository.prototype,"mutationAllowed",async()=>true);
  t.mock.method(StateRepository.prototype,"audit",async()=>{});
  const write=t.mock.method(StateRepository.prototype,"recordMutation",async()=>{throw failure;});
  const provider=t.mock.method(OrphanRecoveringSynchronizer.prototype,"process",async function(delivery){
    if(failureAt==="provider")throw failure;
    if(priorMutation)await this.state.recordMutation(delivery.profile);
  });
  t.mock.method(ManualInterventionService.prototype,"interceptTodoistDeletion",async()=>false);
  const alerts=t.mock.method(ManualInterventionService.prototype,"reportDeliveryFailure",async()=>{});
  return {record:record(kind,profile,receive),sent,mark,write,provider,alerts};
}

test("short DynamoDB throttling retries IN PLACE without ack, DLQ or provider writes",async t=>{
  const f=setupHandler(t);
  const result=await handler({Records:[f.record]},{awsRequestId:"req-1"});
  assert.deepEqual(result,{batchItemFailures:[{itemIdentifier:f.record.messageId}]});
  assert.deepEqual(f.sent.map(c=>c.constructor.name),["ChangeMessageVisibilityCommand"]);
  assert.equal(f.provider.mock.callCount(),0);
  assert.equal(f.mark.mock.callCount(),0);
  assert.equal(f.alerts.mock.callCount(),0);
});

test("provider 429 retries the original Calendar delivery without quarantining it",async t=>{
  const failure=namedError("ReconciliationItemError",{status:429,body:'{"error_tag":"LIMITS_REACHED"}'});
  const f=setupHandler(t,{failure,kind:"calendar",profile:"antonio",failureAt:"provider"});
  const result=await handler({Records:[f.record]},{awsRequestId:"req-provider-429"});
  assert.deepEqual(result,{batchItemFailures:[{itemIdentifier:f.record.messageId}]});
  assert.deepEqual(f.sent.map(command=>command.constructor.name),["ChangeMessageVisibilityCommand"]);
  assert.equal(f.mark.mock.callCount(),0);
  assert.equal(f.alerts.mock.callCount(),0);
});

test("visibility API failure cannot acknowledge or lose the source FIFO message",async t=>{
  const f=setupHandler(t,{failVisibility:true});
  const result=await handler({Records:[f.record]},{awsRequestId:"req-visibility"});
  assert.deepEqual(result.batchItemFailures,[{itemIdentifier:f.record.messageId}]);
  assert.equal(f.sent[0].constructor.name,"ChangeMessageVisibilityCommand");
  assert.equal(f.mark.mock.callCount(),0);
});

test("persistent DynamoDB throttling exhausts native attempts and quarantines instead of looping",async t=>{
  const f=setupHandler(t,{receive:"5"});
  const result=await handler({Records:[f.record]},{awsRequestId:"req-5"});
  assert.deepEqual(result.batchItemFailures,[{itemIdentifier:f.record.messageId}]);
  assert.equal(f.sent.length,0,"native SQS DLQ redrive handles the original message at receive limit");
  assert.equal(f.mark.mock.callCount(),0);
  assert.equal(f.alerts.mock.callCount(),1);
});

test("ambiguous provider mutation plus DynamoDB throttle is quarantined directly, never retried",async t=>{
  const f=setupHandler(t,{priorMutation:true,kind:"calendar"});
  const result=await handler({Records:[f.record]},{awsRequestId:"req-partial"});
  assert.deepEqual(result,{batchItemFailures:[]});
  assert.deepEqual(f.sent.map(c=>c.constructor.name),["SendMessageCommand"]);
  assert.equal(f.write.mock.callCount(),1);
  assert.equal(f.mark.mock.callCount(),0);
});

test("Calendar conflict quarantine logs the failing delta and structured IDs without provider payloads", async t => {
  const correlationConflict = {
    stage: "ensureTaskCorrelation", profile: "home", eventId: "series-master",
    taskId: "requested-task", existingTaskId: "foreign-task", expectedTaskId: "expected-task",
    calendarEventState: "present", existingTaskState: "unverified",
  };
  const failure = new ReconciliationItemError(new CalendarCorrelationConflictError(correlationConflict), {
    stage: "calendar", eventId: "delta-occurrence", taskId: "stale-delta-task",
  });
  const fixture = setupHandler(t, { failure, failureAt: "provider" });
  const logs = t.mock.method(console, "error", () => {});
  const result = await handler({ Records: [fixture.record] }, { awsRequestId: "req-conflict" });
  assert.deepEqual(result, { batchItemFailures: [] });
  assert.equal(fixture.alerts.mock.calls[0].arguments[1], failure);
  assert.equal(fixture.sent[0].input.MessageBody, fixture.record.body);
  const incident = logs.mock.calls.map(call => JSON.parse(call.arguments[0]))
    .find(entry => entry.event === "delivery_failed_for_dlq");
  assert.equal(incident.awsRequestId, "req-conflict");
  assert.equal(incident.error.eventId, "delta-occurrence");
  assert.equal(incident.error.taskId, "requested-task");
  assert.equal(incident.error.stage, "calendar");
  assert.deepEqual(incident.error.correlationConflict, correlationConflict);
  assert.equal(incident.error.providerBody, undefined);
});

test("nonretryable conditional failure is not blindly retried",async t=>{
  const f=setupHandler(t,{failure:namedError("ConditionalCheckFailedException")});
  const result=await handler({Records:[f.record]},{awsRequestId:"req-conditional"});
  assert.deepEqual(result,{batchItemFailures:[]});
  assert.equal(f.sent[0].constructor.name,"SendMessageCommand");
  assert.equal(f.mark.mock.callCount(),0);
});

test("DLQ handoff failure retains original source message without marking it completed",async t=>{
  const f=setupHandler(t,{failure:namedError("ConditionalCheckFailedException"),failHandoff:true});
  const result=await handler({Records:[f.record]},{awsRequestId:"req-failed-handoff"});
  assert.deepEqual(result.batchItemFailures,[{itemIdentifier:f.record.messageId}]);
  assert.equal(f.mark.mock.callCount(),0);
});

test("redelivery after a durable delivery receipt skips all providers and duplicate writes",async t=>{
  const f=setupHandler(t,{completed:true,receive:"2"});
  const result=await handler({Records:[f.record]},{awsRequestId:"req-duplicate"});
  assert.deepEqual(result,{batchItemFailures:[]});
  assert.equal(f.provider.mock.callCount(),0);
  assert.equal(f.mark.mock.callCount(),0);
  assert.equal(f.sent.length,0);
});

test("home, antonio and work keep independent FIFO retry lanes",()=>{
  for(const profile of ["home","antonio","work"]){
    const input=record("todoist",profile);
    assert.equal(input.attributes.MessageGroupId,`sync:${profile}`);
    assert.equal(failedDeliveryDisposition(throttle(),{kind:"todoist"},false,2).kind,"retry_fifo");
  }
});
