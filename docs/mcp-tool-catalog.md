# Generated MCP tool catalog

Generated from the built adapter's `tools/list` for every fixed profile and binding.
Do not edit by hand. Build the MCP package, then run `node scripts/mcp-catalog-docs.mjs --write`.
`node scripts/mcp-catalog-docs.mjs` checks drift; the existing release-artifact gate runs it.

This catalog describes protocol 2025-06-18. Protocol 2024-11-05 retains text results
without output schemas or annotations. Autofill and plan advertise validated
structured output contracts. An absent annotation is not a promise of read-only behavior.
Descriptions and annotations are hints, never authorization. Catalog presence does
not prove a live backend, engine capability or current session grant.

Catalog SHA-256 (complete descriptions and schemas): `5683f1eab246e953b9a1a4cc7bbbb53d0130ecccfe82241069a6d40cc95147b8`

## unbound/qa (29 tools; 131968 result bytes)

| Tool | Required arguments | Output contract | Purpose |
| --- | --- | --- | --- |
| `act` | sessionId, pageId, action | urn:agentbrowser:act-outcome:v1 | Act on an element by ref from observe or an explicit coordinate — never CSS/XPath. |
| `approval_status` | requestId | urn:agentbrowser:grant-request:v1 | Wait for the human operator to decide something that was refused with APPROVAL_REQUIRED and a requestId. |
| `artifact` | sessionId, artifactId | urn:agentbrowser:artifact-read:v1 | Retrieve an existing session artifact by ID without recapturing the page. |
| `autofill` | sessionId, pageId, fields | urn:agentbrowser:autofill-report:v1 | Fill and verify structured fields in one serial server operation. |
| `close` | sessionId | urn:agentbrowser:session-closed:v1 | Deprecated alias of session_close; use session_close. |
| `cookie_handoff` | sessionId, domains | urn:agentbrowser:cookie-handoff:v1 | Hand the operator's login cookies for exact domains into this session (TD-BROWSER-16, ADR-025 s3). |
| `cookies` | sessionId | urn:agentbrowser:cookie-list:v1 | Export the session context cookies (TD-BROWSER-6). |
| `create` | tenantId | urn:agentbrowser:session-created:v1 | Deprecated alias of session_create; use session_create. |
| `download` | sessionId, pageId, url | urn:agentbrowser:download-result:v1 | Download one file by URL with the session's network rules and store it as an artifact. |
| `download_collect` | sessionId, pageId, downloadId | urn:agentbrowser:download-result:v1 | Store a file the page itself downloaded, for example after clicking a download link, as an artifact. |
| `events_replay` | sessionId | urn:agentbrowser:session-events-page:v1 | Replay bounded session events oldest-first per ledger. |
| `extract` | sessionId, pageId, format | urn:agentbrowser:extract-outcome:v1 | Extract deterministic structured data from the page: visible text, article markdown, links (text/URL/rel), tables (headers + rows), observed form controls with refs, or JSON-LD. |
| `html` | sessionId, pageId | urn:agentbrowser:page-html:v1 | Capture HTML as a compact artifact reference (or a private file when configured). |
| `navigate` | sessionId, pageId, url | text JSON | Navigate a page to an http(s) URL and wait for it to load. |
| `observe` | sessionId, pageId | text JSON | Get a semantic snapshot of the page: roles, names, form state, stable element refs. |
| `page_create` | sessionId | urn:agentbrowser:page:v1 | Create a page in an existing session, sharing its cookies and policy. |
| `page_fetch` | sessionId, pageId, method, url | text JSON | One scoped origin-context API probe: an authenticated method+URL+body request issued from the LIVE PAGE's own origin (its cookie jar and CSRF headers apply — supply them in `headers`), through the session's engagement scope (method/host/path/rate/budget enforced and ledgered; a denied probe returns details.scope like SCOPE_METHOD_DENIED). |
| `pages` | sessionId | urn:agentbrowser:page-list:v1 | List current pages in a session, including adopted popups, using server-generated page IDs. |
| `pdf` | sessionId, pageId | text JSON | Print the page to PDF and store it as a session artifact. |
| `plan` | sessionId, pageId, actions | urn:agentbrowser:plan-report:v1 | Execute ordered action steps in one call (the flat action shape from act; sequential, first hard failure aborts with per-step results; at most 100 steps per plan). |
| `policy` | none | urn:agentbrowser:policy-answer:v1 | Read-only policy surface (TD-BROWSER-15): with no arguments, the loaded policy summary (version, limits, capabilities for a default session of the caller tenant); with an action and optional target, what the policy would decide — answers never resolve DNS. |
| `scope` | sessionId | urn:agentbrowser:scope-tool:v1 | Read a scoped session's engagement scope: the rules in effect, request budget used and remaining, expiry and denials by sub-code (identity bindings show header and hosts, never the value). |
| `scope_change` | sessionId, expectedRevision | urn:agentbrowser:scope-change:v1 | Ask the operator to widen the engagement scope of a live session: a larger requestBudget (the new total, not an increase), or more assetHosts that pages may load resources from. |
| `screenshot` | sessionId, pageId | text JSON | Capture a screenshot as optional evidence. |
| `session` | sessionId | urn:agentbrowser:session-inspection:v1 | Deprecated alias of session_status; use session_status. |
| `session_close` | sessionId | urn:agentbrowser:session-closed:v1 | Close a browser session. |
| `session_create` | tenantId | urn:agentbrowser:session-created:v1 | Create an ephemeral browser session (isolated by default); returns sessionId and an initial pageId. |
| `session_status` | sessionId | urn:agentbrowser:session-inspection:v1 | Inspect one session's metadata, sampled service-lease deadlines and available pages without refreshing idle lifetime. |
| `snapshot` | sessionId, pageId | urn:agentbrowser:page-snapshot:v1 | Read a self-contained page snapshot with current refs. |

## delegated/qa (20 tools; 92393 result bytes)

| Tool | Required arguments | Output contract | Purpose |
| --- | --- | --- | --- |
| `act` | pageId, action, operationId | urn:agentbrowser:act-outcome:v1 | Act on an element by ref from observe or an explicit coordinate — never CSS/XPath. |
| `artifact` | artifactId | urn:agentbrowser:artifact-read:v1 | Retrieve an existing session artifact by ID without recapturing the page. |
| `autofill` | pageId, fields, operationId | urn:agentbrowser:autofill-report:v1 | Fill and verify structured fields in one serial server operation. |
| `events_replay` | none | urn:agentbrowser:session-events-page:v1 | Replay bounded session events oldest-first per ledger. |
| `extract` | pageId, format | urn:agentbrowser:extract-outcome:v1 | Extract deterministic structured data from the page: visible text, article markdown, links (text/URL/rel), tables (headers + rows), observed form controls with refs, or JSON-LD. |
| `html` | pageId | urn:agentbrowser:page-html:v1 | Capture HTML as a compact artifact reference (or a private file when configured). |
| `navigate` | pageId, url, operationId | text JSON | Navigate a page to an http(s) URL and wait for it to load. |
| `observe` | pageId | text JSON | Get a semantic snapshot of the page: roles, names, form state, stable element refs. |
| `operation` | operationId | urn:agentbrowser:operation-record:v1 | Reconcile a lost response using its operationId. |
| `page_create` | operationId | urn:agentbrowser:page:v1 | Create a page in an existing session, sharing its cookies and policy. |
| `page_fetch` | pageId, method, url, operationId | text JSON | One scoped origin-context API probe: an authenticated method+URL+body request issued from the LIVE PAGE's own origin (its cookie jar and CSRF headers apply — supply them in `headers`), through the session's engagement scope (method/host/path/rate/budget enforced and ledgered; a denied probe returns details.scope like SCOPE_METHOD_DENIED). |
| `pages` | none | urn:agentbrowser:page-list:v1 | List current pages in a session, including adopted popups, using server-generated page IDs. |
| `pdf` | pageId | text JSON | Print the page to PDF and store it as a session artifact. |
| `plan` | pageId, actions, operationId | urn:agentbrowser:plan-report:v1 | Execute ordered action steps in one call (the flat action shape from act; sequential, first hard failure aborts with per-step results; at most 100 steps per plan). |
| `policy` | none | urn:agentbrowser:policy-answer:v1 | Read-only policy surface (TD-BROWSER-15): with no arguments, the loaded policy summary (version, limits, capabilities for a default session of the caller tenant); with an action and optional target, what the policy would decide — answers never resolve DNS. |
| `scope` | none | urn:agentbrowser:scope-tool:v1 | Read a scoped session's engagement scope: the rules in effect, request budget used and remaining, expiry and denials by sub-code (identity bindings show header and hosts, never the value). |
| `screenshot` | pageId | text JSON | Capture a screenshot as optional evidence. |
| `session` | none | urn:agentbrowser:session-inspection:v1 | Deprecated alias of session_status; use session_status. |
| `session_status` | none | urn:agentbrowser:session-inspection:v1 | Inspect one session's metadata, sampled service-lease deadlines and available pages without refreshing idle lifetime. |
| `snapshot` | pageId | urn:agentbrowser:page-snapshot:v1 | Read a self-contained page snapshot with current refs. |

## unbound/operations (29 tools; 131968 result bytes)

| Tool | Required arguments | Output contract | Purpose |
| --- | --- | --- | --- |
| `act` | sessionId, pageId, action | urn:agentbrowser:act-outcome:v1 | Act on an element by ref from observe or an explicit coordinate — never CSS/XPath. |
| `approval_status` | requestId | urn:agentbrowser:grant-request:v1 | Wait for the human operator to decide something that was refused with APPROVAL_REQUIRED and a requestId. |
| `artifact` | sessionId, artifactId | urn:agentbrowser:artifact-read:v1 | Retrieve an existing session artifact by ID without recapturing the page. |
| `autofill` | sessionId, pageId, fields | urn:agentbrowser:autofill-report:v1 | Fill and verify structured fields in one serial server operation. |
| `close` | sessionId | urn:agentbrowser:session-closed:v1 | Deprecated alias of session_close; use session_close. |
| `cookie_handoff` | sessionId, domains | urn:agentbrowser:cookie-handoff:v1 | Hand the operator's login cookies for exact domains into this session (TD-BROWSER-16, ADR-025 s3). |
| `cookies` | sessionId | urn:agentbrowser:cookie-list:v1 | Export the session context cookies (TD-BROWSER-6). |
| `create` | tenantId | urn:agentbrowser:session-created:v1 | Deprecated alias of session_create; use session_create. |
| `download` | sessionId, pageId, url | urn:agentbrowser:download-result:v1 | Download one file by URL with the session's network rules and store it as an artifact. |
| `download_collect` | sessionId, pageId, downloadId | urn:agentbrowser:download-result:v1 | Store a file the page itself downloaded, for example after clicking a download link, as an artifact. |
| `events_replay` | sessionId | urn:agentbrowser:session-events-page:v1 | Replay bounded session events oldest-first per ledger. |
| `extract` | sessionId, pageId, format | urn:agentbrowser:extract-outcome:v1 | Extract deterministic structured data from the page: visible text, article markdown, links (text/URL/rel), tables (headers + rows), observed form controls with refs, or JSON-LD. |
| `html` | sessionId, pageId | urn:agentbrowser:page-html:v1 | Capture HTML as a compact artifact reference (or a private file when configured). |
| `navigate` | sessionId, pageId, url | text JSON | Navigate a page to an http(s) URL and wait for it to load. |
| `observe` | sessionId, pageId | text JSON | Get a semantic snapshot of the page: roles, names, form state, stable element refs. |
| `page_create` | sessionId | urn:agentbrowser:page:v1 | Create a page in an existing session, sharing its cookies and policy. |
| `page_fetch` | sessionId, pageId, method, url | text JSON | One scoped origin-context API probe: an authenticated method+URL+body request issued from the LIVE PAGE's own origin (its cookie jar and CSRF headers apply — supply them in `headers`), through the session's engagement scope (method/host/path/rate/budget enforced and ledgered; a denied probe returns details.scope like SCOPE_METHOD_DENIED). |
| `pages` | sessionId | urn:agentbrowser:page-list:v1 | List current pages in a session, including adopted popups, using server-generated page IDs. |
| `pdf` | sessionId, pageId | text JSON | Print the page to PDF and store it as a session artifact. |
| `plan` | sessionId, pageId, actions | urn:agentbrowser:plan-report:v1 | Execute ordered action steps in one call (the flat action shape from act; sequential, first hard failure aborts with per-step results; at most 100 steps per plan). |
| `policy` | none | urn:agentbrowser:policy-answer:v1 | Read-only policy surface (TD-BROWSER-15): with no arguments, the loaded policy summary (version, limits, capabilities for a default session of the caller tenant); with an action and optional target, what the policy would decide — answers never resolve DNS. |
| `scope` | sessionId | urn:agentbrowser:scope-tool:v1 | Read a scoped session's engagement scope: the rules in effect, request budget used and remaining, expiry and denials by sub-code (identity bindings show header and hosts, never the value). |
| `scope_change` | sessionId, expectedRevision | urn:agentbrowser:scope-change:v1 | Ask the operator to widen the engagement scope of a live session: a larger requestBudget (the new total, not an increase), or more assetHosts that pages may load resources from. |
| `screenshot` | sessionId, pageId | text JSON | Capture a screenshot as optional evidence. |
| `session` | sessionId | urn:agentbrowser:session-inspection:v1 | Deprecated alias of session_status; use session_status. |
| `session_close` | sessionId | urn:agentbrowser:session-closed:v1 | Close a browser session. |
| `session_create` | tenantId | urn:agentbrowser:session-created:v1 | Create an ephemeral browser session (isolated by default); returns sessionId and an initial pageId. |
| `session_status` | sessionId | urn:agentbrowser:session-inspection:v1 | Inspect one session's metadata, sampled service-lease deadlines and available pages without refreshing idle lifetime. |
| `snapshot` | sessionId, pageId | urn:agentbrowser:page-snapshot:v1 | Read a self-contained page snapshot with current refs. |

## delegated/operations (20 tools; 92393 result bytes)

| Tool | Required arguments | Output contract | Purpose |
| --- | --- | --- | --- |
| `act` | pageId, action, operationId | urn:agentbrowser:act-outcome:v1 | Act on an element by ref from observe or an explicit coordinate — never CSS/XPath. |
| `artifact` | artifactId | urn:agentbrowser:artifact-read:v1 | Retrieve an existing session artifact by ID without recapturing the page. |
| `autofill` | pageId, fields, operationId | urn:agentbrowser:autofill-report:v1 | Fill and verify structured fields in one serial server operation. |
| `events_replay` | none | urn:agentbrowser:session-events-page:v1 | Replay bounded session events oldest-first per ledger. |
| `extract` | pageId, format | urn:agentbrowser:extract-outcome:v1 | Extract deterministic structured data from the page: visible text, article markdown, links (text/URL/rel), tables (headers + rows), observed form controls with refs, or JSON-LD. |
| `html` | pageId | urn:agentbrowser:page-html:v1 | Capture HTML as a compact artifact reference (or a private file when configured). |
| `navigate` | pageId, url, operationId | text JSON | Navigate a page to an http(s) URL and wait for it to load. |
| `observe` | pageId | text JSON | Get a semantic snapshot of the page: roles, names, form state, stable element refs. |
| `operation` | operationId | urn:agentbrowser:operation-record:v1 | Reconcile a lost response using its operationId. |
| `page_create` | operationId | urn:agentbrowser:page:v1 | Create a page in an existing session, sharing its cookies and policy. |
| `page_fetch` | pageId, method, url, operationId | text JSON | One scoped origin-context API probe: an authenticated method+URL+body request issued from the LIVE PAGE's own origin (its cookie jar and CSRF headers apply — supply them in `headers`), through the session's engagement scope (method/host/path/rate/budget enforced and ledgered; a denied probe returns details.scope like SCOPE_METHOD_DENIED). |
| `pages` | none | urn:agentbrowser:page-list:v1 | List current pages in a session, including adopted popups, using server-generated page IDs. |
| `pdf` | pageId | text JSON | Print the page to PDF and store it as a session artifact. |
| `plan` | pageId, actions, operationId | urn:agentbrowser:plan-report:v1 | Execute ordered action steps in one call (the flat action shape from act; sequential, first hard failure aborts with per-step results; at most 100 steps per plan). |
| `policy` | none | urn:agentbrowser:policy-answer:v1 | Read-only policy surface (TD-BROWSER-15): with no arguments, the loaded policy summary (version, limits, capabilities for a default session of the caller tenant); with an action and optional target, what the policy would decide — answers never resolve DNS. |
| `scope` | none | urn:agentbrowser:scope-tool:v1 | Read a scoped session's engagement scope: the rules in effect, request budget used and remaining, expiry and denials by sub-code (identity bindings show header and hosts, never the value). |
| `screenshot` | pageId | text JSON | Capture a screenshot as optional evidence. |
| `session` | none | urn:agentbrowser:session-inspection:v1 | Deprecated alias of session_status; use session_status. |
| `session_status` | none | urn:agentbrowser:session-inspection:v1 | Inspect one session's metadata, sampled service-lease deadlines and available pages without refreshing idle lifetime. |
| `snapshot` | pageId | urn:agentbrowser:page-snapshot:v1 | Read a self-contained page snapshot with current refs. |

## unbound/audit (30 tools; 127180 result bytes)

| Tool | Required arguments | Output contract | Purpose |
| --- | --- | --- | --- |
| `act` | sessionId, pageId, action | urn:agentbrowser:act-outcome:v1 | Act on an element by ref from observe or an explicit coordinate — never CSS/XPath. |
| `approval_status` | requestId | urn:agentbrowser:grant-request:v1 | Wait for the human operator to decide something that was refused with APPROVAL_REQUIRED and a requestId. |
| `artifact` | sessionId, artifactId | urn:agentbrowser:artifact-read:v1 | Retrieve an existing session artifact by ID without recapturing the page. |
| `close` | sessionId | urn:agentbrowser:session-closed:v1 | Deprecated alias of session_close; use session_close. |
| `cookie_handoff` | sessionId, domains | urn:agentbrowser:cookie-handoff:v1 | Hand the operator's login cookies for exact domains into this session (TD-BROWSER-16, ADR-025 s3). |
| `cookies` | sessionId | urn:agentbrowser:cookie-list:v1 | Export the session context cookies (TD-BROWSER-6). |
| `create` | tenantId | urn:agentbrowser:session-created:v1 | Deprecated alias of session_create; use session_create. |
| `download` | sessionId, pageId, url | urn:agentbrowser:download-result:v1 | Download one file by URL with the session's network rules and store it as an artifact. |
| `download_collect` | sessionId, pageId, downloadId | urn:agentbrowser:download-result:v1 | Store a file the page itself downloaded, for example after clicking a download link, as an artifact. |
| `events_replay` | sessionId | urn:agentbrowser:session-events-page:v1 | Replay bounded session events oldest-first per ledger. |
| `extract` | sessionId, pageId, format | urn:agentbrowser:extract-outcome:v1 | Extract deterministic structured data from the page: visible text, article markdown, links (text/URL/rel), tables (headers + rows), observed form controls with refs, or JSON-LD. |
| `finding_check` | ledger, findings | text JSON | Check a findings JSON array against an exported engagement ledger (offline; both files live on the server host). |
| `finding_sarif` | ledger, findings | text JSON | Export checked findings as a SARIF 2.1.0 draft for MANUAL submission (nothing is sent anywhere). |
| `html` | sessionId, pageId | urn:agentbrowser:page-html:v1 | Capture HTML as a compact artifact reference (or a private file when configured). |
| `navigate` | sessionId, pageId, url | text JSON | Navigate a page to an http(s) URL and wait for it to load. |
| `observe` | sessionId, pageId | text JSON | Get a semantic snapshot of the page: roles, names, form state, stable element refs. |
| `page_create` | sessionId | urn:agentbrowser:page:v1 | Create a page in an existing session, sharing its cookies and policy. |
| `page_fetch` | sessionId, pageId, method, url | text JSON | One scoped origin-context API probe: an authenticated method+URL+body request issued from the LIVE PAGE's own origin (its cookie jar and CSRF headers apply — supply them in `headers`), through the session's engagement scope (method/host/path/rate/budget enforced and ledgered; a denied probe returns details.scope like SCOPE_METHOD_DENIED). |
| `pages` | sessionId | urn:agentbrowser:page-list:v1 | List current pages in a session, including adopted popups, using server-generated page IDs. |
| `pdf` | sessionId, pageId | text JSON | Print the page to PDF and store it as a session artifact. |
| `plan` | sessionId, pageId, actions | urn:agentbrowser:plan-report:v1 | Execute ordered action steps in one call (the flat action shape from act; sequential, first hard failure aborts with per-step results; at most 100 steps per plan). |
| `policy` | none | urn:agentbrowser:policy-answer:v1 | Read-only policy surface (TD-BROWSER-15): with no arguments, the loaded policy summary (version, limits, capabilities for a default session of the caller tenant); with an action and optional target, what the policy would decide — answers never resolve DNS. |
| `scope` | sessionId | urn:agentbrowser:scope-tool:v1 | Read a scoped session's engagement scope: the rules in effect, request budget used and remaining, expiry and denials by sub-code (identity bindings show header and hosts, never the value). |
| `scope_change` | sessionId, expectedRevision | urn:agentbrowser:scope-change:v1 | Ask the operator to widen the engagement scope of a live session: a larger requestBudget (the new total, not an increase), or more assetHosts that pages may load resources from. |
| `screenshot` | sessionId, pageId | text JSON | Capture a screenshot as optional evidence. |
| `session` | sessionId | urn:agentbrowser:session-inspection:v1 | Deprecated alias of session_status; use session_status. |
| `session_close` | sessionId | urn:agentbrowser:session-closed:v1 | Close a browser session. |
| `session_create` | tenantId | urn:agentbrowser:session-created:v1 | Create an ephemeral browser session (isolated by default); returns sessionId and an initial pageId. |
| `session_status` | sessionId | urn:agentbrowser:session-inspection:v1 | Inspect one session's metadata, sampled service-lease deadlines and available pages without refreshing idle lifetime. |
| `snapshot` | sessionId, pageId | urn:agentbrowser:page-snapshot:v1 | Read a self-contained page snapshot with current refs. |

## delegated/audit (21 tools; 87603 result bytes)

| Tool | Required arguments | Output contract | Purpose |
| --- | --- | --- | --- |
| `act` | pageId, action, operationId | urn:agentbrowser:act-outcome:v1 | Act on an element by ref from observe or an explicit coordinate — never CSS/XPath. |
| `artifact` | artifactId | urn:agentbrowser:artifact-read:v1 | Retrieve an existing session artifact by ID without recapturing the page. |
| `events_replay` | none | urn:agentbrowser:session-events-page:v1 | Replay bounded session events oldest-first per ledger. |
| `extract` | pageId, format | urn:agentbrowser:extract-outcome:v1 | Extract deterministic structured data from the page: visible text, article markdown, links (text/URL/rel), tables (headers + rows), observed form controls with refs, or JSON-LD. |
| `finding_check` | ledger, findings | text JSON | Check a findings JSON array against an exported engagement ledger (offline; both files live on the server host). |
| `finding_sarif` | ledger, findings | text JSON | Export checked findings as a SARIF 2.1.0 draft for MANUAL submission (nothing is sent anywhere). |
| `html` | pageId | urn:agentbrowser:page-html:v1 | Capture HTML as a compact artifact reference (or a private file when configured). |
| `navigate` | pageId, url, operationId | text JSON | Navigate a page to an http(s) URL and wait for it to load. |
| `observe` | pageId | text JSON | Get a semantic snapshot of the page: roles, names, form state, stable element refs. |
| `operation` | operationId | urn:agentbrowser:operation-record:v1 | Reconcile a lost response using its operationId. |
| `page_create` | operationId | urn:agentbrowser:page:v1 | Create a page in an existing session, sharing its cookies and policy. |
| `page_fetch` | pageId, method, url, operationId | text JSON | One scoped origin-context API probe: an authenticated method+URL+body request issued from the LIVE PAGE's own origin (its cookie jar and CSRF headers apply — supply them in `headers`), through the session's engagement scope (method/host/path/rate/budget enforced and ledgered; a denied probe returns details.scope like SCOPE_METHOD_DENIED). |
| `pages` | none | urn:agentbrowser:page-list:v1 | List current pages in a session, including adopted popups, using server-generated page IDs. |
| `pdf` | pageId | text JSON | Print the page to PDF and store it as a session artifact. |
| `plan` | pageId, actions, operationId | urn:agentbrowser:plan-report:v1 | Execute ordered action steps in one call (the flat action shape from act; sequential, first hard failure aborts with per-step results; at most 100 steps per plan). |
| `policy` | none | urn:agentbrowser:policy-answer:v1 | Read-only policy surface (TD-BROWSER-15): with no arguments, the loaded policy summary (version, limits, capabilities for a default session of the caller tenant); with an action and optional target, what the policy would decide — answers never resolve DNS. |
| `scope` | none | urn:agentbrowser:scope-tool:v1 | Read a scoped session's engagement scope: the rules in effect, request budget used and remaining, expiry and denials by sub-code (identity bindings show header and hosts, never the value). |
| `screenshot` | pageId | text JSON | Capture a screenshot as optional evidence. |
| `session` | none | urn:agentbrowser:session-inspection:v1 | Deprecated alias of session_status; use session_status. |
| `session_status` | none | urn:agentbrowser:session-inspection:v1 | Inspect one session's metadata, sampled service-lease deadlines and available pages without refreshing idle lifetime. |
| `snapshot` | pageId | urn:agentbrowser:page-snapshot:v1 | Read a self-contained page snapshot with current refs. |

## unbound/appsec (31 tools; 135237 result bytes)

| Tool | Required arguments | Output contract | Purpose |
| --- | --- | --- | --- |
| `act` | sessionId, pageId, action | urn:agentbrowser:act-outcome:v1 | Act on an element by ref from observe or an explicit coordinate — never CSS/XPath. |
| `approval_status` | requestId | urn:agentbrowser:grant-request:v1 | Wait for the human operator to decide something that was refused with APPROVAL_REQUIRED and a requestId. |
| `artifact` | sessionId, artifactId | urn:agentbrowser:artifact-read:v1 | Retrieve an existing session artifact by ID without recapturing the page. |
| `autofill` | sessionId, pageId, fields | urn:agentbrowser:autofill-report:v1 | Fill and verify structured fields in one serial server operation. |
| `close` | sessionId | urn:agentbrowser:session-closed:v1 | Deprecated alias of session_close; use session_close. |
| `cookie_handoff` | sessionId, domains | urn:agentbrowser:cookie-handoff:v1 | Hand the operator's login cookies for exact domains into this session (TD-BROWSER-16, ADR-025 s3). |
| `cookies` | sessionId | urn:agentbrowser:cookie-list:v1 | Export the session context cookies (TD-BROWSER-6). |
| `create` | tenantId | urn:agentbrowser:session-created:v1 | Deprecated alias of session_create; use session_create. |
| `download` | sessionId, pageId, url | urn:agentbrowser:download-result:v1 | Download one file by URL with the session's network rules and store it as an artifact. |
| `download_collect` | sessionId, pageId, downloadId | urn:agentbrowser:download-result:v1 | Store a file the page itself downloaded, for example after clicking a download link, as an artifact. |
| `events_replay` | sessionId | urn:agentbrowser:session-events-page:v1 | Replay bounded session events oldest-first per ledger. |
| `extract` | sessionId, pageId, format | urn:agentbrowser:extract-outcome:v1 | Extract deterministic structured data from the page: visible text, article markdown, links (text/URL/rel), tables (headers + rows), observed form controls with refs, or JSON-LD. |
| `finding_check` | ledger, findings | text JSON | Check a findings JSON array against an exported engagement ledger (offline; both files live on the server host). |
| `finding_sarif` | ledger, findings | text JSON | Export checked findings as a SARIF 2.1.0 draft for MANUAL submission (nothing is sent anywhere). |
| `html` | sessionId, pageId | urn:agentbrowser:page-html:v1 | Capture HTML as a compact artifact reference (or a private file when configured). |
| `navigate` | sessionId, pageId, url | text JSON | Navigate a page to an http(s) URL and wait for it to load. |
| `observe` | sessionId, pageId | text JSON | Get a semantic snapshot of the page: roles, names, form state, stable element refs. |
| `page_create` | sessionId | urn:agentbrowser:page:v1 | Create a page in an existing session, sharing its cookies and policy. |
| `page_fetch` | sessionId, pageId, method, url | text JSON | One scoped origin-context API probe: an authenticated method+URL+body request issued from the LIVE PAGE's own origin (its cookie jar and CSRF headers apply — supply them in `headers`), through the session's engagement scope (method/host/path/rate/budget enforced and ledgered; a denied probe returns details.scope like SCOPE_METHOD_DENIED). |
| `pages` | sessionId | urn:agentbrowser:page-list:v1 | List current pages in a session, including adopted popups, using server-generated page IDs. |
| `pdf` | sessionId, pageId | text JSON | Print the page to PDF and store it as a session artifact. |
| `plan` | sessionId, pageId, actions | urn:agentbrowser:plan-report:v1 | Execute ordered action steps in one call (the flat action shape from act; sequential, first hard failure aborts with per-step results; at most 100 steps per plan). |
| `policy` | none | urn:agentbrowser:policy-answer:v1 | Read-only policy surface (TD-BROWSER-15): with no arguments, the loaded policy summary (version, limits, capabilities for a default session of the caller tenant); with an action and optional target, what the policy would decide — answers never resolve DNS. |
| `scope` | sessionId | urn:agentbrowser:scope-tool:v1 | Read a scoped session's engagement scope: the rules in effect, request budget used and remaining, expiry and denials by sub-code (identity bindings show header and hosts, never the value). |
| `scope_change` | sessionId, expectedRevision | urn:agentbrowser:scope-change:v1 | Ask the operator to widen the engagement scope of a live session: a larger requestBudget (the new total, not an increase), or more assetHosts that pages may load resources from. |
| `screenshot` | sessionId, pageId | text JSON | Capture a screenshot as optional evidence. |
| `session` | sessionId | urn:agentbrowser:session-inspection:v1 | Deprecated alias of session_status; use session_status. |
| `session_close` | sessionId | urn:agentbrowser:session-closed:v1 | Close a browser session. |
| `session_create` | tenantId | urn:agentbrowser:session-created:v1 | Create an ephemeral browser session (isolated by default); returns sessionId and an initial pageId. |
| `session_status` | sessionId | urn:agentbrowser:session-inspection:v1 | Inspect one session's metadata, sampled service-lease deadlines and available pages without refreshing idle lifetime. |
| `snapshot` | sessionId, pageId | urn:agentbrowser:page-snapshot:v1 | Read a self-contained page snapshot with current refs. |

## delegated/appsec (22 tools; 95662 result bytes)

| Tool | Required arguments | Output contract | Purpose |
| --- | --- | --- | --- |
| `act` | pageId, action, operationId | urn:agentbrowser:act-outcome:v1 | Act on an element by ref from observe or an explicit coordinate — never CSS/XPath. |
| `artifact` | artifactId | urn:agentbrowser:artifact-read:v1 | Retrieve an existing session artifact by ID without recapturing the page. |
| `autofill` | pageId, fields, operationId | urn:agentbrowser:autofill-report:v1 | Fill and verify structured fields in one serial server operation. |
| `events_replay` | none | urn:agentbrowser:session-events-page:v1 | Replay bounded session events oldest-first per ledger. |
| `extract` | pageId, format | urn:agentbrowser:extract-outcome:v1 | Extract deterministic structured data from the page: visible text, article markdown, links (text/URL/rel), tables (headers + rows), observed form controls with refs, or JSON-LD. |
| `finding_check` | ledger, findings | text JSON | Check a findings JSON array against an exported engagement ledger (offline; both files live on the server host). |
| `finding_sarif` | ledger, findings | text JSON | Export checked findings as a SARIF 2.1.0 draft for MANUAL submission (nothing is sent anywhere). |
| `html` | pageId | urn:agentbrowser:page-html:v1 | Capture HTML as a compact artifact reference (or a private file when configured). |
| `navigate` | pageId, url, operationId | text JSON | Navigate a page to an http(s) URL and wait for it to load. |
| `observe` | pageId | text JSON | Get a semantic snapshot of the page: roles, names, form state, stable element refs. |
| `operation` | operationId | urn:agentbrowser:operation-record:v1 | Reconcile a lost response using its operationId. |
| `page_create` | operationId | urn:agentbrowser:page:v1 | Create a page in an existing session, sharing its cookies and policy. |
| `page_fetch` | pageId, method, url, operationId | text JSON | One scoped origin-context API probe: an authenticated method+URL+body request issued from the LIVE PAGE's own origin (its cookie jar and CSRF headers apply — supply them in `headers`), through the session's engagement scope (method/host/path/rate/budget enforced and ledgered; a denied probe returns details.scope like SCOPE_METHOD_DENIED). |
| `pages` | none | urn:agentbrowser:page-list:v1 | List current pages in a session, including adopted popups, using server-generated page IDs. |
| `pdf` | pageId | text JSON | Print the page to PDF and store it as a session artifact. |
| `plan` | pageId, actions, operationId | urn:agentbrowser:plan-report:v1 | Execute ordered action steps in one call (the flat action shape from act; sequential, first hard failure aborts with per-step results; at most 100 steps per plan). |
| `policy` | none | urn:agentbrowser:policy-answer:v1 | Read-only policy surface (TD-BROWSER-15): with no arguments, the loaded policy summary (version, limits, capabilities for a default session of the caller tenant); with an action and optional target, what the policy would decide — answers never resolve DNS. |
| `scope` | none | urn:agentbrowser:scope-tool:v1 | Read a scoped session's engagement scope: the rules in effect, request budget used and remaining, expiry and denials by sub-code (identity bindings show header and hosts, never the value). |
| `screenshot` | pageId | text JSON | Capture a screenshot as optional evidence. |
| `session` | none | urn:agentbrowser:session-inspection:v1 | Deprecated alias of session_status; use session_status. |
| `session_status` | none | urn:agentbrowser:session-inspection:v1 | Inspect one session's metadata, sampled service-lease deadlines and available pages without refreshing idle lifetime. |
| `snapshot` | pageId | urn:agentbrowser:page-snapshot:v1 | Read a self-contained page snapshot with current refs. |

## unbound/bounty (31 tools; 135237 result bytes)

| Tool | Required arguments | Output contract | Purpose |
| --- | --- | --- | --- |
| `act` | sessionId, pageId, action | urn:agentbrowser:act-outcome:v1 | Act on an element by ref from observe or an explicit coordinate — never CSS/XPath. |
| `approval_status` | requestId | urn:agentbrowser:grant-request:v1 | Wait for the human operator to decide something that was refused with APPROVAL_REQUIRED and a requestId. |
| `artifact` | sessionId, artifactId | urn:agentbrowser:artifact-read:v1 | Retrieve an existing session artifact by ID without recapturing the page. |
| `autofill` | sessionId, pageId, fields | urn:agentbrowser:autofill-report:v1 | Fill and verify structured fields in one serial server operation. |
| `close` | sessionId | urn:agentbrowser:session-closed:v1 | Deprecated alias of session_close; use session_close. |
| `cookie_handoff` | sessionId, domains | urn:agentbrowser:cookie-handoff:v1 | Hand the operator's login cookies for exact domains into this session (TD-BROWSER-16, ADR-025 s3). |
| `cookies` | sessionId | urn:agentbrowser:cookie-list:v1 | Export the session context cookies (TD-BROWSER-6). |
| `create` | tenantId | urn:agentbrowser:session-created:v1 | Deprecated alias of session_create; use session_create. |
| `download` | sessionId, pageId, url | urn:agentbrowser:download-result:v1 | Download one file by URL with the session's network rules and store it as an artifact. |
| `download_collect` | sessionId, pageId, downloadId | urn:agentbrowser:download-result:v1 | Store a file the page itself downloaded, for example after clicking a download link, as an artifact. |
| `events_replay` | sessionId | urn:agentbrowser:session-events-page:v1 | Replay bounded session events oldest-first per ledger. |
| `extract` | sessionId, pageId, format | urn:agentbrowser:extract-outcome:v1 | Extract deterministic structured data from the page: visible text, article markdown, links (text/URL/rel), tables (headers + rows), observed form controls with refs, or JSON-LD. |
| `finding_check` | ledger, findings | text JSON | Check a findings JSON array against an exported engagement ledger (offline; both files live on the server host). |
| `finding_sarif` | ledger, findings | text JSON | Export checked findings as a SARIF 2.1.0 draft for MANUAL submission (nothing is sent anywhere). |
| `html` | sessionId, pageId | urn:agentbrowser:page-html:v1 | Capture HTML as a compact artifact reference (or a private file when configured). |
| `navigate` | sessionId, pageId, url | text JSON | Navigate a page to an http(s) URL and wait for it to load. |
| `observe` | sessionId, pageId | text JSON | Get a semantic snapshot of the page: roles, names, form state, stable element refs. |
| `page_create` | sessionId | urn:agentbrowser:page:v1 | Create a page in an existing session, sharing its cookies and policy. |
| `page_fetch` | sessionId, pageId, method, url | text JSON | One scoped origin-context API probe: an authenticated method+URL+body request issued from the LIVE PAGE's own origin (its cookie jar and CSRF headers apply — supply them in `headers`), through the session's engagement scope (method/host/path/rate/budget enforced and ledgered; a denied probe returns details.scope like SCOPE_METHOD_DENIED). |
| `pages` | sessionId | urn:agentbrowser:page-list:v1 | List current pages in a session, including adopted popups, using server-generated page IDs. |
| `pdf` | sessionId, pageId | text JSON | Print the page to PDF and store it as a session artifact. |
| `plan` | sessionId, pageId, actions | urn:agentbrowser:plan-report:v1 | Execute ordered action steps in one call (the flat action shape from act; sequential, first hard failure aborts with per-step results; at most 100 steps per plan). |
| `policy` | none | urn:agentbrowser:policy-answer:v1 | Read-only policy surface (TD-BROWSER-15): with no arguments, the loaded policy summary (version, limits, capabilities for a default session of the caller tenant); with an action and optional target, what the policy would decide — answers never resolve DNS. |
| `scope` | sessionId | urn:agentbrowser:scope-tool:v1 | Read a scoped session's engagement scope: the rules in effect, request budget used and remaining, expiry and denials by sub-code (identity bindings show header and hosts, never the value). |
| `scope_change` | sessionId, expectedRevision | urn:agentbrowser:scope-change:v1 | Ask the operator to widen the engagement scope of a live session: a larger requestBudget (the new total, not an increase), or more assetHosts that pages may load resources from. |
| `screenshot` | sessionId, pageId | text JSON | Capture a screenshot as optional evidence. |
| `session` | sessionId | urn:agentbrowser:session-inspection:v1 | Deprecated alias of session_status; use session_status. |
| `session_close` | sessionId | urn:agentbrowser:session-closed:v1 | Close a browser session. |
| `session_create` | tenantId | urn:agentbrowser:session-created:v1 | Create an ephemeral browser session (isolated by default); returns sessionId and an initial pageId. |
| `session_status` | sessionId | urn:agentbrowser:session-inspection:v1 | Inspect one session's metadata, sampled service-lease deadlines and available pages without refreshing idle lifetime. |
| `snapshot` | sessionId, pageId | urn:agentbrowser:page-snapshot:v1 | Read a self-contained page snapshot with current refs. |

## delegated/bounty (22 tools; 95662 result bytes)

| Tool | Required arguments | Output contract | Purpose |
| --- | --- | --- | --- |
| `act` | pageId, action, operationId | urn:agentbrowser:act-outcome:v1 | Act on an element by ref from observe or an explicit coordinate — never CSS/XPath. |
| `artifact` | artifactId | urn:agentbrowser:artifact-read:v1 | Retrieve an existing session artifact by ID without recapturing the page. |
| `autofill` | pageId, fields, operationId | urn:agentbrowser:autofill-report:v1 | Fill and verify structured fields in one serial server operation. |
| `events_replay` | none | urn:agentbrowser:session-events-page:v1 | Replay bounded session events oldest-first per ledger. |
| `extract` | pageId, format | urn:agentbrowser:extract-outcome:v1 | Extract deterministic structured data from the page: visible text, article markdown, links (text/URL/rel), tables (headers + rows), observed form controls with refs, or JSON-LD. |
| `finding_check` | ledger, findings | text JSON | Check a findings JSON array against an exported engagement ledger (offline; both files live on the server host). |
| `finding_sarif` | ledger, findings | text JSON | Export checked findings as a SARIF 2.1.0 draft for MANUAL submission (nothing is sent anywhere). |
| `html` | pageId | urn:agentbrowser:page-html:v1 | Capture HTML as a compact artifact reference (or a private file when configured). |
| `navigate` | pageId, url, operationId | text JSON | Navigate a page to an http(s) URL and wait for it to load. |
| `observe` | pageId | text JSON | Get a semantic snapshot of the page: roles, names, form state, stable element refs. |
| `operation` | operationId | urn:agentbrowser:operation-record:v1 | Reconcile a lost response using its operationId. |
| `page_create` | operationId | urn:agentbrowser:page:v1 | Create a page in an existing session, sharing its cookies and policy. |
| `page_fetch` | pageId, method, url, operationId | text JSON | One scoped origin-context API probe: an authenticated method+URL+body request issued from the LIVE PAGE's own origin (its cookie jar and CSRF headers apply — supply them in `headers`), through the session's engagement scope (method/host/path/rate/budget enforced and ledgered; a denied probe returns details.scope like SCOPE_METHOD_DENIED). |
| `pages` | none | urn:agentbrowser:page-list:v1 | List current pages in a session, including adopted popups, using server-generated page IDs. |
| `pdf` | pageId | text JSON | Print the page to PDF and store it as a session artifact. |
| `plan` | pageId, actions, operationId | urn:agentbrowser:plan-report:v1 | Execute ordered action steps in one call (the flat action shape from act; sequential, first hard failure aborts with per-step results; at most 100 steps per plan). |
| `policy` | none | urn:agentbrowser:policy-answer:v1 | Read-only policy surface (TD-BROWSER-15): with no arguments, the loaded policy summary (version, limits, capabilities for a default session of the caller tenant); with an action and optional target, what the policy would decide — answers never resolve DNS. |
| `scope` | none | urn:agentbrowser:scope-tool:v1 | Read a scoped session's engagement scope: the rules in effect, request budget used and remaining, expiry and denials by sub-code (identity bindings show header and hosts, never the value). |
| `screenshot` | pageId | text JSON | Capture a screenshot as optional evidence. |
| `session` | none | urn:agentbrowser:session-inspection:v1 | Deprecated alias of session_status; use session_status. |
| `session_status` | none | urn:agentbrowser:session-inspection:v1 | Inspect one session's metadata, sampled service-lease deadlines and available pages without refreshing idle lifetime. |
| `snapshot` | pageId | urn:agentbrowser:page-snapshot:v1 | Read a self-contained page snapshot with current refs. |

## unbound/forms (29 tools; 131968 result bytes)

| Tool | Required arguments | Output contract | Purpose |
| --- | --- | --- | --- |
| `act` | sessionId, pageId, action | urn:agentbrowser:act-outcome:v1 | Act on an element by ref from observe or an explicit coordinate — never CSS/XPath. |
| `approval_status` | requestId | urn:agentbrowser:grant-request:v1 | Wait for the human operator to decide something that was refused with APPROVAL_REQUIRED and a requestId. |
| `artifact` | sessionId, artifactId | urn:agentbrowser:artifact-read:v1 | Retrieve an existing session artifact by ID without recapturing the page. |
| `autofill` | sessionId, pageId, fields | urn:agentbrowser:autofill-report:v1 | Fill and verify structured fields in one serial server operation. |
| `close` | sessionId | urn:agentbrowser:session-closed:v1 | Deprecated alias of session_close; use session_close. |
| `cookie_handoff` | sessionId, domains | urn:agentbrowser:cookie-handoff:v1 | Hand the operator's login cookies for exact domains into this session (TD-BROWSER-16, ADR-025 s3). |
| `cookies` | sessionId | urn:agentbrowser:cookie-list:v1 | Export the session context cookies (TD-BROWSER-6). |
| `create` | tenantId | urn:agentbrowser:session-created:v1 | Deprecated alias of session_create; use session_create. |
| `download` | sessionId, pageId, url | urn:agentbrowser:download-result:v1 | Download one file by URL with the session's network rules and store it as an artifact. |
| `download_collect` | sessionId, pageId, downloadId | urn:agentbrowser:download-result:v1 | Store a file the page itself downloaded, for example after clicking a download link, as an artifact. |
| `events_replay` | sessionId | urn:agentbrowser:session-events-page:v1 | Replay bounded session events oldest-first per ledger. |
| `extract` | sessionId, pageId, format | urn:agentbrowser:extract-outcome:v1 | Extract deterministic structured data from the page: visible text, article markdown, links (text/URL/rel), tables (headers + rows), observed form controls with refs, or JSON-LD. |
| `html` | sessionId, pageId | urn:agentbrowser:page-html:v1 | Capture HTML as a compact artifact reference (or a private file when configured). |
| `navigate` | sessionId, pageId, url | text JSON | Navigate a page to an http(s) URL and wait for it to load. |
| `observe` | sessionId, pageId | text JSON | Get a semantic snapshot of the page: roles, names, form state, stable element refs. |
| `page_create` | sessionId | urn:agentbrowser:page:v1 | Create a page in an existing session, sharing its cookies and policy. |
| `page_fetch` | sessionId, pageId, method, url | text JSON | One scoped origin-context API probe: an authenticated method+URL+body request issued from the LIVE PAGE's own origin (its cookie jar and CSRF headers apply — supply them in `headers`), through the session's engagement scope (method/host/path/rate/budget enforced and ledgered; a denied probe returns details.scope like SCOPE_METHOD_DENIED). |
| `pages` | sessionId | urn:agentbrowser:page-list:v1 | List current pages in a session, including adopted popups, using server-generated page IDs. |
| `pdf` | sessionId, pageId | text JSON | Print the page to PDF and store it as a session artifact. |
| `plan` | sessionId, pageId, actions | urn:agentbrowser:plan-report:v1 | Execute ordered action steps in one call (the flat action shape from act; sequential, first hard failure aborts with per-step results; at most 100 steps per plan). |
| `policy` | none | urn:agentbrowser:policy-answer:v1 | Read-only policy surface (TD-BROWSER-15): with no arguments, the loaded policy summary (version, limits, capabilities for a default session of the caller tenant); with an action and optional target, what the policy would decide — answers never resolve DNS. |
| `scope` | sessionId | urn:agentbrowser:scope-tool:v1 | Read a scoped session's engagement scope: the rules in effect, request budget used and remaining, expiry and denials by sub-code (identity bindings show header and hosts, never the value). |
| `scope_change` | sessionId, expectedRevision | urn:agentbrowser:scope-change:v1 | Ask the operator to widen the engagement scope of a live session: a larger requestBudget (the new total, not an increase), or more assetHosts that pages may load resources from. |
| `screenshot` | sessionId, pageId | text JSON | Capture a screenshot as optional evidence. |
| `session` | sessionId | urn:agentbrowser:session-inspection:v1 | Deprecated alias of session_status; use session_status. |
| `session_close` | sessionId | urn:agentbrowser:session-closed:v1 | Close a browser session. |
| `session_create` | tenantId | urn:agentbrowser:session-created:v1 | Create an ephemeral browser session (isolated by default); returns sessionId and an initial pageId. |
| `session_status` | sessionId | urn:agentbrowser:session-inspection:v1 | Inspect one session's metadata, sampled service-lease deadlines and available pages without refreshing idle lifetime. |
| `snapshot` | sessionId, pageId | urn:agentbrowser:page-snapshot:v1 | Read a self-contained page snapshot with current refs. |

## delegated/forms (20 tools; 92393 result bytes)

| Tool | Required arguments | Output contract | Purpose |
| --- | --- | --- | --- |
| `act` | pageId, action, operationId | urn:agentbrowser:act-outcome:v1 | Act on an element by ref from observe or an explicit coordinate — never CSS/XPath. |
| `artifact` | artifactId | urn:agentbrowser:artifact-read:v1 | Retrieve an existing session artifact by ID without recapturing the page. |
| `autofill` | pageId, fields, operationId | urn:agentbrowser:autofill-report:v1 | Fill and verify structured fields in one serial server operation. |
| `events_replay` | none | urn:agentbrowser:session-events-page:v1 | Replay bounded session events oldest-first per ledger. |
| `extract` | pageId, format | urn:agentbrowser:extract-outcome:v1 | Extract deterministic structured data from the page: visible text, article markdown, links (text/URL/rel), tables (headers + rows), observed form controls with refs, or JSON-LD. |
| `html` | pageId | urn:agentbrowser:page-html:v1 | Capture HTML as a compact artifact reference (or a private file when configured). |
| `navigate` | pageId, url, operationId | text JSON | Navigate a page to an http(s) URL and wait for it to load. |
| `observe` | pageId | text JSON | Get a semantic snapshot of the page: roles, names, form state, stable element refs. |
| `operation` | operationId | urn:agentbrowser:operation-record:v1 | Reconcile a lost response using its operationId. |
| `page_create` | operationId | urn:agentbrowser:page:v1 | Create a page in an existing session, sharing its cookies and policy. |
| `page_fetch` | pageId, method, url, operationId | text JSON | One scoped origin-context API probe: an authenticated method+URL+body request issued from the LIVE PAGE's own origin (its cookie jar and CSRF headers apply — supply them in `headers`), through the session's engagement scope (method/host/path/rate/budget enforced and ledgered; a denied probe returns details.scope like SCOPE_METHOD_DENIED). |
| `pages` | none | urn:agentbrowser:page-list:v1 | List current pages in a session, including adopted popups, using server-generated page IDs. |
| `pdf` | pageId | text JSON | Print the page to PDF and store it as a session artifact. |
| `plan` | pageId, actions, operationId | urn:agentbrowser:plan-report:v1 | Execute ordered action steps in one call (the flat action shape from act; sequential, first hard failure aborts with per-step results; at most 100 steps per plan). |
| `policy` | none | urn:agentbrowser:policy-answer:v1 | Read-only policy surface (TD-BROWSER-15): with no arguments, the loaded policy summary (version, limits, capabilities for a default session of the caller tenant); with an action and optional target, what the policy would decide — answers never resolve DNS. |
| `scope` | none | urn:agentbrowser:scope-tool:v1 | Read a scoped session's engagement scope: the rules in effect, request budget used and remaining, expiry and denials by sub-code (identity bindings show header and hosts, never the value). |
| `screenshot` | pageId | text JSON | Capture a screenshot as optional evidence. |
| `session` | none | urn:agentbrowser:session-inspection:v1 | Deprecated alias of session_status; use session_status. |
| `session_status` | none | urn:agentbrowser:session-inspection:v1 | Inspect one session's metadata, sampled service-lease deadlines and available pages without refreshing idle lifetime. |
| `snapshot` | pageId | urn:agentbrowser:page-snapshot:v1 | Read a self-contained page snapshot with current refs. |

## unbound/application (0 tools; 12 result bytes)

| Tool | Required arguments | Output contract | Purpose |
| --- | --- | --- | --- |

## delegated/application (1 tool; 869 result bytes)

| Tool | Required arguments | Output contract | Purpose |
| --- | --- | --- | --- |
| `operation` | operationId | urn:agentbrowser:operation-record:v1 | Reconcile a lost response using its operationId. |

Full nested schemas and complete descriptions are available through `tools/list`.
The digest detects changes even when a summary row stays the same. Tool errors retain
text diagnostics; failed valid reports retain their receipts and set `isError: true`.
Do not retry uncertain writes automatically. See the [MCP package guide](../packages/mcp-server/README.md).
