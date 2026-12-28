# SDK alpha release

ADR-055, ADR-063, and ADR-064 cover the six MIT packages (`protocol`, `types`, `core`, `browser`, `react`, and `mcp`). Platform services are not licensed by this release. Protocol/envelope versions remain V1. The synchronized alpha release is `0.1.0-alpha.1`, with npm tag `alpha`. Nothing here publishes automatically on ordinary commits.

## Prepare and inspect

```sh
pnpm install --frozen-lockfile
pnpm verify
pnpm sdk:verify
```

The last command packs protocol, types, core, browser, react, and mcp with pnpm and inspects the real archives. It installs them in independent temporary consumers, checks runtime delivery and privacy, runs the repository's TypeScript 7 checker against consumer declarations, validates React SSR and the single-peer dependency graph, builds a browser application with Vite, and smoke-tests the `@spectro/mcp` CLI, stdio MCP server, and 14 v1 schemas. It requires npm registry access for external dependencies. Artifacts are in `.local/sdk-release/`; package source and README are MIT, while repository-wide licensing remains open. Review archive listings, standalone browser files, declarations, peers, and package metadata before publishing.

## Staging and publication approval

Before any owner publication action, repeat the registry/version and package-permission checks, deploy the ADR-065-compatible ingestion/processor/Product API validators to operator staging, and run the old/new error V1 fixtures, invalid-component atomic rejection, React coordination, routes, interactions, and both CSP-restricted standalone formats against a non-production project/key. Record tarball SHA-256 values, archive listings, resolved peer paths, and real Chrome/disposable integration evidence. Never send the emitting candidate to an older strict ingestion deployment.

Publication requires a separate explicit owner approval for those exact reviewed artifacts and staging evidence. Candidate package metadata and post-publication README examples do not reserve an npm version or authorize release. The public landing page and agent brief must continue to name the currently published version while the candidate is unpublished.

## First publication

Confirm the maintainer account has publish permission for the npm `spectro` organization and complete npm login/2FA on the maintainer machine. Do not paste tokens or OTPs into chat. If npm cannot configure trusted publishers for new packages yet, bootstrap these exact reviewed tarballs from that machine:

Commit and review the release changes before publication. `npm whoami` verifies identity, not organization/package authorization; an E403 from `npm org ls spectro` may indicate a restricted CLI credential or missing organization-management permission, and does not by itself prove publishing is denied. Confirm the account's package creation/publish rights in npm organization settings, and refresh the local login if needed.

```sh
npm publish .local/sdk-release/spectro-protocol-0.1.0-alpha.1.tgz --access public --tag alpha
npm publish .local/sdk-release/spectro-types-0.1.0-alpha.1.tgz --access public --tag alpha
npm publish .local/sdk-release/spectro-core-0.1.0-alpha.1.tgz --access public --tag alpha
npm publish .local/sdk-release/spectro-browser-0.1.0-alpha.1.tgz --access public --tag alpha
npm publish .local/sdk-release/spectro-react-0.1.0-alpha.1.tgz --access public --tag alpha
npm publish .local/sdk-release/spectro-mcp-0.1.0-alpha.1.tgz --access public --tag alpha
```

These commands make public, immutable npm releases. Run only after artifact review and explicit release authorization. npm may prompt for browser/2FA approval. Stop on errors; after a partial publication, publish only remaining packages. Do not republish or reuse a version. Verify exact version installation from npm in a fresh customer project before announcing availability.

## Subsequent automated publication

Configure a trusted publisher in each package's npm settings: GitHub owner `spectro-hq`, repository `spectro`, workflow filename `sdk-release.yml`, environment `npm`, with direct `npm publish` permission. Configure the GitHub `npm` environment with appropriate release reviewers. The workflow uses Node 24 and npm OIDC/provenance without stored npm write tokens. Keep `actions/setup-node` free of `registry-url` in the publish job, and leave `NODE_AUTH_TOKEN` unset, so npm 11 can complete the OIDC token exchange. A placeholder `_authToken` makes the registry return 404. See [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/).

A newly created trusted publisher configuration must complete its first successful publish within 2 days, or npm expires it and the owner must recreate it. `0.1.0-alpha.1` is already on npm for all five packages; the next automated publish needs a new synchronized version.

Update all five package versions and core's emitted SDK version together; the consumer smoke test checks their agreement. Commit/review changes. Run SDK alpha release manually on main, initially with `publish=false` to review artifacts. After review, run with `publish=true` to build, verify and publish in protocol/types/core/browser/react order. Avoid changing source between review and publication. The `alpha` tag keeps prereleases away from unqualified latest installs. Never publish another npm scope, app, service, or platform package through this workflow.

## Confirmed-publication follow-up

After a fresh outside consumer installs all five exact versions from npm and registry `alpha`/`latest` behavior is confirmed, update `apps/web/index.html` and `docs/design/LANDING_COPY.md` from the previous published browser version in a separate reviewed change. Update the landing tests' explicit published-version constant at the same time, and only then announce the candidate README commands as available. Do not point the public site or agent brief at an unpublished candidate.
