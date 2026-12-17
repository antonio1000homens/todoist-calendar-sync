# Issue #510 DynamoDB cutover: read-only allowlist and dependency audit

Status: **inventory only; no state is approved for deletion yet**

Audit date: 2026-12-17
Production table: `todoist-calendar-sync-state-production` (`eu-west-2`, account `243857182133`)

This document records candidate key families and runtime dependencies before the controlled cutover. It is not a deletion manifest: the full scan was an eventual, non-atomic traversal and exact keys still need review; some observed families remain unclassified, BAU must resolve live cases individually, and active code still reads or writes several candidate families.

## Read-only evidence collected

- CloudFormation `DescribeStackResource` resolved logical resource `SyncState` to `todoist-calendar-sync-state-production`; type `AWS::DynamoDB::Table`.
- DynamoDB `DescribeTable`: `ACTIVE`, estimated 10,315 items / 4,317,063 bytes, primary key `(pk, sk)`, GSI `ProfileLookupIndex`.
- `DescribeTimeToLive`: TTL enabled on `expiresAt`.
- An early bounded read-only page requested only `pk`, `sk`, and `profile` for 500 rows and consumed 43 read capacity units. It was partial and is superseded by the owner-run full traversal below.
- Owner evidence [#7823560070](https://github.com/antonio1000homens/todoist-calendar-sync/issues/510#issuecomment-7823560070): 113 pages, 11,230 rows, 584.5 consumed read capacity units; profile/family/status aggregates are in the comment. Workers were active and the scan was eventually consistent, so this is not an atomic snapshot. The then-current allowlist classified 4,423 rows as `OTHER`; follow-up identified `AUDIT`, `RETIREMENT`, `RETIREMENT_OPERATION`, and `RECONCILE_AUDIT` among those prefixes. The historical aggregate has not been recomputed.
- The sanitized runner, `scripts/production-legacy-state-inventory.mjs`, scans in 25-row pages, paces itself to a 2-RCU/s budget, and emits only profile/family/status aggregates. Its protected manual workflow was not dispatched; the owner used an existing AWS connection for the one-off inventory. Do not dispatch a duplicate scan.
- The early bounded scan made no writes. Later, after deployment and source verification, the owner conditionally deleted the 24 baseline rows and verified zero remained ([#7823675975](https://github.com/antonio1000homens/todoist-calendar-sync/issues/510#issuecomment-7823675975)); no other state, provider records, or IAM policy was changed.

The `DescribeTable` item estimate is approximate. The owner scan provides full profile/family aggregates for that traversal, but not exact candidate keys, an atomic snapshot, or proof that unclassified families are obsolete.

## Candidate allowlist for a future controlled cutover

`profile` means exactly one of `antonio`, `home`, or `work`; each profile remains an independent scope. These are key *patterns*, not currently enumerated keys.

| Family | Candidate key pattern | Current runtime dependency / disposition |
| --- | --- | --- |
| Task mapping | `TASK#<profile>#<taskId>` / `MAP` | Current source audit finds no ordinary production sync/reconciliation lookup or write for real provider clients; exact-key repository cleanup/retirement and specialized recovery consumers remain. Remove only after every remaining consumer is removed or explicitly retained as minimal operational state. |
| Event mapping | `EVENT#<profile>#<eventId>` / `MAP` | Same provider-native ordinary-path boundary as task mapping; exact-key deletion/retirement/recovery consumers remain. |
| Task owner | `TASKOWNER#<taskId>` / `MAP` | Read by cross-profile/ownership and guarded cleanup paths. Remove only after these paths and their safeguards are redesigned and verified. |
| Recurrence link/owner | `RECURRENCE#<profile>#<seriesId>` / `STATE` | Provider correlation is series-based in comments/shared properties, but repository retirement/recovery and specialized recurrence paths still consume recurrence rows. Not deletable while these runtime dependencies remain. |
| Canonical identity | `CANONICAL#<profile>#todoist#<taskId>` or `CANONICAL#<profile>#calendar#<eventId>` / `STATE` | Active identity/ownership guards in repository/review paths. Must be removed or proven non-authoritative before the state family can be considered obsolete. |
| Reconciliation baseline | `BASELINE#<profile>#TASK#<taskId>` / `RECONCILE` | PR #785 removed the unused DynamoDB baseline store and all source runtime baseline reads/conditions/deletes. Baselines for ordinary reconciliation are held in provider-native Todoist mapping comments. The owner found 24 rows and conditionally removed all 24 after deployment; a subsequent read-only scan found zero matching rows ([#7823675975](https://github.com/antonio1000homens/todoist-calendar-sync/issues/510#issuecomment-7823675975)). Do not reintroduce a DDB baseline consumer. |
| Conflict/review state | `CONFLICT_STATE#<profile>#<hash>` / `STATE`; `REVIEW_CASE#<caseId>` / `STATE`; `REVIEW_CONFLICT#<profile>#<hash>` / `INCIDENT#<caseId>`; `DELETION_REVIEW#<profile>#<side>#<providerId>` / `CASE#<caseId>` | Active `ReviewStore`, reconciliation diagnostics, and manual-intervention code. Only closed/resolved/verified-obsolete rows could be candidates after runtime review dependencies are removed. Open actionable cases are BAU-owned and must not be bulk deleted. |

Do not widen this allowlist based only on a matching string prefix. Every candidate must be inspected by exact `(pk, sk)`, profile, status, and current provider evidence; unrelated and malformed rows remain protected.

## Explicitly protected families

These are outside the deletion allowlist until separately proved unnecessary and removed from all runtime paths:

- Operational state: `RECONCILE#<profile>`, `DELIVERY#...`, `SYNC#...`, `CALSYNC#...`, `WATCH#...`, `WATCH_CHANNEL#...`, `TODOIST_COOLDOWN#...`, `CIRCUIT#...`.
- Terminal completion retention: `COMPLETED_TASK#...`, `COMPLETED_EVENT#...`, `COMPLETED_SERIES#...` (seven-day policy and history safeguards).
- In-flight or concurrency guards: `CALENDAR_WRITE#<taskId>`, profile admission leases, and any nonterminal operation state.
- Deletion / erasure / orphan safety: `ERASURE#...`, `ERASURE_OPERATION#...`, `ERASURE_CONFIRMATION#...`, `ERASURE_POSTWRITE_CONFIRMATION#...`, `ERASURE_RECOVERY_CONFIRMATION#...`, `ORPHAN_DELETE#...`, `ORPHAN_FENCE_MANIFEST#...`, `ORPHAN_CASE_LOCK#...`, `MAPPING_RETIREMENT#<taskId>`, `FUTURE_SPLIT#TASK#<taskId>`, `ANNUAL_RECOVERY#<profile>#<taskId>`, and `ORPHAN_RETIRE#...`.
- Repair, audit, and execution journal families (`REPAIR#...`, `REPAIR_PREVIEW#...`, `AUDIT#...`, `AUDIT_REF#...`, `MANUAL#...`, `RETIREMENT#...`, `RETIREMENT_OPERATION#...`, `RECONCILE_AUDIT#...`, and related operation/case records) until their individual state machines and pending work are reconciled.

The issue's desired removal of obsolete correlation/review state does not authorize a table-wide wipe, deletion of open cases, or removal of erasure/retirement concurrency safeguards.

## Additional prefixes observed in the owner inventory

The complete eventual scan recorded in [owner comment #7823560070](https://github.com/antonio1000homens/todoist-calendar-sync/issues/510#issuecomment-7823560070)
reported 4,423 rows in `OTHER` under the then-current inventory allowlist. The
owner's follow-up [#7823675975](https://github.com/antonio1000homens/todoist-calendar-sync/issues/510#issuecomment-7823675975)
identified `AUDIT#`, `RETIREMENT#`, `RETIREMENT_OPERATION#`, and
`RECONCILE_AUDIT#` as prefixes observed in that group. The inventory runner now
counts these families separately on a future authorized run; the historic
11,230-row aggregate has not been recomputed, and no scan is dispatched by this
change.

`AUDIT#` has current source producers and consumers, including significant
conflict review and audit-reference cleanup, so it is not an obsolete family.
A source search at the current base found no exact-prefix producer or consumer
for `RETIREMENT#`, `RETIREMENT_OPERATION#`, or `RECONCILE_AUDIT#`. That source
absence is not proof that deployed or older code has no dependency. Preserve
these records pending schema, deployment-history, retention, and runtime
dependency review. Recognition by the inventory allowlist is classification
only; it does not make a family eligible for cleanup.

## Runtime dependency evidence

- `src/repository.ts` implements direct exact-key reads/writes and conditional transactions for task/event mappings, task owner, recurrence links, canonical identities, mutation reservations, and retirement barriers. These remain active consumers and require path-by-path review.
- PR #785 removes the unused `DynamoReconciliationStore` and all source runtime `BASELINE#.../RECONCILE` reads/conditions/deletes. `src/reconciliation.ts` stores the minimal comparison baseline in the provider-native Todoist project mapping comment; historic DynamoDB rows remain for inventory/cutover.
- `src/review-store.ts` reads/writes review cases, conflict pointers, deletion review references, sync controls, and review/repair state.
- Production entry points import operational/recovery stores: `worker.ts`, `handler.ts`, `reconcile.ts`, `sync.ts`, and `calendar-reconciliation.ts`. Ordinary mapping resolution uses provider comments/shared properties, but cleanup/retirement/recovery still consumes some mapping, recurrence, canonical, review and safety families. The baseline family is no longer a source runtime dependency.
- `template.yaml` injects `STATE_TABLE_NAME` into all Lambdas and grants table access to worker, reconciler, and recovery functions. The production deployment run for merge `0658ccb2bc556940f008e4b38668822e9e964835` succeeded, but that is not evidence that these record families are no longer read.

## Exit checks before any removal

1. Run the new manual inventory workflow for a complete rate-limited read-only inventory of all three configured profiles; confirm `complete: true`, pagination and consumed capacity. Its eventual scan is not a point-in-time snapshot while workers are active. Do not infer counts from `DescribeTable.ItemCount`.
2. Map every read/write callsite for each candidate family to deployed Lambda entry points; remove or redirect those paths and prove the deployed version no longer reads/writes the family.
3. Separate unresolved live conflicts, queued work, open reviews, terminal-retention records, and safety barriers. BAU resolves individual live records using current provider evidence.
4. During a coordinated worker-suspended cutover, apply only a reviewed exact-key allowlist; retain necessary delivery dedupe, pending operations, and unexpired terminal completion history.
5. Resume the single normal worker path and rely on already-completed acceptance: focused post-deployment completion run `50152806479` passed with fixture cleanup and DLQ `0 → 0`; the one all-profile two-pass run `50148870973` already passed. Do not repeat those production runs absent an evidenced failure and explicit owner direction.
