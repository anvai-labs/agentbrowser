import { type Static, Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { snapshotJsonData, type Validated } from './validators.js';

/** ADR-036: a question for the human operator, and the answer that lasts. */
const Text = Type.String({ minLength: 1, maxLength: 1024 });
const Time = Type.Number({ description: 'Milliseconds since 1970.' });
const Reach = Type.Union([Type.Literal('once'), Type.Literal('session'), Type.Literal('always')]);

const asked = {
  sessionId: Text,
  action: Type.String({
    description:
      "What is asked for: 'act' is one page action, 'connect' opens an address, and the others name one kind of use on a site.",
  }),
  resource: Type.Union([
    Type.Object(
      { kind: Type.Literal('destination'), host: Text, port: Type.Integer() },
      { additionalProperties: false }
    ),
    Type.Object({ kind: Type.Literal('site'), site: Text }, { additionalProperties: false }),
    Type.Object(
      { kind: Type.Literal('action'), fingerprint: Text },
      { additionalProperties: false }
    ),
  ]),
  summary: Type.Object(
    {
      facts: Type.String({ description: 'Established by AgentBrowser.' }),
      pageText: Type.Optional(
        Type.String({ description: 'Written by the page. Untrusted: it may lie.' })
      ),
    },
    { additionalProperties: false }
  ),
};

export const GrantRequestViewSchema = Type.Object(
  {
    id: Text,
    status: Type.Union(
      [
        Type.Literal('pending'),
        Type.Literal('approved'),
        Type.Literal('denied'),
        Type.Literal('ended'),
      ],
      { description: 'ended: it was approved, and the approval was used, taken back or expired.' }
    ),
    ...asked,
    createdAt: Time,
    expiresAt: Time,
  },
  { additionalProperties: false }
);

export const GrantViewSchema = Type.Object(
  {
    id: Text,
    reach: Reach,
    usesLeft: Type.Optional(
      Type.Integer({ minimum: 1, description: 'Absent when uses are not counted.' })
    ),
    ...asked,
    decidedBy: Text,
    createdAt: Time,
    expiresAt: Type.Optional(Time),
  },
  { additionalProperties: false }
);

export const GrantRequestListSchema = Type.Object(
  { requests: Type.Array(GrantRequestViewSchema) },
  { additionalProperties: false }
);
export const GrantListSchema = Type.Object(
  { grants: Type.Array(GrantViewSchema) },
  { additionalProperties: false }
);

export const GrantDecisionSchema = Type.Union([
  Type.Object({ decision: Type.Literal('deny') }, { additionalProperties: false }),
  Type.Object(
    {
      decision: Type.Literal('approve'),
      reach: Type.Optional(Reach),
      expiresInMs: Type.Optional(Type.Integer({ minimum: 1 })),
    },
    { additionalProperties: false }
  ),
]);

export type GrantRequestView = Static<typeof GrantRequestViewSchema>;
export type GrantView = Static<typeof GrantViewSchema>;
export type GrantDecisionBody = Static<typeof GrantDecisionSchema>;

/** The longest one request may wait for a decision. */
export const MAX_GRANT_WAIT_MS = 30_000;

export function validateGrantDecision(input: unknown): Validated<GrantDecisionBody> {
  try {
    const body = snapshotJsonData(input, { maxDepth: 2, maxNodes: 8, maxBytes: 1024 });
    if (Value.Check(GrantDecisionSchema, body)) return { ok: true, value: body };
  } catch {
    /* Static diagnostics keep the input out of errors. */
  }
  return {
    ok: false,
    issues: [
      {
        path: '/decision',
        message: "Send { decision: 'approve', reach?, expiresInMs? } or { decision: 'deny' }",
      },
    ],
  };
}
