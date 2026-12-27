# CM-MODEL-REGISTRY

Status: **registry built in the database; nine candidates, all `discovered`; none approved for anything.**

Hardened by migration 0037 (see the implementation register). The registry lives in `model_checkpoints` (migration 0036) with an append-only `model_lifecycle_events` history and one `inference_gate` row. The app can read them and cannot change them; the platform's owner connection changes a step only through `advance_model(id, to_state, evidence, actor)` or `record_model_facts(id, evidence, actor, changes)`; both need evidence, a name, and are logged.

## What the database enforces
- Steps run one at a time, forward: discovered, license review, technical review, simulation approved, benchmark approved, qualified, production approved. Suspended and retired sit outside the order. A suspended model goes back only to license review. A retired model never returns.
- Every step needs written evidence (10 to 2,000 characters) and a named person, and is recorded; the history cannot be edited or deleted.
- Technical review needs the license name, version and a commercial-use finding. Simulation approval needs commercial use `allowed`, a pinned revision (40 hex characters) and a checksum (64 hex). Benchmark approval needs a planned benchmark; qualification needs a passed one.
- After simulation approval the revision, checksum and license facts are frozen.
- `inference_gate.live_inference` cannot be stored as true, even by the owner; turning it on takes a new migration.

## What it does not do yet
- No revision, checksum, license version, GPU memory, engine or precision has been verified for any model; those columns are empty on purpose.
- "Production approved" is a label in the registry. It does not enable anything: live inference is off at the database and in `assertUsable`.
- No route, screen or administrative flow reads or changes the registry yet.

Models and roles: see the migration seed and `CM-MODEL-LICENSE-REGISTER.md`. The selection rules are in `packages/domain/src/model-selection.ts`.
