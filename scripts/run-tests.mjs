#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

const suite = process.argv[2];
const listOnly = process.argv.includes("--list");
const changedFiles = process.argv.slice(3).filter((arg) => arg !== "--list");
const operatorTests = new Set([
  "phase-b-sandbox-capture.test.mjs",
  "legacy-hmac-retirement-readiness.test.mjs",
  "legacy-cutover-policy.test.mjs",
  "erasure-lambda-retirement-plan.test.mjs",
  "erasure-lambda-inventory.test.mjs",
  "erasure-lambda-code-audit.test.mjs",
  "erasure-lambda-config-audit.test.mjs",
  "erasure-lambda-invocation-metrics.test.mjs",
  "erasure-lambda-invoker-simulation.test.mjs",
  "erasure-cross-profile-live-audit.test.mjs",
  "erasure-lambda-codedeploy-audit.test.mjs",
]);

if (!["core", "operator", "all", "related"].includes(suite)) {
  console.error("Usage: node scripts/run-tests.mjs <core|operator|all|related> [changed paths...]");
  process.exit(2);
}

const allTests = readdirSync("test")
  .filter((file) => file.endsWith(".test.mjs"))
  .sort()
  .map((file) => resolve("test", file));

let tests;
if (suite === "related") {
  const core = allTests.filter((path) => !operatorTests.has(path.split("/").at(-1)));
  const changedTests = new Set(changedFiles.filter((path) => path.startsWith("test/") && path.endsWith(".test.mjs")));
  const changedScripts = changedFiles.filter((path) => path.startsWith("scripts/"));
  for (const testPath of core) {
    const source = readFileSync(testPath, "utf8");
    for (const scriptPath of changedScripts) {
      if (source.includes(`../${scriptPath}`) || source.includes(`/${scriptPath}`)) changedTests.add(testPath.slice(testPath.indexOf("test/")));
    }
  }
  tests = core.filter((path) => changedTests.has(path.slice(path.indexOf("test/"))));
  // A script with no direct regression test has uncertain dependencies; run
  // the entire core suite rather than silently skipping coverage.
  if (tests.length === 0) tests = core;
} else {
  tests = allTests.filter((path) => suite === "all" || operatorTests.has(path.split("/").at(-1)) === (suite === "operator"));
}

if (listOnly) {
  for (const path of tests) console.log(path);
  process.exit(0);
}

const result = spawnSync(process.execPath, ["--import", "./test/setup-env.mjs", "--test", ...tests], { stdio: "inherit" });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
