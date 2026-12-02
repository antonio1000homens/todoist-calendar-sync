import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";

function select(...files) {
  const output = execFileSync(process.execPath, ["scripts/select-ci-checks.mjs", ...files], { encoding: "utf8" });
  return Object.fromEntries(output.trim().split("\n").map((line) => {
    const [key, value] = line.split("=");
    return [key, value === "true"];
  }));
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

test("standalone script changes fail safe to core tests, and operator scripts select audit tests", () => {
  const ordinary = select("scripts/production-e2e-assertions.mjs");
  assert.equal(ordinary.full, false);
  assert.equal(ordinary.unit, true);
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
