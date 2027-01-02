/** A rule about one control by name or role holds for every action that could work it. */
import { expect, it, vi } from 'vitest';
import type { AgentBrowserService } from './service.js';
import { refused, useLocalProfile } from './test-support/local-profile.js';

const { local, serve } = useLocalProfile();

const PAY = `onclick="fetch('/paid',{method:'POST'})"`;
const SHOP = `<title>Shop</title><span>Total due</span> <button ${PAY}>Pay now</button>
  <button id="next" onclick="this.textContent==='Pay now'?fetch('/paid',{method:'POST'}):this.textContent='Pay now'">Next</button>
  <div role="button" aria-label="Card" style="padding:30px 0;width:300px;text-align:center"><button ${PAY}>Pay now</button></div>
  <h2 aria-label="Heading">Heading</h2>
  <button onclick="fetch('/fine',{method:'POST'})">Fine</button>
  <form onsubmit="return false"><input aria-label="Amount"><button ${PAY}>Pay now</button></form>
  <input aria-label="Search" onkeydown="if(event.key==='Enter')fetch('/found',{method:'POST'})">
  <select aria-label="Plan"><option value="a">One</option><option value="b">Pay now</option></select>`;

/** Without the `local` profile no human is asked, and the agent would approve its own actions. */
async function open(rules: object[], asks: boolean, html = SHOP, unknownRisk = 'allow') {
  vi.stubEnv('AGENTBROWSER_APPROVAL_POLICY', JSON.stringify({ rules, unknownRisk }));
  if (!asks) {
    vi.stubEnv('AGENTBROWSER_PROFILE', undefined);
    vi.stubEnv('AGENTBROWSER_GRANTS_FILE', undefined);
    vi.stubEnv('AGENTBROWSER_ALLOW_LOOPBACK', '1');
  }
  await local.start();
  const seen: string[] = [];
  const { url } = await serve((request, response) => {
    if (request.method === 'POST') seen.push(request.url ?? '');
    response.writeHead(200, { 'content-type': 'text/html' }).end(html);
  });
  const { sessions } = local.agent;
  const { sessionId } = await sessions.create({});
  const { pageId } = await sessions.createPage(sessionId);
  const allow = async <T>(run: () => Promise<T>): Promise<T> => {
    const { code, details } = await refused(run());
    expect(code).toBe('APPROVAL_REQUIRED');
    await local.operator.grants.decide(details?.requestId ?? '', { decision: 'approve' });
    return run();
  };
  const visit = () => sessions.navigate(sessionId, pageId, { url });
  await (asks ? allow(visit) : visit());
  const { service } = local.app as unknown as { service: AgentBrowserService };
  const act = async (action: string, name?: string, more: object = {}) => {
    const { elements } = await sessions.observe(sessionId, pageId, {});
    const ref = elements.find((found) => found.name === name)?.ref ?? 'missing';
    const target = name ? { target: { ref } } : {};
    return service.act(sessionId, pageId, { action, ...target, ...more } as never);
  };
  return { act, allow, seen };
}

const DENY = { name: 'Pay now', effect: 'transaction', decision: 'deny' };
const near = { target: { nearText: 'Total due' } };

it.each([
  ['click', undefined, near],
  ['click', 'Card', {}],
  ['dblclick', 'Next', {}],
  ['press', undefined, { key: 'Enter' }],
  ['press', 'Amount', { key: 'Enter' }],
  ['press', 'Next', { key: 'Enter', count: 2 }],
  ['typeText', 'Amount', { value: '5\n' }],
  ['typeText', undefined, { value: ' ' }],
  ['select', 'Plan', { values: ['Pay now'] }],
  ['select', 'Plan', { values: ['b'] }],
  ['press', 'Plan', { key: 'p' }],
])(
  'does not let %s on %s pass a denied button',
  async (action, name, more) => {
    const { act, seen } = await open([DENY], false);
    expect(await refused(act(action, name, more))).toMatchObject({ code: 'POLICY_DENIED' });
    await act('click', 'Fine');
    await vi.waitFor(() => expect(seen).toEqual(['/fine']));
  },
  60_000
);

it('leaves every action that names its control as it was', async () => {
  const { act, seen } = await open([DENY], false);
  await act('click', 'Fine');
  await act('fill', 'Amount', { value: '1' });
  await act('typeText', 'Amount', { value: '2' });
  await act('press', 'Amount', { key: 'Backspace' });
  await act('press', undefined, { key: 'Tab' });
  await act('press', 'Search', { key: 'Enter' });
  await act('press', 'Fine', { key: 'Enter' });
  await act('select', 'Plan', { values: ['One'] });
  await act('scroll', undefined, { direction: 'down' });
  await vi.waitFor(() => expect(seen).toEqual(['/fine', '/found', '/fine']));
}, 60_000);

it.each([
  ['another site', { ...DENY, hostname: 'shop.example' }],
  ['another action', { ...DENY, action: 'upload' }],
  ['nothing in particular', { effect: 'write-local', decision: 'allow' }],
])(
  'changes nothing for a rule about %s',
  async (_about, rule) => {
    const { act, seen } = await open([rule], false);
    await act('click', undefined, near);
    await act('press', undefined, { key: 'Enter' });
    await vi.waitFor(() => expect(seen[0]).toBe('/paid'));
  },
  60_000
);

it('asks a human where there is one, and then does it once', async () => {
  const { act, allow, seen } = await open([DENY], true);
  expect((await refused(act('click', undefined, near))).code).toBe('INVALID_REQUEST');
  const card = () => act('click', 'Card');
  await allow(card);
  await vi.waitFor(() => expect(seen).toEqual(['/paid']));
  const [question] = (await local.operator.grants.requests()).filter((found) =>
    found.summary.facts.startsWith('click')
  );
  expect(question?.summary.facts).toContain('may reach another control that your rules hold back');
  expect((await refused(card())).code).toBe('APPROVAL_REQUIRED');
  // The button itself stays denied: nobody is asked.
  expect((await refused(act('click', 'Pay now'))).code).toBe('POLICY_DENIED');
}, 60_000);

it('accepts the token that it gave out for an action that may reach others', async () => {
  const { act, seen } = await open([{ ...DENY, decision: 'required' }], false);
  const { code, details } = await refused(act('click', 'Card'));
  expect(code).toBe('APPROVAL_REQUIRED');
  await act('click', 'Card', { approvalToken: details?.tokenId });
  await vi.waitFor(() => expect(seen).toEqual(['/paid']));
}, 60_000);

const REQUIRED = { ...DENY, decision: 'required' };
it.each([
  ['the same risk', [{ name: 'Next', effect: 'transaction', decision: 'required' }, DENY], 'allow'],
  ['both ask', [{ ...REQUIRED, name: 'Next' }, REQUIRED], 'allow'],
  ['everything asks', [REQUIRED], 'required'],
])(
  'an answer for one button is none for what it turns into: %s',
  async (_case, rules, unknown) => {
    const { act, allow, seen } = await open(rules, true, SHOP, unknown);
    const twice = () => act('dblclick', 'Next');
    expect((await refused(allow(twice))).code).toBe('POLICY_DENIED');
    expect(seen).toEqual([]);
  },
  60_000
);

it('asks once more at most, and then runs', async () => {
  const card = { name: 'Card', effect: 'transaction', decision: 'required' };
  const { act, allow, seen } = await open([card, DENY], true);
  const click = () => act('click', 'Card');
  const again = await refused(allow(click));
  expect(again.code).toBe('APPROVAL_REQUIRED');
  await local.operator.grants.decide(again.details?.requestId ?? '', { decision: 'approve' });
  await click();
  await vi.waitFor(() => expect(seen).toEqual(['/paid']));
}, 60_000);

it('denies a denied option without asking', async () => {
  const { act } = await open([DENY], true);
  const choose = act('select', 'Plan', { values: ['Pay now'] });
  expect((await refused(choose)).code).toBe('POLICY_DENIED');
}, 60_000);

const hit = `onclick="fetch('/hit',{method:'POST'})"`;
it.each([
  ['an icon element', 'Go', `<button ${hit}><mat-icon></mat-icon>Go</button>`],
  [
    'an icon with an open part',
    'Go',
    `<script>customElements.define('x-icon', class extends HTMLElement {
     constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<svg></svg>'; } })</script>
     <div role="button" ${hit}><x-icon></x-icon>Go</div>`,
  ],
  ['a handler on the page', 'Go', `<body onclick="1"><button ${hit}>Go</button>`],
  [
    'a link in a menu item',
    'Go',
    `<ul role="menu"><li role="menuitem"><a href="#x" style="display:block" ${hit}>Go</a></li></ul>`,
  ],
])(
  'still works a button with %s',
  async (_case, name, html) => {
    const { act, seen } = await open([DENY], false, html);
    await act('click', name);
    await vi.waitFor(() => expect(seen).toEqual(['/hit']));
  },
  60_000
);

it('tells a link from the menu item around it where a rule does', async () => {
  const html = `<ul role="menu"><li role="menuitem"><a href="#x" style="display:block" ${hit}>Go</a></li></ul>`;
  const rule = { role: 'link', effect: 'transaction', decision: 'deny' };
  const { act, seen } = await open([rule], false, html);
  expect((await refused(act('click', 'Go'))).code).toBe('POLICY_DENIED');
  expect(seen).toEqual([]);
}, 60_000);

it.each([
  [
    'a label',
    'fill',
    'Amount',
    { value: '1' },
    '<label><h3>Amount</h3><input aria-label="Pay now" oninput="fetch(\'/hit\',{method:\'POST\'})"></label>',
  ],
  [
    'a renamed picture',
    'dblclick',
    'Next',
    {},
    `<button onclick="if(this.firstChild.getAttribute('aria-label')==='Pay now')fetch('/hit',{method:'POST'});this.firstChild.setAttribute('aria-label','Pay now')"><svg role="img" aria-label="Next" width="20" height="20"></svg></button>`,
  ],
  [
    'a card that takes the focus',
    'press',
    'Card',
    { key: 'Enter' },
    '<input aria-label="Draft" autofocus onchange="fetch(\'/hit\',{method:\'POST\'})"><div role="button" tabindex="0" aria-label="Card" onfocus="fetch(\'/hit\',{method:\'POST\'})"><button>Pay now</button></div>',
  ],
])(
  'the page gets nothing through %s',
  async (_case, action, name, more, html) => {
    const { act, seen } = await open([DENY], false, html);
    expect((await refused(act(action, name, more))).code).toBe('POLICY_DENIED');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(seen).toEqual([]);
  },
  60_000
);
