import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { classifyFailureRows, queueHealthFingerprint, shouldAlert, summarizeQueueTrend, metricAge, queueHealthTransition } from "../dist/queue-health.js";

const queue = (name, visible, age, observedAt = "2026-12-01T10:00:00.000Z") => ({
  name, visible, inFlight: 0, delayed: 0, oldestAgeSeconds: age, metricGaps: [], observedAt,
});

test("empty queues have zero trend and do not alert", () => {
  const current = [queue("sync-dlq", 0, 0)];
  assert.deepEqual(summarizeQueueTrend(current, current).map(q => q.trend), [{ visible: 0, inFlight: 0, delayed: 0, oldestAgeSeconds: 0 }]);
  assert.equal(shouldAlert(current, summarizeQueueTrend(current, current)), false);
});

test("DLQ growth and old messages create actionable findings", () => {
  const previous = [queue("sync-dlq", 2, 120)];
  const current = [queue("sync-dlq", 5, 4000)];
  const trend = summarizeQueueTrend(current, previous);
  assert.deepEqual(trend[0].trend, { visible: 3, inFlight: 0, delayed: 0, oldestAgeSeconds: 3880 });
  assert.equal(shouldAlert(current, trend), true);
});

test("queue depth and age alerts respect configured thresholds", () => {
  const current = [queue("sync-dlq", 5, 600)];
  assert.equal(shouldAlert(current, summarizeQueueTrend(current), 10, 3600), false);
  assert.equal(shouldAlert(current, summarizeQueueTrend(current), 5, 3600), true);
});

test("duplicate log events collapse by profile, workflow and error", () => {
  const findings = classifyFailureRows([
    { event: "delivery_failed_for_dlq", profile: "home", kind: "todoist", errorType: "TimeoutError", timestamp: "2026-12-01T09:00:00Z" },
    { event: "delivery_failed_for_dlq", profile: "home", kind: "todoist", errorType: "TimeoutError", timestamp: "2026-12-01T09:05:00Z" },
  ]);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].count, 2);
  assert.equal(findings[0].firstSeen, "2026-12-01T09:00:00Z");
  assert.equal(findings[0].lastSeen, "2026-12-01T09:05:00Z");
  assert.equal(findings[0].messageCorrelation, "unavailable");
});

test("replayed copies of one log event do not inflate failure counts", () => {
  const row = { profile: "work", event: "operation_step_failed", errorType: "TimeoutError", timestamp: "2026-12-01T09:00:00Z" };
  assert.equal(classifyFailureRows([row, row]).at(0).count, 1);
});

test("snapshot fingerprint ignores observation time for duplicate suppression", () => {
  const findings = [];
  assert.equal(queueHealthFingerprint([queue("sync-dlq", 4, 300)], findings),
    queueHealthFingerprint([queue("sync-dlq", 4, 300, "2026-12-01T10:05:00.000Z")], findings));
  assert.notEqual(queueHealthFingerprint([queue("sync-dlq", 4, 300)], findings),
    queueHealthFingerprint([queue("sync-dlq", 5, 300)], findings));
});

test("production monitor inspects four queues without SQS message consumption", async () => {
  const source = await readFile(new URL("../src/queue-health.ts", import.meta.url), "utf8");
  const template = await readFile(new URL("../template.yaml", import.meta.url), "utf8");
  assert.match(source, /SYNC_QUEUE_URL/);
  assert.match(source, /DLQ_URL/);
  assert.match(source, /ERASURE_OPERATION_QUEUE_URL/);
  assert.match(source, /ERASURE_DLQ_URL/);
  assert.doesNotMatch(source, /ReceiveMessageCommand|DeleteMessageCommand|PurgeQueueCommand/);
  assert.match(template, /Action: sqs:GetQueueAttributes/);
  assert.match(template, /Action:\s*cloudwatch:GetMetricData/);
});


test("unchanged old backlog does not alert every observation", () => {
  assert.equal(queueHealthFingerprint([queue("sync-dlq", 74, 299233)], []),
    queueHealthFingerprint([queue("sync-dlq", 74, 299533)], []));
  assert.notEqual(queueHealthFingerprint([queue("sync-dlq", 74, 299233)], []),
    queueHealthFingerprint([queue("sync-dlq", 75, 299533)], []));
});
test("structured failure classification excludes starts and monitor feedback", () => {
  const rows = [
    {event:"delivery_started", errorType:"TimeoutError"},
    {event:"queue_health_snapshot", errorType:"TimeoutError"},
    {event:"delivery_failed_for_dlq", "delivery.profile":"work", "delivery.kind":"calendar", "error.status":"429", "@ptr":"one", "@timestamp":"2026-12-01T09:00:00Z"},
  ];
  const result = classifyFailureRows([...rows, rows[2]]);
  assert.equal(result.length, 1);
  assert.equal(result[0].profile, "work");
  assert.equal(result[0].workflow, "calendar");
  assert.equal(result[0].error, "HTTP_429");
  assert.equal(result[0].count, 1);
});
test("absent or partial age is unknown for nonempty queues", () => {
  const now = Date.parse("2026-12-01T10:00:00Z");
  assert.equal(metricAge({StatusCode:"Complete", Values:[]}, now, false), null);
  assert.equal(metricAge({StatusCode:"PartialData", Values:[12], Timestamps:[new Date(now)]}, now, false), null);
  assert.equal(metricAge({StatusCode:"Complete", Values:[12], Timestamps:[new Date(now-3600000)]}, now, false), null);
  assert.equal(metricAge({StatusCode:"Complete", Values:[]}, now, true), 0);
  assert.equal(summarizeQueueTrend([{...queue("sync-dlq", 1, 0),oldestAgeSeconds:null}], [queue("sync-dlq",1,30)])[0].trend.oldestAgeSeconds, null);
});
test("failure count and ordering changes do not change alert class fingerprint", () => {
  const rows = [{event:"delivery_failed_for_dlq",profile:"home",kind:"calendar",errorType:"TimeoutError",timestamp:"2026-12-01T09:00:00Z"}];
  const a=classifyFailureRows(rows), b=classifyFailureRows([...rows,{...rows[0],timestamp:"2026-12-01T09:05:00Z"}]);
  assert.equal(queueHealthFingerprint([],a),queueHealthFingerprint([],b));
});

test("monitor failure logs never serialize raw SDK or Slack exceptions", async () => {
  const reconciler = await readFile(new URL("../src/reconcile.ts", import.meta.url), "utf8");
  const monitor = await readFile(new URL("../src/queue-health.ts", import.meta.url), "utf8");
  for (const [source,event] of [[reconciler,"queue_health_check_failed"],[monitor,"queue_health_log_gap"]]) {
    const line = source.split("\n").find(line => line.includes('event: "'+event+'"'));
    assert.ok(line);
    assert.doesNotMatch(line, /error\.message|String\(error\)|error:|\.stack/);
  }
});


test("Work recovery snapshot ignores stale empty DLQ age and normal in-flight processing", () => {
  const previous = [queue("sync-source", 0, 25), queue("sync-dlq", 2, 32862),
    queue("erasure-source", 0, 0), queue("erasure-dlq", 0, 0)];
  const current = [{...queue("sync-source", 0, 3), inFlight: 1}, queue("sync-dlq", 0, 33755),
    queue("erasure-source", 0, 0), queue("erasure-dlq", 0, 0)];
  assert.equal(shouldAlert(current, summarizeQueueTrend(current, previous)), false);
  assert.equal(queueHealthTransition(current, previous, false, false), "recovered");
  const empty = current.map(q => ({...q, inFlight: 0, oldestAgeSeconds: 0}));
  assert.equal(queueHealthTransition(empty, current, false, false), null);
  assert.equal(queueHealthFingerprint(current, []), queueHealthFingerprint(empty, []));
  assert.equal(summarizeQueueTrend(current, previous)[1].trend.oldestAgeSeconds, -32862);
  assert.equal(summarizeQueueTrend(current, previous)[1].oldestAgeSeconds, 0);
});

test("empty queue normalizes stale, missing and partial age regardless of metric status", () => {
  const now = Date.parse("2026-12-03T17:24:50Z");
  assert.equal(metricAge({StatusCode:"Complete", Values:[33755], Timestamps:[new Date(now-300000)]}, now, true), 0);
  assert.equal(metricAge(undefined, now, true), 0);
  assert.equal(metricAge({StatusCode:"PartialData", Values:[33755]}, now, true), 0);
  assert.equal(metricAge(undefined, now, false), null);
  const unknown = {...queue("sync-dlq", null, 33755), metricGaps:["ApproximateNumberOfMessages"]};
  assert.equal(shouldAlert([unknown], summarizeQueueTrend([unknown])), true);
});

test("historical error classes do not alter queue fingerprint or trigger alerts", () => {
  const current = [queue("sync-dlq", 0, 0)];
  const historical = classifyFailureRows([{event:"delivery_failed_for_dlq", profile:"work", kind:"reconcile", errorType:"ReconciliationItemError", timestamp:"2026-12-03T08:00:46Z"}]);
  assert.equal(historical.length, 1);
  assert.equal(queueHealthFingerprint(current, historical), queueHealthFingerprint(current, []));
  assert.equal(queueHealthTransition(current, current, false, false), null);
});

test("degradation alerts on threshold breaches or worsening, not partial recovery or duplicates", () => {
  const healthy = [queue("sync-dlq", 0, 0)];
  const two = [queue("sync-dlq", 2, 20)];
  const three = [queue("sync-dlq", 3, 20)];
  assert.equal(queueHealthTransition(two, healthy, false, false), "degraded");
  assert.equal(queueHealthTransition(three, two, false, false), "degraded");
  assert.equal(queueHealthTransition(two, three, false, false), null);
  assert.equal(queueHealthTransition(two, two, false, false), null);
  assert.equal(queueHealthTransition(healthy, two, false, false), "recovered");
  assert.equal(queueHealthTransition(healthy, healthy, false, false), null);
  const source = [queue("sync-source", 10, 5)];
  assert.equal(queueHealthTransition(source, [queue("sync-source", 9, 5)], false, false), "degraded");
  const stuck = [{...queue("sync-source", 0, 3600), inFlight: 1}];
  assert.equal(queueHealthTransition(stuck, [{...stuck[0], oldestAgeSeconds: 3}], false, false), "degraded");
  const hiddenDlq = [{...queue("sync-dlq", 0, 10), inFlight: 1}];
  assert.equal(queueHealthTransition(hiddenDlq, healthy, false, false), "degraded");
  const delayedDlq = [{...queue("sync-dlq", 0, 10), delayed: 1}];
  assert.equal(queueHealthTransition(delayedDlq, healthy, false, false), "degraded");
});

test("monitoring gaps remain actionable and log gaps are separately labelled", () => {
  const healthy = [queue("sync-dlq", 0, 0)];
  const unknown = [{...queue("sync-dlq", null, null), metricGaps:["ApproximateNumberOfMessages","ApproximateAgeOfOldestMessage"]}];
  assert.equal(queueHealthTransition(unknown, healthy, false, false), "degraded");
  assert.equal(queueHealthTransition(unknown, unknown, false, false), null);
  assert.equal(queueHealthTransition(healthy, unknown, false, false), "recovered");
  assert.equal(queueHealthTransition(healthy, healthy, true, false), "log evidence incomplete");
  assert.equal(queueHealthTransition(healthy, healthy, true, true), null);
  assert.equal(queueHealthTransition(healthy, healthy, false, true), null);
  assert.equal(queueHealthTransition(healthy, undefined, false, undefined), null);
});

test("failure rows for one delivery collapse across distinct log pointers and preserve timestamps", () => {
  const first = {event:"delivery_failed_for_dlq", "delivery.profile":"work", "delivery.kind":"reconcile", "delivery.deliveryId":"reconcile:work:one", "error.name":"ReconciliationItemError", "@ptr":"one", "@timestamp":"2026-12-03T08:00:46Z"};
  const retry = {...first, "@ptr":"two", "@timestamp":"2026-12-03T08:01:46Z"};
  const findings = classifyFailureRows([first, retry, {...first, "@ptr":"three", "delivery.deliveryId":"reconcile:work:two"}]);
  assert.equal(findings[0].count, 2);
  assert.equal(findings[0].firstSeen, first["@timestamp"]);
  assert.equal(findings[0].lastSeen, retry["@timestamp"]);
  assert.equal(findings[0].messageCorrelation, "unavailable");
});

test("incomplete queue snapshots cannot masquerade as empty when gap labels are absent", () => {
  const healthy = [queue("sync-dlq", 0, 0)];
  for (const field of ["visible", "inFlight", "delayed", "oldestAgeSeconds"]) {
    const incomplete = [{...queue("sync-dlq", 0, 3), inFlight: 1, [field]: null}];
    // Keep a known outstanding message when testing age or in-flight uncertainty.
    if (field === "inFlight") incomplete[0].visible = 1;
    assert.equal(shouldAlert(incomplete, []), true);
    assert.equal(queueHealthTransition(incomplete, healthy, false, false), "degraded");
    assert.equal(queueHealthTransition(incomplete, incomplete, false, false), null);
    assert.equal(queueHealthTransition(healthy, incomplete, false, false), "recovered");
  }
  const unknown = [{...queue("sync-dlq", 0, 0), inFlight: null}];
  assert.equal(shouldAlert(unknown, []), true);
  assert.ok(summarizeQueueTrend(unknown)[0].metricGaps.includes("ApproximateNumberOfMessagesNotVisible"));
  const empty = [{...queue("sync-dlq", 0, 33755), metricGaps:["ApproximateAgeOfOldestMessage"]}];
  assert.equal(shouldAlert(empty, []), false);
  assert.deepEqual(summarizeQueueTrend(empty)[0].metricGaps, []);
  assert.equal(summarizeQueueTrend(empty)[0].oldestAgeSeconds, 0);
});

test("top-level delivery identities also deduplicate historical failure records", () => {
  const first = {event:"delivery_failed_for_dlq", profile:"work", kind:"calendar", deliveryId:"calendar:work:one", errorType:"ReconciliationItemError", "@ptr":"one", "@timestamp":"2026-12-03T08:00:46Z"};
  const findings = classifyFailureRows([first, {...first, "@ptr":"two", "@timestamp":"2026-12-03T08:01:46Z"}, {...first, "@ptr":"three", deliveryId:"calendar:work:two"}]);
  assert.equal(findings[0].count, 2);
  assert.equal(findings[0].lastSeen, "2026-12-03T08:01:46Z");
});
