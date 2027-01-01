import { describe, expect, it } from 'vitest';
import { readVcdHierarchy, VcdHierarchyBuilder, MAX_HIERARCHY_NAMES } from '../../src/links/vcd-hierarchy';
import type { HierarchyEntry } from '../../src/links/sim-text';

const HEADER = `$date today $end
$version Icarus Verilog $end
$comment $scope module fake $var wire 1 ! ghost $end
$timescale 1ps $end
$scope module top $end
$var wire 1 ! clk $end
$var wire 8 " bus [7:0] $end
$var reg 8 # data[7:0] $end
$scope module u_core $end
$scope module alu $end
$var wire 32 $ result $end
$upscope $end
$upscope $end
$upscope $end
$scope module other $end
$var wire 1 % x $end
$upscope $end
$enddefinitions $end
#0
$dumpvars
0!
$end
#50
1!
`;

function source(text: string): { totalBytes: number; read(offset: number, length: number): Promise<Uint8Array> } {
  const bytes = new TextEncoder().encode(text);
  return {
    totalBytes: bytes.byteLength,
    read: (offset, length) => Promise.resolve(bytes.subarray(offset, offset + length)),
  };
}

describe('readVcdHierarchy', () => {
  it('reads scopes and variables, with full dotted names', async () => {
    const hierarchy = await readVcdHierarchy(source(HEADER));
    expect(hierarchy?.entry('top')).toBe('scope');
    expect(hierarchy?.entry('top.u_core.alu')).toBe('scope');
    expect(hierarchy?.entry('top.u_core.alu.result')).toBe('variable');
    expect(hierarchy?.entry('top.clk')).toBe('variable');
    expect(hierarchy?.entry('top.bus')).toBe('variable');
    expect(hierarchy?.entry('top.data')).toBe('variable');
    expect(hierarchy?.entry('other.x')).toBe('variable');
  });

  // The viewer is wellen: its VCD reader (`parse_name` in wellen 0.25.7's
  // vcd.rs) drops one trailing index whose width equals the declared size and
  // keeps any other, which then reads as an array element. The index must
  // name each variable as the viewer does, or the host answers for a name the
  // viewer has not got.
  function variable(declaration: string): (path: string) => HierarchyEntry | undefined {
    const builder = new VcdHierarchyBuilder();
    builder.push(`$scope module t $end ${declaration} $upscope $end $enddefinitions $end `);
    const hierarchy = builder.finish();
    return (path) => hierarchy?.entry(path);
  }

  it('drops a bit range the declared size covers, attached to the name or apart from it', () => {
    const attached = variable('$var reg 8 # data[7:0] $end');
    expect(attached('t.data')).toBe('variable');
    expect(attached('t.data[7:0]')).toBeUndefined();
    const apart = variable('$var wire 8 " bus [7:0] $end');
    expect(apart('t.bus')).toBe('variable');
    expect(apart('t.bus[7:0]')).toBeUndefined();
    expect(variable('$var wire 4 ! lo[0:3] $end')('t.lo')).toBe('variable');
    expect(variable('$var wire 3 ! n[-1:1] $end')('t.n')).toBe('variable');
  });

  it('drops a one-bit index on a one-bit variable, as the viewer does', () => {
    const bit = variable('$var wire 1 ! b[0] $end');
    expect(bit('t.b')).toBe('variable');
    expect(bit('t.b[0]')).toBeUndefined();
  });

  it('keeps an index the declared size does not cover: an array element', () => {
    expect(variable('$var wire 8 ! m[3] $end')('t.m[3]')).toBe('variable');
    expect(variable('$var wire 8 ! m [3] $end')('t.m[3]')).toBe('variable');
    expect(variable('$var wire 8 ! m[3][7:0] $end')('t.m[3]')).toBe('variable');
    const wrongWidth = variable('$var wire 8 ! w[3:0] $end');
    expect(wrongWidth('t.w[3:0]')).toBe('variable');
    expect(wrongWidth('t.w')).toBeUndefined();
  });

  it('strips only the last index, never every one', () => {
    const element = variable('$var wire 8 ! m[1][2][7:0] $end');
    expect(element('t.m[1][2]')).toBe('variable');
    expect(element('t.m')).toBeUndefined();
  });

  it('does not take names from a comment, from after the scope closed, or from value changes', async () => {
    const hierarchy = await readVcdHierarchy(source(HEADER));
    expect(hierarchy?.entry('fake')).toBeUndefined();
    expect(hierarchy?.entry('ghost')).toBeUndefined();
    expect(hierarchy?.entry('fake.ghost')).toBeUndefined();
    expect(hierarchy?.entry('top.ghost')).toBeUndefined();
    expect(hierarchy?.entry('top.other.x')).toBeUndefined();
    expect(hierarchy?.entry('top.u_core.alu.clk')).toBeUndefined();
  });

  it('reads the same hierarchy however the header is cut into chunks', async () => {
    const whole = await readVcdHierarchy(source(HEADER));
    for (const size of [1, 2, 3, 7, 16, 61]) {
      const builder = new VcdHierarchyBuilder();
      for (let at = 0; at < HEADER.length; at += size) builder.push(HEADER.slice(at, at + size));
      const cut = builder.finish();
      for (const path of ['top', 'top.u_core.alu.result', 'top.bus', 'other.x', 'top.ghost']) {
        expect(cut?.entry(path)).toBe(whole?.entry(path));
      }
    }
  });

  it('stops reading at the end of the definitions, not at the end of the file', async () => {
    let bytesRead = 0;
    const big = HEADER + '#1\n1!\n'.repeat(500_000);
    const bytes = new TextEncoder().encode(big);
    const hierarchy = await readVcdHierarchy({
      totalBytes: bytes.byteLength,
      read: (offset, length) => {
        bytesRead += length;
        return Promise.resolve(bytes.subarray(offset, offset + length));
      },
    });
    expect(hierarchy?.entry('top.clk')).toBe('variable');
    expect(bytesRead).toBeLessThanOrEqual(1024 * 1024);
  });

  it('has no hierarchy when the definitions never end, or the header is past the limit', async () => {
    expect(await readVcdHierarchy(source('$scope module top $end $var wire 1 ! a $end'))).toBeUndefined();
    expect(await readVcdHierarchy(source(HEADER), 20)).toBeUndefined();
    expect(await readVcdHierarchy(source(''))).toBeUndefined();
  });

  it('has no hierarchy when the file cannot be read', async () => {
    const broken = { totalBytes: 10, read: () => Promise.reject(new Error('gone')) };
    expect(await readVcdHierarchy(broken)).toBeUndefined();
  });

  it('has no hierarchy for a binary file', async () => {
    const bytes = new Uint8Array(4096).map((_, i) => (i * 37) % 251);
    expect(
      await readVcdHierarchy({ totalBytes: bytes.length, read: (o, l) => Promise.resolve(bytes.subarray(o, o + l)) }),
    ).toBeUndefined();
  });

  // The bound is injected so the drop is tested with a dozen names, not two
  // million: pushing 2,000,001 declarations took 7 to 9 s on a loaded machine,
  // past vitest's 5 s default.
  function withNames(maxNames: number, variables: number): VcdHierarchyBuilder {
    const builder = new VcdHierarchyBuilder({ maxNames });
    builder.push('$scope module t $end ');
    for (let i = 0; i < variables; i += 1) builder.push(`$var wire 1 ! v${i} $end `);
    builder.push('$upscope $end $enddefinitions $end ');
    return builder;
  }

  it('drops the index rather than use half of it when it holds too many names', () => {
    // The scope `t` is a name too: 1 + 10 variables is one past a bound of 10.
    const over = withNames(10, 10);
    expect(over.finished).toBe(true);
    expect(over.complete).toBe(false);
    expect(over.finish()).toBeUndefined();
  });

  it('keeps the index that holds exactly as many names as the bound', () => {
    const hierarchy = withNames(10, 9).finish();
    expect(hierarchy?.entry('t')).toBe('scope');
    expect(hierarchy?.entry('t.v8')).toBe('variable');
  });

  it('bounds the index at 2,000,000 names by default', () => {
    expect(MAX_HIERARCHY_NAMES).toBe(2_000_000);
    expect(new VcdHierarchyBuilder().maxNames).toBe(MAX_HIERARCHY_NAMES);
  });

  it('keeps a name that is both a variable and a scope as the variable', async () => {
    const hierarchy = await readVcdHierarchy(
      source(
        '$scope module t $end $var wire 1 ! r $end $scope struct r $end $var wire 1 " f $end $upscope $end $upscope $end $enddefinitions $end',
      ),
    );
    expect(hierarchy?.entry('t.r')).toBe('variable');
    expect(hierarchy?.entry('t.r.f')).toBe('variable');
  });
});
