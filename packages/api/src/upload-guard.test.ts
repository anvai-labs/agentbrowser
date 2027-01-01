import { link, mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { FakeEngine } from '@agentbrowser/testkit';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { protectedPathsFromEnvironment, rootsFromEnvironment } from './path-guard.js';
import { buildServer } from './server.js';
import { createUploadGuard, type UploadGuard } from './upload-guard.js';

const uploadRootsFromEnvironment = (env: NodeJS.ProcessEnv) =>
  rootsFromEnvironment(env, 'AGENTBROWSER_UPLOAD_ROOTS');

/** The rule that refuses these paths; undefined when they may be attached. */
const ruleFor = async (guard: UploadGuard, ...paths: string[]) => {
  const answer = await guard.admit(paths);
  return 'refusal' in answer ? answer.refusal.rule : undefined;
};

let base: string;
const at = (...parts: string[]) => join(base, ...parts);
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'ab-upload-')));
  await mkdir(at('docs'));
  await mkdir(at('profile', 'Default'), { recursive: true });
  for (const file of ['docs/cv.pdf', 'keys.json', 'notes.txt', 'profile/Default/Cookies'])
    await writeFile(at(file), file);
});
afterEach(() => rm(base, { recursive: true, force: true }));

describe('the service own files', () => {
  const guard = () => createUploadGuard({ protectedPaths: [at('keys.json'), at('profile')] });

  it('refuses them by name, symlink, hard link, and inside a protected directory', async () => {
    await symlink(at('keys.json'), at('docs', 'link.pdf'));
    await symlink(at('profile'), at('docs', 'dir'));
    await link(at('keys.json'), at('docs', 'hard.pdf'));
    for (const path of [
      at('keys.json'),
      `${base}/docs/../keys.json`,
      at('docs', 'link.pdf'),
      at('docs', 'hard.pdf'),
      at('profile', 'Default', 'Cookies'),
      at('docs', 'dir', 'Default', 'Cookies'),
    ])
      expect([path, await ruleFor(guard(), path)]).toEqual([path, 'floor.upload']);
  });

  it('refuses the whole upload when one path of several is protected', async () => {
    expect(await ruleFor(guard(), at('docs/cv.pdf'), at('keys.json'))).toBe('floor.upload');
  });

  it('protects a file created after startup', async () => {
    const late = createUploadGuard({ protectedPaths: [at('late.json')] });
    await writeFile(at('late.json'), 'x');
    expect(await ruleFor(late, at('late.json'))).toBe('floor.upload');
  });

  it('judges and returns the path the browser driver opens, not the one the kernel would', async () => {
    await mkdir(at('out', 'a', 'b'), { recursive: true });
    await symlink(at('out', 'a', 'b'), at('docs', 'deep'));
    await writeFile(at('out', 'keys.json'), 'decoy');
    // The kernel reads out/keys.json here; the driver attaches the real keys.json.
    expect(await ruleFor(guard(), `${base}/docs/deep/../../keys.json`)).toBe('floor.upload');
    expect(await guard().admit([`${base}/docs/deep/../cv.pdf`])).toEqual({
      paths: [at('docs', 'cv.pdf')],
    });
  });

  it.skipIf(process.platform !== 'darwin')(
    'refuses macOS aliases that hide a location',
    async () => {
      const { dev } = await stat(at('keys.json'));
      for (const alias of [`/.vol/${dev}/2${at('keys.json')}`, `/.resolve/1${at('keys.json')}`])
        expect([alias, await ruleFor(guard(), alias)]).toEqual([alias, 'floor.upload']);
    }
  );

  it('allows other files, and leaves a missing one to the engine to report', async () => {
    expect(await ruleFor(guard(), at('docs/cv.pdf'), at('notes.txt'))).toBeUndefined();
    expect(await ruleFor(guard(), at('docs/gone.pdf'))).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')('refuses device and process files', async () => {
    expect(await ruleFor(guard(), '/dev/null')).toBe('floor.upload');
    if (process.platform === 'linux')
      expect(await ruleFor(guard(), '/proc/self/environ')).toBe('floor.upload');
  });
});

describe('upload roots', () => {
  const guard = () =>
    createUploadGuard({ roots: [at('docs')], protectedPaths: [at('docs', 'policy.json')] });

  it('admits only files that really are inside a root', async () => {
    await symlink(at('notes.txt'), at('docs', 'escape.txt'));
    await mkdir(at('docs-private'));
    await writeFile(at('docs-private', 'a'), 'a');
    expect(await ruleFor(guard(), at('docs/cv.pdf'))).toBeUndefined();
    expect(await ruleFor(guard(), at('docs/gone.pdf'))).toBeUndefined();
    for (const path of [
      at('notes.txt'),
      at('docs/escape.txt'),
      at('docs/../notes.txt'),
      at('docs-private/a'),
      at('nowhere/gone.txt'),
    ])
      expect([path, await ruleFor(guard(), path)]).toEqual([path, 'operator.upload-roots']);
  });

  it('keeps own files refused inside a root', async () => {
    await writeFile(at('docs', 'policy.json'), '{}');
    expect(await ruleFor(guard(), at('docs', 'policy.json'))).toBe('floor.upload');
  });

  it('admits nothing when no root exists', async () => {
    const none = createUploadGuard({ roots: [at('absent')], protectedPaths: [] });
    expect(await ruleFor(none, at('notes.txt'))).toBe('operator.upload-roots');
  });
});

it('reads its settings from the environment', () => {
  expect(uploadRootsFromEnvironment({ AGENTBROWSER_UPLOAD_ROOTS: ' ' })).toBeUndefined();
  const roots = [at('a'), at('b')];
  expect(uploadRootsFromEnvironment({ AGENTBROWSER_UPLOAD_ROOTS: roots.join(delimiter) })).toEqual(
    roots
  );
  for (const bad of ['docs', `${at('a')}${delimiter}`])
    expect(() => uploadRootsFromEnvironment({ AGENTBROWSER_UPLOAD_ROOTS: bad })).toThrow(
      'AGENTBROWSER_UPLOAD_ROOTS'
    );
  expect(
    protectedPathsFromEnvironment({
      AGENTBROWSER_POLICY_FILE: '/etc/p.json',
      AGENTBROWSER_JOURNAL_DIR: '',
      AGENTBROWSER_HOME: '/opt/ab',
      LOCALAPPDATA: '/state',
      XDG_STATE_HOME: '/state',
    })
  ).toEqual([
    join('/opt/ab', 'login-profile'),
    join('/state', 'agentbrowser', 'operator'),
    '/etc/p.json',
  ]);
});

it('refuses a protected upload from act, a batch and a plan before the engine sees it', async () => {
  const engine = new FakeEngine();
  const app = await buildServer({
    engine,
    uploadGuard: createUploadGuard({ protectedPaths: [at('keys.json')] }),
  });
  try {
    const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload });
    const { sessionId } = (await post('/v1/sessions', { tenantId: 'local' })).json();
    const { pageId } = (await post(`/v1/sessions/${sessionId}/pages`, {})).json();
    const page = `/v1/sessions/${sessionId}/pages/${pageId}`;
    await post(`${page}/navigate`, { url: 'https://example.com/' });
    const upload = { action: 'upload', paths: [at('keys.json')] };

    const single = await post(`${page}/act`, upload);
    expect(single.statusCode).toBe(403);
    expect(single.json()).toMatchObject({
      error: { code: 'POLICY_DENIED', details: { rule: 'floor.upload' } },
    });
    expect(single.body).not.toContain('keys.json');
    for (const [route, body] of [
      ['act', { steps: [upload] }],
      ['plan', { actions: [upload] }],
    ] as const) {
      const { results } = (await post(`${page}/${route}`, body)).json();
      expect(results[0]).toMatchObject({
        ok: false,
        error: expect.stringContaining('cannot be uploaded'),
      });
    }

    // Relative to the service's own directory: still a caller mistake, never a file.
    const relative = await post(`${page}/act`, { ...upload, paths: ['package.json'] });
    expect(relative.json()).toMatchObject({ error: { code: 'INVALID_REQUEST' } });

    const allowed = await post(`${page}/act`, { ...upload, paths: [at('docs/cv.pdf')] });
    expect(allowed.body).not.toContain('floor.upload');
  } finally {
    await app.close();
  }
});
