import type { PolicyDecision } from '@agentbrowser/protocol';
import type { AuthorizationRequest, Authorizer } from './authorizer.js';
import { asksOnRisk } from './operator-check.js';

/** The rule that refusals of the `hosted` profile name. */
export const HOSTED_RULE = 'profile.hosted';

/** The `hosted` profile (ADR-037): refuses what could do harm and is allowed only by default. */
export class UnruledRefusedAuthorizer implements Authorizer {
  constructor(
    private readonly inner: Authorizer & {
      readonly healthy?: boolean | undefined;
      readonly shadowHealthy?: boolean | undefined;
    }
  ) {}

  get version(): string {
    return this.inner.version;
  }

  get ruledControls() {
    return this.inner.ruledControls;
  }

  get healthy(): boolean {
    return this.inner.healthy ?? true;
  }

  get shadowHealthy(): boolean | undefined {
    return this.inner.shadowHealthy;
  }

  decide(request: AuthorizationRequest): PolicyDecision {
    const decision = this.inner.decide(request);
    return asksOnRisk(request.action, decision)
      ? {
          allowed: false,
          reason: `the hosted profile refuses ${request.action} unless a rule in the policy file allows it`,
          ruleMatched: HOSTED_RULE,
        }
      : decision;
  }
}
