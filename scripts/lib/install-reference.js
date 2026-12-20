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
 * `files`: the subset of `paths` (repo-relative) that are byte-identical to what this package's
 * onboarding writes for the recorded answers — the only ones a tier may set aside. `commitFiles`: the
 * changed files the package's plan owns (its managed paths and scaffold), for the command that commits
 * the harness on its own; advice the person reads, never a reason to lower a tier. Both empty when the
 * harness is committed, or on any doubt.
 */
export async function verifiedInstallFiles(root, paths) {
  const none = { files: [], commitFiles: [] };
  if (!harnessUncommitted(root) || !paths.length) return none;
  let dir = null;
  try {
    const record = JSON.parse(readFileSync(join(root, '.rsc.json'), 'utf8'))?.onboarding?.plan?.record;
    if (!record) return none;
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
    const { harnessCommitFiles } = await import('./onboarding-text.js');
    return {
      files: paths.filter((p) => !p.startsWith('../') && sameFile(join(root, p), join(dir, p))),
      commitFiles: harnessCommitFiles(root, plan),
    };
  } catch {
    return none;
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}
