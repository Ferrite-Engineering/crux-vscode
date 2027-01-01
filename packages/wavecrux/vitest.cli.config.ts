import { defineConfig } from 'vitest/config';

// The tests that drive a real `wavecrux` CLI (test-cli/), kept out of the
// default config's include: the ordinary test run neither needs the binary nor
// skips anything for lack of it. Nothing under test/ imports `vscode` here, so
// no stand-in is aliased.
export default defineConfig({
  test: {
    include: ['test-cli/**/*.test.ts'],
  },
});
