import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { classifyFailureRows, queueHealthFingerprint, shouldAlert, summarizeQueueTrend, metricAge } from "../dist/queue-health.js";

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
