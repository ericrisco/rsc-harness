// The guards that only show when something goes wrong at the wrong moment. Each test here was written by a
// reviewer who removed one guard and showed what was lost; the test fails without that guard.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeBrain } from './helpers/fake-brain.js';
import { connect, disconnect } from '../scripts/lib/brain-connect.js';
import { identifyPlan, normalizeOnboarding } from '../scripts/lib/onboarding.js';
import { merge3, newState, sync, writeState } from '../targets/brain-store.mjs';

const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' });

async function setup(t, { connected = true } = {}) {
  const brain = await fakeBrain();
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'rsc-brain-evidence-'));
  process.env.XDG_CONFIG_HOME = join(home, '.config');
  t.after(async () => { await brain.close(); rmSync(home, { recursive: true, force: true }); });
  const root = join(home, 'a'); mkdirSync(join(root, '02-DOCS/wiki'), { recursive: true });
  git(root, 'init', '-q', '-b', 'main'); git(root, 'config', 'user.email', 't@t'); git(root, 'config', 'user.name', 't');
  const env = { ...process.env, HOME: home, RSC_BRAIN_URL: brain.url, RSC_BRAIN_TOKEN: 'owner' };
  if (connected) {
    writeFileSync(join(root, '.rsc.json'), JSON.stringify({ knowledge: { store: 'brain', url: brain.url, brain: brain.slug } }));
    writeFileSync(join(root, '.gitignore'), '/.rsc/\n/02-DOCS/wiki/**/*.md\n');
  } else {
    writeFileSync(join(root, '.rsc.json'), JSON.stringify({ version: 1, targets: ['claude'], skills: [], agents: [] }));
    writeFileSync(join(root, '.gitignore'), '/.rsc/\n');
  }
  return { brain, root, env, f: (p) => join(root, '02-DOCS/wiki', p), start: () => { git(root, 'add', '-A'); git(root, 'commit', '-qm', 'i'); if (connected) writeState(root, newState(brain.url, brain.slug)); } };
}

test('CA1: with no answer about the brain, the plan id is the one 4.2.8 gave', () => {
  const plan = normalizeOnboarding({ technicalLevel: 'technical', projectKind: 'operations', goal: 'x', targets: ['claude'] });
  assert.equal(identifyPlan(plan), 'd77e202b6a5b8807ff0efd61621f2042850ba79af0498b478a2b344512bbe4b0');
});

test('a write during the merge is neither overwritten here nor overwrites the web edit there', async (t) => {
  const { brain, root, env, f, start } = await setup(t); start();
  writeFileSync(f('x.md'), 'uno\n\ndos\n\ntres\n');
  assert.equal((await sync(root, { env })).error, null);
  brain.edit('x', { body: brain.page('x').body.replace('uno', 'UNO') });
  writeFileSync(f('x.md'), 'uno\n\ndos\n\nTRES\n');
  const path = process.env.PATH;
  Object.assign(process.env, { RACE_FILE: f('x.md'), RACE_TEXT: 'uno\n\ndos\n\nTRES\n\nAGENTE\n', PATH: `${new URL('./helpers/race-bin', import.meta.url).pathname}:${path}` });
  try { assert.equal((await sync(root, { env: { ...env, ...process.env } })).error, null); } finally { delete process.env.RACE_FILE; process.env.PATH = path; }
  await sync(root, { env });
  assert.ok(existsSync(`${f('x.md')}.done`), 'the merge ran');
  const here = readFileSync(f('x.md'), 'utf8'); const there = brain.page('x').body;
  assert.match(here, /AGENTE/); assert.match(there, /^UNO/); assert.match(there, /AGENTE/);
});

test('a log keeps a correction and an addition; the same addition on both sides is there once', () => {
  assert.equal(merge3('sdd/decisions.md', '# D\n- a\n', '# D\n- a (corregida)\n', '# D\n- a\n- b\n'), '# D\n- a (corregida)\n- b\n');
  assert.equal(merge3('notas.md', '# N\n', '# N\nOk.\nY más.\n', '# N\nOk.\n'), '# N\nOk.\nY más.\n');
});

test('two syncs of one copy at once make one page per file', async (t) => {
  const { brain, root, env, f, start } = await setup(t); start();
  writeFileSync(f('x.md'), 'uno\n');
  await Promise.all([sync(root, { env }), sync(root, { env, wait: 5000 })]);
  await sync(root, { env });
  assert.equal(brain.list().length, 1);
});

test('a server that lost some (not all) of the pages takes nothing out of here', async (t) => {
  const { brain, root, env, f, start } = await setup(t); start();
  for (let i = 0; i < 20; i++) writeFileSync(f(`d${i}.md`), `${i}\n`);
  assert.equal((await sync(root, { env })).error, null);
  for (let i = 0; i < 5; i++) brain.purge(`d${i}`);
  assert.equal((await sync(root, { env })).error?.code, 'vanished');
  for (let i = 0; i < 5; i++) assert.ok(existsSync(f(`d${i}.md`)), `d${i}.md`);
});

test('a write retried after a lost answer makes no duplicate', async (t) => {
  const { brain, root, env, f, start } = await setup(t); start();
  for (let i = 0; i < 5; i++) writeFileSync(f(`d${i}.md`), `${i}\n`);
  brain.dropAfterWrite = 1;
  await sync(root, { env, patience: 5000 }); await sync(root, { env });
  assert.equal(brain.list().length, 5);
});

test('going back to local first brings what a teammate sent, and stops on an open conflict', async (t) => {
  const { brain, root, env, f, start } = await setup(t, { connected: false });
  writeFileSync(f('x.md'), 'v1\n'); writeFileSync(f('y.md'), 'y1\n'); start();
  await connect({ cwd: root, url: brain.url, brain: brain.slug, env }); git(root, 'commit', '-qm', 'to brain');
  brain.edit('y', { body: brain.page('y').body.replace('y1', 'y2 de allí') }); writeFileSync(f('y.md'), 'y2 de aquí\n');
  await sync(root, { env });
  await assert.rejects(disconnect({ cwd: root, env }), /choques sin resolver/);
  writeFileSync(f('y.md'), 'y2 de aquí\n');
  execFileSync(process.execPath, [new URL('../scripts/rsc.js', import.meta.url).pathname, 'brain', 'resolve', '02-DOCS/wiki/y.md', '--mine'], { cwd: root, env, stdio: 'ignore' });
  brain.edit('x', { body: brain.page('x').body.replace('v1', 'v2 de otra persona') });
  await disconnect({ cwd: root, env });
  assert.equal(readFileSync(f('x.md'), 'utf8'), 'v2 de otra persona\n');
});
