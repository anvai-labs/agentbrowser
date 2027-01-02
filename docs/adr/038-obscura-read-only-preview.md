# ADR-038: Obscura as a Read-Only Preview

**Status:** Accepted (2027-01-02); implemented, off unless the operator turns it on
**Related:** [ADR-010](010-rust-engine-gated-by-benchmarks.md) (when to adopt another engine),
[ADR-013](013-headed-sessions-and-walled-logins.md) (no disguise), [ADR-035](035-session-egress-gateway.md) (gateway)

## Context

[Obscura](https://github.com/h4ckf0r0day/obscura) is a browser engine written in Rust that needs much less
memory than Chromium ([benchmarks](../benchmarks.md#browser-memory)). It was kept out of the service because rules could not be enforced: stylesheets and modules are loaded without asking whoever
controls the browser, and pages that were asked about did not load.

The session gateway changes that, since it does not depend on the browser asking.

## Decision

### 1. A session can ask for it by name

`AGENTBROWSER_OBSCURA_PATH` names the program. Sessions then may be created with `engine: "obscura"`. It is never the
default, and nothing falls back to it. Without `AGENTBROWSER_EGRESS_GATEWAY=on` the service refuses to start.

### 2. One process per session, behind the session's gateway

Obscura takes its proxy when it starts, for the whole process. So each session starts its own, which ends with it.

- Obscura's own block for private addresses is turned off. It knows them only as a whole, and the gateway applies the
  operator's rules to each address.
- Obscura is controlled through a port on loopback that asks for a random token, made for each session. No session may
  connect to it, by the same rule that protects AgentBrowser's own ports.
- The token and the gateway's password are in its environment, where other users cannot see them. Nothing else of
  AgentBrowser's settings is, and none of the operator's own `OBSCURA_*` variables.
- Obscura picks the port itself and reports it in a private file, so no other program can take its place.
- Closing a session ends the process first. A page can keep Obscura busy for minutes, and would hold up the rest.

### 3. It opens and reads pages

Navigation, observation and extraction. Everything else is refused before it starts, with `READ_ONLY_ENGINE`: actions,
screenshots, cookies in or out, downloads, uploads, windows, service workers and another user agent. Sessions that need
each request checked in the browser are refused as well: those with an engagement scope, in bounty mode, or with a limit
for page responses.

### 4. Only the tested build

The program's SHA-256 is compared with the pinned one at startup. Upstream publishes no security advisories, so an
update is a change here, with the tests run again.

### 5. Honest about being automated

Obscura always tells pages that nobody automates it. ADR-013 rules that out, so sessions set `navigator.webdriver` to
true. Its user agent still names Chrome on Windows and cannot be changed without claiming something else. This is
accepted for public pages that anyone may read, and it is one reason for not allowing logins.

## Consequences

- Tests with the real program load nine kinds of request from a forbidden server when rules allow it, and none when
  they do not. In a container with its own name server, Obscura looked up no names itself.
- Pages are not told that WebSockets and server-sent events do not connect. Each session carries a warning.
- **A page can use all the memory of the machine.** In a test, one took 10 GB within seconds. It is freed when the
  session ends. Limit the memory of the whole service, for example with a container, before opening pages you do not
  trust.
- Some pages that Chromium opens at once keep Obscura busy until the navigation times out, such as ones with very deeply
  nested elements.
- A page that itself moves on to a forbidden address while it loads ends in a timeout, not in a refusal with a rule.
- If AgentBrowser is killed outright, its Obscura processes stay until they are stopped.

Measured 2027-01-02 on an Apple Silicon machine, as sessions run, each with its gateway and a page of 3,000 rows. Once.
The rows are simpler than those in [benchmarks](../benchmarks.md#browser-memory), where all sessions share one process:

| | Chromium | Obscura |
| --- | --- | --- |
| Memory, 1 / 5 / 10 sessions | 73 / 251 / 471 MB | 19 / 99 / 195 MB |
| Memory after closing all | 43 MB | 0 MB |
| Starting a session and a page | 88 ms | 166 ms |
| Opening the page | 21 ms | 14 ms |

## When it may do more

Becoming a supported engine needs all of these, measured on the pinned build:

- The gateway's whole test matrix, with working counter-tests.
- At least 95% of Chromium's success on read-only tasks, on real sites.
- At least 40% less peak memory and 50% faster start than Chromium, with pages no slower.
- 1,000 sessions without a crash or growing memory.
- A named person who follows upstream for security fixes.
