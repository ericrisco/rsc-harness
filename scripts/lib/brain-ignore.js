// The block `rsc brain connect` writes in `.gitignore`. Apart from the rest because the installer also takes it
// out (purge) and leaves it out of the plan's digests.
import { normalizeUrl } from '../../targets/brain-client.mjs';

export const BRAIN_BLOCK_START = '# rsc-brain:start';
export const BRAIN_BLOCK_END = '# rsc-brain:end';

/** `{ url, brain }` as the block says it, for a `.rsc.json` rewritten by an rsc from before 5.0, which drops what it does not know. */
export function blockLink(text) {
  const m = String(text).match(/^# The wiki of this project lives in RSC Brain: (\S+) \(([a-z0-9-]+)\)\.\r?$/m);
  try { return m && { url: normalizeUrl(m[1]), brain: m[2] }; } catch { return null; }
}

/** The text without the block and without the blank line that came with it. Everything else, as it was. */
export function stripBrainBlock(text) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const from = lines.indexOf(BRAIN_BLOCK_START);
  if (from < 0) return text;
  const to = lines.indexOf(BRAIN_BLOCK_END, from);
  if (to < 0) return text;
  const before = lines.slice(0, from);
  if (before.length && before.at(-1) === '') before.pop();
  const rest = [...before, ...lines.slice(to + 1)].join(eol);
  return rest && !rest.endsWith('\n') ? `${rest}${eol}` : rest;
}
