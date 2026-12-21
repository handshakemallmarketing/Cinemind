# ADR-001: Cinemind is an independent product

Status: Accepted (approved by the owner on 2026-12-21)
Date: 2026-12-21

## Context
Cinemind is a film studio. The company CRM (a separate product) holds customers' money and homes, and the two have different risks.

## Decision
Cinemind lives in its own repository, database and deployment. Any link to other products is an optional, scoped API.

## Consequences
Nothing from another product can leak in through shared code or data. Integration work is explicit and later.
