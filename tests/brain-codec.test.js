import test from 'node:test';
import assert from 'node:assert/strict';
import { PART_MAX, addressOf, describe, hashedAddress, isAddress, linksOf, open, partAddress, pathOf, pathProblem, seal, sha, split } from '../targets/brain-codec.mjs';

test('a file goes into a page and comes back byte for byte', () => {
  for (const text of ['', 'x', '# A\r\n\r\nb\r\n', 'no final newline', '\n\n\n', '---\ntitle: "x"\n---\n\n# Y\n', '\ufeffbom', 'fin\n\n[rsc-file]: # "v=1; path=x"', '```\nsin cerrar']) {
    const body = seal(text, { path: 'Á b/ñ.md', links: ['a', 'b/c'] });
    const back = open(body);
    assert.equal(back.chunk, text);
    assert.equal(back.meta.path, 'Á b/ñ.md');
  }
});

test('the last line carries the links Brain draws, and the parts of a large file', () => {
  const body = seal('t', { path: 'x.md', parts: ['x-part-1a'], sum: sha('t'), links: ['a/b'] });
  assert.match(body, /\[\[a\/b\]\]/);
  assert.deepEqual(open(body).meta.parts, ['x-part-1a']);
  assert.equal(open(body).meta.sum, sha('t').slice(0, 16));
  assert.equal(open('plain').meta, null);
});

test('every path gives a valid address, and different paths different ones', () => {
  assert.equal(addressOf('sdd/specs/a-b.md'), 'sdd/specs/a-b');
  const odd = ['Á b/ñ.md', 'A b/ñ.md', 'README.md', 'readme_.md', '日本語.md', `${'x'.repeat(230)}.md`, 'a--b.md', 'a_b.md'];
  const all = odd.map(addressOf);
  for (const a of [...all, ...odd.map((p) => partAddress(p, 'chunk'))]) assert.ok(isAddress(a), a);
  assert.equal(new Set(all).size, odd.length);
});

test('the page says where it lives until somebody moves it', () => {
  assert.equal(pathOf(addressOf('README.md'), { path: 'README.md' }), 'README.md');
  assert.equal(pathOf(hashedAddress('a.md'), { path: 'a.md' }), 'a.md');
  assert.equal(pathOf('other/place', { path: 'README.md' }), 'other/place.md');
  assert.equal(pathOf('a/b', null), 'a/b.md');
});

test('a path from the server never leaves the wiki nor lands on a file that gives orders', () => {
  for (const p of ['../x.md', 'a/../../x.md', '/etc/x.md', 'a\\..\\x.md', '.git/x.md', 'a/.hidden.md', 'C:/x.md', 'x.sh', 'a//b.md', 'a/./b.md', 'a\u0000.md', 'CLAUDE.md', 'a/agents.md', 'sub/SKILL.md', 'con.md', 'harness/user-profile.md', 'Harness/User-Profile.md', '', null, 'a\u202e.md']) {
    assert.ok(pathProblem(p), String(p));
  }
  for (const p of ['a.md', 'A b/ñ.md', 'x/y/z.md', '2026-10-09-b1.md']) assert.equal(pathProblem(p), null);
});

test('what Brain shows of a page comes from the file', () => {
  const d = describe('sdd/x.md', '---\ntype: decisions\ntitle: "Un título"\ndescription: >\n  dos\n  líneas\ntags:\n  - a\n  - b\n---\n# Otro\n');
  assert.deepEqual(d, { title: 'Un título', summary: 'dos líneas', type: 'decision', tags: ['a', 'b'] });
  const p = describe('x/mi-doc.md', '# Hola `mundo`\n\nPrimer [párrafo](a.md).\n');
  assert.deepEqual(p, { title: 'Hola mundo', summary: 'Primer párrafo.', type: 'topic', tags: [] });
  assert.equal(describe('x/vacio.md', '').title, 'vacio');
  assert.ok(describe('x.md', `# ${'á'.repeat(900)}`).title.length <= 200);
  assert.equal(describe('index.md', '').type, 'overview');
});

test('links to other wiki files are found wherever the file is', () => {
  assert.deepEqual(linksOf('sdd/specs/x.md', '[a](../decisions.md) [b](y.md#z) [c](https://e.com/x.md) [d](../../../README.md) [e](<con%20espacio.md>) [f](x.md)'), ['sdd/decisions.md', 'sdd/specs/y.md', 'sdd/specs/con espacio.md']);
});

const big = (n, seed = 'l') => Array.from({ length: n }, (_, i) => `${seed} ${i} ${'x'.repeat(70)}\n`).join('');
const same = (parts, text) => assert.equal(parts.map((p) => p.chunk).join(''), text);

test('a large file splits, and a change moves only the part it is in', () => {
  const text = big(8000);
  const first = split(text);
  same(first, text);
  assert.ok(first.length > 5 && first.every((p) => p.chunk.length <= PART_MAX));
  const prev = first.map((p) => p.chunk);
  const changed = (next) => { const s = split(next, prev); same(s, next); assert.ok(s.every((p) => p.chunk.length <= PART_MAX)); assert.ok(s[0].from === 0); return s.filter((p) => p.from === null || prev[p.from] !== p.chunk).length; };
  assert.equal(changed(`${text}one more line\n`), 1);
  assert.equal(changed(text.replace('l 3000 ', 'l 3000 edited ')), 1);
  assert.ok(changed(`new first line\n${text}`) <= 2);
  assert.ok(changed(text.slice(prev[0].length)) <= 1);
  assert.ok(changed(text.slice(0, 1000)) === 1);
  assert.ok(changed('') === 1);
});

test('random edits of a large file never lose a character', () => {
  let text = big(4000); let prev = split(text).map((p) => p.chunk);
  let r = 7; const rnd = (n) => { r = (r * 1103515245 + 12345) % 2147483648; return r % n; };
  for (let i = 0; i < 200; i++) {
    const at = rnd(text.length + 1);
    text = text.slice(0, at) + (rnd(3) ? `\nedit ${i} ${'ñ😀'.repeat(rnd(400))}` : '') + text.slice(Math.min(text.length, at + rnd(3) * rnd(60_000)));
    const s = split(text, prev);
    same(s, text);
    assert.ok(s.every((p) => p.chunk.length <= PART_MAX));
    assert.ok(text === '' || s.every((p, j) => j === 0 || p.chunk.length > 0));
    assert.equal(s[0].from, 0);
    const used = s.map((p) => p.from).filter((x) => x !== null);
    assert.equal(new Set(used).size, used.length);
    prev = s.map((p) => p.chunk);
  }
});

test('a name that some file system takes for an instruction file does not pass', () => {
  for (const p of ['sdd/AGENT\u017f.md', '\u017f\u212aILL.md', 'harness/u\u017fer-profile.md', 'AGENTS.override.md', 'AGENTS\u200b.md', 'x/Claude.local.md']) assert.ok(pathProblem(p), p);
  for (const p of ['agentes.md', 'sdd/skills.md', 'R&D/a b.md']) assert.equal(pathProblem(p), null, p);
});
