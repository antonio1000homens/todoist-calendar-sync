import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { defaultProviderClientFactory } from "../dist/mutation-budget.js";
import { profiles } from "../dist/config.js";

const PROFILE_NAMES = ["antonio"];
const TASK_MARKER = "Codex #510 Todoist REST adapter probe ";
const TARGET_DUE = "every year starting 15 Mar 2027";
const PREVIOUS_DUE = "every 15 Mar starting 15 Mar 2027";
const EXPECTED_DATE = "2027-03-15";

function dueSummary(task) {
  const due = task?.due;
  return due ? {
    isRecurring: Boolean(due.is_recurring),
    string: typeof due.string === "string" ? due.string : null,
    date: typeof due.date === "string" ? due.date : null,
    datetime: typeof due.datetime === "string" ? due.datetime : null,
  } : null;
}

function statusOf(error) {
  const status = Number(error?.status);
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
}

function isExpectedAnnualDue(task) {
  return task?.due?.is_recurring === true && task.due.date === EXPECTED_DATE
    && typeof task.due.string === "string" && task.due.string.length > 0;
}

async function writeAnnualRule(todoist, task, dueString, expectedAccepted) {
  let write = null;
  let writeError = null;
  try {
    const response = await todoist.upsertTask({
      content: task.content,
      description: task.description || "",
      project_id: task.project_id,
      due: { string: dueString, is_recurring: true },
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
    expectedAccepted,
  };
}

/**
 * Exercise the repository's real Todoist REST writer against one exact,
 * disposable task outside all configured sync projects. The normal deleteTask
 * method intentionally refuses non-sync projects, so cleanup uses the same
 * private REST request primitive only after revalidating the unique probe
 * marker and exact project/task identity.
 */
export async function runTodoistRecurrenceAdapterProbe({ todoist, taskId, profile = "antonio" }) {
  if (!PROFILE_NAMES.includes(profile)) throw new Error("Probe profile must be antonio");
  if (typeof taskId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(taskId))
    throw new Error("Probe requires one exact Todoist task ID");
  const syncProjectIds = new Set(Object.values(profiles).map(config => config.todoistProjectId));
  let task;
  let cleanup = { attempted: false, verified: false };
  const attempts = [];
  const failures = [];

  try {
    task = await todoist.getTask(taskId);
    if (task.id !== taskId || !task.content?.startsWith(TASK_MARKER)
      || !task.project_id || syncProjectIds.has(task.project_id)
      || task.due?.is_recurring || task.is_completed || task.is_deleted
      || (task.due?.date !== EXPECTED_DATE && task.due?.datetime?.slice(0, 10) !== EXPECTED_DATE)) {
      throw new Error("Exact probe task failed marker, non-sync project, active one-off, or due-date validation");
    }

    for (const [dueString, expectedAccepted] of [[TARGET_DUE, true], [PREVIOUS_DUE, false], [TARGET_DUE, true]]) {
      const attempt = await writeAnnualRule(todoist, task, dueString, expectedAccepted);
      attempts.push(attempt);
      if (attempt.accepted !== expectedAccepted) failures.push(`annual_rule_readback_unexpected:${dueString}`);
    }
  } catch (error) {
    failures.push(error?.message || "probe_failed");
  } finally {
    if (task?.id === taskId) {
      cleanup = { attempted: true, verified: false };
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
  }

  return {
    status: failures.length === 0 && attempts.length === 3 && cleanup.verified ? "passed" : "failed",
    profile,
    attempts,
    cleanup,
    failures,
  };
}

async function main() {
  const taskId = process.env.TODOIST_ADAPTER_PROBE_TASK_ID;
  const profile = process.env.E2E_PROFILE || "antonio";
  const resultFile = process.env.TODOIST_ADAPTER_PROBE_RESULT_FILE || "todoist-adapter-probe-result.json";
  const { todoist } = await defaultProviderClientFactory(profile);
  const result = await runTodoistRecurrenceAdapterProbe({ todoist, taskId, profile });
  await writeFile(resultFile, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
  console.log(JSON.stringify({
    service: "todoist-recurrence-adapter-probe",
    status: result.status,
    attempts: result.attempts,
    cleanup: result.cleanup,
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
