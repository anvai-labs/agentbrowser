import {
  type AccessSubject,
  GrantError,
  type GrantLimits,
  type GrantService,
  type GrantSummary,
} from '@agentbrowser/grants';

export type Refusal = (
  code: 'APPROVAL_REQUIRED' | 'POLICY_DENIED' | 'QUOTA_EXCEEDED',
  message: string,
  details: Record<string, unknown>
) => Error;

export interface Question {
  readonly summary: GrantSummary;
  readonly limits?: GrantLimits;
  /** What is asked for, as in "the operator must approve ...". */
  readonly what: string;
  /** What the agent does after an approval. */
  readonly again: string;
  readonly refuse: Refusal;
}

/** Opens a question for the operator, or repeats the one that is open, and refuses for now. */
export function askOperator(
  grants: GrantService,
  subject: AccessSubject,
  { summary, limits, what, again, refuse }: Question
): never {
  const { id, status } = openRequest();
  if (status === 'denied')
    throw refuse('POLICY_DENIED', `The operator denied ${what}.`, { requestId: id });
  throw refuse(
    'APPROVAL_REQUIRED',
    // In the text too: a plan reports only the message of the step that stopped it.
    `The operator must approve ${what} (request ${id}). Once they have, ${again}. A controlled session needs a new operation id for that.`,
    { requestId: id }
  );

  function openRequest() {
    try {
      return grants.request(subject, summary, limits);
    } catch (error) {
      if (error instanceof GrantError && error.code === 'QUOTA_EXCEEDED')
        throw refuse('QUOTA_EXCEEDED', error.message, {});
      throw error;
    }
  }
}
