import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { noEmojiBody, NO_EMOJI_RULE } from '../targets/emoji-policy.mjs';

// E2E 2026-12-19 (F15, second look): under any locale, the session-start context mixed an English
// body with Spanish sections — «## Orientación (siempre)», «Habla con la voz de orient…», the example
// «Para esto instalaría <id>… ¿La instalo? (sí/no)», «## 5. «Recuerda esto»», «ramas y PR». The text
// rsc injects is written in one language, English, and tells the agent to answer in the person's
// language instead of carrying Spanish examples. Words a PERSON may type (trigger phrases) may still
// be quoted in any language: they are input, not instructions.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

const SPANISH_INSTRUCTIONS = [
  /Orientación \(siempre\)/, /Habla con la voz/, /Cierra cada turno/, /Nunca termines en seco/,
  /Para esto instalaría/, /¿La instalo\?/, /## 5\. «Recuerda esto»/, /«ramas y PR»/, /bloque-brújula/,
  /Protocolo completo/, /Defiere a/,
];

test('one language: the always-on body is English and leaves the reply language to the person', () => {
  const body = read('skills/suggest/SKILL.md');
  for (const re of SPANISH_INSTRUCTIONS) assert.doesNotMatch(body, re);
  assert.match(body, /in the person's language/);
});

test('one language: no catalog skill carries the Spanish orientation footer', () => {
  const offenders = readdirSync(join(ROOT, 'skills')).filter((id) => {
    const p = join(ROOT, 'skills', id, 'SKILL.md');
    return existsSync(p) && /Orientación \(siempre\)|Habla con la voz de `orient`/.test(readFileSync(p, 'utf8'));
  });
  assert.deepEqual(offenders, []);
});

test('one language: orient shows its labels and its first question in English, to be said in the person\'s language', () => {
  const orient = read('skills/orient/SKILL.md');
  assert.doesNotMatch(orient, /¿Te hablo en lenguaje técnico/);
  assert.doesNotMatch(orient, /📍 Dónde estás —|The labels are shown in Spanish|ends in seco/);
  assert.match(orient, /📍 Where you are —/);
  assert.match(orient, /write them in the person's language/);
});

test('one language: with emoji off, the compass words are English and said in the person\'s language', () => {
  const out = noEmojiBody(read('skills/suggest/SKILL.md'));
  for (const word of ['Where you are:', 'Next:', 'Done:', 'Decided:']) assert.ok(out.includes(word), word);
  assert.doesNotMatch(out, /Dónde estás|Siguiente:|Hecho:|Decidido:/);
  assert.match(NO_EMOJI_RULE, /in the person's language/);
});

test('one language: the default-branch signals and the isolation note are English', async () => {
  const src = read('targets/trunk-policy.mjs') + read('targets/session-memory-adapter.mjs') + read('targets/knowledge-wiring.js');
  for (const re of [/personas en los últimos/, /despliegue \(/, /ramas y PR, decidido/, /rsc · aislamiento/, /otra sesión está trabajando/, /Cuéntale esto al usuario/]) {
    assert.doesNotMatch(src, re);
  }
});
