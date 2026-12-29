import { describe, expect, it } from 'vitest';
import { designFileKind, isRtlPreviewTarget, sourceLanguage } from '../../src/elaborate/design-kind';
import {
  buildGhdlArguments,
  buildSlangCommandFile,
  buildYosysArguments,
  buildYosysScript,
  ScriptError,
  slangProbeSucceeded,
  type YosysScriptRequest,
} from '../../src/elaborate/script';

/**
 * Expected scripts are written out from NetCrux's request (crux_yosys
 * `YosysRunner._buildScript` and `buildGhdlSynthArguments`): `read_verilog`
 * for Verilog, `read_verilog -sv` for SystemVerilog, `-I`/`-D` bare and file
 * names quoted, `hierarchy -check -top X` or `-auto-top`, `proc`,
 * `write_json "<out>"`, joined by "; ".
 */
function request(overrides: Partial<YosysScriptRequest> = {}): YosysScriptRequest {
  return {
    sources: [],
    loweredVerilog: undefined,
    defines: new Map(),
    includeDirs: [],
    top: undefined,
    frontend: 'verilog',
    slangCommandFile: undefined,
    jsonPath: '/store/top.v.json.partial',
    logPath: '/store/yosys.log',
    ...overrides,
  };
}

describe('the file kinds', () => {
  it('reads each name as NetCrux does', () => {
    expect(designFileKind('/w/top.v')).toBe('source');
    expect(designFileKind('/w/top.sv')).toBe('source');
    expect(designFileKind('/w/top.vhd')).toBe('source');
    expect(designFileKind('/w/files.f')).toBe('filelist');
    expect(designFileKind('/w/uart.crux-project')).toBe('manifest');
    expect(designFileKind('/w/.crux-project')).toBe('manifest');
    expect(designFileKind('/w/cells.lib')).toBe('liberty');
    expect(designFileKind('/w/net.json')).toBe('netlist');
    expect(designFileKind('/w/a.netcrux-project')).toBe('netcrux-file');
  });

  it('gives each source NetCrux language', () => {
    expect(sourceLanguage('a.v')).toBe('verilog');
    expect(sourceLanguage('a.vh')).toBe('verilog');
    expect(sourceLanguage('a.sv')).toBe('systemverilog');
    expect(sourceLanguage('a.svh')).toBe('systemverilog');
    expect(sourceLanguage('a.VHD')).toBe('vhdl');
    expect(sourceLanguage('a.vhdl')).toBe('vhdl');
    // An unknown extension is SystemVerilog, NetCrux's default.
    expect(sourceLanguage('a.txt')).toBe('systemverilog');
  });

  it('elaborates the menu kinds and opens a .json as it is', () => {
    for (const target of ['a.v', 'a.sv', 'a.svh', 'a.vhd', 'a.vhdl', 'a.f', 'x.crux-project', '.crux-project', 'A.SV']) {
      expect(isRtlPreviewTarget(`/w/${target}`), target).toBe(true);
    }
    for (const target of ['a.json', 'a.vcd', 'a.txt', 'a.lib']) {
      expect(isRtlPreviewTarget(`/w/${target}`), target).toBe(false);
    }
  });
});

describe('the Yosys arguments', () => {
  it('reads a Verilog file with read_verilog and picks the top itself', () => {
    expect(buildYosysArguments(request({ sources: [{ path: '/w/top.v', language: 'verilog' }] }))).toEqual([
      '-q',
      '-l',
      '/store/yosys.log',
      '-p',
      'read_verilog "/w/top.v"; hierarchy -check -auto-top; proc; write_json "/store/top.v.json.partial"',
    ]);
  });

  it('reads a SystemVerilog file with read_verilog -sv', () => {
    expect(buildYosysScript(request({ sources: [{ path: '/w/top.sv', language: 'systemverilog' }], top: 'top' }))).toBe(
      'read_verilog -sv "/w/top.sv"; hierarchy -check -top top; proc; write_json "/store/top.v.json.partial"',
    );
  });

  it('reads VHDL through the file GHDL wrote, as Verilog after the other Verilog sources', () => {
    expect(
      buildYosysScript(
        request({
          sources: [
            { path: '/w/a.v', language: 'verilog' },
            { path: '/w/b.sv', language: 'systemverilog' },
          ],
          loweredVerilog: '/store/lowered-vhdl.v',
        }),
      ),
    ).toBe(
      'read_verilog "/w/a.v" "/store/lowered-vhdl.v"; read_verilog -sv "/w/b.sv"; hierarchy -check -auto-top; proc; write_json "/store/top.v.json.partial"',
    );
  });

  it('passes a filelist defines and include folders bare on each read', () => {
    const script = buildYosysScript(
      request({
        sources: [{ path: '/w/rtl/a.sv', language: 'systemverilog' }],
        defines: new Map([
          ['SYNTH', ''],
          ['WIDTH', '32'],
        ]),
        includeDirs: ['/w/inc'],
      }),
    );
    expect(script.startsWith('read_verilog -sv -I /w/inc -D SYNTH -D WIDTH=32 "/w/rtl/a.sv"; ')).toBe(true);
  });

  it('keeps a path with spaces quoted', () => {
    expect(buildYosysScript(request({ sources: [{ path: '/my work/a.v', language: 'verilog' }] }))).toContain(
      'read_verilog "/my work/a.v"',
    );
  });

  it('reads everything with one read_slang for the slang frontend', () => {
    expect(
      buildYosysScript(
        request({
          sources: [{ path: '/w/a.sv', language: 'systemverilog' }],
          frontend: 'slang',
          slangCommandFile: '/tmp/x/read-slang.f',
        }),
      ),
    ).toBe('read_slang -f /tmp/x/read-slang.f; hierarchy -check -auto-top; proc; write_json "/store/top.v.json.partial"');
  });

  it('writes the slang command file as NetCrux does', () => {
    expect(
      buildSlangCommandFile(
        request({
          sources: [
            { path: '/w/a.v', language: 'verilog' },
            { path: '/w/b.sv', language: 'systemverilog' },
          ],
          loweredVerilog: '/store/lowered-vhdl.v',
          defines: new Map([['X', '1']]),
          includeDirs: ['/w/my inc'],
          top: 'top',
        }),
      ),
    ).toBe('--single-unit\n--top top\n-I "/w/my inc"\n-D X=1\n"/w/a.v"\n"/w/b.sv"\n"/store/lowered-vhdl.v"\n');
  });

  it('refuses what Yosys cannot be given, before anything runs', () => {
    const refusal = (overrides: Partial<YosysScriptRequest>): ScriptError['what'] | undefined => {
      try {
        buildYosysScript(request(overrides));
        return undefined;
      } catch (error) {
        return error instanceof ScriptError ? error.what : undefined;
      }
    };
    expect(refusal({ sources: [{ path: '/w/a".v', language: 'verilog' }] })).toBe('path');
    expect(refusal({ sources: [{ path: '/w/a;b.v', language: 'verilog' }] })).toBe('path');
    expect(refusal({ sources: [{ path: '/w/a\nb.v', language: 'verilog' }] })).toBe('path');
    expect(refusal({ sources: [{ path: '/w/a.v', language: 'verilog' }], defines: new Map([['A', 'x y']]) })).toBe(
      'define',
    );
    expect(refusal({ sources: [{ path: '/w/a.v', language: 'verilog' }], includeDirs: ['/my inc'] })).toBe('include');
    expect(refusal({ sources: [{ path: '/w/a.v', language: 'verilog' }], top: 'top; shell' })).toBe('top');
    expect(refusal({ jsonPath: '/store/a;b.json' })).toBe('path');
    expect(refusal({ frontend: 'slang', slangCommandFile: '/with space/read-slang.f' })).toBe('path');
  });
});

describe('the GHDL arguments', () => {
  it('lowers the VHDL files to Verilog, letting GHDL pick the root', () => {
    expect(buildGhdlArguments(['/w/a.vhd', '/w/b.vhdl'], undefined)).toEqual([
      '--synth',
      '--out=verilog',
      '/w/a.vhd',
      '/w/b.vhdl',
      '-e',
    ]);
  });

  it('names the top unit when one is chosen', () => {
    expect(buildGhdlArguments(['/w/a.vhd'], 'inv')).toEqual(['--synth', '--out=verilog', '/w/a.vhd', '-e', 'inv']);
    expect(() => buildGhdlArguments(['/w/a.vhd'], '-o x')).toThrow(ScriptError);
  });
});

describe('the slang probe', () => {
  it('reads the usage line, not the exit status', () => {
    // Homebrew's Yosys 0.70 on this Mac, verbatim: exit 0, no such command.
    expect(slangProbeSucceeded(0, "\n-- Running command `help read_slang' --\nNo such command or cell type: read_slang\n")).toBe(
      false,
    );
    // The OSS CAD Suite 2026-10-13 Yosys (yosys-slang built in), its first lines verbatim.
    const withSlang = "\n-- Running command `help read_slang' --\n\n    read_slang [options] [filename]\n\nRead SystemVerilog sources and elaborate a design hierarchy into word-level\n";
    expect(slangProbeSucceeded(0, withSlang)).toBe(true);
    expect(slangProbeSucceeded(1, withSlang)).toBe(false);
  });
});
