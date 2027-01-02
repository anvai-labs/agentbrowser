import { createHash } from 'node:crypto';
import type { ActionRiskClassification, RuledControl } from '@agentbrowser/core';
import {
  CEDAR_SCHEMA,
  CEDAR_SCHEMA_V2,
  CEDAR_SCHEMA_V2_VERSION,
  CEDAR_SCHEMA_VERSION,
  type PolicyDecision,
  type PolicyDocument,
  type PolicyDocumentV2,
} from '@agentbrowser/protocol';
import * as cedar from '@cedar-policy/cedar-wasm/nodejs';
import {
  type AuthorizationRequest,
  type Authorizer,
  asksOperator,
  type EgressAuthorizationRequest,
  REQUEST_NOT_FORBIDDEN,
  type RequestAuthorizationRequest,
} from './authorizer.js';
import { normalizeSourceForCedar } from './cedar-generator.js';
import { ruledControls } from './ruled-controls.js';

/**
 * TD-BROWSER-15 phase 3b: an `Authorizer` decided by Cedar, applying every
 * API trap rule from ADR-024 §2:
 *
 * - the document must `validate` successfully in strict mode with zero
 *   validation errors, and every policy id must carry its `@rule` annotation
 *   faithfully (checked at load against the document's own `ruleId`);
 * - ids in the reserved namespaces (`floor.`, `default.`, `engine.`) are
 *   refused at load; `env.` is the generated-document namespace;
 * - every decision runs with `validateRequest: true` against pre-parsed
 *   artifacts (ids derived from the document's version hash);
 * - any thrown error, `type: "failure"`, non-empty `diagnostics.errors`, or
 *   an invalid context is a trap: the authorizer becomes unhealthy, the
 *   decision is deny with `engine.error`, and every later decision denies
 *   until restart (fail closed);
 * - `rulesMatched` carries every deciding id, sorted; `ruleMatched` the first.
 *   An empty deny has no deciding policy and reports `default.deny`.
 *
 * `request.private` is asked once per private source (Cedar's `ip()` takes
 * one address and matches families strictly); the source list must be empty
 * or fully covered, mirroring `LegacyAuthorizer` exactly.
 */

const RESERVED_RULE_PREFIX = /^(floor|default|engine)\./;
const RULE_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;

const DENY_ENGINE: PolicyDecision = Object.freeze({
  allowed: false,
  reason: 'policy engine error; failing closed',
  ruleMatched: 'engine.error',
});
const DENY_DEFAULT: PolicyDecision = Object.freeze({
  allowed: false,
  reason: 'no policy permits this request',
  ruleMatched: 'default.deny',
});

/** Not a `default.deny`: the operator chose this, so nobody is asked about it. */
const DENY_UNLISTED: PolicyDecision = Object.freeze({
  allowed: false,
  reason: 'no rule lists this site, and the policy refuses unlisted sites',
  ruleMatched: 'default.unlisted-site',
});

const SCHEMAS = {
  'agentbrowser-policy/v1': { name: CEDAR_SCHEMA_VERSION, text: CEDAR_SCHEMA },
  'agentbrowser-policy/v2': { name: CEDAR_SCHEMA_V2_VERSION, text: CEDAR_SCHEMA_V2 },
};

/** What version 2 calls the questions about a destination. */
const CONNECT = {
  request: 'connect',
  'request.loopback': 'connect.loopback',
  'request.private': 'connect.private',
} as const;

const isForbidden = (decision: PolicyDecision): boolean =>
  !decision.allowed && decision !== DENY_DEFAULT;

const needsOperator = (by: PolicyDecision): PolicyDecision => ({
  allowed: false,
  reason: 'the operator decides about this',
  approval: 'operator',
  // A yes that nobody completed, or the rule that holds it back.
  ruleMatched: by.ruleMatched ?? 'default.ask',
  ...(by.rulesMatched ? { rulesMatched: by.rulesMatched } : {}),
});

export interface CedarAuthorizerOptions {
  /** The parsed, structurally valid document to load. */
  document: PolicyDocument;
  /**
   * The tenant for requests whose context carries none (TD-15 phase 4).
   * No-keys deployments pass `local`; keyed deployments bind per session and
   * never rely on this default.
   */
  defaultTenant?: string;
}

export class CedarAuthorizer implements Authorizer {
  readonly version: string;
  private readonly defaultTenant: string;
  private readonly policySetId: string;
  private readonly rules: Map<string, string>;
  /** Policies annotated @internal: reported as operator.policy, no reason. */
  private readonly internalIds = new Set<string>();
  private readonly staticPolicies: Record<string, string>;
  private readonly schemaName: string;
  /** Set for version 2, where every action has its `.unattended`. */
  private readonly unlistedSites: PolicyDocumentV2['unlistedSites'] | undefined;
  private trapReason: string | undefined;
  readonly ruledControls: readonly RuledControl[];

  constructor(options: CedarAuthorizerOptions) {
    const { document } = options;
    this.defaultTenant = options.defaultTenant ?? 'local';
    this.version = documentVersion(document);
    const schemaSource = SCHEMAS[document.version] ?? SCHEMAS['agentbrowser-policy/v1'];
    this.schemaName = schemaSource.name;
    this.unlistedSites =
      document.version === 'agentbrowser-policy/v2' ? document.unlistedSites : undefined;
    this.policySetId = `set:${this.version}`;
    this.rules = new Map(document.policies.map((policy) => [policy.key, policy.ruleId]));
    this.staticPolicies = Object.fromEntries(
      document.policies.map((policy) => [policy.key, policy.cedar])
    );

    for (const policy of document.policies) {
      if (!RULE_ID.test(policy.ruleId) || RESERVED_RULE_PREFIX.test(policy.ruleId)) {
        throw new Error(`Invalid policy document: rule id ${JSON.stringify(policy.ruleId)}`);
      }
      if (policy.ruleId.startsWith('env.') && document.baseline === undefined) {
        throw new Error(
          `Invalid policy document: env.* rule ${JSON.stringify(policy.ruleId)} without a baseline`
        );
      }
    }

    // Strict validation first: success with validation errors is a refusal.
    const validated = cedar.validate({
      schema: schemaSource.text,
      policies: { staticPolicies: this.staticPolicies },
      validationSettings: { mode: 'strict' },
    });
    if (validated.type !== 'success' || validated.validationErrors.length > 0) {
      const key =
        validated.type === 'success' ? validated.validationErrors[0]?.policyId : undefined;
      throw new Error(
        `Invalid policy document: Cedar validation failed${key === undefined ? '' : ` for policy ${JSON.stringify(key)}`}`
      );
    }
    // A condition Cedar proves always false (often a misspelled attribute behind
    // `has`) is only a warning, but the rule would silently never apply: refuse it
    // by name. Matched on the fixed ending; the rest quotes operator text.
    const dead = validated.validationWarnings.find(({ error }) =>
      error.message.endsWith(
        'policy is impossible: the policy expression evaluates to false for all valid requests'
      )
    );
    if (dead !== undefined) {
      throw new Error(
        `Invalid policy document: policy ${JSON.stringify(dead.policyId)} can never apply: its conditions are always false; check its attribute names, or remove it`
      );
    }
    // Every policy's @rule annotation must match the document's ruleId;
    // @internal annotations are collected for confidential reporting.
    const controls: RuledControl[] = [];
    for (const [key, text] of Object.entries(this.staticPolicies)) {
      const json = cedar.policyToJson(text);
      if (json.type === 'success') controls.push(...ruledControls(json.json));
      const annotation =
        json.type === 'success' ? json.json.annotations?.rule?.toString() : undefined;
      if (annotation !== this.rules.get(key)) {
        throw new Error(
          `Invalid policy document: policy ${JSON.stringify(key)} @rule annotation does not match its ruleId`
        );
      }
      if (json.type === 'success' && json.json.annotations?.internal !== undefined) {
        const id = this.rules.get(key);
        if (id !== undefined) this.internalIds.add(id);
      }
    }
    this.ruledControls = controls;
    const schema = cedar.preparseSchema(schemaSource.name, schemaSource.text);
    const set = cedar.preparsePolicySet(this.policySetId, {
      staticPolicies: this.staticPolicies,
    });
    if (schema.type !== 'success' || set.type !== 'success') {
      throw new Error('Invalid policy document: Cedar preparse failed');
    }
  }

  /** False once any decision trapped; every decision then denies until restart. */
  get healthy(): boolean {
    return this.trapReason === undefined;
  }

  /** The first trap, for logs; never includes policy content. */
  get trap(): string | undefined {
    return this.trapReason;
  }

  decide(request: AuthorizationRequest): PolicyDecision {
    if (this.trapReason !== undefined) return DENY_ENGINE;
    try {
      switch (request.action) {
        case 'request':
          return this.decideRequest(request);
        case 'request.private':
          return this.decidePrivate(request);
        case 'request.loopback':
          return this.askBoth(
            this.unlistedSites === undefined ? request.action : CONNECT[request.action],
            contextFor(request)
          );
        case 'act':
        case 'act.unattended':
        case 'cdp.attach':
        case 'downloads':
        case 'serviceWorkers':
        case 'cookie.seed':
        case 'cookie.export':
        case 'session.headed':
        case 'cookie.handoff':
          return this.askBoth(request.action, contextFor(request));
      }
    } catch (error) {
      return this.trapped((error as Error).message);
    }
  }

  /** Only a deciding forbid refuses; "no policy permits this" leaves egress open. */
  private decideRequest(request: RequestAuthorizationRequest): PolicyDecision {
    const context = contextFor(request);
    if (this.unlistedSites !== undefined)
      return this.decideConnect(
        context,
        // An address here or in the local network needed a rule of its own to get this far.
        request.context.addressClasses.length > 0 ? 'allow' : this.unlistedSites
      );
    const answer = this.ask(request.action, context);
    return answer === DENY_DEFAULT ? REQUEST_NOT_FORBIDDEN : answer;
  }

  /** Version 2: a rule's answer, or `unlisted` where none speaks about the destination. */
  private decideConnect(
    context: cedar.Context,
    unlisted: PolicyDocumentV2['unlistedSites']
  ): PolicyDecision {
    const attended = this.ask('connect', context);
    if (attended !== DENY_DEFAULT) return this.orOperator('connect', attended, context);
    if (unlisted === 'deny') return DENY_UNLISTED;
    const unattended = this.ask('connect.unattended', context);
    if (isForbidden(unattended)) return this.heldBack(unattended);
    return unlisted === 'allow' ? REQUEST_NOT_FORBIDDEN : needsOperator(DENY_UNLISTED);
  }

  /** One question, and in version 2 also whether it may happen without the operator. */
  private askBoth(action: string, context: cedar.Context): PolicyDecision {
    const attended = this.ask(action, context);
    const single =
      this.unlistedSites === undefined || action.startsWith('act') || action === 'cookie.handoff';
    return single ? attended : this.orOperator(action, attended, context);
  }

  private orOperator(
    action: string,
    attended: PolicyDecision,
    context: cedar.Context
  ): PolicyDecision {
    if (!attended.allowed) return attended;
    const unattended = this.ask(`${action}.unattended`, context);
    if (unattended.allowed) return attended;
    return this.heldBack(isForbidden(unattended) ? unattended : attended);
  }

  /** A failed engine stays a refusal. Nobody can lift that. */
  private heldBack(by: PolicyDecision): PolicyDecision {
    return by === DENY_ENGINE ? by : needsOperator(by);
  }

  private decidePrivate(request: EgressAuthorizationRequest): PolicyDecision {
    const { privateSources } = request.context;
    // The vacuous case matches LegacyAuthorizer: nothing to cover, allowed.
    if (privateSources.length === 0) {
      return { allowed: true, reason: 'no private sources', ruleMatched: 'env.allowed-cidrs' };
    }
    let covered = true;
    let asked: PolicyDecision | undefined;
    let decision: PolicyDecision = DENY_DEFAULT;
    const action = this.unlistedSites === undefined ? request.action : CONNECT[request.action];
    for (const source of privateSources) {
      // Family-mismatched sources are refused (BlockList answers false).
      const address = normalizeSourceForCedar(source.address, source.type);
      const answer = this.askBoth(action, {
        ...contextFor(request),
        ip: { __extn: { fn: 'ip', arg: address } },
      });
      if (asksOperator(answer)) asked ??= answer;
      // A forbid on any source is the answer, whatever the other sources say.
      else if (isForbidden(answer)) return answer;
      else covered = covered && answer.allowed;
      decision = answer;
    }
    return covered ? (asked ?? decision) : DENY_DEFAULT;
  }

  private ask(action: string, context: cedar.Context): PolicyDecision {
    // The principal's parent carries the deciding tenant: the session's
    // tenant when the service bound one, else the constructor's default
    // (no-keys deployments use the implicit Tenant::"local").
    const tenant = tenantOf(context) ?? this.defaultTenant;
    const result = cedar.statefulIsAuthorized({
      principal: { type: 'AgentBrowser::Session', id: 'default' },
      action: { type: 'AgentBrowser::Action', id: action },
      resource: { type: 'AgentBrowser::Host', id: 'default' },
      context,
      preparsedSchemaName: this.schemaName,
      preparsedPolicySetId: this.policySetId,
      validateRequest: true,
      entities: [
        {
          uid: { type: 'AgentBrowser::Session', id: 'default' },
          attrs: {},
          parents: [{ type: 'AgentBrowser::Tenant', id: tenant }],
        },
        // The tenant entity must exist for `principal in Tenant::"…"`.
        { uid: { type: 'AgentBrowser::Tenant', id: tenant }, attrs: {}, parents: [] },
        { uid: { type: 'AgentBrowser::Host', id: 'default' }, attrs: {}, parents: [] },
      ],
    });
    if (result.type !== 'success') {
      return this.trapped('request rejected');
    }
    const { decision, diagnostics } = result.response;
    if (diagnostics.errors.length > 0) {
      return this.trapped('policy evaluation error');
    }
    const decidingIds = [...new Set(diagnostics.reason.map((key) => this.rules.get(key)))]
      .filter((id): id is string => id !== undefined)
      .sort();
    if (decidingIds.some((id) => this.internalIds.has(id))) {
      // @internal exists for confidentiality (ADR-024): the decision stands,
      // the reason and the deciding rule do not.
      return decision === 'allow'
        ? {
            allowed: true,
            reason: 'operator policy',
            ruleMatched: 'operator.policy',
            rulesMatched: ['operator.policy'],
          }
        : {
            allowed: false,
            reason: 'operator policy',
            ruleMatched: 'operator.policy',
            rulesMatched: ['operator.policy'],
          };
    }
    if (decision === 'allow') {
      const rulesMatched = decidingIds;
      if (rulesMatched.length === 0) return this.trapped('allow without a deciding policy');
      if (rulesMatched[0] === undefined) return this.trapped('allow without a deciding policy');
      return {
        allowed: true,
        reason: 'permitted by policy',
        ruleMatched: rulesMatched[0],
        rulesMatched,
      };
    }
    // Deny reasons carry only forbidding policies; report every deciding id.
    const forbidding = [...new Set(diagnostics.reason.map((key) => this.rules.get(key)))]
      .filter((id): id is string => id !== undefined)
      .sort();
    return forbidding[0] !== undefined
      ? {
          allowed: false,
          reason: 'forbidden by policy',
          ruleMatched: forbidding[0],
          rulesMatched: forbidding,
        }
      : DENY_DEFAULT;
  }

  private trapped(reason: string): PolicyDecision {
    this.trapReason ??= reason;
    return DENY_ENGINE;
  }
}

function contextFor(request: AuthorizationRequest): cedar.Context {
  return Object.fromEntries(
    Object.entries(rawContextFor(request)).map(([key, value]) => [
      key,
      typeof value === 'string' ? wellFormed(value) : value,
    ])
  );
}

/**
 * Cedar rejects a string holding an unpaired surrogate, and a rejected question
 * latches the authorizer shut for every session. Element names come from the
 * page, so malformed text is replaced rather than allowed to do that.
 */
const wellFormed = (text: string) => text.replace(/\p{Surrogate}/gu, '\ufffd');

function rawContextFor(request: AuthorizationRequest): cedar.Context {
  switch (request.action) {
    case 'cookie.handoff':
      return {
        domain: request.context.domain,
        ...(request.context.tenantId !== undefined ? { tenantId: request.context.tenantId } : {}),
      };
    case 'act':
    case 'act.unattended':
      return actContext(request.context);
    case 'request':
    case 'request.loopback':
    case 'request.private': {
      const { phase, target, addressClasses, host, port, tenantId } = request.context;
      return {
        phase,
        target,
        addressClasses: [...addressClasses],
        ...(host !== undefined ? { host } : {}),
        ...(port !== undefined ? { port } : {}),
        ...(tenantId !== undefined ? { tenantId } : {}),
      };
    }
    default: {
      const { tenantId } = request.context;
      return tenantId === undefined ? {} : { tenantId };
    }
  }
}

/** The tenant a context carries, if any (capability and bound-egress contexts). */
function tenantOf(context: Record<string, unknown>): string | undefined {
  const tenantId = context.tenantId;
  return typeof tenantId === 'string' && tenantId !== '' ? tenantId : undefined;
}

function actContext(
  classification: ActionRiskClassification & { tenantId?: string }
): cedar.Context {
  const { hostname, action, role, name, tenantId } = classification;
  return {
    effect: classification.effect,
    matchedRule: classification.rule?.id ?? 'none',
    ...(hostname !== undefined ? { hostname } : {}),
    ...(action !== undefined ? { action } : {}),
    ...(role !== undefined ? { role } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(tenantId !== undefined ? { tenantId } : {}),
  };
}

/** Of the whole document: `documentVersion` leaves the limits out. */
export function documentIdentity(document: PolicyDocument): string {
  const limits = Object.entries(document.limits ?? {}).sort(([a], [b]) => (a < b ? -1 : 1));
  return createHash('sha256')
    .update(JSON.stringify([documentVersion(document), limits]))
    .digest('hex');
}

/** The document's version: a SHA-256 over its canonical form, baseline included. */
export function documentVersion(document: PolicyDocument): string {
  const canonical = JSON.stringify({
    version: document.version,
    ...(document.baseline !== undefined ? { baseline: document.baseline } : {}),
    ...(document.version === 'agentbrowser-policy/v2'
      ? { unlistedSites: document.unlistedSites }
      : { unknownRisk: document.unknownRisk }),
    approvalRules: document.approvalRules,
    policies: document.policies.map((policy) => [policy.key, policy.ruleId, policy.cedar]),
  });
  return createHash('sha256').update(canonical).digest('hex');
}
