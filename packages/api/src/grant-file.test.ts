import {
  appendFileSync,
  chmodSync,
  closeSync,
  copyFileSync,
  fstatSync,
  linkSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type AccessSubject, GRANT_RECORDS_HEADER, GrantService } from '@agentbrowser/grants';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type GrantFile, openGrantFile } from './grant-file.js';

const says = { facts: 'click on https://shop.example' };

const site: AccessSubject = {
  tenant: 'one',
  sessionId: 's1',
  action: 'connect',
  resource: { kind: 'destination', host: 'bücher.example', port: 3000 },
  chain: 'p1',
};
let folder = '';
let path = '';
let opened: GrantFile[] = [];
let ids = 0;

const stop = () => {
  for (const file of opened.splice(0)) file.close();
};
async function start(): Promise<GrantService> {
  stop();
  const file = await openGrantFile(path);
  opened.push(file);
  return new GrantService({ now: () => 1000, newId: () => `id-${++ids}`, ...file });
}
const approve = (service: GrantService) =>
  service.decide(
    'one',
    service.request(site, says).id,
    { outcome: 'approve', reach: 'always' },
    'vera'
  );

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'grant-file-'));
  path = join(folder, 'grants.jsonl');
  opened = [];
});
afterEach(() => {
  stop();
  rmSync(folder, { recursive: true, force: true });
});

describe('openGrantFile', () => {
  it('keeps a decision for the next start, and its revocation for the one after', async () => {
    const first = await start();
    const grant = approve(first);
    const second = await start();
    expect(second.take({ ...site, sessionId: 's2' })?.id).toBe(grant?.id);
    second.revoke('one', grant?.id ?? '', 'vera');
    expect((await start()).listGrants('one')).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')(
    'creates a file that only its owner can read',
    async () => {
      await start();
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
  );

  it('stops on a damaged file and leaves it as it was', async () => {
    approve(await start());
    stop();
    appendFileSync(path, '{"type":"revo');
    const damaged = readFileSync(path, 'utf8');
    await expect(openGrantFile(path)).rejects.toThrow(/Cannot use the grant file/);
    expect(readFileSync(path, 'utf8')).toBe(damaged);
  });

  it('stops on text that is not valid UTF-8', async () => {
    writeFileSync(
      path,
      Buffer.concat([Buffer.from(GRANT_RECORDS_HEADER), Buffer.from([0xff, 10])]),
      {
        mode: 0o600,
      }
    );
    await expect(openGrantFile(path)).rejects.toThrow(/Cannot use the grant file/);
  });

  it('records nothing more once another program has written to the file', async () => {
    const service = await start();
    appendFileSync(path, 'x');
    for (let attempt = 0; attempt < 2; attempt++)
      expect(() => approve(service)).toThrow(/could not be saved/);
    expect(service.listGrants('one')).toEqual([]);
    expect(readFileSync(path, 'utf8')).toBe(`${GRANT_RECORDS_HEADER}x`);
  });

  it('serves one server at a time', async () => {
    await start();
    await expect(openGrantFile(path)).rejects.toThrow(/Another AgentBrowser server/);
    await start();
  });

  it.skipIf(process.platform === 'win32')(
    'does not report a revocation as saved once the file was replaced or opened up',
    async () => {
      for (const change of [
        () => {
          copyFileSync(path, `${path}.new`);
          renameSync(`${path}.new`, path);
        },
        () => {
          renameSync(path, `${path}.old`);
          copyFileSync(`${path}.old`, path);
        },
        () => rmSync(path),
        () => chmodSync(path, 0o666),
        () => linkSync(path, `${path}.second`),
      ]) {
        rmSync(path, { force: true });
        const service = await start();
        const id = approve(service)?.id ?? '';
        change();
        expect(() => service.revoke('one', id, 'vera')).toThrow(/a restart could bring it back/);
        expect(service.take(site)).toBeUndefined();
      }
    }
  );

  it('finishes a first start that was interrupted', async () => {
    writeFileSync(path, '', { mode: 0o600 });
    approve(await start());
    expect((await start()).listGrants('one')).toHaveLength(1);
  });

  it('lets a second close do nothing', async () => {
    const file = await openGrantFile(path);
    file.close();
    const other = openSync(path, 'r');
    file.close();
    expect(fstatSync(other).isFile()).toBe(true);
    closeSync(other);
  });

  it('refuses a decision after the file was closed', async () => {
    const file = await openGrantFile(path);
    const service = new GrantService({ now: () => 1, newId: () => `id-${++ids}`, ...file });
    file.close();
    expect(() => approve(service)).toThrow(/could not be saved/);
  });

  it('needs an absolute path and an existing folder', async () => {
    await expect(openGrantFile('grants.jsonl')).rejects.toThrow(/absolute/);
    await expect(openGrantFile(join(folder, 'missing', 'grants.jsonl'))).rejects.toThrow();
  });

  describe.skipIf(process.platform === 'win32')('a file that others could use', () => {
    it('is refused when they can read it', async () => {
      await start();
      stop();
      chmodSync(path, 0o640);
      await expect(openGrantFile(path)).rejects.toThrow(/private/);
    });

    it('is refused when it has a second name or is a link', async () => {
      await start();
      stop();
      const other = join(folder, 'other');
      symlinkSync(path, other);
      await expect(openGrantFile(other)).rejects.toThrow();
      linkSync(path, join(folder, 'second'));
      await expect(openGrantFile(path)).rejects.toThrow(/one name/);
    });
  });
});
