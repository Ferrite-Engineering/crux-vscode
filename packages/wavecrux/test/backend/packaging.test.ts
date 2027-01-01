import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { BACKEND_BUNDLE_DIRECTORY, BACKEND_EXECUTABLE } from '../../src/backend/spawn';

/**
 * The linux-x64 platform VSIX carries the backend; the universal VSIX must not.
 * The two ignore files differ by exactly `bin/**`, the staging script puts the
 * files where the extension looks for them, and it refuses a bundle built for
 * the wrong machine, which would otherwise package cleanly and fail only on
 * the remote host.
 */

const packageDir = fileURLToPath(new URL('../..', import.meta.url));
const script = path.resolve(packageDir, '..', '..', 'tool', 'build-wavecrux-backend.mjs');

function rules(file: string): string[] {
  return readFileSync(path.join(packageDir, file), 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
}

describe('ignore files', () => {
  it('the universal VSIX leaves the backend out and the linux-x64 one keeps it, with nothing else different', () => {
    const universal = rules('.vscodeignore');
    const linux = rules('.vscodeignore.linux-x64');
    expect(universal).toContain('bin/**');
    expect(linux).not.toContain('bin/**');
    expect(universal.filter((rule) => rule !== 'bin/**')).toEqual(linux);
  });

  it('the stage the script writes is the directory the extension looks in', () => {
    expect(BACKEND_BUNDLE_DIRECTORY).toEqual(['bin', 'linux-x64']);
    expect(BACKEND_EXECUTABLE).toEqual(['bin', 'wavecrux']);
    const manifest = JSON.parse(readFileSync(path.join(packageDir, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(manifest.scripts['package:linux-x64']).toContain('--target linux-x64');
    expect(manifest.scripts['package:linux-x64']).toContain('--ignoreFile .vscodeignore.linux-x64');
    expect(manifest.scripts['package:linux-x64']).toContain('build-wavecrux-backend.mjs --check');
    expect(manifest.scripts['package']).not.toContain('--target');
  });
});

/** The first 20 bytes of an ELF header: class, byte order and machine are what the script reads. */
function elf(options: { elfClass?: number; order?: number; machine?: number } = {}): Uint8Array {
  const bytes = new Uint8Array(64);
  bytes.set([0x7f, 0x45, 0x4c, 0x46, options.elfClass ?? 2, options.order ?? 1, 1]);
  const machine = options.machine ?? 0x3e;
  bytes[18] = machine & 0xff;
  bytes[19] = machine >> 8;
  return bytes;
}

describe('build-wavecrux-backend.mjs', () => {
  let scratch: string | undefined;

  afterEach(() => {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
    scratch = undefined;
  });

  function bundle(executable: Uint8Array, library: Uint8Array = elf()): { bundleDir: string; stage: string } {
    scratch = mkdtempSync(path.join(tmpdir(), 'wavecrux-backend-'));
    const bundleDir = path.join(scratch, 'bundle');
    mkdirSync(path.join(bundleDir, 'bin'), { recursive: true });
    mkdirSync(path.join(bundleDir, 'lib'), { recursive: true });
    writeFileSync(path.join(bundleDir, 'bin', 'wavecrux'), executable, { mode: 0o644 });
    writeFileSync(path.join(bundleDir, 'lib', 'libwellen_ffi.so'), library);
    // On Linux `dart build cli` puts the compiled program here; bin/wavecrux
    // only loads it.
    writeFileSync(path.join(bundleDir, 'lib', 'libdartaotwavecrux.so'), elf());
    writeFileSync(path.join(bundleDir, 'lib', 'libsqlite3.so'), elf());
    return { bundleDir, stage: path.join(scratch, 'stage') };
  }

  function run(stage: string, ...args: string[]) {
    return spawnSync(process.execPath, [script, ...args], {
      encoding: 'utf8',
      env: { ...process.env, CRUX_WAVECRUX_BACKEND_STAGE: stage },
    });
  }

  it('stages a Linux x86-64 bundle executable, and --check then passes', () => {
    const { bundleDir, stage } = bundle(elf());
    expect(run(stage, '--check').status).toBe(1);
    const staged = run(stage, '--bundle', bundleDir);
    expect(staged.status, staged.stderr).toBe(0);
    const executable = path.join(stage, ...BACKEND_EXECUTABLE);
    expect(statSync(executable).mode & 0o111).not.toBe(0);
    // The whole of lib/: without the AOT snapshot bin/wavecrux cannot start.
    for (const library of ['libwellen_ffi.so', 'libdartaotwavecrux.so', 'libsqlite3.so']) {
      expect(statSync(path.join(stage, 'lib', library)).isFile(), library).toBe(true);
    }
    expect(run(stage, '--check').status).toBe(0);
    expect(run(stage, '--clean').status).toBe(0);
    expect(run(stage, '--check').status).toBe(1);
  });

  it.each([
    ['a Mach-O executable', new Uint8Array([0xcf, 0xfa, 0xed, 0xfe, 7, 0, 0, 1, ...new Uint8Array(56)]), 'not an ELF file'],
    ['a 32-bit ELF', elf({ elfClass: 1 }), 'not a 64-bit ELF file'],
    ['a big-endian ELF', elf({ order: 2 }), 'not little-endian'],
    ['an arm64 ELF', elf({ machine: 0xb7 }), 'machine 0xb7, not x86-64'],
  ])('refuses %s and stages nothing', (_name, executable, message) => {
    const { bundleDir, stage } = bundle(executable);
    const staged = run(stage, '--bundle', bundleDir);
    expect(staged.status).toBe(1);
    expect(staged.stderr).toContain(message);
    expect(run(stage, '--check').status).toBe(1);
  });

  it('refuses a library built for another machine', () => {
    const { bundleDir, stage } = bundle(elf(), elf({ machine: 0xb7 }));
    const staged = run(stage, '--bundle', bundleDir);
    expect(staged.status).toBe(1);
    expect(staged.stderr).toContain('libwellen_ffi.so');
  });

  it.each(['libwellen_ffi.so', 'libdartaotwavecrux.so'])('refuses a bundle without %s', (library) => {
    const { bundleDir, stage } = bundle(elf());
    rmSync(path.join(bundleDir, 'lib', library));
    const staged = run(stage, '--bundle', bundleDir);
    expect(staged.status).toBe(1);
    expect(staged.stderr).toContain(`${library} is missing`);
    expect(run(stage, '--check').status).toBe(1);
  });

  it('--check fails on a stage that has lost the AOT snapshot', () => {
    const { bundleDir, stage } = bundle(elf());
    expect(run(stage, '--bundle', bundleDir).status).toBe(0);
    rmSync(path.join(stage, 'lib', 'libdartaotwavecrux.so'));
    const checked = run(stage, '--check');
    expect(checked.status).toBe(1);
    expect(checked.stderr).toContain('libdartaotwavecrux.so');
  });

  it('refuses any other library built for another machine', () => {
    const { bundleDir, stage } = bundle(elf());
    writeFileSync(path.join(bundleDir, 'lib', 'libsqlite3.so'), elf({ machine: 0xb7 }));
    const staged = run(stage, '--bundle', bundleDir);
    expect(staged.status).toBe(1);
    expect(staged.stderr).toContain('libsqlite3.so');
  });

  it('refuses a directory that is not a bundle', () => {
    scratch = mkdtempSync(path.join(tmpdir(), 'wavecrux-backend-'));
    const staged = run(path.join(scratch, 'stage'), '--bundle', scratch);
    expect(staged.status).toBe(1);
    expect(staged.stderr).toContain('is missing');
  });
});
