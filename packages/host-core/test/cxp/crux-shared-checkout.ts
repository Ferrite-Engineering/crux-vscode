/**
 * Where the tests that run crux_cxp itself find it, and whether they may
 * skip when they cannot.
 *
 * - `CRUX_SHARED_DIR`: the crux-shared checkout. CI's interop job checks it
 *   out inside the workspace (at the commit the open cores pin) and sets
 *   this; unset, it is the sibling checkout a development machine has.
 * - `CRUX_CXP_INTEROP=require`: a missing checkout or Dart toolchain fails
 *   the file instead of skipping it, so the job that exists to run these
 *   cases cannot pass by running none of them.
 */
import path from 'node:path';

/** The crux-shared checkout: `CRUX_SHARED_DIR`, else the sibling of [repoRoot]. */
export function cruxSharedCheckout(repoRoot: string): string {
  const configured = process.env['CRUX_SHARED_DIR']?.trim() ?? '';
  return configured === '' ? path.join(repoRoot, '..', 'crux-shared') : configured;
}

/** The package config that lets a harness import crux_cxp with no `pub get` of its own. */
export function cruxSharedPackageConfig(repoRoot: string): string {
  return path.join(cruxSharedCheckout(repoRoot), '.dart_tool', 'package_config.json');
}

/** True where these cases must run: a skip is then a failure. */
export function crossRunRequired(): boolean {
  return process.env['CRUX_CXP_INTEROP'] === 'require';
}
