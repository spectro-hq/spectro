# Spectro public landing page

## Entry and intent

The public page is `apps/web/index.html`, served at `/`. It introduces frontend observability with shared context to independent developers, small product teams and frontend engineers investigating production issues. The primary action requests early access through a real, prefilled GitHub issue. Existing users can enter the Console at `/app/`. `apps/web/src/landing/` owns only the public page's CSS and optional enhancement (`main.ts` → `enhance.ts`). Vite emits a separate entry graph; the Console router and authentication are not loaded by the landing page. [ADR-056](../adr/ADR-056_PUBLIC_LANDING_ENTRY.md) records the entry boundary and [ADR-057](../adr/ADR-057_LANDING_AT_ROOT_CONSOLE_UNDER_APP.md) the root migration.

Preview with `pnpm --filter @spectro/web dev`, then open `http://localhost:5174/`; the Console dev entry is `http://localhost:5174/app/`. The public page needs no backend. Build with `pnpm --filter @spectro/web build`.

## Layout and interaction

The light hero pairs the existing Spectro logo with the headline “Follow the error” and a checkout session. A static local wave pattern sits behind the content. The primary link opens a public GitHub issue draft. The secondary link jumps to the event explorer.

The inspector opens on a TypeError. Select a click, request or error to see the matching details alongside the shared session, page and release. The request succeeded. Event order alone does not establish causation. Native radios and CSS keep the example usable without JavaScript. At narrow widths the details move below the choices and navigation gets its own row.

The product sections show the event explorer, recurring issues, page performance and network requests. The dark SDK section pairs setup instructions with copyable code. Privacy defaults, common questions and the repeated early-access action complete the page. See [the English copy](LANDING_COPY.md).

## Early-access channel

The owner confirmed there was no existing application backend and requested an application channel. The public `spectro-hq/spectro` repository was verified to have Issues enabled on 2026-10-28. Both primary actions use the same direct `https://github.com/spectro-hq/spectro/issues/new` URL with a prefilled title and body; no unmerged issue template, frontend script, form service or new backend is required.

The draft asks for frontend stack, project type, investigation needs and an optional public project URL. It requests no email, credentials, customer telemetry or private project details. A GitHub account is required, requests are public, and follow-up can happen in the issue — disclosed beside both CTAs (`aria-describedby`) and in the early-access FAQ. A request does not promise admission or a response time. The visitor reviews and submits on GitHub; this page neither submits an issue nor fabricates a success state.

A future private application form needs a chosen service/backend, recipient, privacy copy and delivery verification. It is not a launch dependency of the working GitHub route. The Console login remains an existing-user link rather than the acquisition action.

## Images and sample content

All images in `apps/web/public/landing/` are captures of this repository's actual UI using `source=illustrative`, re-shot for `v0.1.0-alpha.1` at device pixel ratio 2 against `vite dev` at a 1440×1500 viewport. They use synthetic fixtures from `illustrative-events.ts`, `illustrative-issues.ts`, `illustrative-performance.ts`, `illustrative-network.ts`, and `illustrative-timeseries.ts`. Each desktop workspace capture crops the exact union bounding box from `.trend-panel` through the workspace bench (showing the ECharts trend chart, enriched filter bar, list ledger, and detail panel); the mobile `event-context.webp` crops `.event-detail`. Every capture image renders at `width: 100%` inside `.capture-frame` (hairline border, 16px radius). The `width`/`height` attributes record the 1× CSS-pixel size; the files themselves are 2×.

| Asset                | Source surface                                   | Crop                                  | Intrinsic size |
| -------------------- | ------------------------------------------------ | ------------------------------------- | -------------- |
| `events.webp`        | `/app/?source=illustrative&range=30m`            | `.trend-panel` + `.focus-bench`       | 2396×2322      |
| `event-context.webp` | `/app/?source=illustrative&range=30m`            | `.event-detail`                       | 966×1450       |
| `issues.webp`        | `/app/issues?source=illustrative&range=30m`      | `.trend-panel` + `.issue-bench`       | 2396×2310      |
| `performance.webp`   | `/app/performance?source=illustrative&range=30m` | `.trend-panel` + `.performance-bench` | 2396×2112      |
| `network.webp`       | `/app/network?source=illustrative&range=30m`     | `.trend-panel` + `.performance-bench` | 2396×2216      |
| `og.png`             | Redesigned hero, rendered at 1200×630            | `og:image` + `twitter:card`           | 1200×630       |

Creator: Spectro project UI, captured locally for this page. No external photographs, stock imagery, generated imagery, fonts, or footage are used. These assets retain the repository's existing platform/brand licensing status; no new license is granted. Every proof figure carries a right-aligned "Sample data" capsule in its caption row — never over the capture — and each links to the full-size capture.

The live instrument reproduces the existing `element_click`, `fetch_request`, and first `runtime_error` fixtures, including shared session `ses_8f3e2c`, page `page_checkout` and release `web@1.4.2`. The request succeeds with status 200; the visible `.evidence-note` states that ordering does not establish a cause. All displayed counts, durations, times, IDs and release names are illustrative. SDK project, key, ingestion origin and release placeholders must be supplied by the integrating developer. The landing entry does not import or initialize the browser SDK.

## Enhancement contract

`apps/web/src/landing/enhance.ts` is progressive enhancement only:

- **Image viewer:** each screenshot and its caption link open the full capture in a native modal dialog. Click the image to toggle actual size. Escape, the close control and the backdrop dismiss the dialog and return focus to the opener. Without JavaScript or modal support the original image links remain available.
- **Anchors:** regular fragment links use native smooth scrolling during activation only. Skip navigation and normal keyboard focus changes remain immediate. Reduced motion disables both scrolling animation and viewer transitions.
- **Copy controls:** every `button[data-copy][data-copy-target]` resolves its target element by ID, copies `textContent` (never markup) via an injectable `copy` function, and reports through the shared `[data-copy-status]` live region. On success the button gains `.is-copied` for 1.8s, revealing a cyan `✓` inside the button before its label (`::before`); the live region stays visually hidden for assistive tech and only renders visibly on failure (`.is-shown`), where the manual-copy message explains the fallback. Buttons ship `hidden` and are revealed only after enhancement; denied/unavailable clipboard paths re-enable the button; a per-button pending flag prevents overlapping writes; cleanup clears timers, state classes and re-hides buttons, ignoring late completions.
- **Nav observer + scrolled state:** an IntersectionObserver maps intersecting sections to `#`-linked nav links and sets `aria-current="location"` on the active one (clearing all for sections without a link). Its `rootMargin` band is computed in pixels from `window.innerHeight` — percentage margins resolve against the root rectangle's width, which would collapse the band on wide viewports — and the observer is rebuilt on `resize` (rAF-throttled). A passive scroll listener toggles `.is-scrolled` past an 8px threshold. Both are additive, no-op without the API, and unwind observers, listeners, classes and attributes on cleanup.

The page never requires it: radios, FAQ `details`, links, anchors and all copy targets' visible source all work without JavaScript.

## Verification

Run `pnpm verify` from the repository root. The tests in `apps/web/src/landing/landing.test.ts` cover the navigation targets, sample events, captures, SDK setup, privacy boundaries, GitHub draft, clipboard feedback and navigation observer.

In a browser, check all three event choices with the pointer and arrow keys, open FAQ answers, and repeat with JavaScript disabled. Check the header and inspector down to 320 CSS pixels, verify that every lazy image loads on scroll and check reduced motion. Keep the 1200×630 social preview in sync with the hero.
