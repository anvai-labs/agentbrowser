import { expect, it } from 'vitest';
import { descendants, footprintMegabytes, memoryReport } from './memory.js';

it('finds all processes below one, whatever order they are listed in', () => {
  const listing = '   30  20\n   20  10\n   10  1\n   99  1\n   21  10\n';
  expect(descendants(listing, 10).sort()).toEqual([20, 21, 30]);
  expect(descendants(listing, 99)).toEqual([]);
});

it('adds up footprints in different units', () => {
  const report = 'a [1]: 64-bit Footprint: 512 KB (16384 bytes per page)\nb Footprint: 1.5 MB\n';
  expect(footprintMegabytes(report)).toBe(2);
});

it('reports open sessions and what remains after closing them', () => {
  const samples = [
    { sessions: 10, megabytes: 211.4 },
    { sessions: 0, megabytes: 200 },
  ];
  expect(memoryReport('obscura', samples)).toContain('10 open: 211 MB   all closed: 200 MB');
});
