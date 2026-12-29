/**
 * Reading a `<design>.crux-project` manifest for the schematic preview.
 *
 * The manifest is YAML (crux-shared's `crux_project` parses it with a full
 * YAML reader). This extension carries no YAML dependency, so it reads the
 * block form the suite writes and documents:
 *
 * ```yaml
 * version: 1
 * name: uart_tx
 * design:
 *   top: uart_tx
 *   sources:
 *     - rtl/uart_tx.v
 * artifacts:
 *   netlist: build/uart_tx.json
 * ```
 *
 * plain, single-quoted and double-quoted scalars, `#` comments, a block or
 * flow (`[a, b]`) list of sources, and any other top-level key skipped with
 * its block. Anything else inside `version`, `design` or `artifacts` (an
 * anchor, an alias, a block scalar, a flow mapping, a tab) is refused with a
 * message, never guessed at: a misread manifest would elaborate a design the
 * file does not describe.
 *
 * The rules that follow the parse are `crux_project`'s: `version` must be a
 * plain integer of at least 1, paths resolve against the manifest's folder,
 * and a malformed source entry is skipped with a warning.
 */
import path from 'node:path';

/** A parsed manifest, its paths still as written. */
export interface CruxProjectManifest {
  readonly version: number;
  readonly top: string | undefined;
  readonly rawSources: readonly string[];
  readonly rawArtifacts: ReadonlyMap<string, string>;
  readonly warnings: readonly string[];
}

/** Why a manifest could not be read. */
export class ManifestFormatError extends Error {
  constructor(readonly detail: string) {
    super(detail);
    this.name = 'ManifestFormatError';
  }
}

interface Line {
  readonly indent: number;
  readonly text: string;
  readonly number: number;
}

/** [raw] without a trailing comment (a `#` at the start or after white space, outside quotes). */
function stripComment(raw: string): string {
  let quote: string | undefined;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote !== undefined) {
      if (ch === quote) {
        // A doubled single quote is an escaped quote inside a single-quoted scalar.
        if (quote === "'" && raw[i + 1] === "'") i++;
        else quote = undefined;
      } else if (quote === '"' && ch === '\\') {
        i++;
      }
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#' && (i === 0 || /\s/.test(raw[i - 1] ?? ''))) return raw.slice(0, i);
  }
  return raw;
}

function lines(text: string): Line[] {
  const out: Line[] = [];
  const all = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  for (let i = 0; i < all.length; i++) {
    const raw = all[i] ?? '';
    const content = stripComment(raw).replace(/\s+$/, '');
    if (content.trim().length === 0) continue;
    if (i === 0 && content.trim() === '---') continue;
    const indentMatch = /^[ \t]*/.exec(content);
    const leading = indentMatch?.[0] ?? '';
    if (leading.includes('\t')) throw new ManifestFormatError(`line ${i + 1}: a tab in the indentation`);
    out.push({ indent: leading.length, text: content.slice(leading.length), number: i + 1 });
  }
  return out;
}

/** One scalar: plain, single-quoted or double-quoted. Throws for any other YAML form. */
function scalar(raw: string, where: string): string {
  const text = raw.trim();
  if (text.startsWith("'")) {
    if (!text.endsWith("'") || text.length < 2) throw new ManifestFormatError(`${where}: an unterminated quote`);
    return text.slice(1, -1).replace(/''/g, "'");
  }
  if (text.startsWith('"')) {
    if (!text.endsWith('"') || text.length < 2) throw new ManifestFormatError(`${where}: an unterminated quote`);
    const body = text.slice(1, -1);
    return body.replace(/\\(.)/g, (_match, ch: string) => {
      switch (ch) {
        case '\\':
        case '"':
        case '/':
          return ch;
        case 't':
          return '\t';
        default:
          throw new ManifestFormatError(`${where}: the escape \\${ch} is not read here`);
      }
    });
  }
  if (/^[&*!|>{%@`]/.test(text) || text.startsWith('? ')) {
    throw new ManifestFormatError(`${where}: this YAML form is not read here; write the value plainly`);
  }
  return text;
}

/** `key: value` or `key:`; undefined when [text] is not a mapping entry. */
function entry(text: string): { readonly key: string; readonly value: string } | undefined {
  const match = /^([A-Za-z_][A-Za-z0-9_.-]*)\s*:(?:\s+(.*))?$/.exec(text);
  if (match === null) return undefined;
  return { key: match[1] ?? '', value: (match[2] ?? '').trim() };
}

/** The lines after [index] indented deeper than [indent]: a key's block. */
function blockAfter(all: readonly Line[], index: number, indent: number): { lines: Line[]; next: number } {
  const block: Line[] = [];
  let next = index + 1;
  while (next < all.length && (all[next]?.indent ?? 0) > indent) {
    const line = all[next];
    if (line !== undefined) block.push(line);
    next++;
  }
  return { lines: block, next };
}

/** A flow list `[a, b]` of scalars. */
function flowList(text: string, where: string): string[] {
  if (!text.endsWith(']')) throw new ManifestFormatError(`${where}: an unterminated list`);
  const body = text.slice(1, -1).trim();
  if (body.length === 0) return [];
  if (/[[\]{}]/.test(body)) throw new ManifestFormatError(`${where}: a nested list is not read here`);
  return body.split(',').map((item) => scalar(item, where));
}

/** Parse [text], a manifest's contents. Throws [ManifestFormatError]. */
export function parseCruxProject(text: string): CruxProjectManifest {
  const all = lines(text);
  const warnings: string[] = [];
  let version: number | undefined;
  let top: string | undefined;
  const rawSources: string[] = [];
  const rawArtifacts = new Map<string, string>();

  let index = 0;
  while (index < all.length) {
    const line = all[index];
    if (line === undefined) break;
    if (line.indent !== 0) throw new ManifestFormatError(`line ${line.number}: unexpected indentation`);
    const top0 = entry(line.text);
    if (top0 === undefined) throw new ManifestFormatError(`line ${line.number}: expected "key: value"`);
    const { lines: block, next } = blockAfter(all, index, 0);
    index = next;
    switch (top0.key) {
      case 'version': {
        if (block.length > 0 || !/^[0-9]+$/.test(top0.value)) {
          throw new ManifestFormatError(
            top0.value.length === 0 ? 'missing the required "version" key' : '"version" must be an integer',
          );
        }
        version = Number(top0.value);
        break;
      }
      case 'design': {
        if (top0.value.length > 0) {
          warnings.push('design must be a mapping: ignored');
          break;
        }
        ({ top } = readDesign(block, rawSources, warnings));
        break;
      }
      case 'artifacts': {
        if (top0.value.length > 0) {
          warnings.push('artifacts must be a mapping: ignored');
          break;
        }
        readArtifacts(block, rawArtifacts, warnings);
        break;
      }
      default:
        // Another key: kept by the suite for later versions, not read here.
        break;
    }
  }
  if (version === undefined) throw new ManifestFormatError('missing the required "version" key');
  if (version < 1) throw new ManifestFormatError(`"version" must be 1 or greater, got ${version}`);
  return { version, top, rawSources, rawArtifacts, warnings };
}

function readDesign(
  block: readonly Line[],
  rawSources: string[],
  warnings: string[],
): { top: string | undefined } {
  let top: string | undefined;
  if (block.length === 0) return { top };
  const indent = block[0]?.indent ?? 0;
  let index = 0;
  while (index < block.length) {
    const line = block[index];
    if (line === undefined) break;
    if (line.indent !== indent) throw new ManifestFormatError(`line ${line.number}: unexpected indentation`);
    const item = entry(line.text);
    if (item === undefined) throw new ManifestFormatError(`line ${line.number}: expected "key: value"`);
    // A sequence may sit at its key's own indentation ("sources:" then "- a").
    let next = index + 1;
    const nested: Line[] = [];
    while (next < block.length) {
      const candidate = block[next];
      if (candidate === undefined) break;
      const deeper = candidate.indent > indent;
      const compactItem = candidate.indent === indent && candidate.text.startsWith('-');
      if (!deeper && !compactItem) break;
      nested.push(candidate);
      next++;
    }
    index = next;
    const where = `line ${line.number}`;
    if (item.key === 'top') {
      if (nested.length > 0) throw new ManifestFormatError(`${where}: design.top must be one value`);
      const value = scalar(item.value, where);
      if (value.length > 0) top = value;
      else warnings.push('design.top must be a non-empty string: ignored');
    } else if (item.key === 'sources') {
      const listed = item.value.startsWith('[')
        ? flowList(item.value, where)
        : item.value.length === 0
          ? blockList(nested, where)
          : undefined;
      if (listed === undefined) {
        // An anchor or alias here would hide the real list: refused by scalar().
        scalar(item.value, where);
        warnings.push('design.sources must be a list: ignored');
        continue;
      }
      listed.forEach((source, i) => {
        if (source.trim().length > 0) rawSources.push(source.trim());
        else warnings.push(`design.sources[${i}] is not a path: skipped`);
      });
    }
  }
  return { top };
}

function blockList(nested: readonly Line[], where: string): string[] {
  const items: string[] = [];
  const indent = nested[0]?.indent;
  for (const line of nested) {
    if (line.indent !== indent || !(line.text === '-' || line.text.startsWith('- '))) {
      throw new ManifestFormatError(`line ${line.number}: expected "- path" in ${where}'s list`);
    }
    items.push(scalar(line.text.slice(1), `line ${line.number}`));
  }
  return items;
}

function readArtifacts(block: readonly Line[], rawArtifacts: Map<string, string>, warnings: string[]): void {
  const indent = block[0]?.indent;
  for (const line of block) {
    if (line.indent !== indent) throw new ManifestFormatError(`line ${line.number}: unexpected indentation`);
    const item = entry(line.text);
    if (item === undefined) throw new ManifestFormatError(`line ${line.number}: expected "key: value"`);
    const value = scalar(item.value, `line ${line.number}`);
    if (value.length > 0) rawArtifacts.set(item.key, value);
    else warnings.push(`artifacts.${item.key} is not a path: skipped`);
  }
}

/** [raw], a path the manifest at [manifestPath] wrote, resolved against its folder. */
export function resolveManifestPath(manifestPath: string, raw: string): string {
  const directory = path.dirname(path.resolve(manifestPath));
  return path.isAbsolute(raw) ? path.normalize(raw) : path.normalize(path.join(directory, raw));
}
