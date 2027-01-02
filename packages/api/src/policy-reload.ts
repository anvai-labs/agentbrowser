/** ADR-026: loads the policy file again when asked, one request at a time. */
import type { PolicyLimits } from '@agentbrowser/protocol';
import type { ServerPolicy } from './policy-option.js';
import { ServiceError } from './service.js';
import type { PolicyChange } from './session-rules.js';

export interface PolicyReloadResult extends PolicyChange {
  readonly policyVersion: string;
  readonly documentIdentity: string;
  readonly previousDocumentIdentity: string;
}

const identityOf = ({ identity, version }: ServerPolicy): string => identity ?? version;

export class PolicyReloader {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private current: ServerPolicy | undefined,
    private readonly service: {
      readonly replace: (policy: ServerPolicy) => Promise<PolicyChange>;
      readonly logger?:
        | {
            info(event: string, fields: Record<string, unknown>): void;
            warn(event: string, fields: Record<string, unknown>): void;
          }
        | undefined;
    }
  ) {}

  get limits(): PolicyLimits {
    return this.current?.limits ?? {};
  }

  reload(): Promise<PolicyReloadResult> {
    const next = this.queue.then(() => this.load());
    this.queue = next.catch(() => {});
    return next;
  }

  private async load(): Promise<PolicyReloadResult> {
    const before = this.current;
    if (!before?.reload)
      throw new ServiceError(
        'INVALID_REQUEST',
        'There is no policy file to reload. Start the service with AGENTBROWSER_POLICY_FILE.'
      );
    const previousDocumentIdentity = identityOf(before);
    try {
      const policy = { ...(await before.reload()), reload: before.reload };
      const change = await this.service.replace(policy);
      this.current = policy;
      const result = {
        ...change,
        policyVersion: policy.version,
        documentIdentity: identityOf(policy),
        previousDocumentIdentity,
      };
      this.service.logger?.info('policy.reloaded', { ...result });
      return result;
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'unknown';
      this.service.logger?.warn('policy.reload-refused', { previousDocumentIdentity, reason });
      throw new ServiceError('INVALID_REQUEST', `The policy was not changed: ${reason}`, false, {
        rule: 'policy.reload.refused',
      });
    }
  }
}
