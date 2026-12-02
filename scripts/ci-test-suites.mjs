// Keep suite membership in one place so CI selection and execution agree.
export const operatorTests = new Set([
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
