#!/usr/bin/env node
// rsc Ship guard (claude). Wired by targets/claude.js onto PreToolUse (matcher Bash)
// as `node ...` so it runs on every platform including Windows.
//   argv[2] = absolute project root   stdin = PreToolUse hook JSON
//
// Enforces the "close the feature before you leave it" rule at the one deterministic
// moment it matters: when a Bash command tries to switch to the trunk (main/master)
// or merge into it. A merge run ON the feature branch (`git merge origin/main`) brings
// the trunk in — it leaves nothing behind, so it is not judged (team simulation D10);
// a merge counts only where it lands on a trunk checkout (`git -C ../main merge feat`).
// rsc's own knowledge commits (📥/📝 docs(auto)) are not the person's unpushed work. If the current feature branch has uncommitted changes or commits
// that were never pushed, the guard DENIES the command and tells the agent to run
// `ship` (commit → push → PR). Opening the PR itself is `ship`'s job and the skill's
// hard rule. An explicitly open main also permits parking a clean local-only experiment,
// with a reminder; publishing and merging still run their separate gates.
//
// Design: precise (only fires on a trunk switch/merge), local-only (no network, no gh),
// and FAIL-OPEN — any ambiguity (detached HEAD, no repo, git error) allows the command.
// Opt out per project with .rsc/.no-ship-guard.
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = process.argv[2] || process.cwd();

function allow(message) {
  if (message) process.stdout.write(JSON.stringify({ systemMessage: message }));
  process.exit(0);
}
function deny(reason) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  }));
  process.exit(0);
}

// "Not a git repo" means: nothing to enforce. (The .no-ship-guard opt-out is checked
// AFTER the sello below — it opts out of THIS guard's branch-hygiene rules, not of a
// different feature that happens to share the hook. The sello has its own switch.)
if (!existsSync(join(root, '.git'))) allow();

// Read the tool call. Only Bash commands can move branches.
let input = {};
try { input = JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch { allow(); }
if (!['Bash', 'PowerShell'].includes(input.tool_name || input.toolName)) allow();
const command = input.tool_input?.command || input.toolInput?.command || '';
if (typeof command !== 'string' || !command) allow();

// ---- sello gate (opt-in) ----------------------------------------------------
// When the sello is ON for this project, delivery commands (commit, push, PR)
// must match the sealed bytes. OFF (the default) → this block is a no-op and the
// guard behaves exactly as before. checkSello itself fails open on environment
// problems and denies only on real divergence/no-review/corruption (spec).
// Deliberately BEFORE the .no-ship-guard opt-out: that file disables this guard's
// branch-hygiene rules; the sello is a separate opt-in with its own `sello off`.
try {
  const { checkSello, isEnabled, isDeliveryCommand } = await import(new URL('./sello.mjs', import.meta.url));
  if (isDeliveryCommand(command) && isEnabled(root)) {
    const verdict = checkSello(root);
    if (!verdict.ok) deny(verdict.message);
  }
} catch { /* sello lib missing/unloadable → nothing to enforce, fail open */ }

// ---- ASDD escalation gate ---------------------------------------------------
// A tier-2 branch does not leave the machine (push, PR) without a spec linked to it that passes the
// spec gate. Its own opt-out (.rsc/.no-asdd-gate); fail-open if a sibling is missing.
try {
  const sello = await import(new URL('./sello.mjs', import.meta.url));
  const { specCompleteness } = await import(new URL('./spec-completeness.mjs', import.meta.url));
  const { asddGate } = await import(new URL('./asdd-gate.mjs', import.meta.url));
  const verdict = asddGate(root, command, { sello, specCompleteness }, input.cwd || root);
  if (verdict) deny(verdict);
} catch { /* sibling missing/unloadable → nothing to enforce, fail open */ }

// Ship-guard's own opt-out (branch hygiene only — the sello above already ran).
if (existsSync(join(root, '.rsc', '.no-ship-guard'))) allow();

// Does this command try to land on / move to the trunk?
// Global options may sit before the subcommand (`git -C . switch main`, `git -c k=v merge`), and the
// command may be handed to a shell (`bash -c "git switch main"`): the segments judged are the ones the
// shell really runs, quoted text blanked (shell-unwrap.mjs, shared with the other guards — E2E defect
// 15). Without that sibling, the raw command as before.
const GOPTS = String.raw`(?:(?:-[Cc]\s+\S+|--\S+)\s+)*`;
const TRUNK = new RegExp(String.raw`\bgit\s+${GOPTS}(?:checkout|switch)\s+(?:-{1,2}\S+\s+)*(?:main|master)\b`);
const MERGE = new RegExp(String.raw`\bgit\s+${GOPTS}merge\b`);
const SH = await import(new URL('./shell-unwrap.mjs', import.meta.url)).catch(() => null);
const judged = SH ? SH.expand(command).map((s) => s.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""')) : [command];

// A parking exception is deliberately narrower than the legacy landing detector: one
// non-destructive switch, no chained delivery, and the checkout the command really addresses.
function parkingSwitch(text, cwd, depth = 0) {
  if (!SH || depth > 6 || /[$`<>]/.test(text)) return null;
  const parts = SH.segments(text);
  if (parts.length !== 1) return null;
  const args = SH.words(parts[0]).map(w => w.text);
  // Unlike generic command detection, granting an exception cannot discard environment
  // assignments or wrapper options: env -C and GIT_DIR can select another checkout.
  if (['bash', 'sh', 'zsh', 'dash', 'ksh'].includes(args[0]) && args[1] === '-c' && args.length === 3) {
    return parkingSwitch(args[2], cwd, depth + 1);
  }
  if (args.shift() !== 'git') return null;
  let dir = cwd;
  while (args[0] === '-C') {
    args.shift(); const path = args.shift();
    if (path === undefined) return null;
    dir = resolve(dir, path);
  }
  if (!['switch', 'checkout'].includes(args.shift())) return null;
  const names = args.filter(arg => !['-q', '--quiet'].includes(arg));
  if (names.length !== 1 || !['main', 'master'].includes(names[0])) return null;
  return { dir };
}
const parking = parkingSwitch(command, input.cwd || root);


const gitIn = (dir, ...args) => {
  const r = spawnSync('git', ['-C', dir, ...args], { windowsHide: true, encoding: 'utf8' });
  return r.status === 0 ? (r.stdout || '').trim() : null;
};
const git = (...args) => gitIn(root, ...args);

// A merge lands on the trunk only where the checkout it runs in IS on the trunk. Here that means a
// `git -C <dir> merge` aimed at another checkout; a merge in this one runs on the feature branch
// (checked below), and `git switch main && git merge x` is already caught by its switch.
function mergesIntoTrunk(segment) {
  if (!MERGE.test(segment)) return false;
  const m = segment.match(/\bgit\s+(?:-c\s+\S+\s+)*-C\s+(\S+)/);
  if (!m) return false;
  const dir = isAbsolute(m[1]) ? m[1] : resolve(root, m[1]);
  const b = gitIn(dir, 'rev-parse', '--abbrev-ref', 'HEAD');
  return b === 'main' || b === 'master';
}
if (!parking && !judged.some((s) => TRUNK.test(s) || mergesIntoTrunk(s))) allow();

// Commits in a range that are the person's: rsc's own knowledge commits are left out.
const RSC_OWN = /^(?:(?:📥|📝) )?docs\(auto\)/u;
function ownCommits(range) {
  const log = git('log', '--format=%s', range);
  if (log === null) return null;
  return log.split('\n').filter((s) => s && !RSC_OWN.test(s)).length;
}

const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
// Not on a feature branch (already trunk, detached, or git failed) → nothing to guard.
if (!branch || branch === 'HEAD' || branch === 'main' || branch === 'master') allow();

const tail = '\n(If this is intentional and you accept the risk, create .rsc/.no-ship-guard to disable this guard.)';

// 1) Uncommitted work would be carried off the feature branch.
// NUL records preserve unusual filenames and distinguish tracked changes from untracked
// editor metadata. Git's own ignore rules still apply; source files are never excluded here.
const dirty = git('status', '--porcelain=v1', '-z', '--untracked-files=all');
const pending = dirty?.split('\0').filter(Boolean).filter(record => !record.startsWith('?? .vscode/'));
if (pending?.length) {
  deny(`You're leaving feature branch "${branch}" with uncommitted changes. Commit them first — run the \`ship\` skill (commit → push → PR), don't abandon the diff.${tail}`);
}

// 2) Commits exist but were never pushed.
const upstream = git('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}');
if (upstream) {
  const ahead = ownCommits(`${upstream}..HEAD`);
  if (ahead && Number(ahead) > 0) {
    deny(`Feature branch "${branch}" has ${ahead} commit(s) not pushed to ${upstream}. Push them and open the PR — run the \`ship\` skill — before switching to the trunk.${tail}`);
  }
} else {
  // No upstream at all: if the branch carries commits beyond the trunk, it was never pushed.
  const aheadOfTrunk = ownCommits('main..HEAD') ?? ownCommits('master..HEAD');
  if (aheadOfTrunk && Number(aheadOfTrunk) > 0) {
    // workflow=main is the person's explicit choice. Parking keeps the local branch;
    // it neither delivers the experiment nor opts out of any push/spec/seal gate.
    const sameCheckout = parking && gitIn(parking.dir, 'rev-parse', '--absolute-git-dir') === git('rev-parse', '--absolute-git-dir');
    const remoteBranches = git('for-each-ref', '--format=%(refname:strip=3)', 'refs/remotes');
    const knownPublished = remoteBranches === null || remoteBranches.split('\n').includes(branch);
    if (sameCheckout && !knownPublished && existsSync(join(root, '.rsc', '.no-trunk-guard'))) {
      allow(`rsc: leaving "${branch}" parked locally with ${aheadOfTrunk} unpublished commit(s). The branch is preserved; return to it to resume. This does not publish or approve the work.`);
    }
    if (knownPublished) {
      deny(`Feature branch "${branch}" has a remote-tracking reference but no upstream configured. Recover: set its upstream with \`git branch --set-upstream-to=<remote>/<branch>\`, review any pending commits, and run the \`ship\` skill before returning to the trunk.${tail}`);
    }
    deny(`Feature branch "${branch}" was never pushed (no upstream, ${aheadOfTrunk} commit(s) ahead of the trunk). Push it and open a PR — run the \`ship\` skill — before leaving it.${tail}`);
  }
}

allow();
