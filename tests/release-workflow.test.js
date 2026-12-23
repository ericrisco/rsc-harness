// Publishing to npm goes through OIDC: anything running in a job with id-token can publish.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const yml = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
const jobs = Object.fromEntries(
  yml.slice(yml.indexOf('\njobs:')).split(/\n(?= {2}[a-z]+:\n)/).slice(1).map((j) => [j.match(/^ {2}([a-z]+):/)[1], j]),
);

test('only the release job can publish, from the environment npm trusts, and it holds no token', () => {
  assert.deepEqual(Object.keys(jobs), ['news', 'gates', 'release']);
  assert.doesNotMatch(yml.slice(0, yml.indexOf('\njobs:')), /^ +(id-token|contents): write/m);
  assert.deepEqual(Object.keys(jobs).filter((j) => /id-token: write/.test(jobs[j])), ['release']);
  assert.match(jobs.release, /\n {4}environment: npm\b/);
  assert.doesNotMatch(yml, /NODE_AUTH_TOKEN|secrets\.NPM/);
  assert.match(jobs.release, /npx -y npm@(1[1-9]|[2-9]\d)\.\d+\.\d+ publish --access public/);
});

test('the tests and the development dependencies run without permission to publish, on the commit released', () => {
  assert.match(jobs.gates, /run: npm test\n/);
  assert.match(jobs.gates, /run: npm ci\n/);
  assert.match(jobs.release, /needs: gates\n/);
  assert.match(jobs.release, /ref: \$\{\{ needs\.gates\.outputs\.sha \}\}/);
  assert.match(jobs.release, /npm ci --omit=dev --ignore-scripts/);
  assert.doesNotMatch(jobs.release, /npm test|run: npm ci\n/);
});
