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
| Obscura v0.3.0 | `engine-obscura` | **Opt-in, read-only preview** ([ADR-038](adr/038-obscura-read-only-preview.md)) | Pass (data: URLs) | In sessions, its gateway decides every connection. Without a gateway it cannot be held to rules; see below |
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
WebSocket. It can open and read public pages for sessions that ask for it. It is also a target of the comparative benchmark (spec
§17.2). The adapter composes the existing CDP path; no Rust code enters this repository, and the Bun-compiled MCP binary
is unaffected.

### In the service

```bash
node packages/engine-obscura/scripts/fetch.mjs   # prints where the checked program is
AGENTBROWSER_EGRESS_GATEWAY=on AGENTBROWSER_OBSCURA_PATH=/path/to/obscura agentbrowser-server
```

Create sessions with `engine: "obscura"`. They can navigate, observe and extract. Actions, screenshots, cookies,
downloads, scopes and limits for page responses are refused. Each session has its own process, which connects only
through the session's gateway. [ADR-038](adr/038-obscura-read-only-preview.md) lists the limits.

### Tests and benchmarks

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

1. **Allowed pages do not load when requests are checked in the browser**, as for a session without a
   gateway. The engine then fetches each page with Playwright's `route.fetch`, which reads the session's
   cookies first, and Obscura does not answer that while a navigation is paused. The navigation
   times out.
2. **Stylesheets and ES modules skip interception**, so a request policy never sees them. Request
   routing alone can therefore not enforce policy on Obscura.
3. **WebSockets do not connect**, and the page is not told.
4. **Memory is not returned when sessions close**: almost all of it was still in use afterwards. A
   long-running process would need recycling.
5. Obscura hides that it is automated. Sessions of the service correct it.

Gaps 1 to 3 are tests in `packages/engine-obscura/src/obscura-egress.test.ts`, named `guard:`. A
guard fails when upstream closes its gap, which is the signal to review this page.

### Posture

Gaps 1 and 2 do not matter behind the gateway, which is why sessions always have one. `createObscuraEngine(...)`, which
tests and benchmarks call, has none and must not be used where rules have to hold.

[ADR-013](adr/013-headed-sessions-and-walled-logins.md) rules out disguises. Obscura hides that it is automated, so
sessions undo that. Its purpose here is to use less memory, not to pass for a person.
