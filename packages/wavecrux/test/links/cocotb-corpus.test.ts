/**
 * The terminal links over WaveCrux's cocotb log corpus.
 *
 * The desktop app parses cocotb logs in Dart and this extension finds times and
 * names in the same lines in TypeScript. One corpus, in the WaveCrux
 * repository (`test/fixtures/cocotb/shared_corpus.json`), holds both to the
 * same reading; the app's half is `test/services/cocotb/cocotb_log_corpus_test.dart`.
 * Its expected values are worked out by hand, never taken from a parser.
 *
 * It needs a WaveCrux checkout (the sibling one, or `WAVECRUX_DIR`). CI's Test
 * job has none and skips this file as one test, saying so; CI's interop job
 * provides one and sets `CRUX_CXP_INTEROP=require`, so there a skip fails.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { crossRunRequired } from '../../../host-core/test/cxp/crux-shared-checkout';
import {
  findHierarchyPaths,
  findSimulatorTimes,
  hierarchyCandidates,
  type HierarchyLookup,
} from '../../src/links/sim-text';

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url));
const configured = process.env['WAVECRUX_DIR']?.trim() ?? '';
const CHECKOUT = configured === '' ? path.join(REPO_ROOT, '..', 'wavecrux') : configured;
const CORPUS = path.join(CHECKOUT, 'test', 'fixtures', 'cocotb', 'shared_corpus.json');

interface Corpus {
  readonly hierarchy: { readonly scopes: readonly string[]; readonly variables: readonly string[] };
  readonly cases: readonly {
    readonly name: string;
    readonly line: string;
    readonly entry: { readonly time: string | null } | null;
    readonly times: readonly string[];
    readonly names: readonly string[];
  }[];
}

const hasCheckout = existsSync(path.join(CHECKOUT, 'test'));
if (!hasCheckout && crossRunRequired()) {
  throw new Error(`[cocotb corpus] CRUX_CXP_INTEROP=require, but there is no WaveCrux checkout at ${CHECKOUT}.`);
}

if (!hasCheckout) {
  console.warn(
    `[cocotb corpus] SKIPPED: needs a WaveCrux checkout at ${CHECKOUT}. ` +
      'Nothing has checked the terminal links against the shared log corpus on this run.',
  );
  describe('the terminal links over the cocotb log corpus', () => {
    it.skip(`needs a WaveCrux checkout at ${CHECKOUT}`, () => {});
  });
} else {
  // A checkout without the corpus is an outdated one: fail, never skip.
  const corpus = JSON.parse(readFileSync(CORPUS, 'utf8')) as Corpus;
  const hierarchy: HierarchyLookup = {
    entry: (name) =>
      corpus.hierarchy.variables.includes(name)
        ? 'variable'
        : corpus.hierarchy.scopes.includes(name)
          ? 'scope'
          : undefined,
  };

  describe('the terminal links over the cocotb log corpus', () => {
    it('has cases', () => {
      expect(corpus.cases.length).toBeGreaterThan(0);
    });

    for (const c of corpus.cases) {
      it(c.name, () => {
        const times = findSimulatorTimes(c.line);
        expect(times.map((t) => t.time)).toEqual(c.times);
        // The log record's own timestamp is the first time on its line.
        if (c.entry !== null && c.entry.time !== null) expect(times[0]?.time).toBe(c.entry.time);
        for (const time of times) {
          expect(c.line.slice(time.startIndex, time.startIndex + time.length).replaceAll(' ', '')).toBe(time.time);
        }
        expect(findHierarchyPaths(c.line, hierarchy).map((n) => n.path)).toEqual(c.names);
        // What the app is asked about holds every name found.
        const asked = hierarchyCandidates(c.line);
        for (const name of c.names) expect(asked).toContain(name);
      });
    }
  });
}
