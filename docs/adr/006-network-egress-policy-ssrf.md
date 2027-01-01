# ADR-006: Network Egress Policy Boundary and SSRF Defense

**Status:** Accepted
**Context:** 2025-01-23
**Superseded by:** N/A ([ADR-035](035-session-egress-gateway.md) adds the gateway sketched below; not implemented yet)

## Context

AgentBrowser executes code from untrusted pages (JavaScript) and interacts with untrusted destinations (arbitrary websites). This creates several attack vectors:

1. **SSRF (Server-Side Request Forgery)**: Pages can trigger requests to internal resources
2. **DNS rebinding**: DNS responses change between resolve and connect
3. **Redirect chains**: Redirects can bypass initial checks
4. **Data exfiltration**: Exfiltrate data to attacker-controlled domains
5. **Resource exhaustion**: Infinite redirects, huge files, decompression bombs

The system must enforce network policy at a choke point where all outbound traffic passes.

## Decision

**All network access passes through a single enforceable policy boundary with SSRF defenses.**

### Explicit local operator attachment exception

The opt-in [operator CDP lane](../spec/design/operator-cdp-attach.md) is outside the
full egress-containment guarantee above. It requires an independently configured
loopback endpoint and `AGENTBROWSER_CDP_ALLOW_UNENFORCED_EGRESS=true`, loopback API
listener/client, mandatory bearer authentication for a single trust domain, and a dedicated non-daily Chrome profile.
Hosted, multi-tenant and delegated use refuse. Defaults remain unchanged.

Only initial explicit agent navigation URLs, and the addresses they resolve to, are preflight
checked. Redirects,
subresources, workers, page scripts, clicks/forms, downloads and operator activity
remain outside containment; authenticated profile data can leave through those paths.
Create/get/list carry fixed warnings and `egress: navigation_preflight_only` diagnostics.
Without the startup acknowledgement, refuse before connecting. This exception does not
claim that a warning alone enforces policy or that the dedicated profile is attested.

### Core principles

1. **Allowlist by default**: Only explicitly allowed hosts can be accessed
2. **Choke point enforcement**: Single place where all requests are checked
3. **Layered defense**: IP validation + host validation + redirect limiting
4. **Credential injection**: Scoped credentials injected only at boundary
5. **Fail closed**: Policy violations block the request and log

### Default policy

```json
{
  "allowedHosts": ["*"],  // Can be restricted per session
  "blockedHosts": [],
  "allowedIpRanges": ["0.0.0.0/0"],  // Can be restricted
  "blockedIpRanges": [
    "127.0.0.0/8",        // Loopback
    "10.0.0.0/8",         // RFC1918
    "172.16.0.0/12",      // RFC1918
    "192.168.0.0/16",     // RFC1918
    "169.254.0.0/16",     // Link-local
    "224.0.0.0/4",        // Multicast
    "::1/128",            // IPv6 loopback
    "fc00::/7",           // IPv6 private
    "fe80::/10"           // IPv6 link-local
  ],
  "blockMetadata": true,   // Cloud metadata endpoints
  "maxRedirects": 10,
  // maxResponseBytes (response-size caps) is spec'd but unwired; the
  // shipped per-session download cap is maxDownloadBytes (10 MB default).
  "allowDownloads": false
}
```

## Consequences

### Positive
- **SSRF defense**: Cannot access internal resources by default
- **Data exfiltration prevention**: Blocks unauthorized endpoints
- **Resource protection**: Limits on bytes, redirects, file sizes
- **Auditability**: Every request checked and logged

### Negative
- **Restricted functionality**: Can't access all sites by default
- **Configuration burden**: Must explicitly allow needed hosts
- **Compatibility**: Some sites require complex redirect chains
- **Body-bearing requests bypass response inspection** (added 2026-09-12): the shipped choke point (see "Chromium implementation" below) validates the request target, then re-issues the request via Playwright's `route.fetch()` and re-serves the result via `route.fulfill()` so it can inspect the response (redirect-hop target, size caps) before the page sees it. This re-issue does not preserve request bodies with the byte-for-byte fidelity some upload flows require — confirmed empirically: an S3 presigned-POST multipart upload (a common direct-to-cloud-storage upload pattern) that succeeds when sent natively comes back `400` (signature mismatch) when replayed through `route.fetch()`/`route.fulfill()`. `POST`/`PUT`/`PATCH` requests now skip the fetch/fulfill round-trip and go through `route.continue()` instead, after the same hostname/IP-range verdict check. The SSRF-relevant guarantee (is this request's target allowed) is unaffected; what's given up for these methods specifically is redirect-hop target re-checking and response-size/body-size capping, since `route.continue()` hands the request to the browser's native network stack with no further server-side inspection of the response.
- **Service workers are blocked by default whenever this policy is attached** (see [ADR-019](019-explicit-service-worker-opt-in.md), added 2026-09-13): `context.route()` cannot intercept service-worker-originated requests (a still-open Playwright limitation), so an unblocked service worker would bypass this choke point entirely. `serviceWorkers: 'block'` closes that hole but breaks any destination whose own behavior depends on a real service worker (its contribution to the observed Ashby ATS rejection remains unproven). `allowServiceWorkers` is an explicit, off-by-default per-session opt-out a caller takes to accept that trade-off for one session; see ADR-019 for the full reasoning and consequences.

### Trade-offs
- Security over unrestricted access
- Explicit allowlist over implicit permissions
- Fail closed over fail open

## Rationale

### Why SSRF defense is critical

1. **Cloud metadata**: SSRF to metadata services exposes cloud credentials
2. **Internal services**: SSRF can access internal admin panels
3. **Data exfiltration**: Attacker-controlled domains receive data
4. **Network scanning**: Can map internal network topology

### Why choke point architecture

1. **Single place to enforce**: No bypass via different network paths
2. **Consistent logging**: All requests logged in one place
3. **Performance**: Single policy check is efficient
4. **Debugging**: Easy to see what was allowed/denied

### Why layered defense

1. **DNS rebinding**: IP checked after resolve and after connect
2. **Redirect chains**: Re-check on every redirect
3. **Protocol smuggling**: Only allow http:/https:
4. **Size limits**: Prevent resource exhaustion attacks

### Why allowlist by default

1. **Security**: Unknown hosts are blocked
2. **Compliance**: Data only goes to known endpoints
3. **Cost**: No surprise data transfer to unknown domains
4. **Audit**: Clear record of where data went

### Alternative considered: Request interception only
**Rejected** because:
- Not all browser network paths are interceptable
- Can't guarantee enforcement at browser layer
- Native code paths bypass JavaScript checks
- Not sufficient for hosted multi-tenant security

### Alternative considered: No restrictions (wild west)
**Rejected** because:
- SSRF attacks are trivial
- Data exfiltration is uncontrollable
- Compliance violations
- Unacceptable security risk

## Related Decisions

- **ADR-005**: Ephemeral sessions - complements network isolation
- **ADR-008**: Process isolation - strengthens security boundary
- **Spec Section 14.2**: Network rules and threat model

## Implementation Notes

### Policy enforcement layers

```typescript
// Layer 1: Request resolution
async resolve(hostname) {
  const ip = await dnsResolver.resolve(hostname);

  // Check if IP is blocked
  if (isBlockedIp(ip)) {
    throw new PolicyDeniedError("blocked_ip_range", { ip });
  }

  return ip;
}

// Layer 2: Connection validation
async beforeConnect(hostname, ip) {
  // Re-check IP (DNS rebinding defense)
  const currentIp = await dnsResolver.resolve(hostname);
  if (currentIp !== ip) {
    throw new PolicyDeniedError("dns_rebinding", { hostname });
  }

  // Check host allowlist
  if (!isAllowedHost(hostname)) {
    throw new PolicyDeniedError("blocked_host", { hostname });
  }
}

// Layer 3: Response validation
async afterResponse(request, response) {
  // Check redirect
  if (response.isRedirect()) {
    if (++request.redirectCount > maxRedirects) {
      throw new PolicyDeniedError("max_redirects", { count: request.redirectCount });
    }

    // Re-check redirect target
    await beforeConnect(response.redirectHost, response.redirectIp);
  }

  // Check response size
  if (response.bytesReceived > maxResponseBytes) {
    response.abort();
    throw new PolicyDeniedError("response_too_large", { size: response.bytesReceived });
  }
}
```

### Chromium implementation

```typescript
// In Playwright adapter:
const context = await browser.newContext({
  // Use browser context routing + proxy
  proxy: { server: this.policyProxyServer },
  // Or use request interception (not sufficient alone)
  acceptDownloads: policy.allowDownloads
});

// Policy proxy server validates all requests:
class PolicyProxyServer {
  async request(req) {
    const hostname = parseUrl(req.url).hostname;

    // Layer 1: DNS resolve
    const ip = await this.resolveWithPolicy(hostname);

    // Layer 2: Connect
    await this.validateConnect(hostname, ip);

    // Layer 3: Forward
    return this.forwardRequest(req);
  }
}
```

**As shipped** (`packages/engine-playwright/src/index.ts`, `installEgress()`): the request-interception path was taken, not a real proxy — `context.route('**', ...)`, checking the target via `checkRequest`/`checkResolvedAddresses`, then (for `GET`/`HEAD`/other non-body methods) `route.fetch({ maxRedirects: 0 })` followed by `route.fulfill({ response })` so redirect hops and response size can be checked before the page sees the response. As of 2026-09-12, `POST`/`PUT`/`PATCH` requests take the same target-verdict check but then call `route.continue()` instead of fetch/fulfill — see "Body-bearing requests bypass response inspection" under Consequences above for why. As of 2026-09-13 (ADR-019), the context is also created with `serviceWorkers: 'block'` whenever a request policy is attached, unless the session explicitly sets `allowServiceWorkers: true` — see "Service workers are blocked by default whenever this policy is attached" above.

### Metadata endpoint blocking

```typescript
// Cloud metadata endpoints to block:
const BLOCKED_METADATA_ENDPOINTS = [
  "metadata.google.internal",
  "169.254.169.254",
  "100.100.100.200",  // GCP V2
  // Add other cloud providers
];

async validateMetadataAccess(hostname) {
  if (BLOCKED_METADATA_ENDPOINTS.includes(hostname)) {
    throw new PolicyDeniedError("blocked_metadata_endpoint", { hostname });
  }
}
```

**Implementation note (TD-BROWSER-15 phase 0, ADR-024 §1).** The implemented address set
(`packages/policy/src/ip-address.ts`) is:
- `169.254.0.0/16`, the whole IPv4 link-local range: IMDS, ECS task metadata `169.254.170.2`, EKS
  Pod Identity `169.254.170.23`;
- `100.100.100.200`, Alibaba Cloud (labelled "GCP V2" above, which is a mistake);
- `168.63.129.16`, the Azure wire server;
- `fd00:ec2::/64`, AWS IMDS and Pod Identity over IPv6;
- `fd20:ce::254`, GCP, for IPv6-only instances;
- `fd00:c1::a9fe:a9fe`, OCI over IPv6 (used by cloud-init; Oracle does not document it);
- `fe80::/10`, IPv6 link-local.

Names match `metadata.google.internal`, `metadata.goog` and their subdomains.

IPv4 embedded in IPv6 is decoded and classified as a union with the address's own classes. That
covers:
- NAT64 `64:ff9b::/96`;
- the local-use `64:ff9b:1::/48` under every RFC 6052 layout, and private as a whole. Because
  every layout is read, almost any address here decodes to `0.0.0.0` and classifies as loopback,
  so this prefix is effectively refused (fail-closed by design);
- 6to4 `2002::/16`;
- SIIT `::ffff:0:0:0/96`;
- IPv4-compatible `::/96`, except `::` and `::1`.

Operator CIDR exceptions must cover every source of privateness: the address as written, and each
private IPv4 it embeds.

### Credential injection

```typescript
// Inject credentials only at policy boundary:
async injectCredentials(request, credentials) {
  // Never expose credentials to page JavaScript
  // Inject only in HTTP headers at network layer
  if (credentials.type === "basic") {
    request.headers["Authorization"] = `Basic ${credentials.value}`;
  } else if (credentials.type === "bearer") {
    request.headers["Authorization"] = `Bearer ${credentials.value}`;
  }

  // Never log credentials
  this.logger.debug("credentials_injected", { type: credentials.type });
}
```

### Policy decision logging

```typescript
async logPolicyDecision(sessionId, decision) {
  await eventStore.append({
    type: "policy_decision",
    sessionId,
    timestamp: Date.now(),
    decision: decision.action,  // "allow" | "deny"
    reason: decision.reason,
    url: sanitizeUrl(decision.url),
    hostname: decision.hostname,
    ip: decision.ip,
    ruleMatched: decision.rule
  });
}
```

### Validation criteria

- Cannot access 127.0.0.1 from page JavaScript
- Cannot access cloud metadata endpoints
- Cannot follow >10 redirects (default)
- Cannot download >10MB without explicit permission
- All requests logged with allow/deny
- IP rechecked after DNS rebinding attempt
- Credential injection never exposes values to page
- Can configure per-session allowlist
