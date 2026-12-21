# ADR-006: Mock first, then benchmark one direct provider and one alternate

Status: Accepted (approved by the owner on 2026-12-21)
Date: 2026-12-21

## Context
Provider documentation does not prove access, price or quality in our account.

## Decision
Build and test against a mock gateway. Only a separately authorized, budget-capped step may call a real provider. A provider is chosen by accepted output in a fixed benchmark.

## Consequences
Slower first demo, far lower risk of wasted spend.
