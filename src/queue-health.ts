import { createHash } from "node:crypto";
import { GetQueueAttributesCommand, SQSClient } from "@aws-sdk/client-sqs";
import { CloudWatchClient, GetMetricDataCommand } from "@aws-sdk/client-cloudwatch";
import { CloudWatchLogsClient, GetQueryResultsCommand, StartQueryCommand } from "@aws-sdk/client-cloudwatch-logs";
import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { documentClient } from "./dynamodb-capacity.js";
import { secureParameter } from "./config.js";

const sqs = new SQSClient({ maxAttempts: 2 });
const logs = new CloudWatchLogsClient({ maxAttempts: 2 });
const cloudWatch = new CloudWatchClient({ maxAttempts: 2 });
const SNAPSHOT_KEY = { pk: "HEALTH#QUEUES", sk: "STATE" };
const QUEUES = [
  ["sync-source", "SYNC_QUEUE_URL"], ["sync-dlq", "DLQ_URL"],
  ["erasure-source", "ERASURE_OPERATION_QUEUE_URL"], ["erasure-dlq", "ERASURE_DLQ_URL"],
] as const;
const FAILURE_EVENTS = ["delivery_failed_for_dlq", "delivery_dlq_handoff_failed_source_retained", "operation_step_failed"];
const INTERVAL_MS = 15 * 60_000;
const OVERLAP_SECONDS = 300;
type QueueSnapshot = { name: string; visible: number | null; inFlight: number | null; delayed: number | null; oldestAgeSeconds: number | null; metricGaps: string[]; observedAt: string };
type Failure = { profile: string; workflow: string; error: string; firstSeen: string; lastSeen: string; count: number; messageCorrelation: "unavailable" };
const classKey = (f: Failure) => JSON.stringify([f.profile, f.workflow, f.error]);
const delta = (a: number | null, b: number | null) => a === null || b === null ? null : a - b;
const emptyQueue = (q: QueueSnapshot) => q.visible === 0 && q.inFlight === 0 && q.delayed === 0;
const effectiveAge = (q: QueueSnapshot) => emptyQueue(q) ? 0 : q.oldestAgeSeconds;
const normalizeQueue = (q: QueueSnapshot): QueueSnapshot => {
  const gaps = new Set(q.metricGaps);
  if (q.visible === null) gaps.add("ApproximateNumberOfMessages");
  if (q.inFlight === null) gaps.add("ApproximateNumberOfMessagesNotVisible");
  if (q.delayed === null) gaps.add("ApproximateNumberOfMessagesDelayed");
  if (emptyQueue(q)) gaps.delete("ApproximateAgeOfOldestMessage");
  else if (q.oldestAgeSeconds === null) gaps.add("ApproximateAgeOfOldestMessage");
  return { ...q, oldestAgeSeconds: effectiveAge(q), metricGaps: [...gaps].sort() };
};

export function summarizeQueueTrend(current: QueueSnapshot[], previous?: QueueSnapshot[]) {
  const old = new Map((previous || []).map(q => [q.name, normalizeQueue(q)]));
  return current.map(normalizeQueue).map(q => {
    const p = old.get(q.name);
    return { ...q, trend: p ? { visible: delta(q.visible, p.visible), inFlight: delta(q.inFlight, p.inFlight),
      delayed: delta(q.delayed, p.delayed), oldestAgeSeconds: delta(effectiveAge(q), effectiveAge(p)) } : null };
  });
}

// Compare only material queue health, never historical failure classes or raw timestamps.
function queueIssues(queues: QueueSnapshot[], depthThreshold: number, ageThresholdSeconds: number): Map<string, number> {
  const issues = new Map<string, number>();
  for (const q of queues.map(normalizeQueue)) {
    const dlq = q.name.endsWith("-dlq");
    const threshold = dlq ? depthThreshold : Math.max(10, depthThreshold);
    // A DLQ delivery is outstanding even if temporarily hidden or delayed.
    const count = dlq ? (q.visible ?? 0) + (q.inFlight ?? 0) + (q.delayed ?? 0) : q.visible ?? 0;
    if (count >= threshold) issues.set(q.name + ":depth", dlq ? count : Math.floor(count / threshold));
    const age = effectiveAge(q);
    if (age !== null && age >= ageThresholdSeconds) issues.set(q.name + ":age", 1 + Math.floor((age - ageThresholdSeconds) / 86400));
    for (const gap of q.metricGaps) issues.set(q.name + ":gap:" + gap, 1);
  }
  return issues;
}

export function queueHealthFingerprint(queues: QueueSnapshot[], _findings: Failure[], depthThreshold = 1, ageThresholdSeconds = 3600): string {
  return createHash("sha256").update(JSON.stringify([...queueIssues(queues, depthThreshold, ageThresholdSeconds)].sort(([a],[b]) => a.localeCompare(b)))).digest("hex");
}

export function shouldAlert(queues: QueueSnapshot[], _trends: ReturnType<typeof summarizeQueueTrend>, depthThreshold = 1, ageThresholdSeconds = 3600): boolean {
  return queueIssues(queues, depthThreshold, ageThresholdSeconds).size > 0;
}

// A partial improvement is not a new incident. Telemetry gaps remain actionable,
// but a log-query gap is reported separately from queue degradation.
export function queueHealthTransition(current: QueueSnapshot[], previous: QueueSnapshot[] | undefined,
  logGap: boolean, previousLogGap: boolean | undefined, depthThreshold = 1, ageThresholdSeconds = 3600):
  "degraded" | "recovered" | "log evidence incomplete" | null {
  const before = queueIssues(previous || [], depthThreshold, ageThresholdSeconds);
  const after = queueIssues(current, depthThreshold, ageThresholdSeconds);
  if ([...after].some(([key, severity]) => severity > (before.get(key) || 0))) return "degraded";
  if (before.size > 0 && after.size === 0) return "recovered";
  if (logGap && previousLogGap !== true) return "log evidence incomplete";
  return null;
}
const safe = (value: unknown, fallback: string) => typeof value === "string" && /^[A-Za-z0-9_.:-]{1,100}$/.test(value) ? value : fallback;
export function classifyFailureRows(rows: Array<Record<string, unknown>>) {
  const groups = new Map<string, Failure>();
  const seen = new Set<string>();
  for (const row of rows) {
    if (!FAILURE_EVENTS.includes(String(row.event))) continue;
    const profile = safe(row["delivery.profile"] || row.profile, "unknown");
    const workflow = safe(row["delivery.kind"] || row.kind || (row.event === "operation_step_failed" ? "erasure" : undefined), "unknown");
    const status = String(row["error.status"] || row.providerStatus || row.status || "");
    const error = /^[45]\d\d$/.test(status) ? "HTTP_" + status
      : safe(row["error.code"] || row["error.name"] || row.errorType, "reported_failure");
    const at = String(row.timestamp || row["@timestamp"] || "unknown");
    const delivery = row["delivery.deliveryId"] || row.deliveryId || row["sqs.messageId"] || row.messageId;
    const id = delivery ? JSON.stringify([profile,workflow,error,delivery]) :
      String(row["@ptr"] || row.eventId || JSON.stringify([at,profile,workflow,error,row.event]));
    const duplicate = seen.has(id);
    seen.add(id);
    const item: Failure = { profile, workflow, error, firstSeen: at, lastSeen: at, count: 1, messageCorrelation: "unavailable" };
    const key = classKey(item);
    const found = groups.get(key);
    if (found) { if (!duplicate) found.count++; if (at < found.firstSeen) found.firstSeen = at; if (at > found.lastSeen) found.lastSeen = at; }
    else if (!duplicate) groups.set(key, item);
  }
  return [...groups.values()].sort((a,b) => classKey(a).localeCompare(classKey(b)));
}
export function metricAge(result: { StatusCode?: string; Values?: number[]; Timestamps?: Date[] } | undefined, now: number, empty: boolean): number | null {
  // SQS counts are authoritative for emptiness; CloudWatch can still return
  // an old nonzero maximum for a queue that has just been drained.
  if (empty) return 0;
  if (result?.StatusCode !== "Complete") return null;
  const at = result.Timestamps?.[0]?.getTime();
  const value = result.Values?.[0];
  if (at !== undefined && at >= now - 900_000 && at <= now && typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  return null;
}

async function readQueues(observedAt: string, signal: AbortSignal): Promise<QueueSnapshot[]> {
  const urls = QUEUES.map(([name, env]) => {
    const url = process.env[env];
    if (!url) throw new Error(env + " is not configured");
    return { name, url };
  });
  const now = Date.parse(observedAt);
  const [attributes, metric] = await Promise.all([
    Promise.all(urls.map(({url}) => sqs.send(new GetQueueAttributesCommand({ QueueUrl: url, AttributeNames: [
      "ApproximateNumberOfMessages", "ApproximateNumberOfMessagesNotVisible", "ApproximateNumberOfMessagesDelayed",
    ] }), { abortSignal: signal }))),
    cloudWatch.send(new GetMetricDataCommand({ StartTime: new Date(now - 1800_000), EndTime: new Date(now), ScanBy: "TimestampDescending",
      MetricDataQueries: urls.map(({url},i) => ({ Id: "age" + i, MetricStat: { Metric: { Namespace: "AWS/SQS", MetricName: "ApproximateAgeOfOldestMessage",
        Dimensions: [{ Name: "QueueName", Value: url.slice(url.lastIndexOf("/") + 1) }] }, Period: 300, Stat: "Maximum" }, ReturnData: true })) }), { abortSignal: signal }),
  ]);
  return urls.map(({name},i) => {
    const a = attributes[i].Attributes || {};
    const metricGaps: string[] = [];
    const n = (key: "ApproximateNumberOfMessages" | "ApproximateNumberOfMessagesNotVisible" | "ApproximateNumberOfMessagesDelayed"): number | null => {
      const raw = a[key];
      if (raw === undefined || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) { metricGaps.push(key); return null; }
      return Number(raw);
    };
    const visible = n("ApproximateNumberOfMessages"), inFlight = n("ApproximateNumberOfMessagesNotVisible"), delayed = n("ApproximateNumberOfMessagesDelayed");
    const oldestAgeSeconds = metricAge(metric.MetricDataResults?.find(x => x.Id === "age" + i), now, visible === 0 && inFlight === 0 && delayed === 0);
    if (oldestAgeSeconds === null) metricGaps.push("ApproximateAgeOfOldestMessage");
    return { name, visible, inFlight, delayed, oldestAgeSeconds, metricGaps, observedAt };
  });
}

async function queryFailures(start: number, end: number, signal: AbortSignal): Promise<Array<Record<string, unknown>>> {
  const logGroupNames = [process.env.QUEUE_HEALTH_WORKER_LOG_GROUP, process.env.QUEUE_HEALTH_ERASURE_LOG_GROUP];
  if (logGroupNames.some(name => !name)) throw new Error("Queue health log groups are not configured");
  const query = await logs.send(new StartQueryCommand({ logGroupNames: logGroupNames as string[], startTime: start, endTime: end,
    limit: 500, queryString: 'fields @timestamp, @ptr, event, profile, kind, delivery.profile, delivery.kind, delivery.deliveryId, deliveryId, sqs.messageId, error.name, error.code, error.status, errorType, providerStatus, status, messageId | filter event in ' + JSON.stringify(FAILURE_EVENTS) + ' | sort @timestamp asc | limit 500' }), { abortSignal: signal });
  if (!query.queryId) throw new Error("Logs query did not return an ID");
  for (let attempt = 0; attempt < 6; attempt++) {
    const result = await logs.send(new GetQueryResultsCommand({ queryId: query.queryId }), { abortSignal: signal });
    if (result.status === "Complete") {
      if ((result.results?.length || 0) >= 500) throw new Error("Failure query limit reached; evidence incomplete");
      return (result.results || []).map(fields => Object.fromEntries(fields.map(f => [f.field || "", f.value || ""])));
    }
    if (result.status !== "Scheduled" && result.status !== "Running") throw new Error("Failure query " + result.status);
    await new Promise(resolve => setTimeout(resolve, 500));
    signal.throwIfAborted();
  }
  throw new Error("Failure query incomplete");
}

async function postSlack(text: string, signal: AbortSignal): Promise<void> {
  const token = await secureParameter(process.env.SLACK_BOT_TOKEN_PARAMETER || "/lambdas/shared/slack-bot-token");
  signal.throwIfAborted();
  const response = await fetch("https://slack.com/api/chat.postMessage", { method: "POST", signal,
    headers: { authorization: "Bearer " + token, "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({ channel: process.env.TODOIST_CALENDAR_SYNC_SLACK_CHANNEL || "#aws-slack-alerts", text }) });
  const payload = await response.json() as { ok?: boolean; error?: string };
  if (!response.ok || !payload.ok) throw new Error("Slack queue health alert failed: " + (payload.error || response.status));
}

/** Read-only SQS inspection. At most four attribute calls and one batched metric read per accepted interval. */
export async function inspectQueueHealth(signal: AbortSignal = AbortSignal.timeout(10_000)): Promise<void> {
  const now = Date.now(), observedAt = new Date(now).toISOString(), region = process.env.AWS_REGION || "unknown";
  const old = await documentClient.send(new GetCommand({ TableName: process.env.STATE_TABLE_NAME, Key: SNAPSHOT_KEY, ConsistentRead: true }), { abortSignal: signal });
  if (old.Item?.updatedAt && now - Date.parse(old.Item.updatedAt) < INTERVAL_MS) return;
  const previous = old.Item?.queues as QueueSnapshot[] | undefined;
  const end = Math.floor(now / 1000) - 60;
  const cursor = Number(old.Item?.logCursor || end - 3600);
  const start = Math.max(end - 3600, Math.min(cursor, end) - OVERLAP_SECONDS);
  const [queues, rawRows] = await Promise.all([readQueues(observedAt, signal), queryFailures(start, end, signal).catch(() => {
    console.error(JSON.stringify({ event: "queue_health_log_gap" }));
    return null;
  })]);
  // Retain deduplicated evidence for 24h. Limit persisted size; never claim a truncated sample is complete.
  const retained = (old.Item?.failureRows || []) as Array<Record<string, unknown>>;
  const evidence = new Map<string, Record<string, unknown>>();
  for (const row of [...retained, ...(rawRows || [])]) {
    const at = Date.parse(String(row["@timestamp"] || ""));
    if (at >= now - 86400_000 && row["@ptr"]) evidence.set(String(row["@ptr"]), row);
  }
  const overflow = evidence.size > 500;
  const failureRows = [...evidence.values()].sort((a,b) => String(b["@timestamp"]).localeCompare(String(a["@timestamp"]))).slice(0,500);
  const findings = classifyFailureRows(failureRows);
  const logGap = rawRows === null || overflow || cursor < end - 3600;
  const reportedQueues = summarizeQueueTrend(queues, previous);
  const depth = Math.max(1, Number(process.env.QUEUE_HEALTH_DEPTH_THRESHOLD || 1));
  const age = Math.max(1, Number(process.env.QUEUE_HEALTH_AGE_THRESHOLD_SECONDS || 3600));
  const hash = queueHealthFingerprint(queues, [], depth, age);
  console.log(JSON.stringify({ service: "todoist-calendar-sync-health", event: "queue_health_snapshot", observedAt, region,
    queues: reportedQueues, findings, logGap, failureLogWindowHours: 24, failureMessageCorrelation: "unavailable" }));
  const actionable = shouldAlert(queues, reportedQueues, depth, age);
  // Legacy fingerprints ended with the log-gap flag; avoid a repeat alert on migration.
  const previousLogGap = old.Item?.logGap ?? (old.Item?.fingerprint === undefined ? undefined : String(old.Item.fingerprint).endsWith(":true"));
  const transition = queueHealthTransition(queues, previous, logGap, previousLogGap, depth, age);
  if (transition) {
    await postSlack("Todoist Calendar Sync queue health " + transition + " (" + region + ", " + observedAt + ").\n"
      + queues.map(q => q.name + ": " + (q.visible ?? "unknown") + " visible, " + (q.inFlight ?? "unknown") + " in flight, " + (q.delayed ?? "unknown") + " delayed; oldest " + (q.oldestAgeSeconds ?? "unknown") + "s" + (q.metricGaps.length ? "; metric gaps: " + q.metricGaps.join(", ") : "")).join("\n")
      + (transition !== "recovered" ? "\nHistorical failure classes (rolling 24h; not evidence of current queued failures): " + (findings.slice(0,10).map(f => f.profile + "/" + f.workflow + "/" + f.error + " (" + f.count + ")").join(", ") || "none observed") : "")
      + (logGap ? "\nFailure evidence incomplete; check CloudWatch." : "")
      + (transition === "recovered" ? "\nNo queue intervention required based on current metrics." : transition === "degraded" ? "\nInspect queue metrics and worker logs." : "\nInspect monitoring log-query coverage.") + "\nHistorical log records cannot be correlated to individual currently queued messages.", signal);
  }
  await documentClient.send(new PutCommand({ TableName: process.env.STATE_TABLE_NAME, Item: { ...SNAPSHOT_KEY,
    fingerprint: hash, actionable, logGap, queues, failureRows, updatedAt: observedAt, logCursor: rawRows === null ? cursor : end },
    ConditionExpression: old.Item?.updatedAt ? "updatedAt = :previous" : "attribute_not_exists(pk)",
    ...(old.Item?.updatedAt ? { ExpressionAttributeValues: { ":previous": old.Item.updatedAt } } : {}) }), { abortSignal: signal });
}
