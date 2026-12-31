// Publishing to npm goes through OIDC: anything running in a job with id-token can publish.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Without comments, which GitHub ignores: a commented-out step does not count and a remark breaks nothing.
const yml = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8').replace(/(^|\s)#.*$/gm, '$1').replace(/[ \t]+$/gm, '');
const at = yml.indexOf('\njobs:');
const jobs = Object.fromEntries(yml.slice(at).split(/\n(?= {2}[\w-]+:)/).slice(1).map((j) => [j.match(/^ {2}([\w-]+):/)[1], j]));

test('only the release job can publish, from the environment npm trusts, and it holds no token', () => {
  assert.deepEqual(Object.keys(jobs), ['news', 'gates', 'release']);
  assert.match(yml.slice(0, at), /\npermissions:\n {2}contents: read\n(?! )/);
  assert.deepEqual(Object.keys(jobs).filter((j) => /permissions:/.test(jobs[j])), ['release']);
  assert.match(jobs.release, /\n {4}environment: npm\n/);
  assert.deepEqual(yml.match(/\bsecrets\b[^ }]*/g), ['secrets.GITHUB_TOKEN']);
  assert.doesNotMatch(yml, /NODE_AUTH_TOKEN|_authToken/);
  // the whole line: a --dry-run or an `|| true` left behind would tag a version npm does not have
  const publishes = jobs.release.match(/.*\bpublish --?.*|.*\bnpm publish.*/g).map((l) => l.trim().replace(/npm@11\.\d{2}\.\d+/, 'npm@11'));
  assert.deepEqual(publishes, ['npx -y npm@11 publish --access public']);
  assert.deepEqual(jobs.release.match(/uses: \S+/g).filter((u) => !/@[0-9a-f]{40}$/.test(u)), [], 'actions by their exact commit');
});

test('nothing is released unless the gates passed, and the gates run without permission to publish', () => {
  assert.match(jobs.gates, /run: npm test\n/);
  assert.match(jobs.gates, /run: npm ci\n/);
  assert.doesNotMatch(yml, /continue-on-error|\n {4}if: (?!needs\.news)/);
  assert.doesNotMatch(jobs.gates, /\n {6}(- | {2})if:/);
  assert.match(jobs.release, /\n {4}needs: (gates|\[gates\])\n/);
  assert.match(jobs.release, /ref: \$\{\{ needs\.gates\.outputs\.sha \}\}/);
  assert.match(jobs.release, /\n {8}if: github\.run_attempt > 1\n {8}run: \|\n {10}if \[ "\$\(git rev-parse HEAD\)" != "\$\(git rev-parse origin\/main\)" \]; then\n.*\n {12}exit 1\n {10}fi\n[\s\S]* publish --access/, 'a re-run does not publish old code');
  assert.deepEqual(jobs.release.match(/\bnpm (ci|i|install|test|t|run|exec)\b.*|node --test.*/g), ['npm ci --omit=dev --ignore-scripts']);
  assert.doesNotMatch(jobs.release, /\bnpx (?!-y npm@11\.)|\bnpm clean-install|\b(ba)?sh \S|\bnode \S+\.m?js/, 'no other tool next to id-token');
});
