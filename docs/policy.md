# Policy

AgentBrowser's operator decisions — approval outcomes, egress exceptions, capability grants —
live behind one seam ([ADR-024](adr/024-server-policy-engine-cedar.md)). Without configuration
they come from today's environment variables; with a **policy file** they come from a Cedar
policy document you control. [TD-BROWSER-15](td/TD-BROWSER-15-server-policy-engine.md) is the
implementation plan.

## Start here: the secure starter policy

An opinionated, deny-leaning policy file ships with the repository:
[`examples/policy/secure-starter.json`](https://github.com/anvai-labs/agentbrowser/blob/develop/examples/policy/secure-starter.json).
Copy it, then loosen it deliberately for each tenant.

```sh
cp examples/policy/secure-starter.json /etc/agentbrowser/policy.json
AGENTBROWSER_POLICY_FILE=/etc/agentbrowser/policy.json agentbrowser-server
agentbrowser policy-check request 10.1.2.3    # denied by operator.no-private
```

### How decisions are made

```mermaid
flowchart TB
    subgraph egress [Network request]
      E[address] --> F{floor}
      F -- metadata --> X1[denied: floor.metadata]
      F -- public --> P[allowed: floor.public]
      F -- loopback / private --> C{Cedar exception?}
      C -- a permit, no forbid --> P2[allowed: the permit's id]
      C -- otherwise --> X2[denied: the forbid's id, or default]
    end
    subgraph action [Page action]
      A[act] --> K[classify effect<br/>approvalRules, else read / unknown]
      K --> D{Cedar act + act.unattended}
      D -- both permitted --> OK[runs]
      D -- act only --> AP[APPROVAL_REQUIRED]
      D -- act denied --> NO[POLICY_DENIED]
    end
```

| Rule of the engine | Consequence |
| --- | --- |
| The floor decides public traffic and blocks metadata | no policy can grant past it; Cedar only grants *exceptions* |
| Any matching `forbid` wins | the starter's guard rails are explicit forbids, so a broader permit cannot undo them |
| Nothing matched means denied | the starter still names its decisions, so `rulesMatched`, audit and `policy-check` say *why* |
| Effects come from your `approvalRules`, never from page text | clicks, typing and key presses are `unknown` unless a rule classifies the control |

### What the starter decides, and why

| Area | Decision | Rule id | Why |
| --- | --- | --- | --- |
| Public web | allowed | `floor.public` | Browsing is the product. `operator.public-egress` only marks the intent; no permit is needed. |
| Loopback (`127.0.0.1`, `::1`, `localhost`) | **denied** | `operator.no-loopback` | A page could reach the service itself or local admin ports (SSRF). |
| Private networks (`10/8`, `192.168/16`, …) | **denied** | `operator.no-private` | A hostile page could pivot into your LAN or VPC. |
| Reads, local writes, unclassified actions (click, type, press) | allowed | `operator.act.low-risk` | The normal agent loop; nothing can classify page controls generically. |
| Actions your `approvalRules` classify as transaction, account-security, external-message or destructive | **owner approval** | `operator.act.high-risk-*` | Money, credentials, messages and deletions need a human. |
| Headed sessions | allowed | `operator.capability.headed` | A visible window on the server host adds no new reach. |
| Seeding cookies into a session | allowed | `operator.capability.cookie-seed` | The operator supplies them; it is the supported login path. |
| Exporting session cookies | **denied** | `operator.capability.no-cookie-export` | Credentials should never leave a session. |
| Cookie handoff from the operator browser | **denied** | `operator.capability.no-cookie-handoff` | Opt in per domain, never wholesale. |
| Service workers | **denied** | `operator.capability.no-service-workers` | Their requests bypass the egress choke point ([ADR-019](adr/019-explicit-service-worker-opt-in.md)). |
| Downloads | **denied** | `operator.capability.no-downloads` | Writes page-chosen bytes to the server's disk. |
| CDP attach to the operator browser | **denied** | `operator.capability.no-cdp-attach` | It shares the operator's real profile (the floor refuses it first). |

`unknownRisk` has no effect with a policy file; the Cedar rules decide `unknown`.

### Classify your risky controls

Approval only engages once a rule says what a control *is*. Add one entry per control to
`approvalRules`. Matching is exact on `hostname`, `action`, `role` and `name`, and the first
matching rule wins:

```json
{ "id": "shop-place-order", "hostname": "shop.example.com", "name": "Place order", "effect": "transaction" }
```

That click now needs owner approval, while every other click on the site runs. This is pinned
by `packages/api/src/policy-file-approval-rules.test.ts`.

| Rule field | In a policy file |
| --- | --- |
| `effect` | classifies the control; the starter's high-risk rules then require approval |
| `decision` (`allow` / `required` / `deny`) | acts **only** through a policy keyed on `context.matchedRule == "<id>"`; a decision no policy reads **refuses startup** rather than being ignored |
| `id` | must be valid and unique (startup refuses otherwise); it becomes `context.matchedRule` |

### Loosening it, one tenant at a time

| Step | What to do |
| --- | --- |
| 1 | Narrow the starter's `forbid` with `unless { … }`. A permit alone cannot beat a matching forbid. |
| 2 | Add a `permit` with the same condition. Each entry needs a `ruleId` that matches its `@rule`. |
| Tenants | exist only with API keys. Without keys the deciding tenant is `Tenant::"local"`, the parent of every session. |

| Goal | Narrowed forbid + permit condition |
| --- | --- |
| Tenant `qa` may download files | `principal in AgentBrowser::Tenant::"qa"` on `downloads` |
| Tenant `qa` may test a local app | `principal in AgentBrowser::Tenant::"qa"` on `request.loopback` |
| Everyone may reach one internal subnet | `context has ip && context.ip.isInRange(ip("10.20.0.0/16"))` on `request.private` (add a tenant clause to scope it) |
| Cookie handoff for one site | `context.domain == "example.com"` on `cookie.handoff` |

### Verify before and after every change

| Check | Command |
| --- | --- |
| A specific request | `agentbrowser policy-check request <host-or-ip>` |
| The loaded policy and per-capability decisions | `GET /v1/policy` (or the read-only `policy` MCP tool) |
| The file loads | start the server: an invalid document, a reserved rule namespace or failed strict Cedar validation **refuses startup** |
| The starter's decisions and recipes | `packages/policy-engine/src/secure-starter.test.ts` (it also proves the downloads and subnet recipes) |

## The policy file

Set `AGENTBROWSER_POLICY_FILE=/path/to/policy.json` and the server loads the document at startup
and never reads the policy-bearing environment variables again — combining the two is a startup
refusal that names every conflict. The document carries:

- `version` — `agentbrowser-policy/v1`, or `agentbrowser-policy/v2` for the [newer form](#version-2-allow-ask-or-refuse).
  This list describes version 1.
- `baseline` — `agentbrowser:baseline/v1` for a generated document, or `none` for a fully
  hand-written one (the server then warns that no public-egress permit exists — advisory only,
  since the floor permits public egress by default).
- `unknownRisk` — `allow` (default) or `required`. Kept for the export round trip; with a file the
  Cedar rules decide `unknown` actions.
- `approvalRules` — the approval rules, exactly as `AGENTBROWSER_APPROVAL_POLICY` accepts them;
  they classify each action's effect before Cedar decides.
- `policies` — the Cedar policy set: `{key, ruleId, cedar}` entries.
- `limits` — `extractMaxBytes` and `maxResponseBytes`, replacing the embedder options.

Every startup refusal is loud, never a silent ignore: an invalid document, an unknown `limits`
key, a `Tenant` literal other than `local` while no API keys are configured (found anywhere in
any policy, conditions included), a key tenant named `local` (reserved), or any policy Cedar's
strict validation refuses.

### Migrating: `policy export`

```sh
agentbrowser-server policy export > policy.json
```

writes the document for **today's environment configuration** — loopback, CIDR exceptions,
approval policy — parsed exactly as the service parses it. Operators migrate by generating, not
hand-writing. Invalid configuration fails with the same startup messages.

> **The export carries the response cap in `limits`.** `AGENTBROWSER_MAX_RESPONSE_BYTES` maps
> to the document's `limits.maxResponseBytes` automatically (and a malformed value fails with
> the startup message). Only limits that were never env-configured — e.g. `extractMaxBytes` —
> need adding by hand after generating; without them the file's defaults apply.

### Worked example: retiring the deprecated env vars (Homebrew deployment)

The scenario this exists for: a brew upgrade regenerates the launchd plist, silently dropping
every custom `AGENTBROWSER_*` override except the ones the formula itself sets. A policy file
under `/opt/homebrew/etc` survives upgrades untouched; only the one
`AGENTBROWSER_POLICY_FILE` pointer needs to survive in the plist.

Say today's deprecated configuration is:

```sh
AGENTBROWSER_ALLOW_LOOPBACK=1                       # loopback block disabled server-wide
AGENTBROWSER_ALLOWED_CIDRS=192.168.1.0/24,10.8.0.0/16  # private-range exceptions
AGENTBROWSER_MAX_RESPONSE_BYTES=33554432               # 32 MB response cap
```

**1. Generate and complete the document** (run with the old env still set, so the export sees
it):

```sh
mkdir -p "$(brew --prefix)/etc/agentbrowser"
AGENTBROWSER_ALLOW_LOOPBACK=1 \
AGENTBROWSER_ALLOWED_CIDRS=192.168.1.0/24,10.8.0.0/16 \
AGENTBROWSER_MAX_RESPONSE_BYTES=33554432 \
  agentbrowser-server policy export \
  > "$(brew --prefix)/etc/agentbrowser/policy.json"
```

Then edit the file: add the `limits` object the export omits, and — strongly recommended —
replace the export's blanket `env.allow-loopback` permit with a scoped rule so loopback reaches
only the hosts that actually need it (the floor's `forbid` stays in effect for everything else):

```json
{
  "version": "agentbrowser-policy/v1",
  "baseline": "agentbrowser:baseline/v1",
  "unknownRisk": "allow",
  "approvalRules": [],
  "limits": { "maxResponseBytes": 33554432 },
  "policies": [
    {
      "key": "operator.loopback-local-dev#1",
      "ruleId": "operator.loopback-local-dev",
      "cedar": "@rule(\"operator.loopback-local-dev\") permit(principal, action == AgentBrowser::Action::\"request.loopback\", resource) when { principal in AgentBrowser::Tenant::\"local\" };"
    },
    {
      "key": "env.allowed-cidrs#2",
      "ruleId": "env.allowed-cidrs",
      "cedar": "@rule(\"env.allowed-cidrs\") permit(principal, action == AgentBrowser::Action::\"request.private\", resource) when { context has ip && (context.ip.isInRange(ip(\"192.168.1.0/24\")) || context.ip.isInRange(ip(\"10.8.0.0/16\"))) };"
    },
    {
      "key": "env.block-private#3",
      "ruleId": "env.block-private",
      "cedar": "@rule(\"env.block-private\") forbid(principal, action == AgentBrowser::Action::\"request.private\", resource) unless { context has ip && (context.ip.isInRange(ip(\"192.168.1.0/24\")) || context.ip.isInRange(ip(\"10.8.0.0/16\"))) };"
    },
    {
      "key": "env.capability.default#4",
      "ruleId": "env.capability.default",
      "cedar": "@rule(\"env.capability.default\") permit(principal, action in [AgentBrowser::Action::\"cdp.attach\", AgentBrowser::Action::\"downloads\", AgentBrowser::Action::\"serviceWorkers\", AgentBrowser::Action::\"cookie.seed\", AgentBrowser::Action::\"cookie.export\", AgentBrowser::Action::\"session.headed\", AgentBrowser::Action::\"cookie.handoff\"], resource);"
    }
  ]
}
```

(Keep the `env.approval.*` rules the export emitted if you use approval classification; they are
omitted here only for brevity. Without API keys only `Tenant::"local"` may appear — see the
per-tenant pattern above for the keyed form.)

**2. Validate before switching** — `policy check` (or shadow mode, below) confirms the document
decides what you expect while the legacy env still governs.

**3. Point the service at it and drop the deprecated vars.** On Homebrew, `brew services`
regenerates the launchd plist from the formula on every start — hand-editing the plist does not
survive that. Two durable mechanisms, both outside the plist:

- Since the tap's formula revision accompanying 1.27.3, the service stanza itself sets
  `AGENTBROWSER_POLICY_FILE=$(brew --prefix)/etc/agentbrowser/policy.json` and the install
  writes a default document there once (never clobbered) — nothing to configure.
- Non-policy env (API keys, operator-key path, login browser) belongs in brew's native
  user-override file, which `brew services` re-applies to every generated plist:
  `~/.homebrew/services/agentbrowser.env` (`KEY=value` lines; see `brew services --help`).

Note the combination rule: `AGENTBROWSER_POLICY_FILE` together with any policy-bearing
variable is a **startup refusal**, so a stale `AGENTBROWSER_MAX_RESPONSE_BYTES` or
`ALLOWED_CIDRS` line left in the override file fails loudly rather than half-applying —
remove the policy-bearing entries when you adopt the file.

```sh
# Remove policy-bearing lines from the override file, keep secrets:
grep -v '^AGENTBROWSER_\(MAX_RESPONSE_BYTES\|ALLOW_LOOPBACK\|ALLOWED_CIDRS\|APPROVAL_POLICY\)=' \
  ~/.homebrew/services/agentbrowser.env > /tmp/ab.env && mv /tmp/ab.env ~/.homebrew/services/agentbrowser.env
brew services restart agentbrowser
```

Check the startup banner (it prints the loaded policy version) and `agentbrowser policy` for the
active summary — with a file loaded it prints the document hash. Restart the service again to
confirm the configuration survives regeneration; upgrades never touch any of it.

## Version 2: allow, ask or refuse

A policy with `"version": "agentbrowser-policy/v2"` can refuse every site that it does not list, and can send any
decision to the operator. Version 1 files keep working and keep their meaning.

Every action has a second one that ends in `.unattended`:

| Permitted | Outcome |
| --- | --- |
| `downloads` and `downloads.unattended` | allowed |
| only `downloads` | the operator is asked |
| not `downloads` | refused |

- **The actions** are `connect`, `connect.loopback`, `connect.private`, `act`, `cdp.attach`, `downloads`,
  `serviceWorkers`, `cookie.seed`, `cookie.export` and `session.headed`. `cookie.handoff` has no second one: the
  operator always decides about a copy of their sign-in.
- **`unlistedSites`** is required: `allow`, `ask` or `deny`. It decides about a public address that no `connect` rule
  speaks about.
- **Local addresses need their own rule,** `connect.loopback` for this machine and `connect.private` for the local
  network. A rule for a name never lets that name lead there. Both also obey a `connect` rule that forbids.
- **A name in your network** is first asked about as a name. With `"unlistedSites": "deny"` it therefore needs a
  `connect` rule for the name and a `connect.private` rule for its address. That second rule needs the
  `.unattended` action too: the operator can be asked about an address itself and about `localhost` names, but not about
  where another name leads, because that can change after they said yes.
- **Parts of a page count too.** With `deny` or `ask`, also list the other hosts that a site loads scripts, styles and
  pictures from. Only an address that the agent opens or downloads itself is asked about. Anything else
  that is not listed just fails, and so does a redirect to it.
- **Without somebody to ask,** "ask" means refuse. Set `AGENTBROWSER_GRANTS_FILE`, see
  [approving actions yourself](operations.md#approving-actions-yourself). Sessions with a scope, and bounty
  sessions, are never asked about addresses.
- **Approval rules** only say what a control is, so they have no `decision`. There is no `unknownRisk` either.

This rule opens one site without questions, and the next one asks first:

```cedar
@rule("operator.shop")
permit(principal, action in [AgentBrowser::Action::"connect", AgentBrowser::Action::"connect.unattended"], resource)
when { context has host && context.host == "shop.example.com" };

@rule("operator.ask-mail")
permit(principal, action == AgentBrowser::Action::"connect", resource)
when { context has host && context.host == "mail.example.com" };
```

[`examples/policy/listed-sites.json`](https://github.com/anvai-labs/agentbrowser/blob/develop/examples/policy/listed-sites.json)
is a complete file that refuses unlisted sites.

To convert a version 1 file:

```sh
agentbrowser-server policy migrate policy.json > policy-v2.json
```

It renames the actions in each rule and keeps the conditions. Before it writes anything, it asks both versions the same
questions, built from the values in your rules, and stops if an answer differs. Of a large policy it asks a sample, and
that can take a minute or more. Comments in the Cedar text are lost. A
rule that names actions inside `when` or `unless` must be rewritten by hand first.

## The Cedar schema

This is the schema of version 1, the versioned contract `CEDAR_SCHEMA` (`agentbrowser-cedar/v1`) in
`@agentbrowser/protocol`. Version 2 has `CEDAR_SCHEMA_V2`, where the same facts are known about each action. Its actions are the decision seam's actions:

- `request` — asked for **every** destination the floor and the exception actions admit. Only a
  `forbid` has an effect: with no matching rule the destination stays reachable, so no permit is
  needed to browse. A `forbid` written without naming an action (`forbid(principal, action,
  resource)`) covers `request` too.
- `request.loopback`, `request.private` — the **exception actions**: the only way an operator can
  let traffic reach loopback or private addresses. Like `request`, they carry `phase`, `target`,
  `addressClasses` (a **set**: an address can be `loopback` and `private` at once, `::1` is), and
  optional `host` (the hostname the request named, in both phases) and `port`. A loopback address
  is decided by `request.loopback` alone, so one permit covers `localhost` on IPv4 and IPv6.
  `request.private` also carries one normalized `ip` — the server asks once per private source (the
  address as written and each private IPv4 it embeds) and **every** source must be covered.
- `act`, `act.unattended` — whether a classified action may run, and whether it may run
  unattended. They carry `effect`, `matchedRule` (the first matching approval rule's id, or
  `rule-<index>`, or `none`), and optional `tenantId`, `hostname`, `action`, `role`, `name`.
  `hostname` is spelled like `host` above. `role` and `name` come from the page: use them to
  restrict, never to grant.
- The capabilities — `cdp.attach`, `downloads`, `serviceWorkers`, `cookie.seed`,
  `cookie.export`, `session.headed` — carrying `tenantId`.

Entities: `Tenant`; `Session in [Tenant]`; `Host`. The session's parent is the deciding tenant —
with API keys, the caller's **authenticated** tenant; without keys, the implicit
`Tenant::"local"` whatever a caller claims. A caller-supplied `tenantId` in a policy-check
request never overrides it.

A policy whose conditions Cedar proves always false — usually a misspelled attribute behind
`has`, but also `when { false }` — **refuses startup** with its key. A misspelled *value*
(`context.phase == "resolvd"`) cannot be detected; confirm a rule with `policy check`.

### One local port

Each destination is asked about twice, by name and then by resolved address, so key the rule on
`host` and `port`, which are the same both times. `host` is lowercase, with no trailing dot and
no brackets around an IPv6 address:

```cedar
@rule("operator.dev-server")
permit(principal, action == AgentBrowser::Action::"request.loopback", resource)
when { context has port && context.port == 3000 };
```

**Limit:** without an engagement scope, the browser itself follows a redirect that answers a
`POST`, `PUT` or `PATCH`, and that next destination is **not** checked. A page you allow can
therefore send such a request to a local port you did not open. See the
[threat model](threat-model.md).

### The per-tenant pattern

```cedar
@rule("operator.loopback-qa")
permit(
  principal,
  action == AgentBrowser::Action::"request.loopback",
  resource
)
when { principal in AgentBrowser::Tenant::"qa" };
```

Only authenticated tenants exist as principals — that is the keys-only rule: without API keys
only `Tenant::"local"` exists, and the loader refuses a document naming any other tenant.

### `@rule`, `@internal` (`@reason` reserved)

Every policy carries a `@rule("<id>")` annotation that must match the document's `ruleId` — it is
the id reported in decisions, audit and `rulesMatched`. `floor.*`, `default.*` and `engine.*` are
reserved namespaces; `env.*` requires a baseline, so it is reserved for generated documents by
convention (a hand-written document that sets a baseline can technically carry one — don't).
`@internal` marks a policy whose deciding id stays confidential: the decision stands, but it
reports as `operator.policy` with no reason. `@reason` is reserved for per-decision reason text
and is not read yet.

## `policy check`

```sh
agentbrowser policy-check request example.com
agentbrowser policy-check request 10.1.2.3
agentbrowser policy-check request localhost --port 3000
agentbrowser policy-check act --effect transaction --hostname bank.example
```

or `POST /v1/policy/check`, or the read-only `policy` MCP tool, or the SDK's
`client.policyCheck()`. `connect` means the same as `request`, with either version. A `request` question is about port 443 unless you name another. Answers come by **enumeration, never DNS resolution**: an IP literal is
classified and answered exactly as enforcement would answer it; a hostname passes the name-level
rules (metadata names are floor-denied; `localhost` answers by name) and then gets one answer per
class set — the public set is decided, and the loopback/private sets honestly answer
*depends on the resolved address*. 
An answer with `approval: "operator"` needs a person: AgentBrowser asks the operator when it happens, and they have
the last word. `allowed` is what the rules say without them. It is set where a version 2 rule asks, for page actions that need approval where
human approvals are on, for local addresses, downloads, service workers and cookie export that no rule speaks about
in the `local` profile, and for every permitted cookie handoff. In the
`hosted` profile the check answers what it refuses, but not that a click is refused once a session may be signed in.
The check knows no session or page, so it cannot
see approvals already given, a session's own limits, that sessions with your sign-in ask about more, that `fetch`
asks unless it only reads, or that an action which names no control asks when a rule holds back a named one.

`GET /v1/policy` summarizes the loaded policy — version,
limits, and one decision per capability "for a default session of the caller's tenant". Both
routes are rate-limited per tenant.

## Changing it while the service runs

Replace the policy file, then load it. Write a new file and rename it over the old one, so that nobody reads half of it.

```bash
# in the local profile
agentbrowser --operator-key-file operator.keys operator policy-reload
# everywhere else, with AGENTBROWSER_POLICY_ADMIN_KEY_FILE set
agentbrowser operator policy-reload --admin-key-file policy-admin.key
```

- **New sessions** get the new policy.
- **Open sessions** must satisfy it as well as every policy that they had before. So a change can take something away
  from them at once, and never gives them more, not even what an earlier change took away. Close a session and open a
  new one for that, or approve single requests where human approvals are on.
- **A file that is not valid** changes nothing. The answer says what is wrong with it.
- **Some things cannot be taken back** from an open session: a visible window, service workers, cookies it was given,
  and an attached browser. `outdated` in the answer counts the sessions that still have them although a new
  session could not, or only after you said yes, and those that cannot
  follow a new `maxResponseBytes`: only sessions that route their requests can. `egressEnforcement` in a session's
  details ends in `routed` for these. Close the others to end that.
- **Connections** that the policy no longer allows are cut in sessions that use the
  [gateway](operations.md#connections-through-a-gateway). In others, only new requests are refused.
- **Approvals** that were given before the change no longer count in open sessions, a lease included. Only those for an
  address still do, and the new policy can refuse that address.
- **An action that was waiting** while the policy changed is refused with `policy.reloaded`. Send it again.
- After 16 different policies, close the oldest sessions before you load another one.

`policyChain` in a session's details lists the policies that it follows, and `documentIdentity` in `GET /v1/policy` says
which file is loaded. The service does not watch the file, and `SIGHUP` still stops it.

## Shadow mode

`AGENTBROWSER_POLICY_SHADOW=1` (without a file) evaluates the document this environment would
generate alongside the legacy decisions: **legacy decides**, divergences are logged at `warn`
with both rule ids, and a failure in the shadow never affects the decisions. Use it to preview a
migration. `/health` reports the authorizer's health as a boolean only.

## What a refused agent is told

Blocked navigations, redirects and downloads name the `rule` that decided, over REST, MCP and the CLI.
For a blocked address there is also a fixed sentence, `remedy`: who can allow it, and with which
setting, or that nothing can. MCP errors also say whether the same call is worth repeating
(`retryable`).

For destinations the rule is the check that refused, such as `blockLoopback` or `requestForbidden`,
not the id of your `forbid`; use `policy check` to find that. Other refusals name your rule's id,
and an `@internal` rule shows only as `operator.policy`.

## The floor

The safety floor is not policy and cannot be granted away by any document:

- cloud metadata endpoints are blocked, including every embedded form of their addresses
  (`floor.metadata`);
- AgentBrowser's own API port, the operator's Chrome debugging port and the TCP port of a local
  ClamAV daemon are blocked on every address of this machine (`floor.self`), so a loopback or LAN permit never lets a page drive the
  service. The floor knows only this machine's addresses and the port it listens on. In a
  container or VM it does not recognize the host's addresses, **even on the same port**, and it
  cannot know a different published port: do not permit those addresses, or forbid that port on
  `request` yourself. A session **attached** to your own Chrome is checked
  only on the navigations an agent asks for, so a redirect, a click or a page script can still get
  there;
- uploads never include AgentBrowser's own key, policy, journal, engagement or login-profile files,
  or `/proc`, `/sys` and `/dev` (`floor.upload`); `AGENTBROWSER_UPLOAD_ROOTS` narrows uploads
  further (`operator.upload-roots`);
- downloads are saved to disk only inside `AGENTBROWSER_DOWNLOAD_ROOTS`, and never into those same
  places (`operator.download-roots`);
- the fixed Cephalon refusals — CDP attach admission, delegated-operator and operator-only
  routes — carry their own `floor.*` rule ids (`floor.cdp.*`, `floor.delegated.operator`);
- a spend-exhausted engagement scope denies under its own scope ids.

One statement to internalize: **browser traffic is not DNS-pinned**. The floor and the exception
actions are evaluated against the addresses the engine resolves and connects to; a hostname that
resolves differently between the check and the connect is caught by the per-request choke point,
not by a name-to-address promise.

The deprecated environment variables (`AGENTBROWSER_ALLOW_LOOPBACK`, `AGENTBROWSER_ALLOWED_CIDRS`,
`AGENTBROWSER_APPROVAL_POLICY`, `AGENTBROWSER_MAX_RESPONSE_BYTES`) still work and warn; the
[operations reference](operations.md#configuration) classifies every variable.
