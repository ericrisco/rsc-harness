// An RSC Brain in memory that keeps the part of the `/v1` contract the harness uses: revisions, all or
// nothing writes, addresses that stay reserved, roles, ask first, redaction and the sign-in. The same
// suite also runs against a real one (`RSC_BRAIN_LAB`), which is what keeps this honest.
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

const ADDRESS = /^[a-z0-9]+(-[a-z0-9]+)*(\/[a-z0-9]+(-[a-z0-9]+)*)*$/;
const redact = (t) => t.replace(/\bghp_[A-Za-z0-9]{36,}\b/g, '[redacted secret]');
const fail = (status, code, message, extra = {}) => Object.assign(new Error(message), { status, body: { error: { code, message, howToProceed: '', ...extra } } });

export async function fakeBrain({ slug = 'lab', legacy = false } = {}) {
  const pages = new Map(); // id → page
  const addresses = new Map(); // address → id, old ones too
  const keys = new Map([['owner', { role: 'curator', direct: true }]]);
  const receipts = new Map();
  const log = [];
  const brain = { slug, asking: false, held: new Set(), waiting: [], down: false, dropAfterWrite: 0, failNext: [], log, pages, keys };
  let clock = Date.parse('2026-01-01T00:00:00Z');
  const tick = () => new Date(clock += 1000).toISOString();
  const at = (a) => pages.get(addresses.get(a));

  const stamp = () => createHash('sha256').update(JSON.stringify([...pages.values()].map((p) => [p.id, p.address, p.revision, p.status, p.updatedAt]).sort())).digest('hex');

  function check(ops) {
    const problems = [];
    const names = new Map([...addresses]);
    ops.forEach((o, i) => { if (o.op === 'create' && !names.has(o.address)) names.set(o.address, `new:${i}`); });
    ops.forEach((o, i) => {
      const p = (message) => problems.push({ op: i, message });
      if (!ADDRESS.test(o.address || '') || o.address.length > 200) p('"address" is not a valid address');
      if (!o.reason) p('"reason" is required');
      for (const [k, max] of [['title', 200], ['summary', 300], ['body', 100_000]]) if (o[k] !== undefined && redact(o[k]).length > max) p(`"${k}" is longer than ${max} characters.`);
      if (o.tags && (o.tags.length > 20 || o.tags.some((t) => !t.trim() || t.length > 40))) p('tags');
      if (o.op === 'create') {
        const there = at(o.address);
        if (there) p(there.address === o.address ? `The address "${o.address}" is already taken by the page "${there.title}".` : `The address "${o.address}" is reserved: it was an address of the page now at "${there.address}".`);
        if (!o.sources?.length) p('cites no sources');
        if (!o.title?.trim()) p('A page needs a title.');
      } else if (!names.has(o.address)) p(`There is no page at "${o.address}", and this proposal does not create it.`);
      if (o.op === 'edit' && at(o.address)) {
        if (!o.baseRevision) p('Say which revision');
        else if (o.baseRevision > at(o.address).revision) p(`"${o.address}" has no revision ${o.baseRevision}`);
      }
      if (o.op === 'move' && addresses.has(o.to) && addresses.get(o.to) !== addresses.get(o.address)) p(`The address "${o.to}" is already taken`);
    });
    return problems;
  }

  function apply(ops, who) {
    const changed = [];
    ops.forEach((o, index) => {
      if (o.op === 'create') {
        const id = `pag_${randomBytes(6).toString('hex')}`;
        const now = tick();
        pages.set(id, { id, address: o.address, type: o.type, title: redact(o.title.trim()), summary: redact((o.summary || '').trim()), body: redact(o.body || ''), tags: o.tags || [], status: 'current', supersededBy: null, revision: 1, createdAt: now, updatedAt: now, by: who });
        addresses.set(o.address, id);
        changed.push({ index, address: o.address, revision: 1 });
        return;
      }
      const p = at(o.address);
      if (o.op === 'edit') for (const k of ['title', 'summary', 'body', 'type', 'tags']) { if (o[k] !== undefined) p[k] = typeof o[k] === 'string' ? redact(o[k]) : o[k]; }
      if (o.op === 'status') p.status = o.status;
      if (o.op === 'move') { p.address = o.to; addresses.set(o.to, p.id); }
      p.revision += 1;
      p.updatedAt = tick();
      p.by = who;
      changed.push({ index, address: p.address, revision: p.revision });
    });
    return changed;
  }

  const whole = ({ by: _by, ...p }) => p;
  function handle(method, path, query, body, token) {
    if (path === '/.well-known/oauth-authorization-server') return [200, { issuer: brain.issuer || brain.url }];
    if (path === '/oauth/register') { brain.redirects = body.redirect_uris; return [201, { client_id: 'dcr_x', redirect_uris: body.redirect_uris }]; }
    if (path === '/oauth/token') return brain.token(body);
    const who = keys.get(token);
    if (!who) throw fail(401, 'bad_key', 'This key is not valid.');
    if (path === '/v1/me') return [200, { account: { name: token }, key: { perm: who.role === 'reader' ? 'read' : 'write' } }];
    if (path === '/v1/brains') return [200, { brains: [{ slug, name: 'Lab', role: who.role, status: 'active' }] }];
    const base = `/v1/brains/${slug}`;
    if (path === '/v1/search') return [200, { items: [...pages.values()].filter((p) => p.body.includes(query.get('q'))).map((p) => ({ kind: 'page', address: p.address, title: p.title, snippet: '', brain: slug })), next: null }];
    if (!path.startsWith(base)) throw fail(404, 'brain_not_found', 'There is no such brain.');
    const rest = path.slice(base.length);
    if (method === 'GET' && rest === '') return [200, { brain: { slug, name: 'Lab', role: who.role, status: 'active' } }];
    if (!legacy && rest === '/wiki/index') {
      const s = stamp();
      if (query.get('stamp') === s && !query.get('cursor')) return [200, { stamp: s, count: pages.size, unchanged: true }];
      const items = [...pages.values()].sort((a, b) => (a.address < b.address ? -1 : 1)).map(({ id, address, revision, status, updatedAt }) => ({ id, address, revision, status, updatedAt }));
      return [200, { stamp: s, count: items.length, items, next: null }];
    }
    if (!legacy && rest === '/wiki/read') {
      brain.reads = (brain.reads || 0) + body.addresses.length;
      const out = { pages: [], missing: [], rest: [] };
      let size = 0;
      for (const a of body.addresses) {
        const p = at(a);
        if (!p) out.missing.push(a);
        else if (out.rest.length || (out.pages.length && size + p.body.length > 200_000)) out.rest.push(a);
        else { size += p.body.length; out.pages.push(whole(p)); }
      }
      return [200, out];
    }
    if (rest === '/wiki/pages') {
      const items = [...pages.values()].sort((a, b) => (a.address < b.address ? -1 : 1));
      const from = query.get('cursor') ? items.findIndex((p) => p.address > query.get('cursor')) : 0;
      const part = from < 0 ? [] : items.slice(from, from + 100);
      return [200, { items: part.map(({ address, title, type, status, updatedAt }) => ({ address, title, type, status, updatedAt })), next: from + 100 < items.length ? part.at(-1).address : null }];
    }
    if (rest.startsWith('/pages/')) {
      const p = at(rest.slice('/pages/'.length));
      if (!p) throw fail(404, 'not_found', 'No page');
      return [200, { page: whole(p) }];
    }
    if (method === 'POST' && (rest === '/wiki/write' || rest === '/proposals')) {
      const direct = rest === '/wiki/write';
      if (who.role === 'reader') throw fail(403, 'forbidden', 'Your role does not let you write here.');
      if (direct && !who.direct) throw fail(403, 'wiki_write_not_allowed', 'This key may not write to the wiki.');
      const k = `${token}:${body.requestKey}`;
      const hash = JSON.stringify(body.ops);
      if (body.requestKey && receipts.has(k)) { if (receipts.get(k).hash !== hash) throw fail(409, 'request_key_reused', 'reused'); return [201, receipts.get(k).receipt]; }
      if (!Array.isArray(body.ops) || !body.ops.length || body.ops.length > 50) throw fail(400, 'invalid', 'ops');
      const problems = check(body.ops);
      if (problems.length) throw fail(400, direct ? 'write_invalid' : 'proposal_invalid', `The write has ${problems.length} problems`, { problems });
      const stale = body.ops.map((o, i) => [o, i]).filter(([o]) => o.op === 'edit' && at(o.address) && at(o.address).revision !== o.baseRevision).map(([, i]) => i);
      let receipt;
      if (direct) {
        if (stale.length) throw fail(409, 'page_changed', `"${body.ops[stale[0]].address}" changed since`);
        receipt = { applied: true, revised: apply(body.ops, token) };
      } else {
        const held = body.ops.map((o, i) => ({ op: i, address: o.address, reason: brain.asking ? 'ask_first' : 'protected' })).filter((h) => brain.asking || brain.held.has(h.address));
        const out = new Set([...held.map((h) => h.op), ...stale]);
        const pagesOut = apply(body.ops.filter((_, i) => !out.has(i)), token);
        if (held.length) brain.waiting.push({ ops: held.map((h) => body.ops[h.op]), who: token });
        receipt = { status: 'applied', held, returned: stale.map((op) => ({ op, address: body.ops[op].address, reason: 'stale', currentRevision: at(body.ops[op].address).revision })), pages: pagesOut };
      }
      if (body.requestKey) receipts.set(k, { hash, receipt });
      if (brain.dropAfterWrite > 0) { brain.dropAfterWrite -= 1; throw Object.assign(new Error('drop'), { drop: true }); }
      return [201, receipt];
    }
    throw fail(404, 'no_route', 'Nothing here.');
  }
  /** The person says yes in the browser: where the browser goes next. */
  brain.consent = (page) => {
    const q = new URL(page).searchParams;
    if (!brain.redirects.includes(q.get('redirect_uri')) || q.get('code_challenge_method') !== 'S256') throw new Error('bad authorize');
    brain.grant = { code: 'the-code', challenge: q.get('code_challenge'), redirect: q.get('redirect_uri') };
    return `${q.get('redirect_uri')}?${new URLSearchParams({ code: 'the-code', state: q.get('state'), iss: brain.issuer || brain.url })}`;
  };
  brain.token = (b) => {
    const g = brain.grant;
    if (g && b.grant_type === 'authorization_code' && b.code === g.code && b.redirect_uri === g.redirect && createHash('sha256').update(b.code_verifier).digest('base64url') === g.challenge) {
      keys.set('oauth-access', { role: 'curator', direct: true });
      return [200, { access_token: 'oauth-access', refresh_token: 'oauth-refresh', expires_in: 600 }];
    }
    throw Object.assign(new Error('x'), { status: 400, body: { error: 'invalid_grant', error_description: 'unknown' } });
  };
  brain.approve = () => { for (const p of brain.waiting.splice(0)) apply(p.ops, p.who); };
  /** What a person does in the web. */
  brain.edit = (address, change) => { const p = at(address); Object.assign(p, change); p.revision += 1; p.updatedAt = tick(); };
  brain.create = (op) => apply([{ op: 'create', type: 'topic', title: op.address, summary: '', body: '', ...op }], 'web');
  brain.move = (from, to) => apply([{ op: 'move', address: from, to }], 'web');
  brain.page = at;
  brain.key = (name) => name;
  brain.addKey = (name, o) => keys.set(name, o);
  brain.list = () => [...pages.values()];
  brain.protect = (address) => brain.held.add(address);
  brain.askFirst = () => { brain.asking = true; };
  brain.proposals = () => brain.waiting;
  /** A purge of the current revision: the text changes, the revision does not. */
  brain.rewrite = (address, body) => { const p = at(address); p.body = body; p.updatedAt = tick(); };
  brain.purge = (address) => { const p = at(address); pages.delete(p.id); for (const [a, id] of addresses) if (id === p.id) addresses.delete(a); };

  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const u = new URL(req.url, 'http://x');
      const token = (req.headers.authorization || '').replace(/^Bearer /, '');
      log.push({ method: req.method, path: u.pathname, token });
      if (brain.down) { req.socket.destroy(); return; }
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        if (brain.before) await brain.before(req.method, u.pathname);
        if (raw.length > 1_048_576) throw fail(413, 'too_large', 'Too large');
        if (brain.failNext.length) throw brain.failNext.shift();
        const body = !raw ? {} : (req.headers['content-type'] || '').includes('urlencoded') ? Object.fromEntries(new URLSearchParams(raw)) : JSON.parse(raw);
        const [status, data] = handle(req.method, u.pathname, u.searchParams, body, token);
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(data));
      } catch (e) {
        if (e.drop) { req.socket.destroy(); return; }
        res.writeHead(e.status || 500, { 'content-type': 'application/json', ...(e.headers || {}) });
        res.end(JSON.stringify(e.body || { error: { code: 'fake', message: e.stack } }));
      }
    });
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  brain.url = `http://127.0.0.1:${server.address().port}`;
  brain.fail = fail;
  brain.close = () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
  return brain;
}
