import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from './helpers/scratch.js';
import { basename, dirname, join } from 'node:path';
import { trunkPolicy, trunkSignals, defaultBranchName, isPrimaryCheckout, UNLOCK } from '../targets/trunk-policy.mjs';
import { evaluate, effectiveDir, unquoted, COMMITS_HERE, MOVES_BRANCH } from '../targets/branch-guard.mjs';
import { capture, otherActiveSessions, ACTIVE_WINDOW_MS } from '../targets/session-memory-core.mjs';
import { isolationContext } from '../targets/session-memory-adapter.mjs';

// team-safe-default, parts A and B: the default branch closed for the agent where the project shows it
// is complex, and no branch switching under another session working in the same checkout. Every
// denial must carry its way out (constitution P6) — asserted on the message itself, not assumed.

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (root, rel, body = 'x\n') => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), body); };

function repo({ authors = ['Eric'] } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rsc-tsd-')));
  git(root, 'init', '-q', '-b', 'main');
  write(root, '.rsc.json', '{"version":1}');
  write(root, '.gitignore', '.rsc/\n');
  for (const [i, who] of authors.entries()) {
    git(root, 'config', 'user.name', who);
    git(root, 'config', 'user.email', `${who.toLowerCase()}@x`);
    write(root, `f${i}.txt`, `${i}\n`);
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', `c${i}`);
  }
  return root;
}

// ------------------------------------------------------------------ trunk-policy (A)

test('tsd01 · a simple project leaves the default branch open; CI, a deployment or a team close it', () => {
  const simple = repo();
  assert.deepEqual(trunkPolicy(simple), { closed: false, reason: 'simple', signals: [] });
  const ci = repo(); write(ci, '.github/workflows/ci.yml');
  assert.equal(trunkPolicy(ci).closed, true);
  assert.match(trunkSignals(ci)[0], /CI/);
  const deploy = repo(); write(deploy, 'Dockerfile');
  assert.match(trunkSignals(deploy).join(), /deployment/);
  const team = repo({ authors: ['Eric', 'Ana'] });
  assert.match(trunkSignals(team).join(), /team \(2 people/);
});

test('tsd02 · an empty .github/workflows is not CI, and «desbloquea main» opens a complex project', () => {
  const r = repo(); mkdirSync(join(r, '.github', 'workflows'), { recursive: true });
  assert.equal(trunkPolicy(r).closed, false);
  write(r, '.github/workflows/ci.yml');
  write(r, `.rsc/${UNLOCK}`, '');
  assert.deepEqual(trunkPolicy(r), { closed: false, reason: 'unlocked', signals: [] });
});

test('tsd03 · the default branch name comes from the repo, with main/master as fallbacks', () => {
  assert.equal(defaultBranchName(repo()), 'main');
});

// ------------------------------------------------------------------ branch-guard: rule A

test('tsd10 · on a closed default branch a commit is denied, and the message says how to carry on', async () => {
  const r = repo(); write(r, 'Dockerfile');
  const reason = await evaluate({ root: r, command: 'git commit -m "✨ feat: x"', cwd: r });
  assert.match(reason, /closed for the agent/);
  assert.match(reason, /git switch -c feat\//, 'P6: the way out is in the message');
  assert.match(reason, /rsc main unlock/, 'P6: and the unlock, for a project that is really simple');
  assert.match(await evaluate({ root: r, command: 'git -C . merge feat/x', cwd: r }), /closed for the agent/);
});

test('tsd14 · a search for the words "git commit" on a closed default branch is not denied', async () => {
  const r = repo(); write(r, 'Dockerfile');
  assert.equal(await evaluate({ root: r, command: 'grep -rn "git commit" docs/', cwd: r }), null);
});

test('tsd16 · a chain is judged the way the shell runs it (review M2/M3)', async () => {
  const r = repo(); write(r, 'Dockerfile');
  // The way out it recommends, chained, is allowed.
  assert.equal(await evaluate({ root: r, command: 'git switch -c feat/x && git add -A && git commit -m x', cwd: r }), null);
  assert.equal(await evaluate({ root: r, command: 'git commit -m "a; b && c" ; true', cwd: r }) !== null, true, 'quotes with separators do not split');
  // On a branch, moving to the trunk inside the chain and landing there is denied.
  git(r, 'switch', '-q', '-c', 'feat/y');
  assert.match(await evaluate({ root: r, command: 'git switch main && git merge feat/y', cwd: r }), /closed for the agent/);
  assert.match(await evaluate({ root: r, command: 'git checkout main; git commit -am x', cwd: r }), /closed for the agent/);
  git(r, 'switch', '-q', 'main');
  assert.match(await evaluate({ root: r, command: 'git --work-tree . commit -m x', cwd: r }), /closed for the agent/);
  // A worktree opened and entered in the same chain is its own branch.
  git(r, 'worktree', 'add', '-q', '.worktrees/z', '-b', 'feat/z');
  assert.equal(await evaluate({ root: r, command: 'git status && cd .worktrees/z && git commit -m x', cwd: r }), null);
});

test('tsd16b · a commit wrapped in a shell, eval or env is still a commit on a closed trunk (E2E defect 15)', async () => {
  const r = repo(); write(r, 'Dockerfile');
  for (const c of [
    'bash -c "git commit -m x"', "sh -c 'git commit -m x'", 'zsh -c "git add -A && git commit -m x"',
    'eval "git commit -m x"', 'env FOO=1 git commit -m x', 'command git commit -m x', 'exec git merge feat/x',
    'git -C . commit -m x', 'git -c user.name=a commit -m x', `bash -c "sh -c 'git commit -m x'"`,
  ]) assert.match(await evaluate({ root: r, command: c, cwd: r }) ?? '', /closed for the agent/, c);
  // Not over-blocked: text that only mentions a commit, and a wrapped commit after a branch switch.
  for (const c of [
    `echo "bash -c 'git commit -m x'"`, `bash -c "echo 'git commit'"`, `grep -rn "eval git commit" docs/`,
  ]) assert.equal(await evaluate({ root: r, command: c, cwd: r }), null, c);
  assert.equal(await evaluate({ root: r, command: 'bash -c "git switch -c feat/w && git commit -m x"', cwd: r }), null);
  git(r, 'switch', '-q', '-c', 'feat/m');
  assert.equal(await evaluate({ root: r, command: `git commit -m "docs: explain why bash -c 'git commit' is guarded"`, cwd: r }), null,
    'a commit message that contains "git commit" on a branch is just a commit on a branch');
  assert.match(await evaluate({ root: r, command: 'bash -c "git switch main && git merge feat/m"', cwd: r }) ?? '', /closed for the agent/);
});

test('tsd17 · heredoc bodies and path checkouts are not what they look like (review L1/L2)', async () => {
  const r = repo(); write(r, 'Dockerfile');
  assert.equal(await evaluate({ root: r, command: 'cat > notes.md <<EOF\nrun git commit later\nEOF', cwd: r }), null);
  session(r, 'other', 'codex');
  assert.equal(await evaluate({ root: r, command: 'git checkout .', cwd: r, sessionId: 'me' }), null);
  assert.equal(await evaluate({ root: r, command: 'git checkout f0.txt', cwd: r, sessionId: 'me' }), null);
  assert.match(await evaluate({ root: r, command: 'git checkout -b feat/q', cwd: r, sessionId: 'me' }), /Another session/);
});

test('tsd15 · the way out of a closed default branch: alone → a branch in this folder; with company → .worktrees/', async () => {
  // E2E 2026-10-04: told only "a branch", an agent alone reached for its assistant's own worktree tool.
  const r = repo(); write(r, 'Dockerfile');
  const alone = await evaluate({ root: r, command: 'git commit -m x', cwd: r, sessionId: 'me' });
  assert.match(alone, /git switch -c feat\/<what>` in this same folder, no worktree/);
  assert.doesNotMatch(alone, /worktree add/);
  // 2026-10-06, Eric: the agent never branches on its own; the denial hands the choice back.
  assert.match(alone, /Do not choose for the person: ask them in one line whether to open a branch for this change or to unlock "main"/);
  assert.match(alone, /only on their explicit answer, `npx @ericrisco\/rsc main unlock`/);
  session(r, 'other', 'codex');
  const shared = await evaluate({ root: r, command: 'git commit -m x', cwd: r, sessionId: 'me' });
  assert.match(shared, /git worktree add \.worktrees\/<branch> -b feat\/<what>/);
});

test('tsd11 · commits are allowed on a branch, in a simple project, and once unlocked', async () => {
  const r = repo(); write(r, 'Dockerfile');
  git(r, 'switch', '-q', '-c', 'feat/x');
  assert.equal(await evaluate({ root: r, command: 'git commit -m x', cwd: r }), null);
  const s = repo();
  assert.equal(await evaluate({ root: s, command: 'git commit -m x', cwd: s }), null);
  const u = repo(); write(u, 'Dockerfile'); write(u, `.rsc/${UNLOCK}`, '');
  assert.equal(await evaluate({ root: u, command: 'git commit -m x', cwd: u }), null);
});

test('tsd12 · it judges the folder the command runs in, so a worktree on its own branch is fine', async () => {
  const r = repo(); write(r, 'Dockerfile');
  git(r, 'worktree', 'add', '-q', '.worktrees/feat-x', '-b', 'feat/x');
  assert.equal(await evaluate({ root: r, command: 'git -C .worktrees/feat-x commit -m x', cwd: r }), null);
  assert.equal(await evaluate({ root: r, command: 'cd .worktrees/feat-x && git commit -m x', cwd: r }), null);
  assert.equal(effectiveDir('git -C "/a b" commit', '/r'), '/a b');
});

test('tsd12b · PowerShell location changes are followed like cd', async () => {
  const r = repo(); write(r, 'Dockerfile');
  const other = repo();
  git(other, 'switch', '-q', '-c', 'feat/other');
  for (const change of [
    `Set-Location "${other}"`,
    `set-location -Path "${other}"`,
    `Set-Location -LiteralPath "${other}"`,
    `sl "${other}"`,
    `Push-Location "${other}"`,
    `pushd "${other}"`,
  ]) assert.equal(await evaluate({ root: r, command: `${change}; git commit -m x`, cwd: r, shell: 'PowerShell' }), null, change);
  const blocked = repo(); write(blocked, 'Dockerfile');
  assert.match(await evaluate({ root: r, command: `Set-Location "${blocked}"; git commit -m x`, cwd: r, shell: 'PowerShell' }), /closed for the agent/);
});

test('#409 location changes must follow the shell and restore the actual checkout on pop', async () => {
  const closed = repo(); write(closed, '.rsc/.no-trunk-open', '');
  const open = repo(); git(open, 'switch', '-q', '-c', 'feat/other');
  const check = (root, change, shell = 'PowerShell') => evaluate({ root, cwd: root, command: `${change}; git commit -m x`, shell });
  for (const change of ['Set-Location', 'sl', 'Push-Location', 'pushd', 'Set-Location -LiteralPath']) {
    assert.match(await check(open, `${change} "${closed}"`), /closed for the agent/, change);
  }
  for (const [push, pop, shell] of [['Push-Location -LiteralPath', 'Pop-Location', 'PowerShell'], ['pushd', 'popd', 'PowerShell'], ['pushd', 'popd', 'Bash']]) {
    assert.match(await check(closed, `${push} "${open}"; ${pop}`, shell), /closed for the agent/, pop);
    assert.equal(await check(open, `${push} "${closed}"; ${pop}`, shell), null, pop);
  }
  assert.match(await check(closed, `Push-Location "${open}"; pushd "${open}"; popd; Pop-Location`), /closed for the agent/);
  assert.match(await check(open, 'Pop-Location'), /could not identify/);
});

test('#409 Bash pushd and popd can silence their directory listing', async () => {
  const closed = repo(); write(closed, '.rsc/.no-trunk-open', '');
  const open = repo();
  const check = (root, other) => evaluate({ root, command: `pushd "${other}" >/dev/null; popd >/dev/null; git commit` });
  assert.equal(await check(open, closed), null);
  assert.match(await check(closed, open), /closed for the agent/);
});

test('#409 Bash pushd without arguments exchanges the two top locations', async () => {
  const root = repo(); write(root, '.rsc/.no-trunk-open', '');
  const feature = repo();
  const check = (action) => evaluate({ root, command: `pushd "${feature}"; ${action}; git commit` });
  assert.match(await check('pushd'), /closed for the agent/);
  assert.equal(await check('pushd; popd'), null);
  assert.match(await evaluate({ root, command: 'pushd; git commit' }), /could not identify/);
});

test('#409 PowerShell-only location commands do not change the Bash checkout', async () => {
  const root = repo(); write(root, '.rsc/.no-trunk-open', '');
  const other = repo();
  for (const name of ['Set-Location', 'sl', 'Push-Location']) {
    assert.match(await evaluate({ root, shell: 'Bash', command: `${name} "${other}"; git commit` }), /closed for the agent/);
  }
});

test('#409 shell variables are never resolved as literal directory names or expanded', async () => {
  const root = repo();
  mkdirSync(join(root, '$A'));
  for (const [shell, change] of [
    ['Bash', 'A="/other"; git -C "$A" commit -m x'],
    ['Bash', 'A="/other"; cd "$A" && git commit -m x'],
    ['PowerShell', 'Set-Location -LiteralPath "$A"; git commit'],
    ['PowerShell', 'Push-Location $A; git commit'],
  ]) {
    const reason = await evaluate({ root, shell, command: change });
    assert.match(reason, /variable.*literal/i, change);
  }
  assert.equal(await evaluate({ root, command: 'git -C "$A" status' }), null);
  assert.equal(await evaluate({ root, command: 'git commit -m "$A"' }), null);
  assert.equal(await evaluate({ root, command: "git -C '$A' commit" }), null, 'single quotes are literal');
  assert.match(await evaluate({ root, shell: 'PowerShell', command: 'Set-Location -Path (Get-Location); git commit' }), /could not identify/);
  assert.equal(await evaluate({ root, command: `cd "$A"; git -C "${root}" commit` }), null, 'an absolute path identifies the destination');
  write(root, '.rsc/.no-trunk-guard', '');
  assert.equal(await evaluate({ root, command: 'git -C "$A" commit' }), null, 'the explicit opt-out still applies');
  write(root, '.rsc.json', JSON.stringify({ isolation: 'always' }));
  assert.match(await evaluate({ root, command: 'git -C "$A" commit' }), /could not identify/, 'isolation is independent');
});

test('tsd13 · only git commands that land work are seen; words inside other commands are not', () => {
  for (const c of ['git commit -m x', 'git -C x commit', 'git merge y', 'git cherry-pick abc']) assert.ok(COMMITS_HERE.test(c), c);
  for (const c of ['grep -rn "git commit" docs/', "echo 'git merge x'", 'git commit-tree abc', 'git log']) assert.ok(!COMMITS_HERE.test(unquoted(c)), c);
  assert.ok(COMMITS_HERE.test(unquoted('git commit -m "fix: a \\"quoted\\" word"')), 'a real commit with a quoted message is still a commit');
  for (const c of ['git switch feat/x', 'git checkout feat/x', 'git checkout -b feat/y']) assert.ok(MOVES_BRANCH.test(c), c);
  for (const c of ['git checkout -- file.txt', 'git checkout HEAD -- a.js', 'git switchx']) assert.ok(!MOVES_BRANCH.test(c), c);
});

// ------------------------------------------------------------------ sessions + rule B

function session(root, id, target = 'codex', at = new Date().toISOString(), extra = {}) {
  write(root, `work-${id}.txt`, id); // the journal only records sessions that did work
  return capture({ cwd: root, sessionId: id, target, event: 'edit', editDelta: 1, now: at, ...extra });
}

test('tsd20 · another session with work in the last 30 minutes counts; old, closed and self do not', () => {
  const r = repo();
  session(r, 'other', 'codex');
  // The spec fixes the window at 30 minutes; a literal, so widening the constant cannot pass.
  session(r, 'old', 'gemini', new Date(Date.now() - 31 * 60 * 1000).toISOString());
  session(r, 'recent', 'opencode', new Date(Date.now() - 29 * 60 * 1000).toISOString());
  session(r, 'closed', 'cursor');
  capture({ cwd: r, sessionId: 'closed', target: 'cursor', event: 'sessionEnd' });
  session(r, 'me', 'claude');
  const others = otherActiveSessions({ cwd: r, sessionId: 'me', target: 'claude' });
  assert.deepEqual(others.map((o) => o.sessionId).sort(), ['other', 'recent']);
  assert.equal(ACTIVE_WINDOW_MS, 30 * 60 * 1000);
});

test('tsd21 · with another active session, switching branches here is denied, with the worktree way out', async () => {
  const r = repo();
  session(r, 'other', 'codex');
  const reason = await evaluate({ root: r, command: 'git switch -c feat/y', cwd: r, sessionId: 'me' });
  assert.match(reason, /Another session is working in this same folder \(codex/);
  assert.match(reason, /git worktree add \.worktrees\//, 'P6: the way out is in the message');
  assert.match(reason, /rsc isolation off/);
});

test('tsd22 · alone, or with isolation turned off, switching branches is allowed', async () => {
  const r = repo();
  assert.equal(await evaluate({ root: r, command: 'git switch -c feat/y', cwd: r, sessionId: 'me' }), null);
  session(r, 'other', 'codex');
  write(r, '.rsc/.no-worktree-isolation', '');
  assert.equal(await evaluate({ root: r, command: 'git switch -c feat/y', cwd: r, sessionId: 'me' }), null);
});

test('tsd23 · the model is told to use a worktree while another session is active, and only then', () => {
  const r = repo();
  assert.equal(isolationContext({ project: r, here: r, sessionId: 'me', target: 'claude' }), '');
  session(r, 'other', 'codex');
  assert.match(isolationContext({ project: r, here: r, sessionId: 'me', target: 'claude' }), /\.worktrees\/<branch>/);
  write(r, '.rsc/.no-worktree-isolation', '');
  assert.equal(isolationContext({ project: r, here: r, sessionId: 'me', target: 'claude' }), '');
});

test('tsd24 · the guard runs as the hook process Claude Code calls, and denies in its JSON', () => {
  const r = repo(); write(r, 'Dockerfile');
  const script = join(import.meta.dirname, '..', 'targets', 'branch-guard.mjs');
  const out = spawnSync(process.execPath, [script, r], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git commit -m x' }, cwd: r }), encoding: 'utf8',
  });
  assert.equal(out.status, 0);
  assert.equal(JSON.parse(out.stdout).hookSpecificOutput.permissionDecision, 'deny');
  const ok = spawnSync(process.execPath, [script, r], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } }), encoding: 'utf8' });
  assert.equal(ok.stdout, '', 'an unrelated command is allowed silently');
});

// ------------------------------------------------------------------ session start (3.0 duties)

function withRemote(root) {
  const bare = `${root}-remote.git`;
  git(root, 'init', '-q', '--bare', '-b', 'main', bare);
  git(root, 'remote', 'add', 'origin', bare);
  git(root, 'push', '-q', '-u', 'origin', 'main');
  git(root, 'fetch', '-q', 'origin');
  return bare;
}

test('tsd30 · commits stranded on a closed default branch move to a rescue branch, and main matches the remote', async () => {
  const { rescueTrunkCommits } = await import('../targets/team-safe-start.mjs');
  const r = repo(); write(r, 'Dockerfile'); git(r, 'add', '-A'); git(r, 'commit', '-q', '-m', 'docker');
  withRemote(r);
  write(r, 'a.txt', 'agent 1\n'); git(r, 'add', '-A'); git(r, 'commit', '-q', '-m', 'agent 1');
  write(r, 'b.txt', 'agent 2\n'); git(r, 'add', '-A'); git(r, 'commit', '-q', '-m', 'agent 2');
  const said = await rescueTrunkCommits(r);
  assert.match(said, /2 commit\(s\)/);
  assert.equal(git(r, 'rev-parse', 'HEAD'), git(r, 'rev-parse', 'origin/main'));
  const rescue = git(r, 'branch', '--list', 'rescue/*').replace(/^[*\s]+/, '');
  assert.equal(git(r, 'log', '-1', '--format=%s', rescue), 'agent 2', 'the work is on the rescue branch');
  assert.equal(await rescueTrunkCommits(r), '', 'idempotent: nothing left to rescue');
});

test('tsd31 · a change in progress the reset would touch stops it: copied, not reset, and said how to finish', async () => {
  const { rescueTrunkCommits } = await import('../targets/team-safe-start.mjs');
  const r = repo(); write(r, 'Dockerfile'); git(r, 'add', '-A'); git(r, 'commit', '-q', '-m', 'docker');
  withRemote(r);
  write(r, 'a.txt', 'agent\n'); git(r, 'add', '-A'); git(r, 'commit', '-q', '-m', 'agent');
  write(r, 'a.txt', 'in progress\n');
  const said = await rescueTrunkCommits(r, { LANG: 'es_ES.UTF-8' });
  assert.match(said, /no he podido dejar/);
  assert.match(said, /git reset --keep origin\/main/, 'P6: how to finish is in the message');
  assert.equal(readFileSync(join(r, 'a.txt'), 'utf8'), 'in progress\n', 'the change in progress was lost');
});

test('tsd32 · a simple project keeps its commits on main', async () => {
  const { rescueTrunkCommits } = await import('../targets/team-safe-start.mjs');
  const r = repo(); withRemote(r);
  write(r, 'a.txt', 'x\n'); git(r, 'add', '-A'); git(r, 'commit', '-q', '-m', 'mine');
  assert.equal(await rescueTrunkCommits(r), '');
});

test('tsd33 · an old sibling worktree made by rsc moves into .worktrees/, keeping unsaved work', async () => {
  const { relocateOldWorktrees } = await import('../targets/team-safe-start.mjs');
  const r = repo();
  const sibling = `${r}-feat-x`;
  git(r, 'worktree', 'add', '-q', sibling, '-b', 'feat/x');
  write(sibling, 'unsaved.txt', 'not committed\n');
  const said = await relocateOldWorktrees(r, { LANG: 'es_ES.UTF-8' });
  assert.match(said, /movidos dentro del proyecto/);
  const dest = join(r, '.worktrees', 'feat-x');
  assert.equal(readFileSync(join(dest, 'unsaved.txt'), 'utf8'), 'not committed\n');
  assert.ok(git(r, 'worktree', 'list').includes(dest), 'git still knows it as a worktree');
});

test('tsd34 · a worktree made by hand, or one a session is working in, is not moved', async () => {
  const { relocateOldWorktrees } = await import('../targets/team-safe-start.mjs');
  const r = repo();
  const mine = join(realpathSync(mkdtempSync(join(tmpdir(), 'rsc-hand-'))), 'scratch');
  git(r, 'worktree', 'add', '-q', mine, '-b', 'experiment');
  const busy = `${r}-feat-busy`;
  git(r, 'worktree', 'add', '-q', busy, '-b', 'feat/busy');
  write(busy, 'w.txt', 'w');
  capture({ cwd: r, worktreeCwd: busy, sessionId: 'other', target: 'codex', event: 'edit', editDelta: 1 });
  const said = await relocateOldWorktrees(r, { LANG: 'es_ES.UTF-8' });
  assert.ok(existsSync(mine), 'a hand-made worktree was moved');
  assert.ok(existsSync(busy), 'a worktree with an active session was moved');
  assert.match(said, /una sesión trabaja en él/);
});

test('tsd36 · a session journaled in the old worktree\'s own store also keeps it in place (review H3)', async () => {
  const { relocateOldWorktrees } = await import('../targets/team-safe-start.mjs');
  const r = repo();
  const sibling = `${r}-feat-s`;
  git(r, 'worktree', 'add', '-q', sibling, '-b', 'feat/s');
  write(sibling, 'w.txt', 'editing\n');
  // The sibling carries its own .rsc.json, so its session writes to the sibling's store, not r's.
  capture({ cwd: sibling, worktreeCwd: sibling, sessionId: 'S1', target: 'claude', event: 'edit', editDelta: 1 });
  assert.equal(otherActiveSessions({ cwd: r, worktreeCwd: sibling }).length, 0, 'precondition: invisible from r');
  const said = await relocateOldWorktrees(r, { LANG: 'es_ES.UTF-8' });
  assert.ok(existsSync(sibling), 'a worktree in use was moved');
  assert.match(said, /una sesión trabaja en él/);
});

test('tsd37 · the rescue runs once: a commit the person makes on main later is theirs (review M1, P3)', async () => {
  const { rescueTrunkCommits } = await import('../targets/team-safe-start.mjs');
  const r = repo(); write(r, 'Dockerfile'); git(r, 'add', '-A'); git(r, 'commit', '-q', '-m', 'docker');
  withRemote(r);
  assert.equal(await rescueTrunkCommits(r), '', 'first 3.0 session: nothing stranded');
  write(r, 'hotfix.txt', 'person\n'); git(r, 'add', '-A'); git(r, 'commit', '-q', '-m', 'person hotfix');
  assert.equal(await rescueTrunkCommits(r), '');
  assert.equal(git(r, 'log', '-1', '--format=%s'), 'person hotfix');
  assert.equal(git(r, 'branch', '--list', 'rescue/*'), '');
});

test('tsd35 · the team-safe announcement is said once per project and machine, with every way to turn it off', async () => {
  const { teamSafeAnnouncement } = await import('../targets/team-safe-start.mjs');
  const r = repo({ authors: ['Eric', 'Laia'] });
  write(r, '02-DOCS/wiki/harness/user-profile.md', '---\ntechnical_level: technical\nlanguage: es\n---\n# Perfil\n');
  const first = teamSafeAnnouncement(r, {});
  for (const off of ['desbloquea main', 'no uses worktrees', 'pedir el otro', 'rsc knowledge-sync off']) assert.match(first, new RegExp(off));
  assert.equal(teamSafeAnnouncement(r, {}), '');
});

// E2E defect 12: the banner was Spanish-only, shown to everyone. The language comes from the
// profile's `language:` field, then the locale, and is English when neither says.
// E2E 2026-12-19 (F15/N05): the title still said "rsc 3.0" on a 4.x install; the version is gone.
test('tsd35b · the team-safe announcement is English unless the profile or the locale says otherwise, and names no old version', async () => {
  const { teamSafeAnnouncement } = await import('../targets/team-safe-start.mjs');
  const team = () => repo({ authors: ['Eric', 'Laia'] });
  const english = teamSafeAnnouncement(team(), {});
  assert.match(english, /rsc · team-safe by default/);
  assert.doesNotMatch(english, /3\.0/, 'a stale version number in the banner');
  for (const off of ['unlock main', 'rsc isolation off', 'ask for the other', 'rsc knowledge-sync off']) assert.match(english, new RegExp(off));
  assert.doesNotMatch(english, /díselo|desbloquea/);

  const spanish = teamSafeAnnouncement(team(), { LANG: 'es_ES.UTF-8' });
  assert.match(spanish, /rsc · equipo seguro por defecto/, 'Spanish locale');
  assert.doesNotMatch(spanish, /3\.0|team-safe|unlock main/, 'one language per message');
  assert.match(teamSafeAnnouncement(team(), { LANG: 'C.UTF-8' }), /team-safe by default/, 'neutral locale → English');

  const profiled = team();
  write(profiled, '02-DOCS/wiki/harness/user-profile.md', '---\nlanguage: English\n---\n');
  assert.match(teamSafeAnnouncement(profiled, { LANG: 'es_ES.UTF-8' }), /team-safe by default/, 'the profile wins over the locale');
});

// E2E 2026-12-19 (F15, N05): a solo, small project got the whole team banner — closed branches,
// worktrees, rsc/knowledge, pull requests — on its first session, and a remote alone still set it off.
// It waits for a teammate (two commit authors) or a default branch the project closed.
test('tsd35c · one person gets no team banner, even with a remote; a teammate or a closed default branch brings it', async () => {
  const { teamSafeAnnouncement } = await import('../targets/team-safe-start.mjs');
  const solo = repo();
  assert.equal(teamSafeAnnouncement(solo, {}), '', 'solo and local: nothing to be team-safe with');
  withRemote(solo);
  assert.equal(teamSafeAnnouncement(solo, {}), '', 'solo with a remote: still one person, still nothing');
  write(solo, 'Dockerfile'); git(solo, 'add', '-A'); git(solo, 'commit', '-q', '-m', 'docker');
  assert.match(teamSafeAnnouncement(solo, {}), /team-safe by default/, 'the default branch is closed now: said, once');
  assert.equal(teamSafeAnnouncement(solo, {}), '');
  assert.match(teamSafeAnnouncement(repo({ authors: ['Eric', 'Laia'] }), {}), /team-safe by default/, 'two authors: a team');
});

// N05: the rescue and relocation notes were Spanish-only next to English notes; one language, chosen
// the same way as the banner.
test('tsd35d · the rescue and relocation notes follow the project language, English by default', async () => {
  const { rescueTrunkCommits, relocateOldWorktrees } = await import('../targets/team-safe-start.mjs');
  const stranded = () => {
    const r = repo(); write(r, 'Dockerfile'); git(r, 'add', '-A'); git(r, 'commit', '-q', '-m', 'docker');
    withRemote(r);
    write(r, 'a.txt', 'agent\n'); git(r, 'add', '-A'); git(r, 'commit', '-q', '-m', 'agent');
    return r;
  };
  const en = await rescueTrunkCommits(stranded(), {});
  assert.match(en, /1 commit\(s\) on "main"/);
  assert.match(en, /Tell the person in one line/);
  assert.doesNotMatch(en, /Díselo|rama|movido/);
  assert.match(await rescueTrunkCommits(stranded(), { LANG: 'es_ES.UTF-8' }), /Los he movido a la rama/);

  const moved = async (env) => {
    const r = repo();
    git(r, 'worktree', 'add', '-q', `${r}-feat-x`, '-b', 'feat/x');
    return relocateOldWorktrees(r, env);
  };
  const enMoved = await moved({});
  assert.match(enMoved, /moved inside the project/);
  assert.doesNotMatch(enMoved, /Díselo|movidos/);
  assert.match(await moved({ LANG: 'es_ES.UTF-8' }), /movidos dentro del proyecto/);
});

// ------------------------------------------------------------------ the switches a person asks for

test('tsd40 · «desbloquea main» and «no uses worktrees» become project decisions in .rsc.json, and back', async () => {
  const { applyInstall } = await import('../scripts/install-apply.js');
  const { readManifest } = await import('../scripts/lib/manifest-file.js');
  const r = repo(); write(r, 'Dockerfile');
  await applyInstall({ skillIds: ['suggest', 'orient'], target: 'claude', home: r, cwd: r });
  for (const f of ['branch-guard.mjs', 'trunk-policy.mjs', 'team-safe-start.mjs']) assert.ok(existsSync(join(r, '.rsc', f)), `${f} installed`);
  const cli = (...a) => execFileSync(process.execPath, [join(import.meta.dirname, '..', 'scripts', 'rsc.js'), ...a], { cwd: r, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(JSON.parse(cli('main', 'status')).closed, true);
  cli('main', 'unlock');
  cli('isolation', 'off');
  assert.deepEqual(readManifest(r).optOuts, ['trunk-guard', 'worktree-isolation']);
  assert.equal(JSON.parse(cli('main', 'status')).reason, 'unlocked');
  cli('main', 'lock');
  cli('isolation', 'on');
  // 2026-10-06: lock is the «ramas y PR» answer — a decision recorded for the team, not a return to guessing.
  assert.deepEqual(readManifest(r).optOuts, ['trunk-open']);
  assert.equal(JSON.parse(cli('main', 'status')).reason, 'locked');
  const settings = readFileSync(join(r, '.claude', 'settings.json'), 'utf8');
  assert.match(settings, /branch-guard\.mjs/, 'the guard is wired');
});

test('tsd18 · every text the agent reads: open default branch → no question; closed → ask once per task (2026-12-22)', async () => {
  const { SDD_GATE_TEXT } = await import('../targets/hook-once.mjs');
  const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
  assert.match(SDD_GATE_TEXT, /Never open\s+a branch on your own/);
  const suggest = read('skills/suggest/SKILL.md');
  assert.match(suggest, /open \(chosen at install, or nothing complex\) → work on it, no branch\s+question/);
  assert.match(suggest, /once per task, before its first edit, ask: this branch, a new one, or\s+`rsc main unlock`\? Never branch alone/);
  const ftd = read('skills/ftd/SKILL.md');
  assert.match(ftd, /Do not\s+ask about branches/);
  assert.match(ftd, /esta rama \(`<current>`\), en una nueva, o desbloqueo/);
  assert.match(ftd, /Already on another branch\s+is no exception/);
  assert.match(ftd, /once per task, before its first code change/);
  const plan = read('skills/plan/SKILL.md');
  assert.match(plan, /Default branch open\*\* → the build runs on it\. Ask nothing about branches/);
  assert.match(plan, /ask once for the whole build/);
  assert.match(read('skills/worktrees/SKILL.md'), /Never open a branch on your own; follow the project's decision/);
  assert.match(read('skills/implement/SKILL.md'), /Never branch on your\s+own/);
});

test('tsd19 · the per-turn rule names the state of THIS project, and the branch you are on', async () => {
  const { branchRuleLine } = await import('../targets/trunk-policy.mjs');
  const open = repo();
  assert.match(branchRuleLine(open), /"main" is OPEN: code changes go straight on it\. Do not ask about branches/);
  const closed = repo(); write(closed, '.rsc/.no-trunk-open', '');
  assert.match(branchRuleLine(closed), /"main" is CLOSED \(branches and PRs, decided for this project\): once per task, before its first code change, ask: a new branch, or unlock "main"\? The answer holds for that task/);
  git(closed, 'switch', '-q', '-c', 'feat/x');
  assert.match(branchRuleLine(closed), /this branch \("feat\/x"\), a new branch, or unlock "main"/);
  const ci = repo(); write(ci, '.github/workflows/ci.yml');
  assert.match(branchRuleLine(ci), /CLOSED \(CI/);
  write(ci, '.rsc/.no-trunk-guard', '');
  assert.match(branchRuleLine(ci), /OPEN/, '«main» chosen at install wins over the signals');
});

// Field tests 3.0.7 and 3.0.8: nobody ever committed .rsc.json or the Claude settings, so the harness
// never reached a teammate. Session start says so — weekly at most, and never commits by itself.
test('tsd40 · an uncommitted harness in a repo with a remote is pointed out, at most once a week', async () => {
  const { harnessCommitNotice } = await import('../targets/team-safe-start.mjs');
  const root = mkdtempSync(join(tmpdir(), 'rsc-harness-commit-'));
  const g = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  g('init', '-q');
  writeFileSync(join(root, '.rsc.json'), '{}\n');
  assert.equal(harnessCommitNotice(root), '', 'no remote: nobody to share with');
  g('remote', 'add', 'origin', 'https://example.invalid/x.git');
  const now = Date.parse('2026-10-07T10:00:00Z');
  assert.match(harnessCommitNotice(root, now), /harness not committed[\s\S]*\.rsc\.json[\s\S]*Do not commit them on your own/);
  assert.equal(harnessCommitNotice(root, now + 3600e3), '', 'not again the same week');
  assert.match(harnessCommitNotice(root, now + 8 * 24 * 3600e3), /harness not committed/);
  g('add', '.rsc.json');
  g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--no-verify', '-m', '🔧 harness');
  assert.equal(harnessCommitNotice(root, now + 30 * 24 * 3600e3), '', 'committed: silent for good');
});

// Team simulation D7 (G1): the default branch can be moved without a commit — `git update-ref` and a
// forced `git branch` rewrite where it points. On a closed trunk that is the same landing, unreviewed.
test('tsd18 · moving the closed default branch by ref (update-ref, branch -f/-M/-C) is denied with the way out', async () => {
  const r = repo(); write(r, 'Dockerfile');
  git(r, 'switch', '-q', '-c', 'feat/x');
  for (const command of ['git update-ref refs/heads/main HEAD', 'git update-ref -m "x" refs/heads/main abc123',
    'git update-ref -d refs/heads/main', 'git branch -f main HEAD', 'git branch --force main', 'git -C . branch -f main feat/x',
    'git branch -M feat/x main', 'git branch -C main', 'bash -c "git branch -f main"']) {
    const reason = await evaluate({ root: r, command, cwd: r });
    assert.match(reason ?? '', /closed for the agent/, `not denied: ${command}`);
    assert.match(reason, /pull request/, 'P6: the way out is in the message');
    assert.match(reason, /rsc main unlock/);
  }
  for (const command of ['git branch -f feat/y main', 'git update-ref refs/heads/feat/y HEAD', 'git branch feat/z',
    'git branch -M old feat/new', 'git branch -d feat/x', 'grep "git branch -f main" notes.md']) {
    assert.equal(await evaluate({ root: r, command, cwd: r }), null, `over-fired: ${command}`);
  }
  const simple = repo(); git(simple, 'switch', '-q', '-c', 'feat/x');
  assert.equal(await evaluate({ root: simple, command: 'git branch -f main HEAD', cwd: simple }), null, 'an open trunk is the person\'s call');
});

// Second team simulation: nothing stopped `git push origin HEAD:main` from a feature branch; only the
// server's branch protection did, and a repo without one would have taken it.
test('tsd41 · pushing straight into the closed default branch by refspec is denied; ordinary pushes are not', async () => {
  const r = repo(); write(r, 'Dockerfile');
  git(r, 'switch', '-q', '-c', 'feat/x');
  for (const command of ['git push origin HEAD:main', 'git push origin feat/x:main', 'git push origin feat/x:refs/heads/main',
    'git push origin +HEAD:main', 'git push -o ci.skip origin HEAD:main', 'git push --mirror origin', 'bash -c "git push origin HEAD:main"']) {
    assert.match((await evaluate({ root: r, command, cwd: r })) ?? '', /closed for the agent/, `not denied: ${command}`);
  }
  for (const command of ['git push origin feat/x', 'git push -u origin HEAD', 'git push origin HEAD:feat/x', 'git push origin main:main-backup']) {
    assert.equal(await evaluate({ root: r, command, cwd: r }), null, `over-blocked: ${command}`);
  }
  const open = repo(); git(open, 'switch', '-q', '-c', 'feat/y');
  assert.equal(await evaluate({ root: open, command: 'git push origin HEAD:main', cwd: open }), null, 'an open trunk is not guarded');
});

// #316: on Windows the session's root arrives as "c:\…" (VS Code) and git lists worktrees as "C:/…".
// The JS realpath keeps whatever case it was given, so a worktree already inside .worktrees/ looked
// outside, its computed destination was itself, and every session said "Sin mover … ya existe".
// macOS has the same case-insensitive disk and the same JS realpath, so the real bug reproduces here.
test('tsd-316a · a worktree already inside .worktrees/ is left alone when the root arrives in another case (#316)', async (t) => {
  const { relocateOldWorktrees } = await import('../targets/team-safe-start.mjs');
  const r = repo();
  const flipped = join(dirname(r), basename(r).replace(/[a-z]/i, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())));
  if (flipped === r || !existsSync(flipped)) { t.skip('case-sensitive file system: the case variant does not exist'); return; }
  const inside = join(r, '.worktrees', 'feat-y');
  git(r, 'worktree', 'add', '-q', inside, '-b', 'feat/y');
  const said = await relocateOldWorktrees(flipped);
  assert.equal(said, '', `nothing to say about a worktree already inside, got: ${said}`);
  assert.ok(existsSync(inside), 'the worktree must stay where it is');
});

test('tsd-316b · "inside the project" ignores drive-letter case and slash style on Windows (#316)', async () => {
  const { isInside } = await import('../targets/team-safe-start.mjs');
  assert.equal(isInside('C:\\Users\\ana\\proj\\.worktrees\\feat', 'c:\\Users\\ana\\proj', 'win32'), true);
  assert.equal(isInside('C:/Users/ana/proj/.worktrees/feat', 'c:\\Users\\ana\\proj', 'win32'), true);
  assert.equal(isInside('c:\\Users\\ana\\proj', 'C:\\Users\\ana\\proj\\', 'win32'), true);
  assert.equal(isInside('C:\\Users\\ana\\proj-feat', 'c:\\Users\\ana\\proj', 'win32'), false, 'a sibling is not inside');
  // A case-sensitive system keeps distinguishing case, and siblings stay outside everywhere.
  assert.equal(isInside('/home/ana/Proj/.worktrees/x', '/home/ana/proj', 'linux'), false);
  assert.equal(isInside('/home/ana/proj/.worktrees/x', '/home/ana/proj', 'linux'), true);
  assert.equal(isInside('/home/ana/proj-x', '/home/ana/proj', 'linux'), false);
});

// ------------------------------------------------------------------ branch-guard: rule C
//
// 2026-10-27, Eric: a worktree goes in `.worktrees/` at the root the session works in, never inside a
// project folder. In a workspace that holds its projects as folders (`03-PROJECTS/<p>/`), the agent
// ran `git -C <p> worktree add .worktrees/<b>` and the relative path landed inside the project.

function workspace() {
  const root = repo();
  const child = join(root, '03-PROJECTS', 'app');
  mkdirSync(child, { recursive: true });
  git(child, 'init', '-q', '-b', 'main');
  git(child, 'config', 'user.name', 'Eric');
  git(child, 'config', 'user.email', 'eric@x');
  write(child, 'a.txt');
  git(child, 'add', '-A');
  git(child, 'commit', '-q', '-m', 'c0');
  return { root, child };
}

test('tsd50 · a worktree of a project folder is denied inside the project, with the command for the root', async () => {
  const { root } = workspace();
  for (const command of [
    'git -C 03-PROJECTS/app worktree add .worktrees/feat-x -b feat/x',
    'cd 03-PROJECTS/app && git worktree add .worktrees/feat-x -b feat/x',
    'git -C 03-PROJECTS/app worktree add -b feat/x .worktrees/feat-x origin/main',
  ]) {
    const reason = await evaluate({ root, command, cwd: root });
    assert.match(reason ?? '', /never inside a project folder/, command);
    assert.ok(reason.includes(`git -C 03-PROJECTS/app worktree add ${join(root, '.worktrees', 'app-feat-x')} -b feat/x`),
      `P6: the exact way out is in the message — ${reason}`);
  }
});

test('tsd51 · the root .worktrees/ is allowed, for the root repo and for a project folder; a sibling is not', async () => {
  const { root } = workspace();
  const ok = [
    `git -C 03-PROJECTS/app worktree add ${join(root, '.worktrees', 'app-feat-x')} -b feat/x`,
    'git worktree add .worktrees/feat-x -b feat/x',
    'git worktree list',
  ];
  for (const command of ok) assert.equal(await evaluate({ root, command, cwd: root }), null, command);
  const sibling = await evaluate({ root, command: 'git worktree add ../elsewhere -b feat/x', cwd: root });
  assert.match(sibling ?? '', /git worktree add \.worktrees\/feat-x -b feat\/x/);
});

test('tsd52 · a repo outside the root, words in quotes, and isolation turned off are not judged', async () => {
  const { root } = workspace();
  const outside = repo();
  assert.equal(await evaluate({ root, command: `git -C ${outside} worktree add ${outside}/wt -b feat/x`, cwd: root }), null);
  assert.equal(await evaluate({ root, command: 'grep -rn "git worktree add" docs/', cwd: root }), null);
  write(root, '.rsc/.no-worktree-isolation', '');
  assert.equal(await evaluate({ root, command: 'git -C 03-PROJECTS/app worktree add .worktrees/x -b feat/x', cwd: root }), null);
});

test('tsd53 · a project worktree at the root is not moved back into the project at session start', async () => {
  const { relocateOldWorktrees } = await import('../targets/team-safe-start.mjs');
  const { root, child } = workspace();
  const dest = join(root, '.worktrees', 'app-feat-x');
  git(child, 'worktree', 'add', '-q', dest, '-b', 'feat/x');
  assert.equal(await relocateOldWorktrees(child), '');
  assert.ok(git(child, 'worktree', 'list').includes(dest), 'it stays at the root');
});

test('#399 always reserves the primary checkout and permits work in a linked checkout', async () => {
  const root = repo();
  write(root, '.rsc.json', JSON.stringify({ isolation: 'always' }));
  const check = (cwd, command) => evaluate({ root, cwd, command });
  assert.match(await check(root, 'git switch -c feat/task'), /git worktree add/);
  assert.match(await check(root, 'git commit -m task'), /git worktree add/);
  assert.equal(await check(root, 'git pull --ff-only'), null);
  const checkout = join(root, '.worktrees', 'task');
  git(root, 'worktree', 'add', '-qb', 'feat/task', checkout);
  assert.equal(await check(checkout, 'git commit -m task'), null);
  assert.equal(await check(checkout, 'git switch -c feat/next'), null);
  const { branchRuleLine } = await import('../targets/trunk-policy.mjs');
  assert.match(branchRuleLine(root), /git worktree add/);
  assert.doesNotMatch(branchRuleLine(root, checkout), /straight on it|git worktree add/);
  write(root, '.rsc.json', JSON.stringify({ isolation: 'always', worktreeManager: 'orca' }));
  assert.match(await check(root, 'git switch -c feat/next'), /orca worktree create/);
  assert.match(await check(root, 'git worktree add .worktrees/next -b feat/next'), /orca worktree create/);
  assert.match(branchRuleLine(root), /orca worktree create/);
  assert.doesNotMatch(branchRuleLine(root), /git worktree add/);
  write(root, '.rsc/.no-worktree-isolation', '');
  assert.equal(await check(root, 'git switch -c feat/next'), null);
});

test('#412 isolation follows the enclosing checkout through real nested submodules', async () => {
  const root = repo();
  const lib = repo();
  const submodule = (cwd, ...args) => git(cwd, '-c', 'protocol.file.allow=always', 'submodule', ...args);
  submodule(lib, 'add', '-q', repo(), 'nested');
  git(lib, 'commit', '-qm', 'nested');
  submodule(root, 'add', '-q', lib, 'lib');
  write(root, '.rsc.json', JSON.stringify({ isolation: 'always' }));
  git(root, 'commit', '-qam', 'lib');
  const task = join(root, '.worktrees', 'task');
  git(root, 'worktree', 'add', '-qb', 'feat/task', task);
  for (const cwd of [root, task]) submodule(cwd, 'update', '-q', '--init', '--recursive');

  assert.equal(isPrimaryCheckout(mkdtempSync(join(tmpdir(), 'outside-'))), false);
  const denials = {};
  for (const rel of ['.', 'lib', 'lib/nested']) {
    assert.equal(isPrimaryCheckout(join(root, rel)), true);
    for (const action of ['commit', 'switch -c feat/x', 'merge origin/main']) {
      const command = rel === '.' ? `git ${action}` : `git -C ${rel} ${action}`;
      assert.match(await evaluate({ root, cwd: root, command }), /reserves the primary checkout/, command);
      const reason = await evaluate({ root, cwd: task, command });
      if (reason) denials[command] = reason;
    }
  }
  assert.deepEqual(denials, {});
  for (const rel of ['.', 'lib', 'lib/nested']) assert.equal(isPrimaryCheckout(join(task, rel)), false);

  git(task, 'init', '-q', 'independent');
  assert.equal(isPrimaryCheckout(join(task, 'independent')), true, 'a nested repo is not necessarily a submodule');
  assert.match(await evaluate({ root, cwd: task, command: 'git -C independent commit' }), /reserves the primary checkout/);

  // The default-branch rule still applies independently of isolation.
  git(join(task, 'lib'), 'switch', '-q', 'main');
  write(task, 'lib/.rsc/.no-trunk-open', '');
  assert.match(await evaluate({ root, cwd: task, command: 'git -C lib commit' }), /closed for the agent/);

  if (process.platform !== 'win32') {
    const spaced = join(root, '.worktrees', 'spaced ');
    git(root, 'worktree', 'add', '-qb', 'feat/spaced', spaced);
    submodule(spaced, 'update', '-q', '--init');
    assert.equal(isPrimaryCheckout(join(spaced, 'lib')), false, 'the trailing space belongs to the superproject path');
    assert.equal(await evaluate({ root, cwd: spaced, command: 'git -C lib commit' }), null);
  }
});
