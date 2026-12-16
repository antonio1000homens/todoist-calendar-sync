import { writeFile } from "node:fs/promises";
import { CloudWatchLogsClient, FilterLogEventsCommand } from "@aws-sdk/client-cloudwatch-logs";
import { googleCredentials, profiles, todoistToken } from "../dist/config.js";
import { buildProjectMappingIndex } from "../dist/mapping-comments.js";
import { GoogleCalendar, Todoist } from "../dist/providers.js";
import { SyncControls } from "../dist/review-store.js";
import { summarizeAuditLogEvents, summarizeProviderCorrelation, summarizeSplitRepairLogEvents, summarizeSyncControlEvidence } from "./provider-correlation-readback-logic.mjs";

const profile = process.env.PROVIDER_READBACK_PROFILE || "antonio";
const taskId = process.env.PROVIDER_READBACK_TASK_ID || "";
const masterEventId = process.env.PROVIDER_READBACK_MASTER_EVENT_ID || "";
const resultFile = process.env.PROVIDER_READBACK_RESULT_FILE || "provider-correlation-readback.json";

async function readSplitRepairDiagnostics() {
  const logGroupName = process.env.WORKER_LOG_GROUP || process.env.RECONCILER_LOG_GROUP;
  if (!logGroupName || !process.env.AWS_REGION) return { status: "not_configured", events: [] };
  try {
    const client = new CloudWatchLogsClient({ region: process.env.AWS_REGION });
    const startTime = Date.now() - 24 * 60 * 60 * 1000;
    const events = [];
    let nextToken;
    for (let page = 0; page < 10; page += 1) {
      const result = await client.send(new FilterLogEventsCommand({
        logGroupName, startTime, filterPattern: '"calendar_split_mapping_repair_blocked"',
        limit: 1000, nextToken,
      }));
      events.push(...(result.events || []));
      if (!result.nextToken || result.nextToken === nextToken) { nextToken = undefined; break; }
      nextToken = result.nextToken;
    }
    return { status: "readback_completed", events: summarizeSplitRepairLogEvents(events, profile, taskId), truncated: Boolean(nextToken) };
  } catch {
    return { status: "read_unavailable", events: [] };
  }
}

async function readAuditDiagnostics() {
  const logGroupName = process.env.WORKER_LOG_GROUP || process.env.RECONCILER_LOG_GROUP;
  if (!logGroupName || !process.env.AWS_REGION) return { status: "not_configured", events: [] };
  try {
    const client = new CloudWatchLogsClient({ region: process.env.AWS_REGION });
    const now = Date.now();
    const requestedStart = Number(process.env.PROVIDER_READBACK_AUDIT_START_TIME);
    const startTime = Number.isSafeInteger(requestedStart) && requestedStart >= now - 7 * 24 * 60 * 60 * 1000
      && requestedStart <= now ? requestedStart : now - 24 * 60 * 60 * 1000;
    const requestedEnd = Number(process.env.PROVIDER_READBACK_AUDIT_END_TIME);
    const endTime = Number.isSafeInteger(requestedEnd) && requestedEnd >= startTime && requestedEnd <= now
      ? requestedEnd : undefined;
    const auditEvents = [
      "calendar_recurrence_legacy_occurrence_identity_unverified",
      "todoist_snapshot_reconcile_historical_occurrence_retirement_deferred",
      "todoist_snapshot_reconcile_completed_retirement_deferred",
      "todoist_snapshot_reconcile_completion_evidence_deferred",
      "todoist_snapshot_reconcile_completed_mapping_retired",
    ];
    const results = await Promise.all(auditEvents.map(async eventName => {
      const events = [];
      let nextToken;
      for (let page = 0; page < 10; page += 1) {
        const result = await client.send(new FilterLogEventsCommand({
          logGroupName, startTime,
          ...(endTime === undefined ? {} : { endTime }),
          filterPattern: `{ $.event = "${eventName}" && $.profile = "${profile}" && $.taskId = "${taskId}" }`,
          limit: 1000, nextToken,
        }));
        events.push(...(result.events || []));
        if (!result.nextToken || result.nextToken === nextToken) { nextToken = undefined; break; }
        nextToken = result.nextToken;
      }
      return { events, truncated: Boolean(nextToken) };
    }));
    return { status: "readback_completed", events: summarizeAuditLogEvents(results.flatMap(result => result.events), profile, taskId),
      truncated: results.some(result => result.truncated) };
  } catch {
    return { status: "read_unavailable", events: [] };
  }
}

async function readSyncControlDiagnostics(mapping, activeOccurrence) {
  try {
    const refs = [
      { label: "task", ref: { profile, side: "todoist", id: taskId } },
      ...(mapping?.masterEventId ? [{ label: "mappedMaster", ref: { profile, side: "calendar", id: mapping.masterEventId } }] : []),
      { label: "selectedMaster", ref: { profile, side: "calendar", id: masterEventId } },
      ...(activeOccurrence?.id ? [{ label: "mappedOccurrence", ref: { profile, side: "calendar", id: activeOccurrence.id } }] : []),
    ];
    const syncControls = new SyncControls();
    const results = await Promise.all(refs.map(async entry => ({
      label: entry.label, control: await syncControls.control(entry.ref),
    })));
    return { status: "readback_completed", controls: summarizeSyncControlEvidence(results) };
  } catch {
    return { status: "read_unavailable" };
  }
}

function safeError(error) {
  const raw = error?.status ?? error?.$metadata?.httpStatusCode;
  const status = Number(raw);
  return raw !== undefined && Number.isInteger(status) ? `provider_http_${status}` : "provider_read_failed";
}

async function readback() {
  if (!Object.hasOwn(profiles, profile) || !/^[A-Za-z0-9_-]{4,120}$/.test(taskId)
    || !/^[A-Za-z0-9_-]{4,120}$/.test(masterEventId)) {
    return { status: "invalid_readback_scope" };
  }
  try {
    const config = profiles[profile];
    const [calendar, todoist] = await Promise.all([
      googleCredentials(profile).then(credentials => new GoogleCalendar(credentials, config.calendarId)),
      todoistToken(profile).then(token => new Todoist(token)),
    ]);
    const [task, master, comments] = await Promise.all([
      todoist.getTask(taskId), calendar.getEvent(masterEventId), todoist.listProjectComments(config.todoistProjectId, true),
    ]);
    const index = buildProjectMappingIndex(comments);
    const mappings = index.byTaskId.get(taskId) || [];
    const matching = mappings.filter(entry => entry.payload.profile === profile
      && entry.payload.projectId === config.todoistProjectId);
    const mapping = matching.length === 1 ? matching[0].payload : undefined;
    let activeOccurrence;
    if (mapping?.activeInstanceId && mapping.activeInstanceId !== masterEventId) {
      try { activeOccurrence = await calendar.getEvent(mapping.activeInstanceId); } catch {}
    }
    const summary = summarizeProviderCorrelation({
      profile, projectId: config.todoistProjectId, calendarId: config.calendarId,
      task, master, mappings, activeOccurrence,
    });
    const [splitRepairDiagnostics, auditDiagnostics, syncControlDiagnostics] = await Promise.all([
      readSplitRepairDiagnostics(), readAuditDiagnostics(), readSyncControlDiagnostics(mapping, activeOccurrence),
    ]);
    return { ...summary, splitRepairDiagnostics, auditDiagnostics, syncControlDiagnostics };
  } catch (error) {
    return { status: "read_failed", failure: safeError(error) };
  }
}

const result = await readback();
await writeFile(resultFile, `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify(result));
if (result.status !== "readback_completed") process.exitCode = 1;
