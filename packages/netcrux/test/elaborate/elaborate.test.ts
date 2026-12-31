import { describe, expect, it } from 'vitest';
import {
  BUDGET_CEILING_MS,
  BUDGET_FLOOR_MS,
  elaborate,
  elaborationBudgetMs,
  NO_TOP_CHOICE,
} from '../../src/elaborate/elaborate';
import type { SpawnRequest, SpawnResult } from '../../src/elaborate/spawn';
import { decideTop, parseHierarchyRoots, vhdlEntities, type TopDecider } from '../../src/elaborate/top';
import { elaborationDeps, exited, FakeFs, FakeSpawner, jsonTarget, rtlDesign, yosysOk } from './fakes';

/**
 * Yosys logs, verbatim from Homebrew Yosys 0.70+post on 2026-12-29
 * (`hierarchy -check -auto-top` over the files named).
 */
// two_tops.v: alpha and beta each instantiate leaf; lonely stands alone.
const TIE_LOG = `2.1. Finding top of design hierarchy..
root of   0 design levels: lonely
root of   1 design levels: beta
root of   1 design levels: alpha
root of   0 design levels: leaf
Automatically selected beta as design top module.
`;
// warn.v: one module.
const SINGLE_LOG = `2.1. Finding top of design hierarchy..
root of   0 design levels: top
Automatically selected top as design top module.
`;
// gap.sv under read_verilog -sv.
const SV_GAP = "/w/gap.sv:5: ERROR: syntax error, unexpected TOK_IMPORT, expecting '#' or '(' or ';'\n";
// GHDL 6.0.0 over good.vhd and warnghdl.vhd with `-e` and no unit.
const GHDL_NO_TOP = 'ghdl:error: no top unit found\n';
const GHDL_LOWERED = 'module good\n  (input  a,\n   input  b,\n   output y);\n  assign y = a & b;\nendmodule\n';

const V = (path: string) => ({ path, language: 'verilog' as const });
const SV = (path: string) => ({ path, language: 'systemverilog' as const });
const VHDL = (path: string) => ({ path, language: 'vhdl' as const });

describe('the top', () => {
  it('reads the roots hierarchy -auto-top logged', () => {
    expect(parseHierarchyRoots(TIE_LOG)).toEqual([
      { module: 'lonely', levels: 0 },
      { module: 'beta', levels: 1 },
      { module: 'alpha', levels: 1 },
      { module: 'leaf', levels: 0 },
    ]);
  });

  it('takes the single deepest root and asks about a tie', () => {
    expect(decideTop(parseHierarchyRoots(SINGLE_LOG))).toEqual({ kind: 'auto', top: 'top' });
    expect(decideTop(parseHierarchyRoots(TIE_LOG))).toEqual({ kind: 'ambiguous', candidates: ['alpha', 'beta'] });
    expect(decideTop([])).toEqual({ kind: 'auto', top: undefined });
    // A testbench over the design is deeper than the design: no question.
    expect(
      decideTop([
        { module: 'tb', levels: 2 },
        { module: 'helper', levels: 0 },
      ]),
    ).toEqual({ kind: 'auto', top: 'tb' });
  });

  it('lists the entities a VHDL file declares, not commented-out ones', () => {
    expect(vhdlEntities('library ieee;\nentity good is\n port (a : in bit);\nend entity;\n-- entity old is\nENTITY Other IS\nend;')).toEqual([
      'good',
      'Other',
    ]);
  });
});

describe('the time budget', () => {
  it('is NetCrux budget: 256 KiB a second, between 30 s and 12 h', () => {
    expect(elaborationBudgetMs(0)).toBe(BUDGET_FLOOR_MS);
    expect(elaborationBudgetMs(256 * 1024 * 60)).toBe(60_000);
    expect(elaborationBudgetMs(Number.MAX_SAFE_INTEGER)).toBe(BUDGET_CEILING_MS);
  });
});

describe('one elaboration', () => {
  it('elaborates one file with the top Yosys picks, and replaces the netlist only at the end', async () => {
    const fs = new FakeFs();
    const spawner = new FakeSpawner(fs, (request) => yosysOk(request, SINGLE_LOG));
    const deps = elaborationDeps(fs, spawner);
    const outcome = await elaborate(rtlDesign([V('/w/top.v')]), NO_TOP_CHOICE, deps);
    expect(outcome).toMatchObject({ kind: 'ok', jsonPath: '/store/abc/top.v.json', chosen: { top: undefined } });
    expect(spawner.requests).toHaveLength(1);
    expect(spawner.requests[0]).toMatchObject({ command: '/tools/yosys', cwd: '/w' });
    expect(spawner.scripts()[0]).toBe(
      'read_verilog "/w/top.v"; hierarchy -check -auto-top; proc; write_json "/store/abc/top.v.json.partial"',
    );
    expect(fs.renamed).toEqual([['/store/abc/top.v.json.partial', '/store/abc/top.v.json']]);
    expect(deps.asked).toEqual([]);
  });

  it('asks when two roots tie, and elaborates again at the one chosen', async () => {
    const fs = new FakeFs();
    const spawner = new FakeSpawner(fs, (request) => yosysOk(request, TIE_LOG));
    const deps = elaborationDeps(fs, spawner, { picks: ['alpha'] });
    const outcome = await elaborate(rtlDesign([V('/w/two_tops.v')]), NO_TOP_CHOICE, deps);
    expect(deps.asked).toEqual([['alpha', 'beta']]);
    expect(spawner.scripts().map((s) => /hierarchy [^;]+/.exec(s)?.[0])).toEqual([
      'hierarchy -check -auto-top',
      'hierarchy -check -top alpha',
    ]);
    expect(outcome).toMatchObject({ kind: 'ok', chosen: { top: 'alpha' } });
  });

  it('stops without touching the netlist when the question is dismissed', async () => {
    const fs = new FakeFs();
    fs.files.set('/store/abc/top.v.json', 'last good');
    const spawner = new FakeSpawner(fs, (request) => yosysOk(request, TIE_LOG));
    const deps = elaborationDeps(fs, spawner, { picks: [undefined] });
    const outcome = await elaborate(rtlDesign([V('/w/two_tops.v')]), NO_TOP_CHOICE, deps);
    expect(outcome).toEqual({ kind: 'cancelled' });
    expect(spawner.requests).toHaveLength(1);
    expect(fs.files.get('/store/abc/top.v.json')).toBe('last good');
  });

  it('uses a top chosen before, or the manifest top, without asking', async () => {
    for (const [chosen, designTop] of [
      [{ top: 'beta', vhdlUnit: undefined }, undefined],
      [NO_TOP_CHOICE, 'beta'],
    ] as const) {
      const fs = new FakeFs();
      const spawner = new FakeSpawner(fs, (request) => yosysOk(request, ''));
      const deps = elaborationDeps(fs, spawner);
      const outcome = await elaborate(rtlDesign([V('/w/two_tops.v')], { top: designTop }), chosen, deps);
      expect(spawner.scripts()[0]).toContain('hierarchy -check -top beta');
      expect(deps.asked).toEqual([]);
      expect(outcome).toMatchObject({ kind: 'ok', chosen: { top: 'beta' } });
    }
  });

  it('reports a failed run with its messages, and keeps the last good netlist', async () => {
    const fs = new FakeFs();
    fs.files.set('/store/abc/top.v.json', 'last good');
    const spawner = new FakeSpawner(fs, () => ({ result: exited(1, "/w/bad.v:8: ERROR: syntax error, unexpected ';'\n") }));
    const outcome = await elaborate(rtlDesign([V('/w/bad.v')]), NO_TOP_CHOICE, elaborationDeps(fs, spawner));
    expect(outcome).toMatchObject({
      kind: 'failed',
      tool: 'Yosys',
      exitCode: 1,
      summary: "syntax error, unexpected ';'",
      messages: [{ file: '/w/bad.v', line: 8, severity: 'error' }],
    });
    expect(fs.renamed).toEqual([]);
    expect(fs.files.get('/store/abc/top.v.json')).toBe('last good');
  });

  it('reads the design again with read_slang when read_verilog stops at a construct it lacks', async () => {
    const fs = new FakeFs();
    const spawner = new FakeSpawner(fs, (request, index) =>
      index === 0 ? { result: exited(1, SV_GAP) } : yosysOk(request, SINGLE_LOG),
    );
    const outcome = await elaborate(rtlDesign([SV('/w/gap.sv')]), NO_TOP_CHOICE, elaborationDeps(fs, spawner, { slang: true }));
    expect(outcome.kind).toBe('ok');
    const commandFile = '/tmp/slang/netcrux-slang-000001/read-slang.f';
    expect(spawner.scripts()[1]).toBe(
      `read_slang -f ${commandFile}; hierarchy -check -auto-top; proc; write_json "/store/abc/top.v.json.partial"`,
    );
    expect(fs.written).toContainEqual([commandFile, '--single-unit\n"/w/gap.sv"\n']);
    // The run's own folder is gone once Yosys has read it.
    expect(fs.files.has(commandFile)).toBe(false);
    expect(fs.tempDirs.size).toBe(0);
  });

  it('gives two slang runs at once their own command files, so neither elaborates the other design', async () => {
    const fs = new FakeFs();
    const read = new Map<string, { commandFile: string; text: string }>();
    let arrived = 0;
    let release: () => void = () => undefined;
    const bothWritten = new Promise<void>((resolve) => (release = resolve));
    const spawn = async (request: SpawnRequest): Promise<SpawnResult> => {
      const script = request.args[request.args.indexOf('-p') + 1] ?? '';
      const json = jsonTarget(request) ?? '';
      const commandFile = /read_slang -f (\S+);/.exec(script)?.[1];
      if (commandFile === undefined) {
        const source = /read_verilog -sv "([^"]+)"/.exec(script)?.[1] ?? '';
        return exited(1, SV_GAP.replace('/w/gap.sv', source));
      }
      // Hold each slang run until both have written their command file, then
      // read it as Yosys would.
      if (++arrived === 2) release();
      await bothWritten;
      read.set(json, { commandFile, text: await fs.readFile(commandFile) });
      fs.files.set(json, '{"modules":{}}');
      return exited(0);
    };
    const deps = (outputDir: string) => ({
      ...elaborationDeps(fs, new FakeSpawner(fs, () => ({ result: exited(0) })), { slang: true }),
      spawn,
      outputDir,
    });
    const [a, b] = await Promise.all([
      elaborate(rtlDesign([SV('/w/a.sv')]), NO_TOP_CHOICE, deps('/store/a')),
      elaborate(rtlDesign([SV('/w/b.sv')]), NO_TOP_CHOICE, deps('/store/b')),
    ]);
    expect(a.kind).toBe('ok');
    expect(b.kind).toBe('ok');
    const forA = read.get('/store/a/top.v.json.partial');
    const forB = read.get('/store/b/top.v.json.partial');
    expect(forA?.commandFile).not.toBe(forB?.commandFile);
    expect(forA?.commandFile.startsWith('/tmp/slang/netcrux-slang-')).toBe(true);
    expect(forA?.text).toBe('--single-unit\n"/w/a.sv"\n');
    expect(forB?.text).toBe('--single-unit\n"/w/b.sv"\n');
    expect([...fs.files.keys()].filter((file) => file.startsWith('/tmp/slang/'))).toEqual([]);
    expect(fs.tempDirs.size).toBe(0);
  });

  describe('an include folder holding white space', () => {
    const design = () => rtlDesign([V('/w/top.v')], { includeDirs: ['/w/plain', '/w/My Designs/inc'] });

    it('is reached through a temporary link, never by its own path', async () => {
      const fs = new FakeFs();
      const spawner = new FakeSpawner(fs, (request) => yosysOk(request, SINGLE_LOG));
      const outcome = await elaborate(design(), NO_TOP_CHOICE, elaborationDeps(fs, spawner));
      expect(outcome.kind).toBe('ok');
      const link = '/tmp/slang/netcrux-inc-000001/inc1';
      expect(fs.links).toEqual([['/w/My Designs/inc', link]]);
      const script = spawner.scripts()[0] ?? '';
      expect(script).toContain(`-I /w/plain -I ${link} `);
      expect(script).not.toContain('My Designs');
    });

    it('leaves no link folder behind after a success', async () => {
      const fs = new FakeFs();
      const spawner = new FakeSpawner(fs, (request) => yosysOk(request, SINGLE_LOG));
      const outcome = await elaborate(design(), NO_TOP_CHOICE, elaborationDeps(fs, spawner));
      expect(outcome.kind).toBe('ok');
      expect(fs.tempDirs.size).toBe(0);
      expect(fs.liveLinks.size).toBe(0);
    });

    it('leaves no link folder behind after a failure', async () => {
      const fs = new FakeFs();
      const spawner = new FakeSpawner(fs, () => ({ result: exited(1, 'ERROR: boom\n') }));
      const outcome = await elaborate(design(), NO_TOP_CHOICE, elaborationDeps(fs, spawner));
      expect(outcome.kind).toBe('failed');
      expect(fs.tempDirs.size).toBe(0);
      expect(fs.liveLinks.size).toBe(0);
    });

    it('makes no link when no folder holds white space', async () => {
      const fs = new FakeFs();
      const spawner = new FakeSpawner(fs, (request) => yosysOk(request, SINGLE_LOG));
      await elaborate(rtlDesign([V('/w/top.v')], { includeDirs: ['/w/inc'] }), NO_TOP_CHOICE, elaborationDeps(fs, spawner));
      expect(fs.links).toEqual([]);
    });

    it('is refused, with nothing run, when a link cannot be made (a Windows share, no privilege)', async () => {
      const fs = new FakeFs();
      fs.symlinkFails = true;
      const spawner = new FakeSpawner(fs, (request) => yosysOk(request, SINGLE_LOG));
      const outcome = await elaborate(design(), NO_TOP_CHOICE, elaborationDeps(fs, spawner));
      expect(outcome).toMatchObject({ kind: 'invalid', error: { what: 'include-link', value: '/w/My Designs/inc' } });
      expect(spawner.requests).toEqual([]);
      expect(fs.tempDirs.size).toBe(0);
    });

    it('is refused when there is no white-space-free folder to hold the link', async () => {
      const fs = new FakeFs();
      const spawner = new FakeSpawner(fs, (request) => yosysOk(request, SINGLE_LOG));
      const outcome = await elaborate(design(), NO_TOP_CHOICE, elaborationDeps(fs, spawner, { slangDir: undefined }));
      expect(outcome).toMatchObject({ kind: 'invalid', error: { what: 'include-link', value: '/w/My Designs/inc' } });
      expect(spawner.requests).toEqual([]);
    });

    it('names the user\'s folder, not the removed link, in a header\'s error', async () => {
      const fs = new FakeFs();
      const spawner = new FakeSpawner(fs, () => ({
        result: exited(1, '/tmp/slang/netcrux-inc-000001/inc1/defs.vh:3: ERROR: boom\n'),
      }));
      const outcome = await elaborate(design(), NO_TOP_CHOICE, elaborationDeps(fs, spawner));
      expect(outcome).toMatchObject({ kind: 'failed', messages: [{ file: '/w/My Designs/inc/defs.vh', line: 3 }] });
    });

    it('still falls back to slang for a return statement in a linked header', async () => {
      const fs = new FakeFs();
      fs.files.set('/w/My Designs/inc/defs.vh', 'function f;\n  x;\n  return 1;\nendfunction\n');
      const spawner = new FakeSpawner(fs, (request, index) =>
        index === 0
          ? { result: exited(1, "/tmp/slang/netcrux-inc-000001/inc1/defs.vh:3: ERROR: syntax error, unexpected TOK_ID\n") }
          : yosysOk(request, SINGLE_LOG),
      );
      const outcome = await elaborate(design(), NO_TOP_CHOICE, elaborationDeps(fs, spawner, { slang: true }));
      expect(outcome.kind).toBe('ok');
      expect(spawner.requests).toHaveLength(2);
      expect(spawner.scripts()[1]).toContain('read_slang');
    });

    it('stays quoted in slang\'s command file, with no link', async () => {
      const fs = new FakeFs();
      const spawner = new FakeSpawner(fs, (request, index) =>
        index === 0 ? { result: exited(1, SV_GAP) } : yosysOk(request, SINGLE_LOG),
      );
      const outcome = await elaborate(
        rtlDesign([SV('/w/gap.sv')], { includeDirs: ['/w/My Designs/inc'] }),
        NO_TOP_CHOICE,
        elaborationDeps(fs, spawner, { slang: true }),
      );
      expect(outcome.kind).toBe('ok');
      expect(fs.written.some(([, text]) => text.includes('-I "/w/My Designs/inc"'))).toBe(true);
      // The first (read_verilog) run linked it; the slang run did not link again.
      expect(fs.links.length).toBe(1);
      expect(fs.tempDirs.size).toBe(0);
    });
  });

  it('reports the read_verilog failure when this Yosys has no yosys-slang', async () => {
    const fs = new FakeFs();
    const spawner = new FakeSpawner(fs, () => ({ result: exited(1, SV_GAP) }));
    const outcome = await elaborate(rtlDesign([SV('/w/gap.sv')]), NO_TOP_CHOICE, elaborationDeps(fs, spawner, { slang: false }));
    expect(outcome).toMatchObject({ kind: 'failed', tool: 'Yosys' });
    expect(spawner.requests).toHaveLength(1);
  });

  it('does not retry an ordinary error with read_slang', async () => {
    const fs = new FakeFs();
    const spawner = new FakeSpawner(fs, () => ({ result: exited(1, "/w/bad.v:8: ERROR: syntax error, unexpected ';'\n") }));
    await elaborate(rtlDesign([V('/w/bad.v')]), NO_TOP_CHOICE, elaborationDeps(fs, spawner, { slang: true }));
    expect(spawner.requests).toHaveLength(1);
  });

  it('refuses a path Yosys cannot be given, before running anything', async () => {
    const fs = new FakeFs();
    const spawner = new FakeSpawner(fs, (request) => yosysOk(request));
    const outcome = await elaborate(rtlDesign([V('/w/a";b.v')]), NO_TOP_CHOICE, elaborationDeps(fs, spawner));
    expect(outcome.kind).toBe('invalid');
    expect(spawner.requests).toEqual([]);
  });

  it('says how a run that did not exit ended', async () => {
    for (const [result, kind] of [
      [{ kind: 'timeout', stderr: '' }, 'timeout'],
      [{ kind: 'cancelled' }, 'cancelled'],
      [{ kind: 'launch-failed', message: 'ENOENT' }, 'launch-failed'],
    ] as const) {
      const fs = new FakeFs();
      const spawner = new FakeSpawner(fs, () => ({ result }));
      const outcome = await elaborate(rtlDesign([V('/w/top.v')]), NO_TOP_CHOICE, elaborationDeps(fs, spawner));
      expect(outcome.kind).toBe(kind);
    }
  });

  it('reports a file operation that fails instead of throwing, and keeps the last good netlist', async () => {
    // A rename refused (the netlist held open on Windows, a full disk).
    const locked = new FakeFs();
    locked.files.set('/store/abc/top.v.json', 'last good');
    locked.rename = () => Promise.reject(new Error('EPERM: operation not permitted, rename'));
    const lockedRun = await elaborate(
      rtlDesign([V('/w/top.v')]),
      NO_TOP_CHOICE,
      elaborationDeps(locked, new FakeSpawner(locked, (request) => yosysOk(request, SINGLE_LOG))),
    );
    expect(lockedRun).toEqual({ kind: 'io-failed', message: 'EPERM: operation not permitted, rename' });
    expect(locked.files.get('/store/abc/top.v.json')).toBe('last good');

    // The output folder cannot be made: nothing runs.
    const readOnly = new FakeFs();
    readOnly.mkdir = () => Promise.reject(new Error('EACCES: permission denied, mkdir'));
    const spawner = new FakeSpawner(readOnly, (request) => yosysOk(request, SINGLE_LOG));
    const readOnlyRun = await elaborate(rtlDesign([V('/w/top.v')]), NO_TOP_CHOICE, elaborationDeps(readOnly, spawner));
    expect(readOnlyRun).toEqual({ kind: 'io-failed', message: 'EACCES: permission denied, mkdir' });
    expect(spawner.requests).toEqual([]);
  });
});

describe('VHDL', () => {
  it('is lowered by ghdl --synth into the output folder, then read as Verilog', async () => {
    const fs = new FakeFs();
    fs.files.set('/w/good.vhd', 'entity good is\nend entity;\n');
    const spawner = new FakeSpawner(fs, (request) =>
      request.command === '/tools/ghdl'
        ? { result: exited(0, 'ghdl:note: top entity is "good"\n', GHDL_LOWERED) }
        : yosysOk(request, SINGLE_LOG),
    );
    const deps = elaborationDeps(fs, spawner);
    const outcome = await elaborate(rtlDesign([VHDL('/w/good.vhd')]), NO_TOP_CHOICE, deps);
    expect(spawner.requests[0]).toMatchObject({
      command: '/tools/ghdl',
      args: ['--synth', '--out=verilog', '/w/good.vhd', '-e'],
      stdoutFile: '/store/abc/lowered-vhdl.v',
      cwd: '/w',
    });
    expect(spawner.scripts()[0]).toBe(
      'read_verilog "/store/abc/lowered-vhdl.v"; hierarchy -check -auto-top; proc; write_json "/store/abc/top.v.json.partial"',
    );
    // GHDL's success note is not a problem.
    expect(outcome).toMatchObject({ kind: 'ok', messages: [] });
  });

  it('asks which entity when GHDL finds no single root, and lowers again with it', async () => {
    const fs = new FakeFs();
    fs.files.set('/w/good.vhd', 'entity good is\nend entity;\n');
    fs.files.set('/w/warnghdl.vhd', 'entity warnghdl is\nend entity;\n');
    const spawner = new FakeSpawner(fs, (request, index) => {
      if (request.command !== '/tools/ghdl') return yosysOk(request, SINGLE_LOG);
      return index === 0 ? { result: exited(1, GHDL_NO_TOP) } : { result: exited(0, '', GHDL_LOWERED) };
    });
    const deps = elaborationDeps(fs, spawner, { picks: ['good'] });
    const outcome = await elaborate(rtlDesign([VHDL('/w/good.vhd'), VHDL('/w/warnghdl.vhd')]), NO_TOP_CHOICE, deps);
    expect(deps.asked).toEqual([['good', 'warnghdl']]);
    expect(spawner.requests[1]?.args).toEqual(['--synth', '--out=verilog', '/w/good.vhd', '/w/warnghdl.vhd', '-e', 'good']);
    expect(spawner.scripts()[0]).toContain('hierarchy -check -top good');
    expect(outcome).toMatchObject({ kind: 'ok', chosen: { top: 'good', vhdlUnit: 'good' } });
  });

  it('says GHDL is missing rather than reading VHDL some other way', async () => {
    const fs = new FakeFs();
    const spawner = new FakeSpawner(fs, (request) => yosysOk(request));
    const outcome = await elaborate(rtlDesign([VHDL('/w/good.vhd')]), NO_TOP_CHOICE, elaborationDeps(fs, spawner, { ghdl: undefined }));
    expect(outcome).toEqual({ kind: 'ghdl-missing' });
    expect(spawner.requests).toEqual([]);
  });

  it('reports a GHDL error with its location and runs no Yosys', async () => {
    const fs = new FakeFs();
    const spawner = new FakeSpawner(fs, () => ({
      result: exited(1, '/w/sem.vhd:10:8:error: no declaration for "undeclared_signal"\n  y <= undeclared_signal;\n       ^\n'),
    }));
    const outcome = await elaborate(rtlDesign([VHDL('/w/sem.vhd')]), NO_TOP_CHOICE, elaborationDeps(fs, spawner));
    expect(outcome).toMatchObject({
      kind: 'failed',
      tool: 'GHDL',
      messages: [{ file: '/w/sem.vhd', line: 10, column: 8 }],
    });
    expect(spawner.requests).toHaveLength(1);
  });
});

describe('mutation: the top decider', () => {
  /** The oracle: a tie must reach the question, and the answer must reach Yosys. */
  async function oracle(decider: TopDecider): Promise<boolean> {
    const fs = new FakeFs();
    const spawner = new FakeSpawner(fs, (request) => yosysOk(request, TIE_LOG));
    const deps = { ...elaborationDeps(fs, spawner, { picks: ['alpha'] }), decideTop: decider };
    const outcome = await elaborate(rtlDesign([V('/w/two_tops.v')]), NO_TOP_CHOICE, deps);
    return (
      outcome.kind === 'ok' &&
      outcome.chosen.top === 'alpha' &&
      deps.asked.length === 1 &&
      spawner.scripts().some((s) => s.includes('-top alpha'))
    );
  }

  it('passes for the real decider', async () => {
    expect(await oracle(decideTop)).toBe(true);
  });

  it('fails for a decider that never reports a tie (Yosys arbitrary pick would be shown)', async () => {
    expect(await oracle((roots) => ({ kind: 'auto', top: roots[0]?.module }))).toBe(false);
  });
});
