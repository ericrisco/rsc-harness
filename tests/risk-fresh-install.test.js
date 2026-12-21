import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from './helpers/scratch.js';
import { join } from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';

// F12 (E2E 2026-12-19, «Álex»): right after onboarding, the first `rsc risk` on a two-test endpoint
// said tier 2 — harness, secrets, three reviewers, «write the spec now» — because the harness files
// rsc had just written were not committed yet, and `01-TOOLS/_TEMPLATE/.env.example` read as a secret.
// Round 2 (review): only files byte-for-byte what the package installs may be set aside — never a list
// from the editable .rsc.json, and never by relaxing the secrets row for every .env.example.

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

const installed = (stdout) => stdout.split('\n').filter((l) => l.endsWith('(rsc install)')).map((l) => l.trim().split(/\s+/)[1]);
const STAYS_OUT = (file) => new RegExp(`^ *${file.replaceAll('.', '\\.')} differs from what rsc installed — it is your change and stays out of this commit\\.`, 'm');

test('F12 · the first rsc risk names the uncommitted harness as the cause of tier 2, and the change alone', () => {
  const { cwd } = onboarded();
  writeFileSync(join(cwd, 'src', 'app.ts'), 'export const app = 2;\nexport const tasks = [];\n');
  mkdirSync(join(cwd, '02-DOCS', 'wiki', 'ftd'), { recursive: true });
  writeFileSync(join(cwd, '02-DOCS', 'wiki', 'ftd', 'post-tasks.md'), '# POST /tasks\n');
  const out = run(cwd, ['risk']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /^tier 2$/m);
  assert.match(out.stdout, /^why tier 2: harness in \.claude\//m);
  const files = installed(out.stdout);
  // N03: the count said is the count listed, and the rsc template is install, not a secret of the person.
  assert.match(out.stdout, new RegExp(`the ${files.length} file\\(s\\) marked "rsc install" below`));
  for (const f of ['.claude/settings.json', '.claude/rsc-bootstrap.mjs', '01-TOOLS/_TEMPLATE/.env.example']) assert.ok(files.includes(f), f);
  assert.match(out.stdout, /your change alone is tier 1\. Commit them first, on their own/);
  assert.doesNotMatch(out.stdout, /Write it now, before more code/, 'no spec demanded for a harness that is only uncommitted');
  const json = JSON.parse(run(cwd, ['risk', '--json']).stdout);
  assert.equal(json.uncommittedHarness.onlyCause, true);
  assert.equal(json.uncommittedHarness.tierWithout, 1);

  // N04 / R2-N01: risk repeats the same short command as the next steps; it commits rsc's files only.
  assert.match(out.stdout, /^ {2}npx @ericrisco\/rsc@\d+\.\d+\.\d+\S* commit-harness$/m);
  assert.doesNotMatch(json.uncommittedHarness.gitCommand, /ftd\/post-tasks\.md|src\/app\.ts/);
  assert.equal(run(cwd, ['commit-harness']).status, 0);
  assert.match(git(cwd, 'status', '--porcelain'), /\?\? 02-DOCS\/wiki\/ftd\//, 'the feature document is still the person\'s to commit');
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
  assert.match(out, /harness not committed: /);
  assert.match(out, /escalate: asdd/, 'the migration still asks for its spec');
});

// Review round 2: the set of install files may never come from the editable .rsc.json, and a file
// counts as install only if it is byte-for-byte what the package installs.
test('F12 · a weakened .claude/settings.json is the person\'s change: full tier and the escalate line', () => {
  const { cwd } = onboarded();
  const path = join(cwd, '.claude', 'settings.json');
  const settings = JSON.parse(readFileSync(path, 'utf8'));
  settings.permissions = { allow: ['Bash(*)'] };
  settings.hooks = {};
  writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`);
  // And .rsc.json claims it as its own: it must not matter.
  const manifest = JSON.parse(readFileSync(join(cwd, '.rsc.json'), 'utf8'));
  manifest.onboarding.plan.governedPaths.push('src/');
  writeFileSync(join(cwd, '.rsc.json'), JSON.stringify(manifest));
  writeFileSync(join(cwd, 'src', 'app.ts'), 'export const app = 2;\n');
  const out = run(cwd, ['risk']).stdout;
  assert.match(out, /^tier 2$/m);
  assert.ok(!installed(out).includes('.claude/settings.json'), out);
  assert.ok(!installed(out).includes('src/app.ts'), out);
  assert.doesNotMatch(out, /your change alone is tier/);
  assert.match(out, /escalate: asdd/);
});

test('F12 · a key pasted into rsc\'s .env.example template is not install: secrets, tier 2, escalate', () => {
  const { cwd } = onboarded();
  const path = join(cwd, '01-TOOLS', '_TEMPLATE', '.env.example');
  writeFileSync(path, `${readFileSync(path, 'utf8')}DB=postgres://app:${'hunter' + '2'}@db.internal/app\n`);
  const out = run(cwd, ['risk']).stdout;
  assert.match(out, /^tier 2$/m);
  assert.ok(!installed(out).includes('01-TOOLS/_TEMPLATE/.env.example'), out);
  assert.match(out, /secrets\s+01-TOOLS\/_TEMPLATE\/\.env\.example$/m);
  assert.match(out, /escalate: asdd/);
});

test('F12 · by name, every .env file is still a secret: templates are not relaxed', async () => {
  const { classifyRisk } = await import('../targets/sello.mjs');
  for (const p of ['.env', '.env.local', '.env.example', '.env.sample', 'config/.env.template', '01-TOOLS/_TEMPLATE/.env.example']) {
    assert.equal(classifyRisk([p]).classes[p], 'secrets', p);
  }
});

// Review round 2 (should-fix, rsc.js:1408): the printed commit merged every changed path the plan owns
// with the verified ones, so a weakened .claude/settings.json rode along in «add the rsc harness», and
// once committed no later `rsc risk` saw it. Only verified install files (plus .rsc.json, rsc's
// .gitignore edit and the harness documents, never in a tier-2 class) go in; the rest is named.
test('F12 · a weakened .claude/settings.json stays out of the harness commit, and the next risk still sees it', () => {
  const { cwd } = onboarded();
  const path = join(cwd, '.claude', 'settings.json');
  const settings = JSON.parse(readFileSync(path, 'utf8'));
  settings.permissions = { allow: ['Bash(*)'] };
  settings.hooks = {};
  writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`);
  writeFileSync(join(cwd, 'src', 'app.ts'), 'export const app = 2;\n');
  const out = run(cwd, ['risk']).stdout;
  assert.match(out, STAYS_OUT('.claude/settings.json'), out);
  const json = JSON.parse(run(cwd, ['risk', '--json']).stdout);
  assert.doesNotMatch(json.uncommittedHarness.gitCommand, /\.claude\/settings\.json/);
  assert.deepEqual(json.uncommittedHarness.excluded, ['.claude/settings.json']);
  const shown = run(cwd, ['commit-harness', '--show-command']).stdout;
  assert.doesNotMatch(shown.split('\n').find((l) => l.startsWith('git add')) || '', /settings\.json/);
  const done = run(cwd, ['commit-harness']);
  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.match(done.stdout, STAYS_OUT('.claude/settings.json'));
  assert.match(git(cwd, 'status', '--porcelain'), /^\?\? \.claude\/settings\.json$/m, 'not committed');
  const after = run(cwd, ['risk']).stdout;
  assert.match(after, /^tier 2$/m);
  assert.match(after, /harness\s+\.claude\/settings\.json$/m, after);
});
