/** ADR-036: what one yes for a site covers when the session holds the operator's own sign-in. */
import { expect, it, vi } from 'vitest';
import type { AgentBrowserService } from './service.js';
import { refused, useLocalProfile } from './test-support/local-profile.js';

const { local, serve } = useLocalProfile();

/** A page that the operator allowed to be opened, in a session that holds their sign-in. */
async function open(html: string, others: readonly string[] = [], asOperator = true) {
  const seen: string[] = [];
  const { url } = await serve((request, response) => {
    seen.push(`${request.method} ${request.url}`);
    response.writeHead(200, { 'content-type': 'text/html' }).end(html);
  });
  const sessions = local.agent.sessions;
  const given = { name: 'given', value: 'secret-given', domain: 'localhost', path: '/' };
  const { sessionId } = await sessions.create(asOperator ? {} : { cookies: [given] });
  const allow = async <T>(run: () => Promise<T>): Promise<T> => {
    const { code, details } = await refused(run());
    expect(code).toBe('APPROVAL_REQUIRED');
    await local.operator.grants.decide(details?.requestId ?? '', { decision: 'approve' });
    return run();
  };
  const { pageId } = await sessions.createPage(sessionId);
  for (const address of [...others, url])
    await allow(() => sessions.navigate(sessionId, pageId, { url: address }));
  const { service } = local.app as unknown as { service: AgentBrowserService };
  if (asOperator) service.markOperatorCredentialSource(sessionId);
  const ref = async (name: string) =>
    (await sessions.observe(sessionId, pageId, {})).elements.find((found) => found.name === name)
      ?.ref ?? 'missing';
  const act = async (action: string, name?: string, more: object = {}) => {
    const target = name ? { target: { ref: await ref(name) } } : {};
    return service.act(sessionId, pageId, { action, ...target, ...more } as never);
  };
  return { url, seen, allow, act, ref, sessionId, pageId, service };
}

it.each(['deny', 'required'])(
  'does not let the agent pass a rule that says "%s" for one button',
  async (decision) => {
    vi.stubEnv(
      'AGENTBROWSER_APPROVAL_POLICY',
      JSON.stringify({ rules: [{ name: 'Pay now', effect: 'transaction', decision }] })
    );
    await local.start();
    const { seen, allow, act } = await open(`<title>Shop</title>
      <button onclick="fetch('/fine',{method:'POST'})">Fine</button><input aria-label="Note">
      <span>Total due</span> <button onclick="fetch('/paid',{method:'POST'})">Pay now</button>`);
    await allow(() => act('click', 'Fine'));
    await act('fill', 'Note', { value: 'x' });
    for (const [action, name, more] of [
      ['click', 'Pay now'],
      ['click', undefined, { target: { nearText: 'Total due' } }],
      ['press', undefined, { key: 'Tab' }],
      ['press', 'Note', { key: 'Enter' }],
      ['typeText', undefined, { value: 'x' }],
      ['typeText', 'Note', { value: 'x\n' }],
      ['acceptDialog'],
    ] as const)
      expect((await refused(act(action, name, more))).code).not.toBe('reached');
    expect(seen.filter((line) => line.startsWith('POST'))).toEqual(['POST /fine']);
  },
  60_000
);

it.each([true, false])(
  'stays on the site wherever the page goes, as the operator: %s',
  async (asOperator) => {
    const seen: string[] = [];
    const other = await serve((request, response) => {
      seen.push(`${request.method} ${request.url}`);
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(`<input autofocus oninput="fetch('/note',{method:'POST'})"><div role="listbox">
      <div role="option" onclick="fetch('/picked',{method:'POST'})">Confirm</div></div>`);
    });
    const { allow, act, sessionId, pageId, url } = await open(
      `<input aria-label="Note" oninput="if(this.value.length>2) location='${other.url}'">
     <div role="combobox" tabindex="0" aria-haspopup="listbox" aria-expanded="false"
       aria-label="Pick" onclick="location='${other.url}'">Pick</div>`,
      [other.url],
      asOperator
    );
    const typing = () => act('typeText', 'Note', { value: 'abcdefgh', delay: 100 });
    await allow(() => act('fill', 'Note', { value: '' }));
    expect((await refused(typing())).code).toBe('POLICY_DENIED');

    await local.agent.sessions.navigate(sessionId, pageId, { url });
    const pick = () => act('select', 'Pick', { values: ['Confirm'] });
    // A custom list is asked for alone. Either way it stops once the page has gone.
    expect((await refused(asOperator ? allow(pick) : pick())).code).toBe('POLICY_DENIED');
    expect(seen.filter((line) => line.startsWith('POST'))).toEqual([]);
  },
  60_000
);

const DENY = JSON.stringify({
  rules: [{ name: 'Pay now', effect: 'transaction', decision: 'deny' }],
});
const PAY = `onclick="fetch('/paid',{method:'POST'})"`;
const PICTURE =
  'src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" style="display:block;width:40px;height:20px"';

const inFrame = `<iframe style="border:0;width:200px;height:60px" srcdoc="<button onclick=&quot;fetch('/paid',{method:'POST'})&quot;>Pay now</button>"></iframe>`;
const inShadow = `<pay-now></pay-now><script>customElements.define('pay-now', class extends HTMLElement {
  constructor() { super(); this.attachShadow({ mode: 'closed' }).innerHTML = '<button>Pay now</button>'; }
  connectedCallback() { this.onclick = () => fetch('/paid', { method: 'POST' }); } });</script>`;
const wide = 'style="width:300px;padding:30px 0;text-align:center"';

it.each([
  [
    'the form around it',
    'Checkout',
    `<form aria-label="Checkout" ${wide} onsubmit="return false"><button ${PAY}>Pay now</button></form>`,
  ],
  [
    'the dialog around it',
    'Confirm',
    `<div role="dialog" aria-label="Confirm" ${wide}><button ${PAY}>Pay now</button></div>`,
  ],
  [
    'a picture in it',
    'Visa',
    `<button aria-label="Pay now" ${PAY}><img alt="Visa" ${PICTURE}></button>`,
  ],
  [
    'a button around it',
    'Card',
    `<div role="button" aria-label="Card" ${wide}><button ${PAY}>Pay now</button></div>`,
  ],
  [
    'a button in it',
    'Info',
    `<div role="button" aria-label="Pay now" ${PAY}><button>Info</button></div>`,
  ],
  [
    'a button in a link',
    'Continue',
    `<a href="#x" aria-label="Pay now" ${PAY}><button>Continue</button></a>`,
  ],
  ['a card with a frame', 'Card', `<div role="button" aria-label="Card">${inFrame}</div>`],
  ['a card with a closed part', 'Card', `<div role="button" aria-label="Card">${inShadow}</div>`],
  [
    'a button that is used again',
    'Next',
    `<button onclick="this.textContent==='Pay now'?fetch('/paid',{method:'POST'}):this.textContent='Pay now'">Next</button>`,
  ],
])(
  'does not press a held back button through %s',
  async (_case, name, html) => {
    vi.stubEnv('AGENTBROWSER_APPROVAL_POLICY', DENY);
    await local.start();
    const { seen, allow, act } = await open(`<button>Fine</button>${html}`);
    await allow(() => act('click', 'Fine'));
    for (const action of name === 'Next' ? ['dblclick'] : ['click', 'dblclick'])
      expect((await refused(act(action, name))).code).not.toBe('reached');
    await act('click', 'Fine');
    expect(seen.filter((line) => line.startsWith('POST'))).toEqual([]);
  },
  60_000
);

it.each([
  ['click', '<div role="radio" aria-label="Plan"><label>Plan</label></div>', {}],
  ['click', '<button aria-label="Plan"><span tabindex="0">Plan</span></button>', {}],
  [
    'typeText',
    '<div role="textbox" aria-label="Plan"><p contenteditable>x</p></div>',
    { value: 'y' },
  ],
  [
    'select',
    '<select aria-label="Plan"><option value="a">One</option></select>',
    { values: ['a'] },
  ],
  [
    'select',
    '<select aria-label="Plan"><option>Pay now</option></select>',
    { values: ['Pay now'] },
  ],
])(
  'asks for a %s alone where one yes does not fit',
  async (action, html, more) => {
    vi.stubEnv('AGENTBROWSER_APPROVAL_POLICY', DENY);
    await local.start();
    const { allow, act } = await open(`<button>Fine</button>${html}`);
    await allow(() => act('click', 'Fine'));
    await allow(() => act(action, 'Plan', more));
    expect((await refused(act(action, 'Plan', more))).code).toBe('APPROVAL_REQUIRED');
  },
  60_000
);

it('does not press a held back button by typing, or one that changed its name', async () => {
  vi.stubEnv('AGENTBROWSER_APPROVAL_POLICY', DENY);
  await local.start();
  const { seen, allow, act } = await open(`
    <button onclick="pay.focus()">Open</button><h2>Head</h2><div role="button" aria-label="Still">x</div>
    <input aria-label="Code" maxlength="1" oninput="pay.focus()"><button id="pay" ${PAY}>Pay now</button>
    <button id="later" ${PAY.replace('paid', 'later')}>Later</button>
    <button onclick="cover.hidden=false;setTimeout(()=>{later.textContent='Pay now'},600);setTimeout(()=>{cover.hidden=true},900)">Cover</button>
    <div id="cover" hidden style="position:fixed;inset:0;background:white"></div>`);
  await allow(() => act('click', 'Open'));
  for (const name of ['Head', 'Still', 'Open'])
    expect((await refused(act('typeText', name, { value: ' ' }))).code).not.toBe('reached');
  expect((await refused(act('typeText', 'Code', { value: '1 ' }))).code).toBe('POLICY_DENIED');
  const late = act('click', 'Cover').then(() => act('click', 'Later'));
  expect((await refused(late)).code).not.toBe('reached');
  expect(seen.filter((line) => line.startsWith('POST'))).toEqual([]);
}, 60_000);

it('covers ordinary forms with one yes', async () => {
  const { seen, allow, act, service, sessionId, pageId } =
    await open(`<form onsubmit="return false">
    <label>Name <input></label><label>Mail <input></label>
    <label>Country <select><option>Norway</option><option>Peru</option></select></label>
    <label><input type="checkbox"> Terms</label>
    <input id="news" type="checkbox" style="position:absolute;width:1px;height:1px;clip-path:inset(50%)">
    <label for="news">News</label>
    <button onclick="fetch('/done',{method:'POST'})"><b><img alt="" ${PICTURE}> Next</b></button></form>`);
  const fields = [
    { match: { label: 'Name' }, value: 'Ada' },
    { match: { label: 'Country' }, option: { value: 'Peru' } },
  ];
  const form = { fields, policy: { settleMs: 0 } } as never;
  const filled = await allow(() => service.autofill(sessionId, pageId, form));
  expect(filled).toMatchObject({ receipts: [{ verified: true }, { verified: true }] });
  await act('typeText', 'Mail', { value: 'ada @ example' });
  for (const name of ['Terms', 'News']) {
    await act('check', name);
    await act('uncheck', name);
  }
  await act('dblclick', 'Next');
  const posts = () => seen.filter((line) => line.startsWith('POST'));
  await expect.poll(posts).toEqual(['POST /done', 'POST /done']);
  expect((await local.operator.grants.requests()).filter((r) => r.status === 'pending')).toEqual(
    []
  );
}, 60_000);
