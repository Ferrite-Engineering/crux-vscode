/**
 * The README's API tables against the manifest and the code.
 *
 * The README is what an extension author reads; `package.json` is what VS
 * Code activates on and lists; `WAVECRUX_API_COMMANDS` is what `activate()`
 * registers (checked in `exports.test.ts`). The three must name the same
 * commands, and none of them may be one of VaporView's generic ids.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { WAVECRUX_API_COMMANDS } from '../../src/api/types';
import { RELEASE_CONTEXT_ABOVE_BYTES } from '../../src/editor/retention';

const packageDir = new URL('../../', import.meta.url);
const read = (name: string): string => readFileSync(fileURLToPath(new URL(name, packageDir)), 'utf8');

interface Manifest {
  readonly contributes: {
    readonly commands: readonly { readonly command: string; readonly title: string; readonly category?: string }[];
    readonly menus?: { readonly commandPalette?: readonly { readonly command: string; readonly when?: string }[] };
  };
}

const manifest = JSON.parse(read('package.json')) as Manifest;
const readme = read('README.md');
const apiIds = Object.values(WAVECRUX_API_COMMANDS);

/** The rows of the markdown table that follows [heading], as cells. */
function tableAfter(heading: string): string[][] {
  const start = readme.indexOf(heading);
  expect(start, heading).toBeGreaterThanOrEqual(0);
  const lines = readme.slice(start).split('\n');
  const rows: string[][] = [];
  let inTable = false;
  for (const line of lines) {
    if (line.startsWith('|')) {
      inTable = true;
      rows.push(line.split('|').slice(1, -1).map((cell) => cell.trim()));
    } else if (inTable) {
      break;
    }
  }
  // Header and separator rows are not entries.
  return rows.slice(2);
}

const commandIdsIn = (cell: string): string[] => [...cell.matchAll(/`(wavecrux\.[A-Za-z]+)/g)].map((m) => m[1] ?? '');

describe('the README API table', () => {
  const rows = tableAfter('## For extension authors');

  it('names exactly the commands the code registers', () => {
    const named = rows.flatMap((row) => commandIdsIn(row[1] ?? ''));
    expect([...named].sort()).toEqual([...apiIds].sort());
  });

  it('pairs each command with the export of the same name', () => {
    for (const [name, id] of Object.entries(WAVECRUX_API_COMMANDS)) {
      const row = rows.find((cells) => commandIdsIn(cells[1] ?? '').includes(id));
      expect(row?.[0], id).toContain(`\`${name}(`);
    }
  });
});

describe('the README on which events a caller hears for its own calls', () => {
  // The service suppresses selection and cursor events for changes an API
  // call made (viewer-service.test.ts), but emits the signal-list events for
  // every `crux.item_added` and `crux.item_removed` notice, the caller's own
  // `addSignals`, `removeSignals` and `loadViewerState` included
  // (exports.test.ts). The table says so; the bullet under it must agree.
  const start = readme.indexOf('Details that matter:');
  const end = readme.indexOf('\n#', start);
  const bullets = readme
    .slice(start, end < 0 ? undefined : end)
    .split('\n- ')
    .map((bullet) => bullet.replace(/\s+/g, ' '));
  const ownCall = bullets.find((bullet) => bullet.includes('your own call'));

  it('limits the user-only rule to selection and cursor events', () => {
    expect(start).toBeGreaterThanOrEqual(0);
    expect(ownCall).toBeDefined();
    expect(ownCall).toMatch(/^\*\*Selection and cursor events report the user\*\*/);
    expect(bullets.some((bullet) => bullet.startsWith('**Events report the user**'))).toBe(false);
  });

  it("says the signal-list events report the caller's own changes, as the table does", () => {
    expect(ownCall).toContain('`onDidAddSignal` and `onDidRemoveSignal` report every change');
    expect(ownCall).toContain('your own `addSignals`, `removeSignals` and `loadViewerState` calls included');
    const row = tableAfter('## For extension authors').find((cells) => (cells[0] ?? '').includes('onDidAddSignal'));
    expect(row?.[2]).toContain('this API');
  });
});

describe('the README on a large waveform in a background tab', () => {
  // retention.ts releases a hidden tab's context above a threshold in binary
  // units, and waveform-editor.ts skips the release only while a backend
  // relay is running: once the backend stops, a hidden backend tab is
  // released like any other.
  const start = readme.indexOf('**A large waveform in a background tab.**');
  const end = readme.indexOf('\n- ', start);
  const bullet = readme.slice(start, end < 0 ? undefined : end).replace(/\s+/g, ' ');

  it('states the threshold in MiB, as the code measures it', () => {
    expect(start).toBeGreaterThanOrEqual(0);
    const mib = RELEASE_CONTEXT_ABOVE_BYTES / (1024 * 1024);
    expect(Number.isInteger(mib)).toBe(true);
    expect(bullet).toContain(`a waveform over ${mib} MiB`);
    expect(bullet).not.toMatch(/\d MB\b/);
  });

  it('keeps a backend tab loaded only while its backend is running', () => {
    expect(bullet).not.toContain('never unloaded');
    expect(bullet).toContain('is not unloaded while its backend is running');
    expect(bullet).toContain('if the backend stops, the tab is unloaded when hidden like any other');
  });
});

describe('the VaporView mapping table', () => {
  const rows = tableAfter('### From VaporView');

  it('maps only onto commands and exports that exist', () => {
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      for (const id of commandIdsIn(row[1] ?? '')) expect(apiIds, row.join(' | ')).toContain(id);
      for (const match of (row[1] ?? '').matchAll(/`viewer\.([A-Za-z]+)`/g)) {
        expect([
          'onDidChangeSelection',
          'onDidMoveCursor',
          'onDidOpenDocument',
          'onDidCloseDocument',
          'onDidAddSignal',
          'onDidRemoveSignal',
        ]).toContain(match[1]);
      }
    }
  });
});

describe('the manifest', () => {
  const contributed = manifest.contributes.commands;

  it('contributes every API command with a localized title, so VS Code activates on the first call', () => {
    for (const id of apiIds) {
      const entry = contributed.find((command) => command.command === id);
      expect(entry, id).toBeDefined();
      expect(entry?.title, id).toMatch(/^%crux\.command\.wavecrux\.api\.[A-Za-z]+\.title%$/);
      const key = entry?.title.slice(1, -1) ?? '';
      for (const file of ['package.nls.json', 'package.nls.zh-hans.json', 'package.nls.ja.json', 'package.nls.ko.json']) {
        const strings = JSON.parse(read(file)) as Record<string, string>;
        expect(strings[key], `${file} ${key}`).toBeTruthy();
      }
    }
  });

  it('hides every API command from the Command Palette, since each needs an argument object', () => {
    const palette = manifest.contributes.menus?.commandPalette ?? [];
    for (const id of apiIds) {
      expect(palette.find((entry) => entry.command === id)?.when, id).toBe('false');
    }
  });

  it('contributes no waveformViewer.* command', () => {
    expect(contributed.filter((command) => command.command.startsWith('waveformViewer.'))).toEqual([]);
    expect(JSON.stringify(manifest)).not.toContain('waveformViewer.');
  });
});
