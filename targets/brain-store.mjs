#!/usr/bin/env node
// The wiki in RSC Brain: `02-DOCS/wiki/**/*.md` is a working copy, and the brain is where it lives.
//
// Every skill and every gate keeps reading and writing files. Before a message, what others changed
// comes down; when a turn ends, what changed here goes up. Offline, work goes on and waits.
//
// What it promises, and where each promise is kept:
//   - a file comes back byte for byte (`brain-codec.mjs`), and what Brain stored is read back and
//     compared before it counts as sent (`settle`);
//   - nobody's change is lost: every write names the revision it started from, and two changes to one
//     file are merged against the version both started from (`merge3`); what cannot be merged stays in
//     two files and is said;
//   - a file that is missing here is never a deletion there: a `git pull`, a `git clean` or an old
//     branch make files disappear without anybody meaning it (`missing`). Retiring is `rsc brain rm`;
//   - an old version that git put back is not an edit (`asleep`);
//   - what the server sends never writes outside the wiki (`pathProblem`, `safeTarget`).
//
// State lives in `.rsc/brain/`: `state.json`, and `base/<sha>` with the versions both sides agreed on.
// Standalone: nothing but Node and its two siblings. Never throws into a hook.
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync,
  rmSync, statSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  addressOf, describe, hashedAddress, linksOf, nativeFile, open, PART_MAX, partAddress, pathOf, pathProblem, seal, sha, split,
} from './brain-codec.mjs';
import { BrainError, brainClient, haveCredential, isBrainSlug, normalizeUrl } from './brain-client.mjs';

export const WIKI = '02-DOCS/wiki/';
const MAX_FILE = 8 * 1024 * 1024;
const MAX_OPS = 45;
const MAX_BYTES = 600_000;
/** A large file whose parts do not add up is somebody's upload halfway, until it has been still this long. */
const TORN_MS = 120_000;
const LOCK_STALE_MS = 10 * 60_000;
const UNION = /(?:^|\/)(?:decisions?|log|changelog|history)\.md$/i;
const SOURCE = 'https://github.com/ericrisco/rsc-harness';

// ------------------------------------------------------------------ small things

const dirOf = (root) => join(root, '.rsc', 'brain');
const stateFile = (root) => join(dirOf(root), 'state.json');
const wikiFile = (root, path) => join(root, '02-DOCS', 'wiki', ...path.split('/'));
// Names and messages that come from the server end up in a terminal and in the model's context.
// eslint-disable-next-line no-control-regex
export const clean = (text, max = 160) => { const t = String(text).replace(/[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]+/g, ' ').trim(); return t.length <= max ? t : `${t.slice(0, max - 1)}…`; };
const listed = (paths, max = 4) => paths.slice(0, max).map((p) => clean(p, 90)).join(', ') + (paths.length > max ? ` y ${paths.length - max} más` : '');

function git(root, args, { input, raw = false } = {}) {
  try {
    const out = execFileSync('git', args, { cwd: root, windowsHide: true, timeout: 10_000, input, maxBuffer: 64 * 1024 * 1024, encoding: raw ? 'buffer' : 'utf8', stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' } });
    return raw ? out : out.trimEnd();
  } catch { return null; }
}

function atomicWrite(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(4).toString('hex')}.rsc-tmp`;
  try { writeFileSync(tmp, data); renameSync(tmp, file); } catch (e) { try { unlinkSync(tmp); } catch { /* never made */ } throw e; }
}

/** The manifest's declaration, checked: `{ url, brain }` or null. */
export function declared(root) {
  try {
    const k = JSON.parse(readFileSync(join(root, '.rsc.json'), 'utf8')).knowledge;
    if (k?.store !== 'brain' || !isBrainSlug(k.brain)) return null;
    return { url: normalizeUrl(k.url), brain: k.brain };
  } catch { return null; }
}

const blank = () => ({ v: 1, url: null, brain: null, stamp: null, items: {}, files: {}, ignored: {}, notices: [], head: null, canWrite: null, lastOk: null, lastError: null });

export function readState(root) {
  try {
    const s = JSON.parse(readFileSync(stateFile(root), 'utf8'));
    return s && s.v === 1 ? { ...blank(), ...s } : null;
  } catch { return null; }
}
export function writeState(root, s) { atomicWrite(stateFile(root), JSON.stringify(s)); }
export const newState = (url, brain) => ({ ...blank(), url, brain });

/**
 * Connected here: the project declares a brain and this person accepted that same one on this machine.
 * Cloning, or a pull that names another server, connects nobody.
 */
export function connection(root) {
  const want = declared(root);
  if (!want) return null;
  const s = readState(root);
  return s && s.url === want.url && s.brain === want.brain ? { ...want, state: s } : null;
}

/** Is this path (from the project root) kept by the brain in this project? Git sync leaves those alone. */
export const brainManaged = (root, path) => path.startsWith(WIKI) && !pathProblem(path.slice(WIKI.length)) && Boolean(declared(root));

const note = (s, text) => { if (!s.notices.includes(text)) s.notices.push(text); };

const keep = (root, text) => {
  const id = sha(text);
  const file = join(dirOf(root), 'base', id);
  if (!existsSync(file)) atomicWrite(file, text);
  return id;
};
const kept = (root, id) => {
  if (!id) return null;
  try { const t = readFileSync(join(dirOf(root), 'base', id), 'utf8'); return sha(t) === id ? t : null; } catch { return null; }
};

function sweepBases(root, s) {
  const used = new Set(Object.values(s.files).flatMap((r) => [r.local, r.served, r.remote, r.asleep]));
  const dir = join(dirOf(root), 'base');
  let names = [];
  try { names = readdirSync(dir); } catch { return; }
  for (const n of names) {
    if (used.has(n)) continue;
    try { if (Date.now() - statSync(join(dir, n)).mtimeMs > 14 * 86_400_000) unlinkSync(join(dir, n)); } catch { /* next time */ }
  }
}

async function withLock(root, wait, body) {
  const lock = join(dirOf(root), 'lock');
  mkdirSync(dirname(lock), { recursive: true });
  const until = Date.now() + wait;
  for (;;) {
    try { const fd = openSync(lock, 'wx'); writeFileSync(fd, String(process.pid)); closeSync(fd); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const age = Date.now() - statSync(lock).mtimeMs;
        const pid = Number(readFileSync(lock, 'utf8'));
        let alive = true;
        if (pid) { try { process.kill(pid, 0); } catch (x) { alive = x.code === 'EPERM'; } } else alive = age < 5_000;
        if (!alive || age > LOCK_STALE_MS) { unlinkSync(lock); continue; }
      } catch { continue; }
      if (Date.now() >= until) return null;
      await new Promise((r) => { setTimeout(r, 40); });
    }
  }
  const beat = setInterval(() => { try { const t = new Date(); utimesSync(lock, t, t); } catch { /* gone */ } }, 30_000);
  beat.unref?.();
  try { return await body(); } finally { clearInterval(beat); try { unlinkSync(lock); } catch { /* gone */ } }
}

// ------------------------------------------------------------------ the working copy

/** Every wiki file here: path → `{ file, mtimeMs, size }`. No symlinks, no hidden folders. */
function walk(root) {
  const out = new Map();
  const base = join(root, '02-DOCS', 'wiki');
  const go = (dir, rel) => {
    let names = [];
    try { names = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of names) {
      if (e.name.startsWith('.')) continue;
      const path = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) go(join(dir, e.name), path);
      else if (e.isFile() && /\.md$/.test(e.name)) {
        try { const st = statSync(join(dir, e.name)); out.set(path, { file: join(dir, e.name), mtimeMs: st.mtimeMs, size: st.size }); } catch { /* just gone */ }
      }
    }
  };
  if (realDir(join(root, '02-DOCS')) && realDir(base)) go(base, '');
  return out;
}

function realDir(path) { try { return lstatSync(path).isDirectory(); } catch { return false; } }

/** `{ text }`, `{ problem }`, or null when there is no such file. */
function readLocal(root, path) {
  let buf;
  try { const st = lstatSync(wikiFile(root, path)); if (!st.isFile()) return { problem: 'no es un fichero normal' }; if (st.size > MAX_FILE) return { problem: 'pesa más de 8 MB' }; buf = readFileSync(wikiFile(root, path)); } catch { return null; }
  if (buf.includes(0)) return { problem: 'contiene bytes que no son texto' };
  const text = buf.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(buf)) return { problem: 'no está en UTF-8' };
  return { text };
}

/**
 * Brain takes out what is between `<private>` and `</private>`, and with no closing mark everything that
 * follows. A document that only names the mark would lose its second half there: it does not go up.
 */
function opensPrivate(text) {
  if (!/<private\b/i.test(text)) return false;
  const left = (t) => /<private\b[^>]{0,200}>/i.test(t.replace(/<private\b[^>]{0,200}>[\s\S]*?<\/private>/gi, ''));
  return left(text) || (text.length > PART_MAX && split(text).some((p) => left(p.chunk))); // each part is a page of its own
}

/** Throws unless the file would land inside the wiki through real folders only. */
function safeTarget(root, path) {
  const problem = pathProblem(path);
  if (problem) throw new Error(problem);
  let at = root;
  for (const part of ['02-DOCS', 'wiki', ...path.split('/').slice(0, -1)]) {
    at = join(at, part);
    let st = null;
    try { st = lstatSync(at); } catch { mkdirSync(at); continue; }
    if (!st.isDirectory()) throw new Error('una carpeta del camino es un enlace o un fichero');
  }
  const file = join(at, path.split('/').pop());
  try { if (!lstatSync(file).isFile()) throw new Error('el destino es un enlace o una carpeta'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  return file;
}

/** Write `text`, only if the file is still what it was when the decision was taken. */
function put(ctx, path, text, expected) {
  const file = safeTarget(ctx.root, path);
  const now = readLocal(ctx.root, path);
  if ((now?.text ?? null) !== (expected ?? null)) { ctx.again = true; ctx.moved = true; return false; }
  atomicWrite(file, text);
  return true;
}

function setAside(root, where, path) {
  const from = wikiFile(root, path);
  if (!existsSync(from)) return;
  const to = join(dirOf(root), where, ...path.split('/'));
  mkdirSync(dirname(to), { recursive: true });
  renameSync(from, to);
  for (let d = dirname(from); d.length > join(root, '02-DOCS', 'wiki').length; d = dirname(d)) { try { rmdirSync(d); } catch { break; } }
}

// ------------------------------------------------------------------ merging

/** What Brain leaves where it took a secret or a private note out. */
const REDACTED = /\[redacted secret\]|\[private removed\]/;
const introducesRedaction = (mine, theirs) => {
  const n = (t) => t.split(REDACTED).length;
  return n(theirs) > n(mine);
};

/** Is `theirs` this same text with something crossed out, and no other change? Then ours is the whole one. */
function onlyRedacted(mine, theirs) {
  const pieces = theirs.split(REDACTED);
  if (pieces.length < 2 || !introducesRedaction(mine, theirs) || !mine.startsWith(pieces[0]) || !mine.endsWith(pieces.at(-1))) return false;
  let at = pieces[0].length;
  for (const p of pieces.slice(1, -1)) { const i = mine.indexOf(p, at); if (i < 0) return false; at = i + p.length; }
  return at <= mine.length - pieces.at(-1).length;
}

/**
 * Both changes over the version they started from, or null when they cannot both stand. Two cases that
 * a plain merge calls a conflict are not one here: both added lines at the same place (an index, a
 * log), and both moved a date in the header (the later one stays).
 */
export function merge3(path, base, mine, theirs) {
  if (mine === theirs || theirs === base) return mine;
  if (mine === base) return theirs;
  const dir = join(tmpdir(), `rsc-merge-${randomBytes(6).toString('hex')}`);
  mkdirSync(dir, { mode: 0o700 });
  const tag = randomBytes(8).toString('hex');
  try {
    const f = (n, t) => { const p = join(dir, n); writeFileSync(p, t, { mode: 0o600 }); return p; };
    let out;
    try {
      out = execFileSync('git', ['merge-file', '-p', '--diff3', '--marker-size=40', '-L', `${tag}M`, '-L', `${tag}B`, '-L', `${tag}T`, f('m', mine), f('b', base), f('t', theirs)], { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    } catch (e) {
      if (!(e.status > 0 && e.status < 128) || typeof e.stdout !== 'string') return null;
      out = e.stdout;
    }
    if (!out.includes(tag)) return out;
    return settleHunks(path, out, tag);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function settleHunks(path, text, tag) {
  const lines = text.split(/(?<=\n)/);
  const out = [];
  const union = UNION.test(path);
  let header = /^﻿?---\r?\n$/.test(lines[0] || '');
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l.startsWith('<'.repeat(40)) || !l.includes(tag)) {
      if (header && i > 0 && /^---[ \t]*\r?\n?$/.test(l)) header = false;
      out.push(l);
      continue;
    }
    const mine = []; const base = []; const theirs = [];
    let into = mine;
    for (i += 1; i < lines.length; i++) {
      if (lines[i].startsWith('|'.repeat(40)) && lines[i].includes(tag)) into = base;
      else if (into === base && /^={40}\r?\n?$/.test(lines[i])) into = theirs;
      else if (lines[i].startsWith('>'.repeat(40)) && lines[i].includes(tag)) break;
      else into.push(lines[i]);
    }
    if (header) {
      const date = (ls) => ls.length === 1 && ls[0].match(/^(timestamp|updated|updated_at|date|last_updated):[ \t]*["']?(\d{4}-\d{2}-\d{2}[^"'\s]*)/);
      const a = date(mine); const b = date(theirs);
      if (!a || !b || a[1] !== b[1]) return null;
      out.push(...(a[2] >= b[2] ? mine : theirs));
    } else if (union || !base.length) {
      const mineSet = new Set(mine.map((x) => x.trimEnd()).filter(Boolean));
      const extra = theirs.filter((x) => !mineSet.has(x.trimEnd()));
      if (union && base.length) {
        // A log where one of the two rewrote a line: the rewrite wins over the old text, and both additions stay.
        const b = base.join('');
        const m = mine.join(''); const t = theirs.join('');
        if (!m.startsWith(b) && !t.startsWith(b)) return null;
        out.push(...(m.startsWith(b) ? [t, m.slice(b.length)] : [m, t.slice(b.length)]));
      } else {
        const m = mine.join('');
        out.push(m, extra.length && m && !m.endsWith('\n') ? '\n' : '', ...extra);
      }
    } else return null;
  }
  return out.join('');
}

// ------------------------------------------------------------------ coming down

const partTexts = (root, rec) => {
  const whole = kept(root, rec.remote);
  if (whole === null) return null;
  let at = 0;
  return rec.pages.map((p) => { const t = whole.slice(at, at + p.len); at += p.len; return t; });
};

async function pull(ctx) {
  const { root, s, client } = ctx;
  const idx = await client.index(ctx.full ? null : s.stamp, s.items);
  ctx.online = true;
  if (idx.unchanged) return;
  const items = new Map(idx.items.map((i) => [i.address, i]));
  const byId = new Map(idx.items.map((i) => [i.id, i]));
  const known = new Map();
  for (const [path, rec] of Object.entries(s.files)) rec.pages.forEach((p, i) => known.set(p.id, { path, rec, i }));

  const want = [];
  for (const i of idx.items) {
    const k = known.get(i.id);
    const page = k?.rec.pages[k.i];
    if (page) { if (page.rev !== i.revision || page.address !== i.address) want.push(i.address); continue; }
    if (i.status === 'retired' || s.ignored[i.id] === i.revision) continue;
    want.push(i.address);
  }
  const fetched = new Map(); // id → { page, chunk, meta }
  const take = (page) => { const { chunk, meta } = open(page.body); const x = { page, chunk, meta }; fetched.set(page.id, x); return x; };
  if (want.length) for (const page of (await client.read(want)).values()) take(page);
  const fetchedAt = (address) => { const it = items.get(address); return it ? fetched.get(it.id) : undefined; };

  // Which files those pages belong to. A piece alone means its file changed there.
  const heads = new Set();
  const claimed = new Set();
  for (const [id, x] of fetched) {
    const k = known.get(id);
    if (k) heads.add(k.rec.pages[0].id);
    else if (!x.meta?.piece) heads.add(id);
  }
  let incomplete = false;
  const arrived = [];
  for (const headId of heads) {
    const k = known.get(headId);
    const headItem = byId.get(headId);
    if (!headItem || headItem.status === 'retired') continue; // below
    const partsOf = k && partTexts(root, k.rec);
    let head = fetched.get(headId);
    if (!head && (!partsOf || k.rec.remoteMeta === undefined)) head = take((await client.read([headItem.address])).get(headItem.address));
    const meta = head ? head.meta : k.rec.remoteMeta;
    const multi = k && k.rec.pages.length > 1;
    const addresses = meta ? meta.parts : multi ? k.rec.pages.slice(1).map((p) => p.address) : [];
    const pages = [];
    const chunks = [];
    const add = (item, chunk) => { pages.push({ id: item.id, address: item.address, rev: item.revision, len: chunk.length }); chunks.push(chunk); claimed.add(item.id); };
    add(head ? { id: head.page.id, address: head.page.address, revision: head.page.revision } : headItem, head ? head.chunk : partsOf[0]);
    for (const a of addresses) {
      let x = fetchedAt(a);
      const item = items.get(a);
      const kp = item && known.get(item.id);
      if (!x && kp && partsOf && kp.rec === k.rec) { add(item, partsOf[kp.i]); continue; }
      if (!x) { const page = (await client.read([a])).get(a); if (page) x = take(page); }
      if (!x) { pages.length = 0; break; }
      add({ id: x.page.id, address: x.page.address, revision: x.page.revision }, x.chunk);
    }
    if (!pages.length) { incomplete = true; continue; }
    // A page that came from a file and lost its line (edited by hand in Brain) is still that file.
    const native = !meta && !(k && k.rec.remoteMeta);
    if (native && !head) head = take((await client.read([headItem.address])).get(headItem.address));
    const text = native ? nativeFile(head.page) : chunks.join('');
    // The sum is of the text as it was sent: one Brain crossed something out of never adds up, and is whole.
    if (meta?.sum && addresses.length && !REDACTED.test(text) && !sha(text).startsWith(meta.sum)) {
      const newest = Math.max(...pages.map((p) => Date.parse(byId.get(p.id)?.updatedAt || 0) || 0));
      const last = k ? k.rec.remote : null;
      if (ctx.now() - newest < TORN_MS && sha(text) !== last) { incomplete = true; continue; }
    }
    if (native) pages[0].len = text.length;
    const lost = !meta && !native;
    arrived.push({ path: lost ? k.path : pathOf(pages[0].address, meta), text, pages, meta: lost ? k.rec.remoteMeta : meta });
  }
  arrived.sort((a, b) => (a.path < b.path ? -1 : 1));
  const taken = new Map(Object.entries(s.files).map(([p, r]) => [p.toLowerCase(), r.pages[0]?.id ?? null]));
  const blocked = [];
  for (const f of arrived) {
    const id = f.pages[0].id;
    let problem = pathProblem(f.path);
    const other = taken.get(f.path.toLowerCase());
    if (!problem && other && other !== id) problem = 'se llama igual que otro fichero en este sistema';
    if (!problem) { try { applyRemote(ctx, f); taken.set(f.path.toLowerCase(), id); } catch (e) { problem = e.message; } }
    if (problem) { for (const p of f.pages) s.ignored[p.id] = p.rev; blocked.push(`${clean(f.path, 80)} (${clean(problem, 80)})`); }
  }
  if (blocked.length) note(s, `No he traído ${listed(blocked, 3)}.`);
  for (const [id, x] of fetched) if (x.meta?.piece && !claimed.has(id) && !known.has(id)) s.ignored[id] = x.page.revision;

  retiredThere(ctx, byId);
  s.items = Object.fromEntries(idx.items.map((i) => [i.address, i]));
  // An upload seen halfway is looked at again next time, whatever the stamp says.
  s.stamp = incomplete || ctx.moved ? null : idx.stamp;
  ctx.moved = false;
}

/** One file as the brain has it now, met with what is here. */
function applyRemote(ctx, { path, text, pages, meta }) {
  const { root, s } = ctx;
  const remote = keep(root, text);
  const oldPath = Object.keys(s.files).find((p) => s.files[p].pages[0]?.id === pages[0].id);
  let rec = oldPath ? s.files[oldPath] : null;
  if (rec && oldPath !== path) { // moved in the web, or renamed on another machine
    if (readLocal(root, path) && path.toLowerCase() !== oldPath.toLowerCase()) throw new Error(`aquí ya hay otro fichero con ese nombre; el suyo sigue en ${oldPath}`);
    const from = wikiFile(root, oldPath);
    if (existsSync(from)) { renameSync(from, safeTarget(root, path)); ctx.did.moved.push(path); }
    delete s.files[oldPath];
    s.files[path] = rec;
  }
  if (!rec && s.files[path]?.pages.length === 0) rec = null; // one that waited for a curator and is in now
  const local = readLocal(root, path);
  if (local?.problem) throw new Error(local.problem);
  const mine = local ? local.text : null;
  const settle = (served, localSha) => { s.files[path] = { pages, remote, served, local: localSha, remoteMeta: meta, ...(rec?.asleep ? { asleep: rec.asleep } : {}) }; };
  const clash = (served, localSha) => {
    const had = rec?.conflict?.sha === remote;
    settle(served, localSha);
    s.files[path].conflict = { sha: remote };
    const aside = join(dirOf(root), 'conflicts', ...path.split('/'));
    atomicWrite(aside, text);
    if (!had) ctx.did.conflicts.push(path);
  };

  if (!rec) {
    if (mine === null) { if (put(ctx, path, text, null)) { settle(remote, remote); ctx.did.pulled.push(path); } return; }
    if (mine === text) { settle(remote, remote); return; }
    if (onlyRedacted(mine, text)) { settle(remote, keep(root, mine)); return; }
    const rel = `${WIKI}${path}`;
    if (inHistory(root, rel, text)) { settle(remote, remote); return; } // ours is the newer one: it goes up
    if (!introducesRedaction(mine, text) && git(root, ['ls-files', '--', rel]) && git(root, ['diff', '--quiet', 'HEAD', '--', rel]) !== null) {
      atomicWrite(join(dirOf(root), 'replaced', ...path.split('/')), mine);
      if (put(ctx, path, text, mine)) { settle(remote, remote); ctx.did.replaced.push(path); }
      return;
    }
    clash(null, null);
    return;
  }
  const was = rec;
  if (was.remote === remote && !was.conflict) { was.pages = pages; was.remoteMeta = meta; return; }
  if (was.asleep && mine !== null && sha(mine) === was.asleep) { settle(remote, remote); return; } // an old branch: its file stays as it is
  if (mine === null) { if (put(ctx, path, text, null)) { settle(remote, remote); ctx.did.pulled.push(path); } return; }
  const mineSha = sha(mine);
  if (mineSha === remote) { settle(remote, remote); return; }
  const dirty = mineSha !== was.local;
  const base = kept(root, was.served);
  if (was.unverified && introducesRedaction(mine, text)) { clash(was.served, was.local); return; }
  if (!dirty && was.local === was.served) {
    if (put(ctx, path, text, mine)) { settle(remote, remote); ctx.did.pulled.push(path); }
    return;
  }
  const merged = base === null ? null : merge3(path, base, mine, text);
  if (merged === null) { clash(was.served, was.local); return; }
  if (merged !== mine && !put(ctx, path, merged, mine)) return;
  settle(remote, dirty ? remote : keep(root, merged));
  if (merged !== mine) ctx.did.merged.push(path);
}

/** Was this exact text a version of the file in this repository before? Then what is here came after it. */
function inHistory(root, rel, text) {
  const blob = git(root, ['hash-object', '--stdin'], { input: text });
  if (!blob) return false;
  const revs = (git(root, ['log', '-n', '50', '--format=%H', '--', rel]) || '').split('\n').filter(Boolean);
  if (!revs.length) return false;
  const blobs = git(root, ['cat-file', '--batch-check=%(objectname)'], { input: revs.map((r) => `${r}:${rel}`).join('\n') }) || '';
  return blobs.split('\n').includes(blob);
}

/** Retired or purged in the brain: out of the wiki here too, with a copy, unless somebody was editing it. */
function retiredThere(ctx, byId) {
  const { root, s } = ctx;
  for (const [path, rec] of Object.entries(s.files)) {
    if (!rec.pages.length) continue;
    const item = byId.get(rec.pages[0].id);
    if (item && item.status !== 'retired') continue;
    const local = readLocal(root, path);
    if (local?.text !== undefined && ![rec.local, rec.asleep].includes(sha(local.text))) {
      if (!rec.conflict?.retired) { rec.conflict = { retired: true }; ctx.did.conflicts.push(path); }
      continue;
    }
    if (local) setAside(root, 'retired', path);
    delete s.files[path];
    ctx.did.retired.push(path);
  }
}

// ------------------------------------------------------------------ going up

/** What changed here since both sides agreed. Reads a file only when its date or size moved. */
function scan(ctx) {
  const { root, s } = ctx;
  const here = walk(root);
  const fresh = []; const edited = []; const gone = []; const skipped = {};
  for (const [path, st] of here) {
    const problem = pathProblem(path);
    if (problem) { if (!/personal o del instalador|va por git/.test(problem)) skipped[path] = problem; continue; }
    const rec = s.files[path];
    const mark = `${st.mtimeMs}:${st.size}`;
    if (rec?.mark === mark && rec.pages.length && !rec.conflict && !rec.asleep) continue;
    const r = readLocal(root, path);
    if (!r) continue;
    if (r.problem) { skipped[path] = r.problem; continue; }
    if (opensPrivate(r.text)) { skipped[path] = 'lleva una marca <private> sin cerrar, y Brain borraría todo lo que va detrás'; continue; }
    const id = sha(r.text);
    if (!rec || !rec.pages.length) { if (rec?.held === id) continue; fresh.push({ path, text: r.text, id }); continue; }
    if (id === rec.local) { if (rec.conflict && !rec.conflict.retired && rec.remote === id) delete rec.conflict; if (Date.now() - st.mtimeMs > 2000) rec.mark = mark; delete rec.asleep; continue; }
    if (rec.conflict || rec.held === id || rec.asleep === id) continue;
    edited.push({ path, text: r.text, id, rec });
  }
  for (const [path, rec] of Object.entries(s.files)) {
    if (here.has(path)) continue;
    if (!rec.pages.length) delete s.files[path]; else gone.push({ path, rec });
  }
  s.skipped = skipped;
  return { fresh, edited, gone };
}

const similar = (a, b) => {
  const x = a.split('\n').filter((l) => l.trim());
  const left = new Map();
  for (const l of b.split('\n')) if (l.trim()) left.set(l, (left.get(l) || 0) + 1);
  let same = 0;
  for (const l of x) { const n = left.get(l) || 0; if (n) { same += 1; left.set(l, n - 1); } }
  return same / Math.max(x.length, b.split('\n').filter((l) => l.trim()).length, 1);
};

/** The commit checked out. Read from git's own files when they say it plainly: this runs before every message. */
function headOf(root) {
  try {
    const at = readFileSync(join(root, '.git', 'HEAD'), 'utf8').trim();
    const ref = at.match(/^ref: (refs\/[^\s]+)$/)?.[1];
    const id = ref ? readFileSync(join(root, '.git', ...ref.split('/')), 'utf8').trim() : at;
    if (/^[0-9a-f]{40,64}$/.test(id)) return id;
  } catch { /* a worktree, a packed ref: ask git */ }
  return git(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
}

/** Files git put back when the branch changed are not edits, and files it took away are not deletions. */
function gitMoved(ctx, changes) {
  const { root, s } = ctx;
  const head = headOf(root);
  const jumped = Boolean(head && s.head && head !== s.head && git(root, ['diff', '--name-only', s.head, head, '--', WIKI]) !== '');
  const back = jumped && git(root, ['merge-base', '--is-ancestor', s.head, head]) === null;
  ctx.jumped = jumped;
  if (head) ctx.head = head;
  const tracked = new Map();
  if (changes.edited.length && (back || changes.edited.some((e) => e.rec.asleep))) {
    const out = git(root, ['ls-files', '-s', '-z', '--', WIKI]) || '';
    for (const l of out.split('\0').filter(Boolean)) { const [info, p] = l.split('\t'); tracked.set(p, info.split(' ')[1]); }
  }
  const edited = [];
  for (const e of changes.edited) {
    const blob = tracked.get(`${WIKI}${e.path}`);
    if (blob && back && git(root, ['hash-object', '--', `${WIKI}${e.path}`]) === blob) { e.rec.asleep = keep(root, e.text); continue; }
    if (e.rec.asleep) { // edited on top of the old version: only that edit counts
      const merged = merge3(e.path, kept(root, e.rec.asleep) ?? '', e.text, kept(root, e.rec.local) ?? '');
      if (merged === null) { e.rec.conflict = { sha: e.rec.remote }; delete e.rec.asleep; ctx.did.conflicts.push(e.path); atomicWrite(join(dirOf(root), 'conflicts', ...e.path.split('/')), kept(root, e.rec.local) ?? ''); continue; }
      if (merged !== e.text && !put(ctx, e.path, merged, e.text)) continue;
      delete e.rec.asleep;
      if (sha(merged) === e.rec.local) continue;
      e.text = merged; e.id = sha(merged);
    }
    edited.push(e);
  }
  changes.edited = edited;
}

/** A file that left one name and came back with another keeps its page; one that only left is put back. */
function missing(ctx, changes) {
  const { root, s } = ctx;
  const { gone, fresh } = changes;
  const renamed = [];
  const restored = [];
  for (const g of gone) {
    const was = kept(root, g.rec.local);
    let to = null;
    if (!ctx.jumped && !g.rec.conflict) {
      const exact = fresh.filter((f) => f.id === g.rec.local);
      if (exact.length === 1) [to] = exact;
      else if (!exact.length && was && was.length > 200) {
        const near = fresh.filter((f) => similar(was, f.text) >= 0.7);
        if (near.length === 1) [to] = near;
      }
    }
    if (to) { fresh.splice(fresh.indexOf(to), 1); renamed.push({ ...to, from: g.path, rec: g.rec }); continue; }
    if (was === null) { delete s.files[g.path]; s.stamp = null; ctx.again = true; continue; } // no copy left: read it again
    try { if (put(ctx, g.path, was, null)) restored.push(g.path); } catch (e) { note(s, `No he podido reponer ${clean(g.path)}: ${clean(e.message)}.`); }
  }
  if (restored.length) {
    ctx.did.restored.push(...restored);
    if (!ctx.jumped) {
      note(s, `Faltaba${restored.length > 1 ? 'n' : ''} ${listed(restored)} y lo he repuesto: borrar un fichero aquí no lo borra en Brain. `
        + `Para retirarlo de verdad: rsc brain rm ${clean(restored[0], 90)}`);
    }
  }
  return renamed;
}

/** The operations that make the brain's pages be this file. */
function plan(ctx, change, swap = false) {
  const { path, text, rec, from } = change;
  const { root, s } = ctx;
  const live = (a) => s.items[a];
  const was = rec ? partTexts(root, rec) : null;
  if (rec && !was) { s.stamp = null; rec.remote = null; rec.pages.forEach((p) => { p.rev = -1; }); ctx.again = true; return null; }
  // A page born in Brain holds its body without our header: its one page is rewritten whole.
  const split0 = split(text, was || []);
  const links = [];
  const addr = (p) => (p === path ? null : s.files[p]?.pages[0]?.address || (ctx.coming.has(p) ? ctx.coming.get(p) : null));
  for (const l of linksOf(path, text)) { const a = addr(l); if (a && !links.includes(a)) links.push(a); }
  const first = { ops: [], pages: [] };
  const reason = rec ? 'Edited in the project’s working copy.' : 'Saved from the project’s working copy.';
  const d = describe(path, text);
  const before = rec ? describe(from || path, kept(root, rec.local) ?? text) : null;
  const names = new Set(rec ? rec.pages.map((p) => p.address) : []);
  const pieces = split0.slice(1).map(({ chunk, from: i }) => {
    if (i !== null && i > 0 && !(swap && chunk !== was[i])) return { chunk, old: rec.pages[i], changed: chunk !== was[i] };
    // Named by what it holds, so a retry finds it; two parts that say the same still get a name each.
    let at = partAddress(path, chunk);
    for (let n = 1; names.has(at); n++) at = partAddress(path, `${chunk}\0${n}`);
    names.add(at);
    return { chunk, address: at };
  });
  const body = (chunk, x) => seal(chunk, { path, ...x });
  for (const p of pieces) {
    const at = p.old ? p.old.address : p.address;
    first.pages.push({ address: at, len: p.chunk.length });
    if (p.old) {
      if (p.changed) first.ops.push({ op: 'edit', address: at, baseRevision: p.old.rev, body: body(p.chunk, { piece: true }), reason });
    } else if (live(at)) {
      first.ops.push({ op: 'edit', address: at, baseRevision: live(at).revision, body: body(p.chunk, { piece: true }), reason });
      if (live(at).status !== 'current') first.ops.push({ op: 'status', address: at, status: 'current', reason });
    } else {
      first.ops.push({ op: 'create', address: at, type: d.type, title: `${d.title.slice(0, 180)} (${pieces.indexOf(p) + 2})`, summary: d.summary, tags: d.tags, body: body(p.chunk, { piece: true }), sources: [source(ctx, path)], links: [], reason });
    }
  }
  const headBody = body(split0[0].chunk, { parts: pieces.map((p) => (p.old ? p.old.address : p.address)), sum: sha(text), links });
  let address = rec ? rec.pages[0].address : ctx.alternative.has(path) ? hashedAddress(path) : addressOf(path);
  const tail = [];
  if (rec) {
    const meta = {};
    for (const k of ['title', 'summary', 'type', 'tags']) if (JSON.stringify(d[k]) !== JSON.stringify(before[k])) meta[k] = d[k];
    tail.push({ op: 'edit', address, baseRevision: rec.pages[0].rev, body: headBody, ...meta, reason });
    if (from) {
      const to = ctx.alternative.has(path) || live(addressOf(path)) ? hashedAddress(path) : addressOf(path);
      if (to !== address) { tail.push({ op: 'move', address, to, reason: 'Renamed in the project’s working copy.' }); address = to; }
    }
  } else if (live(address)) {
    tail.push({ op: 'edit', address, baseRevision: live(address).revision, body: headBody, title: d.title, summary: d.summary, type: d.type, tags: d.tags, reason });
    if (live(address).status !== 'current') tail.push({ op: 'status', address, status: 'current', reason });
  } else {
    tail.push({ op: 'create', address, type: d.type, title: d.title, summary: d.summary, tags: d.tags, body: headBody, sources: [source(ctx, path)], links: [], reason });
  }
  const used = new Set(pieces.filter((p) => p.old).map((p) => p.old.id));
  for (const p of rec ? rec.pages.slice(1) : []) if (!used.has(p.id)) tail.push({ op: 'status', address: p.address, status: 'retired', reason: 'This part of the file is no longer needed.' });
  const ops = [...first.ops, ...tail];
  const bytes = ops.reduce((n, o) => n + Buffer.byteLength(JSON.stringify(o)), 0);
  // Too much for one request: what changed goes up as new pages, so the file stays whole as it was until
  // its first page, sent after them, names the new ones.
  if (rec && !swap && (ops.length > MAX_OPS || bytes > MAX_BYTES)) return plan(ctx, change, true);
  return { path, text, from, rec, ops, bytes, pages: [{ address, len: split0[0].chunk.length }, ...first.pages] };
}

const source = (ctx, path) => ({ url: ctx.source ??= sourceOf(ctx.root), title: `02-DOCS/wiki/${path}`.slice(0, 290) });

/** The project's web address without anything secret in it, or the tool's own when it has none. */
function sourceOf(root) {
  const raw = git(root, ['remote', 'get-url', 'origin']) || '';
  const m = raw.match(/^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|[^@/\s]+@)([A-Za-z0-9.-]+\.[A-Za-z]{2,})(?::\d+)?[:/]([\w./~-]+?)(?:\.git)?\/?$/);
  return m ? `https://${m[1]}/${m[2]}` : SOURCE;
}

function batches(plans) {
  const out = [];
  let cur = null;
  for (const p of plans) {
    if (p.ops.length > MAX_OPS || p.bytes > MAX_BYTES) { // alone, in the order that leaves it whole last
      let part = { ops: [], bytes: 0, plans: [] };
      for (const o of p.ops) {
        const n = Buffer.byteLength(JSON.stringify(o));
        if (part.ops.length && (part.ops.length >= MAX_OPS || part.bytes + n > MAX_BYTES)) { out.push(part); part = { ops: [], bytes: 0, plans: [] }; }
        part.ops.push(o); part.bytes += n;
      }
      part.plans = [p];
      out.push(part);
      continue;
    }
    if (!cur || cur.ops.length + p.ops.length > MAX_OPS || cur.bytes + p.bytes > MAX_BYTES) { cur = { ops: [], bytes: 0, plans: [] }; out.push(cur); }
    cur.ops.push(...p.ops); cur.bytes += p.bytes; cur.plans.push(p);
  }
  return out;
}

async function push(ctx, sending) {
  const { root, s } = ctx;
  const changes = scan(ctx);
  gitMoved(ctx, changes);
  const renamed = missing(ctx, changes);
  if (!sending) { if (ctx.head) s.head = ctx.head; return; } // before a message: only what went missing comes back
  const todo = [...renamed, ...changes.edited, ...changes.fresh].filter((c) => !ctx.refused.has(c.path));
  if (!todo.length) { if (ctx.head) s.head = ctx.head; return; }
  if (s.canWrite === false && !ctx.recheck && Date.now() - (s.deniedAt || 0) < 3_600_000) {
    if (!s.readerTold) { s.readerTold = true; note(s, `En este cerebro solo tienes lectura: lo que cambies aquí se queda aquí (${listed(todo.map((t) => t.path))}). Pide permiso de escritura a quien lo lleva.`); }
    return;
  }
  ctx.coming = new Map(todo.map((t) => [t.path, t.rec ? t.rec.pages[0].address : addressOf(t.path)]));
  const plans = todo.map((t) => plan(ctx, t)).filter(Boolean);
  for (const b of batches(plans)) {
    const done = await sendBatch(ctx, b);
    writeState(root, s);
    if (!done) { ctx.again = true; break; }
  }
  if (ctx.head && !ctx.again) s.head = ctx.head;
}

const titleFor = (b) => {
  const names = b.plans.map((p) => p.path);
  return clean(names.length === 1 ? `02-DOCS/wiki/${names[0]}` : names.length ? `${names.length} files: ${names.slice(0, 3).join(', ')}` : 'Parts of a large file', 190);
};

/** Send one batch and settle its files. False: something moved, look again before going on. */
async function sendBatch(ctx, b) {
  const { root, s, client } = ctx;
  const body = { title: titleFor(b), reason: 'Sync of the project wiki (RSC Harness).', ops: b.ops, agent: 'rsc-harness', requestKey: sha(`${s.stamp}\0${JSON.stringify(b.ops)}`) };
  const proposing = s.propose && Date.now() - s.propose < 3_600_000;
  let receipt;
  try {
    try {
      receipt = proposing ? await client.propose(body) : await client.write(body);
      if (!proposing) delete s.propose;
    } catch (e) {
      if (e.code !== 'wiki_write_not_allowed') throw e;
      s.propose = Date.now();
      receipt = await client.propose(body);
    }
    s.canWrite = true;
  } catch (e) {
    if (e.code === 'page_changed' || e.code === 'request_key_reused') { s.stamp = null; return false; }
    if (e.status === 400 && e.problems) return refusedOps(ctx, b, e);
    if (e.status === 403 || e.code === 'brain_archived') { s.canWrite = false; s.deniedAt = Date.now(); ctx.recheck = false; return false; }
    if (e.status === 413 || e.status === 400) {
      for (const p of b.plans) ctx.refused.set(p.path, e.message);
      return true;
    }
    throw e;
  }
  const held = new Map((receipt.held || []).map((h) => [h.op, h]));
  const returned = new Set((receipt.returned || []).map((r) => r.op));
  const waiting = new Set();
  let at = 0;
  // A batch that only carried some parts of one large file has nothing to settle yet.
  const settled = [];
  for (const p of b.plans) {
    const mine = b.ops.length < p.ops.length ? b.ops.map((_, i) => i) : p.ops.map(() => at++);
    if (mine.some((i) => returned.has(i))) continue;
    if (mine.some((i) => held.has(i))) { waiting.add(p); ctx.did.held.push(p.path); continue; }
    settled.push(p);
  }
  for (const p of waiting) {
    const id = sha(p.text);
    if (p.rec) { p.rec.held = id; if (p.from) { delete s.files[p.from]; s.files[p.path] = p.rec; } } else s.files[p.path] = { pages: [], held: id, local: null, served: null, remote: null };
  }
  if (settled.length) await settle(ctx, settled);
  return returned.size === 0;
}

/** What was just written, read back: only what Brain really holds counts as sent. */
async function settle(ctx, plans) {
  const { root, s, client } = ctx;
  const got = await client.read(plans.flatMap((p) => p.pages.map((x) => x.address)));
  for (const p of plans) {
    const pages = p.pages.map((x) => got.get(x.address));
    if (pages.some((x) => !x)) { s.stamp = null; ctx.again = true; continue; }
    const opened = pages.map((x) => open(x.body));
    const text = opened.map((o) => o.chunk).join('');
    const remote = keep(root, text);
    const local = keep(root, p.text);
    if (p.from) delete s.files[p.from];
    s.files[p.path] = {
      pages: pages.map((x, i) => ({ id: x.id, address: x.address, rev: x.revision, len: opened[i].chunk.length })),
      remote, served: remote, local,
      remoteMeta: opened[0].meta || { path: p.path, piece: false, sum: null, parts: p.pages.slice(1).map((x) => x.address) },
    };
    for (const x of pages) { s.items[x.address] = { id: x.id, address: x.address, revision: x.revision, status: x.status, updatedAt: x.updatedAt }; delete s.ignored[x.id]; }
    if (p.from) ctx.did.moved.push(p.path); else ctx.did.pushed.push(p.path);
    if (remote !== local) {
      if (REDACTED.test(text) && introducesRedaction(p.text, text)) ctx.did.redacted.push(p.path);
      // Not a redaction: somebody changed it in the instant between. Agreed is what we sent; theirs comes as a change.
      else { Object.assign(s.files[p.path], { served: local, remote: local, unverified: true }); s.files[p.path].pages.forEach((x, i) => { x.rev = -1; x.len = p.pages[i].len; }); s.stamp = null; ctx.again = true; }
    }
  }
}

function refusedOps(ctx, b, e) {
  const bad = new Map(); // plan → message
  const owner = [];
  for (const p of b.plans) for (let i = 0; i < p.ops.length; i++) owner.push(p);
  for (const x of e.problems) {
    const p = x.op === null || x.op === undefined ? null : owner[x.op] || b.plans[0];
    if (p) bad.set(p, String(x.message)); else for (const q of b.plans) bad.set(q, String(x.message));
  }
  let retry = false;
  for (const [p, message] of bad) {
    if (/is reserved|already taken|already gives the address|changed since|has no revision|There is no page/.test(message)) {
      ctx.s.stamp = null;
      if (/is reserved|already taken|already gives/.test(message)) {
        if (ctx.alternative.has(p.path)) { ctx.refused.set(p.path, message); continue; }
        ctx.alternative.add(p.path);
      }
      retry = true;
    } else ctx.refused.set(p.path, message);
  }
  return !retry && bad.size === b.plans.length;
}

// ------------------------------------------------------------------ one sync

const sentence = {
  pulled: (f) => `Traído${f.length > 1 ? 's' : ''} de Brain: ${listed(f)}.`,
  merged: (f) => `Tu cambio y el de otra persona se han juntado en ${listed(f)}.`,
  moved: () => null,
  pushed: () => null,
  restored: () => null,
  replaced: (f) => `Brain tenía otra versión de ${listed(f)} y la he puesto aquí. La de este repositorio sigue en git y en .rsc/brain/replaced/.`,
  retired: (f) => `Retirado${f.length > 1 ? 's' : ''} en Brain: ${listed(f)}. Queda una copia en .rsc/brain/retired/.`,
  held: (f) => `En Brain esperan el visto bueno de un curador: ${listed(f)}. Aquí ya tienes tu versión.`,
  redacted: (f) => `Brain ha tachado algo que parece un secreto en ${listed(f)}. Aquí sigue tu texto; mira si ese dato debe estar en el wiki.`,
  conflicts: (f) => `Dos cambios chocan en ${listed(f)}. Aquí sigue tu versión y la de Brain está en .rsc/brain/conflicts/${clean(f[0], 90)}. `
    + `Junta las dos en el fichero y di: rsc brain resolve ${clean(f[0], 90)} (o con --mine / --theirs para quedarte con una).`,
};

const emptyDid = () => Object.fromEntries(Object.keys(sentence).map((k) => [k, []]));

/**
 * Bring both sides together. `pushing: false` only brings down. Returns what it did, `null` when another
 * sync holds the lock, or `{ error }` when the brain could not be reached (nothing is lost: what is
 * pending is found again next time, because it is worked out from the files and not from a queue).
 */
export async function sync(root, { pushing = true, wait = 0, patience = 0, deadline = Infinity, timeout = 30_000, env = process.env, fetchImpl, full = false, recheck = false, now = Date.now, client: given } = {}) {
  const c = connection(root);
  if (!c) return { error: 'not-connected' };
  return withLock(root, wait, async () => {
    const s = readState(root) || c.state;
    const client = given || brainClient({ url: c.url, brain: c.brain, env, timeout, patience, deadline, fetchImpl });
    const ctx = { root, s, client, did: emptyDid(), refused: new Map(), alternative: new Set(), coming: new Map(), now, recheck, full };
    let error = null;
    try {
      for (let i = 0; i < 6; i++) {
        ctx.again = false;
        await pull(ctx);
        ctx.full = false;
        writeState(root, s);
        await push(ctx, pushing);
        if (!ctx.again) break;
        writeState(root, s);
      }
      s.lastOk = new Date().toISOString();
      s.lastError = null;
      s.outage = null;
      sweepBases(root, s);
    } catch (e) {
      error = e;
      s.lastError = clean(e.message, 300);
      if (!(e instanceof BrainError)) note(s, `La sincronización con Brain ha fallado: ${clean(e.message)}. Tus ficheros siguen aquí.`);
      else if (e.status === 401) { if (s.outage !== 'signin') { s.outage = 'signin'; note(s, clean(e.message, 300)); } }
      else if (!e.transient) { if (s.outage !== e.code) { s.outage = e.code; note(s, `Brain no deja sincronizar: ${clean(e.message, 300)}`); } }
      else if (e.code !== 'deadline' && !s.outage) { s.outage = 'offline'; note(s, `${clean(e.message)} Sigo trabajando con los ficheros de aquí; lo pendiente subirá cuando vuelva.`); }
    }
    s.refused = Object.fromEntries([...ctx.refused].map(([p, m]) => [p, clean(m, 200)]));
    const newRefused = Object.keys(s.refused).filter((p) => !(s.refusedTold || []).includes(p));
    if (newRefused.length) note(s, `Brain no acepta ${listed(newRefused)}: ${s.refused[newRefused[0]]} Sigue aquí.`);
    s.refusedTold = Object.keys(s.refused);
    const left = Object.keys(s.skipped || {}).filter((p) => !(s.skippedTold || []).includes(p));
    if (left.length) note(s, `No sube${left.length > 1 ? 'n' : ''} a Brain ${listed(left)}: ${s.skipped[left[0]]}. Sigue aquí.`);
    s.skippedTold = Object.keys(s.skipped || {});
    for (const [k, files] of Object.entries(ctx.did)) if (files.length) { const t = sentence[k]([...new Set(files)]); if (t) note(s, t); }
    writeState(root, s);
    return { ...ctx.did, pending: scanPending(root, s), skipped: s.skipped || {}, refused: s.refused, error };
  });
}

/**
 * Does the brain really hold what is here? Everything is read again from the server — nothing remembered
 * counts — put together, and compared byte for byte with the files. `different`: no equal copy there.
 */
export async function verifyCopy(root, { env = process.env, client: given, fetchImpl } = {}) {
  const c = connection(root);
  if (!c) throw new Error('Esta copia no está conectada.');
  const client = given || brainClient({ url: c.url, brain: c.brain, env, patience: 180_000, fetchImpl });
  const there = (await client.index(null, {})).items.filter((i) => i.status !== 'retired');
  const pages = await client.read(there.map((i) => i.address));
  const chunks = new Map([...pages].map(([a, p]) => [a, { ...open(p.body), page: p }]));
  const same = []; const different = [];
  for (const [path, rec] of Object.entries(c.state.files)) {
    const head = rec.pages.length ? chunks.get(rec.pages[0].address) : null;
    const local = readLocal(root, path)?.text;
    let text = null;
    if (head) {
      if (!head.meta && !rec.remoteMeta) text = nativeFile(head.page);
      else {
        const parts = (head.meta ? head.meta.parts : rec.pages.slice(1).map((p) => p.address)).map((a) => chunks.get(a)?.chunk);
        text = parts.includes(undefined) ? null : head.chunk + parts.join('');
      }
    }
    if (local !== undefined && text !== null && local === text) same.push(path); else different.push(path);
  }
  return { same: same.sort(), different: different.sort() };
}

function scanPending(root, s) { try { const c = scan({ root, s }); return c.fresh.length + c.edited.length; } catch { return 0; } }

export function status(root) {
  const want = declared(root);
  const c = connection(root);
  const s = c?.state;
  const local = s ? scan({ root, s: structuredClone(s) }) : null;
  const of = (test) => Object.entries(s?.files || {}).filter(([, r]) => test(r)).map(([p]) => p).sort();
  return {
    store: want ? 'brain' : 'local',
    url: want?.url ?? null,
    brain: want?.brain ?? null,
    connected: Boolean(c),
    signedIn: want ? haveCredential(want.url) : false,
    files: s ? Object.values(s.files).filter((r) => r.pages.length).length : walk(root).size,
    pending: local ? [...local.fresh, ...local.edited].map((x) => x.path).sort() : [],
    waiting: of((r) => r.held), conflicts: of((r) => r.conflict),
    skipped: local ? scanSkipped(root) : {}, refused: s?.refused || {},
    readOnly: s?.canWrite === false,
    lastSync: s?.lastOk ?? null, lastError: s?.lastError ?? null,
  };
}
function scanSkipped(root) { const s = blank(); scan({ root, s }); return s.skipped; }

// ------------------------------------------------------------------ what a person decides

const wikiPath = (root, p) => {
  const abs = isAbsolute(p) ? p : existsSync(resolve(p)) ? resolve(p) : null;
  let rel = p.replace(/^\.\//, '');
  if (abs) { try { const base = realpathSync(join(root, '02-DOCS', 'wiki')); const f = realpathSync(abs); if (f.startsWith(`${base}/`)) rel = f.slice(base.length + 1); } catch { /* as written */ } }
  return rel.replace(/^02-DOCS\/wiki\//, '');
};

/** Settle a conflict: `mine` (the file as it is now, the default), or `theirs`. */
export async function resolveConflict(root, given, how = 'mine', opts = {}) {
  const path = wikiPath(root, given);
  const r = await withLock(root, 5_000, async () => {
    const s = readState(root);
    const rec = s?.files[path];
    if (!rec?.conflict) return { error: `No hay ningún choque en ${path}.` };
    const text = readLocal(root, path)?.text ?? null;
    if (rec.conflict.retired) {
      if (how === 'theirs') { setAside(root, 'retired', path); delete s.files[path]; } else delete s.files[path]; // goes up again as new, over the retired page
    } else if (how === 'theirs') {
      const theirs = kept(root, rec.remote);
      if (theirs === null) return { error: 'No tengo la versión de Brain a mano. Prueba: rsc brain sync' };
      if (text !== null) atomicWrite(join(dirOf(root), 'replaced', ...path.split('/')), text);
      atomicWrite(safeTarget(root, path), theirs);
      Object.assign(rec, { local: rec.remote, served: rec.remote });
      delete rec.conflict;
    } else {
      if (text === null) return { error: `No encuentro ${WIKI}${path}.` };
      if (/^<{7} |^>{7} /m.test(text)) return { error: 'El fichero todavía tiene marcas de choque (<<<<<<<). Quítalas primero.' };
      Object.assign(rec, { local: rec.remote, served: rec.remote });
      delete rec.conflict;
    }
    rmSync(join(dirOf(root), 'conflicts', ...path.split('/')), { force: true });
    writeState(root, s);
    return { path };
  });
  if (!r || r.error) return r || { error: 'Hay otra sincronización en marcha. Prueba en un momento.' };
  return { ...r, sync: await sync(root, { wait: 5_000, ...opts }) };
}

/** Retire a file: its pages leave the wiki in Brain (their history stays) and the file leaves here. */
export async function retire(root, given, opts = {}) {
  const path = wikiPath(root, given);
  const before = await sync(root, { wait: 10_000, ...opts });
  if (!before || before.error) return { error: before?.error?.message || 'Ahora no puedo hablar con Brain.' };
  return withLock(root, 5_000, async () => {
    const c = connection(root);
    const s = readState(root);
    const rec = s.files[path];
    if (!rec?.pages.length) return { error: `${path} no está en Brain.` };
    if (rec.conflict) return { error: `${path} tiene un choque sin resolver: rsc brain resolve ${path}` };
    const client = opts.client || brainClient({ url: c.url, brain: c.brain, env: opts.env, patience: 10_000, fetchImpl: opts.fetchImpl });
    const ops = rec.pages.map((p) => ({ op: 'status', address: p.address, status: 'retired', reason: 'Retired from the project’s working copy.' }));
    const body = { title: `Retire 02-DOCS/wiki/${path}`.slice(0, 190), reason: 'Retired on purpose (rsc brain rm).', ops, agent: 'rsc-harness' };
    let out;
    try { out = await client.write(body); } catch (e) {
      if (e.code !== 'wiki_write_not_allowed') return { error: e.message };
      try { out = await client.propose(body); } catch (x) { return { error: x.message }; }
    }
    if (out.held?.length) return { path, held: true };
    setAside(root, 'retired', path);
    delete s.files[path];
    s.stamp = null;
    writeState(root, s);
    return { path };
  });
}

// ------------------------------------------------------------------ worktrees

/**
 * A linked worktree starts without the wiki (git ignores it). When the main checkout is connected, it
 * takes the agreed versions from there — local and instant — and goes on as its own copy.
 */
export function joinFromMain(root) {
  if (connection(root) || !declared(root)) return false;
  const common = git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!common || !/[\\/]\.git$/.test(common)) return false;
  const main = dirname(common);
  try { if (realpathSync(main) === realpathSync(root)) return false; } catch { return false; }
  const c = connection(main);
  const want = declared(root);
  if (!c || c.url !== want.url || c.brain !== want.brain) return false;
  const s = { ...newState(c.url, c.brain), stamp: null, items: c.state.items, canWrite: c.state.canWrite, propose: c.state.propose };
  for (const [path, rec] of Object.entries(c.state.files)) {
    const text = kept(main, rec.local);
    const served = kept(main, rec.served);
    const remote = kept(main, rec.remote);
    if (!rec.pages.length || rec.conflict || text === null || served === null || remote === null) continue;
    try { if (!readLocal(root, path)) atomicWrite(safeTarget(root, path), text); } catch { continue; }
    [text, served, remote].forEach((t) => keep(root, t));
    s.files[path] = { pages: rec.pages, remote: rec.remote, served: rec.served, local: rec.local, remoteMeta: rec.remoteMeta };
  }
  writeState(root, s);
  return true;
}

// ------------------------------------------------------------------ the hooks

const STALE_OFFER_MS = 6 * 3_600_000;

/** One line for whoever opens a project whose wiki lives in a brain they have not connected to. */
function offer(root) {
  const want = declared(root);
  const file = join(dirOf(root), 'offered');
  try { if (Date.now() - statSync(file).mtimeMs < STALE_OFFER_MS) return ''; } catch { /* never offered */ }
  atomicWrite(file, '');
  return `El wiki de este proyecto vive en RSC Brain (${want.url}, cerebro «${want.brain}») y esta copia no está conectada: faltan sus documentos. `
    + 'Para traerlos: rsc brain connect';
}

/** Before a message: what others changed. Bounded; offline it costs one short wait and says so once. */
export async function onRequest(root, opts = {}) {
  if (!declared(root)) return '';
  if (!connection(root) && !joinFromMain(root)) return offer(root);
  const started = Date.now();
  const offline = readState(root)?.outage === 'offline';
  const r = await sync(root, { pushing: false, wait: 1_000, timeout: offline ? 700 : 2_500, deadline: started + 6_000, ...opts });
  if (r?.error?.code === 'deadline') background(root);
  return await withLock(root, 500, async () => {
    const s = readState(root);
    const said = s.notices.map((n) => clean(n, 700));
    if (said.length) { s.notices = []; writeState(root, s); }
    return said.join('\n');
  }) || '';
}

/** End of a turn: send what changed, without making anybody wait. */
export function onTurn(root) {
  if (!connection(root)) return;
  background(root);
}

export function runtime(execPath = process.execPath, versions = process.versions) {
  return !versions.bun && /^node(?:\.exe)?$/i.test(execPath.split(/[\\/]/).pop()) ? execPath : 'node';
}

function background(root) {
  try {
    if (process.env.RSC_KNOWLEDGE_SYNC_FOREGROUND === '1') { execFileSync(runtime(), [fileURLToPath(import.meta.url), 'sync', root], { stdio: 'ignore', windowsHide: true }); return; }
    spawn(runtime(), [fileURLToPath(import.meta.url), 'sync', root], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch { /* the next turn tries again */ }
}

/** For the synchronous hooks of `knowledge-sync.mjs`: the same two entry points in a process of their own. */
export function requestSync(root) {
  if (!declared(root)) return '';
  try { return execFileSync(runtime(), [fileURLToPath(import.meta.url), 'request', root], { encoding: 'utf8', timeout: 8_500, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
}

const isMain = () => { try { return realpathSync.native(fileURLToPath(import.meta.url)) === realpathSync.native(process.argv[1]); } catch { return false; } };

if (process.argv[1] && isMain()) {
  const [op, root] = process.argv.slice(2);
  try {
    if (op === 'request') process.stdout.write(await onRequest(root));
    // A change made while one sync was under way waits its turn instead of being left for the next message.
    else if (op === 'sync') await sync(root, { wait: 60_000, patience: 60_000 });
  } catch { /* a hook never takes the turn down */ }
}
