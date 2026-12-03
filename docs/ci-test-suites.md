# CI test suites

`npm test` builds TypeScript and runs the core regression suite. `npm run
test:operator` runs the retained operator and audit checks; `npm run test:all`
runs both. CI keeps its single `test` job and stable result, and runs operator
checks when their test/script inputs change. A manual `workflow_dispatch` runs
the complete set of checks. If the changed-file comparison is unavailable,
selection fails safe to all checks.

## Operator/audit classification

The following tests inspect audit tooling, deployment evidence, or operator
workflows. They remain runnable and are included in `test:all`:

| Test | Classification rationale |
| --- | --- |
| `phase-b-sandbox-capture` | Captures evidence through an explicitly operator-run sandbox workflow. |
| `legacy-hmac-retirement-readiness`, `legacy-cutover-policy` | Evaluate retirement readiness and legacy cutover policy; no evidence establishes that old records or rollback paths are gone. |
| `erasure-lambda-retirement-plan`, `erasure-lambda-inventory` | Inventory and plan operator-managed Lambda retirement. |
| `erasure-lambda-code-audit`, `erasure-lambda-config-audit`, `erasure-lambda-codedeploy-audit` | Audit deployed code, configuration, and deployment state. |
| `erasure-lambda-invocation-metrics`, `erasure-lambda-invoker-simulation`, `erasure-cross-profile-live-audit` | Inspect or simulate operator evidence and cross-profile behavior. |

The legacy HMAC and cutover tests are deliberately retained: this repository
does not establish the absence of legacy records, compatibility-reader use,
rollback dependencies, or operational reliance. The issue's other named
overlap candidates also remain in core pending assertion-level evidence that
would justify consolidation. No production data or migration tooling was
changed.

## Selection behavior

- Application source and changed test helpers run the broad core suite.
  Standalone script changes run core tests that directly reference that script;
  if no direct regression test is found, CI runs the broad core suite because
  dependencies are uncertain.
- Unrecognized changed paths select all available check categories as a safe
  fallback; known documentation changes keep CI light.
- Changes to an operator test or its audited script additionally run the
  operator suite.
- Test helpers, CI policy/workflow, package, and build configuration changes
  run the broad suite. Worker and SAM checks remain selected by their inputs.
- Deleted test paths are filtered before execution; an empty surviving test
  list falls back to the core suite.

The selector tests cover script-only, operator-only, mixed, unknown, and
empty-diff selections. Exact-tree CI reuse requires the same selected operator
step when it applies; policy and runner changes disable reuse.
