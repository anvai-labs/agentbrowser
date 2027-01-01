import { beforeEach, describe, expect, it } from 'vitest';
import { type AccessSubject, GrantService, type GrantServiceOptions } from './grant-service.js';

const says = { facts: 'click on https://shop.example' };

let now = 0;
let ids = 0;
const create = (options: Partial<GrantServiceOptions> = {}) =>
  new GrantService({ now: () => now, newId: () => `id-${++ids}`, ...options });
const code = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return (error as { code: string }).code;
  }
  return 'no error';
};

const site: AccessSubject = {
  tenant: 'one',
  sessionId: 's1',
  action: 'connect',
  resource: { kind: 'destination', host: 'localhost', port: 3000 },
  chain: 'p1',
};
const click: AccessSubject = {
  ...site,
  action: 'act',
  resource: { kind: 'action', fingerprint: 'abc' },
};
const approve = (
  service: GrantService,
  subject: AccessSubject,
  reach: 'once' | 'session' | 'always',
  expiresInMs?: number
) =>
  service.decide(
    subject.tenant,
    service.request(subject, says).id,
    { outcome: 'approve', reach, ...(expiresInMs !== undefined ? { expiresInMs } : {}) },
    'vera'
  );

beforeEach(() => {
  now = 1000;
  ids = 0;
});

describe('GrantService requests', () => {
  it('gives no access until a human approves', () => {
    const service = create();
    expect(service.request(site, says)).toMatchObject({ status: 'pending' });
    expect(service.take(site)).toBeUndefined();
  });

  it('answers the same question with the same request, and a denial stays denied', () => {
    const service = create();
    const first = service.request(site, says);
    expect(service.request({ ...site }, says)).toBe(first);
    service.decide('one', first.id, { outcome: 'deny' }, 'vera');
    expect(service.request(site, says)).toMatchObject({ id: first.id, status: 'denied' });
    expect(service.take(site)).toBeUndefined();
  });

  it('asks anew for another port, session or policy', () => {
    const service = create();
    const first = service.request(site, says).id;
    for (const other of [
      { ...site, sessionId: 's2' },
      { ...site, chain: 'p2' },
      { ...site, resource: { kind: 'destination', host: 'localhost', port: 5432 } as const },
    ])
      expect(service.request(other, says).id).not.toBe(first);
  });

  it('is decided once', () => {
    const service = create();
    const { id } = service.request(click, says);
    service.decide('one', id, { outcome: 'approve', reach: 'once' }, 'vera');
    expect(code(() => service.decide('one', id, { outcome: 'deny' }, 'vera'))).toBe(
      'ALREADY_DECIDED'
    );
  });

  it('hides another tenant completely', () => {
    const service = create();
    const { id } = service.request(site, says);
    const grant = approve(service, click, 'once');
    expect(service.listRequests('two')).toEqual([]);
    expect(service.listGrants('two')).toEqual([]);
    expect(code(() => service.getRequest('two', id))).toBe('NOT_FOUND');
    expect(code(() => service.decide('two', id, { outcome: 'deny' }, 'eve'))).toBe('NOT_FOUND');
    expect(code(() => service.revoke('two', grant?.id ?? '', 'vera'))).toBe('NOT_FOUND');
    expect(service.take({ ...click, tenant: 'two' })).toBeUndefined();
  });

  it('expires, and cannot be approved afterwards', () => {
    const service = create({ requestTtlMs: 100 });
    const { id } = service.request(site, says);
    now += 100;
    expect(code(() => service.decide('one', id, { outcome: 'approve', reach: 'once' }, 'v'))).toBe(
      'NOT_FOUND'
    );
    expect(service.request(site, says).id).not.toBe(id);
  });

  it('keeps an answer for a full period after the decision', () => {
    const service = create({ requestTtlMs: 100 });
    const denied = service.request(site, says).id;
    const approved = service.request(click, says).id;
    now += 99;
    service.decide('one', denied, { outcome: 'deny' }, 'vera');
    service.decide('one', approved, { outcome: 'approve', reach: 'once' }, 'vera');
    now += 99;
    expect(service.request(site, says)).toMatchObject({ id: denied, status: 'denied' });
    expect(service.getRequest('one', approved).status).toBe('approved');
    now += 1;
    expect(service.request(site, says).status).toBe('pending');
  });

  it('does not let one tenant use up the room of another', () => {
    const service = create({ maxRequestsPerTenant: 2 });
    const other = { ...site, tenant: 'two', sessionId: 't1' };
    const answered = service.request(other, says).id;
    approve(service, other, 'session');
    for (const sessionId of ['s1', 's2']) service.request({ ...site, sessionId }, says);
    expect(code(() => service.request({ ...site, sessionId: 's3' }, says))).toBe('QUOTA_EXCEEDED');
    expect(service.getRequest('two', answered).status).toBe('approved');
    expect(service.request({ ...other, sessionId: 't2' }, says).status).toBe('pending');
  });

  it('limits one session without blocking another', () => {
    const service = create({ maxOpenPerSession: 2 });
    const at = (sessionId: string, port: number): AccessSubject => ({
      ...site,
      sessionId,
      resource: { kind: 'destination', host: 'localhost', port },
    });
    service.request(at('s1', 1), says);
    const denied = service.request(at('s1', 2), says);
    service.decide('one', denied.id, { outcome: 'deny' }, 'vera');
    expect(code(() => service.request(at('s1', 3), says))).toBe('QUOTA_EXCEEDED');
    expect(service.request(at('s2', 3), says).status).toBe('pending');
  });

  it('makes room by forgetting answered requests, never open ones', () => {
    const service = create({ maxRequests: 2 });
    const open = service.request(site, says);
    approve(service, click, 'once');
    service.request({ ...site, sessionId: 's2' }, says);
    expect(service.getRequest('one', open.id)).toBe(open);
    expect(code(() => service.request({ ...site, sessionId: 's3' }, says))).toBe('QUOTA_EXCEEDED');
    expect(service.take(click)).toBeDefined();
  });
});

describe('GrantService grants', () => {
  it('gives a one-time grant exactly once', () => {
    const service = create();
    approve(service, click, 'once');
    expect(service.take(click)).toMatchObject({ reach: 'once', decidedBy: 'vera' });
    expect(service.take(click)).toBeUndefined();
    expect(service.request(click, says).status).toBe('pending');
    expect(code(() => approve(service, site, 'once'))).toBe('INVALID');
  });

  it('stops calling a request approved once its grant has ended', () => {
    const service = create();
    const ends: Record<string, (grantId: string) => unknown> = {
      used: () => service.take(click),
      revoked: (grantId) => service.revoke('one', grantId, 'vera'),
      expired: () => {
        now += 50;
      },
    };
    for (const [how, end] of Object.entries(ends)) {
      const { id } = service.request(click, says);
      const grant = service.decide(
        'one',
        id,
        { outcome: 'approve', reach: 'once', expiresInMs: 50 },
        'vera'
      );
      expect(service.getRequest('one', id).status).toBe('approved');
      end(grant?.id ?? '');
      expect(service.getRequest('one', id).status, how).toBe('ended');
      expect(code(() => service.decide('one', id, { outcome: 'deny' }, 'vera'))).toBe(
        'ALREADY_DECIDED'
      );
    }
    approve(service, site, 'session');
    service.take(site);
    expect(service.listRequests('one').at(-1)?.status).toBe('approved');
  });

  it('keeps a session grant to its session, host and port', () => {
    const service = create();
    approve(service, site, 'session');
    expect(service.take(site)).toBeDefined();
    expect(service.take(site)).toBeDefined();
    expect(service.take({ ...site, sessionId: 's2' })).toBeUndefined();
    expect(service.take({ ...site, action: 'other' })).toBeUndefined();
    for (const [host, port] of [
      ['localhost', 5432],
      ['other', 3000],
    ] as const)
      expect(
        service.take({ ...site, resource: { kind: 'destination', host, port } })
      ).toBeUndefined();
  });

  it('applies an always grant to later sessions of that tenant', () => {
    const service = create();
    approve(service, site, 'always');
    service.closeSession('s1');
    now += 10 * 24 * 60 * 60 * 1000;
    expect(service.take({ ...site, sessionId: 's2', chain: 'p9' })).toBeDefined();
  });

  it('voids an action grant when the policy changes, but not a destination grant', () => {
    const service = create();
    approve(service, click, 'once');
    approve(service, site, 'session');
    expect(service.take({ ...click, chain: 'p2' })).toBeUndefined();
    expect(service.take({ ...site, chain: 'p2' })).toBeDefined();
  });

  it('ends on revocation, expiry and session close', () => {
    const service = create();
    const revoked = approve(service, site, 'session');
    service.revoke('one', revoked?.id ?? '', 'vera');
    expect(service.take(site)).toBeUndefined();
    approve(service, site, 'session', 50);
    now += 50;
    expect(service.take(site)).toBeUndefined();
    approve(service, site, 'session');
    service.closeSession('s1');
    expect(service.take(site)).toBeUndefined();
    expect(service.listRequests('one')).toEqual([]);
  });

  it('ends what was asked and answered under another sign-in, and keeps addresses and denials', () => {
    const service = create();
    approve(service, site, 'session');
    const used = approve(service, click, 'once');
    const open = service.request(
      { ...click, resource: { kind: 'action', fingerprint: 'f2' } },
      says
    );
    const denied = service.request(
      { ...click, resource: { kind: 'action', fingerprint: 'f3' } },
      says
    );
    service.decide('one', denied.id, { outcome: 'deny' }, 'vera');
    const other = approve(service, { ...click, sessionId: 's2' }, 'once');

    expect(service.signInChanged('s1')).toBe(2);
    expect(service.listGrants('one').map(({ id }) => id)).not.toContain(used?.id);
    expect(service.listGrants('one').map(({ id }) => id)).toContain(other?.id);
    expect(service.find(site)).toBeDefined();
    expect(code(() => service.getRequest('one', open.id))).toBe('NOT_FOUND');
    expect(service.getRequest('one', denied.id).status).toBe('denied');
    expect(service.signInChanged('s1')).toBe(0);
  });

  it('counts uses, and gives no more than was asked for', () => {
    const service = create({ maxGrantTtlMs: 1000 });
    const subject = { ...site, resource: { kind: 'site', site: 'https://a.example' } } as const;
    const limits = { uses: 2, lifetimeMs: 500 };
    for (const wrong of [{ uses: 0 }, { uses: 1.5 }, { lifetimeMs: 1001 }])
      expect(code(() => service.request(subject, says, { ...limits, ...wrong }))).toBe('INVALID');
    expect(code(() => service.request(click, says, limits))).toBe('INVALID');

    const { id } = service.request(subject, says, limits);
    const decide = (more = {}) =>
      service.decide('one', id, { outcome: 'approve', reach: 'session', ...more }, 'vera');
    expect(code(() => decide({ expiresInMs: 501 }))).toBe('INVALID');
    expect(decide()).toMatchObject({ usesLeft: 2, expiresAt: now + 500 });
    expect(service.take(subject)).toMatchObject({ usesLeft: 2 });
    expect(service.find(subject)).toMatchObject({ usesLeft: 1 });
    expect(service.getRequest('one', id).status).toBe('approved');
    expect(service.take(subject)).toMatchObject({ usesLeft: 1 });
    expect(service.take(subject)).toBeUndefined();
    expect(service.getRequest('one', id).status).toBe('ended');
  });

  it('refuses decisions that it could not keep', () => {
    const service = create({ maxGrantTtlMs: 1000 });
    for (const reach of ['session', 'always'] as const)
      expect(code(() => approve(service, click, reach))).toBe('INVALID');
    for (const lifetime of [0, -1, 1.5, Number.NaN, 1001])
      expect(code(() => approve(service, site, 'session', lifetime))).toBe('INVALID');
    expect(code(() => approve(service, site, 'forever' as 'always'))).toBe('INVALID');
    expect(service.listGrants('one')).toEqual([]);
    // A refused decision leaves the request open.
    expect(service.request(site, says).status).toBe('pending');
  });

  it.each([
    { kind: 'destination', host: 'LOCALHOST', port: 80 },
    { kind: 'destination', host: 'localhost.', port: 80 },
    { kind: 'destination', host: '', port: 80 },
    { kind: 'destination', host: 'localhost', port: 0 },
    { kind: 'action', fingerprint: '' },
  ] as const)('refuses a resource it could confuse: %j', (resource) => {
    expect(code(() => create().request({ ...site, resource }, says))).toBe('INVALID');
  });

  it('is not changed by a caller that edits its input or a result', () => {
    const service = create();
    const resource = { kind: 'destination' as const, host: 'localhost', port: 3000 };
    const request = service.request({ ...site, resource }, says);
    resource.port = 22;
    expect(request.resource).toMatchObject({ port: 3000 });
    expect(Object.isFrozen(request) && Object.isFrozen(request.resource)).toBe(true);
  });
});
