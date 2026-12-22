#!/usr/bin/env node
// rsc UserPromptSubmit payload (claude). Two texts with different lifetimes:
//   - the lane decisor, once per session. SessionStart injects the full rule (the `suggest` body)
//     at startup and again after every compaction, so repeating it each turn adds nothing new;
//   - the branch rule, every turn: it depends on the project state right now (open or closed
//     default branch, isolation), which can change in the middle of a session.
// What must not depend on prose is held by hooks: ftd-nudge, asdd-gate and branch-guard.
// Stdout is added to context for UserPromptSubmit, so a plain print is enough (no JSON needed).
//
// Invoked as `node userprompt-gate.mjs <projectRoot>` (not bash) so it runs on Windows too.
//   argv[2] = absolute project root
// Fail-open (never blocks a turn). Opt out per project with .rsc/.no-feature-gate.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { claimOnce, readHookInput, SDD_GATE_TEXT } from './hook-once.mjs';

const root = process.argv[2] || process.cwd();

// Opt-out: a project that does not want the always-on gate drops this marker file.
if (existsSync(join(root, '.rsc', '.no-feature-gate'))) process.exit(0);

// rsc wired in both user and project scope runs this once per scope, so the gate lands twice on
// every turn. `prompt_id` is unique per turn and identical across scopes, which makes the dedup
// exact — no time heuristic needed. Older Claude Code has no prompt_id: fall back to the prompt
// text, and if there is nothing to key on at all, emit (a duplicated gate beats a missing one).
const hook = readHookInput();
const turnKey = hook.prompt_id || (hook.prompt ? `p${hook.prompt.length}:${hook.prompt.slice(0, 64)}` : null);
if (hook.session_id && turnKey && !claimOnce(`up:${hook.session_id}:${turnKey}`)) process.exit(0);

// The branch rule depends on THIS project (open or closed default branch), so it is computed here and
// said right after the gate. trunk-policy.mjs is a sibling under .rsc/; without it, the safe default.
let rule = '- Default branch state unknown: ask before a code change where it goes.\n';
try {
  const { branchRuleLine } = await import(new URL('./trunk-policy.mjs', import.meta.url));
  rule = branchRuleLine(root, hook.cwd || root);
} catch { /* fail-open */ }
// No session id (older clients, no stdin) → emit it, as everywhere else in this file.
const firstTurn = !hook.session_id || claimOnce(`gate:${hook.session_id}`, { windowMs: Infinity });
process.stdout.write((firstTurn ? SDD_GATE_TEXT : '') + rule);
