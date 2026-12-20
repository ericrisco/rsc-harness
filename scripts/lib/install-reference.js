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
import { digestPath } from './onboarding-apply.js';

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

// ---- verification of the files that are never byte-for-byte the reference -----------------------
// Review round 3 (should-fix): `.rsc.json`, `.gitignore` and anything under `02-DOCS/wiki/harness/`
// went in the harness commit whenever their tier was below 2 — guards switched off in `.rsc.json`,
// `!.env` in `.gitignore`, a `curl | sh` script beside the harness documents. There is no tier-based
// exception any more: a file goes in only if it is verified as what this package installs.
//   - harness documents: byte-for-byte, like every other file (the reference writes them identically);
//   - `.rsc.json`: equal to the reference's after normalising ONLY the volatile fields listed below;
//   - `.gitignore`: what HEAD had (or nothing, when new), plus exactly rsc's block and nothing else.

/**
 * The fields of `.rsc.json` that differ between two honest installs of the same answers, and the only
 * shape each may have. Everything else must be equal to the reference, key for key.
 *   onboarding.acceptedAt            — when the plan was accepted (ISO timestamp)
 *   onboarding.provenance.{paths,skills,targets}.<k> — whether <k> existed before the install, or
 *                                      was kept from an earlier accepted plan ('conserved': onboarding
 *                                      run again before the harness was committed)
 *   onboarding.artifactDigests.<p>   — sha256 of the file as written (a project's .gitignore, state files)
 * The key sets of the last two must match the reference exactly; only the values are volatile.
 */
const VOLATILE = {
  'onboarding.acceptedAt': (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(v),
  'onboarding.provenance': (v) => v === 'installed' || v === 'preexisting' || v === 'conserved',
  'onboarding.artifactDigests': (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v),
};

function normalizedManifest(text) {
  const m = JSON.parse(text);
  const o = m?.onboarding;
  if (!o || typeof o !== 'object') return null;
  if (!VOLATILE['onboarding.acceptedAt'](o.acceptedAt)) return null;
  o.acceptedAt = '<volatile>';
  for (const [key, field] of [['provenance', 'paths'], ['provenance', 'skills'], ['provenance', 'targets'], ['artifactDigests', null]]) {
    const map = field ? o[key]?.[field] : o[key];
    if (map === undefined) continue;
    if (!map || typeof map !== 'object' || Array.isArray(map)) return null;
    const ok = VOLATILE[`onboarding.${key}`];
    for (const k of Object.keys(map)) {
      if (!ok(map[k])) return null;
      map[k] = '<volatile>';
    }
  }
  return JSON.stringify(m);
}

/**
 * A digest may differ from the reference's only for a file whose own content passes verification
 * (byte-equal to the reference, or its VERIFY rule, e.g. a .gitignore with the person's lines before
 * rsc's block) and only when it is that file's digest as it is now: a forged digest never passes.
 */
function digestsVerified(root, dir) {
  const mine = JSON.parse(readFileSync(join(root, '.rsc.json'), 'utf8'))?.onboarding?.artifactDigests || {};
  const ref = JSON.parse(readFileSync(join(dir, '.rsc.json'), 'utf8'))?.onboarding?.artifactDigests || {};
  for (const [k, v] of Object.entries(mine)) {
    if (v === ref[k]) continue;
    const rel = k.replace(/\/$/, '');
    // rsc's own machine-local state file (absolute paths, never committed): each clone writes its
    // own, so its digest says nothing to verify. Only that file, never any locally ignored path.
    if (/(^|\/)\.rsc-state\.json$/.test(rel)) continue;
    const verified = VERIFY[rel] ? VERIFY[rel](root, dir) : sameFile(join(root, rel), join(dir, rel));
    if (!verified || v !== digestPath(join(root, rel))) return false;
  }
  return true;
}


/** `.rsc.json`: equal to the reference's but for the volatile fields. */
function manifestVerified(root, dir) {
  try {
    if (!digestsVerified(root, dir)) return false;
    const mine = normalizedManifest(readFileSync(join(root, '.rsc.json'), 'utf8'));
    return mine !== null && mine === normalizedManifest(readFileSync(join(dir, '.rsc.json'), 'utf8'));
  } catch { return false; }
}

/** `.gitignore`: HEAD's content (or none) followed by exactly the block the reference install wrote. */
function gitignoreVerified(root, dir) {
  try {
    const block = readFileSync(join(dir, '.gitignore'), 'utf8');
    if (!block.startsWith('# rsc local state')) return false;
    const head = git(root, ['show', 'HEAD:.gitignore']);
    // Line endings as git stores them: core.autocrlf=true (Git for Windows) shows CRLF on disk.
    const lf = (t) => t.replace(/\r\n/g, '\n');
    const before = lf(head.status === 0 ? head.stdout : '');
    const now = lf(readFileSync(join(root, '.gitignore'), 'utf8'));
    if (!now.startsWith(before)) return false; // a line of the person's was changed or removed
    return now.slice(before.length).replace(/^\n{1,2}/, '') === block;
  } catch { return false; }
}

/**
 * `02-DOCS/wiki/harness/decisions.md` is append-only: onboarding run again before the harness was
 * committed adds an entry. It verifies as the reference's file with zero or more earlier entries of
 * exactly the shape onboarding writes (`writeOnboardingDocuments`) between the title and the last one.
 */
const DECISIONS_TITLE = '# Harness decisions\n\n';
const DECISION_ENTRY = /- Accepted plan `[a-f0-9]{64}`\.\n- Project kind: [a-z-]+\.\n- SDD: [a-z ]+\.\n\n/y;
function decisionsVerified(root, dir) {
  try {
    const lf = (t) => t.replace(/\r\n/g, '\n');
    const ref = lf(readFileSync(join(dir, '02-DOCS/wiki/harness/decisions.md'), 'utf8'));
    const now = lf(readFileSync(join(root, '02-DOCS/wiki/harness/decisions.md'), 'utf8'));
    if (now === ref) return true;
    if (!ref.startsWith(DECISIONS_TITLE) || !now.startsWith(DECISIONS_TITLE)) return false;
    const last = ref.slice(DECISIONS_TITLE.length);
    if (!now.endsWith(last)) return false;
    const earlier = now.slice(DECISIONS_TITLE.length, now.length - last.length);
    DECISION_ENTRY.lastIndex = 0;
    while (DECISION_ENTRY.lastIndex < earlier.length) if (!DECISION_ENTRY.test(earlier)) return false;
    return true;
  } catch { return false; }
}

const VERIFY = {
  '.rsc.json': manifestVerified,
  '.gitignore': gitignoreVerified,
  '02-DOCS/wiki/harness/decisions.md': decisionsVerified,
};

/** Build this package's own install for the recorded answers in a throwaway dir; `use(dir, plan)`. */
async function withReference(root, use) {
  let recorded;
  try { recorded = JSON.parse(readFileSync(join(root, '.rsc.json'), 'utf8'))?.onboarding?.plan; }
  catch { return { ok: false, reason: 'no-record' }; }
  const record = recorded?.record;
  if (!record) return { ok: false, reason: 'no-record' };
  let dir = null;
  try {
    const O = await import('./onboarding.js');
    const A = await import('./onboarding-apply.js');
    const { applyInstall } = await import('../install-apply.js');
    // The evidence the plan was accepted with, not a scan of today's tree: the person's later work
    // (a new document, a new file) changes the scan, and with it the plan id written into
    // .rsc.json and the harness documents. Same trust as the answers: it only chooses among what the
    // package installs. The scan's `root` (not enumerable, so never recorded) is this project's.
    const evidence = recorded.evidence && typeof recorded.evidence === 'object'
      ? Object.defineProperty({ ...recorded.evidence }, 'root', { value: root, enumerable: false })
      : O.scanProject(root);
    const plan = O.buildOnboardingPlan(O.normalizeOnboarding(record), evidence);
    dir = mkdtempSync(join(tmpdir(), 'rsc-install-reference-'));
    if (existsSync(join(root, '.git'))) git(dir, ['init', '-q']);
    await A.applyAcceptedOnboarding({
      cwd: dir, plan, planId: O.identifyPlan(plan),
      // Its own HOME too: the reference must not read or write the person's global state.
      apply: (options) => applyInstall({ ...options, home: dir }),
    });
    A.ensureHarnessSkeleton(dir);
    return await use(dir, plan);
  } catch (e) {
    return { ok: false, reason: 'reference-failed', detail: String(e?.message || e).split('\n')[0].slice(0, 160) };
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

/** The tier `rsc risk` gives a change to this file: its path and its whole content. */
async function tierOf(root, file) {
  const S = await import('../../targets/sello.mjs');
  let text = '';
  try { text = readFileSync(join(root, file), 'utf8'); } catch { /* deleted: its name alone */ }
  let cfg = null;
  try { cfg = S.readEffectiveConfig(root); } catch { /* defaults */ }
  return S.classifyChange([file], { [file]: text }, cfg).tier;
}

/**
 * What «commit the harness» may commit, for `rsc commit-harness`, `rsc risk` and the onboarding's next
 * steps. Strict allow-by-verification (review round 3):
 *   install  — changed files verified as what this package installs (`VERIFY`, else byte-for-byte);
 *   excluded — every other changed file the install owns, or any changed file under the harness
 *              folders: `{ file, tier }`, named and left out, with the tier `rsc risk` will give it.
 * `{ ok: false, reason }` when it cannot answer: 'not-a-repo', 'already-committed' (.rsc.json is in
 * HEAD: later edits are ordinary changes for `rsc risk`), 'no-record', 'reference-failed'.
 */
export async function commitSet(root) {
  const status = git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (status.status !== 0) return { ok: false, reason: 'not-a-repo' };
  if (!harnessUncommitted(root)) return { ok: false, reason: existsSync(join(root, '.rsc.json')) ? 'already-committed' : 'no-record' };
  return withReference(root, async (dir, plan) => {
    const { harnessCommitFiles, porcelainFiles } = await import('./onboarding-text.js');
    const changed = porcelainFiles(status.stdout);
    const harnessDoc = (p) => p.startsWith('02-DOCS/wiki/harness/');
    const candidates = [...new Set([
      ...harnessCommitFiles(root, plan),
      ...changed.filter((p) => p === '.rsc.json' || p === '.gitignore' || harnessDoc(p)),
    ])].sort();
    const install = [];
    const excluded = [];
    for (const p of candidates) {
      // A file HEAD already tracks is the team's, not rsc's fresh install: replacing it with rsc's
      // bytes (e.g. dropping a committed deny rule or hook) is a change a person must review.
      // .gitignore has its own rule, which keeps HEAD's lines.
      const tracked = !VERIFY[p] && git(root, ['cat-file', '-e', `HEAD:${p}`]).status === 0;
      const verified = !tracked && (VERIFY[p] ? VERIFY[p](root, dir) : sameFile(join(root, p), join(dir, p)));
      if (verified) install.push(p);
      else excluded.push({ file: p, tier: await tierOf(root, p) });
    }
    return { ok: true, install, excluded, files: install };
  });
}

const TIER_SAYS = {
  0: 'tier 0: no review needed',
  1: 'tier 1: one reviewer reads it',
  2: "tier 2: it needs a person's approval",
};

/**
 * The line said for each file left out of the harness commit (R3-N01: with what to do next, and the
 * tier `rsc risk` will really give it — the same classifier, the same file).
 */
export const staysOutLine = ({ file, tier }) => `${file} differs from what rsc installed — it is your change and stays out of this commit. ` +
  `Commit it on its own afterwards; \`rsc risk\` will review it (a change to ${file} is ${TIER_SAYS[tier] || `tier ${tier}`}).`;

/** Why `commit-harness` cannot answer, said as what to do. */
export const COMMIT_SET_REFUSAL = {
  'not-a-repo': 'Not a git repository: put this folder under git (`git init`) first.',
  'already-committed': 'Nothing to commit here: the harness is already committed; commit your changes normally so `rsc risk` reviews them.',
  'no-record': 'Nothing to commit: no rsc onboarding is recorded in .rsc.json here, so there is no harness to tell apart.',
  'reference-failed': "Nothing committed: I could not rebuild rsc's reference install for this project, so no file can be verified as rsc's.",
};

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
  if (!set.ok) return none;
  return { files: paths.filter((p) => set.install.includes(p)), commitFiles: set.files, excluded: set.excluded };
}
