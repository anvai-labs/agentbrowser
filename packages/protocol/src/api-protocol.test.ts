import { expect, it } from 'vitest';
import { protocolMismatch } from './api-protocol.js';

it('names the side to update, and accepts a side that does not say', () => {
  expect(protocolMismatch({ client: 1, service: '2' })).toMatch('Update the client to');
  expect(protocolMismatch({ client: '2', service: 1 })).toMatch('Update the service to');
  for (const other of [
    undefined,
    null,
    '1',
    1,
    'x',
    '1.5',
    '',
    ' ',
    '0',
    '-1',
    '0x2',
    '1e1',
    '2, 2',
  ])
    expect(protocolMismatch({ client: other, service: 1 })).toBeUndefined();
});
