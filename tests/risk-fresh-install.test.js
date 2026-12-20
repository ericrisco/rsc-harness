import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from './helpers/scratch.js';
import { join } from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';

// F12 (E2E 2026-12-19, «Álex»): right after onboarding, the first `rsc risk` on a two-test endpoint
// said tier 2 — harness, secrets, three reviewers, «write the spec now» — because the harness files
// rsc had just written were not committed yet, and `01-TOOLS/_TEMPLATE/.env.example` read as a secret.

const ROOT = new URL('..', import.meta.url).pathname;
const CLI = join(ROOT, 'scripts/rsc.js');
const env = { ...process.env, RSC_NO_UPDATE_CHECK: '1' };
const run = (cwd, args) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', input: '', env });
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** Álex's project before rsc: a three-endpoint TypeScript API, under git, one commit. */
function tasksApi() {
  const cwd = mkdtempSync(join(tmpdir(), 'rsc-newcomer-'));
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({
    name: 'tasks-api', type: 'module', scripts: { test: 'node --test' },
    dependencies: { express: '^5.0.0' }, devDependencies: { typescript: '^5.6.0', tsx: '^4.0.0' },
  }));
  writeFileSync(join(cwd, 'tsconfig.json'), '{"compilerOptions":{"strict":true}}');
  mkdirSync(join(cwd, 'src'));
  writeFileSync(join(cwd, 'src', 'app.ts'), 'export const app = 1;\n');
  mkdirSync(join(cwd, 'test'));
  writeFileSync(join(cwd, 'test', 'app.test.ts'), 'import "../src/app";\n');
  writeFileSync(join(cwd, 'README.md'), '# tasks-api\n');
  writeFileSync(join(cwd, '.gitignore'), 'node_modules/\n');
  git(cwd, 'init', '-q', '-b', 'main');
  git(cwd, 'config', 'user.name', 'Alex');
  git(cwd, 'config', 'user.email', 'alex@example.com');
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', 'init tasks-api');
  return cwd;
}

const ARGS = ['onboard', '--technical-level', 'technical', '--project-kind', 'software', '--goal', 'Small tasks API',
  '--software-scope', 'small', '--workflow', 'main', '--target', 'claude'];

function onboarded() {
  const cwd = tasksApi();
  const preview = run(cwd, ARGS);
  const id = /--accept-plan ([a-f0-9]{64})/.exec(preview.stdout)?.[1];
  assert.ok(id, preview.stdout + preview.stderr);
  const applied = run(cwd, [...ARGS, '--accept-plan', id]);
  assert.match(applied.stdout, /RSC_ONBOARDING_READY/, applied.stdout + applied.stderr);
  return { cwd, preview, applied };
}

test('F12 · the first rsc risk names the uncommitted harness as the cause of tier 2, and the change alone', () => {
  const { cwd, applied } = onboarded();
  writeFileSync(join(cwd, 'src', 'app.ts'), 'export const app = 2;\nexport const tasks = [];\n');
  const out = run(cwd, ['risk']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /^tier 2$/m);
  assert.match(out.stdout, /^why tier 2: harness in \.claude\//m);
  assert.match(out.stdout, /harness not committed: .*your change alone is tier 1\. Commit the harness files first/);
  assert.doesNotMatch(out.stdout, /Write it now, before more code/, 'no spec demanded for a harness that is only uncommitted');
  const json = JSON.parse(run(cwd, ['risk', '--json']).stdout);
  assert.equal(json.uncommittedHarness.onlyCause, true);
  assert.equal(json.uncommittedHarness.tierWithout, 1);

  // Committed on their own, as step 1 says: the change reads as what it is.
  const command = /git add ([^\n]*?) && git commit/.exec(applied.stdout)?.[1];
  git(cwd, 'add', ...command.split(' '));
  git(cwd, 'commit', '-q', '-m', 'add the rsc harness');
  const after = run(cwd, ['risk']).stdout;
  assert.match(after, /^tier 1$/m, after);
  assert.doesNotMatch(after, /harness not committed/);
});

test('F12 · an uncommitted harness never hides a real tier-2 change', () => {
  const { cwd } = onboarded();
  mkdirSync(join(cwd, 'migrations'));
  writeFileSync(join(cwd, 'migrations', '001.sql'), 'create table t (id int);\n');
  const out = run(cwd, ['risk']).stdout;
  assert.match(out, /^tier 2$/m);
  assert.match(out, /harness not committed: \d+ of these files are the rsc install/);
  assert.match(out, /escalate: asdd/, 'the migration still asks for its spec');
});

test('F12 · an .env.example template is not a secret by name; a real .env and a key inside a template are', async () => {
  const { classifyRisk, classifyChange } = await import('../targets/sello.mjs');
  for (const p of ['01-TOOLS/_TEMPLATE/.env.example', '.env.sample', 'config/.env.template']) {
    assert.notEqual(classifyRisk([p]).classes[p], 'secrets', p);
  }
  for (const p of ['.env', '.env.local', '.env.production', 'docs/.env']) assert.equal(classifyRisk([p]).classes[p], 'secrets', p);
  assert.equal(classifyChange(['.env.example'], { '.env.example': 'STRIPE=' + 'sk_' + 'live_' + '0123456789abcdefABCD' }).tier, 2);
});
