// Which uncommitted files are exactly what `rsc onboard` writes, decided by the package, never by the
// project. E2E 2026-12-19 (F12): the first `rsc risk` after onboarding was tier 2 only because the
// harness rsc had just written was not committed yet. Telling those files apart from the person's
// change must not open a door, so nothing here is taken from the editable `.rsc.json` except the
// person's onboarding ANSWERS (which only choose among behaviours the package defines):
//
//   - the plan is rebuilt from those answers by this package's own planner;
//   - that plan is installed into a throwaway directory by this package's own installer;
//   - a project file counts as install only if it is byte-for-byte that reference file.
//
// A weakened `.claude/settings.json`, an edited `.env.example`, a path the reference does not write:
// none of them match, so they stay the person's change with their full tier. Fails closed: any error
// means "no file is install".
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const git = (root, args) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true });

/** True while `.rsc.json` exists here and is not in HEAD: a harness installed and not committed yet. */
export function harnessUncommitted(root) {
  if (!existsSync(join(root, '.rsc.json'))) return false;
  return git(root, ['cat-file', '-e', 'HEAD:.rsc.json']).status !== 0;
}

const sameFile = (a, b) => {
  try {
    if (!lstatSync(a).isFile() || !lstatSync(b).isFile()) return false;
    return readFileSync(a).equals(readFileSync(b));
  } catch { return false; }
};

/**
 * Files rsc writes that can never match a reference byte for byte — the decision record, rsc's line
 * in the project's .gitignore, the harness documents (profile, installation plan) — and may still go
 * in the harness commit, but only while no risk class puts them at tier 2 (`commitSet`).
 */
const UNVERIFIABLE = (p) => p === '.rsc.json' || p === '.gitignore' || /^02-DOCS\/wiki\/harness\/[^/]+$/.test(p);

/** Build this package's own install for the recorded answers in a throwaway dir; `use(dir, plan)`. */
async function withReference(root, use) {
  let dir = null;
  try {
    const record = JSON.parse(readFileSync(join(root, '.rsc.json'), 'utf8'))?.onboarding?.plan?.record;
    if (!record) return null;
    const O = await import('./onboarding.js');
    const A = await import('./onboarding-apply.js');
    const { applyInstall } = await import('../install-apply.js');
    const plan = O.buildOnboardingPlan(O.normalizeOnboarding(record), O.scanProject(root));
    dir = mkdtempSync(join(tmpdir(), 'rsc-install-reference-'));
    if (existsSync(join(root, '.git'))) git(dir, ['init', '-q']);
    await A.applyAcceptedOnboarding({
      cwd: dir, plan, planId: O.identifyPlan(plan),
      // Its own HOME too: the reference must not read or write the person's global state.
      apply: (options) => applyInstall({ ...options, home: dir }),
    });
    A.ensureHarnessSkeleton(dir);
    return await use(dir, plan);
  } catch {
    return null;
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * What «commit the harness» may commit, for `rsc commit-harness`, `rsc risk` and the onboarding's next
 * steps (review round 2: the command used to take every changed path the plan owns, so a weakened
 * `.claude/settings.json` rode along in «add the rsc harness» and no later `rsc risk` saw it again).
 *   install  — changed files byte-for-byte what this package installs;
 *   written  — changed UNVERIFIABLE files that no risk class puts at tier 2;
 *   excluded — every other changed file the install owns: the person's change, named and left out.
 * Null on any doubt (no record, not a repo, the reference failed): then nothing is offered.
 */
export async function commitSet(root) {
  return withReference(root, async (dir, plan) => {
    const { harnessCommitFiles } = await import('./onboarding-text.js');
    const status = git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    if (status.status !== 0) return null;
    const changed = new Set(String(status.stdout || '').split('\0').filter(Boolean).map((e) => e.slice(3)));
    const owned = [...new Set([...harnessCommitFiles(root, plan), ...[...changed].filter(UNVERIFIABLE)])].sort();
    const { classifyChange } = await import('../../targets/sello.mjs');
    const tierOf = (p) => {
      let text = '';
      try { text = readFileSync(join(root, p), 'utf8'); } catch { /* deleted: its name alone */ }
      return classifyChange([p], { [p]: text }).tier;
    };
    const install = [];
    const written = [];
    const excluded = [];
    for (const p of owned) {
      if (sameFile(join(root, p), join(dir, p))) install.push(p);
      else if (UNVERIFIABLE(p) && tierOf(p) < 2) written.push(p);
      else excluded.push(p);
    }
    return { install, written, excluded, files: [...install, ...written].sort() };
  });
}

/** The line said for each file left out of the harness commit. */
export const staysOutLine = (file) => `${file} differs from what rsc installed — it is your change and stays out of this commit.`;

/**
 * `files`: the subset of `paths` (repo-relative) that are byte-identical to what this package's
 * onboarding writes for the recorded answers — the only ones a tier may set aside. `commitFiles` and
 * `excluded`: `commitSet`, for the advice the person reads, never a reason to lower a tier. Empty when
 * the harness is committed, or on any doubt.
 */
export async function verifiedInstallFiles(root, paths) {
  const none = { files: [], commitFiles: [], excluded: [] };
  if (!harnessUncommitted(root) || !paths.length) return none;
  const set = await commitSet(root);
  if (!set) return none;
  return { files: paths.filter((p) => set.install.includes(p)), commitFiles: set.files, excluded: set.excluded };
}
