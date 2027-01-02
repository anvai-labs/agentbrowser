import { ActionRiskPolicy, type ActionRiskPolicyOptions } from '@agentbrowser/core';
import { responseBytesFromEnvironment } from './network-policy-config.js';
import type { ServerPolicy } from './policy-option.js';
import type { PolicyEdition } from './session-rules.js';

const POLICY_BEARING_ENV = [
  'AGENTBROWSER_ALLOW_LOOPBACK',
  'AGENTBROWSER_ALLOWED_CIDRS',
  'AGENTBROWSER_APPROVAL_POLICY',
  'AGENTBROWSER_MAX_RESPONSE_BYTES',
] as const;

export { POLICY_BEARING_ENV };

/**
 * A loaded policy as the service uses it. A file decides everything that it speaks about. A
 * shadow only watches, so what the environment set stays in force, the response limit included.
 */
export function policyEdition(
  policy: ServerPolicy,
  otherwise: {
    readonly approvalPolicy?: ActionRiskPolicyOptions | undefined;
    readonly extractMaxBytes: number;
  },
  env: { AGENTBROWSER_MAX_RESPONSE_BYTES?: string | undefined } = process.env
): PolicyEdition {
  const isFile = (policy.kind ?? 'file') === 'file';
  return {
    id: policy.identity ?? policy.version,
    version: policy.version,
    authorizer: policy.authorizer,
    risk: new ActionRiskPolicy(isFile ? policy.approval : otherwise.approvalPolicy),
    extractMaxBytes:
      (isFile ? policy.limits.extractMaxBytes : undefined) ?? otherwise.extractMaxBytes,
    maxResponseBytes: isFile
      ? policy.limits.maxResponseBytes
      : responseBytesFromEnvironment(env.AGENTBROWSER_MAX_RESPONSE_BYTES),
  };
}
