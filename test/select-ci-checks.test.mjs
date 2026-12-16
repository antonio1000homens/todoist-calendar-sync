import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { partitionTestFiles } from "../scripts/ci-test-suites.mjs";

function select(...files) {
  const output = execFileSync(process.execPath, ["scripts/select-ci-checks.mjs", ...files], { encoding: "utf8" });
  return Object.fromEntries(output.trim().split("\n").map((line) => {
    const [key, value] = line.split("=");
    return [key, value === "true"];
  }));
}

function listRelated(...files) {
  return execFileSync(process.execPath, ["scripts/run-tests.mjs", "related", "--list", ...files], { encoding: "utf8" })
    .trim().split("\n").filter(Boolean).map((path) => path.slice(path.indexOf("test/")));
}

test("documentation changes keep stable CI green without running builds", () => {
  assert.deepEqual(select("README.md", "docs/runbook.md"), {
    full: false, unit: false, operator: false, worker: false, sam: false, public: true, e2eSyntax: false,
  });
});

test("test-only changes select unit tests while source and workflow changes select the full suite", () => {
  assert.equal(select("test/sync.test.mjs").unit, true);
  assert.equal(select("test/sync.test.mjs").full, false);
  assert.equal(select("test/fixtures/provider.json").full, true);
  assert.equal(select("src/sync.ts").full, true);
  assert.equal(select(".github/workflows/ci.yml").full, true);
});

test("Worker and infrastructure changes select their relevant checks", () => {
  assert.equal(select("cloudflare/calendar-sync/worker.ts").worker, true);
  assert.equal(select("template.yaml").sam, true);
});

test("all script changes select core and operator suites", () => {
  const ordinary = select("scripts/production-e2e-assertions.mjs");
  assert.equal(ordinary.full, false);
  assert.equal(ordinary.unit, true);
  assert.equal(ordinary.operator, true);
  const operator = select("scripts/phase-b-sandbox-capture.mjs");
  assert.equal(operator.operator, true);
});

test("operator test files and mixed core/operator changes retain both suites", () => {
  const operatorFiles = execFileSync(process.execPath, ["scripts/run-tests.mjs", "operator", "--list"], { encoding: "utf8" })
    .trim().split("\n").map((path) => path.slice(path.indexOf("test/")));
  assert.equal(operatorFiles.length, 11);
  for (const path of operatorFiles) assert.equal(select(path).operator, true, `${path} must select operator checks`);
  const mixed = select("test/sync.test.mjs", "test/erasure-lambda-inventory.test.mjs");
  assert.equal(mixed.unit, true);
  assert.equal(mixed.operator, true);
});

test("unknown and deleted paths select the broader suite", () => {
  const unknown = select("scripts/a-new-unknown-tool.mjs");
  assert.equal(unknown.unit, true);
  assert.equal(unknown.full, false);
  const unknownConfig = select("new-root-config.json");
  assert.equal(unknownConfig.full, true);
  assert.equal(unknownConfig.operator, true);
  assert.equal(unknownConfig.sam, true);
  assert.equal(select("test/helpers/source-files.mjs").full, true);
  assert.equal(select("test/deleted-regression.test.mjs").unit, true);
  assert.equal(select().operator, true);
});

test("toolchain and build configuration changes select every check", () => {
  for (const path of [".npmrc", ".nvmrc", ".node-version", "tsconfig.build.json", "tsconfig.json", "package.json", "package-lock.json"]) {
    assert.deepEqual(select(path), {
      full: true, unit: true, operator: true, worker: true, sam: true, public: true, e2eSyntax: true,
    }, `${path} must select every affected suite and build check`);
  }
});

test("application, shared setup, template and helper inputs select operator coverage", () => {
  for (const path of ["src/providers/todoist-calendar-phase-b.ts", "scripts/phase-b-sandbox-capture.mjs", "test/setup-env.mjs", "test/helpers/shared.mjs", "test/support/factory.mjs", "template.yaml", "infrastructure/template.yaml"]) {
    assert.equal(select(path).operator, true, `${path} must select operator tests`);
  }
});

test("runner selects actual core files for direct and transitive script dependencies, even in mixed diffs", () => {
  const indirect = listRelated("scripts/erasure-mappings.mjs");
  assert.ok(indirect.includes("test/erasure-protocol.test.mjs"));
  assert.ok(indirect.includes("test/item-purge-policy.test.mjs"));
  const mixed = listRelated("scripts/erasure-mappings.mjs", "test/sync.test.mjs", "scripts/unmapped-tool.mjs");
  assert.ok(mixed.includes("test/item-purge-policy.test.mjs"));
  assert.ok(mixed.includes("test/sync.test.mjs"));
  assert.ok(mixed.includes("test/erasure-protocol.test.mjs"));
});

test("runner falls back for unknown scripts and deleted or renamed tests", () => {
  assert.ok(listRelated("scripts/unmapped-tool.mjs", "test/sync.test.mjs").length > 100);
  assert.ok(listRelated("test/old-name.test.mjs").length > 100);
  const renamed = listRelated("test/old-name.test.mjs", "test/sync.test.mjs");
  assert.ok(renamed.includes("test/sync.test.mjs"));
  assert.equal(renamed.length, 1);
});

test("core and operator execution partitions cover each discovered test exactly once", () => {
  const discovered = readdirSync("test")
    .filter(file => file.endsWith(".test.mjs"))
    .map(file => resolve("test", file));
  const { core, operator, all } = partitionTestFiles(discovered);
  assert.equal(new Set([...core, ...operator]).size, all.length);
  assert.deepEqual([...core, ...operator].sort(), all);
});
