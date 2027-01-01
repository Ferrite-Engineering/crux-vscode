import { describe, expect, it } from 'vitest';
import {
  findHierarchyPaths,
  findSimulatorTimes,
  type HierarchyEntry,
  type HierarchyLookup,
} from '../../src/links/sim-text';
import { VcdHierarchyBuilder } from '../../src/links/vcd-hierarchy';

function times(line: string): string[] {
  return findSimulatorTimes(line).map((found) => line.slice(found.startIndex, found.startIndex + found.length));
}

describe('findSimulatorTimes', () => {
  it('finds a UVM style time, with and without the space', () => {
    expect(times('UVM_INFO @ 50000: uvm_test_top [env] hello')).toEqual(['@ 50000']);
    expect(times('@50000 done')).toEqual(['@50000']);
    expect(findSimulatorTimes('UVM_INFO @ 50000: x')[0]).toMatchObject({ time: '50000' });
  });

  it('finds times with units, a comma, a fraction and a space or none', () => {
    expect(findSimulatorTimes('t = 50,000 ns, then 12.5us and 3 ps')).toEqual([
      { startIndex: 4, length: 9, time: '50000ns', timePs: 50_000_000 },
      { startIndex: 20, length: 6, time: '12.5us', timePs: 12_500_000 },
      { startIndex: 31, length: 4, time: '3ps', timePs: 3 },
    ]);
    expect(times('at 7fs and 9\u00b5s and 4\u03bcs')).toEqual(['7fs', '9\u00b5s', '4\u03bcs']);
  });

  it('carries the instant in whole picoseconds only when it is one', () => {
    expect(findSimulatorTimes('1 fs')[0]?.timePs).toBeUndefined();
    expect(findSimulatorTimes('2 ns')[0]?.timePs).toBe(2_000);
  });

  it('takes the coarse units only after an @', () => {
    expect(times('@ 1.5 ms')).toEqual(['@ 1.5 ms']);
    expect(times('@ 2 s')).toEqual(['@ 2 s']);
    expect(times('the run took 100 ms')).toEqual([]);
    expect(times('waited 5 s for the license')).toEqual([]);
  });

  it('does not claim a fraction of a tick', () => {
    expect(times('@ 1.5 done')).toEqual([]);
    expect(times('@ 1.5')).toEqual([]);
  });

  it('claims a time once when both forms match', () => {
    expect(times('@ 50 ns')).toEqual(['@ 50 ns']);
  });

  it.each([
    'Compiled 1234 lines in 12 files',
    'version 2.1.0 released',
    'ip 10.0.0.1 ns lookup',
    'mail me@50000.example.com',
    'see https://example.com/t=50ns',
    'wavecrux://open?file=%2Fa.vcd&t=50ns',
    'x=50ns',
    'path /sim/run50ns/out',
    'seed 4294967295',
    '50nsec elapsed',
    'ns',
    '12,34 ns',
    'array[3] ps_wr',
    'a@ 5',
    'TIMESTAMP:50',
    '100 nsx',
    '5 m/s',
  ])('leaves ordinary text alone: %s', (line) => {
    expect(times(line)).toEqual([]);
  });

  it('keeps an @ time when a sentence ends right after it', () => {
    expect(times('failed @ 1200.')).toEqual(['@ 1200']);
    expect(times('failed at 50 ns.')).toEqual(['50 ns']);
  });

  it('refuses a number past the link grammar', () => {
    expect(times(`@ ${'9'.repeat(30)}`)).toEqual([]);
  });
});

function lookup(names: Record<string, HierarchyEntry>): HierarchyLookup {
  return { entry: (path) => names[path] };
}

const HIERARCHY = lookup({
  top: 'scope',
  'top.u_core': 'scope',
  'top.u_core.alu': 'scope',
  'top.u_core.alu.result': 'variable',
  'top.clk': 'variable',
  'top.bus': 'variable',
  'std.logic': 'variable',
});

function names(line: string): string[] {
  return findHierarchyPaths(line, HIERARCHY).map((found) => found.path);
}

describe('findHierarchyPaths', () => {
  it('finds a variable and a scope, with their kind and position', () => {
    const line = 'ERROR: top.u_core.alu.result mismatch in top.u_core.alu';
    expect(findHierarchyPaths(line, HIERARCHY)).toEqual([
      { startIndex: 7, length: 21, path: 'top.u_core.alu.result', entry: 'variable' },
      { startIndex: 41, length: 14, path: 'top.u_core.alu', entry: 'scope' },
    ]);
  });

  it('finds a name in the brackets and punctuation a simulator wraps it in', () => {
    expect(names('[top.clk] (top.u_core.alu) "top.clk", top.bus.')).toEqual([
      'top.clk',
      'top.u_core.alu',
      'top.clk',
      'top.bus',
    ]);
  });

  it('matches a bit select to the bare name only when the dump has no selected name', () => {
    expect(findHierarchyPaths('top.bus[3] top.bus[7:0]', HIERARCHY).map((found) => found.path)).toEqual([
      'top.bus',
      'top.bus',
    ]);
    const exact = lookup({ 'top.bus[3]': 'variable', 'top.bus': 'variable' });
    expect(findHierarchyPaths('top.bus[3]', exact)[0]?.path).toBe('top.bus[3]');
  });

  it('is a hit only when the dump holds exactly that name', () => {
    expect(names('top.u_core.alu.result_n')).toEqual([]);
    expect(names('top.u_core.alu.missing')).toEqual([]);
    expect(names('TOP.CLK')).toEqual([]);
    expect(names('u_core.alu.result')).toEqual([]);
  });

  it('does not light up a longer name that only begins with a hierarchy name', () => {
    expect(names('top.u_core.alu.result.extra')).toEqual([]);
    expect(names('top.clk.sv')).toEqual([]);
  });

  it('does not light up the middle of a path, a URL, an address or a word', () => {
    expect(names('/work/top.clk')).toEqual([]);
    expect(names('https://x/top.clk')).toEqual([]);
    expect(names('C:\\sim\\top.clk')).toEqual([]);
    expect(names('a-top.clk')).toEqual([]);
    expect(names('xtop.clk')).toEqual([]);
    expect(names('me@top.clk')).toEqual([]);
    expect(names('1.top.clk')).toEqual([]);
  });

  it('leaves ordinary dotted text alone', () => {
    const real = lookup({ top: 'scope', 'top.clk': 'variable' });
    for (const line of [
      'See Section 3.2 of the manual.',
      'file.sv:12: error',
      'version 2.1.0',
      '192.168.0.1',
      'e.g. this',
      'The end. Next sentence.',
      'std.logic is not in this dump',
      'foo.bar.baz',
    ]) {
      expect(findHierarchyPaths(line, real)).toEqual([]);
    }
  });

  it('finds nothing in an empty hierarchy', () => {
    expect(findHierarchyPaths('top.clk', lookup({}))).toEqual([]);
  });

  it('finds a name that happens to look like a library path when the dump has it', () => {
    expect(names('use std.logic here')).toEqual(['std.logic']);
  });

  it('links a bit select of a variable the dump declared with its range attached (GHDL)', () => {
    const builder = new VcdHierarchyBuilder();
    builder.push('$scope module top $end $var reg 8 # data[7:0] $end $upscope $end $enddefinitions $end ');
    const ghdl = builder.finish();
    expect(ghdl).toBeDefined();
    if (ghdl === undefined) return;
    expect(findHierarchyPaths('top.data[3] and top.data', ghdl)).toEqual([
      { startIndex: 0, length: 11, path: 'top.data', entry: 'variable' },
      { startIndex: 16, length: 8, path: 'top.data', entry: 'variable' },
    ]);
  });
});
