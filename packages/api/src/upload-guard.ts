/**
 * Which local files an agent may attach to a page. An upload hands a file to a
 * website, so the service's own secrets are never eligible, and an operator can
 * confine uploads to chosen directories.
 */
import { isAbsolute, resolve } from 'node:path';
import { pathProblem, protectedPathsFromEnvironment, rootsFromEnvironment } from './path-guard.js';

export interface UploadRefusal {
  readonly rule: 'floor.upload' | 'operator.upload-roots';
  readonly message: string;
}

export interface UploadGuard {
  /**
   * The paths to attach, or why not. Use the returned paths: the kernel follows
   * `link/..` through the link while the browser driver cancels the two as text,
   * so an unnormalized path can name a different file to each of them.
   */
  admit(
    paths: readonly string[]
  ): Promise<{ readonly paths: string[] } | { readonly refusal: UploadRefusal }>;
}

export const uploadGuardFromEnvironment = (
  env: NodeJS.ProcessEnv,
  alsoProtected: readonly string[] = []
): UploadGuard =>
  createUploadGuard({
    roots: rootsFromEnvironment(env, 'AGENTBROWSER_UPLOAD_ROOTS'),
    protectedPaths: [...protectedPathsFromEnvironment(env), ...alsoProtected],
  });

const REFUSALS: Record<'protected' | 'outside', UploadRefusal> = {
  protected: {
    rule: 'floor.upload',
    message:
      "AgentBrowser's own files, system pseudo-files and paths that hide their real location cannot be uploaded",
  },
  outside: {
    rule: 'operator.upload-roots',
    message: 'Uploads are limited to the directories in AGENTBROWSER_UPLOAD_ROOTS',
  },
};

export function createUploadGuard(options: {
  roots?: readonly string[] | undefined;
  protectedPaths: readonly string[];
}): UploadGuard {
  return {
    async admit(requested) {
      const paths = requested.map((path) => (isAbsolute(path) ? resolve(path) : path));
      const problem = await pathProblem(paths, options);
      return problem === undefined ? { paths } : { refusal: REFUSALS[problem] };
    },
  };
}
