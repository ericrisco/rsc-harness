import { readPolicy } from '../targets/risk-policy.mjs';
import { hooksDir, hooksDirIsOurs, classifyWorktrees } from '../targets/worktree-reaper.mjs';
import { existsSync, readFileSync, readdirSync, statSync, realpathSync } from 'node:fs';
import { join, dirname, relative, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { targetPaths, TARGET_IDS } from '../targets/index.js';
import { readState } from './lib/state.js';
import { divergence } from './lib/divergence.js';
import { loadManifest } from './lib/manifest.js';
import { readManifest as readProjectManifest } from './lib/manifest-file.js';
import { listBackups } from './lib/backups.js';
import { SDD_GATE_TEXT } from '../targets/hook-once.mjs';
import { isEnabled, checkSello, readSello, countFindings, readEffectiveConfig, validateRiskConfig } from '../targets/sello.mjs';
import { countGaps, listSkills, listAgents } from './lib/capabilities.js';
import { resolveCommands, commandPath, targetHasCommands } from '../targets/commands.js';
import { inspectMemoryWiring } from '../targets/memory.js';
import { metricsSummary } from '../targets/session-memory-core.mjs';
import { agentPath, targetHasAgents, effectiveAgentModel } from '../targets/agents.js';
import { optOutActions } from '../targets/clone-bootstrap.mjs';
import { projectOptOuts } from '../targets/opt-outs.js';
import { versionReport } from './lib/versions.js';
import { CONSTITUTION_PATH, constitutionIsDraft } from './lib/constitution-draft.js';
import { onboardingReadiness } from './lib/onboarding-apply.js';
import { status as knowledgeStatus } from '../targets/brain-store.mjs';
import { lostLink } from './lib/brain-connect.js';

// Gates the committed manifest says the team disarmed, still armed here. Read through the same
// partition the installer uses, so a machine-only switch somebody's older rsc wrote into the
// manifest (`harness`, `context7`) is not reported as something to converge on.
function optOutsNotApplied(root) {
  let manifest = null;
  try { manifest = readProjectManifest(root); } catch { return []; }
  return projectOptOuts(manifest?.optOuts).filter((n) => !existsSync(join(root, '.rsc', `.no-${n}`)));
}

// The sello's health, surfaced where the user already looks (spec: non-blocking
// findings live in the project and are SUMMARIZED here, never nagged about).
// An INERT gate must never read as an armed one — a config that silently disables
// enforcement is reported here, loudly.
function selloStatus(root) {
  try {
    if (!isEnabled(root)) return { enabled: false };
    const sello = readSello(root);
    const verdict = checkSello(root);
    const out = {
      enabled: true,
      decidedBy: readEffectiveConfig(root)?.scope,
      check: verdict.code,
      status: sello.missing ? 'none' : sello.corrupt ? 'corrupt' : sello.status,
      nonBlockingFindings: countFindings(root),
    };
    if (verdict.warning) out.warning = verdict.warning;
    if (verdict.code === 'no-trunk') out.inert = 'no-trunk';
    if (existsSync(join(root, '.rsc', '.no-ship-guard'))) {
      out.note = 'ship-guard branch-hygiene rules are opted out (.rsc/.no-ship-guard); the sello itself still enforces.';
    }
    try {
      const { lowered } = validateRiskConfig(readEffectiveConfig(root) || {});
      if (lowered.length) out.loweredClasses = lowered;
    } catch (e) { out.configError = e.message; }
    return out;
  } catch { return { enabled: false }; }
}

// A wired hook is a promise to run a file. `settings.json` existing only proves the
// promise was made — and a fresh clone brings that file (committed) without .rsc/
// (ignored), so every session start fails while the report says all-clear. Read the
// commands we wired and check the files they name actually exist.
//
// Hookless targets get an empty list by construction: their always-on surface is a
// markdown block with no script behind it, so there is nothing that can go missing.
// A quoted span counts as a path only if it starts like one and holds no shell operator: a whole
// `sh -c '…'` snippet is not a path, and reading it as one reports a present script missing.
const SCRIPT_RE =
  /"((?:[A-Za-z]:)?[\\/~][^"&;|]*[\\/]\.rsc[\\/][^"\s]+?\.mjs)"|'((?:[A-Za-z]:)?[\\/~][^'&;|]*[\\/]\.rsc[\\/][^'\s]+?\.mjs)'|([^"'\s]*[\\/]\.rsc[\\/][^"'\s]+\.mjs)/g;
export function missingHookScripts({ target, home = homedir(), cwd = process.cwd() } = {}) {
  if (HOOKLESS_TARGETS.has(target)) return [];
  const file = targetPaths(target, home, cwd).hookTarget;
  let settings;
  try { settings = JSON.parse(readFileSync(file, 'utf8')); } catch { return []; }
  const commands = [];
  for (const entries of Object.values(settings?.hooks || {})) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) for (const h of entry?.hooks || []) {
      if (typeof h?.command === 'string') commands.push(h.command);
    }
  }
  const seen = new Set();
  // Commands name the project through ${CLAUDE_PROJECT_DIR}, which only the client
  // expands. Resolve it here or every wired script reads as missing and the report
  // calls a healthy install broken — the mirror image of the bug this check fixes.
  const expand = (c) => c.split('${CLAUDE_PROJECT_DIR}').join(cwd);
  for (const raw of commands) {
    const cmd = expand(raw);
    // Quoted forms first: a project path may hold a space, and stopping at whitespace kept only
    // the tail (`entreno/.rsc/x.mjs`), which then resolved against the cwd and read as missing (#283).
    for (const m of cmd.matchAll(SCRIPT_RE)) {
      const script = m[1] ?? m[2] ?? m[3];
      if (!existsSync(script)) seen.add(script);
    }
  }
  return [...seen];
}

// Is the post-merge trigger actually armed in this clone? Three states, because they need three
// different answers: armed, absent (repair it), or someone else's (leave it — chaining is our job
// at install time, and overwriting a husky hook to fix a convenience would be indefensible).
function worktreeCleanupStatus(root, policy) {
  if (!existsSync(join(root, '.git'))) return { state: 'not-a-repo' };
  if (existsSync(join(root, '.rsc', '.no-worktree-cleanup'))) return { state: 'off-by-choice' };
  // Ask git where hooks live instead of assuming `.git/hooks`. Until 2.0.1 this read the assumed
  // path, so on a repo with its own `core.hooksPath` it found our inert file there and answered
  // `armed` about a hook git would never run — the check confirming the exact failure it exists to
  // catch. `unreachable` is its own state on purpose: `repair` re-runs the same install, so
  // recommending it here would send the reader round the same loop (P6 wants a way out, not a ring).
  const dir = hooksDir(root);
  if (!hooksDirIsOurs(root, dir)) {
    return {
      state: 'unreachable',
      action: `git reads hooks from ${dir}, which belongs to this repo or to another tool (husky, lefthook, a committed dispatcher). rsc will not write there. To arm the cleanup, add \`node "$(git rev-parse --show-toplevel)/.rsc/worktree-reaper.mjs" "$(git rev-parse --show-toplevel)" auto\` to your own post-merge hook.`,
    };
  }
  const hook = join(dir, 'post-merge');
  if (!existsSync(hook)) {
    // The merge hook is one of the code hooks, and the accepted plan can defer those. Recommending
    // `repair` then is a loop with no exit — repair re-runs the same install, which honours the same
    // plan and skips the hook again — and it contradicted `healthy: true` on every fresh small
    // software install (E2E 2026-10-07). Said as what it is, with nothing to do.
    if (policy?.codeHooks === false) {
      return { state: 'not-in-plan', reason: 'the accepted plan defers code hooks, and the post-merge cleanup is one of them; `rsc reassess` revisits that.' };
    }
    return { state: 'absent', action: 'Run `npx @ericrisco/rsc repair` to arm the post-merge cleanup in this clone.' };
  }
  try {
    const armed = readFileSync(hook, 'utf8').includes('rsc-managed worktree cleanup');
    return armed
      ? { state: 'armed' }
      : { state: 'foreign', action: 'A post-merge hook from another tool is in place; `npx @ericrisco/rsc repair` chains ours behind it.' };
  } catch { return { state: 'unreadable' }; }
}

// The two things a team trips over with worktrees (team simulation D9): a `.worktrees/` git does not
// ignore — one `git add -A` away from committing a whole checkout — and landed worktrees still on
// disk, which look exactly like live ones. Reported with the way out, never blocking `healthy`: both
// cost tidiness, not work.
const realOf = (p) => { try { return realpathSync.native(p); } catch { return p; } };
function worktreeHygiene(root) {
  if (!existsSync(join(root, '.git'))) return { state: 'not-a-repo' };
  const probe = spawnSync('git', ['-C', root, 'check-ignore', '-q', '--no-index', '.worktrees/rsc-probe/file'], { encoding: 'utf8' });
  const ignored = probe.status === 0;
  let leftovers = [];
  try {
    leftovers = classifyWorktrees(root)
      .filter((c) => c.verdict === 'safe' || c.verdict === 'ask')
      .map((c) => ({ path: relative(realOf(root), c.path).split(sep).join('/') || c.path, branch: c.branch, verdict: c.verdict }));
  } catch { /* unanswerable is not a finding */ }
  const actions = [];
  if (!ignored) actions.push('`.worktrees/` is not ignored by git here: run `npx @ericrisco/rsc sync` (it adds it to the rsc block of .gitignore) and commit .gitignore so every clone gets it.');
  if (leftovers.length) actions.push(`${leftovers.length} landed worktree(s) are still on disk: \`npx @ericrisco/rsc worktrees\` lists them, \`npx @ericrisco/rsc worktrees reap\` removes the safe ones.`);
  return { ignored, leftovers, ...(actions.length ? { action: actions.join(' ') } : {}) };
}

// Every skill this catalog ships declares `origin: risco` in its own frontmatter — all 272 of them,
// uniformly. So "is this ours?" is answerable from the file itself, and does not need the list in
// `.rsc.json` that nobody ever filled: that list is parallel accounting (P3), it has been empty in
// every project since it was introduced, and `doctor` has been faithfully reporting on the emptiness.
//
// Failing towards "the user's" is deliberate. Reading a catalog skill as the user's leaves a file
// that stops being updated; reading the user's as the catalog's invites something to overwrite it.
// Only one of those loses work.
const CATALOG_ORIGIN = 'risco';

function ownSkillsIn(paths, declared = []) {
  const present = [];
  let dir;
  try { dir = dirname(paths.skillDir('_')); } catch { return { present, missing: [], declared }; }
  let entries = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { /* nothing installed here yet */ }
  for (const entry of entries) {
    // Symlinks included, deliberately. rsc installs a catalog skill AS a symlink into `.rsc/skills/`
    // and a hand-written one is a real directory, so the entry type is itself a provenance signal —
    // and skipping symlinks would have made the frontmatter check below dead code that still looked
    // like it worked. It did: a mutant that removed the check passed every test until this line was
    // fixed. Both signals are read now, and the frontmatter is the one that decides.
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const md = join(dir, entry.name, 'SKILL.md');
    if (!existsSync(md)) continue;
    let origin = null;
    try {
      const head = readFileSync(md, 'utf8').slice(0, 2048);
      origin = (/^origin:\s*(\S+)\s*$/m.exec(head) || [])[1] || null;
    } catch { continue; }
    if (origin !== CATALOG_ORIGIN) present.push(entry.name);
  }
  // Declared-but-absent stays meaningful for anyone who did fill the list by hand, and it is the
  // only half a derivation cannot cover: a file that is gone cannot describe itself.
  const missing = declared.filter((name) => !existsSync(paths.skillDir(name)));
  return { present: present.sort(), missing, declared };
}

// Diagnose the shipped capability-name defect without rejecting custom MCP tools or
// changing a user-owned file. Restrict parsing to the frontmatter's tools field.
function withoutYamlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote === '"' && c === '\\') { i++; continue; }
    if (quote && c === quote) {
      if (quote === "'" && line[i + 1] === "'") { i++; continue; }
      quote = null;
    } else if (!quote && (c === '"' || c === "'")) quote = c;
    else if (!quote && c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i).trim();
  }
  return line.trim();
}

function invalidClaudeAgentTools(root, names) {
  return names.flatMap((id) => {
    const path = agentPath('claude', root, id);
    let text;
    try { text = readFileSync(path, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'); } catch { return []; }
    const fm = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text)?.[1] || '';
    const rawLines = fm.split('\n');
    const index = rawLines.findIndex((line) => /^tools:/.test(line));
    const lines = rawLines.map(withoutYamlComment);
    if (index < 0) return [];
    let value = lines[index].slice('tools:'.length).trim();
    if (!value) {
      for (const line of lines.slice(index + 1)) {
        if (!line) continue;
        if (!line.startsWith('- ')) break;
        value += `${line}\n`;
      }
    } else if (value.startsWith('[') && !value.endsWith(']')) {
      for (const line of lines.slice(index + 1)) {
        if (/^[\w-]+:/.test(line)) break;
        value += `\n${line}`;
        if (line.endsWith(']')) break;
      }
    }
    const values = value.split(/,|\n/)
      .map((s) => s.trim().replace(/^-\s*/, '').replace(/^[\["']+|[\]"']+$/g, '').trim());
    const tools = [...new Set(values.filter((s) => ['read', 'search', 'edit', 'shell'].includes(s)))];
    return tools.length ? [{ id, path, tools,
      action: `Claude requires native tool names. Run \`rsc sync\`; if this agent was edited, review it or use \`rsc agents reset ${id}\` (backs up your version).`,
    }] : [];
  });
}

function piInstructionsWired(file) {
  try {
    const text = readFileSync(file, 'utf8');
    return /^<!-- rsc-suggest:start -->\r?$/m.test(text) && /^<!-- rsc-suggest:end -->\r?$/m.test(text);
  } catch { return false; }
}

export function doctor({ target, home, cwd }) {
  const root = cwd || process.cwd();
  const paths = targetPaths(target, home, cwd);
  const state = readState(paths.stateFile);
  const manifest = loadManifest();
  const backups = listBackups({ cwd: root });
  const memory = inspectMemoryWiring(
    target,
    root,
    state.memory,
    Boolean(Object.keys(state.skills || {}).length || state.agents?.length || state.commands?.length),
  );
  if (state.memory && !['unsupported', 'disabled'].includes(memory.mode)) {
    const hasStore = existsSync(join(root, '.rsc', 'memory', 'sessions'))
      || existsSync(join(root, '02-DOCS', 'raw', 'worklog', '.rsc-memory', 'sessions'));
    try {
      memory.metrics = hasStore
        ? metricsSummary({ cwd: root })
        : { sessions: [], total: { cost: null, toolCalls: null }, knownTotal: { cost: null, toolCalls: null }, unknown: { cost: 0, toolCalls: 0 } };
    } catch { memory.metrics = { sessions: [], total: { cost: null, toolCalls: null }, knownTotal: { cost: null, toolCalls: null }, unknown: { cost: 0, toolCalls: 0 } }; }
  }
  const actualSkills = listSkills({ target, home, cwd: root }).map((entry) => entry.id);
  const actualAgents = listAgents({ target, home, cwd: root }).agents.map((entry) => entry.id);
  const desiredCommands = new Set(resolveCommands({
    target,
    skills: actualSkills,
    agents: actualAgents,
    memoryMode: memory.status === 'ready' ? memory.mode : 'degraded',
  }).map((command) => command.name));
  const missingCommands = [];
  const commandOrphans = [];
  if (targetHasCommands(target)) {
    for (const id of state.commands || []) {
      const path = commandPath(target, root, id);
      if (!path || !existsSync(path)) missingCommands.push({ id, path, action: 'Run `npx @ericrisco/rsc sync` to restore this managed command.' });
      else if (!desiredCommands.has(id)) commandOrphans.push({ id, path, action: 'Restore its backing skill/agent with `rsc add`, or run `rsc sync` to reconcile it.' });
    }
  }
  const missingAgents = (state.agents || []).filter((id) => {
    const path = agentPath(target, root, id);
    return path && !existsSync(path);
  }).map((id) => ({ id, path: agentPath(target, root, id), action: 'Run `npx @ericrisco/rsc sync` to restore this managed agent.' }));
  const missingOptOuts = optOutsNotApplied(root);
  const report = {
    target,
    installed: Object.keys(state.skills),
    missing: [],
    // Wired means it can actually run, not merely that the file declaring it is there.
    hookWired: existsSync(paths.hookTarget) && missingHookScripts({ target, home, cwd }).length === 0
      && (target !== 'pi' || piInstructionsWired(paths.hookTarget)),
    ...(target === 'pi' ? { contextFile: {
      path: paths.hookTarget,
      ...(piInstructionsWired(paths.hookTarget) ? {} : {
        action: 'Run `rsc sync` to restore the managed instructions in the context file Pi currently selects.',
      }),
    } } : {}),
    manifestSkills: manifest.counts.skills,
    backups: {
      exists: existsSync(join(root, '.rsc', 'backups')),
      count: backups.length,
      latest: backups[0]?.id || null,
    },
    contextBudget: contextBudget({ target, home, cwd }),
    // The worktree cleanup's trigger is a git hook, and `.git/hooks/` is not cloned. So a repo can
    // carry a perfectly healthy harness and still never clean up, on every machine but the one that
    // ran the installer. Reported, never nagged about: `repair` is what puts it back (P6).
    worktreeCleanup: worktreeCleanupStatus(root, state.policy),
    worktreeHygiene: worktreeHygiene(root),
    ownSkills: ownSkillsIn(paths, readProjectManifest(root)?.ownSkills || []),
    sello: selloStatus(root),
    asddGate: existsSync(join(root, '.rsc', '.no-asdd-gate')) ? { state: 'off-by-choice' } : existsSync(join(root, '.rsc', 'asdd-gate.mjs')) ? (() => { const p = readPolicy(root); return { state: p.error ? 'invalid-policy' : p.trunk ? 'ready' : 'no-trunk', trunk: p.trunk, policySource: p.source, ...(p.error || !p.trunk ? { action: p.error || 'Set origin/HEAD or configure a trunk before relying on ASDD branch checks.' } : {}) }; })() : { state: 'not-installed' },
    // An inert gate must never read as an armed one (the same rule the sello follows):
    // the gitmoji guard has a per-project kill switch, so say which state it is in.
    gitmojiGuard: state.policy?.gitmojiGuard === false
      ? 'deferred'
      : existsSync(join(root, '.rsc', '.no-gitmoji')) ? 'opted-out' : 'armed',
    // `rsc emoji on|off`: whether rsc may use emoji at all in this project.
    emoji: existsSync(join(root, '.rsc', '.no-emoji')) ? 'off' : 'on',
    // The reverse of the same honesty, one level up: a gate the TEAM disarmed in the committed
    // manifest and that is still armed on this machine. Nothing is applied from here — a pull
    // never rewrites somebody's machine — so the only thing owed is saying it out loud, and
    // saying it every run, because a notice offered once per session is a notice missed.
    optOutsNotApplied: missingOptOuts,
    ...(missingOptOuts.length && existsSync(join(root, '.rsc')) ? { optOutActions: optOutActions(missingOptOuts) } : {}),
    // First thing to read on any bug report: a project behind its CLI runs old hooks, and "it is
    // already fixed" only helps once the fix is in `.rsc/`.
    versions: versionReport(root),
    // Counted, never interpreted — by spec, the gap log's reader is the user.
    automationGaps: countGaps(root),
    memory,
    missingAgents,
    invalidAgentTools: target === 'claude' ? invalidClaudeAgentTools(root, state.agents || []) : [],
    agentCollisions: state.agentCollisions || [],
    // #298 — generated agents the user edited and sync kept as they are. Not unhealthy: theirs on
    // purpose. Named with the way back, so a stale edit is one command from rsc's version.
    agentsEditedByYou: (state.agentsKept || []).map((k) => ({ ...k, action: `\`npx @ericrisco/rsc agents reset ${k.name}\` takes rsc's version (yours is backed up first).` })),
    // Which model the agents carry: the session's (inherit) or a project pin (`rsc agent-model`).
    agentModel: targetHasAgents(target) ? (effectiveAgentModel(target, root) || 'inherit') : null,
    missingCommands,
    commandOrphans,
    commandCollisions: state.commandCollisions || [],
    // #289 — OpenCode 2.x only loads a plugin from a default export with an id and setup(ctx); the
    // V1-only files older versions wrote fail to load and nothing on rsc's side noticed. A plugin
    // without the V2 entry point is a problem, and `sync` rewrites it.
    opencodePluginsOutdated: target === 'opencode' ? opencodePluginsOutdated(root) : [],
  };
  // #277 — the three "missing" lists share one shape, { id, path, action }, so whoever builds on top
  // of doctor reads them the same way; and `healthy` is what the exit code says.
  for (const [id, e] of Object.entries(state.skills)) {
    for (const f of e.files) if (!existsSync(f)) report.missing.push({ id, path: f, action: 'Run `npx @ericrisco/rsc sync` to restore this managed skill.' });
  }
  // Pending is not unhealthy: work the harness expects the user to finish, named with what does it.
  // The draft constitution `rsc onboard` writes is the first entry; it never touches `healthy`.
  report.pending = constitutionIsDraft(root)
    ? [{ id: 'constitution-draft', path: CONSTITUTION_PATH, action: 'Complete it with the `constitution` phase before the first SDD feature; ratifying removes `status: draft`.' }]
    : [];
  // #298 — onboarding readiness is a SEPARATE question from health: is the accepted plan's floor
  // on disk (the same check that prints RSC_ONBOARDING_READY), and is anything still a draft. It is
  // reported, never folded into `healthy`: `healthy` and the exit code keep meaning "the installed
  // harness works", which is what CI and editor extensions built on #277 read. Wrapped because a
  // report must never fail for asking an extra question.
  try { report.onboarding = onboardingReadiness(root); } catch (error) {
    report.onboarding = { status: 'incomplete', missing: ['<onboarding readiness could not be read>'], pending: [], action: String(error?.message || error).slice(0, 200) };
  }
  // Where the wiki lives. Reported, never folded into `healthy`: a server that is down is not a broken harness.
  const wiki = knowledgeStatus(root);
  const lost = wiki.store === 'local' ? lostLink(root) : null;
  report.knowledge = lost
    ? { store: 'lost', ...lost, action: 'The wiki lives in RSC Brain but .rsc.json no longer says so. Run `rsc brain connect`.' }
    : wiki.store === 'local' ? { store: 'local' }
      : { ...wiki, pending: wiki.pending.length, action: !wiki.connected ? 'Run `rsc brain connect` to bring the documents here.' : wiki.conflicts.length ? 'Run `rsc brain status` and settle the conflicts.' : null };
  report.healthy = report.hookWired && !report.missing.length && !missingAgents.length && !missingCommands.length
    && !report.opencodePluginsOutdated.length && !report.invalidAgentTools.length;
  return report;
}

// The command inside an `action` sentence, so a cause line can end in exactly what to run.
const commandIn = (action) => {
  const m = /`((?:npx @ericrisco\/rsc(?:@[\w.-]+)?|rsc) [^`]+)`/.exec(String(action || ''));
  if (!m) return null;
  return m[1].startsWith('rsc ') ? `npx @ericrisco/${m[1]}` : m[1];
};

/**
 * Why `healthy` is false, one line per cause, each with the command that fixes it. The same checks
 * as `healthy` itself, so a cause can never be missing from this list or present without the flag.
 * E2E 2026-12-19 (F16/F31): doctor said «unhealthy» and then printed ~120 lines of JSON; a person
 * who had deleted one skill could not find «ftd is missing → run this» in it.
 */
export function doctorCauses(report, { catalogVersion } = {}) {
  const causes = [];
  // N06 (re-test 2026-12-20): an unversioned `npx @ericrisco/rsc sync` runs whatever npm has today,
  // which is drift for a project pinned to another release. Pinned to the project's catalogVersion,
  // as the suggest skill already says; an explicit `@latest` (a fix that needs a newer rsc) stays.
  const pin = /^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(String(catalogVersion || '')) ? `@${catalogVersion}` : '';
  const push = (c) => causes.push({ ...c, fix: c.fix.replace(/^npx @ericrisco\/rsc /, `npx @ericrisco/rsc${pin} `) });
  if (!report.hookWired) {
    push({ summary: 'the hooks are not wired, or a hook script they name is missing', fix: 'npx @ericrisco/rsc repair' });
  }
  const bySkill = new Map();
  for (const m of report.missing || []) bySkill.set(m.id, m);
  for (const [id, m] of bySkill) push({ summary: `skill ${id} is missing`, fix: commandIn(m.action) || 'npx @ericrisco/rsc sync' });
  for (const m of report.missingAgents || []) push({ summary: `agent ${m.id} is missing`, fix: commandIn(m.action) || 'npx @ericrisco/rsc sync' });
  for (const m of report.missingCommands || []) push({ summary: `command ${m.id} is missing`, fix: commandIn(m.action) || 'npx @ericrisco/rsc sync' });
  for (const m of report.opencodePluginsOutdated || []) push({ summary: `OpenCode cannot load ${m.path}`, fix: commandIn(m.action) || 'npx @ericrisco/rsc sync' });
  for (const m of report.invalidAgentTools || []) push({ summary: `agent ${m.id || m.name || m.path} lists tools Claude Code does not know`, fix: commandIn(m.action) || 'npx @ericrisco/rsc sync' });
  return causes;
}

/** Things worth doing that never make the harness unhealthy, each with its command when it has one. */
export function doctorNotes(report) {
  const notes = [];
  for (const key of ['worktreeCleanup', 'worktreeHygiene', 'asddGate']) {
    if (report[key]?.action) notes.push(report[key].action);
  }
  // `optOutActions` holds either an rsc command or «Create <file>»: each said as what it is.
  for (const [name, action] of Object.entries(report.optOutActions || {})) {
    const file = /^Create (\S+)$/.exec(action)?.[1];
    const how = file ? `create the file \`${file}\`` : /^rsc /.test(action) ? `run \`npx @ericrisco/${action}\`` : action;
    notes.push(`The team turned off ${name} in .rsc.json and it is still on here: ${how}.`);
  }
  for (const k of report.agentsEditedByYou || []) notes.push(`Agent ${k.name} keeps your edits: ${k.action}`);
  for (const o of report.commandOrphans || []) notes.push(`Command ${o.id} has nothing behind it: ${o.action}`);
  return notes;
}

/** rsc's OpenCode plugins that OpenCode 2.x cannot load (no default export with id + setup). */
export function opencodePluginsOutdated(root) {
  const dir = join(root, '.opencode', 'plugins');
  const out = [];
  for (const name of ['rsc-update.js', 'rsc-knowledge.js', 'rsc-memory.js']) {
    const path = join(dir, name);
    if (!existsSync(path)) continue;
    let body = '';
    try { body = readFileSync(path, 'utf8'); } catch { continue; }
    if (!/:managed/.test(body)) continue; // hand-written: not ours to judge
    if (!/export default\s*\{/.test(body) || !/\bsetup\s*\(/.test(body)) {
      out.push({ path, action: 'OpenCode 2.x cannot load this plugin (V1 API only). Run `npx @ericrisco/rsc@latest sync` to rewrite it.' });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------
// Context budget — what the harness costs in tokens before the user has typed anything.
//
// Until this existed, the only way to learn that a harness was injecting the same 11KB block
// twice per session was to read the hook wiring by hand. `audit` judges bloat by NUMBER of
// installed skills, which is orthogonal: five heavy skills cost more than twenty light ones.
// This measures weight, names the biggest contributors, and never writes anything.
// ---------------------------------------------------------------------------------------

// Targets whose "always-on" surface is a markdown file the assistant reads on its own terms
// (the AGENTS.md family, cursor rules). There is no per-session or per-turn injection to
// measure, and reporting 0 would read as "this costs you nothing" — a different, wrong claim.
const HOOKLESS_TARGETS = new Set(TARGET_IDS.filter((t) => t !== 'claude'));

const bytesOf = (p) => { try { return statSync(p).size; } catch { return 0; } };

// The always-on body a wired scope injects: the hook command embeds the exact SKILL.md path,
// so read it from there rather than guessing the layout.
// The body the SessionStart hook prints is the `.md` file its command names — today the short
// `.rsc/suggest-always-on.md`, not the whole `suggest` SKILL.md. Reading only `…SKILL.md` out of the
// command meant the current wiring never matched and the fallback counted the full skill: doctor said
// 7.1 KB for a hook that injects 0.3 KB of body (E2E 2026-10-07). The command names the project
// through ${CLAUDE_PROJECT_DIR}, so that is resolved against the scope before measuring.
function alwaysOnBytesFor(scopeRoot, settingsRaw) {
  const raw = (settingsRaw || '').replace(/\\\\/g, '/');
  const candidates = [...raw.matchAll(/\\?"([^"\\]*suggest[^"\\]*\.md)\\?"/g)].map((m) => m[1]
    .replace(/\$\{CLAUDE_PROJECT_DIR\}|\$CLAUDE_PROJECT_DIR/g, scopeRoot)
    .replace(/^~(?=\/)/, homedir()));
  for (const file of candidates) if (bytesOf(file)) return bytesOf(file);
  return bytesOf(join(scopeRoot, '.rsc', 'skills', 'suggest', 'SKILL.md'));
}

// Every hook rsc wires, as a table rather than a chain of `if`s: adding one is a row, and
// tests/doctor-hook-counts.test.js iterates it, so a hook added without a row fails the suite instead
// of shipping uncounted. `needle` is the SCRIPT PATH, never the bare `.rsc` — a user's own hook that
// merely mentions the directory must not be counted as ours.
//
// `injects` marks the two hooks that put text into the conversation. It matters because a duplicated
// guard costs processes, not bytes, and conflating the two is how this report lied in the first place.
export const RSC_HOOKS = [
  { id: 'session-start', label: 'session-start', needle: '.rsc/session-start.', injects: 'sessionStart' },
  { id: 'userprompt-gate', label: 'userprompt-gate', needle: '.rsc/userprompt-gate.', injects: 'perTurn' },
  { id: 'worklog-checkpoint', label: 'worklog-checkpoint', needle: '.rsc/worklog-checkpoint.', injects: null },
  { id: 'ship-guard', label: 'ship-guard', needle: '.rsc/ship-guard.', injects: null },
  { id: 'danger-guard', label: 'danger-guard', needle: '.rsc/danger-guard.', injects: null },
  { id: 'gitmoji-guard', label: 'gitmoji-guard', needle: '.rsc/gitmoji-guard.', injects: null },
  { id: 'copy-guard', label: 'copy-guard', needle: '.rsc/copy-guard.', injects: null },
  // The bash-era form, still retired by unwireHook. If uninstall knows how to remove it, the report
  // has to know how to count it.
  { id: 'legacy-cat-form', label: 'legacy suggest hook', needle: 'skills/rsc/suggest', injects: 'sessionStart' },
];

// Separators come from whatever platform installed: JSON escapes a Windows backslash as a pair, so
// the haystack is normalized before comparing. Same lesson as targets/claude.js, same one-liner.
const entryWiring = (entry) => JSON.stringify(entry).replace(/\\\\/g, '/');

/**
 * How many times each rsc hook is wired, per event.
 * @returns {{perEvent: Object<string, Object<string, number>>, indeterminate: string[]}}
 */
export function countHookEntries(settings) {
  const perEvent = {};
  const indeterminate = [];
  const hooks = settings && typeof settings === 'object' ? settings.hooks : null;
  if (!hooks || typeof hooks !== 'object') return { perEvent, indeterminate };

  for (const [event, entries] of Object.entries(hooks)) {
    // A hand-edited file can put anything here. An event we cannot read is REPORTED, never counted as
    // zero — a silent zero is exactly the "all clear" this whole delivery exists to stop.
    if (!Array.isArray(entries)) { indeterminate.push(event); continue; }
    for (const entry of entries) {
      const wiring = entryWiring(entry);
      for (const hook of RSC_HOOKS) {
        if (!wiring.includes(hook.needle)) continue;
        perEvent[event] ||= {};
        perEvent[event][hook.id] = (perEvent[event][hook.id] || 0) + 1;
      }
    }
  }
  return { perEvent, indeterminate };
}

// The most copies any one hook has, per injection channel — that is the multiplier that channel pays.
function maxCopies(perEvent, channel) {
  let most = 1;
  for (const byHook of Object.values(perEvent)) {
    for (const [id, n] of Object.entries(byHook)) {
      const hook = RSC_HOOKS.find((h) => h.id === id);
      if (hook && hook.injects === channel && n > most) most = n;
    }
  }
  return most;
}

function readScope(scopeRoot, label) {
  const settingsPath = join(scopeRoot, '.claude', 'settings.json');
  if (!existsSync(settingsPath)) {
    return { label, root: scopeRoot, wired: false, status: 'ok', alwaysOnBytes: 0, perTurnBytes: 0, version: null };
  }
  let raw;
  let settings;
  try {
    raw = readFileSync(settingsPath, 'utf8');
    settings = JSON.parse(raw); // a scope we cannot parse is reported, not guessed at
  } catch {
    return { label, root: scopeRoot, wired: true, status: 'unknown', alwaysOnBytes: 0, perTurnBytes: 0, version: null };
  }
  const wired = raw.includes('.rsc/') || raw.includes('.rsc\\\\');
  let version = null;
  try { version = readFileSync(join(scopeRoot, '.rsc', '.version'), 'utf8').trim() || null; } catch { /* unknown */ }

  const { perEvent, indeterminate } = countHookEntries(settings);
  // The context regime is a STATIC fact, not a caveat: the repeated body is suppressed because the
  // hook calls the single-shot guard, and that guard is a file on disk. Present → the body lands once
  // however many entries fire. Absent (an install older than the guard) → every entry injects.
  //
  // Measured during clarify: four entries sharing a session_id cost ~1.27× context, not 4×. A figure
  // that multiplied unconditionally would be the same lie that started this spec, aimed the other way.
  const dedupeGuard = existsSync(join(scopeRoot, '.rsc', 'hook-once.mjs'));
  const bodyCopies = dedupeGuard ? 1 : maxCopies(perEvent, 'sessionStart');
  const gateCopies = dedupeGuard ? 1 : maxCopies(perEvent, 'perTurn');

  return {
    label,
    root: scopeRoot,
    wired,
    status: 'ok',
    version,
    hookCounts: perEvent,
    hookCountsUnknown: indeterminate.length ? indeterminate : null,
    dedupeGuard,
    alwaysOnBytes: wired ? alwaysOnBytesFor(scopeRoot, raw) * bodyCopies : 0,
    perTurnBytes: wired && raw.includes('userprompt-gate') ? Buffer.byteLength(SDD_GATE_TEXT) * gateCopies : 0,
  };
}

// One finding per scope that has any hook wired more than once. Both costs are named, because they
// are different quantities: processes are 4× unconditionally, bytes only when the guard is missing.
function duplicateEntryFindings(scopes) {
  const out = [];
  for (const scope of scopes) {
    if (scope.status !== 'ok' || !scope.hookCounts) continue;
    const repeated = [];
    for (const [event, byHook] of Object.entries(scope.hookCounts)) {
      for (const [id, n] of Object.entries(byHook)) {
        if (n > 1) repeated.push({ event, id, n, label: RSC_HOOKS.find((h) => h.id === id)?.label || id });
      }
    }
    if (!repeated.length) continue;
    const worst = Math.max(...repeated.map((r) => r.n));
    const list = repeated.map((r) => `${r.event}/${r.label} ×${r.n}`).join(', ');
    const contextNote = scope.dedupeGuard
      ? 'Context cost stays near 1× — the single-shot guard suppresses the repeated always-on body '
        + '(the residue is the banners printed outside it).'
      : `Context cost is the full ${worst}× — this scope has no single-shot guard materialized, so every `
        + 'entry injects the always-on body again.';
    out.push({
      id: 'duplicate-hook-entries',
      severity: 'high',
      summary: `The ${scope.label} scope wires the same hook more than once: ${list}. `
        + `Execution cost is ${worst}× processes per event — every session start, every turn, and every `
        + `Bash command spawns that many. ${contextNote}`,
      action: 'Re-run an install or sync with a current rsc (`npx @ericrisco/rsc@latest`); one pass '
        + 'collapses the extra copies. No need to hand-edit settings.json.',
    });
  }
  return out;
}

// Frontmatter `description` of an installed skill — the part of a skill that is ALWAYS in
// context, whether or not the skill is ever invoked. Cheap to parse, and the figure that
// matters most as the catalog grows.
function descriptionBytes(skillDir) {
  try {
    const text = readFileSync(join(skillDir, 'SKILL.md'), 'utf8');
    const fm = /^---\n([\s\S]*?)\n---/.exec(text);
    if (!fm) return 0;
    const d = /description:\s*([\s\S]*?)(?=\n[a-z_]+:|$)/.exec(fm[1]);
    return d ? Buffer.byteLength(d[1].trim()) : 0;
  } catch { return 0; }
}

export function contextBudget({ target, home = homedir(), cwd = process.cwd() } = {}) {
  const paths = targetPaths(target, home, cwd);
  const state = readState(paths.stateFile);
  const installed = Object.keys(state.skills || {});
  const hookless = HOOKLESS_TARGETS.has(target);

  // Both scopes rsc can be wired in. They are independent installs: this is exactly the pair
  // that silently doubles every injected block.
  const scopes = hookless ? [] : [
    readScope(cwd, 'project'),
    ...(join(home) === join(cwd) ? [] : [readScope(home, 'user')]),
  ];
  const wired = scopes.filter((s) => s.wired);

  const perSkill = installed.map((id) => {
    const base = state.skills[id]?.base || paths.skillDir(id);
    return { id, bytes: bytesOf(join(base, 'SKILL.md')), descriptionBytes: descriptionBytes(base) };
  });
  const descriptionsBytes = perSkill.reduce((s, k) => s + k.descriptionBytes, 0);

  const findings = [];
  if (wired.length > 1) {
    const doubled = wired.reduce((s, k) => s + k.alwaysOnBytes + k.perTurnBytes, 0)
      - (wired[0].alwaysOnBytes + wired[0].perTurnBytes);
    findings.push({
      id: 'duplicate-wiring',
      severity: 'high',
      summary: `rsc is wired in ${wired.length} scopes (${wired.map((s) => s.label).join(' + ')}), so every `
        + `injected block lands ${wired.length} times — about ${doubled} wasted bytes per session.`,
      action: 'Keep ONE scope. Remove the other with `npx @ericrisco/rsc uninstall --all` run from that '
        + 'root, or update both to a version that de-duplicates at runtime.',
    });
  }
  const orphanScripts = missingHookScripts({ target, home, cwd });
  if (orphanScripts.length) {
    // ONE finding, not one per file: a clone is missing all eight at once, and a list of
    // eight paths buries the single thing the reader has to do (principle 5).
    findings.push({
      id: 'hook-scripts-missing',
      severity: 'high',
      summary: `${orphanScripts.length} hook script(s) named by the wiring are not on disk, so those hooks `
        + 'fail every time they fire. This is what a fresh clone looks like: the settings travelled, the '
        + 'scripts did not.',
      action: 'Rebuild them with `npx @ericrisco/rsc repair` from this project root.',
    });
  }
  const drift = divergence({ cwd, target, home });
  // A separate finding, not a fourth clause of the one below: that one says this checkout
  // is behind its own team, and the fix is to align with the declaration. This one says the
  // declaration itself is behind the catalog, so aligning with it changes nothing. Folded
  // together, the report would name the right skill and the wrong reason.
  if (drift.floorMissing?.length) {
    findings.push({
      id: 'floor-missing',
      severity: 'high',
      summary: `.rsc.json predates a skill the catalog now requires: ${drift.floorMissing.join(', ')}. The always-on body routes work to it, so that route currently answers nowhere.`,
      action: 'Run `npx @ericrisco/rsc sync` — it adds what the catalog requires and touches nothing else.',
    });
  }
  if (drift.missing.length || drift.extra.length || drift.ownMissing.length) {
    // The day-two case: a teammate changed the harness and this checkout has not caught
    // up. Reported always, even after someone declines to align — the divergence does not
    // stop being true because they said no.
    const parts = [];
    if (drift.missing.length) parts.push(`missing ${drift.missing.join(', ')}`);
    if (drift.ownMissing.length) parts.push(`${drift.ownMissing.join(', ')} declared by the team but not in this repo`);
    if (drift.extra.length) parts.push(`${drift.extra.join(', ')} installed but no longer declared`);
    findings.push({
      id: 'manifest-divergence',
      severity: 'medium',
      summary: `This checkout does not match what .rsc.json declares: ${parts.join('; ')}.`,
      action: drift.ownMissing.length && !drift.missing.length && !drift.extra.length
        ? 'Those come from the repo, not from rsc — pull, or ask whoever wrote them.'
        : 'Align with `npx @ericrisco/rsc sync`. Nothing is written until you run it.',
    });
  }
  findings.push(...duplicateEntryFindings(scopes));
  for (const s of scopes) {
    if (s.hookCountsUnknown) {
      findings.push({
        id: 'indeterminate-hook-event',
        severity: 'low',
        summary: `In the ${s.label} scope, ${s.hookCountsUnknown.join(', ')} is not a list of hook entries, `
          + 'so its copies cannot be counted. A count this report cannot make is said out loud, never '
          + 'reported as zero.',
        action: 'Fix that entry in settings.json (or remove it), then re-run `rsc doctor`.',
      });
    }
    if (s.status === 'unknown') {
      findings.push({
        id: 'unreadable-scope',
        severity: 'low',
        summary: `The ${s.label} scope at ${s.root} has a settings.json that cannot be parsed, so its weight is unknown.`,
        action: 'Fix or remove that settings.json, then re-run `rsc doctor`.',
      });
    }
  }

  const byBytes = (a, b) => b.bytes - a.bytes;
  return {
    scopes,
    notApplicable: hookless ? ['sessionStart', 'perTurn'] : [],
    sessionStartBytes: wired.reduce((s, k) => s + k.alwaysOnBytes, 0),
    perTurnBytes: wired.reduce((s, k) => s + k.perTurnBytes, 0),
    descriptionsBytes,
    installedSkills: installed.length,
    // R3-N02: what the state file lists is what is expected; what has a SKILL.md on disk is what is
    // installed. «35 installed» with one deleted read as healthy.
    // The assistant-facing copies (`files`, e.g. .claude/skills/<id>) count, not the shared base.
    presentSkills: installed.filter((id) => {
      const files = state.skills[id]?.files?.length ? state.skills[id].files : [paths.skillDir(id)];
      return files.every((f) => existsSync(join(f, 'SKILL.md')));
    }).length,
    topContributors: {
      bodies: [...perSkill].sort(byBytes).slice(0, 5).map(({ id, bytes }) => ({ id, bytes })),
      descriptions: [...perSkill]
        .sort((a, b) => b.descriptionBytes - a.descriptionBytes)
        .slice(0, 5)
        .map(({ id, descriptionBytes: bytes }) => ({ id, bytes })),
    },
    findings,
    note: hookless
      ? 'This target has no hook injection; only skill weight applies.'
      : 'sessionStart counts the always-on body per wired scope; conditional banners are excluded.',
  };
}
