# ADR-003: Immutable edit list and versioned identity and state

Status: Accepted (approved by the owner on 2026-12-21)
Date: 2026-12-21

## Context
A film must be reproducible and repairable without regenerating media.

## Decision
Versions are immutable rows. An approval binds a content hash. The final film is an approved edit list pointing at media by hash. Edits create new versions and mark dependants stale.

## Consequences
More rows and a dependency graph. In return, nothing is lost and exports can be reproduced exactly.
