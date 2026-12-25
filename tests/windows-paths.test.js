import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, win32 } from 'node:path';
import { tmpdir } from './helpers/scratch.js';
import { knowledgeStatus } from '../targets/knowledge-sync.mjs';
import { effectiveDir, evaluate } from '../targets/branch-guard.mjs';

test('Git Bash drive paths identify the same working directory for native Git', () => {
  const options = { platform: 'win32', shell: 'Bash' };
  const base = 'D:/work';
  for (const command of ['git -C "/c/example project" status', 'cd "/c/example project" && git status']) {
    assert.equal(win32.normalize(effectiveDir(command, base, options)), win32.normalize('C:/example project'));
  }
  assert.equal(win32.normalize(effectiveDir('git -C /e status', base, options)), 'E:\\');
  assert.equal(effectiveDir('git -C /link/../repo status', '/home', { platform: 'linux' }), '/link/../repo');
  assert.equal(effectiveDir('git -C /c/example status', '/home', { platform: 'linux' }), '/c/example');
  assert.equal(win32.normalize(effectiveDir('git -C /c/example status', base, { ...options, shell: 'PowerShell' })), win32.normalize('D:/c/example'));
});

test('POSIX keeps physical parent traversal when an absolute directory contains a symlink', { skip: process.platform === 'win32' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'rsc-link-'));
  const parent = join(root, 'real');
  mkdirSync(join(parent, 'child'), { recursive: true });
  symlinkSync(join(parent, 'child'), join(root, 'link'));
  const raw = `${root}/link/..`;
  const dir = effectiveDir(`git -C "${raw}" status`, root);
  assert.equal(realpathSync.native(dir), realpathSync.native(parent));
});

test('native Windows Git can read a repository addressed through a Git Bash drive path', { skip: process.platform !== 'win32' }, async () => {
  const repo = mkdtempSync(join(tmpdir(), 'rsc path '));
  execFileSync('git', ['init', '--quiet', '-b', 'main', repo]);
  const bashPath = repo.replace(/^([A-Z]):/i, (_, drive) => '/' + drive.toLowerCase()).replaceAll('\\', '/');
  const nativePath = effectiveDir(`git -C "${bashPath}" status`, tmpdir());
  const top = execFileSync('git', ['-C', nativePath, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  assert.equal(realpathSync.native(top), realpathSync.native(repo));
  execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '--allow-empty', '--quiet', '-m', 'fixture']);
  mkdirSync(join(repo, '.rsc'));
  writeFileSync(join(repo, '.rsc', '.no-trunk-open'), '');
  // Evaluate a local policy decision. The harness never executes the supplied command.
  const reason = await evaluate({ root: repo, cwd: tmpdir(), command: `cd "${bashPath}" && git commit` });
  assert.match(reason, /closed for the agent/);
});

test('#409 PowerShell follows literal repository paths and restores the starting location', async () => {
  const closed = mkdtempSync(join(tmpdir(), 'rsc closed '));
  const other = mkdtempSync(join(tmpdir(), 'rsc óther '));
  execFileSync('git', ['init', '-q', '-b', 'main', closed]);
  execFileSync('git', ['-C', closed, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
  execFileSync('git', ['init', '-q', '-b', 'feat/other', other]);
  mkdirSync(join(closed, '.rsc'));
  writeFileSync(join(closed, '.rsc', '.no-trunk-open'), '');
  const check = (root, change) => evaluate({ root, cwd: root, shell: 'PowerShell', command: `${change}; git commit -m x` });
  for (const verb of ['Set-Location', 'sl', 'Set-Location -LiteralPath', 'Push-Location', 'pushd']) {
    assert.equal(await check(closed, `${verb} "${other}"`), null, verb);
    assert.match(await check(other, `${verb} "${closed}"`), /closed for the agent/, verb);
  }
  assert.match(await check(closed, `Push-Location -LiteralPath "${other}"; Pop-Location`), /closed for the agent/);
  assert.equal(await check(other, `pushd "${closed}"; popd`), null);
});

test('a protected write requires a known repository and read-only work stays available', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rsc-guard-'));
  const cwd = join(root, 'missing');
  assert.match(await evaluate({ root, cwd, command: 'git commit' }), /could not identify the Git repository/);
  assert.equal(await evaluate({ root, cwd, command: 'git status' }), null);
});

test('knowledge sync accepts a case alias of the repository root and updates its state', (t) => {
  const parent = mkdtempSync(join(tmpdir(), 'rsc-knowledge-path-'));
  const root = join(parent, 'Project');
  const alias = join(parent, 'project');
  const origin = join(parent, 'origin.git');
  execFileSync('git', ['init', '--quiet', '-b', 'main', root]);
  if (!existsSync(alias)) {
    if (process.platform === 'win32') assert.fail('expected a case-insensitive Windows test directory');
    return t.skip('the filesystem distinguishes the two directory names');
  }
  execFileSync('git', ['init', '--quiet', '--bare', origin]);
  execFileSync('git', ['-C', root, 'remote', 'add', 'origin', origin]);
  // Pin the spelling reported by Git independently of the spelling supplied by the hook.
  execFileSync('git', ['-C', root, 'config', 'core.worktree', root]);
  writeFileSync(join(root, '.rsc.json'), '{}');
  mkdirSync(join(root, '02-DOCS', 'wiki'), { recursive: true });
  assert.equal(knowledgeStatus(root).reason, null);
  assert.equal(knowledgeStatus(alias).reason, null);
  mkdirSync(join(root, '.rsc'));
  for (const file of ['knowledge-sync.mjs', 'trunk-policy.mjs']) {
    copyFileSync(new URL(`../targets/${file}`, import.meta.url), join(root, '.rsc', file));
  }
  const output = execFileSync(process.execPath, [join(alias, '.rsc', 'knowledge-sync.mjs'), 'hook', 'claude', 'request'], {
    cwd: alias, input: JSON.stringify({ cwd: alias }), encoding: 'utf8',
    env: { ...process.env, RSC_KNOWLEDGE_SYNC_FOREGROUND: '1', RSC_LANG: 'en' },
  });
  assert.match(JSON.parse(output).systemMessage, /Knowledge sync is on/);
  const state = JSON.parse(readFileSync(join(root, '.rsc', 'knowledge-sync.json'), 'utf8'));
  assert.equal(state.announced, true);
  assert.ok(state.lastFetch > 0);
});

test('a nested harness keeps its own diagnostic when it is below the repository root', () => {
  const root = mkdtempSync(join(tmpdir(), 'rsc-knowledge-nested-'));
  execFileSync('git', ['init', '--quiet', root]);
  const nested = join(root, 'nested');
  mkdirSync(nested);
  writeFileSync(join(nested, '.rsc.json'), '{}');
  assert.equal(knowledgeStatus(nested).reason, 'harness-not-at-repo-root');
});
