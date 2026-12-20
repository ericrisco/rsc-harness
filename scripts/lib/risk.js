// `rsc risk` — how much review and whose approval a change needs, decided by WHAT it touches.
//
// ASDD reviews inside every task, so the depth of that review cannot be the agent's own call: the
// change sets the tier, never the author (Anthropic, "How the Claude Code team does code review").
// The table is the sello's (targets/sello.mjs), reused as is, and it works with the sello off.
// Spec: 02-DOCS/wiki/sdd/specs/asdd-v4.md.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NESTED_WORKTREES, RISK_TABLE, SELLO_STATE_PATHS, classifyChange, lensesRequired, readEffectiveConfig, trunkRef } from '../../targets/sello.mjs';

function git(root, args) {
  const r = spawnSync('git', ['-C', root, '-c', 'core.quotePath=false', ...args], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
}
const nul = (out) => (out || '').split('\0').filter(Boolean);

// Every path that differs from the base (committed, staged, unstaged or untracked). The base is the
// merge-base with `--base`, or with the trunk when none is given.
export function changedPaths(root, base = null, cfg = readEffectiveConfig(root)) {
  const ref = base || trunkRef(root, cfg);
  if (!ref) return { ok: false, message: 'rsc: no base to compare against. Pass --base <ref> or the paths themselves: npx @ericrisco/rsc risk <path…>' };
  const head = git(root, ['rev-parse', 'HEAD']);
  const mb = head ? (git(root, ['merge-base', 'HEAD', ref]) || '').trim() : '';
  if (!mb) return { ok: false, message: `rsc: cannot find a common ancestor with ${ref}. Pass --base <ref> or the paths themselves: npx @ericrisco/rsc risk <path…>` };
  // --no-renames: a rename reports both paths, so moving a file OUT of a tier-2 place still counts.
  // Nested worktrees are skipped only while UNTRACKED (another checkout sitting in the tree). Once
  // committed, a path under them is part of the change and keeps its tier.
  const untracked = () => nul(git(root, ['ls-files', '--others', '--exclude-standard', '-z'])).filter((n) => !NESTED_WORKTREES.test(n));
  const diff = (from) => new Set([...nul(git(root, ['diff', '--name-only', '--no-renames', '-z', from])), ...untracked()]
    .filter((n) => !SELLO_STATE_PATHS.includes(n)));
  let names = diff(mb);
  let shown = ref;
  let from = mb;
  // Working straight on the trunk (FTD on an open main), the merge-base IS HEAD, and a change
  // already committed would read as no change at all: tier 0, no reviewer, no escalation. With
  // nothing uncommitted, the last commit is the change being asked about.
  if (!base && mb === head.trim() && !names.size && git(root, ['rev-parse', '--verify', '--quiet', 'HEAD~1']) !== null) {
    names = diff('HEAD~1');
    shown = 'HEAD~1 (on the trunk: the last commit)';
    from = 'HEAD~1';
  }
  return { ok: true, base: shown, from, paths: [...names].sort() };
}

// `texts` is what the change adds per path (sello.changeText): content signals raise a path that its
// name alone would leave at tier 1 — auth code in `src/app.js`.
export function assess(paths, cfg = null, texts = {}, details = {}) {
  const { tier, classes, configError, content, rules } = classifyChange(paths, texts, cfg, details);
  return {
    tier,
    classes: [...new Set(Object.values(classes))].sort(),
    reviewers: lensesRequired(tier, cfg),
    humanApproval: tier >= 2,
    // Tier 2 is ASDD work, whatever lane it started in: the ship guard refuses to push it without a spec.
    escalate: tier >= 2 ? 'asdd' : null,
    paths: classes,
    content,
    rules,
    ...(configError ? { configError } : {}),
  };
}

// What a fresh `rsc onboard` writes, read from the accepted plan in `.rsc.json`. Returned only while
// `.rsc.json` itself is not committed: then these files are the install, not the person's change.
// E2E 2026-12-19 (F12): the first `rsc risk` after onboarding said tier 2 — harness, secrets, three
// reviewers, «write the spec now» — for a two-test endpoint, because the harness files were still
// uncommitted, and nothing said so. They keep their tier (the harness class is a floor, P7); the
// output names them as the cause and says what to do.
export function uncommittedHarnessPaths(root, paths) {
  const manifest = join(root, '.rsc.json');
  if (!existsSync(manifest) || !paths.includes('.rsc.json')) return [];
  if (git(root, ['cat-file', '-e', 'HEAD:.rsc.json']) !== null) return [];
  let plan = null;
  try { plan = JSON.parse(readFileSync(manifest, 'utf8'))?.onboarding?.plan || null; } catch { /* unreadable: the fixed set only */ }
  const owned = [...new Set(['.rsc.json', '.rsc/', '01-TOOLS/.gitignore', '01-TOOLS/_TEMPLATE/',
    ...(Array.isArray(plan?.governedPaths) ? plan.governedPaths : []),
    ...(Array.isArray(plan?.floorPaths) ? plan.floorPaths : [])].map(String))];
  return paths.filter((p) => owned.some((o) => (o.endsWith('/') ? p.startsWith(o) : p === o)));
}

const HIGH_CLASSES = new Set(RISK_TABLE.filter((row) => row.tier >= 2).map((row) => row.class));

/** The paths that put a change at tier 2, by the class that did it. */
export function tierTwoCauses(r) {
  if (r.tier < 2) return [];
  const byContent = new Map((r.content || []).map((h) => [h.path, h.class]));
  const byRule = new Map((r.rules || []).filter((x) => x.tier >= 2).map((x) => [x.path, x.class]));
  return Object.entries(r.paths || {})
    .filter(([p, c]) => HIGH_CLASSES.has(c) || byContent.has(p) || byRule.has(p))
    .map(([p, c]) => ({ path: p, class: byRule.get(p) || (HIGH_CLASSES.has(c) ? c : byContent.get(p) || c) }));
}

function whyLine(r) {
  const causes = tierTwoCauses(r);
  if (!causes.length) return r.configError ? ['why tier 2: the risk configuration could not be read (see below)'] : [];
  const shown = causes.slice(0, 3).map((c) => `${c.class} in ${c.path}`).join(', ');
  return [`why tier 2: ${shown}${causes.length > 3 ? ` and ${causes.length - 3} more` : ''}`];
}

export function render(r) {
  const top = Object.entries(r.paths).filter(([, c]) => r.tier === 0 || c !== 'docs');
  return [
    `tier ${r.tier}`,
    `classes: ${r.classes.join(', ') || 'none'}`,
    `reviewers: ${r.reviewers}`,
    `human approval: ${r.humanApproval ? 'required' : 'not required'}`,
    ...(r.base ? [`base: ${r.base}`] : []),
    ...whyLine(r),
    ...(r.uncommittedHarness?.onlyCause
      ? [`harness not committed: ${r.uncommittedHarness.paths.length} of these files are the rsc install, and .rsc.json is not in git yet. They are what makes this tier 2; your change alone is tier ${r.uncommittedHarness.tierWithout}. Commit the harness files first, on their own (the command \`rsc onboard\` printed under "Next steps"), then run \`npx @ericrisco/rsc risk\` again.`]
      : r.uncommittedHarness?.paths.length
        ? [`harness not committed: ${r.uncommittedHarness.paths.length} of these files are the rsc install (.rsc.json is not in git yet). Commit them first, on their own, so the next \`rsc risk\` reads only your change.`]
        : []),
    ...(r.escalate && !r.uncommittedHarness?.onlyCause ? ['escalate: asdd — tier 2 needs a spec linked to this branch (`branch: <name>` in its frontmatter) that passes `npx @ericrisco/rsc spec gate`; push and PR are refused until it exists. Write it now, before more code.'] : []),
    ...(r.policySource ? [`policy: ${r.policySource}`] : []),
    ...(r.rules || []).map(r => `  rule: ${r.class} in ${r.path}: ${r.because}`),
    ...(r.configError ? [`config ignored: ${r.configError}`] : []),
    ...(r.content || []).slice(0, 10).map((h) => `  content: ${h.class} in ${h.path} ("${h.match}")`),
    ...top.slice(0, 20).map(([p, c]) => `  ${c.padEnd(10)} ${p}`),
    ...(top.length > 20 ? [`  … ${top.length - 20} more`] : []),
  ].join('\n');
}
