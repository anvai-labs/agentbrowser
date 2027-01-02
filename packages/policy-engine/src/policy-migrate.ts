import { isIP } from 'node:net';
import type { PolicyDocumentV1, PolicyDocumentV2 } from '@agentbrowser/protocol';
import * as cedar from '@cedar-policy/cedar-wasm/nodejs';
import type { AuthorizationRequest, Authorizer } from './authorizer.js';
import { CedarAuthorizer } from './cedar-authorizer.js';
import { unreadDecisions } from './unread-decisions.js';

/**
 * `policy migrate` (ADR-037): the version 2 document that decides what a version 1 document
 * decides. Only the actions of each rule are renamed. Its conditions stay as they are.
 */

const RENAMED: Readonly<Record<string, string>> = {
  request: 'connect',
  'request.loopback': 'connect.loopback',
  'request.private': 'connect.private',
};
/** These ask the same in both versions. */
const SAME: ReadonlySet<string> = new Set(['act', 'act.unattended', 'cookie.handoff']);

const ACTION = 'AgentBrowser::Action';
type Entity = { type: string; id: string };
const isEntity = (value: unknown): value is Entity =>
  typeof value === 'object' && value !== null && 'type' in value && 'id' in value;

/** Calls back with every object in the tree. */
function walk(node: unknown, visit: (found: Record<string, unknown>) => void): void {
  if (typeof node !== 'object' || node === null) return;
  if (!Array.isArray(node)) visit(node as Record<string, unknown>);
  for (const inner of Object.values(node)) walk(inner, visit);
}

/** The policy as Cedar's JSON, or the reason why it is none. */
function parse(key: string, text: string): cedar.PolicyJson {
  const parsed = cedar.policyToJson(text);
  if (parsed.type !== 'success')
    throw new Error(`policy ${JSON.stringify(key)} is not valid Cedar`);
  return parsed.json;
}

function migrateRule(key: string, text: string): string {
  const policy = parse(key, text);
  walk(policy.conditions, (found) => {
    if (found.type === ACTION || found.Var === 'action')
      throw new Error(
        `policy ${JSON.stringify(key)} names actions in its conditions. Move them in front, to "action == …" or "action in […]", and migrate again`
      );
  });
  const scope = policy.action as { op: string; entity?: unknown; entities?: unknown[] };
  // A rule for every action is one in version 2 as well.
  if (scope.op === 'All') return text;
  const actions = (scope.entities ?? [scope.entity]).filter(isEntity).flatMap(({ id }) => {
    const name = RENAMED[id] ?? id;
    // A no needs no second one. A yes that asked nobody still asks nobody.
    return policy.effect === 'forbid' || SAME.has(id) ? [name] : [name, `${name}.unattended`];
  });
  const entities = [...new Set(actions)].map((id) => ({ type: ACTION, id }));
  const renamed = cedar.policyToText({
    ...policy,
    action: entities.length === 1 ? { op: '==', entity: entities[0] } : { op: 'in', entities },
  } as cedar.PolicyJson);
  if (renamed.type !== 'success')
    throw new Error(`policy ${JSON.stringify(key)} cannot be written for version 2`);
  return renamed.text;
}

/** The conversion alone. `migratePolicyDocument` also checks the result. */
export function convertPolicyDocument(document: PolicyDocumentV1): PolicyDocumentV2 {
  return {
    version: 'agentbrowser-policy/v2',
    ...(document.baseline !== undefined ? { baseline: document.baseline } : {}),
    // What version 1 does with every public address that no rule forbids.
    unlistedSites: 'allow',
    // With a policy file, only the Cedar rules decide. `decision` never had an effect of its own.
    approvalRules: document.approvalRules.map(({ decision: _, ...rule }) => rule),
    policies: document.policies.map(({ key, ruleId, cedar: text }) => ({
      key,
      ruleId,
      cedar: migrateRule(key, text),
    })),
    ...(document.limits !== undefined ? { limits: document.limits } : {}),
  };
}

/** Throws when the result would not decide the same. */
export function migratePolicyDocument(document: PolicyDocumentV1): PolicyDocumentV2 {
  const unread = unreadDecisions(document);
  if (unread !== undefined) throw new Error(unread);
  const before = new CedarAuthorizer({ document });
  const migrated = convertPolicyDocument(document);
  const after = new CedarAuthorizer({ document: migrated });
  const difference = firstDifference(before, after, questionsAbout(document));
  // One that failed refuses everything from then on, so the two would seem to agree.
  if (!before.healthy || !after.healthy)
    throw new Error('the two versions could not be compared. Nothing was written');
  if (difference !== undefined)
    throw new Error(
      `the migrated policy would answer differently about ${JSON.stringify(difference)}. Nothing was written`
    );
  return migrated;
}

/** The first question that the two answer differently, if there is one. */
export function firstDifference(
  one: Authorizer,
  other: Authorizer,
  questions: Iterable<AuthorizationRequest>
): AuthorizationRequest | undefined {
  for (const question of questions) {
    const [a, b] = [one.decide(question), other.decide(question)];
    if (JSON.stringify(a) !== JSON.stringify(b)) return question;
  }
  return undefined;
}

/** At most this many questions for each kind of action, and fewer where each one takes long. */
const MAX_QUESTIONS = 3_000;
const MIN_QUESTIONS = 100;
const MAX_POLICIES_ASKED = 400_000;

/** The same numbers every time, from 0 up to 1. */
function* spread(): Generator<number, never> {
  for (let seed = 1; ; ) {
    seed = (seed * 48_271) % 2_147_483_647;
    yield seed / 2_147_483_647;
  }
}

/** All combinations, or a sample where there are too many. */
function* combine<T extends object>(
  limit: number,
  parts: {
    [K in keyof T]: readonly T[K][];
  }
): Generator<T> {
  const entries = Object.entries(parts) as [string, readonly unknown[]][];
  const total = entries.reduce((count, [, values]) => count * values.length, 1);
  const asked = Math.min(total, limit);
  const random = spread();
  for (let n = 0; n < asked; n++) {
    let rest = n;
    const picked: Record<string, unknown> = {};
    for (const [name, values] of entries) {
      const index = asked < total ? random.next().value * values.length : rest % values.length;
      const value = values[Math.floor(index)];
      if (value !== undefined) picked[name] = value;
      rest = Math.floor(rest / values.length);
    }
    yield picked as T;
  }
}

/** Questions built from every value that the rules compare with, and from values that they do not. */
function* questionsAbout(document: PolicyDocumentV1): Generator<AuthorizationRequest> {
  const limit = Math.min(
    MAX_QUESTIONS,
    Math.max(MIN_QUESTIONS, Math.floor(MAX_POLICIES_ASKED / (document.policies.length || 1)))
  );
  const texts = new Set(['other.example', 'localhost']);
  const ports = new Set([443, 3000]);
  const addresses = new Set(['10.0.0.1', '192.168.1.1', 'fd12::1']);
  const tenants = new Set<string | undefined>([undefined, 'other-tenant']);
  for (const { key, cedar: text } of document.policies)
    walk(parse(key, text), (found) => {
      const { Value: value } = found;
      if (found.type === 'AgentBrowser::Tenant') tenants.add(String(found.id));
      for (const item of Array.isArray(value) ? value : [value]) {
        if (typeof item === 'number') ports.add(item);
        if (typeof item !== 'string') continue;
        const [address = ''] = item.split('/');
        if (isIP(address) !== 0 && !address.includes('%')) addresses.add(address);
        else texts.add(item);
      }
    });
  const tenantId = [...tenants];
  const names = [...texts];
  const source = (address: string) => ({
    address,
    type: address.includes(':') ? ('ipv6' as const) : ('ipv4' as const),
  });
  for (const [action, addressClasses] of [
    ['request', []],
    ['request', ['loopback']],
    ['request.loopback', ['loopback']],
    ['request.private', ['private']],
  ] as const)
    for (const picked of combine<{
      tenantId: string | undefined;
      host: string | undefined;
      port: number | undefined;
      address: string;
      phase: 'hostname' | 'resolved';
    }>(limit, {
      tenantId,
      host: [...names, undefined],
      port: [...ports, undefined],
      address: action === 'request.private' ? [...addresses] : ['10.0.0.1'],
      phase: ['hostname', 'resolved'],
    })) {
      const { address, phase, ...rest } = picked;
      const isPrivate = action === 'request.private';
      yield {
        action,
        context: {
          ...rest,
          phase,
          target: phase === 'hostname' ? (picked.host ?? 'other.example') : address,
          addressClasses: [...addressClasses],
          privateSources: isPrivate ? [source(address)] : [],
        },
      } as AuthorizationRequest;
    }
  const ids = document.approvalRules.map((rule, index) => rule.id ?? `rule-${index}`);
  for (const action of ['act', 'act.unattended'] as const)
    for (const { rule, ...context } of combine<Record<string, string | undefined>>(limit, {
      effect: [
        'read',
        'write-local',
        'transaction',
        'account-security',
        'external-message',
        'destructive',
        'unknown',
      ],
      rule: [undefined, ...ids],
      name: [undefined, ...names],
      hostname: [undefined, ...names],
      action: [undefined, 'click', ...names],
      role: [undefined, 'button', ...names],
      tenantId,
    }))
      yield {
        action,
        context: { ...context, ...(rule !== undefined ? { rule: { id: rule } } : {}) },
      } as AuthorizationRequest;
  for (const context of combine<{ tenantId?: string }>(limit, { tenantId } as never))
    for (const action of [
      'cdp.attach',
      'downloads',
      'serviceWorkers',
      'cookie.seed',
      'cookie.export',
      'session.headed',
    ] as const)
      yield { action, context };
  for (const context of combine<{ tenantId?: string; domain: string }>(limit, {
    tenantId,
    domain: names,
  } as never))
    yield { action: 'cookie.handoff', context };
}
