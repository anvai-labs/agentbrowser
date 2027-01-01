/** ADR-036: the page where a person answers an agent's questions. Same rules as the operator panel. */
import { createHash } from 'node:crypto';

// The key lives only in this document's memory. What a page wrote is set as text, never as HTML.
const script = `
(() => {
  const byId = id => document.getElementById(id);
  const cards = new Map();
  let key = '', waiting = '', timer;
  // Raised by everything that makes an answer on its way out of date. Late answers are dropped.
  let turn = 0;
  const write = (id, text) => { if (byId(id).textContent !== text) byId(id).textContent = text; };
  const say = text => write('message', text);
  const element = (tag, text, parent) => {
    const made = document.createElement(tag);
    made.textContent = text;
    parent.append(made);
    return made;
  };
  async function api(path, method = 'GET', body) {
    const response = await fetch('/v1' + path, { method, credentials: 'omit', signal: AbortSignal.timeout(10000), headers: {
      Authorization: 'Bearer ' + key, ...(body ? { 'Content-Type': 'application/json' } : {})
    }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(result.error?.message || 'Request failed'), { status: response.status });
    return result;
  }
  const states = { pending: 'Waiting for you', approved: 'Allowed, not used yet', denied: 'Denied',
    ended: 'Ended: used, taken back or expired', gone: 'No longer open' };
  /** Buttons work only on what the service has just confirmed. */
  function show(card, fresh) {
    card.state.textContent = card.lasting && card.status === 'approved' ? 'Allowed for this session' : states[card.status];
    card.root.className = card.status;
    card.allow.disabled = card.deny.disabled = !fresh || card.busy || card.status !== 'pending';
    card.back.disabled = !fresh || card.busy || !card.grant;
  }
  const subject = ({ sessionId, action, resource }) => JSON.stringify([sessionId, action, resource.fingerprint, resource.host, resource.port, resource.site]);
  function button(card, name, run) {
    const made = element('button', name, card.root);
    made.setAttribute('aria-describedby', card.facts.id);
    made.addEventListener('click', async () => {
      const mine = key;
      turn++; clearTimeout(timer); say('');
      card.busy = true; card.state.focus({ preventScroll: true }); show(card, false);
      let problem = '';
      try { await run(); } catch (error) { problem = error.message; }
      if (mine !== key || !cards.has(card.id)) return;
      card.busy = false;
      if (problem) say('That may not have worked: ' + problem);
      refresh();
    });
    return made;
  }
  function add(request) {
    const card = { id: request.id, subject: subject(request), lasting: request.resource.kind !== 'action', busy: false, root: document.createElement('article') };
    card.root.dataset.id = request.id;
    card.state = element('strong', '', card.root);
    card.state.tabIndex = -1;
    card.facts = element('p', request.summary.facts, card.root);
    card.facts.id = 'facts-' + request.id;
    card.root.setAttribute('aria-labelledby', card.facts.id);
    if (request.summary.pageText) {
      element('p', 'The page says (may be false):', card.root);
      element('blockquote', request.summary.pageText, card.root);
    }
    element('small', 'Session ' + request.sessionId + ', request ' + request.id + ', asked ' + new Date(request.createdAt).toLocaleTimeString(), card.root);
    element('br', '', card.root);
    const decide = decision => () => api('/grant-requests/' + encodeURIComponent(card.id) + '/decision', 'POST', { decision });
    card.allow = button(card, card.lasting ? 'Allow for this session' : 'Allow once', decide('approve'));
    card.deny = button(card, 'Deny', decide('deny'));
    card.back = button(card, 'Take back', () => api('/grants/' + encodeURIComponent(card.grant), 'DELETE'));
    // Always at the end: a question must never move while someone is about to click.
    byId('requests').append(card.root);
    cards.set(card.id, card);
  }
  function headline(text, title) {
    write('count', text);
    document.title = title + 'AgentBrowser approvals';
  }
  async function refresh() {
    clearTimeout(timer);
    const mine = ++turn;
    try {
      // Only an operator key may list approvals, so an agent's key gets no further than this.
      const [{ grants }, { requests }] = await Promise.all([api('/grants'), api('/grant-requests')]);
      if (mine !== turn) return;
      const found = new Map(requests.map(request => [request.id, request.status]));
      const granted = new Map(grants.map(grant => [subject(grant), grant.id]));
      for (const request of requests) if (!cards.has(request.id)) add(request);
      for (const card of cards.values()) {
        card.status = found.get(card.id) ?? 'gone';
        card.grant = ['approved', 'gone'].includes(card.status) ? granted.get(card.subject) : undefined;
        show(card, true);
      }
      const open = requests.filter(request => request.status === 'pending');
      if (open.length) {
        const latest = new Date(Math.max(...open.map(request => request.createdAt))).toLocaleTimeString();
        headline(open.length + ' waiting for you, latest asked ' + latest, '(' + open.length + ') ');
      } else headline('Nothing is waiting', '');
    } catch (error) {
      if (mine !== turn) return;
      if ([401, 403, 404].includes(error.status)) {
        forget();
        say(error.status === 404 ? error.message : 'That is not an operator key for this server.');
        return;
      }
      headline('Not up to date: cannot reach the service', '(?) ');
      for (const card of cards.values()) show(card, false);
    }
    timer = setTimeout(refresh, 1000);
  }
  function forget() {
    turn++; clearTimeout(timer); key = ''; cards.clear();
    byId('requests').textContent = ''; byId('key').value = '';
    headline('', ''); say('');
  }
  function connect() {
    const typed = byId('key').value;
    if (!typed) return;
    forget(); key = typed; headline('Connecting', ''); refresh();
  }
  byId('connect').addEventListener('click', connect);
  byId('key').addEventListener('keydown', event => { if (event.key === 'Enter') connect(); });
  byId('forget').addEventListener('click', () => { forget(); say('Key forgotten.'); });
  byId('tidy').addEventListener('click', () => {
    for (const card of cards.values()) if (!['pending', 'approved'].includes(card.status) && !card.grant) card.root.hidden = true;
  });
})();`;
const style =
  'body{font:16px system-ui;max-width:850px;margin:2rem auto;padding:1rem 1rem 5rem;color:#172536;background:#f5f7fa}input{display:block;width:95%;padding:.6rem}button{padding:.6rem 1rem;margin:.6rem .4rem .6rem 0;cursor:pointer}button:disabled{cursor:default}article{margin:1rem 0;padding:1rem;background:white;border:2px solid #c8d0da;overflow-wrap:anywhere}article strong{display:block}article.pending{border-color:#8c2900}article.ended,article.gone,article.denied{color:#5b6875}[hidden]{display:none}blockquote{margin:0;padding:.6rem;border-left:4px solid #c8d0da;white-space:pre-wrap}h2,article strong{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}h2{min-height:1.5em}#message{position:fixed;bottom:0;left:0;right:0;margin:0;padding:.8rem 1rem;color:#8c2900;background:white;border-top:2px solid #8c2900}#message:empty{border:0;padding:0}h1{font-size:1.7rem}';
const hash = (text: string) => createHash('sha256').update(text).digest('base64');
export const approvalsCsp = `default-src 'none'; script-src 'sha256-${hash(script)}'; style-src 'sha256-${hash(style)}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;
export const approvalsHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AgentBrowser approvals</title><style>${style}</style></head><body>
<h1>Actions waiting for you</h1>
<p>“Allow once” lets one action run, once. “Allow for this session” covers every use of the kind described, until the session ends or you take it back. A page you do not trust can still change after you approve, so deny when in doubt. Use HTTPS or a trusted loopback connection.</p>
<label for="key">Operator key</label><input id="key" type="password" autocomplete="off"><button id="connect">Connect</button><button id="forget">Forget key</button><button id="tidy">Hide answered</button>
<p id="message" role="status"></p><h2 id="count" aria-live="polite"></h2><div id="requests"></div>
<script>${script}</script></body></html>`;
