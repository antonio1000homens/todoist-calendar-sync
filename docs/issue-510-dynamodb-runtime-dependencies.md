# Issue #510 DynamoDB runtime dependency audit

This is a static source audit to guide the provider-native correlation cutover.
It does not authorize production state removal. The only production table
inventory completed so far was a bounded partial read; exact key and profile
counts are still missing. The [read-only state allowlist in PR #784](https://github.com/antonio1000homens/todoist-calendar-sync/blob/codex/510-readonly-state-inventory/docs/issue-510-dynamodb-cutover-readonly-allowlist.md)
and [issue #510](https://github.com/antonio1000homens/todoist-calendar-sync/issues/510)
carry the related evidence.

## Reconciliation baseline rows

Production reconciliation now reads and writes its baseline through the
Todoist project mapping comment (`Mapping.syncBaseline`). The former
`DynamoReconciliationStore` had no production callers and has been removed.
The following source paths still access historical
`BASELINE#<profile>#TASK#<taskId>/RECONCILE` rows:

| Source | Current use | Cutover requirement |
| --- | --- | --- |
| `src/repository.ts` | Verified deletion purge includes the baseline key; standalone, occurrence, orphan, and finite-series retirement read, condition, and/or delete baseline rows; missing-Calendar-comment retirement fences exact historical baseline contents. | Replace any decision input with the exact provider mapping and fresh provider reads. Preserve reservation CAS, completion proof, erasure barriers, cross-profile checks, and seven-day retention. Remove baseline-key transaction operands only after their safety role has a verified replacement. |
| `src/cancelled-annual-recovery.ts` | Recovery no longer reads or deletes this row. Eligibility is guarded by fresh Todoist and Calendar provider reads, exact mapping identity, source-version checks, a live write lease, and active-repair controls. | The legacy row is intentionally left untouched for the reviewed inventory/cutover; recovery no longer treats it as an operational dependency. |
| `src/completed-history-cleanup.ts` | Maintenance cleanup refuses retirement if a baseline is invalid/newer than completion, then deletes the observed row. | This is a maintenance path, not ordinary reconciliation. Decide whether to retire the legacy row through the reviewed cutover or remove this obsolete guard; retain exact completion certificate and TTL protections. |
| `src/review-store.ts` | Verified-deletion review cleanup checks for cross-profile baseline references and conditionally deletes matching-profile rows. | Reconcile this with the exact provider-identity inventory and existing cross-profile mapping checks before dropping the check/delete. |

A source-wide search on 2026-12-17 found no production `Put` or `Update` for
these baseline keys. The cancelled annual recovery path has also stopped
reading/deleting its row; the row remains for the reviewed inventory/cutover.
This means the rows appear to be legacy state, but does
not prove the production table contains no newer or unexpected rows. It also
does not make the guards safe to remove: stale rows may still be consulted by
the code above.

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
  removes the unused DynamoDB reconciliation baseline store, removes the
  cancelled-annual recovery baseline read/delete, and records this
  active-occurrence persistence audit. CI passed on
  `f9667579d1165a613c5508dbddc6c45995ab2176` before this documentation follow-up.
- [PR #784](https://github.com/antonio1000homens/todoist-calendar-sync/pull/784)
  contains the low-rate sanitized inventory runner and key-family candidates.
  Its production workflow has not run because the current Actions role lacks
  the proposed table-scoped `dynamodb:Scan` permission; the bootstrap change
  is pending review/application.
- No production data was deleted by this work. The bounded prior Scan is not a
  complete inventory and does not approve exact keys for deletion.
- Remaining implementation: replace active candidate-family dependencies,
  verify all runtime entry points, complete a sanitized paginated inventory,
  and only then coordinate worker-suspended removal of exact reviewed keys.
- Remaining acceptance gaps include recurrence/partial-write coverage and
  BAU-owned live conflicts/backlog. Do not repeat production E2E or
  reconciliation without a specific evidenced failure and explicit owner
  direction; do not repeat the completed all-profile cutover.
