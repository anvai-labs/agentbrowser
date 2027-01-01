# ADR-033: Cookie seed provenance and explicit auth renewal

Status: Accepted and implemented — the A4 metadata/diagnostic increment shipped in 1.31.0; the
`seed-from-cdp` extraction utility, advisory rotation detection and live reseed
(P1-6a/P1-6b/P1-6c) implemented on the P1 flow-continuity branch (2026-11-03),
qualified against the gates below (durable ledger order, input exclusion,
engine-measured quiescence with a held response, generation invalidation before
the write, accounting preservation, stop-not-replay on failure). Live
Vinted/Google verification remains pending operator verification.
Design 2026-11-01.
Related: [ADR-025](025-operator-cookie-handoff.md),
[ADR-027](027-evidence-pass-state-transfer.md),
[ADR-030](030-scoped-page-fetch.md).

## Bounded first increment: metadata and diagnostics

Cookie values remain private evidence, not diagnostics. A versioned cookie-seed
file may contain the existing normalized cookie array plus strict provenance:
source kind, default/incognito/contained/unknown source context, extraction timestamp,
selected domain filters and derived cookie classes. Legacy cookie arrays,
Netscape and DevTools TSV inputs retain their existing strict normalization and
whole-cookie partition refusal/omission. Unknown metadata fields refuse. Source
metadata is an operator claim, never a portability guarantee or authority grant.
The whole private file remains bounded to 1 MiB / 1000 cookies, no-follow on read,
and exclusive mode-0600 creation on export.

Known fingerprint-bound cookie names (`cf_clearance`, `datadome`) produce a
value-free create/status warning that a different browser context may reject
them. Provider-session hints describe independent rotation without promising a
fixed lifetime. Warnings inspect only the required fixed names/domains; they do
not expose cookie values, arbitrary cookie names or storage keys. Cookie classes
are derived from actual imported rows rather than trusted from metadata.
Seeding retains all existing policy, scope and protected-credential floors.

The `seed-from-cdp` utility (shipped as the top-level `agentbrowser seed-from-cdp`
CLI command, P1-6c) is explicitly an operator-side export
from an already-open, unenforced browser, not the protected login-browser handoff
in ADR-025. It selects a default or explicitly identified incognito context,
attaches only matching page targets, and reads tab-context `Network.getCookies`
for selected URLs before domain filtering. It never reads a profile database,
starts a browser, calls browser-wide Storage cookies as a substitute, or copies
passwords/localStorage/IndexedDB. CDP source access is loopback-only, bounded and
non-redirecting. Values go directly to the private seed file; results contain
counts/path and advisory metadata only. Multiple possible contexts require an
explicit selection. The port is not a protected credential boundary: processes
able to reach it can read its state, as ADR-025 already explains.

## Live reseed activation gates

Renewing cookies in an active session is an identity/authority change. Calling
`addCookies` alone is insufficient: outstanding responses can overwrite the new
jar, and unused prepared actions/approval tokens can retain the old identity's
authority while URL and document stay unchanged. This increment does not silently
relax ADR-025's fresh-context handoff requirements.

The reseed route is a separate authenticated human-operator operation,
same-tenant and bound to the exact live context, domains, seed digest and policy.
Ordinary API/agent principals cannot commit it. Before cookie writes it must
exclude new browser input, preserve the old scope's expiry, methods, exclusions,
budget spending, pacing history and ledger/storage limits, and establish network
quiescence or refuse. All asynchronous boundaries revalidate the captured owner.
The ledger durably records authorization before state changes and completion
before success. Historical secret registrations remain for redacting earlier
responses/evidence; new values register before writes/publication. Auth generation
changes invalidate prepared actions, approval grants and action leases even on an
unchanged document. Unknown/partial outcomes are reconciled, never auto-replayed.

An engine must supply a qualified cookie replacement operation with bounded
quiescence/cancellation behavior. The Playwright engine supplies both:
`replaceCookies` (clear + add as one engine-owned step) and `inFlightRequests`
(requests admitted whose response has not fully settled — a held response keeps
the count above zero, so a late Set-Cookie cannot land on the new jar). A request
counts until AgentBrowser's own fetch for it ends, even if its page is gone, and
every redirect hop the browser follows counts too. Once its headers have arrived,
a response also settles when its document goes away. A request that arrives during
the replacement waits, then reads the new jar instead of the cookies it carried.

The browser may keep sending a `keepalive` or beacon request after reporting it
lost, and nothing tells it apart from a cancelled one. Any request the browser
sent and reported lost therefore counts for another 20 seconds; a page that keeps
abandoning requests can hold off a replacement until it is closed. Known limits: a
server that answers such a request later than that can still store an old cookie;
an open event stream can hold the count for up to 30 seconds after its page
leaves; and in Chromium a POST abandoned before its headers arrive counts until
20 seconds after its page closes. Firefox and WebKit do not report service-worker
requests, so a session that allows service workers there refuses the replacement
with `reseed.service-workers`. An engine that refuses before touching the jar says
so, and the session keeps its old login and scope; approvals and leases already
invalidated stay invalid. If a failure leaves auth state uncertain, the
session cannot resume writes under its old authority. A clone fallback is allowed
only if documented and ledger-linked, preserves accumulated budget/rate/storage
accounting, and never turns renewal into a fresh grant. A new session id is not
permission to reset spent budget or revive an expired/stopped/unrecordable scope.
DOM/editor state cannot be claimed preserved merely by reopening old page URLs.

Rotation detection is advisory: a seeded session's refresh/login bounce followed
by an unauthorized identity response can suggest renewal. It does not infer
identity from DOM appearance, make an automatic login request, modify scope, read
the operator browser automatically or authorize reseeding.

## Validation

The first increment covers fingerprint warnings in create/status without values,
strict metadata/legacy file round trips, malformed/oversized/unknown fields,
partition refusal, private/no-follow files, source-context metadata and provider
warning-domain tests. CDP extraction (P1-6c) is qualified with receiver-independent
canaries: fake-client suites for default vs incognito context selection, explicit
multi-context selection, tab matching, tab-context-only cookie reads, domain
filtering, seed mapping, provenance and the loopback/non-redirecting guards, plus
the exclusive-0600 write round trip through the shared strict normalizer.

Live reseed qualification additionally needs same-id auth recovery (or an explicitly
documented accounting-preserving clone), unchanged pages/ledger where claimed,
cross-tenant/API-principal refusal, stale/concurrent context changes, in-flight
request/response races, critical-write failures, old-token/lease invalidation,
retained old/new secret redaction and no replay after transport loss. Live
Vinted/Google verification remains pending operator verification.
