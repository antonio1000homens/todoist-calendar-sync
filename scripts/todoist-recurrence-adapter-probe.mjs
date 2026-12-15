import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { defaultProviderClientFactory } from "../dist/mutation-budget.js";
import { profiles } from "../dist/config.js";

const PROFILE_NAMES = ["antonio"];
const TASK_MARKER = "Codex #510 Todoist REST adapter probe ";
const PROBE_CASES = [
  { requestedDueString: "every 15 Mar" },
  { requestedDueString: "every year" },
  { requestedDueString: "every year starting 15 Mar" },
  { requestedDueString: "every 15 Mar starting 15 Mar" },
];
const EXPECTED_DATE = "2027-03-15";

function dueSummary(task) {
  const due = task?.due;
  const flatDueFields = ["due_date", "due_datetime", "due_string", "due_timezone", "is_recurring"];
  const flatDuePresent = Boolean(task && flatDueFields.some(key => Object.hasOwn(task, key)));
  return {
    present: Boolean(due || flatDuePresent),
    isRecurring: typeof due?.is_recurring === "boolean" ? due.is_recurring
      : typeof task?.is_recurring === "boolean" ? task.is_recurring : null,
    string: typeof due?.string === "string" ? due.string
      : typeof task?.due_string === "string" ? task.due_string : null,
    date: typeof due?.date === "string" ? due.date
      : typeof task?.due_date === "string" ? task.due_date : null,
    datetime: typeof due?.datetime === "string" ? due.datetime
      : typeof task?.due_datetime === "string" ? task.due_datetime : null,
    timezone: typeof due?.timezone === "string" ? due.timezone
      : typeof task?.due_timezone === "string" ? task.due_timezone : null,
    shape: due ? "nested_due" : "rest_v1_flat_due",
    flatDueFieldPresence: Object.fromEntries(flatDueFields.map(key => [key, Boolean(task && Object.hasOwn(task, key))])),
    nestedDueIsNull: task?.due === null,
  };
}

function statusOf(error) {
  const status = Number(error?.status);
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
}

function isExpectedAnnualDue(task) {
  return task?.due?.is_recurring === true && task.due.date === EXPECTED_DATE
    && typeof task.due.string === "string" && task.due.string.length > 0;
}

async function writeAnnualRule(todoist, task, dueString) {
  let write = null;
  let writeError = null;
  try {
    const response = await todoist.upsertTask({
      content: task.content,
      description: task.description || "",
      project_id: task.project_id,
      due: { date: EXPECTED_DATE, string: dueString, is_recurring: true },
    }, task.id);
    write = dueSummary(response);
  } catch (error) {
    writeError = { status: statusOf(error), name: error?.name || "Error" };
  }
  let readback = null;
  let readbackError = null;
  try {
    readback = await todoist.getTask(task.id);
  } catch (error) {
    readbackError = { status: statusOf(error), name: error?.name || "Error" };
  }
  return {
    requestedDueString: dueString,
    writeResponse: write,
    writeError,
    freshReadback: dueSummary(readback),
    readbackError,
    accepted: isExpectedAnnualDue(readback),
  };
}

/**
 * Exercise the repository's real Todoist REST writer against one exact,
 * disposable task outside all configured sync projects. The normal deleteTask
 * method intentionally refuses non-sync projects, so cleanup uses the same
 * private REST request primitive only after revalidating the unique probe
 * marker and exact project/task identity.
 */
export async function runTodoistRecurrenceAdapterProbe({ todoist, taskIds, profile = "antonio" }) {
  if (!PROFILE_NAMES.includes(profile)) throw new Error("Probe profile must be antonio");
  if (!Array.isArray(taskIds) || taskIds.length !== PROBE_CASES.length
    || taskIds.some(id => typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id))
    || new Set(taskIds).size !== taskIds.length)
    throw new Error(`Probe requires ${PROBE_CASES.length} distinct exact Todoist task IDs`);
  const syncProjectIds = new Set(Object.values(profiles).map(config => config.todoistProjectId));
  const attempts = [];
  const failures = [];
  const cleanups = [];

  for (let index = 0; index < taskIds.length; index += 1) {
    const taskId = taskIds[index];
    let task;
    const cleanup = { attempted: false, verified: false };
    try {
      task = await todoist.getTask(taskId);
      if (task.id !== taskId || !task.content?.startsWith(TASK_MARKER)
        || !task.project_id || syncProjectIds.has(task.project_id)
        || task.due?.is_recurring || task.is_completed || task.is_deleted
        || (task.due?.date !== EXPECTED_DATE && task.due?.datetime?.slice(0, 10) !== EXPECTED_DATE)) {
        throw new Error("Exact probe task failed marker, non-sync project, active one-off, or due-date validation");
      }

      const attempt = await writeAnnualRule(todoist, task, PROBE_CASES[index].requestedDueString);
      attempts.push(attempt);
      if (!attempt.accepted) failures.push(`annual_rule_not_verified:${PROBE_CASES[index].requestedDueString}`);
    } catch (error) {
      failures.push(error?.message || "probe_failed");
    } finally {
      if (task?.id === taskId) {
        cleanup.attempted = true;
        try {
          const current = await todoist.getTask(taskId);
          if (current.id !== taskId || current.content !== task.content || current.project_id !== task.project_id
            || !current.content?.startsWith(TASK_MARKER) || syncProjectIds.has(current.project_id)) {
            throw new Error("Probe task identity changed before cleanup");
          }
          if (typeof todoist.request !== "function") throw new Error("Exact probe cleanup REST method unavailable");
          await todoist.request(`/tasks/${encodeURIComponent(taskId)}`, { method: "DELETE" });
          try {
            const remaining = await todoist.getTask(taskId);
            if (remaining.id === taskId) throw new Error("Probe task still exists after cleanup");
          } catch (error) {
            if (statusOf(error) !== 404 && statusOf(error) !== 410) throw error;
          }
          cleanup.verified = true;
        } catch (error) {
          failures.push(`probe_cleanup_failed:${statusOf(error) || error?.name || "Error"}`);
        }
      }
      cleanups.push(cleanup);
    }
  }

  return {
    status: failures.length === 0 && attempts.length === PROBE_CASES.length
      && cleanups.length === PROBE_CASES.length && cleanups.every(item => item.verified) ? "passed" : "failed",
    profile,
    attempts,
    cleanups,
    cleanupVerified: cleanups.length === PROBE_CASES.length && cleanups.every(item => item.verified),
    failures,
  };
}

async function main() {
  const taskIds = (process.env.TODOIST_ADAPTER_PROBE_TASK_IDS || "").split(",").map(id => id.trim()).filter(Boolean);
  const profile = process.env.E2E_PROFILE || "antonio";
  const resultFile = process.env.TODOIST_ADAPTER_PROBE_RESULT_FILE || "todoist-adapter-probe-result.json";
  const { todoist } = await defaultProviderClientFactory(profile);
  const result = await runTodoistRecurrenceAdapterProbe({ todoist, taskIds, profile });
  await writeFile(resultFile, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
  console.log(JSON.stringify({
    service: "todoist-recurrence-adapter-probe",
    status: result.status,
    attempts: result.attempts,
    cleanups: result.cleanups,
    cleanupVerified: result.cleanupVerified,
    failures: result.failures,
  }));
  if (result.status !== "passed") process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(JSON.stringify({ service: "todoist-recurrence-adapter-probe", status: "failed",
      error: statusOf(error) ? `provider_http_status_${statusOf(error)}` : error?.name || "Error" }));
    process.exitCode = 1;
  });
}
