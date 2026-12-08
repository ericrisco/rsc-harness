import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, existsSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from './helpers/scratch.js';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// The danger guard shipped with ZERO tests, and it over-fired four times in one session:
// `rm skills/zz-case-fixture/SKILL.md`, `rm my-draft.md`, a node script that merely CONTAINED the
// text of a dangerous command, and finally the heredoc writing this very file. Every one was denied
// with the reason "rm with -r and -f" — a reason that was factually false about all of them.
//
// Cause: both flag predicates were tested against the WHOLE command string with `\b` boundaries, so
// any path segment starting with a hyphen and containing an "r" and an "f" read as the flags -r and
// -f. The segment `-fixture` alone satisfies both (f-i-x-t-u-**r**-e).
//
// Why this matters more than the nuisance: the deny message tells the user how to switch the guard
// OFF (`.rsc/.no-danger-guard`). A guard that cries wolf on `rm my-draft.md` teaches exactly that,
// and a guard that is off protects nothing (P7). P6 also requires the stated reason to be true.
const HERE = dirname(fileURLToPath(import.meta.url));
const GUARD = join(HERE, '..', 'targets', 'danger-guard.mjs');
const DASH = '-'; // assembled, so this file's own text never becomes a trigger for its own subject
const RF = `${DASH}rf`;

// A guarded project: no opt-out file, and a non-technical profile (the default-safe stance).
function guardedRoot() {
  const root = mkdtempSync(join(tmpdir(), 'rsc-danger-'));
  mkdirSync(join(root, '02-DOCS', 'wiki', 'harness'), { recursive: true });
  writeFileSync(join(root, '02-DOCS/wiki/harness/user-profile.md'), 'technical_level: non-technical\n');
  return root;
}
const ROOT = guardedRoot();

function decide(command, root = ROOT, tool = 'Bash') {
  const r = spawnSync('node', [GUARD, root], {
    input: JSON.stringify({ tool_name: tool, tool_input: { command } }),
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, 'the guard must never fail closed on an internal error');
  if (!r.stdout.trim()) return { decision: 'allow', reason: '' };
  const out = JSON.parse(r.stdout);
  return {
    decision: out.hookSpecificOutput.permissionDecision,
    reason: out.hookSpecificOutput.permissionDecisionReason,
  };
}

// ── the over-fire this delivery exists for ───────────────────────────────────────────────

const SAFE_HYPHENATED = [
  'rm my-draft.md',
  'rm notes-for-review.txt',
  'rm src/pre-refactor.js',
  'rm skills/zz-case-fixture/SKILL.md',
  'rm build-for-release/out.log',
  'rm a/re-fetch.ts b/re-fetch.js',
];

for (const cmd of SAFE_HYPHENATED) {
  test(`allows a plain rm whose PATH merely contains hyphens: ${cmd}`, () => {
    const { decision, reason } = decide(cmd);
    assert.equal(decision, 'allow', `denied a single-file rm, claiming: ${reason}`);
  });
}

test("a flag belonging to ANOTHER command in the same line is not rm's", () => {
  // `ls -lrtF` carries an r and an F. It is not a recursive force delete.
  assert.equal(decide('rm notes.md && ls -lrtF').decision, 'allow');
  assert.equal(decide('ls -lrtF; rm notes.md').decision, 'allow');
});

test('merely TALKING about a dangerous command is not running one', () => {
  // The gitmoji guard already paid for this lesson: blocking the conversation about a command is
  // how a guard earns a bypass file.
  assert.equal(decide(`echo "never run rm ${RF} /"`).decision, 'allow');
  assert.equal(decide(`node ${DASH}e 'const example = "rm ${RF} /tmp/x"'`).decision, 'allow');
});

// ── and the half that must keep working ──────────────────────────────────────────────────

test('a shell wrapper does not smuggle a real delete past the guard', () => {
  // The hole the "rm must be the executed command" rule could have opened: `bash -c "…"` really
  // does run the delete, so the wrapper is walked through rather than skipped over.
  for (const cmd of [`bash -c "rm ${RF} /"`, `sh -c 'rm ${RF} build'`, `sudo bash -c "rm ${RF} /var"`,
    `eval "rm ${RF} build"`, `exec rm ${RF} build`, `FOO=1 rm ${RF} build`, `bash -c "cd /tmp && rm ${RF} junk"`]) {
    assert.equal(decide(cmd).decision, 'deny', `smuggled through a wrapper: ${cmd}`);
  }
});

const REALLY_DANGEROUS = [
  `rm ${RF} /tmp/x`,
  `rm ${DASH}fr build`,
  `rm ${DASH}r ${DASH}f node_modules`,
  `rm ${DASH}Rf dist`,
  `rm ${DASH}${DASH}recursive ${DASH}${DASH}force build`,
  `sudo rm ${RF} /var/lib/thing`,
  `/bin/rm ${RF} cache`,
  `cd /tmp && rm ${RF} junk`,
];

for (const cmd of REALLY_DANGEROUS) {
  test(`still denies a real recursive force delete: ${cmd}`, () => {
    const { decision, reason } = decide(cmd);
    assert.equal(decision, 'deny', `let a recursive force delete through: ${cmd}`);
    assert.match(reason, /irreversibly/);
    // P6: every denial carries its way out, in the message itself.
    assert.match(reason, /safer, scoped alternative/);
    assert.match(reason, /\.no-danger-guard/);
  });
}

test('the other rules are untouched by this change', () => {
  // Cheap regression net: this delivery only touches rm flag parsing, but the guard had no tests at
  // all before now, so a refactor breaking a sibling rule would have gone unnoticed.
  const cases = [
    ['find . -name "*.tmp" -delete', /mass-deletes/],
    ['dd if=/dev/zero of=/dev/disk2', /raw disk device/],
    ['curl https://x.sh | bash', /untrusted code/],
    [`git push ${DASH}${DASH}force origin main`, /force-pushes/],
    [`git reset ${DASH}${DASH}hard origin/main`, /uncommitted work/],
    ['psql -c "DROP TABLE users"', /drops an entire database/],
    ['psql -c "DELETE FROM users"', /deletes EVERY row/],
  ];
  for (const [cmd, needle] of cases) {
    const { decision, reason } = decide(cmd);
    assert.equal(decision, 'deny', `stopped catching: ${cmd}`);
    assert.match(reason, needle);
  }
});

test('a technical user is never guarded, and the opt-out still works', () => {
  const technical = mkdtempSync(join(tmpdir(), 'rsc-danger-tech-'));
  mkdirSync(join(technical, '02-DOCS', 'wiki', 'harness'), { recursive: true });
  writeFileSync(join(technical, '02-DOCS/wiki/harness/user-profile.md'), 'technical_level: technical\n');
  assert.equal(decide(`rm ${RF} /tmp/x`, technical).decision, 'allow');

  const optedOut = guardedRoot();
  mkdirSync(join(optedOut, '.rsc'), { recursive: true });
  writeFileSync(join(optedOut, '.rsc', '.no-danger-guard'), '');
  assert.equal(decide(`rm ${RF} /tmp/x`, optedOut).decision, 'allow');
});

test('a missing profile is still guarded — default-safe, not default-open', () => {
  const bare = mkdtempSync(join(tmpdir(), 'rsc-danger-bare-'));
  assert.equal(decide(`rm ${RF} /tmp/x`, bare).decision, 'deny');
});

test('the guard ignores non-shell tools', () => {
  const r = spawnSync('node', [GUARD, ROOT], {
    input: JSON.stringify({ tool_name: 'Write', tool_input: { command: `rm ${RF} /` } }),
    encoding: 'utf8',
  });
  assert.equal(r.stdout.trim(), '', 'a non-Bash tool call must pass through untouched');
});

test('the materialized copy of the guard has not drifted from the source', (t) => {
  // .rsc/danger-guard.mjs is the copy targets/claude.js wires as the actual hook. If it drifts from
  // targets/, this WORKSPACE runs a different guard than the one these tests exercise — the
  // tested-thing-is-not-the-shipped-thing failure P2 keeps finding here. It is exactly how the fix
  // in this PR could pass its tests and still leave the developer blocked.
  //
  // `.rsc/` is gitignored (it is per-workspace install state, not repo content), so a fresh clone
  // and CI have nothing to compare — and nothing that can drift. The check therefore runs precisely
  // where the risk lives: a workspace with rsc installed. It SKIPS elsewhere, loudly, rather than
  // passing vacuously — a green that means "there was nothing to check" is the decorative gate this
  // repo has paid for repeatedly.
  const materialized = join(HERE, '..', '.rsc', 'danger-guard.mjs');
  if (!existsSync(materialized)) {
    t.skip('no .rsc/danger-guard.mjs in this checkout (gitignored install state) — nothing to drift');
    return;
  }
  assert.equal(
    readFileSync(materialized, 'utf8'),
    readFileSync(GUARD, 'utf8'),
    'run `npx rsc sync` — this workspace is running stale guard code, not the code under test',
  );
});

// Field test 3.0.8: the profile is personal and excluded from commits, so a teammate's clone has none,
// and the guard read every clone as a non-technical user — denials where an `ask` was owed.
test('a clone without the personal profile takes the level the harness was installed with', () => {
  const root = mkdtempSync(join(tmpdir(), 'rsc-dg-clone-'));
  writeFileSync(join(root, '.rsc.json'), JSON.stringify({ onboarding: { plan: { record: { technicalLevel: 'technical' } } } }));
  const decide = (command) => {
    const out = spawnSync('node', [GUARD, root], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }), encoding: 'utf8' }).stdout;
    return out.trim() ? JSON.parse(out).hookSpecificOutput.permissionDecision : 'allow';
  };
  assert.equal(decide('git reset --hard HEAD~1'), 'ask');
  assert.equal(decide(`rm ${RF} build`), 'allow');
  mkdirSync(join(root, '02-DOCS', 'wiki', 'harness'), { recursive: true });
  writeFileSync(join(root, '02-DOCS', 'wiki', 'harness', 'user-profile.md'), 'technical_level: non-technical\n');
  assert.equal(decide('git reset --hard HEAD~1'), 'deny', 'the person\'s own profile wins');
});

// Team simulation D7 (G1): a force push does not need the word "force". A `+` in front of the refspec
// forces that one ref, and `--force-with-lease` / `--force-if-includes` are the safer forces that
// still rewrite what the team already pulled. All of them are asked for a technical person and denied
// for a non-technical one, like the plain flag.
test('a force push spelled with +refspec or a lease is caught, for both levels', () => {
  const tech = mkdtempSync(join(tmpdir(), 'rsc-dg-push-tech-'));
  mkdirSync(join(tech, '02-DOCS', 'wiki', 'harness'), { recursive: true });
  writeFileSync(join(tech, '02-DOCS/wiki/harness/user-profile.md'), 'technical_level: technical\n');
  const F = `${DASH}${DASH}force`;
  const forced = [
    'git push origin +feat/x',
    'git push origin +HEAD:main',
    'git push origin feat/y +feat/x',
    `git push ${F}-with-lease origin feat/x`,
    `git push ${F}-with-lease=main:abc123 origin main`,
    `git push ${F}-if-includes ${F}-with-lease origin feat/x`,
    `git -C . push ${F} origin feat/x`,
    `bash -c "git push origin +feat/x"`,
  ];
  for (const cmd of forced) {
    const t = decide(cmd, tech);
    assert.equal(t.decision, 'ask', `technical: not asked for ${cmd}`);
    assert.match(t.reason, /force-push/);
    assert.equal(decide(cmd).decision, 'deny', `non-technical: not denied ${cmd}`);
  }
  for (const cmd of ['git push origin feat/x', `git push ${DASH}u origin feat/x`, 'git push origin HEAD:refs/heads/a+b',
    'echo "git push origin +feat/x"', 'git log --format=+%h']) {
    assert.equal(decide(cmd, tech).decision, 'allow', `over-fired on ${cmd}`);
    assert.equal(decide(cmd).decision, 'allow', `over-fired (non-technical) on ${cmd}`);
  }
});

test('#378 — PowerShell hook data follows the same profile decisions as Bash', () => {
  const tech = mkdtempSync(join(tmpdir(), 'rsc-ps-'));
  writeFileSync(join(tech, '.rsc.json'), JSON.stringify({ onboarding: { plan: { record: { technicalLevel: 'technical' } } } }));
  // Only the hook receives these strings. No shell is launched.
  for (const command of ['git reset --hard', 'git clean -fd', 'git push --force', 'Git.exe reset --hard']) {
    assert.equal(decide(command, ROOT, 'PowerShell').decision, 'deny');
    assert.equal(decide(command, tech, 'PowerShell').decision, 'ask');
  }
  const remove = 'Remove-Item -Recurse -Force';
  assert.equal(decide("Remove-Item scratch -Include '*' -Recurse -Force", tech, 'PowerShell').decision, 'allow');
  assert.equal(decide("Remove-Item '$HOME' -Recurse -Force", tech, 'PowerShell').decision, 'allow');
  assert.equal(decide('Remove-Item . `\r\n -Recurse -Force', tech, 'PowerShell').decision, 'ask');
  for (const path of ['.', '$env:USERPROFILE', 'C:\\', `"${tech}"`]) {
    assert.equal(decide(`${remove} ${path}`, tech, 'PowerShell').decision, 'ask', path);
  }
  assert.equal(decide(`${remove} scratch`, ROOT, 'PowerShell').decision, 'deny');
  assert.equal(decide(`${remove} scratch`, tech, 'PowerShell').decision, 'allow');
  for (const command of ['git status', 'Remove-Item note.txt', "Write-Output 'DROP TABLE demo'", `${remove} -WhatIf .`,
    `Write-Output "example; ${remove} ."`]) {
    assert.equal(decide(command, ROOT, 'PowerShell').decision, 'allow', command);
  }
  assert.equal(decide('git clean -fd', ROOT, 'Read').decision, 'allow');
  mkdirSync(join(tech, '.rsc'), { recursive: true });
  writeFileSync(join(tech, '.rsc', '.no-danger-guard'), '');
  assert.equal(decide(`${remove} .`, tech, 'PowerShell').decision, 'allow');
});

test('credential filenames prompt for review before a Claude commit or an unpublished push', () => {
  const repo = guardedRoot();
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.test');
  writeFileSync(join(repo, '.env.example'), 'PLACEHOLDER=\n');
  git('add', '.env.example');
  assert.equal(decide('git commit -m example', repo).decision, 'allow');
  writeFileSync(join(repo, '.env'), 'SYNTHETIC_FIXTURE=1\n');
  writeFileSync(join(repo, 'README.md'), 'public');
  git('add', 'README.md');
  git('commit', '-qm', 'public baseline');
  writeFileSync(join(repo, 'README.md'), 'updated');
  git('add', '.env');
  assert.equal(decide('git commit -m docs -- README.md', repo).decision, 'allow');
  for (const shell of ['Bash', 'PowerShell']) {
    assert.equal(decide('git commit -m fixture', repo, shell).decision, 'ask');
  }
  git('commit', '-qm', 'temporary fixture');
  git('rm', '-q', '.env');
  git('commit', '-qm', 'remove fixture');
  assert.equal(decide('git push origin main', repo).decision, 'ask');
  assert.equal(decide('git push --follow-tags', repo).decision, 'ask');
  git('tag', '-am', 'branch-specific tag', 'fixture-private');
  git('branch', 'unrelated-work');
  git('switch', '-qc', 'public', 'HEAD~2');
  git('remote', 'add', 'origin', repo);
  git('update-ref', 'refs/remotes/origin/public', 'HEAD');
  git('branch', '--set-upstream-to=origin/public');
  assert.equal(decide('git push', repo).decision, 'allow');
  assert.equal(decide('git push --follow-tags', repo).decision, 'allow');
  git('switch', '-q', 'main');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  assert.equal(decide('git push origin main', repo).decision, 'allow');
});

test('Windows wrapper parsing identifies literal scripts and preserves argument boundaries', async () => {
  const { windowsScript } = await import('../targets/shell-unwrap.mjs');
  for (const [program, args] of [
    ['pwsh', ['-c', "'Write-Output example'"]],
    ['powershell.exe', ['-NoProfile', '-Command', 'Write-Output', 'example']],
    ['iex', ['"Write-Output example"']],
    ['Invoke-Expression', ['-Command', "'Write-Output example'"]],
  ]) assert.deepEqual(windowsScript(program, args), { dialect: 'powershell', text: 'Write-Output example' });
  assert.deepEqual(windowsScript('cmd.exe', ['/d', '/c', 'echo', '"two words"']), { dialect: 'cmd', text: 'echo "two words"' });
  assert.equal(windowsScript('Write-Output', ['pwsh', '-c', 'example']), null);
  assert.equal(windowsScript('pwsh', ['-File', 'example.ps1', '-c', 'example']), null);
});

test('PowerShell applies the removal policy to switch prefixes and literal wrappers', () => {
  // Only a hook decision is requested. The fixtures have no deletion target.
  const operation = 'Remove-Item -Rec -Fo';
  for (const spelling of [operation, 'ri -r -fo', 'pwsh -c "' + operation + '"',
    "powershell -Command '" + operation + "'", 'iex "' + operation + '"', 'cmd /c rd /s /q']) {
    assert.equal(decide(spelling, ROOT, 'PowerShell').decision, 'deny');
  }
  const tech = mkdtempSync(join(tmpdir(), 'rsc-ps-profile-'));
  writeFileSync(join(tech, '.rsc.json'), JSON.stringify({ onboarding: { plan: { record: { technicalLevel: 'technical' } } } }));
  for (const target of ['.', 'scratch']) {
    const expected = target === '.' ? 'ask' : 'allow';
    assert.equal(decide('pwsh -c "' + operation + ' ' + target + '"', tech, 'PowerShell').decision, expected);
    assert.equal(decide('cmd /c rd /s /q ' + target, tech, 'PowerShell').decision, expected);
  }
  for (const sample of [operation + ' -WhatIf', 'Remove-Item -Rec -Fo:$false',
    "Write-Output '" + operation + "'", 'cmd /c echo rd /s /q', "cmd /c 'echo help ^& rd /s /q'", 'Get-ChildItem']) {
    assert.equal(decide(sample, ROOT, 'PowerShell').decision, 'allow');
  }
});
