#!/usr/bin/env node
// rsc Danger guard (claude). Wired by targets/claude.js onto PreToolUse (matcher Bash|PowerShell)
// as `node ...` so it runs on every platform including Windows.
//   argv[2] = absolute project root   stdin = PreToolUse hook JSON
//
// For a NON-TECHNICAL user (per 02-DOCS/wiki/harness/user-profile.md → technical_level),
// it DENIES irreversible, foot-gun shell commands and tells the agent to find a safer,
// scoped alternative. Default-safe: if there is no profile yet, the harness convention is
// "assume non-technical", so the guard is ON.
//
// A `technical` user used to get nothing at all, and the E2E of 2026-10-07 showed what that means:
// a small project with `main` open had no guard whatsoever, and `git reset --hard` would have wiped
// uncommitted work with only the model's judgment in the way. So a technical user now gets the
// short list of commands that destroy WORK OR SHARED HISTORY with no undo, as an `ask`: Claude Code
// stops and the person confirms. Never a deny — a technical person who wants it gets it in one click.
//
// Disable per project with .rsc/.no-danger-guard — but only when the USER explicitly asks
// for it (the deny message says so). Fail-open on any internal error (never brick a shell).
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { join, resolve, win32 } from 'node:path';

const root = process.argv[2] || process.cwd();

function allow() { process.exit(0); }
function ask(why, guidance = 'It cannot be undone, so the person confirms it.') {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      permissionDecisionReason: `rsc: this command ${why}. ${guidance}`,
    },
  }));
  process.exit(0);
}
function deny(why) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason:
        `BLOCKED for a non-technical user — this command ${why}. ` +
        `Do NOT run it, and do NOT reach the same result another way (a softer reset plus a delete is the ` +
        `same loss). Explain the risk in plain language, let the person decide, and propose a safer, scoped ` +
        `alternative that keeps their work (name exact paths, add a WHERE clause, back up first, etc.). ` +
        `Only if the USER explicitly insists on allowing dangerous commands here, create .rsc/.no-danger-guard to disable this guard.`,
    },
  }));
  process.exit(0);
}

if (existsSync(join(root, '.rsc', '.no-danger-guard'))) allow();

// technical_level === 'technical' → not guarded. non-technical / mixed / missing → guarded.
// The person's own profile first. It is personal and kept out of commits, so a teammate's clone has
// none — and falling straight to "non-technical" turned every clone into a wall of denials (field
// test 3.0.8). Next comes the level the harness was installed with, recorded in `.rsc.json`, which
// the team commits. Only with neither is the safe default applied.
function technicalLevel() {
  try {
    const txt = readFileSync(join(root, '02-DOCS', 'wiki', 'harness', 'user-profile.md'), 'utf8');
    const m = txt.match(/technical_level:\s*([a-z-]+)/i);
    if (m) return m[1].toLowerCase();
  } catch { /* no profile here */ }
  try {
    const level = JSON.parse(readFileSync(join(root, '.rsc.json'), 'utf8'))?.onboarding?.plan?.record?.technicalLevel;
    return typeof level === 'string' ? level.toLowerCase() : null;
  } catch { return null; }
}
const technical = technicalLevel() === 'technical';

// Claude sends the same command field for either shell.
let input = {};
try { input = JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch { allow(); }
const tool = input.tool_name || input.toolName;
if (tool !== 'Bash' && tool !== 'PowerShell') allow();
const command = input.tool_input?.command || input.toolInput?.command || '';
if (typeof command !== 'string' || !command) allow();

// Read literal arguments of direct PowerShell commands. A backslash is a path separator in
// this shell. Quoted paths stay together and quoted text is never split at a semicolon.
function powerShellCommands(line) {
  const commands = [];
  let words = [];
  let invoke = false;
  for (const [token] of line.matchAll(/`\r?\n|#[^\r\n]*|'(?:''|[^'])*'|"(?:`[\s\S]|""|[^"`])*"|[;|&\r\n]|(?:`[\s\S]|[^\s;|&'"`])+/g)) {
    if (/^`\r?\n$/.test(token) || token.startsWith('#')) continue;
    if (/^[;|&\r\n]$/.test(token)) {
      if (words.length) commands.push(words);
      words = [];
      invoke = token === '&';
    } else {
      words.push(invoke ? token.replace(/^(['"])(.*)\1$/, '$2') : token);
      invoke = false;
    }
  }
  if (words.length) commands.push(words);
  return commands;
}

function protectedPowerShellPath(raw) {
  const path = raw.replace(/^(['"])(.*)\1$/, '$2').replace(/\//g, '\\');
  const target = win32.normalize(path).replace(/\\(?:\*)?$/, '').toLowerCase();
  if (['.', '..', '*', '.git', '~'].includes(target)) return true;
  if (!raw.startsWith("'") && ['$home', '$env:userprofile'].includes(target)) return true;
  const absolute = win32.isAbsolute(path);
  if (!absolute) return false;
  const same = (value) => target === win32.normalize(value).replace(/\\$/, '').toLowerCase();
  return same(win32.parse(path).root) || same(root) || same(homedir());
}

// Option values such as the include filter or the output variable are not deletion targets.
const PS_REMOVE_VALUE = /^-(?:filter|include|exclude|credential|erroraction|warningaction|informationaction|progressaction|errorvariable|warningvariable|informationvariable|outvariable|pipelinevariable|outbuffer)$/i;
function protectedRemoval(args) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (PS_REMOVE_VALUE.test(arg)) { i++; continue; }
    if (!arg.startsWith('-') && protectedPowerShellPath(arg)) return true;
  }
  return false;
}

// PowerShell binds unambiguous parameter prefixes. Force needs "fo" to
// distinguish it from Filter. WhatIf also has the common alias "wi".
function removalSwitch(args, name, minimum) {
  return args.some(raw => {
    const match = /^-([a-z]+)(?::\$true)?$/i.exec(raw);
    if (!match) return false;
    const key = match[1].toLowerCase();
    return (key.length >= minimum && name.startsWith(key)) || (name === 'whatif' && key === 'wi');
  });
}

function guardRemoval(args, shell) {
  const why = 'recursively deletes files and folders with ' + shell;
  if (!technical) deny(why);
  if (protectedRemoval(args)) ask(why);
}

function checkCmdRemoval(text) {
  // In cmd, double quotes protect spaces and command separators. Only inspect
  // the argument list of an actual rd/rmdir segment, never an echo argument.
  let words = [];
  for (const [token] of (text + '&').matchAll(/"[^"]*"|[&|\r\n]|(?:\^[\s\S]|[^\s"&|^])+/g)) {
    if (!/^[&|\r\n]$/.test(token)) { words.push(token); continue; }
    const [name, ...args] = words;
    if (/^@?(?:rd|rmdir)$/i.test(name) && args.some(a => /^\/s$/i.test(a)) && args.some(a => /^\/q$/i.test(a))) {
      guardRemoval(args.filter(a => !/^\/[sq]$/i.test(a)), 'cmd');
    }
    words = [];
  }
}

function checkPowerShellRemoval(commands, depth = 0) {
  for (const [name, ...args] of commands) {
    if (/^(?:Microsoft\.PowerShell\.Management\\)?(?:Remove-Item|rm|ri|del|erase|rd|rmdir)$/i.test(name)) {
      if (removalSwitch(args, 'recurse', 1) && removalSwitch(args, 'force', 2) && !removalSwitch(args, 'whatif', 2)) {
        guardRemoval(args, 'PowerShell');
      }
      continue;
    }
    if (depth >= 8) continue;
    const inner = SH?.windowsScript?.(name, args);
    if (inner?.dialect === 'cmd') checkCmdRemoval(inner.text);
    if (inner?.dialect === 'powershell') checkPowerShellRemoval(powerShellCommands(inner.text), depth + 1);
  }
}

const SH = await import(new URL('./shell-unwrap.mjs', import.meta.url)).catch(() => null);
const psCommands = tool === 'PowerShell' ? powerShellCommands(command) : null;
if (psCommands) checkPowerShellRemoval(psCommands);

// PowerShell output commands and standalone string literals only display their text. Other
// segments still reach the shared rules, including external database clients and disk tools.
const cmd = psCommands
  ? psCommands.filter(([name]) => !/^(?:['"]|(?:echo|write-(?:output|host|verbose|warning|information|debug|error))$)/i.test(name))
    .map((words) => words.join(' ')).join('; ')
  : command;

// --- the dangerous-command list ---------------------------------------------
// High-signal, low-false-positive. Each rule: what it catches and the plain why.
const noWhere = (verbRe) => verbRe.test(cmd) && !/\bwhere\b/i.test(cmd);

// A flag is a whitespace-separated token that BEGINS with a dash. That sounds obvious, and the
// first version of this rule got it wrong in a way that cost real trust: it tested
// /-[a-z]*r[a-z]*\b/ and /-[a-z]*f[a-z]*\b/ against the ENTIRE command string, so any hyphenated
// path segment carrying an "r" and an "f" read as the flags -r and -f. The segment `-fixture` alone
// satisfies both (f-i-x-t-u-r-e), so `rm skills/zz-case-fixture/SKILL.md` and `rm my-draft.md` were
// DENIED with the reason "rm with -r and -f" — a claim that was false about the command in front of
// it. It also denied commands that merely QUOTED a dangerous one, which is the same mistake the
// gitmoji guard had to fix: blocking the conversation about a command, not the command.
//
// That is worse than a nuisance. The deny message ends by telling the user how to switch this guard
// OFF, so crying wolf on a single-file delete is an active instruction to disable the thing that
// stops a real recursive wipe. Friction has to stay proportional to risk or the protection gets
// turned off (P7), and a denial's stated reason has to be true (P6).
//
// Flags are also scoped to the segment that actually runs rm: `rm notes.md && ls -lrtF` carries an
// r and an F, but they belong to ls.
function rmFlagsIn(segment) {
  return segment.split(/\s+/).filter((t) => /^--?[A-Za-z]/.test(t));
}

// Wrappers that stand in front of the real command without being it. A shell with -c is included
// deliberately: `bash -c "rm -rf /"` DOES run the delete, and dropping it would have been the hole
// this rewrite opened while fixing the over-fire.
const WRAPPERS = /^(sudo|doas|env|command|time|nohup|xargs)$/i;
const SHELLS = /^(bash|sh|zsh|dash|ksh)$/i;

// `rm` has to be the command being EXECUTED, not a word inside someone else's argument. Without
// this, `echo "never run rm -rf /"` was denied — the guard blocking the conversation about a
// command instead of the command, exactly the defect the gitmoji guard had to fix with its own
// RUNS_GIT check. A guard that argues with you about a sentence is a guard you turn off.
function runsRm(segment) { return runs(segment, 'rm'); }

function runs(segment, bin) {
  const tokens = segment.trim().split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < tokens.length) {
    const bare = tokens[i].replace(/^['"]/, '');
    if (WRAPPERS.test(bare)) { i += 1; continue; }
    if (SHELLS.test(bare)) {
      i += 1;
      while (i < tokens.length && /^-/.test(tokens[i])) i += 1; // skip -c and friends
      continue;
    }
    return bare === bin || bare.endsWith(`/${bin}`);
  }
  return false;
}

// The shared unwrapper (E2E defect 15) adds the segments the shell really runs — `eval "rm …"`,
// `exec rm …`, `FOO=1 rm …`, a `cd x && rm …` inside `bash -c` — on top of the plain split, so it
// can only ever see MORE, never fewer. Sibling import under `.rsc/`; without it, as before.
const runSegments = () => {
  const unwrapped = (() => { try { return SH ? SH.expand(cmd) : []; } catch { return []; } })();
  return [...cmd.split(/\|\||&&|[|;&]/), ...unwrapped];
};

// A git rule judges the segment that RUNS git, so `echo 'git reset --hard'` is a sentence, not a reset.
function gitSegment(re) {
  if (psCommands) return psCommands.some(([name, ...args]) =>
    /(?:^|[\\/])git(?:\.exe)?$/i.test(name) && re.test(['git', ...args].join(' ')));
  return runSegments().some((segment) => runs(segment, 'git') && re.test(segment));
}

function isRmRecursiveForce() {
  if (psCommands || !/\brm\b/.test(cmd)) return false;
  for (const segment of runSegments()) {
    if (!runsRm(segment)) continue;
    const flags = rmFlagsIn(segment);
    const hasR = flags.some((f) => /^--recursive$/i.test(f) || /^-[A-Za-z]*r/i.test(f));
    const hasF = flags.some((f) => /^--force$/i.test(f) || /^-[A-Za-z]*f/i.test(f));
    if (hasR && hasF) return true; // -rf / -fr / -Rf / -r -f / --recursive --force
  }
  return false;
}

// `git push`, with global options allowed before the subcommand (`git -C . push`, `git -c k=v push`).
const GIT_PUSH = String.raw`\bgit\s+(?:(?:-[Cc]\s+\S+|--\S+)\s+)*push\b`;

const RULES = [
  { id: 'rm-rf', why: 'deletes whole files/folders irreversibly (rm with -r and -f)', match: isRmRecursiveForce },
  { id: 'find-delete', why: 'mass-deletes matched files (find … -delete / -exec rm)', match: () => /\bfind\b[^|;&]*(-delete\b|-exec\s+rm\b)/i.test(cmd) },
  { id: 'dd-disk', why: 'overwrites a raw disk device and can destroy the whole drive (dd of=/dev/…)', match: () => /\bdd\b[^|;&]*\bof=\/dev\//i.test(cmd) },
  { id: 'mkfs', why: 'formats a filesystem, erasing everything on it (mkfs)', match: () => /\bmkfs(\.\w+)?\b/i.test(cmd) },
  { id: 'curl-pipe-shell', why: 'pipes a downloaded script straight into a shell (curl|bash) — runs untrusted code', match: () => /\b(curl|wget)\b[^|]*\|\s*(sudo\s+)?(sh|bash|zsh)\b/i.test(cmd) },

  // A `+` in front of a refspec forces that ref exactly like the flag (team simulation D7).
  { id: 'git-push-force', why: 'force-pushes and can overwrite shared history for everyone (git push --force, or a +refspec)', match: () => gitSegment(new RegExp(String.raw`${GIT_PUSH}[^|;&]*(--force(?!-with-lease)\b|\s-f\b|\s\+[^\s+])`, 'i')) },
  // The "safer" force: it refuses only when the remote moved since the last fetch, and a fetch that
  // already happened (an IDE, an earlier pull) satisfies it. What it rewrites is still history the
  // team may have pulled, so it is asked / denied like the plain flag (team simulation D7).
  { id: 'git-push-lease', why: 'force-pushes with a lease and still rewrites history the team may have pulled (git push --force-with-lease)', match: () => gitSegment(new RegExp(String.raw`${GIT_PUSH}[^|;&]*--force-with-lease\b`, 'i')) },
  { id: 'git-reset-hard', why: 'throws away uncommitted work, and drops commits when it moves back, with no undo (git reset --hard)', match: () => gitSegment(/\bgit\s+reset\b[^|;&]*--hard\b/i) },
  { id: 'git-clean', why: 'permanently deletes untracked files (git clean -f)', match: () => gitSegment(/\bgit\s+clean\b[^|;&]*-[a-z]*f/i) },
  { id: 'git-discard', why: 'discards every uncommitted change in the tree with no undo (git checkout -- . / git restore .)', match: () => gitSegment(/\bgit\s+(checkout\s+(--\s+)?\.|restore\s+(--(staged|worktree)\s+)*\.)(\s|$|[|;&])/i) },
  { id: 'git-no-verify', why: 'skips the project\'s own git hooks (--no-verify)', match: () => gitSegment(/\bgit\s+(commit|push|merge|rebase|am|cherry-pick)\b.*\s--no-verify\b/i) },
  { id: 'git-branch-D', why: 'force-deletes a branch even if its work was never merged (git branch -D)', match: () => gitSegment(/\bgit\s+branch\b[^|;&]*\s-D\b/) },

  { id: 'sql-drop', why: 'drops an entire database/schema/table (DROP …)', match: () => /\bdrop\s+(database|schema|table)\b/i.test(cmd) },
  { id: 'sql-truncate', why: 'empties an entire table (TRUNCATE)', match: () => /\btruncate\s+(table\s+)?\S/i.test(cmd) },
  { id: 'sql-delete-no-where', why: 'deletes EVERY row — a DELETE with no WHERE clause', match: () => noWhere(/\bdelete\s+from\s+\S/i) },
  { id: 'sql-update-no-where', why: 'rewrites EVERY row — an UPDATE with no WHERE clause', match: () => noWhere(/\bupdate\s+\S+\s+set\b/i) },
  { id: 'mongo-wipe', why: 'drops a collection/database or deletes all documents (drop()/dropDatabase/deleteMany({}))', match: () => /\.drop\(\s*\)|dropdatabase\s*\(|deletemany\(\s*\{\s*\}\s*\)|\.remove\(\s*\{\s*\}\s*\)/i.test(cmd) },
];

// What a technical person is asked about: work or shared history gone with no undo. Everything else
// on the list (a scoped rm -rf, SQL, curl|bash) is ordinary for them and stays silent (P7).
const FOR_EVERYONE = new Set(['git-push-force', 'git-push-lease','git-reset-hard', 'git-clean', 'git-discard', 'git-no-verify', 'git-branch-D', 'dd-disk', 'mkfs', 'rm-rf-root']);

// rm -rf aimed at the project itself, the home or the filesystem root is a wipe for anybody.
function isRmRfRoot() {
  if (!isRmRecursiveForce()) return false;
  return /\brm\b[^|;&]*\s(\/|~\/?|\$HOME\/?|\.\/?|\.\.\/?|\*|\.git\/?)(\s|$|[|;&])/.test(cmd);
}
RULES.push({ id: 'rm-rf-root', why: 'recursively deletes the project, the home folder or the filesystem root', match: isRmRfRoot });

for (const rule of RULES) {
  try {
    if (!rule.match()) continue;
    if (!technical) deny(rule.why);
    if (FOR_EVERYONE.has(rule.id)) ask(rule.why);
  } catch { /* a rule erroring must never block */ }
}

// Ask before an assistant publishes named credential files. Inspect Git's path index and
// commit history only. Remote-tracking refs are the local record of already-published commits.
const credentialPaths = ['**/.env', '**/.env.*', '**/*.pem', '**/*.key', '**/secrets/**']
  .map(path => ':(top,glob,icase)' + path)
  .concat(['example', 'sample', 'template'].map(ext => ':(top,exclude,glob,icase)**/.env.' + ext));

function inspectDeliveryPaths(argv, cwd) {
  const git = args => spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8', windowsHide: true, timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (git(['rev-parse', '--git-dir']).status !== 0) return;
  const [action, ...args] = argv;
  if (action === 'commit') {
    // Let Git select the actual commit paths, including --all and path-limited commits.
    // Only selection flags reach the dry run. Message, editor and hook options stay out of it.
    const selection = [];
    const paths = [];
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === '--') { paths.push(...args.slice(i + 1)); break; }
      if (!arg.startsWith('-')) { paths.push(arg); continue; }
      if (['--all', '--include', '--only'].includes(arg)) selection.push(arg);
      if (/^-[^-]/.test(arg)) {
        const flags = arg.slice(1).split(/[mFCct]/)[0];
        for (const flag of ['a', 'i', 'o']) if (flags.includes(flag)) selection.push('-' + flag);
      }
      if (/^-[^-]*[mFCct]$/.test(arg) || ['--message', '--file', '--reuse-message', '--reedit-message',
        '--template', '--author', '--date', '--fixup', '--squash', '--cleanup', '--trailer'].includes(arg)) i++;
    }
    const preview = git(['-c', 'status.renames=false', 'commit', '--dry-run', '--porcelain', '-z',
      '--untracked-files=no', ...selection, '--', ...paths]);
    if (preview.status !== 0) return;
    for (const item of preview.stdout.split('\0')) {
      if (!/^[AMTC]/.test(item)) continue;
      const path = item.slice(3);
      if (/(?:^|\/)secrets\/|\.(?:pem|key)$/i.test(path) ||
          (/(?:^|\/)\.env(?:$|\.)/i.test(path) && !/\.env\.(?:example|sample|template)$/i.test(path))) {
        ask('would commit a filename commonly used for credentials', 'Review the selected files before committing.');
      }
    }
  } else if (action === 'push') {
    if (args.includes('--delete') || args.includes('-d') || args.includes('--dry-run') || args.includes('-n')) return;
    // Inspect named sources; for a configured/default push conservatively cover local branches
    // and tags, including files that were deleted again later in the unpublished history.
    const [destination, ...explicit] = args.filter(a => !a.startsWith('-'));
    const branch = git(['symbolic-ref', '--quiet', '--short', 'HEAD']).stdout.trim();
    const config = key => git(['config', '--get', key]).stdout.trim();
    const remote = destination || config('branch.' + branch + '.pushRemote') || config('remote.pushDefault') ||
      config('branch.' + branch + '.remote') || 'origin';
    const configured = git(['config', '--get-all', 'remote.' + remote + '.push']).stdout.trim();
    const specs = explicit.length ? explicit : configured.split('\n').filter(Boolean);
    // --follow-tags adds annotated tags reachable from the selected tips; their commits are already included.
    const tips = [];
    if (args.some(a => ['--all', '--branches', '--mirror'].includes(a))) tips.push('--branches');
    if (args.some(a => ['--tags', '--mirror'].includes(a))) tips.push('--tags');
    for (const spec of specs) {
      const src = spec.replace(/^\+/, '').split(':')[0];
      if (!src && spec !== ':') continue;
      if (spec === ':' || src.includes('*')) { tips.push('--branches'); continue; }
      const oid = git(['rev-parse', '--verify', '--end-of-options', src + '^{commit}']);
      if (oid.status === 0) tips.push(oid.stdout.trim());
    }
    if (!tips.length && !specs.length) tips.push(config('push.default') === 'matching' ? '--branches' : 'HEAD');
    if (!tips.length) return;
    const hit = git(['log', '-1', '--format=%H', '-m', '--full-history', '--no-renames', '--diff-filter=ACMT',
      ...tips, '--not', '--remotes', '--', ...credentialPaths]);
    if (hit.status === 0 && hit.stdout.trim()) ask('could publish a credential filename in local commit history', 'Review the outgoing commits before pushing.');
  }
}

function reviewDeliveryPaths() {
  if (technical || !/\bgit(?:\.exe)?\b/i.test(command) || !/\b(?:commit|push)\b/i.test(command)) return;
  const commands = psCommands
    ? psCommands.map(args => args.map(a => a.replace(/^(['"])(.*)\1$/, '$2')))
    : (SH?.expand(command) || []).map(segment => SH.words(segment).map(word => word.text));
  let cwd = input.cwd || root;
  for (const [bin, ...args] of commands) {
    if (['cd', 'set-location'].includes(bin.toLowerCase()) && args.length === 1) {
      cwd = resolve(cwd, args[0]);
      continue;
    }
    if (!/(?:^|[\\/])git(?:\.exe)?$/i.test(bin)) continue;
    let at = cwd;
    let i = 0;
    while (args[i] === '-C' && i + 1 < args.length) {
      at = resolve(at, args[i + 1]);
      i += 2;
    }
    if (['commit', 'push'].includes(args[i])) inspectDeliveryPaths(args.slice(i), at);
  }
}

reviewDeliveryPaths();

allow();
