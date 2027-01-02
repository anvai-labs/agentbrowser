# ADR-037: One Configuration File with Local and Hosted Profiles

**Status:** Accepted (2027-01-01); built, except for the defaults that 2.0 switches (section 4)
**Related:** [ADR-024](024-server-policy-engine-cedar.md) (policy document),
[ADR-026](026-policy-reload-without-restart.md) (reload), [ADR-035](035-session-egress-gateway.md)
(gateway), [ADR-036](036-grants-and-roles.md) (grants)

## Context

The service is configured by several dozen environment variables, read in several places. Two
deployments with different needs share one set of defaults: an operator on their own machine, and a
hosted service. The operator on loopback must therefore choose between broad switches, such as allowing
all loopback traffic, and no access at all.

## Decision

### 1. One file, one loader

One validated configuration file, read by one `loadConfig()`. The loader also maps today's variables.

- A variable that disagrees with the file stops startup and names both.
- Variables that carry policy are stricter, as in ADR-024 section 4: with a policy document loaded, any
  of them stops startup, even one that agrees.
- Unknown fields are refused. A setting that cannot be enforced is never ignored.
- Secrets are never in the file, only paths to files that hold them.
- `config check` validates a file and prints the effective settings without starting the service.

### 2. Two profiles set the defaults

A profile is a starting point; the file can change what it sets, except the floor. In `local`, when no
rule matches:

| Allow | Ask | Deny |
| --- | --- | --- |
| public browsing, reading, ordinary clicks on sites without a login | loopback and LAN, uploads, downloads, cookie export, service workers, high-risk effects, unclassified changes while logged in | the floor: metadata services, AgentBrowser's own ports, its own secrets |

"Logged in" is a fact about the session, never a guess from page text: cookies were seeded or handed
off, the profile is attached, or a password was filled on that site.

`local` serves one tenant on a loopback bind; startup refuses it otherwise.

`hosted` asks nobody about these: what `local` would ask about is refused unless a rule allows it. Where a rule itself
wants an approval, the operator is asked if grants are configured. Otherwise it is refused, because with a token the
agent would only be asking itself. `AGENTBROWSER_HOSTED=true` keeps its older, narrower meaning in 1.x.

### 3. Policy document version 2

- A `connect` action over host and port, with default-deny available: `unlistedSites` says what happens to a public
  address that no rule speaks about.
- `connect.loopback` and `connect.private` stay separate (changed while building it). With one action for every
  address, a rule for a site's name would also allow that name to lead to this machine.
- Every action can be allow, ask or deny, through the same pair ADR-024 uses for `act` and
  `act.unattended`.
- Version 1 files keep loading with their present meaning. `policy migrate` converts one, and the
  differential oracle compares both on the same questions before the new file is used.

### 4. 1.x adds, 2.0 switches

In 1.x the file, the profiles and version 2 are opt-in, and a deployment that changes nothing behaves
as before. 2.0 makes `local` the default on loopback binds, turns the gateway on, requires the browser
sandbox on Linux, and stops granting downloads, cookie export and service workers without a rule. It
removes the four older policy variables and the API key acting as operator. A migration guide and a
release candidate come first.

## Consequences

- One place to read what a deployment allows, and one command to check it.
- Startup stops on contradictions that used to be resolved by reading order.
- Two policy versions and two ways to configure exist until 2.0.

## Alternatives considered

- **More variables:** each new one adds a combination nobody tests.
- **Changing defaults in 1.x:** would stop working deployments without warning.
- **One strict default for everyone:** on a personal machine people would turn it off as a whole.
