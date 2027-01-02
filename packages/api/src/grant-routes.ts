/** The operator's side of ADR-036: see, decide and revoke. Agents may only look and wait. */
import { setTimeout as sleep } from 'node:timers/promises';
import {
  type Grant,
  GrantError,
  type GrantRequest,
  type GrantService,
  reachesOf,
} from '@agentbrowser/grants';
import {
  type GrantRequestView,
  type GrantView,
  MAX_GRANT_WAIT_MS,
  validateGrantDecision,
} from '@agentbrowser/protocol';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { FLOOR_OPERATOR_REQUIRED } from './floor.js';
import { ServiceError } from './service.js';

export interface GrantCaller {
  readonly tenant: string;
  /** Names the human's key. Absent for an agent. */
  readonly approver?: string;
}

const POLL_MS = 250;
const MAX_WAITING = 256;

const CODES = {
  NOT_FOUND: 'NOT_FOUND',
  ALREADY_DECIDED: 'OPERATION_CONFLICT',
  INVALID: 'INVALID_REQUEST',
  QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',
  NOT_RECORDED: 'INTERNAL',
} as const;

function answer<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof GrantError)
      throw new ServiceError(CODES[error.code], error.message, error.code === 'NOT_RECORDED');
    throw error;
  }
}

const viewRequest = (request: GrantRequest): GrantRequestView => {
  const { id, status, sessionId, action, resource, summary, createdAt, expiresAt } = request;
  return { id, status, sessionId, action, resource, summary, createdAt, expiresAt };
};

const viewGrant = (grant: Grant): GrantView => {
  const { tenant: _tenant, chain: _chain, ...view } = grant;
  return view;
};

const idOf = (request: FastifyRequest): string => (request.params as { id: string }).id;

function waitOf(request: FastifyRequest): number {
  const raw = (request.query as { waitMs?: unknown }).waitMs;
  if (raw === undefined) return 0;
  const wait = typeof raw === 'string' && /^\d{1,6}$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(wait <= MAX_GRANT_WAIT_MS))
    throw new ServiceError('INVALID_REQUEST', `waitMs must be 0 to ${MAX_GRANT_WAIT_MS}`);
  return wait;
}

export function registerGrantRoutes(
  app: FastifyInstance,
  service: GrantService | undefined,
  /** Throws when the request names no tenant. */
  callerOf: (request: FastifyRequest) => GrantCaller,
  /** What a withdrawn approval allowed has to end. */
  onRevoked: () => void
): void {
  const open = { config: { operatorRoute: true, publication: 'lifecycle' as const } };
  let waiting = 0;
  let closing = false;
  app.addHook('preClose', async () => {
    closing = true;
  });

  const grantsFor = (): GrantService => {
    if (!service)
      throw new ServiceError(
        'NOT_FOUND',
        'Human approvals are not set up on this server (AGENTBROWSER_GRANTS_FILE)'
      );
    return service;
  };

  const approverOf = (request: FastifyRequest) => {
    const { tenant, approver } = callerOf(request);
    if (approver === undefined) throw new ServiceError(...FLOOR_OPERATOR_REQUIRED);
    return { tenant, approver };
  };

  app.get('/grant-requests', open, async (request) => {
    const { tenant } = callerOf(request);
    return { requests: grantsFor().listRequests(tenant).map(viewRequest) };
  });

  app.get('/grant-requests/:id', open, async (request, reply) => {
    const { tenant } = callerOf(request);
    const id = idOf(request);
    const until = Date.now() + waitOf(request);
    const read = () => answer(() => grantsFor().getRequest(tenant, id));
    let found = read();
    // Too many are waiting: answer now, and the caller asks again.
    if (waiting >= MAX_WAITING) return viewRequest(found);
    waiting++;
    try {
      while (found.status === 'pending' && !closing && !reply.raw.destroyed) {
        const left = until - Date.now();
        if (left <= 0) break;
        await sleep(Math.min(POLL_MS, left));
        found = read();
      }
    } finally {
      waiting--;
    }
    // An idle connection would hold up the shutdown that ended this wait.
    if (closing) reply.header('connection', 'close');
    return viewRequest(found);
  });

  app.post('/grant-requests/:id/decision', open, async (request) => {
    const { tenant, approver } = approverOf(request);
    const body = validateGrantDecision(request.body);
    if (!body.ok)
      throw new ServiceError('INVALID_REQUEST', body.issues[0]?.message ?? 'Invalid decision');
    const { value } = body;
    const id = idOf(request);
    const grant = answer(() =>
      grantsFor().decide(
        tenant,
        id,
        value.decision === 'deny'
          ? { outcome: 'deny' }
          : {
              outcome: 'approve',
              reach: value.reach ?? usualReach(tenant, id),
              ...(value.expiresInMs !== undefined ? { expiresInMs: value.expiresInMs } : {}),
            },
        approver
      )
    );
    return {
      request: viewRequest(answer(() => grantsFor().getRequest(tenant, id))),
      ...(grant ? { grant: viewGrant(grant) } : {}),
    };
  });

  /** The shortest one that is possible. */
  const usualReach = (tenant: string, id: string) =>
    reachesOf(grantsFor().getRequest(tenant, id).resource)[0];

  app.get('/grants', open, async (request) => ({
    grants: grantsFor().listGrants(approverOf(request).tenant).map(viewGrant),
  }));

  app.delete('/grants/:id', open, async (request) => {
    const { tenant, approver } = approverOf(request);
    const revoked = answer(() => grantsFor().revoke(tenant, idOf(request), approver));
    onRevoked();
    return viewGrant(revoked);
  });
}
