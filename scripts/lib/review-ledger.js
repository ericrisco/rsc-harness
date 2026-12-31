// The review ledger — the deterministic half of ASDD's fix loop and of the reviewer's learning.
//
// Anthropic's reviewer and author once looped more than fifty rounds on one PR, and about 59% of what
// the reviewer kept flagging was code it had already seen. Three rules stopped that: cap the rounds,
// never repeat a finding, and record what happened to each finding so noise can be measured. A rule
// that only lives in a skill's prose is the decorative gate (P2), so the three live here.
// Spec: 02-DOCS/wiki/sdd/specs/asdd-v4.md.
//
// One JSONL file, append-only: findings, outcomes, ordinary reviews and exceptional decisions. It sits under .rsc/ and is
// excluded from the sello's candidate like every other journal the harness writes (targets/sello.mjs).

import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { criterionRefs } from './review-findings.js';

export const LEDGER_PATH = '.rsc/review-ledger.jsonl';
// `parked`: the finding's task went to the decision queue; neither fixed nor dismissed, a human decides.
export const OUTCOMES = ['fixed', 'false', 'intentional', 'irrelevant', 'parked'];
export const MAX_ROUNDS = 3;
export const EVALS_DIR = '02-DOCS/wiki/sdd/review-evals';

// Two findings are the same claim when they sit in the same file and share most of their words, or
// name the same bug class AND still share some. A class alone is not enough: two different
// null-check bugs in one file are two findings, and suppressing the second hides a real defect.
// The line is left out on purpose: it moves between rounds, and a repeat must survive the fix
// that moved it.
export const SAME_CLAIM = 0.5;
export const SAME_CLASS_CLAIM = 0.2;
const STOP = new Set('the and for with not that this its are was from any only one but has have into than then when which will can'.split(' '));
const words = (s) => new Set(String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !STOP.has(w)));
function overlap(a, b) {
  const A = words(a); const B = words(b);
  let shared = 0;
  for (const w of A) if (B.has(w)) shared += 1;
  const union = A.size + B.size - shared;
  return union ? shared / union : 0;
}

const text = (v) => (typeof v === 'string' ? v.trim() : '');
const normFile = (f) => text(f).replace(/\\/g, '/').replace(/^\.\//, '');

// Accepts what the lenses emit and what `review consolidate --json` prints.
export function normalize(f) {
  return {
    file: normFile(f.file),
    class: text(f.class) || text(f.bug_class) || text(f.defect_class),
    claim: text(f.claim) || (Array.isArray(f.claims) ? text(f.claims[0]) : '') || text(f.title) || text(f.summary),
    severity: text(f.severity) || 'question',
    criterion_refs: criterionRefs(f),
  };
}

export function sameClaim(a, b) {
  if (a.file !== b.file) return false;
  const o = overlap(a.claim, b.claim);
  if (a.class && b.class && a.class.toLowerCase() === b.class.toLowerCase()) return o >= SAME_CLASS_CLAIM;
  return o >= SAME_CLAIM;
}

export function readLedger(root) {
  const path = join(root, LEDGER_PATH);
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

function append(root, entries) {
  const fd = openSync(join(root, LEDGER_PATH), 'a+');
  try {
    // A killed writer may have left a partial final JSON line. Preserve those bytes and
    // start the next event on its own line, so readLedger can still replay the next write.
    const size = fstatSync(fd).size;
    const last = Buffer.alloc(1);
    if (size && readSync(fd, last, 0, 1, size - 1) && last[0] !== 10) appendFileSync(fd, '\n');
    appendFileSync(fd, entries.map((e) => `${JSON.stringify(e)}\n`).join(''));
  } finally {
    closeSync(fd);
  }
}

// Serialize read/check/append across CLI processes. A second writer must see the first
// writer's decision before assigning ids, spending a review or closing its blocker.
function ledgerMutation(fn) {
  return (root, ...args) => {
    mkdirSync(join(root, '.rsc'), { recursive: true });
    const lock = join(root, '.rsc', 'review-ledger.lock');
    const deadline = Date.now() + 3000;
    for (;;) {
      try { closeSync(openSync(lock, 'wx')); break; }
      catch (err) {
        if (err.code !== 'EEXIST') throw err;
        if (Date.now() >= deadline) throw new Error(`Review ledger is busy. Retry when the writer finishes. If it crashed, remove its stale lock at ${lock}.`);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }
    }
    try { return fn(root, ...args); }
    finally { unlinkSync(lock); }
  };
}

// A recovery verdict owns its finding's outcome in the same JSON line. A partial write
// cannot close the blocker without its evidence or spend the approval without its outcome.
function outcomeEntries(ledger) {
  return ledger.flatMap(e => {
    if (e.type === 'outcome') return [e];
    if (e.type === 'recovery-result') return [{ id: e.finding, outcome: e.outcome }];
    return [];
  });
}

// A panel completes an explicit round, or starts one when an older caller omitted `round`.
// Replay legacy records in order rather than trusting their old, independent round counters.
function reviewBudget(ledger, task) {
  let count = 0;
  let panelled = false;
  let explicit = false;
  for (const e of ledger) {
    if (e.task !== task) continue;
    if (e.type === 'round') { count += 1; panelled = false; explicit = true; }
    if (e.type === 'panel') {
      if (!count || panelled) { count += 1; explicit = false; }
      panelled = true;
    }
  }
  return { count, panelled, explicit };
}

function panelAssignments(ledger) {
  const assigned = new Map();
  for (const e of ledger) {
    if (e.type !== 'panel' || !Number.isInteger(e.round) || e.round < 1 || !Array.isArray(e.finding_ids)) continue;
    for (const id of e.finding_ids) assigned.set(JSON.stringify([e.task, id]), e.round);
  }
  return assigned;
}

export function criterionSignals(ledger) {
  const groups = new Map();
  const assigned = panelAssignments(ledger);
  for (const entry of ledger) {
    if (entry.type !== 'finding' || entry.repeatOf || !QUALIFIED_TASK.test(entry.task)) continue;
    const round = entry.round ?? (entry.round_pending ? assigned.get(JSON.stringify([entry.task, entry.id])) : undefined);
    if (!Number.isInteger(round) || round < 1) continue;
    const f = { ...entry, round };
    for (const ref of criterionRefs(f)) {
      const key = JSON.stringify([f.task, ref.criterion, ref.lens]);
      if (!groups.has(key)) groups.set(key, { task: f.task, ...ref, findings: [] });
      groups.get(key).findings.push(f);
    }
  }
  const signals = [];
  for (const group of groups.values()) {
    const distinct = [];
    for (const f of group.findings) if (!distinct.some((s) => sameClaim(s, f))) distinct.push(f);
    const rounds = [...new Set(distinct.map((f) => f.round))].sort((a, b) => a - b);
    if (rounds.length < 2) continue;
    const { task, criterion, lens } = group;
    signals.push({ task, criterion, lens, rounds, findings: distinct.map((f) => f.id),
      message: `Possible criterion evidence gap: ${task}, ${criterion}, ${lens} has distinct objections across rounds ${rounds.join(', ')}. This does not prove the criterion is impossible. Revisit the spec and its demonstration method with clarify, or park the task in the decision queue; do not weaken the criterion or dismiss findings automatically.` });
  }
  return signals;
}

function convergenceMessage(task) {
  return `rsc: task "${task}" has had ${MAX_ROUNDS} review rounds and has not converged. Stop fixing line by line: rethink the approach, review the spec criterion and its demonstration method, or park the task in the decision queue (02-DOCS/wiki/sdd/progress/<slug>.md, "## Decision queue") and continue with independent tasks. For a confirmed final-round blocker, its owner can authorize one focused validation with review ledger recover.`;
}

// → [{id, status: 'new'|'repeat', repeatOf?, ...finding}]. A repeat is recorded too (it is the noise
// being measured) but points at the original, and the caller must not raise it again.
export const record = ledgerMutation(function (root, rawFindings, { task = '', now = new Date().toISOString() } = {}) {
  const ledger = readLedger(root);
  const budget = reviewBudget(ledger, task);
  // An explicit round is the context for the entire review, before AND after its panel. The
  // implement protocol records the panel first, while other callers consolidate findings first.
  const inRecovery = ledger.some(e => e.type === 'recovery' && e.task === task);
  const reviewRound = budget.explicit ? budget.count : 0;
  // A finding closed as fixed that shows up again is a regression, not noise: it is raised anew.
  const fixed = new Set(outcomeEntries(ledger).filter((e) => e.outcome === 'fixed').map((e) => e.id));
  const seen = ledger.filter((e) => e.type === 'finding' && !e.repeatOf && !fixed.has(e.id));
  let roundRef = QUALIFIED_TASK.test(task) ? { round_pending: true } : {};
  if (reviewRound) roundRef = { round: reviewRound };
  if (inRecovery) roundRef = { recovery: true };
  let n = ledger.filter((e) => e.type === 'finding').length;
  const out = [];
  for (const raw of rawFindings) {
    if (!raw || typeof raw !== 'object') continue;
    const f = normalize(raw);
    n += 1;
    const original = seen.find((s) => sameClaim(s, f));
    const entry = { type: 'finding', id: `L${n}`, task, at: now, ...f, ...roundRef, ...(original ? { repeatOf: original.id } : {}) };
    if (!original) seen.push(entry);
    out.push(entry);
  }
  append(root, out);
  const signals = criterionSignals([...ledger, ...out]);
  return out.map((e) => ({ ...e, status: e.repeatOf ? 'repeat' : 'new',
    advisories: signals.filter((s) => s.findings.includes(e.id)) }));
});

export const outcome = ledgerMutation(function (root, id, value, { now = new Date().toISOString() } = {}) {
  if (!OUTCOMES.includes(value)) {
    return { ok: false, message: `rsc: unknown outcome "${value}". Use one of: ${OUTCOMES.join(', ')}.` };
  }
  const ledger = readLedger(root);
  if (ledger.some(e => e.type === 'recovery' && e.finding === id)) {
    return { ok: false, message: `rsc: the independent recovery-result owns the outcome for ${id}. See its decision queue entry.` };
  }
  if (!ledger.some((e) => e.type === 'finding' && e.id === id)) {
    return { ok: false, message: `rsc: no finding "${id}" in ${LEDGER_PATH}. Run \`npx @ericrisco/rsc review ledger stats\` to see the recorded ids.` };
  }
  append(root, [{ type: 'outcome', id, outcome: value, at: now }]);
  return { ok: true, message: `${id}: ${value}` };
});

// Counts one more review round for a task. The fourth is refused, with the way out in the message
// (P6): rethink the approach, or park the task in the decision queue and go on with independent work.
// The task is qualified by its spec (`<slug>/T001`): every plan numbers its tasks from T001, and a
// bare id would let one feature inherit another's rounds and park work never reviewed.
export const QUALIFIED_TASK = /^[^/\s]+\/[^/\s]+$/;
export const round = ledgerMutation(function (root, task, { now = new Date().toISOString() } = {}) {
  if (!QUALIFIED_TASK.test(task)) {
    return { ok: false, round: 0, message: `rsc: qualify the task with its spec slug, e.g. \`review ledger round <slug>/${task || 'T001'}\` — task ids repeat across plans.` };
  }
  const ledger = readLedger(root);
  const n = reviewBudget(ledger, task).count + 1;
  if (n > MAX_ROUNDS) {
    return {
      ok: false, round: n,
      message: convergenceMessage(task),
    };
  }
  append(root, [{ type: 'round', task, n, at: now }]);
  return { ok: true, round: n, message: [`task "${task}": review round ${n} of ${MAX_ROUNDS}`, ...criterionSignals(ledger).filter((s) => s.task === task).map((s) => s.message)].join('\n') };
});

function reviewedCommit(root, repo) {
  // Bound to the commit reviewed: code committed after it is code no panel has seen.
  const r = spawnSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true });
  const sha = r.status === 0 ? r.stdout.trim() : null;
  if (repo !== root) {
    // A folder inside some repo resolves HEAD by walking up; only the checkout's own top level counts.
    const top = spawnSync('git', ['-C', repo, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', windowsHide: true });
    const real = (p) => { try { return realpathSync(p); } catch { return null; } };
    if (!sha || top.status !== 0 || real(top.stdout.trim()) !== real(repo)) {
      return { ok: false, message: `rsc: --repo ${repo} is not the top of a git checkout with a commit; name the repository the panel reviewed.` };
    }
  }
  return { ok: true, sha };
}

function lensList(lenses) {
  return [...new Set(String(lenses || '').split(',').map((l) => l.trim().toLowerCase()).filter(Boolean))];
}

// Records that a review panel ran on a task: which lenses, distinct. Self-attested, like the sello's
// approve — it binds the claim to a task, it does not prove the review was good. The ship guard reads
// it: a tier-2 branch does not leave the machine without a panel of the required size on its spec.
// `repo` names the reviewed checkout when it is not the ledger's own repository: a child repo or its
// worktree supervised by a workspace keeps its evidence in the workspace, but the commit reviewed is
// the child's, and that is the commit the push gate checks the panel against.
export const panel = ledgerMutation(function (root, task, lenses, { now = new Date().toISOString(), repo = root } = {}) {
  if (!QUALIFIED_TASK.test(task)) {
    return { ok: false, message: `rsc: qualify the task with its spec slug, e.g. \`review ledger panel <slug>/closing --lenses correctness,security,tests\`.` };
  }
  const list = lensList(lenses);
  if (!list.length) return { ok: false, message: 'rsc: name the lenses that ran: --lenses correctness,security,tests' };
  const ledger = readLedger(root);
  const budget = reviewBudget(ledger, task);
  const n = budget.count + (!budget.count || budget.panelled ? 1 : 0);
  if (n > MAX_ROUNDS || ledger.some(e => e.type === 'recovery' && e.task === task)) return { ok: false, message: convergenceMessage(task) };
  const reviewed = reviewedCommit(root, repo);
  if (!reviewed.ok) return reviewed;
  const { sha } = reviewed;
  const assigned = panelAssignments(ledger);
  const finding_ids = ledger.filter((e) => e.type === 'finding' && e.task === task && e.round_pending
    && !assigned.has(JSON.stringify([task, e.id]))).map((e) => e.id);
  const entry = { type: 'panel', task, round: n, finding_ids, lenses: list, sha, at: now };
  append(root, [entry]);
  return { ok: true, message: [`task "${task}": panel of ${list.length} recorded (${list.join(', ')})${sha ? ` on ${sha.slice(0, 7)}` : ''}; review round ${n} of ${MAX_ROUNDS}`, ...criterionSignals([...ledger, entry]).filter((s) => s.task === task).map((s) => s.message)].join('\n') };
});

// A rebase replaces the reviewed commit, even when the correction loop already used all three
// rounds. Revalidation is a new, clean three-lens review of the new HEAD, not another fix round.
export const revalidate = ledgerMutation(function (root, task, { candidate, reports, repo = root } = {}) {
  if (!QUALIFIED_TASK.test(task) || !/^[0-9a-f]{40}$/.test(candidate || '')) {
    return { ok: false, message: 'rsc: revalidate needs <slug>/<task> and --candidate <full current HEAD SHA>.' };
  }
  const ledger = readLedger(root);
  const history = ledger.filter(e => e.task === task);
  const lastPanel = history.filter(e => e.type === 'panel').at(-1);
  if (reviewBudget(history, task).count !== MAX_ROUNDS || !lastPanel || !Array.isArray(lastPanel.finding_ids)
    || lastPanel.finding_ids.length || !['correctness', 'security', 'tests'].every(l => lastPanel.lenses?.includes(l))
    || history.some(e => e.type === 'recovery')) {
    return { ok: false, message: 'rsc: revalidation requires three ordinary rounds ending in a clean three-lens panel, with no recovery.' };
  }
  // Main can move again before the merge, so a later rebase starts from the last revalidation.
  const last = history.filter(e => e.type === 'panel' || e.type === 'revalidation').at(-1);
  const outcomes = new Map(outcomeEntries(ledger).map(e => [e.id, e.outcome]));
  if (history.some(e => e.type === 'finding' && !e.repeatOf && (!outcomes.has(e.id) || outcomes.get(e.id) === 'parked'))) {
    return { ok: false, message: 'rsc: resolve open findings first; parked blockers use review ledger recover.' };
  }
  // A finding fixed in the last round, or after it, changed code: that is a fourth correction, not a rebase.
  const late = history.slice(history.indexOf(lastPanel) + 1);
  if (history.some(e => e.type === 'finding' && !e.repeatOf && outcomes.get(e.id) === 'fixed'
    && (e.round === MAX_ROUNDS || late.includes(e)))) {
    return { ok: false, message: 'rsc: a finding of the last round was fixed, so that panel was not clean. Revalidation does not add a correction round: rethink the approach, or park the task in the decision queue.' };
  }
  const reviewed = reviewedCommit(root, repo);
  if (!reviewed.ok) return reviewed;
  if (candidate !== reviewed.sha || candidate === last.sha || !/^[0-9a-f]{40}$/.test(last.sha || '')) {
    return { ok: false, message: 'rsc: --candidate must be the full current HEAD and differ from the last reviewed commit.' };
  }
  const isAncestor = (a, b) => spawnSync('git', ['-C', repo, 'merge-base', '--is-ancestor', a, b], { windowsHide: true }).status === 0;
  const common = spawnSync('git', ['-C', repo, 'merge-base', last.sha, candidate], { windowsHide: true, encoding: 'utf8' });
  if (isAncestor(last.sha, candidate) || common.status !== 0) {
    return { ok: false, message: 'rsc: revalidation is for replaced commits after a rebase; ordinary descendants use review ledger panel.' };
  }
  const paths = String(reports || '').split(',').map(s => s.trim()).filter(Boolean);
  if (paths.length !== 3 || new Set(paths.map(p => resolve(root, p))).size !== 3) {
    return { ok: false, message: 'rsc: provide three distinct JSON review files with --review-files correctness.json,security.json,tests.json.' };
  }
  const evidence = [];
  try {
    for (const path of paths) {
      const bytes = readFileSync(resolve(root, path));
      const report = JSON.parse(bytes.toString('utf8'));
      if (!['correctness', 'security', 'tests'].includes(report?.lens) || report.sha !== candidate
        || !text(report.reviewer) || !Array.isArray(report.findings) || report.findings.length) throw new Error('invalid report');
      evidence.push({ lens: report.lens, reviewer: report.reviewer.trim(), path, sha256: createHash('sha256').update(bytes).digest('hex') });
    }
  } catch {
    return { ok: false, message: 'rsc: each review file must exist and name its lens, distinct reviewer, current SHA and empty findings array.' };
  }
  if (new Set(evidence.map(e => e.lens)).size !== 3 || new Set(evidence.map(e => e.reviewer.toLowerCase())).size !== 3) {
    return { ok: false, message: 'rsc: revalidation requires correctness, security and tests from three distinct reviewers.' };
  }
  append(root, [{ type: 'revalidation', task, sha: candidate, previous_sha: last.sha,
    lenses: evidence.map(e => e.lens), reports: evidence, at: new Date().toISOString() }]);
  return { ok: true, message: `Revalidation recorded for ${task} on ${candidate}; the three ordinary correction rounds remain unchanged.` };
});

// Approval and validation are separate attestations. Neither consumes an ordinary round.
// The task stays in the decision queue until the human closes it with the successful result.
export const recover = ledgerMutation(function (root, task, { finding, approvedBy, reason, scope, confirmation, repo }) {
  if (!QUALIFIED_TASK.test(task) || ![finding, approvedBy, reason, scope, confirmation].every(text)) {
    return { ok: false, message: 'rsc: recover needs a qualified task, --finding, --approved-by, --reason, --scope and --confirmation (the proof that confirmed the blocker).' };
  }
  const ledger = readLedger(root);
  const history = ledger.filter(e => e.task === task);
  if (history.some(e => e.type === 'recovery')) {
    return { ok: false, message: `rsc: the one exceptional review for ${task} has already been authorized.` };
  }
  const budget = reviewBudget(history, task);
  if (budget.count !== MAX_ROUNDS) return { ok: false, message: `rsc: recovery requires exactly ${MAX_ROUNDS} ordinary rounds.` };
  const blocker = history.find(e => e.type === 'finding' && e.id === finding && !e.repeatOf && e.severity === 'blocker');
  const last = ledger.filter(e => e.type === 'outcome' && e.id === finding).at(-1);
  const assigned = panelAssignments(history);
  const inFinalRound = history.some(e => e.type === 'finding' && (e.id === finding || e.repeatOf === finding)
    && (e.round ?? assigned.get(JSON.stringify([task, e.id]))) === MAX_ROUNDS);
  if (!blocker || !inFinalRound || last?.outcome !== 'parked') {
    return { ok: false, message: `rsc: name an original, currently parked blocker of ${task} observed in its final round.` };
  }
  const panel = history.filter(e => e.type === 'panel').at(-1);
  let base = budget.panelled ? panel?.sha : null;
  if (repo || !base) {
    // Tier 1 may have recorded only rounds, or a panel only in an earlier round. Capture
    // its checkout before the authorized fix when the final round supplies no commit.
    const checkout = repo || root;
    const reviewed = reviewedCommit(root, checkout);
    if (!reviewed.ok) return reviewed;
    if (base && spawnSync('git', ['-C', checkout, 'merge-base', '--is-ancestor', base, reviewed.sha], { windowsHide: true }).status !== 0) {
      return { ok: false, message: 'rsc: --repo must name the checkout of the original reviewed commit.' };
    }
    base ??= reviewed.sha;
  }
  if (!base) return { ok: false, message: 'rsc: recovery needs the original commit. Name its checkout with --repo.' };
  append(root, [{ type: 'recovery', task, finding, base, approved_by: approvedBy, reason, scope, confirmation, at: new Date().toISOString() }]);
  return { ok: true, message: `Authorized one independent validation for ${task}, finding ${finding}. Record its evidence with review ledger recovery-result.` };
});

export const recoveryResult = ledgerMutation(function (root, task, { candidate, reviewer, evidence, result, lenses, repo = root }) {
  const ledger = readLedger(root);
  const history = ledger.filter(e => e.task === task);
  const approval = history.find(e => e.type === 'recovery');
  if (!approval || history.some(e => e.type === 'recovery-result')) {
    return { ok: false, message: `rsc: ${task} has no unused, owner-authorized exceptional review.` };
  }
  const list = lensList(lenses);
  if (![candidate, reviewer, evidence].every(text) || !list.length || !['passed', 'blocked'].includes(result)) {
    return { ok: false, message: 'rsc: provide --candidate <reviewed commit SHA>, --independent-reviewer, --lenses, --evidence and --result passed|blocked.' };
  }
  const lastPanel = history.filter(e => e.type === 'panel').at(-1);
  const missing = (lastPanel?.lenses || []).filter(l => !list.includes(l));
  if (missing.length) return { ok: false, message: `rsc: recovery needs the previous panel's lenses: ${missing.join(', ')}.` };
  const reviewed = reviewedCommit(root, repo);
  if (!reviewed.ok) return reviewed;
  if (candidate !== reviewed.sha || candidate === approval.base) {
    return { ok: false, message: 'rsc: --candidate must be the full reviewed HEAD of the corrected checkout. Use --repo when reviewing a child checkout.' };
  }
  const ancestry = spawnSync('git', ['-C', repo, 'merge-base', '--is-ancestor', approval.base, candidate], { windowsHide: true });
  if (ancestry.status !== 0) {
    return { ok: false, message: 'rsc: commit the correction on the original reviewed history and use --repo for its checkout.' };
  }
  const { finding } = approval;
  const at = new Date().toISOString();
  const outcome = result === 'passed' ? 'fixed' : 'parked';
  const outcomes = new Map(outcomeEntries(ledger).map(e => [e.id, e.outcome]));
  outcomes.set(finding, outcome);
  const remaining = new Set();
  for (const entry of history) {
    if (entry.type !== 'finding' || entry.severity !== 'blocker') continue;
    const id = entry.repeatOf || entry.id;
    const latest = outcomes.get(entry.id) || outcomes.get(id);
    if (!latest || latest === 'parked') remaining.add(id);
  }
  const state = remaining.size ? 'parked' : 'resolved';
  append(root, [{ type: 'recovery-result', task, finding, result, outcome, state, remaining: [...remaining], reviewer, evidence, lenses: list, sha: candidate, at }]);
  return remaining.size
    ? { ok: false, message: `Independent review recorded; ${task} remains parked (${[...remaining].join(', ')}). Replan in the decision queue.` }
    : { ok: true, message: `Independent review passed for ${task} on ${candidate}; the owner can close its original decision queue entry.` };
});

export function stats(root) {
  const ledger = readLedger(root);
  const findings = ledger.filter((e) => e.type === 'finding');
  const originals = findings.filter((f) => !f.repeatOf);
  const last = new Map();
  for (const e of outcomeEntries(ledger)) last.set(e.id, e.outcome);
  const outcomes = Object.fromEntries([...OUTCOMES, 'open'].map((k) => [k, 0]));
  for (const f of originals) outcomes[last.get(f.id) || 'open'] += 1;
  // Parked is undecided: a human holds it. Counting it as closed would understate the false rate.
  const closed = originals.length - outcomes.open - outcomes.parked;
  const rounds = new Map();
  for (const e of ledger) if (e.type === 'round' || e.type === 'panel') rounds.set(e.task, reviewBudget(ledger, e.task).count);
  const totalRounds = [...rounds.values()].reduce((a, b) => a + b, 0);
  return {
    findings: originals.length,
    repeats: findings.length - originals.length,
    outcomes,
    falseRate: closed ? outcomes.false / closed : null,
    tasks: rounds.size,
    meanRounds: rounds.size ? totalRounds / rounds.size : null,
    open: originals.filter((f) => !last.has(f.id)).map((f) => f.id),
    criterionSignals: criterionSignals(ledger),
  };
}

export function renderStats(s) {
  const pct = (x) => (x === null ? 'n/a' : `${Math.round(x * 100)}%`);
  return [
    `findings: ${s.findings} unique, ${s.repeats} repeat(s) caught`,
    `outcomes: ${OUTCOMES.map((k) => `${k} ${s.outcomes[k]}`).join(' · ')} · open ${s.outcomes.open}`,
    `false rate: ${pct(s.falseRate)} of closed findings`,
    `rounds: ${s.tasks} task(s), mean ${s.meanRounds === null ? 'n/a' : s.meanRounds.toFixed(2)} round(s) per task`,
    ...(s.open.length ? [`still open: ${s.open.join(', ')} — close each with \`review ledger outcome <id> <${OUTCOMES.join('|')}>\``] : []),
    ...(s.criterionSignals || []).map((signal) => signal.message),
  ].join('\n');
}

// Escapes: reverts that reached the trunk. Each one should become a case the reviewer is scored
// against (the diff, where the bug was, what the review should have said). Only the conventional
// shapes are visible — `Revert "…"` from git, and a `revert:` commit type — and the output says so.
const REVERT = /^(?:\S+\s+)?(?:Revert "|revert(?:\([^)]*\))?!?:)/;
export function escapes(root, { since = '' } = {}) {
  const range = since ? [`${since}..HEAD`] : [];
  const r = spawnSync('git', ['-C', root, 'log', '--format=%H%x00%s', ...range], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) return { ok: false, message: `rsc: cannot read git history${since ? ` since ${since}` : ''} (${(r.stderr || '').trim() || 'not a git repository'}).`, reverts: [] };
  let cases = [];
  try { cases = readdirSync(join(root, EVALS_DIR)).filter((f) => f.endsWith('.md')); } catch { cases = []; }
  const reverts = r.stdout.split('\n').filter(Boolean).map((line) => {
    const [sha, subject] = line.split('\0');
    return { sha: sha.slice(0, 7), subject };
  }).filter((c) => REVERT.test(c.subject)).map((c) => ({ ...c, covered: cases.some((f) => f.startsWith(c.sha)) }));
  return { ok: true, reverts };
}

export function renderEscapes(res) {
  if (!res.reverts.length) return 'No reverts found (only `Revert "…"` subjects and `revert:` commits are recognised).';
  const pending = res.reverts.filter((c) => !c.covered).length;
  return [
    ...res.reverts.map((c) => `${c.covered ? 'case  ' : 'NO CASE'} ${c.sha}  ${c.subject}`),
    '',
    pending
      ? `${pending} revert(s) without a case. Write each as ${EVALS_DIR}/<sha>.md: the diff, where the bug was, what the review should have said.`
      : 'Every revert has its case.',
  ].join('\n');
}
