#!/usr/bin/env node

const files = process.argv.slice(2);
const result = { full: false, unit: false, operator: false, worker: false, sam: false, public: false, e2eSyntax: false };

// These tests exercise retained audit tooling and deliberate sandbox/operator
// workflows. Keep them available in the full suite, but don't run them for
// routine application changes.
const operatorTests = new Set([
  "test/phase-b-sandbox-capture.test.mjs",
  "test/legacy-hmac-retirement-readiness.test.mjs",
  "test/legacy-cutover-policy.test.mjs",
  "test/erasure-lambda-retirement-plan.test.mjs",
  "test/erasure-lambda-inventory.test.mjs",
  "test/erasure-lambda-code-audit.test.mjs",
  "test/erasure-lambda-config-audit.test.mjs",
  "test/erasure-lambda-invocation-metrics.test.mjs",
  "test/erasure-lambda-invoker-simulation.test.mjs",
  "test/erasure-cross-profile-live-audit.test.mjs",
  "test/erasure-lambda-codedeploy-audit.test.mjs",
]);

const operatorScripts = new Set([
  "scripts/phase-b-sandbox-capture.mjs",
  "scripts/audit-legacy-hmac-retirement.mjs",
  "scripts/legacy-cutover-policy.mjs",
  "scripts/legacy-erasure-cutover-audit.mjs",
  "scripts/plan-erasure-lambda-versions.mjs",
  "scripts/audit-erasure-lambda-invocation-metrics.mjs",
  "scripts/audit-erasure-lambda-identity-invokers.mjs",
  "scripts/audit-erasure-lambda-invokers.mjs",
  "scripts/audit-erasure-cross-profile-live.mjs",
  "scripts/simulate-erasure-lambda-invokers.mjs",
  "scripts/audit-erasure-lambda-codedeploy.mjs",
  "scripts/audit-erasure-lambda-code.mjs",
  "scripts/audit-erasure-lambda-config.mjs",
]);

for (const file of files) {
  const testFile = /^test\/.*\.test\.mjs$/.test(file);
  if (/^(src\/|package\.json$|package-lock\.json$|tsconfig\.json$|test\/setup-env\.mjs$|test\/helpers\/|test\/support\/|scripts\/(select-ci-checks\.mjs|run-tests\.mjs|verify-ci-reuse\.cjs)$|\.github\/workflows\/)/.test(file)) result.full = true;
  if (/^(package\.json$|package-lock\.json$|\.github\/workflows\/)/.test(file)) result.operator = true;
  if (/^scripts\/(select-ci-checks\.mjs|run-tests\.mjs|verify-ci-reuse\.cjs)$/.test(file)) result.operator = true;
  if (testFile) {
    if (operatorTests.has(file)) result.operator = true;
    else result.unit = true;
  } else if (/^test\//.test(file)) result.full = true;
  if (/^scripts\/(?!select-ci-checks\.mjs$|run-tests\.mjs$|verify-ci-reuse\.cjs$)/.test(file)) {
    if (operatorScripts.has(file)) result.operator = true;
    else result.unit = true;
  }
  if (/^cloudflare\/calendar-sync\//.test(file)) result.worker = true;
  if (/^(template\.yaml$|samconfig\.toml$|infrastructure\/|deploy\.sh$|src\/|package(-lock)?\.json$)/.test(file)) result.sam = true;
  if (/^(src\/|scripts\/|README\.md$|\.github\/)/.test(file)) result.public = true;
  if (/^scripts\/production-e2e\.mjs$/.test(file)) result.e2eSyntax = true;
}

const knownPath = /^(README\.md$|docs\/|src\/|scripts\/|test\/|\.github\/|cloudflare\/calendar-sync\/|package\.json$|package-lock\.json$|tsconfig[^/]*\.json$|template\.yaml$|samconfig\.toml$|infrastructure\/|deploy\.sh$|\.npmrc$|\.nvmrc$|\.node-version$)/;
if (files.some((file) => !knownPath.test(file))) {
  Object.assign(result, { full: true, unit: true, operator: true, worker: true, sam: true, public: true, e2eSyntax: true });
}

if (result.full) result.unit = true;
// No diff means the comparison base was unavailable. Run everything to fail safe.
if (files.length === 0) Object.assign(result, { full: true, unit: true, operator: true, worker: true, sam: true, public: true, e2eSyntax: true });
for (const [key, value] of Object.entries(result)) console.log(`${key}=${value}`);
