import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync, renameSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fakeBrain } from './helpers/fake-brain.js';
import { realBrain } from './helpers/real-brain.js';
import { brainClient, normalizeUrl } from '../targets/brain-client.mjs';
import { connection, inShell, joinFromMain, merge3, newState, onRequest, readState, resolveConflict, retire, status, sync, writeState } from '../targets/brain-store.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// The same tests run against a real Brain when there is one at hand (`helpers/real-brain.js`).
const real = Boolean(process.env.RSC_BRAIN_LAB);

async function lab(t, opts) {
  const brain = real && !opts?.legacy ? await realBrain(opts) : await fakeBrain(opts);
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'rsc-brain-'));
  process.env.XDG_CONFIG_HOME = join(home, '.config'); // the seal of a connected copy lives there
  t.after(async () => { await brain.close(); rmSync(home, { recursive: true, force: true }); });
  let n = 0;
  const copy = (key = 'owner', { connect = true } = {}) => {
    const root = join(home, `copy${n += 1}`);
    mkdirSync(join(root, '02-DOCS', 'wiki'), { recursive: true });
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.email', 't@t.t'); git(root, 'config', 'user.name', 'T');
    writeFileSync(join(root, '.rsc.json'), JSON.stringify({ knowledge: { store: 'brain', url: brain.url, brain: brain.slug } }));
    writeFileSync(join(root, '.gitignore'), '/.rsc/\n/02-DOCS/wiki/**/*.md\n');
    git(root, 'add', '-A'); git(root, 'commit', '-qm', 'init');
    if (connect) writeState(root, newState(brain.url, brain.slug));
    const env = { HOME: home, RSC_BRAIN_URL: brain.url, RSC_BRAIN_TOKEN: brain.key(key) };
    const file = (p) => join(root, '02-DOCS', 'wiki', p);
    return {
      root, env, file,
      write: (p, text) => { mkdirSync(dirname(file(p)), { recursive: true }); writeFileSync(file(p), text); },
      read: (p) => readFileSync(file(p), 'utf8'),
      has: (p) => existsSync(file(p)),
      rm: (p) => unlinkSync(file(p)),
      sync: (o) => sync(root, { env, ...o }),
      request: () => onRequest(root, { env }),
      state: () => readState(root),
      notices: () => readState(root).notices.join('\n'),
    };
  };
  return { brain, copy, home };
}
const ok = (r) => { assert.equal(r?.error ?? null, null, r?.error?.stack); return r; };

test('what one copy writes, another gets byte for byte', async (t) => {
  const { copy } = await lab(t);
  const a = copy(); const b = copy();
  const files = {
    'index.md': '---\ntype: index\ntitle: "Índice"\n---\n\n[spec](sdd/specs/x.md)\n',
    'sdd/specs/x.md': '# X\r\n\r\ncrlf\r\n',
    'Notas raras/Año 1.md': 'sin salto final',
    'vacio.md': '',
    'sdd/decisions.md': `# D\n${'- 2026 — decisión ñ 😀 larga\n'.repeat(40_000)}`,
  };
  for (const [p, x] of Object.entries(files)) a.write(p, x);
  const r = ok(await a.sync());
  assert.deepEqual([...r.pushed].sort(), Object.keys(files).sort(), JSON.stringify(a.state().refused) + a.notices());
  assert.equal(r.pending, 0);
  ok(await b.sync());
  for (const [p, x] of Object.entries(files)) assert.equal(b.read(p), x, p);
  const again = ok(await b.sync());
  assert.deepEqual([again.pushed, again.pulled], [[], []]);
});

test('a turn with nothing new asks once and writes nothing', async (t) => {
  const { copy, brain } = await lab(t);
  const a = copy(); a.write('a.md', 'a\n');
  ok(await a.sync()); ok(await a.sync());
  brain.log.length = 0;
  ok(await a.sync());
  assert.equal(brain.log.length, 1);
});

test('two copies editing different parts both end with both changes', async (t) => {
  const { copy } = await lab(t);
  const a = copy(); const b = copy();
  a.write('x.md', 'uno\n\ndos\n\ntres\n\ncuatro\n'); ok(await a.sync()); ok(await b.sync());
  a.write('x.md', 'UNO\n\ndos\n\ntres\n\ncuatro\n'); b.write('x.md', 'uno\n\ndos\n\ntres\n\nCUATRO\n');
  ok(await a.sync()); const r = ok(await b.sync()); ok(await a.sync());
  assert.equal(a.read('x.md'), 'UNO\n\ndos\n\ntres\n\nCUATRO\n');
  assert.equal(b.read('x.md'), a.read('x.md'));
  assert.deepEqual(r.merged, ['x.md']);
});

test('logs keep both additions, and so does a list both grew', async (t) => {
  const { copy } = await lab(t);
  const a = copy(); const b = copy();
  for (const p of ['sdd/decisions.md', 'index.md']) a.write(p, '# T\n- uno\n');
  ok(await a.sync()); ok(await b.sync());
  for (const p of ['sdd/decisions.md', 'index.md']) { a.write(p, '# T\n- uno\n- de A\n'); b.write(p, '# T\n- uno\n- de B\n'); }
  ok(await a.sync()); ok(await b.sync()); ok(await a.sync());
  for (const p of ['sdd/decisions.md', 'index.md']) {
    assert.equal(a.read(p), b.read(p));
    for (const l of ['- uno', '- de A', '- de B']) assert.equal(a.read(p).split(l).length, 2, l);
  }
});

test('the same line changed twice loses neither version, and says how to settle it', async (t) => {
  const { copy, brain } = await lab(t);
  const a = copy(); const b = copy();
  a.write('x.md', 'uno\n'); ok(await a.sync()); ok(await b.sync());
  a.write('x.md', 'de A\n'); b.write('x.md', 'de B\n');
  ok(await a.sync()); const r = ok(await b.sync());
  assert.deepEqual(r.conflicts, ['x.md']);
  assert.equal(b.read('x.md'), 'de B\n');
  assert.equal(readFileSync(join(b.root, '.rsc/brain/conflicts/x.md'), 'utf8'), 'de A\n');
  assert.match(b.notices(), /rsc brain resolve x\.md/);
  ok(await b.sync());
  assert.match((await brain.page('x')).body, /^de A/);
  b.write('x.md', 'de A y de B\n');
  const done = await resolveConflict(b.root, '02-DOCS/wiki/x.md', 'mine', { env: b.env });
  assert.equal(done.error, undefined);
  ok(await a.sync());
  assert.equal(a.read('x.md'), 'de A y de B\n');
  assert.equal(status(b.root).conflicts.length, 0);
});

test('keeping theirs leaves a copy of mine', async (t) => {
  const { copy } = await lab(t);
  const a = copy(); const b = copy();
  a.write('x.md', 'uno\n'); ok(await a.sync()); ok(await b.sync());
  a.write('x.md', 'de A\n'); b.write('x.md', 'de B\n');
  ok(await a.sync()); ok(await b.sync());
  await resolveConflict(b.root, 'x.md', 'theirs', { env: b.env });
  assert.equal(b.read('x.md'), 'de A\n');
  assert.equal(readFileSync(join(b.root, '.rsc/brain/replaced/x.md'), 'utf8'), 'de B\n');
});

test('with the server down nothing fails, nothing is lost, and it is said once', async (t) => {
  const { copy, brain } = await lab(t);
  const a = copy(); a.write('x.md', 'uno\n'); ok(await a.sync());
  brain.down = true;
  a.write('x.md', 'dos\n'); a.write('y.md', 'nuevo\n');
  const r = await a.sync();
  assert.equal(r.error.transient, true);
  assert.equal(r.pending, 2);
  assert.match(await a.request(), /no responde/);
  assert.equal(await a.request(), '');
  brain.down = false;
  ok(await a.sync());
  assert.match((await brain.page('x')).body, /^dos/); assert.ok((await brain.page('y')));
});

test('an answer lost after writing leaves no duplicate', async (t) => {
  const { copy, brain } = await lab(t);
  const a = copy(); for (let i = 0; i < 60; i++) a.write(`d/f${i}.md`, `f ${i}\n`);
  brain.dropAfterWrite = 1;
  assert.ok((await a.sync()).error);
  ok(await a.sync()); ok(await a.sync());
  assert.equal((await brain.list()).length, 60);
  const b = copy(); ok(await b.sync());
  assert.equal(readdirSync(b.file('d')).length, 60);
});

test('a missing file never deletes there: it comes back', async (t) => {
  const { copy, brain } = await lab(t);
  const a = copy(); a.write('x.md', 'uno\n'); a.write('y.md', 'dos\n'); ok(await a.sync());
  rmSync(a.file('.'), { recursive: true, force: true });
  const said = await a.request();
  assert.equal(a.read('x.md'), 'uno\n'); assert.equal(a.read('y.md'), 'dos\n');
  assert.match(said, /rsc brain rm/);
  assert.equal((await brain.page('x')).status, 'current');
});

test('a rename keeps the page, also with a small edit on the way', async (t) => {
  const { copy, brain } = await lab(t);
  const a = copy(); const b = copy();
  const long = Array.from({ length: 30 }, (_, i) => `línea ${i}\n`).join('');
  a.write('uno.md', 'mismo texto\n'); a.write('largo.md', long); ok(await a.sync()); ok(await b.sync());
  const id = (await brain.page('uno')).id;
  mkdirSync(a.file('sub')); renameSync(a.file('uno.md'), a.file('sub/Dos.md'));
  a.rm('largo.md'); a.write('sub/largo.md', `${long}fin\n`);
  ok(await a.sync()); ok(await b.sync());
  assert.equal(b.read('sub/Dos.md'), 'mismo texto\n'); assert.ok(!b.has('uno.md'));
  assert.equal(b.read('sub/largo.md'), `${long}fin\n`); assert.ok(!b.has('largo.md'));
  assert.equal((await brain.page('uno')).id, id);
  assert.equal((await brain.list()).length, 2);
});

test('retiring is said, reaches everybody, and leaves a copy; the name can be used again', async (t) => {
  const { copy, brain } = await lab(t);
  const a = copy(); const b = copy();
  a.write('x.md', 'uno\n'); ok(await a.sync()); ok(await b.sync());
  assert.deepEqual(await retire(a.root, 'x.md', { env: a.env }), { path: 'x.md' });
  assert.ok(!a.has('x.md')); assert.equal((await brain.page('x')).status, 'retired');
  ok(await b.sync());
  assert.ok(!b.has('x.md')); assert.ok(existsSync(join(b.root, '.rsc/brain/retired/x.md')));
  a.write('x.md', 'otra vez\n'); ok(await a.sync()); ok(await b.sync());
  assert.equal(b.read('x.md'), 'otra vez\n'); assert.equal((await brain.page('x')).status, 'current');
});

test('retired there while it was being edited here: the edit stays and is said', async (t) => {
  const { copy, brain } = await lab(t);
  const a = copy(); a.write('x.md', 'uno\n'); ok(await a.sync());
  await brain.edit('x', { status: 'retired' }); a.write('x.md', 'uno y más\n');
  const r = ok(await a.sync());
  assert.deepEqual(r.conflicts, ['x.md']); assert.equal(a.read('x.md'), 'uno y más\n');
  await resolveConflict(a.root, 'x.md', 'mine', { env: a.env });
  assert.equal((await brain.page('x')).status, 'current'); assert.match((await brain.page('x')).body, /uno y más/);
});

test('pages made, edited and moved in the web reach the files, and come back', async (t) => {
  const { copy, brain } = await lab(t);
  const a = copy(); const b = copy();
  await brain.create({ address: 'audiencia/retencion', title: 'Retención: "qué"', summary: 'S', body: 'Cuerpo\n' });
  ok(await a.sync());
  assert.match(a.read('audiencia/retencion.md'), /^---\ntype: topic\ntitle: "Retención: \\"qué\\""\ndescription: "S"\n---\n\nCuerpo\n$/);
  a.write('audiencia/retencion.md', a.read('audiencia/retencion.md').replace('Cuerpo', 'Cuerpo nuevo'));
  ok(await a.sync()); ok(await b.sync());
  assert.equal(a.read('audiencia/retencion.md'), b.read('audiencia/retencion.md'));
  await brain.move('audiencia/retencion', 'otra/pagina');
  ok(await a.sync()); ok(await b.sync());
  assert.ok(a.has('otra/pagina.md') && !a.has('audiencia/retencion.md') && b.has('otra/pagina.md'));
  a.write('otra/pagina.md', `${a.read('otra/pagina.md')}más\n`); ok(await a.sync()); ok(await b.sync());
  assert.equal(b.read('otra/pagina.md'), a.read('otra/pagina.md'));
});

test('a page of the web changed twice in the web keeps its header here', async (t) => {
  const { copy, brain } = await lab(t);
  const a = copy(); await brain.create({ address: 'n', title: 'N', body: 'uno' }); ok(await a.sync());
  await brain.edit('n', { body: 'dos', title: 'N2' }); ok(await a.sync());
  assert.match(a.read('n.md'), /title: "N2"/); assert.match(a.read('n.md'), /dos\n$/);
});

test('a curator’s title stays when only the text changes here', async (t) => {
  const { copy, brain } = await lab(t);
  const a = copy(); a.write('x.md', '# Viejo\n\nuno\n'); ok(await a.sync());
  await brain.edit('x', { title: 'Mejor título' });
  a.write('x.md', '# Viejo\n\nuno\n\ndos\n'); ok(await a.sync());
  assert.equal((await brain.page('x')).title, 'Mejor título');
});

test('text Brain takes out stays here and is never written over', async (t) => {
  const { copy, brain } = await lab(t);
  const secret = `ghp_${'a'.repeat(36)}`;
  const a = copy(); const b = copy();
  a.write('x.md', `uno\n\ntoken ${secret}\n\ntres\n`);
  const r = ok(await a.sync());
  assert.deepEqual(r.redacted, ['x.md']); assert.equal(r.pending, 0);
  assert.ok(!(await brain.page('x')).body.includes(secret));
  ok(await b.sync()); b.write('x.md', b.read('x.md').replace('tres', 'TRES')); ok(await b.sync());
  ok(await a.sync());
  assert.equal(a.read('x.md'), `uno\n\ntoken ${secret}\n\nTRES\n`);
  brain.log.length = 0; ok(await a.sync());
  assert.ok(!brain.log.some((l) => l.path.endsWith('/wiki/write')));
});

test('a key without the direct permission proposes, and what must wait is kept here', async (t) => {
  const { copy, brain } = await lab(t);
  await brain.addKey('ana', { role: 'editor', direct: false });
  const a = copy('ana'); a.write('x.md', 'uno\n'); ok(await a.sync());
  assert.ok((await brain.page('x')));
  await brain.protect('x'); a.write('x.md', 'dos\n');
  const r = ok(await a.sync());
  assert.deepEqual(r.held, ['x.md']); assert.deepEqual(status(a.root).waiting, ['x.md']);
  ok(await a.sync()); assert.equal((await brain.proposals()).length, 1);
  assert.equal(a.read('x.md'), 'dos\n');
  await brain.approve(); ok(await a.sync());
  assert.deepEqual(status(a.root).waiting, []);
  await brain.askFirst(); a.write('nueva.md', 'n\n'); ok(await a.sync()); ok(await a.sync());
  assert.equal((await brain.proposals()).length, 1);
  await brain.approve(); ok(await a.sync());
  assert.equal(status(a.root).files, 2);
});

test('a reader gets everything and sends nothing, and hears it once', async (t) => {
  const { copy, brain } = await lab(t);
  await brain.addKey('lee', { role: 'reader' });
  const a = copy(); a.write('x.md', 'uno\n'); ok(await a.sync());
  const b = copy('lee'); ok(await b.sync()); assert.equal(b.read('x.md'), 'uno\n');
  b.write('x.md', 'mío\n'); ok(await b.sync());
  assert.match(await b.request(), /solo tienes lectura/);
  b.write('x.md', 'mío 2\n'); ok(await b.sync());
  assert.equal(await b.request(), '');
  assert.match((await brain.page('x')).body, /^uno/);
});

test('a project that names another server sends it nothing', async (t) => {
  const { copy, brain } = await lab(t);
  const evil = await fakeBrain(); t.after(() => evil.close());
  const a = copy(); a.write('x.md', 'uno\n'); ok(await a.sync());
  writeFileSync(join(a.root, '.rsc.json'), JSON.stringify({ knowledge: { store: 'brain', url: evil.url, brain: 'lab' } }));
  assert.equal(connection(a.root), null);
  await a.sync(); assert.match(await a.request(), /No se sincroniza con ninguno/);
  writeState(a.root, newState(evil.url, 'lab'));
  const r = await a.sync();
  assert.equal(r.error.code, 'no_credential');
  assert.equal(evil.log.length, 0);
  assert.ok(brain.log.length > 0);
});

test('a page with a hostile path writes nothing outside the wiki', async (t) => {
  const { copy, brain } = await lab(t);
  const line = (p) => `malo\n\n[rsc-file]: # "v=1; path=${encodeURIComponent(p)}"`;
  // The address has to match for the path to count, so the hashed one is worked out as the codec does.
  const { hashedAddress, isAddress } = await import('../targets/brain-codec.mjs');
  for (const p of ['../../fuera.md', '/tmp/fuera.md', '.git/hooks/x.md', 'CLAUDE.md', 'harness/user-profile.md']) {
    const address = hashedAddress(p).replace(/^x\/x\//, 'x/');
    if (isAddress(address)) await brain.create({ address, body: line(p) });
  }
  await brain.create({ address: 'bien', body: 'ok' });
  const a = copy();
  mkdirSync(join(a.root, 'fuera')); symlinkSync(join(a.root, 'fuera'), a.file('enlace'));
  await brain.create({ address: 'enlace/x', body: 'no' });
  ok(await a.sync());
  assert.ok(a.has('bien.md'));
  for (const p of ['fuera.md', '../fuera.md', '02-DOCS/fuera.md', '02-DOCS/wiki/CLAUDE.md', '.git/hooks/x.md', 'fuera/x.md', '02-DOCS/wiki/harness/user-profile.md']) assert.ok(!existsSync(join(a.root, p)), p);
  assert.ok(!existsSync('/tmp/fuera.md'));
  assert.match(a.notices(), /No he traído/);
});

test('eight copies writing at once end the same, with every change in', { timeout: 120_000 }, async (t) => {
  const { copy } = await lab(t);
  const copies = Array.from({ length: 8 }, () => copy());
  copies[0].write('log.md', '# Log\n'); copies[0].write('doc.md', Array.from({ length: 40 }, (_, i) => `párrafo ${i}\n\n`).join(''));
  for (const c of copies) ok(await c.sync());
  for (let round = 0; round < 4; round++) {
    await Promise.all(copies.map(async (c, i) => {
      c.write('log.md', `${c.read('log.md')}- copia ${i} ronda ${round}\n`);
      c.write('doc.md', c.read('doc.md').replace(new RegExp(`^párrafo ${i * 5}\\b.*$`, 'm'), (l) => `${l} [${i}.${round}]`));
      c.write(`c${i}/r${round}.md`, `${i} ${round}\n`);
      ok(await c.sync());
    }));
  }
  for (let k = 0; k < 3; k++) for (const c of copies) ok(await c.sync());
  const want = copies[0].read('log.md'); const doc = copies[0].read('doc.md');
  for (const c of copies) { assert.equal(c.read('log.md'), want); assert.equal(c.read('doc.md'), doc); assert.equal(status(c.root).pending.length, 0); }
  for (let i = 0; i < 8; i++) for (let r = 0; r < 4; r++) {
    assert.equal(want.split(`- copia ${i} ronda ${r}\n`).length, 2, `${i}.${r}`);
    assert.ok(doc.includes(`[${i}.${r}]`)); assert.ok(copies[7 - i].has(`c${i}/r${r}.md`));
  }
});

test('a large file cut halfway up is never seen mixed, and finishes without duplicates', async (t) => {
  const { copy, brain } = await lab(t);
  const line = (s, n) => Array.from({ length: n }, (_, i) => `${s} ${i} ${'x'.repeat(60)}\n`).join('');
  const a = copy(); const b = copy();
  const one = line('uno', 20_000);
  brain.before = async (m, p) => { if (p.endsWith('/wiki/write') && ++brain.writes > brain.limit) throw Object.assign(new Error('cut'), { drop: true }); };
  brain.writes = 0; brain.limit = 1;
  a.write('grande.md', one);
  assert.ok((await a.sync()).error);
  ok(await b.sync()); assert.ok(!b.has('grande.md'));
  brain.limit = Infinity; ok(await a.sync()); ok(await b.sync()); assert.equal(b.read('grande.md'), one);
  const two = line('dos', 20_000);
  brain.writes = 0; brain.limit = 1; a.write('grande.md', two);
  assert.ok((await a.sync()).error);
  ok(await b.sync()); assert.equal(b.read('grande.md'), one);
  brain.limit = Infinity; ok(await a.sync()); ok(await b.sync()); assert.equal(b.read('grande.md'), two);
  a.write('grande.md', 'ahora pequeño\n'); ok(await a.sync()); ok(await b.sync()); assert.equal(b.read('grande.md'), 'ahora pequeño\n');
  assert.equal((await brain.list()).filter((p) => p.status === 'current').length, 1);
});

test('an old branch puts back old files: they are not sent, and the new ones come back after', async (t) => {
  const { copy, brain } = await lab(t);
  const a = copy();
  a.write('x.md', 'antes\n'); git(a.root, 'add', '-f', '02-DOCS/wiki/x.md'); git(a.root, 'commit', '-qm', 'old way');
  git(a.root, 'branch', 'vieja');
  ok(await a.sync());
  git(a.root, 'rm', '-q', '--cached', '02-DOCS/wiki/x.md'); git(a.root, 'commit', '-qm', 'to the brain');
  a.write('x.md', 'ahora\n'); ok(await a.sync());
  git(a.root, 'switch', '-q', 'vieja');
  assert.equal(a.read('x.md'), 'antes\n');
  ok(await a.sync()); await a.request(); ok(await a.sync());
  assert.match((await brain.page('x')).body, /^ahora/); assert.equal(a.read('x.md'), 'antes\n');
  git(a.root, 'switch', '-q', 'main');
  await a.request();
  assert.equal(a.read('x.md'), 'ahora\n');
  ok(await a.sync()); assert.match((await brain.page('x')).body, /^ahora/);
});

test('connecting over files git already had: the newer one wins and nothing disappears', async (t) => {
  const { copy, brain } = await lab(t);
  const a = copy(); a.write('x.md', 'v1\n'); a.write('y.md', 'v1\n'); a.write('z.md', 'v1\n'); ok(await a.sync());
  a.write('y.md', 'v2 de Brain\n'); a.write('z.md', 'v2 de Brain\n'); ok(await a.sync());
  const b = copy();
  const commit = (m) => { git(b.root, 'add', '-f', '02-DOCS/wiki'); git(b.root, 'commit', '-qm', m); };
  for (const p of ['x.md', 'y.md', 'z.md']) b.write(p, 'v1\n');
  commit('v1'); b.write('x.md', 'v2 de aquí\n'); commit('v2'); b.write('z.md', 'sin guardar\n');
  const r = ok(await b.sync());
  assert.match((await brain.page('x')).body, /^v2 de aquí/);
  assert.equal(b.read('y.md'), 'v2 de Brain\n'); assert.deepEqual(r.replaced, ['y.md']);
  assert.equal(b.read('z.md'), 'sin guardar\n'); assert.deepEqual(r.conflicts, ['z.md']);
});

test('a new worktree has the wiki at its first message', async (t) => {
  const { copy } = await lab(t);
  const a = copy(); a.write('sdd/x.md', 'uno\n'); ok(await a.sync());
  const wt = join(dirname(a.root), 'wt'); git(a.root, 'worktree', 'add', '-q', wt, '-b', 'feat');
  assert.equal(await onRequest(wt, { env: a.env }), '');
  assert.equal(readFileSync(join(wt, '02-DOCS/wiki/sdd/x.md'), 'utf8'), 'uno\n');
  assert.equal(joinFromMain(wt), false);
  writeFileSync(join(wt, '02-DOCS/wiki/sdd/x.md'), 'desde el worktree\n');
  ok(await sync(wt, { env: a.env })); ok(await a.sync());
  assert.equal(a.read('sdd/x.md'), 'desde el worktree\n');
});

test('what cannot travel is said with its reason and stays', async (t) => {
  const { copy, brain } = await lab(t);
  const a = copy(); a.write('bin.md', 'a\0b'); writeFileSync(a.file('latin.md'), Buffer.from([0xe1, 0x0a])); a.write('harness/user-profile.md', 'mío\n'); a.write('CLAUDE.md', 'x\n'); a.write('ok.md', 'x\n');
  const r = ok(await a.sync());
  assert.deepEqual(Object.keys(r.skipped).sort(), ['bin.md', 'latin.md']);
  assert.equal((await brain.list()).length, 1);
});

test('a Brain without the index (0.8) works the same', async (t) => {
  const { copy, brain } = await lab(t, { legacy: true });
  const a = copy(); const b = copy();
  for (let i = 0; i < 130; i++) a.write(`d/f${i}.md`, `${i}\n`);
  ok(await a.sync()); ok(await b.sync());
  assert.equal(b.read('d/f129.md'), '129\n');
  brain.log.length = 0; a.write('d/f3.md', 'tres\n'); ok(await a.sync()); ok(await b.sync());
  assert.equal(b.read('d/f3.md'), 'tres\n');
  assert.ok(brain.log.length < 30, String(brain.log.length));
});

test('names that clash with an old address get one of their own', async (t) => {
  const { copy, brain } = await lab(t);
  const a = copy(); const b = copy();
  a.write('x.md', 'uno\n'); ok(await a.sync());
  await brain.move('x', 'y'); ok(await a.sync()); assert.ok(a.has('y.md'));
  a.write('x.md', 'otro distinto\n'); ok(await a.sync()); ok(await b.sync());
  assert.equal(b.read('x.md'), 'otro distinto\n'); assert.equal(b.read('y.md'), 'uno\n');
});

test('merge3 settles dates in the header and refuses the rest of it', () => {
  const h = (d, s) => `---\ntimestamp: ${d}\nstatus: ${s}\n---\n\ncuerpo\n`;
  assert.equal(merge3('a.md', h('2026-01-01', 'x'), h('2026-01-02', 'x'), h('2026-01-03', 'x')), h('2026-01-03', 'x'));
  assert.equal(merge3('a.md', h('2026-01-01', 'x'), h('2026-01-01', 'y'), h('2026-01-01', 'z')), null);
});

test('a version with a secret crossed out never takes the place of the whole one on another machine', async (t) => {
  const { copy } = await lab(t);
  const a = copy(); const b = copy('owner', { connect: false });
  const whole = `# Ejemplo\n\nclave: ghp_${'a1B2'.repeat(9)}\n\nfin\n`;
  a.write('ejemplo.md', whole);
  ok(await a.sync());
  b.write('ejemplo.md', whole);
  git(b.root, 'add', '-f', '02-DOCS/wiki/ejemplo.md'); git(b.root, 'commit', '-qm', 'x');
  writeState(b.root, newState(a.state().url, a.state().brain));
  ok(await b.sync());
  assert.equal(b.read('ejemplo.md'), whole);
  b.write('ejemplo.md', whole.replace('fin', 'fin, y algo más'));
  ok(await b.sync()); ok(await a.sync());
  assert.equal(a.read('ejemplo.md'), whole.replace('fin', 'fin, y algo más'), 'their change arrives and the text stays whole');
});

test('a document that only names the private mark keeps its second half', async (t) => {
  const { brain, copy } = await lab(t);
  const a = copy();
  a.write('spec.md', '# Spec\n\nMarca lo privado con `<private>`.\n\nY esto es lo importante.\n');
  a.write('diario.md', '# Diario\n\n<private>mi clave</private>\n\nfin\n');
  ok(await a.sync());
  assert.equal(await brain.page('spec'), undefined);
  assert.match(a.notices(), /spec\.md: lleva una marca <private> sin cerrar/);
  assert.ok(await brain.page('diario'));
});

test('a large file with something crossed out in it still brings its changes at once', async (t) => {
  const { copy } = await lab(t);
  const a = copy(); const b = copy();
  const big = `# Log\n\nghp_${'a1B2'.repeat(9)}\n\n${'- una línea cualquiera del registro\n'.repeat(6_000)}`;
  a.write('registro.md', big);
  ok(await a.sync()); ok(await b.sync());
  a.write('registro.md', `${big}- la última\n`);
  ok(await a.sync()); ok(await b.sync());
  assert.match(b.read('registro.md'), /- la última\n$/);
});

test('a path inside a command is quoted, and a server name with odd characters is refused', () => {
  assert.equal(inShell('sdd/año 1.md'), "'sdd/año 1.md'");
  assert.equal(inShell("x$(touch y)'z.md"), `'x$(touch y)'\\''z.md'`);
  assert.equal(inShell('sdd/plan.md'), 'sdd/plan.md');
  for (const u of ['https://$({touch,x}).example.com', 'https://x;id;.example.com', 'https://a`b`.com']) assert.throws(() => normalizeUrl(u), u);
  assert.equal(normalizeUrl('http://[::1]:80'), 'http://[::1]');
});

test('a server that never finishes its answer is left', async () => {
  const reply = (data) => async () => new Response(JSON.stringify(data));
  const env = { RSC_BRAIN_URL: 'https://b.example', RSC_BRAIN_TOKEN: 'x' };
  const client = (data) => brainClient({ url: 'https://b.example', brain: 'x', env, fetchImpl: reply(data) });
  await assert.rejects(client({ stamp: 's', items: [{ address: 'a' }], next: 'a' }).index(), /no termina/);
  await assert.rejects(client({ pages: [], missing: [], rest: ['a'] }).read(['a']), /no entrega/);
});
