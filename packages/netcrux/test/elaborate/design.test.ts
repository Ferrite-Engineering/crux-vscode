import { describe, expect, it } from 'vitest';
import { resolveDesign, type ContainFn, type DesignDeps, type DesignResolution } from '../../src/elaborate/design';
import { FilelistError, readFilelist } from '../../src/elaborate/filelist';
import { ManifestFormatError, parseCruxProject } from '../../src/elaborate/manifest';

/**
 * Expected values are worked from NetCrux's rules by hand: the filelist
 * syntax of `filelist_reader.dart`, the manifest rules of `crux_project` and
 * `crux_project_resolution.dart`, and `resolveNetDesign`.
 */

/** An in-memory tree under `/w` (the workspace) and `/elsewhere` (outside it). */
function deps(files: Record<string, string>, env: Record<string, string> = {}): DesignDeps & { opened: string[] } {
  const opened: string[] = [];
  const contain: ContainFn = (fsPath) => {
    const inside = fsPath === '/w' || fsPath.startsWith('/w/');
    if (!inside) return Promise.resolve({ kind: 'outside' });
    const exists = fsPath in files || Object.keys(files).some((f) => f.startsWith(`${fsPath}/`));
    return Promise.resolve(exists ? { kind: 'inside', real: fsPath } : { kind: 'missing' });
  };
  return {
    readFile: (fsPath) => {
      opened.push(fsPath);
      const text = files[fsPath];
      return text === undefined ? Promise.reject(new Error('ENOENT')) : Promise.resolve(text);
    },
    exists: (fsPath) => Promise.resolve(fsPath in files),
    env,
    foldsCase: false,
    contain,
    opened,
  };
}

function rtl(resolution: DesignResolution) {
  if (resolution.kind !== 'rtl') throw new Error(`expected rtl, got ${JSON.stringify(resolution)}`);
  return resolution;
}

describe('a filelist', () => {
  const tree = {
    '/w/proj/top.f': [
      '// the design',
      '+define+SYNTH+define+WIDTH=32',
      '+incdir+inc+incdir+../shared/inc',
      'rtl/top.sv   rtl/alu.v # trailing comment',
      '-sv',
      '-v cells/models.v',
      '-f sub/more.f',
      '${RTL}/extra.v',
    ].join('\n'),
    '/w/proj/sub/more.f': 'pkg.sv\n+define+WIDTH=64\n',
    '/w/proj/rtl/top.sv': '',
    '/w/proj/rtl/alu.v': '',
    '/w/proj/sub/pkg.sv': '',
    '/w/proj/gen/extra.v': '',
    '/w/proj/inc/defs.vh': '',
    '/w/shared/inc/x.vh': '',
    '/w/proj/cells/models.v': '',
  };

  it('expands to its sources, defines and include folders, as NetCrux reads it', async () => {
    const design = rtl(await resolveDesign('/w/proj/top.f', deps(tree, { RTL: 'gen' })));
    expect(design.sources).toEqual([
      { path: '/w/proj/rtl/top.sv', language: 'systemverilog' },
      { path: '/w/proj/rtl/alu.v', language: 'verilog' },
      { path: '/w/proj/sub/pkg.sv', language: 'systemverilog' },
      { path: '/w/proj/gen/extra.v', language: 'verilog' },
    ]);
    // The nested filelist's later define wins.
    expect([...design.defines]).toEqual([
      ['SYNTH', ''],
      ['WIDTH', '64'],
    ]);
    expect(design.includeDirs).toEqual(['/w/proj/inc', '/w/shared/inc']);
    expect(design.designFiles).toEqual([
      '/w/proj/top.f',
      '/w/proj/sub/more.f',
      '/w/proj/rtl/top.sv',
      '/w/proj/rtl/alu.v',
      '/w/proj/sub/pkg.sv',
      '/w/proj/gen/extra.v',
      '/w/proj/cells/models.v',
    ]);
  });

  it('expands an unset variable to nothing, as Vivado does', async () => {
    const contents = await readFilelist('/w/a.f', {
      ...deps({ '/w/a.f': '$NOPE/x.v\n' }),
      foldsCase: false,
    });
    expect(contents.sourceFiles).toEqual(['/x.v']);
  });

  it('refuses a cycle, naming the chain', async () => {
    const resolution = await resolveDesign(
      '/w/a.f',
      deps({ '/w/a.f': '-f b.f\n', '/w/b.f': '-f a.f\n' }),
    );
    expect(resolution).toEqual({
      kind: 'refused',
      refusal: { kind: 'filelist-cycle', chain: ['/w/a.f', '/w/b.f', '/w/a.f'] },
    });
  });

  it('refuses a filelist that includes itself', async () => {
    const resolution = await resolveDesign('/w/top.f', deps({ '/w/top.f': '-f a.f\n', '/w/a.f': '-f a.f\n' }));
    expect(resolution).toEqual({
      kind: 'refused',
      refusal: { kind: 'filelist-cycle', chain: ['/w/top.f', '/w/a.f', '/w/a.f'] },
    });
  });

  it('reads once a filelist two branches share, which is no cycle', async () => {
    const shared = {
      '/w/top.f': '-f a.f\n-f b.f\n',
      '/w/a.f': '-f common.f\na.v\n',
      '/w/b.f': '-f common.f\nb.v\n',
      '/w/common.f': 'c.v\n',
      '/w/a.v': '',
      '/w/b.v': '',
      '/w/c.v': '',
    };
    const contents = await readFilelist('/w/top.f', { ...deps(shared), foldsCase: false });
    expect(contents.sourceFiles).toEqual(['/w/c.v', '/w/a.v', '/w/b.v']);
    expect(contents.filelists).toEqual(['/w/top.f', '/w/a.f', '/w/common.f', '/w/b.f']);
    const design = rtl(await resolveDesign('/w/top.f', deps(shared)));
    expect(design.sources.map((source) => source.path)).toEqual(['/w/c.v', '/w/a.v', '/w/b.v']);
  });

  it('refuses a nested filelist that is not on disk, naming the filelist that asked for it', async () => {
    const resolution = await resolveDesign('/w/a.f', deps({ '/w/a.f': '-f gone.f\n' }));
    expect(resolution).toEqual({
      kind: 'refused',
      refusal: { kind: 'filelist-nested-missing', referenced: '/w/gone.f', parent: '/w/a.f' },
    });
  });

  it('refuses a Liberty library in it', async () => {
    const resolution = await resolveDesign('/w/a.f', deps({ '/w/a.f': 'top.v\ncells.lib\n', '/w/top.v': '' }));
    expect(resolution).toEqual({ kind: 'refused', refusal: { kind: 'liberty', path: '/w/cells.lib' } });
  });

  it('refuses one that names no source', async () => {
    const resolution = await resolveDesign('/w/a.f', deps({ '/w/a.f': '// nothing\n+define+X\n' }));
    expect(resolution).toEqual({ kind: 'refused', refusal: { kind: 'no-sources', path: '/w/a.f' } });
  });
});

describe('the workspace check', () => {
  it('refuses a source outside the workspace', async () => {
    const resolution = await resolveDesign('/w/a.f', deps({ '/w/a.f': '/elsewhere/secret.v\n' }));
    expect(resolution).toEqual({
      kind: 'refused',
      refusal: { kind: 'outside-workspace', path: '/elsewhere/secret.v', namedBy: '/w/a.f' },
    });
  });

  it('refuses a source reached with ..', async () => {
    const resolution = await resolveDesign('/w/a.f', deps({ '/w/a.f': '../elsewhere/secret.v\n' }));
    expect(resolution).toMatchObject({ refusal: { kind: 'outside-workspace', path: '/elsewhere/secret.v' } });
  });

  it('refuses a nested filelist outside the workspace without opening it', async () => {
    const environment = deps({ '/w/a.f': '-f /elsewhere/b.f\n', '/elsewhere/b.f': 'x.v\n' });
    const resolution = await resolveDesign('/w/a.f', environment);
    expect(resolution).toMatchObject({ refusal: { kind: 'outside-workspace', path: '/elsewhere/b.f' } });
    expect(environment.opened).toEqual(['/w/a.f']);
  });

  it('refuses an include folder or cell model outside the workspace', async () => {
    for (const line of ['+incdir+/elsewhere/inc', '-v /elsewhere/cells.v']) {
      const resolution = await resolveDesign('/w/a.f', deps({ '/w/a.f': `top.v\n${line}\n`, '/w/top.v': '' }));
      expect(resolution, line).toMatchObject({ refusal: { kind: 'outside-workspace', namedBy: '/w/a.f' } });
    }
  });

  it('refuses a missing source inside the workspace', async () => {
    const resolution = await resolveDesign('/w/a.f', deps({ '/w/a.f': 'gone.v\n' }));
    expect(resolution).toEqual({
      kind: 'refused',
      refusal: { kind: 'missing', path: '/w/gone.v', namedBy: '/w/a.f' },
    });
  });

  it('refuses the right-clicked file itself when it is outside, and everything with no folder open', async () => {
    expect(await resolveDesign('/elsewhere/top.v', deps({ '/elsewhere/top.v': '' }))).toMatchObject({
      refusal: { kind: 'outside-workspace', path: '/elsewhere/top.v' },
    });
    const none = { ...deps({}), contain: () => Promise.resolve({ kind: 'no-workspace' as const }) };
    expect(await resolveDesign('/w/top.v', none)).toEqual({ kind: 'refused', refusal: { kind: 'no-workspace' } });
  });

  it('gives Yosys the real path the check returned', async () => {
    const environment = deps({ '/w/link.v': '' });
    const resolution = await resolveDesign('/w/link.v', {
      ...environment,
      contain: (fsPath) =>
        Promise.resolve(fsPath === '/w/link.v' ? { kind: 'inside', real: '/w/real/top.v' } : { kind: 'outside' }),
    });
    expect(rtl(resolution).sources).toEqual([{ path: '/w/real/top.v', language: 'verilog' }]);
  });

  describe('mutation: a check that admits everything', () => {
    /** The oracle: an outside source must be refused. */
    const files = { '/w/a.f': '/elsewhere/secret.v\n', '/elsewhere/secret.v': '' };
    async function oracle(contain: ContainFn): Promise<boolean> {
      const resolution = await resolveDesign('/w/a.f', { ...deps(files), contain });
      return resolution.kind === 'refused' && resolution.refusal.kind === 'outside-workspace';
    }

    it('passes for the real check', async () => {
      expect(await oracle(deps(files).contain)).toBe(true);
    });

    it('fails for a mutant that calls every path inside', async () => {
      expect(await oracle((fsPath) => Promise.resolve({ kind: 'inside', real: fsPath }))).toBe(false);
    });
  });
});

describe('a manifest', () => {
  it('names sources and a top, resolved against its folder', async () => {
    const manifest = [
      '# uart_tx/uart_tx.crux-project',
      'version: 1',
      'name: uart_tx',
      '',
      'design:',
      '  top: uart_tx',
      '  sources:',
      '    - rtl/uart_tx.v',
      '    - "rtl/fifo pkg.sv"',
      '',
      'artifacts:',
      '  waveform:   sim/uart_tx.vcd',
      '  lint:       project.lintcrux',
    ].join('\n');
    const design = rtl(
      await resolveDesign(
        '/w/uart_tx/uart_tx.crux-project',
        deps({
          '/w/uart_tx/uart_tx.crux-project': manifest,
          '/w/uart_tx/rtl/uart_tx.v': '',
          '/w/uart_tx/rtl/fifo pkg.sv': '',
        }),
      ),
    );
    expect(design.top).toBe('uart_tx');
    expect(design.sources).toEqual([
      { path: '/w/uart_tx/rtl/uart_tx.v', language: 'verilog' },
      { path: '/w/uart_tx/rtl/fifo pkg.sv', language: 'systemverilog' },
    ]);
    expect(design.designFiles[0]).toBe('/w/uart_tx/uart_tx.crux-project');
  });

  it('opens the netlist it names as it is, before any sources', async () => {
    const resolution = await resolveDesign(
      '/w/d/.crux-project',
      deps({
        '/w/d/.crux-project': 'version: 1\ndesign:\n  sources: [a.v]\nartifacts:\n  netlist: build/top.json\n',
        '/w/d/build/top.json': '{}',
        '/w/d/a.v': '',
      }),
    );
    expect(resolution).toEqual({ kind: 'netlist', target: '/w/d/.crux-project', netlist: '/w/d/build/top.json' });
  });

  it('refuses a named netlist that is missing rather than elaborating the sources instead', async () => {
    const resolution = await resolveDesign(
      '/w/d/d.crux-project',
      deps({ '/w/d/d.crux-project': 'version: 1\ndesign:\n  sources:\n  - a.v\nartifacts:\n  netlist: build/top.json\n', '/w/d/a.v': '' }),
    );
    expect(resolution).toEqual({
      kind: 'refused',
      refusal: { kind: 'manifest-netlist-missing', path: '/w/d/d.crux-project', netlist: 'build/top.json' },
    });
  });

  it('refuses one that names nothing to open', async () => {
    const resolution = await resolveDesign('/w/d.crux-project', deps({ '/w/d.crux-project': 'version: 1\nname: d\n' }));
    expect(resolution).toEqual({ kind: 'refused', refusal: { kind: 'manifest-empty', path: '/w/d.crux-project' } });
  });

  it('reads compact and flow lists, quotes and comments', () => {
    expect(parseCruxProject("version: 1\ndesign:\n  sources:\n  - 'a''s.v' # quoted\n  - b.v\n").rawSources).toEqual([
      "a's.v",
      'b.v',
    ]);
    expect(parseCruxProject('version: 1\ndesign:\n  sources: [ a.v, "b c.v" ]\n').rawSources).toEqual(['a.v', 'b c.v']);
    expect(parseCruxProject('version: 2\n').warnings).toEqual([]);
  });

  it('requires an integer version of at least 1, as crux_project does', () => {
    for (const text of ['name: x\n', 'version: "1"\n', 'version: one\n', 'version: 0\n']) {
      expect(() => parseCruxProject(text), text).toThrow(ManifestFormatError);
    }
  });

  it('refuses YAML it would otherwise misread, never guessing', () => {
    for (const text of [
      'version: 1\ndesign:\n  sources: &srcs\n    - a.v\n',
      'version: 1\ndesign:\n  top: |\n    top\n',
      'version: 1\ndesign: {top: a}\nartifacts:\n  netlist: *x\n',
      'version: 1\ndesign:\n\ttop: a\n',
    ]) {
      expect(() => parseCruxProject(text), text).toThrow(ManifestFormatError);
    }
  });

  it('is reported as unreadable with the reason', async () => {
    const resolution = await resolveDesign('/w/x.crux-project', deps({ '/w/x.crux-project': 'version: x\n' }));
    expect(resolution).toMatchObject({ refusal: { kind: 'manifest-invalid', detail: '"version" must be an integer' } });
  });
});

describe('other files', () => {
  it('refuses a Liberty library and a NetCrux file, and opens a netlist as it is', async () => {
    expect(await resolveDesign('/w/cells.lib', deps({ '/w/cells.lib': '' }))).toMatchObject({ refusal: { kind: 'liberty' } });
    expect(await resolveDesign('/w/a.netcrux', deps({ '/w/a.netcrux': '' }))).toMatchObject({
      refusal: { kind: 'netcrux-file' },
    });
    expect(await resolveDesign('/w/n.json', deps({ '/w/n.json': '{}' }))).toEqual({
      kind: 'netlist',
      target: '/w/n.json',
      netlist: '/w/n.json',
    });
  });

  it('is a design of one file for an HDL source', async () => {
    const design = rtl(await resolveDesign('/w/top.vhd', deps({ '/w/top.vhd': '' })));
    expect(design.sources).toEqual([{ path: '/w/top.vhd', language: 'vhdl' }]);
    expect(design.designFiles).toEqual(['/w/top.vhd']);
  });

  it('throws only FilelistError from the reader', async () => {
    await expect(readFilelist('/w/none.f', { ...deps({}), foldsCase: false })).rejects.toBeInstanceOf(FilelistError);
  });
});
