# Spectro

Spectro is a digital product observatory that connects technical health, user experience, behavior, and business outcomes.

The current milestone provides the protocol-first monorepo, browser lifecycle, error, performance, network, and explicit interaction capture, a durable event-plane vertical slice, and the first authorized event query API:

![Event pipeline: browser SDK to ingestion to JetStream to processor to ClickHouse to API and console](docs/assets/event-pipeline.svg)

<sub>PostgreSQL is the control plane; ClickHouse is the event and analytics plane.</sub>

## Commands

```bash
pnpm install
pnpm verify
pnpm infra:up
pnpm test:integration
pnpm pipeline:status
pnpm dev
```

Use `pnpm format` and `pnpm lint:fix` for automated Oxc formatting and safe lint fixes. The supported runtime is Node.js 22.12 or newer.

`pnpm infra:down` stops the local data plane without deleting its named volumes.

The Console development server binds strictly to `http://localhost:5174`; `/v1` requests proxy to the product API on port 4400.

The public introduction is at `http://localhost:5174/`; the console lives at `http://localhost:5174/app/`. Run `pnpm --filter @spectro/web dev` to preview the landing page without backend services. `pnpm --filter @spectro/web build` emits the static landing page at the root and the console under `app/`. See [the landing-page notes](docs/design/LANDING_PAGE.md) for content sources, visual decisions, and verification.

See `PRODUCT.md`, `AGENTS.md`, and `docs/` before changing protocol or architecture. Product API query usage is documented in `apps/api/README.md`; the current tool and state-management evaluation is recorded in `docs/architecture/STACK_EVALUATION_2026-09-14.md`.

## Licensing

- **Platform code** (`apps/`, `services/`, `packages/artifacts`, `packages/pipeline`, `infra/`, `scripts/`, `tests/`) is licensed under **FSL-1.1-MIT** (Functional Source License, Version 1.1, MIT Future License; Copyright 2026 roshanca.com, effective 2026-12-29 on `main`, converting automatically to MIT two years after each version is made available). See the repository root [LICENSE](LICENSE) and [ADR-068](docs/adr/ADR-068_PLATFORM_LICENSE_RESOLUTION.md).
- **Published SDK and protocol packages** (`packages/protocol`, `packages/types`, `packages/core`, `packages/browser`, `packages/react`, `packages/mcp`) are **MIT-licensed**; see each package's `LICENSE`.
- **Self-hosted community deployment** is documented in [docs/operations/SELF_HOSTED_COMMUNITY.md](docs/operations/SELF_HOSTED_COMMUNITY.md) ([ADR-069](docs/adr/ADR-069_SINGLE_HOST_SELF_HOSTED_COMMUNITY_PROFILE.md)).
- Brand assets and trademarks remain reserved to the owner; third-party dependencies retain their own licenses. SDK alpha release instructions are in [docs/releases/SDK_ALPHA.md](docs/releases/SDK_ALPHA.md).
