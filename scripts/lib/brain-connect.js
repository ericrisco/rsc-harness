// Moving a project's wiki to an RSC Brain and back (`rsc brain connect|disconnect`), and signing in.
//
// The order is the whole point: the files go up, every one is read back from the server and compared
// byte for byte, and only then does git stop carrying them. A step that fails leaves git as it was.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import {
  BrainError, brainClient, haveCredential, isBrainSlug, normalizeUrl, rawRequest, saveCredential, tokensOf,
} from '../../targets/brain-client.mjs';
import { pathProblem } from '../../targets/brain-codec.mjs';
import { WIKI, accepted, clean, connection, declared, ignorePath, newState, readState, status, sync, verifyCopy, writeState } from '../../targets/brain-store.mjs';
import { installBrainRuntime } from '../../targets/knowledge-wiring.js';
import { BRAIN_BLOCK_END, BRAIN_BLOCK_START, blockLink, stripBrainBlock } from './brain-ignore.js';
import { readManifest, writeManifest } from './manifest-file.js';

const git = (cwd, args, input) => {
  try { return execFileSync('git', args, { cwd, input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] }); } catch { return null; }
};

// ------------------------------------------------------------------ signing in

const same = (a, b) => { const x = Buffer.from(String(a)); const y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };

function openBrowser(url) {
  if (process.env.RSC_NO_BROWSER) return; // a machine without a screen, or a test: the address is printed
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : ['xdg-open', [url]];
  try { spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).on('error', () => {}).unref(); } catch { /* the address is printed too */ }
}

const PAGE = (text) => `<!doctype html><meta charset="utf-8"><title>RSC</title><body style="font:18px system-ui;max-width:32em;margin:20vh auto;padding:0 1em"><p>${text}</p>`;

/** Sign in through the browser (OAuth with PKCE, answered on this machine). No password passes through here. */
export async function browserLogin(server, { env = process.env, say = () => {}, launch = openBrowser, waitMs = 300_000 } = {}) {
  const url = normalizeUrl(server);
  const meta = await rawRequest(url, '/.well-known/oauth-authorization-server', { timeout: 15_000 });
  // The server says who it is. If it is another address, the key would belong to that one.
  if (!meta.issuer) throw new Error('Este Brain todavía no tiene puesta su dirección pública. Ponla en sus ajustes, o entra con una llave: rsc brain login --token-stdin');
  if (meta.issuer !== url) throw new Error(`Este Brain se llama a sí mismo ${clean(meta.issuer)}. Usa esa dirección.`);
  const state = randomBytes(24).toString('base64url');
  const verifier = randomBytes(48).toString('base64url');
  let settle; let fail;
  const answer = new Promise((ok, no) => { settle = ok; fail = no; });
  const listener = createServer((req, res) => {
    const q = new URL(req.url, 'http://127.0.0.1');
    const end = (code, text) => { res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', connection: 'close' }); res.end(PAGE(text)); };
    if (req.method !== 'GET' || q.pathname !== '/callback' || !same(q.searchParams.get('state') ?? '', state)) return end(404, 'Aquí no hay nada.');
    const iss = q.searchParams.get('iss');
    if (iss && iss !== url) { end(400, 'La respuesta viene de otro servidor.'); return fail(new Error('La respuesta de acceso viene de otro servidor.')); }
    const code = q.searchParams.get('code');
    if (!code) { end(200, 'No se ha dado permiso. Puedes cerrar esta página.'); return fail(new Error('No se ha dado permiso en el navegador.')); }
    end(200, 'Listo. Ya puedes cerrar esta página y volver a tu asistente.');
    return settle(code);
  });
  await new Promise((ok, no) => { listener.once('error', no); listener.listen(0, '127.0.0.1', ok); });
  const timer = setTimeout(() => fail(new Error('Nadie ha contestado en el navegador. Prueba otra vez: rsc brain login')), waitMs);
  try {
    const redirect = `http://127.0.0.1:${listener.address().port}/callback`;
    const { client_id: clientId } = await rawRequest(url, '/oauth/register', {
      method: 'POST',
      body: { client_name: 'RSC Harness', redirect_uris: [redirect], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] },
    });
    const page = `${url}/oauth/authorize?${new URLSearchParams({
      response_type: 'code', client_id: clientId, redirect_uri: redirect, state, scope: 'brain:read brain:write', resource: `${url}/mcp`,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    })}`;
    say(`Abre esta dirección en el navegador y da permiso de lectura y escritura:\n  ${page}`);
    launch(page);
    const code = await answer;
    const t = await rawRequest(url, '/oauth/token', { method: 'POST', form: { grant_type: 'authorization_code', code, redirect_uri: redirect, client_id: clientId, code_verifier: verifier, resource: `${url}/mcp` } });
    await saveCredential(url, { kind: 'oauth', clientId, ...tokensOf(t) }, env);
  } finally { clearTimeout(timer); listener.close(); listener.closeAllConnections?.(); }
  return url;
}

/** Keep a token made in Brain, after checking that this server accepts it. */
export async function tokenLogin(server, token, { env = process.env } = {}) {
  const url = normalizeUrl(server);
  const value = String(token || '').trim();
  if (!/^[\x21-\x7e]{16,4096}$/.test(value)) throw new Error('Eso no parece una llave de Brain.');
  await serverCheck(() => rawRequest(url, '/v1/me', { token: value, timeout: 15_000 }), url);
  await saveCredential(url, { kind: 'token', token: value }, env);
  return url;
}

async function serverCheck(ask, url) {
  try { return await ask(); } catch (e) {
    if (e instanceof BrainError && e.status === 404) throw new Error(`En ${url} no hay un RSC Brain 0.8.0 o posterior. Actualiza el servidor y prueba otra vez.`);
    throw e;
  }
}

// ------------------------------------------------------------------ git lets go, git takes back

const anyCase = (name) => name.replace(/[a-z]/g, (c) => `[${c.toUpperCase()}${c}]`);

const ignoreText = ({ url, brain }, stays, keeps) => [
  BRAIN_BLOCK_START,
  `# The wiki of this project lives in RSC Brain: ${url} (${brain}).`,
  '# To get its documents: npx @ericrisco/rsc@latest brain connect',
  ...(keeps ? [] : [
    `/${WIKI}**/*.md`,
    // What the brain never takes, by the same rules as `pathProblem`: hidden files and files for the assistants.
    `!/${WIKI}**/.*.md`, `!/${WIKI}**/.*/**/*.md`,
    ...['agents', 'claude', 'gemini', 'skill'].flatMap((n) => [`!/${WIKI}**/${anyCase(n)}.md`, `!/${WIKI}**/${anyCase(n)}.*.md`]),
    // The plan is the installer's and stays in git. The profile is personal: it is in neither.
    ...[...new Set(['harness/installation-plan.md', ...stays])].sort().map(ignorePath).filter(Boolean),
  ]),
  BRAIN_BLOCK_END,
];

const inGit = (cwd) => git(cwd, ['rev-parse', '--is-inside-work-tree'])?.trim() === 'true';

function writeBlock(cwd, link, stays, keeps = false) {
  if (!inGit(cwd)) return;
  const file = join(cwd, '.gitignore');
  const before = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const eol = before.includes('\r\n') ? '\r\n' : '\n';
  const rest = stripBrainBlock(before).replace(/[\r\n]+$/, '');
  writeFileSync(file, `${rest}${rest ? eol + eol : ''}${ignoreText(link, stays, keeps).join(eol)}${eol}`);
}

const trackedDocs = (cwd) => (git(cwd, ['ls-files', '-z', '--', WIKI]) || '').split('\0').filter((p) => p.endsWith('.md'));

/** Git lets go of what was read back from the server and compared, by name, and of nothing else. */
function letGo(cwd, same) {
  const safe = new Set(same.map((p) => `${WIKI}${p}`.normalize('NFC')));
  const tracked = trackedDocs(cwd).filter((p) => safe.has(p.normalize('NFC')));
  for (let i = 0; i < tracked.length; i += 200) {
    if (git(cwd, ['--literal-pathspecs', 'rm', '-q', '-f', '--cached', '--', ...tracked.slice(i, i + 200)]) === null) throw new Error('git no ha podido soltar los documentos del wiki. No se ha perdido nada: siguen en el disco y en Brain.');
  }
  git(cwd, ['add', '--', '.gitignore', '.rsc.json']);
  return tracked.length;
}

function takeBack(cwd) {
  const file = join(cwd, '.gitignore');
  if (existsSync(file)) {
    const before = readFileSync(file, 'utf8');
    const after = stripBrainBlock(before);
    if (after !== before) { if (after.trim()) writeFileSync(file, after); else rmSync(file); }
  }
  if (!inGit(cwd)) return;
  git(cwd, ['add', '-A', '--', '.gitignore']);
  git(cwd, ['add', '--', WIKI]);
}

// ------------------------------------------------------------------ connect, disconnect

async function settleDown(cwd, opts, say) {
  let last = null;
  for (let i = 0; i < 4; i++) {
    const r = await sync(cwd, { wait: 60_000, patience: 180_000, recheck: true, ...opts });
    if (!r) throw new Error('Hay otra sincronización en marcha. Prueba en un momento.');
    if (r.error) throw r.error instanceof Error ? r.error : new Error(String(r.error));
    if (!r.pending || r.pending === last) return;
    last = r.pending;
    say(`Quedan ${r.pending} por subir.`);
  }
}

/** Which brain: the one asked for, the one the project names, or the only one this person can reach. */
export async function chooseBrain({ url, brain, env, pick }) {
  if (brain) return brain;
  const all = await brainClient({ url, brain: 'x', env }).brains();
  if (!all.length) throw new Error(`Todavía no tienes ningún cerebro en ${url}. Crea uno en la web y vuelve.`);
  if (all.length === 1) return all[0].slug;
  const picked = pick ? await pick(all) : null;
  if (picked) return picked;
  throw new Error(`Di en cuál con --brain. Puedes entrar en: ${all.map((b) => clean(b.slug)).join(', ')}`);
}

/**
 * Move this project's wiki to a brain. Safe to run again: it continues where it was. Returns
 * `{ url, brain, files, verified, untracked, stays, conflicts, waiting, readOnly, decoupled }`.
 */
export async function connect({ cwd = process.cwd(), url: given, brain: wanted, keepGit, move = false, env = process.env, say = () => {}, signIn, pick, refresh, sync: syncOpts = {} } = {}) {
  const manifest = readManifest(cwd);
  if (!manifest) throw new Error('Aquí no hay un harness instalado (falta .rsc.json). Instálalo primero: npx @ericrisco/rsc@latest onboard');
  const was = declared(cwd) || lostLink(cwd);
  const address = given || was?.url;
  if (!address) throw new Error('Di la dirección de tu Brain: rsc brain connect https://brain.ejemplo.com');
  const url = normalizeUrl(address);
  if (wanted && !isBrainSlug(wanted)) throw new Error('El nombre del cerebro no es válido: minúsculas, números y guiones.');
  // The same brain as the state already here: a declaration that was lost and comes back keeps what was in sync.
  const old = accepted(cwd);
  const live = connection(cwd) || (was && !declared(cwd) && old?.url === was.url && old.brain === was.brain ? was : null);
  if (!haveCredential(url, env)) {
    if (!signIn) throw new Error(`No hay sesión para ${url}. Entra con: rsc brain login ${url}`);
    await signIn(url);
  }
  const brain = await serverCheck(() => chooseBrain({ url, brain: wanted || (was?.url === url ? was.brain : null), env, pick }), url);
  // Not only the project's word counts: a pull can change the address, and connecting would send the wiki there.
  if (old && (old.url !== url || old.brain !== brain) && !move) throw new Error(`Esta copia está conectada a «${old.brain}» en ${old.url}. Conectarla a «${brain}» en ${url} enviaría el wiki allí. Si es lo que quieres: rsc brain connect ${url} --brain ${brain} --move`);
  const client = brainClient({ url, brain, env, patience: 30_000 });
  try { await client.info(); } catch (e) {
    if (e.status === 404) throw new Error(`En ${url} no hay ningún cerebro «${brain}» al que puedas entrar.`);
    throw e;
  }

  const link = { store: 'brain', url, brain };
  const keeps = keepGit ?? manifest.knowledge?.keepGit ?? false;
  const fresh = move || !live || live.url !== url || live.brain !== brain;
  const ignoreFile = join(cwd, '.gitignore');
  const ignoreBefore = existsSync(ignoreFile) ? readFileSync(ignoreFile, 'utf8') : null;
  writeManifest(cwd, { ...manifest, knowledge: { ...link, ...(keeps ? { keepGit: true } : {}) } });
  if (fresh) { setAside(cwd); writeState(cwd, newState(url, brain)); }
  let check;
  try {
    // First of all: what comes down from the brain is private, and git must not see it as something new to add.
    // What git already keeps it goes on keeping until every document has been checked.
    writeBlock(cwd, link, [], keeps);
    installBrainRuntime(cwd);
    say(`Sincronizando 02-DOCS/wiki/ con «${brain}»…`);
    await settleDown(cwd, { env, ...syncOpts }, say);
    say('Leyendo todo de vuelta para compararlo byte a byte…');
    check = await verifyCopy(cwd, { env });
    await refresh?.();
  } catch (e) {
    // Nothing was decoupled. A first connection that fails leaves the project as it found it; what went up stays there.
    if (fresh && !was) {
      writeManifest(cwd, manifest);
      setAside(cwd);
      if (ignoreBefore === null) rmSync(ignoreFile, { force: true }); else writeFileSync(ignoreFile, ignoreBefore);
    }
    throw e;
  }
  // Said below, once.
  const state = readState(cwd);
  writeState(cwd, { ...state, notices: [] });
  const now = status(cwd);
  const stays = [...new Set([...now.pending, ...now.waiting, ...Object.keys(now.skipped), ...Object.keys(now.refused), ...check.different])].sort();
  const same = new Set(check.same.map((p) => p.normalize('NFC')));
  for (const p of trackedDocs(cwd).map((x) => x.slice(WIKI.length))) if (!same.has(p.normalize('NFC')) && !pathProblem(p) && !stays.some((x) => x.normalize('NFC') === p.normalize('NFC'))) stays.push(p);
  const result = { url, brain, files: now.files, verified: check.same.length, stays, reasons: { ...now.skipped, ...now.refused }, conflicts: now.conflicts, waiting: now.waiting, readOnly: now.readOnly, untracked: 0, decoupled: false, keepGit: keeps };
  // Two versions of one file are waiting for a person: git keeps its copy until they choose.
  if (keeps || now.conflicts.length) return result;
  if (!inGit(cwd)) return result;
  writeBlock(cwd, link, stays);
  result.untracked = letGo(cwd, check.same);
  result.decoupled = true;
  return result;
}

/** The connection `.gitignore` still names when `.rsc.json` has lost it. */
export function lostLink(cwd) {
  if (declared(cwd)) return null;
  try { return blockLink(readFileSync(join(cwd, '.gitignore'), 'utf8')); } catch { return null; }
}

/** The sync state leaves, but not the copies somebody may still need (conflicts, replaced, retired). */
function setAside(cwd) {
  const dir = join(cwd, '.rsc', 'brain');
  if (!existsSync(join(dir, 'state.json'))) return;
  renameSync(join(dir, 'state.json'), join(dir, 'state.old.json'));
}

/** Back to files in the repository: same bytes on disk, and git sees them again. The brain keeps its copy. */
export async function disconnect({ cwd = process.cwd(), env = process.env, force = false, sync: syncOpts = {} } = {}) {
  const manifest = readManifest(cwd);
  if (!declared(cwd)) {
    const left = lostLink(cwd); // a disconnection cut short, or a declaration an older rsc dropped
    if (!left) throw new Error('El wiki de este proyecto ya vive en el repositorio.');
    if (!force) throw new Error('.rsc.json ya no nombra el cerebro, pero .gitignore sí. Conéctalo otra vez (rsc brain connect) y desconéctalo, o repite con --force para volver a local con lo que hay aquí.');
    takeBack(cwd);
    setAside(cwd);
    return { files: trackedDocs(cwd).length, ...left };
  }
  if (!connection(cwd)) {
    if (!force) throw new Error('Esta copia no está conectada y le faltan documentos. Conéctala primero (rsc brain connect), o repite con --force para volver a local con lo que haya aquí.');
  } else if (!force) {
    try { await settleDown(cwd, { env, ...syncOpts }, () => {}); } catch (e) {
      throw new Error(`Antes de volver a local quiero traer lo último y no puedo: ${e.message} Con --force vuelve con lo que hay aquí.`);
    }
    const now = status(cwd);
    if (now.conflicts.length) throw new Error(`Hay choques sin resolver: ${now.conflicts.join(', ')}. Resuélvelos (rsc brain resolve) o repite con --force.`);
  }
  const files = Object.values(readState(cwd)?.files || {}).filter((f) => f.pages.length).length;
  const { knowledge, ...rest } = manifest;
  // The block first: cut short here, the next try starts again from a project that still says where its wiki is.
  takeBack(cwd);
  writeManifest(cwd, rest);
  git(cwd, ['add', '--', '.rsc.json']);
  setAside(cwd);
  return { files, brain: knowledge.brain, url: knowledge.url };
}
