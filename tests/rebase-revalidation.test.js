import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from './helpers/scratch.js';
import * as sello from '../targets/sello.mjs';
import { asddGate } from '../targets/asdd-gate.mjs';
import { specCompleteness } from '../targets/spec-completeness.mjs';
import { readLedger, LEDGER_PATH } from '../scripts/lib/review-ledger.js';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '../scripts/rsc.js');
const git = (root, ...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
const write = (root, path, value) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), value); };
const run = (root, ...args) => spawnSync(process.execPath, [CLI, 'review', 'ledger', ...args], { cwd: root, encoding: 'utf8' });
const spec = `---\ntimestamp: 2026-11-11\nbranches: [feat/login]\n---\n${['Problem & why', 'Cost of not building it', 'The cheapest alternative', 'Goals', 'Non-goals', 'Users & context', 'What the user can do', 'What result they get', 'What it must respect', 'How it proves it', 'Behaviour', 'Acceptance criteria', 'Points to clarify'].map(h => `## ${h}\nFilled.\n`).join('')}`;

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'rsc-rebase-'));
  git(root, 'init', '-qb', 'main');
  git(root, 'config', 'user.email', 'fixture@example.invalid');
  git(root, 'config', 'user.name', 'Fixture');
  write(root, 'base.txt', 'base');
  git(root, 'add', '.'); git(root, 'commit', '-qm', 'base');
  write(root, '02-DOCS/wiki/sdd/specs/login.md', spec);
  git(root, 'add', '.'); git(root, 'commit', '-qm', 'spec');
  git(root, 'switch', '-qc', 'feat/login');
  write(root, 'auth/login.js', 'export const login = true;');
  git(root, 'add', '.'); git(root, 'commit', '-qm', 'login');
  const task = 'login/closing';
  for (let i = 0; i < 3; i++) {
    assert.equal(run(root, 'round', task).status, 0);
    assert.equal(run(root, 'panel', task, '--lenses', 'correctness,security,tests').status, 0);
  }
  const old = git(root, 'rev-parse', 'HEAD');
  git(root, 'switch', 'main');
  write(root, 'base.txt', 'new base');
  git(root, 'commit', '-qam', 'new base');
  git(root, 'switch', 'feat/login');
  git(root, 'rebase', 'main');
  const head = git(root, 'rev-parse', 'HEAD');
  assert.notEqual(head, old);
  const check = () => asddGate(root, 'git push', { sello, specCompleteness });
  const reports = (sha = head) => ['correctness', 'security', 'tests'].map(lens => {
    const path = `${lens}.json`;
    write(root, path, JSON.stringify({ lens, sha, reviewer: `${lens} reviewer`, findings: [] }));
    return path;
  });
  const revalidate = (sha, paths) => run(root, 'revalidate', task, '--candidate', sha, '--review-files', paths.join(','));
  return { root, task, old, head, check, reports, revalidate };
}

test('three clean rounds followed by rebase require a fresh independent panel on current HEAD', () => {
  const f = fixture();
  assert.match(f.check() || '', /no review panel/);
  const branchCheck = () => spawnSync(process.execPath, [CLI, 'spec', 'gate', '--branch-check', '--branch', 'feat/login'], { cwd: f.root, encoding: 'utf8' });
  assert.equal(branchCheck().status, 2);
  assert.equal(run(f.root, 'panel', f.task, '--lenses', 'correctness,security,tests').status, 1);
  const result = f.revalidate(f.head, f.reports());
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(f.check(), null);
  assert.equal(branchCheck().status, 0);
  const events = readLedger(f.root);
  assert.equal(events.filter(e => e.type === 'panel').length, 3);
  assert.equal(events.filter(e => e.type === 'revalidation').length, 1);
  assert.equal(events.find(e => e.type === 'revalidation').sha, f.head);
});

test('revalidation rejects old, mismatched, incomplete and invented review evidence', () => {
  const f = fixture();
  const paths = f.reports();
  const before = readFileSync(join(f.root, LEDGER_PATH), 'utf8');
  const reject = (sha, reports) => {
    assert.equal(f.revalidate(sha, reports).status, 1);
    assert.equal(readFileSync(join(f.root, LEDGER_PATH), 'utf8'), before);
    assert.match(f.check() || '', /no review panel/);
  };
  reject(f.old, paths);
  reject('0'.repeat(40), paths);
  reject(f.head, paths.slice(0, 2));
  reject(f.head, ['missing.json', ...paths.slice(1)]);
  write(f.root, paths[0], JSON.stringify({ lens: 'correctness', sha: f.old, reviewer: 'correctness reviewer', findings: [] }));
  reject(f.head, paths);
  write(f.root, paths[0], JSON.stringify({ lens: 'correctness', sha: f.head, reviewer: 'correctness reviewer', findings: [{ claim: 'bug' }] }));
  reject(f.head, paths);
  write(f.root, paths[0], JSON.stringify({ lens: 'correctness', sha: f.head, findings: [] }));
  reject(f.head, paths);
  write(f.root, paths[0], JSON.stringify({ lens: 'correctness', sha: f.head, reviewer: 'security reviewer', findings: [] }));
  reject(f.head, paths);
});

test('a revalidation expires after later code and cannot be replayed as an ordinary panel', () => {
  const f = fixture();
  const paths = f.reports();
  assert.equal(f.revalidate(f.head, paths).status, 0);
  assert.equal(f.revalidate(f.head, paths).status, 1);
  write(f.root, 'auth/login.js', 'export const login = false;');
  git(f.root, 'commit', '-qam', 'change login');
  assert.match(f.check() || '', /no review panel/);
});

test('main can move again: every rebase needs its own fresh reviews', () => {
  const f = fixture();
  assert.equal(f.revalidate(f.head, f.reports()).status, 0);
  git(f.root, 'switch', '-q', 'main');
  write(f.root, 'base.txt', 'newer base');
  git(f.root, 'commit', '-qam', 'newer base');
  git(f.root, 'switch', '-q', 'feat/login');
  git(f.root, 'rebase', '-q', 'main');
  const head = git(f.root, 'rev-parse', 'HEAD');
  assert.match(f.check() || '', /no review panel/);
  assert.equal(f.revalidate(head, f.reports(f.head)).status, 1, 'the reports of the first rebase do not cover the second');
  const result = f.revalidate(head, f.reports(head));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(f.check(), null);
});

test('a finding fixed in the third round is a fourth correction, not a rebase', () => {
  const f = fixture();
  write(f.root, 'finding.json', JSON.stringify([{ file: 'auth/login.js', line: 1, severity: 'blocker', claim: 'login accepts everyone' }]));
  assert.equal(run(f.root, 'record', 'finding.json', '--task', f.task).status, 0);
  assert.equal(run(f.root, 'outcome', 'L1', 'fixed').status, 0);
  write(f.root, 'auth/login.js', 'export const login = "fixed";');
  git(f.root, 'commit', '-q', '--amend', '-am', 'login');
  const head = git(f.root, 'rev-parse', 'HEAD');
  const result = f.revalidate(head, f.reports(head));
  assert.equal(result.status, 1);
  assert.match(result.stdout + result.stderr, /last round was fixed/);
  assert.match(f.check() || '', /no review panel/);
});
