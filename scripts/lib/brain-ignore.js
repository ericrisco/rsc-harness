// The block `rsc brain connect` writes in `.gitignore`. Apart from the rest so the installer can take it
// out (purge) and leave it out of the plan's digests without loading the client.
export const BRAIN_BLOCK_START = '# rsc-brain:start';
export const BRAIN_BLOCK_END = '# rsc-brain:end';

/** `{ url, brain }` as the block says it, for a `.rsc.json` rewritten by an rsc from before 5.0, which drops what it does not know. */
export function blockLink(text) {
  const m = String(text).match(/^# The wiki of this project lives in RSC Brain: (\S+) \(([a-z0-9-]+)\)\.$/m);
  return m ? { url: m[1], brain: m[2] } : null;
}

/** The text without the block and without the blank line that came with it. Everything else, as it was. */
export function stripBrainBlock(text) {
  const lines = text.split('\n');
  const from = lines.indexOf(BRAIN_BLOCK_START);
  if (from < 0) return text;
  const to = lines.indexOf(BRAIN_BLOCK_END, from);
  if (to < 0) return text;
  const before = lines.slice(0, from);
  if (before.length && before.at(-1) === '') before.pop();
  const rest = [...before, ...lines.slice(to + 1)].join('\n');
  return rest && !rest.endsWith('\n') ? `${rest}\n` : rest;
}
