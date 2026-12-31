// Is the default branch closed for the agent in this project? (team-safe-default, part A)
//
// The spec leaves the call to the agent, change by change: complex or in production → branches;
// simple (scripts, research, personal) → straight on the default branch. That is judgement, and
// constitution P1 sends judgement to the skills. This module is only the FLOOR: the signals anyone
// can count — there is CI, there is a deployment, there is a team — which are the spec's own examples
// of "complejo o con producción". No signal: the floor stays open and the skill decides. A signal: the
// floor closes, and if the project is in fact simple the way out is the person asking to unlock it.
//
// `.rsc/.no-trunk-guard` is that unlock: a PROJECT switch (it travels in `.rsc.json` optOuts), set
// when somebody asks the agent «desbloquea main».
//
// Standalone on purpose: copied next to `branch-guard.mjs` and `knowledge-sync.mjs` under `.rsc/`.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const UNLOCK = '.no-trunk-guard';
/** "Branches and PRs", chosen at install or with `rsc main lock`: closed whatever the signals say. */
export const LOCK = '.no-trunk-open';

const CI = ['.github/workflows', '.gitlab-ci.yml', '.circleci', 'azure-pipelines.yml', 'Jenkinsfile',
  'bitbucket-pipelines.yml', '.buildkite', '.travis.yml', '.woodpecker.yml', '.drone.yml'];
const DEPLOY = ['Dockerfile', 'docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml',
  'vercel.json', 'netlify.toml', 'fly.toml', 'render.yaml', 'railway.json', 'railway.toml', 'Procfile',
  'app.yaml', 'serverless.yml', 'wrangler.toml', 'k8s', 'helm', 'Chart.yaml'];
const TEAM_COMMITS = 50;

function gitOutput(root, args) {
  try {
    return execFileSync('git', args, { windowsHide: true, cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 4000 });
  } catch { return null; }
}

function git(root, args) {
  return gitOutput(root, args)?.trim() ?? null;
}

const present = (root, rel) => {
  const path = join(root, rel);
  if (!existsSync(path)) return false;
  try { return readdirSync(path).length > 0; } catch { return true; } // a file, not a folder
};

/** The countable reasons this project looks complex or in production. Empty = looks simple. */
export function trunkSignals(root) {
  const out = [];
  const ci = CI.find((rel) => present(root, rel));
  if (ci) out.push(`CI (${ci})`);
  const deploy = DEPLOY.find((rel) => present(root, rel));
  if (deploy) out.push(`deployment (${deploy})`);
  const authors = new Set((git(root, ['log', `-${TEAM_COMMITS}`, '--format=%ae']) || '').split('\n').filter(Boolean));
  if (authors.size >= 2) out.push(`team (${authors.size} people in the last ${TEAM_COMMITS} commits)`);
  return out;
}

/** The default branch's name: the remote's HEAD, else main/master, else null. */
export function defaultBranchName(root) {
  const head = git(root, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
  if (head) return head.replace(/^refs\/remotes\/origin\//, '');
  for (const b of ['main', 'master']) {
    if (git(root, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${b}`])) return b;
    if (git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${b}`])) return b;
  }
  return null;
}

/** `{ closed, reason, signals }` — reason: 'unlocked' | 'locked' | 'simple' | 'signals'. */
export function trunkPolicy(root) {
  if (existsSync(join(root, '.rsc', UNLOCK))) return { closed: false, reason: 'unlocked', signals: [] };
  if (existsSync(join(root, '.rsc', LOCK))) return { closed: true, reason: 'locked', signals: ['branches and PRs, decided for this project'] };
  const signals = trunkSignals(root);
  return signals.length ? { closed: true, reason: 'signals', signals } : { closed: false, reason: 'simple', signals };
}

export const trunkClosed = (root) => trunkPolicy(root).closed;

/**
 * The language for the notes rsc prints to a person: 'es' or 'en'. The profile's `language:`
 * frontmatter field when there is one, then the locale the assistant runs under, and English when
 * neither says. `RSC_LANG=es|en` overrides all three. One language per message: the team banner, the
 * rescue and relocation notes and the knowledge-sync notes all ask here, so they never mix (E2E
 * 2026-12-19, N05/N07).
 */
export function messageLanguage(root, env = process.env) {
  const forced = String(env.RSC_LANG || '').toLowerCase();
  if (forced === 'es' || forced === 'en') return forced;
  try {
    const profile = readFileSync(join(root, '02-DOCS', 'wiki', 'harness', 'user-profile.md'), 'utf8');
    const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(profile)?.[1] || '';
    const declared = /^(?:language|lang|idioma)\s*:\s*["']?([^"'\r\n]+)/mi.exec(front)?.[1]?.trim().toLowerCase();
    if (declared) return /^(es|spa|español|espanol|castellano|spanish)\b/.test(declared) ? 'es' : 'en';
  } catch { /* no profile: fall through to the locale */ }
  const locale = String(env.LC_ALL || env.LC_MESSAGES || env.LANG || '').toLowerCase();
  return /^es([_.-]|$)/.test(locale) ? 'es' : 'en';
}

function projectSettings(root) {
  try { return JSON.parse(readFileSync(join(root, '.rsc.json'), 'utf8')) || {}; }
  catch { return {}; }
}

export function isolationMode(root) {
  if (existsSync(join(root, '.rsc', '.no-worktree-isolation'))) return 'off';
  return projectSettings(root).isolation === 'always' ? 'always' : 'on';
}

// The main checkout and a linked checkout have different Git metadata layouts.
// Query Git so subdirectories, submodules and checkouts outside .worktrees/ work too.
export function isPrimaryCheckout(here) {
  // A submodule can have a single Git directory even inside a linked worktree.
  // Follow only Git's registered superprojects, never an arbitrary parent folder.
  const seen = new Set();
  while (!seen.has(here)) {
    seen.add(here);
    // Split raw lines: trimming the last one can point at a different superproject on POSIX.
    const paths = gitOutput(here, [
      'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--show-superproject-working-tree',
    ]);
    if (!paths) return seen.size > 1; // Outside Git, or an unresolved parent: keep the latter protected.
    const [own, common, parent] = paths.split(/\r?\n/);
    if (own !== common) return false;
    if (!parent) return true;
    here = parent;
  }
  return true; // A cycle cannot establish a linked checkout.
}

export function usesOrca(root) {
  return projectSettings(root).worktreeManager === 'orca' || Boolean(process.env.ORCA_WORKTREE_ID || process.env.ORCA_WORKSPACE_ID);
}

export function worktreeInstruction(root) {
  if (usesOrca(root)) {
    return 'Create the task checkout with `orca worktree create --name <task> --no-parent --base-branch origin/<trunk> --json` and use the path Orca returns after setup.';
  }
  return 'Create the task checkout with `git worktree add .worktrees/<task> -b feat/<task>` and work inside it. For a child repository, use `git -C <project> worktree add <workspace>/.worktrees/<task> -b feat/<task>` with an absolute destination.';
}

/**
 * The branch rule for THIS project, said every turn (2026-10-06, Eric): where the default branch is
 * open the agent works on it and never asks; where it is closed it asks once per task, before its
 * first code change — this branch, a new one, or unlocking — and never branches on its own.
 */
export function branchRuleLine(root, cwd = root) {
  if (isolationMode(root) === 'always') {
    if (isPrimaryCheckout(cwd)) return `- Isolation is always on. Keep the primary checkout for reading and pulling. ${worktreeInstruction(root)}\n`;
    return '- Isolation is always on. Make this task’s changes inside its linked worktree.\n';
  }
  const trunk = defaultBranchName(root) || 'main';
  const policy = trunkPolicy(root);
  if (!policy.closed) return `- Here "${trunk}" is OPEN: code changes go straight on it. Do not ask about branches.\n`;
  const here = git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const options = here && here !== trunk ? `this branch ("${here}"), a new branch, or unlock "${trunk}"` : `a new branch, or unlock "${trunk}"`;
  return `- Here "${trunk}" is CLOSED (${policy.signals.join(', ')}): once per task, before its first code change, ask: ${options}? The answer holds for that task. Never choose alone.\n`;
}
