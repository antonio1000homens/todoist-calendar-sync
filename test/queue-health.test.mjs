import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { classifyFailureRows, queueHealthFingerprint, shouldAlert, summarizeQueueTrend } from "../dist/queue-health.js";

const queue = (name, visible, age, observedAt = "2026-12-01T10:00:00.000Z") => ({
  name, visible, inFlight: 0, delayed: 0, oldestAgeSeconds: age, metricGaps: [], observedAt,
});

test("empty queues have zero trend and do not alert", () => {
  const current = [queue("sync-dlq", 0, 0)];
  assert.deepEqual(summarizeQueueTrend(current, current).map(q => q.trend), [{ visible: 0, oldestAgeSeconds: 0 }]);
  assert.equal(shouldAlert(current, summarizeQueueTrend(current, current)), false);
});

test("DLQ growth and old messages create actionable findings", () => {
  const previous = [queue("sync-dlq", 2, 120)];
  const current = [queue("sync-dlq", 5, 4000)];
  const trend = summarizeQueueTrend(current, previous);
  assert.deepEqual(trend[0].trend, { visible: 3, oldestAgeSeconds: 3880 });
  assert.equal(shouldAlert(current, trend), true);
});

test("queue depth and age alerts respect configured thresholds", () => {
  const current = [queue("sync-dlq", 5, 600)];
  assert.equal(shouldAlert(current, summarizeQueueTrend(current), 10, 3600), false);
  assert.equal(shouldAlert(current, summarizeQueueTrend(current), 5, 3600), true);
});

test("duplicate log events collapse by profile, workflow and error", () => {
  const findings = classifyFailureRows([
    { profile: "home", kind: "todoist", errorType: "TimeoutError", timestamp: "2026-12-01T09:00:00Z" },
    { profile: "home", kind: "todoist", errorType: "TimeoutError", timestamp: "2026-12-01T09:05:00Z" },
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

