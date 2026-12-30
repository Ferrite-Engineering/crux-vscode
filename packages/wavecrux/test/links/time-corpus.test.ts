/**
 * The link's `t` grammar over the shared time-grammar corpus.
 *
 * `t` is CXP's `time` (specification §9.3.3), and the grammar has three
 * implementations: crux_cxp's `CxpTime`, the WaveCrux desktop app's link
 * parser, and this port. One corpus in crux-shared
 * (`packages/edacrux_cxp/test/fixtures/cxp-time/corpus.json`) holds all three
 * to the same cases; its expected values come from the specification, never
 * from a parser, so a case this file fails is a bug in the port.
 *
 * It needs a crux-shared checkout (the sibling one, or `CRUX_SHARED_DIR`), as
 * the crux_cxp cross-runs do, but no Dart toolchain. CI's Test job has none and
 * skips this file as one test, saying so; CI's CXP interop job provides one
 * and sets `CRUX_CXP_INTEROP=require`, so there a skip fails.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { cruxSharedCheckout, crossRunRequired } from '../../../host-core/test/cxp/crux-shared-checkout';
import { parseWaveCruxLink, parseWaveCruxLinkTime, WAVECRUX_LINK_MAX_TIME_LENGTH } from '../../src/links/wavecrux-link';
import type { WaveCruxLinkTime } from '../../src/links/wavecrux-link';

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url));
const CHECKOUT = cruxSharedCheckout(REPO_ROOT);
const CORPUS = path.join(CHECKOUT, 'packages', 'edacrux_cxp', 'test', 'fixtures', 'cxp-time', 'corpus.json');

interface AcceptedCase {
  readonly input: string;
  readonly value: string;
  readonly unit: string;
}

interface RejectedCase {
  readonly input: string;
  readonly reason: string;
}

interface TimeCorpus {
  readonly maxLength: number;
  readonly unitExponents: Readonly<Record<string, number>>;
  readonly accepted: readonly AcceptedCase[];
  readonly rejected: readonly RejectedCase[];
  readonly sameInstant: readonly (readonly string[])[];
}

/** A normalised instant: digits × 10^exponent seconds, trailing zeros in the exponent; or ticks. */
type Instant = { readonly ticks: string } | { readonly mantissa: string; readonly exponent: number };

function normalise(mantissa: bigint, exponent: number): Instant {
  if (mantissa === 0n) return { mantissa: '0', exponent: 0 };
  let m = mantissa;
  let e = exponent;
  while (m % 10n === 0n) {
    m /= 10n;
    e += 1;
  }
  return { mantissa: m.toString(), exponent: e };
}

function instantOf(time: WaveCruxLinkTime): Instant {
  return 'ticks' in time ? { ticks: time.ticks.toString() } : normalise(time.mantissa, time.exponent);
}

/** The corpus's decimal [value] in [unit], as the instant it names. */
function expectedInstant(c: AcceptedCase, unitExponents: Readonly<Record<string, number>>): Instant {
  if (c.unit === 'ticks') return { ticks: BigInt(c.value).toString() };
  const unitExponent = unitExponents[c.unit];
  if (unitExponent === undefined) throw new Error(`the corpus names an unknown unit: ${c.unit}`);
  const point = c.value.indexOf('.');
  const fraction = point === -1 ? '' : c.value.slice(point + 1);
  const digits = point === -1 ? c.value : c.value.replace('.', '');
  return normalise(BigInt(digits), unitExponent - fraction.length);
}

/** A link that names a file and carries [t], percent-encoded. */
function linkWith(t: string): string {
  return `wavecrux://open?file=%2Ftmp%2Fdump.vcd&t=${encodeURIComponent(t)}`;
}

const hasCheckout = existsSync(path.join(CHECKOUT, 'packages'));
if (!hasCheckout && crossRunRequired()) {
  throw new Error(`[time corpus] CRUX_CXP_INTEROP=require, but there is no crux-shared checkout at ${CHECKOUT}.`);
}

if (!hasCheckout) {
  console.warn(
    `[time corpus] SKIPPED: needs a crux-shared checkout at ${CHECKOUT}. ` +
      'Nothing has checked the link time grammar against the shared corpus on this run.',
  );
  describe('the link time grammar over the shared corpus', () => {
    it.skip(`needs a crux-shared checkout at ${CHECKOUT}`, () => {});
  });
} else {
  // A checkout without the corpus is an outdated one: fail, never skip.
  const corpus = JSON.parse(readFileSync(CORPUS, 'utf8')) as TimeCorpus;

  describe('the link time grammar over the shared corpus', () => {
    it('has the corpus bound', () => {
      expect(WAVECRUX_LINK_MAX_TIME_LENGTH).toBe(corpus.maxLength);
      expect(corpus.accepted.length).toBeGreaterThan(0);
      expect(corpus.rejected.length).toBeGreaterThan(0);
    });

    describe('accepted', () => {
      for (const c of corpus.accepted) {
        it(`${JSON.stringify(c.input)} is ${c.value} ${c.unit}`, () => {
          const time = parseWaveCruxLinkTime(c.input);
          expect(time).toBeDefined();
          expect(instantOf(time as WaveCruxLinkTime)).toEqual(expectedInstant(c, corpus.unitExponents));
          // And in a whole link, percent-encoded: the value crosses verbatim.
          const result = parseWaveCruxLink(linkWith(c.input));
          expect(result.ok).toBe(true);
          if (result.ok) expect(result.link.time).toBe(c.input);
        });
      }
    });

    describe('rejected', () => {
      for (const c of corpus.rejected) {
        it(`${JSON.stringify(c.input)} (${c.reason})`, () => {
          expect(parseWaveCruxLinkTime(c.input)).toBeUndefined();
          // A whole link carrying it is refused, whichever check refuses it
          // first (a NUL is a forbidden character before it is a bad time).
          expect(parseWaveCruxLink(linkWith(c.input)).ok).toBe(false);
        });
      }
    });

    describe('the same instant', () => {
      for (const group of corpus.sameInstant) {
        it(group.map((g) => JSON.stringify(g)).join(' = '), () => {
          const instants = group.map((input) => {
            const time = parseWaveCruxLinkTime(input);
            expect(time, input).toBeDefined();
            return instantOf(time as WaveCruxLinkTime);
          });
          for (const instant of instants.slice(1)) expect(instant).toEqual(instants[0]);
        });
      }
    });
  });
}
