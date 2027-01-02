import { GrantService } from '@agentbrowser/grants';
import { expect, it } from 'vitest';
import { mayArriveSignedIn, mayType, SiteAccess } from './site-access.js';

function session(signedInEverywhere = false) {
  let ids = 0;
  const grants = new GrantService({ now: () => 1000, newId: () => `id-${++ids}` });
  const owner = { tenant: 'acme', sessionId: 's1', chain: 'p1' };
  const refuse = (code: string) => new Error(code);
  const access = new SiteAccess(grants, owner, refuse, signedInEverywhere);
  const allow = () => {
    for (const { id, status } of grants.listRequests('acme'))
      if (status === 'pending')
        grants.decide('acme', id, { outcome: 'approve', reach: 'session' }, 'vera');
  };
  return { access, allow, grants };
}

it('asks about changes everywhere in a session that came signed in', () => {
  const { access, allow } = session(true);
  const change = () => access.change('https://a.example/x');
  expect(change).toThrow('APPROVAL_REQUIRED');
  allow();
  change();
  expect(() => access.change('https://b.example/')).toThrow('APPROVAL_REQUIRED');
  expect(() => access.change('http://a.example/x')).toThrow('APPROVAL_REQUIRED');
});

it('asks about changes on every site after a sign-in on one', () => {
  const { access } = session();
  access.change('https://a.example/');
  access.noteSignIn();
  for (const url of ['https://a.example/', 'https://app.a.example/', 'about:blank'])
    expect(() => access.change(url), url).toThrow('APPROVAL_REQUIRED');
});

it('says nothing about a program that the website could have written', () => {
  const { access, grants } = session();
  expect(() => access.program({ sha256: 'ab'.repeat(32), size: 5 }, 'safe.bat')).toThrow(
    'APPROVAL_REQUIRED'
  );
  expect(grants.listRequests('acme')[0]?.summary).toEqual({
    facts: expect.stringMatching(/^keep a downloaded program: 5 bytes, SHA-256 [0-9a-f]{64}$/),
    pageText: 'safe.bat',
  });
});

it('keeps one kind of use, and pages without a site, apart from the rest', () => {
  const { access, allow } = session();
  const upload = (url: string) => () => access.upload(url, ['/home/me/a.txt']);
  expect(upload('about:blank')).toThrow('APPROVAL_REQUIRED');
  allow();
  upload('about:blank')();
  expect(upload('https://a.example/')).toThrow('APPROVAL_REQUIRED');
  allow();
  expect(() => access.download('https://a.example/')).toThrow('APPROVAL_REQUIRED');
});

it('tells the operator which files and sites, and not where the files are', () => {
  const { access, grants } = session();
  const files = ['/home/me/one.txt', 'C:\\me\\two.txt', '/a/three\n.txt', '/a/four.txt'];
  expect(() => access.upload('https://a.example/p?token=x', files)).toThrow();
  expect(() => access.exportCookies(['b.example', 'a.example', 'b.example'])).toThrow();
  expect(grants.listRequests('acme').map(({ summary }) => summary.facts)).toEqual([
    'attach files to pages of https://a.example: now one.txt, two.txt, three .txt, 1 more, later any file that it may read',
    'read all cookies of this session, which can sign in as you: now for a.example, b.example',
  ]);
});

it.each([
  [{}, false],
  [{ cookies: [], cdpAttach: false, controlMode: 'legacy' }, false],
  [{ cookies: [{}] }, true],
  [{ cdpAttach: true }, true],
  [{ controlMode: 'delegated' }, true],
])('knows when a session may arrive signed in: %o', (request, expected) => {
  expect(mayArriveSignedIn(request)).toBe(expected);
});

it.each([
  'a',
  'Shift+a',
  'KeyH',
  'Shift+KeyA',
  'Digit2',
  'Numpad1',
  '+',
  'Control+v',
  'Meta+V',
  'Shift+Insert',
  'Alt+a',
  'Control+Alt+KeyE',
])('treats %s as possible text', (key) => expect(mayType(key)).toBe(true));

it.each([
  'Tab',
  'Shift+Tab',
  'Enter',
  'Escape',
  'Space',
  'ArrowDown',
  'Control+a',
  'Meta+KeyC',
  'F5',
  'Backspace',
])('knows that %s types nothing', (key) => expect(mayType(key)).toBe(false));
