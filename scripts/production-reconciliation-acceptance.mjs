import { writeFile } from "node:fs/promises";
import { StateRepository } from "../dist/repository.js";
import { requestReconciliation } from "../dist/queue.js";
import { runReconciliationAcceptance } from "./reconciliation-acceptance-runner.mjs";
import { sanitizedAcceptanceFailure } from "./reconciliation-acceptance-failure.mjs";

const scope = process.env.RECONCILIATION_PROFILES || "all";
if (!["all", "home", "work"].includes(scope)) throw new Error("reconciliation profile scope must be all, home, or work");
const profiles = scope === "home" ? ["home"] : scope === "work" ? ["work"] : ["antonio", "home", "work"];
const pollIntervalMs = 15_000;
const timeoutMs = Number(process.env.RECONCILIATION_ACCEPTANCE_TIMEOUT_MS || 2 * 60 * 60 * 1000);
const resultFile = process.env.RECONCILIATION_RESULT_FILE || "reconciliation-acceptance-result.json";
const state = new StateRepository();
let failureContext = { stage: "configuration" };

async function run() {
  if (!process.env.STATE_TABLE_NAME) throw new Error("production reconciliation state table is not configured");
  if (!process.env.QUEUE_URL) throw new Error("production reconciliation FIFO queue is not configured");
  if (!Number.isFinite(timeoutMs) || timeoutMs < 60_000 || timeoutMs > 4 * 60 * 60 * 1000)
    throw new Error("reconciliation acceptance timeout must be between one minute and four hours");

  const result = await runReconciliationAcceptance({
    state: {
      getReconciliationState: profile => {
        failureContext = { stage: "state_read", profile };
        return state.getReconciliationState(profile);
      },
    },
    requestProfileReconciliation: profile => {
      failureContext = { stage: "reconciliation_request", profile };
      return requestReconciliation(state, profile, "scheduled", undefined, { requester: "scheduled" });
    },
    profiles,
    timeoutMs,
    pollIntervalMs,
    onPass: ({ profile, pass, clean }) => {
      failureContext = { stage: "pass_observer", profile };
      console.log(JSON.stringify({
        service: "todoist-calendar-sync-production-reconciliation-acceptance",
        event: clean ? "pass_verified" : "pass_failed",
        profile, pass: pass.pass, status: pass.status, unresolved: pass.unresolved, counts: pass.counts,
      }));
    },
  });
  failureContext = { stage: "result_write" };
  await writeFile(resultFile, `${JSON.stringify(result, null, 2)}\n`);
  return result;
}

try {
  const result = await run();
  console.log(JSON.stringify(result, null, 2));
  if (result.status !== "passed") process.exitCode = 1;
} catch (error) {
  const result = {
    mode: "production-reconciliation-acceptance",
    status: "failed",
    ...sanitizedAcceptanceFailure(error, failureContext),
    profiles: Object.fromEntries(profiles.map(profile => [profile, []])),
  };
  await writeFile(resultFile, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = 1;
}
