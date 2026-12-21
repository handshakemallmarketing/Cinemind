# ADR-002: Modular monolith with a single provider gateway

Status: Accepted (approved by the owner on 2026-12-21)
Date: 2026-12-21

## Context
Nine microservices would add operating cost before the product is proven. Paid provider calls are the highest-risk action.

## Decision
One codebase with separate worker processes. Only the gateway worker holds provider secrets and may submit paid work. Postgres is the first job queue.

## Consequences
Simple to run and test. Moving a module to its own service later needs deliberate work.
