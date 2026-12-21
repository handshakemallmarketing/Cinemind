# ADR-004: Default spend is zero

Status: Accepted (approved by the owner on 2026-12-21)
Date: 2026-12-21

## Context
Runaway cost is the top risk and every provider is optional.

## Decision
Global spend cap defaults to 0 and every provider is disabled. Quote, authorization, reservation and actual charge are separate records. An unknown cost blocks work; it is never treated as zero.

## Consequences
Nothing paid can happen by accident. Turning it on is a deliberate owner step.
