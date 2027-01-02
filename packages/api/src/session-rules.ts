/**
 * The operator's rules while they can change (ADR-026). A new session gets the newest ones.
 * One that is already open also keeps every set that it ran under, and does only what all of
 * them allow: a change can take something away from it, never give it more.
 */
import { createHash } from 'node:crypto';
import {
  type ActionRiskClassification,
  type ActionRiskPolicy,
  type ApprovalMode,
  isHighRiskEffect,
  type RuledControl,
  tightenApprovalMode,
} from '@agentbrowser/core';
import { type EgressExceptions, NetworkPolicy } from '@agentbrowser/policy';
import {
  type AuthorizationRequest,
  type Authorizer,
  approvalModeOf,
  asksOperator,
  type CapabilityAction,
  combineControls,
  egressExceptionsOf,
  isDefaultCapability,
  isDefaultRefusal,
  MemoizedAuthorizer,
  TenantBindingAuthorizer,
} from '@agentbrowser/policy-engine';
import type { ApprovalPolicy, PolicyDecision } from '@agentbrowser/protocol';

/** One loaded set of rules. */
export interface PolicyEdition {
  /** Covers the whole document, limits included. */
  readonly id: string;
  /** The `policyVersion` that clients know. Absent where no policy is loaded. */
  readonly version?: string | undefined;
  readonly authorizer: Authorizer & {
    readonly healthy?: boolean | undefined;
    readonly shadowHealthy?: boolean | undefined;
  };
  readonly risk: ActionRiskPolicy;
  readonly extractMaxBytes: number;
  /** Only when somebody set one. */
  readonly maxResponseBytes?: number | undefined;
}

export interface ActionDecision {
  readonly risk: ActionRiskClassification['effect'];
  readonly decision: ApprovalMode;
  /** Whether some policy lets it run although it knows nothing about it. */
  readonly unruled: boolean;
}

export interface PolicyChange {
  readonly changed: boolean;
  /** Open sessions, which now follow this policy as well. */
  readonly sessions: number;
  /** How many of them still have what the policy no longer allows. Only closing them ends that. */
  readonly outdated: Readonly<Record<string, number>>;
}

/** What applies where no edition says anything. */
const DEFAULT_RESPONSE_BYTES = 10 * 1024 * 1024;
/** Refused when it is used, so nothing is left of it. */
const ASKED_AT_USE: ReadonlySet<string> = new Set(['downloads']);
/** Every decision asks each edition. */
const MAX_EDITIONS = 16;

const isHealthy = ({ authorizer }: PolicyEdition): boolean =>
  authorizer.shadowHealthy ?? authorizer.healthy ?? true;

const MODES: readonly ApprovalMode[] = ['allow', 'required', 'deny'];
const EFFECTS: ReadonlyArray<ActionDecision['risk']> = ['read', 'write-local', 'unknown'];
const highest = <T>(values: readonly T[], rank: (value: T) => number): T =>
  values.reduce((most, value) => (rank(value) > rank(most) ? value : most));
const riskRank = (effect: ActionDecision['risk']): number =>
  isHighRiskEffect(effect) ? EFFECTS.length : EFFECTS.indexOf(effect);

/** A rule's no, a no that nobody wrote, the operator's to say, a yes that nobody wrote, a rule's yes. */
const strictness = (decision: PolicyDecision): number => {
  if (asksOperator(decision)) return 2;
  if (!decision.allowed) return isDefaultRefusal(decision) ? 3 : 4;
  return isDefaultCapability(decision) ? 1 : 0;
};

/** What one session may do. */
export class SessionRules implements Authorizer {
  /** What was granted once, when the session began, and cannot be taken back. */
  readonly granted = new Set<CapabilityAction>();
  /** The part of it that the operator said yes to. */
  readonly approved = new Set<CapabilityAction>();
  private readonly editions: PolicyEdition[] = [];
  private readonly asked: Authorizer[] = [];
  private readonly connections = new MemoizedAuthorizer({
    version: 'session',
    decide: (request) => this.strictest(request),
  });
  private controls: readonly RuledControl[] = [];
  private readonly handedOver = new Set<string>();
  /** Set where nothing measures responses: the limit that the session started with. */
  private unmeasured: { readonly limit: number | undefined } | undefined;

  constructor(
    first: PolicyEdition,
    private readonly tenantId: string | undefined,
    private readonly onEnd: (rules: SessionRules) => void = () => {}
  ) {
    this.add(first);
  }

  /** The edition that the session began with. */
  get first(): PolicyEdition {
    return this.editions[0] as PolicyEdition;
  }

  get version(): string {
    return this.first.version ?? 'legacy';
  }

  get chain(): readonly string[] {
    return this.editions.map(({ id }) => id);
  }

  /** Changes with every edition, so that an approval is only good for the rules it was given under. */
  get identity(): string {
    return this.editions.length === 1
      ? this.version
      : createHash('sha256').update(JSON.stringify(this.chain)).digest('hex');
  }

  decide(request: AuthorizationRequest): PolicyDecision {
    // Asked for every connection, with few different answers.
    return request.action.startsWith('request')
      ? this.connections.decide(request)
      : this.strictest(request);
  }

  private strictest(request: AuthorizationRequest): PolicyDecision {
    return highest(
      this.asked.map((authorizer) => authorizer.decide(request)),
      strictness
    );
  }

  /** Whether an action may run, and what it risks. `effect` overrides what the rules make of it. */
  actionDecision(
    input: Parameters<ActionRiskPolicy['classify']>[0],
    own: ApprovalPolicy | undefined,
    effect?: ActionDecision['risk']
  ): ActionDecision {
    const answers = this.editions.map(({ risk }, index): ActionDecision => {
      const classification = risk.classify(input);
      const known = { ...classification, effect: effect ?? classification.effect };
      const mode = approvalModeOf(this.asked[index] as Authorizer, known);
      return {
        risk: known.effect,
        decision: tightenApprovalMode(known.effect, mode, own),
        unruled: known.effect === 'unknown' && mode === 'allow' && !classification.rule,
      };
    });
    return {
      risk: highest(answers, (answer) => riskRank(answer.risk)).risk,
      decision: highest(answers, (answer) => MODES.indexOf(answer.decision)).decision,
      unruled: answers.some((answer) => answer.unruled),
    };
  }

  get ruledControls(): readonly RuledControl[] {
    return this.controls;
  }

  marks(effect: Parameters<ActionRiskPolicy['marks']>[0]): boolean {
    return this.editions.some(({ risk }) => risk.marks(effect));
  }

  get extractMaxBytes(): number {
    return Math.min(...this.editions.map((edition) => edition.extractMaxBytes));
  }

  /** Absent: nobody set a limit, so the usual one applies where there is one. */
  get maxResponseBytes(): number | undefined {
    const limits = this.editions.map((edition) => edition.maxResponseBytes);
    return limits.some((limit) => limit !== undefined)
      ? Math.min(...limits.map((limit) => limit ?? DEFAULT_RESPONSE_BYTES))
      : undefined;
  }

  /** The network rules of this session. They follow every change. */
  networkPolicy(): NetworkPolicy {
    const exceptions: EgressExceptions = {
      ...egressExceptionsOf(this),
      responseLimit: () => this.maxResponseBytes,
    };
    return new NetworkPolicy({
      blockLoopback: true,
      blockPrivateIPs: true,
      blockMetadata: true,
      exceptions,
    });
  }

  /** What the session has and could not be given any more, and limits that it cannot follow. */
  get outdated(): string[] {
    const handedOver = [...this.handedOver];
    return [
      ...[...this.granted].filter((action) => this.withheld(action)),
      ...(handedOver.some((domain) => this.refusesHandoff(domain)) ? ['cookie.handoff'] : []),
      ...(this.unmeasured && this.unmeasured.limit !== this.maxResponseBytes
        ? ['maxResponseBytes']
        : []),
    ];
  }

  /** No, whatever the operator says. */
  refuses(action: CapabilityAction): boolean {
    const decision = this.decide({ action, context: {} });
    return !decision.allowed && !asksOperator(decision);
  }

  /** A new session could not have it, or not before the operator said yes. */
  private withheld(action: CapabilityAction): boolean {
    if (this.refuses(action)) return true;
    if (ASKED_AT_USE.has(action)) return false;
    return !this.decide({ action, context: {} }).allowed && !this.approved.has(action);
  }

  refusesHandoff(domain: string): boolean {
    return !this.decide({ action: 'cookie.handoff', context: { domain } }).allowed;
  }

  /** The session has the operator's cookies for these domains. */
  noteHandoff(domains: readonly string[]): void {
    for (const domain of domains) this.handedOver.add(domain);
  }

  /** The session's responses pass by everything that could measure them. */
  noteUnmeasured(): void {
    this.unmeasured = { limit: this.maxResponseBytes };
  }

  get healthy(): boolean {
    return this.editions.every(isHealthy);
  }

  get full(): boolean {
    return this.editions.length >= MAX_EDITIONS;
  }

  add(edition: PolicyEdition): void {
    if (this.editions.some(({ id }) => id === edition.id)) return;
    this.editions.push(edition);
    this.asked.push(new TenantBindingAuthorizer(edition.authorizer, this.tenantId));
    this.controls = combineControls(
      this.editions.flatMap(({ risk, authorizer: { ruledControls = [] } }) => [
        ...risk.ruledControls,
        ...ruledControls,
      ])
    );
    this.connections.clear();
  }

  end(): void {
    this.connections.clear();
    this.onEnd(this);
  }
}

/** The newest edition, and the sessions that have to hear of the next one. */
export class PolicyEditions {
  private readonly open = new Set<SessionRules>();

  constructor(
    private newest: PolicyEdition,
    /** Without API keys a tenant is only a claim, so no rule sees it. */
    private readonly tenantsConfigured: boolean
  ) {}

  get current(): PolicyEdition {
    return this.newest;
  }

  /** False once an engine in use has failed. It refuses everything from then on. */
  get healthy(): boolean {
    return isHealthy(this.newest) && [...this.open].every((rules) => rules.healthy);
  }

  /** From here on a change reaches the session, also while its browser is still starting. */
  begin(tenantId: string | undefined): SessionRules {
    const rules = this.preview(tenantId, (ended) => this.open.delete(ended));
    this.open.add(rules);
    return rules;
  }

  /** The rules that a new session would get. */
  preview(tenantId: string | undefined, onEnd?: (rules: SessionRules) => void): SessionRules {
    return new SessionRules(this.newest, this.tenantsConfigured ? tenantId : undefined, onEnd);
  }

  /** All or nothing: no session may miss a change. */
  replace(edition: PolicyEdition): PolicyChange {
    if (edition.id === this.newest.id) return this.change(false);
    if ([...this.open].some((rules) => rules.full && !rules.chain.includes(edition.id)))
      throw new Error(
        `A session has been open through ${MAX_EDITIONS} policies. Close the oldest sessions first.`
      );
    this.newest = edition;
    for (const rules of this.open) rules.add(edition);
    return this.change(true);
  }

  private change(changed: boolean): PolicyChange {
    const outdated: Record<string, number> = {};
    for (const rules of this.open)
      for (const what of rules.outdated)
        if (!ASKED_AT_USE.has(what)) outdated[what] = (outdated[what] ?? 0) + 1;
    return { changed, sessions: this.open.size, outdated };
  }
}
