#!/usr/bin/env node
// Holds CI's test count: fails when fewer tests passed than the floor, or
// more were skipped than the ceiling, across every package's vitest run.
//
// A suite that silently stops collecting a file (a renamed glob, a test
// file that throws on import in a way vitest reports as skipped, a package
// whose `test` script no longer runs) stays green without this. The floor
// sits just under the last count measured on Linux CI; a change that adds
// tests raises it, measured there, and only a change that deletes tests on
// purpose lowers it.
//
// Usage: node tool/test-floor.mjs <pnpm -r test log> --min-tests N --max-skipped M
//
// The log is the text `pnpm -r test` prints: one vitest summary line,
// "Tests  1025 passed | 25 skipped (1050)", per package whose `test` script
// runs vitest. A package with no summary line fails the check.

import { readdirSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../..');

function usage(message) {
  console.error(`test-floor: ${message}`);
  console.error('usage: node tool/test-floor.mjs <log> --min-tests N --max-skipped M');
  process.exit(2);
}

const args = process.argv.slice(2);
const logFile = args[0];
if (logFile === undefined || logFile.startsWith('--')) usage('no log file');
function intOption(name) {
  const i = args.indexOf(name);
  const value = i < 0 ? undefined : Number.parseInt(args[i + 1] ?? '', 10);
  if (value === undefined || !Number.isInteger(value) || value < 0) usage(`${name} needs a whole number`);
  return value;
}
const minTests = intOption('--min-tests');
const maxSkipped = intOption('--max-skipped');

// The packages whose `test` script runs vitest (the pack's only prints a line).
const expected = readdirSync(path.join(repoRoot, 'packages')).filter((name) => {
  const manifest = path.join(repoRoot, 'packages', name, 'package.json');
  if (!existsSync(manifest)) return false;
  return /\bvitest\b/.test(JSON.parse(readFileSync(manifest, 'utf8')).scripts?.test ?? '');
});

// eslint-disable-next-line no-control-regex
const ansi = /\u001b\[[0-9;]*m/g;
// `pnpm -r` prefixes each package's lines with "packages/<name> test:".
const summary = /^packages\/(\S+) test:\s*Tests\s+(.+?)\s*\((\d+)\)\s*$/;
const count = (text, word) => Number.parseInt(new RegExp(`(\\d+) ${word}`).exec(text)?.[1] ?? '0', 10);

const perPackage = new Map();
for (const raw of readFileSync(logFile, 'utf8').split(/\r?\n/)) {
  const line = raw.replace(ansi, '');
  const match = summary.exec(line);
  if (match === null) continue;
  const name = match[1];
  const body = match[2];
  perPackage.set(name, {
    passed: count(body, 'passed'),
    skipped: count(body, 'skipped') + count(body, 'todo'),
    failed: count(body, 'failed'),
  });
}

let problems = 0;
for (const name of expected) {
  if (!perPackage.has(name)) {
    console.error(`test-floor: no vitest summary for packages/${name}: did its tests run?`);
    problems++;
  }
}
let passed = 0;
let skipped = 0;
for (const [name, c] of perPackage) {
  console.log(`  ${name}: ${c.passed} passed, ${c.skipped} skipped, ${c.failed} failed`);
  passed += c.passed;
  skipped += c.skipped;
  if (c.failed > 0) problems++;
}
console.log(`test-floor: ${passed} tests passed (floor ${minTests}), ${skipped} skipped (ceiling ${maxSkipped})`);
if (passed < minTests) {
  console.error(`test-floor: ${passed} passed is under the floor of ${minTests}`);
  problems++;
}
if (skipped > maxSkipped) {
  console.error(`test-floor: ${skipped} skipped is over the ceiling of ${maxSkipped}`);
  problems++;
}
process.exit(problems > 0 ? 1 : 0);
