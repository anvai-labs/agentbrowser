import {
  copySubject,
  copySummary,
  type Grant,
  GrantError,
  type GrantRecord,
  reachesOf,
} from './grant-service.js';

/**
 * Decisions as text: one JSON value per line, after a line that names the format.
 * Replay is strict: an authorization record that is only partly readable might have lost
 * a revocation, so the whole of it is refused (ADR-036 section 5). It cannot notice whole
 * lines that were removed, or one valid value changed to another.
 */
export const GRANT_RECORDS_HEADER = '{"type":"agentbrowser-grants","version":1}\n';

const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';

function requireAll(...checks: boolean[]): void {
  if (!checks.every(Boolean)) throw new GrantError('INVALID', 'A field is missing or wrong');
}

function checkedGrant(input: Grant): Grant {
  const { id, reach, usesLeft, decidedBy, createdAt, expiresAt } = input;
  requireAll(
    isText(id),
    isText(decidedBy),
    Number.isFinite(createdAt),
    usesLeft === undefined ||
      (reach === 'session' && Number.isSafeInteger(usesLeft) && usesLeft > 0),
    expiresAt === undefined ? reach === 'always' : Number.isFinite(expiresAt)
  );
  const subject = copySubject(input);
  requireAll(reachesOf(subject.resource).includes(reach));
  return Object.freeze({
    ...subject,
    summary: copySummary(input.summary),
    id,
    reach,
    ...(usesLeft !== undefined ? { usesLeft } : {}),
    decidedBy,
    createdAt,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  });
}

/** The same record from checked fields only, always in the same order. */
function checkedRecord(record: GrantRecord): GrantRecord {
  if (record.type === 'approved') {
    const { type, requestId } = record;
    requireAll(isText(requestId));
    return { type, requestId, grant: checkedGrant(record.grant) };
  }
  const { decidedBy, at } = record;
  requireAll(isText(decidedBy), Number.isFinite(at));
  if (record.type === 'denied') {
    const { type, requestId } = record;
    requireAll(isText(requestId));
    const subject = copySubject(record.subject);
    return { type, requestId, subject, summary: copySummary(record.summary), decidedBy, at };
  }
  const { type, grantId, tenant } = record;
  requireAll(type === 'revoked', isText(grantId), isText(tenant));
  return { type, grantId, tenant, decidedBy, at };
}

export const encodeGrantRecord = (record: GrantRecord): string =>
  `${JSON.stringify(checkedRecord(record))}\n`;

function decodeGrantRecord(line: string): GrantRecord {
  const record = checkedRecord(JSON.parse(line) as GrantRecord);
  // Anything unknown, repeated or renamed is damage, even where the rest still reads well.
  requireAll(encodeGrantRecord(record) === `${line}\n`);
  return record;
}

/** The `always` grants still in force. Any other reach ended with the process that gave it. */
export function replayGrants(text: string): Grant[] {
  if (text === GRANT_RECORDS_HEADER) return [];
  if (!text.startsWith(GRANT_RECORDS_HEADER) || !text.endsWith('\n'))
    throw new GrantError('INVALID', 'This is not a complete record of grants in a known format');
  const tenants = new Map<string, string>();
  const standing = new Map<string, Grant>();
  const apply = (record: GrantRecord): void => {
    if (record.type === 'approved') {
      const { grant } = record;
      requireAll(!tenants.has(grant.id));
      tenants.set(grant.id, grant.tenant);
      if (grant.reach === 'always') standing.set(grant.id, grant);
    } else if (record.type === 'revoked') {
      requireAll(tenants.get(record.grantId) === record.tenant);
      standing.delete(record.grantId);
    }
  };
  const lines = text.slice(GRANT_RECORDS_HEADER.length, -1).split('\n');
  lines.forEach((line, index) => {
    try {
      apply(decodeGrantRecord(line));
    } catch (cause) {
      // Line 1 is the header. The content stays out of the message.
      throw new GrantError('INVALID', `Line ${index + 2} is not a valid grant record`, { cause });
    }
  });
  return [...standing.values()];
}
