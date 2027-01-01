// Static guards on .github/workflows: the properties that, once lost, fail
// silently (a hung job, a merge nothing tested, a suite that stops running).
// node:test and node:assert are built in, so CI runs this with no install.
//
// Usage: node --test tool/workflows.test.mjs

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../..');
const workflowsDir = path.join(repoRoot, '.github', 'workflows');
const read = (name) => readFileSync(path.join(workflowsDir, name), 'utf8');

/** The job blocks of a workflow: `{ id, body }` for each key under `jobs:`. */
function jobs(text) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => /^jobs:\s*$/.test(line));
  assert.notEqual(start, -1, 'a workflow has a jobs: section');
  const out = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break; // the next top-level key
    const id = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line)?.[1];
    if (id !== undefined) out.push({ id, body: [] });
    else out.at(-1)?.body.push(line);
  }
  return out.map(({ id, body }) => ({ id, body: body.join('\n') }));
}

test('every job in every workflow has a timeout-minutes cap', () => {
  for (const file of readdirSync(workflowsDir).filter((f) => /\.ya?ml$/.test(f))) {
    const found = jobs(read(file));
    assert.ok(found.length > 0, `${file}: no jobs found, so nothing was checked`);
    for (const job of found) {
      assert.match(job.body, /^ {4}timeout-minutes: *\d+/m, `${file}: job ${job.id} has no timeout-minutes`);
    }
  }
});

test('Dependabot merges wait for ci.yml to pass, then dispatch it on main', () => {
  const text = read('dependabot-merge.yml');
  assert.match(text, /^ {2}actions: write$/m, 'dispatching ci.yml needs actions: write');
  assert.match(text, /\.workflowName == "ci"/, 'a pull request waits for a check from the ci workflow');
  assert.match(text, /\[ "\$ci" -eq 0 \]/, 'no ci check yet means no merge');
  assert.match(text, /gh workflow run ci\.yml --ref main/, 'the merged tip gets a ci.yml run');
});

test('the Test job holds a count floor and skip ceiling', () => {
  const test = jobs(read('ci.yml')).find((job) => job.id === 'test');
  assert.ok(test, 'ci.yml has a test job');
  assert.match(test.body, /MIN_TESTS: "\d+"/);
  assert.match(test.body, /MAX_SKIPPED: "\d+"/);
  assert.match(test.body, /tool\/test-floor\.mjs .*--min-tests "\$MIN_TESTS" --max-skipped "\$MAX_SKIPPED"/);
  assert.match(test.body, /shell: bash\n\s+run: pnpm -r test 2>&1 \| tee/, 'pipefail, so a failing test fails the step');
});

test('the CXP interop job runs the crux_cxp cross-runs and may not skip them', () => {
  const interop = jobs(read('ci.yml')).find((job) => job.id === 'cxp-interop');
  assert.ok(interop, 'ci.yml has a cxp-interop job');
  assert.match(interop.body, /CRUX_CXP_INTEROP: require/);
  assert.match(interop.body, /CRUX_SHARED_DIR: /);
  assert.match(interop.body, /test\/cxp\/dart-interop\.test\.ts/);
  assert.match(interop.body, /test\/cxp\/design-id-conformance\.test\.ts/);
  assert.match(interop.body, /WAVECRUX_DIR: /);
  assert.match(interop.body, /pnpm --filter wavecrux exec vitest run test\/links\/cocotb-corpus\.test\.ts/);
  assert.match(
    interop.body,
    /pnpm --filter wavecrux exec vitest run test\/links\/time-corpus\.test\.ts/,
    'the WaveCrux link time grammar runs against the shared corpus',
  );
  assert.equal(
    interop.body.match(/CRUX_CXP_INTEROP: require/g)?.length,
    interop.body.match(/exec vitest run/g)?.length,
    'every vitest run in the interop job may not skip',
  );
});

test('the remote backend job drives the relay against a CLI built as the release builds it', () => {
  const ci = jobs(read('ci.yml')).find((job) => job.id === 'remote-backend');
  assert.ok(ci, 'ci.yml has a remote-backend job');
  assert.match(ci.body, /tool\/build-wavecrux-cli-el8\.sh \.ci\/wavecrux/);
  assert.match(ci.body, /tool\/build-wavecrux-backend\.mjs --bundle /);
  assert.match(ci.body, /CRUX_WAVECRUX_CLI: .*packages\/wavecrux\/bin\/linux-x64\/bin\/wavecrux$/m);
  assert.match(ci.body, /vitest run --config vitest\.cli\.config\.ts test-cli\/relay-cli\.test\.ts/);
});

test('the release packages and publishes both WaveCrux VSIX files', () => {
  const release = jobs(read('release.yml'));
  const body = (id) => {
    const job = release.find((j) => j.id === id);
    assert.ok(job, `release.yml has a ${id} job`);
    return job.body;
  };
  assert.match(body('wavecrux-backend'), /tool\/build-wavecrux-cli-el8\.sh open-core\/wavecrux/);
  const pack = body('package-wavecrux');
  assert.match(pack, /needs: \[[^\]]*wavecrux-backend\]/);
  const order = ['run package\n', 'build-wavecrux-backend.mjs --bundle', 'run package:linux-x64', 'check-wavecrux-vsix.sh'];
  const at = order.map((step) => pack.indexOf(step.replace('\\n', '\n')));
  assert.ok(at.every((i) => i >= 0), `every packaging step is there: ${at}`);
  assert.deepEqual(at, [...at].sort((a, b) => a - b), 'the universal VSIX is packaged before the backend is staged');
  const publish = body('publish-wavecrux');
  assert.match(publish, /vsce publish --packagePath "\$VSIX" "\$VSIX_LINUX" --pat/);
  assert.match(publish, /ovsx publish "\$VSIX" --pat/);
  assert.match(publish, /ovsx publish "\$VSIX_LINUX" --target linux-x64 --pat/);
});
