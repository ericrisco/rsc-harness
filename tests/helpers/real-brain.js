// The same handle as `fake-brain.js`, over a real RSC Brain with its PostgreSQL. For the suite and the
// certification, on a machine that has both: RSC_BRAIN_LAB=<a checkout of rsc-brain, installed> and
// RSC_BRAIN_PG_URL=<a throwaway PostgreSQL>. A small proxy in front counts, cuts and drops requests.
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function realBrain({ slug = 'lab', limits = false } = {}) {
  const { world } = await import(pathToFileURL(join(process.env.RSC_BRAIN_LAB, 'test/helpers/world.ts')).href);
  const w = await world();
  Object.defineProperty(w, 'now', { get: () => new Date(), set() {} });
  const boss = await w.person('Curator');
  const web = await w.web(boss.id);
  const ask = async (method, path, body) => {
    const r = await w.callWeb(web, method, path, body);
    if (r.status >= 300) throw new Error(`${method} ${path}: ${r.status} ${r.text}`);
    return r.body;
  };
  await w.call(boss.key, 'POST', '/v1/brains', { slug, name: 'Lab' });
  const base = `/v1/brains/${slug}`;
  const keys = new Map();
  const grant = async (secret) => {
    const row = await w.db.one('SELECT id FROM credentials WHERE last4 = $1 ORDER BY created_at DESC LIMIT 1', [secret.slice(-4)]);
    await ask('PUT', `${base}/wiki/writers/${row.id}`);
  };
  // The suite asks far more per minute than a person: it measures the sync, not the limit.
  const unlimited = async () => limits || w.db.query('UPDATE credentials SET rate_limit = 100000').catch(() => {});
  keys.set('owner', boss.key);
  await grant(boss.key);
  await unlimited();

  const brain = {
    slug, w, down: false, dropAfterWrite: 0, log: [], failNext: [],
    key: (name) => keys.get(name),
    async addKey(name, { role, direct }) {
      const p = await w.person(name);
      await w.member(slug, p.id, role === 'editor' ? 'contributor' : role);
      keys.set(name, p.key);
      if (direct) await grant(p.key);
      await unlimited();
    },
    page: async (address) => { const r = await w.call(boss.key, 'GET', `${base}/pages/${address}`); return r.status === 200 ? r.body.page : undefined; },
    list: async () => (await w.call(boss.key, 'GET', `${base}/wiki/index`)).body.items,
    async op(op) { await ask('GET', base); const r = await w.call(boss.key, 'POST', `${base}/wiki/write`, { title: 'Web', reason: 'web', ops: [{ reason: 'web', ...op }] }); if (r.status !== 201) throw new Error(r.text); },
    async edit(address, change) {
      const { status, ...rest } = change;
      if (Object.keys(rest).length) await brain.op({ op: 'edit', address, baseRevision: (await brain.page(address)).revision, ...rest });
      if (status) await brain.op({ op: 'status', address, status });
    },
    create: (o) => brain.op({ op: 'create', type: 'topic', title: o.address, summary: '', body: '', sources: [{ url: 'https://example.com' }], ...o }),
    move: (address, to) => brain.op({ op: 'move', address, to }),
    protect: (address) => ask('PUT', `${base}/protection/${address}`, { protected: true }),
    askFirst: () => w.db.query(`INSERT INTO wiki_settings (brain_id, write_mode) SELECT id, 'ask_first' FROM brains WHERE slug = $1 ON CONFLICT (brain_id) DO UPDATE SET write_mode = 'ask_first'`, [slug]),
    proposals: async () => (await ask('GET', `${base}/proposals?status=pending`)).items,
    async approve() { for (const p of await brain.proposals()) { const r = await ask('GET', `/v1/proposals/${p.id}/review`); await ask('POST', `/v1/proposals/${p.id}/approve`, { fingerprint: r.fingerprint }); } },
  };
  const target = new URL(w.base);
  const proxy = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const path = new URL(req.url, 'http://x').pathname;
      brain.log.push({ method: req.method, path });
      if (brain.down) { req.socket.destroy(); return; }
      try { if (brain.before) await brain.before(req.method, path); } catch { req.socket.destroy(); return; }
      const up = request({ host: target.hostname, port: target.port, method: req.method, path: req.url, headers: { ...req.headers, host: target.host } }, (r) => {
        if (brain.dropAfterWrite > 0 && path.endsWith('/wiki/write')) { brain.dropAfterWrite -= 1; r.resume(); r.on('end', () => req.socket.destroy()); return; }
        res.writeHead(r.statusCode, r.headers);
        r.pipe(res);
      });
      up.on('error', () => req.socket.destroy());
      up.end(Buffer.concat(chunks));
    });
  });
  await new Promise((r) => { proxy.listen(0, '127.0.0.1', r); });
  brain.url = `http://127.0.0.1:${proxy.address().port}`;
  brain.close = async () => { proxy.closeAllConnections?.(); await new Promise((r) => { proxy.close(r); }); await w.close(); };
  return brain;
}
