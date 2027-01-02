import { type ApiErrorDetail, ErrorCode } from './errors.js';
import { isScopeDenialCode } from './navigation-failure.js';
import { CONTROL_OPERATION_ID } from './operation-id.js';
import { refusalFacts } from './refusal.js';

const codes = new Set<string>(Object.values(ErrorCode));

/**
 * Transfer stages a download transport reports. The protocol owns this list
 * (ADR-015: one source of truth); `download-transport` consumes it so the
 * stages the server emits can never drift from the stages this projection
 * keeps.
 */
export const DOWNLOAD_TRANSFER_STAGES = Object.freeze([
  'admission',
  'connect',
  'tls',
  'headers',
  'response',
  'redirect',
  'body',
] as const);
export type DownloadTransferStage = (typeof DOWNLOAD_TRANSFER_STAGES)[number];
const stages = new Set<string>(DOWNLOAD_TRANSFER_STAGES);

/** The bounded reason a transport-stage failure carries; owned here for the same reason. */
export const DOWNLOAD_TRANSFER_FAILURE_REASON = 'transferFailed' as const;

/** Why a download was refused. Fixed text: nothing from the file or the scanner is in it. */
export const DOWNLOAD_REFUSALS = Object.freeze({
  'download.infected': 'The scanner found a threat in this file, so it was discarded.',
  'download.unscannable': 'The scanner could not fully check this file, so it was discarded.',
  'download.scanner-unavailable':
    'The download scanner did not answer in time, so the file was discarded. Ask the operator to check it, then start the download again.',
  'download.scanner-busy':
    'Too many downloads are being checked. Wait for one to finish, then try again.',
  'download.needs-folder':
    'This file is too large to keep as an artifact. Repeat the request with saveTo, a folder inside AGENTBROWSER_DOWNLOAD_ROOTS, which the operator sets.',
  'operator.download-roots':
    'Files can only be saved into existing folders inside AGENTBROWSER_DOWNLOAD_ROOTS, which the operator sets. Nothing was downloaded. Leave out saveTo to keep the file as an artifact.',
} as const);
export type DownloadRefusalRule = keyof typeof DOWNLOAD_REFUSALS;
const isRefusalRule = (rule: unknown): rule is DownloadRefusalRule =>
  typeof rule === 'string' && Object.hasOwn(DOWNLOAD_REFUSALS, rule);

/** Download client errors never echo URLs, filenames, adapter prose or arbitrary details. */
export function downloadFailureDetail(error: unknown): ApiErrorDetail {
  const candidate =
    error && typeof error === 'object'
      ? (error as { code?: unknown; details?: unknown })
      : undefined;
  const code = candidate?.code;
  const rawDetails = candidate?.details;
  const source =
    rawDetails && typeof rawDetails === 'object'
      ? (rawDetails as Record<string, unknown>)
      : undefined;
  const scope = source?.scope;
  const stage = source?.stage;
  const reason = source?.reason;
  const operationId = source?.operationId;
  const rawRule = source?.rule;
  const rule = isRefusalRule(rawRule) ? rawRule : undefined;
  const details = {
    ...(isScopeDenialCode(scope) ? { scope } : {}),
    ...(typeof stage === 'string' && stages.has(stage) ? { stage } : {}),
    ...(rule !== undefined ? { rule } : refusalFacts(rawDetails)),
    ...(reason === DOWNLOAD_TRANSFER_FAILURE_REASON ? { reason } : {}),
    ...(typeof operationId === 'string' && CONTROL_OPERATION_ID.test(operationId)
      ? { operationId }
      : {}),
  };
  return {
    code: typeof code === 'string' && codes.has(code) ? (code as ErrorCode) : ErrorCode.INTERNAL,
    message:
      rule !== undefined
        ? DOWNLOAD_REFUSALS[rule]
        : `Download failed${isScopeDenialCode(scope) ? ` (${scope})` : ''}`,
    retryable: rule === 'download.scanner-busy',
    ...(Object.keys(details).length > 0 ? { details } : {}),
  };
}
