#!/usr/bin/env node
// Stages the WaveCrux command-line backend into packages/wavecrux/bin/linux-x64/,
// which the linux-x64 platform VSIX carries and the extension host spawns as
// `wavecrux serve --stdio` (packages/wavecrux/src/backend/spawn.ts).
//
// WHY A PLATFORM VSIX: the backend is a native executable plus the wellen
// library it loads, so it can only ship in a package built for one target.
// Remote SSH, the case the backend exists for, runs the extension host on the
// remote machine, and the remote machines that hold large dumps are Linux
// x86-64. The universal VSIX leaves bin/ out (.vscodeignore) and keeps the
// byte path: the extension finds no backend there and reads the file itself.
//
// WHERE THE BUNDLE COMES FROM: the open-core WaveCrux repo's
// tool/build_cli.sh, run on a Linux x86-64 host old enough for the glibc
// floor (tool/build-wavecrux-cli-el8.sh does that in a Rocky Linux 8
// container). It writes <output>/bundle/bin/wavecrux and <output>/bundle/lib/;
// pass that bundle/ directory here. All of lib/ is staged: on Linux
// bin/wavecrux only loads the compiled program from
// lib/libdartaotwavecrux.so, beside the libraries it uses.
//
// Usage: node tool/build-wavecrux-backend.mjs --bundle <dir> | --check | --clean
//   --bundle <dir>  copy <dir>/bin/wavecrux and <dir>/lib/* into the stage
//                   after checking each is a Linux x86-64 ELF file
//   --check         report whether the stage holds a complete backend; exit 1
//                   if not
//   --clean         remove the stage, so the next universal build cannot
//                   pick it up by accident
//
// CRUX_WAVECRUX_BACKEND_STAGE moves the stage elsewhere; the packaging test
// uses it so it never writes into the package directory.

import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../..');
const stageDir = process.env.CRUX_WAVECRUX_BACKEND_STAGE
  ? path.resolve(process.env.CRUX_WAVECRUX_BACKEND_STAGE)
  : path.join(repoRoot, 'packages', 'wavecrux', 'bin', 'linux-x64');

const EXECUTABLE = path.join('bin', 'wavecrux');

/** The files a backend cannot do without, relative to a bundle and to the stage. */
const REQUIRED_FILES = [
  EXECUTABLE,
  path.join('lib', 'libdartaotwavecrux.so'),
  path.join('lib', 'libwellen_ffi.so'),
];

/** The executable and everything in lib/ under [root], required files first. */
function bundleFiles(root) {
  const lib = path.join(root, 'lib');
  const libraries = existsSync(lib) ? readdirSync(lib).sort().map((name) => path.join('lib', name)) : [];
  return [...new Set([...REQUIRED_FILES, ...libraries])];
}

const ELF_MAGIC = [0x7f, 0x45, 0x4c, 0x46];
const ELF_CLASS_64 = 2;
const ELF_LITTLE_ENDIAN = 1;
const ELF_MACHINE_X86_64 = 0x3e;

/**
 * Why [bytes] is not a 64-bit little-endian x86-64 ELF file, or `undefined`
 * when it is. A macOS Mach-O or an arm64 build staged by mistake would
 * otherwise package cleanly and fail only on the remote host.
 */
function elfProblem(bytes) {
  if (bytes.length < 20 || !ELF_MAGIC.every((b, i) => bytes[i] === b)) return 'is not an ELF file';
  if (bytes[4] !== ELF_CLASS_64) return 'is not a 64-bit ELF file';
  if (bytes[5] !== ELF_LITTLE_ENDIAN) return 'is not little-endian';
  const machine = bytes[18] | (bytes[19] << 8);
  if (machine !== ELF_MACHINE_X86_64) return `is built for machine 0x${machine.toString(16)}, not x86-64`;
  return undefined;
}

function fail(message) {
  console.error(`build-wavecrux-backend: ${message}`);
  process.exit(1);
}

function stage(bundleDir) {
  const root = path.resolve(bundleDir);
  const files = bundleFiles(root);
  for (const file of files) {
    const source = path.join(root, file);
    if (!existsSync(source)) fail(`${source} is missing; pass the bundle/ directory tool/build_cli.sh wrote`);
    const problem = elfProblem(readFileSync(source));
    if (problem) fail(`${source} ${problem}`);
  }
  rmSync(stageDir, { recursive: true, force: true });
  for (const file of files) {
    const target = path.join(stageDir, file);
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(path.join(root, file), target);
  }
  chmodSync(path.join(stageDir, EXECUTABLE), 0o755);
  console.log(`build-wavecrux-backend: staged ${files.join(', ')} in ${stageDir}`);
}

function check() {
  const files = bundleFiles(stageDir);
  const missing = files.filter((file) => !existsSync(path.join(stageDir, file)));
  if (missing.length > 0) {
    fail(`the stage lacks ${missing.join(', ')}; run with --bundle <dir> first`);
  }
  for (const file of files) {
    const problem = elfProblem(readFileSync(path.join(stageDir, file)));
    if (problem) fail(`${path.join(stageDir, file)} ${problem}`);
  }
  console.log(`build-wavecrux-backend: ${stageDir} holds a Linux x86-64 backend`);
}

const args = process.argv.slice(2);
const bundleAt = args.indexOf('--bundle');
if (bundleAt >= 0) {
  const dir = args[bundleAt + 1];
  if (!dir) fail('--bundle needs a directory');
  stage(dir);
} else if (args.includes('--check')) {
  check();
} else if (args.includes('--clean')) {
  rmSync(stageDir, { recursive: true, force: true });
  console.log(`build-wavecrux-backend: removed ${stageDir}`);
} else {
  fail('usage: --bundle <dir> | --check | --clean');
}
