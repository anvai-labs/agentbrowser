# Operating AgentBrowser

A practical guide to running the AgentBrowser service: installation,
configuration, health and metrics, day-to-day operation, and
troubleshooting. For what AgentBrowser is and how to drive it as a
client, start with the [README](../README.md); for the security model,
see the [threat model](threat-model.md) and the
[safety ADRs](https://github.com/anvai-labs/agentbrowser#core-architecture-adrs).

## Operator approval policy

`AGENTBROWSER_APPROVAL_POLICY` accepts a JSON object, or embedders can pass
`ServerOptions.approvalPolicy`. Rules use exact hostname/action/role/name matches;
the first matching rule wins. They are trusted deployment configuration, not
instructions accepted from the page or from an agent request. For example:

```json
{"unknownRisk":"required","rules":[{"hostname":"shop.example","action":"click","name":"Pay","effect":"transaction"}]}
```

A rule may carry an optional `id`, which names it as the deciding rule
(`env.approval.<id>`). An id is 1-64 lowercase letters, digits, `.`, `_` or `-`, is
unique, and is not `none` or `rule-<n>`, which name unmatched and unnamed rules. An
invalid id stops the service at startup, naming the rule.

A rule with a `name` or `role`, here or as an `act` rule in a policy file, also covers ways to work that control
without naming it. This applies only on sites and for actions that such a rule matches:

- An action on an observed element goes ahead, but the browser lets it work that control only. A double-click on a
  button that turns into another one, or Enter in a form whose button you deny, stops.
- An action that names no element (`nearText`, or keys without a target), or one on a control with others in or around
  it, gets the strictest answer that such a rule could give. A human is asked if `deny` is that answer and somebody
  other than the agent decides; otherwise it is refused. An approval for the named control alone does not cover it.
- Drop-down options count as controls with the role `option`. Choose them by their visible text, not with keys.

Leave `action` out of a rule to cover every way to use a control. Real Safari cannot check what a click reaches, so
there only the named element counts. Rules cannot see a handler on plain text, or what page scripts do with a key.

Unknown-risk actions default to `allow` for local automation; select `required`
for conservative operation. Recognized high-risk effects require confirmation
unless an operator rule explicitly allows or denies them. Session
`policy.approval.transactions` and `externalMessages` can tighten a decision to
`required` or `deny`, but cannot relax the operator policy. Rules do not infer
transaction semantics from arbitrary page text; audit them for your workflows.
These two session settings act only on actions marked `transaction` or
`external-message`. Coordinate actions and fetches that change data always count as
transactions; everything else needs one of your rules. When no rule marks an effect
that a session tightens, the session says so in its `warnings`.

On `APPROVAL_REQUIRED`, clients must obtain operator confirmation before retrying
with `details.tokenId` as `approvalToken`. The token is single-use and bound to
page, revision, resolved target fingerprint and action parameters. This protocol
records caller confirmation; it does not independently authenticate a human.
Stale targets must be reobserved and require new confirmation.

For explicit operator decisions, create an authenticated controlled session with
`policy.approval.review: "operator"` (CLI: `session create --delegated --reviewed-approval`).
This changes actions requiring approval; allowed actions remain allowed and policy
denials still win. Pending-token echo cannot authorize a reviewed action. The
operator must stay in human control for inspection, decision and execution.

After an action reports `APPROVAL_REQUIRED`, use its token ID:

```bash
agentbrowser --json session approval "$SESSION" "$TOKEN"
agentbrowser --operation-id decision-1 session approval-decide "$SESSION" "$TOKEN" --decision approve
agentbrowser --operation-id execution-1 act --approval-token "$TOKEN" click "$SESSION" "$PAGE" "$REF"
```

`--json` inspection contains private action parameters; text output shows only
token/status. Inspect before deciding. Use `--decision deny` to refuse a pending
challenge or revoke an approved one. Used/denied/expired tokens cannot reapprove.
Takeover, configuration changes and handoff invalidate old authority context;
page/action drift is rechecked on execution. Inspection reports stored lifecycle
state, not a guarantee that the page still matches or execution will succeed.

Decision and execution use distinct operation IDs. After response loss, inspect
`session operation` and current approval state; do not replay an uncertain action
with a fresh ID. SDK replay reports `OPERATION_RECORDED`. Records are bounded and
ephemeral; missing or stale records convey no permission.

Vault references and actions containing registered secret data refuse reviewed
approval. The review covers an action, not complete form answers, file bytes or
the resulting network payload. This does not qualify application submission.
Operator API keys confer operator authority even when held by software; keep them
outside delegated harnesses. MCP is not required. See the
[C1 design](spec/design/t6-operator-approval.md) for the bounded contract.

### Reviewed application submission (develop candidate)

For a trusted application embedding, discovery can declare a write operation with
`review: "operator-submit"`. Its complete-payload review uses the same approval
owner and execution authority. The host must configure an application adapter and
an evidence-review provider that independently reconstructs the intended action;
the default service does not register a submit operation or a production ATS source.

The trusted host callback is `evidenceReviewProvider(request, context)`. Its frozen
`context.nativeForm` is the existing admission-scoped native reader: use
`context.nativeForm.read(signal)` inside the returned source's collector. It stays
valid after provider return within that admission, but cannot be reused in a later
request. Each review/inspection/decision/consumption gets a fresh context. Source
permission and application witness qualification remain required; the reader exposes
no service, browser page, cookies or execution authority. Existing one-argument
providers remain compatible. See the [embedding packet](spec/design/t4-production-evidence-composition.md)
for lifecycle and production configuration gates.

Create a controlled session with reviewed approval and retain operator control.
Prepare a private `review.json` containing `pageId`, a host-supplied `source` hint
(`ownerId` and `contract: {id, version}`), and `request` with the planned `operation`,
complete `input`, future `operationId` and `expectedVersion`. Discover the exact
wire shape with `agentbrowser describe application review --schema`.

```bash
agentbrowser application review "$SESSION" @review.json
agentbrowser --json session approval "$SESSION" "$TOKEN"
agentbrowser --operation-id decision-1 session approval-decide "$SESSION" "$TOKEN" --decision approve
agentbrowser --operation-id submit-1 application execute "$SESSION" submit @input.json --expected-version 2 --approval-token "$TOKEN"
agentbrowser --json application receipt "$SESSION" submit-1
```

Use the exact operation ID, version and input reviewed in `review.json`; `input.json`
contains only that request's input. Review creation also accepts stdin (`-`) through
the common bounded JSON reader. Text output contains token/status only; explicit
JSON inspection contains private answers and attachment metadata. Creation does not
approve, dispatch, or reserve the future execution ID. It rejects global
`--operation-id` because allocation is not idempotent: a lost creation response may
leave a pending token until expiry, and an explicit new review creates a new token.

Inspection, decision and execution recheck current owners and evidence permission.
Changed answers, hidden values or file identity refuse the old consent. Execution
reuses the original operation ID for status-only replay. A lost execution response
remains unknown; a fresh authorized receipt can supply separate reconciliation
evidence without repeating the submission. The named accepted-receipt verifier is
currently qualified in the synthetic fixture, not installed as a general ATS verifier.
See the [C3c design](spec/design/t6-public-application-review.md) and
[qualification evidence](spec/evidence/t6-public-application-review.md).

### Durable operations and recovery (T5)

**At a glance.** Opt-in per call; classification and recovery, never replay.

```mermaid
stateDiagram-v2
    direction LR
    [*] --> undispatched: intent fsynced (rev 1)
    undispatched --> in_doubt: dispatch marker fsynced (rev 2)
    undispatched --> failed_before_dispatch: refused before any effect
    in_doubt --> completed: terminal (rev 3)
    in_doubt --> failed: known failure
    in_doubt --> settled_unknown: result lost / unverifiable
    undispatched --> failed_before_dispatch: operator close (rev 2, not dispatched)
    in_doubt --> settled_unknown: operator settle
    in_doubt --> completed: operator reconcile (application writes only)
    in_doubt --> failed: operator reconcile, rejected (application writes only)
```

| What | Application write | Browser `act` / `plan` / `autofill` / `run` |
| --- | --- | --- |
| Opt in | `executionRequirement: "durable"` on execute | same field; CLI `--execution-requirement durable`; MCP `executionRequirement` |
| Needs | open journal | open journal + controlled (delegated) session + operation ID |
| Records | one per write | one per call, however many clicks |
| Rechecked after the storage wait | authorization + binding; reviewed writes also review currency, consent and pins | target ref + approval (consumed only after the recheck) |
| `close` / `settle` (operator key, REST) | ✔ / ✔ | ✔ / ✔ |
| `reconcile` | ✔ when the adapter implements it | ✖ always refused |
| Replay or resume | never | never |
| Receipt contents journaled | no | no (form values never stored) |

| Read | Who | How |
| --- | --- | --- |
| Health, horizons, history namespaces | operator or tenant API key | `GET /v1/journal` · CLI `journal status` |
| An operation's records + classification | operator or tenant API key | `GET /v1/journal/operations/{id}` · CLI `journal operations <id>` |
| `close` · `settle` · `reconcile` | operator key only | `POST /v1/journal/operations/{id}/{close\|settle\|reconcile}` |

Details below. Design: [recovery](spec/design/t5-recovery-design.md) ·
[browser durability](spec/design/t5-browser-durability.md); evidence:
[journal runtime](spec/evidence/t5-journal-runtime.md).

#### Approving actions yourself

By default, an action that needs approval answers `APPROVAL_REQUIRED` with a token, and the agent that
wanted the action can send the token back. That is a confirmation step, not human review. With
`AGENTBROWSER_GRANTS_FILE` set, only an operator key can approve:

1. The agent's action answers `APPROVAL_REQUIRED` with a `requestId`. The id gives no authority.
2. You see the question and answer it from the command line:

   ```bash
   agentbrowser --operator-key-file ~/operator.key approvals list
   agentbrowser --operator-key-file ~/operator.key approvals allow REQUEST_ID   # or: deny
   ```
   Or open `/operator/approvals` on the service in your own browser and enter the operator key. The page keeps
   the key in memory only, and its tab title shows how many actions are
   waiting. In a background tab, the browser may update that only about once a minute.
3. The agent waits with the MCP tool `approval_status`, `client.grants.request(id, { waitMs })` or
   `agentbrowser approvals wait REQUEST_ID`, then sends the same action again. In a controlled session it
   uses a new operation id, and a delegated credential cannot wait: it retries.
   `ended` means that the approval was already used, taken back or expired.

The same over REST: `GET /v1/grant-requests`, `POST /v1/grant-requests/{id}/decision` with
`{ "decision": "approve" }` or `{ "decision": "deny" }`, and `GET /v1/grant-requests/{id}?waitMs=30000`.

An approval covers one action, once, for 15 minutes. It ends earlier if the address, the element's role,
name or value, or the page revision AgentBrowser observed changes. **Other changes are not noticed:** a page
can alter an amount after you approve the button that sends it, and a key press goes to whatever has the
focus by then. Deny when a page you do not trust could do that. An action that finds its element by nearby
text is refused until the agent names an observed element. A denial holds for 15 minutes in that session.
`approvals granted` (`GET /v1/grants`) lists approvals not yet used, and `approvals revoke GRANT_ID`
(`DELETE /v1/grants/{id}`) takes one back.

- **What you are shown.** `summary.facts` comes from AgentBrowser. `summary.pageText` was written by the
  page and may be false. The address is that of the whole page, even when the element is in an embedded frame.
  Typed text, request bodies and address parameters are described, not shown.
  If you need to see them, use a delegated session with `policy.approval.review: "operator"`. Its
  reviews also need the operator key while this setting is on.
- **A wider scope.** In a session with an engagement scope and ledger, an agent can ask for a larger request budget
  or for more hosts that pages load resources from (MCP `scope_change`, `client.sessions.requestScopeBudget` and
  `requestScopeAssets`). You see the old and new budget, or every new host,
  whether pages can also send data there, and whether names under it are included. Your yes covers exactly that change, once.
  The sites under test, methods and expiry cannot be changed this way.
- **After a cookie handoff,** the first ordinary click, text entry, tick or autofill on a site asks. Your yes covers up to
  100 of them on that site within 30 minutes, stored secrets included, then it asks again. It covers
  only plain controls: the one that the agent names, with no other control in or around it, checked again when the
  click or key arrives. Custom widgets, high-risk actions, uploads, key presses, dialogs, actions that do not name
  an observed control, and anything that your rules hold back ask one by one. What your rules allow as `read` or
  `write-local` does not ask. A page that you do not trust can still change what a button does. Nobody has to take
  the session over to approve them. These sessions cannot use the detailed review described above, so typed text
  stays hidden. When the login is replaced, open questions and unused approvals end, except for addresses.
- **Which actions ask** is still decided by your approval rules. Without rules for it, an action whose
  effect is unknown runs without asking.
- **What this does not cover.** Changes to a session's engagement scope or budget keep their present rules.
- **Keep the operator key away from the agent.** An agent that can run commands under your own account can
  read any file that you can read, both keys included.

#### Starting with the `local` profile

On your own machine, `AGENTBROWSER_PROFILE=local` is the only setting you need. If you set none of
`AGENTBROWSER_API_KEYS`, `AGENTBROWSER_OPERATOR_KEYS_FILE` and `AGENTBROWSER_GRANTS_FILE`, the first start makes
two different keys and a file for your decisions, readable only by you, and prints where they are:

| File in `~/.local/state/agentbrowser/operator` | For |
| --- | --- |
| `agent.key` | Agents. Give the MCP server `AGENTBROWSER_API_KEY_FILE`, and the CLI `--api-key-file`. |
| `operator.key` | You only. Give the CLI the file with `--operator-key-file`. At `/operator/approvals`, enter the part before the colon. |
| `grants` | Your decisions. |

- `XDG_STATE_HOME` moves the folder; on Windows it is under `%LOCALAPPDATA%`. Key files cannot be read by clients
  on Windows yet: use `AGENTBROWSER_API_KEY` there.
- Later starts use the same files. To change a key, stop the service, remove its file and start again.
  Addresses that you opened with `--always` stay open. If the operator key may have been stolen, also look at
  `approvals granted` and take back what you did not approve.
- If you set any of the three settings yourself, or run in hosted mode, nothing is made and all of them are
  yours to set.
- **An agent that can run programs as your user can read both keys,** and so approve its own requests. Separate
  keys protect you only from agents that reach AgentBrowser through MCP or the API.

#### Letting agents ask for local addresses

Sessions cannot reach this machine or the local network unless a rule allows it. With
`AGENTBROWSER_PROFILE=local`, an agent that opens such an address, by navigating or with a new page, asks you
instead. You answer in the same places as above.

- **What you open** is one host and port, such as `localhost:3000`, for that session, and for at most 24 hours.
  `approvals allow REQUEST_ID --always` opens it in every session of that tenant, including those open now and
  those after a restart.
- **Every page in the session can use it,** not only the page that asked. Do not open a database or an
  administration page in a session that also visits sites you do not trust.
- **Your approval never beats a refusal.** Any `forbid` that matches, the session's host lists, and
  AgentBrowser's own ports still refuse, and you are normally not asked. The starter policy and a file from
  `policy export` forbid these addresses, so with them you are never asked: remove or narrow those rules first.
- **Not every session asks for an address.** One with an engagement scope, or in bounty mode, keeps to its rules.
- **In an attached Chrome,** only what the agent opens is checked, before and after you allow an address.
- **A web page cannot ask.** What a page requests by itself, redirects included, is refused as before.
- **Only addresses that say where they lead** can be asked for: `localhost`, names under it, and IP addresses.
  A name such as `nas.home` could lead elsewhere later, so it needs its IP address or a policy rule.
- **Taking it back** refuses every new request at once.
- **WebSockets stay blocked,** so a development server's live reload does not work yet.

#### What else the `local` profile asks about

| The agent wants to | You are asked |
| --- | --- |
| Attach files to a page (`upload`) | Once per site and session. It covers every file that `AGENTBROWSER_UPLOAD_ROOTS` allows. |
| Download files | Once per site and session, for the site that the file comes from. A redirect to another site asks again. |
| Keep a downloaded program | For each one, by its content. The agent then downloads it again. A name that the agent chooses does not hide one. |
| Read the session's cookies | Once per session |
| Use service workers | For each new session |
| Click, type or change things where the session may be signed in | Once per site and session |
| Do something that is marked as high risk | For each action |

- **"May be signed in"** is never read from the page. It means that the session was given cookies, uses an
  attached Chrome, can be taken over by a person, or that the agent typed something that may be a password. From
  then on it covers every site in the session, because one sign-in often opens others.
- **Typing counts as a possible password** in password fields, with stored secrets, and wherever AgentBrowser
  cannot tell which field gets the text: keys without a target, pasting, and fields found by nearby text. A code typed in
  an ordinary field does not count.
- **A site** is the address in the page's address bar. Frames from other sites inside that page are not named.
- **Your policy file answers first.** Where it has a rule for `downloads`, `cookie.export` or `serviceWorkers`,
  you are not asked. The default that `policy export` writes does not count as a rule. An approval rule that matches an action also replaces the question about changes.
- **Sessions with an engagement scope or in bounty mode ask about these too.** Only local addresses are never asked
  about there.
- **One thing at a time:** while an action runs on a page, the next action or navigation there waits for it.
  If the page itself goes to another site meanwhile, AgentBrowser stops typing. The page may already have got a
  key that was on its way.

#### The `hosted` profile

`AGENTBROWSER_PROFILE=hosted` is for a service that others use. It includes `AGENTBROWSER_HOSTED=true`, needs
`AGENTBROWSER_API_KEYS`, and makes the service refuse what the `local` profile would ask you about:

| Refused | Unless |
| --- | --- |
| Downloads, service workers, reading the session's cookies | a rule in the policy file allows it. The default that `policy export` writes does not count. |
| Attaching files to a page | an approval rule says what the action does |
| Clicks, typing and changes where the session may be signed in | an approval rule says what the action does |
| Actions that need an approval | an operator can answer, because `AGENTBROWSER_GRANTS_FILE` is set, or `AGENTBROWSER_OPERATOR_KEYS_FILE` for sessions that chose the detailed review. An API key cannot approve anything. |

Refusals name the rule `profile.hosted`. Local and private addresses stay refused without a rule, as everywhere.
`AGENTBROWSER_HOSTED=true` alone changes none of this.

#### Durable application writes (T5 C4b)

With the `AGENTBROWSER_JOURNAL_*` variables configured (see [Configuration](#configuration)),
an application write that requests `executionRequirement: "durable"` is journaled in the qualified
SQLite store: the intent is committed before the effect, then a dispatch marker and a terminal
record, under a keyed fingerprint that never collides with an ephemeral one. Ephemeral writes
(the default) are unchanged and never touch the journal.

- **Advertised only while true.** Discovery lists `durable` in `writeExecution.supportedRequirements`
  only while the journal is open and still accepting; otherwise `durable` is refused with
  `CONTROL_REQUIRED` before anything executes. There is no ephemeral fallback.
- **Startup is all or nothing.** A partial configuration, an unreadable or group-readable key
  file, an uninitialized store without `AGENTBROWSER_JOURNAL_INITIALIZE=1`, a layout the store
  refuses, or a second server on the same store aborts startup. The journal needs Node 22.13 or
  later. One exception: once `AGENTBROWSER_JOURNAL_ACCEPT_UNTIL` has passed, the server starts
  **without** the journal and warns, rather than taking the whole service down. Durable is then
  neither advertised nor accepted until you configure a new namespace.
- **Shutdown drains.** With the journal configured, a graceful stop refuses new durable work and
  waits up to 30 seconds for in-flight durable operations to write their terminal records before
  the journal closes. Other operations, and deployments without a journal, shut down as before. A crash or kill
  leaves an in-flight durable write in doubt (`outcome_unknown`). That record stays in the
  namespace and keeps it from retiring until it is settled or reconciled (see
  [recovery](spec/design/t5-recovery-design.md)).
- **One namespace, stable across restarts.** Every start reopens the configured namespace. It
  accepts new durable writes until `AGENTBROWSER_JOURNAL_ACCEPT_UNTIL`, after which durable stops
  being advertised, and it keeps its records 30 days beyond that. It holds at most
  `AGENTBROWSER_JOURNAL_MAX_RECORDS` durable writes over its lifetime (a total, not a concurrency
  limit), and a store holds at most 64 namespaces.
  Full means refused, never evicted. Durable **browser** operations (`act`, `plan` or `autofill`
  sent with `executionRequirement: 'durable'`, journaled for classification only) use the same
  capacity: the agent opts in per call, there is no operator switch to refuse it, one tenant's
  durable browser traffic can use up what every tenant's durable application writes also need,
  and each `APPROVAL_REQUIRED` round trip costs one record. Its key, horizon, restore generation and capacity are
  immutable: rotate by configuring a new namespace name.
- **Reading and recovering records.** `GET /v1/journal/operations/{operationId}` (operator key or
  a tenant API key, read-only) lists an operation's records with a classification;
  `GET /v1/journal` reports health and horizons. With the operator key only, `close` ends
  never-dispatched records, `settle` ends in-doubt ones as unknown (irreversible), and
  `reconcile` asks an adapter that implements it what truly happened. Nothing is ever replayed.
- **After the horizon passes.** A namespace whose `ACCEPT_UNTIL` has passed no longer takes
  durable writes, but the server still opens it **recover-only** at startup: its records stay
  readable by lookup and recoverable by the operator until `retainUntil`.
- **Rotating with history (D7).** Once the old namespace's `ACCEPT_UNTIL` has passed, configure the
  next namespace and list the old one in `AGENTBROWSER_JOURNAL_HISTORY_FILE`, an owner-only
  (`0600`) JSON file. An entry listed before its horizon passes is reported and NOT opened (the
  store would otherwise create a missing namespace, so a typo could take a slot):

  ```json
  {
    "schemaVersion": 1,
    "namespaces": [
      {
        "namespace": "agentbrowser",
        "acceptUntil": "2027-01-01T00:00:00.000Z",
        "keyFile": "/etc/agentbrowser/journal-2026.key",
        "restoreGeneration": "generation-1",
        "maxRecords": 10000,
        "retainMs": 2592000000,
        "finalizationMs": 60000,
        "bounds": { "maxRecordBytes": 16384, "maxNamespaces": 64, "maxInFlight": 8, "timeoutMs": 5000 }
      }
    ]
  }
  ```

  Every value is the old namespace's ORIGINAL descriptor input (the `retainMs`, `finalizationMs`
  and `bounds` above are this release's constants; record them when the namespace is created, do
  not re-read them from a later release), and `keyFile` is the ORIGINAL key file: keep it, owner
  only, until the namespace's retention ends. History namespaces open on the same store, are
  searched by lookup and recoverable by the operator, and never take new writes. A wrong entry is
  reported in `GET /v1/journal` (`history[].state: "refused"`) and makes lookups report the
  namespace in `unreadNamespaces` — unread, never absent — without affecting the current
  namespace. **Deadline:** after `retainUntil` (30 days past the old `ACCEPT_UNTIL`) the store
  refuses every write to it, so close, reconcile or settle its open records before then; the
  server warns at startup within 7 days of it. Remove an entry once it is past `retainUntil`:
  the store no longer opens it, so it would read as unread forever. An open record left at
  `retainUntil` keeps one of the store's 64 slots forever (a recorded residual). Counting open
  records per history namespace is not yet offered. The CLI's `journal status` lists history
  namespaces and `journal operations` names unread ones.

### Connections through a gateway

With `AGENTBROWSER_EGRESS_GATEWAY=on`, a session's browser can connect only through a small gateway inside
AgentBrowser. Your network rules decide each connection there, whatever in the page opened it.

- WebSockets and server-sent events work, to the addresses that your rules allow.
- It holds browsers with a window as well. WebRTC and WebTransport, which would pass by a proxy, send nothing.
- A new window that you open yourself, with Ctrl+N, belongs to no session and has no network. Use the session's window.
- Withdrawing an approval cuts the browser's connections that it had allowed. A file that AgentBrowser itself is
  already downloading still completes. An approval that runs out does so within 30 seconds.
- If the gateway fails, the session has no network. It never connects directly instead.
- The gateway sees host and port, and no paths or content of `https` connections. Sessions with an engagement scope,
  bounty sessions, and all sessions when you limit the size of responses therefore check requests inside the browser
  as well (`gateway+routed`). WebSockets stay closed there. Firefox and WebKit have no gateway (`routed`).
- `egressEnforcement` in a session's details says what applies: `gateway`, `gateway+routed`, `routed` (requests inside the browser),
  `preflight` (only addresses the agent opens, in your own Chrome) or `none`.
- The limits of 10 MB for a response and of 10 redirects do not apply to `gateway` sessions.
- The browser looks up no names itself. The gateway does, after your rules have allowed the host.
- It controls the browser's connections. It is not a sandbox for the browser process.

#### Through your own proxy

With `AGENTBROWSER_UPSTREAM_PROXY`, pages and downloads reach the internet through your HTTP proxy. Your network
rules apply first. This machine and private addresses are still connected to directly.

- AgentBrowser looks up each name, checks the addresses and asks the proxy for one of them. If your proxy accepts
  only names, or only the proxy can look them up, set `AGENTBROWSER_UPSTREAM_PROXY_NAMES=proxy`. Your rules then
  see names but not addresses, so a name that leads into the proxy's own network is not noticed. Each session
  shows a warning about this. If the proxy runs on this machine, such names can also lead to other services here,
  though never to AgentBrowser's own ports.
- The proxy must allow `CONNECT`, also to port 80 for sites without TLS.
- Firefox, WebKit and Safari sessions are refused, because they would connect directly. Your own attached Chrome
  and the login browser do not use this setting. They connect with the proxy settings of the system.
- `https://` and SOCKS proxies are not supported.

## Installation

### Release version consistency

Root `package.json` owns the product version. When preparing a release, change
that version once, run `pnpm release:sync`, and commit the synchronized manifests
and generated stamps together. `pnpm release:check` is read-only; after building,
`pnpm release:artifacts` exercises API health, CLI `--version`, and MCP initialize.
CI rejects drift and release tags must equal `v<product-version>`. Matching package
versions identify one shipped product; they do not claim every package changed.

| Release gate (R14) | What it means for the person releasing |
| --- | --- |
| Tag on `main` | tag the promotion merge commit; `tag-guard` refuses a commit not reachable from `main` |
| `release tags` ruleset | only a repository admin can create, move or delete a `v*` tag |
| `npm` environment | the npm publish job pauses for the owner's approval (Review deployments; an admin can bypass); deploys only from a `v*` tag |
| Draft, then publish | the Release is filled as a draft and published once every asset is uploaded |
| Provenance | every asset has a signed build-provenance attestation: `gh attestation verify <file> -R anvai-labs/agentbrowser` |
| Immutable releases (switched on before 1.20.0) | once published, assets and the tag cannot be changed; a bad release gets a new version |
| Rerun after a failed publish | a partial draft is never overwritten. Upload failed: delete the draft, then rerun. Only the final publish failed: publish the draft by hand and **do not rerun** (the upload would refuse existing assets); winget never ran, so generate its manifests with `node scripts/winget-manifests.mjs --version <x.y.z> --zip-sha256 <hash>` and submit them |

### Upgrading from 1.8.4 to the 1.8.5 candidate

The owner retained the 1.8.5 release label after compatibility review. This is
an explicit versioning exception, not a claim of a bug-fix-only SemVer patch:
page listing adds a public REST endpoint, and custom-policy embeddings have a
migration requirement. The packages' private npm status does not establish that
exported embedding interfaces are unsupported. No unchanged-behavior guarantee
is made for those integrations.

- Existing REST/CLI/MCP request shapes remain supported; page listing is additive.
- The built-in idle default changes from two to ten minutes, retaining idle
  browser resources longer. Set `AGENTBROWSER_DEFAULT_IDLE_TIMEOUT_MS=120000` or
  per-session `idleTimeoutMs: 120000` to retain the previous idle window. Explicit
  overrides still win; session TTL is a separate limit.
- Snapshot recovery requires fresh semantic evidence before acting.
  On `STALE_TARGET`, obtain a new observation and reconsider the action. Do not
  blindly retry a mutation after a timeout: failure does not prove no side effect.
- Embedders injecting custom `NetworkPolicy` subclasses or overridden methods
  must implement `snapshot()` with immutable rules preserving **all** custom
  checks before creating download-enabled sessions. Otherwise creation fails
  with `ENGINE_UNSUPPORTED`. Do not bypass this refusal by copying only base
  configuration or returning a mutable policy. Built-in policies need no custom
  implementation; sessions without downloads retain injected-policy behavior.
- Download-enabled sessions capture policy before engine creation. Later base
  `updateConfig()` calls affect new sessions, not existing captured generations;
  close/recreate those sessions to apply updated rules, including deny changes.

the production integration contract (formerly docs/connection-authority-design.md)
for policy snapshot and cancellation semantics. Validate custom integrations
before upgrading. The [release tracker](release-milestones.md) distinguishes
candidate integration checks from published and installed acceptance; version
preparation alone is not release completion.

### Homebrew (macOS / Linux)

```bash
brew install anvai-labs/tap/agentbrowser
brew services start anvai-labs/tap/agentbrowser   # the service, on 127.0.0.1:5709
```

One install ships all three surfaces:

- the **browser service** (`agentbrowser-server`) — REST + WebSocket on
  port 5709; first start bootstraps Chromium into
  `$(brew --prefix)/var/agentbrowser/browsers`;
- the **MCP server binary** (`agentbrowser-mcp`) — a standalone stdio
  binary that proxies to the service; no Node runtime needed;
- the **CLI binary** (`agentbrowser`) — scriptable commands that also connect
  to the service; no Node runtime needed for the compiled client.

### Windows install

```powershell
# Either, once the package is accepted into winget-pkgs (not yet published):
winget install AnvaiLabs.AgentBrowser     # puts agentbrowser-server / -cli / -mcp on PATH
# Or: extract agentbrowser-windows-x64.zip from a release that ships the bundle (v1.17.1 or
# later; earlier Windows server assets are broken) and run from that folder:
.\agentbrowser-server.exe --install-browser   # optional: download Chromium now
.\agentbrowser-server.exe                     # the service, on 127.0.0.1:5709
```

`agentbrowser-windows-x64.zip` carries all three surfaces in one folder
([ADR-023](adr/023-windows-server-bundled-node.md)):

- `agentbrowser-server.exe`: a small launcher that runs the **browser service** on the bundled
  Node.js runtime (`node\`) from the bundled server tree (`server\`). The first start downloads
  Chromium and its headless shell (roughly 300 MB to download, about 700 MB on disk) into
  `%LOCALAPPDATA%\agentbrowser\browsers`, unless `PLAYWRIGHT_BROWSERS_PATH` points elsewhere.
- `agentbrowser-cli.exe` and `agentbrowser-mcp.exe`: the standalone CLI and MCP adapter (no Node
  needed). winget installs them as the commands `agentbrowser-cli` and `agentbrowser-mcp`.

Notes:
- **Nothing is installed as a Windows service.** Run `agentbrowser-server` in a terminal, or
  register it with Task Scheduler. Stop it with Ctrl+C. Killing the launcher also stops the
  server and its Chromium.
- **Settings persist like any Windows environment variable:** `setx AGENTBROWSER_API_KEYS
  "key:tenant"` (new terminals only), the user environment variables dialog, or the environment
  of a Task Scheduler action.
- **Logs** are structured JSON on stdout. Under Task Scheduler, run through a wrapper that
  redirects them, for example
  `cmd /c "agentbrowser-server >> %LOCALAPPDATA%\agentbrowser\server.log 2>&1"`.
- **MCP clients** run `agentbrowser-mcp` (winget) or the full path to `agentbrowser-mcp.exe`
  (zip), with `AGENTBROWSER_BASE_URL=http://127.0.0.1:5709` and, when keys are configured,
  `AGENTBROWSER_API_KEY`.
- **Upgrade:** `winget upgrade AnvaiLabs.AgentBrowser`, or extract the new zip over a fresh
  folder. Stop the service first. A new Playwright revision downloads its Chromium on the next
  start.
- **Uninstall:** `winget uninstall AnvaiLabs.AgentBrowser`, or delete the folder. Chromium lives
  outside the package; remove `%LOCALAPPDATA%\agentbrowser\browsers` (about 700 MB) too.
- **`AGENTBROWSER_HOME`** points the launcher at an extracted bundle somewhere else. If set, it
  must be a complete bundle; there is no fallback.
- **`AGENTBROWSER_SKIP_BROWSER_INSTALL=1`** skips the first-start download, for example when
  `PLAYWRIGHT_BROWSERS_PATH` already holds a matching Chromium.
- **The executables are not yet code-signed,** so SmartScreen may warn on first run ("More info"
  → "Run anyway"). Verify the zip against `sha256sums.txt` first.

### Release assets

Without Homebrew, take the compiled `agentbrowser-cli-<target>` and
`agentbrowser-mcp-<target>` clients from the [GitHub
Releases](https://github.com/anvai-labs/agentbrowser/releases); macOS, Linux
and Windows clients are published and need no Node runtime. The
`agentbrowser-server-<target>.tar.gz` service archive is published for macOS
and Linux. It requires Node 22 or newer plus a compatible Chromium installed under
`PLAYWRIGHT_BROWSERS_PATH`; Linux hosts must also provide Chromium's platform
libraries. The archive launcher does not download them. Windows uses the
self-contained `agentbrowser-windows-x64.zip` instead ([above](#windows-install)). The MCP
server is also
on npm as
[`@anvailabs/agentbrowser-mcp`](https://www.npmjs.com/package/@anvailabs/agentbrowser-mcp)
([ADR-014](adr/014-npm-distribution.md)). A Docker image builds from the
repo root (CI builds it every push); no registry copy is published.

### From source

```bash
pnpm install            # Node 24.21.0, pnpm 9.15
pnpm -r build
node packages/api/dist/bin.js       # the service
node packages/mcp-server/dist/bin.js  # the MCP server (stdio)
```

## Configuration

### Configuration file

Instead of many variables you can keep the settings in one JSON file. `AGENTBROWSER_CONFIG_FILE` names it with an
absolute path.

```json
{
  "profile": "local",
  "access": { "policyFile": "/Users/me/.config/agentbrowser/policy.json" },
  "network": { "gateway": true },
  "uploads": { "folders": ["/Users/me/agent-files"] },
  "downloads": { "folders": ["/Users/me/Downloads/agent"], "clamd": "tcp://127.0.0.1:3310" }
}
```

`agentbrowser-server config check [FILE]` reports what would stop the service from starting, and prints what is set
and where it came from. It starts nothing, creates nothing and shows no secrets. Its exit code is 1 when a start
would fail. It cannot tell whether the browser starts, the port is free, the scanner answers, or the stores of
the durable journal and of engagements open.

- **The file and the variables may both be used, but not disagree.** If they say different things about one
  setting, the service does not start, and names both. A blank variable counts as not set. Lists count as the same only in the same order.
- **Nothing is ignored.** Unknown names and unusable values stop the start.
- **No secrets in it.** `access.apiKeysFile` names a file with one `key:tenant` per line, and
  `network.upstreamProxyFile` one with the proxy's address and password. Both must be readable only by you.
- **Rules belong in the policy file.** The deprecated policy variables, and `AGENTBROWSER_EXTRACT_MAX_BYTES`, have no
  setting here.
- `profile` is `local` or `hosted`. `local` is described [above](#starting-with-the-local-profile) and only works on a
  loopback address; `hosted` is described [there too](#the-hosted-profile).
- Lists are JSON lists and switches are `true` or `false`. Changes need a restart. Each variable is described
  in the table further down.
- **Docker:** the image itself sets `HOST`, `PORT` and `AGENTBROWSER_ALLOW_UNAUTHENTICATED_BIND`. Leave these three out of
  the file and change them with `-e`.
- The SDK's `createManagedServer` decides the host and port of the server that it starts, so leave them out of a file
  that it should use.
- Programs that embed the service through `startServer` do not read this file.

| Setting | Variable |
| --- | --- |
| `profile` | `AGENTBROWSER_HOSTED`, `AGENTBROWSER_PROFILE` |
| `listen.allowedHosts` | `AGENTBROWSER_ALLOWED_HOSTS` |
| `listen.corsOrigins` | `AGENTBROWSER_CORS_ORIGINS` |
| `listen.allowUnauthenticated` | `AGENTBROWSER_ALLOW_UNAUTHENTICATED_BIND` |
| `listen.host` | `HOST` |
| `listen.port` | `PORT` |
| `access.policyFile` | `AGENTBROWSER_POLICY_FILE` |
| `access.apiKeysFile` | `AGENTBROWSER_API_KEYS_FILE` |
| `access.operatorKeysFile` | `AGENTBROWSER_OPERATOR_KEYS_FILE` |
| `access.policyAdminKeyFile` | `AGENTBROWSER_POLICY_ADMIN_KEY_FILE` |
| `access.grantsFile` | `AGENTBROWSER_GRANTS_FILE` |
| `browser.executable` | `AGENTBROWSER_CHROME_PATH` |
| `browser.preferBundled` | `AGENTBROWSER_PREFER_BUNDLED` |
| `browser.sandbox` | `AGENTBROWSER_CHROMIUM_SANDBOX` |
| `browser.arguments` | `AGENTBROWSER_CHROMIUM_ARGS` |
| `browser.assumeDisplay` | `AGENTBROWSER_ASSUME_DISPLAY` |
| `browser.obscura` | `AGENTBROWSER_OBSCURA_PATH` |
| `network.gateway` | `AGENTBROWSER_EGRESS_GATEWAY` |
| `network.upstreamProxy` | `AGENTBROWSER_UPSTREAM_PROXY` |
| `network.upstreamProxyFile` | `AGENTBROWSER_UPSTREAM_PROXY_FILE` |
| `network.upstreamProxyNames` | `AGENTBROWSER_UPSTREAM_PROXY_NAMES` |
| `uploads.folders` | `AGENTBROWSER_UPLOAD_ROOTS` |
| `downloads.folders` | `AGENTBROWSER_DOWNLOAD_ROOTS` |
| `downloads.maxBytes` | `AGENTBROWSER_MAX_DOWNLOAD_BYTES` |
| `downloads.clamd` | `AGENTBROWSER_CLAMD` |
| `downloads.clamdAllowRemote` | `AGENTBROWSER_CLAMD_ALLOW_REMOTE` |
| `downloads.hook` | `AGENTBROWSER_DOWNLOAD_HOOK` |
| `sessions.mode` | `AGENTBROWSER_MODE` |
| `sessions.defaultTtlMs` | `AGENTBROWSER_DEFAULT_TTL_MS` |
| `sessions.defaultIdleTimeoutMs` | `AGENTBROWSER_DEFAULT_IDLE_TIMEOUT_MS` |
| `loginBrowser.enabled` | `AGENTBROWSER_LOGIN_BROWSER` |
| `loginBrowser.profileFolder` | `AGENTBROWSER_LOGIN_PROFILE_DIR` |
| `loginBrowser.launchTimeoutMs` | `AGENTBROWSER_LOGIN_LAUNCH_TIMEOUT_MS` |
| `attach.endpoint` | `AGENTBROWSER_CDP_ENDPOINT` |
| `attach.allowUnenforcedEgress` | `AGENTBROWSER_CDP_ALLOW_UNENFORCED_EGRESS` |
| `attach.profileHint` | `AGENTBROWSER_CDP_PROFILE_HINT` |
| `attach.hostHint` | `AGENTBROWSER_HOST_HINT` |
| `journal.folder` | `AGENTBROWSER_JOURNAL_DIR` |
| `journal.anchorFolder` | `AGENTBROWSER_JOURNAL_ANCHOR_DIR` |
| `journal.keyFile` | `AGENTBROWSER_JOURNAL_KEY_FILE` |
| `journal.historyFile` | `AGENTBROWSER_JOURNAL_HISTORY_FILE` |
| `journal.restoreGeneration` | `AGENTBROWSER_JOURNAL_RESTORE_GENERATION` |
| `journal.acceptUntil` | `AGENTBROWSER_JOURNAL_ACCEPT_UNTIL` |
| `journal.namespace` | `AGENTBROWSER_JOURNAL_NAMESPACE` |
| `journal.maxRecords` | `AGENTBROWSER_JOURNAL_MAX_RECORDS` |
| `engagement.folder` | `AGENTBROWSER_ENGAGEMENT_DIR` |
| `engagement.maxBytes` | `AGENTBROWSER_ENGAGEMENT_MAX_BYTES` |
| `artifacts.maxTotalBytes` | `AGENTBROWSER_ARTIFACT_MAX_TOTAL_BYTES` |
| `artifacts.inlineMaxBytes` | `AGENTBROWSER_INLINE_ARTIFACT_MAX_BYTES` |
| `observations.snapshotTimeoutMs` | `AGENTBROWSER_SNAPSHOT_TIMEOUT_MS` |
| `observations.emptyDomMinText` | `AGENTBROWSER_EMPTY_DOM_MIN_TEXT` |
| `observations.emptyDomMinNodes` | `AGENTBROWSER_EMPTY_DOM_MIN_NODES` |
| `observations.nestedMaxTopElements` | `AGENTBROWSER_NESTED_UNOBSERVABLE_MAX_TOP_ELEMENTS` |
| `log.level` | `AGENTBROWSER_LOG_LEVEL` |

### Environment variables

The MCP process uses only environment variables; the service can also use the file above.
ADR-024 §4 classifies the **service** settings (the table there stops at the service; MCP, CLI
and launcher variables below are out of its scope) into four classes:
**policy-bearing** — they decide operator policy: the four deprecated ones (`ALLOW_LOOPBACK`,
`ALLOWED_CIDRS`, `APPROVAL_POLICY`, `MAX_RESPONSE_BYTES`), which cannot be combined with
`AGENTBROWSER_POLICY_FILE`, and the budgets (`EXTRACT_MAX_BYTES`, `INLINE_ARTIFACT_MAX_BYTES`,
`DEFAULT_TTL_MS`, `DEFAULT_IDLE_TIMEOUT_MS`). Note that `AGENTBROWSER_POLICY_SHADOW`
deliberately combines with the deprecated four, since it evaluates the document they generate,
and a shadow flag alongside a policy file is simply ignored. **Floor inputs** — they change what
the floor itself enforces: `HOSTED` and the CDP attachment pair. **Bootstrap** — where things
are: keys, paths, ports, hosts, timeouts, log level. **Trusted operator configuration** —
`AGENTBROWSER_CHROMIUM_ARGS` and `AGENTBROWSER_CHROMIUM_SANDBOX`, security-relevant input that
changes what the browser may do. Entries below name their class where it matters; the two policy-file rows are marked
policy-bearing by role (the ADR's table predates them and files them under bootstrap).
The CLI also has explicit flags. SDK embedders provide `ClientOptions.baseUrl`
and `ClientOptions.apiKey`; the SDK does not read these environment variables.

| Variable | Who reads it | Meaning |
| --- | --- | --- |
| `AGENTBROWSER_API_KEYS` | service | Bearer auth for `/v1`, format `key:tenant[,key:tenant...]`. **Without it, `/v1` is unauthenticated** — the service logs a loud warning at startup. Each key maps to one tenant; sessions are isolated per tenant. An explicitly empty, malformed or conflicting key list aborts startup; unset the variable for intentional trusted-local mode. |
| `AGENTBROWSER_API_KEYS_FILE` | service entrypoint | The same keys from a file, one `key:tenant` on each line, readable only by its owner. Not together with `AGENTBROWSER_API_KEYS`. |
| `AGENTBROWSER_CONFIG_FILE` | service entrypoint | Absolute path of the [configuration file](#configuration-file). |
| `AGENTBROWSER_POLICY_FILE` | service entrypoint | **Policy-bearing**: load a Cedar policy document and make it every operator decision (approvals, egress exceptions, capabilities, limits). Start from the [secure starter policy](policy.md#start-here-the-secure-starter-policy). Combining it with any policy-bearing variable (`ALLOW_LOOPBACK`, `ALLOWED_CIDRS`, `APPROVAL_POLICY`, `MAX_RESPONSE_BYTES`) or embedder option is a startup refusal naming every conflict. See [policy](policy.md). |
| `AGENTBROWSER_POLICY_SHADOW` | service entrypoint | **Policy-bearing**: `1` evaluates the document this environment would generate alongside the legacy decisions — legacy decides, divergences warn with both rule ids. Preview a migration without changing behavior. See [policy — shadow mode](policy.md#shadow-mode). |
| `AGENTBROWSER_API_KEY` | MCP server, CLI | The bearer key sent to the service; CLI `--api-key` takes precedence. |
| `AGENTBROWSER_API_KEY_FILE` | MCP server | A file holding that key, readable only by its owner. Use instead of `AGENTBROWSER_API_KEY`; not on Windows. |
| `AGENTBROWSER_BASE_URL` | MCP server | Service location; default `http://localhost:5709`. The CLI uses `--base-url`, not this variable. |
| `AGENTBROWSER_LOG_LEVEL` | service | `debug`, `info` (default), `warn` or `error`, case-insensitive. Unknown values print a warning and use `info`. `warn` drops successful-operation lines; `error` also drops failed operations, including policy and approval denials, so alert on the `errors_total` metric rather than on logs at that level. Logs are structured JSON, scrubbed of registered secrets. |
| `AGENTBROWSER_SHUTDOWN_ON_STDIN_EOF` | service entrypoint | `1` = shut down cleanly (closing all sessions and browsers) when stdin closes. Opt-in lifeline for a supervising launcher: if the launcher is killed, the OS closes the pipe and the server still exits instead of orphaning Chromium. Leave unset under service managers that give the server an empty stdin (it would stop immediately). |
| `AGENTBROWSER_ALLOW_LOOPBACK` | service entrypoint | Set `1`/`true` to disable the loopback/unspecified-address block (127/8, `0.0.0.0`, `::1`, `::`, `localhost` hostnames) for **all** sessions on this server — local-machine testing against `127.0.0.1` dev servers. Startup-only; session/request input can never set it. **With this set, visited pages can reach every other loopback service (databases, dev daemons).** This server's own port and its attached Chrome's debugging port stay refused ([`floor.self`](policy.md#the-floor)); prefer a policy file that opens single ports. Cloud-metadata blocking and session host restrictions still apply. Loud warning at startup. |
| `AGENTBROWSER_ALLOW_UNAUTHENTICATED_BIND` | service entrypoint | `1`/`true`/`yes`: allow the service to **bind beyond loopback without `AGENTBROWSER_API_KEYS`** — otherwise a `HOST=0.0.0.0` (or LAN-address) bind refuses to start. For environments where exposure is already the operator's explicit decision, such as a container whose ports must be published to be reachable (the Docker image sets this itself); the wide-bind `Host` check still applies on this path. **Not the same variable as `AGENTBROWSER_ALLOW_LOOPBACK`** (that one governs what visited *pages* may reach; this one governs where the *service* may listen). Keyless remote access without either variable: use an SSH tunnel to the loopback listener instead. |
| `AGENTBROWSER_ALLOWED_CIDRS` | service entrypoint | Comma-separated operator private-IP exceptions, e.g. `192.168.1.89/32,fd12::/64`. Unset/blank: none. Invalid CIDRs or empty list entries abort startup; `/0` warns. Loopback, metadata and session host restrictions still apply. Metadata includes the whole link-local ranges (`169.254.0.0/16`, `fe80::/10`), so a CIDR exception cannot reach link-local devices. |
| `AGENTBROWSER_CLAMD` | service entrypoint | The ClamAV daemon that must clear every downloaded file: an absolute socket path (not on Windows), or `tcp://127.0.0.1:3310`. Unset: files are not scanned, with a startup warning. An invalid value aborts startup. See [scanning downloads](#scanning-downloads). |
| `AGENTBROWSER_CLAMD_ALLOW_REMOTE` | service entrypoint | `1`: accept a `tcp://` address on another machine. Downloaded files then cross the network unencrypted. |
| `AGENTBROWSER_DOWNLOAD_HOOK` | service entrypoint | Your own program that must clear every downloaded file: an absolute path, or a JSON array with its arguments, e.g. `["/usr/local/bin/check-file","--strict"]`. Startup is refused when it is missing or, except on Windows, not executable or writable by every user. Only this file is checked, not its folder or its arguments. See [your own check](#your-own-check). |
| `AGENTBROWSER_MAX_DOWNLOAD_BYTES` | service entrypoint | The largest file a session may download, from 1 to 2147483648 (2 GiB). Sessions get this limit unless they ask for less with `maxDownloadBytes`. Unset: 10 MiB, or up to 20 MiB for a session that asks. An invalid value aborts startup. See [large files](#large-files). |
| `AGENTBROWSER_DOWNLOAD_ROOTS` | service entrypoint | Absolute directories that downloads may be saved into, separated as in `PATH` (`:`; `;` on Windows), e.g. `/Users/me/Downloads/agent`. Unset: downloads are kept only as artifacts. A relative or empty entry aborts startup. See [saving downloads](#saving-downloads-to-a-folder). |
| `AGENTBROWSER_UPLOAD_ROOTS` | service entrypoint | Absolute directories that `upload` and `uploadAt` may read from, separated as in `PATH` (`:`; `;` on Windows), e.g. `/Users/me/outbox`. Symbolic links are resolved first. Unset: any file the service user can read, with a startup warning. A relative or empty entry aborts startup. AgentBrowser's own key, policy, journal, engagement and login-profile files, and `/proc`, `/sys` and `/dev`, are refused either way. **The service cannot know a file that only your launcher reads (such as the Homebrew `env` file holding API keys), the profile of an attached Chrome, saved artifacts, or a hard link into one of its directories: set roots to keep them out of reach.** |
| `AGENTBROWSER_UPSTREAM_PROXY` | service | An HTTP proxy that all connections have to leave through, e.g. `http://user:password@proxy.example:3128`. Needs `AGENTBROWSER_EGRESS_GATEWAY=on`. See [Through your own proxy](#through-your-own-proxy). |
| `AGENTBROWSER_UPSTREAM_PROXY_FILE` | service entrypoint | The same address from a file with one line, readable only by its owner. Not together with `AGENTBROWSER_UPSTREAM_PROXY`. |
| `AGENTBROWSER_UPSTREAM_PROXY_NAMES` | service | `here` (default): AgentBrowser looks up host names and checks the addresses. `proxy`: only the proxy can, so **addresses are not checked**. |
| `AGENTBROWSER_CORS_ORIGINS` | service entrypoint | Comma-separated exact browser origins (`scheme://host[:port]`) allowed to call the API and to receive CORS headers, e.g. `https://console.example`. Unset/blank: none — cross-origin browser requests are refused with `403 FORBIDDEN` and no CORS headers are sent; the same-origin [operator panel](#browser-request-guard) still works. Malformed origins or empty list entries abort startup. `*` disables the origin check (loud warning). Merged with `ServerOptions.corsOrigin`. |
| `AGENTBROWSER_ALLOWED_HOSTS` | service entrypoint | Comma-separated hostnames (no port) accepted in the `Host` header in addition to loopback names, e.g. `agentbrowser.internal`. Without API keys only loopback names are accepted on **any** bind (DNS-rebinding defense), so Compose/LAN clients that use a container or host name must be listed here; setting the list also enables the Host check on keyed wide binds. See [browser request guard](#browser-request-guard). |
| `AGENTBROWSER_MAX_RESPONSE_BYTES` | service entrypoint | Per-response network byte cap, default 10485760 (10 MiB). Startup-only decimal integer from 1 to 67108864 (64 MiB); unset/blank keeps the default, invalid input aborts startup. Example: 33554432 for large LinkedIn JavaScript bundles. Applies to all sessions on that server; session input cannot raise it. Host/SSRF rules remain intact. Distinct from extraction and download budgets. Playwright buffers before its actual-byte check, so this does not bound peak transport memory. |
| `AGENTBROWSER_CHROME_PATH` | service (Playwright engine) | Explicit Chrome binary for headed sessions; wrapper scripts included ([ADR-013](adr/013-headed-sessions-and-walled-logins.md)). When set, branded-Chrome auto-detection is skipped — an existing path launches that exact binary, a missing path falls back to bundled Chromium ([ADR-016](adr/016-branded-chrome-first-headed-launches.md)). |
| `AGENTBROWSER_PREFER_BUNDLED` | service (Playwright engine) | `1`/`true` skips branded-Chrome auto-detection for headed sessions — always launches bundled Chromium, for deterministic CI and test farms ([ADR-016](adr/016-branded-chrome-first-headed-launches.md)). An explicit `AGENTBROWSER_CHROME_PATH` still wins. |
| `AGENTBROWSER_OBSCURA_PATH` | service entrypoint | Absolute path of the Obscura program, v0.3.0 exactly. Lets sessions ask for `engine: "obscura"`, which only opens and reads pages. Needs `AGENTBROWSER_EGRESS_GATEWAY=on` ([ADR-038](adr/038-obscura-read-only-preview.md)). |
| `AGENTBROWSER_CHROMIUM_SANDBOX` | service (Playwright engine) | `1`/`0`: run launched Chromium, including the login browser, inside its OS sandbox. Default: on for macOS and Windows; **off on Linux, with a startup warning**, because containers and some distributions deny the unprivileged user namespaces it needs (2.0 will require it there). Any other value aborts startup. There is no automatic fallback: if Chromium cannot start its sandbox, the startup preflight aborts the service, or pages fail to open if the preflight is skipped. This also happens when the service itself runs inside another sandbox, such as macOS `sandbox-exec`; set `0` there. `--no-sandbox` in `AGENTBROWSER_CHROMIUM_ARGS` counts as off for every launch and conflicts with `1`. Session diagnostics report `chromiumSandbox`. |
| `AGENTBROWSER_CHROMIUM_ARGS` | service (Playwright engine) | **Security-relevant** (ADR-024 §4: trusted operator input that changes what the browser may do). Extra Chromium launch flags, space-separated, appended to **headed chromium launches only** — an engine-level escape hatch for Chromium policies the page stack cannot override (e.g. Local Network Access enforcement against a LAN-hosted console). Apart from the sandbox setting, the headless pool keeps stock launch defaults by design, firefox/webkit launches never receive the flags, and CDP attachment (operator attach or `cdpEndpoint`) cannot apply launch flags at all — the service logs a warning at engine construction if the variable is set in those cases. With a gateway, flags for proxies, name lookup, WebRTC addresses and QUIC have no effect, and the service says so. `--disable-features` replaces the list that Playwright sets. |
| `AGENTBROWSER_POLICY_ADMIN_KEY_FILE` | service | Optional, **trusted operator configuration** (ADR-026): a file with one key of 16-128 characters, which may [load a changed policy file](policy.md#changing-it-while-the-service-runs) and nothing else. Requires `AGENTBROWSER_POLICY_FILE`. It must differ from every API and operator key. Not for `AGENTBROWSER_PROFILE=local`, where the operator key does this. Keep the file readable by you alone (`chmod 600`). |
| `AGENTBROWSER_LOGIN_BROWSER` | service entrypoint | **Trusted operator configuration** (ADR-025): `1` enables the operator login browser and adds the WebRTC IP-handling flag to the shared headless pool's launches. Requires `AGENTBROWSER_OPERATOR_KEYS_FILE` (startup refuses otherwise); hosted deployments refuse the open route. See [use your login safely](use-your-login-safely.md). |
| `AGENTBROWSER_OPERATOR_KEYS_FILE` | service | **Trusted operator configuration** (ADR-025): a file of `key:tenant` lines authenticating the human operator on operator routes only (login browser, non-act approvals, leases). Exactly one tenant, no overlap with API keys, and API keys must be configured — violations abort startup. The key is never an environment variable value; only its file path is. Keep the file readable by you alone (`chmod 600`); the service warns at startup when it is not. |
| `AGENTBROWSER_EGRESS_GATEWAY` | service entrypoint | `on`: each launched Chromium session connects through its own gateway, which applies your network rules to every connection. WebSockets and server-sent events then work; see [Connections through a gateway](#connections-through-a-gateway). `off` or unset: requests are checked inside the browser, and WebSockets are closed. |
| `AGENTBROWSER_PROFILE` | service | Optional, **trusted operator configuration**: `local` lets agents ask you to open loopback and private addresses that no rule covers. Only with a loopback `HOST`. See [letting agents ask for local addresses](#letting-agents-ask-for-local-addresses). Makes the keys and the grants file itself if you set none: see [starting with the `local` profile](#starting-with-the-local-profile). `hosted` refuses those and other risky things unless a rule allows them, for a service that others use: see [the `hosted` profile](#the-hosted-profile). |
| `AGENTBROWSER_GRANTS_FILE` | service | Optional, **trusted operator configuration** (ADR-036): the absolute path of a file that records human decisions. Setting it means that an action needing approval is decided with an operator key, not by the agent. See [approving actions yourself](#approving-actions-yourself). Requires `AGENTBROWSER_OPERATOR_KEYS_FILE`. The service creates the file readable by you alone, and refuses to start if it is damaged, shared with other users, or in use by another server. Its folder must exist and be on a local disk. Needs Node.js 22.13 or later. |
| `AGENTBROWSER_JOURNAL_DIR` | service | **Trusted operator configuration** (T5 C4b): an existing, private (`0700`), local directory for the durable operation journal's SQLite store. Set together with the other required variables below (`_ANCHOR_DIR`, `_KEY_FILE`, `_RESTORE_GENERATION`, `_ACCEPT_UNTIL`) or not at all; a partial set aborts startup. Without them, durable application execution is not offered and nothing changes. |
| `AGENTBROWSER_JOURNAL_ANCHOR_DIR` | service | **Trusted operator configuration**: a separate existing, private, local directory for the journal's commit anchor. A layout the store refuses aborts startup; follow the [operator reconciliation procedure](spec/design/t5-operator-reconciliation.md), never edit the files. |
| `AGENTBROWSER_JOURNAL_KEY_FILE` | service | **Trusted operator configuration**: a file holding one `keyId:hex` line, the 32–64 byte journal fingerprint key, readable by its owner only (`chmod 600`; startup refuses otherwise on POSIX). The key is never an environment-variable value; only its file path is. Replacing the key under the same id is refused by the store. |
| `AGENTBROWSER_JOURNAL_RESTORE_GENERATION` | service | **Trusted operator configuration**: the operator-managed restore generation (1–128 letters, digits, `_`, `-`). Change it only as part of a restore, per the reconciliation procedure. |
| `AGENTBROWSER_JOURNAL_ACCEPT_UNTIL` | service | **Trusted operator configuration**: the ISO-8601 instant (with a time zone, e.g. `2027-01-01T00:00:00Z`) until which the namespace accepts new durable writes; records are kept 30 days beyond it. Immutable for a namespace: changing it under the same `AGENTBROWSER_JOURNAL_NAMESPACE` aborts startup. Once it has passed, the server starts without durable execution and opens the namespace recover-only (readable and recoverable until its retention ends). |
| `AGENTBROWSER_JOURNAL_NAMESPACE` | service | Optional (default `agentbrowser`): the journal namespace. Every start reopens it, so records survive restarts. To rotate (new horizon, key or capacity), configure a new name; the old namespace keeps its records until its retention ends. |
| `AGENTBROWSER_JOURNAL_MAX_RECORDS` | service | Optional (default 10,000, at most 1,000,000): durable writes the namespace can hold before it refuses more. Immutable for a namespace. |
| `AGENTBROWSER_JOURNAL_HISTORY_FILE` | service | Optional, **trusted operator configuration** (T5 J3d): absolute path to an owner-only (`0600`) JSON file listing at most 16 namespaces rotated away from, each with its original descriptor inputs and key file (format in [the journal section](#durable-application-writes-t5-c4b)). They stay searchable and recoverable until `retainUntil` and never accept new writes. Requires the other `AGENTBROWSER_JOURNAL_*` variables; a malformed file aborts startup, while an entry the store refuses is reported in `GET /v1/journal` and never stops the current namespace. |
| `AGENTBROWSER_JOURNAL_INITIALIZE` | service | `1` initializes an empty store on this start only; it never repairs an existing store. Remove it after the first successful start. |
| `AGENTBROWSER_LOGIN_PROFILE_DIR` | service (login browser) | **Trusted operator configuration** (ADR-025): the login browser's persistent profile directory. Default: the OS private per-user state root (`XDG_STATE_HOME`/`~/.local/state`, `LOCALAPPDATA`), outside synced and backed-up paths — keep any override equally private; the directory is enforced owner-only (POSIX `0700`, Windows owner DACL) at every launch. |
| `AGENTBROWSER_LOGIN_LAUNCH_TIMEOUT_MS` | service (login browser) | Optional (default 120000, accepted range 5000–600000; invalid values warn and fall back): how long the login browser's launch may take, covering both the window launch and the binary-version probe. The generous default is deliberate — endpoint-security software can add tens of seconds to a browser launch (measured: branded Chrome under `brew services` took 23 s with an antivirus EndpointSecurity extension active and 1.0 s with it disabled), and Playwright's unconfigurable 30 s default left only 7 s of room: exceeding it aborts the launch *after* Chrome has drawn its window, which presents as a window that opened and then stopped responding. Every open logs its elapsed time, and warns past 10 s. |
| `AGENTBROWSER_ARTIFACT_KEY` | service | HMAC key for the artifact download-token check (`?token=`); unset, a random per-process key is used. No route currently issues tokens, so artifact access is by session ownership and this key has no practical effect today. |
| `AGENTBROWSER_ARTIFACT_MAX_TOTAL_BYTES` | service | Aggregate in-memory artifact ceiling, in bytes. Default 268435456 (256 MiB); must be at least the 10 MiB per-artifact ceiling, and invalid values abort startup. When full, the oldest artifact of the tenant holding the most is evicted (fair share: no tenant is pushed below an equal share by others). |
| `AGENTBROWSER_DEFAULT_TTL_MS` | service | Operator-level default session TTL (ms); per-session `ttlMs` still wins. Unset/garbage → the 4.375-hour default. |
| `AGENTBROWSER_EXTRACT_MAX_BYTES` | service | Hard ceiling for complete compact JSON extraction responses, including evidence, in UTF-8 bytes. Default 1048576 (1 MiB). A positive decimal safe integer; invalid/empty values abort startup. Per-request `maxBytes` may only lower this ceiling. |
| `AGENTBROWSER_DEFAULT_IDLE_TIMEOUT_MS` | service | Operator-level default idle timeout (ms); per-session `idleTimeoutMs` still wins. Unset/garbage → the 10-min default. Useful for deployments that are mostly headed human-in-the-loop flows. Idle expiry destroys the session browser profile — a credential created inside it (e.g. a WebAuthn passkey) is gone with the context, recoverable only by an operator-side credential reset; the service logs `session.idle-expired` at the cleanup sweep, which can lag actual expiry by up to the sweep interval. |
| `AGENTBROWSER_MODE` | service and MCP server | Service value `bounty` selects bounty session defaults (headed, idle 1h, TTL 4h, contained pacing 5/s). MCP: fixed tool profile for this MCP connection: `qa` (default), `operations`, `audit`, `appsec`, `bounty`, `forms` or `application`. An invalid value aborts startup. See the [MCP server README](https://github.com/anvai-labs/agentbrowser/blob/main/packages/mcp-server/README.md). |
| `AGENTBROWSER_SESSION_ID` | MCP server | Operator-configured delegated-session binding: the MCP server drives that one session with its current delegated credential ([delegated sessions](delegated-sessions.md)). Unrelated to the CLI. |
| `AGENTBROWSER_HOSTED` | service entrypoint | `true`/`1` declares a hosted deployment (default `false`/`0`); hosted mode refuses operator CDP attachment. Any other value aborts startup. |
| `AGENTBROWSER_APPROVAL_POLICY` | service entrypoint | Operator approval policy as a JSON object; see [operator approval policy](#operator-approval-policy). |
| `AGENTBROWSER_CDP_ENDPOINT` / `AGENTBROWSER_CDP_ALLOW_UNENFORCED_EGRESS` | service entrypoint | Operator Chrome attachment: a loopback `http://127.0.0.1:<port>` endpoint plus an explicit `true` acknowledging that the attached profile is outside network containment. Both are required together; see [attach to a dedicated operator Chrome profile](#attach-to-a-dedicated-operator-chrome-profile). If the daemon runs under a service manager (e.g. `brew services`), set these through the supported service-environment path — the Homebrew formula merges an owner-only `~/.config/agentbrowser/service.env` into the service environment at every start (fail-open if absent; hand-edited generated plists are silently rewritten by the next `brew services restart`) ([ADR-034](adr/034-cross-machine-operator-attach.md)). |
| `AGENTBROWSER_INLINE_ARTIFACT_MAX_BYTES` | service | Largest artifact (screenshot, PDF) returned inline as base64 in a response, in bytes. Default 262144 (256 KiB); larger artifacts are returned by reference. Values clamp at the artifact store's 10 MiB ceiling; negative or invalid values keep the default. |
| `AGENTBROWSER_CDP_PROFILE_HINT` | service entrypoint | Operator profile basename shown to agents in the session view's self-identifying `attachment` line (ADR-034): the basename of the `--user-data-dir` you launched the operator Chrome with (e.g. `agentbrowser-operator-profile`), never a full path. Path-like values are refused with a startup warning and no profile hint is shown. Optional; without it the attachment line still names the daemon host (`hostHint` — local deployments only, see `AGENTBROWSER_HOST_HINT`). |
| `AGENTBROWSER_HOST_HINT` | service entrypoint | Explicit daemon host name shown to agents in the session view's self-identifying `attachment` line (ADR-034). By default the line names the host only in **local** deployments (the hostname's first label); hosted and multi-tenant deployments ship **no** host hint at all — a hostname is the first host-identity fact the session view has ever carried, and labels like `ip-10-0-5-42` publish private addressing to every tenant's agent. Set this (short hostname label, no path separators; invalid values warn and show nothing) to publish a deliberate name instead. |
| `AGENTBROWSER_EMPTY_DOM_MIN_TEXT` / `AGENTBROWSER_EMPTY_DOM_MIN_NODES` | service (Playwright engine) | Apply only when the accessibility snapshot surfaced **zero** elements. If the live DOM still holds at least this much visible text (default 200 characters) **or** this many elements (default 150), the observation is flagged degraded (`empty-snapshot-nonempty-dom`) rather than reported as an empty page. Positive integers; invalid values keep the defaults. |
| `AGENTBROWSER_NESTED_UNOBSERVABLE_MAX_TOP_ELEMENTS` | service (Playwright engine) | Caps when the `nested_content_unobservable` degraded reason (TD-BROWSER-17) fires from the empty-placeholder-iframe branch: a large **visible** iframe whose document is an empty placeholder flags nested content as unobservable only while the top-level observation holds at most this many elements (default 20). The content-bearing-frame branch (a child frame with real content that contributed zero elements) uses `AGENTBROWSER_EMPTY_DOM_MIN_*` instead and is not affected. Positive integer; invalid values keep the default. |
| `AGENTBROWSER_ASSUME_DISPLAY` | process launching a browser | `1` asserts that a display is available for headed sessions; `0` asserts that none is. Unset: best-effort detection from the environment. A hint only; it cannot prove that a display server is reachable. |
| `AGENTBROWSER_MCP_VERSION` | MCP server | Overrides the reported MCP server version (development only; release binaries embed their version). Release acceptance strips it so a mis-stamped artifact cannot pass. |
| `AGENTBROWSER_HOME` | Windows launcher | Install root holding `node\` and `server\`; default: the folder of the real `agentbrowser-server.exe`. When set it must be a complete bundle; there is no fallback. |
| `AGENTBROWSER_SKIP_BROWSER_INSTALL` | Windows launcher | `1` = never download Chromium on start. |
| `PLAYWRIGHT_BROWSERS_PATH` | service, Windows launcher | Where Chromium is installed. The Windows launcher defaults it to `%LOCALAPPDATA%\agentbrowser\browsers`. It resolves `0` and relative values the way Playwright does from the server's working directory, which is the bundle's `server\` folder, not the caller's current directory. |
| `AGENTBROWSER_SNAPSHOT_TIMEOUT_MS` | service (Playwright engine) | Shared snapshot-wait budget per observation and timeout per action-time semantic check, in integer ms (1–30000; default 1000). Invalid environment values use the default; invalid explicit engine options throw. Timed-out element captures use a successful whole-document accessibility snapshot as fallback evidence, which must still match before acting. Unrelated document changes can therefore stale a fallback ref; observe again. Missing semantic evidence refuses actions, and non-timeout errors propagate. This bounds snapshot waiting, not all observation DOM work. |

Test-harness and internal variables, not operator settings: `AGENTBROWSER_VICTOR_ROOT`,
`AGENTBROWSER_VICTOR_PYTHON`, `AGENTBROWSER_MCP_BINARY`, `AGENTBROWSER_NODE` (coexistence
harness), `AGENTBROWSER_FIREFOX_EXECUTABLE` (engine-firefox tests),
`AGENTBROWSER_E2E_MCP_COMMAND` and `AGENTBROWSER_E2E_EXPECTED_VERSION` (Windows MCP end-to-end),
and `AGENTBROWSER_PRIVATE_PATH` (the CLI's owner-only file writer on Windows passes the path to
its PowerShell helper this way). `AGENTBROWSER_TEST_HEADLESS` is set by Windows CI but read by
nothing. The TypeScript SDK's
subprocess helper starts the service with `AGENTBROWSER_LOG_LEVEL=error`, or with the caller's own
non-blank `AGENTBROWSER_LOG_LEVEL` when one is set.

Port defaults to `5709`; the service binds loopback (`127.0.0.1`) by
default because it reads local files on the operator's behalf
(screenshots, upload paths) — network exposure is an explicit opt-in via
`HOST=0.0.0.0` (or `options.host`). See `ServerOptions`; port selection
rationale in [ADR-017](adr/017-default-port-5709.md). **A bind beyond
loopback without `AGENTBROWSER_API_KEYS` refuses to start** (or set
`AGENTBROWSER_ALLOW_UNAUTHENTICATED_BIND=1` where exposure is already the
operator's own decision, such as a container with published ports; the
Docker image sets this itself) — the egress policy constrains what
*browser sessions* may reach, not who may reach the *service*. An empty
`HOST=` is treated as unset, never as the `::` wide bind Node would give it.

### Browser request guard

Every request passes a browser-provenance guard before authentication and
routing, because loopback binding keeps the LAN out but not the operator's
own web browser: without it, any page they visit could call a no-keys
service (including `upload`, which reads local paths), directly or through a
DNS-rebound hostname. The guard refuses with `403 FORBIDDEN`:

- a `Host` header that is not a trusted name — loopback (`localhost`,
  `127.0.0.0/8`, `::1`) or an `AGENTBROWSER_ALLOWED_HOSTS` entry. This check
  runs on a loopback bind, whenever `AGENTBROWSER_ALLOWED_HOSTS` is set, and
  on **every bind without API keys**: a rebound page's requests are ordinary
  same-origin requests to the attacker's name, and over plain HTTP browsers
  send neither `Origin` (on GETs) nor fetch metadata, so only the `Host` name
  distinguishes them from a CLI call;
- an `Origin` that is neither in `AGENTBROWSER_CORS_ORIGINS` nor this
  service's own origin on a trusted name (the operator panel at `/operator`
  is same-origin and keeps working); `Origin: null` is refused;
- browser fetch metadata (`Sec-Fetch-Site`) other than `none` (a typed URL)
  unless the `Origin` is allowed or it is `same-origin` on a trusted name.
  Browsers send it only to trustworthy origins (HTTPS, localhost), so it adds
  cover against other local origins, e.g. a dev server on another port.

CLI, SDK and MCP clients send no `Origin` and no fetch metadata, so they are
unaffected as long as they use a trusted name.

**Wide binds** (`HOST=0.0.0.0` or a LAN address): without API keys the
service **refuses to start** — set `AGENTBROWSER_API_KEYS`, bind loopback
(`127.0.0.1`/`localhost`/`::1`), or set
`AGENTBROWSER_ALLOW_UNAUTHENTICATED_BIND=1` where exposure is already the
operator's own decision (a container whose ports must be published to be
reachable; the Docker image sets this itself). On the escape-hatch path the
Host check below still applies: only trusted names are accepted for every
client — `docker run -p 5709:5709` reached via `localhost:5709` works, but
Compose services or LAN clients that use a container or host name get 403
until that name is listed in `AGENTBROWSER_ALLOWED_HOSTS` (the service logs
this at startup). With `AGENTBROWSER_API_KEYS` set the `Host` check is
skipped unless names are listed: the bearer key is the barrier, and a
rebound page has none.

Compatibility notes:

- `Host: 0.0.0.0` (e.g. `curl http://0.0.0.0:5709`) and mapped forms such as
  `[::ffff:127.0.0.1]` are not trusted names; use `127.0.0.1` or `localhost`.
- Behind a reverse proxy that rewrites `Host` to the upstream (nginx's default
  `proxy_pass`), the browser's `Origin` is the public origin and never matches,
  so list that origin in `AGENTBROWSER_CORS_ORIGINS`; if the proxy preserves
  `Host`, list the public name in `AGENTBROWSER_ALLOWED_HOSTS` instead.
- Following a link to `/operator` from another site is refused (the navigation
  is `cross-site`); type the URL or reload.
- With `AGENTBROWSER_ALLOW_LOOPBACK` set, pages inside AgentBrowser sessions can
  reach this API by a loopback name. The engine's request interception strips
  fetch metadata, so for those pages only the `Origin` rule applies: CORS reads
  are refused, but no-cors GETs (images, scripts) reach GET routes. Run keyed
  in that mode.

## Health, metrics, and logs

| Endpoint | Purpose |
| --- | --- |
| `GET /health/live` | Liveness: the process is up. |
| `GET /health/ready` | Readiness: the service can accept sessions. |
| `GET /health` | Combined summary. |
| `GET /metrics` | Prometheus text exposition format — scrape directly. |
| `GET /openapi.json` | Machine-readable REST contract. |

The metrics surface is counters (`sessions_created_total`,
`sessions_closed_total`, `sessions_crashed_total`, …), gauges
(`sessions_active`), and per-operation latency summaries. As of 1.7.1,
summary quantiles are computed over a bounded window of the most recent
samples per series (default 1,000, configurable via
`MetricsRegistryOptions.maxSamplesPerSummary`) while `_count` and `_sum`
stay exact over all time — alert on `count`/`sum` rates; treat
quantiles as recent-window signals, not all-time promises.

Logs are JSON lines on stdout (`AGENTBROWSER_LOG_LEVEL=debug` for the
remap/engine-detail level; `warn` or `error` to quiet them). Under `brew services`, they land in
`$(brew --prefix)/var/log/agentbrowser-server.log` (errors in the
sibling `.err.log`); `brew services list` shows run state.

## Session lifecycle

### Observation and event budgets

Observation `maxBytes` measures the final redacted UTF-8 JSON, including cursor
metadata. Element pagination addresses the complete prioritized observation;
pass `continuation.nextOrdinal` as `continueFrom` while the page revision remains
unchanged. The default page contains at most 300 elements. Text and diff details
are truncated without a separate text/diff cursor; request a larger budget for
those. If identity plus the next element cannot fit, `OUTPUT_TRUNCATED` reports
`details.minBytes` instead of returning an oversized or non-advancing result.

Service event replay retains at most 500 other events / 1 MiB and 1,000 request
events / 2 MiB per session. Events over 64 KiB are dropped before replay and
broadcast. `events_dropped_total` and `events_evicted_total` expose loss with
bounded-cardinality labels. These byte counts cover serialized service ledgers,
not engine-side queues, live DOM snapshots, serialization temporaries, or total
process memory. Open approval tokens are capped at 100 per session and 1,000 in
total; a full cap returns `QUOTA_EXCEEDED` until used or expired tokens can be reclaimed.

**Filtered retained events (T10 P2-8).** `events` and `session events` share the
same replay handler. For example:

```bash
agentbrowser events SESSION_ID --url-regex '/api/' --method GET --status-class 5xx --limit 100
agentbrowser session events SESSION_ID --status-class denied --since 42
agentbrowser events SESSION_ID --stream other --type console.log --limit 100
```

Filters combine with AND. URL matching uses published HTTP origin/path, with
credentials, query and fragment removed. `--failed-only` includes recorded
failures and completed 4xx/5xx; `denied` requires typed policy evidence, so an
ordinary target 403 is not a scope denial. Passthrough intent without a terminal
status stays unknown. Native POST/PUT/PATCH terminal outcomes do not yet have
complete public replay coverage; consult the engagement ledger for those facts.
Regex patterns use bounded RE2 syntax (256 UTF-8 bytes); unsupported syntax
refuses. The new filtered path returns up to 200 matches by default (maximum
1,000) within a 256 KiB response. Resume using `nextCursor` even when no rows
match; `gap` reports evicted history. New clients refuse a server that does not
acknowledge filtering, without falling back to an unfiltered response. Existing
type-only replay behavior remains. See the [filter contract](spec/design/t10-event-replay-filters.md).

Sessions are **ephemeral by default** ([ADR-005](adr/005-ephemeral-sessions-explicit-persistence.md)):

- default TTL **4.375 hours**, default idle timeout **10 minutes** — both
  overridable per session (`ttlMs`, `idleTimeoutMs` on create), and the
  defaults themselves are operator-tunable. The only concurrency cap is
  `maxSessions` (1000), and headed sessions each own a dedicated browser, so
  a longer default also lengthens how long an idle-but-active client can
  pin browser slots; the idle timeout remains the effective reap for
  sessions no client touches.
  (`AGENTBROWSER_DEFAULT_TTL_MS` / `AGENTBROWSER_DEFAULT_IDLE_TIMEOUT_MS`);
- expiry is **lazy on access plus a 1-hour background sweep** (the
  coordinator's 30-second default is unused by the API service): a lapsed
  session is reaped the moment anything touches it, and the periodic sweep
  catches anything idle between touches, dropping its pages, listeners,
  and per-session policy state, and emitting `page.destroyed`
  (reason `session-expired`) on the session's event stream;
- closing a session (`DELETE /v1/sessions/:id`, CLI `session close`,
  MCP `close`) releases the browser context immediately and
  invalidates all of its element refs.

Engine crashes are not silent: the affected session is terminated,
removed from tracking, counted in `sessions_crashed_total`, logged at
error level, and recorded in the crash audit — callers get a typed
`ENGINE_CRASHED` error, never a hang.

### Pages: sessions are page-less by default

Creating a session launches a browser context but **no page**
([TD-BROWSER-11](td/TD-BROWSER-11-session-initial-page-race.md)). The create
response reports `pages: 0`, and the same live count appears on
`GET /v1/sessions` and `GET /v1/sessions/{id}`. Clients create pages
explicitly with `POST /v1/sessions/{id}/pages` (the MCP adapter's
`create` does this automatically for its callers). The create-page
request accepts an optional `url` that lands the new page on it immediately —
validated exactly like `navigate` (absolute http(s) URL, network policy
applies); without it the page starts on `about:blank`.

### Cookie seeding

Sessions accept a `cookies` array at create time to start from an
authenticated state ([ADR-005](adr/005-ephemeral-sessions-explicit-persistence.md),
[TD-BROWSER-6](td/TD-BROWSER-6-headed-sessions-and-credential-handoff.md)).
The wire form is strict — each cookie requires `name`, `value`, `domain`,
and `path`; a cookie shaped `{url, ...}` (as some clients produce) fails
validation with 400 `cookies[0]/domain: Required`. Convert by hand:
`url: "https://example.com/"` becomes `domain: "example.com"`,
`path: "/"`. The compatible form is exactly what
`GET /v1/sessions/{id}/cookies` exports — always re-seed from an export
rather than hand-building.

From 1.9.1, the CLI can read a local credential file without putting its contents
in shell arguments. Use an existing private directory and a fresh export filename:

```sh
agentbrowser session create --tenant local --no-headless --cookies-file /private/path/cookies.json
agentbrowser session create --tenant local --cookies-file /private/path/cookies.txt --cookies-format netscape
agentbrowser session create --tenant local --cookies-file /private/path/cookies.tsv --cookies-format chrome-devtools-tsv
agentbrowser session cookies SESSION_ID --output /private/path/cookies-export.json
agentbrowser session cookies SESSION_ID --output /private/path/seed-v1.json --with-provenance
```

JSON is the default and uses the canonical cookie array. Netscape input has seven
tab-separated columns and supports the `#HttpOnly_` prefix. Chrome DevTools TSV is
headerless with exactly twelve columns: Name, Value, Domain, Path, Expires/Max-Age,
Size, HttpOnly, Secure, SameSite, Partition Key, Cross Site Ancestor and Priority.
Select the format explicitly; different browser export layouts are refused.

File imports are bounded to 1 MiB and 1000 cookies; expired entries, malformed scope,
duplicates and unknown attributes are refused before creating a session. Partitioned
entries are refused unless `--cookies-skip-unsupported` explicitly omits the whole
entry, reporting only the omitted count. The flag does not permit malformed entries.
Do not combine `--cookies-file` with inline `--cookies`. Export creates a new file
with mode 0600, refuses existing paths and symlinks, and prints only `{count,path}`.
Without `--output`, the existing export command prints cookie values to stdout.
Importing cookies does not guarantee login; verify the authenticated page afterward.
See the [format and refusal contract](spec/design/cli-cookie-file-handoff.md).

`--with-provenance` stamps an optional `agentbrowser-cookie-seed/v1` private file
with extraction time, source/context metadata and derived cookie classes. Ordinary
session export records an unknown source context rather than inventing a default
or incognito profile. `--cookies-file` accepts this envelope and legacy arrays;
only canonical cookie rows go to session creation. Metadata is advisory and does
not grant access or prove that a login transfers. Unknown fields, size bounds,
whole-cookie partition refusal/omission and exclusive mode-0600 output still apply.

Seeds containing `cf_clearance` or `datadome` emit a create/status warning: those
fingerprint-bound cookies may fail in a different browser context even on the same
machine. Google session seeds can also rotate or be invalidated independently.
Extract immediately before reuse and verify identity using a fresh authorized
response; a DOM that still looks logged in is insufficient. These hints never print
cookie values and never bypass a challenge. Protected operator-cookie sessions
retain export refusal. Live reseed and automated CDP extraction remain separate
activation gates; see [ADR-033](adr/033-cookie-seed-provenance-and-reseed.md).

Two engine-side behaviors worth knowing: an empty `cookies: []` is
silently skipped (so exporting before the site has set anything yields
nothing to seed), and `__Host-`-prefixed cookies are automatically
rewritten to the host-only + Secure form Chromium demands (`__Secure-`
cookies pass through unchanged and must already carry `secure: true`,
which an export includes).

## Choosing an engine

### Download types

A download's `contentType` comes from the file's first bytes for common formats (PDF, images, ZIP,
Office, archives, programs). CSV, TSV, JSON, XML, Markdown and plain text are typed by name.
Otherwise it is what the website said, or `application/octet-stream`. `warnings` tells the agent when
the name of a common format does not match the content, and when the content or the name is that of a
known kind of program. It cannot name every kind: a Windows installer called `.doc`, for example,
looks like an old Office file. A warning does not block the file: use a scanner or a hook for that.

### Saving downloads to a folder

Downloads are kept as artifacts, which expire. To let agents keep files, set
`AGENTBROWSER_DOWNLOAD_ROOTS` to folders of your choice. An agent then passes `saveTo` (CLI:
`--save-to`) with an existing folder inside one of them, and the answer's `savedPath` names the file.

- Without the setting, or for any other folder, the download is refused as
  `operator.download-roots` before anything is fetched. Symbolic links are resolved first.
- A file is saved only after every scanner and hook passed it. The artifact is stored too.
- Nothing is replaced: a second `report.pdf` becomes `report (1).pdf`.
- Path separators, control and invisible characters, leading dots and names that Windows treats
  specially are changed. Long names are shortened.
- The file is readable by the service user only and not executable. On macOS and Windows it is marked
  as downloaded, so the system can warn before it is opened. Linux has no such mark.
- The file gets its name only once it is complete. This needs hard links, so a folder on a disk
  without them, such as exFAT, does not work.
- If saving fails, the download still succeeds as an artifact, with a warning and no `savedPath`.

Every client that may download can save there, and files are not removed or limited in total. Choose
folders made for this, never one whose files are run or loaded automatically, and do not let
untrusted users change them.

### Large files

An artifact holds at most 10 MiB. For larger files, set `AGENTBROWSER_MAX_DOWNLOAD_BYTES`,
`AGENTBROWSER_DOWNLOAD_ROOTS` and, for files that a page downloads, `AGENTBROWSER_EGRESS_GATEWAY=on`.

- Such a file needs `saveTo`. Without it the answer is `download.needs-folder`; a file that a page
  downloaded can then still be collected with `saveTo`.
- The folder has the only copy. The answer has `savedOnly: true`, and reading its artifact fails.
- Large files go through the scanners and into the folder piece by piece, so they cost little memory.
  They do need disk space in the system's temporary folder. A session keeps files of up to twice the
  limit there until they are collected, and gives up the oldest first. It also has at most two files
  in progress, so plan for four times the limit for each session.
- Chromium is told to stop a file that gets too large. It reports progress only now and then, so a
  fast site can go some hundred megabytes over first. Firefox and WebKit only tell the size at the end.
- Fetching and scanning together get about four minutes. Set ClamAV's `StreamMaxLength`,
  `MaxFileSize` and `MaxScanSize` to match, or it refuses large files or passes parts that it did not read.
- The limit for page responses also stops files that a page downloads, in these cases: without the
  gateway, in scope and bounty sessions, and when you set that limit yourself
  (`AGENTBROWSER_MAX_RESPONSE_BYTES`, or `maxResponseBytes` in a policy file).

### Scanning downloads

With `AGENTBROWSER_CLAMD` set, every file downloaded by URL or captured from a page is sent to a
running `clamd`, and only an exact `OK` lets an agent reference it. A threat, a busy, silent or
stopped daemon, and an unknown reply all refuse the file. AgentBrowser does not install, start or
update ClamAV.

- **Keep signatures current** with `freshclam`. The service warns at startup when `clamd` does not
  answer or its signatures are more than 7 days old. It does not check again later. Some packages of
  ClamAV 1.5 and later, such as Ubuntu's, need `EnableVersionCommand yes` in `clamd.conf` for this.
- **Turn on two alerts in `clamd.conf`.** By default ClamAV reports encrypted archives, and files
  over its scan limits, as clean: set `AlertEncrypted yes` and `AlertExceedsMax yes`.
- **Know what ClamAV still passes.** It answers `OK` for a damaged archive it cannot open, and for
  RAR contents when `libclamunrar` is not installed (Debian and Ubuntu package it separately).
- **Set `StreamMaxLength`** to at least the largest download you allow. Larger files are refused,
  often as `download.scanner-unavailable`, because `clamd` hangs up while the file is being sent.
- **Prefer a Unix socket** readable only by the service user. `clamd` has no authentication, so its
  TCP port on this machine is closed to browser sessions (`floor.self`). A scanner on another machine
  gets no such protection: keep it out of the sessions' egress policy.
- `scan: clean` means no known threat matched. It does not prove a file is safe. Text an agent reads
  with `page_fetch` is not scanned.

#### Your own check

`AGENTBROWSER_DOWNLOAD_HOOK` runs a program of yours on every downloaded file, after ClamAV when both
are set. Every check must pass. The file arrives on standard input, and the exit code is the answer:

| Exit code | Meaning |
|---|---|
| `0` | Clean |
| `10` | Threat found; the first line of output may name it (no spaces, up to 100 characters) |
| `11` | The file could not be checked |
| Anything else | No verdict, so the file is refused as `download.scanner-unavailable` |

`AGENTBROWSER_DOWNLOAD` holds JSON with `sha256`, `size`, `contentType`, `sessionId`, and, when known,
`filename`, `sourceOrigin` and `tenantId`. **The name and type come from the website or the agent: never
build a shell command from them.** Each run starts in its own empty temporary folder, also named by
`TMPDIR`, which is deleted afterwards. Write only there: `mktemp` on macOS ignores `TMPDIR`. A script should use `set -eu`, so that a failed step does not
end in `0`. This one wraps a scanner that exits `0` for clean and `1` for a threat, as
`clamscan` does (add `--alert-encrypted=yes --alert-exceeds-max=yes`, or it passes what it skipped):

```sh
#!/bin/sh
set -eu
scanner=/usr/local/bin/my-scanner
[ -x "$scanner" ]  # Without this, macOS reports a missing scanner as a threat.
cat > "$TMPDIR/file"
result=0
"$scanner" "$TMPDIR/file" > /dev/null || result=$?
case $result in
  0) exit 0 ;;
  1) exit 10 ;;
  *) exit 11 ;;
esac
```

The program is started without a shell. Of the service's environment it gets only `PATH`, `HOME`
and `LANG` (and `SystemRoot` on Windows), never API keys. Its error output is discarded, and more than 4 KB
of output refuses the file. Programs it started are
killed when it ends, and all of them when time runs out (20 seconds for all checks together); on
Windows, only the program itself. If the service crashes, a running program and its folder are left
behind. It runs as the service user and is not
sandboxed. On Windows it must be an `.exe`.

### Egress and download limits

Delivery note: the direct-download and captured-download improvements below
merged into `develop` in [PR 80](https://github.com/anvai-labs/agentbrowser/pull/80).
This is a partial correction, not browser containment: R4 remains open in the
delivery tracker (formerly docs/engineering-review-remediation.md). Integration into `develop`
does not itself publish a release.

Direct URL downloads validate every redirect and resolved address, pin the
validated connection address, and bound decoded bytes and the whole-operation
deadline. Captured browser downloads are disabled unless `allowDownloads` is
enabled. Completed captures have unique `downloadId` values; collect by ID when
filenames repeat. Collection consumes the retained bytes, and page close drops
uncollected captures. A session keeps at most 100, and at most twice its size limit (at least 20 MiB) of them.

These are application limits, not a process-isolation guarantee. Playwright's
interception fetch buffers a response before the actual-size check, and its
connection resolution is separate from the policy DNS check. Firefox and WebKit
downloads can also occupy temporary disk before the completed-file size check. Untrusted
multi-tenant deployments need network-enforced egress and memory/disk quotas at
the process/container boundary described by ADR-008; trusted local deployments
retain that explicit deferral.

**Live-push transports are closed under any active policy.** Every
policy-bearing session on the launched-engine lanes — the default SSRF
policy included — also closes page WebSocket upgrades cleanly (close code `1014`, reason
`blocked by egress policy`): Playwright's fetch/fulfill proxy breaks
allowed-WebSocket forwarding (verified upstream limitation, Playwright
1.62.1), so the engine denies upgrades instead of letting them fail
opaquely. This is a deliberate containment decision, not a defect. (The operator
`cdp-attach` lane is the recorded exception: a session policy is still
attached to it, but the lane runs navigation-preflight-only and installs
neither the choke point nor the WS deny handler — its unenforced-egress
terms are admission-gated and loudly warned.) When
driving live-updating SPAs, expect WebSocket-pushed state to never
arrive: treat a long-running server-side action as fire-and-reload
(navigate/reload, then observe the final state), or poll a REST
endpoint. The diagnostic that distinguishes this from a site or bot
wall: a page WebSocket closing with `1014` / `blocked by egress policy`
is this engine behavior. `allowServiceWorkers: true` restores
service-worker transport only — it does not restore WebSocket
transport. Mechanism note (inferred from the choke point, not
separately reproduced): the same fetch/fulfill interception buffers
responses to completion, so incremental push over streamed HTTP (SSE)
cannot stream through it either. A transport-level fix requires an
interception layer that can forward WebSockets (OS/CDP-level proxy),
which the `context.route` fetch/fulfill design cannot provide — the
candidate mechanisms are gated as failed in
the egress-transport feasibility study (removed 2026-10), and
the [threat model](threat-model.md) carries the enforcement-boundary
caveats (page-routing coverage only, no worker guarantee, explicit
`off`/no-policy modes unguarded).

### Engagements (authorized testing)

Bounty research uses two windows: a dedicated persistent operator Chrome for
identity and exploration, then a fresh scoped, marked, ledgered evidence pass.
The operator CDP lane is explicitly **unenforced** (navigation preflight only):
human discipline must enforce program scope and traffic caps. Headed launched
contexts can also be fingerprinted. See the [three-command workflow and transfer
prerequisites](spec/modes/bounty.md#three-command-workflow).

`session create --mode bounty` defaults contained sessions to headed, idle 1h,
TTL 4h and 5 requests/s; explicit request settings and configured service timeout
defaults win. An existing scope rate cap is preserved. Set a lower program cap
explicitly. CDP sessions get no enforced pacing. CLI creation returns `pages: 0`:
use `page create SESSION --url URL` for the evidence reproduction; MCP ordinary
create includes an initial page id.

**Engagement scope for authorized testing (`policy.scope` /
`--scope-file`).** Sessions can pin an engagement — exhaustive
`allowedHosts` (`.suffix` covers subdomains only; list the apex
explicitly), per-host path prefixes (segment-boundary matched), a
method allowlist, identity bindings (a marked request is denied on any
host not bound to that identity), an expiry instant, and a total
request budget including redirect hops. The scope is the outermost
restrict-only layer of the session's policy chain: every request and
every redirect hop is checked, and a spent budget stops all further
traffic (downloads included — each hop of a redirecting download is
charged once). Surfacing: service `navigate` preflights the scope, so
its denials are typed `POLICY_DENIED` errors carrying `SCOPE_*`
reasons (`SCOPE_HOST_DENIED`, `SCOPE_PATH_DENIED`, `SCOPE_METHOD_DENIED`,
`SCOPE_IDENTITY_DENIED`, `SCOPE_EXPIRED`, `SCOPE_BUDGET_EXHAUSTED`);
traffic denied at the wire (a redirect hop, act-driven navigations,
subresources) is reported with `reason: egress_policy` plus the same
`scope` sub-code on the navigate `blocked` result and on `request.failed`
events (T10 M2). Downloads and `page_create` redirects do not carry it
yet. Identity
bindings on well-known headers (`host`, `content-length`, ...) are an
operator footgun — bind application identity headers only. CLI:
`session create --scope-file scope.json`
(1 MiB bound, no symlink follow). See
[the design record](spec/design/t7-scope-enforcement.md) for the model
and its stated residuals.

| Scoped create request | Result |
| --- | --- |
| `scope` under `policy` | validated; the session is scoped |
| `scope` at the top level | refused, `400 INVALID_REQUEST` (it would skip validation) |
| `+ cdpAttach` | refused, `400 INVALID_REQUEST`, `floor.cdp.options` |
| `+ allowServiceWorkers: true` | refused, `400 INVALID_REQUEST`, `scope.lane.serviceWorkers` |
| an unknown field (scope, path rule, identity binding, program) | refused, `400`: a restriction the server cannot enforce is never ignored |

Program restrictions (T10 M3) only narrow. Each denial reuses an existing sub-code:

| Field | Meaning | Denial |
| --- | --- | --- |
| `excludeHosts` | exact or `.suffix` hosts removed even when `allowedHosts` admits them | `SCOPE_HOST_DENIED` |
| `excludePaths` | `[{hostSuffix?, prefix}]` segment-bounded prefixes removed, even inside a `pathRules` prefix | `SCOPE_PATH_DENIED` |
| `allowedSchemes` | e.g. `["https"]`; lowercase, no `:` | `SCOPE_HOST_DENIED` |
| `allowedPorts` | e.g. `[443, 8443]`; a URL without a port uses its scheme's default (80/443) | `SCOPE_HOST_DENIED` |
| `rateLimit` | `{requests, perSeconds}`: at most that many in-scope requests per window (every redirect hop counts). A request over the limit **waits** for a slot, for up to 15 s including time queued behind others; one that would wait longer is denied at once, so nothing is sent after its navigation has given up (Playwright's navigation timeout is 30 s). `stop()` (ledger full, session closing) wakes waiting requests, which are then denied. The dry run and preflight never wait; the status reports how many requests were paced | `SCOPE_RATE_LIMITED` (past the 15 s cap) |
| `program` | `{id, version?, authorizedBy, authorizedAt}`: recorded in the scope status and the ledger, never enforced | — |

A scheme, port or exclusion rule that cannot be checked because a request carries no URL denies
(fail closed). Exclusions match a canonical path: percent-escapes decoded, case folded, repeated
`/` and `\` collapsed, `;params` and NUL tails cut, trailing dots and spaces stripped per segment,
and dot segments resolved, both with and without decoding an encoded `/` first. So `/%61dmin`,
`/Admin`, `//admin`, `/admin;x=1`, `/admin.`, `/admin%00.php` and `/ADMIN%2F..%2Fpublic` all fall
under an `/admin` exclusion (over-matching only narrows). Unicode format characters (for example
a right-to-left override) are not stripped: a stated residual. Dot-and-space segments (`..%20`, `...`) are read both as
`..` and as dropped. Over-matching has visible effects: an encoded slash splits a segment, so
an exclusion of `/files/a` also refuses `/files/a%2Fb`.
Allow-side `pathRules` match the literal path, so those spellings fall outside them. `program` is
recorded as given in the scope status and the ledger: keep personal data you do not want
retained out of `authorizedBy`. A server older than 1.24.0 ignores unknown scope fields: confirm what is in effect
with `session scope <id>` before relying on a restriction.

| Read the scope (T10 M2) | REST | SDK | CLI |
| --- | --- | --- | --- |
| scope in effect, budget used/remaining, expiry, denials by sub-code | `GET /v1/sessions/{id}/scope` | `sessions.scopeStatus(id)` | `session scope <id>` |
| dry run: would the scope rules allow this now? (no budget, no denial counted) | `GET /v1/sessions/{id}/scope/check?url=…&method=…` | `sessions.checkScope(id, {url, method})` | `session scope-check <id> <url> [--method M]` |

Identity bindings report header and hosts only; a marker value is never returned. The dry run
judges the host, path, method (default `GET`), expiry and budget rules; it does not evaluate
identity bindings (no headers are taken), and the base policy and DNS still apply when the
request is made.

**Importing a program scope (T10 M3).** `agentbrowser scope import FILE --from h1|bugcrowd|text`
converts a published program scope offline. Nothing is guessed:

```
program file ─▶ scope import ─▶ decisions (in / out / refused / ignored) ─▶ scope.json ─▶ session create --scope-file
```

| Program entry | Becomes |
| --- | --- |
| `*.example.com` | `.example.com`: subdomains only; the apex only when listed |
| exact host or IP | an exact host |
| URL with a path | the host plus a host-bound path rule, unless another entry puts the whole host in scope; a trailing `/*` means the bare prefix (`/admin/*` → `/admin`) |
| out-of-scope host or URL | `excludeHosts` / `excludePaths`, or dropped when already outside the scope |
| ambiguous wildcard (`api.*.x`), public- or private-suffix wildcard (`*.co.uk`, `*.github.io`), any other path wildcard (`/admin*`), CIDR, per-host port, unbracketed IPv6, non-web asset, Unicode host | refused, with the reason |

A refused in-scope entry only narrows the result. A refused **out-of-scope** entry would leave the
scope wider than the program, so the import fails (exit 1) and writes nothing. Out-of-scope entries
of a non-web type are ignored (reported as `ignored`); check that the program did not file a web
exclusion under such a type. Schemes are scope-wide: one scheme shared by every in-scope entry is
kept, otherwise `allowedSchemes` is `["http", "https"]` (noted in the report), and `allowedPorts` is
the default port of each kept scheme (per-host ports are refused). Path rules are per
host, so a `*.x/api` rule also restricts a host listed in full under `.x` (noted). Program authorization is never inferred:
pass `--program-id`, `--authorized-by` and `--authorized-at`, or the scope carries no `program`. A
published scope is not permission: test only what you are authorized to test. Formats: HackerOne
structured scopes (`data[].attributes`, `eligible_for_submission`), Bugcrowd `target_groups`, and
text (one entry per line, `-` for out of scope, `#` comments).

**Sizing an engagement (T10 M5).** Budget requests, not navigations: a JS-heavy
page can consume 50–120 requests across scripts, images, frames and redirect
hops. `scope import` accepts `--pages-planned N` (budget `max(150, N × 120)`)
or `--request-budget N`; a budget below 150 emits a warning in human output
and the JSON `warnings` array. These are planning estimates, not guarantees.

| Planned pass | Request budget | Arithmetic |
| --- | --- | --- |
| One JS-heavy page | 150 | 120 subrequests plus margin |
| Three pages | 360 | 3 × 120 |
| Five pages | 600 | 5 × 120 |
| Small first-run budget | 80 (warning) | less than one heavy page plus margin |

Set `--rate-limit REQUESTS/SECONDS` at or below the program's published
scanner cap; import never infers one from a platform name. For a program
whose policy permits five requests per second, use `--rate-limit 5/1`.
At two requests per second, a burst of 100 subresources needs roughly 50
seconds; requests queued beyond the 15-second pacing cap can be denied.
Raising the total budget alone does not address that queue. Review the
published cap and plan a narrower pass if it cannot accommodate the page.

`session get SESSION` includes `scope.rateLimit.paced` and `scope.budget`
when configured; `session scope SESSION` adds denial totals. Failed
navigations include `scopeDenials` keyed by `SCOPE_*` for that page during
the navigation call (under `details` on errors). Counts explain scope
starvation without changing the original reason or policy verdict.

**Canonical scope files (T10 handoff P0-1).** `scope export scope.json --out portable.json`
validates and writes an exclusive 0600 canonical configuration; `scope import portable.json
--from agentbrowser --out restored.json` preserves markers, bindings and restrictions.
Canonical import refuses sizing/program overrides and unknown keys. This is the
operator's configuration file, including public research marker values; runtime
scope status and ledger exports remain redacted and cannot recreate marker values.
A binding without matching injection emits a validate-only hint at session creation.

Research headers and session UA configuration require service **1.28.0 or newer**.
Check `/health` when `requestHeaders` is rejected as an unexpected property: a new
CLI does not upgrade an already-running service. In the 2026-10-30 handoff follow-up,
both local services still reported 1.27.4. Upgrade the service deliberately after
preserving active engagements, then perform the program's live compliance check.

**Research traffic identity (T10 M5).** A scope can explicitly inject public
research markers, separately from `identityBindings`, which continues to
validate marked traffic. For example:

```json
{
  "allowedHosts": [".wolt.com"],
  "requestHeaders": [
    {"header": "X-HackerOne-Research", "value": "H1_USERNAME", "hostSuffix": ".wolt.com"}
  ]
}
```

For the same marker on the apex and subdomains, use one entry with no
`hostSuffix` when those are the scope's only hosts. Header names are unique
case-insensitively. Matching follows the existing scope host matcher: a
`.suffix` covers subdomains only; a bare registrable domain covers its subtree.
Every request and redirect hop gets a fresh set; configured marker names are
removed on nonmatching destinations. Only custom `X-` research headers are
accepted, with transport/credential names refused, 16 entries maximum,
1024 printable ASCII bytes per value and 8192 combined name/value bytes.
`identityBindings` retains its existing validation semantics.

Use `session create --user-agent 'ResearchBrowser H1_USERNAME'` (REST/SDK
`userAgent`, MCP session create `userAgent`) for an explicit modified UA;
session status reports it. Header injection and UA overrides require an
engine advertising the corresponding capability; unsupported engines,
operator attachment and service-side downloads are refused. Status and
ledger scope records expose injected header names, host rules and value
SHA-256 hashes, never raw marker values. The ledger also records
`request.headersInjected` dispatch intent with destination and names; this
does not prove remote receipt. UA text is recorded verbatim, so use only
the public research identity you intend to disclose. See the
[design note](spec/design/t10-research-traffic-identity.md).

**Operator workflow (T10 B2–B5).** Human-operator credentials, same-tenant source
ownership and current `cookie.seed`/`cookie.handoff` policy grants are required.
Ordinary API credentials and agent approval booleans cannot authorize these writes.

| Operation | Surface and behavior |
| --- | --- |
| Fresh evidence context | CLI `session create --evidence --from SOURCE --origins https://app.example.com --scope-file scope.json`; operator `POST /v1/operator/sessions/{sourceId}/evidence`; SDK `sessions.createEvidence` |
| Denied destinations | CLI `session scope-denied SESSION`; `GET /v1/sessions/{sessionId}/scope/denied`; SDK `sessions.scopeDenied`. Bounded host/code/resource-type counts, including redirect destinations; truncation is explicit |
| Offline asset adoption | `scope adopt-assets scope.json --from ledger.jsonl` previews; `--approve-hosts HOST,...` applies selected static candidates with a private amendment log beside the scope. A valid ledger chain is not proof of external authenticity |
| Live asset append | CLI `session scope-amend SESSION --add-assets HOST,... --expected-revision N`; operator `POST /v1/operator/sessions/{sessionId}/scope/assets`; SDK `sessions.amendScopeAssets`. Requires open ledger and matching revision; retains page state and budget/pacing counters |
| Suggested support hosts | `scope import brief.json --from h1 --asset-bundle retail,consent`. Available bundles: `retail`, `saas`, `consent`, `captcha`, `assets`, `sso`. Opt-in suggestions, never testing authorization |

For operator writes, pass `--operator-key-file FILE` or use the no-echo terminal
prompt. Exact program origins select cookies and localStorage only; asset hosts
never receive transferred state. Cookie attributes are retained; broad parent-domain
cookies cannot be copied into narrower grants. Partitioned cookies refuse transfer.
The hidden target has a 30-second initialization bound; failures close it. Prepared
and completed ledger records contain hashes/counts, never state values or keys.

Asset entries do not extend `allowedHosts`. They permit trusted engine-classified
static GET/HEAD subresources initiated by program pages. Program exclusions and
all base/tenant/floor, method, scheme, port, expiry, budget and rate checks still
apply. Fetch/XHR, documents, frames and interactive SSO/captcha refuse asset authority.
All scoped Playwright contexts append enforced `worker-src 'none'` from creation,
including before a live asset grant. Worker/SharedWorker creation is disabled;
service workers remain separately refused. Existing site CSP is retained, including
through native POST redirects. Worker-dependent UI may remain unavailable. Scoped native responses are buffered
within an 8 MiB / 15-second bound for reliable CSP delivery; oversized/stalled
responses refuse while upload request bytes remain native. Worklets
are outside this qualified containment claim.
Markers, cookies and authorization are removed on asset hops. Live amendments
require the human-operator plane and durable ledger acknowledgments; a critical
ledger failure stops the scope. See [ADR-027](adr/027-evidence-pass-state-transfer.md)
and [ADR-028](adr/028-operator-asset-scope-amendments.md).

**Closed shadow DOM interaction (T10 A1, ADR-031).** If `observe` or `snapshot`
reports `interactionHint`, inspect a viewport PNG and use coordinate actions for
controls inaccessible through semantic refs. A positive closed-root diagnostic is
advisory; sparse semantics alone cannot identify the cause.

```bash
agentbrowser --json screenshot SESSION PAGE
agentbrowser act click SESSION PAGE --at 50,35
agentbrowser act click SESSION PAGE --at 100,70 --capture CAPTURE_ID --image-size 1600,1200
agentbrowser act upload SESSION PAGE /absolute/proof.txt --at 50,185 --sha256 SHA256
```

`--at` alone means viewport CSS pixels. With `--capture` and `--image-size`, it
means pixels in the original delivered viewport PNG, whose `coordinates` metadata
contains the capture ID and actual raster dimensions. Display resizing is not a
new coordinate system. The CSS extent includes visible scrollbars present in the
PNG. Captures are page-owned, expire after 60 seconds (at most
four retained), and refuse after document, viewport, scroll or visual changes.
Full-page/JPEG screenshots do not authorize image-coordinate input. Initial
Chromium support qualifies DPR 1/2 at default browser zoom; unknown/non-default
page zoom, pinch zoom and visual viewport offsets refuse.

Every `clickAt`/`uploadAt` requires one-use approval bound to the exact gesture and
current page evidence. Repeat the exact request with that approval token through
the normal approval workflow. File upload requires one regular file, mandatory
SHA-256, at most 16 MiB, and an integral CSS point resolving to a main-frame native
file input or label. Bytes go only to that approved input; custom chooser buttons
and competing/unverifiable choosers refuse. File events are synthetic; verify the
application accepted the attachment.

Inspect `visibleEffect` and any warning after a click. Visible change does not
prove a remote commit, and no-effect/timeout/`dispatch: uncertain` never means it
is safe to replay. Pending browser writes keep page input exclusive until they
settle. Scope, rate, budget, method and host denials still apply and are ledgered.
The closed-shadow draft fixture is covered offline; live Bugcrowd verification
remains pending operator verification.

**Findings bound to an engagement (T10 M3).** Findings are a researcher-owned JSON array
(`id`, `title`, `severity`, `status: suspected|confirmed`, `url`, `description`, optional `method`,
`ruleId`, `ledgerRefs`, `evidence`), checked offline against an exported ledger:

```
engagement export --out L.jsonl ─▶ checkEngagementFindings(ledger, findings) ─▶ buildEngagementSarif(check) ─▶ manual submission
```

The check and the SARIF builder live in the light `@agentbrowser/engagement` package (no DOM or
image dependencies; importable as `@agentbrowser/engagement` or via `@agentbrowser/audit`). The CLI
exposes both offline, and MCP clients in the audit/appsec/bounty modes get the same two surfaces as
`finding_check` and `finding_sarif` (offline: the ledger and findings files live on the server
host):

```
agentbrowser finding check --ledger L.jsonl --findings F.json   # exit 0 bound / 1 refused + reasons
agentbrowser finding sarif --ledger L.jsonl --findings F.json --out report.sarif
```

| Rule | A finding is refused when |
| --- | --- |
| chain | the ledger does not verify |
| scope | its URL is outside the scope recorded in `engagement.opened` (hosts, paths, excludes, schemes, ports, methods) |
| evidence | it is confirmed without `independent-reproduction` evidence (a scanner's confidence is not evidence) |
| citations | it is confirmed and cites no ledger request |
| each citation | the record is missing, not a request, blocked, failed, or its origin+path (or method) differs from the finding |

`buildEngagementSarif` returns a SARIF 2.1.0 draft (`draft: true`, `submission: manual`) whose results carry
the engagement id, program and ledger references; suspected findings are level `none` with their
risk in `properties.risk`; result URIs are origin+path only (a finding URL with credentials is
refused, and its query never reaches the draft). Nothing sends a finding anywhere. **Trust limit:** the
check is only as trustworthy as the ledger, which has no key or external anchor. Whoever can write
the file can rewrite it with a wider scope and re-hash it, so a reviewer of a submission should
obtain the ledger from the engagement's operator, not from the submitter.

**Engagement ledger (T10 M2).** A scoped session created with `policy.scope.ledger: true`
writes an append-only, hash-chained record of its traffic decisions — metadata only.

| Setting | Meaning |
| --- | --- |
| `AGENTBROWSER_ENGAGEMENT_DIR` | existing private local directory (absolute, a real directory, not group/world writable). Unset: `scope.ledger` is refused (`400`, `scope.ledger.unconfigured`) |
| `AGENTBROWSER_ENGAGEMENT_MAX_BYTES` | per-engagement cap, 1 MiB–1 GiB (default 64 MiB) |

```
<dir>/<sha256(tenant)[:32]>/eng_<24 hex>.jsonl     file 0600, directories 0700
{seq, at, type, data, prev, hash}    hash = sha256(prev + "\n" + {seq,at,type,data})
engagement.opened → request … preflight.denied … → engagement.closed
```

| Record | Data |
| --- | --- |
| `engagement.opened` | engagement and session ids, tenant, product version, the scope status (no identity values) |
| `request` | outcome, method, origin+path, host, resource type, status, bytes, blocked, reason, scope sub-code, redirect |
| `request.headersInjected` | dispatch intent: destination origin+path, hostname, injected header names (values hashed in scope status) |
| `preflight.denied` | a navigation the scope refused before the wire |
| `engagement.closed` | the scope status at close, record count, dropped count, state |

- **Never written:** request or response bodies, query strings, identity marker values.
- **Fails closed:** within 64 KiB of the cap (or on a write error) the scope stops all further
  traffic (`SCOPE_LEDGER_UNAVAILABLE`); records still in flight are written up to the cap and any
  beyond it are counted in the closing record.
- **Records what it allows:** an engine request recorder feeds the ledger before page
  attribution (popups not yet adopted, workers), and for POST/PUT/PATCH the redirect guard
  records each response of the chain (status, allowed redirect, block). Lanes it cannot
  record are refused: `allowDownloads` (`scope.ledger.downloads`) and engines without request
  recording (`scope.ledger.engine`). At close the scope stops first, then the file is closed.
- **The session view** carries `engagementId`. Files stay after the session closes; retention and
  deletion are the operator's.

| Limit (stated, not hidden) | Meaning |
| --- | --- |
| Not keyed, not anchored | the chain detects edits, removals, reorderings and reformatting that do not rewrite it; whoever can write the file can rewrite and re-hash it. Keep the directory owner-only (enforced: mode 0700, owned by the server user, no symlinked component) and copy exports elsewhere |
| Truncation | a ledger cut short (or a crash) verifies with `closed: false` — treat a missing `engagement.closed` as incomplete |
| Durability | writes are flushed to the file as they happen; `fsync` runs at close only |
| Paths | origin+path is recorded; a secret carried in a path segment (e.g. `/reset/<token>`) is written |
| Close race | a GET already in flight at the instant the browser context closes can reach the target without a recorded outcome (Playwright/Chromium teardown; observed 0–7 of ~140 in a stress test, never out of scope). POST/PUT/PATCH whose end was never observed (in flight at close, or aborted inside a worker) are recorded at close as `failed`, `detail: no outcome observed (recorded at close)`. The scope stops new traffic first |
| Platforms | refused on Windows: directory privacy is checked with POSIX mode and owner |

| Read it back | Surface |
| --- | --- |
| export (NDJSON, verbatim; during or after the session, across restarts) | `GET /v1/engagements/{engagementId}` · SDK `engagements.export(id)` · CLI `engagement export <id> [--out FILE]` |
| replace an earlier export (new file, mode 0600; default remains exclusive/EEXIST) | CLI `engagement export <id> --out FILE --force` |
| verify offline (recomputes the chain; exit 1 if broken) | CLI `engagement verify FILE` |

Export takes a tenant API key or the operator key and is scoped to that tenant (another tenant's
id is `404`; a delegated agent grant is `403`); keyless deployments get `401` — read the files
directly. `--json` does not change `export` output: it is the NDJSON itself.

**There is no supported procedure to enable page WebSockets under a
policy.** The engine's `webSocketPolicy: 'off'` opt-out is an
engine-construction option with no REST/MCP/env surface, and selecting
it would not make WebSockets *work* under a policy anyway: allowed-WS
forwarding is broken by the same choke point, so `'off'` leaves
upgrades to connect natively and **bypass the egress policy entirely**
— an unguarded hole, which is why clean denial is the default. The only
lanes where page WebSockets operate today are sessions with no egress
policy at all (embedder-built engines; the packaged server always
attaches the SSRF default by design), plus the operator `cdp-attach`
lane, which never installs the WS deny handler and is likewise
unguarded for WS. If live streaming is a hard
requirement, track the transport-level replacement in
the egress-transport feasibility study (removed 2026-10) — until
that lands, reload-to-read-final-state or REST polling is the supported
pattern.

Sessions name their engine (`engine` field on create / MCP
`create`). The registry resolves the primary engine by default
and fails loudly (`ENGINE_NOT_FOUND`) on unknown names — a session never
silently runs on a different engine than requested. The full matrix,
including per-engine egress guarantees, is in the
[engine matrix](engines.md). Notes for operators:

- **Chromium (Playwright)** is the production default; the egress policy
  checks routed requests, first redirect targets and resolved IPs. Later hops
  and connection pinning remain open; see the deployment limitations below.
- **Safari** (`engine-safari`) is macOS-only and always headed; it
  refuses policy-bearing sessions with `ENGINE_UNSUPPORTED` and
  `details.reason: EGRESS_UNSUPPORTED`. The REST service always attaches
  policy, so driver enablement alone does not make REST Safari sessions work.
  Direct-engine local use without policy is distinct and trusted-only; it
  offers no network interception or console/network event evidence. Driver
  requests have whole-response deadlines, but timeout does not prove an
  action failed to execute and must not trigger an automatic mutation retry.
- **Obscura** is an opt-in preview that opens and reads public pages with far less memory than Chromium. Set
  `AGENTBROWSER_OBSCURA_PATH`; see [engines.md](engines.md#obscura-experimental).

## Scoped origin-context API probes (`page fetch`)

ADR-030 ships the `fetch` action: one authenticated method+URL+body request
issued from the live page's own origin through the session's engagement
scope — the item-modification authorization test (PUT to another account's
item) is now one command instead of a hand-written CDP script.

- **Scope-only.** Probes exist inside engagement-scoped sessions; the scope's
  method/host/path/rate/budget rules are enforced at the same egress choke
  point as every page request. Outcomes that reach the choke point land in the
  engagement ledger marked `probe`, and a preflight denial (before any browser
  work) is a probe-marked `scope.denied` trace. A scope without `PUT` denies
  the probe `SCOPE_METHOD_DENIED` in one round trip; denied probes reach zero
  receivers. Sessions without an engagement scope cannot prepare a probe at
  all.
- **Same-origin.** The URL must match the live document origin (the page's
  cookie jar applies; supply CSRF-style headers explicitly). Credential,
  browser-controlled, method-tunneling and context-spoofing header names
  (`cookie`, `authorization`, `user-agent`, `x-http-method-override`,
  `x-forwarded-*`, ...) refuse — a read-classified GET can never carry an
  effective write method; `x-agentbrowser-probe` is reserved. Redirect
  destinations must stay same-origin — a 307 to a second origin is refused
  on every method even when the scope allows it, so a CSRF header (or a 307
  body) cannot leak.
```mermaid
flowchart LR
    subgraph page['the live page (scoped session)']
        IW['isolated-world fetch<br/>fixed · same-origin · credentials · no-store<br/>+ secret nonce header']
    end
    IW --> |'POST / PUT / PATCH'| N['native lane<br/>CDP guard strips nonce pre-wire<br/>byte-exact body · guarded redirects<br/>authoritative response admission']
    IW --> |'GET / HEAD / DELETE / OPTIONS'| I['inspected lane<br/>route handler strips nonce<br/>Node-side redirect walk · verified terminal']
    N --> SCOPE['engagement scope choke point<br/>method · host · path · rate · budget<br/>every hop · SCOPE_* denials']
    I --> SCOPE
    SCOPE --> LEDGER['engagement ledger<br/>outcomes marked probe: true']
    SCOPE --> RESULT['bounded result<br/>1 MiB · 32 headers · truncated flag<br/>secret-redacted · untrustedContent']
    style SCOPE fill:#0f766e,color:#fff
```

- **Approvals.** GET/HEAD/OPTIONS probes follow the read classification.
  POST/PUT/PATCH/DELETE always require a one-use approval token: the first
  call fails `APPROVAL_REQUIRED` with `details.tokenId`; retry with
  `--approval-token`. The token binds the prepared probe's identity
  (document, loader, request) and dies with either.
- **Bounds and evidence.** Request bodies are UTF-8 ≤ 64 KiB; responses are
  bounded (1 MiB body, 32 headers) with a disclosed `truncated` flag and the
  true `bodyBytes`. Published bodies and header names/values are redacted
  with the session's secret registry and re-bounded afterwards, and the
  result is marked `untrustedContent` — it is the engagement target's own
  output; never splice it into instructions. An uncertain outcome (timeout
  after dispatch) is never retried automatically — reconcile the operation
  before retrying.

```bash
# The Vinted item PUT probe — one command from a scoped, logged-in page,
# plus the one-use approval retry every unsafe method requires:
agentbrowser page fetch <sessionId> <pageId> PUT https://www.vinted.com/api/items/4029603257 \
  --header 'X-CSRF-Token=<token>' --body '{"price_cents":101}' --json
# First unsafe-method call: APPROVAL_REQUIRED with details.tokenId → retry with
agentbrowser page fetch <sessionId> <pageId> PUT ... --approval-token <tokenId>
```

MCP exposes the same surface as the `page_fetch` tool (and `act` with
`action: "fetch"`); the SDK as `sessions.fetch(sessionId, pageId, {...})`.

## Operating through the CLI

The `agentbrowser` CLI (`packages/cli`) is a thin, scriptable surface over
the SDK — useful for smoke checks and ad-hoc automation. It ships as a compiled
binary in GitHub Releases and with `brew install anvai-labs/tap/agentbrowser`.
Source-checkout use remains available: `pnpm --filter @agentbrowser/cli build`,
then `node packages/cli/dist/bin.js`. The CLI connects to a separately running
API service:

```bash
# The bearer is the KEY segment only - the server parses `key:tenant` pairs
# and matches on the key's hash, so sending `key1:tenant1` as the bearer 401s.
export AGENTBROWSER_API_KEY=key1

agentbrowser --base-url http://localhost:5709 session create --tenant tenant1 --json
agentbrowser navigate <sessionId> <pageId> https://example.com
agentbrowser act click <sessionId> <pageId> <ref>
agentbrowser autofill <sessionId> <pageId> '@fields.json'   # bulk fill, per-field receipts
agentbrowser outcome <sessionId> <pageId> '@outcome.json'  # plan + registered verifier
agentbrowser pdf <sessionId> <pageId> --out page.pdf
agentbrowser artifact get <sessionId> <artifactId> --out evidence.bin
agentbrowser health            # exit 1 when unhealthy; --ready / --live select the probe
agentbrowser download <sessionId> <pageId> <url> --out f.zip
agentbrowser session list
agentbrowser session get <sessionId>
agentbrowser session close <sessionId>
```

The remaining commands use the default local URL. For a nondefault service,
pass `--base-url` on every command; exporting `AGENTBROWSER_BASE_URL` configures
the MCP process only.

`--json` emits raw API payloads for scripting; `--no-headless` opens a
headed session for interactive logins (export the cookies afterward and
seed future headless sessions with them — [TD-BROWSER-6](td/TD-BROWSER-6-headed-sessions-and-credential-handoff.md)).

### Executable release checks

The extracted-package acceptance gates the darwin release channel; its
cli-outcome settlement is budgeted at 150s (case matrix ~60s plus
application-recipe ~28s measured on macOS runners, which sat within ~2s of
the previous 90s default). A timeout there with every functional phase
passing means runner variance, not a product failure — rerun the job before
investigating.

The Windows service is not a compiled executable. Bun froze playwright-core's `__dirname`
lookups to the CI checkout in v1.17.0 ([ADR-023](adr/023-windows-server-bundled-node.md)). The
release's `windows-bundle` job assembles `agentbrowser-windows-x64.zip` with
`scripts/assemble-windows-bundle.mjs`, from:
- the launcher (`packages/api/scripts/compile-launcher.mjs`);
- the CLI and MCP executables;
- the pinned Node (`scripts/windows-node.json`);
- the win32-x64 server tree (`scripts/package-server.mjs --target win32-x64`).

`scripts/windows-bundle-smoke.mjs` then drives the bundle from a clean room. If the shipped-path
gate fails, a file embeds a build-machine path. Find it with
`node scripts/check-shipped-paths.mjs <extracted-bundle> --checkout <repo>`.

From a source checkout, test downloaded or installed executables against an
explicit expected release version, independently of the checkout's version:

```bash
node packages/cli/scripts/smoke.mjs --expected-version 1.8.4 /absolute/path/to/agentbrowser
node packages/mcp-server/scripts/smoke.mjs --expected-version 1.8.4 /absolute/path/to/agentbrowser-mcp
```

Omit `--expected-version` only for builds matching the checkout. A Node entry
point is also supported: pass the absolute Node executable followed by the
entry-point path. Success emits JSON evidence; failures exit nonzero.
Each child has a 20-second deadline and a combined 1 MiB stdout/stderr limit;
failure cleanup escalates from termination to forced termination with bounded
waits. CLI checks exact version and help. MCP checks the negotiated protocol,
exact version, the full twenty-five-tool catalog (twenty in delegated mode),
valid output and clean shutdown, clearing the
runtime version override to prevent false version evidence. These checks do
not launch a browser or certify API connectivity, downloads, containment or a
Homebrew upgrade. Those are separate [release acceptance gates](release-milestones.md).

### Extracted-package candidate checks

PR CI and release packaging use the same packager and real-Chromium harness.
From a clean, built checkout, with compiled CLI/MCP binaries and `qpdf` and
`openssl` on PATH:

```sh
RUN_DIR="$(mktemp -d /private/tmp/agentbrowser-acceptance.XXXXXX)"
# On Linux, use /tmp in place of /private/tmp.
VERSION="$(node -p "require('./package.json').version")"
TARGET="$(node -p "process.platform + '-' + process.arch")"
COMMIT="$(git rev-parse HEAD)"
node scripts/package-server.mjs --output-dir "$RUN_DIR/package" --target "$TARGET" --expected-version "$VERSION" --commit "$COMMIT"
tar -xzf "$RUN_DIR/package/agentbrowser-server-$TARGET.tar.gz" -C "$RUN_DIR"
node scripts/package-acceptance.mjs --server-root "$RUN_DIR/server" --expected-version "$VERSION" --expected-commit "$COMMIT" \
  --cli "$PWD/packages/cli/dist-bin/agentbrowser" --mcp "$PWD/packages/mcp-server/dist-bin/agentbrowser-mcp" --install-browser --report "$RUN_DIR/acceptance.json"
```

The packager refuses existing output directories, mismatched versions/commits
and dirty source. `--allow-dirty` is for explicitly unverified local work only;
the archive is marked dirty and acceptance cannot report release evidence.
Retain the JSON report and archive checksum with the candidate SHA. Remove the
allocated `RUN_DIR` after recording evidence and confirming it is no longer used.
This is a shared packaging procedure, not a byte-for-byte reproducible-build claim.

The stock launcher checks authentication and private-address/default-download
denial. A separate process imports only extracted modules and uses trusted
`buildServer({ networkPolicy })` injection for deterministic loopback fixtures;
session rules remain restrict-only. Fixture TLS trust is child-local, never a
host CA change. This process exercises browser actions, PNG/PDF validation,
HTTP/TLS downloads, cancellation, snapshot fault injection and live CLI/MCP calls.
`qpdf` is an acceptance-only parser dependency, not a new server requirement;
its checks do not establish that every PDF renderer accepts a document.
Cleanup failures fail acceptance; forced API termination leaves browser-descendant
cleanup unverified. No existing Homebrew service is restarted.

Published/npm and installed upgrade checks remain separate delivery gates.
The exact 1.8.4 server archive has an escaping pnpm self-link and cannot pass the
strict package-tree audit; its baseline profile also lacks injected-workflow
support. Record these limitations rather than substituting workspace code.

## Deployment notes

- **Browser egress is partial**: routed requests and first redirect targets are
  checked, but later redirect hops bypass routing. Browser DNS checks do not pin
  connections, and response-size checks run after buffering. Page WebSocket
  denial is not proof of worker or transport-wide coverage. Direct-download
  pinning and streaming caps do not extend to browser traffic. Do not rely on
  this layer alone for required SSRF containment. Native local operation remains
  available; a contained profile requires OS-enforced gateway-only egress and
  independent bypass tests before it can be released.
- **Docker**: images build from the repo root; process/container
  isolation is the minimum bar for hostile multi-tenancy
  ([ADR-008](adr/008-process-container-isolation.md)). Run one service
  process per container; the service is single-node by design — scale
  horizontally, not vertically shared.
- **Disk**: Chromium bootstrap (first start) and artifacts are the only
  on-disk state; sessions themselves hold no persistence unless a client
  explicitly exports cookies/artifacts.
- **Upgrades**: the service is stateless between sessions; restarts are
  safe whenever no session is mid-flight. Check the
  [changelog](../CHANGELOG.md) for behavior changes before rolling.

## Outcome verification over the application surface

Deployments that bind application adapters and verify outcomes compose three
`ServerOptions` fields. One builder assembles them so the receipt evidence
source's identity is derived from the verifier's own descriptor — the source
and capability identifiers exist exactly once per deployment:

```ts
import { applicationReceiptOutcomeOptions, buildServer } from '@agentbrowser/api';

const server = await buildServer({
  engine,
  apiKeys,
  ...applicationReceiptOutcomeOptions({
    adapters: [myApplicationAdapter],
    verifierRegistry,
    verifier: { id: 'my-verifier', version: '1' },
    authorize: (request) => myPolicy(request), // permission fence or undefined to deny
    evidenceRefs: (receipt) => [`evt-${receipt.eventId}`],
  }),
});
```

The builder keeps the provider synchronous (the service rejects async
providers), stamps the receipt source `authorization: required` /
`correlation: required`, and delegates every admission decision to the
deployment's `authorize` callback. See
[application operation authority](application-operation-authority.md) for the
authority model and the acceptance fixture
(`scripts/cli-outcome-child.mjs`) for a complete worked composition.

## Troubleshooting

| Symptom | Likely cause / fix |
| --- | --- |
| Startup warns `/v1 is UNAUTHENTICATED` | `AGENTBROWSER_API_KEYS` unset — set `key:tenant` pairs before exposing the service. |
| `PROTOCOL_MISMATCH` | The CLI, SDK or MCP server and the service come from releases that do not fit together. Update the side that the message names. Normally the service refuses before anything happens; if the message says that a write may have executed, check before repeating it. `agentbrowser health` shows the service's release. |
| `404 SESSION_NOT_FOUND` for a session that existed | The session TTL/idle expired (4.4 h / 10 min defaults). Create a fresh session; seed cookies if continuity matters. |
| `operator login-browser open` takes tens of seconds | Usually **endpoint-security software**: an antivirus/EDR *EndpointSecurity system extension* authorizing the process launch. Measured on one machine, branded Chrome under `brew services`: **23 s with such an extension active, 1.0 s with it disabled** — while the same launch from a shell was 1.1 s either way, so the penalty fell on the `launchd`-spawned child specifically. Check System Settings → General → Login Items & Extensions → Endpoint Security Extensions first. Profile size is not a factor (a 52 MB profile opened in 3.2 s, faster than a fresh one). The elapsed time is logged on every open, with a warning past 10 s; raise `AGENTBROWSER_LOGIN_LAUNCH_TIMEOUT_MS` if it approaches the budget, or set `AGENTBROWSER_PREFER_BUNDLED=1` for a lighter bundle. See [the login guide](use-your-login-safely.md#when-something-goes-wrong). |
| The login-browser window opens but does not respond | First check the logged open time: if it hit `AGENTBROWSER_LOGIN_LAUNCH_TIMEOUT_MS`, the launch was aborted *after* Chrome drew its window, so nothing is driving it — raise the budget and reopen. Otherwise kill the Chrome, remove `SingletonLock`, `SingletonSocket` and `SingletonCookie` from the profile directory, and restart the service. |
| `LOGIN_PROFILE_IN_USE` with no login window visible | A Chrome wedged or was killed and left Chrome's own `SingletonLock` behind, or the lock names a different hostname (a laptop whose `.local` name changed) — Chrome only breaks a stale lock from the same host. The server reads that lock and never deletes it, because removing a live owner's would put two Chromes on one cookie database. Recovery is in [the login guide](use-your-login-safely.md#when-something-goes-wrong). |
| `LOGIN_BINARY_CHANGED` / `LOGIN_BINARY_DOWNGRADED` | The profile refuses to open with a binary older than the one that last wrote it (ADR-025 §1). In-place Chrome updates adopt automatically, as does any switch where one side is a Playwright-managed build (bundled→branded, branded→bundled via `AGENTBROWSER_PREFER_BUNDLED=1`, or a Playwright version bump) — all logged. A refusal therefore means either a genuinely older binary, the same version with different bytes (a replacement, not an update), or a move between two operator-installed binaries. For the last case, pointing `AGENTBROWSER_CHROME_PATH` back at the **pinned** path avoids `operator login-browser reset`, which deletes the profile and every login in it. |
| `STALE_TARGET` on every action on a dynamic page | Refs die with their revision — re-observe, or prefer `snapshot` + `plan`, which self-heals stale refs once per step. |
| `upload` fails with `TARGET_AMBIGUOUS` naming several file inputs | The page has more than one `input[type=file]` (hidden Dropzone inputs are common). Observe with `include:["fileInputs"]` to mint refs for every input — hidden ones included — then pass `target: {ref}`. |
| Observation shows a checkbox but no on/off state | Checkbox/radio/switch elements carry `checked` (true/false) on observations; tri-state mixed is reported as absent rather than guessed. React-controlled widgets can still hide state in the DOM attribute — trust the observation field, not the raw HTML attribute. |
| Plan aborts with `AMBIGUOUS_REMAP` | The page churned enough to enter `verified` mode and no remap candidate matched the original element's role+label. Re-observe and rebuild the plan — the executor refused to guess rather than act on the wrong element. |
| Custom dropdown shows no options after a click, or a later click lands in the wrong open menu | Design-system menus render options 0.5–2s after opening, and a failed menu interaction leaves the old listbox open. Wait for the options (`wait` action with `selectorVisible`/`minElements`, or re-observe), close stray menus by clicking a neutral element, and select by clicking the rendered option ref. See the [interactive forms recipe](recipes/interactive-forms.md). |
| A visible form control never appears in observations | The control carries no ARIA role (div-based widget trigger). Observe with `include:["formControls"]` to mint refs for it; act-through works like a ref. See the [interactive forms recipe](recipes/interactive-forms.md). |
| Dropdown option clicks report success but the value never commits | Some portals' selects are keyboard-commit-only: open the menu, walk with `press` + `count` of `ArrowDown`, commit with `Enter`. The highlight starts at the current value, not the first row. See the [interactive forms recipe](recipes/interactive-forms.md). |
| `VALUE_MISMATCH` fires but the field looks right, or you cannot tell what the widget stored | First reads can race late async normalization — the engine settles and re-reads once before failing; non-sensitive errors carry `expected`/`actual`. For ground truth beyond that, read `html`. |
| Address (or other dependent) fields emptied after filling a country/region selector | Locale selectors re-render dependent blocks on change and the re-render starts empty. Select the country first, then fill dependents, and re-verify the block before saving. |
| A search-as-you-type box ignores `fill` and its dropdown never filters | The widget only reacts to real keystrokes. Use the `typeText` action (per-character key events, optional `delay`) instead of `fill`, then pick from the filtered rows. See the [interactive forms recipe](recipes/interactive-forms.md). |
| Observation shows a combobox as selected but you cannot tell what, or a checkbox state you cannot see | Custom-widget selections live in the DOM, not the accessibility output: read `html` (inline, maxBytes-bounded, not secret-redacted). Checkbox/radio elements carry `checked` on observations; React-controlled widgets can still hide state in the DOM attribute, so trust the observation field over the raw HTML attribute. |
| A password/credential field shows no `value` after a fill | That is the engine's sensitivity boundary (TD-BROWSER-13, 1.15.2): absent `value` + `valueRedacted: true` means *withheld*, not empty. The fill's own `verified` result (or the autofill receipt's `verificationWithheld`) is the proof of commit; sensitive controls never echo values. |
| Autofill receipt `unverified` with `verificationWithheld: true` | Expected for sensitive controls: verification is deliberately not attempted so a withheld value can never produce a false mismatch. The write completed; do not retry on it — a retry double-writes the credential. |
| Upgrading to 1.15.2 | Observation redaction is engine-side and needs a service restart to take effect; sessions created before the restart keep the old behavior for their lifetime. No client update is required (all new fields are optional). |
| Browser download slow/failing | First service start bootstraps Chromium; on Homebrew installs it lands in `$(brew --prefix)/var/agentbrowser/browsers`. |
| Engine crash loops | Check `sessions_crashed_total` and the JSON error log for the crash reason; the session is terminated cleanly — retry with a new session, and file an issue with the log line if it reproduces. |
| A live-updating SPA never updates (a server-side action completes but the UI stays stale; reloading the page shows the final result) | With any active egress policy — the default SSRF policy included — page WebSocket upgrades are closed outright (close code `1014`, reason `blocked by egress policy`): a Playwright limitation makes allowed-WebSocket forwarding impossible under the fetch/fulfill choke point, so upgrades are denied cleanly instead of failing opaquely. Treat long-running actions as fire-and-reload (or poll a REST endpoint) rather than waiting for push; a page WebSocket closing with `1014` is this behavior, not a site or bot wall. `allowServiceWorkers` restores service-worker transport only, never WebSockets. See the [egress notes](threat-model.md). |


### Windows

- **The first start fails to download Chromium.** The launcher stops with next steps instead of
  running without a browser. Set `HTTPS_PROXY` for a proxied network, then run
  `agentbrowser-server --install-browser`. Alternatively, point `PLAYWRIGHT_BROWSERS_PATH` at an
  existing matching install and set `AGENTBROWSER_SKIP_BROWSER_INSTALL=1`.
- **"Incomplete installation" or "does not match server".** Part of the bundle is missing, or an
  upgrade was only partly applied. Reinstall, or check `AGENTBROWSER_HOME`.
- **`winget upgrade` fails with files in use.** Stop `agentbrowser-server` first: Windows cannot
  replace the running `agentbrowser-server.exe` or the bundled `node.exe`. (Chromium lives in
  `%LOCALAPPDATA%\agentbrowser\browsers`, outside the package.)
- **Path-too-long errors.** The bundle fits Windows' 260-character path limit under winget's
  install root for user names of up to 20 characters. For longer profile folders, extract the zip
  somewhere shorter (for example `C:\AgentBrowser`), or enable long paths.
- **Antivirus.** A slow first start or locked files usually means real-time scanning of
  `node\node.exe` or Chromium. Allow the install folder, or wait for the first scan to finish.
- **`session cookies <sessionId> --output` or `observe --output` fail on a locked-down machine.** On Windows
  these files are created with an owner-only ACL through Windows PowerShell (.NET). If
  PowerShell is unavailable, or restricted to Constrained Language Mode by AppLocker/WDAC, the
  write fails closed and nothing is written. Use stdout, or a machine where the CLI may run
  PowerShell.

## Attach to a dedicated operator Chrome profile

This local compatibility lane shares an operator-launched Chrome profile. It does not
guarantee login, device trust, residential routing, or passage through site challenges.
Use a dedicated non-daily profile: its credentials and state are intentionally shared.
Never expose Chrome's debugging port to the LAN. Normal sessions remain isolated.

On macOS, launch a separate Chrome profile, then start a separate AgentBrowser service:

```bash
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222 \
  --user-data-dir="$HOME/agentbrowser-operator-profile"
```

```bash
# Set AGENTBROWSER_API_KEY to a strong private bearer credential first.
AGENTBROWSER_API_KEYS="$AGENTBROWSER_API_KEY:local" \
AGENTBROWSER_CDP_ENDPOINT=http://127.0.0.1:9222 \
AGENTBROWSER_CDP_ALLOW_UNENFORCED_EGRESS=true \
HOST=127.0.0.1 PORT=5710 agentbrowser-server
agentbrowser --base-url http://127.0.0.1:5710 session create --tenant local --cdp-attach --json
```

The acknowledgement means **existing-profile network traffic is not contained by
AgentBrowser**. Only the URLs an agent explicitly opens or reloads, and the addresses this
machine resolves them to, are checked; a name this machine cannot resolve is refused. Redirects,
page scripts, workers, subresources, click/form navigation, going back or forward, popups and
downloads are outside that guarantee. A session's `allowedHosts` and `blockedHosts` are accepted
with the same limits, and its `warnings` say so; its `approval` settings apply as usual. Use an external network perimeter where required, or keep using normal
isolated sessions. Cookie export/seed, launch overrides, an engagement scope,
service workers, delegated sessions and download enablement refuse in this lane.

`AGENTBROWSER_HOSTED=true` disables attachment. Multi-tenant credentials, remote clients
and non-loopback listeners also refuse. Bearer API keys for one tenant are mandatory;
export the same AGENTBROWSER_API_KEY for CLI/SDK/MCP clients. All requests use the existing
authentication/ownership checks. This is a local single trust domain. Both endpoint and explicit acknowledgement are required at startup.
Requests can select `cdpAttach: true` but cannot supply endpoints or acknowledgements.

Expect `diagnostics.attachment=cdp_attach`, `endpointClass=loopback_http`, and
`egress=navigation_preflight_only`, plus persistent warnings. The session view also carries a
self-identifying `attachment` line (ADR-034) — `attachment: cdp_attach on <daemon host>
(profile <profile basename>)` in the CLI, `attachment: { kind, hostHint, profileHint }` in
JSON — so an agent can verify which Chrome it is driving before navigating. The host hint is
shown in local deployments only (hosted/multi-tenant deployments suppress it; override with
`AGENTBROWSER_HOST_HINT`). Set `AGENTBROWSER_CDP_PROFILE_HINT` to the `--user-data-dir`
basename to include the profile.
Only newly created owned tabs appear in page inventory. Closing the session closes those tabs and disconnects;
Chrome and pre-existing tabs remain. One attached session per service engine is admitted at a time.
That engine also has exactly one startup-configured endpoint and profile hint. Multiple ordinary
windows in the same Chrome profile are not multiple operator profiles. To work with two real
profiles concurrently, launch two dedicated Chrome `--user-data-dir` instances on distinct
loopback CDP ports and run a separate AgentBrowser service lane for each port (with its own host,
profile hint, and single-tenant credential). Give each lane a distinct MCP `AGENTBROWSER_BASE_URL`.
Keep every CDP port loopback-only; forward only the authenticated AgentBrowser service ports to
remote agents.
See the [design and qualification contract](spec/design/operator-cdp-attach.md).

### Live scope denials (T10 handoff P0-3)

Bounty-mode scopes and scopes with program metadata default to `trace: denials`.
`session create --trace denials` explicitly enables it; `--trace off` suppresses
live diagnostics while enforcement and ledger recording continue. Unsupported
request-recording engines refuse an enabled trace.

The service immediately prints timestamp, SCOPE reason, method and URL to stderr.
For a remote CLI, run `session trace <sid> --denials`; Ctrl-C detaches the observer
and leaves the session alive. Without that flag, `session trace` still exports span
artifacts. SDK callers can iterate `sessions.traceDenials`; MCP stdio connections
receive standard `notifications/message` logging notifications. A bound bounty MCP
connection attaches before its first session tool dispatch. Logging level controls
notifications only, never enforcement or retained evidence.

URLs omit userinfo, query and fragment; registered session secrets are redacted.
Three recent related-host/vendor denials followed by a failed interaction produce
an advisory functional-dependency warning. Review program authorization before
adding a resource host: suggestions grant nothing. The five-second window and
bounded host/event caches may miss older or evicted correlations.

Streams recheck authority per frame and heartbeat, isolate paused-session events,
and bound observers/output buffers. Unexpected disconnects are reported; reconnects
have no replay, so inspect retained events/ledger for gaps. `session status` reports
service diagnostic-output drops when present. A failed stderr sink cannot bypass a
denial or suppress its ledger record.

### Fingerprinting and live budget recovery (T10 handoff P1-4)

Run `session scope-traffic <sid>` before closing to read the observed method ×
program/asset/resource/other matrix. Denied attempts count, so a refused PUT remains
visible. This is an observation to review against policy, never an automatic method
grant. Bounded samples from successful page-local navigation windows inform a
create/status warning below five times the same tenant/program host's median cost.
History is process-local and may underestimate deferred requests; it expires through
bounded eviction and never crosses tenants.

For an exhausted finite budget, review `session scope <sid>` then use
`--operator-key-file <private-key-file> session scope-topup <sid>
--expected-revision <revision> --request-budget <absolute-new-limit>`.
This requires the owning human operator and an open engagement ledger. Counters,
pages and pacing remain intact. Limits must increase and cannot exceed ten million;
expired/stopped sessions refuse. Authorization and completion are ledgered. A failure
to persist stops the scope; retrying failed page mutations remains an operator decision.

Explicit import presets `--preset h1-spa` (5/s) and `--preset bugcrowd-spa` (2/s)
start with five navigations × 180 subrequests = 900 requests. `--pages-planned`
uses 180/page with a preset, 120/page otherwise. These are sizing suggestions, not
platform-wide permission: verify each program's rules and supply its published
`--rate-limit requests/seconds`. The lower of that cap and the preset is selected.
Canonical `--from agentbrowser` import refuses preset/limit overrides.
