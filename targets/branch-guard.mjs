#!/usr/bin/env node
// rsc Branch guard (claude). Wired by targets/claude.js onto PreToolUse (matcher Bash) as
// `node ...`, like ship-guard. argv[2] = project root · stdin = PreToolUse hook JSON.
//
// Two rules from team-safe-default, each the deterministic floor of something the skills decide:
//
//   A · the default branch is closed for the agent where the project shows it is complex or in
//       production (trunk-policy.mjs). A commit or a merge there is denied, and the message says
//       how to carry on: a branch, or — if the project is in fact simple — the person unlocking it.
//   B · another session is working in this same checkout (session-memory-core.mjs). Switching
//       branches here would change its files under it, so it is denied, and the message says how to
//       carry on: a worktree under `.worktrees/`.
//   C · a worktree goes in `.worktrees/` at the root the session works in, never inside a project
//       folder (Eric, 2026-10-27). In a workspace holding its projects as folders, `git -C <p>
//       worktree add .worktrees/<b>` resolved inside the project; it is denied with the root's path.
//
// Every denial carries its way out (constitution P6). Only what the AGENT runs is seen: a person
// committing in their own terminal is never touched (spec, P3). FAIL-OPEN: no repo, no git, a module
// missing, anything unclear → allow. Opt-outs, both PROJECT switches: `.rsc/.no-trunk-guard`
// («desbloquea main» / `rsc main unlock`) and `.rsc/.no-worktree-isolation` (`rsc isolation off`).
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32, posix } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

function allow() { process.exit(0); }
function deny(reason) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  }));
  process.exit(0);
}

const GIT_OPTS = String.raw`(?:(?:-C\s+\S+|-c\s+\S+|--(?:work-tree|git-dir|namespace)\s+\S+|--\S+)\s+)*`;
export const COMMITS_HERE = new RegExp(String.raw`\bgit\s+${GIT_OPTS}(?:commit|merge|cherry-pick|revert|am)(?![\w-])`);
// A branch move: switch, or checkout of something that is not a path (`checkout -- f`, `checkout HEAD -- f`).
export const MOVES_BRANCH = new RegExp(String.raw`\bgit\s+${GIT_OPTS}(?:switch(?![\w-])|checkout(?![\w-])(?![^;&|\n]*\s--(?:\s|$)))`);

// A move of a branch REF without a commit: `git update-ref <ref> …` or a forced `git branch`
// (-f/--force, -M, -C). Which ref it moves is read by refMoveTarget().
export const MOVES_REF = new RegExp(String.raw`\bgit\s+${GIT_OPTS}(?:update-ref(?![\w-])|branch\s+(?:\S+\s+)*?(?:-[A-Za-z]*[fMC][A-Za-z]*|--force)(?=\s|$))`);

// A push whose DESTINATION is named: `git push origin HEAD:main`, `feat/x:refs/heads/main`, `--mirror`.
export const PUSHES = new RegExp(String.raw`\bgit\s+${GIT_OPTS}push(?![\w-])`);

/** True when this push segment writes to branch `trunk` on the remote by an explicit refspec. */
export function pushesTo(seg, trunk) {
  const t = tokens(seg.replace(/^.*?\bgit\s+/, '').replace(/^(?:(?:-C|-c)\s+\S+\s+|--\S+\s+)*/, ''));
  if (t.shift() !== 'push') return false;
  const args = [];
  for (let i = 0; i < t.length; i++) {
    if (t[i] === '--mirror') return true; // rewrites every ref on the remote, the default branch included
    if (/^(-o|--push-option|--repo|--receive-pack|--exec)$/.test(t[i])) { i++; continue; }
    if (!t[i].startsWith('-')) args.push(t[i]);
  }
  return args.slice(1).some((spec) => {
    const dst = spec.replace(/^\+/, '').split(':')[1];
    return dst !== undefined && dst.replace(/^refs\/heads\//, '') === trunk;
  });
}

export const ADDS_WORKTREE = new RegExp(String.raw`\bgit\s+${GIT_OPTS}worktree\s+add(?![\w-])`);

/** `git worktree add [opts] <path> [<commit-ish>]` → { path, branch } (branch from -b/-B), or null. */
export function worktreeAddTarget(seg) {
  const t = tokens(seg.replace(/^.*?\bgit\s+/, '').replace(/^(?:(?:-C|-c)\s+\S+\s+|--\S+\s+)*/, ''));
  if (t.shift() !== 'worktree' || t.shift() !== 'add') return null;
  let branch = null;
  let path = null;
  for (let i = 0; i < t.length; i++) {
    if (/^-[bB]$/.test(t[i])) { branch = t[++i] ?? null; continue; }
    if (t[i] === '--reason') { i++; continue; }
    if (!t[i].startsWith('-') && path === null) path = t[i];
  }
  return path === null ? null : { path, branch };
}

/** realpath of what exists, with the not-yet-created tail kept: a worktree path does not exist yet. */
function realish(p) {
  let head = p;
  const tail = [];
  while (!existsSync(head)) { const up = dirname(head); if (up === head) return p; tail.unshift(basename(head)); head = up; }
  try { return join(realpathSync(head), ...tail); } catch { return p; }
}

const within = (p, dir) => p === dir || p.startsWith(dir + sep);

/** Rule C: the reason to deny this `worktree add`, or null. Repos outside the root are not judged. */
export function worktreePlaceDenial({ root, here, seg, at }) {
  const target = worktreeAddTarget(seg);
  if (!target) return null;
  const home = realish(root);
  if (!within(here, home)) return null;
  const dest = realish(isAbsolute(target.path) ? target.path : resolve(at, target.path));
  const place = join(home, '.worktrees');
  if (within(dest, place) && dest !== place) return null;
  const slug = (target.branch || basename(dest)).replace(/[\\/]+/g, '-');
  const b = target.branch ? ` -b ${target.branch}` : '';
  const rel = relative(home, here).split(sep).join('/');
  const how = here === home
    ? `\`git worktree add .worktrees/${slug}${b}\``
    : `\`git -C ${rel} worktree add ${join(place, `${basename(here)}-${slug}`)}${b}\``;
  return 'rsc: a worktree goes in `.worktrees/` at the root you work in, never inside a project folder ' +
    `and never beside it (${dest} is not under ${place}). Create it with ${how} and work inside it; ` +
    'tell the person that is where the work now runs. To stop rsc judging worktrees: `npx @ericrisco/rsc isolation off`.';
}

export const unquoted = (command) => command.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""');

/** Where the git command actually runs: `git -C <dir>`, or a leading `cd <dir> &&`, else the cwd. */
function shellDir(token, base, { platform = process.platform, shell = 'Bash' } = {}) {
  // A real directory named "$A" tells us nothing about the value of a shell variable.
  // Never expand user input. Single quotes already denote a literal in both shells.
  if (!token || (!token.startsWith("'") && /\$[\p{L}\p{N}_{(@*#?!$-]|`/u.test(token))) return null;
  const raw = token.replace(/^["']|["']$/g, '');
  if (platform !== 'win32') return posix.isAbsolute(raw) ? raw : base && posix.resolve(base, raw);
  // MSYS drive mounts are translated by Git Bash when launching native tools.
  // Our Git subprocess receives its arguments directly, so supply the native path here.
  const native = shell === 'Bash'
    ? raw.replace(/^\/([a-z])(?:\/|$)/i, (_, drive) => `${drive.toUpperCase()}:/`)
    : raw;
  if (!base) return /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(native) ? win32.resolve(native) : null;
  return win32.resolve(base, native);
}

export function effectiveDir(command, base, options) {
  const c = command.match(/\bgit\s+(?:-c\s+\S+\s+)*-C\s+("[^"]+"|'[^']+'|\S+)/);
  const d = command.match(/^\s*cd\s+("[^"]+"|'[^']+'|\S+)\s*&&/);
  const dir = d ? shellDir(d[1], base, options) : base;
  return c ? shellDir(c[1], dir, options) : dir;
}

function directoryChange(segment, shell) {
  const ps = shell === 'PowerShell';
  const m = segment.match(ps
    ? /^\s*(cd|set-location|push-location|pushd|sl|pop-location|popd)(?=\s|$)(.*)$/i
    : /^\s*(cd|pushd|popd)(?=\s|$)(.*)$/);
  if (!m) return null;
  const name = m[1].toLowerCase();
  // Bash commonly silences the stack listing. Only this literal suffix is understood.
  const rest = (!ps && name !== 'cd' ? m[2].replace(/\s+>\s*\/dev\/null\s*$/, '') : m[2]).trim();
  if (name.startsWith('pop')) return rest ? { unknown: true } : { pop: true };
  const push = name.startsWith('push');
  if (push && !rest) return ps ? { push, token: '.' } : { swap: true };
  const arg = ps ? rest.replace(/^-(?:LiteralPath|Path)(?:\s*:\s*|\s+)/i, '') : rest.replace(/^--\s+/, '');
  if (arg.startsWith('-') || !/^(?:"[^"]+"|'[^']+'|[^\s"'()]+)$/.test(arg)) return { unknown: true };
  return { push, token: arg };
}

const gitAt = (dir) => (...args) => {
  const r = spawnSync('git', ['-C', dir, ...args], { windowsHide: true, encoding: 'utf8' });
  return r.status === 0 ? (r.stdout || '').trim() : null;
};

const ago = (iso) => {
  const min = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  return min <= 1 ? 'just now' : `${min} min ago`;
};

// The quote-aware split, the heredoc strip and the shell unwrapping (`bash -c "…"`, `eval`, `env`…)
// live in shell-unwrap.mjs, shared with the other guards (E2E defect 15). It is a sibling import
// like trunk-policy.mjs; without it the guard cannot read a command and fails open.
const SH = await import(new URL('./shell-unwrap.mjs', import.meta.url)).catch(() => null);
const tokens = (s) => s.trim().split(/\s+/).filter(Boolean);

/** What a branch-moving segment moves to, or null if it is a path checkout after all (`checkout .`). */
function moveTarget(seg, dir) {
  const t = tokens(seg.replace(/^.*?\bgit\s+/, '').replace(/^(?:(?:-C|-c)\s+\S+\s+|--\S+\s+)*/, ''));
  const verb = t.shift();
  const create = t.findIndex((x) => /^-[cCbB]$/.test(x));
  if (create >= 0) return { name: t[create + 1] || null, created: true };
  const name = t.find((x) => !x.startsWith('-'));
  if (!name) return { name: null, created: false };
  if (verb === 'checkout' && (name === '.' || (existsSync(resolve(dir, name)) && !gitAt(dir)('rev-parse', '--verify', '--quiet', `refs/heads/${name}`)))) return null;
  return { name, created: false };
}

/** The branch a ref-moving segment points somewhere else (`update-ref refs/heads/x`, `branch -f x`), or null. */
export function refMoveTarget(seg) {
  const t = tokens(seg.replace(/^.*?\bgit\s+/, '').replace(/^(?:(?:-C|-c)\s+\S+\s+|--\S+\s+)*/, ''));
  const verb = t.shift();
  if (verb === 'update-ref') {
    const args = [];
    for (let i = 0; i < t.length; i++) {
      if (t[i] === '-m') { i++; continue; }
      if (t[i] === '--stdin') return null; // refs come from stdin: unreadable here
      if (!t[i].startsWith('-')) args.push(t[i]);
    }
    const m = (args[0] || '').match(/^refs\/heads\/(.+)$/);
    return m ? m[1] : null;
  }
  if (verb !== 'branch') return null;
  const flags = t.filter((x) => x.startsWith('-'));
  const names = t.filter((x) => !x.startsWith('-'));
  const short = flags.filter((f) => /^-[A-Za-z]+$/.test(f)).join('');
  const renames = /[mMcC]/.test(short) || flags.some((f) => /^--(move|copy)$/.test(f));
  const forced = /[fMC]/.test(short) || flags.includes('--force');
  if (!forced || /[dD]/.test(short)) return null;
  // `branch -M [old] new` / `-C [old] new`: the last name is the one overwritten; `-f name [start]`: the first.
  return (renames ? names[names.length - 1] : names[0]) || null;
}

/**
 * Rule A and rule B, judged segment by segment: a chain is followed the way the shell runs it, so
 * `git switch -c feat/x && git commit` is a commit on feat/x (allowed) and `git switch main && git
 * merge feat/x` is a merge on main (judged as one). `cd` and `git -C` move the folder being judged.
 */
export async function evaluate({ root, command, cwd, sessionId, shell = 'Bash' }) {
  if (typeof command !== 'string' || !command) return null;
  if (!SH) return null;
  // Words inside quotes or heredocs are text, not commands: `grep -rn "git commit" docs/` is a search.
  // Except where a wrapper hands the string to a shell: `bash -c "git commit"` runs the commit, so
  // the segments judged are the ones the shell would really run (shell-unwrap.mjs).
  const raw = SH.expand(command);
  const segs = raw.map(unquoted);
  if (!segs.some((s) => COMMITS_HERE.test(s) || MOVES_BRANCH.test(s) || MOVES_REF.test(s) || PUSHES.test(s) || ADDS_WORKTREE.test(s))) return null;
  const self = (rel) => new URL(rel, import.meta.url);
  const policy = await import(self('./trunk-policy.mjs')).catch(() => null);
  const always = policy?.isolationMode?.(root) === 'always';
  let dir = cwd || root;
  const locations = [];
  const branchAt = new Map(); // toplevel → branch the chain has moved it to

  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    const cd = directoryChange(raw[i] || seg, shell);
    if (cd) {
      if (cd.pop || cd.swap) {
        const previous = locations.pop();
        if (cd.swap && previous !== undefined) locations.push(dir);
        dir = previous ?? null;
      } else {
        if (cd.unknown) locations.length = 0;
        if (cd.push) locations.push(dir);
        dir = shellDir(cd.token, dir, { shell });
      }
      continue;
    }
    const commits = COMMITS_HERE.test(seg);
    const moves = MOVES_BRANCH.test(seg);
    const movesRef = MOVES_REF.test(seg);
    const pushes = PUSHES.test(seg);
    const addsWorktree = ADDS_WORKTREE.test(seg);
    if (!commits && !moves && !movesRef && !pushes && !addsWorktree) continue;
    const at = effectiveDir(raw[i] || seg, dir, { shell });
    if (!at) {
      const trunkGuard = (pushes || commits || movesRef) && !existsSync(join(root, '.rsc', '.no-trunk-guard'));
      const isolation = (always && commits) || ((moves || addsWorktree) && !existsSync(join(root, '.rsc', '.no-worktree-isolation')));
      if (!trunkGuard && !isolation) continue;
      return 'rsc could not identify the Git repository for this write. The guard cannot expand shell variables or infer an unknown location. Use a literal path with git -C.';
    }
    const git = gitAt(at);
    const top = git('rev-parse', '--show-toplevel');
    if (!top) {
      if ((pushes || commits) && !existsSync(join(root, '.rsc', '.no-trunk-guard'))) {
        return 'rsc could not identify the Git repository for this write. Check the working directory with git rev-parse --show-toplevel and retry from the intended checkout.';
      }
      continue;
    }
    const here = (() => { try { return realpathSync(top); } catch { return top; } })();

    if (always && addsWorktree && within(here, realish(root)) && policy.usesOrca(root)) {
      return policy.worktreeInstruction(root);
    }
    const move = moves && moveTarget(seg, at);
    if (always && (commits || move) && within(here, realish(root)) && policy.isPrimaryCheckout(here)) {
      return `rsc isolation always reserves the primary checkout for reading and pulling. ${policy.worktreeInstruction(root)}`;
    }

    if (addsWorktree && !existsSync(join(root, '.rsc', '.no-worktree-isolation'))) {
      const reason = worktreePlaceDenial({ root, here, seg, at });
      if (reason) return reason;
    }

    if (move) {
      if (!existsSync(join(root, '.rsc', '.no-worktree-isolation'))) {
        const reason = await isolationDenial({ root, here, sessionId, self });
        if (reason) return reason;
      }
      if (move.name) branchAt.set(here, move.name);
    }

    // Rule A, the other way onto the default branch: pointing it somewhere else without a commit.
    if (movesRef && !existsSync(join(root, '.rsc', '.no-trunk-guard'))) {
      try {
        const { trunkPolicy, defaultBranchName } = await import(self('./trunk-policy.mjs'));
        const trunk = defaultBranchName(here);
        if (trunk && refMoveTarget(seg) === trunk) {
          const policy = trunkPolicy(here);
          if (policy.closed) return refDenial({ trunk, policy });
        }
      } catch { /* policy module missing → nothing to enforce */ }
    }

    // And by pushing straight into it: `git push origin HEAD:main` from a feature branch. Branch
    // protection on the server would refuse it, but a repo without one would take it (second team
    // simulation) — so the closed trunk is enforced here, where the agent runs it.
    if (pushes && !existsSync(join(root, '.rsc', '.no-trunk-guard'))) {
      try {
        const { trunkPolicy, defaultBranchName } = await import(self('./trunk-policy.mjs'));
        const trunk = defaultBranchName(here);
        if (trunk && pushesTo(seg, trunk)) {
          const policy = trunkPolicy(here);
          if (policy.closed) return refDenial({ trunk, policy, how: '`git push <remote> <branch>:' + trunk + '`' });
        }
      } catch { /* policy module missing → nothing to enforce */ }
    }

    if (commits && !existsSync(join(root, '.rsc', '.no-trunk-guard'))) {
      try {
        const { trunkPolicy, defaultBranchName } = await import(self('./trunk-policy.mjs'));
        const branch = branchAt.get(here) ?? git('symbolic-ref', '--quiet', '--short', 'HEAD');
        const trunk = defaultBranchName(here);
        if (branch && trunk && branch === trunk) {
          const policy = trunkPolicy(here);
          if (policy.closed) return await trunkDenial({ root, here, sessionId, self, trunk, policy });
        }
      } catch { /* policy module missing → nothing to enforce */ }
    }
  }
  return null;
}

async function othersHere({ root, here, sessionId, self }) {
  try {
    const { otherActiveSessions } = await import(self('./session-memory-core.mjs'));
    return otherActiveSessions({ cwd: root, worktreeCwd: here, sessionId, target: 'claude' });
  } catch { return []; } // no memory module → no detection
}

async function trunkDenial({ root, here, sessionId, self, trunk, policy }) {
  // Where a branch would go depends on rule B: alone → this same folder; with company → .worktrees/.
  // Whether to branch at all is the person's call: the agent asks, it never branches on its own.
  const others = existsSync(join(root, '.rsc', '.no-worktree-isolation')) ? [] : await othersHere({ root, here, sessionId, self });
  const branch = others.length
    ? '`git worktree add .worktrees/<branch> -b feat/<what>` and commit inside `.worktrees/<branch>/` (another session is working in this folder)'
    : '`git switch -c feat/<what>` in this same folder, no worktree';
  return `This project keeps its default branch "${trunk}" closed for the agent (it looks complex or in production: ${policy.signals.join(', ')}), so this change was not made. ` +
    `Do not choose for the person: ask them in one line whether to open a branch for this change or to unlock "${trunk}". ` +
    `Branch → ${branch}; it reaches "${trunk}" through a pull request. ` +
    'Unlock → only on their explicit answer, `npx @ericrisco/rsc main unlock` (a project decision, saved in .rsc.json), then commit again. ' +
    AUTOPILOT_LANDING;
}

// An autopilot run has nobody to ask, and the 4.0.1 test run read "ask them" as a reason to look for
// another way in. Landing a finished branch is `ship`'s job, and with the trunk closed it has exactly
// one legal path per case — this says which, so the denial ends the attempt instead of starting one.
const AUTOPILOT_LANDING = 'In autopilot (nobody to ask) and landing a finished feature branch: do not merge another way — ' +
  'with a remote, push the branch and open a pull request; without one, park it: write the exact merge command for the person ' +
  'in `02-DOCS/wiki/sdd/progress/<slug>.md` and stop (the `ship` skill, "No remote").';

function refDenial({ trunk, policy, how = '`git update-ref` and a forced `git branch`' }) {
  return `This project keeps its default branch "${trunk}" closed for the agent (it looks complex or in production: ${policy.signals.join(', ')}), so "${trunk}" was not moved — ` +
    `${how} land${how.includes(' and ') ? '' : 's'} work on it with no review. ` +
    `Work reaches "${trunk}" through a pull request: push the branch and open one (the \`ship\` skill). ` +
    `Do not choose for the person: if they want "${trunk}" moved by hand, ask them in one line; only on their explicit answer, \`npx @ericrisco/rsc main unlock\` (a project decision, saved in .rsc.json). ` +
    AUTOPILOT_LANDING;
}

async function isolationDenial({ root, here, sessionId, self }) {
  const others = await othersHere({ root, here, sessionId, self });
  if (!others.length) return null;
  const who = others.map((o) => `${o.target}${o.branch ? ` on "${o.branch}"` : ''}, ${ago(o.updatedAt)}`).join('; ');
  return `Another session is working in this same folder (${who}). Switching branches here would change its files under it. ` +
    'Work in a worktree instead, in `.worktrees/` at the root (never inside a project folder): `git worktree add .worktrees/<branch> -b <branch>` (or without -b for an existing branch; for a project in a folder, `git -C <project> worktree add <root>/.worktrees/<project>-<branch> -b <branch>`) and run everything inside it; tell the person that is where the project now runs. ' +
    'To turn this rule off for the project: `npx @ericrisco/rsc isolation off`.';
}

function isMain(metaUrl) {
  const invoked = process.argv[1];
  if (!invoked) return false;
  const me = fileURLToPath(metaUrl);
  try { return realpathSync(me) === realpathSync(invoked); } catch { return me === invoked; }
}

if (isMain(import.meta.url)) {
  const root = process.argv[2] || process.cwd();
  if (!existsSync(join(root, '.git'))) allow();
  let input = {};
  try { input = JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch { allow(); }
  if (!['Bash', 'PowerShell'].includes(input.tool_name || input.toolName)) allow();
  const command = input.tool_input?.command || input.toolInput?.command || '';
  const reason = await evaluate({ root, command, cwd: input.cwd || root, sessionId: input.session_id, shell: input.tool_name || input.toolName });
  if (reason) deny(reason);
  allow();
}
