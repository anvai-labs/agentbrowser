import { describe, expect, it } from 'vitest';
import { encodeGrantRecord, GRANT_RECORDS_HEADER, replayGrants } from './grant-records.js';
import {
  type AccessSubject,
  type GrantError,
  type GrantRecord,
  GrantService,
} from './grant-service.js';

const says = { facts: 'click on https://shop.example' };

const site = (port: number, tenant = 'one'): AccessSubject => ({
  tenant,
  sessionId: 's1',
  action: 'connect',
  resource: { kind: 'destination', host: 'localhost', port },
  chain: 'p1',
});

function run() {
  let ids = 0;
  let now = 1000;
  let failing = false;
  let text = GRANT_RECORDS_HEADER;
  const journal = {
    append(record: GrantRecord) {
      if (failing) throw new Error('disk full');
      text += encodeGrantRecord(record);
    },
  };
  const start = () =>
    new GrantService({
      now: () => now,
      newId: () => `id-${++ids}`,
      journal,
      restored: replayGrants(text),
    });
  return {
    start,
    fail: (value: boolean) => {
      failing = value;
    },
    advance: (ms: number) => {
      now += ms;
    },
    text: () => text,
  };
}
const approve = (
  service: GrantService,
  subject: AccessSubject,
  reach: 'once' | 'session' | 'always',
  expiresInMs?: number
) =>
  service.decide(
    subject.tenant,
    service.request(subject, says).id,
    { outcome: 'approve', reach, ...(expiresInMs ? { expiresInMs } : {}) },
    'vera'
  );
const errorOf = (action: () => unknown): GrantError | undefined => {
  try {
    action();
  } catch (error) {
    return error as GrantError;
  }
  return undefined;
};

describe('grants across a restart', () => {
  it('keeps always grants, and nothing else', () => {
    const world = run();
    const before = world.start();
    approve(before, site(1), 'always');
    approve(before, site(2), 'session');
    approve(before, site(3), 'session', 50);
    before.decide('one', before.request(site(4), says).id, { outcome: 'deny' }, 'vera');
    const counted = { ...site(5), resource: { kind: 'site', site: 'https://a.example' } } as const;
    before.request(counted, says, { uses: 2, lifetimeMs: 50 });
    approve(before, counted, 'session');
    const after = world.start();
    expect(after.listGrants('one')).toHaveLength(1);
    expect(after.take(counted)).toBeUndefined();
    expect(after.take({ ...site(1), sessionId: 's9' })).toMatchObject({ decidedBy: 'vera' });
    for (const port of [2, 3, 4]) expect(after.take(site(port))).toBeUndefined();
    expect(after.take(site(1, 'two'))).toBeUndefined();
    // All decisions are on record, with who made them.
    expect(world.text().match(/"decidedBy":"vera"/g)).toHaveLength(5);
  });

  it('does not bring back a revoked or expired grant', () => {
    const world = run();
    const before = world.start();
    const revoked = approve(before, site(1), 'always');
    approve(before, site(2), 'always', 50);
    before.revoke('one', revoked?.id ?? '', 'vera');
    expect(world.start().listGrants('one')).toHaveLength(1);
    world.advance(50);
    expect(world.start().listGrants('one')).toEqual([]);
  });
});

describe('a record that cannot be written', () => {
  it('leaves the question open and gives nothing', () => {
    const world = run();
    const service = world.start();
    world.fail(true);
    expect(errorOf(() => approve(service, site(1), 'always'))?.code).toBe('NOT_RECORDED');
    const { id } = service.request(site(1), says);
    expect(errorOf(() => service.decide('one', id, { outcome: 'deny' }, 'vera'))?.code).toBe(
      'NOT_RECORDED'
    );
    expect(service.take(site(1))).toBeUndefined();
    expect(service.getRequest('one', id).status).toBe('pending');
    world.fail(false);
    expect(approve(service, site(1), 'always')).toBeDefined();
  });

  it('still ends a revoked grant, and revoking again saves it', () => {
    const world = run();
    const service = world.start();
    const id = approve(service, site(1), 'always')?.id ?? '';
    world.fail(true);
    expect(errorOf(() => service.revoke('one', id, 'vera'))?.code).toBe('NOT_RECORDED');
    expect(service.take(site(1))).toBeUndefined();
    expect(errorOf(() => service.revoke('two', id, 'eve'))?.code).toBe('NOT_FOUND');
    world.fail(false);
    service.revoke('one', id, 'vera');
    expect(world.start().listGrants('one')).toEqual([]);
    expect(errorOf(() => service.revoke('one', id, 'vera'))?.code).toBe('NOT_FOUND');
  });
});

describe('replayGrants', () => {
  const world = run();
  const service = world.start();
  const grant = approve(service, site(1), 'always');
  service.revoke('one', grant?.id ?? '', 'vera');
  const good = world.text();
  const [header, approved, revoked] = good.split('\n') as [string, string, string];
  const lines = (...rest: string[]) => `${[header, ...rest].join('\n')}\n`;

  it('accepts a new file', () => {
    expect(replayGrants(GRANT_RECORDS_HEADER)).toEqual([]);
  });

  it.each([
    ['nothing', ''],
    ['no header', `${approved}\n`],
    ['a newer format', good.replace('"version":1', '"version":2')],
    ['a cut last line', good.slice(0, -1)],
    ['a blank line', lines(approved, '', revoked)],
    ['a damaged line', lines(approved.slice(0, 40), revoked)],
    ['a value that is not an object', lines('null')],
    ['an unknown record', lines('{"type":"widened","decidedBy":"v","at":1}')],
    ['a grant given twice', lines(approved, approved)],
    ['a revocation of nothing', lines(revoked)],
    ["another tenant's revocation", lines(approved, revoked.replace('"one"', '"two"'))],
    [
      'a lasting grant for one action',
      lines(
        approved.replace(/"resource":\{[^}]*\}/, '"resource":{"kind":"action","fingerprint":"a"}')
      ),
    ],
    ['an unknown resource', lines(approved.replace('"destination"', '"anything"'))],
    ['an unusable port', lines(approved.replace('"port":1', '"port":"*"'))],
    ['a grant by nobody', lines(approved.replace('"vera"', '""'))],
    [
      'an expiry under a damaged name',
      lines(approved.replace('"createdAt"', '"expiresAu":5,"createdAt"')),
    ],
    ['a field given twice', lines(approved.replace('"port":1', '"port":1,"port":22'))],
    ['only a blank line', lines('')],
    [
      'a revocation that names nothing',
      lines(approved, '{"type":"revoked","decidedBy":"v","at":1}'),
    ],
    ['a broken expiry', lines(approved.replace('"createdAt"', '"expiresAt":"never","createdAt"'))],
  ])('refuses %s', (_name, text) => {
    expect(text).not.toBe(good);
    expect(errorOf(() => replayGrants(text))?.code).toBe('INVALID');
  });

  it('names the line, not its content', () => {
    const error = errorOf(() => replayGrants(lines(approved, '{"secret')));
    expect(error?.message).toContain('Line 3');
    expect(error?.message).not.toContain('secret');
  });
});
