import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from './helpers/scratch.js';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import * as L from '../scripts/lib/review-ledger.js';
import { consolidate } from '../scripts/lib/review-findings.js';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '../scripts/rsc.js');
const repo = () => mkdtempSync(join(tmpdir(), 'rsc-review-convergence-'));
const run = (root, ...args) => spawnSync(process.execPath, [CLI, 'review', 'ledger', ...args], { cwd: root, encoding: 'utf8' });
const findings = [
  'branchless syntax does not establish JIT-generated instruction timing',
  'allocation and garbage collection invalidate the source-level runtime guarantee',
  'hardware cache access duration varies with secret data placement',
];
const finding = (i, extra = {}) => ({ file: 'src/auth.js', line: 10 + i, claim: findings[i], severity: 'question', lens: 'tests', criterion: 'AC-constant-time', ...extra });
const task = 'login/T1';

test('panel-only CLI callers share the three-round budget; a fourth panel is not recorded', () => {
  const root = repo();
  for (let i = 0; i < 3; i++) assert.equal(run(root, 'panel', task, '--lenses', 'correctness,security,tests').status, 0);
  const before = readFileSync(join(root, L.LEDGER_PATH), 'utf8');
  const fourth = run(root, 'panel', task, '--lenses', 'correctness,security,tests');
  assert.equal(fourth.status, 1);
  assert.match(fourth.stdout, /spec|criterion/i);
  assert.equal(readFileSync(join(root, L.LEDGER_PATH), 'utf8'), before);
  assert.equal(run(root, 'round', task).status, 1, 'round cannot bypass three panels');
  assert.equal(run(root, 'panel', 'login/T2', '--lenses', 'tests').status, 0);
});

test('round-record-panel consumes one round, not two; invalid panels consume none', () => {
  const root = repo();
  assert.equal(L.panel(root, task, '').ok, false);
  assert.equal(L.panel(root, 'bare', 'tests').ok, false);
  for (let i = 1; i <= 3; i++) {
    assert.equal(L.round(root, task).round, i);
    L.record(root, [finding(0)], { task });
    assert.equal(L.panel(root, task, 'tests').ok, true);
  }
  assert.equal(L.round(root, task).ok, false);
  assert.equal(L.panel(root, task, 'tests').ok, false);
  assert.equal(L.stats(root).meanRounds, 3);
});

test('legacy panels and explicit rounds count together without resetting historical budgets', () => {
  const root = repo();
  L.record(root, [], { task });
  writeFileSync(join(root, L.LEDGER_PATH), [
    { type: 'round', task, n: 1 }, { type: 'panel', task, lenses: ['tests'] },
    { type: 'panel', task, lenses: ['tests'] }, { type: 'round', task, n: 2 },
  ].map(JSON.stringify).join('\n') + '\n');
  assert.equal(L.panel(root, task, 'tests').ok, true, 'completes pending third effective round');
  assert.equal(L.round(root, task).ok, false);
  assert.equal(L.panel(root, task, 'tests').ok, false);
});

test('distinct criterion objections in later rounds produce an advisory without closing findings', () => {
  const root = repo();
  L.round(root, task);
  const first = L.record(root, [finding(0)], { task });
  assert.equal(first[0].status, 'new');
  assert.equal(L.stats(root).criterionSignals.length, 0);
  L.round(root, task);
  const second = L.record(root, [finding(1)], { task });
  assert.equal(second[0].status, 'new');
  assert.equal(second[0].advisories.length, 1);
  const [signal] = L.stats(root).criterionSignals;
  assert.equal(signal.task, task);
  assert.equal(signal.criterion, 'AC-constant-time');
  assert.equal(signal.lens, 'tests');
  assert.deepEqual(signal.rounds, [1, 2]);
  assert.deepEqual(L.stats(root).open, ['L1', 'L2']);
  assert.match(L.renderStats(L.stats(root)), /possible.*criterion/i);
  assert.match(L.renderStats(L.stats(root)), /clarify|spec/i);
  assert.match(L.renderStats(L.stats(root)), /not.*proof|does not prove/i);
});

test('same-round findings and independent tasks, criteria and lenses do not trigger the advisory', () => {
  for (const variant of ['same-round', 'task', 'criterion', 'lens', 'metadata']) {
    const root = repo();
    L.round(root, task); L.record(root, [finding(0)], { task });
    const nextTask = variant === 'task' ? 'other/T1' : task;
    if (variant !== 'same-round') L.round(root, nextTask);
    const extra = variant === 'criterion' ? { criterion: 'AC-password' }
      : variant === 'lens' ? { lens: 'security' }
        : variant === 'metadata' ? { criterion: undefined, lens: undefined } : {};
    L.record(root, [finding(1, extra)], { task: nextTask });
    assert.deepEqual(L.stats(root).criterionSignals, [], variant);
  }
});

test('fixed regressions and repeated claims retain their existing semantics without proof-churn warnings', () => {
  const root = repo();
  L.round(root, task); L.record(root, [finding(0)], { task });
  L.outcome(root, 'L1', 'fixed');
  L.round(root, task);
  assert.equal(L.record(root, [finding(0)], { task })[0].status, 'new');
  assert.deepEqual(L.stats(root).criterionSignals, []);
  assert.equal(L.record(root, [finding(0)], { task })[0].status, 'repeat');
});

test('consolidation preserves actual criterion/lens pairs, never their Cartesian product', () => {
  const common = { claim: 'identical code defect', evidence: 'same sufficiently long quoted code evidence' };
  const merged = consolidate([finding(0, { ...common, criterion: 'AC1', lens: 'tests' }), finding(1, { ...common, criterion: 'AC2', lens: 'security' })]);
  assert.equal(merged.unique, 1);
  assert.deepEqual(merged.findings[0].criterion_refs, [{ criterion: 'AC1', lens: 'tests' }, { criterion: 'AC2', lens: 'security' }]);
  const root = repo(); L.round(root, task);
  assert.deepEqual(L.record(root, merged.findings, { task })[0].criterion_refs, merged.findings[0].criterion_refs);
  L.round(root, task); L.record(root, [finding(2, { criterion: 'AC1', lens: 'security' })], { task });
  assert.deepEqual(L.stats(root).criterionSignals, []);
});

test('CLI record and stats expose the advisory and retain JSON output shape', () => {
  const root = repo();
  for (let i = 0; i < 2; i++) {
    assert.equal(run(root, 'round', task).status, 0);
    writeFileSync(join(root, 'finding.json'), JSON.stringify([finding(i)]));
    const result = run(root, 'record', 'finding.json', '--task', task, ...(i === 0 ? ['--json'] : []));
    assert.equal(result.status, 0, result.stderr);
    if (i === 0) assert.ok(Array.isArray(JSON.parse(result.stdout)));
    else assert.match(result.stdout, /possible.*criterion/i);
    assert.equal(run(root, 'panel', task, '--lenses', 'correctness,security,tests').status, 0);
  }
  const stats = JSON.parse(run(root, 'stats', '--json').stdout);
  assert.equal(stats.criterionSignals.length, 1);
  assert.equal(stats.outcomes.open, 2);
});

test('real Git CLI: consolidation preserves recurrence metadata and panels never double-count explicit rounds', () => {
  const root = repo();
  const git = (...args) => {
    const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git('init', '-q', '-b', 'main');
  writeFileSync(join(root, 'README.md'), '# isolated review fixture\n');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  const head = git('rev-parse', 'HEAD');
  for (let i = 0; i < 3; i++) {
    assert.equal(run(root, 'round', task).status, 0);
    writeFileSync(join(root, 'lens.json'), JSON.stringify([finding(i)]));
    const consolidated = spawnSync(process.execPath, [CLI, 'review', 'consolidate', 'lens.json', '--json'], { cwd: root, encoding: 'utf8' });
    assert.equal(consolidated.status, 0, consolidated.stderr);
    writeFileSync(join(root, 'consolidated.json'), consolidated.stdout);
    const recorded = run(root, 'record', 'consolidated.json', '--task', task, '--json');
    assert.equal(recorded.status, 0, recorded.stderr);
    const [entry] = JSON.parse(recorded.stdout);
    assert.deepEqual(entry.criterion_refs, [{ criterion: 'AC-constant-time', lens: 'tests' }]);
    assert.equal(entry.round, i + 1);
    assert.equal(entry.advisories.length, i ? 1 : 0);
    assert.equal(run(root, 'panel', task, '--lenses', 'correctness,security,tests').status, 0);
  }
  const fourth = run(root, 'panel', task, '--lenses', 'correctness,security,tests');
  assert.equal(fourth.status, 1);
  const panels = L.readLedger(root).filter((e) => e.type === 'panel');
  assert.deepEqual(panels.map((e) => e.round), [1, 2, 3]);
  assert.ok(panels.every((e) => e.sha === head));
  assert.equal(L.stats(root).meanRounds, 3);
  assert.deepEqual(L.stats(root).open, ['L1', 'L2', 'L3']);
});

test('CLI record before panel binds findings to that panel without an explicit round', () => {
  const root = repo();
  for (let i = 0; i < 3; i++) {
    writeFileSync(join(root, 'finding.json'), JSON.stringify([finding(i)]));
    const result = run(root, 'record', 'finding.json', '--task', task, '--json');
    assert.equal(result.status, 0, result.stderr);
    const panel = run(root, 'panel', task, '--lenses', 'correctness,security,tests');
    assert.equal(panel.status, 0, panel.stderr);
    if (i) assert.match(panel.stdout, /possible.*criterion/i);
    assert.equal(L.stats(root).meanRounds, i + 1);
  }
  assert.deepEqual(L.stats(root).criterionSignals[0].rounds, [1, 2, 3]);
  assert.deepEqual(L.stats(root).open, ['L1', 'L2', 'L3']);
  assert.equal(run(root, 'panel', task, '--lenses', 'correctness,security,tests').status, 1);
});

test('pending findings bind together only on a valid panel; ambiguous legacy findings stay unassigned', () => {
  const root = repo();
  L.record(root, [], { task });
  writeFileSync(join(root, L.LEDGER_PATH), JSON.stringify({ type: 'finding', id: 'L1', task,
    file: 'src/auth.js', claim: findings[0], criterion_refs: [{ criterion: 'AC-constant-time', lens: 'tests' }] }) + '\n');
  L.panel(root, task, 'tests');
  L.record(root, [finding(1), finding(2)], { task });
  assert.equal(L.panel(root, task, '').ok, false);
  assert.deepEqual(L.stats(root).criterionSignals, []);
  L.panel(root, task, 'tests');
  assert.equal(L.stats(root).meanRounds, 2);
  assert.deepEqual(L.stats(root).criterionSignals, [], 'old missing round is not inferred; new findings share one round');
});

test('implement protocol round-panel-record keeps the explicit round active for findings', () => {
  const root = repo();
  for (let i = 0; i < 3; i++) {
    assert.equal(run(root, 'round', task).status, 0);
    assert.equal(run(root, 'panel', task, '--lenses', 'correctness,security,tests').status, 0);
    writeFileSync(join(root, 'finding.json'), JSON.stringify([finding(i)]));
    const result = run(root, 'record', 'finding.json', '--task', task, '--json');
    assert.equal(result.status, 0, result.stderr);
    const [recorded] = JSON.parse(result.stdout);
    assert.equal(recorded.round, i + 1);
    assert.equal(recorded.advisories.length, i ? 1 : 0);
    assert.equal(L.stats(root).meanRounds, i + 1);
  }
  assert.deepEqual(L.stats(root).criterionSignals[0].rounds, [1, 2, 3]);
  assert.equal(run(root, 'round', task).status, 1);
  assert.equal(run(root, 'panel', task, '--lenses', 'tests').status, 1);
});

test('a panel does not split findings within an explicit round; a later implicit panel clears that context', () => {
  const root = repo();
  L.round(root, task);
  L.record(root, [finding(0)], { task });
  L.panel(root, task, 'tests');
  assert.equal(L.record(root, [finding(1)], { task })[0].round, 1);
  assert.deepEqual(L.stats(root).criterionSignals, [], 'both claims belong to explicit round one');
  L.panel(root, task, 'tests');
  const [pending] = L.record(root, [finding(2)], { task });
  assert.equal(pending.round, undefined, 'new implicit round must not inherit explicit attribution');
  assert.equal(pending.round_pending, true);
  L.panel(root, task, 'tests');
  assert.deepEqual(L.stats(root).criterionSignals[0].rounds, [1, 3]);
  assert.equal(L.stats(root).meanRounds, 3);
});

const approval = ['--finding', 'L1', '--approved-by', 'Project owner', '--reason', 'The regression is isolated',
  '--scope', 'Retry after a transaction timeout', '--confirmation', 'Integration test reproduced the duplicate row'];
const validation = ['--independent-reviewer', 'Fresh reviewer', '--evidence', 'Integration retry: 1 row, 2 calls',
  '--lenses', 'correctness,security,tests'];

function recoveryFixture({ implicit = false, sibling = false } = {}) {
  const root = repo();
  const git = (...args) => {
    const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git('init', '-qb', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  const commit = (body) => {
    writeFileSync(join(root, 'retry.js'), body);
    git('add', 'retry.js');
    git('commit', '-qm', body);
    return git('rev-parse', 'HEAD');
  };
  const before = commit('old candidate');
  for (let i = 1; i <= 3; i++) {
    if (!implicit) assert.equal(L.round(root, task).ok, true);
    if (i === 3) {
      const list = [finding(0, { severity: 'blocker' })];
      if (sibling) list.push(finding(1, { severity: 'blocker' }));
      L.record(root, list, { task });
    }
    assert.equal(L.panel(root, task, 'correctness,security,tests').ok, true);
  }
  assert.equal(L.outcome(root, 'L1', 'parked').ok, true);
  const candidate = commit('focused correction');
  const result = (...args) => run(root, 'recovery-result', task, '--candidate', candidate, ...args);
  return { root, result, before, candidate };
}

test('one owner-authorized review preserves the three ordinary rounds and closes the original parked blocker', () => {
  const { root, result, candidate } = recoveryFixture({ implicit: true });
  const original = readFileSync(join(root, L.LEDGER_PATH), 'utf8');
  assert.equal(run(root, 'round', task).status, 1);
  assert.equal(run(root, 'panel', task, '--lenses', 'tests').status, 1);
  assert.equal(result('--result', 'passed', ...validation).status, 1, 'owner must authorize first');
  assert.equal(run(root, 'recover', task, ...approval, '--repo', 'missing').status, 1, 'invalid explicit checkout cannot spend authorization');
  const authorized = run(root, 'recover', task, ...approval);
  assert.equal(authorized.status, 0, authorized.stdout + authorized.stderr);
  assert.equal(run(root, 'recover', task, ...approval).status, 1);
  assert.equal(result('--result', 'passed', '--lenses', 'tests').status, 1);
  assert.equal(run(root, 'outcome', 'L1', 'fixed').status, 1, 'independent result completes the authorized review');
  const checked = result('--result', 'passed', ...validation);
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  const bytes = readFileSync(join(root, L.LEDGER_PATH), 'utf8');
  assert.ok(bytes.startsWith(original));
  const [decision, verdict] = L.readLedger(root).filter(e => e.type.startsWith('recovery'));
  assert.equal(decision.approved_by, 'Project owner');
  assert.equal(decision.finding, 'L1');
  assert.equal(decision.reason, approval[5]);
  assert.equal(decision.scope, approval[7]);
  assert.equal(decision.confirmation, approval[9]);
  assert.equal(verdict.reviewer, validation[1]);
  assert.equal(verdict.evidence, validation[3]);
  assert.equal(verdict.sha, candidate);
  assert.equal(verdict.result, 'passed');
  assert.equal(verdict.state, 'resolved');
  assert.equal(L.stats(root).outcomes.fixed, 1);
  assert.equal(L.stats(root).meanRounds, 3);
  assert.equal(run(root, 'round', task).status, 1);
  assert.equal(run(root, 'recover', task, ...approval).status, 1);
  assert.equal(result('--result', 'passed', ...validation).status, 1);
  assert.equal(readFileSync(join(root, L.LEDGER_PATH), 'utf8'), bytes);
});

test('recovery rejects the wrong task, finding, round, severity and incomplete human decisions', () => {
  const { root } = recoveryFixture();
  L.record(root, [finding(1, { severity: 'nit' })], { task });
  L.outcome(root, 'L2', 'parked');
  const other = 'another/T1';
  L.round(root, other);
  L.record(root, [finding(2, { severity: 'blocker' })], { task: other });
  L.outcome(root, 'L3', 'parked');
  assert.equal(run(root, 'recover', other, '--finding', 'L3', ...approval.slice(2)).status, 1);
  L.round(root, other); L.round(root, other);
  for (const [key, flags] of [[other, approval], [other, ['--finding', 'L3', ...approval.slice(2)]],
    [task, ['--finding', 'L2', ...approval.slice(2)]], [task, approval.slice(0, -2)],
    [task, approval.filter((v) => v !== 'Project owner')]]) {
    assert.equal(run(root, 'recover', key, ...flags).status, 1, flags.join(' '));
  }
  L.outcome(root, 'L1', 'fixed');
  assert.equal(run(root, 'recover', task, ...approval).status, 1, 'latest outcome must be parked');
  assert.equal(L.readLedger(root).some(e => e.type.startsWith('recovery')), false);
});

test('failed validation or another unresolved blocker leaves the task parked and spends its one review', () => {
  for (const desired of ['blocked', 'passed']) {
    const { root, result, before } = recoveryFixture({ sibling: true });
    assert.equal(run(root, 'recover', task, ...approval).status, 0);
    const older = run(root, 'recovery-result', task, '--candidate', before, '--result', desired, ...validation);
    assert.equal(older.status, 1, 'stale candidate cannot consume the review');
    assert.equal(result('--result', desired, ...validation, '--repo', 'missing').status, 1);
    const done = result('--result', desired, ...validation);
    assert.match(done.stdout, /parked/i);
    assert.equal(done.status, 1);
    const verdict = L.readLedger(root).find(e => e.type === 'recovery-result');
    assert.equal(verdict.state, 'parked');
    assert.equal(verdict.result, desired);
    assert.equal(L.stats(root).outcomes.fixed, desired === 'passed' ? 1 : 0);
    assert.equal(result('--result', 'passed', ...validation).status, 1);
    assert.equal(run(root, 'recover', task, ...approval).status, 1);
  }
});


test('concurrent authorizations and verdicts write one decision and one independent result', async () => {
  const { root, candidate } = recoveryFixture();
  const race = async (...args) => {
    const start = () => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [CLI, 'review', 'ledger', ...args], { cwd: root, stdio: 'ignore' });
      child.on('error', reject);
      child.on('close', resolve);
    });
    assert.deepEqual((await Promise.all([start(), start()])).sort(), [0, 1]);
  };
  await race('recover', task, ...approval);
  await race('recovery-result', task, '--candidate', candidate, '--result', 'passed', ...validation);
  const events = L.readLedger(root);
  assert.equal(events.filter(e => e.type === 'recovery').length, 1);
  assert.equal(events.filter(e => e.type === 'recovery-result').length, 1);
  assert.equal(events.filter(e => e.type === 'recovery-result' && e.outcome === 'fixed').length, 1);
});

test('tier 1 without a prior panel binds approval to the checkout before the correction', () => {
  const { root, candidate } = recoveryFixture();
  const log = join(root, L.LEDGER_PATH);
  const tierOne = L.readLedger(root).filter(e => e.type !== 'panel');
  writeFileSync(log, tierOne.map(JSON.stringify).join('\n') + '\n');
  assert.equal(run(root, 'recover', task, ...approval).status, 0);
  const verify = sha => run(root, 'recovery-result', task, '--candidate', sha, '--result', 'passed',
    '--independent-reviewer', 'Fresh reviewer', '--lenses', 'correctness', '--evidence', 'Retry passed');
  assert.equal(verify(candidate).status, 1, 'unchanged approval HEAD is not a corrected candidate');
  writeFileSync(join(root, 'retry.js'), 'reviewed fix');
  assert.equal(spawnSync('git', ['-C', root, 'commit', '-qam', 'fix']).status, 0);
  const head = spawnSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  assert.equal(verify(head).status, 0);
});


test('a torn final line can be followed by one complete recovery verdict without losing history', () => {
  const { root, result } = recoveryFixture();
  assert.equal(run(root, 'recover', task, ...approval).status, 0);
  const journal = join(root, L.LEDGER_PATH);
  appendFileSync(journal, '{"type":"recovery-result","sta');
  const prefix = readFileSync(journal, 'utf8');
  const finished = result('--result', 'passed', ...validation);
  assert.equal(finished.status, 0, finished.stdout + finished.stderr);
  assert.ok(readFileSync(journal, 'utf8').startsWith(prefix));
  assert.equal(L.readLedger(root).filter(e => e.type === 'recovery-result').length, 1);
  assert.equal(L.stats(root).outcomes.fixed, 1);
});
