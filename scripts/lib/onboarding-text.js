// The human half of what `rsc onboard` prints. The machine lines (RSC_ONBOARDING_REQUIRED,
// RSC_ONBOARDING_PLAN, RSC_ONBOARDING_READY) stay byte-for-byte what agents parse; these are the
// sentences a person needs around them. Kept pure so the tests read them without a terminal.
// Source: the E2E run of 2026-12-19 (a newcomer installing rsc into a small TypeScript API).
import { spawnSync } from 'node:child_process';

/** F05 — one sentence before the RSC_ONBOARDING_REQUIRED json, for whoever runs it outside a terminal. */
export const ONBOARDING_REQUIRED_HINT = 'rsc needs a few answers before it writes anything: run `npx @ericrisco/rsc onboard` in a terminal to be asked them, or pass them as the flags listed below (the line below is for scripts and agents).';

/**
 * F09 — the `AGENT:` lines of the plan are instructions for an assistant relaying the plan to a
 * person. A person reading the plan in their own terminal just answered those questions, so they are
 * hidden for a person at a terminal (`humanAtTerminal` in ui.js: a TTY and no agent environment);
 * an agent driving a pseudo-terminal still gets them.
 */
export function planAgentLines(record, { human }) {
  if (human) return [];
  return [
    'AGENT: ask the person «¿Quieres emoji en las respuestas, los commits y los mensajes de rsc? (sí | no; por defecto sí)». If their answer differs from the line above, generate the plan again with --emoji <on|off>.',
    'AGENT: ask the person «¿Dónde guardo lo que aprenda de este proyecto: en el propio proyecto, o en tu servidor RSC Brain?» (local | brain; por defecto, en el proyecto). For brain ask also its address and the name of the brain, never a key. If their answer differs from the line above, generate the plan again with --knowledge brain --brain-url <https://…> --brain <name>.',
    ...(record.softwareScope ? ['AGENT: ask the person «¿Los cambios de código van directos a main, o con ramas y pull request?» (main | branches; branches is for long-lived, complex code). If their answer differs from the line above, generate the plan again with --workflow <answer>.'] : []),
    'AGENT: before accepting, read these values back to the person and check each one is what they answered.',
  ];
}

/** F44 — what the draft constitution is, and that everyday work does not need it. */
export const constitutionPendingLine = (path) => `  Pending: ${path} is a draft — the project's non-negotiable rules (stack, quality bars, conventions) that ASDD checks every spec against. Optional for everyday FTD changes; complete it with the \`constitution\` phase before the first SDD feature.`;

const git = (cwd, args) => spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

/** Paths an onboarding writes, from this package: the plan's managed paths plus the scaffold. */
const SCAFFOLD = ['01-TOOLS/.gitignore', '01-TOOLS/_TEMPLATE/', '02-DOCS/wiki/sdd/constitution.md'];

/**
 * The files this install wrote that git would commit, one by one: changed or new, not ignored
 * (`.rsc/` is local), and owned by the install. N04 (re-test 2026-12-20): naming whole folders
 * (`git add 02-DOCS`) swept a feature document the person had started into the harness commit.
 */
export function harnessCommitFiles(cwd, plan) {
  const owned = [...new Set([...(plan.governedPaths || []), ...SCAFFOLD].map(String))];
  const out = git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (out.status !== 0) return [];
  return porcelainFiles(out.stdout).filter((f) => owned.some((o) => (o.endsWith('/') ? f.startsWith(o) : f === o))).sort();
}

/**
 * The paths in `git status --porcelain=v1 -z`, each once. A rename or copy entry (`R`/`C` in either
 * column) is followed by its old name as a separate field: that field is skipped, never read as a file.
 */
export function porcelainFiles(stdout) {
  const entries = String(stdout || '').split('\0').filter(Boolean);
  const files = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (/[RC]/.test(e.slice(0, 2))) i++; // the old name follows
    files.push(e.slice(3));
  }
  return [...new Set(files)];
}

/**
 * R3-N03: `npx @ericrisco/rsc@<catalogVersion> commit-harness`, pinned like doctor's fix commands to the
 * release this project declares, so the reference install it verifies against is that release's.
 */
export const commitHarnessCommand = (version) => `npx @ericrisco/rsc${/^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(String(version || '')) ? `@${version}` : ''} commit-harness`;

/** The one command that commits exactly these files, quoted for a POSIX shell when needed. */
export function harnessCommitCommand(files, { emoji = true } = {}) {
  const q = (f) => (/^[\w./@+-]+$/.test(f) ? f : `'${f.replaceAll("'", `'"'"'`)}'`);
  return `git add -- ${files.map(q).join(' ')} && git commit -m "${emoji ? '🔧 ' : ''}chore: add the rsc harness"`;
}

/**
 * F10 (and F12) — after RSC_ONBOARDING_READY, three steps a person can follow. The first is the
 * commit: until the harness files are committed, `rsc risk` counts them as part of the first change
 * (tier 2, «harness» and «secrets»), and teammates or new clones get none of it.
 */
export function nextStepLines({ cwd, plan, targetLabels, version = null }) {
  const software = ['software', 'mixed'].includes(plan.record?.projectKind);
  const repo = git(cwd, ['rev-parse', '--show-toplevel']).status === 0;
  // R2-N01: one short command. `rsc commit-harness` decides at run time what goes in (the files
  // byte-for-byte what rsc installed, never a file of the install the person changed since) and
  // `--show-command` prints the full git command for whoever wants it.
  const files = repo ? harnessCommitFiles(cwd, plan) : [];
  const commit = !repo
    ? 'Put this folder under git (`git init`) and commit the harness files, so your first change is reviewed on its own.'
    : files.length
      ? `Commit the harness files on their own, before your first change: ${commitHarnessCommand(version)}`
      : 'Commit the harness files on their own, before your first change (check `git status`).';
  const assistants = targetLabels.length ? targetLabels.join(' or ') : 'your assistant';
  return [
    'Next steps:',
    `  1. ${commit}`,
    `  2. Open ${assistants} in this folder (restart it if it is already open, so it loads the skills).`,
    `  3. Ask for a first small task in your own words, e.g. ${software ? '"add input validation to one endpoint, with a test"' : '"write a first wiki page about this project"'}; rsc keeps its notes in 02-DOCS/.`,
  ];
}

/** N02 — «.claude/skills/ (35) · .rsc/ (31) · .gitignore …»: where the managed paths are, in one line. */
// R2-N02: `.claude/skills/.rsc-state.json` is rsc's bookkeeping, not a skill; counted with the skills
// it made the plan say 36 where `.rsc/skills/` and `rsc doctor` say 35.
const STATE_FILE = /\/\.rsc-[^/]*$/;
export function summarizePaths(paths) {
  const groups = new Map();
  for (const p of paths) {
    const parts = String(p).replace(/\/$/, '').split('/');
    const key = parts.length > 2 ? `${parts.slice(0, 2).join('/')}/` : parts.length === 2 ? `${parts[0]}/` : parts[0];
    const g = groups.get(key) || { n: 0, state: false };
    if (parts.length > 2 && STATE_FILE.test(String(p))) g.state = true; else g.n += 1;
    groups.set(key, g);
  }
  const label = (k, { n, state }) => (state ? `${k} (${n} + state file)` : n > 1 ? `${k} (${n})` : k);
  return [...groups].sort((a, b) => b[1].n - a[1].n || a[0].localeCompare(b[0]))
    .map(([k, g]) => label(k, g)).join(' · ');
}
