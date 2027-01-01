/**
 * Finding simulation times and hierarchical names in a line of terminal
 * output.
 *
 * A simulator prints `@ 50000`, `50,000 ns` and `top.u_core.alu.result` all
 * over its log. Where VS Code leaves those as plain text, a waveform that is
 * open in this window can act on them. What counts as a hit is decided here
 * and is deliberately narrow: a false link on ordinary log text is worse than
 * a missed one, so a time needs a marker or a simulator unit, and a name is a
 * hit only when the open dump's hierarchy has exactly that name.
 *
 * Pure: no `vscode` types, so the matching is tested directly.
 */
import { parseWaveCruxLinkTime, wholePicoseconds } from './wavecrux-link';

/** One time found in a line. */
export interface DetectedSimTime {
  readonly startIndex: number;
  readonly length: number;
  /**
   * The time in the link `t` grammar (`50000`, `50000ns`, `12.5us`): commas
   * and spaces removed. No unit means whole ticks of the dump's timescale.
   */
  readonly time: string;
  /** The same instant in whole picoseconds, when it is one. */
  readonly timePs?: number;
}

/** What a name in the open dump is. */
export type HierarchyEntry = 'variable' | 'scope';

/** The names of the open dump's hierarchy, full and dot separated. */
export interface HierarchyLookup {
  entry(path: string): HierarchyEntry | undefined;
}

/** One hierarchical name found in a line. */
export interface DetectedHierarchyPath {
  readonly startIndex: number;
  readonly length: number;
  /** The name as the dump spells it (a trailing bit select removed when the dump has the bare name). */
  readonly path: string;
  readonly entry: HierarchyEntry;
}

const NUMBER = String.raw`(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?`;
/** The units a simulator prints a time in. */
const SIM_UNIT = String.raw`fs|ps|ns|us|µs|μs`;
/** After an `@` the coarse units are unambiguous too. */
const MARKED_UNIT = String.raw`${SIM_UNIT}|ms|s`;

/** `@ 50000`, `@50000ns`, `@ 1.5 ms`. The `@` is part of the link. */
const MARKED_TIME = new RegExp(
  String.raw`(?<![\w$.@])@[ \t]{0,3}(${NUMBER})(?:[ \t]{0,2}(${MARKED_UNIT}))?(?![\w$])`,
  'gu',
);

/** `50,000 ns`, `12.5us`, `3 ps`. */
const UNIT_TIME = new RegExp(
  String.raw`(?<![\w$.,=/@:+-])(${NUMBER})[ \t]?(${SIM_UNIT})(?![\w$])`,
  'gu',
);

/**
 * The time at the head of a cocotb log line (`   500     INFO  cocotb.tb  …`):
 * with the severity and logger after it, a bare number and `ms`/`s` are times
 * too, as the desktop app's log parser reads them. The severity is in
 * capitals, as cocotb prints it, so `1 error found` stays prose.
 */
const COCOTB_LINE_TIME = new RegExp(
  String.raw`^([ \t]*)((${NUMBER})(?:[ \t]{0,2}(${MARKED_UNIT}))?)[ \t]+(?:DEBUG|INFO|WARNING|WARN|ERROR|CRITICAL|FATAL)[ \t]+\S`,
  'gu',
);

/** The longest time a link can carry (the link grammar's own bound). */
const MAX_TIME_TEXT = 48;

function normalize(number: string, unit: string | undefined): DetectedSimTime['time'] | undefined {
  const digits = number.replaceAll(',', '');
  // A fraction of a tick names no instant (the link grammar refuses it too).
  if (unit === undefined && digits.includes('.')) return undefined;
  const text = `${digits}${unit ?? ''}`;
  if (text.length > MAX_TIME_TEXT) return undefined;
  return parseWaveCruxLinkTime(text) === undefined ? undefined : text;
}

/**
 * The simulation times in [line], in order, never overlapping.
 *
 * A time is `@` and a number (ticks of the dump's timescale, or with a unit),
 * a number and one of fs, ps, ns, us, or the timestamp that heads a cocotb
 * log line. Anywhere else a bare number is not a time, and ms and s count
 * only after an `@`: "took 100 ms" is prose.
 */
export function findSimulatorTimes(line: string): readonly DetectedSimTime[] {
  const found: DetectedSimTime[] = [];
  for (const pattern of [COCOTB_LINE_TIME, MARKED_TIME, UNIT_TIME]) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(line)) !== null) {
      // The cocotb pattern matches past the time, to see the severity.
      const headed = pattern === COCOTB_LINE_TIME;
      const time = headed ? normalize(match[3] ?? '', match[4]) : normalize(match[1] ?? '', match[2]);
      if (time === undefined) continue;
      const startIndex = match.index + (headed ? (match[1] ?? '').length : 0);
      const length = (headed ? (match[2] ?? '') : match[0]).length;
      if (found.some((other) => startIndex < other.startIndex + other.length && other.startIndex < startIndex + length)) {
        continue;
      }
      const parsed = parseWaveCruxLinkTime(time);
      const timePs = parsed === undefined ? undefined : wholePicoseconds(parsed);
      found.push({ startIndex, length, time, ...(timePs !== undefined ? { timePs } : {}) });
    }
  }
  return found.sort((a, b) => a.startIndex - b.startIndex);
}

const IDENT = String.raw`[A-Za-z_][A-Za-z0-9_$]*(?:\[\d+(?::\d+)?\])*`;

/**
 * A dotted name of two or more segments. It cannot start inside a word, a
 * number, a path or a URL, and it must end where the name ends: a longer
 * dotted name that merely begins with a hierarchy name is not that name.
 */
const DOTTED_NAME = new RegExp(
  String.raw`(?<![\w$.\\/@:-])${IDENT}(?:\.${IDENT})+(?![\w$]|\.[A-Za-z_])`,
  'gu',
);

const TRAILING_SELECT = /(?:\[\d+(?::\d+)?\])+$/u;

/**
 * The names in [line] that are in [hierarchy], in order.
 *
 * Only an exact name of the dump is a hit, so `std.logic`, `file.sv` and
 * `192.168.0.1` stay plain text unless the dump really holds them. A name
 * written with a bit select (`top.bus[3]`) matches the bare name when the
 * dump has that and not the selected one.
 */
export function findHierarchyPaths(line: string, hierarchy: HierarchyLookup): readonly DetectedHierarchyPath[] {
  const found: DetectedHierarchyPath[] = [];
  DOTTED_NAME.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DOTTED_NAME.exec(line)) !== null) {
    const text = match[0];
    let path = text;
    let entry = hierarchy.entry(path);
    if (entry === undefined && TRAILING_SELECT.test(text)) {
      path = text.replace(TRAILING_SELECT, '');
      entry = hierarchy.entry(path);
    }
    if (entry === undefined) continue;
    found.push({ startIndex: match.index, length: text.length, path, entry });
  }
  return found;
}

/** The most names one line asks about: the app's own bound on one question. */
export const MAX_NAME_CANDIDATES = 256;

/**
 * Every name [findHierarchyPaths] could ask a hierarchy about on [line]: each
 * dotted name, and its form without a trailing bit select. For a hierarchy
 * that has to be asked all at once.
 */
export function hierarchyCandidates(line: string): readonly string[] {
  const names = new Set<string>();
  DOTTED_NAME.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DOTTED_NAME.exec(line)) !== null && names.size < MAX_NAME_CANDIDATES - 1) {
    names.add(match[0]);
    names.add(match[0].replace(TRAILING_SELECT, ''));
  }
  return [...names];
}
