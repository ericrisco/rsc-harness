// `rsc brain …`: what a person (or the agent for them) says about where the wiki lives.
import { readFileSync } from 'node:fs';
import { emitKeypressEvents } from 'node:readline';
import { brainClient, haveCredential, normalizeUrl, saveCredential } from '../../targets/brain-client.mjs';
import { clean, connection, declared, resolveConflict, retire, status, sync } from '../../targets/brain-store.mjs';
import { browserLogin, connect, disconnect, tokenLogin } from './brain-connect.js';
import { isInteractive, say, select } from './ui.js';

export const BRAIN_HELP = [
  'Use: npx @ericrisco/rsc brain <orden>',
  '  connect [url] [--brain <nombre>]   el wiki (02-DOCS/wiki/) pasa a vivir en un RSC Brain; los ficheros quedan como copia de trabajo',
  '                                     --keep-git: git los sigue guardando también',
  '                                     --move: cambia a otro servidor una copia que ya estaba conectada',
  '  disconnect [--force]               el wiki vuelve al repositorio, con los mismos bytes',
  '  status [--json]                    dónde vive, qué falta por subir y qué choca',
  '  sync                               baja y sube ahora (se hace solo en cada mensaje y al acabar cada turno)',
  '                                     --accept-removals: si en Brain faltan de golpe muchos documentos, los quita también aquí',
  '  search "<palabras>" [--all] [--json]   busca por palabras y enlaces, y por significado si el servidor lo tiene; --all: en todos tus cerebros',
  '  context ["<tarea>"]                lo que el cerebro sabe de una tarea',
  '  resolve <fichero> [--mine|--theirs]    cierra un choque: tu fichero como está, o la versión de Brain',
  '  rm <fichero>                       retira un documento en Brain (su historia se queda allí)',
  '  login [url]                        entra por el navegador',
  '                                     --token-stdin o --token-file <f>: con una llave hecha en Brain',
  '  logout [url]                       olvida la llave de ese servidor en esta máquina',
].join('\n');

/** Ask for a key without showing it. */
async function hidden(question) {
  const { stdin, stdout } = process;
  stdout.write(question);
  emitKeypressEvents(stdin);
  stdin.setRawMode(true);
  stdin.resume();
  return new Promise((ok, no) => {
    let text = '';
    const done = (end) => { stdin.off('keypress', on); stdin.setRawMode(false); stdin.pause(); stdout.write('\n'); end(); };
    const on = (s, key = {}) => {
      if (key.ctrl && key.name === 'c') done(() => no(new Error('Cancelado.')));
      else if (key.name === 'return' || key.name === 'enter') done(() => ok(text));
      else if (key.name === 'backspace') text = text.slice(0, -1);
      else if (s && !key.ctrl) text += s;
    };
    stdin.on('keypress', on);
  });
}

export async function signIn(url, { flags = {}, env = process.env } = {}) {
  if (flags['token-stdin']) return tokenLogin(url, readFileSync(0, 'utf8'), { env });
  if (flags['token-file']) return tokenLogin(url, readFileSync(flags['token-file'], 'utf8'), { env });
  if (isInteractive()) {
    const how = await select(`¿Cómo entras en ${url}?`, [
      { key: 'browser', label: 'Por el navegador' },
      { key: 'token', label: 'Con una llave hecha en Brain (no se verá al pegarla)' },
    ]);
    if (how === 'token') return tokenLogin(url, await hidden('Llave: '), { env });
  }
  return browserLogin(url, { env, say });
}

export function parse(args) {
  const flags = {}; const words = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('--')) { words.push(a); continue; }
    const name = a.slice(2);
    if (['brain', 'token-file', 'limit', 'target'].includes(name)) {
      const value = args[i += 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`A --${name} le falta su valor.`);
      flags[name] = value;
    } else if (name === 'token' || name.startsWith('token=')) throw new Error('Una llave no se pasa como argumento: quedaría a la vista. Usa --token-stdin, --token-file o el navegador.');
    else flags[name] = true;
  }
  return { flags, words };
}

const few = (list, max = 20) => list.slice(0, max).map((p) => `  ${clean(p, 200)}`).concat(list.length > max ? [`  … y ${list.length - max} más`] : []);

export function connectReport(r) {
  const out = [`El wiki vive en RSC Brain: «${r.brain}» en ${r.url}.`, `${r.files} documentos, ${r.verified} comprobados byte a byte contra el servidor.`];
  if (r.readOnly) out.push('En este cerebro solo tienes lectura: lo que cambies aquí no sube.');
  if (r.conflicts.length) {
    out.push(`Hay ${r.conflicts.length} con dos versiones distintas. Aquí está la tuya y en .rsc/brain/conflicts/ la de Brain:`, ...few(r.conflicts),
      'Elige en cada uno (rsc brain resolve <fichero> --mine | --theirs) y repite rsc brain connect. Hasta entonces git los sigue guardando todos.');
  } else if (r.stays.length) {
    out.push(`${r.stays.length} se quedan en git porque Brain no tiene una copia igual:`,
      ...few(r.stays.map((p) => `${p}${r.reasons[p] ? ` — ${r.reasons[p]}` : r.waiting.includes(p) ? ' — espera a un curador' : ''}`)));
  }
  if (r.decoupled) out.push(r.untracked ? `git ha dejado de guardar ${r.untracked}: siguen en el disco y en el historial. Falta un commit con .gitignore, .rsc.json y esas bajas para que el equipo lo reciba.` : 'git ya no guarda el wiki. Comitea .rsc.json y .gitignore para que el equipo lo reciba.');
  else if (r.keepGit) out.push('git los sigue guardando también (--keep-git).');
  out.push('Para volver atrás: rsc brain disconnect');
  return out.join('\n');
}

const told = (root, r) => {
  if (!r) return 'Hay otra sincronización en marcha.';
  const n = (k, one, many) => (r[k]?.length ? [`${r[k].length} ${r[k].length === 1 ? one : many}`] : []);
  const parts = [...n('pulled', 'traído', 'traídos'), ...n('pushed', 'subido', 'subidos'), ...n('merged', 'juntado', 'juntados'), ...n('moved', 'movido', 'movidos'),
    ...n('retired', 'retirado', 'retirados'), ...n('held', 'a la espera de un curador', 'a la espera de un curador'), ...n('conflicts', 'con choque', 'con choque')];
  const left = r.pending ? `Quedan ${r.pending} sin subir: rsc brain status` : '';
  return [parts.length ? `${parts.join(', ')}.` : left ? '' : 'Todo al día.', left, ...(connection(root)?.state.notices || []).map((t) => clean(t, 700))].filter(Boolean).join('\n');
};

const need = (root) => {
  const c = connection(root);
  if (!c) throw new Error(declared(root) ? 'Esta copia no está conectada. Conéctala: rsc brain connect' : 'El wiki de este proyecto vive en el repositorio. Para llevarlo a un Brain: rsc brain connect <url>');
  return c;
};

/** Runs one order. Returns the exit code; what goes wrong is said in one line, never as a trace. */
export async function runBrain(args, { cwd = process.cwd(), env = process.env, refresh } = {}) {
  let flags; let words;
  try { ({ flags, words } = parse(args)); } catch (e) { console.error(e.message); return 2; }
  const [op = 'status', ...rest] = words;
  const json = (x) => { process.stdout.write(`${JSON.stringify(x, null, 2)}\n`); return 0; };
  const server = () => { const u = rest[0] || declared(cwd)?.url || env.RSC_BRAIN_URL; if (!u) throw new Error('Di la dirección de tu Brain, por ejemplo: https://brain.ejemplo.com'); return normalizeUrl(u); };
  try {
    switch (op) {
      case 'connect': {
        const r = await connect({
          cwd, env, refresh, say: flags.json ? () => {} : say, url: rest[0], brain: flags.brain, keepGit: flags['keep-git'] ? true : undefined, move: Boolean(flags.move),
          signIn: (url) => signIn(url, { flags, env }),
          pick: isInteractive() ? (all) => select('¿En qué cerebro?', all.map((b) => ({ key: b.slug, label: `${clean(b.name || b.slug)} (${b.slug})` }))) : undefined,
        });
        if (flags.json) json(r); else say(connectReport(r));
        return r.conflicts.length ? 1 : 0;
      }
      case 'disconnect': {
        const r = await disconnect({ cwd, env, force: Boolean(flags.force) });
        say(`El wiki vuelve a vivir en el repositorio: ${r.files} documentos, los mismos bytes. git ya los tiene preparados para el próximo commit.\nEn Brain («${r.brain}») se queda su copia.`);
        return 0;
      }
      case 'status': {
        const s = status(cwd);
        if (flags.json) return json(s);
        if (s.store === 'local') { say(`El wiki vive en el repositorio (${s.files} documentos). Para llevarlo a un Brain: rsc brain connect <url>`); return 0; }
        say(`El wiki vive en RSC Brain: «${s.brain}» en ${s.url}.`);
        if (!s.connected) { say('Esta copia no está conectada. Conéctala: rsc brain connect'); return 1; }
        if (!s.signedIn) say(`No hay sesión en esta máquina. Entra con: rsc brain login ${s.url}`);
        say(`${s.files} documentos. Última sincronización: ${s.lastSync || 'ninguna'}.${s.lastError ? ` Último fallo: ${clean(s.lastError)}` : ''}`);
        for (const [k, label] of [['pending', 'Por subir'], ['conflicts', 'Con choque'], ['waiting', 'Esperan a un curador']]) if (s[k].length) say([`${label}: ${s[k].length}`, ...few(s[k])].join('\n'));
        const no = { ...s.skipped, ...s.refused };
        if (Object.keys(s.blocked).length) say(['No bajan ni suben hasta que lo arregles:', ...few(Object.entries(s.blocked).map(([p, reason]) => `${p} — ${reason}`))].join('\n'));
        if (Object.keys(no).length) say(['No suben:', ...few(Object.entries(no).map(([p, reason]) => `${p} — ${reason}`))].join('\n'));
        if (s.readOnly) say('Solo tienes lectura en este cerebro.');
        return 0;
      }
      case 'sync': {
        need(cwd);
        const r = await sync(cwd, { env, wait: 60_000, patience: 120_000, recheck: true, full: Boolean(flags.full), accept: Boolean(flags['accept-removals']) });
        if (r?.error) throw r.error;
        if (flags.json) return json(r);
        say(told(cwd, r));
        return r?.conflicts?.length ? 1 : 0;
      }
      case 'search': {
        const c = need(cwd);
        if (!rest.length) throw new Error('Di qué buscas: rsc brain search "cómo se despliega"');
        const r = await brainClient({ ...c, env, patience: 10_000 }).search(rest.join(' '), { all: Boolean(flags.all), limit: Math.min(Math.max(Number(flags.limit) || 8, 1), 30) });
        return flags.json ? json(r) : (say(found(c, r)), 0);
      }
      case 'context': {
        const c = need(cwd);
        return json(await brainClient({ ...c, env, patience: 10_000 }).context(rest.join(' ')));
      }
      case 'resolve': {
        need(cwd);
        if (!rest[0]) throw new Error('Di qué fichero: rsc brain resolve <fichero>');
        const r = await resolveConflict(cwd, rest[0], flags.theirs ? 'theirs' : 'mine', { env });
        if (r.error) throw new Error(r.error);
        say(`Resuelto: ${clean(r.path, 200)}. ${told(cwd, r.sync)}`);
        return 0;
      }
      case 'rm': {
        need(cwd);
        if (!rest[0]) throw new Error('Di qué fichero: rsc brain rm <fichero>');
        const r = await retire(cwd, rest[0], { env });
        if (!r || r.error) throw new Error(r?.error || 'Hay otra sincronización en marcha.');
        say(r.held ? `Pedido: un curador tiene que dar el visto bueno para retirar ${clean(r.path, 200)}.` : `Retirado: ${clean(r.path, 200)}. Queda una copia en .rsc/brain/retired/ y su historia en Brain.`);
        return 0;
      }
      case 'login': { const url = await signIn(server(), { flags, env }); say(`Dentro de ${url}. La llave está en tu carpeta personal, no en el proyecto.`); return 0; }
      case 'logout': {
        const url = server();
        if (!haveCredential(url, env)) { say(`No había ninguna llave de ${url} aquí.`); return 0; }
        await saveCredential(url, null, env);
        say(`Olvidada la llave de ${url} en esta máquina. Para anularla del todo, revócala en Brain.`);
        return 0;
      }
      default:
        console.error(BRAIN_HELP);
        return 2;
    }
  } catch (e) {
    console.error(`rsc brain: ${clean(e.message || e, 600)}`);
    return 1;
  }
}

/** Results with the file to open when it is here, which is nearly always. */
function found(c, r) {
  const files = new Map(Object.entries(c.state.files).flatMap(([path, f]) => f.pages.map((p) => [p.address, path])));
  const hits = [...(r.items || []), ...(r.neighbours || [])];
  if (!hits.length) return 'Nada sobre eso en el cerebro.';
  const seen = new Set();
  const out = [];
  for (const h of hits) {
    const address = h.address || h.id;
    const path = files.get(address);
    const where = path ? `02-DOCS/wiki/${path}` : `${h.brain}:${address}`;
    if (seen.has(where)) continue;
    seen.add(where);
    out.push(`${clean(where, 200)}\n  ${clean(h.title || '', 160)}${h.snippet ? ` — ${clean(h.snippet, 300)}` : ''}`);
  }
  return out.join('\n');
}
