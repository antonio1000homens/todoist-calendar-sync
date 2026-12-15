import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { profiles, todoistToken } from "../dist/config.js";
import { Todoist } from "../dist/providers.js";

const variants = [
  { name: "exact", dueString: "every 15 Mar starting 15 Mar 2027" },
  { name: "simple", dueString: "every year starting 15 Mar 2027" },
];

function safeError(error) {
  const status = Number(error?.status || error?.$metadata?.httpStatusCode);
  return {
    name: typeof error?.name === "string" && /^[A-Za-z][A-Za-z0-9]{0,60}$/.test(error.name)
      ? error.name : "ProviderError",
    ...(Number.isInteger(status) ? { status } : {}),
  };
}

function dueEvidence(task) {
  return {
    recurring: Boolean(task?.due?.is_recurring),
    dueDate: task?.due?.date || null,
    dueString: task?.due?.string || null,
    recurrenceParsed: Boolean(task?.due?.is_recurring && task?.due?.string),
  };
}

async function deleteProbeTask(todoist, taskId, projectId, content) {
  if (typeof todoist.deleteTaskFromExactNonSyncProject === "function") {
    await todoist.deleteTaskFromExactNonSyncProject(taskId, projectId, content);
    return true;
  }
  // Test adapters do not have production cleanup guards; the caller's exact
  // fixture inventory and project/content match remain mandatory.
  const live = await todoist.getTask(taskId);
  if (live.id !== taskId || live.project_id !== projectId || live.content !== content)
    throw new Error("probe_cleanup_identity_mismatch");
  await todoist.deleteTask(taskId);
  return true;
}

export async function runTodoistRecurrenceDueProbe(todoist, {
  syncProjectId,
  runId = randomUUID(),
  phrases = variants,
} = {}) {
  if (!syncProjectId) throw new Error("probe_requires_configured_sync_project");
  const inventory = await todoist.listTodoistInventorySnapshot();
  const probeProjectId = inventory.projectIds.find(id => id !== syncProjectId);
  if (!probeProjectId) throw new Error("probe_requires_existing_non_sync_project");
  const results = [];

  for (const variant of phrases) {
    const content = `[temporary recurrence probe ${runId} ${variant.name}]`;
    const result = { name: variant.name, attemptedDueString: variant.dueString,
      projectIsNonSync: probeProjectId !== syncProjectId };
    let taskId;
    let createAttempted = false;
    try {
      createAttempted = true;
      const created = await todoist.upsertTask({
        content,
        description: "Disposable production-adapter annual recurrence probe; safe to delete.",
        project_id: probeProjectId,
        due: { date: "2027-03-15", is_recurring: false },
      });
      taskId = created?.id;
      if (!taskId || created.project_id !== probeProjectId || created.content !== content
        || created.due?.date !== "2027-03-15" || created.due?.is_recurring) {
        throw new Error("probe_one_off_creation_readback_mismatch");
      }
      const writeResponse = await todoist.upsertTask({
        content,
        description: "Disposable production-adapter annual recurrence probe; safe to delete.",
        project_id: probeProjectId,
        due: { date: "2027-03-15", string: variant.dueString, is_recurring: true },
      }, taskId);
      result.writeResponse = dueEvidence(writeResponse);
      const fresh = await todoist.getTask(taskId);
      if (fresh.id !== taskId || fresh.project_id !== probeProjectId || fresh.content !== content)
        throw new Error("probe_fresh_readback_identity_mismatch");
      result.freshReadback = dueEvidence(fresh);
      result.accepted = result.writeResponse.recurring && result.writeResponse.dueDate === "2027-03-15"
        && result.freshReadback.recurring && result.freshReadback.dueDate === "2027-03-15"
        && result.freshReadback.dueString === variant.dueString;
    } catch (error) {
      result.accepted = false;
      result.error = safeError(error);
    } finally {
      try {
        // If the create acknowledgement was lost, a complete active-task
        // inventory recovers the unique random marker before cleanup.
        if (!taskId && createAttempted) {
          const allTasks = await todoist.listAllTasksForErasureAudit();
          const matches = allTasks.filter(task => task.content === content && task.project_id === probeProjectId);
          if (matches.length > 1) throw new Error("probe_cleanup_marker_ambiguous");
          taskId = matches[0]?.id;
        }
        result.cleanupConfirmed = taskId
          ? await deleteProbeTask(todoist, taskId, probeProjectId, content)
          : true;
      } catch (error) {
        result.cleanupConfirmed = false;
        result.cleanupError = safeError(error);
      }
    }
    results.push(result);
  }
  return { probeProjectIsNonSync: true, results,
    passed: results.length === phrases.length && results.every(item => item.accepted && item.cleanupConfirmed) };
}

export async function main(argv = process.argv.slice(2)) {
  const profile = argv[0] || process.env.TODOIST_PROBE_PROFILE || "antonio";
  if (!Object.hasOwn(profiles, profile)) throw new Error("probe_profile_not_configured");
  const config = profiles[profile];
  const todoist = new Todoist(await todoistToken(profile));
  const result = await runTodoistRecurrenceDueProbe(todoist, { syncProjectId: config.todoistProjectId });
  console.log(JSON.stringify({ profile, ...result }));
  if (!result.passed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(JSON.stringify({ event: "todoist_recurrence_due_probe_failed", error: safeError(error) }));
    process.exitCode = 1;
  });
}
