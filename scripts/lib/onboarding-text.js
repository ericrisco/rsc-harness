// The human half of what `rsc onboard` prints. The machine lines (RSC_ONBOARDING_REQUIRED,
// RSC_ONBOARDING_PLAN, RSC_ONBOARDING_READY) stay byte-for-byte what agents parse; these are the
// sentences a person needs around them. Kept pure so the tests read them without a terminal.
// Source: the E2E run of 2026-12-19 (a newcomer installing rsc into a small TypeScript API).
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** F05 — one sentence before the RSC_ONBOARDING_REQUIRED json, for whoever runs it outside a terminal. */
export const ONBOARDING_REQUIRED_HINT = 'rsc needs a few answers before it writes anything: run `npx @ericrisco/rsc onboard` in a terminal to be asked them, or pass them as the flags listed below (the line below is for scripts and agents).';

/**
 * F09 — the `AGENT:` lines of the plan are instructions for an assistant relaying the plan to a
 * person. A person reading the plan in their own terminal just answered those questions, so they are
 * shown only when nobody is at the terminal.
 */
export function planAgentLines(record, { interactive }) {
  if (interactive) return [];
  return [
    'AGENT: ask the person «¿Quieres emoji en las respuestas, los commits y los mensajes de rsc? (sí | no; por defecto sí)». If their answer differs from the line above, generate the plan again with --emoji <on|off>.',
    ...(record.softwareScope ? ['AGENT: ask the person «¿Los cambios de código van directos a main, o con ramas y pull request?» (main | branches; branches is for long-lived, complex code). If their answer differs from the line above, generate the plan again with --workflow <answer>.'] : []),
    'AGENT: before accepting, read these values back to the person and check each one is what they answered.',
  ];
}

/** F44 — what the draft constitution is, and that everyday work does not need it. */
export const constitutionPendingLine = (path) => `  Pending: ${path} is a draft — the project's non-negotiable rules (stack, quality bars, conventions) that ASDD checks every spec against. Optional for everyday FTD changes; complete it with the \`constitution\` phase before the first SDD feature.`;

const git = (cwd, args) => spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

/**
 * The top-level files and folders this install wrote that git would commit: the plan's managed paths
 * and the scaffold, minus what the project ignores (`.rsc/` is local). `git add` of an ignored path
 * fails the whole command, so the command printed must only name paths that can be added.
 */
export function harnessCommitPaths(cwd, plan) {
  const tops = new Set();
  for (const path of [...(plan.governedPaths || []), ...(plan.floorPaths || [])]) {
    const top = String(path).split('/')[0];
    if (top && !top.startsWith('..')) tops.add(top);
  }
  if (existsSync(join(cwd, '01-TOOLS'))) tops.add('01-TOOLS');
  if (existsSync(join(cwd, '02-DOCS'))) tops.add('02-DOCS');
  const present = [...tops].filter((top) => existsSync(join(cwd, top))).sort();
  if (!present.length) return [];
  const ignored = new Set(String(git(cwd, ['check-ignore', '--', ...present]).stdout || '')
    .split('\n').map((line) => line.trim().replace(/\/$/, '')).filter(Boolean));
  return present.filter((top) => !ignored.has(top));
}

/**
 * F10 (and F12) — after RSC_ONBOARDING_READY, three steps a person can follow. The first is the
 * commit: until the harness files are committed, `rsc risk` counts them as part of the first change
 * (tier 2, «harness» and «secrets»), and teammates or new clones get none of it.
 */
export function nextStepLines({ cwd, plan, targetLabels, emoji = true }) {
  const software = ['software', 'mixed'].includes(plan.record?.projectKind);
  const repo = git(cwd, ['rev-parse', '--show-toplevel']).status === 0;
  const paths = repo ? harnessCommitPaths(cwd, plan) : [];
  const message = `${emoji ? '🔧 ' : ''}chore: add the rsc harness`;
  const commit = !repo
    ? 'Put this folder under git (`git init`) and commit the harness files, so your first change is reviewed on its own.'
    : paths.length
      ? `Commit the harness files on their own, before your first change: git add ${paths.join(' ')} && git commit -m "${message}"`
      : 'Commit the harness files on their own, before your first change (check `git status`).';
  const assistants = targetLabels.length ? targetLabels.join(' or ') : 'your assistant';
  return [
    'Next steps:',
    `  1. ${commit}`,
    `  2. Open ${assistants} in this folder (restart it if it is already open, so it loads the skills).`,
    `  3. Ask for a first small task in your own words, e.g. ${software ? '"add a health-check endpoint with a test"' : '"write a first wiki page about this project"'}; rsc keeps its notes in 02-DOCS/.`,
  ];
}
