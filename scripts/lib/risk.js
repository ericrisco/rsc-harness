// `rsc risk` — how much review and whose approval a change needs, decided by WHAT it touches.
//
// ASDD reviews inside every task, so the depth of that review cannot be the agent's own call: the
// change sets the tier, never the author (Anthropic, "How the Claude Code team does code review").
// The table is the sello's (targets/sello.mjs), reused as is, and it works with the sello off.
// Spec: 02-DOCS/wiki/sdd/specs/asdd-v4.md.

import { spawnSync } from 'node:child_process';
import { NESTED_WORKTREES, RISK_TABLE, SELLO_STATE_PATHS, classifyChange, lensesRequired, readEffectiveConfig, trunkRef } from '../../targets/sello.mjs';
import { staysOutLine } from './install-reference.js';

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
  // Docs are left out of the list when something heavier is there, but never when the change is being
  // explained as install files: then every path is listed, so the counts match what is shown (N03).
  const installed = new Set(r.uncommittedHarness?.paths || []);
  const top = Object.entries(r.paths).filter(([p, c]) => r.tier === 0 || c !== 'docs' || installed.size);
  return [
    `tier ${r.tier}`,
    `classes: ${r.classes.join(', ') || 'none'}`,
    `reviewers: ${r.reviewers}`,
    `human approval: ${r.humanApproval ? 'required' : 'not required'}`,
    ...(r.base ? [`base: ${r.base}`] : []),
    ...whyLine(r),
    // F12/N03/N04 — files byte-for-byte what rsc installed (scripts/lib/install-reference.js), named
    // with the exact command that commits them. They keep their tier: only the message changes, and
    // only when they are the whole reason for tier 2.
    ...(r.uncommittedHarness ? [
      r.uncommittedHarness.onlyCause
        ? `harness not committed: .rsc.json is not in git yet, and the ${r.uncommittedHarness.paths.length} file(s) marked "rsc install" below are exactly what rsc installed. They are what makes this tier 2; your change alone is tier ${r.uncommittedHarness.tierWithout}. Commit them first, on their own, then run \`npx @ericrisco/rsc risk\` again:`
        : `harness not committed: .rsc.json is not in git yet, and the ${r.uncommittedHarness.paths.length} file(s) marked "rsc install" below are exactly what rsc installed. Commit them first, on their own, so the next \`rsc risk\` reads only your change:`,
      `  ${r.uncommittedHarness.command}`,
      // Review round 2: a changed file the install owns that is not what rsc wrote is the person's
      // change. It is said, and it never goes in the harness commit.
      ...(r.uncommittedHarness.excludedTiers || []).map((f) => `  ${staysOutLine(f)}`),
    ] : []),
    ...(r.escalate && !r.uncommittedHarness?.onlyCause ? ['escalate: asdd — tier 2 needs a spec linked to this branch (`branch: <name>` in its frontmatter) that passes `npx @ericrisco/rsc spec gate`; push and PR are refused until it exists. Write it now, before more code.'] : []),
    ...(r.policySource ? [`policy: ${r.policySource}`] : []),
    ...(r.rules || []).map(r => `  rule: ${r.class} in ${r.path}: ${r.because}`),
    ...(r.configError ? [`config ignored: ${r.configError}`] : []),
    ...(r.content || []).slice(0, 10).map((h) => `  content: ${h.class} in ${h.path} ("${h.match}")`),
    ...top.slice(0, 40).map(([p, c]) => `  ${c.padEnd(10)} ${p}${installed.has(p) ? '   (rsc install)' : ''}`),
    ...(top.length > 40 ? [`  … ${top.length - 40} more`] : []),
  ].join('\n');
}
