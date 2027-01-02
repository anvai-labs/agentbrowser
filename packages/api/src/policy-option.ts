import type { ActionRiskPolicyOptions } from '@agentbrowser/core';
import {
  type Authorizer,
  documentIdentity,
  type PolicyFileOptions,
} from '@agentbrowser/policy-engine';
import type { PolicyDocument, PolicyLimits } from '@agentbrowser/protocol';

/** A loaded policy file, or the shadow wrapper, as the entrypoint holds it. */
export type EntrypointPolicy =
  | {
      kind: 'file';
      authorizer: Authorizer;
      document: PolicyDocument;
      limits: PolicyLimits;
    }
  | {
      kind: 'shadow';
      authorizer: Authorizer;
      version: string;
      limits: Record<string, never>;
    };

/** TD-BROWSER-15 phase 4: a loaded policy, as `buildServer` takes it. */
export interface ServerPolicy {
  /**
   * `'file'` (default): AGENTBROWSER_POLICY_FILE — limits replace the embedder options, and
   * combining them is a refusal. `'shadow'`: AGENTBROWSER_POLICY_SHADOW — the environment
   * configuration still applies, the wrapper only observes alongside the deciding authorizer.
   */
  readonly kind?: 'file' | 'shadow';
  /** The loaded authorizer (CedarAuthorizer, or a shadow wrapper). */
  readonly authorizer: Authorizer & {
    readonly healthy?: boolean;
    readonly shadowHealthy?: boolean;
  };
  /** The SHA-256 of what the document decides; sessions stamp it. */
  readonly version: string;
  /** The SHA-256 of the whole document, limits included. Absent: the version stands for it. */
  readonly identity?: string;
  /** Limits replacing extractMaxBytes / maxResponseBytes (files only). */
  readonly limits: PolicyLimits;
  /**
   * The document's `approvalRules` and `unknownRisk` (files only): its rules classify each
   * action's effect before the authorizer decides. The environment approval policy is
   * refused alongside a file, so without this a file's rules would never classify anything.
   */
  readonly approval?: ActionRiskPolicyOptions;
  /** Reads and checks the file again (ADR-026). Rejects when it is not usable. */
  readonly reload?: () => Promise<ServerPolicy>;
}

/**
 * The `policy` option buildServer receives. A file also hands over its approval rules: they
 * classify each action before the authorizer decides, and nothing else carries them in file
 * mode (the environment approval policy is refused alongside a file).
 */
export function serverPolicyOption(policy: EntrypointPolicy): ServerPolicy {
  return {
    kind: policy.kind,
    authorizer: policy.authorizer,
    version: policy.authorizer.version,
    limits: policy.limits,
    ...(policy.kind === 'file'
      ? {
          identity: documentIdentity(policy.document),
          approval: {
            rules: policy.document.approvalRules,
            // Cedar decides about unknown effects. Version 2 no longer has the setting.
            ...(policy.document.version === 'agentbrowser-policy/v1'
              ? { unknownRisk: policy.document.unknownRisk }
              : {}),
          },
        }
      : {}),
  };
}

/** What loading a policy file needs to know about the keys. */
export const policyFileOptions = (
  env: NodeJS.ProcessEnv,
  keys: ReadonlyMap<string, string> | undefined
): PolicyFileOptions => ({
  apiKeysConfigured: keys !== undefined,
  localProfile: env.AGENTBROWSER_PROFILE?.trim() === 'local',
  ...(keys !== undefined ? { keyTenants: [...new Set(keys.values())] } : {}),
});
