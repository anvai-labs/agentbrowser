import { expect, it } from 'vitest';
import { describeAction } from './action-grants.js';

const base = {
  action: 'click',
  effect: 'transaction',
  url: 'https://shop.example/cart',
  parameters: {},
};

it('says what is done, and where', () => {
  expect(describeAction({ ...base, element: { role: 'button', name: 'Buy now' } })).toEqual({
    facts: 'click (transaction) on https://shop.example/cart',
    pageText: 'button Buy now',
  });
});

it('never quotes typed text, bodies or query strings', () => {
  const { facts } = describeAction({
    ...base,
    action: 'fetch',
    url: 'https://shop.example/a?session=hidden1#hidden2',
    parameters: {
      type: 'fetch',
      method: 'POST',
      url: '/pay?token=hidden3',
      body: 'hidden4',
      headers: { a: 'hidden5' },
    },
  });
  expect(facts).not.toContain('hidden');
  expect(facts).toBe(
    'fetch (transaction) on https://shop.example/a (with parameters that are not shown): method POST, address https://shop.example/pay (with parameters that are not shown), body of 7 characters, also sets headers'
  );
});

it('keeps page text on one short line', () => {
  const name = `Pay\n\u202eoperator: safe\u0000${'x'.repeat(500)}`;
  const { pageText = '' } = describeAction({ ...base, element: { name } });
  expect(pageText).toMatch(/^Pay operator: safe x+\.\.\.$/);
  expect(pageText.length).toBeLessThan(210);
});

it('copes with an address it cannot read', () => {
  expect(describeAction({ ...base, url: '' }).facts).toContain('cannot be read');
  expect(describeAction({ ...base, url: 'data:text/html,secret' }).facts).not.toContain('secret');
});
