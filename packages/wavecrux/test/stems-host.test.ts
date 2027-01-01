import { describe, expect, it } from 'vitest';
import { names } from '@crux-vscode/host-core';
import {
  HDL_SOURCE_EXTENSIONS,
  MAX_STEMS_REQUEST_ID_LENGTH,
  MAX_STEMS_SAVE_BYTES,
  MAX_STEMS_SOURCE_BYTES,
  MAX_STEMS_SOURCE_FILES,
  MAX_STEMS_WALK_ENTRIES,
  STEMS_OPEN_DIALOG_KIND,
  STEMS_PICK_SOURCES_KIND,
  STEMS_PICK_SOURCES_RESULT_KIND,
  STEMS_SAVE_KIND,
  STEMS_SAVE_RESULT_KIND,
  StemsDialogTargets,
  StemsHostBridge,
  bareStemsName,
  isHdlSourcePath,
  runGenerateRtlStems,
  stemsOpenDialogFrame,
  type StemsDirEntry,
  type StemsHostFs,
} from '../src/webview/stems-host';
import type { HostBridgeFrame } from '../src/webview/open-waveform';

/**
 * A filesystem and a pair of dialogs, in memory, that record every read,
 * write and dialog. Paths are the URIs: a string stands in for `vscode.Uri`.
 */
class FakeHost implements StemsHostFs<string> {
  readonly files = new Map<string, Uint8Array>();
  readonly symlinkedDirs = new Set<string>();
  readonly reads: string[] = [];
  readonly writes: string[] = [];
  readonly listed: string[] = [];
  readonly dialogs: string[] = [];
  /** What the open dialog returns; `undefined` is a dismissal. */
  picked: readonly string[] | undefined = [];
  /** What the save dialog returns; `undefined` is a dismissal. */
  saveTarget: string | undefined;
  /** When set, the open dialog waits on this. */
  gate: Promise<void> | undefined;

  addFile(path: string, text: string): void {
    this.files.set(path, new TextEncoder().encode(text));
  }

  async pickSources(mode: 'files' | 'folder'): Promise<readonly string[] | undefined> {
    this.dialogs.push(`open:${mode}`);
    await this.gate;
    return this.picked;
  }

  pickSaveTarget(suggestedName: string): Promise<string | undefined> {
    this.dialogs.push(`save:${suggestedName}`);
    return Promise.resolve(this.saveTarget);
  }

  readDirectory(dir: string): Promise<readonly StemsDirEntry<string>[]> {
    this.listed.push(dir);
    const prefix = `${dir}/`;
    const children = new Map<string, StemsDirEntry<string>['kind']>();
    for (const path of [...this.files.keys(), ...this.symlinkedDirs]) {
      if (!path.startsWith(prefix)) continue;
      const rest = path.slice(prefix.length);
      const slash = rest.indexOf('/');
      const child = prefix + (slash < 0 ? rest : rest.slice(0, slash));
      if (this.symlinkedDirs.has(child)) children.set(child, 'other');
      else children.set(child, slash < 0 ? 'file' : 'directory');
    }
    if (children.size === 0 && !this.symlinkedDirs.has(dir)) return Promise.reject(new Error(`ENOENT ${dir}`));
    return Promise.resolve([...children].map(([uri, kind]) => ({ uri, kind })));
  }

  readFile(uri: string): Promise<Uint8Array> {
    this.reads.push(uri);
    const bytes = this.files.get(uri);
    if (bytes === undefined) return Promise.reject(new Error(`ENOENT ${uri}`));
    return Promise.resolve(bytes);
  }

  writeFile(uri: string, bytes: Uint8Array): Promise<void> {
    this.writes.push(uri);
    this.files.set(uri, bytes);
    return Promise.resolve();
  }

  pathOf(uri: string): string {
    return uri;
  }
}

function setup(options: { onSaved?: (uri: string) => void } = {}) {
  const fs = new FakeHost();
  const posted: HostBridgeFrame[] = [];
  const bridge = new StemsHostBridge<string>({
    post: (frame) => {
      posted.push(frame);
      return true;
    },
    fs,
    ...(options.onSaved !== undefined ? { onSaved: options.onSaved } : {}),
  });
  /** Deliver a request the way the panel's router does, and wait for its answer. */
  const send = async (kind: string, payload: unknown): Promise<boolean> => {
    const claimed = bridge.accept({ kind, payload, message_id: 'w1', from: 'wavecrux.webview' });
    await bridge.idle();
    return claimed;
  };
  const answers = (): Record<string, unknown>[] =>
    posted.map((frame) => ({ kind: frame.envelope.kind, ...frame.envelope.payload }));
  return { fs, bridge, posted, send, answers };
}

const TOP_V = 'module top(input clk);\n  wire q;\nendmodule\n';

describe('the wire literals', () => {
  it('pins the kinds the app mirrors', () => {
    // Mirrored by `kHostBridgeStems*Kind` in the app's
    // `host_bridge_messages.dart`, where a test pins the same strings.
    expect(STEMS_OPEN_DIALOG_KIND).toBe('crux.stems_open_dialog');
    expect(STEMS_PICK_SOURCES_KIND).toBe('crux.stems_pick_sources');
    expect(STEMS_PICK_SOURCES_RESULT_KIND).toBe('crux.stems_pick_sources_result');
    expect(STEMS_SAVE_KIND).toBe('crux.stems_save');
    expect(STEMS_SAVE_RESULT_KIND).toBe('crux.stems_save_result');
  });

  it('pins the caps and the HDL filter the app mirrors', () => {
    expect(MAX_STEMS_SOURCE_FILES).toBe(4096);
    expect(MAX_STEMS_SOURCE_BYTES).toBe(32 * 1024 * 1024);
    expect(MAX_STEMS_SAVE_BYTES).toBe(16 * 1024 * 1024);
    expect(MAX_STEMS_REQUEST_ID_LENGTH).toBe(64);
    expect(HDL_SOURCE_EXTENSIONS).toEqual(['v', 'sv', 'vh', 'svh', 'vhd', 'vhdl']);
  });

  it('the command frame carries the open-dialog kind and nothing else', () => {
    const frame = stemsOpenDialogFrame();
    expect(frame.type).toBe('crux.cxp');
    expect(frame.envelope.kind).toBe(STEMS_OPEN_DIALOG_KIND);
    expect(frame.envelope.payload).toEqual({});
  });
});

describe('picking sources', () => {
  it('reads only the files the host dialog returned', async () => {
    const { fs, send, answers } = setup();
    fs.addFile('/w/rtl/top.v', TOP_V);
    fs.addFile('/w/rtl/cpu.sv', 'module cpu; endmodule');
    fs.addFile('/w/rtl/secret.v', 'not picked');
    fs.picked = ['/w/rtl/top.v', '/w/rtl/cpu.sv'];

    expect(await send(STEMS_PICK_SOURCES_KIND, { request_id: 'r1', mode: 'files' })).toBe(true);

    expect(fs.dialogs).toEqual(['open:files']);
    expect(fs.reads).toEqual(['/w/rtl/top.v', '/w/rtl/cpu.sv']);
    expect(answers()).toEqual([
      {
        kind: STEMS_PICK_SOURCES_RESULT_KIND,
        request_id: 'r1',
        outcome: 'picked',
        sources: [
          { path: '/w/rtl/top.v', text: TOP_V },
          { path: '/w/rtl/cpu.sv', text: 'module cpu; endmodule' },
        ],
      },
    ]);
  });

  it('walks a picked folder for HDL files only, in name order, without following folder links', async () => {
    const { fs, send, answers } = setup();
    fs.addFile('/w/rtl/b.vhd', 'entity b is end;');
    fs.addFile('/w/rtl/a.v', 'module a; endmodule');
    fs.addFile('/w/rtl/README.md', 'docs');
    fs.addFile('/w/rtl/sub/c.SV', 'module c; endmodule');
    fs.addFile('/w/rtl/sub/notes.txt', 'x');
    fs.addFile('/w/rtl/loop/d.v', 'never read');
    fs.symlinkedDirs.add('/w/rtl/loop');
    fs.addFile('/w/other/e.v', 'outside the folder');
    fs.picked = ['/w/rtl'];

    await send(STEMS_PICK_SOURCES_KIND, { request_id: 'r2', mode: 'folder' });

    expect(fs.reads).toEqual(['/w/rtl/a.v', '/w/rtl/b.vhd', '/w/rtl/sub/c.SV']);
    expect(fs.listed).not.toContain('/w/rtl/loop');
    const [answer] = answers();
    expect(answer?.outcome).toBe('picked');
    expect((answer?.sources as { path: string }[]).map((s) => s.path)).toEqual([
      '/w/rtl/a.v',
      '/w/rtl/b.vhd',
      '/w/rtl/sub/c.SV',
    ]);
  });

  it('answers a dismissed dialog as cancelled, reading nothing', async () => {
    for (const picked of [undefined, []]) {
      const { fs, send, answers } = setup();
      fs.picked = picked;
      await send(STEMS_PICK_SOURCES_KIND, { request_id: 'r3', mode: 'files' });
      expect(fs.reads).toEqual([]);
      expect(answers()).toEqual([{ kind: STEMS_PICK_SOURCES_RESULT_KIND, request_id: 'r3', outcome: 'cancelled' }]);
    }
  });

  it('refuses more files than the cap before reading any', async () => {
    const { fs, send, answers } = setup();
    for (let i = 0; i <= MAX_STEMS_SOURCE_FILES; i++) fs.addFile(`/w/big/f${String(i).padStart(5, '0')}.v`, '');
    fs.picked = ['/w/big'];
    await send(STEMS_PICK_SOURCES_KIND, { request_id: 'r4', mode: 'folder' });
    expect(fs.reads).toEqual([]);
    expect(answers()).toEqual([
      { kind: STEMS_PICK_SOURCES_RESULT_KIND, request_id: 'r4', outcome: 'refused', reason: 'too_many_files' },
    ]);
  });

  it('refuses a folder walk past the entry cap, even with few HDL files, and stops walking there', async () => {
    // docs/webview-hosting.md section 2.3: 65 536 directory entries per walk.
    expect(MAX_STEMS_WALK_ENTRIES).toBe(65_536);
    const { fs, send, answers } = setup();
    // Root entries in name order: a.v, then MAX_STEMS_WALK_ENTRIES files that
    // are not HDL, then the folder zz. The entry past the cap is the last
    // junk file, so zz is never listed and nothing is read.
    fs.addFile('/w/home/a.v', 'module a; endmodule');
    for (let i = 0; i < MAX_STEMS_WALK_ENTRIES; i++) fs.addFile(`/w/home/n${String(i).padStart(5, '0')}.txt`, '');
    fs.addFile('/w/home/zz/deep.v', 'module deep; endmodule');
    fs.picked = ['/w/home'];
    await send(STEMS_PICK_SOURCES_KIND, { request_id: 'r6', mode: 'folder' });
    expect(fs.listed).toEqual(['/w/home']);
    expect(fs.reads).toEqual([]);
    expect(answers()).toEqual([
      { kind: STEMS_PICK_SOURCES_RESULT_KIND, request_id: 'r6', outcome: 'refused', reason: 'too_many_files' },
    ]);
  });

  it('walks a folder of exactly the entry cap', async () => {
    const { fs, send, answers } = setup();
    // a.v, MAX_STEMS_WALK_ENTRIES - 3 junk files, the folder zz and zz's
    // deep.v: the cap exactly, folders counted as entries.
    fs.addFile('/w/home/a.v', 'module a; endmodule');
    for (let i = 0; i < MAX_STEMS_WALK_ENTRIES - 3; i++) fs.addFile(`/w/home/n${String(i).padStart(5, '0')}.txt`, '');
    fs.addFile('/w/home/zz/deep.v', 'module deep; endmodule');
    fs.picked = ['/w/home'];
    await send(STEMS_PICK_SOURCES_KIND, { request_id: 'r7', mode: 'folder' });
    const [answer] = answers();
    expect(answer?.outcome).toBe('picked');
    expect((answer?.sources as { path: string }[]).map((s) => s.path)).toEqual(['/w/home/a.v', '/w/home/zz/deep.v']);
  });

  it('refuses source past the byte cap and stops reading there', async () => {
    const { fs, send, answers } = setup();
    const half = MAX_STEMS_SOURCE_BYTES / 2;
    fs.files.set('/w/a.v', new Uint8Array(half));
    fs.files.set('/w/b.v', new Uint8Array(half + 1));
    fs.files.set('/w/c.v', new Uint8Array(1));
    fs.picked = ['/w/a.v', '/w/b.v', '/w/c.v'];
    await send(STEMS_PICK_SOURCES_KIND, { request_id: 'r5', mode: 'files' });
    expect(fs.reads).toEqual(['/w/a.v', '/w/b.v']);
    expect(answers()).toEqual([
      { kind: STEMS_PICK_SOURCES_RESULT_KIND, request_id: 'r5', outcome: 'refused', reason: 'too_large' },
    ]);
  });

  it('refuses a second request while a host dialog is up', async () => {
    const { fs, bridge, answers } = setup();
    let release = (): void => {};
    fs.gate = new Promise((resolve) => {
      release = resolve;
    });
    fs.picked = undefined;
    bridge.accept({ kind: STEMS_PICK_SOURCES_KIND, payload: { request_id: 'first', mode: 'files' } });
    bridge.accept({ kind: STEMS_PICK_SOURCES_KIND, payload: { request_id: 'second', mode: 'files' } });
    release();
    await bridge.idle();
    expect(fs.dialogs).toEqual(['open:files']);
    expect(answers()).toContainEqual({
      kind: STEMS_PICK_SOURCES_RESULT_KIND,
      request_id: 'second',
      outcome: 'refused',
      reason: 'busy',
    });
  });
});

describe('the webview never names a path', () => {
  it('refuses a pick request that carries a path, showing no dialog and reading nothing', async () => {
    for (const extra of [{ path: '/etc/passwd' }, { uri: 'file:///etc' }, { default_folder: '/' }]) {
      const { fs, send, answers } = setup();
      fs.addFile('/etc/passwd', 'root');
      fs.picked = ['/etc/passwd'];
      expect(await send(STEMS_PICK_SOURCES_KIND, { request_id: 'r1', mode: 'files', ...extra })).toBe(true);
      expect(fs.dialogs).toEqual([]);
      expect(fs.reads).toEqual([]);
      expect(answers()).toEqual([
        { kind: STEMS_PICK_SOURCES_RESULT_KIND, request_id: 'r1', outcome: 'refused', reason: 'malformed' },
      ]);
    }
  });

  it('refuses a save request that carries a path, showing no dialog and writing nothing', async () => {
    const { fs, send, answers } = setup();
    fs.saveTarget = '/w/top.stems';
    await send(STEMS_SAVE_KIND, { request_id: 's1', suggested_name: 'top.stems', text: 'x', path: '/etc/cron.d/x' });
    expect(fs.dialogs).toEqual([]);
    expect(fs.writes).toEqual([]);
    expect(answers()).toEqual([
      { kind: STEMS_SAVE_RESULT_KIND, request_id: 's1', outcome: 'refused', reason: 'malformed' },
    ]);
  });

  it('refuses a suggested name that is a path', async () => {
    for (const name of ['../top.stems', '/tmp/top.stems', 'a\\b.stems', '..', '.', '', 'x\0.stems']) {
      const { fs, send, answers } = setup();
      fs.saveTarget = '/w/top.stems';
      await send(STEMS_SAVE_KIND, { request_id: 's1', suggested_name: name, text: 'x' });
      expect(fs.dialogs, name).toEqual([]);
      expect(answers()[0]?.reason, name).toBe('malformed');
    }
  });

  it('claims a request with no usable id and answers nothing', async () => {
    for (const id of [undefined, '', 7, 'x'.repeat(65)]) {
      const { fs, send, posted } = setup();
      expect(await send(STEMS_PICK_SOURCES_KIND, { request_id: id, mode: 'files' })).toBe(true);
      expect(fs.dialogs).toEqual([]);
      expect(posted).toEqual([]);
    }
  });

  it('leaves every other kind to the next claimant', () => {
    const { bridge } = setup();
    expect(bridge.accept({ kind: 'request_highlight_ack', payload: {} })).toBe(false);
    expect(bridge.accept(null)).toBe(false);
  });
});

describe('saving', () => {
  it('writes only to the URI the save dialog returned', async () => {
    const saved: string[] = [];
    const { fs, send, answers } = setup({ onSaved: (uri) => saved.push(uri) });
    fs.saveTarget = '/w/stems/chosen.stems';
    await send(STEMS_SAVE_KIND, { request_id: 's1', suggested_name: 'top.stems', text: '++ scope top 0 1\n' });
    expect(fs.dialogs).toEqual(['save:top.stems']);
    expect(fs.writes).toEqual(['/w/stems/chosen.stems']);
    expect(new TextDecoder().decode(fs.files.get('/w/stems/chosen.stems'))).toBe('++ scope top 0 1\n');
    expect(saved).toEqual(['/w/stems/chosen.stems']);
    expect(answers()).toEqual([
      { kind: STEMS_SAVE_RESULT_KIND, request_id: 's1', outcome: 'saved', path: '/w/stems/chosen.stems' },
    ]);
  });

  it('answers a dismissed save dialog as cancelled, writing nothing', async () => {
    const saved: string[] = [];
    const { fs, send, answers } = setup({ onSaved: (uri) => saved.push(uri) });
    fs.saveTarget = undefined;
    await send(STEMS_SAVE_KIND, { request_id: 's2', suggested_name: 'top.stems', text: 'x' });
    expect(fs.writes).toEqual([]);
    expect(saved).toEqual([]);
    expect(answers()).toEqual([{ kind: STEMS_SAVE_RESULT_KIND, request_id: 's2', outcome: 'cancelled' }]);
  });

  it('refuses stems over the save cap before showing a dialog', async () => {
    const { fs, send, answers } = setup();
    fs.saveTarget = '/w/top.stems';
    await send(STEMS_SAVE_KIND, { request_id: 's3', suggested_name: 'top.stems', text: 'x'.repeat(MAX_STEMS_SAVE_BYTES + 1) });
    expect(fs.dialogs).toEqual([]);
    expect(answers()[0]?.reason).toBe('too_large');
  });

  it('adds the .stems suffix to a bare name, so the stems watcher sees the file', () => {
    expect(bareStemsName('top')).toBe('top.stems');
    expect(bareStemsName('top.stems')).toBe('top.stems');
    expect(bareStemsName('top.STEMS')).toBe('top.STEMS');
  });

  it('posts nothing once the panel is closed', async () => {
    const { fs, bridge, posted } = setup();
    fs.saveTarget = '/w/top.stems';
    bridge.close();
    bridge.accept({ kind: STEMS_SAVE_KIND, payload: { request_id: 's4', suggested_name: 'a.stems', text: '' } });
    await bridge.idle();
    expect(posted).toEqual([]);
  });
});

describe('HDL filter', () => {
  it('matches the extensions case-insensitively, on the file name only', () => {
    expect(isHdlSourcePath('/w/a.v')).toBe(true);
    expect(isHdlSourcePath('C:\\w\\b.VHDL')).toBe(true);
    expect(isHdlSourcePath('/w/a.v/readme')).toBe(false);
    expect(isHdlSourcePath('/w/.v')).toBe(false);
    expect(isHdlSourcePath('/w/a.verilog')).toBe(false);
  });
});

describe('EDACrux: Generate RTL Stems', () => {
  const NO_PANEL = 'Open a waveform in WaveCrux first, then run this command again.';

  it('with no waveform panel open, says so and opens nothing', () => {
    const shown: string[] = [];
    expect(runGenerateRtlStems(new StemsDialogTargets(), (m) => shown.push(m), NO_PANEL)).toBe('no-panel');
    expect(shown).toEqual([NO_PANEL]);
  });

  it('opens the dialog in the active panel', () => {
    const opened: string[] = [];
    const targets = new StemsDialogTargets();
    targets.adopt({ isActive: () => true, openDialog: () => opened.push('first') });
    targets.adopt({ isActive: () => false, openDialog: () => opened.push('second') });
    const shown: string[] = [];
    expect(runGenerateRtlStems(targets, (m) => shown.push(m), NO_PANEL)).toBe('opened');
    expect(opened).toEqual(['first']);
    expect(shown).toEqual([]);
  });

  it('with none active, uses the most recently opened panel, and a closed one is forgotten', () => {
    const opened: string[] = [];
    const targets = new StemsDialogTargets();
    targets.adopt({ isActive: () => false, openDialog: () => opened.push('first') });
    const release = targets.adopt({ isActive: () => false, openDialog: () => opened.push('second') });
    runGenerateRtlStems(targets, () => {}, NO_PANEL);
    release();
    runGenerateRtlStems(targets, () => {}, NO_PANEL);
    expect(opened).toEqual(['second', 'first']);
  });
});

describe('the stems index picks up the saved file', () => {
  it('indexes the written stems at once, through the same index annotation reads', async () => {
    const saved: string[] = [];
    const { fs, send } = setup({ onSaved: (uri) => saved.push(uri) });
    const service = new names.StemsIndexService({
      readFile: (fsPath) => {
        const bytes = fs.files.get(fsPath);
        return Promise.resolve(bytes === undefined ? undefined : new TextDecoder().decode(bytes));
      },
    });
    // What the app's StemsWriter produces for a two-signal top.
    const stems = [
      '# WaveCrux RTL stems',
      '++ comp 0 file /w/rtl/top.v',
      '++ scope top 0 1',
      '++ var top.clk 0 1',
      '++ var top.q 0 2',
      '',
    ].join('\n');
    fs.saveTarget = '/w/top.stems';
    await send(STEMS_SAVE_KIND, { request_id: 's1', suggested_name: 'top.stems', text: stems });
    // What `extension.ts` wires `onSaved` to: the annotation surface's
    // `indexStemsFile`, which is `apply` on this same service.
    expect(saved).toEqual(['/w/top.stems']);
    await service.apply({ type: 'created', fsPath: saved[0]! });

    expect(service.index.stemsFiles).toEqual(['/w/top.stems']);
    expect(service.index.locationsFor('top.q').map((e) => [e.sourceFile, e.lineNumber])).toEqual([
      ['/w/rtl/top.v', 2],
    ]);
    service.dispose();
  });
});
