# Agent instructions

## Current priority: recurrence simplification (#510)

Before implementing or changing acceptance tests for [issue #510](https://github.com/antonio1000homens/todoist-calendar-sync/issues/510), read its latest owner comments, especially the [corrective direction after #690–#692](https://github.com/antonio1000homens/todoist-calendar-sync/issues/510#issuecomment-7715077066). The revised acceptance contract supersedes conflicting older requirements and tests. Summarize how your proposed change addresses that direction in the next PR description.

- Keep Todoist completion/uncompletion local; do not reinstate completion webhooks, mirror active-occurrence progress, or require special post-completion reconciliation.
- Prefer removing unnecessary state, code and tests over adding retry layers. Resolve occurrence identity on demand for genuine edits and ordinary reconciliation, preserving existing identity and concurrency safeguards.
- Test native advancement independently of ordinary reconciliation, and report any remaining blockers rather than relaxing acceptance criteria.

## Repository engineering skill

For sync engineering work, load `.agents/skills/calendar-todoist-sync/SKILL.md` (skill `calendar-todoist-sync`). If automatic discovery is unavailable, read the file directly.

For any assigned GitHub issue, read its latest comments at the start and recheck at meaningful checkpoints: after investigation, before implementation or scope changes, before PR creation/merge, after CI/deployment or acceptance, and before closure. Recheck when resuming or blocked. Incorporate authorized maintainer steering, acknowledge material changes, and disclose inaccessible comments. Avoid continuous polling and unnecessary waiting.
