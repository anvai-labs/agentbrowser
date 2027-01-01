/**
 * Memory an engine's browser processes use with several sessions open at once,
 * on one shared browser, as the service runs it. Memory shared between
 * processes is counted once (footprint on macOS, Pss on Linux); other
 * platforms have no comparable number and are refused.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { BrowserEngine } from '@agentbrowser/engine';

export interface MemorySample {
  readonly sessions: number;
  readonly megabytes: number;
}

/** Every process below `root`, from `ps -Ao pid=,ppid=` output. */
export function descendants(listing: string, root: number): number[] {
  const rows = listing
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number));
  const found = new Set([root]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [pid = 0, parent = 0] of rows)
      if (found.has(parent) && !found.has(pid)) {
        found.add(pid);
        grew = true;
      }
  }
  found.delete(root);
  return [...found];
}

/** Sum of the per-process `Footprint:` lines of macOS `footprint`. */
export function footprintMegabytes(report: string): number {
  const perUnit = { KB: 1 / 1024, MB: 1, GB: 1024 };
  let total = 0;
  for (const [, amount, unit] of report.matchAll(/Footprint: ([\d.]+) (KB|MB|GB)/g))
    total += Number(amount) * perUnit[unit as keyof typeof perUnit];
  return total;
}

function browserMegabytes(): number {
  const listing = execFileSync('ps', ['-Ao', 'pid=,ppid=']).toString();
  const pids = descendants(listing, process.pid);
  if (process.platform === 'darwin')
    return footprintMegabytes(
      // One pid is the `ps` above, which has ended: footprint notes that and goes on.
      execFileSync(
        '/usr/bin/footprint',
        pids.flatMap((pid) => ['-p', String(pid)]),
        {
          stdio: ['ignore', 'pipe', 'ignore'],
        }
      ).toString()
    );
  if (process.platform === 'linux')
    return pids.reduce((sum, pid) => sum + proportionalMegabytes(pid), 0);
  throw new Error('The memory benchmark runs on macOS and Linux only');
}

function proportionalMegabytes(pid: number): number {
  try {
    const rollup = readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
    return Number(/^Pss:\s+(\d+) kB$/m.exec(rollup)?.[1] ?? 0) / 1024;
  } catch {
    return 0; // Ended since it was listed, like the ps that listed it.
  }
}

const PAGE = `data:text/html,${encodeURIComponent(
  '<div><a href="/x">link</a><p>Some text in a paragraph</p><input></div>'.repeat(3000)
)}`;

/** Samples after each of `counts` sessions, then once more with all of them closed. */
export async function sampleMemory(
  engine: BrowserEngine,
  counts: readonly number[] = [1, 5, 10]
): Promise<MemorySample[]> {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 1000));
  const samples: MemorySample[] = [];
  const open = [];
  for (let sessions = 1; sessions <= Math.max(...counts); sessions++) {
    const session = await engine.createSession({ headless: true });
    open.push(session);
    await (await session.newPage()).navigate({ url: PAGE });
    if (!counts.includes(sessions)) continue;
    await settle();
    samples.push({ sessions, megabytes: browserMegabytes() });
  }
  for (const session of open) await session.close('memory benchmark');
  await settle();
  samples.push({ sessions: 0, megabytes: browserMegabytes() });
  return samples;
}

export const memoryReport = (name: string, samples: readonly MemorySample[]): string =>
  `${name.padEnd(20)} ${samples
    .map(({ sessions, megabytes }) =>
      sessions === 0
        ? `all closed: ${Math.round(megabytes)} MB`
        : `${sessions} open: ${Math.round(megabytes)} MB`
    )
    .join('   ')}`;
