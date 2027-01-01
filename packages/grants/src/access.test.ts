import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { resolveAccess, type Verdict } from './access.js';

const verdict = fc.constantFrom<Verdict>('allow', 'ask', 'deny');
const verdicts = fc.array(verdict, { minLength: 1, maxLength: 6 });
const rank = { deny: 0, ask: 1, allow: 2 };

describe('resolveAccess', () => {
  it('denies when nothing was asked', () => {
    expect(resolveAccess([], () => true)).toBe('deny');
  });

  it('never lets a grant beat a deny, and does not use one up trying', () => {
    fc.assert(
      fc.property(verdicts, verdicts, (before, after) => {
        const takeGrant = vi.fn(() => true);
        expect(resolveAccess([...before, 'deny', ...after], takeGrant)).toBe('deny');
        expect(takeGrant).not.toHaveBeenCalled();
      })
    );
  });

  it('never allows more when a layer is added', () => {
    fc.assert(
      fc.property(verdicts, verdict, fc.boolean(), (layers, extra, granted) => {
        const before = resolveAccess(layers, () => granted);
        const after = resolveAccess([...layers, extra], () => granted);
        expect(rank[after]).toBeLessThanOrEqual(rank[before]);
      })
    );
  });

  it('takes a grant only when a layer asks, and then it decides', () => {
    fc.assert(
      fc.property(verdicts, fc.boolean(), (layers, granted) => {
        fc.pre(!layers.includes('deny'));
        const takeGrant = vi.fn(() => granted);
        const asks = layers.includes('ask');
        expect(resolveAccess(layers, takeGrant)).toBe(!asks || granted ? 'allow' : 'ask');
        expect(takeGrant).toHaveBeenCalledTimes(asks ? 1 : 0);
      })
    );
  });

  it('denies when a layer answers something unknown, or nothing', () => {
    for (const layers of [['ask', 'DENY' as Verdict], new Array<Verdict>(2)])
      expect(resolveAccess(layers, () => true)).toBe('deny');
  });
});
