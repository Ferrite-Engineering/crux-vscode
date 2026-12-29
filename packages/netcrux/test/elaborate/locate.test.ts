import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { locateGhdl, locateYosys, type LocateDeps } from '../../src/elaborate/locate';

function deps(existing: readonly string[], overrides: Partial<LocateDeps> = {}): LocateDeps {
  const files = new Set(existing);
  return {
    platform: 'linux',
    env: { PATH: '/usr/bin:/opt/oss/bin' },
    home: '/home/u',
    exists: (fsPath) => files.has(fsPath),
    join: (...segments) => path.posix.join(...segments),
    dirname: (fsPath) => path.posix.dirname(fsPath),
    pathDelimiter: ':',
    ...overrides,
  };
}

describe('finding Yosys', () => {
  it('looks on PATH, then in the usual tool folders', () => {
    expect(locateYosys('', deps(['/opt/oss/bin/yosys']))).toEqual({ kind: 'found', path: '/opt/oss/bin/yosys' });
    expect(locateYosys('', deps(['/home/u/.local/bin/yosys']))).toEqual({
      kind: 'found',
      path: '/home/u/.local/bin/yosys',
    });
    expect(locateYosys('', deps(['/opt/homebrew/bin/yosys'], { platform: 'darwin' }))).toEqual({
      kind: 'found',
      path: '/opt/homebrew/bin/yosys',
    });
    expect(locateYosys('', deps([]))).toEqual({ kind: 'not-found' });
  });

  it('uses the setting, and says when what it names is missing rather than running another Yosys', () => {
    expect(locateYosys('/tools/yosys', deps(['/tools/yosys', '/usr/bin/yosys']))).toEqual({
      kind: 'found',
      path: '/tools/yosys',
    });
    expect(locateYosys('/tools/yosys', deps(['/usr/bin/yosys']))).toEqual({
      kind: 'setting-missing',
      path: '/tools/yosys',
    });
    expect(locateYosys('yosys-0.70', deps(['/opt/oss/bin/yosys-0.70']))).toEqual({
      kind: 'found',
      path: '/opt/oss/bin/yosys-0.70',
    });
    expect(locateYosys('yosys-0.70', deps(['/usr/bin/yosys']))).toEqual({ kind: 'setting-missing', path: 'yosys-0.70' });
  });

  it('adds .exe on Windows and searches Path', () => {
    const windows = deps(['C:/oss/bin/yosys.exe'], {
      platform: 'win32',
      env: { Path: 'C:/oss/bin' },
      pathDelimiter: ';',
    });
    expect(locateYosys('', windows)).toEqual({ kind: 'found', path: 'C:/oss/bin/yosys.exe' });
  });
});

describe('finding GHDL', () => {
  it('prefers the one beside Yosys, then PATH', () => {
    expect(locateGhdl('/opt/oss/bin/yosys', deps(['/opt/oss/bin/ghdl', '/usr/bin/ghdl']))).toBe('/opt/oss/bin/ghdl');
    expect(locateGhdl('/tools/yosys', deps(['/usr/bin/ghdl']))).toBe('/usr/bin/ghdl');
    expect(locateGhdl('/tools/yosys', deps([]))).toBeUndefined();
  });
});
