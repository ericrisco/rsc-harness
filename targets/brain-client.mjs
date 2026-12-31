// Talking to an RSC Brain: the address, the credential, and the few requests the wiki needs.
//
// A credential belongs to the server it was given for (its origin) and goes nowhere else: it is kept in
// the person's own configuration, never in the project, and a project that names another server finds no
// credential there. Nothing here prints one.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import {
  chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const MAX_REPLY = 32 * 1024 * 1024;

export class BrainError extends Error {
  constructor(message, { status = 0, code = 'offline', problems = null, retryAfter = 0 } = {}) {
    super(message);
    Object.assign(this, { status, code, problems, retryAfter });
  }
  /** Nothing is wrong with what was asked: the server could not be reached or asks to wait. */
  get transient() { return this.status === 0 || this.status === 429 || this.status >= 500; }
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The server's address as it is stored, or a throw that says what is wrong with it. */
export function normalizeUrl(value) {
  let u;
  try { u = new URL(String(value).trim()); } catch { throw new Error('La dirección de Brain no es válida. Ejemplo: https://brain.ejemplo.com'); }
  if (u.username || u.password) throw new Error('La dirección de Brain no puede llevar usuario ni contraseña.');
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK.has(u.hostname))) {
    throw new Error('Brain tiene que ir por https. Solo vale http en esta misma máquina.');
  }
  // It ends up in commands that people and agents copy.
  if (!/^(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])$/.test(u.hostname)) throw new Error('El nombre del servidor de Brain lleva caracteres que no valen.');
  if (!/^\/(?:mcp\/?)?$/.test(u.pathname) || u.search || u.hash) throw new Error('Da solo la dirección del servidor, sin ruta: https://brain.ejemplo.com');
  return u.origin;
}
export const isBrainSlug = (s) => typeof s === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s) && s.length <= 64;

// ------------------------------------------------------------------ credentials

export const credentialsFile = (env = process.env) => join(env.XDG_CONFIG_HOME || join(env.HOME || env.USERPROFILE || homedir(), '.config'), 'rsc', 'brain-credentials.json');

function readAll(env) {
  try {
    const all = JSON.parse(readFileSync(credentialsFile(env), 'utf8'));
    return all && typeof all.servers === 'object' && all.servers ? all : { servers: {} };
  } catch { return { servers: {} }; }
}

const pause = (ms) => new Promise((r) => { setTimeout(r, ms); });

async function exclusive(env, body) {
  const lock = `${credentialsFile(env)}.lock`;
  mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
  for (let i = 0; ; i++) {
    try { closeSync(openSync(lock, 'wx', 0o600)); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - statSync(lock).mtimeMs > 60_000) unlinkSync(lock); } catch { /* gone */ }
      if (i > 300) throw new BrainError('Otra sesión está usando la credencial de Brain.');
      await pause(50);
    }
  }
  try { return await body(); } finally { try { unlinkSync(lock); } catch { /* gone */ } }
}

function writeAll(env, all) {
  const file = credentialsFile(env);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
  try { chmodSync(tmp, 0o600); } catch { /* a file system without modes */ }
  renameSync(tmp, file);
}

export const saveCredential = (url, credential, env = process.env) => exclusive(env, async () => {
  const all = readAll(env);
  if (credential) all.servers[url] = credential; else delete all.servers[url];
  writeAll(env, all);
});

// Whoever connects a copy seals it with a key that never leaves this machine: a state file that came inside a
// repository is nobody's permission.
function machineKey(env, create) {
  const file = join(dirname(credentialsFile(env)), 'brain-machine-key');
  try { const k = readFileSync(file, 'utf8').trim(); if (/^[0-9a-f]{64}$/.test(k)) return k; } catch { /* not yet */ }
  if (!create) return null;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const key = randomBytes(32).toString('hex');
  try { writeFileSync(file, `${key}\n`, { mode: 0o600, flag: 'wx' }); return key; } catch (e) { if (e.code !== 'EEXIST') throw e; }
  return machineKey(env, false);
}
export function sealOf(url, brain, { env = process.env, create = false } = {}) {
  const key = machineKey(env, create);
  return key && createHmac('sha256', key).update(`${url}\0${brain}`).digest('hex');
}

/** The credential of this server and of no other: the environment's only when it names the same server. */
export function readCredential(url, env = process.env) {
  if (env.RSC_BRAIN_TOKEN && env.RSC_BRAIN_URL) {
    try { if (normalizeUrl(env.RSC_BRAIN_URL) === url) return { kind: 'env', token: env.RSC_BRAIN_TOKEN }; } catch { /* not a server */ }
  }
  const servers = readAll(env).servers;
  return Object.hasOwn(servers, url) ? servers[url] : null;
}

// ------------------------------------------------------------------ requests

async function readBounded(res) {
  const chunks = [];
  let size = 0;
  for await (const c of res.body || []) {
    size += c.length;
    if (size > MAX_REPLY) throw new BrainError('La respuesta de Brain es demasiado grande.', { status: 502, code: 'too_large' });
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function send(url, path, { method = 'GET', body, form, token, timeout = 30_000, fetchImpl = fetch } = {}) {
  let res;
  let text;
  try {
    res = await fetchImpl(`${url}${path}`, {
      method,
      // Never follow a redirect: it would carry the credential and the knowledge to another server.
      redirect: 'manual',
      signal: AbortSignal.timeout(Math.max(1, timeout)),
      headers: {
        accept: 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(form ? { body: new URLSearchParams(form).toString() } : body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    text = await readBounded(res);
  } catch (e) {
    if (e instanceof BrainError) throw e;
    throw new BrainError(`Brain no responde en ${url}${e.name === 'TimeoutError' ? ' (tarda demasiado)' : ''}.`);
  }
  if (res.status >= 300 && res.status < 400) throw new BrainError(`${url} manda a otra dirección. Usa la dirección final del servidor.`, { status: 400, code: 'redirect' });
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (res.ok && data && typeof data === 'object') return data;
  const err = data?.error && typeof data.error === 'object' ? data.error : {};
  const status = res.ok ? 502 : res.status;
  throw new BrainError(String(err.message || data?.error_description || (res.ok ? `${url} no parece un Brain.` : `Brain respondió ${res.status}.`)).slice(0, 400), {
    status,
    code: String(err.code || (typeof data?.error === 'string' ? data.error : `http_${status}`)).slice(0, 60),
    problems: Array.isArray(err.problems) ? err.problems : null,
    retryAfter: Number(res.headers.get('retry-after')) || Number(err.retryAfter) || 0,
  });
}

/** A fresh access key for a browser sign-in. Single file at a time: Brain ends a connection whose refresh key is used twice. */
async function accessToken(url, env, { stale = null, timeout, fetchImpl } = {}) {
  const c = readCredential(url, env);
  if (!c) throw new BrainError(`No hay sesión para ${url}. Entra con: rsc brain login ${url}`, { status: 401, code: 'no_credential' });
  if (c.kind !== 'oauth') return c.token;
  if (c.access && c.access !== stale && c.expiresAt - 60_000 > Date.now()) return c.access;
  return exclusive(env, async () => {
    const now = readCredential(url, env);
    if (now?.kind !== 'oauth') throw new BrainError(`No hay sesión para ${url}.`, { status: 401, code: 'no_credential' });
    if (now.access && now.access !== stale && now.expiresAt - 60_000 > Date.now()) return now.access;
    let t;
    try {
      t = await send(url, '/oauth/token', { method: 'POST', form: { grant_type: 'refresh_token', refresh_token: now.refresh, client_id: now.clientId }, timeout, fetchImpl });
    } catch (e) {
      if (e.status === 400 || e.status === 401) throw new BrainError(`La sesión de ${url} ha terminado. Entra otra vez: rsc brain login ${url}`, { status: 401, code: 'signed_out' });
      throw e;
    }
    const all = readAll(env);
    all.servers[url] = { ...now, ...tokensOf(t, now.refresh) };
    writeAll(env, all);
    return all.servers[url].access;
  });
}

export const tokensOf = (t, refresh = null) => ({
  access: t.access_token, refresh: t.refresh_token || refresh, expiresAt: Date.now() + (Number(t.expires_in) || 600) * 1000,
});

export const rawRequest = send;

/**
 * A client of one brain. `patience`: how long it may wait when the server asks to (a background sync
 * waits; a hook the person is looking at does not). `deadline`: the moment after which nothing starts.
 */
export function brainClient({ url, brain, env = process.env, timeout = 30_000, patience = 0, deadline = Infinity, fetchImpl }) {
  const left = () => Math.min(timeout, deadline - Date.now());
  async function call(path, opts = {}) {
    let stale = null;
    let waited = 0;
    for (let i = 0; ; i++) {
      if (left() <= 0) throw new BrainError('Se acabó el tiempo.', { code: 'deadline' });
      const token = await accessToken(url, env, { stale, timeout: left(), fetchImpl });
      try {
        return await send(url, path, { ...opts, token, timeout: left(), fetchImpl });
      } catch (e) {
        if (e.status === 401 && stale === null && readCredential(url, env)?.kind === 'oauth') { stale = token; continue; }
        const wait = Math.min(Math.max(e.retryAfter * 1000, 500 * 2 ** i), 60_000);
        // «Wait» is worth minutes; no answer at all is worth a moment.
        if (!e.transient || waited + wait > (e.status === 0 ? Math.min(patience, 8_000) : patience)) throw e;
        waited += wait;
        await pause(wait);
      }
    }
  }
  const b = `/v1/brains/${encodeURIComponent(brain)}`;
  const client = {
    url,
    brain,
    call,
    me: () => call('/v1/me'),
    brains: async () => (await call('/v1/brains')).brains,
    info: async () => (await call(b)).brain,
    search: (q, { limit = 8, all = false } = {}) => call(`/v1/search?${new URLSearchParams({ q, limit: String(limit), ...(all ? {} : { brains: brain }) })}`),
    context: (task) => call(`${b}/context${task ? `?${new URLSearchParams({ task })}` : ''}`),
    entry: (body) => call(`${b}/entries`, { method: 'POST', body }),
    write: (body) => call(`${b}/wiki/write`, { method: 'POST', body }),
    propose: (body) => call(`${b}/proposals`, { method: 'POST', body }),
    /** `{ stamp, items }`, or `{ stamp, unchanged: true }` when nothing moved since `stamp`. */
    async index(stamp, seen) {
      for (let tries = 0; ; tries++) {
        try {
          const first = await call(`${b}/wiki/index${stamp ? `?${new URLSearchParams({ stamp })}` : ''}`);
          if (first.unchanged) return { stamp: first.stamp, unchanged: true };
          const items = [...first.items];
          for (let next = first.next, last = ''; next; last = next) {
            const part = await call(`${b}/wiki/index?${new URLSearchParams({ stamp: first.stamp, cursor: next })}`);
            items.push(...part.items);
            next = part.next;
            if (next && (next === last || !part.items.length || items.length > 500_000)) throw new BrainError('El índice que da Brain no termina.', { status: 400, code: 'bad_index' });
          }
          return { stamp: first.stamp, items };
        } catch (e) {
          if (e.code === 'index_changed' && tries < 5) continue;
          if (e.status === 404 && e.code !== 'brain_not_found' && e.code !== 'no_brain') return olderIndex(stamp, seen);
          throw e;
        }
      }
    },
    /** Whole pages by address, `Map(asked → page)`; an address with no page is left out. */
    async read(addresses) {
      const out = new Map();
      let todo = [...new Set(addresses)];
      while (todo.length) {
        const ask = todo.slice(0, 100);
        let r;
        try { r = await call(`${b}/wiki/read`, { method: 'POST', body: { addresses: ask } }); } catch (e) {
          if (e.status !== 404) throw e;
          for (const a of todo) { const p = await one(a); if (p) out.set(a, p); }
          return out;
        }
        for (const p of r.pages) out.set(p.address, p);
        const again = new Set(r.rest);
        const missing = new Set(r.missing);
        if (again.size >= ask.length) throw new BrainError('Brain no entrega las páginas que se le piden.', { status: 400, code: 'bad_read' });
        // A page that moved answers at its new address: ask for it alone to know which one it was.
        for (const a of ask) if (!out.has(a) && !again.has(a) && !missing.has(a)) { const p = await one(a); if (p) out.set(a, p); }
        todo = [...again, ...todo.slice(100)];
      }
      return out;
    },
  };
  async function one(address) {
    try { return (await call(`${b}/pages/${address}`)).page; } catch (e) { if (e.status === 404) return null; throw e; }
  }
  // A Brain from before the index existed (0.8): its list says when each page changed, and only those are
  // read to learn their number. Same answer, more requests.
  async function olderIndex(stamp, seen = {}) {
    const rows = [];
    for (let cursor = ''; cursor !== null;) {
      const r = await call(`${b}/wiki/pages?${new URLSearchParams({ limit: '100', status: 'current,stale,superseded,retired', ...(cursor ? { cursor } : {}) })}`);
      rows.push(...r.items);
      if (r.next && (r.next === cursor || rows.length > 500_000)) throw new BrainError('El índice que da Brain no termina.', { status: 400, code: 'bad_index' });
      cursor = r.next || null;
    }
    const now = `v0:${createHash('sha256').update(JSON.stringify(rows.map((r) => [r.address, r.status, r.updatedAt]))).digest('hex')}`;
    if (now === stamp) return { stamp: now, unchanged: true };
    const items = [];
    for (const r of rows) {
      const was = seen[r.address];
      if (was && was.updatedAt === r.updatedAt && was.status === r.status) { items.push({ ...was, address: r.address }); continue; }
      const p = await one(r.address);
      if (p) items.push({ id: p.id, address: p.address, revision: p.revision, status: p.status, updatedAt: p.updatedAt });
    }
    return { stamp: now, items };
  }
  return client;
}

export const haveCredential = (url, env = process.env) => Boolean(readCredential(url, env));
export const credentialsExist = (env = process.env) => existsSync(credentialsFile(env));
