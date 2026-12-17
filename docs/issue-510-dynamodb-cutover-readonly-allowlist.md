# Issue #510 DynamoDB cutover: read-only allowlist and dependency audit

Status: **inventory only; no state is approved for deletion yet**

Audit date: 2026-12-17
Production table: `todoist-calendar-sync-state-production` (`eu-west-2`, account `243857182133`)

This document records candidate key families and runtime dependencies before the controlled cutover. It is not a deletion manifest: exact production keys/counts still need a complete sanitized inventory, BAU must resolve live cases, and the active code still reads or writes several candidate families.

## Read-only evidence collected

- CloudFormation `DescribeStackResource` resolved logical resource `SyncState` to `todoist-calendar-sync-state-production`; type `AWS::DynamoDB::Table`.
- DynamoDB `DescribeTable`: `ACTIVE`, estimated 10,315 items / 4,317,063 bytes, primary key `(pk, sk)`, GSI `ProfileLookupIndex`.
- `DescribeTimeToLive`: TTL enabled on `expiresAt`.
- A bounded read-only scan page requested only `pk`, `sk`, and `profile` for 500 rows. It returned 500 rows and consumed 43 read capacity units. This is explicitly partial and was not continued, to avoid an uncontrolled scan against the production table. No record values or provider identifiers were retained.
- A new read-only inventory runner, `scripts/production-legacy-state-inventory.mjs`, now scans in 25-row pages, paces itself to a 2-RCU/s budget, and emits only profile/family/status aggregates. `.github/workflows/production-state-inventory.yml` exposes it as a separate protected manual workflow, not an E2E or reconciliation run. The workflow has not yet been run; it will provide a complete eventual-consistency inventory once merged and dispatched.
- No DynamoDB write API was called. No deletion, reconciliation, E2E dispatch, or DLQ operation occurred during this inventory.

The table item estimate is approximate and must not be treated as an exact family count. The 500-row page does not prove absence or provide full-profile counts.

## Candidate allowlist for a future controlled cutover

`profile` means exactly one of `antonio`, `home`, or `work`; each profile remains an independent scope. These are key *patterns*, not currently enumerated keys.

| Family | Candidate key pattern | Current runtime dependency / disposition |
| --- | --- | --- |
| Task mapping | `TASK#<profile>#<taskId>` / `MAP` | `StateRepository` reads/writes these in ordinary sync and reconciliation. Remove only after provider-native resolution is the sole common path and all write/retirement paths are removed. |
| Event mapping | `EVENT#<profile>#<eventId>` / `MAP` | Same active dependency as task mapping; paired mapping row. |
| Task owner | `TASKOWNER#<taskId>` / `MAP` | Read by cross-profile/ownership and guarded cleanup paths. Remove only with those paths and their safeguards redesigned and verified. |
| Recurrence link/owner | `RECURRENCE#<profile>#<seriesId>` / `STATE` | Active reads/writes in `repository.ts` and recurrence/reconciliation paths; contains series identity/owner state. Not deletable while runtime code depends on it. |
| Canonical identity | `CANONICAL#<profile>#todoist#<taskId>` or `CANONICAL#<profile>#calendar#<eventId>` / `STATE` | Active identity/ownership guards in repository/review paths. Must be removed or proven non-authoritative before the state family can be considered obsolete. |
| Reconciliation baseline | `BASELINE#<profile>#TASK#<taskId>` / `RECONCILE` | Active read/write in `reconciliation.ts` and `repository.ts`; used for edit/conflict safeguards. Do not delete while this dependency remains. |
| Conflict/review state | `CONFLICT_STATE#<profile>#<hash>` / `STATE`; `REVIEW_CASE#<caseId>` / `STATE`; `REVIEW_CONFLICT#<profile>#<hash>` / `INCIDENT#<caseId>`; `DELETION_REVIEW#<profile>#<side>#<providerId>` / `CASE#<caseId>` | Active `ReviewStore`, reconciliation diagnostics, and manual-intervention code. Only closed/resolved/verified-obsolete rows could be candidates after runtime review dependencies are removed. Open actionable cases are BAU-owned and must not be bulk deleted. |

Do not widen this allowlist based only on a matching string prefix. Every candidate must be inspected by exact `(pk, sk)`, profile, status, and current provider evidence; unrelated and malformed rows remain protected.

## Explicitly protected families

These are outside the deletion allowlist until separately proved unnecessary and removed from all runtime paths:

- Operational state: `RECONCILE#<profile>`, `DELIVERY#...`, `SYNC#...`, `CALSYNC#...`, `WATCH#...`, `WATCH_CHANNEL#...`, `TODOIST_COOLDOWN#...`, `CIRCUIT#...`.
- Terminal completion retention: `COMPLETED_TASK#...`, `COMPLETED_EVENT#...`, `COMPLETED_SERIES#...` (seven-day policy and history safeguards).
- In-flight or concurrency guards: `CALENDAR_WRITE#<taskId>`, profile admission leases, and any nonterminal operation state.
- Deletion / erasure / orphan safety: `ERASURE#...`, `ERASURE_OPERATION#...`, `ERASURE_CONFIRMATION#...`, `ERASURE_POSTWRITE_CONFIRMATION#...`, `ERASURE_RECOVERY_CONFIRMATION#...`, `ORPHAN_DELETE#...`, `ORPHAN_FENCE_MANIFEST#...`, `ORPHAN_CASE_LOCK#...`, `MAPPING_RETIREMENT#<taskId>`, `FUTURE_SPLIT#TASK#<taskId>`, `ANNUAL_RECOVERY#<profile>#<taskId>`, and `ORPHAN_RETIRE#...`.
- Repair, audit, and execution journal families (`REPAIR#...`, `REPAIR_PREVIEW#...`, `AUDIT_REF#...`, `MANUAL#...`, and related operation/case records) until their individual state machines and pending work are reconciled.

The issue's desired removal of obsolete correlation/review state does not authorize a table-wide wipe, deletion of open cases, or removal of erasure/retirement concurrency safeguards.

## Runtime dependency evidence

- `src/repository.ts` implements direct exact-key reads/writes and conditional transactions for task/event mappings, task owner, recurrence links, canonical identities, baselines, mutation reservations, and retirement barriers.
- `src/reconciliation.ts` directly reads, writes, and conditionally removes the per-task `BASELINE` record.
- `src/review-store.ts` reads/writes review cases, conflict pointers, deletion review references, sync controls, and review/repair state.
- Production entry points import these stores: `worker.ts`, `handler.ts`, `reconcile.ts`, `sync.ts`, and `calendar-reconciliation.ts`. The merged/deployed implementation therefore still has runtime dependencies on the candidate families above.
- `template.yaml` injects `STATE_TABLE_NAME` into all Lambdas and grants table access to worker, reconciler, and recovery functions. The production deployment run for merge `0658ccb2bc556940f008e4b38668822e9e964835` succeeded, but that is not evidence that these record families are no longer read.

## Exit checks before any removal

1. Run the new manual inventory workflow for a complete rate-limited read-only inventory of all three configured profiles; confirm `complete: true`, pagination and consumed capacity. Its eventual scan is not a point-in-time snapshot while workers are active. Do not infer counts from `DescribeTable.ItemCount`.
2. Map every read/write callsite for each candidate family to deployed Lambda entry points; remove or redirect those paths and prove the deployed version no longer reads/writes the family.
3. Separate unresolved live conflicts, queued work, open reviews, terminal-retention records, and safety barriers. BAU resolves individual live records using current provider evidence.
4. During a coordinated worker-suspended cutover, apply only a reviewed exact-key allowlist; retain necessary delivery dedupe, pending operations, and unexpired terminal completion history.
5. Resume the single normal worker path and rely on already-completed acceptance: focused post-deployment completion run `50152806479` passed with fixture cleanup and DLQ `0 → 0`; the one all-profile two-pass run `50148870973` already passed. Do not repeat those production runs absent an evidenced failure and explicit owner direction.
