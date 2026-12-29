import { describe, expect, it } from 'vitest';
import {
  groupByFile,
  parseToolMessages,
  severityOf,
  type MessageSeverity,
  type ParseContext,
  type SeverityMap,
} from '../../src/elaborate/diagnostics';

/**
 * Every stderr below is a real run's, captured on 2026-12-29 with Homebrew
 * Yosys 0.70+post, the OSS CAD Suite 2026-10-13 Yosys (yosys-slang) and GHDL
 * 6.0.0, through `spawn` with an argument array. Only the folder the files sat
 * in is replaced by `/w`.
 */
const YOSYS_SYNTAX = "/w/bad.v:8: ERROR: syntax error, unexpected ';'\n";
const YOSYS_MISSING_MODULE =
  "ERROR: Module `\\nothere' referenced in module `\\top' in cell `\\u0' is not part of the design.\n";
const YOSYS_IMPLICIT = "/w/warn.v:2: Warning: Identifier `\\implicit_net' is implicitly declared.\n";
const YOSYS_MULTILINE_WARNINGS =
  "/w/range.sv:3: Warning: Range select out of bounds on signal `\\v': Setting result bit to undef.\n" +
  '/w/range.sv:3: Warning: Ignoring assignment to constant bits:\n' +
  "    old assignment: 1'x = \\a\n" +
  '    new assignment: { } = { }.\n';
const YOSYS_SV_GAP = "/w/gap.sv:5: ERROR: syntax error, unexpected TOK_IMPORT, expecting '#' or '(' or ';'\n";
// yosys-slang names the file relative to the working folder (here /w/sub).
const SLANG =
  '../slang_bad.sv:2: ERROR: expected expression\nERROR: Design elaboration failed; see full log for details\n';
const GHDL_SYNTAX =
  "/w/bad.vhd:10:13:error: ';' expected at end of signal assignment\n" +
  '  y <= not a\n' +
  '            ^\n' +
  "/w/bad.vhd:10:13:error: (found: 'end')\n";
const GHDL_SEMANTIC = '/w/sem.vhd:10:8:error: no declaration for "undeclared_signal"\n  y <= undeclared_signal;\n       ^\n';
const GHDL_NO_UNIT = 'ghdl:error: cannot find entity or configuration nosuchunit\n';
const GHDL_NOTE = 'ghdl:note: top entity is "good"\n';

const yosys: ParseContext = { tool: 'Yosys', cwd: '/w', fallbackFile: '/w/top.v' };
const ghdl: ParseContext = { tool: 'GHDL', cwd: '/w', fallbackFile: '/w/top.vhd' };

describe('Yosys messages', () => {
  it('locates a syntax error at its file and line', () => {
    expect(parseToolMessages(YOSYS_SYNTAX, yosys)).toEqual([
      {
        tool: 'Yosys',
        severity: 'error',
        file: '/w/bad.v',
        line: 8,
        column: undefined,
        message: "syntax error, unexpected ';'",
        located: true,
      },
    ]);
  });

  it('pins an error with no location to the file the preview was opened on', () => {
    const [message] = parseToolMessages(YOSYS_MISSING_MODULE, yosys);
    expect(message).toMatchObject({ severity: 'error', file: '/w/top.v', line: 1, located: false });
    expect(message?.message).toBe("Module `\\nothere' referenced in module `\\top' in cell `\\u0' is not part of the design.");
  });

  it('keeps a warning a warning', () => {
    expect(parseToolMessages(YOSYS_IMPLICIT, yosys)).toMatchObject([
      { severity: 'warning', file: '/w/warn.v', line: 2, message: "Identifier `\\implicit_net' is implicitly declared." },
    ]);
  });

  it('reads the first line of a multi-line warning and skips its continuation', () => {
    const messages = parseToolMessages(YOSYS_MULTILINE_WARNINGS, yosys);
    expect(messages.map((m) => [m.severity, m.line, m.message])).toEqual([
      ['warning', 3, "Range select out of bounds on signal `\\v': Setting result bit to undef."],
      ['warning', 3, 'Ignoring assignment to constant bits:'],
    ]);
  });

  it('reads the range form Yosys writes for some locations (file:line.col-line.col)', () => {
    // The form of Yosys's `location_to_string` ("%s:%d.%d-%d.%d").
    expect(parseToolMessages('/w/a.sv:12.5-12.9: ERROR: Identifier `\\x\' is not declared.\n', yosys)).toMatchObject([
      { file: '/w/a.sv', line: 12, column: 5, severity: 'error' },
    ]);
  });

  it('resolves a relative file from yosys-slang against the folder Yosys ran in', () => {
    const messages = parseToolMessages(SLANG, { tool: 'Yosys', cwd: '/w/sub', fallbackFile: '/w/sub/top.sv' });
    expect(messages.map((m) => [m.file, m.line, m.message, m.located])).toEqual([
      ['/w/slang_bad.sv', 2, 'expected expression', true],
      ['/w/sub/top.sv', 1, 'Design elaboration failed; see full log for details', false],
    ]);
  });

  it('reads the SystemVerilog gap error as an ordinary error', () => {
    expect(parseToolMessages(YOSYS_SV_GAP, yosys)).toMatchObject([{ file: '/w/gap.sv', line: 5, severity: 'error' }]);
  });
});

describe('GHDL messages', () => {
  it('locates each error at its line and column, and skips the source and caret lines', () => {
    expect(parseToolMessages(GHDL_SYNTAX, ghdl).map((m) => [m.file, m.line, m.column, m.severity, m.message])).toEqual([
      ['/w/bad.vhd', 10, 13, 'error', "';' expected at end of signal assignment"],
      ['/w/bad.vhd', 10, 13, 'error', "(found: 'end')"],
    ]);
    expect(parseToolMessages(GHDL_SEMANTIC, ghdl)).toMatchObject([
      { file: '/w/sem.vhd', line: 10, column: 8, message: 'no declaration for "undeclared_signal"', tool: 'GHDL' },
    ]);
  });

  it('pins an unlocated error to the file the preview was opened on', () => {
    expect(parseToolMessages(GHDL_NO_UNIT, ghdl)).toMatchObject([
      { file: '/w/top.vhd', line: 1, severity: 'error', message: 'cannot find entity or configuration nosuchunit' },
    ]);
  });

  it('drops the note GHDL writes on success', () => {
    expect(parseToolMessages(GHDL_NOTE, ghdl)).toEqual([]);
  });

  it('does not read Yosys forms as GHDL ones, or the other way round', () => {
    expect(parseToolMessages(GHDL_SEMANTIC, yosys)).toEqual([]);
    expect(parseToolMessages(YOSYS_SYNTAX, ghdl)).toEqual([]);
  });
});

describe('grouping', () => {
  it('collects the messages of each file, in order', () => {
    const messages = parseToolMessages(YOSYS_SYNTAX + YOSYS_IMPLICIT + YOSYS_MISSING_MODULE, yosys);
    const grouped = groupByFile(messages);
    expect([...grouped.keys()]).toEqual(['/w/bad.v', '/w/warn.v', '/w/top.v']);
  });
});

describe('mutation: the severity map', () => {
  /** The oracle: the severities the real messages above must come out as. */
  function oracle(map: SeverityMap): boolean {
    const severities = (text: string, context: ParseContext): MessageSeverity[] =>
      parseToolMessages(text, context, map).map((m) => m.severity);
    return (
      JSON.stringify(severities(YOSYS_SYNTAX + YOSYS_IMPLICIT, yosys)) === JSON.stringify(['error', 'warning']) &&
      JSON.stringify(severities(GHDL_SYNTAX, ghdl)) === JSON.stringify(['error', 'error']) &&
      JSON.stringify(severities(GHDL_NOTE, ghdl)) === JSON.stringify([])
    );
  }

  it('passes for the real map', () => {
    expect(oracle(severityOf)).toBe(true);
  });

  it('fails for a map that makes every message an error', () => {
    expect(oracle(() => 'error')).toBe(false);
  });

  it('fails for a map that drops warnings', () => {
    expect(oracle((word) => (word.toLowerCase() === 'warning' ? undefined : severityOf(word)))).toBe(false);
  });
});
