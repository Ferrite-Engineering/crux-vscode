/**
 * Yosys and GHDL messages, read for the Problems panel.
 *
 * The forms, each taken from a real run (the fixtures in
 * `test/elaborate/diagnostics.test.ts` are those runs' stderr, verbatim):
 *
 * | Tool | Form |
 * |---|---|
 * | Yosys (`read_verilog`) | `<file>:<line>: ERROR: <msg>`, `<file>:<line>: Warning: <msg>` |
 * | Yosys, a location range | `<file>:<line>.<col>-<line>.<col>: ERROR: <msg>` |
 * | Yosys, no location | `ERROR: <msg>`, `Warning: <msg>` |
 * | yosys-slang | `<file>:<line>: ERROR: <msg>`, the file relative to the working folder |
 * | GHDL | `<file>:<line>:<col>:error: <msg>` (also `warning`, `note`), then the source line and a caret line |
 * | GHDL, no location | `ghdl:error: <msg>`, `ghdl:note: <msg>` |
 *
 * A relative file is resolved against the folder the tool ran in. A message
 * with no location is pinned to [ParseContext.fallbackFile], the file the
 * preview was opened on, at its first line; an unlocated note (`top entity is
 * "x"`) is dropped, since it reports a success. Every other line (GHDL's
 * source and caret lines, a Yosys log line) is ignored.
 */
import path from 'node:path';

/** How bad a message is. */
export type MessageSeverity = 'error' | 'warning' | 'information';

/** Which tool wrote the message. */
export type MessageTool = 'Yosys' | 'GHDL';

/** One message, located. */
export interface ToolMessage {
  readonly tool: MessageTool;
  readonly severity: MessageSeverity;
  /** Absolute path of the file it is about. */
  readonly file: string;
  /** 1-based line. */
  readonly line: number;
  /** 1-based column, when the tool gave one. */
  readonly column: number | undefined;
  readonly message: string;
  /** Whether the tool named the file and line itself (rather than [fallbackFile]). */
  readonly located: boolean;
}

/** Where the messages came from. */
export interface ParseContext {
  readonly tool: MessageTool;
  /** The working folder the tool ran in, for relative paths. */
  readonly cwd: string;
  /** The file an unlocated message is pinned to. */
  readonly fallbackFile: string;
}

/** Maps a tool's severity word to a [MessageSeverity]; replaceable for the mutation proof only. */
export type SeverityMap = (word: string) => MessageSeverity | undefined;

/** The severity words both tools write: `ERROR`/`error`, `Warning`/`warning`, `note`. */
export const severityOf: SeverityMap = (word) => {
  switch (word.toLowerCase()) {
    case 'error':
      return 'error';
    case 'warning':
      return 'warning';
    case 'note':
      return 'information';
    default:
      return undefined;
  }
};

const YOSYS_LOCATED = /^(.+?):(\d+)(?:\.(\d+)(?:-\d+\.\d+)?)?: (ERROR|Warning): (.*)$/;
const YOSYS_UNLOCATED = /^(ERROR|Warning): (.*)$/;
const GHDL_LOCATED = /^(.+?):(\d+):(\d+):\s*(error|warning|note):\s*(.*)$/;
const GHDL_UNLOCATED = /^ghdl(?:\.exe)?:(error|warning|note):\s*(.*)$/i;

function absolute(file: string, cwd: string): string {
  return path.normalize(path.isAbsolute(file) ? file : path.resolve(cwd, file));
}

/** Read every message in [stderr]. */
export function parseToolMessages(
  stderr: string,
  context: ParseContext,
  severity: SeverityMap = severityOf,
): ToolMessage[] {
  const messages: ToolMessage[] = [];
  for (const raw of stderr.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '');
    if (line.length === 0) continue;
    const located = context.tool === 'GHDL' ? GHDL_LOCATED.exec(line) : YOSYS_LOCATED.exec(line);
    if (located !== null) {
      // Both forms capture file, line, column (optional for Yosys), word, text.
      const [, file, lineNo, col, word, text] = located;
      const level = severity(word ?? '');
      if (level === undefined || file === undefined) continue;
      messages.push({
        tool: context.tool,
        severity: level,
        file: absolute(file, context.cwd),
        line: Math.max(1, Number(lineNo)),
        column: col === undefined ? undefined : Math.max(1, Number(col)),
        message: (text ?? '').trim(),
        located: true,
      });
      continue;
    }
    const unlocated = context.tool === 'GHDL' ? GHDL_UNLOCATED.exec(line) : YOSYS_UNLOCATED.exec(line);
    if (unlocated !== null) {
      const level = severity(unlocated[1] ?? '');
      if (level === undefined || level === 'information') continue;
      messages.push({
        tool: context.tool,
        severity: level,
        file: context.fallbackFile,
        line: 1,
        column: undefined,
        message: (unlocated[2] ?? '').trim(),
        located: false,
      });
    }
  }
  return messages;
}

/** [messages] grouped by file, in order, for one `DiagnosticCollection.set` per file. */
export function groupByFile(messages: readonly ToolMessage[]): Map<string, ToolMessage[]> {
  const byFile = new Map<string, ToolMessage[]>();
  for (const message of messages) {
    const list = byFile.get(message.file) ?? [];
    list.push(message);
    byFile.set(message.file, list);
  }
  return byFile;
}
