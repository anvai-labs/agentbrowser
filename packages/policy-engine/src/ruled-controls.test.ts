import { expect, it } from 'vitest';
import { CedarAuthorizer } from './cedar-authorizer.js';

const authorizerFor = (when: string) =>
  new CedarAuthorizer({
    document: {
      version: 'agentbrowser-policy/v1',
      unknownRisk: 'allow',
      approvalRules: [],
      policies: [
        {
          key: 'one',
          ruleId: 'one',
          cedar: `@rule("one") forbid(principal, action == AgentBrowser::Action::"act", resource) when { ${when} };`,
        },
      ],
    },
  });
const controls = (when: string) => authorizerFor(when).ruledControls;
const names = (when: string) => new Set(controls(when).map(({ name }) => name));

it('lists the controls that a policy singles out', () => {
  expect(controls('context.effect == "transaction"')).toEqual([]);
  expect(names('context has name && context.name == "Pay"')).toContain('Pay');
  expect(names('context has name && "Pay" == context.name')).toContain('Pay');
  expect(names('context has name && context.name like "Pay*now"')).toContain('Pay\u0000now');
  expect(names('context has name && ["A", "B"].contains(context.name)')).toEqual(
    new Set(['\u0000any other', 'A', 'B'])
  );
  expect(
    controls(
      'context has name && context has role && context.name == "A" && context.role == "link"'
    )
  ).toContainEqual({ name: 'A', role: 'link' });
});

it.each([
  'context.name like "Pay*" && context.name like "*now"',
  'context.name like "Pay*" && context.name != "Pay"',
  'context.name like "Pay*" && !(["Pay", "Pay later"].contains(context.name))',
  'context.name like "*Pay*" && !(context.name like "Pay*")',
])('finds a name for which this holds: %s', (when) => {
  const authorizer = authorizerFor(`context has name && ${when}`);
  const denied = authorizer.ruledControls.filter(
    (control) =>
      !authorizer.decide({
        action: 'act',
        context: { effect: 'unknown', action: 'click', ...control },
      }).allowed
  );
  expect(denied).not.toEqual([]);
});
