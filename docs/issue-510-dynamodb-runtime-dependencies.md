# Issue #510 DynamoDB runtime dependency audit

This is a static source audit to guide the provider-native correlation cutover.
It does not authorize production state removal. The owner completed an
eventually consistent full traversal of 11,230 rows in 113 pages at 584.5
consumed read capacity units; workers were active, so this was not an atomic
snapshot. Profile/family aggregates and the 4,423 `OTHER` classifications are
recorded in [owner comment #7823560070](https://github.com/antonio1000homens/todoist-calendar-sync/issues/510#issuecomment-7823560070).
Later review identified `AUDIT`, `RETIREMENT`, `RETIREMENT_OPERATION`, and
`RECONCILE_AUDIT` prefixes within `OTHER`; the inventory runner now classifies
them separately, but the historic aggregate has not been recomputed. The
[read-only state allowlist](issue-510-dynamodb-cutover-readonly-allowlist.md)
and [issue #510](https://github.com/antonio1000homens/todoist-calendar-sync/issues/510)
carry the related evidence.

## Reconciliation baseline rows

Production reconciliation now reads and writes its minimal field baseline
through the Todoist project mapping comment (`Mapping.syncBaseline`). The former
`DynamoReconciliationStore` had no production callers and has been removed.
The current source tree has no runtime access to historical
`BASELINE#<profile>#TASK#<taskId>/RECONCILE` rows. Repository deletion and
retirement transactions do not read, condition on, or delete these rows. After
deployment of #785, the owner conditionally deleted the 24 observed baseline
rows and verified that none remained ([#7823675975](https://github.com/antonio1000homens/todoist-calendar-sync/issues/510#issuecomment-7823675975)):

| Source | Current use | Cutover requirement |
| --- | --- | --- |
| `src/repository.ts` | Verified deletion and standalone, orphan, occurrence, and finite-series retirement do not read, condition on, or delete baseline rows. Decisions use exact provider evidence at callers, exact mapping/history snapshots, reservation CAS, erasure barriers, cross-profile checks, and transient controls. | Keep these provider and operational guards; do not reintroduce a DynamoDB baseline dependency. |
| `src/reconciliation.ts` | Provider-verified standalone and finite-series retirement no longer reads or deletes baseline rows. The scheduled whole-table completed-history scanner was removed; retirement occurs only when normal reconciliation verifies an exact candidate. | No baseline rows remained in the owner's post-cleanup read-only verification. |

A source-wide search on 2026-12-17 found no production `Put` or `Update` for
these baseline keys. Cancelled annual recovery no longer reads or deletes its
row. The verified-deletion planner in `src/review-store.ts` also no longer
consults or deletes baseline rows; its production caller checks the exact task
and Calendar IDs across all configured profiles twice immediately before
cleanup. Those paths previously left historical rows; the owner later removed
the 24-row observed family after deployed-source verification. Historical-occurrence cleanup
relies on the caller's exact completion, occurrence, master, active successor,
and mapping-comment verification, while terminal-history cleanup relies on its
completion markers/certificate, mapping absence and TTL checks. No runtime
baseline consumer remains in the current source tree.

## Mapping and recurrence rows

Normal synchronization persists mapping correlation in Todoist project
comments and Calendar extended properties. DynamoDB mapping and recurrence
rows remain in `src/repository.ts` for recovery, verified deletion, retirement,
cross-profile exclusion, repair, and concurrency transactions. They are not
safe to remove as a family until each call path is either converted to fresh
provider correlation or retained as explicitly minimal operational state.

`syncBlocked()` delegates to `SyncControls.blockedForReconciliation()`. That
path admits the exact review identity and checks active repair controls; it
retires terminal, abandoned, or stale controls before allowing reconciliation
to continue. Treat it as transient concurrency safety. Do not remove the
checks wholesale when removing persistent conflict/fence dependencies.

## Mapping lookup call sites

The source call-site audit distinguishes test compatibility from production
correlation:

| Source | DynamoDB mapping use | Production behavior |
| --- | --- | --- |
| `src/reconciliation.ts` | `legacyMappingByTask`, `legacyMappingByEvent`, and `providerMappings` can read `StateRepository` mapping indexes. | These fallback branches are behind `isLegacyTestAdapter()`. Real Todoist clients require project-comment reads and do not fall back to DynamoDB. |
| `src/sync.ts` | `legacyMappingByTask`, `legacyMappingByEvent`, provider ownership inventory, recurrence-link discovery, and `putMapping` support state-backed adapters. | State fallback and `putMapping` are test-adapter-only. Production mapping lookup reads Todoist project comments and Calendar shared properties. |
| `src/future-split-execution.ts` | Can read task/event mapping indexes when verifying a future-series split. | The DDB branch is limited to unit tests without `providerClients`; deployed callers provide provider clients and inspect project comments across configured profiles. |
| `src/manual-intervention.ts` | Can read task/event indexes for missing provider APIs. | The fallback is limited to legacy test adapters; production repair correlation uses provider-native links. |
| `src/repository.ts` | Mapping indexes and recurrence links are created and condition-checked in repository operations; retirement, deletion, and recovery methods still use exact rows as CAS operands or safety barriers. | These writes/reads remain active operational dependencies and require path-by-path replacement or explicit classification as minimal transient safety state. |

This means the ordinary production reconciliation path no longer needs
DynamoDB mapping lookup as its authority. It does **not** prove that mapping or
recurrence rows can be deleted: repository retirement/recovery transactions
and unfinished provider cleanup paths still observe them.

## Mapping and recurrence write paths

The production creation path in `Synchronizer.persistProviderMapping()` requires
the Todoist project-comment API, verifies the provider pair, then updates the
machine-managed project comment. Its `StateRepository.putMapping()` fallback is
reachable only for `isLegacyTestAdapter()` clients. `SnapshotReconciler` uses
the same provider-comment path; its state-backed mapping reads are similarly
limited to legacy test adapters. `future-split-execution.ts` permits a state
lookup fallback only when provider clients are absent, which is a test adapter
shape; production callers provide provider clients and inspect provider
comments.

An exhaustive source search for calls to `putMapping()`,
`putNewRecurrenceMappingIfUnowned()`, `putRecurrenceLink()`,
`commitFlattenMapping()`, and `commitRecurrenceConsolidation()` found no
deployed production caller outside the repository declarations. Tests and
test doubles do call these helpers. This is evidence that ordinary production
creation no longer writes the DynamoDB correlation indexes; it does not make
the records safe to delete while deployed cleanup and retirement paths still
read or delete exact legacy rows.

The remaining production path categories are therefore:

| Path | Legacy row behavior | Existing replacement evidence |
| --- | --- | --- |
| Ordinary sync/reconciliation | No DynamoDB correlation lookup/write for real provider clients. | Todoist project comments and Calendar shared properties; live project-comment inventory is already used for relationship resolution. |
| Verified deletion cleanup | Exact-key reads and conditional deletes of any matching legacy indexes that still exist. | Callers have fresh exact provider IDs; some paths re-read both providers across all configured profiles. State rows are cleanup residue, not correlation authority. |
| Completion, occurrence and orphan retirement | Conditional reads/deletes of exact legacy mapping/recurrence rows, plus transient reservation, provider completion proof, writer/repair and erasure barriers. | The callers perform exact current provider reads; review each method before removing its cleanup transaction. Keep transient operational barriers only where still needed. |
| Specialized future-series / recurrence operation state | `FUTURE_SPLIT`, consolidation receipts and short-lived operation guards may still gate specialized repair flows; they are distinct from ordinary correlation indexes. | These need state-machine-specific review; do not classify them as dead based only on missing `putMapping()` calls. |

No exact production key allowlist for the remaining families is approved by
this source audit. The owner-directed baseline cleanup does not authorize
deleting other rows.

## Active occurrence and completion-progress persistence

The ordinary provider-native mapping writer is series-based. `serializeMappingComment()`
writes the task ID, stable series/master IDs, and the allowed last-synced field
baseline; it omits `activeInstanceId`, `activeEffectiveStart`,
`calendarProgressVersion`, and `completedThroughOriginalStart`. It writes an
`originalStart` only for the separate retained terminal-occurrence shape, not
for a live active occurrence. `mappingFromProjectMappingComment()` also does
not rehydrate legacy active/progress fields as current mapping state.

Calendar correlation writes set the stable task/series/master identity. The
provider adapter strips legacy `syncActiveInstanceId`, `syncOriginalStart`,
`syncActiveEffectiveStart`, `syncProgressVersion`, and
`syncCompletedThrough` properties, and its guarded correlation readback clears
those old keys while preserving unrelated shared properties. The ordinary
production mapping path persists through Todoist project comments;
`StateRepository.putMapping()` is reached only by the legacy test-adapter path
in `Synchronizer.persistProviderMapping()`. Repository persistence helpers
strip active/progress fields from stable series rows and recurrence links.

Existing regressions assert the serialized and rehydrated project mapping is
series-only (`test/mapping-comments.test.mjs`) and that Calendar conversion and
correlation cleanup removes old progress properties while retaining unrelated
properties (`test/calendar-conversion.test.mjs` and
`test/calendar-watch-provider.test.mjs`). This is source/test evidence, not a
new live production readback. Previously persisted DynamoDB rows are still
subject to the complete inventory and reviewed cutover; no such rows were
deleted here.

## Evidence and remaining work

- [PR #785](https://github.com/antonio1000homens/todoist-calendar-sync/pull/785)
  removes the unused DynamoDB reconciliation baseline store and all remaining
  runtime baseline reads/deletes from repository retirement/deletion and
  terminal-history cleanup paths. It also records the active-occurrence
  persistence audit. CI passed on `b959e4591ec446e9b5b64d0fd0b91ff9b800cc29`
  before this follow-up.
- [PR #784](https://github.com/antonio1000homens/todoist-calendar-sync/pull/784)
  contains the low-rate sanitized inventory runner and key-family candidates.
  Its production workflow has not run because the current Actions role lacks
  the proposed table-scoped `dynamodb:Scan` permission; the bootstrap change
  is pending review/application.
- No production data was deleted by this work. The bounded prior Scan is not a
  complete inventory and does not approve exact keys for deletion.
- Remaining implementation: continue auditing non-baseline candidate-family
  dependencies, complete a sanitized paginated inventory, and only then
  coordinate worker-suspended removal of exact reviewed keys.
- Remaining acceptance gaps include recurrence/partial-write coverage and
  BAU-owned live conflicts/backlog. Do not repeat production E2E or
  reconciliation without a specific evidenced failure and explicit owner
  direction; do not repeat the completed all-profile cutover.
