#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { operatorTests } from "./ci-test-suites.mjs";

const suite = process.argv[2];
const listOnly = process.argv.includes("--list");
const changedFiles = process.argv.slice(3).filter((arg) => arg !== "--list");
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
  const core = allTests.filter((path) => !operatorTests.has(path.slice(path.lastIndexOf("/test/") + 1)));
  const changedTests = new Set(changedFiles.filter((path) => path.startsWith("test/") && path.endsWith(".test.mjs")));
  const changedScripts = changedFiles.filter((path) => path.startsWith("scripts/"));
  // Script dependencies can be indirect, dynamic, or flow through compiled
  // modules. Run every core test for script changes rather than infer a partial
  // dependency graph from textual imports.
  if (changedScripts.length) tests = core;
  else tests = core.filter((path) => changedTests.has(path.slice(path.indexOf("test/"))));
  // A script with no direct regression test has uncertain dependencies; run
  // the entire core suite rather than silently skipping coverage.
  if (tests.length === 0) tests = core;
} else {
  tests = allTests.filter((path) => suite === "all" || operatorTests.has(path.slice(path.lastIndexOf("/test/") + 1)) === (suite === "operator"));
}

if (listOnly) {
  for (const path of tests) console.log(path);
  process.exit(0);
}

const result = spawnSync(process.execPath, ["--import", "./test/setup-env.mjs", "--test", ...tests], { stdio: "inherit" });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
