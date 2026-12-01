import { createHash } from "node:crypto";
import { GetQueueAttributesCommand, SQSClient } from "@aws-sdk/client-sqs";
import { CloudWatchClient, GetMetricDataCommand } from "@aws-sdk/client-cloudwatch";
import { CloudWatchLogsClient, GetQueryResultsCommand, StartQueryCommand } from "@aws-sdk/client-cloudwatch-logs";
import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { documentClient } from "./dynamodb-capacity.js";
import { secureParameter } from "./config.js";

const sqs = new SQSClient({});
const logs = new CloudWatchLogsClient({});
const cloudWatch = new CloudWatchClient({});
const SNAPSHOT_KEY = { pk: "HEALTH#QUEUES", sk: "STATE" };
const QUEUES = [
  ["sync-source", "SYNC_QUEUE_URL"], ["sync-dlq", "DLQ_URL"],
  ["erasure-source", "ERASURE_OPERATION_QUEUE_URL"], ["erasure-dlq", "ERASURE_DLQ_URL"],
] as const;
type QueueSnapshot = { name: string; visible: number; inFlight: number; delayed: number; oldestAgeSeconds: number; metricGaps: string[]; observedAt: string };

export function summarizeQueueTrend(current: QueueSnapshot[], previous?: QueueSnapshot[]) {
  const old = new Map((previous || []).map(q => [q.name, q]));
  return current.map(q => {
    const p = old.get(q.name);
    return { ...q, trend: p ? { visible: q.visible - p.visible, oldestAgeSeconds: q.oldestAgeSeconds - p.oldestAgeSeconds } : null };
  });
}

export function queueHealthFingerprint(queues: QueueSnapshot[], findings: ReturnType<typeof classifyFailureRows>): string {
  const stable = queues.map(({ observedAt: _observedAt, ...queue }) => queue);
  return createHash("sha256").update(JSON.stringify({ queues: stable, findings })).digest("hex");
}

export function shouldAlert(queues: QueueSnapshot[], trends: ReturnType<typeof summarizeQueueTrend>, depthThreshold = 1, ageThresholdSeconds = 3600): boolean {
  return queues.some(q => q.visible >= depthThreshold || q.oldestAgeSeconds >= ageThresholdSeconds)
    || trends.some(q => q.trend && (q.trend.visible > 0 || q.trend.oldestAgeSeconds > 0));
}

export function classifyFailureRows(rows: Array<Record<string, unknown>>) {
  const groups = new Map<string, { profile: string; workflow: string; error: string; firstSeen: string; lastSeen: string; count: number; messageCorrelation: "unavailable" }>();
  const seen = new Set<string>();
  for (const row of rows) {
    const profile = String(row.profile || "unknown");
    const workflow = String(row.workflow || row.kind || row.event || "unknown");
    const rawError = String(row.errorType || row.error || row.status || "unknown");
    const httpStatus = rawError.match(/\b(?:HTTP\s*)?(\d{3})\b/i)?.[1];
    const error = /^[A-Za-z][A-Za-z0-9]{0,60}Error$/.test(rawError) ? rawError
      : httpStatus ? `HTTP_${httpStatus}` : rawError === "unknown" ? "unknown" : "reported_failure";
    const key = `${profile}|${workflow}|${error}`;
    const at = String(row.timestamp || row["@timestamp"] || "unknown");
    const eventKey = `${at}|${profile}|${workflow}|${error}`;
    if (seen.has(eventKey)) continue;
    seen.add(eventKey);
    const found = groups.get(key);
    if (found) { found.count++; if (at < found.firstSeen) found.firstSeen = at; if (at > found.lastSeen) found.lastSeen = at; }
    else groups.set(key, { profile, workflow, error, firstSeen: at, lastSeen: at, count: 1, messageCorrelation: "unavailable" });
  }
  return [...groups.values()];
}

async function readQueue(name: string, envName: string, observedAt: string): Promise<QueueSnapshot> {
  const QueueUrl = process.env[envName];
  if (!QueueUrl) throw new Error(`${envName} is not configured`);
  const result = await sqs.send(new GetQueueAttributesCommand({ QueueUrl, AttributeNames: [
    "ApproximateNumberOfMessages", "ApproximateNumberOfMessagesNotVisible", "ApproximateNumberOfMessagesDelayed",
  ] }));
  const a: Record<string, string | undefined> = result.Attributes || {};
  const n = (key: string) => Math.max(0, Number(a[key] || 0));
  const visible = n("ApproximateNumberOfMessages");
  const metricGaps = ["ApproximateNumberOfMessages", "ApproximateNumberOfMessagesNotVisible", "ApproximateNumberOfMessagesDelayed"]
    .filter(key => a[key] === undefined);
  const queueName = QueueUrl.slice(QueueUrl.lastIndexOf("/") + 1);
  const metric = await cloudWatch.send(new GetMetricDataCommand({ StartTime: new Date(Date.now() - 3600_000), EndTime: new Date(), ScanBy: "TimestampDescending",
    MaxDatapoints: 10, MetricDataQueries: [{ Id: "oldest", MetricStat: { Metric: { Namespace: "AWS/SQS", MetricName: "ApproximateAgeOfOldestMessage",
      Dimensions: [{ Name: "QueueName", Value: queueName }] }, Period: 300, Stat: "Maximum" }, ReturnData: true }] }));
  const ages = metric.MetricDataResults?.find(x => x.Id === "oldest")?.Values || [];
  const oldestAgeSeconds = ages.length ? ages[0] : 0;
  if (visible > 0 && !ages.length) metricGaps.push("ApproximateAgeOfOldestMessage");
  return { name, visible, inFlight: n("ApproximateNumberOfMessagesNotVisible"), delayed: n("ApproximateNumberOfMessagesDelayed"),
    oldestAgeSeconds, metricGaps, observedAt };
}

async function queryFailures(): Promise<Array<Record<string, unknown>>> {
  const prefix = process.env.RESOURCE_NAME_PREFIX || "todoist-calendar-sync";
  const logGroupNames = ["worker", "erasure-worker", "reconciler"].map(s => `/aws/lambda/${prefix}-${s}-production`);
  const query = await logs.send(new StartQueryCommand({ logGroupNames, startTime: Math.floor(Date.now() / 1000) - 86400,
    endTime: Math.floor(Date.now() / 1000), limit: 100,
    queryString: 'fields @timestamp, profile, event, kind, error, errorType, status | filter @message like /failed|error|failure/i | sort @timestamp desc | limit 100' }));
  if (!query.queryId) return [];
  let result;
  for (let attempt = 0; attempt < 3; attempt++) {
    result = await logs.send(new GetQueryResultsCommand({ queryId: query.queryId }));
    if (result.status === "Complete" || result.status === "Failed" || result.status === "Cancelled" || result.status === "Timeout") break;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  return (result?.results || []).map(fields => Object.fromEntries(fields.map(f => [f.field || "", f.value || ""])));
}

async function postSlack(text: string): Promise<void> {
  const token = await secureParameter(process.env.SLACK_BOT_TOKEN_PARAMETER || "/lambdas/shared/slack-bot-token");
  const response = await fetch("https://slack.com/api/chat.postMessage", { method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({ channel: process.env.TODOIST_CALENDAR_SYNC_SLACK_CHANNEL || "#aws-slack-alerts", text }) });
  const payload = await response.json() as { ok?: boolean; error?: string };
  if (!response.ok || !payload.ok) throw new Error(`Slack queue health alert failed: ${payload.error || response.status}`);
}

/** Read-only SQS inspection; this code intentionally has no ReceiveMessage path. */
export async function inspectQueueHealth(): Promise<void> {
  const observedAt = new Date().toISOString();
  const region = process.env.AWS_REGION || "unknown";
  const queues = await Promise.all(QUEUES.map(([name, env]) => readQueue(name, env, observedAt)));
  const rawRows = await queryFailures();
  const findings = classifyFailureRows(rawRows);
  const old = await documentClient.send(new GetCommand({ TableName: process.env.STATE_TABLE_NAME, Key: SNAPSHOT_KEY, ConsistentRead: true }));
  const previous = old.Item?.queues as QueueSnapshot[] | undefined;
  const reportedQueues = summarizeQueueTrend(queues, previous);
  const hash = queueHealthFingerprint(queues, findings);
  console.log(JSON.stringify({ service: "todoist-calendar-sync-health", event: "queue_health_snapshot", observedAt, region,
    queues: reportedQueues, findings, failureLogWindowHours: 24, failureMessageCorrelation: "unavailable" }));
  const priorHash = old.Item?.fingerprint;
  if (hash !== priorHash) {
    const depthThreshold = Math.max(1, Number(process.env.QUEUE_HEALTH_DEPTH_THRESHOLD || 1));
    const ageThresholdSeconds = Math.max(1, Number(process.env.QUEUE_HEALTH_AGE_THRESHOLD_SECONDS || 3600));
    const actionable = shouldAlert(queues, reportedQueues, depthThreshold, ageThresholdSeconds) || findings.length > 0;
    if (actionable) await postSlack(`Todoist Calendar Sync queue health changed (${region}, ${observedAt}).\n${queues.map(q => `${q.name}: ${q.visible} visible, ${q.inFlight} in flight, ${q.delayed} delayed; oldest ${q.oldestAgeSeconds}s${q.metricGaps.length ? `; metric gaps: ${q.metricGaps.join(", ")}` : ""}`).join("\n")}\nFailures (24h): ${findings.length} classified groups. Check CloudWatch logs; records cannot be correlated to individual SQS messages.`);
    await documentClient.send(new PutCommand({ TableName: process.env.STATE_TABLE_NAME, Item: { ...SNAPSHOT_KEY,
      fingerprint: hash, queues, findings, updatedAt: observedAt }, ConditionExpression: "attribute_not_exists(fingerprint) OR fingerprint <> :fingerprint",
      ExpressionAttributeValues: { ":fingerprint": hash } }));
  }
}
