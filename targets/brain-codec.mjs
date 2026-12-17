// A wiki file as RSC Brain pages, and back, byte for byte.
//
// The body of a page is the whole file, untouched, and then one line that Markdown does not render (a
// link reference definition) with what a page has no field for: the exact path, the other pages of a
// large file, and the pages it links to. The addresses inside `[[…]]` in that line are what draws the
// graph in Brain. Taking the line away gives the file back exactly.
//
// Standalone on purpose, like every hook module: nothing but Node.
import { createHash } from 'node:crypto';
import { posix } from 'node:path';

export const sha = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

/** Brain takes 100,000 characters per page; the rest is for the last line. */
export const PART_TARGET = 80_000;
export const PART_MAX = 88_000;
const LINKS_MAX = 8_000;
const ADDRESS = /^[a-z0-9]+(-[a-z0-9]+)*(\/[a-z0-9]+(-[a-z0-9]+)*)*$/;
export const isAddress = (a) => typeof a === 'string' && a.length <= 200 && ADDRESS.test(a);

// ------------------------------------------------------------------ paths

/** Never travels: one person's dials, what the installer owns, and the files an assistant obeys on sight. */
export const LOCAL_ONLY = Object.freeze(['harness/user-profile.md', 'harness/installation-plan.md']);
const INSTRUCTIONS = /^(?:claude|agents|gemini|skill)(?:\..*)?\.md$/;
/** Two names a file system may take for the same file: case, long s, the Kelvin sign, invisible characters. */
export const fold = (text) => text.normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, '').toUpperCase().toLowerCase();
const RESERVED = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;

/**
 * Why a path under `02-DOCS/wiki/` may not travel, or null. The same rule both ways: a server never
 * makes this write outside the wiki, onto a hidden file, or onto a file that gives orders to the agent.
 */
export function pathProblem(path) {
  if (typeof path !== 'string' || !path || path.length > 400) return 'ruta no válida';
  if (!/\.md$/.test(path)) return 'no es un .md';
  // eslint-disable-next-line no-control-regex
  if (/[\\:\u0000-\u001f\u007f<>"|?*‪-‮⁦-⁩]/.test(path)) return 'la ruta lleva caracteres que no valen en todos los sistemas';
  for (const part of path.split('/')) {
    if (!part || part === '.' || part === '..' || part.startsWith('.')) return 'ruta oculta o que sale de la carpeta';
    if (/[. ]$/.test(part) || RESERVED.test(part) || Buffer.byteLength(part) > 240) return 'nombre que no vale en todos los sistemas';
  }
  if (LOCAL_ONLY.includes(fold(path))) return 'es personal o del instalador';
  if (INSTRUCTIONS.test(fold(path.split('/').pop()))) return 'es un fichero de instrucciones del agente: va por git';
  return null;
}

const slugify = (text) => text.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'x';
const short = (text, n = 8) => sha(text).slice(0, n);

function slugPath(path, max) {
  const s = path.replace(/\.md$/, '').split('/').map(slugify).join('/');
  return s.length <= max ? s : s.slice(0, max).replace(/[-/]+$/, '');
}

/** The address with a fingerprint of the exact path: for names Brain cannot hold, or when the plain one is taken. */
export const hashedAddress = (path) => `${slugPath(path, 180)}-${short(path)}`;
export function addressOf(path) {
  const plain = path.replace(/\.md$/, '');
  return isAddress(plain) ? plain : hashedAddress(path);
}
export const partAddress = (path, chunk) => `${slugPath(path, 170)}-part-${short(`${path}\0${chunk}`, 10)}`;

/**
 * Where a page lives on disk. The line names the exact path, and it counts while the page is still at an
 * address that path gives; a page somebody moved in the web is where its new address says.
 */
export function pathOf(address, meta) {
  if (meta?.path && (address === addressOf(meta.path) || address === hashedAddress(meta.path))) return meta.path;
  return `${address}.md`;
}

// ------------------------------------------------------------------ what a page says about a file

const cut = (text, max) => {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  return `${t.slice(0, max - 1).replace(/[\ud800-\udbff]$/, '').trimEnd()}…`;
};

function frontmatterOf(text) {
  const m = text.replace(/^﻿/, '').match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  const out = {};
  if (!m) return { fm: out, body: text };
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^([A-Za-z_][\w-]*):[ \t]*(.*)$/);
    if (!kv) continue;
    let value = kv[2].trim();
    if (/^[>|][+-]?$/.test(value)) {
      const block = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) block.push(lines[++i].trim());
      value = block.join(' ');
    } else if (!value) {
      const items = [];
      while (i + 1 < lines.length && /^\s*-\s+/.test(lines[i + 1])) items.push(lines[++i].replace(/^\s*-\s+/, '').trim());
      if (items.length) value = `[${items.join(', ')}]`;
    }
    out[kv[1].toLowerCase()] = value.replace(/^(["'])(.*)\1$/, '$2');
  }
  return { fm: out, body: text.slice(m[0].length) };
}

const TYPES = new Set(['topic', 'entity', 'decision', 'guide', 'agent', 'source', 'overview']);
const TYPE_OF = { index: 'overview', overview: 'overview', decisions: 'decision', adr: 'decision', runbook: 'guide', howto: 'guide', how_to: 'guide', playbook: 'guide' };

/** Title, summary, type and tags for Brain, from what the file already says. */
export function describe(path, text) {
  const { fm, body } = frontmatterOf(text);
  const name = path.replace(/\.md$/, '').split('/').pop();
  const h1 = body.slice(0, 4000).match(/^#[ \t]+(.+?)[ \t]*#*[ \t]*$/m)?.[1]?.replace(/[`*]/g, '');
  const para = body.slice(0, 8000).split(/\r?\n\s*\r?\n/).map((p) => p.trim())
    .find((p) => p && !/^(#|```|~~~|\||<|!\[|- |\* |\d+\. |>|---)/.test(p));
  const raw = (fm.type || '').toLowerCase();
  const type = TYPES.has(raw) ? raw : TYPE_OF[raw] || (name === 'index' ? 'overview' : /^decisions?$/.test(name) ? 'decision' : 'topic');
  const tags = (fm.tags || '').replace(/^\[|\]$/g, '').split(',')
    .map((t) => cut(t.replace(/^\s*["'#]+|["']+\s*$/g, ''), 40)).filter(Boolean);
  return {
    title: cut(fm.title || h1 || name, 200) || name.slice(0, 200),
    summary: cut(fm.description || fm.summary || (para || '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[`*]/g, ''), 300),
    type,
    tags: [...new Set(tags)].slice(0, 20),
  };
}

/** The wiki files this one links to, as paths below the wiki, in the order they appear. */
export function linksOf(path, text) {
  const out = new Set();
  const dir = posix.dirname(path);
  for (const m of text.matchAll(/\]\(\s*<?([^)\s>#?]+\.md)(?:[#?][^)\s>]*)?>?(?:\s+"[^"\n]*")?\s*\)/g)) {
    let target = m[1];
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
    try { target = decodeURIComponent(target); } catch { /* as written */ }
    const p = target.startsWith('/') ? target.replace(/^\/+(?:02-DOCS\/)?(?:wiki\/)?/, '') : posix.normalize(posix.join(dir, target));
    if (!p.startsWith('..') && p !== path) out.add(p);
  }
  return [...out];
}

// ------------------------------------------------------------------ the last line

const LINE = /\n\n\[rsc-file\]: # "([^"\n]*)"\s*$/;

/** `parts`: the addresses of the other pages of a large file, in order. `sum`: of the whole file, only then. */
export function seal(chunk, { path, piece = false, parts = [], sum, links = [] }) {
  const fields = ['v=1', `path=${encodeURIComponent(path)}`];
  if (piece) fields.push('piece=1');
  if (parts.length) fields.push(`sum=${sum.slice(0, 16)}`, `parts=${parts.map((a) => `[[${a}]]`).join(' ')}`);
  let shown = '';
  for (const a of links) {
    const next = `${shown ? `${shown} ` : ''}[[${a}]]`;
    if (next.length > LINKS_MAX) break;
    shown = next;
  }
  if (shown) fields.push(`links=${shown}`);
  return `${chunk}\n\n[rsc-file]: # "${fields.join('; ')}"`;
}

/** `{ chunk, meta }`; `meta` null for a page that did not come from a file. */
export function open(body) {
  const m = body.match(LINE);
  if (!m) return { chunk: body, meta: null };
  const f = Object.fromEntries(m[1].split('; ').map((x) => { const i = x.indexOf('='); return [x.slice(0, i), x.slice(i + 1)]; }));
  let path = null;
  try { path = decodeURIComponent(f.path || ''); } catch { /* damaged: the address decides */ }
  return {
    chunk: body.slice(0, m.index),
    meta: {
      path,
      piece: f.piece === '1',
      sum: f.sum || null,
      parts: [...(f.parts || '').matchAll(/\[\[([^\]]+)\]\]/g)].map((x) => x[1]).filter(isAddress),
    },
  };
}

/** A page made in Brain, as a wiki file: what the page knows goes in the header the wiki uses. */
export function nativeFile(page) {
  const q = (s) => JSON.stringify(String(s).replace(/\s+/g, ' '));
  const fm = [`type: ${page.type}`, `title: ${q(page.title)}`];
  if (page.summary) fm.push(`description: ${q(page.summary)}`);
  if (page.tags?.length) fm.push(`tags: [${page.tags.map((t) => String(t).replace(/[[\],\n]/g, ' ').trim()).join(', ')}]`);
  return `---\n${fm.join('\n')}\n---\n\n${page.body}${page.body.endsWith('\n') ? '' : '\n'}`;
}

// ------------------------------------------------------------------ large files

function pieces(text) {
  const out = [];
  let at = 0;
  while (text.length - at > PART_MAX) {
    let end = text.lastIndexOf('\n', at + PART_TARGET) + 1;
    if (end <= at + PART_TARGET * 0.5) {
      end = at + PART_TARGET;
      if (/[\ud800-\udbff]/.test(text[end - 1])) end -= 1;
    }
    out.push(text.slice(at, end));
    at = end;
  }
  out.push(text.slice(at));
  return out;
}

/**
 * Split a file, moving as little as it can from how it was split before (`prev`): what did not change
 * keeps its page. Returns `[{ chunk, from }]`, `from` being the old part whose page it reuses, or null.
 */
export function split(text, prev = []) {
  let head = 0;
  let at = 0;
  while (head < prev.length && prev[head] && text.startsWith(prev[head], at)) { at += prev[head].length; head += 1; }
  let tail = prev.length;
  let end = text.length;
  while (tail > head && prev[tail - 1] && end - prev[tail - 1].length >= at
    && text.startsWith(prev[tail - 1], end - prev[tail - 1].length)) { end -= prev[tail - 1].length; tail -= 1; }
  // A little text between parts goes into a neighbour instead of becoming a page of its own, and the
  // first part always has something in it: its page is the one that stands for the file.
  if (end > at && head > 0 && end - at < PART_TARGET / 4) { head -= 1; at -= prev[head].length; }
  if (head === 0 && tail < prev.length && (end === at || tail === 0)) { end += prev[tail].length; tail += 1; }
  const middle = end > at || !prev.length || (head === 0 && tail === prev.length) ? pieces(text.slice(at, end)) : [];
  const out = [];
  for (let i = 0; i < head; i++) out.push({ chunk: prev[i], from: i });
  middle.forEach((chunk, i) => out.push({ chunk, from: head + i < tail ? head + i : null }));
  for (let i = tail; i < prev.length; i++) out.push({ chunk: prev[i], from: i });
  return out;
}
