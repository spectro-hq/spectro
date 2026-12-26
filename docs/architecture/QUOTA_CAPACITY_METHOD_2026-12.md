# Proposed offline quota capacity measurement

Related to #22 and the C0 acceptance matrix in [the implementation plan](./PROJECT_QUOTAS_AND_RETENTION_PLAN_2026-12.md). This is a proposed measurement method, not a result, production budget, authorization for PR2, or a change to ADR-067. An offline implementation and synthetic full runs are recorded in the [capacity probe](./QUOTA_CAPACITY_PROBE_2026-12.md) and [`experiments/quota-capacity`](../../experiments/quota-capacity/README.md). Independent QA reproduced the capacity evidence at `ea247cc` (full pass, `21/21` guards, `5/5` smoke, `3/3` concurrency regressions, both early-exit phases retaining partial evidence) and verified the three metering fixes at `6eb3b77`; the original intermittent flake was not uniquely root-caused. This remains single-host isolated synthetic prototype evidence, not C0 owner acceptance, intended-host C1, cross-domain C3, key custody, a budget, or a production ceiling.

## Purpose and boundary

Measure the cost of the selected text-scope identity and explicit-link prototype under synthetic admission and recovery workloads. Existing layout sizing and correctness fixtures do not measure the full ledger, churn, WAL, or concurrent restore. Use fresh, disposable offline resources and generated protocol-valid events only; do not connect to staging or production, use customer data, publish externally, enable quotas or retention, or delete existing resources.

## Workload and measurements

1. Record exact source revision, schema, image digests, host limits, generator seed, dataset composition and commands. Retain failed runs and cleanup evidence.
2. Exercise separate tenants and skewed traffic, including 100-item envelopes, overlapping batches, duplicate events, pending and uncertain attempts, definitive release and retry. Verify expected state counts and cross-tenant isolation before reporting timing.
3. Measure admission transactions and processor identity lookups separately: request counts, failures, throughput, p50/p95/p99 latency, concurrency, lock waits and connection saturation. Report sample size, duration and warm-up, not just a single number.
4. Report table and index sizes separately for identities, links, reservations, attempts and policy state. Capture before and after churn and maintenance; report WAL generated using isolated database statistics with measurement intervals and caveats. Include storage used by pending and uncertain records.
5. Capture a protected synthetic backup and measure its size and scratch space. Restore concurrently into a separate disposable target while retaining the source; measure combined peak storage and verify row counts and recovery state. A local same-host restore is not independent failure-domain or production RPO/RTO evidence.
6. Compare one-month and twelve-month arithmetic scenarios for identity and link growth, explicitly adding measured ledger, WAL, backup and restore costs where supported. Label missing inputs and avoid extrapolating the 30-day payload retention model into an identity deletion policy.

## Acceptance

Publish raw synthetic observations, failed runs, resource cleanup evidence and reproducible commands; have an independent reviewer challenge workload coverage and calculations. Separate C0 evidence from later intended-host C1 and cross-store C3 requirements. No numeric production ceiling is selected by this method; the owner must accept evidence and budgets separately before persistent implementation or activation.

## Offline implementation observed

The method is implemented by [`experiments/quota-capacity`](../../experiments/quota-capacity/README.md)
using the unchanged quota-admission prototype files in a fresh `--network none --read-only`
PostgreSQL 18.6 container and synthetic protocol-validated events. The full run exited 0 with all
verification assertions passing; raw observations, failed development runs, cleanup evidence and
reproducible commands are retained in [`RESULTS.md`](../../experiments/quota-capacity/RESULTS.md)
and [`evidence/2026-12-27-sampler-lifecycle`](../../experiments/quota-capacity/evidence/2026-12-27-sampler-lifecycle)
(earlier runs are preserved at `evidence/2026-12-26-full`, `evidence/2026-12-26-qa-fixes`,
`evidence/2026-12-26-qa-followup` and `evidence/2026-12-27-sampler-stability`; see
[provenance](../../experiments/quota-capacity/evidence/README.md)).
See the [capacity probe](./QUOTA_CAPACITY_PROBE_2026-12.md) for observed ledger/identity/link,
WAL, backup/parallel-restore, latency and arithmetic-scenario figures and their boundaries. This
implements the method only for C0 offline synthetic prototype evidence; independent QA has
reproduced the capacity probe at `ea247cc` and verified the three metering fixes at `6eb3b77`
(single-host isolated, non-production), while C0 owner acceptance, intended-host C1,
cross-domain/cross-store C3, managed-key custody, and every owner budget/activation decision
remain open.
