# Spectro landing page: English copy and structure

English copy for the public page at `/`. All product examples use sample data.

## Navigation

Spectro logo and wordmark. Product → `#product`; SDK → `#developers`; Privacy → `#privacy`; FAQ → `#questions`, Console → `/app/` (existing users).

## Hero

**Headline:** Follow the error

**Supporting copy:** See the clicks, requests and performance data around a browser error, all in the same session.

**Primary CTA:** Request early access

**Secondary text link:** Explore the product → `#product`

**Application note:** Opens a public GitHub issue. A GitHub account is required.

**Product demonstration:** Checkout session · Sample data. Shared context: session `ses_8f3e2c`; page `/checkout · page_checkout`; release `web@1.4.2`. Events: `element_click` (−45 s), `fetch_request` (−28 s), `runtime_error` (−12 s; initially selected).

- Click detail: A deliberate interaction. A click on the explicitly marked checkout button. Monitor ID: `submit-order`. Target: `button`.
- Request detail: A completed request. `POST shop.example/api/payments`. Response: `200`. Duration: `418.2 ms`.
- Error detail: `TypeError`. Cannot read properties of undefined (reading 'id'). Source: `/checkout:412`. Handled: No.
- Persistent context: the session, page and release stay in view for every selection.

**Demo caption:** Select an event to inspect. This example sends no telemetry.

**Evidence note:** The request returned 200. These events share context; their order does not establish a cause.

## Investigation

**Headline:** What happened in this session?

**Body:** Select an error. Inspect its page and release, then open its session to explore the events captured there.

**Workflow:** Select the error → Read its context → Follow the session.

**Workflow descriptions:** Start with the error message and source. Keep the session, page and release in view. Inspect other captured events in the same session.

**Capture caption:** The event explorer, with volume trends, multi-dimensional filters, and a selected checkout error with its context. A "Sample data" capsule is right-aligned at the end of the caption row.

Proof: real event-explorer capture (desktop shows volume trend chart, filter bar, ledger and inspector; phones show focused event context). The hero's native radio controls let visitors inspect different events without a login or live ingestion.

## Error groups

**Headline:** Find errors that keep coming back

**Body:** Upload Source Map v3 artifacts from CI to resolve minified frames back to original source files and line numbers. Track error occurrence trends, affected sessions and lifecycle state across releases.

**Supporting copy:** Catch regressions and threshold spikes proactively with Webhook, Slack and email alerts.

**Capture caption:** Error occurrence trends, 28 occurrences across 17 affected sessions, and an entry to matching events. View full-size capture. A "Sample data" capsule is right-aligned at the end of the caption row.

Proof: real issues workspace capture (trend chart, filter bar, error groups and issue detail), preserving the illustrative fixture's values and investigation control.

## Performance

**Headline:** Inspect page performance

**Body:** Read Web Vitals trends and rating breakdowns by page. Compare percentiles and sample distributions, then open the contributing events with their context.

**Capture caption:** Performance sample trends and checkout LCP percentiles. View full-size capture. A "Sample data" capsule is right-aligned at the end of the caption row.

Proof: real performance workspace capture (rating trend chart, metric groups and LCP detail); no synthetic score, benchmark, or unsupported diagnostic promise.

## Requests

**Headline:** Inspect the request

**Body:** Compare request volume, latency trends, failures and response status by target and page. Move from a request group to individual network events.

**Supporting copy:** Timing and status help you investigate. Request and response bodies are excluded by default.

**Capture caption:** Request volume, P75/P95 latency trends and response status. View full-size capture. A "Sample data" capsule is right-aligned at the end of the caption row.

Proof: real network workspace capture (volume/latency trend chart, request groups and checkout detail). No claim that a successful neighboring request caused an error.

## SDK setup

**Headline:** Connect your browser app

**Body:** Initialize the browser SDK with your project and environment, or connect a React app with `@spectro/react` (Provider, hooks and `SpectroErrorBoundary`). Control volume with per-event-type sampling and `beforeSend`, attach user context with `identify()`, correlate requests with W3C `traceparent`, and ship under Strict CSP with precompiled standalone builds.

**Second paragraph:** Add your own product events with `track()`, and inspect everything in the Console or through scoped `telemetry:read` `spk_` API tokens (SHA-256 verified via HTTP API, with deterministic agent/CLI tooling in the repo).

**Third paragraph:** Working with a coding agent? The brief gives it everything it needs — install, init, and instrumentation in one pass.

**Guide link:** Read the SDK guide

**Agent path — "Hand it to your coding agent":**

> Integrate the Spectro browser SDK into this app.
>
> Install @spectro/browser@0.1.0-alpha.1 (and @spectro/react@0.1.0-alpha.1 for React apps), call init() once at startup with our projectId, environment, browser write key, ingestion origin (no /v1/envelope — the SDK appends it) and release, then instrument key product actions with track(). Follow the SDK guide for the API: https://github.com/spectro-hq/spectro/blob/main/packages/browser/README.md

**Agent note:** Paste it into Claude Code, Cursor, Codex or any agent that can edit your repo. It performs the same steps below with your real project settings.

**Divider:** or integrate by hand

**Install:**

```sh
npm install @spectro/browser@0.1.0-alpha.1
```

**Browser setup:**

```ts
import { init, track } from '@spectro/browser';

init({
  projectId: 'YOUR_PROJECT_ID',
  environment: 'production',
  apiKey: 'YOUR_BROWSER_WRITE_KEY',
  endpoint: 'https://YOUR_INGESTION_ORIGIN',
  release: 'YOUR_APP_RELEASE',
});

track('checkout_started', {
  source: 'cart',
});
```

**Setup note:** The SDK is in alpha. Replace the example values with your project settings. Use the ingestion origin without `/v1/envelope`; the SDK appends that path. Restrict your browser write key to your app's allowed origins.

**Controls:** "Copy" on the agent brief and each manual step (aria-labels: "Copy the coding agent brief", "Copy install command", "Copy setup code"). Success shows a transient ✓ inside the button before its label; the live-region text ("Agent brief copied. Paste it into your coding agent." / "Install command copied." / "Code copied. Replace the example values with your project settings.") stays assistive-tech-only. Failure shows the visible message: Copy is unavailable — select the code above and copy it manually.

## Privacy

**Headline:** What stays private by default?

**Body:** By default, the browser SDK excludes passwords, input values, cookies, authorization headers, request and response bodies, and element text. It does not capture DOM snapshots or screen recordings.

**Second paragraph:** Interaction capture observes only explicitly marked elements. Review custom event properties before sending them; filtering is not a substitute for deciding what your app should collect.

No compliance certification, blanket safety, or platform-wide MIT licensing claim.

## Questions

**Headline:** Common questions

**What can I investigate today?** Symbolicated browser errors (via CI Source Map v3 uploads), Web Vitals performance, network activity, sessions and custom events. Trend charts, multi-dimensional filters, Webhook/Slack/email alerts, release views and scoped read-only API tokens connect these signals to captured evidence.

**Does Spectro record the screen?** No. Spectro captures structured events and their context. Session timelines show those events; they do not record screens or take DOM snapshots.

**Is the browser SDK open source?** Yes. The react, browser, core, types and protocol packages are MIT-licensed and published as `0.1.0-alpha.1` on npm. The hosted platform's license and repository MCP package licensing are separate and have not been finalized. Link: Explore the SDK source.

**How does early access work?** Submit a public request on GitHub with your frontend stack and what you want to investigate. Do not include credentials, private project details or customer data. The team can follow up in that issue; a request is not a confirmed invitation.

## Early access

**Headline:** Try Spectro on your project

**Body:** Spectro is still evolving. We’re looking for independent developers and small product teams willing to connect a real project and share what helps, what is missing and where setup gets in the way.

**Primary CTA:** Request early access

**Disclosure (single paragraph, `aria-describedby`):** Opens a prefilled public GitHub issue. A GitHub account is required. Share your frontend stack and what you want to investigate; keep credentials and private data out. The team can reply there — a request does not confirm access or a response time.

## Footer

Spectro logo and wordmark, the same size as the header. From signals to better products. Links: GitHub, SDK guide, Console.

## Application channel

Use the live public repository's enabled GitHub Issues channel (`spectro-hq/spectro`). A direct `/issues/new` URL carries a short prefilled title and application body, so it works before any issue template is merged and without JavaScript. The body asks only for frontend stack, project type, investigation needs, and optional public project URL. Responses remain in the issue; no email, secret, customer telemetry, or private project detail is requested. No issue is automatically submitted and no success state is fabricated.

A private email form would require a chosen form service or backend, a recipient, privacy copy, and delivery verification. That is an optional replacement, not an unconfigured dependency of the GitHub channel.
