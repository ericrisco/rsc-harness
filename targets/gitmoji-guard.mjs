#!/usr/bin/env node
// rsc Gitmoji guard (claude). Wired by targets/claude.js onto PreToolUse (matcher Bash)
// as `node ...` so it runs on every platform including Windows.
//   argv[2] = absolute project root   stdin = PreToolUse hook JSON
//
// Enforces one convention at the only deterministic moment it can be enforced: the
// commit is being written. Every commit message this harness produces carries a
// gitmoji (https://gitmoji.dev) — the intention of the change, visible in one glyph
// in `git log --oneline`, on top of the Conventional Commits grammar that already
// drives the semver bump. Prose in a skill asks; this hook decides.
//
// Accepted shapes (both are gitmoji-valid; the first is what `git-workflow` prescribes):
//   ✨ feat(api): add cursor paging
//   feat(api): ✨ add cursor paging
//
// Design (constitution P1/P2/P6/P7): deterministic, local-only, precise — it fires only
// on a `git commit` that carries its message inline, where the message can actually be
// read. Anything it cannot read with certainty (editor commit, -F file, --amend
// --no-edit, an unparseable command) is ALLOWED: a guard that guesses is a guard that
// gets turned off. Every deny names its recovery. Opt out with .rsc/.no-gitmoji.
//
// With .rsc/.no-emoji (`rsc emoji off`) the guard turns around: it no longer asks for a gitmoji and
// refuses an inline commit that carries one. It wins over .no-gitmoji: that file turns the convention
// off, not the ban on emoji.
import { fileURLToPath } from 'node:url';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

// The official gitmoji set (gitmoji.dev/api/gitmojis), as data: [emoji, code, semver, meaning].
// A table, not a chain of ifs — so a test can iterate it and the reference doc can be
// checked against it instead of drifting apart in prose.
export const GITMOJIS = [
  ['🎨', ':art:', null, "Improve structure / format of the code."],
  ['⚡️', ':zap:', 'patch', "Improve performance."],
  ['🔥', ':fire:', null, "Remove code or files."],
  ['🐛', ':bug:', 'patch', "Fix a bug."],
  ['🚑️', ':ambulance:', 'patch', "Critical hotfix."],
  ['✨', ':sparkles:', 'minor', "Introduce new features."],
  ['📝', ':memo:', null, "Add or update documentation."],
  ['🚀', ':rocket:', null, "Deploy stuff."],
  ['💄', ':lipstick:', 'patch', "Add or update the UI and style files."],
  ['🎉', ':tada:', null, "Begin a project."],
  ['✅', ':white_check_mark:', null, "Add, update, or pass tests."],
  ['🔒️', ':lock:', 'patch', "Fix security or privacy issues."],
  ['🔐', ':closed_lock_with_key:', null, "Add or update secrets."],
  ['🔖', ':bookmark:', null, "Release / Version tags."],
  ['🚨', ':rotating_light:', null, "Fix compiler / linter warnings."],
  ['🚧', ':construction:', null, "Work in progress."],
  ['💚', ':green_heart:', null, "Fix CI Build."],
  ['⬇️', ':arrow_down:', 'patch', "Downgrade dependencies."],
  ['⬆️', ':arrow_up:', 'patch', "Upgrade dependencies."],
  ['📌', ':pushpin:', 'patch', "Pin dependencies to specific versions."],
  ['👷', ':construction_worker:', null, "Add or update CI build system."],
  ['📈', ':chart_with_upwards_trend:', 'patch', "Add or update analytics or track code."],
  ['♻️', ':recycle:', null, "Refactor code."],
  ['➕', ':heavy_plus_sign:', 'patch', "Add a dependency."],
  ['➖', ':heavy_minus_sign:', 'patch', "Remove a dependency."],
  ['🔧', ':wrench:', 'patch', "Add or update configuration files."],
  ['🔨', ':hammer:', null, "Add or update development scripts."],
  ['🌐', ':globe_with_meridians:', 'patch', "Internationalization and localization."],
  ['✏️', ':pencil2:', 'patch', "Fix typos."],
  ['💩', ':poop:', null, "Write bad code that needs to be improved."],
  ['⏪️', ':rewind:', 'patch', "Revert changes."],
  ['🔀', ':twisted_rightwards_arrows:', null, "Merge branches."],
  ['📦️', ':package:', 'patch', "Add or update compiled files or packages."],
  ['👽️', ':alien:', 'patch', "Update code due to external API changes."],
  ['🚚', ':truck:', null, "Move or rename resources (e.g.: files, paths, routes)."],
  ['📄', ':page_facing_up:', null, "Add or update license."],
  ['💥', ':boom:', 'major', "Introduce breaking changes."],
  ['🍱', ':bento:', 'patch', "Add or update assets."],
  ['♿️', ':wheelchair:', 'patch', "Improve accessibility."],
  ['💡', ':bulb:', null, "Add or update comments in source code."],
  ['🍻', ':beers:', null, "Write code drunkenly."],
  ['💬', ':speech_balloon:', 'patch', "Add or update text and literals."],
  ['🗃️', ':card_file_box:', 'patch', "Perform database related changes."],
  ['🔊', ':loud_sound:', null, "Add or update logs."],
  ['🔇', ':mute:', null, "Remove logs."],
  ['👥', ':busts_in_silhouette:', null, "Add or update contributor(s)."],
  ['🚸', ':children_crossing:', 'patch', "Improve user experience / usability."],
  ['🏗️', ':building_construction:', null, "Make architectural changes."],
  ['📱', ':iphone:', 'patch', "Work on responsive design."],
  ['🤡', ':clown_face:', null, "Mock things."],
  ['🥚', ':egg:', 'patch', "Add or update an easter egg."],
  ['🙈', ':see_no_evil:', null, "Add or update a .gitignore file."],
  ['📸', ':camera_flash:', null, "Add or update snapshots."],
  ['⚗️', ':alembic:', 'patch', "Perform experiments."],
  ['🔍️', ':mag:', 'patch', "Improve SEO."],
  ['🏷️', ':label:', 'patch', "Add or update types."],
  ['🌱', ':seedling:', null, "Add or update seed files."],
  ['🚩', ':triangular_flag_on_post:', 'patch', "Add, update, or remove feature flags."],
  ['🥅', ':goal_net:', 'patch', "Catch errors."],
  ['💫', ':dizzy:', 'patch', "Add or update animations and transitions."],
  ['🗑️', ':wastebasket:', 'patch', "Deprecate code that needs to be cleaned up."],
  ['🛂', ':passport_control:', 'patch', "Work on code related to authorization, roles and permissions."],
  ['🩹', ':adhesive_bandage:', 'patch', "Simple fix for a non-critical issue."],
  ['🧐', ':monocle_face:', null, "Data exploration/inspection."],
  ['⚰️', ':coffin:', null, "Remove dead code."],
  ['🧪', ':test_tube:', null, "Add a failing test."],
  ['👔', ':necktie:', 'patch', "Add or update business logic."],
  ['🩺', ':stethoscope:', null, "Add or update healthcheck."],
  ['🧱', ':bricks:', null, "Infrastructure related changes."],
  ['🧑‍💻', ':technologist:', null, "Improve developer experience."],
  ['💸', ':money_with_wings:', null, "Add sponsorships or money related infrastructure."],
  ['🧵', ':thread:', null, "Add or update code related to multithreading or concurrency."],
  ['🦺', ':safety_vest:', null, "Add or update code related to validation."],
  ['✈️', ':airplane:', null, "Improve offline support."],
  ['🦖', ':t-rex:', null, "Code that adds backwards compatibility."],];

// Some official gitmojis carry U+FE0F (⚡️, 🔒️, 🗑️ …). A human typing the bare
// code point means the same emoji, so compare with the variation selector stripped —
// otherwise the guard would reject a correct commit over an invisible byte.
const bare = (s) => s.replace(/️/g, '');
export const EMOJI_SET = new Set(GITMOJIS.map(([e]) => bare(e)));
export const CODE_SET = new Set(GITMOJIS.map(([, c]) => c));

// git's own functional prefixes: these messages are consumed by `rebase --autosquash`,
// not read by humans, and the final message is the target commit's. Nothing to enforce.
const GIT_MAGIC = /^(fixup|squash|amend)!/;
// A Conventional Commits header, optionally present before the emoji.
const CONVENTIONAL = /^[a-zA-Z]+(\([^)\n]*\))?!?:\s*/;

// Does this subject line open with a gitmoji — either before the conventional prefix
// or immediately after it? An emoji buried mid-sentence is not an intention marker.
export function hasGitmoji(message) {
  const subject = String(message ?? '').split(/\r?\n/, 1)[0].trim();
  if (!subject) return false;
  if (GIT_MAGIC.test(subject)) return true;
  const candidates = [subject, subject.replace(CONVENTIONAL, '')];
  for (const c of candidates) {
    const head = bare(c);
    for (const e of EMOJI_SET) if (head.startsWith(e)) return true;
    const code = head.match(/^:[a-z0-9_+-]+:/);
    if (code && CODE_SET.has(code[0])) return true;
  }
  return false;
}

// ---- reading the message out of a shell command --------------------------------
// Shell is not parseable in a regex and we do not pretend otherwise: this recognizes
// the forms an agent or a human actually types, and returns null ("cannot tell") for
// everything else so the caller allows it.

const COMMIT = /\bgit\b(?:\s+-{1,2}\S+(?:\s+\S+)?)*\s+commit\b/;
const NO_MESSAGE_TO_READ = /(?:^|\s)(?:-F|--file|--template|-C\s+\S*HEAD|--reuse-message|--reedit-message)\b/;
const AMEND_NO_EDIT = /--no-edit\b/;
const HAS_INLINE_M = /(?:^|\s)(?:-[a-zA-Z]*m|--message)(?:=|\s|$)/;
// `git` must be the command being RUN, not text inside someone else's argument —
// otherwise `echo "git commit -m x"` or `grep "git commit -m"` gets denied, and a guard
// that blocks the discussion of commits is exactly the kind that gets switched off.
const RUNS_GIT = /^\s*(?:(?:sudo|env|command|exec|nohup)\s+|[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*git\b/;

// A commit handed to a shell as a string (`bash -c "git commit -m …"`, `eval …`) is read inside
// that string (E2E defect 15). shell-unwrap.mjs is a sibling under `.rsc/`; without it, as before.
const SH = await import(new URL('./shell-unwrap.mjs', import.meta.url)).catch(() => null);
// What counts as a symbol with emoji off lives in one place, a sibling (also read by the CLI output).
const EP = await import(new URL('./emoji-policy.mjs', import.meta.url)).catch(() => null);

const SEPARATORS = /&&|\|\||[;\n]/;

// Is this segment a `git commit` that carries its message inline and readably?
function readableCommit(segment) {
  return RUNS_GIT.test(segment)
    && COMMIT.test(segment)
    && HAS_INLINE_M.test(segment)
    && !NO_MESSAGE_TO_READ.test(segment)
    && !AMEND_NO_EDIT.test(segment);
}

// `-m "$(cat <<'EOF' … EOF)"` — the multi-line form. The heredoc body IS the message,
// and it may contain && or ; so it must be lifted out before any splitting.
function heredocBody(command) {
  const m = command.match(/<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?\r?\n([\s\S]*?)\r?\n[ \t]*\1\b/);
  return m ? m[2] : null;
}

// -m/--message value, quoted or bare.
// Every -m is a paragraph of the message; the first one is the subject. `full` joins them all.
function inlineMessage(segment, full) {
  const found = [...segment.matchAll(/(?:^|\s)(?:-[a-zA-Z]*m|--message)(?:=|\s+)("([^"]*)"|'([^']*)'|([^\s'"][^\s]*))/g)]
    .map((m) => m[2] ?? m[3] ?? m[4] ?? '');
  if (!found.length) return null;
  return full ? found.join('\n\n') : found[0];
}

// Every commit message this command would write, or null when nothing is checkable.
// `full`: the whole message (every -m, the whole heredoc body) instead of its subject line. The emoji
// ban reads all of it; the gitmoji rule only ever judges the subject.
export function commitMessages(command, { full = false } = {}) {
  const cmd = String(command ?? '');
  if (!COMMIT.test(cmd)) return [];
  const inner = SH ? SH.innerScripts(cmd) : [];
  if (!inner.length) return directMessages(cmd, full);
  // The wrapped strings are read on their own; the rest of the chain without them, so a commit is
  // never read twice (once naively through the quotes, once unwrapped).
  const rest = SH.segments(SH.withoutHeredocs(cmd)).filter((seg) => SH.unwrap(seg)?.inner === undefined).join('\n');
  return [...directMessages(rest, full), ...inner.flatMap((c) => commitMessages(c, { full }))];
}

// Split a command line at && || ; and newlines, except inside quotes: a message with a body is one
// argument, and its blank lines are not the end of the command.
function commandSegments(cmd) {
  const out = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) { if (ch === quote) quote = null; cur += ch; continue; }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    const two = cmd.slice(i, i + 2);
    if (two === '&&' || two === '||') { out.push(cur); cur = ''; i++; continue; }
    if (ch === ';' || ch === '\n') { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out;
}

function directMessages(cmd, full) {

  // The heredoc form must be handled before any splitting: its body is the message and
  // may legitimately contain && or ;. The command that owns it is whatever runs just
  // before the `<<`.
  const hIdx = cmd.search(/<<-?\s*['"]?[A-Za-z_]/);
  if (hIdx !== -1) {
    const owner = cmd.slice(0, hIdx).split(SEPARATORS).pop() || '';
    if (!readableCommit(owner)) return [];
    const body = heredocBody(cmd);
    if (body === null) return [];
    const first = body.split(/\r?\n/).find((l) => l.trim() !== '');
    return first === undefined ? [] : [full ? body.replace(/^\s*\r?\n/, '') : first];
  }

  const out = [];
  // Quote-aware only for the emoji ban (which reads whole messages); the gitmoji rule keeps the
  // plain split it always had, so with emoji on every decision is the one it always was.
  for (const segment of full ? commandSegments(cmd) : cmd.split(SEPARATORS)) {
    if (!readableCommit(segment)) continue;
    const msg = inlineMessage(segment, full);
    if (msg === null) continue;                       // editor commit — cannot read it here
    if (/^\$/.test(msg.trim())) continue;             // a variable/substitution, not a literal
    out.push(msg);
  }
  return out;
}

// Keep a here-string opaque while the command reader finds the owning -m.
// Quotes, separators and command-looking lines in the body are ordinary text.
function powerShellCommitMessages(command, full) {
  if (!/@['"]/.test(command)) return commitMessages(command, { full });
  let marker = '__RSC_MESSAGE_';
  while (command.includes(marker)) marker += '_';
  const bodies = [];
  const literals = /@(['"])[ \t]*\r?\n([\s\S]*?)^\1@|<#[\s\S]*?(?:#>|(?![\s\S]))|(?<![^\s;|&(){}])#[^\r\n]*|'(?:''|[^'])*'|"(?:(?:`[\s\S])|""|[^"`])*"|`[\s\S]/gm;
  const masked = command.replace(literals, (literal, quote, body) => {
    if (literal.startsWith('#') || literal.startsWith('<#')) return ' ';
    if (!quote) return literal;
    const text = body.replace(/\r?\n$/, '').replace(/^(?:[ \t]*\r?\n)+/, '');
    const subject = text.split(/\r?\n/, 1)[0];
    // The existing reader leaves an interpolated subject to the shell.
    const prefix = subject.trimStart().replace(CONVENTIONAL, '');
    if (!full && quote === '"' && /^\$(?:[\p{L}\p{N}_?^$]|\{|\()/u.test(prefix)) return '$rscUnknownSubject';
    const index = bodies.push(text) - 1;
    return marker + index + '__';
  });
  const placeholder = new RegExp(marker + '(\\d+)__', 'g');
  // Read whole, quote-aware segments. The caller checks only the first line in gitmoji mode.
  return commitMessages(masked, { full: true }).map(message =>
    message.replace(placeholder, (_, index) => bodies[Number(index)]).replace(/^(?:[ \t]*\r?\n)+/, ''));
}

// ---- the deny message (P6: the recovery lives inside the refusal) ---------------

export const SUGGESTIONS = [
  ['feat', '✨'], ['fix', '🐛'], ['docs', '📝'], ['refactor', '♻️'], ['test', '✅'],
  ['perf', '⚡️'], ['chore', '🔧'], ['ci', '👷'], ['style', '🎨'], ['revert', '⏪️'],
];

// Any symbol or :shortcode: anywhere in the whole message — with emoji off, none may be there.
const SHORTCODE = /(?:^|\s):[a-z0-9_+-]{2,}:(?=\s|$)/m;
export const hasEmoji = (message) => (EP?.hasSymbol(message ?? '') ?? false) || SHORTCODE.test(String(message ?? ''));

export function denyEmojiMessage(message) {
  const subject = String(message ?? '').split(/\r?\n/, 1)[0].trim();
  const clean = (EP?.stripSymbols(subject) ?? subject).replace(/(?:^|\s):[a-z0-9_+-]{2,}:(?=\s|$)/g, ' ').replace(/\s+/g, ' ').trim();
  return [
    'This commit message carries an emoji.',
    'Emoji are off in this project (.rsc/.no-emoji): a commit says what changed in words, as Conventional Commits does: type(scope): subject.',
    `Recover: re-run the commit without the emoji or the :shortcode: — \`${clean || '<type>(<scope>): <subject>'}\`. To allow emoji again, run \`rsc emoji on\`.`,
  ].join('\n');
}

export function denyMessage(message) {
  const subject = String(message ?? '').split(/\r?\n/, 1)[0].trim();
  const type = subject.match(/^([a-zA-Z]+)(\([^)\n]*\))?!?:/)?.[1]?.toLowerCase();
  const hit = SUGGESTIONS.find(([t]) => t === type);
  const rewrite = hit
    ? `${hit[1]} ${subject}`
    : `${SUGGESTIONS.find(([t]) => t === 'chore')[1]} ${subject || '<type>(<scope>): <subject>'}`;
  return [
    `This commit message has no gitmoji: "${subject}".`,
    'Every commit in this project opens with a gitmoji (gitmoji.dev) before the Conventional Commits header — the intention of the change, readable in one glyph in `git log --oneline`.',
    `Recover: re-run the commit with the emoji in front — \`${rewrite}\` — picking the gitmoji that matches the intention (✨ feature · 🐛 fix · 📝 docs · ♻️ refactor · ✅ tests · ⚡️ perf · 🔧 config · 👷 CI · 💥 breaking · 🔖 release). The full table is in the \`git-workflow\` skill (references/gitmoji.md). To turn this guard off for this project, create .rsc/.no-gitmoji.`,
  ].join('\n');
}

// ---- hook entrypoint -----------------------------------------------------------
// Skipped when imported by a test (P2: the mechanism is testable without a subprocess).
/**
 * "Was this file run directly?" — the same question `clone-bootstrap.mjs` answers, and the same two
 * traps, so the same answer. Written out here rather than imported because hooks are materialized
 * file by file under `.rsc/`: an import would be a second file to copy for six lines.
 *
 *   `process.argv[1]` MAY NOT EXIST. Under `node -e`, `--input-type=module` or the REPL there is no
 *   script path, and `pathToFileURL(undefined)` throws — at module load, so merely IMPORTING this
 *   file takes the importer down with it. A module that cannot be imported is a module nobody can
 *   build a tool on top of, and people do exactly that with this package.
 *
 *   SYMLINKS MAKE THE TWO SIDES DISAGREE. `import.meta.url` is what the loader resolved (symlinks
 *   RESOLVED); `process.argv[1]` is the raw string the client passed (symlinks INTACT). One
 *   symlinked component — `/tmp` and `/var` on macOS, or an ordinary `~/code -> /Volumes/…` — and a
 *   string compare says "no", the main block never runs, node exits 0 having printed nothing, and
 *   the hook becomes a silent no-op that `doctor` still reports as wired.
 */
function isMainModule(metaUrl) {
  const invoked = process.argv[1];
  if (!invoked) return false;
  const self = fileURLToPath(metaUrl);
  try {
    return realpathSync(self) === realpathSync(invoked);
  } catch {
    return self === invoked;
  }
}

if (isMainModule(import.meta.url)) {
  const root = process.argv[2] || process.cwd();
  const allow = () => process.exit(0);

  const emojiOff = existsSync(join(root, '.rsc', '.no-emoji'));
  if (!emojiOff && existsSync(join(root, '.rsc', '.no-gitmoji'))) allow();

  let input = {};
  try { input = JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch { allow(); }
  const tool = input.tool_name || input.toolName;
  if (!['Bash', 'PowerShell'].includes(tool)) allow();
  const command = input.tool_input?.command || input.toolInput?.command || '';
  if (typeof command !== 'string' || !command) allow();

  let offender = null;
  try {
    const messages = tool === 'PowerShell' ? powerShellCommitMessages(command, emojiOff) : commitMessages(command, { full: emojiOff });
    offender = messages.find((m) => (emojiOff ? hasEmoji(m) : !hasGitmoji(m))) ?? null;
  } catch { allow(); } // any parsing surprise → allow (fail open, by design)
  if (offender === null) allow();

  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: emojiOff ? denyEmojiMessage(offender) : denyMessage(offender),
    },
  }));
  process.exit(0);
}
