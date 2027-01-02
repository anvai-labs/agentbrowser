import { type Static, Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

/**
 * The Cedar contract for operator policy (TD-BROWSER-15 phase 3, ADR-024):
 * the schema text every policy set — generated or operator-written — must
 * validate against in strict mode, and the JSON document that carries a
 * policy set plus the configuration it was derived from.
 *
 * The schema text is the versioned artifact; docs and fixtures are generated
 * from it, never the other way around.
 */

/** Identifies the Cedar schema below; stamped on generated documents. */
export const CEDAR_SCHEMA_VERSION = 'agentbrowser-cedar/v1';

/**
 * The AgentBrowser Cedar schema. Action ids are the `Authorizer` action ids;
 * `request.private` carries one normalized source address per ask (the
 * caller asks once per private source and conjoins), because Cedar's `ip`
 * extension has no cross-family matching and the pinned wasm build has no
 * set quantifiers.
 */
export const CEDAR_SCHEMA = `namespace AgentBrowser {
  entity Tenant;

  entity Session in [Tenant];

  entity Host;

  action "request", "request.loopback" appliesTo {
    principal: [Session],
    resource: [Host],
    context: { phase: String, target: String, addressClasses: Set<String>, host?: String, port?: Long, tenantId?: String },
  };

  action "request.private" appliesTo {
    principal: [Session],
    resource: [Host],
    context: { phase: String, target: String, addressClasses: Set<String>, host?: String, port?: Long, ip?: ipaddr, tenantId?: String },
  };

  action "act", "act.unattended" appliesTo {
    principal: [Session],
    resource: [Host],
    context: {
      effect: String,
      matchedRule: String,
      tenantId?: String,
      hostname?: String,
      action?: String,
      role?: String,
      name?: String,
    },
  };

  action "cdp.attach", "downloads", "serviceWorkers", "cookie.seed", "cookie.export", "session.headed" appliesTo {
    principal: [Session],
    resource: [Host],
    context: { tenantId?: String },
  };

  action "cookie.handoff" appliesTo {
    principal: [Session],
    resource: [Host],
    context: { domain: String, tenantId?: String },
  };
}`;

/** Identifies `CEDAR_SCHEMA_V2`. */
export const CEDAR_SCHEMA_V2_VERSION = 'agentbrowser-cedar/v2';

const pair = (action: string) => `"${action}", "${action}.unattended"`;

/**
 * The schema of policy version 2 (ADR-037). Each action has a second one with `.unattended`:
 * both permitted means allowed, only the first one means that the operator is asked.
 *
 * Addresses on this machine and in the local network have actions of their own. A rule for a
 * site's name must never let that name lead there.
 */
export const CEDAR_SCHEMA_V2 = `namespace AgentBrowser {
  entity Tenant;

  entity Session in [Tenant];

  entity Host;

  action ${pair('connect')}, ${pair('connect.loopback')} appliesTo {
    principal: [Session],
    resource: [Host],
    context: { phase: String, target: String, addressClasses: Set<String>, host?: String, port?: Long, tenantId?: String },
  };

  action ${pair('connect.private')} appliesTo {
    principal: [Session],
    resource: [Host],
    context: { phase: String, target: String, addressClasses: Set<String>, host?: String, port?: Long, ip?: ipaddr, tenantId?: String },
  };

  action ${pair('act')} appliesTo {
    principal: [Session],
    resource: [Host],
    context: {
      effect: String,
      matchedRule: String,
      tenantId?: String,
      hostname?: String,
      action?: String,
      role?: String,
      name?: String,
    },
  };

  action ${['cdp.attach', 'downloads', 'serviceWorkers', 'cookie.seed', 'cookie.export', 'session.headed'].map(pair).join(', ')} appliesTo {
    principal: [Session],
    resource: [Host],
    context: { tenantId?: String },
  };

  action "cookie.handoff" appliesTo {
    principal: [Session],
    resource: [Host],
    context: { domain: String, tenantId?: String },
  };
}`;

/** One approval rule as exported into a document: an `ActionRiskRule` copy. */
export const ExportedApprovalRuleSchema = Type.Object(
  {
    id: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    hostname: Type.Optional(Type.String({ maxLength: 200 })),
    action: Type.Optional(Type.String({ maxLength: 200 })),
    role: Type.Optional(Type.String({ maxLength: 200 })),
    name: Type.Optional(Type.String({ maxLength: 200 })),
    effect: Type.Union([
      Type.Literal('read'),
      Type.Literal('write-local'),
      Type.Literal('transaction'),
      Type.Literal('account-security'),
      Type.Literal('external-message'),
      Type.Literal('destructive'),
    ]),
    decision: Type.Optional(
      Type.Union([Type.Literal('allow'), Type.Literal('required'), Type.Literal('deny')])
    ),
  },
  { additionalProperties: false }
);
export type ExportedApprovalRule = Static<typeof ExportedApprovalRuleSchema>;

/** One Cedar policy: its unique key, the rule id it decides for, and its text. */
export const CedarPolicySchema = Type.Object(
  {
    /** Unique within the document; used as the Cedar policy id. */
    key: Type.String({ minLength: 1, maxLength: 128 }),
    /** The `env.*` / operator rule id this policy decides for, from `@rule`. */
    ruleId: Type.String({ minLength: 1, maxLength: 128 }),
    cedar: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false }
);
export type CedarPolicy = Static<typeof CedarPolicySchema>;

/**
 * Operator limits a policy file may carry (TD-BROWSER-15 phase 4). These are
 * the embedder options the stock entrypoint stops passing when a file is set;
 * an unknown key is a startup refusal, not a silent ignore.
 */
export const PolicyLimitsSchema = Type.Object(
  {
    extractMaxBytes: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 * 1024 * 1024 })),
    maxResponseBytes: Type.Optional(Type.Integer({ minimum: 1, maximum: 1024 * 1024 * 1024 })),
  },
  { additionalProperties: false }
);
export type PolicyLimits = Static<typeof PolicyLimitsSchema>;

/** A complete policy document: the unit `policy export` writes and phase 4 loads. */
export const PolicyDocumentV1Schema = Type.Object(
  {
    version: Type.Literal('agentbrowser-policy/v1'),
    /** The baseline the document was generated from, if any. */
    baseline: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    unknownRisk: Type.Union([Type.Literal('allow'), Type.Literal('required')]),
    approvalRules: Type.Array(ExportedApprovalRuleSchema, { maxItems: 1000 }),
    policies: Type.Array(CedarPolicySchema, { maxItems: 4096 }),
    limits: Type.Optional(PolicyLimitsSchema),
  },
  { additionalProperties: false }
);
export type PolicyDocumentV1 = Static<typeof PolicyDocumentV1Schema>;

/** Version 2 (ADR-037). Its Cedar text follows `CEDAR_SCHEMA_V2`. */
export const PolicyDocumentV2Schema = Type.Object(
  {
    version: Type.Literal('agentbrowser-policy/v2'),
    /** The baseline the document was generated from, if any. */
    baseline: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    /** What happens to a public address that no `connect` rule speaks about. */
    unlistedSites: Type.Union([Type.Literal('allow'), Type.Literal('ask'), Type.Literal('deny')]),
    /** They only say what an action is. The Cedar rules decide about it. */
    approvalRules: Type.Array(Type.Omit(ExportedApprovalRuleSchema, ['decision']), {
      maxItems: 1000,
    }),
    policies: Type.Array(CedarPolicySchema, { maxItems: 4096 }),
    limits: Type.Optional(PolicyLimitsSchema),
  },
  { additionalProperties: false }
);
export type PolicyDocumentV2 = Static<typeof PolicyDocumentV2Schema>;
export const PolicyDocumentSchema = Type.Union([PolicyDocumentV1Schema, PolicyDocumentV2Schema]);
export type PolicyDocument = Static<typeof PolicyDocumentSchema>;

/**
 * Parses an untrusted document. Structural only: Cedar validation (strict
 * mode against `CEDAR_SCHEMA`, annotation well-formedness, reserved rule-id
 * prefixes) happens when the document is loaded, not here.
 */
export function parsePolicyDocument(input: unknown): PolicyDocument {
  // Checked against its own version, so that the error names the field that is wrong.
  const schema =
    (input as { version?: unknown } | null)?.version === 'agentbrowser-policy/v2'
      ? PolicyDocumentV2Schema
      : PolicyDocumentV1Schema;
  if (!Value.Check(schema, input)) {
    const error = [...Value.Errors(schema, input)][0];
    throw new Error(
      `Invalid policy document: ${error ? `${error.path} ${error.message}` : 'wrong shape'}`
    );
  }
  const document: PolicyDocument = input;
  const keys = new Set<string>();
  for (const policy of document.policies) {
    if (keys.has(policy.key))
      throw new Error(`Invalid policy document: duplicate key ${policy.key}`);
    keys.add(policy.key);
  }
  return document;
}
