# Engines

AgentBrowser is engine-neutral by contract: every engine implements the
`BrowserEngine` interface (`packages/engine`), and
`runEngineContractSuite` (`packages/testkit`) is the single verification
mechanism for the behaviors that suite defines. Passing is not proof of
comprehensive correctness or network security; gaps need explicit fixtures and
capability claims must match observed behavior.

## Engine matrix

| Engine | Package | Status | Contract suite | Egress choke point |
| --- | --- | --- | --- | --- |
| Chromium (local) | `engine-playwright` | Production default | Pass | Partial: initial request/first redirect checks; later hops bypass routing; browser connects are not DNS-pinned |
| Chromium (remote CDP) | `engine-playwright` (`cdpEndpoint`) | Supported | Pass | Same redirect limitation; remote network position adds a boundary |
| Firefox / WebKit | `engine-playwright` (`browser:`) | Supported (availability-gated in CI where browsers are installed) | Pass | Routing-based checks; complete transport coverage not established |
| FakeEngine | `testkit` | Deterministic reference | Pass (reference) | N/A (no network) |
| Obscura v0.3.0 | `engine-obscura` | **Experimental, benchmark-only** (spec §17.2 backend #3) | Pass (data: URLs) | **Incomplete** - denied pages are blocked, but allowed ones do not load and some requests skip the check; see below |
| Safari (real, via safaridriver) | `engine-safari` | **Direct-engine local use only** - macOS, always headed, driver enablement required; guarded REST creation is unsupported | Always-on mock transport/lifecycle tests + enablement-gated real Safari suite | **NOT enforceable** - policy-bearing sessions return `ENGINE_UNSUPPORTED`, reason `EGRESS_UNSUPPORTED` |
| Native Firefox / BiDi | `engine-firefox` | **Experimental, trusted local qualification only**; separate Puppeteer driver | Focused native input/ref/lifecycle and shared UI/API outcome fixtures; full contract not claimed | **Not qualified** - policy-bearing sessions refused before launch |

Passing the engine contract suite does not establish complete network containment.
Independent Chromium probes reproduce later-hop redirect bypasses. Direct-download
transport fixes do not close that browser gap, and page WebSocket denial does not
prove worker coverage. Do not use browser routing as the sole SSRF boundary.
Transport background: the accepted direction and the failed worker-coverage feasibility gate are recorded in git history (docs/egress-transport-*.md, removed 2026-10).

See the Firefox and application qualification (formerly docs/firefox-and-application-seams.md) for the
independent production-tree gate, semantic limitations and promotion criteria.

## Engine registry (TD-BROWSER-7 Phase 1)

`AgentBrowserService` accepts named auxiliary engines
(`ServiceDependencies.engines`); `createSession` routes by the request's
`engine` field. Absent/`"auto"` resolves to the primary engine; an unknown
name fails loudly (`ENGINE_NOT_FOUND`) - a session never silently runs on a
different engine than the one requested.

## Obscura (experimental)

[Obscura](https://github.com/h4ckf0r0day/obscura) is a Rust headless
engine with an embedded V8 and no Chromium, speaking CDP over a
WebSocket. It is integrated per spec §17.2 as an optional experimental
adapter and comparative-benchmark target - **not** as a production
engine. The adapter composes the existing CDP path
(`PlaywrightChromiumEngine({ cdpEndpoint })`); no Rust code enters this
repository, and the Bun-compiled MCP binary is unaffected.

### Running it

```bash
# Download the pinned release into .cache/obscura/ (SHA-256 verified,
# cached; env overrides: OBSCURA_VERSION, OBSCURA_BIN).
node packages/engine-obscura/scripts/fetch.mjs

# Env-gated suites (auto-skip when the binary is absent):
pnpm --filter @agentbrowser/engine-obscura test

# Comparative benchmark with the informational Obscura row:
pnpm bench:real
```

Programmatically: `createObscuraEngine({ launch, egress })` starts the
server (ephemeral port, loopback), connects over CDP, and returns
`{ engine, server, shutdown }`. `shutdown()` disconnects AND kills the
process (Playwright's close only disconnects a connected browser).

Obscura blocks private/loopback IPs by its own SSRF defense by default;
tests and benchmarks that use loopback fixtures launch it with
`--allow-private-network` (our own policy remains the intended
authority - see the gap below for why it currently is not).

### What works (checked 2027-01-01, v0.3.0)

- Process lifecycle: launch, CDP endpoint discovery, teardown with zero orphans.
- The **full engine contract suite** on data: URLs.
- Pages load with stylesheets, scripts, images, frames, `fetch`, `XMLHttpRequest` and workers.
  v0.2.1 fetched none of these.
- **Denied navigations are blocked** and never reach the server. v0.2.1 fetched them anyway.
- **Its `--proxy` carries every request** of a test page, including redirects, stylesheets, modules
  and workers, also for a loopback address. With the proxy gone, pages fail instead of connecting
  directly.
- **Memory** is far lower than Chromium's with several sessions open. See
  [benchmarks](benchmarks.md#browser-memory).

### Named gaps (checked 2027-01-01, v0.3.0)

1. **Allowed pages do not load through the service.** The service always installs a request policy.
   The engine then fetches each page with Playwright's `route.fetch`, which reads the session's
   cookies first, and Obscura does not answer that while a navigation is paused. The navigation
   times out.
2. **Stylesheets and ES modules skip interception**, so a request policy never sees them. Request
   routing alone can therefore not enforce policy on Obscura.
3. **WebSockets do not connect**, and the page is not told.
4. **Memory is not returned when sessions close**: almost all of it was still in use afterwards. A
   long-running process would need recycling.
5. Obscura hides that it is automated (`navigator.webdriver` is always false), which conflicts with
   [ADR-013](adr/013-headed-sessions-and-walled-logins.md).

Gaps 1 to 3 are tests in `packages/engine-obscura/src/obscura-egress.test.ts`, named `guard:`. A
guard fails when upstream closes its gap, which is the signal to review this page.

### Posture

Obscura remains an optional experimental adapter and benchmark target. It must not be used where
egress enforcement is required. The working proxy is the promising part: a per-session gateway that
all traffic must pass would not depend on request interception, which is where gaps 1 and 2 are.

### Scope relative to ADR-013

[ADR-013](adr/013-headed-sessions-and-walled-logins.md) rules out
"stealth plugin stacks, CDP-hiding shims, or similar evasion machinery."
Obscura is not an exception to that rule; it sits outside its scope: it
is a separate adapter that is **not registered** in the service's engine
registry, is never selected by a real session (`createSession` cannot
reach it - only an explicit programmatic `createObscuraEngine(...)`
call in tests and benchmarks can), and exists to produce comparative
benchmark data. Its purpose is measurement, not evasion: nothing about
it is designed to defeat a bot wall, and the ADR's de-fingerprinting
posture (branded binary, cookie-seeding handoff) is unaffected. This
exclusion holds only while it stays unregistered: **obscura must not be
wired into the engine registry or any shipped binary until a follow-up
ADR closes the tested egress-enforcement gap above** (denied requests
still reaching their target, redirect targets escaping policy). Until
that ADR exists, the unregistered state is the correct and intended
one - not an oversight to be completed.
