# ADR-036: Grants, Roles and a Pending Queue for Human Approval

**Status:** Accepted (2027-01-01); in progress: page actions can be decided by an operator key where `AGENTBROWSER_GRANTS_FILE` is set, and with `AGENTBROWSER_PROFILE=local` also local addresses, uploads, downloads, cookie export, service workers and changes while signed in
**Related:** [ADR-007](007-approval-tokens-side-effects.md) (approval tokens),
[ADR-024](024-server-policy-engine-cedar.md) (policy decisions),
[ADR-025](025-operator-cookie-handoff.md) (operator credential, leases),
[ADR-026](026-policy-reload-without-restart.md) (policy reload),
[ADR-035](035-session-egress-gateway.md) (enforcing a destination grant)

## Context

Policy can allow or deny, but there is no good way to *ask*:

- An ADR-007 token goes back to the caller that wants the action, and the same caller returns it.
  ADR-007 says so plainly: possession of a token is not proof of human review.
- Real human decisions exist only in separate flows, each with its own rules: reviewed actions, cookie
  handoff, action leases, budget top-ups, asset amendments.
- A destination outside policy can only be refused. The operator must edit the policy and restart.

## Decision

### 1. One decision rule

1. Any deny wins: the floor, any policy in the session's chain (ADR-026), the session's own host lists,
   its engagement scope, its approval settings, or a default-deny action that no rule permits.
2. Otherwise, if any layer asks, a matching grant is required.
3. Otherwise the action is allowed.

A grant turns *ask* into *allow*. It never overrides a deny, whichever layer it came from.
This rule lives in one place and is property-tested: adding a deny never allows more, and no grant
beats a deny.

### 2. Three roles

| Role | Who | May |
| --- | --- | --- |
| `client` | the agent | work in its sessions, and cause requests |
| `approver` | the human operator | decide requests, list and revoke grants |
| `delegate` | a controller acting in a delegated session | what it may do today; no grants |

**Every route is limited to the credential's tenant**, and another tenant's id answers *not found*. A
`client` sees only requests from its own sessions. A deployment without keys has no approver, so *ask*
refuses there.

A `client` key is refused on grant decision routes, and an `approver` key cannot create sessions or act. In
1.x, existing names on the wire and in stored journals stay as they are, translated in one module.

### 3. Grant requests carry no authority

When policy says *ask*, the caller gets `APPROVAL_REQUIRED` with a `requestId`. The id is a name, not
a token: returning it proves nothing. The approver decides with their own credential, and the agent
then retries or waits with a bounded long poll.

A **grant** records the subject, the action, the resource (host and port, or an action fingerprint),
the expiry, the policy it was decided under, and who decided. Its reach is *once*, *this session*, or
*always*. A denial answers the same question for 15 minutes in that session; a new session may ask again.

- **A one-time action grant** is consumed atomically when the action is dispatched.
- **A destination grant** is for the session or *always*, never for one time: a page opens many connections
  over its life. It can be asked for only by an address, or by a name that always means this machine. Any
  other name could lead elsewhere after the approval.
- **A site grant** is for one kind of use on one origin, for the session.
- **Action grants** are always for one time. They are bound to the session, the action's fingerprint and the identity of the session's
  policy chain. If the chain grows, they are void (ADR-026 section 5).
- **Destination grants** are checked again on every use against the current chain.
- ***Always*** belongs to one tenant, and applies only while policy still says *ask*.

Grants are not bound to a delegation epoch, so a handoff does not strand a pending request.

### 4. A page cannot flood the operator

- A request is created only by a service operation with an explicit target, before it is dispatched.
  The gateway cannot tell who caused a connection, so it never creates one: what a page attempts, or
  what a click leads to, is refused and logged.
- Requests are deduplicated and capped per session.
- Text that came from a page is shown as untrusted, apart from the facts AgentBrowser established.

### 5. Storage

Decisions and *always* grants go to an append-only file that only the owner can read, replayed at
start. Everything else is in memory and ends with the process. A corrupt file stops startup rather
than being skipped. This file is the one record of who authorized what.

Limits: lines removed whole, or one valid value changed to another, are not noticed. File permissions
are checked, access control lists are not. Each server needs its own file, because a revocation in one
server does not reach another that is already running. An operating system lock refuses a
second server on the same computer. It may not work on a shared network folder. An expiry follows the system clock.

### 6. Surfaces

`GET /v1/grant-requests`, `POST /v1/grant-requests/{id}/decision`, `GET /v1/grants` and
`DELETE /v1/grants/{id}`. The SDK, the CLI and the operator page use the same routes. MCP can see and
wait for a request, never decide one.

### 7. Existing flows become adapters

Plain and reviewed approvals, leases, handoff approvals, budget top-ups and asset amendments move onto
the grant service one at a time, each keeping its present behavior and tests. In 1.x, delegated reviews
also keep the credential that decides them and their epoch binding, except that reviewed actions need an
operator key where human approval is switched on: otherwise the agent's own key could review them. 2.0 changes both, amending ADR-007,
and removes replayable caller tokens.

First adapter: where human approval is switched on, a session that needs review only because it holds the
operator's sign-in asks through a grant request. A review needs a controller, and such a session may have none.
Unlike the review, it can approve text from a stored secret, and it hides registered secrets instead of refusing.
A grant for an action or a site ends when the session's sign-in is replaced (ADR-033).

Second adapter: the cookie handoff. Its grant is for one use and names the domains, and which of them had
cookies. It carries no lease.
One copy does not end the answers about other domains.

Third adapter: action leases. In a session with the operator's sign-in, an action with an unknown effect asks for
its site. The answer covers 100 actions in 30 minutes, within the bounds of ADR-025 section 5. The service sets
these limits and the question states them, so neither the agent nor a hurried click can widen them. It covers only
clicks, text entry, ticks and choices in the very control that the policy rules were applied to. The engine checks
that at each click and key (`exactTarget`): browsers click a point and type into whatever has the focus, so a rule
for one button could otherwise be passed through the form around it or the picture in it. Only plain controls
qualify, with no other control, frame or closed part in or around them, and an option must be chosen by its text.
Where the engine refuses before the page got anything, the action is asked for alone. A page can still hide a
handler on plain text, which rules cannot name either. `POST /v1/sessions/:id/lease` stays in 1.x.

Fourth adapter: budget top-ups and asset hosts (ADR-029, ADR-028). The agent asks for one exact result, by
`POST /v1/sessions/:id/scope/budget` or `.../assets`, and a grant covers only that result at that revision. Only a
change that would succeed is asked about, and it is on record in the ledger, with the grant, before it takes
effect. The operator's own routes stay.

## Consequences

- An operator can allow one destination or action for one task without editing policy.
- There is one place to see, revoke and audit what was authorized.
- Agents must handle a wait. Clients that treat `APPROVAL_REQUIRED` as final keep failing safely.
- An unattended deployment has nobody to ask: *ask* then behaves as a refusal that says so.

**The limit of a local key.** An agent with a shell under the operator's own OS account can read any
file that account can read, both keys included. Separate keys stop an agent that only speaks to
AgentBrowser; they do not contain one that runs commands as the operator. The documentation must say
this wherever it describes the keys.

## Alternatives considered

- **Keep caller tokens and add a confirmation prompt in clients:** the client is the party asking.
- **Let a grant override a policy deny:** then no written policy could be relied on.
- **Ask for everything a page does:** people stop reading prompts, and a hostile page chooses them.
- **A separate store per flow:** that is today's state, with five partial answers to one question.
