import { writeFile } from "node:fs/promises";
import { googleCredentials, profiles, todoistToken } from "../dist/config.js";
import { buildProjectMappingIndex } from "../dist/mapping-comments.js";
import { GoogleCalendar, Todoist } from "../dist/providers.js";
import { summarizeProviderCorrelation } from "./provider-correlation-readback-logic.mjs";

const profile = process.env.PROVIDER_READBACK_PROFILE || "antonio";
const taskId = process.env.PROVIDER_READBACK_TASK_ID || "";
const masterEventId = process.env.PROVIDER_READBACK_MASTER_EVENT_ID || "";
const resultFile = process.env.PROVIDER_READBACK_RESULT_FILE || "provider-correlation-readback.json";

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
    return summarizeProviderCorrelation({
      profile, projectId: config.todoistProjectId, calendarId: config.calendarId,
      task, master, mappings, activeOccurrence,
    });
  } catch (error) {
    return { status: "read_failed", failure: safeError(error) };
  }
}

const result = await readback();
await writeFile(resultFile, `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify(result));
if (result.status !== "readback_completed") process.exitCode = 1;
