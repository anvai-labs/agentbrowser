# ADR-035: A Per-Session Egress Gateway for Destination Control

**Status:** Accepted (2027-01-01); implemented as an opt-in, except for scoped redirects. See [results](#results)
**Related:** [ADR-006](006-network-egress-policy-ssrf.md) (egress policy; its sketched policy proxy
is what this ADR builds), [ADR-008](008-process-container-isolation.md) (OS-level containment),
[ADR-019](019-explicit-service-worker-opt-in.md) (service workers),
[ADR-024](024-server-policy-engine-cedar.md) (who decides),
[ADR-036](036-grants-and-roles.md) (how a destination is approved)

## Context

Policy is enforced by intercepting requests inside the browser (ADR-006, "As shipped"). That lane
sees URLs, methods and bodies, which scoped sessions need, but it has costs:

- page WebSockets are closed under any policy, and server-sent events do not stream;
- each intercepted response is held in memory in full, so large files cannot pass;
- the address that policy checked and the address the browser connects to come from two DNS lookups;
- traffic that interception never sees needs its own closed door (service workers are blocked), and
  outside scoped sessions, redirects after `POST`, `PUT` and `PATCH` are not re-checked (ADR-006).

An operator who wants to say "this agent may reach this host on this port" needs the check where
connections are made.

## Decision

### 1. One loopback proxy per session

Each session gets its own `SessionGateway`: a listener on loopback with random credentials, set as
that browser context's proxy. It serves plain HTTP forwarding and `CONNECT` tunnels, streams with
backpressure, and closes idle connections.

For each connection it asks the same decider as every other lane, resolves the name once, checks
every address, and connects to an address it checked. There is no second lookup.

- **Plain HTTP is authorized per request.** One proxy connection can carry requests for different
  hosts, so an upstream socket is reused only for the host and port it was authorized for. Proxy
  credentials and hop-by-hop headers are stripped.
- **`CONNECT` is decided on host and port only.** Nothing inside the tunnel is visible.
- **Gateway listeners join the own-ports floor**, so a page cannot reach another session's gateway.

### 2. Engines receive a proxy address, never a policy

`EngineSessionOptions` gains an `egressProxy`. Engines do not know what stands behind it, so another
engine can adopt it without new policy code. The listener, pinning and limits live in a new
`packages/egress-gateway`, which takes over `ConnectionAuthority` from the service.

### 3. No silent fallback

The gateway starts before the browser context, and the session is exposed only when both work. If
either fails, both are torn down and creation fails. If the gateway dies later, the session loses its
network; it never connects directly. Closing a session or revoking a grant cuts its open tunnels.

### 4. Every session reports how it is enforced

`egressEnforcement` is one of:

| Value | Meaning |
| --- | --- |
| `none` | no policy is applied |
| `preflight` | only addresses an agent asks to open are checked (attached operator Chrome) |
| `routed` | requests are intercepted in the browser (today's lane) |
| `gateway` | connections are decided and made by the gateway |
| `gateway+routed` | both: the gateway makes connections, and requests are intercepted as well |

- A session with an engagement scope uses `gateway+routed`: the gateway cannot see paths or methods
  inside TLS.
- So does an explicit `maxResponseBytes`, because a gateway cannot measure one response inside an
  encrypted connection.
- `gateway+routed` keeps the limits of interception. WebSockets stay denied there, because the gateway
  cannot apply a path scope to them, and responses are still buffered.

### 5. The ways around a proxy are closed at launch

Chromium is launched so that loopback goes through the proxy too (`<-loopback>`), WebRTC cannot use
direct UDP, and QUIC is off. Flags alone are not evidence: section 7 tests each path.

Headless sessions share one browser process, so these flags also apply to its routed sessions. A
browser that AgentBrowser did not launch cannot receive them: asking for the gateway there is refused.

### 6. An upstream proxy is explicit

An operator may configure an upstream proxy. When only that proxy can resolve names, resolved-address
checks are impossible. That mode is a separate opt-in, and the session reports it.
Otherwise names are looked up and checked here, and the proxy is asked for the checked address. Loopback and
private addresses are always connected to directly.

### 7. Opt-in first, then the default, behind a gate

The gateway ships as an opt-in for launched Chromium. It becomes the default only when a real-Chromium
matrix shows **zero** connections to denied servers, with positive controls proving that each probe
would have been seen:

- WebSocket, server-sent events, redirects of every method, downloads, popups;
- dedicated, shared and service workers; speculative loading and DNS prefetch;
- WebRTC, WebTransport, HTTP/2 connection reuse;
- DNS rebinding, proxy authentication, gateway crash, concurrent sessions.

Page load time and memory must not regress against the routed lane, and an independent adversarial
review must pass.

## Consequences

- WebSockets, server-sent events and large downloads work under a policy in `gateway` sessions.
- A port becomes an enforceable part of a policy for every kind of traffic.
- Connections from several pages of one session share limits; those limits need their own pool,
  because today's are sized for downloads.
- Connection reuse means a tightened policy must also cut existing tunnels, not only refuse new ones.
- Two enforcement lanes exist until 2.0. Contract tests cover each `egressEnforcement` value.

**Not claimed:** OS-level containment (ADR-008), or control over paths, methods and bodies inside TLS.
The gateway does not cover an attached operator Chrome, which AgentBrowser did not launch.

## Alternatives considered

- **Keep only interception:** cannot stream, cannot pin addresses, and needs a new closed door for
  each kind of traffic it does not see.
- **One shared proxy for all sessions:** sessions would be told apart only by credentials, and one
  failure or limit would affect all of them.
- **Decrypting TLS in the gateway:** would restore path control, but it puts a private certificate
  authority and every secret in our process, and changes what sites see.
- **Firewall rules:** need administrator rights and differ per system. They remain the right outer
  layer for hosted deployments (ADR-008).

## Results

Measured 2027-01-02 on the service as it is started, gateway on and off in turn, 15 sessions each, run twice with
the same outcome. Middle values of the first run; the memory is one reading of each. All without windows, where
sessions share a browser. A session with a window starts its own, so there the gateway adds little to creating one.

| | Requests routed through Playwright | Gateway |
| --- | --- | --- |
| Small page | 9 ms | 8 ms |
| Page with 80 images | 84 ms | 77 ms |
| Page with a 5 MB script | 77 ms | 21 ms |
| Creating a session | 3 ms | 44 ms |
| Browser memory, 8 sessions | 1,078 MB | 1,061 MB |

Browsers with a window read the WebRTC setting under another name than those without one. Until both names were
set, WebRTC passed by the gateway there. The tests now run with windows too, on a virtual screen in CI. They use
Playwright's Chromium. Chrome 159 for Linux was checked by hand, and nothing passed by the gateway.

A window that a person opens with Ctrl+N belongs to no session, and connected directly. Such windows now have no
network.
