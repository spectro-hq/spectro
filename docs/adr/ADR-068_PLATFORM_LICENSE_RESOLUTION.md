# ADR-068: Platform license resolution

Status: Proposed — awaiting human maintainer written legal approval (do NOT add root LICENSE before sign-off)

Date: 2026-12-29

Resolves: ADR-025 (repository licensing open until SDK/protocol and platform licenses are intentionally chosen)

## Context

ADR-025 deliberately kept the repository without a repository-wide license. ADR-055 partially resolved it by licensing the four original SDK/protocol packages under MIT, and ADR-064 extended package-level MIT to `packages/react`. The published package set is now six MIT-licensed packages (`packages/protocol`, `packages/types`, `packages/core`, `packages/browser`, `packages/react`, `packages/mcp`), while everything else — the console, API, ingestion, processor, pipeline, artifacts, infrastructure, scripts, and tests — remains unlicensed.

Epic #14 (platform licensing) approved D3 Option A: a Source-Available direction for the platform while keeping MIT on the six published packages. This record resolves ADR-025 by nominating the platform license candidate set, the directory-level licensing boundary, and the exact owner sign-off gate that must pass before any license file may be created.

## Decision

### Direction

Pursue a source-available license for the platform code and keep the six published packages under MIT, exactly as they are today. The platform license must:

1. Allow free internal use, self-hosting, and modification.
2. Protect the hosted SaaS from competitors reselling Spectro-as-a-service without contributing back.
3. Convert to MIT (or another permissive license) automatically after a bounded term, so old releases join the public commons on a schedule the maintainer controls.
4. Be a single widely-known text, not a bespoke license, to keep legal review tractable.

No license text is adopted by this ADR. This ADR selects the **candidate set**, ranks it for legal review, fixes the directory boundary, and defines the sign-off gate. The recommended candidate is **FSL-1.1-MIT** (Functional Source License 1.1, MIT as the Change License). The owner's written sign-off is the acceptance gate; nothing in this ADR adds, moves, or edits any `LICENSE` file.

### Candidate comparison

| Criterion                           | FSL-1.1-MIT (recommended)                                                                                                                                                                                       | BSL 1.1 → MIT (2–4 yr)                                                                                                                    | Elastic License 2.0                                                                                                                      | AGPL-3.0-only                                                                                                                                                                           | Apache-2.0                                                           |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Competing hosted-service protection | Yes. Prohibits offering the software's functionality as a commercial service to third parties; other uses free.                                                                                                 | Yes. Prohibits production use as a service; must name an Additional Use Grant.                                                            | Yes. Prohibits providing the product to third parties as a managed service.                                                              | Indirect only: strong copyleft obligations discourage resellers but do not forbid paid hosting of a modified fork.                                                                      | None. A reseller may host and compete against the product unchanged. |
| MIT conversion                      | Automatic: each version converts to MIT on its Change Date (commonly 2 years after release).                                                                                                                    | Automatic: each version converts to a named permissive license (MIT or Apache-2.0) on the Change Date; parameter is required at adoption. | None. The license does not convert; permissive components must be relicensed manually if ever desired.                                   | None. Copyleft obligations persist for derivatives; no scheduled permissivization.                                                                                                      | Already permissive (no conversion needed, but no protection either). |
| Self-hosting clarity                | Clear. Internal and self-hosted use outside competing commercial service use is unrestricted; no AGPL-style disclosure duties.                                                                                  | Clear for non-competing internal use; the Additional Use Grant text must be drafted and reviewed.                                         | Clear for internal use; hosting the product for others outside the licensee's organization requires a commercial agreement.              | Unclear to many operators: network copyleft obligations (must offer modified sources to users interacting over a network) alarm enterprise self-hosters and complicate private patches. | Clear (no obligations beyond attribution and disclaimer).            |
| SPDX / GitHub detection             | SPDX identifier `FSL-1.1-MIT` exists. GitHub and third-party scanners detect FSL inconsistently; repositories may render as "Other". Verify at sign-off.                                                        | SPDX identifier `BUSL-1.1` exists; GitHub recognizes BSL 1.1. Widely deployed precedent (CockroachDB, Sentry pre-FSL).                    | SPDX identifier `Elastic-2.0`; GitHub recognizes Elastic License 2.0.                                                                    | SPDX `AGPL-3.0-only`; GitHub recognizes it.                                                                                                                                             | SPDX `Apache-2.0`; GitHub recognizes it.                             |
| Contributor friction & CLA/DCO      | Low. Contributors must accept that their work is source-available now and MIT on the Change Date; no CLA strictly required, but a written contributor note or DCO plus an inbound-terms statement is advisable. | Moderate. Contributors accept BSL terms plus the chosen Change License; the Additional Use Grant adds reading load.                       | Low–moderate. Contributors accept a non-converting source-available term; forks cannot relicense accumulated patches without permission. | High. Copyleft expectations deter casual corporate contributors and complicate dual-licensing questions; CLAs commonly demanded.                                                        | Lowest. No extra terms; standard DCO suffices.                       |
| Legal review effort                 | Low–moderate. A published, tested text (Sentry, MariaDB) with a fixed MIT Change License; review focuses on the competing-use definition and Change Date.                                                       | Moderate. Review must cover the Additional Use Grant wording and the conversion parameter, both of which are easy to get wrong.           | Moderate. Review must confirm the intended self-hosting story, because the prohibition is broadly worded.                                | High. Network-copyleft scope questions and compatibility with the MIT packages need analysis.                                                                                           | None.                                                                |
| Precedent                           | Sentry (FSL-1.1-Apache-2.0), MariaDB (BSL lineage).                                                                                                                                                             | CockroachDB, former Sentry, HashiCorp (BUSL).                                                                                             | Elastic.                                                                                                                                 | Grafana, GitLab CE, many community platforms.                                                                                                                                           | Ubiquitous.                                                          |

Ranking rationale: FSL-1.1-MIT gives the strongest combination of hosted-service protection, an automatic MIT conversion with no parameter to draft, self-hosting clarity, and a short review loop. BSL 1.1 is the established fallback if the owner prefers a longer conversion term (2–4 years) and accepts drafting an Additional Use Grant. Elastic License 2.0 is retained only if the owner decides against any conversion. AGPL-3.0-only is rejected for the platform: it conflicts with the friction-free self-hosting posture of ADR-069 and creates boundary ambiguity with the MIT packages. Apache-2.0 alone is rejected because it provides no protection for the hosted product; if protection is not wanted, Apache-2.0 is the fallback.

### Directory-level licensing boundary

| Scope                                                    | Contents                                                                                                                                                             | License                                                                                                                                                      |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Published SDK/protocol packages (unchanged, already MIT) | `packages/protocol`, `packages/types`, `packages/core`, `packages/browser`, `packages/react`, `packages/mcp`                                                         | MIT (per-package `LICENSE` files; no change)                                                                                                                 |
| Platform code (future platform license)                  | `apps/` (console, API, ingestion), `services/` (processor), `packages/artifacts`, `packages/pipeline`, `infra/` (self-hosted, staging, docker), `scripts/`, `tests/` | Candidate platform license, applied only after owner sign-off                                                                                                |
| Brand, trademark, and visual assets                      | `docs/assets/`, product name "Spectro", logos, `DESIGN.md` imagery                                                                                                   | Not licensed by any code license; trademark and brand rights remain reserved to the owner                                                                    |
| Documentation                                            | `docs/`, `README.md`, `PRODUCT.md`, ADRs, guides                                                                                                                     | Covered by the platform license when a file-level or root license covers `docs/`, or left as plain documentation; never treated as granting trademark rights |
| Third-party notices                                      | Dependencies and vendored components keep their own licenses                                                                                                         | Unchanged; package-level `THIRD_PARTY_NOTICES` generated at release time where required                                                                      |

Boundary rules:

- The six MIT package licenses are not edited, moved, or relicensed by platform licensing work.
- Platform license files are added per top-level directory or at the repository root only after sign-off, matching the boundary above.
- A root license file, if ever approved, covers platform scope only and must not imply any license to brand assets, third-party dependencies, or the MIT packages beyond their own files.

### Root license moratorium (binding until sign-off)

**NO root `LICENSE` exists today and NONE may be added** until the human maintainer provides written legal approval that explicitly signs off, at minimum:

- the chosen license text and its exact identifier and version,
- the copyright holder entity (or "Spectro contributors" formulation),
- the effective date and the first release/tag the license covers,
- the conversion term (Change Date) when the license has one.

Until that sign-off exists, platform directories remain unlicensed (as they are today), the `PRODUCT.md` licensing sentence remains untouched, and no pull request may introduce a root license file.

### Owner Legal Sign-Off Checklist

- [ ] License text chosen (FSL-1.1-MIT recommended; BSL 1.1, Elastic-2.0, AGPL-3.0-only, or Apache-2.0 as alternatives).
- [ ] Exact SPDX identifier and version recorded (e.g. `FSL-1.1-MIT`).
- [ ] Copyright holder entity decided (named owner, or "Spectro contributors" with an inbound-terms note).
- [ ] Effective date and first covered release/tag decided.
- [ ] Conversion term decided when applicable (e.g. Change Date 2 years; BSL conversion 2–4 years).
- [ ] Directory boundary confirmed: MIT unchanged on the six published packages; platform license on `apps/`, `services/`, `packages/artifacts`, `packages/pipeline`, `infra/`, `scripts/`, `tests/`; brand assets and docs excluded from any trademark grant.
- [ ] Hosted-service protection scope reviewed against the actual SaaS offering (competing-use definition for FSL; Additional Use Grant for BSL).
- [ ] Self-hosting story for ADR-069 reviewed: the license must permit community self-hosting and private patches without disclosure duties.
- [ ] Contributor terms decided (DCO only, or CLA; inbound-terms statement for contributions landing under the platform license).
- [ ] Tooling verification recorded (GitHub license detection, SPDX identifier, package metadata for any future platform package).
- [ ] Written legal sign-off from the human maintainer recorded in the tracking issue, including the four mandatory items above (text, copyright holder, effective date/tag, conversion term).

Only after every box is checked and the maintainer's written approval is recorded may a root or directory-level platform `LICENSE` file be added, in a separate PR that cites this ADR.

## Consequences

Positive:

- ADR-025 reaches a concrete, gated resolution instead of an indefinite "undecided".
- Self-hosted adopters get a clear story: source-available platform now, MIT on the published packages, automatic conversion of old platform releases over time.
- Legal risk stays bounded: nothing ships until the owner signs off.

Negative:

- Tooling detection for FSL is inconsistent today; a repository may render as "Other" until scanners catch up.
- Source-available licenses are not OSI-approved, so "open source" claims must be avoided in marketing until conversion occurs.
- The moratorium means platform code remains unlicensed in the interim, which deters some conservative adopters — accepted to avoid licensing by accident.

## Migration and rollback

None of this ADR changes code, package metadata, or files. If the owner rejects the candidate set, the fallback is to keep the ADR-025 status quo (unlicensed platform, MIT packages) and reopen Epic #14. If the owner approves, the follow-up PR adds license files strictly within the signed boundary and updates the tracking issue; `PRODUCT.md` is updated only with the maintainer's explicit approval.
