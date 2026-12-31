import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from './helpers/scratch.js';
import { join } from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { doctorCauses, doctorNotes } from '../scripts/doctor.js';

// F16/F31 (E2E 2026-12-19): `rsc doctor` printed two useful lines and then ~120 lines of raw JSON.
// After deleting one skill, «Harness health: unhealthy» was followed by JSON, and nothing said
// «ftd is missing → run this». The person gets the health, the causes with their fix, and the JSON
// only when they ask for it with --json (which programs already use).

const ROOT = new URL('..', import.meta.url).pathname;
const CLI = join(ROOT, 'scripts/rsc.js');
const env = { ...process.env, RSC_NO_UPDATE_CHECK: '1' };
const run = (cwd, args) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', input: '', env });
const ARGS = ['onboard', '--technical-level', 'technical', '--project-kind', 'software', '--goal', 'Small tasks API',
  '--software-scope', 'small', '--workflow', 'main', '--target', 'claude'];

function onboarded() {
  const cwd = mkdtempSync(join(tmpdir(), 'rsc-doctor-human-'));
  execFileSync('git', ['init', '-q'], { cwd });
  const id = /--accept-plan ([a-f0-9]{64})/.exec(run(cwd, ARGS).stdout)?.[1];
  assert.ok(id);
  assert.match(run(cwd, [...ARGS, '--accept-plan', id]).stdout, /RSC_ONBOARDING_READY/);
  return cwd;
}

test('a healthy harness: the health line, no JSON, and where the full report is', { timeout: 300000 }, () => {
  const cwd = onboarded();
  const out = run(cwd, ['doctor']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /^Harness health: healthy$/m);
  assert.doesNotMatch(out.stdout, /^\s*[{}]\s*$|"healthy":/m, 'no raw JSON without --json');
  assert.match(out.stdout, /npx @ericrisco\/rsc doctor --json/);
  assert.equal(JSON.parse(run(cwd, ['doctor', '--json']).stdout).healthy, true, '--json is unchanged');
});

test('a deleted skill: unhealthy, then one line naming it and the command that brings it back', { timeout: 300000 }, () => {
  const cwd = onboarded();
  rmSync(join(cwd, '.claude', 'skills', 'ftd'), { recursive: true, force: true });
  const out = run(cwd, ['doctor']);
  assert.equal(out.status, 1, 'the exit code still follows health');
  const lines = out.stdout.split('\n');
  assert.equal(lines[0], 'Harness health: unhealthy');
  // N06: pinned to the release this project declares, not whatever npm has today.
  const pinned = JSON.parse(readFileSync(join(cwd, '.rsc.json'), 'utf8')).catalogVersion;
  assert.match(pinned, /^\d+\.\d+\.\d+/);
  assert.equal(lines[1], `  - skill ftd is missing → run \`npx @ericrisco/rsc@${pinned} sync\``);
  assert.doesNotMatch(out.stdout, /"healthy":/);
  // R3-N02: the budget said «35 installed» with ftd gone. It counts what is on disk against what is expected.
  const budget = /Skill descriptions: .*\((\d+) of (\d+) installed, always in context\)/.exec(out.stdout);
  assert.ok(budget, out.stdout);
  assert.equal(Number(budget[1]), Number(budget[2]) - 1, 'one skill missing');
  // And the command it names is the one that works.
  run(cwd, ['sync']);
  assert.match(run(cwd, ['doctor']).stdout, /^Harness health: healthy$/m);
});

test('every reason healthy can be false has a cause line with a command', () => {
  const report = {
    healthy: false,
    hookWired: false,
    missing: [{ id: 'ftd', path: 'a', action: 'Run `npx @ericrisco/rsc sync` to restore this managed skill.' },
      { id: 'ftd', path: 'b', action: 'Run `npx @ericrisco/rsc sync` to restore this managed skill.' }],
    missingAgents: [{ id: 'developer', action: 'Run `npx @ericrisco/rsc sync` to restore this managed agent.' }],
    missingCommands: [{ id: 'learn', action: 'Run `npx @ericrisco/rsc sync` to restore this managed command.' }],
    opencodePluginsOutdated: [{ path: '.opencode/plugins/rsc-update.js', action: 'Run `npx @ericrisco/rsc@latest sync` to rewrite it.' }],
    invalidAgentTools: [{ id: 'reviewer', action: 'Claude requires native tool names. Run `rsc sync`; if edited, …' }],
  };
  const causes = doctorCauses(report);
  assert.deepEqual(causes.map((c) => c.summary), [
    'the hooks are not wired, or a hook script they name is missing',
    'skill ftd is missing',
    'agent developer is missing',
    'command learn is missing',
    'OpenCode cannot load .opencode/plugins/rsc-update.js',
    'agent reviewer lists tools Claude Code does not know',
  ]);
  for (const c of causes) assert.match(c.fix, /^npx @ericrisco\/rsc(@latest)? (sync|repair)$/, c.fix);
  const pinned = doctorCauses(report, { catalogVersion: '4.2.8' });
  assert.equal(pinned[1].fix, 'npx @ericrisco/rsc@4.2.8 sync');
  assert.equal(pinned[4].fix, 'npx @ericrisco/rsc@latest sync', 'an explicit @latest is kept');
  assert.equal(doctorCauses(report, { catalogVersion: '1.0; rm -rf ~' })[1].fix, 'npx @ericrisco/rsc sync', 'a version that is not a version is not printed');
  assert.deepEqual(doctorNotes({ optOutActions: { emoji: 'rsc emoji off', 'ftd-nudge': 'Create .rsc/.no-ftd-nudge' } }), [
    'The team turned off emoji in .rsc.json and it is still on here: run `npx @ericrisco/rsc emoji off`.',
    // Review round 2: it printed «run `npx @ericrisco/Create .rsc/.no-ftd-nudge`».
    'The team turned off ftd-nudge in .rsc.json and it is still on here: create the file `.rsc/.no-ftd-nudge`.',
  ]);
});

// E3 (mutation-testing round): a skill installed in two places counts as installed only when every copy
// is there — one copy gone is a skill missing for the assistant that reads it.
test('a skill with one of its two copies gone counts as missing: N-1 of N', { timeout: 300000 }, () => {
  const cwd = onboarded();
  const statePath = join(cwd, '.claude', 'skills', '.rsc-state.json');
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  const total = Object.keys(state.skills).length;
  state.skills.ftd.files.push(join(cwd, '.claude', 'skills-mirror', 'ftd'));
  writeFileSync(statePath, JSON.stringify(state, null, 2));
  const out = run(cwd, ['doctor']).stdout;
  assert.match(out, new RegExp(`\\(${total - 1} of ${total} installed, always in context\\)`), out);
});
